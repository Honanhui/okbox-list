# 2026-12-06 第三轮：AJAX 搜索站兜底（虎斑|4K《嫁金钗》现场）

## 现场还原

- 虎斑|4K 搜"嫁金钗" → 网关 502，上游 `Request failed with status code 404`；
  搜"嫁金" → 正常 4 条。同一 spider、同一站点，只差关键词。
- 真机 netstat 抓包 + 直接探测定位到 spider 实际解析的站点：
  `http://103.40.14.172:16968`（MAC-cms DYXS2 模板，标题自称"随机接口纯自用"）。
- 该站搜索结果页 `/index.php/vod/search/page/1/wd/嫁金钗.html` 是 **AJAX 空壳**
  （9KB HTML、0 条结果、真实列表由前端再拉 `/index.php/ajax/suggest`）。
- spider 的 search 逻辑：依次试 3 个 HTML 路径，全部 0 条/报错就抛最后一个错。
  于是 pattern1 空壳（0 条）→ pattern2 `/vodsearch/...` 404 → 整场 502。
- 决定性验证：`/index.php/ajax/suggest?mid=1&wd=嫁金钗&ac=detail&limit=20`
  返回 `total=2`，含 **嫁金钗（臻彩）**；详情页
  `/index.php/vod/detail/id/502790.html` 200、63KB 完整。
- FantaPlayer 能搜到，因为它的 spider 走 suggest 接口；我们订阅里的 spider
  版本只认 HTML 页面。

## 修复

新增 `runtime/cat-search-fallback.mjs`（`patchCatSearchFallback`）：
把 nd0 工厂 search 的取结果段包一层——

1. HTML 搜索正常且有结果 → 原样（不变）；
2. 抛错或 0 条 → 追加请求 `<siteUrl>/index.php/ajax/suggest?mid=1&wd=…&ac=detail&limit=20`，
   JSON list 映射为 vod 条目（详情 id 构造成 MAC 标准详情路径，
   pic 去掉防盗链 `@Referer…@User-Agent` 后缀）；
3. suggest 也拿不到 → 维持原行为。

锚点按结构匹配（混淆变量名每版都变），匹配不到原样返回；已注入标记
`__okboxSug` 防重复。`instrumentCat` 返回值增加 `searchPatched`，
loader 日志追加 `search=true/false`。

## 验证

- `node --test tools/*.test.mjs` → 58 通过 / 0 失败
  （新增 `check-cat-search-fallback.test.mjs`，含从真实 bundle 摘录的
  结构锚点回归用例）。
- 镜像内文件已确认包含补丁。

## 部署

`docker load -i honamhui-okbox-list-0.5-catreset.tar` → `docker compose up -d`。
起来后搜"嫁金钗"，虎斑|4K 应能返回 2 条；日志 `cat补丁 … search=true`。
