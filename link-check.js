'use strict';
/**
 * 115 分享链接展示前检测：分享存在、提取码正确、含视频文件。
 * - 确凿失效（分享不存在/取消/删除、提取码错误、违规、分享内无视频）→ 标坏链入库，展示直接屏蔽；
 * - 临时错误（网络/超时/登录失效/接口异常）→ unknown，不屏蔽，页面标注「未确认」；
 * - 结果缓存进 resources.checked_at/check_state，有效期内不重复请求；
 * - 同分享去重、并发限速（115 接口本身还有节流串行）。
 */
const config = require('./config');
const db = require('./db');
const pan = require('./pan115');
const organize = require('./organize');
const logger = require('./logger');

const DEAD_ERRNOS = new Set([4100008, 4100010, 4100026, 50038]);
const UNKNOWN_RETRY_MS = 30 * 60 * 1000; // 未确认的半小时内不重复检测
const MAX_CHECK_PER_CALL = 40;

function ttlMs() {
  const h = Math.min(720, Math.max(1, Number(config.get().linkCheckHours) || 24));
  return h * 3600 * 1000;
}
function needsCheck(r, force) {
  if (!r || r.dead || !r.shareCode) return false;
  if (force) return true;
  const age = Date.now() - (r.checkedAt || 0);
  if (r.checkState === 'ok') return age > ttlMs();
  if (r.checkState === 'unknown') return age > UNKNOWN_RETRY_MS;
  return true;
}

/** 在分享内有界查找视频：顶层 + 最多展开 10 个文件夹（深度 3），找到即停 */
async function shareHasVideo(shareCode, receiveCode, topList) {
  const queue = [{ list: topList, depth: 0 }];
  let dirs = 0;
  let sawFile = false;
  let sawFileWithExt = false;
  let truncated = false;
  while (queue.length) {
    const { list, depth } = queue.shift();
    for (const e of list) {
      if (!e.isDir) {
        sawFile = true;
        if (/\.[A-Za-z0-9]{2,5}$/.test(e.name || '')) sawFileWithExt = true;
        if (organize.isVideo(e.name)) return { hasVideo: true, sawFile, sawFileWithExt, truncated };
      }
    }
    for (const e of list) {
      if (!e.isDir) continue;
      if (depth >= 3 || dirs >= 10) { truncated = true; continue; }
      dirs++;
      const sub = await pan.shareList(shareCode, receiveCode, e.id);
      queue.push({ list: sub.list, depth: depth + 1 });
    }
  }
  return { hasVideo: false, sawFile, sawFileWithExt, truncated };
}

/** 检测一条分享，返回 { state:'ok'|'dead'|'unknown', reason }，不写库 */
async function checkOne(resource) {
  let top;
  try {
    top = await pan.shareList(resource.shareCode, resource.receiveCode, 0);
  } catch (e) {
    const errno = Number(e && e.errno) || 0;
    if (DEAD_ERRNOS.has(errno)) return { state: 'dead', reason: e.message };
    return { state: 'unknown', reason: '暂时无法确认：' + e.message };
  }
  if (!top.list.length) return { state: 'dead', reason: '分享内无文件' };
  try {
    const r = await shareHasVideo(resource.shareCode, resource.receiveCode, top.list);
    if (r.hasVideo) return { state: 'ok', reason: '已检测可用' };
    if (r.truncated) return { state: 'unknown', reason: '分享目录较多，未确认是否含视频' };
    if (!r.sawFileWithExt) return { state: 'unknown', reason: '未确认分享内是否含视频' };
    return { state: 'dead', reason: '分享内无视频文件' };
  } catch (e) {
    const errno = Number(e && e.errno) || 0;
    if (DEAD_ERRNOS.has(errno)) return { state: 'dead', reason: e.message };
    return { state: 'unknown', reason: '暂时无法确认：' + e.message };
  }
}

/**
 * 批量检测资源列表（原地更新 dead/checkState 字段并写库）。
 * opts: { force, limit, title }；返回 { checked, dead, unknown, skipped }
 */
async function checkResources(list, opts = {}) {
  const out = { checked: 0, dead: 0, unknown: 0, skipped: 0 };
  if (config.get().linkCheckEnabled === false) return out;
  const targets = (list || []).filter(r => needsCheck(r, opts.force));
  out.skipped = Math.max(0, targets.length - (opts.limit || MAX_CHECK_PER_CALL));
  const limited = targets.slice(0, opts.limit || MAX_CHECK_PER_CALL);
  // 同分享去重：只请求一次，结果应用到全部同分享资源
  const byShare = new Map();
  for (const r of limited) {
    const key = r.shareCode + '|' + (r.receiveCode || '');
    if (!byShare.has(key)) byShare.set(key, []);
    byShare.get(key).push(r);
  }
  const jobs = [...byShare.values()];
  let idx = 0;
  async function worker() {
    while (idx < jobs.length) {
      const group = jobs[idx++];
      const result = await checkOne(group[0]);
      out.checked++;
      if (result.state === 'dead') out.dead += group.length;
      if (result.state === 'unknown') out.unknown += group.length;
      for (const r of group) {
        r.checkState = result.state;
        r.checkReason = result.reason;
        r.checkedAt = Date.now();
        if (result.state === 'dead') { r.dead = true; r.deadReason = result.reason; }
        if (r.id) { try { db.setResourceCheck(r.id, result.state, result.reason); } catch { /* 写库失败不阻塞展示 */ } }
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]); // 并发 3，115 接口另有节流
  if (out.checked) {
    logger.info('search', '链接检测' + (opts.title ? '《' + opts.title + '》' : '')
      + '：检测 ' + out.checked + ' 条，失效屏蔽 ' + out.dead + ' 条，未确认 ' + out.unknown + ' 条'
      + (out.skipped ? '，超出单次上限暂未检测 ' + out.skipped + ' 条' : ''));
  }
  return out;
}

module.exports = { checkResources, checkOne, needsCheck, shareHasVideo, DEAD_ERRNOS };
