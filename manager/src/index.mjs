import { mkdirSync, watch } from 'node:fs';
import { basename, join } from 'node:path';
import { config, isValidProjectName } from './config.mjs';
import { listProjects, ensureProject, configHash, writeConnectYaml, chownToDirOwner, logsDirFor } from './settings.mjs';
import {
  ensureWorkerImage, listManaged, inspectWorker,
  startWorker, startStoppedWorker, stopWorker, streamWorkerLogs,
} from './docker.mjs';
import { createProxy } from './proxy.mjs';
import { startTunnels } from './tunnel.mjs';

const log = (...a) => console.log(new Date().toISOString(), ...a);

const WATCHED_RUN_FILES = new Set(['setting.json', 'credentials.json']);

const proxyState = { workers: new Map() }; // project -> container
const logStreams = new Map(); // project -> { proc, out, file, container, startedAt, isAlive, stop }

function stopLogStream(name) {
  const s = logStreams.get(name);
  if (!s) return;
  logStreams.delete(name);
  s.stop();
}

// tailAll: 起動直後なら全ログ、稼働中コンテナへの後付けなら --tail 0（重複を避ける）
function ensureLogStream(name, container, startedAt, tailAll, owner) {
  const existing = logStreams.get(name);
  if (existing && existing.isAlive() && existing.container === container) return;
  stopLogStream(name);
  const logsDir = logsDirFor(join(config.runsDir, name));
  const s = streamWorkerLogs(container, logsDir, startedAt, {
    tailAll,
    owner,
    onClose: () => {
      if (logStreams.get(name) === s) logStreams.delete(name);
    },
  });
  logStreams.set(name, s);
  log(`[logs] ${name}: ${s.file} に記録します`);
}

let reconcilePromise = null;
let reconcilePending = false;
let shuttingDown = false;

// 実行中の reconcile があれば再実行を予約し、二重起動せずに変更を取りこぼさない。
// shuttingDown 中は何もしない（shutdown との競合で子コンテナが孤児化するのを防ぐ）
function reconcile() {
  if (shuttingDown) return Promise.resolve();
  if (reconcilePromise) {
    reconcilePending = true;
    return reconcilePromise;
  }
  reconcilePromise = doReconcile()
    .catch((e) => log(`[reconcile] error: ${e.message}`))
    .finally(() => {
      reconcilePromise = null;
      if (reconcilePending && !shuttingDown) {
        reconcilePending = false;
        reconcile();
      }
    });
  return reconcilePromise;
}

async function doReconcile() {
  const projects = listProjects();
  // listManaged が失敗したら例外で中断し、既存の proxyState.workers を維持する
  const managed = await listManaged();
  const desired = new Map();
  const erroredProjects = new Set();

  for (const name of projects) {
    if (!isValidProjectName(name)) {
      log(`[reconcile] ${name}: プロジェクト名が不正または予約名です（スキップ）`);
      continue;
    }
    let info;
    try {
      info = ensureProject(name);
    } catch (e) {
      log(`[reconcile] ${name}: 設定の準備に失敗（既存コンテナを維持）: ${e.message}`);
      erroredProjects.add(name);
      continue;
    }
    if (!info.setting.enabled) continue;
    writeConnectYaml(name, info.setting, info.credentials, info.owner);
    desired.set(name, { info, hash: configHash(name, info.setting, info.credentials, info.owner) });
  }

  // プロジェクトごとに既存コンテナを集約し、重複コンテナがあれば余剰を停止する
  const managedByProject = new Map();
  const extraContainers = [];
  for (const m of managed) {
    const prev = managedByProject.get(m.project);
    if (!prev) {
      managedByProject.set(m.project, m);
    } else {
      const d = desired.get(m.project);
      const prevScore = (prev.running ? 2 : 0) + (d && prev.configHash === d.hash ? 1 : 0);
      const currScore = (m.running ? 2 : 0) + (d && m.configHash === d.hash ? 1 : 0);
      if (currScore > prevScore) {
        extraContainers.push(prev);
        managedByProject.set(m.project, m);
      } else {
        extraContainers.push(m);
      }
    }
  }
  if (extraContainers.length) {
    await Promise.allSettled(extraContainers.map(async (m) => {
      log(`[reconcile] ${m.project}: 重複コンテナ ${m.container} を停止します`);
      await stopWorker(m.container);
    }));
  }

  // 対象外（mount 解除 / enabled:false）になったコンテナを停止（一時的な設定パース失敗時は維持）
  const toStop = [];
  for (const [project, m] of managedByProject) {
    if (desired.has(project) || erroredProjects.has(project)) continue;
    toStop.push(m);
  }
  if (toStop.length) {
    await Promise.allSettled(toStop.map(async (m) => {
      log(`[reconcile] ${m.project}: 対象外のため子コンテナを停止します`);
      await stopWorker(m.container);
      stopLogStream(m.project);
    }));
  }

  const nextWorkers = new Map();

  // 一時的な設定パースエラー中のプロジェクトは稼働中の既存ルートを維持する
  for (const name of erroredProjects) {
    const m = managedByProject.get(name);
    if (m && m.running) nextWorkers.set(name, m.container);
  }

  // 新規・再作成が必要なコンテナが 1 つでもあればイメージをバッチあたり 1 回だけ確認する
  let needsImage = false;
  for (const [name, d] of desired) {
    const m = managedByProject.get(name);
    if (!m || m.configHash !== d.hash) {
      needsImage = true;
      break;
    }
  }
  let imageReady = true;
  if (needsImage) {
    try {
      await ensureWorkerImage();
    } catch (e) {
      imageReady = false;
      log(`[reconcile] worker イメージの準備に失敗: ${e.message}`);
    }
  }

  for (const [name, d] of desired) {
    const m = managedByProject.get(name);
    try {
      if (m && m.configHash === d.hash) {
        if (!m.running) {
          const startedAt = await startStoppedWorker(m.container);
          ensureLogStream(name, m.container, startedAt, true, d.info.owner);
        } else {
          const existing = logStreams.get(name);
          if (!existing || !existing.isAlive() || existing.container !== m.container) {
            const info = await inspectWorker(m.container);
            ensureLogStream(name, m.container, info.startedAt, false, d.info.owner);
          }
        }
        nextWorkers.set(name, m.container);
      } else {
        if (!imageReady) {
          if (m && m.running) nextWorkers.set(name, m.container);
          continue;
        }
        if (m) {
          log(`[reconcile] ${name}: 設定が変わったため子コンテナを作り直します`);
          await stopWorker(m.container);
          stopLogStream(name);
        }
        const started = await startWorker(name, {
          setting: d.info.setting,
          hash: d.hash,
          owner: d.info.owner,
        });
        log(`[reconcile] ${name}: 子コンテナ ${started.container} を起動しました`);
        ensureLogStream(name, started.container, started.startedAt, true, d.info.owner);
        nextWorkers.set(name, started.container);
      }
    } catch (e) {
      log(`[reconcile] ${name}: 起動に失敗: ${e.message}`);
    }
  }
  proxyState.workers = nextWorkers;
}

async function main() {
  for (const dir of [config.dataDir, config.mountsDir, config.mcpsDir, config.runsDir]) {
    mkdirSync(dir, { recursive: true });
    chownToDirOwner(dir, config.rootDir);
  }

  const proxy = createProxy(proxyState);
  proxy.on('error', (e) => {
    log(`[proxy] listen error on 0.0.0.0:${config.proxyPort}: ${e.message}`);
    process.exit(1);
  });
  proxy.listen(config.proxyPort, '0.0.0.0', () => {
    log(`manager proxy listening on 0.0.0.0:${config.proxyPort} (routing=${config.routingMode})`);
  });

  await ensureWorkerImage().catch((e) => log(`[manager] worker image: ${e.message}`));
  await reconcile();
  const intervalTimer = setInterval(reconcile, config.scanIntervalMs);
  intervalTimer.unref();

  // data/mounts/ と data/runs/（setting.json / credentials.json の編集）を監視して即座に反映する
  let watchTimer = null;
  const scheduleReconcile = () => {
    if (shuttingDown) return;
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      watchTimer = null;
      reconcile();
    }, 500);
  };
  const watchers = [];
  const registerWatcher = (label, w) => {
    w.on('error', (e) => log(`[manager] watch(${label}) error: ${e.message}`));
    watchers.push(w);
  };
  try {
    registerWatcher('mounts', watch(config.mountsDir, scheduleReconcile));
    registerWatcher('runs', watch(config.runsDir, { recursive: true }, (_event, filename) => {
      // logs/・tokens.json・connect.yaml・tailscale/* 等での無駄な再スキャンを防ぐ
      if (!filename) return;
      const rel = String(filename).replace(/\\/g, '/');
      if (rel.includes('/logs/') || rel.startsWith('logs/')) return;
      if (!WATCHED_RUN_FILES.has(basename(rel))) return;
      scheduleReconcile();
    }));
  } catch (e) {
    log(`[manager] watch に失敗しました（定期スキャンのみ）: ${e.message}`);
  }

  const tunnels = startTunnels();

  let shutdownStarted = false;
  const shutdown = async (sig, exitCode = 0) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    shuttingDown = true; // 新しい reconcile を止め、実行中のものを待ってから停止する
    reconcilePending = false;
    log(`[manager] ${sig} を受け取りました。管理下の子コンテナとトンネルを停止します`);
    clearInterval(intervalTimer);
    if (watchTimer) clearTimeout(watchTimer);
    for (const w of watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    if (reconcilePromise) {
      await Promise.race([
        reconcilePromise,
        new Promise((r) => setTimeout(r, 10_000)),
      ]);
    }
    await tunnels.stop();
    // 自 manager ラベルを持つ子コンテナをすべて並列停止する（proxyState に載っていないものも含める）
    const managed = await listManaged().catch(() => []);
    await Promise.allSettled(managed.map(async (m) => {
      await stopWorker(m.container);
      stopLogStream(m.project);
    }));
    for (const name of [...logStreams.keys()]) {
      stopLogStream(name);
    }
    await new Promise((resolve) => {
      const done = () => resolve();
      const timer = setTimeout(done, 2000);
      timer.unref();
      proxy.close(() => {
        clearTimeout(timer);
        done();
      });
      proxy.closeAllConnections?.();
    });
    process.exit(exitCode);
  };

  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('unhandledRejection', (err) => {
    log('[manager] unhandledRejection:', err?.stack || err);
  });
  process.on('uncaughtException', (err) => {
    log('[manager] uncaughtException:', err?.stack || err);
    shutdown('uncaughtException', 1);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
