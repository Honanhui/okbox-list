// cat 的网盘代理默认开 16~32 条并发分片（proxyThread），夸克/UC 在高峰期会掐连接：
// 日志里就是连续不断的 proxy.chunk.download.incomplete + chunk read timeout，
// 分片永远下不完，播放器取到的是 404/503 —— 表现就是"播一下停一下"。
//
// 这里把并发压到 6（可配），用更少的连接换取稳定性。分片大小不动，
// 因为 256KB 已经够小，再小只是增加请求数。
const ANCHOR = /proxyThread\(\)\{return [^}]{0,120}?\}/;
const DEFAULT_THREADS = 6;

export function patchCatProxyThreads(source, options = {}) {
  const raw = Number(options.threads || process.env.OKBOX_PROXY_THREADS || DEFAULT_THREADS);
  const threads = Math.max(2, Math.min(16, Number.isFinite(raw) ? Math.floor(raw) : DEFAULT_THREADS));
  if (!ANCHOR.test(source)) return { source, enabled: false, threads };
  const output = source.replace(ANCHOR, `proxyThread(){return ${threads}}`);
  return { source: output, enabled: output !== source, threads };
}
