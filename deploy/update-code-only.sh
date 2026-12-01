#!/usr/bin/env bash
set -euo pipefail

stage_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"

# Docker Compose-compatible .env reader (supports = and :, quotes + trailing comments,
# ${VAR}/$VAR interpolation, last-assignment-wins; prefers docker compose config when available)
read_env_value() {
  local file="$1" key="$2" service="${3:-}"
  [[ -f "$file" ]] || return 0

  local dir
  dir="$(dirname -- "$file")"
  if [[ "${SKIP_COMPOSE_RESOLVE:-0}" != "1" && -n "$service" && -f "${dir}/compose.yaml" ]] \
    && command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    local cfg_json=""
    if cfg_json="$(cd "$dir" && docker compose config --format json 2>/dev/null)"; then
      if command -v python3 >/dev/null 2>&1; then
        local resolved=""
        if resolved="$(python3 - "$cfg_json" "$service" "$key" <<'PYEOF'
import json, sys
cfg = json.loads(sys.argv[1])
svc = (cfg.get("services") or {}).get(sys.argv[2])
if not isinstance(svc, dict):
    sys.exit(1)
env = svc.get("environment") or {}
val = env.get(sys.argv[3])
sys.stdout.write("" if val is None else str(val))
PYEOF
)"; then
          printf '%s' "$resolved"
          return 0
        fi
      fi
    fi
  fi

  if command -v python3 >/dev/null 2>&1; then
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

trim_ws() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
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
      echo "  [CANH BAO] Khong co lenh ss hoac netstat de xac minh cong 20130 chi nghe tren 127.0.0.1." >&2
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
warnings=0
caddy_status="not-applicable"
if [[ -f /opt/9router-admin/Caddyfile ]]; then
  if grep -qE '^[[:space:]]*:20130[[:space:]]*\{' /opt/9router-admin/Caddyfile \
    && ! grep -qE '^[[:space:]]*bind[[:space:]]+127\.0\.0\.1' /opt/9router-admin/Caddyfile; then
    cp -p /opt/9router-admin/Caddyfile /opt/9router-admin/Caddyfile.bak
    sed -i -E 's/^([[:space:]]*:20130[[:space:]]*\{)$/\1\n  bind 127.0.0.1/' /opt/9router-admin/Caddyfile
    if docker container inspect 9router-admin-proxy >/dev/null 2>&1; then
      if ! docker restart 9router-admin-proxy >/dev/null; then
        echo "  [LOI] Khoi dong lai 9router-admin-proxy that bai! Kiem tra /opt/9router-admin/Caddyfile." >&2
        exit 1
      fi
    else
      echo "  [CANH BAO] Da cap nhat Caddyfile nhung khong tim thay container 9router-admin-proxy." >&2
      warnings=$((warnings + 1))
      caddy_status="unverified-no-container"
    fi
  fi
  if docker container inspect 9router-admin-proxy >/dev/null 2>&1; then
    if verify_caddy_loopback; then
      caddy_status="verified"
      echo "  [OK] Da xac minh cong Caddy 20130 chi lang nghe tren 127.0.0.1."
    else
      exit 1
    fi
  elif [[ "$caddy_status" == "not-applicable" ]]; then
    caddy_status="unverified-no-container"
    echo "  [CANH BAO] Co /opt/9router-admin/Caddyfile nhung khong tim thay container 9router-admin-proxy de xac minh cong 20130." >&2
    warnings=$((warnings + 1))
  fi
fi

if [[ -f /opt/9router-gateway/.env ]]; then
  gw_quota="$(trim_ws "$(read_env_value /opt/9router-gateway/.env DEFAULT_USER_QUOTA_MICROS gateway)")"
  gw_invite="$(trim_ws "$(read_env_value /opt/9router-gateway/.env INVITE_CODE gateway)")"
  gw_vault="$(trim_ws "$(read_env_value /opt/9router-gateway/.env KEY_VAULT_SECRET gateway)")"
  gw_admin_pw="$(read_env_value /opt/9router-gateway/.env ADMIN_PASSWORD gateway)"

  if [[ -n "$gw_quota" && "$gw_quota" =~ ^[0-9]+$ && "$gw_quota" -gt 0 && -z "$gw_invite" ]]; then
    echo "  [CANH BAO] DEFAULT_USER_QUOTA_MICROS=${gw_quota} > 0 ma chua dat INVITE_CODE (co nguy co farm tai khoan ao)." >&2
    warnings=$((warnings + 1))
  fi
  if [[ -z "$gw_vault" ]]; then
    echo "  [CANH BAO] Chua dat KEY_VAULT_SECRET doc lap voi ADMIN_TOKEN trong /opt/9router-gateway/.env." >&2
    warnings=$((warnings + 1))
  fi
  if [[ -f /opt/antigravity-manager/.env && -n "$gw_admin_pw" ]]; then
    web_pw="$(read_env_value /opt/antigravity-manager/.env WEB_PASSWORD antigravity-manager)"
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

echo "UPDATE READY: backend + frontend updated (caddy_loopback=${caddy_status})."
