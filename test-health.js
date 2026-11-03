// 单测：runCanary 各失败分支的归因（mock parseDouyin，不依赖网络）
import { runCanary } from "./douyin-health.mjs";

function fakeErr(msg) {
  return async () => { throw new Error(msg); };
}

const cases = [
  ["ok（正常解析）", async () => ({ platform: "douyin", type: "video", medias: [{ kind: "video", urls: ["https://x"] }] }), "ok"],
  ["schema_changed（结构变更）", fakeErr("抖音解析失败：分享页数据结构变化（平台可能调整了接口，需要更新解析逻辑）"), "schema_changed"],
  ["upstream_auth_or_rate（限流）", fakeErr("抖音分享页请求失败（HTTP 403）——可能被限流或风控"), "upstream_auth_or_rate"],
  ["upstream_auth_or_rate（ttwid）", fakeErr("获取 ttwid 失败（HTTP 403）"), "upstream_auth_or_rate"],
  ["canary_invalid（金丝雀没了）", fakeErr("解析失败：分享页中没有作品数据（可能已删除或设为私密）"), "canary_invalid"],
  ["upstream_unreachable（网络）", fakeErr("fetch failed: ENOTFOUND www.iesdouyin.com"), "upstream_unreachable"],
  ["canary_config（配置错）", fakeErr("不是有效的抖音链接（域名不匹配）"), "canary_config"],
];

let pass = 0;
for (const [name, fn, expected] of cases) {
  const r = await runCanary({ parseDouyin: fn });
  const ok = r.mode === expected;
  if (ok) pass++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + "  -> mode=" + r.mode + " status=" + r.status);
}

// env 覆盖 + 非法 ID 回退
const r2 = await runCanary({ env: { CANARY_DOUYIN_ID: "123" }, parseDouyin: async () => ({ medias: [{ urls: ["x"] }] }) });
console.log((r2.canaryId === "7420371100103707913" ? "PASS" : "FAIL") + "  非法金丝雀 ID 回退默认 -> " + r2.canaryId);
const r3 = await runCanary({ env: { CANARY_DOUYIN_ID: "6914948781100338440" }, parseDouyin: async () => ({ medias: [{ urls: ["x"] }] }) });
console.log((r3.canaryId === "6914948781100338440" ? "PASS" : "FAIL") + "  合法金丝雀 ID 覆盖 -> " + r3.canaryId);

console.log(`\n${pass}/${cases.length} 归因用例通过`);
process.exit(pass === cases.length ? 0 : 1);
