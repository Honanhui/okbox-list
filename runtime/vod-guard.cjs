// cat 取块逻辑的缺失分片护栏。
//
// 现场（2026-12-05 23:38）：4K 网盘源播放时，vod_cache 里的临时分片 .dl 被清掉，
// cat 的取块逻辑只会对着缺失路径无限 open，每 0.3 秒一条 ENOENT、永不退出：
//   - 请求永远不结束 → 客户端侧就是反复"取流中断"；
//   - 日志 ring 被刷爆，真实请求记录全被挤掉，事后无法排查。
//
// 这里给同一路径的 ENOENT 加硬上限：窗口内 3 次即抛出致命错误，让本轮取流
// 尽快失败，交给上层的重新解析 / 换线路接管，而不是原地空转。
// 只拦 vod_cache 路径，其它文件读取行为完全不变。
const fs = require('fs');

const original = fs.promises.open;
const LIMIT = 3;
const WINDOW_MS = 30000;
const hits = new Map();

fs.promises.open = async function guardedOpen(target, ...rest) {
  try {
    return await original.call(this, target, ...rest);
  } catch (error) {
    const file = String(target);
    if (!error || error.code !== 'ENOENT' || file.indexOf('vod_cache') < 0) throw error;
    const now = Date.now();
    const state = hits.get(file) || { count: 0, since: now };
    if (now - state.since > WINDOW_MS) {
      state.count = 0;
      state.since = now;
    }
    state.count += 1;
    hits.set(file, state);
    if (state.count >= LIMIT) {
      hits.delete(file);
      const fatal = new Error('vod_cache 分片缺失，已中止本轮取流（避免无限重试）: ' + file);
      fatal.code = 'OKBOX_VOD_MISSING';
      throw fatal;
    }
    throw error;
  }
};
