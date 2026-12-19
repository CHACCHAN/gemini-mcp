import { randomBytes, createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync,
  cpSync, chmodSync, statSync, chownSync, renameSync, rmSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { config, isValidProjectName, publicBaseFor } from './config.mjs';

const DEFAULT_WORKER_UID = 1000;
const DEFAULT_WORKER_GID = 1000;
const LEGACY_STATE_FILES = ['credentials.json', 'tokens.json'];

export const stateDirFor = (runDir) => join(runDir, 'state');
export const logsDirFor = (runDir) => join(runDir, 'logs');

function assertSafeChild(parentDir, name) {
  if (!isValidProjectName(name)) {
    throw new Error(`不正なプロジェクト名です: ${name}`);
  }
  const base = resolve(parentDir);
  const target = resolve(base, name);
  if (!target.startsWith(base + sep)) {
    throw new Error(`パスが許可領域外です: ${name}`);
  }
  return target;
}

// ENOENT のみ null を返す。JSON 構文エラー等は握り潰さず例外を送出する（設定の上書き消失を防ぐ）
function readJsonStrict(p) {
  let raw;
  try {
    raw = readFileSync(p, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${p}: JSON オブジェクトではありません`);
  }
  return parsed;
}

export function chownToOwner(p, owner) {
  if (!owner || typeof owner.uid !== 'number' || typeof owner.gid !== 'number') return;
  try { chownSync(p, owner.uid, owner.gid); } catch { /* best effort */ }
}

// manager は root で動くため、bind mount 先に作るファイルは「ホスト側が所有する
// 既存ディレクトリ」の所有者に合わせる（自分で作ったディレクトリを参照すると root のままになる）
export function chownToDirOwner(p, refDir) {
  let st;
  try { st = statSync(refDir); } catch { return; }
  try { chownSync(p, st.uid, st.gid); } catch { /* best effort */ }
}

// 非 root worker コンテナの実行 UID/GID を決定する（絶対に uid=0 にしない）
export function resolveWorkerOwner(refDirs = [config.runsDir, config.rootDir]) {
  const dirs = Array.isArray(refDirs) ? refDirs : [refDirs];
  let hostUid = null;
  let hostGid = null;
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      const st = statSync(dir);
      if (st.uid > 0) {
        hostUid = st.uid;
        hostGid = st.gid > 0 ? st.gid : DEFAULT_WORKER_GID;
        break;
      }
    } catch { /* try next */ }
  }
  const uid = (config.workerUid != null && config.workerUid > 0)
    ? config.workerUid
    : (hostUid ?? DEFAULT_WORKER_UID);
  const gid = (config.workerGid != null && config.workerGid > 0)
    ? config.workerGid
    : (hostGid ?? DEFAULT_WORKER_GID);
  return { uid, gid };
}

function chownRecursiveOwner(p, owner) {
  const walk = (target) => {
    chownToOwner(target, owner);
    let entries = [];
    try { entries = readdirSync(target, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue; // シンボリックリンク先を chown しない
      const full = join(target, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else {
        chownToOwner(full, owner);
      }
    }
  };
  walk(p);
}

// 0o600 + 所有者変更を一時ファイルで完了させてから rename で原子的に差し替える
function writeFileAtomic(targetPath, content, owner, mode = 0o600) {
  const tmp = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode });
    chmodSync(tmp, mode);
    chownToOwner(tmp, owner);
    renameSync(tmp, targetPath);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

const writeJsonAtomic = (p, obj, owner) => {
  writeFileAtomic(p, JSON.stringify(obj, null, 2) + '\n', owner, 0o600);
};

function sanitizeDisplayName(val, fallback) {
  const clean = String(val ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
  return clean || fallback;
}

// 旧フラット配置（data/runs/<PJ>/{credentials.json,tokens.json,*.log}）を
// state/ と logs/ へ安全に自動移行する
function migrateLegacyRunLayout(name, runDir, stateDir, logsDir, owner) {
  for (const file of LEGACY_STATE_FILES) {
    const src = join(runDir, file);
    const dst = join(stateDir, file);
    if (!existsSync(src) || existsSync(dst)) continue;
    try {
      renameSync(src, dst);
      try { chmodSync(dst, 0o600); } catch { /* best effort */ }
      chownToOwner(dst, owner);
      console.log(`[settings] ${name}: ${file} を state/${file} へ移行しました`);
    } catch (e) {
      console.warn(`[settings] ${name}: ${file} の移行に失敗: ${e.message}`);
    }
  }

  let entries = [];
  try { entries = readdirSync(runDir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.log')) continue;
    const src = join(runDir, e.name);
    let dst = join(logsDir, e.name);
    if (existsSync(dst)) {
      const stem = e.name.slice(0, -4);
      let idx = 1;
      while (existsSync(join(logsDir, `${stem}-legacy-${idx}.log`))) idx += 1;
      dst = join(logsDir, `${stem}-legacy-${idx}.log`);
    }
    try {
      renameSync(src, dst);
      try { chmodSync(dst, 0o600); } catch { /* best effort */ }
      chownToOwner(dst, owner);
    } catch { /* best effort */ }
  }
}

// data/mounts/ 直下のディレクトリ＝対象プロジェクト候補（ドットファイル・予約名・不正名は除外）
export function listProjects() {
  let entries = [];
  try { entries = readdirSync(config.mountsDir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && isValidProjectName(e.name))
    .map((e) => e.name)
    .sort();
}

// プロジェクトの設定一式を保証する（無ければ自動生成）
export function ensureProject(name) {
  const mountDir = assertSafeChild(config.mountsDir, name);
  const runDir = assertSafeChild(config.runsDir, name);
  const stateDir = stateDirFor(runDir);
  const logsDir = logsDirFor(runDir);
  const mcpDir = assertSafeChild(config.mcpsDir, name);
  const owner = resolveWorkerOwner([mountDir, config.runsDir, config.rootDir]);

  for (const dir of [runDir, stateDir, logsDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* best effort */ }
    chownToOwner(dir, owner);
  }

  migrateLegacyRunLayout(name, runDir, stateDir, logsDir, owner);

  // setting.json: ユーザーが編集する設定。初回（ENOENT）のみ manager が自動生成する
  const settingPath = join(runDir, 'setting.json');
  let setting = readJsonStrict(settingPath);
  if (!setting) {
    setting = {
      displayName: name,
      password: randomBytes(18).toString('base64url'),
      enabled: true,
      dockerSocket: config.workerDockerSock,
    };
    writeJsonAtomic(settingPath, setting, owner);
    console.log(`[settings] ${name}: data/runs/${name}/setting.json を自動生成しました`);
  } else {
    let dirty = false;
    if (typeof setting.enabled !== 'boolean') setting.enabled = true;
    if (typeof setting.dockerSocket !== 'boolean') setting.dockerSocket = config.workerDockerSock;
    setting.displayName = sanitizeDisplayName(setting.displayName, name);
    if (typeof setting.password !== 'string' || !setting.password) {
      setting.password = randomBytes(18).toString('base64url');
      dirty = true;
    }
    if (dirty) {
      writeJsonAtomic(settingPath, setting, owner);
    } else {
      try { chmodSync(settingPath, 0o600); } catch { /* best effort */ }
      chownToOwner(settingPath, owner);
    }
  }

  // state/credentials.json: 子コンテナ（/data = state/）の OAuth ゲートが読む。
  // clientId/clientSecret は保持し、password は setting.json に同期する
  const credPath = join(stateDir, 'credentials.json');
  const prev = readJsonStrict(credPath) || {};
  const credentials = {
    clientId: (typeof prev.clientId === 'string' && prev.clientId) || randomBytes(9).toString('base64url'),
    clientSecret: (typeof prev.clientSecret === 'string' && prev.clientSecret) || randomBytes(32).toString('base64url'),
    password: setting.password,
  };
  const credsChanged = prev.clientId !== credentials.clientId
    || prev.clientSecret !== credentials.clientSecret
    || prev.password !== credentials.password;
  if (credsChanged) {
    writeJsonAtomic(credPath, credentials, owner);
  } else {
    try { chmodSync(credPath, 0o600); } catch { /* best effort */ }
    chownToOwner(credPath, owner);
  }

  // data/mcps/<PJ>/: 子コンテナの /app。初回のみテンプレートから原子的に生成し、以後はユーザーが編集する
  if (!existsSync(mcpDir)) {
    const tmpMcpDir = join(config.mcpsDir, `.tmp-${name}-${process.pid}-${randomBytes(4).toString('hex')}`);
    try {
      cpSync(config.templateDir, tmpMcpDir, { recursive: true });
      chownRecursiveOwner(tmpMcpDir, owner);
      renameSync(tmpMcpDir, mcpDir);
      console.log(`[settings] ${name}: data/mcps/${name} をテンプレートから生成しました`);
    } catch (e) {
      try { rmSync(tmpMcpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw e;
    }
  } else {
    chownToOwner(mcpDir, owner);
  }

  return { name, setting, credentials, runDir, stateDir, logsDir, mcpDir, owner };
}

// 子コンテナの作り直し判定に使うハッシュ（設定・公開URL・実行環境・マウント構造が変わったら再作成）
export function configHash(name, setting, credentials, owner) {
  const effectiveOwner = owner || resolveWorkerOwner([config.runsDir, config.rootDir]);
  return createHash('sha256')
    .update(JSON.stringify({
      dataLayout: 'v2-state',
      displayName: setting.displayName,
      enabled: setting.enabled,
      dockerSocket: Boolean(setting.dockerSocket),
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      password: credentials.password,
      routingMode: config.routingMode,
      publicBase: publicBaseFor(name),
      workerOwner: `${effectiveOwner.uid}:${effectiveOwner.gid}`,
      workerPort: config.workerPort,
      workerImage: config.workerImage,
      tz: process.env.TZ || '',
      workerMemory: config.workerMemory,
      workerCpus: config.workerCpus,
      workerPidsLimit: config.workerPidsLimit,
    }))
    .digest('hex').slice(0, 12);
}

// JSON.stringify は YAML 1.2 のダブルクォート文字列としてそのまま安全（\ / " / 改行等を正しくエスケープ）
const yamlQuote = (s) => JSON.stringify(String(s));

// Gemini カスタムMCP への登録情報
export function writeConnectYaml(name, setting, credentials, owner) {
  const runDir = assertSafeChild(config.runsDir, name);
  const effectiveOwner = owner || resolveWorkerOwner([config.runsDir, config.rootDir]);
  const publicBase = publicBaseFor(name);
  const body = [
    '# Gemini カスタムMCP 登録情報（manager が自動生成。手編集しないでください）',
    `displayName: ${yamlQuote(setting.displayName)}`,
    `serverUrl: ${yamlQuote(`${publicBase}/mcp`)}`,
    `clientId: ${yamlQuote(credentials.clientId)}`,
    `clientSecret: ${yamlQuote(credentials.clientSecret)}`,
    `password: ${yamlQuote(credentials.password)}`,
    '',
  ].join('\n');
  const p = join(runDir, 'connect.yaml');
  let prev = null;
  try { prev = readFileSync(p, 'utf8'); } catch { /* new file */ }
  if (prev !== body) {
    writeFileAtomic(p, body, effectiveOwner, 0o600);
    console.log(`[settings] ${name}: data/runs/${name}/connect.yaml を更新しました`);
  } else {
    try { chmodSync(p, 0o600); } catch { /* best effort */ }
    chownToOwner(p, effectiveOwner);
  }
}
