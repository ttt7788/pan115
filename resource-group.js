'use strict';
/**
 * 资源识别与分组：剧集「一个链接一集」的单集资源合并成一组展示/转存。
 *
 * 分组口径（仅剧集）：
 * - 整包（全集/全N集/E01-E24/合集等）保持单条，标注整包，不与单集合并；
 * - 单集按「来源 + 季 + 画质规格 + 基础名」合并（同分享的单集自然同组）；
 * - 无法识别季集的剧集资源、以及电影资源，各自单条，绝不误合并。
 */
const quality = require('./quality');
const organize = require('./organize');

/** 画质规格签名：分辨率/HDR/片源/编码/音频档位（不含体积与集数） */
function specKey(q) {
  const d = q.detail;
  return [d.resolution.label, d.hdr.label, d.source.label, d.codec.label, d.audio.label].join('|');
}

/** 基础名：去掉季集标记与画质词，保留片名/版本区分 */
function baseName(name) {
  return String(name || '')
    .replace(/S\d{1,2}[\s._-]?E\d{1,3}/gi, ' ')
    .replace(/第\s*\d{1,3}\s*[集话回]/g, ' ')
    .replace(/\bEP?\d{1,3}\b/gi, ' ')
    .replace(/\b(4320|2160|1440|1080|720|576|480)p\b/gi, ' ')
    .replace(/\b(4K|8K|UHD|HDR10\+?|HDR|DV|WEB-?DL|WEBRip|BluRay|REMUX|HDTV|HEVC|H\.?26[45]|x26[45]|AV1|DDP|EAC3|AC3|AAC|DTS|Atmos)\b/gi, ' ')
    .replace(/[\s._\-·:：()（）\[\]]+/g, ' ')
    .trim().toLowerCase().slice(0, 60);
}

/**
 * 识别一条资源：季集 / 整包 / 画质。
 * resource: {name, quality, sizeText, source, shareCode, dead, ...}
 * 返回 { season, episode, pack, episodeCount, q, spec }
 */
function identify(resource, title, wash) {
  const q = quality.qualityOfResource(resource, wash);
  const name = String(resource.name || '');
  const isTv = !!(title && title.mediaType === 'tv');
  const coverage = isTv ? organize.parseCoverage(name) : { kind: 'unknown', seasons: [], season: null, episode: null, episodeCount: null, label: '' };
  // 全集/合集但标题已知总季数：覆盖季按 1..总季数推定，标注仍为整包全集
  let seasons = coverage.seasons || [];
  if (isTv && coverage.kind === 'complete' && !seasons.length && title.seasons && title.seasons.length) {
    seasons = title.seasons.map(x => Number(x.season)).filter(n => n > 0);
  }
  const pack = isTv && ['multi', 'season', 'complete'].includes(coverage.kind);
  return {
    season: coverage.season != null ? coverage.season : (seasons.length === 1 ? seasons[0] : null),
    seasons,
    episode: coverage.kind === 'episode' ? coverage.episode : null,
    episodeFrom: coverage.episodeFrom || null,
    episodeTo: coverage.episodeTo || null,
    pack,
    packKind: pack ? coverage.kind : null, // multi=多季包 season=单季包 complete=整包全集
    coverageKind: coverage.kind,
    coverageLabel: coverage.label || '',
    episodeCount: coverage.episodeCount || q.episodeCount,
    q,
    spec: specKey(q)
  };
}

function fmtSize(mb) {
  if (!mb) return '';
  if (mb >= 1024 * 1024) return (mb / 1024 / 1024).toFixed(2) + 'TB';
  if (mb >= 1024) return (mb / 1024).toFixed(2) + 'GB';
  return Math.round(mb) + 'MB';
}

function epLabel(e) { return 'E' + String(e).padStart(2, '0'); }

/**
 * 把资源列表分组。items 为已下发形状或原始资源均可（需含 id/name/sizeText/source/dead）。
 * 返回 groups: [{ key, kind:'pack'|'episodes'|'single', season, episodes:[], missing:[],
 *   episodeCount, totalSizeMB, sizeText, displayScore, grade, qualityTags, qualitySummary,
 *   source, dead, items:[{...item, season, episode}] }]
 * 排序：坏链靠后；整包优先；其后按综合分、集数完整度。
 */
function groupResources(list, title, wash) {
  const groups = new Map();
  for (const r of list || []) {
    const info = identify(r, title, wash);
    const item = { ...r, season: info.season, seasons: info.seasons, episode: info.episode, pack: info.pack, packKind: info.packKind, coverageKind: info.coverageKind, coverageLabel: info.coverageLabel };
    let key, kind;
    if (info.pack) {
      kind = 'pack';
      key = 'pack:' + (r.shareCode || r.id);
    } else if (info.episode != null) {
      kind = 'episodes';
      key = 'eps:' + (r.source || '') + '|S' + info.season + '|' + info.spec + '|' + baseName(r.name);
    } else {
      kind = 'single';
      key = 'single:' + (r.shareCode || r.id);
    }
    if (!groups.has(key)) {
      groups.set(key, {
        key, kind, season: info.season, seasons: info.seasons, packKind: info.packKind,
        coverageKind: info.coverageKind, coverageLabel: info.coverageLabel, items: [],
        displayScore: info.q.displayScore, grade: info.q.grade,
        qualityTags: info.q.tags.filter(t => !/^全\d*集$/.test(t)),
        qualitySummary: info.q.summary, score: info.q.compareScore,
        source: r.source || '', cam: info.q.cam
      });
    }
    const g = groups.get(key);
    g.items.push(item);
    if (info.q.compareScore > g.score) {
      g.score = info.q.compareScore;
      g.displayScore = info.q.displayScore;
      g.grade = info.q.grade;
      g.qualitySummary = info.q.summary;
    }
  }
  const out = [...groups.values()].map(g => {
    g.items.sort((a, b) => (a.episode || 0) - (b.episode || 0) || (b.score || 0) - (a.score || 0));
    // 同集重复链接：保留最佳一条进集数统计，明细里仍全部可见
    const eps = [...new Set(g.items.map(i => i.episode).filter(e => e != null))].sort((a, b) => a - b);
    g.episodes = eps;
    g.episodeCount = g.kind === 'pack'
      ? (identify(g.items[0], title, wash).episodeCount || 0)
      : eps.length;
    g.missing = [];
    if (g.kind === 'episodes' && eps.length > 1) {
      for (let e = eps[0]; e <= eps[eps.length - 1]; e++) if (!eps.includes(e)) g.missing.push(e);
    }
    g.totalSizeMB = g.items.reduce((s, i) => s + quality.sizeToMB(i.sizeText), 0);
    g.sizeText = fmtSize(g.totalSizeMB);
    g.dead = g.items.every(i => i.dead);
    g.resourceIds = g.items.map(i => i.id); // 含坏链：手动一键转存时清除标记重试
    g.episodesText = eps.map(epLabel).join('、');
    g.missingText = g.missing.map(epLabel).join('、');
    g.label = g.kind === 'pack'
      ? (g.coverageLabel || ('整包' + (g.episodeCount > 1 ? ' · 全' + g.episodeCount + '集' : ' · 全集')))
      : g.kind === 'episodes'
        ? 'S' + String(g.season || 1).padStart(2, '0') + ' 共 ' + eps.length + ' 集'
        : '';
    g.kindLabel = g.kind === 'pack'
      ? (g.packKind === 'multi' ? '多季包' : g.packKind === 'season' ? '单季包' : '整包')
      : g.kind === 'episodes' ? '单集组' : '';
    return g;
  });
  const kindRank = { pack: 0, episodes: 1, single: 2 };
  out.sort((a, b) =>
    (a.dead ? 1 : 0) - (b.dead ? 1 : 0)
    || kindRank[a.kind] - kindRank[b.kind]
    || (b.seasons ? b.seasons.length : 0) - (a.seasons ? a.seasons.length : 0)
    || b.displayScore - a.displayScore
    || b.episodes.length - a.episodes.length
    || b.score - a.score);
  return out;
}

/**
 * 订阅自动选最佳（剧集）：按覆盖季选——多季包/单季包优先覆盖缺季最多的，
 * 已有季全覆盖且画质不严格更优的包跳过（不重复转存）；其次单集组（缺集多者优先）。
 * existing: { seasons:Set|[], episodes:Set('季:集'), seasonScores:{季:分}, usedScore, washEnabled }
 * candidates 为可用（非坏链、已检测有效优先）资源列表。
 */
function pickBestGroup(candidates, title, wash, existing) {
  if (!title || title.mediaType !== 'tv' || !candidates.length) return null;
  const groups = groupResources(candidates, title, wash).filter(g => !g.dead && g.resourceIds.length);
  if (!groups.length) return null;
  const exSeasons = new Set(existing && existing.seasons ? [...existing.seasons].map(Number) : []);
  const exEps = new Set(existing && existing.episodes ? [...existing.episodes] : []);
  const seasonScore = s => {
    const by = (existing && existing.seasonScores) || {};
    return by[s] != null ? by[s] : (existing && existing.usedScore != null ? existing.usedScore : null);
  };
  const washOn = !existing || existing.washEnabled !== false;
  const packs = groups.filter(g => g.kind === 'pack').map(g => {
    const seasons = g.seasons || [];
    const newSeasons = seasons.filter(s => !exSeasons.has(s));
    // 全集季未知：按缺季数估值（无已入库按覆盖全部季估）
    const unknownValue = !seasons.length ? Math.max(1, (title.seasons ? title.seasons.length : 1) - exSeasons.size) : 0;
    const washSeasons = seasons.filter(s => exSeasons.has(s) && washOn
      && seasonScore(s) != null && g.score > seasonScore(s));
    return { g, newCount: seasons.length ? newSeasons.length : unknownValue, washSeasons };
  }).filter(x => !exSeasons.size || x.newCount > 0 || x.washSeasons.length);
  if (packs.length) {
    packs.sort((a, b) => b.newCount - a.newCount
      || (b.g.seasons.length - a.g.seasons.length)
      || b.g.displayScore - a.g.displayScore || b.g.score - a.g.score);
    const best = packs[0].g;
    return { group: best, resourceIds: best.resourceIds.slice(0, 1) };
  }
  const epGroups = groups.filter(g => g.kind === 'episodes');
  if (epGroups.length) {
    for (const g of epGroups) {
      g.newEpisodes = g.episodes.filter(e => !exEps.has((g.season || 1) + ':' + e));
    }
    const usable = exEps.size ? epGroups.filter(g => g.newEpisodes.length
      || (washOn && seasonScore(g.season || 1) != null && g.score > seasonScore(g.season || 1))) : epGroups;
    if (!usable.length) return null;
    usable.sort((a, b) =>
      (b.newEpisodes ? b.newEpisodes.length : b.episodes.length) - (a.newEpisodes ? a.newEpisodes.length : a.episodes.length)
      || Math.floor(b.displayScore / 10) - Math.floor(a.displayScore / 10)
      || b.episodes.length - a.episodes.length
      || b.displayScore - a.displayScore);
    const best = usable[0];
    const byEp = new Map();
    for (const i of best.items) {
      if (i.dead || i.episode == null) continue;
      const old = byEp.get(i.episode);
      if (!old || (i.score || 0) > (old.score || 0)) byEp.set(i.episode, i);
    }
    return { group: best, resourceIds: [...byEp.values()].sort((a, b) => a.episode - b.episode).map(i => i.id) };
  }
  return null;
}

module.exports = { identify, groupResources, pickBestGroup, baseName, specKey, fmtSize, epLabel };
