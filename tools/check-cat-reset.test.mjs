import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// cat 运行时「干净实例」这条链路的防回归检查。
// 2026-12-05 现场：vod_cache 里的僵尸下载任务把运行时长驻拖死，
// 导致 App 反复「取流中断」。这组断言保证三个环节不会被后续重构悄悄拆掉：
//   1. loader 能停子进程 + 清 vod_cache + 重新预热；
//   2. loader 有僵尸熔断，且不会在活跃取流时动手；
//   3. 网关有播放结束信号与空闲重置两个触发点。

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const loader = fs.readFileSync(path.join(root, 'runtime', 'cat-node-loader.mjs'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

test('loader resets a runtime by stopping it, wiping vod_cache and pre-warming', () => {
  assert.match(loader, /async function resetRuntime\(runtime,reason\)/);
  assert.match(loader, /await stop\(runtime\)/);
  assert.match(loader, /fs\.rm\(runtime\.path\+'\/vod_cache'/);
  assert.match(loader, /start\(runtime\)/);
  assert.match(loader, /await ready\(runtime\)/);
  assert.match(loader, /'\/__okbox\/reset'/);
});

test('zombie watchdog trips on ENOENT storm but waits for active requests', () => {
  assert.match(loader, /ZOMBIE_WINDOW_MS=60000,ZOMBIE_LIMIT=40/);
  assert.match(loader, /line\.includes\('ENOENT'\)&&line\.includes\('vod_cache'\)/);
  assert.match(loader, /runtime\.zombiePending=true/);
  assert.match(loader, /zombiePending\)\{runtime\.zombiePending=false;void resetRuntime/);
  assert.match(loader, /ZOMBIE_COOLDOWN_MS=5\*60\*1000/);
});

test('gateway triggers a reset from playback lifecycle without admin token', () => {
  assert.match(server, /pathname === "\/__okbox\/playback-end"/);
  // 只重置本次播放真正用到的运行时：全量重置会把其它会话一起打断。
  assert.match(server, /scheduleCatReset\('client-stop', 15000, lastCatRuntimeId\)/);
  assert.match(server, /noteMediaStart\(\);\s*\n\s*res\.on\('close', noteMediaEnd\)/);
  assert.match(server, /function scheduleCatReset\(reason, delayMs, runtimeId\)/);
  assert.match(server, /OKBOX_CAT_IDLE_RESET_MIN/);
  // 空闲重置期间来了新取流必须取消定时器，否则会掐断刚开始的播放。
  assert.match(server, /function noteMediaStart\(\)[\s\S]*?clearTimeout\(mediaIdleTimer\)/);
});

test('a runtime is never reset while it still has live streams', () => {
  assert.match(loader, /if\(\(runtime\.active\|\|0\)>0\)\{/);
  assert.match(loader, /跳过重置：仍有活跃取流/);
  // 只有僵尸熔断需要"等空了再清"，普通播放结束信号遇在播直接放弃。
  assert.match(loader, /if\(reason\.indexOf\('zombie'\)>=0\)runtime\.zombiePending=true/);
});

test('cat child relaxes outbound TLS because community sources ship expired certs', () => {
  assert.match(loader, /OKBOX_CAT_STRICT_TLS/);
  assert.match(loader, /NODE_TLS_REJECT_UNAUTHORIZED:strictTls\?'1':'0'/);
});

test('an unpatched bundle is retried, then started in degraded mode', () => {
  // 补丁没命中先重试 3 次；仍不命中也不能让整个运行时起不来
  // （否则搜索/详情/播放会一起 502，比"没有直连"严重得多）。
  // 现在降级启动并打 warn，等 bundle 恢复熟悉结构后自动重新启用直连。
  assert.match(loader, /for\(let attempt=0;attempt<3&&!patched\.enabled/);
  assert.match(loader, /降级为原生模式/);
  assert.doesNotMatch(loader, /throw new Error\('cat补丁未命中/);
});
