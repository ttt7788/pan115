'use strict';
/** 自动整理纯逻辑：分类、命名、季集解析、落位计划。只移动不删除。 */

const config = require('./config');
const categoryLib = require('./category');
const quality = require('./quality');
const DEFAULT_VIDEO_EXT = ['mkv', 'mp4', 'avi', 'ts', 'm2ts', 'mov', 'wmv', 'flv', 'rmvb', 'iso', 'mpg', 'mpeg', 'webm'];
function videoExtSet() {
  const raw = (config.get().strm && config.get().strm.videoExtensions) || '';
  const list = String(raw).split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  return new Set(list.length ? list : DEFAULT_VIDEO_EXT);
}
const SUB_EXT = new Set(['srt', 'ass', 'ssa', 'vtt', 'sub', 'sup']);

function extOf(name) {
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}
function isVideo(name) { return videoExtSet().has(extOf(name)); }
function isSubtitle(name) { return SUB_EXT.has(extOf(name)); }

function sanitize(name) {
  return String(name || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || '未命名';
}

/** 二级分类：按 YAML 规则顺序匹配（mediaType/genre/country/language/year），无命中走内置兜底 */
function categoryMatch(title) {
  try {
    const rules = config.parseCategoryYaml(config.get().organize.categoryYaml);
    return categoryLib.matchCategory(title, rules);
  } catch { return null; }
}
function categoryReason(title) {
  const [top, sub] = categoryFor(title);
  const facts = categoryLib.titleFacts(title);
  const hit = categoryMatch(title);
  const bits = [title.mediaType === 'tv' ? '剧集' : '电影'];
  if (facts.genreNames.length) bits.push(facts.genreNames.join('/'));
  if (facts.countryNames.length) bits.push(facts.countryNames.join('/'));
  if (facts.language) bits.push('原语言 ' + facts.language);
  if (facts.year) bits.push(String(facts.year));
  if (hit && hit.rule.name) bits.push('规则「' + hit.rule.name + '」');
  return top + ' / ' + sub + '（' + bits.join(' · ') + '）';
}

function categoryFromYaml(title) {
  const hit = categoryMatch(title);
  if (!hit) return null;
  const parts = hit.parts.map(x => sanitize(x)).filter(Boolean);
  return parts.length ? parts : null;
}

function categoryFor(title) {
  const fromYaml = categoryFromYaml(title);
  if (fromYaml) return fromYaml.length >= 2 ? [fromYaml[0], fromYaml.slice(1).join('/')] : [fromYaml[0], '其它'];
  // 内置兜底（YAML 无命中/不合法时）：国家与原语言一起判断
  const facts = categoryLib.titleFacts(title);
  const has = id => facts.genreIds.includes(id);
  const lang = facts.language;
  const inCountry = codes => codes.some(c => facts.countries.includes(c));
  const chinese = lang === 'zh' || inCountry(['CN', 'HK', 'TW']);
  if (title.mediaType === 'movie') {
    if (has(99)) return ['电影', '纪录片'];
    if (has(16)) return ['电影', '动画电影'];
    if (chinese) return ['电影', '华语电影'];
    return ['电影', '外语电影'];
  }
  if (has(99)) return ['电视剧', '纪录片'];
  if (has(10763)) return ['电视剧', '新闻'];
  if (has(10764) || has(10767)) return ['电视剧', '综艺'];
  if (has(10762)) return ['电视剧', '儿童'];
  if (has(16)) return ['电视剧', (lang === 'ja' || inCountry(['JP'])) ? '日番' : chinese ? '国漫' : '其它动画'];
  if (chinese) return ['电视剧', '国产剧'];
  if (lang === 'ja' || lang === 'ko' || inCountry(['JP', 'KR'])) return ['电视剧', '日韩剧'];
  if (lang === 'en' || inCountry(['US', 'GB', 'CA', 'AU', 'NZ'])) return ['电视剧', '欧美剧'];
  return ['电视剧', '其它'];
}

/** 二级分类规则涉及的全部目录（媒体库相对路径，去重）：YAML 规则 + 内置兜底分类 */
const FALLBACK_CATEGORIES = [
  '电影/动画电影', '电影/华语电影', '电影/外语电影', '电影/纪录片',
  '电视剧/纪录片', '电视剧/新闻', '电视剧/综艺', '电视剧/儿童', '电视剧/日番', '电视剧/国漫', '电视剧/其它动画',
  '电视剧/国产剧', '电视剧/日韩剧', '电视剧/欧美剧', '电视剧/其它'
];
function categoryPaths() {
  const seen = new Set();
  const out = [];
  const add = parts => {
    const clean = parts.map(x => sanitize(x)).filter(Boolean);
    if (!clean.length) return;
    const p = clean.join('/');
    if (!seen.has(p)) { seen.add(p); out.push(p); }
  };
  try {
    for (const r of config.parseCategoryYaml(config.get().organize.categoryYaml)) {
      add(String(r.category || '').split('/'));
    }
  } catch { /* YAML 不合法时只用兜底分类，保存时已有校验拦截 */ }
  for (const p of FALLBACK_CATEGORIES) add(p.split('/'));
  return out;
}

function titleDirName(title) {
  return sanitize(title.title) + (title.year ? '-' + title.year : '') + '-[tmdb=' + title.tmdbId + ']';
}

const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function cnNum(s) {
  s = String(s || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (CN_NUM[s]) return CN_NUM[s];
  const m = /^十([一二三四五六七八九])$/.exec(s);
  if (m) return 10 + CN_NUM[m[1]];
  const m2 = /^([一二三四五六七八九])十([一二三四五六七八九])?$/.exec(s);
  if (m2) return CN_NUM[m2[1]] * 10 + (m2[2] ? CN_NUM[m2[2]] : 0);
  return null;
}
const NUM = '(\\d{1,2}|[一二两三四五六七八九十]{1,3})';
function seasonRange(a, b) {
  a = cnNum(a); b = cnNum(b);
  if (!a || !b || a < 1 || b < a || b > 40) return null;
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
}

/**
 * 链接覆盖季集识别：多季包 / 单季包 / 单集 / 全集（季未知）。
 * 识别 S01-S03、S1-3、Season 1-3、第1-3季、1-3季、全3季、共3季、三季全、
 * S02 全24集、S02E01-E12、第2季、S02E05、全集/全剧/合集。
 * 返回 { kind:'multi'|'season'|'episode'|'complete'|'unknown', seasons:[], season, episode,
 *        episodeFrom, episodeTo, episodeCount, label }
 */
function parseCoverage(name) {
  const s = String(name || '');
  const epCountM = /(?:全|共|更新至)\s*(\d{1,4})\s*集/.exec(s) || /(\d{1,4})\s*集全/.exec(s);
  const episodeCount = epCountM ? Number(epCountM[1]) : null;
  const finish = (kind, seasons, extra = {}) => ({
    kind, seasons: seasons || [], season: seasons && seasons.length === 1 ? seasons[0] : null,
    episode: null, episodeFrom: null, episodeTo: null, episodeCount, ...extra,
    label: coverageLabel(kind, seasons, extra.episode, episodeCount, extra.episodeFrom, extra.episodeTo)
  });
  let m;
  // 多季范围：S01-S03 / S01~03 / Season 1-3 / 第1-3季 / 1-3季（季字或 S 前缀防年份/集数误判）
  m = /\bS(\d{1,2})\s*[-~～至]\s*S?(\d{1,2})\b(?!\s*E\d)/i.exec(s)
    || new RegExp('(?:season\\s*|第\\s*)' + NUM + '\\s*[-~～至]\\s*(?:season\\s*|第\\s*)?' + NUM + '\\s*季', 'i').exec(s)
    || new RegExp('season\\s*' + NUM + '\\s*[-~～至]\\s*(?:season\\s*)?' + NUM + '\\b', 'i').exec(s)
    || new RegExp(NUM + '\\s*[-~～至]\\s*' + NUM + '\\s*季').exec(s);
  if (m) {
    const seasons = seasonRange(m[1], m[2]);
    if (seasons && seasons.length > 1) return finish('multi', seasons);
    if (seasons) return finish('season', seasons);
  }
  // 全N季 / 共N季 / N季全（从第 1 季起）
  if ((m = new RegExp('(?:全|共)\\s*' + NUM + '\\s*季').exec(s))
    || (m = new RegExp(NUM + '\\s*季\\s*(?:全|完结|合集)').exec(s))) {
    const n = cnNum(m[1]);
    if (n && n >= 1 && n <= 40) return finish(n > 1 ? 'multi' : 'season', seasonRange(1, n));
  }
  // 季内集数范围：S02E01-E12 / S02 第1-12集
  if ((m = /\bS(\d{1,2})[\s._-]?E(\d{1,3})\s*[-~～至]\s*E?(\d{1,3})\b/i.exec(s))) {
    return finish('season', [Number(m[1])], { episodeFrom: Number(m[2]), episodeTo: Number(m[3]), episodeCount: episodeCount || (Number(m[3]) - Number(m[2]) + 1) });
  }
  // 单集：S02E05（后面不跟集数范围）
  if ((m = /\bS(\d{1,2})[\s._-]?E(\d{1,3})\b/i.exec(s)) && !episodeCount) {
    return finish('episode', [Number(m[1])], { episode: Number(m[2]) });
  }
  if ((m = new RegExp('第\\s*' + NUM + '\\s*季[^集]{0,12}第\\s*(\\d{1,3})\\s*[集话回]').exec(s)) && !episodeCount) {
    const season = cnNum(m[1]);
    if (season) return finish('episode', [season], { episode: Number(m[2]) });
  }
  // 单季包：第2季 / Season 2 / S02（带全集/合集/集数或独立季标记）
  if ((m = new RegExp('第\\s*' + NUM + '\\s*季').exec(s)) || (m = /\bseason\s*(\d{1,2})\b/i.exec(s))) {
    const season = cnNum(m[1]);
    if (season) return finish('season', [season]);
  }
  if ((m = /\bS(\d{1,2})\b/i.exec(s)) && (episodeCount || /全集|全剧|完结|合集|整季/.test(s))) {
    return finish('season', [Number(m[1])]);
  }
  // 无季标记的集数范围/全N集：默认第 1 季单季包
  if ((m = /(?:^|[^a-z])E(\d{1,3})\s*[-~～至]\s*E?(\d{1,3})\b/i.exec(s))
    || (m = /第\s*(\d{1,3})\s*[-~～至]\s*(\d{1,3})\s*集/.exec(s))) {
    return finish('season', [1], { episodeFrom: Number(m[1]), episodeTo: Number(m[2]), episodeCount: episodeCount || (Number(m[2]) - Number(m[1]) + 1) });
  }
  if (episodeCount && episodeCount > 1) return finish('season', [1]);
  if (/全集|全剧|全季|完结|合集|整包/.test(s)) return finish('complete', []);
  const ep = parseEpisode(s);
  if (ep) return finish('episode', [ep.season], { episode: ep.episode });
  return finish('unknown', []);
}
function seasonLabel(seasons) {
  if (!seasons || !seasons.length) return '';
  const p = n => 'S' + String(n).padStart(2, '0');
  const contiguous = seasons.every((v, i) => i === 0 || v === seasons[i - 1] + 1);
  return contiguous && seasons.length > 1 ? p(seasons[0]) + '-' + p(seasons[seasons.length - 1]) : seasons.map(p).join('、');
}
function coverageLabel(kind, seasons, episode, episodeCount, episodeFrom, episodeTo) {
  if (kind === 'multi') return '多季包 · ' + seasonLabel(seasons);
  if (kind === 'season') {
    let t = '单季包 · ' + seasonLabel(seasons);
    if (episodeFrom && episodeTo) t += ' E' + String(episodeFrom).padStart(2, '0') + '-E' + String(episodeTo).padStart(2, '0');
    else if (episodeCount > 1) t += ' 全' + episodeCount + '集';
    return t;
  }
  if (kind === 'episode') return seasonLabel(seasons) + 'E' + String(episode || 0).padStart(2, '0');
  if (kind === 'complete') return '整包 · 全集';
  return '';
}

/** 从目录路径段识别季（Season 02 / S02 / 第2季 文件夹），多季包内文件常只标集数靠文件夹分季 */
function seasonFromPath(relPath) {
  const parts = String(relPath || '').split(/[\\/]/).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    let m = /^(?:season|s)\s*(\d{1,2})$/i.exec(p.trim()) || new RegExp('^第\\s*' + NUM + '\\s*季$').exec(p.trim());
    if (m) { const n = cnNum(m[1]); if (n) return n; }
    m = /\bseason\s*(\d{1,2})\b/i.exec(p) || new RegExp('第\\s*' + NUM + '\\s*季').exec(p);
    if (m) { const n = cnNum(m[1]); if (n) return n; }
  }
  return null;
}

/** 季集解析：S01E02 / S1E2 / 第3集 / EP03 / E03；relPath 文件夹季优先于无季标记的集数 */
function parseEpisode(name, relPath) {
  const s = String(name || '');
  let m = /S(\d{1,2})[\s._-]?E(\d{1,3})/i.exec(s);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = new RegExp('第\\s*' + NUM + '\\s*季.*?第\\s*(\\d{1,3})\\s*[集话回]').exec(s);
  if (m && cnNum(m[1])) return { season: cnNum(m[1]), episode: Number(m[2]) };
  const pathSeason = seasonFromPath(relPath);
  m = /第\s*(\d{1,3})\s*[集话回]/i.exec(s);
  if (m) return { season: pathSeason || 1, episode: Number(m[1]) };
  m = /\bEP?(\d{1,3})\b/i.exec(s.replace(/\.(mkv|mp4|avi|ts|mov)$/i, ''));
  if (m && Number(m[1]) > 0 && Number(m[1]) < 500) return { season: pathSeason || 1, episode: Number(m[1]) };
  // 文件名只有集数数字（如 05.mkv）且在季文件夹内
  if (pathSeason && (m = /(?:^|[\s._\-\[])(\d{1,3})(?:[\s._\-\]]|$)/.exec(s.replace(/\.[^.]+$/, '')))) {
    const e = Number(m[1]);
    if (e > 0 && e < 500) return { season: pathSeason, episode: e };
  }
  return null;
}

/** 命名模板：{title} {year} {quality} {season} {episode} {tmdb}，{season:02} 表示补零到 2 位 */
function applyTemplate(tpl, vars) {
  return sanitize(String(tpl || '').replace(/\{(title|year|quality|season|episode|tmdb)(?::(\d+))?\}/g, (_, k, pad) => {
    let v = vars[k] == null ? '' : String(vars[k]);
    if (pad && /^\d+$/.test(v)) v = v.padStart(Number(pad), '0');
    return v;
  }).replace(/\.{2,}/g, '.').replace(/^[.\s]+|[.\s]+$/g, ''));
}
function seasonDirName(season) {
  const tpl = (config.get().organize && config.get().organize.seasonDirTemplate) || 'Season {season:02}';
  return applyTemplate(tpl, { season }) || ('Season ' + String(season).padStart(2, '0'));
}

function qualityTag(name) {
  const q = quality.parseQuality(name, '', config.get().wash);
  return [q.detail.resolution.label, q.detail.hdr.label, q.detail.source.label, q.detail.codec.label]
    .filter(Boolean).join('.');
}

/**
 * 生成落位计划。
 * files: [{id,name,size,pickcode}]（转存后待整理目录递归列出的文件）
 * 返回 { actions:[{fileId,fromName,toName,season,episode,relDir}], skipped:[...], confidence:'high'|'low', reason }
 * relDir 相对媒体库：如 电影/华语电影/片名-2024-[tmdb=1] 或 电视剧/国产剧/剧名-2024-[tmdb=2]/Season 01
 */
function planOrganize(title, files) {
  const [top, sub] = categoryFor(title);
  const dir = titleDirName(title);
  const videos = files.filter(f => isVideo(f.name));
  const syncSubs = !config.get().strm || config.get().strm.syncSubtitles !== false;
  const subs = syncSubs ? files.filter(f => isSubtitle(f.name)) : [];
  const unsyncedSubs = syncSubs ? [] : files.filter(f => isSubtitle(f.name))
    .map(f => ({ fileId: f.id, name: f.name, reason: '字幕同步已关闭，留在待整理' }));
  const skipped = [...unsyncedSubs, ...files.filter(f => !isVideo(f.name) && !isSubtitle(f.name))
    .map(f => ({ fileId: f.id, name: f.name, reason: '非视频/字幕文件，留在待整理' }))];
  const actions = [];
  if (!videos.length) {
    return { actions, skipped, confidence: 'low', reason: '转存内容里没有视频文件', category: [top, sub], categoryReason: categoryReason(title) };
  }
  if (title.mediaType === 'movie') {
    // 电影只保留最大的一支正片，其余视频（如花絮/样品）留待确认
    const sorted = [...videos].sort((a, b) => (b.size || 0) - (a.size || 0));
    const main = sorted[0];
    const q = qualityTag(main.name);
    const tpl = (config.get().organize && config.get().organize.namingTemplate) || '{title}.{year}.{quality}';
    const toName = applyTemplate(tpl, { title: title.title, year: title.year || '', quality: q, tmdb: title.tmdbId }) + '.' + extOf(main.name);
    actions.push({ fileId: main.id, fromName: main.name, toName, season: 0, episode: 0, relDir: [top, sub, dir].join('/'), pickcode: main.pickcode || '' });
    for (const extra of sorted.slice(1)) skipped.push({ fileId: extra.id, name: extra.name, reason: '电影的额外视频文件，留待确认' });
    for (const s of subs) {
      actions.push({ fileId: s.id, fromName: s.name, toName: toName.replace(/\.[^.]+$/, '') + '.' + extOf(s.name), season: 0, episode: 0, relDir: [top, sub, dir].join('/'), pickcode: s.pickcode || '', subtitle: true });
    }
    return { actions, skipped, confidence: 'high', reason: '', category: [top, sub], categoryReason: categoryReason(title) };
  }
  // 剧集：每支视频必须能解析季集（文件名 + 所在季文件夹），多季包按季拆分落位 Season 目录
  let low = false;
  // 同季集多版本：保留体积最大的一支，其余留待确认（不按列出顺序误留小文件）
  const byEp = new Map();
  for (const v of videos) {
    const ep = parseEpisode(v.name, v.relPath);
    if (!ep) { low = true; skipped.push({ fileId: v.id, name: v.name, reason: '无法解析季集' }); continue; }
    const key = ep.season + ':' + ep.episode;
    const old = byEp.get(key);
    if (!old) byEp.set(key, { v, ep });
    else if ((v.size || 0) > (old.v.size || 0)) {
      skipped.push({ fileId: old.v.id, name: old.v.name, reason: '同季集重复版本，留待确认' });
      byEp.set(key, { v, ep });
    } else skipped.push({ fileId: v.id, name: v.name, reason: '同季集重复版本，留待确认' });
  }
  for (const { v, ep } of [...byEp.values()].sort((a, b) => a.ep.season - b.ep.season || a.ep.episode - b.ep.episode)) {
    const etpl = (config.get().organize && config.get().organize.episodeNamingTemplate) || '{title}.S{season:02}E{episode:02}';
    const toName = applyTemplate(etpl, { title: title.title, year: title.year || '', quality: qualityTag(v.name), season: ep.season, episode: ep.episode, tmdb: title.tmdbId }) + '.' + extOf(v.name);
    actions.push({
      fileId: v.id, fromName: v.name, toName, season: ep.season, episode: ep.episode,
      relDir: [top, sub, dir, seasonDirName(ep.season)].join('/'), pickcode: v.pickcode || ''
    });
  }
  for (const s of subs) {
    const ep = parseEpisode(s.name, s.relPath);
    const target = ep && actions.find(a => a.season === ep.season && a.episode === ep.episode);
    if (target) {
      actions.push({ fileId: s.id, fromName: s.name,
        toName: target.toName.replace(/\.[^.]+$/, '') + '.' + extOf(s.name),
        season: ep.season, episode: ep.episode, relDir: target.relDir, pickcode: s.pickcode || '', subtitle: true });
    } else {
      skipped.push({ fileId: s.id, name: s.name, reason: '字幕无法匹配到对应集，留在待整理' });
    }
  }
  if (!actions.length) return { actions, skipped, confidence: 'low', reason: '剧集文件无法解析季集', category: [top, sub], categoryReason: categoryReason(title) };
  return { actions, skipped, confidence: low ? 'low' : 'high', reason: low ? '部分文件无法解析季集' : '', category: [top, sub], categoryReason: categoryReason(title) };
}

module.exports = { categoryFor, categoryFromYaml, categoryMatch, categoryReason, categoryPaths, FALLBACK_CATEGORIES, titleDirName, parseEpisode, parseCoverage, coverageLabel, seasonLabel, seasonFromPath, planOrganize, isVideo, isSubtitle, sanitize, extOf, applyTemplate, seasonDirName, qualityTag };
