'use strict';
/**
 * 零依赖代理 fetch（参考 movie-site tg.js 的 rawGet/resolveProxy）：
 * - 代理地址支持 http://、https://（CONNECT 隧道，http.request 方式）与
 *   socks5://、socks5h://（手写握手，域名交给代理解析），均可含账号密码。
 * - 代理解析：留空或填 "env" → 回退环境变量 HTTP(S)_PROXY；填具体地址直用。
 * - TG 域名请求默认带浏览器 UA 与 Accept-Encoding: identity。
 * - 每次请求现读配置，设置里改代理保存后即时生效、无需重启。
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
const CONNECT_TIMEOUT_MS = 15000;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** 解析代理地址 → {protocol,host,port,username,password,auth,display}；无效返回 null。display 已脱敏 */
function parseProxy(str) {
  const s = String(str || '').trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol)) return null;
  const host = u.hostname;
  if (!host) return null;
  const isSocks = u.protocol.startsWith('socks');
  const port = Number(u.port) || (isSocks ? 1080 : u.protocol === 'https:' ? 443 : 80);
  let username = '', password = '';
  try { username = decodeURIComponent(u.username || ''); } catch { username = u.username || ''; }
  try { password = decodeURIComponent(u.password || ''); } catch { password = u.password || ''; }
  const auth = username ? Buffer.from(username + ':' + password).toString('base64') : '';
  const display = u.protocol + '//' + (username ? username + ':••••@' : '') + host + ':' + port;
  return { protocol: u.protocol, host, port, username, password, auth, display, isSocks };
}

function envProxy() {
  return String(
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy || ''
  ).trim();
}

/**
 * 代理解析规则（与 movie-site 一致）：
 *   留空 / "env" → 环境变量 HTTP(S)_PROXY
 *   具体地址     → 直用
 */
function resolveProxy(raw) {
  const p = String(raw == null ? '' : raw).trim();
  if (!p || p.toLowerCase() === 'env') {
    // NODE_USE_ENV_PROXY 已开时全局 fetch 自带环境代理（云端），不再手动 CONNECT，避免双重代理
    if (process.env.NODE_USE_ENV_PROXY === '1') return null;
    return parseProxy(envProxy());
  }
  return parseProxy(p);
}

function currentProxy() {
  const n = config.get().network || {};
  if (n.proxyEnabled === false) return null;
  return resolveProxy(n.proxy);
}

/** CONNECT 请求报文（保留导出供自检；实际隧道走 http.request） */
function buildConnectRequest(targetHost, targetPort, proxy) {
  const authority = targetHost + ':' + targetPort;
  let req = 'CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\nProxy-Connection: keep-alive\r\n';
  if (proxy && proxy.auth) req += 'Proxy-Authorization: Basic ' + proxy.auth + '\r\n';
  return req + '\r\n';
}

/** SOCKS5 问候报文：有账号时同时提供无认证与账号密码两种方法 */
function buildSocks5Greeting(proxy) {
  return proxy && proxy.username
    ? Buffer.from([0x05, 0x02, 0x00, 0x02])
    : Buffer.from([0x05, 0x01, 0x00]);
}

/** SOCKS5 CONNECT 请求（域名类型，交给代理解析 DNS，对 TG 域名更可靠） */
function buildSocks5ConnectRequest(targetHost, targetPort) {
  const hostBuf = Buffer.from(String(targetHost), 'utf8');
  const head = Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]);
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(Number(targetPort), 0);
  return Buffer.concat([head, hostBuf, portBuf]);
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
  if (e.code && String(e.code).startsWith('PROXY_')) return e.message;
  const cause = e.cause || e;
  const code = cause.code || e.code || '';
  const text = CODE_TEXT[code];
  if (proxy) {
    return '经代理 ' + proxy.display + ' 连接失败' + (text ? '（' + text + '）' : '')
      + '，请检查设置→网络通知的代理地址与代理软件是否运行'
      + (proxy.isSocks ? '' : '；若代理软件是 v2rayN 等，也可试把地址改成 socks5://' + proxy.host + ':' + proxy.port);
  }
  if (text) return '连接失败（' + text + '），本地网络可能连不上该站点，可在设置→网络通知填写代理地址（如 http://127.0.0.1:7890 或 socks5://127.0.0.1:10808）';
  const msg = String(e.message || e);
  if (/fetch failed/i.test(msg)) {
    return '连接失败，本地网络可能连不上该站点，可在设置→网络通知填写代理地址（如 http://127.0.0.1:7890 或 socks5://127.0.0.1:10808）';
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

function proxyFail(message, code, cause) {
  const e = new Error(message);
  e.code = code;
  if (cause) e.cause = cause;
  return e;
}

/** HTTP(S) 代理 CONNECT 隧道（与 movie-site rawGet 相同的 http.request 方式） */
function connectHttpTunnel(proxy, targetHost, targetPort, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    let settled = false;
    const connHeaders = { Host: targetHost + ':' + targetPort };
    if (proxy.auth) connHeaders['Proxy-Authorization'] = 'Basic ' + proxy.auth;
    const mod = proxy.protocol === 'https:' ? https : http;
    const conn = mod.request({
      hostname: proxy.host, port: proxy.port, method: 'CONNECT',
      path: targetHost + ':' + targetPort, headers: connHeaders, agent: false
    });
    const timer = setTimeout(() => {
      fail(proxyFail('代理连接失败：连接代理 ' + proxy.display + ' 超时，请检查设置→网络通知的代理地址与代理软件是否运行'
        + '；若代理软件是 v2rayN 等，也可试把地址改成 socks5://' + proxy.host + ':' + proxy.port, 'PROXY_CONNECT'));
    }, CONNECT_TIMEOUT_MS);
    const cleanup = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
    const fail = e => {
      if (settled) return;
      settled = true; cleanup();
      try { conn.destroy(); } catch {}
      if (conn.socket) try { conn.socket.destroy(); } catch {}
      reject(e);
    };
    const onAbort = () => fail(abortError());
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    conn.once('connect', (res, socket, head) => {
      if (settled) { try { socket.destroy(); } catch {} return; }
      if (res.statusCode === 407) {
        try { socket.destroy(); } catch {}
        return fail(proxyFail('代理连接失败：代理需要账号密码或账号密码错误（HTTP 407），请检查设置→网络通知的代理地址', 'PROXY_AUTH'));
      }
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch {}
        return fail(proxyFail('代理连接失败：代理拒绝连接目标站点（HTTP ' + res.statusCode
          + '），请检查代理软件规则与设置→网络通知的代理地址'
          + '；也可试把地址改成 socks5://' + proxy.host + ':' + proxy.port, 'PROXY_CONNECT'));
      }
      settled = true; cleanup();
      if (head && head.length) socket.unshift(head);
      resolve(socket);
    });
    conn.once('response', res => {
      // 非 2xx 的 CONNECT 响应走 response 事件（如 407）
      res.resume();
      if (res.statusCode === 407) {
        return fail(proxyFail('代理连接失败：代理需要账号密码或账号密码错误（HTTP 407），请检查设置→网络通知的代理地址', 'PROXY_AUTH'));
      }
      fail(proxyFail('代理连接失败：代理拒绝连接目标站点（HTTP ' + res.statusCode
        + '），请检查代理软件规则与设置→网络通知的代理地址'
        + '；也可试把地址改成 socks5://' + proxy.host + ':' + proxy.port, 'PROXY_CONNECT'));
    });
    conn.once('error', err => {
      if (err.name === 'AbortError') return fail(err);
      fail(proxyFail('代理连接失败：无法连接代理 ' + proxy.display
        + '（' + (CODE_TEXT[err.code] || err.message) + '），请检查设置→网络通知的代理地址与代理软件是否运行',
        'PROXY_CONNECT', err));
    });
    conn.end();
  });
}

const SOCKS_REPLY_TEXT = {
  1: '代理内部错误', 2: '代理规则不允许连接', 3: '网络不可达', 4: '目标主机不可达',
  5: '目标拒绝连接', 6: '连接超时', 7: '代理不支持该命令', 8: '代理不支持该地址类型'
};

/** SOCKS5 隧道：问候 → 可选账号密码认证 → CONNECT（域名交给代理解析） */
function connectSocks5Tunnel(proxy, targetHost, targetPort, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    let settled = false;
    const socket = net.connect(proxy.port, proxy.host);
    let buf = Buffer.alloc(0);
    let waiter = null;
    const cleanup = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
    const fail = e => {
      if (settled) return;
      settled = true; cleanup();
      try { socket.destroy(); } catch {}
      reject(e);
    };
    const done = () => {
      if (settled) return;
      settled = true; cleanup();
      socket.removeListener('data', onData);
      if (buf.length) socket.unshift(buf);
      resolve(socket);
    };
    const timer = setTimeout(() => {
      fail(proxyFail('代理连接失败：连接 SOCKS5 代理 ' + proxy.display + ' 超时，请检查设置→网络通知的代理地址与代理软件是否运行', 'PROXY_CONNECT'));
    }, CONNECT_TIMEOUT_MS);
    const onAbort = () => fail(abortError());
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (waiter) waiter();
    };
    socket.on('data', onData);
    socket.once('error', err => {
      if (settled) return;
      fail(proxyFail('代理连接失败：无法连接 SOCKS5 代理 ' + proxy.display
        + '（' + (CODE_TEXT[err.code] || err.message) + '），请检查设置→网络通知的代理地址与代理软件是否运行',
        'PROXY_CONNECT', err));
    });
    const read = n => new Promise(res => {
      const check = () => {
        if (buf.length >= n) {
          const out = buf.slice(0, n);
          buf = buf.slice(n);
          waiter = null;
          res(out);
        } else waiter = check;
      };
      check();
    });
    socket.once('connect', async () => {
      try {
        socket.write(buildSocks5Greeting(proxy));
        const greet = await read(2);
        if (greet[0] !== 0x05) throw proxyFail('代理连接失败：' + proxy.display + ' 不是 SOCKS5 代理，请确认地址写法（http:// 或 socks5://）', 'PROXY_BAD_RESPONSE');
        if (greet[1] === 0xff) throw proxyFail('代理连接失败：SOCKS5 代理不接受当前认证方式，请检查账号密码', 'PROXY_AUTH');
        if (greet[1] === 0x02) {
          const user = Buffer.from(proxy.username, 'utf8');
          const pass = Buffer.from(proxy.password, 'utf8');
          socket.write(Buffer.concat([
            Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass
          ]));
          const authRes = await read(2);
          if (authRes[1] !== 0x00) throw proxyFail('代理连接失败：SOCKS5 代理账号密码错误，请检查设置→网络通知的代理地址', 'PROXY_AUTH');
        }
        socket.write(buildSocks5ConnectRequest(targetHost, targetPort));
        const head = await read(4);
        if (head[0] !== 0x05) throw proxyFail('代理连接失败：SOCKS5 代理响应异常，请检查代理地址', 'PROXY_BAD_RESPONSE');
        if (head[1] !== 0x00) {
          throw proxyFail('代理连接失败：SOCKS5 代理拒绝连接目标站点（' + (SOCKS_REPLY_TEXT[head[1]] || '代码 ' + head[1])
            + '），请检查代理软件规则', 'PROXY_CONNECT');
        }
        const atyp = head[3];
        if (atyp === 0x01) await read(4 + 2);
        else if (atyp === 0x03) { const len = await read(1); await read(len[0] + 2); }
        else if (atyp === 0x04) await read(16 + 2);
        else throw proxyFail('代理连接失败：SOCKS5 代理响应异常，请检查代理地址', 'PROXY_BAD_RESPONSE');
        done();
      } catch (e) {
        fail(e.code && String(e.code).startsWith('PROXY_') ? e
          : proxyFail('代理连接失败：SOCKS5 握手失败（' + e.message + '）', 'PROXY_CONNECT', e));
      }
    });
  });
}

/** 按代理类型打通到目标的隧道 socket */
function connectTunnel(proxy, targetHost, targetPort, signal) {
  return proxy.isSocks
    ? connectSocks5Tunnel(proxy, targetHost, targetPort, signal)
    : connectHttpTunnel(proxy, targetHost, targetPort, signal);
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

function isTgHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 't.me' || h.endsWith('.t.me') || h === 'telegram.org' || h.endsWith('.telegram.org')
    || h === 'telegram.me' || h.endsWith('.telegram.me');
}

/** TG 请求默认浏览器 UA + identity 编码（与 movie-site 一致），已有头不覆盖 */
function applyDefaultHeaders(url, headers) {
  const has = name => Object.keys(headers).some(k => k.toLowerCase() === name);
  if (isTgHost(url.hostname)) {
    if (!has('user-agent')) headers['User-Agent'] = BROWSER_UA;
    if (!has('accept-encoding')) headers['Accept-Encoding'] = 'identity';
  }
  return headers;
}

function requestOnce(url, opts, proxy) {
  return new Promise((resolve, reject) => {
    const signal = opts.signal;
    if (signal && signal.aborted) return reject(abortError());
    const isHttps = url.protocol === 'https:';
    const targetPort = Number(url.port) || (isHttps ? 443 : 80);
    const headers = applyDefaultHeaders(url, normalizeHeaders(opts.headers));
    const hasHeader = name => Object.keys(headers).some(k => k.toLowerCase() === name);
    if (!hasHeader('accept-encoding')) headers['Accept-Encoding'] = 'identity';
    const body = bodyToBuffer(opts.body);
    if (body && !hasHeader('content-length')) headers['Content-Length'] = String(body.length);
    if (!hasHeader('host')) headers.Host = url.host;

    const start = tunnelSocket => {
      let req;
      const onAbort = () => { if (req) req.destroy(abortError()); };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const common = { method: opts.method || 'GET', headers, agent: false };
      const send = sock => {
        req = http.request({
          ...common, hostname: url.hostname, port: targetPort,
          path: url.pathname + url.search, createConnection: () => sock
        });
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
        // 隧道之上 TLS，再以 http.request 发送（movie-site rawGet 方式）
        const tlsSock = tls.connect({ socket: tunnelSocket, servername: url.hostname }, () => send(tlsSock));
        tlsSock.once('error', e => {
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(e);
        });
      } else if (tunnelSocket) {
        send(tunnelSocket);
      } else {
        // http 目标 + http 代理：绝对地址请求发给代理
        if (proxy.auth && !hasHeader('proxy-authorization')) {
          headers['Proxy-Authorization'] = 'Basic ' + proxy.auth;
        }
        req = http.request({ ...common, host: proxy.host, port: proxy.port, path: url.href, setHost: false });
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
          resolve({ status: res.statusCode, statusText: res.statusMessage, headers: res.rawHeaders, stream: res, res });
        });
        if (body) req.write(body);
        req.end();
      }
    };

    if (isHttps || proxy.isSocks || proxy.protocol === 'https:') {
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
 * 与 fetch 兼容的入口。opts 额外支持 maxBytes（响应大小上限）与 proxy：
 *   proxy 未传 → 读设置（留空回退环境变量）；proxy 为字符串 → 按 resolveProxy 解析；
 *   proxy 为 false → 强制直连。
 */
async function proxyFetch(input, opts = {}) {
  const url = new URL(String(input && input.href ? input.href : input));
  const proxy = opts.proxy === false ? null
    : opts.proxy !== undefined ? resolveProxy(opts.proxy)
    : currentProxy();
  if (!proxy || isLocalHost(url.hostname) || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    const { proxy: _p, maxBytes: _m, ...fetchOpts } = opts;
    fetchOpts.headers = applyDefaultHeaders(url, normalizeHeaders(fetchOpts.headers));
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


/**
 * 单独测代理本身：①TCP 连代理 host:port ②协议握手（http CONNECT / socks5）
 * 到目标（默认 api.themoviedb.org:443）。分步中文报告，区分
 * 端口不通 / 协议不对 / 隧道被拒 / 通畅。proxyInput 可为地址字符串或 parseProxy 结果。
 */
function classifyHandshakeError(e, proxy) {
  const msg = String((e && e.message) || e || '');
  if (e && e.code === 'PROXY_AUTH') {
    return { category: 'auth', verdict: '隧道被拒（需要账号密码）',
      hint: '代理需要账号密码或账号密码错误，请在代理地址里带上账号密码，如 '
        + (proxy.isSocks ? 'socks5' : 'http') + '://账号:密码@' + proxy.host + ':' + proxy.port };
  }
  if (e && e.code === 'PROXY_BAD_RESPONSE') {
    return { category: 'protocol', verdict: '协议不对',
      hint: '端口通但对方不是 ' + (proxy.isSocks ? 'SOCKS5' : 'HTTP') + ' 代理，试把地址改成 '
        + (proxy.isSocks ? 'http' : 'socks5') + '://' + proxy.host + ':' + proxy.port + ' 再测' };
  }
  if (e && e.name === 'AbortError') {
    return { category: 'protocol', verdict: '协议不对或上游不通（握手超时）',
      hint: '端口通但握手无响应：可能协议写错，试把地址改成 '
        + (proxy.isSocks ? 'http' : 'socks5') + '://' + proxy.host + ':' + proxy.port
        + '；若协议没错，则是代理上游节点不通，请在代理软件换节点' };
  }
  if (/拒绝连接目标|HTTP \d{3}|SOCKS5 代理拒绝/.test(msg)) {
    return { category: 'tunnel-rejected', verdict: '隧道被拒',
      hint: '代理本身通，但拒绝连目标：多半是代理规则拦截或上游节点不可达，请在代理软件检查规则/换节点' };
  }
  return { category: 'protocol', verdict: '协议不对或握手失败',
    hint: '试把地址改成 ' + (proxy.isSocks ? 'http' : 'socks5') + '://' + proxy.host + ':' + proxy.port
      + ' 再测；仍失败请检查代理软件是否运行' };
}

function tcpProbe(proxy, timeoutMs) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const socket = net.connect(proxy.port, proxy.host);
    let settled = false;
    const done = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      resolve({ ms: Date.now() - t0, ...result });
    };
    const timer = setTimeout(() => done({ ok: false, code: 'ETIMEDOUT' }), timeoutMs);
    socket.once('connect', () => done({ ok: true }));
    socket.once('error', err => done({ ok: false, code: err.code || '', message: err.message }));
  });
}

async function testProxy(proxyInput, opts) {
  const o = opts || {};
  const targetHost = o.targetHost || 'api.themoviedb.org';
  const targetPort = o.targetPort || 443;
  const proxy = typeof proxyInput === 'string' ? parseProxy(proxyInput) : proxyInput;
  const steps = [];
  if (!proxy) {
    return { ok: false, category: 'protocol', verdict: '协议不对（地址格式）',
      steps: [{ name: '解析代理地址', ok: false, ms: 0,
        message: '代理地址格式不对，应如 http://127.0.0.1:7890 或 socks5://127.0.0.1:10808' }],
      message: '代理地址格式不对', hint: '请按 http://主机:端口 或 socks5://主机:端口 填写' };
  }
  const protoName = proxy.isSocks ? 'SOCKS5' : 'HTTP';
  // ① TCP 连代理端口
  const tcp = await tcpProbe(proxy, o.tcpTimeoutMs || 5000);
  if (!tcp.ok) {
    const reason = tcp.code === 'ECONNREFUSED' ? '连接被拒绝（该端口没有代理在监听）'
      : tcp.code === 'ETIMEDOUT' ? '连接超时（地址不对、防火墙拦截，或代理软件未开启允许局域网连接）'
      : tcp.code === 'ENOTFOUND' || tcp.code === 'EAI_AGAIN' ? '代理主机名解析失败'
      : (CODE_TEXT[tcp.code] || tcp.message || '连接失败');
    steps.push({ name: 'TCP 连接代理端口', ok: false, ms: tcp.ms,
      message: '连 ' + proxy.host + ':' + proxy.port + ' 失败：' + reason + '（' + tcp.ms + 'ms）' });
    return { ok: false, category: 'port', verdict: '端口不通', proxy: proxy.display,
      protocol: protoName, host: proxy.host, port: proxy.port,
      target: targetHost + ':' + targetPort, steps,
      message: '端口不通：' + reason,
      hint: '确认代理软件已运行、端口填对；代理在另一台设备时，需在代理软件开启「允许局域网连接」' };
  }
  steps.push({ name: 'TCP 连接代理端口', ok: true, ms: tcp.ms,
    message: proxy.host + ':' + proxy.port + ' 端口通（' + tcp.ms + 'ms）' });
  // ② 协议握手到目标
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.handshakeTimeoutMs || 10000);
  try {
    const socket = await connectTunnel(proxy, targetHost, targetPort, ctl.signal);
    const ms = Date.now() - t0;
    try { socket.destroy(); } catch {}
    steps.push({ name: protoName + ' 握手', ok: true, ms,
      message: protoName + ' 握手成功，已打通到 ' + targetHost + ':' + targetPort + '（' + ms + 'ms）' });
    return { ok: true, category: 'ok', verdict: '通畅', proxy: proxy.display,
      protocol: protoName, host: proxy.host, port: proxy.port,
      target: targetHost + ':' + targetPort, steps,
      message: '代理通畅（TCP ' + tcp.ms + 'ms，握手 ' + ms + 'ms）', hint: '' };
  } catch (e) {
    const ms = Date.now() - t0;
    const c = classifyHandshakeError(e, proxy);
    steps.push({ name: protoName + ' 握手', ok: false, ms,
      message: protoName + ' 握手失败：' + (e.name === 'AbortError' ? '握手超时' : e.message) + '（' + ms + 'ms）' });
    return { ok: false, category: c.category, verdict: c.verdict, proxy: proxy.display,
      protocol: protoName, host: proxy.host, port: proxy.port,
      target: targetHost + ':' + targetPort, steps,
      message: c.verdict, hint: c.hint };
  } finally { clearTimeout(timer); }
}

module.exports = {
  proxyFetch, parseProxy, resolveProxy, envProxy, buildConnectRequest,
  buildSocks5Greeting, buildSocks5ConnectRequest, describeError, currentProxy, BROWSER_UA,
  testProxy, classifyHandshakeError
};
