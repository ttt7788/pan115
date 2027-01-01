'use strict';
/* TG 频道资源搜索插件：原主程序内置 TG 频道搜索移植为插件。
   公开频道预览页 t.me/s/<channel>?q=关键词 并发搜索 → 解析消息 →
   提取 115 分享链接/提取码与磁力（其他网盘忽略），请求走统一代理（ctx.fetch）。 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const MAX_CHANNELS = 30;
const MAX_HTML_BYTES = 8 * 1024 * 1024;

function decodeEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}
function htmlToText(html) {
  return decodeEntities(String(html == null ? '' : html)
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|pre)>/gi, '\n').replace(/<[^>]+>/g, ''))
    .replace(/\n{3,}/g, '\n\n').trim();
}

/** 频道配置解析：每行/逗号一个，接受 频道名、@频道名、t.me/频道名、https://t.me/s/频道名 */
function parseChannels(raw) {
  const seen = new Set();
  const out = [];
  for (const part of String(raw || '').split(/[\n,，;；]+/)) {
    let name = part.trim();
    if (!name) continue;
    name = name.replace(/^https?:\/\//i, '').replace(/^(?:www\.)?t\.me\/(?:s\/)?/i, '')
      .replace(/^@/, '').split(/[/?#\s]/)[0].trim();
    if (!/^[A-Za-z0-9_]{3,64}$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= MAX_CHANNELS) break;
  }
  return out;
}

/** 解析 t.me/s/<channel> 预览页 → [{id,text,links:[{href,text}]}] */
function parseChannelHtml(html) {
  const parts = String(html == null ? '' : html).split(/<div[^>]*class="[^"]*tgme_widget_message_wrap[^"]*"/i).slice(1);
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
        if (href.length <= 4096) links.push({ href, text: htmlToText(m[2]).slice(0, 300) });
        if (links.length > 60) break;
      }
      if (text || links.length) out.push({ id: idMatch[1], text, links });
    } catch { /* 单条毒消息跳过 */ }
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
function cleanName(text, fallback) {
  const lines = String(text || '').split('\n').map(s => s.trim()).filter(Boolean);
  let name = lines[0] || fallback || '';
  name = name.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').trim();
  return name.slice(0, 120);
}

/** 从一条 TG 消息提取 115/磁力资源（其他网盘忽略） */
function resourcesFromMessage(msg, includeMagnet) {
  const out = [];
  const urls = new Set();
  for (const l of msg.links || []) urls.add(l.href);
  const urlRe = /https?:\/\/[^\s<>"'）)]+/gi;
  let m;
  while ((m = urlRe.exec(msg.text || ''))) urls.add(m[0].replace(/[，。！？、；：,.;!?]+$/, ''));
  const magnetRe = /magnet:\?[^\s<>"']+/gi;
  while ((m = magnetRe.exec(msg.text || ''))) urls.add(m[0].replace(/[，。！？、；：,.;!?）)]+$/, ''));
  for (const url of urls) {
    const sizeText = sizeOf(msg.text);
    if (LINK115_RE.test(url)) {
      out.push({
        url: url.split('#')[0],
        name: cleanName(msg.text, url),
        sizeText,
        receiveCode: extractReceiveCode(url, msg.text)
      });
    } else if (includeMagnet && /^magnet:\?/i.test(url) && magnetHash(url)) {
      out.push({
        url,
        name: magnetName(url) || cleanName(msg.text, url),
        sizeText,
        receiveCode: ''
      });
    }
  }
  return out;
}

function normalizeForMatch(s) {
  return String(s || '').toLowerCase().replace(/[\s·・:：\-—_.,，。!！?？'"《》\[\]()（）]/g, '');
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

/** 搜单个频道（失败重试 1 次）：ctx.fetch 走统一代理 */
async function fetchChannelSearch(ctx, channel, keyword, timeoutMs) {
  const url = 'https://t.me/s/' + encodeURIComponent(channel) + '?q=' + encodeURIComponent(keyword);
  let lastReason = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await ctx.fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
        signal: ctl.signal
      });
      if (!r.ok) {
        lastReason = 'HTTP ' + r.status;
        ctx.log.warn('频道搜索失败（' + channel + '，域名 t.me，第 ' + attempt + '/2 次）：' + lastReason);
        if (r.status < 500) return [];
        continue;
      }
      const html = await readTextCapped(r, MAX_HTML_BYTES);
      return parseChannelHtml(html);
    } catch (e) {
      lastReason = e.name === 'AbortError'
        ? '连接超时（' + Math.round(timeoutMs / 1000) + ' 秒），代理规则可能让 t.me 直连/被拦截，请在代理软件把 t.me、telegram.org 设为走代理'
        : e.message;
      ctx.log.warn('频道搜索失败（' + channel + '，域名 t.me，第 ' + attempt + '/2 次）：' + lastReason);
    } finally { clearTimeout(timer); }
    if (attempt === 1) await new Promise(r => setTimeout(r, 1000));
  }
  return [];
}

function activate(ctx) {
  ctx.registerResourceSource('TG 频道', async (q) => {
    const channels = parseChannels(ctx.config.get('channels'));
    if (!channels.length) {
      ctx.log.warn('未配置 TG 频道，在插件设置里填写频道列表');
      return [];
    }
    const includeMagnet = ctx.config.get('includeMagnet') !== false;
    const timeoutSec = Math.min(14, Math.max(3, Number(ctx.config.get('timeoutSec')) || 12));
    const keyword = q.keyword || q.title;
    const titleKey = normalizeForMatch(q.title);
    const perChannel = await Promise.all(channels.map(async ch => {
      const msgs = await fetchChannelSearch(ctx, ch, keyword, timeoutSec * 1000);
      const out = [];
      for (const msg of msgs) {
        // 只保留与片名相关的消息，避免频道搜索噪音（与原内置逻辑一致）
        const head = msg.text.split('\n').slice(0, 2).join('\n');
        if (titleKey && !normalizeForMatch(head).includes(titleKey)) continue;
        out.push(...resourcesFromMessage(msg, includeMagnet));
      }
      return out;
    }));
    return perChannel.flat();
  });
}

module.exports = { activate, _test: { parseChannels, parseChannelHtml, resourcesFromMessage, fetchChannelSearch } };
