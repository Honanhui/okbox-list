import {githubSubscription} from './github-subscription.mjs';
import {isCatSetupSite} from './cat-source-policy.mjs';
const base=(process.env.CAT_NODE_URL||'').replace(/\/+$/,'');
export function catNodeEnabled(){return Boolean(base);}
export function isCatNodeSubscription(value){try{const url=new URL(value);if(url.protocol==='github:'){githubSubscription(value);return true;}return ['http:','https:'].includes(url.protocol)&&/\.js(?:\.md5)?$/.test(url.pathname);}catch{return false;}}
export function catMediaUrl(value,runtimeBase=base){
 if(!value||!runtimeBase)return value;if(!/^https?:\/\//i.test(value))return runtimeBase+'/'+value.replace(/^\//,'');let url;try{url=new URL(value);}catch{return value;}
 if(['127.0.0.1','localhost','0.0.0.0'].includes(url.hostname))return runtimeBase+url.pathname+url.search;
 return url.href;
}
export async function catNodeCatalog(fetcher,signal,subscriptionUrl){
 if(!isCatNodeSubscription(subscriptionUrl))throw new Error('只支持 Cat Node .js 或 .js.md5 订阅，不支持 JSON 订阅');
 const catalogTimeout=String(subscriptionUrl).startsWith('github://')?180000:100000;
 const response=await fetcher(base+'/catalog',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({url:subscriptionUrl}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(catalogTimeout)]):AbortSignal.timeout(catalogTimeout)});
 const result=await response.json();if(!response.ok)throw new Error(result.error||'Cat 订阅抓取失败');
 const root=result.root,runtimeBase=base+'/r/'+result.id;if(!/^[a-f0-9]{24}$/.test(result.id)||!Array.isArray(root.video?.sites))throw new Error('Cat Node 目录格式无效');
 return root.video.sites.filter(site=>!isCatSetupSite({...site,runtime:'cat-node'})).map(site=>{const url=new URL(site.api,'http://localhost');if(!/^\/spider\/[^/]+\/\d+\/?$/.test(url.pathname))throw new Error('Cat Node 站点路径无效');return {...site,api:runtimeBase+url.pathname+(url.search||''),runtimeBase,runtime:'cat-node',timeout:Math.min(120,Math.max(25,Number(site.timeout)||25)),sourceUrl:subscriptionUrl};});
}
export function nodeCrawlerStatus(site){return {adapter:site.catKey||site.runtime,kind:'video',state:site.runtime==='cat-node'?'implemented':'pending',verified:false};}
export function catNodeRequestTimeout(site,action){return ['detail','play'].includes(action)?Math.min(120,Math.max(30,Number(site.timeout)||30))*1000:30000;}
export async function catNodeRequest(site,request,fetcher){
 const endpoint=new URL(site.api);if(!base||endpoint.origin!==new URL(base).origin)throw new Error('Cat Node 服务地址不匹配');
 const action=request.action==='player'?'play':request.action||'home';if(!['init','home','category','search','detail','play','verification','verify'].includes(action))throw new Error('Cat Node 操作无效');
 endpoint.pathname=endpoint.pathname.replace(/\/$/,'')+'/'+action;
 const body={id:request.action==='category'?request.categoryId:request.id,page:request.page||1,wd:request.keyword||'',quick:request.quick!==false,flag:request.flag||'',filters:request.extend||{},extend:request.extend||{},...(['verification','verify'].includes(action)?{code:request.code}: {})};
 const response=await fetcher(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(catNodeRequestTimeout(site,action))});
 const raw=await response.text();let data;try{data=JSON.parse(raw);}catch{throw Object.assign(new Error(`Cat Node “${site.name}”${action}返回非完整JSON：HTTP ${response.status}，响应 ${Buffer.byteLength(raw)} 字节`),{statusCode:502});}if(!response.ok)throw Object.assign(new Error(`Cat Node “${site.name}”${action}失败：${String(data.message||data.error||response.status).slice(0,180)}`),{statusCode:response.status===429?429:502,retryAfterSeconds:data.retryAfterSeconds});
 return action==='play'?{...data,url:catMediaUrl(data.url||data.streamUrl||'',site.runtimeBase)}:data;
}

// 订阅源内置弹幕：bundle 子进程自己就提供 /danmaku 与 /api/v2/*（弹弹play v2 兼容），
// 这里按站点 runtimeBase 转发，客户端把 `/d/<siteKey>` 当弹幕接口基址即可。
export async function catNodeDanmaku(site,pathWithQuery,method,fetcher,body){
 const runtimeBase=String(site?.runtimeBase||'').replace(/\/+$/,'');
 if(!runtimeBase)throw Object.assign(new Error('该源没有内置弹幕'),{statusCode:404});
 const target=runtimeBase+'/danmaku'+String(pathWithQuery||'/danmaku');
 const init={method:['GET','HEAD','POST'].includes(String(method||'GET').toUpperCase())?String(method||'GET').toUpperCase():'GET',
  // 2026-12-12：弹幕请求经 loader restore() 可能冷启动 Cat 运行时（最长 45s+），
  // 原 25s 超时会在冷启动临界点掐死请求，App 侧表现为"该弹幕库没有内容"。放宽到 60s。
   headers:{accept:'application/json'},signal:AbortSignal.timeout(60000)};
 if(body){init.headers['content-type']='application/json';init.body=typeof body==='string'?body:JSON.stringify(body);}
 const response=await fetcher(target,init);
 const text=await response.text();
 return {status:response.status,contentType:response.headers.get('content-type')||'application/json; charset=utf-8',text};
}