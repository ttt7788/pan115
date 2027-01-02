'use strict';
/**
 * 115 网盘网页接口客户端（webapi.115.com），Cookie 登录态。
 * 只封装本项目需要的：列目录/建目录/分享信息/分享转存/移动/重命名/直链/回收站。
 * 文件与目录 id 是 19 位大整数，全程字符串传递。
 */
const config = require('./config');
const logger = require('./logger');

const BASE = 'https://webapi.115.com';
const REFERER = 'https://115.com/?cid=0&offset=0&tab=&mode=wangpan';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const PAGE_SIZE = 500;
let lastRequestAt = 0;
let paceChain = Promise.resolve();
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function readTextCapped(r, maxBytes) {
  if (!r.body || typeof r.body.getReader !== 'function') {
    const t = await r.text();
    if (t.length > maxBytes) throw makeError('115 接口响应过大', 'TOO_LARGE');
    return t;
  }
  const reader = r.body.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) { await reader.cancel().catch(() => {}); throw makeError('115 接口响应过大', 'TOO_LARGE'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function makeError(message, code, extra) {
  const e = new Error(message);
  e.code = code || 'NETWORK';
  Object.assign(e, extra || {});
  return e;
}

const ERRNO_TEXT = {
  99: '115 登录已失效，请更新 Cookie', 990001: '115 登录超时，请重新登录后更新 Cookie',
  911: '115 需要安全验证，请在浏览器打开 115 完成验证后重试',
  20009: '目标目录不存在', 20013: '文件夹不存在或已删除', 20018: '文件不存在或已删除',
  20014: '同名文件（夹）已存在', 4100008: '分享提取码错误',
  4100010: '分享链接不存在或已被取消', 4100026: '分享链接不存在或已被删除',
  4100030: '接收文件过多', 50028: '文件过大', 50038: '文件含违规内容无法下载'
};
const DEAD_ERRNOS = new Set([4100008, 4100010, 4100026, 50038]);

function cookieHeader(acct) {
  const raw = String((acct && acct.cookie) || '');
  const out = {};
  const re = /(UID|CID|SEID|KID)\s*=\s*([^;\s,，]+)/gi;
  let m;
  while ((m = re.exec(raw))) out[m[1].toUpperCase()] = m[2];
  if (!out.UID || !out.CID || !out.SEID) throw makeError('115 未登录或 Cookie 不完整（需 UID/CID/SEID），请在设置页扫码登录', 'BAD_COOKIE');
  return ['UID', 'CID', 'SEID', 'KID'].filter(k => out[k]).map(k => k + '=' + out[k]).join('; ');
}

const AUTH_ERRNOS = new Set([99, 990001, 911]);

async function callOnce(pathname, acct, { method = 'GET', query = null, form = null, headers = {}, timeout = 25000, base = BASE } = {}) {
  const u = new URL(base + pathname);
  if (query) for (const [k, v] of Object.entries(query)) if (v != null) u.searchParams.set(k, String(v));
  const h = { 'User-Agent': UA, Referer: REFERER, Accept: 'application/json, text/plain, */*', Cookie: cookieHeader(acct), ...headers };
  let body;
  if (form) { body = new URLSearchParams(form).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8'; }
  // 节流串行化：并发请求也保持间隔，避免打爆 115 接口
  paceChain = paceChain.then(async () => {
    const wait = 350 - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  });
  await paceChain;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  let text;
  try {
    const r = await fetch(u, { method, headers: h, body, redirect: 'manual', signal: ctl.signal });
    text = await readTextCapped(r, 16 * 1024 * 1024);
  } catch (e) {
    if (e.code) throw e;
    throw makeError(e.name === 'AbortError' ? '115 请求超时' : '115 网络请求失败：' + e.message, 'NETWORK');
  } finally { clearTimeout(timer); }
  let j = null;
  try { j = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!j) throw makeError('115 接口返回无法解析', 'BAD_RESPONSE');
  if (j.state === false || (j.errno != null && Number(j.errno) !== 0 && j.state !== true)) {
    const errno = j.errno != null ? Number(j.errno) : Number(j.msg_code || j.code || 0);
    const raw = j.errMsg || j.error || j.message || j.msg || '';
    const err = makeError(ERRNO_TEXT[errno] || raw || ('115 接口错误（码 ' + errno + '）'), 'ERR_' + (errno || 'UNKNOWN'), { errno, dead: DEAD_ERRNOS.has(errno) });
    // 50028 文件过大是预期回退（改走 /files/video 取直链），播放时每段请求都会触发，不刷警告日志
    if (errno !== 50028) logger.warn('pan115', '115 接口错误 ' + pathname + '：' + err.message + '（errno=' + errno + '，端 ' + (acct.label || acct.app || '') + '）');
    throw err;
  }
  return j;
}

/**
 * 多端只是让账号同时在线：自动用任意在线端（最近验证在线的优先），
 * 某端登录失效时标记离线并自动换另一个在线端重试，不需要用户分配用途。
 * opts.accountId 指定账号时只用该端（刷新状态用）。
 */
async function call(pathname, opts = {}) {
  return (await callWithAccount(pathname, opts)).j;
}
/** 同 call，但返回实际使用的登录端（离线 sign/time 必须与后续请求同端） */
async function callWithAccount(pathname, opts = {}) {
  const accounts = config.orderPan115Accounts(config.pan115Accounts());
  const list = opts.accountId ? accounts.filter(a => a.id === opts.accountId) : accounts;
  if (!list.length) throw makeError('115 未登录，请在设置页扫码登录', 'BAD_COOKIE');
  let lastErr = null;
  for (const acct of list) {
    try {
      let j;
      try { j = await callOnce(pathname, acct, opts); }
      catch (e) {
        // 幂等 GET 网络抖动重试一次；POST（转存/移动/改名）不重试防重复执行
        if ((opts.method || 'GET') === 'GET' && e.code === 'NETWORK') { await sleep(800); j = await callOnce(pathname, acct, opts); }
        else throw e;
      }
      config.markPan115Account(acct.id, true);
      return { j, accountId: acct.id };
    } catch (e) {
      lastErr = e;
      const authFail = e.code === 'BAD_COOKIE' || AUTH_ERRNOS.has(Number(e.errno));
      if (!authFail) throw e;
      config.markPan115Account(acct.id, false);
      logger.warn('pan115', '115 登录端已失效（' + (acct.label || acct.app || '') + '），自动换另一个在线端重试');
      // 继续换下一个在线端重试
    }
  }
  throw lastErr || makeError('115 全部登录端均已失效，请重新扫码登录', 'BAD_COOKIE');
}

function normEntry(it) {
  const fid = it.fid ?? it.file_id ?? it.id;
  const hasFid = fid != null && String(fid) !== '' && String(fid) !== '0';
  const isDir = it.is_dir === true || it.is_dir === 1 || (!hasFid && it.cid != null && String(it.cid) !== '');
  const rawId = isDir ? it.cid : fid;
  return {
    id: rawId == null ? '0' : String(rawId),
    parentId: String(it.pid ?? it.cid ?? 0),
    name: String(it.n ?? it.name ?? it.file_name ?? ''),
    isDir,
    size: Number(it.s ?? it.size ?? 0) || 0,
    pickcode: String(it.pc ?? it.pick_code ?? it.pickcode ?? ''),
    sha1: String(it.sha ?? it.sha1 ?? '')
  };
}

async function listDir(cid, { limit = 0 } = {}) {
  const all = [];
  let offset = 0, count = 0;
  const dirId = String(cid == null ? 0 : cid) || '0';
  for (let page = 0; page < 100; page++) {
    const j = await call('/files', { query: { aid: 1, cid: dirId, offset, limit: PAGE_SIZE, show_dir: 1, fc_mix: 1, o: 'user_ptime', asc: 1, cur: 1 } });
    const rows = Array.isArray(j.data) ? j.data : [];
    count = Number(j.count) || rows.length;
    for (const it of rows) all.push(normEntry(it));
    offset += rows.length;
    if (!rows.length || offset >= count) break;
    if (limit && all.length >= limit) break;
  }
  return { count, list: limit ? all.slice(0, limit) : all };
}

/**
 * 递归列出目录下全部文件（有界）：文件数、目录数、深度都有上限，
 * 目录去重防环/重复展开；触顶时记警告并截断，不无限拉取打爆接口。
 */
async function listRecursive(cid, maxFiles = 2000, opts = {}) {
  const maxDirs = Number(opts.maxDirs) > 0 ? Number(opts.maxDirs) : 1000;
  const maxDepth = Number(opts.maxDepth) > 0 ? Number(opts.maxDepth) : 12;
  const out = [];
  const seenFiles = new Set();
  const seenDirs = new Set([String(cid)]);
  const queue = [{ id: String(cid), depth: 0, relPath: '' }];
  let dirsVisited = 0;
  let truncated = '';
  while (queue.length && out.length < maxFiles) {
    if (dirsVisited >= maxDirs) { truncated = '目录数超过上限 ' + maxDirs; break; }
    const { id: dir, depth, relPath } = queue.shift();
    dirsVisited++;
    const { list } = await listDir(dir);
    for (const e of list) {
      if (e.isDir) {
        if (depth + 1 > maxDepth) { truncated = truncated || '目录深度超过上限 ' + maxDepth; continue; }
        if (seenDirs.has(e.id)) continue;
        seenDirs.add(e.id);
        // 保留相对路径：多季包靠 Season 文件夹分季，文件本身常只标集数
        queue.push({ id: e.id, depth: depth + 1, relPath: relPath ? relPath + '/' + e.name : e.name });
      } else if (!seenFiles.has(e.id)) {
        seenFiles.add(e.id);
        out.push({ ...e, relPath });
        if (out.length >= maxFiles) { truncated = truncated || '文件数超过上限 ' + maxFiles; break; }
      }
    }
  }
  if (truncated) logger.warn('pan115', '递归列目录已截断（' + truncated + '），已列 ' + dirsVisited + ' 个目录、' + out.length + ' 个文件');
  return out;
}

async function mkdir(pid, name) {
  try {
    const j = await call('/files/add', { method: 'POST', form: { pid: String(pid || 0), cname: name } });
    const raw = j.cid || (Array.isArray(j.data) && j.data[0] && j.data[0].cid);
    if (raw != null && String(raw)) return { id: String(raw), created: true };
  } catch (e) {
    if (e.errno !== 20014 && e.errno !== 20004) throw e;
  }
  const { list } = await listDir(pid);
  const hit = list.find(x => x.isDir && x.name === name);
  if (!hit) throw makeError('创建目录失败：' + name, 'MKDIR_FAILED');
  return { id: hit.id, created: false };
}

async function ensureDir(pid, name) {
  const { list } = await listDir(pid || 0);
  const hit = list.find(x => x.isDir && x.name === name);
  if (hit) return { id: hit.id, created: false };
  return mkdir(pid, name);
}

/** 确保路径存在，如 ensurePath(['115影库','待整理'])，返回末级 cid 与各级 cid */
async function ensurePath(parts) {
  let pid = '0';
  const cids = {};
  for (const part of parts) {
    const r = await ensureDir(pid, part);
    pid = r.id;
    cids[part] = pid;
  }
  return { cid: pid, cids };
}

/** 批量分批执行：去重后逐批尝试，某批失败不放弃其余批次；
 * 全部成功返回计数；有失败抛错并带已成功数与失败 id（partial），调用方据此报告 */
async function batchCall(ids, runBatch) {
  const unique = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean))];
  let done = 0;
  const failedIds = [];
  let firstErr = null;
  for (let i = 0; i < unique.length; i += 100) {
    const batch = unique.slice(i, i + 100);
    try {
      await runBatch(batch);
      done += batch.length;
    } catch (e) {
      if (!firstErr) firstErr = e;
      failedIds.push(...batch);
    }
  }
  return { unique, done, failedIds, firstErr };
}
function partialError(firstErr, done, failedIds, verb) {
  const e = firstErr;
  e.partial = { done, failedIds };
  e.message = verb + '部分成功：已完成 ' + done + ' 个，失败 ' + failedIds.length + ' 个（' + firstErr.message + '）';
  return e;
}

async function move(targetCid, fileIds) {
  const { done, failedIds, firstErr } = await batchCall(fileIds, async batch => {
    const form = { pid: String(targetCid || 0) };
    batch.forEach((id, k) => { form['fid[' + k + ']'] = id; });
    await call('/files/move', { method: 'POST', form });
  });
  if (firstErr) throw partialError(firstErr, done, failedIds, '移动');
  return { moved: done, failed: [] };
}

/** 删除文件请求表单（fid[0]=...），导出供自检 */
function buildDeleteForm(fileIds) {
  const form = {};
  [...new Set((fileIds || []).map(String).filter(Boolean))]
    .forEach((id, k) => { form['fid[' + k + ']'] = id; });
  return form;
}

/** 删除 115 网盘文件（进回收站）；分批 100 个，去重，部分成功信息见 partialError */
async function deleteFiles(fileIds) {
  const { done, failedIds, firstErr } = await batchCall(fileIds, async batch => {
    await call('/files/delete', { method: 'POST', form: buildDeleteForm(batch) });
  });
  if (firstErr) throw partialError(firstErr, done, failedIds, '删除');
  return { deleted: done, failed: [] };
}


/* ------------------------------------------------------------ 回收站
 * 网页接口（参考 p115client recyclebin_list / recyclebin_clean）：
 *   GET  webapi.115.com/rb?aid=7&cid=0&offset=&limit=&o=dtime&asc=0   列表
 *   POST webapi.115.com/rb/secret_del  form{tid=逗号分隔回收站id, password=6位安全密钥}
 *        不传 tid = 清空全部；传 tid = 只彻底删除这些条目。
 * 安全密钥可在 115 设置「账号安全/安全密钥」里关闭校验，关闭后 password 传什么都行。
 */
function normRecycleEntry(it) {
  const raw = it || {};
  const id = raw.id ?? raw.rid ?? raw.tid ?? raw.file_id ?? raw.fid ?? '';
  const isDir = raw.type === '2' || raw.type === 2 || raw.is_dir === true || raw.is_dir === 1;
  return {
    id: String(id),
    name: String(raw.file_name ?? raw.n ?? raw.name ?? ''),
    size: Number(raw.file_size ?? raw.s ?? raw.size ?? 0) || 0,
    isDir,
    // 原父目录（字段名各版本不一，尽量都认；没有则为空，文件夹匹配靠条目本身）
    parentId: String(raw.parent_id ?? raw.pid ?? raw.parent_cid ?? ''),
    parentName: String(raw.parent_name ?? raw.pname ?? ''),
    deletedAt: Number(raw.dtime ?? raw.delete_time ?? 0) || 0
  };
}
function parseRecycleList(j) {
  const rows = Array.isArray(j && j.data) ? j.data : [];
  return {
    count: Number(j && j.count) || rows.length,
    offset: Number(j && j.offset) || 0,
    list: rows.map(normRecycleEntry).filter(x => x.id)
  };
}
async function recycleList({ offset = 0, limit = 1000 } = {}) {
  const j = await call('/rb', {
    query: { aid: 7, cid: 0, offset: Math.max(0, Number(offset) || 0), limit: Math.min(1150, Math.max(1, Number(limit) || 1000)), o: 'dtime', asc: 0 }
  });
  return parseRecycleList(j);
}
/** 拉全部回收站条目（有界分页，默认最多 50000 条） */
async function recycleListAll(maxItems = 50000) {
  const all = [];
  let offset = 0, count = 0;
  for (let page = 0; page < 100; page++) {
    const r = await recycleList({ offset, limit: 1000 });
    count = r.count;
    all.push(...r.list);
    offset += r.list.length;
    if (!r.list.length || offset >= count || all.length >= maxItems) break;
  }
  return { count, list: all.slice(0, maxItems), truncated: count > all.length };
}
/** 安全密钥补齐 6 位（p115client 同款：空/短密码左补 0，如 '' -> '000000'） */
function normalizeSecretPassword(password) {
  return String(password == null ? '' : password).trim().padStart(6, '0');
}
function buildRecycleCleanForm(ids, password) {
  const form = { password: normalizeSecretPassword(password) };
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
  if (list.length) form.tid = list.join(',');
  return form;
}
function recycleCleanError(e) {
  const msg = String((e && e.message) || e || '');
  if (/密码|密钥|password|secret/i.test(msg)) {
    return makeError('115 安全密钥（密码）错误或未通过校验，请在插件设置里检查 6 位安全密钥', 'RB_PASSWORD', { errno: e && e.errno });
  }
  return e;
}
/**
 * 彻底删除回收站条目：ids 为空数组 = 清空全部回收站；传 ids = 只删这些。
 * 分批 1000 条，避免单请求过大。注意不可恢复，调用方必须先二次确认。
 */
async function recycleClean(ids, password) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
  try {
    if (!list.length) {
      await call('/rb/secret_del', { method: 'POST', form: buildRecycleCleanForm([], password) });
      return { cleared: 'all', deleted: 0 };
    }
    for (let i = 0; i < list.length; i += 1000) {
      await call('/rb/secret_del', { method: 'POST', form: buildRecycleCleanForm(list.slice(i, i + 1000), password) });
    }
    return { cleared: 'selected', deleted: list.length };
  } catch (e) { throw recycleCleanError(e); }
}

async function renameMany(pairs) {
  const list = (pairs || []).filter(p => p && p.id && p.name);
  for (let i = 0; i < list.length; i += 100) {
    const form = {};
    for (const p of list.slice(i, i + 100)) form['files_new_name[' + String(p.id) + ']'] = String(p.name);
    await call('/files/batch_rename', { method: 'POST', form });
  }
  return { renamed: list.length };
}

async function getFileInfo(fileId) {
  const j = await call('/files/get_info', { query: { file_id: String(fileId) } });
  const row = Array.isArray(j.data) ? j.data[0] : j.data;
  if (!row) throw makeError('文件不存在或已被删除', 'ENOENT');
  return normEntry(row);
}

function pickUrl(data) {
  if (!data) return '';
  let d = data;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { return /^https?:\/\//i.test(d) ? d : ''; } }
  if (typeof d === 'string') return d;
  if (d && typeof d.url === 'string' && d.url) return d.url;
  if (d && typeof d === 'object') {
    for (const v of Object.values(d)) {
      if (typeof v === 'string' && /^https?:\/\//i.test(v)) return v;
      if (v && typeof v === 'object' && typeof v.url === 'string') return v.url;
    }
  }
  return '';
}

/** 直链与请求 UA 绑定，播放时传播放器 UA */
async function downloadUrl(pickcode, userAgent) {
  const headers = userAgent ? { 'User-Agent': userAgent } : {};
  try {
    const j = await call('/files/download', { query: { pickcode, _: Date.now() }, headers });
    const url = pickUrl(j.data);
    if (!url) throw makeError('115 未返回下载链接', 'NO_URL');
    return url;
  } catch (e) {
    if (Number(e.errno) !== 50028) throw e;
    const v = await call('/files/video', { query: { pickcode, local: 1 }, headers });
    const url = String(v.origin_file_url || v.download_url || '');
    if (!url) throw e;
    return url;
  }
}

async function shareInfo(shareCode, receiveCode) {
  const j = await call('/share/snap', { query: { share_code: shareCode, receive_code: receiveCode || '', limit: 1 } });
  const d = j.data || {};
  return {
    title: String((d.share_info && (d.share_info.share_title || d.share_info.title)) || ''),
    fileCount: Number(d.share_info && d.share_info.file_count) || 0,
    list: Array.isArray(d.list) ? d.list.map(normEntry) : []
  };
}

async function shareList(shareCode, receiveCode, cid = 0) {
  const all = [];
  let offset = 0, count = 0;
  for (let page = 0; page < 100; page++) {
    const j = await call('/share/snap', {
      query: { share_code: shareCode, receive_code: receiveCode || '', cid: String(cid || 0), offset, limit: PAGE_SIZE, o: 'file_name', asc: 1, fc_mix: 1, show_dir: 1 }
    });
    const d = j.data || {};
    const rows = Array.isArray(d.list) ? d.list : [];
    count = Number(d.count) || rows.length;
    for (const it of rows) all.push(normEntry(it));
    offset += rows.length;
    if (!rows.length || offset >= count) break;
  }
  return { count, list: all };
}

async function shareReceive(shareCode, receiveCode, fileIds, targetCid) {
  const ids = (Array.isArray(fileIds) ? fileIds : [fileIds]).map(String).join(',');
  await call('/share/receive', {
    method: 'POST',
    form: { share_code: shareCode, receive_code: receiveCode || '', file_id: ids, cid: String(targetCid || 0) }
  });
  return { ok: true };
}

async function me(accountId) {
  const j = await call('/files', { query: { aid: 1, cid: 0, offset: 0, limit: 1, show_dir: 1 }, accountId });
  return { ok: true, rootCount: Number(j.count) || 0 };
}

/** 刷新某个端的在线状态 */
async function checkAccount(accountId) {
  try {
    await me(accountId);
    return { id: accountId, online: true };
  } catch (e) {
    return { id: accountId, online: false, error: e.message };
  }
}

/* ------------------------------------------------------------ 扫码登录 / 多端登录
 * 115 按「设备类型（app / ssoent）」分别维护登录态，不同端互不冲突：
 *   1. GET  qrcodeapi.115.com/api/1.0/web/1.0/token/        → {uid,time,sign}
 *   2. GET  qrcodeapi.115.com/get/status/?uid=&time=&sign=   → status 0等待/1已扫待确认/2已确认/-1过期/-2取消
 *   3. POST qrcodeapi.115.com/app/1.0/<app>/1.0/login/qrcode/ form account=<uid> → cookie{UID,CID,SEID,KID}
 * 二维码图片：qrcodeapi.115.com/api/1.0/web/1.0/qrcode?uid=<uid>
 */
const QR_BASE = 'https://qrcodeapi.115.com';
const PASSPORT_BASE = 'https://passportapi.115.com';
const DEFAULT_QR_APP = 'alipaymini';
const QR_STATUS_TEXT = { 0: '等待扫码', 1: '已扫码，请在手机上确认登录', 2: '已确认登录', '-1': '二维码已过期', '-2': '已取消登录' };
const QR_APPS = {
  web: '115生活_网页端', ios: '115生活_苹果端', '115ios': '115_苹果端',
  android: '115生活_安卓端', '115android': '115_安卓端', ipad: '115生活_苹果平板端',
  '115ipad': '115_苹果平板端', tv: '115生活_安卓电视端', apple_tv: '115生活_苹果电视端',
  qandroid: '115管理_安卓端', qios: '115管理_苹果端', qipad: '115管理_苹果平板端',
  os_windows: '115生活_Windows端', os_mac: '115生活_macOS端', os_linux: '115生活_Linux端',
  wechatmini: '115生活_微信小程序端', alipaymini: '115生活_支付宝小程序', harmony: '115_鸿蒙端'
};
function qrApps() { return Object.entries(QR_APPS).map(([id, label]) => ({ id, label })); }
function appLabel(app) { return QR_APPS[app] || (app === 'manual' ? '手动 Cookie' : String(app || '')); }
function qrcodeImageUrl(uid) { return QR_BASE + '/api/1.0/web/1.0/qrcode?uid=' + encodeURIComponent(String(uid || '')); }

async function qrCall(url, { method = 'GET', form = null, timeout = 20000 } = {}) {
  const h = { 'User-Agent': UA, Referer: 'https://115.com/', Accept: 'application/json, text/plain, */*' };
  let body;
  if (form) { body = new URLSearchParams(form).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8'; }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  let text;
  try {
    const r = await fetch(url, { method, headers: h, body, signal: ctl.signal });
    text = await readTextCapped(r, 1024 * 1024);
  } catch (e) {
    throw makeError(e.name === 'AbortError' ? '115 扫码接口超时' : '115 扫码接口请求失败：' + e.message, 'NETWORK');
  } finally { clearTimeout(timer); }
  let j = null;
  try { j = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!j) throw makeError('115 扫码接口返回无法解析', 'BAD_RESPONSE');
  if (j.state === false || Number(j.state) === 0) {
    throw makeError(String(j.message || j.error || j.msg || '115 扫码接口返回错误'), 'QR_ERR');
  }
  return j;
}

async function qrcodeToken() {
  const j = await qrCall(QR_BASE + '/api/1.0/web/1.0/token/');
  const d = j.data || {};
  if (!d.uid) throw makeError('115 未返回二维码 uid', 'QR_NO_TOKEN');
  return { uid: String(d.uid), time: Number(d.time) || 0, sign: String(d.sign || ''), imageUrl: qrcodeImageUrl(d.uid) };
}

async function qrcodeStatus(token) {
  const u = new URL(QR_BASE + '/get/status/');
  u.searchParams.set('uid', String(token.uid || ''));
  u.searchParams.set('time', String(token.time || 0));
  u.searchParams.set('sign', String(token.sign || ''));
  u.searchParams.set('_', String(Date.now()));
  const j = await qrCall(u.toString(), { timeout: 25000 });
  const d = j.data || j;
  const status = Number(d.status);
  return { status: Number.isFinite(status) ? status : -99, text: QR_STATUS_TEXT[status] || ('扫码状态 ' + status) };
}

function credentialOf(j) {
  const d = (j && j.data) || {};
  const c = d.cookie || d.Credential || d.credential || d;
  const src = (c.UID || c.CID || c.SEID) ? c : d;
  const ck = {
    UID: String(src.UID || src.uid || ''), CID: String(src.CID || src.cid || ''),
    SEID: String(src.SEID || src.seid || ''), KID: String(src.KID || src.kid || '')
  };
  if (!ck.UID || !ck.CID || !ck.SEID) throw makeError('扫码成功但 115 未返回完整登录凭据（UID/CID/SEID）', 'QR_NO_CREDENTIAL');
  return {
    cookie: ['UID', 'CID', 'SEID', 'KID'].filter(k => ck[k]).map(k => k + '=' + ck[k]).join('; '),
    userId: String(d.user_id || d.userID || ck.UID || ''),
    userName: String(d.user_name || d.userName || '')
  };
}

async function qrcodeLogin(uid, app) {
  const use = QR_APPS[app] ? app : DEFAULT_QR_APP;
  const form = { account: String(uid), app: use };
  let last = null;
  for (const url of [
    QR_BASE + '/app/1.0/' + use + '/1.0/login/qrcode/',
    PASSPORT_BASE + '/app/1.0/' + use + '/1.0/login/qrcode'
  ]) {
    try { return { ...credentialOf(await qrCall(url, { method: 'POST', form })), app: use }; }
    catch (e) { last = e; }
  }
  throw last || makeError('扫码登录失败', 'QR_LOGIN_FAILED');
}


/* ------------------------------------------------------------ 离线下载（磁力推送）
 * 网页接口：GET 115.com/?ct=offline&ac=space → sign/time
 * POST 115.com/web/lixian/?ct=lixian&ac=add_task_url form{url,wp_path_id,sign,time}
 * GET 115.com/web/lixian/?ct=lixian&ac=task_lists&page=1&sign=&time= 查任务
 */
const OFFLINE_BASE = 'https://115.com';
const OFFLINE_ERRNO_TEXT = {
  10008: '115 离线下载配额不足或任务数已达上限',
  10004: '磁力链接无效或已被 115 拦截',
  911: '115 需要安全验证，请在浏览器打开 115 完成验证后重试'
};
function offlineErrorText(errno, raw) {
  if (OFFLINE_ERRNO_TEXT[errno]) return OFFLINE_ERRNO_TEXT[errno];
  const msg = String(raw || '');
  if (/已存在|exist/i.test(msg)) return '该离线任务已存在';
  if (/配额|quota|上限|limit/i.test(msg)) return '115 离线下载配额不足或任务数已达上限';
  if (/无效|invalid|magnet|链接/i.test(msg)) return '磁力链接无效或已被 115 拦截';
  // 原始消息可能回显磁力链接，截断并去掉 magnet 串
  const clean = msg.replace(/magnet:\?[^\s"']+/gi, '磁力链接').slice(0, 120);
  return clean || ('115 离线下载失败（码 ' + (errno || '未知') + '）');
}
function parseOfflineSpace(j) {
  const d = (j && (j.data || j)) || {};
  const sign = String(d.sign || (j && j.sign) || '');
  const time = Number(d.time || (j && j.time) || 0);
  if (!sign || !time) throw makeError('115 离线接口未返回 sign/time，登录可能已失效', 'OFFLINE_NO_SIGN');
  return { sign, time };
}
function buildOfflineAddForm(magnet, wpPathId, sign, time) {
  return { url: String(magnet), wp_path_id: String(wpPathId || 0), sign: String(sign), time: String(time) };
}
async function offlineSpace() {
  const { j, accountId } = await callWithAccount('/?ct=offline&ac=space', { base: OFFLINE_BASE });
  return { ...parseOfflineSpace(j), accountId };
}
const isAuthError = e => e && (e.code === 'BAD_COOKIE' || AUTH_ERRNOS.has(Number(e.errno)));
async function offlineAddTask(magnet, wpPathId) {
  // sign/time 与添加请求必须同一登录端：固定 accountId；该端失效则整轮重取 sign 再试一次
  for (let attempt = 0; attempt < 2; attempt++) {
    const { sign, time, accountId } = await offlineSpace();
    let j;
    try {
      j = await call('/web/lixian/?ct=lixian&ac=add_task_url', {
        method: 'POST', base: OFFLINE_BASE, accountId,
        form: buildOfflineAddForm(magnet, wpPathId, sign, time)
      });
    } catch (e) {
      if (isAuthError(e) && attempt === 0) continue;
      throw makeError(offlineErrorText(Number(e.errno) || 0, e.message), e.code || 'OFFLINE_FAILED', { errno: e.errno });
    }
    const d = j.data || j;
    return {
      ok: true,
      infoHash: String(d.info_hash || d.hash || '').toLowerCase(),
      name: String(d.name || d.file_name || ''),
      taskId: String(d.task_id || d.id || '')
    };
  }
  throw makeError('115 登录已失效，请重新扫码登录', 'BAD_COOKIE');
}
function parseOfflineTaskList(j) {
  const d = (j && (j.data || j)) || {};
  const rows = Array.isArray(d) ? d : (Array.isArray(d.tasks) ? d.tasks : Array.isArray(d.list) ? d.list : []);
  return rows.map(t => ({
    infoHash: String(t.info_hash || t.hash || '').toLowerCase(),
    name: String(t.name || t.file_name || ''),
    percent: Number(t.percentDone ?? t.percent ?? t.progress ?? 0) || 0,
    status: Number(t.status ?? -1),
    size: Number(t.size || 0) || 0,
    fileId: String(t.file_id || t.fid || ''),
    wpPathId: String(t.wp_path_id || '')
  }));
}
async function offlineTaskList() {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { sign, time, accountId } = await offlineSpace();
    try {
      const j = await call('/web/lixian/?ct=lixian&ac=task_lists', {
        base: OFFLINE_BASE, accountId, query: { page: 1, sign, time }
      });
      return parseOfflineTaskList(j);
    } catch (e) {
      if (isAuthError(e) && attempt === 0) continue;
      throw e;
    }
  }
  throw makeError('115 登录已失效，请重新扫码登录', 'BAD_COOKIE');
}
/** 任务是否完成：status 2 为完成（115 约定），或进度 100 */
function offlineTaskDone(t) { return !!t && (t.status === 2 || t.percent >= 100); }
function offlineTaskFailed(t) { return !!t && (t.status === -1 || t.status === 3); }

module.exports = {
  UA,
  listDir, listRecursive, mkdir, ensureDir, ensurePath, move, renameMany, deleteFiles, buildDeleteForm,
  getFileInfo, downloadUrl, recycleList, recycleListAll, recycleClean, normRecycleEntry, parseRecycleList, buildRecycleCleanForm, normalizeSecretPassword, recycleCleanError, shareInfo, shareList, shareReceive, me, checkAccount, normEntry, DEAD_ERRNOS, AUTH_ERRNOS,
  offlineAddTask, offlineTaskList, offlineSpace, parseOfflineSpace, buildOfflineAddForm, parseOfflineTaskList, offlineTaskDone, offlineTaskFailed, offlineErrorText,
  QR_APPS, DEFAULT_QR_APP, qrApps, appLabel, qrcodeImageUrl, qrcodeToken, qrcodeStatus, qrcodeLogin, credentialOf
};
