# 2026-12-05 cat 运行时「干净实例」+ 僵尸熔断自愈

## 问题

真机反复出现「取流中断 / 片源多次中断」，网关现场（22:20~22:32）表现为：

- 之前被中途掐断的下载任务，临时分片 `vod_cache/<id>/req-*.dl` 已被删除，
  cat 的取块逻辑仍每 0.3 秒 `open` 一次并 `ENOENT`，永不退出；
- 日志 ring 被这条僵尸循环刷爆（2000 条几乎全是它），真实请求记录被挤掉；
- 运行时进程还活着（`uptimeMs` 一直增长），但已卡死：`POST /api/spider`
  连搜索都返回 502 / 上游 404，播放自然全部断流。

TVBox 不会有这个现象，因为它把 spider / 网盘代理 / vod_cache 全跑在手机进程里，
退出播放或杀进程即清空。我们的 cat 跑在 NAS 上长驻，僵尸会跨会话累积，
必须显式清理。

## 改动

### 1. `runtime/cat-node-loader.mjs`：重置能力 + 僵尸熔断

- 新增 `resetRuntime(runtime, reason)`：`stop()` 停子进程（SIGTERM，3 秒后 SIGKILL）
  → 清 `initialized` → 删 `vod_cache` → `start()` 重新拉起 → `ready()` 预热到 `/config`
  就绪。等价于 TVBox 的「杀进程重开、下次是干净实例」。
- 新增 HTTP 入口 `POST /__okbox/reset`，body `{"id": "...", "reason": "..."}`；
  省略 `id` 表示重置全部运行时。
- 新增僵尸看门狗：同一运行时 60 秒内出现 40 条 `vod_cache` ENOENT，判定卡死，
  自动重置；5 分钟冷却，避免和真正的坏源互相刷。
- 熔断带活跃请求保护：该运行时还有活跃取流时只打 `zombiePending` 标记，
  等最后一个请求 `close` 后才真正重置，不会把正在正常播放的片源一起掐断。

### 2. `server.js`：按播放事件触发清理

- 所有 `/api/media` 取流请求纳入 `mediaInFlight` 计数。
- 取流全部结束后连续 `OKBOX_CAT_IDLE_RESET_MIN`（默认 15 分钟）无新请求
  → `POST /__okbox/reset`，清僵尸 + 清缓存 + 预热。
- 新增 `POST /__okbox/playback-end`（App 退出播放时调用，无需管理令牌）：
  15 秒后重置。切集/换线会紧接着发新的取流请求，`noteMediaStart` 会取消这次重置，
  所以不会把马上要用的实例打掉。
- 环境变量：`OKBOX_CAT_IDLE_RESET_MIN`（最小 1 分钟）。

### 2b. 第二轮修正（首次上线当晚暴露的问题）

上线后实测发现三个必须回退/收口的设计缺陷：

1. **全量重置太狠**：`playback-end` 原来不打 id，等于把 4 个运行时一起杀掉预热，
   实测 fetch 超时（>30 秒），且会把别的会话一起打断。
   现在按站点记录所属运行时（`rememberCatRuntime`，从 `.../r/<24hex>` 里取），
   播放结束只重置那一个；空闲兜底仍然是全量。
2. **在播时绝不重置**：`resetRuntime` 开头加活跃取流守卫，`runtime.active>0`
   直接跳过并只打日志。这是比调用方判断更可靠的最后一道闸——重置=杀子进程，
   一旦误判就是当场断流。
3. **社区源证书过期**：实测 `搜索|百度` 搜索直接 502 `certificate has expired`，
   整站不可用。cat 子进程现在默认放开出站 TLS 校验
   （`NODE_TLS_REJECT_UNAUTHORIZED=0`，仅子进程，网关自身仍严格），
   需要恢复严格校验时设 `OKBOX_CAT_STRICT_TLS=1`。

### 3. 与「后台切回前台」的兼容（为什么是 15 分钟）

重置会让运行时里的 `proxy/<uuid>` 段失效（该 uuid 只存在于 cat 子进程内存），
所以"暂停很久 → 回前台继续播"必须防止用户先撞 404。链路是这样对齐的：

- App 在后台 ≥10 分钟回前台时，会先探活旧地址（`FOREGROUND_PROBE_BACKGROUND_MS`）；
  判死就按原位置重载并压停，用户按播放拿到的已是新地址。
- 网关空闲阈值取 15 分钟，晚于 App 的 10 分钟探活；探活本身会打一次 `/api/media`，
  把空闲计时推后，等于"用户在场就不重置"。
- 后台正在播放时一直有取流，永远不会触发重置。

## 部署

替换 `server.js` 与 `runtime/cat-node-loader.mjs` 后重建容器即可，
无新增挂载。已有的 `/data/media-token.secret`、`/data/cat-runtime` 保持不动。

## 验证

`tools/check-*.test.mjs` 共 18 个文件全部 0 失败。
