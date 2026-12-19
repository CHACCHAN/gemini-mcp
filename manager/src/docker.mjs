import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, createWriteStream, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { config, publicBaseFor } from './config.mjs';
import { chownToOwner, resolveWorkerOwner } from './settings.mjs';

const MAX_BUFFER = 64 * 1024 * 1024;
const DOCKER_SOCK_PATH = '/var/run/docker.sock';
const WORKER_BUILD_FILES = [
  'Dockerfile',
  'start.sh',
  join('template', 'package.json'),
];

export function docker(args, { timeoutMs = config.dockerTimeoutMs } = {}) {
  return new Promise((resolvePromise, reject) => {
    execFile('docker', args, { maxBuffer: MAX_BUFFER, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        const detail = err.killed && err.signal
          ? `timed out after ${timeoutMs}ms (${err.signal})`
          : (stderr || err.message).trim();
        return reject(new Error(`docker ${args[0]} failed: ${detail}`));
      }
      resolvePromise(stdout);
    });
  });
}

export function dockerSpawn(args) {
  return spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

// ---- self inspect: コンテナ内パス → ホストパスの逆引き（DooD）----
let selfCache = null;
let selfPromise = null;

export async function selfInspect() {
  if (selfCache) return selfCache;
  if (selfPromise) return selfPromise;
  selfPromise = (async () => {
    const out = await docker(['inspect', hostname()]);
    const self = JSON.parse(out)[0];
    const mounts = (self.Mounts || [])
      .filter((m) => m.Source && m.Destination)
      .map((m) => ({
        source: String(m.Source),
        destination: resolve(String(m.Destination)),
      }));
    const networks = Object.keys(self.NetworkSettings?.Networks || {});
    selfCache = { mounts, networks };
    return selfCache;
  })().finally(() => {
    selfPromise = null;
  });
  return selfPromise;
}

// 最長一致でコンテナ内パスに対応するホストパスを返す
export async function hostPath(containerPath) {
  const normalized = resolve(containerPath);
  const { mounts } = await selfInspect();
  const sorted = [...mounts].sort((a, b) => b.destination.length - a.destination.length);
  for (const m of sorted) {
    const dest = m.destination === '/' ? '/' : m.destination.replace(/\/+$/, '');
    const src = m.source === '/' ? '/' : m.source.replace(/\/+$/, '');
    if (normalized === dest) return src;
    if (dest === '/') {
      return src === '/' ? normalized : src + normalized;
    }
    if (normalized.startsWith(dest + '/')) {
      return src + normalized.slice(dest.length);
    }
  }
  throw new Error(`host path not found for ${containerPath}: リポジトリが bind mount されているか確認してください`);
}

export async function managerNetwork() {
  if (config.networkOverride) return config.networkOverride;
  const { networks } = await selfInspect();
  if (!networks.length) throw new Error('manager コンテナにネットワークがありません');
  return networks[0];
}

// ---- worker image ----
export function workerBuildHash() {
  const hash = createHash('sha256');
  for (const rel of WORKER_BUILD_FILES) {
    hash.update(rel);
    hash.update('\0');
    try {
      hash.update(readFileSync(join(config.workerDir, rel)));
    } catch {
      hash.update('__missing__');
    }
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

let imageBuildPromise = null;

export async function ensureWorkerImage() {
  if (imageBuildPromise) return imageBuildPromise;
  imageBuildPromise = (async () => {
    const expectedHash = workerBuildHash();
    try {
      const currentHash = (await docker([
        'image', 'inspect',
        '--format', '{{index .Config.Labels "gemini-mcp.worker-build-hash"}}',
        config.workerImage,
      ])).trim();
      if (currentHash === expectedHash) return;
      console.log(`[docker] worker イメージ ${config.workerImage} のビルド定義が変更されました（${currentHash || 'none'} -> ${expectedHash}）。再ビルドします ...`);
    } catch {
      console.log(`[docker] worker イメージ ${config.workerImage} をビルドします ...`);
    }
    const code = await new Promise((resolvePromise) => {
      const p = spawn('docker', [
        'build',
        '--label', `gemini-mcp.worker-build-hash=${expectedHash}`,
        '-t', config.workerImage,
        '-f', join(config.workerDir, 'Dockerfile'),
        config.workerDir,
      ], { stdio: 'inherit' });
      p.on('close', (c) => resolvePromise(c ?? 1));
      p.on('error', () => resolvePromise(1));
    });
    if (code !== 0) throw new Error('worker イメージのビルドに失敗しました');
  })().finally(() => {
    imageBuildPromise = null;
  });
  return imageBuildPromise;
}

// ---- managed workers ----
export async function listManaged() {
  // Go テンプレートで直接ラベルを取得し、ラベル値内のカンマによるパース破損を防ぐ。
  // エラーは握り潰さず送出する（空配列を返すと稼働中プロキシ経路が全消去されるため）。
  const out = await docker([
    'ps', '-a',
    '--filter', 'label=gemini-mcp.managed=true',
    '--format', '{{.Names}}\t{{.State}}\t{{.Label "gemini-mcp.project"}}\t{{.Label "gemini-mcp.config-hash"}}\t{{.Label "gemini-mcp.manager"}}',
  ]);
  const result = [];
  const legacyPrefix = `${config.workerPrefix}-`;
  for (const rawLine of out.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line) continue;
    const [container = '', state = '', project = '', configHash = '', managerLabel = ''] = line.split('\t');
    if (!project || !container) continue;
    // dev/prod 共存時の相互干渉を防ぐため、自 manager の workerPrefix に属するコンテナのみ管理対象にする
    const owned = managerLabel
      ? managerLabel === config.workerPrefix
      : container.startsWith(legacyPrefix);
    if (!owned) continue;
    result.push({
      project,
      container,
      running: state === 'running',
      configHash,
    });
  }
  return result;
}

export async function inspectWorker(container) {
  const out = await docker(['inspect', container]);
  const c = JSON.parse(out)[0];
  return {
    running: !!c.State?.Running,
    // Date がパースできるよう小数秒を 3 桁に丸める
    startedAt: String(c.State?.StartedAt || '').replace(/(\.\d{3})\d+Z$/, '$1Z'),
    configHash: c.Config?.Labels?.['gemini-mcp.config-hash'] || '',
  };
}

function readDockerSockGid() {
  try {
    const st = statSync(DOCKER_SOCK_PATH);
    return Number.isInteger(st.gid) && st.gid >= 0 ? st.gid : null;
  } catch {
    return null;
  }
}

export function buildWorkerRunArgs({
  name,
  network,
  workspaceHost,
  appHost,
  dataHost,
  setting,
  hash,
  owner,
  dockerSockGid = undefined,
}) {
  const workerOwner = owner || resolveWorkerOwner([config.runsDir, config.rootDir]);
  if (!workerOwner || !Number.isInteger(workerOwner.uid) || workerOwner.uid <= 0 || !Number.isInteger(workerOwner.gid) || workerOwner.gid <= 0) {
    throw new Error(`非 root の worker UID/GID が必要です: ${JSON.stringify(workerOwner)}`);
  }

  const container = `${config.workerPrefix}-${name}`;
  const displayName = String(setting.displayName || name)
    .replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) || name;
  const envArgs = [
    '-e', 'GDM_DATA_DIR=/data',
    '-e', `GDM_AUTH_PORT=${config.workerPort}`,
    '-e', 'GDM_GATEWAY_PORT=8791',
    '-e', 'GDM_LISTEN_HOST=0.0.0.0',
    '-e', `GDM_PUBLIC_URL=${publicBaseFor(name)}`,
    '-e', `GDM_DISPLAY_NAME=${displayName}`,
  ];
  if (process.env.TZ) envArgs.push('-e', `TZ=${process.env.TZ}`);

  const limitArgs = [];
  if (config.workerMemory) limitArgs.push('--memory', config.workerMemory);
  if (config.workerCpus) limitArgs.push('--cpus', config.workerCpus);
  if (config.workerPidsLimit) limitArgs.push('--pids-limit', config.workerPidsLimit);

  const dockerSockArgs = [];
  if (setting.dockerSocket) {
    dockerSockArgs.push('-v', `${DOCKER_SOCK_PATH}:${DOCKER_SOCK_PATH}`);
    const sockGid = dockerSockGid !== undefined ? dockerSockGid : readDockerSockGid();
    if (sockGid != null) {
      dockerSockArgs.push('--group-add', String(sockGid));
    }
  }

  return {
    container,
    args: [
      'run', '-d',
      '--init',
      '--user', `${workerOwner.uid}:${workerOwner.gid}`,
      '--name', container,
      '--label', 'gemini-mcp.managed=true',
      '--label', `gemini-mcp.project=${name}`,
      '--label', `gemini-mcp.config-hash=${hash}`,
      '--label', `gemini-mcp.manager=${config.workerPrefix}`,
      '--network', network,
      '--restart', 'unless-stopped',
      '--security-opt', 'no-new-privileges:true',
      '--log-opt', 'max-size=10m',
      '--log-opt', 'max-file=5',
      ...limitArgs,
      ...dockerSockArgs,
      '-v', `${workspaceHost}:/workspace`,
      '-v', `${appHost}:/app`,
      '-v', `${dataHost}:/data`,
      ...envArgs,
      '-w', '/workspace',
      config.workerImage,
    ],
  };
}

export async function startWorker(name, { setting, hash, owner }) {
  const [network, workspaceHost, appHost, dataHost] = await Promise.all([
    managerNetwork(),
    hostPath(join(config.mountsDir, name)),
    hostPath(join(config.mcpsDir, name)),
    hostPath(join(config.runsDir, name)),
  ]);
  const { container, args } = buildWorkerRunArgs({
    name,
    network,
    workspaceHost,
    appHost,
    dataHost,
    setting,
    hash,
    owner,
  });
  await docker(args);
  const info = await inspectWorker(container);
  return { container, startedAt: info.startedAt };
}

export async function startStoppedWorker(container) {
  await docker(['start', container]);
  const info = await inspectWorker(container);
  return info.startedAt;
}

export async function stopWorker(container) {
  // SIGTERM を渡して auth-server の tokens.json 保存や子プロセス終了の猶予を与えてから削除する
  try {
    await docker(['stop', '-t', String(config.stopTimeoutSec), container], {
      timeoutMs: Math.max(config.dockerTimeoutMs, (config.stopTimeoutSec + 15) * 1000),
    });
  } catch { /* already stopped or gone */ }
  try {
    await docker(['rm', '-f', container]);
  } catch { /* already gone */ }
}

// ---- logs: data/runs/<PJ>/YYYY-MM-DD-HH-MM.log（子コンテナ起動ごと）----
const pad = (n) => String(n).padStart(2, '0');

export function logStamp(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

export function streamWorkerLogs(container, runDir, startedAt, { tailAll = false, owner, onClose } = {}) {
  const when = new Date(startedAt);
  const stamp = logStamp(Number.isNaN(when.getTime()) ? new Date() : when);
  const file = join(runDir, `${stamp}.log`);
  const effectiveOwner = owner || resolveWorkerOwner([runDir, config.runsDir, config.rootDir]);
  const out = createWriteStream(file, { flags: 'a', mode: 0o600 });
  out.on('open', () => {
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
    chownToOwner(file, effectiveOwner);
  });

  const args = ['logs', '-f'];
  if (!tailAll) args.push('--tail', '0');
  args.push(container);
  const proc = dockerSpawn(args);

  let closed = false;
  const finish = (killProc) => {
    if (closed) return;
    closed = true;
    if (killProc && proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
    try { out.end(); } catch { /* ignore */ }
    onClose?.();
  };

  out.on('error', (err) => {
    console.error(new Date().toISOString(), `[logs] ${container}: 書き込みエラー: ${err.message}`);
    finish(true);
  });

  proc.stdout.pipe(out, { end: false });
  proc.stderr.pipe(out, { end: false });
  proc.on('error', () => finish(false));
  proc.on('close', () => finish(false));

  return {
    proc,
    file,
    out,
    container,
    startedAt,
    isAlive: () => !closed && proc.exitCode === null && proc.signalCode === null,
    stop: () => finish(true),
  };
}
