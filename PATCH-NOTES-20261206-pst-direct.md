# 2026-12-06 直连改为 pst 解码（不再依赖子进程查表）

## 现场证据（诊断日志版镜像 10:27 部署后）
- `[okbox-direct] miss size=0` 反复出现，`table init` 从未打印——子进程内的全局直链表从未命中。
- 同时 `直连下发` 成功（绝对地址分支，不经过表）；miss 的都是 `/proxy/<provider>/<uuid>` 形态的旧会话重试。
- 关键发现：播放 URL 自带 `?pst=<base64url>`，解码即 `{url, headers, threads, …}`——与子进程内存表同源，但随 URL 走。

## 改动
- `runtime/cat-direct-link.mjs`：新增 `decodePst()`；`createDirectLinkResolver` 优先从 play URL 的 `pst` 直接解码真实网盘地址 + 头，带安全头 Range 探活通过即下发。`/__okbox/direct` 查表降级为无 pst 时的兜底。
- 意义：不再受子进程重启（playback-end 定向重置、僵尸熔断）导致表清空的影响；任何带 pst 的 /proxy 地址都能直连。
- `tools/check-cat-direct-link.test.mjs`：新增 pst 解码用例 + 无 pst 回退查表用例。

## 验证
- `node --test tools/*.test.mjs`：60/0。
- 镜像内 `cat-direct-link.mjs` md5 与本地一致（c21c34aa…）。
