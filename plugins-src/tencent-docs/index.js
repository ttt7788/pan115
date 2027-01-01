'use strict';
/* 腾讯文档资源搜索插件：免登录拉取公开智能表格（smartsheet）数据，本地缓存后按片名匹配。
接口：GET https://docs.qq.com/dop-api/opendoc?normal=1&noEscape=1&outformat=1&id=<文档id>[&tab=<工作表id>]
响应 clientVars.collab_client_vars.initialAttributedText.text[0]：
workbook 工作表清单（JSON 字符串）
smartsheet [[{t:3005,c:{1:sheetId,3:{3:字段定义,4:[视图]}}},
{t:3028,c:{1:sheetId,2:{1:{行id:{1:{字段id:单元格}}}}}}]]（JSON 字符串）
一次请求只返回一个工作表数据，需带 tab 逐表拉取；startrow/endrow 分页（服务端忽略时靠行 id 去重止步）。
单元格：文本 {"1":[{"1":"text","2":"值"}]}；单选 {"17":["选项id"]}；日期 {"4":"毫秒"}；
数字/公式 {"36":{"1":"内嵌JSON"}}；超链接等未知形态从单元格 JSON 里兜底提取 115 链接。 */
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const DEFAULT_DOCS = [
{ key: 'enableDoc1', name: '115 链接', url: 'https://docs.qq.com/sheet/DQmlyUG1zdmZwVkdl'},
{ key: 'enableDoc2', name: '5000T持续更新中', url: 'https://docs.qq.com/smartsheet/DU0JQR3lkS1huck9U'}
];
const PAGE_ROWS = 2000;
const MAX_PAGES = 30;
const MAX_ROWS_PER_DOC = 60000;
const LINK_RE = /https?:\/\/(?:www\.)?(?:115\.com|115cdn\.com|anxia\.com)\/s\/[A-Za-z0-9_-]+(?:\?[^\s"'<>）)]*)?/gi;

function docIdFromUrl(url) {
const m = String(url || '').match(/docs\.qq\.com\/(?:smartsheet|sheet|doc)\/([A-Za-z0-9_-]+)/i);
return m? m[1]: '';
}
function parseDocUrls(raw) {
const out = [];
for (const part of String(raw || '').split(/[\n,，;；]+/)) {
const url = part.trim();
if (url && docIdFromUrl(url) &&!out.includes(url)) out.push(url);
if (out.length >= 10) break;
}
return out;
}
function parseJson(raw, fallback) {
if (typeof raw!== 'string' ||!raw) return fallback;
try { return JSON.parse(raw);} catch { return fallback;}
}
function optionNames(def, typeNo) {
const map = new Map();
const dict = def && def[String(typeNo)] && def[String(typeNo)]['3'];
if (Array.isArray(dict)) for (const it of dict) {
if (it && typeof it['1'] === 'string' && typeof it['2'] === 'string') map.set(it['1'], it['2']);
}
return map;
}
/** 单元格 → 文本（未知形态返回空，链接另从原始 JSON 兜底提取） */
function cellText(cell, def) {
if (!cell || typeof cell!== 'object') return '';
if (Array.isArray(cell['1'])) {
const t = cell['1'].map(r => (r && typeof r['2'] === 'string'? r['2']: '')).join('');
if (t) return t;
}
const formula = cell['36'];
if (formula && typeof formula['1'] === 'string') {
try {
const first = (JSON.parse(formula['1']).data || [])[0] || {};
if (typeof first.text === 'string' && first.text) return first.text;
if (typeof first.number === 'number') return String(first.number);
} catch { /* 忽略 */}
}
for (const typeNo of [17, 7]) {
const ids = cell[String(typeNo)];
if (Array.isArray(ids) && ids.length) {
const names = optionNames(def, typeNo);
return ids.map(id => names.get(String(id)) || String(id)).join('、');
}
}
if (typeof cell['2'] === 'number' || typeof cell['2'] === 'string') return String(cell['2']);
// 超链接/附件等：把单元格里所有字符串拼出来供链接提取
const strs = [];
(function walk(v, depth) {
if (depth > 6 || strs.length > 50) return;
if (typeof v === 'string') { if (v.length <= 2000) strs.push(v); return;}
if (Array.isArray(v)) return v.forEach(x => walk(x, depth + 1));
if (v && typeof v === 'object') Object.values(v).forEach(x => walk(x, depth + 1));
})(cell, 0);
return strs.join(' ');
}
/** 解析 opendoc 响应中一个工作表 → {sheets:[{id,name}], sheetId, header:[列名], rows:[[文本…]]} */
function parseOpendoc(data, tabId) {
const clientVars = (data && data.clientVars) || {};
const collab = clientVars.collab_client_vars || {};
const slot = (((collab.initialAttributedText || {}).text) || [])[0] || {};
const sheets = parseJson(slot.workbook, []).filter(s => s && s.id)
.map(s => ({ id: String(s.id), name: String(s.name || s.id)}));
const targetId = tabId || (typeof collab.padSubId === 'string'? collab.padSubId: '') || (sheets[0] && sheets[0].id) || '';
const messages = parseJson(slot.smartsheet, []).flat().filter(m => m && typeof m === 'object');
const meta = messages.find(m => m.t === 3005 && m.c && String(m.c['1']) === String(targetId));
const dataMsg = messages.find(m => m.t === 3028 && m.c && String(m.c['1']) === String(targetId));
if (!meta &&!dataMsg) return { sheets, sheetId: targetId, header: [], rows: [], rowIds: []};
const metaInner = (meta && meta.c && meta.c['3']) || {};
const fieldDefs = metaInner['3'] || {};
const views = Array.isArray(metaInner['4'])? metaInner['4']: [];
const viewLayout = (views[0] && views[0]['4']) || {};
const cellRows = ((dataMsg && dataMsg.c && dataMsg.c['2']) || {})['1'] || {};
const viewFieldIds = Array.isArray(viewLayout['2'])? viewLayout['2'].map(String): [];
const fieldIds = viewFieldIds.length? viewFieldIds: Object.keys(fieldDefs);
const header = fieldIds.map(fid => {
const def = fieldDefs[fid];
return def && typeof def['30'] === 'string'? def['30']: fid;
});
const viewRowIds = Array.isArray(viewLayout['1'])? viewLayout['1'].map(String): [];
const rowIds = viewRowIds.length? viewRowIds.filter(id => cellRows[id]): Object.keys(cellRows);
const rows = [];
const keptIds = [];
for (const rowId of rowIds) {
const byField = (cellRows[rowId] && cellRows[rowId]['1']) || {};
const cells = fieldIds.map(fid => cellText(byField[fid], fieldDefs[fid]).trim());
if (cells.every(c =>!c)) continue;
rows.push(cells);
keptIds.push(rowId);
}
return { sheets, sheetId: targetId, header, rows, rowIds: keptIds};
}
/** 一行表格 → 资源条目（无 115 链接或已失效返回 null） */
function rowToResource(header, cells, sheetName) {
const col = names => header.findIndex(h => names.some(n => String(h).includes(n)));
const validityIdx = col(['有效性', '有效', '状态']);
if (validityIdx >= 0 && /失效|无效|过期|已删|不可用/.test(cells[validityIdx] || '')) return null;
const linkIdx = col(['分享链接', '链接', '地址', 'URL', 'url']);
const codeIdx = col(['提取码', '密码', 'password']);
const nameIdx = col(['名称', '片名', '标题', '名字']);
const yearIdx = col(['年份', '年代']);
const sizeIdx = col(['大小', '体积', '容量']);
const tmdbIdx = col(['TMDB', 'tmdb']);
const linkText = (linkIdx >= 0? cells[linkIdx]: '') || cells.join(' ');
const urls = [...new Set((linkText.match(LINK_RE) || []).concat(cells.join(' ').match(LINK_RE) || []))];
if (!urls.length) return null;
const name = (nameIdx >= 0 && cells[nameIdx]) || cells.find(c => c &&!LINK_RE.test(c)) || sheetName || '';
LINK_RE.lastIndex = 0;
const yearMatch = String((yearIdx >= 0 && cells[yearIdx]) || name).match(/(19|20)\d{2}/);
return urls.map(url => {
let receiveCode = codeIdx >= 0? String(cells[codeIdx] || '').trim(): '';
const pwd = url.match(/[?&](?:password|pwd)=([A-Za-z0-9]{4,8})/i);
if (!receiveCode && pwd) receiveCode = pwd[1];
return {
url: url.replace(/[?&](?:password|pwd)=[A-Za-z0-9]+/i, '').replace(/\?$/, ''),
name: String(name).trim(),
year: yearMatch? Number(yearMatch[0]): null,
sizeText: sizeIdx >= 0? String(cells[sizeIdx] || '').trim(): '',
receiveCode,
tmdbId: tmdbIdx >= 0? (String(cells[tmdbIdx] || '').match(/\d+/) || [null])[0]: null,
sheet: sheetName || ''
};
});
}
function normalize(s) {
return String(s || '').toLowerCase().replace(/[\s·・:：\-—_.,，。!！?？'"“”‘’()（）\[\]]/g, '');
}
function matchResources(entries, { title, year, tmdbId}) {
const q = normalize(title);
if (!q) return [];
const main = normalize(String(title || '').split(/[：:]/)[0]);
const scored = [];
for (const e of entries) {
const n = normalize(e.name);
let score = 0;
if (tmdbId && e.tmdbId && String(e.tmdbId) === String(tmdbId)) score = 100;
else if (n === q) score = 90;
else if (n.includes(q) || q.includes(n)) score = 70;
else if (main && main!== q && n.includes(main)) score = 40;
else continue;
if (year && e.year) score += e.year === Number(year)? 10: -30;
if (score <= 0) continue;
scored.push({...e, _score: score});
}
scored.sort((a, b) => b._score - a._score);
const seen = new Set();
return scored.filter(e =>!seen.has(e.url) && seen.add(e.url)).slice(0, 100)
.map(e => ({ url: e.url, name: e.name + (e.year &&!e.name.includes(String(e.year))? ' (' + e.year + ')': ''), sizeText: e.sizeText || undefined, receiveCode: e.receiveCode || undefined}));
}

function activate(ctx) {
let cache = null; // {at, docsKey, entries:[…]}
let loading = null; // 进行中的刷新 Promise
const cacheFile = () => {
try { return ctx.plugin && ctx.plugin.dir? path.join(ctx.plugin.dir, 'cache.json'): null;} catch { return null;}
};
function loadDiskCache() {
const f = cacheFile();
if (!f) return;
try {
const c = JSON.parse(fs.readFileSync(f, 'utf8'));
if (c && Array.isArray(c.entries)) cache = c;
} catch { /* 无缓存 */}
}
loadDiskCache();

function docs() {
const out = [];
for (const d of DEFAULT_DOCS) if (ctx.config.get(d.key)!== false) out.push(d);
for (const url of parseDocUrls(ctx.config.get('docUrls'))) {
if (!out.some(d => docIdFromUrl(d.url) === docIdFromUrl(url))) out.push({ name: '自定义文档', url});
}
return out;
}
async function fetchOpendoc(docId, tabId, startrow) {
const params = new URLSearchParams({ normal: '1', noEscape: '1', outformat: '1', id: docId});
if (tabId) params.set('tab', tabId);
if (startrow!= null) { params.set('startrow', String(startrow)); params.set('endrow', String(startrow + PAGE_ROWS));}
const res = await ctx.fetch('https://docs.qq.com/dop-api/opendoc?' + params, {
headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', Referer: 'https://docs.qq.com/'},
signal: AbortSignal.timeout(25000)
});
if (!res.ok) throw new Error('HTTP ' + res.status);
const text = await res.text();
try { return JSON.parse(text);} catch { /* JSONP 兜底 */}
const m = text.match(/clientVarsCallback\("([\s\S]*)"\)/);
if (m) return JSON.parse(m[1].replace(/&#34;/g, '"'));
throw new Error('响应不是 JSON');
}
async function fetchDoc(doc) {
const docId = docIdFromUrl(doc.url);
const first = parseOpendoc(await fetchOpendoc(docId, '', null), '');
const sheets = first.sheets.length? first.sheets: [{ id: first.sheetId, name: doc.name}];
const entries = [];
for (const sheet of sheets) {
const seenRowIds = new Set();
for (let page = 0; page < MAX_PAGES; page++) {
const parsed = (page === 0 && sheet.id === first.sheetId && first.rows.length)
? first
: parseOpendoc(await fetchOpendoc(docId, sheet.id, page * PAGE_ROWS), sheet.id);
let added = 0;
parsed.rows.forEach((cells, i) => {
const rid = parsed.rowIds[i] || (sheet.id + ':' + cells.join('|'));
if (seenRowIds.has(rid)) return;
seenRowIds.add(rid);
added++;
const rs = rowToResource(parsed.header, cells, sheet.name);
if (rs) entries.push(...rs);
});
if (!parsed.rows.length || added === 0 || parsed.rows.length < PAGE_ROWS) break;
if (entries.length >= MAX_ROWS_PER_DOC) break;
}
if (entries.length >= MAX_ROWS_PER_DOC) break;
}
ctx.log.info('腾讯文档「' + doc.name + '」拉取完成：' + sheets.length + ' 个工作表，' + entries.length + ' 条 115 资源');
return entries;
}
async function refresh() {
const list = docs();
const docsKey = list.map(d => d.url).join('|');
const all = [];
for (const doc of list) {
try { all.push(...await fetchDoc(doc));}
catch (e) { ctx.log.warn('腾讯文档「' + doc.name + '」拉取失败：' + (e && e.message || e));}
}
if (all.length) {
cache = { at: Date.now(), docsKey, entries: all};
const f = cacheFile();
if (f) { try { fs.writeFileSync(f, JSON.stringify(cache));} catch { /* 缓存写失败不影响搜索 */}}
}
return cache;
}
function ensureFresh() {
const hours = Math.min(168, Math.max(1, Number(ctx.config.get('cacheHours')) || 12));
const docsKey = docs().map(d => d.url).join('|');
const fresh = cache && cache.docsKey === docsKey && Date.now() - cache.at < hours * 3600e3;
if (fresh) return Promise.resolve(cache);
if (!loading) loading = refresh().catch(() => cache).finally(() => { loading = null;});
// 有旧缓存先用旧的，后台刷新；无缓存等拉取（搜索总超时 30 秒，留余量）
if (cache && cache.entries.length) return Promise.resolve(cache);
return Promise.race([loading, new Promise(r => setTimeout(() => r(cache), 25000))]);
}
// 启用后后台预热，首次搜索不用等全量拉取
ensureFresh().catch(() => {});

ctx.registerResourceSource('腾讯文档资源', async ({ title, year, tmdbId}) => {
const c = await ensureFresh();
if (!c ||!c.entries.length) {
ctx.log.warn('腾讯文档资源：缓存为空（拉取中或拉取失败），本次无结果');
return [];
}
return matchResources(c.entries, { title, year, tmdbId});
});
}

module.exports = { activate, _test: { docIdFromUrl, parseDocUrls, parseOpendoc, rowToResource, matchResources, cellText}};
