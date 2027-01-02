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

/** 季集解析：S01E02 / S1E2 / 第3集 / EP03 / E03 */
function parseEpisode(name) {
  const s = String(name || '');
  let m = /S(\d{1,2})[\s._-]?E(\d{1,3})/i.exec(s);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = /第\s*(\d{1,2})\s*季.*?第\s*(\d{1,3})\s*[集话回]/i.exec(s);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = /第\s*(\d{1,3})\s*[集话回]/i.exec(s);
  if (m) return { season: 1, episode: Number(m[1]) };
  m = /\bEP?(\d{1,3})\b/i.exec(s.replace(/\.(mkv|mp4|avi|ts|mov)$/i, ''));
  if (m && Number(m[1]) > 0 && Number(m[1]) < 500) return { season: 1, episode: Number(m[1]) };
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
  // 剧集：每支视频必须能解析季集，否则低置信
  let low = false;
  const seenEp = new Set();
  for (const v of videos) {
    const ep = parseEpisode(v.name);
    if (!ep) { low = true; skipped.push({ fileId: v.id, name: v.name, reason: '无法解析季集' }); continue; }
    const key = ep.season + ':' + ep.episode;
    if (seenEp.has(key)) { skipped.push({ fileId: v.id, name: v.name, reason: '同季集重复版本，留待确认' }); continue; }
    seenEp.add(key);
    const etpl = (config.get().organize && config.get().organize.episodeNamingTemplate) || '{title}.S{season:02}E{episode:02}';
    const toName = applyTemplate(etpl, { title: title.title, year: title.year || '', quality: qualityTag(v.name), season: ep.season, episode: ep.episode, tmdb: title.tmdbId }) + '.' + extOf(v.name);
    actions.push({
      fileId: v.id, fromName: v.name, toName, season: ep.season, episode: ep.episode,
      relDir: [top, sub, dir, seasonDirName(ep.season)].join('/'), pickcode: v.pickcode || ''
    });
  }
  for (const s of subs) {
    const ep = parseEpisode(s.name);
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

module.exports = { categoryFor, categoryFromYaml, categoryMatch, categoryReason, categoryPaths, FALLBACK_CATEGORIES, titleDirName, parseEpisode, planOrganize, isVideo, isSubtitle, sanitize, extOf, applyTemplate, seasonDirName, qualityTag };
