/**
 * 视频提取器 — 本地开发服务器（零依赖，Node 18+）
 * 与 Cloudflare Pages Functions 共用 parse-core.mjs。
 *
 *   node server.mjs
 *   打开 http://localhost:8787
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectAndParse, verifyTargetUrl, proxyHeaders } from "./parse-core.mjs";
import { runAllCanaries } from "./health.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8787;

/** 安全响应头（CSP 允许内联样式/脚本：前端是单文件内联写法；
 *  script-src 'unsafe-inline' 仍能阻止外部脚本注入，媒体源限制在 https */
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "img-src 'self' https: data:; media-src 'self' https:; connect-src 'self'",
};

function sendJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
  });
  res.end(JSON.stringify(obj));
}

/* ------------- /api/download（Node 版流式代理） ------------- */

async function handleDownload(req, res, query) {
  const target = query.get("u");
  const filename = query.get("filename");
  if (!target) {
    res.writeHead(400).end("missing u");
    return;
  }
  try {
    verifyTargetUrl(target);
  } catch {
    res.writeHead(403).end("bad url");
    return;
  }

  try {
    const upstream = await fetch(target, { headers: proxyHeaders(target), redirect: "follow" });
    if (!upstream.ok || !upstream.body) {
      res.writeHead(502).end("upstream error " + upstream.status);
      return;
    }
    const headers = {
      "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
      "Accept-Ranges": "bytes",
    };
    const len = upstream.headers.get("content-length");
    if (len) headers["Content-Length"] = len;
    if (filename) {
      const safeName = filename.replace(/[\\/:*?"<>|\r\n]/g, "_").slice(0, 120) || "video";
      headers["Content-Disposition"] =
        `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`;
    }
    res.writeHead(200, headers);
    const reader = upstream.body.getReader();
    req.on("close", () => {
      try { reader.cancel(); } catch {}
    });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (e) {
    if (!res.headersSent) res.writeHead(502);
    res.end("proxy error: " + e.message);
  }
}

/* ------------- 主服务 ------------- */

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsedUrl.pathname;

  if (pathname === "/" || pathname === "/index.html") {
    fs.readFile(path.join(__dirname, "public", "index.html"), (err, data) => {
      if (err) {
        res.writeHead(500).end("public/index.html missing");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS });
      res.end(data);
    });
    return;
  }

  if (pathname === "/api/parse") {
    const rawUrl = parsedUrl.searchParams.get("url") || "";
    if (!rawUrl.trim()) {
      sendJson(res, 200, { error: "请传入分享链接" });
      return;
    }
    // 凭证不落盘（用户规矩）：不接收/存储任何 cookie 参数
    try {
      sendJson(res, 200, await detectAndParse(rawUrl));
    } catch (e) {
      const out = { error: e.message || "解析失败" };
      // 抖音解析失败时附带金丝雀诊断，区分“我的代码坏了”还是“平台变了”
      if (/douyin/i.test(rawUrl)) {
        try {
          const diag = await runCanary();
          out.diagnosis = { status: diag.status, mode: diag.mode, detail: diag.detail };
        } catch {}
      }
      sendJson(res, 200, out);
    }
    return;
  }

  if (pathname === "/api/health") {
    try {
      const report = await runAllCanaries();
      sendJson(res, report.status === "down" ? 503 : 200, report);
    } catch (e) {
      sendJson(res, 503, { status: "down", mode: "upstream_unreachable", detail: e.message });
    }
    return;
  }

  if (pathname === "/api/download") {
    await handleDownload(req, res, parsedUrl.searchParams);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("404");
});

server.listen(PORT, () => {
  console.log(`视频提取器已启动: http://localhost:${PORT}`);
});
