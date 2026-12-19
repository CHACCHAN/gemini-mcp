import { join } from 'node:path';

const rootDir = process.env.GEMINI_MCP_ROOT || '/gemini-mcp';
const dataDir = join(rootDir, 'data');

function positiveInt(envName, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[envName];
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    console.warn(`[config] ${envName}=${JSON.stringify(raw)} は不正です（${min}..${max} の整数）。既定値 ${fallback} を使用します`);
    return fallback;
  }
  return n;
}

function optionalPositiveInt(envName, { min = 1, max = 2_147_483_647 } = {}) {
  const raw = process.env[envName];
  if (raw == null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    console.warn(`[config] ${envName}=${JSON.stringify(raw)} は不正です（${min}..${max} の非 root 整数）。無視します`);
    return null;
  }
  return n;
}

function safeToken(envName, fallback, pattern) {
  const raw = process.env[envName];
  if (raw == null || String(raw).trim() === '') return fallback;
  const val = String(raw).trim();
  if (!pattern.test(val)) {
    console.warn(`[config] ${envName}=${JSON.stringify(raw)} は不正です。既定値 ${JSON.stringify(fallback)} を使用します`);
    return fallback;
  }
  return val;
}

const VALID_PUBLISH_MODES = new Set(['none', 'cloudflare', 'tailscale']);
const rawPublishModes = String(process.env.PUBLISH_MODE || 'none')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
for (const m of rawPublishModes) {
  if (!VALID_PUBLISH_MODES.has(m)) {
    console.warn(`[config] 未知の PUBLISH_MODE=${JSON.stringify(m)} を無視します（cloudflare / tailscale / none）`);
  }
}
const publishMode = rawPublishModes.filter((m) => VALID_PUBLISH_MODES.has(m));

const VALID_ROUTING_MODES = new Set(['subdomain', 'path']);
const rawRoutingMode = String(process.env.ROUTING_MODE || 'subdomain').trim().toLowerCase();
let routingMode = 'subdomain';
if (VALID_ROUTING_MODES.has(rawRoutingMode)) {
  routingMode = rawRoutingMode;
} else {
  console.warn(`[config] 未知の ROUTING_MODE=${JSON.stringify(process.env.ROUTING_MODE)} です（subdomain / path）。既定値 "subdomain" を使用します`);
}

if (publishMode.includes('tailscale') && routingMode === 'subdomain') {
  console.warn('[config] PUBLISH_MODE に tailscale が含まれていますが ROUTING_MODE=subdomain です。Tailscale (*.ts.net) ではワイルドカード DNS が使えないため ROUTING_MODE=path の指定を推奨します');
}

function normalizePublicHostname(raw) {
  let host = String(raw || '')
    .trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  if (host.startsWith('*.')) {
    const stripped = host.replace(/^(?:\*\.)+/, '');
    console.warn(`[config] PUBLIC_HOSTNAME=${JSON.stringify(raw)} に先頭の "*." が含まれています。"*." は Cloudflare ダッシュボード側の Public Hostname に設定し、PUBLIC_HOSTNAME にはベースドメインのみを指定してください（"${stripped}" として続行します）`);
    host = stripped;
  }
  return host;
}

const WORKER_PREFIX_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,40}$/;
const RESOURCE_LIMIT_RE = /^[0-9][0-9a-zA-Z.]*$/;
const HOSTNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/;

export const config = {
  rootDir,
  dataDir,
  mountsDir: join(dataDir, 'mounts'),
  mcpsDir: join(dataDir, 'mcps'),
  runsDir: join(dataDir, 'runs'),
  managerDir: join(rootDir, 'manager'),
  workerDir: join(rootDir, 'worker'),
  templateDir: join(rootDir, 'worker', 'template'),
  proxyPort: positiveInt('PROXY_PORT', 8080, { min: 1, max: 65535 }),
  publishMode,
  routingMode,
  publicHostname: normalizePublicHostname(process.env.PUBLIC_HOSTNAME),
  cloudflareToken: String(process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim(),
  tailscaleAuthKey: String(process.env.TAILSCALE_AUTH_KEY || '').trim(),
  tailscaleFunnel: process.env.TAILSCALE_FUNNEL === 'true',
  tailscaleHostname: safeToken('TAILSCALE_HOSTNAME', 'gemini-mcp', HOSTNAME_RE),
  workerImage: String(process.env.WORKER_IMAGE || 'gemini-mcp-worker:latest').trim() || 'gemini-mcp-worker:latest',
  workerPrefix: safeToken('WORKER_PREFIX', 'gemini-mcp-worker', WORKER_PREFIX_RE),
  workerPort: positiveInt('WORKER_PORT', 8790, { min: 1, max: 65535 }),
  workerDockerSock: String(process.env.WORKER_DOCKER_SOCK ?? 'true').trim().toLowerCase() !== 'false',
  workerUid: optionalPositiveInt('WORKER_UID'),
  workerGid: optionalPositiveInt('WORKER_GID'),
  workerMemory: safeToken('WORKER_MEMORY', '', RESOURCE_LIMIT_RE),
  workerCpus: safeToken('WORKER_CPUS', '', RESOURCE_LIMIT_RE),
  workerPidsLimit: safeToken('WORKER_PIDS_LIMIT', '', /^[1-9][0-9]*$/),
  networkOverride: String(process.env.GEMINI_MCP_NETWORK || '').trim(),
  scanIntervalMs: positiveInt('SCAN_INTERVAL_MS', 15000, { min: 1000, max: 86_400_000 }),
  dockerTimeoutMs: positiveInt('DOCKER_TIMEOUT_MS', 30000, { min: 1000, max: 600_000 }),
  stopTimeoutSec: positiveInt('STOP_TIMEOUT_SEC', 5, { min: 1, max: 60 }),
  logMaxSizeBytes: positiveInt('LOG_MAX_SIZE_MB', 10, { min: 1, max: 1024 }) * 1024 * 1024,
  logMaxFiles: positiveInt('LOG_MAX_FILES', 5, { min: 1, max: 100 }),
};

// プロジェクト名（data/mounts/ のディレクトリ名）は URL / サブドメインと Docker コンテナ名に使う
export const PROJECT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
export const SUBDOMAIN_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const RESERVED_PROJECT_NAMES = new Set(['healthz', 'tailscale', 'www']);

export function isValidProjectName(name) {
  if (typeof name !== 'string') return false;
  const re = config.routingMode === 'subdomain' ? SUBDOMAIN_NAME_RE : PROJECT_NAME_RE;
  if (!re.test(name)) return false;
  if (RESERVED_PROJECT_NAMES.has(name.toLowerCase())) return false;
  if (config.workerPrefix.length + 1 + name.length > 63) return false;
  return true;
}

// 公開 base URL。PUBLIC_HOSTNAME が無いときはローカル確認用の URL
export function publicBaseFor(name) {
  if (config.routingMode === 'subdomain') {
    if (config.publicHostname) return `https://${name}.${config.publicHostname}`;
    return `http://${name}.localhost:${config.proxyPort}`;
  }
  if (config.publicHostname) return `https://${config.publicHostname}/${name}`;
  return `http://localhost:${config.proxyPort}/${name}`;
}
