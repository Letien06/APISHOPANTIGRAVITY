#!/usr/bin/env bash
set -euo pipefail

stage_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"

GATEWAY_DIR="${GATEWAY_DIR:-/opt/9router-gateway}"
FRONTEND_DIR="${FRONTEND_DIR:-/opt/9router-frontend}"
ADMIN_DIR="${ADMIN_DIR:-/opt/9router-admin}"
AG_DIR="${AG_DIR:-/opt/antigravity-manager}"
GATEWAY_URL="${GATEWAY_URL:-http://127.0.0.1:20129}"
CADDY_WAIT_ATTEMPTS="${CADDY_WAIT_ATTEMPTS:-10}"
CADDY_WAIT_SLEEP="${CADDY_WAIT_SLEEP:-1}"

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

# Docker Compose-compatible .env reader:
# - Pipes `docker compose config --format json` strictly over STDIN into the parser
#   (only service name and key name are passed in argv; NEVER JSON/secrets).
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

verify_caddy_loopback() {
  local listeners=""
  local attempt
  for attempt in $(seq 1 "$CADDY_WAIT_ATTEMPTS"); do
    if command -v ss >/dev/null 2>&1; then
      listeners="$(ss -H -ltn '( sport = :20130 )' 2>/dev/null | awk '{print $4}' || true)"
    elif command -v netstat >/dev/null 2>&1; then
      listeners="$(netstat -ltn 2>/dev/null | awk '$4 ~ /:20130$/ {print $4}' || true)"
    else
      echo "  [LOI] Khong co lenh ss hoac netstat de xac minh cong 20130 chi nghe tren 127.0.0.1." >&2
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
        echo "  [LOI] Cong 20130 van dang lang nghe tren giao dien khong phai loopback: ${addr}" >&2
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

echo "==> 1/3 Cap nhat backend (${GATEWAY_DIR}/src — giu nguyen .env, models.json, SQLite)"
mkdir -p "${GATEWAY_DIR}/src"
cp -f "$stage_dir/src/config.mjs" "${GATEWAY_DIR}/src/config.mjs"
cp -f "$stage_dir/src/store.mjs" "${GATEWAY_DIR}/src/store.mjs"
cp -f "$stage_dir/src/server.mjs" "${GATEWAY_DIR}/src/server.mjs"
cp -f "$stage_dir/src/upstream.mjs" "${GATEWAY_DIR}/src/upstream.mjs"

(cd "$GATEWAY_DIR" && docker compose up -d --build)

for attempt in {1..20}; do
  gw_ok=$(curl --silent --max-time 2 "${GATEWAY_URL}/healthz" || true)
  if [[ "$gw_ok" == '{"status":"ok"}' ]]; then
    break
  fi
  sleep 1
done
if [[ "$gw_ok" != '{"status":"ok"}' ]]; then
  echo "LOI: Gateway tai ${GATEWAY_URL} chua khoi dong thanh cong." >&2
  docker compose -f "${GATEWAY_DIR}/compose.yaml" logs --tail 25 >&2 || true
  exit 1
fi

echo "==> 2/3 Cap nhat frontend (${FRONTEND_DIR}/frontend)"
mkdir -p "$FRONTEND_DIR"
rm -rf "${FRONTEND_DIR}/frontend"
cp -r "$stage_dir/frontend" "${FRONTEND_DIR}/frontend"
bash "${FRONTEND_DIR}/frontend/install-frontend-vps.sh"

echo "==> 3/3 Kiem tra & cung co an toan cau hinh VPS hien tai"
warnings=0
caddy_status="skipped-no-caddyfile"
if [[ -f "${ADMIN_DIR}/Caddyfile" ]]; then
  if grep -qE '^[[:space:]]*:20130[[:space:]]*\{' "${ADMIN_DIR}/Caddyfile" \
    && ! grep -qE '^[[:space:]]*bind[[:space:]]+127\.0\.0\.1' "${ADMIN_DIR}/Caddyfile"; then
    if [[ ! -f "${ADMIN_DIR}/Caddyfile.bak" ]]; then
      cp -p "${ADMIN_DIR}/Caddyfile" "${ADMIN_DIR}/Caddyfile.bak"
    fi
    sed -i -E 's/^([[:space:]]*:20130[[:space:]]*\{)$/\1\n  bind 127.0.0.1/' "${ADMIN_DIR}/Caddyfile"
    if docker container inspect 9router-admin-proxy >/dev/null 2>&1; then
      if ! docker restart 9router-admin-proxy >/dev/null; then
        echo "  [LOI] Khoi dong lai 9router-admin-proxy that bai! Kiem tra ${ADMIN_DIR}/Caddyfile." >&2
        exit 1
      fi
    else
      echo "  [CANH BAO] Da cap nhat Caddyfile nhung khong tim thay container 9router-admin-proxy." >&2
      warnings=$((warnings + 1))
      caddy_status="skipped-no-container"
    fi
  fi
  if docker container inspect 9router-admin-proxy >/dev/null 2>&1; then
    if verify_caddy_loopback; then
      caddy_status="verified"
      echo "  [OK] Da xac minh cong Caddy 20130 chi lang nghe tren 127.0.0.1."
    else
      exit 1
    fi
  elif [[ "$caddy_status" == "skipped-no-caddyfile" ]]; then
    caddy_status="skipped-no-container"
    echo "  [CANH BAO] Co ${ADMIN_DIR}/Caddyfile nhung khong tim thay container 9router-admin-proxy de xac minh cong 20130." >&2
    warnings=$((warnings + 1))
  fi
else
  echo "  [BO QUA] Khong tim thay ${ADMIN_DIR}/Caddyfile."
fi

if [[ -f "${GATEWAY_DIR}/.env" ]]; then
  gw_quota_raw="$(read_env_value "${GATEWAY_DIR}/.env" DEFAULT_USER_QUOTA_MICROS gateway)"
  gw_invite="$(trim_ws "$(read_env_value "${GATEWAY_DIR}/.env" INVITE_CODE gateway)")"
  gw_vault="$(trim_ws "$(read_env_value "${GATEWAY_DIR}/.env" KEY_VAULT_SECRET gateway)")"
  gw_admin_pw="$(read_env_value "${GATEWAY_DIR}/.env" ADMIN_PASSWORD gateway)"

  if gw_quota_num="$(parse_gateway_quota_micros "$gw_quota_raw")"; then
    if [[ "$gw_quota_num" -gt 0 && -z "$gw_invite" ]]; then
      echo "  [CANH BAO] DEFAULT_USER_QUOTA_MICROS=${gw_quota_num} > 0 ma chua dat INVITE_CODE (co nguy co farm tai khoan ao)." >&2
      warnings=$((warnings + 1))
    fi
  else
    echo "  [CANH BAO] DEFAULT_USER_QUOTA_MICROS trong ${GATEWAY_DIR}/.env khong hop le theo quy tac gateway." >&2
    warnings=$((warnings + 1))
  fi
  if [[ -z "$gw_vault" ]]; then
    echo "  [CANH BAO] Chua dat KEY_VAULT_SECRET doc lap voi ADMIN_TOKEN trong ${GATEWAY_DIR}/.env." >&2
    warnings=$((warnings + 1))
  fi
  if [[ -f "${AG_DIR}/.env" && -n "$gw_admin_pw" ]]; then
    web_pw="$(read_env_value "${AG_DIR}/.env" WEB_PASSWORD antigravity-manager)"
    if [[ -n "$web_pw" && "$web_pw" == "$gw_admin_pw" ]]; then
      echo "  [CANH BAO] WEB_PASSWORD (admin.tiencoder.tech) dang dung chung mat khau voi ADMIN_PASSWORD (manage.tiencoder.tech)." >&2
      warnings=$((warnings + 1))
    fi
    unset web_pw
  fi
  unset gw_quota_raw gw_quota_num gw_invite gw_vault gw_admin_pw
fi

if (( warnings > 0 )); then
  echo "  -> De tu dong gia co an toan .env + xoay KEY_VAULT_SECRET khong mat key cu, chay:" >&2
  echo "     bash \"$stage_dir/deploy/harden-existing-vps.sh\"" >&2
fi

echo "UPDATE READY: backend + frontend updated (caddy_loopback=${caddy_status})."
