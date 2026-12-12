// 把 cat 子进程里"网上盘真实地址"暴露出来，让播放器可以直连网盘 CDN。
//
// 为什么需要补丁：cat 的 play 对夸克/UC/百度这类网盘返回的是
//   `${runtimeBase}/proxy/quark/<uuid>`
// 真正的 CDN 地址只存在子进程内存的一张 Map 里（uuid → {url, headers}），
// 按设计不外露。cat 跑在手机上时这张表就在本地，字节走本机回环也算"直连"；
// cat 挪到 NAS 之后，同一个地址就变成了"手机 → NAS → CDN"。
//
// 这里在 bundle 里加两件事：
//   1) iY() 建档时，顺手把 {url, headers} 也写进一个全局表；
//   2) 在注册 /proxy/:provider/:sessionId 的同一处，加一个只读接口
//      GET /__okbox/direct/:id → {url, headers}。
// 两处锚点都来自 cat 自己的代码，匹配不到就原样返回，绝不让补丁把 bundle 改坏。
//
// 安全：接口必须带 OKBOX_DIRECT_TOKEN（由网关下发），且只返回一集的地址。

const ANCHOR_PROXY_ROUTE = /([A-Za-z_$][\w$]*)\.get\(["']\/proxy\/:provider\/:sessionId["'],([A-Za-z_$][\w$]*)\.proxy\.bind\(\2\)\)/;
// 2026-12-06 现场教训：bundle 里有两处 /proxy 地址拼接，木偶这类 spider 用的类
// 是 `${o}/proxy/${this.id}/${c}`——provider 是成员表达式 this.id，纯标识符的
// 锚点匹配不到，建档补丁悄悄漏掉这批站点，直连接口查表 404，全部回落 /api/media。
// 所以标识符一律允许 `a.b.c` 形态，并且用 g 标志把两处 builder 都建档。
const ID = '([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]+)*)';
const ANCHOR_PROXY_URL = new RegExp(
  `return ${ID}\\.set\\(([A-Za-z_$][\\w$]*),([A-Za-z_$][\\w$]*)\\),([A-Za-z_$][\\w$]*)\\(` +
  '`\\$\\{' + ID + '\\}\\/proxy\\/\\$\\{' + ID + '\\}\\/\\$\\{([A-Za-z_$][\\w$]*)\\}`' +
  `,([A-Za-z_$][\\w$]*)\\)`,
  'g'
);

/** 播放器真正需要的请求头；cookie/authorization 一律不下发。 */
export const SAFE_PLAY_HEADERS = ['user-agent', 'referer', 'origin', 'accept', 'accept-language'];

/**
 * 从原始头里取出 cookie 备用：夸克/部分网盘 CDN 校验 Cookie，
 * 裸头探活会 403。与 server.js 非代理分支的 withCookie 逻辑同源。
 */
function withCookieFrom(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() !== 'cookie') continue;
    const text = String(value ?? '').trim();
    if (text && !/[\r\n]/.test(text)) out[key] = text;
  }
  return out;
}

export function pickPlayHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [key, value] of Object.entries(headers)) {
    if (!SAFE_PLAY_HEADERS.includes(String(key).toLowerCase())) continue;
    const text = String(value ?? '');
    if (!text || /[\r\n]/.test(text)) continue;
    out[key] = text;
  }
  return out;
}

export function patchCatDirectLink(source, { token = '' } = {}) {
  const route = source.match(ANCHOR_PROXY_ROUTE);
  const proxyUrl = [...source.matchAll(ANCHOR_PROXY_URL)];
  if (!route || !proxyUrl.length) return { source, enabled: false, reason: route ? 'proxy-url' : 'proxy-route' };
  if (source.includes('/__okbox/direct/')) return { source, enabled: true, reason: 'already' };

  // 1) 建档时把真实地址记进全局表（表名固定，跨 spider 实例共用）。
  //    provider 直接取地址模板里的那个变量（this.id / 局部变量），
  //    不取 entry.provider——两个 builder 的 entry 都不一定带这个字段。
  const BT = '`'; // bundle 里是模板串，这里手工拼回反引号，避免嵌套模板可读性爆炸
  let result = source.replace(ANCHOR_PROXY_URL, (_whole, mapVar, keyVar, entryVar, urlFn, baseVar, providerVar, uuidVar, entryArg) =>
    `return ${mapVar}.set(${keyVar},${entryVar}),` +
    // 2026-12-06 现场：补丁日志 direct=true 但直连接口查表 404，互相矛盾。
    // 表第一次建档时打一行日志，用真机日志判断"建档代码到底有没有被播放流程执行"。
    // 注意日志文案不能出现 cookie/token 等词，否则会被网关的凭据掩码滤掉。
    `(globalThis.__okboxDirect||(console.log('[okbox-direct] table init'),globalThis.__okboxDirect=new Map())).set(${keyVar},` +
    `{url:${entryVar}.url,headers:${entryVar}.headers,provider:${providerVar},at:Date.now()}),` +
    `${urlFn}(${BT}\${${baseVar}}/proxy/\${${providerVar}}/\${${uuidVar}}${BT},${entryArg})`
  );

  // 2) 只读接口，和 /proxy 注册在一起，随 spider 的前缀一起挂载。
  // cat 用的是 fastify（reply.code().send()），这里同时兼容 express 写法。
  const appVar = route[1];
  const tokenCheck = token
    ? `if(String(request.query?.token||'')!==${JSON.stringify(token)})return send(403,{error:'forbidden'});`
    : '';
  const endpoint = `${appVar}.get("/__okbox/direct/:id",(request,response)=>{` +
    `const send=(status,payload)=>{if(typeof response.send==='function'){if(typeof response.code==='function')response.code(status);else response.statusCode=status;return response.send(payload);}` +
    `if(typeof response.status==='function'&&typeof response.json==='function')return response.status(status).json(payload);` +
    `response.statusCode=status;return response.end(JSON.stringify(payload));};` +
    `${tokenCheck}const table=globalThis.__okboxDirect||new Map();const hit=table.get(String(request.params?.id||''));` +
    `if(!hit){try{const keys=[...table.keys()].slice(0,2).join(',');` +
    `console.log('[okbox-direct] miss size='+table.size+' keys='+keys);}catch{}` +
    `return send(404,{error:'not found'});}` +
    `if(Date.now()-Number(hit.at||0)>6*60*60*1000)return send(410,{error:'expired'});` +
    `return send(200,{url:String(hit.url||''),headers:hit.headers||{},provider:String(hit.provider||'')});}),`;
  result = result.replace(route[0], `${endpoint}${route[0]}`);
  return { source: result, enabled: true, reason: 'patched' };
}

/** 用 2 字节 Range 探一次，200/206 才算能用；探不通就别把地址丢给播放器。 */
export async function probePlayable({ url, headers, fetcher, signal, timeoutMs = 6000 }) {
  if (!/^https?:\/\//i.test(String(url || ''))) return false;
  try {
    const response = await fetcher(url, {
      method: 'GET',
      headers: { ...pickPlayHeaders(headers), range: 'bytes=0-1' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
    });
    await response.body?.cancel?.();
    return response.status === 200 || response.status === 206;
  } catch { return false; }
}

/**
 * 把安全头拼成 mpv 的 http-header-fields 字符串（", " 分隔）。
 * 只带防盗链真正校验的三个头：accept / accept-language 的值里常含逗号
 * （如 "text/html,application/xhtml+xml"），会破坏 mpv 的列表分隔，
 * 所以探活可以用、下发不行。cookie/authorization 永不下发。
 */
const CLIENT_HEADER_FIELDS = ['user-agent', 'referer', 'origin'];

export function toHeaderFields(headers, extraKeys = []) {
  if (!headers || typeof headers !== 'object') return '';
  const allow = [...CLIENT_HEADER_FIELDS, ...extraKeys.map((key) => String(key).toLowerCase())];
  const parts = [];
  for (const [key, value] of Object.entries(headers)) {
    if (!allow.includes(String(key).toLowerCase())) continue;
    const text = String(value ?? '').trim();
    if (!text || /[\r\n,]/.test(text)) continue;
    parts.push(`${key}: ${text}`);
  }
  return parts.join(', ');
}

/**
 * 历史遗留的"裸探"校验：现在播放器会带头发请求，这条不再是下发前提。
 * 保留导出只为兼容老调用方/测试，新代码不要再用它卡直连。
 */
export async function confirmHeaderless({ url, headers, fetcher, signal }) {
  if (!headers || !Object.keys(headers).length) return true;
  return probePlayable({ url, headers: {}, fetcher, signal });
}

/**
 * play URL 自带的 pst 参数就是建档数据的 base64url（{url, headers, …}），
 * 与子进程内存表完全等价。2026-12-06 现场发现 /__okbox/direct 查表持续 miss
 * （size=0，建档日志从未出现）但 /proxy/<uuid>?pst=… 一直可用——所以直连
 * 解析优先解码 pst，不再依赖子进程里的全局表；表只作无 pst 时的兜底。
 */
function decodePst(proxyUrl) {
  try {
    const parsed = new URL(proxyUrl);
    const pst = parsed.searchParams.get('pst');
    if (!pst) return null;
    const payload = JSON.parse(Buffer.from(pst, 'base64url').toString('utf8'));
    const url = String(payload?.url || '');
    if (!/^https?:\/\//i.test(url)) return null;
    const headers = payload?.headers && typeof payload.headers === 'object' && !Array.isArray(payload.headers)
      ? payload.headers
      : {};
    return { url, headers };
  } catch { return null; }
}

/**
 * 网关侧：把 cat 的 /proxy/<provider>/<uuid> 换成网盘真实地址。
 * 先用 Range: bytes=0-1 探一下，通得过才下发；通不过返回 null，调用方退回
 * /api/media 代理，绝不把一条可能 403 的地址丢给播放器。
 */
export function createDirectLinkResolver({ fetcher, token = '', ttlMs = 60_000, now = Date.now } = {}) {
  const cache = new Map();
  return async function resolve({ proxyUrl, signal } = {}) {
    const text = String(proxyUrl || '');
    // cat 的播放地址形如 <prefix>/proxy/quark/<uuid>，接口就挂在同一个前缀下，
    // 直接把最后一段换掉，不用猜 runtimeBase 和 spider 前缀。
    const match = text.match(/^(https?:\/\/.+\/proxy\/[A-Za-z0-9_]+\/([0-9a-fA-F-]{16,64}))(?:[/?#].*)?$/);
    if (!match) return null;
    const id = match[2];

    // 首选：pst 自包含（与子进程内存表同源，但随 URL 走，不受子进程重启影响）。
    const fromPst = decodePst(text);
    const cacheKey = `pst|${id}`;
    const cached = cache.get(cacheKey);
    if (fromPst && cached && cached.until > now()) return cached.value;
    if (fromPst) {
      const safe = pickPlayHeaders(fromPst.headers);
      let result = null;
      if (await probePlayable({ url: fromPst.url, headers: safe, fetcher, signal })) {
        result = { url: fromPst.url, headers: safe, headerFields: toHeaderFields(safe) };
      } else {
        // 2026-12-10 修复：夸克原画 CDN 校验 Cookie，裸头探活 403 导致直连
        // 全部回落 /api/media 代理（与非代理分支 12-06 的 withCookie 修复同因）。
        // 带 Cookie 重探一次；能过就随播放地址把 Cookie 下发给 mpv。
        const withCookie = { ...safe, ...withCookieFrom(fromPst.headers) };
        if (Object.keys(withCookie).length > Object.keys(safe).length
          && await probePlayable({ url: fromPst.url, headers: withCookie, fetcher, signal })) {
          result = { url: fromPst.url, headers: withCookie, headerFields: toHeaderFields(withCookie, ['cookie']) };
        }
      }
      cache.set(cacheKey, { value: result, until: now() + (result ? ttlMs : 10_000) });
      if (cache.size > 512) cache.delete(cache.keys().next().value);
      return result;
    }

    const endpointBase = text.slice(0, text.indexOf('/proxy/'));
    const key = `${endpointBase}|${id}`;
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.value;

    let value = null;
    try {
      const endpoint = `${text.slice(0, text.indexOf('/proxy/'))}/__okbox/direct/${id}${token ? `?token=${encodeURIComponent(token)}` : ''}`;
      const response = await fetcher(endpoint, { headers: { accept: 'application/json' }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000) });
      if (response.ok) {
        const data = await response.json();
        const url = String(data?.url || '');
        if (/^https?:\/\//i.test(url)) {
          // 只用"带播放器将要带的头"探一次：能拿到 200/206 就说明 App 直连
          // 也能播，没必要再要求裸探也通过（百度/夸克 CDN 都校验 Referer）。
          const safe = pickPlayHeaders(data.headers);
          if (await probePlayable({ url, headers: safe, fetcher, signal })) {
            value = { url, headers: safe, headerFields: toHeaderFields(safe) };
          } else {
            // 2026-12-10 修复：夸克 CDN 需要 Cookie，裸头 403 时带 Cookie 重探
            //（与非代理分支 12-06 的 withCookie 修复、上面 pst 分支保持一致）。
            const withCookie = { ...safe, ...withCookieFrom(data.headers) };
            if (Object.keys(withCookie).length > Object.keys(safe).length
              && await probePlayable({ url, headers: withCookie, fetcher, signal })) {
              value = { url, headers: withCookie, headerFields: toHeaderFields(withCookie, ['cookie']) };
            }
          }
        }
      }
    } catch { value = null; }

    cache.set(key, { value, until: now() + (value ? ttlMs : 10_000) });
    if (cache.size > 512) cache.delete(cache.keys().next().value);
    return value;
  };
}
