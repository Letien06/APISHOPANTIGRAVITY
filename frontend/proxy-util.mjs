import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { readFileSync } from 'node:fs';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

export function sendBadRequest(res, message = 'Malformed request URL.') {
  res.writeHead(400, {
    ...SECURITY_HEADERS,
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_request', message } }));
}

export function parseRequestUrl(req) {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}

export function sendNotFound(res) {
  res.writeHead(404, {
    ...SECURITY_HEADERS,
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'not_found', message: 'Route not found.' } }));
}

export function serveStaticAsset(res, filePath, contentType, cacheControl = 'no-store') {
  const body = readFileSync(filePath);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': body.length,
    'cache-control': cacheControl,
  });
  res.end(body);
}

const TRUST_CF_CONNECTING_IP = String(process.env.TRUST_CF_CONNECTING_IP ?? 'true').trim().toLowerCase() !== 'false';

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function proxyToGateway(req, res, targetOrigin, pathAndSearch) {
  const target = new URL(pathAndSearch, targetOrigin);
  const transport = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const peerIsLoopback = isLoopbackAddress(String(req.socket?.remoteAddress || '').trim());

  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || value === undefined) continue;
    if (lower === 'cf-connecting-ip' && (!TRUST_CF_CONNECTING_IP || !peerIsLoopback)) continue;
    headers[lower] = value;
  }
  headers.host = target.host;
  if (!headers['x-forwarded-host'] && req.headers.host) {
    headers['x-forwarded-host'] = req.headers.host;
  }

  let upstreamResRef = null;
  const upstream = transport(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers,
    },
    (upstreamRes) => {
      upstreamResRef = upstreamRes;
      upstreamRes.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      const responseHeaders = { ...SECURITY_HEADERS };
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP.has(lower) || value === undefined) continue;
        responseHeaders[lower] = value;
      }
      // Always enforce no-store on proxied authenticated API responses.
      responseHeaders['cache-control'] = 'no-store';
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
      upstreamRes.pipe(res);
    },
  );

  upstream.on('error', () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(502, {
      ...SECURITY_HEADERS,
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
    });
    res.end(
      JSON.stringify({
        error: {
          type: 'server_error',
          code: 'upstream_unavailable',
          message: 'Could not reach gateway upstream.',
        },
      }),
    );
  });

  const abortUpstream = () => {
    if (!upstream.destroyed) upstream.destroy();
    if (upstreamResRef && !upstreamResRef.destroyed) upstreamResRef.destroy();
  };
  req.on('aborted', abortUpstream);
  res.on('close', () => {
    if (!res.writableFinished) abortUpstream();
  });
  req.pipe(upstream);
}
