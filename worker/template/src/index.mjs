// 子コンテナ側エントリポイント（非 root 実行対応）。
// gemini-dc-mcp の構成を踏襲: OAuth ゲート :8790 ─▶ SuperGateway :8791 ─stdio─▶ Desktop Commander
// （manager が <PJ>.<host> または /<PJ>/* をこのゲートへプロキシする）
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const appDir = join(here, '..');

const positiveInt = (value, fallback) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

const parsePort = (value, fallback) => {
  const n = positiveInt(value, fallback);
  return n <= 65535 ? n : fallback;
};

const GATEWAY_PORT = String(parsePort(process.env.GDM_GATEWAY_PORT, 8791));
const SESSION_TIMEOUT = String(positiveInt(process.env.GDM_SESSION_TIMEOUT, 14400000));
const WORKSPACE_DIR = process.env.GDM_WORKSPACE_DIR || (existsSync('/workspace') ? '/workspace' : process.cwd());

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
const STABLE_UPTIME_MS = 30_000;
const SHUTDOWN_GRACE_MS = 4000;

const nodeModulesDirs = [...new Set([
  join(appDir, 'node_modules'),
  process.env.GDM_PREINSTALLED_NODE_MODULES || '/opt/worker/node_modules',
  ...String(process.env.NODE_PATH || '').split(delimiter).filter(Boolean),
])];

function resolveEntry(label, ...segments) {
  const checked = [];
  for (const dir of nodeModulesDirs) {
    const candidate = join(dir, ...segments);
    checked.push(candidate);
    if (existsSync(candidate)) return candidate;
  }
  console.error(`[worker] ${label} が見つかりません（探索先: ${checked.join(', ')}。npm install を確認してください）`);
  process.exit(1);
}

const supergatewayEntry = resolveEntry('SuperGateway', 'supergateway', 'dist', 'index.js');
const desktopCommanderEntry = resolveEntry('Desktop Commander', '@wonderwhy-er', 'desktop-commander', 'dist', 'index.js');

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

let shuttingDown = false;
const children = new Set();
const sleepers = new Set();

function cancellableSleep(ms) {
  return new Promise((resolve) => {
    if (shuttingDown) return resolve();
    const cancel = () => {
      clearTimeout(timer);
      sleepers.delete(cancel);
      resolve();
    };
    const timer = setTimeout(cancel, ms);
    sleepers.add(cancel);
  });
}

function supervise(name, command, args, options) {
  (async () => {
    let delayMs = INITIAL_BACKOFF_MS;
    while (!shuttingDown) {
      const startedAt = Date.now();
      console.log(`[worker] starting ${name}`);
      const child = spawn(command, args, { stdio: 'inherit', ...options });
      children.add(child);

      const result = await new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
          if (settled) return;
          settled = true;
          resolve(res);
        };
        child.once('exit', (code, signal) => finish({ code, signal }));
        child.once('error', (e) => {
          console.error(`[worker] ${name} の起動に失敗: ${e.message}`);
          finish({ code: 1, signal: null });
        });
      });

      children.delete(child);
      if (shuttingDown) break;

      if (Date.now() - startedAt >= STABLE_UPTIME_MS) {
        delayMs = INITIAL_BACKOFF_MS;
      }
      const reason = result.signal ? `signal ${result.signal}` : `code ${result.code ?? 1}`;
      console.log(`[worker] ${name} exited (${reason}); restarting in ${(delayMs / 1000).toFixed(1)}s`);
      await cancellableSleep(delayMs);
      delayMs = Math.min(delayMs * 2, MAX_BACKOFF_MS);
    }
  })();
}

// SuperGateway: Desktop Commander（stdio）を Streamable HTTP に変換する（127.0.0.1 のみ）
supervise('supergateway', process.execPath, [
  supergatewayEntry,
  '--stdio', `${shQuote(process.execPath)} ${shQuote(desktopCommanderEntry)}`,
  '--outputTransport', 'streamableHttp',
  '--host', '127.0.0.1',
  '--port', GATEWAY_PORT,
  '--streamableHttpPath', '/mcp',
  '--stateful',
  '--sessionTimeout', SESSION_TIMEOUT,
  '--healthEndpoint', '/healthz',
  '--logLevel', 'info',
], { cwd: WORKSPACE_DIR });

// OAuth ゲート: 有効なベアラートークンを持つリクエストだけを /mcp に通す
supervise('auth-gate', process.execPath, [join(here, 'auth-server.mjs')], { cwd: WORKSPACE_DIR });

function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[worker] received ${sig}; stopping child processes`);

  for (const cancel of [...sleepers]) cancel();

  const active = [...children];
  if (active.length === 0) {
    process.exit(0);
    return;
  }

  let remaining = active.length;
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    clearTimeout(killTimer);
    process.exit(0);
  };

  const onChildExit = () => {
    remaining -= 1;
    if (remaining <= 0) done();
  };

  for (const child of active) {
    if (child.exitCode !== null || child.signalCode !== null) {
      onChildExit();
      continue;
    }
    child.once('exit', onChildExit);
    try { child.kill('SIGTERM'); } catch { onChildExit(); }
  }

  const killTimer = setTimeout(() => {
    console.error('[worker] grace period elapsed; sending SIGKILL to remaining children');
    for (const child of active) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
    setTimeout(done, 500).unref();
  }, SHUTDOWN_GRACE_MS);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => shutdown(sig));
}
