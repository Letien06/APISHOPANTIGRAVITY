#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# TienCoder API - Safe In-Place Hardening for Existing Running VPS
# Idempotent, zero data loss:
#   1. Binds Caddy :20130 to 127.0.0.1 if still listening on all interfaces
#   2. Provisions an independent KEY_VAULT_SECRET and re-encrypts legacy secrets
#      automatically on gateway restart (without losing any copyable API key)
#   3. Sets DEFAULT_USER_QUOTA_MICROS=0 when INVITE_CODE is unset (use
#      --keep-signup-quota to opt out)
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

upsert_env() {
  local file="$1" key="$2" value="$3"
  local tmp
  tmp="$(mktemp)"
  chmod 600 "$tmp"
  if [[ -f "$file" ]]; then
    grep -vE "^${key}=" "$file" > "$tmp" || true
  fi
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  mv -f "$tmp" "$file"
  chmod 600 "$file"
}

remove_env() {
  local file="$1" key="$2"
  [[ -f "$file" ]] || return 0
  local tmp
  tmp="$(mktemp)"
  chmod 600 "$tmp"
  grep -vE "^${key}=" "$file" > "$tmp" || true
  mv -f "$tmp" "$file"
  chmod 600 "$file"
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

echo "=== [1/4] Kiem tra & khoa Caddy Admin Proxy ve 127.0.0.1:20130 ==="
if [[ -f /opt/9router-admin/Caddyfile ]]; then
  if grep -qE '^[[:space:]]*:20130[[:space:]]*\{' /opt/9router-admin/Caddyfile \
    && ! grep -qE '^[[:space:]]*bind[[:space:]]+127\.0\.0\.1' /opt/9router-admin/Caddyfile; then
    cp -p /opt/9router-admin/Caddyfile /opt/9router-admin/Caddyfile.pre-harden.bak
    sed -i -E 's/^([[:space:]]*:20130[[:space:]]*\{)$/\1\n  bind 127.0.0.1/' /opt/9router-admin/Caddyfile
    if docker container inspect 9router-admin-proxy >/dev/null 2>&1; then
      docker restart 9router-admin-proxy >/dev/null
    fi
    echo "  [OK] Da them 'bind 127.0.0.1' va khoi dong lai 9router-admin-proxy."
  else
    echo "  [OK] Caddyfile da duoc bind 127.0.0.1 hoac dung cau hinh rieng."
  fi
else
  echo "  [BO QUA] Khong tim thay /opt/9router-admin/Caddyfile."
fi

GW_ENV="/opt/9router-gateway/.env"
NEEDS_GW_RESTART=0
ROTATED_VAULT=0

echo "=== [2/4] Kiem tra & tach KEY_VAULT_SECRET doc lap voi ADMIN_TOKEN ==="
if [[ -f "$GW_ENV" ]]; then
  cp -p "$GW_ENV" "${GW_ENV}.pre-harden.bak"
  chmod 600 "${GW_ENV}.pre-harden.bak"

  current_vault=$(sed -n 's/^KEY_VAULT_SECRET=//p' "$GW_ENV" | head -n 1 | tr -d '\r')
  current_admin_token=$(sed -n 's/^ADMIN_TOKEN=//p' "$GW_ENV" | head -n 1 | tr -d '\r')
  if [[ -z "$current_vault" && -n "$current_admin_token" ]]; then
    new_vault="$(openssl rand -hex 32)"
    upsert_env "$GW_ENV" "KEY_VAULT_SECRET" "$new_vault"
    upsert_env "$GW_ENV" "KEY_VAULT_PREVIOUS_SECRET" "$current_admin_token"
    unset new_vault
    NEEDS_GW_RESTART=1
    ROTATED_VAULT=1
    echo "  [OK] Da tao KEY_VAULT_SECRET moi va gan tam KEY_VAULT_PREVIOUS_SECRET de tu ma hoa lai SQLite."
  else
    echo "  [OK] KEY_VAULT_SECRET da ton tai."
  fi

  echo "=== [3/4] Kiem tra quota dang ky cong khai (chong farm tai khoan ao) ==="
  current_quota=$(sed -n 's/^DEFAULT_USER_QUOTA_MICROS=//p' "$GW_ENV" | head -n 1 | tr -d '\r')
  current_invite=$(sed -n 's/^INVITE_CODE=//p' "$GW_ENV" | head -n 1 | tr -d '\r')
  if [[ "$KEEP_SIGNUP_QUOTA" -eq 0 && -n "$current_quota" && "$current_quota" =~ ^[0-9]+$ && "$current_quota" -gt 0 && -z "$current_invite" ]]; then
    upsert_env "$GW_ENV" "DEFAULT_USER_QUOTA_MICROS" "0"
    NEEDS_GW_RESTART=1
    echo "  [OK] Da chuyen DEFAULT_USER_QUOTA_MICROS tu ${current_quota} ve 0 (tai khoan moi nap bang Giftcode hoac Admin)."
  else
    echo "  [OK] Quota dang ky cong khai da an toan (DEFAULT_USER_QUOTA_MICROS=${current_quota:-0}, INVITE_CODE=$( [[ -n "$current_invite" ]] && echo 'set' || echo 'unset' ))."
  fi
  unset current_vault current_admin_token current_quota current_invite
else
  echo "  [BO QUA] Khong tim thay $GW_ENV."
fi

if [[ "$NEEDS_GW_RESTART" -eq 1 ]]; then
  echo "  -> Dang khoi dong lai Gateway de ap dung cau hinh & ma hoa lai Vault..."
  (cd /opt/9router-gateway && docker compose up -d --force-recreate)
  wait_gateway_healthy
  if [[ "$ROTATED_VAULT" -eq 1 ]]; then
    # Startup createStore() already re-encrypted all legacy keys onto KEY_VAULT_SECRET inside a SQLite transaction.
    remove_env "$GW_ENV" "KEY_VAULT_PREVIOUS_SECRET"
    (cd /opt/9router-gateway && docker compose up -d --force-recreate)
    wait_gateway_healthy
    echo "  [OK] Da ma hoa lai toan bo API key sang KEY_VAULT_SECRET va go bo KEY_VAULT_PREVIOUS_SECRET."
  fi
fi

echo "=== [4/4] Kiem tra tach biet mat khau ADMIN_PASSWORD va WEB_PASSWORD ==="
AG_ENV="/opt/antigravity-manager/.env"
if [[ -f "$GW_ENV" && -f "$AG_ENV" ]]; then
  gw_admin_pw=$(sed -n 's/^ADMIN_PASSWORD=//p' "$GW_ENV" | head -n 1 | tr -d '\r')
  web_pw=$(sed -n 's/^WEB_PASSWORD=//p' "$AG_ENV" | head -n 1 | tr -d '\r')
  if [[ -n "$gw_admin_pw" && -n "$web_pw" && "$gw_admin_pw" == "$web_pw" ]]; then
    if [[ "$ROTATE_WEB_PASSWORD" -eq 1 ]]; then
      cp -p "$AG_ENV" "${AG_ENV}.pre-harden.bak"
      chmod 600 "${AG_ENV}.pre-harden.bak"
      new_web_pw="$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9@#%!' | head -c 16)"
      upsert_env "$AG_ENV" "WEB_PASSWORD" "$new_web_pw"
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
