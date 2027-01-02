'use strict';
/** 一键更新代码：云端提供 manifest + 文件下载（播放密钥鉴权），本地拉取覆盖并备份旧版。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');
const { proxyFetch } = require('./proxy-fetch');
const { APP_VERSION } = require('./version');
const { spawn } = require('child_process');

const ROOT = __dirname;
const FILES = [
  'server.js', 'config.js', 'category.js', 'db.js', 'logger.js', 'metadata.js', 'notify.js',
  'organize.js', 'pan115.js', 'pipeline.js', 'quality.js', 'resource-group.js',
  'search.js', 'link-check.js', 'strm.js', 'CHANGELOG.md', 'play-proxy.js', 'proxy-fetch.js', 'offline.js', 'manual-organize.js', 'paths.js', 'subtitle.js', 'tmdb.js', 'collector.js', 'plugin.js', 'update.js', 'version.js', 'PLUGIN.md',
  'public/app.js', 'public/style.css', 'public/index.html', 'public/vendor/artplayer.js', 'public/vendor/LICENSE'
];

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
/** 流式读取响应正文并限长（超限立即中断，不把整包读进内存再判断） */
async function readResponseCapped(resp, maxBytes, label) {
  const declared = Number(resp.headers && resp.headers.get && resp.headers.get('content-length'));
  if (declared > maxBytes) throw new Error((label || '文件') + ' 文件过大，已拒绝');
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* 忽略 */ }
        throw new Error((label || '文件') + ' 文件过大，已拒绝');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  if (typeof resp.arrayBuffer === 'function') {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > maxBytes) throw new Error((label || '文件') + ' 文件过大，已拒绝');
    return buf;
  }
  if (typeof resp.text === 'function') {
    const buf = Buffer.from(await resp.text(), 'utf8');
    if (buf.length > maxBytes) throw new Error((label || '文件') + ' 文件过大，已拒绝');
    return buf;
  }
  if (typeof resp.json === 'function') return Buffer.from(JSON.stringify(await resp.json()), 'utf8');
  throw new Error((label || '文件') + ' 响应正文不可读');
}
/** 更新清单允许下载的文件名（与 FILES 清单一致，含 CHANGELOG.md/PLUGIN.md） */
function isSafeUpdateName(n) {
  return /^[A-Za-z0-9._-]+\.js$/.test(n) || n === 'CHANGELOG.md' || n === 'PLUGIN.md'
    || (/^public\/[A-Za-z0-9._/-]+$/.test(n) && !n.includes('..'));
}

/** 给 GitHub raw 地址加时间戳防 CDN/代理缓存（新代码发布后清单不更新、提示无更新的常见原因） */
function cacheBust(url) {
  return url + (url.includes('?') ? '&' : '?') + 't=' + Date.now();
}
const NO_CACHE_HEADERS = { 'Cache-Control': 'no-cache', Pragma: 'no-cache' };

function manifest() {
  return FILES.filter(f => fs.existsSync(path.join(ROOT, f))).map(f => {
    const buf = fs.readFileSync(path.join(ROOT, f));
    return { name: f, size: buf.length, sha256: sha256(buf) };
  });
}

/** 解析 CHANGELOG.md：## 版本号 下的 - 条目 */
function parseChangelog(text) {
  const out = []; let cur = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^##\s+v?([0-9]+(?:\.[0-9]+)*)\s*$/);
    if (m) { cur = { version: m[1], items: [] }; out.push(cur); continue; }
    const it = line.match(/^[-*]\s+(.+)$/);
    if (it && cur) cur.items.push(it[1].trim());
  }
  return out;
}
function changelog() {
  try { return parseChangelog(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')); } catch { return []; }
}
/** 完整更新清单：版本号 + 更新日志 + 文件哈希 */
function manifestObject() {
  return { version: APP_VERSION, changelog: changelog(), files: manifest() };
}
function compareVersion(a, b) {
  const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
async function fetchManifest(source, key, opts) {
  const base = String(source || '').replace(/\/+$/, '');
  let baseUrl;
  try { baseUrl = new URL(base); } catch { throw new Error('请先在设置里填写更新源地址'); }
  const localHost = ['127.0.0.1', 'localhost'].includes(baseUrl.hostname);
  if (baseUrl.protocol !== 'https:' && !localHost) throw new Error('更新源必须使用 https 地址（防中间人替换代码）');
  const isGithubRaw = baseUrl.hostname === 'raw.githubusercontent.com';
  const headers = isGithubRaw ? { ...NO_CACHE_HEADERS } : { 'x-update-key': key || '' };
  const fetchImpl = (opts && opts.fetchImpl) || proxyFetch; // 走统一代理设置
  const manifestUrl = base + (isGithubRaw ? '/update-manifest.json' : '/api/update/manifest');
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetchImpl(isGithubRaw ? cacheBust(manifestUrl) : manifestUrl,
        { headers, redirect: isGithubRaw ? 'follow' : 'manual', signal: AbortSignal.timeout(60000), maxBytes: MAX_MANIFEST_BYTES });
      if (!resp.ok) throw new Error('更新源连接失败 HTTP ' + resp.status);
      // 正文读取纳入重试：读一半断流/超时可重试
      const buf = await readResponseCapped(resp, MAX_MANIFEST_BYTES, '更新清单');
      let data;
      try { data = JSON.parse(buf.toString('utf8')); } catch { throw new Error('更新清单格式不正确'); }
      if (!data || !Array.isArray(data.files)) throw new Error('更新清单格式不正确');
      return data;
    } catch (e) {
      lastErr = e;
      if (/^更新清单格式不正确$/.test(e.message) || attempt >= 2) break;
      await new Promise(r => setTimeout(r, (opts && opts.retryDelayMs) != null ? opts.retryDelayMs : 2000));
    }
  }
  if (/^更新源连接失败|^更新清单/.test(lastErr.message)) throw lastErr;
  const cause = lastErr.cause && (lastErr.cause.code || lastErr.cause.message) || lastErr.message;
  throw new Error('连不上更新源 ' + base + '（' + cause + '）');
}
/* 最近一次检查更新结果：必须先检查到新版本才能一键更新，后端 pull 据此校验防绕过 */
let lastCheck = null; // {at, source, hasUpdate, latestVersion, currentVersion}
const CHECK_VALID_MS = 30 * 60 * 1000; // 检查结果 30 分钟内有效，过期需重新检查
function getLastCheck() { return lastCheck ? { ...lastCheck } : null; }
function resetLastCheck() { lastCheck = null; }
/**
 * 一键更新前置校验：未检查 / 检查已过期 / 更新源变了 / 已是最新，一律拒绝并说明。
 * 返回 {ok:true} 或 {ok:false, error}。
 */
function assertCanUpdate(source, nowMs) {
  const now = nowMs == null ? Date.now() : nowMs;
  const src = String(source || '').replace(/\/+$/, '');
  if (!lastCheck) return { ok: false, error: '请先点「检查更新」，确认有新版本后再一键更新' };
  if (lastCheck.source !== src) return { ok: false, error: '更新源已变更，请重新检查更新，确认有新版本后再一键更新' };
  if (now - lastCheck.at > CHECK_VALID_MS) return { ok: false, error: '上次检查已过期，请重新检查更新，确认有新版本后再一键更新' };
  if (!lastCheck.hasUpdate) return { ok: false, error: '已是最新版本 v' + APP_VERSION + '，无需更新' };
  return { ok: true, latestVersion: lastCheck.latestVersion };
}

/** 只检查不下载：比对版本与文件哈希；结果记入 lastCheck 供 pull 校验 */
async function checkUpdate(source, key, opts) {
  const data = await fetchManifest(source, key, opts);
  const latestVersion = data.version || '';
  const local = {}; manifest().forEach(f => { local[f.name] = f.sha256; });
  const changed = data.files.filter(f => local[f.name] !== f.sha256).map(f => f.name);
  const hasUpdate = latestVersion ? compareVersion(latestVersion, APP_VERSION) > 0 : changed.length > 0;
  const log = Array.isArray(data.changelog) ? data.changelog : [];
  lastCheck = {
    at: Date.now(), source: String(source || '').replace(/\/+$/, ''),
    hasUpdate, latestVersion: latestVersion || APP_VERSION, currentVersion: APP_VERSION
  };
  return {
    currentVersion: APP_VERSION, latestVersion: latestVersion || APP_VERSION,
    hasUpdate, changedFiles: changed,
    changelog: hasUpdate ? log.filter(e => compareVersion(e.version, APP_VERSION) > 0) : log.slice(0, 1),
    message: hasUpdate ? '有新版本 v' + (latestVersion || '') + ' 可更新' : '已是最新版本 v' + APP_VERSION
  };
}

/* ---------- 更新进度状态（前端轮询 /api/update/status） ---------- */
let updateStatus = {
  state: 'idle', phase: '', message: '', current: 0, total: 0, file: '',
  percent: 0, updated: [], error: '', restarting: false,
  startedAt: 0, updatedAt: 0, finishedAt: 0
};
function setUpdateStatus(patch) {
  updateStatus = { ...updateStatus, ...patch, updatedAt: Date.now() };
  return getUpdateStatus();
}
function getUpdateStatus() {
  return { ...updateStatus, updated: [...(updateStatus.updated || [])] };
}
function resetUpdateStatus() {
  updateStatus = {
    state: 'idle', phase: '', message: '', current: 0, total: 0, file: '',
    percent: 0, updated: [], error: '', restarting: false,
    startedAt: 0, updatedAt: 0, finishedAt: 0
  };
  return getUpdateStatus();
}

/**
 * 后台启动更新并立即返回当前状态（防重复点击：进行中直接返回状态）。
 * opts.pullFn/onDone/onError 可注入供自检；onDone 返回 true 表示将自动重启。
 */
function startUpdate(source, key, opts) {
  const o = opts || {};
  if (updateStatus.state === 'running') return getUpdateStatus();
  setUpdateStatus({
    state: 'running', phase: 'checking', message: '正在检查更新…',
    current: 0, total: 0, file: '', percent: 5, updated: [], error: '',
    restarting: false, startedAt: Date.now(), finishedAt: 0
  });
  const pullFn = o.pullFn || pullUpdate;
  (async () => {
    try {
      const r = await pullFn(source, key, {
        onProgress: patch => { if (updateStatus.state === 'running') setUpdateStatus(patch); }
      });
      let restarting = false;
      if (o.onDone) restarting = !!(await o.onDone(r));
      setUpdateStatus({
        state: 'done', phase: restarting ? 'restarting' : 'done',
        message: restarting ? '更新完成，正在自动重启…' : (r.message || '更新完成'),
        current: (r.updated || []).length, total: (r.updated || []).length,
        file: '', percent: 100, updated: r.updated || [], restarting,
        finishedAt: Date.now()
      });
    } catch (e) {
      setUpdateStatus({
        state: 'error', phase: 'error', message: e.message, error: e.message,
        restarting: false, finishedAt: Date.now()
      });
      if (o.onError) { try { o.onError(e); } catch { /* 日志失败不影响状态 */ } }
    }
  })();
  return getUpdateStatus();
}

function readFile(name) {
  if (!FILES.includes(name)) return null;
  const abs = path.join(ROOT, name);
  return fs.existsSync(abs) ? fs.readFileSync(abs) : null;
}

/** 从更新源拉取与本地哈希不同的文件覆盖，旧版备份到 update-backup/时间戳/；写入中途失败回滚已写文件 */
async function pullUpdate(source, key, opts) {
  const progress = patch => { try { if (opts && opts.onProgress) opts.onProgress(patch); } catch { /* 进度回调不影响更新 */ } };
  const rootDir = (opts && opts.rootDir) || ROOT; // 自检注入临时目录
  const retryDelayMs = (opts && opts.retryDelayMs) != null ? opts.retryDelayMs : 3000;
  progress({ phase: 'checking', message: '正在检查更新…', percent: 5, current: 0, total: 0, file: '' });
  const base = String(source || '').replace(/\/+$/, '');
  let baseUrl;
  try { baseUrl = new URL(base); } catch { throw new Error('请先在设置里填写更新源地址（云端访问链接）'); }
  const isGithubRaw = baseUrl.hostname === 'raw.githubusercontent.com';
  // GitHub raw 走 CDN 缓存：清单与文件拉取都带时间戳 + no-cache 头，每次更新都拉最新
  const headers = isGithubRaw ? { ...NO_CACHE_HEADERS } : { 'x-update-key': key || '' };
  const fetchImpl = (opts && opts.fetchImpl) || proxyFetch; // 走统一代理设置
  let manifestJson;
  try {
    manifestJson = await fetchManifest(source, key, opts);
  } catch (e) {
    if (/连不上更新源/.test(e.message)) throw new Error(e.message + '，请确认地址填的是云端最新链接、本地网络能打开它');
    if (/更新源连接失败/.test(e.message)) throw new Error(e.message + '（链接可能已失效或密钥不一致）');
    throw new Error('更新源返回的清单格式不对');
  }
  // 严谨校验：清单带版本号时，必须是比当前更高的新版本才允许更新（防绕过检查直接 pull）
  const remoteVersion = manifestJson.version || '';
  if (remoteVersion && compareVersion(remoteVersion, APP_VERSION) <= 0) {
    throw new Error('已是最新版本 v' + APP_VERSION + '（更新源版本 v' + remoteVersion + '），无需更新');
  }
  const remote = manifestJson.files.filter(f => f && typeof f.name === 'string');
  progress({ phase: 'comparing', message: '正在比对文件清单…', percent: 10 });
  const local = new Map();
  for (const f of FILES) {
    const abs = path.join(rootDir, f);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) local.set(f, sha256(fs.readFileSync(abs)));
  }
  // 接受清单内全部安全路径（新模块不在本地旧清单里也要能拉，避免 server.js 先更新后缺模块）；用户已安装插件永不覆盖
  const changed = remote.filter(f => isSafeUpdateName(f.name) && local.get(f.name) !== f.sha256);
  if (!changed.length) {
    resetLastCheck(); // 本次检查结果已消费，下次更新需重新检查
    progress({ phase: 'done', message: '已是最新代码，无需更新', percent: 100, current: 0, total: 0 });
    return { updated: [], message: '已是最新代码，无需更新' };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(rootDir, 'update-backup', stamp);
  // 先全部下载校验，全部成功才落盘，避免新旧混合版本；正文读取与校验都在重试内
  const downloads = [];
  let downloadIndex = 0;
  for (const f of changed) {
    downloadIndex++;
    progress({
      phase: 'downloading', current: downloadIndex, total: changed.length, file: f.name,
      percent: Math.round(10 + (downloadIndex - 1) / changed.length * 70),
      message: '正在下载第 ' + downloadIndex + '/' + changed.length + ' 个文件：' + f.name
    });
    let buf = null, lastErr = null;
    for (let attempt = 0; attempt < 3 && !buf; attempt++) {
      try {
        const fileUrl = isGithubRaw ? base + '/' + f.name : base + '/api/update/file?name=' + encodeURIComponent(f.name);
        const r = await fetchImpl(isGithubRaw ? cacheBust(fileUrl) : fileUrl,
          { headers, redirect: isGithubRaw ? 'follow' : 'manual', signal: AbortSignal.timeout(120000), maxBytes: MAX_FILE_BYTES });
        if (!r.ok) throw new Error('下载 ' + f.name + ' 失败 HTTP ' + r.status);
        progress({
          phase: 'verifying', current: downloadIndex, total: changed.length, file: f.name,
          percent: Math.round(10 + downloadIndex / changed.length * 70),
          message: '正在校验第 ' + downloadIndex + '/' + changed.length + ' 个文件：' + f.name
        });
        const body = await readResponseCapped(r, MAX_FILE_BYTES, f.name);
        if (sha256(body) !== f.sha256) throw new Error(f.name + ' 校验失败，已中止（未改动任何文件）');
        buf = body;
      } catch (e) {
        lastErr = e;
        if (attempt < 2) {
          progress({
            phase: 'downloading', current: downloadIndex, total: changed.length, file: f.name,
            message: '下载 ' + f.name + ' 失败，正在重试（第 ' + (attempt + 2) + '/3 次）…'
          });
          await new Promise(r => setTimeout(r, retryDelayMs));
        }
      }
    }
    if (!buf) {
      if (/校验失败|文件过大/.test(lastErr && lastErr.message || '')) throw lastErr;
      throw new Error('下载 ' + f.name + ' 失败：' + (lastErr && lastErr.message) + '（可再点一次一键更新，已更新文件不会重复下载）');
    }
    downloads.push({ name: f.name, buf });
  }
  // 逐文件覆盖：先备份旧版；中途失败把已写文件逐个回滚（新文件删除、旧文件从备份恢复）并报告
  const written = []; // {name, abs, existed, bak}
  let writeIndex = 0;
  try {
    for (const { name, buf } of downloads) {
      writeIndex++;
      progress({
        phase: 'writing', current: writeIndex, total: downloads.length, file: name,
        percent: Math.round(85 + writeIndex / downloads.length * 13),
        message: '正在写入第 ' + writeIndex + '/' + downloads.length + ' 个文件：' + name
      });
      const abs = path.join(rootDir, name);
      const existed = fs.existsSync(abs) && fs.statSync(abs).isFile();
      const bak = path.join(backupDir, name);
      if (existed) {
        fs.mkdirSync(path.dirname(bak), { recursive: true });
        fs.copyFileSync(abs, bak);
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const tmp = abs + '.update-tmp-' + process.pid;
      try {
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, abs);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
        throw e;
      }
      written.push({ name, abs, existed, bak });
      logger.info('update', '代码已更新：' + name);
    }
  } catch (e) {
    const rollbackErrors = [];
    for (const w of [...written].reverse()) {
      try {
        if (w.existed) {
          const tmp = w.abs + '.rollback-tmp-' + process.pid;
          fs.copyFileSync(w.bak, tmp);
          fs.renameSync(tmp, w.abs);
        } else {
          fs.rmSync(w.abs, { force: true });
        }
      } catch (re) { rollbackErrors.push(w.name + '：' + re.message); }
    }
    const rolled = written.length - rollbackErrors.length;
    const msg = '写入更新文件失败：' + e.message + '；已回滚 ' + rolled + '/' + written.length + ' 个已写文件'
      + (rollbackErrors.length
        ? '，回滚失败 ' + rollbackErrors.length + ' 个（' + rollbackErrors.join('；') + '），请从 update-backup/' + stamp + ' 手动恢复'
        : '，代码保持更新前版本');
    logger.error('update', msg);
    progress({ phase: 'error', message: msg, file: '' });
    throw new Error(msg);
  }
  const updated = written.map(w => w.name);
  resetLastCheck(); // 本次检查结果已消费，下次更新需重新检查
  progress({ phase: 'done', message: '更新完成，正在自动重启…', percent: 100, current: updated.length, total: updated.length, file: '' });
  logger.info('update', '一键更新完成，共 ' + updated.length + ' 个文件，旧版备份在 update-backup/' + stamp);
  return { updated, message: '已更新 ' + updated.length + ' 个文件，正在自动重启…' };
}


/** 约定退出码：飞牛 cmd/main 托管循环见到 75 就重新拉起（更新重启） */
const RESTART_EXIT_CODE = 75;

/** 是否飞牛 fnOS 环境（cmd/main 注入 PAN115_DATA_DIR，fnOS 本身注入 TRIM_*） */
function isFnosEnv(e) {
  return !!(e.PAN115_DATA_DIR || e.TRIM_APPDEST || e.TRIM_PKGVAR || e.TRIM_DATA_SHARE_PATHS || e.TRIM_DATA_ACCESSIBLE_PATHS);
}

/**
 * 飞牛 pid 文件路径：优先环境变量，其次 TRIM_PKGVAR，最后按旧版目录约定
 * （DATA_DIR=${TRIM_PKGVAR}/data、PID_FILE=${TRIM_PKGVAR}/pan115.pid）推导。
 */
function derivePidFile(e) {
  if (e.PAN115_PID_FILE) return e.PAN115_PID_FILE;
  if (e.TRIM_PKGVAR) return path.join(e.TRIM_PKGVAR, 'pan115.pid');
  if (e.PAN115_DATA_DIR) return path.join(path.dirname(e.PAN115_DATA_DIR), 'pan115.pid');
  return null;
}

/**
 * 更新后自动重启决策（纯函数，供自检）：
 * - 无文件变化 / 已禁用 → 不重启
 * - 飞牛新版托管（cmd/main 循环，PAN115_SUPERVISED=1）→ 以退出码 75 退出，由托管循环拉起，
 *   新进程始终在应用中心 pid 记录内，不再 spawn 分离进程（否则应用中心显示未启用、端口被占）
 * - systemd 托管（INVOCATION_ID 存在）→ 直接退出，靠 systemd Restart 拉起，避免双进程
 * - 飞牛旧版（无托管循环）/ 本地（如 start.bat）→ spawn 分离子进程后父进程退出；
 *   飞牛旧版 spawn 后回写 pid 文件，应用中心状态/stop 仍对得上新进程
 */
function decideRestart(updated, env) {
  const e = env || process.env;
  if (!updated || !updated.length) return { restart: false, mode: null, reason: 'no-changes' };
  if (e.PAN115_NO_AUTO_RESTART === '1') return { restart: false, mode: null, reason: 'disabled' };
  if (e.PAN115_SUPERVISED === '1') return { restart: true, mode: 'supervised', reason: 'fnos-supervisor' };
  if (e.INVOCATION_ID) return { restart: true, mode: 'systemd', reason: 'systemd' };
  if (isFnosEnv(e)) return { restart: true, mode: 'spawn', reason: 'fnos-legacy' };
  return { restart: true, mode: 'spawn', reason: 'local' };
}

let restartScheduled = false;
/**
 * 延迟自动重启。opts 可注入 spawnFn/exitFn/env/delayMs 供自检 mock。
 * 返回决策对象；真正重启在 delayMs（默认 1 秒，给更新接口响应留出时间）后执行。
 */
function scheduleRestart(updated, opts) {
  const o = opts || {};
  const decision = decideRestart(updated, o.env);
  if (!decision.restart) return decision;
  if (restartScheduled && !o.force) return { ...decision, restart: false, reason: 'already-scheduled' };
  restartScheduled = true;
  const delayMs = o.delayMs == null ? 1000 : o.delayMs;
  const exitFn = o.exitFn || (code => process.exit(code));
  const log = o.logger || logger;
  const modeLabel = decision.mode === 'supervised' ? '飞牛应用中心托管拉起'
    : decision.mode === 'systemd' ? 'systemd 拉起' : '本地拉起新进程';
  log.info('update', '更新完成，' + Math.round(delayMs / 100) / 10 + ' 秒后自动重启（' + modeLabel + '）');
  setTimeout(() => {
    try { if (typeof logger.flush === 'function') logger.flush(true); } catch { /* 忽略 */ }
    if (decision.mode === 'supervised') {
      log.info('update', '自动重启：以退出码 ' + RESTART_EXIT_CODE + ' 退出，等待飞牛托管循环拉起');
      exitFn(RESTART_EXIT_CODE);
      return;
    }
    if (decision.mode === 'systemd') {
      log.info('update', '自动重启：退出进程，等待 systemd 拉起');
      exitFn(0);
      return;
    }
    try {
      const spawnFn = o.spawnFn || spawn;
      const env = { ...(o.env || process.env) };
      // 飞牛旧版无托管循环：把 pid 文件路径传给新进程，后续更新继续回写
      const pidFile = derivePidFile(env);
      if (pidFile && !env.PAN115_PID_FILE) env.PAN115_PID_FILE = pidFile;
      const child = spawnFn(process.execPath, [path.join(ROOT, 'server.js')], {
        cwd: ROOT,
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      if (child && typeof child.unref === 'function') child.unref();
      // 回写 pid 文件：应用中心 status/stop 对准新进程，不再显示未启用/端口被占
      if (pidFile && child && child.pid) {
        try {
          fs.writeFileSync(pidFile, String(child.pid) + '\n');
          log.info('update', '自动重启：已更新 pid 文件（新进程 pid ' + child.pid + '）');
        } catch (e) {
          log.warn('update', '自动重启：pid 文件回写失败（' + e.message + '），应用中心状态可能对不上');
        }
      }
      log.info('update', '自动重启：已拉起新进程，旧进程退出');
    } catch (e) {
      restartScheduled = false;
      log.error('update', '自动重启失败（拉起新进程出错），请手动重启：' + e.message);
      return;
    }
    setTimeout(() => { try { logger.flush(true); } catch { /* 忽略 */ } exitFn(0); }, o.exitDelayMs == null ? 200 : o.exitDelayMs);
  }, delayMs);
  return decision;
}

module.exports = { manifest, manifestObject, parseChangelog, changelog, compareVersion, checkUpdate, fetchManifest, readFile, pullUpdate, startUpdate, getUpdateStatus, resetUpdateStatus, FILES, decideRestart, scheduleRestart, RESTART_EXIT_CODE, derivePidFile, cacheBust, isSafeUpdateName, readResponseCapped, assertCanUpdate, getLastCheck, resetLastCheck, CHECK_VALID_MS };
