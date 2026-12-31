'use strict';
/** TG 通知（可选）：转存/整理完成、失败时推送。未开启或未配置时静默跳过。 */
const config = require('./config');
const { proxyFetch } = require('./proxy-fetch');

async function notify(event, text) {
  try {
    const n = config.get().network || {};
    if (!n.tgNotifyEnabled || !n.tgBotToken || !n.tgChatId) return false;
    if (n.notifyEvents && n.notifyEvents[event] === false) return false;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10000);
    try {
      const r = await proxyFetch('https://api.telegram.org/bot' + n.tgBotToken + '/sendMessage', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: n.tgChatId, text: '【' + (config.get().siteName || '115影库') + '】' + text }),
        signal: ctl.signal
      });
      return r.ok;
    } finally { clearTimeout(timer); }
  } catch { return false; }
}

module.exports = { notify };
