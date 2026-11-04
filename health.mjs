/**
 * 聚合健康检查：并行探测抖音 + 微信两条解析链路。
 *
 * 总体 status 取最差者：任一 down → down；任一 degraded（无 down）→ degraded；否则 ok。
 * HTTP 语义：down → 503，其余 200，监控按状态码告警。
 */

const RANK = { down: 0, degraded: 1, ok: 2 };

export async function runAllCanaries(env) {
  const { runCanary: runDouyin } = await import("./douyin-health.mjs");
  const { runCanary: runWechat } = await import("./wechat-health.mjs");

  const [douyin, wechat] = await Promise.allSettled([
    runDouyin({ env }),
    runWechat({ env }),
  ]);

  const douyinReport =
    douyin.status === "fulfilled"
      ? douyin.value
      : { status: "down", mode: "upstream_unreachable", detail: String(douyin.reason), checkedAt: new Date().toISOString() };
  const wechatReport =
    wechat.status === "fulfilled"
      ? wechat.value
      : { status: "down", mode: "upstream_unreachable", detail: String(wechat.reason), checkedAt: new Date().toISOString() };

  const worst = RANK[douyinReport.status] <= RANK[wechatReport.status] ? douyinReport.status : wechatReport.status;

  return {
    status: worst,
    douyin: douyinReport,
    wechat: wechatReport,
    checkedAt: new Date().toISOString(),
  };
}
