'use strict';
/** 磁力推送 115 离线下载：推送到待整理订阅子目录，后台轮询完成后触发整理。 */
const db = require('./db');
const pan = require('./pan115');
const pipeline = require('./pipeline');
const search = require('./search');
const logger = require('./logger');

const tasks = new Map(); // hash -> {hash,titleId,titleName,name,status,percent,startedAt,error}
const POLL_MS = 30000;
const TIMEOUT_MS = 30 * 60 * 1000;

function publicTask(t) {
  if (!t) return null;
  return {
    hash: t.hash.slice(0, 8), titleId: t.titleId, title: t.titleName, name: t.name,
    status: t.status, percent: t.percent, startedAt: t.startedAt, error: t.error || ''
  };
}

async function pushOffline({ magnet, titleId, origin }) {
  const hash = search.magnetHash(magnet);
  if (!search.isMagnet(magnet) || !hash) throw new Error('磁力链接无效');
  const title = db.getTitle(titleId);
  if (!title) throw new Error('条目不在本地库，请先打开详情页');
  const existing = tasks.get(hash);
  if (existing && existing.status === 'downloading') {
    return { ...publicTask(existing), already: true, message: '该磁力已在离线下载中' };
  }
  const sub = db.createSubscription(titleId);
  const dirs = await pipeline.ensureDirs();
  const workDir = await pan.ensureDir(dirs.pending, 'sub-' + sub.id + '-offline-' + hash.slice(0, 8));
  const name = search.magnetName(magnet) || title.title;
  logger.info('transfer', '推送磁力离线下载：《' + title.title + '》hash ' + hash.slice(0, 8) + '… → 待整理');
  const r = await pan.offlineAddTask(magnet, workDir.id);
  const task = {
    hash, titleId, titleName: title.title, name: r.name || name,
    status: 'downloading', percent: 0, startedAt: Date.now(), error: ''
  };
  tasks.set(hash, task);
  const detail = (db.getSubscription(titleId) || sub).detail || {};
  detail.offline = { hash: hash.slice(0, 8), name: task.name, at: Date.now(), status: 'downloading' };
  detail.events = [...(detail.events || []), { at: Date.now(), msg: '磁力已推送 115 离线下载，等待完成' }].slice(-80);
  db.updateSubscription(sub.id, 'transferring', detail);
  logger.info('transfer', '离线任务已创建：《' + title.title + '》' + task.name);
  poll(task, origin).catch(e => logger.warn('transfer', '离线轮询异常：' + e.message));
  return { ...publicTask(task), message: '已推送 115 离线下载，完成后自动整理生成 STRM' };
}

async function poll(task, origin) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, POLL_MS));
    let list;
    try { list = await pan.offlineTaskList(); }
    catch (e) { logger.warn('transfer', '离线任务查询失败（稍后重试）：' + e.message); continue; }
    const hit = list.find(t => t.infoHash === task.hash)
      || list.find(t => t.name && task.name && t.name === task.name);
    if (!hit) continue; // 任务列表可能延迟或已清理，继续等到超时
    task.percent = hit.percent;
    if (pan.offlineTaskFailed(hit)) {
      task.status = 'failed'; task.error = '115 离线下载失败';
      logger.warn('transfer', '离线下载失败：《' + task.titleName + '》' + task.name);
      return;
    }
    if (pan.offlineTaskDone(hit)) {
      task.status = 'done'; task.percent = 100;
      logger.info('transfer', '离线下载完成：《' + task.titleName + '》，开始自动整理');
      try {
        const r = await pipeline.organizePending(origin);
        logger.info('organize', '离线完成整理结果：' + JSON.stringify((r.results || []).map(x => x.title + ':' + x.result)));
      } catch (e) {
        logger.warn('organize', '离线完成自动整理失败，可在整理页手动整理：' + e.message);
      }
      return;
    }
  }
  task.status = 'timeout';
  logger.warn('transfer', '离线下载等待超时（30 分钟）：《' + task.titleName + '》，完成后可在整理页手动整理');
}

function taskStatus(hash) {
  const h = String(hash || '').toLowerCase();
  for (const t of tasks.values()) if (t.hash === h || t.hash.startsWith(h)) return publicTask(t);
  return null;
}

module.exports = { pushOffline, taskStatus };
