# 2026-12-06 第四轮：直连建档漏掉成员表达式 builder（木偶/虎斑取流中断根因）

## 现场证据（真机播放 09:04:40–09:05:30）

```
cat  POST /spider/muou/3/play 200（正常）
cat  GET  /spider/muou/3/__okbox/direct/<uuid> → 404（1-4ms，两次播放都一样）
server GET /api/media 404「播放地址已过期」（穿插 206 成功响应）
```

补丁日志 `direct=true`，路由也注册了，但直连接口查表 404——**全局直链表里没有这条 uuid**。

## 根因

bundle 里有两处 /proxy 地址拼接：

1. `` `${c}/proxy/${t}/${d}` `` —— 纯标识符，旧锚点能命中，已建档；
2. `` `${o}/proxy/${this.id}/${c}` `` —— **provider 是成员表达式 `this.id`**，
   旧锚点 `[A-Za-z_$][\w$]*` 匹配不到点号，建档被悄悄跳过。

木偶（muou）这类 spider 用的是第 2 个类。于是：播放正常返回代理地址 →
网关去直连接口取真实 CDN 地址 → 查表 404 → 回落 `/api/media` →
直连判定"看似生效"实际从未下发。这解释了"去掉择优源后越弄越不正常"：
以前纯代理模式至少能播，直连改造后这批站点反复在"直连失败→回落→令牌/缓存
链路"之间横跳。

## 修复（`runtime/cat-direct-link.mjs`）

- 标识符允许 `a.b.c` 成员表达式（`this.id`/`this.sessions`），锚点改 `g` 标志
  + `matchAll`/`replace(fn)`，**两处 builder 全部建档**；
- provider 改取地址模板里的变量（`this.id` / 局部变量），不再取
  `entry.provider`（两个类的 entry 都不一定有这个字段）。

## 验证

- `node --test tools/*.test.mjs` → **59 通过 / 0 失败**
  （新增"成员表达式 builder（this.id）也要建档"回归用例，含真实类形态）。
- 真实 bundle 副本离线验证：`enabled=true`，建档点 **2**，
  `provider:this.id` 命中。
- 镜像内文件 md5 与本地一致。

## 部署

`docker load -i honamhui-okbox-list-0.5-catreset.tar` → `docker compose up -d`。
播放木偶/虎斑"嫁金钗"，日志应出现 `直连下发 {host: 网盘CDN域名}`，
不再出现 `/spider/.../__okbox/direct/... 404`。
