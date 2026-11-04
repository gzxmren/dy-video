# 视频提取器 — 抖音/公众号视频下载站

粘贴分享链接，解析抖音无水印原片（视频/图集）和公众号文章内嵌视频。架构与 x-video（X/Twitter 版）一致：本地零依赖 Node 服务器 + Cloudflare Pages 部署。

## 架构

```
public/index.html          前端单页（自包含，内联 CSS/JS，零框架）
parse-core.mjs             核心解析逻辑（Node 与 Workers 通用）
server.mjs                 本地开发服务器（零依赖，Node 18+）
functions/api/parse.js     Cloudflare Pages Functions：/api/parse（含限流）
functions/api/download.js  Cloudflare Pages Functions：/api/download（流式代理下载）
```

## 解析原理（实测 2026-11）

**抖音**（已全链路实测通过）：
1. 从分享文本提取链接，v.douyin.com 短链跟随重定向拿作品 ID
2. 请求 `iesdouyin.com/share/video/{id}` 分享页——**关键：必须先注册 ttwid cookie**
   （POST `ttwid.bytedance.com/ttwid/union/register/`，结果内存缓存）。
   不带 ttwid 时页面 SSR 只返回元数据，`_ROUTER_DATA` 里没有 `videoInfoRes/item_list`
3. 从 `_ROUTER_DATA` 取 play_addr，路径 `playwm`→`play` 即无水印地址
4. `/api/download` 白名单代理流式下载（抖音 CDN 对无 Referer/移动 UA 的直链不可靠，必须代理）

**微信视频号**（2026-11-03 用户定调：**放弃解析**）：
- 纯网页 + 零安装前提下无解，是平台设计而非技术限制：下载地址只在微信客户端播放时
  临时生成（带时效签名）；实测确认分享短链重定向到 `finder-preview/pages/sph?id=xxx`，
  但该预览页只是「扫码去微信打开」的中转页，浏览器拿不到媒体数据
- 站内处理：粘贴 sph 分享链接 → 显示说明卡片；粘贴第三方工具抓到的
  `finder.video.qq.com` 直链 → 直接代理下载（qq.com 系 Referer 已适配）
- 已调研并验证过契约、但按用户要求未启用的路径：元宝 Cookie 流程
  （`yuanbao.tencent.com/api/weixin/get_parse_result` → `finder-preview/api/feed/get_feed_info`，
  契约经 ltaoo/wx_channels_download、gkgy/wechat-video-transcribe、
  MuZiJin701/wx-video-account-notes 三方交叉验证）。以后若要启用，git 历史里有完整实现
- 替代方案：设备自带录屏（零安装）；res-downloader / wx_channels_download 等本地抓包工具

**微信公众号**：
- 文章里**本地上传**的视频（`wxv_` id）→ 请求 `video_player_tmpl` 模板页 → 换 `mpvideo.qpic.cn` 真实地址
- 文章里内嵌的**视频号卡片**（`mp-common-videosnap`，`@finder`）实测确认无法解析：
  视频流需要微信登录态，纯网页端无解（微信内的小程序能做到是因为跑在微信里）

## 本地运行

```bash
node server.mjs
# 打开 http://localhost:8787
```

## 部署到 Cloudflare Pages（免费额度即可）

1. 把本目录推到 GitHub 仓库
2. Cloudflare 控制台 → Workers & Pages → Create → Pages → 连接该仓库
3. 构建设置：框架预设 None，**构建输出目录填 `public`**（functions/ 目录会被自动识别）
4. 部署完成后 `/api/parse`、`/api/download` 即由 functions 处理

本地用 wrangler 验证：`npx wrangler pages dev public`

## 健康检查与监控

```
GET /api/health
```

并行探测**抖音**（douyin-health.mjs）和**微信公众号**（wechat-health.mjs）两条解析链路，
总体 status 取最差者（任一 down → down，返回 503）。

两条链路都是非官方承诺接口，随时可能调整，用固定探针做端到端探测，失败自动归因：

| mode | 含义 | 应对 |
|---|---|---|
| `ok` | 正常 | — |
| `canary_invalid` | 金丝雀探针本身没了（degraded，HTTP 200） | 换金丝雀，接口没坏 |
| `canary_config` | 金丝雀配置非法 | 检查 CANARY_DOUYIN_ID / CANARY_WECHAT_URL |
| `upstream_unreachable` | 连不上平台/CDN | 检查部署区域出口/网络 |
| `upstream_auth_or_rate` | HTTP 403/429/5xx / ttwid 失败 / 微信"环境异常"页 | 被限流或风控，降频、加缓存、换出口 |
| `schema_changed` | HTTP 200 但解析不出媒体 | 平台改了页面结构，需修 parse-core.mjs |

微信链路背景（2026-11-05 实测）：video_player_tmpl 模板页已改为 JS 壳 + 微信客户端
JSBridge，纯网页拿不到播放地址；现方案从文章页源码直接提取内嵌的带签名 mpvideo 直链
（`video_page_info.mp_video_trans_info`，多清晰度取最高，`\x26amp;` 转义需还原）。
该结构是文章渲染自身数据，预计比模板页稳定，但签名有时效（数小时），解析后需尽快下载。

健康状态映射 HTTP：ok/degraded → 200，down → 503。上线后用 UptimeRobot 之类的
免费监控每 5~15 分钟打一次 `/api/health`，503 即告警；`mode` 字段直接告诉你排查方向。

另外 `/api/parse` 对抖音解析失败会自动附带一次金丝雀诊断（`diagnosis` 字段），
前端错误提示会带上自检结论——运行时就能区分"这条视频的问题"还是"接口坏了"。

单测：`node test-health.js`（抖音）与 `node test-wx-health.mjs`（微信），
mock 注入覆盖全部分支 + 配置校验，不依赖网络。
金丝雀可用环境变量覆盖（Pages 项目设置 → Environment variables）：
`CANARY_DOUYIN_ID`（公开视频作品 ID）、`CANARY_WECHAT_URL`（含本地上传视频的公众号文章链接）。

## API

```
GET /api/parse?url=<分享链接或含链接的整段文本>
→ { platform, type, title, author, cover, medias: [{ kind, urls: [...] }] }
→ 失败：{ error: "中文原因" }

GET /api/download?u=<媒体直链>&filename=<保存文件名>
→ 流式代理下载（Content-Disposition 附件；域名白名单防开放代理）
```

## 与 x-video 的差异

| | x-video | dy-video |
|---|---|---|
| 媒体交付 | 直链（X CDN 无防盗链） | 必须代理（抖音/微信 CDN 有 Referer/UA 限制） |
| 登录态 | 无需 | 抖音需 ttwid cookie；视频号需微信登录态（无解） |
| 带宽 | 零代理成本 | 走 Functions 流量，大量使用可能触发 Cloudflare 公平使用限制 |

## 已知限制与风险

- 抖音接口随时可能再收紧（本次 ttwid 就是补丁式修复）；解析失败时错误信息会区分
  「数据结构变化」和「作品受限」。
- 公众号 wxv 视频路径未找到含该类视频的测试文章验证（大号文章内嵌的都是视频号卡片）。
- 代理下载会消耗 Cloudflare 出站流量，重度使用需关注 ToS（2.8 条对非 HTML 内容代理的限制）。
- 合规：仅限下载自己发布或已获授权的内容；不要存储用户解析记录。
