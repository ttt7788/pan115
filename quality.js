'use strict';
/**
 * 多维画质解析与评分（洗版判定核心）。
 *
 * 从资源标题/文件名解析七个维度：分辨率、HDR、片源、编码、音频、帧率、字幕，
 * 另含体积（整包按单集平均）、版本标记（PROPER/REPACK/导演剪辑）、枪版识别。
 * 判定顺序：按设置里维度的优先级顺序逐维比较（硬档位），再比体积档与版本标记；
 * 编码效率参与体积判定（同体积下 HEVC/AV1 实际码率更高，不吃亏）。
 * compareScore 把各维档位按顺序编码成一个数，严格大于才算严格更优；
 * displayScore 是 0–100 的综合分，只用于展示。
 */
const DIMENSIONS = [
  { key: 'resolution', label: '分辨率', hint: '2160p/4K ＞ 1440p ＞ 1080p ＞ 720p ＞ 480p' },
  { key: 'hdr', label: 'HDR', hint: '杜比视界 ＞ HDR10+ ＞ HDR10 ＞ SDR' },
  { key: 'source', label: '片源', hint: 'Remux/原盘 ＞ BluRay ＞ WEB-DL ＞ WEBRip ＞ HDTV' },
  { key: 'codec', label: '编码', hint: 'AV1 / HEVC(H.265) ＞ H.264，效率参与体积判定' },
  { key: 'audio', label: '音频', hint: 'Atmos/TrueHD/DTS-HD MA ＞ DTS/EAC3 ＞ AAC' },
  { key: 'fps', label: '帧率', hint: '60fps 等高帧率标注加分' },
  { key: 'subtitle', label: '字幕加分', hint: '中字/双语/内嵌字幕加分' }
];
const DIMENSION_KEYS = DIMENSIONS.map(d => d.key);

/** 规范化洗版维度配置：补齐缺失维度、去重、丢弃未知键，保留用户顺序与开关 */
function normalizeDimensions(list) {
  const seen = new Set();
  const out = [];
  if (Array.isArray(list)) {
    for (const item of list) {
      const key = item && typeof item === 'object' ? item.key : item;
      if (!DIMENSION_KEYS.includes(key) || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, enabled: !(item && typeof item === 'object' && item.enabled === false) });
    }
  }
  for (const key of DIMENSION_KEYS) {
    if (!seen.has(key)) out.push({ key, enabled: true });
  }
  return out;
}

function washConfig(w) {
  w = w || {};
  return {
    enabled: w.enabled !== false,
    keepEarlierOnTie: w.keepEarlierOnTie !== false,
    sizeStrategy: ['larger', 'smaller', 'any'].includes(w.sizeStrategy) ? w.sizeStrategy : 'larger',
    excludeCam: w.excludeCam !== false,
    dimensions: normalizeDimensions(w.dimensions)
  };
}

/* ---------------- 解析 ---------------- */
// 去掉文件扩展名，避免 .ts 容器被误判枪版 TS、.iso 等干扰
function stripExt(s) {
  return s.replace(/\.(mkv|mp4|avi|ts|m2ts|mov|wmv|flv|rmvb|iso|mpg|mpeg|webm|srt|ass)$/i, '');
}

function parseResolution(t) {
  const px = /\b(7680|3840|2560|1920|1600|1440|1280|1024|854|720|640)\s*[x×*]\s*(\d{3,4})\b/.exec(t);
  if (px) {
    // 裁切版高度不标准（1920x800 等），按宽度归档
    const w = Number(px[1]), h = Number(px[2]);
    const rank = w >= 7680 ? 7 : w >= 3840 ? 6 : w >= 2560 ? 5 : w >= 1920 ? 4 : w >= 1280 ? 3 : w >= 854 ? 2 : 1;
    const label = { 7: '4320p', 6: '2160p', 5: '1440p', 4: '1080p', 3: '720p', 2: '576p', 1: '480p' }[rank];
    return { label: label + '（' + w + 'x' + h + '）', rank };
  }
  const p = /\b(4320|2160|1440|1080|720|576|480|360)\s*([pi])\b/.exec(t);
  if (p) {
    const h = Number(p[1]);
    const rank = { 4320: 7, 2160: 6, 1440: 5, 1080: 4, 720: 3, 576: 2, 480: 1, 360: 1 }[h];
    // 1080i 隔行略低于 1080p：同档内靠体积/版本区分，标签如实显示
    return { label: h + p[2], rank, interlaced: p[2] === 'i' };
  }
  if (/\b8k\b/.test(t)) return { label: '4320p', rank: 7 };
  if (/\b4k\b|\buhd\b|超高清/.test(t)) return { label: '2160p', rank: 6 };
  if (/\b2k\b/.test(t)) return { label: '1440p', rank: 5 };
  if (/超清/.test(t)) return { label: '1080p', rank: 4 };
  if (/(?<![超蓝])高清/.test(t)) return { label: '720p', rank: 3 };
  if (/标清/.test(t)) return { label: '480p', rank: 1 };
  return { label: '', rank: 0 };
}

function parseHdr(t) {
  if (/dolby[\s._-]*vision|dovi|杜比视界|\bdv\b/.test(t)) return { label: 'DV', rank: 4 };
  if (/hdr10\s*\+|hdr10plus/.test(t)) return { label: 'HDR10+', rank: 3 };
  if (/hdr10\b/.test(t)) return { label: 'HDR10', rank: 2 };
  if (/\bhdr\b|\bhlg\b/.test(t)) return { label: 'HDR', rank: 2 };
  return { label: '', rank: 1 }; // 未标注按 SDR
}

function parseSource(t) {
  if (/remux|原盘|bdmv|蓝光原盘|uhd[\s._-]*bluray[\s._-]*remux/.test(t)) return { label: 'REMUX', rank: 7 };
  if (/blu[\s._-]*ray|bluray|蓝光/.test(t)) return { label: 'BluRay', rank: 6 };
  if (/\bbdrip\b|\bbrrip\b/.test(t)) return { label: 'BDRip', rank: 5 };
  if (/web[\s._-]*dl|webdl/.test(t)) return { label: 'WEB-DL', rank: 4 };
  if (/web[\s._-]*rip|webrip/.test(t)) return { label: 'WEBRip', rank: 3 };
  if (/\bhdtv\b|\bpdtv\b/.test(t)) return { label: 'HDTV', rank: 2 };
  if (/dvd[\s._-]*rip|dvdrip|\bdvd\b/.test(t)) return { label: 'DVDRip', rank: 1 };
  return { label: '', rank: 0 };
}

function parseCodec(t) {
  if (/\bav1\b/.test(t)) return { label: 'AV1', rank: 4, factor: 2.1 };
  if (/\bhevc\b|h[\s._-]*265|x265/.test(t)) return { label: 'H.265', rank: 3, factor: 1.65 };
  if (/\bvp9\b/.test(t)) return { label: 'VP9', rank: 2, factor: 1.4 };
  if (/\bavc\b|h[\s._-]*264|x264/.test(t)) return { label: 'H.264', rank: 1, factor: 1 };
  if (/xvid|divx|mpeg[\s._-]*2|vc[\s._-]*1/.test(t)) return { label: '旧编码', rank: 0, factor: 0.8 };
  return { label: '', rank: 1, factor: 1.2 }; // 未标注居中，不奖不罚
}

function parseAudio(t) {
  let label = '', rank = 1;
  if (/atmos|全景声/.test(t)) { label = 'Atmos'; rank = 6; }
  else if (/true[\s._-]*hd/.test(t)) { label = 'TrueHD'; rank = 5; }
  else if (/dts[\s._-]*hd[\s._-]*(ma|master)|dts[\s._-]*x\b/.test(t)) { label = 'DTS-HD MA'; rank = 5; }
  else if (/dts[\s._-]*hd/.test(t)) { label = 'DTS-HD'; rank = 4; }
  else if (/\bdts\b/.test(t)) { label = 'DTS'; rank = 3; }
  else if (/eac3|e[\s._-]*ac[\s._-]*3|ddp|dd\+|dolby[\s._-]*digital[\s._-]*plus/.test(t)) { label = 'EAC3'; rank = 3; }
  else if (/\bac3\b|\bdd\b|dolby[\s._-]*digital/.test(t)) { label = 'AC3'; rank = 2; }
  else if (/\baac\b/.test(t)) { label = 'AAC'; rank = 1; }
  else if (/\bflac\b|\bmp3\b|\bopus\b/.test(t)) { label = '音频', rank = 1; }
  const ch = /\b(7\.1|5\.1|2\.0)\b/.exec(t);
  if (ch && rank >= 2) label = (label ? label + ' ' : '') + ch[1];
  if (ch && ch[1] === '7.1' && rank < 6) rank += 0; // 声道只进标签，不跨档
  return { label, rank };
}

function parseFps(t) {
  const m = /\b(120|60|48|30|25|24)\s*(?:fps|帧)/.exec(t) || /(\d{2,3})帧/.exec(t);
  if (!m) return { label: '', rank: 1 };
  const fps = Number(m[1]);
  if (fps >= 60) return { label: fps + 'fps', rank: 3 };
  if (fps >= 48) return { label: fps + 'fps', rank: 2 };
  return { label: fps + 'fps', rank: 1 };
}

function parseSubtitle(t) {
  if (/双语|简繁|中英|双字/.test(t)) return { label: '双语字幕', rank: 3 };
  if (/内嵌字幕|内封字幕|内嵌中字/.test(t)) return { label: '内嵌中字', rank: 3 };
  if (/中字|中文|简体|繁体|外挂字幕|字幕/.test(t)) return { label: '中字', rank: 2 };
  if (/eng[\s._-]*sub|english[\s._-]*sub/.test(t)) return { label: '英字', rank: 1 };
  return { label: '', rank: 0 };
}

function parseCam(t) {
  return /\bhd[\s._-]*cam\b|\bcam\b|\bhdcam\b|\bhdts\b|\btelesync\b|\btelecine\b|枪版|抢先版|影院版(?![\s\S]{0,4}正式)/.test(t)
    || /(?:^|[\s._\-\[\(])(ts|tc)(?=$|[\s._\-\]\)])/.test(t);
}

function parseEdition(t) {
  let bonus = 0; const tags = [];
  if (/\bproper\b/.test(t)) { bonus += 0.3; tags.push('PROPER'); }
  if (/\brepack\b/.test(t)) { bonus += 0.3; tags.push('REPACK'); }
  if (/director'?s?[\s._-]*cut|导演剪辑|加长版|未删减|终极版/.test(t)) { bonus += 0.2; tags.push('导演剪辑版'); }
  if (/imax/.test(t)) { bonus += 0.1; tags.push('IMAX'); }
  return { bonus: Math.min(bonus, 0.9), tags };
}

/** 集数：整包按单集平均体积。识别 全N集/共N集/E01-E24/第1-24集 */
function parseEpisodeCount(t) {
  let m = /(?:全|共|更新至)\s*(\d{1,4})\s*集/.exec(t) || /(\d{1,4})\s*集全/.exec(t);
  if (m) return Math.max(1, Number(m[1]));
  m = /(?:^|[^a-z])e(\d{1,3})\s*[-~]\s*e?(\d{1,3})\b/.exec(t) || /第\s*(\d{1,3})\s*[-~至]\s*(\d{1,3})\s*集/.exec(t);
  if (m) return Math.max(1, Number(m[2]) - Number(m[1]) + 1);
  if (/全集|全剧|完结|合集/.test(t)) return 0; // 整包但集数未知
  return 1;
}

function sizeToMB(text) {
  const m = /(\d+(?:\.\d+)?)\s*(TB|GB|MB|G|M)\b/i.exec(String(text || ''));
  if (!m) return 0;
  const n = Number(m[1]); const u = m[2].toUpperCase();
  return u.startsWith('T') ? n * 1024 * 1024 : u.startsWith('G') ? n * 1024 : n;
}

/** 体积档 0–9：单集平均体积取 log2 分档，差一档约差一倍，避免微小体积差触发洗版 */
function sizeBucket(avgMB, codecFactor, strategy) {
  if (!avgMB || strategy === 'any') return 0;
  const eff = strategy === 'larger' ? avgMB * (codecFactor || 1) : avgMB;
  const bucket = Math.max(0, Math.min(9, Math.round(Math.log2(eff) - 7)));
  return strategy === 'smaller' ? 9 - bucket : bucket;
}

const DIM_MAX_RANK = { resolution: 7, hdr: 4, source: 7, codec: 4, audio: 6, fps: 3, subtitle: 3 };
// 综合分（展示用）各维权重
const DISPLAY_WEIGHT = { resolution: 34, hdr: 14, source: 18, codec: 8, audio: 10, fps: 4, subtitle: 6 };

/**
 * 解析一段资源文本（标题/文件名 + 可选体积文本）。
 * 返回 { tags, quality, detail, cam, compareScore, displayScore, grade, summary, sizeMB, avgSizeMB, episodeCount }
 */
function parseQuality(text, sizeText, washOverride) {
  const raw = String(text || '');
  const t = stripExt(raw.toLowerCase());
  const detail = {
    resolution: parseResolution(t),
    hdr: parseHdr(t),
    source: parseSource(t),
    codec: parseCodec(t),
    audio: parseAudio(t),
    fps: parseFps(t),
    subtitle: parseSubtitle(t)
  };
  const cam = parseCam(t);
  const edition = parseEdition(t);
  const episodeCount = parseEpisodeCount(t);
  const sizeMB = sizeToMB(sizeText) || sizeToMB(raw);
  const avgSizeMB = sizeMB && episodeCount > 1 ? sizeMB / episodeCount : sizeMB;

  const wash = washConfig(washOverride);
  const dims = normalizeDimensions(wash.dimensions).filter(d => d.enabled);
  // 逐维档位按优先级顺序编码：靠前维度一位数字权重高于后面全部维度之和（硬档位优先）
  let compareScore = 0;
  dims.forEach((d, i) => {
    compareScore += detail[d.key].rank * Math.pow(10, dims.length - i + 1); // 末位维度权重 100 > 体积档+版本加分上限
  });
  const bucket = sizeBucket(avgSizeMB, detail.codec.factor, wash.sizeStrategy);
  compareScore += bucket + edition.bonus;
  if (episodeCount === 0) compareScore += 0.1; // 整包（集数未知）略优先
  if (cam) compareScore = wash.excludeCam ? -1000000000 + compareScore / 1000 : compareScore - Math.pow(10, dims.length + 1);

  // 展示综合分 0–100
  let display = 0, weightSum = 0;
  for (const d of dims) {
    display += (detail[d.key].rank / DIM_MAX_RANK[d.key]) * DISPLAY_WEIGHT[d.key];
    weightSum += DISPLAY_WEIGHT[d.key];
  }
  if (wash.sizeStrategy !== 'any' && avgSizeMB) {
    display += (sizeBucket(avgSizeMB, detail.codec.factor, wash.sizeStrategy) / 9) * 6;
    weightSum += 6;
  }
  let displayScore = weightSum ? Math.round(display / weightSum * 100) : 0;
  if (cam) displayScore = Math.min(displayScore, 15);
  const grade = cam ? '枪版' : displayScore >= 75 ? 'S' : displayScore >= 60 ? 'A' : displayScore >= 45 ? 'B' : displayScore >= 30 ? 'C' : 'D';

  const tags = [];
  for (const key of DIMENSION_KEYS) {
    if (detail[key].label) tags.push(detail[key].label);
  }
  if (cam) tags.push('枪版');
  for (const tag of edition.tags) tags.push(tag);
  if (episodeCount === 0 || episodeCount > 1) tags.push(episodeCount > 1 ? '全' + episodeCount + '集' : '全集');

  const summary = dims.map(d => {
    const dim = DIMENSIONS.find(x => x.key === d.key);
    return dim.label + ' ' + (detail[d.key].label || '未标注');
  }).join(' · ') + (avgSizeMB ? ' · 单集约 ' + (avgSizeMB >= 1024 ? (avgSizeMB / 1024).toFixed(1) + 'GB' : Math.round(avgSizeMB) + 'MB') : '');

  return {
    tags, quality: tags.join(' · '), detail, cam, edition: edition.tags,
    compareScore, score: compareScore, displayScore, grade, summary,
    sizeMB, avgSizeMB, episodeCount, sizeBucket: bucket
  };
}

/** 资源对象（{name, quality, sizeText}）→ 画质解析。quality 字段里的旧标签一并参与解析 */
function qualityOfResource(resource, washOverride) {
  const text = ((resource && resource.name) || '') + ' ' + ((resource && resource.quality) || '');
  return parseQuality(text, resource && resource.sizeText, washOverride);
}

module.exports = {
  DIMENSIONS, DIMENSION_KEYS, normalizeDimensions, washConfig,
  parseQuality, qualityOfResource, sizeToMB, sizeBucket, parseEpisodeCount
};
