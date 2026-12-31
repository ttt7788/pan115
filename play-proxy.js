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
function mimeFor(fileName) {
  const ext = String(fileName || '').split('.').pop().toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

/** 向 115 直链发起请求：固定 UA（与取直链时一致）、透传 Range、跟随 CDN 跳转 */
async function fetchUpstream(url, { range, method, userAgent, fetchImpl, signal } = {}) {
  const headers = { 'User-Agent': userAgent || '', Accept: '*/*' };
  if (range) headers.Range = range;
  const doFetch = fetchImpl || fetch;
  return doFetch(url, { method: method || 'GET', headers, redirect: 'follow', signal });
}

/**
 * 把上游响应流式转发给客户端：透传 206/Content-Range/Content-Length，
 * Content-Type 优先上游、否则按扩展名；客户端断开时中止上游。
 * 返回上游状态码；上游错误状态（>=400，416 除外）抛错并带 status。
 */
async function streamToClient(req, res, upstream, { fileName, abortController } = {}) {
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
  if (!upstream.body || req.method === 'HEAD') { res.end(); return status; }

  const source = Readable.fromWeb(upstream.body);
  let clientGone = false;
  const onClose = () => {
    clientGone = true;
    try { source.destroy(); } catch { /* ignore */ }
    if (abortController) { try { abortController.abort(); } catch { /* ignore */ } }
  };
  res.once('close', onClose);
  try {
    await new Promise((resolve, reject) => {
      source.on('error', err => (clientGone ? resolve() : reject(err)));
      res.on('finish', resolve);
      res.on('close', resolve);
      source.pipe(res);
    });
  } finally {
    res.removeListener('close', onClose);
  }
  return status;
}

module.exports = { mimeFor, fetchUpstream, streamToClient };
