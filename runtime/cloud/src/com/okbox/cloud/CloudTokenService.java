package com.okbox.cloud;



import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;

import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/** Refreshes short-lived provider tokens while the long-lived credential remains in the Bridge vault. */
public final class CloudTokenService {
    private static final long REFRESH_MARGIN = 5 * 60 * 1000L;

    private CloudTokenService() {
    }

    public static synchronized JSONObject ensureFresh(String provider) throws Exception {
        if ("thunder".equals(provider)) return ensureThunderFresh();
        if ("tianyi".equals(provider)) return ensureTianyiFresh();
        if (!"aliyun".equals(provider)) return CloudAccountStore.firstSecretForProvider(provider);
        JSONObject secret = CloudAccountStore.firstSecretForProvider(provider);
        String refresh = first(secret, "refreshToken", "refresh_token", "token");
        if (refresh.isEmpty()) return secret;
        long expiry = secret.optLong("access_expires_at");
        if (!first(secret, "access_token", "accessToken").isEmpty() && expiry > System.currentTimeMillis() + REFRESH_MARGIN) return secret;

        JSONObject body = new JSONObject().put("refresh_token", refresh).put("grant_type", "refresh_token");
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Type", "application/json; charset=utf-8");
        headers.put("User-Agent", "AliApp(AYSD/6.6.0) okhttp/4.9.3");
        RequestBody request = RequestBody.create(MediaType.parse("application/json; charset=utf-8"), body.toString());
        try (Response response = OkHttp.newCall("https://auth.aliyundrive.com/v2/account/token", headers, request).execute()) {
            String text = response.body() == null ? "" : response.body().string();
            if (!response.isSuccessful()) throw new IllegalStateException("阿里云盘 Token 刷新失败：HTTP " + response.code());
            JSONObject result = new JSONObject(text);
            String access = result.optString("access_token");
            if (access.isEmpty()) throw new IllegalStateException("阿里云盘没有返回 access_token");
            JSONObject updated = new JSONObject()
                    .put("access_token", access)
                    .put("access_expires_at", System.currentTimeMillis() + Math.max(300, result.optLong("expires_in", 7200)) * 1000L);
            String rotated = result.optString("refresh_token");
            if (!rotated.isEmpty()) updated.put("refreshToken", rotated).put("refresh_token", rotated);
            CloudAccountStore.mergeProviderSecret(provider, updated);
            secret = CloudAccountStore.firstSecretForProvider(provider);
        }
        return secret;
    }

    /**
     * 2026-12-07 迅雷静默续期（对齐 cat 蜘蛛 PanThunder.refresh）：取凭证路径
     * 上，access_token 距过期不足 5 分钟就自动用 refresh_token 换新（不需要
     * captcha）。刷新失败不抛异常——返回旧凭证让播放继续，失效判定交给
     * validate/巡检，避免一次网络抖动把整条播放链路打断。
     */
    private static JSONObject ensureThunderFresh() throws Exception {
        JSONObject secret = CloudAccountStore.firstSecretForProvider("thunder");
        try {
            String access = first(secret, "access_token");
            String refresh = first(secret, "refresh_token");
            if (refresh.isEmpty()) return secret;
            long expiry = secret.optLong("access_expires_at");
            if (!access.isEmpty() && expiry > System.currentTimeMillis() + REFRESH_MARGIN) return secret;

            // 2026-12-07 修复：扫码登录签发的是网页端 client（XW5SkOhLDjnOZP7J）的
            // refresh_token，续期必须用同一 client 配对（安卓 client 才带 client_secret）。
            // 此前硬编码安卓 client 去刷网页端 token，迅雷返回 invalid_grant 并触发风控吊销。
            String clientId = first(secret, "oauth_client_id");
            if (clientId.isEmpty()) clientId = "Xp6vsxz_7IYVw2BB";
            JSONObject body = new JSONObject().put("grant_type", "refresh_token")
                    .put("refresh_token", refresh).put("client_id", clientId);
            if ("Xp6vsxz_7IYVw2BB".equals(clientId)) body.put("client_secret", "Xp6vsy4tN9toTVdMSpomVdXpRmES");
            Map<String, String> headers = CloudAccountValidator.thunderTokenHeaders(first(secret, "device_id"), clientId);
            RequestBody request = RequestBody.create(MediaType.parse("application/json; charset=utf-8"), body.toString());
            try (Response response = OkHttp.newCall("https://xluser-ssl.xunlei.com/v1/auth/token", headers, request).execute()) {
                String text = response.body() == null ? "" : response.body().string();
                JSONObject result = text.isEmpty() ? new JSONObject() : new JSONObject(text);
                String newAccess = result.optString("access_token");
                if (!response.isSuccessful() || newAccess.isEmpty()) return secret; // 刷新失败：回旧凭证，播放继续
                long expiresIn = result.optLong("expires_in", 7200);
                JSONObject updated = new JSONObject().put("access_token", newAccess)
                        .put("access_expires_at", System.currentTimeMillis() + Math.max(300, expiresIn) * 1000L);
                String rotated = result.optString("refresh_token");
                if (!rotated.isEmpty()) updated.put("refresh_token", rotated);
                String deviceId = first(secret, "device_id");
                if (!deviceId.isEmpty()) updated.put("device_id", deviceId);
                CloudAccountStore.mergeProviderSecret("thunder", updated);
                return CloudAccountStore.firstSecretForProvider("thunder");
            }
        } catch (Exception error) {
            return secret; // 静默续期失败不阻断播放
        }
    }

    /**
     * 2026-12-07 天翼滑动续期（对齐 cat 蜘蛛 Pan189Auth）：会话 Cookie 还有
     * 效时，走官方 loginUrl.action 重定向链重新签发 JSESSIONID /
     * COOKIE_LOGIN_USER。注意：续期链必须拿"还活着"的会话才能换新（等过期
     * 再续必失败），所以只能提前续、不能踩点；默认每 3 天续一次（189 会话
     * 经验寿命约 30 天），可用 OKBOX_TIANIYI_RENEW_HOURS 调整。续期失败不
     * 抛异常——返回旧凭证让播放/校验继续，避免网络抖动打断链路。
     */
    // 2026-12-08：72h 间隔实测不够——天翼会话 Cookie 约 19h 就被服务端判死，
    // cat 蜘蛛/FlyMV 是"每次使用都滑动续期"所以不掉。改为默认 6h（可用
    // OKBOX_TIANIYI_RENEW_HOURS 覆盖），既贴近高频滑动又不会每次请求都打续期链。
    private static final long TIANIY_RENEW_INTERVAL = Math.max(1, Long.getLong("OKBOX_TIANIYI_RENEW_HOURS", 6)) * 60 * 60 * 1000L;

    private static JSONObject ensureTianyiFresh() throws Exception {
        JSONObject secret = CloudAccountStore.firstSecretForProvider("tianyi");
        try {
            String cookie = first(secret, "cookie", "Cookie");
            if (cookie.isEmpty()) return secret;
            long lastRenew = secret.optLong("last_renew_at");
            if (System.currentTimeMillis() - lastRenew < TIANIY_RENEW_INTERVAL) return secret;

            // 与 cat 蜘蛛一致的入口：浏览器 UA + Referer，禁自动跟随，手动收重定向与 Set-Cookie。
            String loginUrl = "https://cloud.189.cn/api/portal/loginUrl.action?redirectURL=https%3A%2F%2Fcloud.189.cn%2Fweb%2Fredirect.html&defaultSaveName=3&defaultSaveNameCheck=uncheck&browserId=017ddd49de16b04d7a7b873e3e7fc909";
            Map<String, String> collected = new java.util.LinkedHashMap<>();
            parseCookiePairs(cookie, collected);
            String location = loginUrl;
            String referer = loginUrl;
            for (int hop = 0; hop < 8 && location != null && !location.isEmpty(); hop++) {
                Request request = new Request.Builder().url(location)
                        .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Safari/537.36")
                        .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
                        .header("Cookie", joinCookiePairs(collected))
                        .header("Referer", referer)
                        .build();
                try (Response response = OkHttp.client(15_000).newBuilder().followRedirects(false).followSslRedirects(false).build().newCall(request).execute()) {
                    collectSetCookies(response.headers("set-cookie"), collected);
                    referer = location;
                    location = response.header("location");
                }
            }
            String renewedSession = collected.get("JSESSIONID");
            String renewedLogin = collected.get("COOKIE_LOGIN_USER");
            if (renewedSession == null || renewedSession.isBlank()) return secret; // 没拿到新会话：维持旧凭证

            JSONObject updated = new JSONObject()
                    .put("cookie", joinCookiePairs(collected))
                    .put("Cookie", joinCookiePairs(collected))
                    .put("last_renew_at", System.currentTimeMillis());
            CloudAccountStore.mergeProviderSecret("tianyi", updated);
            return CloudAccountStore.firstSecretForProvider("tianyi");
        } catch (Exception error) {
            return secret; // 续期失败不阻断播放
        }
    }

    private static void parseCookiePairs(String cookie, Map<String, String> target) {
        for (String pair : String.valueOf(cookie).split(";")) {
            int idx = pair.indexOf('=');
            if (idx <= 0) continue;
            String name = pair.substring(0, idx).trim();
            String value = pair.substring(idx + 1).trim();
            if (!name.isEmpty() && !value.isEmpty()) target.put(name, value);
        }
    }

    private static void collectSetCookies(java.util.List<String> setCookies, Map<String, String> target) {
        if (setCookies == null) return;
        for (String header : setCookies) {
            String pair = String.valueOf(header).split(";", 2)[0];
            int idx = pair.indexOf('=');
            if (idx <= 0) continue;
            String name = pair.substring(0, idx).trim();
            String value = pair.substring(idx + 1).trim();
            if (!name.isEmpty() && !value.isEmpty()) target.put(name, value);
        }
    }

    private static String joinCookiePairs(Map<String, String> pairs) {
        StringBuilder builder = new StringBuilder();
        for (Map.Entry<String, String> entry : pairs.entrySet()) {
            if (builder.length() > 0) builder.append("; ");
            builder.append(entry.getKey()).append('=').append(entry.getValue());
        }
        return builder.toString();
    }

    private static String first(JSONObject object, String... keys) {
        for (String key : keys) {
            String value = object.optString(key).trim();
            if (!value.isEmpty()) return value;
        }
        return "";
    }
}
