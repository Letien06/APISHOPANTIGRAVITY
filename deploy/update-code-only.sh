#!/usr/bin/env bash
set -euo pipefail

stage_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> 1/3 Cap nhat backend (/opt/9router-gateway/src — giu nguyen .env, models.json, SQLite)"
cp -f "$stage_dir/src/config.mjs" /opt/9router-gateway/src/config.mjs
cp -f "$stage_dir/src/store.mjs" /opt/9router-gateway/src/store.mjs
cp -f "$stage_dir/src/server.mjs" /opt/9router-gateway/src/server.mjs
cp -f "$stage_dir/src/upstream.mjs" /opt/9router-gateway/src/upstream.mjs

(cd /opt/9router-gateway && docker compose up -d --build)

for attempt in {1..20}; do
  gw_ok=$(curl --silent --max-time 2 http://127.0.0.1:20129/healthz || true)
  if [[ "$gw_ok" == '{"status":"ok"}' ]]; then
    break
  fi
  sleep 1
done
if [[ "$gw_ok" != '{"status":"ok"}' ]]; then
  echo "LOI: Gateway 20129 chua khoi dong thanh cong." >&2
  docker compose -f /opt/9router-gateway/compose.yaml logs --tail 25 >&2
  exit 1
fi

echo "==> 2/3 Cap nhat frontend (/opt/9router-frontend/frontend)"
mkdir -p /opt/9router-frontend
rm -rf /opt/9router-frontend/frontend
cp -r "$stage_dir/frontend" /opt/9router-frontend/frontend
bash /opt/9router-frontend/frontend/install-frontend-vps.sh

echo "==> 3/3 Kiem tra & cung co an toan cau hinh VPS hien tai"
if [[ -f /opt/9router-admin/Caddyfile ]]; then
  if grep -qE '^[[:space:]]*:20130[[:space:]]*\{' /opt/9router-admin/Caddyfile \
    && ! grep -qE '^[[:space:]]*bind[[:space:]]+127\.0\.0\.1' /opt/9router-admin/Caddyfile; then
    cp -p /opt/9router-admin/Caddyfile /opt/9router-admin/Caddyfile.bak
    sed -i -E 's/^([[:space:]]*:20130[[:space:]]*\{)$/\1\n  bind 127.0.0.1/' /opt/9router-admin/Caddyfile
    if docker container inspect 9router-admin-proxy >/dev/null 2>&1; then
      docker restart 9router-admin-proxy >/dev/null || true
    fi
    echo "  [OK] Da khoa cong Caddy 20130 chi lang nghe 127.0.0.1 (da luu Caddyfile.bak)."
  fi
fi

warnings=0
if [[ -f /opt/9router-gateway/.env ]]; then
  gw_quota=$(sed -n 's/^DEFAULT_USER_QUOTA_MICROS=//p' /opt/9router-gateway/.env | head -n 1 | tr -d '\r')
  gw_invite=$(sed -n 's/^INVITE_CODE=//p' /opt/9router-gateway/.env | head -n 1 | tr -d '\r')
  gw_vault=$(sed -n 's/^KEY_VAULT_SECRET=//p' /opt/9router-gateway/.env | head -n 1 | tr -d '\r')
  gw_admin_pw=$(sed -n 's/^ADMIN_PASSWORD=//p' /opt/9router-gateway/.env | head -n 1 | tr -d '\r')

  if [[ -n "$gw_quota" && "$gw_quota" =~ ^[0-9]+$ && "$gw_quota" -gt 0 && -z "$gw_invite" ]]; then
    echo "  [CANH BAO] DEFAULT_USER_QUOTA_MICROS=${gw_quota} > 0 ma chua dat INVITE_CODE (co nguy co farm tai khoan ao)." >&2
    warnings=$((warnings + 1))
  fi
  if [[ -z "$gw_vault" ]]; then
    echo "  [CANH BAO] Chua dat KEY_VAULT_SECRET doc lap voi ADMIN_TOKEN trong /opt/9router-gateway/.env." >&2
    warnings=$((warnings + 1))
  fi
  if [[ -f /opt/antigravity-manager/.env && -n "$gw_admin_pw" ]]; then
    web_pw=$(sed -n 's/^WEB_PASSWORD=//p' /opt/antigravity-manager/.env | head -n 1 | tr -d '\r')
    if [[ -n "$web_pw" && "$web_pw" == "$gw_admin_pw" ]]; then
      echo "  [CANH BAO] WEB_PASSWORD (admin.tiencoder.tech) dang dung chung mat khau voi ADMIN_PASSWORD (manage.tiencoder.tech)." >&2
      warnings=$((warnings + 1))
    fi
    unset web_pw
  fi
  unset gw_quota gw_invite gw_vault gw_admin_pw
fi

if (( warnings > 0 )); then
  echo "  -> De tu dong gia co an toan .env + xoay KEY_VAULT_SECRET khong mat key cu, chay:" >&2
  echo "     bash \"$stage_dir/deploy/harden-existing-vps.sh\"" >&2
fi

echo "UPDATE READY: backend + frontend + loopback check completed!"
