/**
 * Cloudflare Pages Functions：GET /api/health
 *
 * 金丝雀探测抖音解析链路是否仍然可用。
 * 返回 HTTP 200（ok/degraded）或 503（down），监控服务按状态码告警即可。
 *
 * 可选环境变量：CANARY_DOUYIN_ID —— 覆盖默认金丝雀视频（必须是公开视频的作品 ID）。
 * 在 Cloudflare Pages 项目设置 → Environment variables 里配置。
 * 上线后用 UptimeRobot 之类的免费监控每 5~15 分钟打一次，503 即告警；
 * 返回里的 mode 字段直接说明该往哪个方向排查（见 douyin-health.mjs 注释）。
 */

import { runCanary } from "../../douyin-health.mjs";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export async function onRequestGet({ env }) {
  const report = await runCanary({ env });
  const status = report.status === "down" ? 503 : 200;
  return new Response(JSON.stringify(report), { status, headers: JSON_HEADERS });
}
