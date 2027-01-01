'use strict';
/** 资源采集库：每天自动采集 TMDB 最新榜单（热门/热映/热播/即将上映）入库 */
const config = require('./config');
const db = require('./db');
const tmdb = require('./tmdb');
const logger = require('./logger');

let running = false;
let lastResult = null; // {at, total, added, updated, sources:{label:n}, error}
let timer = null;

function status() {
  const saved = db.getMeta('catalogLastRun');
  return {
    running,
    enabled: !!(config.get().catalog && config.get().catalog.enabled),
    hour: config.get().catalog ? config.get().catalog.hour : 4,
    pages: config.get().catalog ? config.get().catalog.pages : 2,
    lastRun: lastResult || saved || null,
    stats: db.catalogStats()
  };
}

/**
 * 执行一次采集：逐榜单逐页拉取（串行 + 间隔，避免触发 TMDB 限流），
 * 去重入库，日志记录各榜单与总数。单榜单失败不阻塞其他榜单。
 */
async function collectNow(opts = {}) {
  if (running) return { running: true, skipped: true };
  running = true;
  const startedAt = Date.now();
  const pages = Math.min(5, Math.max(1, Number(opts.pages || (config.get().catalog || {}).pages) || 2));
  const sources = opts.sources || tmdb.COLLECT_SOURCES;
  const fetchPage = opts.fetchPage || tmdb.collectPage; // 自检可注入 mock
  const seen = new Set();
  let added = 0, updated = 0;
  const perSource = {};
  const errors = [];
  logger.info('catalog', (opts.manual ? '手动' : '自动') + '采集开始：' + sources.length + ' 个榜单 × ' + pages + ' 页');
  try {
    for (const source of sources) {
      let n = 0;
      for (let page = 1; page <= pages; page++) {
        let list;
        try { list = await fetchPage(source, page); }
        catch (e) {
          errors.push(source.label + '：' + e.message);
          logger.warn('catalog', '采集「' + source.label + '」第 ' + page + ' 页失败：' + e.message);
          break;
        }
        for (const t of list || []) {
          if (!t || !t.id) continue;
          const r = db.upsertCatalogTitle(t, source.label);
          if (!seen.has(t.id)) { seen.add(t.id); if (r.isNew) added++; else updated++; }
          n++;
        }
        if (page < pages) await new Promise(r => setTimeout(r, opts.delayMs != null ? opts.delayMs : 250));
      }
      perSource[source.label] = n;
      if (n) logger.info('catalog', '采集「' + source.label + '」' + n + ' 条');
    }
    lastResult = {
      at: startedAt, finishedAt: Date.now(), total: seen.size, added, updated,
      sources: perSource, errors, manual: !!opts.manual
    };
    db.setMeta('catalogLastRun', lastResult);
    logger.info('catalog', '采集完成：共 ' + seen.size + ' 部（新增 ' + added + '，更新 ' + updated + '）'
      + (errors.length ? '，' + errors.length + ' 个榜单失败' : ''));
    return lastResult;
  } finally { running = false; }
}

function sameLocalDay(a, b) {
  const x = new Date(a), y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}
/** 是否到点采集：开关开 + 今天还没采过 + 已过设定小时（启动补采同理） */
function dueNow(nowMs) {
  const c = config.get().catalog || {};
  if (!c.enabled) return false;
  const now = new Date(nowMs || Date.now());
  if (now.getHours() < (c.hour == null ? 4 : c.hour)) return false;
  const last = ((db.getMeta('catalogLastRun') || {}).at) || (lastResult && lastResult.at) || 0;
  return !last || !sameLocalDay(last, now.getTime());
}

/** 启动调度：启动后稍等检查补采，之后每小时检查一次到点采集 */
function startScheduler() {
  if (timer) return;
  const tick = () => {
    if (dueNow()) collectNow().catch(e => logger.error('catalog', '自动采集失败：' + e.message, e));
  };
  setTimeout(tick, 15000).unref();
  timer = setInterval(tick, 3600 * 1000);
  timer.unref();
}

module.exports = { collectNow, status, startScheduler, dueNow };
