import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { createGateway } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function findBash() {
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
  }
  return 'bash';
}

function findRealPython() {
  const candidates = process.platform === 'win32'
    ? [
        process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python312', 'python.exe'),
        process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python311', 'python.exe'),
        'python',
        'python3',
      ].filter(Boolean)
    : ['python3', 'python'];
  for (const c of candidates) {
    const res = spawnSync(c, ['-c', 'import json, sys; sys.exit(0)'], { stdio: 'ignore' });
    if (res.status === 0) return c;
  }
  return null;
}

function toPosix(winPath) {
  if (process.platform !== 'win32') return winPath;
  const normalized = winPath.replace(/\\/g, '/');
  return normalized.replace(/^([A-Za-z]):\//, (_, drive) => `/${drive.toLowerCase()}/`);
}

function runBashAsync(bashExe, args, { cwd = REPO_ROOT, env = {} } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(bashExe, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', rejectRun);
    child.on('close', (code) => resolveRun({ status: code, stdout, stderr }));
  });
}

function parseSimpleEnvFile(filePath) {
  const env = {};
  if (!existsSync(filePath)) return env;
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.*)$/.exec(cleaned);
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.includes('"', 1)) || (val.startsWith("'") && val.includes("'", 1))) {
      const q = val[0];
      val = val.slice(1, val.indexOf(q, 1));
    } else {
      val = val.replace(/\s+#.*$/, '').trim();
    }
    env[m[1]] = val;
  }
  return env;
}

function getJson(urlStr, headers = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const u = new URL(urlStr);
    const req = httpRequest({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      agent: false,
      headers: { Connection: 'close', ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolveReq(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          rejectReq(err);
        }
      });
    });
    req.on('error', rejectReq);
    req.end();
  });
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content.replace(/\r\n/g, '\n'), 'utf8');
  try {
    chmodSync(filePath, 0o755);
  } catch {
    // Ignore on platforms without POSIX mode bits
  }
}

async function createReloadableGateway({ dbPath, envFile, modelsFile }) {
  // Reserve an ephemeral port first so reloads rebind the exact same port.
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  let store = null;
  let gateway = null;
  let reloadCount = 0;

  async function stopGateway() {
    if (gateway) {
      const closing = new Promise((r) => gateway.close(r));
      gateway.closeAllConnections?.();
      await closing;
      await gateway.waitForRequests();
      gateway = null;
    }
    if (store) {
      store.close();
      store = null;
    }
  }

  async function startFromEnv(overrideEnv = null) {
    await stopGateway();
    const envVars = overrideEnv ?? parseSimpleEnvFile(envFile);
    const cfg = loadConfig({
      HOST: '127.0.0.1',
      PORT: String(port),
      DB_PATH: dbPath,
      MODELS_FILE: modelsFile,
      ROUTER_BASE_URL: 'http://127.0.0.1:1',
      ROUTER_API_KEY: 'router-test-key',
      ...envVars,
    });
    store = createStore(dbPath, {
      encryptionSecret: cfg.keyVaultSecret,
      previousEncryptionSecret: cfg.keyVaultPreviousSecret,
    });
    gateway = createGateway({ config: cfg, store });
    gateway.listen(port, '127.0.0.1');
    await once(gateway, 'listening');
    return { store, cfg };
  }

  const control = createServer(async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/reload') {
        reloadCount += 1;
        await startFromEnv();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, reloadCount }));
        return;
      }
      if (req.method === 'POST' && req.url === '/stop') {
        await stopGateway();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
  control.listen(0, '127.0.0.1');
  await once(control, 'listening');
  const controlUrl = `http://127.0.0.1:${control.address().port}`;

  return {
    gatewayUrl: `http://127.0.0.1:${port}`,
    controlUrl,
    startFromEnv,
    stopGateway,
    getStore: () => store,
    getReloadCount: () => reloadCount,
    async close() {
      await stopGateway();
      const closing = new Promise((r) => control.close(r));
      control.closeAllConnections?.();
      await closing;
    },
  };
}

function createFakeBinaries(binDir, { realPython, realNode, argvLogPath }) {
  mkdirSync(binDir, { recursive: true });
  const nodePosix = toPosix(realNode);

  // Spy python3 wrapper (or omitted if realPython is null)
  if (realPython) {
    const pyPosix = toPosix(realPython);
    writeExecutable(join(binDir, 'python3'), `#!/usr/bin/env bash
for arg in "$@"; do
  printf 'PY_ARG: %s\\n' "$arg" >> "${toPosix(argvLogPath)}"
done
exec "${pyPosix}" "$@"
`);
  }

  // Spy node wrapper
  writeExecutable(join(binDir, 'node'), `#!/usr/bin/env bash
for arg in "$@"; do
  printf 'NODE_ARG: %s\\n' "$arg" >> "${toPosix(argvLogPath)}"
done
exec "${nodePosix}" "$@"
`);

  // Fake docker CLI: emits Compose JSON from local .env, handles compose up/restart/container inspect
  writeExecutable(join(binDir, 'docker'), `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "compose" && "\${2:-}" == "version" ]]; then
  echo "Docker Compose version v2.29.0-mock"
  exit 0
fi
if [[ "\${1:-}" == "compose" && "\${2:-}" == "config" ]]; then
  if [[ -n "\${MOCK_COMPOSE_CALL_LOG:-}" ]]; then
    echo "COMPOSE_CONFIG_CALLED" >> "\${MOCK_COMPOSE_CALL_LOG}"
  fi
  "${nodePosix}" - <<'JSEOF'
const fs = require('node:fs');
const env = {};
if (fs.existsSync('.env')) {
  for (const raw of fs.readFileSync('.env', 'utf8').split(/\\r?\\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const c = line.startsWith('export ') ? line.slice(7).trim() : line;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\\s*[:=]\\s*(.*)$/.exec(c);
    if (!m) continue;
    let v = m[2].trim();
    if (v.startsWith('"') && v.indexOf('"', 1) !== -1) v = v.slice(1, v.indexOf('"', 1));
    else if (v.startsWith("'") && v.indexOf("'", 1) !== -1) v = v.slice(1, v.indexOf("'", 1));
    else v = v.replace(/\\s+#.*$/, '').trim();
    env[m[1]] = v;
  }
}
const svcName = fs.existsSync('.mock_service_name') ? fs.readFileSync('.mock_service_name', 'utf8').trim() : 'gateway';
process.stdout.write(JSON.stringify({ services: { [svcName]: { environment: env } } }));
JSEOF
  exit 0
fi
if [[ "\${1:-}" == "compose" && "\${2:-}" == "up" ]]; then
  if [[ -n "\${MOCK_DOCKER_FAIL_ONCE_FILE:-}" && -f "\${MOCK_DOCKER_FAIL_ONCE_FILE}" ]]; then
    rm -f "\${MOCK_DOCKER_FAIL_ONCE_FILE}"
    echo "mock docker compose up simulated failure" >&2
    exit 1
  fi
  if [[ "\${MOCK_DOCKER_ALWAYS_FAIL:-0}" == "1" ]]; then
    echo "mock docker compose up persistent failure" >&2
    exit 1
  fi
  if [[ -n "\${MOCK_CONTROL_URL:-}" ]]; then
    curl --silent --show-error --fail -X POST "\${MOCK_CONTROL_URL}/reload" >/dev/null
  fi
  exit 0
fi
if [[ "\${1:-}" == "compose" && "\${3:-}" == "logs" ]]; then
  echo "mock container logs"
  exit 0
fi
if [[ "\${1:-}" == "container" && "\${2:-}" == "inspect" && "\${3:-}" == "9router-admin-proxy" ]]; then
  [[ "\${MOCK_CADDY_CONTAINER:-0}" == "1" ]] && exit 0 || exit 1
fi
if [[ "\${1:-}" == "restart" && "\${2:-}" == "9router-admin-proxy" ]]; then
  if [[ "\${MOCK_FAIL_CADDY_RESTART:-0}" == "1" ]]; then
    echo "mock caddy restart failed" >&2
    exit 1
  fi
  exit 0
fi
exit 0
`);

  // Fake ss binary for Caddy listener verification
  writeExecutable(join(binDir, 'ss'), `#!/usr/bin/env bash
printf '%s\\n' "\${MOCK_SS_OUTPUT:-}"
`);
}

test('deploy scripts keep Compose JSON and secrets out of parser argv and parse Compose values accurately', async (t) => {
  const bashExe = findBash();
  const realPython = findRealPython();
  const dir = mkdtempSync(join(tmpdir(), 'tc-argv-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const binDir = join(dir, 'bin');
  const argvLog = join(dir, 'argv.log');
  writeFileSync(argvLog, '', 'utf8');
  createFakeBinaries(binDir, { realPython, realNode: process.execPath, argvLogPath: argvLog });

  const gwDir = join(dir, 'gw');
  mkdirSync(gwDir, { recursive: true });
  writeFileSync(join(gwDir, 'compose.yaml'), 'services:\n  gateway:\n    env_file: .env\n', 'utf8');
  const fakeAdminToken = 'FAKE_ADMIN_TOKEN_SECRET_0123456789_XYZ';
  const fakeVaultSecret = 'FAKE_VAULT_SECRET_SHOULD_NEVER_BE_IN_ARGV';
  const fakeAdminPw = 'FAKE_SUPER_SECRET_PW_999';
  writeFileSync(
    join(gwDir, '.env'),
    [
      `ADMIN_TOKEN="${fakeAdminToken}" # trailing comment`,
      `KEY_VAULT_SECRET='${fakeVaultSecret}'`,
      `ADMIN_PASSWORD="${fakeAdminPw}"`,
      'DEFAULT_USER_QUOTA_MICROS="1e6" # scientific notation',
      'INVITE_CODE="" # disabled',
    ].join('\n') + '\n',
    'utf8',
  );

  const composeCallLog = join(dir, 'compose-calls.log');
  writeFileSync(composeCallLog, '', 'utf8');
  const envPath = `${toPosix(binDir)}:/usr/bin:/bin`;

  // Test read_env_value + parse_gateway_quota_micros in BOTH scripts using Compose JSON path
  for (const scriptRel of ['deploy/harden-existing-vps.sh', 'deploy/update-code-only.sh']) {
    const testBash = `
set -euo pipefail
eval "$(sed -n '/^have_python3()/,/^verify_caddy_loopback()/p' "${scriptRel}" | sed '$d')"
tok="$(read_env_value "${toPosix(join(gwDir, '.env'))}" ADMIN_TOKEN gateway)"
vlt="$(read_env_value "${toPosix(join(gwDir, '.env'))}" KEY_VAULT_SECRET gateway)"
pw="$(read_env_value "${toPosix(join(gwDir, '.env'))}" ADMIN_PASSWORD gateway)"
qraw="$(read_env_value "${toPosix(join(gwDir, '.env'))}" DEFAULT_USER_QUOTA_MICROS gateway)"
qnum="$(parse_gateway_quota_micros "$qraw")"
qhex="$(parse_gateway_quota_micros "0x10")"
qzero="$(parse_gateway_quota_micros "   ")"
inv="$(trim_ws "$(read_env_value "${toPosix(join(gwDir, '.env'))}" INVITE_CODE gateway)")"
test "$tok" = "${fakeAdminToken}"
test "$vlt" = "${fakeVaultSecret}"
test "$pw" = "${fakeAdminPw}"
test "$qnum" = "1000000"
test "$qhex" = "16"
test "$qzero" = "0"
test -z "$inv"
! parse_gateway_quota_micros "-1"
! parse_gateway_quota_micros "1.5"
! parse_gateway_quota_micros "not-a-number"
printf 'SCRIPT_OK:%s\\n' "${scriptRel}"
`;
    const res = await runBashAsync(bashExe, ['-c', testBash], {
      env: { PATH: envPath, SKIP_COMPOSE_RESOLVE: '0', MOCK_COMPOSE_CALL_LOG: toPosix(composeCallLog) },
    });
    assert.equal(res.status, 0, `${scriptRel} failed: ${res.stderr}\n${res.stdout}`);
    assert.match(res.stdout, new RegExp(`SCRIPT_OK:${scriptRel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    // Secrets MUST NOT appear in stdout/stderr
    for (const secretVal of [fakeAdminToken, fakeVaultSecret, fakeAdminPw]) {
      assert.ok(!res.stdout.includes(secretVal), `secret leaked to stdout in ${scriptRel}`);
      assert.ok(!res.stderr.includes(secretVal), `secret leaked to stderr in ${scriptRel}`);
    }
  }

  // Assert docker compose config --format json WAS actually invoked (NOT silently skipped!)
  const composeCalls = readFileSync(composeCallLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  assert.ok(composeCalls.length >= 10, `expected Compose JSON path to execute for both scripts, got ${composeCalls.length} calls`);

  // Assert ZERO secrets or raw Compose JSON were EVER passed via argv to python3 or node!
  const loggedArgv = readFileSync(argvLog, 'utf8');
  assert.ok(loggedArgv.length > 0, 'expected spy parser wrapper to record argv calls');
  for (const forbidden of [fakeAdminToken, fakeVaultSecret, fakeAdminPw, '{"services":', 'FAKE_']) {
    assert.ok(!loggedArgv.includes(forbidden), `Forbidden secret/JSON fragment found in parser argv: ${forbidden}\n${loggedArgv}`);
  }
  // Confirm Compose JSON path was used cleanly without falling back to reading .env file directly via python3
  assert.ok(!loggedArgv.includes(toPosix(join(gwDir, '.env'))), 'expected Compose STDIN path to resolve values without fallback');
});

test('harden-existing-vps.sh resumes cleanly across Vault/quota interruptions, stopped gateway, backup preservation, and previous-secret protection', async (t) => {
  const bashExe = findBash();
  const realPython = findRealPython();
  const dir = mkdtempSync(join(tmpdir(), 'tc-harden-e2e-'));
  let harness = null;
  t.after(async () => {
    if (harness) await harness.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const binDir = join(dir, 'bin');
  const argvLog = join(dir, 'argv.log');
  writeFileSync(argvLog, '', 'utf8');
  createFakeBinaries(binDir, { realPython, realNode: process.execPath, argvLogPath: argvLog });

  const gwDir = join(dir, 'gw');
  const adminDir = join(dir, 'admin');
  const agDir = join(dir, 'ag');
  mkdirSync(gwDir, { recursive: true });
  mkdirSync(adminDir, { recursive: true });
  mkdirSync(agDir, { recursive: true });

  const modelsFile = join(gwDir, 'models.json');
  writeFileSync(modelsFile, JSON.stringify([
    { id: 'ag/test', inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 3_000_000, maxInputTokens: 1000, maxOutputTokens: 1000 },
  ]), 'utf8');
  writeFileSync(join(gwDir, 'compose.yaml'), 'services:\n  gateway:\n    env_file: .env\n', 'utf8');

  const dbPath = join(gwDir, 'gateway.sqlite');
  const envFile = join(gwDir, '.env');
  const adminToken = 'test_admin_token_harden_e2e_0123456789';
  const initialEnvContent = [
    `ADMIN_TOKEN=${adminToken}`,
    'ADMIN_USERNAME=admin',
    'ADMIN_PASSWORD=DistinctAdminPw#1',
    'DEFAULT_USER_QUOTA_MICROS=1e6',
    'INVITE_CODE=',
  ].join('\n') + '\n';
  writeFileSync(envFile, initialEnvContent, 'utf8');
  writeFileSync(join(agDir, '.env'), 'WEB_PASSWORD=DistinctWebPw#2\n', 'utf8');

  harness = await createReloadableGateway({ dbPath, envFile, modelsFile });

  // Seed 2 keys encrypted with ADMIN_TOKEN (fallback vault)
  const { store: initialStore } = await harness.startFromEnv();
  const k1 = initialStore.createKey({ name: 'Key1', quotaMicros: 1000, models: null });
  const k2 = initialStore.createKey({ name: 'Key2', quotaMicros: 1000, models: null });

  const baseEnv = {
    PATH: `${toPosix(binDir)}:/usr/bin:/bin`,
    GATEWAY_DIR: toPosix(gwDir),
    ADMIN_DIR: toPosix(adminDir),
    AG_DIR: toPosix(agDir),
    GATEWAY_URL: harness.gatewayUrl,
    MOCK_CONTROL_URL: harness.controlUrl,
    HEALTH_WAIT_ATTEMPTS: '10',
    HEALTH_WAIT_SLEEP: '0.1',
    CADDY_WAIT_ATTEMPTS: '2',
    CADDY_WAIT_SLEEP: '0.1',
  };

  // --- Scenario A: Interrupted during first docker compose up AFTER atomic .env write, then retried ---
  const failOnceFile = join(dir, 'fail-once');
  writeFileSync(failOnceFile, '1', 'utf8');
  const run1 = await runBashAsync(bashExe, ['deploy/harden-existing-vps.sh'], {
    env: { ...baseEnv, MOCK_DOCKER_FAIL_ONCE_FILE: toPosix(failOnceFile) },
  });
  assert.notEqual(run1.status, 0, 'Run 1 should fail when simulated restart fails');
  // Original recovery backup MUST exist and match initialEnvContent
  const bakFile = join(gwDir, '.env.pre-harden.bak');
  assert.equal(readFileSync(bakFile, 'utf8'), initialEnvContent);
  // .env MUST contain BOTH KEY_VAULT_SECRET and KEY_VAULT_PREVIOUS_SECRET + DEFAULT_USER_QUOTA_MICROS=0
  const midEnv = parseSimpleEnvFile(envFile);
  assert.ok(midEnv.KEY_VAULT_SECRET, 'KEY_VAULT_SECRET should be written');
  assert.equal(midEnv.KEY_VAULT_PREVIOUS_SECRET, adminToken);
  assert.equal(midEnv.DEFAULT_USER_QUOTA_MICROS, '0');

  // --- Scenario B: Gateway is ALSO stopped before retry -> Run 2 recovers stopped gateway and finishes cleanly! ---
  await harness.stopGateway();
  const run2 = await runBashAsync(bashExe, ['deploy/harden-existing-vps.sh'], { env: baseEnv });
  assert.equal(run2.status, 0, `Run 2 failed:\nSTDOUT:\n${run2.stdout}\nSTDERR:\n${run2.stderr}`);
  assert.match(run2.stdout, /hasPreviousSecret=False/);
  assert.match(run2.stdout, /caddy_loopback=skipped-no-caddyfile/);
  // First-run recovery backup MUST STILL be preserved unchanged after retry!
  assert.equal(readFileSync(bakFile, 'utf8'), initialEnvContent);
  // Final .env has KEY_VAULT_SECRET, NO KEY_VAULT_PREVIOUS_SECRET, DEFAULT_USER_QUOTA_MICROS=0
  const afterEnv = parseSimpleEnvFile(envFile);
  assert.equal(afterEnv.KEY_VAULT_SECRET, midEnv.KEY_VAULT_SECRET);
  assert.equal(afterEnv.KEY_VAULT_PREVIOUS_SECRET, undefined);
  assert.equal(afterEnv.DEFAULT_USER_QUOTA_MICROS, '0');
  // Live container verified: hasPreviousSecret=false, usingAdminTokenFallback=false, 2/2 keys decrypt, quota=0
  const vaultRes = await getJson(`${harness.gatewayUrl}/admin/v1/vault/status`, {
    Authorization: `Bearer ${adminToken}`,
  });
  assert.equal(vaultRes.usingAdminTokenFallback, false);
  assert.equal(vaultRes.hasPreviousSecret, false);
  assert.equal(vaultRes.totalEncrypted, 2);
  assert.equal(vaultRes.primaryDecryptable, 2);
  assert.equal(vaultRes.previousDecryptable, 0);
  assert.equal(vaultRes.undecryptable, 0);
  assert.equal(harness.getStore().revealKeySecret(k1.id), k1.key);
  assert.equal(harness.getStore().revealKeySecret(k2.id), k2.key);
  const pubRes = await getJson(`${harness.gatewayUrl}/api/public/models`);
  assert.equal(pubRes.defaultUserQuotaMicros, 0);

  // --- Scenario C: .env ALREADY dropped KEY_VAULT_PREVIOUS_SECRET, but container STILL running with hasPreviousSecret=true ---
  await harness.startFromEnv({
    ...afterEnv,
    KEY_VAULT_PREVIOUS_SECRET: adminToken,
  });
  const staleStatus = await getJson(`${harness.gatewayUrl}/admin/v1/vault/status`, {
    Authorization: `Bearer ${adminToken}`,
  });
  assert.equal(staleStatus.hasPreviousSecret, true);

  const run3 = await runBashAsync(bashExe, ['deploy/harden-existing-vps.sh'], { env: baseEnv });
  assert.equal(run3.status, 0, `Run 3 (stale container resume) failed:\n${run3.stdout}\n${run3.stderr}`);
  const syncedStatus = await getJson(`${harness.gatewayUrl}/admin/v1/vault/status`, {
    Authorization: `Bearer ${adminToken}`,
  });
  assert.equal(syncedStatus.hasPreviousSecret, false);
  assert.equal(syncedStatus.primaryDecryptable, 2);

  // --- Scenario D: Quota-only update (1e6 -> 0) fails restart on Run 4, then Run 5 detects live quota mismatch and applies it ---
  writeFileSync(
    envFile,
    [
      `ADMIN_TOKEN=${adminToken}`,
      `KEY_VAULT_SECRET=${afterEnv.KEY_VAULT_SECRET}`,
      'ADMIN_USERNAME=admin',
      'ADMIN_PASSWORD=DistinctAdminPw#1',
      'DEFAULT_USER_QUOTA_MICROS=1e6',
      'INVITE_CODE=',
    ].join('\n') + '\n',
    'utf8',
  );
  await harness.startFromEnv();
  assert.equal((await getJson(`${harness.gatewayUrl}/api/public/models`)).defaultUserQuotaMicros, 1_000_000);

  writeFileSync(failOnceFile, '1', 'utf8');
  const run4 = await runBashAsync(bashExe, ['deploy/harden-existing-vps.sh'], {
    env: { ...baseEnv, MOCK_DOCKER_FAIL_ONCE_FILE: toPosix(failOnceFile) },
  });
  assert.notEqual(run4.status, 0, 'Run 4 should fail when quota-only restart fails');
  // Disk .env is already 0, live container is STILL 1,000,000!
  assert.equal(parseSimpleEnvFile(envFile).DEFAULT_USER_QUOTA_MICROS, '0');
  assert.equal((await getJson(`${harness.gatewayUrl}/api/public/models`)).defaultUserQuotaMicros, 1_000_000);

  const run5 = await runBashAsync(bashExe, ['deploy/harden-existing-vps.sh'], { env: baseEnv });
  assert.equal(run5.status, 0, `Run 5 (quota resume) failed:\n${run5.stdout}\n${run5.stderr}`);
  assert.equal((await getJson(`${harness.gatewayUrl}/api/public/models`)).defaultUserQuotaMicros, 0);

  // --- Scenario E: Pre-existing KEY_VAULT_PREVIOUS_SECRET with NO KEY_VAULT_SECRET while records still depend on previous secret ---
  const customOldSecret = 'preexisting_custom_vault_prev_secret_999';
  // Inject a key encrypted with an unknown/previous secret so precheck sees undecryptable=1
  const otherDbStore = createStore(dbPath, { encryptionSecret: 'unknown_secret_still_needed_123456' });
  otherDbStore.createKey({ name: 'OrphanEncrypted', quotaMicros: 1000, models: null });
  otherDbStore.close();

  const preExistingEnv = [
    `ADMIN_TOKEN=${adminToken}`,
    `KEY_VAULT_PREVIOUS_SECRET=${customOldSecret}`,
    'ADMIN_USERNAME=admin',
    'ADMIN_PASSWORD=DistinctAdminPw#1',
    'DEFAULT_USER_QUOTA_MICROS=0',
  ].join('\n') + '\n';
  writeFileSync(envFile, preExistingEnv, 'utf8');
  await harness.startFromEnv();

  const run6 = await runBashAsync(bashExe, ['deploy/harden-existing-vps.sh'], { env: baseEnv });
  assert.notEqual(run6.status, 0, 'Run 6 MUST refuse to overwrite KEY_VAULT_PREVIOUS_SECRET when records cannot decrypt with primary');
  assert.equal(parseSimpleEnvFile(envFile).KEY_VAULT_PREVIOUS_SECRET, customOldSecret);
  assert.equal(parseSimpleEnvFile(envFile).KEY_VAULT_SECRET, undefined);

  // Verify zero secrets leaked to parser argv log across the entire E2E test
  const loggedArgv = readFileSync(argvLog, 'utf8');
  for (const s of [adminToken, afterEnv.KEY_VAULT_SECRET, customOldSecret, 'DistinctAdminPw#1']) {
    assert.ok(!loggedArgv.includes(s), `Secret leaked in parser argv during E2E test: ${s}`);
  }
});

test('update-code-only.sh detects 1e6 positive quota warning and distinguishes Caddy verified, skipped, and error states', async (t) => {
  const bashExe = findBash();
  const realPython = findRealPython();
  const dir = mkdtempSync(join(tmpdir(), 'tc-update-e2e-'));
  let healthServer = null;
  t.after(async () => {
    if (healthServer) {
      const closing = new Promise((r) => healthServer.close(r));
      healthServer.closeAllConnections?.();
      await closing;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const binDir = join(dir, 'bin');
  const argvLog = join(dir, 'argv.log');
  writeFileSync(argvLog, '', 'utf8');
  createFakeBinaries(binDir, { realPython, realNode: process.execPath, argvLogPath: argvLog });

  const gwDir = join(dir, 'gw');
  const feDir = join(dir, 'fe');
  const adminDir = join(dir, 'admin');
  const agDir = join(dir, 'ag');
  mkdirSync(gwDir, { recursive: true });
  mkdirSync(feDir, { recursive: true });
  mkdirSync(adminDir, { recursive: true });
  mkdirSync(agDir, { recursive: true });

  // Stub frontend install script inside stage copy so update-code-only doesn't run real docker frontend compose
  const stageDir = join(dir, 'stage');
  mkdirSync(join(stageDir, 'deploy'), { recursive: true });
  mkdirSync(join(stageDir, 'src'), { recursive: true });
  mkdirSync(join(stageDir, 'frontend'), { recursive: true });
  for (const f of ['config.mjs', 'store.mjs', 'server.mjs', 'upstream.mjs']) {
    writeFileSync(join(stageDir, 'src', f), readFileSync(join(REPO_ROOT, 'src', f)));
  }
  writeFileSync(join(stageDir, 'deploy', 'update-code-only.sh'), readFileSync(join(REPO_ROOT, 'deploy', 'update-code-only.sh')));
  writeExecutable(join(stageDir, 'frontend', 'install-frontend-vps.sh'), '#!/usr/bin/env bash\necho "MOCK_FRONTEND_OK"\n');

  writeFileSync(join(gwDir, 'compose.yaml'), 'services:\n  gateway:\n    env_file: .env\n', 'utf8');
  writeFileSync(
    join(gwDir, '.env'),
    'ADMIN_TOKEN=mock_update_admin_token_012345678901\nDEFAULT_USER_QUOTA_MICROS=1e6\nINVITE_CODE=\n',
    'utf8',
  );

  // Tiny /healthz server
  healthServer = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  healthServer.listen(0, '127.0.0.1');
  await once(healthServer, 'listening');
  const healthUrl = `http://127.0.0.1:${healthServer.address().port}`;

  const baseEnv = {
    PATH: `${toPosix(binDir)}:/usr/bin:/bin`,
    GATEWAY_DIR: toPosix(gwDir),
    FRONTEND_DIR: toPosix(feDir),
    ADMIN_DIR: toPosix(adminDir),
    AG_DIR: toPosix(agDir),
    GATEWAY_URL: healthUrl,
    CADDY_WAIT_ATTEMPTS: '2',
    CADDY_WAIT_SLEEP: '0.1',
  };

  // 1. No Caddyfile -> skipped-no-caddyfile + detects 1e6 quota warning!
  const r1 = await runBashAsync(bashExe, [toPosix(join(stageDir, 'deploy', 'update-code-only.sh'))], { env: baseEnv });
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /caddy_loopback=skipped-no-caddyfile/);
  assert.match(r1.stderr, /DEFAULT_USER_QUOTA_MICROS=1000000 > 0/);

  // 2. Caddyfile exists, container absent -> skipped-no-container (NOT verified!)
  writeFileSync(join(adminDir, 'Caddyfile'), ':20130 {\n  reverse_proxy 127.0.0.1:8045\n}\n', 'utf8');
  const r2 = await runBashAsync(bashExe, [toPosix(join(stageDir, 'deploy', 'update-code-only.sh'))], {
    env: { ...baseEnv, MOCK_CADDY_CONTAINER: '0' },
  });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /caddy_loopback=skipped-no-container/);
  assert.match(readFileSync(join(adminDir, 'Caddyfile'), 'utf8'), /bind 127\.0\.0\.1/);

  // 3. Caddyfile + container + loopback listener -> verified!
  const r3 = await runBashAsync(bashExe, [toPosix(join(stageDir, 'deploy', 'update-code-only.sh'))], {
    env: {
      ...baseEnv,
      MOCK_CADDY_CONTAINER: '1',
      MOCK_SS_OUTPUT: 'LISTEN 0 128 127.0.0.1:20130 0.0.0.0:*',
    },
  });
  assert.equal(r3.status, 0, r3.stderr);
  assert.match(r3.stdout, /caddy_loopback=verified/);

  // 4. Wildcard 0.0.0.0:20130 listener -> error & non-zero exit!
  const r4 = await runBashAsync(bashExe, [toPosix(join(stageDir, 'deploy', 'update-code-only.sh'))], {
    env: {
      ...baseEnv,
      MOCK_CADDY_CONTAINER: '1',
      MOCK_SS_OUTPUT: 'LISTEN 0 128 0.0.0.0:20130 0.0.0.0:*',
    },
  });
  assert.notEqual(r4.status, 0);
  assert.match(r4.stderr, /khong phai loopback: 0\.0\.0\.0:20130/);
});
