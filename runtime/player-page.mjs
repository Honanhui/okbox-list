// A bounded HTTP adapter for "需要网页解析" playback results (parse:1 / jx:1).
// Never evaluate third-party JavaScript：只做 HTTP 抓取 + 静态文本提取。
//
// 适配器来自 runtime/parse-services.mjs 的解析表：
//   hhjx —— window.__HHJX_BOOTSTRAP__ + /api/parse（历史协议，行为保持不变）
//   json —— 通用解析接口：?url=<媒体页>，响应取 url/playUrl/data.url
//   page —— 通用页面提取：从 HTML/内联脚本里提取 .m3u8/.mp4/.mkv/.flv
import { servicesForHost, genericServices } from './parse-services.mjs';

const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MEDIA_PATTERN = /https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4|mkv|flv)(?:\?[^\s"'<>\\]*)?/i;

function asUrl(value, base) {
  try { return new URL(value, base); } catch { return null; }
}

function firstMedia(text) {
  const match = String(text || '').match(MEDIA_PATTERN);
  return match ? match[0].replace(/&amp;/g, '&') : '';
}

async function readBounded(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('解析页面过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchPage(url, fetcher, headers) {
  const response = await fetcher(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`解析页 HTTP ${response.status}`);
  const html = await readBounded(response, MAX_PAGE_BYTES);
  return { html, finalUrl: response.url || url };
}

// —— hhjx：原有协议，改为接受已抓好的页面，避免重复请求 ——
async function hhjxResolve(pageUrl, html, fetcher, headers) {
  const match = html.match(/window\.__HHJX_BOOTSTRAP__\s*=\s*(\{[^<]+\});\s*<\/script>/);
  if (!match) throw new Error('播放解析页协议已变化，未取得初始化参数');
  const boot = JSON.parse(match[1]);
  if (!boot.url || !boot.t || !boot.key) throw new Error('播放解析页参数不完整');
  const request = { url: boot.url, t: boot.t, key: boot.key, client_fallback: false };
  if (boot.act === 99) request.act = 99;
  const parsed = await fetcher(new URL('/api/parse', pageUrl).href, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', referer: pageUrl },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(20000)
  });
  if (!parsed.ok) throw new Error(`媒体解析接口 HTTP ${parsed.status}`);
  const data = await parsed.json();
  if (data.code !== 200 || !data.url || data.ext === 'youku') throw new Error('解析服务未返回可直接播放的媒体地址');
  const media = asUrl(data.url, pageUrl);
  if (!media || !['http:', 'https:'].includes(media.protocol)) throw new Error('解析服务返回无效媒体协议');
  return { url: media.href, referer: pageUrl, transform: 'hhjx-ts' };
}

// —— json：通用解析接口 ——
async function jsonResolve(service, mediaPageUrl, fetcher, headers) {
  if (!service.endpoint) throw new Error(`解析服务“${service.name}”未配置 endpoint`);
  let target;
  if (service.method === 'POST') {
    target = service.endpoint;
  } else {
    const endpoint = new URL(service.endpoint);
    endpoint.searchParams.set(service.urlParam, mediaPageUrl);
    target = endpoint.href;
  }
  const response = await fetcher(target, {
    method: service.method,
    headers: {
      ...headers,
      'content-type': service.method === 'POST' ? 'application/x-www-form-urlencoded' : (headers['content-type'] || 'text/plain'),
      ...(service.referer ? { referer: service.referer } : {})
    },
    ...(service.method === 'POST'
      ? { body: `${encodeURIComponent(service.urlParam)}=${encodeURIComponent(mediaPageUrl)}` }
      : {}),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`解析服务“${service.name}”HTTP ${response.status}`);
  const raw = await readBounded(response, 512 * 1024);
  let data = null;
  try { data = JSON.parse(raw); } catch { data = null; }
  const candidate = data
    ? String(data.url || data.playUrl || data.playurl || data.data?.url || data.result?.url || data.video || '').trim()
    : '';
  const media = asUrl(candidate || firstMedia(raw), mediaPageUrl);
  if (!media || !['http:', 'https:'].includes(media.protocol)) throw new Error(`解析服务“${service.name}”未返回媒体地址`);
  return { url: media.href, referer: service.referer || mediaPageUrl, transform: '' };
}

// —— page：通用页面提取 ——
async function pageResolve(mediaPageUrl, fetcher, headers) {
  const page = await fetchPage(mediaPageUrl, fetcher, headers);
  const candidate = firstMedia(page.html);
  const media = asUrl(candidate, page.finalUrl);
  if (!media || !['http:', 'https:'].includes(media.protocol)) throw new Error('页面内未找到可直接播放的媒体地址');
  return { url: media.href, referer: page.finalUrl, transform: '' };
}

// 依次尝试适配器，全部失败时抛出可读错误（带尝试过的服务名，便于用户补配置）。
async function runAdapters(adapters, mediaPageUrl, fetcher, headers, pageCache) {
  const errors = [];
  for (const service of adapters) {
    try {
      if (service.type === 'hhjx') {
        pageCache.current = pageCache.current || await fetchPage(mediaPageUrl, fetcher, headers);
        return await hhjxResolve(pageCache.current.finalUrl, pageCache.current.html, fetcher, headers);
      }
      if (service.type === 'json') return await jsonResolve(service, mediaPageUrl, fetcher, headers);
      if (service.type === 'page') return await pageResolve(mediaPageUrl, fetcher, headers);
    } catch (error) {
      errors.push(`${service.name}: ${error.message}`);
    }
  }
  throw Object.assign(new Error(errors.length ? errors.join('；').slice(0, 260) : '没有匹配的解析服务'), { attempted: errors.length });
}

export async function resolvePlayerPage(value, fetcher, headers) {
  const raw = String(value.url || value.streamUrl || '').trim();
  const start = asUrl(raw);
  if (!start || !['http:', 'https:'].includes(start.protocol)) {
    throw Object.assign(new Error('播放结果没有可用的媒体地址'), { statusCode: 502 });
  }
  const pageCache = { current: null };
  // 1) 按页面域名匹配配置的适配器（短链会跟随跳转后再匹配一次）。
  const direct = servicesForHost(start.hostname);
  if (direct.length > 0) {
    const hit = await runAdapters(direct, start.href, fetcher, headers, pageCache).catch((error) => error);
    if (!(hit instanceof Error)) return finish(value, hit);
    // 域名匹配但服务失败：继续尝试通用提取，最后合并错误信息。
    pageCache.lastError = hit;
  }
  // 2) 跟随跳转后重新匹配（短链 / 中转页）。
  try {
    pageCache.current = pageCache.current || await fetchPage(start.href, fetcher, headers);
    const finalHost = asUrl(pageCache.current.finalUrl);
    const afterRedirect = finalHost ? servicesForHost(finalHost.hostname) : [];
    if (afterRedirect.length > 0) {
      const hit = await runAdapters(afterRedirect, pageCache.current.finalUrl, fetcher, headers, pageCache).catch((error) => error);
      if (!(hit instanceof Error)) return finish(value, hit);
      pageCache.lastError = hit;
    }
    // 3) 通用页面提取。
    const inline = firstMedia(pageCache.current.html);
    if (inline) {
      const media = asUrl(inline, pageCache.current.finalUrl);
      if (media) return finish(value, { url: media.href, referer: pageCache.current.finalUrl, transform: '' });
    }
  } catch (error) {
    pageCache.lastError = pageCache.lastError || error;
  }
  // 4) 兜底：配置里 hosts 为空的通用 JSON 解析接口。
  const generics = genericServices();
  if (generics.length > 0) {
    const hit = await runAdapters(generics, start.href, fetcher, headers, pageCache).catch((error) => error);
    if (!(hit instanceof Error)) return finish(value, hit);
    pageCache.lastError = hit;
  }
  const detail = pageCache.lastError ? pageCache.lastError.message : '页面内未找到媒体地址';
  throw Object.assign(new Error(`该播放结果需要网页解析，当前解析表未命中：${detail}`), { statusCode: 501 });
}

function finish(value, hit) {
  return {
    ...value,
    parse: 0,
    jx: 0,
    url: hit.url,
    header: { ...(value.header || {}), referer: hit.referer },
    ...(hit.transform ? { mediaTransform: hit.transform } : {})
  };
}

export async function streamTsMedia(upstream, res) {
  const iterator = upstream.body[Symbol.asyncIterator]();
  let prefix = Buffer.alloc(0), done = false;
  while (prefix.length < 4472 && !done) { const next = await iterator.next(); done = !!next.done; if (next.value) prefix = Buffer.concat([prefix, Buffer.from(next.value)]); }
  let offset = -1;
  for (let i = 0; i < Math.min(prefix.length - 376, 4096); i++) if (prefix[i] === 71 && prefix[i + 188] === 71 && prefix[i + 376] === 71) { offset = i; break; }
  const start = Math.max(0, offset);
  // A segment served without content-length is treated by libavformat as an
  // unseekable stream. With reconnect enabled it then restarts that stream at
  // byte 0 and appends the duplicate payload to the middle of the packets it is
  // already parsing, which desynchronises every following 188-byte TS packet:
  // corrupt packets, PES size mismatch and timestamps that jump backwards.
  // The upstream response already carries its own exact length, so publish the
  // re-framed length here and let demuxers treat the segment as seekable.
  const upstreamLength = Number(upstream.headers.get('content-length') || 0);
  const encoding = String(upstream.headers.get('content-encoding') || '').toLowerCase();
  const knownLength = upstream.status === 200 && upstreamLength > 0 && (!encoding || encoding === 'identity') ? upstreamLength - start : null;
  const headers = { 'content-type': offset >= 0 ? 'video/mp2t' : upstream.headers.get('content-type') || 'application/octet-stream', 'accept-ranges': 'none' };
  if (knownLength !== null && knownLength >= 0) headers['content-length'] = String(knownLength);
  res.writeHead(upstream.status, headers); res.write(prefix.subarray(start));
  while (!done) { const next = await iterator.next(); done = !!next.done; if (next.value) res.write(next.value); }
  res.end();
}
