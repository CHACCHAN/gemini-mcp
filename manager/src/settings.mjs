import { randomBytes, createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync,
  cpSync, chmodSync, statSync, chownSync, renameSync, rmSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { config, isValidProjectName, publicBaseFor } from './config.mjs';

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

// 0o600 + 所有者変更を一時ファイルで完了させてから rename で原子的に差し替える
function writeFileAtomic(targetPath, content, refDir, mode = 0o600) {
  const tmp = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode });
    chmodSync(tmp, mode);
    chownToDirOwner(tmp, refDir);
    renameSync(tmp, targetPath);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

const writeJsonAtomic = (p, obj, refDir) => {
  writeFileAtomic(p, JSON.stringify(obj, null, 2) + '\n', refDir, 0o600);
};

function sanitizeDisplayName(val, fallback) {
  const clean = String(val ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
  return clean || fallback;
}

// manager は root で動くため、bind mount 先に作るファイルは「ホスト側が所有する
// 既存ディレクトリ」の所有者に合わせる（自分で作ったディレクトリを参照すると root のままになる）
export function chownToDirOwner(p, refDir) {
  let st;
  try { st = statSync(refDir); } catch { return; }
  try { chownSync(p, st.uid, st.gid); } catch { /* best effort */ }
}

function chownRecursive(p, refDir) {
  let st;
  try { st = statSync(refDir); } catch { return; }
  const walk = (target) => {
    try { chownSync(target, st.uid, st.gid); } catch { /* best effort */ }
    let entries = [];
    try { entries = readdirSync(target, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue; // シンボリックリンク先を chown しない
      const full = join(target, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else {
        try { chownSync(full, st.uid, st.gid); } catch { /* best effort */ }
      }
    }
  };
  walk(p);
}

// mounts/ 直下のディレクトリ＝対象プロジェクト候補（ドットファイル・予約名・不正名は除外）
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
  const runDir = assertSafeChild(config.runsDir, name);
  const mcpDir = assertSafeChild(config.mcpsDir, name);

  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  try { chmodSync(runDir, 0o700); } catch { /* best effort */ }
  chownToDirOwner(runDir, config.runsDir);

  // setting.json: ユーザーが編集する設定。初回（ENOENT）のみ manager が自動生成する
  const settingPath = join(runDir, 'setting.json');
  let setting = readJsonStrict(settingPath);
  if (!setting) {
    setting = {
      displayName: name,
      password: randomBytes(18).toString('base64url'),
      enabled: true,
    };
    writeJsonAtomic(settingPath, setting, config.runsDir);
    console.log(`[settings] ${name}: runs/${name}/setting.json を自動生成しました`);
  } else {
    let dirty = false;
    if (typeof setting.enabled !== 'boolean') setting.enabled = true;
    setting.displayName = sanitizeDisplayName(setting.displayName, name);
    if (typeof setting.password !== 'string' || !setting.password) {
      setting.password = randomBytes(18).toString('base64url');
      dirty = true;
    }
    if (dirty) {
      writeJsonAtomic(settingPath, setting, config.runsDir);
    } else {
      try { chmodSync(settingPath, 0o600); } catch { /* best effort */ }
      chownToDirOwner(settingPath, config.runsDir);
    }
  }

  // credentials.json: 子コンテナの OAuth ゲートが読む。
  // clientId/clientSecret は保持し、password は setting.json に同期する
  const credPath = join(runDir, 'credentials.json');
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
    writeJsonAtomic(credPath, credentials, config.runsDir);
  } else {
    try { chmodSync(credPath, 0o600); } catch { /* best effort */ }
    chownToDirOwner(credPath, config.runsDir);
  }

  // mcps/<PJ>/: 子コンテナの /app。初回のみテンプレートから原子的に生成し、以後はユーザーが編集する
  if (!existsSync(mcpDir)) {
    const tmpMcpDir = join(config.mcpsDir, `.tmp-${name}-${process.pid}-${randomBytes(4).toString('hex')}`);
    try {
      cpSync(config.templateDir, tmpMcpDir, { recursive: true });
      chownRecursive(tmpMcpDir, config.mcpsDir);
      renameSync(tmpMcpDir, mcpDir);
      console.log(`[settings] ${name}: mcps/${name} をテンプレートから生成しました`);
    } catch (e) {
      try { rmSync(tmpMcpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw e;
    }
  }

  return { name, setting, credentials, runDir, mcpDir };
}

// 子コンテナの作り直し判定に使うハッシュ（設定・公開URL・実行環境が変わったら再作成）
export function configHash(name, setting, credentials) {
  return createHash('sha256')
    .update(JSON.stringify({
      displayName: setting.displayName,
      enabled: setting.enabled,
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      password: credentials.password,
      publicBase: publicBaseFor(name),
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
export function writeConnectYaml(name, setting, credentials) {
  const runDir = assertSafeChild(config.runsDir, name);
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
    writeFileAtomic(p, body, config.runsDir, 0o600);
    console.log(`[settings] ${name}: runs/${name}/connect.yaml を更新しました`);
  } else {
    try { chmodSync(p, 0o600); } catch { /* best effort */ }
    chownToDirOwner(p, config.runsDir);
  }
}
