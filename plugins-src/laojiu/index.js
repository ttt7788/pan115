'use strict';
/* 老九网盘资源搜索插件（pan.l9.lc，老九网盘资源数据库）。
   不用官方 API（申请未通过）：解析公开页面——
   搜索页 /?search=<片名>&platform=115 → 结果卡片标题 + 详情链接 /r/<代码>；
   详情页 /r/<代码> → 「网盘资源」区里的 115 分享链接/提取码与磁力。
   免登录、无验证码（2027-01-01 实测公开页可直接打开）。
   只收 115 与磁力，其他网盘（百度/夸克/阿里等）忽略。请求走统一代理（ctx.fetch）。 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const DETAIL_CONCURRENCY = 3;

function decodeEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}
function htmlToText(html) {
  return decodeEntities(String(html == null ? '' : html)
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
/** 还原页面内嵌 JSON 里的转义链接（\/ 、\u0026 等） */
function unescapeEmbedded(s) {
  return String(s == null ? '' : s)
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&').replace(/\\u003d/gi, '=').replace(/\\u003f/gi, '?');
}

function normalizeForMatch(s) {
  return String(s || '').toLowerCase().replace(/[\s·・:：\-—_.,，。!！?？'"《》\[\]()（）]/g, '');
}

/** 解析搜索页 → [{code, title}]（详情链接 /r/<代码>，标题取其前最近的标题文本） */
function parseSearchHtml(html) {
  const src = unescapeEmbedded(html);
  const out = [];
  const seen = new Set();
  const re = /href=["'](?:https?:\/\/[^"']*?)?\/r\/([A-Za-z0-9_-]{3,32})["']/gi;
  let m;
  while ((m = re.exec(src))) {
    const code = m[1];
    if (seen.has(code)) continue;
    // 标题：链接位置往前找最近的 <h1-h4>…</h>，没有则找链接自身文本/前后文本
    const before = src.slice(Math.max(0, m.index - 4000), m.index);
    const heads = [...before.matchAll(/<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/gi)];
    let title = heads.length ? htmlToText(heads[heads.length - 1][1]) : '';
    if (!title) {
      const after = src.slice(m.index, m.index + 600);
      const aText = /<a[^>]*>([\s\S]*?)<\/a>/i.exec(after);
      title = aText ? htmlToText(aText[1]) : '';
      if (!title || title === '详情') title = htmlToText(before.slice(-500)).split('\n').filter(Boolean).pop() || '';
    }
    title = title.replace(/\s+/g, ' ').trim().slice(0, 160);
    seen.add(code);
    out.push({ code, title });
  }
  return out;
}

const LINK115_RE = /(?:115\.com|115cdn\.com|anxia\.com)\/s\/([A-Za-z0-9]+)/i;
function magnetHash(url) {
  const m = /xt=urn:btih:([A-Za-z0-9]{32,40})/i.exec(String(url || ''));
  return m ? m[1].toLowerCase() : '';
}
function magnetName(url) {
  const m = /[?&]dn=([^&]+)/i.exec(String(url || ''));
  if (!m) return '';
  try { return decodeURIComponent(m[1].replace(/\+/g, ' ')).slice(0, 160); } catch { return ''; }
}
function extractReceiveCode(url, contextText) {
  let m = /[?&](?:password|pwd|receive_code)=([A-Za-z0-9]{4,8})/i.exec(url);
  if (m) return m[1];
  m = /(?:提取码|访问码|密码|提取密碼)\s*[:：]?\s*([A-Za-z0-9]{4,8})/.exec(contextText || '');
  return m ? m[1] : '';
}
function sizeOf(text) {
  const m = /(\d+(?:\.\d+)?)\s*(TB|GB|MB|G|M)\b/i.exec(String(text || ''));
  if (!m) return '';
  return m[1] + m[2].toUpperCase().replace(/^G$/, 'GB').replace(/^M$/, 'MB');
}

/** 解析详情页 → [{url,name,sizeText,receiveCode}]，只收 115/磁力 */
function parseDetailHtml(html, fallbackTitle, includeMagnet) {
  const src = decodeEntities(unescapeEmbedded(html));
  const text = htmlToText(src);
  const urls = new Set();
  let m;
  const hrefRe = /(?:href|data-url|data-link|data-clipboard-text)=["']([^"']+)["']/gi;
  while ((m = hrefRe.exec(src))) urls.add(m[1].trim());
  const urlRe = /https?:\/\/[^\s<>"'）)]+/gi;
  while ((m = urlRe.exec(src))) urls.add(m[0].replace(/[，。！？、；：,.;!?]+$/, ''));
  const magnetRe = /magnet:\?[^\s<>"']+/gi;
  while ((m = magnetRe.exec(src))) urls.add(m[0].replace(/[，。！？、；：,.;!?）)]+$/, ''));
  const out = [];
  const seen = new Set();
  for (const url of urls) {
    if (LINK115_RE.test(url)) {
      const clean = url.split('#')[0];
      const key = '115:' + LINK115_RE.exec(clean)[1];
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        url: clean,
        name: (fallbackTitle || clean).slice(0, 160),
        sizeText: sizeOf(fallbackTitle) || sizeOf(text),
        receiveCode: extractReceiveCode(clean, text)
      });
    } else if (includeMagnet && /^magnet:\?/i.test(url) && magnetHash(url)) {
      const key = 'magnet:' + magnetHash(url);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        url,
        name: magnetName(url) || (fallbackTitle || url).slice(0, 160),
        sizeText: sizeOf(fallbackTitle) || sizeOf(text),
        receiveCode: ''
      });
    }
  }
  return out;
}

/** 标题相关性：含片名（去标点后）；年份不符（标题有年份且与目标差 >1）排除 */
function titleMatches(title, q) {
  const t = normalizeForMatch(title);
  const key = normalizeForMatch(q.title || q.keyword);
  if (key && !t.includes(key)) return false;
  if (q.year) {
    const years = [...String(title || '').matchAll(/(?:19|20)\d{2}/g)].map(x => Number(x[0]));
    if (years.length && !years.some(y => Math.abs(y - q.year) <= 1)) return false;
  }
  return true;
}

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

async function fetchPage(ctx, url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await ctx.fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9', Accept: 'text/html' },
      signal: ctl.signal
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await readTextCapped(r, MAX_HTML_BYTES);
  } finally { clearTimeout(timer); }
}

function activate(ctx) {
  ctx.registerResourceSource('老九网盘', async (q) => {
    const site = String(ctx.config.get('siteUrl') || 'https://pan.l9.lc').replace(/\/+$/, '');
    const includeMagnet = ctx.config.get('includeMagnet') !== false;
    const maxResults = Math.min(50, Math.max(5, Number(ctx.config.get('maxResults')) || 20));
    const keyword = q.keyword || q.title;
    if (!keyword) return [];
    // platform=115 先让站点只回 115 资源条目；无结果再不带平台搜一次（磁力可能在其他条目）
    let items = [];
    for (const platform of ['115', '']) {
      const url = site + '/?search=' + encodeURIComponent(keyword) + (platform ? '&platform=' + platform : '');
      try {
        const html = await fetchPage(ctx, url, 15000);
        items = parseSearchHtml(html).filter(it => titleMatches(it.title, q));
      } catch (e) {
        ctx.log.warn('老九网盘搜索失败（' + keyword + '）：' + e.message);
        return [];
      }
      if (items.length) break;
    }
    if (!items.length) {
      ctx.log.info('老九网盘：搜「' + keyword + '」无匹配条目');
      return [];
    }
    const targets = items.slice(0, maxResults);
    const out = [];
    const seen = new Set();
    let cursor = 0;
    async function worker() {
      while (cursor < targets.length && out.length < maxResults) {
        const it = targets[cursor++];
        try {
          const html = await fetchPage(ctx, site + '/r/' + encodeURIComponent(it.code), 12000);
          for (const res of parseDetailHtml(html, it.title, includeMagnet)) {
            const key = res.url.startsWith('magnet:') ? 'm:' + magnetHash(res.url) : '115:' + (LINK115_RE.exec(res.url) || [])[1];
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(res);
            if (out.length >= maxResults) break;
          }
        } catch (e) {
          ctx.log.warn('老九网盘详情打开失败（' + it.title.slice(0, 40) + '）：' + e.message);
        }
        await new Promise(r => setTimeout(r, 300)); // 限速，别把站点打太狠
      }
    }
    await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, targets.length) }, worker));
    ctx.log.info('老九网盘：搜「' + keyword + '」匹配 ' + items.length + ' 条，返回 ' + out.length + ' 个 115/磁力资源');
    return out.slice(0, maxResults);
  });
}

module.exports = { activate, _test: { parseSearchHtml, parseDetailHtml, titleMatches } };
