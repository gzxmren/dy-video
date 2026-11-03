/**
 * Cloudflare Pages Functions：/api/download
 * 流式代理媒体下载（带 Content-Disposition），只放行白名单媒体域名。
 * Workers 里直接把上游 body 透传，不落地、不缓存。
 */

import { verifyTargetUrl, proxyHeaders } from "../../parse-core.mjs";

export async function onRequestGet({ request }) {
  const urlObj = new URL(request.url);
  const target = urlObj.searchParams.get("u");
  const filename = urlObj.searchParams.get("filename");
  if (!target) return new Response("missing u", { status: 400 });

  try {
    verifyTargetUrl(target);
  } catch {
    return new Response("bad url", { status: 403 });
  }

  let upstream;
  try {
    upstream = await fetch(target, { headers: proxyHeaders(target), redirect: "follow" });
  } catch {
    return new Response("upstream unreachable", { status: 502 });
  }
  if (!upstream.ok || !upstream.body) {
    return new Response("upstream error " + upstream.status, { status: 502 });
  }

  const headers = new Headers();
  headers.set("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
  headers.set("Accept-Ranges", "bytes");
  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  if (filename) {
    const safeName = filename.replace(/[\\/:*?"<>|\r\n]/g, "_").slice(0, 120) || "video";
    headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`);
  }
  return new Response(upstream.body, { headers });
}
