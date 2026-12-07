# 2026-12-06 FastSiteUrl 探活缓存

## 问题
4K 系列站点 spider 在每次 search/detail/play 前都跑 FastSiteUrl 竞速探活
（对候选镜像逐个探测，单站 0.4~3.5 秒），详情页点开慢的主要延迟来源。

## 改动
- 新增 `runtime/cat-fast-url-cache.mjs`：把 bundle 里的竞速函数包一层 10 分钟
  TTL 结果缓存（键 = 去尾斜杠的候选镜像列表）。命中直接返回上次选中的镜像；
  探测失败（返回空）不缓存，下次照常竞速。
- `runtime/cat-instrument.mjs` 注册该补丁；锚点按结构匹配，匹配不到原样返回。

## 验证
- `node --test tools/*.test.mjs` 63/0（新增 3 个用例：缓存命中/失败不缓存/不重复注入）。
- 镜像内 md5 与本地一致。

## 同轮 App 侧改动（HAP 已装机）
- `HttpService`：`probePlayback/probePlaybackDeep` 支持 extraHeaders；
  新增 `parseHeaderFields()` 把 mpv 风格 "Referer: x, User-Agent: y" 拆成请求头。
- 回前台探针 `probeForegroundPlaybackUrl` 与换线探测 `PlaybackFailover.findRoute`
  探活带上与 mpv 相同的防盗链头——此前裸 GET 网盘直链被 CDN 403 误判"已过期"。
- 换线路 `selectPlayGroupAndPlay`：剧集跨线路按归一化名称+序号对位匹配
  （原来只比原文，跨源名稍有差异就跳回第一集）；命中同一集时带当前进度续播
  （原来写死 playEpisode(target, 0) 从片头重播）。
