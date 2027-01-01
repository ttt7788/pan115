'use strict';
/**
 * 示例资源搜索插件：演示 115影库资源搜索插件接口（完整说明见项目根目录 PLUGIN.md）。
 * 启用后，详情页搜资源与订阅自动查找资源时，会并发调用这里注册的搜索源，
 * 返回的 115 链接/磁力与 TG、盘搜结果合并去重、画质打分、剧集分组。
 */
function activate(ctx) {
  ctx.log.info('示例资源搜索插件已启用');

  ctx.registerResourceSource('示例源', async ({ title, year, mediaType, season, episode }) => {
    const siteUrl = String(ctx.config.get('siteUrl') || '').trim().replace(/\/+$/, '');
    if (!siteUrl) {
      // 没填站点地址时不返回结果，只演示接口形状
      ctx.log.info('示例源被调用：《' + title + '》' + (year || '') + '（未填站点地址，返回空）');
      return [];
    }
    // 真实插件：请求自己的站点（ctx.fetch 走后台统一代理设置）
    const keyword = title + (mediaType === 'tv' && season ? ' S' + String(season).padStart(2, '0') : '');
    const resp = await ctx.fetch(siteUrl + '/search?q=' + encodeURIComponent(keyword), {
      headers: ctx.config.get('apiKey') ? { Authorization: 'Bearer ' + ctx.config.get('apiKey') } : {}
    });
    if (!resp.ok) throw new Error('示例站点请求失败 HTTP ' + resp.status);
    const data = await resp.json();
    // 把站点返回映射成统一格式：115 分享链接（带提取码）或磁力
    return (data.items || []).map(x => ({
      url: x.link,                    // https://115.com/s/xxxx 或 magnet:?xt=urn:btih:...
      name: x.name,                   // 资源名，带画质更好：2160p WEB-DL H.265 DV
      sizeText: x.size || '',         // 可选，如 '18.5GB'
      receiveCode: x.code || ''       // 可选，115 提取码
    }));
    void episode;
  });
}

function deactivate() {
  // 停用时清理自己占用的资源（注册项由系统自动回收）
}

module.exports = { activate, deactivate };
