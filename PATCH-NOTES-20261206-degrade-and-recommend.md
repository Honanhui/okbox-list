# 2026-12-06 第二轮：补丁失配不再拖垮运行时 + 推荐页恢复

## 现场

- 网关里配了 4 个 Cat 订阅，其中两个是自建：
  - `自创源`：`raw.githubusercontent.com/Honanhui/okbox-catvod/main/dist/index.js.md5`
  - `自制测试`：`github://.../Honanhui/OKbox-cat/dist/index.js.md5`
  这两个 bundle（"OKBOX CatVodOpen 0.2"）里**没有** `/proxy/:provider/:sessionId`
  这套结构，`instrumentCat` 四项补丁全部 false。
- 上一版"补丁未命中就拒绝启动"的硬失败，于是把这两个配置整体打成 502：
  搜索、详情、播放一起不可用。日志里 00:20–00:35 连续
  `cat补丁未命中（bundle 结构变化），拒绝以裸缓存模式启动`，`/api/state`
  里对应配置显示 `state=stale`。
- 9280 那份 bundle 仍能命中四项补丁（离线用同一文件验证
  `enabled=true, cache/direct/proxy=true`），`测试2` 配置的搜索正常。

## 改动

1. `runtime/cat-node-loader.mjs`：补丁重试 3 次后仍不命中**不再抛错**，
   改为 warn + 降级启动（cat 原生代理/缓存模式，无直连）。理由：没有直连
   只是慢/可能断流，拒绝启动则是整条链路 502，后者严重得多。
2. App `Index.ets`：恢复"没有详情 ID 的卡片按标题跨源解析"。
   推荐位（豆瓣首页 `msearch:xxx`、纯标题片单）本来就不带可播详情 ID，
   2026-12-05 去掉服务端择优时把这条分支一起删了，导致点进去报
   "该首页条目没有详情 ID"。现在只对**卡片本身没有可用 ID**的情况走
   `PlaybackFailover.find`（跨源按标题找同片），有 ID 的卡片仍只解析自己的源。
3. `VideoSourceService.hasUsableDetailId` 改为 public，供上面判断复用。

## 验证

- `node --test tools/*.test.mjs` → 54 通过 / 0 失败（`check-cat-reset` 断言
  改为"重试后降级启动、不得再抛补丁未命中"）。
- 真机 HAP 已编译装机。

## 站点侧证据（虎斑|4K 搜不到）

- 网关侧对 `虎斑|4K` search 返回 502，上游信息是
  `Request failed with status code 404`。
- 该 spider 的默认站点是 `http://103.217.192.130:16969`，直接访问
  `/index.php/vod/search.html?wd=...`、`/vodsearch/...` 均 15 秒超时。
- 同批其他源同一关键词正常：木偶|4K 2 条、多多|4K 1 条、玩偶|4K 2 条、
  花卷|4K 2 条、观影|4K 25 条。因此这是**该站点/spider 版本**的问题，
  与 App 搜索逻辑无关。
