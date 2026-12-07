# 2026-12-06 直连下发放宽 + 播放器携带请求头

## 背景

真机（192.168.1.15）与 FantaPlayer 同机同源对比：FantaPlayer 直连网盘 CDN 能播，
OKBOX 一直"取流中断"。根因不是源失效，而是直连判定过严 —— 百度/夸克 CDN 校验
`Referer`/`User-Agent`，网关用 `confirmHeaderless`（裸探）复验必然 403，于是每次
都回落 `/api/media` 代理，又踩回 cat 缓存层的老问题。

## 改动（②网关）

1. `runtime/cat-direct-link.mjs`
   - 新增 `toHeaderFields(headers)`：把请求头拼成 mpv `http-header-fields`
     字符串（`Referer: x, User-Agent: y`）。只保留 `user-agent / referer / origin`
     三个 —— `accept` 一类头的值里常含逗号，会破坏 mpv 的列表分隔；值里出现
     换行或逗号直接丢弃。cookie、authorization 永不下发。
   - `createDirectLinkResolver`：去掉 `confirmHeaderless` 硬门槛，改为
     "带上播放器将要带的头，Range 探到 200/206 就下发"，返回值增加 `headerFields`。
   - `confirmHeaderless` 保留导出（兼容老测试/调用方），不再参与判定。
2. `server.js`（`bridgeTvboxRuntimePlayer`）
   - `/proxy/...` 直连分支：结果里带 `headerFields`，不再回传原始 `headers` 对象。
   - 绝对地址直连分支：同样只做"带安全头探活"，通过即下发 `headerFields`。

## 改动（③App）

1. `mpv_napi.cpp`：`Play()` 增加第 6 个参数 `headerFields`，存进
   `g_state.httpHeaderFields`；`StartPlayerLocked()` 在 `loadfile` 前
   `SetOptionLocked("http-header-fields", ...)`，每次装载都写（含空串）避免上一集的
   Referer 串到下一个源。
2. `MpvPlayerService.ets`：`MpvPlayerNative.play()` 增加可选 `headerFields`。
3. `VideoModel.ets` / `VideoSourceService.ets`：`PlaybackResult.headerFields`，
   从播放响应 JSON 的 `headerFields` 字段读取。
4. `Index.ets`：保存 `playbackHeaderFields`，在 `mpv.play(...)` 传入；换集原地切换
   （`switchMpvRouteInPlace`）同步更新；所有重置点清空。

## 验证

- `node --test tools/*.test.mjs` → 54 通过 / 0 失败（新增"只认带 Referer 的请求"用例）。
- 真机 HAP 已编译装机。

## 部署

```
docker load -i honamhui-okbox-list-0.5-catreset.tar
docker compose up -d
```

起来后 `GET /api/health` 的 `build` 应为 `2026-12-06-direct`；播放一次，
日志里应出现 `直连下发`，且不再频繁出现 `/api/media` 404 / `ENOENT vod_cache`。
