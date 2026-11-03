/**
 * Cloudflare Pages Functions：/api/parse
 * 部署：构建输出目录 public，functions/ 自动生效。
 * 本地验证：npx wrangler pages dev public
 */

import { detectAndParse } from "../../parse-core.mjs";
import { runCanary } from "../../douyin-health.mjs";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

/** 简易限流（按 Worker 实例内存计，防滥用基础版） */
const rateBuckets = new Map();
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;

function rateLimited(ip) {
  const now = Date.now();
  let b = rateBuckets.get(ip);
  if (!b || now > b.resetAt) {
    b = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateBuckets.set(ip, b);
    if (rateBuckets.size > 10_000) rateBuckets.clear();
  }
  b.count += 1;
  return b.count > RATE_LIMIT;
}

export async function onRequestGet({ request, env }) {
  const urlObj = new URL(request.url);
  const rawUrl = urlObj.searchParams.get("url") || "";
  if (!rawUrl.trim()) {
    return new Response(JSON.stringify({ error: "请传入分享链接" }), { status: 400, headers: JSON_HEADERS });
  }
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (rateLimited(ip)) {
    return new Response(JSON.stringify({ error: "请求太频繁了，请一分钟后再试" }), { status: 429, headers: JSON_HEADERS });
  }

  try {
    const result = await detectAndParse(rawUrl);
    return new Response(JSON.stringify(result), { headers: JSON_HEADERS });
  } catch (e) {
    const out = { error: e.message || "解析失败" };
    // 抖音解析失败时附带金丝雀诊断，区分“我的代码坏了”还是“平台变了”
    if (/douyin/i.test(rawUrl)) {
      try {
        const diag = await runCanary({ env });
        out.diagnosis = { status: diag.status, mode: diag.mode, detail: diag.detail };
      } catch {
        // 诊断自身失败不掩盖原始错误
      }
    }
    return new Response(JSON.stringify(out), { headers: JSON_HEADERS });
  }
}
