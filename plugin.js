'use strict';
/**
 * 插件系统：plugins/ 目录下每个插件一个文件夹（plugin.json + 入口 JS）。
 * - 插件文件存数据目录（PAN115_DATA_DIR/plugins），一键更新/飞牛升级不覆盖用户插件；
 *   在线插件从 GitHub 索引（plugins-index.json）下载 zip 安装。
 * - 启用状态与插件独立配置存数据库 plugins 表。
 * - 加载/运行失败隔离：单个插件出错只记日志，不拖垮主程序。
 * - 开发接口见 PLUGIN.md（apiVersion 1）。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const logger = require('./logger');
const db = require('./db');
const paths = require('./paths');
const { APP_VERSION } = require('./version');

const API_VERSION = 1;
const PLUGINS_DIR = path.join(paths.DATA_ROOT, 'plugins');
const MAX_ZIP_BYTES = 10 * 1024 * 1024;        // 安装包上限 10MB
const MAX_UNZIP_BYTES = 32 * 1024 * 1024;      // 解压后上限
const MAX_FILES = 500;
const SOURCE_TIMEOUT_MS = 30000;
const ACTION_TIMEOUT_MS = 180000; // 工具动作（如清空回收站分批删除）给 3 分钟
const LOAD_TIMEOUT_MS = 30000;
const KNOWN_PERMISSIONS = ['resource', 'network', 'config', 'action', 'pan115', 'schedule'];
const SCHEDULE_TICK_MS = 30000;               // 定时任务检查间隔
const SCHEDULE_WINDOW_MS = 10 * 60 * 1000;    // 到点后 10 分钟内触发（重启/卡顿容错；错过更久当天跳过，不补跑破坏性任务）
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const VERSION_RE = /^\d+(\.\d+){0,3}$/;

/** 主程序版本不足时的统一友好提示（当前版本 + 要求版本 + 先更新主程序） */
function appVersionMessage(name, minAppVersion) {
  return '插件「' + name + '」需要主程序 v' + minAppVersion + ' 或更高版本，当前主程序 v' + APP_VERSION
    + '。请先一键更新主程序，再安装/更新插件。';
}

/**
 * 检查插件要求的最低主程序版本（minAppVersion）。
 * 不足时写警告日志（插件模块）并抛错，前端 toast 直接显示该提示。
 * action: 场景文案，如「在线安装」「上传安装」「启用」，进日志便于排查。
 */
function checkAppVersion(name, minAppVersion, action) {
  if (!minAppVersion) return;
  if (compareVersion(APP_VERSION, minAppVersion) >= 0) return;
  const msg = appVersionMessage(name, minAppVersion);
  logger.warn('plugin', (action ? action + '被拦截：' : '') + msg);
  throw new Error(msg);
}

/** 已加载插件运行时：id -> { resourceSources:[], actions:[], schedules:[], deactivate } */
const loaded = new Map();
/** 定时任务统一调度器 timer（无已加载定时任务时停掉） */
let scheduleTimer = null;
let scheduleTicking = false;
/** 扫描结果缓存（含未启用/加载失败）：id -> info */
let scanned = new Map();
/** 加载失败信息保留展示：scan() 每次重扫不丢（成功加载/卸载时清除） */
const loadErrors = new Map();
/** per-plugin 变更串行锁：启用/禁用/配置/卸载/安装升级同插件排队执行，防并发互相覆盖 */
const pluginLocks = new Map();
function withPluginLock(id, fn) {
  const prev = pluginLocks.get(id) || Promise.resolve();
  const run = prev.then(fn, fn);
  pluginLocks.set(id, run.catch(() => {}));
  return run;
}

function ensureDirs() {
  fs.mkdirSync(PLUGINS_DIR, { recursive: true });
  // 旧版随包示例插件已下线：已安装的自动移除（文件+状态），插件中心不再展示
  try {
    const dst = path.join(PLUGINS_DIR, 'example');
    if (fs.existsSync(dst)) {
      fs.rmSync(dst, { recursive: true, force: true });
      db.deletePluginState('example');
      logger.info('plugin', '旧版示例插件已自动移除');
    }
  } catch (e) { logger.warn('plugin', '示例插件移除失败：' + e.message); }
}

/** 校验 plugin.json，返回规范化 manifest 或抛错 */
function validateManifest(raw, dirName) {
  if (!raw || typeof raw !== 'object') throw new Error('plugin.json 格式不对');
  const id = String(raw.id || dirName || '').trim();
  if (!ID_RE.test(id)) throw new Error('插件 id 不合法（小写字母/数字/-/_，2-64 位）：' + id);
  if (dirName && id !== dirName) throw new Error('插件 id（' + id + '）与文件夹名（' + dirName + '）不一致');
  const apiVersion = Number(raw.apiVersion || 1);
  if (apiVersion !== API_VERSION) throw new Error('插件接口版本不兼容：需要 apiVersion ' + API_VERSION + '，插件声明 ' + raw.apiVersion);
  const permissions = Array.isArray(raw.permissions) ? raw.permissions.map(String) : [];
  const bad = permissions.filter(p => !KNOWN_PERMISSIONS.includes(p));
  if (bad.length) {
    // 未知权限多半是插件用了新版主程序才有的权限：提示先更新主程序，而不是甩术语
    throw new Error('插件「' + String(raw.name || id) + '」需要主程序新版本支持（未知权限声明：' + bad.join('、')
      + '，当前主程序 v' + APP_VERSION + '）。请先一键更新主程序，再安装/更新插件。');
  }
  const minAppVersion = String(raw.minAppVersion || '').trim();
  if (minAppVersion && !VERSION_RE.test(minAppVersion)) throw new Error('插件 minAppVersion 格式不对（应为如 1.1.0）：' + minAppVersion);
  const entry = String(raw.entry || 'index.js');
  if (entry.includes('..') || path.isAbsolute(entry) || !/\.js$/i.test(entry)) throw new Error('入口文件不合法：' + entry);
  const configSchema = Array.isArray(raw.config) ? raw.config.filter(f => f && typeof f.key === 'string' && ID_RE.test(f.key) || (f && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(f.key || '')))
    .map(f => ({
      key: String(f.key), label: String(f.label || f.key),
      type: ['text', 'textarea', 'password', 'number', 'boolean', 'select'].includes(f.type) ? f.type : 'text',
      default: f.default === undefined ? '' : f.default,
      options: Array.isArray(f.options) ? f.options.map(String).slice(0, 50) : [],
      help: String(f.help || '')
    })) : [];
  return {
    id,
    name: String(raw.name || id).slice(0, 80),
    version: String(raw.version || '0.0.0').slice(0, 32),
    author: String(raw.author || '').slice(0, 80),
    description: String(raw.description || '').slice(0, 500),
    homepage: /^https:\/\//.test(raw.homepage || '') ? String(raw.homepage) : '',
    entry, apiVersion, permissions, minAppVersion, config: configSchema
  };
}

function readManifest(dir, dirName) {
  const file = path.join(dir, 'plugin.json');
  if (!fs.existsSync(file)) throw new Error('缺少 plugin.json');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new Error('plugin.json 解析失败：' + e.message); }
  const manifest = validateManifest(raw, dirName);
  if (!fs.existsSync(path.join(dir, manifest.entry))) throw new Error('入口文件不存在：' + manifest.entry);
  return manifest;
}

/** 扫描插件目录（不加载），返回列表信息 */
function scan() {
  ensureDirs();
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(PLUGINS_DIR); } catch { names = []; }
  for (const name of names.sort()) {
    const dir = path.join(PLUGINS_DIR, name);
    try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
    const state = db.getPluginState(name);
    const info = {
      id: name, dir, enabled: !!(state && state.enabled),
      config: (state && state.config) || {},
      manifest: null, error: '', loaded: loaded.has(name)
    };
    try { info.manifest = readManifest(dir, name); }
    catch (e) { info.error = e.message; info.manifestError = e.message; }
    if (!info.error && loadErrors.has(name)) info.error = loadErrors.get(name);
    out.set(name, info);
  }
  scanned = out;
  return out;
}

function publicInfo(info) {
  const m = info.manifest || {};
  // 配置回显：password 类型脱敏
  const config = {};
  for (const f of m.config || []) {
    const v = info.config[f.key] === undefined ? f.default : info.config[f.key];
    config[f.key] = f.type === 'password' && v ? '••••••' : v;
  }
  return {
    id: info.id, name: m.name || info.id, version: m.version || '', author: m.author || '',
    description: m.description || '', homepage: m.homepage || '', apiVersion: m.apiVersion || API_VERSION,
    permissions: m.permissions || [], minAppVersion: m.minAppVersion || '',
    appCompatible: !m.minAppVersion || compareVersion(APP_VERSION, m.minAppVersion) >= 0,
    configSchema: m.config || [], config,
    enabled: info.enabled, loaded: loaded.has(info.id), error: info.error || '',
    // 工具类插件的动作按钮（仅已加载时有，设置弹窗里展示）
    actions: loaded.has(info.id)
      ? loaded.get(info.id).actions.map(a => ({ id: a.id, label: a.label, description: a.description, confirm: a.confirm, danger: a.danger }))
      : [],
    // 定时任务（仅已加载时有，主程序统一调度）
    schedules: loaded.has(info.id)
      ? loaded.get(info.id).schedules.map(s => ({ id: s.id, label: s.label }))
      : [],
  };
}

function list() {
  return [...scan().values()].map(publicInfo);
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + '超时（' + Math.round(ms / 1000) + ' 秒）')), ms); })
  ]).finally(() => clearTimeout(timer));
}

/**
 * 带超时的运行锁执行：超时只让调用方先返回错误，锁（onSettle 清理）等底层真正结束才释放，
 * 避免动作/定时任务超时后被重复触发、两份同时跑（如重复清空回收站）。
 */
async function runLocked(fn, ms, label, onSettle) {
  const underlying = Promise.resolve().then(fn);
  underlying.then(() => { try { onSettle(); } catch { /* 忽略 */ } },
    () => { try { onSettle(); } catch { /* 忽略 */ } });
  return withTimeout(underlying, ms, label);
}

function requirePermission(manifest, perm, what) {
  if (!manifest.permissions.includes(perm)) {
    throw new Error('插件「' + manifest.name + '」未声明 ' + perm + ' 权限，不能' + what + '（在 plugin.json permissions 里加上）');
  }
}

/* ---------------- 定时任务统一调度 ---------------- */

/** 解析每天执行时间 "04:30"（也接受 "4:30"），不合法返回 null */
function parseDailyTime(str) {
  const m = String(str == null ? '' : str).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hour = Number(m[1]), minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

function localDateKey(d) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 某插件某定时任务上次尝试日期（持久化在插件状态 config 内部字段，重启不重复跑） */
function scheduleLastAttempt(pluginId, scheduleId) {
  const state = db.getPluginState(pluginId);
  const attempts = state && state.config && state.config.__scheduleAttempts;
  return (attempts && attempts[scheduleId]) || '';
}

/** 执行前先落盘尝试日期：失败（含密码错误）当天也不再重试，重启不补跑 */
function markScheduleAttempt(pluginId, scheduleId, dateKey) {
  const state = db.getPluginState(pluginId) || { enabled: true, config: {} };
  const config = { ...(state.config || {}) };
  config.__scheduleAttempts = { ...(config.__scheduleAttempts || {}), [scheduleId]: dateKey };
  db.setPluginState(pluginId, { enabled: !!state.enabled, config });
}

function ensureScheduler() {
  if (scheduleTimer) return;
  scheduleTimer = setInterval(() => {
    tickSchedules().catch(e => logger.warn('plugin', '定时任务调度异常：' + e.message));
  }, SCHEDULE_TICK_MS);
  if (scheduleTimer.unref) scheduleTimer.unref();
}

function stopSchedulerIfIdle() {
  const any = [...loaded.values()].some(r => r.schedules && r.schedules.length);
  if (!any && scheduleTimer) { clearInterval(scheduleTimer); scheduleTimer = null; }
}

/**
 * 定时任务检查（每 30 秒）：到点且今天还没尝试过才执行，每天最多一次。
 * 插件禁用/卸载后 runtime 已移除，自然不再触发；重启后插件重新加载注册，调度自动恢复。
 * 返回本次实际执行的任务数（自检 mock 用，可传假 now）。
 */
async function tickSchedules(now) {
  if (scheduleTicking) return 0;
  scheduleTicking = true;
  let ran = 0;
  try {
    const at = now instanceof Date ? now : new Date();
    const today = localDateKey(at);
    for (const [pluginId, runtime] of [...loaded.entries()]) {
      for (const s of runtime.schedules || []) {
        if (s.running) continue;
        let enabled, timeStr;
        try { enabled = s.enabledFn(); timeStr = s.timeFn(); }
        catch (e) {
          logger.warn('plugin', '插件「' + s.pluginName + '」定时任务「' + s.label + '」读取配置失败：' + e.message);
          continue;
        }
        if (!enabled) continue;
        const parsed = parseDailyTime(timeStr);
        if (!parsed) {
          const warnKey = today + '|' + String(timeStr);
          if (s.warnedKey !== warnKey) {
            s.warnedKey = warnKey;
            logger.warn('plugin', '插件「' + s.pluginName + '」定时任务「' + s.label + '」执行时间不合法（应为如 04:30）：' + String(timeStr));
          }
          continue;
        }
        const due = new Date(at.getFullYear(), at.getMonth(), at.getDate(), parsed.hour, parsed.minute, 0, 0);
        const diff = at - due;
        if (diff < 0 || diff > SCHEDULE_WINDOW_MS) continue; // 还没到点 / 错过太久当天跳过
        if (scheduleLastAttempt(pluginId, s.id) === today) continue; // 今天已尝试过（含失败）
        markScheduleAttempt(pluginId, s.id, today);
        s.running = true;
        ran++;
        logger.info('plugin', '插件「' + s.pluginName + '」定时任务「' + s.label + '」开始执行（每天 '
          + String(parsed.hour).padStart(2, '0') + ':' + String(parsed.minute).padStart(2, '0') + '）');
        try {
          const result = await runLocked(() => s.fn(), ACTION_TIMEOUT_MS, '定时任务「' + s.label + '」',
            () => { s.running = false; });
          const message = typeof result === 'string' ? result : (result && result.message) || '执行完成';
          logger.info('plugin', '插件「' + s.pluginName + '」定时任务「' + s.label + '」完成：' + String(message).slice(0, 300));
        } catch (e) {
          // 超时时底层可能还在跑：s.running 由 runLocked 在底层结束时才清，当天不重复触发
          logger.warn('plugin', '插件「' + s.pluginName + '」定时任务「' + s.label + '」失败（当天不再重试）：' + e.message);
        }
      }
    }
  } finally {
    scheduleTicking = false;
  }
  return ran;
}

/** 给插件的 context API（见 PLUGIN.md） */
function makeContext(info, runtime) {
  const m = info.manifest;
  const tag = '插件「' + m.name + '」';
  return {
    apiVersion: API_VERSION,
    appVersion: APP_VERSION,
    plugin: { id: m.id, name: m.name, version: m.version, dir: info.dir },
    log: {
      info: (msg, detail) => logger.info('plugin', tag + ' ' + String(msg), detail),
      warn: (msg, detail) => logger.warn('plugin', tag + ' ' + String(msg), detail),
      error: (msg, detail) => logger.error('plugin', tag + ' ' + String(msg), detail instanceof Error ? detail : undefined)
    },
    config: {
      get(key) {
        requirePermission(m, 'config', '读配置');
        const state = db.getPluginState(m.id);
        const saved = (state && state.config) || {};
        if (key === undefined) {
          const out = {};
          for (const f of m.config) out[f.key] = saved[f.key] === undefined ? f.default : saved[f.key];
          return out;
        }
        if (saved[key] !== undefined) return saved[key];
        const field = m.config.find(f => f.key === key);
        return field ? field.default : undefined;
      },
      set(key, value) {
        requirePermission(m, 'config', '写配置');
        const state = db.getPluginState(m.id) || { enabled: true, config: {} };
        const config = { ...(state.config || {}), [key]: value };
        db.setPluginState(m.id, { enabled: state.enabled, config });
        info.config = config;
      }
    },
    /** 注册资源搜索源：fn({title, year, mediaType, tmdbId, season, episode, keyword}) -> [{url, name, sizeText, receiveCode}]（115 链接或磁力） */
    registerResourceSource(name, fn) {
      requirePermission(m, 'resource', '注册资源搜索源');
      if (typeof fn !== 'function') throw new Error('资源搜索源必须是函数');
      runtime.resourceSources.push({ pluginId: m.id, name: String(name || m.name), fn });
    },
    /**
     * 注册工具动作（工具类插件）：设置弹窗显示按钮，点击执行并回显结果。
     * registerAction('动作名', fn) 或 registerAction({ id, label, description, confirm, danger }, fn)
     * confirm: true 或确认文案（前端二次确认）；danger: true 时按钮红色。
     * fn(params) 返回字符串或 { message, ... }，抛错则前端显示错误。
     */
    registerAction(nameOrOpts, fn) {
      requirePermission(m, 'action', '注册工具动作');
      if (typeof fn !== 'function') throw new Error('工具动作必须是函数');
      const opts = typeof nameOrOpts === 'string' ? { label: nameOrOpts } : (nameOrOpts || {});
      const label = String(opts.label || opts.name || m.name).slice(0, 60);
      const id = String(opts.id || label).trim();
      if (!id || id.length > 80 || /[\s/]/.test(id)) throw new Error('工具动作 id 不合法：' + id);
      if (runtime.actions.some(a => a.id === id)) throw new Error('工具动作 id 重复：' + id);
      runtime.actions.push({
        pluginId: m.id, id, label,
        description: String(opts.description || '').slice(0, 200),
        confirm: opts.confirm === true ? '确定要执行「' + label + '」吗？' : String(opts.confirm || ''),
        danger: !!opts.danger, fn
      });
    },
    /**
     * 注册每天定时任务（主程序统一调度，权限 schedule）。
     * ctx.scheduleDaily({ id, label, enabled, time }, fn)
     * enabled/time 可为值或函数（函数每次检查时读最新配置，如 () => ctx.config.get('scheduleEnabled')）；
     * time 为 "HH:MM"（24 小时制，本地时间）。到点后 10 分钟窗口内执行，每天最多尝试一次
     * （失败含密码错误当天不重试，尝试日期落盘，重启不重复跑）；错过窗口当天跳过、不补跑。
     * 插件禁用/卸载自动取消，重启后插件加载时重新注册恢复。fn 返回字符串或 { message }，结果写日志。
     */
    scheduleDaily(opts, fn) {
      requirePermission(m, 'schedule', '注册定时任务');
      if (typeof fn !== 'function') throw new Error('定时任务必须是函数');
      const o = opts || {};
      const label = String(o.label || o.name || m.name).slice(0, 60);
      const id = String(o.id || label).trim();
      if (!id || id.length > 80 || /[\s/]/.test(id)) throw new Error('定时任务 id 不合法：' + id);
      if (runtime.schedules.some(s => s.id === id)) throw new Error('定时任务 id 重复：' + id);
      runtime.schedules.push({
        pluginId: m.id, pluginName: m.name, id, label, fn, running: false, warnedKey: '',
        enabledFn: typeof o.enabled === 'function' ? o.enabled : () => o.enabled !== false,
        timeFn: typeof o.time === 'function' ? o.time : () => (o.time == null ? '04:30' : o.time)
      });
      ensureScheduler();
    },
    /**
     * 访问本站已登录的 115 网盘账号（多端任意在线端，插件不用再填 Cookie）。
     * 只暴露受限方法：列目录、回收站列表/彻底删除。权限 pan115。
     */
    pan115: {
      listDir(cid) {
        requirePermission(m, 'pan115', '访问 115 网盘');
        return require('./pan115').listDir(String(cid == null ? 0 : cid));
      },
      recycleList(opts) {
        requirePermission(m, 'pan115', '访问 115 回收站');
        return require('./pan115').recycleList(opts || {});
      },
      recycleListAll(maxItems) {
        requirePermission(m, 'pan115', '访问 115 回收站');
        return require('./pan115').recycleListAll(maxItems);
      },
      recycleClean(ids, password) {
        requirePermission(m, 'pan115', '清空 115 回收站');
        return require('./pan115').recycleClean(ids, password);
      }
    },
    /** 网络请求（走统一代理设置） */
    fetch(url, opts) {
      requirePermission(m, 'network', '发起网络请求');
      if (!/^https?:\/\//i.test(String(url || ''))) throw new Error('只允许 http/https 地址');
      return require('./proxy-fetch').proxyFetch(url, opts || {});
    }
  };
}

async function loadOne(info) {
  const m = info.manifest;
  const runtime = { resourceSources: [], actions: [], schedules: [], deactivate: null };
  const entryAbs = path.join(info.dir, m.entry);
  // 重新启用/更新后要拿到新代码：清 require 缓存（只清插件目录内文件）
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(info.dir + path.sep)) delete require.cache[key];
  }
  const mod = require(entryAbs);
  const activate = typeof mod === 'function' ? mod : (mod && mod.activate);
  if (typeof activate !== 'function') throw new Error('入口没有导出 activate(ctx) 函数');
  runtime.deactivate = mod && typeof mod.deactivate === 'function' ? mod.deactivate : null;
  try {
    await withTimeout(activate(makeContext(info, runtime)), LOAD_TIMEOUT_MS, '插件「' + m.name + '」启动');
  } catch (e) {
    stopSchedulerIfIdle(); // activate 中途失败注册的定时任务不生效，调度器无任务时停掉
    throw e;
  }
  loaded.set(m.id, runtime);
  loadErrors.delete(m.id);
  const caps = [
    runtime.resourceSources.length ? '资源搜索源×' + runtime.resourceSources.length : '',
    runtime.actions.length ? '工具动作×' + runtime.actions.length : '',
    runtime.schedules.length ? '定时任务×' + runtime.schedules.length : ''
  ].filter(Boolean).join('，');
  logger.info('plugin', '插件已加载：「' + m.name + '」v' + m.version + (caps ? '（' + caps + '）' : ''));
}

async function unloadOne(id) {
  const runtime = loaded.get(id);
  if (!runtime) return;
  loaded.delete(id); // 定时任务随 runtime 移除自动取消
  stopSchedulerIfIdle();
  if (runtime.deactivate) {
    try { await withTimeout(runtime.deactivate(), 10000, '插件停用'); }
    catch (e) { logger.warn('plugin', '插件「' + id + '」停用回调失败：' + e.message); }
  }
  logger.info('plugin', '插件已停用：' + id);
}

/** 启动时加载全部已启用插件（逐个隔离，失败只记日志） */
async function init() {
  const all = scan();
  let ok = 0;
  for (const info of all.values()) {
    if (!info.enabled) continue;
    if (info.manifestError) { logger.warn('plugin', '插件「' + info.id + '」无法加载：' + info.manifestError); continue; }
    if (info.manifest.minAppVersion && compareVersion(APP_VERSION, info.manifest.minAppVersion) < 0) {
      info.error = appVersionMessage(info.manifest.name, info.manifest.minAppVersion);
      loadErrors.set(info.id, info.error);
      logger.warn('plugin', '插件启动加载被拦截：' + info.error);
      continue;
    }
    try { await loadOne(info); ok++; }
    catch (e) { info.error = e.message; loadErrors.set(info.id, e.message); logger.error('plugin', '插件「' + info.id + '」加载失败（已隔离，不影响主程序）：' + e.message, e); }
  }
  if (all.size) logger.info('plugin', '插件中心：已安装 ' + all.size + ' 个，已启用并加载 ' + ok + ' 个');
  return ok;
}

function setEnabled(id, enabled) { return withPluginLock(id, () => setEnabledInner(id, enabled)); }
async function setEnabledInner(id, enabled) {
  const all = scan();
  const info = all.get(id);
  if (!info) throw new Error('插件不存在：' + id);
  if (enabled && info.manifestError) {
    logger.warn('plugin', '插件「' + id + '」启用被拦截：' + info.manifestError);
    throw new Error(info.manifestError.includes('请先一键更新主程序') ? info.manifestError : '插件无法启用：' + info.manifestError);
  }
  if (enabled) checkAppVersion(info.manifest.name, info.manifest.minAppVersion, '插件「' + info.manifest.name + '」启用');
  const state = db.getPluginState(id) || { config: {} };
  db.setPluginState(id, { enabled: !!enabled, config: state.config || {} });
  info.enabled = !!enabled;
  if (enabled) {
    await unloadOne(id);
    try { await loadOne(info); info.error = ''; }
    catch (e) {
      info.error = e.message;
      loadErrors.set(id, e.message);
      db.setPluginState(id, { enabled: false, config: state.config || {} });
      logger.error('plugin', '插件「' + id + '」启用失败（已隔离）：' + e.message, e);
      throw new Error('插件启用失败：' + e.message);
    }
  } else {
    await unloadOne(id);
  }
  return publicInfo(scan().get(id));
}

function saveConfig(id, patch) { return withPluginLock(id, () => saveConfigInner(id, patch)); }
async function saveConfigInner(id, patch) {
  const info = scan().get(id);
  if (!info || !info.manifest) throw new Error('插件不存在或 plugin.json 有误：' + id);
  const state = db.getPluginState(id) || { enabled: false, config: {} };
  const config = { ...(state.config || {}) };
  for (const f of info.manifest.config) {
    if (!(f.key in (patch || {}))) continue;
    let v = patch[f.key];
    if (f.type === 'password' && (v === '••••••' || v === '')) continue; // 脱敏/留空 = 不修改
    if (f.type === 'number') v = Number(v);
    if (f.type === 'boolean') v = !!v;
    if (f.type === 'select' && f.options.length && !f.options.includes(String(v))) throw new Error('配置「' + f.label + '」取值不在选项内');
    config[f.key] = v;
  }
  db.setPluginState(id, { enabled: !!state.enabled, config });
  logger.info('plugin', '插件配置已保存：「' + info.manifest.name + '」');
  const runtime = loaded.get(id);
  if (runtime && runtime.schedules.length) {
    logger.info('plugin', '插件「' + info.manifest.name + '」定时任务配置已更新（'
      + runtime.schedules.map(s => s.label).join('、') + '），下次到点按新配置执行');
  }
  return publicInfo(scan().get(id));
}

function uninstall(id) { return withPluginLock(id, () => uninstallInner(id)); }
async function uninstallInner(id) {
  if (!ID_RE.test(id)) throw new Error('插件 id 不合法');
  const info = scan().get(id);
  if (!info) throw new Error('插件不存在：' + id);
  await unloadOne(id);
  fs.rmSync(info.dir, { recursive: true, force: true });
  db.deletePluginState(id);
  loadErrors.delete(id);
  logger.info('plugin', '插件已卸载：「' + (info.manifest ? info.manifest.name : id) + '」');
  return { ok: true };
}

/* ---------------- zip 安装 ---------------- */

/** 解 zip（零依赖）：校验路径穿越/文件数/体积，返回 [{name, data}] */
function unzipPlugin(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 压缩包');
  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_FILES) throw new Error('zip 内文件过多（' + count + '），已拒绝');
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  const seenPaths = new Set();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new Error('zip 目录损坏');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const rawSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    off += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/')) continue;
    if (seenPaths.has(name)) throw new Error('zip 内含重复路径：' + name);
    seenPaths.add(name);
    // 路径穿越校验：绝对路径、盘符、.. 一律拒绝（不静默跳过，整包拒绝）
    if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..')) {
      throw new Error('zip 内含不安全路径：' + name);
    }
    total += rawSize;
    if (total > MAX_UNZIP_BYTES) throw new Error('zip 解压后体积过大，已拒绝');
    entries.push({ name, method, compSize, rawSize, localOff });
  }
  // 按实际解压字节累计限长：目录头 rawSize 可伪造，不能只信声明值
  let actualTotal = 0;
  return entries.map(e => {
    if (e.localOff + 30 > buf.length) throw new Error('zip 目录损坏');
    const nameLen = buf.readUInt16LE(e.localOff + 26);
    const extraLen = buf.readUInt16LE(e.localOff + 28);
    const start = e.localOff + 30 + nameLen + extraLen;
    if (start + e.compSize > buf.length) throw new Error('zip 目录损坏');
    const comp = buf.slice(start, start + e.compSize);
    const remaining = MAX_UNZIP_BYTES - actualTotal;
    let data;
    if (e.method === 0) data = Buffer.from(comp);
    else if (e.method === 8) {
      try { data = zlib.inflateRawSync(comp, { maxOutputLength: remaining }); }
      catch (err) {
        if (err.code === 'ERR_BUFFER_TOO_LARGE') throw new Error('zip 解压后体积过大，已拒绝');
        throw err;
      }
    } else throw new Error('zip 压缩方式不支持（method=' + e.method + '）：' + e.name);
    actualTotal += data.length;
    if (actualTotal > MAX_UNZIP_BYTES) throw new Error('zip 解压后体积过大，已拒绝');
    return { name: e.name, data };
  });
}

/** 旧内置 TG 频道配置（config.tgChannels 启用项 + 盘搜频道）→ 频道名列表，供 telegram 插件首次安装迁移 */
function migrateLegacyTgChannels() {
  try {
    const cfg = require('./config').get();
    const names = [];
    const seen = new Set();
    const add = n => {
      const name = String(n || '').trim().replace(/^@/, '');
      if (/^[A-Za-z0-9_]{3,64}$/.test(name) && !seen.has(name)) { seen.add(name); names.push(name); }
    };
    for (const c of cfg.tgChannels || []) if (c && c.enabled !== false) add(c.name || c);
    if (cfg.pansouEnabled !== false) for (const n of cfg.pansouChannels || []) add(n);
    return names.slice(0, 30);
  } catch { return []; }
}

/**
 * 从 zip Buffer 安装插件。zip 结构：根目录 plugin.json，或单层文件夹内 plugin.json。
 * 同 id 已存在 = 升级覆盖（保留启用状态与配置，覆盖前先停用）。
 */
async function installFromZip(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new Error('安装包为空');
  if (buf.length > MAX_ZIP_BYTES) throw new Error('安装包过大（上限 ' + Math.round(MAX_ZIP_BYTES / 1024 / 1024) + 'MB）');
  ensureDirs();
  let files = unzipPlugin(buf);
  // 去掉公共单层目录前缀（如 my-plugin/plugin.json）
  const manifestFile = files.find(f => f.name === 'plugin.json')
    || files.find(f => /^[^/]+\/plugin\.json$/.test(f.name));
  if (!manifestFile) throw new Error('zip 里没有 plugin.json，不是插件包');
  const prefix = manifestFile.name.slice(0, -'plugin.json'.length);
  if (prefix) files = files.filter(f => f.name.startsWith(prefix)).map(f => ({ ...f, name: f.name.slice(prefix.length) }));
  files = files.filter(f => f.name && !f.name.startsWith('__MACOSX/'));
  let raw;
  try { raw = JSON.parse(files.find(f => f.name === 'plugin.json').data.toString('utf8')); }
  catch (e) { throw new Error('plugin.json 解析失败：' + e.message); }
  let manifest;
  try { manifest = validateManifest(raw, null); }
  catch (e) {
    // 未知权限等版本类问题写警告日志，前端 toast 同步提示先更新主程序
    if (e.message.includes('请先一键更新主程序')) logger.warn('plugin', '插件安装被拦截：' + e.message);
    throw e;
  }
  checkAppVersion(manifest.name, manifest.minAppVersion, '插件「' + manifest.name + '」安装');
  if (!files.some(f => f.name === manifest.entry)) throw new Error('zip 里缺少入口文件：' + manifest.entry);
  return withPluginLock(manifest.id, () => installParsedZip(files, manifest));
}

async function installParsedZip(files, manifest) {
  const dest = path.join(PLUGINS_DIR, manifest.id);
  const existed = fs.existsSync(dest);
  await unloadOne(manifest.id);
  // 先写临时目录校验，再整体替换，避免半成品
  const tmp = path.join(PLUGINS_DIR, '.install-' + manifest.id + '-' + process.pid);
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    for (const f of files) {
      const abs = path.join(tmp, f.name);
      if (!(abs === tmp || abs.startsWith(tmp + path.sep))) throw new Error('不安全路径：' + f.name);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.data);
    }
    readManifest(tmp, manifest.id); // 落盘后再校验一遍
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  let state = db.getPluginState(manifest.id);
  if (!state) {
    // TG 频道搜索原为内置功能：首次安装时把旧设置里的频道自动迁移进插件配置并启用，避免用户重填
    const migrated = manifest.id === 'telegram' ? migrateLegacyTgChannels() : [];
    if (migrated.length) {
      state = { enabled: true, config: { channels: migrated.join('\n') } };
      db.setPluginState(manifest.id, state);
      logger.info('plugin', '已把旧设置里的 TG 频道迁移到插件配置（' + migrated.length + ' 个：' + migrated.join('、') + '）并自动启用');
    } else {
      db.setPluginState(manifest.id, { enabled: false, config: {} });
    }
  }
  logger.info('plugin', '插件已' + (existed ? '升级' : '安装') + '：「' + manifest.name + '」v' + manifest.version + '（' + (state && state.enabled ? '保持启用' : '默认禁用，去插件中心启用') + '）');
  // 升级前是启用状态的，重新加载新代码；加载失败隔离并关掉启用
  if (state && state.enabled) {
    try { await loadOne(scan().get(manifest.id)); }
    catch (e) {
      loadErrors.set(manifest.id, e.message);
      db.setPluginState(manifest.id, { enabled: false, config: state.config || {} });
      logger.error('plugin', '插件「' + manifest.id + '」升级后加载失败，已禁用：' + e.message, e);
    }
  }
  return publicInfo(scan().get(manifest.id));
}

/** 从 https URL 安装（限大小、限重定向由 proxyFetch 处理） */
async function installFromUrl(url, fetchImpl) {
  const u = String(url || '').trim();
  if (!/^https:\/\//i.test(u)) throw new Error('只允许 https 地址安装插件');
  const doFetch = fetchImpl || require('./proxy-fetch').proxyFetch;
  const resp = await doFetch(u, { signal: AbortSignal.timeout(60000) });
  if (!resp.ok) throw new Error('下载插件包失败 HTTP ' + resp.status);
  const len = Number(resp.headers.get('content-length') || 0);
  if (len > MAX_ZIP_BYTES) throw new Error('安装包过大（上限 ' + Math.round(MAX_ZIP_BYTES / 1024 / 1024) + 'MB）');
  const buf = Buffer.from(await resp.arrayBuffer());
  return installFromZip(buf);
}

/* ---------------- 运行时接入 ---------------- */

/** 全部已启用插件的资源搜索源并发搜索，失败隔离，返回原始条目 [{url,name,sizeText,receiveCode,source}] */
async function searchPluginResources(query) {
  const sources = [...loaded.values()].flatMap(r => r.resourceSources);
  if (!sources.length) return [];
  const settled = await Promise.allSettled(sources.map(async s => {
    const found = await withTimeout(s.fn(query), SOURCE_TIMEOUT_MS, '插件资源源「' + s.name + '」');
    return (Array.isArray(found) ? found : []).slice(0, 100).map(x => ({ ...x, source: '插件·' + s.name }));
  }));
  const out = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      out.push(...r.value);
      logger.info('plugin', '插件「' + sources[i].name + '」搜索《' + query.title + '》找到 ' + r.value.length + ' 条');
    } else {
      logger.warn('plugin', '插件「' + sources[i].name + '」搜索《' + query.title + '》失败（不影响其他来源）：' + (r.reason && r.reason.message || r.reason));
    }
  });
  return out;
}

/**
 * 执行工具类插件的动作（插件设置弹窗按钮）。插件必须已启用并加载。
 * 返回动作函数的返回值（字符串或对象），前端回显；失败抛错并记日志。
 */
async function runAction(id, actionId, params) {
  const runtime = loaded.get(id);
  if (!runtime) throw new Error('插件未启用或未加载，请先启用插件');
  const action = runtime.actions.find(a => a.id === String(actionId || ''));
  if (!action) throw new Error('插件没有这个动作：' + actionId);
  if (action.running) throw new Error('插件动作「' + action.label + '」正在执行中，请等它完成后再试');
  const info = scan().get(id);
  const name = info && info.manifest ? info.manifest.name : id;
  logger.info('plugin', '插件「' + name + '」执行动作「' + action.label + '」');
  action.running = true;
  try {
    const result = await runLocked(() => action.fn(params || {}), ACTION_TIMEOUT_MS, '插件动作「' + action.label + '」',
      () => { action.running = false; });
    const message = typeof result === 'string' ? result : (result && result.message) || '执行完成';
    logger.info('plugin', '插件「' + name + '」动作「' + action.label + '」完成：' + String(message).slice(0, 300));
    return result == null ? { message } : result;
  } catch (e) {
    logger.warn('plugin', '插件「' + name + '」动作「' + action.label + '」失败：' + e.message);
    throw e;
  }
}

/* ---------------- 在线插件（GitHub 索引） ---------------- */

const ONLINE_INDEX_URL = 'https://raw.githubusercontent.com/ttt7788/pan115/main/plugins-index.json';
const ONLINE_DOWNLOAD_PREFIX = 'https://raw.githubusercontent.com/ttt7788/pan115/main/';

/** 版本比较：a>b 返回 1，a<b 返回 -1，相等 0（按点分段数字比较，非数字段按字符串） */
function compareVersion(a, b) {
  const pa = String(a || '0').split('.'), pb = String(b || '0').split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || '0', y = pb[i] || '0';
    const nx = Number(x), ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) { if (nx !== ny) return nx > ny ? 1 : -1; }
    else if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/** 规范化在线索引条目（只接受本仓库 raw 下载地址，防索引被篡改指向第三方包） */
function normalizeOnlineEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  if (!ID_RE.test(id)) return null;
  const downloadUrl = String(raw.downloadUrl || '').trim();
  if (!downloadUrl.startsWith(ONLINE_DOWNLOAD_PREFIX) || downloadUrl.includes('..')) return null;
  return {
    id,
    name: String(raw.name || id).slice(0, 80),
    version: String(raw.version || '0.0.0').slice(0, 32),
    author: String(raw.author || '').slice(0, 80),
    description: String(raw.description || '').slice(0, 500),
    // 在线索引权限不做过滤：含未知权限说明插件需要新版主程序，卡片上要能提示先更新
    permissions: Array.isArray(raw.permissions) ? raw.permissions.map(String) : [],
    minAppVersion: VERSION_RE.test(String(raw.minAppVersion || '').trim()) ? String(raw.minAppVersion).trim() : '',
    downloadUrl
  };
}

/** 给 GitHub raw 地址加时间戳防 CDN/代理缓存（新插件发布后索引不更新的常见原因） */
function cacheBust(url) {
  return url + (url.includes('?') ? '&' : '?') + 't=' + Date.now();
}
const NO_CACHE_HEADERS = { 'Cache-Control': 'no-cache', Pragma: 'no-cache' };

/** 拉取在线插件索引并标注本机安装状态（未安装/已安装/可升级）；每次拉取都防缓存，刷新即最新 */
async function onlineList(fetchImpl) {
  const doFetch = fetchImpl || require('./proxy-fetch').proxyFetch;
  const resp = await doFetch(cacheBust(ONLINE_INDEX_URL), {
    headers: NO_CACHE_HEADERS,
    signal: AbortSignal.timeout(30000)
  });
  if (!resp.ok) throw new Error('在线插件索引拉取失败 HTTP ' + resp.status + '（检查统一代理或稍后再试）');
  const data = await resp.json().catch(() => null);
  const entries = (data && Array.isArray(data.plugins) ? data.plugins : [])
    .map(normalizeOnlineEntry).filter(Boolean);
  const installed = new Map(list().map(p => [p.id, p]));
  return entries.map(e => {
    const cur = installed.get(e.id);
    return {
      ...e,
      installed: !!cur,
      installedVersion: cur ? cur.version : '',
      enabled: cur ? !!cur.enabled : false,
      upgradable: !!cur && compareVersion(e.version, cur.version) > 0,
      appVersion: APP_VERSION,
      appCompatible: (!e.minAppVersion || compareVersion(APP_VERSION, e.minAppVersion) >= 0)
        && e.permissions.every(p => KNOWN_PERMISSIONS.includes(p))
    };
  });
}

/** 按 id 从在线索引安装/升级（下载地址以索引为准，不接受前端传任意地址） */
async function installOnline(id, fetchImpl) {
  if (!ID_RE.test(String(id || ''))) throw new Error('插件 id 不合法');
  const entries = await onlineList(fetchImpl);
  const entry = entries.find(e => e.id === id);
  if (!entry) throw new Error('在线索引里没有这个插件：' + id);
  // 下载前先查主程序版本：不足直接提示先更新主程序，不浪费下载
  checkAppVersion(entry.name, entry.minAppVersion, '插件「' + entry.name + '」在线安装');
  const badPerms = entry.permissions.filter(p => !KNOWN_PERMISSIONS.includes(p));
  if (badPerms.length) {
    const msg = '插件「' + entry.name + '」需要主程序新版本支持（未知权限声明：' + badPerms.join('、')
      + '，当前主程序 v' + APP_VERSION + '）。请先一键更新主程序，再安装/更新插件。';
    logger.warn('plugin', '插件「' + entry.name + '」在线安装被拦截：' + msg);
    throw new Error(msg);
  }
  logger.info('plugin', '在线安装插件：「' + entry.name + '」v' + entry.version);
  // zip 同样防缓存，避免装到 CDN 里的旧版本包
  const doFetch = fetchImpl || require('./proxy-fetch').proxyFetch;
  return installFromUrl(cacheBust(entry.downloadUrl), (url, opts) =>
    doFetch(url, { ...opts, headers: { ...NO_CACHE_HEADERS, ...(opts && opts.headers) } }));
}

module.exports = {
  API_VERSION, APP_VERSION, PLUGINS_DIR, KNOWN_PERMISSIONS, checkAppVersion, appVersionMessage,
  init, list, setEnabled, saveConfig, uninstall,
  installFromZip, installFromUrl, onlineList, installOnline, compareVersion, normalizeOnlineEntry, ONLINE_INDEX_URL,
  searchPluginResources, runAction,
  validateManifest, unzipPlugin, parseDailyTime, _tickSchedules: tickSchedules,
  _loaded: loaded, _unloadOne: unloadOne, _scan: scan,
  _migrateLegacyTgChannels: migrateLegacyTgChannels
};
