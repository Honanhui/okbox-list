// 4K 系列 spider 的 search 失败修复（2026-12-06《嫁金钗》现场）：
//
// 这些站点（MAC-cms DYXS2 模板）的搜索结果页是 AJAX 渲染的空壳 HTML：
// 页面本身 0 条结果，真实结果由前端再请求 /index.php/ajax/suggest 拉取。
// spider 的 search 逻辑是"试 3 个 HTML 路径，全部 0 条/报错就抛最后一个错"，
// 于是：pattern1 返回空壳（0 条）→ pattern2(/vodsearch/...) 404 → 整场 502。
// 同一部片 FantaPlayer 能搜到，因为它的 spider 用的是 suggest 接口。
//
// 本补丁把 nd0 工厂里 search 的取结果段包一层：
//   1) HTML 搜索正常且有结果 → 原样返回（不变）；
//   2) HTML 搜索抛错或 0 条 → 追加请求 <siteUrl>/index.php/ajax/suggest，
//      把 JSON list 映射成 vod 条目（详情 id 构造成 MAC 标准详情路径，
//      pic 去掉防盗链的 @Referer...@User-Agent 后缀）；
//   3) suggest 也拿不到 → 维持原行为（返回空页或抛原错误）。
//
// 锚点全部按结构匹配（混淆变量名每版都变），匹配不到就原样返回，
// 绝不让补丁改坏 bundle。

// nd0 工厂的 search：`let D=await yjt(_.siteUrl,C,N),L=bjt(D,_.siteUrl);
// return Ne({page:N,pagecount:L.length<10?N:N+1,list:L})`
const ANCHOR_SEARCH = /let ([A-Za-z_$][\w$]*)=await ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\.siteUrl,([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\),([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(\1,\3\.siteUrl\);return ([A-Za-z_$][\w$]*)\(\{page:\5,pagecount:\6\.length<10\?\5:\5\+1,list:\6\}\)/;

export function patchCatSearchFallback(source) {
  // 先查已注入标记再查锚点：补丁后的源不再匹配原锚点结构。
  if (source.includes('__okboxSug')) return { source, enabled: true, reason: 'already' };
  const match = source.match(ANCHOR_SEARCH);
  if (!match) return { source, enabled: false };

  const [whole, dVar, htmlSearch, stateVar, wdVar, pageVar, listVar, mapFn, respFn] = match;
  const replacement =
    // HTML 搜索拿到的直接用；抛错或 0 条时补一发 suggest
    `let ${dVar}=await (async()=>{let _r=null;try{_r=await ${htmlSearch}(${stateVar}.siteUrl,${wdVar},${pageVar})}catch{_r=null}` +
    `if(_r&&${mapFn}(_r,${stateVar}.siteUrl).length>0)return _r;` +
    `let _j=null;try{console.log('[okbox-sug] fallback start');` +
    `const _s=await fetch(${stateVar}.siteUrl+'/index.php/ajax/suggest?mid=1&wd='+encodeURIComponent(${wdVar})+'&ac=detail&limit=20',{signal:AbortSignal.timeout(8000)});` +
    `if(_s&&_s.ok)_j=await _s.json()}catch{_j=null}` +
    `const _list=(_j&&_j.list||[]).map(_x=>({vod_id:'/index.php/vod/detail/id/'+String(_x.id)+'.html',` +
    `vod_name:String(_x.name||''),vod_pic:String(_x.pic||'').split('@')[0],vod_remarks:''}));` +
    `if(_list.length)return{__okboxSug:_list};return _r})(),` +
    `${listVar}=${mapFn}(${dVar},${stateVar}.siteUrl);` +
    `return ${dVar}&&${dVar}.__okboxSug?${respFn}({page:${pageVar},pagecount:1,list:${dVar}.__okboxSug}):` +
    `${respFn}({page:${pageVar},pagecount:${listVar}.length<10?${pageVar}:${pageVar}+1,list:${listVar}})`;
  return { source: source.replace(whole, replacement), enabled: true, reason: 'patched' };
}
