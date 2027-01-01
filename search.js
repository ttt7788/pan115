'use strict';
/**
* 资源搜索：PanSou API + 资源搜索插件（TG 频道已改为插件，见 plugins-src/telegram）。
* 结果统一分类、去重、按画质打分，115 优先。
*/
const config = require('./config');
const quality = require('./quality');
const logger = require('./logger');
const { proxyFetch } = require('./proxy-fetch');

async function readTextCapped(r, maxBytes) {
  if (!r.body || typeof r.body.getReader !== 'function') return (await r.text()).slice(0, maxBytes);
  const reader = r.body.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) { await reader.cancel().catch(() => {}); break; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
// 严格按 host 白名单分类（子串匹配会把 x115.com、115.com.evil.com、
// 其他网盘链接里嵌的 115.com/s/... 误判成 115，曾导致迅雷资源混入）
const PAN_RULES = [
['115', ['115.com', '115cdn.com', 'anxia.com'], /^\/s\/([A-Za-z0-9]+)/],
['quark', ['pan.quark.cn'], /^\/s\/([A-Za-z0-9]+)/],
['baidu', ['pan.baidu.com'], /^\/s\/([A-Za-z0-9_-]+)/],
['aliyun', ['aliyundrive.com', 'alipan.com'], /^\/s\/([A-Za-z0-9]+)/],
['xunlei', ['pan.xunlei.com'], /^\/s\/([A-Za-z0-9_-]+)/],
['123', ['123pan.com', '123684.com', '123865.com', '123912.com'], /^\/s\/([A-Za-z0-9_-]+)/],
['tianyi', ['cloud.189.cn'], /^\/(?:t\/|web\/share\?code=)([A-Za-z0-9]+)/],
['uc', ['drive.uc.cn'], /^\/s\/([A-Za-z0-9]+)/],
['pikpak', ['mypikpak.com'], /^\/s\/([A-Za-z0-9_-]+)/]
];
const PAN_LABEL = { '115': '115网盘', quark: '夸克', baidu: '百度网盘', aliyun: '阿里云盘', xunlei: '迅雷', '123': '123云盘', tianyi: '天翼云盘', uc: 'UC网盘', pikpak: 'PikPak', magnet: '磁力', ed2k: '电驴'};
const PAN_PRIORITY = { '115': 0, quark: 1, '123': 2, aliyun: 3, baidu: 4, xunlei: 5, tianyi: 6, uc: 7, pikpak: 8, magnet: 9, ed2k: 10};

function classifyUrl(url) {
const u = String(url || '');
if (/^magnet:\?/i.test(u)) return { panType: 'magnet', shareCode: (u.match(/btih:([A-Za-z0-9]+)/i) || [])[1] || ''};
if (/^ed2k:\/\//i.test(u)) return { panType: 'ed2k', shareCode: ''};
let parsed;
try { parsed = new URL(u); } catch { return null; }
if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
const host = parsed.hostname.toLowerCase();
const pathAndQuery = parsed.pathname + parsed.search;
for (const [type, hosts, re] of PAN_RULES) {
if (!hosts.some(h => host === h || host.endsWith('.' + h))) continue;
const m = re.exec(pathAndQuery);
if (m) return { panType: type, shareCode: m[1]};
return null; // host 已命中某网盘但路径不是分享链接，不再猜其他类型
}
return null;
}

/** 磁力 hash（40 位 hex 或 32 位 base32），统一小写 */
function magnetHash(url) {
  const m = /xt=urn:btih:([A-Za-z0-9]{32,40})/i.exec(String(url || ''));
  return m ? m[1].toLowerCase() : '';
}
function magnetName(url) {
  const m = /[?&]dn=([^&]+)/i.exec(String(url || ''));
  if (!m) return '';
  try { return decodeURIComponent(m[1].replace(/\+/g, ' ')).slice(0, 160); } catch { return ''; }
}
function isMagnet(url) { return /^magnet:\?/i.test(String(url || '')) && !!magnetHash(url); }

function extractReceiveCode(url, contextText) {
let m = /[?&](?:password|pwd|receive_code)=([A-Za-z0-9]{4,8})/i.exec(url);
if (m) return m[1];
m = /#([A-Za-z0-9]{4,8})(?:$|[?&])/.exec(url);
if (m && /baidu/i.test(url)) return m[1];
m = /(?:提取码|访问码|密码|提取密碼)\s*[:：]?\s*([A-Za-z0-9]{4,8})/.exec(contextText || '');
if (m) return m[1];
return '';
}

/** 多维画质解析（见 quality.js）：返回标签、综合分与判定分 */
function qualityOf(text, sizeText) {
  const q = quality.parseQuality(text, sizeText, config.get().wash);
  return {
    quality: q.quality, score: q.compareScore, displayScore: q.displayScore,
    grade: q.grade, tags: q.tags, summary: q.summary, cam: q.cam, detail: q.detail
  };
}

function sizeOf(text) {
const m = /(\d+(?:\.\d+)?)\s*(TB|GB|MB|G|M)\b/i.exec(String(text || ''));
if (!m) return '';
return m[1] + m[2].toUpperCase().replace(/^G$/, 'GB').replace(/^M$/, 'MB');
}

function cleanName(text, fallback) {
const lines = String(text || '').split('\n').map(s => s.trim()).filter(Boolean);
let name = lines[0] || fallback || '';
name = name.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').trim();
return name.slice(0, 120);
}

/** PanSou API（可选）：POST {kw} → 按其公开接口形状宽容解析 */
async function fetchPansou(keyword) {
const cfg = config.get();
if (!cfg.pansouEnabled || !cfg.pansouApiUrl) return [];
const ctl = new AbortController();
const timer = setTimeout(() => ctl.abort(), Math.max(3, cfg.searchTimeoutSec || 15) * 1000);
try {
const r = await proxyFetch(cfg.pansouApiUrl.replace(/\/$/, '') + '/api/search', {
method: 'POST', headers: { 'Content-Type': 'application/json'},
body: JSON.stringify({ kw: keyword}), signal: ctl.signal
});
if (!r.ok) { logger.warn('search', 'PanSou 搜索失败：HTTP ' + r.status); return []; }
const j = JSON.parse(await readTextCapped(r, 8 * 1024 * 1024));
const rows = [];
const data = j.data || j;
const groups = data.merged_by_type || data.results || data.list || [];
const flat = (Array.isArray(groups) ? groups : Object.values(groups).flatMap(v => Array.isArray(v) ? v : (v && Array.isArray(v.list) ? v.list : [])));
for (const item of flat) {
const url = item.url || item.link || '';
const c = classifyUrl(url);
if (!c) continue;
const text = (item.title || item.name || '') + ' ' + (item.note || '');
const sizeText = sizeOf(text);
const q = qualityOf(text, sizeText);
const dn = c.panType === 'magnet' ? magnetName(url) : '';
rows.push({
panType: c.panType, url: c.panType === 'magnet' ? url : url.split('#')[0],
shareCode: c.panType === 'magnet' ? magnetHash(url) : c.shareCode,
receiveCode: c.panType === 'magnet' ? '' : (item.password || extractReceiveCode(url, text)),
name: dn || cleanName(text, url), sizeText, quality: q.quality,
score: q.score, displayScore: q.displayScore, grade: q.grade, tags: q.tags,
summary: q.summary, cam: q.cam, source: '盘搜'
});
}
return rows;
} catch (e) { logger.warn('search', 'PanSou 搜索失败：' + (e.name === 'AbortError' ? '连接超时，请检查盘搜服务地址与代理设置' : e.message)); return [];} finally { clearTimeout(timer);}
}

/** 只保留 115 资源（后端过滤，其它网盘不下发、不入库） */
function only115(list) { return (list || []).filter(r => r.panType === '115'); }

function dedupeAndSort(list) {
const seen = new Map();
for (const r of list) {
const key = r.panType + ':' + (r.shareCode || r.url);
const old = seen.get(key);
if (!old) { seen.set(key, { ...r }); continue; }
// 同分享码合并：取高分条目，但提取码/体积等空字段用另一条补齐（带提取码的不能被无码高分条目挤掉）
const winner = (r.score > old.score || (r.score === old.score && r.receiveCode && !old.receiveCode)) ? { ...r } : old;
const loser = winner === old ? r : old;
if (!winner.receiveCode && loser.receiveCode) winner.receiveCode = loser.receiveCode;
if (!winner.sizeText && loser.sizeText) winner.sizeText = loser.sizeText;
seen.set(key, winner);
}
return [...seen.values()].sort((a, b) =>
(PAN_PRIORITY[a.panType]?? 99) - (PAN_PRIORITY[b.panType]?? 99) || b.score - a.score);
}

function sizeToMB(text) { return quality.sizeToMB(text); }
/** 插件资源源条目规范化：只收 115 链接与磁力，补齐画质打分字段 */
/* 非 115 丢弃日志聚合：同来源/类型/域名合并计数，避免一次搜索刷几十条 */
const dropAgg = new Map();
let dropTimer = null;
function flushDropLog() {
  if (dropTimer) { clearTimeout(dropTimer); dropTimer = null; }
  for (const d of dropAgg.values()) {
    logger.warn('search', '丢弃插件返回的非 115 资源 ' + d.count + ' 条：来源「' + d.source
      + '」' + d.label + (d.host ? '（' + d.host + '）' : '')
      + (d.sample ? '，如标题「' + d.sample + '」' : ''));
  }
  dropAgg.clear();
}
function noteDropped(x, c, url) {
  let host = '';
  try { host = new URL(url).hostname; } catch { /* 非 URL */ }
  const source = String((x && x.source) || '插件');
  const label = c ? (PAN_LABEL[c.panType] || c.panType) : '未知链接';
  const key = source + '|' + label + '|' + host;
  const cur = dropAgg.get(key) || { source, label, host, count: 0, sample: String((x && x.name) || '').slice(0, 60) };
  cur.count++;
  dropAgg.set(key, cur);
  if (!dropTimer) { dropTimer = setTimeout(flushDropLog, 800); if (dropTimer.unref) dropTimer.unref(); }
}
function pluginResource(x) {
  const url = String((x && x.url) || '').trim();
  const c = classifyUrl(url);
  if (!c || (c.panType !== '115' && c.panType !== 'magnet')) {
    // 入库侧兜底校验：插件返回的非 115 非磁力链接直接丢弃（防插件误收迅雷/夸克等）
    noteDropped(x, c, url);
    return null;
  }
  const name = String(x.name || magnetName(url) || url).slice(0, 200);
  const sizeText = String(x.sizeText || sizeOf(name) || '');
  const q = qualityOf(name, sizeText);
  return {
    panType: c.panType,
    url: c.panType === 'magnet' ? url : url.split('#')[0],
    shareCode: c.panType === 'magnet' ? magnetHash(url) : c.shareCode,
    receiveCode: c.panType === 'magnet' ? '' : String(x.receiveCode || extractReceiveCode(url, name) || ''),
    name, sizeText,
    quality: q.quality, score: q.score, displayScore: q.displayScore,
    grade: q.grade, tags: q.tags, summary: q.summary, cam: q.cam,
    source: x.source || '插件'
  };
}

/** 搜索某部片的资源：PanSou API + 资源搜索插件（TG 频道在插件中心安装启用）并发 */
async function searchResourcesOnce(title, year, meta) {
const cfg = config.get();
const keyword = title;
const jobs = [fetchPansou(keyword)];
// 插件资源源（插件中心启用后参与搜索，失败隔离在 plugin.js 内）
jobs.push(require('./plugin').searchPluginResources({
  title, keyword: title, year: year || null,
  mediaType: (meta && meta.mediaType) || '', tmdbId: (meta && meta.tmdbId) || null,
  titleId: (meta && meta.titleId) || '',
  season: (meta && meta.season) || null, episode: (meta && meta.episode) || null
}).then(list => list.map(pluginResource).filter(Boolean)));
logger.info('search', '搜索 115 资源：《' + title + '》' + (cfg.pansouApiUrl ? 'PanSou API + ' : '') + '插件资源源');
const settled = await Promise.allSettled(jobs);
settled.forEach((r, i) => {
  if (r.status === 'rejected') logger.warn('search', '资源搜索源失败（' + (i === 0 ? 'PanSou' : '插件') + '）：' + (r.reason && r.reason.message || r.reason));
});
const perSource = Math.max(1, cfg.searchPerSourceLimit || 30);
const excludes = (cfg.searchExcludeKeywords || []).map(x => String(x).toLowerCase()).filter(Boolean);
// 先按分类/排除词/体积过滤，再按源截断：有效 115 不被非 115 条目挤出上限
const usable = r => (r.panType === '115' || r.panType === 'magnet')
  && !excludes.some(k => (r.name || '').toLowerCase().includes(k))
  && !(cfg.searchMinSizeMB > 0 && sizeToMB(r.sizeText) < cfg.searchMinSizeMB);
let all = settled.flatMap(s => s.status === 'fulfilled' ? s.value.filter(usable).slice(0, perSource) : []);
if (cfg.searchQualityPreference) {
  const pref = String(cfg.searchQualityPreference).toLowerCase();
  for (const r of all) if ((r.quality || '').toLowerCase().includes(pref)) r.score += 0.05;
}
const deduped = dedupeAndSort(all);
const result = only115(deduped); // 115 资源入库/订阅；磁力单独展示，不进自动转存
const magnets = deduped.filter(r => r.panType === 'magnet' && r.shareCode)
  .map(r => ({ hash: r.shareCode, magnet: r.url, name: r.name, sizeText: r.sizeText,
    quality: r.quality, qualityTags: r.tags || [], qualityScore: r.displayScore,
    qualityGrade: r.grade, qualitySummary: r.summary, cam: !!r.cam, score: r.score, source: r.source }));
flushDropLog();
logger.info('search', '搜索完成：《' + title + '》找到 ' + result.length + ' 条 115 资源、' + magnets.length + ' 条磁力');
return { resources: result, magnets };
}

/* 同标题并发合并 + 短缓存：详情页与订阅流水线同时搜同一部片只打一次源 */
const SEARCH_CACHE_TTL_MS = 30000;
const searchInflight = new Map();
const searchCache = new Map();
function searchCacheKey(title, year, meta) {
  const m = meta || {};
  return [String(title || '').trim().toLowerCase(), year || '', m.mediaType || '', m.tmdbId || '',
    m.season || '', m.episode || ''].join('|');
}
async function searchResources(title, year, meta) {
  const key = searchCacheKey(title, year, meta);
  // meta.force：订阅自动查找/等待重试/手动重新搜索时绕过短缓存，确保拿到最新结果
  const hit = meta && meta.force ? null : searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_TTL_MS) return JSON.parse(JSON.stringify(hit.value));
  if (searchInflight.has(key)) return JSON.parse(JSON.stringify(await searchInflight.get(key)));
  const job = searchResourcesOnce(title, year, meta);
  searchInflight.set(key, job);
  try {
    const value = await job;
    // 空结果不缓存（可能是源临时故障），下次搜索立即重试
    if (value.resources.length || value.magnets.length) {
      if (searchCache.size > 200) searchCache.clear();
      searchCache.set(key, { at: Date.now(), value });
    }
    return JSON.parse(JSON.stringify(value));
  } finally { searchInflight.delete(key); }
}
function _clearSearchCache() { searchCache.clear(); searchInflight.clear(); }

module.exports = {
classifyUrl, extractReceiveCode, qualityOf, sizeOf,
dedupeAndSort, only115, searchResources, pluginResource, flushDropLog, _clearSearchCache, sizeToMB, magnetHash, magnetName, isMagnet, PAN_LABEL, PAN_PRIORITY
};
