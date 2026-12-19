import http from 'node:http';
import { config } from './config.mjs';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host',
]);

const WELL_KNOWN_RE = /^\/(\.well-known\/[^/]+)\/([^/]+)(\/.*)?$/;
const PROJECT_RE = /^\/([^/]+)(\/.*)?$/;
const UNSAFE_PATH_RE = /(?:^|\/|%2f)(?:\.|%2e){2}(?:\/|%2f|$)|%00|\\/i;

function normalizeIp(ip) {
  const raw = String(ip || '').trim();
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function connectionHeaders(connValue) {
  const extra = new Set();
  if (!connValue) return extra;
  for (const token of String(connValue).split(',')) {
    const name = token.trim().toLowerCase();
    if (name) extra.add(name);
  }
  return extra;
}

function resolveClientIp(req) {
  if (config.publishMode.includes('cloudflare')) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) {
      return normalizeIp(cfIp);
    }
  }
  return normalizeIp(req.socket?.remoteAddress || '');
}

function resolveProto(req) {
  if (config.publishMode.includes('cloudflare') && String(req.headers['cf-visitor'] || '').includes('https')) {
    return 'https';
  }
  const fwd = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (fwd === 'https' || fwd === 'http') return fwd;
  return 'http';
}

// パスベースのリバースプロキシ。
//   /<PJ>[/<rest>]                    → 子コンテナ <PJ> の /<rest>
//   /.well-known/<name>/<PJ>[/<rest>] → 子コンテナ <PJ> の /.well-known/<name>[/<rest>]
//                                     （RFC 8414 / RFC 9728 のパス挿入形式）
// state.workers: Map<project, containerName>（reconcile ごとに差し替えられる）
export function createProxy(state) {
  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: 256,
    maxFreeSockets: 32,
    keepAliveMsecs: 30_000,
  });

  const server = http.createServer((req, res) => {
    res.setTimeout(0);

    const rawUrl = req.url;
    if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('bad request');
      return;
    }

    const qIdx = rawUrl.indexOf('?');
    const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    if (UNSAFE_PATH_RE.test(rawPath)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('bad request');
      return;
    }

    let url;
    try {
      url = new URL(rawUrl, 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('bad request');
      return;
    }

    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end('ok');
      return;
    }

    let project = null;
    let childPath = null;

    const wkMatch = WELL_KNOWN_RE.exec(url.pathname);
    if (wkMatch && state.workers.has(wkMatch[2])) {
      project = wkMatch[2];
      childPath = `/${wkMatch[1]}${wkMatch[3] || ''}`;
    } else {
      const pjMatch = PROJECT_RE.exec(url.pathname);
      if (pjMatch && state.workers.has(pjMatch[1])) {
        project = pjMatch[1];
        childPath = pjMatch[2] || '/';
      }
    }

    if (!project) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found: no such project');
      return;
    }

    const container = state.workers.get(project);
    const reqDrop = connectionHeaders(req.headers.connection);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(k) || reqDrop.has(k)) continue;
      headers[k] = v;
    }

    const clientIp = resolveClientIp(req);
    if (clientIp) {
      headers['x-real-ip'] = clientIp;
      headers['x-forwarded-for'] = clientIp;
    } else {
      delete headers['x-real-ip'];
      delete headers['x-forwarded-for'];
    }
    headers['x-forwarded-proto'] = resolveProto(req);
    if (req.headers.host) headers['x-forwarded-host'] = req.headers.host;
    headers.host = `${container}:${config.workerPort}`;
    headers['accept-encoding'] = 'identity';

    const upstream = http.request({
      host: container,
      port: config.workerPort,
      method: req.method,
      path: childPath + url.search,
      headers,
      agent,
    }, (up) => {
      const resDrop = connectionHeaders(up.headers.connection);
      const resHeaders = {};
      for (const [k, v] of Object.entries(up.headers)) {
        if (HOP_BY_HOP.has(k) || resDrop.has(k)) continue;
        resHeaders[k] = v;
      }
      res.writeHead(up.statusCode || 502, resHeaders);
      res.flushHeaders();
      up.pipe(res);
      up.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
    });

    upstream.setTimeout(0);
    upstream.on('error', (e) => {
      console.error(new Date().toISOString(), `[proxy] ${project} upstream error: ${e.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('bad gateway');
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    req.on('error', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
    res.on('close', () => {
      if (!res.writableEnded && !upstream.destroyed) upstream.destroy();
    });
    req.pipe(upstream);
  });

  // 長時間 MCP/SSE ストリームを 5 分で切らないようにする（Node 22 の既定 requestTimeout=300s を解除）
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.on('close', () => agent.destroy());

  return server;
}
