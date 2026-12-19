// OAuth 2.1 gate in front of SuperGateway, for Gemini Custom MCP.
// gemini-dc-mcp (lib/auth-server.mjs) から流用し、manager のサブドメイン公開（デフォルト）
// およびパスベース公開（フォールバック）の両方に対応させたもの:
//   - GDM_PUBLIC_URL で公開 base URL（例: https://<PJ>.mcp.example.com または https://mcp.example.com/<PJ>）を固定する
//   - GDM_LISTEN_HOST で待ち受けアドレスを変えられる（子コンテナでは 0.0.0.0）
//   - well-known の URL は RFC 9728 のパス挿入形式で組み立てる（空パス時は /.well-known/oauth-protected-resource/mcp）
//
// - Authorization server: authorization code + PKCE (S256), refresh tokens with
//   rotation, token revocation (RFC 7009), confidential client (client_secret_basic / client_secret_post).
// - The user approves on a password page (CSRF-protected); credentials live in credentials.json.
// - Protected resource: /mcp is proxied to SuperGateway only with a valid bearer token.
// - Tokens are stored hashed in tokens.json so a restart does not log Gemini out.
// - A token is renewed while its session is in use, so the MCP session (owned by
//   SuperGateway, idle timeout --sessionTimeout) and the token clock are separate:
//   a conversation never dies because an access token ran out mid-flight.
// - SSE streams are kept alive with comment lines (at event boundaries only), so
//   Cloudflare (100s idle) and the client see traffic while a tool runs.
//
// Zero dependencies. env:
//   GDM_DATA_DIR, GDM_AUTH_PORT, GDM_GATEWAY_PORT, GDM_PUBLIC_URL, GDM_LISTEN_HOST,
//   GDM_ACCESS_TOKEN_TTL, GDM_REFRESH_TOKEN_TTL, GDM_ALLOWED_REDIRECT_URIS,
//   GDM_REQUIRE_PKCE, GDM_SSE_KEEPALIVE_MS, GDM_DISPLAY_NAME
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync, chownSync, existsSync, readFileSync,
  renameSync, statSync, unlinkSync, watch, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const parsePort = (value, fallback) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
};

const DATA_DIR = process.env.GDM_DATA_DIR;
const AUTH_PORT = parsePort(process.env.GDM_AUTH_PORT, 8790);
const GATEWAY_PORT = parsePort(process.env.GDM_GATEWAY_PORT, 8791);
const LISTEN_HOST = process.env.GDM_LISTEN_HOST || '127.0.0.1';
const ACCESS_TTL = Math.round(positive(process.env.GDM_ACCESS_TOKEN_TTL, 3600));
const REFRESH_TTL = Math.round(positive(process.env.GDM_REFRESH_TOKEN_TTL, 2592000));
const ALLOWED_REDIRECTS = (process.env.GDM_ALLOWED_REDIRECT_URIS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const REQUIRE_PKCE = process.env.GDM_REQUIRE_PKCE === 'true' || process.env.GDM_REQUIRE_PKCE === '1';
// A token that is used past half its life is extended again, and one that ran
// out less than ACCESS_GRACE seconds ago is still taken (a request in flight may
// land late). Both keep a live session from being logged out by the clock.
const ACCESS_GRACE = Math.min(300, ACCESS_TTL);
// Cloudflare drops a stream that stays silent for 100s; a client may give up
// sooner. One comment line per interval, only while the stream is idle.
const SSE_KEEPALIVE_MS = Math.min(60_000, Math.max(1_000,
  Math.round(positive(process.env.GDM_SSE_KEEPALIVE_MS, 10_000))));
const CODE_TTL = 300;
const MAX_CODES = 1000;
const MAX_TOKENS = 1000;
const CSRF_TTL = 900;
const MAX_CSRF_TOKENS = 500;
const HEALTH_TIMEOUT_MS = 1500;
const MCP_PATH = '/mcp';
const CSRF_COOKIE = 'gdm_csrf';
const CSRF_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
// What Gemini shows for this connector: the RFC 9728 resource_name and the title
// of the approval page. The launcher passes the project directory name in;
// `Desktop Commander` is only the fallback when the gate runs on its own.
const DISPLAY_NAME = String(process.env.GDM_DISPLAY_NAME || '')
  .replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) || 'Desktop Commander';

if (!DATA_DIR) {
  console.error('GDM_DATA_DIR is required');
  process.exit(2);
}

const CREDENTIALS_FILE = join(DATA_DIR, 'credentials.json');
const TOKENS_FILE = join(DATA_DIR, 'tokens.json');

const log = (...a) => console.log(new Date().toISOString(), ...a);

class HttpError extends Error {
  constructor(status, message, code = 'invalid_request') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---- credentials (re-read when credentials.json changes or is atomically replaced) ----
let creds;
let lastCredsRaw = null;
function loadCredentials() {
  const raw = readFileSync(CREDENTIALS_FILE, 'utf8');
  if (raw === lastCredsRaw) return false;
  const c = JSON.parse(raw);
  if (
    !c || typeof c !== 'object'
    || typeof c.clientId !== 'string' || !c.clientId
    || typeof c.clientSecret !== 'string' || !c.clientSecret
    || typeof c.password !== 'string' || !c.password
  ) {
    throw new Error('credentials.json is incomplete');
  }
  creds = { clientId: c.clientId, clientSecret: c.clientSecret, password: c.password };
  lastCredsRaw = raw;
  return true;
}
loadCredentials();

let reloadTimer = null;
let dirWatcher = null;
try {
  // Watch DATA_DIR rather than CREDENTIALS_FILE directly so atomic renameSync
  // updates (which replace the inode) continue triggering reloads on Linux.
  dirWatcher = watch(DATA_DIR, (_event, filename) => {
    if (filename) {
      const name = String(filename);
      if (name.endsWith('.log') || name !== 'credentials.json') return;
    }
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      try { if (loadCredentials()) log('credentials reloaded'); }
      catch (e) { log('credentials reload failed:', e.message); }
    }, 100);
    reloadTimer.unref();
  });
  dirWatcher.on('error', (e) => log('credentials watch error:', e.message));
} catch { /* watch is best effort */ }

// ---- public URL -------------------------------------------------------------
// The public base URL (path included, e.g. https://mcp.example.com/my-project) is
// fixed by the manager through GDM_PUBLIC_URL. Without it, fall back to deriving
// the origin from each request's Host header (the original gemini-dc-mcp behavior).
const PUBLIC_URL_CONFIG = String(process.env.GDM_PUBLIC_URL || '').replace(/\/+$/, '');
if (PUBLIC_URL_CONFIG) {
  try {
    const parsed = new URL(PUBLIC_URL_CONFIG);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('must use http or https');
    }
  } catch (e) {
    console.error(`Invalid GDM_PUBLIC_URL (${PUBLIC_URL_CONFIG}): ${e.message}`);
    process.exit(2);
  }
}

function publicUrlFor(req) {
  if (PUBLIC_URL_CONFIG) return PUBLIC_URL_CONFIG;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${AUTH_PORT}`).split(',')[0].trim();
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const https = proto === 'https' || String(req.headers['cf-visitor'] || '').includes('https');
  return `${https ? 'https' : 'http'}://${host}`;
}

// The public base URL embedded in metadata (issuer / resource prefix).
function publicBase(url) {
  return PUBLIC_URL_CONFIG || url.origin;
}

// RFC 9728: the well-known string is inserted between the host and the path, so
// for https://host/<PJ>/mcp the metadata URL is
// https://host/.well-known/oauth-protected-resource/<PJ>/mcp.
function resourceMetadataUrl(PUBLIC_URL) {
  const u = new URL(PUBLIC_URL);
  const basePath = u.pathname.replace(/\/+$/, '');
  return `${u.origin}/.well-known/oauth-protected-resource${basePath}${MCP_PATH}`;
}

// ---- token store ------------------------------------------------------------
const sha256 = (s) => createHash('sha256').update(s).digest();
const hashHex = (s) => sha256(s).toString('hex');
const safeEqual = (a, b) => timingSafeEqual(sha256(String(a)), sha256(String(b)));
const now = () => Math.floor(Date.now() / 1000);
const newToken = () => randomBytes(32).toString('base64url');
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function sanitizeTokenMap(raw, cutoff) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (
      isPlainObject(v)
      && typeof v.clientId === 'string' && v.clientId
      && typeof v.scope === 'string'
      && typeof v.exp === 'number' && Number.isFinite(v.exp)
      && v.exp > cutoff
    ) {
      out[k] = { clientId: v.clientId, scope: v.scope, exp: v.exp };
    }
  }
  return out;
}

function capTokenMap(map, limit) {
  const keys = Object.keys(map);
  if (keys.length <= limit) return;
  keys.sort((a, b) => map[a].exp - map[b].exp);
  for (let i = 0; i < keys.length - limit; i += 1) delete map[keys[i]];
}

let store = { access: {}, refresh: {} };
if (existsSync(TOKENS_FILE)) {
  try {
    const parsed = JSON.parse(readFileSync(TOKENS_FILE, 'utf8'));
    const t = now();
    store = {
      access: sanitizeTokenMap(parsed?.access, t - ACCESS_GRACE),
      refresh: sanitizeTokenMap(parsed?.refresh, t),
    };
  } catch (e) {
    log('tokens.json unreadable, starting empty:', e.message);
  }
}

function saveStore() {
  const t = now();
  // Keep access tokens inside their grace window; prune refresh tokens strictly at expiry.
  for (const [k, v] of Object.entries(store.access)) if (v.exp <= t - ACCESS_GRACE) delete store.access[k];
  for (const [k, v] of Object.entries(store.refresh)) if (v.exp <= t) delete store.refresh[k];
  capTokenMap(store.access, MAX_TOKENS);
  capTokenMap(store.refresh, MAX_TOKENS);

  const tmp = `${TOKENS_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(store) + '\n', { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* best effort on non-POSIX mounts */ }
    // When running as root, match host-side owner BEFORE atomic rename.
    // Under non-root execution (default), skip chown to avoid unnecessary EPERM.
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      try { const st = statSync(DATA_DIR); chownSync(tmp, st.uid, st.gid); } catch { /* best effort */ }
    }
    renameSync(tmp, TOKENS_FILE);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    log('tokens.json write failed (issued tokens stay valid until a restart):', e.message);
  }
}

let saveTimer = null;
// A renewal happens on the request path, so write it out a few seconds later, once.
function saveStoreSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveStore(); }, 5000);
  saveTimer.unref();
}

const codes = new Map(); // code -> { clientId, redirectUri, challenge, scope, exp }

function storeAuthCode(code, entry) {
  const t = now();
  for (const [k, v] of codes) if (v.exp <= t) codes.delete(k);
  while (codes.size >= MAX_CODES) {
    const oldest = codes.keys().next().value;
    if (oldest === undefined) break;
    codes.delete(oldest);
  }
  codes.set(code, entry);
}

function issueTokens(clientId, scope) {
  const access = newToken();
  const refresh = newToken();
  const t = now();
  store.access[hashHex(access)] = { clientId, scope, exp: t + ACCESS_TTL };
  store.refresh[hashHex(refresh)] = { clientId, scope, exp: t + REFRESH_TTL };
  saveStore();
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL,
    refresh_token: refresh,
    scope,
  };
}

function tokenEntry(token) {
  return store.access[hashHex(String(token || ''))] || null;
}

// null when the entry may be used, else the reason. Only for the log: never a
// token value, never a hash of one.
function tokenProblem(entry) {
  const t = now();
  if (!entry) return 'unknown token';
  if (!safeEqual(entry.clientId, creds.clientId)) return 'token for another client';
  if (entry.exp <= t - ACCESS_GRACE) return `expired ${t - entry.exp}s ago`;
  return null;
}

// Sliding renewal: a token nobody uses expires after ACCESS_TTL, one that is in
// use never does. This is what keeps a long conversation on one session.
function renewAccess(entry) {
  const t = now();
  if (entry.exp - t > ACCESS_TTL / 2) return;
  entry.exp = t + ACCESS_TTL;
  saveStoreSoon();
}

// ---- brute-force rate limiters ----------------------------------------------
function createRateLimiter({ windowMs, maxPerIp, maxGlobal, maxKeys = 1000 }) {
  const hits = new Map(); // key -> [timestamps]

  function recent(key, t) {
    const list = hits.get(key);
    if (!list) return [];
    const kept = list.filter((x) => t - x < windowMs);
    if (kept.length === 0) hits.delete(key);
    else if (kept.length !== list.length) hits.set(key, kept);
    return kept;
  }

  return {
    isLimited(ip) {
      const t = Date.now();
      return recent(ip, t).length >= maxPerIp || recent('*', t).length >= maxGlobal;
    },
    record(ip) {
      const t = Date.now();
      for (const key of [ip, '*']) {
        const kept = recent(key, t);
        if (!hits.has(key) && key !== '*' && hits.size >= maxKeys) {
          for (const candidate of hits.keys()) {
            if (candidate !== '*') { hits.delete(candidate); break; }
          }
        }
        kept.push(t);
        hits.set(key, kept);
      }
    },
    prune() {
      const t = Date.now();
      for (const key of [...hits.keys()]) recent(key, t);
    },
  };
}

const authLimiter = createRateLimiter({ windowMs: 15 * 60_000, maxPerIp: 5, maxGlobal: 20 });
const tokenLimiter = createRateLimiter({ windowMs: 15 * 60_000, maxPerIp: 20, maxGlobal: 100 });

// ---- helpers ----------------------------------------------------------------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function normalizeIp(raw) {
  const ip = String(raw || '').trim();
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

// Trust contract with manager/src/proxy.mjs: proxy overwrites x-real-ip and
// x-forwarded-for deterministically. Read x-real-ip first, then x-forwarded-for,
// then socket.remoteAddress (normalizing IPv4-mapped IPv6).
function clientIp(req) {
  const xRealIp = req.headers['x-real-ip'];
  if (typeof xRealIp === 'string' && xRealIp.trim()) return normalizeIp(xRealIp);
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return normalizeIp(xff.split(',')[0]);
  return normalizeIp(req.socket?.remoteAddress || 'unknown');
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (typeof raw !== 'string' || !raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && !(k in out)) out[k] = v;
  }
  return out;
}

const csrfTokens = new Map(); // token -> { exp, clientId, redirectUri, state }

function pruneCsrfTokens(t = now()) {
  for (const [k, v] of csrfTokens) if (v.exp <= t) csrfTokens.delete(k);
}

function issueCsrfToken(p) {
  const t = now();
  pruneCsrfTokens(t);
  while (csrfTokens.size >= MAX_CSRF_TOKENS) {
    const oldest = csrfTokens.keys().next().value;
    if (oldest === undefined) break;
    csrfTokens.delete(oldest);
  }
  const token = randomBytes(24).toString('base64url');
  csrfTokens.set(token, {
    exp: t + CSRF_TTL,
    clientId: p.get('client_id') || '',
    redirectUri: p.get('redirect_uri') || '',
    state: p.get('state') || '',
  });
  return token;
}

function csrfCookiePath(publicUrl) {
  const basePath = new URL(publicUrl).pathname.replace(/\/+$/, '');
  return `${basePath}/authorize`;
}

function buildCsrfCookie(token, publicUrl, maxAge = CSRF_TTL) {
  const parts = [
    `${CSRF_COOKIE}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    `Path=${csrfCookiePath(publicUrl)}`,
    `Max-Age=${maxAge}`,
  ];
  if (publicUrl.startsWith('https://')) parts.push('Secure');
  return parts.join('; ');
}

function send(res, status, body, headers = {}) {
  const isJson = body !== null && typeof body === 'object';
  const payload = body === '' ? '' : (isJson ? JSON.stringify(body) : String(body));
  res.writeHead(status, {
    ...(body === '' ? {} : { 'Content-Type': isJson ? 'application/json' : 'text/plain; charset=utf-8' }),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(payload);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        req.pause();
        reject(new HttpError(413, 'Request body too large', 'payload_too_large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('aborted', () => {
      if (done) return;
      done = true;
      reject(new HttpError(400, 'Request aborted', 'invalid_request'));
    });
    req.on('error', (e) => {
      if (done) return;
      done = true;
      reject(e);
    });
  });
}

async function readParams(req) {
  const raw = await readBody(req);
  const type = String(req.headers['content-type'] || '').toLowerCase();
  if (type.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw || '{}');
      if (!isPlainObject(parsed)) return new URLSearchParams();
      const entries = Object.entries(parsed)
        .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object')
        .map(([k, v]) => [k, String(v)]);
      return new URLSearchParams(entries);
    } catch {
      return new URLSearchParams();
    }
  }
  return new URLSearchParams(raw);
}

function redirectUriProblem(uri) {
  let u;
  try { u = new URL(uri); } catch { return 'redirect_uri is not a valid URL'; }
  if (u.hash) return 'redirect_uri must not contain a fragment';
  if (u.username || u.password) return 'redirect_uri must not contain userinfo';
  if (ALLOWED_REDIRECTS.length) {
    return ALLOWED_REDIRECTS.includes(uri) ? null : 'redirect_uri is not in allowedRedirectUris';
  }
  const host = u.hostname.toLowerCase();
  const loopback = host === 'localhost'
    || (host.endsWith('.localhost') && !host.includes('..'))
    || host === '127.0.0.1'
    || host === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return 'redirect_uri must use https';
  return null;
}

function redirectWith(res, redirectUri, params, extraHeaders = {}) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, v);
  res.writeHead(302, {
    Location: u.toString(),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end();
}

// ---- metadata ---------------------------------------------------------------
const authServerMetadata = (PUBLIC_URL) => ({
  issuer: PUBLIC_URL,
  authorization_endpoint: `${PUBLIC_URL}/authorize`,
  token_endpoint: `${PUBLIC_URL}/token`,
  revocation_endpoint: `${PUBLIC_URL}/revoke`,
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
  revocation_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
  scopes_supported: ['mcp'],
  authorization_response_iss_parameter_supported: true,
});

const protectedResourceMetadata = (PUBLIC_URL) => ({
  resource: `${PUBLIC_URL}${MCP_PATH}`,
  authorization_servers: [PUBLIC_URL],
  bearer_methods_supported: ['header'],
  scopes_supported: ['mcp'],
  resource_name: DISPLAY_NAME,
});

// ---- /authorize -------------------------------------------------------------
// Per RFC 6749 §4.1.2.1, client_id and redirect_uri MUST be validated before
// returning any redirect error so we never act as an open redirect.
function authorizeRequestProblem(p) {
  if (!p.get('client_id') || !safeEqual(p.get('client_id'), creds.clientId)) {
    return { error: 'invalid_client', fatal: 'Unknown client_id.' };
  }
  const ru = p.get('redirect_uri');
  if (!ru) return { error: 'invalid_request', fatal: 'redirect_uri is required.' };
  const ruProblem = redirectUriProblem(ru);
  if (ruProblem) return { error: 'invalid_request', fatal: ruProblem };

  if (p.get('response_type') !== 'code') {
    return { error: 'unsupported_response_type', redirect: true };
  }

  const hasChallenge = p.has('code_challenge');
  const challenge = p.get('code_challenge') || '';
  const method = p.get('code_challenge_method') || '';
  if (REQUIRE_PKCE && !challenge) {
    return { error: 'invalid_request', redirect: true, description: 'code_challenge is required' };
  }
  if (method && !hasChallenge) {
    return { error: 'invalid_request', redirect: true, description: 'code_challenge is required when code_challenge_method is set' };
  }
  if (hasChallenge) {
    if (!PKCE_CHALLENGE_RE.test(challenge)) {
      return { error: 'invalid_request', redirect: true, description: 'invalid code_challenge format' };
    }
    if ((method || 'plain') !== 'S256') {
      return { error: 'invalid_request', redirect: true, description: 'only S256 is supported' };
    }
  }
  return null;
}

const AUTH_FIELDS = ['response_type', 'client_id', 'redirect_uri', 'state', 'scope', 'code_challenge', 'code_challenge_method', 'resource'];

function renderAuthorizePage(res, p, { publicUrl, csrfToken, message = '', status = 200 }) {
  const hidden = AUTH_FIELDS
    .map((k) => (p.get(k) != null ? `<input type="hidden" name="${k}" value="${esc(p.get(k))}">` : ''))
    .join('');
  const redirectHost = (() => { try { return new URL(p.get('redirect_uri')).host; } catch { return '?'; } })();
  // Omit CSP `form-action`: Chromium enforces `form-action` across the entire
  // redirect chain after a form POST (e.g. oauth-redirect.googleusercontent.com
  // -> gemini.google.com), which breaks multi-hop OAuth 2.0 client callbacks.
  // `base-uri 'none'` + zero JS protects the relative form action.
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    'Referrer-Policy': 'same-origin',
    'Set-Cookie': buildCsrfCookie(csrfToken, publicUrl),
  });
  // The form action is relative so it keeps working under the manager's path
  // prefix (/<PJ>/authorize) as well as on a bare origin (/authorize).
  res.end(`<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(DISPLAY_NAME)} へのアクセス許可</title>
<style>
body{font-family:system-ui,sans-serif;background:#f6f5f2;color:#222;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
form{background:#fff;border:1px solid #ddd;padding:28px;width:min(360px,90vw)}
h1{font-size:18px;margin:0 0 12px}p{font-size:14px;line-height:1.6;margin:0 0 12px}
code{background:#f0efe9;padding:1px 4px}
input[type=password]{width:100%;box-sizing:border-box;padding:10px;font-size:15px;border:1px solid #bbb;margin:4px 0 14px}
button{width:100%;padding:10px;font-size:15px;background:#222;color:#fff;border:0;cursor:pointer}
.err{color:#b00020}
</style></head><body>
<form method="post" action="authorize">
<h1>${esc(DISPLAY_NAME)} へのアクセス許可</h1>
<p><code>${esc(redirectHost)}</code> がこのコンテナのファイルとコマンドを操作できるようになります。</p>
${message ? `<p class="err">${esc(message)}</p>` : ''}
<label for="pw">パスワード（<code>setting.json</code> の <code>password</code>）</label>
<input id="pw" type="password" name="password" autocomplete="current-password" autofocus required>
<input type="hidden" name="csrf_token" value="${esc(csrfToken)}">
${hidden}
<button type="submit">許可する</button>
</form></body></html>`);
}

function csrfFailureReason(req, p, publicUrl, existingCsrf) {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return 'cross_site';

  const expectedOrigin = new URL(publicUrl).origin;
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader !== '' && originHeader !== expectedOrigin && originHeader !== 'null') {
    return 'origin_mismatch';
  }

  const formCsrf = p.get('csrf_token') || '';
  if (!CSRF_TOKEN_RE.test(formCsrf)) return 'missing_or_expired_token';
  const entry = csrfTokens.get(formCsrf);
  if (!entry || entry.exp <= now()) {
    csrfTokens.delete(formCsrf);
    return 'missing_or_expired_token';
  }
  if (
    entry.clientId !== (p.get('client_id') || '')
    || entry.redirectUri !== (p.get('redirect_uri') || '')
    || entry.state !== (p.get('state') || '')
  ) {
    return 'binding_mismatch';
  }
  // If the browser sent our CSRF cookie, require it to match the submitted form
  // token; if no cookie was sent (e.g. cookie-blocked WebView), allow when the
  // server-side bound token + Origin/Sec-Fetch-Site checks passed.
  if (existingCsrf && !safeEqual(existingCsrf, formCsrf)) return 'cookie_mismatch';
  return null;
}

async function handleAuthorize(req, res, url) {
  const PUBLIC_URL = publicBase(url);
  const p = req.method === 'POST' ? await readParams(req) : url.searchParams;
  const problem = authorizeRequestProblem(p);
  if (problem?.fatal) return send(res, 400, `Authorization request rejected: ${problem.fatal}`);
  if (problem?.redirect) {
    return redirectWith(res, p.get('redirect_uri'), {
      error: problem.error, error_description: problem.description, state: p.get('state'), iss: PUBLIC_URL,
    });
  }

  if (req.method !== 'POST') {
    const csrfToken = issueCsrfToken(p);
    return renderAuthorizePage(res, p, { publicUrl: PUBLIC_URL, csrfToken });
  }

  const cookies = parseCookies(req);
  const existingCsrf = CSRF_TOKEN_RE.test(cookies[CSRF_COOKIE] || '') ? cookies[CSRF_COOKIE] : '';
  const formCsrf = p.get('csrf_token') || '';

  // CSRF validation: verify Sec-Fetch-Site, Origin, server-side bound token,
  // and (when present) matching cookie BEFORE password/rate-limit checks.
  const csrfProblem = csrfFailureReason(req, p, PUBLIC_URL, existingCsrf);
  if (csrfProblem) {
    const freshCsrf = issueCsrfToken(p);
    log(`authorize: rejected invalid CSRF token (${csrfProblem}) from ${clientIp(req)}`);
    return renderAuthorizePage(res, p, {
      publicUrl: PUBLIC_URL,
      csrfToken: freshCsrf,
      message: 'セッションが無効または期限切れです。もう一度お試しください。',
      status: 403,
    });
  }

  const ip = clientIp(req);
  if (authLimiter.isLimited(ip)) {
    return renderAuthorizePage(res, p, {
      publicUrl: PUBLIC_URL,
      csrfToken: formCsrf,
      message: '試行回数が多すぎます。しばらく待ってから再試行してください。',
      status: 429,
    });
  }
  if (!safeEqual(p.get('password') || '', creds.password)) {
    authLimiter.record(ip);
    log(`authorize: wrong password from ${ip}`);
    return renderAuthorizePage(res, p, {
      publicUrl: PUBLIC_URL,
      csrfToken: formCsrf,
      message: 'パスワードが違います。',
      status: 401,
    });
  }

  csrfTokens.delete(formCsrf);
  const code = newToken();
  storeAuthCode(code, {
    clientId: creds.clientId,
    redirectUri: p.get('redirect_uri'),
    challenge: p.get('code_challenge') || null,
    scope: p.get('scope') || 'mcp',
    exp: now() + CODE_TTL,
  });
  log(`authorize: approved for ${new URL(p.get('redirect_uri')).host} from ${ip}`);
  return redirectWith(
    res,
    p.get('redirect_uri'),
    { code, state: p.get('state'), iss: PUBLIC_URL },
    { 'Set-Cookie': buildCsrfCookie('', PUBLIC_URL, 0) },
  );
}

// ---- client auth (/token & /revoke) -----------------------------------------
function clientFromRequest(req, p) {
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('basic ')) {
    const encoded = auth.slice(6).trim();
    if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    if (i < 0) return null;
    try {
      return {
        id: decodeURIComponent(decoded.slice(0, i).replace(/\+/g, ' ')),
        secret: decodeURIComponent(decoded.slice(i + 1).replace(/\+/g, ' ')),
      };
    } catch {
      return null;
    }
  }
  if (p.get('client_id')) return { id: p.get('client_id'), secret: p.get('client_secret') || '' };
  return null;
}

function authenticateClient(req, res, p, endpointName) {
  const ip = clientIp(req);
  if (tokenLimiter.isLimited(ip)) {
    send(res, 429, { error: 'temporarily_unavailable', error_description: 'too many failed attempts' }, { 'Retry-After': '60' });
    return false;
  }
  const client = clientFromRequest(req, p);
  if (!client || !safeEqual(client.id, creds.clientId) || !safeEqual(client.secret, creds.clientSecret)) {
    tokenLimiter.record(ip);
    log(`${endpointName}: invalid client credentials from ${ip}`);
    send(res, 401, { error: 'invalid_client' }, { 'WWW-Authenticate': `Basic realm="${endpointName}"` });
    return false;
  }
  return true;
}

// ---- /token -----------------------------------------------------------------
async function handleToken(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'invalid_request' }, { Allow: 'POST' });
  const p = await readParams(req);
  if (!authenticateClient(req, res, p, 'token')) return;

  const grant = p.get('grant_type');
  if (grant === 'authorization_code') {
    const code = p.get('code') || '';
    const entry = codes.get(code);
    codes.delete(code); // single use, even on failure
    if (!entry || entry.exp <= now() || !safeEqual(entry.clientId, creds.clientId)) {
      log('token: authorization_code rejected (code expired or unknown)');
      return send(res, 400, { error: 'invalid_grant', error_description: 'code expired or unknown' });
    }
    // RFC 6749 §4.1.3: redirect_uri is always required in /authorize, so it MUST
    // be present and identical in the token request.
    if (p.get('redirect_uri') !== entry.redirectUri) {
      log('token: authorization_code rejected (redirect_uri mismatch)');
      return send(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
    }
    if (entry.challenge) {
      const verifier = p.get('code_verifier') || '';
      const computed = createHash('sha256').update(verifier).digest('base64url');
      if (!verifier || !safeEqual(computed, entry.challenge)) {
        log('token: authorization_code rejected (PKCE verification failed)');
        return send(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
      }
    }
    log('token: issued (authorization_code)');
    return send(res, 200, issueTokens(entry.clientId, entry.scope));
  }

  if (grant === 'refresh_token') {
    const key = hashHex(p.get('refresh_token') || '');
    const entry = store.refresh[key];
    if (!entry || entry.exp <= now() || !safeEqual(entry.clientId, creds.clientId)) {
      log('token: refresh_token rejected (unknown, expired or another client)');
      return send(res, 400, { error: 'invalid_grant', error_description: 'refresh token expired or unknown' });
    }
    delete store.refresh[key]; // rotation
    log('token: issued (refresh_token)');
    return send(res, 200, issueTokens(entry.clientId, entry.scope));
  }

  log(`token: rejected (unsupported_grant_type: ${String(grant || '').slice(0, 40)})`);
  return send(res, 400, { error: 'unsupported_grant_type' });
}

// ---- /revoke (RFC 7009) -----------------------------------------------------
async function handleRevoke(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'invalid_request' }, { Allow: 'POST' });
  const p = await readParams(req);
  if (!authenticateClient(req, res, p, 'revoke')) return;

  const token = p.get('token') || '';
  if (token) {
    const key = hashHex(token);
    const hint = p.get('token_type_hint');
    const order = hint === 'access_token' ? ['access', 'refresh'] : ['refresh', 'access'];
    let revoked = false;
    for (const kind of order) {
      const entry = store[kind][key];
      if (entry && safeEqual(entry.clientId, creds.clientId)) {
        delete store[kind][key];
        revoked = true;
      }
    }
    if (revoked) {
      saveStore();
      log('revoke: token revoked');
    }
  }
  return send(res, 200, '');
}

// ---- /healthz ---------------------------------------------------------------
function handleHealthz(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
  }
  let settled = false;
  const finish = (ok) => {
    if (settled) return;
    settled = true;
    if (res.headersSent || res.destroyed) return;
    if (req.method === 'HEAD') {
      res.writeHead(ok ? 200 : 503, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return;
    }
    send(res, ok ? 200 : 503, ok ? 'ok' : 'supergateway unavailable');
  };

  const probe = http.request({
    host: '127.0.0.1',
    port: GATEWAY_PORT,
    method: 'GET',
    path: '/healthz',
    agent: gatewayAgent,
    timeout: HEALTH_TIMEOUT_MS,
  }, (up) => {
    up.resume();
    finish((up.statusCode || 500) >= 200 && (up.statusCode || 500) < 300);
  });
  probe.on('timeout', () => { probe.destroy(); finish(false); });
  probe.on('error', () => finish(false));
  probe.end();
}

// ---- /mcp proxy -------------------------------------------------------------
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'authorization',
]);

const gatewayAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 64,
  maxFreeSockets: 16,
});

function filterHeaders(rawHeaders) {
  const dynamicHop = new Set();
  const conn = rawHeaders.connection;
  if (typeof conn === 'string') {
    for (const token of conn.split(',')) {
      const t = token.trim().toLowerCase();
      if (t) dynamicHop.add(t);
    }
  }
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lk = k.toLowerCase();
    if (!HOP_BY_HOP.has(lk) && !dynamicHop.has(lk)) out[k] = v;
  }
  return out;
}

// Cloudflare cuts a response that stays silent for 100s, and a client may give
// up sooner (long tool calls are the ones that stream nothing). An SSE comment
// line is ignored by every parser, so it costs a few bytes and keeps the
// connection alive. Only written at SSE event boundaries (\n\n / \r\n\r\n) and
// when not under backpressure, so split events are never corrupted.
function keepAlive(res) {
  let lastWrite = Date.now();
  let atBoundary = true;
  let tail = '';
  const tick = Math.max(500, Math.floor(SSE_KEEPALIVE_MS / 2));
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed || res.writableNeedDrain) return;
    if (!atBoundary || Date.now() - lastWrite < tick) return;
    try { res.write(': keepalive\n\n'); } catch { return; } // the client is gone
    lastWrite = Date.now();
  }, tick);
  timer.unref();
  return {
    timer,
    sawData(chunk) {
      lastWrite = Date.now();
      const s = typeof chunk === 'string' ? chunk : chunk.toString('latin1');
      tail = (tail + s).slice(-4);
      atBoundary = tail.endsWith('\n\n') || tail.endsWith('\r\n\r\n');
    },
  };
}

function proxyResponse(up, res, req) {
  const headers = filterHeaders(up.headers);
  const status = up.statusCode || 502;
  const type = String(headers['content-type'] || '');
  const sse = type.toLowerCase().startsWith('text/event-stream');
  const encoded = !!headers['content-encoding'] && headers['content-encoding'] !== 'identity';

  // no-transform: no proxy may recompress or otherwise rewrite a stream.
  headers['cache-control'] = sse ? 'no-cache, no-transform' : 'no-store, no-transform';
  headers['x-content-type-options'] = 'nosniff';
  if (sse) headers['x-accel-buffering'] = 'no';

  // A body written into by us cannot carry the upstream length or encoding.
  let ka = null;
  if (sse && !encoded) {
    delete headers['content-length'];
    ka = keepAlive(res);
  }
  const stop = () => { if (ka) clearInterval(ka.timer); };
  up.on('end', stop);
  res.on('close', stop);

  res.writeHead(status, headers);
  res.flushHeaders();
  up.pipe(res);
  if (ka) up.on('data', ka.sawData); // attach after pipe so flowing mode does not start early
  up.on('error', (e) => {
    stop();
    log('mcp: SuperGateway stream failed:', e.message);
    res.destroy();
  });

  if (status === 404) log(`mcp: ${req.method} 404 from SuperGateway: the MCP session is gone (client must initialize again)`);
  if (status === 401 || status === 403) log(`mcp: ${req.method} ${status} from SuperGateway: is an inbound auth option set?`);
}

function handleMcp(req, res, url) {
  const PUBLIC_URL = publicBase(url);
  const started = Date.now();
  const session = req.headers['mcp-session-id'] ? 'session' : 'no session';
  const auth = String(req.headers.authorization || '');
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const entry = tokenEntry(token);
  const problem = tokenProblem(entry);
  if (problem) {
    log(`mcp: 401 ${req.method} ${url.pathname} (${problem}, ${session})`);
    const params = [
      'realm="mcp"',
      `resource_metadata="${resourceMetadataUrl(PUBLIC_URL)}"`,
      'scope="mcp"',
    ];
    if (token) params.unshift('error="invalid_token"');
    return send(res, 401, { error: token ? 'invalid_token' : 'unauthorized' }, {
      'WWW-Authenticate': `Bearer ${params.join(', ')}`,
      'Cache-Control': 'no-store, no-transform',
    });
  }
  renewAccess(entry);
  res.on('close', () => log(`mcp: ${req.method} ${res.statusCode} ${Date.now() - started}ms (${session})`));

  const headers = filterHeaders(req.headers);
  headers.host = `127.0.0.1:${GATEWAY_PORT}`;
  // An SSE body has to reach the client as it is written: no compression.
  headers['accept-encoding'] = 'identity';

  const upstream = http.request({
    host: '127.0.0.1',
    port: GATEWAY_PORT,
    method: req.method,
    path: url.pathname + url.search,
    headers,
    agent: gatewayAgent,
  }, (up) => proxyResponse(up, res, req));
  upstream.setTimeout(0);
  upstream.on('error', (e) => {
    log('proxy error:', e.message);
    if (!res.headersSent) send(res, 502, { error: 'bad_gateway', error_description: 'SuperGateway is not reachable' });
    else res.destroy();
  });
  req.on('error', () => { if (!upstream.destroyed) upstream.destroy(); });
  // Only tear down upstream on premature client disconnect, preserving keep-alive on normal completion.
  res.on('close', () => { if (!res.writableFinished && !upstream.destroyed) upstream.destroy(); });
  req.pipe(upstream);
}

// ---- well-known helper ------------------------------------------------------
function sendMetadata(req, res, data) {
  if (req.method === 'OPTIONS') {
    return send(res, 204, '', {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '86400',
    });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD, OPTIONS' });
  }
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=300, no-transform',
  };
  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    });
    res.end();
    return;
  }
  return send(res, 200, data, headers);
}

// ---- router -----------------------------------------------------------------
async function handleRequest(req, res) {
  res.setTimeout(0);
  const rawUrl = req.url;
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\0')) {
    return send(res, 400, 'bad request');
  }
  let url;
  try { url = new URL(rawUrl, publicUrlFor(req)); } catch { return send(res, 400, 'bad request'); }
  const path = url.pathname;
  try {
    if (path === MCP_PATH || path.startsWith(`${MCP_PATH}/`)) return handleMcp(req, res, url);
    if (path === '/.well-known/oauth-protected-resource' || path === `/.well-known/oauth-protected-resource${MCP_PATH}`) {
      return sendMetadata(req, res, protectedResourceMetadata(publicBase(url)));
    }
    if (path === '/.well-known/oauth-authorization-server' || path === `/.well-known/oauth-authorization-server${MCP_PATH}`
        || path === '/.well-known/openid-configuration') {
      return sendMetadata(req, res, authServerMetadata(publicBase(url)));
    }
    if (path === '/authorize') {
      if (req.method !== 'GET' && req.method !== 'POST') {
        return send(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, POST' });
      }
      return await handleAuthorize(req, res, url);
    }
    if (path === '/token') return await handleToken(req, res);
    if (path === '/revoke') return await handleRevoke(req, res);
    if (path === '/healthz') return handleHealthz(req, res);
    if (path === '/') return send(res, 200, `${DISPLAY_NAME}: MCP endpoint is ${MCP_PATH}`);
    return send(res, 404, { error: 'not_found' });
  } catch (e) {
    if (e instanceof HttpError) {
      if (!res.headersSent) {
        return send(
          res,
          e.status,
          { error: e.code, error_description: e.message },
          e.status === 413 ? { Connection: 'close' } : {},
        );
      }
      res.destroy();
      return;
    }
    log('error:', e.stack || e.message);
    if (!res.headersSent) send(res, 500, { error: 'server_error' });
    else res.destroy();
  }
}

const servers = [];
// 127.0.0.1 is the original gemini-dc-mcp default (cloudflared in the same
// container). The manager runs this gate in a child container and reaches it
// over the Docker network, so GDM_LISTEN_HOST=0.0.0.0 is used there.
function listenOn(host, announce) {
  const srv = http.createServer(handleRequest);
  srv.requestTimeout = 0;       // a tool call may stream for minutes
  srv.keepAliveTimeout = 65_000;
  srv.headersTimeout = 66_000;
  srv.on('error', (e) => {
    if (!announce) return;      // the IPv6 loopback is optional
    log(`cannot listen on ${host}:${AUTH_PORT}: ${e.message}`);
    process.exit(1);
  });
  if (announce) {
    srv.listen(AUTH_PORT, host, () => {
      log(`auth gate listening on ${host}:${AUTH_PORT} -> SuperGateway 127.0.0.1:${GATEWAY_PORT}`);
      log(`tokens: access ${ACCESS_TTL}s (renewed while used, ${ACCESS_GRACE}s grace), refresh ${REFRESH_TTL}s; SSE keepalive ${SSE_KEEPALIVE_MS}ms; PKCE ${REQUIRE_PKCE ? 'required' : 'optional (S256)'}`);
      log(PUBLIC_URL_CONFIG
        ? `public base URL: ${PUBLIC_URL_CONFIG} (MCP endpoint ${PUBLIC_URL_CONFIG}${MCP_PATH})`
        : 'public base URL: derived from each request (set GDM_PUBLIC_URL to fix it)');
    });
  } else {
    srv.listen(AUTH_PORT, host);
  }
  servers.push(srv);
}

listenOn(LISTEN_HOST, true);
// ::1 is answered too when on the loopback, because cloudflared resolves
// `localhost` to ::1 first on some systems (the original gemini-dc-mcp behavior).
if (LISTEN_HOST === '127.0.0.1') listenOn('::1', false);

const maintenanceTimer = setInterval(() => {
  const t = now();
  for (const [k, v] of codes) if (v.exp <= t) codes.delete(k);
  pruneCsrfTokens(t);
  authLimiter.prune();
  tokenLimiter.prune();
}, 60_000);
maintenanceTimer.unref();

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(maintenanceTimer);
  if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = null; }
  if (dirWatcher) { try { dirWatcher.close(); } catch { /* ignore */ } dirWatcher = null; }
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  saveStore(); // a renewal from the last seconds survives the restart
  gatewayAgent.destroy();

  let remaining = servers.length;
  if (remaining === 0) {
    process.exit(0);
    return;
  }
  const done = () => {
    remaining -= 1;
    if (remaining <= 0) process.exit(0);
  };
  for (const s of servers) {
    s.close(done);
    s.closeIdleConnections?.();
  }
  setTimeout(() => process.exit(0), 2000).unref(); // open SSE streams would block close()
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, shutdown);
}
