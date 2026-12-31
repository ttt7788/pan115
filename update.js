'use strict';
/** 一键更新代码：云端提供 manifest + 文件下载（播放密钥鉴权），本地拉取覆盖并备份旧版。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');
const { spawn } = require('child_process');

const ROOT = __dirname;
const FILES = [
  'server.js', 'config.js', 'db.js', 'logger.js', 'metadata.js', 'notify.js',
  'organize.js', 'pan115.js', 'pipeline.js', 'quality.js', 'resource-group.js',
  'search.js', 'strm.js', 'proxy-fetch.js', 'offline.js', 'manual-organize.js', 'subtitle.js', 'tmdb.js', 'update.js',
  'public/app.js', 'public/style.css', 'public/index.html', 'public/vendor/artplayer.js', 'public/vendor/LICENSE'
];

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function manifest() {
  return FILES.filter(f => fs.existsSync(path.join(ROOT, f))).map(f => {
    const buf = fs.readFileSync(path.join(ROOT, f));
    return { name: f, size: buf.length, sha256: sha256(buf) };
  });
}

function readFile(name) {
  if (!FILES.includes(name)) return null;
  const abs = path.join(ROOT, name);
  return fs.existsSync(abs) ? fs.readFileSync(abs) : null;
}

/** 从更新源拉取与本地哈希不同的文件覆盖，旧版备份到 update-backup/时间戳/ */
async function pullUpdate(source, key) {
  const base = String(source || '').replace(/\/+$/, '');
  let baseUrl;
  try { baseUrl = new URL(base); } catch { throw new Error('请先在设置里填写更新源地址（云端访问链接）'); }
  const localHost = ['127.0.0.1', 'localhost'].includes(baseUrl.hostname);
  if (baseUrl.protocol !== 'https:' && !localHost) throw new Error('更新源必须使用 https 地址（防中间人替换代码）');
  const isGithubRaw = baseUrl.hostname === 'raw.githubusercontent.com';
  const headers = isGithubRaw ? {} : { 'x-update-key': key || '' };
  let mResp;
  try {
    mResp = await fetch(base + (isGithubRaw ? '/update-manifest.json' : '/api/update/manifest'),
      { headers, redirect: isGithubRaw ? 'follow' : 'manual', signal: AbortSignal.timeout(60000) });
  } catch (e) {
    const cause = e.cause && (e.cause.code || e.cause.message) || e.message;
    throw new Error('连不上更新源 ' + base + '（' + cause + '），请确认地址填的是云端最新链接、本地网络能打开它');
  }
  if (!mResp.ok) throw new Error('更新源连接失败 HTTP ' + mResp.status + '（链接可能已失效或密钥不一致）');
  const manifestJson = await mResp.json().catch(() => null);
  const remote = manifestJson && Array.isArray(manifestJson.files) ? manifestJson.files.filter(f => f && typeof f.name === 'string') : null;
  if (!remote) throw new Error('更新源返回的清单格式不对');
  const local = new Map(manifest().map(f => [f.name, f.sha256]));
  // 接受清单内全部安全路径（新模块不在本地旧清单里也要能拉，避免 server.js 先更新后缺模块）
  const safeName = n => /^[A-Za-z0-9._-]+\.js$/.test(n) || /^public\/[A-Za-z0-9._/-]+$/.test(n) && !n.includes('..');
  const changed = remote.filter(f => safeName(f.name) && local.get(f.name) !== f.sha256);
  if (!changed.length) return { updated: [], message: '已是最新代码，无需更新' };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(ROOT, 'update-backup', stamp);
  // 先全部下载校验，全部成功才落盘，避免新旧混合版本
  const downloads = [];
  for (const f of changed) {
    let resp = null, lastErr = null;
    for (let attempt = 0; attempt < 3 && !resp; attempt++) {
      try {
        const r = await fetch(isGithubRaw ? base + '/' + f.name : base + '/api/update/file?name=' + encodeURIComponent(f.name),
          { headers, redirect: isGithubRaw ? 'follow' : 'manual', signal: AbortSignal.timeout(120000) });
        if (!r.ok) throw new Error('下载 ' + f.name + ' 失败 HTTP ' + r.status);
        resp = r;
      } catch (e) {
        lastErr = e;
        if (attempt < 2) await new Promise(r => setTimeout(r, 3000));
      }
    }
    if (!resp) throw new Error('下载 ' + f.name + ' 失败：' + (lastErr && lastErr.message) + '（可再点一次一键更新，已更新文件不会重复下载）');
    if (Number(resp.headers.get('content-length')) > 2 * 1024 * 1024) throw new Error(f.name + ' 文件过大，已拒绝');
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > 2 * 1024 * 1024) throw new Error(f.name + ' 文件过大，已拒绝');
    if (sha256(buf) !== f.sha256) throw new Error(f.name + ' 校验失败，已中止（未改动任何文件）');
    downloads.push({ name: f.name, buf });
  }
  const updated = [];
  for (const { name, buf } of downloads) {
    const f = { name };
    const abs = path.join(ROOT, f.name);
    if (fs.existsSync(abs)) {
      const bak = path.join(backupDir, f.name);
      fs.mkdirSync(path.dirname(bak), { recursive: true });
      fs.copyFileSync(abs, bak);
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = abs + '.update-tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, abs);
    updated.push(f.name);
    logger.info('update', '代码已更新：' + f.name);
  }
  logger.info('update', '一键更新完成，共 ' + updated.length + ' 个文件，旧版备份在 update-backup/' + stamp);
  return { updated, message: '已更新 ' + updated.length + ' 个文件，正在自动重启…' };
}


/**
 * 更新后自动重启决策（纯函数，供自检）：
 * - 无文件变化 / 已禁用 → 不重启
 * - systemd 托管（INVOCATION_ID 存在）→ 直接退出，靠 systemd Restart 拉起，避免双进程
 * - 本地（如 start.bat）→ spawn 分离子进程后父进程退出
 */
function decideRestart(updated, env) {
  const e = env || process.env;
  if (!updated || !updated.length) return { restart: false, mode: null, reason: 'no-changes' };
  if (e.PAN115_NO_AUTO_RESTART === '1') return { restart: false, mode: null, reason: 'disabled' };
  if (e.INVOCATION_ID) return { restart: true, mode: 'systemd', reason: 'systemd' };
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
  log.info('update', '更新完成，' + Math.round(delayMs / 100) / 10 + ' 秒后自动重启（'
    + (decision.mode === 'systemd' ? 'systemd 拉起' : '本地拉起新进程') + '）');
  setTimeout(() => {
    if (decision.mode === 'systemd') {
      log.info('update', '自动重启：退出进程，等待 systemd 拉起');
      exitFn(0);
      return;
    }
    try {
      const spawnFn = o.spawnFn || spawn;
      const child = spawnFn(process.execPath, [path.join(ROOT, 'server.js')], {
        cwd: ROOT,
        env: o.env || process.env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      if (child && typeof child.unref === 'function') child.unref();
      log.info('update', '自动重启：已拉起新进程，旧进程退出');
    } catch (e) {
      restartScheduled = false;
      log.error('update', '自动重启失败（拉起新进程出错），请手动重启：' + e.message);
      return;
    }
    setTimeout(() => exitFn(0), o.exitDelayMs == null ? 200 : o.exitDelayMs);
  }, delayMs);
  return decision;
}

module.exports = { manifest, readFile, pullUpdate, FILES, decideRestart, scheduleRestart };
