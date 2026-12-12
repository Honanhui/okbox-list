# 2026-12-10 夸克直连 Cookie 探活修复

## 现场与根因

2026-12-10 上午 小虎斑源夸克原画/极速反复「取流中断」：

- 网关日志确认夸克播放一直走 `/api/media` 代理（无直连下发记录），同一运行时的百度线路直连下发正常（`appall01.baidupcs.com`）。
- 直接原因：`resolveCatDirectLink`（/proxy 直连解析）只用 `pickPlayHeaders`（UA/Referer 等，无 Cookie）做 Range 探活，夸克 CDN 校验 Cookie → 探活 403 → 静默回落代理。
- 2026-12-06 已在 server.js 非代理分支修过同样问题（withCookie 兜底），但 `/proxy` 分支漏了。
- 叠加因素：设备 WiFi 链路抖动（2300007/2300028、server-offline 反复出现）放大了代理单连接断流的影响；夸克子进程偶发「夸克播放地址为空」属上游侧问题，本轮未处理。

## 修改

`runtime/cat-direct-link.mjs`：

1. 新增 `withCookieFrom(headers)`：从 cat 返回的原始头里取 Cookie 备用。
2. pst 分支：裸头探活失败后，带 Cookie 重探一次；通过则 `{url, headers(含cookie), headerFields(含cookie)}` 下发。
3. `/__okbox/direct` 表分支：同样加 Cookie 重探兜底。

Cookie 仅随播放地址进入 mpv 的 `http-header-fields`，不出网关、不落盘，与 12-06 非代理分支行为一致。

## 生效链路

夸克直连命中后，播放地址变为网盘 CDN 直链 → App 端 `StreamCacheServer.suitable()` 判定为可缓存直链 → 走本地 16/6 并发分片缓存（FantaPlayer 模式），单段失败自动重下，对上游断流免疫。

## 验证

- `node --test tools/*.test.mjs`：63/63 通过。
- 待装机验证：小虎斑源夸克原画起播后网关日志应出现 `直连下发 host=*.quark.cn`（或 pds.quark.cn），App 日志出现 `stream-cache open ... host=...quark.cn`。

## 2026-12-10 遗留项修复
- media-forward.mjs：客户端背压（WiFi 瞬断不读数据）等待 drain 期间停用空闲看门狗，不再误杀上游；上游真卡死（read 挂起）时看门狗照常触发。
- cat-node-loader.mjs：识别 "OKBOX CatVodOpen" 架构源（自建 OKbox-cat），该架构播放直接返回 CDN 直链+Cookie/UA header，无需 cat 补丁，跳过重试并改记 info 日志，不再误报 "补丁未命中降级"。
