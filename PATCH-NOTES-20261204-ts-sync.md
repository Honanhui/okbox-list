# 网关补丁：TS 分片同步头判定（版本号未动）

**版本：0.5 不变；`VERSION="0.5"`、`BUILD="2026-12-01-parse"` 已回退为原值。**
如需在后台区分这份构建，不要改代码里的版本号，部署时给容器加环境变量即可：
`BUILD_TAG=2026-12-04-ts-sync`（`server.js` 的 `BUILD` 本来就支持这个覆盖）。

## 问题现象
OKbox 设置「跳过片头 96s」，实际从 103.1~103.5s 起播（1:43），重复 exact seek 三次落点一致。
与影片内嵌广告无关。

## 根因
`runtime/player-page.mjs` 的 `streamTsMedia()` 剥分片前缀时只检查 `i`、`i+188`、`i+376`
三个字节是否为 `0x47` 就认定 TS 起点。前缀里出现符合该间隔的偶然字节就会切错偏移，
整个分片错位：ffmpeg 侧 `mpegts: Packet corrupt` / `hls: Packet corrupt` 刷屏，PES 长度不符、
dts 乱跳；播放器侧索引打洞，seek 只能落到目标之后的下一个关键帧（实测可用落点 85.5 / 91.1 / 103.2，
91.1 与 103.2 之间 12s 无索引点，96s 正落在洞里）。

## 改动（仅 `runtime/player-page.mjs`）
1. 新增导出 `tsSyncOffset(buffer)`：必须连续 12 个 188 步长的 `0x47` 才算真 TS 起点
   （数据不足时按可用包数判定；无法判定返回 -1，走原样透传）。
2. `streamTsMedia()` 按 188 整包下发：只写完整包，末尾残包丢弃；
   `content-length` 与「上游长度 − start」按 188 向下取整，声明长度与实发字节严格相等。
3. 识别不出 TS 时保持原透传行为，不影响 mp4 / 直链。

## 验证
- 伪同步点：干净流→0；37 字节前缀→37；伪造三点同步→跳过并命中真实起点 700；短数据→-1
- 流式：23 字节前缀 + 40 包 + 50 字节残包 → `content-length=7520(=188×40)`，实发 7520 字节，
  逐包 0x47 对齐，残包已裁；无 content-length 时不下发该头
- `node --check` 两个文件通过

## 部署
镜像标签沿用 `honamhui/okbox-list:0.5`（与现网同名，不新增版本号）：
```bash
docker load -i okbox-list-0.5-tsfix.tar
docker compose -f docker-compose.yml up -d      # image 仍是 honamhui/okbox-list:0.5
curl -s http://127.0.0.1:9978/api/health        # version 仍为 0.5
```
数据卷 `okbox-list-data` 不动，配置 / 订阅 / 云盘账号全部保留。

## 回滚
现网旧镜像在 NAS 上仍以镜像 ID 存在，`docker tag <旧ID> honamhui/okbox-list:0.5` 后
`up -d` 即可回到补丁前；本机保留的旧镜像 ID：`sha256:3104cf5d3e2727faa8b5c643f59ab6af8c390466e4450fb43b12c72777fa7e8b`。
