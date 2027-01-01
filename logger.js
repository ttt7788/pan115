'use strict';
/**
 * 结构化日志：存入 SQLite logs 表（批量异步写入）+ 内存环形缓冲兜底。
 * 旧版按日文件 logs/*.log 不迁移、不再写入。
 * 全链路埋点用：log.info('transfer', '转存完成', { titleId })。
 * 脱敏：Cookie/Token/密码/提取码/播放密钥等绝不入日志（键名与文本模式双重打码）。
 */
const fs = require('fs');
const path = require('path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LEVEL_LABELS = { debug: '调试', info: '信息', warn: '警告', error: '错误' };
const MODULES = {
  system: '系统', search: '搜索', transfer: '转存', organize: '整理', wash: '洗版',
  strm: 'STRM', subscription: '订阅', subtitle: '字幕', metadata: '海报/NFO', pan115: '115', tmdb: 'TMDB', update: '更新', plugin: '插件', catalog: '资源采集'
};
const RING_MAX = 3000;

let logDir = require('./paths').logDir;
const ring = [];
let seq = 0;

function setLogDir(dir) { logDir = dir; }
function getLogDir() { return logDir; }

function logConfig() {
  try {
    const cfg = require('./config').get().log || {};
    return {
      level: LEVELS[cfg.level] ? cfg.level : 'info',
      retentionDays: Math.min(90, Math.max(1, Number(cfg.retentionDays) || 14))
    };
  } catch { return { level: 'info', retentionDays: 14 }; }
}

/* ---------------- 脱敏 ---------------- */
const SECRET_KEY = /(cookie|token|password|passwd|secret|receive_?code|play_?key|api_?key|authorization|credential|session|seid|\bcid\b|\buid\b|sign)/i;
function sanitizeText(s) {
  return String(s)
    .replace(/\b(UID|CID|SEID|KID)=[^;\s&]+/gi, '$1=••••')
    .replace(/([?&](?:password|token|api_?key|sign|k|key|receive_?code|auth|access_token)=)[^&\s]+/gi, '$1••••')
    .replace(/((?:api_?key|key|receive_?code|auth)\s*[:：=]\s*)[^\s,;，；]+/gi, '$1••••')
    .replace(/(Authorization\s*[:：]\s*(?:Basic|Bearer)\s+)[^\s,;]+/gi, '$1••••')
    .replace(/(Cookie\s*[:：]\s*)[^\n]+/gi, '$1••••')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/=]+/g, '$1••••')
    .replace(/\b\d{8,}:[A-Za-z0-9_-]{30,}\b/g, '••••') // TG Bot Token 形态
    .replace(/magnet:\?[^\s"']+/gi, 'magnet:?••••')
    .replace(/((?:cookie|token|password|提取码|播放密钥)\s*[:：=]\s*)[^\s,;，；]+/gi, '$1••••');
}
function sanitize(value, depth = 0) {
  if (value == null) return value;
  if (value instanceof Error) {
    return { error: sanitizeText(value.message || String(value)), stack: value.stack ? sanitizeText(value.stack).slice(0, 4000) : undefined, code: value.code, errno: value.errno };
  }
  if (typeof value === 'string') return sanitizeText(value).slice(0, 2000);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return depth > 4 ? '[…]' : value.slice(0, 50).map(v => sanitize(v, depth + 1));
  if (typeof value === 'object') {
    if (depth > 4) return '[…]';
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY.test(k) ? '••••' : sanitize(v, depth + 1);
    }
    return out;
  }
  return String(value).slice(0, 500);
}

/* ---------------- 数据库写入（批量异步，失败降级内存） ---------------- */
let store = null, storeTried = false, storeBroken = false;
/** 内存 seq 与 DB 自增 id 统一：启动/恢复时先对齐到 DB 最大 id，游标不倒退、不撞号 */
function syncSeqFromStore() {
  try {
    if (store && typeof store.maxLogId === 'function') seq = Math.max(seq, Number(store.maxLogId()) || 0);
  } catch { /* 忽略，下次 flush 成功后再对齐 */ }
}
function getStore() {
  if (storeTried) return storeBroken ? null : store;
  storeTried = true;
  try { store = require('./db'); syncSeqFromStore(); } catch { storeBroken = true; }
  return storeBroken ? null : store;
}
/** 测试注入：传入 {insertLogs,queryLogs,exportLogs,clearLogs,cleanupLogs} 或 null 模拟故障 */
function _setStoreForTest(fake) { store = fake; storeTried = true; storeBroken = !fake; if (fake) syncSeqFromStore(); }

const pending = [];
const PENDING_MAX = 10000; // DB 长时间不可用时的内存上限（超出丢最旧，内存环仍保留最近 3000）
let flushTimer = null, lastCleanupDay = '';
let retryAt = 0, retryDelayMs = 1000;
function scheduleFlush(delayMs) {
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushTimer = null; flush(); }, delayMs);
  if (flushTimer.unref) flushTimer.unref();
}
/**
 * 批量落盘。失败保留整批待重试（指数退避，上限 60 秒），不丢日志；
 * force=true 时忽略退避立即尝试（查询/退出/重启前）。
 * 落盘成功后把 DB 分配的 id 回填到内存条目，内存与 DB 共用同一套 id。
 */
function flush(force) {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (!pending.length) return true;
  if (!force && Date.now() < retryAt) { scheduleFlush(retryAt - Date.now()); return false; }
  const st = getStore();
  let ids = null;
  if (st) {
    try { ids = st.insertLogs(pending); } catch { ids = null; }
  }
  if (!ids) {
    retryAt = Date.now() + retryDelayMs;
    retryDelayMs = Math.min(60000, retryDelayMs * 2);
    scheduleFlush(retryAt - Date.now());
    return false;
  }
  const batch = pending.splice(0, pending.length);
  batch.forEach((entry, i) => { if (ids[i]) { entry.id = ids[i]; seq = Math.max(seq, ids[i]); } });
  retryAt = 0; retryDelayMs = 1000;
  return true;
}
function queueInsert(entry) {
  pending.push(entry);
  if (pending.length > PENDING_MAX) pending.splice(0, pending.length - PENDING_MAX);
  if (pending.length >= 50) { flush(); return; }
  scheduleFlush(200);
}
/* 退出前尽量落盘（insertLogs 为同步 SQLite 写入，exit 阶段可执行） */
process.on('beforeExit', () => { try { flush(true); } catch { /* 忽略 */ } });
process.on('exit', () => { try { flush(true); } catch { /* 忽略 */ } });
/** 按保留天数清理过期日志（启动后首次写入与每日各跑一次） */
function cleanupExpired(nowMs = Date.now()) {
  flush(true);
  const st = getStore();
  let removed = 0;
  if (st) {
    try { removed = st.cleanupLogs(nowMs - logConfig().retentionDays * 24 * 3600 * 1000); } catch { /* 忽略 */ }
  }
  cleanupOldFiles(); // 旧版日志文件顺带按保留天数清掉
  return removed;
}
function maybeDailyCleanup() {
  const today = dayName();
  if (lastCleanupDay === today) return;
  lastCleanupDay = today;
  cleanupExpired();
}
const dailyTimer = setInterval(maybeDailyCleanup, 6 * 3600 * 1000);
if (dailyTimer.unref) dailyTimer.unref();

/* ---------------- 旧版日志文件清理（不再写入） ---------------- */
function dayName(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function cleanupOldFiles() {
  try {
    const keepMs = logConfig().retentionDays * 24 * 3600 * 1000;
    for (const name of fs.readdirSync(logDir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.log$/.exec(name);
      if (!m) continue;
      if (Date.now() - new Date(m[1] + 'T00:00:00').getTime() > keepMs) {
        try { fs.unlinkSync(path.join(logDir, name)); } catch { /* 忽略 */ }
      }
    }
  } catch { /* 目录不存在等 */ }
}

/* ---------------- 写入 ---------------- */
function log(level, moduleName, msg, detail) {
  if (!LEVELS[level]) level = 'info';
  if (LEVELS[level] < LEVELS[logConfig().level]) return null;
  const entry = {
    id: ++seq,
    at: Date.now(),
    level,
    module: MODULES[moduleName] ? moduleName : 'system',
    msg: sanitizeText(String(msg == null ? '' : msg)).slice(0, 1000)
  };
  if (detail !== undefined && detail !== null && detail !== '') entry.detail = sanitize(detail);
  ring.push(entry);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  queueInsert(entry);
  maybeDailyCleanup();
  return entry;
}
const debug = (m, msg, d) => log('debug', m, msg, d);
const info = (m, msg, d) => log('info', m, msg, d);
const warn = (m, msg, d) => log('warn', m, msg, d);
const error = (m, msg, d) => log('error', m, msg, d);

/* ---------------- 查询 / 导出 / 清空 ---------------- */
function match(entry, { level, module: mod, keyword } = {}) {
  if (level && level !== 'all' && entry.level !== level) return false;
  if (mod && mod !== 'all' && entry.module !== mod) return false;
  if (keyword) {
    const hay = entry.msg + ' ' + (entry.detail ? JSON.stringify(entry.detail) : '');
    if (!hay.toLowerCase().includes(String(keyword).toLowerCase())) return false;
  }
  return true;
}
/** 查数据库（SQL 层筛选/分页）；数据库不可用时降级内存环。返回最新在前。 */
function query({ level, module: mod, keyword, limit = 200, beforeId = 0, sinceId = 0 } = {}) {
  flush(true);
  const st = getStore();
  if (st) {
    try { const r = st.queryLogs({ level, module: mod, keyword, limit, beforeId, sinceId }); return { ...r, lastId: Math.max(r.lastId || 0, seq), source: 'db' }; }
    catch { /* 降级内存 */ }
  }
  const out = [];
  const cap = Math.min(1000, Math.max(1, Number(limit) || 200));
  for (let i = ring.length - 1; i >= 0 && out.length < cap; i--) {
    const e = ring[i];
    if (sinceId && e.id <= sinceId) break;
    if (beforeId && e.id >= beforeId) continue;
    if (match(e, { level, module: mod, keyword })) out.push(e);
  }
  return { list: out, lastId: seq, total: ring.filter(e => match(e, { level, module: mod, keyword })).length,
    hasMore: false, source: 'memory' };
}
function formatLine(e) {
  const t = new Date(e.at).toLocaleString('zh-CN', { hour12: false });
  let line = '[' + t + '] [' + (LEVEL_LABELS[e.level] || e.level) + '] [' + (MODULES[e.module] || e.module) + '] ' + e.msg;
  if (e.detail) line += '\n    ' + JSON.stringify(e.detail);
  return line;
}
function exportText(filter = {}) {
  flush(true);
  const st = getStore();
  if (st) {
    try { return st.exportLogs(filter).map(formatLine).join('\n') + '\n'; } catch { /* 降级 */ }
  }
  return ring.filter(e => match(e, filter)).map(formatLine).join('\n') + '\n';
}
function clear() {
  pending.length = 0;
  retryAt = 0; retryDelayMs = 1000;
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  ring.length = 0;
  const st = getStore();
  if (st) { try { st.clearLogs(); } catch { /* 忽略 */ } }
  try {
    for (const name of fs.readdirSync(logDir)) {
      if (/^\d{4}-\d{2}-\d{2}\.log$/.test(name)) fs.unlinkSync(path.join(logDir, name));
    }
  } catch { /* 目录不存在 */ }
}

module.exports = {
  log, debug, info, warn, error, query, clear, exportText, formatLine,
  sanitize, sanitizeText, setLogDir, getLogDir, flush, cleanupExpired, _setStoreForTest,
  LEVELS, LEVEL_LABELS, MODULES
};
