/**
 * 抖音解析链路健康检查（金丝雀探测）
 *
 * 模式参照 x-video 的 syndication-health.mjs：抖音接口是非官方承诺接口，
 * 随时可能调整（ttwid 风控收紧、改字段、限流）。用一条固定的公开视频
 * 做端到端探测，把失败归因到五种模式，供监控告警和运行时降级决策使用。
 *
 * 失败模式（mode）：
 *   ok                     一切正常
 *   upstream_unreachable   连不上（网络/DNS/出口被封）
 *   upstream_auth_or_rate  HTTP 403/429/5xx 或 ttwid 注册失败（被限流或风控）
 *   canary_invalid         接口活着但金丝雀视频本身没了（换金丝雀，不是接口坏了）→ degraded
 *   canary_config          金丝雀 ID 配置非法（本地配置问题，不是平台问题）
 *   schema_changed         HTTP 200 但解析不出媒体（抖音改了返回结构，需要修 parse-core.mjs）
 *
 * 金丝雀视频可用环境变量 CANARY_DOUYIN_ID 覆盖（必须是公开视频的作品 ID，纯数字）。
 */

const DEFAULT_CANARY_ID = "7420371100103707913"; // 2026-11-03 实测解析成功的公开视频

export function getCanaryId(env) {
  const id = (env && (env.CANARY_DOUYIN_ID || env.canaryDouyinId)) || DEFAULT_CANARY_ID;
  return /^\d{15,25}$/.test(id) ? id : DEFAULT_CANARY_ID;
}

/**
 * 端到端金丝雀探测。
 * @param {object} [opts] { env?: object, parseDouyin?: Function }
 *   parseDouyin 可注入 mock 做单测（覆盖全部分支）；生产走默认 import。
 * @returns {Promise<{status:"ok"|"degraded"|"down", mode:string, detail:string, latencyMs:number, canaryId:string, checkedAt:string}>}
 */
export async function runCanary(opts = {}) {
  const started = Date.now();
  const canaryId = getCanaryId(opts.env);
  const base = { canaryId, checkedAt: new Date().toISOString() };
  let parseDouyin = opts.parseDouyin;

  if (!parseDouyin) {
    ({ parseDouyin } = await import("./parse-core.mjs"));
  }

  let result;
  try {
    result = await parseDouyin(`https://www.douyin.com/video/${canaryId}`);
  } catch (e) {
    return classify(base, e, Date.now() - started);
  }

  const latencyMs = Date.now() - started;
  const hasMedia = result.medias && result.medias.some((m) => m.urls && m.urls.length > 0);
  if (hasMedia) {
    return {
      ...base,
      status: "ok",
      mode: "ok",
      detail: `解析正常：${result.type === "images" ? result.medias.length + " 张图片" : "1 个视频"}`,
      latencyMs,
    };
  }
  // 没抛错但也没有媒体 = 结构变更信号
  return {
    ...base,
    status: "down",
    mode: "schema_changed",
    detail: "解析成功返回但 medias 为空——抖音可能修改了返回结构，需检查 parse-core.mjs",
    latencyMs,
  };
}

/** 按错误信息归因。parse-core 的错误消息由本仓库控制，按关键字分类可靠。 */
function classify(base, err, latencyMs) {
  const msg = String((err && err.message) || err);

  if (/域名不匹配|没有在文本中找到链接|无法从链接中识别/.test(msg)) {
    return { ...base, status: "degraded", mode: "canary_config", detail: msg, latencyMs };
  }
  if (/获取 ttwid 失败/.test(msg)) {
    return {
      ...base,
      status: "down",
      mode: "upstream_auth_or_rate",
      detail: "ttwid 注册失败（风控/限流）：" + msg,
      latencyMs,
    };
  }
  if (/HTTP 403|HTTP 429|HTTP 5\d\d|被限流|风控/.test(msg)) {
    return { ...base, status: "down", mode: "upstream_auth_or_rate", detail: msg, latencyMs };
  }
  if (/数据结构变化|不是合法 JSON|_ROUTER_DATA/.test(msg)) {
    return {
      ...base,
      status: "down",
      mode: "schema_changed",
      detail: msg + "——需检查 parse-core.mjs 的分享页解析逻辑",
      latencyMs,
    };
  }
  if (/没有作品数据|已删除|设为私密/.test(msg)) {
    return {
      ...base,
      status: "degraded",
      mode: "canary_invalid",
      detail: `金丝雀视频 ${base.canaryId} 已不可见，请更换 CANARY_DOUYIN_ID（接口本身正常）`,
      latencyMs,
    };
  }
  if (/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|网络|unreachable/i.test(msg)) {
    return { ...base, status: "down", mode: "upstream_unreachable", detail: msg, latencyMs };
  }
  // 未知错误保守归为 schema_changed（最可能需要改代码的情况）
  return {
    ...base,
    status: "down",
    mode: "schema_changed",
    detail: "未归类错误：" + msg,
    latencyMs,
  };
}
