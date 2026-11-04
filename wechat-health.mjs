/**
 * 微信公众号视频解析链路健康检查（金丝雀探测）
 *
 * 模式与 douyin-health.mjs 相同。背景（2026-11-05 实测）：
 * 微信改版后 video_player_tmpl 模板页变成 JS 壳 + 客户端 JSBridge，
 * 但文章页源码自身内嵌带签名的 mpvideo 直链——本站解析依赖这个结构。
 * 页面结构随时可能再变，用一篇固定的带视频文章做端到端探测。
 *
 * 失败模式（mode）：
 *   ok                     一切正常
 *   upstream_unreachable   连不上（网络/DNS）
 *   upstream_auth_or_rate  HTTP 非 200 或「环境异常」页（被限流/风控）
 *   canary_invalid         金丝雀文章被删/无视频（换文章，不是链路坏了）→ degraded
 *   canary_config          金丝雀 URL 配置非法（本地配置问题）
 *   schema_changed         抓到页面但解析不出视频地址（微信改了页面结构，需修 parse-core.mjs）
 *
 * 金丝雀文章可用环境变量 CANARY_WECHAT_URL 覆盖（必须是含本地上传视频的公众号文章链接）。
 */

const DEFAULT_CANARY_URL = "https://mp.weixin.qq.com/s/9XUhq5NPfexYhRwUTES_eA"; // 2026-11-05 实测解析成功

export function getCanaryUrl(env) {
  const u = (env && (env.CANARY_WECHAT_URL || env.canaryWechatUrl)) || DEFAULT_CANARY_URL;
  return /^https:\/\/mp\.weixin\.qq\.com\//.test(u) ? u : DEFAULT_CANARY_URL;
}

/**
 * 端到端金丝雀探测。
 * @param {object} [opts] { env?: object, parseWeChatArticle?: Function }
 * @returns {Promise<{status:"ok"|"degraded"|"down", mode:string, detail:string, canaryUrl:string, checkedAt:string}>}
 */
export async function runCanary(opts = {}) {
  const canaryUrl = getCanaryUrl(opts.env);
  const base = { canaryUrl, checkedAt: new Date().toISOString() };
  let parseWeChatArticle = opts.parseWeChatArticle;

  if (!parseWeChatArticle) {
    ({ parseWeChatArticle } = await import("./parse-core.mjs"));
  }

  let result;
  try {
    result = await parseWeChatArticle(canaryUrl);
  } catch (e) {
    return classify(base, e);
  }

  const hasMedia = result.medias && result.medias.some((m) => m.urls && m.urls.length > 0);
  if (hasMedia) {
    return {
      ...base,
      status: "ok",
      mode: "ok",
      detail: "解析正常：提取到带签名的 mpvideo 直链",
    };
  }
  return {
    ...base,
    status: "down",
    mode: "schema_changed",
    detail: "解析成功返回但 medias 为空——微信可能修改了文章页结构，需检查 parse-core.mjs",
  };
}

/** 按错误信息归因。parse-core 的错误消息由本仓库控制，按关键字分类可靠。 */
function classify(base, err) {
  const msg = String((err && err.message) || err);

  if (/没有在文本中找到链接|域名不匹配|请复制文章链接/.test(msg)) {
    return { ...base, status: "degraded", mode: "canary_config", detail: msg };
  }
  if (/环境异常|操作频繁|HTTP 403|HTTP 429|HTTP 5\d\d|限流|风控/.test(msg)) {
    return { ...base, status: "down", mode: "upstream_auth_or_rate", detail: msg };
  }
  if (/已删除|违规|无法查看|没有找到可解析的视频|视频号】卡片|换一篇文章/.test(msg)) {
    return {
      ...base,
      status: "degraded",
      mode: "canary_invalid",
      detail: "金丝雀文章已不可用或不含可解析视频，请更换 CANARY_WECHAT_URL（链路本身可能正常）：" + msg,
    };
  }
  if (/没有解析出播放地址|模板页结构/.test(msg)) {
    return {
      ...base,
      status: "down",
      mode: "schema_changed",
      detail: msg + "——需检查 parse-core.mjs 的文章页解析逻辑",
    };
  }
  if (/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|网络|unreachable/i.test(msg)) {
    return { ...base, status: "down", mode: "upstream_unreachable", detail: msg };
  }
  // 未知错误保守归为 schema_changed
  return { ...base, status: "down", mode: "schema_changed", detail: "未归类错误：" + msg };
}
