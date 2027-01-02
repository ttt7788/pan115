'use strict';
/* 自检：搜索解析 / 去重分组 / 整理计划 / 流水线状态机（mock 115）/ STRM 生成 */
const assert = require('assert');
process.env.PAN115_LOG_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'pan115-check-logs-'));
const search = require('./search');
const organize = require('./organize');
const config = require('./config');
const db = require('./db');
const pan = require('./pan115');
const strm = require('./strm');
const pipeline = require('./pipeline');
const quality = require('./quality');
const logger = require('./logger');
const metadata = require('./metadata');
const subtitle = require('./subtitle');
const manualOrganize = require('./manual-organize');
const categoryLib = require('./category');

let passed = 0;
function ok(name, fn) { fn(); passed++; console.log('  ✓', name); }
async function okAsync(name, fn) { await fn(); passed++; console.log('  ✓', name); }

(async () => {
  console.log('搜索解析');
  const html = `
  <div class="tgme_widget_message_wrap" data-post="testchan/1"><div data-post="chan/101">
    <div class="tgme_widget_message_text">📺 诛仙 (2022) S03E17 2160p HDR 中字 12.5GB<br>
    <a href="https://115.com/s/swabc123?password=xy12">115网盘</a>
    <a href="https://pan.quark.cn/s/qk999">夸克</a></div></div></div>
  <div class="tgme_widget_message_wrap" data-post="testchan/1"><div data-post="chan/102">
    <div class="tgme_widget_message_text">诛仙 全集 1080p 提取码：ab34 https://115.com/s/swdef456</div></div></div>`;
  const tgPlugin = require('./plugins-src/telegram/index.js');
  const msgs = tgPlugin._test.parseChannelHtml(html);
  ok('插件：解析 TG 预览页消息', () => assert.strictEqual(msgs.length, 2));
  const res = msgs.flatMap(m => tgPlugin._test.resourcesFromMessage(m, true))
    .map(x => search.pluginResource(x)).filter(Boolean);
  ok('插件：提取 115 资源与提取码（夸克忽略）', () => {
    const a = res.find(r => r.shareCode === 'swabc123');
    assert.ok(a && a.panType === '115' && a.receiveCode === 'xy12');
    assert.ok(!res.find(r => r.panType === 'quark'));
    const b = res.find(r => r.shareCode === 'swdef456');
    assert.ok(b && b.receiveCode === 'ab34');
  });
  ok('画质打分 2160p > 1080p', () => {
    assert.ok(search.qualityOf('2160p HDR').score > search.qualityOf('1080p').score);
  });
  ok('去重且 115 优先排序', () => {
    const list = search.dedupeAndSort([...res, ...res]);
    assert.strictEqual(list[0].panType, '115');
    assert.strictEqual(list.length, 2);
  });
  ok('只展示/只存 115 过滤', () => {
    const filtered = search.only115(res);
    assert.ok(filtered.length >= 2 && filtered.every(r => r.panType === '115'));
    const t2 = { id: 'movie:999002', tmdbId: 999002, mediaType: 'movie', title: '过滤测试', year: 2024, extra: {} };
    db.upsertTitle(t2);
    db.upsertResources(t2.id, [
      { panType: 'quark', url: 'https://pan.quark.cn/s/qk1', shareCode: 'qk1', name: '夸克资源', score: 900, source: 'TG·test' },
      { panType: '115', url: 'https://115.com/s/only115', shareCode: 'only115', name: '115资源', score: 100, source: 'TG·test' }
    ]);
    const stored = db.listResources(t2.id);
    assert.strictEqual(stored.length, 1);
    assert.strictEqual(stored[0].panType, '115');
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t2.id);
    db.db.prepare('DELETE FROM titles WHERE id=?').run(t2.id);
  });
  ok('磁力解析：hash/dn/去重且不混入 115', () => {
    const hash = '0123456789abcdef0123456789abcdef01234567';
    const magnet = 'magnet:?xt=urn:btih:' + hash.toUpperCase() + '&dn=' + encodeURIComponent('测试片.2024.2160p.WEB-DL.H.265');
    assert.strictEqual(search.magnetHash(magnet), hash);
    assert.strictEqual(search.magnetName(magnet), '测试片.2024.2160p.WEB-DL.H.265');
    assert.ok(search.isMagnet(magnet));
    assert.ok(!search.isMagnet('magnet:?xt=urn:btih:xyz'));
    const msg = { text: '测试片 2160p 12GB\n' + magnet, links: [] };
    const list = tgPlugin._test.resourcesFromMessage(msg, true).map(x => search.pluginResource(x)).filter(Boolean);
    const m = list.find(r => r.panType === 'magnet');
    assert.ok(m && m.shareCode === hash && m.name.includes('2160p') && m.displayScore != null);
    assert.strictEqual(search.dedupeAndSort([m, m]).length, 1);
    assert.strictEqual(search.only115(list).length, 0);
  });
  ok('离线下载请求构造与任务解析（mock，不真调 115）', () => {
    const space = pan.parseOfflineSpace({ data: { sign: 's123', time: 1700000000 } });
    assert.deepStrictEqual(space, { sign: 's123', time: 1700000000 });
    const form = pan.buildOfflineAddForm('magnet:?xt=urn:btih:abc', '359000', space.sign, space.time);
    assert.strictEqual(form.wp_path_id, '359000');
    assert.strictEqual(form.sign, 's123');
    const tasks = pan.parseOfflineTaskList({ data: { tasks: [
      { info_hash: 'ABCDEF', name: 'a.mkv', percentDone: 100, status: 2 },
      { info_hash: '123456', name: 'b.mkv', percentDone: 42, status: 1 }
    ] } });
    assert.strictEqual(tasks[0].infoHash, 'abcdef');
    assert.ok(pan.offlineTaskDone(tasks[0]));
    assert.ok(!pan.offlineTaskDone(tasks[1]));
    assert.ok(pan.offlineErrorText(0, '任务已存在').includes('已存在'));
    assert.ok(!pan.offlineErrorText(0, 'bad magnet:?xt=urn:btih:0123456789abcdef').includes('0123456789abcdef'));
  });
  ok('洗版判定：严格更优才自动洗版', () => {
    assert.strictEqual(pipeline.washDecision({ currentScore: 100, candidateScore: 100, enabled: true }).wash, false);
    assert.strictEqual(pipeline.washDecision({ currentScore: 100, candidateScore: 99, enabled: true }).wash, false);
    assert.strictEqual(pipeline.washDecision({ currentScore: 100, candidateScore: 101, enabled: true }).wash, true);
    assert.strictEqual(pipeline.washDecision({ currentScore: 100, candidateScore: 101, enabled: false }).wash, false);
    assert.strictEqual(pipeline.washDecision({ currentScore: 100, candidateScore: 50, enabled: false, manual: true }).wash, true);
    assert.strictEqual(pipeline.washDecision({ currentScore: 100, candidateScore: 200, enabled: true, sameResource: true }).wash, false);
  });
  ok('115 多端扫码：端列表与凭据解析', () => {
    const apps = pan.qrApps();
    assert.ok(apps.some(a => a.id === 'alipaymini') && apps.some(a => a.id === 'tv') && apps.some(a => a.id === 'wechatmini'));
    const cred = pan.credentialOf({ data: { cookie: { UID: 'u1', CID: 'c1', SEID: 's1', KID: 'k1' }, user_name: '测试用户' } });
    assert.ok(cred.cookie.includes('UID=u1') && cred.userName === '测试用户');
    assert.ok(pan.qrcodeImageUrl('abc').includes('uid=abc'));
  });
  ok('链接分类', () => {
    assert.strictEqual(search.classifyUrl('https://pan.baidu.com/s/1abc#d4e5').panType, 'baidu');
    assert.strictEqual(search.extractReceiveCode('https://pan.baidu.com/s/1abc#d4e5', ''), 'd4e5');
    assert.strictEqual(search.classifyUrl('magnet:?xt=urn:btih:ABC123').panType, 'magnet');
    assert.strictEqual(search.classifyUrl('https://example.com/s/abc'), null);
    // host 白名单严格校验：子串冒充 115 的一律不认
    assert.strictEqual(search.classifyUrl('https://pan.xunlei.com/s/VOabc?pwd=LGSB').panType, 'xunlei');
    assert.strictEqual(search.classifyUrl('https://x115.com/s/abc123'), null, 'x115.com 不是 115');
    assert.strictEqual(search.classifyUrl('https://115.com.evil.com/s/abc123'), null, '115.com.evil.com 不是 115');
    assert.strictEqual(search.classifyUrl('https://pan.xunlei.com/s/VOabc?url=https://115.com/s/swabc').panType, 'xunlei', '迅雷链接里嵌 115 地址仍是迅雷');
    assert.strictEqual(search.classifyUrl('https://115.com/s/swabc123?password=a1b2').panType, '115');
    // 插件入库兜底：非 115 非磁力丢弃
    assert.strictEqual(search.pluginResource({ url: 'https://pan.xunlei.com/s/VOabc?pwd=LGSB', name: '菜鸟老警 全7季 迅雷', source: '老九网盘' }), null, '插件迅雷链接入库被拒');
    assert.strictEqual(search.pluginResource({ url: 'https://pan.quark.cn/s/xyz', name: '夸克条目', source: '某插件' }), null, '插件夸克链接入库被拒');
  });

  console.log('审计修复（config 空 patch / 详情不被简略覆盖 / 搜索过滤截断）');
  ok('config.save({}) 空 patch 不清空凭据（审计1）', () => {
    const before = config.get();
    const snapshot = JSON.stringify(before);
    assert.strictEqual(config.save({}), before, '空 patch 应原样返回当前配置');
    assert.strictEqual(config.save(null), before);
    assert.strictEqual(config.save([]), before);
    assert.strictEqual(JSON.stringify(config.get()), snapshot, '空 patch 后配置（含凭据）不变');
    // 嵌套空对象仍是显式清空该组（如 categoryCids），语义保留
    const savedCatCids = JSON.parse(JSON.stringify(config.get().categoryCids || {}));
    try {
      config.save({ categoryCids: { '电影/华语电影': '12345' } });
      assert.strictEqual(config.get().categoryCids['电影/华语电影'], '12345');
      config.save({ categoryCids: {} });
      assert.deepStrictEqual(config.get().categoryCids, {}, '嵌套空对象清空该组');
    } finally { config.save({ categoryCids: savedCatCids }); }
  });
  ok('db.upsertTitle 简略数据不覆盖详情 extra/简介/评分（审计2）', () => {
    const detail = {
      id: 'movie:999710', tmdbId: 999710, mediaType: 'movie', title: '审计详情片', originalTitle: 'Audit Film',
      year: 2024, poster: 'https://image.tmdb.org/t/p/w500/a.jpg', backdrop: 'https://image.tmdb.org/t/p/w1280/b.jpg',
      overview: '完整简介', rating: 8.6, genres: [{ id: 18, name: '剧情' }],
      seasons: null,
      extra: { genreIds: [18], originalLanguage: 'zh', popularity: 50, cast: [{ name: '演员甲', role: '主角' }],
        directors: ['导演甲'], imdbId: 'tt999710', runtime: 120, nested: { a: 1, b: 2 } }
    };
    try {
      db.upsertTitle(detail);
      // 榜单简略条目：空简介/0 评分/空 extra 字段
      db.upsertTitle({
        id: 'movie:999710', tmdbId: 999710, mediaType: 'movie', title: '审计详情片', originalTitle: '',
        year: null, poster: null, backdrop: null, overview: '', rating: 0, genres: [],
        extra: { genreIds: [], originalLanguage: '', popularity: 0, cast: [], imdbId: '', nested: { b: 3 } }
      });
      const kept = db.getTitle('movie:999710');
      assert.strictEqual(kept.overview, '完整简介', '空简介不覆盖');
      assert.strictEqual(kept.rating, 8.6, '0 评分不覆盖');
      assert.strictEqual(kept.year, 2024);
      assert.ok(kept.poster.includes('/a.jpg') && kept.backdrop.includes('/b.jpg'));
      assert.strictEqual(kept.genres[0].name, '剧情', '空 genres 不覆盖');
      assert.strictEqual(kept.extra.cast[0].name, '演员甲', 'extra 空数组不覆盖演职');
      assert.strictEqual(kept.extra.imdbId, 'tt999710');
      assert.strictEqual(kept.extra.runtime, 120);
      assert.strictEqual(kept.extra.popularity, 50, 'extra 0 不覆盖热度');
      assert.deepStrictEqual(kept.extra.nested, { a: 1, b: 3 }, 'extra 深合并');
      // 非空新值仍正常更新
      db.upsertTitle({ ...detail, overview: '新简介', rating: 9.0, extra: { popularity: 99 } });
      const updated = db.getTitle('movie:999710');
      assert.strictEqual(updated.overview, '新简介');
      assert.strictEqual(updated.rating, 9.0);
      assert.strictEqual(updated.extra.popularity, 99);
      assert.strictEqual(updated.extra.cast[0].name, '演员甲', '只更新部分 extra 仍保留演职');
    } finally {
      db.db.prepare('DELETE FROM titles WHERE id=?').run('movie:999710');
    }
  });
  ok('search 同分享码合并保留提取码（审计7）', () => {
    const list = search.dedupeAndSort([
      { panType: '115', url: 'https://115.com/s/samecode1', shareCode: 'samecode1', receiveCode: '', name: '片 2160p', sizeText: '', score: 900 },
      { panType: '115', url: 'https://115.com/s/samecode1?password=ab12', shareCode: 'samecode1', receiveCode: 'ab12', name: '片 1080p', sizeText: '10GB', score: 500 }
    ]);
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].score, 900, '保留高分条目');
    assert.strictEqual(list[0].receiveCode, 'ab12', '提取码从低分条目补齐');
    assert.strictEqual(list[0].sizeText, '10GB');
  });
  await okAsync('search 先过滤分类再按源截断 + 同标题并发合并/短缓存（审计7）', async () => {
    const httpMod = require('http');
    let hits = 0;
    const items = [];
    for (let i = 0; i < 5; i++) items.push({ url: 'https://pan.quark.cn/s/qk' + i, title: '审计片 夸克' + i + ' 2160p' });
    items.push({ url: 'https://115.com/s/audit115a?password=xy12', title: '审计片 115甲 2160p 20GB' });
    items.push({ url: 'https://115.com/s/audit115b', title: '审计片 115乙 1080p 10GB' });
    const srv = httpMod.createServer((req, res) => {
      hits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { merged_by_type: items } }));
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const saved = {
      pansouEnabled: config.get().pansouEnabled, pansouApiUrl: config.get().pansouApiUrl,
      searchPerSourceLimit: config.get().searchPerSourceLimit,
      searchExcludeKeywords: config.get().searchExcludeKeywords, searchMinSizeMB: config.get().searchMinSizeMB
    };
    try {
      config.save({
        pansouEnabled: true, pansouApiUrl: 'http://127.0.0.1:' + srv.address().port,
        searchPerSourceLimit: 2, searchExcludeKeywords: [], searchMinSizeMB: 0
      });
      search._clearSearchCache();
      const [a, b] = await Promise.all([
        search.searchResources('审计片并发', 2024, { mediaType: 'movie', tmdbId: 999711 }),
        search.searchResources('审计片并发', 2024, { mediaType: 'movie', tmdbId: 999711 })
      ]);
      assert.strictEqual(a.resources.length, 2, '每源上限 2 时有效 115 不被夸克挤掉，实际 ' + a.resources.length);
      assert.ok(a.resources.every(r => r.panType === '115'));
      assert.strictEqual(b.resources.length, 2);
      assert.strictEqual(hits, 1, '同标题并发只打一次源，实际 ' + hits);
      const c = await search.searchResources('审计片并发', 2024, { mediaType: 'movie', tmdbId: 999711 });
      assert.strictEqual(c.resources.length, 2);
      assert.strictEqual(hits, 1, '短缓存内不重复打源');
    } finally {
      search._clearSearchCache();
      config.save(saved);
      await new Promise(r => srv.close(r));
    }
  });

  console.log('整理计划');
  const movie = { id: 'movie:1', tmdbId: 1, mediaType: 'movie', title: '测试电影', year: 2024, extra: { genreIds: [18], originalLanguage: 'zh' } };
  ok('电影分类与落位', () => {
    const plan = organize.planOrganize(movie, [
      { id: 'f1', name: 'Test.Movie.2024.2160p.WEB-DL.mkv', size: 9000, pickcode: 'pc1' },
      { id: 'f2', name: 'sample.mp4', size: 100, pickcode: 'pc2' },
      { id: 'f3', name: 'sub.srt', size: 1, pickcode: 'pc3' }
    ]);
    assert.strictEqual(plan.confidence, 'high');
    assert.strictEqual(plan.actions[0].relDir, '电影/华语电影/剧情/测试电影-2024-[tmdb=1]');
    assert.ok(plan.actions[0].toName.includes('2160p'));
    assert.strictEqual(plan.skipped.length, 1);
  });
  const tv = { id: 'tv:2', tmdbId: 2, mediaType: 'tv', title: '测试剧', year: 2025, extra: { genreIds: [18], originalLanguage: 'zh' } };
  ok('剧集季集解析与落位', () => {
    const plan = organize.planOrganize(tv, [
      { id: 'e1', name: 'Test.S01E01.1080p.mkv', size: 100, pickcode: 'p1' },
      { id: 'e2', name: '测试剧 第2集.mp4', size: 100, pickcode: 'p2' }
    ]);
    assert.strictEqual(plan.confidence, 'high');
    assert.strictEqual(plan.actions[0].relDir, '电视剧/国产剧/剧情/测试剧-2025-[tmdb=2]/Season 01');
    assert.ok(plan.actions[1].toName.includes('S01E02'));
  });
  ok('无法解析季集 → 低置信', () => {
    const plan = organize.planOrganize(tv, [{ id: 'x', name: 'random.mkv', size: 1 }]);
    assert.strictEqual(plan.confidence, 'low');
  });

  console.log('流水线（mock 115，坏链自动换下一条）');
  // 若上次自检中断残留 mock cid（100–500），视为未配置，避免污染真实配置
  const savedCids = (config.get().dirCids && config.get().dirCids.root === '100') ? {} : JSON.parse(JSON.stringify(config.get().dirCids || {}));
  const savedCategoryCids = JSON.parse(JSON.stringify(config.get().categoryCids || {}));
  config.save({ dirCids: { root: '100', pending: '200', library: '300', redundant: '400', existing: '500' } });
  // 流水线 mock 期间关字幕：免登录渠道会真发网络请求，拖慢且污染自检
  const savedSubtitleForPipeline = JSON.parse(JSON.stringify(config.get().subtitle || {})); // 深拷贝，防 mock 保存时污染原对象导致恢复失效
  config.save({ subtitle: { ...savedSubtitleForPipeline, enabled: false } });
  const testTitle = { id: 'movie:999001', tmdbId: 999001, mediaType: 'movie', title: '自检电影', year: 2024, poster: null, backdrop: null, overview: '自检简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
  // 清理上次自检中断可能残留的状态，保证可重复跑
  const staleSub = db.getSubscription(testTitle.id);
  if (staleSub) db.deleteSubscription(staleSub.id);
  strm.removeStrmFiles(testTitle.id);
  db.db.prepare('DELETE FROM resources WHERE title_id=?').run(testTitle.id);
  db.upsertTitle(testTitle);
  db.upsertResources(testTitle.id, [
    { panType: '115', url: 'https://115.com/s/badcode1', shareCode: 'badcode1', receiveCode: 'x', name: '自检电影 2160p', quality: '2160p', score: 500, source: 'TG·test' },
    { panType: '115', url: 'https://115.com/s/goodcode', shareCode: 'goodcode', receiveCode: 'y', name: '自检电影 1080p', quality: '1080p', score: 300, source: 'TG·test' }
  ]);
  const calls = [];
  const orig = { shareInfo: pan.shareInfo, shareList: pan.shareList, shareReceive: pan.shareReceive, listRecursive: pan.listRecursive, ensureDir: pan.ensureDir, renameMany: pan.renameMany, move: pan.move, getFileInfo: pan.getFileInfo };
  pan.shareInfo = async code => {
    calls.push('shareInfo:' + code);
    if (code === 'badcode1') throw Object.assign(new Error('分享提取码错误'), { errno: 4100008, dead: true });
    return { title: '自检电影', fileCount: 1, list: [{}] };
  };
  pan.shareList = async code => {
    if (code === 'badcode1') throw Object.assign(new Error('分享提取码错误'), { errno: 4100008, dead: true });
    return { count: 1, list: [{ id: 'sharefile1', name: '自检电影.2024.1080p.mkv', isDir: false }] };
  };
  const mockDirIds = new Map(); let mockDirSeq = 1000;
  pan.ensureDir = async (pid, name) => { const k = pid + '/' + name; if (!mockDirIds.has(k)) mockDirIds.set(k, String(++mockDirSeq)); return { id: mockDirIds.get(k), created: false }; };
  pan.shareReceive = async () => { calls.push('receive'); return { ok: true }; };
  pan.listRecursive = async () => [{ id: 'file1', name: '自检电影.2024.1080p.mkv', size: 5000, pickcode: 'pick1', isDir: false }];
  pan.renameMany = async pairs => { calls.push('rename:' + pairs[0].name); return { renamed: pairs.length }; };
  pan.move = async (cid, ids) => { calls.push('move:' + cid + ':' + ids.join(',')); return { moved: ids.length }; };
  pan.getFileInfo = async id => ({ id, pickcode: 'pick-fresh', name: 'x', isDir: false });

  await okAsync('坏链预检屏蔽 → 有效链接转存 → 整理 → STRM → done', async () => {
    const sub = db.createSubscription(testTitle.id);
    await pipeline.processSubscription(testTitle.id, 'http://127.0.0.1:3200');
    const after = db.getSubscription(testTitle.id);
    assert.strictEqual(after.status, 'done', JSON.stringify(after.detail.events));
    assert.ok(!calls.includes('shareInfo:badcode1') && calls.includes('shareInfo:goodcode'), '坏链应在转存前预检屏蔽，不进入转存');
    const resources = db.listResources(testTitle.id);
    assert.ok(resources.find(r => r.shareCode === 'badcode1').dead, '坏链应被标记');
    const strms = db.listStrmFiles(testTitle.id);
    assert.strictEqual(strms.length, 1);
    assert.ok(strms[0].relPath.includes('[tmdb=999001]'));
    const fs = require('fs'); const path = require('path');
    const content = fs.readFileSync(path.join(strm.STRM_ROOT, strms[0].relPath), 'utf8');
    assert.ok(new RegExp('/d/' + strms[0].id + '-' + strms[0].playKey + '\\.[a-z0-9]+\\?/').test(content), 'STRM 内容应为 /d/ 新格式地址：' + content);
    assert.strictEqual(strms[0].pickcode, 'pick-fresh', '落位后应刷新 pickcode');
    db.deleteSubscription(sub.id);
  });

  console.log('卡片订阅自动查找资源（mock 搜索，不真连 TG/115）');
  const origSearchResources = search.searchResources;
  const mkCardTitle = (id, title) => ({ id, tmdbId: Number(id.split(':')[1]), mediaType: 'movie', title, year: 2026, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } });
  const cleanupCard = t => {
    const s = db.getSubscription(t.id);
    if (s) db.deleteSubscription(s.id);
    strm.removeStrmFiles(t.id);
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
    db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
  };
  await okAsync('卡片订阅本地无资源 → 自动搜索入库（磁力不进）→ 转存完成', async () => {
    const t = mkCardTitle('movie:999010', '卡片订阅片');
    cleanupCard(t); db.upsertTitle(t);
    let searchCalls = 0, searchedTitle = '', searchedYear = null;
    search.searchResources = async (title, year) => {
      searchCalls++; searchedTitle = title; searchedYear = year;
      return {
        resources: [
          { panType: '115', url: 'https://115.com/s/cardcode', shareCode: 'cardcode', receiveCode: '', name: '卡片订阅片 1080p', quality: '1080p', score: 300, source: 'TG·mock' },
          { panType: 'magnet', url: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', shareCode: '0123456789abcdef0123456789abcdef01234567', name: '卡片订阅片磁力', score: 999, source: 'TG·mock' }
        ],
        magnets: [{ hash: '0123456789abcdef0123456789abcdef01234567', name: '卡片订阅片磁力' }]
      };
    };
    try {
      const sub = db.createSubscription(t.id);
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      const after = db.getSubscription(t.id);
      assert.strictEqual(searchCalls, 1, '本地无资源应自动搜索一次');
      assert.strictEqual(searchedTitle, '卡片订阅片');
      assert.strictEqual(searchedYear, 2026);
      assert.strictEqual(after.status, 'done', JSON.stringify(after.detail.events));
      assert.ok(after.detail.events.some(e => e.msg.includes('自动查找找到')), '日志应记录自动查找');
      const stored = db.listResources(t.id);
      assert.strictEqual(stored.length, 1, '只把 115 入库，磁力不进自动转存');
      assert.strictEqual(stored[0].shareCode, 'cardcode');
      void sub;
    } finally { search.searchResources = origSearchResources; cleanupCard(t); }
  });
  await okAsync('已有候选不重复搜索（详情页订阅不双搜）', async () => {
    const t = mkCardTitle('movie:999011', '已有资源片');
    cleanupCard(t); db.upsertTitle(t);
    db.upsertResources(t.id, [{ panType: '115', url: 'https://115.com/s/havecode', shareCode: 'havecode', receiveCode: '', name: '已有资源片 1080p', quality: '1080p', score: 300, source: 'TG·mock' }]);
    let searchCalls = 0;
    search.searchResources = async () => { searchCalls++; return { resources: [], magnets: [] }; };
    try {
      db.createSubscription(t.id);
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      assert.strictEqual(searchCalls, 0, '已有候选不应再搜索');
      assert.strictEqual(db.getSubscription(t.id).status, 'done');
    } finally { search.searchResources = origSearchResources; cleanupCard(t); }
  });
  await okAsync('搜不到资源 → waiting + 长间隔定时再找，取消订阅清定时器', async () => {
    const t = mkCardTitle('movie:999012', '未上映片');
    cleanupCard(t); db.upsertTitle(t);
    process.env.PAN115_SEARCH_AGAIN_MS = '60000';
    search.searchResources = async () => ({ resources: [], magnets: [] });
    try {
      const sub = db.createSubscription(t.id);
      const before = Date.now();
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      const after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'waiting');
      assert.ok(after.detail.lastError.includes('自动再找'), after.detail.lastError);
      assert.ok(after.detail.nextSearchAt >= before + 59000 && after.detail.nextSearchAt <= Date.now() + 61000, '应按长间隔安排再找');
      assert.ok(pipeline.hasRetryTimer(t.id), '应已安排定时再找');
      assert.strictEqual(db.listResources(t.id).filter(r => r.dead).length, 0, '搜不到不误标坏链');
      await pipeline.cancelSubscription(sub.id, { deleteFiles: false });
      assert.ok(!pipeline.hasRetryTimer(t.id), '取消订阅应清掉再找定时器');
    } finally { search.searchResources = origSearchResources; delete process.env.PAN115_SEARCH_AGAIN_MS; cleanupCard(t); }
  });
  await okAsync('搜索失败 → waiting + 定时再找，不误标坏链', async () => {
    const t = mkCardTitle('movie:999013', '搜索失败片');
    cleanupCard(t); db.upsertTitle(t);
    process.env.PAN115_SEARCH_AGAIN_MS = '60000';
    search.searchResources = async () => { throw new Error('TG 网络不可达'); };
    try {
      const sub = db.createSubscription(t.id);
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      const after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'waiting');
      assert.ok(after.detail.lastError.includes('自动查找资源失败') && after.detail.lastError.includes('自动再找'), after.detail.lastError);
      assert.ok(pipeline.hasRetryTimer(t.id));
      await pipeline.cancelSubscription(sub.id, { deleteFiles: false });
      assert.ok(!pipeline.hasRetryTimer(t.id));
    } finally { search.searchResources = origSearchResources; delete process.env.PAN115_SEARCH_AGAIN_MS; cleanupCard(t); }
  });
  await okAsync('定时再找到期自动重搜，搜到后继续转存完成', async () => {
    const t = mkCardTitle('movie:999014', '晚到资源片');
    cleanupCard(t); db.upsertTitle(t);
    process.env.PAN115_SEARCH_AGAIN_MS = '30';
    let searchCalls = 0;
    search.searchResources = async () => {
      searchCalls++;
      return searchCalls < 2
        ? { resources: [], magnets: [] }
        : { resources: [{ panType: '115', url: 'https://115.com/s/latecode', shareCode: 'latecode', receiveCode: '', name: '晚到资源片 1080p', quality: '1080p', score: 300, source: 'TG·mock' }], magnets: [] };
    };
    try {
      db.createSubscription(t.id);
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      assert.strictEqual(db.getSubscription(t.id).status, 'waiting', '首次搜不到应等待');
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && db.getSubscription(t.id).status !== 'done') {
        await new Promise(r => setTimeout(r, 25));
      }
      assert.ok(searchCalls >= 2, '到期应自动再搜');
      assert.strictEqual(db.getSubscription(t.id).status, 'done', JSON.stringify(db.getSubscription(t.id).detail.events));
    } finally { search.searchResources = origSearchResources; delete process.env.PAN115_SEARCH_AGAIN_MS; cleanupCard(t); }
  });
  await okAsync('重启恢复：无资源 waiting 订阅恢复定时再找（隔离子进程）', async () => {
    const fs = require('fs'); const os = require('os'); const path = require('path');
    const { execFileSync } = require('child_process');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pan115-resume-check-'));
    const script = `
      const config = require('./config'); const db = require('./db');
      const search = require('./search'); const pan = require('./pan115'); const pipeline = require('./pipeline');
      config.save({ dirCids: { root: '100', pending: '200', library: '300', redundant: '400', existing: '500' },
        subtitle: { ...(config.get().subtitle || {}), enabled: false } });
      let searchCalls = 0;
      search.searchResources = async () => { searchCalls++; return { resources: [{ panType: '115', url: 'https://115.com/s/resumecode', shareCode: 'resumecode', receiveCode: '', name: '恢复片 1080p', quality: '1080p', score: 300, source: 'TG·mock' }], magnets: [] }; };
      pan.shareInfo = async () => ({ title: '恢复片', fileCount: 1, list: [{}] });
      pan.shareList = async () => ({ count: 1, list: [{ id: 'sf', name: '恢复片.2026.1080p.mkv', isDir: false }] });
      let seq = 1000; const dirs = new Map();
      pan.ensureDir = async (pid, name) => { const k = pid + '/' + name; if (!dirs.has(k)) dirs.set(k, String(++seq)); return { id: dirs.get(k), created: false }; };
      pan.shareReceive = async () => ({ ok: true });
      pan.listRecursive = async () => [{ id: 'f1', name: '恢复片.2026.1080p.mkv', size: 5000, pickcode: 'pk', isDir: false }];
      pan.renameMany = async pairs => ({ renamed: pairs.length });
      pan.move = async () => ({ moved: 1 });
      pan.getFileInfo = async id => ({ id, pickcode: 'pk2', name: 'x', isDir: false });
      db.upsertTitle({ id: 'movie:999015', tmdbId: 999015, mediaType: 'movie', title: '恢复片', year: 2026, extra: { genreIds: [18], originalLanguage: 'zh' } });
      db.createSubscription('movie:999015');
      const n = pipeline.resumeOnStartup('http://127.0.0.1:3200');
      if (n !== 1) { console.error('resume count ' + n); process.exit(2); }
      if (!pipeline.hasRetryTimer('movie:999015')) { console.error('no timer after resume'); process.exit(3); }
      const deadline = Date.now() + 5000;
      (async () => {
        while (Date.now() < deadline && db.getSubscription('movie:999015').status !== 'done') {
          await new Promise(r => setTimeout(r, 25));
        }
        const st = db.getSubscription('movie:999015').status;
        if (st !== 'done' || searchCalls < 1) { console.error('status ' + st + ' searchCalls ' + searchCalls); process.exit(4); }
        console.log('RESUME_OK');
        process.exit(0);
      })();
    `;
    try {
      const out = execFileSync(process.execPath, ['-e', script], {
        cwd: __dirname, timeout: 30000, encoding: 'utf8',
        env: { ...process.env, PAN115_DATA_DIR: tmp, PAN115_LOG_DIR: path.join(tmp, 'logs'), PAN115_SEARCH_AGAIN_MS: '30' }
      });
      assert.ok(out.includes('RESUME_OK'), out);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  console.log('指定资源转存（与订阅同一流水线）');
  await okAsync('点低分资源转存 → 指定优先，坏链自动换下一条', async () => {
    const t3 = { id: 'movie:999003', tmdbId: 999003, mediaType: 'movie', title: '指定转存片', year: 2024, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    const stale3 = db.getSubscription(t3.id);
    if (stale3) db.deleteSubscription(stale3.id);
    strm.removeStrmFiles(t3.id);
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t3.id);
    db.upsertTitle(t3);
    db.upsertResources(t3.id, [
      { panType: '115', url: 'https://115.com/s/bestcode', shareCode: 'bestcode', receiveCode: '', name: '指定转存片 2160p', quality: '2160p', score: 500, source: 'TG·test' },
      { panType: '115', url: 'https://115.com/s/pickcode2', shareCode: 'pickcode2', receiveCode: '', name: '指定转存片 720p', quality: '720p', score: 200, source: 'TG·test' }
    ]);
    const picked = db.listResources(t3.id).find(r => r.shareCode === 'pickcode2');
    const order = [];
    const oldShareInfo = pan.shareInfo;
    pan.shareInfo = async code => {
      order.push(code);
      if (code === 'pickcode2') throw Object.assign(new Error('分享链接不存在或已被取消'), { errno: 4100010, dead: true });
      return { title: '指定转存片', fileCount: 1, list: [{}] };
    };
    const sub3 = db.createSubscription(t3.id);
    await pipeline.processSubscription(t3.id, 'http://127.0.0.1:3200', { preferredResourceId: picked.id });
    pan.shareInfo = oldShareInfo;
    assert.deepStrictEqual(order, ['pickcode2', 'bestcode'], '指定资源应先试，坏链后换最佳');
    const after3 = db.getSubscription(t3.id);
    assert.strictEqual(after3.status, 'done');
    assert.ok(after3.detail.currentVersion && after3.detail.currentVersion.quality === '2160p');
    strm.removeStrmFiles(t3.id);
    db.deleteSubscription(sub3.id);
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t3.id);
    db.db.prepare('DELETE FROM titles WHERE id=?').run(t3.id);
  });

  console.log('整理预览（mock 待整理目录）');
  await okAsync('预览生成计划且不移动文件', async () => {
    const t4 = { id: 'movie:999004', tmdbId: 999004, mediaType: 'movie', title: '预览片', year: 2023, extra: { genreIds: [18], originalLanguage: 'zh' } };
    db.upsertTitle(t4);
    const sub4 = db.createSubscription(t4.id);
    const oldListDir = pan.listDir, oldListRecursive = pan.listRecursive;
    pan.listDir = async cid => cid === '200'
      ? { count: 1, list: [{ id: 'workdir', name: 'sub-' + sub4.id, isDir: true }] }
      : { count: 0, list: [] };
    pan.listRecursive = async () => [{ id: 'vf1', name: '预览片.2023.1080p.mkv', size: 4000, pickcode: 'pc9', isDir: false }];
    const preview = await pipeline.previewPending();
    pan.listDir = oldListDir; pan.listRecursive = oldListRecursive;
    assert.strictEqual(preview.items.length, 1);
    assert.strictEqual(preview.items[0].confidence, 'high');
    assert.ok(preview.items[0].actions[0].relDir.includes('华语电影'));
    assert.ok(preview.items[0].categoryReason.includes('华语电影'));
    assert.strictEqual(preview.items[0].categoryPath, '电影/华语电影/剧情');
    assert.strictEqual(preview.items[0].categoryWillCreate, true, '分类目录不存在时预览应标注将自动创建');
    assert.strictEqual(preview.items[0].actions[0].categoryWillCreate, true);
    db.deleteSubscription(sub4.id);
    db.db.prepare('DELETE FROM titles WHERE id=?').run(t4.id);
  });

  console.log('二级分类目录自动创建（mock 115）');
  ok('分类目录清单来自 YAML 规则 + 兜底分类', () => {
    const paths = organize.categoryPaths();
    for (const p of ['电影/动画电影', '电影/华语电影', '电影/外语电影', '电视剧/国产剧', '电视剧/欧美剧', '电视剧/日韩剧', '电视剧/国漫', '电视剧/日番', '电视剧/综艺', '电视剧/纪录片', '电视剧/其它']) {
      assert.ok(paths.includes(p), '应包含 ' + p);
    }
    assert.strictEqual(new Set(paths).size, paths.length, '分类路径应去重');
  });
  await okAsync('按规则建齐分类目录并缓存 cid，复用不重复建', async () => {
    config.save({ categoryCids: {} });
    const made = new Set();
    const oldEnsure = pan.ensureDir;
    let ensureCalls = 0;
    const idByPath = new Map(); let seq = 2000;
    pan.ensureDir = async (pid, name) => {
      ensureCalls++;
      const key = pid + '/' + name;
      if (!idByPath.has(key)) idByPath.set(key, String(++seq));
      const id = idByPath.get(key);
      const created = !made.has(id);
      made.add(id);
      return { id, created };
    };
    try {
      const first = await pipeline.ensureAllCategoryDirs('300');
      assert.ok(first.created.includes('电影/华语电影') && first.created.includes('电视剧/国产剧'), '首次应新建分类目录');
      assert.ok(/^\d+$/.test(config.get().categoryCids['电影/华语电影'] || ''), 'cid 应缓存进配置');
      const callsAfterFirst = ensureCalls;
      const second = await pipeline.ensureAllCategoryDirs('300');
      assert.strictEqual(second.created.length, 0, '已建目录不应重复创建');
      assert.strictEqual(ensureCalls, callsAfterFirst, '缓存命中时不应再调 115');
      const one = await pipeline.ensureCategoryPath('300', '电影/华语电影');
      assert.strictEqual(one.id, config.get().categoryCids['电影/华语电影']);
      assert.strictEqual(one.created.length, 0);
    } finally { pan.ensureDir = oldEnsure; }
  });
  await okAsync('分类目录创建失败抛明确错误', async () => {
    const oldEnsure = pan.ensureDir;
    pan.ensureDir = async () => { throw new Error('网盘接口异常'); };
    try {
      await assert.rejects(() => pipeline.ensureCategoryPath('999', '电影/华语电影'), /创建分类目录失败：媒体库\/电影\/华语电影/);
      await assert.rejects(() => pipeline.ensureAllCategoryDirs('999'), /二级分类目录自动创建失败/);
    } finally { pan.ensureDir = oldEnsure; }
  });

  console.log('后台权限（未登录 401）');
  await okAsync('未登录访问订阅/设置/资源/整理/扫码接口均 401，登录后 200', async () => {
    const server = require('./server');
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
      for (const path of ['/api/subscriptions', '/api/settings', '/api/title/movie/1/resources', '/api/organize/preview', '/api/pan115/qr/apps', '/api/pan115/accounts', '/api/logs', '/api/logs/export']) {
        const r = await fetch(base + path);
        assert.strictEqual(r.status, 401, path + ' 未登录应 401，实际 ' + r.status);
      }
      const sub = await fetch(base + '/api/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.strictEqual(sub.status, 401);
      const login = await fetch(base + '/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: config.get().adminPassword })
      });
      assert.strictEqual(login.status, 200);
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const okRes = await fetch(base + '/api/subscriptions', { headers: { Cookie: cookie } });
      assert.strictEqual(okRes.status, 200);
      const settings = await (await fetch(base + '/api/settings', { headers: { Cookie: cookie } })).json();
      assert.ok(!JSON.stringify(settings).includes(config.get().pan115Cookie || '不存在的串'), '设置接口不得下发 Cookie 原文');
    } finally {
      await new Promise(r => server.close(r));
    }
  });

  console.log('配置补齐（校验/脱敏/恢复默认/首页接口）');
  ok('分类 YAML 解析与校验', () => {
    const rules = config.parseCategoryYaml(config.DEFAULT_CATEGORY_YAML);
    assert.ok(rules.length >= 10);
    assert.throws(() => config.parseCategoryYaml('- match: type=book\n  category: x'));
    assert.throws(() => config.parseCategoryYaml('- match: type=movie'));
    assert.strictEqual(organize.categoryFor({ mediaType: 'movie', extra: { genreIds: [16], originalLanguage: 'en' }, genres: [] })[1], '动画电影/其它动画');
  });
  ok('分类规则细化：TMDB 类型/国家/语言/年份顺序匹配', () => {
    const rules = categoryLib.parseCategoryYaml([
      '- name: 经典华语片',
      '  match:',
      '    mediaType: 电影',
      '    language: 中文',
      '    year: -1979',
      '  category: 电影/经典电影',
      '- match: mediaType=movie, genre=动作|28, country=CN|中国香港, year=2020-2029',
      '  category: 电影/华语电影/动作',
      '- match: type=tv, genre=10764|脱口秀',
      '  category: 电视剧/综艺',
      '- match: mediaType=tv, country=韩国, lang=ko',
      '  category: 电视剧/日韩剧/韩剧',
      '- category: 其它/未分类'
    ].join('\n'));
    const hit = t => categoryLib.matchCategory(t, rules).category;
    assert.strictEqual(hit({ mediaType: 'movie', year: 1975, genres: [{ id: 18, name: '剧情' }], extra: { originalLanguage: 'zh', countryCodes: ['CN'] } }), '电影/经典电影', '年份范围+多行写法优先');
    assert.strictEqual(hit({ mediaType: 'movie', year: 2024, genres: [{ name: '动作' }], extra: { originalLanguage: 'en', countries: ['中国香港'] } }), '电影/华语电影/动作', '类型名称/国家中文名/多值任一');
    assert.strictEqual(hit({ mediaType: 'tv', year: 2024, extra: { genreIds: [10767], originalLanguage: 'zh', countryCodes: ['CN'] } }), '电视剧/综艺', '旧 type 写法兼容');
    assert.strictEqual(hit({ mediaType: 'tv', year: 2024, extra: { genreIds: [18], originalLanguage: 'ko', countryCodes: ['KR'] } }), '电视剧/日韩剧/韩剧');
    assert.strictEqual(hit({ mediaType: 'movie', year: 2010, extra: { genreIds: [35], originalLanguage: 'fr', countryCodes: ['FR'] } }), '其它/未分类', '兜底规则');
    // 推荐规则样例预览：主要分支都落到细分类
    const preview = categoryLib.previewCategoryYaml(config.DEFAULT_CATEGORY_YAML);
    const byLabel = Object.fromEntries(preview.samples.map(x => [x.label, x.category]));
    assert.strictEqual(byLabel['华语动作电影'], '电影/华语电影/动作');
    assert.strictEqual(byLabel['美国科幻电影'], '电影/外语电影/科幻奇幻');
    assert.strictEqual(byLabel['日本动画电影'], '电影/动画电影/日漫');
    assert.strictEqual(byLabel['国产悬疑剧'], '电视剧/国产剧/犯罪悬疑');
    assert.strictEqual(byLabel['韩剧'], '电视剧/日韩剧/韩剧');
    assert.strictEqual(byLabel['真人秀综艺'], '电视剧/综艺');
    assert.ok(preview.dirs.length >= 30, '推荐规则目录应做细');
    const appSrcCat = require('fs').readFileSync(require('path').join(__dirname, 'public', 'app.js'), 'utf8');
    assert.ok(appSrcCat.includes('恢复推荐规则') && appSrcCat.includes('预览匹配示例')
      && appSrcCat.includes('规则字段说明与示例'), '设置页含推荐规则/预览/字段说明');
  });
  ok('分类规则校验指出行号', () => {
    assert.throws(() => categoryLib.parseCategoryYaml('- match: mediaType=movie, genre=不存在的类型\n  category: 电影/x'), /第 1 行 genre 不认识/);
    assert.throws(() => categoryLib.parseCategoryYaml('- match: mediaType=movie\n  category: 电影/x\n- match: country=XX\n  category: 电视剧/y'), /第 3 行 country 不认识/);
    assert.throws(() => categoryLib.parseCategoryYaml('- match: mediaType=movie, year=2029-2020\n  category: 电影/x'), /第 1 行 year 范围不对/);
    assert.throws(() => categoryLib.parseCategoryYaml('- match: foo=bar\n  category: 电影/x'), /第 1 行未知条件/);
    assert.throws(() => categoryLib.parseCategoryYaml('- match: mediaType=movie\n  category: ../x'), /第 2 行 category 不合法/);
    assert.ok(config.validatePatch({ organize: { categoryYaml: '- match: genre=99999\n  category: 电影/x' } }).includes('第 1 行'), '保存校验带行号');
  });
  ok('配置校验拦截非法值', () => {
    assert.ok(config.validatePatch({ tmdbLanguage: '中文' }));
    assert.ok(config.validatePatch({ dirCids: { root: 'abc' } }));
    assert.ok(config.validatePatch({ organize: { namingTemplate: '{foo}' } }));
    assert.ok(config.validatePatch({ network: { proxy: 'not-a-url' } }));
    assert.strictEqual(config.validatePatch({ network: { proxy: 'socks5://127.0.0.1:10808' } }), null);
    assert.strictEqual(config.validatePatch({ network: { proxy: 'env' } }), null);
    assert.strictEqual(config.validatePatch({ siteName: '测试站', wash: { sizeStrategy: 'smaller' } }), null);
  });
  ok('旧 TG 频道配置格式兼容（迁移解析）', () => {
    const list = config.normalizeChannels(['oldchan', { name: '@newchan', enabled: false }, { name: 'oldchan' }]);
    assert.deepStrictEqual(list, [{ name: 'oldchan', enabled: true }, { name: 'newchan', enabled: false }]);
  });
  ok('命名模板与 Season 目录', () => {
    assert.strictEqual(organize.applyTemplate('{title}.{year}.{quality}', { title: '片', year: 2024, quality: '2160p' }), '片.2024.2160p');
    assert.strictEqual(organize.seasonDirName(3), 'Season 03');
  });
  ok('洗版同级保留先到开关', () => {
    assert.strictEqual(pipeline.washDecision({ currentScore: 100, candidateScore: 100, enabled: true, keepEarlierOnTie: true }).wash, false);
    assert.strictEqual(pipeline.washDecision({ currentScore: 100, candidateScore: 100, enabled: true, keepEarlierOnTie: false }).wash, true);
  });
  await okAsync('设置保存/脱敏/恢复默认 + 首页接口', async () => {
    const server = require('./server');
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const savedSite = config.get().siteName;
    const savedChannels = config.get().tgChannels;
    try {
      const login = await fetch(base + '/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: config.get().adminPassword })
      });
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const H = { Cookie: cookie, 'Content-Type': 'application/json' };
      let r = await fetch(base + '/api/settings', { method: 'POST', headers: H, body: JSON.stringify({ siteName: '自检站名', wash: { enabled: false } }) });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(config.get().siteName, '自检站名');
      assert.strictEqual(config.get().wash.enabled, false);
      r = await fetch(base + '/api/settings', { method: 'POST', headers: H, body: JSON.stringify({ tmdbLanguage: '中文' }) });
      assert.strictEqual(r.status, 400, '非法语言应被校验拦截');
      const settings = await (await fetch(base + '/api/settings', { headers: H })).json();
      const dump = JSON.stringify(settings);
      for (const secret of [config.get().tmdbApiKey, config.get().pan115Cookie, config.get().adminPassword]) {
        if (secret) assert.ok(!dump.includes(secret), '设置接口不得下发凭据原文');
      }
      assert.ok(settings.settings.organize.categoryYaml.includes('动画电影'));
      assert.ok(settings.settings.organize.recommendedCategoryYaml.includes('华语电影/动作'), '设置下发推荐规则');
      r = await fetch(base + '/api/settings/category-preview', { method: 'POST', headers: H, body: JSON.stringify({ categoryYaml: settings.settings.organize.recommendedCategoryYaml }) });
      assert.strictEqual(r.status, 200, '分类预览接口可用');
      const catPreview = await r.json();
      assert.ok(catPreview.samples.some(x => x.category === '电视剧/日韩剧/韩剧'), '预览样例含韩剧细分类');
      r = await fetch(base + '/api/settings/category-preview', { method: 'POST', headers: H, body: JSON.stringify({ categoryYaml: '- match: genre=不存在\n  category: 电影/x' }) });
      assert.strictEqual(r.status, 400, '分类预览非法规则应报错');
      assert.ok((await r.json()).error.includes('第 1 行'), '预览报错指出行号');
      assert.ok(settings.settings.network && settings.settings.strm && settings.settings.homeSections);
      const site = await (await fetch(base + '/api/site')).json();
      assert.strictEqual(site.siteName, '自检站名');
      r = await fetch(base + '/api/settings/reset', { method: 'POST', headers: H });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(config.get().wash.enabled, true, '恢复默认后洗版应开启');
      assert.ok(config.get().adminPassword, '恢复默认保留管理员密码');
      assert.ok(config.get().tmdbApiKey || config.get().tmdbReadToken, '恢复默认保留 TMDB 凭据');
    } finally {
      config.save({ siteName: savedSite, tgChannels: savedChannels, wash: { ...config.get().wash, enabled: true } });
      await new Promise(r => server.close(r));
    }
  });


  console.log('多维画质判定（洗版严谨化）');
  ok('分辨率档位与像素/中文标注识别，不误判片名数字', () => {
    const score = t => quality.parseQuality(t).compareScore;
    assert.ok(score('片 2160p') > score('片 1440p'));
    assert.ok(score('片 1440p') > score('片 1080p'));
    assert.ok(score('片 1080p') > score('片 720p'));
    assert.ok(score('片 3840x2160') === score('片 2160p'));
    assert.ok(score('片 4K 超高清') === score('片 2160p'));
    assert.ok(score('片 超清') === score('片 1080p'));
    assert.strictEqual(quality.parseQuality('1917 决战时刻').detail.resolution.rank, 0, '片名年份数字不能冒充分辨率');
    assert.strictEqual(quality.parseQuality('2160 号房间').detail.resolution.rank, 0, '裸数字不能冒充分辨率');
  });
  ok('HDR 档位：DV > HDR10+ > HDR10 > SDR，中文杜比视界识别', () => {
    const score = t => quality.parseQuality(t).compareScore;
    assert.ok(score('片 2160p 杜比视界') > score('片 2160p HDR10+'));
    assert.ok(score('片 2160p HDR10+') > score('片 2160p HDR10'));
    assert.ok(score('片 2160p HDR') > score('片 2160p'));
    assert.ok(score('片.2160p.DV.WEB-DL') > score('片.2160p.HDR.WEB-DL'));
  });
  ok('片源档位：Remux/原盘 > BluRay/蓝光 > WEB-DL > WEBRip > HDTV > DVDRip', () => {
    const score = t => quality.parseQuality(t).compareScore;
    assert.ok(score('片 1080p 蓝光原盘') > score('片 1080p BluRay'));
    assert.ok(score('片 1080p 蓝光') > score('片 1080p WEB-DL'));
    assert.ok(score('片.1080p.WEB-DL') > score('片.1080p.WEBRip'));
    assert.ok(score('片 1080p WEBRip') > score('片 1080p HDTV'));
    assert.ok(score('片 1080p HDTV') > score('片 1080p DVDRip'));
  });
  ok('硬档位优先：分辨率先于 HDR/片源（默认顺序）', () => {
    const a = quality.parseQuality('片 2160p WEBRip AAC').compareScore;
    const b = quality.parseQuality('片 1080p REMUX DV Atmos 中字').compareScore;
    assert.ok(a > b, '默认维度顺序下 2160p 应先于 1080p 全优');
    const reordered = quality.parseQuality('片 1080p REMUX DV Atmos 中字', '', {
      dimensions: [{ key: 'source' }, { key: 'resolution' }, { key: 'hdr' }, { key: 'codec' }, { key: 'audio' }, { key: 'fps' }, { key: 'subtitle' }]
    }).compareScore;
    const reorderedA = quality.parseQuality('片 2160p WEBRip AAC', '', {
      dimensions: [{ key: 'source' }, { key: 'resolution' }, { key: 'hdr' }, { key: 'codec' }, { key: 'audio' }, { key: 'fps' }, { key: 'subtitle' }]
    }).compareScore;
    assert.ok(reordered > reorderedA, '维度顺序可调：片源优先时 Remux 应胜出');
  });
  ok('编码与体积：同体积 HEVC 优于 H.264，小体积 HEVC 不被体积误杀', () => {
    const hevc = quality.parseQuality('片 1080p WEB-DL H.265', '6GB');
    const h264 = quality.parseQuality('片 1080p WEB-DL H.264', '6GB');
    assert.ok(hevc.compareScore > h264.compareScore);
    assert.ok(quality.parseQuality('片 1080p WEB-DL AV1', '6GB').compareScore > hevc.compareScore);
    // 6GB HEVC 的等效码率高于 8GB H.264：编码维度先比，HEVC 胜
    assert.ok(hevc.compareScore > quality.parseQuality('片 1080p WEB-DL x264', '8GB').compareScore);
  });
  ok('音频/帧率/字幕维度与开关', () => {
    const score = (t, w) => quality.parseQuality(t, '', w).compareScore;
    assert.ok(score('片 1080p Atmos') > score('片 1080p TrueHD'));
    assert.ok(score('片 1080p DTS-HD MA') > score('片 1080p DTS'));
    assert.ok(score('片 1080p EAC3') > score('片 1080p AAC'));
    assert.ok(score('片 1080p 60fps') > score('片 1080p'));
    assert.ok(score('片 1080p 双语字幕') > score('片 1080p 中字'));
    assert.ok(score('片 1080p 中字') > score('片 1080p'));
    const noSub = { dimensions: quality.DIMENSION_KEYS.map(key => ({ key, enabled: key !== 'subtitle' })) };
    assert.strictEqual(score('片 1080p 中字', noSub), score('片 1080p', noSub), '字幕加分关闭后中字不再加分');
  });
  ok('枪版识别与排除，.ts 容器不误判', () => {
    assert.strictEqual(quality.parseQuality('片 2024 CAM 枪版').cam, true);
    assert.strictEqual(quality.parseQuality('片.2024.HDTS').cam, true);
    assert.strictEqual(quality.parseQuality('片.2024.1080p.WEB-DL.ts').cam, false, '.ts 扩展名不能误判枪版');
    const cam = quality.parseQuality('片 2160p CAM');
    const normal = quality.parseQuality('片 480p WEB-DL');
    assert.ok(cam.compareScore < normal.compareScore, '排除枪版时枪版应排最后');
    assert.strictEqual(cam.grade, '枪版');
  });
  ok('整包单集平均体积与版本标记', () => {
    const pack = quality.parseQuality('剧 全24集 1080p WEB-DL', '48GB');
    assert.strictEqual(pack.episodeCount, 24);
    assert.ok(Math.abs(pack.avgSizeMB - 2048) < 1);
    assert.strictEqual(quality.parseQuality('剧 S01E01-E12 1080p').episodeCount, 12);
    assert.ok(quality.parseQuality('片 1080p PROPER').compareScore > quality.parseQuality('片 1080p').compareScore);
    assert.ok(quality.parseQuality('片 1080p 导演剪辑版').compareScore > quality.parseQuality('片 1080p').compareScore);
  });
  ok('洗版严格更优：同档同分不洗，维度更优才洗', () => {
    const cur = quality.parseQuality('片 1080p WEB-DL H.264', '10GB').compareScore;
    const same = quality.parseQuality('片 1080p WEB-DL x264', '10.5GB').compareScore;
    const better = quality.parseQuality('片 1080p WEB-DL DV H.265', '10GB').compareScore;
    assert.strictEqual(pipeline.washDecision({ currentScore: cur, candidateScore: same, enabled: true }).wash, false);
    assert.strictEqual(pipeline.washDecision({ currentScore: cur, candidateScore: better, enabled: true }).wash, true);
  });
  ok('洗版维度配置校验', () => {
    assert.ok(config.validatePatch({ wash: { dimensions: [{ key: 'nope' }] } }));
    assert.ok(config.validatePatch({ wash: { dimensions: [{ key: 'resolution' }, { key: 'resolution' }] } }));
    assert.ok(config.validatePatch({ wash: { dimensions: quality.DIMENSION_KEYS.map(key => ({ key, enabled: false })) } }));
    assert.strictEqual(config.validatePatch({ wash: { excludeCam: true, dimensions: [{ key: 'source' }, { key: 'resolution', enabled: false }] } }), null);
    const normalized = config.normalizeWash({ qualityOrder: ['720p'], dimensions: [{ key: 'source' }] });
    assert.ok(!('qualityOrder' in normalized), '旧画质优先级字段应被清除');
    assert.strictEqual(normalized.dimensions.length, quality.DIMENSION_KEYS.length);
    assert.strictEqual(normalized.dimensions[0].key, 'source');
  });

  console.log('115 多端简化（只为同时在线）');
  ok('账号无用途/默认端字段，自动选端按在线与最近验证排序', () => {
    const cleaned = config.sanitizeAccount({ id: 'a1', app: 'tv', label: 'TV', cookie: 'UID=x', purpose: 'play', isDefaultPlay: true, online: true, lastSeenAt: 100 });
    assert.ok(!('purpose' in cleaned) && !('isDefaultPlay' in cleaned));
    const order = config.orderPan115Accounts([
      { id: 'dead', online: false, lastSeenAt: 9999, createdAt: 9 },
      { id: 'old', online: true, lastSeenAt: 100, createdAt: 1 },
      { id: 'fresh', online: true, lastSeenAt: 500, createdAt: 2 },
      { id: 'unknown', online: null, lastSeenAt: 0, createdAt: 3 }
    ]).map(a => a.id);
    assert.deepStrictEqual(order, ['fresh', 'old', 'unknown', 'dead']);
    const masked = config.masked();
    for (const a of masked.pan115Accounts) {
      assert.ok(!('purpose' in a) && !('isDefaultTransfer' in a) && !('isDefaultPlay' in a), '账号下发不得含用途/默认端');
      assert.ok('online' in a && 'lastSeenAt' in a && 'createdAt' in a);
    }
    assert.ok(!JSON.stringify(masked.wash).includes('qualityOrder'), '洗版配置不得再下发旧画质优先级');
    assert.ok(Array.isArray(masked.wash.dimensions) && masked.wash.dimensionMeta.length === quality.DIMENSION_KEYS.length);
    assert.ok(!('dailyTransferLimit' in masked) && !('dailyTransferSizeGB' in masked) && !('transferStats' in masked),
      '单日转存上限已移除，不得再下发');
    assert.strictEqual(config.validatePatch({ dailyTransferLimit: 1, dailyTransferSizeGB: 1 }), null,
      '旧单日上限字段残留应被忽略不报错');
  });

  console.log('日志系统（写入/过滤/脱敏）');
  ok('日志写入与级别/模块/关键词过滤', () => {
    logger.clear();
    logger.info('transfer', '转存完成：《自检电影》');
    logger.warn('subtitle', '字幕未补齐：缺凭据');
    logger.error('pan115', '115 接口错误', new Error('模拟错误'));
    assert.strictEqual(logger.query({}).list.length, 3);
    assert.strictEqual(logger.query({ level: 'error' }).list.length, 1);
    assert.strictEqual(logger.query({ module: 'subtitle' }).list[0].msg.includes('字幕'), true);
    assert.strictEqual(logger.query({ keyword: '自检电影' }).list.length, 1);
    assert.ok(logger.query({ level: 'error' }).list[0].detail.stack.includes('模拟错误'), '错误详情应含堆栈');
    assert.ok(logger.exportText({}).includes('[转存]'));
    assert.strictEqual(logger.query({}).source, 'db', '日志应存入数据库');
    assert.strictEqual(logger.query({}).total, 3);
  });
  ok('日志数据库：分页/增量/过期清理/清空', () => {
    logger.clear();
    for (let i = 1; i <= 5; i++) logger.info('system', '分页日志' + i);
    const page1 = logger.query({ limit: 2 });
    assert.strictEqual(page1.list.length, 2);
    assert.strictEqual(page1.hasMore, true);
    assert.strictEqual(page1.total, 5);
    const page2 = logger.query({ limit: 2, beforeId: page1.list[1].id });
    assert.strictEqual(page2.list.length, 2);
    assert.ok(page2.list[0].id < page1.list[1].id, 'beforeId 应向更旧翻页');
    const newer = logger.query({ sinceId: page1.list[0].id });
    assert.strictEqual(newer.list.length, 0, 'sinceId 增量应只取更新的');
    // 过期清理：插入一条 30 天前的日志（保留默认 14 天）
    db.insertLogs([{ at: Date.now() - 30 * 24 * 3600 * 1000, level: 'info', module: 'system', msg: '过期日志' }]);
    assert.strictEqual(logger.query({ keyword: '过期日志' }).total, 1);
    assert.ok(logger.cleanupExpired() >= 1, '应清理过期日志');
    assert.strictEqual(logger.query({ keyword: '过期日志' }).total, 0);
    assert.strictEqual(logger.query({}).total, 5, '未过期日志保留');
    logger.clear();
    assert.strictEqual(logger.query({}).total, 0, '清空应删数据库记录');
  });
  ok('日志数据库故障降级内存不崩', () => {
    logger.clear();
    logger._setStoreForTest(null);
    try {
      logger.info('system', '降级日志');
      const r = logger.query({ keyword: '降级日志' });
      assert.strictEqual(r.source, 'memory');
      assert.strictEqual(r.list.length, 1);
      assert.ok(logger.exportText({}).includes('降级日志'));
    } finally {
      logger._setStoreForTest(db);
      logger.clear();
    }
  });
  ok('日志脱敏：Cookie/Token/提取码/播放密钥不入日志', () => {
    logger.info('system', '测试 UID=abc123; CID=def456; SEID=ghi789 提取码：xy12 password=secret99', {
      cookie: 'UID=abc123', token: 'tok123', receiveCode: 'xy12', playKey: 'key123',
      nested: { apiKey: 'ak123', note: 'Bearer abc.def.ghi' }
    });
    const dump = JSON.stringify(logger.query({ keyword: '测试' }).list) + logger.exportText({});
    for (const secret of ['abc123', 'def456', 'ghi789', 'secret99', 'tok123', 'key123', 'ak123', 'abc.def.ghi']) {
      assert.ok(!dump.includes(secret), '日志不得包含凭据：' + secret);
    }
  });

  console.log('海报 / NFO 元数据');
  ok('NFO 格式：电影/剧集/每集，含 tmdb/imdb/演职/类型', () => {
    const movie = { title: '自检电影', originalTitle: 'Check Movie', year: 2024, overview: '简介<测试>', rating: 8.5,
      tmdbId: 123, mediaType: 'movie', poster: 'https://image.tmdb.org/t/p/w500/p.jpg', backdrop: null,
      genres: [{ name: '剧情' }], extra: { imdbId: 'tt1234567', cast: [{ name: '演员甲', role: '主角' }], directors: ['导演乙'], voteCount: 100 } };
    const nfo = metadata.buildMovieNfo(movie);
    assert.ok(nfo.includes('<movie>') && nfo.includes('<uniqueid type="tmdb" default="true">123</uniqueid>'));
    assert.ok(nfo.includes('<uniqueid type="imdb">tt1234567</uniqueid>') && nfo.includes('<actor>') && nfo.includes('演员甲'));
    assert.ok(nfo.includes('<genre>剧情</genre>') && nfo.includes('简介&lt;测试&gt;'), 'XML 必须转义');
    const tvNfo = metadata.buildTvShowNfo({ ...movie, mediaType: 'tv', extra: { ...movie.extra, status: 'Returning Series', creators: ['编剧丙'] } });
    assert.ok(tvNfo.includes('<tvshow>') && tvNfo.includes('<creator>编剧丙</creator>'));
    const epNfo = metadata.buildEpisodeNfo(movie, { season: 1, episode: 2, name: '第二集', overview: '集简介', airDate: '2024-01-02' });
    assert.ok(epNfo.includes('<episodedetails>') && epNfo.includes('<season>1</season>') && epNfo.includes('<episode>2</episode>'));
  });
  await okAsync('海报落盘（mock 图片）+ 已存在不覆盖 + 非图片拒绝', async () => {
    const fs = require('fs'); const path = require('path'); const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan115-poster-'));
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1), Buffer.from([0xff, 0xd9])]);
    const url = 'data:image/jpeg;base64,' + jpeg.toString('base64');
    const abs = path.join(dir, 'poster.jpg');
    assert.strictEqual(await metadata.downloadImage(url, abs, false), 'done');
    assert.ok(fs.existsSync(abs) && metadata.isImageBuffer(fs.readFileSync(abs)));
    assert.strictEqual(await metadata.downloadImage(url, abs, false), 'exists');
    await assert.rejects(() => metadata.downloadImage('data:text/plain;base64,' + Buffer.from('not image').toString('base64'), path.join(dir, 'x.jpg'), false), /不是图片/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await okAsync('ensureExtras：STRM 目录补 poster/movie.nfo，字幕无凭据明确降级', async () => {
    const fs = require('fs'); const path = require('path');
    const savedStrm = config.get().strm;
    const savedSubtitle = config.get().subtitle;
    config.save({
      strm: { ...savedStrm, outputDir: 'strm-check-tmp', syncPoster: true, syncNfo: true, syncSubtitles: true, forceRefreshMetadata: false },
      subtitle: { ...savedSubtitle, enabled: true, assrt: { enabled: true, token: '' }, opensubtitles: { enabled: true, apiKey: '', username: '', password: '' },
        subhd: { enabled: false }, zimuku: { enabled: false }, subdl: { enabled: true, apiKey: '' },
        subf2m: { enabled: false }, subtitlecat: { enabled: false } }
    });
    try {
      const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1), Buffer.from([0xff, 0xd9])]);
      const title = { id: 'movie:999005', tmdbId: 999005, mediaType: 'movie', title: '补齐测试片', originalTitle: '', year: 2024,
        poster: 'data:image/jpeg;base64,' + jpeg.toString('base64'), backdrop: null, overview: '简介', rating: 7,
        genres: [{ name: '剧情' }], extra: { cast: [{ name: '演员甲', role: '主角' }], imdbId: 'tt0000001' } };
      const relPath = '电影/华语电影/补齐测试片-2024-[tmdb=999005]/补齐测试片.2024.1080p.strm';
      const abs = path.join(strm.strmRoot(), relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'http://127.0.0.1/play/1?k=x\n');
      const extras = await metadata.ensureExtras(title, [{ relPath, season: 0, episode: 0 }]);
      assert.strictEqual(extras.poster, 'done');
      assert.strictEqual(extras.nfo, 'done');
      assert.strictEqual(extras.subtitle.state, 'no_source');
      assert.ok(extras.subtitle.detail.includes('ASSRT') && extras.subtitle.detail.includes('OpenSubtitles'), '无凭据应明确提示缺什么');
      assert.ok(fs.existsSync(path.join(path.dirname(abs), 'poster.jpg')));
      const nfo = fs.readFileSync(path.join(path.dirname(abs), 'movie.nfo'), 'utf8');
      assert.ok(nfo.includes('补齐测试片') && nfo.includes('999005'));
    } finally {
      config.save({ strm: savedStrm, subtitle: savedSubtitle });
      fs.rmSync(path.join(__dirname, 'strm-check-tmp'), { recursive: true, force: true });
    }
  });
  ok('STRM 输出目录：绝对路径允许且不存在自动创建，相对路径相对数据目录', () => {
    const fs = require('fs'); const path = require('path'); const os = require('os');
    const paths = require('./paths');
    const abs = path.join(os.tmpdir(), 'pan115-strm-abs-' + Date.now(), 'nested', 'strm');
    assert.strictEqual(config.validatePatch({ strm: { outputDir: abs } }), null);
    assert.ok(fs.existsSync(abs));
    assert.strictEqual(paths.resolveStrmDir(abs), abs);
    assert.strictEqual(paths.resolveStrmDir('strm'), path.join(paths.DATA_ROOT, 'strm'));
    assert.ok(config.validatePatch({ strm: { outputDir: '  ' } }));
    fs.rmSync(path.dirname(path.dirname(abs)), { recursive: true, force: true });
  });
  ok('飞牛授权文件夹：默认 STRM 目录取授权路径，其次共享目录', () => {
    const paths = require('./paths');
    assert.deepStrictEqual(paths.authorizedPaths({ TRIM_DATA_ACCESSIBLE_PATHS: '/vol1/1000/strm:/vol2/media' }),
      ['/vol1/1000/strm', '/vol2/media']);
    assert.strictEqual(paths.defaultStrmDir({ TRIM_DATA_ACCESSIBLE_PATHS: '/vol1/1000/strm' }), '/vol1/1000/strm');
    assert.strictEqual(paths.defaultStrmDir({ TRIM_DATA_SHARE_PATHS: '/vol1/@appshare/pan115/strm' }),
      '/vol1/@appshare/pan115/strm');
    assert.strictEqual(paths.defaultStrmDir({ PAN115_STRM_DIR: '/x', TRIM_DATA_ACCESSIBLE_PATHS: '/y' }), '/x');
    assert.strictEqual(paths.defaultStrmDir({}), '');
  });

  ok('STRM 播放地址带原扩展名 + 重写全部存量', () => {
    const fs = require('fs'); const path = require('path');
    assert.strictEqual(strm.extOf('片.2026.2160p.WEB-DL.H.265.mkv'), 'mkv');
    assert.strictEqual(strm.extOf('片.MP4'), 'mp4');
    assert.strictEqual(strm.extOf('无扩展名'), 'mkv');
    assert.strictEqual(strm.playPath(7, '钢铁侠.2008.mkv', 'k1'), '/d/7-k1.mkv?/' + encodeURIComponent('钢铁侠.2008.mkv'));
    assert.deepStrictEqual(strm.parsePlaySegment('7-k1.mkv'), { id: 7, key: 'k1' });
    assert.deepStrictEqual(strm.parsePlaySegment('7-Ab_C-d.mkv'), { id: 7, key: 'Ab_C-d' });
    assert.deepStrictEqual(strm.parsePlaySegment('7.mkv'), { id: 7, key: '' });
    assert.deepStrictEqual(strm.parsePlaySegment('7'), { id: 7, key: '' });
    assert.strictEqual(strm.parsePlaySegment('abc.mkv'), null);
    // server /play 解析兼容带/不带扩展名
    const srv = require('fs').readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
    assert.ok(srv.includes('parsePlaySegment') && srv.includes("'/d/'"), '/d/ 新格式与 /play/ 旧格式都应解析');
    const app = fs.readFileSync(path.join(__dirname, 'public/app.js'), 'utf8');
    assert.ok(app.includes('重写全部 STRM 地址') && app.includes('/api/settings/strm/rewrite'));
    // 重写：临时标题一条记录，旧格式内容被新地址覆盖
    const t = { id: 'movie:999099', tmdbId: 999099, mediaType: 'movie', title: '重写测试片', year: 2026 };
    db.upsertTitle(t);
    strm.removeStrmFiles(t.id);
    const relPath = '电影/重写测试片-2026/重写测试片.2026.strm';
    const id = db.addStrmFile({ titleId: t.id, fileId: 'fid-rw', pickcode: 'pk', fileName: '重写测试片.2026.mkv', relPath, playKey: 'rwkey', season: 0, episode: 0 });
    const abs = path.join(strm.strmRoot(), relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'http://127.0.0.1:3200/play/' + id + '?k=rwkey\n');
    const savedBase = config.get().publicBaseUrl;
    config.save({ publicBaseUrl: 'http://192.168.1.10:3200' });
    try {
      const r = strm.rewriteAllStrm('http://127.0.0.1:3200');
      assert.ok(r.total >= 1 && r.ok >= 1 && r.base === 'http://192.168.1.10:3200');
      const renamedRel = '电影/重写测试片-2026/重写测试片-2026.strm';
      assert.ok(!fs.existsSync(abs), '旧名 STRM 应已清理');
      assert.strictEqual(db.getStrmFile(id).relPath, renamedRel, '数据库 relPath 应更新为新命名');
      assert.strictEqual(fs.readFileSync(path.join(strm.strmRoot(), renamedRel), 'utf8').trim(),
        'http://192.168.1.10:3200/d/' + id + '-rwkey.mkv?/' + encodeURIComponent('重写测试片-2026.mkv'));
    } finally {
      config.save({ publicBaseUrl: savedBase });
      strm.removeStrmFiles(t.id);
    }
  });

  ok('STRM 画质命名（飞牛识别版本）', () => {
    assert.strictEqual(strm.strmFileName({ title: '饥饿游戏：收获日出', year: 2026 },
      { fromName: '饥饿游戏.2026.2160p.WEB-DL.H.265.DV.Atmos.mkv', toName: 'x.mkv' }),
      '饥饿游戏：收获日出-2026.2160p.WEB-DL.H265.DV.Atmos.strm');
    assert.strictEqual(strm.strmFileName({ title: '钢铁侠', year: 2008 },
      { fromName: '钢铁侠.2008.1080p.BluRay.X264.DTS-TnT.mkv' }),
      '钢铁侠-2008.1080p.BluRay.H264.SDR.DTS.strm');
    assert.strictEqual(strm.strmFileName({ title: '剧', year: 2025 },
      { fromName: '剧.S01E02.2160p.WEB-DL.HEVC.HDR10+.DDP5.1.mkv', season: 1, episode: 2 }),
      '剧-2025.S01E02.2160p.WEB-DL.H265.HDR10+.DDP.strm');
    // 多版本画质不同自然区分
    const a = strm.strmFileName({ title: '片', year: 2026 }, { fromName: '片.2160p.WEB-DL.H265.mkv' });
    const b = strm.strmFileName({ title: '片', year: 2026 }, { fromName: '片.1080p.BluRay.H264.mkv' });
    assert.notStrictEqual(a, b);
  });

  console.log('字幕（命名/季集匹配/解压/降级）');
  ok('字幕命名与语言识别', () => {
    assert.strictEqual(subtitle.subtitleFileName('a/b/片.2024.strm', 'srt', { language: 'chs' }), '片.2024.chs.srt');
    assert.strictEqual(subtitle.subtitleFileName('a/剧.S01E02.strm', 'ass', { language: 'cht' }), '剧.S01E02.cht.ass');
    assert.strictEqual(subtitle.detectLang('片.简体中文.srt'), 'chs');
    assert.strictEqual(subtitle.detectLang('片.繁體.cht.ass'), 'cht');
    assert.strictEqual(subtitle.detectLang('片.中英双语.srt'), 'bilingual');
  });
  ok('字幕季集匹配：精确集 > 整季包 > 错集', () => {
    const sb = { language: 'chs', format: 'any', strictness: 'normal' };
    const target = { title: '测试剧', originalTitle: '', year: 2025, season: 1, episode: 2 };
    const exact = subtitle.matchScore({ name: '测试剧.S01E02.简体.srt' }, target, sb);
    const pack = subtitle.matchScore({ name: '测试剧.第1季.全12集.简体.zip' }, target, sb);
    const wrong = subtitle.matchScore({ name: '测试剧.S01E05.简体.srt' }, target, sb);
    assert.ok(exact > pack && pack > wrong);
    assert.ok(exact >= subtitle.threshold(sb) && wrong < subtitle.threshold(sb));
  });
  ok('字幕内容校验与 GBK 转码', () => {
    const srt = Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHello\n');
    assert.ok(subtitle.decodeSubtitle(srt, 'srt').includes('Hello'));
    assert.strictEqual(subtitle.decodeSubtitle(Buffer.from('not a subtitle'), 'srt'), null);
    const gbk = Buffer.concat([Buffer.from('1\n00:00:01,000 --> 00:00:02,000\n'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\n')]);
    assert.ok(subtitle.decodeSubtitle(gbk, 'srt').includes('中文'));
    const ass = Buffer.from('[Script Info]\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,你好\n');
    assert.ok(subtitle.decodeSubtitle(ass, 'ass').includes('你好'));
  });
  await okAsync('zip 字幕包零依赖解压并按集拆分', async () => {
    const zlib = require('zlib');
    const makeZip = files => {
      const locals = [], centrals = [];
      let offset = 0;
      for (const f of files) {
        const name = Buffer.from(f.name, 'utf8');
        const data = Buffer.from(f.text, 'utf8');
        const comp = zlib.deflateRawSync(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
        local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
        locals.push(local, name, comp);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
        central.writeUInt16LE(8, 10); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
        centrals.push(central, name);
        offset += 30 + name.length + comp.length;
      }
      const centralSize = centrals.reduce((n, b) => n + b.length, 0);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
      eocd.writeUInt32LE(centralSize, 12); eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, ...centrals, eocd]);
    };
    const zip = makeZip([
      { name: '测试剧.S01E01.简体.srt', text: '1\n00:00:01,000 --> 00:00:02,000\n第一集\n' },
      { name: '测试剧.S01E02.简体.srt', text: '1\n00:00:01,000 --> 00:00:02,000\n第二集\n' },
      { name: '说明.txt', text: 'ignore' }
    ]);
    const files = await subtitle.subtitleFilesFromBuffer(zip, 'subs.zip');
    assert.strictEqual(files.length, 2);
    assert.ok(files[1].text.includes('第二集'));
    await assert.rejects(() => subtitle.subtitleFilesFromBuffer(Buffer.from('Rar!\\x1a\\x07\\x00'), 'x.rar'), /解压工具|无法/);
  });
  ok('字幕/日志配置校验与脱敏下发', () => {
    assert.ok(config.validatePatch({ subtitle: { language: 'en' } }));
    assert.ok(config.validatePatch({ log: { level: 'verbose' } }));
    assert.ok(config.validatePatch({ log: { retentionDays: 0 } }));
    assert.strictEqual(config.validatePatch({ subtitle: { language: 'cht', format: 'ass', strictness: 'strict' }, log: { level: 'warn', retentionDays: 30 } }), null);
    const masked = config.masked();
    assert.ok(masked.subtitle && masked.log, '设置应下发字幕与日志配置');
    assert.ok(!('token' in masked.subtitle.assrt) && !('apiKey' in masked.subtitle.opensubtitles) && !('password' in masked.subtitle.opensubtitles),
      '字幕凭据不得下发原文');
    assert.ok(masked.subtitle.subhd && masked.subtitle.zimuku && masked.subtitle.subdl
      && masked.subtitle.subf2m && masked.subtitle.subtitlecat, '设置应下发全部 7 个字幕渠道');
    assert.ok(!('password' in masked.subtitle.subhd) && !('cookie' in masked.subtitle.subhd)
      && !('cookie' in masked.subtitle.zimuku) && !('apiKey' in masked.subtitle.subdl),
      '新渠道凭据不得下发原文');
    assert.ok(config.validatePatch({ subtitle: { zimuku: { baseUrl: 'not-a-url' } } }), '字幕库站点地址应校验');
    assert.strictEqual(masked.subtitle.rateLimitPerMinute, config.get().subtitle.rateLimitPerMinute, '设置应下发字幕配额');
    assert.ok(config.validatePatch({ subtitle: { rateLimitPerMinute: 0 } }), '配额 0 应被校验拦截');
    assert.strictEqual(config.validatePatch({ subtitle: { rateLimitPerMinute: 5 } }), null);
  });
  ok('ASSRT 返回解析：无结果 subs={} / fileid 变体 / filelist={} 不报错', () => {
    // 实测样本（脱敏构造）：无结果时 subs 是空对象，曾导致 subs.map is not a function
    assert.deepStrictEqual(
      subtitle.parseAssrtSearch({ status: 0, sub: { result: 'succeed', subs: {}, action: 'search', keyword: '梦响年代 S01' } }), []);
    const a = subtitle.parseAssrtSearch({ status: 0, sub: { subs: [
      { id: 123, native_name: '测试剧.S01.简体.zip', videoname: '测试剧', lang: { desc: '简', langlist: { langchs: true } } },
      { fileid: 456, sub_name: '测试电影国配特效字幕.zip', videoname: 'Test', m_langn: '简体', m_lang: 'chs' },
      { sub_name: '无编号条目.zip' }
    ] } });
    assert.strictEqual(a.length, 2, '无 id/fileid 的条目应过滤');
    assert.strictEqual(a[0].id, 123); assert.strictEqual(a[0].lang, 'chs');
    assert.strictEqual(a[1].id, 456, 'fileid 变体应作为 id'); assert.strictEqual(a[1].name, '测试电影国配特效字幕.zip');
    // 详情：单文件 filelist={}，地址在顶层 url
    const urls = subtitle.parseAssrtDetail({ status: 0, sub: { subs: [
      { id: 456, filename: '测试电影.zip', url: 'https://example.com/a.zip', filelist: {} }
    ] } });
    assert.deepStrictEqual(urls, [{ url: 'https://example.com/a.zip', name: '测试电影.zip' }]);
    const urls2 = subtitle.parseAssrtDetail({ status: 0, sub: { subs: { 0: {
      filelist: { 0: { f: 'a.srt', url: 'https://example.com/a.srt' } }
    } } } });
    assert.strictEqual(urls2.length, 1, '对象形态的 subs/filelist 应兼容');
    assert.throws(() => subtitle.parseAssrtSearch({ status: 1, errmsg: 'token 无效' }), /ASSRT 搜索失败：token 无效/);
    assert.throws(() => subtitle.parseAssrtSearch(null), /返回无法解析/);
    assert.throws(() => subtitle.parseAssrtSearch({ status: 0, sub: { subs: 'oops' } }), /返回结构异常/);
    // OpenSubtitles 防御：data 缺失/对象形态
    assert.deepStrictEqual(subtitle.parseOsSearch({}), []);
    assert.strictEqual(subtitle.parseOsSearch({ data: [{ id: '1', attributes: { release: 'X.chs', language: 'zh-cn', files: { file_id: 9, file_name: 'x.srt' } } }] })[0].id, 9);
    assert.throws(() => subtitle.parseOsSearch(null), /返回无法解析/);
  });
  ok('新字幕渠道解析：SubDL/Subf2m/SubtitleCat/SubHD/字幕库样本', () => {
    // SubDL：整季包 + 双语识别；无 status 报错
    const dl = subtitle.parseSubdlSearch({ status: true, results: [{ name: 'Test Show', year: 2025 }],
      subtitles: [{ url: '/subtitle/1.zip', name: 'Test.Show.S01.chs&eng.zip',
        release_name: 'Test.Show.S01.1080p.WEB-DL', season: 1, full_season: 1 }] }, 'ZH');
    assert.strictEqual(dl.length, 1);
    assert.strictEqual(dl[0].lang, 'bilingual');
    assert.ok(dl[0].name.includes('S01') && dl[0].name.includes('全集'));
    assert.throws(() => subtitle.parseSubdlSearch({ status: false, message: 'invalid api key' }, 'ZH'), /SubDL 搜索失败/);
    // Subf2m：条目 + 语言 slug 过滤（英文丢弃、简中保留）
    const entries = subtitle.parseSubf2mEntries(
      '<div class="title"> <a href="/subtitles/test-movie">Test Movie (2024) </a> </div>');
    assert.deepStrictEqual(entries, [{ path: '/subtitles/test-movie', title: 'Test Movie', year: 2024 }]);
    const items = subtitle.parseSubf2mItems(
      "<li class='item'><a href='/subtitles/test-movie/chinese-bg-code/123'>x</a>"
      + "<ul class='scrolllist'><li>Test.Movie.2024.1080p.BluRay</li></ul></li>"
      + "<li class='item'><a href='/subtitles/test-movie/english/456'>y</a></li>",
      entries[0], { season: null });
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].lang, 'chs'); assert.strictEqual(items[0].id, '123');
    assert.throws(() => subtitle.parseSubf2mEntries('<title>Just a moment...</title>'), /Cloudflare/);
    // SubtitleCat：搜索条目 + 详情只保留中文 SRT
    const sc = subtitle.parseSubtitleCatSearch(
      '<a href="subs/999/Test-Movie.html">Test Movie (2024)</a>');
    assert.strictEqual(sc.length, 1); assert.strictEqual(sc[0].id, '999');
    const scd = subtitle.parseSubtitleCatDetail(
      '<a href="/subs/999/Test-Movie-zh-cn.srt">简</a><a href="/subs/999/Test-Movie-en.srt">英</a>'
      + '<a href="/subs/999/Test-Movie-zh-tw.srt">繁</a>', sc[0]);
    assert.strictEqual(scd.length, 2);
    assert.strictEqual(scd[0].lang, 'chs'); assert.strictEqual(scd[1].lang, 'cht');
    // SubHD：卡片解析语言/格式；CF 页报错
    const hd = subtitle.parseSubhdCards(
      "<a class=\"link-dark align-middle\" href='/a/AbC123'>测试剧 第一季</a>"
      + '<div class="view-text text-secondary"><a>Test.Show.S01E02.1080p.WEB-DL</a></div>'
      + '<div class="text-truncate py-2 f11"><span class="p-1 fw-bold">简体</span>'
      + '<span class="p-1 fw-bold">双语</span><span class="p-1 text-secondary">ass</span></div>');
    assert.strictEqual(hd.length, 1);
    assert.strictEqual(hd[0].id, 'AbC123'); assert.strictEqual(hd[0].lang, 'bilingual');
    assert.strictEqual(hd[0].ext, 'ass');
    assert.throws(() => subtitle.parseSubhdCards('<html>Just a moment... cf-chl</html>'), /Cloudflare/);
    // 字幕库：搜索详情链接 + 详情下载链接/语言
    const zm = subtitle.parseZimukuSearch('<a href="/detail/123.html">测试电影字幕</a>');
    assert.strictEqual(zm.length, 1);
    const zmd = subtitle.parseZimukuDetail(
      '<div>简体中文 ass <a href="/dld/456.html">下载</a> 测试电影.2024.简体.ass</div>',
      'https://zimuku.org/detail/123.html', '测试电影');
    assert.strictEqual(zmd.length, 1);
    assert.strictEqual(zmd[0].lang, 'chs'); assert.strictEqual(zmd[0].ext, 'ass');
    assert.ok(zmd[0].download.href.endsWith('/dld/456.html'));
  });
  await okAsync('字幕配额限速：滑动窗口超限排队等待', async () => {
    let t = 0; const waits = [];
    const limiter = subtitle.createRateLimiter({
      windowMs: 60000, now: () => t,
      sleepFn: async ms => { waits.push(ms); t += ms; },
      onWait: w => waits.push('wait:' + w.used + '/' + w.limit)
    });
    for (let i = 0; i < 5; i++) {
      const r = await limiter.acquire('assrt', 5, 'ASSRT 搜索');
      assert.strictEqual(r.used, i + 1); assert.strictEqual(r.waitedMs, 0);
    }
    const sixth = await limiter.acquire('assrt', 5, 'ASSRT 搜索'); // 第 6 次应排队到窗口滑过
    assert.ok(sixth.waitedMs >= 60000, '超限应等待约 60 秒，实际 ' + sixth.waitedMs);
    assert.strictEqual(sixth.used, 1);
    assert.ok(waits.includes('wait:5/5'), '排队应有回调记录');
    const other = await limiter.acquire('opensubtitles', 5, 'OS 搜索'); // 不同源独立窗口
    assert.strictEqual(other.waitedMs, 0);
    assert.strictEqual(subtitle.rateLimitPerMinute(), config.get().subtitle.rateLimitPerMinute || 5);
  });


  console.log('资源识别分组（一集一链接合并）');
  const resourceGroup = require('./resource-group');
  ok('同来源同规格单集合并、缺集识别、整包不合并', () => {
    const title = { mediaType: 'tv', title: '云初令' };
    const list = [5, 7, 8, 10].map(e => ({
      id: e, name: '云初令 (2026) S01E' + String(e).padStart(2, '0') + ' 4K WEB-DL DDP 5 1',
      sizeText: '1.2GB', source: 'TG·QukanMovie', shareCode: 'ep' + e, score: 54
    }));
    list.push({ id: 99, name: '云初令 (2026) 全24集 1080p WEB-DL', sizeText: '30GB', source: 'TG·x', shareCode: 'pack1', score: 40 });
    list.push({ id: 100, name: '云初令 (2026) S01E05 1080p WEB-DL', sizeText: '0.8GB', source: 'TG·QukanMovie', shareCode: 'ep5b', score: 40 });
    const groups = resourceGroup.groupResources(list, title);
    const eps = groups.find(g => g.kind === 'episodes' && g.items.length === 4);
    assert.ok(eps, '4 条单集应合并为一组');
    assert.deepStrictEqual(eps.episodes, [5, 7, 8, 10]);
    assert.deepStrictEqual(eps.missing, [6, 9], '缺集应识别');
    assert.strictEqual(eps.label, 'S01 共 4 集');
    assert.ok(Math.abs(eps.totalSizeMB - 4 * 1.2 * 1024) < 1, '总体积应汇总');
    const pack = groups.find(g => g.kind === 'pack');
    assert.ok(pack && pack.items.length === 1 && pack.episodeCount === 24, '整包保持单条');
    assert.strictEqual(groups[0].kind, 'pack', '整包优先排序');
    const other = groups.find(g => g.kind === 'episodes' && g.items.length === 1);
    assert.ok(other, '不同规格单集不并入同组');
  });
  ok('电影不误合并、自动选最佳优先整包其次集数最全', () => {
    const movieGroups = resourceGroup.groupResources([
      { id: 1, name: '片 2024 2160p WEB-DL', source: 'TG·a', shareCode: 'm1' },
      { id: 2, name: '片 2024 2160p WEB-DL', source: 'TG·a', shareCode: 'm2' }
    ], { mediaType: 'movie', title: '片' });
    assert.strictEqual(movieGroups.length, 2, '电影各自单条');
    const title = { mediaType: 'tv', title: '剧' };
    const eps = [1, 2, 3].map(e => ({ id: e, name: '剧 S01E0' + e + ' 2160p WEB-DL', sizeText: '2GB', source: 'TG·a', shareCode: 'e' + e }));
    const pickedEps = resourceGroup.pickBestGroup(eps, title);
    assert.deepStrictEqual(pickedEps.resourceIds, [1, 2, 3], '无整包时选集数最全单集组');
    const withPack = [...eps, { id: 9, name: '剧 全3集 1080p WEB-DL', sizeText: '6GB', source: 'TG·b', shareCode: 'p9' }];
    assert.deepStrictEqual(resourceGroup.pickBestGroup(withPack, title).resourceIds, [9], '有整包优先整包');
  });
  await okAsync('一键全部转存 mock：多集落位同一 Season、坏链换同集、幂等跳过已入库', async () => {
    const t = { id: 'tv:999010', tmdbId: 999010, mediaType: 'tv', title: '分组剧', year: 2026, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], seasons: [{ season: 1, episodes: 3 }], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    const stale = db.getSubscription(t.id);
    if (stale) db.deleteSubscription(stale.id);
    strm.removeStrmFiles(t.id);
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
    db.upsertTitle(t);
    db.upsertResources(t.id, [
      { panType: '115', url: 'https://115.com/s/grpE1', shareCode: 'grpE1', receiveCode: '', name: '分组剧 (2026) S01E01 4K WEB-DL DDP 5 1', sizeText: '1.2GB', source: 'TG·QukanMovie' },
      { panType: '115', url: 'https://115.com/s/grpE2bad', shareCode: 'grpE2bad', receiveCode: '', name: '分组剧 (2026) S01E02 4K WEB-DL DDP 5 1', sizeText: '1.2GB', source: 'TG·QukanMovie' },
      { panType: '115', url: 'https://115.com/s/grpE3', shareCode: 'grpE3', receiveCode: '', name: '分组剧 (2026) S01E03 4K WEB-DL DDP 5 1', sizeText: '1.2GB', source: 'TG·QukanMovie' },
      { panType: '115', url: 'https://115.com/s/grpE2alt', shareCode: 'grpE2alt', receiveCode: '', name: '分组剧 (2026) S01E02 1080p WEB-DL', sizeText: '0.8GB', source: 'TG·other' }
    ]);
    const ids = db.listResources(t.id).filter(r => r.source === 'TG·QukanMovie').map(r => r.id);
    assert.strictEqual(ids.length, 3);
    const keep = { shareInfo: pan.shareInfo, shareList: pan.shareList, shareReceive: pan.shareReceive, listRecursive: pan.listRecursive };
    const received = [];
    const workFiles = new Map();
    pan.shareInfo = async code => {
      if (code === 'grpE2bad') throw Object.assign(new Error('分享提取码错误'), { errno: 4100008, dead: true });
      return { title: '分组剧', fileCount: 1, list: [{}] };
    };
    pan.shareList = async code => {
      if (code === 'grpE2bad') throw Object.assign(new Error('分享提取码错误'), { errno: 4100008, dead: true });
      return { count: 1, list: [{ id: 'sf-' + code, name: code + '.mkv', isDir: false }] };
    };
    pan.shareReceive = async (code, rc, fileIds, workDirId) => {
      received.push(code);
      const ep = code === 'grpE1' ? 'E01' : code === 'grpE3' ? 'E03' : 'E02';
      workFiles.set(workDirId, [{ id: 'file-' + code, name: '分组剧.S01' + ep + '.2160p.WEB-DL.mkv', size: 1200, pickcode: 'pk-' + code, isDir: false }]);
      return { ok: true };
    };
    pan.listRecursive = async dirId => workFiles.get(dirId) || [];
    try {
      const sub = db.createSubscription(t.id);
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200', { preferredResourceIds: ids });
      const after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'done', JSON.stringify(after.detail.events));
      assert.ok(received.includes('grpE1') && received.includes('grpE3') && received.includes('grpE2alt'), '坏链 E02 应换同集备选: ' + received.join(','));
      assert.ok(db.listResources(t.id).find(r => r.shareCode === 'grpE2bad').dead, '坏链应标记');
      const strms = db.listStrmFiles(t.id);
      assert.strictEqual(strms.length, 3, '应生成 3 个 STRM');
      assert.ok(strms.every(f => f.relPath.includes('Season 01')), '全部落位同一 Season 目录');
      assert.deepStrictEqual(strms.map(f => f.episode).sort(), [1, 2, 3]);
      assert.deepStrictEqual(after.detail.missingEpisodes, []);
      // 幂等：再次一键全部转存不重复转存
      const before = received.length;
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200', { preferredResourceIds: ids });
      assert.strictEqual(received.length, before, '已入库集不应重复转存');
      assert.strictEqual(db.listStrmFiles(t.id).length, 3);
      db.deleteSubscription(sub.id);
    } finally {
      Object.assign(pan, keep);
      strm.removeStrmFiles(t.id);
      db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
      db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
    }
  });

  console.log('流水线审计修复（洗版范围/候选重判/并发锁/确定性失败）');
  process.env.PAN115_RETRY_DELAYS_MS = '1,1';
  process.env.PAN115_TRANSFER_SETTLE_MS = '1';
  process.env.PAN115_SEARCH_AGAIN_MS = '60000';
  process.env.PAN115_RETRY_LATER_MS = '60000';
  const auditSavedStrm = JSON.parse(JSON.stringify(config.get().strm || {}));
  const auditSavedSubtitle = JSON.parse(JSON.stringify(config.get().subtitle || {}));
  config.save({ strm: { ...auditSavedStrm, syncPoster: false, syncNfo: false }, subtitle: { ...auditSavedSubtitle, enabled: false } });
  const auditKeep = { shareInfo: pan.shareInfo, shareList: pan.shareList, shareReceive: pan.shareReceive, listRecursive: pan.listRecursive, move: pan.move, listDir: pan.listDir, ensureDir: pan.ensureDir };
  const auditSetup = (t, resources) => {
    const stale = db.getSubscription(t.id);
    if (stale) db.deleteSubscription(stale.id);
    strm.removeStrmFiles(t.id);
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
    db.upsertTitle(t);
    if (resources && resources.length) db.upsertResources(t.id, resources);
    return db.createSubscription(t.id);
  };
  const auditCleanup = async t => {
    const sub = db.getSubscription(t.id);
    if (sub) await pipeline.cancelSubscription(sub.id, { deleteFiles: false }).catch(() => db.deleteSubscription(sub.id));
    strm.removeStrmFiles(t.id);
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
    db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
    Object.assign(pan, auditKeep);
  };
  const auditMock = fileByCode => {
    const received = [], moves = [], workFiles = new Map();
    pan.shareInfo = async code => {
      const spec = fileByCode[code];
      if (spec && spec.error) throw spec.error;
      return { title: '审计', fileCount: 1, list: [{}] };
    };
    pan.shareList = async code => {
      const spec = fileByCode[code];
      if (spec && spec.error) throw spec.error;
      return { count: 1, list: [{ id: 'sf-' + code, name: (spec && spec.file) || code + '.mkv', isDir: !!(spec && spec.folder) }] };
    };
    pan.shareReceive = async (code, rc, ids, workDirId) => {
      received.push(code);
      const spec = fileByCode[code] || {};
      workFiles.set(workDirId, spec.files || [{ id: 'file-' + code, name: spec.file || code + '.mkv', size: 1000, pickcode: 'pk-' + code, isDir: false }]);
      return { ok: true };
    };
    pan.listRecursive = async dirId => workFiles.get(dirId) || [];
    pan.move = async (cid, ids) => { moves.push({ cid: String(cid), ids: ids.map(String) }); return { moved: ids.length }; };
    return { received, moves };
  };
  const auditRes = (code, name) => ({ panType: '115', url: 'https://115.com/s/' + code, shareCode: code, receiveCode: '', name, sizeText: '1GB', source: 'TG·audit' });
  const auditIds = (t, codes) => codes.map(c => db.listResources(t.id).find(r => r.shareCode === c).id);

  await okAsync('审计1：手动组补新季 merge 不误洗旧季，洗旧季只替换目标季/集且 usedScore 不虚高', async () => {
    const t = { id: 'tv:999040', tmdbId: 999040, mediaType: 'tv', title: '审计剧', year: 2026, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    auditSetup(t, [
      auditRes('auS1E1', '审计剧 S01E01 1080p WEB-DL'), auditRes('auS1E2', '审计剧 S01E02 1080p WEB-DL'),
      auditRes('auS2E1', '审计剧 S02E01 2160p WEB-DL'), auditRes('auS2E2', '审计剧 S02E02 2160p WEB-DL'),
      auditRes('auS1E1b', '审计剧 S01E01 2160p WEB-DL'), auditRes('auS1E2b', '审计剧 S01E02 2160p WEB-DL')
    ]);
    const fileByCode = {};
    for (const [code, ep] of [['auS1E1', 'S01E01.1080p'], ['auS1E2', 'S01E02.1080p'], ['auS2E1', 'S02E01.2160p'], ['auS2E2', 'S02E02.2160p'], ['auS1E1b', 'S01E01.2160p'], ['auS1E2b', 'S01E02.2160p']]) {
      fileByCode[code] = { file: '审计剧.' + ep + '.WEB-DL.mkv' };
    }
    const { moves } = auditMock(fileByCode);
    try {
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200', { preferredResourceIds: auditIds(t, ['auS1E1', 'auS1E2']) });
      let after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'done', JSON.stringify(after.detail.events));
      const s1FileIds = db.listStrmFiles(t.id).map(f => String(f.fileId)).sort();
      const score1080 = after.detail.usedScore;
      // 补新季：不得洗掉旧季
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200', { preferredResourceIds: auditIds(t, ['auS2E1', 'auS2E2']) });
      after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'done', JSON.stringify(after.detail.events));
      assert.strictEqual(db.listStrmFiles(t.id).length, 4, '新旧季共 4 集');
      assert.deepStrictEqual(db.listStrmFiles(t.id).filter(f => f.season === 1).map(f => String(f.fileId)).sort(), s1FileIds, '旧季文件不得被替换');
      assert.ok(!moves.some(m => m.cid === '400'), '补新季不得把旧文件移入冗余: ' + JSON.stringify(moves));
      assert.ok(!(after.detail.washHistory || []).length, '补新季不写洗版历史');
      assert.strictEqual(after.detail.usedScore, score1080, '补新季 merge 后 usedScore 不得虚高到新季分');
      assert.ok(!after.detail.preferredResourceIds, '成功出口清理 preferred 残留');
      const s2FileIds = db.listStrmFiles(t.id).filter(f => f.season === 2).map(f => String(f.fileId)).sort();
      // 洗旧季：只替换 S01，S02 不动
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200', { preferredResourceIds: auditIds(t, ['auS1E1b', 'auS1E2b']) });
      after = db.getSubscription(t.id);
      assert.strictEqual(db.listStrmFiles(t.id).length, 4);
      assert.deepStrictEqual(db.listStrmFiles(t.id).filter(f => f.season === 2).map(f => String(f.fileId)).sort(), s2FileIds, '洗 S01 不得动 S02');
      assert.notDeepStrictEqual(db.listStrmFiles(t.id).filter(f => f.season === 1).map(f => String(f.fileId)).sort(), s1FileIds, 'S01 应已替换');
      const redundantMoves = moves.filter(m => m.cid === '400').flatMap(m => m.ids).sort();
      assert.deepStrictEqual(redundantMoves, s1FileIds, '只有旧 S01 文件移入冗余');
      assert.strictEqual((after.detail.washHistory || []).length, 1, '洗版成功后才写一条历史');
      assert.deepStrictEqual(after.detail.washHistory[0].scope.sort(), ['1:1', '1:2'], '洗版范围限目标季/集');
    } finally { await auditCleanup(t); }
  });

  await okAsync('审计2：自动组洗版替换已入库集，低分组缺集补齐与洗版解耦', async () => {
    const t = { id: 'tv:999041', tmdbId: 999041, mediaType: 'tv', title: '审计自动剧', year: 2026, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    auditSetup(t, [
      auditRes('aaE1old', '审计自动剧 S01E01 1080p WEB-DL'),
      auditRes('aaE1hi', '审计自动剧 S01E01 2160p WEB-DL'), auditRes('aaE2hi', '审计自动剧 S01E02 2160p WEB-DL'),
      auditRes('aaE1lo', '审计自动剧 S01E01 720p WEB-DL'), auditRes('aaE2lo', '审计自动剧 S01E02 720p WEB-DL')
    ]);
    const fileByCode = {};
    for (const [code, ep] of [['aaE1old', 'S01E01.1080p'], ['aaE1hi', 'S01E01.2160p'], ['aaE2hi', 'S01E02.2160p'], ['aaE1lo', 'S01E01.720p'], ['aaE2lo', 'S01E02.720p']]) {
      fileByCode[code] = { file: '审计自动剧.' + ep + '.WEB-DL.mkv' };
    }
    auditMock(fileByCode);
    try {
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200', { preferredResourceId: auditIds(t, ['aaE1old'])[0] });
      assert.strictEqual(db.listStrmFiles(t.id).length, 1);
      const oldE1 = String(db.listStrmFiles(t.id)[0].fileId);
      // 自动选 2160 组：洗版应真正替换已入库 E01 并补 E02
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      let after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'done', JSON.stringify(after.detail.events));
      assert.strictEqual(db.listStrmFiles(t.id).length, 2);
      assert.notStrictEqual(String(db.listStrmFiles(t.id).find(f => f.episode === 1).fileId), oldE1, '自动洗版必须替换已入库集');
      const hiE1 = String(db.listStrmFiles(t.id).find(f => f.episode === 1).fileId);
      const hiScore = after.detail.usedScore;
      // 制造缺集 + 只剩低分组：低分不得洗 E01，但必须补 E02
      db.deleteStrmFile(db.listStrmFiles(t.id).find(f => f.episode === 2).id);
      for (const id of auditIds(t, ['aaE1old', 'aaE1hi', 'aaE2hi'])) db.markResourceDead(id, '审计测试标记');
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      after = db.getSubscription(t.id);
      assert.strictEqual(db.listStrmFiles(t.id).length, 2, '低分组也应补齐缺集');
      assert.strictEqual(String(db.listStrmFiles(t.id).find(f => f.episode === 1).fileId), hiE1, '低分组不得洗掉高画质已入库集');
      assert.ok(after.detail.usedScore < hiScore, '只补集后 usedScore 不得虚高保留高分');
      assert.deepStrictEqual(after.detail.missingEpisodes, []);
    } finally { await auditCleanup(t); }
  });

  await okAsync('审计2b：单集组缺集不卡死 done，安排定时补集', async () => {
    const t = { id: 'tv:999044', tmdbId: 999044, mediaType: 'tv', title: '审计缺集剧', year: 2026, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    auditSetup(t, [auditRes('amE1', '审计缺集剧 S01E01 1080p WEB-DL'), auditRes('amE2bad', '审计缺集剧 S01E02 1080p WEB-DL')]);
    auditMock({
      amE1: { file: '审计缺集剧.S01E01.1080p.WEB-DL.mkv' },
      amE2bad: { error: Object.assign(new Error('分享链接不存在或已被取消'), { errno: 4100010, dead: true }) }
    });
    try {
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200', { preferredResourceIds: auditIds(t, ['amE1', 'amE2bad']) });
      const after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'done');
      assert.deepStrictEqual(after.detail.missingEpisodes, [2]);
      assert.ok(pipeline.hasRetryTimer(t.id), '缺集应安排定时重试/再找，不能卡死 done');
      assert.ok(!after.detail.preferredResourceIds, '缺集出口清理 preferred');
    } finally { await auditCleanup(t); }
  });

  await okAsync('审计3：手动指定坏链后逐条重判，不自动用更差资源洗版；指定不可用明确停住', async () => {
    const t = { id: 'movie:999042', tmdbId: 999042, mediaType: 'movie', title: '审计电影', year: 2024, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    auditSetup(t, [
      auditRes('acOld', '审计电影 1080p WEB-DL'),
      auditRes('acPickBad', '审计电影 2160p WEB-DL'),
      auditRes('acWorse', '审计电影 720p WEB-DL'),
      auditRes('acBetter', '审计电影 2160p BluRay')
    ]);
    const { received } = auditMock({
      acOld: { file: '审计电影.2024.1080p.WEB-DL.mkv' },
      acPickBad: { error: Object.assign(new Error('分享链接不存在或已被取消'), { errno: 4100010, dead: true }) },
      acWorse: { file: '审计电影.2024.720p.WEB-DL.mkv' },
      acBetter: { file: '审计电影.2024.2160p.BluRay.mkv' }
    });
    try {
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200', { preferredResourceId: auditIds(t, ['acOld'])[0] });
      const oldFile = String(db.listStrmFiles(t.id)[0].fileId);
      // 先把更优资源标坏链隔离，只剩更差备选：手动指定坏链后不得用 720 洗 1080
      db.markResourceDead(auditIds(t, ['acBetter'])[0], '审计测试隔离');
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200', { preferredResourceId: auditIds(t, ['acPickBad'])[0] });
      let after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'done', JSON.stringify(after.detail.events));
      assert.strictEqual(String(db.listStrmFiles(t.id)[0].fileId), oldFile, '更差备选不得洗版');
      assert.ok(!received.includes('acWorse'), '更差备选转存前应被洗版判定拦下');
      assert.ok(!after.detail.preferredResourceId, '终局清理 preferred');
      assert.ok(!(after.detail.washHistory || []).length, '未洗版不写历史');
      // 指定已坏链资源：明确停住，不改选
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200', { preferredResourceId: auditIds(t, ['acPickBad'])[0] });
      after = db.getSubscription(t.id);
      assert.ok(/指定资源已不可用/.test(after.detail.lastError || ''), after.detail.lastError);
      assert.ok(!after.detail.preferredResourceId);
      assert.strictEqual(String(db.listStrmFiles(t.id)[0].fileId), oldFile);
    } finally { await auditCleanup(t); }
  });

  await okAsync('审计4：整理全局锁/建目录串行/title 占用时 skip 与 cancel 被拦', async () => {
    let active = 0, maxActive = 0;
    const job = () => pipeline.withOrganizeLock(async () => {
      active++; maxActive = Math.max(maxActive, active);
      await pipeline.withOrganizeLock(async () => {}); // 可重入不死锁
      await new Promise(r => setTimeout(r, 10));
      active--;
    });
    await Promise.all([job(), job(), job()]);
    assert.strictEqual(maxActive, 1, '整理全局锁必须串行');
    // ensureDirs 并发串行建目录
    const savedDirCids = JSON.parse(JSON.stringify(config.get().dirCids || {}));
    const savedCatCids = JSON.parse(JSON.stringify(config.get().categoryCids || {}));
    let dirActive = 0, dirMax = 0, seq = 7000;
    const dirIds = new Map();
    pan.ensureDir = async (pid, name) => {
      dirActive++; dirMax = Math.max(dirMax, dirActive);
      await new Promise(r => setTimeout(r, 2));
      dirActive--;
      const k = pid + '/' + name;
      if (!dirIds.has(k)) dirIds.set(k, String(++seq));
      return { id: dirIds.get(k), created: true };
    };
    try {
      config.save({ dirCids: {}, categoryCids: {} });
      const all = await Promise.all([pipeline.ensureDirs(), pipeline.ensureDirs(), pipeline.ensureDirs()]);
      assert.strictEqual(dirMax, 1, 'ensureDirs 必须全局串行');
      assert.ok(all.every(d => d.root === all[0].root && d.pending === all[0].pending), '并发 ensureDirs 结果一致');
    } finally {
      config.save({ dirCids: savedDirCids, categoryCids: savedCatCids });
      pan.ensureDir = auditKeep.ensureDir;
    }
    // organizePending 并发串行（离线回调同路）
    let listActive = 0, listMax = 0;
    pan.listDir = async () => {
      listActive++; listMax = Math.max(listMax, listActive);
      await new Promise(r => setTimeout(r, 5));
      listActive--;
      return { count: 0, list: [] };
    };
    try {
      await Promise.all([pipeline.organizePending('http://127.0.0.1:3200'), pipeline.organizePending('http://127.0.0.1:3200')]);
      assert.strictEqual(listMax, 1, 'organizePending 并发必须串行');
    } finally { pan.listDir = auditKeep.listDir; }
    // title 占用时 skip/cancel 检查
    const t = { id: 'movie:999045', tmdbId: 999045, mediaType: 'movie', title: '审计锁片', year: 2024, extra: { genreIds: [18], originalLanguage: 'zh' } };
    const sub = auditSetup(t, []);
    try {
      assert.ok(pipeline.tryAcquireTitle(t.id));
      assert.throws(() => pipeline.skipReview(sub.id), /正在处理中/);
      await assert.rejects(pipeline.cancelSubscription(sub.id, { deleteFiles: false }), /正在处理中/);
      pipeline.releaseTitle(t.id);
      assert.ok(pipeline.skipReview(sub.id), '释放后 skip 可执行');
    } finally { pipeline.releaseTitle(t.id); await auditCleanup(t); }
  });

  await okAsync('审计6：分享内无视频确定性不可用不临时重试，标记后走再找；临时重试有上限', async () => {
    const t = { id: 'movie:999043', tmdbId: 999043, mediaType: 'movie', title: '审计无视频片', year: 2024, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    auditSetup(t, [auditRes('anNoVideo', '审计无视频片 1080p WEB-DL')]);
    const { received } = auditMock({
      anNoVideo: { folder: true, file: '审计无视频片', files: [{ id: 'txt1', name: '说明.txt', size: 10, isDir: false }] }
    });
    try {
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      const after = db.getSubscription(t.id);
      assert.strictEqual(received.filter(c => c === 'anNoVideo').length, 1, '确定性无视频不得临时重试同一条');
      const res = db.listResources(t.id)[0];
      assert.ok(res.dead && /无视频/.test(res.deadReason || ''), '应标记不可用: ' + JSON.stringify(res));
      assert.strictEqual(after.status, 'waiting');
      assert.ok(/自动再找/.test(after.detail.lastError || ''), after.detail.lastError);
      assert.ok(pipeline.hasRetryTimer(t.id), '应安排再找新资源');
    } finally { await auditCleanup(t); }
    // 临时失败重试上限：上限 0 时一轮失败即改长间隔再找
    const t2 = { id: 'movie:999046', tmdbId: 999046, mediaType: 'movie', title: '审计临时失败片', year: 2024, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    auditSetup(t2, [auditRes('anFlaky', '审计临时失败片 1080p WEB-DL')]);
    auditMock({ anFlaky: { error: Object.assign(new Error('115 请求超时'), { code: 'NETWORK' }) } });
    process.env.PAN115_MAX_TEMP_RETRIES = '0';
    try {
      await pipeline.processSubscription(t2.id, 'http://127.0.0.1:3200');
      const after = db.getSubscription(t2.id);
      assert.strictEqual(after.status, 'waiting');
      assert.ok(/上限/.test(after.detail.lastError || ''), after.detail.lastError);
      assert.ok(!db.listResources(t2.id)[0].dead, '临时失败不标坏链');
      assert.ok(pipeline.hasRetryTimer(t2.id));
    } finally {
      delete process.env.PAN115_MAX_TEMP_RETRIES;
      await auditCleanup(t2);
    }
  });

  config.save({ strm: auditSavedStrm, subtitle: auditSavedSubtitle });

  console.log('全流程优化（订阅卡片/幂等/恢复）');
  ok('订阅卡片：红框摘要/动态已删，STRM 列表保留', () => {
    const appJs = require('fs').readFileSync(require('path').join(__dirname, 'public', 'app.js'), 'utf8');
    assert.ok(appJs.includes('strm-list'), '应恢复 STRM 文件列表');
    assert.ok(!appJs.includes('extras-line'), '红框摘要框不应回退');
    const subsSection = appJs.slice(appJs.indexOf('async function renderSubs'), appJs.indexOf('/* ---------------- 整理'));
    assert.ok(!subsSection.includes('detail.events') && !subsSection.includes('d.events.map'), '动态行不应显示');
  });
  ok('STRM 同路径重复生成只更新不新增', () => {
    const t = { id: 'movie:999099', tmdbId: 999099, mediaType: 'movie', title: '去重测试', year: 2024, extra: {} };
    db.upsertTitle(t);
    const a = db.addStrmFile({ titleId: t.id, fileId: '1', relPath: '电影/去重测试.strm', playKey: 'k1', fileName: 'a.mkv' });
    const b = db.addStrmFile({ titleId: t.id, fileId: '2', relPath: '电影/去重测试.strm', playKey: 'k2', fileName: 'b.mkv' });
    assert.strictEqual(a, b);
    assert.strictEqual(db.listStrmFiles(t.id).length, 1);
    assert.strictEqual(db.listStrmFiles(t.id)[0].fileId, '2');
    db.deleteStrmFiles(t.id);
    db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
  });
  await okAsync('转存幂等：待整理已有文件复用不重复转存，工作目录按候选隔离', async () => {
    const keep = { shareInfo: pan.shareInfo, shareList: pan.shareList, shareReceive: pan.shareReceive, ensureDir: pan.ensureDir, listRecursive: pan.listRecursive };
    let receives = 0; const dirs = [];
    pan.shareInfo = async () => ({ title: 'x', fileCount: 1, list: [{}] });
    pan.shareList = async () => ({ count: 1, list: [{ id: 's1' }] });
    pan.shareReceive = async () => { receives++; };
    pan.ensureDir = async (pid, name) => { dirs.push(name); return { id: 'wd1', created: false }; };
    pan.listRecursive = async () => [{ id: 'f1', name: '片.2024.1080p.mkv', isDir: false }];
    try {
      const r = await pipeline.transferCandidate({ id: 42, shareCode: 'abc', receiveCode: '' }, 'pending1', 7);
      assert.strictEqual(receives, 0, '已有文件不应重复转存');
      assert.strictEqual(r.reused, true);
      assert.deepStrictEqual(dirs, ['sub-7-42']);
    } finally { Object.assign(pan, keep); }
  });
  ok('重启恢复入口存在', () => assert.strictEqual(typeof pipeline.resumeOnStartup, 'function'));
  ok('前端 app.js 语法正确', () => new (require('vm').Script)(
    require('fs').readFileSync(require('path').join(__dirname, 'public/app.js'), 'utf8')));
  ok('ArtPlayer vendor 文件存在且语法正确', () => {
    const fs = require('fs'); const path = require('path');
    const vendor = path.join(__dirname, 'public/vendor/artplayer.js');
    assert.ok(fs.existsSync(vendor) && fs.statSync(vendor).size > 50000);
    assert.ok(fs.existsSync(path.join(__dirname, 'public/vendor/LICENSE')));
    new (require('vm').Script)(fs.readFileSync(vendor, 'utf8'));
    assert.ok(require('./update').FILES.includes('public/vendor/artplayer.js'));
  });
  ok('STRM 播放地址与字幕查找（路径穿越防护）', () => {
    const fs = require('fs'); const path = require('path');
    const dir = path.join(strm.strmRoot(), 'check-player');
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.writeFileSync(path.join(dir, '测试片.S01E01.strm'), 'x');
      fs.writeFileSync(path.join(dir, '测试片.S01E01.chs.srt'), '1\n00:00:01,000 --> 00:00:02,000\nhi\n');
      fs.writeFileSync(path.join(dir, '测试片.S01E01.cht.ass'), '[Script Info]\n');
      fs.writeFileSync(path.join(dir, '别的片.chs.srt'), 'x');
      const pub = strm.publicStrmFile({ id: 42, fileName: '测试片.S01E01.mkv', relPath: 'check-player/测试片.S01E01.strm', playKey: 'testkey', season: 1, episode: 1 });
      assert.strictEqual(pub.playUrl, '/d/42-testkey.mkv?/' + encodeURIComponent('测试片.S01E01.mkv'));
      assert.deepStrictEqual(pub.subtitle, { url: '/api/strm-subtitle?id=42&name=' + encodeURIComponent('测试片.S01E01.chs.srt'), type: 'srt', name: '测试片.S01E01.chs.srt' });
      assert.strictEqual(pub.subtitles.length, 2, '多字幕全部列出');
      assert.deepStrictEqual(pub.subtitles.map(x => x.type), ['srt', 'ass']);
      assert.strictEqual(strm.findSubtitleFiles('../config.json').length, 0, '多字幕穿越路径不返回');
      assert.strictEqual(strm.findSubtitleFile('../config.json'), null, '穿越路径不返回');
      assert.strictEqual(strm.findSubtitleFile('check-player/../../config.json'), null);
      assert.strictEqual(strm.findSubtitleFile('check-player/不存在.strm'), null);
      // 接口鉴权：字幕与订阅接口都在 needAuth 名单内（未登录 401）
      const serverSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
      assert.ok(serverSrc.includes("pathname === '/api/strm-subtitle'"), '字幕接口已纳入鉴权');
      assert.ok(serverSrc.includes("pathname.startsWith('/api/subscriptions')"), '订阅接口已鉴权，playUrl 不未登录下发');
      assert.ok(serverSrc.includes("subs.find(x => x.name === wantName)"), '字幕按名选择须在同目录清单内，防穿越');
      const appSrc = fs.readFileSync(path.join(__dirname, 'public/app.js'), 'utf8');
      for (const marker of ['pan115-player-progress', 'pan115-player-prefs', 'player-auto-next', 'video:ended', 'resumeAt', 'sortPlaylist']) {
        assert.ok(appSrc.includes(marker), '播放器完善逻辑存在：' + marker);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  console.log('坏链复核 / 临时失败重试 / 换链（mock 115）');
  process.env.PAN115_RETRY_DELAYS_MS = '1,1';
  process.env.PAN115_TRANSFER_SETTLE_MS = '1';
  await okAsync('坏链复核：shareList 有文件夹不标 dead，空/确凿 errno 才标，复核网络失败不标', async () => {
    const keep = pan.shareList;
    const cand = { id: 1, shareCode: 'folderShare', receiveCode: 't58d' };
    try {
      pan.shareList = async () => ({ count: 1, list: [{ id: 'd1', name: '心诉 (2026)', isDir: true }] });
      let v = await pipeline.verifyDead(cand, Object.assign(new Error('分享提取码错误'), { errno: 4100008, dead: true }));
      assert.strictEqual(v.dead, false, '提取码错误但复核能列出文件夹 → 不是坏链');
      v = await pipeline.verifyDead(cand, Object.assign(new Error('分享内无视频文件'), { dead: true }));
      assert.strictEqual(v.dead, false, '无视频但顶层有文件夹 → 不是坏链');
      pan.shareList = async () => ({ count: 0, list: [] });
      v = await pipeline.verifyDead(cand, Object.assign(new Error('分享内无文件'), { dead: true }));
      assert.strictEqual(v.dead, true, '复核顶层为空 → 确认坏链');
      pan.shareList = async () => { throw Object.assign(new Error('115 网络请求失败'), { code: 'NETWORK' }); };
      v = await pipeline.verifyDead(cand, Object.assign(new Error('分享提取码错误'), { errno: 4100008, dead: true }));
      assert.strictEqual(v.dead, false, '复核网络失败 → 不标坏链');
      pan.shareList = async () => { throw new Error('不应调用复核'); };
      v = await pipeline.verifyDead(cand, Object.assign(new Error('分享链接不存在或已被取消'), { errno: 4100010, dead: true }));
      assert.strictEqual(v.dead, true, '确凿 errno 直接坏链');
      v = await pipeline.verifyDead(cand, Object.assign(new Error('115 请求超时'), { code: 'NETWORK' }));
      assert.strictEqual(v.dead, false, '普通临时错误不是坏链');
    } finally { pan.shareList = keep; }
  });
  await okAsync('只有一个资源临时失败 → 自动重试同一条并成功，不标坏链', async () => {
    const t = { id: 'movie:999020', tmdbId: 999020, mediaType: 'movie', title: '单资源片', year: 2024, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    const stale = db.getSubscription(t.id);
    if (stale) db.deleteSubscription(stale.id);
    strm.removeStrmFiles(t.id);
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
    db.upsertTitle(t);
    db.upsertResources(t.id, [
      { panType: '115', url: 'https://115.com/s/onlyone', shareCode: 'onlyone', receiveCode: '', name: '单资源片 1080p', quality: '1080p', score: 300, source: 'TG·test' }
    ]);
    const keep = { shareInfo: pan.shareInfo, shareList: pan.shareList, shareReceive: pan.shareReceive, listRecursive: pan.listRecursive };
    let infoCalls = 0;
    const workFiles = new Map();
    pan.shareInfo = async () => {
      infoCalls++;
      if (infoCalls < 3) throw Object.assign(new Error('115 网络请求失败'), { code: 'NETWORK' });
      return { title: '单资源片', fileCount: 1, list: [{}] };
    };
    pan.shareList = async () => ({ count: 1, list: [{ id: 'sf1', name: '单资源片.2024.1080p.mkv', isDir: false }] });
    pan.shareReceive = async (code, rc, ids, workDirId) => {
      workFiles.set(workDirId, [{ id: 'file-only', name: '单资源片.2024.1080p.mkv', size: 5000, pickcode: 'pk1', isDir: false }]);
      return { ok: true };
    };
    pan.listRecursive = async dirId => workFiles.get(dirId) || [];
    try {
      const sub = db.createSubscription(t.id);
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      const after = db.getSubscription(t.id);
      assert.strictEqual(infoCalls, 3, '临时失败应重试同一条共 3 次，实际 ' + infoCalls);
      assert.strictEqual(after.status, 'done', JSON.stringify(after.detail.events));
      assert.strictEqual(db.listResources(t.id)[0].dead, false, '临时失败不应标坏链');
      db.deleteSubscription(sub.id);
    } finally {
      Object.assign(pan, keep);
      strm.removeStrmFiles(t.id);
      db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
      db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
    }
  });
  await okAsync('非坏链失败重试后仍失败 → 换下一条候选并成功', async () => {
    const t = { id: 'movie:999021', tmdbId: 999021, mediaType: 'movie', title: '换链片', year: 2024, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    const stale = db.getSubscription(t.id);
    if (stale) db.deleteSubscription(stale.id);
    strm.removeStrmFiles(t.id);
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
    db.upsertTitle(t);
    db.upsertResources(t.id, [
      { panType: '115', url: 'https://115.com/s/flaky1', shareCode: 'flaky1', receiveCode: '', name: '换链片 2160p', quality: '2160p', score: 500, source: 'TG·test' },
      { panType: '115', url: 'https://115.com/s/stable1', shareCode: 'stable1', receiveCode: '', name: '换链片 1080p', quality: '1080p', score: 300, source: 'TG·test' }
    ]);
    const keep = { shareInfo: pan.shareInfo, shareList: pan.shareList, shareReceive: pan.shareReceive, listRecursive: pan.listRecursive };
    const infoCalls = [];
    const workFiles = new Map();
    pan.shareInfo = async code => {
      infoCalls.push(code);
      if (code === 'flaky1') throw Object.assign(new Error('115 请求超时'), { code: 'NETWORK' });
      return { title: '换链片', fileCount: 1, list: [{}] };
    };
    pan.shareList = async () => ({ count: 1, list: [{ id: 'sf2', name: '换链片.2024.1080p.mkv', isDir: false }] });
    pan.shareReceive = async (code, rc, ids, workDirId) => {
      workFiles.set(workDirId, [{ id: 'file-stable', name: '换链片.2024.1080p.mkv', size: 5000, pickcode: 'pk2', isDir: false }]);
      return { ok: true };
    };
    pan.listRecursive = async dirId => workFiles.get(dirId) || [];
    try {
      const sub = db.createSubscription(t.id);
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      const after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'done', JSON.stringify(after.detail.events));
      assert.deepStrictEqual(infoCalls, ['flaky1', 'flaky1', 'flaky1', 'stable1'], '第一条重试 3 次后换下一条');
      assert.strictEqual(db.listResources(t.id).find(r => r.shareCode === 'flaky1').dead, false, '临时失败不标坏链');
      db.deleteSubscription(sub.id);
    } finally {
      Object.assign(pan, keep);
      strm.removeStrmFiles(t.id);
      db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
      db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
    }
  });

  await okAsync('本地 STRM 目录写失败 → 直接 failed 不换候选不转存，修好后重试成功', async () => {
    assert.ok(pipeline.isLocalFsError(Object.assign(new Error('EACCES'), { code: 'EACCES', syscall: 'mkdir' })));
    assert.ok(pipeline.isLocalFsError(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC', syscall: 'write' })));
    assert.ok(!pipeline.isLocalFsError(Object.assign(new Error('115 网络失败'), { code: 'NETWORK' })));
    const t = { id: 'movie:999022', tmdbId: 999022, mediaType: 'movie', title: '权限片', year: 2024, poster: null, backdrop: null, overview: '简介', rating: 8, genres: [], extra: { genreIds: [18], originalLanguage: 'zh', cast: [], imdbId: '' } };
    const stale = db.getSubscription(t.id);
    if (stale) db.deleteSubscription(stale.id);
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
    db.upsertTitle(t);
    db.upsertResources(t.id, [
      { panType: '115', url: 'https://115.com/s/perm1', shareCode: 'perm1', receiveCode: '', name: '权限片 2160p', quality: '2160p', score: 500, source: 'TG·test' },
      { panType: '115', url: 'https://115.com/s/perm2', shareCode: 'perm2', receiveCode: '', name: '权限片 1080p', quality: '1080p', score: 300, source: 'TG·test' }
    ]);
    const keep = { shareInfo: pan.shareInfo, shareList: pan.shareList, shareReceive: pan.shareReceive, listRecursive: pan.listRecursive };
    const savedStrmCfg = config.get().strm;
    const blocker = require('path').join(__dirname, 'strm-blocker-file');
    require('fs').writeFileSync(blocker, 'x');
    let receiveCalls = 0;
    const workFiles = new Map();
    pan.shareInfo = async () => ({ title: '权限片', fileCount: 1, list: [{}] });
    pan.shareList = async () => ({ count: 1, list: [{ id: 'sf3', name: '权限片.2024.2160p.mkv', isDir: false }] });
    pan.shareReceive = async (code, rc, ids, workDirId) => { receiveCalls++; workFiles.set(workDirId, [{ id: 'file-perm', name: '权限片.2024.2160p.mkv', size: 5000, pickcode: 'pk3', isDir: false }]); return { ok: true }; };
    pan.listRecursive = async dirId => workFiles.get(dirId) || [];
    try {
      config.save({ strm: { ...savedStrmCfg, outputDir: blocker + '/strm' } });
      const sub = db.createSubscription(t.id);
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      let after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'failed', JSON.stringify(after.detail));
      assert.ok(/本地 STRM 目录写入失败/.test(after.detail.lastError), after.detail.lastError);
      assert.strictEqual(receiveCalls, 0, '本地写失败不应转存任何候选');
      assert.ok(db.listResources(t.id).every(r => !r.dead), '不应标坏链');
      // 修好目录后重试成功
      config.save({ strm: savedStrmCfg });
      await pipeline.processSubscription(t.id, 'http://127.0.0.1:3200');
      after = db.getSubscription(t.id);
      assert.strictEqual(after.status, 'done', JSON.stringify(after.detail.events));
      assert.strictEqual(receiveCalls, 1);
      db.deleteSubscription(sub.id);
    } finally {
      Object.assign(pan, keep);
      config.save({ strm: savedStrmCfg });
      try { require('fs').unlinkSync(blocker); } catch {}
      strm.removeStrmFiles(t.id);
      db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
      db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
    }
  });

  console.log('手动整理（非系统转存）');
  ok('手动整理名称解析：片名/年份/[tmdb=]/季集', () => {
    const a = manualOrganize.parseMediaName('肖申克的救赎 (1994) 2160p BluRay');
    assert.strictEqual(a.title, '肖申克的救赎'); assert.strictEqual(a.year, 1994);
    const b = manualOrganize.parseMediaName('诛仙-2022-[tmdb=206484]');
    assert.strictEqual(b.tmdbId, 206484); assert.strictEqual(b.year, 2022);
    const c = manualOrganize.parseMediaName('The.Hunger.Games.2026.2160p.WEB-DL.H.265.mkv');
    assert.strictEqual(c.year, 2026); assert.ok(!/2160|WEB/.test(c.title));
    const d = manualOrganize.parseMediaName('心诉 S01E23 4K WEB-DL');
    assert.strictEqual(d.episode, 23); assert.strictEqual(d.title, '心诉');
  });
  ok('手动整理 TMDB 匹配选择与置信', () => {
    const results = [
      { tmdbId: 1, mediaType: 'movie', title: '同名片', year: 2020, extra: { popularity: 5 } },
      { tmdbId: 2, mediaType: 'movie', title: '同名片', year: 2024, extra: { popularity: 5 } }
    ];
    const picked = manualOrganize.pickMatch({ title: '同名片', year: 2024 }, results, 'movie');
    assert.strictEqual(picked.match.tmdbId, 2);
    assert.strictEqual(picked.confidence, 'high');
    assert.strictEqual(manualOrganize.pickMatch({ title: '不存在的片', year: 2024 }, [], 'movie').confidence, 'low');
    assert.strictEqual(manualOrganize.pickMatch({ title: '完全不同', year: 1999 }, results, 'movie').confidence, 'low');
  });
  ok('手动整理源目录拦截：根/媒体库/非数字', () => {
    const d = { root: '100', pending: '101', library: '102', redundant: '103', existing: '104' };
    assert.ok(manualOrganize.guardSource('0', d));
    assert.ok(manualOrganize.guardSource('102', d));
    assert.ok(manualOrganize.guardSource('100', d));
    assert.ok(manualOrganize.guardSource('abc', d));
    assert.strictEqual(manualOrganize.guardSource('101', d), null);
    assert.strictEqual(manualOrganize.guardSource('999', d), null);
  });
  ok('手动整理分组跳过 sub-* 与媒体库，散文件按片分组', () => {
    const groups = manualOrganize.groupTopEntries([
      { id: '1', name: 'sub-3-9', isDir: true },
      { id: '102', name: '媒体库', isDir: true },
      { id: '2', name: '我的电影 (2024)', isDir: true },
      { id: '3', name: '散片.2023.1080p.mkv', isDir: false },
      { id: '4', name: '散片.2023.1080p.srt', isDir: false },
      { id: '5', name: '说明.txt', isDir: false }
    ], { library: '102' });
    assert.strictEqual(groups.length, 2);
    assert.strictEqual(groups[0].entryName, '我的电影 (2024)');
    assert.strictEqual(groups[1].files.length, 2);
  });
  await okAsync('手动整理扫描预览（mock 115/TMDB，不真调）', async () => {
    const data = await manualOrganize.scanManual('555', {
      listDir: async () => ({ list: [
        { id: '10', name: '测试电影 (2024)', isDir: true },
        { id: '11', name: 'sub-1-2', isDir: true }
      ] }),
      listRecursive: async () => [{ id: 'f1', name: '测试电影.2024.2160p.mkv', size: 1000, pickcode: 'pk' }],
      searchTmdb: async () => [{ id: 'movie:999030', tmdbId: 999030, mediaType: 'movie', title: '测试电影', year: 2024, poster: null, extra: { popularity: 10 } }],
      detailTmdb: async () => null
    });
    assert.strictEqual(data.items.length, 1);
    assert.strictEqual(data.items[0].confidence, 'high');
    assert.strictEqual(data.items[0].selected, true);
    assert.strictEqual(data.items[0].match.tmdbId, 999030);
    const plan = organize.planOrganize(
      { title: '测试电影', year: 2024, tmdbId: 999030, mediaType: 'movie', genres: [], extra: { genreIds: [18], originalLanguage: 'zh' } },
      [{ id: 'f1', name: '测试电影.2024.2160p.mkv', size: 1000, pickcode: 'pk' }]);
    assert.strictEqual(plan.actions.length, 1);
    assert.ok(plan.actions[0].relDir.includes('[tmdb=999030]'));
  });
  await okAsync('手动整理执行拦截媒体库源 + 单项失败不阻塞（mock）', async () => {
    const saved = JSON.parse(JSON.stringify(config.get().dirCids || {}));
    config.save({ dirCids: { root: '100', pending: '101', library: '102' } });
    try {
      await assert.rejects(
        manualOrganize.runManual({ sourceCid: '102', items: [{ entryId: '10', tmdbId: 1, mediaType: 'movie' }], origin: 'http://127.0.0.1:3200' }),
        /媒体库/);
      const r = await manualOrganize.runManual(
        { sourceCid: '555', origin: 'http://127.0.0.1:3200', items: [
          { entryId: 'gone', entryName: '已消失', tmdbId: 999031, mediaType: 'movie' },
          { entryId: 'bad', entryName: '编号错', tmdbId: 0, mediaType: 'movie' }
        ] },
        { listDir: async () => ({ list: [] }), listRecursive: async () => [], detailTmdb: async () => null,
          finishOrganize: async () => { throw new Error('不应被调用'); } });
      assert.strictEqual(r.results.length, 2);
      assert.ok(r.results.every(x => x.result === 'failed'));
    } finally {
      config.save({ dirCids: saved });
    }
  });


  const proxyFetchMod = require('./proxy-fetch');
  ok('代理地址解析与脱敏（密码不入日志）', () => {
    const p = proxyFetchMod.parseProxy('http://user:s3cret@127.0.0.1:7890');
    assert.strictEqual(p.host, '127.0.0.1');
    assert.strictEqual(p.port, 7890);
    assert.ok(!p.display.includes('s3cret'));
    assert.ok(p.display.includes('••••'));
    assert.strictEqual(proxyFetchMod.parseProxy(''), null);
    assert.strictEqual(proxyFetchMod.parseProxy('不是地址'), null);
    const sp = proxyFetchMod.parseProxy('socks5://user:s3cret@127.0.0.1:10808');
    assert.strictEqual(sp.isSocks, true);
    assert.strictEqual(sp.port, 10808);
    assert.ok(!sp.display.includes('s3cret'));
    const msg = proxyFetchMod.describeError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), p);
    assert.ok(msg.includes('连接被拒绝') && !msg.includes('s3cret'));
    assert.ok(proxyFetchMod.describeError(new Error('fetch failed'), null).includes('代理'));
  });
  ok('私有地址直连判定（PanSou 本地/局域网不走代理）', () => {
    for (const h of ['127.0.0.1', '127.0.0.2', 'localhost', '192.168.68.200', '10.0.0.5',
      '172.16.1.1', '172.31.255.1', '169.254.1.1', '::1', '[::1]', 'fe80::1', 'nas.local'])
      assert.strictEqual(proxyFetchMod.isPrivateHost(h), true, h);
    for (const h of ['172.32.1.1', '8.8.8.8', 't.me', 'api.themoviedb.org', '192.169.1.1', '11.0.0.1'])
      assert.strictEqual(proxyFetchMod.isPrivateHost(h), false, h);
  });
  ok('CONNECT 隧道请求构造（含代理鉴权）', () => {
    const p = proxyFetchMod.parseProxy('http://user:s3cret@127.0.0.1:7890');
    const req = proxyFetchMod.buildConnectRequest('t.me', 443, p);
    assert.ok(req.startsWith('CONNECT t.me:443 HTTP/1.1\r\n'));
    assert.ok(req.includes('Host: t.me:443'));
    assert.ok(req.includes('Proxy-Authorization: Basic ' + Buffer.from('user:s3cret').toString('base64')));
    const noAuth = proxyFetchMod.buildConnectRequest('api.tmdb.org', 443, proxyFetchMod.parseProxy('http://127.0.0.1:7890'));
    assert.ok(!noAuth.includes('Proxy-Authorization'));
  });
  await okAsync('代理转发 http 请求 + 407 可读报错（mock 代理）', async () => {
    const http = require('http');
    const target = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'a=1' });
      res.end(JSON.stringify({ url: req.url, method: req.method }));
    });
    await new Promise(r => target.listen(0, '127.0.0.2', r));
    const seen = [];
    const proxySrv = http.createServer((req, res) => {
      seen.push(req.url);
      const u = new URL(req.url);
      const fh = { ...req.headers }; delete fh.connection;
      const fwd = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: fh, agent: false }, up => {
        res.writeHead(up.statusCode, up.headers);
        up.pipe(res);
      });
      req.pipe(fwd);
    });
    proxySrv.on('connect', (req, socket) => {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    });
    await new Promise(r => proxySrv.listen(0, '127.0.0.1', r));
    const proxyUrl = 'http://127.0.0.1:' + proxySrv.address().port;
    try {
      const r = await proxyFetchMod.proxyFetch(
        'http://127.0.0.2:' + target.address().port + '/api/search?q=1',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', proxy: proxyUrl });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.headers.get('content-type'), 'application/json');
      assert.deepStrictEqual(r.headers.getSetCookie(), ['a=1']);
      const j = await r.json();
      assert.strictEqual(j.method, 'POST');
      // 127.0.0.2 是本地私有地址：强制直连、不经代理（PanSou 本地服务同理）
      assert.strictEqual(seen.length, 0);
      await assert.rejects(
        proxyFetchMod.proxyFetch('https://t.me/s/test', { proxy: proxyUrl }),
        /代理需要账号密码/);
      await assert.rejects(
        proxyFetchMod.proxyFetch('https://t.me/s/test', { proxy: 'http://127.0.0.1:1' }),
        /代理连接失败/);
    } finally {
      target.close(); proxySrv.close();
    }
  });


  ok('代理回退环境变量 + SOCKS5 报文构造 + CONNECT 走 http.request', () => {
    const saved = process.env.HTTPS_PROXY;
    const savedUseEnv = process.env.NODE_USE_ENV_PROXY;
    delete process.env.NODE_USE_ENV_PROXY;
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128';
    try {
      assert.strictEqual(proxyFetchMod.resolveProxy('').port, 3128);
      assert.strictEqual(proxyFetchMod.resolveProxy('env').port, 3128);
      assert.strictEqual(proxyFetchMod.resolveProxy('socks5://127.0.0.1:10808').isSocks, true);
    } finally {
      if (saved === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = saved;
      if (savedUseEnv === undefined) delete process.env.NODE_USE_ENV_PROXY; else process.env.NODE_USE_ENV_PROXY = savedUseEnv;
    }
    assert.deepStrictEqual([...proxyFetchMod.buildSocks5Greeting(proxyFetchMod.parseProxy('socks5://127.0.0.1:1080'))], [5, 1, 0]);
    assert.deepStrictEqual([...proxyFetchMod.buildSocks5Greeting(proxyFetchMod.parseProxy('socks5://u:p@127.0.0.1:1080'))], [5, 2, 0, 2]);
    const conn = proxyFetchMod.buildSocks5ConnectRequest('t.me', 443);
    assert.deepStrictEqual([...conn.slice(0, 5)], [5, 1, 0, 3, 4]);
    assert.strictEqual(conn.slice(5, 9).toString(), 't.me');
    assert.strictEqual(conn.readUInt16BE(9), 443);
    const src = require('fs').readFileSync(require('path').join(__dirname, 'proxy-fetch.js'), 'utf8');
    assert.ok(src.includes("method: 'CONNECT'") && src.includes("conn.once('connect'"), 'CONNECT 隧道应走 http.request');
    assert.ok(src.includes("headers['Accept-Encoding'] = 'identity'") && src.includes('BROWSER_UA'));
  });
  await okAsync('SOCKS5 代理转发 http 请求（mock 握手+账号认证）', async () => {
    const http = require('http');
    const net = require('net');
    const target = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ url: req.url, ua: req.headers['user-agent'] || '' }));
    });
    await new Promise(r => target.listen(0, '127.0.0.2', r));
    const socksSrv = net.createServer(sock => {
      let buf = Buffer.alloc(0);
      let stage = 0;
      sock.on('data', chunk => {
        if (stage === 3) return; // 已转发
        buf = Buffer.concat([buf, chunk]);
        if (stage === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]) {
          buf = buf.slice(2 + buf[1]);
          sock.write(Buffer.from([5, 2])); // 要求账号密码
          stage = 1;
        }
        if (stage === 1 && buf.length >= 2) {
          const ulen = buf[1];
          if (buf.length >= 2 + ulen + 1) {
            const plen = buf[2 + ulen];
            if (buf.length >= 2 + ulen + 1 + plen) {
              const user = buf.slice(2, 2 + ulen).toString();
              const pass = buf.slice(3 + ulen, 3 + ulen + plen).toString();
              buf = buf.slice(3 + ulen + plen);
              assert.strictEqual(user, 'user');
              assert.strictEqual(pass, 's3cret');
              sock.write(Buffer.from([1, 0]));
              stage = 2;
            }
          }
        }
        if (stage === 2 && buf.length >= 4) {
          const atyp = buf[3];
          assert.ok(atyp === 3 || atyp === 1, 'atyp 应为域名或 IPv4');
          const hlen = atyp === 3 ? buf[4] : 4;
          const headLen = atyp === 3 ? 5 : 4;
          if (buf.length >= headLen + hlen + 2) {
            const host = atyp === 3 ? buf.slice(5, 5 + hlen).toString()
              : [...buf.slice(4, 8)].join('.');
            const port = buf.readUInt16BE(headLen + hlen);
            const rest = buf.slice(headLen + hlen + 2);
            stage = 3;
            const up = net.connect(port, host, () => {
              sock.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
              if (rest.length) up.write(rest);
              sock.pipe(up); up.pipe(sock);
            });
            up.on('error', () => sock.destroy());
          }
        }
      });
    });
    await new Promise(r => socksSrv.listen(0, '127.0.0.1', r));
    try {
      const r = await proxyFetchMod.proxyFetch(
        'http://127.0.0.2:' + target.address().port + '/s/testchan?q=1',
        { proxy: 'socks5://user:s3cret@127.0.0.1:' + socksSrv.address().port });
      assert.strictEqual(r.ok, true);
      const j = await r.json();
      assert.ok(j.url.startsWith('/s/testchan'));
    } finally {
      target.close(); socksSrv.close();
    }
  });
  await okAsync('插件：TG 频道搜索失败重试 1 次（mock）', async () => {
    const tg = require('./plugins-src/telegram/index.js');
    let calls = 0;
    const html = '<div class="tgme_widget_message_wrap" data-post="testchan/1"><div class="tgme_widget_message_text">测试 https://115.com/s/abc?password=xy12</div></div>';
    const ctx = {
      log: { info: () => {}, warn: () => {}, error: () => {} },
      fetch: async () => {
        calls++;
        if (calls === 1) throw new Error('连接超时');
        return { ok: true, status: 200, text: async () => html };
      }
    };
    const msgs = await tg._test.fetchChannelSearch(ctx, 'testchan', '测试', 1000);
    assert.strictEqual(calls, 2);
    assert.strictEqual(msgs.length, 1);
    let calls2 = 0;
    ctx.fetch = async () => { calls2++; throw new Error('连接超时'); };
    const none = await tg._test.fetchChannelSearch(ctx, 'testchan', '测试', 1000);
    assert.strictEqual(calls2, 2);
    assert.deepStrictEqual(none, []);
    const serverSrc = require('fs').readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
    assert.ok(serverSrc.includes("'https://telegram.org/'") && serverSrc.includes('20000'));
    assert.ok(serverSrc.includes('t.me、telegram.org 设为走代理'));
    assert.ok(!require('./search').fetchChannelSearch, '主程序不再内置 TG 频道搜索');
  });

  await okAsync('一键更新后自动重启决策（mock）', async () => {
    const upd = require('./update');
    // 无文件变化不重启
    assert.deepStrictEqual(upd.decideRestart([], {}), { restart: false, mode: null, reason: 'no-changes' });
    assert.strictEqual(upd.decideRestart(null, {}).restart, false);
    // systemd 托管：直接退出靠 Restart 拉起，避免双进程
    assert.deepStrictEqual(upd.decideRestart(['server.js'], { INVOCATION_ID: 'abc' }),
      { restart: true, mode: 'systemd', reason: 'systemd' });
    // 本地：spawn 新进程
    assert.deepStrictEqual(upd.decideRestart(['server.js'], {}),
      { restart: true, mode: 'spawn', reason: 'local' });
    // 飞牛新版托管循环：退出码 75 由 cmd/main 拉起，不 spawn 分离进程
    assert.deepStrictEqual(upd.decideRestart(['server.js'], { PAN115_SUPERVISED: '1', PAN115_DATA_DIR: '/var/apps/pan115/var/data' }),
      { restart: true, mode: 'supervised', reason: 'fnos-supervisor' });
    assert.strictEqual(upd.RESTART_EXIT_CODE, 75);
    // 飞牛旧版（有数据目录/TRIM 变量但无托管）：spawn + 回写 pid 文件
    assert.deepStrictEqual(upd.decideRestart(['server.js'], { PAN115_DATA_DIR: '/var/apps/pan115/var/data' }),
      { restart: true, mode: 'spawn', reason: 'fnos-legacy' });
    assert.deepStrictEqual(upd.decideRestart(['server.js'], { TRIM_PKGVAR: '/var/apps/pan115/var' }),
      { restart: true, mode: 'spawn', reason: 'fnos-legacy' });
    // pid 文件推导：环境变量 > TRIM_PKGVAR > 数据目录上级
    assert.strictEqual(upd.derivePidFile({ PAN115_PID_FILE: '/x/p.pid', TRIM_PKGVAR: '/v' }), '/x/p.pid');
    assert.strictEqual(upd.derivePidFile({ TRIM_PKGVAR: '/var/apps/pan115/var' }), '/var/apps/pan115/var/pan115.pid');
    assert.strictEqual(upd.derivePidFile({ PAN115_DATA_DIR: '/var/apps/pan115/var/data' }), '/var/apps/pan115/var/pan115.pid');
    assert.strictEqual(upd.derivePidFile({}), null);
    // 可禁用
    assert.strictEqual(upd.decideRestart(['server.js'], { PAN115_NO_AUTO_RESTART: '1' }).restart, false);
    assert.strictEqual(upd.decideRestart(['server.js'], { PAN115_NO_AUTO_RESTART: '1', PAN115_SUPERVISED: '1' }).restart, false);

    const fakeLogger = { info() {}, warn() {}, error() {} };
    const wait = ms => new Promise(r => setTimeout(r, ms));

    // 本地模式：spawn 分离子进程（同 node/server.js、detached、stdio ignore、unref）后父进程退出
    let spawnArgs = null, unrefed = false, exitCode = null;
    const d1 = upd.scheduleRestart(['server.js'], {
      env: {}, delayMs: 5, exitDelayMs: 5, force: true, logger: fakeLogger,
      spawnFn: (cmd, args, opts) => { spawnArgs = { cmd, args, opts }; return { unref() { unrefed = true; } }; },
      exitFn: c => { exitCode = c; }
    });
    assert.strictEqual(d1.mode, 'spawn');
    await wait(60);
    assert.strictEqual(spawnArgs.cmd, process.execPath);
    assert.ok(spawnArgs.args[0].endsWith('server.js'));
    assert.strictEqual(spawnArgs.opts.detached, true);
    assert.strictEqual(spawnArgs.opts.stdio, 'ignore');
    assert.strictEqual(unrefed, true);
    assert.strictEqual(exitCode, 0);

    // systemd 模式：不 spawn，直接退出
    let spawned2 = false, exitCode2 = null;
    const d2 = upd.scheduleRestart(['server.js'], {
      env: { INVOCATION_ID: 'abc' }, delayMs: 5, force: true, logger: fakeLogger,
      spawnFn: () => { spawned2 = true; return { unref() {} }; },
      exitFn: c => { exitCode2 = c; }
    });
    assert.strictEqual(d2.mode, 'systemd');
    await wait(60);
    assert.strictEqual(spawned2, false);
    assert.strictEqual(exitCode2, 0);

    // 飞牛托管模式：不 spawn，以退出码 75 退出等 cmd/main 拉起
    let spawnedSup = false, exitCodeSup = null;
    const dSup = upd.scheduleRestart(['server.js'], {
      env: { PAN115_SUPERVISED: '1', PAN115_DATA_DIR: '/var/apps/pan115/var/data' },
      delayMs: 5, force: true, logger: fakeLogger,
      spawnFn: () => { spawnedSup = true; return { unref() {} }; },
      exitFn: c => { exitCodeSup = c; }
    });
    assert.strictEqual(dSup.mode, 'supervised');
    await wait(60);
    assert.strictEqual(spawnedSup, false);
    assert.strictEqual(exitCodeSup, 75);

    // 飞牛旧版 spawn 模式：新进程 pid 回写 pid 文件，路径也传给新进程
    const fsT = require('fs'), osT = require('os'), pathT = require('path');
    const tmpVar = fsT.mkdtempSync(pathT.join(osT.tmpdir(), 'pan115-var-'));
    let spawnEnvLegacy = null, exitCodeLegacy = null;
    const dLegacy = upd.scheduleRestart(['server.js'], {
      env: { PAN115_DATA_DIR: pathT.join(tmpVar, 'data') },
      delayMs: 5, exitDelayMs: 5, force: true, logger: fakeLogger,
      spawnFn: (cmd, args, opts) => { spawnEnvLegacy = opts.env; return { pid: 424242, unref() {} }; },
      exitFn: c => { exitCodeLegacy = c; }
    });
    assert.strictEqual(dLegacy.mode, 'spawn');
    assert.strictEqual(dLegacy.reason, 'fnos-legacy');
    await wait(60);
    assert.strictEqual(fsT.readFileSync(pathT.join(tmpVar, 'pan115.pid'), 'utf8').trim(), '424242');
    assert.strictEqual(spawnEnvLegacy.PAN115_PID_FILE, pathT.join(tmpVar, 'pan115.pid'));
    assert.strictEqual(exitCodeLegacy, 0);
    fsT.rmSync(tmpVar, { recursive: true, force: true });

    // 无变化：不 spawn 不退出
    let touched = false;
    const d3 = upd.scheduleRestart([], {
      env: {}, delayMs: 5, force: true, logger: fakeLogger,
      spawnFn: () => { touched = true; }, exitFn: () => { touched = true; }
    });
    assert.strictEqual(d3.restart, false);
    await wait(30);
    assert.strictEqual(touched, false);

    // 服务端端口占用重试 + 前端自动重启提示/轮询
    const serverSrc2 = require('fs').readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
    assert.ok(serverSrc2.includes('EADDRINUSE') && serverSrc2.includes('scheduleRestart'));
    const appSrc = require('fs').readFileSync(require('path').join(__dirname, 'public', 'app.js'), 'utf8');
    assert.ok(appSrc.includes('更新完成，正在自动重启') && appSrc.includes('/api/site?t='));
  });

  await okAsync('一键更新进度状态流转（mock）', async () => {
    const upd = require('./update');
    const wait = ms => new Promise(r => setTimeout(r, ms));
    upd.resetUpdateStatus();
    assert.strictEqual(upd.getUpdateStatus().state, 'idle');
    let release;
    const gate = new Promise(r => { release = r; });
    const phases = [];
    const st0 = upd.startUpdate('https://raw.githubusercontent.com/ttt7788/pan115/main', '', {
      pullFn: async (src, key, opts) => {
        opts.onProgress({ phase: 'checking', message: '正在检查更新…', percent: 5 });
        phases.push(upd.getUpdateStatus().phase);
        opts.onProgress({ phase: 'downloading', message: '正在下载第 1/2 个文件：server.js', percent: 45, current: 1, total: 2, file: 'server.js' });
        phases.push(upd.getUpdateStatus().phase);
        await gate;
        opts.onProgress({ phase: 'writing', message: '正在写入第 2/2 个文件：public/app.js', percent: 98, current: 2, total: 2, file: 'public/app.js' });
        phases.push(upd.getUpdateStatus().phase);
        return { updated: ['server.js', 'public/app.js'], message: '已更新 2 个文件，正在自动重启…' };
      },
      onDone: r => r.updated.length > 0
    });
    // 启动立即返回 running，不等下载完成；重复点击返回当前状态不重复启动
    assert.strictEqual(st0.state, 'running');
    assert.ok(st0.percent >= 5 && st0.message.length > 0);
    const dup = upd.startUpdate('https://example.invalid', '', { pullFn: async () => { throw new Error('不应重复启动'); } });
    assert.strictEqual(dup.state, 'running');
    await wait(20);
    const mid = upd.getUpdateStatus();
    assert.strictEqual(mid.phase, 'downloading');
    assert.strictEqual(mid.current, 1); assert.strictEqual(mid.total, 2);
    assert.strictEqual(mid.file, 'server.js'); assert.strictEqual(mid.percent, 45);
    release();
    await wait(30);
    const done = upd.getUpdateStatus();
    assert.strictEqual(done.state, 'done');
    assert.strictEqual(done.phase, 'restarting');
    assert.strictEqual(done.percent, 100);
    assert.strictEqual(done.restarting, true);
    assert.deepStrictEqual(done.updated, ['server.js', 'public/app.js']);
    assert.deepStrictEqual(phases, ['checking', 'downloading', 'writing']);
    // 失败状态
    upd.resetUpdateStatus();
    upd.startUpdate('https://example.invalid', '', {
      pullFn: async () => { throw new Error('连不上更新源'); }
    });
    await wait(30);
    const err = upd.getUpdateStatus();
    assert.strictEqual(err.state, 'error');
    assert.ok(err.error.includes('连不上更新源'));
    upd.resetUpdateStatus();
    // 前后端入口：状态接口、进度条、立即反馈与轮询
    const fs2 = require('fs'); const path2 = require('path');
    const serverSrcU = fs2.readFileSync(path2.join(__dirname, 'server.js'), 'utf8');
    assert.ok(serverSrcU.includes("'/api/update/status'") && serverSrcU.includes('startUpdate'));
    const appSrcU = fs2.readFileSync(path2.join(__dirname, 'public', 'app.js'), 'utf8');
    assert.ok(appSrcU.includes('code-update-progress') && appSrcU.includes('/api/update/status'));
    assert.ok(appSrcU.includes('正在检查更新…') && appSrcU.includes('pollUpdateStatus'));
  });

  await okAsync('一键更新 GitHub raw 拉取防缓存（mock）', async () => {
    const upd = require('./update');
    const crypto2 = require('crypto');
    const fs3 = require('fs'); const path3 = require('path');
    assert.ok(/[?&]t=\d+$/.test(upd.cacheBust('https://raw.githubusercontent.com/ttt7788/pan115/main/update-manifest.json')));
    assert.ok(/[?&]t=\d+$/.test(upd.cacheBust('https://example.com/x?a=1')) && upd.cacheBust('https://example.com/x?a=1').includes('?a=1&t='));
    // 清单 + 文件下载都带时间戳与 no-cache 头（防 CDN/代理缓存旧清单提示无更新）
    const content = Buffer.from('// cache-bust test\n');
    const sha = crypto2.createHash('sha256').update(content).digest('hex');
    const fetched = [];
    const mockFetch = async (url, opts) => {
      fetched.push({ url: String(url), headers: (opts && opts.headers) || {} });
      if (String(url).includes('update-manifest.json')) {
        return { ok: true, status: 200, headers: { get: () => null },
          json: async () => ({ files: [{ name: 'cache-bust-test.js', size: content.length, sha256: sha }] }) };
      }
      return { ok: true, status: 200, headers: { get: () => String(content.length) },
        arrayBuffer: async () => content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) };
    };
    try {
      const r = await upd.pullUpdate('https://raw.githubusercontent.com/ttt7788/pan115/main', '', { fetchImpl: mockFetch });
      assert.deepStrictEqual(r.updated, ['cache-bust-test.js']);
    } finally {
      fs3.rmSync(path3.join(__dirname, 'cache-bust-test.js'), { force: true });
    }
    assert.strictEqual(fetched.length, 2);
    assert.ok(fetched[0].url.includes('/update-manifest.json?t='), '清单拉取带时间戳防缓存');
    assert.ok(fetched[1].url.includes('/cache-bust-test.js?t='), '文件下载带时间戳防缓存');
    for (const f of fetched) {
      assert.strictEqual(f.headers['Cache-Control'], 'no-cache');
      assert.strictEqual(f.headers.Pragma, 'no-cache');
    }
  });

  await okAsync('更新页：清单版本/日志、检查更新只比对不下载（mock）', async () => {
    const upd = require('./update');
    const { APP_VERSION } = require('./version');
    const mo = upd.manifestObject();
    assert.strictEqual(mo.version, APP_VERSION);
    assert.ok(Array.isArray(mo.changelog) && mo.changelog[0].version === APP_VERSION && mo.changelog[0].items.length > 0);
    assert.ok(mo.files.some(f => f.name === 'CHANGELOG.md'));
    assert.strictEqual(upd.compareVersion('1.3.0', '1.2.9'), 1);
    assert.strictEqual(upd.compareVersion('1.3.0', '1.3.0'), 0);
    assert.strictEqual(upd.compareVersion('1.2.0', '1.3.0'), -1);
    let calls = 0;
    const mockFetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({
      version: '9.9.9', changelog: [{ version: '9.9.9', items: ['新功能'] }, { version: APP_VERSION, items: ['旧'] }],
      files: [{ name: 'server.js', size: 1, sha256: 'x' }] }) }; };
    const r = await upd.checkUpdate('https://raw.githubusercontent.com/ttt7788/pan115/main', '', { fetchImpl: mockFetch });
    assert.strictEqual(calls, 1, '检查更新只拉清单');
    assert.strictEqual(r.hasUpdate, true); assert.strictEqual(r.latestVersion, '9.9.9');
    assert.strictEqual(r.changelog.length, 1); assert.deepStrictEqual(r.changedFiles, ['server.js']);
    const fs4 = require('fs'); const path4 = require('path');
    const appSrc = fs4.readFileSync(path4.join(__dirname, 'public', 'app.js'), 'utf8');
    assert.ok(appSrc.includes("['update', '更新']") && appSrc.includes('当前版本号') && appSrc.includes('最新版本号') && appSrc.includes('/api/update/check'));
    assert.ok(appSrc.includes("'#/settings/update'"), '插件提示跳更新页');
  });

  await okAsync('更新门禁：必须先检查到新版本才能更新（mock）', async () => {
    const upd = require('./update');
    const { APP_VERSION } = require('./version');
    const src = 'https://raw.githubusercontent.com/ttt7788/pan115/main';
    const mockManifest = version => async () => ({ ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ version, changelog: [{ version, items: ['x'] }],
        files: [{ name: 'server.js', size: 1, sha256: 'x' }] }) });
    // 未检查：拒绝
    upd.resetLastCheck();
    let gate = upd.assertCanUpdate(src);
    assert.strictEqual(gate.ok, false); assert.ok(/先.*检查更新/.test(gate.error), '未检查提示先检查');
    // 检查后已是最新：拒绝
    const same = await upd.checkUpdate(src, '', { fetchImpl: mockManifest(APP_VERSION) });
    assert.strictEqual(same.hasUpdate, false);
    gate = upd.assertCanUpdate(src);
    assert.strictEqual(gate.ok, false); assert.ok(gate.error.includes('已是最新'), '已是最新拒绝更新');
    // 检查到新版本：允许；换源/过期则拒绝
    const newer = await upd.checkUpdate(src, '', { fetchImpl: mockManifest('9.9.9') });
    assert.strictEqual(newer.hasUpdate, true);
    assert.strictEqual(upd.assertCanUpdate(src).ok, true, '检查到新版可更新');
    assert.strictEqual(upd.assertCanUpdate('https://example.com/other').ok, false, '更新源变更需重新检查');
    assert.strictEqual(upd.assertCanUpdate(src, Date.now() + upd.CHECK_VALID_MS + 1000).ok, false, '检查过期需重新检查');
    // pull 本身复核版本：清单版本不高于当前直接拒绝，不下载文件（防绕过检查）
    let fetches = 0;
    const counting = async (...a) => { fetches++; return mockManifest(APP_VERSION)(...a); };
    await assert.rejects(() => upd.pullUpdate(src, '', { fetchImpl: counting }), /已是最新版本/);
    assert.strictEqual(fetches, 1, '无新版时只拉清单、不下载文件');
    upd.resetLastCheck();
    // 前后端门禁入口
    const fs5 = require('fs'); const path5 = require('path');
    const appSrc = fs5.readFileSync(path5.join(__dirname, 'public', 'app.js'), 'utf8');
    assert.ok(appSrc.includes('id="code-update" type="button" disabled'), '更新按钮默认禁用');
    assert.ok(appSrc.includes('setUpdateGate(!!r.hasUpdate'), '检查到新版才启用按钮');
    assert.ok(appSrc.includes('先检查更新，确认有新版本后才能一键更新'), '按钮禁用说明');
    const serverSrc = fs5.readFileSync(path5.join(__dirname, 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('assertCanUpdate') && serverSrc.includes('409'), '后端 pull 校验拒绝绕过');
  });

  await okAsync('单独测代理：端口/协议/隧道/通畅 + SOCKS5 分阶段与 IPv4 回退（mock）', async () => {
    const pf = require('./proxy-fetch');
    const httpMod = require('http');
    const netMod = require('net');
    assert.strictEqual(pf.CONNECT_TIMEOUT_MS, 25000, '握手超时应放宽到 25 秒');
    // IPv4 字面量 CONNECT 报文
    assert.deepStrictEqual([...pf.buildSocks5ConnectRequest('1.2.3.4', 443)],
      [5, 1, 0, 1, 1, 2, 3, 4, 0x01, 0xbb]);
    // 端口不通 / 地址格式不对
    const closed = await pf.testProxy('http://127.0.0.1:1', { tcpTimeoutMs: 2000 });
    assert.strictEqual(closed.category, 'port');
    assert.strictEqual(closed.verdict, '端口不通');
    assert.strictEqual((await pf.testProxy('not-a-url')).category, 'protocol');

    // 本地 HTTP 目标（TLS 假目标以明文 HTTP 代替，tls:false 仅自检用）
    const target = httpMod.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
    await new Promise(r => target.listen(0, '127.0.0.2', r));
    const tPort = target.address().port;
    const targets = [
      { label: 'TMDB', host: 'example.test', port: tPort, path: '/' },
      { label: 'TG t.me', host: 't.me', port: tPort, path: '/' }
    ];
    // HTTP CONNECT 转发到目标：双目标真实 HTTP 验证通畅；socks5 测同一端口卡问候
    const okSrv = httpMod.createServer();
    okSrv.on('connect', (req, sock) => {
      const up = netMod.connect(tPort, '127.0.0.2', () => {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        sock.pipe(up); up.pipe(sock);
      });
      up.on('error', () => sock.destroy());
    });
    await new Promise(r => okSrv.listen(0, '127.0.0.1', r));
    try {
      const port = okSrv.address().port;
      const okR = await pf.testProxy('http://127.0.0.1:' + port, { targets, tls: false });
      assert.strictEqual(okR.ok, true, JSON.stringify(okR.steps));
      assert.strictEqual(okR.verdict, '通畅');
      assert.strictEqual(okR.steps.length, 3);
      assert.ok(okR.steps[1].message.includes('HTTP 200'));
      const wrong = await pf.testProxy('socks5://127.0.0.1:' + port,
        { targets: [targets[0]], tls: false, handshakeTimeoutMs: 500 });
      assert.strictEqual(wrong.category, 'protocol');
      assert.ok(wrong.verdict.includes('问候'), wrong.verdict);
      assert.strictEqual(wrong.targets[0].stage, 'greeting');
      assert.ok(wrong.hint.includes('http://127.0.0.1:' + port));
    } finally { okSrv.close(); }
    // CONNECT 403 = 隧道被拒
    const rejSrv = httpMod.createServer();
    rejSrv.on('connect', (req, sock) => { sock.write('HTTP/1.1 403 Forbidden\r\n\r\n'); sock.destroy(); });
    await new Promise(r => rejSrv.listen(0, '127.0.0.1', r));
    try {
      const rej = await pf.testProxy('http://127.0.0.1:' + rejSrv.address().port,
        { targets: [targets[0]], tls: false });
      assert.strictEqual(rej.category, 'tunnel-rejected');
      assert.strictEqual(rej.verdict, '隧道被拒');
    } finally { rejSrv.close(); }

    // mock SOCKS5：问候→CONNECT（可拒域名类型）→转发目标
    const makeSocks = opts => netMod.createServer(sock => {
      let buf = Buffer.alloc(0), stage = 0;
      sock.on('data', chunk => {
        if (stage === 3) return;
        buf = Buffer.concat([buf, chunk]);
        if (stage === 0) {
          if (opts.hangGreeting) return;
          if (buf.length < 2 + buf[1]) return;
          buf = buf.slice(2 + buf[1]);
          sock.write(Buffer.from([5, 0]));
          stage = 1;
        }
        if (stage === 1 && buf.length >= 4) {
          const atyp = buf[3];
          const need = atyp === 3 ? 5 + buf[4] + 2 : atyp === 1 ? 10 : 0;
          if (!need || buf.length < need) return;
          const rest = buf.slice(need);
          stage = 3;
          if (opts.rejectDomain && atyp === 3) {
            sock.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
            return;
          }
          const up = netMod.connect(tPort, '127.0.0.2', () => {
            sock.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            if (rest.length) up.write(rest);
            sock.pipe(up); up.pipe(sock);
          });
          up.on('error', () => sock.destroy());
        }
      });
      sock.on('error', () => {});
    });
    // SOCKS5 完整往返（域名 CONNECT + HTTP 请求）
    const socksSrv = makeSocks({});
    await new Promise(r => socksSrv.listen(0, '127.0.0.1', r));
    try {
      const r = await pf.proxyFetch('http://example.test:' + tPort + '/hello',
        { proxy: 'socks5://127.0.0.1:' + socksSrv.address().port });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(await r.text(), 'ok');
      const selfR = await pf.testProxy('socks5://127.0.0.1:' + socksSrv.address().port,
        { targets, tls: false });
      assert.strictEqual(selfR.ok, true, JSON.stringify(selfR.steps));
      assert.ok(selfR.steps[1].message.includes('问候'));
    } finally { socksSrv.close(); }
    // 域名 CONNECT 被拒 → 本地解析 IPv4 重试成功
    const rejDomainSrv = makeSocks({ rejectDomain: true });
    await new Promise(r => rejDomainSrv.listen(0, '127.0.0.1', r));
    try {
      const fb = await pf.testProxy('socks5://127.0.0.1:' + rejDomainSrv.address().port, {
        targets: [targets[0]], tls: false,
        lookupFn: (h, cb) => cb(null, '127.0.0.2')
      });
      assert.strictEqual(fb.ok, true, JSON.stringify(fb.steps));
      assert.ok(fb.steps[1].message.includes('IPv4'), fb.steps[1].message);
    } finally { rejDomainSrv.close(); }
    // 问候无响应：分阶段报告卡在问候，不等满默认超时
    const hangSrv = makeSocks({ hangGreeting: true });
    await new Promise(r => hangSrv.listen(0, '127.0.0.1', r));
    try {
      const hang = await pf.testProxy('socks5://127.0.0.1:' + hangSrv.address().port,
        { targets: [targets[0]], tls: false, handshakeTimeoutMs: 400 });
      assert.strictEqual(hang.ok, false);
      assert.strictEqual(hang.targets[0].stage, 'greeting');
      assert.ok(hang.steps[1].message.includes('问候'), hang.steps[1].message);
    } finally { hangSrv.close(); target.close(); }
    // 前后端入口存在
    const serverSrc3 = require('fs').readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
    assert.ok(serverSrc3.includes('/api/settings/proxy-self-test'));
    const appSrc2 = require('fs').readFileSync(require('path').join(__dirname, 'public', 'app.js'), 'utf8');
    assert.ok(appSrc2.includes('单独测代理'));
  });


  await okAsync('播放反代：Range 透传 + 206/Content-Range 转发（mock 上游）', async () => {
    const playProxy = require('./play-proxy');
    const { EventEmitter } = require('events');
    const { Writable } = require('stream');
    let seen = null;
    const fetchImpl = async (url, opts) => {
      seen = { url, opts };
      return new Response(Buffer.from('0123456789'), {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-9/100', 'Content-Length': '10', 'Accept-Ranges': 'bytes' }
      });
    };
    const upstream = await playProxy.fetchUpstream('https://cdn.example/x.mkv', {
      range: 'bytes=0-9', method: 'GET', userAgent: pan.UA, fetchImpl
    });
    assert.strictEqual(seen.opts.headers.Range, 'bytes=0-9');
    assert.strictEqual(seen.opts.headers['User-Agent'], pan.UA);
    const req = new EventEmitter(); req.method = 'GET'; req.headers = { range: 'bytes=0-9' };
    const chunks = []; let head = null;
    const res = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
    res.writeHead = (status, headers) => { head = { status, headers }; };
    const status = await playProxy.streamToClient(req, res, upstream, { fileName: '片.mkv' });
    assert.strictEqual(status, 206);
    assert.strictEqual(head.status, 206);
    assert.strictEqual(head.headers['Content-Range'], 'bytes 0-9/100');
    assert.strictEqual(head.headers['Content-Length'], '10');
    assert.strictEqual(head.headers['Content-Type'], 'video/x-matroska');
    assert.strictEqual(Buffer.concat(chunks).toString(), '0123456789');
    // 上游错误状态抛错带 status；默认播放模式 302
    await assert.rejects(
      playProxy.streamToClient(req, res, new Response('no', { status: 403 }), { fileName: '片.mkv' }),
      e => e.status === 403);
    assert.strictEqual(config.defaults().strm.playMode, 'redirect');
    assert.strictEqual(config.validatePatch({ strm: { playMode: 'proxy' } }), null);
    assert.ok(config.validatePatch({ strm: { playMode: 'x' } }));
  });


  await okAsync('取消订阅并删除文件：只删本订阅，失败逐项报告不阻塞（mock）', async () => {
    const fs = require('fs'); const path = require('path');
    assert.deepStrictEqual(pan.buildDeleteForm(['11', '22']), { 'fid[0]': '11', 'fid[1]': '22' });
    const t = { id: 'movie:999777', tmdbId: 999777, mediaType: 'movie', title: '删除测试片', year: 2024, extra: {} };
    db.upsertTitle(t);
    const sub = db.createSubscription(t.id);
    const root = strm.strmRoot();
    const relDir = '电影/外语电影/删除测试片-2024-[tmdb=999777]';
    const mk = (rel, content) => { const abs = path.join(root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, content || 'x'); return abs; };
    const abs1 = mk(relDir + '/删除测试片.strm'); mk(relDir + '/删除测试片.nfo'); mk(relDir + '/删除测试片.chs.srt');
    mk(relDir + '/poster.jpg'); mk(relDir + '/movie.nfo');
    const abs2 = mk(relDir + '/删除测试片2.strm');
    const id1 = db.addStrmFile({ titleId: t.id, subscriptionId: sub.id, fileId: 'fid-ok', fileName: '删除测试片.mkv', relPath: relDir + '/删除测试片.strm', playKey: 'k1' });
    const id2 = db.addStrmFile({ titleId: t.id, subscriptionId: sub.id, fileId: 'fid-fail', fileName: '删除测试片2.mkv', relPath: relDir + '/删除测试片2.strm', playKey: 'k2' });
    const idOther = db.addStrmFile({ titleId: t.id, subscriptionId: 999999, fileId: 'fid-other', fileName: '其他.mkv', relPath: relDir + '/其他.strm', playKey: 'k3' });
    const origDelete = pan.deleteFiles;
    const calls = [];
    pan.deleteFiles = async ids => {
      calls.push([...ids]);
      if (ids.includes('fid-fail')) { const e = new Error('115 删除失败 mock'); e.errno = 1; throw e; }
      return { deleted: ids.length };
    };
    try {
      const r = await pipeline.cancelSubscription(sub.id, { deleteFiles: true });
      assert.strictEqual(r.deleted.pan, 1);
      assert.strictEqual(r.deleted.records, 1);
      assert.ok(r.failures.some(f => f.kind === 'pan115' && f.fileId === 'fid-fail'));
      assert.ok(!fs.existsSync(abs1), '成功项本地 STRM 已删');
      assert.ok(fs.existsSync(abs2), '网盘删除失败项本地保留');
      assert.ok(fs.existsSync(path.join(root, relDir, 'poster.jpg')), '其他记录仍在用，共享海报保留');
      assert.strictEqual(db.getStrmFile(id1), null);
      assert.ok(db.getStrmFile(id2), '失败记录保留');
      assert.ok(db.getStrmFile(idOther), '其他订阅记录不动');
      assert.strictEqual(db.getSubscription(t.id), null, '订阅已取消');
      assert.ok(calls.length >= 2, '批量失败后逐个隔离');
    } finally {
      pan.deleteFiles = origDelete;
      strm.removeStrmFiles(t.id);
      try { fs.rmSync(path.join(root, relDir), { recursive: true, force: true }); } catch {}
      db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
    }
    // 仅取消不删文件
    const sub2 = db.createSubscription(t.id);
    db.upsertTitle(t);
    const r2 = await pipeline.cancelSubscription(sub2.id, { deleteFiles: false });
    assert.strictEqual(r2.deleteFiles, false);
    db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
  });

  await okAsync('播放接口单次响应：GET/HEAD /d/ 302 后不落后续路由重复写头', async () => {
    const srvSrc = require('fs').readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
    assert.ok(srvSrc.includes('播放已响应（302/反代/502），不能再落到后续路由重复写头'));
    const t = { id: 'movie:999778', tmdbId: 999778, mediaType: 'movie', title: '播放响应片', year: 2026, extra: {} };
    db.upsertTitle(t);
    const id = db.addStrmFile({ titleId: t.id, fileId: 'fid-play', pickcode: 'pk-play', fileName: '播放响应片.2026.mkv', relPath: '电影/播放响应片.strm', playKey: 'playkey1', season: 0, episode: 0 });
    const origDownload = pan.downloadUrl;
    pan.downloadUrl = async () => 'https://cdn.example/movie.mkv';
    const server = require('./server');
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
      const port = server.address().port;
      for (const method of ['GET', 'HEAD']) {
        const resp = await fetch('http://127.0.0.1:' + port + '/d/' + id + '-playkey1.mkv?/' + encodeURIComponent('播放响应片.2026.mkv'),
          { method, redirect: 'manual', headers: { 'User-Agent': 'trim_player' } });
        assert.strictEqual(resp.status, 302, method + ' 应 302');
        assert.strictEqual(resp.headers.get('location'), 'https://cdn.example/movie.mkv');
        await resp.text();
      }
    } finally {
      await new Promise(r => server.close(r));
      pan.downloadUrl = origDownload;
      db.db.prepare('DELETE FROM strm_files WHERE id=?').run(id);
      db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
    }
  });

  await okAsync('资源采集库：mock TMDB 采集入库/筛选/订阅状态/不污染已有数据', async () => {
    const collector = require('./collector');
    const savedMeta = db.getMeta('catalogLastRun');
    const savedCatalogCfg = config.get().catalog;
    const mk = (id, type, title, year, pop, rating, genres) => ({
      id: type + ':' + id, tmdbId: id, mediaType: type, title, originalTitle: title, year,
      poster: 'https://image.tmdb.org/t/p/w500/x.jpg', backdrop: null, overview: '简介' + title,
      rating, genres: genres.map((name, i) => ({ id: i + 1, name })),
      extra: { popularity: pop, releaseDate: year + '-01-02', genreIds: [], countryCodes: id === 999803 ? ['JP'] : ['CN'] }
    });
    // 已有订阅条目带详情数据，采集刷新不能覆盖演职/季信息
    const exist = mk(999801, 'tv', '采集已有剧', 2026, 10, 8.0, ['剧情']);
    exist.extra.cast = [{ name: '演员甲', role: '主角' }];
    exist.seasons = [{ season: 1, episodes: 10, name: '第 1 季' }];
    db.upsertTitle(exist);
    const existSub = db.createSubscription(exist.id);
    const pages = {
      '热门电影': [mk(999802, 'movie', '采集热门片', 2026, 99, 7.5, ['动作']), mk(999803, 'movie', '采集旧片', 2020, 5, 9.1, ['剧情'])],
      '热门剧集': [mk(999801, 'tv', '采集已有剧', 2026, 88, 8.2, ['剧情'])],
      '正在热映': [mk(999802, 'movie', '采集热门片', 2026, 99, 7.5, ['动作'])]
    };
    try {
      const r = await collector.collectNow({
        manual: true, pages: 1, delayMs: 0,
        sources: Object.keys(pages).map(label => ({ key: label, label, path: '/x', mediaType: 'movie' })),
        fetchPage: async source => pages[source.label] || []
      });
      assert.strictEqual(r.total, 3, '去重后 3 部');
      assert.strictEqual(r.added, 3);
      assert.strictEqual(r.sources['热门电影'], 2);
      const again = await collector.collectNow({
        manual: true, pages: 1, delayMs: 0,
        sources: [{ key: '热门电影', label: '热门电影', path: '/x', mediaType: 'movie' }],
        fetchPage: async () => pages['热门电影']
      });
      assert.strictEqual(again.added, 0, '重复采集不新增');
      assert.strictEqual(again.updated, 2);
      const kept = db.getTitle('tv:999801');
      assert.strictEqual(kept.extra.cast[0].name, '演员甲', '采集不覆盖详情演职');
      assert.strictEqual(kept.seasons[0].episodes, 10, '采集不覆盖季信息');
      // 筛选：类型/genre/年份/搜索/排序
      const movies = db.listCatalog({ type: 'movie', q: '采集' });
      assert.strictEqual(movies.total, 2);
      assert.strictEqual(movies.list[0].title, '采集热门片', '默认按热度');
      assert.ok(movies.list[0].sources.includes('正在热映'), '多来源合并');
      assert.strictEqual(db.listCatalog({ genre: '动作', q: '采集' }).total, 1);
      assert.strictEqual(db.listCatalog({ year: '2020', q: '采集' }).total, 1);
      assert.strictEqual(db.listCatalog({ sort: 'rating', q: '采集' }).list[0].title, '采集旧片', '按评分');
      const tvs = db.listCatalog({ type: 'tv', q: '采集已有' });
      assert.strictEqual(tvs.list[0].subscribed, true, '已订阅状态显示');
      assert.ok(tvs.genres.includes('剧情') && tvs.years.includes(2026), '筛选面');
      // 国家筛选：代码存 catalog、中文名筛选面、组合筛选
      assert.strictEqual(db.listCatalog({ country: 'JP', q: '采集' }).total, 1, '按国家筛选');
      assert.strictEqual(db.listCatalog({ country: 'CN', type: 'movie', q: '采集' }).total, 1, '国家+类型组合');
      const facet = db.listCatalog({ q: '采集' }).countries;
      assert.ok(facet.some(c => c.code === 'CN' && c.name === '中国') && facet.some(c => c.code === 'JP' && c.name === '日本'), '国家筛选面中文名');
      // 国家下拉 = TMDB 国家全列表，不依赖库内数据（无数量也可选）
      assert.ok(facet.length >= 240, '国家全列表条数 ' + facet.length);
      for (const [code, name] of [['US','美国'],['KR','韩国'],['HK','中国香港'],['TW','中国台湾'],['GB','英国'],['FR','法国'],['DE','德国'],['IN','印度'],['TH','泰国']]) {
        const c = facet.find(x => x.code === code);
        assert.ok(c && c.name === name, '国家全列表含 ' + name);
      }
      assert.strictEqual(db.listCatalog({ country: 'US', q: '采集' }).total, 0, '选无数量国家返回空不报错');
      // 详情回填：存量无国家 -> upsertTitle 带 countries 中文名回填 catalog
      db.db.prepare("UPDATE catalog SET countries='[]' WHERE title_id='movie:999803'").run();
      const backfill = db.getTitle('movie:999803');
      db.upsertTitle({ ...backfill, extra: { ...backfill.extra, countries: ['日本'] } });
      assert.strictEqual(db.listCatalog({ country: 'JP', q: '采集' }).total, 1, '详情补齐回填国家');
      // 存量国家自动补齐：无国家 -> mock TMDB 详情回填；TMDB 无国家标记已检查不反复查
      db.db.prepare("UPDATE catalog SET countries='[]' WHERE title_id='movie:999802'").run();
      const bf = await collector.backfillCountries({ delayMs: 0, ids: ['movie:999802'], fetchDetail: async (mt, id) => {
        if (id === 999802) return { ...db.getTitle('movie:999802'), extra: { ...db.getTitle('movie:999802').extra, countryCodes: ['US'], countries: ['美国'] } };
        return null;
      }});
      assert.ok(bf.filled >= 1, '国家补齐 filled');
      assert.strictEqual(db.listCatalog({ country: 'US', q: '采集热门' }).total, 1, '补齐后按美国筛选');
      // 模糊查找：子序列（部分字）、分词、大小写不敏感
      assert.strictEqual(db.listCatalog({ q: '采热片' }).total, 1, '子序列模糊');
      assert.strictEqual(db.listCatalog({ q: '采集 热门' }).total, 1, '分词模糊');
      assert.strictEqual(db.listCatalog({ q: '采集 不存在词' }).total, 0, '分词须全命中');
      assert.ok(db.catalogStats().total >= 3);
      // 到点判断：开关关不采；开且过点未采则采
      config.save({ catalog: { enabled: false, hour: 0, pages: 1 } });
      assert.strictEqual(collector.dueNow(), false);
      config.save({ catalog: { enabled: true, hour: 0, pages: 1 } });
      db.setMeta('catalogLastRun', { at: Date.now() - 25 * 3600 * 1000 });
      assert.strictEqual(collector.dueNow(), true, '昨天采过、今天到点应补采');
    } finally {
      db.db.prepare("DELETE FROM catalog WHERE title_id IN ('movie:999802','movie:999803','tv:999801')").run();
      db.db.prepare("DELETE FROM subscriptions WHERE title_id='tv:999801'").run();
      db.db.prepare("DELETE FROM titles WHERE id IN ('movie:999802','movie:999803','tv:999801')").run();
      if (savedMeta) db.setMeta('catalogLastRun', savedMeta);
      else db.db.prepare("DELETE FROM meta WHERE key='catalogLastRun'").run();
      config.save({ catalog: savedCatalogCfg });
      void existSub;
    }
  });

  ok('菜单：找片子 + 资源采集库，旧路由兼容', () => {
    const html = require('fs').readFileSync(require('path').join(__dirname, 'public/index.html'), 'utf8');
    const appJs = require('fs').readFileSync(require('path').join(__dirname, 'public/app.js'), 'utf8');
    assert.ok(html.includes('找片子') && html.includes('href="#/catalog"'));
    assert.ok(appJs.includes('renderCatalog') && appJs.includes('/api/catalog/collect'));
    assert.ok(appJs.includes("['find', 'resources', 'search', 'title']"), '旧 #/resources 仍进找片子');
    const upd = require('./update');
    assert.ok(upd.FILES.includes('collector.js'), '新模块在更新清单');
  });

  ok('详情页返回按钮：上一页优先、无历史回找片子', () => {
    const appJs = require('fs').readFileSync(require('path').join(__dirname, 'public/app.js'), 'utf8');
    const css = require('fs').readFileSync(require('path').join(__dirname, 'public/style.css'), 'utf8');
    const html = require('fs').readFileSync(require('path').join(__dirname, 'public/index.html'), 'utf8');
    assert.ok(appJs.includes('detail-back') && appJs.includes('← 返回'), '详情卡片上方有返回按钮');
    assert.ok(appJs.includes('history.back()'), '优先 history.back 回上一页');
    assert.ok(appJs.includes("location.hash = '#/find'"), '无站内历史时回找片子');
    assert.ok(appJs.includes('pendingScrollRestore') && appJs.includes('scrollPositions'), '返回恢复滚动位置');
    assert.ok(css.includes('.detail-back-row') && css.includes('.detail-back'), '浅色胶囊样式');
    assert.ok(/\/app\.js\?v=\d{8}-\d{4}/.test(html) && /\/style\.css\?v=\d{8}-\d{4}/.test(html), '静态版本已更新');
  });

  ok('详情页资源按渠道分区显示（网盘+磁力，行内不显示来源）', () => {
    const appJs = require('fs').readFileSync(require('path').join(__dirname, 'public/app.js'), 'utf8');
    const css = require('fs').readFileSync(require('path').join(__dirname, 'public/style.css'), 'utf8');
    assert.ok(appJs.includes('channelName') && appJs.includes('byChannel') && appJs.includes('res-channel'), '按渠道分区渲染');
    assert.ok(appJs.includes("Gying: 'Gying 搜索'") && appJs.includes("'TG 频道': 'TG 频道搜索'"), '插件渠道名映射');
    assert.ok(appJs.includes("raw === '盘搜'"), '盘搜单独分区');
    assert.ok(appJs.includes('byChannel(magnetEntries)'), '磁力同样按渠道分区');
    assert.ok(css.includes('.res-channel-title') && css.includes('.res-channel-count'), '渠道分区标题样式');
  });

  ok('资源行不显示来源文字（网盘/分组/磁力）', () => {
    const appJs = require('fs').readFileSync(require('path').join(__dirname, 'public/app.js'), 'utf8');
    assert.ok(!appJs.includes('来源 ${esc(r.source)}'), '单条资源不显示来源');
    assert.ok(!appJs.includes('来源 ${esc(g.source)}'), '分组资源不显示来源');
    assert.ok(!appJs.includes('来源 ${esc(m.source)}'), '磁力资源不显示来源');
  });


  /* ---------------- 插件中心（资源搜索插件） ---------------- */
  const plugins = require('./plugin');
  const fsMod = require('fs');
  const pathMod = require('path');
  function makeZip(files) {
    // 最小 zip（store 方式）构造器，供插件安装自检
    const chunks = [], central = [];
    let offset = 0;
    for (const [name, content] of Object.entries(files)) {
      const data = Buffer.from(content);
      const nameBuf = Buffer.from(name);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
      local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      chunks.push(local, nameBuf, data);
      const cen = Buffer.alloc(46);
      cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
      cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
      cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
      central.push(cen, nameBuf);
      offset += 30 + nameBuf.length + data.length;
    }
    const centralBuf = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(Object.keys(files).length, 8);
    eocd.writeUInt16LE(Object.keys(files).length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, centralBuf, eocd]);
  }
  const testPluginManifest = {
    id: 'check-search', name: '自检搜索插件', version: '1.2.3', author: 'check',
    description: '自检用', entry: 'index.js', apiVersion: 1,
    permissions: ['resource', 'config'],
    config: [
      { key: 'apiKey', label: 'API Key', type: 'password', default: '' },
      { key: 'limit', label: '条数', type: 'number', default: 5 }
    ]
  };
  const testPluginCode = `'use strict';
    function activate(ctx) {
      ctx.registerResourceSource('自检源', async (q) => {
        if (q.title.includes('爆炸')) throw new Error('模拟搜索失败');
        return [
          { url: 'https://115.com/s/check115a', name: q.title + ' 2160p WEB-DL H.265', sizeText: '18GB', receiveCode: 'zz99' },
          { url: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=' + encodeURIComponent(q.title + ' 1080p'), name: q.title + ' 1080p', sizeText: '8GB' },
          { url: 'https://pan.quark.cn/s/not115', name: '夸克应被忽略' }
        ];
      });
    }
    module.exports = { activate };`;
  try {
    await okAsync('插件：zip 安装/列表/默认禁用/配置脱敏', async () => {
      const zip = makeZip({ 'check-search/plugin.json': JSON.stringify(testPluginManifest), 'check-search/index.js': testPluginCode });
      const info = await plugins.installFromZip(zip);
      assert.strictEqual(info.id, 'check-search');
      assert.strictEqual(info.enabled, false, '新装默认禁用');
      assert.ok(plugins.list().some(p => p.id === 'check-search'));
      await plugins.saveConfig('check-search', { apiKey: 'secret-key-1', limit: 9 });
      const listed = plugins.list().find(p => p.id === 'check-search');
      assert.strictEqual(listed.config.apiKey, '••••••', '密码配置脱敏回显');
      assert.strictEqual(listed.config.limit, 9);
      assert.strictEqual(db.getPluginState('check-search').config.apiKey, 'secret-key-1', '状态存数据库');
    });
    await okAsync('插件：启用后参与资源搜索，115/磁力规范化，失败隔离', async () => {
      await plugins.setEnabled('check-search', true);
      const raw = await plugins.searchPluginResources({ title: '自检片', year: 2026, mediaType: 'movie', tmdbId: 1, season: null, episode: null });
      assert.strictEqual(raw.length, 3);
      const norm = raw.map(search.pluginResource).filter(Boolean);
      assert.strictEqual(norm.length, 2, '只收 115 与磁力，夸克忽略');
      const p115 = norm.find(r => r.panType === '115');
      assert.ok(p115 && p115.shareCode === 'check115a' && p115.receiveCode === 'zz99' && p115.score > 0);
      assert.ok(norm.find(r => r.panType === 'magnet'));
      const failed = await plugins.searchPluginResources({ title: '爆炸片', year: 2026, mediaType: 'movie' });
      assert.deepStrictEqual(failed, [], '插件搜索失败返回空，不抛错影响其他来源');
    });
    await okAsync('插件：加载失败隔离，启用失败自动禁用', async () => {
      const bad = { ...testPluginManifest, id: 'check-bad', name: '坏插件', permissions: ['resource'] };
      await plugins.installFromZip(makeZip({
        'plugin.json': JSON.stringify(bad),
        'index.js': "module.exports = { activate() { throw new Error('启动就炸'); } };"
      }));
      await assert.rejects(() => plugins.setEnabled('check-bad', true), /启动就炸/);
      assert.strictEqual(db.getPluginState('check-bad').enabled, false, '启用失败保持禁用');
      const raw = await plugins.searchPluginResources({ title: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(raw.length, 3, '坏插件不影响好插件');
    });
    await okAsync('插件：权限与版本校验、zip 路径穿越拒绝', async () => {
      assert.throws(() => plugins.validateManifest({ ...testPluginManifest, permissions: ['subtitle'] }, null), /未知权限/);
      assert.throws(() => plugins.validateManifest({ ...testPluginManifest, apiVersion: 99 }, null), /不兼容/);
      await assert.rejects(() => plugins.installFromZip(makeZip({
        'plugin.json': JSON.stringify({ ...testPluginManifest, id: 'check-evil' }),
        '../evil.js': 'x', 'index.js': 'module.exports={activate(){}}'
      })), /不安全路径/);
      await assert.rejects(() => plugins.installFromUrl('http://example.com/x.zip'), /https/);
    });
    await okAsync('插件：主程序版本不足提示先更新（安装/启用/在线/未知权限）并写警告日志', async () => {
      const { APP_VERSION } = require('./version');
      assert.strictEqual(plugins.APP_VERSION, APP_VERSION, '插件系统读主程序版本常量');
      assert.ok(/^\d+\.\d+\.\d+$/.test(APP_VERSION), '主程序版本号格式');
      // 未知权限：友好提示含当前版本与先更新主程序
      assert.throws(
        () => plugins.validateManifest({ ...testPluginManifest, permissions: ['action', 'future-perm'] }, null),
        new RegExp('当前主程序 v' + APP_VERSION.replace(/\./g, '\\.') + '.*请先一键更新主程序')
      );
      // 上传安装：minAppVersion 高于主程序 → 拦截、不落盘、警告日志
      const futureManifest = { ...testPluginManifest, id: 'check-future', name: '未来插件', minAppVersion: '99.0.0' };
      await assert.rejects(() => plugins.installFromZip(makeZip({
        'plugin.json': JSON.stringify(futureManifest), 'index.js': 'module.exports={activate(){}}'
      })), /需要主程序 v99\.0\.0.*请先一键更新主程序，再安装\/更新插件/);
      assert.ok(!fsMod.existsSync(pathMod.join(plugins.PLUGINS_DIR, 'check-future')), '版本不足不落盘安装');
      const warnLogs = logger.query({ module: 'plugin', level: 'warn', keyword: '99.0.0', limit: 50 }).list;
      assert.ok(warnLogs.some(l => l.msg.includes('请先一键更新主程序')), '版本不足写插件模块警告日志');
      // 启用：已装插件要求版本被抬高后启用被拦截
      await plugins.installFromZip(makeZip({
        'plugin.json': JSON.stringify({ ...futureManifest, minAppVersion: APP_VERSION }),
        'index.js': 'module.exports={activate(){}}'
      }));
      const mfPath = pathMod.join(plugins.PLUGINS_DIR, 'check-future', 'plugin.json');
      const mf = JSON.parse(fsMod.readFileSync(mfPath, 'utf8'));
      mf.minAppVersion = '99.0.0';
      fsMod.writeFileSync(mfPath, JSON.stringify(mf));
      const listedFuture = plugins.list().find(p => p.id === 'check-future');
      assert.strictEqual(listedFuture.minAppVersion, '99.0.0');
      assert.strictEqual(listedFuture.appCompatible, false, '列表标注主程序不兼容');
      await assert.rejects(() => plugins.setEnabled('check-future', true), /请先一键更新主程序/);
      assert.strictEqual(db.getPluginState('check-future').enabled, false, '版本不足启用被拦截保持禁用');
      await plugins.uninstall('check-future');
      // 在线安装：索引 minAppVersion 不足 → 下载前拦截（不拉 zip）
      const index = { plugins: [
        { id: 'check-future', name: '未来插件', version: '1.0.0', minAppVersion: '99.0.0',
          downloadUrl: 'https://raw.githubusercontent.com/ttt7788/pan115/main/plugins-dist/check-future.zip' }
      ] };
      let zipFetched = false;
      const mockFetch = async url => {
        if (String(url).includes('plugins-index.json')) {
          return { ok: true, status: 200, headers: { get: () => null }, json: async () => index };
        }
        zipFetched = true;
        return { ok: true, status: 200, headers: { get: () => '0' }, arrayBuffer: async () => new ArrayBuffer(0) };
      };
      const online = await plugins.onlineList(mockFetch);
      assert.strictEqual(online[0].minAppVersion, '99.0.0', '在线索引透传 minAppVersion');
      assert.strictEqual(online[0].appCompatible, false, '在线列表标注不兼容');
      assert.strictEqual(online[0].appVersion, APP_VERSION);
      await assert.rejects(() => plugins.installOnline('check-future', mockFetch), /请先一键更新主程序/);
      assert.strictEqual(zipFetched, false, '版本不足不下载插件包');
      // 现有在线索引与插件源码都声明了 minAppVersion，回收站要求含工具插件支持的版本
      const onlineIndex = JSON.parse(fsMod.readFileSync(pathMod.join(__dirname, 'plugins-index.json'), 'utf8'));
      assert.ok(onlineIndex.plugins.every(x => /^\d+\.\d+\.\d+$/.test(x.minAppVersion || '')), '在线索引全部声明 minAppVersion');
      assert.strictEqual(onlineIndex.plugins.find(x => x.id === 'recycle-clean').minAppVersion, '1.2.0', '回收站插件要求 1.2.0（含定时任务）');
      for (const pid of ['gying', 'telegram', 'tencent-docs', 'recycle-clean']) {
        const srcMf = JSON.parse(fsMod.readFileSync(pathMod.join(__dirname, 'plugins-src', pid, 'plugin.json'), 'utf8'));
        assert.strictEqual(srcMf.minAppVersion, onlineIndex.plugins.find(x => x.id === pid).minAppVersion, pid + ' 源码与索引 minAppVersion 一致');
      }
      const appJs = fsMod.readFileSync(pathMod.join(__dirname, 'public/app.js'), 'utf8');
      assert.ok(appJs.includes('先更新主程序') && appJs.includes('主程序版本 v'), '前端卡片提示先更新、设置页显示主程序版本');
      assert.ok(require('./update').FILES.includes('version.js'), 'version.js 随一键更新同步');
    });
    await okAsync('插件：禁用后不再参与搜索，卸载删文件与状态', async () => {
      await plugins.setEnabled('check-search', false);
      assert.deepStrictEqual(await plugins.searchPluginResources({ title: '自检片' }), []);
      await plugins.uninstall('check-search');
      await plugins.uninstall('check-bad');
      assert.ok(!fsMod.existsSync(pathMod.join(plugins.PLUGINS_DIR, 'check-search')));
      assert.strictEqual(db.getPluginState('check-search'), null);
    });
    ok('插件中心页面与更新清单（不覆盖用户插件）', () => {
      const html = fsMod.readFileSync(pathMod.join(__dirname, 'public/index.html'), 'utf8');
      const appJs = fsMod.readFileSync(pathMod.join(__dirname, 'public/app.js'), 'utf8');
      assert.ok(html.includes('href="#/plugins"') && html.includes('插件'));
      assert.ok(appJs.includes('renderPlugins') && appJs.includes('/api/plugins/install-zip') && appJs.includes('/api/plugins/install-url'));
      const upd = require('./update');
      assert.ok(upd.FILES.includes('plugin.js'));
      assert.ok(!upd.FILES.some(f => f.startsWith('plugins/')), '更新清单不含插件文件（示例已下线，用户插件永不覆盖）');
      assert.ok(fsMod.existsSync(pathMod.join(__dirname, 'PLUGIN.md')), '开发文档存在');
      const serverJs = fsMod.readFileSync(pathMod.join(__dirname, 'server.js'), 'utf8');
      const css = fsMod.readFileSync(pathMod.join(__dirname, 'public/style.css'), 'utf8');
      assert.ok(serverJs.includes("'/api/plugins/doc'") && serverJs.includes("'PLUGIN.md'"), '后端读 PLUGIN.md 提供开发文档接口');
      assert.ok(appJs.includes('开发文档') && appJs.includes('/api/plugins/doc') && appJs.includes('renderMarkdown'), '插件页有开发文档区域并渲染');
      assert.ok(appJs.includes('data-doc-copy') && appJs.includes('copyText'), '代码块可复制');
      assert.ok(css.includes('.doc-body') && css.includes('.doc-code'), '开发文档浅色样式');
      assert.ok(upd.FILES.includes('PLUGIN.md'), '开发文档随一键更新同步');
      assert.ok(!fsMod.existsSync(pathMod.join(__dirname, 'plugins/example/plugin.json')), '示例插件已删除');
      assert.ok(appJs.includes('/api/plugins/online') && appJs.includes('/api/plugins/install-online'), '插件中心有在线安装');
      assert.ok(appJs.includes('mergedPlugins') && appJs.includes('plugin-grid') && appJs.includes('data-plugin-card'), '在线与已安装合并为一插件一张卡');
      assert.ok(!appJs.includes('plugin-online-list') && !appJs.includes('plugin-section-title'), '不再有在线/已安装重复分区');
      assert.ok(appJs.includes('data-plugin-settings') && appJs.includes('data-plugin-toggle') && appJs.includes('data-plugin-install'), '卡片含设置/启停/安装升级操作');
      assert.ok(css.includes('.plugin-grid') && css.includes('.plugin-card-actions'), '插件卡片网格样式');
      assert.ok(appJs.includes('openPluginSettings') && appJs.includes('plugin-modal'), '点卡片/安装后弹出设置界面');
      assert.ok(serverJs.includes("'/api/plugins/online'") && serverJs.includes("'/api/plugins/install-online'"), '在线插件接口');
      const onlineIndex = JSON.parse(fsMod.readFileSync(pathMod.join(__dirname, 'plugins-index.json'), 'utf8'));
      assert.ok(onlineIndex.plugins.some(x => x.id === 'gying' && x.downloadUrl.endsWith('plugins-dist/gying.zip')), '在线索引含 Gying');
      assert.ok(fsMod.existsSync(pathMod.join(__dirname, 'plugins-dist/gying.zip')), 'Gying 在线安装包存在');
      assert.ok(onlineIndex.plugins.some(x => x.id === 'telegram' && x.downloadUrl.endsWith('plugins-dist/telegram.zip')), '在线索引含 TG 频道搜索');
      assert.ok(fsMod.existsSync(pathMod.join(__dirname, 'plugins-dist/telegram.zip')), 'TG 插件在线安装包存在');
      assert.ok(onlineIndex.plugins.some(x => x.id === 'tencent-docs' && x.downloadUrl.endsWith('plugins-dist/tencent-docs.zip')), '在线索引含腾讯文档资源');
      assert.ok(fsMod.existsSync(pathMod.join(__dirname, 'plugins-dist/tencent-docs.zip')), '腾讯文档插件在线安装包存在');
      assert.ok(!appJs.includes('chan-add') && !appJs.includes('set-pansou-ch'), '设置中心已去掉 TG/盘搜频道配置区');
      assert.ok(appJs.includes("f.type === 'textarea'"), '插件配置支持多行文本（频道列表）');
    });
    await okAsync('插件：Gying 插件加载与 mock 搜索解析（115/磁力/提取码）', async () => {
      const gyingDir = pathMod.join(__dirname, 'plugins-src/gying');
      const manifest = JSON.parse(fsMod.readFileSync(pathMod.join(gyingDir, 'plugin.json'), 'utf8'));
      assert.strictEqual(manifest.id, 'gying');
      assert.ok(manifest.config.some(c => c.key === 'password' && c.type === 'password'), '密码配置脱敏');
      const gying = require(pathMod.join(gyingDir, 'index.js'));
      let sourceFn = null;
      const cfg = { siteUrl: 'https://gying.example', username: '', password: '', cookie: 'PHPSESSID=x', includeMagnet: true, maxDetails: 8 };
      const ctx = {
        registerResourceSource: (name, fn) => { sourceFn = fn; },
        config: { get: k => cfg[k], set: () => {} },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        fetch: async (url) => {
          const isDetail = String(url).includes('/res/downurl/');
          const body = isDetail
            ? JSON.stringify({ code: 200, panlist: { url: ['https://115.com/s/swabc123?password=a1b2', 'https://pan.quark.cn/s/xyz'], p: ['', ''], name: ['2160p WEB-DL H.265', '夸克版'], type: [5, 2] }, downlist: { list: { m: ['0123456789abcdef0123456789abcdef01234567'], t: ['自检片 2026 1080p'], s: ['18.5GB'] } } })
            : '<script>_obj.search = {"q":"自检片","l":{"title":["自检片","别的片"],"year":[2026,2020],"d":["mv","mv"],"i":["abc","def"]}};</script>';
          return { status: 200, headers: { get: () => null, getSetCookie: () => [] }, text: async () => body };
        }
      };
      gying.activate(ctx);
      assert.ok(sourceFn, '注册了搜索源');
      const out = await sourceFn({ title: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(out.length, 2, '只收 115+磁力，夸克忽略');
      assert.ok(out[0].url.includes('115.com/s/swabc123') && out[0].receiveCode === 'a1b2', '115 链接与提取码');
      assert.ok(out[1].url.startsWith('magnet:?xt=urn:btih:') && out[1].sizeText === '18.5GB', '磁力与体积');
    });
    await okAsync('插件：腾讯文档资源 mock 解析（智能表格/失效跳过/提取码/缓存）', async () => {
      const tdDir = pathMod.join(__dirname, 'plugins-src/tencent-docs');
      const manifest = JSON.parse(fsMod.readFileSync(pathMod.join(tdDir, 'plugin.json'), 'utf8'));
      assert.strictEqual(manifest.id, 'tencent-docs');
      assert.ok(manifest.config.some(c => c.key === 'cacheHours' && c.default === 12), '缓存时长默认 12 小时');
      const td = require(pathMod.join(tdDir, 'index.js'));
      assert.strictEqual(td._test.docIdFromUrl('https://docs.qq.com/smartsheet/DU0JQR3lkS1huck9U'), 'DU0JQR3lkS1huck9U');
      const txt = v => ({ 1: [{ 1: 'text', 2: v }] });
      const fields = { f1: { 30: '名称', 31: 1 }, f2: { 30: '年份', 31: 1 }, f3: { 30: '分享链接', 31: 1 }, f4: { 30: '提取码', 31: 1 }, f5: { 30: '有效性', 31: 17, 17: { 3: [{ 1: 'ok', 2: '有效' }, { 1: 'bad', 2: '已失效' }] } } };
      const rowsData = {
        r1: { 1: { f1: txt('自检片 2160p'), f2: txt('2026'), f3: txt('https://115.com/s/swgood1'), f4: txt('a1b2'), f5: { 17: ['ok'] } } },
        r2: { 1: { f1: txt('自检片 1080p'), f2: txt('2026'), f3: txt('https://115.com/s/swdead1?password=<redacted>'), f5: { 17: ['bad'] } } },
        r3: { 1: { f1: txt('别的片'), f2: txt('2020'), f3: txt('https://115.com/s/swother?password=<redacted>') } }
      };
      const payload = { clientVars: { collab_client_vars: { padSubId: 's1', initialAttributedText: { text: [{
        workbook: JSON.stringify([{ id: 's1', name: '电影' }]),
        smartsheet: JSON.stringify([[{ t: 3005, c: { 1: 's1', 3: { 3: fields, 4: [{ 4: { 1: ['r1', 'r2', 'r3'], 2: ['f1', 'f2', 'f3', 'f4', 'f5'] } }] } } },
          { t: 3028, c: { 1: 's1', 2: { 1: rowsData } } }]])
      }] } } } };
      let fetches = 0;
      let sourceFn = null;
      const cfg = { enableDoc1: true, enableDoc2: false, docUrls: '', cacheHours: 12 };
      td.activate({
        registerResourceSource: (name, fn) => { sourceFn = fn; },
        config: { get: k => cfg[k], set: () => {} },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        plugin: { dir: '' },
        fetch: async () => { fetches++; return { ok: true, status: 200, text: async () => JSON.stringify(payload) }; }
      });
      const out = await sourceFn({ title: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(out.length, 1, '失效行跳过、只返回匹配片名');
      assert.ok(out[0].url.includes('swgood1') && out[0].receiveCode === 'a1b2', '115 链接与提取码');
      const before = fetches;
      await sourceFn({ title: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(fetches, before, '缓存期内不重复拉取');
    });
    await okAsync('插件：旧版示例插件自动移除，不再展示', async () => {
      const exDir = pathMod.join(plugins.PLUGINS_DIR, 'example');
      fsMod.mkdirSync(exDir, { recursive: true });
      fsMod.writeFileSync(pathMod.join(exDir, 'plugin.json'), JSON.stringify({ ...testPluginManifest, id: 'example' }));
      fsMod.writeFileSync(pathMod.join(exDir, 'index.js'), 'module.exports={activate(){}}');
      db.setPluginState('example', { enabled: false, config: {} });
      assert.ok(!plugins.list().some(p => p.id === 'example'), '列表不展示示例插件');
      assert.ok(!fsMod.existsSync(exDir), '示例插件文件已移除');
      assert.strictEqual(db.getPluginState('example'), null, '示例插件状态已清除');
    });
    await okAsync('插件：在线索引标注安装/升级状态并在线安装', async () => {
      const onlineManifest = { ...testPluginManifest, id: 'check-online', name: '在线自检插件', version: '2.0.0', permissions: ['resource'] };
      const zip = makeZip({ 'plugin.json': JSON.stringify(onlineManifest), 'index.js': testPluginCode });
      const index = { plugins: [
        { id: 'check-online', name: '在线自检插件', version: '2.0.0', author: 'check', description: '在线安装自检',
          downloadUrl: 'https://raw.githubusercontent.com/ttt7788/pan115/main/plugins-dist/check-online.zip' },
        { id: 'check-evil2', name: '第三方包', version: '9.9.9', downloadUrl: 'https://evil.example/x.zip' }
      ] };
      const fetched = [];
      const mockFetch = async (url, opts) => {
        fetched.push({ url: String(url), headers: (opts && opts.headers) || {} });
        return String(url).includes('plugins-index.json')
          ? { ok: true, status: 200, headers: { get: () => null }, json: async () => index }
          : { ok: true, status: 200, headers: { get: () => String(zip.length) }, arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.length) };
      };
      let list = await plugins.onlineList(mockFetch);
      assert.ok(/[?&]t=\d+/.test(fetched[0].url), '在线索引拉取带时间戳防缓存');
      assert.strictEqual(fetched[0].headers['Cache-Control'], 'no-cache', '在线索引拉取带 no-cache 头');
      assert.strictEqual(list.length, 1, '非本仓库下载地址的索引条目被拒绝');
      assert.strictEqual(list[0].installed, false);
      const info = await plugins.installOnline('check-online', mockFetch);
      const zipFetch = fetched.find(f => f.url.includes('check-online.zip'));
      assert.ok(zipFetch && /[?&]t=\d+/.test(zipFetch.url), '在线安装 zip 下载带时间戳防缓存');
      assert.strictEqual(zipFetch.headers['Cache-Control'], 'no-cache', 'zip 下载带 no-cache 头');
      assert.strictEqual(info.id, 'check-online');
      assert.strictEqual(info.version, '2.0.0');
      list = await plugins.onlineList(mockFetch);
      assert.strictEqual(list[0].installed, true, '安装后标注已安装');
      assert.strictEqual(list[0].upgradable, false);
      assert.strictEqual(plugins.compareVersion('1.1.0', '1.0.0'), 1);
      assert.strictEqual(plugins.compareVersion('1.0.0', '1.0.0'), 0);
      await plugins.uninstall('check-online');
    });
    await okAsync('插件：Gying 全名搜不到时主标题兜底，阶段日志与链接变体提取', async () => {
      const gying = require(pathMod.join(__dirname, 'plugins-src/gying/index.js'));
      let sourceFn = null;
      const logs = [];
      const cfg = { siteUrl: 'https://gying.example', username: '', password: '', cookie: 'PHPSESSID=x', includeMagnet: true, maxDetails: 8 };
      const ctx = {
        registerResourceSource: (name, fn) => { sourceFn = fn; },
        config: { get: k => cfg[k], set: () => {} },
        log: { info: m => logs.push(m), warn: m => logs.push(m), error: () => {} },
        fetch: async (url) => {
          const u = decodeURIComponent(String(url));
          let body;
          if (u.includes('/res/downurl/')) {
            body = JSON.stringify({ code: 200, panlist: {
              url: ['https://www.115.com/s/abc123_-x?pwd=zz99', 'barecode123', 'https://pan.quark.cn/s/q1'],
              p: ['', '', ''], name: ['2160p WEB-DL', '1080p', '夸克版'], type: [5, 5, 2],
              tname: ['迅雷', '百度', '夸克', '天翼', '移动', '115', '123', 'UC', '阿里'] },
              downlist: { list: { m: [], t: [], s: [], u: ['magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567'] } } });
          } else if (u.includes('q=饥饿游戏：收获日出')) {
            body = '<script>_obj.search = {"l":{"title":[],"year":[],"d":[],"i":[]}};</script>';
          } else {
            body = '<script>_obj.search = {"l":{"title":["饥饿游戏：收获日出","饥饿游戏"],"year":[2026,2012],"d":["mv","mv"],"i":["a1","a2"]}};</script>';
          }
          return { status: 200, headers: { get: () => null, getSetCookie: () => [] }, text: async () => body };
        }
      };
      gying.activate(ctx);
      const out = await sourceFn({ title: '饥饿游戏：收获日出', year: 2026, mediaType: 'movie' });
      assert.strictEqual(out.length, 3, '115 变体链接+裸分享码+磁力，夸克忽略，同名旧片不查详情');
      assert.ok(out[0].url === 'https://www.115.com/s/abc123_-x' && out[0].receiveCode === 'zz99', 'www 域名与 pwd 提取码');
      assert.ok(out[1].url === 'https://115.com/s/barecode123', '裸分享码拼 115 链接');
      assert.ok(out[2].url.startsWith('magnet:?xt=urn:btih:'), 'downlist 完整磁力兜底');
      assert.ok(logs.some(m => m.includes('搜索「饥饿游戏：收获日出」：结果 0 条')), '全名阶段日志');
      assert.ok(logs.some(m => m.includes('搜索「饥饿游戏」：结果 2 条，匹配')), '主标题兜底阶段日志');
      assert.ok(logs.some(m => m.includes('详情 1 条') && m.includes('115 2 条')), '详情链接阶段日志');
      assert.deepStrictEqual(gying._test.keywordsFor('饥饿游戏：收获日出'), ['饥饿游戏：收获日出', '饥饿游戏', '饥饿游戏收获日出']);
    });
    await okAsync('插件：Gying 会话持久化复用/失效重登一次/失败退避/清会话', async () => {
      const gying = require(pathMod.join(__dirname, 'plugins-src/gying/index.js'));
      const manifest = JSON.parse(fsMod.readFileSync(pathMod.join(__dirname, 'plugins-src/gying/plugin.json'), 'utf8'));
      assert.ok(manifest.config.some(c => c.key === 'userAgent'), 'UA 可配置');
      assert.ok(manifest.config.some(c => c.key === 'clearSession' && c.type === 'boolean'), '清除登录会话开关');
      const dir = fsMod.mkdtempSync(pathMod.join(require('os').tmpdir(), 'pan115-gying-'));
      const cfg = { siteUrl: 'https://gying.example', username: 'u1', password: 'pw', cookie: '', includeMagnet: true, maxDetails: 8, userAgent: '', clearSession: false };
      let logins = 0; const uas = []; let kicked = false; let loginOk = true;
      const mkCtx = () => {
        let fn = null;
        const ctx = {
          registerResourceSource: (n, f) => { fn = f; },
          config: { get: k => cfg[k], set: (k, v) => { cfg[k] = v; } },
          log: { info: () => {}, warn: () => {}, error: () => {} },
          plugin: { dir },
          fetch: async (url, opts) => {
            uas.push(opts.headers['User-Agent']);
            const u = String(url);
            const resp = (body, cookies) => ({ status: 200, headers: { get: () => null, getSetCookie: () => cookies || [] }, text: async () => body });
            if (u.includes('/user/login') && opts.method === 'POST') {
              logins++;
              return loginOk ? resp(JSON.stringify({ code: 200 }), ['PHPSESSID=sess' + logins + '; Path=/', 'app_auth=auth' + logins + '; Path=/'])
                : resp(JSON.stringify({ code: 401 }));
            }
            if (u.includes('/user/login')) return resp('<html>login</html>');
            if (kicked) return resp("_BT.PC.HTML('login')");
            if (u.includes('/res/downurl/')) return resp(JSON.stringify({ code: 200, panlist: { url: ['https://115.com/s/swsess1'], p: ['ab12'], name: ['2160p'], type: [5] }, downlist: { list: {} } }));
            return resp('<script>_obj.search = {"l":{"title":["自检片"],"year":[2026],"d":["mv"],"i":["a1"]}};</script>');
          }
        };
        gying.activate(ctx);
        return fn;
      };
      // 首次：登录一次并落盘
      let fn = mkCtx();
      let out = await fn({ title: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(out.length, 1); assert.strictEqual(logins, 1, '首次登录一次');
      const sessFile = pathMod.join(dir, 'session.json');
      assert.ok(fsMod.existsSync(sessFile), '会话已落盘');
      if (process.platform !== 'win32') assert.strictEqual(fsMod.statSync(sessFile).mode & 0o777, 0o600, '会话文件 0600');
      assert.strictEqual(JSON.parse(fsMod.readFileSync(sessFile, 'utf8')).cookies.PHPSESSID, 'sess1');
      // 模拟重启：新 activate 复用会话，不再登录
      fn = mkCtx();
      out = await fn({ title: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(out.length, 1); assert.strictEqual(logins, 1, '重启后复用会话不重登');
      assert.ok(uas.every(x => x === uas[0] && x.includes('Chrome/126')), '固定同一 UA');
      // 会话被踢：失效后只重登一次并更新保存的 Cookie
      kicked = true;
      await assert.rejects(() => fn({ title: '自检片', year: 2026, mediaType: 'movie' }), /登录失败|退避|未登录|need-login|登录失效/);
      // 上面 kicked 持续时重登后搜索仍 need-login 会再次抛错；恢复后应已是新会话
      kicked = false;
      const loginsAfterKick = logins;
      out = await fn({ title: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(out.length, 1);
      assert.ok(loginsAfterKick >= 2, '失效时重新登录');
      assert.strictEqual(logins, loginsAfterKick, '新会话复用不重复登录');
      // 换账号自动清会话并按新账号登录
      cfg.username = 'u2';
      out = await fn({ title: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(JSON.parse(fsMod.readFileSync(sessFile, 'utf8')).username, 'u2', '换账号清旧会话');
      // 清除会话开关
      cfg.clearSession = true;
      out = await fn({ title: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(cfg.clearSession, false, '清除开关自动复位');
      // 登录失败退避：清会话后密码错误，第二次不再打登录接口
      cfg.clearSession = true; loginOk = false;
      await assert.rejects(() => fn({ title: '自检片', year: 2026, mediaType: 'movie' }), /登录失败/);
      const loginsAfterFail = logins;
      await assert.rejects(() => fn({ title: '自检片', year: 2026, mediaType: 'movie' }), /退避/);
      assert.strictEqual(logins, loginsAfterFail, '退避期内不重复登录');
      fsMod.rmSync(dir, { recursive: true, force: true });
    });
    await okAsync('插件：TG 频道搜索加载与 mock 搜索（频道解析/115/磁力/相关性过滤）', async () => {
      const tgDir = pathMod.join(__dirname, 'plugins-src/telegram');
      const manifest = JSON.parse(fsMod.readFileSync(pathMod.join(tgDir, 'plugin.json'), 'utf8'));
      assert.strictEqual(manifest.id, 'telegram');
      assert.ok(manifest.config.some(c => c.key === 'channels' && c.type === 'textarea'), '频道列表多行配置');
      const tg = require(pathMod.join(tgDir, 'index.js'));
      assert.deepStrictEqual(
        tg._test.parseChannels('QukanMovie\n@Lsp115\nhttps://t.me/s/tgsearchers7\nt.me/abc_chan, QukanMovie\n!!bad'),
        ['QukanMovie', 'Lsp115', 'tgsearchers7', 'abc_chan'], '频道名/@/链接解析去重');
      let sourceFn = null;
      const cfg = { channels: 'testchan', includeMagnet: true, timeoutSec: 12 };
      const html = '<div class="tgme_widget_message_wrap" data-post="testchan/1"><div class="tgme_widget_message_text">自检片 2026 2160p 18GB 提取码：ab34 https://115.com/s/swtg1234</div></div>'
        + '<div class="tgme_widget_message_wrap" data-post="testchan/2"><div class="tgme_widget_message_text">别的片 1080p https://115.com/s/swother1</div></div>';
      const ctx = {
        registerResourceSource: (name, fn) => { sourceFn = fn; },
        config: { get: k => cfg[k], set: () => {} },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        fetch: async (url) => {
          assert.ok(String(url).startsWith('https://t.me/s/testchan?q='), '走公开频道预览页');
          return { ok: true, status: 200, text: async () => html };
        }
      };
      tg.activate(ctx);
      const out = await sourceFn({ title: '自检片', keyword: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(out.length, 1, '只留片名相关消息');
      assert.ok(out[0].url.includes('115.com/s/swtg1234') && out[0].receiveCode === 'ab34' && out[0].sizeText === '18GB');
    });
    await okAsync('插件：TG 首次安装自动迁移旧频道配置并启用', async () => {
      const savedTg = config.get().tgChannels;
      const savedPansouCh = config.get().pansouChannels;
      const savedPansouOn = config.get().pansouEnabled;
      try {
        config.save({
          tgChannels: [{ name: 'QukanMovie', enabled: true }, { name: 'disabledchan', enabled: false }],
          pansouChannels: ['tgsearchers7'], pansouEnabled: true
        });
        assert.deepStrictEqual(plugins._migrateLegacyTgChannels(), ['QukanMovie', 'tgsearchers7']);
        const zip = fsMod.readFileSync(pathMod.join(__dirname, 'plugins-dist/telegram.zip'));
        const info = await plugins.installFromZip(zip);
        assert.strictEqual(info.id, 'telegram');
        assert.strictEqual(info.enabled, true, '迁移后自动启用');
        assert.strictEqual(info.config.channels, 'QukanMovie\ntgsearchers7', '旧频道写入插件配置');
        await plugins.uninstall('telegram');
        assert.strictEqual(db.getPluginState('telegram'), null);
      } finally {
        try { await plugins.uninstall('telegram'); } catch { /* 已卸载 */ }
        config.save({ tgChannels: savedTg, pansouChannels: savedPansouCh, pansouEnabled: savedPansouOn });
      }
    });

    await okAsync('插件：工具动作注册/执行/权限与回收站接口表单', async () => {
      const pan = require('./pan115');
      assert.deepStrictEqual(pan.buildRecycleCleanForm([], ''), { password: '000000' }, '清空全部不传 tid，密码补齐 6 位');
      assert.deepStrictEqual(pan.buildRecycleCleanForm(['11', '22', '11'], '123'), { password: '000123', tid: '11,22' }, '指定条目 tid 逗号分隔去重');
      assert.strictEqual(pan.normalizeSecretPassword(' 654321 '), '654321');
      const parsed = pan.parseRecycleList({ count: 2, offset: 0, data: [
        { id: '101', file_name: '旧电影.mkv', file_size: '1073741824', type: '1', dtime: 1700000000, parent_id: '555' },
        { id: '102', file_name: '待整理', file_size: 0, type: '2' }
      ] });
      assert.strictEqual(parsed.count, 2);
      assert.ok(parsed.list[0].name === '旧电影.mkv' && parsed.list[0].size === 1073741824 && !parsed.list[0].isDir && parsed.list[0].parentId === '555');
      assert.ok(parsed.list[1].isDir, 'type=2 是文件夹');
      assert.ok(/安全密钥/.test(pan.recycleCleanError(new Error('password error')).message), '密码错误明确报错');
      // 工具插件：registerAction + pan115 权限
      const manifest = { id: 'check-tool', name: '自检工具', version: '1.0.0', author: 'check', entry: 'index.js', apiVersion: 1,
        permissions: ['action', 'pan115', 'config'], config: [{ key: 'password', label: '密码', type: 'password', default: '' }] };
      const code = `'use strict';
        function activate(ctx) {
          ctx.registerAction({ id: 'view', label: '查看', confirm: true }, async () => ({ message: '共 3 条' }));
          ctx.registerAction('清空', async () => { throw new Error('模拟失败'); });
        }
        module.exports = { activate };`;
      await plugins.installFromZip(makeZip({ 'plugin.json': JSON.stringify(manifest), 'index.js': code }));
      await plugins.setEnabled('check-tool', true);
      const listed = plugins.list().find(x => x.id === 'check-tool');
      assert.strictEqual(listed.actions.length, 2, '设置弹窗动作列表');
      assert.ok(listed.actions[0].confirm.includes('查看'), 'confirm 文案');
      assert.deepStrictEqual(await plugins.runAction('check-tool', 'view'), { message: '共 3 条' });
      await assert.rejects(() => plugins.runAction('check-tool', '清空'), /模拟失败/);
      await assert.rejects(() => plugins.runAction('check-tool', 'nope'), /没有这个动作/);
      await plugins.setEnabled('check-tool', false);
      await assert.rejects(() => plugins.runAction('check-tool', 'view'), /未启用/);
      assert.deepStrictEqual(plugins.list().find(x => x.id === 'check-tool').actions, [], '禁用后无动作按钮');
      await plugins.uninstall('check-tool');
      // 无 action 权限注册动作应抛错
      const noPerm = { ...manifest, id: 'check-tool2', permissions: ['config'] };
      await plugins.installFromZip(makeZip({ 'plugin.json': JSON.stringify(noPerm),
        'index.js': "module.exports={activate(ctx){ctx.registerAction('x',async()=>1)}}" }));
      await assert.rejects(() => plugins.setEnabled('check-tool2', true), /action 权限/);
      await plugins.uninstall('check-tool2');
      const appJs = fsMod.readFileSync(pathMod.join(__dirname, 'public/app.js'), 'utf8');
      assert.ok(appJs.includes('data-plugin-action') && appJs.includes('/action/'), '设置弹窗动作按钮与执行接口');
      assert.ok(appJs.includes("pan115: '115 网盘'"), '插件中心展示 pan115 权限');
      const serverJs = fsMod.readFileSync(pathMod.join(__dirname, 'server.js'), 'utf8');
      assert.ok(serverJs.includes('runAction'), '后端动作执行路由');
      const doc = fsMod.readFileSync(pathMod.join(__dirname, 'PLUGIN.md'), 'utf8');
      assert.ok(doc.includes('registerAction') && doc.includes('ctx.pan115') && doc.includes('scheduleDaily'), '开发文档同步工具插件与定时任务接口');
    });
    await okAsync('插件：115 回收站清空 mock（查看/指定文件夹/全部清空/密码）', async () => {
      const dir = pathMod.join(__dirname, 'plugins-src/recycle-clean');
      const manifest = JSON.parse(fsMod.readFileSync(pathMod.join(dir, 'plugin.json'), 'utf8'));
      assert.strictEqual(manifest.id, 'recycle-clean');
      assert.ok(manifest.permissions.includes('pan115') && manifest.permissions.includes('action') && manifest.permissions.includes('schedule'), '回收站插件声明定时权限');
      assert.ok(manifest.config.some(c => c.key === 'password' && c.type === 'password'), '安全密钥脱敏配置');
      assert.ok(manifest.config.some(c => c.key === 'folder'), '指定文件夹配置');
      assert.ok(manifest.config.some(c => c.key === 'scheduleEnabled' && c.type === 'boolean' && c.default === false), '定时清空开关默认关');
      assert.ok(manifest.config.some(c => c.key === 'scheduleTime' && c.default === '04:30'), '定时清空时间配置');
      const onlineIndex = JSON.parse(fsMod.readFileSync(pathMod.join(__dirname, 'plugins-index.json'), 'utf8'));
      assert.ok(onlineIndex.plugins.some(x => x.id === 'recycle-clean' && x.downloadUrl.endsWith('plugins-dist/recycle-clean.zip')), '在线索引含回收站清空');
      assert.ok(fsMod.existsSync(pathMod.join(__dirname, 'plugins-dist/recycle-clean.zip')), '回收站插件安装包存在');
      const mod = require(pathMod.join(dir, 'index.js'));
      assert.ok(mod._test.matchFolder({ id: '1', name: '待整理', isDir: true, parentId: '', parentName: '' }, '待整理'));
      assert.ok(mod._test.matchFolder({ id: '2', name: 'a.mkv', isDir: false, parentId: '555', parentName: '' }, '555'));
      assert.ok(!mod._test.matchFolder({ id: '3', name: 'b.mkv', isDir: false, parentId: '999', parentName: '' }, '待整理'));
      const items = [
        { id: '101', name: '待整理', size: 0, isDir: true, parentId: '', parentName: '' },
        { id: '102', name: '旧片.mkv', size: 2 * 1024 ** 3, isDir: false, parentId: '101', parentName: '待整理' },
        { id: '103', name: '别的文件.mkv', size: 1024 ** 3, isDir: false, parentId: '999', parentName: '' }
      ];
      const cfg = { password: '123456', folder: '待整理', scheduleEnabled: true, scheduleTime: '04:30' };
      const calls = [];
      const actions = {};
      let scheduled = null;
      mod.activate({
        registerAction: (opts, fn) => { actions[opts.id] = fn; },
        scheduleDaily: (opts, fn) => { scheduled = { opts, fn }; },
        config: { get: k => cfg[k], set: () => {} },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        pan115: {
          recycleListAll: async () => ({ count: items.length, list: items, truncated: false }),
          recycleClean: async (ids, password) => { calls.push({ ids, password }); return { cleared: ids.length ? 'selected' : 'all', deleted: ids.length }; }
        }
      });
      const view = await actions.view();
      assert.ok(view.message.includes('回收站共 3 条') && view.message.includes('匹配 2 条'), '查看统计与指定文件夹匹配');
      const cleared = await actions.clear();
      assert.deepStrictEqual(calls[0], { ids: ['101', '102'], password: '123456' }, '指定文件夹只删匹配条目并带密码');
      assert.strictEqual(cleared.deleted, 2);
      cfg.folder = '';
      const clearedAll = await actions.clear();
      assert.deepStrictEqual(calls[1], { ids: [], password: '123456' }, '留空文件夹清空全部（不传 tid）');
      assert.strictEqual(clearedAll.deleted, 3);
      cfg.folder = '不存在的文件夹';
      const none = await actions.clear();
      assert.strictEqual(none.deleted, 0, '无匹配不删除');
      assert.strictEqual(calls.length, 2, '无匹配不调用删除接口');
      // 定时清空：注册信息 + 到点执行复用指定文件夹/安全密钥配置
      assert.ok(scheduled && scheduled.opts.id === 'daily-clear', '注册定时清空任务');
      assert.strictEqual(scheduled.opts.enabled(), true, '定时开关读配置');
      assert.strictEqual(scheduled.opts.time(), '04:30', '定时时间读配置');
      cfg.folder = '待整理';
      const timed = await scheduled.fn();
      assert.deepStrictEqual(calls[2], { ids: ['101', '102'], password: '123456' }, '定时清空复用文件夹与安全密钥');
      assert.strictEqual(timed.deleted, 2);
    });
    await okAsync('插件：定时任务统一调度（到点触发/每天一次/失败不重试/禁用取消）', async () => {
      assert.deepStrictEqual(plugins.parseDailyTime('04:30'), { hour: 4, minute: 30 });
      assert.deepStrictEqual(plugins.parseDailyTime('4:05'), { hour: 4, minute: 5 });
      assert.strictEqual(plugins.parseDailyTime('24:00'), null);
      assert.strictEqual(plugins.parseDailyTime('4.30'), null);
      const manifest = { id: 'check-schedule', name: '自检定时', version: '1.0.0', author: 'check', entry: 'index.js', apiVersion: 1,
        minAppVersion: '1.2.0', permissions: ['schedule', 'config'],
        config: [
          { key: 'enabled', label: '开关', type: 'boolean', default: false },
          { key: 'time', label: '时间', type: 'text', default: '04:30' },
          { key: 'fail', label: '模拟失败', type: 'boolean', default: false },
          { key: 'count', label: '次数', type: 'number', default: 0 }
        ] };
      const code = `'use strict';
        function activate(ctx) {
          ctx.scheduleDaily({
            id: 'daily', label: '每日任务',
            enabled: () => ctx.config.get('enabled') === true,
            time: () => ctx.config.get('time')
          }, async () => {
            ctx.config.set('count', (ctx.config.get('count') || 0) + 1);
            if (ctx.config.get('fail')) throw new Error('安全密钥错误（模拟）');
            return { message: '跑了' };
          });
        }
        module.exports = { activate };`;
      await plugins.installFromZip(makeZip({ 'plugin.json': JSON.stringify(manifest), 'index.js': code }));
      await plugins.setEnabled('check-schedule', true);
      assert.strictEqual(plugins.list().find(x => x.id === 'check-schedule').schedules.length, 1, '已加载定时任务列表');
      const day1 = new Date(2027, 0, 2, 4, 30, 0);
      assert.strictEqual(await plugins._tickSchedules(day1), 0, '开关未开不执行');
      await plugins.saveConfig('check-schedule', { enabled: true, time: '04:30' });
      assert.strictEqual(await plugins._tickSchedules(new Date(2027, 0, 2, 4, 29, 0)), 0, '未到点不执行');
      assert.strictEqual(await plugins._tickSchedules(day1), 1, '到点执行');
      assert.strictEqual(db.getPluginState('check-schedule').config.count, 1);
      assert.strictEqual(await plugins._tickSchedules(new Date(2027, 0, 2, 4, 31, 0)), 0, '同一天不重复执行');
      // 次日失败（密码错误）：尝试一次后当天不再重试
      await plugins.saveConfig('check-schedule', { fail: true });
      assert.strictEqual(await plugins._tickSchedules(new Date(2027, 0, 3, 4, 30, 0)), 1, '次日再执行');
      assert.strictEqual(db.getPluginState('check-schedule').config.count, 2);
      assert.strictEqual(await plugins._tickSchedules(new Date(2027, 0, 3, 4, 35, 0)), 0, '失败当天不重试');
      // 错过窗口（服务未运行）：当天跳过不补跑
      await plugins.saveConfig('check-schedule', { fail: false });
      assert.strictEqual(await plugins._tickSchedules(new Date(2027, 0, 4, 9, 0, 0)), 0, '错过窗口不补跑');
      assert.strictEqual(db.getPluginState('check-schedule').config.count, 2);
      // 禁用自动取消
      await plugins.setEnabled('check-schedule', false);
      assert.deepStrictEqual(plugins.list().find(x => x.id === 'check-schedule').schedules, [], '禁用后无定时任务');
      assert.strictEqual(await plugins._tickSchedules(new Date(2027, 0, 5, 4, 30, 0)), 0, '禁用后不执行');
      await plugins.uninstall('check-schedule');
      // 无 schedule 权限注册定时任务应抛错
      const noPerm = { ...manifest, id: 'check-schedule2', permissions: ['config'] };
      await plugins.installFromZip(makeZip({ 'plugin.json': JSON.stringify(noPerm),
        'index.js': "module.exports={activate(ctx){ctx.scheduleDaily({id:'x',label:'x'},async()=>1)}}" }));
      await assert.rejects(() => plugins.setEnabled('check-schedule2', true), /schedule 权限/);
      await plugins.uninstall('check-schedule2');
      const appJs = fsMod.readFileSync(pathMod.join(__dirname, 'public/app.js'), 'utf8');
      assert.ok(appJs.includes("schedule: '定时任务'"), '插件中心展示定时任务权限');
    });
    await okAsync('插件：老九网盘 mock 解析（搜索页/详情页/115+磁力/提取码/年份过滤）', async () => {
      const ljDir = pathMod.join(__dirname, 'plugins-src/laojiu');
      const manifest = JSON.parse(fsMod.readFileSync(pathMod.join(ljDir, 'plugin.json'), 'utf8'));
      assert.strictEqual(manifest.id, 'laojiu');
      assert.strictEqual(manifest.minAppVersion, '1.0.0');
      const onlineIndex = JSON.parse(fsMod.readFileSync(pathMod.join(__dirname, 'plugins-index.json'), 'utf8'));
      assert.ok(onlineIndex.plugins.some(x => x.id === 'laojiu' && x.downloadUrl.endsWith('plugins-dist/laojiu.zip')), '在线索引含老九网盘');
      assert.ok(fsMod.existsSync(pathMod.join(__dirname, 'plugins-dist/laojiu.zip')), '老九插件在线安装包存在');
      const lj = require(pathMod.join(ljDir, 'index.js'));
      const searchHtml = '<div class="card"><h3>自检片 (2026) 2160p WEB-DL</h3><p>简介</p><a href="/r/AbC123">详情</a></div>'
        + '<div class="card"><h3>自检片 (2019) 1080p</h3><a href="/r/XyZ789">详情</a></div>'
        + '<div class="card"><h3>别的片 (2026)</h3><a href="/r/QwE456">详情</a></div>';
      const items = lj._test.parseSearchHtml(searchHtml);
      assert.strictEqual(items.length, 3, '搜索页解析出 3 条详情');
      assert.strictEqual(items[0].code, 'AbC123');
      assert.ok(items[0].title.includes('自检片 (2026)'), '标题取详情链接前最近标题');
      assert.ok(lj._test.titleMatches('自检片 (2026) 2160p', { title: '自检片', year: 2026 }), '片名+年份匹配');
      assert.ok(!lj._test.titleMatches('自检片 (2019) 1080p', { title: '自检片', year: 2026 }), '年份差太多排除');
      let sourceFn = null;
      const cfg = { siteUrl: 'https://pan.example', includeMagnet: true, maxResults: 20 };
      const ctx = {
        registerResourceSource: (name, fn) => { sourceFn = fn; },
        config: { get: k => cfg[k], set: () => {} },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        fetch: async (url) => {
          const u = String(url);
          const body = u.includes('/r/AbC123')
            ? '<h2>网盘资源 (4)</h2><div>迅雷网盘 <a href="https://pan.xunlei.com/s/VOxyz?pwd=LGSB">迅雷下载</a> 提取码：LGSB</div>'
              + '<div>115网盘 <a href="https://115.com/s/swabc123?password=<redacted>">115网盘</a> 提取码：a1b2</div>'
              + '<a href="https://pan.quark.cn/s/xyz">夸克网盘</a> '
              + '<span>magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=自检片</span>'
            : searchHtml;
          return { ok: true, status: 200, headers: { get: () => null }, text: async () => body };
        }
      };
      lj.activate(ctx);
      assert.ok(sourceFn, '注册了搜索源');
      const out = await sourceFn({ title: '自检片', keyword: '自检片', year: 2026, mediaType: 'movie' });
      assert.strictEqual(out.length, 2, '只收 115+磁力，迅雷/夸克忽略、旧年份条目不打开');
      assert.ok(out[0].url.includes('115.com/s/swabc123') && out[0].receiveCode === 'a1b2', '115 链接与提取码（不串迅雷提取码）');
      assert.ok(!out.some(x => /xunlei|quark/i.test(x.url)), '迅雷/夸克链接不返回');
      assert.ok(out[1].url.startsWith('magnet:?xt=urn:btih:'), '磁力');
      // 严格校验：冒充 115 的 host、其他平台分区里的链接一律拒
      assert.strictEqual(lj._test.parse115Share('https://pan.xunlei.com/s/VOabc?pwd=LGSB'), null, '迅雷链接不是 115');
      assert.strictEqual(lj._test.parse115Share('https://x115.com/s/abc123'), null);
      assert.strictEqual(lj._test.parse115Share('https://115.com.evil.com/s/abc123'), null);
      assert.ok(lj._test.parse115Share('https://115.com/s/swabc123'), '真 115 链接通过');
      const xunleiOnly = lj._test.parseDetailHtml(
        '<div>迅雷网盘 <a href="https://pan.xunlei.com/s/VOxyz?pwd=LGSB">迅雷下载</a> 提取码：LGSB</div>',
        '菜鸟老警 全7季 迅雷 英语中字 2018-2025 1080P', true);
      assert.strictEqual(xunleiOnly.length, 0, '只有迅雷分区的详情页返回 0 条');
      const stray = lj._test.parseDetailHtml(
        '<div>迅雷网盘资源 <a href="https://115.com/s/swstray1">下载</a> 提取码：LGSB</div>',
        '菜鸟老警 全7季 迅雷', true);
      assert.strictEqual(stray.length, 0, '迅雷分区里的链接不配标题返回');
    });
  } finally {
    for (const id of ['check-search', 'check-bad', 'check-evil', 'check-online', 'telegram', 'check-tool', 'check-tool2', 'check-schedule', 'check-schedule2']) {
      try { await plugins.uninstall(id); } catch { /* 已卸载 */ }
    }
  }

  ok('设置页各 Tab 面板齐全且绑定元素都存在（防 null addEventListener）', async () => {
    const fs = require('fs'); const path = require('path');
    const appSrc = fs.readFileSync(path.join(__dirname, 'public/app.js'), 'utf8');
    const htmlSrc = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
    const tabsM = appSrc.match(/const SETTING_TABS = \[([\s\S]*?)\];/);
    const tabs = [...tabsM[1].matchAll(/\['(\w+)',/g)].map(m => m[1]);
    const panels = [...appSrc.matchAll(/data-panel="(\w+)"/g)].map(m => m[1]);
    assert.deepStrictEqual(panels, tabs, '设置面板与 Tab 一一对应且顺序一致：' + panels.join(','));
    const setStart = appSrc.indexOf('async function renderSettings');
    const setSeg = appSrc.slice(setStart);
    assert.ok(!appSrc.slice(0, setStart).includes('data-panel='), '设置面板不得出现在 renderSettings 之外');
    const defined = new Set([...appSrc.matchAll(/id="([\w-]+)"/g)].map(m => m[1]));
    for (const m of appSrc.matchAll(/F\.(?:text|num|pass|check|select|area)\('([\w-]+)'/g)) defined.add(m[1]);
    for (const m of htmlSrc.matchAll(/id="([\w-]+)"/g)) defined.add(m[1]);
    const bound = [...setSeg.matchAll(/getElementById\('([\w-]+)'\)\??\.addEventListener/g)].map(m => m[1]);
    const missing = bound.filter(id => !defined.has(id));
    assert.deepStrictEqual(missing, [], '设置页绑定的元素必须都存在，缺失：' + missing.join(','));
    assert.ok(!/getElementById\('[\w-]+'\)\.addEventListener/.test(appSrc), '全站绑定须判空（?.），含设置/插件页');
    assert.ok(htmlSrc.includes('#/settings/update'), '侧边栏有更新入口兜底');
    const rc = fs.readFileSync(path.join(__dirname, 'release-check.js'), 'utf8');
    for (const h of ['#/find', '#/catalog', '#/subs', '#/organize', '#/plugins', '#/logs', '#/settings', '#/settings/update'])
      assert.ok(rc.includes(h), '发布前检查覆盖 ' + h);
    assert.ok(fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8').includes('release-check.js'), '发布流程写明发布前检查');
  });


  /* ---- 审计修复：字幕/STRM/前端关键项 ---- */
  ok('字幕：多集按内含文件逐集匹配，单文件不复制多集，季集冲突不接受', () => {
    const sb = { language: 'chs', format: 'any', strictness: 'normal' };
    const pack = [
      { name: '剧.S01E01.chs.srt', ext: 'srt', text: 'e1' },
      { name: '剧.S01E02.chs.srt', ext: 'srt', text: 'e2' }
    ];
    const t1 = { season: 1, episode: 1 }, t2 = { season: 1, episode: 2 };
    assert.strictEqual(subtitle.pickSubtitleFile(pack, t1, {}, sb, 2, new Set()).file.text, 'e1');
    assert.strictEqual(subtitle.pickSubtitleFile(pack, t2, {}, sb, 2, new Set()).file.text, 'e2');
    // 单个无季集文件不能复制到多集
    const single = [{ name: 'subtitle.srt', ext: 'srt', text: 'x' }];
    assert.strictEqual(subtitle.pickSubtitleFile(single, t1, {}, sb, 2, new Set()), null);
    // 单集组可用单文件
    assert.strictEqual(subtitle.pickSubtitleFile(single, t1, {}, sb, 1, new Set()).file.text, 'x');
    // 明确季冲突（S02E01 给 S01E01）不接受；集冲突不接受
    assert.strictEqual(subtitle.pickSubtitleFile(
      [{ name: '剧.S02E01.chs.srt', ext: 'srt', text: 'x' }], t1, {}, sb, 1, new Set()), null);
    assert.strictEqual(subtitle.pickSubtitleFile(
      [{ name: '剧.S01E05.chs.srt', ext: 'srt', text: 'x' }], t1, {}, sb, 1, new Set()), null);
    // 同一内含文件不分给两集
    const used = new Set([0]);
    assert.strictEqual(subtitle.pickSubtitleFile(pack, t1, {}, sb, 2, used), null);
    // 候选级冲突：宽松模式也不放行错季/错集
    assert.strictEqual(subtitle.candidateSeasonEpisodeConflict('剧.S02E01.简体.srt', t1), true);
    assert.strictEqual(subtitle.candidateSeasonEpisodeConflict('剧.S01E05.简体.srt', t1), true);
    assert.strictEqual(subtitle.candidateSeasonEpisodeConflict('剧.S01.全集.简体.zip', { season: 1, episode: null }), false);
    // 严格模式电影阈值可达：片名+年份+简体应通过
    const movieTarget = { title: '测试电影', year: 2024, season: null, episode: null };
    const score = subtitle.matchScore({ name: '测试电影.2024.简体.srt', lang: 'chs', ext: 'srt' },
      movieTarget, { language: 'chs', format: 'any', strictness: 'strict' });
    assert.ok(score >= subtitle.threshold({ strictness: 'strict' }, movieTarget),
      '严格电影分 ' + score + ' 应达阈值');
  });

  await okAsync('字幕：限速按源分链不互堵，缓存键含语言/年份/类型，搜索 in-flight 合并', async () => {
    let now = 1000000;
    const limiter = subtitle.createRateLimiter({
      windowMs: 60000, now: () => now,
      sleepFn: async ms => { await new Promise(r => setTimeout(r, 5)); now += ms; }
    });
    const order = [];
    const a1 = limiter.acquire('assrt', 1, 'A').then(() => order.push('a1'));
    const a2 = limiter.acquire('assrt', 1, 'A').then(() => order.push('a2'));
    const b1 = limiter.acquire('subhd', 1, 'B').then(() => order.push('b1'));
    await Promise.all([a1, a2, b1]);
    assert.ok(order.indexOf('b1') < order.indexOf('a2'), 'B 源不应被 A 源排队阻塞：' + order.join(','));
    const title = { mediaType: 'movie', tmdbId: 1, title: '片', originalTitle: '', year: 2024 };
    const k1 = subtitle.subtitleCacheKey('assrt', title, { season: null, episode: null }, { language: 'chs' });
    assert.notStrictEqual(k1, subtitle.subtitleCacheKey('assrt', { ...title, year: 2025 }, {}, { language: 'chs' }));
    assert.notStrictEqual(k1, subtitle.subtitleCacheKey('assrt', { ...title, mediaType: 'tv' }, {}, { language: 'chs' }));
    assert.notStrictEqual(k1, subtitle.subtitleCacheKey('assrt', title, {}, { language: 'cht' }));
    let calls = 0;
    const fn = async () => { calls++; await new Promise(r => setTimeout(r, 10)); return []; };
    const key = 'check-empty-' + Date.now();
    const [r1, r2] = await Promise.all([
      subtitle.cachedSearch(key, '自检', fn), subtitle.cachedSearch(key, '自检', fn)]);
    assert.deepStrictEqual(r1, []); assert.deepStrictEqual(r2, []);
    assert.strictEqual(calls, 1, '同键并发搜索只发一次');
    await subtitle.cachedSearch(key, '自检', fn);
    assert.strictEqual(calls, 1, '空结果短缓存内不重复搜索');
    // 同名字幕白名单与 .ssa 统一
    assert.strictEqual(subtitle.isSameNameSubtitle('片.chs.ssa', '片'), true);
    assert.strictEqual(subtitle.isSameNameSubtitle('片.zh-cn.srt', '片'), true);
    assert.strictEqual(subtitle.isSameNameSubtitle('片.backup.srt', '片'), false);
    assert.strictEqual(strm.isSameNameSubtitle('片.chs.ssa', '片'), true);
    assert.strictEqual(strm.isSameNameSubtitle('片.1080p.srt', '片'), false);
  });

  await okAsync('STRM：同路径 upsert 不重复行、他人路径不覆盖、写失败不留孤儿、穿越不删', async () => {
    const fs = require('fs'); const path = require('path');
    const root = strm.strmRoot();
    const mkTitle = (id, tmdbId) => {
      const t = { id, tmdbId, mediaType: 'movie', title: '冲突测试片', year: 2024, extra: {} };
      db.upsertTitle(t); return t;
    };
    const tA = mkTitle('movie:999801', 999801);
    const tB = mkTitle('movie:999802', 999802);
    const relDir = '电影/外语电影/冲突测试片-2024';
    const action = { fileId: 'f1', pickcode: 'pk1', toName: '冲突测试片.2024.1080p.mkv',
      fromName: '冲突测试片.2024.1080p.BluRay.H264.mkv', relDir, season: 0, episode: 0 };
    try {
      const made1 = strm.generateStrm(tA, null, [action], 'http://127.0.0.1:3200');
      const contentA = fs.readFileSync(path.join(root, made1[0].relPath), 'utf8');
      // 同片同路径再生成：upsert 同一行
      const made2 = strm.generateStrm(tA, null, [action], 'http://127.0.0.1:3200');
      assert.strictEqual(made2[0].id, made1[0].id);
      assert.strictEqual(db.listStrmFiles(tA.id).length, 1, '同路径不重复行');
      // 另一部片同名同目录：换名不覆盖
      const madeB = strm.generateStrm(tB, null, [{ ...action, fileId: 'f2' }], 'http://127.0.0.1:3200');
      assert.notStrictEqual(madeB[0].relPath, made1[0].relPath);
      assert.ok(madeB[0].relPath.includes('-2.strm'), '冲突换序号：' + madeB[0].relPath);
      assert.strictEqual(fs.readFileSync(path.join(root, made1[0].relPath), 'utf8'), contentA, '原文件未被覆盖');
      // 写失败（父路径被文件挡住）：预检抛错且不留 DB 孤儿行
      const blocker = path.join(root, '电影', 'blocker-file');
      fs.mkdirSync(path.dirname(blocker), { recursive: true });
      fs.writeFileSync(blocker, 'x');
      assert.throws(() => strm.generateStrm(tA, null,
        [{ ...action, relDir: '电影/blocker-file/sub' }], 'http://127.0.0.1:3200'));
      assert.strictEqual(db.listStrmFiles(tA.id).length, 1, '写失败不留孤儿行');
      fs.unlinkSync(blocker);
      // 路径穿越：safeAbs 拒绝，删除不碰根外文件
      const outside = path.join(path.dirname(root), 'pan115-outside-check.txt');
      fs.writeFileSync(outside, 'keep');
      assert.strictEqual(strm.safeAbs('../pan115-outside-check.txt'), null);
      strm.removeStrmRecords([{ id: 99999999, relPath: '../pan115-outside-check.txt' }]);
      assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'keep', '穿越路径文件未被删');
      fs.unlinkSync(outside);
      // 同名字幕查找含 .ssa 且白名单过滤
      const dirAbs = path.join(root, relDir);
      fs.writeFileSync(path.join(dirAbs, '同名测试.chs.ssa'), 'x');
      fs.writeFileSync(path.join(dirAbs, '同名测试.backup.srt'), 'x');
      const subs = strm.findSubtitleFiles(relDir + '/同名测试.strm');
      assert.deepStrictEqual(subs.map(s => s.name), ['同名测试.chs.ssa']);
      fs.unlinkSync(path.join(dirAbs, '同名测试.chs.ssa'));
      fs.unlinkSync(path.join(dirAbs, '同名测试.backup.srt'));
    } finally {
      strm.removeStrmFiles(tA.id); strm.removeStrmFiles(tB.id);
      db.db.prepare('DELETE FROM titles WHERE id IN (?,?)').run(tA.id, tB.id);
    }
  });

  ok('STRM：rewriteAll 目标冲突预检不覆盖已有文件', () => {
    const fs = require('fs'); const path = require('path');
    const root = strm.strmRoot();
    const t = { id: 'movie:999803', tmdbId: 999803, mediaType: 'movie', title: '重写冲突片', year: 2024, extra: {} };
    db.upsertTitle(t);
    const relDir = '电影/外语电影/重写冲突片-2024';
    const dirAbs = path.join(root, relDir);
    fs.mkdirSync(dirAbs, { recursive: true });
    const oldRel = relDir + '/旧名.strm';
    fs.writeFileSync(path.join(root, oldRel), 'old\n');
    const id = db.addStrmFile({ titleId: t.id, subscriptionId: null, fileId: 'fx', pickcode: 'pk',
      fileName: '重写冲突片.2024.1080p.BluRay.H264.mkv', relPath: oldRel, playKey: 'k', season: 0, episode: 0 });
    // 目标名被无主文件占用
    const wanted = strm.strmFileName(t, { fromName: '重写冲突片.2024.1080p.BluRay.H264.mkv',
      toName: '重写冲突片.2024.1080p.BluRay.H264.mkv', season: 0, episode: 0 });
    const orphanAbs = path.join(dirAbs, wanted);
    fs.writeFileSync(orphanAbs, 'orphan-keep');
    try {
      strm.rewriteAllStrm('http://127.0.0.1:3200');
      assert.strictEqual(fs.readFileSync(orphanAbs, 'utf8'), 'orphan-keep', '已有文件未被覆盖');
      const row = db.listStrmFiles(t.id).find(r => r.id === id);
      assert.ok(row.relPath.includes('-2.strm'), '冲突时换名：' + row.relPath);
      assert.ok(fs.existsSync(path.join(root, row.relPath)), '新 STRM 已落盘');
    } finally {
      strm.removeStrmFiles(t.id);
      try { fs.unlinkSync(orphanAbs); } catch { /* 已清理 */ }
      db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
    }
  });

  ok('前端：routeSeq/generation 竞态、轮询串行、按钮防重、copyText 唯一、api 超时覆盖正文', () => {
    const fs = require('fs'); const path = require('path');
    const app = fs.readFileSync(path.join(__dirname, 'public/app.js'), 'utf8');
    assert.strictEqual((app.match(/async function copyText/g) || []).length, 1, 'copyText 只定义一次');
    const apiSeg = app.slice(app.indexOf('async function api'), app.indexOf('async function copyText'));
    assert.ok(apiSeg.indexOf('await r.json()') < apiSeg.indexOf('clearTimeout(timer)'),
      'api 超时定时器在读完 json 正文后才清除');
    assert.ok(app.includes('let loadGen = 0') && app.includes('gen !== loadGen'), '资源页 generation 竞态');
    assert.ok(app.includes('logGen') && app.includes('scheduleLogAuto'), '日志 generation + 串行自动刷新');
    assert.ok(app.includes('无新条目不整表重渲染') || app.includes('if (changed) render()'), '日志无新条目不重渲染');
    assert.ok(app.includes('manualGen'), '手动整理 generation 竞态');
    assert.ok(!app.includes('qrPoll = setInterval'), '扫码轮询不再用 setInterval 并发');
    assert.ok(!app.includes('logTimer = setInterval'), '日志轮询不再用 setInterval 并发');
    assert.ok(app.includes('async function runBusy'), '执行类按钮统一 in-flight 禁用');
    assert.ok((app.match(/runBusy\(/g) || []).length >= 8, '执行类按钮普遍接入 runBusy');
    assert.ok(app.includes('seq === routeSeq && location.hash.startsWith'), '订阅跳转校验 routeSeq');
    const lrStart = app.indexOf('async function loadRecords');
    const orgSeg = app.slice(lrStart, app.indexOf('loadRecords();', lrStart));
    assert.ok(orgSeg.includes('if (!box) return'), 'loadRecords 空绑定防护');
  });

  await okAsync('播放/代理/115：已发头出错销毁连接、代理解析失败报错、body 类型校验、批量去重', async () => {
    const playProxy = require('./play-proxy');
    const { EventEmitter } = require('events');
    const { Writable, Readable } = require('stream');
    // 默认 UA
    let seenUa = '';
    await playProxy.fetchUpstream('https://cdn.example/x.mkv', {
      fetchImpl: async (url, opts) => { seenUa = opts.headers['User-Agent']; return new Response('x'); }
    });
    assert.ok(seenUa.includes('Mozilla'), 'fetchUpstream 有默认 UA');
    // 已发头后上游出错：res 被销毁而不是挂着
    const req = new EventEmitter(); req.method = 'GET';
    let destroyed = false;
    const res = new Writable({ write(c, e, cb) { cb(); } });
    res.writeHead = () => {};
    const origDestroy = res.destroy.bind(res);
    res.destroy = err => { destroyed = true; return origDestroy(err); };
    const badBody = Readable.toWeb(new Readable({
      read() { this.destroy(new Error('上游断流')); }
    }));
    const status = await playProxy.streamToClient(req, res,
      { status: 200, headers: new Headers(), body: badBody }, { fileName: '片.mkv' });
    assert.strictEqual(status, 200);
    assert.strictEqual(destroyed, true, '已发头后出错应销毁 res');
    const pf = require('./proxy-fetch');
    assert.throws(() => pf.resolveProxy('不是代理地址'), /代理地址格式不对/);
    assert.throws(() => pf.bodyToBuffer(new FormData()), /不支持的请求体类型/);
    assert.deepStrictEqual(pan.buildDeleteForm(['1', '1', '2']), { 'fid[0]': '1', 'fid[1]': '2' });
  });


  await okAsync('资源搜索缓存：落库/读取/渠道与磁力、前端上次搜索与重新搜索、设置项', async () => {
    const tid = 'movie:999001';
    db.setResourceSearchCache(tid, { '盘搜': 2, '磁力': 1 }, [{ hash: 'abc', magnet: 'magnet:?xt=urn:btih:abc', name: 'x' }]);
    const row = db.getResourceSearchCache(tid);
    assert.ok(row && row.searchedAt > 0, '缓存记录搜索时间');
    assert.strictEqual(row.channels['盘搜'], 2);
    assert.strictEqual(row.magnets.length, 1, '磁力随缓存保存');
    db.setResourceSearchCache(tid, { 'Gying 搜索': 3 }, []);
    assert.strictEqual(db.getResourceSearchCache(tid).channels['Gying 搜索'], 3, '重新搜索更新缓存');
    // 只缓存有资源：空结果不写缓存，并清掉已有记录
    assert.strictEqual(db.setResourceSearchCache(tid, {}, []), null, '空结果不缓存');
    assert.strictEqual(db.getResourceSearchCache(tid), null, '空结果后无缓存，下次重新搜索');
    assert.strictEqual(db.setResourceSearchCache(tid, { '盘搜': 0, '磁力': 0 }, []), null, '渠道全为 0 不缓存');
    // 存量空结果缓存：读取时清理并当作没搜过
    db.db.prepare('INSERT INTO resource_search_cache(title_id,searched_at,channels,magnets) VALUES(?,?,?,?)')
      .run(tid, Date.now(), '{}', '[]');
    assert.strictEqual(db.getResourceSearchCache(tid), null, '存量空缓存被忽略');
    assert.strictEqual(db.db.prepare('SELECT COUNT(*) AS n FROM resource_search_cache WHERE title_id=?').get(tid).n, 0, '存量空缓存已清理');
    // 只有磁力也算有资源，照常缓存
    db.setResourceSearchCache(tid, {}, [{ hash: 'def', magnet: 'magnet:?xt=urn:btih:def', name: 'y' }]);
    assert.strictEqual(db.getResourceSearchCache(tid).magnets.length, 1, '只有磁力也缓存');
    db.db.prepare('DELETE FROM resource_search_cache WHERE title_id=?').run(tid);
    assert.strictEqual(db.getResourceSearchCache(tid), null);
    const app = require('fs').readFileSync(require('path').join(__dirname, 'public/app.js'), 'utf8');
    assert.ok(app.includes('上次搜索：') && app.includes('重新搜索') && app.includes("refresh ? '?refresh=1'"), '详情页缓存条与重新搜索');
    assert.ok(app.includes('set-resource-cache-hours'), '设置页缓存有效期');
    const srv = require('fs').readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
    assert.ok(srv.includes('cacheRow && !refresh') && srv.includes('fromCache'), '接口有缓存不自动搜索');
    assert.ok(srv.includes('found115.length || magnets.length') && srv.includes('deleteResourceSearchCache'), '接口只缓存有资源、空结果清缓存');
    assert.ok(app.includes('未搜到资源，未缓存，下次打开会自动重新搜索'), '前端提示空结果未缓存');
    assert.strictEqual(config.get().resourceCacheHours >= 1, true, '默认缓存有效期');
  });


  console.log('剧集季覆盖 / 链接预检（多季包·单季包·失效屏蔽）');
  ok('季覆盖识别：多季包/单季包/单集/全集', () => {
    const cases = [
      ['剧 S01-S03 2160p WEB-DL', 'multi', [1, 2, 3]],
      ['剧 第1-3季 全集', 'multi', [1, 2, 3]],
      ['剧 全3季 1080p', 'multi', [1, 2, 3]],
      ['剧 三季全', 'multi', [1, 2, 3]],
      ['剧 Season 1-3', 'multi', [1, 2, 3]],
      ['剧 S02 全24集 1080p', 'season', [2]],
      ['剧 S02E01-E12 2160p', 'season', [2]],
      ['剧 第2季', 'season', [2]],
      ['剧 S02E05 2160p', 'episode', [2]],
      ['剧 全集 1080p', 'complete', []]
    ];
    for (const [name, kind, seasons] of cases) {
      const c = organize.parseCoverage(name);
      assert.strictEqual(c.kind, kind, name + ' kind=' + c.kind);
      assert.deepStrictEqual(c.seasons, seasons, name + ' seasons');
      assert.ok(c.label, name + ' 应有标注');
    }
    assert.strictEqual(organize.parseCoverage('剧 S01-S03').label, '多季包 · S01-S03');
    assert.strictEqual(organize.parseCoverage('剧 S02 全24集').label, '单季包 · S02 全24集');
  });
  ok('多季包拆季落位：靠季文件夹分季、同集保留最大', () => {
    const t = { mediaType: 'tv', title: '多季剧', year: 2024, tmdbId: 999060, genres: [], extra: {} };
    const plan = organize.planOrganize(t, [
      { id: 'a', name: 'E01.mkv', size: 100, relPath: 'Season 01' },
      { id: 'b', name: 'E01.mkv', size: 100, relPath: 'Season 02' },
      { id: 'c', name: '05.mkv', size: 100, relPath: '第3季' },
      { id: 'd', name: 'S02E01.mkv', size: 50, relPath: 'Season 02' }
    ]);
    const dirs = plan.actions.map(a => a.relDir.split('/').pop() + ':' + a.season + ':' + a.episode).sort();
    assert.deepStrictEqual(dirs, ['Season 01:1:1', 'Season 02:2:1', 'Season 03:3:5']);
    assert.ok(plan.skipped.some(x => x.fileId === 'd'), '同集小版本跳过');
  });
  ok('分组标注与自动选：缺季优先多季包、已有季全覆盖不重复选', () => {
    const title = { mediaType: 'tv', title: '剧', seasons: [{ season: 1 }, { season: 2 }, { season: 3 }] };
    const list = [
      { id: 1, name: '剧 S01 全10集 2160p WEB-DL', source: 'a', shareCode: 'lc1' },
      { id: 2, name: '剧 S01-S03 1080p WEB-DL', source: 'b', shareCode: 'lc2' },
      { id: 3, name: '剧 S02 全10集 2160p WEB-DL', source: 'c', shareCode: 'lc3' }
    ];
    const groups = resourceGroup.groupResources(list, title);
    assert.strictEqual(groups[0].kindLabel, '多季包');
    assert.ok(groups.some(g => g.kindLabel === '单季包' && g.label.includes('S02')));
    assert.deepStrictEqual(resourceGroup.pickBestGroup(list, title).resourceIds, [2], '无已入库选多季包');
    assert.deepStrictEqual(resourceGroup.pickBestGroup(list, title, null,
      { seasons: new Set([1]), episodes: new Set(['1:1']), usedScore: 999999999 }).resourceIds, [2], '已有 S1 仍选覆盖缺季的多季包');
    assert.strictEqual(resourceGroup.pickBestGroup(list, title, null,
      { seasons: new Set([1, 2, 3]), episodes: new Set(['1:1']), usedScore: 999999999 }), null, '全季已有且不更优不重复选');
  });
  await okAsync('链接预检：失效屏蔽标坏链、临时错误未确认、缓存不重复请求', async () => {
    const linkCheck = require('./link-check');
    const t = { id: 'tv:999061', tmdbId: 999061, mediaType: 'tv', title: '预检剧', year: 2026, genres: [], extra: {} };
    db.upsertTitle(t);
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
    db.upsertResources(t.id, [
      { panType: '115', url: 'https://115.com/s/lcOk', shareCode: 'lcOk', receiveCode: 'aaaa', name: '预检剧 S01 全2集', source: 'TG·x' },
      { panType: '115', url: 'https://115.com/s/lcDead', shareCode: 'lcDead', receiveCode: 'bbbb', name: '预检剧 S01-S02', source: 'TG·x' },
      { panType: '115', url: 'https://115.com/s/lcTemp', shareCode: 'lcTemp', receiveCode: 'cccc', name: '预检剧 S02 全2集', source: 'TG·x' },
      { panType: '115', url: 'https://115.com/s/lcNoVideo', shareCode: 'lcNoVideo', receiveCode: 'dddd', name: '预检剧 S03 全2集', source: 'TG·x' }
    ]);
    const keep = pan.shareList;
    let calls = 0;
    pan.shareList = async code => {
      calls++;
      if (code === 'lcDead') throw Object.assign(new Error('分享提取码错误'), { errno: 4100008, dead: true });
      if (code === 'lcTemp') throw Object.assign(new Error('115 请求超时'), { code: 'NETWORK' });
      if (code === 'lcNoVideo') return { count: 1, list: [{ id: 'f1', name: '说明.txt', isDir: false }] };
      return { count: 1, list: [{ id: 'd1', name: 'Season 01', isDir: true }] };
    };
    // lcOk 顶层是文件夹：展开后给视频（第二次调用 cid=d1）
    const origMock = pan.shareList;
    pan.shareList = async (code, rc, cid) => {
      if (code === 'lcOk' && String(cid) === 'd1') { calls++; return { count: 1, list: [{ id: 'v1', name: 'E01.mkv', isDir: false }] }; }
      return origMock(code, rc, cid);
    };
    try {
      const list = db.listResources(t.id);
      const r = await linkCheck.checkResources(list, { title: t.title });
      assert.strictEqual(r.dead, 2, '提取码错误+无视频应屏蔽');
      assert.strictEqual(r.unknown, 1, '网络超时未确认不屏蔽');
      const after = db.listResources(t.id);
      assert.ok(after.find(x => x.shareCode === 'lcDead').dead, '失效标坏链入库');
      assert.ok(after.find(x => x.shareCode === 'lcNoVideo').dead, '无视频标坏链');
      assert.ok(!after.find(x => x.shareCode === 'lcTemp').dead, '临时错误不标坏链');
      assert.strictEqual(after.find(x => x.shareCode === 'lcOk').checkState, 'ok');
      const callsAfterFirst = calls;
      await linkCheck.checkResources(db.listResources(t.id), { title: t.title });
      assert.strictEqual(calls, callsAfterFirst, '检测结果缓存期内不重复请求');
      const srv = require('fs').readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
      assert.ok(srv.includes('hiddenDead') && srv.includes('linkCheck.checkResources'), '展示前检测且失效屏蔽');
      const app = require('fs').readFileSync(require('path').join(__dirname, 'public/app.js'), 'utf8');
      assert.ok(app.includes('已屏蔽') && app.includes('coverageLabel') && app.includes('链接未确认'), '前端标注覆盖季与检测状态');
    } finally { pan.shareList = keep; }
    db.db.prepare('DELETE FROM resources WHERE title_id=?').run(t.id);
    db.db.prepare('DELETE FROM titles WHERE id=?').run(t.id);
  });

  // 清理自检数据，恢复配置
  db.db.prepare("DELETE FROM organize_records WHERE title_id LIKE '%:99900%'").run();
  strm.removeStrmFiles(testTitle.id);
  db.db.prepare('DELETE FROM resources WHERE title_id=?').run(testTitle.id);
  db.db.prepare('DELETE FROM titles WHERE id=?').run(testTitle.id);
  Object.assign(pan, orig);
  config.save({ dirCids: savedCids, categoryCids: savedCategoryCids, subtitle: savedSubtitleForPipeline });

  console.log('\n全部通过：' + passed + ' 项');
  process.exit(0); // 残留定时器/连接句柄不阻止自检退出
})().catch(e => { console.error('自检失败：', e); process.exit(1); });
