'use strict';
/* Gying 资源搜索插件：移植自 PanSou gying.go 核心链路
   登录（用户名密码或 Cookie）→ 搜索页 _obj.search → /res/downurl 详情 → 提取 115/磁力
   含站点浏览器安全验证（PoW）自动求解：远程 PoW / 内嵌 PoW / 旧版哈希枚举。 */
const crypto = require('crypto');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const LINK115 = /https?:\/\/(?:www\.)?(?:115\.com|115cdn\.com|anxia\.com)\/s\/[a-zA-Z0-9_-]+(?:\?[^\s\"'<>]*)?/i;

function activate(ctx) {
  const jar = new Map(); // cookie 名->值，进程内会话
  let loggedIn = false;

  const base = () => {
    let u = String(ctx.config.get('siteUrl') || 'https://www.xn--wcv59z.com').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    return u;
  };
  function collectCookies(resp) {
    let list = [];
    try { list = resp.headers.getSetCookie ? resp.headers.getSetCookie() : []; } catch { /* ignore */ }
    if (!list.length) { const one = resp.headers.get('set-cookie'); if (one) list = [one]; }
    for (const c of list) {
      const m = String(c).match(/^\s*([^=;]+)=([^;]*)/);
      if (m) jar.set(m[1].trim(), m[2].trim());
    }
  }
  function cookieHeader() {
    const parts = [];
    const cfg = String(ctx.config.get('cookie') || '').trim();
    if (cfg) parts.push(cfg.replace(/;+\s*$/, ''));
    for (const [k, v] of jar) parts.push(k + '=' + v);
    return parts.join('; ');
  }
  async function rawRequest(method, url, body) {
    const headers = { 'User-Agent': UA, Accept: 'text/html,application/json,*/*', Referer: base() + '/' };
    const ck = cookieHeader(); if (ck) headers.Cookie = ck;
    if (body != null) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const resp = await ctx.fetch(url, { method, headers, body: body == null ? undefined : body, redirect: 'manual' });
    collectCookies(resp);
    const text = await resp.text();
    return { status: resp.status, text };
  }
  const isChallenge = t => /(浏览器安全验证|正在进行浏览器计算验证|正在确认你是不是机器人|安全验证)/.test(t) &&
    /(const\s+jss\s*=|powSolve-|pow\.worker-|\/res\/pow)/.test(t);
  const isLoginShell = t => /_BT\.PC\.HTML\(['"](?:no)?login['"]\)|未登录，访问受限/.test(t);

  async function solveChallenge(url, text) {
    const m = text.match(/const\s+json\s*=\s*(\{.*?\})\s*;\s*const\s+jss\s*=/s);
    if (!m) { // 远程 PoW：GET /res/pow 取 N/x/t，计算后 POST y
      const powUrl = base() + '/res/pow';
      const got = await rawRequest('GET', powUrl);
      const ch = JSON.parse(got.text);
      const y = computePow(ch);
      const sub = await rawRequest('POST', powUrl, 'y=' + encodeURIComponent(y));
      const r = JSON.parse(sub.text);
      if (!r.success) throw new Error('Gying 浏览器验证失败' + (r.msg ? '：' + r.msg : ''));
      return;
    }
    const ch = JSON.parse(m[1]);
    if (ch.id && ch.N && ch.x && ch.t > 0) { // 内嵌 PoW
      const y = computePow(ch);
      const body = 'action=verify&id=' + encodeURIComponent(ch.id) + '&y=' + encodeURIComponent(y);
      const sub = await rawRequest('POST', url, body);
      const r = JSON.parse(sub.text);
      if (!r.success) throw new Error('Gying 浏览器验证失败' + (r.msg ? '：' + r.msg : ''));
      return;
    }
    if (ch.id && ch.salt && ch.diff > 0 && Array.isArray(ch.challenge)) { // 旧版哈希枚举
      const nonces = ch.challenge.map(target => {
        for (let n = 0; n <= ch.diff; n++) {
          const h = crypto.createHash('sha256').update(String(n) + ch.salt).digest('hex');
          if (h === String(target).toLowerCase()) return n;
        }
        throw new Error('Gying 浏览器验证无法完成');
      });
      const body = 'action=verify&id=' + encodeURIComponent(ch.id) + nonces.map(n => '&nonce[]=' + n).join('');
      const sub = await rawRequest('POST', url, body);
      const r = JSON.parse(sub.text);
      if (!r.success) throw new Error('Gying 浏览器验证失败' + (r.msg ? '：' + r.msg : ''));
      return;
    }
    throw new Error('Gying 浏览器验证数据无效');
  }
  function computePow(ch) {
    const N = BigInt('0x' + ch.N); let y = BigInt('0x' + ch.x);
    const t = Number(ch.t);
    if (!(t > 0) || t > 5000000) throw new Error('Gying PoW 参数无效');
    for (let i = 0; i < t; i++) y = (y * y) % N;
    return y.toString(16);
  }
  async function request(method, url, body) {
    let r = await rawRequest(method, url, body);
    if (isChallenge(r.text)) {
      ctx.log.info('Gying 触发浏览器安全验证，自动求解中…');
      await solveChallenge(url, r.text);
      r = await rawRequest(method, url, body);
      if (isChallenge(r.text)) throw new Error('Gying 浏览器验证后仍被拦截，请检查代理出口或稍后再试');
    }
    return r;
  }
  async function login() {
    const username = String(ctx.config.get('username') || '').trim();
    const password = String(ctx.config.get('password') || '');
    if (!username || !password) return false;
    await request('GET', base() + '/user/login/');
    const body = 'code=&siteid=1&dosubmit=1&cookietime=10506240&username=' +
      encodeURIComponent(username) + '&password=' + encodeURIComponent(password);
    const r = await request('POST', base() + '/user/login', body);
    let code = null;
    try { code = JSON.parse(r.text).code; } catch { /* 非 JSON */ }
    if (Number(code) !== 200) throw new Error('Gying 登录失败，请检查插件配置里的用户名密码');
    loggedIn = true;
    ctx.log.info('Gying 登录成功');
    return true;
  }
  async function ensureSession() {
    if (loggedIn || String(ctx.config.get('cookie') || '').trim()) return;
    if (!(await login())) throw new Error('Gying 未配置：请在插件中心填用户名密码或 Cookie');
  }
function parseSearch(text) {
const at = text.search(/_obj\s*\.\s*search\s*=\s*\{/);
if (at < 0) return null;
const start = text.indexOf('{', at);
// 平衡大括号提取 JSON（字符串内的括号/转义不计数），避免非贪婪正则被标题里的 "};" 截断
let depth = 0, inStr = false, esc = false;
for (let i = start; i < text.length; i++) {
const c = text[i];
if (inStr) {
if (esc) esc = false;
else if (c === '\\') esc = true;
else if (c === '"') inStr = false;
continue;
}
if (c === '"') inStr = true;
else if (c === '{') depth++;
else if (c === '}' && --depth === 0) {
try { return JSON.parse(text.slice(start, i + 1));} catch { return null;}
}
}
return null;
}
const normTitle = s => String(s || '').replace(/[\s：:·・\-_—–.。!！?？,，、'’"“”()（）[\]/\\]/g, '').toLowerCase();
/** 搜索关键词候选：全名 → 主标题（冒号/破折号前）→ 去标点全名。全名含副标题时站点常搜不到，主标题兜底。 */
function keywordsFor(title) {
const full = String(title || '').trim();
const main = full.split(/[：:—–\-]/)[0].trim();
const bare = full.replace(/[：:·・\-_—–\s]/g, '');
return [...new Set([full, main, bare].filter(k => k && k.length >= 2))].slice(0, 3);
}
function scoreItem(x, title, year, mediaType) {
const xt = normTitle(x.title), want = normTitle(title);
const main = normTitle(String(title || '').split(/[：:—–\-]/)[0]);
const sub = want.startsWith(main)? want.slice(main.length): '';
let s = 0;
if (xt && want && xt.includes(want)) s += 6; // 结果标题含全名才算强匹配（只有主标题相同是另一部片，走下面弱匹配）
else if (main && xt.includes(main)) s += sub && xt.includes(sub)? 6: 3;
if (year && Number(x.year) === Number(year)) s += 2;
if (mediaType === 'movie' && x.type === 'mv') s += 1;
if (mediaType === 'tv' && (x.type === 'tv' || x.type === 'ac')) s += 1;
return s;
}
const asArray = v => Array.isArray(v)? v: (v && typeof v === 'object'? Object.values(v): []);
function extract(detail, resultTitle, includeMagnet, stats) {
const out = []; const seen = new Set();
const pan = detail.panlist || {};
const urls = asArray(pan.url), codes = asArray(pan.p), names = asArray(pan.name);
const types = asArray(pan.type), tnames = asArray(pan.tname);
if (stats) { stats.panTotal = urls.length; stats.pan115 = 0; stats.ignored = 0; stats.magnet = 0;}
for (let i = 0; i < urls.length; i++) {
const raw = String(urls[i] || '').trim();
// 是否 115：链接域名 / 类型编码 5 / 类型名含 115（对照 gying.go gyingPanTypeMap）
const typeName = String(tnames[Number(types[i])] || '');
const is115 = /(?:115\.com|115cdn\.com|anxia\.com)/i.test(raw) || Number(types[i]) === 5 || typeName.includes('115');
if (!is115) { if (stats) stats.ignored++; continue;} // 只收 115，其他网盘忽略
let url = '';
const hit = raw.match(LINK115);
if (hit) url = hit[0];
else if (/^[a-zA-Z0-9]{6,}$/.test(raw)) url = 'https://115.com/s/' + raw; // 裸分享码
if (!url) { if (stats) stats.ignored++; continue;}
const shareKey = url.replace(/[?#].*$/, '').toLowerCase();
if (seen.has(shareKey)) continue;
seen.add(shareKey);
let code = String(codes[i] || '').trim();
const inUrl = url.match(/[?&](?:password|pwd)=([a-zA-Z0-9]{4,8})/i);
const inText = raw.match(/(?:访问码|提取码|密码)[:：]\s*([a-zA-Z0-9]{4,8})/);
if (inUrl) code = inUrl[1];
else if (inText) code = inText[1];
if (!/^[a-zA-Z0-9]{4,8}$/.test(code)) code = '';
url = url.replace(/[?#].*$/, '');
const name = String(names[i] || '').trim();
out.push({ url, name: name &&!name.includes(resultTitle)? resultTitle + ' ' + name: (name || resultTitle), receiveCode: code});
if (stats) stats.pan115++;
}
if (includeMagnet) {
const list = (detail.downlist && detail.downlist.list) || {};
const hashes = asArray(list.m), titles = asArray(list.t), sizes = asArray(list.s);
const pushMagnet = (hash, name, size) => {
hash = String(hash || '').trim().toLowerCase();
if (!/^[a-f0-9]{40}$/.test(hash) || seen.has('magnet:' + hash)) return;
seen.add('magnet:' + hash);
name = String(name || '').trim(); size = String(size || '').trim();
out.push({
url: 'magnet:?xt=urn:btih:' + hash + (name? '&dn=' + encodeURIComponent(name): ''),
name: name &&!name.includes(resultTitle)? resultTitle + ' ' + name: (name || resultTitle),
sizeText: /^\d+(\.\d+)?\s*(GB|MB|TB)$/i.test(size)? size: ''
});
if (stats) stats.magnet++;
};
for (let i = 0; i < hashes.length; i++) pushMagnet(hashes[i], titles[i] || sizes[i], sizes[i]);
// 兜底：downlist 其他字段里直接给了完整磁力链接
for (const v of Object.values(list)) {
for (const cell of asArray(v)) {
const m = String(cell || '').match(/magnet:\?xt=urn:btih:([a-fA-F0-9]{40})/);
if (m) pushMagnet(m[1], '', '');
}
}
}
return out;
}
async function fetchSearchItems(keyword) {
const url = base() + '/search?q=' + encodeURIComponent(keyword) + '&type=0&mode=2';
const r = await request('GET', url);
if (r.status === 403 || isLoginShell(r.text)) { const e = new Error('need-login'); e.needLogin = true; throw e;}
if (r.status!== 200) throw new Error('Gying 搜索请求失败 HTTP ' + r.status + '（站点可能拒绝当前网络出口，请检查统一代理）');
const data = parseSearch(r.text);
if (!data ||!data.l) {
ctx.log.warn('Gying 搜索「' + keyword + '」：搜索页无结果数据（可能未登录或站点改版）');
return [];
}
const L = data.l;
const items = [];
const ids = asArray(L.i), titles = asArray(L.title), types = asArray(L.d), years = asArray(L.year);
for (let i = 0; i < ids.length; i++) {
if (titles[i] == null || types[i] == null) continue;
items.push({ id: ids[i], type: types[i], title: String(titles[i]), year: Number(years[i]) || 0});
}
return items;
}
async function searchOnce(title, year, mediaType) {
const keywords = keywordsFor(title);
let items = [], matched = [];
for (const kw of keywords) {
const found = await fetchSearchItems(kw);
const seenId = new Set(items.map(x => x.type + '/' + x.id));
for (const x of found) if (!seenId.has(x.type + '/' + x.id)) items.push(x);
matched = items.filter(x => scoreItem(x, title, year, mediaType) >= 5);
ctx.log.info('Gying 搜索「' + kw + '」：结果 ' + found.length + ' 条，匹配《' + title + '》' + matched.length + ' 条');
if (matched.length) break; // 已匹配到就不再换关键词
}
const maxDetails = Math.min(20, Math.max(1, Number(ctx.config.get('maxDetails')) || 8));
let picked = matched.slice().sort((a, b) => scoreItem(b, title, year, mediaType) - scoreItem(a, title, year, mediaType));
if (!picked.length) {
// 无强匹配：退到主标题弱匹配（≥3），再不行用站点相关性前几条兜底（别名/英文名场景）
const weak = items.filter(x => scoreItem(x, title, year, mediaType) >= 3)
.sort((a, b) => scoreItem(b, title, year, mediaType) - scoreItem(a, title, year, mediaType));
picked = weak.length? weak: items;
if (picked.length) ctx.log.info('Gying 无强匹配，退到' + (weak.length? '主标题弱匹配': '站点相关性') + '查详情 ' + Math.min(picked.length, maxDetails) + ' 条');
}
picked = picked.slice(0, maxDetails);
if (!picked.length) {
ctx.log.warn('Gying 搜索《' + title + '》：关键词 ' + keywords.join(' / ') + ' 均无结果（站内可能暂无此片，或登录状态失效）');
return [];
}
const includeMagnet = ctx.config.get('includeMagnet')!== false;
const results = [];
const totals = { panTotal: 0, pan115: 0, ignored: 0, magnet: 0};
await Promise.all(picked.map(async x => {
try {
const d = await request('GET', base() + '/res/downurl/' + encodeURIComponent(x.type) + '/' + encodeURIComponent(x.id));
if (d.status === 403 || isLoginShell(d.text)) { const e = new Error('need-login'); e.needLogin = true; throw e;}
let detail;
try { detail = JSON.parse(d.text);} catch { throw new Error('详情接口返回非 JSON（HTTP ' + d.status + '）');}
if (Number(detail.code) === 403) { const e = new Error('need-login'); e.needLogin = true; throw e;}
const label = x.title + (x.year? ' (' + x.year + ')': '');
const stats = {};
const got = extract(detail, label, includeMagnet, stats);
totals.panTotal += stats.panTotal || 0; totals.pan115 += stats.pan115 || 0;
totals.ignored += stats.ignored || 0; totals.magnet += stats.magnet || 0;
results.push(...got);
} catch (e) { if (e.needLogin) throw e; ctx.log.warn('Gying 详情获取失败（' + x.title + '）：' + e.message);}
}));
ctx.log.info('Gying《' + title + '》详情 ' + picked.length + ' 条：网盘链接 ' + totals.panTotal +
' 条，其中 115 ' + totals.pan115 + ' 条、磁力 ' + totals.magnet + ' 条、其他网盘忽略 ' + totals.ignored + ' 条');
return results;
}

  ctx.registerResourceSource('Gying', async ({ title, year, mediaType }) => {
    await ensureSession();
    try {
      return await searchOnce(title, year, mediaType);
    } catch (e) {
      if (!e.needLogin) throw e;
      ctx.log.warn('Gying 登录失效，尝试重新登录…');
      loggedIn = false; jar.clear();
      if (!(await login())) throw new Error('Gying 登录失效：请更新插件配置里的 Cookie，或填用户名密码自动登录');
      return searchOnce(title, year, mediaType);
    }
  });
  // 供自检 mock 解析
  module.exports._test = { parseSearch, extract, keywordsFor, scoreItem };
}
module.exports = { activate };
