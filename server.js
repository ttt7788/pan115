'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const db = require('./db');
const tmdb = require('./tmdb');
const search = require('./search');
const pan = require('./pan115');
const pipeline = require('./pipeline');
const playLogSeen = new Map();
const codeUpdate = require('./update');
function updateKey() {
  const c = config.get();
  if (c.playKey) return c.playKey;
  return crypto.createHash('sha256').update('pan115-update:' + (c.adminPassword || '')).digest('hex');
} // 播放成功日志去重：id -> 上次记录时间
const resourceGroup = require('./resource-group');
const linkCheck = require('./link-check');
const quality = require('./quality');
const logger = require('./logger');
const metadata = require('./metadata');
const offline = require('./offline');
const manualOrganize = require('./manual-organize');
const strmLib = require('./strm');
const collector = require('./collector');
const categoryLib = require('./category');
const plugins = require('./plugin');
const { APP_VERSION } = require('./version');
const playProxy = require('./play-proxy');
const { proxyFetch, parseProxy, resolveProxy, testProxy } = require('./proxy-fetch');

const PUBLIC_DIR = path.join(__dirname, 'public');
const IMG_CACHE = require('./paths').imgCacheDir;
fs.mkdirSync(IMG_CACHE, { recursive: true });

/* ---------------- 登录会话（HMAC 签名 Cookie） ---------------- */
function sessionSecret() {
  const cfg = config.get();
  return crypto.createHash('sha256').update('pan115:' + (cfg.adminPassword || '')).digest();
}
function makeSession() {
  const exp = Date.now() + 7 * 24 * 3600 * 1000;
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function isAuthed(req) {
  const cookie = String(req.headers.cookie || '');
  const m = /(?:^|;\s*)pan115_session=([^;]+)/.exec(cookie);
  if (!m) return false;
  const [payload, sig] = m[1].split('.');
  if (!payload || !sig) return false;
  const expect = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return false;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString()).exp > Date.now(); } catch { return false; }
}
const loginAttempts = new Map();
const qrLoginDone = new Map(); // 二维码 uid -> 登录结果 Promise（幂等，10 分钟过期）
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || '')), bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}
function loginRateLimited(ip) {
  const now = Date.now();
  if (loginAttempts.size > 1000) for (const [k, v] of loginAttempts) if (now > v.resetAt) loginAttempts.delete(k);
  const rec = loginAttempts.get(ip);
  return !!(rec && now <= rec.resetAt && rec.count >= 20);
}
function recordLoginFailure(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip) || { count: 0, resetAt: now + 10 * 60 * 1000 };
  if (now > rec.resetAt) { rec.count = 0; rec.resetAt = now + 10 * 60 * 1000; }
  rec.count++;
  loginAttempts.set(ip, rec);
}

/* ---------------- 工具 ---------------- */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function bodyError(message, status) { return Object.assign(new Error(message), { status }); }
function readBody(req, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => {
      done(reject, bodyError('请求体读取超时', 408));
      try { req.destroy(); } catch { /* 忽略 */ }
    }, timeoutMs);
    if (timer.unref) timer.unref();
    req.on('data', c => {
      if (settled) return;
      size += c.length;
      if (size > 256 * 1024) { done(reject, bodyError('请求体过大', 413)); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return done(resolve, {});
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return done(reject, bodyError('JSON 解析失败', 400)); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return done(reject, bodyError('请求体必须是 JSON 对象', 400));
      }
      done(resolve, parsed);
    });
    req.on('error', e => done(reject, e));
  });
}
function readRawBody(req, maxBytes, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => {
      done(reject, bodyError('安装包上传超时', 408));
      try { req.destroy(); } catch { /* 忽略 */ }
    }, timeoutMs);
    if (timer.unref) timer.unref();
    req.on('data', c => {
      if (settled) return;
      size += c.length;
      if (size > maxBytes) { done(reject, bodyError('安装包过大（上限 ' + Math.round(maxBytes / 1024 / 1024) + 'MB）', 413)); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => done(resolve, Buffer.concat(chunks)));
    req.on('error', e => done(reject, e));
  });
}
/** 文件流输出：error 不崩进程，未写头回 500、已写头断开连接；客户端断开停读文件 */
function pipeFile(res, abs, headers) {
  const stream = fs.createReadStream(abs);
  stream.on('error', e => {
    logger.warn('system', '文件读取失败：' + abs + '（' + e.message + '）');
    if (!res.headersSent) { try { res.writeHead(500); res.end(); } catch { /* 忽略 */ } }
    else { try { res.destroy(); } catch { /* 忽略 */ } }
  });
  res.on('close', () => { try { stream.destroy(); } catch { /* 忽略 */ } });
  res.writeHead(200, headers);
  stream.pipe(res);
  return true;
}
function originOf(req, body) {
  // 隧道转发时 Host 是 localhost:3200，真实对外地址以浏览器 location.origin 为准（校验格式）
  const claimed = body && typeof body.origin === 'string' ? body.origin.trim() : '';
  if (claimed) {
    try {
      const u = new URL(claimed);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && u.host && !u.username && !u.password) {
        return u.protocol + '//' + u.host;
      }
    } catch { /* 非法 origin 忽略 */ }
  }
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:3200');
  const host = /^[A-Za-z0-9.\-\[\]:]+$/.test(rawHost) ? rawHost : '127.0.0.1:3200';
  return proto + '://' + host;
}
function publicTitle(t, authed) {
  if (!t) return null;
  if (!authed) return { ...t, subscribed: false, subscriptionStatus: null };
  const sub = db.getSubscription(t.id);
  return { ...t, subscribed: !!sub, subscriptionStatus: sub ? sub.status : null };
}
function publicResources(list, title) {
  // 失效链接直接屏蔽不展示（检测/转存确认的坏链），只回报屏蔽条数
  return list.filter(r => r.panType === '115' && !r.dead).map(r => {
    const q = quality.qualityOfResource(r, config.get().wash);
    const info = title ? resourceGroup.identify(r, title, config.get().wash) : { season: null, episode: null, seasons: [], pack: false };
    return {
      id: r.id, panType: r.panType, name: r.name, sizeText: r.sizeText,
      season: info.season, seasons: info.seasons || [], episode: info.episode, pack: info.pack,
      packKind: info.packKind || null, coverageKind: info.coverageKind || '', coverageLabel: info.coverageLabel || '',
      quality: q.quality, qualityTags: q.tags, qualityScore: q.displayScore,
      qualityGrade: q.grade, qualitySummary: q.summary, cam: q.cam,
      score: q.compareScore, source: r.source, dead: false, deadReason: '',
      checkState: r.checkState || '', checkReason: r.checkReason || '', checkedAt: r.checkedAt || 0,
      url: r.url, receiveCode: r.receiveCode, shareCode: r.shareCode
    };
  }).sort((a, b) => b.score - a.score);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
  const abs = path.join(PUBLIC_DIR, rel);
  let stat;
  try { stat = fs.statSync(abs); } catch { return false; }
  if (!(abs === PUBLIC_DIR || abs.startsWith(PUBLIC_DIR + path.sep)) || stat.isDirectory()) return false;
  return pipeFile(res, abs, { 'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
}

/* TMDB 海报代理：只允许 image.tmdb.org，带磁盘缓存；走统一代理，并发同图合并为一次拉取 */
const imageInflight = new Map();
async function fetchImageCached(url, cacheFile) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000); // 超时覆盖响应正文读取，不只等响应头
  try {
    const r = await proxyFetch(url, { signal: ctl.signal, maxBytes: 8 * 1024 * 1024 });
    if (!r.ok) throw new Error('海报上游 HTTP ' + r.status);
    const contentType = r.headers.get('content-type') || '';
    if (!/^image\//i.test(contentType)) throw new Error('海报上游返回非图片');
    if (Number(r.headers.get('content-length')) > 8 * 1024 * 1024) throw new Error('海报过大');
    let buf;
    if (r.body && typeof r.body.getReader === 'function') {
      const reader = r.body.getReader();
      const chunks = []; let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > 8 * 1024 * 1024) { try { await reader.cancel(); } catch { /* 忽略 */ } throw new Error('海报过大'); }
        chunks.push(Buffer.from(value));
      }
      buf = Buffer.concat(chunks);
    } else {
      buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 8 * 1024 * 1024) throw new Error('海报过大');
    }
    const tmpFile = cacheFile + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(tmpFile, buf);
      fs.renameSync(tmpFile, cacheFile);
    } catch (e) {
      try { fs.unlinkSync(tmpFile); } catch { /* 忽略 */ }
      throw e;
    }
    return { buf, contentType: contentType || 'image/jpeg' };
  } finally { clearTimeout(timer); }
}
async function serveImage(req, res, u) {
  let url;
  try { url = new URL(u); } catch { res.writeHead(400); return res.end(); }
  let imgHost = 'image.tmdb.org';
  try { imgHost = new URL(config.get().tmdbImageBase || 'https://image.tmdb.org/t/p').hostname; } catch { /* 用默认 */ }
  if ((url.hostname !== 'image.tmdb.org' && url.hostname !== imgHost) || url.protocol !== 'https:') { res.writeHead(403); return res.end(); }
  const key = crypto.createHash('sha1').update(url.toString()).digest('hex');
  const cacheFile = path.join(IMG_CACHE, key);
  if (fs.existsSync(cacheFile)) {
    return pipeFile(res, cacheFile, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800' });
  }
  try {
    if (!imageInflight.has(key)) {
      const job = fetchImageCached(url, cacheFile);
      imageInflight.set(key, job);
      job.then(() => imageInflight.delete(key), () => imageInflight.delete(key));
    }
    const { buf, contentType } = await imageInflight.get(key);
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=604800' });
    res.end(buf);
  } catch (e) {
    logger.warn('system', '海报拉取失败：' + url.hostname + url.pathname + '（' + e.message + '）');
    if (!res.headersSent && !res.destroyed) { res.writeHead(502); res.end(); }
  }
}

/* ---------------- 路由 ---------------- */
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const u = new URL(req.url, 'http://localhost');
  const pathname = u.pathname;
  const authed = isAuthed(req);
  try {
    if (pathname === '/img') return serveImage(req, res, u.searchParams.get('u') || '');

    if (pathname.startsWith('/play/') || pathname.startsWith('/d/')) {
      const seg = pathname.split('/')[2] || '';
      const parsed = require('./strm').parsePlaySegment(seg);
      const id = parsed ? parsed.id : NaN;
      const file = Number.isInteger(id) && id > 0 ? db.getStrmFile(id) : null;
      const given = (parsed && parsed.key) || u.searchParams.get('k') || '';
      const keyOk = file && [file.playKey, config.get().playKey].some(k => k && safeEqual(given, k));
      if (!file || !keyOk) { res.writeHead(404); return res.end('not found'); }
      const logPlaySuccess = () => {
        // 播放器拖动/分段会多次请求同一地址，60 秒内同一文件只记一条
        const now = Date.now();
        if (playLogSeen.get(id) && now - playLogSeen.get(id) < 60000) return;
        if (playLogSeen.size > 500) for (const [k, v] of playLogSeen) if (now - v > 60000) playLogSeen.delete(k);
        playLogSeen.set(id, now);
        const t = file.titleId ? db.getTitle(file.titleId) : null;
        const name = t ? '《' + t.title + '》' + (t.year ? '（' + t.year + '）' : '') : file.fileName;
        const ep = file.season != null && file.episode != null
          ? ' S' + String(file.season).padStart(2, '0') + 'E' + String(file.episode).padStart(2, '0') : '';
        logger.info('strm', '播放成功：' + name + ep + '（' + file.fileName + '）');
      };
      const playMode = (config.get().strm || {}).playMode === 'proxy' ? 'proxy' : 'redirect';
      // 反代用固定 UA 取直链并转发（直链与 UA 绑定）；302 模式用播放器 UA
      const ua = playMode === 'proxy' ? pan.UA : req.headers['user-agent'];
      logger.info('strm', '播放请求：' + req.method + ' ' + file.fileName + '，模式 ' + playMode
        + '，Range ' + (req.headers.range || '无') + '，UA ' + String(req.headers['user-agent'] || '无').slice(0, 160));
      const attempt = async pickcode => {
        const url = await pan.downloadUrl(pickcode, ua);
        if (playMode === 'redirect') {
          logPlaySuccess();
          res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        const ctl = new AbortController();
        const upstream = await playProxy.fetchUpstream(url, {
          range: req.headers.range, method: req.method, userAgent: pan.UA, signal: ctl.signal
        });
        if (upstream.status >= 400 && upstream.status !== 416) {
          try { if (upstream.body) await upstream.body.cancel(); } catch { /* ignore */ }
          const e = new Error('115 上游返回 HTTP ' + upstream.status);
          e.status = upstream.status;
          throw e;
        }
        logPlaySuccess();
        await playProxy.streamToClient(req, res, upstream, { fileName: file.fileName, abortController: ctl });
      };
      try {
        let pickcode = file.pickcode;
        if (!pickcode) {
          const info = await pan.getFileInfo(file.fileId);
          pickcode = info.pickcode;
          if (pickcode) db.updateStrmPickcode(id, pickcode);
        }
        try {
          await attempt(pickcode);
        } catch (e) {
          if (res.headersSent) throw e;
          // pickcode 过期：按 fid 刷新后重试一次
          const info = await pan.getFileInfo(file.fileId);
          if (info.pickcode && info.pickcode !== pickcode) {
            db.updateStrmPickcode(id, info.pickcode);
            await attempt(info.pickcode);
          } else throw e;
        }
      } catch (e) {
        logger.error('strm', 'STRM 播放失败（' + file.relPath + '，模式 ' + playMode
          + (e.status ? '，上游 HTTP ' + e.status : '') + '）：' + e.message);
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end('播放失败：' + e.message);
        } else { try { res.destroy(); } catch { /* ignore */ } }
      }
      return; // 播放已响应（302/反代/502），不能再落到后续路由重复写头
    }

    if (pathname === '/api/update/manifest' || pathname === '/api/update/file') {
      const given = req.headers['x-update-key'] || '';
      const key = updateKey();
      if (!safeEqual(given, key)) {
        return sendJson(res, 401, { error: '更新密钥不一致' });
      }
      if (pathname === '/api/update/manifest') return sendJson(res, 200, codeUpdate.manifestObject());
      const buf = codeUpdate.readFile(u.searchParams.get('name') || '');
      if (!buf) return sendJson(res, 404, { error: '文件不在更新清单内' });
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
      return res.end(buf);
    }
    if (pathname === '/api/update/check' && req.method === 'GET') {
      if (!authed) return sendJson(res, 401, { error: '请先登录' });
      try { return sendJson(res, 200, await codeUpdate.checkUpdate(config.get().updateSource, updateKey())); }
      catch (e) { return sendJson(res, 502, { error: e.message }); }
    }
    if (pathname === '/api/update/status' && req.method === 'GET') {
      if (!authed) return sendJson(res, 401, { error: '请先登录' });
      return sendJson(res, 200, codeUpdate.getUpdateStatus());
    }
    if (pathname === '/api/update/pull' && req.method === 'POST') {
      if (!authed) return sendJson(res, 401, { error: '请先登录' });
      const c = config.get();
      // 必须先检查到新版本才能更新：未检查/已过期/已是最新一律拒绝（进行中重复点击除外，返回当前状态）
      if (codeUpdate.getUpdateStatus().state !== 'running') {
        const gate = codeUpdate.assertCanUpdate(c.updateSource);
        if (!gate.ok) {
          logger.warn('update', '一键更新被拒绝：' + gate.error);
          return sendJson(res, 409, { error: gate.error });
        }
      }
      // 后台执行并立即返回状态，前端轮询 /api/update/status 显示进度；进行中重复点击返回当前状态
      const status = codeUpdate.startUpdate(c.updateSource, updateKey(), {
        onDone: r => {
          const decision = codeUpdate.decideRestart(r.updated);
          if (decision.restart) codeUpdate.scheduleRestart(r.updated);
          return !!decision.restart;
        },
        onError: e => logger.warn('update', '一键更新失败：' + e.message)
      });
      return sendJson(res, 200, status);
    }

    if (pathname === '/api/me') return sendJson(res, 200, { authed });
    if (pathname === '/api/site') {
      const c = config.get();
      return sendJson(res, 200, { siteName: c.siteName || '115影库', homeSections: c.homeSections, appVersion: APP_VERSION });
    }
    if (pathname === '/api/login' && req.method === 'POST') {
      const ip = req.socket.remoteAddress || '';
      if (loginRateLimited(ip)) return sendJson(res, 429, { error: '登录尝试过多，请稍后再试' });
      const body = await readBody(req);
      const pw = String(body.password || '');
      const expect = String(config.get().adminPassword || '');
      const ok = !!expect && safeEqual(pw, expect);
      if (!ok) { recordLoginFailure(ip); logger.warn('system', '管理员登录失败（密码不正确）'); return sendJson(res, 401, { error: '密码不正确' }); }
      logger.info('system', '管理员登录成功');
      res.setHeader('Set-Cookie', 'pan115_session=' + makeSession() + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + 7 * 24 * 3600);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', 'pan115_session=; Path=/; HttpOnly; Max-Age=0');
      return sendJson(res, 200, { ok: true });
    }

    if (['/api/home', '/api/trending', '/api/search'].includes(pathname)
      || /^\/api\/title\/(movie|tv)\/\d+$/.test(pathname)) {
      if (!authed) return sendJson(res, 401, { error: '后台功能，请先登录' });
    }
    if (pathname === '/api/home') {
      const settled = await Promise.allSettled([
        tmdb.trending(), tmdb.trendingByType('movie'), tmdb.trendingByType('tv')
      ]);
      if (settled.every(r => r.status === 'rejected')) throw settled[0].reason;
      const [all, movies, tvs] = settled.map(r => r.status === 'fulfilled' ? r.value : []);
      for (const t of [...all, ...movies, ...tvs]) db.upsertTitle(t);
      const hero = all.filter(t => t.backdrop).slice(0, 6);
      const sec = config.get().homeSections || {};
      const rows = [];
      if (sec.trending !== false) rows.push({ key: 'trending', title: '本周热门 Top 10', list: all.map(t => publicTitle(t, authed)) });
      if (sec.movie !== false) rows.push({ key: 'movie', title: '热门电影', list: movies.map(t => publicTitle(t, authed)) });
      if (sec.tv !== false) rows.push({ key: 'tv', title: '热门剧集', list: tvs.map(t => publicTitle(t, authed)) });
      return sendJson(res, 200, {
        siteName: config.get().siteName || '115影库',
        hero: hero.map(t => publicTitle(t, authed)),
        rows
      });
    }
    if (pathname === '/api/trending') {
      const list = await tmdb.trending();
      for (const t of list) db.upsertTitle(t);
      return sendJson(res, 200, { list: list.map(t => publicTitle(t, authed)) });
    }
    if (pathname === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim();
      if (!q) return sendJson(res, 400, { error: '请输入片名' });
      logger.info('search', 'TMDB 搜索：' + q);
      const list = await tmdb.search(q);
      for (const t of list) db.upsertTitle(t);
      return sendJson(res, 200, { list: list.map(t => publicTitle(t, authed)) });
    }
    const titleMatch = /^\/api\/title\/(movie|tv)\/(\d+)$/.exec(pathname);
    if (titleMatch) {
      const t = await tmdb.detail(titleMatch[1], Number(titleMatch[2]));
      if (!t) return sendJson(res, 404, { error: '未找到该条目' });
      db.upsertTitle(t);
      return sendJson(res, 200, { title: publicTitle(db.getTitle(t.id), authed), strm: authed ? db.listStrmFiles(t.id).map(f => strmLib.publicStrmFile(f)) : [] });
    }
    const resMatch = /^\/api\/title\/(movie|tv)\/(\d+)\/resources$/.exec(pathname);
    if (resMatch) {
      if (!authed) return sendJson(res, 401, { error: '资源列表属于后台功能，请先登录' });
      const id = resMatch[1] + ':' + resMatch[2];
      let title = db.getTitle(id);
      if (!title) {
        const t = await tmdb.detail(resMatch[1], Number(resMatch[2]));
        if (!t) return sendJson(res, 404, { error: '未找到该条目' });
        title = db.upsertTitle(t);
      }
      const ttlHours = Math.min(720, Math.max(1, Number(config.get().resourceCacheHours) || 24));
      const refresh = u.searchParams.get('refresh') === '1';
      let cacheRow = db.getResourceSearchCache(id);
      let list = db.listResources(id);
      // 存量兼容：本地库已有资源但还没有缓存记录，按已有资源直接显示（时间取最新入库时间）
      if (!cacheRow && list.length) {
        const channels = {};
        for (const r of list) channels[r.source || '其他渠道'] = (channels[r.source || '其他渠道'] || 0) + 1;
        cacheRow = { searchedAt: Math.max(...list.map(r => r.createdAt || 0)) || Date.now(), channels, magnets: [] };
      }
      let magnets;
      let fromCache = false;
      if (cacheRow && !refresh) {
        // 搜过就直接显示缓存，不再自动全渠道搜索；过期也先显示，页面提示可重新搜索
        fromCache = true;
        magnets = Array.isArray(cacheRow.magnets) ? cacheRow.magnets : [];
        logger.info('search', '《' + title.title + '》资源走缓存（上次搜索 ' + new Date(cacheRow.searchedAt).toLocaleString('zh-CN', { hour12: false }) + '），未重新搜索');
      } else {
        const beforeCodes = new Set(list.map(r => r.shareCode));
        const found = await search.searchResources(title.title, title.year,
          { mediaType: title.mediaType, tmdbId: title.tmdbId, titleId: title.id, force: refresh });
        const found115 = Array.isArray(found) ? found : (found.resources || []);
        magnets = Array.isArray(found) ? [] : (found.magnets || []);
        if (found115.length) db.upsertResources(id, found115);
        list = db.listResources(id);
        const channels = {};
        for (const r of found115) channels[r.source || '其他渠道'] = (channels[r.source || '其他渠道'] || 0) + 1;
        if (magnets.length) channels['磁力'] = magnets.length;
        if (found115.length || magnets.length) {
          // 只缓存有资源的结果
          cacheRow = db.setResourceSearchCache(id, channels, magnets);
        } else if (!list.length) {
          // 本次没搜到、本地也没有存量资源：不写缓存并清掉旧空缓存，下次打开重新搜索
          db.deleteResourceSearchCache(id);
          cacheRow = null;
          logger.info('search', '《' + title.title + '》本次未搜到资源，不缓存，下次打开将重新搜索');
        }
        // 本次没搜到新资源但本地有存量资源：保留原缓存（显示的仍是已有资源），不拿空结果覆盖
        // 等待资源的订阅：真有新资源补充进来才自动重试流水线
        const sub = db.getSubscription(id);
        if (sub && sub.status === 'waiting' && list.some(r => !r.dead && !beforeCodes.has(r.shareCode))) {
          setImmediate(() => pipeline.processSubscription(id, originOf(req)).catch(e => logger.error('subscription', '新资源自动重试流水线失败（' + id + '）：' + e.message, e)));
        }
      }
      // 展示前检测链接有效性：失效直接屏蔽并标坏链，临时错误标注未确认不屏蔽；结果缓存不重复请求
      const checkResult = await linkCheck.checkResources(list, { title: title.title, force: refresh });
      const hiddenDead = list.filter(r => r.dead).length;
      const items = publicResources(list, title);
      const groups = resourceGroup.groupResources(items, title, config.get().wash);
      const cache = {
        // 无缓存（没搜到资源）时 searchedAt 为 null，前端据此提示未缓存、下次自动重新搜索
        searchedAt: cacheRow ? cacheRow.searchedAt : null,
        cached: !!cacheRow,
        ttlHours, fromCache,
        expired: !!cacheRow && (Date.now() - cacheRow.searchedAt > ttlHours * 3600 * 1000),
        channels: cacheRow ? (cacheRow.channels || {}) : {}
      };
      return sendJson(res, 200, { total: items.length, items, groups, magnets, cache, hiddenDead, linkCheck: checkResult });
    }

    /* 以下需要登录 */
    const needAuth = pathname.startsWith('/api/subscribe') || pathname.startsWith('/api/subscriptions')
      || pathname.startsWith('/api/settings') || pathname.startsWith('/api/organize')
      || pathname.startsWith('/api/pan115') || pathname.startsWith('/api/logs')
      || pathname.startsWith('/api/offline') || pathname.startsWith('/api/catalog')
      || pathname.startsWith('/api/plugins')
      || pathname === '/api/strm-subtitle';
    if (needAuth && !authed) return sendJson(res, 401, { error: '后台功能，请先登录' });

    /* 资源采集库：TMDB 采集数据海报墙 + 手动采集 */
    if (pathname === '/api/catalog' && req.method === 'GET') {
      const p = u.searchParams;
      const r = db.listCatalog({
        type: p.get('type') || '', genre: p.get('genre') || '', year: p.get('year') || '', country: p.get('country') || '',
        q: (p.get('q') || '').trim().slice(0, 60), sort: p.get('sort') || 'popularity',
        limit: p.get('limit'), offset: p.get('offset')
      });
      return sendJson(res, 200, { ...r, status: collector.status() });
    }
    if (pathname === '/api/catalog/status' && req.method === 'GET') {
      return sendJson(res, 200, collector.status());
    }
    if (pathname === '/api/catalog/collect' && req.method === 'POST') {
      if (collector.status().running) return sendJson(res, 200, { ok: true, running: true });
      collector.collectNow({ manual: true }).catch(e => logger.error('catalog', '手动采集失败：' + e.message, e));
      return sendJson(res, 200, { ok: true, running: true });
    }

    /* 插件中心：列表/启停/配置/卸载/zip 与 URL 安装（全部后台登录） */
    if (pathname === '/api/plugins' && req.method === 'GET') {
      return sendJson(res, 200, { list: plugins.list(), apiVersion: plugins.API_VERSION, appVersion: APP_VERSION });
    }
    if (pathname === '/api/plugins/doc' && req.method === 'GET') {
      // 开发文档单一来源：直接读项目 PLUGIN.md，前端渲染，随一键更新同步
      try {
        const markdown = fs.readFileSync(path.join(__dirname, 'PLUGIN.md'), 'utf8');
        return sendJson(res, 200, { markdown });
      } catch (e) { return sendJson(res, 404, { error: '开发文档 PLUGIN.md 不存在' }); }
    }
    if (pathname === '/api/plugins/install-zip' && req.method === 'POST') {
      const buf = await readRawBody(req, 10 * 1024 * 1024);
      try {
        const info = await plugins.installFromZip(buf);
        return sendJson(res, 200, { ok: true, plugin: info });
      } catch (e) { return sendJson(res, 400, { error: e.message }); }
    }
    if (pathname === '/api/plugins/online' && req.method === 'GET') {
      try {
        return sendJson(res, 200, { list: await plugins.onlineList() });
      } catch (e) { return sendJson(res, 502, { error: e.message }); }
    }
    if (pathname === '/api/plugins/install-online' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const info = await plugins.installOnline(body.id);
        return sendJson(res, 200, { ok: true, plugin: info });
      } catch (e) { return sendJson(res, 400, { error: e.message }); }
    }
    if (pathname === '/api/plugins/install-url' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const info = await plugins.installFromUrl(body.url);
        return sendJson(res, 200, { ok: true, plugin: info });
      } catch (e) { return sendJson(res, 400, { error: e.message }); }
    }
    const pluginActionMatch = /^\/api\/plugins\/([a-z0-9][a-z0-9_-]{1,63})\/action\/(.+)$/.exec(pathname);
    if (pluginActionMatch && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await plugins.runAction(pluginActionMatch[1], decodeURIComponent(pluginActionMatch[2]), body.params || {});
        return sendJson(res, 200, { ok: true, result });
      } catch (e) { return sendJson(res, 400, { error: e.message }); }
    }
    const pluginMatch = /^\/api\/plugins\/([a-z0-9][a-z0-9_-]{1,63})(?:\/(enable|disable|config))?$/.exec(pathname);
    if (pluginMatch && (req.method === 'POST' || req.method === 'DELETE')) {
      const [, pid, action] = pluginMatch;
      try {
        if (req.method === 'DELETE' && !action) return sendJson(res, 200, await plugins.uninstall(pid));
        if (action === 'enable') return sendJson(res, 200, { ok: true, plugin: await plugins.setEnabled(pid, true) });
        if (action === 'disable') return sendJson(res, 200, { ok: true, plugin: await plugins.setEnabled(pid, false) });
        if (action === 'config') {
          const body = await readBody(req);
          return sendJson(res, 200, { ok: true, plugin: await plugins.saveConfig(pid, body.config || {}) });
        }
      } catch (e) { return sendJson(res, 400, { error: e.message }); }
    }

    if (pathname === '/api/offline' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const r = await offline.pushOffline({
          magnet: String(body.magnet || ''), titleId: String(body.titleId || ''),
          origin: originOf(req, body)
        });
        return sendJson(res, 200, { ok: true, task: r });
      } catch (e) {
        logger.warn('transfer', '磁力推送离线失败：' + e.message);
        return sendJson(res, 502, { error: e.message });
      }
    }
    if (pathname === '/api/offline/status' && req.method === 'GET') {
      const t = offline.taskStatus(u.searchParams.get('hash') || '');
      if (!t) return sendJson(res, 404, { error: '未找到该离线任务（服务重启后状态不保留，看日志）' });
      return sendJson(res, 200, { task: t });
    }

    if (pathname === '/api/subscribe' && req.method === 'POST') {
      const body = await readBody(req);
      const titleId = String(body.titleId || '');
      if (!db.getTitle(titleId)) return sendJson(res, 404, { error: '条目不在本地库，请先打开详情页' });
      let resourceId = body.resourceId ? Number(body.resourceId) : null;
      if (resourceId) {
        const r = db.getResource(resourceId);
        if (!r || r.titleId !== titleId) return sendJson(res, 404, { error: '该 115 资源不存在或不属于这部片' });
        if (r.dead) { db.clearResourceDead(r.id); logger.info('transfer', '手动转存坏链资源，清除坏链标记重试（原原因：' + (r.deadReason || '未知') + '）'); }
      }
      let resourceIds = Array.isArray(body.resourceIds)
        ? [...new Set(body.resourceIds.map(Number).filter(Boolean))].slice(0, 200) : null;
      if (resourceIds && resourceIds.length) {
        resourceIds = resourceIds.filter(id => {
          const r = db.getResource(id);
          if (r && r.titleId === titleId && r.dead) db.clearResourceDead(r.id); // 手动指定即重试
          return r && r.titleId === titleId;
        });
        if (!resourceIds.length) return sendJson(res, 404, { error: '所选 115 资源不存在或不属于这部片' });
        if (resourceIds.length === 1) { resourceId = resourceIds[0]; resourceIds = null; }
      } else resourceIds = null;
      const sub = pipeline.subscribe(titleId, originOf(req, body), resourceId, resourceIds);
      return sendJson(res, 200, { ok: true, subscription: sub });
    }
    if (pathname === '/api/subscriptions') {
      const list = db.listSubscriptions().map(s => ({ ...s, strm: db.listStrmFiles(s.titleId).map(f => strmLib.publicStrmFile(f)) }));
      return sendJson(res, 200, { list });
    }
    if (pathname === '/api/strm-subtitle' && req.method === 'GET') {
      const id = Number(u.searchParams.get('id'));
      const file = Number.isInteger(id) && id > 0 ? db.getStrmFile(id) : null;
      const wantName = u.searchParams.get('name') || '';
      const subs = file ? strmLib.findSubtitleFiles(file.relPath) : [];
      const sub = wantName ? subs.find(x => x.name === wantName) : subs[0];
      if (!sub) return sendJson(res, 404, { error: '该 STRM 没有同目录字幕' });
      const types = { srt: 'application/x-subrip; charset=utf-8', ass: 'text/x-ssa; charset=utf-8', vtt: 'text/vtt; charset=utf-8' };
      return pipeFile(res, sub.abs, { 'Content-Type': types[sub.ext] || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    }
    const retryMatch = /^\/api\/subscriptions\/(\d+)\/retry$/.exec(pathname);
    if (retryMatch && req.method === 'POST') {
      const sub = db.listSubscriptions().find(s => s.id === Number(retryMatch[1]));
      if (!sub) return sendJson(res, 404, { error: '订阅不存在' });
      const body = await readBody(req).catch(() => ({}));
      setImmediate(() => pipeline.processSubscription(sub.titleId, originOf(req, body)).catch(e => logger.error('subscription', '手动重试流水线失败（' + sub.titleId + '）：' + e.message, e)));
      return sendJson(res, 200, { ok: true });
    }
    const delMatch = /^\/api\/subscriptions\/(\d+)$/.exec(pathname);
    if (delMatch && req.method === 'DELETE') {
      const body = await readBody(req).catch(() => ({}));
      const deleteFiles = body.deleteFiles === true || u.searchParams.get('deleteFiles') === '1';
      const result = await pipeline.cancelSubscription(Number(delMatch[1]), { deleteFiles });
      return sendJson(res, 200, result);
    }

    const reviewMatch = /^\/api\/subscriptions\/(\d+)\/review\/(approve|skip)$/.exec(pathname);
    if (reviewMatch && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const sub = reviewMatch[2] === 'approve'
        ? await pipeline.approveReview(Number(reviewMatch[1]), originOf(req, body))
        : pipeline.skipReview(Number(reviewMatch[1]));
      return sendJson(res, 200, { ok: true, subscription: sub });
    }
    const extrasMatch = /^\/api\/subscriptions\/(\d+)\/extras\/retry$/.exec(pathname);
    if (extrasMatch && req.method === 'POST') {
      const extras = await metadata.retryExtrasForSubscription(Number(extrasMatch[1]));
      return sendJson(res, 200, { ok: true, extras });
    }
    if (pathname === '/api/logs' && req.method === 'GET') {
      return sendJson(res, 200, {
        ...logger.query({
          level: u.searchParams.get('level') || 'all',
          module: u.searchParams.get('module') || 'all',
          keyword: u.searchParams.get('q') || '',
          limit: Number(u.searchParams.get('limit')) || 200,
          beforeId: Number(u.searchParams.get('beforeId')) || 0,
          sinceId: Number(u.searchParams.get('sinceId')) || 0
        }),
        modules: logger.MODULES, levels: logger.LEVEL_LABELS
      });
    }
    if (pathname === '/api/logs/clear' && req.method === 'POST') {
      logger.clear();
      logger.info('system', '日志已清空');
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/logs/export' && req.method === 'GET') {
      const text = logger.exportText({
        level: u.searchParams.get('level') || 'all',
        module: u.searchParams.get('module') || 'all',
        keyword: u.searchParams.get('q') || ''
      });
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="pan115-logs.txt"',
        'Cache-Control': 'no-store'
      });
      return res.end(text);
    }
    if (pathname === '/api/organize/preview') {
      return sendJson(res, 200, await pipeline.previewPending());
    }
    if (pathname === '/api/organize/run' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      return sendJson(res, 200, await pipeline.organizePending(originOf(req, body)));
    }
    if (pathname === '/api/organize/manual/browse' && req.method === 'GET') {
      try { return sendJson(res, 200, await manualOrganize.browseDir(u.searchParams.get('cid') || '0')); }
      catch (e) { return sendJson(res, 502, { error: e.message }); }
    }
    if (pathname === '/api/organize/manual/scan' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      try { return sendJson(res, 200, await manualOrganize.scanManual(body.cid)); }
      catch (e) { return sendJson(res, 502, { error: e.message }); }
    }
    if (pathname === '/api/organize/manual/run' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        return sendJson(res, 200, await manualOrganize.runManual({
          sourceCid: body.sourceCid, items: body.items, origin: originOf(req, body)
        }));
      } catch (e) { return sendJson(res, 400, { error: e.message }); }
    }
    if (pathname === '/api/organize/records') {
      return sendJson(res, 200, { list: db.listOrganizeRecords(50) });
    }
    if (pathname === '/api/pan115/qr/apps') {
      return sendJson(res, 200, { apps: pan.qrApps(), defaultApp: pan.DEFAULT_QR_APP });
    }
    if (pathname === '/api/pan115/qr/token' && req.method === 'POST') {
      const body = await readBody(req);
      const app = pan.QR_APPS[body.app] ? body.app : pan.DEFAULT_QR_APP;
      const token = await pan.qrcodeToken();
      return sendJson(res, 200, { ...token, app, appLabel: pan.appLabel(app) });
    }
    if (pathname === '/api/pan115/qr/status' && req.method === 'POST') {
      const body = await readBody(req);
      const uid = String(body.uid || '');
      // uid 幂等：同一二维码重复轮询/并发请求只登录一次，后续直接回同一结果
      if (uid && qrLoginDone.has(uid)) return sendJson(res, 200, await qrLoginDone.get(uid));
      const st = await pan.qrcodeStatus({ uid: body.uid, time: body.time, sign: body.sign });
      if (st.status !== 2) return sendJson(res, 200, st);
      if (uid && qrLoginDone.has(uid)) return sendJson(res, 200, await qrLoginDone.get(uid)); // 并发轮询竞态再查一次
      const job = (async () => {
        const login = await pan.qrcodeLogin(body.uid, body.app);
        const acct = config.addPan115Account({
          app: login.app, label: pan.appLabel(login.app), cookie: login.cookie,
          userName: login.userName
        });
        return { ...st, account: { id: acct.id, app: acct.app, label: acct.label, userName: acct.userName }, settings: config.masked() };
      })();
      if (uid) {
        if (qrLoginDone.size > 100) qrLoginDone.clear();
        qrLoginDone.set(uid, job);
        job.then(() => setTimeout(() => qrLoginDone.delete(uid), 10 * 60 * 1000).unref(),
          () => qrLoginDone.delete(uid));
      }
      return sendJson(res, 200, await job);
    }
    if (pathname === '/api/pan115/accounts' && req.method === 'GET') {
      return sendJson(res, 200, { accounts: config.masked().pan115Accounts });
    }
    const acctCheckMatch = /^\/api\/pan115\/accounts\/([A-Za-z0-9]+)\/check$/.exec(pathname);
    if (acctCheckMatch && req.method === 'POST') {
      const result = await pan.checkAccount(acctCheckMatch[1]);
      return sendJson(res, 200, { ...result, accounts: config.masked().pan115Accounts });
    }
    const acctMatch = /^\/api\/pan115\/accounts\/([A-Za-z0-9]+)$/.exec(pathname);
    if (acctMatch && req.method === 'POST') {
      const body = await readBody(req);
      const ok = config.updatePan115Account(acctMatch[1], body);
      if (!ok) return sendJson(res, 404, { error: '账号不存在' });
      return sendJson(res, 200, { ok: true, accounts: config.masked().pan115Accounts });
    }
    if (acctMatch && req.method === 'DELETE') {
      config.deletePan115Account(acctMatch[1]);
      return sendJson(res, 200, { ok: true, accounts: config.masked().pan115Accounts });
    }
    if (pathname === '/api/settings' && req.method === 'GET') {
      return sendJson(res, 200, { settings: config.masked(), appVersion: APP_VERSION });
    }
    if (pathname === '/api/settings/category-preview' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        return sendJson(res, 200, { ok: true, ...categoryLib.previewCategoryYaml(String(body.categoryYaml || '')) });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }
    if (pathname === '/api/settings/reset' && req.method === 'POST') {
      config.resetDefaults();
      return sendJson(res, 200, { ok: true, settings: config.masked() });
    }
    if (pathname === '/api/settings/playkey/reveal' && req.method === 'POST') {
      if (!config.get().playKey) config.save({ playKey: crypto.randomBytes(12).toString('base64url') });
      return sendJson(res, 200, { playKey: config.get().playKey });
    }
    if (pathname === '/api/settings/playkey/rotate' && req.method === 'POST') {
      config.save({ playKey: crypto.randomBytes(12).toString('base64url') });
      return sendJson(res, 200, { ok: true, playKey: config.get().playKey, settings: config.masked() });
    }
    if (pathname === '/api/settings/strm/rewrite' && req.method === 'POST') {
      const body = await readBody(req);
      const result = strmLib.rewriteAllStrm(originOf(req, body));
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (pathname === '/api/settings/proxy-test' && req.method === 'POST') {
      const body = await readBody(req);
      const cur = config.get();
      let proxy = typeof body.proxy === 'string' ? body.proxy.trim() : '';
      if (proxy.includes('••••')) proxy = (cur.network || {}).proxy || '';
      const enabled = body.proxyEnabled !== false;
      if (enabled && proxy && !parseProxy(proxy)) {
        return sendJson(res, 400, { error: '代理地址格式不对，应如 http://127.0.0.1:7890 或 socks5://127.0.0.1:10808' });
      }
      const useProxy = enabled ? (proxy || 'env') : false; // 留空回退环境变量；关闭则直连
      const channel = 'telegram'; // TG 频道搜索已改为插件，代理测试仍探 t.me 域名通不通
      const tmdbBase = (cur.tmdbApiBase || 'https://api.tmdb.org/3').replace(/\/$/, '');
      const tmdbUrl = tmdbBase + '/configuration' + (cur.tmdbApiKey && !cur.tmdbReadToken && cur.tmdbAuthMode !== 'v4'
        ? '?api_key=' + encodeURIComponent(cur.tmdbApiKey) : '');
      const tmdbHeaders = (cur.tmdbReadToken || (cur.tmdbApiKey && cur.tmdbAuthMode === 'v4'))
        ? { Authorization: 'Bearer ' + (cur.tmdbReadToken || cur.tmdbApiKey) } : {};
      const probe = async (label, url, headers, timeoutMs = 12000) => {
        const t0 = Date.now();
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), timeoutMs);
        try {
          const r = await proxyFetch(url, { headers, signal: ctl.signal, proxy: useProxy, maxBytes: 2 * 1024 * 1024 });
          await r.text().catch(() => '');
          const ms = Date.now() - t0;
          if (r.ok) return { ok: true, ms, message: label + ' 连通（' + ms + 'ms）' };
          return { ok: true, ms, message: label + ' 可达但返回 HTTP ' + r.status + '（' + ms + 'ms，网络通，可能是 Key 未配置）' };
        } catch (e) {
          return { ok: false, ms: Date.now() - t0, message: label + ' 不通：' + (e.name === 'AbortError' ? '连接超时' : e.message) };
        } finally { clearTimeout(timer); }
      };
      const [tmdbR, tmeR, tgOrgR] = await Promise.all([
        probe('TMDB', tmdbUrl, tmdbHeaders),
        probe('TG t.me', 'https://t.me/s/' + encodeURIComponent(channel), { 'User-Agent': 'Mozilla/5.0' }, 20000),
        probe('TG telegram.org', 'https://telegram.org/', { 'User-Agent': 'Mozilla/5.0' }, 20000)
      ]);
      const tgDomains = [
        { domain: 't.me', ...tmeR },
        { domain: 'telegram.org', ...tgOrgR }
      ];
      const tgOk = tmeR.ok;
      const testedProxy = enabled ? resolveProxy(proxy) : null;
      const socksTip = testedProxy && !testedProxy.isSocks
        ? '；也可试把代理地址改成 socks5://' + testedProxy.host + ':' + testedProxy.port + ' 再测（v2rayN 等混合端口常见）' : '';
      const hint = tgOk ? '' : 'TG 不通：代理规则可能让 t.me 直连或被拦截，请在代理软件把 t.me、telegram.org 设为走代理（规则模式下添加域名规则，或切全局模式再测）' + socksTip;
      const tgR = { ok: tgOk, ms: tmeR.ms, domains: tgDomains, hint,
        message: tgDomains.map(d => d.message).join('；') + (hint ? '。' + hint : '') };
      const via = testedProxy ? '经代理 ' + testedProxy.display : '直连（未用代理）';
      logger.info('system', '代理测试（' + via + '）：' + tmdbR.message + '；' + tgR.message);
      return sendJson(res, 200, { ok: tmdbR.ok && tgR.ok, via, tmdb: tmdbR, tg: tgR, hint });
    }
    if (pathname === '/api/settings/proxy-self-test' && req.method === 'POST') {
      // 单独测代理本身：TCP 端口 + 协议握手，分步诊断（不测 TMDB/TG 业务）
      const body = await readBody(req);
      const cur = config.get();
      let proxy = typeof body.proxy === 'string' ? body.proxy.trim() : '';
      if (proxy.includes('••••')) proxy = (cur.network || {}).proxy || '';
      if (!proxy) proxy = 'env';
      const parsed = resolveProxy(proxy);
      if (!parsed) {
        return sendJson(res, 400, { error: '请先填写代理地址，如 http://127.0.0.1:7890 或 socks5://127.0.0.1:10808' });
      }
      const r = await testProxy(parsed);
      logger.info('system', '单独测代理 ' + r.proxy + '：' + r.verdict
        + '（' + r.steps.map(st => st.message).join('；') + '）');
      return sendJson(res, 200, r);
    }
    if (pathname === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      const err = config.validatePatch(body);
      if (err) return sendJson(res, 400, { error: err });
      const cur = config.get();
      const patch = {};
      // 字符串类（凭据类留空=不修改）
      for (const k of ['siteName', 'tmdbAuthMode', 'tmdbApiBase', 'tmdbLanguage', 'tmdbRegion', 'tmdbImageBase',
        'searchQualityPreference', 'rootDirName']) {
        if (typeof body[k] === 'string' && body[k].trim()) patch[k] = body[k].trim();
      }
      for (const k of ['pansouApiUrl', 'publicBaseUrl', 'updateSource']) {
        if (typeof body[k] === 'string') patch[k] = body[k].trim();
      }
      for (const k of ['tmdbApiKey', 'tmdbReadToken', 'pan115Cookie']) {
        if (typeof body[k] === 'string' && body[k].trim()) patch[k] = body[k].trim();
        if (body[k] === null) patch[k] = ''; // 显式清除
      }
      // 布尔与数字
      for (const k of ['adultFilter', 'pansouEnabled']) {
        if (typeof body[k] === 'boolean') patch[k] = body[k];
      }
      for (const k of ['tmdbTimeoutSec', 'searchTimeoutSec', 'searchMinSizeMB', 'searchPerSourceLimit',
        'transferConcurrency']) {
        if (body[k] !== undefined && body[k] !== '') patch[k] = Number(body[k]);
      }
      if (body.catalog && typeof body.catalog === 'object') {
        patch.catalog = { ...cur.catalog };
        if (typeof body.catalog.enabled === 'boolean') patch.catalog.enabled = body.catalog.enabled;
        if (body.catalog.hour !== undefined && body.catalog.hour !== '') patch.catalog.hour = Number(body.catalog.hour);
        if (body.catalog.pages !== undefined && body.catalog.pages !== '') patch.catalog.pages = Number(body.catalog.pages);
      }
      if (body.homeSections && typeof body.homeSections === 'object') {
        patch.homeSections = { ...cur.homeSections };
        for (const k of ['trending', 'movie', 'tv']) {
          if (typeof body.homeSections[k] === 'boolean') patch.homeSections[k] = body.homeSections[k];
        }
      }
      if (Array.isArray(body.searchExcludeKeywords)) {
        patch.searchExcludeKeywords = body.searchExcludeKeywords.map(x => String(x).trim()).filter(Boolean).slice(0, 50);
      }
      if (body.dirs && typeof body.dirs === 'object') {
        patch.dirs = { ...cur.dirs };
        for (const k of ['pending', 'library', 'redundant', 'existing']) {
          if (typeof body.dirs[k] === 'string' && body.dirs[k].trim()) patch.dirs[k] = body.dirs[k].trim();
        }
      }
      if (body.dirCids && typeof body.dirCids === 'object') {
        patch.dirCids = { ...cur.dirCids };
        for (const k of ['root', 'pending', 'library', 'redundant', 'existing']) {
          if (body.dirCids[k] !== undefined) patch.dirCids[k] = String(body.dirCids[k] || '').trim();
        }
      }
      if (body.organize && typeof body.organize === 'object') {
        patch.organize = { ...cur.organize, ...body.organize };
        delete patch.organize.recommendedCategoryYaml;
      }
      if (body.wash && typeof body.wash === 'object') {
        patch.wash = config.normalizeWash({ ...cur.wash, ...body.wash });
      }
      if (body.strm && typeof body.strm === 'object') {
        patch.strm = { ...cur.strm, ...body.strm };
      }
      if (body.subtitle && typeof body.subtitle === 'object') {
        const sb = { ...cur.subtitle, ...body.subtitle };
        sb.assrt = { ...cur.subtitle.assrt, ...(body.subtitle.assrt || {}) };
        sb.opensubtitles = { ...cur.subtitle.opensubtitles, ...(body.subtitle.opensubtitles || {}) };
        for (const k of ['subhd', 'zimuku', 'subdl', 'subf2m', 'subtitlecat']) {
          sb[k] = { ...cur.subtitle[k], ...(body.subtitle[k] || {}) };
        }
        // 凭据留空或脱敏值 = 不修改；显式 null = 清除
        const keepSecret = (incoming, old) => incoming === null ? ''
          : (typeof incoming === 'string' && incoming.trim() && !incoming.includes('••••')) ? incoming.trim() : old;
        sb.assrt.token = keepSecret((body.subtitle.assrt || {}).token, cur.subtitle.assrt.token);
        sb.opensubtitles.apiKey = keepSecret((body.subtitle.opensubtitles || {}).apiKey, cur.subtitle.opensubtitles.apiKey);
        sb.opensubtitles.password = keepSecret((body.subtitle.opensubtitles || {}).password, cur.subtitle.opensubtitles.password);
        if (typeof sb.opensubtitles.username === 'string') sb.opensubtitles.username = sb.opensubtitles.username.trim();
        sb.subdl.apiKey = keepSecret((body.subtitle.subdl || {}).apiKey, cur.subtitle.subdl.apiKey);
        sb.subhd.password = keepSecret((body.subtitle.subhd || {}).password, cur.subtitle.subhd.password);
        sb.subhd.cookie = keepSecret((body.subtitle.subhd || {}).cookie, cur.subtitle.subhd.cookie);
        sb.zimuku.cookie = keepSecret((body.subtitle.zimuku || {}).cookie, cur.subtitle.zimuku.cookie);
        for (const k of ['subhd', 'zimuku']) {
          if (typeof sb[k].baseUrl === 'string') sb[k].baseUrl = sb[k].baseUrl.trim().replace(/\/+$/, '');
        }
        if (typeof sb.subhd.email === 'string') sb.subhd.email = sb.subhd.email.trim();
        if (typeof sb.subhd.userAgent === 'string') sb.subhd.userAgent = sb.subhd.userAgent.trim();
        if (sb.rateLimitPerMinute !== undefined) sb.rateLimitPerMinute = Number(sb.rateLimitPerMinute);
        patch.subtitle = sb;
      }
      if (body.log && typeof body.log === 'object') {
        patch.log = { ...cur.log, ...body.log };
        if (patch.log.retentionDays !== undefined) patch.log.retentionDays = Number(patch.log.retentionDays);
      }
      if (body.network && typeof body.network === 'object') {
        const n = { ...cur.network, ...body.network };
        // 脱敏回显值（带 ••••）视为未修改
        if (typeof n.proxy === 'string' && n.proxy.includes('••••')) n.proxy = cur.network.proxy;
        if (typeof body.network.tgBotToken === 'string' && !body.network.tgBotToken.trim()) n.tgBotToken = cur.network.tgBotToken;
        if (typeof body.network.tgChatId === 'string' && (!body.network.tgChatId.trim() || body.network.tgChatId.includes('••••'))) n.tgChatId = cur.network.tgChatId;
        n.notifyEvents = { ...cur.network.notifyEvents, ...(body.network.notifyEvents || {}) };
        patch.network = n;
      }
      if (typeof body.adminPassword === 'string' && body.adminPassword) {
        if (body.adminPassword.length < 8) return sendJson(res, 400, { error: '管理员密码至少 8 位' });
        if (body.currentPassword !== cur.adminPassword) {
          return sendJson(res, 400, { error: '当前密码不正确，未修改' });
        }
        patch.adminPassword = body.adminPassword;
      }
      config.save(patch);
      applyProxyEnv();
      logger.info('system', '设置已保存：' + Object.keys(patch).join('、'));
      return sendJson(res, 200, { ok: true, settings: config.masked() });
    }

    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: '接口不存在' });
    if (serveStatic(req, res, pathname)) return;
    // SPA 路由回退
    if (serveStatic(req, res, '/')) return;
    res.writeHead(404); res.end('not found');
  } catch (e) {
    logger.error('system', '接口异常 ' + req.method + ' ' + pathname + '：' + e.message, e);
    if (!res.headersSent) sendJson(res, e.status >= 400 && e.status < 500 ? e.status : 500, { error: e.message || '服务器错误' });
    else res.end();
  }
});

/* 代理：TMDB/TG/盘搜/字幕经 proxy-fetch.js 现读配置即时生效；
   环境变量仅作其余 fetch 的兜底，未配置代理时不动（保留云端注入的出网代理） */
function applyProxyEnv() {
  const n = config.get().network || {};
  if (n.proxy && n.proxyEnabled !== false && /^https?:\/\//i.test(n.proxy)) {
    process.env.http_proxy = n.proxy; process.env.https_proxy = n.proxy;
    process.env.HTTP_PROXY = n.proxy; process.env.HTTPS_PROXY = n.proxy;
  } else if (n.proxy && n.proxyEnabled === false) {
    delete process.env.http_proxy; delete process.env.https_proxy;
    delete process.env.HTTP_PROXY; delete process.env.HTTPS_PROXY;
  }
}
applyProxyEnv();
const port = Number(process.env.PORT || config.get().port || 3200);
process.on('uncaughtException', e => {
  logger.error('system', '未捕获异常：' + e.message, e);
  console.error(e);
});
process.on('unhandledRejection', e => {
  logger.error('system', '未处理 Promise 拒绝：' + (e && e.message || e), e instanceof Error ? e : undefined);
});
if (require.main === module) {
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      try { logger.info('system', '收到 ' + sig + '，正在退出'); logger.flush(true); } catch { /* 忽略 */ }
      try { server.close(() => process.exit(0)); } catch { process.exit(0); }
      setTimeout(() => process.exit(0), 3000).unref();
    });
  }
  // 自动重启时旧进程可能还没释放端口：EADDRINUSE 时重试等待（最多约 10 秒）
  let listenAttempts = 0;
  const startListening = () => {
    const onError = e => {
      if (e && e.code === 'EADDRINUSE' && listenAttempts < 20) {
        listenAttempts++;
        logger.warn('system', '端口 ' + port + ' 仍被占用（旧进程退出中），0.5 秒后重试（' + listenAttempts + '/20）');
        setTimeout(startListening, 500);
      } else {
        logger.error('system', '监听端口 ' + port + ' 失败：' + (e && e.message), e);
        console.error(e);
        process.exit(1);
      }
    };
    server.once('error', onError);
    server.listen(port, process.env.HOST || '127.0.0.1', () => {
      server.removeListener('error', onError);
    console.log('115影库 listening on http://127.0.0.1:' + port);
    logger.info('system', '115影库 v' + APP_VERSION + ' 已启动，监听 http://127.0.0.1:' + port
      + '（日志级别 ' + config.get().log.level + '，保留 ' + config.get().log.retentionDays + ' 天）');
    try {
      const resumed = pipeline.resumeOnStartup(config.get().publicBaseUrl || ('http://127.0.0.1:' + port));
      if (resumed) logger.info('system', '重启恢复：' + resumed + ' 个订阅自动续跑');
    } catch (e) { logger.error('system', '重启恢复失败：' + e.message, e); }
    plugins.init().catch(e => logger.error('plugin', '插件初始化失败：' + e.message, e));
    try { collector.startScheduler(); } catch (e) { logger.error('catalog', '采集调度启动失败：' + e.message, e); }
    });
  };
  startListening();
}
module.exports = server;
