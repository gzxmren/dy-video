/**
 * Cloudflare Pages Functions：GET /api/health
 *
 * 金丝雀并行探测抖音 + 微信公众号两条解析链路。
 * 返回 HTTP 200（ok/degraded）或 503（down），监控服务按状态码告警即可。
 *
 * 可选环境变量（Cloudflare Pages 项目设置 → Environment variables）：
 *   CANARY_DOUYIN_ID   覆盖抖音金丝雀视频（公开视频作品 ID，纯数字）
 *   CANARY_WECHAT_URL  覆盖微信金丝雀文章（含本地上传视频的公众号文章链接）
 *
 * 上线后用 UptimeRobot 之类的免费监控每 5~15 分钟打一次，503 即告警；
 * 返回里各链路的 mode 字段直接说明该往哪个方向排查。
 */

import { runAllCanaries } from "../../health.mjs";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export async function onRequestGet({ env }) {
  const report = await runAllCanaries(env);
  const status = report.status === "down" ? 503 : 200;
  return new Response(JSON.stringify(report), { status, headers: JSON_HEADERS });
}
