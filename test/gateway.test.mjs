import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createGateway } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

const model = 'ag/test';
const otherModel = 'ag/other';
const adminToken = 'admin-test-0123456789-0123456789-0123456789';
const routerApiKey = 'router-test-only';
const chat = '/v1/chat/completions';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, reply) {
  const calls = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const call = { body, path: req.url, authorization: req.headers.authorization };
    calls.push(call);
    await reply(res, call);
  });
  const routerOrigin = await listen(upstream);
  const store = createStore(':memory:');
  const prices = { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 3_000_000, maxInputTokens: 10, maxOutputTokens: 10 };
  const config = {
    adminToken, routerApiKey, routerOrigin, upstreamTimeoutMs: 2000, maxBodyBytes: 1024,
    models: new Map([[model, { id: model, ...prices }], [otherModel, { id: otherModel, ...prices }]]),
  };
  const gateway = createGateway({ config, store });
  const origin = await listen(gateway);
  t.after(async () => {
    await Promise.all([gateway, upstream].map((server) => new Promise((resolve) => server.close(resolve))));
    await gateway.waitForRequests();
    store.close();
  });

  const call = (path, { token, body, method = body ? 'POST' : 'GET' } = {}) => fetch(`${origin}${path}`, {
    method,
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { 'Content-Type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const makeKey = async (payload = {}) => {
    const response = await call('/admin/v1/keys', { token: adminToken, body: { name: 'Bạn', quotaMicros: 200, ...payload } });
    assert.equal(response.status, 201);
    return response.json();
  };
  const use = (token, body = {}) => call(chat, { token, body: { model, messages: [{ role: 'user', content: 'Hello' }], ...body } });
  return { calls, call, makeKey, use };
}

function respond(res, data, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

test('auth, expiry, quota, per-key isolation, and admin controls', async (t) => {
  const { calls, call, makeKey, use } = await fixture(t, (res) => respond(res, {
    choices: [{ message: { content: 'Hello' } }], usage: { prompt_tokens: 2, completion_tokens: 3 },
  }));
  const a = await makeKey({ name: 'A', models: [model] });
  const b = await makeKey({ name: 'B', quotaMicros: 1 });
  const expired = await makeKey({ name: 'Expired', expiresAt: '2000-01-01T00:00:00Z' });
  assert.match(a.key, /^gw_/);
  assert.equal((await call('/admin/v1/keys', { token: a.key })).status, 401);
  const listed = await (await call('/admin/v1/keys', { token: adminToken })).json();
  assert.equal(listed.items.length, 3);
  assert.ok(listed.items.every((item) => !Object.hasOwn(item, 'key')));
  assert.deepEqual((await (await call('/v1/models', { token: a.key })).json()).data.map((entry) => entry.id), [model]);
  assert.equal((await use(a.key, { model: otherModel })).status, 403);
  assert.equal((await use(expired.key)).status, 401);
  assert.equal((await (await call('/api/usage', { token: expired.key })).json()).status, 'expired');
  assert.equal((await use(b.key)).status, 429);
  assert.equal((await use()).status, 401);
  assert.equal((await use(a.key, { messages: [{ content: 'a'.repeat(1300) }] })).status, 413);
  const result = await use(a.key);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).choices[0].message.content, 'Hello');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authorization, `Bearer ${routerApiKey}`);
  assert.equal(calls[0].body.max_tokens, 10);

  const usage = await (await call('/api/usage', { token: a.key })).json();
  assert.equal(usage.requestCount, 1);
  assert.equal(usage.usedMicros, 13);
  assert.equal(usage.remainingMicros, 187);
  assert.equal(usage.reservedMicros, 0);
  const history = await (await call('/api/usage/requests?limit=1', { token: a.key })).json();
  assert.equal(history.nextCursor, null);
  assert.deepEqual(
    ['inputTokens', 'outputTokens', 'inputCostMicros', 'outputCostMicros', 'chargedMicros', 'estimated'].map((field) => history.items[0][field]),
    [2, 3, 4, 9, 13, false],
  );
  assert.deepEqual((await (await call('/api/usage/requests', { token: b.key })).json()).items, []);
  assert.equal((await call(`/admin/v1/keys/${a.id}`, { token: adminToken, method: 'PATCH', body: { quotaMicros: 12 } })).status, 409);
  assert.equal((await call(`/admin/v1/keys/${a.id}`, { token: adminToken, method: 'DELETE' })).status, 204);
  assert.equal((await call('/api/usage', { token: a.key })).status, 401);
  assert.equal((await call('/v1/models', { token: b.key })).status, 200);
});

test('concurrent requests reserve quota atomically and retain observed costs if the upstream exceeds a configured bound', async (t) => {
  let upstreamStarted;
  let allowResponse;
  const started = new Promise((resolve) => { upstreamStarted = resolve; });
  const blocked = new Promise((resolve) => { allowResponse = resolve; });
  const { calls, call, makeKey, use } = await fixture(t, async (res) => {
    upstreamStarted();
    await blocked;
    respond(res, { usage: { prompt_tokens: 12, completion_tokens: 11 } });
  });
  const { key } = await makeKey({ quotaMicros: 50 });
  const first = use(key);
  await started;
  try {
    const interim = await (await call('/api/usage', { token: key })).json();
    assert.equal(interim.reservedMicros, 50);
    assert.equal((await use(key)).status, 429);
    assert.equal(calls.length, 1);
  } finally {
    allowResponse();
  }
  assert.equal((await first).status, 200);
  const usage = await (await call('/api/usage', { token: key })).json();
  assert.equal(usage.usedMicros, 50);
  assert.equal(usage.remainingMicros, 0);
  const { items: [item] } = await (await call('/api/usage/requests', { token: key })).json();
  assert.equal(item.inputCostMicros + item.outputCostMicros, 57);
  assert.equal(item.chargedMicros, 50);
});

test('streaming usage, structured Responses, sanitized upstream errors, and missing usage', async (t) => {
  const sse = 'data: {"choices":[{"delta":{"content":"Chào"}}]}\r\n\r\ndata: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\r\n\r\ndata: [DONE]\r\n\r\n';
  const { calls, call, makeKey, use } = await fixture(t, (res, request) => {
    if (request.body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const bytes = Buffer.from(sse);
      const split = bytes.indexOf(Buffer.from('à')) + 1;
      res.write(bytes.subarray(0, split));
      return res.end(bytes.subarray(split));
    }
    if (request.body.user === 'error') return respond(res, { error: 'sensitive upstream detail' }, 429);
    if (request.body.user === 'invalid') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"partial":');
    }
    if (request.body.user === 'missing') return respond(res, { choices: [] });
    return respond(res, { object: 'response', usage: { input_tokens: 1, output_tokens: 2 } });
  });
  const { key } = await makeKey({ quotaMicros: 500 });
  const stream = await use(key, { stream: true });
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(await stream.text(), sse);
  assert.equal(calls[0].body.stream_options.include_usage, true);
  const response = await call('/v1/responses', { token: key, body: { model, input: 'Hi', max_output_tokens: 4 } });
  assert.equal((await response.json()).object, 'response');
  assert.equal(calls[1].body.max_output_tokens, 4);
  const error = await use(key, { user: 'error' });
  assert.equal(error.status, 429);
  assert.doesNotMatch(await error.text(), /sensitive/);
  assert.equal((await use(key, { user: 'invalid' })).status, 502);
  assert.equal((await use(key, { user: 'missing' })).status, 200);
  const recent = await (await call('/api/usage/requests?limit=2', { token: key })).json();
  assert.deepEqual(recent.items.map((item) => [item.status, item.estimated, item.chargedMicros]), [
    ['usage_missing', true, 50],
    ['transport_error', true, 50],
  ]);
  const earlier = await (await call(`/api/usage/requests?before=${recent.nextCursor}`, { token: key })).json();
  assert.deepEqual(earlier.items.map((item) => item.chargedMicros), [0, 8, 18]);
});

test('streaming SSE succeeds when upstream omits trailing blank line or [DONE] after finish_reason/usage', async (t) => {
  const sseNoBlank = 'data: {"choices":[{"delta":{"content":"Ok"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":5}}\n\ndata: [DONE]';
  const sseNoDone = 'data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\n';
  const { call, makeKey, use } = await fixture(t, (res, request) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end(request.body.user === 'no-done' ? sseNoDone : sseNoBlank);
  });
  const { key } = await makeKey({ quotaMicros: 500 });

  const r1 = await use(key, { stream: true, user: 'no-blank' });
  assert.equal(r1.status, 200);
  assert.equal(await r1.text(), sseNoBlank);

  const r2 = await use(key, { stream: true, user: 'no-done' });
  assert.equal(r2.status, 200);
  assert.equal(await r2.text(), sseNoDone);

  const history = await (await call('/api/usage/requests?limit=2', { token: key })).json();
  assert.deepEqual(
    history.items.map((i) => [i.status, i.inputTokens, i.outputTokens, i.estimated]),
    [
      ['success', 2, 3, false],
      ['success', 4, 5, false],
    ],
  );
});

test('prompt caching bills cached input tokens at 25% Gemini rate for both Chat and Responses APIs', async (t) => {
  const { call, makeKey, use } = await fixture(t, (res, request) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (request.path === '/v1/responses') {
      return res.end(JSON.stringify({
        id: 'resp_cached',
        status: 'completed',
        usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 4 } },
      }));
    }
    return res.end(JSON.stringify({
      choices: [{ message: { content: 'cached' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 8 } },
    }));
  });
  const { key } = await makeKey({ quotaMicros: 500 });

  assert.equal((await use(key, {})).status, 200);
  assert.equal((await call('/v1/responses', { token: key, body: { model, input: 'hi' } })).status, 200);

  const history = await (await call('/api/usage/requests?limit=2', { token: key })).json();
  assert.deepEqual(
    history.items.map((i) => [i.inputTokens, i.cachedTokens, i.inputCostMicros, i.outputCostMicros, i.chargedMicros]),
    [
      [10, 4, 14, 6, 20],
      [10, 8, 8, 6, 14],
    ],
  );
  const summary = await (await call('/api/usage', { token: key })).json();
  assert.equal(summary.usedMicros, 34);
});

test('a restarted process recovers a stale reservation once and preserves admin sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-test-'));
  const database = join(dir, 'test.sqlite');
  let store = createStore(database);
  try {
    const { key, id } = store.createKey({ name: 'A', quotaMicros: 200, models: null });
    const adminSess = store.createAdminSession(60_000);
    assert.equal(store.hasAdminSession(adminSess), true);
    store.reserve({ keyId: id, model, endpoint: chat, inputReservedMicros: 20, outputReservedMicros: 30, leaseExpiresAt: 1 });
    store.close();
    store = createStore(database);
    assert.equal(store.hasAdminSession(adminSess), true);
    assert.equal(store.findKey(key).usedMicros, 50);
    assert.equal(store.getKey(id).usedMicros, 50);
    assert.equal(store.getKey(id).reservedMicros, 0);
    assert.equal(store.listRequests(id).items[0].estimated, true);
    store.deleteAdminSession(adminSess);
    assert.equal(store.hasAdminSession(adminSess), false);
  } finally {
    store.close();
    for (const filename of readdirSync(dir)) rmSync(join(dir, filename));
    rmdirSync(dir);
  }
});

test('a $1 starter wallet can call high-cap models via bounded reservation without going negative', () => {
  const store = createStore(':memory:');
  try {
    const { id } = store.createKey({ name: 'Starter', quotaMicros: 1_000_000, models: null });
    // Theoretical max reservation = $2.36 (e.g. Claude Opus $8/$40), wallet has $1.00
    const job = store.reserve({
      keyId: id,
      model: 'claude-opus-5-5',
      endpoint: chat,
      inputReservedMicros: 1_048_576,
      outputReservedMicros: 1_310_720,
      leaseExpiresAt: Date.now() + 60_000,
      minReserveMicros: 50_000,
    });
    assert.ok(job.id);
    assert.equal(job.inputReservedMicros + job.outputReservedMicros, 1_000_000);
    // Concurrent call blocked because entire $1.00 is reserved in flight
    assert.deepEqual(
      store.reserve({
        keyId: id,
        model: 'claude-opus-5-5',
        endpoint: chat,
        inputReservedMicros: 1_048_576,
        outputReservedMicros: 1_310_720,
        leaseExpiresAt: Date.now() + 60_000,
        minReserveMicros: 50_000,
      }),
      { error: 'quota_exceeded' },
    );
    // Settle actual small cost ($0.04) -> wallet has $0.96 left
    store.settle(job.id, {
      httpStatus: 200,
      status: 'success',
      inputTokens: 2000,
      outputTokens: 600,
      cachedTokens: 0,
      inputCostMicros: 16_000,
      outputCostMicros: 24_000,
      estimated: false,
    });
    const after = store.getKey(id);
    assert.equal(after.usedMicros, 40_000);
    assert.equal(after.reservedMicros, 0);
    assert.equal(after.remainingMicros, 960_000);

    // Wallet with $0.04 (< $0.05 minReserveMicros) is blocked for high-cap models
    const lowKey = store.createKey({ name: 'Low', quotaMicros: 40_000, models: null });
    assert.deepEqual(
      store.reserve({
        keyId: lowKey.id,
        model: 'claude-opus-5-5',
        endpoint: chat,
        inputReservedMicros: 1_048_576,
        outputReservedMicros: 1_310_720,
        leaseExpiresAt: Date.now() + 60_000,
        minReserveMicros: 50_000,
      }),
      { error: 'quota_exceeded' },
    );
  } finally {
    store.close();
  }
});

test('bounded reservation clamps upstream output tokens to wallet balance and blocks dust wallets on expensive models', async (t) => {
  const calls = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push(body);
    respond(res, {
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
  });
  const routerOrigin = await listen(upstream);
  const store = createStore(':memory:');
  const opus = {
    id: 'claude-opus-5-5',
    inputMicrosPerMillion: 128_000_000,
    outputMicrosPerMillion: 640_000_000,
    cachedInputMicrosPerMillion: 32_000_000,
    maxInputTokens: 131_072,
    maxOutputTokens: 32_768,
    chatOutputLimitField: 'max_tokens',
  };
  const gateway = createGateway({
    config: {
      adminToken, routerApiKey, routerOrigin, upstreamTimeoutMs: 5_000, maxBodyBytes: 65_536,
      models: new Map([[opus.id, opus]]),
    },
    store,
  });
  const origin = await listen(gateway);
  t.after(async () => {
    const closing = Promise.all([gateway, upstream].map((s) => new Promise((r) => s.close(r))));
    gateway.closeIdleConnections?.();
    upstream.closeIdleConnections?.();
    await closing;
    await gateway.waitForRequests();
    store.close();
  });

  const dust = store.createKey({ name: 'Dust', quotaMicros: 50_000, models: null });
  const starter = store.createKey({ name: 'Starter', quotaMicros: 1_000_000, models: null });
  const whale = store.createKey({ name: 'Whale', quotaMicros: 50_000_000, models: null });

  const postChat = (key) => fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: opus.id, messages: [{ role: 'user', content: 'hi' }] }),
  });

  // $0.05 dust wallet cannot cover minimum 256 output tokens on $640/1M Opus ($0.16384) -> 429
  assert.equal((await postChat(dust.key)).status, 429);
  assert.equal(calls.length, 0);

  // $1.00 starter wallet with short prompt succeeds and subtracts estimated input cost before clamping output tokens
  assert.equal((await postChat(starter.key)).status, 200);
  assert.ok(calls[0].max_tokens >= 1500 && calls[0].max_tokens < 1562, `expected input-adjusted clamp, got ${calls[0].max_tokens}`);

  // $1.00 starter wallet with huge prompt (~10K tokens -> ~$1.28 input cost > remaining balance) is rejected before upstream
  const bigPromptRes = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${starter.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: opus.id, messages: [{ role: 'user', content: 'x'.repeat(30_000) }] }),
  });
  assert.equal(bigPromptRes.status, 429);
  assert.equal(calls.length, 1);

  // $50.00 wallet covers worst-case reservation -> keeps full 32768 output limit
  assert.equal((await postChat(whale.key)).status, 200);
  assert.equal(calls[1].max_tokens, 32_768);
});

test('pre-response upstream connection failure (502 / ECONNREFUSED) refunds 100% of reservation', async (t) => {
  // Bind and immediately close an ephemeral server to get a guaranteed refused port
  const probe = createServer();
  const deadOrigin = await listen(probe);
  await new Promise((r) => probe.close(r));

  const store = createStore(':memory:');
  const gateway = createGateway({
    config: {
      adminToken, routerApiKey, routerOrigin: deadOrigin, upstreamTimeoutMs: 5_000, maxBodyBytes: 65_536,
      models: new Map([[model, { id: model, inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 3_000_000, maxInputTokens: 1000, maxOutputTokens: 1000 }]]),
    },
    store,
  });
  const origin = await listen(gateway);
  t.after(async () => {
    await new Promise((r) => gateway.close(r));
    await gateway.waitForRequests();
    store.close();
  });

  const created = store.createKey({ name: 'RefundKey', quotaMicros: 1_000_000, models: null });
  const res = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 502);

  const after = store.getKey(created.id);
  assert.equal(after.usedMicros, 0);
  assert.equal(after.reservedMicros, 0);
  assert.equal(after.remainingMicros, 1_000_000);
  const { items: [reqLog] } = store.listRequests(created.id);
  assert.equal(reqLog.status, 'upstream_error');
  assert.equal(reqLog.estimated, false);
  assert.equal(reqLog.chargedMicros, 0);
});

test('gateway configures 10+ minute requestTimeout, serves CORS preflight for /v1/* only, and rejects non-JSON (415)', async (t) => {
  const store = createStore(':memory:');
  const gateway = createGateway({
    config: {
      adminToken, routerApiKey, routerOrigin: 'http://127.0.0.1:1', upstreamTimeoutMs: 600_000, maxBodyBytes: 65_536,
      models: new Map([[model, { id: model, inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 3_000_000, maxInputTokens: 10, maxOutputTokens: 10 }]]),
    },
    store,
  });
  assert.ok(gateway.requestTimeout >= 660_000);
  const origin = await listen(gateway);
  t.after(async () => {
    await new Promise((r) => gateway.close(r));
    store.close();
  });

  const optRes = await fetch(`${origin}${chat}`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://webui.example', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
  assert.match(optRes.headers.get('access-control-allow-methods') ?? '', /POST/);

  const adminOpt = await fetch(`${origin}/admin/v1/keys`, { method: 'OPTIONS' });
  assert.equal(adminOpt.headers.get('access-control-allow-origin'), null);

  const created = store.createKey({ name: 'MimeKey', quotaMicros: 1_000, models: null });
  const modelsRes = await fetch(`${origin}/v1/models`, { headers: { Authorization: `Bearer ${created.key}` } });
  assert.equal(modelsRes.status, 200);
  assert.equal(modelsRes.headers.get('access-control-allow-origin'), '*');

  const badType = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.key}`, 'Content-Type': 'text/plain' },
    body: 'not json',
  });
  assert.equal(badType.status, 415);
  assert.equal((await badType.json()).error.code, 'unsupported_media_type');
});

test('upstream timeout before response headers returns 504 cleanly without crashing Node', async (t) => {
  const stalled = createServer((_req, _res) => {
    // Deliberately stall without sending response headers
  });
  const routerOrigin = await listen(stalled);
  const store = createStore(':memory:');
  const gateway = createGateway({
    config: {
      adminToken, routerApiKey, routerOrigin, upstreamTimeoutMs: 80, maxBodyBytes: 65_536,
      models: new Map([[model, { id: model, inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 3_000_000, maxInputTokens: 100, maxOutputTokens: 100 }]]),
    },
    store,
  });
  const origin = await listen(gateway);
  t.after(async () => {
    stalled.closeAllConnections?.();
    await Promise.all([gateway, stalled].map((s) => new Promise((r) => s.close(r))));
    await gateway.waitForRequests();
    store.close();
  });

  const created = store.createKey({ name: 'TimeoutKey', quotaMicros: 100_000, models: null });
  const res = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'stall' }] }),
  });
  assert.equal(res.status, 504);
  // Allow async nextTick error events on destroyed upstream socket to flush safely without uncaughtException
  await new Promise((r) => setTimeout(r, 100));
});

test('vault secret rotation auto-reencrypts legacy keys and admin credential change invalidates old sessions immediately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-rotate-'));
  const dbPath = join(dir, 'test.sqlite');
  let store = createStore(dbPath, { encryptionSecret: 'vault-secret-v1-0123456789' });
  try {
    const created = store.createKey({ name: 'VaultKey', quotaMicros: 1000, models: null });
    assert.equal(store.revealKeySecret(created.id), created.key);
    const oldAdminSess = store.createAdminSession(60_000, 'fp-cred-v1');
    assert.equal(store.hasAdminSession(oldAdminSess, 'fp-cred-v1'), true);
    store.close();

    // Reopen with rotated vault secret + previous secret fallback -> auto re-encrypts all legacy secrets in SQLite
    store = createStore(dbPath, {
      encryptionSecret: 'vault-secret-v2-abcdefghij',
      previousEncryptionSecret: 'vault-secret-v1-0123456789',
    });
    assert.equal(store.migrationSummary.vaultKeysReencrypted, 1);
    assert.equal(store.revealKeySecret(created.id), created.key);
    // Changing admin password/token invalidates old session immediately
    assert.equal(store.hasAdminSession(oldAdminSess, 'fp-cred-v2'), false);
    assert.equal(store.hasAdminSession(oldAdminSess, 'fp-cred-v1'), false);
    store.close();

    // Reopen a THIRD time WITHOUT previousEncryptionSecret -> key MUST still decrypt using only v2!
    store = createStore(dbPath, { encryptionSecret: 'vault-secret-v2-abcdefghij' });
    assert.equal(store.migrationSummary.vaultKeysReencrypted, 0);
    assert.equal(store.revealKeySecret(created.id), created.key);
  } finally {
    store.close();
    for (const filename of readdirSync(dir)) rmSync(join(dir, filename));
    rmdirSync(dir);
  }
});

test('input upper bound enforces maxInputTokens, rejects opaque partial reserves, and settles overages from available balance', async (t) => {
  const calls = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const parsed = JSON.parse(Buffer.concat(chunks));
    calls.push(parsed);
    if (parsed.user === 'overage') {
      return respond(res, { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 12, completion_tokens: 11 } });
    }
    return respond(res, { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 20, completion_tokens: 5 } });
  });
  const routerOrigin = await listen(upstream);
  const store = createStore(':memory:');
  const opus = {
    id: 'claude-opus-5-5',
    inputMicrosPerMillion: 128_000_000,
    outputMicrosPerMillion: 640_000_000,
    maxInputTokens: 20_000,
    maxOutputTokens: 32_768,
    chatOutputLimitField: 'max_tokens',
  };
  const smallModel = {
    id: 'ag/small',
    inputMicrosPerMillion: 2_000_000,
    outputMicrosPerMillion: 3_000_000,
    maxInputTokens: 10,
    maxOutputTokens: 10,
    chatOutputLimitField: 'max_tokens',
  };
  const gateway = createGateway({
    config: {
      adminToken, routerApiKey, routerOrigin, upstreamTimeoutMs: 5_000, maxBodyBytes: 2_000_000,
      models: new Map([[opus.id, opus], [smallModel.id, smallModel]]),
    },
    store,
  });
  const origin = await listen(gateway);
  t.after(async () => {
    const closing = Promise.all([gateway, upstream].map((s) => new Promise((r) => s.close(r))));
    gateway.closeIdleConnections?.();
    upstream.closeIdleConnections?.();
    await closing;
    await gateway.waitForRequests();
    store.close();
  });

  const starter = store.createKey({ name: 'Starter', quotaMicros: 1_000_000, models: null });
  const whale = store.createKey({ name: 'Whale', quotaMicros: 50_000_000, models: null });
  const post = (key, body, path = chat) => fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  // 1. Prompt exceeding model.maxInputTokens (20,000) is rejected with 400 context_length_exceeded BEFORE upstream
  const tooLong = await post(whale.key, { model: opus.id, messages: [{ role: 'user', content: 'a'.repeat(21_000) }] });
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).error.code, 'context_length_exceeded');
  assert.equal(calls.length, 0);

  // 2. Adversarial multi-byte UTF-8 emoji prompt (2,500 emojis = 10,000 UTF-8 bytes -> $1.28 upper bound > $1.00 wallet) -> 429
  const emojiRes = await post(starter.key, { model: opus.id, messages: [{ role: 'user', content: '😀'.repeat(2500) }] });
  assert.equal(emojiRes.status, 429);
  assert.equal(calls.length, 0);

  // 3. Opaque inputs (object image_url, data URI, previous_response_id) cannot use partial reservation on $1 wallet -> 429
  const imgObjRes = await post(starter.key, {
    model: opus.id,
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/big.png' } }] }],
  });
  assert.equal(imgObjRes.status, 429);

  const prevRespRes = await post(starter.key, {
    model: opus.id,
    previous_response_id: 'resp_server_hidden_context',
    input: 'continue',
  }, '/v1/responses');
  assert.equal(prevRespRes.status, 429);

  const dataUriRes = await post(starter.key, {
    model: opus.id,
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  });
  assert.equal(dataUriRes.status, 429);
  assert.equal(calls.length, 0);

  // Whale wallet covering full worst-case projectedCost CAN send opaque image_url -> 200
  const whaleImgRes = await post(whale.key, {
    model: opus.id,
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/big.png' } }] }],
  });
  assert.equal(whaleImgRes.status, 200);
  assert.equal(calls.length, 1);

  // 4. Settlement overage collection: wallet has 200 micros, full projected reserve is 50 micros, upstream reports 57 micros -> collects 57!
  const overageKey = store.createKey({ name: 'Overage', quotaMicros: 200, models: null });
  const overageRes = await post(overageKey.key, { model: smallModel.id, user: 'overage', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(overageRes.status, 200);
  const afterOverage = store.getKey(overageKey.id);
  assert.equal(afterOverage.usedMicros, 57);
  assert.equal(afterOverage.remainingMicros, 143);
});

test('legacy SQLite database migration locks pre-existing user key restrictions fail-closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-mig-'));
  const dbPath = join(dir, 'legacy.sqlite');
  // Create a pre-governance SQLite schema (PRAGMA user_version = 0, no admin_revoked/admin_models/admin_expires_at columns)
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE gateway_users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL, quota_micros INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE gateway_keys (
      id TEXT PRIMARY KEY, user_id TEXT REFERENCES gateway_users(id), name TEXT NOT NULL,
      secret_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT, models TEXT NOT NULL, quota_micros INTEGER NOT NULL,
      used_micros INTEGER NOT NULL DEFAULT 0, reserved_micros INTEGER NOT NULL DEFAULT 0,
      request_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    ) STRICT;
  `);
  rawDb.prepare(`INSERT INTO gateway_users VALUES ('u1', 'legacyuser', 'legacy@example.com', 'scrypt$00$00', 1000000, 1, '2026-01-01T00:00:00Z')`).run();
  rawDb.prepare(`INSERT INTO gateway_keys VALUES ('k_rev', 'u1', 'Revoked', 'h1', 'gw_11111111', 0, NULL, 'null', 0, 0, 0, 0, '2026-01-01T00:00:00Z')`).run();
  rawDb.prepare(`INSERT INTO gateway_keys VALUES ('k_mod', 'u1', 'ModelLim', 'h2', 'gw_22222222', 1, NULL, '["ag/test"]', 0, 0, 0, 0, '2026-01-01T00:00:00Z')`).run();
  rawDb.prepare(`INSERT INTO gateway_keys VALUES ('k_exp', 'u1', 'ExpLim', 'h3', 'gw_33333333', 1, '2026-12-31T00:00:00.000Z', 'null', 0, 0, 0, 0, '2026-01-01T00:00:00Z')`).run();
  rawDb.close();

  const store = createStore(dbPath, { encryptionSecret: 'vault-legacy-mig-0123456789' });
  try {
    assert.equal(store.migrationSummary.legacyKeysHardened, 3);
    assert.throws(() => store.updateUserKey('u1', 'k_rev', { enabled: true }, 5), (e) => e.code === 'admin_key_locked');
    assert.throws(() => store.updateUserKey('u1', 'k_mod', { models: null }, 5), (e) => e.code === 'admin_policy_violation');
    assert.throws(() => store.updateUserKey('u1', 'k_exp', { expiresAt: null }, 5), (e) => e.code === 'admin_policy_violation');

    // New user key disabled AFTER upgrade is NOT admin-revoked and CAN be re-enabled by owner
    const freshKey = store.createUserKey('u1', { name: 'Fresh', models: null, expiresAt: null }, 5);
    assert.equal(store.disableUserKey('u1', freshKey.id), true);
    const reenabled = store.updateUserKey('u1', freshKey.id, { enabled: true }, 5);
    assert.equal(reenabled.enabled, true);
  } finally {
    store.close();
    for (const filename of readdirSync(dir)) rmSync(join(dir, filename));
    rmdirSync(dir);
  }
});

test('hung upstream error body socket is destroyed immediately and client disconnect aborts upstream inference', async (t) => {
  let errorSocketClosed;
  const errorSocketClosedPromise = new Promise((resolve) => { errorSocketClosed = resolve; });
  let stallRequestClosed;
  const stallRequestClosedPromise = new Promise((resolve) => { stallRequestClosed = resolve; });
  let stallRequestArrived;
  const stallRequestArrivedPromise = new Promise((resolve) => { stallRequestArrived = resolve; });

  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (body.user === 'hung-error') {
      res.on('close', () => errorSocketClosed(true));
      res.writeHead(500, { 'content-type': 'application/json' });
      res.flushHeaders();
      // Intentionally keep the error response body open indefinitely
      return;
    }
    res.on('close', () => stallRequestClosed(true));
    stallRequestArrived();
    // Intentionally stall inference until aborted
  });
  const routerOrigin = await listen(upstream);
  const store = createStore(':memory:');
  const gateway = createGateway({
    config: {
      adminToken, routerApiKey, routerOrigin, upstreamTimeoutMs: 10_000, maxBodyBytes: 65_536,
      models: new Map([[model, { id: model, inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 3_000_000, maxInputTokens: 100, maxOutputTokens: 100 }]]),
    },
    store,
  });
  const origin = await listen(gateway);
  t.after(async () => {
    upstream.closeAllConnections?.();
    await Promise.all([gateway, upstream].map((s) => new Promise((r) => s.close(r))));
    await gateway.waitForRequests();
    store.close();
  });

  const created = store.createKey({ name: 'SocketKey', quotaMicros: 1_000_000, models: null });

  // 1. Upstream sends 500 headers and leaves body open -> gateway returns 500 AND immediately destroys upstream socket
  const errRes = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, user: 'hung-error', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(errRes.status, 500);
  const errClosedFast = await Promise.race([
    errorSocketClosedPromise,
    new Promise((resolve) => setTimeout(() => resolve(false), 500)),
  ]);
  assert.equal(errClosedFast, true);

  // 2. Client sends full body then disconnects mid-inference -> gateway aborts upstream immediately
  const abortCtrl = new AbortController();
  const stalledFetch = fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, user: 'stall', messages: [{ role: 'user', content: 'hi' }] }),
    signal: abortCtrl.signal,
  }).catch(() => null);
  await stallRequestArrivedPromise;
  abortCtrl.abort();
  await stalledFetch;
  const stallClosedFast = await Promise.race([
    stallRequestClosedPromise,
    new Promise((resolve) => setTimeout(() => resolve(false), 500)),
  ]);
  assert.equal(stallClosedFast, true);
});

test('GET /admin/v1/vault/status verifies 100% primary decryptability and flags undecryptable records', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-status-'));
  const dbPath = join(dir, 'vault.sqlite');
  let store = createStore(dbPath, { encryptionSecret: 'vault-v1-secret-0123456789' });
  const k1 = store.createKey({ name: 'K1', quotaMicros: 1000, models: null });
  store.close();

  // Inject a key encrypted with an unknown secret directly into SQLite to simulate an undecryptable legacy record
  const storeUnknown = createStore(dbPath, { encryptionSecret: 'vault-unknown-secret-999999' });
  storeUnknown.createKey({ name: 'KUnknown', quotaMicros: 1000, models: null });
  storeUnknown.close();

  // Reopen with v2 + previous v1: K1 auto-reencrypts to v2, KUnknown remains undecryptable -> readyToDropPrevious MUST be false!
  store = createStore(dbPath, {
    encryptionSecret: 'vault-v2-secret-abcdefghij',
    previousEncryptionSecret: 'vault-v1-secret-0123456789',
  });
  const gateway = createGateway({
    config: {
      adminToken, routerApiKey, routerOrigin: 'http://127.0.0.1:1', upstreamTimeoutMs: 5_000, maxBodyBytes: 65_536,
      keyVaultUsingAdminTokenFallback: false,
      models: new Map(),
    },
    store,
  });
  const origin = await listen(gateway);
  t.after(async () => {
    await new Promise((r) => gateway.close(r));
    store.close();
    for (const filename of readdirSync(dir)) rmSync(join(dir, filename));
    rmdirSync(dir);
  });

  // Unauthenticated access blocked
  assert.equal((await fetch(`${origin}/admin/v1/vault/status`)).status, 401);

  const res = await fetch(`${origin}/admin/v1/vault/status`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.usingAdminTokenFallback, false);
  assert.equal(body.totalEncrypted, 2);
  assert.equal(body.primaryDecryptable, 1);
  assert.equal(body.previousDecryptable, 0);
  assert.equal(body.undecryptable, 1);
  assert.equal(body.readyToDropPrevious, false);
  assert.equal(store.revealKeySecret(k1.id), k1.key);
});

test('streaming JSON structural guard rejects object/array/depth bombs before JSON.parse with bounded memory and zero-balance keys reject before body read', async (t) => {
  let upstreamCalls = 0;
  const upstream = createServer((_req, res) => {
    upstreamCalls += 1;
    respond(res, { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  });
  const routerOrigin = await listen(upstream);
  const store = createStore(':memory:');
  const gateway = createGateway({
    config: {
      adminToken, routerApiKey, routerOrigin, upstreamTimeoutMs: 5_000, maxBodyBytes: 8_000_000,
      maxJsonDepth: 128, maxJsonStructuralTokens: 32_768,
      models: new Map([[model, { id: model, inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 3_000_000, maxInputTokens: 100_000, maxOutputTokens: 100 }]]),
    },
    store,
  });
  const origin = await listen(gateway);
  t.after(async () => {
    const closing = Promise.all([gateway, upstream].map((s) => new Promise((r) => s.close(r))));
    gateway.closeIdleConnections?.();
    upstream.closeIdleConnections?.();
    await closing;
    await gateway.waitForRequests();
    store.close();
  });

  const zeroKey = store.createKey({ name: 'Zero', quotaMicros: 0, models: null });
  const richKey = store.createKey({ name: 'Rich', quotaMicros: 100_000_000, models: null });

  // 1. Zero-balance key is rejected with 429 BEFORE body size check / JSON parsing / traversal
  const zeroRes = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${zeroKey.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], pad: new Array(100_000).fill(0) }),
  });
  assert.equal(zeroRes.status, 429);
  assert.equal((await zeroRes.json()).error.code, 'quota_exceeded');

  // 2. Valid large text prompt (60 KB string inside few structural tokens) succeeds cleanly -> 200
  const validLarge = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${richKey.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello world! '.repeat(4500) }] }),
  });
  assert.equal(validLarge.status, 200);
  assert.equal(upstreamCalls, 1);

  // 3. Massive JSON array (100,000 elements) rejected mid-stream before JSON.parse -> 400 context_length_exceeded
  const hugeArrRes = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${richKey.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], extra: new Array(100_000).fill(0) }),
  });
  assert.equal(hugeArrRes.status, 400);
  assert.equal((await hugeArrRes.json()).error.code, 'context_length_exceeded');

  // 4. Proof JSON.parse is NEVER reached on a 40,000-key object bomb:
  //    Appending syntactically INVALID JSON at the tail STILL triggers structural guard ('context_length_exceeded')
  //    instead of JSON.parse syntax error ('invalid_request').
  const parts = ['{"model":"ag/test","messages":[{"role":"user","content":"hi"}],"wide":{'];
  for (let i = 0; i < 40_000; i += 1) {
    parts.push(i === 0 ? `"k${i}":0` : `,"k${i}":0`);
  }
  parts.push('} INVALID_TRAILING_JSON');
  const rawInvalidTailBomb = parts.join('');
  const wideObjRes = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${richKey.key}`, 'Content-Type': 'application/json' },
    body: rawInvalidTailBomb,
  });
  assert.equal(wideObjRes.status, 400);
  assert.equal((await wideObjRes.json()).error.code, 'context_length_exceeded');

  // 5. Peak heap measurement on a ~4 MB adversarial 350,000-key JSON object bomb:
  //    Streaming structural guard aborts after ~16,384 keys (~180 KB), avoiding V8 object-graph amplification.
  const bombParts = ['{"model":"ag/test","messages":[{"role":"user","content":"hi"}],"bomb":{'];
  for (let i = 0; i < 350_000; i += 1) {
    bombParts.push(i === 0 ? `"k${i}":0` : `,"k${i}":0`);
  }
  bombParts.push('}}');
  const bombPayload = Buffer.from(bombParts.join(''), 'utf8');
  assert.ok(bombPayload.length > 3_500_000, `expected >3.5MB bomb, got ${bombPayload.length}`);
  const heapBefore = process.memoryUsage().heapUsed;
  const bombRes = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${richKey.key}`, 'Content-Type': 'application/json' },
    body: bombPayload,
  });
  const heapAfter = process.memoryUsage().heapUsed;
  assert.equal(bombRes.status, 400);
  assert.equal((await bombRes.json()).error.code, 'context_length_exceeded');
  const heapDeltaMb = (heapAfter - heapBefore) / (1024 * 1024);
  assert.ok(heapDeltaMb < 32, `expected bounded heap delta <32MB on 4MB object bomb, measured ${heapDeltaMb.toFixed(2)}MB`);

  // 6. Deeply nested JSON (200 levels > maxJsonDepth 128) rejected mid-stream -> 400 context_length_exceeded
  let deep = 'leaf';
  for (let i = 0; i < 200; i += 1) deep = [deep];
  const deepRes = await fetch(`${origin}${chat}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${richKey.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], deep }),
  });
  assert.equal(deepRes.status, 400);
  assert.equal((await deepRes.json()).error.code, 'context_length_exceeded');
  assert.equal(upstreamCalls, 1);
});
