'use strict';
/**
 * 发布前检查（每次推送 GitHub / 下发一键更新前必须执行，见 README「发布流程」）：
 * 本地起临时服务（隔离数据目录）+ 无头 Chromium 逐页渲染：
 * 找片子 / 资源 / 我的订阅 / 整理 / 插件 / 设置各 Tab / 更新 / 日志，
 * 任一页出现 JS 异常、控制台错误或空白即失败退出，禁止推送。
 * 用法：node release-check.js   （CHROME_BIN 可指定浏览器路径）
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3298;
const BASE = 'http://127.0.0.1:' + PORT;
const PAGES = [
  ['找片子', '#/find'], ['资源', '#/catalog'], ['我的订阅', '#/subs'],
  ['整理', '#/organize'], ['插件', '#/plugins'], ['日志', '#/logs'],
  ['设置-基本', '#/settings'], ['设置-TMDB', '#/settings/tmdb'],
  ['设置-资源搜索', '#/settings/search'], ['设置-115网盘', '#/settings/pan115'],
  ['设置-网盘目录', '#/settings/dirs'], ['设置-整理分类', '#/settings/organize'],
  ['设置-洗版', '#/settings/wash'], ['设置-STRM', '#/settings/strm'],
  ['设置-字幕', '#/settings/subtitle'], ['设置-网络通知', '#/settings/network'],
  ['更新', '#/settings/update']
];

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const cache = path.join(os.homedir(), '.cache/ms-playwright');
  try {
    for (const d of fs.readdirSync(cache).sort().reverse()) {
      for (const rel of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux64/chrome']) {
        const p = path.join(cache, d, rel);
        if (fs.existsSync(p)) return p;
      }
    }
  } catch { /* 无缓存 */ }
  return 'chromium';
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan115-release-'));
  const server = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PAN115_DATA_DIR: dataDir, PORT: String(PORT), HOST: '127.0.0.1' },
    stdio: 'ignore'
  });
  const chrome = spawn(findChrome(), [
    '--headless', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=0',
    '--user-data-dir=' + fs.mkdtempSync(path.join(os.tmpdir(), 'pan115-chrome-')), 'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    // 等服务与浏览器就绪
    let pw = '';
    for (let i = 0; i < 50 && !pw; i++) {
      await sleep(200);
      try { pw = fs.readFileSync(path.join(dataDir, 'initial-password.txt'), 'utf8').split('：')[1].split('\n')[0].trim(); } catch { /* 未生成 */ }
    }
    if (!pw) throw new Error('临时服务未生成初始密码');
    const login = await fetch(BASE + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw })
    });
    if (!login.ok) throw new Error('临时服务登录失败 ' + login.status);
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];

    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const to = setTimeout(() => reject(new Error('浏览器启动超时')), 15000);
      chrome.stderr.on('data', d => {
        buf += d;
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) { clearTimeout(to); resolve(m[1]); }
      });
    });
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 0; const pending = new Map(); const errors = [];
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        errors.push((d.exception && d.exception.description) || d.text || '未知异常');
      }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        errors.push(m.params.args.map(a => a.value || a.description || '').join(' '));
      }
    };
    const send = (method, params, sessionId) => new Promise(res => {
      const i = ++id; pending.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params: params || {}, sessionId }));
    });
    const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
    const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Network.enable', {}, sessionId);
    const [cName, cVal] = cookie.split('=');
    await send('Network.setCookie', { name: cName, value: cVal, url: BASE }, sessionId);

    let failed = 0;
    for (const [name, hash] of PAGES) {
      errors.length = 0;
      await send('Page.navigate', { url: BASE + '/' + hash }, sessionId);
      await sleep(1800);
      const r = await send('Runtime.evaluate', {
        expression: `(() => { const app = document.getElementById('app');
          return { text: app ? app.innerText.trim().slice(0, 200) : '',
                   len: app ? app.innerText.trim().length : 0 }; })()`,
        returnByValue: true
      }, sessionId);
      const v = r.result && r.result.result && r.result.result.value;
      const bad = errors.filter(e => !/favicon/.test(e));
      const blank = !v || v.len < 10 || /Cannot read properties|is not defined|is not a function/.test(v.text);
      if (bad.length || blank) {
        failed++;
        console.log('  ✗ ' + name + ' ' + hash + '：' + (bad.join('；') || ('页面空白/报错：' + (v && v.text))));
      } else {
        console.log('  ✓ ' + name + ' ' + hash);
      }
    }
    ws.close();
    if (failed) { console.error('发布前检查失败：' + failed + ' 页异常，禁止推送'); process.exitCode = 1; }
    else console.log('发布前检查通过：' + PAGES.length + ' 页逐页渲染无报错');
  } finally {
    server.kill(); chrome.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}
main().catch(e => { console.error('发布前检查失败：' + e.message); process.exit(1); });
