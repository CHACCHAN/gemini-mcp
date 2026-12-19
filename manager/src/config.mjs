import { join } from 'node:path';

const rootDir = process.env.GEMINI_MCP_ROOT || '/gemini-mcp';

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

const WORKER_PREFIX_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,40}$/;
const RESOURCE_LIMIT_RE = /^[0-9][0-9a-zA-Z.]*$/;
const HOSTNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/;

export const config = {
  rootDir,
  mountsDir: join(rootDir, 'mounts'),
  mcpsDir: join(rootDir, 'mcps'),
  runsDir: join(rootDir, 'runs'),
  managerDir: join(rootDir, 'manager'),
  templateDir: join(rootDir, 'manager', 'template'),
  proxyPort: positiveInt('PROXY_PORT', 8080, { min: 1, max: 65535 }),
  publishMode,
  publicHostname: String(process.env.PUBLIC_HOSTNAME || '')
    .trim().replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
  cloudflareToken: String(process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim(),
  tailscaleAuthKey: String(process.env.TAILSCALE_AUTH_KEY || '').trim(),
  tailscaleFunnel: process.env.TAILSCALE_FUNNEL === 'true',
  tailscaleHostname: safeToken('TAILSCALE_HOSTNAME', 'gemini-mcp', HOSTNAME_RE),
  workerImage: String(process.env.WORKER_IMAGE || 'gemini-mcp-worker:latest').trim() || 'gemini-mcp-worker:latest',
  workerPrefix: safeToken('WORKER_PREFIX', 'gemini-mcp-worker', WORKER_PREFIX_RE),
  workerPort: positiveInt('WORKER_PORT', 8790, { min: 1, max: 65535 }),
  workerMemory: safeToken('WORKER_MEMORY', '', RESOURCE_LIMIT_RE),
  workerCpus: safeToken('WORKER_CPUS', '', RESOURCE_LIMIT_RE),
  workerPidsLimit: safeToken('WORKER_PIDS_LIMIT', '', /^[1-9][0-9]*$/),
  networkOverride: String(process.env.GEMINI_MCP_NETWORK || '').trim(),
  scanIntervalMs: positiveInt('SCAN_INTERVAL_MS', 15000, { min: 1000, max: 86_400_000 }),
  dockerTimeoutMs: positiveInt('DOCKER_TIMEOUT_MS', 30000, { min: 1000, max: 600_000 }),
  stopTimeoutSec: positiveInt('STOP_TIMEOUT_SEC', 5, { min: 1, max: 60 }),
};

// プロジェクト名（mounts/ のディレクトリ名）は URL パスと Docker コンテナ名に使う
export const PROJECT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
export const RESERVED_PROJECT_NAMES = new Set(['healthz', 'tailscale']);

export function isValidProjectName(name) {
  if (typeof name !== 'string' || !PROJECT_NAME_RE.test(name)) return false;
  if (RESERVED_PROJECT_NAMES.has(name.toLowerCase())) return false;
  if (config.workerPrefix.length + 1 + name.length > 63) return false;
  return true;
}

// 公開 base URL（パス含む）。PUBLIC_HOSTNAME が無いときはローカル確認用の URL
export function publicBaseFor(name) {
  if (config.publicHostname) return `https://${config.publicHostname}/${name}`;
  return `http://localhost:${config.proxyPort}/${name}`;
}
