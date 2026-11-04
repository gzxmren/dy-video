/**
 * 视频提取器 — 核心解析逻辑（Node 与 Cloudflare Workers 通用）
 *
 * 支持平台：
 *  - 抖音（v.douyin.com 短链 / www.douyin.com，视频 + 图集，无水印）
 *  - 微信公众号文章内嵌本地上传视频（mp.weixin.qq.com，wxv_ 视频）
 *  - 微信视频号：不做自动解析（用户定调纯网页零安装）。分享链接粘贴时给出说明；
 *    若拿到 finder.video.qq.com 直链（如录屏之外的抓包工具产物），前端可直接粘贴下载
 *
 * 关键点（实测 2026-11）：直接抓 iesdouyin 分享页拿不到视频数据，
 * 必须先注册 ttwid cookie（ttwid.bytedance.com/ttwid/union/register/）再请求。
 * 视频号 CDN（finder.video.qq.com）下载必须带 Referer: https://channels.weixin.qq.com/。
 */

const UA_MOBILE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1";
const UA_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** 下载代理允许的媒体域名（防开放代理） */
const ALLOWED_HOSTS = [
  "douyin.com",
  "iesdouyin.com",
  "douyinvod.com",
  "zjcdn.com",
  "bytecdn.cn",
  "bytedance.com",
  "snssdk.com",
  "aweme.snssdk.com",
  "qq.com",
  "qpic.cn",
];

/** 校验代理目标 URL，返回 URL 对象或抛错 */
export function verifyTargetUrl(target) {
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error("bad url");
  }
  const hostOk = ALLOWED_HOSTS.some(
    (h) => parsed.hostname === h || parsed.hostname.endsWith("." + h)
  );
  if (!hostOk || !/^https?:$/.test(parsed.protocol)) {
    throw new Error("host not allowed");
  }
  return parsed;
}

export function extractUrl(rawText) {
  const m = String(rawText || "").match(/https?:\/\/[^\s，,，。]+/);
  return m ? m[0] : "";
}

/**
 * SSRF 防护：解析前严格校验 URL 的 hostname 是否属于目标平台。
 * 不能用子串匹配（如 text.includes("douyin.com")）——攻击者可构造
 * https://evil.com/?x=douyin.com 骗过路由，让服务器请求任意地址。
 */
export function assertHost(urlStr, allowedSuffixes, label) {
  let hostname = "";
  try {
    hostname = new URL(urlStr).hostname;
  } catch {
    throw new Error(`${label}链接无效`);
  }
  const ok = allowedSuffixes.some(
    (s) => hostname === s || hostname.endsWith("." + s)
  );
  if (!ok) {
    throw new Error(`不是有效的${label}链接（域名不匹配）`);
  }
}

/* ---------------- ttwid（抖音风控 cookie，带缓存） ---------------- */

let ttwidCache = "";

export async function getTtwid() {
  if (ttwidCache) return ttwidCache;
  const resp = await fetch("https://ttwid.bytedance.com/ttwid/union/register/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      region: "cn",
      aid: 1768,
      needFid: false,
      service: "www.ixigua.com",
      migrate_info: { ticket: "", source: "node" },
      cbUrlProtocol: "https",
      union: true,
    }),
  });
  const j = await resp.json();
  const setCookie = resp.headers.get("set-cookie") || "";
  ttwidCache = j.ttwid || (setCookie.match(/ttwid=([^;]+)/) || [])[1] || "";
  if (!ttwidCache) {
    throw new Error("获取 ttwid 失败（HTTP " + resp.status + "）");
  }
  return ttwidCache;
}

/* ---------------- 抖音解析 ---------------- */

export async function parseDouyin(rawUrl) {
  const urlStr = extractUrl(rawUrl);
  if (!urlStr) throw new Error("没有在文本中找到链接");
  assertHost(urlStr, ["douyin.com", "iesdouyin.com", "douyin.tv"], "抖音");

  // 1) 短链跟随重定向，拿到真实 URL
  let finalUrl = urlStr;
  if (/v\.douyin\.com|iesdouyin\.com\/share/i.test(urlStr)) {
    const resp = await fetch(urlStr, {
      redirect: "follow",
      headers: { "User-Agent": UA_MOBILE },
    });
    finalUrl = resp.url || urlStr;
    const itemId =
      finalUrl.match(/(?:video|note|slides)\/(\d+)/)?.[1] ||
      finalUrl.match(/modal_id=(\d+)/)?.[1];
    if (itemId) finalUrl = `https://www.iesdouyin.com/share/video/${itemId}`;
  }

  // 2) 提取作品 ID
  const idMatch =
    finalUrl.match(/(?:video|note|slides)\/(\d+)/) ||
    finalUrl.match(/modal_id=(\d+)/) ||
    urlStr.match(/(?:video|note|slides)\/(\d+)/) ||
    urlStr.match(/modal_id=(\d+)/);
  if (!idMatch) {
    if (/\/user\//.test(finalUrl)) {
      throw new Error("这是作者主页链接，不是单条作品。请在 App 里打开具体视频，点分享→复制链接");
    }
    throw new Error("无法从链接中识别出作品 ID");
  }
  const itemId = idMatch[1];

  // 3) 请求分享页（必须带 ttwid cookie，否则服务端渲染不含视频数据）
  const ttwid = await getTtwid().catch(() => "");
  const pageResp = await fetch(`https://www.iesdouyin.com/share/video/${itemId}`, {
    headers: {
      "User-Agent": UA_MOBILE,
      Referer: "https://www.douyin.com/",
      ...(ttwid ? { Cookie: `ttwid=${ttwid}` } : {}),
    },
  });
  const html = await pageResp.text();
  if (pageResp.status === 403 || pageResp.status === 429 || pageResp.status >= 500) {
    throw new Error("抖音分享页请求失败（HTTP " + pageResp.status + "）——可能被限流或风控");
  }
  const routerMatch = html.match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
  if (!routerMatch) {
    throw new Error("抖音解析失败：分享页数据结构变化（平台可能调整了接口，需要更新解析逻辑）");
  }
  let routerData;
  try {
    routerData = JSON.parse(routerMatch[1]);
  } catch {
    throw new Error("抖音解析失败：返回数据不是合法 JSON");
  }

  const loader = routerData.loaderData || {};
  const infoRes =
    loader["video_(id)/page"]?.videoInfoRes ||
    loader["note_(id)/page"]?.videoInfoRes ||
    Object.values(loader)[0]?.videoInfoRes;
  const item = infoRes?.item_list?.[0];
  if (!item) {
    const msg = infoRes?.filter_messages?.[0]?.detail_msg;
    throw new Error(msg ? `解析失败：${msg}` : "解析失败：分享页中没有作品数据（可能已删除或设为私密）");
  }

  const isNote = !!item.images && item.images.length > 0;
  const title = (item.desc || "抖音视频").trim().slice(0, 200);
  const author = item.author?.nickname || "";
  const cover =
    item.video?.cover?.url_list?.[item.video?.cover?.url_list?.length - 1] ||
    item.video?.origin_cover?.url_list?.[0] || "";

  const medias = [];
  if (isNote) {
    for (const img of item.images) {
      medias.push({ kind: "image", urls: img.url_list || [] });
    }
  } else {
    const playAddr =
      item.video?.play_addr?.url_list?.[0] ||
      item.video?.download_addr?.url_list?.[0];
    if (!playAddr) throw new Error("解析失败：没有找到视频地址");
    const clean = playAddr.replace(/playwm/, "play"); // playwm → play 去水印
    const uri = item.video?.play_addr?.uri || item.video?.download_addr?.uri || "";
    const playUrl = uri
      ? `https://www.iesdouyin.com/aweme/v1/play/?video_id=${uri}&ratio=1080p&line=0`
      : clean;
    medias.push({ kind: "video", urls: [playUrl, clean] });
  }

  return {
    platform: "douyin",
    type: isNote ? "images" : "video",
    title,
    author,
    cover,
    medias,
  };
}

/* ------------- 微信公众号视频解析 ------------- */

export async function parseWeChatArticle(rawUrl) {
  const urlStr = extractUrl(rawUrl);
  if (!urlStr) throw new Error("没有在文本中找到链接");
  assertHost(urlStr, ["weixin.qq.com"], "微信公众号");
  if (!/mp\.weixin\.qq\.com/.test(urlStr)) {
    throw new Error(
      "微信视频号的内容需要微信登录态，纯网页版无法解析。目前支持的是公众号文章里的视频：请复制文章链接（mp.weixin.qq.com 开头）"
    );
  }

  const resp = await fetch(urlStr, { headers: { "User-Agent": UA_DESKTOP } });
  if (resp.status !== 200) {
    throw new Error(`公众号文章获取失败：HTTP ${resp.status}（可能被限流或风控）`);
  }
  const html = await resp.text();
  if (/环境异常|操作频繁|访问过于频繁/.test(html)) {
    throw new Error("微信拒绝了本次请求（环境异常/频率限制），请稍后重试");
  }

  const titleMatch =
    html.match(/<meta property="og:title" content="([^"]*)"/) ||
    html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
  let title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, "").trim() : "公众号视频";
  if (!title) title = "公众号视频";

  const coverMatch =
    html.match(/<meta property="og:image" content="([^"]*)"/) ||
    html.match(/msg_cdn_url\s*=\s*['"]([^'"]+)['"]/);

  // 收集 wxv_ 视频 id（公众号本地上传的视频）
  const vidSet = new Set();
  for (const p of [/wxv_[a-zA-Z0-9_]{10,}/g, /data-mpvid="([^"]+)"/g]) {
    let mm;
    while ((mm = p.exec(html)) !== null) {
      vidSet.add(mm[0].match(/wxv_[a-zA-Z0-9_]+/)?.[0] || mm[1]);
    }
  }
  if (vidSet.size === 0) {
    if (/mpvideosnap|channels_iframe|@finder/.test(html)) {
      throw new Error(
        "这篇文章里内嵌的是【视频号】卡片，视频号内容需要微信登录态，网页版无法解析。如果文章里还有公众号本地上传的视频，请换一篇文章测试"
      );
    }
    throw new Error("文章里没有找到可解析的视频（可能只有图片）");
  }

  const medias = [];

  // 优先：新版文章页直接内嵌带签名的 mpvideo 直链（2026-11-05 实测，
  // 旧 video_player_tmpl 模板页已改为 JS 壳 + 微信客户端 JSBridge，纯网页拿不到了）
  {
    const blockRe =
      /format_id:\s*'(\d+)'[^}]*?width:\s*'(\d+)'[^}]*?height:\s*'(\d+)'[^}]*?url:\s*'([^']+)'/g;
    const formats = [];
    for (const m of html.matchAll(blockRe)) {
      if (!/mpvideo\.qpic\.cn/.test(m[4])) continue;
      const url = m[4]
        .replace(/\\x26amp;/g, "&")
        .replace(/\\x26/g, "&")
        .replace(/&amp;/g, "&")
        .replace(/^http:\/\//, "https://");
      formats.push({ width: +m[2], url });
    }
    formats.sort((a, b) => b.width - a.width);
    // 按视频去重（.fNNNNN.mp4 前的文件名是同一视频），已按宽度降序，首个即最高清
    const seen = new Set();
    for (const f of formats) {
      const key = f.url.split("?")[0].replace(/\.f\d+\.mp4$/, "");
      if (seen.has(key)) continue;
      seen.add(key);
      medias.push({ kind: "video", urls: [f.url] });
    }
  }

  // 兜底：旧版用视频播放器模板页换真实 mpvideo 地址
  if (medias.length === 0) {
    for (const vid of vidSet) {
      const playerUrl = `https://mp.weixin.qq.com/mp/readtemplate?t=pages/video_player_tmpl&auto=0&vid=${vid}`;
      try {
        const pResp = await fetch(playerUrl, { headers: { "User-Agent": UA_DESKTOP } });
        const pHtml = await pResp.text();
        const srcMatch =
          pHtml.match(/src=["']([^"']*mpvideo[^"']*)["']/) ||
          pHtml.match(/url\s*=\s*["']([^"']*\.mp4[^"']*)["']/);
        if (srcMatch) {
          const src = srcMatch[1]
            .replace(/&amp;/g, "&")
            .replace(/&#x26;/g, "&")
            .replace(/^\/\//, "https://");
          medias.push({ kind: "video", urls: [src], vid });
        }
      } catch {
        // 单个视频失败不阻断整体
      }
    }
  }
  if (medias.length === 0) {
    throw new Error("找到了视频但没有解析出播放地址（微信可能调整了模板页结构）");
  }

  return {
    platform: "wechat",
    type: "video",
    title,
    author: "",
    cover: coverMatch ? coverMatch[1].replace(/&amp;/g, "&") : "",
    medias,
  };
}

/* ------------- 统一入口 ------------- */

/**
 * 视频号说明（2026-11-03 用户定调：纯网页 + 零安装，放弃视频号自动解析）：
 * 视频号下载地址只在微信客户端播放时临时生成（带时效签名），
 * 官方 finder-preview 预览页实测只是「扫码去微信打开」的中转页，
 * 纯网页无法解析。元宝 Cookie 链路已调研并验证过契约可行，但按用户要求不启用。
 */
export async function detectAndParse(rawUrl) {
  if (/weixin\.qq\.com\/sph\/|channels\.weixin\.qq\.com/i.test(rawUrl)) {
    throw new Error(
      "微信视频号内容无法在网页端解析（下载地址只在微信客户端播放时临时生成）。本站支持抖音和公众号文章视频；视频号内容请使用设备自带的录屏功能保存"
    );
  }
  if (/douyin\.com|iesdouyin\.com|douyin\.tv/i.test(rawUrl)) return parseDouyin(rawUrl);
  if (/weixin\.qq\.com|\.weixin\.|wechat/i.test(rawUrl)) return parseWeChatArticle(rawUrl);
  throw new Error("暂不支持该链接。目前支持：抖音分享链接、微信公众号文章链接（mp.weixin.qq.com）");
}

/** 代理下载用的请求头：视频号 CDN 与抖音 CDN 要求的 Referer 不同，按域名切换 */
export function proxyHeaders(targetUrl) {
  let host = "";
  try {
    host = new URL(targetUrl).hostname;
  } catch {}
  if (/(^|\.)qq\.com$/.test(host)) {
    return { "User-Agent": UA_DESKTOP, Referer: "https://channels.weixin.qq.com/", Accept: "*/*" };
  }
  return { "User-Agent": UA_MOBILE, Referer: "https://www.douyin.com/", Accept: "*/*" };
}

/** 代理下载用的上游请求头（抖音默认） */
export const PROXY_HEADERS = {
  "User-Agent": UA_MOBILE,
  Referer: "https://www.douyin.com/",
  Accept: "*/*",
};
