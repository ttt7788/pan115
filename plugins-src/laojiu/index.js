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

const HOSTS115 = ['115.com', '115cdn.com', 'anxia.com'];
/** 严格校验 115 分享链接：host 白名单 + /s/<代码> 路径。
    子串匹配会误收 x115.com、115.com.evil.com 或其他网盘链接里嵌的 115.com/s/... */
function parse115Share(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (!HOSTS115.some(h => host === h || host.endsWith('.' + h))) return null;
  const m = /^\/s\/([A-Za-z0-9]+)/.exec(u.pathname);
  return m ? { shareCode: m[1], url: u.toString().split('#')[0] } : null;
}
// 详情页平台分区标签：链接离哪个平台标签最近，就归哪个平台
const PLATFORM_LABELS = [
  ['115', /115\s*网盘|115\s*分享|115生活/g],
  ['xunlei', /迅雷|xunlei/gi],
  ['quark', /夸克|quark/gi],
  ['baidu', /百度(?:网盘|云)?|baidu/gi],
  ['aliyun', /阿里(?:云盘)?|aliyun|alipan/gi],
  ['123', /123\s*(?:云盘|网盘|pan)/gi],
  ['tianyi', /天翼|cloud\.189/gi],
  ['uc', /UC\s*网盘/gi],
  ['pikpak', /pikpak/gi]
];
/** 链接在页面中的位置 pos 附近最近的平台标签（±800 字内），无标签返回 '' */
function nearestPlatform(src, pos) {
  const from = Math.max(0, pos - 800);
  const win = src.slice(from, pos + 800);
  let best = '', bestDist = Infinity;
  for (const [type, re] of PLATFORM_LABELS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(win))) {
      const dist = Math.abs(from + m.index - pos);
      if (dist < bestDist) { bestDist = dist; best = type; }
    }
  }
  return best;
}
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

/** 标题去掉其他网盘字样，避免 115 链接配上「迅雷/夸克」标题误导 */
function cleanTitle(title) {
  return String(title || '')
    .replace(/迅雷|夸克|百度网盘|阿里云盘|天翼云盘|UC网盘|123云盘|pikpak/gi, ' ')
    .replace(/\s+/g, ' ').trim();
}

/** 解析详情页 → [{url,name,sizeText,receiveCode}]，只收 115/磁力。
    严格校验：host 白名单；链接须在 115 平台分区（最近平台标签为 115 或无标签），
    其他平台分区里的链接一律丢弃；提取码只取链接自身参数或链接附近文本，
    不再整页抓第一个提取码（曾把迅雷条目的提取码配到 115 链接上）。 */
function parseDetailHtml(html, fallbackTitle, includeMagnet) {
  const src = decodeEntities(unescapeEmbedded(html));
  const found = []; // {url, pos}
  let m;
  const hrefRe = /(?:href|data-url|data-link|data-clipboard-text)=["']([^"']+)["']/gi;
  while ((m = hrefRe.exec(src))) found.push({ url: m[1].trim(), pos: m.index });
  const urlRe = /https?:\/\/[^\s<>"'）)]+/gi;
  while ((m = urlRe.exec(src))) found.push({ url: m[0].replace(/[，。！？、；：,.;!?]+$/, ''), pos: m.index });
  const magnetRe = /magnet:\?[^\s<>"']+/gi;
  while ((m = magnetRe.exec(src))) found.push({ url: m[0].replace(/[，。！？、；：,.;!?）)]+$/, ''), pos: m.index });
  const out = [];
  const seen = new Set();
  const name = cleanTitle(fallbackTitle);
  for (const { url, pos } of found) {
    const share = parse115Share(url);
    if (share) {
      const platform = nearestPlatform(src, pos);
      if (platform && platform !== '115') continue; // 在其他平台分区，不收
      const key = '115:' + share.shareCode;
      if (seen.has(key)) continue;
      seen.add(key);
      const nearText = htmlToText(src.slice(pos, pos + 500));
      out.push({
        url: share.url,
        name: (name || share.url).slice(0, 160),
        sizeText: sizeOf(fallbackTitle) || sizeOf(nearText),
        receiveCode: extractReceiveCode(share.url, nearText)
      });
    } else if (includeMagnet && /^magnet:\?/i.test(url) && magnetHash(url)) {
      const key = 'magnet:' + magnetHash(url);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        url,
        name: magnetName(url) || (name || url).slice(0, 160),
        sizeText: sizeOf(fallbackTitle),
        receiveCode: ''
      });
    }
    // 其他网盘（迅雷/夸克/百度等）一律丢弃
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
            const key = res.url.startsWith('magnet:') ? 'm:' + magnetHash(res.url) : '115:' + ((parse115Share(res.url) || {}).shareCode || res.url);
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

module.exports = { activate, _test: { parseSearchHtml, parseDetailHtml, titleMatches, parse115Share } };
