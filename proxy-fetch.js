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
const dns = require('dns');
const { Readable, Transform } = require('stream');
const config = require('./config');

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 25000; // 握手超时（v2rayA 等上游慢时 10 秒不够）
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
    const env = envProxy();
    if (!env) return null;
    const parsedEnv = parseProxy(env);
    if (!parsedEnv) {
      // 环境变量写了代理却解析不了：明确报错，绝不静默直连（会连不上或绕过代理）
      throw proxyFail('环境变量代理地址格式不对（应如 http://127.0.0.1:7890 或 socks5://127.0.0.1:10808），'
        + '请检查 HTTP_PROXY/HTTPS_PROXY 或在设置→网络通知填写代理地址', 'PROXY_CONFIG');
    }
    return parsedEnv;
  }
  const parsed = parseProxy(p);
  if (!parsed) {
    throw proxyFail('代理地址格式不对：' + p.slice(0, 80)
      + '（应如 http://127.0.0.1:7890 或 socks5://127.0.0.1:10808），请检查设置→网络通知的代理地址',
      'PROXY_CONFIG');
  }
  return parsed;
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

/** SOCKS5 CONNECT 请求：域名用域名类型（代理解析），IPv4 字面量用 IPv4 类型 */
function buildSocks5ConnectRequest(targetHost, targetPort) {
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(Number(targetPort), 0);
  if (net.isIPv4(String(targetHost))) {
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]),
      Buffer.from(String(targetHost).split('.').map(Number)), portBuf]);
  }
  const hostBuf = Buffer.from(String(targetHost), 'utf8');
  const head = Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]);
  return Buffer.concat([head, hostBuf, portBuf]);
}

const SOCKS_STAGE_TEXT = {
  tcp: '连接代理端口', greeting: '问候（greeting）', auth: '账号认证',
  connect: '连接目标（CONNECT）', reply: '读取 CONNECT 响应', tls: 'TLS 握手', http: 'HTTP 请求'
};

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
  if (typeof body === 'string') return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  // FormData/Blob/流等手动隧道路径无法序列化：明确抛错，不把 "[object FormData]" 发出去
  const kind = (body && body.constructor && body.constructor.name) || typeof body;
  throw new TypeError('proxyFetch 不支持的请求体类型：' + kind
    + '（经代理时只支持字符串、Buffer、Uint8Array、ArrayBuffer、URLSearchParams）');
}

function proxyFail(message, code, cause) {
  const e = new Error(message);
  e.code = code;
  if (cause) e.cause = cause;
  return e;
}

/** HTTP(S) 代理 CONNECT 隧道（与 movie-site rawGet 相同的 http.request 方式） */
function connectHttpTunnel(proxy, targetHost, targetPort, signal, opts) {
  const timeoutMs = (opts && Number(opts.timeoutMs) > 0) ? Number(opts.timeoutMs) : CONNECT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    let settled = false;
    const connHeaders = { Host: targetHost + ':' + targetPort };
    if (proxy.auth) connHeaders['Proxy-Authorization'] = 'Basic ' + proxy.auth;
    const mod = proxy.protocol === 'https:' ? https : http;
    const conn = mod.request({
      hostname: proxy.host, port: proxy.port, method: 'CONNECT',
      path: targetHost + ':' + targetPort, headers: connHeaders
    });
    const timer = setTimeout(() => {
      fail(proxyFail('代理连接失败：连接代理 ' + proxy.display + ' 超时，请检查设置→网络通知的代理地址与代理软件是否运行'
        + '；若代理软件是 v2rayN 等，也可试把地址改成 socks5://' + proxy.host + ':' + proxy.port, 'PROXY_CONNECT'));
    }, timeoutMs);
    const cleanup = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
    const fail = e => {
      if (settled) return;
      settled = true; cleanup();
      if (!e.stage) e.stage = 'connect';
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

/**
 * SOCKS5 单次隧道：问候 → 可选账号密码认证 → CONNECT。
 * 分阶段记录卡在哪一步（e.stage），socket 关闭时读等待立即失败（不再假超时）。
 */
function connectSocks5Once(proxy, targetHost, targetPort, signal, opts) {
  const o = opts || {};
  const timeoutMs = o.timeoutMs || CONNECT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    let settled = false;
    let stage = 'tcp';
    const setStage = st => { stage = st; if (o.onStage) o.onStage(st); };
    const socket = net.connect(proxy.port, proxy.host);
    socket.setNoDelay(true);
    let buf = Buffer.alloc(0);
    let waiter = null;
    const cleanup = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
    const fail = e => {
      if (settled) return;
      settled = true; cleanup();
      if (!e.stage) e.stage = stage;
      try { socket.destroy(); } catch {}
      reject(e);
    };
    const done = () => {
      if (settled) return;
      settled = true; cleanup();
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
      if (buf.length) socket.unshift(buf);
      resolve(socket);
    };
    const timer = setTimeout(() => {
      const e = proxyFail('代理连接失败：SOCKS5 握手超时（' + Math.round(timeoutMs / 1000) + ' 秒），卡在「'
        + (SOCKS_STAGE_TEXT[stage] || stage) + '」阶段，代理 ' + proxy.display
        + '，目标 ' + targetHost + ':' + targetPort, 'PROXY_CONNECT');
      e.stage = stage; e.timedOut = true;
      fail(e);
    }, timeoutMs);
    const onAbort = () => { const e = abortError(); e.stage = stage; fail(e); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const onData = chunk => { buf = Buffer.concat([buf, chunk]); if (waiter) waiter(); };
    const onClose = () => {
      if (!settled) fail(proxyFail('代理连接失败：SOCKS5 代理在「' + (SOCKS_STAGE_TEXT[stage] || stage)
        + '」阶段关闭了连接（' + proxy.display + '）', 'PROXY_CONNECT'));
    };
    socket.on('data', onData);
    socket.once('close', onClose);
    socket.once('error', err => {
      if (settled) return;
      const e = proxyFail('代理连接失败：SOCKS5 在「' + (SOCKS_STAGE_TEXT[stage] || stage) + '」阶段出错（'
        + (CODE_TEXT[err.code] || err.message) + '），代理 ' + proxy.display, 'PROXY_CONNECT', err);
      e.stage = stage;
      fail(e);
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
        setStage('greeting');
        socket.write(buildSocks5Greeting(proxy));
        const greet = await read(2);
        if (greet[0] !== 0x05) throw proxyFail('代理连接失败：' + proxy.display + ' 不是 SOCKS5 代理，请确认地址写法（http:// 或 socks5://）', 'PROXY_BAD_RESPONSE');
        if (greet[1] === 0xff) throw proxyFail('代理连接失败：SOCKS5 代理不接受当前认证方式，请检查账号密码', 'PROXY_AUTH');
        if (greet[1] === 0x02) {
          if (!proxy.username) throw proxyFail('代理连接失败：SOCKS5 代理要求账号密码，请在代理地址里带上，如 socks5://账号:密码@' + proxy.host + ':' + proxy.port, 'PROXY_AUTH');
          setStage('auth');
          const user = Buffer.from(proxy.username, 'utf8');
          const pass = Buffer.from(proxy.password, 'utf8');
          if (user.length > 255 || pass.length > 255) throw proxyFail('代理连接失败：SOCKS5 账号或密码过长', 'PROXY_AUTH');
          socket.write(Buffer.concat([
            Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass
          ]));
          const authRes = await read(2);
          if (authRes[0] !== 0x01 || authRes[1] !== 0x00) throw proxyFail('代理连接失败：SOCKS5 代理账号密码错误，请检查设置→网络通知的代理地址', 'PROXY_AUTH');
        } else if (greet[1] !== 0x00) {
          throw proxyFail('代理连接失败：SOCKS5 代理选择了不支持的认证方式（代码 ' + greet[1] + '）', 'PROXY_AUTH');
        }
        setStage('connect');
        socket.write(buildSocks5ConnectRequest(targetHost, targetPort));
        const head = await read(4);
        setStage('reply');
        if (head[0] !== 0x05) throw proxyFail('代理连接失败：SOCKS5 代理响应异常，请检查代理地址', 'PROXY_BAD_RESPONSE');
        if (head[1] !== 0x00) {
          const e = proxyFail('代理连接失败：SOCKS5 代理拒绝连接目标站点（' + (SOCKS_REPLY_TEXT[head[1]] || '代码 ' + head[1])
            + '），请检查代理软件规则', 'PROXY_CONNECT');
          e.replyCode = head[1];
          throw e;
        }
        const atyp = head[3];
        if (atyp === 0x01) await read(4 + 2);
        else if (atyp === 0x03) { const len = await read(1); await read(len[0] + 2); }
        else if (atyp === 0x04) await read(16 + 2);
        else throw proxyFail('代理连接失败：SOCKS5 代理响应异常，请检查代理地址', 'PROXY_BAD_RESPONSE');
        done();
      } catch (e) {
        if (!e.stage) e.stage = stage;
        fail(e.code && String(e.code).startsWith('PROXY_') ? e
          : proxyFail('代理连接失败：SOCKS5 握手在「' + (SOCKS_STAGE_TEXT[stage] || stage) + '」阶段失败（' + e.message + '）', 'PROXY_CONNECT', e));
      }
    });
  });
}

function lookupIPv4(host, lookupFn) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), 5000);
    const fn = lookupFn || ((h, cb) => dns.lookup(h, { family: 4 }, cb));
    try {
      fn(host, (err, address) => { clearTimeout(timer); resolve(err ? null : address); });
    } catch { clearTimeout(timer); resolve(null); }
  });
}

/**
 * SOCKS5 隧道：先域名 CONNECT（代理解析）；若问候/认证已通但连接目标阶段
 * 超时或被拒（部分 v2rayA 上游对域名请求处理异常），本地解析 IPv4 后用
 * IPv4 地址类型重试一次。问候阶段失败不重试（协议/端口问题，换 IP 无用）。
 */
async function connectSocks5Tunnel(proxy, targetHost, targetPort, signal, opts) {
  const o = opts || {};
  try {
    return await connectSocks5Once(proxy, targetHost, targetPort, signal, o);
  } catch (e) {
    const canFallback = !net.isIP(String(targetHost))
      && (e.stage === 'connect' || e.stage === 'reply')
      && e.name !== 'AbortError' && !(signal && signal.aborted);
    if (!canFallback) throw e;
    const ip = await lookupIPv4(targetHost, o.lookupFn);
    if (!ip || ip === targetHost) throw e;
    if (o.onStage) o.onStage('fallback-ip', ip);
    try {
      const socket = await connectSocks5Once(proxy, ip, targetPort, signal, o);
      socket._socksFallbackIp = ip;
      return socket;
    } catch (e2) {
      e2.message += '（域名方式先失败：' + e.message.replace(/^代理连接失败：/, '') + '；已本地解析 ' + ip + ' 用 IPv4 重试仍失败）';
      throw e2;
    }
  }
}

/** 按代理类型打通到目标的隧道 socket */
function connectTunnel(proxy, targetHost, targetPort, signal, opts) {
  return proxy.isSocks
    ? connectSocks5Tunnel(proxy, targetHost, targetPort, signal, opts)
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
  if (!has('user-agent')) headers['User-Agent'] = BROWSER_UA;
  if (!has('accept-encoding')) headers['Accept-Encoding'] = 'identity';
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
      const common = { method: opts.method || 'GET', headers };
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
        // 隧道之上 TLS，再以 http.request 发送（movie-site rawGet 方式）；TLS 握手阶段单独限时
        const tlsTimeoutMs = Number(opts.connectTimeoutMs) > 0 ? Number(opts.connectTimeoutMs) : CONNECT_TIMEOUT_MS;
        let tlsSettled = false;
        const tlsSock = tls.connect({ socket: tunnelSocket, servername: url.hostname, ALPNProtocols: ['http/1.1'] }, () => {
          tlsSettled = true;
          clearTimeout(tlsTimer);
          send(tlsSock);
        });
        const tlsTimer = setTimeout(() => {
          if (tlsSettled) return;
          tlsSettled = true;
          const e = new Error('TLS 握手超时（' + Math.round(tlsTimeoutMs / 1000) + ' 秒）');
          e.code = 'ETIMEDOUT'; e.stage = 'tls'; e.timedOut = true;
          try { tlsSock.destroy(); } catch { /* ignore */ }
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(e);
        }, tlsTimeoutMs);
        tlsSock.once('error', e => {
          if (tlsSettled) return;
          tlsSettled = true;
          clearTimeout(tlsTimer);
          if (!e.stage) e.stage = 'tls';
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

    if (!proxy) {
      // 直连（本地/局域网目标，如 PanSou）：直接 TCP 连接，不经任何代理；TCP 阶段限时
      const tcpTimeoutMs = Number(opts.connectTimeoutMs) > 0 ? Number(opts.connectTimeoutMs) : CONNECT_TIMEOUT_MS;
      const sock = net.connect(targetPort, url.hostname);
      const tcpTimer = setTimeout(() => {
        const e = new Error('连接超时（' + Math.round(tcpTimeoutMs / 1000) + ' 秒）');
        e.code = 'ETIMEDOUT'; e.stage = 'tcp'; e.timedOut = true;
        try { sock.destroy(); } catch { /* ignore */ }
        reject(e);
      }, tcpTimeoutMs);
      sock.once('error', e => { clearTimeout(tcpTimer); reject(e); });
      sock.once('connect', () => {
        clearTimeout(tcpTimer);
        sock.removeAllListeners('error');
        start(sock);
      });
      if (signal) signal.addEventListener('abort', () => sock.destroy(abortError()), { once: true });
    } else if (isHttps || proxy.isSocks || proxy.protocol === 'https:') {
      connectTunnel(proxy, url.hostname, targetPort, signal,
        { timeoutMs: Number(opts.connectTimeoutMs) > 0 ? Number(opts.connectTimeoutMs) : undefined }).then(start, reject);
    } else {
      start(null);
    }
  });
}

function isLocalHost(hostname) {
  return isPrivateHost(hostname);
}

/** 本地/局域网私有地址判定：这类目标（如本地 PanSou 盘搜）不走代理、直接连接 */
function isPrivateHost(hostname) {
  let h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home')) return true;
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') && h.includes(':') || h.startsWith('fd') && h.includes(':')) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some(n => n > 255)) return false;
  return a === 127 || a === 10 || a === 0
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127);
}

/**
 * 与 fetch 兼容的入口。opts 额外支持 maxBytes（响应大小上限）与 proxy：
 *   proxy 未传 → 读设置（留空回退环境变量）；proxy 为字符串 → 按 resolveProxy 解析；
 *   proxy 为 false → 强制直连。
 */
async function proxyFetch(input, opts = {}) {
  const url = new URL(String(input && input.href ? input.href : input));
  const configured = opts.proxy === false ? null
    : opts.proxy !== undefined ? resolveProxy(opts.proxy)
    : currentProxy();
  // 本地/局域网私有地址（如本地 PanSou）强制直连，不走代理
  const proxy = isPrivateHost(url.hostname) ? null : configured;
  const forceDirect = isPrivateHost(url.hostname) || opts.proxy === false;
  if ((!proxy && !forceDirect) || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    // 原生 fetch 分支同样限长 + 超时：响应头等待限时，正文经 ProxyResponse 流式限长
    const { proxy: _p, maxBytes, timeoutMs, connectTimeoutMs, ...fetchOpts } = opts;
    fetchOpts.headers = applyDefaultHeaders(url, normalizeHeaders(fetchOpts.headers));
    const ctl = new AbortController();
    const callerSignal = fetchOpts.signal;
    const onAbort = () => { try { ctl.abort(callerSignal.reason); } catch { ctl.abort(); } };
    if (callerSignal) {
      if (callerSignal.aborted) onAbort();
      else callerSignal.addEventListener('abort', onAbort, { once: true });
    }
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs)
      : Number(connectTimeoutMs) > 0 ? Number(connectTimeoutMs) : 30000;
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error('连接超时（' + Math.round(limit / 1000) + ' 秒）');
        e.name = 'TimeoutError'; e.code = 'ETIMEDOUT';
        try { ctl.abort(e); } catch { /* ignore */ }
        reject(e);
      }, limit);
    });
    let r;
    try {
      const pending = Promise.resolve(fetch(url, { ...fetchOpts, signal: ctl.signal }));
      pending.then(resp => { if (ctl.signal.aborted && resp && resp.body) resp.body.cancel().catch(() => {}); }, () => {});
      r = await Promise.race([pending, timeout]);
    } catch (e) {
      if (e.name === 'AbortError' || e.name === 'TimeoutError') throw e;
      const err = new Error(describeError(e, null));
      err.cause = e;
      throw err;
    } finally { clearTimeout(timer); }
    if (!r.body) return r;
    const rawHeaders = [];
    r.headers.forEach((v, k) => { rawHeaders.push(k, v); });
    if (typeof r.headers.getSetCookie === 'function') {
      for (const sc of r.headers.getSetCookie()) rawHeaders.push('set-cookie', sc);
    }
    // 正文空闲超时：长时间无数据销毁流，不挂连接
    let idleTimer = null;
    const idle = new Transform({
      transform(chunk, enc, cb) {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          const e = new Error('响应正文超时（' + Math.round(limit / 1000) + ' 秒无数据）');
          e.code = 'ETIMEDOUT';
          idle.destroy(e);
        }, limit);
        if (idleTimer.unref) idleTimer.unref();
        cb(null, chunk);
      },
      flush(cb) { clearTimeout(idleTimer); cb(); }
    });
    idleTimer = setTimeout(() => {
      const e = new Error('响应正文超时（' + Math.round(limit / 1000) + ' 秒无数据）');
      e.code = 'ETIMEDOUT';
      idle.destroy(e);
    }, limit);
    if (idleTimer.unref) idleTimer.unref();
    const bodyStream = Readable.fromWeb(r.body);
    bodyStream.on('error', e => idle.destroy(e));
    return new ProxyResponse({
      status: r.status, statusText: r.statusText, headers: rawHeaders,
      stream: bodyStream.pipe(idle), url: r.url || url.href, redirected: r.redirected,
      maxBytes: maxBytes || DEFAULT_MAX_BYTES
    });
  }
  bodyToBuffer(opts.body); // 手动隧道路径提前校验请求体类型，明确抛错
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
    if (isPrivateHost(current.hostname) && proxy) {
      return proxyFetch(current.href, { ...opts, method, body, headers, proxy: false });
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
  const stage = e && e.stage;
  if (e && e.code === 'PROXY_AUTH') {
    return { category: 'auth', verdict: '隧道被拒（需要账号密码）',
      hint: '代理需要账号密码或账号密码错误，请在代理地址里带上账号密码，如 '
        + (proxy.isSocks ? 'socks5' : 'http') + '://账号:密码@' + proxy.host + ':' + proxy.port };
  }
  if (stage === 'greeting' || (e && e.code === 'PROXY_BAD_RESPONSE')) {
    return { category: 'protocol', verdict: '协议不对（问候无响应）',
      hint: '端口通但 SOCKS5 问候无响应：多半协议写错（该端口不是 SOCKS5），试把地址改成 http://'
        + proxy.host + ':' + proxy.port + ' 再测；v2rayA 默认 20171 是 SOCKS5、20172 是 HTTP' };
  }
  if (/拒绝连接目标|HTTP \d{3}|SOCKS5 代理拒绝/.test(msg)) {
    return { category: 'tunnel-rejected', verdict: '隧道被拒',
      hint: '代理本身通，但拒绝连目标：多半是代理规则拦截或上游节点不可达，请在代理软件检查规则/换节点' };
  }
  if (stage === 'connect' || stage === 'reply') {
    return { category: 'upstream', verdict: '握手通、连接目标失败（上游/规则问题）',
      hint: '问候与认证已通，卡在连接目标：代理上游节点不通或规则拦截该域名，请在代理软件换节点、'
        + '把目标域名设为走代理（或切全局模式）再测' };
  }
  if (stage === 'tls' || stage === 'http') {
    return { category: 'upstream', verdict: '隧道通、TLS/HTTP 失败（上游问题）',
      hint: '隧道已打通但 TLS/HTTP 被重置或超时：上游节点对该域名不通，请换节点或检查代理规则' };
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

/** 隧道之上做真实 TLS + HTTP GET，拿到状态码才算通（opts.tls=false 仅供自检 mock） */
function tlsHttpProbe(tunnelSocket, host, path, opts) {
  const o = opts || {};
  const timeoutMs = o.timeoutMs || 15000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let stage = o.tls === false ? 'http' : 'tls';
    const fail = e => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (!e.stage) e.stage = stage;
      try { tunnelSocket.destroy(); } catch {}
      reject(e);
    };
    const timer = setTimeout(() => {
      const e = new Error('在「' + (SOCKS_STAGE_TEXT[stage] || stage) + '」阶段超时（' + Math.round(timeoutMs / 1000) + ' 秒）');
      e.stage = stage; e.timedOut = true;
      fail(e);
    }, timeoutMs);
    const sendHttp = sock => {
      stage = 'http';
      let buf = '';
      sock.on('data', chunk => {
        buf += chunk.toString('latin1');
        const m = buf.match(/^HTTP\/\d\.\d (\d{3})/);
        if (m && !settled) {
          settled = true; clearTimeout(timer);
          try { sock.destroy(); } catch {}
          resolve({ status: Number(m[1]) });
        } else if (buf.length > 65536) {
          fail(new Error('HTTP 响应异常'));
        }
      });
      sock.once('error', fail);
      sock.once('close', () => { if (!settled) fail(new Error('连接在 HTTP 响应前被关闭')); });
      sock.write('GET ' + (path || '/') + ' HTTP/1.1\r\nHost: ' + host + '\r\nUser-Agent: ' + BROWSER_UA
        + '\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n');
    };
    if (o.tls === false) return sendHttp(tunnelSocket);
    const tlsSock = tls.connect({ socket: tunnelSocket, servername: host, ALPNProtocols: ['http/1.1'] }, () => sendHttp(tlsSock));
    tlsSock.once('error', e => fail(new Error('TLS 握手失败（' + (CODE_TEXT[e.code] || e.message) + '）')));
  });
}

async function testProxy(proxyInput, opts) {
  const o = opts || {};
  const proxy = typeof proxyInput === 'string' ? parseProxy(proxyInput) : proxyInput;
  const steps = [];
  if (!proxy) {
    return { ok: false, category: 'protocol', verdict: '协议不对（地址格式）',
      steps: [{ name: '解析代理地址', ok: false, ms: 0,
        message: '代理地址格式不对，应如 http://127.0.0.1:7890 或 socks5://127.0.0.1:10808' }],
      message: '代理地址格式不对', hint: '请按 http://主机:端口 或 socks5://主机:端口 填写' };
  }
  const protoName = proxy.isSocks ? 'SOCKS5' : 'HTTP';
  const targets = o.targets || (o.targetHost
    ? [{ label: o.targetHost, host: o.targetHost, port: o.targetPort || 443, path: '/' }]
    : [
      { label: 'TMDB', host: 'api.themoviedb.org', port: 443, path: '/' },
      { label: 'TG t.me', host: 't.me', port: 443, path: '/' }
    ]);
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
      protocol: protoName, host: proxy.host, port: proxy.port, steps,
      message: '端口不通：' + reason,
      hint: '确认代理软件已运行、端口填对；代理在另一台设备时，需在代理软件开启「允许局域网连接」' };
  }
  steps.push({ name: 'TCP 连接代理端口', ok: true, ms: tcp.ms,
    message: proxy.host + ':' + proxy.port + ' 端口通（' + tcp.ms + 'ms）' });
  // ② 每个目标：协议握手（分阶段）+ 真实 TLS + HTTP
  const results = [];
  for (const t of targets) {
    const t0 = Date.now();
    const stageLog = [];
    let fallbackIp = '';
    try {
      const socket = await connectTunnel(proxy, t.host, t.port, null, {
        timeoutMs: o.handshakeTimeoutMs || CONNECT_TIMEOUT_MS,
        lookupFn: o.lookupFn,
        onStage: (st, extra) => {
          if (st === 'fallback-ip') { fallbackIp = extra; stageLog.push('域名失败→IPv4 ' + extra + ' 重试'); }
          else stageLog.push(SOCKS_STAGE_TEXT[st] || st);
        }
      });
      if (!proxy.isSocks) stageLog.push('CONNECT');
      const hsMs = Date.now() - t0;
      const probe = await tlsHttpProbe(socket, t.host, t.path, { tls: o.tls, timeoutMs: o.tlsTimeoutMs });
      const ms = Date.now() - t0;
      steps.push({ name: t.label + ' 握手+TLS+HTTP', ok: true, ms,
        message: t.host + ' 通：' + [...new Set(stageLog)].join('→') + '→TLS→HTTP ' + probe.status
          + '（握手 ' + hsMs + 'ms，总 ' + ms + 'ms）' + (fallbackIp ? '，经 IPv4 回退' : '') });
      results.push({ label: t.label, host: t.host, ok: true, ms, status: probe.status, fallbackIp: fallbackIp || undefined });
    } catch (e) {
      const ms = Date.now() - t0;
      const stageText = SOCKS_STAGE_TEXT[e.stage] || e.stage || '未知';
      steps.push({ name: t.label + ' 握手+TLS+HTTP', ok: false, ms, stage: e.stage || '',
        message: t.host + ' 不通，卡在「' + stageText + '」阶段：'
          + String(e.message || e).replace(/^代理连接失败：/, '') + '（' + ms + 'ms）' });
      results.push({ label: t.label, host: t.host, ok: false, ms, stage: e.stage || '', error: e });
    }
  }
  const okCount = results.filter(r => r.ok).length;
  const base = { proxy: proxy.display, protocol: protoName, host: proxy.host, port: proxy.port,
    steps, targets: results.map(({ error, ...r }) => r) };
  if (okCount === results.length) {
    return { ...base, ok: true, category: 'ok', verdict: '通畅', hint: '',
      message: '代理通畅（' + results.map(r => r.label + ' ' + r.ms + 'ms').join('，') + '）' };
  }
  const firstBad = results.find(r => !r.ok);
  const c = classifyHandshakeError(firstBad.error, proxy);
  if (okCount > 0) {
    return { ...base, ok: false, category: c.category, verdict: '部分通畅（' + firstBad.label + ' 不通）',
      message: results.map(r => r.label + (r.ok ? ' 通' : ' 不通（卡在「' + (SOCKS_STAGE_TEXT[r.stage] || r.stage) + '」）')).join('，'),
      hint: c.hint };
  }
  return { ...base, ok: false, category: c.category, verdict: c.verdict,
    message: c.verdict, hint: c.hint };
}

module.exports = {
  proxyFetch, parseProxy, resolveProxy, envProxy, buildConnectRequest,
  buildSocks5Greeting, buildSocks5ConnectRequest, describeError, currentProxy, BROWSER_UA,
  testProxy, classifyHandshakeError, connectSocks5Tunnel, SOCKS_STAGE_TEXT, CONNECT_TIMEOUT_MS, isPrivateHost, isLocalHost,
  bodyToBuffer
};
