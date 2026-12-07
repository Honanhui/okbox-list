// FastSiteUrl 探活结果缓存（2026-12-06 用户反馈"详情页慢"）：
//
// 4K 系列站点的 spider 在每次 search/detail/play 前都会跑一遍 FastSiteUrl
// 竞速探活（对候选镜像逐个 Range 探测，单站 0.4~3.5 秒）。探测结果在几分钟
// 内基本不变，重复探测纯属浪费——详情页点开慢的主要延迟就在这里。
//
// 本补丁把竞速函数包一层 10 分钟 TTL 的结果缓存：
//   1) 命中缓存 → 直接返回上次选中的镜像（打 [FastSiteUrl] cache hit 日志）；
//   2) 未命中 → 走原竞速逻辑，选中后写入缓存；竞速失败（返回空）不缓存，
//      下次照常重试。
// 锚点按结构匹配（混淆变量名每版都变），匹配不到就原样返回，绝不改坏 bundle。

// 竞速函数头：`async function tu(e,t,n={}){let o=jVt(e);if(!o.length)return"";`
const ANCHOR_FAST_URL = /async function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)=\{\}\)\{let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(\2\);if\(!\5\.length\)return"";/g;

export function patchCatFastUrlCache(source) {
  if (source.includes('__okboxFastUrl')) return { source, enabled: true, reason: 'already', count: 0 };
  let count = 0;
  const result = source.replace(ANCHOR_FAST_URL, (whole, name, eVar, tVar, nVar, oVar, dedupFn) => {
    count += 1;
    const wrapper =
      `async function ${name}(${eVar},${tVar},${nVar}={}){` +
      `const cache=globalThis.__okboxFastUrl||(globalThis.__okboxFastUrl=new Map());` +
      // 键 = 去尾斜杠后的候选镜像列表；同一站点的候选集固定，天然去重
      `const key=(Array.isArray(${eVar})?${eVar}:[${eVar}]).map(s=>String(s||'').trim().replace(/\\/+$/,'')).join('|');` +
      `const hit=cache.get(key);` +
      `if(hit&&hit.until>Date.now()){console.log('[FastSiteUrl] cache hit ttl='+Math.round((hit.until-Date.now())/1000)+'s');return hit.url;}` +
      // 探测失败（返回空串）不缓存，下次照常竞速
      `const url=await ${name}__okboxCached(${eVar},${tVar},${nVar});` +
      `if(url)cache.set(key,{url:url,until:Date.now()+600000});else cache.delete(key);` +
      `return url;}` +
      `async function ${name}__okboxCached(${eVar},${tVar},${nVar}={}){let ${oVar}=${dedupFn}(${eVar});if(!${oVar}.length)return"";`;
    return wrapper;
  });
  return { source: result, enabled: count > 0, count };
}
