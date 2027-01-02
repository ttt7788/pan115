'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = require('./paths').dataDir;
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'pan115.db'));
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS titles (
  id TEXT PRIMARY KEY,               -- 复合身份 movie:123 / tv:456
  tmdb_id INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  title TEXT, original_title TEXT, year INTEGER,
  poster TEXT, backdrop TEXT, overview TEXT,
  rating REAL, genres TEXT, seasons TEXT, extra TEXT,
  updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS resources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title_id TEXT NOT NULL,
  pan_type TEXT NOT NULL,
  url TEXT NOT NULL,
  share_code TEXT DEFAULT '',
  receive_code TEXT DEFAULT '',
  name TEXT DEFAULT '',
  size_text TEXT DEFAULT '',
  quality TEXT DEFAULT '',
  score INTEGER DEFAULT 0,
  source TEXT DEFAULT '',
  dead INTEGER DEFAULT 0,
  dead_reason TEXT DEFAULT '',
  created_at INTEGER,
  UNIQUE(title_id, url)
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'waiting',  -- waiting/transferring/organizing/needs_review/done/failed
  detail TEXT DEFAULT '{}',
  created_at INTEGER, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS strm_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title_id TEXT NOT NULL,
  subscription_id INTEGER,
  file_id TEXT NOT NULL,
  pickcode TEXT DEFAULT '',
  file_name TEXT DEFAULT '',
  rel_path TEXT DEFAULT '',
  play_key TEXT NOT NULL,
  season INTEGER DEFAULT 0,
  episode INTEGER DEFAULT 0,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_res_title ON resources(title_id, pan_type, score DESC);
-- 资源搜索缓存：只缓存搜到资源（115 或磁力）的结果，详情页直接显示，点「重新搜索」才刷新；无资源不缓存，下次打开重新搜索（磁力不入库，单独存这里）
CREATE TABLE IF NOT EXISTS resource_search_cache (
  title_id TEXT PRIMARY KEY,
  searched_at INTEGER NOT NULL,
  channels TEXT DEFAULT '{}',       -- 各渠道条数 JSON，如 {"盘搜":3,"Gying 搜索":5}
  magnets TEXT DEFAULT '[]'         -- 磁力结果 JSON（不进 resources 表、不进自动转存）
);
CREATE TABLE IF NOT EXISTS organize_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER,
  title_id TEXT DEFAULT '',
  kind TEXT NOT NULL,               -- organize/wash/review_approve/review_skip/manual
  detail TEXT DEFAULT '{}',
  created_at INTEGER
);
-- 本项目只做 115：清掉历史非 115 资源
DELETE FROM resources WHERE pan_type <> '115';
CREATE INDEX IF NOT EXISTS idx_strm_title ON strm_files(title_id);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  level TEXT NOT NULL,
  module TEXT NOT NULL,
  msg TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_logs_at ON logs(at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_logs_level ON logs(level, id DESC);
CREATE INDEX IF NOT EXISTS idx_logs_module ON logs(module, id DESC);
-- 资源采集库：TMDB 最新数据采集标记，挂在 titles 复合身份上，不污染订阅/资源数据
CREATE TABLE IF NOT EXISTS catalog (
  title_id TEXT PRIMARY KEY,
  sources TEXT DEFAULT '[]',          -- 采集来源 JSON 数组，如 ["热门电影","正在热映"]
  popularity REAL DEFAULT 0,          -- TMDB 热度
  release_date TEXT DEFAULT '',
  first_seen_at INTEGER,
  last_seen_at INTEGER                -- 最近一次采集时间
);
CREATE INDEX IF NOT EXISTS idx_catalog_pop ON catalog(popularity DESC);
CREATE INDEX IF NOT EXISTS idx_catalog_seen ON catalog(last_seen_at DESC);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
-- 插件状态：启用/禁用 + 插件独立配置（插件文件在数据目录 plugins/，更新不覆盖）
CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  enabled INTEGER DEFAULT 0,
  config TEXT DEFAULT '{}',
  installed_at INTEGER,
  updated_at INTEGER
);
`);
// 存量库迁移：catalog 国家代码列（JSON 数组，如 ["CN","US"]）
try { db.exec("ALTER TABLE catalog ADD COLUMN countries TEXT DEFAULT '[]'"); } catch { /* 已有列 */ }
// 存量库迁移：115 链接展示前检测结果缓存（ok/dead/unknown + 检测时间），避免重复请求
for (const col of ["checked_at INTEGER DEFAULT 0", "check_state TEXT DEFAULT ''", "check_reason TEXT DEFAULT ''"]) {
  try { db.exec('ALTER TABLE resources ADD COLUMN ' + col); } catch { /* 已有列 */ }
}

const now = () => Date.now();

/* 国家代码 -> 中文名（TMDB origin_country / production_countries 常用） */
const COUNTRY_NAMES = { CN:'中国', HK:'中国香港', TW:'中国台湾', US:'美国', GB:'英国', JP:'日本', KR:'韩国',
  FR:'法国', DE:'德国', IT:'意大利', ES:'西班牙', IN:'印度', TH:'泰国', RU:'俄罗斯', CA:'加拿大',
  AU:'澳大利亚', NZ:'新西兰', BR:'巴西', MX:'墨西哥', AR:'阿根廷', SE:'瑞典', NO:'挪威', DK:'丹麦',
  FI:'芬兰', NL:'荷兰', BE:'比利时', CH:'瑞士', AT:'奥地利', IE:'爱尔兰', PT:'葡萄牙', PL:'波兰',
  CZ:'捷克', HU:'匈牙利', GR:'希腊', TR:'土耳其', IR:'伊朗', IQ:'伊拉克', IL:'以色列', EG:'埃及',
  ZA:'南非', NG:'尼日利亚', KE:'肯尼亚', ID:'印度尼西亚', MY:'马来西亚', SG:'新加坡', PH:'菲律宾',
  VN:'越南', MM:'缅甸', KH:'柬埔寨', LA:'老挝', MN:'蒙古', KZ:'哈萨克斯坦', UA:'乌克兰', RO:'罗马尼亚',
  BG:'保加利亚', HR:'克罗地亚', RS:'塞尔维亚', SK:'斯洛伐克', SI:'斯洛文尼亚', LT:'立陶宛', LV:'拉脱维亚',
  EE:'爱沙尼亚', IS:'冰岛', CL:'智利', CO:'哥伦比亚', PE:'秘鲁', VE:'委内瑞拉', CU:'古巴', PR:'波多黎各',
  PK:'巴基斯坦', BD:'孟加拉国', LK:'斯里兰卡', NP:'尼泊尔', AF:'阿富汗', SA:'沙特阿拉伯', AE:'阿联酋',
  QA:'卡塔尔', KW:'科威特', JO:'约旦', LB:'黎巴嫩', SY:'叙利亚', MA:'摩洛哥', DZ:'阿尔及利亚', TN:'突尼斯' };
/* TMDB 国家全列表（ISO 3166-1 代码，configuration/countries 同口径）：下拉不依赖库内已有数据 */
const TMDB_COUNTRY_CODES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY '
  + 'HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ '
  + 'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ '
  + 'TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW').split(' ');
try {
  const regionNames = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
  for (const code of TMDB_COUNTRY_CODES) if (!COUNTRY_NAMES[code]) COUNTRY_NAMES[code] = regionNames.of(code) || code;
} catch { /* 无 ICU 时用内置常用名，其余显示代码 */ }
Object.assign(COUNTRY_NAMES, { HK: '中国香港', TW: '中国台湾', MO: '中国澳门' });
/* 常用国家靠前（数量相同时） */
const COUNTRY_PRIORITY = ['CN','HK','TW','US','JP','KR','GB','FR','DE','IN','TH','IT','ES','CA','AU','RU'];
const COUNTRY_CODE_BY_NAME = {};
for (const [code, name] of Object.entries(COUNTRY_NAMES)) COUNTRY_CODE_BY_NAME[name] = code;
Object.assign(COUNTRY_CODE_BY_NAME, { '中国大陆':'CN', '美国合众国':'US', '大韩民国':'KR', '俄罗斯联邦':'RU' });
/** 从 extra 提取国家代码：优先 countryCodes，其次 countries 中文名/代码反查 */
function countryCodesOf(extra) {
  const out = new Set();
  for (const c of (extra && extra.countryCodes) || []) {
    const code = String(c || '').toUpperCase();
    if (/^[A-Z]{2}$/.test(code)) out.add(code);
  }
  for (const c of (extra && extra.countries) || []) {
    const s = String(c || '').trim();
    if (/^[A-Za-z]{2}$/.test(s)) out.add(s.toUpperCase());
    else if (COUNTRY_CODE_BY_NAME[s]) out.add(COUNTRY_CODE_BY_NAME[s]);
  }
  return [...out];
}

/** 空值判定：null/undefined/空串/空数组/空对象不覆盖已有详情数据 */
function isEmptyVal(v) {
  return v == null || v === '' || (Array.isArray(v) && !v.length)
    || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
}
/** extra 深合并：简略数据（榜单/搜索）不冲掉详情字段（演职/季信息/imdb 等） */
function mergeExtra(oldExtra, newExtra) {
  const out = { ...(oldExtra && typeof oldExtra === 'object' ? oldExtra : {}) };
  for (const [k, v] of Object.entries(newExtra && typeof newExtra === 'object' ? newExtra : {})) {
    if (isEmptyVal(v)) continue;
    if (typeof v === 'number' && v === 0 && typeof out[k] === 'number' && out[k] !== 0) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)
      && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = mergeExtra(out[k], v);
    } else out[k] = v;
  }
  return out;
}
function upsertTitle(t) {
  const exist = getTitle(t.id);
  const pick = (v, old) => (isEmptyVal(v) ? (old === undefined ? null : old) : v);
  const merged = {
    title: pick(t.title, exist && exist.title) || '',
    originalTitle: pick(t.originalTitle, exist && exist.originalTitle) || '',
    year: pick(t.year, exist && exist.year),
    poster: pick(t.poster, exist && exist.poster),
    backdrop: pick(t.backdrop, exist && exist.backdrop),
    overview: pick(t.overview, exist && exist.overview),
    rating: (Number(t.rating) > 0 ? Number(t.rating) : (exist ? exist.rating : 0)) || 0,
    genres: (t.genres && t.genres.length) ? t.genres : (exist ? exist.genres : []),
    seasons: (t.seasons && t.seasons.length) ? t.seasons : (exist ? exist.seasons : null),
    extra: mergeExtra(exist && exist.extra, t.extra)
  };
  db.prepare(`INSERT INTO titles(id,tmdb_id,media_type,title,original_title,year,poster,backdrop,overview,rating,genres,seasons,extra,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title,original_title=excluded.original_title,year=excluded.year,
      poster=excluded.poster,backdrop=excluded.backdrop,overview=excluded.overview,rating=excluded.rating,
      genres=excluded.genres,seasons=excluded.seasons,extra=excluded.extra,updated_at=excluded.updated_at`)
    .run(t.id, t.tmdbId, t.mediaType, merged.title, merged.originalTitle, merged.year || null,
      merged.poster || null, merged.backdrop || null, merged.overview || null, merged.rating,
      JSON.stringify(merged.genres || []), merged.seasons ? JSON.stringify(merged.seasons) : null,
      JSON.stringify(merged.extra || {}), now());
  // 详情补齐国家时回填采集库（存量无国家数据的片子打开详情即补上）
  const codes = countryCodesOf(merged.extra);
  if (codes.length) {
    try { db.prepare('UPDATE catalog SET countries=? WHERE title_id=?').run(JSON.stringify(codes), t.id); } catch { /* 无 catalog 行忽略 */ }
  }
  return getTitle(t.id);
}

function safeJson(text, fallback) {
  try { const v = JSON.parse(text); return v == null ? fallback : v; } catch { return fallback; }
}
function rowToTitle(r) {
  if (!r) return null;
  return {
    id: r.id, tmdbId: r.tmdb_id, mediaType: r.media_type, title: r.title,
    originalTitle: r.original_title, year: r.year, poster: r.poster, backdrop: r.backdrop,
    overview: r.overview, rating: r.rating,
    genres: safeJson(r.genres || '[]', []), seasons: r.seasons ? safeJson(r.seasons, null) : null,
    extra: safeJson(r.extra || '{}', {}), updatedAt: r.updated_at
  };
}
function getTitle(id) { return rowToTitle(db.prepare('SELECT * FROM titles WHERE id=?').get(id)); }

function upsertResources(titleId, list) {
  const stmt = db.prepare(`INSERT INTO resources(title_id,pan_type,url,share_code,receive_code,name,size_text,quality,score,source,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(title_id,url) DO UPDATE SET name=excluded.name,size_text=excluded.size_text,
      quality=excluded.quality,score=excluded.score,source=excluded.source,
      receive_code=CASE WHEN excluded.receive_code<>'' THEN excluded.receive_code ELSE receive_code END,
      dead=CASE WHEN excluded.receive_code<>'' AND excluded.receive_code<>receive_code THEN 0 ELSE dead END,
      dead_reason=CASE WHEN excluded.receive_code<>'' AND excluded.receive_code<>receive_code THEN '' ELSE dead_reason END,
      checked_at=CASE WHEN excluded.receive_code<>'' AND excluded.receive_code<>receive_code THEN 0 ELSE checked_at END,
      check_state=CASE WHEN excluded.receive_code<>'' AND excluded.receive_code<>receive_code THEN '' ELSE check_state END`);
  let n = 0;
  db.exec('BEGIN');
  try {
  for (const r of list) {
    if (r.panType !== '115') continue; // 只存 115，保持精简
    stmt.run(titleId, r.panType, r.url, r.shareCode || '', r.receiveCode || '', r.name || '',
      r.sizeText || '', r.quality || '', r.score || 0, r.source || '', now());
    n++;
  }
  db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch { /* 忽略 */ } throw e; }
  return n;
}
function rowToResource(r) {
  return {
    id: r.id, titleId: r.title_id, panType: r.pan_type, url: r.url, shareCode: r.share_code,
    receiveCode: r.receive_code, name: r.name, sizeText: r.size_text, quality: r.quality,
    score: r.score, source: r.source, dead: !!r.dead, deadReason: r.dead_reason, createdAt: r.created_at || 0,
    checkedAt: r.checked_at || 0, checkState: r.check_state || '', checkReason: r.check_reason || ''
  };
}
function listResources(titleId) {
  return db.prepare("SELECT * FROM resources WHERE title_id=? AND pan_type='115' ORDER BY dead ASC, score DESC, id ASC").all(titleId)
    .map(rowToResource);
}
function getResource(id) {
  const r = db.prepare("SELECT * FROM resources WHERE id=? AND pan_type='115'").get(id);
  if (!r) return null;
  return rowToResource(r);
}
function markResourceDead(id, reason) {
  db.prepare('UPDATE resources SET dead=1, dead_reason=? WHERE id=?').run(String(reason || '').slice(0, 200), id);
}
function clearResourceDead(id) {
  db.prepare("UPDATE resources SET dead=0, dead_reason='', checked_at=0, check_state='', check_reason='' WHERE id=?").run(id);
}
/** 记录链接检测结果；state=dead 时同时标坏链（展示屏蔽、自动选资源跳过） */
function setResourceCheck(id, state, reason) {
  if (state === 'dead') {
    db.prepare('UPDATE resources SET dead=1, dead_reason=?, checked_at=?, check_state=?, check_reason=? WHERE id=?')
      .run(String(reason || '').slice(0, 200), now(), state, String(reason || '').slice(0, 200), id);
  } else {
    db.prepare('UPDATE resources SET checked_at=?, check_state=?, check_reason=? WHERE id=?')
      .run(now(), state, String(reason || '').slice(0, 200), id);
  }
}

/** 缓存是否真有资源：渠道条数合计 >0 或有磁力，任一成立才算有资源 */
function resourceCacheHasResources(channels, magnets) {
  const total = Object.values(channels || {}).reduce((n, v) => n + (Number(v) || 0), 0);
  return total > 0 || (Array.isArray(magnets) && magnets.length > 0);
}
function deleteResourceSearchCache(titleId) {
  db.prepare('DELETE FROM resource_search_cache WHERE title_id=?').run(titleId);
}
function getResourceSearchCache(titleId) {
  const r = db.prepare('SELECT * FROM resource_search_cache WHERE title_id=?').get(titleId);
  if (!r) return null;
  const channels = safeJson(r.channels || '{}', {});
  const magnets = safeJson(r.magnets || '[]', []);
  // 空结果缓存不成立：清理存量空缓存并当作没搜过，下次打开重新搜索
  if (!resourceCacheHasResources(channels, magnets)) {
    deleteResourceSearchCache(titleId);
    return null;
  }
  return { titleId: r.title_id, searchedAt: r.searched_at, channels, magnets };
}
function setResourceSearchCache(titleId, channels, magnets) {
  // 只缓存有资源的结果：115 与磁力都为空时不写缓存，并清掉旧的空缓存记录
  if (!resourceCacheHasResources(channels, magnets)) {
    deleteResourceSearchCache(titleId);
    return null;
  }
  db.prepare(`INSERT INTO resource_search_cache(title_id,searched_at,channels,magnets) VALUES(?,?,?,?)
    ON CONFLICT(title_id) DO UPDATE SET searched_at=excluded.searched_at,
      channels=excluded.channels, magnets=excluded.magnets`)
    .run(titleId, now(), JSON.stringify(channels || {}), JSON.stringify(magnets || []));
  return getResourceSearchCache(titleId);
}
function getSubscription(titleId) {
  const r = db.prepare('SELECT * FROM subscriptions WHERE title_id=?').get(titleId);
  return r ? rowToSub(r) : null;
}
function rowToSub(r) {
  return { id: r.id, titleId: r.title_id, status: r.status, detail: safeJson(r.detail || '{}', {}), createdAt: r.created_at, updatedAt: r.updated_at };
}
function createSubscription(titleId) {
  const exist = getSubscription(titleId);
  if (exist) return exist;
  const info = db.prepare('INSERT INTO subscriptions(title_id,status,detail,created_at,updated_at) VALUES(?,?,?,?,?)')
    .run(titleId, 'waiting', '{}', now(), now());
  return getSubscription(titleId) || { id: Number(info.lastInsertRowid), titleId, status: 'waiting', detail: {} };
}
function updateSubscription(id, status, detail) {
  db.prepare('UPDATE subscriptions SET status=?, detail=?, updated_at=? WHERE id=?')
    .run(status, JSON.stringify(detail || {}), now(), id);
}
function listSubscriptions() {
  return db.prepare('SELECT s.*, t.title, t.poster, t.year, t.media_type FROM subscriptions s LEFT JOIN titles t ON t.id=s.title_id ORDER BY s.updated_at DESC').all()
    .map(r => ({ ...rowToSub(r), title: r.title, poster: r.poster, year: r.year, mediaType: r.media_type }));
}
function deleteSubscription(id) {
  db.prepare('DELETE FROM subscriptions WHERE id=?').run(id);
}

function addStrmFile(f) {
  // 同一影片同一路径重复生成（重整理/洗版同名落位）只更新不新增，避免 STRM 列表重复
  const exist = f.relPath ? db.prepare('SELECT id FROM strm_files WHERE title_id=? AND rel_path=?').get(f.titleId, f.relPath) : null;
  if (exist) {
    db.prepare('UPDATE strm_files SET subscription_id=?,file_id=?,pickcode=?,file_name=?,play_key=?,season=?,episode=? WHERE id=?')
      .run(f.subscriptionId || null, String(f.fileId), f.pickcode || '', f.fileName || '', f.playKey, f.season || 0, f.episode || 0, exist.id);
    return Number(exist.id);
  }
  const info = db.prepare(`INSERT INTO strm_files(title_id,subscription_id,file_id,pickcode,file_name,rel_path,play_key,season,episode,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(f.titleId, f.subscriptionId || null, String(f.fileId), f.pickcode || '',
    f.fileName || '', f.relPath || '', f.playKey, f.season || 0, f.episode || 0, now());
  return Number(info.lastInsertRowid);
}
function getStrmFile(id) {
  const r = db.prepare('SELECT * FROM strm_files WHERE id=?').get(id);
  if (!r) return null;
  return { id: r.id, titleId: r.title_id, subscriptionId: r.subscription_id, fileId: r.file_id, pickcode: r.pickcode, fileName: r.file_name, relPath: r.rel_path, playKey: r.play_key, season: r.season, episode: r.episode };
}
function listStrmFiles(titleId) {
  return db.prepare('SELECT * FROM strm_files WHERE title_id=? ORDER BY season, episode, id').all(titleId)
    .map(r => ({ id: r.id, subscriptionId: r.subscription_id, fileId: r.file_id, pickcode: r.pickcode, fileName: r.file_name, relPath: r.rel_path, playKey: r.play_key, season: r.season, episode: r.episode }));
}
function listAllStrmFiles() {
  return db.prepare('SELECT * FROM strm_files ORDER BY id').all()
    .map(r => ({ id: r.id, titleId: r.title_id, subscriptionId: r.subscription_id, fileId: r.file_id, pickcode: r.pickcode, fileName: r.file_name, relPath: r.rel_path, playKey: r.play_key, season: r.season, episode: r.episode }));
}
function deleteStrmFiles(titleId) { db.prepare('DELETE FROM strm_files WHERE title_id=?').run(titleId); }
function deleteStrmFile(id) { db.prepare('DELETE FROM strm_files WHERE id=?').run(id); }
function updateStrmPickcode(id, pickcode) { db.prepare('UPDATE strm_files SET pickcode=? WHERE id=?').run(pickcode, id); }
function updateStrmRelPath(id, relPath) { db.prepare('UPDATE strm_files SET rel_path=? WHERE id=?').run(relPath, id); }

function addOrganizeRecord({ subscriptionId, titleId, kind, detail }) {
  db.prepare('INSERT INTO organize_records(subscription_id,title_id,kind,detail,created_at) VALUES(?,?,?,?,?)')
    .run(subscriptionId || null, titleId || '', kind, JSON.stringify(detail || {}), now());
}
function listOrganizeRecords(limit = 50) {
  return db.prepare(`SELECT o.*, t.title FROM organize_records o LEFT JOIN titles t ON t.id=o.title_id
    ORDER BY o.id DESC LIMIT ?`).all(Math.min(200, Math.max(1, Math.floor(Number(limit)) || 50)))
    .map(r => ({ id: r.id, subscriptionId: r.subscription_id, titleId: r.title_id, title: r.title, kind: r.kind, detail: safeJson(r.detail || '{}', {}), createdAt: r.created_at }));
}

/* ---------------- 日志（SQLite） ---------------- */
function logWhere({ level, module: mod, keyword } = {}) {
  const cond = [], args = [];
  if (level && level !== 'all') { cond.push('level=?'); args.push(level); }
  if (mod && mod !== 'all') { cond.push('module=?'); args.push(mod); }
  if (keyword) {
    const kw = '%' + String(keyword).replace(/[\\%_]/g, c => '\\' + c) + '%';
    cond.push("(msg LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')");
    args.push(kw, kw);
  }
  return { sql: cond.length ? ' WHERE ' + cond.join(' AND ') : '', args };
}
function rowToLog(r) {
  return { id: r.id, at: r.at, level: r.level, module: r.module, msg: r.msg,
    ...(r.detail ? { detail: safeJson(r.detail, r.detail) } : {}) };
}
function insertLogs(entries) {
  if (!entries.length) return [];
  const stmt = db.prepare('INSERT INTO logs(at,level,module,msg,detail) VALUES(?,?,?,?,?)');
  const ids = [];
  db.exec('BEGIN');
  try {
    for (const e of entries) {
      const r = stmt.run(e.at, e.level, e.module, e.msg,
        e.detail !== undefined ? JSON.stringify(e.detail) : null);
      ids.push(Number(r.lastInsertRowid));
    }
    db.exec('COMMIT');
  } catch (err) { try { db.exec('ROLLBACK'); } catch {} throw err; }
  return ids;
}
/** 最新在前；beforeId 向更旧翻页，sinceId 只取更新的（自动刷新增量） */
function queryLogs({ level, module: mod, keyword, limit = 200, beforeId = 0, sinceId = 0 } = {}) {
  const cap = Math.min(1000, Math.max(1, Math.floor(Number(limit)) || 200));
  const w = logWhere({ level, module: mod, keyword });
  const cond = [], args = [...w.args];
  if (beforeId) { cond.push('id<?'); args.push(Number(beforeId)); }
  if (sinceId) { cond.push('id>?'); args.push(Number(sinceId)); }
  const where = w.sql + (cond.length ? (w.sql ? ' AND ' : ' WHERE ') + cond.join(' AND ') : '');
  const rows = db.prepare('SELECT * FROM logs' + where + ' ORDER BY id DESC LIMIT ?').all(...args, cap + 1);
  const hasMore = rows.length > cap;
  const list = rows.slice(0, cap).map(rowToLog);
  const total = db.prepare('SELECT COUNT(*) AS c FROM logs' + w.sql).get(...w.args).c;
  const last = db.prepare('SELECT MAX(id) AS m FROM logs').get().m || 0;
  return { list, total: Number(total), lastId: Number(last), hasMore };
}
function exportLogs(filter = {}, cap = 20000) {
  const w = logWhere(filter);
  return db.prepare('SELECT * FROM logs' + w.sql + ' ORDER BY id DESC LIMIT ?')
    .all(...w.args, Math.min(50000, Math.max(1, cap))).reverse().map(rowToLog);
}
function clearLogs() { db.prepare('DELETE FROM logs').run(); }
function maxLogId() { return Number(db.prepare('SELECT MAX(id) AS m FROM logs').get().m || 0); }
function cleanupLogs(cutoffAt) {
  return Number(db.prepare('DELETE FROM logs WHERE at<?').run(cutoffAt).changes || 0);
}

/* ---------------- 资源采集库（TMDB 采集） ---------------- */
/**
 * 采集入库：复用 titles 复合身份；已存在条目只刷新基础信息，
 * extra 与详情数据（演职/季信息）合并保留，不覆盖订阅相关数据。
 * 返回 { isNew } —— 是否首次进入采集库。
 */
function upsertCatalogTitle(t, source) {
  const exist = getTitle(t.id);
  const merged = {
    ...t,
    poster: t.poster || (exist && exist.poster) || null,
    backdrop: t.backdrop || (exist && exist.backdrop) || null,
    overview: t.overview || (exist && exist.overview) || '',
    genres: (t.genres && t.genres.length) ? t.genres : (exist ? exist.genres : []),
    seasons: exist ? exist.seasons : (t.seasons || null),
    extra: { ...(exist ? exist.extra : {}), ...(t.extra || {}) }
  };
  // 详情才有的字段（演职等）采集数据没有，合并时保留旧值
  if (exist) for (const k of ['cast', 'directors', 'creators', 'imdbId', 'runtime', 'numberOfSeasons', 'numberOfEpisodes']) {
    if (merged.extra[k] == null && exist.extra[k] != null) merged.extra[k] = exist.extra[k];
  }
  upsertTitle(merged);
  const row = db.prepare('SELECT sources, first_seen_at FROM catalog WHERE title_id=?').get(t.id);
  const sources = row ? safeJson(row.sources || '[]', []) : [];
  if (source && !sources.includes(source)) sources.push(source);
  const ts = now();
  const codes = countryCodesOf(merged.extra);
  db.prepare(`INSERT INTO catalog(title_id,sources,popularity,release_date,first_seen_at,last_seen_at,countries)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(title_id) DO UPDATE SET sources=excluded.sources,popularity=excluded.popularity,
      release_date=CASE WHEN excluded.release_date<>'' THEN excluded.release_date ELSE release_date END,
      countries=CASE WHEN excluded.countries<>'[]' THEN excluded.countries ELSE countries END,
      last_seen_at=excluded.last_seen_at`)
    .run(t.id, JSON.stringify(sources), Number((t.extra && t.extra.popularity) || 0),
      String((t.extra && t.extra.releaseDate) || ''), row ? row.first_seen_at : ts, ts,
      JSON.stringify(codes));
  return { isNew: !row };
}

/** 同一轮采集重复标题：只补 catalog 来源与最近采集时间，不再重复 upsert titles */
function addCatalogSource(titleId, source) {
  const row = db.prepare('SELECT sources FROM catalog WHERE title_id=?').get(titleId);
  if (!row) return false;
  const sources = safeJson(row.sources || '[]', []);
  if (source && !sources.includes(source)) sources.push(source);
  db.prepare('UPDATE catalog SET sources=?, last_seen_at=? WHERE title_id=?')
    .run(JSON.stringify(sources), now(), titleId);
  return true;
}

function catalogWhere({ type, genre, year, country, q } = {}) {
  const cond = [], args = [];
  if (type === 'movie' || type === 'tv') { cond.push('t.media_type=?'); args.push(type); }
  if (genre) {
    cond.push("t.genres LIKE ? ESCAPE '\\'");
    args.push('%"name":"' + String(genre).replace(/[\\%_"]/g, c => '\\' + c) + '"%');
  }
  if (year && /^\d{4}$/.test(String(year))) { cond.push('t.year=?'); args.push(Number(year)); }
  if (country && /^[A-Za-z]{2}$/.test(String(country))) {
    cond.push("c.countries LIKE ? ESCAPE '\\'");
    args.push('%"' + String(country).toUpperCase() + '"%');
  }
  if (q) {
    // 模糊查找：按空白分词，每词须命中片名/原名/别名；词内子序列匹配（输入部分字也能找，如「复联」→复仇者联盟）
    const escLike = s => s.replace(/[\\%_]/g, c => '\\' + c);
    const tokens = String(q).trim().split(/\s+/).filter(Boolean).slice(0, 6);
    for (const token of tokens) {
      const sub = '%' + escLike(token) + '%';
      const chars = [...token.replace(/[\s·・:：\-—_]/g, '')];
      const seq = chars.length > 1 ? '%' + chars.map(escLike).join('%') + '%' : sub;
      cond.push("(t.title LIKE ? ESCAPE '\\' OR t.original_title LIKE ? ESCAPE '\\'"
        + " OR t.title LIKE ? ESCAPE '\\' OR t.original_title LIKE ? ESCAPE '\\'"
        + " OR t.extra LIKE ? ESCAPE '\\')");
      args.push(sub, sub, seq, seq, '%"alternativeTitles":%' + sub + '%');
    }
  }
  return { sql: cond.length ? ' WHERE ' + cond.join(' AND ') : '', args };
}
const CATALOG_SORTS = {
  popularity: 'c.popularity DESC, t.rating DESC',
  rating: 't.rating DESC, c.popularity DESC',
  collected: 'c.last_seen_at DESC, c.popularity DESC',
  release: 'c.release_date DESC, c.popularity DESC'
};
/** 资源库列表：海报墙数据 + 订阅状态 + 筛选面（类型/年份） */
function listCatalog({ type, genre, year, country, q, sort, limit = 60, offset = 0 } = {}) {
  const cap = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 60));
  const off = Math.max(0, Math.floor(Number(offset)) || 0);
  const w = catalogWhere({ type, genre, year, country, q });
  const order = CATALOG_SORTS[sort] || CATALOG_SORTS.popularity;
  const base = ' FROM catalog c JOIN titles t ON t.id=c.title_id LEFT JOIN subscriptions s ON s.title_id=c.title_id';
  const total = Number(db.prepare('SELECT COUNT(*) AS c' + base + w.sql).get(...w.args).c);
  const rows = db.prepare('SELECT t.*, c.sources, c.popularity, c.release_date, c.first_seen_at, c.last_seen_at, c.countries, s.status AS sub_status'
    + base + w.sql + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?').all(...w.args, cap, off);
  const list = rows.map(r => ({
    ...rowToTitle(r),
    sources: safeJson(r.sources || '[]', []),
    popularity: r.popularity || 0,
    releaseDate: r.release_date || '',
    firstSeenAt: r.first_seen_at, lastSeenAt: r.last_seen_at,
    countries: safeJson(r.countries || '[]', []),
    subscribed: !!r.sub_status, subscriptionStatus: r.sub_status || null
  }));
  // 筛选面：库内实际存在的类型与年份
  const genreSet = new Set();
  for (const r of db.prepare('SELECT t.genres FROM catalog c JOIN titles t ON t.id=c.title_id').all()) {
    for (const g of safeJson(r.genres || '[]', [])) if (g && g.name) genreSet.add(g.name);
  }
  const years = db.prepare('SELECT DISTINCT t.year AS y FROM catalog c JOIN titles t ON t.id=c.title_id WHERE t.year IS NOT NULL ORDER BY t.year DESC')
    .all().map(r => r.y);
  // 国家筛选面：TMDB 国家全列表可选，库内有数量的显示数量（有数量在前，其次常用国家）
  const countryCount = new Map();
  for (const r of db.prepare('SELECT countries FROM catalog').all()) {
    for (const code of safeJson(r.countries || '[]', [])) {
      if (/^[A-Z]{2}$/.test(code)) countryCount.set(code, (countryCount.get(code) || 0) + 1);
    }
  }
  const prio = c => { const i = COUNTRY_PRIORITY.indexOf(c); return i < 0 ? 999 : i; };
  const countries = [...new Set([...TMDB_COUNTRY_CODES, ...countryCount.keys()])]
    .map(code => ({ code, name: COUNTRY_NAMES[code] || code, count: countryCount.get(code) || 0 }))
    .sort((a, b) => b.count - a.count || prio(a.code) - prio(b.code) || a.name.localeCompare(b.name, 'zh'));
  return { list, total, genres: [...genreSet].sort(), years, countries };
}
/** 存量无国家片子（未回填检查过）：供后台批量按 TMDB 详情补齐 */
function listCatalogMissingCountries(limit = 500) {
  const cap = Math.min(5000, Math.max(1, Math.floor(Number(limit)) || 500));
  return db.prepare(`SELECT t.id, t.tmdb_id, t.media_type, t.title FROM catalog c JOIN titles t ON t.id=c.title_id
    WHERE (c.countries IS NULL OR c.countries='[]' OR c.countries='')
      AND t.tmdb_id IS NOT NULL AND t.extra NOT LIKE '%"countryCheckedAt"%'
    ORDER BY c.popularity DESC LIMIT ?`).all(cap)
    .map(r => ({ id: r.id, tmdbId: r.tmdb_id, mediaType: r.media_type, title: r.title }));
}
function countCatalogMissingCountries() {
  return Number(db.prepare(`SELECT COUNT(*) AS c FROM catalog c JOIN titles t ON t.id=c.title_id
    WHERE (c.countries IS NULL OR c.countries='[]' OR c.countries='')
      AND t.tmdb_id IS NOT NULL AND t.extra NOT LIKE '%"countryCheckedAt"%'`).get().c);
}
/** 标记已按 TMDB 详情检查国家（TMDB 也没有国家时不反复查） */
function markCountryChecked(titleId) {
  const t = getTitle(titleId);
  if (!t) return;
  const extra = { ...(t.extra || {}), countryCheckedAt: now() };
  db.prepare('UPDATE titles SET extra=? WHERE id=?').run(JSON.stringify(extra), titleId);
}
function catalogStats() {
  const r = db.prepare('SELECT COUNT(*) AS total, MAX(last_seen_at) AS last_at FROM catalog').get();
  const byType = db.prepare('SELECT t.media_type AS mt, COUNT(*) AS c FROM catalog c JOIN titles t ON t.id=c.title_id GROUP BY t.media_type').all();
  return {
    total: Number(r.total || 0), lastCollectedAt: r.last_at || 0,
    movies: Number((byType.find(x => x.mt === 'movie') || {}).c || 0),
    tvs: Number((byType.find(x => x.mt === 'tv') || {}).c || 0)
  };
}
function getMeta(key) {
  const r = db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  return r ? safeJson(r.value, r.value) : null;
}
function setMeta(key, value) {
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(value));
}

function getPluginState(id) {
  const r = db.prepare('SELECT * FROM plugins WHERE id=?').get(id);
  if (!r) return null;
  return { id: r.id, enabled: !!r.enabled, config: safeJson(r.config || '{}', {}), installedAt: r.installed_at, updatedAt: r.updated_at };
}
function setPluginState(id, state) {
  db.prepare(`INSERT INTO plugins(id,enabled,config,installed_at,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, config=excluded.config, updated_at=excluded.updated_at`)
    .run(id, state.enabled ? 1 : 0, JSON.stringify(state.config || {}), now(), now());
  return getPluginState(id);
}
function deletePluginState(id) {
  db.prepare('DELETE FROM plugins WHERE id=?').run(id);
}

module.exports = {
  db, upsertTitle, getTitle, upsertResources, listResources, markResourceDead, clearResourceDead,
  getSubscription, createSubscription, updateSubscription, listSubscriptions, deleteSubscription, getResource,
  addOrganizeRecord, listOrganizeRecords,
  addStrmFile, getStrmFile, listStrmFiles, listAllStrmFiles, deleteStrmFiles, deleteStrmFile, updateStrmPickcode, updateStrmRelPath,
  insertLogs, queryLogs, exportLogs, clearLogs, cleanupLogs, maxLogId,
  upsertCatalogTitle, addCatalogSource, listCatalog, catalogStats, listCatalogMissingCountries, countCatalogMissingCountries, markCountryChecked, getMeta, setMeta,
  getPluginState, setPluginState, deletePluginState, getResourceSearchCache, setResourceSearchCache, deleteResourceSearchCache, setResourceCheck
};
