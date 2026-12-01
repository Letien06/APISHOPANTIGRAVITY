#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# TienCoder API - Safe In-Place Hardening for Existing Running VPS
# Idempotent, atomic .env updates, zero key-loss verification:
#   1. Binds Caddy :20130 to 127.0.0.1 and VERIFIES the live TCP listener
#   2. Verifies the running gateway image supports /admin/v1/vault/status BEFORE
#      rotating KEY_VAULT_SECRET; writes KEY_VAULT_SECRET + KEY_VAULT_PREVIOUS_SECRET
#      atomically in a single file replacement, verifies 100% of encrypted keys
#      decrypt with the new primary key, and ONLY THEN removes the previous secret
#   3. Sets DEFAULT_USER_QUOTA_MICROS=0 when INVITE_CODE is unset (use
#      --keep-signup-quota to opt out), parsing .env with Compose quote semantics
#   4. Optionally rotates shared WEB_PASSWORD with --rotate-web-password
# ==============================================================================

if [[ "${EUID}" -ne 0 ]]; then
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

# Docker Compose-compatible .env reader (last assignment wins, handles quotes, spaces, inline comments, CRLF)
read_env_value() {
  local file="$1" key="$2"
  [[ -f "$file" ]] || return 0
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$file" "$key" <<'PYEOF'
import re, sys
path, target = sys.argv[1], sys.argv[2]
val = ""
with open(path, "r", encoding="utf-8", errors="replace") as f:
    for raw in f:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        m = re.match(r'^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$', line)
        if not m or m.group(1) != target:
            continue
        rhs = m.group(2).strip()
        if len(rhs) >= 2 and rhs[0] == rhs[-1] and rhs[0] in ("'", '"'):
            q = rhs[0]
            rhs = rhs[1:-1]
            if q == '"':
                rhs = rhs.replace('\\"', '"').replace('\\\\', '\\')
        else:
            rhs = re.sub(r'\s+#.*$', '', rhs).strip()
        val = rhs
sys.stdout.write(val)
PYEOF
  else
    local line rhs last=""
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      line="${line#"${line%%[![:space:]]*}"}"
      [[ -z "$line" || "$line" == \#* ]] && continue
      if [[ "$line" == export\ * ]]; then
        line="${line#export }"
        line="${line#"${line%%[![:space:]]*}"}"
      fi
      if [[ "$line" =~ ^${key}[[:space:]]*=(.*)$ ]]; then
        rhs="${BASH_REMATCH[1]}"
        rhs="${rhs#"${rhs%%[![:space:]]*}"}"
        rhs="${rhs%"${rhs##*[![:space:]]}"}"
        if [[ "$rhs" == \"*\" && ${#rhs} -ge 2 ]]; then
          rhs="${rhs:1:${#rhs}-2}"
        elif [[ "$rhs" == \'*\' && ${#rhs} -ge 2 ]]; then
          rhs="${rhs:1:${#rhs}-2}"
        else
          rhs="${rhs%%[[:space:]]#*}"
          rhs="${rhs%"${rhs##*[![:space:]]}"}"
        fi
        last="$rhs"
      fi
    done < "$file"
    printf '%s' "$last"
  fi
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
        if [[ "$trimmed" =~ ^${key_check}[[:space:]]*= ]]; then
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
  for attempt in $(seq 1 10); do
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
    sleep 1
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

wait_gateway_healthy() {
  local gw_ok=""
  for _ in $(seq 1 25); do
    gw_ok=$(curl --silent --max-time 2 http://127.0.0.1:20129/healthz || true)
    if [[ "$gw_ok" == '{"status":"ok"}' ]]; then
      return 0
    fi
    sleep 1
  done
  echo "LOI: Gateway 20129 chua khoi dong lai thanh cong." >&2
  docker compose -f /opt/9router-gateway/compose.yaml logs --tail 25 >&2
  return 1
}

fetch_vault_status() {
  local token="$1"
  local tmp_body code
  tmp_body="$(mktemp)"
  chmod 600 "$tmp_body"
  code="$(printf 'header = "Authorization: Bearer %s"\n' "$token" | \
    curl --config - --silent --max-time 8 -o "$tmp_body" -w '%{http_code}' http://127.0.0.1:20129/admin/v1/vault/status || true)"
  VAULT_HTTP_CODE="$code"
  VAULT_BODY="$(cat "$tmp_body" 2>/dev/null || true)"
  rm -f -- "$tmp_body"
}

check_vault_ready_to_drop_previous() {
  local json_body="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$json_body" <<'PYEOF'
import json, sys
try:
    d = json.loads(sys.argv[1])
except Exception as exc:
    print(f"Phan hoi vault/status khong hop le: {exc}", file=sys.stderr)
    sys.exit(1)
ok = (
    d.get("usingAdminTokenFallback") is False
    and d.get("readyToDropPrevious") is True
    and d.get("previousDecryptable") == 0
    and d.get("undecryptable") == 0
    and isinstance(d.get("totalEncrypted"), int)
    and d.get("primaryDecryptable") == d.get("totalEncrypted")
)
print(
    f"totalEncrypted={d.get('totalEncrypted')} primaryDecryptable={d.get('primaryDecryptable')} "
    f"previousDecryptable={d.get('previousDecryptable')} undecryptable={d.get('undecryptable')} "
    f"usingAdminTokenFallback={d.get('usingAdminTokenFallback')}"
)
sys.exit(0 if ok else 1)
PYEOF
  else
    node -e '
      const d = JSON.parse(process.argv[1]);
      const ok = d.usingAdminTokenFallback === false
        && d.readyToDropPrevious === true
        && d.previousDecryptable === 0
        && d.undecryptable === 0
        && Number.isInteger(d.totalEncrypted)
        && d.primaryDecryptable === d.totalEncrypted;
      console.log(`totalEncrypted=${d.totalEncrypted} primaryDecryptable=${d.primaryDecryptable} previousDecryptable=${d.previousDecryptable} undecryptable=${d.undecryptable} usingAdminTokenFallback=${d.usingAdminTokenFallback}`);
      process.exit(ok ? 0 : 1);
    ' "$json_body"
  fi
}

echo "=== [1/4] Kiem tra & khoa Caddy Admin Proxy ve 127.0.0.1:20130 ==="
if [[ -f /opt/9router-admin/Caddyfile ]]; then
  if grep -qE '^[[:space:]]*:20130[[:space:]]*\{' /opt/9router-admin/Caddyfile \
    && ! grep -qE '^[[:space:]]*bind[[:space:]]+127\.0\.0\.1' /opt/9router-admin/Caddyfile; then
    cp -p /opt/9router-admin/Caddyfile /opt/9router-admin/Caddyfile.pre-harden.bak
    sed -i -E 's/^([[:space:]]*:20130[[:space:]]*\{)$/\1\n  bind 127.0.0.1/' /opt/9router-admin/Caddyfile
    if ! docker container inspect 9router-admin-proxy >/dev/null 2>&1; then
      echo "  [LOI] Khong tim thay container 9router-admin-proxy de khoi dong lai." >&2
      exit 1
    fi
    docker restart 9router-admin-proxy >/dev/null
  fi
  if docker container inspect 9router-admin-proxy >/dev/null 2>&1; then
    verify_caddy_loopback
    echo "  [OK] Da xac minh cong 20130 chi lang nghe tren 127.0.0.1 (khong mo ra ngoai)."
  else
    echo "  [BO QUA] Container 9router-admin-proxy khong ton tai."
  fi
else
  echo "  [BO QUA] Khong tim thay /opt/9router-admin/Caddyfile."
fi

GW_ENV="/opt/9router-gateway/.env"
echo "=== [2/4] Kiem tra phien ban Gateway & tach KEY_VAULT_SECRET an toan ==="
if [[ -f "$GW_ENV" ]]; then
  cp -p "$GW_ENV" "${GW_ENV}.pre-harden.bak"
  chmod 600 "${GW_ENV}.pre-harden.bak"

  current_vault="$(read_env_value "$GW_ENV" "KEY_VAULT_SECRET")"
  current_prev_vault="$(read_env_value "$GW_ENV" "KEY_VAULT_PREVIOUS_SECRET")"
  current_admin_token="$(read_env_value "$GW_ENV" "ADMIN_TOKEN")"
  current_quota="$(read_env_value "$GW_ENV" "DEFAULT_USER_QUOTA_MICROS")"
  current_invite="$(read_env_value "$GW_ENV" "INVITE_CODE")"

  declare -a env_updates=()
  WANT_VAULT_VERIFY_DROP=0

  if [[ -z "$current_vault" || -n "$current_prev_vault" ]]; then
    if [[ -z "$current_admin_token" ]]; then
      echo "  [LOI] Khong doc duoc ADMIN_TOKEN tu $GW_ENV de xac minh /admin/v1/vault/status." >&2
      exit 1
    fi
    fetch_vault_status "$current_admin_token"
    if [[ "$VAULT_HTTP_CODE" != "200" ]]; then
      echo "  [LOI] Gateway hien tai tra HTTP ${VAULT_HTTP_CODE:-000} cho /admin/v1/vault/status (image cu chua ho tro tu ma hoa lai Vault)." >&2
      echo "        Hay chay 'deploy-web' truoc roi chay lai script nay. Chua thay doi $GW_ENV." >&2
      exit 1
    fi
  fi

  if [[ -z "$current_vault" ]]; then
    new_vault="$(openssl rand -hex 32)"
    env_updates+=("KEY_VAULT_SECRET=${new_vault}" "KEY_VAULT_PREVIOUS_SECRET=${current_admin_token}")
    unset new_vault
    WANT_VAULT_VERIFY_DROP=1
    echo "  [INFO] Se ghi dong thoi KEY_VAULT_SECRET moi va KEY_VAULT_PREVIOUS_SECRET (atomic) de ma hoa lai SQLite."
  elif [[ -n "$current_prev_vault" ]]; then
    WANT_VAULT_VERIFY_DROP=1
    echo "  [INFO] Phat hien KEY_VAULT_PREVIOUS_SECRET con ton tai — se xac minh truoc khi go bo."
  else
    echo "  [OK] KEY_VAULT_SECRET doc lap da duoc cau hinh."
  fi

  echo "=== [3/4] Kiem tra quota dang ky cong khai (chong farm tai khoan ao) ==="
  if [[ "$KEEP_SIGNUP_QUOTA" -eq 0 && -n "$current_quota" && "$current_quota" =~ ^[0-9]+$ && "$current_quota" -gt 0 && -z "$current_invite" ]]; then
    env_updates+=("DEFAULT_USER_QUOTA_MICROS=0")
    echo "  [INFO] Se chuyen DEFAULT_USER_QUOTA_MICROS tu ${current_quota} ve 0."
  else
    echo "  [OK] Quota dang ky cong khai da an toan (DEFAULT_USER_QUOTA_MICROS=${current_quota:-0}, INVITE_CODE=$( [[ -n "$current_invite" ]] && echo 'set' || echo 'unset' ))."
  fi

  if (( ${#env_updates[@]} > 0 )); then
    apply_env_changes_atomic "$GW_ENV" "${env_updates[@]}"
    echo "  -> Dang khoi dong lai Gateway voi cau hinh .env moi..."
    (cd /opt/9router-gateway && docker compose up -d --force-recreate)
    wait_gateway_healthy
  fi

  if [[ "$WANT_VAULT_VERIFY_DROP" -eq 1 ]]; then
    fetch_vault_status "$current_admin_token"
    if [[ "$VAULT_HTTP_CODE" != "200" ]]; then
      echo "  [LOI] Khong doc duoc /admin/v1/vault/status sau khoi dong lai (HTTP ${VAULT_HTTP_CODE:-000}). Giu nguyen KEY_VAULT_PREVIOUS_SECRET de tranh mat key." >&2
      exit 1
    fi
    if ! vault_summary="$(check_vault_ready_to_drop_previous "$VAULT_BODY")"; then
      echo "  [LOI] Chua the bo KEY_VAULT_PREVIOUS_SECRET vi con ban ghi chua chuyen doi sang khoa moi:" >&2
      echo "        $vault_summary" >&2
      exit 1
    fi
    echo "  [OK] Xac minh Vault thanh cong truoc khi go khoa cu: $vault_summary"
    apply_env_changes_atomic "$GW_ENV" "!KEY_VAULT_PREVIOUS_SECRET"
    (cd /opt/9router-gateway && docker compose up -d --force-recreate)
    wait_gateway_healthy

    fetch_vault_status "$current_admin_token"
    if [[ "$VAULT_HTTP_CODE" != "200" ]] || ! final_summary="$(check_vault_ready_to_drop_previous "$VAULT_BODY")"; then
      echo "  [LOI] Xac minh Vault sau khi go KEY_VAULT_PREVIOUS_SECRET that bai! Kiem tra ban sao luu ${GW_ENV}.pre-harden.bak." >&2
      exit 1
    fi
    echo "  [OK] Da go KEY_VAULT_PREVIOUS_SECRET va xac minh 100% key giai ma bang khoa moi: $final_summary"
  fi
  unset current_vault current_prev_vault current_admin_token current_quota current_invite
else
  echo "  [BO QUA] Khong tim thay $GW_ENV."
fi

echo "=== [4/4] Kiem tra tach biet mat khau ADMIN_PASSWORD va WEB_PASSWORD ==="
AG_ENV="/opt/antigravity-manager/.env"
if [[ -f "$GW_ENV" && -f "$AG_ENV" ]]; then
  gw_admin_pw="$(read_env_value "$GW_ENV" "ADMIN_PASSWORD")"
  web_pw="$(read_env_value "$AG_ENV" "WEB_PASSWORD")"
  if [[ -n "$gw_admin_pw" && -n "$web_pw" && "$gw_admin_pw" == "$web_pw" ]]; then
    if [[ "$ROTATE_WEB_PASSWORD" -eq 1 ]]; then
      cp -p "$AG_ENV" "${AG_ENV}.pre-harden.bak"
      chmod 600 "${AG_ENV}.pre-harden.bak"
      new_web_pw="$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9@#%!' | head -c 16)"
      apply_env_changes_atomic "$AG_ENV" "WEB_PASSWORD=${new_web_pw}"
      unset new_web_pw
      (cd /opt/antigravity-manager && docker compose up -d --force-recreate)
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
echo "HARDEN READY: Da hoan tat gia co an toan VPS hien tai!"
