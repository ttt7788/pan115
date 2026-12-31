'use strict';
const fs = require('fs');
const path = require('path');
const DATA_ROOT = process.env.PAN115_DATA_DIR ? path.resolve(process.env.PAN115_DATA_DIR) : __dirname;
module.exports = {
  DATA_ROOT,
  configPath: path.join(DATA_ROOT, 'config.json'),
  dataDir: path.join(DATA_ROOT, 'data'),
  logDir: process.env.PAN115_LOG_DIR || path.join(DATA_ROOT, 'logs'),
  strmDir: path.join(DATA_ROOT, 'strm'),
  imgCacheDir: path.join(DATA_ROOT, 'data', 'imgcache')
};

/** STRM 输出目录解析：绝对路径（Linux / 开头、Windows 盘符）直接用，相对路径相对数据目录 */
function resolveStrmDir(outputDir) {
  const raw = String(outputDir || 'strm').trim() || 'strm';
  if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) return path.resolve(raw);
  return path.resolve(DATA_ROOT, raw);
}
/** 确保 STRM 输出目录存在（不存在自动创建），失败抛可读错误 */
function ensureStrmDir(outputDir) {
  const abs = resolveStrmDir(outputDir);
  try { fs.mkdirSync(abs, { recursive: true }); }
  catch (e) {
    const reason = e.code === 'EACCES' || e.code === 'EPERM' ? '权限不足' : (e.code || e.message);
    const err = new Error('STRM 输出目录创建失败：' + abs + '（' + reason + '），请检查路径与文件夹权限');
    err.code = e.code; err.syscall = e.syscall || 'mkdir'; err.path = abs; err.localFs = true;
    throw err;
  }
  return abs;
}
/** 飞牛授权文件夹：应用设置里用户授权的目录（TRIM_DATA_ACCESSIBLE_PATHS，冒号分隔） */
function authorizedPaths(env) {
  const e = env || process.env;
  const raw = e.PAN115_AUTHORIZED_PATHS || e.TRIM_DATA_ACCESSIBLE_PATHS || '';
  return String(raw).split(':').map(x => x.trim()).filter(Boolean);
}
/** 飞牛共享目录：config/resource data-share 自动创建并授权（TRIM_DATA_SHARE_PATHS） */
function sharePaths(env) {
  const e = env || process.env;
  const raw = e.PAN115_SHARE_PATHS || e.TRIM_DATA_SHARE_PATHS || '';
  return String(raw).split(':').map(x => x.trim()).filter(Boolean);
}
/** 默认 STRM 输出目录：显式环境变量 > 用户授权文件夹 > 共享目录 > 数据目录下 strm */
function defaultStrmDir(env) {
  const e = env || process.env;
  if (e.PAN115_STRM_DIR) return e.PAN115_STRM_DIR;
  const auth = authorizedPaths(e);
  if (auth.length) return auth[0];
  const share = sharePaths(e);
  if (share.length) return share[0];
  return '';
}
module.exports.resolveStrmDir = resolveStrmDir;
module.exports.ensureStrmDir = ensureStrmDir;
module.exports.authorizedPaths = authorizedPaths;
module.exports.sharePaths = sharePaths;
module.exports.defaultStrmDir = defaultStrmDir;
