import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { chownToDirOwner } from './settings.mjs';

const PASSTHROUGH_ENV = [
  'PATH', 'HOME', 'TZ', 'LANG', 'LC_ALL',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy',
];

function sanitizedEnv(extra = {}) {
  const env = {};
  for (const k of PASSTHROUGH_ENV) {
    if (process.env[k] != null) env[k] = process.env[k];
  }
  return { ...env, ...extra };
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createRunner(signal) {
  const active = new Set();

  function runOnce(command, args, options = {}) {
    if (signal.aborted) return Promise.resolve({ code: 0, durationMs: 0 });
    const started = Date.now();
    return new Promise((resolve) => {
      let p;
      try {
        p = spawn(command, args, { stdio: 'inherit', ...options });
      } catch (e) {
        console.log(`[tunnel] ${command} の起動に失敗: ${e.message}`);
        resolve({ code: 1, durationMs: Date.now() - started });
        return;
      }
      active.add(p);
      let settled = false;
      const done = (code) => {
        if (settled) return;
        settled = true;
        active.delete(p);
        signal.removeEventListener('abort', onAbort);
        resolve({ code: code ?? 1, durationMs: Date.now() - started });
      };
      const onAbort = () => {
        try { p.kill('SIGTERM'); } catch { /* ignore */ }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      p.on('close', (code) => done(code));
      p.on('error', (e) => {
        console.log(`[tunnel] ${command} の起動に失敗: ${e.message}`);
        done(1);
      });
    });
  }

  function loop(name, fn, { initialDelayMs = 2000, maxDelayMs = 60_000, resetAfterMs = 30_000 } = {}) {
    let delayMs = initialDelayMs;
    (async () => {
      while (!signal.aborted) {
        const res = await fn();
        if (signal.aborted) break;
        if (res && res.durationMs >= resetAfterMs) {
          delayMs = initialDelayMs;
        }
        console.log(`[tunnel:${name}] ${Math.round(delayMs / 1000)}秒後に再起動します`);
        await sleep(delayMs, signal);
        delayMs = Math.min(maxDelayMs, delayMs * 2);
      }
    })();
  }

  async function stopAll(graceMs = 5000) {
    if (!active.size) return;
    for (const p of active) {
      try { p.kill('SIGTERM'); } catch { /* ignore */ }
    }
    const deadline = Date.now() + graceMs;
    while (active.size && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    for (const p of active) {
      try { p.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }

  return { runOnce, loop, stopAll };
}

export function startTunnels() {
  const controller = new AbortController();
  const { signal } = controller;
  const runner = createRunner(signal);

  const modes = new Set(config.publishMode);
  const useCloudflare = modes.has('cloudflare');
  const useTailscale = modes.has('tailscale');

  if (useCloudflare) startCloudflare(runner);
  if (useTailscale) startTailscale(runner, signal);
  if (!useCloudflare && !useTailscale) {
    console.log('[tunnel] PUBLISH_MODE=none: 外部公開せず manager のみ起動します');
  }

  return {
    async stop() {
      if (signal.aborted) return;
      controller.abort();
      await runner.stopAll();
    },
  };
}

function startCloudflare({ runOnce, loop }) {
  if (!config.cloudflareToken) {
    console.log('[tunnel:cloudflare] CLOUDFLARE_TUNNEL_TOKEN が未設定です（manager.env を参照）');
    return;
  }
  const baseHost = config.publicHostname || 'example.com';
  const hostHint = config.routingMode === 'subdomain'
    ? `Public Hostname にプロジェクトごとの "<PJ>.${baseHost}"（任意で "*.${baseHost}" も可）を登録し、`
    : 'Public Hostname の ';
  console.log(`[tunnel:cloudflare] 起動します。ダッシュボードの ${hostHint}Service に "HTTP http://localhost:${config.proxyPort}" を向けてください`);
  loop('cloudflare', () => runOnce('cloudflared', ['tunnel', '--no-autoupdate', 'run'], {
    env: sanitizedEnv({ TUNNEL_TOKEN: config.cloudflareToken }),
  }));
}

async function tailscaleLogin(runOnce, stateDir) {
  // コマンドライン引数（/proc/<pid>/cmdline）に authkey が露出しないよう 0o600 一時ファイル経由で渡す
  const keyFile = join(stateDir, `.authkey.${process.pid}.${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(keyFile, config.tailscaleAuthKey, { mode: 0o600 });
    chmodSync(keyFile, 0o600);
    return await runOnce('tailscale', [
      'up',
      `--auth-key=file:${keyFile}`,
      `--hostname=${config.tailscaleHostname}`,
      '--accept-dns=false',
    ], { env: sanitizedEnv() });
  } finally {
    try { rmSync(keyFile, { force: true }); } catch { /* ignore */ }
  }
}

function startTailscale({ runOnce, loop }, signal) {
  if (!config.tailscaleAuthKey) {
    console.log('[tunnel:tailscale] TAILSCALE_AUTH_KEY が未設定です（manager.env を参照）');
    return;
  }
  const stateDir = join(config.runsDir, 'tailscale');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try { chmodSync(stateDir, 0o700); } catch { /* best effort */ }
  chownToDirOwner(stateDir, config.runsDir);

  loop('tailscaled', () => runOnce('tailscaled', [`--statedir=${stateDir}`], {
    env: sanitizedEnv(),
  }));

  (async () => {
    // tailscaled の起動待ち → ログイン → serve/funnel をベストエフォートで繰り返す
    let retryDelayMs = 5000;
    while (!signal.aborted) {
      await sleep(retryDelayMs, signal);
      if (signal.aborted) return;

      const statusRes = await runOnce('tailscale', ['status'], {
        stdio: 'ignore',
        env: sanitizedEnv(),
      });
      if (signal.aborted) return;

      if (statusRes.code !== 0) {
        const upRes = await tailscaleLogin(runOnce, stateDir);
        if (signal.aborted) return;
        if (upRes.code !== 0) {
          retryDelayMs = Math.min(30_000, retryDelayMs * 2);
          continue;
        }
      }

      const serveArgs = config.tailscaleFunnel ? ['funnel'] : ['serve'];
      const serveRes = await runOnce(
        'tailscale',
        [...serveArgs, '--bg', `http://127.0.0.1:${config.proxyPort}`],
        { env: sanitizedEnv() },
      );
      if (serveRes.code === 0) {
        console.log(`[tunnel:tailscale] ${config.tailscaleFunnel ? 'funnel' : 'serve'} を設定しました（PUBLIC_HOSTNAME に *.ts.net、ROUTING_MODE=path の設定を推奨します）`);
        return; // 設定は tailscaled 側に保持される
      }
      retryDelayMs = Math.min(30_000, retryDelayMs * 2);
    }
  })();
}
