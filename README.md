# 115影库

精简的 115 网盘影视应用：一个大搜索框，TMDB 找片 → 插件（TG 频道/Gying 等）+ 盘搜只找 115 资源 →
订阅/点链接转存（同一流水线）→ 整理分类 → 生成 STRM（302 反代播放）。
首页为 Netflix 式 Hero 轮播 + 横向海报行（布局思路借鉴 MIT 项目 Minerchu/dongguaTV，原生实现）。

零依赖 Node.js（内置 http/fetch + node:sqlite），无构建步骤。

## 启动

```bash
cp config.example.json config.json   # 填好下面的配置
node server.js                       # 默认 http://127.0.0.1:3200
node check.js                        # 自检（mock，不碰真实网盘）
```

## 配置（config.json，不入库、不外发）

| 字段 | 说明 |
|---|---|
| `adminPassword` | 管理员密码，订阅/转存/设置需登录 |
| `tmdbApiKey` / `tmdbAuthMode` | TMDB Key，`v3` 用 api_key 参数，`v4` 用 Bearer |
| `pan115Cookie` | 旧版手动 115 Cookie（兼容保留）；推荐在设置页扫码多端登录 |
| `pan115Accounts` | 扫码登录的 115 多端账号（多端同时在线、互不踢下线，自动使用在线端） |
| `wash` | 洗版策略：多维画质判定（分辨率/HDR/片源/编码/音频/帧率/字幕，`dimensions` 顺序即优先级）、`excludeCam` 排除枪版、体积策略 |
| TG 频道 | 已改为插件：插件中心在线安装「TG 频道搜索」，旧 `tgChannels`/`pansouChannels` 配置首次安装自动迁移 |
| `pansouApiUrl` | 可选 PanSou API 地址，留空关闭，接口不可用自动降级 |
| `rootDirName` | 115 网盘根目录名，默认「115影库」，首次订阅自动创建 |
| `publicBaseUrl` | STRM 播放地址前缀，留空用订阅时的访问地址 |
| `strm.syncPoster/syncNfo/syncSubtitles` | 生成 STRM 后自动补海报/NFO/字幕（默认开） |
| `subtitle` | 字幕源：ASSRT Token、OpenSubtitles API Key（+账号可选）、语言/格式/严格度 |
| `log` | 日志级别与保留天数（后台「日志」页查看，落盘 `logs/`） |

## 网盘目录结构（首次订阅自动创建）

```
115影库/
├── 待整理/        转存先落这里（sub-<订阅id> 子目录）
├── 媒体库/
│   ├── 电影/华语电影|外语电影（下分动作/喜剧/…）|动画电影|纪录片/片名-年份-[tmdb=编号]/
│   └── 电视剧/国产剧（下分类型）|欧美剧|日韩剧（日剧/韩剧）|国漫|日番|综艺|纪录片/剧名-年份-[tmdb=编号]/Season 01/
└── 冗余数据/      洗版时旧版移这里（只移动，不删除）
```

本地 `strm/` 目录镜像媒体库结构生成 `.strm` 文件，内容为本站 `/play/:id?k=密钥`，
播放时 302 到 115 直链（直链与播放器 UA 绑定，Range 可用）。

## 流水线

订阅（自动选最佳）或在某条 115 链接后点「转存」（指定该条优先）走同一流水线 →
坏链（提取码错误/分享失效）自动标记并换下一条 → 转存待整理 → 整理分类落位
（低置信进待确认，可人工确认/跳过）→ 生成 STRM。已入库时自动洗版只认严格更优
（策略可在设置调整），手动指定转存视为人工洗版；旧版移入冗余数据，只移动不删除。
等待资源的订阅在新资源补充进来后自动重试；「整理」页可预览/手动整理待整理目录并查看记录。
生成 STRM 后自动在 STRM 同目录补齐 `poster.jpg`/`fanart.jpg`/season 海报、
`movie.nfo`/`tvshow.nfo`/每集 `.nfo`，并按片名/季集去 ASSRT、OpenSubtitles
搜索中文字幕下载为同名 `.chs.srt` 等（无凭据时明确提示缺什么）；补齐失败不回滚，
订阅页可看状态并重试。后台「日志」页可按级别/模块/关键词查全链路运行日志。

## 安全

- 未登录：只能浏览首页、搜索 TMDB 海报详情；顶栏不显示后台入口。
- 登录后：资源列表（只展示 115）、订阅、转存、整理、洗版、设置、115 多端扫码登录，
  相关接口未登录一律 401。登录有频率限制，会话 Cookie 为 HMAC 签名。
- `/play/:id` 需带 STRM 内的随机密钥；海报代理只允许 image.tmdb.org。

## 模块

`server.js` 路由与登录 · `tmdb.js` TMDB · `search.js` 盘搜+插件搜索聚合 ·
`pan115.js` 115 接口 · `pipeline.js` 订阅流水线 · `organize.js` 分类命名 · `category.js` 二级分类规则（YAML 顺序匹配） ·
`strm.js` STRM 生成 · `metadata.js` 海报/NFO 补齐 · `subtitle.js` 字幕下载 ·
`logger.js` 结构化日志 · `db.js` 本地库（复合身份 movie:/tv:） · `public/` 前端

## 发布流程（每次推送 GitHub / 下发一键更新前必做）

检查清楚再下发更新，顺序不可跳过：

1. `node --check public/app.js`（改前端必查语法）。
2. `node check.js` 自检全过。
3. `node release-check.js` 发布前检查：本地起临时服务逐页渲染（找片子/资源/我的订阅/整理/插件/设置各 Tab/更新/日志共 17 页），任一页 JS 报错或空白即禁止推送，先修复再重跑。
4. 递增 `version.js`、在 `CHANGELOG.md` 顶部写清本次更新内容、更新静态资源版本号。
5. 重新生成 `update-manifest.json` 后推送 GitHub，核对 raw 清单版本与本地一致。
