'use strict';
/** 资源采集库：每天自动采集 TMDB 最新榜单（热门/热映/热播/即将上映）入库 */
const config = require('./config');
const db = require('./db');
const tmdb = require('./tmdb');
const logger = require('./logger');

let running = false;
let lastResult = null; // {at, total, added, updated, sources:{label:n}, error}
let timer = null;
let retryTimer = null, retryCount = 0;
let backfillRunning = false;
const RETRY_DELAYS_MS = [5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000]; // 全榜失败有限重试，之后等每小时调度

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
  let added = 0, updated = 0, failedItems = 0, okSources = 0;
  const perSource = {};
  const errors = [];
  logger.info('catalog', (opts.manual ? '手动' : '自动') + '采集开始：' + sources.length + ' 个榜单 × ' + pages + ' 页');
  try {
    for (const source of sources) {
      let n = 0, sourceOk = false;
      for (let page = 1; page <= pages; page++) {
        let list;
        try { list = await fetchPage(source, page); sourceOk = true; }
        catch (e) {
          errors.push(source.label + '：' + e.message);
          logger.warn('catalog', '采集「' + source.label + '」第 ' + page + ' 页失败：' + e.message);
          break;
        }
        for (const t of list || []) {
          if (!t || !t.id) continue;
          try {
            if (seen.has(t.id)) {
              // 本轮重复标题：只补 catalog 来源，不重复 upsert 详情
              if (!db.addCatalogSource(t.id, source.label)) db.upsertCatalogTitle(t, source.label);
            } else {
              const r = db.upsertCatalogTitle(t, source.label);
              seen.add(t.id);
              if (r.isNew) added++; else updated++;
            }
            n++;
          } catch (e) {
            // 入库错误逐条隔离：一条坏数据不拖垮整榜
            failedItems++;
            if (errors.length < 20) errors.push(source.label + ' 入库「' + (t.title || t.id) + '」：' + e.message);
            logger.warn('catalog', '采集入库失败（已跳过该条）：《' + (t.title || t.id) + '》' + e.message);
          }
        }
        if (page < pages) await new Promise(r => setTimeout(r, opts.delayMs != null ? opts.delayMs : 250));
      }
      perSource[source.label] = n;
      if (sourceOk) okSources++;
      if (n) logger.info('catalog', '采集「' + source.label + '」' + n + ' 条');
    }
    const allFailed = sources.length > 0 && okSources === 0;
    lastResult = {
      at: startedAt, finishedAt: Date.now(), total: seen.size, added, updated, failedItems,
      sources: perSource, errors, manual: !!opts.manual, allFailed
    };
    if (allFailed) {
      // 全榜失败不标记当天完成：不写 catalogLastRun，dueNow 仍会重试；另安排有限次退避重试
      const delays = opts.retryDelaysMs || RETRY_DELAYS_MS;
      if (retryCount < delays.length && !retryTimer) {
        const delay = delays[retryCount++];
        logger.warn('catalog', '采集全部榜单失败，未标记当天完成，' + Math.round(delay / 60000) + ' 分钟后重试（第 ' + retryCount + '/' + delays.length + ' 次）');
        retryTimer = setTimeout(() => {
          retryTimer = null;
          collectNow({ ...opts, manual: false }).catch(e => logger.error('catalog', '采集重试失败：' + e.message, e));
        }, delay);
        if (retryTimer.unref) retryTimer.unref();
      } else {
        logger.warn('catalog', '采集全部榜单失败，未标记当天完成（重试次数已用完，等下次调度）');
      }
    } else {
      retryCount = 0;
      db.setMeta('catalogLastRun', lastResult);
    }
    if (!opts.fetchPage && !opts.skipBackfill) backfillCountries({ delayMs: opts.delayMs }).catch(e => logger.warn('catalog', '采集后国家补齐失败：' + e.message));
    logger.info('catalog', '采集完成：共 ' + seen.size + ' 部（新增 ' + added + '，更新 ' + updated + '）'
      + (failedItems ? '，入库失败跳过 ' + failedItems + ' 条' : '')
      + (errors.length ? '，' + errors.length + ' 个错误' : ''));
    return lastResult;
  } finally { running = false; }
}

/**
 * 存量国家自动补齐：榜单数据电影不带国家，逐部按 TMDB 详情回填 catalog.countries。
 * 限速串行、走统一代理（tmdb.detail 内置），日志记进度；TMDB 也无国家的标记已检查不反复查。
 * 更新后启动自动跑，不用用户点采集。
 */
async function backfillCountries(opts = {}) {
  if (backfillRunning) return { running: true, skipped: true };
  const fetchDetail = opts.fetchDetail || tmdb.detail;
  let missing;
  try { missing = db.listCatalogMissingCountries(opts.limit || 2000); if (opts.ids) missing = missing.filter(m => opts.ids.includes(m.id)); } catch (e) { return { error: e.message }; }
  if (!missing.length) return { total: 0, filled: 0, empty: 0, failed: 0 };
  backfillRunning = true;
  let filled = 0, empty = 0, failed = 0;
  logger.info('catalog', '存量国家补齐开始：' + missing.length + ' 部无国家数据，逐部查 TMDB 详情');
  try {
    for (let i = 0; i < missing.length; i++) {
      const m = missing[i];
      try {
        const t = await fetchDetail(m.mediaType, m.tmdbId);
        const codes = t && t.extra ? [...new Set([...(t.extra.countryCodes || []),
          ...(t.extra.countries || []).filter(c => /^[A-Za-z]{2}$/.test(String(c))).map(c => String(c).toUpperCase())])] : [];
        if (t) db.upsertTitle(t); // upsertTitle 回填 catalog.countries
        if (codes.length) filled++;
        else { empty++; db.markCountryChecked(m.id); }
      } catch (e) {
        failed++;
        if (e.code === 'NO_TMDB_KEY') { logger.warn('catalog', '国家补齐停止：未配置 TMDB Key'); break; }
        if (failed <= 5) logger.warn('catalog', '国家补齐失败《' + (m.title || m.id) + '》：' + e.message);
      }
      if ((i + 1) % 50 === 0) logger.info('catalog', '国家补齐进度 ' + (i + 1) + '/' + missing.length + '（已补 ' + filled + '）');
      if (opts.delayMs !== 0) await new Promise(r => setTimeout(r, opts.delayMs != null ? opts.delayMs : 300));
    }
    logger.info('catalog', '存量国家补齐完成：补上 ' + filled + ' 部，TMDB 无国家 ' + empty + ' 部，失败 ' + failed + ' 部'
      + (db.countCatalogMissingCountries() ? '，还剩 ' + db.countCatalogMissingCountries() + ' 部下次启动继续' : ''));
    return { total: missing.length, filled, empty, failed };
  } finally { backfillRunning = false; }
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
  // 只有落盘的 catalogLastRun 算完成（全榜失败只记内存 lastResult，不挡重试）
  const last = ((db.getMeta('catalogLastRun') || {}).at) || 0;
  return !last || !sameLocalDay(last, now.getTime());
}

/** 启动调度：启动后稍等检查补采，之后每小时检查一次到点采集 */
function startScheduler() {
  if (timer) return;
  const tick = () => {
    if (dueNow()) collectNow().catch(e => logger.error('catalog', '自动采集失败：' + e.message, e));
  };
  setTimeout(tick, 15000).unref();
  // 更新后自动补齐存量国家（不用用户点采集）
  setTimeout(() => backfillCountries().catch(e => logger.warn('catalog', '国家补齐失败：' + e.message)), 20000).unref();
  timer = setInterval(tick, 3600 * 1000);
  timer.unref();
}

module.exports = { collectNow, status, startScheduler, dueNow, backfillCountries };
