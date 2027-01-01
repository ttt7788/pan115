'use strict';
/**
* 资源搜索：TG 公开频道预览页（t.me/s/<channel>?q=关键词）并发搜索 +
* 可选 PanSou API。结果统一分类、去重、按画质打分，115 优先。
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
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';

function decodeEntities(s) {
return String(s == null? '': s)
.replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
.replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}
function htmlToText(html) {
return decodeEntities(String(html == null? '': html)
.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|pre)>/gi, '\n').replace(/<[^>]+>/g, ''))
.replace(/\n{3,}/g, '\n\n').trim();
}

/** 解析 t.me/s/<channel> 预览页 → [{id,text,links:[{href,text}]}] */
function parseChannelHtml(html) {
const parts = String(html == null? '': html).split(/<div[^>]*class="[^"]*tgme_widget_message_wrap[^"]*"/i).slice(1);
const out = [];
for (const part of parts) {
try {
const idMatch = /data-post="[^"]*?\/(\d+)"/i.exec(part) || /data-mid="(\d+)"/i.exec(part);
if (!idMatch) continue;
const textMatch = /<div[^>]*class="[^"]*tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(part);
if (!textMatch) continue;
const rawHtml = textMatch[1];
const text = htmlToText(rawHtml).slice(0, 8000);
const links = [];
const re = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
let m;
while ((m = re.exec(rawHtml))) {
const href = decodeEntities(m[1]);
if (href.length <= 4096) links.push({ href, text: htmlToText(m[2]).slice(0, 300)});
if (links.length > 60) break;
}
if (text || links.length) out.push({ id: idMatch[1], text, links});
} catch { /* 单条毒消息跳过 */}
}
return out;
}

const PAN_RULES = [
['115', /(?:115\.com|115cdn\.com|anxia\.com)\/s\/([A-Za-z0-9]+)/i],
['quark', /pan\.quark\.cn\/s\/([A-Za-z0-9]+)/i],
['baidu', /pan\.baidu\.com\/s\/([A-Za-z0-9_-]+)/i],
['aliyun', /(?:aliyundrive\.com|alipan\.com)\/s\/([A-Za-z0-9]+)/i],
['xunlei', /pan\.xunlei\.com\/s\/([A-Za-z0-9_-]+)/i],
['123', /(?:123pan\.com|123684\.com|123865\.com|123912\.com)\/s\/([A-Za-z0-9_-]+)/i],
['tianyi', /cloud\.189\.cn\/(?:t\/|web\/share\?code=)([A-Za-z0-9]+)/i],
['uc', /drive\.uc\.cn\/s\/([A-Za-z0-9]+)/i],
['pikpak', /mypikpak\.com\/s\/([A-Za-z0-9_-]+)/i]
];
const PAN_LABEL = { '115': '115网盘', quark: '夸克', baidu: '百度网盘', aliyun: '阿里云盘', xunlei: '迅雷', '123': '123云盘', tianyi: '天翼云盘', uc: 'UC网盘', pikpak: 'PikPak', magnet: '磁力', ed2k: '电驴'};
const PAN_PRIORITY = { '115': 0, quark: 1, '123': 2, aliyun: 3, baidu: 4, xunlei: 5, tianyi: 6, uc: 7, pikpak: 8, magnet: 9, ed2k: 10};

function classifyUrl(url) {
const u = String(url || '');
if (/^magnet:\?/i.test(u)) return { panType: 'magnet', shareCode: (u.match(/btih:([A-Za-z0-9]+)/i) || [])[1] || ''};
if (/^ed2k:\/\//i.test(u)) return { panType: 'ed2k', shareCode: ''};
for (const [type, re] of PAN_RULES) {
const m = re.exec(u);
if (m) return { panType: type, shareCode: m[1]};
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

/** 从一条 TG 消息提取资源列表 */
function resourcesFromMessage(msg, source) {
const out = [];
const urls = new Set();
for (const l of msg.links || []) urls.add(l.href);
const urlRe = /https?:\/\/[^\s<>"'）)]+/gi;
let m;
while ((m = urlRe.exec(msg.text || ''))) urls.add(m[0].replace(/[，。！？、；：,.;!?]+$/, ''));
const magnetRe = /magnet:\?[^\s<>"']+/gi;
while ((m = magnetRe.exec(msg.text || ''))) urls.add(m[0].replace(/[，。！？、；：,.;!?）)]+$/, ''));
for (const url of urls) {
const c = classifyUrl(url);
if (!c) continue;
const sizeText = sizeOf(msg.text);
const q = qualityOf(msg.text, sizeText);
const dn = c.panType === 'magnet' ? magnetName(url) : '';
const qm = dn ? qualityOf(dn + ' ' + msg.text, sizeText) : q;
out.push({
panType: c.panType,
url: c.panType === 'magnet' ? url : url.split('#')[0],
shareCode: c.panType === 'magnet' ? magnetHash(url) : c.shareCode,
receiveCode: c.panType === 'magnet' ? '' : extractReceiveCode(url, msg.text),
name: dn || cleanName(msg.text, url),
sizeText,
quality: qm.quality,
score: qm.score,
displayScore: qm.displayScore, grade: qm.grade, tags: qm.tags,
summary: qm.summary, cam: qm.cam,
source
});
}
return out;
}

const TG_CHANNEL_TIMEOUT_MS = 25000;
async function fetchChannelSearch(channel, keyword, timeoutMs = TG_CHANNEL_TIMEOUT_MS, fetchImpl = proxyFetch) {
const url = 'https://t.me/s/' + encodeURIComponent(channel) + '?q=' + encodeURIComponent(keyword);
let lastReason = '';
for (let attempt = 1; attempt <= 2; attempt++) {
const ctl = new AbortController();
const timer = setTimeout(() => ctl.abort(), timeoutMs);
try {
const r = await fetchImpl(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9'}, signal: ctl.signal});
if (!r.ok) {
lastReason = 'HTTP ' + r.status;
logger.warn('search', 'TG 频道搜索失败（' + channel + '，域名 t.me，第 ' + attempt + '/2 次）：' + lastReason);
if (r.status < 500) return [];
continue;
}
const html = await readTextCapped(r, 8 * 1024 * 1024);
return parseChannelHtml(html);
} catch (e) {
lastReason = e.name === 'AbortError'
? '连接超时（' + Math.round(timeoutMs / 1000) + ' 秒），代理规则可能让 t.me 直连/被拦截，请在代理软件把 t.me、telegram.org 设为走代理'
: e.message;
logger.warn('search', 'TG 频道搜索失败（' + channel + '，域名 t.me，第 ' + attempt + '/2 次）：' + lastReason);
} finally { clearTimeout(timer);}
if (attempt === 1) await new Promise(r => setTimeout(r, 1000));
}
return [];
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
if (!old || r.score > old.score) seen.set(key, r);
}
return [...seen.values()].sort((a, b) =>
(PAN_PRIORITY[a.panType]?? 99) - (PAN_PRIORITY[b.panType]?? 99) || b.score - a.score);
}

function normalizeForMatch(s) {
return String(s || '').toLowerCase().replace(/[\s·・:：\-—_.,，。!！?？'"《》\[\]()（）]/g, '');
}

/**
* 搜索某部片的资源：TG 频道（用户频道 + 盘搜式频道）并发 + PanSou API。
* 只保留文本与片名相关的消息，避免频道搜索的噪音。
*/
function sizeToMB(text) { return quality.sizeToMB(text); }
/** 插件资源源条目规范化：只收 115 链接与磁力，补齐画质打分字段 */
function pluginResource(x) {
  const url = String((x && x.url) || '').trim();
  const c = classifyUrl(url);
  if (!c || (c.panType !== '115' && c.panType !== 'magnet')) return null;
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

async function searchResources(title, year, meta) {
const cfg = config.get();
const keyword = title;
const tgNames = (cfg.tgChannels || []).filter(c => c && c.enabled !== false).map(c => c.name || c);
const channels = [...new Set([...tgNames, ...(cfg.pansouEnabled ? (cfg.pansouChannels || []) : [])])].filter(Boolean);
const titleKey = normalizeForMatch(title);
const jobs = channels.map(async ch => {
const msgs = await fetchChannelSearch(ch, keyword, Math.max(TG_CHANNEL_TIMEOUT_MS, (cfg.searchTimeoutSec || 15) * 1000));
const out = [];
for (const msg of msgs) {
const head = msg.text.split('\n').slice(0, 2).join('\n');
if (titleKey && !normalizeForMatch(head).includes(titleKey)) continue;
out.push(...resourcesFromMessage(msg, 'TG·' + ch));
}
return out;
});
jobs.push(fetchPansou(keyword));
// 插件资源源（插件中心启用后参与搜索，失败隔离在 plugin.js 内）
jobs.push(require('./plugin').searchPluginResources({
  title, keyword: title, year: year || null,
  mediaType: (meta && meta.mediaType) || '', tmdbId: (meta && meta.tmdbId) || null,
  titleId: (meta && meta.titleId) || '',
  season: (meta && meta.season) || null, episode: (meta && meta.episode) || null
}).then(list => list.map(pluginResource).filter(Boolean)));
logger.info('search', '搜索 115 资源：《' + title + '》频道 ' + channels.length + ' 个' + (cfg.pansouApiUrl ? ' + PanSou API' : ''));
const settled = await Promise.allSettled(jobs);
settled.forEach((r, i) => {
  if (r.status === 'rejected') logger.warn('search', '资源搜索源失败（' + (channels[i] || 'PanSou') + '）：' + (r.reason && r.reason.message || r.reason));
});
const perSource = Math.max(1, cfg.searchPerSourceLimit || 30);
let all = settled.flatMap(s => s.status === 'fulfilled' ? s.value.slice(0, perSource) : []);
const excludes = (cfg.searchExcludeKeywords || []).map(x => String(x).toLowerCase()).filter(Boolean);
if (excludes.length) all = all.filter(r => !excludes.some(k => (r.name || '').toLowerCase().includes(k)));
if (cfg.searchMinSizeMB > 0) all = all.filter(r => sizeToMB(r.sizeText) >= cfg.searchMinSizeMB);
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
logger.info('search', '搜索完成：《' + title + '》找到 ' + result.length + ' 条 115 资源、' + magnets.length + ' 条磁力');
return { resources: result, magnets };
}

module.exports = {
parseChannelHtml, classifyUrl, extractReceiveCode, qualityOf, sizeOf,
resourcesFromMessage, dedupeAndSort, only115, searchResources, pluginResource, sizeToMB, magnetHash, magnetName, isMagnet, PAN_LABEL, PAN_PRIORITY, fetchChannelSearch, TG_CHANNEL_TIMEOUT_MS
};
