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
const ANCHOR_PROXY_URL = /return ([A-Za-z_$][\w$]*)\.set\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\),([A-Za-z_$][\w$]*)\(`\$\{([A-Za-z_$][\w$]*)\}\/proxy\/\$\{([A-Za-z_$][\w$]*)\}\/\$\{([A-Za-z_$][\w$]*)\}`,([A-Za-z_$][\w$]*)\)/;

/** 播放器真正需要的请求头；cookie/authorization 一律不下发。 */
export const SAFE_PLAY_HEADERS = ['user-agent', 'referer', 'origin', 'accept', 'accept-language'];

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
  const proxyUrl = source.match(ANCHOR_PROXY_URL);
  if (!route || !proxyUrl) return { source, enabled: false, reason: route ? 'proxy-url' : 'proxy-route' };
  if (source.includes('/__okbox/direct/')) return { source, enabled: true, reason: 'already' };

  // 1) 建档时把真实地址记进全局表（表名固定，跨 spider 实例共用）。
  const [, mapVar, keyVar, entryVar, urlFn, baseVar, providerVar, uuidVar, entryArg] = proxyUrl;
  const original = `return ${mapVar}.set(${keyVar},${entryVar}),${urlFn}(\`\${${baseVar}}/proxy/\${${providerVar}}/\${${uuidVar}}\`,${entryArg})`;
  const record = `${mapVar}.set(${keyVar},${entryVar}),(globalThis.__okboxDirect||(globalThis.__okboxDirect=new Map())).set(${keyVar},{url:${entryVar}.url,headers:${entryVar}.headers,provider:${entryVar}.provider,at:Date.now()}),${urlFn}(\`\${${baseVar}}/proxy/\${${providerVar}}/\${${uuidVar}}\`,${entryArg})`;
  let result = source.replace(original, `return ${record}`);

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
    `if(!hit)return send(404,{error:'not found'});` +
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
 * 带 UA/Referer 能通则只能说明"服务器肯给"，还不代表播放器能直接播：
 * 手机侧的 mpv 不带这些头，所以再裸探一次，两次都过才敢下发直链。
 * 只过一次的（防盗链源）继续走 /api/media，由网关替它补头。
 */
export async function confirmHeaderless({ url, headers, fetcher, signal }) {
  if (!headers || !Object.keys(headers).length) return true;
  return probePlayable({ url, headers: {}, fetcher, signal });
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
          if (await probePlayable({ url, headers: data.headers, fetcher, signal })) {
            const safe = pickPlayHeaders(data.headers);
            if (await confirmHeaderless({ url, headers: safe, fetcher, signal })) value = { url, headers: safe };
          }
        }
      }
    } catch { value = null; }

    cache.set(key, { value, until: now() + (value ? ttlMs : 10_000) });
    if (cache.size > 512) cache.delete(cache.keys().next().value);
    return value;
  };
}
