'use strict';
const config = require('./config');
const logger = require('./logger');
const { proxyFetch } = require('./proxy-fetch');

const GENRE_NAMES = {28:'动作',12:'冒险',16:'动画',35:'喜剧',80:'犯罪',99:'纪录片',18:'剧情',10751:'家庭',14:'奇幻',36:'历史',27:'恐怖',10402:'音乐',9648:'悬疑',10749:'爱情',878:'科幻',10770:'电视电影',53:'惊悚',10752:'战争',37:'西部',10759:'动作冒险',10762:'儿童',10763:'新闻',10764:'真人秀',10765:'科幻奇幻',10766:'肥皂剧',10767:'脱口秀',10768:'战争政治'};
const imgBase = () => (config.get().tmdbImageBase || 'https://image.tmdb.org/t/p').replace(/\/$/, '');

/* 短缓存 + in-flight 合并：首页三榜/详情并发重复请求只打一次 TMDB */
const TMDB_CACHE_TTL_MS = 60000;
const tmdbCache = new Map();
const tmdbInflight = new Map();
function retryAfterMs(resp) {
  try {
    const v = resp.headers && resp.headers.get && resp.headers.get('retry-after');
    if (!v) return 0;
    const sec = Number(v);
    if (Number.isFinite(sec)) return Math.min(30000, Math.max(0, sec * 1000));
    const at = Date.parse(v);
    return Number.isFinite(at) ? Math.min(30000, Math.max(0, at - Date.now())) : 0;
  } catch { return 0; }
}
async function tmdbGet(pathname, params = {}) {
  const cfg0 = config.get();
  const cacheKey = [cfg0.tmdbApiBase, cfg0.tmdbLanguage, cfg0.tmdbRegion, pathname,
    JSON.stringify(params || {})].join('|');
  const hit = tmdbCache.get(cacheKey);
  if (hit && Date.now() - hit.at < TMDB_CACHE_TTL_MS) return JSON.parse(JSON.stringify(hit.value));
  if (tmdbInflight.has(cacheKey)) return JSON.parse(JSON.stringify(await tmdbInflight.get(cacheKey)));
  const job = tmdbGetOnce(pathname, params);
  tmdbInflight.set(cacheKey, job);
  try {
    const value = await job;
    if (tmdbCache.size > 300) tmdbCache.clear();
    tmdbCache.set(cacheKey, { at: Date.now(), value });
    return JSON.parse(JSON.stringify(value));
  } finally { tmdbInflight.delete(cacheKey); }
}
function _clearTmdbCache() { tmdbCache.clear(); tmdbInflight.clear(); }

async function tmdbGetOnce(pathname, params = {}) {
  const cfg = config.get();
  if (!cfg.tmdbApiKey && !cfg.tmdbReadToken) throw Object.assign(new Error('未配置 TMDB Key'), { code: 'NO_TMDB_KEY' });
  const u = new URL((cfg.tmdbApiBase || 'https://api.tmdb.org/3').replace(/\/$/, '') + pathname);
  u.searchParams.set('language', cfg.tmdbLanguage || 'zh-CN');
  if (cfg.tmdbRegion) u.searchParams.set('region', cfg.tmdbRegion);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, String(v));
  const headers = { Accept: 'application/json' };
  if (cfg.tmdbReadToken) headers.Authorization = 'Bearer ' + cfg.tmdbReadToken;
  else if (cfg.tmdbAuthMode === 'v4') headers.Authorization = 'Bearer ' + cfg.tmdbApiKey;
  else u.searchParams.set('api_key', cfg.tmdbApiKey);
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Math.max(3, cfg.tmdbTimeoutSec || 15) * 1000);
    try {
      const r = await proxyFetch(u, { headers, signal: ctl.signal });
      if (!r.ok) {
        if ((r.status === 429 || r.status >= 500) && attempt < 2) {
          const wait = Math.max(retryAfterMs(r), r.status === 429 ? 2000 * (attempt + 1) : 800);
          try { if (r.body) await r.body.cancel(); } catch { /* 忽略 */ }
          logger.warn('tmdb', 'TMDB HTTP ' + r.status + '，' + wait + 'ms 后重试：' + pathname);
          await new Promise(res => setTimeout(res, wait));
          continue;
        }
        logger.warn('tmdb', 'TMDB 请求失败 HTTP ' + r.status + '：' + pathname);
        throw Object.assign(new Error('TMDB 请求失败 HTTP ' + r.status), { code: 'TMDB_HTTP', status: r.status });
      }
      return await r.json();
    } catch (e) {
      if (e.code === 'TMDB_HTTP') throw e;
      if (attempt < 2) { await new Promise(res => setTimeout(res, 800)); continue; }
      throw Object.assign(new Error(e.name === 'AbortError' ? 'TMDB 请求超时' : 'TMDB 网络请求失败：' + e.message), { code: 'TMDB_NETWORK' });
    } finally { clearTimeout(timer); }
  }
}

function normalize(item, forceType) {
  const mediaType = forceType || item.media_type;
  if (mediaType !== 'movie' && mediaType !== 'tv') return null;
  const date = item.release_date || item.first_air_date || '';
  return {
    id: mediaType + ':' + item.id,
    tmdbId: item.id,
    mediaType,
    title: item.title || item.name || '',
    originalTitle: item.original_title || item.original_name || '',
    year: date ? Number(date.slice(0, 4)) || null : null,
    poster: item.poster_path ? imgBase() + '/w500' + item.poster_path : null,
    backdrop: item.backdrop_path ? imgBase() + '/w1280' + item.backdrop_path : null,
    overview: item.overview || '',
    rating: Math.round((item.vote_average || 0) * 10) / 10,
    genres: (item.genres && item.genres.length ? item.genres : (item.genre_ids || []).map(id => ({ id, name: GENRE_NAMES[id] || '' })))
      .filter(g => g.name).map(g => ({ id: g.id, name: g.name })),
    extra: {
      genreIds: item.genre_ids || (item.genres || []).map(g => g.id),
      originalLanguage: item.original_language || '',
      popularity: item.popularity || 0,
      releaseDate: date || '',
      adult: !!item.adult, voteCount: item.vote_count || 0,
      // 国家：榜单/搜索带 origin_country 代码，详情带 production_countries
      countryCodes: [...new Set([
        ...(item.origin_country || []),
        ...(item.production_countries || []).map(c => c.iso_3166_1 || c)
      ].map(c => String(c || '').toUpperCase()).filter(c => /^[A-Z]{2}$/.test(c)))],
      countries: (item.production_countries || []).map(c => c.name).filter(Boolean)
    }
  };
}

const adultOk = x => !config.get().adultFilter || !(x.extra && x.extra.adult);
async function trending() {
  const j = await tmdbGet('/trending/all/week');
  return (j.results || []).map(x => normalize(x)).filter(Boolean).filter(x => x.poster).filter(adultOk);
}

async function trendingByType(mediaType) {
  const j = await tmdbGet('/trending/' + mediaType + '/week');
  return (j.results || []).map(x => normalize(x, mediaType)).filter(Boolean).filter(x => x.poster).filter(adultOk);
}

async function search(q) {
  const j = await tmdbGet('/search/multi', { query: q, include_adult: config.get().adultFilter ? 'false' : 'true', page: 1 });
  return (j.results || []).map(x => normalize(x)).filter(Boolean).filter(adultOk)
    .sort((a, b) => (b.extra.popularity || 0) - (a.extra.popularity || 0));
}

async function detail(mediaType, tmdbId) {
  const j = await tmdbGet('/' + mediaType + '/' + tmdbId, { append_to_response: 'credits,external_ids' });
  const t = normalize(j, mediaType);
  if (!t) return null;
  t.extra.runtime = j.runtime || (j.episode_run_time && j.episode_run_time[0]) || null;
  t.extra.status = j.status || '';
  t.extra.numberOfSeasons = j.number_of_seasons || null;
  t.extra.numberOfEpisodes = j.number_of_episodes || null;
  t.seasons = (j.seasons || []).filter(s => s.season_number > 0).map(s => ({
    season: s.season_number, episodes: s.episode_count, name: s.name, airDate: s.air_date || '',
    poster: s.poster_path ? imgBase() + '/w500' + s.poster_path : null, overview: s.overview || ''
  }));
  // NFO 元数据：imdb id / 演职（本地库 extra 里保存，生成 NFO 时优先用）
  t.extra.imdbId = (j.external_ids && j.external_ids.imdb_id) || j.imdb_id || '';
  t.extra.tagline = j.tagline || '';
  t.extra.releaseDate = j.release_date || j.first_air_date || '';
  const credits = j.credits || {};
  t.extra.cast = (credits.cast || []).slice(0, 20).map(c => ({ name: c.name, role: c.character || '' }));
  t.extra.directors = (credits.crew || []).filter(c => c.job === 'Director').map(c => c.name);
  t.extra.creators = (j.created_by || []).map(c => c.name);
  t.extra.countries = (j.production_countries || []).map(c => c.name).filter(Boolean);
  if (!t.extra.countries.length) t.extra.countries = t.extra.countryCodes || [];
  t.extra.studios = (j.production_companies || []).map(c => c.name).filter(Boolean).slice(0, 5);
  return t;
}

/** 剧集某一季详情：season 海报 + 每集标题/简介/播出日期（NFO 用） */
async function seasonDetail(tmdbId, season) {
  const j = await tmdbGet('/tv/' + tmdbId + '/season/' + season);
  return {
    season: j.season_number, name: j.name || '', overview: j.overview || '',
    poster: j.poster_path ? imgBase() + '/w500' + j.poster_path : null,
    episodes: (j.episodes || []).map(e => ({
      episode: e.episode_number, name: e.name || '', overview: e.overview || '',
      airDate: e.air_date || '', rating: Math.round((e.vote_average || 0) * 10) / 10, runtime: e.runtime || null
    }))
  };
}

/** 资源采集来源：热门/热映/热播/即将上映等最新榜单 */
const COLLECT_SOURCES = [
  { key: 'trending-movie', label: '热门电影', path: '/trending/movie/week', mediaType: 'movie' },
  { key: 'trending-tv', label: '热门剧集', path: '/trending/tv/week', mediaType: 'tv' },
  { key: 'movie-popular', label: '电影热门榜', path: '/movie/popular', mediaType: 'movie' },
  { key: 'movie-now', label: '正在热映', path: '/movie/now_playing', mediaType: 'movie' },
  { key: 'movie-upcoming', label: '即将上映', path: '/movie/upcoming', mediaType: 'movie' },
  { key: 'tv-popular', label: '剧集热门榜', path: '/tv/popular', mediaType: 'tv' },
  { key: 'tv-onair', label: '正在热播', path: '/tv/on_the_air', mediaType: 'tv' },
  { key: 'tv-today', label: '今日播出', path: '/tv/airing_today', mediaType: 'tv' }
];
/** 采集某一榜单的一页，返回规范化条目（走统一代理与限流重试） */
async function collectPage(source, page) {
  const j = await tmdbGet(source.path, { page: page || 1 });
  return (j.results || []).map(x => normalize(x, source.mediaType)).filter(Boolean).filter(adultOk);
}

module.exports = { trending, trendingByType, search, detail, seasonDetail, normalize, imgBase, COLLECT_SOURCES, collectPage, _clearTmdbCache };
