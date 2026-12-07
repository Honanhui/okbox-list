// 媒体令牌模块单测：重点守住"重启不断流"这条。
// 以前令牌是进程内存 Map 的键，网关一重启，正在播的 /api/media 地址就 404，
// 真机上表现为「取流中断」。这里验证：换一个 codec 实例（模拟重启）后，
// 旧令牌仍然能验签还原出原始地址与请求头。
import assert from "node:assert/strict";
import { createMediaTokenCodec } from "../runtime/media-token.mjs";

const SECRET = Buffer.alloc(32, 7);
const ttlMs = 60 * 60 * 1000;

// 1) 生成 → 解析，字段不丢
const codec = createMediaTokenCodec({ secret: SECRET, ttlMs });
const token = codec.issue({
  url: "https://cdn.example.com/4k/index.m3u8?sign=abc",
  siteId: "lite",
  resourcePath: "https://cdn.example.com/4k/index.m3u8",
  headers: { referer: "https://pan.example.com", cookie: "k=v" },
  transform: "hls-ts"
});
assert.match(token, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
const entry = codec.resolve(token);
assert.equal(entry.url, "https://cdn.example.com/4k/index.m3u8?sign=abc");
assert.equal(entry.siteId, "lite");
assert.equal(entry.headers.referer, "https://pan.example.com");
assert.equal(entry.transform, "hls-ts");

// 2) 同一令牌复用同一个 entry 对象（HLS 播放列表缓存按对象身份命中）
assert.equal(codec.resolve(token), entry);

// 3) 模拟网关重启：新进程、同一密钥 → 旧令牌仍然有效
const afterRestart = createMediaTokenCodec({ secret: Buffer.from(SECRET), ttlMs });
const revived = afterRestart.resolve(token);
assert.ok(revived, "重启后旧令牌必须仍然可用");
assert.equal(revived.url, entry.url);
assert.equal(revived.headers.cookie, "k=v");

// 4) 换密钥（另一个部署）不许通过：不能靠猜密钥绕过
const otherDeploy = createMediaTokenCodec({ secret: Buffer.alloc(32, 9), ttlMs });
assert.equal(otherDeploy.resolve(token), null);

// 5) 篡改地址后签名失效
const [prefix, body, signature] = token.split(".");
const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
payload.u = "https://evil.example.com/x.m3u8";
const forged = `${prefix}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${signature}`;
assert.equal(codec.resolve(forged), null);

// 6) 过期令牌被拒
const shortLived = createMediaTokenCodec({ secret: SECRET, ttlMs: 1000 });
const expired = shortLived.issue({ url: "https://cdn.example.com/a.m3u8" });
assert.ok(shortLived.resolve(expired));
await new Promise((resolve) => setTimeout(resolve, 1100));
assert.equal(shortLived.resolve(expired), null);

// 7) 未知令牌（比如升级前下发的老随机令牌，重启后查不到）按过期处理
assert.equal(codec.resolve("legacy-random-token"), null);

// 8) 密钥太短直接拒绝，避免部署时静默用弱密钥
assert.throws(() => createMediaTokenCodec({ secret: Buffer.from("short"), ttlMs }), /32/);

console.log("media-token: all checks passed");
