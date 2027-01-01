# 115影库插件开发说明

插件分两类：**资源搜索插件**给本站补充资源搜索来源；**工具插件**在设置弹窗里提供动作按钮（如「115 回收站清空」），也可注册每天定时任务由主程序统一调度。用户在详情页搜资源、或订阅自动
查找资源时，系统并发调用全部已启用插件的搜索源（与盘搜同时跑；TG 频道搜索本身就是官方插件），
返回的 115 分享链接与磁力会合并去重、按画质打分、剧集单集合并分组；
115 资源入库参与订阅自动转存，磁力单独展示可推送 115 离线下载。
某个插件搜索失败或超时（30 秒）不影响其他来源，日志页会记录每个插件的结果数。

插件中心在后台「插件」菜单：列表、启用/禁用、配置、上传 zip 安装、
从 https URL 安装、卸载。请只安装可信来源的插件（插件与主程序同进程运行）。

## 插件结构

每个插件一个文件夹，放在数据目录 `plugins/` 下（飞牛版在应用数据目录里，
一键更新和升级都不会覆盖已安装插件与插件状态）：

```
plugins/
  my-search/
    plugin.json   # 插件声明（必填）
    index.js      # 入口（plugin.json 的 entry 指定）
```

打成 zip 即可在插件中心上传安装：zip 根目录直接放 `plugin.json`，
或单层文件夹里放 `plugin.json`。安装包上限 10MB，解压后上限 32MB / 500 个文件，
含 `../` 等不安全路径整包拒绝。同 id 再次安装 = 升级，保留启用状态与配置。

## plugin.json

```json
{
  "id": "my-search",
  "name": "我的资源站",
  "version": "1.0.0",
  "author": "作者名",
  "description": "搜索 xxx 站的 115 资源",
  "homepage": "https://example.com/my-search",
  "entry": "index.js",
  "apiVersion": 1,
  "minAppVersion": "1.0.0",
  "permissions": ["resource", "network", "config"],
  "config": [
    { "key": "siteUrl", "label": "站点地址", "type": "text", "default": "https://example.com" },
    { "key": "apiKey", "label": "API Key", "type": "password", "default": "", "help": "在站点后台申请" },
    { "key": "limit", "label": "最多返回条数", "type": "number", "default": 30 }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `id` | 必填，小写字母/数字/`-`/`_`，2–64 位，必须与文件夹名一致 |
| `name` / `version` / `author` / `description` | 插件中心展示用 |
| `entry` | 入口 JS，默认 `index.js`，不能跳出插件目录 |
| `apiVersion` | 接口版本，当前为 `1`，不匹配拒绝加载 |
| `minAppVersion` | 要求的最低主程序版本（如工具插件 `action`/`pan115` 权限需 `1.1.0`，定时任务 `schedule` 权限需 `1.2.0`）。主程序版本不足时，安装/启用会被拦截并提示先一键更新主程序（日志页同步记录）；在线插件索引条目也可声明同名字段，下载前先检查。当前主程序版本见设置 → 基本 |
| `permissions` | 权限声明：`resource` 注册搜索源、`action` 注册工具动作、`pan115` 访问本站已登录的 115 网盘账号、`schedule` 注册每天定时任务、`network` 用 `ctx.fetch` 请求外部站点、`config` 读写插件配置。未声明的能力调用时会抛错，插件中心卡片会展示权限标签 |
| `config` | 配置 schema，插件中心按它生成配置表单；`type` 可为 `text`/`textarea`（多行文本）/`password`/`number`/`boolean`/`select`（select 需带 `options` 数组），`password` 回显脱敏、留空不修改 |

## 搜索接口

入口导出 `activate(ctx)`（可以是 async），可选导出 `deactivate()`。
在 `activate` 里用 `ctx.registerResourceSource(源名, 搜索函数)` 注册搜索源，
一个插件可以注册多个源。

### 入参

```js
{
  title: '雪中悍刀行',      // 片名（TMDB 中文名）
  keyword: '雪中悍刀行',    // 搜索关键词（目前与 title 相同）
  year: 2026,              // 年份，可能为 null
  mediaType: 'tv',         // 'movie' 电影 / 'tv' 剧集
  tmdbId: 297921,          // TMDB 编号
  titleId: 'tv:297921',    // 本站复合身份
  season: null,            // 季（整片搜索时为 null，插件可自行按季搜索）
  episode: null            // 集（同上）
}
```

### 返回

返回数组，每条一个资源；没有结果返回 `[]`。只收 115 分享链接与磁力，
其他网盘链接会被忽略。单次最多取前 100 条，超时 30 秒按失败处理（不影响其他来源）。

```js
[
  {
    url: 'https://115.com/s/swabc123',   // 115 分享链接
    name: '雪中悍刀行 (2026) S01E01-E06 2160p WEB-DL H.265 DDP', // 资源名，带画质/季集信息更好
    sizeText: '27.7GB',                  // 可选，体积文本
    receiveCode: 'a1b2'                  // 可选，提取码（链接里带 ?password= 也能自动识别）
  },
  {
    url: 'magnet:?xt=urn:btih:0123456789abcdef...&dn=...',  // 磁力
    name: '雪中悍刀行 2026 2160p WEB-DL',
    sizeText: '18.5GB'
  }
]
```

资源名建议带齐画质信息（分辨率/HDR/片源/编码/音频）与季集（`S01E02`、整包写
`全38集` 或 `E01-E38`），本站的画质打分、洗版判定、剧集合并分组都靠它。

### ctx 工具

| 方法 | 说明 |
|---|---|
| `ctx.fetch(url, opts)` | 网络请求（权限 `network`），与全局 fetch 同签名，走后台「设置 → 网络通知」统一代理，局域网地址自动直连；只允许 http/https |
| `ctx.config.get(key)` / `get()` | 读插件配置（权限 `config`），未保存时返回 schema 的 `default` |
| `ctx.config.set(key, value)` | 写插件配置，存数据库，重启保留 |
| `ctx.log.info/warn/error(msg)` | 写后台日志（模块「插件」），凭据自动打码 |
| `ctx.registerAction(nameOrOpts, fn)` | 注册工具动作（权限 `action`），见下 |
| `ctx.scheduleDaily(opts, fn)` | 注册每天定时任务（权限 `schedule`，需主程序 `1.2.0`），见下 |
| `ctx.pan115` | 访问本站已登录的 115 账号（权限 `pan115`），见下 |
| `ctx.plugin` | `{ id, name, version, dir }` |
| `ctx.apiVersion` | 当前接口版本 `1` |

## 工具插件（动作按钮）

工具插件在 `activate` 里用 `ctx.registerAction` 注册动作，插件设置弹窗会显示按钮，
点击执行并回显结果。适合回收站清理这类手动触发的操作。

```js
ctx.registerAction({
  id: 'clear',                 // 动作 id（不含空格/斜杠）
  label: '清空回收站',          // 按钮文字
  description: '彻底删除，不可恢复',
  confirm: '确定要清空吗？',    // 可选：true 或确认文案，前端二次确认
  danger: true                 // 可选：红色按钮
}, async (params) => {
  // 返回字符串或 { message }，前端回显；抛错显示错误信息
  return { message: '执行完成' };
});
// 也可以简写：ctx.registerAction('查看回收站', async () => '共 12 条');
```

### 定时任务 ctx.scheduleDaily（权限 `schedule`，需主程序 1.2.0）

主程序统一调度，插件不用自己起定时器。每天到设定时间执行一次，结果写日志页（模块「插件」）；
插件禁用/卸载自动取消，重启后插件加载时重新注册恢复。

```js
ctx.scheduleDaily({
  id: 'daily-clear',        // 任务 id（不含空格/斜杠，插件内唯一）
  label: '定时清空回收站',   // 日志与插件信息里展示
  // enabled/time 可为值或函数；函数每次检查时调用，读最新配置，改配置不用重启
  enabled: () => ctx.config.get('scheduleEnabled') === true,
  time: () => ctx.config.get('scheduleTime') || '04:30'   // "HH:MM" 24 小时制，本地时间
}, async () => {
  // 返回字符串或 { message }，写日志；抛错记失败
  return { message: '已删除 12 条' };
});
```

调度规则：

- 每 30 秒检查一次，到点后 10 分钟窗口内触发；服务在该时间未运行、错过窗口则当天跳过、不补跑。
- 每天最多尝试一次：执行前先把尝试日期落盘，失败（含密码错误）当天不再重试，重启也不会重复跑。
- 配置里建议提供开关（`boolean`）与时间（`text`，默认如 `04:30`）两个字段；时间不合法时日志页警告且不执行。
- 定时任务是自动写操作，务必靠配置开关默认关闭、由用户主动开启，并把结果与失败原因写日志。

### ctx.pan115（权限 `pan115`）

复用本站已登录的 115 账号（多端任意在线端，失效自动换端），插件不用再填 Cookie。
只暴露受限方法：

| 方法 | 说明 |
|---|---|
| `ctx.pan115.listDir(cid)` | 列目录，返回 `{ count, list: [{ id, name, isDir, size }] }` |
| `ctx.pan115.recycleList({ offset, limit })` | 回收站列表一页，返回 `{ count, list: [{ id, name, size, isDir, parentId, parentName, deletedAt }] }` |
| `ctx.pan115.recycleListAll(maxItems)` | 拉全部回收站条目（分页，有界） |
| `ctx.pan115.recycleClean(ids, password)` | 彻底删除回收站条目：`ids` 为回收站条目 id 数组，只删这些；传空数组 = 清空全部。`password` 是 115 安全密钥（6 位数字，已关闭安全密钥校验的账号可留空）。**不可恢复**，动作务必带 `confirm` 二次确认 |

## 完整示例（资源搜索插件）

```js
'use strict';
function activate(ctx) {
  ctx.registerResourceSource('我的资源站', async ({ title, year, mediaType, season }) => {
    const site = String(ctx.config.get('siteUrl') || '').replace(/\/+$/, '');
    const keyword = title + (mediaType === 'tv' && season ? ' S' + String(season).padStart(2, '0') : '');
    const resp = await ctx.fetch(site + '/api/search?q=' + encodeURIComponent(keyword), {
      headers: { Authorization: 'Bearer ' + ctx.config.get('apiKey') }
    });
    if (!resp.ok) throw new Error('站点请求失败 HTTP ' + resp.status);
    const data = await resp.json();
    return (data.items || []).slice(0, ctx.config.get('limit') || 30).map(x => ({
      url: x.link,
      name: x.name,
      sizeText: x.size || '',
      receiveCode: x.code || ''
    }));
  });
}
module.exports = { activate };
```

照着上面的示例改 id 与站点逻辑，打包成 zip 后在插件中心上传安装；也可以发布到在线插件索引（仓库 `plugins-index.json` + `plugins-dist/<id>.zip`），用户在插件中心「在线插件」里一键安装。

## 注意

- 搜索函数抛错或超时只记日志，不影响盘搜/其他插件的结果。
- 不要在搜索函数里做转存、整理等写操作，搜索插件只负责找资源，
  转存与订阅流程由本站统一处理；写操作放工具动作里，并带二次确认。
- 启用/禁用/升级插件不需要重启服务；卸载会删除插件文件夹与它的配置。
