'use strict';
/**
 * 订阅 / 转存同一流水线：选 115 资源（订阅自动选最佳；点某条「转存」则指定该条优先）
 * → 转存待整理 → 整理分类落位 → 生成 STRM。坏链自动换下一条；
 * 低置信进待确认（可人工确认/跳过）；只移动不删除；
 * 已入库时自动洗版只认严格更优，手动指定资源转存视为人工洗版。
 */
const config = require('./config');
const db = require('./db');
const pan = require('./pan115');
const organize = require('./organize');
const strm = require('./strm');
const notify = require('./notify').notify;
const search = require('./search');
const quality = require('./quality');
const logger = require('./logger');
const metadata = require('./metadata');
const resourceGroup = require('./resource-group');
const linkCheck = require('./link-check');

const running = new Set();
const rerunQueue = new Map(); // titleId -> {origin, opts} 运行中再次触发时排队，结束后重跑一次
const retryTimers = new Map(); // titleId -> 定时器（临时失败重试 / 无资源定时再找共用，同一订阅只保留一个，取消订阅时统一清掉）

/* 并发互斥（审计修复）：
 * - 整理全局锁：finishOrganize / organizePending / 手动整理 / 离线回调统一串行，
 *   避免两处同时落位同一批文件、重复生成 STRM 或互相移走旧版。AsyncLocalStorage 做可重入，
 *   organizePending 持锁时内部调 finishOrganize 不自死锁。
 * - 建目录串行锁：ensureDirs / 分类目录创建全局串行，防并发建同名目录产生重复目录/cid 互相覆盖。
 * - title 级占用复用 running 集合：流水线、待确认确认、手动整理待整理、手动整理（非系统转存）
 *   都先占用 title，skipReview/cancelSubscription 同样检查，避免整理中途跳过/取消。 */
const { AsyncLocalStorage } = require('async_hooks');
const lockContext = new AsyncLocalStorage();
let organizeChain = Promise.resolve();
function withOrganizeLock(fn) {
  const store = lockContext.getStore() || {};
  if (store.organize) return fn();
  const run = organizeChain.then(() => lockContext.run({ ...store, organize: true }, fn));
  organizeChain = run.then(() => {}, () => {});
  return run;
}
let dirsChain = Promise.resolve();
function withDirsLock(fn) {
  const store = lockContext.getStore() || {};
  if (store.dirs) return fn();
  const run = dirsChain.then(() => lockContext.run({ ...store, dirs: true }, fn));
  dirsChain = run.then(() => {}, () => {});
  return run;
}
function isTitleRunning(titleId) { return running.has(titleId); }
function tryAcquireTitle(titleId) {
  if (running.has(titleId)) return false;
  running.add(titleId);
  return true;
}
function releaseTitle(titleId) {
  running.delete(titleId);
  const again = rerunQueue.get(titleId);
  if (again) {
    rerunQueue.delete(titleId);
    setImmediate(() => processSubscription(titleId, again.origin, again.opts).catch(() => {}));
  }
}

/** 清理手动指定残留：成功/终局出口统一调用，避免下一次自动运行误用旧指定 */
function clearPreferred(detail) {
  if (!detail) return;
  delete detail.preferredResourceId;
  delete detail.preferredResourceIds;
}
/** 临时失败自动重试上限：超过后改走长间隔再找新资源，不无限 10 分钟重试同一批候选 */
function maxTempRetries() {
  const v = Number(process.env.PAN115_MAX_TEMP_RETRIES);
  return Number.isFinite(v) && v >= 0 ? v : 12;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 临时失败重试退避（毫秒）：默认 5s/15s，共试 3 次；测试可用环境变量缩短，如 PAN115_RETRY_DELAYS_MS=1,1 */
function retryDelays() {
  const raw = process.env.PAN115_RETRY_DELAYS_MS;
  if (raw != null && raw !== '') {
    const list = raw.split(',').map(x => Number(x.trim())).filter(x => Number.isFinite(x) && x >= 0);
    if (list.length) return list;
  }
  return [5000, 15000];
}
/** shareReceive 后等落盘再列一次的间隔；测试可用 PAN115_TRANSFER_SETTLE_MS 缩短 */
function settleMs() {
  const v = Number(process.env.PAN115_TRANSFER_SETTLE_MS);
  return Number.isFinite(v) && v >= 0 ? v : 3000;
}
/** 全部候选失败后自动再试的间隔；测试可用 PAN115_RETRY_LATER_MS 缩短 */
function retryLaterMs() {
  const v = Number(process.env.PAN115_RETRY_LATER_MS);
  return Number.isFinite(v) && v > 0 ? v : 10 * 60 * 1000;
}
/** 自动查找仍无资源（未上映/资源还没出）后再次查找的间隔：默认 6 小时，避免高频搜 TG；测试可用 PAN115_SEARCH_AGAIN_MS 缩短 */
function searchAgainMs() {
  const v = Number(process.env.PAN115_SEARCH_AGAIN_MS);
  return Number.isFinite(v) && v > 0 ? v : 6 * 60 * 60 * 1000;
}
function humanDelay(ms) {
  if (ms >= 60 * 60 * 1000) return '约 ' + Math.round(ms / 360000) / 10 + ' 小时';
  if (ms >= 60 * 1000) return '约 ' + Math.round(ms / 60000) + ' 分钟';
  return '约 ' + Math.max(1, Math.round(ms / 1000)) + ' 秒';
}

/* 确凿坏链 errno：分享不存在/已取消/已删除/过期、违规。其余（含提取码错误）必须复核后才可标坏链 */
const CERTAIN_DEAD_ERRNOS = new Set([4100010, 4100026, 50038]);

/**
 * 坏链判定复核：标记 dead 前必须确认，避免把可用分享误标。
 * - 确凿 errno → dead；
 * - 提取码错误（4100008）/「分享内无文件·无视频」等疑似坏链 → 用记录的 receiveCode 复核 shareList 顶层：
 *   顶层有条目（尤其文件夹）→ 不是坏链，按临时失败重试；顶层为空或复核仍报提取码错误/确凿 errno → dead；
 * - 复核本身网络/临时失败 → 不标坏链；
 * - 其他错误（网络、接口异常等）→ 不是坏链。
 * 返回 { dead, reason }，reason 为可读说明（标坏链或不标的原因）。
 */
async function verifyDead(cand, err) {
  // 确定性不可用（已转存核对分享内无视频等）：重试同一条不会变好，标记不可用换下一条/再找新资源，不走临时重试
  if (err && err.unusable) return { dead: true, unusable: true, reason: err.message };
  const errno = Number(err && err.errno) || 0;
  if (CERTAIN_DEAD_ERRNOS.has(errno)) return { dead: true, reason: err.message };
  const suspect = errno === 4100008 || !!(err && err.dead) || pan.DEAD_ERRNOS.has(errno);
  if (!suspect) return { dead: false, reason: '非坏链错误：' + (err && err.message) };
  let top;
  try {
    top = await pan.shareList(cand.shareCode, cand.receiveCode, 0);
  } catch (e2) {
    const errno2 = Number(e2 && e2.errno) || 0;
    if (CERTAIN_DEAD_ERRNOS.has(errno2)) return { dead: true, reason: e2.message };
    if (errno2 === 4100008) return { dead: true, reason: '复核仍报提取码错误，确认坏链' };
    return { dead: false, reason: '坏链复核失败（' + e2.message + '），不标坏链，按临时失败重试' };
  }
  if (top && top.list && top.list.length) {
    return { dead: false, reason: '复核分享顶层有 ' + top.list.length + ' 个条目，不是坏链，按临时失败重试' };
  }
  return { dead: true, reason: '复核分享顶层为空，确认坏链（' + (err && err.message) + '）' };
}


/** 本地文件系统错误（STRM 目录权限/磁盘满/只读等）：与资源好坏无关，不换候选、不重复转存 */
const LOCAL_FS_CODES = new Set(['EACCES','EPERM','ENOSPC','EROFS','ENOTDIR','EISDIR','ENAMETOOLONG','ELOOP','EDQUOT','EFBIG']);
function isLocalFsError(e) {
  if (!e) return false;
  if (e.localFs) return true;
  return LOCAL_FS_CODES.has(e.code) && ['mkdir','open','write','writeFile','rename','unlink','rmdir','access','stat'].includes(e.syscall || 'mkdir');
}
/** 本地目录写失败：置 failed 写明原因，修好权限后点重试继续（已转存文件在待整理复用） */
function failLocalFs(title, sub, detail, e) {
  detail.lastError = '本地 STRM 目录写入失败：' + e.message + '。已停止处理（不换资源、不重复转存），请修好目录权限后点重试，已转存文件会复用。';
  delete detail.nextRetryAt;
  logger.error('strm', '《' + title.title + '》' + detail.lastError, e);
  logEvent(detail, detail.lastError);
  setStatus(sub, 'failed', detail);
  notify('failed', '处理失败：《' + title.title + '》' + detail.lastError);
}
/** 转存前预检 STRM 目录可写，避免转存完才发现本地写不了 */
function preflightStrm(title, sub, detail) {
  try { strm.assertWritable(); return true; }
  catch (e) { if (isLocalFsError(e)) { failLocalFs(title, sub, detail, e); return false; } throw e; }
}

/** 安排定时重跑流水线（同一订阅只保留一个定时器，新安排覆盖旧的） */
function scheduleTimer(titleId, origin, delay, label) {
  const old = retryTimers.get(titleId);
  if (old) clearTimeout(old);
  const timer = setTimeout(() => {
    retryTimers.delete(titleId);
    const sub = db.getSubscription(titleId);
    // done 但缺集（部分集已入库、缺集待补）同样要能被定时器唤醒补集，不能卡死在 done
    const doneWithMissing = sub && sub.status === 'done' && sub.detail
      && ((Array.isArray(sub.detail.missingEpisodes) && sub.detail.missingEpisodes.length > 0)
        || (Array.isArray(sub.detail.missingSeasons) && sub.detail.missingSeasons.length > 0));
    if (!sub || (sub.status !== 'waiting' && sub.status !== 'failed' && !doneWithMissing)) return;
    logger.info('transfer', label + '（' + titleId + '）');
    processSubscription(titleId, origin).catch(() => {});
  }, delay);
  if (timer.unref) timer.unref();
  retryTimers.set(titleId, timer);
  return Date.now() + delay;
}
/** 全部候选临时失败：置 waiting 并安排定时自动再试；连续临时失败有上限，超限改长间隔再找新资源 */
function scheduleRetry(titleId, origin, detail) {
  detail.tempRetryCount = (detail.tempRetryCount || 0) + 1;
  if (detail.tempRetryCount > maxTempRetries()) {
    detail.retryCapped = true;
    return scheduleSearchAgain(titleId, origin, detail);
  }
  delete detail.retryCapped;
  delete detail.nextSearchAt;
  detail.nextRetryAt = scheduleTimer(titleId, origin, retryLaterMs(), '定时自动重试订阅');
  return detail.nextRetryAt;
}
/** 自动查找仍无可用资源：长间隔后自动再找（重跑流水线会再次搜索），不走 10 分钟临时失败重试 */
function scheduleSearchAgain(titleId, origin, detail, delayOverride) {
  const delay = Number.isFinite(delayOverride) && delayOverride >= 0 ? delayOverride : searchAgainMs();
  detail.nextSearchAt = scheduleTimer(titleId, origin, delay, '定时自动再找资源');
  detail.nextRetryAt = detail.nextSearchAt;
  return detail.nextSearchAt;
}
function hasRetryTimer(titleId) { return retryTimers.has(titleId); }

function logEvent(detail, msg) {
  detail.events = detail.events || [];
  detail.events.push({ at: Date.now(), msg });
  if (detail.events.length > 80) detail.events = detail.events.slice(-80);
}

function setStatus(sub, status, detail) {
  detail.statusText = {
    waiting: '等待资源', transferring: '转存中', organizing: '整理中',
    needs_review: '待确认', done: '已完成', failed: '异常'
  }[status] || status;
  db.updateSubscription(sub.id, status, detail);
  sub.status = status; sub.detail = detail;
}

/** 多维画质判定分（分辨率→HDR→片源→编码→音频→帧率→字幕→体积档，见 quality.js） */
function effectiveScore(resource) {
  return quality.qualityOfResource(resource, config.get().wash).compareScore;
}
function qualityInfo(resource) {
  return quality.qualityOfResource(resource, config.get().wash);
}

/**
 * 洗版判定：已入库版本 vs 候选。
 * manual=true（用户点某条转存）→ 人工指定，允许替换；
 * 自动 → 必须开启自动洗版且候选严格更优。
 */
function washDecision({ currentScore, candidateScore, enabled, manual, sameResource, keepEarlierOnTie = true, existingUnknown = false }) {
  if (sameResource) return { wash: false, reason: '已是当前入库版本' };
  if (manual) return { wash: true, reason: '手动指定资源转存（人工洗版）' };
  // 已有入库文件但画质分未知（如手动整理入库）：不能按首次入库自动洗版，保留现有（补缺集走 merge，不受此限）
  if (existingUnknown) return { wash: false, reason: '已有入库版本但画质未知，保留现有' };
  if (currentScore == null) return { wash: true, reason: '首次入库' };
  if (!enabled) return { wash: false, reason: '自动洗版已关闭' };
  if (candidateScore > currentScore) return { wash: true, reason: '新资源严格更优，自动洗版' };
  if (candidateScore === currentScore && !keepEarlierOnTie) return { wash: true, reason: '同级且未开启保留先到，自动洗版' };
  return { wash: false, reason: '已有版本不劣于新资源，保留现有' };
}

/** 已入库季集集合 */
function existingSeasonInfo(titleId) {
  const strm = db.listStrmFiles(titleId).filter(f => f.episode > 0);
  return {
    seasons: new Set(strm.map(f => f.season)),
    episodes: new Set(strm.map(f => f.season + ':' + f.episode)),
    strm
  };
}
/** 标题已知总季数时还缺哪些季（无季信息返回 []，不臆测） */
function missingSeasonsOf(title, titleId) {
  if (!title || title.mediaType !== 'tv' || !title.seasons || !title.seasons.length) return [];
  const have = existingSeasonInfo(titleId).seasons;
  return title.seasons.map(x => Number(x.season)).filter(n => n > 0 && !have.has(n));
}
/**
 * 多季包/单季包落位前按季过滤：缺季全收、已有季仅在洗版判定通过（手动或严格更优）时替换，
 * 其余已有季文件跳过不重复落位/生成 STRM。返回 { plan, keptSeasons, washSeasons, skippedExisting }。
 */
function filterPlanByExisting(plan, title, detail, cand, manual) {
  const ex = existingSeasonInfo(title.id);
  if (!ex.episodes.size) return { plan, keptSeasons: [...new Set(plan.actions.filter(a => a.episode > 0).map(a => a.season))], washSeasons: [], skippedExisting: 0 };
  const washCfg = config.get().wash;
  const candScore = effectiveScore(cand);
  const seasonScore = season => {
    const by = detail.usedScoreBySeason || {};
    return by[season] != null ? by[season] : (detail.usedScore != null ? detail.usedScore : null);
  };
  const washSeasons = new Set();
  const kept = [];
  const skipped = [...(plan.skipped || [])];
  let skippedExisting = 0;
  for (const a of plan.actions) {
    if (a.episode > 0 && ex.episodes.has(a.season + ':' + a.episode)) {
      const decision = washDecision({
        currentScore: seasonScore(a.season), candidateScore: candScore,
        enabled: !!(washCfg && washCfg.enabled), manual: !!manual,
        sameResource: Number(detail.usedResourceId) === Number(cand.id),
        keepEarlierOnTie: !washCfg || washCfg.keepEarlierOnTie !== false,
        existingUnknown: seasonScore(a.season) == null
      });
      if (!decision.wash) {
        skippedExisting++;
        skipped.push({ fileId: a.fileId, name: a.fromName, reason: '该季集已入库且未达洗版标准，跳过不重复落位' });
        continue;
      }
      washSeasons.add(a.season);
    }
    kept.push(a);
  }
  // 字幕动作跟随对应集：集被跳过则字幕也跳过
  const keptEpKeys = new Set(kept.filter(a => a.episode > 0 && !a.subtitle).map(a => a.season + ':' + a.episode));
  const finalActions = kept.filter(a => {
    if (a.subtitle && a.episode > 0 && !keptEpKeys.has(a.season + ':' + a.episode)) {
      skipped.push({ fileId: a.fileId, name: a.fromName, reason: '对应集已跳过，字幕不重复落位' });
      return false;
    }
    return true;
  });
  return {
    plan: { ...plan, actions: finalActions, skipped },
    keptSeasons: [...new Set(finalActions.filter(a => a.episode > 0).map(a => a.season))],
    washSeasons: [...washSeasons], skippedExisting
  };
}

/**
 * 确保媒体库下某个二级分类目录存在（如 电影/华语电影），不存在自动创建。
 * cid 缓存进 config.categoryCids 复用；每次调用仍逐级 ensureDir 核对，
 * 用户在网盘删了目录也能自动重建。创建失败抛明确错误，不静默。
 */
function ensureCategoryPath(libraryCid, relPath) { return withDirsLock(() => ensureCategoryPathInner(libraryCid, relPath)); }
async function ensureCategoryPathInner(libraryCid, relPath) {
  const parts = String(relPath || '').split('/').map(x => x.trim()).filter(Boolean);
  if (!parts.length) throw new Error('创建分类目录失败：分类路径为空');
  let pid = String(libraryCid);
  const created = [];
  const cache = { ...(config.get().categoryCids || {}) };
  let cacheChanged = false;
  try {
    for (let i = 0; i < parts.length; i++) {
      const r = await pan.ensureDir(pid, parts[i]);
      pid = String(r.id);
      const prefix = parts.slice(0, i + 1).join('/');
      if (r.created) created.push(prefix);
      if (cache[prefix] !== pid) { cache[prefix] = pid; cacheChanged = true; }
    }
  } catch (e) {
    throw new Error('创建分类目录失败：媒体库/' + parts.join('/') + '（' + e.message + '）');
  }
  if (cacheChanged) config.save({ categoryCids: cache });
  return { id: pid, created };
}

/* 本进程已核对过的分类目录集合，避免同一轮流水线反复列目录 */
let categoryVerifiedKey = '';

/**
 * 按二级分类规则（YAML + 兜底分类）在媒体库下自动建齐全部分类目录。
 * 返回 { cids: {分类路径: cid}, created: [本次新建的路径] }。
 * 任一目录创建失败：其余继续尝试，最后抛汇总错误（明确事件，不静默失败）。
 */
function ensureAllCategoryDirs(libraryCid) { return withDirsLock(() => ensureAllCategoryDirsInner(libraryCid)); }
async function ensureAllCategoryDirsInner(libraryCid) {
  const paths = organize.categoryPaths();
  const key = String(libraryCid) + '|' + paths.join('|');
  const cached = config.get().categoryCids || {};
  if (categoryVerifiedKey === key && paths.every(p => cached[p])) {
    return { cids: cached, created: [] };
  }
  const created = [];
  const failures = [];
  for (const p of paths) {
    try {
      const r = await ensureCategoryPath(libraryCid, p);
      created.push(...r.created);
    } catch (e) { failures.push(e.message); }
  }
  if (failures.length) {
    throw new Error('二级分类目录自动创建失败 ' + failures.length + ' 处：' + failures.join('；'));
  }
  categoryVerifiedKey = key;
  return { cids: config.get().categoryCids || {}, created: [...new Set(created)] };
}

/** 只读核对分类目录是否已存在（整理预览标注用，不创建任何目录） */
async function existingCategoryPaths(libraryCid) {
  const existing = new Set();
  if (!libraryCid) return existing;
  // 逐级列到分类规则的最深层（最多 4 层），预览标注与实际建目录口径一致
  let level = [{ id: libraryCid, path: '' }];
  for (let depth = 0; depth < 4 && level.length; depth++) {
    const next = [];
    for (const dir of level) {
      try {
        const { list } = await pan.listDir(dir.id);
        for (const e of list.filter(x => x.isDir)) {
          const p = dir.path ? dir.path + '/' + e.name : e.name;
          // 只深入分类目录（规则目录的前缀），片名目录不再往下列
          const isCategoryPrefix = organize.categoryPaths().some(cp => cp === p || cp.startsWith(p + '/'));
          if (isCategoryPrefix) { existing.add(p); next.push({ id: e.id, path: p }); }
        }
      } catch { /* 子目录列取失败时按不存在处理，预览标注将自动创建 */ }
    }
    level = next;
  }
  return existing;
}

/** 确保 115 目录结构：<root>/待整理、<root>/媒体库、<root>/冗余数据 + 媒体库下二级分类目录，cid 缓存进 config */
function ensureDirs() { return withDirsLock(() => ensureDirsInner()); }
async function ensureDirsInner() {
  const cfg = config.get();
  const cached = cfg.dirCids || {};
  let dirCids = cached;
  if (!(cached.root && cached.pending && cached.library && cached.redundant && cached.existing)) {
    const root = cached.root ? { id: cached.root } : await pan.ensureDir('0', cfg.rootDirName);
    const pending = cached.pending ? { id: cached.pending } : await pan.ensureDir(root.id, cfg.dirs.pending);
    const library = cached.library ? { id: cached.library } : await pan.ensureDir(root.id, cfg.dirs.library);
    const redundant = cached.redundant ? { id: cached.redundant } : await pan.ensureDir(root.id, cfg.dirs.redundant);
    const existing = cached.existing ? { id: cached.existing } : await pan.ensureDir(root.id, cfg.dirs.existing || '已存在');
    dirCids = { root: root.id, pending: pending.id, library: library.id, redundant: redundant.id, existing: existing.id };
    config.save({ dirCids });
  }
  // 转存/整理时按二级分类规则自动创建分类目录（已存在则复用缓存 cid）
  const cats = await ensureAllCategoryDirs(dirCids.library);
  return { ...dirCids, categoryCids: cats.cids, createdCategoryDirs: cats.created };
}

/** 把一个分享转存到待整理下的订阅子目录，返回转存后的文件列表 */
async function transferCandidate(resource, pendingCid, subId) {
  const info = await pan.shareInfo(resource.shareCode, resource.receiveCode);
  // shareInfo 的 fileCount 对文件夹分享可能为 0、list 也可能为空，不能据此判坏链，一律以 shareList 顶层为准
  const top = await pan.shareList(resource.shareCode, resource.receiveCode, 0);
  if (!top.list.length) throw Object.assign(new Error('分享内无文件'), { dead: true });
  // 工作目录按候选隔离：不同资源不混装；同一候选重试/重启恢复时复用已转存文件，不重复转存
  const workDir = await pan.ensureDir(pendingCid, 'sub-' + subId + '-' + resource.id);
  let files = await pan.listRecursive(workDir.id);
  if (files.some(f => organize.isVideo(f.name))) {
    logger.info('transfer', '待整理已有该资源转存文件，复用不重复转存（' + files.length + ' 个文件）');
    return { workDirId: workDir.id, files, shareTitle: info.title, reused: true };
  }
  await pan.shareReceive(resource.shareCode, resource.receiveCode, top.list.map(x => x.id), workDir.id);
  files = await pan.listRecursive(workDir.id);
  if (!files.some(f => organize.isVideo(f.name))) {
    // 转存可能异步落盘：等数秒再列一次
    await sleep(settleMs());
    files = await pan.listRecursive(workDir.id);
  }
  if (files.length && !files.some(f => organize.isVideo(f.name))) {
    // 已转存落盘且核对无视频：确定性不可用，重试同一条不会变好，标记不可用换下一条/再找新资源
    throw Object.assign(new Error('分享内无视频文件（已转存核对 ' + files.length + ' 个文件），标记不可用'), { unusable: true });
  }
  // files 为空：可能仍在异步落盘，按临时失败重试（有上限），不误标
  return { workDirId: workDir.id, files, shareTitle: info.title };
}

/** 整理落位：按二级分类规则自动建分类目录 + 片名/Season 目录，批量改名、批量移动（只移动不删除） */
async function applyPlan(plan, libraryCid) {
  const dirCache = new Map();
  async function cidFor(relDir) {
    if (dirCache.has(relDir)) return dirCache.get(relDir);
    const parts = relDir.split('/').filter(Boolean);
    try {
      // 前两级是二级分类目录（自动创建并缓存 cid），其后是片名目录 / Season 目录（同样自动创建）
      const catParts = parts.slice(0, 2);
      let pid = (await ensureCategoryPath(libraryCid, catParts.join('/'))).id;
      for (const part of parts.slice(2)) {
        const r = await pan.ensureDir(pid, part);
        pid = String(r.id);
      }
      dirCache.set(relDir, pid);
      return pid;
    } catch (e) {
      throw new Error('整理落位建目录失败：媒体库/' + relDir + '（' + e.message + '）');
    }
  }
  const byDir = new Map();
  for (const a of plan.actions) {
    if (!byDir.has(a.relDir)) byDir.set(a.relDir, []);
    byDir.get(a.relDir).push(a.fileId);
  }
  // 先把全部分类/片名/Season 目录建好，建目录失败时不改名、不移动，文件原样留在待整理
  const targetCids = new Map();
  for (const relDir of byDir.keys()) targetCids.set(relDir, await cidFor(relDir));
  await pan.renameMany(plan.actions.map(a => ({ id: a.fileId, name: a.toName })));
  for (const [relDir, ids] of byDir) {
    await pan.move(targetCids.get(relDir), ids);
  }
  for (const a of plan.actions) {
    try { const info = await pan.getFileInfo(a.fileId); if (info.pickcode) a.pickcode = info.pickcode; } catch { /* 忽略 */ }
  }
}

/** 落位完成收尾（全局整理锁内执行）：洗版旧版移冗余、生成 STRM、记当前版本与洗版历史、写整理记录。
 * opts: merge=补集/补新季合并落位（不洗旧版、不虚高 usedScore）；washReplace=明确洗版；
 * washScopeKeys=['季:集',...] 洗版范围（缺省按 plan 季集推导，电影为全部）；
 * usedScore=本次落位版本分（单集组传各集最低分，防代表集虚高）；preserveScore=仍有范围外旧集保留时 usedScore 取低者；
 * seasonScores={季:分} 更新分季画质分（merge 时取低者，洗版时以新分为准）。 */
function finishOrganize(title, sub, detail, plan, cand, origin, washReason, opts = {}) {
  return withOrganizeLock(() => finishOrganizeInner(title, sub, detail, plan, cand, origin, washReason, opts));
}
async function finishOrganizeInner(title, sub, detail, plan, cand, origin, washReason, opts = {}) {
  const dirs = await ensureDirs();
  if (dirs.createdCategoryDirs && dirs.createdCategoryDirs.length) {
    logEvent(detail, '已按二级分类规则自动创建目录：' + dirs.createdCategoryDirs.map(p => '媒体库/' + p).join('、'));
    logger.info('organize', '按二级分类规则自动创建目录：' + dirs.createdCategoryDirs.map(p => '媒体库/' + p).join('、'));
  }
  const candScore = opts.usedScore != null ? opts.usedScore : effectiveScore(cand);
  // 洗版范围限定目标季/集：plan 含季集时旧版只处理同季同集，绝不误洗其他季；电影（无季集）处理全部旧版
  const planEpKeys = new Set(plan.actions.filter(a => a.episode > 0).map(a => a.season + ':' + a.episode));
  const scopeKeys = opts.washScopeKeys ? new Set(opts.washScopeKeys) : planEpKeys;
  const allOldStrm = db.listStrmFiles(title.id);
  const oldStrm = scopeKeys.size
    ? allOldStrm.filter(f => scopeKeys.has(f.season + ':' + f.episode))
    : (planEpKeys.size ? [] : allOldStrm);
  const inferredWash = !!detail.usedResourceId && detail.usedResourceId !== cand.id
    && !(detail.usedResourceIds || []).includes(cand.id);
  // plan 季集与已入库集无重叠（补新季/补缺集/洗版集全部失败只补到缺集）：按 merge 处理，不虚高版本分
  const effectiveMerge = !!opts.merge || (planEpKeys.size > 0 && allOldStrm.length > 0 && oldStrm.length === 0);
  // 无旧版可替换（如补新季/补缺集）不算洗版，不写洗版历史、不移旧文件
  const isWash = !effectiveMerge && oldStrm.length > 0
    && (opts.washReplace != null ? !!opts.washReplace : inferredWash);
  const prevVersion = detail.currentVersion || null;
  await applyPlan(plan, dirs.library);
  const made = strm.generateStrm(title, sub.id, plan.actions, origin);
  let washedOldCount = 0;
  if (isWash) {
    // 新版已落位并生成 STRM 后才处理旧版：旧文件移冗余、旧 STRM 记录删除（同路径已被新版复用的保留）
    const newIds = new Set(made.map(m => m.id));
    const stale = oldStrm.filter(f => !newIds.has(f.id));
    const newFileIds = new Set(plan.actions.map(a => String(a.fileId)));
    const oldFileIds = [...new Set(stale.map(f => String(f.fileId)).filter(id => !newFileIds.has(id)))];
    if (oldFileIds.length) await pan.move(dirs.redundant, oldFileIds);
    strm.removeStrmRecords(stale, new Set(made.map(m => m.relPath)));
    washedOldCount = oldFileIds.length;
    logEvent(detail, '洗版：旧版 ' + oldFileIds.length + ' 个文件移入冗余数据（' + washReason + '）');
    logger.info('wash', '洗版替换：《' + title.title + '》旧版 ' + oldFileIds.length + ' 个文件移入冗余数据（' + washReason + '）');
  }
  // 落位/STRM/旧版处理全部成功后才写洗版历史与版本信息，整理中途失败不留假历史
  if (isWash) {
    detail.washHistory = detail.washHistory || [];
    detail.washHistory.push({
      at: Date.now(), from: prevVersion,
      to: { resourceId: cand.id, name: opts.versionName || cand.name, quality: qualityInfo(cand).quality, score: candScore, displayScore: qualityInfo(cand).displayScore, grade: qualityInfo(cand).grade },
      reason: washReason, scope: [...scopeKeys]
    });
    if (detail.washHistory.length > 50) detail.washHistory = detail.washHistory.slice(-50);
    db.addOrganizeRecord({ subscriptionId: sub.id, titleId: title.id, kind: 'wash', detail: { reason: washReason, to: cand.name, scope: [...scopeKeys], oldFiles: washedOldCount } });
  }
  if (opts.usedResourceIds) detail.usedResourceIds = opts.usedResourceIds;
  else if (cand.id) detail.usedResourceIds = [...new Set([...(detail.usedResourceIds || []), cand.id])];
  // merge 补集/补新季：保留原 usedResourceId/currentVersion，usedScore 取低者防虚高（旧集仍是低画质）
  if (!effectiveMerge && cand.id) detail.usedResourceId = cand.id;
  else if (!detail.usedResourceId && cand.id) detail.usedResourceId = cand.id;
  const hasOutsideOld = allOldStrm.some(f => !scopeKeys.has(f.season + ':' + f.episode));
  if ((effectiveMerge || (opts.preserveScore && hasOutsideOld) || (isWash && planEpKeys.size > 0 && hasOutsideOld)) && detail.usedScore != null) {
    detail.usedScore = Math.min(detail.usedScore, candScore);
  } else {
    detail.usedScore = candScore;
  }
  if (!effectiveMerge || !detail.currentVersion) {
    detail.currentVersion = { resourceId: cand.id, name: opts.versionName || cand.name, quality: qualityInfo(cand).quality, score: detail.usedScore, displayScore: qualityInfo(cand).displayScore, grade: qualityInfo(cand).grade, summary: qualityInfo(cand).summary, at: Date.now() };
  }
  if (opts.seasonScores) {
    detail.usedScoreBySeason = detail.usedScoreBySeason || {};
    for (const [season, score] of Object.entries(opts.seasonScores)) {
      const old = detail.usedScoreBySeason[season];
      const seasonHasOutsideOld = allOldStrm.some(f => String(f.season) === String(season) && !scopeKeys.has(f.season + ':' + f.episode));
      detail.usedScoreBySeason[season] = (old != null && (effectiveMerge || seasonHasOutsideOld)) ? Math.min(old, score) : score;
    }
  }
  detail.tempRetryCount = 0;
  delete detail.retryCapped;
  detail.strmCount = db.listStrmFiles(title.id).length;
  detail.skipped = plan.skipped;
  delete detail.pendingPlan;
  logEvent(detail, '完成：落位 ' + plan.actions.length + ' 个文件，生成 ' + made.length + ' 个 STRM（' + (plan.categoryReason || '') + '）');
  db.addOrganizeRecord({
    subscriptionId: sub.id, titleId: title.id, kind: 'organize',
    detail: { files: plan.actions.length, strm: made.length, category: plan.categoryReason || '', actions: plan.actions.map(a => a.fromName + ' → ' + a.relDir + '/' + a.toName) }
  });
  // STRM 生成后自动补齐海报/NFO/字幕（失败不回滚主流程，状态可重试）
  try {
    detail.extras = await metadata.ensureExtras(title, made);
    logEvent(detail, '补齐海报/NFO/字幕：' + detail.extras.message);
    db.addOrganizeRecord({ subscriptionId: sub.id, titleId: title.id, kind: 'extras', detail: { message: detail.extras.message, subtitle: detail.extras.subtitle.state } });
  } catch (e) {
    detail.extras = { poster: 'failed', fanart: 'failed', seasonPoster: 'failed', nfo: 'failed', subtitle: { state: 'failed', detail: e.message, files: [] }, message: '补齐异常：' + e.message, updatedAt: Date.now() };
    logEvent(detail, '补齐海报/NFO/字幕异常（不影响入库）：' + e.message);
    logger.error('metadata', '补齐异常：《' + title.title + '》' + e.message, e);
  }
  setStatus(sub, 'done', detail);
  logger.info('organize', '整理完成：《' + title.title + '》落位 ' + plan.actions.length + ' 个文件，STRM ' + made.length + ' 个（' + (plan.categoryReason || '') + '）');
  notify('organizeDone', '整理完成：《' + title.title + '》已入库，生成 ' + made.length + ' 个 STRM');
  return made;
}

/* 转存并发信号量 + 单日上限 */
let transferActive = 0;
const transferWaiters = [];
async function acquireTransferSlot() {
  const limit = Math.max(1, config.get().transferConcurrency || 2);
  if (transferActive < limit && !transferWaiters.length) { transferActive++; return; }
  await new Promise(r => transferWaiters.push(r)); // 名额由 release 直接交接，不再自增
}
function releaseTransferSlot() {
  const next = transferWaiters.shift();
  if (next) { next(); return; } // 交接给队首，active 不变
  transferActive = Math.max(0, transferActive - 1);
}

/**
 * 一键全部转存一组单集资源：逐集转存（坏链换同集其他候选、单集失败不阻塞其他集）
 * → 合并整理落位同一 Season 目录 → 生成全部 STRM → 补齐海报/NFO/字幕。
 * washReplace=true 时已入库集也进 todo 真正替换（范围只限目标季/集）；
 * 否则只补缺集/补新季 merge 落位，不动已入库集，usedScore 不虚高。
 */
async function processGroupResources({ title, sub, detail, candidates, targetIds, origin, manual, washReplace }) {
  const wash = config.get().wash;
  const byId = new Map(candidates.map(r => [Number(r.id), r]));
  const targets = targetIds.map(id => byId.get(Number(id))).filter(Boolean)
    .map(r => ({ r, info: resourceGroup.identify(r, title, wash) }))
    .filter(x => x.info.episode != null)
    .sort((a, b) => a.info.season - b.info.season || a.info.episode - b.info.episode);
  if (!targets.length) return false;
  const season = targets[0].info.season;
  const existingEps = new Set(db.listStrmFiles(title.id).filter(f => f.episode > 0).map(f => f.season + ':' + f.episode));
  const usedIds = new Set((detail.usedResourceIds || []).map(Number));
  const keyOf = x => x.info.season + ':' + x.info.episode;
  const already = targets.filter(x => existingEps.has(keyOf(x)));
  // 洗版：已入库集也要转存替换，但目标资源本身就是已用资源时跳过（防同资源反复洗版）
  const todo = washReplace
    ? targets.filter(x => !existingEps.has(keyOf(x)) || !usedIds.has(Number(x.r.id)))
    : targets.filter(x => !existingEps.has(keyOf(x)));
  const targetEps = targets.map(x => x.info.episode);
  const targetKeys = targets.map(keyOf);
  detail.groupProgress = {
    season, seasons: [...new Set(targets.map(x => x.info.season))],
    total: targets.length, episodes: targetEps,
    already: already.map(x => x.info.episode), done: [], failed: [], missing: []
  };
  if (already.length && !washReplace) {
    logEvent(detail, '一键全部转存：' + already.length + ' 集已入库跳过（' + already.map(x => resourceGroup.epLabel(x.info.episode)).join('、') + '）');
    logger.info('transfer', '《' + title.title + '》一键全部转存：' + already.length + ' 集已入库，跳过不重复转存');
  }
  if (!todo.length) {
    detail.missingEpisodes = [];
    detail.groupProgress.missing = [];
    delete detail.lastError;
    logEvent(detail, '一键全部转存：所选 ' + targets.length + ' 集全部已入库，无需重复转存');
    setStatus(sub, 'done', detail);
    return true;
  }
  if (!preflightStrm(title, sub, detail)) return true;
  const dirs = await ensureDirs();
  if (dirs.createdCategoryDirs && dirs.createdCategoryDirs.length) {
    logEvent(detail, '已按二级分类规则自动创建目录：' + dirs.createdCategoryDirs.map(p => '媒体库/' + p).join('、'));
  }
  // 同集备选候选（组外其他链接），坏链时换
  const targetIdSet = new Set(targetIds.map(Number));
  const alternatives = new Map();
  for (const r of candidates) {
    if (targetIdSet.has(Number(r.id))) continue;
    const info = resourceGroup.identify(r, title, wash);
    if (info.episode == null || info.pack) continue;
    const k = info.season + ':' + info.episode;
    if (!alternatives.has(k)) alternatives.set(k, []);
    alternatives.get(k).push(r);
  }
  for (const list of alternatives.values()) list.sort((a, b) => effectiveScore(b) - effectiveScore(a));

  logEvent(detail, (manual ? '一键全部转存' : '订阅自动转存单集组') + '：S' + String(season).padStart(2, '0')
    + ' 共 ' + targets.length + ' 集（' + targetEps.map(resourceGroup.epLabel).join('、') + '），待转存 ' + todo.length + ' 集'
    + (washReplace ? '（含洗版替换已入库集）' : ''));
  logger.info('transfer', '《' + title.title + '》' + (manual ? '一键全部转存' : '自动转存单集组') + '：S'
    + String(season).padStart(2, '0') + ' 待转存 ' + todo.length + '/' + targets.length + ' 集');

  const seasonScoreOf = s => {
    const bySeason = detail.usedScoreBySeason || {};
    if (bySeason[s] != null) return bySeason[s];
    return detail.usedScore != null ? detail.usedScore : null;
  };
  const collected = []; // {cand, files, episode, season}
  const failed = [];
  let tempFailure = false; // 有临时失败（非坏链）：安排定时自动再试
  for (const { r, info } of todo) {
    const label = 'S' + String(info.season).padStart(2, '0') + resourceGroup.epLabel(info.episode);
    const epKey = info.season + ':' + info.episode;
    const replacing = existingEps.has(epKey); // 本集是洗版替换而非补集
    setStatus(sub, 'transferring', detail);
    const attempts = [r, ...(alternatives.get(epKey) || [])].slice(0, 4);
    let ok = false, lastErr = null;
    for (const cand of attempts) {
      if (ok) break;
      // 候选逐条重判洗版：替换已入库集时，手动指定目标本身可人工洗版；
      // 备选候选（含手动组失败后的备选）必须严格更优于该季现有版本，不自动用更差资源洗版。
      // 补缺集不做洗版判定，任何可用候选都能补（与洗版解耦）。
      if (replacing && !(manual && Number(cand.id) === Number(r.id))) {
        const decision = washDecision({
          currentScore: seasonScoreOf(info.season),
          candidateScore: effectiveScore(cand),
          enabled: !!(wash && wash.enabled),
          manual: false,
          sameResource: usedIds.has(Number(cand.id)),
          keepEarlierOnTie: !wash || wash.keepEarlierOnTie !== false,
          existingUnknown: seasonScoreOf(info.season) == null
        });
        if (!decision.wash) {
          lastErr = new Error(label + ' 备选资源未严格更优，保留现有版本（' + decision.reason + '）');
          logEvent(detail, lastErr.message);
          logger.info('wash', '《' + title.title + '》' + lastErr.message);
          continue;
        }
      }
      const delays = retryDelays();
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
          await acquireTransferSlot();
          let files;
          try { ({ files } = await transferCandidate(cand, dirs.pending, sub.id)); }
          finally { releaseTransferSlot(); }
          const videos = files.filter(f => organize.isVideo(f.name));
          if (!videos.length) throw Object.assign(new Error('分享内无视频文件（已转存核对），标记不可用'), { unusable: true });
          collected.push({ cand, files, episode: info.episode, season: info.season });
          detail.groupProgress.done.push(info.episode);
          logEvent(detail, label + ' 转存完成（' + collected.length + '/' + todo.length + '）');
          logger.info('transfer', '《' + title.title + '》' + label + ' 转存完成（' + collected.length + '/' + todo.length + '）');
          ok = true;
          break;
        } catch (e) {
          lastErr = e;
          if (isLocalFsError(e)) { failLocalFs(title, sub, detail, e); return true; }
          const verdict = await verifyDead(cand, e);
          if (verdict.dead) {
            db.markResourceDead(cand.id, verdict.reason);
            logger.warn('transfer', '《' + title.title + '》' + label + ' ' + (verdict.unusable ? '资源不可用已标记' : '坏链已确认并标记') + '，换同集下一条：' + verdict.reason);
            logEvent(detail, label + ' ' + (verdict.unusable ? '资源不可用，换同集下一条：' : '坏链已确认，换同集下一条：') + verdict.reason);
            break; // 换同集下一条候选
          }
          tempFailure = true;
          if (attempt < delays.length) {
            logger.warn('transfer', '《' + title.title + '》' + label + ' 转存临时失败（' + verdict.reason + '），'
              + Math.round(delays[attempt] / 1000) + ' 秒后重试同一条（第 ' + (attempt + 2) + '/' + (delays.length + 1) + ' 次）');
            logEvent(detail, label + ' 转存临时失败，重试同一条：' + e.message);
            await sleep(delays[attempt]);
            continue;
          }
          logger.error('transfer', '《' + title.title + '》' + label + ' 转存失败（已重试 ' + (delays.length + 1) + ' 次），换同集下一条：' + e.message, e);
          logEvent(detail, label + ' 转存失败，换同集下一条：' + e.message);
        }
      }
    }
    if (!ok) {
      failed.push({ episode: info.episode, season: info.season, error: lastErr ? lastErr.message : '未知错误' });
      detail.groupProgress.failed.push({ episode: info.episode, season: info.season, error: lastErr ? lastErr.message : '未知错误' });
    }
    setStatus(sub, 'transferring', detail);
  }

  if (!collected.length) {
    // 洗版集全部失败但旧版仍在：不算缺集，保留旧版完成；补集失败才是缺集
    const missingTodo = todo.filter(x => !existingEps.has(keyOf(x)));
    detail.lastError = '一键全部转存：' + todo.length + ' 集全部失败' + (failed.length ? '（' + failed.map(f => resourceGroup.epLabel(f.episode)).join('、') + '）' : '');
    detail.missingEpisodes = missingTodo.map(x => x.info.episode);
    detail.groupProgress.missing = detail.missingEpisodes;
    logEvent(detail, detail.lastError);
    if (tempFailure) {
      scheduleRetry(title.id, origin, detail);
      detail.lastError += detail.retryCapped
        ? '；临时失败重试已达上限，已安排' + humanDelay(searchAgainMs()) + '后自动再找新资源'
        : '；已安排自动重试';
      logEvent(detail, detail.lastError);
    } else if (missingTodo.length) {
      // 全部坏链/不可用：长间隔自动再找新资源补集，不卡死等待
      scheduleSearchAgain(title.id, origin, detail);
      detail.lastError += '；已安排' + humanDelay(searchAgainMs()) + '后自动再找新资源';
      logEvent(detail, detail.lastError);
    }
    setStatus(sub, missingTodo.length ? 'waiting' : 'done', detail);
    notify('failed', '处理失败：《' + title.title + '》' + detail.lastError);
    return true;
  }

  setStatus(sub, 'organizing', detail);
  const allFiles = collected.flatMap(c => c.files);
  const plan = organize.planOrganize(title, allFiles);
  const representative = [...collected].sort((a, b) => effectiveScore(a.cand) - effectiveScore(b.cand))[0].cand;
  const collectedMinScore = Math.min(...collected.map(c => effectiveScore(c.cand)));
  const merge = existingEps.size > 0 && !washReplace;
  // 洗版范围：本次实际收集到的已入库集；范围外仍有旧集保留时 usedScore 取低者防虚高
  const washScopeKeys = collected.filter(c => existingEps.has(c.season + ':' + c.episode))
    .map(c => c.season + ':' + c.episode);
  const hasOutsideExisting = [...existingEps].some(k => !washScopeKeys.includes(k));
  const seasonScores = {};
  for (const c of collected) {
    const sc = effectiveScore(c.cand);
    seasonScores[c.season] = seasonScores[c.season] == null ? sc : Math.min(seasonScores[c.season], sc);
  }
  const pendingExtra = {
    merge, washReplace: !!washReplace && washScopeKeys.length > 0, washScopeKeys,
    usedScore: collectedMinScore, preserveScore: hasOutsideExisting, seasonScores,
    usedResourceIds: [...new Set([...(detail.usedResourceIds || []), ...collected.map(c => c.cand.id)])]
  };
  if (!plan.actions.length) {
    detail.pendingPlan = {
      actions: plan.actions, skipped: plan.skipped, reason: plan.reason,
      category: plan.category, categoryReason: plan.categoryReason,
      workDirId: null, candidateId: representative.id, at: Date.now(), ...pendingExtra
    };
    logEvent(detail, '一键全部转存整理低置信，进待确认：' + plan.reason);
    setStatus(sub, 'needs_review', detail);
    return true;
  }
  if (config.get().organize && config.get().organize.enabled === false) {
    detail.pendingPlan = {
      actions: plan.actions, skipped: plan.skipped, reason: '自动整理已关闭，等待手动整理',
      category: plan.category, categoryReason: plan.categoryReason,
      workDirId: null, candidateId: representative.id, at: Date.now(), ...pendingExtra
    };
    logEvent(detail, '自动整理已关闭，' + collected.length + ' 集文件保留在待整理，进待确认');
    setStatus(sub, 'needs_review', detail);
    return true;
  }
  if (plan.skipped.length) {
    logEvent(detail, '整理跳过 ' + plan.skipped.length + ' 个文件：' + plan.skipped.map(s => s.name + '（' + s.reason + '）').join('；'));
  }
  const versionName = title.title + ' S' + String(season).padStart(2, '0') + ' 共' + targets.length + '集'
    + (qualityInfo(representative).quality ? ' ' + qualityInfo(representative).quality : '');
  try {
    await finishOrganize(title, sub, detail, plan, representative, origin,
      washReplace ? (detail._washReason || '一键全部转存（人工洗版）') : (merge ? '一键全部转存补集' : '首次入库'),
      { ...pendingExtra, versionName });
  } catch (e) {
    if (isLocalFsError(e)) { failLocalFs(title, sub, detail, e); return true; }
    // 整理阶段失败：已转存集不标坏链，安排重试（复用待整理文件），重试有上限
    scheduleRetry(title.id, origin, detail);
    detail.missingEpisodes = todo.filter(x => !existingEps.has(keyOf(x))).map(x => x.info.episode);
    detail.lastError = '整理失败（资源未标坏链）：' + e.message + '，已安排'
      + (detail.retryCapped ? humanDelay(searchAgainMs()) + '后自动再找新资源' : Math.round(retryLaterMs() / 60000) + ' 分钟后自动重试整理');
    logger.error('organize', '《' + title.title + '》' + detail.lastError, e);
    logEvent(detail, detail.lastError);
    db.addOrganizeRecord({ subscriptionId: sub.id, titleId: title.id, kind: 'organize_failed', detail: { reason: e.message } });
    setStatus(sub, 'waiting', detail);
    notify('failed', '处理失败：《' + title.title + '》' + detail.lastError);
    return true;
  }
  const nowEps = new Set(db.listStrmFiles(title.id).filter(f => f.episode > 0).map(f => f.season + ':' + f.episode));
  const missingKeys = targetKeys.filter(k => !nowEps.has(k));
  const missing = missingKeys.map(k => Number(k.split(':')[1]));
  detail.missingEpisodes = missing;
  detail.groupProgress.missing = missing;
  detail.groupProgress.done = [...new Set([...detail.groupProgress.already, ...collected.map(c => c.episode)])].sort((a, b) => a - b);
  if (missing.length) {
    // 缺集不卡死 done：临时失败短间隔重试，坏链/无备选长间隔再找新资源补集
    if (tempFailure) scheduleRetry(title.id, origin, detail);
    else scheduleSearchAgain(title.id, origin, detail);
    detail.lastError = '缺集：' + missing.map(resourceGroup.epLabel).join('、') + ' 未入库，已安排'
      + (tempFailure && !detail.retryCapped ? Math.round(retryLaterMs() / 60000) + ' 分钟后自动重试补集' : humanDelay(searchAgainMs()) + '后自动再找新资源补集');
    logEvent(detail, '一键全部转存完成但缺集：' + missing.map(resourceGroup.epLabel).join('、') + '，' + detail.lastError);
    logger.warn('transfer', '《' + title.title + '》一键全部转存完成但缺集：' + missing.map(resourceGroup.epLabel).join('、'));
  } else {
    delete detail.lastError;
    delete detail.nextRetryAt;
    delete detail.nextSearchAt;
    logEvent(detail, '一键全部转存完成：S' + String(season).padStart(2, '0') + ' ' + targets.length + ' 集全部入库');
    logger.info('transfer', '《' + title.title + '》一键全部转存完成：' + targets.length + ' 集全部入库');
  }
  db.updateSubscription(sub.id, 'done', detail);
  return true;
}

async function processSubscription(titleId, origin, opts = {}) {
  if (running.has(titleId)) { rerunQueue.set(titleId, { origin, opts }); return; }
  running.add(titleId);
  try {
    const title = db.getTitle(titleId);
    const sub = db.getSubscription(titleId);
    if (!title || !sub) return;
    const detail = sub.detail || {};
    const preferredIds = (opts.preferredResourceIds || detail.preferredResourceIds || []).map(Number).filter(Boolean);
    // 单条指定也可能是 preferredResourceIds 只有一个元素，统一按指定资源处理，不自动改选
    const preferredId = opts.preferredResourceId || detail.preferredResourceId
      || (preferredIds.length === 1 ? preferredIds[0] : null);
    if (preferredId || preferredIds.length) detail.tempRetryCount = 0; // 用户手动触发，重置临时重试计数
    const loadCandidates = () => {
      let list = db.listResources(titleId).filter(r => r.panType === '115' && !r.dead && r.shareCode);
      if (quality.washConfig(config.get().wash).excludeCam) {
        // 枪版排除：自动选择不选枪版；用户手动指定该条时仍尊重手动选择
        list = list.filter(r => Number(r.id) === Number(preferredId) || preferredIds.includes(Number(r.id)) || !qualityInfo(r).cam);
      }
      list.sort((a, b) => effectiveScore(b) - effectiveScore(a));
      if (preferredId) {
        const i = list.findIndex(r => r.id === Number(preferredId));
        if (i > 0) list.unshift(list.splice(i, 1)[0]);
      }
      return list;
    };
    let candidates = loadCandidates();
    // 指定资源在开始前就不可用（已标坏链/已删除/不在库）：明确停住，不自动改选其他资源
    if ((preferredId && !candidates.some(r => Number(r.id) === Number(preferredId)))
      || (preferredIds.length > 1 && !candidates.some(r => preferredIds.includes(Number(r.id))))) {
      clearPreferred(detail);
      delete detail._washReason;
      detail.lastError = '指定资源已不可用（坏链或已删除），已停止处理，未自动改选其他资源，请重新选择资源转存';
      logger.warn('transfer', '《' + title.title + '》' + detail.lastError);
      logEvent(detail, detail.lastError);
      setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
      notify('failed', '处理停止：《' + title.title + '》' + detail.lastError);
      return;
    }
    if (preferredIds.length > 1) {
      const missingSpecified = preferredIds.filter(id => !candidates.some(r => Number(r.id) === id));
      if (missingSpecified.length) {
        logEvent(detail, '指定组有 ' + missingSpecified.length + ' 条资源已不可用，将尝试同集备选补齐，补不齐的集会列为缺集');
        logger.warn('transfer', '《' + title.title + '》指定组有 ' + missingSpecified.length + ' 条资源已不可用，尝试同集备选补齐');
      }
    }
    if (!candidates.length && !preferredId && !preferredIds.length) {
      // 卡片直接订阅（没打开过详情页）本地库还没有资源：先自动查找（插件+盘搜，只把 115 入库，磁力不进自动转存）再继续流水线。
      // 已有候选时不重复搜索，避免详情页订阅双搜；手动指定资源时不搜索，尊重指定。
      logger.info('search', '《' + title.title + '》本地库暂无可用 115 资源，正在自动查找资源');
      logEvent(detail, '本地库暂无可用资源，正在自动查找资源…');
      setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
      let found115 = [];
      let foundMagnets = [];
      try {
        const found = await search.searchResources(title.title, title.year, { mediaType: title.mediaType, tmdbId: title.tmdbId, titleId: title.id, force: true });
        found115 = (Array.isArray(found) ? found : (found && found.resources) || [])
          .filter(r => r && r.panType === '115' && r.shareCode);
        foundMagnets = (found && found.magnets) || [];
      } catch (e) {
        // 搜索失败不误标坏链：置 waiting，长间隔后自动再找（已入库但缺集同样安排再找补集）
        detail.lastError = '自动查找资源失败：' + e.message + '，已安排' + humanDelay(searchAgainMs()) + '后自动再找';
        logger.warn('search', '《' + title.title + '》' + detail.lastError);
        logEvent(detail, detail.lastError);
        if (!detail.usedResourceId || (detail.missingEpisodes || []).length) scheduleSearchAgain(titleId, origin, detail);
        setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
        return;
      }
      if (found115.length) db.upsertResources(titleId, found115);
      // 同步详情页资源缓存：只缓存有资源的结果，空结果不写（下次打开详情重新搜索）
      if (found115.length || foundMagnets.length) {
        try {
          const channels = {};
          for (const r of found115) channels[r.source || '其他渠道'] = (channels[r.source || '其他渠道'] || 0) + 1;
          if (foundMagnets.length) channels['磁力'] = foundMagnets.length;
          db.setResourceSearchCache(titleId, channels, foundMagnets);
        } catch { /* 缓存写入失败不影响流水线 */ }
      }
      candidates = loadCandidates();
      if (!candidates.length) {
        detail.lastError = '自动查找后暂无可用 115 资源（可能尚未上映或资源还没出），已安排' + humanDelay(searchAgainMs()) + '后自动再找';
        logger.info('search', '《' + title.title + '》' + detail.lastError);
        logEvent(detail, detail.lastError);
        if (!detail.usedResourceId || (detail.missingEpisodes || []).length) scheduleSearchAgain(titleId, origin, detail);
        setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
        return;
      }
      delete detail.lastError;
      delete detail.nextRetryAt;
      delete detail.nextSearchAt;
      logger.info('search', '《' + title.title + '》自动查找找到 ' + candidates.length + ' 条可用 115 资源，继续转存');
      logEvent(detail, '自动查找找到 ' + candidates.length + ' 条可用资源，继续转存');
    }
    if (!candidates.length) {
      logger.info('transfer', '《' + title.title + '》本地库暂无可用 115 资源，等待补充');
      logEvent(detail, '本地库暂无可用 115 资源，等待补充');
      scheduleSearchAgain(titleId, origin, detail);
      setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
      return;
    }
    // 转存前检测链接：失效直接屏蔽标坏链，自动选资源只选有效链接；手动指定条不预检（尊重重试）
    {
      const preferredSet = new Set([...(preferredId ? [Number(preferredId)] : []), ...preferredIds.map(Number)]);
      const toCheck = candidates.filter(r => !preferredSet.has(Number(r.id)));
      if (toCheck.length) {
        const chk = await linkCheck.checkResources(toCheck, { title: title.title });
        if (chk.dead) logEvent(detail, '链接检测：' + chk.dead + ' 条失效链接已屏蔽，只从有效链接中选资源');
        candidates = candidates.filter(r => !r.dead);
      }
      if (!candidates.length) {
        detail.lastError = '检测后暂无有效 115 资源（失效链接已屏蔽），已安排' + humanDelay(searchAgainMs()) + '后自动再找';
        logger.info('transfer', '《' + title.title + '》' + detail.lastError);
        logEvent(detail, detail.lastError);
        if (!detail.usedResourceId || (detail.missingEpisodes || []).length || (detail.missingSeasons || []).length) scheduleSearchAgain(titleId, origin, detail);
        setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
        return;
      }
    }
    // 资源分组：一键全部转存（手动指定多集）或剧集自动选最佳组（按覆盖缺季选多季包/单季包，其次单集组）
    let groupIds = preferredIds.length > 1 ? preferredIds : null;
    let groupManual = !!groupIds;
    if (!groupIds && !preferredId && title.mediaType === 'tv') {
      const exInfo = existingSeasonInfo(title.id);
      const picked = resourceGroup.pickBestGroup(candidates, title, config.get().wash, {
        seasons: exInfo.seasons, episodes: exInfo.episodes,
        seasonScores: detail.usedScoreBySeason || {}, usedScore: detail.usedScore != null ? detail.usedScore : null,
        washEnabled: !!(config.get().wash && config.get().wash.enabled)
      });
      if (picked && picked.group.kind === 'episodes' && picked.resourceIds.length > 1) {
        groupIds = picked.resourceIds;
        logger.info('transfer', '《' + title.title + '》自动选单集组：' + picked.group.label + '（' + picked.group.episodesText + '），一键全部转存');
      } else if (picked && picked.group.kind === 'pack') {
        const i = candidates.findIndex(r => Number(r.id) === Number(picked.resourceIds[0]));
        if (i > 0) candidates.unshift(candidates.splice(i, 1)[0]);
        logger.info('transfer', '《' + title.title + '》自动优先' + (picked.group.label || '整包') + '资源');
      }
    }
    if (groupIds) {
      const groupCands = candidates.filter(r => groupIds.includes(Number(r.id)));
      const existingEps = new Set(db.listStrmFiles(title.id).filter(f => f.episode > 0).map(f => f.season + ':' + f.episode));
      const targetInfos = groupCands.map(r => ({ r, info: resourceGroup.identify(r, title, config.get().wash) }))
        .filter(x => x.info.episode != null);
      const targetKeys = targetInfos.map(x => x.info.season + ':' + x.info.episode);
      const overlapKeys = targetKeys.filter(k => existingEps.has(k));
      const hasMissing = targetKeys.some(k => !existingEps.has(k));
      let washReplace = false;
      if (groupManual) {
        // 手动组：只有与已入库集重叠才洗版（范围限目标季/集）；补新季/补缺集默认 merge，绝不误洗旧季
        washReplace = overlapKeys.length > 0;
        if (washReplace) detail._washReason = '一键全部转存（人工洗版，仅替换目标季/集）';
        else if (existingEps.size) logEvent(detail, '一键全部转存为补新季/补缺集，合并落位，不替换已入库集');
      } else if (overlapKeys.length) {
        // 自动组洗版：逐季判定，目标季最低分须严格更优于该季现有分（防代表集虚高）
        const washCfg = config.get().wash;
        const bySeason = detail.usedScoreBySeason || {};
        const overlapSeasons = [...new Set(overlapKeys.map(k => Number(k.split(':')[0])))];
        let allBetter = !!(washCfg && washCfg.enabled);
        let reason = '';
        for (const s of overlapSeasons) {
          const currentScore = bySeason[s] != null ? bySeason[s] : (detail.usedScore != null ? detail.usedScore : null);
          const seasonMin = Math.min(...targetInfos.filter(x => x.info.season === s).map(x => effectiveScore(x.r)));
          const decision = washDecision({
            currentScore, candidateScore: seasonMin,
            enabled: !!(washCfg && washCfg.enabled), manual: false, sameResource: false,
            keepEarlierOnTie: !washCfg || washCfg.keepEarlierOnTie !== false,
            existingUnknown: currentScore == null
          });
          reason = decision.reason;
          if (!decision.wash) { allBetter = false; break; }
        }
        if (allBetter) {
          washReplace = true;
          detail._washReason = reason || '新资源严格更优，自动洗版';
        } else if (!hasMissing) {
          // 无缺集且不洗版：保留现有，终局清理指定残留
          logger.info('wash', '《' + title.title + '》单集组洗版判定：' + reason);
          logEvent(detail, reason);
          clearPreferred(detail);
          delete detail._washReason;
          setStatus(sub, 'done', detail);
          return;
        } else {
          // 缺集补齐与洗版判定解耦：组分再低也先补缺集（merge，不虚高 usedScore），不因洗版不通过卡死缺集
          logEvent(detail, '单集组未达洗版标准（' + reason + '），先合并补齐缺集，已入库集保留');
          logger.info('wash', '《' + title.title + '》单集组未达洗版标准，先补缺集：' + reason);
        }
      }
      const handled = await processGroupResources({
        title, sub, detail, candidates, targetIds: groupIds, origin,
        manual: groupManual, washReplace
      });
      if (handled) {
        clearPreferred(detail);
        delete detail._washReason;
        const after = db.getSubscription(titleId);
        if (after) db.updateSubscription(sub.id, after.status, detail);
        return;
      }
      if (groupManual) {
        // 指定组无法识别季集：明确停住，不自动改选单条资源
        clearPreferred(detail);
        delete detail._washReason;
        detail.lastError = '指定组资源无法识别季集，已停止处理，未自动改选其他资源，请重新选择';
        logEvent(detail, detail.lastError);
        logger.warn('transfer', '《' + title.title + '》' + detail.lastError);
        setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
        return;
      }
    }
    if (!preflightStrm(title, sub, detail)) { clearPreferred(detail); delete detail._washReason; db.updateSubscription(sub.id, sub.status, detail); return; }
    const dirs = await ensureDirs();
    if (dirs.createdCategoryDirs && dirs.createdCategoryDirs.length) {
      logEvent(detail, '已按二级分类规则自动创建目录：' + dirs.createdCategoryDirs.map(p => '媒体库/' + p).join('、'));
      logger.info('organize', '按二级分类规则自动创建目录：' + dirs.createdCategoryDirs.map(p => '媒体库/' + p).join('、'));
    }
    const existingStrm = db.listStrmFiles(title.id);
    const existingEps = new Set(existingStrm.filter(f => f.episode > 0).map(f => f.season + ':' + f.episode));
    const usedIds = new Set((detail.usedResourceIds || []).map(Number));
    let lastErr = null;
    let tempFailure = false; // 有临时失败（非坏链）：全部候选失败时安排定时自动再试，不放弃
    let triedAny = false;
    let washSkipReason = '';
    for (const cand of candidates) {
      // 候选逐条分类 + 重判洗版：首选坏链后后续候选转存前重新判定，
      // 自动模式须严格更优；手动指定失败后备选不享受人工洗版，不自动用更差资源洗版。
      const info = resourceGroup.identify(cand, title, config.get().wash);
      const epKey = info.episode != null ? info.season + ':' + info.episode : null;
      const existingSeasons = new Set(existingStrm.filter(f => f.episode > 0).map(f => f.season));
      const packSeasons = info.pack ? (info.seasons || []) : [];
      const packNewSeasons = packSeasons.filter(sn => !existingSeasons.has(sn));
      const packOverlapSeasons = packSeasons.filter(sn => existingSeasons.has(sn));
      // 多季包/单季包含缺季：合并补季（已有季落位前按季过滤，不重复）；全覆盖已有季才走洗版判定
      const isPackMerge = !!(info.pack && existingStrm.length && (packNewSeasons.length || !packSeasons.length));
      const isMergeEp = !!((epKey && existingStrm.length && !existingEps.has(epKey)) || isPackMerge);
      const isWashCand = !isMergeEp && existingStrm.length > 0;
      const candManual = !!preferredId && Number(preferredId) === Number(cand.id);
      let washReason = '首次入库';
      if (isMergeEp) {
        washReason = '补集/补新季合并落位（不替换已入库集）';
      } else if (isWashCand) {
        const bySeason = detail.usedScoreBySeason || {};
        const overlapScores = packOverlapSeasons.map(sn => bySeason[sn] != null ? bySeason[sn] : detail.usedScore).filter(v => v != null);
        const currentScore = epKey && bySeason[info.season] != null ? bySeason[info.season]
          : (overlapScores.length ? Math.min(...overlapScores)
            : (detail.usedScore != null ? detail.usedScore : null));
        const decision = washDecision({
          currentScore, candidateScore: effectiveScore(cand),
          enabled: !!(config.get().wash && config.get().wash.enabled),
          manual: candManual,
          sameResource: Number(detail.usedResourceId) === Number(cand.id) || usedIds.has(Number(cand.id)),
          keepEarlierOnTie: !config.get().wash || config.get().wash.keepEarlierOnTie !== false,
          existingUnknown: currentScore == null
        });
        if (!decision.wash) {
          washSkipReason = decision.reason;
          logEvent(detail, '候选未通过洗版判定，跳过：' + (cand.name || cand.shareCode) + '（' + decision.reason + '）');
          logger.info('wash', '《' + title.title + '》候选未通过洗版判定，跳过：' + (cand.name || '') + '（' + decision.reason + '）');
          continue;
        }
        washReason = decision.reason;
      } else if (Number(detail.usedResourceId) === Number(cand.id)) {
        continue;
      }
      detail._washReason = washReason;
      const finishOpts = {
        merge: isMergeEp && !packOverlapSeasons.length,
        washReplace: isWashCand || packOverlapSeasons.length > 0,
        washScopeKeys: epKey ? [epKey] : undefined,
        preserveScore: existingEps.size > 0 && !epKey,
        seasonScores: epKey ? { [info.season]: effectiveScore(cand) }
          : (packSeasons.length ? Object.fromEntries(packSeasons.map(sn => [sn, effectiveScore(cand)])) : undefined)
      };
      const delays = retryDelays();
      for (let attempt = 0; attempt <= delays.length; attempt++) {
      let phase = 'transfer'; // 转存阶段临时失败重试同一条；整理阶段失败不标坏链、不换候选，安排重试
      try {
        triedAny = true;
        setStatus(sub, 'transferring', detail);
        logEvent(detail, (candManual ? '手动转存指定资源：' : '尝试转存：') + (cand.name || cand.shareCode) + '（' + qualityInfo(cand).quality + '，综合分 ' + qualityInfo(cand).displayScore + '）');
        logger.info('transfer', '《' + title.title + '》' + (candManual ? '手动转存指定资源' : '尝试转存') + '：' + (cand.name || '') + '（' + qualityInfo(cand).quality + '，综合分 ' + qualityInfo(cand).displayScore + '）');
        await acquireTransferSlot();
        let files, workDirId;
        try {
          ({ files, workDirId } = await transferCandidate(cand, dirs.pending, sub.id));
        } finally { releaseTransferSlot(); }
        logger.info('transfer', '转存完成：《' + title.title + '》' + files.length + ' 个文件到待整理，开始整理');
        notify('transferDone', '转存完成：《' + title.title + '》' + files.length + ' 个文件，开始整理');
        const videos = files.filter(f => organize.isVideo(f.name));
        if (!videos.length) throw Object.assign(new Error('分享内无视频文件（已转存核对），标记不可用'), { unusable: true });
        phase = 'organize';
        setStatus(sub, 'organizing', detail);
        let plan = organize.planOrganize(title, files);
        if (title.mediaType === 'tv' && existingStrm.length && plan.actions.some(a => a.episode > 0)) {
          // 多季包一次转存拆各季落位；已有季未达洗版标准的不重复落位/生成 STRM
          const filtered = filterPlanByExisting(plan, title, detail, cand, candManual);
          plan = filtered.plan;
          if (filtered.skippedExisting) {
            logEvent(detail, '按季过滤：' + filtered.skippedExisting + ' 集已入库且未达洗版标准，跳过不重复落位；本次落位季：'
              + (filtered.keptSeasons.map(sn => 'S' + String(sn).padStart(2, '0')).join('、') || '无'));
            logger.info('organize', '《' + title.title + '》按季过滤跳过已入库集 ' + filtered.skippedExisting + ' 集');
          }
          if (filtered.keptSeasons.length) {
            finishOpts.seasonScores = Object.fromEntries(filtered.keptSeasons.map(sn => [sn, effectiveScore(cand)]));
          }
          if (!plan.actions.length) {
            logEvent(detail, '所选资源覆盖的季集全部已入库，无需重复转存落位');
            clearPreferred(detail);
            delete detail._washReason;
            detail.missingSeasons = missingSeasonsOf(title, title.id);
            if (detail.missingSeasons.length) scheduleSearchAgain(titleId, origin, detail);
            setStatus(sub, 'done', detail);
            return;
          }
        }
        if (config.get().organize && config.get().organize.enabled === false) {
          detail.pendingPlan = {
            actions: plan.actions, skipped: plan.skipped, reason: '自动整理已关闭，等待手动整理',
            category: plan.category, categoryReason: plan.categoryReason,
            workDirId, candidateId: cand.id, at: Date.now(), ...finishOpts
          };
          logger.warn('organize', '《' + title.title + '》自动整理已关闭，文件保留在待整理，进待确认');
          logEvent(detail, '自动整理已关闭，文件保留在待整理，进待确认');
          clearPreferred(detail);
          setStatus(sub, 'needs_review', detail);
          return;
        }
        if (plan.confidence === 'low' || !plan.actions.length) {
          if (config.get().organize && config.get().organize.lowConfidence === 'skip') {
            logEvent(detail, '整理低置信且策略为跳过：' + plan.reason + '（文件保留在待整理，未移动）');
            clearPreferred(detail);
            delete detail._washReason;
            setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
            return;
          }
          detail.pendingPlan = {
            actions: plan.actions, skipped: plan.skipped, reason: plan.reason,
            category: plan.category, categoryReason: plan.categoryReason,
            workDirId, candidateId: cand.id, at: Date.now(), ...finishOpts
          };
          logger.warn('organize', '《' + title.title + '》整理低置信，进待确认：' + plan.reason);
          logEvent(detail, '整理低置信，进待确认：' + plan.reason + '（文件保留在待整理，未移动）');
          clearPreferred(detail);
          setStatus(sub, 'needs_review', detail);
          return;
        }
        await finishOrganize(title, sub, detail, plan, cand, origin, washReason, finishOpts);
        if (Array.isArray(detail.missingEpisodes) && detail.missingEpisodes.length) {
          const planEps = new Set(plan.actions.filter(a => a.episode > 0).map(a => a.episode));
          detail.missingEpisodes = detail.missingEpisodes.filter(e => !planEps.has(e));
        }
        detail.missingSeasons = missingSeasonsOf(title, title.id);
        if (detail.missingSeasons.length) {
          logEvent(detail, '还缺季：' + detail.missingSeasons.map(sn => 'S' + String(sn).padStart(2, '0')).join('、')
            + '，已安排' + humanDelay(searchAgainMs()) + '后自动再找补季');
          scheduleSearchAgain(titleId, origin, detail);
        }
        delete detail.lastError;
        if (!detail.missingSeasons || !detail.missingSeasons.length) {
          delete detail.nextRetryAt;
          delete detail.nextSearchAt;
        }
        delete detail._washReason;
        clearPreferred(detail);
        db.updateSubscription(sub.id, 'done', detail);
        return;
      } catch (e) {
        lastErr = e;
        if (isLocalFsError(e)) { clearPreferred(detail); delete detail._washReason; failLocalFs(title, sub, detail, e); return; }
        if (phase === 'organize') {
          // 整理阶段失败：资源本身已转存成功，绝不标坏链、不换更差候选；安排重试（复用待整理文件），重试有上限
          scheduleRetry(titleId, origin, detail);
          if (detail.retryCapped) clearPreferred(detail);
          detail.lastError = '整理失败（资源未标坏链）：' + e.message + '，已安排'
            + (detail.retryCapped ? humanDelay(searchAgainMs()) + '后自动再找新资源' : Math.round(retryLaterMs() / 60000) + ' 分钟后自动重试整理');
          logger.error('organize', '《' + title.title + '》' + detail.lastError, e);
          logEvent(detail, detail.lastError);
          db.addOrganizeRecord({ subscriptionId: sub.id, titleId: title.id, kind: 'organize_failed', detail: { reason: e.message, candidateId: cand.id } });
          setStatus(sub, 'waiting', detail);
          notify('failed', '处理失败：《' + title.title + '》' + detail.lastError);
          return;
        }
        const verdict = await verifyDead(cand, e);
        if (verdict.dead) {
          db.markResourceDead(cand.id, verdict.reason);
          logger.warn('transfer', '《' + title.title + '》' + (verdict.unusable ? '资源不可用已标记' : '坏链已确认并标记') + '，换下一条：' + (cand.name || '') + '（' + verdict.reason + '）');
          logEvent(detail, (verdict.unusable ? '资源不可用，换下一条：' : '坏链已确认，换下一条：') + verdict.reason);
          break; // 换下一条候选（转存前会逐条重判洗版）
        }
        tempFailure = true;
        if (attempt < delays.length) {
          logger.warn('transfer', '《' + title.title + '》转存临时失败（' + verdict.reason + '），'
            + Math.round(delays[attempt] / 1000) + ' 秒后重试同一条（第 ' + (attempt + 2) + '/' + (delays.length + 1) + ' 次）');
          logEvent(detail, '转存临时失败，重试同一条：' + e.message);
          setStatus(sub, 'transferring', detail);
          await sleep(delays[attempt]);
          continue;
        }
        logger.error('transfer', '《' + title.title + '》转存失败，换下一条：' + e.message, e);
        logEvent(detail, '转存失败，换下一条：' + e.message);
        break; // 换下一条候选，不再直接放弃
      }
      }
    }
    if (existingStrm.length && !tempFailure && washSkipReason) {
      // 已有版本保留：其余候选均未通过洗版判定（更差/同版），不转存更差资源，状态完成不误报等待
      clearPreferred(detail);
      delete detail._washReason;
      if (washSkipReason) logEvent(detail, washSkipReason);
      detail.missingSeasons = missingSeasonsOf(title, title.id);
      if (detail.missingSeasons.length) {
        logEvent(detail, '还缺季：' + detail.missingSeasons.map(sn => 'S' + String(sn).padStart(2, '0')).join('、') + '，已安排自动再找补季');
        scheduleSearchAgain(titleId, origin, detail);
      }
      setStatus(sub, 'done', detail);
      return;
    }
    if (tempFailure) {
      scheduleRetry(titleId, origin, detail);
      if (detail.retryCapped) clearPreferred(detail);
      detail.lastError = '全部候选转存失败，已安排 '
        + (detail.retryCapped ? humanDelay(searchAgainMs()) + '后自动再找新资源（临时失败重试已达上限）' : Math.round(retryLaterMs() / 60000) + ' 分钟后自动再试')
        + (lastErr ? '（' + lastErr.message + '）' : '');
      logger.warn('transfer', '《' + title.title + '》' + detail.lastError);
      logEvent(detail, detail.lastError);
      setStatus(sub, 'waiting', detail);
      notify('failed', '处理失败：《' + title.title + '》' + detail.lastError);
      return;
    }
    logger.warn('transfer', '《' + title.title + '》全部 115 资源均为坏链/不可用，等待新资源' + (lastErr ? '（' + lastErr.message + '）' : ''));
    detail.lastError = '全部 115 资源均为坏链/不可用，等待新资源' + (lastErr ? '（' + lastErr.message + '）' : '');
    clearPreferred(detail);
    delete detail._washReason;
    // 长间隔后自动再找新资源（重跑时无可用候选会触发搜索），不用手动重试
    scheduleSearchAgain(titleId, origin, detail);
    detail.lastError += '，已安排' + humanDelay(searchAgainMs()) + '后自动再找';
    logEvent(detail, detail.lastError);
    setStatus(sub, 'waiting', detail);
  } catch (e) {
    const sub = db.getSubscription(titleId);
    if (sub) {
      const detail = sub.detail || {};
      logger.error('system', '流水线异常（' + titleId + '）：' + e.message, e);
      clearPreferred(detail);
      delete detail._washReason;
      detail.lastError = e.message;
      logEvent(detail, '流水线异常：' + e.message);
      setStatus(sub, 'failed', detail);
    }
  } finally {
    running.delete(titleId);
    const again = rerunQueue.get(titleId);
    if (again) {
      rerunQueue.delete(titleId);
      setImmediate(() => processSubscription(titleId, again.origin, again.opts).catch(() => {}));
    }
  }
}

/**
 * 服务重启恢复：转存/整理中途被打断的订阅自动续跑；等待资源且已有可用资源的也续跑；
 * 等待资源且本地无可用资源的（卡片订阅/未上映）恢复定时再找——按 detail.nextSearchAt
 * 的剩余时间安排，已过期或旧版没记时间则重启后约 1 分钟内再找一次，不高频搜 TG。
 * 手动指定资源的等待订阅不自动搜索，不安排再找。
 */
function resumeOnStartup(origin) {
  let n = 0;
  for (const s of db.listSubscriptions()) {
    const stuck = s.status === 'transferring' || s.status === 'organizing';
    const waitingReady = s.status === 'waiting' && db.listResources(s.titleId).some(r => !r.dead && r.shareCode);
    if (stuck || waitingReady) {
      n++;
      logger.info('system', '重启恢复订阅：《' + (s.title || s.titleId) + '》状态 ' + s.status + '，自动续跑');
      setImmediate(() => processSubscription(s.titleId, origin).catch(() => {}));
      continue;
    }
    const detail0 = s.detail || {};
    const doneWithMissing = s.status === 'done' && Array.isArray(detail0.missingEpisodes) && detail0.missingEpisodes.length > 0;
    if (s.status !== 'waiting' && !doneWithMissing) continue;
    const detail = detail0;
    if (detail.preferredResourceId || (detail.preferredResourceIds || []).length) continue;
    if (detail.usedResourceId && !doneWithMissing) continue;
    const remain = detail.nextSearchAt ? detail.nextSearchAt - Date.now() : null;
    const delay = remain != null && remain > 0
      ? Math.min(remain, searchAgainMs())
      : Math.min(searchAgainMs(), 60 * 1000);
    scheduleSearchAgain(s.titleId, origin, detail, delay);
    db.updateSubscription(s.id, doneWithMissing ? 'done' : 'waiting', detail);
    n++;
    logger.info('system', '重启恢复订阅：《' + (s.title || s.titleId) + '》等待资源，已安排' + humanDelay(delay) + '后自动再找');
  }
  return n;
}

/** 订阅（自动选最佳）或转存指定资源（preferredResourceId）——同一条流水线 */
function subscribe(titleId, origin, preferredResourceId, preferredResourceIds) {
  const title = db.getTitle(titleId);
  logger.info('transfer', (preferredResourceIds && preferredResourceIds.length > 1 ? '一键全部转存' : preferredResourceId ? '手动转存' : '订阅') + '：《' + (title ? title.title : titleId) + '》');
  const sub = db.createSubscription(titleId);
  if (preferredResourceId || (preferredResourceIds && preferredResourceIds.length)) {
    const detail = sub.detail || {};
    if (preferredResourceId) { detail.preferredResourceId = Number(preferredResourceId); delete detail.preferredResourceIds; }
    if (preferredResourceIds && preferredResourceIds.length) { detail.preferredResourceIds = preferredResourceIds.map(Number); delete detail.preferredResourceId; }
    db.updateSubscription(sub.id, sub.status === 'done' ? 'done' : 'waiting', detail);
    sub.detail = detail;
  }
  setImmediate(() => processSubscription(titleId, origin, { preferredResourceId, preferredResourceIds }).catch(() => {}));
  return db.getSubscription(titleId) || sub;
}

/** 待确认：人工确认按计划整理 */
async function approveReview(subscriptionId, origin) {
  const sub = db.listSubscriptions().find(s => s.id === Number(subscriptionId));
  if (!sub) throw new Error('订阅不存在');
  if (running.has(sub.titleId)) throw new Error('该订阅正在处理中，请稍后再确认');
  running.add(sub.titleId);
  try { return await approveReviewInner(sub, subscriptionId, origin); }
  finally { releaseTitle(sub.titleId); }
}
async function approveReviewInner(sub, subscriptionId, origin) {
  const detail = sub.detail || {};
  const pending = detail.pendingPlan;
  if (!pending || !pending.actions || !pending.actions.length) throw new Error('没有可确认的整理计划');
  const title = db.getTitle(sub.titleId);
  const cand = db.getResource(pending.candidateId) || { id: pending.candidateId, name: '', quality: '', score: 0 };
  const plan = { actions: pending.actions, skipped: pending.skipped || [], category: pending.category, categoryReason: pending.categoryReason };
  logger.info('organize', '人工确认整理计划，开始落位（订阅 ' + subscriptionId + '）');
  logEvent(detail, '人工确认整理计划，开始落位');
  db.addOrganizeRecord({ subscriptionId: sub.id, titleId: sub.titleId, kind: 'review_approve', detail: { files: plan.actions.length } });
  // 待确认计划携带 merge/洗版范围/版本分（旧计划无此字段时按 plan 季集与已入库集推导，补集不误洗）
  const existingEps = new Set(db.listStrmFiles(sub.titleId).filter(f => f.episode > 0).map(f => f.season + ':' + f.episode));
  const planEpKeys = plan.actions.filter(a => a.episode > 0).map(a => a.season + ':' + a.episode);
  const derivedMerge = planEpKeys.length > 0 && existingEps.size > 0 && !planEpKeys.some(k => existingEps.has(k));
  const finishOpts = {
    merge: pending.merge != null ? !!pending.merge : derivedMerge,
    washReplace: pending.washReplace != null ? !!pending.washReplace : undefined,
    washScopeKeys: pending.washScopeKeys,
    usedScore: pending.usedScore,
    preserveScore: pending.preserveScore,
    seasonScores: pending.seasonScores,
    usedResourceIds: pending.usedResourceIds
  };
  try {
    await finishOrganize(title, sub, detail, plan, cand, origin, detail._washReason || '人工确认', finishOpts);
  } catch (e) {
    logger.error('organize', '人工确认整理失败：' + e.message, e);
    logEvent(detail, '人工确认整理失败：' + e.message + '（文件保留在待整理，未移动）');
    db.addOrganizeRecord({ subscriptionId: sub.id, titleId: sub.titleId, kind: 'organize_failed', detail: { reason: e.message } });
    clearPreferred(detail);
    setStatus(sub, 'needs_review', detail);
    throw e;
  }
  delete detail._washReason;
  clearPreferred(detail);
  db.updateSubscription(sub.id, 'done', detail);
  return db.getSubscription(sub.titleId);
}

/** 待确认：跳过（文件留在待整理，不移动不删除） */
function skipReview(subscriptionId) {
  const sub = db.listSubscriptions().find(s => s.id === Number(subscriptionId));
  if (!sub) throw new Error('订阅不存在');
  if (running.has(sub.titleId)) throw new Error('该订阅正在处理中，请稍后再跳过');
  const detail = sub.detail || {};
  delete detail.pendingPlan;
  delete detail._washReason;
  clearPreferred(detail);
  logEvent(detail, '已跳过本次整理，文件保留在待整理目录');
  db.addOrganizeRecord({ subscriptionId: sub.id, titleId: sub.titleId, kind: 'review_skip', detail: {} });
  setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
  return db.getSubscription(sub.titleId);
}

/**
 * 待整理预览：列待整理下各订阅子目录，按对应影片生成整理计划（不移动任何文件）。
 * 目录尚未创建（从未转存）时返回空，不擅自建目录。
 */
async function previewPending() {
  const cfg = config.get();
  const pendingCid = cfg.dirCids && cfg.dirCids.pending;
  if (!pendingCid) return { items: [], note: '待整理目录尚未创建（首次转存时自动创建）' };
  // 只读核对媒体库分类目录现状，预览里标注哪些将自动创建（预览本身不建目录）
  let existingCats = new Set();
  try { existingCats = await existingCategoryPaths(cfg.dirCids && cfg.dirCids.library); } catch { /* 列取失败按将自动创建标注 */ }
  const { list } = await pan.listDir(pendingCid);
  const items = [];
  for (const entry of list) {
    if (!entry.isDir) {
      items.push({ name: entry.name, confidence: 'low', reason: '待整理根目录下的散文件，未关联订阅', actions: [], skipped: [{ name: entry.name, reason: '未关联订阅' }] });
      continue;
    }
    const m = /^sub-(\d+)(?:-.+)?$/.exec(entry.name);
    const sub = m ? db.listSubscriptions().find(s => s.id === Number(m[1])) : null;
    const files = await pan.listRecursive(entry.id);
    if (!files.length) continue; // 已整理完的空工作目录不进预览，避免误报低置信
    if (!sub) {
      items.push({ name: entry.name, confidence: 'low', reason: '未关联到订阅', actions: [], skipped: files.map(f => ({ name: f.name, reason: '未关联订阅' })) });
      continue;
    }
    const title = db.getTitle(sub.titleId);
    if (!title) {
      items.push({ name: entry.name, confidence: 'low', reason: '订阅对应影片不在本地库', actions: [], skipped: files.map(f => ({ name: f.name, reason: '影片不在本地库' })) });
      continue;
    }
    const plan = organize.planOrganize(title, files);
    const categoryPath = (plan.category || []).join('/');
    const categoryWillCreate = !!categoryPath && !existingCats.has(categoryPath);
    items.push({
      subscriptionId: sub.id, titleId: sub.titleId, title: title.title, name: entry.name,
      confidence: plan.confidence, reason: plan.reason, categoryReason: plan.categoryReason,
      categoryPath, categoryWillCreate,
      actions: plan.actions.map(a => ({
        fromName: a.fromName, toName: a.toName, relDir: a.relDir,
        categoryWillCreate: categoryWillCreate
      })),
      skipped: plan.skipped
    });
  }
  return { items };
}

/** 手动整理待整理：高置信直接落位，低置信转待确认。全局整理锁内执行（离线回调同走此路），逐 title 占用防与流水线/取消并发 */
function organizePending(origin) {
  return withOrganizeLock(() => organizePendingInner(origin));
}
async function organizePendingInner(origin) {
  const preview = await previewPending();
  const results = [];
  for (const item of preview.items) {
    if (!item.subscriptionId) { results.push({ name: item.name, result: 'skipped', reason: item.reason }); continue; }
    if (!tryAcquireTitle(item.titleId)) { results.push({ title: item.title, result: 'skipped', reason: '该订阅正在处理中' }); continue; }
    try {
    const sub = db.getSubscription(item.titleId);
    if (!sub) continue;
    if (item.confidence !== 'high' || !item.actions.length) {
      const detail = sub.detail || {};
      if (sub.status !== 'done') {
        // 重新生成完整计划（含 fileId）存入待确认
        const cfg = config.get();
        const { list } = await pan.listDir(cfg.dirCids.pending);
        const dir = list.find(e => e.isDir && e.name === item.name);
        if (dir) {
          const title = db.getTitle(item.titleId);
          const files = await pan.listRecursive(dir.id);
          const plan = organize.planOrganize(title, files);
          const existingEps = new Set(db.listStrmFiles(item.titleId).filter(f => f.episode > 0).map(f => f.season + ':' + f.episode));
          const planEpKeys = plan.actions.filter(a => a.episode > 0).map(a => a.season + ':' + a.episode);
          detail.pendingPlan = {
            actions: plan.actions, skipped: plan.skipped, reason: plan.reason,
            category: plan.category, categoryReason: plan.categoryReason,
            workDirId: dir.id,
            candidateId: (detail.pendingPlan && detail.pendingPlan.candidateId) || detail.preferredResourceId || detail.usedResourceId || null,
            at: Date.now(),
            merge: planEpKeys.length > 0 && existingEps.size > 0 && !planEpKeys.some(k => existingEps.has(k)),
            washScopeKeys: planEpKeys.length ? planEpKeys : undefined
          };
          logEvent(detail, '手动整理：低置信进待确认：' + plan.reason);
          clearPreferred(detail);
          setStatus(sub, 'needs_review', detail);
        }
      }
      results.push({ title: item.title, result: 'needs_review', reason: item.reason });
      continue;
    }
    // 文件已在待整理，直接按计划落位，不重复转存
    const cfg = config.get();
    const { list } = await pan.listDir(cfg.dirCids.pending);
    const dir = list.find(e => e.isDir && e.name === item.name);
    if (!dir) { results.push({ title: item.title, result: 'skipped', reason: '目录不存在' }); continue; }
    const title = db.getTitle(item.titleId);
    const files = await pan.listRecursive(dir.id);
    const plan = organize.planOrganize(title, files);
    const detail = sub.detail || {};
    const cand = db.getResource((detail.pendingPlan && detail.pendingPlan.candidateId) || detail.preferredResourceId || detail.usedResourceId)
      || db.listResources(item.titleId).find(r => !r.dead)
      || { id: detail.usedResourceId || 0, name: item.title, quality: '', score: 0 };
    logEvent(detail, '手动整理待整理目录，开始落位');
    const existingStrm = db.listStrmFiles(item.titleId);
    const existingEps = new Set(existingStrm.filter(f => f.episode > 0).map(f => f.season + ':' + f.episode));
    const planEpKeys = plan.actions.filter(a => a.episode > 0).map(a => a.season + ':' + a.episode);
    const merge = planEpKeys.length > 0 && existingEps.size > 0 && !planEpKeys.some(k => existingEps.has(k));
    try {
      await finishOrganize(title, sub, detail, plan, cand, origin, merge ? '手动整理补集' : '手动整理', {
        merge,
        washReplace: existingStrm.length > 0 && !merge,
        washScopeKeys: planEpKeys.length ? planEpKeys : undefined
      });
    } catch (e) {
      logEvent(detail, '手动整理失败：' + e.message + '（文件保留在待整理，未移动）');
      db.addOrganizeRecord({ subscriptionId: sub.id, titleId: item.titleId, kind: 'organize_failed', detail: { reason: e.message } });
      setStatus(sub, 'failed', detail);
      results.push({ title: item.title, result: 'failed', reason: e.message });
      continue;
    }
    clearPreferred(detail);
    delete detail._washReason;
    db.updateSubscription(sub.id, 'done', detail);
    results.push({ title: item.title, result: 'done' });
    } finally { releaseTitle(item.titleId); }
  }
  db.addOrganizeRecord({ kind: 'manual', detail: { results } });
  return { results };
}


/**
 * 取消订阅。deleteFiles=true 时连带删除本订阅已入库文件：
 * 115 网盘文件（strm_files.file_id）+ 本地 STRM/海报/NFO/字幕 + 数据库记录。
 * 只删 subscription_id 属于本订阅的记录；单项失败逐项报告不阻塞其余，
 * 网盘删除失败的记录保留（不删本地与记录，避免失去线索），其余照常删除。
 */
async function cancelSubscription(subscriptionId, { deleteFiles = false } = {}) {
  const sub = db.listSubscriptions().find(x => x.id === Number(subscriptionId));
  if (!sub) throw new Error('订阅不存在');
  if (!tryAcquireTitle(sub.titleId)) throw new Error('该订阅正在处理中，请稍后再取消');
  try { return await cancelSubscriptionInner(sub, deleteFiles); }
  finally { releaseTitle(sub.titleId); }
}
async function cancelSubscriptionInner(sub, deleteFiles) {
  // 临时失败重试与无资源定时再找共用 retryTimers，取消时一并清掉
  const timer = retryTimers.get(sub.titleId);
  if (timer) { clearTimeout(timer); retryTimers.delete(sub.titleId); }
  rerunQueue.delete(sub.titleId);
  const titleName = sub.title || sub.titleId;
  if (!deleteFiles) {
    db.deleteSubscription(sub.id);
    logger.info('subscription', '取消订阅：《' + titleName + '》（仅取消，已入库文件保留）');
    return { ok: true, deleteFiles: false, deleted: { pan: 0, local: 0, records: 0 }, failures: [] };
  }
  const all = db.listStrmFiles(sub.titleId);
  const records = all.filter(f => Number(f.subscriptionId) === sub.id);
  const keepRecords = all.filter(f => Number(f.subscriptionId) !== sub.id);
  const failures = [];
  // 115 网盘文件：按 file_id 分组，先批量删，失败再逐个删隔离坏项
  const byFileId = new Map();
  for (const f of records) {
    const fid = String(f.fileId || '');
    if (!fid) continue;
    if (!byFileId.has(fid)) byFileId.set(fid, []);
    byFileId.get(fid).push(f);
  }
  const panOkFileIds = new Set();
  const fileIds = [...byFileId.keys()];
  if (fileIds.length) {
    try {
      await pan.deleteFiles(fileIds);
      fileIds.forEach(id => panOkFileIds.add(id));
    } catch (batchErr) {
      for (const fid of fileIds) {
        try { await pan.deleteFiles([fid]); panOkFileIds.add(fid); }
        catch (e) {
          // 文件已不存在视为已删除
          if (Number(e.errno) === 20018 || e.code === 'ENOENT') panOkFileIds.add(fid);
          else failures.push({ kind: 'pan115', fileId: fid, name: (byFileId.get(fid)[0] || {}).fileName || '', error: e.message });
        }
      }
    }
  }
  const removable = records.filter(f => !f.fileId || panOkFileIds.has(String(f.fileId)));
  const local = strm.removeLocalFilesForRecords(removable, keepRecords);
  for (const f of local.failed) failures.push({ kind: 'local', path: f.path, error: f.error });
  for (const f of removable) db.deleteStrmFile(f.id);
  db.deleteSubscription(sub.id);
  const result = {
    ok: true, deleteFiles: true,
    deleted: { pan: panOkFileIds.size, local: local.deleted.length, records: removable.length },
    failures
  };
  const summary = '取消订阅并删除文件：《' + titleName + '》115 网盘 ' + result.deleted.pan
    + ' 个、本地文件 ' + result.deleted.local + ' 个、记录 ' + result.deleted.records + ' 条'
    + (failures.length ? '，失败 ' + failures.length + ' 项' : '');
  if (failures.length) logger.warn('subscription', summary, failures);
  else logger.info('subscription', summary);
  return result;
}

module.exports = {
  subscribe, processSubscription, resumeOnStartup, ensureDirs, ensureCategoryPath, ensureAllCategoryDirs, existingCategoryPaths, transferCandidate, applyPlan,
  washDecision, effectiveScore, qualityInfo, approveReview, skipReview, previewPending, organizePending, processGroupResources, verifyDead, finishOrganize, setStatus, isLocalFsError, cancelSubscription, hasRetryTimer, searchAgainMs, withOrganizeLock, withDirsLock, isTitleRunning, tryAcquireTitle, releaseTitle, clearPreferred, filterPlanByExisting, missingSeasonsOf, existingSeasonInfo
};
