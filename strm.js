'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const db = require('./db');
const logger = require('./logger');

function strmRoot() {
  return require('./paths').ensureStrmDir(config.get().strm && config.get().strm.outputDir);
}
const STRM_ROOT = require('./paths').strmDir;
fs.mkdirSync(STRM_ROOT, { recursive: true });

/** 预检 STRM 输出目录可写（建目录+写探针文件），本地文件系统错误原样抛（带 code） */
function assertWritable() {
  const root = strmRoot();
  const probe = path.join(root, '.pan115-write-test-' + process.pid);
  try { fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe); }
  catch (e) { e.localFs = true; throw e; }
  return root;
}

function playKey() { return crypto.randomBytes(12).toString('base64url'); }

/**
 * 为已落位文件生成 STRM：写本地 .strm 文件 + 落库。
 * actions: organize 计划动作（含 fileId/pickcode/toName/relDir/season/episode/subtitle）
 * origin: 对外地址（config.publicBaseUrl 优先，否则订阅请求时的 Host）
 */
function generateStrm(title, subscriptionId, actions, origin) {
  const base = (config.get().publicBaseUrl || origin || 'http://127.0.0.1:3200').replace(/\/$/, '');
  if (/\/\/(localhost|127\.0\.0\.1)(:|$)/.test(base)) {
    logger.warn('strm', 'STRM 播放地址是本机地址（' + base + '），外部播放器可能打不开；请在设置填对外访问地址或从对外链接访问后重新处理');
  }
  const made = [];
  const seenPath = new Set();
  for (const a of actions) {
    if (a.subtitle) continue;
    const rp = a.relDir + '/' + a.toName.replace(/\.[^.]+$/, '.strm');
    if (seenPath.has(rp)) continue;
    seenPath.add(rp);
    const key = config.get().playKey || playKey();
    const relPath = a.relDir + '/' + a.toName.replace(/\.[^.]+$/, '.strm');
    const id = db.addStrmFile({
      titleId: title.id, subscriptionId, fileId: a.fileId, pickcode: a.pickcode || '',
      fileName: a.toName, relPath, playKey: key, season: a.season, episode: a.episode
    });
    const abs = path.join(strmRoot(), relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, base + '/play/' + id + '?k=' + key + '\n');
    made.push({ id, relPath, fileName: a.toName, season: a.season, episode: a.episode });
  }
  if (made.length) logger.info('strm', '生成 ' + made.length + ' 个 STRM：《' + title.title + '》', made.map(m => m.relPath));
  return made;
}

/** 删除指定的旧 STRM 记录；若路径已被新 STRM 复用则保留文件本体 */
function removeStrmRecords(records, keepPaths) {
  const keep = keepPaths || new Set();
  for (const f of records || []) {
    if (!keep.has(f.relPath)) { try { fs.unlinkSync(path.join(strmRoot(), f.relPath)); } catch { /* 已不存在 */ } }
    db.deleteStrmFile(f.id);
  }
}

function removeStrmFiles(titleId) {
  for (const f of db.listStrmFiles(titleId)) {
    try { fs.unlinkSync(path.join(strmRoot(), f.relPath)); } catch { /* 已不存在 */ }
  }
  db.deleteStrmFiles(titleId);
}

const SUBTITLE_EXTS = ['srt', 'ass', 'vtt'];
/** STRM 同目录全部同名字幕（base.chs.srt / base.cht.ass 等）；路径穿越防护：结果必须在 STRM 根目录内 */
function findSubtitleFiles(relPath) {
  const root = path.resolve(strmRoot());
  const abs = path.resolve(root, String(relPath || ''));
  if (!(abs === root || abs.startsWith(root + path.sep))) return [];
  const dir = path.dirname(abs);
  const base = path.basename(abs).replace(/\.strm$/i, '');
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter(n => n.startsWith(base + '.') && SUBTITLE_EXTS.includes(path.extname(n).slice(1).toLowerCase()))
    .sort((a, b) => SUBTITLE_EXTS.indexOf(path.extname(a).slice(1).toLowerCase()) - SUBTITLE_EXTS.indexOf(path.extname(b).slice(1).toLowerCase()) || a.localeCompare(b))
    .map(hit => {
      const subAbs = path.resolve(dir, hit);
      if (!subAbs.startsWith(root + path.sep)) return null;
      return { abs: subAbs, name: hit, ext: path.extname(hit).slice(1).toLowerCase() };
    }).filter(Boolean);
}
function findSubtitleFile(relPath) { return findSubtitleFiles(relPath)[0] || null; }
/** 给前端的 STRM 形状：含播放地址与字幕信息（仅登录接口下发） */
function publicStrmFile(f) {
  const key = f.playKey || config.get().playKey || '';
  const subs = findSubtitleFiles(f.relPath).map(sub => ({
    url: '/api/strm-subtitle?id=' + f.id + '&name=' + encodeURIComponent(sub.name), type: sub.ext, name: sub.name
  }));
  return {
    id: f.id, fileName: f.fileName, relPath: f.relPath, season: f.season, episode: f.episode,
    playUrl: '/play/' + f.id + (key ? '?k=' + encodeURIComponent(key) : ''),
    subtitle: subs[0] || null, subtitles: subs
  };
}

module.exports = { assertWritable, generateStrm, removeStrmFiles, removeStrmRecords, STRM_ROOT, strmRoot, playKey, findSubtitleFile, findSubtitleFiles, publicStrmFile };
