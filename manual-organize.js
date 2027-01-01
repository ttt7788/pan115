'use strict';
/**
* 手动整理：整理用户自己放进 115 网盘（非系统转存）的电影/剧集并生成 STRM。
* 源目录任意选（默认待整理），扫描顶层文件夹/视频组 → 解析片名 → TMDB 匹配预览
* → 用户确认后只移动不删除落位媒体库，复用 pipeline.finishOrganize（STRM+海报/NFO/字幕补齐）。
*/
const config = require('./config');
const db = require('./db');
const pan = require('./pan115');
const organize = require('./organize');
const tmdb = require('./tmdb');
const quality = require('./quality');
const logger = require('./logger');

const MAX_ITEMS = 100;

/* ---------------- 纯逻辑：名称解析 / 匹配选择 / 源拦截 ---------------- */

const NOISE_RE = /\b(2160p|1440p|1080p|720p|480p|4k|8k|uhd|hdr10\+?|hdr|dv|dovi|dolby[._-]?vision|web[._-]?dl|webrip|bluray|blu[._-]?ray|bdrip|hdtv|remux|hevc|h[._-]?26[45]|x26[45]|av1|aac|ac3|eac3|ddp?[._-]?\d[._-]?\d|atmos|truehd|dts(?:[._-]?hd)?(?:[._-]?ma)?|flac|10bit|8bit|中字|双语|字幕|国语|粤语|内封|外挂|特效|完整版|未删减|导演剪辑版?|高清|超清|蓝光|原盘|全集|合集|完结|更新至?\s*\d+\s*集?)\b/gi;

/** 从文件夹/文件名解析 { title, year, tmdbId, season, episode} */
function parseMediaName(rawName) {
let s = String(rawName || '');
let tmdbId = null;
const tm = /\[tmdb=(\d+)\]/i.exec(s);
if (tm) { tmdbId = Number(tm[1]); s = s.replace(tm[0], ' ');}
s = s.replace(/\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|rmvb|iso|mpg|mpeg|webm|srt|ass|ssa|vtt)$/i, '');
const ep = organize.parseEpisode(s);
// 年份：1900-2099，优先括号内或分隔符后的年份
let year = null;
const ym = /[([（【]?\b(19\d{2}|20\d{2})\b[)\]）】]?/.exec(s);
if (ym) year = Number(ym[1]);
let t = s
.replace(/[([（【][^\])）】]*[\])）】]/g, ' ') // 去括号内容（年份/说明）
.replace(/S\d{1,2}[\s._-]?E\d{1,3}.*$/i, ' ') // 去季集及其后
.replace(/第\s*\d+\s*季.*$/, ' ')
.replace(/\bEP?\d{1,3}\b.*$/i, ' ')
.replace(new RegExp('\\b' + (year || '') + '\\b.*$'), year? ' ': '$&')
.replace(NOISE_RE, ' ')
.replace(/[._\-–—~|]+/g, ' ')
.replace(/\s+/g, ' ')
.trim();
// 英文名后跟中文名时取中文段（常见「English Name 中文名」），纯中文直接用
const cn = /[\u4e00-\u9fff][\u4e00-\u9fff·：:，、\s]*$/.exec(t);
if (cn && /[A-Za-z]/.test(t.slice(0, cn.index))) t = cn[0].trim();
return { title: t || String(rawName || '').trim(), year, tmdbId, season: ep? ep.season: null, episode: ep? ep.episode: null};
}

function normTitle(s) {
return String(s || '').toLowerCase().replace(/[\s·：:，、.。!！?？'"“”‘’\-–—_()（）[\]]/g, '');
}

/** 在 TMDB 搜索结果中选最佳匹配，返回 { match, confidence:'high'|'medium'|'low', reason} */
function pickMatch(parsed, results, mediaTypeHint) {
const list = (results || []).filter(Boolean);
if (!list.length) return { match: null, confidence: 'low', reason: 'TMDB 未搜到匹配'};
const want = normTitle(parsed.title);
let best = null;
for (const r of list) {
let score = 0;
const names = [r.title, r.originalTitle].map(normTitle).filter(Boolean);
if (names.includes(want)) score += 100;
else if (names.some(n => n && (n.includes(want) || want.includes(n)))) score += 55;
if (parsed.year && r.year) score += r.year === parsed.year? 30: -Math.min(30, Math.abs(r.year - parsed.year) * 8);
if (mediaTypeHint && r.mediaType === mediaTypeHint) score += 15;
score += Math.min(10, ((r.extra && r.extra.popularity) || 0) / 20);
if (!best || score > best.score) best = { r, score};
}
const exact = [best.r.title, best.r.originalTitle].map(normTitle).includes(want);
const yearOk =!parsed.year ||!best.r.year || best.r.year === parsed.year;
if (exact && yearOk) return { match: best.r, confidence: 'high', reason: '片名' + (parsed.year? '+年份': '') + '精确匹配'};
if (exact) return { match: best.r, confidence: 'medium', reason: '片名精确匹配，年份不一致请核对'};
if (best.score >= 55 && yearOk) return { match: best.r, confidence: 'medium', reason: '片名相近，请核对'};
return { match: best.r, confidence: 'low', reason: '匹配不确定，请改 TMDB 编号或取消勾选'};
}

/** 源目录执行拦截：返回错误字符串或 null。预览不拦，执行拦。 */
function guardSource(cid, dirCids) {
const c = String(cid == null? '': cid).trim();
if (!/^\d+$/.test(c)) return '源目录 cid 必须是纯数字';
if (c === '0') return '不能把网盘根目录作为整理源，请进入具体文件夹再整理';
const d = dirCids || {};
if (d.library && c === String(d.library)) return '不能把媒体库目录本身作为整理源（防误操作），请选择媒体库以外的目录';
if (d.root && c === String(d.root)) return '不能把 115影库根目录本身作为整理源，请选择待整理或具体文件夹';
if (d.redundant && c === String(d.redundant)) return '不能把冗余数据目录作为整理源';
if (d.existing && c === String(d.existing)) return '不能把已存在目录作为整理源';
return null;
}

function isSystemEntry(entry, dirCids) {
if (/^sub-\d+/.test(entry.name || '')) return true; // 系统订阅工作目录
const d = dirCids || {};
if (entry.isDir && d.library && String(entry.id) === String(d.library)) return true; // 媒体库本身
return false;
}

/** 顶层条目分组：文件夹一组；散视频按解析片名+年份分组，字幕按片名归组 */
function groupTopEntries(entries, dirCids) {
const groups = [];
const loose = new Map();
for (const e of entries || []) {
if (isSystemEntry(e, dirCids)) continue;
if (e.isDir) { groups.push({ entryId: String(e.id), entryName: e.name, isDir: true, files: null}); continue;}
if (!organize.isVideo(e.name) &&!organize.isSubtitle(e.name)) continue;
const p = parseMediaName(e.name);
const key = normTitle(p.title) + '|' + (p.year || '') + '|' + (p.tmdbId || '');
if (!loose.has(key)) loose.set(key, { entryId: 'loose:' + key, entryName: p.title + (p.year? ' (' + p.year + ')': ''), isDir: false, files: []});
loose.get(key).files.push(e);
}
for (const g of loose.values()) {
if (g.files.some(f => organize.isVideo(f.name))) groups.push(g);
}
return groups.slice(0, MAX_ITEMS);
}

/* ---------------- 目录浏览 ---------------- */

async function browseDir(cid) {
const c = String(cid == null || cid === ''? '0': cid).trim();
if (!/^\d+$/.test(c)) throw new Error('目录 cid 必须是纯数字');
const { list} = await pan.listDir(c);
const cfg = config.get();
const d = cfg.dirCids || {};
const tag = e => {
if (String(e.id) === String(d.pending || '')) return '待整理（默认源）';
if (String(e.id) === String(d.library || '')) return '媒体库';
if (String(e.id) === String(d.root || '')) return cfg.rootDirName || '115影库';
return '';
};
return {
cid: c,
defaultSourceCid: d.pending? String(d.pending): '',
defaultSourceName: (cfg.dirs && cfg.dirs.pending) || '待整理',
entries: list.map(e => ({ id: String(e.id), name: e.name, isDir:!!e.isDir, size: e.size || 0, tag: e.isDir? tag(e): ''}))
.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'zh-CN'))
};
}

/* ---------------- 扫描预览 ---------------- */

async function scanManual(cid, deps = {}) {
const c = String(cid == null || cid === ''? (config.get().dirCids || {}).pending || '': cid).trim();
if (!/^\d+$/.test(c)) throw new Error('源目录 cid 必须是纯数字（请先浏览选择目录）');
const listDir = deps.listDir || pan.listDir;
const listRecursive = deps.listRecursive || pan.listRecursive;
const searchTmdb = deps.searchTmdb || tmdb.search;
const detailTmdb = deps.detailTmdb || tmdb.detail;
const { list} = await listDir(c);
const groups = groupTopEntries(list, config.get().dirCids || {});
const items = [];
for (const g of groups) {
const files = g.isDir? await listRecursive(g.entryId): g.files;
const videos = files.filter(f => organize.isVideo(f.name));
if (!videos.length) continue;
const parsed = parseMediaName(g.entryName);
// 文件夹名没年份/编号时，从首个视频文件名补
if (!parsed.year ||!parsed.tmdbId) {
const pf = parseMediaName(videos[0].name);
if (!parsed.year) parsed.year = pf.year;
if (!parsed.tmdbId) parsed.tmdbId = pf.tmdbId;
}
const eps = videos.map(v => organize.parseEpisode(v.name)).filter(Boolean);
const hint = eps.length || parsed.episode!= null? 'tv': 'movie';
let match = null, confidence = 'low', reason = '';
if (parsed.tmdbId) {
// 目录标签 [tmdb=编号] 直接用，不查搜索；类型按季集提示，取详情失败换另一类型
for (const type of [hint, hint === 'tv'? 'movie': 'tv']) {
try { match = await detailTmdb(type, parsed.tmdbId); if (match) break;} catch { /* 换类型再试 */}
}
if (match) { confidence = 'high'; reason = '目录标签 [tmdb=' + parsed.tmdbId + ']';}
else reason = '标签 [tmdb=' + parsed.tmdbId + '] 取详情失败，请核对编号/类型';
} else {
try {
const picked = pickMatch(parsed, await searchTmdb(parsed.title), hint);
match = picked.match; confidence = picked.confidence; reason = picked.reason;
} catch (e) {
reason = 'TMDB 搜索失败：' + e.message;
}
}
const existing = match? db.listStrmFiles(match.id): [];
items.push({
entryId: g.entryId, entryName: g.entryName, isDir: g.isDir,
parsedTitle: parsed.title, parsedYear: parsed.year,
videoCount: videos.length,
episodes: eps.length? [...new Set(eps.map(e => 'S' + String(e.season).padStart(2, '0') + 'E' + String(e.episode).padStart(2, '0')))].sort(): [],
fileNames: videos.slice(0, 5).map(v => v.name),
match: match? { tmdbId: match.tmdbId, mediaType: match.mediaType, title: match.title, year: match.year, poster: match.poster}: null,
confidence, reason,
alreadyInLibrary: existing.length,
selected: confidence === 'high'
});
}
const guard = guardSource(c, config.get().dirCids || {});
return { sourceCid: c, items, executable:!guard, guardReason: guard || ''};
}

/* ---------------- 执行整理 ---------------- */

async function runManual(args, deps = {}) {
const pipeline = require('./pipeline'); // 延迟加载避免循环引用
// 与流水线整理/待整理手动整理/离线回调统一全局整理锁，防并发落位同一批文件
if (pipeline.withOrganizeLock) return pipeline.withOrganizeLock(() => runManualInner(args, deps));
return runManualInner(args, deps);
}
async function runManualInner({ sourceCid, items, origin}, deps = {}) {
const pipeline = require('./pipeline'); // 延迟加载避免循环引用
const c = String(sourceCid == null? '': sourceCid).trim();
const guard = guardSource(c, config.get().dirCids || {});
if (guard) throw new Error(guard);
const list = Array.isArray(items)? items.slice(0, MAX_ITEMS): [];
if (!list.length) throw new Error('没有确认要整理的条目');
const listDir = deps.listDir || pan.listDir;
const listRecursive = deps.listRecursive || pan.listRecursive;
const detailTmdb = deps.detailTmdb || tmdb.detail;
const finishOrganize = deps.finishOrganize || pipeline.finishOrganize;

// 移动前复核：重新列源目录顶层，确认条目仍在
const { list: top} = await listDir(c);
const topById = new Map(top.map(e => [String(e.id), e]));
const looseGroups = new Map(groupTopEntries(top, config.get().dirCids || {}).map(g => [g.entryId, g]));

const results = [];
for (const item of list) {
const label = item.entryName || item.entryId;
let acquiredTitleId = null;
try {
const tmdbId = Number(item.tmdbId);
const mediaType = item.mediaType === 'tv'? 'tv': item.mediaType === 'movie'? 'movie': '';
if (!Number.isInteger(tmdbId) || tmdbId <= 0 ||!mediaType) {
throw new Error('TMDB 编号/类型不合法，请在预览里改对再执行');
}
const group = looseGroups.get(String(item.entryId));
if (!group) throw new Error('源条目已不在源目录（可能已移动），跳过');
if (group.isDir &&!topById.has(group.entryId)) throw new Error('源文件夹已不在源目录，跳过');
const files = group.isDir? await listRecursive(group.entryId): group.files;
const videos = files.filter(f => organize.isVideo(f.name));
if (!videos.length) throw new Error('源条目里没有视频文件');

let title = db.getTitle(mediaType + ':' + tmdbId);
if (!title) {
const detail = await detailTmdb(mediaType, tmdbId);
if (!detail) throw new Error('TMDB 取详情失败（' + mediaType + ' ' + tmdbId + '）');
title = db.upsertTitle(detail);
}
// title 级互斥：该片流水线/整理正在处理时跳过本条，避免并发落位、skip/cancel 中途介入
if (pipeline.tryAcquireTitle) {
if (!pipeline.tryAcquireTitle(title.id)) {
results.push({ entryName: label, title: title.title, result: 'skipped', reason: '该片正在处理中，请稍后再手动整理'});
continue;
}
acquiredTitleId = title.id;
}
const plan = organize.planOrganize(title, files);
if (!plan.actions.length) throw new Error('无法生成整理计划：' + (plan.reason || '无可落位文件'));

// 已入库同片同集跳过；电影已入库走洗版判定（严格更优才替换，否则跳过不重复 STRM）
const existing = db.listStrmFiles(title.id);
const existingEps = new Set(existing.filter(f => f.episode > 0).map(f => f.season + ':' + f.episode));
const mainVideo = [...videos].sort((a, b) => (b.size || 0) - (a.size || 0))[0];
const cand = { id: 0, name: mainVideo.name, quality: '', score: 0, sizeText: ''};
const sub = db.createSubscription(title.id);
const detail = sub.detail || {};
let actions = plan.actions;
let washReason = '手动整理（非系统转存）';
if (title.mediaType === 'movie' && existing.length) {
const curScore = detail.usedScore!= null? detail.usedScore: null;
const candScore = quality.qualityOfResource(cand, config.get().wash).compareScore;
const decision = pipeline.washDecision({
currentScore: curScore, candidateScore: candScore,
enabled:!(config.get().wash && config.get().wash.enabled === false),
manual: false, sameResource: false
});
if (curScore!= null &&!decision.wash) {
results.push({ entryName: label, title: title.title, result: 'skipped', reason: '已入库且新文件不更优（' + decision.reason + '），不重复生成 STRM'});
continue;
}
washReason = '手动整理洗版（' + decision.reason + '）';
}
if (title.mediaType === 'tv' && existingEps.size) {
const before = actions.length;
actions = actions.filter(a => a.subtitle
?!existingEps.has(a.season + ':' + a.episode)
:!existingEps.has(a.season + ':' + a.episode));
if (!actions.some(a =>!a.subtitle)) {
results.push({ entryName: label, title: title.title, result: 'skipped', reason: '所选集数全部已入库，不重复生成 STRM'});
continue;
}
if (actions.length < before) washReason = '手动整理补集（已入库集跳过）';
}
const finalPlan = {...plan, actions};
detail.events = detail.events || [];
detail.events.push({ at: Date.now(), msg: '手动整理：源条目「' + group.entryName + '」开始落位'});
logger.info('organize', '手动整理：《' + title.title + '》源条目「' + group.entryName + '」' + videos.length + ' 个视频');
const seasonScores = {};
for (const a of actions) {
if (a.episode > 0 && !a.subtitle) {
const sc = quality.qualityOfResource({ name: a.fromName }, config.get().wash).compareScore;
seasonScores[a.season] = seasonScores[a.season] == null ? sc : Math.min(seasonScores[a.season], sc);
}
}
const made = await finishOrganize(title, sub, detail, finalPlan, cand, origin, washReason, {
merge: title.mediaType === 'tv',
washReplace: title.mediaType === 'movie' && existing.length > 0,
usedScore: Math.min(...actions.filter(a => !a.subtitle).map(a => quality.qualityOfResource({ name: a.fromName }, config.get().wash).compareScore)),
seasonScores: Object.keys(seasonScores).length ? seasonScores : undefined
});
if (pipeline.clearPreferred) pipeline.clearPreferred(detail);
db.updateSubscription(sub.id, 'done', detail);
db.addOrganizeRecord({
subscriptionId: sub.id, titleId: title.id, kind: 'manual',
detail: { sourceCid: c, entryName: group.entryName, files: actions.length, strm: (made || []).length}
});
results.push({ entryName: label, title: title.title, result: 'done', strm: (made || []).length, files: actions.length});
} catch (e) {
logger.warn('organize', '手动整理失败：「' + label + '」' + e.message);
db.addOrganizeRecord({ kind: 'manual_failed', detail: { entryName: label, reason: e.message}});
results.push({ entryName: label, result: 'failed', reason: e.message});
} finally {
if (acquiredTitleId && pipeline.releaseTitle) pipeline.releaseTitle(acquiredTitleId);
}
}
return { results};
}

module.exports = { parseMediaName, pickMatch, guardSource, groupTopEntries, isSystemEntry, browseDir, scanManual, runManual};
