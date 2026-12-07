# PATCH NOTES 2026-12-07 迅雷 Token 静默续期 client 配对修复

## 问题

迅雷账号扫码登录后数小时内授权失效，校验报
`迅雷授权已失效，请重新登录获取 Token：invalid refresh token（HTTP 400）`。

## 根因

扫码登录（`CloudProviderQrService.startThunder`）走的是迅雷**网页端 client**
`XW5SkOhLDjnOZP7J`（pan.xunlei.com 同款），签发的 refresh_token 归属网页端 client。
但后续两条链路与之错配：

1. `CloudTokenService.ensureThunderFresh` 硬编码**安卓 client**
   `Xp6vsxz_7IYVw2BB` + client_secret 去刷新——用安卓 client 刷网页端 token，
   迅雷返回 invalid_grant，反复错配触发风控把整族 token 吊销。
2. `CloudAccountValidator.thunderHeaders` 校验/刷新时 client_id 配对正确，
   但请求头混搭了安卓伪装 UA，指纹与扫码登录不一致，同样加重风控暴露。
3. 扫码保存只写了相对 `expires_in`，未写绝对 `access_expires_at`，
   静默续期的"临期才刷"判断失效，每次取凭证都会多余刷新一次。

## 修复（三处）

| 文件 | 改动 |
|---|---|
| `runtime/cloud/src/com/okbox/cloud/CloudTokenService.java` | `ensureThunderFresh` 改为按凭证内 `oauth_client_id` 配对刷新；仅安卓 client 追加 `client_secret`；请求头改用带 client 参数的 `thunderTokenHeaders(deviceId, clientId)` |
| `runtime/cloud/src/com/okbox/cloud/CloudAccountValidator.java` | `thunderHeaders(deviceId, core, clientId)` 新增网页端分支：client 为 `XW5SkOhLDjnOZP7J` 时使用与扫码登录完全一致的网页指纹（`Android TV` / `i.xunlei.com` Origin/Referer / x-sdk-version 8.1.4），不再混搭安卓 UA；`thunderTokenHeaders` 增加 client 重载，旧单参签名保留兼容 |
| `runtime/cloud/src/com/okbox/cloud/CloudProviderQrService.java` | `THUNDER_LOGIN_CLIENT` 改为包内可见供配对引用；`pollThunder` 保存时补写 `access_expires_at`（now + expires_in），添加后不再触发多余的立即刷新 |

天翼/夸克/UC 等其它网盘链路未改动。

## 验证

- `node --test tools/*.test.mjs`：63/63 通过
- javac 全量重编 `runtime/cloud/src` 通过

## 部署

1. `docker load -i honamhui-okbox-list-0.5-thunderfix.tar`（未压缩 OCI tar，镜像标签 `okbox-list:0.5`，版本号未变）
2. 重启容器
3. **删除旧迅雷账号并重新扫码添加**——被风控吊销的旧 token 无法恢复，必须取新凭证起点
4. 天翼账号不受影响，继续观察 72h 滑动续期
