'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const quality = require('./quality');

const CONFIG_PATH = require('./paths').configPath;

/** 二级分类默认 YAML：顺序匹配，第一条命中的生效；match 支持 type=movie|tv、lang=原语言、genre=TMDB 类型编号（可多个，逗号分隔，任一命中） */
const DEFAULT_CATEGORY_YAML = [
  '# 二级分类规则：从上到下顺序匹配，第一条命中的生效',
  '# match 条件：type=movie|tv（电影/剧集）、lang=原语言代码（如 zh/ja/ko/en）、genre=TMDB 类型编号（16 动画 / 99 纪录片 / 10764 真人秀 / 10767 脱口秀）',
  '# category 为媒体库下的相对目录（用 / 分层）',
  '- match: type=movie, genre=16',
  '  category: 电影/动画电影',
  '- match: type=movie, lang=zh',
  '  category: 电影/华语电影',
  '- match: type=movie',
  '  category: 电影/外语电影',
  '- match: type=tv, genre=99',
  '  category: 电视剧/纪录片',
  '- match: type=tv, genre=10764',
  '  category: 电视剧/综艺',
  '- match: type=tv, genre=10767',
  '  category: 电视剧/综艺',
  '- match: type=tv, genre=16, lang=ja',
  '  category: 电视剧/日番',
  '- match: type=tv, genre=16',
  '  category: 电视剧/国漫',
  '- match: type=tv, lang=zh',
  '  category: 电视剧/国产剧',
  '- match: type=tv, lang=ja',
  '  category: 电视剧/日韩剧',
  '- match: type=tv, lang=ko',
  '  category: 电视剧/日韩剧',
  '- match: type=tv, lang=en',
  '  category: 电视剧/欧美剧',
  '- match: type=tv',
  '  category: 电视剧/其它'
].join('\n');

const DEFAULTS = {
  port: 3200,
  adminPassword: '',
  // 基本
  siteName: '115影库',
  updateSource: 'https://raw.githubusercontent.com/ttt7788/pan115/main', // 一键更新代码地址（GitHub 固定源）
  homeSections: { trending: true, movie: true, tv: true },
  adultFilter: true,
  // TMDB
  tmdbApiKey: '',
  tmdbReadToken: '',
  tmdbAuthMode: 'v3',
  tmdbApiBase: 'https://api.tmdb.org/3',
  tmdbLanguage: 'zh-CN',
  tmdbRegion: '',
  tmdbImageBase: 'https://image.tmdb.org/t/p',
  tmdbTimeoutSec: 15,
  // 资源采集库：每天自动采集 TMDB 最新榜单入库
  catalog: { enabled: true, hour: 4, pages: 2 }, // hour=每天几点采集（0-23），pages=每榜单采几页
  // 资源搜索（TG 频道已改为插件；tgChannels/pansouChannels 为旧配置残留，仅供 telegram 插件首次安装迁移，设置页不再展示）
  tgChannels: [], // [{name, enabled}] 旧版内置 TG 频道
  pansouChannels: ['tgsearchers7'], // 旧版盘搜 TG 频道
  pansouEnabled: true,
  pansouApiUrl: '',
  searchTimeoutSec: 15,
  searchQualityPreference: '2160p',
  searchMinSizeMB: 0,
  searchExcludeKeywords: [],
  searchPerSourceLimit: 30,
  resourceCacheHours: 24, // 详情页资源搜索缓存有效期（小时），过期仍先显示缓存并提示可重新搜索
  // 115 网盘
  pan115Cookie: '', // 旧版单 Cookie（兼容保留，视为「手动 Cookie」账号）
  pan115Accounts: [], // [{id, app, label, cookie, userName, createdAt, lastSeenAt, online}] 多端同时在线，自动选在线端
  pan115ManualStatus: { online: null, lastSeenAt: 0 }, // 手动 Cookie 的在线状态
  rootDirName: '115影库',
  dirs: { pending: '待整理', library: '媒体库', redundant: '冗余数据', existing: '已存在' },
  dirCids: {}, // {root,pending,library,redundant,existing} 留空自动创建并缓存
  categoryCids: {}, // {'电影/华语电影': cid, ...} 二级分类目录自动创建后缓存，复用不重复建
  transferConcurrency: 2,
  // 整理分类
  organize: {
    enabled: true,
    categoryYaml: DEFAULT_CATEGORY_YAML,
    namingTemplate: '{title}.{year}.{quality}',
    episodeNamingTemplate: '{title}.S{season:02}E{episode:02}',
    seasonDirTemplate: 'Season {season:02}',
    lowConfidence: 'review' // review=进待确认 | skip=跳过整理
  },
  // 洗版
  wash: {
    enabled: true,
    // 多维画质判定：维度顺序即优先级（靠前优先），可逐维开关；字幕维度即字幕加分开关
    dimensions: quality.DIMENSION_KEYS.map(key => ({ key, enabled: true })),
    excludeCam: true, // 枪版（CAM/TS/TC）排除：自动订阅/洗版不选
    sizeStrategy: 'larger', // larger=越大越好 | smaller=越小越好 | any=不限体积
    keepEarlierOnTie: true
  },
  // STRM 播放
  publicBaseUrl: '', // strm_base_url：对外访问地址，留空用当前访问地址
  playKey: '', // 全局播放密钥（查看/轮换）；旧 STRM 的单文件密钥仍有效
  strm: {
    videoExtensions: 'mkv,mp4,avi,ts,m2ts,mov,wmv,flv,rmvb,iso,mpg,mpeg,webm',
    syncSubtitles: true, // 生成 STRM 后自动下载字幕到同目录
    syncNfo: true,       // 自动生成 movie.nfo / tvshow.nfo / 每集 .nfo
    syncPoster: true,    // 自动下载 poster.jpg / fanart.jpg / season 海报
    forceRefreshMetadata: false, // 已存在的海报/NFO 是否强制覆盖刷新
    playMode: 'redirect', // redirect=302 直链（默认）| proxy=服务器反代（可选）
    outputDir: 'strm'
  },
  // 字幕源（生成 STRM 后自动搜索下载中文字幕到 STRM 同目录）
  subtitle: {
    enabled: true,
    language: 'chs',      // chs=简体 | cht=繁体 | bilingual=双语
    format: 'any',        // any | srt | ass
    strictness: 'normal', // strict=严格匹配 | normal | loose=宽松
    rateLimitPerMinute: 5, // 字幕源配额（次/分钟/源，ASSRT 配额 5 次/分钟；超限排队等待）
    assrt: { enabled: true, token: '' }, // ASSRT（射手网）32 位 Token
    opensubtitles: { enabled: true, apiKey: '', username: '', password: '' },
    // 以下渠道参考 marsjimmy/SubHunter（MIT）的渠道清单与接口方法，原生实现
    subhd: { enabled: true, email: '', password: '', cookie: '', userAgent: '', baseUrl: 'https://subhd.tv' }, // 账号/Cookie，搜索可匿名
    zimuku: { enabled: false, cookie: '', baseUrl: 'https://zimuku.org' }, // 字幕库（实验性，默认关，Cookie 推荐）
    subdl: { enabled: true, apiKey: '' }, // SubDL API Key
    subf2m: { enabled: true }, // 免登录
    subtitlecat: { enabled: true } // 免登录
  },
  // 日志
  log: { level: 'info', retentionDays: 14 },
  // 网络通知
  network: {
    proxy: '',
    proxyEnabled: true,
    tgNotifyEnabled: false,
    tgBotToken: '',
    tgChatId: '',
    notifyEvents: { transferDone: true, organizeDone: true, failed: true }
  }
};

/** TG 频道兼容旧格式（字符串数组）→ [{name, enabled}] */
function normalizeChannels(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const name = String((item && typeof item === 'object' ? item.name : item) || '').trim().replace(/^@/, '');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, enabled: !(item && typeof item === 'object' && item.enabled === false) });
    if (out.length >= 30) break;
  }
  return out;
}

function normalizeWash(raw) {
  const w = { ...DEFAULTS.wash, ...(raw || {}) };
  delete w.qualityOrder; // 旧版单维分辨率优先级已废弃，改多维判定
  w.dimensions = quality.normalizeDimensions(w.dimensions);
  w.enabled = w.enabled !== false;
  w.keepEarlierOnTie = w.keepEarlierOnTie !== false;
  w.excludeCam = w.excludeCam !== false;
  if (!['larger', 'smaller', 'any'].includes(w.sizeStrategy)) w.sizeStrategy = 'larger';
  return w;
}

/** 账号只保留多端在线所需字段（用途/默认端概念已删除） */
function sanitizeAccount(a) {
  if (!a || typeof a !== 'object' || !a.cookie) return null;
  return {
    id: String(a.id || ''), app: String(a.app || ''), label: String(a.label || a.app || ''),
    cookie: String(a.cookie), userName: String(a.userName || ''),
    createdAt: Number(a.createdAt) || 0,
    lastSeenAt: Number(a.lastSeenAt) || 0,
    online: a.online === true ? true : a.online === false ? false : null
  };
}

/** 目录 cid 只认纯数字，丢弃非法/残留的占位值，避免拿假 cid 去列网盘目录 */
function sanitizeCids(map) {
  const out = {};
  for (const [k, v] of Object.entries(map || {})) {
    const s = String(v == null ? '' : v).trim();
    if (/^\d+$/.test(s)) out[k] = s;
  }
  return out;
}

function mergeDefaults(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  const d = DEFAULTS;
  const merged = {
    ...d, ...raw,
    homeSections: { ...d.homeSections, ...(raw.homeSections || {}) },
    catalog: (() => {
      const c = { ...d.catalog, ...(raw.catalog || {}) };
      c.enabled = c.enabled !== false;
      c.hour = Math.min(23, Math.max(0, Math.floor(Number(c.hour)) || 0));
      c.pages = Math.min(5, Math.max(1, Math.floor(Number(c.pages)) || 2));
      return c;
    })(),
    dirs: { ...d.dirs, ...(raw.dirs || {}) },
    dirCids: sanitizeCids(raw.dirCids),
    categoryCids: sanitizeCids(raw.categoryCids),
    organize: { ...d.organize, ...(raw.organize || {}) },
    wash: normalizeWash(raw.wash),
    pan115ManualStatus: { ...d.pan115ManualStatus, ...(raw.pan115ManualStatus || {}) },
    strm: (() => {
      const strm = { ...d.strm, ...(raw.strm || {}) };
      if (!['proxy', 'redirect'].includes(strm.playMode)) strm.playMode = 'redirect';
      // 飞牛授权文件夹/共享目录作为默认 STRM 输出（用户未自定义时）
      const envDir = require('./paths').defaultStrmDir();
      if (envDir && (!raw.strm || !raw.strm.outputDir || raw.strm.outputDir === 'strm')) strm.outputDir = envDir;
      return strm;
    })(),
    subtitle: {
      ...d.subtitle, ...(raw.subtitle || {}),
      assrt: { ...d.subtitle.assrt, ...((raw.subtitle || {}).assrt || {}) },
      opensubtitles: { ...d.subtitle.opensubtitles, ...((raw.subtitle || {}).opensubtitles || {}) },
      subhd: { ...d.subtitle.subhd, ...((raw.subtitle || {}).subhd || {}) },
      zimuku: { ...d.subtitle.zimuku, ...((raw.subtitle || {}).zimuku || {}) },
      subdl: { ...d.subtitle.subdl, ...((raw.subtitle || {}).subdl || {}) },
      subf2m: { ...d.subtitle.subf2m, ...((raw.subtitle || {}).subf2m || {}) },
      subtitlecat: { ...d.subtitle.subtitlecat, ...((raw.subtitle || {}).subtitlecat || {}) }
    },
    log: { ...d.log, ...(raw.log || {}) },
    network: {
      ...d.network, ...(raw.network || {}),
      notifyEvents: { ...d.network.notifyEvents, ...((raw.network || {}).notifyEvents || {}) }
    },
    tgChannels: normalizeChannels(raw.tgChannels),
    pansouChannels: Array.isArray(raw.pansouChannels)
      ? raw.pansouChannels.map(s => String((s && typeof s === 'object' ? s.name : s) || '').trim().replace(/^@/, '')).filter(Boolean).slice(0, 30)
      : d.pansouChannels,
    pan115Accounts: Array.isArray(raw.pan115Accounts) ? raw.pan115Accounts.map(sanitizeAccount).filter(Boolean) : []
  };
  delete merged.defaultTransferAccountId; // 多端只为同时在线，不再分配用途/默认端
  delete merged.defaultPlayAccountId;
  delete merged.dailyTransferLimit; // 单日转存上限已移除，旧配置残留字段清理
  delete merged.dailyTransferSizeGB;
  delete merged.transferStats;
  return merged;
}

let loadError = null; // 非 ENOENT 读取失败：禁止后续 save 覆盖原文件（凭据可能还在里面）
function load() {
  let text;
  try { text = fs.readFileSync(CONFIG_PATH, 'utf8'); }
  catch (e) {
    if (e.code !== 'ENOENT') {
      // 文件存在但读不了（权限/IO 错误）：不自动生成新配置覆盖，避免把凭据冲掉
      loadError = e;
      console.error('config.json 读取失败（' + (e.code || e.message) + '），已使用默认配置且禁止保存覆盖原文件，请修复后重启');
      return mergeDefaults({});
    }
    const cfg = mergeDefaults({});
    if (process.env.PAN115_DATA_DIR) {
      cfg.adminPassword = crypto.randomBytes(9).toString('base64url');
      try {
        fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
        fs.writeFileSync(path.join(path.dirname(CONFIG_PATH), 'initial-password.txt'),
          '115影库初始管理员密码：' + cfg.adminPassword + '\n登录后请在设置中修改。\n', { mode: 0o600 });
        console.log('首次启动：已生成随机管理员密码，见数据目录 initial-password.txt');
      } catch (e) { console.error('首次启动写配置失败：' + e.message); }
    }
    return cfg;
  }
  try { return mergeDefaults(JSON.parse(text)); }
  catch (e) {
    // 配置损坏时备份原文件再用默认值，避免下一次 save 把凭据覆盖没
    try { fs.copyFileSync(CONFIG_PATH, CONFIG_PATH + '.corrupt-' + Date.now()); } catch { /* 忽略 */ }
    console.error('config.json 解析失败，已备份原文件并使用默认配置：' + e.message);
    return mergeDefaults({});
  }
}
function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  if (!Object.keys(patch).length) return {}; // 显式传空对象 = 清空该组（如 categoryCids）
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(out[k], v) : v;
  }
  return out;
}

let current = load();

function get() { return current; }
function defaults() { return JSON.parse(JSON.stringify(DEFAULTS)); }

function writeConfigAtomic(cfg) {
  if (loadError) throw new Error('配置文件读取失败（' + (loadError.code || loadError.message) + '），为防覆盖原凭据已禁止保存，请修复文件权限后重启');
  const tmp = CONFIG_PATH + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, CONFIG_PATH);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
    throw e;
  }
}
function save(patch) {
  // 空 patch = 不修改（曾因 deepMerge 空对象返回 {} 把全部凭据清空）
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) return current;
  const next = mergeDefaults(deepMerge(current, patch));
  writeConfigAtomic(next); // 先落盘成功再替换内存，写失败内存保持旧配置
  current = next;
  return current;
}

/** 恢复默认：保留凭据/账号/密码/端口/目录 cid，只重置其余设置 */
function resetDefaults() {
  const keep = {
    port: current.port, adminPassword: current.adminPassword,
    tmdbApiKey: current.tmdbApiKey, tmdbReadToken: current.tmdbReadToken,
    pan115Cookie: current.pan115Cookie, pan115Accounts: current.pan115Accounts,
    pan115ManualStatus: current.pan115ManualStatus,
    dirCids: current.dirCids, categoryCids: current.categoryCids, playKey: current.playKey,
    subtitle: { ...DEFAULTS.subtitle, assrt: { ...DEFAULTS.subtitle.assrt, token: current.subtitle.assrt.token },
      opensubtitles: { ...DEFAULTS.subtitle.opensubtitles, apiKey: current.subtitle.opensubtitles.apiKey,
        username: current.subtitle.opensubtitles.username, password: current.subtitle.opensubtitles.password },
      subhd: { ...DEFAULTS.subtitle.subhd, email: current.subtitle.subhd.email, password: current.subtitle.subhd.password,
        cookie: current.subtitle.subhd.cookie, userAgent: current.subtitle.subhd.userAgent, baseUrl: current.subtitle.subhd.baseUrl },
      zimuku: { ...DEFAULTS.subtitle.zimuku, cookie: current.subtitle.zimuku.cookie, baseUrl: current.subtitle.zimuku.baseUrl },
      subdl: { ...DEFAULTS.subtitle.subdl, apiKey: current.subtitle.subdl.apiKey } },
    network: { ...DEFAULTS.network, tgBotToken: current.network.tgBotToken, tgChatId: current.network.tgChatId }
  };
  const next = mergeDefaults({ ...defaults(), ...keep });
  writeConfigAtomic(next);
  current = next;
  return current;
}

/* ---------------- 二级分类 YAML（简单子集解析） ---------------- */
function parseCategoryYaml(text) {
  const rules = [];
  let cur = null;
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/#.*$/, '').trimEnd();
    if (!line.trim()) continue;
    const mItem = /^\s*-\s*match\s*:\s*(.*)$/.exec(line);
    const mCat = /^\s*category\s*:\s*(.+)$/.exec(line);
    if (mItem) {
      cur = { match: {}, category: '' };
      for (const part of mItem[1].split(',').map(s => s.trim()).filter(Boolean)) {
        const kv = /^([a-z]+)\s*=\s*(.+)$/.exec(part);
        if (!kv) throw new Error('分类 YAML 第 ' + (i + 1) + ' 行 match 格式不对：' + part);
        const [, k, v] = kv;
        if (!['type', 'lang', 'genre'].includes(k)) throw new Error('分类 YAML 第 ' + (i + 1) + ' 行未知条件：' + k + '（只支持 type/lang/genre）');
        if (k === 'type' && !['movie', 'tv'].includes(v)) throw new Error('分类 YAML 第 ' + (i + 1) + ' 行 type 只能是 movie 或 tv');
        if (k === 'genre' && !/^\d+$/.test(v)) throw new Error('分类 YAML 第 ' + (i + 1) + ' 行 genre 必须是 TMDB 类型编号（数字）');
        cur.match[k] = k === 'genre' ? Number(v) : v;
      }
      rules.push(cur);
    } else if (mCat) {
      if (!cur) throw new Error('分类 YAML 第 ' + (i + 1) + ' 行 category 前缺少 match');
      cur.category = mCat[1].trim().replace(/^\/+|\/+$/g, '');
      if (!cur.category || cur.category.includes('..')) throw new Error('分类 YAML 第 ' + (i + 1) + ' 行 category 不合法');
    } else {
      throw new Error('分类 YAML 第 ' + (i + 1) + ' 行无法识别：' + line.trim().slice(0, 60));
    }
  }
  if (!rules.length) throw new Error('分类 YAML 至少要有一条规则');
  for (const r of rules) if (!r.category) throw new Error('分类 YAML 有规则缺少 category');
  return rules;
}

/* ---------------- 配置校验 ---------------- */
const isUrl = s => { try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; } };
const numIn = (v, min, max) => Number.isFinite(Number(v)) && Number(v) >= min && Number(v) <= max;

/** 校验前端提交的 patch，返回错误字符串或 null。只校验出现的字段。 */
function validatePatch(p) {
  if (!p || typeof p !== 'object') return '配置格式不对';
  if (p.siteName !== undefined && (!String(p.siteName).trim() || String(p.siteName).length > 30)) return '站名不能为空且不超过 30 字';
  if (p.tmdbApiBase !== undefined && p.tmdbApiBase && !isUrl(p.tmdbApiBase)) return 'TMDB 接口地址必须是 http(s) URL';
  if (p.tmdbImageBase !== undefined && p.tmdbImageBase && !isUrl(p.tmdbImageBase)) return 'TMDB 图片域名必须是 http(s) URL';
  if (p.tmdbLanguage !== undefined && !/^[a-z]{2}(-[A-Z]{2})?$/.test(p.tmdbLanguage)) return 'TMDB 语言格式如 zh-CN / en-US';
  if (p.tmdbRegion !== undefined && p.tmdbRegion && !/^[A-Z]{2}$/.test(p.tmdbRegion)) return 'TMDB 地区格式如 CN / US（两位大写）';
  if (p.tmdbTimeoutSec !== undefined && !numIn(p.tmdbTimeoutSec, 3, 120)) return 'TMDB 请求超时需在 3–120 秒';
  if (p.catalog) {
    if (p.catalog.enabled !== undefined && typeof p.catalog.enabled !== 'boolean') return '自动采集开关必须是布尔值';
    if (p.catalog.hour !== undefined && !numIn(p.catalog.hour, 0, 23)) return '采集时间需在 0–23 点';
    if (p.catalog.pages !== undefined && !numIn(p.catalog.pages, 1, 5)) return '每榜单采集页数需在 1–5';
  }
  if (p.searchTimeoutSec !== undefined && !numIn(p.searchTimeoutSec, 3, 120)) return '搜索超时需在 3–120 秒';
  if (p.searchMinSizeMB !== undefined && !numIn(p.searchMinSizeMB, 0, 102400)) return '最小体积过滤需在 0–102400 MB';
  if (p.searchPerSourceLimit !== undefined && !numIn(p.searchPerSourceLimit, 1, 200)) return '每源结果上限需在 1–200';
  if (p.resourceCacheHours !== undefined && !numIn(p.resourceCacheHours, 1, 720)) return '资源缓存有效期需在 1–720 小时';
  if (p.pansouApiUrl !== undefined && p.pansouApiUrl && !isUrl(p.pansouApiUrl)) return 'PanSou API 地址必须是 http(s) URL';
  if (p.publicBaseUrl !== undefined && p.publicBaseUrl && !isUrl(p.publicBaseUrl)) return '对外访问地址必须是 http(s) URL';
  if (p.updateSource !== undefined && p.updateSource && !isUrl(p.updateSource)) return '更新源地址必须是 http(s) URL';
  if (p.transferConcurrency !== undefined && !numIn(p.transferConcurrency, 1, 10)) return '转存并发需在 1–10';
  if (p.rootDirName !== undefined && (!String(p.rootDirName).trim() || /[\\/:*?"<>|]/.test(p.rootDirName))) return '根目录名不合法';
  if (p.dirs) for (const k of ['pending', 'library', 'redundant', 'existing']) {
    if (p.dirs[k] !== undefined && (!String(p.dirs[k]).trim() || /[\\/:*?"<>|]/.test(p.dirs[k]))) return '目录名不合法：' + k;
  }
  if (p.dirCids) for (const [k, v] of Object.entries(p.dirCids)) {
    if (v !== '' && v != null && !/^\d+$/.test(String(v))) return '目录 cid 必须是纯数字（' + k + '）';
  }
  if (p.organize) {
    const o = p.organize;
    if (o.categoryYaml !== undefined) { try { parseCategoryYaml(o.categoryYaml); } catch (e) { return e.message; } }
    for (const k of ['namingTemplate', 'episodeNamingTemplate', 'seasonDirTemplate']) {
      if (o[k] !== undefined) {
        if (!String(o[k]).trim()) return '命名模板不能为空';
        const vars = String(o[k]).match(/\{([a-z]+)(?::\d+)?\}/g) || [];
        for (const v of vars) {
          const name = /\{([a-z]+)/.exec(v)[1];
          if (!['title', 'year', 'quality', 'season', 'episode', 'tmdb'].includes(name)) return '命名模板未知变量 ' + v + '（可用 {title} {year} {quality} {season} {episode} {tmdb}）';
        }
      }
    }
    if (o.lowConfidence !== undefined && !['review', 'skip'].includes(o.lowConfidence)) return '低置信策略只能是 review 或 skip';
  }
  if (p.wash) {
    if (p.wash.sizeStrategy !== undefined && !['larger', 'smaller', 'any'].includes(p.wash.sizeStrategy)) return '洗版体积策略不合法';
    for (const k of ['enabled', 'keepEarlierOnTie', 'excludeCam']) {
      if (p.wash[k] !== undefined && typeof p.wash[k] !== 'boolean') return '洗版开关必须是布尔值：' + k;
    }
    if (p.wash.dimensions !== undefined) {
      if (!Array.isArray(p.wash.dimensions)) return '洗版维度配置格式不对';
      const keys = p.wash.dimensions.map(d => d && typeof d === 'object' ? d.key : d);
      if (keys.some(k => !quality.DIMENSION_KEYS.includes(k))) return '洗版维度包含未知项';
      if (new Set(keys).size !== keys.length) return '洗版维度不能重复';
      if (!quality.normalizeDimensions(p.wash.dimensions).some(d => d.enabled)) return '洗版维度至少启用一项';
    }
  }
  if (p.strm) {
    if (p.strm.playMode !== undefined && !['proxy', 'redirect'].includes(p.strm.playMode)) return '播放模式只能是 proxy（服务器反代）或 redirect（302 直链）';
    if (p.strm.videoExtensions !== undefined && !/^[a-z0-9]+(,[a-z0-9]+)*$/i.test(String(p.strm.videoExtensions).replace(/\s/g, ''))) return '视频扩展名格式如 mkv,mp4,avi';
    if (p.strm.outputDir !== undefined) {
      const dir = String(p.strm.outputDir).trim();
      if (!dir || dir.includes('\0')) return 'STRM 输出目录不能为空';
      try { require('./paths').ensureStrmDir(dir); } catch (e) { return e.message; }
    }
  }
  if (p.network) {
    if (p.network.proxy && String(p.network.proxy).trim().toLowerCase() !== 'env'
      && !/^(https?|socks5h?):\/\/[^\s]+$/i.test(String(p.network.proxy).trim())) {
      return '代理地址必须是 http:// 或 socks5:// 地址，如 http://127.0.0.1:7890、socks5://127.0.0.1:10808（留空自动用环境变量）';
    }
  }
  if (p.subtitle) {
    const sb = p.subtitle;
    if (sb.language !== undefined && !['chs', 'cht', 'bilingual'].includes(sb.language)) return '字幕语言偏好不合法';
    if (sb.format !== undefined && !['any', 'srt', 'ass'].includes(sb.format)) return '字幕格式偏好不合法';
    if (sb.strictness !== undefined && !['strict', 'normal', 'loose'].includes(sb.strictness)) return '字幕匹配严格度不合法';
    if (sb.rateLimitPerMinute !== undefined && !numIn(sb.rateLimitPerMinute, 1, 60)) return '字幕源配额需在 1–60 次/分钟';
    for (const [key, label] of [['subhd', 'SubHD'], ['zimuku', '字幕库']]) {
      const v = sb[key] && sb[key].baseUrl;
      if (v !== undefined && v !== '' && !isUrl(v)) return label + '站点地址必须是 http(s) URL';
    }
  }
  if (p.log) {
    if (p.log.level !== undefined && !['debug', 'info', 'warn', 'error'].includes(p.log.level)) return '日志级别不合法';
    if (p.log.retentionDays !== undefined && !numIn(p.log.retentionDays, 1, 90)) return '日志保留天数需在 1–90';
  }
  return null;
}

/** 全部 115 账号（含旧版手动 Cookie 合成的账号），内部使用，含凭据勿外发 */
function pan115Accounts() {
  const list = (current.pan115Accounts || []).filter(a => a && a.cookie);
  if (current.pan115Cookie && !list.some(a => a.id === 'manual')) {
    const st = current.pan115ManualStatus || {};
    list.unshift({
      id: 'manual', app: 'manual', label: '手动 Cookie', cookie: current.pan115Cookie,
      userName: '', createdAt: 0,
      lastSeenAt: Number(st.lastSeenAt) || 0,
      online: st.online === true ? true : st.online === false ? false : null
    });
  }
  return list;
}

/**
 * 多端只是让账号同时在线，不分配用途：自动选端顺序 =
 * 在线（或未验证）优先、最近验证在线的优先、后登录的优先；已确认失效的排最后。
 */
function orderPan115Accounts(list) {
  return [...(list || [])].sort((a, b) =>
    (a.online === false ? 1 : 0) - (b.online === false ? 1 : 0)
    || (b.lastSeenAt || 0) - (a.lastSeenAt || 0)
    || (b.createdAt || 0) - (a.createdAt || 0));
}
function pickPan115Account() {
  return orderPan115Accounts(pan115Accounts())[0] || null;
}

function addPan115Account({ app, label, cookie, userName }) {
  const accounts = (current.pan115Accounts || []).filter(a => a.app !== app);
  const acct = {
    id: crypto.randomBytes(6).toString('hex'),
    app, label: label || app, cookie, userName: userName || '',
    createdAt: Date.now(), lastSeenAt: Date.now(), online: true
  };
  accounts.push(acct);
  save({ pan115Accounts: accounts });
  return acct;
}

/** 记录某端在线状态（验证成功/失效时调用）；状态没变且刚验证过则不写盘 */
function markPan115Account(id, online) {
  const now = Date.now();
  if (id === 'manual') {
    const st = current.pan115ManualStatus || {};
    if (st.online === online && now - (st.lastSeenAt || 0) < 60000) return;
    save({ pan115ManualStatus: { online, lastSeenAt: online ? now : (st.lastSeenAt || 0) } });
    return;
  }
  let changed = false;
  const accounts = (current.pan115Accounts || []).map(a => {
    if (a.id !== id) return a;
    if (a.online === online && now - (a.lastSeenAt || 0) < 60000) return a;
    changed = true;
    return { ...a, online, lastSeenAt: online ? now : (a.lastSeenAt || 0) };
  });
  if (changed) save({ pan115Accounts: accounts });
}

function updatePan115Account(id, patch) {
  if (id === 'manual') return true;
  let found = false;
  const accounts = (current.pan115Accounts || []).map(a => {
    if (a.id !== id) return a;
    found = true;
    const next = { ...a };
    if (typeof patch.label === 'string' && patch.label.trim()) next.label = patch.label.trim().slice(0, 40);
    return next;
  });
  if (!found) return false;
  save({ pan115Accounts: accounts });
  return true;
}

function deletePan115Account(id) {
  if (id === 'manual') { save({ pan115Cookie: '', pan115ManualStatus: { online: null, lastSeenAt: 0 } }); return true; }
  save({ pan115Accounts: (current.pan115Accounts || []).filter(a => a.id !== id) });
  return true;
}

const maskTail = s => (s ? '••••' + String(s).slice(-4) : '');
function maskProxy(s) {
  if (!s) return '';
  try { const u = new URL(s); if (u.password) u.password = '••••'; return u.toString().replace(/\/$/, ''); } catch { return '••••'; }
}

/** 给前端的脱敏配置：绝不下发密钥/Cookie/密码原文 */
function masked() {
  const c = current;
  return {
    siteName: c.siteName, updateSource: c.updateSource || '',
    homeSections: c.homeSections,
    adultFilter: c.adultFilter,
    tmdbConfigured: !!(c.tmdbApiKey || c.tmdbReadToken),
    tmdbApiKeySet: !!c.tmdbApiKey, tmdbReadTokenSet: !!c.tmdbReadToken,
    tmdbAuthMode: c.tmdbAuthMode, tmdbApiBase: c.tmdbApiBase,
    tmdbLanguage: c.tmdbLanguage, tmdbRegion: c.tmdbRegion,
    tmdbImageBase: c.tmdbImageBase, tmdbTimeoutSec: c.tmdbTimeoutSec,
    catalog: c.catalog,
    pansouEnabled: c.pansouEnabled, pansouApiUrl: c.pansouApiUrl,
    searchTimeoutSec: c.searchTimeoutSec, searchQualityPreference: c.searchQualityPreference,
    searchMinSizeMB: c.searchMinSizeMB, searchExcludeKeywords: c.searchExcludeKeywords,
    searchPerSourceLimit: c.searchPerSourceLimit, resourceCacheHours: c.resourceCacheHours,
    pan115Configured: pan115Accounts().length > 0,
    pan115Accounts: orderPan115Accounts(pan115Accounts()).map(a => ({
      id: a.id, app: a.app, label: a.label, userName: a.userName || '',
      createdAt: a.createdAt || 0, lastSeenAt: a.lastSeenAt || 0,
      online: a.online === true ? true : a.online === false ? false : null
    })),
    rootDirName: c.rootDirName, dirs: c.dirs, dirCids: c.dirCids,
    transferConcurrency: c.transferConcurrency,
    organize: c.organize,
    wash: { ...c.wash, dimensionMeta: quality.DIMENSIONS },
    publicBaseUrl: c.publicBaseUrl,
    playKeySet: !!c.playKey, playKeyMasked: maskTail(c.playKey),
    strm: c.strm,
    subtitle: {
      enabled: c.subtitle.enabled, language: c.subtitle.language,
      format: c.subtitle.format, strictness: c.subtitle.strictness,
      rateLimitPerMinute: c.subtitle.rateLimitPerMinute,
      assrt: { enabled: c.subtitle.assrt.enabled, tokenSet: !!c.subtitle.assrt.token, tokenMasked: maskTail(c.subtitle.assrt.token) },
      opensubtitles: {
        enabled: c.subtitle.opensubtitles.enabled,
        apiKeySet: !!c.subtitle.opensubtitles.apiKey, apiKeyMasked: maskTail(c.subtitle.opensubtitles.apiKey),
        username: c.subtitle.opensubtitles.username || '', passwordSet: !!c.subtitle.opensubtitles.password
      },
      subhd: {
        enabled: c.subtitle.subhd.enabled, email: c.subtitle.subhd.email || '',
        passwordSet: !!c.subtitle.subhd.password, cookieSet: !!c.subtitle.subhd.cookie,
        userAgent: c.subtitle.subhd.userAgent || '', baseUrl: c.subtitle.subhd.baseUrl || 'https://subhd.tv'
      },
      zimuku: {
        enabled: c.subtitle.zimuku.enabled, cookieSet: !!c.subtitle.zimuku.cookie,
        baseUrl: c.subtitle.zimuku.baseUrl || 'https://zimuku.org'
      },
      subdl: { enabled: c.subtitle.subdl.enabled, apiKeySet: !!c.subtitle.subdl.apiKey, apiKeyMasked: maskTail(c.subtitle.subdl.apiKey) },
      subf2m: { enabled: c.subtitle.subf2m.enabled },
      subtitlecat: { enabled: c.subtitle.subtitlecat.enabled }
    },
    log: c.log,
    network: {
      proxy: maskProxy(c.network.proxy), proxySet: !!c.network.proxy, proxyEnabled: c.network.proxyEnabled !== false,
      tgNotifyEnabled: c.network.tgNotifyEnabled,
      tgBotTokenSet: !!c.network.tgBotToken, tgBotTokenMasked: maskTail(c.network.tgBotToken),
      tgChatId: c.network.tgChatId ? maskTail(c.network.tgChatId) : '',
      notifyEvents: c.network.notifyEvents
    }
  };
}

module.exports = {
  get, save, masked, defaults, resetDefaults, validatePatch, parseCategoryYaml,
  normalizeChannels, CONFIG_PATH, DEFAULT_CATEGORY_YAML,
  pan115Accounts, orderPan115Accounts, pickPan115Account, addPan115Account, updatePan115Account, deletePan115Account, markPan115Account, normalizeWash, sanitizeAccount
};
