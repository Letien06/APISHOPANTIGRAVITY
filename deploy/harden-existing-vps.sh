#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# TienCoder API - Safe In-Place Hardening for Existing Running VPS
# Idempotent, atomic .env updates, zero argv secret exposure, resumable Vault &
# quota reconciliation:
#   1. Binds Caddy :20130 to 127.0.0.1 and VERIFIES the live TCP listener
#   2. Reconciles .env vs live container Vault state across interruptions:
#      - Recovers if gateway was stopped mid-run
#      - Preserves the first run's .pre-harden.bak recovery backup across retries
#      - Preserves any existing KEY_VAULT_PREVIOUS_SECRET if records still need it
#      - Verifies 100% primary decryptability before dropping previous secret
#      - Verifies hasPreviousSecret === false & usingAdminTokenFallback === false
#        on the live container after recreate
#   3. Reconciles DEFAULT_USER_QUOTA_MICROS using exact src/config.mjs Number()
#      parsing (e.g. 1e6) and verifies the live container loaded the new quota
#   4. Optionally rotates shared WEB_PASSWORD with --rotate-web-password
# ==============================================================================

GATEWAY_DIR="${GATEWAY_DIR:-/opt/9router-gateway}"
ADMIN_DIR="${ADMIN_DIR:-/opt/9router-admin}"
AG_DIR="${AG_DIR:-/opt/antigravity-manager}"
GATEWAY_URL="${GATEWAY_URL:-http://127.0.0.1:20129}"
HEALTH_WAIT_ATTEMPTS="${HEALTH_WAIT_ATTEMPTS:-25}"
HEALTH_WAIT_SLEEP="${HEALTH_WAIT_SLEEP:-1}"
CADDY_WAIT_ATTEMPTS="${CADDY_WAIT_ATTEMPTS:-10}"
CADDY_WAIT_SLEEP="${CADDY_WAIT_SLEEP:-1}"

if [[ "${EUID}" -ne 0 && ( "$GATEWAY_DIR" == /opt/* || "$ADMIN_DIR" == /opt/* || "$AG_DIR" == /opt/* ) ]]; then
  echo "Vui long chay bang quyen root (sudo bash ...)." >&2
  exit 1
fi

KEEP_SIGNUP_QUOTA=0
ROTATE_WEB_PASSWORD=0
for arg in "$@"; do
  case "$arg" in
    --keep-signup-quota) KEEP_SIGNUP_QUOTA=1 ;;
    --rotate-web-password) ROTATE_WEB_PASSWORD=1 ;;
    *)
      echo "Tham so khong hop le: $arg" >&2
      echo "Cach dung: bash $0 [--keep-signup-quota] [--rotate-web-password]" >&2
      exit 1
      ;;
  esac
done

have_python3() {
  command -v python3 >/dev/null 2>&1 && python3 -c '' >/dev/null 2>&1
}

have_node() {
  command -v node >/dev/null 2>&1 && node -e '' >/dev/null 2>&1
}

trim_ws() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

# Preserve the FIRST run's recovery snapshot so retries never overwrite the original backup.
backup_once() {
  local src="$1" dst="$2"
  if [[ -f "$src" && ! -f "$dst" ]]; then
    cp -p "$src" "$dst"
    chmod 600 "$dst"
  fi
}

# Docker Compose-compatible .env reader:
# - When compose.yaml exists and docker compose is available, pipes `docker compose config --format json`
#   strictly over STDIN into the parser (only service name and key name are passed in argv; NEVER JSON/secrets).
# - Falls back to Compose-compatible .env parsing supporting '=' and ':', quotes + trailing '# comments',
#   ${VAR}/${VAR:-default}/$VAR interpolation outside single quotes, CRLF, and last-assignment-wins.
read_env_value() {
  local file="$1" key="$2" service="${3:-}"
  [[ -f "$file" ]] || return 0

  local dir
  dir="$(dirname -- "$file")"
  if [[ "${SKIP_COMPOSE_RESOLVE:-0}" != "1" && -n "$service" && -f "${dir}/compose.yaml" ]] \
    && command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    local resolved=""
    if have_python3; then
      if resolved="$((cd "$dir" && docker compose config --format json 2>/dev/null) | python3 -c '
import json, sys
try:
    cfg = json.load(sys.stdin)
    svc = (cfg.get("services") or {}).get(sys.argv[1])
    if not isinstance(svc, dict):
        sys.exit(1)
    env = svc.get("environment") or {}
    val = env.get(sys.argv[2])
    sys.stdout.write("" if val is None else str(val))
except Exception:
    sys.exit(1)
' "$service" "$key" 2>/dev/null)"; then
        printf '%s' "$resolved"
        return 0
      fi
    elif have_node; then
      if resolved="$((cd "$dir" && docker compose config --format json 2>/dev/null) | node -e '
const fs = require("node:fs");
try {
  const cfg = JSON.parse(fs.readFileSync(0, "utf8"));
  const svc = cfg?.services?.[process.argv[1]];
  if (!svc || typeof svc !== "object") process.exit(1);
  const val = svc.environment?.[process.argv[2]];
  process.stdout.write(val === undefined || val === null ? "" : String(val));
} catch {
  process.exit(1);
}
' "$service" "$key" 2>/dev/null)"; then
        printf '%s' "$resolved"
        return 0
      fi
    fi
  fi

  if have_python3; then
    python3 - "$file" "$key" <<'PYEOF'
import re, sys

path, target = sys.argv[1], sys.argv[2]
env_map = {}

def interpolate(text, lookup):
    def repl(m):
        if m.group(1) is not None:
            name = m.group(1)
            default = m.group(3)
            op = m.group(2)
            val = lookup.get(name)
            if op == ":-":
                return val if val else (default or "")
            if op == "-":
                return val if val is not None else (default or "")
            return "" if val is None else val
        name = m.group(4)
        return lookup.get(name, "")
    return re.sub(r'\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)', repl, text)

def parse_value(rhs, lookup):
    rhs = rhs.strip()
    if not rhs:
        return ""
    if rhs[0] == "'":
        end = rhs.find("'", 1)
        if end != -1:
            return rhs[1:end]
        return rhs[1:]
    if rhs[0] == '"':
        out = []
        i = 1
        while i < len(rhs):
            ch = rhs[i]
            if ch == "\\" and i + 1 < len(rhs):
                nxt = rhs[i + 1]
                out.append({"n": "\n", "r": "\r", "t": "\t", '"': '"', "\\": "\\", "$": "$"}.get(nxt, "\\" + nxt))
                i += 2
                continue
            if ch == '"':
                break
            out.append(ch)
            i += 1
        return interpolate("".join(out), lookup)
    rhs = re.sub(r'\s+#.*$', '', rhs).strip()
    return interpolate(rhs, lookup)

with open(path, "r", encoding="utf-8", errors="replace") as f:
    for raw in f:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        m = re.match(r'^([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|:)\s*(.*)$', line)
        if not m:
            continue
        k, rhs = m.group(1), m.group(2)
        env_map[k] = parse_value(rhs, env_map)

sys.stdout.write(env_map.get(target, ""))
PYEOF
  else
    declare -A env_map=()
    local line rhs k val rest i ch nxt var_name
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      line="${line#"${line%%[![:space:]]*}"}"
      [[ -z "$line" || "$line" == \#* ]] && continue
      if [[ "$line" == export\ * ]]; then
        line="${line#export }"
        line="${line#"${line%%[![:space:]]*}"}"
      fi
      if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[:=](.*)$ ]]; then
        k="${BASH_REMATCH[1]}"
        rhs="${BASH_REMATCH[2]}"
        rhs="${rhs#"${rhs%%[![:space:]]*}"}"
        val=""
        if [[ "$rhs" == \'* ]]; then
          rest="${rhs#\'}"
          val="${rest%%\'*}"
        elif [[ "$rhs" == \"* ]]; then
          val=""
          i=1
          while (( i < ${#rhs} )); do
            ch="${rhs:i:1}"
            if [[ "$ch" == "\\" && $((i + 1)) -lt ${#rhs} ]]; then
              nxt="${rhs:i+1:1}"
              case "$nxt" in
                \"|\\|\$) val+="$nxt" ;;
                *) val+="\\$nxt" ;;
              esac
              i=$((i + 2))
              continue
            fi
            [[ "$ch" == '"' ]] && break
            val+="$ch"
            i=$((i + 1))
          done
          while [[ "$val" =~ \$\{([A-Za-z_][A-Za-z0-9_]*)\} ]]; do
            var_name="${BASH_REMATCH[1]}"
            val="${val//\$\{$var_name\}/${env_map[$var_name]:-}}"
          done
          while [[ "$val" =~ \$([A-Za-z_][A-Za-z0-9_]*) ]]; do
            var_name="${BASH_REMATCH[1]}"
            val="${val//\$$var_name/${env_map[$var_name]:-}}"
          done
        else
          rhs="${rhs%%[[:space:]]#*}"
          val="${rhs%"${rhs##*[![:space:]]}"}"
          while [[ "$val" =~ \$\{([A-Za-z_][A-Za-z0-9_]*)\} ]]; do
            var_name="${BASH_REMATCH[1]}"
            val="${val//\$\{$var_name\}/${env_map[$var_name]:-}}"
          done
          while [[ "$val" =~ \$([A-Za-z_][A-Za-z0-9_]*) ]]; do
            var_name="${BASH_REMATCH[1]}"
            val="${val//\$$var_name/${env_map[$var_name]:-}}"
          done
        fi
        env_map["$k"]="$val"
      fi
    done < "$file"
    printf '%s' "${env_map[$key]:-}"
  fi
}

# Parses DEFAULT_USER_QUOTA_MICROS using the exact JS Number() + Number.isSafeInteger() rules from src/config.mjs.
# Empty/whitespace resolves to 0. Exits non-zero on invalid, negative, fractional, or unsafe values.
parse_gateway_quota_micros() {
  local raw="$1"
  if have_node; then
    printf '%s' "$raw" | node -e '
const fs = require("node:fs");
const raw = fs.readFileSync(0, "utf8");
const parsed = Number(raw);
if (!Number.isSafeInteger(parsed) || parsed < 0) process.exit(1);
process.stdout.write(String(parsed));
' 2>/dev/null
    return $?
  fi
  if have_python3; then
    printf '%s' "$raw" | python3 -c '
import math, re, sys
s = sys.stdin.read().strip()
if s == "":
    sys.stdout.write("0")
    sys.exit(0)
MAX_SAFE = 9007199254740991
try:
    if re.fullmatch(r"0[xX][0-9a-fA-F]+", s):
        val = int(s, 16)
    elif re.fullmatch(r"0[oO][0-7]+", s):
        val = int(s, 8)
    elif re.fullmatch(r"0[bB][01]+", s):
        val = int(s, 2)
    elif re.fullmatch(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?", s):
        f = float(s)
        if not math.isfinite(f) or not f.is_integer():
            sys.exit(1)
        val = int(f)
    else:
        sys.exit(1)
    if val < 0 or val > MAX_SAFE:
        sys.exit(1)
    sys.stdout.write(str(val))
except Exception:
    sys.exit(1)
' 2>/dev/null
    return $?
  fi
  local s
  s="$(trim_ws "$raw")"
  if [[ -z "$s" ]]; then
    printf '0'
    return 0
  fi
  if [[ "$s" =~ ^\+?[0-9]+$ ]]; then
    printf '%s' "$((10#${s#+}))"
    return 0
  fi
  return 1
}

# Atomically applies multiple KEY=VALUE updates and/or !KEY removals in ONE temp file + single mv
apply_env_changes_atomic() {
  local file="$1"
  shift
  local dir tmp
  dir="$(dirname -- "$file")"
  tmp="$(mktemp "${dir}/.env.harden.XXXXXX")"
  chmod 600 "$tmp"
  trap 'rm -f -- "$tmp"' RETURN

  local -a remove_keys=()
  local -a set_pairs=()
  local spec k
  for spec in "$@"; do
    if [[ "$spec" == !* ]]; then
      remove_keys+=("${spec#!}")
    else
      k="${spec%%=*}"
      remove_keys+=("$k")
      set_pairs+=("$spec")
    fi
  done

  if [[ -f "$file" ]]; then
    local line trimmed drop key_check
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      trimmed="${line#"${line%%[![:space:]]*}"}"
      if [[ "$trimmed" == export\ * ]]; then
        trimmed="${trimmed#export }"
        trimmed="${trimmed#"${trimmed%%[![:space:]]*}"}"
      fi
      drop=0
      for key_check in "${remove_keys[@]}"; do
        if [[ "$trimmed" =~ ^${key_check}[[:space:]]*[:=] ]]; then
          drop=1
          break
        fi
      done
      if [[ "$drop" -eq 0 ]]; then
        printf '%s\n' "$line" >> "$tmp"
      fi
    done < "$file"
  fi

  for spec in "${set_pairs[@]}"; do
    printf '%s\n' "$spec" >> "$tmp"
  done

  chmod 600 "$tmp"
  mv -f -- "$tmp" "$file"
  trap - RETURN
}

verify_caddy_loopback() {
  local listeners=""
  local attempt
  for attempt in $(seq 1 "$CADDY_WAIT_ATTEMPTS"); do
    if command -v ss >/dev/null 2>&1; then
      listeners="$(ss -H -ltn '( sport = :20130 )' 2>/dev/null | awk '{print $4}' || true)"
    elif command -v netstat >/dev/null 2>&1; then
      listeners="$(netstat -ltn 2>/dev/null | awk '$4 ~ /:20130$/ {print $4}' || true)"
    else
      echo "  [LOI] Khong co lenh ss hoac netstat de xac minh dia chi lang nghe cua cong 20130." >&2
      return 1
    fi
    if [[ -n "$listeners" ]]; then
      break
    fi
    sleep "$CADDY_WAIT_SLEEP"
  done

  if [[ -z "$listeners" ]]; then
    echo "  [LOI] Khong thay tien trinh nao lang nghe cong 20130 sau khi khoi dong lai 9router-admin-proxy." >&2
    return 1
  fi

  local addr has_loopback=0
  while IFS= read -r addr; do
    [[ -z "$addr" ]] && continue
    case "$addr" in
      127.0.0.1:20130|"[::1]:20130"|"::1:20130")
        has_loopback=1
        ;;
      *)
        echo "  [LOI] Cong 20130 van dang mo tren giao dien khong phai loopback: ${addr}" >&2
        return 1
        ;;
    esac
  done <<< "$listeners"

  if [[ "$has_loopback" -ne 1 ]]; then
    echo "  [LOI] Khong xac nhan duoc 127.0.0.1:20130 dang lang nghe." >&2
    return 1
  fi
  return 0
}

recreate_gateway() {
  if ! (cd "$GATEWAY_DIR" && docker compose up -d --force-recreate); then
    echo "  [LOI] Khoi dong lai container gateway that bai." >&2
    return 1
  fi
  wait_gateway_healthy
}

wait_gateway_healthy() {
  local gw_ok=""
  for _ in $(seq 1 "$HEALTH_WAIT_ATTEMPTS"); do
    gw_ok=$(curl --silent --max-time 2 "${GATEWAY_URL}/healthz" || true)
    if [[ "$gw_ok" == '{"status":"ok"}' ]]; then
      return 0
    fi
    sleep "$HEALTH_WAIT_SLEEP"
  done
  echo "LOI: Gateway tai ${GATEWAY_URL} chua khoi dong lai thanh cong." >&2
  docker compose -f "${GATEWAY_DIR}/compose.yaml" logs --tail 25 >&2 || true
  return 1
}

fetch_vault_status() {
  local token="$1"
  local tmp_body code
  tmp_body="$(mktemp)"
  chmod 600 "$tmp_body"
  code="$(printf 'header = "Authorization: Bearer %s"\n' "$token" | \
    curl --config - --silent --max-time 8 -o "$tmp_body" -w '%{http_code}' "${GATEWAY_URL}/admin/v1/vault/status" || true)"
  VAULT_HTTP_CODE="${code:-000}"
  VAULT_BODY="$(cat "$tmp_body" 2>/dev/null || true)"
  rm -f -- "$tmp_body"
}

fetch_live_public_quota() {
  local tmp_body code
  tmp_body="$(mktemp)"
  chmod 600 "$tmp_body"
  code="$(curl --silent --max-time 8 -o "$tmp_body" -w '%{http_code}' "${GATEWAY_URL}/api/public/models" || true)"
  PUBLIC_HTTP_CODE="${code:-000}"
  LIVE_QUOTA=""
  if [[ "$PUBLIC_HTTP_CODE" == "200" ]]; then
    if have_python3; then
      LIVE_QUOTA="$(python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
    v = d.get("defaultUserQuotaMicros")
    if isinstance(v, bool) or not isinstance(v, int) or v < 0:
        sys.exit(1)
    sys.stdout.write(str(v))
except Exception:
    sys.exit(1)
' < "$tmp_body" 2>/dev/null || true)"
    elif have_node; then
      LIVE_QUOTA="$(node -e '
const fs = require("node:fs");
try {
  const d = JSON.parse(fs.readFileSync(0, "utf8"));
  if (!Number.isSafeInteger(d.defaultUserQuotaMicros) || d.defaultUserQuotaMicros < 0) process.exit(1);
  process.stdout.write(String(d.defaultUserQuotaMicros));
} catch {
  process.exit(1);
}
' < "$tmp_body" 2>/dev/null || true)"
    fi
  fi
  rm -f -- "$tmp_body"
}

# Reads Vault status JSON strictly from STDIN (never argv) and checks the requested invariant mode:
#   precheck     : all encrypted keys decrypt with current primary (0 previousDecryptable, 0 undecryptable)
#   before-drop  : all encrypted keys decrypt with explicit primary (usingAdminTokenFallback=false)
#   after-drop   : same as before-drop PLUS hasPreviousSecret=false on the live container
#   check-loaded : exits 0 iff live container has usingAdminTokenFallback=false AND hasPreviousSecret=false AND all decryptable
#   has-previous : exits 0 iff live container has hasPreviousSecret=true
check_vault_status_mode() {
  local mode="$1" json_body="$2"
  if have_python3; then
    printf '%s' "$json_body" | python3 -c '
import json, sys
mode = sys.argv[1]
try:
    d = json.load(sys.stdin)
except Exception:
    print("Phan hoi vault/status khong hop le.", file=sys.stderr)
    sys.exit(1)
all_primary = (
    d.get("readyToDropPrevious") is True
    and d.get("previousDecryptable") == 0
    and d.get("undecryptable") == 0
    and isinstance(d.get("totalEncrypted"), int)
    and d.get("primaryDecryptable") == d.get("totalEncrypted")
)
using_fallback = d.get("usingAdminTokenFallback")
has_prev = d.get("hasPreviousSecret")
if mode == "precheck":
    ok = all_primary
elif mode == "before-drop":
    ok = all_primary and using_fallback is False
elif mode in ("after-drop", "check-loaded"):
    ok = all_primary and using_fallback is False and has_prev is False
elif mode == "has-previous":
    ok = has_prev is True
else:
    sys.exit(1)
print(
    "totalEncrypted=%s primaryDecryptable=%s previousDecryptable=%s undecryptable=%s "
    "usingAdminTokenFallback=%s hasPreviousSecret=%s"
    % (
        d.get("totalEncrypted"),
        d.get("primaryDecryptable"),
        d.get("previousDecryptable"),
        d.get("undecryptable"),
        using_fallback,
        has_prev,
    )
)
sys.exit(0 if ok else 1)
' "$mode"
  else
    printf '%s' "$json_body" | node -e '
const fs = require("node:fs");
const mode = process.argv[1];
let d;
try {
  d = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  console.error("Phan hoi vault/status khong hop le.");
  process.exit(1);
}
const allPrimary = d.readyToDropPrevious === true
  && d.previousDecryptable === 0
  && d.undecryptable === 0
  && Number.isInteger(d.totalEncrypted)
  && d.primaryDecryptable === d.totalEncrypted;
let ok = false;
if (mode === "precheck") ok = allPrimary;
else if (mode === "before-drop") ok = allPrimary && d.usingAdminTokenFallback === false;
else if (mode === "after-drop" || mode === "check-loaded") ok = allPrimary && d.usingAdminTokenFallback === false && d.hasPreviousSecret === false;
else if (mode === "has-previous") ok = d.hasPreviousSecret === true;
console.log(`totalEncrypted=${d.totalEncrypted} primaryDecryptable=${d.primaryDecryptable} previousDecryptable=${d.previousDecryptable} undecryptable=${d.undecryptable} usingAdminTokenFallback=${d.usingAdminTokenFallback} hasPreviousSecret=${d.hasPreviousSecret}`);
process.exit(ok ? 0 : 1);
' "$mode"
  fi
}

echo "=== [1/4] Kiem tra & khoa Caddy Admin Proxy ve 127.0.0.1:20130 ==="
caddy_status="skipped-no-caddyfile"
if [[ -f "${ADMIN_DIR}/Caddyfile" ]]; then
  if grep -qE '^[[:space:]]*:20130[[:space:]]*\{' "${ADMIN_DIR}/Caddyfile" \
    && ! grep -qE '^[[:space:]]*bind[[:space:]]+127\.0\.0\.1' "${ADMIN_DIR}/Caddyfile"; then
    backup_once "${ADMIN_DIR}/Caddyfile" "${ADMIN_DIR}/Caddyfile.pre-harden.bak"
    sed -i -E 's/^([[:space:]]*:20130[[:space:]]*\{)$/\1\n  bind 127.0.0.1/' "${ADMIN_DIR}/Caddyfile"
    if ! docker container inspect 9router-admin-proxy >/dev/null 2>&1; then
      echo "  [LOI] Da cap nhat Caddyfile nhung khong tim thay container 9router-admin-proxy de khoi dong lai." >&2
      exit 1
    fi
    if ! docker restart 9router-admin-proxy >/dev/null; then
      echo "  [LOI] Khoi dong lai 9router-admin-proxy that bai." >&2
      exit 1
    fi
  fi
  if docker container inspect 9router-admin-proxy >/dev/null 2>&1; then
    verify_caddy_loopback
    caddy_status="verified"
    echo "  [OK] Da xac minh cong 20130 chi lang nghe tren 127.0.0.1 (khong mo ra ngoai)."
  else
    caddy_status="skipped-no-container"
    echo "  [BO QUA] Co ${ADMIN_DIR}/Caddyfile nhung container 9router-admin-proxy khong ton tai."
  fi
else
  echo "  [BO QUA] Khong tim thay ${ADMIN_DIR}/Caddyfile."
fi

GW_ENV="${GATEWAY_DIR}/.env"
echo "=== [2/4] Kiem tra phien ban Gateway & doi soat trang thai Vault ==="
if [[ -f "$GW_ENV" ]]; then
  backup_once "$GW_ENV" "${GW_ENV}.pre-harden.bak"

  current_vault="$(trim_ws "$(read_env_value "$GW_ENV" "KEY_VAULT_SECRET" "gateway")")"
  current_prev_vault="$(trim_ws "$(read_env_value "$GW_ENV" "KEY_VAULT_PREVIOUS_SECRET" "gateway")")"
  current_admin_token="$(read_env_value "$GW_ENV" "ADMIN_TOKEN" "gateway")"
  current_quota_raw="$(read_env_value "$GW_ENV" "DEFAULT_USER_QUOTA_MICROS" "gateway")"
  current_invite="$(trim_ws "$(read_env_value "$GW_ENV" "INVITE_CODE" "gateway")")"

  if ! current_quota_num="$(parse_gateway_quota_micros "$current_quota_raw")"; then
    echo "  [LOI] Gia tri DEFAULT_USER_QUOTA_MICROS trong $GW_ENV khong hop le theo quy tac gateway (so nguyen khong am)." >&2
    exit 1
  fi

  if [[ -z "$current_admin_token" ]]; then
    echo "  [LOI] Khong doc duoc ADMIN_TOKEN tu $GW_ENV de xac minh trang thai Gateway." >&2
    exit 1
  fi

  # Ensure gateway is reachable; if it stopped mid-flight during a previous run, bring it up first.
  fetch_vault_status "$current_admin_token"
  if [[ "$VAULT_HTTP_CODE" == "000" ]]; then
    echo "  [INFO] Gateway khong phan hoi (co the bi dung giua chung o lan chay truoc) — dang khoi dong lai de phuc hoi..."
    recreate_gateway
    fetch_vault_status "$current_admin_token"
  fi
  if [[ "$VAULT_HTTP_CODE" != "200" ]]; then
    echo "  [LOI] Gateway hien tai tra HTTP ${VAULT_HTTP_CODE} cho /admin/v1/vault/status (image cu hoac ADMIN_TOKEN chua dong bo)." >&2
    echo "        Hay chay 'deploy-web' truoc roi chay lai script nay. Chua thay doi $GW_ENV." >&2
    exit 1
  fi

  declare -a env_updates=()
  WANT_VAULT_VERIFY_DROP=0
  VERIFY_FINAL_VAULT=0
  FORCE_GATEWAY_RECREATE=0

  if [[ -z "$current_vault" ]]; then
    if [[ -n "$current_prev_vault" ]]; then
      # If .env has KEY_VAULT_PREVIOUS_SECRET without KEY_VAULT_SECRET, ensure the live container loaded it
      # before verifying whether any stored key still depends on that previous secret.
      if ! check_vault_status_mode "has-previous" "$VAULT_BODY" >/dev/null 2>&1; then
        echo "  [INFO] Container chua nap KEY_VAULT_PREVIOUS_SECRET hien co trong .env — dang khoi dong lai de doi soat truoc..."
        recreate_gateway
        fetch_vault_status "$current_admin_token"
        if [[ "$VAULT_HTTP_CODE" != "200" ]]; then
          echo "  [LOI] Khong doc duoc /admin/v1/vault/status sau khoi dong lai (HTTP ${VAULT_HTTP_CODE})." >&2
          exit 1
        fi
      fi
      if ! pre_summary="$(check_vault_status_mode "precheck" "$VAULT_BODY")"; then
        echo "  [LOI] Phat hien KEY_VAULT_PREVIOUS_SECRET da co san nhung chua co KEY_VAULT_SECRET, va van con key phu thuoc khoa du phong:" >&2
        echo "        $pre_summary" >&2
        echo "        Giu nguyen KEY_VAULT_PREVIOUS_SECRET de tranh mat quyen sao chep key cu." >&2
        exit 1
      fi
      echo "  [INFO] KEY_VAULT_PREVIOUS_SECRET cu khong con key nao phu thuoc ($pre_summary); an toan de tao KEY_VAULT_SECRET moi."
    fi
    new_vault="$(openssl rand -hex 32)"
    env_updates+=("KEY_VAULT_SECRET=${new_vault}" "KEY_VAULT_PREVIOUS_SECRET=${current_admin_token}")
    unset new_vault
    WANT_VAULT_VERIFY_DROP=1
    FORCE_GATEWAY_RECREATE=1
    echo "  [INFO] Se ghi dong thoi KEY_VAULT_SECRET moi va KEY_VAULT_PREVIOUS_SECRET (atomic) de ma hoa lai SQLite."
  elif [[ -n "$current_prev_vault" ]]; then
    # Resume path A: .env still has both KEY_VAULT_SECRET and KEY_VAULT_PREVIOUS_SECRET.
    # Always recreate container so .env is guaranteed loaded and startup re-encryption runs before drop check.
    WANT_VAULT_VERIFY_DROP=1
    FORCE_GATEWAY_RECREATE=1
    echo "  [INFO] Phat hien KEY_VAULT_PREVIOUS_SECRET con ton tai — se tao lai container va xac minh truoc khi go bo."
  else
    # Resume path B: .env already has KEY_VAULT_SECRET and NO KEY_VAULT_PREVIOUS_SECRET.
    # Compare against LIVE container state (e.g. if a previous run dropped KEY_VAULT_PREVIOUS_SECRET from .env
    # and crashed before recreating the container!).
    if live_vault_summary="$(check_vault_status_mode "check-loaded" "$VAULT_BODY")"; then
      echo "  [OK] Vault da dong bo giua .env va container dang chay: $live_vault_summary"
    else
      echo "  [INFO] Trang thai Vault tren container chua khop .env ($live_vault_summary) — se tao lai container va xac minh lai."
      FORCE_GATEWAY_RECREATE=1
      VERIFY_FINAL_VAULT=1
    fi
  fi

  echo "=== [3/4] Kiem tra & dong bo quota dang ky cong khai (chong farm tai khoan ao) ==="
  desired_quota="$current_quota_num"
  if [[ "$KEEP_SIGNUP_QUOTA" -eq 0 && "$current_quota_num" -gt 0 && -z "$current_invite" ]]; then
    env_updates+=("DEFAULT_USER_QUOTA_MICROS=0")
    desired_quota="0"
    FORCE_GATEWAY_RECREATE=1
    echo "  [INFO] Se chuyen DEFAULT_USER_QUOTA_MICROS tu ${current_quota_num} ve 0."
  fi

  fetch_live_public_quota
  if [[ "$PUBLIC_HTTP_CODE" != "200" || -z "$LIVE_QUOTA" ]]; then
    echo "  [LOI] Khong doc duoc defaultUserQuotaMicros tu ${GATEWAY_URL}/api/public/models (HTTP ${PUBLIC_HTTP_CODE})." >&2
    exit 1
  fi
  if [[ "$LIVE_QUOTA" != "$desired_quota" ]]; then
    echo "  [INFO] Quota tren container (${LIVE_QUOTA}) chua khop cau hinh muc tieu (${desired_quota}) — se tao lai container."
    FORCE_GATEWAY_RECREATE=1
  elif [[ "$desired_quota" == "$current_quota_num" ]]; then
    echo "  [OK] Quota dang ky cong khai da an toan va khop container (DEFAULT_USER_QUOTA_MICROS=${desired_quota}, INVITE_CODE=$( [[ -n "$current_invite" ]] && echo 'set' || echo 'unset' ))."
  fi

  if (( ${#env_updates[@]} > 0 )); then
    apply_env_changes_atomic "$GW_ENV" "${env_updates[@]}"
  fi

  if [[ "$FORCE_GATEWAY_RECREATE" -eq 1 ]]; then
    echo "  -> Dang khoi dong lai Gateway de nap .env moi..."
    recreate_gateway
  fi

  if [[ "$WANT_VAULT_VERIFY_DROP" -eq 1 ]]; then
    fetch_vault_status "$current_admin_token"
    if [[ "$VAULT_HTTP_CODE" != "200" ]]; then
      echo "  [LOI] Khong doc duoc /admin/v1/vault/status sau khoi dong lai (HTTP ${VAULT_HTTP_CODE}). Giu nguyen KEY_VAULT_PREVIOUS_SECRET." >&2
      exit 1
    fi
    if ! vault_summary="$(check_vault_status_mode "before-drop" "$VAULT_BODY")"; then
      echo "  [LOI] Chua the bo KEY_VAULT_PREVIOUS_SECRET vi con ban ghi chua giai ma duoc bang khoa chinh:" >&2
      echo "        $vault_summary" >&2
      exit 1
    fi
    echo "  [OK] Xac minh Vault thanh cong truoc khi go khoa cu: $vault_summary"
    apply_env_changes_atomic "$GW_ENV" "!KEY_VAULT_PREVIOUS_SECRET"
    recreate_gateway

    fetch_vault_status "$current_admin_token"
    if [[ "$VAULT_HTTP_CODE" != "200" ]] || ! final_summary="$(check_vault_status_mode "after-drop" "$VAULT_BODY")"; then
      echo "  [LOI] Xac minh Vault sau khi go KEY_VAULT_PREVIOUS_SECRET that bai! Kiem tra ban sao luu ${GW_ENV}.pre-harden.bak." >&2
      exit 1
    fi
    echo "  [OK] Da go KEY_VAULT_PREVIOUS_SECRET va xac minh 100% key giai ma bang khoa moi (hasPreviousSecret=False): $final_summary"
  elif [[ "$VERIFY_FINAL_VAULT" -eq 1 ]]; then
    fetch_vault_status "$current_admin_token"
    final_summary=""
    if [[ "$VAULT_HTTP_CODE" != "200" ]] || ! final_summary="$(check_vault_status_mode "after-drop" "$VAULT_BODY")"; then
      echo "  [LOI] Xac minh Vault tren container sau khoi dong lai that bai (${final_summary:-HTTP ${VAULT_HTTP_CODE}})! Kiem tra ${GW_ENV}.pre-harden.bak." >&2
      exit 1
    fi
    echo "  [OK] Da dong bo & xac minh Vault tren container (hasPreviousSecret=False): $final_summary"
  fi

  # Final live verification that container actually loaded desired DEFAULT_USER_QUOTA_MICROS
  if [[ "$FORCE_GATEWAY_RECREATE" -eq 1 ]]; then
    fetch_live_public_quota
    if [[ "$PUBLIC_HTTP_CODE" != "200" || "$LIVE_QUOTA" != "$desired_quota" ]]; then
      echo "  [LOI] Container sau khoi dong lai van bao defaultUserQuotaMicros=${LIVE_QUOTA:-unknown}, ky vong ${desired_quota}." >&2
      exit 1
    fi
    echo "  [OK] Da xac minh container da nap DEFAULT_USER_QUOTA_MICROS=${LIVE_QUOTA}."
  fi

  unset current_vault current_prev_vault current_admin_token current_quota_raw current_quota_num current_invite desired_quota
else
  echo "  [BO QUA] Khong tim thay $GW_ENV."
fi

echo "=== [4/4] Kiem tra tach biet mat khau ADMIN_PASSWORD va WEB_PASSWORD ==="
AG_ENV="${AG_DIR}/.env"
if [[ -f "$GW_ENV" && -f "$AG_ENV" ]]; then
  gw_admin_pw="$(read_env_value "$GW_ENV" "ADMIN_PASSWORD" "gateway")"
  web_pw="$(read_env_value "$AG_ENV" "WEB_PASSWORD" "antigravity-manager")"
  if [[ -n "$gw_admin_pw" && -n "$web_pw" && "$gw_admin_pw" == "$web_pw" ]]; then
    if [[ "$ROTATE_WEB_PASSWORD" -eq 1 ]]; then
      backup_once "$AG_ENV" "${AG_ENV}.pre-harden.bak"
      new_web_pw="$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9@#%!' | head -c 16)"
      apply_env_changes_atomic "$AG_ENV" "WEB_PASSWORD=${new_web_pw}"
      unset new_web_pw
      (cd "$AG_DIR" && docker compose up -d --force-recreate)
      echo "  [OK] Da tao WEB_PASSWORD rieng trong $AG_ENV va khoi dong lai antigravity-manager."
    else
      echo "  [CANH BAO] WEB_PASSWORD va ADMIN_PASSWORD van dang giong nhau."
      echo "             Chay lai voi co --rotate-web-password de tach rieng mat khau admin.tiencoder.tech."
    fi
  else
    echo "  [OK] Mat khau manage.tiencoder.tech va admin.tiencoder.tech da tach biet."
  fi
  unset gw_admin_pw web_pw
else
  echo "  [BO QUA] Khong du file .env de doi chieu."
fi

echo ""
echo "HARDEN READY: Da hoan tat gia co an toan VPS hien tai (caddy_loopback=${caddy_status})."
