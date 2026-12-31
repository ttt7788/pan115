'use strict';
/**
 * 零依赖代理 fetch：设置里配置 network.proxy（http://host:port，可含账号密码）时，
 * https 目标走 HTTP CONNECT 隧道 + TLS，http 目标走代理绝对地址请求；
 * 未配置代理时用全局 fetch（云端靠环境变量代理，行为不变）。
 * 每次请求现读配置，设置里改代理保存后即时生效、无需重启。
 * 返回最小 Response 接口：ok/status/statusText/url/headers.get()/getSetCookie()/
 * body.getReader()/text()/json()/arrayBuffer()。
 */
const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { Readable, Transform } = require('stream');
const config = require('./config');

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 10000;

/** 解析代理地址 → {protocol,host,port,username,password,auth,display}；无效返回 null。display 已脱敏 */
function parseProxy(str) {
  const s = String(str || '').trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname;
  if (!host) return null;
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  let username = '', password = '';
  try { username = decodeURIComponent(u.username || ''); } catch { username = u.username || ''; }
  try { password = decodeURIComponent(u.password || ''); } catch { password = u.password || ''; }
  const auth = username ? Buffer.from(username + ':' + password).toString('base64') : '';
  const display = u.protocol + '//' + (username ? username + ':••••@' : '') + host + ':' + port;
  return { protocol: u.protocol, host, port, username, password, auth, display };
}

function currentProxy() {
  const n = config.get().network || {};
  if (n.proxyEnabled === false) return null;
  return parseProxy(n.proxy);
}

/** CONNECT 请求报文（导出供自检） */
function buildConnectRequest(targetHost, targetPort, proxy) {
  const authority = targetHost + ':' + targetPort;
  let req = 'CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\nProxy-Connection: keep-alive\r\n';
  if (proxy && proxy.auth) req += 'Proxy-Authorization: Basic ' + proxy.auth + '\r\n';
  return req + '\r\n';
}

function abortError() {
  const e = new Error('请求已取消（超时）');
  e.name = 'AbortError';
  return e;
}

const CODE_TEXT = {
  ECONNREFUSED: '连接被拒绝',
  ENOTFOUND: '域名解析失败',
  EAI_AGAIN: '域名解析失败',
  ETIMEDOUT: '连接超时',
  ECONNRESET: '连接被重置',
  EPIPE: '连接已断开',
  EHOSTUNREACH: '主机不可达',
  ENETUNREACH: '网络不可达',
  CERT_HAS_EXPIRED: '证书已过期',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '证书校验失败',
  DEPTH_ZERO_SELF_SIGNED_CERT: '证书校验失败（自签名）'
};

/** 把网络错误翻译成可读中文（不含代理密码），proxy 为 parseProxy 结果或 null */
function describeError(e, proxy) {
  if (!e) return '未知网络错误';
  if (e.name === 'AbortError') return '连接超时';
  if (e.code === 'PROXY_CONNECT' || e.code === 'PROXY_AUTH' || e.code === 'PROXY_BAD_RESPONSE') return e.message;
  const cause = e.cause || e;
  const code = cause.code || e.code || '';
  const text = CODE_TEXT[code];
  if (proxy) {
    return '经代理 ' + proxy.display + ' 连接失败' + (text ? '（' + text + '）' : '')
      + '，请检查设置→网络通知的代理地址与代理软件（如 Clash）是否运行';
  }
  if (text) return '连接失败（' + text + '），本地网络可能连不上该站点，可在设置→网络通知填写代理地址（如 http://127.0.0.1:7890）';
  const msg = String(e.message || e);
  if (/fetch failed/i.test(msg)) {
    return '连接失败，本地网络可能连不上该站点，可在设置→网络通知填写代理地址（如 http://127.0.0.1:7890）';
  }
  return msg;
}

function normalizeHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    headers.forEach((v, k) => { out[k] = v; });
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[k] = v;
  } else {
    for (const [k, v] of Object.entries(headers)) if (v != null) out[k] = String(v);
  }
  return out;
}

function bodyToBuffer(body) {
  if (body == null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  return Buffer.from(String(body));
}

/** 连到代理并完成 CONNECT，返回已打通的 socket */
function connectTunnel(proxy, targetHost, targetPort, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    let settled = false;
    const fail = e => { if (!settled) { settled = true; cleanup(); try { socket.destroy(); } catch {} reject(e); } };
    const done = sock => { if (!settled) { settled = true; cleanup(); resolve(sock); } };
    const onAbort = () => fail(abortError());
    const cleanup = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
    const timer = setTimeout(() => {
      const e = new Error('代理连接失败：连接代理 ' + proxy.display + ' 超时，请检查设置→网络通知的代理地址与代理软件（如 Clash）是否运行');
      e.code = 'PROXY_CONNECT'; fail(e);
    }, CONNECT_TIMEOUT_MS);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    let socket = net.connect(proxy.port, proxy.host);
    socket.once('error', err => {
      const e = new Error('代理连接失败：无法连接代理 ' + proxy.display
        + '（' + (CODE_TEXT[err.code] || err.message) + '），请检查设置→网络通知的代理地址与代理软件（如 Clash）是否运行');
      e.code = 'PROXY_CONNECT'; e.cause = err; fail(e);
    });
    socket.once('connect', () => {
      const startConnect = sock => {
        let buf = Buffer.alloc(0);
        const onData = chunk => {
          buf = Buffer.concat([buf, chunk]);
          const idx = buf.indexOf('\r\n\r\n');
          if (idx === -1) {
            if (buf.length > 65536) {
              const e = new Error('代理连接失败：代理响应异常，请检查代理地址');
              e.code = 'PROXY_BAD_RESPONSE'; fail(e);
            }
            return;
          }
          sock.removeListener('data', onData);
          const head = buf.slice(0, idx).toString('latin1');
          const status = Number((head.match(/^HTTP\/\d\.\d\s+(\d+)/) || [])[1] || 0);
          const rest = buf.slice(idx + 4);
          if (status === 200) {
            if (rest.length) sock.unshift(rest);
            done(sock);
          } else if (status === 407) {
            const e = new Error('代理连接失败：代理需要账号密码或账号密码错误（HTTP 407），请检查设置→网络通知的代理地址');
            e.code = 'PROXY_AUTH'; fail(e);
          } else {
            const e = new Error('代理连接失败：代理拒绝连接目标站点（HTTP ' + (status || '?')
              + '），请检查代理软件规则与设置→网络通知的代理地址');
            e.code = 'PROXY_CONNECT'; fail(e);
          }
        };
        sock.on('data', onData);
        sock.write(buildConnectRequest(targetHost, targetPort, proxy));
      };
      if (proxy.protocol === 'https:') {
        const tlsSock = tls.connect({ socket, servername: proxy.host });
        socket = tlsSock;
        tlsSock.once('error', err => {
          const e = new Error('代理连接失败：与代理 ' + proxy.display + ' 的 TLS 握手失败（'
            + (CODE_TEXT[err.code] || err.message) + '）');
          e.code = 'PROXY_CONNECT'; e.cause = err; fail(e);
        });
        tlsSock.once('secureConnect', () => startConnect(tlsSock));
      } else {
        startConnect(socket);
      }
    });
  });
}

class ProxyResponse {
  constructor({ status, statusText, headers, stream, url, redirected, maxBytes }) {
    this.status = status;
    this.statusText = statusText || '';
    this.ok = status >= 200 && status < 300;
    this.url = url;
    this.redirected = !!redirected;
    const map = new Map();
    const setCookies = [];
    for (let i = 0; i + 1 < headers.length; i += 2) {
      const k = String(headers[i]).toLowerCase();
      if (k === 'set-cookie') setCookies.push(headers[i + 1]);
      map.set(k, map.has(k) ? map.get(k) + ', ' + headers[i + 1] : headers[i + 1]);
    }
    this.headers = {
      get: name => map.has(String(name).toLowerCase()) ? map.get(String(name).toLowerCase()) : null,
      getSetCookie: () => setCookies.slice()
    };
    let total = 0;
    const cap = new Transform({
      transform(chunk, enc, cb) {
        total += chunk.length;
        if (total > maxBytes) {
          const e = new Error('响应过大，已拒绝（超过 ' + Math.round(maxBytes / 1024 / 1024) + 'MB）');
          e.code = 'RESPONSE_TOO_LARGE';
          cb(e);
          stream.destroy();
          return;
        }
        cb(null, chunk);
      }
    });
    stream.on('error', e => cap.destroy(e));
    this._nodeStream = stream.pipe(cap);
    this._webBody = null;
    this._consumed = null;
  }
  get body() {
    if (!this._webBody) this._webBody = Readable.toWeb(this._nodeStream);
    return this._webBody;
  }
  _readAll() {
    if (!this._consumed) {
      this._consumed = (async () => {
        const chunks = [];
        for await (const chunk of this._nodeStream) chunks.push(chunk);
        return Buffer.concat(chunks);
      })();
    }
    return this._consumed;
  }
  async arrayBuffer() {
    const buf = await this._readAll();
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  async text() { return (await this._readAll()).toString('utf8'); }
  async json() { return JSON.parse(await this.text()); }
}

function requestOnce(url, opts, proxy) {
  return new Promise((resolve, reject) => {
    const signal = opts.signal;
    if (signal && signal.aborted) return reject(abortError());
    const isHttps = url.protocol === 'https:';
    const targetPort = Number(url.port) || (isHttps ? 443 : 80);
    const headers = normalizeHeaders(opts.headers);
    const hasHeader = name => Object.keys(headers).some(k => k.toLowerCase() === name);
    if (!hasHeader('accept-encoding')) headers['Accept-Encoding'] = 'identity';
    const body = bodyToBuffer(opts.body);
    if (body && !hasHeader('content-length')) headers['Content-Length'] = String(body.length);
    if (!hasHeader('host')) headers.Host = url.host;

    const start = tunnelSocket => {
      let req;
      const onAbort = () => { if (req) req.destroy(abortError()); };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const common = {
        method: opts.method || 'GET',
        headers,
        agent: false
      };
      if (isHttps) {
        req = https.request({
          ...common, hostname: url.hostname, port: targetPort,
          path: url.pathname + url.search, servername: url.hostname,
          createConnection: () => tunnelSocket
        });
      } else {
        // http 目标：绝对地址请求发给代理
        if (proxy.auth && !hasHeader('proxy-authorization')) {
          headers['Proxy-Authorization'] = 'Basic ' + proxy.auth;
        }
        req = http.request({
          ...common, host: proxy.host, port: proxy.port,
          path: url.href, setHost: false
        });
        if (proxy.protocol === 'https:') {
          req.destroy(new Error('https 代理暂不支持 http 目标，请改用 http 代理地址'));
        }
      }
      req.setTimeout(opts.timeoutMs || 30000, () => {
        const e = new Error('连接超时');
        e.code = 'ETIMEDOUT';
        req.destroy(e);
      });
      req.once('error', e => {
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(e);
      });
      req.once('response', res => {
        let stream = res;
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
        else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
        else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
        resolve({ status: res.statusCode, statusText: res.statusMessage, headers: res.rawHeaders, stream, res });
      });
      if (body) req.write(body);
      req.end();
    };

    if (isHttps) {
      connectTunnel(proxy, url.hostname, targetPort, signal).then(start, reject);
    } else {
      start(null);
    }
  });
}

function isLocalHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname.endsWith('.local');
}

/**
 * 与 fetch 兼容的入口。opts 额外支持 maxBytes（响应大小上限）。
 * 配置了代理且目标非本机时走代理，否则全局 fetch。
 */
async function proxyFetch(input, opts = {}) {
  const url = new URL(String(input && input.href ? input.href : input));
  const proxy = opts.proxy !== undefined ? parseProxy(opts.proxy) : currentProxy();
  if (!proxy || isLocalHost(url.hostname)) {
    const { proxy: _p, maxBytes: _m, ...fetchOpts } = opts;
    try {
      return await fetch(url, fetchOpts);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      const err = new Error(describeError(e, null));
      err.cause = e;
      throw err;
    }
  }
  const redirectMode = opts.redirect || 'follow';
  let current = url;
  let method = (opts.method || 'GET').toUpperCase();
  let body = opts.body;
  let headers = normalizeHeaders(opts.headers);
  for (let hop = 0; ; hop++) {
    let raw;
    try {
      raw = await requestOnce(current, { ...opts, method, body, headers }, proxy);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      if (e.code && String(e.code).startsWith('PROXY_')) throw e;
      const err = new Error(describeError(e, proxy));
      err.cause = e;
      throw err;
    }
    const location = raw.headers.reduce((acc, v, i, arr) =>
      (i % 2 === 0 && String(v).toLowerCase() === 'location') ? arr[i + 1] : acc, null);
    const isRedirect = [301, 302, 303, 307, 308].includes(raw.status) && location;
    if (!isRedirect || redirectMode === 'manual') {
      return new ProxyResponse({
        status: raw.status, statusText: raw.statusText, headers: raw.headers,
        stream: raw.stream, url: current.href, redirected: hop > 0,
        maxBytes: opts.maxBytes || DEFAULT_MAX_BYTES
      });
    }
    raw.res.destroy();
    if (redirectMode === 'error') throw new Error('请求被重定向（redirect: error）');
    if (hop >= 10) throw new Error('重定向次数过多');
    const next = new URL(location, current);
    if (raw.status === 303 || ((raw.status === 301 || raw.status === 302) && method === 'POST')) {
      method = 'GET'; body = undefined;
      headers = Object.fromEntries(Object.entries(headers)
        .filter(([k]) => !['content-length', 'content-type'].includes(k.toLowerCase())));
    }
    if (next.host !== current.host) {
      headers = Object.fromEntries(Object.entries(headers)
        .filter(([k]) => !['authorization', 'cookie'].includes(k.toLowerCase())));
    }
    current = next;
    if (isLocalHost(current.hostname)) {
      return fetch(current, { ...opts, method, body, headers });
    }
  }
}

module.exports = { proxyFetch, parseProxy, buildConnectRequest, describeError, currentProxy };
