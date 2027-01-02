'use strict';
const app = document.getElementById('app');
let authed = false;
let siteName = '115影库';
let heroTimer = null;
let routeSeq = 0;
let currentHash = location.hash || '#/';
let detailReturnHash = '';
let pendingScrollRestore = null;
const scrollPositions = new Map();

function goBackFromDetail() {
  if (detailReturnHash) {
    pendingScrollRestore = { hash: detailReturnHash, y: scrollPositions.get(detailReturnHash) || 0 };
    history.back();
  } else {
    location.hash = '#/find';
  }
}
const detailBackHtml = '<div class="detail-back-row"><button class="ghost-btn detail-back" id="detail-back" type="button">← 返回</button></div>';
function bindDetailBack() {
  const btn = document.getElementById('detail-back');
  if (btn) btn.addEventListener('click', goBackFromDetail);
}

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const img = u => u ? '/img?u=' + encodeURIComponent(u) : '';
const poster = t => img(t.poster) || 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450"><rect width="100%" height="100%" fill="#f1eee6"/><text x="50%" y="52%" fill="#a1a1a6" font-size="20" text-anchor="middle">' + esc(t.title || '') + '</text></svg>');

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}
async function api(path, opts) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 90000);
  try {
    const r = await fetch(path, { ...(opts || {}), signal: ctl.signal });
    // 超时覆盖正文读取：响应头到了但 json 正文卡住同样超时
    let j;
    try { j = await r.json(); }
    catch (e) {
      if (ctl.signal.aborted) throw new Error('请求超时，请重试');
      j = {};
    }
    if (!r.ok) {
      if (r.status === 401 && authed && !path.startsWith('/api/login') && !path.startsWith('/api/me')) {
        authed = false; refreshAuth().then(openLogin).catch(() => {});
      }
      throw new Error(j.error || ('请求失败 ' + r.status));
    }
    return j;
  } catch (e) {
    if (e.name === 'AbortError' || ctl.signal.aborted) throw new Error('请求超时，请重试');
    throw e;
  } finally { clearTimeout(timer); }
}
/** 复制文本（唯一实现）：clipboard API 优先，局域网 http 走 textarea 兜底。
 *  传 okMsg 时成功/失败都 toast；返回是否成功（文档复制按钮靠返回值改文案）。 */
async function copyText(text, okMsg) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch { /* 走兜底 */ }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  if (okMsg) toast(ok ? okMsg : '复制失败，请手动复制');
  return ok;
}
/** 执行类按钮统一防重：in-flight 禁用，失败 toast，结束恢复（页面已切走也不报错） */
async function runBusy(btn, fn) {
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try { return await fn(); }
  catch (e) { toast(e.message); }
  finally { if (btn) btn.disabled = false; }
}
const postJson = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const loading = text => '<div class="loading"><div class="spinner"></div>' + esc(text || '加载中…') + '</div>';
const searchLoading = () => `<div class="search-loading">
  <div class="radar"><span class="radar-ring"></span><span class="radar-ring r2"></span><span class="radar-ring r3"></span><span class="radar-dot"></span></div>
  <div class="search-loading-title">正在努力查找中<span class="dots"><i>.</i><i>.</i><i>.</i></span></div>
  <div class="search-loading-sub"><span>正在查找网盘资源</span><span>正在比对画质</span><span>正在整理结果</span></div>
  <div class="skeleton-rows"><div class="skeleton-row"></div><div class="skeleton-row"></div><div class="skeleton-row"></div></div>
</div>`;

/* ---------------- ArtPlayer 网页播放（MIT，public/vendor） ---------------- */
let artPlayer = null;
let playerState = { playlist: [], index: -1, title: '', subtitleIndex: 0 };
const PLAYER_PREFS_KEY = 'pan115-player-prefs';
const PLAYER_PROGRESS_KEY = 'pan115-player-progress';
function playerPrefs() {
  try { return { rate: 1, autoNext: true, subSize: 20, subColor: '#ffffff', subBg: 'none', ...JSON.parse(localStorage.getItem(PLAYER_PREFS_KEY) || '{}') }; }
  catch { return { rate: 1, autoNext: true, subSize: 20, subColor: '#ffffff', subBg: 'none' }; }
}
function savePlayerPrefs(patch) {
  try { localStorage.setItem(PLAYER_PREFS_KEY, JSON.stringify({ ...playerPrefs(), ...patch })); } catch { /* 隐私模式 */ }
}
function playerProgressAll() {
  try { return JSON.parse(localStorage.getItem(PLAYER_PROGRESS_KEY) || '{}') || {}; } catch { return {}; }
}
function savePlayerProgress(id, t, d) {
  try {
    const all = playerProgressAll();
    if (!t || t < 10 || (d && t / d >= 0.95)) delete all[id];
    else all[id] = { t: Math.floor(t), d: Math.floor(d || 0), at: Date.now() };
    localStorage.setItem(PLAYER_PROGRESS_KEY, JSON.stringify(all));
  } catch { /* 隐私模式 */ }
}
function resumeAt(id) {
  const p = playerProgressAll()[id];
  if (!p || !(p.t > 10)) return 0;
  if (p.d && p.t / p.d >= 0.95) return 0;
  return p.t;
}
function epLabel(f) {
  return f.season != null && f.episode != null
    ? ' S' + String(f.season).padStart(2, '0') + 'E' + String(f.episode).padStart(2, '0') : '';
}
function sortPlaylist(list) {
  return [...(list || [])].filter(f => f && f.playUrl).sort((a, b) =>
    (a.season ?? 999) - (b.season ?? 999) || (a.episode ?? 999) - (b.episode ?? 999) || a.id - b.id);
}
function destroyArt() {
  if (artPlayer) {
    try { const f = playerState.playlist[playerState.index]; if (f) savePlayerProgress(f.id, artPlayer.currentTime, artPlayer.duration); } catch { /* ignore */ }
    try { artPlayer.destroy(true); } catch { /* 已销毁 */ }
    artPlayer = null;
  }
}
function closePlayer() {
  destroyArt();
  playerState = { playlist: [], index: -1, title: '', subtitleIndex: 0 };
  document.getElementById('player-box').innerHTML = '';
  document.getElementById('player-modal').classList.add('hidden');
}
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}
function renderPlayerChrome() {
  const { playlist, index, title } = playerState;
  const file = playlist[index];
  const prefs = playerPrefs();
  document.getElementById('player-title').textContent = (title || '') + epLabel(file) || file.fileName || '播放';
  document.getElementById('player-file').textContent = file.fileName || file.relPath || '';
  document.getElementById('player-file').title = file.relPath || '';
  const nextBtn = document.getElementById('player-next');
  nextBtn.disabled = index >= playlist.length - 1;
  nextBtn.classList.toggle('hidden', playlist.length < 2);
  document.getElementById('player-auto-next').checked = prefs.autoNext !== false;
  document.getElementById('player-sub-size').value = String(prefs.subSize || 20);
  document.getElementById('player-sub-color').value = prefs.subColor || '#ffffff';
  document.getElementById('player-sub-bg').value = prefs.subBg || 'none';
  const subs = file.subtitles && file.subtitles.length ? file.subtitles : (file.subtitle ? [file.subtitle] : []);
  const sel = document.getElementById('player-subtitle');
  sel.innerHTML = subs.length
    ? subs.map((x, i) => `<option value="${i}">${esc(x.name || ('字幕 ' + (i + 1)))}</option>`).join('') + '<option value="-1">关闭字幕</option>'
    : '<option value="-1">无字幕</option>';
  sel.value = String(playerState.subtitleIndex);
  sel.disabled = !subs.length;
  const eps = document.getElementById('player-eps');
  eps.classList.toggle('hidden', playlist.length < 2);
  eps.innerHTML = playlist.length < 2 ? '' : playlist.map((f, i) =>
    `<button type="button" class="player-ep ${i === index ? 'active' : ''}" data-i="${i}">${esc(epLabel(f).trim() || ('第 ' + (i + 1) + ' 条'))}</button>`).join('');
  eps.querySelectorAll('.player-ep').forEach(b => b.addEventListener('click', () => playAt(Number(b.dataset.i))));
}
function playAt(index, keepTime) {
  const file = playerState.playlist[index];
  if (!file) return;
  destroyArt();
  playerState.index = index;
  if (!keepTime) playerState.subtitleIndex = 0;
  renderPlayerChrome();
  const prefs = playerPrefs();
  const name = (playerState.title || '') + epLabel(file);
  const opts = {
    container: '#player-box', url: file.playUrl, title: name,
    autoplay: true, playbackRate: true, fullscreen: true, fullscreenWeb: true,
    pip: true, setting: true, hotkey: true, theme: '#175c40', lang: 'zh-cn'
  };
  const subs = file.subtitles && file.subtitles.length ? file.subtitles : (file.subtitle ? [file.subtitle] : []);
  const sub = subs[playerState.subtitleIndex];
  if (sub && sub.url) {
    opts.subtitle = { url: sub.url, type: sub.type || 'srt', encoding: 'utf-8',
      style: { color: prefs.subColor || '#fff', fontSize: (prefs.subSize || 20) + 'px',
        backgroundColor: prefs.subBg && prefs.subBg !== 'none' ? prefs.subBg : 'transparent',
        textShadow: '0 1px 3px rgba(0,0,0,.9)' } };
  }
  artPlayer = new Artplayer(opts);
  const startAt = keepTime || resumeAt(file.id);
  let seeked = false;
  artPlayer.on('video:loadedmetadata', () => {
    try { if (prefs.rate && prefs.rate !== 1) artPlayer.playbackRate = prefs.rate; } catch { /* ignore */ }
    if (startAt > 10 && !seeked) {
      seeked = true;
      try { artPlayer.currentTime = startAt; } catch { /* ignore */ }
      if (!keepTime) toast('已从上次 ' + fmtTime(startAt) + ' 处继续播放');
    }
  });
  let lastSave = 0;
  artPlayer.on('video:timeupdate', () => {
    const now = Date.now();
    if (now - lastSave < 5000) return;
    lastSave = now;
    savePlayerProgress(file.id, artPlayer.currentTime, artPlayer.duration);
  });
  artPlayer.on('video:pause', () => savePlayerProgress(file.id, artPlayer.currentTime, artPlayer.duration));
  artPlayer.on('video:ratechange', () => { try { savePlayerPrefs({ rate: artPlayer.playbackRate }); } catch { /* ignore */ } });
  artPlayer.on('video:ended', () => {
    savePlayerProgress(file.id, 0, 0);
    if (playerPrefs().autoNext !== false && playerState.index < playerState.playlist.length - 1) {
      toast('自动播放下一集');
      playAt(playerState.index + 1);
    }
  });
  artPlayer.on('error', () => {
    toast('播放失败，浏览器可能不支持该格式，可用 PotPlayer 打开 STRM');
    const hint = document.getElementById('player-hint');
    if (hint) hint.textContent = '播放失败，浏览器可能不支持该格式，可用 PotPlayer 打开 STRM 播放。';
  });
}
function openPlayer(file, titleName, playlist) {
  if (!file || !file.playUrl) { toast('该 STRM 没有播放地址'); return; }
  if (typeof Artplayer === 'undefined') { toast('播放器加载失败，请刷新页面'); return; }
  const list = sortPlaylist(playlist && playlist.length ? playlist : [file]);
  const index = Math.max(0, list.findIndex(f => f.id === file.id));
  document.getElementById('player-modal').classList.remove('hidden');
  document.getElementById('player-hint').textContent = '部分格式浏览器可能无法播放，可用 PotPlayer 打开 STRM。';
  playerState = { playlist: list, index, title: titleName || '', subtitleIndex: 0 };
  playAt(index);
}
document.getElementById('player-close')?.addEventListener('click', closePlayer);
document.getElementById('player-modal')?.addEventListener('click', e => { if (e.target.id === 'player-modal') closePlayer(); });
document.getElementById('player-next')?.addEventListener('click', () => playAt(playerState.index + 1));
document.getElementById('player-auto-next')?.addEventListener('change', e => savePlayerPrefs({ autoNext: e.target.checked }));
document.getElementById('player-subtitle')?.addEventListener('change', e => {
  playerState.subtitleIndex = Number(e.target.value);
  playAt(playerState.index, artPlayer ? artPlayer.currentTime : 0);
});
for (const [id, key, num] of [['player-sub-size', 'subSize', true], ['player-sub-color', 'subColor'], ['player-sub-bg', 'subBg']]) {
  document.getElementById(id).addEventListener('change', e => {
    savePlayerPrefs({ [key]: num ? Number(e.target.value) : e.target.value });
    playAt(playerState.index, artPlayer ? artPlayer.currentTime : 0);
  });
}

function badgeHtml(t) {
  return `<span class="badge ${t.mediaType === 'tv' ? 'tv' : ''}">${t.mediaType === 'tv' ? '剧集' : '电影'}</span>`
    + (authed && t.subscriptionStatus === 'done' ? '<span class="badge done">已入库</span>'
      : authed && t.subscribed ? '<span class="badge">已订阅</span>' : '');
}
function cardHtml(t) {
  return `<a class="card reveal" href="#/title/${t.mediaType}/${t.tmdbId}">
    <div class="card-media"><img class="poster" loading="lazy" src="${poster(t)}" alt="${esc(t.title)}">
      <div class="card-hover">
        <div class="hover-title">${esc(t.title)}</div>
        <div class="hover-meta"><span class="rate">★ ${t.rating || '-'}</span><span>${t.year || ''}</span>${badgeHtml(t)}</div>
        <p>${esc((t.overview || '暂无简介').slice(0, 90))}</p>
        <span class="hover-cta">查看详情 →</span>
      </div>
    </div>
    <div class="meta"><div class="name">${esc(t.title)}</div>
      <div class="sub"><span>${t.year || ''}</span><span class="rate">★ ${t.rating || '-'}</span>${badgeHtml(t)}</div>
    </div></a>`;
}
function rankCardHtml(t, i) {
  return `<a class="rank-card reveal" href="#/title/${t.mediaType}/${t.tmdbId}">
    <span class="rank-num">${i + 1}</span>
    <span class="rank-poster"><img loading="lazy" src="${poster(t)}" alt="${esc(t.title)}">
      <span class="rank-shade"></span>
      <span class="rank-info"><span class="name">${esc(t.title)}</span>
      <span class="sub">${t.year || ''} · <span class="rate">★ ${t.rating || '-'}</span></span></span>
    </span></a>`;
}
function wideCardHtml(t) {
  const bg = t.backdrop ? img(t.backdrop) : poster(t);
  return `<a class="wide-card reveal" href="#/title/${t.mediaType}/${t.tmdbId}">
    <img loading="lazy" src="${bg}" alt="${esc(t.title)}">
    <span class="wide-shade"></span>
    <span class="wide-info"><span class="name">${esc(t.title)}</span>
      <span class="sub"><span class="rate">★ ${t.rating || '-'}</span> ${t.year || ''} ${(t.genres || []).slice(0, 2).map(g => esc(g.name)).join(' · ')}</span>
    </span></a>`;
}
function skeletonRows() {
  const sk = '<div class="sk-card"><div class="sk-poster"></div><div class="sk-line"></div><div class="sk-line short"></div></div>';
  return [1, 2].map(() => `<section class="poster-row"><div class="sk-title"></div><div class="row-scroll">${sk.repeat(7)}</div></section>`).join('');
}
let revealIo = null;
function observeReveal() {
  if (revealIo) revealIo.disconnect();
  revealIo = new IntersectionObserver(es => es.forEach(e => {
    if (e.isIntersecting) { e.target.classList.add('in'); revealIo.unobserve(e.target); }
  }), { threshold: 0.08 });
  document.querySelectorAll('.reveal:not(.in)').forEach(el => revealIo.observe(el));
}

/* ---------------- 找片子（Hero 轮播 + 横向海报行） ---------------- */
async function renderFind() {
  const seq = routeSeq;
  clearInterval(heroTimer);
  document.body.classList.add('on-home');
  app.innerHTML = `
    <section class="hero" id="hero">
      <div class="hero-slides" id="hero-slides"><div class="hero-skeleton"></div></div>
      <div class="hero-shade"></div>
      <div class="hero-inner">
        <div class="hero-kicker" id="hero-kicker">${esc(siteName)} · 115 私人影库</div>
        <h1 id="hero-title">想看什么，<em>搜一下</em>就入库</h1>
        <div class="hero-meta" id="hero-meta"></div>
        <p class="sub" id="hero-sub">找片、订阅，自动转存整理到你的 115 影库</p>
        <div class="hero-actions" id="hero-actions"></div>
        <form class="searchbox" id="search-form">
          <svg class="search-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input id="search-input" placeholder="输入片名，如：诛仙 / 肖申克的救赎" autocomplete="off">
          <button class="primary-btn" type="submit">搜索</button>
        </form>
        <div class="hero-tags" id="hero-tags"></div>
      </div>
      <div class="hero-nav">
        <span class="hero-count" id="hero-count"></span>
        <div class="hero-dots" id="hero-dots"></div>
      </div>
    </section>
    <div id="home-rows">${skeletonRows()}</div>
    <footer class="site-footer">${esc(siteName)} · 搜索 TMDB 海报详情，订阅后自动转存 115、整理分类并生成 STRM</footer>`;
  document.getElementById('search-form')?.addEventListener('submit', e => {
    e.preventDefault();
    const q = document.getElementById('search-input').value.trim();
    if (q) location.hash = '#/search/' + encodeURIComponent(q);
  });
  try {
    const data = await api('/api/home');
    if (seq !== routeSeq) return;
    if (data.siteName) { siteName = data.siteName; applySiteName(); }
    const hero = (data.hero || []).filter(t => t.backdrop);
    const slides = document.getElementById('hero-slides');
    const dots = document.getElementById('hero-dots');
    slides.innerHTML = hero.map((t, i) =>
      `<img class="hero-img ${i === 0 ? 'active' : ''}" src="${img(t.backdrop)}" alt="">`).join('');
    dots.innerHTML = hero.map((_, i) => `<span class="${i === 0 ? 'active' : ''}" data-i="${i}"></span>`).join('');
    let cur = 0;
    const show = i => {
      cur = i;
      slides.querySelectorAll('.hero-img').forEach((el, k) => el.classList.toggle('active', k === i));
      dots.querySelectorAll('span').forEach((el, k) => el.classList.toggle('active', k === i));
      const t = hero[i];
      if (!t) return;
      document.getElementById('hero-count').textContent =
        String(i + 1).padStart(2, '0') + ' / ' + String(hero.length).padStart(2, '0');
      const titleEl = document.getElementById('hero-title');
      titleEl.classList.remove('swap'); void titleEl.offsetWidth; titleEl.classList.add('swap');
      titleEl.innerHTML = `<a href="#/title/${t.mediaType}/${t.tmdbId}">${esc(t.title)}</a>`;
      document.getElementById('hero-meta').innerHTML =
        `<span class="pill rate-pill">★ ${t.rating || '-'}</span><span class="pill">${t.year || ''}</span>`
        + `<span class="pill">${t.mediaType === 'tv' ? '剧集' : '电影'}</span>`
        + (t.genres || []).slice(0, 3).map(g => `<span class="pill ghost">${esc(g.name)}</span>`).join('');
      document.getElementById('hero-sub').textContent = (t.overview || '').slice(0, 130) || '暂无简介';
      document.getElementById('hero-actions').innerHTML =
        `<a class="hero-btn solid" href="#/title/${t.mediaType}/${t.tmdbId}">▶ 查看详情</a>`
        + (authed
          ? `<a class="hero-btn glass" href="#/title/${t.mediaType}/${t.tmdbId}">${t.subscribed ? '✓ 已订阅' : '＋ 订阅到 115'}</a>`
          : `<button class="hero-btn glass" id="hero-login">＋ 订阅到 115</button>`);
      const lb = document.getElementById('hero-login');
      if (lb) lb.addEventListener('click', openLogin);
    };
    if (hero.length) show(0);
    dots.querySelectorAll('span').forEach(el =>
      el.addEventListener('click', () => show(Number(el.dataset.i))));
    if (hero.length > 1) {
      const myTimer = setInterval(() => {
        if (seq !== routeSeq || !document.getElementById('hero')) { clearInterval(myTimer); return; }
        show((cur + 1) % hero.length);
      }, 6500);
      heroTimer = myTimer;
    }
    const firstRow = (data.rows || [])[0];
    document.getElementById('hero-tags').innerHTML = (firstRow ? firstRow.list.slice(0, 6) : [])
      .map(t => `<span data-q="${esc(t.title)}">${esc(t.title)}</span>`).join('');
    document.querySelectorAll('#hero-tags span').forEach(el =>
      el.addEventListener('click', () => { location.hash = '#/search/' + encodeURIComponent(el.dataset.q); }));
    document.getElementById('home-rows').innerHTML = (data.rows || []).map(row => {
      let cards;
      if (row.key === 'trending') cards = row.list.slice(0, 10).map(rankCardHtml).join('');
      else if (row.key === 'movie') cards = row.list.map(wideCardHtml).join('');
      else cards = row.list.map(cardHtml).join('');
      return `<section class="poster-row">
        <div class="row-head"><h2 class="section-title">${esc(row.title)}</h2></div>
        <div class="row-scroll">${cards}</div>
      </section>`;
    }).join('') || '<div class="empty">找片子页分区已全部关闭，可在设置 → 基本里重新开启。</div>';
    observeReveal();
  } catch (e) {
    if (seq !== routeSeq) return;
    const rows = document.getElementById('home-rows');
    if (rows) rows.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
  }
}

/* ---------------- 资源（TMDB 采集库海报墙） ---------------- */
let catalogState = { type: '', genre: '', year: '', country: '', q: '', sort: 'popularity', offset: 0, total: 0 };
function catalogCardHtml(t) {
  const subBtn = t.subscriptionStatus === 'done'
    ? '<button class="ghost-btn cat-sub" disabled>✓ 已入库</button>'
    : t.subscribed
      ? '<button class="ghost-btn cat-sub" disabled>✓ 已订阅</button>'
      : `<button class="primary-btn cat-sub" data-id="${esc(t.id)}">＋ 订阅</button>`;
  return `<div class="cat-card reveal">
    <a class="card" href="#/title/${t.mediaType}/${t.tmdbId}">
      <div class="card-media"><img class="poster" loading="lazy" src="${poster(t)}" alt="${esc(t.title)}">
        <div class="card-hover">
          <div class="hover-title">${esc(t.title)}</div>
          <div class="hover-meta"><span class="rate">★ ${t.rating || '-'}</span><span>${t.year || ''}</span>${badgeHtml(t)}</div>
          <p>${esc((t.overview || '暂无简介').slice(0, 90))}</p>
          <span class="hover-cta">查看详情 →</span>
        </div>
      </div>
      <div class="meta"><div class="name">${esc(t.title)}</div>
        <div class="sub"><span>${t.year || ''}</span><span class="rate">★ ${t.rating || '-'}</span>${badgeHtml(t)}</div>
        <div class="sub cat-src">${esc((t.sources || []).slice(0, 2).join(' · '))}</div>
      </div>
    </a>
    <div class="cat-actions">${subBtn}</div>
  </div>`;
}
async function renderCatalog() {
  const seq = routeSeq;
  clearInterval(heroTimer);
  const st = catalogState;
  app.innerHTML = `<div class="cat-head">
      <h2 class="section-title">资源</h2>
      <span class="muted" id="cat-stats">正在加载采集库…</span>
      <span class="cat-head-actions">
        <button class="ghost-btn" id="cat-collect" type="button">立即采集</button>
      </span>
    </div>
    <div class="cat-filters panel">
      <div class="cat-types" id="cat-types">
        ${[['', '全部'], ['movie', '电影'], ['tv', '剧集']].map(([v, t]) =>
          `<button type="button" class="cat-type ${st.type === v ? 'active' : ''}" data-type="${v}">${t}</button>`).join('')}
      </div>
      <select id="cat-genre"><option value="">全部类型</option></select>
      <select id="cat-country"><option value="">全部国家</option></select>
      <select id="cat-year"><option value="">全部年份</option></select>
      <select id="cat-sort">
        ${[['popularity', '按热度'], ['rating', '按评分'], ['collected', '最新采集'], ['release', '最新上映']]
          .map(([v, t]) => `<option value="${v}" ${st.sort === v ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <input id="cat-q" placeholder="模糊搜索库内片名" value="${esc(st.q)}" autocomplete="off">
    </div>
    <div id="cat-grid">${loading('正在加载资源…')}</div>
    <div class="cat-more hidden" id="cat-more"><button class="ghost-btn" id="cat-more-btn" type="button">加载更多</button></div>`;
  const grid = document.getElementById('cat-grid');
  const restoreLimit = Math.max(60, st.offset || 0);
  let loadGen = 0; // 筛选/搜索竞态：只认最后一次 load 的结果
  let loadingMore = false;
  async function load(append, limitOverride) {
    const gen = ++loadGen;
    const params = new URLSearchParams({
      type: st.type, genre: st.genre, year: st.year, country: st.country, q: st.q, sort: st.sort,
      limit: String(limitOverride || 60), offset: String(append ? st.offset : 0)
    });
    const data = await api('/api/catalog?' + params);
    if (seq !== routeSeq || gen !== loadGen) return;
    st.total = data.total;
    st.offset = (append ? st.offset : 0) + data.list.length;
    const genreSel = document.getElementById('cat-genre');
    const yearSel = document.getElementById('cat-year');
    const countrySel = document.getElementById('cat-country');
    if (genreSel.options.length <= 1) {
      genreSel.innerHTML = '<option value="">全部类型</option>'
        + (data.genres || []).map(g => `<option value="${esc(g)}" ${st.genre === g ? 'selected' : ''}>${esc(g)}</option>`).join('');
      yearSel.innerHTML = '<option value="">全部年份</option>'
        + (data.years || []).map(y => `<option value="${y}" ${String(st.year) === String(y) ? 'selected' : ''}>${y}</option>`).join('');
      if (countrySel) countrySel.innerHTML = '<option value="">全部国家</option>'
        + (data.countries || []).map(c => `<option value="${esc(c.code)}" ${st.country === c.code ? 'selected' : ''}>${esc(c.name)}${c.count ? '（' + c.count + '）' : ''}</option>`).join('');
    }
    const s = data.status || {};
    const stats = s.stats || {};
    const last = s.lastRun && s.lastRun.at
      ? '上次采集 ' + new Date(s.lastRun.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        + '，新增 ' + (s.lastRun.added || 0) + ' 部'
      : '还没采集过，点「立即采集」开始';
    document.getElementById('cat-stats').textContent =
      '共 ' + (stats.total || 0) + ' 部（电影 ' + (stats.movies || 0) + ' · 剧集 ' + (stats.tvs || 0) + '）· ' + last
      + (s.enabled ? ' · 每天 ' + s.hour + ':00 自动采集' : ' · 自动采集已关闭');
    let list = data.list;
    if (append) {
      const shown = new Set([...grid.querySelectorAll('.cat-sub[data-id]')].map(b => b.dataset.id));
      list = list.filter(t => !shown.has(String(t.id)));
    }
    const cards = list.map(catalogCardHtml).join('');
    if (append) { const g = grid.querySelector('.grid'); if (g) g.insertAdjacentHTML('beforeend', cards); }
    else grid.innerHTML = data.list.length
      ? '<div class="grid">' + cards + '</div>'
      : '<div class="empty">库里还没有符合条件的片子。点「立即采集」从 TMDB 采集最新热门、热映与热播。</div>';
    document.getElementById('cat-more').classList.toggle('hidden', st.offset >= st.total);
    bindCatSubs();
    observeReveal();
  }
  function bindCatSubs() {
    grid.querySelectorAll('.cat-sub[data-id]:not([disabled])').forEach(btn => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', async () => {
        btn.disabled = true; btn.textContent = '订阅中…';
        try {
          await api('/api/subscribe', postJson({ titleId: btn.dataset.id, origin: location.origin }));
          btn.textContent = '✓ 已订阅';
          btn.className = 'ghost-btn cat-sub';
          toast('已订阅，正在自动查找资源并转存');
        } catch (e) { btn.disabled = false; btn.textContent = '＋ 订阅'; toast(e.message); }
      });
    });
  }
  document.querySelectorAll('#cat-types .cat-type').forEach(b => b.addEventListener('click', () => {
    st.type = b.dataset.type; st.offset = 0;
    document.querySelectorAll('#cat-types .cat-type').forEach(x => x.classList.toggle('active', x === b));
    load(false).catch(e => { if (seq === routeSeq) grid.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }));
  for (const [id, key] of [['cat-genre', 'genre'], ['cat-country', 'country'], ['cat-year', 'year'], ['cat-sort', 'sort']]) {
    document.getElementById(id).addEventListener('change', e => {
      st[key] = e.target.value; st.offset = 0;
      load(false).catch(err => { if (seq === routeSeq) grid.innerHTML = '<div class="empty">' + esc(err.message) + '</div>'; });
    });
  }
  let qTimer = null;
  document.getElementById('cat-q')?.addEventListener('input', e => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      st.q = e.target.value.trim(); st.offset = 0;
      load(false).catch(err => { if (seq === routeSeq) grid.innerHTML = '<div class="empty">' + esc(err.message) + '</div>'; });
    }, 350);
  });
  document.getElementById('cat-more-btn')?.addEventListener('click', async ev => {
    if (loadingMore) return;
    loadingMore = true;
    ev.currentTarget.disabled = true;
    try { await load(true); } catch (e) { if (seq === routeSeq) toast(e.message); }
    loadingMore = false;
    const btn = document.getElementById('cat-more-btn');
    if (btn) btn.disabled = false;
  });
  document.getElementById('cat-collect')?.addEventListener('click', async ev => {
    const btn = ev.currentTarget;
    btn.disabled = true; btn.textContent = '采集中…';
    try {
      await api('/api/catalog/collect', { method: 'POST' });
      if (seq !== routeSeq) return;
      toast('已开始采集，完成后自动刷新');
      for (let i = 0; i < 90; i++) {
        await new Promise(r => setTimeout(r, 2000));
        if (seq !== routeSeq) return;
        const s = await api('/api/catalog/status');
        if (seq !== routeSeq) return;
        if (!s.running) break;
      }
      st.offset = 0;
      const genreSel = document.getElementById('cat-genre');
      if (genreSel) genreSel.innerHTML = '<option value="">全部类型</option>';
      const countrySel2 = document.getElementById('cat-country');
      if (countrySel2) countrySel2.innerHTML = '<option value="">全部国家</option>';
      await load(false);
      if (seq === routeSeq) toast('采集完成');
    } catch (e) { if (seq === routeSeq) toast(e.message); }
    if (seq === routeSeq) { btn.disabled = false; btn.textContent = '立即采集'; }
  });
  try { await load(false, restoreLimit); }
  catch (e) { if (seq === routeSeq) grid.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; }
}

async function renderSearch(q) {
  const seq = routeSeq;
  clearInterval(heroTimer);
  app.innerHTML = `<h2 class="section-title">「${esc(q)}」的搜索结果</h2><div id="results">${loading('正在 TMDB 搜索…')}</div>`;
  try {
    const { list } = await api('/api/search?q=' + encodeURIComponent(q));
    if (seq !== routeSeq) return;
    document.getElementById('results').innerHTML = list.length
      ? '<div class="grid">' + list.map(cardHtml).join('') + '</div>'
      : '<div class="empty">TMDB 没找到这部片，换个片名试试。</div>';
    observeReveal();
  } catch (e) {
    if (seq !== routeSeq) return;
    const box = document.getElementById('results');
    if (box) box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
  }
}

/* ---------------- 详情（资源/转存/订阅均为后台，未登录锁定） ---------------- */
async function renderDetail(mediaType, tmdbId) {
  const seq = routeSeq;
  clearInterval(heroTimer);
  app.innerHTML = detailBackHtml + loading('正在加载详情…');
  bindDetailBack();
  let title;
  try {
    const detailData = await api(`/api/title/${encodeURIComponent(mediaType)}/${encodeURIComponent(tmdbId)}`);
    title = detailData.title;
    var detailStrm = detailData.strm || [];
    if (seq !== routeSeq) return;
  } catch (e) {
    if (seq !== routeSeq) return;
    app.innerHTML = detailBackHtml + '<div class="empty">' + esc(e.message) + '</div>';
    bindDetailBack();
    return;
  }
  const genres = (title.genres || []).map(g => g.name).join(' · ');
  const seasons = title.seasons && title.seasons.length
    ? '<div class="seasons">' + title.seasons.map(s => `第 ${s.season} 季 · ${s.episodes} 集`).join('　') + '</div>' : '';
  app.innerHTML = detailBackHtml + `
    <section class="detail-hero">
      ${title.backdrop ? `<img class="backdrop" src="${img(title.backdrop)}" alt="">` : ''}
      <div class="shade"></div>
      <div class="detail-inner">
        <img class="detail-poster" src="${poster(title)}" alt="${esc(title.title)}">
        <div class="detail-info">
          <h1>${esc(title.title)}</h1>
          ${title.originalTitle && title.originalTitle !== title.title ? `<div class="orig">${esc(title.originalTitle)}</div>` : ''}
          <div class="detail-meta">
            <span class="rate">★ ${title.rating || '-'}</span><span>${title.year || ''}</span>
            <span class="badge ${title.mediaType === 'tv' ? 'tv' : ''}">${title.mediaType === 'tv' ? '剧集' : '电影'}</span>
            ${genres ? `<span>${esc(genres)}</span>` : ''}
            ${title.extra && title.extra.runtime ? `<span>${title.extra.runtime} 分钟</span>` : ''}
          </div>
          <p class="detail-overview">${esc(title.overview || '暂无简介')}</p>
          ${seasons}
          <div class="detail-actions">
            ${authed
              ? `<button class="primary-btn" id="subscribe-btn">${title.subscribed ? '已订阅 · 再次检查' : '＋ 订阅到 115'}</button>
                 <a class="ghost-btn" href="#/subs" style="display:inline-flex;align-items:center">查看订阅状态</a>`
              : `<button class="primary-btn" id="login-to-sub">登录后订阅 / 转存</button>`}
          </div>
        </div>
      </div>
    </section>
    ${authed && detailStrm.length ? `<h2 class="section-title">已入库 · 在线播放</h2><div class="strm-list detail-strm">${detailStrm.map(f => `<div class="strm-line" title="${esc(f.relPath || '')}"><span>${esc((f.season != null && f.episode != null ? 'S' + String(f.season).padStart(2, '0') + 'E' + String(f.episode).padStart(2, '0') + ' · ' : '') + (f.fileName || f.relPath || ''))}</span><button class="ghost-btn detail-play" data-id="${f.id}" type="button">▶ 播放</button></div>`).join('')}</div>` : ''}
    <h2 class="section-title">网盘资源</h2>
    <div id="resources">${authed ? searchLoading() : '<div class="empty locked">🔒 资源列表、转存与订阅属于后台功能，登录后可见。</div>'}</div>`;
  bindDetailBack();

  async function doSubscribe(resourceId, btn, resourceIds) {
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '已提交，处理中…';
    try {
      await api('/api/subscribe', postJson({
        titleId: title.id, resourceId: resourceId || undefined,
        resourceIds: resourceIds && resourceIds.length > 1 ? resourceIds : undefined,
        origin: location.origin
      }));
      toast(resourceIds && resourceIds.length > 1
        ? '已提交一键全部转存（' + resourceIds.length + ' 集），逐集转存 → 整理 → 生成 STRM'
        : resourceId ? '已按所选链接转存，正在整理 → 生成 STRM' : '订阅成功，正在自动转存 → 整理 → 生成 STRM');
      setTimeout(() => { if (seq === routeSeq && location.hash.startsWith('#/title/')) location.hash = '#/subs'; }, 900);
    } catch (e) { toast(e.message); btn.disabled = false; btn.textContent = old; }
  }
  document.querySelectorAll('.detail-play').forEach(b => b.addEventListener('click', () => {
    openPlayer(detailStrm.find(f => f.id === Number(b.dataset.id)), title.title, detailStrm);
  }));
  const subBtn = document.getElementById('subscribe-btn');
  if (subBtn) subBtn.addEventListener('click', () => doSubscribe(null, subBtn));
  const loginBtn = document.getElementById('login-to-sub');
  if (loginBtn) loginBtn.addEventListener('click', openLogin);
  if (!authed) return;

  const fmtSearchTime = ts => {
    const d = new Date(ts);
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  };
  const cacheBar = data => {
    const c = data.cache || {};
    const hidden = data.hiddenDead ? ' · 已屏蔽 ' + data.hiddenDead + ' 条失效链接' : '';
    // 没搜到资源不缓存：明确提示，下次打开会自动重新搜索
    if (!c.searchedAt) {
      return '<div class="res-cache-bar"><span>未搜到资源，未缓存，下次打开会自动重新搜索' + hidden + '</span>'
        + '<button class="ghost-btn res-refresh" type="button">重新搜索</button></div>';
    }
    return `<div class="res-cache-bar"><span>上次搜索：${fmtSearchTime(c.searchedAt)}${c.expired ? ' · 缓存已过期，可重新搜索' : ' · 已缓存，下次打开直接显示'}${hidden}</span>`
      + '<button class="ghost-btn res-refresh" type="button">重新搜索</button></div>';
  };
  async function loadResources(refresh) {
  try {
    const box0 = document.getElementById('resources');
    if (refresh && box0) box0.innerHTML = searchLoading();
    const data = await api(`/api/title/${encodeURIComponent(mediaType)}/${encodeURIComponent(tmdbId)}/resources` + (refresh ? '?refresh=1' : ''));
    if (seq !== routeSeq) return;
    const box = document.getElementById('resources');
    if (!box) return;
    const bindRefresh = () => {
      const b = box.querySelector('.res-refresh');
      if (b) b.addEventListener('click', () => { b.disabled = true; loadResources(true); });
    };
    const magnets = data.magnets || [];
    if (!data.total && !magnets.length) {
      box.innerHTML = cacheBar(data) + '<div class="empty">暂时没搜到网盘资源。可以先订阅，之后资源补充进来会自动处理。</div>';
      bindRefresh();
      return;
    }
    const epTag = e => 'E' + String(e).padStart(2, '0');
    const itemActions = r => `
          <div class="res-actions">
            <button class="transfer-btn" data-id="${r.id}">${r.dead ? '重试转存' : '转存'}</button>
            ${r.url && /^https?:\/\//i.test(r.url) ? `<a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">打开链接</a>` : ''}
            ${r.receiveCode ? `<button data-code="${esc(r.receiveCode)}" class="copy-code">提取码 ${esc(r.receiveCode)}</button>` : ''}
          </div>`;
    const itemRow = (r, ep) => `
        <div class="res-item ${r.dead ? 'dead' : ''} ${ep ? 'res-ep' : ''}">
          <div class="res-main">
            <div class="res-name" title="${esc(r.name)}">${ep && r.episode != null ? '<span class="ep-badge">' + epTag(r.episode) + '</span> ' : ''}${esc(r.name)}</div>
            <div class="res-sub">
              ${r.qualityScore != null ? `<span class="q-score" title="${esc(r.qualitySummary || '')}">综合分 ${r.qualityScore} · ${esc(r.qualityGrade || '')}</span>` : ''}
              ${r.coverageLabel ? `<span class="q-tag pack-tag">${esc(r.coverageLabel)}</span>` : ''}
              ${(r.qualityTags || []).filter(tag => !/^全\d*集$/.test(tag)).map(tag => `<span class="q-tag ${r.cam && tag === '枪版' ? 'cam' : ''}">${esc(tag)}</span>`).join('')}
              ${r.sizeText ? `<span>${esc(r.sizeText)}</span>` : ''}
              ${r.checkState === 'ok' ? '<span class="check-ok">已检测可用</span>' : r.checkState === 'unknown' ? `<span class="check-unknown" title="${esc(r.checkReason || '')}">链接未确认</span>` : ''}
            </div>
          </div>
          ${itemActions(r)}
        </div>`;
    const groupCard = g => {
      if (!g.items || !g.items.length) return '';
      if (g.kind === 'single' || g.items.length === 1 && g.kind !== 'episodes') {
        const r = g.items[0];
        return itemRow(r);
      }
      const first = g.items.find(i => !i.dead) || g.items[0];
      return `
        <div class="res-group ${g.dead ? 'dead' : ''}">
          <div class="res-item res-group-head">
            <div class="res-main">
              <div class="res-name" title="${esc(first.name)}">${esc(first.name.replace(/S\d{1,2}[\s._-]?E\d{1,3}/i, '').replace(/\s+/g, ' ').trim())}</div>
              <div class="res-sub">
                <span class="q-score" title="${esc(g.qualitySummary || '')}">综合分 ${g.displayScore} · ${esc(g.grade || '')}</span>
                ${(g.qualityTags || []).map(tag => `<span class="q-tag">${esc(tag)}</span>`).join('')}
                ${g.kindLabel ? `<span class="q-tag pack-tag">${esc(g.kindLabel)}</span>` : ''}
                <span class="group-eps">${esc(g.label)}：${esc(g.episodesText)}</span>
                ${g.missing && g.missing.length ? `<span class="group-missing">缺 ${esc(g.missingText)}</span>` : ''}
                ${g.sizeText ? `<span>共 ${esc(g.sizeText)}</span>` : ''}
              </div>
            </div>
            <div class="res-actions">
              <button class="transfer-btn group-transfer" data-ids="${(g.resourceIds || []).join(',')}">${g.dead ? '重试全部转存' : '一键全部转存'}</button>
              <button class="group-toggle" type="button">展开 ${g.items.length} 集</button>
            </div>
          </div>
          <div class="res-group-items hidden">${g.items.map(r => itemRow(r, true)).join('')}</div>
        </div>`;
    };
    const groups = data.groups && data.groups.length ? data.groups : null;
    /* 按来源渠道分区：插件渠道 / 盘搜 / 历史 TG 频道统一成渠道名，行内不再显示来源 */
    const channelName = source => {
      const raw = String(source || '').trim();
      if (!raw) return '其他渠道';
      if (raw === '盘搜') return '盘搜';
      if (/^TG[·・]/i.test(raw)) return 'TG 频道搜索';
      const name = raw.replace(/^插件[·・]/, '').trim();
      const known = { Gying: 'Gying 搜索', 'TG 频道': 'TG 频道搜索', '腾讯文档资源': '腾讯文档资源' };
      return known[name] || name || '其他渠道';
    };
    /* 分区：保持分区内原有排序（综合分/剧集分组），渠道按区内最高分排序 */
    const byChannel = entries => {
      const map = new Map();
      for (const e of entries) {
        const name = channelName(e.source);
        if (!map.has(name)) map.set(name, { name, entries: [], count: 0, best: -Infinity });
        const ch = map.get(name);
        ch.entries.push(e); ch.count += e.count || 1;
        ch.best = Math.max(ch.best, e.score != null ? e.score : -Infinity);
      }
      return [...map.values()].sort((a, b) => b.best - a.best);
    };
    const channelSection = (ch, renderEntry) => `
      <section class="res-channel">
        <h3 class="res-channel-title">${esc(ch.name)}<span class="res-channel-count">${ch.count} 条</span></h3>
        <div class="res-list">${ch.entries.map(renderEntry).join('')}</div>
      </section>`;
    const magnetRow = (m, i) => `
        <div class="res-item">
          <div class="res-main">
            <div class="res-name" title="${esc(m.name)}">${esc(m.name)}</div>
            <div class="res-sub">
              ${m.qualityScore != null ? `<span class="q-score" title="${esc(m.qualitySummary || '')}">综合分 ${m.qualityScore} · ${esc(m.qualityGrade || '')}</span>` : ''}
              ${(m.qualityTags || []).map(tag => `<span class="q-tag ${m.cam && tag === '枪版' ? 'cam' : ''}">${esc(tag)}</span>`).join('')}
              ${m.sizeText ? `<span>${esc(m.sizeText)}</span>` : ''}
            </div>
          </div>
          <div class="res-actions">
            <button class="transfer-btn offline-btn" data-i="${i}">推送离线下载</button>
            <button class="copy-magnet" data-i="${i}">复制磁力</button>
          </div>
        </div>`;
    const resEntries = groups
      ? groups.map(g => ({ source: g.source, count: (g.items || []).length || 1, score: g.displayScore, html: () => groupCard(g) }))
      : data.items.map(r => ({ source: r.source, count: 1, score: r.qualityScore, html: () => itemRow(r) }));
    const magnetEntries = magnets.map((m, i) => ({ source: m.source, count: 1, score: m.qualityScore, html: () => magnetRow(m, i) }));
    box.innerHTML = cacheBar(data) + (data.total
      ? byChannel(resEntries).map(ch => channelSection(ch, e => e.html())).join('')
      : '<div class="empty">暂时没搜到网盘资源，下面有磁力可以推送离线下载。</div>')
      + (magnets.length
        ? '<h2 class="section-title">磁力资源</h2>' + byChannel(magnetEntries).map(ch => channelSection(ch, e => e.html())).join('')
        : '');
    box.querySelectorAll('.offline-btn').forEach(b => b.addEventListener('click', async () => {
      const m = magnets[Number(b.dataset.i)];
      if (!m || b.disabled) return;
      b.disabled = true;
      const old = b.textContent;
      b.textContent = '推送中…';
      try {
        const r = await api('/api/offline', postJson({ magnet: m.magnet, titleId: title.id, origin: location.origin }));
        toast((r.task && r.task.message) || '已推送 115 离线下载');
        b.textContent = '已推送';
      } catch (e) { toast(e.message); b.disabled = false; b.textContent = old; }
    }));
    box.querySelectorAll('.copy-magnet').forEach(b => b.addEventListener('click', () => {
      const m = magnets[Number(b.dataset.i)];
      if (m) copyText(m.magnet, '磁力链接已复制');
    }));
    box.querySelectorAll('.transfer-btn[data-id]').forEach(b =>
      b.addEventListener('click', () => doSubscribe(Number(b.dataset.id), b)));
    box.querySelectorAll('.group-transfer').forEach(b =>
      b.addEventListener('click', () => doSubscribe(null, b, b.dataset.ids.split(',').map(Number).filter(Boolean))));
    box.querySelectorAll('.group-toggle').forEach(b =>
      b.addEventListener('click', () => {
        const items = b.closest('.res-group').querySelector('.res-group-items');
        const open = items.classList.toggle('hidden') === false;
        b.textContent = open ? '收起' : '展开 ' + items.children.length + ' 集';
      }));
    box.querySelectorAll('.copy-code').forEach(b => b.addEventListener('click', () =>
      copyText(b.dataset.code, '提取码已复制')));
    bindRefresh();
  } catch (e) {
    if (seq !== routeSeq) return;
    const box = document.getElementById('resources');
    if (box) box.innerHTML = '<div class="empty">资源搜索失败：' + esc(e.message) + '</div>';
  }
  }
  loadResources(false);
}

/* ---------------- 订阅（后台） ---------------- */
const STATUS_TEXT = { waiting: '等待资源', transferring: '转存中', organizing: '整理中', needs_review: '待确认', done: '已完成', failed: '异常' };
let subsGen = 0;
async function renderSubs() {
  const seq = routeSeq;
  const gen = ++subsGen; // 同页多次重渲染只认最后一次
  const stale = () => seq !== routeSeq || gen !== subsGen;
  clearInterval(heroTimer);
  if (!authed) { app.innerHTML = '<div class="empty locked">🔒 订阅属于后台功能，请先登录。</div>'; openLogin(); return; }
  app.innerHTML = '<h2 class="section-title">我的订阅</h2><div id="subs">' + loading() + '</div>';
  try {
    const { list } = await api('/api/subscriptions');
    if (stale()) return;
    const box = document.getElementById('subs');
    if (!list.length) { box.innerHTML = '<div class="empty">还没有订阅。去首页搜一部片，点「订阅到 115」或某条资源的「转存」。</div>'; return; }
    box.innerHTML = list.map(s => {
      const d = s.detail || {};
      const cur = d.currentVersion
        ? `<div class="cur-version one-line" title="${esc(d.currentVersion.summary || '')}">已入库版本：${esc(d.currentVersion.name || '')} ${d.currentVersion.quality ? '· ' + esc(d.currentVersion.quality) : ''}${d.currentVersion.displayScore != null ? ' · 综合分 ' + d.currentVersion.displayScore : ''}</div>` : '';
      /* 卡片保留海报/标题/状态/年份/已入库版本/STRM 列表/按钮；摘要框与动态行不显示（去日志页看） */
      const strmList = (s.strm && s.strm.length) ? `
        <div class="strm-list"><div class="strm-head">STRM（${s.strm.length} 个）</div>
        ${s.strm.map(f => `<div class="strm-line" title="${esc(f.relPath || '')}"><span>${esc(f.relPath || f.fileName || '')}</span><button class="ghost-btn strm-play" data-sub="${s.id}" data-id="${f.id}" type="button">▶ 播放</button></div>`).join('')}
        </div>` : '';
      const review = s.status === 'needs_review' && d.pendingPlan ? `
        <div class="review-box">
          <div class="one-line" title="${esc(d.pendingPlan.reason || '')}">待确认整理：${esc(d.pendingPlan.reason || '')}${d.pendingPlan.categoryReason ? '（' + esc(d.pendingPlan.categoryReason) + '）' : ''}</div>
          <div class="row" style="justify-content:flex-start">
            <button class="primary-btn approve" data-id="${s.id}">确认整理</button>
            <button class="ghost-btn skip" data-id="${s.id}">跳过（留在待整理）</button>
          </div>
        </div>` : '';
      const alertReason = s.status === 'failed' || s.status === 'waiting'
        ? (d.lastError || ((d.events || []).slice(-1)[0] || {}).msg || '') : '';
      const alert = alertReason
        ? `<div class="sub-alert one-line" title="${esc(alertReason)}">${esc(alertReason)}</div>` : '';
      return `
      <div class="sub-item">
        <img src="${poster(s)}" alt="">
        <div class="sub-body">
          <div class="sub-head"><h3>${esc(s.title || s.titleId)}</h3>
            <span class="status ${esc(s.status)}">${STATUS_TEXT[s.status] || esc(s.status)}</span>
            <span class="muted">${s.year || ''}</span></div>
          ${cur}${alert}${review}${strmList}
          <div class="row" style="justify-content:flex-start">
            <button class="ghost-btn retry" data-id="${s.id}">重新处理</button>
            ${s.strm && s.strm.length ? '<button class="ghost-btn extras-retry" data-id="' + s.id + '">重试补齐海报/NFO/字幕</button>' : ''}
            <button class="ghost-btn del" data-id="${s.id}">取消订阅</button>
          </div>
        </div>
      </div>`;
    }).join('');
    box.querySelectorAll('.strm-play').forEach(b => b.addEventListener('click', () => {
      const s = list.find(x => x.id === Number(b.dataset.sub));
      const f = s && (s.strm || []).find(x => x.id === Number(b.dataset.id));
      openPlayer(f, s ? (s.title || '') : '', s ? s.strm : [f]);
    }));
    box.querySelectorAll('.retry').forEach(b => b.addEventListener('click', () => runBusy(b, async () => {
      await api('/api/subscriptions/' + b.dataset.id + '/retry', postJson({ origin: location.origin }));
      if (stale()) return;
      toast('已重新处理');
      setTimeout(() => { if (!stale() && location.hash === '#/subs') renderSubs(); }, 1500);
    })));
    box.querySelectorAll('.extras-retry').forEach(b => b.addEventListener('click', async () => {
      const old = b.textContent;
      b.disabled = true; b.textContent = '补齐中…';
      try {
        await api('/api/subscriptions/' + b.dataset.id + '/extras/retry', { method: 'POST' });
        if (!stale()) toast('补齐完成');
      } catch (e) { if (!stale()) toast(e.message); }
      if (!stale()) renderSubs();
      else { b.disabled = false; b.textContent = old; }
    }));
    box.querySelectorAll('.del').forEach(b => b.addEventListener('click', () => {
      const s = list.find(x => x.id === Number(b.dataset.id));
      openCancelSub(s);
    }));
    box.querySelectorAll('.approve').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true; b.textContent = '整理中…';
      try {
        await api('/api/subscriptions/' + b.dataset.id + '/review/approve', postJson({ origin: location.origin }));
        if (!stale()) toast('整理完成');
      } catch (e) { if (!stale()) toast(e.message); }
      if (!stale()) renderSubs();
    }));
    box.querySelectorAll('.skip').forEach(b => b.addEventListener('click', () => runBusy(b, async () => {
      await api('/api/subscriptions/' + b.dataset.id + '/review/skip', { method: 'POST' });
      if (stale()) return;
      toast('已跳过，文件保留在待整理'); renderSubs();
    })));
    if (list.some(s => ['transferring', 'organizing'].includes(s.status))) {
      clearTimeout(renderSubs._t);
      renderSubs._t = setTimeout(() => { if (!stale() && location.hash === '#/subs') renderSubs(); }, 4000);
    }
  } catch (e) {
    if (stale()) return;
    const box = document.getElementById('subs');
    if (box) box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
  }
}


/* 取消订阅确认弹窗：仅取消 / 取消并删除文件 */
let cancelSubTarget = null;
function openCancelSub(s) {
  if (!s) return;
  cancelSubTarget = s;
  const n = (s.strm || []).length;
  document.getElementById('cancel-sub-text').innerHTML =
    '《' + esc(s.title || s.titleId) + '》' + (n ? '已入库 ' + n + ' 个文件。' : '暂无已入库文件。')
    + '<br><br>「取消并删除文件」将删除：<br>· 115 网盘已入库文件（' + n + ' 个）'
    + '<br>· 本地 STRM 与同目录海报 / NFO / 字幕<br>· 本地数据库记录<br>删除后不可恢复（115 文件进回收站）。';
  document.getElementById('cancel-sub-error').textContent = '';
  document.getElementById('cancel-sub-modal').classList.remove('hidden');
}
function closeCancelSub() {
  cancelSubTarget = null;
  document.getElementById('cancel-sub-modal').classList.add('hidden');
}
async function doCancelSub(deleteFiles) {
  const s = cancelSubTarget;
  if (!s) return;
  const btns = ['cancel-sub-only', 'cancel-sub-delete', 'cancel-sub-close'].map(id => document.getElementById(id));
  btns.forEach(b => { b.disabled = true; });
  try {
    const r = await api('/api/subscriptions/' + s.id, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteFiles: !!deleteFiles })
    });
    closeCancelSub();
    if (!deleteFiles) toast('订阅已取消（已入库文件保留）');
    else if (r.failures && r.failures.length) toast('已取消订阅，删除 ' + r.deleted.pan + ' 个网盘文件，' + r.failures.length + ' 项失败（见日志）');
    else toast('已取消订阅并删除文件（网盘 ' + r.deleted.pan + ' 个、本地 ' + r.deleted.local + ' 个）');
    if (location.hash === '#/subs') renderSubs();
  } catch (e) {
    document.getElementById('cancel-sub-error').textContent = e.message;
  } finally { btns.forEach(b => { b.disabled = false; }); }
}
document.getElementById('cancel-sub-only')?.addEventListener('click', () => doCancelSub(false));
document.getElementById('cancel-sub-delete')?.addEventListener('click', () => doCancelSub(true));
document.getElementById('cancel-sub-close')?.addEventListener('click', closeCancelSub);
document.getElementById('cancel-sub-modal')?.addEventListener('click', e => { if (e.target.id === 'cancel-sub-modal') closeCancelSub(); });

/* ---------------- 整理（后台） ---------------- */
async function renderOrganize() {
  const seq = routeSeq;
  clearInterval(heroTimer);
  if (!authed) { app.innerHTML = '<div class="empty locked">🔒 整理属于后台功能，请先登录。</div>'; openLogin(); return; }
  app.innerHTML = `<h2 class="section-title">整理</h2>
    <div class="panel">
      <h3>待整理目录</h3>
      <p class="muted">预览不会移动文件；执行时只移动、不删除，低置信进待确认。</p>
      <div class="row" style="justify-content:flex-start">
        <button class="primary-btn" id="org-preview">生成整理预览</button>
        <button class="ghost-btn" id="org-run">执行整理</button>
      </div>
      <div id="org-result"></div>
    </div>
    <div class="panel">
      <h3>手动整理（非系统转存）</h3>
      <p class="muted">整理你自己放进 115 的电影/剧集：选目录 → 扫描匹配 → 勾选执行，自动分类并生成 STRM。</p>
      <div class="row" style="justify-content:flex-start;flex-wrap:wrap">
        <button class="ghost-btn" id="manual-up">返回上级</button>
        <button class="ghost-btn" id="manual-root">网盘根目录</button>
        <button class="ghost-btn" id="manual-default">待整理目录</button>
        <span class="muted">当前源：<strong id="manual-path">待整理</strong></span>
      </div>
      <div id="manual-dirs" style="margin-top:10px">${loading('正在读取目录…')}</div>
      <div class="row" style="justify-content:flex-start;margin-top:12px">
        <button class="primary-btn" id="manual-scan">扫描预览</button>
        <button class="ghost-btn" id="manual-run">执行选中整理</button>
      </div>
      <div id="manual-result"></div>
    </div>
    <div class="panel"><h3>整理 / 洗版记录</h3><div id="org-records">${loading()}</div></div>`;
  const result = document.getElementById('org-result');
  let orgGen = 0; // 预览/执行竞态：后发的结果才落页面
  document.getElementById('org-preview')?.addEventListener('click', async ev => {
    const gen = ++orgGen;
    result.innerHTML = loading('正在扫描待整理并生成计划…');
    ev.currentTarget.disabled = true;
    try {
      const data = await api('/api/organize/preview');
      if (seq !== routeSeq || gen !== orgGen) return;
      if (!data.items.length) {
        result.innerHTML = '<div class="empty">' + esc(data.note || '待整理目录是空的，没有要整理的文件。') + '</div>';
        return;
      }
      result.innerHTML = data.items.map(it => `
        <div class="plan-item">
          <div class="plan-head"><strong>${esc(it.title || it.name)}</strong>
            <span class="status ${it.confidence === 'high' ? 'done' : 'needs_review'}">${it.confidence === 'high' ? '高置信' : '低置信'}</span>
            ${it.categoryWillCreate ? '<span class="badge">分类目录将自动创建：媒体库/' + esc(it.categoryPath) + '</span>' : ''}
            <span class="muted">${esc(it.categoryReason || it.reason || '')}</span></div>
          <div class="plan-lines">${it.actions.map(a => esc(a.fromName) + ' → ' + esc(a.relDir) + '/' + esc(a.toName) + (a.categoryWillCreate ? ' <span class="muted">（分类目录将自动创建）</span>' : '')).join('<br>') || '无可落位文件'}
          ${(it.skipped || []).length ? '<br><span class="muted">跳过：' + it.skipped.map(x => esc(x.name) + '（' + esc(x.reason) + '）').join('；') + '</span>' : ''}</div>
        </div>`).join('');
    } catch (e) {
      if (seq === routeSeq && gen === orgGen) result.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    } finally {
      const btn = document.getElementById('org-preview');
      if (btn) btn.disabled = false;
    }
  });
  document.getElementById('org-run')?.addEventListener('click', async ev => {
    const gen = ++orgGen;
    result.innerHTML = loading('正在执行整理…');
    ev.currentTarget.disabled = true;
    try {
      const data = await api('/api/organize/run', postJson({ origin: location.origin }));
      if (seq !== routeSeq || gen !== orgGen) return;
      result.innerHTML = '<div class="plan-lines">' +
        (data.results.length ? data.results.map(r => esc(r.title || r.name || '') + '：' + esc(r.result) + (r.reason ? '（' + esc(r.reason) + '）' : '')).join('<br>') : '没有要整理的内容。') + '</div>';
      toast('整理执行完毕');
      loadRecords();
    } catch (e) {
      if (seq === routeSeq && gen === orgGen) result.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    } finally {
      const btn = document.getElementById('org-run');
      if (btn) btn.disabled = false;
    }
  });
  let recordsGen = 0;
  async function loadRecords() {
    const gen = ++recordsGen;
    try {
      const { list } = await api('/api/organize/records');
      if (seq !== routeSeq || gen !== recordsGen) return;
      const box = document.getElementById('org-records');
      if (!box) return;
      box.innerHTML = list.length
        ? '<div class="plan-lines">' + list.map(r =>
            `${new Date(r.createdAt).toLocaleString('zh-CN')} · ${esc(r.title || '')} · ${esc(r.kind)} ${esc((r.detail && (r.detail.category || r.detail.reason)) || '')}`).join('<br>') + '</div>'
        : '<div class="empty">暂无记录。</div>';
    } catch (e) {
      const box = document.getElementById('org-records');
      if (box && seq === routeSeq) box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    }
  }
  loadRecords();
  /* 手动整理：目录浏览 + 扫描预览 + 执行 */
  const manualState = { stack: [], sourceCid: '', sourceName: '待整理', items: [], executable: true, guardReason: '' };
  const manualDirs = document.getElementById('manual-dirs');
  const manualResult = document.getElementById('manual-result');
  let manualGen = 0; // 浏览/扫描/执行竞态：换目录后旧扫描结果作废
  function manualPathText() {
    const el = document.getElementById('manual-path');
    if (!el) return;
    el.textContent =
      manualState.stack.length ? manualState.stack.map(x => x.name).join(' / ') : manualState.sourceName;
  }
  async function manualBrowse(cid, name, push) {
    const gen = ++manualGen;
    manualState.items = []; // 换目录作废旧扫描勾选
    manualDirs.innerHTML = loading('正在读取目录…');
    try {
      const data = await api('/api/organize/manual/browse?cid=' + encodeURIComponent(cid));
      if (seq !== routeSeq || gen !== manualGen) return null;
      if (push) manualState.stack.push({ cid: data.cid, name });
      manualState.sourceCid = data.cid;
      manualState.sourceName = name;
      if (!manualState.stack.length) manualState.stack = [{ cid: data.cid, name }];
      manualPathText();
      const dirs = data.entries.filter(e => e.isDir);
      const files = data.entries.filter(e => !e.isDir);
      manualDirs.innerHTML = (dirs.length
        ? '<div class="plan-lines">' + dirs.map(e =>
            '<button class="ghost-btn manual-dir" data-cid="' + esc(e.id) + '" data-name="' + esc(e.name) + '" style="margin:0 8px 8px 0">📁 ' + esc(e.name) + (e.tag ? '（' + esc(e.tag) + '）' : '') + '</button>').join('') + '</div>'
        : '<div class="muted">当前目录下没有子文件夹。</div>')
        + (files.length ? '<div class="muted" style="margin-top:6px">文件 ' + files.length + ' 个：' + files.slice(0, 8).map(e => esc(e.name)).join('、') + (files.length > 8 ? '…' : '') + '</div>' : '');
      manualDirs.querySelectorAll('.manual-dir').forEach(btn => btn.addEventListener('click', () =>
        manualBrowse(btn.dataset.cid, btn.dataset.name, true)));
      return data;
    } catch (e) {
      if (seq === routeSeq && gen === manualGen) {
        manualDirs.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
      }
      return null;
    }
  }
  document.getElementById('manual-up')?.addEventListener('click', () => {
    if (manualState.stack.length <= 1) { toast('已在最上层'); return; }
    manualState.stack.pop();
    const top = manualState.stack[manualState.stack.length - 1];
    manualState.stack.pop();
    manualBrowse(top.cid, top.name, true);
  });
  document.getElementById('manual-root')?.addEventListener('click', () => {
    manualState.stack = [];
    manualBrowse('0', '网盘根目录', true);
  });
  document.getElementById('manual-default')?.addEventListener('click', async ev => {
    await runBusy(ev.currentTarget, async () => {
      const data = await api('/api/organize/manual/browse?cid=0').catch(() => null);
      if (seq !== routeSeq) return;
      manualState.stack = [];
      if (data && data.defaultSourceCid) manualBrowse(data.defaultSourceCid, data.defaultSourceName || '待整理', true);
      else toast('待整理目录尚未创建，先从根目录逐级选择');
    });
  });
  document.getElementById('manual-scan')?.addEventListener('click', async ev => {
    const gen = ++manualGen;
    const scanCid = manualState.sourceCid;
    manualResult.innerHTML = loading('正在扫描源目录并匹配 TMDB…');
    ev.currentTarget.disabled = true;
    try {
      const data = await api('/api/organize/manual/scan', postJson({ cid: scanCid }));
      if (seq !== routeSeq || gen !== manualGen) return;
      manualState.items = data.items || [];
      manualState.executable = data.executable;
      manualState.guardReason = data.guardReason || '';
      if (!manualState.items.length) {
        manualResult.innerHTML = '<div class="empty">源目录顶层没有可整理的文件夹/视频（系统订阅目录与媒体库已跳过）。</div>';
        return;
      }
      manualResult.innerHTML = (data.executable ? '' : '<div class="empty">⚠ ' + esc(data.guardReason) + '（可预览，不能执行）</div>')
        + manualState.items.map((it, i) => `
        <div class="plan-item">
          <div class="plan-head">
            <label><input type="checkbox" class="manual-check" data-i="${i}" ${it.selected ? 'checked' : ''}> <strong>${esc(it.entryName)}</strong></label>
            <span class="status ${it.confidence === 'high' ? 'done' : 'needs_review'}">${it.confidence === 'high' ? '高置信' : it.confidence === 'medium' ? '中置信·请核对' : '低置信·默认不执行'}</span>
            <span class="muted">${it.videoCount} 个视频${it.episodes && it.episodes.length ? ' · ' + esc(it.episodes.join('、')) : ''}${it.alreadyInLibrary ? ' · 已入库 STRM ' + it.alreadyInLibrary + ' 个' : ''}</span>
          </div>
          <div class="plan-lines">解析：${esc(it.parsedTitle)}${it.parsedYear ? ' (' + it.parsedYear + ')' : ''}
            → 匹配：${it.match ? esc(it.match.title) + (it.match.year ? ' (' + it.match.year + ')' : '') + ' · ' + (it.match.mediaType === 'tv' ? '剧集' : '电影') : '未匹配'}
            <span class="muted">（${esc(it.reason || '')}）</span><br>
            <label>TMDB 编号 <input class="manual-tmdb" data-i="${i}" type="number" min="1" value="${it.match ? it.match.tmdbId : ''}" style="width:110px"></label>
            <label>类型 <select class="manual-type" data-i="${i}">
              <option value="movie" ${it.match && it.match.mediaType === 'movie' ? 'selected' : ''}>电影</option>
              <option value="tv" ${it.match && it.match.mediaType === 'tv' ? 'selected' : ''}>剧集</option>
            </select></label>
            <div class="muted">${(it.fileNames || []).map(esc).join('<br>')}</div>
          </div>
        </div>`).join('');
    } catch (e) {
      if (seq === routeSeq && gen === manualGen) manualResult.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    } finally {
      const btn = document.getElementById('manual-scan');
      if (btn) btn.disabled = false;
    }
  });
  document.getElementById('manual-run')?.addEventListener('click', async ev => {
    const picked = [];
    manualResult.querySelectorAll('.manual-check:checked').forEach(box => {
      const i = Number(box.dataset.i);
      const it = manualState.items[i];
      if (!it) return;
      picked.push({
        entryId: it.entryId, entryName: it.entryName,
        tmdbId: Number(manualResult.querySelector('.manual-tmdb[data-i="' + i + '"]').value),
        mediaType: manualResult.querySelector('.manual-type[data-i="' + i + '"]').value
      });
    });
    if (!picked.length) { toast('先扫描预览并勾选要整理的条目'); return; }
    if (!manualState.executable) { toast(manualState.guardReason || '当前源目录不能执行整理'); return; }
    if (!confirm('确认整理选中的 ' + picked.length + ' 项？文件将移动到媒体库（只移动不删除）并生成 STRM。')) return;
    const gen = ++manualGen;
    manualResult.innerHTML = loading('正在执行手动整理…');
    ev.currentTarget.disabled = true;
    try {
      const data = await api('/api/organize/manual/run', postJson({
        sourceCid: manualState.sourceCid, items: picked, origin: location.origin
      }));
      if (seq !== routeSeq || gen !== manualGen) return;
      manualResult.innerHTML = '<div class="plan-lines">' + data.results.map(r =>
        esc(r.entryName || '') + (r.title ? ' → 《' + esc(r.title) + '》' : '') + '：' + esc(r.result)
        + (r.strm != null ? '（STRM ' + r.strm + ' 个）' : '') + (r.reason ? '（' + esc(r.reason) + '）' : '')).join('<br>') + '</div>';
      toast('手动整理执行完毕');
      loadRecords();
    } catch (e) {
      if (seq === routeSeq && gen === manualGen) manualResult.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    } finally {
      const btn = document.getElementById('manual-run');
      if (btn) btn.disabled = false;
    }
  });
  (async () => {
    const data = await api('/api/organize/manual/browse?cid=0').catch(() => null);
    if (seq !== routeSeq) return;
    if (data && data.defaultSourceCid) manualBrowse(data.defaultSourceCid, data.defaultSourceName || '待整理', true);
    else manualBrowse('0', '网盘根目录', true);
  })();
}


/* ---------------- 日志（后台） ---------------- */
const LOG_MODULES = [['all', '全部模块'], ['system', '系统'], ['search', '搜索'], ['transfer', '转存'],
  ['organize', '整理'], ['wash', '洗版'], ['strm', 'STRM'], ['subtitle', '字幕'], ['metadata', '海报/NFO'],
  ['pan115', '115'], ['tmdb', 'TMDB'], ['subscription', '订阅'], ['plugin', '插件'], ['catalog', '资源采集']];
const LOG_LEVELS = [['all', '全部级别'], ['info', '信息'], ['warn', '警告'], ['error', '错误'], ['debug', '调试']];
let logTimer = null;

/* ---------------- 插件中心（资源搜索插件） ---------------- */
const PLUGIN_PERM_TEXT = { resource: '资源搜索', network: '网络请求', config: '插件配置', action: '工具动作', pan115: '115 网盘', schedule: '定时任务' };
function pluginConfigFieldHtml(p, f) {
  const v = p.config[f.key] === undefined ? f.default : p.config[f.key];
  const id = 'pcfg-' + p.id + '-' + f.key;
  let input;
  if (f.type === 'boolean') {
    input = `<label class="plugin-check"><input type="checkbox" id="${id}" data-pcfg="${esc(f.key)}" data-ptype="boolean" ${v ? 'checked' : ''}> ${esc(f.label)}</label>`;
    return `<div class="field check-field">${input}${f.help ? `<div class="hint">${esc(f.help)}</div>` : ''}</div>`;
  }
  if (f.type === 'textarea') {
    input = `<textarea id="${id}" rows="5" spellcheck="false" data-pcfg="${esc(f.key)}" data-ptype="textarea">${esc(v == null ? '' : v)}</textarea>`;
  } else if (f.type === 'select') {
    input = `<select id="${id}" data-pcfg="${esc(f.key)}" data-ptype="select">${(f.options || []).map(o =>
      `<option value="${esc(o)}" ${String(v) === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  } else {
    const type = f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : 'text';
    input = `<input id="${id}" type="${type}" data-pcfg="${esc(f.key)}" data-ptype="${esc(f.type)}" value="${esc(v == null ? '' : v)}" autocomplete="off">`;
  }
  return `<div class="field"><label for="${id}">${esc(f.label)}</label>${input}${f.help ? `<div class="hint">${esc(f.help)}</div>` : ''}</div>`;
}
/* 插件开发文档：后端读 PLUGIN.md 返回 Markdown，前端安全渲染（先转义再套样式） */
function mdInline(t) {
  return esc(t)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}
function renderMarkdown(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const isTableSep = l => /^\s*\|?[\s:|-]+\|?\s*$/.test(l) && l.includes('-');
  const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const buf = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      out.push('<div class="doc-code"><button type="button" class="doc-copy" data-doc-copy>复制</button><pre><code>' + esc(buf.join('\n')) + '</code></pre></div>');
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) { const lv = Math.min(h[1].length + 1, 5); out.push('<h' + lv + '>' + mdInline(h[2]) + '</h' + lv + '>'); i++; continue; }
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line); i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      out.push('<div class="doc-table-wrap"><table class="doc-table"><thead><tr>' + head.map(c => '<th>' + mdInline(c) + '</th>').join('')
        + '</tr></thead><tbody>' + rows.map(r => '<tr>' + r.map(c => '<td>' + mdInline(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>');
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*[-*]\s+/, ''));
      out.push('<ul>' + items.map(x => '<li>' + mdInline(x) + '</li>').join('') + '</ul>');
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*\d+\.\s+/, ''));
      out.push('<ol>' + items.map(x => '<li>' + mdInline(x) + '</li>').join('') + '</ol>');
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*[-*]\s|\s*\d+\.\s)/.test(lines[i])
      && !(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))) para.push(lines[i++].trim());
    out.push('<p>' + mdInline(para.join('')) + '</p>');
  }
  return out.join('\n');
}
async function renderPlugins() {
  const seq = routeSeq;
  clearInterval(heroTimer);
  clearInterval(logTimer);
  app.innerHTML = `<h2 class="section-title">插件</h2>
    <p class="muted plugin-intro">插件分两类：资源搜索插件在详情页搜资源与订阅自动查找时并发调用；工具插件在设置弹窗里提供动作按钮（如清空回收站）。只安装可信来源的插件。</p>
    <div class="plugin-toolbar">
      <h3>全部插件</h3>
      <button type="button" class="ghost-btn" id="plugin-refresh">刷新</button>
    </div>
    <div id="plugin-cards">${loading('正在加载插件…')}</div>
    <div class="panel plugin-install">
      <h3>手动安装</h3>
      <div class="plugin-install-row">
        <label class="ghost-btn plugin-upload">上传 zip 安装<input type="file" id="plugin-zip" accept=".zip,application/zip" hidden></label>
        <input id="plugin-url" placeholder="或填 https 插件包地址">
        <button class="primary-btn" id="plugin-url-btn">从地址安装</button>
      </div>
    </div>
    <div class="panel plugin-doc">
      <div class="plugin-doc-head">
        <h3>开发文档</h3>
        <button type="button" class="ghost-btn" id="plugin-doc-toggle">展开</button>
      </div>
      <div id="plugin-doc-body" class="doc-body hidden"></div>
    </div>
    <div id="plugin-modal" class="modal hidden">
      <div class="modal-card plugin-modal-card">
        <div id="plugin-modal-body"></div>

      </div>
    </div>`;
  const cardsBox = document.getElementById('plugin-cards');
  const modal = document.getElementById('plugin-modal');
  const modalBody = document.getElementById('plugin-modal-body');
  let installed = [];
  let online = [];
  let installedLoaded = false;
  let onlineLoaded = false;
  let installedError = '';
  let onlineError = '';
  let appVersion = '';

  function closeModal() { modal.classList.add('hidden'); modalBody.innerHTML = ''; }
  modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });

  /* 插件设置弹窗：点卡片/设置按钮打开，安装后自动弹出 */
  function openPluginSettings(p) {
    if (!p) return;
    modalBody.innerHTML = `
      <div class="plugin-head">
        <div class="plugin-title">
          <strong>${esc(p.name)}</strong>
          <span class="plugin-ver">v${esc(p.version || '-')}</span>
          ${p.author ? `<span class="muted">${esc(p.author)}</span>` : ''}
          <span class="plugin-state ${p.error ? 'bad' : p.enabled ? 'on' : ''}">${p.error ? '加载失败' : p.enabled ? '已启用' : '已禁用'}</span>
        </div>
        <label class="plugin-switch" title="启用/禁用">
          <input type="checkbox" data-modal-toggle ${p.enabled ? 'checked' : ''}>
          <span></span>
        </label>
      </div>
      ${p.description ? `<p class="muted plugin-desc">${esc(p.description)}</p>` : ''}
      <div class="plugin-meta">
        ${(p.permissions || []).map(x => `<span class="tag">${esc(PLUGIN_PERM_TEXT[x] || x)}</span>`).join('')}
        ${p.homepage ? `<a href="${esc(p.homepage)}" target="_blank" rel="noopener noreferrer">主页</a>` : ''}
      </div>
      ${p.error ? `<p class="plugin-error">${esc(p.error)}</p>` : ''}
      ${(p.configSchema || []).length ? `
        <div class="plugin-config">
          ${p.configSchema.map(f => pluginConfigFieldHtml(p, f)).join('')}
        </div>` : '<p class="muted plugin-desc">这个插件没有可配置项。</p>'}
      ${(p.actions || []).length ? `
        <div class="plugin-tool-actions">
          <h4>工具</h4>
          <div class="row plugin-action-btns">
            ${p.actions.map(a => `<button type="button" class="${a.danger ? 'danger-btn' : 'primary-btn'}" data-plugin-action="${esc(a.id)}" title="${esc(a.description || '')}">${esc(a.label)}</button>`).join('')}
          </div>
          <div class="plugin-action-result hidden" data-action-result></div>
        </div>` : (p.enabled ? '' : '<p class="muted plugin-desc">启用插件后，这里会显示它的工具按钮（如果有）。</p>')}
      <div class="row plugin-modal-actions">
        <button class="primary-btn" data-modal-save>保存配置</button>
        <button class="ghost-btn" data-modal-close>关闭</button>
        <button class="ghost-btn danger-text" data-modal-uninstall>卸载</button>
      </div>`;
    modal.classList.remove('hidden');
    modalBody.querySelector('[data-modal-close]')?.addEventListener('click', closeModal);
    modalBody.querySelector('[data-modal-toggle]')?.addEventListener('change', async e => {
      const on = e.target.checked;
      e.target.disabled = true;
      try {
        const j = await api('/api/plugins/' + p.id + '/' + (on ? 'enable' : 'disable'), { method: 'POST' });
        if (seq !== routeSeq) return;
        toast(on ? '插件已启用' : '插件已禁用');
        await loadAll();
        if (seq === routeSeq) openPluginSettings(installed.find(x => x.id === p.id) || j.plugin);
      } catch (err) { toast(err.message); e.target.checked = !on; e.target.disabled = false; }
    });
    modalBody.querySelector('[data-modal-save]')?.addEventListener('click', async e => {
      const config = {};
      modalBody.querySelectorAll('[data-pcfg]').forEach(el => {
        config[el.dataset.pcfg] = el.dataset.ptype === 'boolean' ? el.checked
          : el.dataset.ptype === 'number' ? Number(el.value) : el.value;
      });
      e.target.disabled = true;
      try {
        await api('/api/plugins/' + p.id + '/config', postJson({ config }));
        toast('插件配置已保存');
        closeModal();
        loadAll();
      } catch (err) { toast(err.message); e.target.disabled = false; }
    });
    modalBody.querySelectorAll('[data-plugin-action]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const action = (p.actions || []).find(a => a.id === btn.dataset.pluginAction);
        if (!action) return;
        if (action.confirm && !confirm(action.confirm)) return;
        const resultBox = modalBody.querySelector('[data-action-result]');
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = '执行中…';
        if (resultBox) { resultBox.classList.remove('hidden'); resultBox.textContent = '正在执行「' + action.label + '」…'; }
        try {
          const j = await api('/api/plugins/' + p.id + '/action/' + encodeURIComponent(action.id), postJson({ params: {} }));
          const r = j.result || {};
          const text = typeof r === 'string' ? r : (r.message || JSON.stringify(r, null, 2));
          if (resultBox) resultBox.textContent = text;
          toast(action.label + '完成');
        } catch (err) {
          if (resultBox) resultBox.textContent = '执行失败：' + err.message;
          toast(err.message);
        }
        btn.disabled = false;
        btn.textContent = label;
      });
    });
    modalBody.querySelector('[data-modal-uninstall]')?.addEventListener('click', async ev => {
      if (!confirm('卸载这个插件？插件文件和它的配置都会删除。')) return;
      await runBusy(ev.currentTarget, async () => {
        await api('/api/plugins/' + p.id, { method: 'DELETE' });
        if (seq !== routeSeq) return;
        toast('插件已卸载');
        closeModal();
        loadAll();
      });
    });
  }

  /* 在线与已安装按 id 合并：一插件一张卡 */
  function mergedPlugins() {
    const byId = new Map();
    for (const p of online) byId.set(p.id, { online: p, local: null });
    for (const p of installed) {
      const cur = byId.get(p.id);
      if (cur) cur.local = p;
      else byId.set(p.id, { online: null, local: p });
    }
    return [...byId.values()];
  }

  function pluginCardHtml(item) {
    const local = item.local;
    const remote = item.online;
    const p = local || remote;
    const upgradable = !!(local && remote && remote.upgradable);
    const state = local
      ? (local.error ? '<span class="plugin-state bad">加载失败</span>'
        : `<span class="plugin-state ${local.enabled ? 'on' : ''}">${local.enabled ? '已启用' : '已禁用'}</span>`)
      : '<span class="plugin-state">未安装</span>';
    const upgradeBadge = upgradable ? `<span class="plugin-state upgrade">可升级 v${esc(remote.version)}</span>` : '';
    // 主程序版本不足：卡片直接提示先一键更新主程序（后端安装/启用也会拦截并写日志）
    const minApp = (remote && remote.minAppVersion) || (local && local.minAppVersion) || '';
    const incompatible = (remote && remote.appCompatible === false) || (local && local.appCompatible === false);
    const compatBadge = incompatible ? `<span class="plugin-state bad">需主程序 v${esc(minApp || '新版')}</span>` : '';
    const perms = local ? (local.permissions || []) : (remote.permissions || ['resource']);
    return `
      <article class="plugin-card ${local ? 'plugin-card-click' : ''}" data-plugin-card="${esc(p.id)}" ${local ? 'title="点击打开设置"' : ''}>
        <div class="plugin-card-top">
          <div class="plugin-icon" aria-hidden="true">${esc((p.name || '?').trim().charAt(0).toUpperCase())}</div>
          <div class="plugin-card-heading">
            <div class="plugin-title">
              <strong>${esc(p.name)}</strong>
              <span class="plugin-ver">v${esc(p.version || '-')}</span>
            </div>
            <div class="plugin-card-sub">${p.author ? `<span>${esc(p.author)}</span>` : ''}${state}${upgradeBadge}${compatBadge}</div>
          </div>
          ${local ? `<label class="plugin-switch" title="启用/禁用">
            <input type="checkbox" data-plugin-toggle ${local.enabled ? 'checked' : ''}>
            <span></span>
          </label>` : ''}
        </div>
        ${p.description ? `<p class="muted plugin-desc">${esc(p.description)}</p>` : ''}
        <div class="plugin-meta">
          ${perms.map(x => `<span class="tag">${esc(PLUGIN_PERM_TEXT[x] || x)}</span>`).join('')}
        </div>
        ${local && local.error ? `<p class="plugin-error">${esc(local.error)}</p>` : ''}
        ${incompatible && !(local && local.error) ? `<p class="plugin-error">请先一键更新主程序（当前 v${esc(appVersion || '-')}），再安装/更新插件。</p>` : ''}
        <div class="plugin-card-actions">
          ${local ? '<button type="button" class="ghost-btn" data-plugin-settings>设置</button>' : ''}
          ${!local && !incompatible ? '<button type="button" class="primary-btn" data-plugin-install>安装</button>' : ''}
          ${upgradable && !incompatible ? `<button type="button" class="primary-btn" data-plugin-install>升级到 v${esc(remote.version)}</button>` : ''}
          ${incompatible && (!local || upgradable) ? '<button type="button" class="primary-btn" data-plugin-need-update>先更新主程序</button>' : ''}
        </div>
      </article>`;
  }

  function renderCards() {
    if (seq !== routeSeq) return;
    if (!installedLoaded && !onlineLoaded) return;
    const items = mergedPlugins();
    const notices = [];
    if (onlineError) notices.push('在线插件加载失败：' + onlineError);
    if (installedError) notices.push(installedError);
    const noticeHtml = notices.map(x => `<div class="plugin-notice">${esc(x)}</div>`).join('');
    if (!items.length) {
      cardsBox.innerHTML = noticeHtml + (installedLoaded && onlineLoaded
        ? '<div class="empty">还没有插件，可手动上传 zip 安装。</div>'
        : loading('正在加载插件…'));
      return;
    }
    cardsBox.innerHTML = noticeHtml + '<div class="plugin-grid">' + items.map(pluginCardHtml).join('') + '</div>';
    cardsBox.querySelectorAll('[data-plugin-card]').forEach(card => {
      const pid = card.dataset.pluginCard;
      const local = installed.find(x => x.id === pid);
      if (local) card.addEventListener('click', e => {
        if (e.target.closest('.plugin-switch,button')) return;
        openPluginSettings(local);
      });
      const settingsBtn = card.querySelector('[data-plugin-settings]');
      if (settingsBtn) settingsBtn.addEventListener('click', () => openPluginSettings(local));
      const toggle = card.querySelector('[data-plugin-toggle]');
      if (toggle) toggle.addEventListener('change', async e => {
        const on = e.target.checked;
        e.target.disabled = true;
        try {
          await api('/api/plugins/' + pid + '/' + (on ? 'enable' : 'disable'), { method: 'POST' });
          toast(on ? '插件已启用' : '插件已禁用');
        } catch (err) { toast(err.message); }
        loadAll();
      });
      const needUpdateBtn = card.querySelector('[data-plugin-need-update]');
      if (needUpdateBtn) needUpdateBtn.addEventListener('click', () => {
        toast('请先一键更新主程序，再安装/更新插件');
        location.hash = '#/settings/update';
      });
      const installBtn = card.querySelector('[data-plugin-install]');
      if (installBtn) installBtn.addEventListener('click', async () => {
        const label = installBtn.textContent;
        installBtn.disabled = true;
        installBtn.textContent = local ? '升级中…' : '安装中…';
        try {
          const j = await api('/api/plugins/install-online', postJson({ id: pid }));
          if (seq !== routeSeq) return;
          toast('插件「' + j.plugin.name + '」已' + (local ? '升级' : '安装'));
          await loadAll();
          if (seq === routeSeq) openPluginSettings(installed.find(x => x.id === pid) || j.plugin);
        } catch (err) { toast(err.message); installBtn.disabled = false; installBtn.textContent = label; }
      });
    });
  }

  let loadGen = 0;
  async function loadAll() {
    const gen = ++loadGen;
    const [localResult, onlineResult] = await Promise.allSettled([
      api('/api/plugins'),
      api('/api/plugins/online?t=' + Date.now())
    ]);
    if (seq !== routeSeq || gen !== loadGen) return;
    installedLoaded = true;
    onlineLoaded = true;
    if (localResult.status === 'fulfilled') { installed = localResult.value.list || []; appVersion = localResult.value.appVersion || appVersion; installedError = ''; }
    else installedError = localResult.reason.message;
    if (onlineResult.status === 'fulfilled') { online = onlineResult.value.list || []; onlineError = ''; }
    else onlineError = onlineResult.reason.message;
    renderCards();
  }
  document.getElementById('plugin-refresh')?.addEventListener('click', async ev => {
    await runBusy(ev.currentTarget, async () => {
      cardsBox.innerHTML = loading('正在加载插件…');
      installedLoaded = false;
      onlineLoaded = false;
      await loadAll();
    });
  });

  document.getElementById('plugin-zip')?.addEventListener('change', async e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { toast('安装包过大（上限 10MB）'); e.target.value = ''; return; }
    toast('正在安装插件…');
    try {
      const buf = await file.arrayBuffer();
      const r = await fetch('/api/plugins/install-zip', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: buf });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('安装失败 ' + r.status));
      if (seq !== routeSeq) return;
      toast('插件「' + j.plugin.name + '」已安装');
      await loadAll();
      if (seq === routeSeq) openPluginSettings(installed.find(x => x.id === j.plugin.id) || j.plugin);
    } catch (err) { toast(err.message); }
    e.target.value = '';
  });
  document.getElementById('plugin-url-btn')?.addEventListener('click', async e => {
    const url = document.getElementById('plugin-url').value.trim();
    if (!url) { toast('先填插件包地址'); return; }
    e.target.disabled = true;
    try {
      const j = await api('/api/plugins/install-url', postJson({ url }));
      toast('插件「' + j.plugin.name + '」已安装');
      document.getElementById('plugin-url').value = '';
      await loadAll();
      openPluginSettings(installed.find(x => x.id === j.plugin.id) || j.plugin);
    } catch (err) { toast(err.message); }
    e.target.disabled = false;
  });
  const docToggle = document.getElementById('plugin-doc-toggle');
  const docBody = document.getElementById('plugin-doc-body');
  let docLoaded = false;
  docToggle?.addEventListener('click', async () => {
    const opening = docBody.classList.contains('hidden');
    docBody.classList.toggle('hidden', !opening);
    docToggle.textContent = opening ? '收起' : '展开';
    if (!opening || docLoaded) return;
    docBody.innerHTML = loading('正在加载开发文档…');
    try {
      const data = await api('/api/plugins/doc');
      if (seq !== routeSeq) return;
      docBody.innerHTML = renderMarkdown(data.markdown);
      docLoaded = true;
      docBody.querySelectorAll('[data-doc-copy]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const code = btn.parentElement.querySelector('code');
          const ok = await copyText(code ? code.textContent : '');
          btn.textContent = ok ? '已复制' : '复制失败';
          setTimeout(() => { btn.textContent = '复制'; }, 1600);
        });
      });
    } catch (e) {
      if (seq === routeSeq) docBody.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    }
  });
  loadAll();
}

async function renderLogs() {
  const seq = routeSeq;
  clearInterval(heroTimer);
  clearInterval(logTimer);
  if (!authed) { app.innerHTML = '<div class="empty locked">🔒 日志属于后台功能，请先登录。</div>'; openLogin(); return; }
  app.innerHTML = `<h2 class="section-title">日志</h2>
    <div class="panel log-panel">
      <div class="log-toolbar">
        <select id="log-level">${LOG_LEVELS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>
        <select id="log-module">${LOG_MODULES.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>
        <input id="log-q" placeholder="关键词搜索（如片名、失败）">
        <label class="chan-on"><input type="checkbox" id="log-auto" checked> 自动刷新</label>
        <button class="ghost-btn" id="log-refresh">刷新</button>
        <button class="ghost-btn" id="log-export">导出</button>
        <button class="ghost-btn" id="log-clear">清空</button>
      </div>
      <p class="muted" id="log-meta">加载中…</p>
      <div id="log-list">${loading()}</div>
      <div class="row" style="justify-content:center;margin-top:12px">
        <button class="ghost-btn hidden" id="log-more">加载更多</button>
      </div>
    </div>`;
  const levelText = { debug: '调试', info: '信息', warn: '警告', error: '错误' };
  const moduleText = Object.fromEntries(LOG_MODULES);
  let entries = [], total = 0, hasMore = false, lastId = 0;
  const filters = () => ({
    level: document.getElementById('log-level').value,
    mod: document.getElementById('log-module').value,
    q: document.getElementById('log-q').value.trim()
  });
  const logUrl = extra => {
    const f = filters();
    return '/api/logs?level=' + f.level + '&module=' + f.mod + '&q=' + encodeURIComponent(f.q) + extra;
  };
  function render() {
    const box = document.getElementById('log-list');
    if (!box) return;
    const meta = document.getElementById('log-meta');
    if (meta) meta.textContent =
      '共 ' + total + ' 条，已显示 ' + entries.length + ' 条，最新在上。点击一行展开详情。';
    const moreBtn = document.getElementById('log-more');
    if (moreBtn) moreBtn.classList.toggle('hidden', !hasMore);
    box.innerHTML = entries.length ? entries.map(e => `
        <div class="log-row ${esc(e.level)}" data-id="${e.id}">
          <span class="log-time">${new Date(e.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</span>
          <span class="log-level ${esc(e.level)}">${levelText[e.level] || esc(e.level)}</span>
          <span class="log-module">${esc(moduleText[e.module] || e.module)}</span>
          <span class="log-msg">${esc(e.msg)}</span>
          ${e.detail ? '<pre class="log-detail hidden">' + esc(JSON.stringify(e.detail, null, 2)) + '</pre>' : ''}
        </div>`).join('')
      : '<div class="empty">没有符合条件的日志。</div>';
    box.querySelectorAll('.log-row').forEach(row => row.addEventListener('click', () => {
      const d = row.querySelector('.log-detail');
      if (d) d.classList.toggle('hidden');
    }));
  }
  let logGen = 0; // 筛选/翻页/自动刷新竞态：只认最后一次请求
  let logBusy = false;
  const staleLog = gen => seq !== routeSeq || gen !== logGen || location.hash !== '#/logs';
  async function load() { // 全量刷新：只拉最新一页
    if (location.hash !== '#/logs') { clearTimeout(logTimer); return; }
    const gen = ++logGen;
    try {
      const data = await api(logUrl('&limit=200'));
      if (staleLog(gen)) return;
      entries = data.list; total = data.total; hasMore = data.hasMore; lastId = data.lastId;
      render();
    } catch (e) {
      if (staleLog(gen)) return;
      const box = document.getElementById('log-list');
      if (box) box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    }
  }
  async function loadNewer() { // 自动刷新：只拉比当前更新的，拼到顶部；无新条目不整表重渲染
    if (location.hash !== '#/logs' || seq !== routeSeq) { clearTimeout(logTimer); return; }
    if (!lastId) return load();
    if (logBusy) return;
    logBusy = true;
    const gen = logGen;
    try {
      const data = await api(logUrl('&limit=200&sinceId=' + lastId));
      if (staleLog(gen)) return;
      const seen = new Set(entries.map(e => e.id));
      const fresh = (data.list || []).filter(e => !seen.has(e.id));
      const changed = fresh.length > 0 || data.total !== total;
      if (fresh.length) entries = fresh.concat(entries);
      total = data.total; lastId = data.lastId;
      if (changed) render();
      else {
        const meta = document.getElementById('log-meta');
        if (meta) meta.textContent = '共 ' + total + ' 条，已显示 ' + entries.length + ' 条，最新在上。点击一行展开详情。';
      }
    } catch { /* 自动刷新失败静默，下轮重试 */ }
    finally { logBusy = false; }
  }
  async function loadMore() {
    if (!entries.length || logBusy) return;
    logBusy = true;
    const gen = logGen;
    const btn = document.getElementById('log-more');
    if (btn) { btn.disabled = true; btn.textContent = '加载中…'; }
    try {
      const data = await api(logUrl('&limit=200&beforeId=' + entries[entries.length - 1].id));
      if (staleLog(gen)) return;
      const seen = new Set(entries.map(e => e.id));
      entries = entries.concat((data.list || []).filter(e => !seen.has(e.id)));
      total = data.total; hasMore = data.hasMore;
      render();
    } catch (e) { if (!staleLog(gen)) toast(e.message); }
    finally {
      logBusy = false;
      const b = document.getElementById('log-more');
      if (b) { b.disabled = false; b.textContent = '加载更多'; }
    }
  }
  // 自动刷新串行调度：上一轮结束才排下一轮，离开页面即停
  function scheduleLogAuto() {
    clearTimeout(logTimer);
    logTimer = setTimeout(async () => {
      if (seq !== routeSeq || location.hash !== '#/logs') return;
      const auto = document.getElementById('log-auto');
      if (!auto || !auto.checked) return;
      await loadNewer();
      scheduleLogAuto();
    }, 3000);
  }
  document.getElementById('log-more')?.addEventListener('click', loadMore);
  const reload = () => load();
  document.getElementById('log-level')?.addEventListener('change', reload);
  document.getElementById('log-module')?.addEventListener('change', reload);
  let qTimer = null;
  document.getElementById('log-q')?.addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(load, 400); });
  document.getElementById('log-refresh')?.addEventListener('click', load);
  document.getElementById('log-auto')?.addEventListener('change', e => {
    clearTimeout(logTimer);
    if (e.target.checked) scheduleLogAuto();
  });
  document.getElementById('log-export')?.addEventListener('click', () => {
    const level = document.getElementById('log-level').value;
    const mod = document.getElementById('log-module').value;
    const q = document.getElementById('log-q').value.trim();
    window.open('/api/logs/export?level=' + level + '&module=' + mod + '&q=' + encodeURIComponent(q), '_blank');
  });
  document.getElementById('log-clear')?.addEventListener('click', async ev => {
    if (!confirm('清空全部日志？')) return;
    await runBusy(ev.currentTarget, async () => {
      await api('/api/logs/clear', { method: 'POST' });
      if (seq !== routeSeq) return;
      toast('日志已清空');
      entries = []; total = 0; lastId = 0; hasMore = false;
      load();
    });
  });
  load();
  scheduleLogAuto();
}

/* ---------------- 设置（后台）：分组 Tab 配置 ---------------- */
const SETTING_TABS = [
  ['basic', '基本'], ['tmdb', 'TMDB'], ['search', '资源搜索'], ['pan115', '115 网盘'], ['dirs', '网盘目录'],
  ['organize', '整理分类'], ['wash', '洗版'], ['strm', 'STRM 播放'], ['subtitle', '字幕'], ['network', '网络通知'], ['update', '更新']
];
let settingsGen = 0;
async function renderSettings(initialTab) {
  const seq = routeSeq;
  const gen = ++settingsGen;
  const staleSettings = () => seq !== routeSeq || gen !== settingsGen;
  clearInterval(heroTimer);
  if (!authed) { app.innerHTML = '<div class="empty locked">🔒 设置属于后台功能，请先登录。</div>'; openLogin(); return; }
  app.innerHTML = '<h2 class="section-title">设置</h2>' + loading();
  let qrPoll = null;
  try {
    const { settings: s, appVersion } = await api('/api/settings');
    if (staleSettings()) return;
    const { apps, defaultApp } = await api('/api/pan115/qr/apps');
    if (staleSettings()) return;
    const F = {
      text: (id, label, val, hint, ph) => `<div class="field"><label>${label}</label><input id="${id}" value="${esc(val == null ? '' : val)}" placeholder="${esc(ph || '')}">${hint ? `<div class="hint">${hint}</div>` : ''}</div>`,
      num: (id, label, val, hint) => `<div class="field"><label>${label}</label><input id="${id}" type="number" value="${esc(val == null ? '' : val)}">${hint ? `<div class="hint">${hint}</div>` : ''}</div>`,
      pass: (id, label, hint) => `<div class="field"><label>${label}</label><input id="${id}" type="password" autocomplete="off" placeholder="留空不修改">${hint ? `<div class="hint">${hint}</div>` : ''}</div>`,
      check: (id, label, on, hint) => `<div class="field check-field"><label><input type="checkbox" id="${id}" ${on ? 'checked' : ''}> ${label}</label>${hint ? `<div class="hint">${hint}</div>` : ''}</div>`,
      select: (id, label, val, opts, hint) => `<div class="field"><label>${label}</label><select id="${id}">${opts.map(([v, t]) => `<option value="${v}" ${String(val) === v ? 'selected' : ''}>${t}</option>`).join('')}</select>${hint ? `<div class="hint">${hint}</div>` : ''}</div>`,
      area: (id, label, val, rows, hint) => `<div class="field full"><label>${label}</label><textarea id="${id}" rows="${rows}" spellcheck="false">${esc(val || '')}</textarea>${hint ? `<div class="hint">${hint}</div>` : ''}</div>`
    };
    const fmtTime = ts => ts ? new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
    const accountsHtml = (s.pan115Accounts || []).map(a => `
      <div class="acct-item">
        <div class="acct-main">
          <strong>${esc(a.label)}</strong>
          ${a.userName ? `<span class="muted">${esc(a.userName)}</span>` : ''}
          ${a.online === true ? '<span class="badge done">在线</span>'
            : a.online === false ? '<span class="badge off">已失效</span>'
            : '<span class="badge">未验证</span>'}
          <div class="muted" style="font-size:12.5px">
            登录 ${fmtTime(a.createdAt)}${a.lastSeenAt ? ' · 最近验证 ' + fmtTime(a.lastSeenAt) : ''}
          </div>
        </div>
        <div class="res-actions">
          <button class="ghost-btn acct-check" data-id="${a.id}">刷新状态</button>
          <button class="ghost-btn acct-relogin" data-id="${a.id}" data-app="${esc(a.app)}">重新登录</button>
          <button class="ghost-btn acct-del" data-id="${a.id}">删除</button>
        </div>
      </div>`).join('') || '<p class="muted">还没有 115 账号，用下方扫码登录添加。</p>';
    const recommendedCategoryYaml = (s.organize && s.organize.recommendedCategoryYaml) || '';
    const dimMeta = {};
    (s.wash.dimensionMeta || []).forEach(d => { dimMeta[d.key] = d; });
    const dimRows = (s.wash.dimensions || []).map((d, i, arr) => {
      const meta = dimMeta[d.key] || { label: d.key, hint: '' };
      return `<div class="dim-row" data-key="${esc(d.key)}">
        <span class="dim-rank">${i + 1}</span>
        <div class="dim-main"><strong>${esc(meta.label)}</strong><div class="hint">${esc(meta.hint)}</div></div>
        <label class="chan-on"><input type="checkbox" class="dim-enabled" ${d.enabled !== false ? 'checked' : ''}> 启用</label>
        <div class="dim-move">
          <button class="ghost-btn dim-up" type="button" ${i === 0 ? 'disabled' : ''} title="提高优先级">↑</button>
          <button class="ghost-btn dim-down" type="button" ${i === arr.length - 1 ? 'disabled' : ''} title="降低优先级">↓</button>
        </div>
      </div>`;
    }).join('');
    app.innerHTML = `<h2 class="section-title">设置</h2>
    <div class="settings-layout">
      <nav class="settings-tabs">${SETTING_TABS.map(([k, t], i) =>
        `<button class="stab ${i === 0 ? 'active' : ''}" data-tab="${k}">${t}</button>`).join('')}
        <button class="stab danger" id="set-reset">恢复默认</button>
      </nav>
      <div class="settings-panels">
      <section class="panel stab-panel" data-panel="basic">
        <h3>基本</h3>
        <div class="form-grid">
          ${F.text('set-site-name', '站名', s.siteName, '显示在顶栏 Logo 与浏览器标题')}
          ${F.check('set-adult', '成人内容过滤', s.adultFilter, '开启后 TMDB 搜索与热门不展示成人条目')}
          ${F.check('set-sec-trending', '找片子页显示「本周热门 Top 10」', s.homeSections.trending)}
          ${F.check('set-sec-movie', '找片子页显示「热门电影」', s.homeSections.movie)}
          ${F.check('set-sec-tv', '找片子页显示「热门剧集」', s.homeSections.tv)}
        </div>
        <div class="form-grid" style="margin-top:8px">
          ${F.pass('set-cur-password', '当前管理员密码（改密码时填）')}
          ${F.pass('set-password', '新管理员密码（至少 8 位）')}
        </div>
        <button class="primary-btn save-tab" data-save="basic">保存基本设置</button>
        <span class="muted">主程序版本 v${esc(appVersion || '-')}，更新在「更新」页</span>
      </section>
      <section class="panel stab-panel hidden" data-panel="tmdb">
        <h3>TMDB</h3>
        <p class="muted">状态：${s.tmdbConfigured ? '已配置' : '未配置'}，API Key 与 Token 填一个即可。</p>
        <div class="form-grid">
          ${F.pass('set-tmdb-key', 'API Key（v3）' + (s.tmdbApiKeySet ? ' · 已设置' : ''))}
          ${F.pass('set-tmdb-token', 'Read Access Token（v4）' + (s.tmdbReadTokenSet ? ' · 已设置' : ''))}
          ${F.select('set-tmdb-mode', '认证方式', s.tmdbAuthMode, [['v3', 'API Key（v3）'], ['v4', 'Bearer Token（v4）']])}
          ${F.text('set-tmdb-lang', '语言', s.tmdbLanguage, '如 zh-CN / zh-TW / en-US')}
          ${F.text('set-tmdb-region', '地区', s.tmdbRegion, '两位大写，如 CN / US，留空不限')}
          ${F.num('set-tmdb-timeout', '请求超时（秒）', s.tmdbTimeoutSec)}
          ${F.text('set-tmdb-base', '服务地址', s.tmdbApiBase, '一般不用改')}
          ${F.text('set-tmdb-img', '图片地址', s.tmdbImageBase, '一般不用改')}
        </div>
        <h3 style="margin-top:26px">资源采集</h3>
        <p class="muted">每天自动采集 TMDB 热门、正在热映、热播剧集与即将上映，存入「资源」库，可直接订阅。</p>
        <div class="form-grid">
          ${F.check('set-catalog-on', '每天自动采集', !s.catalog || s.catalog.enabled !== false)}
          ${F.num('set-catalog-hour', '采集时间（几点，0–23）', s.catalog ? s.catalog.hour : 4)}
          ${F.num('set-catalog-pages', '每榜单采集页数（1–5）', s.catalog ? s.catalog.pages : 2, '每页约 20 部，页数越多库越大')}
        </div>
        <button class="primary-btn save-tab" data-save="tmdb">保存 TMDB 设置</button>
        <button class="ghost-btn" id="catalog-collect" type="button">立即采集</button>
        <span class="muted" id="catalog-collect-result"></span>
      </section>
      <section class="panel stab-panel hidden" data-panel="search">
        <h3>资源搜索</h3>
        <p class="muted">TG 频道搜索已改为插件：到「插件」页在线安装「TG 频道搜索」，旧频道会自动迁移。盘搜在这里配置 API。</p>
        <div class="form-grid">
          ${F.check('set-pansou-on', '启用盘搜', s.pansouEnabled)}
          ${F.text('set-pansou-api', 'PanSou API 地址', s.pansouApiUrl, '本地盘搜服务地址，留空不用盘搜', 'http://127.0.0.1:8888')}
          ${F.num('set-search-timeout', '搜索超时（秒）', s.searchTimeoutSec)}
          ${F.select('set-search-quality', '画质偏好（优先排序）', s.searchQualityPreference,
            [['2160p', '2160p / 4K'], ['1080p', '1080p'], ['720p', '720p'], ['', '不偏好']])}
          ${F.num('set-search-minsize', '最小体积过滤（MB，0=不过滤）', s.searchMinSizeMB)}
          ${F.num('set-search-limit', '每源结果上限', s.searchPerSourceLimit)}
          ${F.num('set-resource-cache-hours', '资源缓存有效期（小时）', s.resourceCacheHours != null ? s.resourceCacheHours : 24)}
          ${F.check('set-link-check-on', '展示前检测链接（失效直接屏蔽）', s.linkCheckEnabled !== false)}
          ${F.num('set-link-check-hours', '链接检测缓存（小时）', s.linkCheckHours != null ? s.linkCheckHours : 24)}
          ${F.area('set-search-exclude', '排除关键词（每行一个）', (s.searchExcludeKeywords || []).join('\n'), 2)}
        </div>
        <button class="primary-btn save-tab" data-save="search">保存搜索设置</button>
      </section>
      <section class="panel stab-panel hidden" data-panel="pan115">
        <h3>115 多端登录</h3>
        <p class="muted">多个设备端可同时在线，互不踢下线。</p>
        <div id="acct-list">${accountsHtml}</div>
        <div class="qr-box">
          <div class="qr-form">
            <div class="field"><label>登录端类型</label>
              <select id="qr-app">${apps.map(a => `<option value="${a.id}" ${a.id === defaultApp ? 'selected' : ''}>${esc(a.label)}</option>`).join('')}</select></div>
            <button class="primary-btn" id="qr-start">扫码登录</button>
            <p class="qr-hint">选择端类型后扫码登录，多个端可同时在线。</p>
          </div>
          <div id="qr-area"><div class="qr-placeholder">二维码将显示在这里</div></div>
        </div>
        <div class="form-grid" style="margin-top:18px">
          ${F.pass('set-cookie', '115 Cookie（手动添加）', 'UID/CID/SEID；优先用上方扫码')}
        </div>
        <button class="primary-btn save-tab" data-save="pan115">保存网盘设置</button>
      </section>
      <section class="panel stab-panel hidden" data-panel="dirs">
        <h3>网盘目录</h3>
        <p class="muted">目录不存在时会自动创建；编号留空自动填写。</p>
        <div class="form-grid">
          ${F.text('set-root-dir', '根目录名', s.rootDirName, '115 根目录下建这个文件夹')}
          ${F.text('set-dir-pending', '待整理目录名', s.dirs.pending)}
          ${F.text('set-dir-library', '媒体库目录名', s.dirs.library)}
          ${F.text('set-dir-redundant', '冗余数据目录名', s.dirs.redundant, '洗版旧版移到这里')}
          ${F.text('set-dir-existing', '已存在目录名', s.dirs.existing, '重复文件去重目录')}
          ${F.num('set-transfer-concurrency', '转存并发', s.transferConcurrency)}
          ${F.text('set-cid-root', '根目录编号', s.dirCids.root || '', '留空自动填写')}
          ${F.text('set-cid-pending', '待整理编号', s.dirCids.pending || '')}
          ${F.text('set-cid-library', '媒体库编号', s.dirCids.library || '')}
          ${F.text('set-cid-redundant', '冗余数据编号', s.dirCids.redundant || '')}
          ${F.text('set-cid-existing', '已存在编号', s.dirCids.existing || '')}
        </div>
        <button class="primary-btn save-tab" data-save="dirs">保存网盘目录设置</button>
      </section>
      <section class="panel stab-panel hidden" data-panel="organize">
        <h3>整理分类</h3>
        <div class="form-grid">
          ${F.check('set-org-enabled', '自动整理（转存后自动分类落位）', s.organize.enabled, '关闭后留在待整理手动处理')}
          ${F.select('set-org-low', '低置信策略', s.organize.lowConfidence,
            [['review', '进待确认（人工确认后整理）'], ['skip', '跳过整理（留在待整理）']])}
          ${F.text('set-org-naming', '电影命名模板', s.organize.namingTemplate, '变量：{title} {year} {quality} {tmdb}')}
          ${F.text('set-org-ep-naming', '剧集命名模板', s.organize.episodeNamingTemplate, '变量：{title} {season:02} {episode:02} {quality} {year} {tmdb}')}
          ${F.text('set-org-season', 'Season 目录命名', s.organize.seasonDirTemplate, '变量：{season:02}')}
          ${F.area('set-org-yaml', '二级分类规则（YAML，顺序匹配）', s.organize.categoryYaml, 22,
            '从上到下逐条匹配，第一条命中的生效；目录不存在时自动创建。保存时校验，写错会指出第几行。')}
          <div class="field full category-help">
            <details>
              <summary>规则字段说明与示例（参考 TMDB 分类）</summary>
              <ul>
                <li><code>mediaType</code>（也可写 <code>type</code>）：<code>movie</code> 电影 / <code>tv</code> 剧集，也可直接写「电影」「剧集」。</li>
                <li><code>genre</code>：TMDB 类型名称或编号，如 动作/28、喜剧/35、动画/16、剧情/18、科幻/878、纪录片/99、儿童/10762、真人秀/10764、脱口秀/10767、动作冒险/10759、科幻奇幻/10765。</li>
                <li><code>country</code>：国家/地区代码或中文名（TMDB 出品国家），如 CN/中国、HK/中国香港、TW/中国台湾、US/美国、JP/日本、KR/韩国。</li>
                <li><code>language</code>（也可写 <code>lang</code>）：原语言，如 zh 中文、en 英语、ja 日语、ko 韩语。</li>
                <li><code>year</code>：年份范围，如 <code>2024</code>、<code>2020-2029</code>、<code>2020-</code>（2020 年及以后）、<code>-1999</code>（1999 年及以前）、<code>>=2020</code>。</li>
                <li>同一字段多个值用 <code>|</code> 分隔表示任一命中（如 <code>genre=犯罪|悬疑</code>）；不同字段之间须同时满足。最后一行只写 <code>category</code> 是兜底规则。</li>
                <li><code>category</code> 是媒体库下的目录，用 <code>/</code> 分层（最多 4 层），如 <code>电影/华语电影/动作</code>、<code>电视剧/日韩剧/韩剧</code>。</li>
              </ul>
              <pre>- name: 华语动作电影
  match:
    mediaType: movie
    genre: 动作
    language: zh
  category: 电影/华语电影/动作
- match: mediaType=tv, genre=真人秀|脱口秀
  category: 电视剧/综艺
- match: mediaType=movie, year=-1979
  category: 电影/经典电影
- category: 其它/未分类</pre>
              <p>推荐规则：电影先分纪录片/动画，再按华语/外语分类型子目录；剧集先分纪录片/新闻/综艺/儿童/国漫/日番，国产剧按类型分，日韩剧分日剧/韩剧，另有欧美剧、泰剧、印度剧与兜底。</p>
            </details>
            <div class="category-actions">
              <button class="ghost-btn" id="set-org-yaml-preview" type="button">预览匹配示例</button>
              <button class="ghost-btn" id="set-org-yaml-recommended" type="button">恢复推荐规则</button>
              <span class="muted">恢复只填入文本框，点「保存整理设置」后才生效；你现在的自定义规则不会被自动覆盖。</span>
            </div>
            <div id="set-org-yaml-preview-result" class="category-preview"></div>
          </div>
        </div>
        <button class="primary-btn save-tab" data-save="organize">保存整理设置</button>
      </section>
      <section class="panel stab-panel hidden" data-panel="wash">
        <h3>洗版</h3>
        <p class="muted">按维度顺序比较画质，严格更优才替换，旧版移入冗余数据。</p>
        <div class="form-grid">
          ${F.check('set-wash-enabled', '自动洗版', s.wash.enabled, '出现严格更优版本时自动替换')}
          ${F.check('set-wash-tie', '同级保留先到', s.wash.keepEarlierOnTie, '关闭后同档同分的新资源也会替换')}
          ${F.check('set-wash-cam', '排除枪版', s.wash.excludeCam, '自动订阅与洗版不选枪版')}
          ${F.select('set-wash-size', '体积策略', s.wash.sizeStrategy,
            [['larger', '越大越好（码率优先）'], ['smaller', '越小越好（省空间）'], ['any', '不限体积']], )}
        </div>
        <div class="field full"><label>画质维度优先级（↑↓ 调序，靠前优先）</label>
          <div id="dim-list">${dimRows}</div>
        </div>
        <button class="primary-btn save-tab" data-save="wash">保存洗版设置</button>
      </section>
      <section class="panel stab-panel hidden" data-panel="strm">
        <h3>STRM 播放</h3>
        <div class="form-grid">
          ${F.text('set-base', '对外访问地址', s.publicBaseUrl, '留空用当前访问地址；有固定域名填这里', 'https://your-domain.example')}
          ${F.text('set-strm-ext', '视频扩展名', s.strm.videoExtensions, '逗号分隔')}
          ${F.text('set-strm-out', 'STRM 输出目录', s.strm.outputDir, '可填绝对路径（如 /vol1/1000/strm），不存在自动创建；飞牛上需先在应用设置里授权该文件夹', '/vol1/1000/strm')}
          ${F.select('set-strm-play-mode', '播放模式', s.strm.playMode || 'redirect',
            [['redirect', '302 直链（默认，不占 NAS 带宽）'], ['proxy', '服务器反代（占用 NAS 带宽）']],
            '302 直链由播放器直连 115；反代由本服务转发视频流，会占用 NAS 带宽')}
          ${F.check('set-strm-sub', '自动下载字幕', s.strm.syncSubtitles, '在「字幕」中配置来源与偏好')}
          ${F.check('set-strm-nfo', '生成 NFO 元数据', s.strm.syncNfo)}
          ${F.check('set-strm-poster', '同步海报', s.strm.syncPoster)}
          ${F.check('set-strm-force', '强制刷新已有海报/NFO/字幕', s.strm.forceRefreshMetadata, '关闭时已存在的文件不覆盖')}
        </div>
        <div class="field"><label>播放密钥 ${s.playKeySet ? '（已设置 ' + esc(s.playKeyMasked) + '）' : '（未设置，生成 STRM 时自动创建）'}</label>
          <div class="row" style="justify-content:flex-start;margin-top:4px">
            <button class="ghost-btn" id="playkey-reveal">查看密钥</button>
            <button class="ghost-btn" id="playkey-rotate">轮换密钥</button>
            <span class="muted" id="playkey-value" style="word-break:break-all"></span>
          </div>
          <div class="hint">轮换后新 STRM 用新密钥，旧 STRM 仍可播放。</div>
        </div>
        <div class="field"><label>存量 STRM</label>
          <div class="row" style="justify-content:flex-start;margin-top:4px">
            <button class="ghost-btn" id="strm-rewrite">重写全部 STRM 地址</button>
            <span class="muted" id="strm-rewrite-result"></span>
          </div>
          <div class="hint">按当前对外访问地址批量重写全部 .strm（播放地址带原文件扩展名，飞牛影视可识别）。改完对外地址后点一次，再让播放器重新扫描。</div>
        </div>
        <button class="primary-btn save-tab" data-save="strm">保存 STRM 设置</button>
      </section>
      <section class="panel stab-panel hidden" data-panel="subtitle">
        <h3>字幕</h3>
        <p class="muted">生成 STRM 后自动下载中文字幕到同目录，多渠道合并搜索选最佳。</p>
        <div class="form-grid">
          ${F.check('set-sub-enabled', '启用字幕自动下载', s.subtitle.enabled)}
          ${F.select('set-sub-lang', '语言偏好', s.subtitle.language,
            [['chs', '简体中文'], ['cht', '繁体中文'], ['bilingual', '双语（中英）']])}
          ${F.select('set-sub-format', '格式偏好', s.subtitle.format,
            [['any', '不限（ASS 优先）'], ['srt', 'SRT 优先'], ['ass', 'ASS 优先']])}
          ${F.select('set-sub-strict', '匹配严格度', s.subtitle.strictness,
            [['strict', '严格（片名+季集精确匹配）'], ['normal', '正常'], ['loose', '宽松（尽量补上）']])}
          ${F.num('set-sub-rate', '字幕请求上限（次/分钟）', s.subtitle.rateLimitPerMinute ?? 5, '超限自动排队等待')}
        </div>
        <h3 style="margin-top:26px">ASSRT（射手网）</h3>
        <p class="muted">状态：${s.subtitle.assrt.tokenSet ? '已配置 Token ' + esc(s.subtitle.assrt.tokenMasked) : '未配置'}，在 assrt.net 用户中心获取 Token。</p>
        <div class="form-grid">
          ${F.check('set-sub-assrt-on', '启用 ASSRT', s.subtitle.assrt.enabled)}
          ${F.pass('set-sub-assrt-token', 'ASSRT Token' + (s.subtitle.assrt.tokenSet ? ' · 已设置' : ''))}
        </div>
        <h3 style="margin-top:26px">OpenSubtitles</h3>
        <p class="muted">状态：${s.subtitle.opensubtitles.apiKeySet ? '已配置 API Key ' + esc(s.subtitle.opensubtitles.apiKeyMasked) : '未配置'}，在 opensubtitles.com 创建 API Key。</p>
        <div class="form-grid">
          ${F.check('set-sub-os-on', '启用 OpenSubtitles', s.subtitle.opensubtitles.enabled)}
          ${F.pass('set-sub-os-key', 'API Key' + (s.subtitle.opensubtitles.apiKeySet ? ' · 已设置' : ''))}
          ${F.text('set-sub-os-user', '用户名（可选）', s.subtitle.opensubtitles.username)}
          ${F.pass('set-sub-os-pass', '密码（可选）' + (s.subtitle.opensubtitles.passwordSet ? ' · 已设置' : ''))}
        </div>
        <h3 style="margin-top:26px">SubHD</h3>
        <p class="muted">状态：${s.subtitle.subhd.cookieSet ? '已配置 Cookie' : s.subtitle.subhd.email ? '已配置账号 ' + esc(s.subtitle.subhd.email) : '未配置'}，可用邮箱登录或粘贴浏览器 Cookie。</p>
        <div class="form-grid">
          ${F.check('set-sub-subhd-on', '启用 SubHD', s.subtitle.subhd.enabled)}
          ${F.text('set-sub-subhd-email', '邮箱', s.subtitle.subhd.email)}
          ${F.pass('set-sub-subhd-pass', '密码' + (s.subtitle.subhd.passwordSet ? ' · 已设置' : ''))}
          ${F.pass('set-sub-subhd-cookie', 'Cookie（可选）' + (s.subtitle.subhd.cookieSet ? ' · 已设置' : ''))}
          ${F.text('set-sub-subhd-ua', 'User-Agent（用 Cookie 时填）', s.subtitle.subhd.userAgent)}
          ${F.text('set-sub-subhd-base', '站点地址', s.subtitle.subhd.baseUrl)}
        </div>
        <h3 style="margin-top:26px">字幕库（Zimuku）</h3>
        <p class="muted">状态：${s.subtitle.zimuku.cookieSet ? '已配置 Cookie' : '未配置 Cookie'}。建议粘贴浏览器 Cookie。</p>
        <div class="form-grid">
          ${F.check('set-sub-zimuku-on', '启用字幕库', s.subtitle.zimuku.enabled)}
          ${F.pass('set-sub-zimuku-cookie', 'Cookie（推荐）' + (s.subtitle.zimuku.cookieSet ? ' · 已设置' : ''))}
          ${F.text('set-sub-zimuku-base', '站点地址', s.subtitle.zimuku.baseUrl)}
        </div>
        <h3 style="margin-top:26px">SubDL</h3>
        <p class="muted">状态：${s.subtitle.subdl.apiKeySet ? '已配置 API Key ' + esc(s.subtitle.subdl.apiKeyMasked) : '未配置'}，在 subdl.com 复制密钥。</p>
        <div class="form-grid">
          ${F.check('set-sub-subdl-on', '启用 SubDL', s.subtitle.subdl.enabled)}
          ${F.pass('set-sub-subdl-key', 'API Key' + (s.subtitle.subdl.apiKeySet ? ' · 已设置' : ''))}
        </div>
        <h3 style="margin-top:26px">Subf2m / SubtitleCat</h3>
        <p class="muted">免登录渠道，无需配置。</p>
        <div class="form-grid">
          ${F.check('set-sub-subf2m-on', '启用 Subf2m', s.subtitle.subf2m.enabled)}
          ${F.check('set-sub-subtitlecat-on', '启用 SubtitleCat', s.subtitle.subtitlecat.enabled)}
        </div>
        <button class="primary-btn save-tab" data-save="subtitle">保存字幕设置</button>
      </section>
      <section class="panel stab-panel hidden" data-panel="network">
        <h3>代理</h3>
        <p class="muted">TMDB、插件（如 TG 频道）与盘搜统一走这里的代理，支持 http 与 socks5（如 Clash 的 http://127.0.0.1:7890、v2rayN 的 socks5://127.0.0.1:10808），留空自动用环境变量，保存后即时生效。</p>
        <div class="form-grid">
          ${F.check('set-proxy-on', '启用代理', s.network.proxyEnabled)}
          ${F.text('set-proxy', '代理地址', s.network.proxy, '完整地址，含端口；可带账号密码', 'http://127.0.0.1:7890 或 socks5://127.0.0.1:10808')}
        </div>
        <div class="row" style="justify-content:flex-start;margin:10px 0 4px">
          <button class="ghost-btn" id="proxy-test" type="button">测试连接</button>
          <button class="ghost-btn" id="proxy-self-test" type="button">单独测代理</button>
          <span class="muted" id="proxy-test-result"></span>
        </div>
        <div class="muted" id="proxy-self-test-result" style="white-space:pre-line;margin-top:6px"></div>
        <h3 style="margin-top:26px">TG 通知</h3>
        <div class="form-grid">
          ${F.check('set-notify-on', '启用 TG 通知', s.network.tgNotifyEnabled)}
          ${F.pass('set-bot-token', 'TG Bot Token' + (s.network.tgBotTokenSet ? ' · 已设置 ' + s.network.tgBotTokenMasked : ''))}
          ${F.text('set-chat-id', 'TG Chat ID', s.network.tgChatId, '留空不修改')}
          ${F.check('set-ev-transfer', '通知：转存完成', s.network.notifyEvents.transferDone)}
          ${F.check('set-ev-organize', '通知：整理完成', s.network.notifyEvents.organizeDone)}
          ${F.check('set-ev-failed', '通知：处理失败', s.network.notifyEvents.failed)}
        </div>
        <h3 style="margin-top:26px">日志</h3>
        <p class="muted">日志保存在数据库中，在「日志」页查看；超过保留天数自动清理。</p>
        <div class="form-grid">
          ${F.select('set-log-level', '日志级别', s.log.level,
            [['debug', '调试（最详细）'], ['info', '信息'], ['warn', '警告'], ['error', '仅错误']])}
          ${F.num('set-log-days', '日志保留天数', s.log.retentionDays)}
        </div>
        <button class="primary-btn save-tab" data-save="network">保存网络通知设置</button>
      </section>

      <section class="panel stab-panel hidden" data-panel="update">
        <h3>更新</h3>
        <div class="form-grid">
          <div class="field"><label>当前版本号</label><div class="version-num">v${esc(appVersion || '-')}</div></div>
          <div class="field"><label>最新版本号</label><div class="version-num" id="update-latest">未检查</div></div>
        </div>
        <div id="update-changelog" class="update-changelog"><p class="muted">点「检查更新」查看最新版本与更新内容。</p></div>
        <div class="form-grid" style="margin-top:8px">
          ${F.text('set-update-source', '代码更新源地址', s.updateSource || '', '默认从 GitHub 更新，一般不用改')}
        </div>
        <button class="ghost-btn" id="code-check" type="button">检查更新</button>
        <button class="primary-btn" id="code-update" type="button" disabled title="先检查更新，确认有新版本后才能一键更新">一键更新</button>
        <span class="muted" id="code-update-result">先检查更新，确认有新版本后才能一键更新</span>
        <div class="update-progress hidden" id="code-update-progress" aria-live="polite">
          <div class="update-progress-track"><div class="update-progress-bar" id="code-update-bar"></div></div>
          <div class="update-progress-text" id="code-update-text">正在检查更新…</div>
        </div>
      </section>
      </div>
    </div>`;

    /* Tab 切换 */
    document.querySelectorAll('.stab[data-tab]').forEach(btn => btn.addEventListener('click', () => {
      document.querySelectorAll('.stab[data-tab]').forEach(b => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.stab-panel').forEach(p =>
        p.classList.toggle('hidden', p.dataset.panel !== btn.dataset.tab));
    }));
    const val = id => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
    const num = id => { const el = document.getElementById(id); return el ? Number(el.value) : 0; };
    const chk = id => { const el = document.getElementById(id); return !!(el && el.checked); };
    const lines = id => val(id).split('\n').map(x => x.trim()).filter(Boolean);
    const collectors = {
      basic: () => {
        const body = {
          siteName: val('set-site-name'), adultFilter: chk('set-adult'), updateSource: val('set-update-source'),
          homeSections: { trending: chk('set-sec-trending'), movie: chk('set-sec-movie'), tv: chk('set-sec-tv') }
        };
        const pw = document.getElementById('set-password').value;
        if (pw) { body.adminPassword = pw; body.currentPassword = document.getElementById('set-cur-password').value; }
        return body;
      },
      tmdb: () => ({
        tmdbApiKey: val('set-tmdb-key'), tmdbReadToken: val('set-tmdb-token'),
        tmdbAuthMode: val('set-tmdb-mode'), tmdbLanguage: val('set-tmdb-lang'),
        tmdbRegion: val('set-tmdb-region').toUpperCase(), tmdbTimeoutSec: num('set-tmdb-timeout'),
        tmdbApiBase: val('set-tmdb-base'), tmdbImageBase: val('set-tmdb-img'),
        catalog: {
          enabled: chk('set-catalog-on'),
          hour: num('set-catalog-hour'), pages: num('set-catalog-pages')
        }
      }),
      search: () => ({
        pansouEnabled: chk('set-pansou-on'), pansouApiUrl: val('set-pansou-api'),
        searchTimeoutSec: num('set-search-timeout'),
        searchQualityPreference: val('set-search-quality'), searchMinSizeMB: num('set-search-minsize'),
        searchPerSourceLimit: num('set-search-limit'), resourceCacheHours: num('set-resource-cache-hours'),
        linkCheckEnabled: chk('set-link-check-on'), linkCheckHours: num('set-link-check-hours'),
        searchExcludeKeywords: lines('set-search-exclude')
      }),
      pan115: () => ({ pan115Cookie: val('set-cookie') }),
      dirs: () => ({
        rootDirName: val('set-root-dir'),
        dirs: {
          pending: val('set-dir-pending'), library: val('set-dir-library'),
          redundant: val('set-dir-redundant'), existing: val('set-dir-existing')
        },
        dirCids: {
          root: val('set-cid-root'), pending: val('set-cid-pending'), library: val('set-cid-library'),
          redundant: val('set-cid-redundant'), existing: val('set-cid-existing')
        },
        transferConcurrency: num('set-transfer-concurrency')
      }),
      organize: () => ({
        organize: {
          enabled: chk('set-org-enabled'), lowConfidence: val('set-org-low'),
          namingTemplate: val('set-org-naming'), episodeNamingTemplate: val('set-org-ep-naming'),
          seasonDirTemplate: val('set-org-season'), categoryYaml: document.getElementById('set-org-yaml').value
        }
      }),
      wash: () => ({
        wash: {
          enabled: chk('set-wash-enabled'), keepEarlierOnTie: chk('set-wash-tie'),
          excludeCam: chk('set-wash-cam'),
          dimensions: [...document.querySelectorAll('.dim-row')].map(row => ({
            key: row.dataset.key,
            enabled: row.querySelector('.dim-enabled').checked
          })),
          sizeStrategy: val('set-wash-size')
        }
      }),
      strm: () => ({
        publicBaseUrl: val('set-base'),
        strm: {
          videoExtensions: val('set-strm-ext').replace(/\s/g, ''), outputDir: val('set-strm-out'),
          playMode: val('set-strm-play-mode'),
          syncSubtitles: chk('set-strm-sub'), syncNfo: chk('set-strm-nfo'), syncPoster: chk('set-strm-poster'),
          forceRefreshMetadata: chk('set-strm-force')
        }
      }),
      subtitle: () => ({
        subtitle: {
          enabled: chk('set-sub-enabled'), language: val('set-sub-lang'),
          format: val('set-sub-format'), strictness: val('set-sub-strict'),
          rateLimitPerMinute: num('set-sub-rate'),
          assrt: { enabled: chk('set-sub-assrt-on'), token: val('set-sub-assrt-token') },
          opensubtitles: {
            enabled: chk('set-sub-os-on'), apiKey: val('set-sub-os-key'),
            username: val('set-sub-os-user'), password: val('set-sub-os-pass')
          },
          subhd: {
            enabled: chk('set-sub-subhd-on'), email: val('set-sub-subhd-email'),
            password: val('set-sub-subhd-pass'), cookie: val('set-sub-subhd-cookie'),
            userAgent: val('set-sub-subhd-ua'), baseUrl: val('set-sub-subhd-base')
          },
          zimuku: {
            enabled: chk('set-sub-zimuku-on'), cookie: val('set-sub-zimuku-cookie'),
            baseUrl: val('set-sub-zimuku-base')
          },
          subdl: { enabled: chk('set-sub-subdl-on'), apiKey: val('set-sub-subdl-key') },
          subf2m: { enabled: chk('set-sub-subf2m-on') },
          subtitlecat: { enabled: chk('set-sub-subtitlecat-on') }
        }
      }),
      network: () => ({
        network: {
          proxy: val('set-proxy'), proxyEnabled: chk('set-proxy-on'), tgNotifyEnabled: chk('set-notify-on'),
          tgBotToken: val('set-bot-token'), tgChatId: val('set-chat-id'),
          notifyEvents: {
            transferDone: chk('set-ev-transfer'), organizeDone: chk('set-ev-organize'), failed: chk('set-ev-failed')
          }
        },
        log: { level: val('set-log-level'), retentionDays: num('set-log-days') }
      })
    };
    document.querySelectorAll('.save-tab').forEach(btn => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = await api('/api/settings', postJson(collectors[btn.dataset.save]()));
        toast('已保存，即时生效');
        if (r.settings && r.settings.siteName) { siteName = r.settings.siteName; applySiteName(); }
        if (seq === routeSeq && (btn.dataset.save === 'basic' || btn.dataset.save === 'pan115')) renderSettings();
      } catch (e) { toast(e.message); }
      btn.disabled = false;
    }));
    document.getElementById('catalog-collect')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget; btn.disabled = true;
      const out = document.getElementById('catalog-collect-result');
      out.textContent = '正在采集 TMDB 最新数据…';
      try {
        await api('/api/settings', postJson(collectors.tmdb()));
        await api('/api/catalog/collect', { method: 'POST' });
        for (let i = 0; i < 90; i++) {
          await new Promise(r => setTimeout(r, 2000));
          if (seq !== routeSeq) return;
          const s = await api('/api/catalog/status');
          if (seq !== routeSeq) return;
          if (!s.running) {
            const lr = s.lastRun || {};
            out.textContent = '采集完成：共 ' + (lr.total || 0) + ' 部，新增 ' + (lr.added || 0)
              + '，资源库现有 ' + ((s.stats || {}).total || 0) + ' 部';
            break;
          }
          if (i === 89) out.textContent = '采集仍在进行，稍后到「资源」页查看';
        }
      } catch (e) { out.textContent = e.message; }
      btn.disabled = false;
    });
    document.getElementById('set-org-yaml-recommended')?.addEventListener('click', () => {
      const ta = document.getElementById('set-org-yaml');
      if (!ta || !recommendedCategoryYaml) return;
      if (!confirm('把分类规则替换为推荐规则？只填入文本框，保存后才生效。')) return;
      ta.value = recommendedCategoryYaml;
      const out = document.getElementById('set-org-yaml-preview-result');
      if (out) out.innerHTML = '';
      toast('已填入推荐规则，预览确认后保存');
    });
    document.getElementById('set-org-yaml-preview')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget; btn.disabled = true;
      const out = document.getElementById('set-org-yaml-preview-result');
      try {
        const r = await api('/api/settings/category-preview', postJson({
          categoryYaml: document.getElementById('set-org-yaml').value
        }));
        if (seq !== routeSeq) return;
        out.innerHTML = '<p class="muted">共 ' + r.ruleCount + ' 条规则、' + r.dirs.length + ' 个分类目录。样例匹配结果：</p>'
          + '<ul>' + r.samples.map(x => '<li>' + esc(x.label) + ' → <strong>' + esc(x.category) + '</strong>'
            + (x.ruleIndex ? ' <span class="muted">（第 ' + x.ruleIndex + ' 条规则' + (x.ruleName ? '「' + esc(x.ruleName) + '」' : '') + '）</span>' : '') + '</li>').join('') + '</ul>';
      } catch (e) {
        if (out) out.innerHTML = '<p class="error">' + esc(e.message) + '</p>';
        toast(e.message);
      }
      btn.disabled = false;
    });
    document.getElementById('proxy-test')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget; btn.disabled = true;
      const out = document.getElementById('proxy-test-result');
      out.textContent = '正在测试 TMDB 与 TG 域名…';
      try {
        const r = await api('/api/settings/proxy-test', postJson({
          proxy: val('set-proxy'), proxyEnabled: chk('set-proxy-on')
        }));
        out.textContent = r.via + '：' + r.tmdb.message + '；' + r.tg.message;
      } catch (e) { out.textContent = e.message; }
      btn.disabled = false;
    });
    document.getElementById('proxy-self-test')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget; btn.disabled = true;
      const out = document.getElementById('proxy-self-test-result');
      out.textContent = '正在单独测试代理（端口 + 分阶段握手 + TLS/HTTP，TMDB 与 t.me 分别测，最长约 1 分钟）…';
      try {
        const r = await api('/api/settings/proxy-self-test', postJson({ proxy: val('set-proxy') }));
        out.textContent = '结论：' + r.verdict + (r.proxy ? '（' + r.proxy + '）' : '')
          + '\n' + (r.steps || []).map(st => (st.ok ? '✓ ' : '✗ ') + st.name + '：' + st.message).join('\n')
          + (r.hint ? '\n提示：' + r.hint : '');
      } catch (e) { out.textContent = e.message; }
      btn.disabled = false;
    });
    if (initialTab && SETTING_TABS.some(([k]) => k === initialTab)) {
      document.querySelectorAll('.stab[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === initialTab));
      document.querySelectorAll('.stab-panel').forEach(p => p.classList.toggle('hidden', p.dataset.panel !== initialTab));
    }
    const checkBtn = document.getElementById('code-check');
    // 一键更新门禁：只有检查到新版本才启用按钮，未检查/已是最新/检查失败都禁用并说明
    const setUpdateGate = (canUpdate, hint) => {
      const b = document.getElementById('code-update');
      if (b) b.disabled = !canUpdate;
      const out = document.getElementById('code-update-result');
      if (out) out.textContent = hint || '';
    };
    checkBtn?.addEventListener('click', async () => {
      checkBtn.disabled = true; checkBtn.textContent = '检查中…';
      setUpdateGate(false, '正在检查更新…');
      try {
        await api('/api/settings', postJson({ updateSource: val('set-update-source') }));
        const r = await api('/api/update/check');
        if (seq !== routeSeq) return;
        document.getElementById('update-latest').textContent = 'v' + r.latestVersion + (r.hasUpdate ? '（有新版本）' : '（已是最新）');
        document.getElementById('update-changelog').innerHTML =
          '<h4>更新内容</h4>' + ((r.changelog || []).map(e =>
            '<div class="changelog-entry"><strong>v' + esc(e.version) + '</strong><ul>' +
            (e.items || []).map(i => '<li>' + esc(i) + '</li>').join('') + '</ul></div>').join('')
            || '<p class="muted">暂无更新说明。</p>');
        setUpdateGate(!!r.hasUpdate, r.hasUpdate
          ? '有新版本 v' + r.latestVersion + '，可以一键更新'
          : '已是最新版本，无需更新');
        toast(r.message);
      } catch (e) { setUpdateGate(false, '检查更新失败：' + e.message); toast(e.message); }
      checkBtn.disabled = false; checkBtn.textContent = '检查更新';
    });
    // 改了更新源地址，之前的检查结果作废，必须重新检查
    document.getElementById('set-update-source')?.addEventListener('input', () => {
      setUpdateGate(false, '更新源已变更，请重新检查更新');
    });
    const updateBtn = document.getElementById('code-update');
    const updateOut = document.getElementById('code-update-result');
    const updateProgress = document.getElementById('code-update-progress');
    const updateBar = document.getElementById('code-update-bar');
    const updateText = document.getElementById('code-update-text');
    let updatePolling = false;
    function showUpdateProgress(st) {
      if (!updateProgress || !updateBar || !updateText) return;
      updateProgress.classList.remove('hidden');
      const pct = Math.max(0, Math.min(100, Number(st && st.percent) || 0));
      updateBar.style.width = pct + '%';
      updateBar.classList.toggle('indeterminate', !st || st.state === 'running' && pct <= 5);
      updateText.textContent = (st && st.message) || '正在检查更新…';
      updateOut.textContent = '';
    }
    function waitRestartAndReload() {
      showUpdateProgress({ state: 'done', percent: 100, message: '更新完成，正在自动重启…' });
      toast('更新完成，正在自动重启…');
      const startedAt = Date.now();
      let sawDown = false;
      const poll = async () => {
        if (seq !== routeSeq) return;
        try {
          const resp = await fetch('/api/site?t=' + Date.now(), { cache: 'no-store' });
          if (resp.ok && (sawDown || Date.now() - startedAt > 6000)) {
            updateText.textContent = '重启完成，正在刷新页面…';
            location.reload();
            return;
          }
          if (!resp.ok) sawDown = true;
        } catch { sawDown = true; }
        if (Date.now() - startedAt > 60000) {
          updateText.textContent = '自动重启等待超时，请手动刷新页面';
          setUpdateGate(false, '请刷新页面后重新检查更新');
          return;
        }
        setTimeout(poll, 1000);
      };
      setTimeout(poll, 1500);
    }
    async function pollUpdateStatus() {
      if (updatePolling) return;
      updatePolling = true;
      try {
        for (;;) {
          if (seq !== routeSeq) return;
          const st = await api('/api/update/status');
          if (seq !== routeSeq) return;
          showUpdateProgress(st);
          if (st.state === 'done') {
            if (st.restarting) { waitRestartAndReload(); return; }
            toast(st.message);
            setUpdateGate(false, st.message + (st.updated && st.updated.length ? '：' + st.updated.join('、') : '') + '；如需再更新请重新检查');
            return;
          }
          if (st.state === 'error') {
            updateBar.classList.remove('indeterminate');
            updateText.textContent = st.error || st.message || '更新失败';
            toast(st.error || '更新失败');
            setUpdateGate(false, '更新失败，请重新检查更新后再试');
            return;
          }
          if (st.state !== 'running') { setUpdateGate(false, '先检查更新，确认有新版本后才能一键更新'); return; }
          await new Promise(r => setTimeout(r, 500));
        }
      } catch (e) {
        if (seq === routeSeq) { updateText.textContent = e.message; setUpdateGate(false, '请重新检查更新'); }
      } finally { updatePolling = false; }
    }
    updateBtn?.addEventListener('click', async () => {
      // 点击立即反馈，不等接口返回
      updateBtn.disabled = true;
      showUpdateProgress({ state: 'running', percent: 5, message: '正在更新…' });
      try {
        await api('/api/settings', postJson({ updateSource: val('set-update-source') }));
        const st = await api('/api/update/pull', { method: 'POST' });
        if (seq !== routeSeq) return;
        showUpdateProgress(st);
        pollUpdateStatus();
      } catch (e) {
        updateBar.classList.remove('indeterminate');
        updateText.textContent = e.message;
        toast(e.message);
        setUpdateGate(false, e.message);
      }
    });
    // 进入设置页时若更新正在进行，恢复进度显示
    api('/api/update/status').then(st => {
      if (seq !== routeSeq) return;
      if (st.state === 'running') { updateBtn.disabled = true; showUpdateProgress(st); pollUpdateStatus(); }
    }).catch(() => {});
    document.getElementById('set-reset')?.addEventListener('click', async ev => {
      if (!confirm('恢复默认设置？凭据、115 账号、管理员密码和目录编号会保留，其余设置重置。')) return;
      await runBusy(ev.currentTarget, async () => {
        await api('/api/settings/reset', { method: 'POST' });
        if (seq !== routeSeq) return;
        toast('已恢复默认'); renderSettings();
      });
    });
    document.getElementById('playkey-reveal')?.addEventListener('click', async ev => {
      await runBusy(ev.currentTarget, async () => {
        const r = await api('/api/settings/playkey/reveal', { method: 'POST' });
        if (seq !== routeSeq) return;
        const el = document.getElementById('playkey-value');
        if (el) el.textContent = r.playKey;
      });
    });
    document.getElementById('strm-rewrite')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true; btn.textContent = '重写中…';
      try {
        const r = await api('/api/settings/strm/rewrite', postJson({ origin: location.origin }));
        if (seq !== routeSeq) return;
        document.getElementById('strm-rewrite-result').textContent =
          '共 ' + r.total + ' 个，成功 ' + r.ok + '，失败 ' + r.failed + '（' + r.base + '）';
        toast('STRM 地址重写完成：成功 ' + r.ok + ' / ' + r.total);
      } catch (e) { toast(e.message); }
      btn.disabled = false; btn.textContent = '重写全部 STRM 地址';
    });
    document.getElementById('playkey-rotate')?.addEventListener('click', async ev => {
      if (!confirm('轮换播放密钥？新生成的 STRM 将使用新密钥。')) return;
      await runBusy(ev.currentTarget, async () => {
        const r = await api('/api/settings/playkey/rotate', { method: 'POST' });
        if (seq !== routeSeq) return;
        const el = document.getElementById('playkey-value');
        if (el) el.textContent = r.playKey;
        toast('播放密钥已轮换');
      });
    });

    document.querySelectorAll('.acct-check').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true; b.textContent = '验证中…';
      try {
        const r = await api('/api/pan115/accounts/' + b.dataset.id + '/check', { method: 'POST' });
        toast(r.online ? '该端在线' : '该端已失效：' + (r.error || '请重新登录'));
      } catch (e) { if (seq === routeSeq) toast(e.message); }
      if (seq === routeSeq) renderSettings();
    }));
    document.querySelectorAll('.acct-relogin').forEach(b => b.addEventListener('click', () => {
      const sel = document.getElementById('qr-app');
      if (sel && [...sel.options].some(o => o.value === b.dataset.app)) sel.value = b.dataset.app;
      document.getElementById('qr-start').click();
      document.getElementById('qr-start').scrollIntoView({ behavior: 'smooth', block: 'center' });
    }));
    document.querySelectorAll('.acct-del').forEach(b => b.addEventListener('click', () => runBusy(b, async () => {
      await api('/api/pan115/accounts/' + b.dataset.id, { method: 'DELETE' });
      if (seq !== routeSeq) return;
      toast('账号已删除'); renderSettings();
    })));
    document.querySelectorAll('.dim-up, .dim-down').forEach(b => b.addEventListener('click', () => {
      const row = b.closest('.dim-row');
      if (b.classList.contains('dim-up') && row.previousElementSibling) {
        row.parentNode.insertBefore(row, row.previousElementSibling);
      } else if (b.classList.contains('dim-down') && row.nextElementSibling) {
        row.parentNode.insertBefore(row.nextElementSibling, row);
      }
      document.querySelectorAll('.dim-row').forEach((r, i, arr) => {
        r.querySelector('.dim-rank').textContent = i + 1;
        r.querySelector('.dim-up').disabled = i === 0;
        r.querySelector('.dim-down').disabled = i === arr.length - 1;
      });
    }));

    let qrGen = 0;
    document.getElementById('qr-start')?.addEventListener('click', async ev => {
      const btn = ev.currentTarget;
      if (btn.disabled) return;
      const gen = ++qrGen; // 新一轮扫码作废旧轮询
      clearTimeout(qrPoll);
      const area = document.getElementById('qr-area');
      const appId = document.getElementById('qr-app').value;
      area.innerHTML = '<div class="qr-placeholder">' + loading('正在向 115 申请二维码…') + '</div>';
      btn.disabled = true;
      try {
        const token = await api('/api/pan115/qr/token', postJson({ app: appId }));
        if (seq !== routeSeq || gen !== qrGen) return;
        area.innerHTML = `<div class="qr-card">
          <img class="qr-img" src="${esc(token.imageUrl)}" alt="115 登录二维码">
          <div class="muted" id="qr-status">请用 115 手机 App 扫码（${esc(token.appLabel)}）</div></div>`;
        btn.disabled = false;
        // 串行轮询：上一轮状态请求结束才排下一轮，离开页面/新一轮扫码即停
        const poll = async () => {
          if (seq !== routeSeq || gen !== qrGen || !document.getElementById('qr-status')) return;
          try {
            const st = await api('/api/pan115/qr/status', postJson({ uid: token.uid, time: token.time, sign: token.sign, app: appId }));
            if (seq !== routeSeq || gen !== qrGen) return;
            const el = document.getElementById('qr-status');
            if (el) el.textContent = st.text;
            if (st.status === 2) {
              toast('115 扫码登录成功：' + (st.account ? st.account.label : ''));
              renderSettings();
              return;
            }
            if (st.status < 0) return;
          } catch (e) {
            if (seq !== routeSeq || gen !== qrGen) return;
            const el = document.getElementById('qr-status');
            if (el) el.textContent = e.message;
          }
          qrPoll = setTimeout(poll, 2500);
        };
        qrPoll = setTimeout(poll, 2500);
      } catch (e) {
        btn.disabled = false;
        if (seq === routeSeq && gen === qrGen) {
          area.innerHTML = '<div class="qr-placeholder">' + esc(e.message) + '</div>';
        }
      }
    });
  } catch (e) {
    if (seq === routeSeq) app.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
  }
}

/* 登录 */
function openLogin() { document.getElementById('login-modal').classList.remove('hidden'); document.getElementById('login-password').focus(); }
function closeLogin() { document.getElementById('login-modal').classList.add('hidden'); }
async function refreshAuth() {
  try { authed = (await api('/api/me')).authed; } catch { authed = false; }
  document.getElementById('auth-btn').textContent = authed ? '退出登录' : '登录';
  document.querySelectorAll('.backend-nav').forEach(el => el.classList.toggle('hidden', !authed));
}
document.getElementById('auth-btn')?.addEventListener('click', async ev => {
  if (authed) {
    await runBusy(ev.currentTarget, async () => {
      await api('/api/logout', { method: 'POST' });
      await refreshAuth(); toast('已退出');
      location.hash = '#/';
      route();
    });
  } else openLogin();
});
document.getElementById('login-cancel')?.addEventListener('click', closeLogin);
let loginBusy = false;
async function doLogin() {
  if (loginBusy) return;
  loginBusy = true;
  const btn = document.getElementById('login-submit');
  if (btn) btn.disabled = true;
  const pw = document.getElementById('login-password').value;
  try {
    await api('/api/login', postJson({ password: pw }));
    closeLogin(); await refreshAuth(); toast('登录成功'); route();
  } catch (e) {
    const el = document.getElementById('login-error');
    if (el) el.textContent = e.message;
  } finally {
    loginBusy = false;
    if (btn) btn.disabled = false;
  }
}
document.getElementById('login-submit')?.addEventListener('click', doLogin);
document.getElementById('login-password')?.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });

function applySiteName() {
  document.title = siteName;
  document.querySelectorAll('.logo').forEach(logo => {
    logo.innerHTML = esc(siteName).replace(/^(115)(.*)$/, '$1<span>$2</span>');
  });
  const kicker = document.getElementById('hero-kicker');
  if (kicker) kicker.textContent = siteName + ' · 115 私人影库';
}
async function loadSite() {
  try { const s = await api('/api/site'); if (s.siteName) siteName = s.siteName; } catch { /* 默认名 */ }
  applySiteName();
}
window.addEventListener('scroll', () => {
  document.body.classList.toggle('scrolled', window.scrollY > 40);
}, { passive: true });
function route() {
  routeSeq++;
  const hash = location.hash || '#/';
  const parts = hash.replace(/^#\//, '').split('/');
  if (hash !== currentHash) {
    scrollPositions.set(currentHash, window.scrollY);
    const prevParts = currentHash.replace(/^#\//, '').split('/');
    if (parts[0] === 'title' && prevParts[0] !== 'title') detailReturnHash = currentHash;
    currentHash = hash;
  }
  if (!authed) {
    document.body.classList.remove('admin-mode', 'on-home');
    app.innerHTML = '<div class="empty" style="margin-top:18vh">请先登录后台使用。</div>';
    openLogin();
    return;
  }
  const page = ['find', 'resources', 'search', 'title'].includes(parts[0]) ? 'find' : (parts[0] === 'settings' && parts[1] === 'update' ? 'update' : parts[0]);
  document.body.classList.toggle('admin-mode', true);
  document.body.classList.toggle('on-home', page === 'find' && ['find', 'resources', ''].includes(parts[0]));
  document.querySelectorAll('#admin-side [data-side]').forEach(a =>
    a.classList.toggle('active', a.dataset.side === page));
  const restore = pendingScrollRestore && pendingScrollRestore.hash === hash ? pendingScrollRestore : null;
  pendingScrollRestore = null;
  window.scrollTo(0, restore ? restore.y : 0);
  let rendered;
  if (parts[0] === 'search') {
    let q = parts.slice(1).join('/');
    try { q = decodeURIComponent(q); } catch { /* 畸形编码用原串 */ }
    rendered = renderSearch(q);
  }
  else if (parts[0] === 'title') rendered = renderDetail(parts[1], parts[2]);
  else if (parts[0] === 'subs') rendered = renderSubs();
  else if (parts[0] === 'organize') rendered = renderOrganize();
  else if (parts[0] === 'settings') rendered = renderSettings(parts[1]);
  else if (parts[0] === 'logs') rendered = renderLogs();
  else if (parts[0] === 'catalog') rendered = renderCatalog();
  else if (parts[0] === 'plugins') rendered = renderPlugins();
  else rendered = renderFind();
  if (restore) {
    Promise.resolve(rendered).finally(() => {
      if ((location.hash || '#/') === hash) {
        requestAnimationFrame(() => window.scrollTo(0, restore.y));
      }
    });
  }
}
window.addEventListener('popstate', () => {
  const hash = location.hash || '#/';
  pendingScrollRestore = { hash, y: scrollPositions.get(hash) || 0 };
});
window.addEventListener('hashchange', route);
loadSite().then(() => refreshAuth()).then(route);
