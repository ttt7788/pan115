'use strict';
/**
 * STRM 目录元数据补齐：生成 STRM 后自动在 STRM 所在目录补
 * poster.jpg / fanart.jpg / season 海报 / movie.nfo / tvshow.nfo / 每集 .nfo，
 * 并触发字幕自动下载（subtitle.js）。Emby/Jellyfin/Kodi 兼容。
 * 已存在不覆盖（设置可强制刷新）；失败不回滚主流程，状态可重试。
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const db = require('./db');
const tmdb = require('./tmdb');
const logger = require('./logger');
const { proxyFetch } = require('./proxy-fetch');
const subtitle = require('./subtitle');
const strm = require('./strm');

const escXml = x => String(x == null ? '' : x)
  .replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const tag = (name, value) => value == null || value === '' ? '' : '  <' + name + '>' + escXml(value) + '</' + name + '>\n';

function actorsXml(cast) {
  return (cast || []).map((c, i) =>
    '  <actor>\n    <name>' + escXml(c.name) + '</name>\n'
    + (c.role ? '    <role>' + escXml(c.role) + '</role>\n' : '')
    + '    <order>' + i + '</order>\n  </actor>\n').join('');
}
function commonXml(title) {
  const ex = title.extra || {};
  let s = '';
  s += tag('title', title.title);
  s += tag('originaltitle', title.originalTitle);
  s += tag('sorttitle', title.title);
  s += tag('year', title.year);
  s += tag('plot', title.overview);
  s += tag('outline', title.overview);
  s += tag('tagline', ex.tagline);
  s += tag('runtime', ex.runtime);
  s += tag('premiered', ex.releaseDate);
  s += tag('releasedate', ex.releaseDate);
  if (title.rating) {
    s += '  <ratings>\n    <rating name="themoviedb" max="10" default="true">\n'
      + '      <value>' + title.rating + '</value>\n'
      + '      <votes>' + (ex.voteCount || 0) + '</votes>\n    </rating>\n  </ratings>\n';
    s += tag('rating', title.rating);
    s += tag('votes', ex.voteCount || 0);
  }
  for (const g of title.genres || []) s += tag('genre', g.name);
  for (const c of ex.countries || []) s += tag('country', c);
  for (const st of ex.studios || []) s += tag('studio', st);
  for (const d of ex.directors || []) s += tag('director', d);
  s += actorsXml(ex.cast);
  s += '  <uniqueid type="tmdb" default="true">' + title.tmdbId + '</uniqueid>\n';
  if (ex.imdbId) {
    s += '  <uniqueid type="imdb">' + escXml(ex.imdbId) + '</uniqueid>\n';
    s += tag('imdbid', ex.imdbId);
    s += tag('id', ex.imdbId);
  }
  s += tag('tmdbid', title.tmdbId);
  if (title.poster) s += '  <thumb aspect="poster">' + escXml(title.poster) + '</thumb>\n';
  if (title.backdrop) s += '  <thumb aspect="fanart">' + escXml(title.backdrop) + '</thumb>\n';
  return s;
}
function buildMovieNfo(title) {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<movie>\n' + commonXml(title) + '</movie>\n';
}
function buildTvShowNfo(title) {
  const ex = title.extra || {};
  let s = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<tvshow>\n' + commonXml(title);
  s += tag('status', ex.status);
  for (const c of ex.creators || []) s += tag('creator', c);
  return s + '</tvshow>\n';
}
function buildEpisodeNfo(title, ep) {
  // ep: {season, episode, name, overview, airDate, rating, runtime}
  let s = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<episodedetails>\n';
  s += tag('title', ep.name || ('第 ' + ep.episode + ' 集'));
  s += tag('showtitle', title.title);
  s += tag('season', ep.season);
  s += tag('episode', ep.episode);
  s += tag('plot', ep.overview);
  s += tag('aired', ep.airDate);
  s += tag('runtime', ep.runtime);
  if (ep.rating) s += tag('rating', ep.rating);
  s += '  <uniqueid type="tmdb" default="true">' + title.tmdbId + '</uniqueid>\n';
  s += tag('tmdbid', title.tmdbId);
  return s + '</episodedetails>\n';
}

/* ---------------- 图片下载 ---------------- */
function isImageBuffer(buf) {
  if (buf.length < 12) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8) return true; // JPEG
  if (buf.slice(0, 8).toString('hex') === '89504e470d0a1a0a') return true; // PNG
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return true;
  return false;
}
async function downloadImage(url, absPath, force) {
  if (!url) return 'missing';
  if (fs.existsSync(absPath) && !force) return 'exists';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await proxyFetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 12 * 1024 * 1024) throw new Error('图片过大');
    if (!isImageBuffer(buf)) throw new Error('下载内容不是图片');
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const tmp = absPath + '.tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, absPath);
    return 'done';
  } finally { clearTimeout(timer); }
}

/** STRM relPath → 影片根目录（分类/二级分类/片名目录）与 Season 目录 */
function dirsOf(relPath) {
  const parts = relPath.split('/');
  const dirParts = parts.slice(0, -1);
  const titleDir = dirParts.slice(0, 3).join('/');
  return { titleDir, fileDir: dirParts.join('/') };
}

async function enrichTitle(title) {
  const ex = title.extra || {};
  const need = !ex.cast || !ex.cast.length || !('imdbId' in ex) || !title.overview;
  if (!need) return title;
  try {
    const fresh = await tmdb.detail(title.mediaType, title.tmdbId);
    if (fresh) {
      const saved = db.upsertTitle(fresh);
      logger.info('metadata', '已补查 TMDB 元数据：《' + title.title + '》（演职/imdb/简介）');
      return saved || fresh;
    }
  } catch (e) {
    logger.warn('metadata', '补查 TMDB 元数据失败，用本地库数据生成 NFO：《' + title.title + '》' + e.message);
  }
  return title;
}

/**
 * 补齐一批 STRM 的海报/NFO/字幕。items: [{relPath, season, episode}]
 * 返回状态对象（存订阅 detail.extras，前台展示 + 可重试）：
 * { poster, fanart, seasonPoster, nfo, subtitle:{state,detail,files}, message, updatedAt }
 */
async function ensureExtras(titleIn, items) {
  const cfg = config.get();
  const sc = cfg.strm || {};
  const force = !!sc.forceRefreshMetadata;
  const root = strm.strmRoot();
  const status = {
    poster: 'skipped', fanart: 'skipped', seasonPoster: 'skipped', nfo: 'skipped',
    subtitle: { state: 'skipped', detail: '', files: [] }, updatedAt: Date.now()
  };
  if (!items.length) { status.message = '暂无 STRM，未补齐元数据'; return status; }
  const title = await enrichTitle(titleIn);
  const { titleDir } = dirsOf(items[0].relPath);
  const titleDirAbs = path.join(root, titleDir);

  /* 海报 / 背景 / Season 海报 */
  if (sc.syncPoster !== false) {
    try {
      status.poster = await downloadImage(title.poster, path.join(titleDirAbs, 'poster.jpg'), force);
      if (status.poster === 'done') logger.info('metadata', '海报已落盘：' + titleDir + '/poster.jpg');
      else if (status.poster === 'missing') logger.warn('metadata', '《' + title.title + '》TMDB 无海报，poster.jpg 未补齐');
    } catch (e) {
      status.poster = 'failed';
      logger.error('metadata', '海报下载失败：《' + title.title + '》' + e.message, e);
    }
    try {
      status.fanart = await downloadImage(title.backdrop, path.join(titleDirAbs, 'fanart.jpg'), force);
      if (status.fanart === 'done') logger.info('metadata', '背景图已落盘：' + titleDir + '/fanart.jpg');
    } catch (e) {
      status.fanart = 'failed';
      logger.error('metadata', '背景图下载失败：《' + title.title + '》' + e.message, e);
    }
    if (title.mediaType === 'tv') {
      const seasons = [...new Set(items.map(i => i.season || 1))];
      let anyDone = false, anyExists = false, anyFailed = false;
      for (const season of seasons) {
        let posterUrl = null;
        const local = (title.seasons || []).find(s => s.season === season);
        if (local && local.poster) posterUrl = local.poster;
        if (!posterUrl) {
          try { posterUrl = (await tmdb.seasonDetail(title.tmdbId, season)).poster; } catch { /* 无季海报用主海报兜底 */ }
        }
        const seasonName = 'season' + String(season).padStart(2, '0') + '-poster.jpg';
        const seasonDirs = [...new Set(items.filter(i => (i.season || 1) === season).map(i => dirsOf(i.relPath).fileDir))];
        try {
          const r1 = await downloadImage(posterUrl || title.poster, path.join(titleDirAbs, seasonName), force);
          if (r1 === 'done') { anyDone = true; logger.info('metadata', 'Season 海报已落盘：' + titleDir + '/' + seasonName); }
          else if (r1 === 'exists') anyExists = true;
          for (const sd of seasonDirs) {
            const r2 = await downloadImage(posterUrl || title.poster, path.join(root, sd, 'poster.jpg'), force);
            if (r2 === 'done') anyDone = true;
            else if (r2 === 'exists') anyExists = true;
          }
        } catch (e) {
          anyFailed = true;
          logger.error('metadata', 'Season ' + season + ' 海报下载失败：《' + title.title + '》' + e.message, e);
        }
      }
      status.seasonPoster = anyFailed && !anyDone && !anyExists ? 'failed' : anyDone ? 'done' : anyExists ? 'exists' : 'missing';
    }
  }

  /* NFO */
  if (sc.syncNfo !== false) {
    try {
      fs.mkdirSync(titleDirAbs, { recursive: true });
      let wrote = 0, existed = 0;
      const writeNfo = (abs, content) => {
        if (fs.existsSync(abs) && !force) { existed++; return; }
        fs.writeFileSync(abs, content, 'utf8');
        wrote++;
      };
      if (title.mediaType === 'movie') {
        writeNfo(path.join(titleDirAbs, 'movie.nfo'), buildMovieNfo(title));
      } else {
        writeNfo(path.join(titleDirAbs, 'tvshow.nfo'), buildTvShowNfo(title));
        // 每集同名 .nfo：集名/简介优先 TMDB 季详情，失败用通用信息
        const seasonCache = new Map();
        for (const it of items) {
          const season = it.season || 1;
          if (!seasonCache.has(season)) {
            try {
              const sd = await tmdb.seasonDetail(title.tmdbId, season);
              seasonCache.set(season, new Map(sd.episodes.map(e => [e.episode, e])));
            } catch (e) {
              logger.warn('metadata', 'TMDB 季详情获取失败（Season ' + season + '），每集 NFO 用通用信息：' + e.message);
              seasonCache.set(season, new Map());
            }
          }
          const epMeta = seasonCache.get(season).get(it.episode) || {};
          const abs = path.join(root, it.relPath.replace(/\.strm$/i, '.nfo'));
          writeNfo(abs, buildEpisodeNfo(title, { season, episode: it.episode, ...epMeta }));
        }
      }
      status.nfo = wrote ? 'done' : existed ? 'exists' : 'failed';
      logger.info('metadata', 'NFO 补齐：《' + title.title + '》新写 ' + wrote + ' 个，已存在 ' + existed + ' 个（' + titleDir + '）');
    } catch (e) {
      status.nfo = 'failed';
      logger.error('metadata', 'NFO 生成失败：《' + title.title + '》' + e.message, e);
    }
  }

  /* 字幕 */
  try {
    status.subtitle = await subtitle.ensureSubtitles(title, items, root);
  } catch (e) {
    status.subtitle = { state: 'failed', detail: '字幕补齐异常：' + e.message, files: [] };
    logger.error('subtitle', '字幕补齐异常：《' + title.title + '》' + e.message, e);
  }

  const label = { done: '已补齐', exists: '已存在', missing: '无图', failed: '失败', skipped: '已关闭' };
  status.message = '海报 ' + (label[status.poster] || status.poster)
    + ' · 背景 ' + (label[status.fanart] || status.fanart)
    + (title.mediaType === 'tv' ? ' · Season 海报 ' + (label[status.seasonPoster] || status.seasonPoster) : '')
    + ' · NFO ' + (label[status.nfo] || status.nfo)
    + ' · 字幕 ' + (status.subtitle.detail || status.subtitle.state);
  status.updatedAt = Date.now();
  return status;
}

/** 按订阅重试补齐（订阅页「重试补齐」按钮） */
async function retryExtrasForSubscription(subscriptionId) {
  const sub = db.listSubscriptions().find(s => s.id === Number(subscriptionId));
  if (!sub) throw new Error('订阅不存在');
  const title = db.getTitle(sub.titleId);
  if (!title) throw new Error('影片不在本地库');
  const items = db.listStrmFiles(sub.titleId).map(f => ({ relPath: f.relPath, season: f.season, episode: f.episode }));
  if (!items.length) throw new Error('该订阅还没有 STRM，先完成转存整理');
  logger.info('metadata', '手动重试补齐海报/NFO/字幕：《' + title.title + '》' + items.length + ' 个 STRM');
  const extras = await ensureExtras(title, items);
  const detail = sub.detail || {};
  detail.extras = extras;
  detail.events = detail.events || [];
  detail.events.push({ at: Date.now(), msg: '补齐海报/NFO/字幕：' + extras.message });
  if (detail.events.length > 80) detail.events = detail.events.slice(-80);
  db.updateSubscription(sub.id, sub.status, detail);
  db.addOrganizeRecord({ subscriptionId: sub.id, titleId: sub.titleId, kind: 'extras', detail: { message: extras.message, subtitle: extras.subtitle.state } });
  return extras;
}

module.exports = {
  ensureExtras, retryExtrasForSubscription,
  buildMovieNfo, buildTvShowNfo, buildEpisodeNfo, escXml, dirsOf, isImageBuffer, downloadImage
};
