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

/**
 * STRM 根目录内安全路径：词法穿越（../、绝对路径）与符号链接目录逃逸都拒绝。
 * 返回绝对路径或 null。删除/写入/查找字幕统一走这里。
 */
function safeAbs(relPath, rootIn) {
  const root = path.resolve(rootIn || strmRoot());
  const rel = String(relPath || '');
  if (!rel || rel.includes('\0')) return null;
  const abs = path.resolve(root, rel);
  if (!(abs === root || abs.startsWith(root + path.sep))) return null;
  // 已存在的祖先目录若是符号链接指向根外，拒绝（文件本身是链接时 unlink/rename 只动链接本身）
  let ancestor = path.dirname(abs);
  while (ancestor !== root && ancestor.startsWith(root + path.sep) && !fs.existsSync(ancestor)) {
    ancestor = path.dirname(ancestor);
  }
  try {
    const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
    const realAncestor = fs.existsSync(ancestor) ? fs.realpathSync(ancestor) : ancestor;
    if (!(realAncestor === realRoot || realAncestor.startsWith(realRoot + path.sep))) return null;
  } catch { return null; }
  return abs;
}
/** 原子写小文件：临时文件 + rename，不跟随已有符号链接、不留半截文件 */
function writeFileAtomic(abs, content) {
  const tmp = abs + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, abs);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 已不存在 */ }
    throw e;
  }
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
  const root = path.resolve(strmRoot());
  const todo = (actions || []).filter(a => a && !a.subtitle);
  if (!todo.length) return [];
  const existingAll = db.listAllStrmFiles();
  const byPath = new Map();
  for (const row of existingAll) {
    if (!byPath.has(row.relPath)) byPath.set(row.relPath, []);
    byPath.get(row.relPath).push(row);
  }
  /* 预检阶段：算好全部目标路径并校验冲突/穿越/目录，任何一项不过整批不写 */
  const taken = new Set();
  const plan = [];
  for (const a of todo) {
    const relDir = String(a.relDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!relDir || relDir.split('/').some(seg => seg === '..' || seg === '.')) {
      throw new Error('STRM 输出路径不合法：' + (a.relDir || ''));
    }
    const fileName = strmFileName(title, a);
    if (!fileName || fileName.includes('/') || fileName.includes('\\')) {
      throw new Error('STRM 文件名不合法：' + fileName);
    }
    let relPath = relDir + '/' + fileName;
    for (let n = 2; ; n++) {
      const rows = byPath.get(relPath) || [];
      const ownRow = rows.find(r => r.titleId === title.id) || null;
      const otherRow = rows.some(r => r.titleId !== title.id);
      const abs = safeAbs(relPath, root);
      if (!abs) throw new Error('STRM 输出路径不在输出目录内：' + relPath);
      const onDisk = fs.existsSync(abs);
      const isDirOnDisk = onDisk && fs.statSync(abs).isDirectory();
      // 同片同路径复用（upsert）；他人记录/无主存量文件/目录一律换名不覆盖
      if (!taken.has(relPath) && !otherRow && !isDirOnDisk && (!onDisk || ownRow)) {
        taken.add(relPath);
        plan.push({ a, relPath, abs, ownRow });
        break;
      }
      relPath = relDir + '/' + fileName.replace(/\.strm$/i, '-' + n + '.strm');
    }
  }
  for (const p of plan) {
    fs.mkdirSync(path.dirname(p.abs), { recursive: true });
    if (!safeAbs(p.relPath, root)) throw new Error('STRM 输出路径不在输出目录内：' + p.relPath);
  }
  /* 执行阶段：任一写失败整批回滚（删新行/恢复旧行与旧文件内容），不留孤儿 */
  const journal = [];
  const made = [];
  try {
    for (const p of plan) {
      // 同路径复用保留原播放密钥，已发出的 STRM 地址不失效
      const key = config.get().playKey || (p.ownRow && p.ownRow.playKey) || playKey();
      const prevContent = fs.existsSync(p.abs) && !fs.statSync(p.abs).isDirectory()
        ? fs.readFileSync(p.abs) : null;
      const id = db.addStrmFile({
        titleId: title.id, subscriptionId, fileId: p.a.fileId, pickcode: p.a.pickcode || '',
        fileName: p.a.toName, relPath: p.relPath, playKey: key, season: p.a.season, episode: p.a.episode
      });
      journal.push({ ...p, id, prevContent });
      writeFileAtomic(p.abs, base + playPath(id, playNameOf(p.relPath, p.a.toName), key) + '\n');
      made.push({ id, relPath: p.relPath, fileName: p.a.toName, season: p.a.season, episode: p.a.episode });
    }
  } catch (e) {
    for (const j of journal.reverse()) {
      try {
        if (j.prevContent) writeFileAtomic(j.abs, j.prevContent);
        else fs.unlinkSync(j.abs);
      } catch { /* 回滚尽力而为 */ }
      try {
        if (j.ownRow) {
          db.addStrmFile({ titleId: title.id, subscriptionId: j.ownRow.subscriptionId,
            fileId: j.ownRow.fileId, pickcode: j.ownRow.pickcode, fileName: j.ownRow.fileName,
            relPath: j.relPath, playKey: j.ownRow.playKey, season: j.ownRow.season, episode: j.ownRow.episode });
        } else db.deleteStrmFile(j.id);
      } catch { /* 回滚尽力而为 */ }
    }
    throw e;
  }
  // 存量同片同路径重复行（历史数据）清理到只剩本次 upsert 的一行
  for (const p of plan) {
    const rows = (byPath.get(p.relPath) || []).filter(r => r.titleId === title.id);
    const keepId = made.find(m => m.relPath === p.relPath).id;
    for (const r of rows) if (r.id !== keepId) db.deleteStrmFile(r.id);
  }
  if (made.length) logger.info('strm', '生成 ' + made.length + ' 个 STRM：《' + title.title + '》', made.map(m => m.relPath));
  return made;
}

/** 删除指定的旧 STRM 记录；若路径已被新 STRM 复用则保留文件本体；穿越路径只删记录不删文件 */
function removeStrmRecords(records, keepPaths) {
  const keep = keepPaths || new Set();
  for (const f of records || []) {
    if (!keep.has(f.relPath)) {
      const abs = safeAbs(f.relPath);
      if (abs) { try { fs.unlinkSync(abs); } catch { /* 已不存在 */ } }
      else logger.warn('strm', 'STRM 路径不在输出目录内，已跳过删文件：' + f.relPath);
    }
    db.deleteStrmFile(f.id);
  }
}

function removeStrmFiles(titleId) {
  for (const f of db.listStrmFiles(titleId)) {
    const abs = safeAbs(f.relPath);
    if (abs) { try { fs.unlinkSync(abs); } catch { /* 已不存在 */ } }
    else logger.warn('strm', 'STRM 路径不在输出目录内，已跳过删文件：' + f.relPath);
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
    const abs = safeAbs(rel, root);
    if (!abs || abs === root) { failed.push({ path: rel, error: '路径不在 STRM 目录内' }); continue; }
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

const SUBTITLE_EXTS = ['srt', 'ass', 'ssa', 'vtt'];
/* 同名字幕后缀白名单（与 subtitle.js isSameNameSubtitle 同规则）：
 * base.chs.srt / base.zh-cn.ssa / base.default.srt 算同名，base.backup.srt 不算 */
const SUB_SUFFIX_TOKENS = new Set(['chs', 'cht', 'zh', 'cn', 'tw', 'hk', 'hans', 'hant', 'chi', 'zho',
  'eng', 'en', 'gb', 'big5', 'bilingual', 'default', 'forced', 'sdh', 'cc', '简体', '繁体', '简中', '繁中', '中文', '双语']);
function isSameNameSubtitle(fileName, baseName) {
  const name = String(fileName || '');
  if (!name.startsWith(baseName + '.')) return false;
  const ext = path.extname(name).slice(1).toLowerCase();
  if (!SUBTITLE_EXTS.includes(ext)) return false;
  const middle = name.slice(baseName.length + 1, name.length - ext.length - 1);
  if (!middle) return true;
  return middle.toLowerCase().split(/[.\-_]/).filter(Boolean)
    .every(t => SUB_SUFFIX_TOKENS.has(t));
}
/** STRM 同目录全部同名字幕（base.chs.srt / base.cht.ass 等）；路径穿越防护统一走 safeAbs */
function findSubtitleFiles(relPath) {
  const root = path.resolve(strmRoot());
  const abs = safeAbs(relPath, root);
  if (!abs || abs === root) return [];
  const dir = path.dirname(abs);
  const base = path.basename(abs).replace(/\.strm$/i, '');
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter(n => isSameNameSubtitle(n, base))
    .sort((a, b) => SUBTITLE_EXTS.indexOf(path.extname(a).slice(1).toLowerCase()) - SUBTITLE_EXTS.indexOf(path.extname(b).slice(1).toLowerCase()) || a.localeCompare(b))
    .map(hit => {
      const rel = path.relative(root, path.join(dir, hit)).split(path.sep).join('/');
      const subAbs = safeAbs(rel, root);
      if (!subAbs) return null;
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

/** 按当前对外地址批量重写全部存量 .strm，并按画质命名重命名（字幕/NFO 同步改名）；
 * 目标冲突预检：不覆盖已有文件（他人记录/无主文件/同名 NFO 字幕占位时自动换名）；
 * 单个失败回滚其改名并继续其余。返回 {total, ok, failed, renamed, base} */
function rewriteAllStrm(origin) {
  const base = (config.get().publicBaseUrl || origin || 'http://127.0.0.1:3200').replace(/\/$/, '');
  warnIfLocalBase(base);
  const root = path.resolve(strmRoot());
  const files = db.listAllStrmFiles();
  const dbPaths = new Set(files.map(f => f.relPath));
  const assigned = new Set();
  /* 预检：为每条记录定好目标路径，冲突换序号，绝不覆盖已有文件 */
  const plan = [];
  for (const f of files) {
    const oldAbs = safeAbs(f.relPath, root);
    if (!oldAbs || oldAbs === root) { plan.push({ f, error: '路径不在 STRM 目录内' }); continue; }
    const relDir = String(f.relPath).split('/').slice(0, -1).join('/');
    const title = db.getTitle ? db.getTitle(f.titleId) : null;
    const wanted = strmFileName(title || { title: String(f.fileName || '').replace(/\.[^.]+$/, '') },
      { fromName: f.fileName, toName: f.fileName, season: f.season, episode: f.episode });
    const ownSidecars = [String(f.relPath).replace(/\.strm$/i, '.nfo'),
      ...findSubtitleFiles(f.relPath).map(sub => relDir + '/' + sub.name)];
    let relPath = relDir ? relDir + '/' + wanted : wanted;
    for (let n = 2; ; n++) {
      const abs = safeAbs(relPath, root);
      const newBase = relPath.replace(/\.strm$/i, '');
      const oldBase = String(f.relPath).replace(/\.strm$/i, '');
      const sidecarConflict = ownSidecars.some(side => {
        const targetRel = newBase + side.slice(oldBase.length);
        if (targetRel === side) return false;
        const targetAbs = safeAbs(targetRel, root);
        return !targetAbs || fs.existsSync(targetAbs);
      });
      const conflict = !abs || assigned.has(relPath) || sidecarConflict
        || (relPath !== f.relPath && (dbPaths.has(relPath) || fs.existsSync(abs)));
      if (!conflict) break;
      relPath = (relDir ? relDir + '/' : '') + wanted.replace(/\.strm$/i, '-' + n + '.strm');
    }
    assigned.add(relPath);
    plan.push({ f, oldAbs, relPath, abs: safeAbs(relPath, root), ownSidecars });
  }
  let ok = 0, failed = 0, renamed = 0;
  for (const p of plan) {
    const f = p.f;
    if (p.error) {
      failed++;
      logger.warn('strm', '重写 STRM 失败（' + f.relPath + '）：' + p.error);
      continue;
    }
    const moved = []; // [fromAbs, toAbs]，失败回滚
    try {
      fs.mkdirSync(path.dirname(p.abs), { recursive: true });
      if (!safeAbs(p.relPath, root)) throw new Error('路径不在 STRM 目录内');
      if (p.relPath !== f.relPath) {
        const oldBase = String(f.relPath).replace(/\.strm$/i, '');
        const newBase = p.relPath.replace(/\.strm$/i, '');
        for (const side of p.ownSidecars) {
          const sideAbs = safeAbs(side, root);
          if (!sideAbs || !fs.existsSync(sideAbs)) continue;
          const targetAbs = safeAbs(newBase + side.slice(oldBase.length), root);
          if (!targetAbs) throw new Error('附属文件路径不在 STRM 目录内');
          if (fs.existsSync(targetAbs)) throw new Error('附属文件目标已存在，未覆盖：' + targetAbs);
          fs.renameSync(sideAbs, targetAbs);
          moved.push([sideAbs, targetAbs]);
        }
        if (fs.existsSync(p.oldAbs)) {
          if (fs.existsSync(p.abs)) throw new Error('目标 STRM 已存在，未覆盖：' + p.relPath);
          fs.renameSync(p.oldAbs, p.abs);
          moved.push([p.oldAbs, p.abs]);
        }
        db.updateStrmRelPath(f.id, p.relPath);
      }
      const key = f.playKey || config.get().playKey || '';
      writeFileAtomic(p.abs, base + playPath(f.id, playNameOf(p.relPath, f.fileName), key) + '\n');
      if (p.relPath !== f.relPath) renamed++;
      ok++;
    } catch (e) {
      failed++;
      for (const [from, to] of moved.reverse()) {
        try { if (fs.existsSync(to) && !fs.existsSync(from)) fs.renameSync(to, from); } catch { /* 尽力回滚 */ }
      }
      try { db.updateStrmRelPath(f.id, f.relPath); } catch { /* 尽力回滚 */ }
      logger.warn('strm', '重写 STRM 失败（' + f.relPath + '）：' + e.message);
    }
  }
  logger.info('strm', '重写全部 STRM 地址：共 ' + files.length + ' 个，成功 ' + ok + '，失败 ' + failed + '，按画质重命名 ' + renamed + ' 个，对外地址 ' + base);
  return { total: files.length, ok, failed, renamed, base };
}

module.exports = { assertWritable, generateStrm, removeStrmFiles, removeStrmRecords, removeLocalFilesForRecords, STRM_ROOT, strmRoot, playKey, findSubtitleFile, findSubtitleFiles, publicStrmFile, extOf, playPath, parsePlaySegment, rewriteAllStrm, strmFileName, qualityTags, safeAbs, isSameNameSubtitle };
