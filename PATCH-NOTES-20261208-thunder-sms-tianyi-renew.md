# PATCH NOTES 2026-12-08 迅雷短信登录 + 天翼高频滑动续期

## 背景

天翼/迅雷账号再次失效（迅雷 12-07 16:19 refresh 400；天翼 Cookie 约 19h 判死），
而 FlyMV 昨天登录的天翼今天仍有效。对照订阅源生态（饭太硬/肥猫/王二小实际都指向
cat 蜘蛛体系，`wexfnw` 即肥猫内部名）确认其机制：

- **迅雷**：只有短信验证码登录（无扫码、无账密），全安卓 client
  （25.0.6.30/513006）端到端一致：sendsms(1000003) → smslogin(1000004)
  → sessionID 换 `v1/auth/signin/token`；每次请求前临期 5 分钟自动 refresh。
- **天翼**：每次使用时 Cookie 校验失败立即走 refreshCookie 链滑动续期（等效高频）。

我们此前迅雷走网页端扫码 + 混搭指纹，天翼 72h 才续一次——都不如 cat 稳。

## 修复

### 迅雷：短信验证码登录两步（后台 UI，扫码保留）

| 文件 | 改动 |
|---|---|
| `CloudAccountValidator.java` | 新增 `thunderSmsSend`（1000003 发码，设备指纹持久化）/ `thunderSmsSubmit`（1000004 验证码登录 → sessionID 换 signin token → saveThunderToken）；全程安卓 client 同指纹；id 为空时按 provider 级会话处理，登录成功经 `saveOAuth` 自动建号 |
| `Worker.java` | 分发新增 `thunder-sms-send` / `thunder-sms-submit` |
| `server.js` | LAN 动作白名单放行两个新动作（内部仍只在本机 worker 执行） |
| `public/index.html` | 账号弹窗新增"短信验证码登录"按钮 + 弹窗（手机号/验证码两步，60s 重发倒计时）；迅雷"重新登录"不再强制扫码，扫码/短信二选一 |

### 天翼：续期间隔 72h → 6h

`CloudTokenService.TIANIY_RENEW_INTERVAL` 默认 6 小时（`OKBOX_TIANIYI_RENEW_HOURS`
可覆盖）。实测会话约 19h 失效，72h 根本等不到滑动续期；6h 贴近高频滑动又避免
每次请求都打续期链。

### 迅雷：账密手动登录下线（补充）

实测手动填账号/密码保存后登录检查必被风控拒绝（cat 生态同样只做短信登录）。
`CloudAccountStore` 中 thunder Provider 改为 `qr` 模式、移除账密字段：手动凭据
不再显示账号/密码；`CloudAccountValidator.login` 对无 token 的迅雷账号直接
提示"请使用扫码登录或短信验证码登录"；失效提示文案同步更新。

## 验证

- javac 全量重编通过；`node --test tools/*.test.mjs` 63/63 通过

## 部署

1. `docker load -i honamhui-okbox-list-0.5-smsrenew.tar`（镜像标签 `okbox-list:0.5`，版本号未变）
2. 重启容器
3. 删除旧迅雷账号 → 后台"添加账号"选迅雷 → **短信验证码登录**（或继续扫码）
4. 天翼账号重新扫码添加一次（拿新会话起点，之后每 6h 自动滑动续期）
