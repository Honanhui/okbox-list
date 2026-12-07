// 媒体令牌：自包含 HMAC 签名令牌。
//
// 为什么不用「随机串 + 进程内 Map」：那张 Map 一重启就清空，手机里已经拿到的
// /api/media?token=... 立刻变成 404「播放地址已过期」，正在播的片子当场断流。
// 2026-12-05 生产日志实锤：14:07:21 与 14:29:00~01 两批共 20 条 404，时间点
// 全部对上网关重启。改成签名令牌后，重启只要密钥不变就能继续验签。
//
// 令牌结构：v1.<base64url(payload)>.<base64url(hmac-sha256(payload))>
import crypto from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";

const MIN_SECRET_BYTES = 32;
export const MEDIA_TOKEN_PREFIX = "v1.";

// 密钥优先级：环境变量 > 数据目录里落盘的密钥 > 新生成并落盘。
// 落盘是为了重启不换密钥；换密钥等于让所有已下发地址立即失效。
export function loadMediaTokenSecret({ envValue, dataDir, onError } = {}) {
  const fromEnv = String(envValue || "").trim();
  if (fromEnv) return Buffer.from(fromEnv);
  const file = path.join(String(dataDir || "."), "media-token.secret");
  try {
    const saved = fsSync.readFileSync(file);
    if (saved.length >= MIN_SECRET_BYTES) return saved;
  } catch {}
  const created = crypto.randomBytes(MIN_SECRET_BYTES);
  try {
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    fsSync.writeFileSync(file, created, { mode: 0o600 });
  } catch (error) {
    if (onError) onError(error);
  }
  return created;
}

function sign(key, body) {
  return crypto.createHmac("sha256", key).update(body).digest("base64url");
}

function sameSignature(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

export function createMediaTokenCodec({ secret, ttlMs = 12 * 60 * 60 * 1000 } = {}) {
  const key = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret || ""));
  if (key.length < MIN_SECRET_BYTES) throw new Error("媒体令牌密钥至少需要 32 字节");
  // 令牌 → entry 的对象缓存。HLS 播放列表缓存（mediaPlaylistEntries）是按对象
  // 身份记的，每次请求都新建 entry 会让它永远打不中，重新签名又会把播放器正在
  // 用的分片地址全部作废，所以同一令牌必须复用同一个对象。
  const cache = new Map();
  const lifeMs = Math.max(1000, Number(ttlMs) || 12 * 60 * 60 * 1000);

  function prune() {
    const now = Date.now();
    for (const [token, entry] of cache) if (entry.expiresAt <= now) cache.delete(token);
  }

  function issue(entry) {
    const expiresAt = Date.now() + lifeMs;
    // 只放播放必需字段：令牌会出现在 URL 里，塞整条 entry 会让地址长到离谱。
    const payload = {
      v: 1,
      u: String(entry?.url || ""),
      h: entry?.headers || {},
      s: String(entry?.siteId || ""),
      r: String(entry?.resourcePath || ""),
      t: String(entry?.transform || ""),
      e: expiresAt
    };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const token = `${MEDIA_TOKEN_PREFIX}${body}.${sign(key, body)}`;
    if (!cache.has(token)) {
      cache.set(token, { ...entry, expiresAt });
      if (cache.size > 512) prune();
    }
    return token;
  }

  // 返回 entry；签名不对或已过期返回 null，由调用方决定怎么报错。
  function resolve(token) {
    const raw = String(token || "");
    if (raw.startsWith(MEDIA_TOKEN_PREFIX)) {
      const parts = raw.split(".");
      const body = parts[1];
      const signature = parts[2];
      if (parts.length !== 3 || !body || !signature || !sameSignature(signature, sign(key, body))) {
        cache.delete(raw);
        return null;
      }
      let payload = null;
      try {
        payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      } catch {
        payload = null;
      }
      if (!payload || !payload.u || !(Number(payload.e) > Date.now())) {
        cache.delete(raw);
        return null;
      }
      const cached = cache.get(raw);
      if (cached) return cached;
      const entry = {
        url: payload.u,
        siteId: payload.s || "",
        resourcePath: payload.r || payload.u,
        headers: payload.h || {},
        transform: payload.t || undefined,
        expiresAt: Number(payload.e)
      };
      cache.set(raw, entry);
      return entry;
    }
    // 兼容升级瞬间已经下发的老随机令牌（只在本次进程内有效）。
    const entry = cache.get(raw);
    if (!entry || entry.expiresAt <= Date.now()) {
      cache.delete(raw);
      return null;
    }
    entry.expiresAt = Date.now() + lifeMs;
    return entry;
  }

  return { issue, resolve, size: () => cache.size };
}
