'use strict';
/**
 * 播放反代：服务端用固定 UA 向 115 CDN 取流并转发给播放器。
 * 302 直链在飞牛影视等浏览器播放器里常因 UA 绑定/跨域/容器识别失败
 * （DEMUXER_ERROR_COULD_NOT_OPEN），反代后播放器只面对本服务地址，
 * Range 透传保证拖动与分段加载，直链不暴露给播放器。
 */
const { Readable } = require('stream');

const MIME = {
  mkv: 'video/x-matroska', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime',
  avi: 'video/x-msvideo', ts: 'video/mp2t', m2ts: 'video/mp2t', webm: 'video/webm',
  flv: 'video/x-flv', wmv: 'video/x-ms-wmv', mpg: 'video/mpeg', mpeg: 'video/mpeg',
  rmvb: 'application/vnd.rn-realmedia-vbr', iso: 'application/octet-stream'
};
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 30000; // 等上游响应头超时（正文流式转发不受总时长限制）
const DEFAULT_IDLE_MS = 60000; // 正文转发无数据超时，防连接挂死
function mimeFor(fileName) {
  const ext = String(fileName || '').split('.').pop().toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

/** 向 115 直链发起请求：固定 UA（与取直链时一致，缺省用浏览器 UA）、透传 Range、跟随 CDN 跳转。
 *  默认超时只约束拿到响应头之前；调用方 signal 中止会继续传导到正文阶段。 */
async function fetchUpstream(url, { range, method, userAgent, fetchImpl, signal, timeoutMs } = {}) {
  const headers = { 'User-Agent': userAgent || DEFAULT_UA, Accept: '*/*' };
  if (range) headers.Range = range;
  const doFetch = fetchImpl || fetch;
  const ctl = new AbortController();
  const onAbort = () => { try { ctl.abort(signal.reason); } catch { ctl.abort(); } };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error('115 上游响应超时（' + Math.round(limit / 1000) + ' 秒）');
      e.name = 'TimeoutError';
      try { ctl.abort(e); } catch { /* ignore */ }
      reject(e);
    }, limit);
  });
  try {
    const pending = Promise.resolve(doFetch(url, {
      method: method || 'GET', headers, redirect: 'follow', signal: ctl.signal
    }));
    // 超时先到时，上游迟到的响应要取消正文，避免连接泄漏
    pending.then(r => { if (ctl.signal.aborted && r && r.body) r.body.cancel().catch(() => {}); }, () => {});
    return await Promise.race([pending, timeout]);
  } finally { clearTimeout(timer); }
}

/**
 * 把上游响应流式转发给客户端：透传 206/Content-Range/Content-Length，
 * Content-Type 优先上游、否则按扩展名；客户端断开时中止上游。
 * 返回上游状态码；上游错误状态（>=400，416 除外）抛错并带 status（此时未发头）。
 * 已发头后上游出错/长时间无数据：直接销毁 res 断开连接，不抛错、不挂连接。
 */
async function streamToClient(req, res, upstream, { fileName, abortController, idleMs } = {}) {
  const status = upstream.status;
  if (status >= 400 && status !== 416) {
    try { if (upstream.body) await upstream.body.cancel(); } catch { /* ignore */ }
    const e = new Error('115 上游返回 HTTP ' + status);
    e.status = status;
    throw e;
  }
  const h = upstream.headers;
  const get = n => (h && typeof h.get === 'function' ? h.get(n) : null);
  const headers = {
    'Content-Type': get('content-type') || mimeFor(fileName),
    'Accept-Ranges': get('accept-ranges') || 'bytes',
    'Cache-Control': 'no-store'
  };
  for (const n of ['content-range', 'content-length', 'etag', 'last-modified']) {
    const v = get(n);
    if (v) headers[n.replace(/(^|-)([a-z])/g, (m, p, c) => p + c.toUpperCase())] = v;
  }
  res.writeHead(status, headers);
  if (!upstream.body || req.method === 'HEAD') {
    if (upstream.body) { try { await upstream.body.cancel(); } catch { /* ignore */ } }
    res.end();
    return status;
  }

  const source = Readable.fromWeb(upstream.body);
  const idleLimit = Number(idleMs) > 0 ? Number(idleMs) : DEFAULT_IDLE_MS;
  let idleTimer = null;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      const e = new Error('115 上游长时间无数据，已断开');
      try { source.destroy(e); } catch { /* ignore */ }
      if (abortController) { try { abortController.abort(); } catch { /* ignore */ } }
    }, idleLimit);
    if (idleTimer.unref) idleTimer.unref();
  };
  let clientGone = false;
  const onClose = () => {
    clientGone = true;
    try { source.destroy(); } catch { /* ignore */ }
    if (abortController) { try { abortController.abort(); } catch { /* ignore */ } }
  };
  res.once('close', onClose);
  try {
    await new Promise(resolve => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      source.on('data', armIdle);
      source.on('error', err => {
        // 头已发出，无法再回错误状态：销毁连接让播放器明确失败/重试
        if (!clientGone) { try { res.destroy(err); } catch { /* ignore */ } }
        done();
      });
      res.on('error', () => { try { source.destroy(); } catch { /* ignore */ } done(); });
      res.on('finish', done);
      res.on('close', done);
      armIdle();
      source.pipe(res);
    });
  } finally {
    clearTimeout(idleTimer);
    res.removeListener('close', onClose);
  }
  return status;
}

module.exports = { mimeFor, fetchUpstream, streamToClient, DEFAULT_UA, DEFAULT_TIMEOUT_MS };
