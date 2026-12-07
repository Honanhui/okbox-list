# 2026-12-06 播放兜底改为 /r 自包含透传（无令牌）

## 真机日志定性（hilog）
- 玩偶|4K 夸克原画：mpv 打开 `/api/media?token=…`（壳内含 `/proxy/quark/<uuid>?pst=…`）→ 404「播放地址已过期」→ END_FILE reason=4 → App 显示"取流中断"并重试同一 URL → 循环。
- 网关日志同时段：`直连未命中`（夸克 pst 探活失败）→ 回退令牌壳；而 `playback-end` 触发的运行时重置杀掉了 child 会话，壳内会话失效即 404。
- 百度原画每次成功：直链探活通过，不经过任何会话。
- mpv `http headers applied` 正常，直连链路本身可用。

## 改动（server.js）
1. 新增 `GET /r/<rid>/…` 公网透传（`handleCatRuntimeProxy`）：把播放器请求原样转发到 cat loader（127.0.0.1:9988），带 Range；404/5xx 按"分片未落盘"重试 8 秒，期间先试 pst 直连兜底，再回 503+Retry-After（与 /api/media 同策略）。
2. `bridgeTvboxRuntimePlayer` 最终兜底分类：
   - cat 运行时 `/r/<rid>/…` 地址 → 直接下发公网透传地址，**不再包 /api/media 令牌壳**。/r 地址自包含（pst 带真实网盘地址）、无令牌、child 重启后 loader 自动路由新端口，地址永不失效。
   - 其它地址（HLS、普通代理源）→ 继续走令牌壳，行为不变。

## 意义
- 播放地址不再随运行时重置/网关重启失效，从机制上消除"取流中断→恢复→再中断"循环。
- 直链（手机⇄CDN）仍是第一优先级；透传（手机⇄NAS⇄CDN）是稳定兜底。

## 验证
- `node --check server.js` 通过；`node --test tools/*.test.mjs` 60/0。
- 镜像内 server.js md5 与本地一致（30fd3652…）。
