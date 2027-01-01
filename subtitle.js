'use strict';
/**
 * 字幕自动下载：生成 STRM 后，按片名/年份/季集去字幕源搜索中文字幕，
 * 下载到 STRM 同目录，命名与 STRM 同名加语言后缀（如 .chs.srt / .cht.ass）。
 * 字幕源：ASSRT（射手网，需 Token）、OpenSubtitles（需 API Key，账号可选）、
 * SubHD（账号/Cookie，搜索可匿名）、字幕库 Zimuku（实验性，Cookie 推荐，默认关）、
 * SubDL（需 API Key）、Subf2m 与 SubtitleCat（免登录）。
 * 新增渠道参考 marsjimmy/SubHunter（MIT）的渠道清单与接口方法，本文件为原生实现，未抄其代码。
 * 无凭据时优雅降级：返回明确状态与缺什么，不静默失败。
 * 压缩包：zip 零依赖解压（zlib）；rar/7z 有系统工具才解，否则明确记录。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');
const config = require('./config');
const logger = require('./logger');
const organize = require('./organize');
const { proxyFetch } = require('./proxy-fetch');

const SUB_EXTS = ['srt', 'ass', 'ssa', 'vtt'];
const MAX_SUB_BYTES = 8 * 1024 * 1024;
const LANG_SUFFIX = { chs: 'chs', cht: 'cht', bilingual: 'zh-en' };

const SOURCE_KEYS = ['assrt', 'subhd', 'zimuku', 'subdl', 'opensubtitles', 'subf2m', 'subtitlecat'];
const SOURCE_NAMES = {
  assrt: 'ASSRT', subhd: 'SubHD', zimuku: '字幕库', subdl: 'SubDL',
  opensubtitles: 'OpenSubtitles', subf2m: 'Subf2m', subtitlecat: 'SubtitleCat'
};
function subConfig() {
  const c = config.get();
  const sb = c.subtitle || {};
  const out = { ...sb };
  for (const k of SOURCE_KEYS) out[k] = sb[k] || {};
  return out;
}
function enabled() {
  const c = config.get();
  return (!c.strm || c.strm.syncSubtitles !== false) && subConfig().enabled !== false;
}
/** 已配置可用的字幕源列表；为空时给出缺什么的说明 */
function configuredSources() {
  const sb = subConfig();
  const out = [];
  if (sb.assrt.enabled !== false && sb.assrt.token) out.push('assrt');
  if (sb.subhd.enabled !== false) out.push('subhd'); // 搜索可匿名，下载可能需要登录/微信验证
  if (sb.zimuku.enabled === true) out.push('zimuku'); // 实验性，默认关
  if (sb.subdl.enabled !== false && sb.subdl.apiKey) out.push('subdl');
  if (sb.opensubtitles.enabled !== false && sb.opensubtitles.apiKey) out.push('opensubtitles');
  if (sb.subf2m.enabled !== false) out.push('subf2m'); // 免登录
  if (sb.subtitlecat.enabled !== false) out.push('subtitlecat'); // 免登录
  return out;
}
function missingCredentialHint() {
  const sb = subConfig();
  const miss = [];
  if (sb.assrt.enabled !== false && !sb.assrt.token) miss.push('ASSRT Token（设置→字幕，assrt.net 注册后在用户中心获取 32 位 Token）');
  if (sb.subdl.enabled !== false && !sb.subdl.apiKey) miss.push('SubDL API Key（设置→字幕，subdl.com 登录后在 API 面板复制）');
  if (sb.opensubtitles.enabled !== false && !sb.opensubtitles.apiKey) miss.push('OpenSubtitles API Key（设置→字幕，opensubtitles.com 个人资料→API consumers 创建）');
  if (!miss.length) miss.push('字幕源均已关闭（设置→字幕开启至少一个源，Subf2m/SubtitleCat 免登录）');
  return '未配置字幕源凭据，缺：' + miss.join('；');
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 20000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await proxyFetch(url, { ...opts, signal: ctl.signal, redirect: 'follow' });
    // 正文也受超时约束：读完才清定时器（调用方用 arrayBuffer/text 前先经 readBodyCapped 时除外）
    r._clearTimer = () => clearTimeout(timer);
    return r;
  } catch (e) { clearTimeout(timer); throw e; }
}
async function fetchBuffer(url, opts, maxBytes = MAX_SUB_BYTES) {
  const r = await fetchWithTimeout(url, opts);
  try {
    if (!r.ok) throw new Error('下载失败 HTTP ' + r.status);
    if (!r.body || typeof r.body.getReader !== 'function') {
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > maxBytes) throw new Error('字幕文件过大，已拒绝');
      if (!buf.length) throw new Error('下载到的字幕文件为空');
      return buf;
    }
    const reader = r.body.getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); throw new Error('字幕文件过大，已拒绝'); }
      chunks.push(value);
    }
    const buf = Buffer.concat(chunks);
    if (!buf.length) throw new Error('下载到的字幕文件为空');
    return buf;
  } finally { if (r._clearTimer) r._clearTimer(); }
}

/* ---------------- 字幕源配额限速（滑动窗口，默认 5 次/分钟/源） ----------------
 * ASSRT 配额为 5 次/分钟：搜索与详情都计数。超限排队等待而不是直接失败；
 * 每个源独立窗口，请求串行放行，避免并发瞬间打爆配额。 */
const sleep = ms => new Promise(r => setTimeout(r, ms));
function createRateLimiter({ windowMs = 60000, now = Date.now, sleepFn = sleep, onWait = null } = {}) {
  const stamps = new Map();
  const chains = new Map(); // 按源分链：某源排队等待不阻塞其他源
  function acquire(key, limit, label) {
    const lim = Math.max(1, Math.floor(Number(limit)) || 5);
    const task = (chains.get(key) || Promise.resolve()).then(async () => {
      let waitedMs = 0;
      for (;;) {
        const t = now();
        const arr = (stamps.get(key) || []).filter(x => t - x < windowMs);
        if (arr.length < lim) {
          arr.push(t);
          stamps.set(key, arr);
          return { used: arr.length, limit: lim, waitedMs };
        }
        const waitMs = windowMs - (t - arr[0]) + 50;
        waitedMs += waitMs;
        if (onWait) onWait({ key, label: label || key, used: arr.length, limit: lim, waitMs });
        await sleepFn(waitMs);
      }
    });
    chains.set(key, task.catch(() => {}));
    return task;
  }
  function usage(key) {
    const t = now();
    return (stamps.get(key) || []).filter(x => t - x < windowMs).length;
  }
  return { acquire, usage };
}
const subtitleLimiter = createRateLimiter({
  onWait: ({ label, used, limit, waitMs }) =>
    logger.info('subtitle', '字幕配额排队：' + label + ' 本分钟已用 ' + used + '/' + limit + ' 次，等待 ' + Math.ceil(waitMs / 1000) + ' 秒后继续')
});
function rateLimitPerMinute() {
  const n = Number(subConfig().rateLimitPerMinute);
  return Number.isFinite(n) && n >= 1 ? Math.min(60, Math.floor(n)) : 5;
}
async function quotaGate(source, label) {
  const r = await subtitleLimiter.acquire(source, rateLimitPerMinute(), label);
  logger.info('subtitle', '字幕配额：' + label + ' 本分钟已用 ' + r.used + '/' + r.limit + ' 次'
    + (r.waitedMs ? '（排队等待 ' + Math.ceil(r.waitedMs / 1000) + ' 秒）' : ''));
  return r;
}
const QUOTA_RE = /429|配额|频繁|rate.?limit|too many|quota|limit exceeded/i;
/** 带配额门控与 429/配额退避重试的字幕源 API 请求；fn 返回 {quotaError, retryAfterMs, value} 或直接返回值 */
async function quotaRequest(source, label, fn) {
  let lastErr = null;
  for (let attempt = 0; attempt <= 2; attempt++) {
    await quotaGate(source, label);
    try {
      const out = await fn();
      if (out && out.quotaError) throw Object.assign(new Error(out.quotaError), { quota: true, retryAfterMs: out.retryAfterMs });
      return out && 'value' in out ? out.value : out;
    } catch (e) {
      lastErr = e;
      const isQuota = e.quota || QUOTA_RE.test(e.message || '');
      if (!isQuota || attempt === 2) throw e;
      const waitMs = Math.min(120000, Math.max(5000, Number(e.retryAfterMs) || (attempt + 1) * 15000));
      logger.warn('subtitle', label + ' 触发配额限制（' + e.message + '），退避 ' + Math.ceil(waitMs / 1000) + ' 秒后重试（第 ' + (attempt + 1) + ' 次）');
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

/** 字幕源返回的列表字段形态不一：数组 / 空对象 {} / {"0":{...}} / 单个对象，统一成数组 */
function normalizeList(v, what) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.filter(x => x && typeof x === 'object');
  if (typeof v === 'object') {
    const vals = Object.values(v);
    if (!vals.length) return []; // ASSRT 无结果时 subs/filelist 是 {} 不是 []
    if (vals.every(x => x && typeof x === 'object')) return vals;
    return [v]; // 单个条目对象
  }
  throw new Error((what || '字幕源') + ' 返回结构异常：列表字段不是数组（' + typeof v + '）');
}

/* ---------------- 语言/格式识别与评分 ---------------- */
function detectLang(name) {
  const s = String(name || '');
  if (/双语|简英|繁英|中英|chs&eng|cht&eng|chi&eng/i.test(s)) return 'bilingual';
  if (/繁体|繁體|cht|big5|zh-tw|zh-hant/i.test(s)) return 'cht';
  if (/简体|简中|chs|gb\b|zh-cn|zh-hans|中文|中字|chi\b|zho/i.test(s)) return 'chs';
  return '';
}
function langScore(lang, pref) {
  if (!lang) return 1; // 未标注语言：中性
  if (lang === pref) return 10;
  if (pref === 'bilingual') return lang === 'chs' || lang === 'cht' ? 5 : 0;
  if (lang === 'bilingual') return 7;
  return 2; // 简繁互为次选
}
function formatScore(ext, pref) {
  if (!pref || pref === 'any') return ext === 'ass' || ext === 'ssa' ? 3 : 2;
  if (pref === 'ass') return ext === 'ass' || ext === 'ssa' ? 6 : 0;
  if (pref === 'srt') return ext === 'srt' ? 6 : ext === 'vtt' ? 3 : 0;
  return 0;
}
const normTitle = s => String(s || '').toLowerCase().replace(/[\s._\-:：·'"“”‘’()（）[\]]+/g, '');
/**
 * 候选字幕与目标的匹配分。target: {title, originalTitle, year, season, episode}
 * 剧集：季集精确命中高分；整季包（标注全集/整季/EP01-EP12 范围覆盖）次之；季集不符扣分。
 */
function matchScore(cand, target, sb) {
  const name = String(cand.name || '');
  let score = 0;
  const nName = normTitle(name);
  if (target.title && nName.includes(normTitle(target.title))) score += 40;
  else if (target.originalTitle && nName.includes(normTitle(target.originalTitle))) score += 36;
  if (target.year && name.includes(String(target.year))) score += 8;
  if (target.season != null && target.episode != null) {
    const ep = organize.parseEpisode(name);
    const range = /E(\d{1,3})\s*[-~至]\s*E?(\d{1,3})/i.exec(name) || /第\s*(\d{1,3})\s*[-~至]\s*(\d{1,3})\s*[集话]/i.exec(name);
    if (ep && ep.season === target.season && ep.episode === target.episode) score += 40;
    else if (range && target.episode >= Number(range[1]) && target.episode <= Number(range[2])) score += 26;
    else if (/全集|全\d+集|整季|合集|complete|season\s*pack/i.test(name)) score += 22;
    else if (ep) score -= 30; // 明确是别的集
    const nameNoEp = name.replace(/S\d{1,2}[\s._-]?E\d{1,3}/gi, ' ');
    const sm = /\bS(\d{1,2})\b/i.exec(nameNoEp) || /第\s*(\d{1,2})\s*季/i.exec(name);
    if (sm && Number(sm[1]) !== target.season) score -= 30;
  }
  score += langScore(cand.lang || detectLang(name), sb.language || 'chs');
  score += formatScore(cand.ext || organize.extOf(name), sb.format || 'any');
  return score;
}
function threshold(sb, target) {
  if (sb.strictness === 'loose') return 20;
  if (sb.strictness !== 'strict') return 45;
  // 电影无季集分：满分约 片名40+年份8+语言10+格式6=64，严格阈值须可达
  // （片名+年份+语言=58 通过；只有片名+未知语言不通过）
  return target && target.episode == null && target.season == null ? 55 : 70;
}

/**
 * 解析文件名里的季集，并区分「明确标注季」与「只有集号」：
 * S02E05 / 第2季第5集 → {season, episode, explicitSeason:true}
 * 第5集 / EP05 / E05   → {season:null, episode, explicitSeason:false}
 * 无季集信息 → null。整包范围 E01-E12 → {range:[1,12]}（season 可能明确）
 */
function parseSeasonEpisode(name) {
  const s = String(name || '');
  let m = /S(\d{1,2})[\s._-]?E(\d{1,3})\s*[-~至]\s*E?(\d{1,3})/i.exec(s)
    || /第\s*(\d{1,2})\s*季.*?第\s*(\d{1,3})\s*[-~至]\s*(\d{1,3})\s*[集话]/i.exec(s);
  if (m) return { season: Number(m[1]), episode: null, range: [Number(m[2]), Number(m[3])], explicitSeason: true };
  m = /E(\d{1,3})\s*[-~至]\s*E?(\d{1,3})/i.exec(s) || /第\s*(\d{1,3})\s*[-~至]\s*(\d{1,3})\s*[集话]/i.exec(s);
  if (m && Number(m[2]) > Number(m[1])) return { season: null, episode: null, range: [Number(m[1]), Number(m[2])], explicitSeason: false };
  m = /S(\d{1,2})[\s._-]?E(\d{1,3})/i.exec(s) || /第\s*(\d{1,2})\s*季.*?第\s*(\d{1,3})\s*[集话回]/i.exec(s);
  if (m) return { season: Number(m[1]), episode: Number(m[2]), explicitSeason: true };
  m = /第\s*(\d{1,3})\s*[集话回]/i.exec(s);
  if (m) return { season: null, episode: Number(m[1]), explicitSeason: false };
  m = /\bEP(\d{1,3})\b/i.exec(s) || /\bE(\d{1,3})\b/i.exec(s.replace(/\.(srt|ass|ssa|vtt|zip|rar|7z)$/i, ''));
  if (m && Number(m[1]) > 0 && Number(m[1]) < 500) return { season: null, episode: Number(m[1]), explicitSeason: false };
  return null;
}
/** 文件名里明确标注的季（S02 / 第2季，含 S02E05 的季）；无则 null */
function explicitSeasonOf(name) {
  const ep = parseSeasonEpisode(name);
  if (ep && ep.explicitSeason) return ep.season;
  const s = String(name || '').replace(/S\d{1,2}[\s._-]?E\d{1,3}/gi, ' ');
  const m = /\bS(\d{1,2})\b/i.exec(s) || /第\s*(\d{1,2})\s*季/i.exec(s);
  return m ? Number(m[1]) : null;
}
/**
 * 候选与目标季集是否明确冲突（冲突一律不接受，不靠分数/宽松模式放行）：
 * 明确季不符；单集目标时明确集号不符（范围覆盖则不冲突）。
 */
function candidateSeasonEpisodeConflict(candName, target) {
  if (!target || target.season == null) return false;
  const season = explicitSeasonOf(candName);
  if (season != null && season !== target.season) return true;
  if (target.episode == null) return false;
  const ep = parseSeasonEpisode(candName);
  if (!ep) return false;
  if (ep.range) return !(target.episode >= ep.range[0] && target.episode <= ep.range[1]);
  return ep.episode != null && ep.episode !== target.episode;
}
/**
 * 从一个候选下载出的内含文件里，为某一集（或电影）挑字幕文件。
 * 剧集逐集匹配内含文件季集：明确季集冲突不接受；单文件不复制到多集
 * （groupSize>1 时无季集信息的单文件/范围合并文件一律不用）；
 * 单集时内含单文件无季集信息可用（候选本身已按季集匹配过）。
 * used: 已被其他集占用的内含文件下标集合（防同一文件分给多集）。
 * 返回 {file, index} 或 null。
 */
function pickSubtitleFile(subFiles, target, cand, sb, groupSize, used) {
  const isTv = target && target.season != null && target.episode != null;
  const ranked = (subFiles || []).map((f, index) => {
    const lang = detectLang(f.name) || (cand && cand.lang) || '';
    return { file: f, index, ep: parseSeasonEpisode(f.name),
      score: langScore(lang, sb.language || 'chs') * 10 + formatScore(f.ext, sb.format || 'any') };
  }).filter(x => !(used && used.has(x.index)));
  let pool;
  if (!isTv) {
    const noEp = ranked.filter(x => !x.ep);
    pool = noEp.length ? noEp : ranked;
  } else {
    pool = ranked.filter(x => {
      if (x.ep && x.ep.range) return false; // 范围合并文件不能逐集拆用
      if (x.ep && x.ep.episode != null) {
        if (x.ep.episode !== target.episode) return false;
        if (x.ep.explicitSeason && x.ep.season !== target.season) return false;
        return true;
      }
      const season = explicitSeasonOf(x.file.name);
      if (season != null && season !== target.season) return false;
      // 无集号信息：只有本组单集且包内单文件时才可用，多集绝不复制
      return groupSize === 1 && (subFiles || []).length === 1;
    });
  }
  if (!pool.length) return null;
  pool.sort((a, b) => b.score - a.score || a.index - b.index);
  return pool[0];
}

/* ---------------- 字幕文件校验/编码 ---------------- */
function decodeSubtitle(buf, ext) {
  let text = null;
  const utf8 = buf.toString('utf8');
  const badRatio = (utf8.match(/�/g) || []).length / Math.max(1, utf8.length);
  if (badRatio < 0.01) text = utf8;
  else {
    try { text = new TextDecoder('gbk').decode(buf); } catch { text = utf8; }
  }
  text = text.replace(/^﻿/, '');
  const ok = ext === 'ass' || ext === 'ssa'
    ? /\[Events\]/i.test(text) && /Dialogue\s*:/i.test(text)
    : /-->\s*\d/.test(text);
  return ok ? text : null;
}

/* ---------------- zip 解压（零依赖） ---------------- */
function unzipEntries(buf) {
  // 找 End Of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 压缩包');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  if (count > 500) throw new Error('zip 内文件过多（' + count + '），已拒绝');
  const entries = [];
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const rawSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const rawName = buf.slice(off + 46, off + 46 + nameLen);
    let name = rawName.toString('utf8');
    if (name.includes('�')) { try { name = new TextDecoder('gbk').decode(rawName); } catch { /* 保留 */ } }
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/') || name.includes('..')) continue;
    total += rawSize;
    if (total > 32 * 1024 * 1024) throw new Error('zip 解压后体积过大，已拒绝');
    entries.push({ name, method, compSize, rawSize, localOff });
  }
  return entries.map(e => {
    const nameLen = buf.readUInt16LE(e.localOff + 26);
    const extraLen = buf.readUInt16LE(e.localOff + 28);
    const start = e.localOff + 30 + nameLen + extraLen;
    const comp = buf.slice(start, start + e.compSize);
    let data;
    if (e.method === 0) data = Buffer.from(comp);
    else if (e.method === 8) data = zlib.inflateRawSync(comp, { maxOutputLength: Math.min(e.rawSize || 32 * 1024 * 1024, 32 * 1024 * 1024) });
    else throw new Error('zip 压缩方式不支持（method=' + e.method + '）：' + e.name);
    return { name: e.name, data };
  });
}
async function extractWithSystemTool(buf, ext) {
  const tools = ext === 'rar' ? ['unrar', '7z', 'bsdtar'] : ['7z', 'bsdtar'];
  const { execFileSync } = require('child_process');
  let tool = null;
  for (const t of tools) {
    try { execFileSync('which', [t], { stdio: 'pipe' }); tool = t; break; } catch { /* 没有 */ }
  }
  if (!tool) throw new Error(ext + ' 压缩包需要系统解压工具（unrar/7z），当前环境未安装，无法自动解压');
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pan115-sub-'));
  try {
    const archive = path.join(tmp, 'archive.' + ext);
    fs.writeFileSync(archive, buf);
    const args = tool === 'unrar' ? ['x', '-o+', '-y', archive, tmp]
      : tool === '7z' ? ['x', '-y', '-o' + tmp, archive]
      : ['-xf', archive, '-C', tmp];
    await new Promise((resolve, reject) => execFile(tool, args, { timeout: 60000 }, e => e ? reject(e) : resolve()));
    const out = [];
    const walk = dir => {
      for (const name of fs.readdirSync(dir)) {
        const abs = path.join(dir, name);
        if (fs.statSync(abs).isDirectory()) walk(abs);
        else if (abs !== archive) out.push({ name, data: fs.readFileSync(abs) });
      }
    };
    walk(tmp);
    return out;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
/** 下载内容 → 字幕文件列表 [{name, ext, text}]（自动处理 zip/rar/7z 与单文件） */
async function subtitleFilesFromBuffer(buf, hintName) {
  const ext = organize.extOf(hintName || '');
  const magic = buf.slice(0, 4);
  const isZip = magic[0] === 0x50 && magic[1] === 0x4b;
  const isRar = buf.slice(0, 7).toString('latin1').startsWith('Rar!');
  const is7z = buf.slice(0, 6).toString('latin1').startsWith('7z¼¯');
  let files;
  if (isZip || ext === 'zip') files = unzipEntries(buf);
  else if (isRar || ext === 'rar') files = await extractWithSystemTool(buf, 'rar');
  else if (is7z || ext === '7z') files = await extractWithSystemTool(buf, '7z');
  else files = [{ name: hintName || 'subtitle.srt', data: buf }];
  const out = [];
  for (const f of files) {
    const fext = organize.extOf(f.name);
    if (!SUB_EXTS.includes(fext)) continue;
    if (f.data.length > MAX_SUB_BYTES) continue;
    const text = decodeSubtitle(f.data, fext);
    if (text) out.push({ name: path.basename(f.name), ext: fext, text });
  }
  if (!out.length) throw new Error('下载内容里没有可用的字幕文件（srt/ass）');
  return out;
}

/* ---------------- ASSRT（射手网） ----------------
 * 实际返回形态（2026-12-30 实测）：
 * - 搜索无结果：{status:0, sub:{result, subs:{}, ...}}（subs 是空对象，不是数组！）
 * - 搜索有结果：subs 为数组，条目字段有两种：{id, native_name, lang:{langlist,desc}}
 *   或 {fileid, sub_name, videoname, m_langn, m_lang}（无 id/native_name）
 * - 详情：subs 数组，条目含 filelist（单文件时是 {} 空对象，下载地址在顶层 url/filename）
 */
function assrtCheck(j, action) {
  if (!j || typeof j !== 'object') throw new Error('ASSRT ' + action + '失败：返回无法解析（非 JSON 对象）');
  if (Number(j.status) !== 0) {
    const msg = j.errmsg || j.message || j.err_msg || ('状态码 ' + j.status);
    throw new Error('ASSRT ' + action + '失败：' + msg);
  }
  return j.sub && typeof j.sub === 'object' ? j.sub : {};
}
function parseAssrtSearch(j) {
  const sub = assrtCheck(j, '搜索');
  return normalizeList(sub.subs, 'ASSRT 搜索').map(s => {
    const id = s.id != null ? s.id : s.fileid;
    const name = s.native_name || s.sub_name || s.videoname || s.m_videoname
      || s.video_chinese_name || s.m_video_chinese_name || ('assrt-' + id);
    const langlist = (s.lang && typeof s.lang === 'object' && s.lang.langlist) || {};
    const langText = Object.keys(langlist).join(' ') + ' '
      + ((s.lang && s.lang.desc) || '') + ' ' + (s.m_langn || '') + ' ' + (s.m_lang || '') + ' ' + name;
    const hasChs = /langchs|简/.test(langText);
    const hasCht = /langcht|繁/.test(langText);
    const hasEng = /langeng|\beng\b|英/.test(langText);
    return {
      source: 'assrt', id, name,
      lang: hasEng && (hasChs || hasCht) ? 'bilingual' : hasChs ? 'chs' : hasCht ? 'cht' : detectLang(name),
      ext: organize.extOf(name), raw: s
    };
  }).filter(c => c.id != null && c.id !== '');
}
function parseAssrtDetail(j) {
  const sub = assrtCheck(j, '详情');
  const urls = [];
  for (const s of normalizeList(sub.subs, 'ASSRT 详情')) {
    for (const f of normalizeList(s.filelist, 'ASSRT 详情 filelist')) {
      if (f.url) urls.push({ url: f.url, name: f.f || f.filename || f.name || '' });
    }
    if (s.url) urls.push({ url: s.url, name: s.filename || s.native_name || s.sub_name || '' });
  }
  return urls;
}
async function assrtApi(pathname, params, action) {
  const sb = subConfig();
  return quotaRequest('assrt', 'ASSRT ' + action, async () => {
    const u = new URL('https://api.assrt.net' + pathname);
    u.searchParams.set('token', sb.assrt.token);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
    const r = await fetchWithTimeout(u);
    if (r.status === 429) {
      const ra = Number(r.headers.get('retry-after'));
      return { quotaError: 'ASSRT ' + action + '触发配额限制 HTTP 429', retryAfterMs: ra > 0 ? ra * 1000 : 60000 };
    }
    if (!r.ok) throw new Error('ASSRT ' + action + '失败 HTTP ' + r.status);
    const j = await r.json().catch(() => null);
    if (j && Number(j.status) !== 0 && QUOTA_RE.test(String(j.errmsg || j.message || ''))) {
      return { quotaError: 'ASSRT ' + action + '触发配额限制：' + (j.errmsg || j.message), retryAfterMs: 60000 };
    }
    return { value: j };
  });
}
async function assrtSearch(query) {
  const j = await assrtApi('/v1/sub/search', { q: query, cnt: 15, is_file: 1 }, '搜索');
  return parseAssrtSearch(j);
}
/* 搜索结果缓存：有结果 10 分钟、空结果只缓存 1 分钟（新字幕上传后能尽快搜到）；
 * 同键并发搜索合并为一次（in-flight），不重复消耗配额。 */
const searchCache = new Map();
const searchInFlight = new Map();
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_EMPTY_TTL_MS = 60 * 1000;
/** 缓存键含类型/年份/语言/季集：同名不同年、电影与剧集、换语言偏好互不串缓存 */
function subtitleCacheKey(source, title, target, sb) {
  return [source, title.mediaType || '', title.tmdbId || '', title.title || '',
    title.originalTitle || '', title.year || '',
    target && target.season != null ? 's' + target.season : '',
    target && target.episode != null ? 'e' + target.episode : '',
    (sb && sb.language) || 'chs'].join(':');
}
async function cachedSearch(key, label, fn) {
  const hit = searchCache.get(key);
  if (hit) {
    const ttl = hit.value && hit.value.length ? SEARCH_CACHE_TTL_MS : SEARCH_EMPTY_TTL_MS;
    if (Date.now() - hit.at < ttl) {
      logger.info('subtitle', '字幕搜索命中缓存（不消耗配额）：' + label + '，候选 ' + hit.value.length + ' 条');
      return hit.value;
    }
    searchCache.delete(key);
  }
  if (searchInFlight.has(key)) return searchInFlight.get(key);
  const task = (async () => {
    const value = await fn();
    searchCache.set(key, { at: Date.now(), value });
    if (searchCache.size > 100) {
      for (const [k, v] of searchCache) {
        const ttl = v.value && v.value.length ? SEARCH_CACHE_TTL_MS : SEARCH_EMPTY_TTL_MS;
        if (Date.now() - v.at >= ttl) searchCache.delete(k);
      }
      while (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value);
    }
    return value;
  })();
  searchInFlight.set(key, task);
  try { return await task; } finally { searchInFlight.delete(key); }
}
async function assrtDownload(id) {
  const j = await assrtApi('/v1/sub/detail', { id }, '详情');
  const urls = parseAssrtDetail(j);
  if (!urls.length) throw new Error('ASSRT 未返回字幕下载地址');
  // 优先直接是字幕文件的，其次压缩包
  urls.sort((a, b) => (SUB_EXTS.includes(organize.extOf(a.name)) ? 0 : 1) - (SUB_EXTS.includes(organize.extOf(b.name)) ? 0 : 1));
  let lastErr = null;
  for (const item of urls.slice(0, 5)) {
    try {
      const buf = await fetchBuffer(item.url);
      return await subtitleFilesFromBuffer(buf, item.name || decodeURIComponent(new URL(item.url).pathname.split('/').pop() || ''));
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('ASSRT 字幕下载失败');
}

/* ---------------- OpenSubtitles ---------------- */
let osTokenCache = { token: '', at: 0 };
function osHeaders(extra = {}) {
  return {
    'Api-Key': subConfig().opensubtitles.apiKey,
    'User-Agent': '115影库 v1.0',
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...extra
  };
}
async function osLogin() {
  const os = subConfig().opensubtitles;
  if (!os.username || !os.password) return '';
  if (osTokenCache.token && Date.now() - osTokenCache.at < 12 * 3600 * 1000) return osTokenCache.token;
  return quotaRequest('opensubtitles', 'OpenSubtitles 登录', async () => {
    const r = await fetchWithTimeout('https://api.opensubtitles.com/api/v1/login', {
      method: 'POST', headers: osHeaders(),
      body: JSON.stringify({ username: os.username, password: os.password })
    });
    if (r.status === 429) return { quotaError: 'OpenSubtitles 登录触发配额限制 HTTP 429', retryAfterMs: 60000 };
    if (!r.ok) throw new Error('OpenSubtitles 登录失败 HTTP ' + r.status + '（检查用户名/密码）');
    const j = await r.json().catch(() => ({}));
    if (!j || !j.token) throw new Error('OpenSubtitles 登录未返回 token');
    osTokenCache = { token: j.token, at: Date.now() };
    return { value: j.token };
  });
}
function parseOsSearch(j) {
  if (!j || typeof j !== 'object') throw new Error('OpenSubtitles 搜索失败：返回无法解析（非 JSON 对象）');
  return normalizeList(j.data, 'OpenSubtitles 搜索').map(d => {
    const a = (d.attributes && typeof d.attributes === 'object') ? d.attributes : {};
    const file = normalizeList(a.files, 'OpenSubtitles 文件列表')[0] || {};
    return {
      source: 'opensubtitles', id: file.file_id,
      name: a.release || file.file_name || ('opensubtitles-' + d.id),
      lang: a.language === 'zh-tw' ? 'cht' : 'chs',
      ext: organize.extOf(file.file_name || a.release || '') || 'srt',
      raw: d
    };
  }).filter(c => c.id);
}
async function osSearch(title, target) {
  const sb = subConfig();
  const langs = sb.language === 'cht' ? 'zh-tw,zh-cn' : 'zh-cn,zh-tw';
  const u = new URL('https://api.opensubtitles.com/api/v1/subtitles');
  u.searchParams.set('languages', langs);
  u.searchParams.set('order_by', 'download_count');
  u.searchParams.set('order_direction', 'desc');
  if (title.mediaType === 'movie') {
    u.searchParams.set('tmdb_id', String(title.tmdbId));
    u.searchParams.set('type', 'movie');
  } else {
    u.searchParams.set('parent_tmdb_id', String(title.tmdbId));
    u.searchParams.set('type', 'episode');
    if (target.season != null) u.searchParams.set('season_number', String(target.season));
    if (target.episode != null) u.searchParams.set('episode_number', String(target.episode));
  }
  const token = await osLogin().catch(e => { logger.warn('subtitle', e.message); return ''; });
  return quotaRequest('opensubtitles', 'OpenSubtitles 搜索', async () => {
    const r = await fetchWithTimeout(u, { headers: osHeaders(token ? { Authorization: 'Bearer ' + token } : {}) });
    if (r.status === 429) return { quotaError: 'OpenSubtitles 搜索触发配额限制 HTTP 429', retryAfterMs: 60000 };
    if (!r.ok) throw new Error('OpenSubtitles 搜索失败 HTTP ' + r.status);
    const j = await r.json().catch(() => null);
    return { value: parseOsSearch(j) };
  });
}
async function osDownload(fileId) {
  const token = await osLogin().catch(e => { logger.warn('subtitle', e.message); return ''; });
  const j = await quotaRequest('opensubtitles', 'OpenSubtitles 下载链接', async () => {
    const r = await fetchWithTimeout('https://api.opensubtitles.com/api/v1/download', {
      method: 'POST', headers: osHeaders(token ? { Authorization: 'Bearer ' + token } : {}),
      body: JSON.stringify({ file_id: Number(fileId) })
    });
    if (r.status === 429) return { quotaError: 'OpenSubtitles 下载触发配额限制 HTTP 429', retryAfterMs: 60000 };
    if (r.status === 401 || r.status === 403) {
      throw new Error('OpenSubtitles 下载需要账号登录：请在设置→字幕填写 OpenSubtitles 用户名和密码（仅 API Key 每日免费下载额度有限）');
    }
    if (r.status === 406) throw new Error('OpenSubtitles 今日下载额度已用完，明天再试或换 ASSRT');
    if (!r.ok) throw new Error('OpenSubtitles 下载链接获取失败 HTTP ' + r.status);
    const body = await r.json().catch(() => ({}));
    if (!body || !body.link) throw new Error('OpenSubtitles 未返回下载链接');
    return { value: body };
  });
  const buf = await fetchBuffer(j.link);
  return subtitleFilesFromBuffer(buf, j.file_name || 'subtitle.srt');
}

/* ---------------- 网页抓取类渠道共用工具 ----------------
 * SubHD / 字幕库 / Subf2m / SubtitleCat 为网页解析；请求统一走字幕配额门控
 * （沿用 rateLimitPerMinute 设置），带浏览器 UA，失败明确抛错记日志。 */
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
function unescapeHtml(s) {
  return String(s || '')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}
function cleanText(s) {
  return unescapeHtml(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
/** 简单 Cookie 罐：合并配置 Cookie 与响应 Set-Cookie，供 SubHD 登录/下载链路使用 */
function createCookieJar(initial) {
  const jar = new Map();
  const put = pair => {
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  };
  String(initial || '').split(';').forEach(p => { if (p.trim()) put(p.trim()); });
  return {
    header: () => [...jar.entries()].map(([k, v]) => k + '=' + v).join('; '),
    absorb(res) {
      const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const sc of list) put(String(sc).split(';')[0]);
    }
  };
}
/** 带配额门控的抓取请求；返回 {status, text, buffer, headers, url}，429 走退避重试 */
async function scrapeRequest(source, label, url, opts = {}) {
  return quotaRequest(source, label, async () => {
    const headers = {
      'User-Agent': opts.userAgent || BROWSER_UA,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
      ...((opts.fetch && opts.fetch.headers) || {}), ...(opts.headers || {})
    };
    if (opts.jar && opts.jar.header()) headers.Cookie = opts.jar.header();
    const r = await fetchWithTimeout(url, { ...opts.fetch, headers });
    if (opts.jar) opts.jar.absorb(r);
    if (r.status === 429) return { quotaError: label + '触发配额限制 HTTP 429', retryAfterMs: 60000 };
    const buffer = Buffer.from(await r.arrayBuffer());
    if (buffer.length > 16 * 1024 * 1024) throw new Error(label + '响应过大，已拒绝');
    return {
      value: {
        status: r.status, buffer, url: r.url,
        text: buffer.toString('utf8'),
        contentType: r.headers.get('content-type') || '',
        disposition: r.headers.get('content-disposition') || ''
      }
    };
  });
}
function isHtmlBuffer(buf) {
  return buf.slice(0, 512).toString('latin1').trimStart().toLowerCase().startsWith('<');
}
function dispositionName(disposition, fallback) {
  const m = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(disposition || '');
  if (m) { try { return decodeURIComponent(m[1].trim().replace(/"$/, '')); } catch { return m[1].trim(); } }
  return fallback;
}
const seasonTag = (season, episode) => 'S' + String(season || 1).padStart(2, '0')
  + (episode != null ? 'E' + String(episode).padStart(2, '0') : '');

/* ---------------- SubDL（API Key） ---------------- */
function parseSubdlSearch(j, langCode) {
  if (!j || typeof j !== 'object') throw new Error('SubDL 搜索失败：返回无法解析（非 JSON 对象）');
  if (!j.status) {
    const msg = j.message || j.error || '未知错误';
    throw new Error('SubDL 搜索失败：' + msg + (/auth|key/i.test(String(msg)) ? '（检查 API Key）' : ''));
  }
  const result0 = normalizeList(j.results, 'SubDL 结果')[0] || {};
  return normalizeList(j.subtitles, 'SubDL 字幕列表').map(s => {
    const url = String(s.url || '').trim();
    if (!url) return null;
    const release = String(s.release_name || s.name || '').trim();
    const unpack = normalizeList(s.unpack_files, 'SubDL 解包列表')
      .map(u => u.name || u.release_name).filter(Boolean);
    const joined = [release, s.name, ...unpack].join(' ');
    const fullSeason = String(s.full_season).toLowerCase() === '1' || s.full_season === true;
    let name = (result0.name ? result0.name + ' ' : '') + release;
    if (result0.year && !name.includes(String(result0.year))) name += ' ' + result0.year;
    if (s.season != null) name += ' ' + seasonTag(s.season, fullSeason ? null : s.episode) + (fullSeason ? ' 全集' : '');
    const lang = /双语|雙語|bilingual|chs[&._-]?eng|简英|繁英|中英/i.test(joined) ? 'bilingual'
      : langCode === 'ZHT' ? 'cht' : 'chs';
    return {
      source: 'subdl', id: url, name: name.trim(), lang,
      ext: organize.extOf(s.name || release) || 'srt',
      download: { url, name: s.name || '' }
    };
  }).filter(Boolean);
}
async function subdlSearch(title, target) {
  const sb = subConfig();
  const code = sb.language === 'cht' ? 'ZHT' : 'ZH';
  const query = title.originalTitle || title.title;
  const build = withYear => {
    const u = new URL('https://api.subdl.com/api/v1/subtitles');
    u.searchParams.set('api_key', sb.subdl.apiKey);
    u.searchParams.set('film_name', query);
    u.searchParams.set('languages', code);
    u.searchParams.set('type', title.mediaType === 'tv' ? 'tv' : 'movie');
    u.searchParams.set('subs_per_page', '30');
    u.searchParams.set('unpack', '1');
    u.searchParams.set('releases', '1');
    if (withYear && title.year) u.searchParams.set('year', String(title.year));
    if (title.mediaType === 'tv' && target.season != null) u.searchParams.set('season_number', String(target.season));
    return u;
  };
  const once = async withYear => quotaRequest('subdl', 'SubDL 搜索', async () => {
    const r = await fetchWithTimeout(build(withYear));
    if (r.status === 429) return { quotaError: 'SubDL 搜索触发配额限制 HTTP 429', retryAfterMs: 60000 };
    if (r.status === 401 || r.status === 403) throw new Error('SubDL API Key 无效或无权限（HTTP ' + r.status + '）');
    if (!r.ok) throw new Error('SubDL 搜索失败 HTTP ' + r.status);
    const j = await r.json().catch(() => null);
    return { value: parseSubdlSearch(j, code) };
  });
  let list = await once(true);
  if (!list.length && title.year) list = await once(false); // 年份对不上时放宽重试
  return list;
}
async function subdlDownload(cand) {
  const url = cand.download.url.startsWith('http') ? cand.download.url
    : 'https://dl.subdl.com' + (cand.download.url.startsWith('/') ? '' : '/') + cand.download.url;
  const resp = await scrapeRequest('subdl', 'SubDL 下载', url);
  if (resp.status >= 400) throw new Error('SubDL 字幕下载失败 HTTP ' + resp.status);
  if (isHtmlBuffer(resp.buffer)) throw new Error('SubDL 返回了网页而不是字幕文件');
  const name = cand.download.name || dispositionName(resp.disposition, 'subdl.zip');
  return subtitleFilesFromBuffer(resp.buffer, name);
}

/* ---------------- Subf2m（免登录，网页解析） ---------------- */
const SUBF2M_LANG = {
  'chinese-bg-code': 'chs', chinese: 'chs', 'big_5_code': 'cht', 'chinese-big5': 'cht',
  'english-chinese': 'bilingual'
};
function parseSubf2mEntries(html) {
  if (/Just a moment|cf-chl/i.test(html)) throw new Error('Subf2m 触发了 Cloudflare 防护，请稍后再试');
  const out = [];
  for (const m of html.matchAll(/<div class="title">\s*<a href="(\/subtitles\/[^"]+)"[^>]*>(.*?)<\/a>/gs)) {
    let label = cleanText(m[2]);
    if (!label) continue;
    let year = null;
    const ym = /\((\d{4})\)\s*$/.exec(label);
    if (ym) { year = Number(ym[1]); label = label.slice(0, ym.index).trim(); }
    out.push({ path: unescapeHtml(m[1]), title: label, year });
  }
  return out;
}
function parseSubf2mItems(html, entry, target) {
  const positions = [...html.matchAll(/<li class='item/g)].map(m => m.index);
  const out = [];
  for (let i = 0; i < positions.length; i++) {
    const block = html.slice(positions[i], i + 1 < positions.length ? positions[i + 1] : html.length);
    const link = /href='(\/subtitles\/[^']+?\/(\d+))'/.exec(block)
      || /href="(\/subtitles\/[^"]+?\/(\d+))"/.exec(block);
    if (!link) continue;
    const slug = link[1].split('/').filter(Boolean).slice(-2)[0] || '';
    const lang = SUBF2M_LANG[slug.toLowerCase()];
    if (!lang) continue; // 只保留中文/双语
    const releases = [];
    const relBlock = /<ul class='scrolllist'>(.*?)<\/ul>/s.exec(block);
    if (relBlock) for (const rm of relBlock[1].matchAll(/<li>(.*?)<\/li>/gs)) {
      const rel = cleanText(rm[1]);
      if (rel) releases.push(rel);
    }
    let name = entry.title + (entry.year ? ' ' + entry.year : '') + ' ' + (releases[0] || '');
    if (target && target.season != null && !/S\d{1,2}E\d{1,3}/i.test(name)) {
      name += ' ' + seasonTag(target.season, null) + ' 全集';
    }
    out.push({
      source: 'subf2m', id: link[2], name: name.trim(), lang, ext: 'srt',
      download: { path: link[1] }
    });
  }
  return out;
}
async function subf2mSearch(title, target) {
  const query = title.originalTitle || title.title;
  const resp = await scrapeRequest('subf2m', 'Subf2m 搜索',
    'https://subf2m.co/subtitles/searchbytitle?query=' + encodeURIComponent(query));
  if (resp.status === 404) return [];
  if (resp.status >= 400) throw new Error('Subf2m 搜索失败 HTTP ' + resp.status);
  const entries = parseSubf2mEntries(resp.text);
  const wanted = [title.originalTitle, title.title].filter(Boolean).map(normTitle);
  const scored = entries.map(e => {
    const core = normTitle(e.title.replace(/[-–—:]\s*(first|second|third|fourth|fifth|sixth|season).*$/i, ''));
    let score = wanted.some(w => core.includes(w) || w.includes(core)) ? 50 : 0;
    if (title.year && e.year) score += e.year === title.year ? 15 : Math.abs(e.year - title.year) > 2 ? -30 : 0;
    if (title.mediaType === 'tv' && /season/i.test(e.title)) score += 20;
    return { e, score };
  }).filter(x => x.score >= 50).sort((a, b) => b.score - a.score);
  if (!scored.length) return [];
  const entry = scored[0].e;
  const page = await scrapeRequest('subf2m', 'Subf2m 字幕列表', 'https://subf2m.co' + entry.path);
  if (page.status >= 400) throw new Error('Subf2m 获取字幕列表失败 HTTP ' + page.status);
  return parseSubf2mItems(page.text, entry, target);
}
async function subf2mDownload(cand) {
  const resp = await scrapeRequest('subf2m', 'Subf2m 下载',
    'https://subf2m.co' + cand.download.path.replace(/\/+$/, '') + '/download');
  if (resp.status >= 400) throw new Error('Subf2m 下载失败 HTTP ' + resp.status);
  if (isHtmlBuffer(resp.buffer)) throw new Error('Subf2m 未返回字幕文件（可能触发防护），请稍后重试');
  return subtitleFilesFromBuffer(resp.buffer, dispositionName(resp.disposition, 'subf2m.zip'));
}

/* ---------------- SubtitleCat（免登录，网页解析，SRT 直链） ---------------- */
function parseSubtitleCatSearch(html) {
  const out = [];
  const seen = new Set();
  for (const m of html.matchAll(/<a[^>]+href="(subs\/(\d+)\/([^"]+)\.html)"[^>]*>(.*?)<\/a>/gs)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    const label = cleanText(m[4]);
    if (label) out.push({ href: '/' + unescapeHtml(m[1]), id: m[2], label });
  }
  return out;
}
function parseSubtitleCatDetail(html, item) {
  const out = [];
  for (const m of html.matchAll(/<a[^>]+href="(\/subs\/\d+\/[^"]+\.srt)"[^>]*>/g)) {
    const srtPath = unescapeHtml(m[1]);
    let fname = srtPath.split('/').pop();
    try { fname = decodeURIComponent(fname); } catch { /* 保留 */ }
    const stem = fname.replace(/\.srt$/i, '').toLowerCase();
    const lang = /-(zh-cn|zh|chs|zh-hans)$/.test(stem) ? 'chs'
      : /-(zh-tw|zh-hk|cht|zh-hant)$/.test(stem) ? 'cht' : '';
    if (!lang) continue; // 只保留中文
    out.push({
      source: 'subtitlecat', id: item.id + ':' + fname,
      name: item.label + ' ' + fname, lang, ext: 'srt',
      download: { path: srtPath, page: item.href }
    });
  }
  return out;
}
async function subtitleCatSearch(title, target) {
  const query = title.originalTitle || title.title;
  const resp = await scrapeRequest('subtitlecat', 'SubtitleCat 搜索',
    'https://www.subtitlecat.com/index.php?search=' + encodeURIComponent(query));
  if (resp.status >= 400) throw new Error('SubtitleCat 搜索失败 HTTP ' + resp.status);
  const items = parseSubtitleCatSearch(resp.text);
  const wanted = [title.originalTitle, title.title].filter(Boolean).map(normTitle);
  const scored = items.map(it => {
    const n = normTitle(it.label);
    let score = wanted.some(w => n.includes(w)) ? 50 : 0;
    if (title.year && it.label.includes(String(title.year))) score += 10;
    if (target.episode != null) {
      const ep = organize.parseEpisode(it.label);
      if (ep && ep.episode !== target.episode) score -= 60;
      else if (ep) score += 30;
    }
    return { it, score };
  }).filter(x => x.score >= 50).sort((a, b) => b.score - a.score).slice(0, 3);
  const out = [];
  for (const { it } of scored) {
    try {
      const detail = await scrapeRequest('subtitlecat', 'SubtitleCat 详情', 'https://www.subtitlecat.com' + it.href);
      if (detail.status < 400) out.push(...parseSubtitleCatDetail(detail.text, it));
    } catch (e) { logger.warn('subtitle', 'SubtitleCat 详情抓取失败：' + e.message); }
  }
  return out;
}
async function subtitleCatDownload(cand) {
  const resp = await scrapeRequest('subtitlecat', 'SubtitleCat 下载',
    'https://www.subtitlecat.com' + cand.download.path,
    { headers: { Referer: 'https://www.subtitlecat.com' + cand.download.page } });
  if (resp.status >= 400) throw new Error('SubtitleCat 下载失败 HTTP ' + resp.status);
  if (isHtmlBuffer(resp.buffer)) throw new Error('SubtitleCat 返回了网页而不是字幕');
  return subtitleFilesFromBuffer(resp.buffer, cand.download.path.split('/').pop() || 'subtitlecat.srt');
}

/* ---------------- SubHD（账号/Cookie，网页解析） ---------------- */
function subhdBase() {
  return String(subConfig().subhd.baseUrl || 'https://subhd.tv').replace(/\/+$/, '');
}
function subhdLang(labels) {
  const joined = labels.join(' ');
  if (/双语|雙語|中英/.test(joined)) return 'bilingual';
  if (/简/.test(joined)) return 'chs';
  if (/繁/.test(joined)) return 'cht';
  return detectLang(joined);
}
function parseSubhdCards(html) {
  if (/just a moment|cf-chl|challenge-platform|enable javascript and cookies/i.test(html.slice(0, 8000))) {
    throw new Error('SubHD 需要 Cloudflare 验证，请在浏览器完成验证后更新 Cookie（含 cf_clearance）与 User-Agent');
  }
  const cards = [];
  const anchors = [...html.matchAll(/<a class="link-dark align-middle" href='\/a\/([A-Za-z0-9]+)'[^>]*>(.*?)<\/a>/gs)];
  for (let i = 0; i < anchors.length; i++) {
    const m = anchors[i];
    let end = i + 1 < anchors.length ? anchors[i + 1].index : Math.min(html.length, m.index + 6000);
    const nextCard = html.indexOf('<div class="bg-white shadow-sm rounded-3 mb-4">', m.index + m[0].length);
    if (nextCard !== -1 && nextCard < end) end = nextCard;
    const block = html.slice(m.index, end);
    const title = cleanText(m[2]);
    const rel = /<div class="view-text text-secondary">\s*<a[^>]*>(.*?)<\/a>/s.exec(block);
    const release = rel ? cleanText(rel[1]) : '';
    let labels = [], fmt = 'srt';
    const lb = /<div class="text-truncate py-2 f11">(.*?)<\/div>/s.exec(block);
    if (lb) {
      labels = [...lb[1].matchAll(/<span class="p-1 fw-bold">(.*?)<\/span>/gs)].map(x => cleanText(x[1]));
      const fmts = [...lb[1].matchAll(/<span class="p-1 text-secondary">(.*?)<\/span>/gs)]
        .map(x => cleanText(x[1]).toLowerCase());
      if (fmts.length) fmt = fmts[0] === 'ass' ? 'ass' : 'srt';
    }
    const lang = subhdLang(labels);
    if (!lang) continue;
    cards.push({
      source: 'subhd', id: m[1],
      name: (title + ' ' + release).trim(), lang, ext: fmt,
      download: { sid: m[1] }
    });
  }
  return cards;
}
let subhdJar = null;
let subhdJarKey = '';
let subhdLoggedIn = false;
function subhdSession() {
  const cfg = subConfig().subhd;
  const key = (cfg.cookie || '') + '|' + (cfg.email || '');
  if (!subhdJar || subhdJarKey !== key) {
    subhdJar = createCookieJar(cfg.cookie || '');
    subhdJarKey = key;
    subhdLoggedIn = false;
  }
  return subhdJar;
}
async function subhdEnsureLogin() {
  const cfg = subConfig().subhd;
  if (!cfg.email || !cfg.password || cfg.cookie || subhdLoggedIn) return;
  const base = subhdBase();
  const resp = await scrapeRequest('subhd', 'SubHD 登录', base + '/api/set/login', {
    jar: subhdSession(), userAgent: cfg.userAgent || undefined,
    fetch: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Referer: base + '/set/login', Origin: base },
      body: JSON.stringify({ email: cfg.email, pwd: cfg.password })
    }
  });
  let data = {};
  try { data = JSON.parse(resp.text); } catch { /* 非 JSON */ }
  if (resp.status < 400 && data.success) { subhdLoggedIn = true; return; }
  throw new Error('SubHD 登录失败：' + (data.msg || 'HTTP ' + resp.status) + '（检查邮箱/密码，或改用 Cookie）');
}
async function subhdSearch(title, target) {
  await subhdEnsureLogin();
  const cfg = subConfig().subhd;
  const keywords = [];
  if (title.mediaType === 'tv' && target.episode != null) {
    keywords.push(title.title + ' ' + seasonTag(target.season, target.episode));
  }
  keywords.push(title.title);
  if (title.originalTitle && title.originalTitle !== title.title) keywords.push(title.originalTitle);
  let lastErr = null;
  for (const kw of keywords) {
    try {
      const resp = await scrapeRequest('subhd', 'SubHD 搜索',
        subhdBase() + '/search/' + encodeURIComponent(kw),
        { jar: subhdSession(), userAgent: cfg.userAgent || undefined });
      if (resp.status >= 400) throw new Error('SubHD 搜索失败 HTTP ' + resp.status);
      const cards = parseSubhdCards(resp.text);
      if (cards.length) return cards;
    } catch (e) { lastErr = e; }
  }
  if (lastErr) throw lastErr;
  return [];
}
async function subhdDownload(cand) {
  await subhdEnsureLogin();
  const cfg = subConfig().subhd;
  const base = subhdBase();
  const sid = cand.download.sid;
  const jar = subhdSession();
  const ua = cfg.userAgent || undefined;
  const page = '/a/' + sid;
  const prep = await scrapeRequest('subhd', 'SubHD 准备下载', base + '/api/sub/prepare-download', {
    jar, userAgent: ua,
    fetch: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Referer: base + page, Origin: base, 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ sid })
    }
  });
  let data = {};
  try { data = JSON.parse(prep.text); } catch { throw new Error('SubHD 准备下载接口返回异常（可能需要登录或验证）'); }
  if (!(data.success && typeof data.url === 'string')) {
    throw new Error('SubHD 准备下载失败：' + (data.msg || 'HTTP ' + prep.status));
  }
  const downPage = data.url.startsWith('/') ? data.url : '/' + data.url;
  const gate = await scrapeRequest('subhd', 'SubHD 下载页', base + downPage,
    { jar, userAgent: ua, headers: { Referer: base + page } });
  if (gate.status >= 400) throw new Error('SubHD 下载页打开失败 HTTP ' + gate.status);
  const result = await scrapeRequest('subhd', 'SubHD 下载接口', base + '/api/sub/down', {
    jar, userAgent: ua,
    fetch: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Referer: base + downPage, Origin: base,
        'X-Requested-With': 'XMLHttpRequest'
      },
      body: JSON.stringify({ sid, turnstileToken: '', timeZone: 'Asia/Shanghai' })
    }
  });
  let rj = {};
  try { rj = JSON.parse(result.text); } catch { throw new Error('SubHD 下载接口返回异常（HTTP ' + result.status + '）'); }
  if (rj.success === true && rj.pass === true && rj.url) {
    const file = await scrapeRequest('subhd', 'SubHD 字幕文件', rj.url,
      { jar, userAgent: ua, headers: { Referer: base + downPage } });
    if (file.status >= 400 || !file.buffer.length) throw new Error('SubHD 字幕文件下载失败 HTTP ' + file.status);
    if (isHtmlBuffer(file.buffer)) throw new Error('SubHD 未返回字幕文件，请检查登录和验证状态');
    let ext = String(rj.url).split('?')[0].split('.').pop().toLowerCase();
    if (![...SUB_EXTS, 'zip', 'rar', '7z'].includes(ext)) ext = cand.ext || 'srt';
    return subtitleFilesFromBuffer(file.buffer,
      dispositionName(file.disposition, 'subhd.' + ext));
  }
  if (rj.wechatRequired) {
    // 取微信公众号验证码，提示用户发送后重试（验证码本身不是凭据）
    let code = '';
    try {
      const c = await scrapeRequest('subhd', 'SubHD 微信验证码', base + '/api/wechat-gate/code', {
        jar, userAgent: ua,
        fetch: { method: 'POST', headers: { Referer: base + '/down/' + sid, Origin: base, 'X-Requested-With': 'XMLHttpRequest' } }
      });
      code = String((JSON.parse(c.text) || {}).code || '');
    } catch { /* 取不到验证码也要明确报错 */ }
    throw new Error('SubHD 下载需要微信验证：请向公众号「火星研究社」发送'
      + (code ? ' ' + code : '验证码（在 SubHD 网页获取）') + '，验证后重试补齐');
  }
  if (rj.dailyLimitReached) throw new Error('SubHD 今日下载次数已用完');
  if (rj.turnstileRequired || /验证/.test(String(rj.msg || ''))) {
    throw new Error('SubHD 需要人机验证：请在浏览器完成验证后更新 Cookie 与 User-Agent 再重试');
  }
  throw new Error('SubHD 下载失败：' + (rj.msg || 'HTTP ' + result.status));
}

/* ---------------- 字幕库 Zimuku（实验性，网页解析） ---------------- */
const ZIMUKU_BLOCK = /网站访问认证|访问认证|yunsuo|安全验证|人机验证|请开启javascript|cloudflare|captcha/i;
function zimukuBase() {
  let d = String(subConfig().zimuku.baseUrl || 'https://zimuku.org').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(d)) d = 'https://' + d;
  return d;
}
function zimukuCheckBlock(text, status) {
  if (ZIMUKU_BLOCK.test(String(text || '').slice(0, 6000))) {
    throw new Error('字幕库站点需要验证，请更新 Cookie 或更换站点地址（设置→字幕）');
  }
  if ([403, 429, 503].includes(status)) {
    throw new Error('字幕库拒绝访问（HTTP ' + status + '），站点可能有 WAF 防护，请稍后重试或填写 Cookie');
  }
}
async function zimukuGet(pathOrUrl, label) {
  const cfg = subConfig().zimuku;
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : zimukuBase() + pathOrUrl;
  const resp = await scrapeRequest('zimuku', label, url, {
    headers: cfg.cookie ? { Cookie: cfg.cookie } : {}
  });
  zimukuCheckBlock(resp.text, resp.status);
  if (resp.status >= 400) throw new Error('字幕库返回 HTTP ' + resp.status);
  return resp;
}
function parseZimukuSearch(html) {
  const out = [];
  const seen = new Set();
  for (const m of html.matchAll(/<a[^>]+href="((?:https?:\/\/[^"/]+)?\/detail\/[^"#?]+\.html)"[^>]*>(.*?)<\/a>/gsi)) {
    const label = cleanText(m[2]);
    if (!label || seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ href: unescapeHtml(m[1]), label });
  }
  return out.slice(0, 20);
}
function zimukuLang(block) {
  const low = block.toLowerCase();
  if (/双语|雙語|中英|简英|繁英|chs[&._-]?eng/.test(low)) return 'bilingual';
  if (/zh-tw|繁中|繁体|繁體|cht|big5/.test(low)) return 'cht';
  if (/zh-cn|简中|简体|简體|chs|\bgb\b/.test(low)) return 'chs';
  return 'chs'; // 字幕库以中文为主，未标注按简体
}
function parseZimukuDetail(html, detailUrl, pageTitle) {
  const out = [];
  const seen = new Set();
  const push = (href, block) => {
    if (!href || href.startsWith('javascript:') || href.startsWith('#')) return;
    let abs = href;
    if (abs.startsWith('/')) abs = zimukuBase() + abs;
    else if (!abs.startsWith('http')) { try { abs = new URL(abs, detailUrl).href; } catch { return; } }
    if (seen.has(abs)) return;
    seen.add(abs);
    const nameM = /([^<>"\s]{2,120}\.(?:srt|ass|ssa|zip|rar|7z))/i.exec(block);
    const fmt = /\.ass\b|>ass</i.test(block) ? 'ass' : 'srt';
    out.push({
      source: 'zimuku', id: abs,
      name: ((nameM ? nameM[1] : '') + ' ' + (pageTitle || '')).trim(),
      lang: zimukuLang(block), ext: fmt,
      download: { href: abs }
    });
  };
  for (const m of html.matchAll(/<a[^>]+href="([^"]*(?:\/dld\/|\/download\/|\/subs\/)[^"]+)"[^>]*>(.*?)<\/a>/gsi)) {
    push(unescapeHtml(m[1]), html.slice(Math.max(0, m.index - 900), m.index + m[0].length + 500));
  }
  if (!out.length) {
    for (const m of html.matchAll(/['"](\/(?:dld|download|subs)\/[^'"]+)['"]/g)) {
      push(m[1], html.slice(Math.max(0, m.index - 600), m.index + 300));
    }
  }
  return out.slice(0, 15);
}
async function zimukuSearch(title, target) {
  const queries = [];
  if (title.mediaType === 'tv' && target.episode != null) {
    queries.push(title.title + ' ' + seasonTag(target.season, target.episode));
  }
  queries.push(title.title);
  let lastErr = null;
  for (const q of queries) {
    try {
      const resp = await zimukuGet('/search?q=' + encodeURIComponent(q), '字幕库搜索');
      const entries = parseZimukuSearch(resp.text)
        .filter(e => normTitle(e.label).includes(normTitle(title.title))
          || (title.originalTitle && normTitle(e.label).includes(normTitle(title.originalTitle))));
      const out = [];
      for (const entry of entries.slice(0, 3)) {
        try {
          const detail = await zimukuGet(entry.href, '字幕库详情');
          const titleM = /<title>(.*?)<\/title>/si.exec(detail.text);
          const pageTitle = titleM
            ? cleanText(titleM[1]).replace(/\s*[-_|].*字幕.*$/, '') : entry.label;
          out.push(...parseZimukuDetail(detail.text, detail.url, pageTitle || entry.label));
        } catch (e) { lastErr = e; if (!out.length && /验证|WAF/.test(e.message)) throw e; }
      }
      if (out.length) return out;
    } catch (e) { lastErr = e; if (/验证|WAF/.test(e.message)) throw e; }
  }
  if (lastErr) throw lastErr;
  return [];
}
async function zimukuDownload(cand) {
  const cfg = subConfig().zimuku;
  const resp = await scrapeRequest('zimuku', '字幕库下载', cand.download.href, {
    headers: { Referer: zimukuBase() + '/', ...(cfg.cookie ? { Cookie: cfg.cookie } : {}) }
  });
  zimukuCheckBlock(resp.text.slice(0, 8000), resp.status);
  if (resp.status >= 400) throw new Error('字幕库下载失败 HTTP ' + resp.status);
  if (/text\/html/i.test(resp.contentType) || isHtmlBuffer(resp.buffer)) {
    throw new Error('字幕库未返回字幕文件，请检查 Cookie（设置→字幕）');
  }
  let name = dispositionName(resp.disposition, '');
  if (!name) {
    name = cand.download.href.split('?')[0].split('/').pop() || 'zimuku';
    if (!name.includes('.')) name += resp.buffer[0] === 0x50 && resp.buffer[1] === 0x4b ? '.zip' : '.srt';
  }
  return subtitleFilesFromBuffer(resp.buffer, name);
}

/* ---------------- 主流程 ---------------- */
/* 同名字幕后缀白名单：base.chs.srt / base.zh-cn.ass / base.default.srt 算同名；
 * base.backup.srt、base.1080p.srt 这类不算（与 strm.js findSubtitleFiles 同规则） */
const SUB_SUFFIX_TOKENS = new Set(['chs', 'cht', 'zh', 'cn', 'tw', 'hk', 'hans', 'hant', 'chi', 'zho',
  'eng', 'en', 'gb', 'big5', 'bilingual', 'default', 'forced', 'sdh', 'cc', '简体', '繁体', '简中', '繁中', '中文', '双语']);
function isSameNameSubtitle(fileName, baseName) {
  const name = String(fileName || '');
  if (!name.startsWith(baseName + '.')) return false;
  const ext = organize.extOf(name);
  if (!SUB_EXTS.includes(ext)) return false;
  const middle = name.slice(baseName.length + 1, name.length - ext.length - 1);
  if (!middle) return true; // base.srt 本身
  return middle.toLowerCase().split(/[.\-_]/).filter(Boolean)
    .every(t => SUB_SUFFIX_TOKENS.has(t));
}
function existingSubtitle(dirAbs, baseName) {
  try {
    const hits = fs.readdirSync(dirAbs).filter(n => isSameNameSubtitle(n, baseName));
    hits.sort((a, b) => SUB_EXTS.indexOf(organize.extOf(a)) - SUB_EXTS.indexOf(organize.extOf(b)) || a.localeCompare(b));
    return hits[0] || null;
  } catch { return null; }
}
function subtitleFileName(strmRelPath, ext, sb) {
  const base = path.basename(strmRelPath).replace(/\.strm$/i, '');
  return base + '.' + (LANG_SUFFIX[sb.language] || 'chs') + '.' + ext;
}

/**
 * 为一批 STRM 文件补字幕。items: [{relPath, season, episode}]（relPath 相对 STRM 根目录）
 * 返回 { state, detail, files:[落盘相对路径], missing:[未补到的 relPath] }
 * state: done | partial | exists | no_source | not_found | failed | skipped
 */
/* 同标题并发补齐合并：相同条目直接复用进行中的任务；条目不同则排队等前一轮
 * 结束再跑（届时已有字幕会被跳过），避免重复搜索/下载消耗配额。 */
const ensureInFlight = new Map();
async function ensureSubtitles(title, items, strmRootAbs, opts = {}) {
  const titleKey = [title.mediaType || '', title.tmdbId || '', title.title || '', title.year || ''].join(':');
  const itemsKey = (items || []).map(i => i.relPath).sort().join('|');
  const running = ensureInFlight.get(titleKey);
  if (running) {
    if (running.itemsKey === itemsKey) {
      logger.info('subtitle', '字幕补齐已在进行中，合并等待：《' + title.title + '》');
      return running.promise;
    }
    return running.promise.catch(() => {}).then(() => ensureSubtitles(title, items, strmRootAbs, opts));
  }
  const promise = ensureSubtitlesInner(title, items, strmRootAbs, opts);
  ensureInFlight.set(titleKey, { itemsKey, promise });
  try { return await promise; } finally {
    if (ensureInFlight.get(titleKey) && ensureInFlight.get(titleKey).promise === promise) {
      ensureInFlight.delete(titleKey);
    }
  }
}

async function ensureSubtitlesInner(title, items, strmRootAbs, opts = {}) {
  const sb = subConfig();
  const deadline = Date.now() + (Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : 10 * 60 * 1000);
  const overBudget = () => Date.now() > deadline;
  if (!enabled()) return { state: 'skipped', detail: '字幕自动下载已关闭', files: [], missing: [] };
  const force = !!(config.get().strm && config.get().strm.forceRefreshMetadata);
  const todo = [];
  const files = [];
  for (const it of items) {
    const dirAbs = path.join(strmRootAbs, path.dirname(it.relPath));
    const base = path.basename(it.relPath).replace(/\.strm$/i, '');
    const exist = existingSubtitle(dirAbs, base);
    if (exist && !force) files.push(path.join(path.dirname(it.relPath), exist));
    else todo.push(it);
  }
  if (!todo.length) {
    logger.info('subtitle', '字幕已存在，跳过下载：《' + title.title + '》' + files.length + ' 个');
    return { state: 'exists', detail: '字幕已存在（' + files.length + ' 个）', files, missing: [] };
  }
  const sources = configuredSources();
  if (!sources.length) {
    const hint = missingCredentialHint();
    logger.warn('subtitle', '《' + title.title + '》字幕未补齐：' + hint);
    return { state: 'no_source', detail: hint, files, missing: todo.map(x => x.relPath) };
  }

  const done = new Set();
  let totalTried = 0; // 全组总下载尝试预算
  const errors = [];
  // 按季分组搜索（电影一组）；整包字幕一次下载覆盖多集
  const groups = new Map();
  for (const it of todo) {
    const key = title.mediaType === 'tv' ? 's' + (it.season || 1) : 'movie';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }
  for (const group of groups.values()) {
    const first = group[0];
    const target = {
      title: title.title, originalTitle: title.originalTitle, year: title.year,
      season: title.mediaType === 'tv' ? (first.season || 1) : null,
      episode: title.mediaType === 'tv' && group.length === 1 ? first.episode : null
    };
    let candidates = [];
    // 已有近满分候选就提前停，不再消耗后续渠道配额；多集组只认整包/范围候选
    // （单集候选分数再高也覆盖不了整组，仍要继续找整包）
    const scoreCeiling = 40 + (title.year ? 8 : 0) + (target.episode != null ? 40 : 0) + 10 + 6;
    const hasHighScore = () => candidates.some(c => {
      if (candidateSeasonEpisodeConflict(c.name, target)) return false;
      const score = matchScore(c, target, sb);
      if (score < Math.max(threshold(sb, target), scoreCeiling - 8)) return false;
      if (group.length > 1) {
        const ep = parseSeasonEpisode(c.name);
        return !!((ep && ep.range) || /全集|全\d+集|整季|合集|complete|season\s*pack/i.test(c.name));
      }
      return true;
    });
    // 多渠道顺序搜索合并：某渠道失败不影响其他渠道，每渠道候选数记日志
    for (const source of sources) {
      if (overBudget()) { errors.push('字幕补齐超过总时间预算，已停止继续搜索'); break; }
      if (candidates.length && hasHighScore()) {
        logger.info('subtitle', '已有高分字幕候选，跳过其余渠道：《' + title.title + '》');
        break;
      }
      try {
        let found = [];
        if (source === 'assrt') {
          const q = title.title + (title.mediaType === 'tv' ? ' S' + String(target.season).padStart(2, '0') : title.year ? ' ' + title.year : '');
          logger.info('subtitle', 'ASSRT 搜索字幕：《' + title.title + '》关键词「' + q + '」');
          found = await cachedSearch(subtitleCacheKey('assrt', title, target, sb) + ':' + q,
            'ASSRT「' + q + '」', () => assrtSearch(q));
          if (!found.length && title.originalTitle && title.originalTitle !== title.title) {
            found = await cachedSearch(subtitleCacheKey('assrt', title, target, sb) + ':' + title.originalTitle,
              'ASSRT「' + title.originalTitle + '」', () => assrtSearch(title.originalTitle));
          }
        } else if (source === 'opensubtitles') {
          logger.info('subtitle', 'OpenSubtitles 搜索字幕：《' + title.title + '》TMDB ' + title.tmdbId);
          found = await cachedSearch(subtitleCacheKey('opensubtitles', title, target, sb),
            'OpenSubtitles TMDB ' + title.tmdbId, () => osSearch(title, target));
        } else {
          const label = SOURCE_NAMES[source] || source;
          logger.info('subtitle', label + ' 搜索字幕：《' + title.title + '》'
            + (title.mediaType === 'tv' ? ' ' + seasonTag(target.season, target.episode) : ''));
          const fn = { subhd: subhdSearch, zimuku: zimukuSearch, subdl: subdlSearch,
            subf2m: subf2mSearch, subtitlecat: subtitleCatSearch }[source];
          found = await cachedSearch(subtitleCacheKey(source, title, target, sb),
            label + '「' + title.title + '」', () => fn(title, target));
        }
        logger.info('subtitle', (SOURCE_NAMES[source] || source) + ' 候选 ' + found.length + ' 条：《' + title.title + '》');
        candidates.push(...found);
      } catch (e) {
        errors.push(e.message);
        logger.warn('subtitle', '字幕源搜索失败（' + (SOURCE_NAMES[source] || source) + '）：' + e.message);
      }
    }
    const seenCand = new Set();
    candidates = candidates
      .filter(c => { const k = c.source + ':' + c.id; if (seenCand.has(k)) return false; seenCand.add(k); return true; })
      .filter(c => !candidateSeasonEpisodeConflict(c.name, target))
      .map(c => ({ ...c, score: matchScore(c, target, sb) }))
      .filter(c => c.score >= threshold(sb, target))
      .sort((a, b) => b.score - a.score);
    logger.info('subtitle', '《' + title.title + '》字幕候选 ' + candidates.length + ' 条（达匹配阈值）',
      candidates.slice(0, 5).map(c => c.source + '「' + c.name + '」分' + c.score));
    if (!candidates.length) continue;

    // 依次尝试候选下载，直到本组全部补齐或候选耗尽（最多试 6 个）
    // 某渠道撞到微信验证/403/需登录时，剩余同渠道候选大概率同样失败，跳过省配额和时间
    const blockedSources = new Set();
    let tried = 0;
    for (const cand of candidates) {
      if (tried >= 6 || totalTried >= 12) break;
      if (overBudget()) { errors.push('字幕补齐超过总时间预算，已停止继续下载'); break; }
      if (blockedSources.has(cand.source)) continue;
      if (group.every(it => done.has(it.relPath))) break;
      tried++; totalTried++;
      try {
        logger.info('subtitle', '下载字幕候选：' + cand.source + '「' + cand.name + '」（匹配分 ' + cand.score + '）');
        const subFiles = cand.source === 'assrt' ? await assrtDownload(cand.id)
          : cand.source === 'opensubtitles' ? await osDownload(cand.id)
          : await { subhd: subhdDownload, zimuku: zimukuDownload, subdl: subdlDownload,
              subf2m: subf2mDownload, subtitlecat: subtitleCatDownload }[cand.source](cand);
        // 逐集按内含文件季集匹配；同一内含文件只分给一集，单文件不复制到多集
        const usedFiles = new Set();
        for (const it of group) {
          if (done.has(it.relPath)) continue;
          const epTarget = { ...target, episode: title.mediaType === 'tv' ? it.episode : null };
          const picked = pickSubtitleFile(subFiles, epTarget, cand, sb, group.length, usedFiles);
          if (!picked) continue;
          usedFiles.add(picked.index);
          const pick = picked.file;
          const dirAbs = path.join(strmRootAbs, path.dirname(it.relPath));
          fs.mkdirSync(dirAbs, { recursive: true });
          const fileName = subtitleFileName(it.relPath, pick.ext, sb);
          fs.writeFileSync(path.join(dirAbs, fileName), pick.text, 'utf8');
          const rel = path.join(path.dirname(it.relPath), fileName);
          files.push(rel);
          done.add(it.relPath);
          logger.info('subtitle', '字幕已落盘：' + rel + '（源 ' + cand.source + '「' + pick.name + '」）');
        }
      } catch (e) {
        errors.push(e.message);
        logger.warn('subtitle', '字幕候选下载失败：' + cand.source + '「' + cand.name + '」' + e.message);
        if (/微信验证|HTTP 403|需要登录|Cloudflare|人机验证/.test(e.message)) {
          blockedSources.add(cand.source);
          logger.info('subtitle', (SOURCE_NAMES[cand.source] || cand.source) + ' 渠道受限，本轮跳过其余候选，换其他渠道');
        }
      }
    }
  }
  const missing = todo.filter(it => !done.has(it.relPath)).map(it => it.relPath);
  if (!missing.length) return { state: 'done', detail: '字幕已补齐（' + files.length + ' 个）', files, missing };
  if (done.size) return { state: 'partial', detail: '字幕部分补齐，还差 ' + missing.length + ' 个' + (errors.length ? '；' + errors[0] : ''), files, missing };
  const detail = errors.length ? '字幕下载失败：' + errors[0] : '字幕源未搜到匹配的中文字幕（可放宽匹配严格度后重试补齐）';
  logger.warn('subtitle', '《' + title.title + '》' + detail);
  return { state: errors.length ? 'failed' : 'not_found', detail, files, missing };
}

module.exports = {
  ensureSubtitles, enabled, configuredSources, missingCredentialHint,
  matchScore, detectLang, decodeSubtitle, unzipEntries, subtitleFilesFromBuffer,
  subtitleFileName, existingSubtitle, threshold,
  parseAssrtSearch, parseAssrtDetail, parseOsSearch, normalizeList,
  parseSubdlSearch, parseSubf2mEntries, parseSubf2mItems,
  parseSubtitleCatSearch, parseSubtitleCatDetail, parseSubhdCards,
  parseZimukuSearch, parseZimukuDetail, SOURCE_NAMES,
  createRateLimiter, rateLimitPerMinute, assrtSearch,
  parseSeasonEpisode, explicitSeasonOf, candidateSeasonEpisodeConflict, pickSubtitleFile,
  isSameNameSubtitle, cachedSearch, subtitleCacheKey,
  subhdSearch, zimukuSearch, subdlSearch, subf2mSearch, subtitleCatSearch
};
