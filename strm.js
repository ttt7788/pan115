'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const db = require('./db');
const logger = require('./logger');
const quality = require('./quality');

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

/** 原文件扩展名（小写，无点）；无扩展名回退 mkv——飞牛影视等播放器靠 URL 扩展名识别容器 */
function extOf(fileName) {
  const m = String(fileName || '').match(/\.([A-Za-z0-9]{2,5})$/);
  return m ? m[1].toLowerCase() : 'mkv';
}
/**
 * 播放路径（与常见 STRM 服务同风格，飞牛影视识别更友好）：
 * /d/<id>-<播放密钥>.<原扩展名>?/<原文件名>
 */
function playPath(id, fileName, key) {
  const name = String(fileName || ('video.' + extOf(fileName)));
  return '/d/' + id + (key ? '-' + encodeURIComponent(key) : '') + '.' + extOf(name)
    + '?/' + encodeURIComponent(name);
}
/** 解析播放路径段：新格式 <id>-<密钥>.<ext> 或旧格式 <id>[.<ext>]；返回 {id, key} 或 null */
function parsePlaySegment(seg) {
  const s = String(seg || '');
  let m = s.match(/^(\d+)-(.+)\.([A-Za-z0-9]{2,5})$/);
  if (m) {
    let key = m[2];
    try { key = decodeURIComponent(key); } catch { /* 原样 */ }
    return { id: Number(m[1]), key };
  }
  m = s.match(/^(\d+)(?:\.[A-Za-z0-9]+)?$/);
  if (m) return { id: Number(m[1]), key: '' };
  return null;
}

/** 画质标记（飞牛影视靠文件名识别版本）：2160p.WEB-DL.H265.DV.Atmos，无 HDR 标注时显式 SDR */
function qualityTags(name) {
  const q = quality.parseQuality(String(name || ''), '', config.get().wash).detail;
  const res = (q.resolution.label || '').replace(/（.*）$/, '');
  const codec = { 'H.265': 'H265', 'H.264': 'H264', '旧编码': '' }[q.codec.label] ?? q.codec.label;
  let audio = q.audio.label || '';
  if (audio === '音频') audio = '';
  audio = audio.replace(/^EAC3\s*/, 'DDP').replace(/^AC3\s*/, 'DD').replace(/\s+/g, '');
  const hdr = q.hdr.label || (res ? 'SDR' : '');
  return [res, q.source.label, codec, hdr, audio].filter(Boolean);
}
function sanitizeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim();
}
/**
 * STRM 文件名：片名-年份[.SxxExx].画质标记.strm
 * 如 饥饿游戏：收获日出-2026.2160p.WEB-DL.H265.DV.Atmos.strm
 * 画质从原文件名解析；无画质信息时回退落位文件名。
 */
function strmFileName(title, a) {
  const src = (a && (a.fromName || a.fileName)) || '';
  const tags = qualityTags(src + ' ' + ((a && a.toName) || ''));
  const ep = a && a.episode ? '.S' + String(a.season || 1).padStart(2, '0') + 'E' + String(a.episode).padStart(2, '0') : '';
  if (!tags.length && !(title && title.title) && a && a.toName) return a.toName.replace(/\.[^.]+$/, '.strm');
  const base = sanitizeName(title && title.title) + (title && title.year ? '-' + title.year : '') + ep;
  return base + (tags.length ? '.' + tags.join('.') : '') + '.strm';
}
/** 同目录同名冲突加序号：name.strm -> name-2.strm */
function uniqueRelPath(relDir, fileName, taken) {
  let rel = relDir + '/' + fileName;
  for (let n = 2; taken.has(rel); n++) rel = relDir + '/' + fileName.replace(/\.strm$/i, '-' + n + '.strm');
  taken.add(rel);
  return rel;
}
/** 播放 URL 里的文件名与 STRM 同名（带画质），扩展名用原容器 */
function playNameOf(relPath, fileName) {
  const base = String(relPath || '').split('/').pop().replace(/\.strm$/i, '');
  return base ? base + '.' + extOf(fileName) : fileName;
}

function isLocalBase(base) { return /\/\/(localhost|127\.0\.0\.1)(:|$)/.test(base || ''); }
function warnIfLocalBase(base) {
  if (!config.get().publicBaseUrl && isLocalBase(base)) {
    logger.warn('strm', 'STRM 播放地址是本机地址（' + base + '），飞牛影视等外部播放器打不开；请在设置→STRM 填对外访问地址（NAS 局域网地址如 http://192.168.x.x:3200），然后点「重写全部 STRM 地址」');
  }
}

/**
 * 为已落位文件生成 STRM：写本地 .strm 文件 + 落库。
 * actions: organize 计划动作（含 fileId/pickcode/toName/relDir/season/episode/subtitle）
 * origin: 对外地址（config.publicBaseUrl 优先，否则订阅请求时的 Host）
 */
function generateStrm(title, subscriptionId, actions, origin) {
  const base = (config.get().publicBaseUrl || origin || 'http://127.0.0.1:3200').replace(/\/$/, '');
  warnIfLocalBase(base);
  const made = [];
  const seenPath = new Set();
  for (const a of actions) {
    if (a.subtitle) continue;
    const key = config.get().playKey || playKey();
    const relPath = uniqueRelPath(a.relDir, strmFileName(title, a), seenPath);
    const id = db.addStrmFile({
      titleId: title.id, subscriptionId, fileId: a.fileId, pickcode: a.pickcode || '',
      fileName: a.toName, relPath, playKey: key, season: a.season, episode: a.episode
    });
    const abs = path.join(strmRoot(), relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, base + playPath(id, playNameOf(relPath, a.toName), key) + '\n');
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


/**
 * 删除一批 STRM 记录对应的本地文件：.strm 本体、同名 .nfo、同目录字幕，
 * 以及片名目录海报/背景/NFO/季海报（keepRecords 仍在用同目录时保留共享元数据）。
 * 只删 records 关联文件，路径穿越防护；返回 {deleted:[相对路径], missing:[], failed:[{path,error}]}
 */
function removeLocalFilesForRecords(records, keepRecords) {
  const root = path.resolve(strmRoot());
  const keep = keepRecords || [];
  const titleDirOf = rel => String(rel || '').split('/').slice(0, -1).slice(0, 3).join('/');
  const fileDirOf = rel => String(rel || '').split('/').slice(0, -1).join('/');
  const keepTitleDirs = new Set(keep.map(f => titleDirOf(f.relPath)));
  const keepSeasonDirs = new Set(keep.map(f => fileDirOf(f.relPath)));
  const targets = new Set();
  for (const f of records || []) {
    if (!f.relPath) continue;
    targets.add(f.relPath);
    targets.add(f.relPath.replace(/\.strm$/i, '.nfo'));
    for (const sub of findSubtitleFiles(f.relPath)) {
      targets.add(path.posix.join(fileDirOf(f.relPath), sub.name));
    }
    const td = titleDirOf(f.relPath);
    if (td && !keepTitleDirs.has(td)) {
      for (const name of ['poster.jpg', 'fanart.jpg', 'movie.nfo', 'tvshow.nfo']) targets.add(td + '/' + name);
      const season = Number(f.season) || 0;
      if (season) targets.add(td + '/season' + String(season).padStart(2, '0') + '-poster.jpg');
    }
    const fd = fileDirOf(f.relPath);
    if (fd && fd !== td && !keepSeasonDirs.has(fd)) targets.add(fd + '/poster.jpg');
  }
  const deleted = [], missing = [], failed = [];
  const dirs = new Set();
  for (const rel of targets) {
    const abs = path.resolve(root, rel);
    if (!(abs.startsWith(root + path.sep))) { failed.push({ path: rel, error: '路径不在 STRM 目录内' }); continue; }
    dirs.add(path.dirname(abs));
    try { fs.unlinkSync(abs); deleted.push(rel); }
    catch (e) {
      if (e.code === 'ENOENT') missing.push(rel);
      else failed.push({ path: rel, error: e.message });
    }
  }
  // 清理变空的目录（由深到浅，不删 STRM 根目录）
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    let cur = dir;
    while (cur.startsWith(root + path.sep)) {
      try { fs.rmdirSync(cur); } catch { break; }
      cur = path.dirname(cur);
    }
  }
  return { deleted, missing, failed };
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
    playUrl: playPath(f.id, playNameOf(f.relPath, f.fileName), key),
    subtitle: subs[0] || null, subtitles: subs
  };
}

/** 按当前对外地址批量重写全部存量 .strm，并按画质命名重命名（字幕/NFO 同步改名）；返回 {total, ok, failed, renamed, base} */
function rewriteAllStrm(origin) {
  const base = (config.get().publicBaseUrl || origin || 'http://127.0.0.1:3200').replace(/\/$/, '');
  warnIfLocalBase(base);
  const root = path.resolve(strmRoot());
  const files = db.listAllStrmFiles();
  const taken = new Set();
  let ok = 0, failed = 0, renamed = 0;
  for (const f of files) {
    try {
      const oldAbs = path.resolve(root, String(f.relPath || ''));
      if (!oldAbs.startsWith(root + path.sep)) throw new Error('路径不在 STRM 目录内');
      const relDir = String(f.relPath).split('/').slice(0, -1).join('/');
      const title = db.getTitle ? db.getTitle(f.titleId) : null;
      const wanted = strmFileName(title || { title: String(f.fileName || '').replace(/\.[^.]+$/, '') },
        { fromName: f.fileName, toName: f.fileName, season: f.season, episode: f.episode });
      const relPath = uniqueRelPath(relDir, wanted, taken);
      const abs = path.resolve(root, relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      if (relPath !== f.relPath) {
        // 同名 .nfo 与字幕先改名，再改 .strm 本体，最后更新数据库
        const oldBase = f.relPath.replace(/\.strm$/i, '');
        const newBase = relPath.replace(/\.strm$/i, '');
        const sidecars = [oldBase + '.nfo',
          ...findSubtitleFiles(f.relPath).map(sub => relDir + '/' + sub.name)];
        for (const side of sidecars) {
          const sideAbs = path.resolve(root, side);
          if (!fs.existsSync(sideAbs)) continue;
          const target = path.resolve(root, newBase + side.slice(oldBase.length));
          if (!fs.existsSync(target)) fs.renameSync(sideAbs, target);
        }
        if (fs.existsSync(oldAbs)) fs.renameSync(oldAbs, abs);
        db.updateStrmRelPath(f.id, relPath);
        renamed++;
      }
      const key = f.playKey || config.get().playKey || '';
      fs.writeFileSync(abs, base + playPath(f.id, playNameOf(relPath, f.fileName), key) + '\n');
      ok++;
    } catch (e) {
      failed++;
      logger.warn('strm', '重写 STRM 失败（' + f.relPath + '）：' + e.message);
    }
  }
  logger.info('strm', '重写全部 STRM 地址：共 ' + files.length + ' 个，成功 ' + ok + '，失败 ' + failed + '，按画质重命名 ' + renamed + ' 个，对外地址 ' + base);
  return { total: files.length, ok, failed, renamed, base };
}

module.exports = { assertWritable, generateStrm, removeStrmFiles, removeStrmRecords, removeLocalFilesForRecords, STRM_ROOT, strmRoot, playKey, findSubtitleFile, findSubtitleFiles, publicStrmFile, extOf, playPath, parsePlaySegment, rewriteAllStrm, strmFileName, qualityTags };
