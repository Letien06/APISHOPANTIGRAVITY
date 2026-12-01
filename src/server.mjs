import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, mkdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { createStore } from './store.mjs';
import { proxyInference } from './upstream.mjs';

const CHAT = '/v1/chat/completions';
const RESPONSES = '/v1/responses';
const CORS_API_PATHS = new Set(['/v1/models', CHAT, RESPONSES, '/api/usage', '/api/usage/requests', '/api/usage/requests.csv']);
const KEY_ROUTE = /^\/admin\/v1\/keys\/([\da-f-]{36})(\/requests(?:\.csv)?|\/secret)?$/;
const ADMIN_USER_ROUTE = /^\/admin\/v1\/users\/([\da-f-]{36})(\/reset-password)?$/;
const ADMIN_GIFTCODE_ROUTE = /^\/admin\/v1\/giftcodes\/([\da-f-]{36})$/;
const ADMIN_BACKUP_ROUTE = /^\/admin\/v1\/backups\/(gateway-backup-[A-Za-z0-9_-]+\.sqlite)$/;
const CONSOLE_KEY_ROUTE = /^\/api\/console\/keys\/([\da-f-]{36})(\/requests(?:\.csv)?|\/secret)?$/;
const KEY_FIELDS = new Set(['name', 'quotaMicros', 'expiresAt', 'models', 'enabled']);
const USER_KEY_FIELDS = new Set(['name', 'expiresAt', 'models', 'enabled']);
const USER_PATCH_FIELDS = new Set(['quotaMicros', 'enabled', 'note']);
const GIFTCODE_PATCH_FIELDS = new Set(['enabled', 'maxUses', 'expiresAt', 'note']);
const VALID_REQUEST_STATUSES = new Set(['pending', 'success', 'upstream_error', 'transport_error', 'usage_missing']);
const GIFTCODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SESSION_COOKIE = 'tc_session';
const ADMIN_SESSION_COOKIE = 'tc_admin_session';
const ADMIN_SESSION_TTL_MS = 24 * 3_600_000;
const STORE_ERROR_STATUS = {
  quota_below_usage: 409,
  quota_below_allocated: 409,
  user_quota_exceeded: 409,
  max_keys_reached: 409,
  username_taken: 409,
  email_taken: 409,
  account_disabled: 403,
  admin_key_locked: 403,
  admin_policy_violation: 403,
  invalid_current_password: 400,
  giftcode_exists: 409,
  giftcode_not_found: 404,
  giftcode_disabled: 400,
  giftcode_expired: 400,
  giftcode_exhausted: 409,
  giftcode_already_used: 409,
  backup_unconfigured: 503,
};

class HttpError extends Error {
  constructor(status, code, message, { closeConnection = false } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.closeConnection = closeConnection;
  }
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function bearer(req) {
  return /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return '';
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return '';
      }
    }
  }
  return '';
}

function isSecureRequest(req) {
  return String(req.headers['x-forwarded-proto'] ?? '').toLowerCase() === 'https';
}

function sessionCookieHeader(req, token, maxAgeSeconds, cookieName = SESSION_COOKIE) {
  const sameSite = cookieName === ADMIN_SESSION_COOKIE ? 'SameSite=Strict' : 'SameSite=Lax';
  const parts = [
    `${cookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    sameSite,
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

function assertSameOriginCsrf(req) {
  const fetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  if (fetchSite === 'cross-site') {
    throw new HttpError(403, 'csrf_rejected', 'Yêu cầu cross-site không được phép.');
  }
  const originHeader = req.headers.origin;
  if (originHeader) {
    let originHost = '';
    try {
      originHost = new URL(originHeader).host.toLowerCase();
    } catch {
      throw new HttpError(403, 'csrf_rejected', 'Header Origin không hợp lệ.');
    }
    const expectedHost = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (!expectedHost || originHost !== expectedHost) {
      throw new HttpError(403, 'csrf_rejected', 'Nguồn yêu cầu không khớp với tên miền hệ thống.');
    }
  }
}

function hash(value) {
  return createHash('sha256').update(value).digest();
}

function badInput(message) {
  return new HttpError(400, 'invalid_request', message);
}

const DEFAULT_MAX_JSON_DEPTH = 128;
const DEFAULT_MAX_JSON_STRUCTURAL_TOKENS = 32_768;

// O(1)-memory streaming JSON structural guard executed on raw TCP chunks BEFORE Buffer.concat and JSON.parse.
// Bounds nesting depth and total structural tokens ('{', '[', ',', ':') outside strings so adversarial JSON
// bombs (e.g. millions of array items or object keys) are rejected mid-stream before V8 allocates parsed objects.
function createJsonStreamGuard({
  maxDepth = DEFAULT_MAX_JSON_DEPTH,
  maxStructuralTokens = DEFAULT_MAX_JSON_STRUCTURAL_TOKENS,
} = {}) {
  let inString = false;
  let escaped = false;
  let depth = 0;
  let structuralTokens = 0;
  return {
    push(chunk) {
      for (let i = 0; i < chunk.length; i += 1) {
        const b = chunk[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (b === 0x5c) { // '\'
            escaped = true;
          } else if (b === 0x22) { // '"'
            inString = false;
          }
          continue;
        }
        if (b === 0x22) { // '"'
          inString = true;
          continue;
        }
        if (b === 0x7b || b === 0x5b) { // '{' or '['
          depth += 1;
          structuralTokens += 1;
          if (depth > maxDepth) return 'depth';
          if (structuralTokens > maxStructuralTokens) return 'structural';
        } else if (b === 0x7d || b === 0x5d) { // '}' or ']'
          if (depth > 0) depth -= 1;
        } else if (b === 0x2c || b === 0x3a) { // ',' or ':'
          structuralTokens += 1;
          if (structuralTokens > maxStructuralTokens) return 'structural';
        }
      }
      return null;
    },
  };
}

async function readObject(req, maxBytes, {
  maxDepth = DEFAULT_MAX_JSON_DEPTH,
  maxStructuralTokens = DEFAULT_MAX_JSON_STRUCTURAL_TOKENS,
  complexityErrorCode = 'invalid_request',
} = {}) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    req.resume();
    throw new HttpError(415, 'unsupported_media_type', 'Send a JSON request body.');
  }
  const tooLarge = () => new HttpError(413, 'body_too_large', 'Request body is too large.');
  if (Number(req.headers['content-length']) > maxBytes) {
    req.resume();
    throw tooLarge();
  }
  let bytes = 0;
  const chunks = [];
  let structuralViolation = null;
  const guard = createJsonStreamGuard({ maxDepth, maxStructuralTokens });
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      chunks.length = 0;
      req.resume();
      throw tooLarge();
    }
    if (structuralViolation) {
      // Discard remaining bytes within maxBytes in O(1) memory so HTTP/1.1 framing stays clean
      // without ECONNRESET and without retaining buffers or invoking JSON.parse.
      continue;
    }
    const violation = guard.push(chunk);
    if (violation) {
      structuralViolation = violation;
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  if (structuralViolation) {
    throw new HttpError(
      400,
      complexityErrorCode,
      structuralViolation === 'depth'
        ? `JSON nesting depth exceeds maximum limit (${maxDepth}).`
        : `JSON structural complexity exceeds maximum limit (${maxStructuralTokens} tokens).`,
    );
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw badInput('Expected a valid JSON object.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw badInput('Expected a valid JSON object.');
  }
  return value;
}

function normalizeExpiry(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) {
    throw badInput('expiresAt must be an ISO UTC date or null.');
  }
  const date = new Date(value);
  const normalized = value.length === 20 ? value.replace(/Z$/, '.000Z') : value;
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== normalized) {
    throw badInput('expiresAt is not a valid date.');
  }
  return normalized;
}

function keyInput(body, models, creating) {
  const entries = Object.keys(body);
  if (entries.length === 0 || entries.some((field) => !KEY_FIELDS.has(field))) {
    throw badInput('Supply supported key fields.');
  }
  const patch = {};
  if (creating || Object.hasOwn(body, 'name')) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 100) {
      throw badInput('name must be between 1 and 100 characters.');
    }
    patch.name = body.name.trim();
  }
  if (creating || Object.hasOwn(body, 'quotaMicros')) {
    if (!Number.isSafeInteger(body.quotaMicros) || body.quotaMicros < 0) {
      throw badInput('quotaMicros must be a nonnegative safe integer.');
    }
    patch.quotaMicros = body.quotaMicros;
  }
  if (creating || Object.hasOwn(body, 'expiresAt')) {
    patch.expiresAt = normalizeExpiry(Object.hasOwn(body, 'expiresAt') ? body.expiresAt : null);
  }
  if (creating || Object.hasOwn(body, 'models')) {
    const allowed = Object.hasOwn(body, 'models') ? body.models : null;
    if (allowed !== null && (!Array.isArray(allowed) || allowed.some((model) => !models.has(model)))) {
      throw badInput('models must be null or an array of configured model IDs.');
    }
    patch.models = allowed === null ? null : [...new Set(allowed)];
  }
  if (Object.hasOwn(body, 'enabled')) {
    if (creating || typeof body.enabled !== 'boolean') {
      throw badInput('enabled is a boolean field for updating an existing key.');
    }
    patch.enabled = body.enabled;
  }
  return patch;
}

function userKeyInput(body, models, creating) {
  const entries = Object.keys(body);
  if (entries.length === 0 || entries.some((field) => !USER_KEY_FIELDS.has(field))) {
    throw badInput('Supply supported key fields.');
  }
  const patch = {};
  if (creating || Object.hasOwn(body, 'name')) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 100) {
      throw badInput('name must be between 1 and 100 characters.');
    }
    patch.name = body.name.trim();
  }
  if (creating || Object.hasOwn(body, 'expiresAt')) {
    patch.expiresAt = normalizeExpiry(Object.hasOwn(body, 'expiresAt') ? body.expiresAt : null);
  }
  if (creating || Object.hasOwn(body, 'models')) {
    const allowed = Object.hasOwn(body, 'models') ? body.models : null;
    if (allowed !== null && (!Array.isArray(allowed) || allowed.some((model) => !models.has(model)))) {
      throw badInput('models must be null or an array of configured model IDs.');
    }
    patch.models = allowed === null ? null : [...new Set(allowed)];
  }
  if (Object.hasOwn(body, 'enabled')) {
    if (creating || typeof body.enabled !== 'boolean') {
      throw badInput('enabled is a boolean field for updating an existing key.');
    }
    patch.enabled = body.enabled;
  }
  return patch;
}

function userPatchInput(body) {
  const entries = Object.keys(body);
  if (entries.length === 0 || entries.some((field) => !USER_PATCH_FIELDS.has(field))) {
    throw badInput('Supply supported user fields.');
  }
  const patch = {};
  if (Object.hasOwn(body, 'quotaMicros')) {
    if (!Number.isSafeInteger(body.quotaMicros) || body.quotaMicros < 0) {
      throw badInput('quotaMicros must be a nonnegative safe integer.');
    }
    patch.quotaMicros = body.quotaMicros;
  }
  if (Object.hasOwn(body, 'enabled')) {
    if (typeof body.enabled !== 'boolean') {
      throw badInput('enabled must be a boolean.');
    }
    patch.enabled = body.enabled;
  }
  if (Object.hasOwn(body, 'note')) {
    if (body.note !== null && (typeof body.note !== 'string' || body.note.trim().length > 200)) {
      throw badInput('Ghi chú tối đa 200 ký tự.');
    }
    patch.note = body.note === null ? null : (body.note.trim() || null);
  }
  return patch;
}

function generateGiftcodeString() {
  const bytes = randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    raw += GIFTCODE_ALPHABET[bytes[i] % GIFTCODE_ALPHABET.length];
  }
  return `TC-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function giftcodeCreateInput(body) {
  let code = '';
  if (typeof body.code === 'string' && body.code.trim()) {
    code = body.code.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,40}$/.test(code)) {
      throw badInput('Mã nạp dài 3–40 ký tự, chỉ gồm chữ cái, số, dấu gạch ngang hoặc gạch dưới.');
    }
  } else {
    code = generateGiftcodeString();
  }
  if (!Number.isSafeInteger(body.amountMicros) || body.amountMicros < 1) {
    throw badInput('Giá trị mã nạp phải lớn hơn 0.');
  }
  const maxUses = Object.hasOwn(body, 'maxUses') ? body.maxUses : 1;
  if (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 100_000) {
    throw badInput('Số lượt dùng tối đa phải là số nguyên từ 1 đến 100.000.');
  }
  const expiresAt = normalizeExpiry(Object.hasOwn(body, 'expiresAt') ? body.expiresAt : null);
  let note = null;
  if (Object.hasOwn(body, 'note') && body.note !== null) {
    if (typeof body.note !== 'string' || body.note.trim().length > 200) {
      throw badInput('Ghi chú mã nạp tối đa 200 ký tự.');
    }
    note = body.note.trim() || null;
  }
  return { code, amountMicros: body.amountMicros, maxUses, expiresAt, note };
}

function giftcodePatchInput(body) {
  const entries = Object.keys(body);
  if (entries.length === 0 || entries.some((field) => !GIFTCODE_PATCH_FIELDS.has(field))) {
    throw badInput('Supply supported giftcode fields.');
  }
  const patch = {};
  if (Object.hasOwn(body, 'enabled')) {
    if (typeof body.enabled !== 'boolean') throw badInput('enabled must be a boolean.');
    patch.enabled = body.enabled;
  }
  if (Object.hasOwn(body, 'maxUses')) {
    if (!Number.isSafeInteger(body.maxUses) || body.maxUses < 1 || body.maxUses > 100_000) {
      throw badInput('Số lượt dùng tối đa phải là số nguyên từ 1 đến 100.000.');
    }
    patch.maxUses = body.maxUses;
  }
  if (Object.hasOwn(body, 'expiresAt')) {
    patch.expiresAt = normalizeExpiry(body.expiresAt);
  }
  if (Object.hasOwn(body, 'note')) {
    if (body.note !== null && (typeof body.note !== 'string' || body.note.trim().length > 200)) {
      throw badInput('Ghi chú tối đa 200 ký tự.');
    }
    patch.note = body.note === null ? null : (body.note.trim() || null);
  }
  return patch;
}

function requestFilters(searchParams, { allowQuery = false } = {}) {
  const filters = {};
  for (const field of ['from', 'to']) {
    if (!searchParams.has(field)) continue;
    const raw = searchParams.get(field)?.trim();
    if (!raw) continue;
    filters[field] = normalizeExpiry(raw);
  }
  if (searchParams.has('model')) {
    const m = searchParams.get('model')?.trim();
    if (m) {
      if (m.length > 160) throw badInput('model filter is too long.');
      filters.model = m;
    }
  }
  if (searchParams.has('status')) {
    const s = searchParams.get('status')?.trim();
    if (s && s !== 'all') {
      if (!VALID_REQUEST_STATUSES.has(s)) throw badInput('Trạng thái lọc không hợp lệ.');
      filters.status = s;
    }
  }
  if (allowQuery && searchParams.has('q')) {
    const q = searchParams.get('q')?.trim();
    if (q) {
      if (q.length > 120) throw badInput('Từ khóa tìm kiếm quá dài.');
      filters.q = q;
    }
  }
  return filters;
}

function analyticsDays(searchParams) {
  if (!searchParams.has('days')) return 14;
  const raw = searchParams.get('days');
  const val = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(val) || val < 1 || val > 90) {
    throw badInput('days must be an integer between 1 and 90.');
  }
  return val;
}

const vnCsvDateFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function formatCsvVnTime(isoUtc) {
  if (!isoUtc) return '';
  const d = new Date(isoUtc);
  return Number.isFinite(d.getTime()) ? vnCsvDateFormatter.format(d) : '';
}

function formatCsvUsd(micros) {
  if (micros === null || micros === undefined || !Number.isSafeInteger(micros)) return '';
  const negative = micros < 0;
  const abs = Math.abs(micros);
  const whole = Math.floor(abs / 1_000_000);
  const frac = String(abs % 1_000_000).padStart(6, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

function csvCell(value, { protectFormula = false } = {}) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (protectFormula && /^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function sendRequestsCsv(res, filename, rows, { includeOwner = false } = {}) {
  const header = includeOwner
    ? ['ID', 'Thời điểm tạo (UTC+7)', 'Hoàn tất (UTC+7)', 'Tên khóa', 'Tiền tố khóa', 'Tài khoản', 'Model', 'Endpoint', 'Trạng thái', 'HTTP', 'Token đầu vào', 'Token bộ đệm (Cache)', 'Token đầu ra', 'Chi phí đầu vào (USD)', 'Chi phí đầu ra (USD)', 'Tổng trừ (USD)', 'Ước tính']
    : ['ID', 'Thời điểm tạo (UTC+7)', 'Hoàn tất (UTC+7)', 'Model', 'Endpoint', 'Trạng thái', 'HTTP', 'Token đầu vào', 'Token bộ đệm (Cache)', 'Token đầu ra', 'Chi phí đầu vào (USD)', 'Chi phí đầu ra (USD)', 'Tổng trừ (USD)', 'Ước tính'];

  const lines = [header.map((h) => csvCell(h)).join(',')];
  for (const item of rows) {
    const base = [
      csvCell(item.id),
      csvCell(formatCsvVnTime(item.createdAt)),
      csvCell(formatCsvVnTime(item.finishedAt)),
    ];
    if (includeOwner) {
      base.push(
        csvCell(item.keyName ?? '', { protectFormula: true }),
        csvCell(item.keyPrefix ?? '', { protectFormula: true }),
        csvCell(item.username ? `@${item.username}` : '', { protectFormula: true }),
      );
    }
    base.push(
      csvCell(item.model, { protectFormula: true }),
      csvCell(item.endpoint, { protectFormula: true }),
      csvCell(item.status),
      csvCell(item.httpStatus ?? ''),
      csvCell(item.inputTokens ?? ''),
      csvCell(item.cachedTokens ?? ''),
      csvCell(item.outputTokens ?? ''),
      csvCell(formatCsvUsd(item.inputCostMicros)),
      csvCell(formatCsvUsd(item.outputCostMicros)),
      csvCell(formatCsvUsd(item.chargedMicros)),
      csvCell(item.estimated ? 'Có' : 'Không'),
    );
    lines.push(base.join(','));
  }

  const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  const body = `\uFEFF${lines.join('\r\n')}\r\n`;
  res.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${safeName}"`,
  });
  res.end(body);
}

function keyStatus(key) {
  if (!key.enabled) return 'disabled';
  if (key.expiresAt !== null && Date.parse(key.expiresAt) <= Date.now()) return 'expired';
  if (key.remainingMicros === 0) return 'exhausted';
  return 'active';
}

function withStatus(key) {
  return { ...key, status: keyStatus(key) };
}

function page(searchParams) {
  const result = {};
  for (const field of ['limit', 'before']) {
    if (!searchParams.has(field)) continue;
    const raw = searchParams.get(field);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || (field === 'limit' && value > 100)) {
      throw badInput(field === 'limit' ? 'limit must be between 1 and 100.' : 'before must be a positive cursor.');
    }
    result[field] = value;
  }
  return result;
}

function costMicros(tokens, rate) {
  const cost = (BigInt(tokens) * BigInt(rate) + 999_999n) / 1_000_000n;
  return cost <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cost) : null;
}

function inputCostWithCacheMicros(inputTokens, cachedTokens, inputRate, cachedRate) {
  const safeCached = Math.min(Math.max(0, cachedTokens ?? 0), inputTokens);
  const uncached = inputTokens - safeCached;
  const weighted = BigInt(uncached) * BigInt(inputRate) + BigInt(safeCached) * BigInt(cachedRate);
  const cost = (weighted + 999_999n) / 1_000_000n;
  return cost <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cost) : null;
}

const NON_PROMPT_BODY_KEYS = new Set([
  'model', 'stream', 'stream_options',
  'max_tokens', 'max_completion_tokens', 'max_output_tokens',
  'temperature', 'top_p', 'n', 'seed', 'user',
  'presence_penalty', 'frequency_penalty', 'logprobs', 'top_logprobs',
  'parallel_tool_calls', 'store', 'service_tier', 'truncation',
  'reasoning_effort', 'modalities', 'prediction',
]);
const STANDARD_ENVELOPE_KEYS = new Set(['role', 'content', 'type', 'text', 'messages', 'input', 'name']);
const OPAQUE_REFERENCE_KEYS = new Set([
  'previous_response_id', 'conversation', 'file_id', 'file_url', 'file_data',
  'image_url', 'input_image', 'input_audio', 'audio', 'video_url', 'document', 'container',
]);
const OPAQUE_MEDIA_TYPES = new Set([
  'image_url', 'input_image', 'image', 'input_audio', 'audio',
  'input_file', 'file', 'document', 'video', 'video_url',
]);

const MAX_PROMPT_TRAVERSAL_DEPTH = 128;

function* ownKeys(obj) {
  for (const k in obj) {
    if (Object.hasOwn(obj, k)) yield k;
  }
}

function analyzePromptInput(body, maxInputTokens) {
  let rawBytes = 0;
  let containerCount = 0;
  let visitedNodes = 0;
  let verifiable = true;
  const maxNodes = Math.max(maxInputTokens * 2, 2048);

  const exceeded = () => ({
    rawTokens: maxInputTokens + 1,
    budgetedTokens: maxInputTokens + 1,
    verifiable,
    exceededMaxInput: true,
  });

  // Strict O(depth) traversal stack for both arrays (index cursor) and objects (lazy generator iterator):
  // never allocates per-element arrays or Object.keys() lists and short-circuits on rawBytes/node/depth bounds.
  const stack = [{ kind: 'object', value: body, iter: ownKeys(body), isRoot: true }];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    let key;
    let value;
    let countKey;

    if (frame.kind === 'array') {
      if (frame.index >= frame.value.length) {
        stack.pop();
        continue;
      }
      key = '';
      value = frame.value[frame.index];
      frame.index += 1;
      countKey = false;
    } else {
      const next = frame.iter.next();
      if (next.done) {
        stack.pop();
        continue;
      }
      key = next.value;
      value = frame.value[key];
      if (frame.isRoot) {
        if (OPAQUE_REFERENCE_KEYS.has(key) && value !== null && value !== undefined && value !== '' && value !== false) {
          verifiable = false;
          continue;
        }
        if (NON_PROMPT_BODY_KEYS.has(key)) continue;
        countKey = false;
      } else {
        countKey = true;
      }
    }

    visitedNodes += 1;
    if (visitedNodes > maxNodes) return exceeded();
    if (value === null || value === undefined) continue;

    if (OPAQUE_REFERENCE_KEYS.has(key) && value !== '' && value !== false) {
      verifiable = false;
      continue;
    }

    if (typeof value === 'string') {
      if (countKey && !STANDARD_ENVELOPE_KEYS.has(key)) {
        rawBytes += Buffer.byteLength(key, 'utf8');
      }
      if (/^data:/i.test(value)) {
        verifiable = false;
        rawBytes += 3200;
      } else if ((key === 'url' || key === 'image_url') && /^https?:\/\//i.test(value)) {
        verifiable = false;
        rawBytes += 3200;
      } else {
        // Byte-level BPE upper bound: every UTF-8 byte maps to at most 1 token in cl100k/o200k/Claude/Gemini tokenizers.
        rawBytes += Buffer.byteLength(value, 'utf8');
      }
      if (rawBytes > maxInputTokens) return exceeded();
      continue;
    }

    if (typeof value === 'number' || typeof value === 'boolean') {
      if (countKey && !STANDARD_ENVELOPE_KEYS.has(key)) {
        rawBytes += Buffer.byteLength(key, 'utf8');
      }
      rawBytes += String(value).length;
      if (rawBytes > maxInputTokens) return exceeded();
      continue;
    }

    if (Array.isArray(value)) {
      if (value.length > maxNodes || stack.length >= MAX_PROMPT_TRAVERSAL_DEPTH) return exceeded();
      containerCount += 1;
      stack.push({ kind: 'array', value, index: 0 });
      continue;
    }

    if (typeof value === 'object') {
      if (stack.length >= MAX_PROMPT_TRAVERSAL_DEPTH) return exceeded();
      containerCount += 1;
      if (typeof value.type === 'string' && OPAQUE_MEDIA_TYPES.has(value.type.toLowerCase())) {
        verifiable = false;
      }
      stack.push({ kind: 'object', value, iter: ownKeys(value), isRoot: false });
    }
  }

  // rawTokens is the strict payload byte bound enforced against model.maxInputTokens;
  // budgetedTokens adds generous chat-template framing overhead for partial-wallet reservations.
  const rawTokens = Math.max(1, rawBytes);
  const budgetedTokens = rawTokens + 32 + containerCount * 8;
  return { rawTokens, budgetedTokens, verifiable, exceededMaxInput: false };
}

function inferenceBudget(body, endpoint, model) {
  if (Object.hasOwn(body, 'stream') && typeof body.stream !== 'boolean') {
    throw badInput('stream must be a boolean.');
  }
  const fields = endpoint === CHAT ? ['max_tokens', 'max_completion_tokens'] : ['max_output_tokens'];
  const present = fields.filter((field) => body[field] != null);
  if (present.length > 1) throw badInput('Use a single output token limit.');
  const field = present[0] ?? (endpoint === CHAT ? model.chatOutputLimitField ?? fields[0] : fields[0]);
  const outputTokens = body[field] ?? model.maxOutputTokens;
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 1 || outputTokens > model.maxOutputTokens) {
    throw badInput(`${field} must be between 1 and ${model.maxOutputTokens} for this model.`);
  }
  const choices = endpoint === CHAT ? body.n ?? 1 : 1;
  if (!Number.isSafeInteger(choices) || choices < 1 || choices > 10) {
    throw badInput('n must be an integer between 1 and 10.');
  }
  for (const limit of fields) delete body[limit];
  body[field] = outputTokens;
  return {
    inputReservedMicros: costMicros(model.maxInputTokens, model.inputMicrosPerMillion),
    outputReservedMicros: costMicros(outputTokens * choices, model.outputMicrosPerMillion),
    field,
    outputTokens,
    choices,
  };
}

function accounting(observation, model, budget) {
  const { inputTokens, outputTokens } = observation;
  if (inputTokens !== null && outputTokens !== null) {
    const cachedTokens = Number.isSafeInteger(observation.cachedTokens) && observation.cachedTokens > 0
      ? Math.min(observation.cachedTokens, inputTokens)
      : 0;
    const cachedRate = model.cachedInputMicrosPerMillion ?? Math.round(model.inputMicrosPerMillion * 0.25);
    const inputCostMicros = inputCostWithCacheMicros(inputTokens, cachedTokens, model.inputMicrosPerMillion, cachedRate);
    const outputCostMicros = costMicros(outputTokens, model.outputMicrosPerMillion);
    if (inputCostMicros !== null && outputCostMicros !== null && Number.isSafeInteger(inputCostMicros + outputCostMicros)) {
      return { ...observation, cachedTokens, inputCostMicros, outputCostMicros, estimated: false };
    }
  }
  const estimated = observation.status !== 'upstream_error';
  return {
    ...observation,
    status: observation.status === 'success' ? 'usage_missing' : observation.status,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    inputCostMicros: estimated ? budget.inputReservedMicros : 0,
    outputCostMicros: estimated ? budget.outputReservedMicros : 0,
    estimated,
  };
}

function keyError(code) {
  switch (code) {
    case 'key_expired': return new HttpError(401, code, 'This API key expired.');
    case 'key_disabled': return new HttpError(401, code, 'This API key is disabled.');
    case 'model_forbidden': return new HttpError(403, code, 'This key cannot call the requested model.');
    case 'quota_exceeded': return new HttpError(429, code, 'Remaining quota does not cover this request.');
    default: return new HttpError(401, 'invalid_key', 'Supply a valid gateway API key.');
  }
}

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function createAuthRateLimiter({
  windowMs = 5 * 60_000,
  maxIpAttempts = 30,
  maxPairFailures = 10,
  maxAccountFailures = 0,
  maxBuckets = 2000,
  trustCfConnectingIp = true,
} = {}) {
  const buckets = new Map();

  function evictIfNeeded(now) {
    if (buckets.size < maxBuckets) return;
    for (const [k, item] of buckets) {
      if (item.resetAt <= now) buckets.delete(k);
    }
    while (buckets.size >= maxBuckets) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  function incrementBucket(key, now) {
    const entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      evictIfNeeded(now);
      const next = { count: 1, resetAt: now + windowMs };
      buckets.set(key, next);
      return next.count;
    }
    entry.count += 1;
    return entry.count;
  }

  function isBlocked(key, limit, now) {
    const entry = buckets.get(key);
    if (!entry) return false;
    if (entry.resetAt <= now) {
      buckets.delete(key);
      return false;
    }
    return entry.count >= limit;
  }

  function getIp(req) {
    const peer = String(req.socket?.remoteAddress || '').trim();
    if (trustCfConnectingIp && isLoopbackAddress(peer)) {
      const cfIp = String(req.headers['cf-connecting-ip'] ?? '').trim().slice(0, 64);
      if (cfIp && isIP(cfIp)) return cfIp;
    }
    return peer.slice(0, 64) || 'local';
  }

  function hashedKey(prefix, raw) {
    const normalized = String(raw ?? '').trim().toLowerCase().slice(0, 160);
    if (!normalized) return '';
    return `${prefix}:${hash(normalized).toString('hex').slice(0, 24)}`;
  }

  return {
    checkIp(req) {
      const now = Date.now();
      const count = incrementBucket(`ip:${getIp(req)}`, now);
      if (count > maxIpAttempts) {
        throw new HttpError(429, 'rate_limited', 'Quá nhiều lượt thử xác thực từ địa chỉ IP này. Vui lòng chờ vài phút rồi thử lại.');
      }
    },
    assertNotLocked(req, identifier = '') {
      const now = Date.now();
      const pairKey = hashedKey(`pair:${getIp(req)}`, identifier);
      if (pairKey && isBlocked(pairKey, maxPairFailures, now)) {
        throw new HttpError(429, 'rate_limited', 'Quá nhiều lượt thử sai cho tài khoản này. Vui lòng chờ vài phút rồi thử lại.');
      }
      if (maxAccountFailures > 0) {
        const acctKey = hashedKey('acct', identifier);
        if (acctKey && isBlocked(acctKey, maxAccountFailures, now)) {
          throw new HttpError(429, 'rate_limited', 'Quá nhiều lượt thử sai quản trị. Vui lòng chờ vài phút hoặc dùng ADMIN_TOKEN.');
        }
      }
    },
    recordFailure(req, identifier = '') {
      const now = Date.now();
      const pairKey = hashedKey(`pair:${getIp(req)}`, identifier);
      if (pairKey) incrementBucket(pairKey, now);
      if (maxAccountFailures > 0) {
        const acctKey = hashedKey('acct', identifier);
        if (acctKey) incrementBucket(acctKey, now);
      }
    },
    clearSuccess(req, identifier = '') {
      const pairKey = hashedKey(`pair:${getIp(req)}`, identifier);
      if (pairKey) buckets.delete(pairKey);
    },
  };
}

export function createGateway({ config, store }) {
  const adminHash = hash(config.adminToken);
  const adminUsernameHash = hash((config.adminUsername ?? 'admin').toLowerCase());
  const adminPasswordHash = config.adminPassword ? hash(config.adminPassword) : null;
  const adminCredFingerprint = hash(`${(config.adminUsername ?? 'admin').toLowerCase()}:${config.adminPassword ?? ''}:${config.adminToken}`).toString('hex');
  const authMaxBodyBytes = Math.min(config.maxBodyBytes ?? 16_384, 16_384);
  const notFound = () => new HttpError(404, 'not_found', 'Route or resource not found.');
  const running = new Set();
  const trustCfConnectingIp = config.trustCfConnectingIp ?? true;
  const checkAuthRate = createAuthRateLimiter({ windowMs: 5 * 60_000, maxIpAttempts: 30, maxPairFailures: 10, maxAccountFailures: 0, trustCfConnectingIp });
  const checkAdminLoginRate = createAuthRateLimiter({ windowMs: 5 * 60_000, maxIpAttempts: 15, maxPairFailures: 6, maxAccountFailures: 0, trustCfConnectingIp });
  const checkRedeemRate = createAuthRateLimiter({ windowMs: 5 * 60_000, maxIpAttempts: 25, maxPairFailures: 12, maxAccountFailures: 0, trustCfConnectingIp });
  const defaultUserQuotaMicros = config.defaultUserQuotaMicros ?? 0;
  const maxKeysPerUser = config.maxKeysPerUser ?? 5;
  const sessionTtlMs = config.sessionTtlMs ?? 7 * 24 * 3_600_000;
  const inviteCode = config.inviteCode ?? null;
  const backupDir = config.backupDir ?? null;
  const backupRetentionCount = config.backupRetentionCount ?? 14;
  const backupIntervalHours = config.backupIntervalHours ?? 24;

  function authenticate(req, readOnly) {
    const key = store.findKey(bearer(req));
    if (!key) throw keyError('invalid_key');
    if (!key.enabled) throw keyError('key_disabled');
    if (!readOnly && keyStatus(key) === 'expired') throw keyError('key_expired');
    return key;
  }

  function authenticateSession(req) {
    const token = readCookie(req, SESSION_COOKIE) || bearer(req);
    const user = store.findSessionUser(token);
    if (!user) throw new HttpError(401, 'session_required', 'Vui lòng đăng nhập để tiếp tục.');
    return { user, token };
  }

  function formatUserProfile(user) {
    return { ...user, maxKeys: maxKeysPerUser };
  }

  async function authRoutes(req, res, url) {
    if (url.pathname === '/api/auth/me' && req.method === 'GET') {
      const { user } = authenticateSession(req);
      return json(res, 200, { user: formatUserProfile(user) });
    }

    if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
      assertSameOriginCsrf(req);
      const token = readCookie(req, SESSION_COOKIE) || bearer(req);
      if (token) store.deleteSession(token);
      res.setHeader('set-cookie', sessionCookieHeader(req, '', 0));
      res.writeHead(204);
      return res.end();
    }

    if (url.pathname === '/api/auth/register' && req.method === 'POST') {
      assertSameOriginCsrf(req);
      checkAuthRate.checkIp(req);
      const body = await readObject(req, authMaxBodyBytes);
      const username = typeof body.username === 'string' ? body.username.trim() : '';
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const providedInvite = typeof body.inviteCode === 'string' ? body.inviteCode.trim() : '';

      if (!/^[A-Za-z0-9_-]{3,32}$/.test(username)) {
        throw badInput('Tên đăng nhập phải dài 3–32 ký tự và chỉ gồm chữ cái, số, dấu gạch dưới hoặc gạch ngang.');
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
        throw badInput('Địa chỉ email không hợp lệ.');
      }
      if (password.length < 8 || password.length > 128) {
        throw badInput('Mật khẩu phải dài từ 8 đến 128 ký tự.');
      }
      if (inviteCode !== null) {
        const expected = hash(inviteCode);
        const actual = hash(providedInvite);
        if (!providedInvite || !timingSafeEqual(expected, actual)) {
          throw new HttpError(403, 'invalid_invite_code', 'Mã mời không hợp lệ hoặc bị thiếu.');
        }
      }

      const user = store.createUser({
        username,
        email,
        password,
        quotaMicros: defaultUserQuotaMicros,
      });
      const token = store.createSession(user.id, sessionTtlMs);
      res.setHeader('set-cookie', sessionCookieHeader(req, token, Math.floor(sessionTtlMs / 1000)));
      return json(res, 201, { user: formatUserProfile(user) });
    }

    if (url.pathname === '/api/auth/login' && req.method === 'POST') {
      assertSameOriginCsrf(req);
      checkAuthRate.checkIp(req);
      const body = await readObject(req, authMaxBodyBytes);
      const identifier = typeof body.identifier === 'string' ? body.identifier.trim().slice(0, 160) : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!identifier || !password) {
        throw badInput('Vui lòng nhập tên đăng nhập/email và mật khẩu.');
      }
      checkAuthRate.assertNotLocked(req, identifier);
      const result = store.authenticateUser({ identifier, password });
      if (result.error === 'account_disabled') {
        throw new HttpError(403, 'account_disabled', 'Tài khoản này đã bị vô hiệu hóa.');
      }
      if (result.error || !result.user) {
        checkAuthRate.recordFailure(req, identifier);
        throw new HttpError(401, 'invalid_credentials', 'Tên đăng nhập/email hoặc mật khẩu không đúng.');
      }
      checkAuthRate.clearSuccess(req, identifier);
      const token = store.createSession(result.user.id, sessionTtlMs);
      res.setHeader('set-cookie', sessionCookieHeader(req, token, Math.floor(sessionTtlMs / 1000)));
      return json(res, 200, { user: formatUserProfile(result.user) });
    }

    if (url.pathname === '/api/auth/change-password' && req.method === 'POST') {
      assertSameOriginCsrf(req);
      checkAuthRate.checkIp(req);
      const { user, token } = authenticateSession(req);
      checkAuthRate.assertNotLocked(req, `pw:${user.id}`);
      const body = await readObject(req, authMaxBodyBytes);
      const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
      const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
      if (!currentPassword) {
        throw badInput('Vui lòng nhập mật khẩu hiện tại.');
      }
      if (newPassword.length < 8 || newPassword.length > 128) {
        throw badInput('Mật khẩu mới phải dài từ 8 đến 128 ký tự.');
      }
      if (currentPassword === newPassword) {
        throw badInput('Mật khẩu mới phải khác mật khẩu hiện tại.');
      }
      try {
        store.changeUserPassword(user.id, { currentPassword, newPassword, keepSessionToken: token });
      } catch (err) {
        if (err?.code === 'invalid_current_password') checkAuthRate.recordFailure(req, `pw:${user.id}`);
        throw err;
      }
      checkAuthRate.clearSuccess(req, `pw:${user.id}`);
      return json(res, 200, { ok: true, message: 'Đã đổi mật khẩu thành công. Các thiết bị khác đã được đăng xuất.' });
    }

    throw notFound();
  }

  async function consoleRoutes(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      assertSameOriginCsrf(req);
    }
    const { user } = authenticateSession(req);

    if (url.pathname === '/api/console/analytics' && req.method === 'GET') {
      return json(res, 200, store.getAnalytics({
        days: analyticsDays(url.searchParams),
        userId: user.id,
        modelsMap: config.models,
      }));
    }

    if (url.pathname === '/api/console/transactions' && req.method === 'GET') {
      return json(res, 200, store.listUserTransactions(user.id, page(url.searchParams)));
    }

    if (url.pathname === '/api/console/redeem' && req.method === 'POST') {
      checkRedeemRate.checkIp(req);
      checkRedeemRate.assertNotLocked(req, `redeem:${user.id}`);
      const body = await readObject(req, authMaxBodyBytes);
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!code || code.length > 64) {
        throw badInput('Vui lòng nhập mã nạp hợp lệ.');
      }
      let redeemed;
      try {
        redeemed = store.redeemGiftcode(user.id, code);
      } catch (err) {
        checkRedeemRate.recordFailure(req, `redeem:${user.id}`);
        throw err;
      }
      checkRedeemRate.clearSuccess(req, `redeem:${user.id}`);
      return json(res, 200, {
        ...redeemed,
        user: formatUserProfile(redeemed.user),
      });
    }

    if (url.pathname === '/api/console/keys') {
      if (req.method === 'GET') {
        return json(res, 200, {
          user: formatUserProfile(user),
          items: store.listUserKeys(user.id).map(withStatus),
        });
      }
      if (req.method === 'POST') {
        const body = await readObject(req, config.maxBodyBytes);
        const input = userKeyInput(body, config.models, true);
        const created = store.createUserKey(user.id, input, maxKeysPerUser);
        return json(res, 201, withStatus(created));
      }
    }

    const [, id, sub] = CONSOLE_KEY_ROUTE.exec(url.pathname) ?? [];
    if (!id) throw notFound();

    if (req.method === 'GET') {
      const key = store.getUserKey(user.id, id);
      if (!key) throw notFound();
      if (sub === '/requests') {
        return json(res, 200, store.listRequests(id, { ...page(url.searchParams), ...requestFilters(url.searchParams) }));
      }
      if (sub === '/requests.csv') {
        const rows = store.exportRequests({ keyId: id, ...requestFilters(url.searchParams) });
        return sendRequestsCsv(res, `tiencoder-${key.keyPrefix}-requests.csv`, rows, { includeOwner: false });
      }
      if (sub === '/secret') {
        const secret = store.revealUserKeySecret(user.id, id);
        if (!secret) throw new HttpError(404, 'secret_unavailable', 'Khóa cũ không lưu bản mã hóa để sao chép lại.');
        return json(res, 200, { key: secret });
      }
      return json(res, 200, withStatus(key));
    }
    if (sub) throw notFound();

    if (req.method === 'PATCH') {
      const body = await readObject(req, config.maxBodyBytes);
      const updated = store.updateUserKey(user.id, id, userKeyInput(body, config.models, false), maxKeysPerUser);
      if (!updated) throw notFound();
      return json(res, 200, withStatus(updated));
    }
    if (req.method === 'DELETE') {
      if (!store.disableUserKey(user.id, id)) throw notFound();
      res.writeHead(204);
      return res.end();
    }
    throw notFound();
  }

  function hasValidAdminSession(req) {
    const token = readCookie(req, ADMIN_SESSION_COOKIE);
    return store.hasAdminSession(token, adminCredFingerprint);
  }

  async function admin(req, res, url) {
    if (url.pathname === '/admin/v1/login' && req.method === 'POST') {
      assertSameOriginCsrf(req);
      checkAdminLoginRate.checkIp(req);
      if (!adminPasswordHash) {
        throw new HttpError(403, 'admin_password_not_configured', 'Chưa cấu hình ADMIN_PASSWORD trên máy chủ. Hãy đăng nhập bằng ADMIN_TOKEN.');
      }
      const body = await readObject(req, authMaxBodyBytes);
      const username = typeof body.username === 'string' ? body.username.trim().toLowerCase().slice(0, 64) : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const rateTarget = username || 'admin';
      checkAdminLoginRate.assertNotLocked(req, rateTarget);
      const userOk = Boolean(username) && timingSafeEqual(adminUsernameHash, hash(username));
      const passOk = Boolean(password) && timingSafeEqual(adminPasswordHash, hash(password));
      if (!userOk || !passOk) {
        checkAdminLoginRate.recordFailure(req, rateTarget);
        throw new HttpError(401, 'invalid_credentials', 'Tên tài khoản hoặc mật khẩu quản trị không đúng.');
      }
      checkAdminLoginRate.clearSuccess(req, rateTarget);
      const sessToken = store.createAdminSession(ADMIN_SESSION_TTL_MS, adminCredFingerprint);
      res.setHeader('set-cookie', sessionCookieHeader(req, sessToken, Math.floor(ADMIN_SESSION_TTL_MS / 1000), ADMIN_SESSION_COOKIE));
      return json(res, 200, { ok: true, username: config.adminUsername ?? 'admin' });
    }

    if (url.pathname === '/admin/v1/logout' && req.method === 'POST') {
      assertSameOriginCsrf(req);
      const token = readCookie(req, ADMIN_SESSION_COOKIE);
      if (token) store.deleteAdminSession(token);
      res.setHeader('set-cookie', sessionCookieHeader(req, '', 0, ADMIN_SESSION_COOKIE));
      res.writeHead(204);
      return res.end();
    }

    const tokenOk = timingSafeEqual(adminHash, hash(bearer(req)));
    if (!tokenOk) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        assertSameOriginCsrf(req);
      }
      if (!hasValidAdminSession(req)) {
        throw new HttpError(401, 'admin_required', 'Supply a valid administrator credential.');
      }
    }
    if (url.pathname === '/admin/v1/sessions/revoke-all' && req.method === 'POST') {
      store.deleteAllAdminSessions();
      res.setHeader('set-cookie', sessionCookieHeader(req, '', 0, ADMIN_SESSION_COOKIE));
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/admin/v1/vault/status' && req.method === 'GET') {
      return json(res, 200, {
        usingAdminTokenFallback: Boolean(config.keyVaultUsingAdminTokenFallback),
        ...store.getVaultStatus(),
        migrationSummary: store.migrationSummary ?? { legacyKeysHardened: 0, vaultKeysReencrypted: 0 },
      });
    }
    if (url.pathname === '/admin/v1/models' && req.method === 'GET') {
      return json(res, 200, { items: [...config.models.values()] });
    }
    if (url.pathname === '/admin/v1/analytics' && req.method === 'GET') {
      return json(res, 200, store.getAnalytics({
        days: analyticsDays(url.searchParams),
        userId: null,
        modelsMap: config.models,
      }));
    }
    if (url.pathname === '/admin/v1/transactions' && req.method === 'GET') {
      const userIdFilter = url.searchParams.get('userId')?.trim() || null;
      return json(res, 200, store.listAllTransactions({ ...page(url.searchParams), userId: userIdFilter }));
    }
    if (url.pathname === '/admin/v1/giftcodes') {
      if (req.method === 'GET') {
        return json(res, 200, { items: store.listGiftcodes() });
      }
      if (req.method === 'POST') {
        const body = await readObject(req, config.maxBodyBytes);
        return json(res, 201, store.createGiftcode(giftcodeCreateInput(body)));
      }
    }
    const [, giftcodeId] = ADMIN_GIFTCODE_ROUTE.exec(url.pathname) ?? [];
    if (giftcodeId) {
      if (req.method === 'PATCH') {
        const body = await readObject(req, config.maxBodyBytes);
        const updated = store.updateGiftcode(giftcodeId, giftcodePatchInput(body));
        if (!updated) throw notFound();
        return json(res, 200, updated);
      }
      if (req.method === 'DELETE') {
        const updated = store.updateGiftcode(giftcodeId, { enabled: false });
        if (!updated) throw notFound();
        res.writeHead(204);
        return res.end();
      }
      throw notFound();
    }
    if (url.pathname === '/admin/v1/backups') {
      if (req.method === 'GET') {
        return json(res, 200, {
          enabled: Boolean(backupDir),
          intervalHours: backupIntervalHours,
          retentionCount: backupRetentionCount,
          items: store.listBackups(backupDir),
        });
      }
      if (req.method === 'POST') {
        const created = store.createBackup(backupDir, { label: 'manual', retentionCount: backupRetentionCount });
        return json(res, 201, created);
      }
    }
    const [, backupFilename] = ADMIN_BACKUP_ROUTE.exec(url.pathname) ?? [];
    if (backupFilename) {
      if (!backupDir) throw new HttpError(503, 'backup_unconfigured', 'Chưa cấu hình thư mục sao lưu SQLite.');
      const fullPath = join(backupDir, backupFilename);
      let st;
      try {
        st = statSync(fullPath);
      } catch {
        throw notFound();
      }
      if (!st.isFile()) throw notFound();
      if (req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'application/vnd.sqlite3',
          'content-length': String(st.size),
          'content-disposition': `attachment; filename="${backupFilename}"`,
        });
        await new Promise((resolve, reject) => {
          const stream = createReadStream(fullPath);
          stream.on('error', reject);
          res.on('close', resolve);
          res.on('finish', resolve);
          stream.pipe(res);
        });
        return;
      }
      if (req.method === 'DELETE') {
        rmSync(fullPath, { force: true });
        res.writeHead(204);
        return res.end();
      }
      throw notFound();
    }
    if (url.pathname === '/admin/v1/users' && req.method === 'GET') {
      return json(res, 200, { items: store.listUsers().map(formatUserProfile) });
    }
    const [, userId, userSub] = ADMIN_USER_ROUTE.exec(url.pathname) ?? [];
    if (userId) {
      if (userSub === '/reset-password') {
        if (req.method !== 'POST') throw notFound();
        const body = await readObject(req, config.maxBodyBytes);
        const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
        if (newPassword.length < 8 || newPassword.length > 128) {
          throw badInput('Mật khẩu mới phải dài từ 8 đến 128 ký tự.');
        }
        const updated = store.resetUserPassword(userId, newPassword);
        if (!updated) throw notFound();
        return json(res, 200, { ok: true, user: formatUserProfile(updated) });
      }
      if (req.method === 'GET') {
        const found = store.getUser(userId);
        if (!found) throw notFound();
        return json(res, 200, formatUserProfile(found));
      }
      if (req.method === 'PATCH') {
        const body = await readObject(req, config.maxBodyBytes);
        const updated = store.updateUser(userId, userPatchInput(body));
        if (!updated) throw notFound();
        return json(res, 200, formatUserProfile(updated));
      }
      throw notFound();
    }
    if (url.pathname === '/admin/v1/requests' && req.method === 'GET') {
      return json(res, 200, store.listAllRequests({
        ...page(url.searchParams),
        ...requestFilters(url.searchParams, { allowQuery: true }),
      }));
    }
    if (url.pathname === '/admin/v1/requests.csv' && req.method === 'GET') {
      const rows = store.exportRequests(requestFilters(url.searchParams, { allowQuery: true }));
      return sendRequestsCsv(res, 'tiencoder-all-requests.csv', rows, { includeOwner: true });
    }
    if (url.pathname === '/admin/v1/keys') {
      if (req.method === 'GET') return json(res, 200, { items: store.listKeys().map(withStatus) });
      if (req.method === 'POST') {
        const body = await readObject(req, config.maxBodyBytes);
        return json(res, 201, withStatus(store.createKey(keyInput(body, config.models, true))));
      }
    }
    const [, id, sub] = KEY_ROUTE.exec(url.pathname) ?? [];
    if (!id) throw notFound();
    if (req.method === 'GET') {
      const key = store.getKey(id);
      if (!key) throw notFound();
      if (sub === '/requests') {
        return json(res, 200, store.listRequests(id, { ...page(url.searchParams), ...requestFilters(url.searchParams) }));
      }
      if (sub === '/requests.csv') {
        const rows = store.exportRequests({ keyId: id, ...requestFilters(url.searchParams) });
        return sendRequestsCsv(res, `tiencoder-${key.keyPrefix}-requests.csv`, rows, { includeOwner: true });
      }
      if (sub === '/secret') {
        const secret = store.revealKeySecret(id);
        if (!secret) throw new HttpError(404, 'secret_unavailable', 'Khóa cũ không lưu bản mã hóa để sao chép lại.');
        return json(res, 200, { key: secret });
      }
      return json(res, 200, withStatus(key));
    }
    if (sub) throw notFound();
    if (req.method === 'PATCH') {
      const body = await readObject(req, config.maxBodyBytes);
      const updated = store.updateKey(id, keyInput(body, config.models, false));
      if (!updated) throw notFound();
      return json(res, 200, withStatus(updated));
    }
    if (req.method === 'DELETE') {
      if (!store.updateKey(id, { enabled: false })) throw notFound();
      res.writeHead(204);
      return res.end();
    }
    throw notFound();
  }

  async function inference(req, res, key, endpoint, requestId) {
    // Reject zero-balance keys before buffering/parsing large inference bodies or traversing JSON prompts.
    if (key.remainingMicros <= 0) {
      req.resume();
      throw keyError('quota_exceeded');
    }
    const body = await readObject(req, config.maxBodyBytes, {
      maxDepth: config.maxJsonDepth ?? DEFAULT_MAX_JSON_DEPTH,
      maxStructuralTokens: config.maxJsonStructuralTokens ?? DEFAULT_MAX_JSON_STRUCTURAL_TOKENS,
      complexityErrorCode: 'context_length_exceeded',
    });
    const model = config.models.get(body.model);
    if (!model) throw new HttpError(404, 'model_not_found', 'Use a model ID listed at /v1/models.');
    if (key.models !== null && !key.models.includes(body.model)) throw keyError('model_forbidden');
    const budget = inferenceBudget(body, endpoint, model);
    const prompt = analyzePromptInput(body, model.maxInputTokens);
    if (prompt.exceededMaxInput || prompt.rawTokens > model.maxInputTokens) {
      throw new HttpError(
        400,
        'context_length_exceeded',
        `Request input exceeds the configured maxInputTokens (${model.maxInputTokens}) for ${model.id}.`,
      );
    }
    if (res.destroyed) return;
    // Only allow partial-wallet bounded reservations when input tokens have a verifiable byte-level upper bound.
    // Opaque inputs (images, audio, PDFs, previous_response_id, file_id) must cover full worst-case projectedCost.
    const rawUpperInputCost = costMicros(prompt.budgetedTokens, model.inputMicrosPerMillion);
    const upperBoundInputCost = rawUpperInputCost === null
      ? budget.inputReservedMicros
      : Math.min(budget.inputReservedMicros, rawUpperInputCost);
    const minOutputSlice = Math.min(budget.outputTokens, 256);
    const minOutputCost = costMicros(minOutputSlice * budget.choices, model.outputMicrosPerMillion) ?? 50_000;
    const minReserveMicros = prompt.verifiable
      ? Math.max(50_000, upperBoundInputCost + minOutputCost)
      : null;
    const job = store.reserve({
      keyId: key.id, model: model.id, endpoint,
      inputReservedMicros: budget.inputReservedMicros,
      outputReservedMicros: budget.outputReservedMicros,
      leaseExpiresAt: Date.now() + config.upstreamTimeoutMs + 60_000,
      minReserveMicros,
    });
    if (job.error) throw keyError(job.error);
    const effectiveBudget = {
      inputReservedMicros: job.inputReservedMicros ?? budget.inputReservedMicros,
      outputReservedMicros: job.outputReservedMicros ?? budget.outputReservedMicros,
    };
    // When bounded reservation is lower than worst-case projected cost, subtract the provable input upper bound FIRST
    // and clamp upstream output tokens strictly to the remaining affordable budget.
    const actualReserve = effectiveBudget.inputReservedMicros + effectiveBudget.outputReservedMicros;
    const projectedCost = budget.inputReservedMicros + budget.outputReservedMicros;
    if (actualReserve < projectedCost) {
      const remainingForOutput = actualReserve - upperBoundInputCost;
      const maxAffordableOutput = remainingForOutput > 0
        ? Number((BigInt(remainingForOutput) * 1_000_000n) / (BigInt(model.outputMicrosPerMillion) * BigInt(budget.choices)))
        : 0;
      if (maxAffordableOutput < 1) {
        store.settle(job.id, {
          httpStatus: 429, status: 'upstream_error', inputTokens: null, outputTokens: null,
          cachedTokens: null, inputCostMicros: 0, outputCostMicros: 0, estimated: false,
        });
        throw keyError('quota_exceeded');
      }
      if (maxAffordableOutput < budget.outputTokens) {
        body[budget.field] = maxAffordableOutput;
      }
    }

    const clientAbort = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        clientAbort.abort(new Error('Downstream client disconnected'));
      }
    };
    res.on('close', onClientClose);
    let observation;
    try {
      observation = await proxyInference({
        res, requestId, endpoint, body, url: new URL(endpoint, config.routerOrigin),
        key: config.routerApiKey,
        signal: AbortSignal.any([AbortSignal.timeout(config.upstreamTimeoutMs), clientAbort.signal]),
      });
    } catch (error) {
      observation = { httpStatus: null, status: 'transport_error', inputTokens: null, outputTokens: null };
      throw error;
    } finally {
      res.off('close', onClientClose);
      store.settle(job.id, accounting(observation, model, effectiveBudget));
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  }

  async function handleRequest(req, res) {
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');

    try {
      let url;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        throw badInput('Malformed request URL.');
      }
      const { pathname } = url;
      if (CORS_API_PATHS.has(pathname)) {
        res.setHeader('access-control-allow-origin', '*');
        res.setHeader('access-control-expose-headers', 'x-request-id, retry-after');
        if (req.method === 'OPTIONS') {
          res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
          res.setHeader('access-control-allow-headers', 'authorization, content-type, accept, x-requested-with');
          res.setHeader('access-control-max-age', '86400');
          res.writeHead(204);
          return res.end();
        }
      }
      if (pathname === '/healthz' && req.method === 'GET') return json(res, 200, { status: 'ok' });
      if (pathname === '/api/public/models' && req.method === 'GET') {
        return json(res, 200, {
          inviteRequired: inviteCode !== null,
          defaultUserQuotaMicros,
          maxKeysPerUser,
          items: [...config.models.values()],
        });
      }
      if (pathname.startsWith('/admin/v1/')) return await admin(req, res, url);
      if (pathname.startsWith('/api/auth/')) return await authRoutes(req, res, url);
      if (pathname.startsWith('/api/console/')) return await consoleRoutes(req, res, url);

      if (req.method === 'GET' && ['/api/usage', '/api/usage/requests', '/api/usage/requests.csv'].includes(pathname)) {
        const key = authenticate(req, true);
        if (pathname === '/api/usage') return json(res, 200, withStatus(key));
        if (pathname === '/api/usage/requests.csv') {
          const rows = store.exportRequests({ keyId: key.id, ...requestFilters(url.searchParams) });
          return sendRequestsCsv(res, `tiencoder-${key.keyPrefix}-requests.csv`, rows, { includeOwner: false });
        }
        const result = store.listRequests(key.id, { ...page(url.searchParams), ...requestFilters(url.searchParams) });
        return json(res, 200, result);
      }

      if (req.method === 'GET' && pathname === '/v1/models') {
        const key = authenticate(req, false);
        const allowed = [...config.models.keys()].filter((model) => key.models === null || key.models.includes(model));
        return json(res, 200, {
          object: 'list', data: allowed.map((id) => ({ id, object: 'model', created: 0, owned_by: '9router' })),
        });
      }

      if (req.method === 'POST' && [CHAT, RESPONSES].includes(pathname)) {
        return await inference(req, res, authenticate(req, false), pathname, requestId);
      }
      throw notFound();
    } catch (error) {
      const mappedStatus = error instanceof HttpError
        ? error.status
        : STORE_ERROR_STATUS[error.code] ?? 500;
      if (mappedStatus === 500) console.error('Gateway request failed', { requestId, code: error.code ?? 'internal_error' });
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      if (error instanceof HttpError && error.closeConnection) {
        res.setHeader('connection', 'close');
      }
      json(res, mappedStatus, { error: {
        type: mappedStatus === 429 ? 'rate_limit_error' : mappedStatus >= 500 ? 'server_error' : 'invalid_request_error',
        code: mappedStatus === 500 ? 'internal_error' : error.code,
        message: mappedStatus === 500 ? 'Gateway internal error.' : error.message,
      } });
    }
  }

  const server = createServer((req, res) => {
    const operation = handleRequest(req, res);
    running.add(operation);
    const remove = () => running.delete(operation);
    operation.then(remove, remove);
  });
  const serverRequestTimeout = Math.max(360_000, (config.upstreamTimeoutMs ?? 600_000) + 60_000);
  server.requestTimeout = serverRequestTimeout;
  server.headersTimeout = Math.min(60_000, serverRequestTimeout);
  server.keepAliveTimeout = 65_000;
  server.waitForRequests = () => Promise.allSettled(running);
  return server;
}

function start() {
  const config = loadConfig();
  if (config.databasePath !== ':memory:') mkdirSync(dirname(config.databasePath), { recursive: true });
  const store = createStore(config.databasePath, {
    encryptionSecret: config.keyVaultSecret ?? config.adminToken,
    previousEncryptionSecret: config.keyVaultPreviousSecret ?? null,
  });
  if (config.keyVaultUsingAdminTokenFallback) {
    console.warn('SECURITY WARNING: KEY_VAULT_SECRET is not set; falling back to ADMIN_TOKEN for API key vault encryption.');
  }
  if (store.migrationSummary?.legacyKeysHardened > 0) {
    console.info(`Hardened ${store.migrationSummary.legacyKeysHardened} legacy restricted user key(s) under admin governance.`);
  }
  if (store.migrationSummary?.vaultKeysReencrypted > 0) {
    console.info(`Re-encrypted ${store.migrationSummary.vaultKeysReencrypted} API key secret(s) onto KEY_VAULT_SECRET.`);
  }
  const server = createGateway({ config, store });
  server.on('error', (error) => {
    console.error('Gateway listener failed', error.code);
    store.close();
    process.exitCode = 1;
  });
  server.listen(config.port, config.host, () => console.info(`Gateway listening on ${config.host}:${config.port}`));

  let backupStartupTimer = null;
  let backupIntervalTimer = null;
  if (config.backupDir && config.backupIntervalHours > 0) {
    const intervalMs = config.backupIntervalHours * 3_600_000;
    const runScheduledBackup = () => {
      try {
        const result = store.createBackup(config.backupDir, {
          label: 'auto',
          retentionCount: config.backupRetentionCount ?? 14,
        });
        console.info(`Scheduled SQLite backup created: ${result.filename} (${result.sizeBytes} bytes)`);
      } catch (error) {
        console.error('Scheduled SQLite backup failed:', error.message);
      }
    };
    const existing = store.listBackups(config.backupDir);
    const newestMs = existing[0] ? Date.parse(existing[0].createdAt) : 0;
    if (!newestMs || Date.now() - newestMs >= intervalMs) {
      backupStartupTimer = setTimeout(runScheduledBackup, 30_000);
      backupStartupTimer.unref?.();
    }
    backupIntervalTimer = setInterval(runScheduledBackup, intervalMs);
    backupIntervalTimer.unref?.();
  }

  function shutdown() {
    if (backupStartupTimer) clearTimeout(backupStartupTimer);
    if (backupIntervalTimer) clearInterval(backupIntervalTimer);
    server.close(async () => {
      await server.waitForRequests();
      store.close();
    });
    server.closeIdleConnections?.();
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    start();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
