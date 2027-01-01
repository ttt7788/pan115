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

const running = new Set();
const rerunQueue = new Map(); // titleId -> {origin, opts} 运行中再次触发时排队，结束后重跑一次
const retryTimers = new Map(); // titleId -> 定时器（临时失败重试 / 无资源定时再找共用，同一订阅只保留一个，取消订阅时统一清掉）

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
    if (!sub || (sub.status !== 'waiting' && sub.status !== 'failed')) return;
    logger.info('transfer', label + '（' + titleId + '）');
    processSubscription(titleId, origin).catch(() => {});
  }, delay);
  if (timer.unref) timer.unref();
  retryTimers.set(titleId, timer);
  return Date.now() + delay;
}
/** 全部候选临时失败：置 waiting 并安排定时自动再试 */
function scheduleRetry(titleId, origin, detail) {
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
function washDecision({ currentScore, candidateScore, enabled, manual, sameResource, keepEarlierOnTie = true }) {
  if (sameResource) return { wash: false, reason: '已是当前入库版本' };
  if (currentScore == null) return { wash: true, reason: '首次入库' };
  if (manual) return { wash: true, reason: '手动指定资源转存（人工洗版）' };
  if (!enabled) return { wash: false, reason: '自动洗版已关闭' };
  if (candidateScore > currentScore) return { wash: true, reason: '新资源严格更优，自动洗版' };
  if (candidateScore === currentScore && !keepEarlierOnTie) return { wash: true, reason: '同级且未开启保留先到，自动洗版' };
  return { wash: false, reason: '已有版本不劣于新资源，保留现有' };
}

/**
 * 确保媒体库下某个二级分类目录存在（如 电影/华语电影），不存在自动创建。
 * cid 缓存进 config.categoryCids 复用；每次调用仍逐级 ensureDir 核对，
 * 用户在网盘删了目录也能自动重建。创建失败抛明确错误，不静默。
 */
async function ensureCategoryPath(libraryCid, relPath) {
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
async function ensureAllCategoryDirs(libraryCid) {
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
  const { list } = await pan.listDir(libraryCid);
  for (const top of list.filter(e => e.isDir)) {
    existing.add(top.name);
    try {
      const sub = await pan.listDir(top.id);
      for (const e of sub.list.filter(x => x.isDir)) existing.add(top.name + '/' + e.name);
    } catch { /* 子目录列取失败时按不存在处理，预览标注将自动创建 */ }
  }
  return existing;
}

/** 确保 115 目录结构：<root>/待整理、<root>/媒体库、<root>/冗余数据 + 媒体库下二级分类目录，cid 缓存进 config */
async function ensureDirs() {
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
    // 转存可能异步落盘：等数秒再列一次，仍无视频由调用方走坏链复核（不直接判 dead）
    await sleep(settleMs());
    files = await pan.listRecursive(workDir.id);
  }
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

/** 落位完成收尾：洗版旧版移冗余、生成 STRM、记当前版本与洗版历史、写整理记录 */
async function finishOrganize(title, sub, detail, plan, cand, origin, washReason, opts = {}) {
  const dirs = await ensureDirs();
  if (dirs.createdCategoryDirs && dirs.createdCategoryDirs.length) {
    logEvent(detail, '已按二级分类规则自动创建目录：' + dirs.createdCategoryDirs.map(p => '媒体库/' + p).join('、'));
    logger.info('organize', '按二级分类规则自动创建目录：' + dirs.createdCategoryDirs.map(p => '媒体库/' + p).join('、'));
  }
  const isWash = !opts.merge && !!detail.usedResourceId && detail.usedResourceId !== cand.id && !(detail.usedResourceIds || []).includes(cand.id);
  const oldStrm = isWash ? db.listStrmFiles(title.id) : [];
  if (isWash) {
    detail.washHistory = detail.washHistory || [];
    detail.washHistory.push({
      at: Date.now(), from: detail.currentVersion || null,
      to: { resourceId: cand.id, name: cand.name, quality: qualityInfo(cand).quality, score: effectiveScore(cand), displayScore: qualityInfo(cand).displayScore, grade: qualityInfo(cand).grade },
      reason: washReason
    });
    db.addOrganizeRecord({ subscriptionId: sub.id, titleId: title.id, kind: 'wash', detail: { reason: washReason, to: cand.name } });
  }
  await applyPlan(plan, dirs.library);
  const made = strm.generateStrm(title, sub.id, plan.actions, origin);
  if (isWash && oldStrm.length) {
    // 新版已落位并生成 STRM 后才处理旧版：旧文件移冗余、旧 STRM 记录删除（同路径已被新版复用的保留）
    const newIds = new Set(made.map(m => m.id));
    const stale = oldStrm.filter(f => !newIds.has(f.id));
    const newFileIds = new Set(plan.actions.map(a => String(a.fileId)));
    const oldFileIds = [...new Set(stale.map(f => String(f.fileId)).filter(id => !newFileIds.has(id)))];
    if (oldFileIds.length) await pan.move(dirs.redundant, oldFileIds);
    strm.removeStrmRecords(stale, new Set(made.map(m => m.relPath)));
    logEvent(detail, '洗版：旧版 ' + oldFileIds.length + ' 个文件移入冗余数据（' + washReason + '）');
    logger.info('wash', '洗版替换：《' + title.title + '》旧版 ' + oldFileIds.length + ' 个文件移入冗余数据（' + washReason + '）');
  }
  detail.usedResourceId = cand.id;
  if (opts.usedResourceIds) detail.usedResourceIds = opts.usedResourceIds;
  detail.usedScore = effectiveScore(cand);
  detail.currentVersion = { resourceId: cand.id, name: opts.versionName || cand.name, quality: qualityInfo(cand).quality, score: effectiveScore(cand), displayScore: qualityInfo(cand).displayScore, grade: qualityInfo(cand).grade, summary: qualityInfo(cand).summary, at: Date.now() };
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
 * 幂等：已入库的集直接跳过，不重复转存。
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
  const already = targets.filter(x => existingEps.has(x.info.season + ':' + x.info.episode));
  const todo = targets.filter(x => !existingEps.has(x.info.season + ':' + x.info.episode));
  const targetEps = targets.map(x => x.info.episode);
  detail.groupProgress = {
    season, total: targets.length, episodes: targetEps,
    already: already.map(x => x.info.episode), done: [], failed: [], missing: []
  };
  if (already.length) {
    logEvent(detail, '一键全部转存：' + already.length + ' 集已入库跳过（' + already.map(x => resourceGroup.epLabel(x.info.episode)).join('、') + '）');
    logger.info('transfer', '《' + title.title + '》一键全部转存：' + already.length + ' 集已入库，跳过不重复转存');
  }
  if (!todo.length) {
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
    + ' 共 ' + targets.length + ' 集（' + targetEps.map(resourceGroup.epLabel).join('、') + '），待转存 ' + todo.length + ' 集');
  logger.info('transfer', '《' + title.title + '》' + (manual ? '一键全部转存' : '自动转存单集组') + '：S'
    + String(season).padStart(2, '0') + ' 待转存 ' + todo.length + '/' + targets.length + ' 集');

  const collected = []; // {cand, files, episode}
  const failed = [];
  let deadCount = 0;
  let tempFailure = false; // 有临时失败（非坏链）：全部失败时安排定时自动再试
  for (const { r, info } of todo) {
    const label = resourceGroup.epLabel(info.episode);
    setStatus(sub, 'transferring', detail);
    const attempts = [r, ...(alternatives.get(info.season + ':' + info.episode) || [])].slice(0, 4);
    let ok = false, lastErr = null;
    for (const cand of attempts) {
      if (ok) break;
      const delays = retryDelays();
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
          await acquireTransferSlot();
          let files;
          try { ({ files } = await transferCandidate(cand, dirs.pending, sub.id)); }
          finally { releaseTransferSlot(); }
          const videos = files.filter(f => organize.isVideo(f.name));
          if (!videos.length) throw Object.assign(new Error('分享内无视频文件'), { dead: true });
          collected.push({ cand, files, episode: info.episode, season: info.season });
          detail.groupProgress.done.push(info.episode);
          logEvent(detail, label + ' 转存完成（' + collected.length + '/' + todo.length + '）');
          logger.info('transfer', '《' + title.title + '》' + label + ' 转存完成（' + collected.length + '/' + todo.length + '）');
          ok = true;
          break;
        } catch (e) {
          lastErr = e;
          const verdict = await verifyDead(cand, e);
          if (verdict.dead) {
            deadCount++;
            db.markResourceDead(cand.id, verdict.reason);
            logger.warn('transfer', '《' + title.title + '》' + label + ' 坏链已确认并标记，换同集下一条：' + verdict.reason);
            logEvent(detail, label + ' 坏链已确认，换同集下一条：' + verdict.reason);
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
      failed.push({ episode: info.episode, error: lastErr ? lastErr.message : '未知错误' });
      detail.groupProgress.failed.push({ episode: info.episode, error: lastErr ? lastErr.message : '未知错误' });
    }
    setStatus(sub, 'transferring', detail);
  }

  if (!collected.length) {
    detail.lastError = '一键全部转存：' + todo.length + ' 集全部失败' + (failed.length ? '（' + failed.map(f => resourceGroup.epLabel(f.episode)).join('、') + '）' : '');
    detail.missingEpisodes = todo.map(x => x.info.episode);
    detail.groupProgress.missing = detail.missingEpisodes;
    logEvent(detail, detail.lastError);
    if (tempFailure) {
      scheduleRetry(title.id, origin, detail);
      detail.lastError += '；已安排自动重试';
      logEvent(detail, '临时失败，已安排 ' + Math.round(retryLaterMs() / 60000) + ' 分钟后自动再试');
    }
    setStatus(sub, 'waiting', detail);
    notify('failed', '处理失败：《' + title.title + '》' + detail.lastError);
    return true;
  }

  setStatus(sub, 'organizing', detail);
  const allFiles = collected.flatMap(c => c.files);
  const plan = organize.planOrganize(title, allFiles);
  const representative = [...collected].sort((a, b) => effectiveScore(b.cand) - effectiveScore(a.cand))[0].cand;
  if (!plan.actions.length) {
    detail.pendingPlan = {
      actions: plan.actions, skipped: plan.skipped, reason: plan.reason,
      category: plan.category, categoryReason: plan.categoryReason,
      workDirId: null, candidateId: representative.id, at: Date.now()
    };
    logEvent(detail, '一键全部转存整理低置信，进待确认：' + plan.reason);
    setStatus(sub, 'needs_review', detail);
    return true;
  }
  if (config.get().organize && config.get().organize.enabled === false) {
    detail.pendingPlan = {
      actions: plan.actions, skipped: plan.skipped, reason: '自动整理已关闭，等待手动整理',
      category: plan.category, categoryReason: plan.categoryReason,
      workDirId: null, candidateId: representative.id, at: Date.now()
    };
    logEvent(detail, '自动整理已关闭，' + collected.length + ' 集文件保留在待整理，进待确认');
    setStatus(sub, 'needs_review', detail);
    return true;
  }
  if (plan.skipped.length) {
    logEvent(detail, '整理跳过 ' + plan.skipped.length + ' 个文件：' + plan.skipped.map(s => s.name + '（' + s.reason + '）').join('；'));
  }
  const merge = existingEps.size > 0 && !washReplace;
  const versionName = title.title + ' S' + String(season).padStart(2, '0') + ' 共' + targets.length + '集'
    + (qualityInfo(representative).quality ? ' ' + qualityInfo(representative).quality : '');
  await finishOrganize(title, sub, detail, plan, representative, origin,
    washReplace ? (detail._washReason || '一键全部转存（人工洗版）') : (merge ? '一键全部转存补集' : '首次入库'),
    { merge, usedResourceIds: [...new Set([...(detail.usedResourceIds || []), ...collected.map(c => c.cand.id)])], versionName });
  const nowEps = new Set(db.listStrmFiles(title.id).filter(f => f.season === season && f.episode > 0).map(f => f.episode));
  const missing = targetEps.filter(e => !nowEps.has(e));
  detail.missingEpisodes = missing;
  detail.groupProgress.missing = missing;
  detail.groupProgress.done = [...new Set([...detail.groupProgress.already, ...collected.map(c => c.episode)])].sort((a, b) => a - b);
  if (missing.length) {
    detail.lastError = '缺集：' + missing.map(resourceGroup.epLabel).join('、') + ' 未入库（坏链或转存失败，可重试或等新资源）';
    logEvent(detail, '一键全部转存完成但缺集：' + missing.map(resourceGroup.epLabel).join('、'));
    logger.warn('transfer', '《' + title.title + '》一键全部转存完成但缺集：' + missing.map(resourceGroup.epLabel).join('、'));
  } else {
    delete detail.lastError;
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
    const preferredId = opts.preferredResourceId || detail.preferredResourceId || null;
    const preferredIds = (opts.preferredResourceIds || detail.preferredResourceIds || []).map(Number).filter(Boolean);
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
    if (!candidates.length && !preferredId && !preferredIds.length) {
      // 卡片直接订阅（没打开过详情页）本地库还没有资源：先自动查找（插件+盘搜，只把 115 入库，磁力不进自动转存）再继续流水线。
      // 已有候选时不重复搜索，避免详情页订阅双搜；手动指定资源时不搜索，尊重指定。
      logger.info('search', '《' + title.title + '》本地库暂无可用 115 资源，正在自动查找资源');
      logEvent(detail, '本地库暂无可用资源，正在自动查找资源…');
      setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
      let found115 = [];
      try {
        const found = await search.searchResources(title.title, title.year, { mediaType: title.mediaType, tmdbId: title.tmdbId, titleId: title.id });
        found115 = (Array.isArray(found) ? found : (found && found.resources) || [])
          .filter(r => r && r.panType === '115' && r.shareCode);
      } catch (e) {
        // 搜索失败不误标坏链：置 waiting，长间隔后自动再找
        detail.lastError = '自动查找资源失败：' + e.message + '，已安排' + humanDelay(searchAgainMs()) + '后自动再找';
        logger.warn('search', '《' + title.title + '》' + detail.lastError);
        logEvent(detail, detail.lastError);
        if (!detail.usedResourceId) scheduleSearchAgain(titleId, origin, detail);
        setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
        return;
      }
      if (found115.length) db.upsertResources(titleId, found115);
      candidates = loadCandidates();
      if (!candidates.length) {
        detail.lastError = '自动查找后暂无可用 115 资源（可能尚未上映或资源还没出），已安排' + humanDelay(searchAgainMs()) + '后自动再找';
        logger.info('search', '《' + title.title + '》' + detail.lastError);
        logEvent(detail, detail.lastError);
        if (!detail.usedResourceId) scheduleSearchAgain(titleId, origin, detail);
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
      setStatus(sub, 'waiting', detail);
      return;
    }
    // 资源分组：一键全部转存（手动指定多集）或剧集自动选最佳组（整包优先，其次集数最全单集组）
    let groupIds = preferredIds.length > 1 ? preferredIds : null;
    let groupManual = !!groupIds;
    if (!groupIds && !preferredId && title.mediaType === 'tv') {
      const picked = resourceGroup.pickBestGroup(candidates, title, config.get().wash);
      if (picked && picked.group.kind === 'episodes' && picked.resourceIds.length > 1) {
        groupIds = picked.resourceIds;
        logger.info('transfer', '《' + title.title + '》自动选单集组：' + picked.group.label + '（' + picked.group.episodesText + '），一键全部转存');
      } else if (picked && picked.group.kind === 'pack') {
        const i = candidates.findIndex(r => Number(r.id) === Number(picked.resourceIds[0]));
        if (i > 0) candidates.unshift(candidates.splice(i, 1)[0]);
        logger.info('transfer', '《' + title.title + '》自动优先整包资源');
      }
    }
    if (groupIds) {
      const groupCands = candidates.filter(r => groupIds.includes(Number(r.id)));
      const groupScore = groupCands.length ? Math.max(...groupCands.map(effectiveScore)) : 0;
      let washReplace = false;
      if (sub.status === 'done' || detail.usedResourceId) {
        const existingEps = new Set(db.listStrmFiles(title.id).filter(f => f.episode > 0).map(f => f.season + ':' + f.episode));
        const targetEps = groupCands.map(r => resourceGroup.identify(r, title, config.get().wash))
          .filter(x => x.episode != null).map(x => x.season + ':' + x.episode);
        const hasMissing = targetEps.some(k => !existingEps.has(k));
        const overlap = targetEps.some(k => existingEps.has(k));
        if (groupManual) {
          washReplace = existingEps.size > 0 && !overlap;
          if (washReplace) detail._washReason = '一键全部转存（人工洗版）';
        } else if (hasMissing && detail.usedScore != null && groupScore >= detail.usedScore) {
          washReplace = false; // 同档或更优的组补缺集，合并落位
        } else {
          const decision = washDecision({
            currentScore: detail.usedScore != null ? detail.usedScore : null,
            candidateScore: groupScore,
            enabled: !!(config.get().wash && config.get().wash.enabled),
            manual: false, sameResource: false,
            keepEarlierOnTie: !config.get().wash || config.get().wash.keepEarlierOnTie !== false
          });
          if (!decision.wash) {
            logger.info('wash', '《' + title.title + '》单集组洗版判定：' + decision.reason);
            logEvent(detail, decision.reason);
            setStatus(sub, 'done', detail);
            return;
          }
          washReplace = true;
          detail._washReason = decision.reason;
        }
      }
      const handled = await processGroupResources({
        title, sub, detail, candidates, targetIds: groupIds, origin,
        manual: groupManual, washReplace
      });
      if (handled) {
        delete detail.preferredResourceIds;
        delete detail._washReason;
        const after = db.getSubscription(titleId);
        if (after) db.updateSubscription(sub.id, after.status, detail);
        return;
      }
    }
    const first = candidates[0];
    const manual = !!preferredId && Number(preferredId) === first.id;
    if (sub.status === 'done' || detail.usedResourceId) {
      const decision = washDecision({
        currentScore: detail.usedScore != null ? detail.usedScore : null,
        candidateScore: effectiveScore(first),
        enabled: !!(config.get().wash && config.get().wash.enabled),
        manual, sameResource: detail.usedResourceId === first.id,
        keepEarlierOnTie: !config.get().wash || config.get().wash.keepEarlierOnTie !== false
      });
      if (!decision.wash) {
        logger.info('wash', '《' + title.title + '》洗版判定：' + decision.reason);
        logEvent(detail, decision.reason);
        setStatus(sub, 'done', detail);
        return;
      }
      detail._washReason = decision.reason;
    }
    if (!preflightStrm(title, sub, detail)) return;
    const dirs = await ensureDirs();
    if (dirs.createdCategoryDirs && dirs.createdCategoryDirs.length) {
      logEvent(detail, '已按二级分类规则自动创建目录：' + dirs.createdCategoryDirs.map(p => '媒体库/' + p).join('、'));
    logger.info('organize', '按二级分类规则自动创建目录：' + dirs.createdCategoryDirs.map(p => '媒体库/' + p).join('、'));
    }
    let lastErr = null;
    let tempFailure = false; // 有临时失败（非坏链）：全部候选失败时安排定时自动再试，不放弃
    for (const cand of candidates) {
      if (detail.usedResourceId === cand.id) continue;
      const delays = retryDelays();
      for (let attempt = 0; attempt <= delays.length; attempt++) {
      let phase = 'transfer'; // 转存阶段临时失败重试同一条；整理阶段失败换下一条（防重复落位）
      try {
        setStatus(sub, 'transferring', detail);
        logEvent(detail, (manual && cand.id === first.id ? '手动转存指定资源：' : '尝试转存：') + (cand.name || cand.shareCode) + '（' + qualityInfo(cand).quality + '，综合分 ' + qualityInfo(cand).displayScore + '）');
        logger.info('transfer', '《' + title.title + '》' + (manual && cand.id === first.id ? '手动转存指定资源' : '尝试转存') + '：' + (cand.name || '') + '（' + qualityInfo(cand).quality + '，综合分 ' + qualityInfo(cand).displayScore + '）');
        await acquireTransferSlot();
        let files, workDirId;
        try {
          ({ files, workDirId } = await transferCandidate(cand, dirs.pending, sub.id));
        } finally { releaseTransferSlot(); }
        logger.info('transfer', '转存完成：《' + title.title + '》' + files.length + ' 个文件到待整理，开始整理');
        notify('transferDone', '转存完成：《' + title.title + '》' + files.length + ' 个文件，开始整理');
        const videos = files.filter(f => organize.isVideo(f.name));
        if (!videos.length) throw Object.assign(new Error('分享内无视频文件'), { dead: true });
        phase = 'organize';
        setStatus(sub, 'organizing', detail);
        const plan = organize.planOrganize(title, files);
        if (config.get().organize && config.get().organize.enabled === false) {
          detail.pendingPlan = {
            actions: plan.actions, skipped: plan.skipped, reason: '自动整理已关闭，等待手动整理',
            category: plan.category, categoryReason: plan.categoryReason,
            workDirId, candidateId: cand.id, at: Date.now()
          };
          logger.warn('organize', '《' + title.title + '》自动整理已关闭，文件保留在待整理，进待确认');
          logEvent(detail, '自动整理已关闭，文件保留在待整理，进待确认');
          setStatus(sub, 'needs_review', detail);
          return;
        }
        if (plan.confidence === 'low' || !plan.actions.length) {
          if (config.get().organize && config.get().organize.lowConfidence === 'skip') {
            logEvent(detail, '整理低置信且策略为跳过：' + plan.reason + '（文件保留在待整理，未移动）');
            setStatus(sub, detail.usedResourceId ? 'done' : 'waiting', detail);
            return;
          }
          detail.pendingPlan = {
            actions: plan.actions, skipped: plan.skipped, reason: plan.reason,
            category: plan.category, categoryReason: plan.categoryReason,
            workDirId, candidateId: cand.id, at: Date.now()
          };
          logger.warn('organize', '《' + title.title + '》整理低置信，进待确认：' + plan.reason);
          logEvent(detail, '整理低置信，进待确认：' + plan.reason + '（文件保留在待整理，未移动）');
          setStatus(sub, 'needs_review', detail);
          return;
        }
        await finishOrganize(title, sub, detail, plan, cand, origin, detail._washReason || '首次入库');
        delete detail.lastError;
        delete detail.nextRetryAt;
        delete detail.nextSearchAt;
        delete detail._washReason;
        delete detail.preferredResourceId;
        db.updateSubscription(sub.id, 'done', detail);
        return;
      } catch (e) {
        lastErr = e;
        if (isLocalFsError(e)) { failLocalFs(title, sub, detail, e); return; }
        const verdict = await verifyDead(cand, e);
        if (verdict.dead) {
          db.markResourceDead(cand.id, verdict.reason);
          logger.warn('transfer', '《' + title.title + '》坏链已确认并标记，换下一条：' + (cand.name || '') + '（' + verdict.reason + '）');
          logEvent(detail, '坏链已确认，换下一条：' + verdict.reason);
          break; // 换下一条候选
        }
        tempFailure = true;
        if (phase === 'transfer' && attempt < delays.length) {
          logger.warn('transfer', '《' + title.title + '》转存临时失败（' + verdict.reason + '），'
            + Math.round(delays[attempt] / 1000) + ' 秒后重试同一条（第 ' + (attempt + 2) + '/' + (delays.length + 1) + ' 次）');
          logEvent(detail, '转存临时失败，重试同一条：' + e.message);
          setStatus(sub, 'transferring', detail);
          await sleep(delays[attempt]);
          continue;
        }
        logger.error('transfer', '《' + title.title + '》转存/整理失败，换下一条：' + e.message, e);
        logEvent(detail, '转存/整理失败，换下一条：' + e.message);
        break; // 换下一条候选，不再直接放弃
      }
      }
    }
    if (tempFailure) {
      scheduleRetry(titleId, origin, detail);
      detail.lastError = '全部候选转存/整理失败，已安排 ' + Math.round(retryLaterMs() / 60000) + ' 分钟后自动再试'
        + (lastErr ? '（' + lastErr.message + '）' : '');
      logger.warn('transfer', '《' + title.title + '》' + detail.lastError);
      logEvent(detail, detail.lastError);
      setStatus(sub, 'waiting', detail);
      notify('failed', '处理失败：《' + title.title + '》' + detail.lastError);
      return;
    }
    logger.warn('transfer', '《' + title.title + '》全部 115 资源均为坏链，等待新资源' + (lastErr ? '（' + lastErr.message + '）' : ''));
    detail.lastError = '全部 115 资源均为坏链，等待新资源' + (lastErr ? '（' + lastErr.message + '）' : '');
    if (!preferredId && !preferredIds.length) {
      // 长间隔后自动再找新资源（重跑时无可用候选会触发搜索），不用手动重试
      scheduleSearchAgain(titleId, origin, detail);
      detail.lastError += '，已安排' + humanDelay(searchAgainMs()) + '后自动再找';
    }
    logEvent(detail, detail.lastError);
    setStatus(sub, 'waiting', detail);
  } catch (e) {
    const sub = db.getSubscription(titleId);
    if (sub) {
      const detail = sub.detail || {};
      logger.error('system', '流水线异常（' + titleId + '）：' + e.message, e);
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
    if (s.status !== 'waiting') continue;
    const detail = s.detail || {};
    if (detail.usedResourceId || detail.preferredResourceId || (detail.preferredResourceIds || []).length) continue;
    const remain = detail.nextSearchAt ? detail.nextSearchAt - Date.now() : null;
    const delay = remain != null && remain > 0
      ? Math.min(remain, searchAgainMs())
      : Math.min(searchAgainMs(), 60 * 1000);
    scheduleSearchAgain(s.titleId, origin, detail, delay);
    db.updateSubscription(s.id, 'waiting', detail);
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
    if (preferredResourceId) detail.preferredResourceId = Number(preferredResourceId);
    if (preferredResourceIds && preferredResourceIds.length) detail.preferredResourceIds = preferredResourceIds.map(Number);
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
  finally { running.delete(sub.titleId); }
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
  try {
    await finishOrganize(title, sub, detail, plan, cand, origin, detail._washReason || '人工确认');
  } catch (e) {
    logger.error('organize', '人工确认整理失败：' + e.message, e);
    logEvent(detail, '人工确认整理失败：' + e.message + '（文件保留在待整理，未移动）');
    db.addOrganizeRecord({ subscriptionId: sub.id, titleId: sub.titleId, kind: 'organize_failed', detail: { reason: e.message } });
    setStatus(sub, 'needs_review', detail);
    throw e;
  }
  delete detail._washReason;
  db.updateSubscription(sub.id, 'done', detail);
  return db.getSubscription(sub.titleId);
}

/** 待确认：跳过（文件留在待整理，不移动不删除） */
function skipReview(subscriptionId) {
  const sub = db.listSubscriptions().find(s => s.id === Number(subscriptionId));
  if (!sub) throw new Error('订阅不存在');
  const detail = sub.detail || {};
  delete detail.pendingPlan;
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
        categoryWillCreate: !existingCats.has(a.relDir.split('/').slice(0, 2).join('/'))
      })),
      skipped: plan.skipped
    });
  }
  return { items };
}

/** 手动整理待整理：高置信直接落位，低置信转待确认 */
async function organizePending(origin) {
  const preview = await previewPending();
  const results = [];
  for (const item of preview.items) {
    if (!item.subscriptionId) { results.push({ name: item.name, result: 'skipped', reason: item.reason }); continue; }
    if (running.has(item.titleId)) { results.push({ title: item.title, result: 'skipped', reason: '该订阅正在处理中' }); continue; }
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
          detail.pendingPlan = {
            actions: plan.actions, skipped: plan.skipped, reason: plan.reason,
            category: plan.category, categoryReason: plan.categoryReason,
            workDirId: dir.id, candidateId: detail.usedResourceId || null, at: Date.now()
          };
          logEvent(detail, '手动整理：低置信进待确认：' + plan.reason);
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
    try {
      await finishOrganize(title, sub, detail, plan, cand, origin, '手动整理');
    } catch (e) {
      logEvent(detail, '手动整理失败：' + e.message + '（文件保留在待整理，未移动）');
      db.addOrganizeRecord({ subscriptionId: sub.id, titleId: item.titleId, kind: 'organize_failed', detail: { reason: e.message } });
      setStatus(sub, 'failed', detail);
      results.push({ title: item.title, result: 'failed', reason: e.message });
      continue;
    }
    db.updateSubscription(sub.id, 'done', detail);
    results.push({ title: item.title, result: 'done' });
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
  if (running.has(sub.titleId)) throw new Error('该订阅正在处理中，请稍后再取消');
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
  washDecision, effectiveScore, qualityInfo, approveReview, skipReview, previewPending, organizePending, processGroupResources, verifyDead, finishOrganize, setStatus, isLocalFsError, cancelSubscription, hasRetryTimer, searchAgainMs
};
