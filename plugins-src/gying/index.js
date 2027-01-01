'use strict';
/* Gying 资源搜索插件：移植自 PanSou gying.go 核心链路
   登录（用户名密码或 Cookie）→ 搜索页 _obj.search → /res/downurl 详情 → 提取 115/磁力
   含站点浏览器安全验证（PoW）自动求解：远程 PoW / 内嵌 PoW / 旧版哈希枚举。 */
const crypto = require('crypto');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const LINK115 = /https?:\/\/(?:115\.com|115cdn\.com|anxia\.com)\/s\/[a-zA-Z0-9]+(?:\?password=[a-zA-Z0-9]{4,8})?/;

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
    const m = text.match(/_obj\s*\.\s*search\s*=\s*(\{.*?\})\s*;/s);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  }
  function extract(detail, resultTitle, includeMagnet) {
    const out = []; const seen = new Set();
    const pan = detail.panlist || {};
    const urls = pan.url || [];
    for (let i = 0; i < urls.length; i++) {
      const raw = String(urls[i] || '').replace(/[（(]\s*访问码[:：][^)）]+[)）]/g, '').trim();
      const hit = raw.match(LINK115);
      if (!hit) continue; // 只收 115，其他网盘忽略
      const url = hit[0];
      if (seen.has(url.toLowerCase())) continue;
      seen.add(url.toLowerCase());
      let code = String((pan.p || [])[i] || '').trim();
      const inUrl = url.match(/[?&]password=([a-zA-Z0-9]{4,8})/i);
      if (inUrl) code = inUrl[1];
      if (!/^[a-zA-Z0-9]{4,8}$/.test(code)) code = '';
      const name = String((pan.name || [])[i] || '').trim();
      out.push({ url, name: name && !name.includes(resultTitle) ? resultTitle + ' ' + name : (name || resultTitle), receiveCode: code });
    }
    if (includeMagnet) {
      const list = (detail.downlist && detail.downlist.list) || {};
      const hashes = list.m || [];
      for (let i = 0; i < hashes.length; i++) {
        const hash = String(hashes[i] || '').trim().toLowerCase();
        if (!/^[a-f0-9]{40}$/.test(hash) || seen.has('magnet:' + hash)) continue;
        seen.add('magnet:' + hash);
        const name = String((list.t || [])[i] || (list.s || [])[i] || '').trim();
        const size = String((list.s || [])[i] || '').trim();
        out.push({
          url: 'magnet:?xt=urn:btih:' + hash + (name ? '&dn=' + encodeURIComponent(name) : ''),
          name: name && !name.includes(resultTitle) ? resultTitle + ' ' + name : (name || resultTitle),
          sizeText: /^\d+(\.\d+)?\s*(GB|MB|TB)$/i.test(size) ? size : ''
        });
      }
    }
    return out;
  }
  async function searchOnce(title, year, mediaType) {
    const url = base() + '/search?q=' + encodeURIComponent(title) + '&type=0&mode=2';
    const r = await request('GET', url);
    if (r.status === 403 || isLoginShell(r.text)) { const e = new Error('need-login'); e.needLogin = true; throw e; }
    if (r.status !== 200) throw new Error('Gying 搜索请求失败 HTTP ' + r.status + '（站点可能拒绝当前网络出口，请检查统一代理）');
    const data = parseSearch(r.text);
    if (!data || !data.l) { ctx.log.warn('Gying 搜索页无结果数据（可能未登录或站点改版）'); return []; }
    const L = data.l;
    const items = [];
    for (let i = 0; i < (L.i || []).length; i++) {
      if (!L.title || !L.d || L.title[i] == null || L.d[i] == null) continue;
      items.push({ id: L.i[i], type: L.d[i], title: String(L.title[i]), year: (L.year || [])[i] || 0 });
    }
    // 匹配：片名包含优先，年份一致优先，类型（mv 电影 / tv·ac 剧集）一致优先
    const norm = s => String(s).replace(/[\s：:·・\-_]/g, '').toLowerCase();
    const want = norm(title);
    items.sort((a, b) => score(b) - score(a));
    function score(x) {
      let s = 0;
      if (norm(x.title).includes(want) || want.includes(norm(x.title))) s += 4;
      if (year && x.year === year) s += 2;
      if (mediaType === 'movie' && x.type === 'mv') s += 1;
      if (mediaType === 'tv' && (x.type === 'tv' || x.type === 'ac')) s += 1;
      return s;
    }
    const matched = items.filter(x => score(x) >= 4);
    const picked = (matched.length ? matched : items).slice(0, Math.min(20, Math.max(1, Number(ctx.config.get('maxDetails')) || 8)));
    const includeMagnet = ctx.config.get('includeMagnet') !== false;
    const results = [];
    await Promise.all(picked.map(async x => {
      try {
        const d = await request('GET', base() + '/res/downurl/' + encodeURIComponent(x.type) + '/' + encodeURIComponent(x.id));
        if (d.status === 403 || isLoginShell(d.text)) { const e = new Error('need-login'); e.needLogin = true; throw e; }
        const detail = JSON.parse(d.text);
        if (Number(detail.code) === 403) { const e = new Error('need-login'); e.needLogin = true; throw e; }
        const label = x.title + (x.year ? ' (' + x.year + ')' : '');
        results.push(...extract(detail, label, includeMagnet));
      } catch (e) { if (e.needLogin) throw e; ctx.log.warn('Gying 详情获取失败：' + e.message); }
    }));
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
  module.exports._test = { parseSearch, extract };
}
module.exports = { activate };
