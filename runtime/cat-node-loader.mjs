import {githubSubscription,downloadGithub} from './github-subscription.mjs';
import {instrumentCat} from './cat-instrument.mjs';
import {catDownloadError} from './cat-download-errors.mjs';
import {catNetworkEnv} from './cat-network-env.mjs';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import http from 'node:http';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {createRuntimeLog} from './runtime-log.mjs';
const runtimeLog=createRuntimeLog(process.env.LOG_DIR||path.join(path.dirname(process.env.CAT_DATA_DIR||'/data/cat-runtime'),'logs'),'cat');
function capture(stream,runtime,channel){let pending='',overflow=false;stream.setEncoding('utf8');stream.on('data',chunk=>{pending+=chunk;let i;while((i=pending.indexOf('\n'))>=0){const line=pending.slice(0,i);pending=pending.slice(i+1);if(!overflow&&line.trim()){runtimeLog.write({level:channel==='stderr'?'error':'info',runtimeId:runtime.id,message:/cookie|token|authorization|password|secret|__pus/i.test(line)?'[包含凭据字段的子进程输出已隐藏]':line});if(channel==='stderr'&&line.includes('ENOENT')&&line.includes('vod_cache'))noteZombie(runtime);}overflow=false;}if(pending.length>16000){pending='';overflow=true;}});}
const dir=process.env.CAT_DATA_DIR||'/cat-data',port=Number(process.env.PORT||9988),runtimes=new Map();let stopping=false,nextPort=10000;
const proxyFile=process.env.PROXY_FILE||path.join(path.dirname(dir),'proxy.txt');
const configuredFileProxy=(await fs.readFile(proxyFile,'utf8').catch(()=>'' )).split(/\r?\n/).map(s=>s.trim()).find(s=>s&&!s.startsWith('#'))||'';
await fs.mkdir(dir,{recursive:true});
function sourceUrl(value){const url=new URL(value);if(url.protocol==='github:'){githubSubscription(value);return url;}if(!['http:','https:'].includes(url.protocol)||!/\.js(?:\.md5)?$/.test(url.pathname))throw new Error('只支持 Cat Node .js 或 .js.md5 订阅地址');return url;}
async function download(value,limit){
 if(new URL(value).protocol==='github:')return downloadGithub(value,limit);
 const original=new URL(value),auth=original.username?'Basic '+Buffer.from(decodeURIComponent(original.username)+':'+decodeURIComponent(original.password)).toString('base64'):'';
 original.username='';original.password='';let target=original;
 for(let hop=0;hop<5;hop++){
 let response;const start=Date.now();try{response=await fetch(target,{headers:{'user-agent':'okhttp/4.12.0',...(auth&&target.origin===original.origin?{authorization:auth}:{})},redirect:'manual',signal:AbortSignal.timeout(20000)});}catch(error){runtimeLog.write({level:'error',message:'订阅下载连接失败',host:target.hostname,durationMs:Date.now()-start,code:error.cause?.code||error.code,error:error.message,cause:error.cause?.message});throw new Error(catDownloadError(error));}
  if([301,302,303,307,308].includes(response.status)){const next=new URL(response.headers.get('location')||'',target);await response.body?.cancel();if(!['http:','https:'].includes(next.protocol)||next.username||next.password)throw new Error('订阅重定向无效');target=next;continue;}
  if(!response.ok)throw new Error('订阅下载 HTTP '+response.status);
  const chunks=[];let size=0;for await(const chunk of response.body){size+=chunk.length;if(size>limit)throw new Error('订阅文件过大');chunks.push(chunk);}return Buffer.concat(chunks);
 }throw new Error('订阅重定向次数过多');
}
// 纯 .js 订阅（没有 .js.md5 校验文件）没有内容指纹可用，原来每次目录刷新都整包
// 重下（上限 16MB）。这里补一层条件请求：带上次的 ETag / Last-Modified，服务端
// 回 304 就直接跳过下载，只有内容真变了才替换脚本并重启子进程。
async function downloadConditional(value,limit,meta){
 if(new URL(value).protocol==='github:')return {buffer:await downloadGithub(value,limit),meta:null};
 const original=new URL(value),auth=original.username?'Basic '+Buffer.from(decodeURIComponent(original.username)+':'+decodeURIComponent(original.password)).toString('base64'):'';
 original.username='';original.password='';let target=original;
 const conditional={...(auth?{authorization:auth}:{}),...(meta?.etag?{'if-none-match':meta.etag}:{}),...(meta?.lastModified?{'if-modified-since':meta.lastModified}:{})};
 for(let hop=0;hop<5;hop++){
  const response=await fetch(target,{headers:{'user-agent':'okhttp/4.12.0',...conditional},redirect:'manual',signal:AbortSignal.timeout(20000)}).catch(error=>{throw new Error(catDownloadError(error));});
  if([301,302,303,307,308].includes(response.status)){const next=new URL(response.headers.get('location')||'',target);await response.body?.cancel();if(!['http:','https:'].includes(next.protocol)||next.username||next.password)throw new Error('订阅重定向无效');target=next;continue;}
  if(response.status===304){await response.body?.cancel();return {notModified:true};}
  if(!response.ok)throw new Error('订阅下载 HTTP '+response.status);
  const chunks=[];let size=0;for await(const chunk of response.body){size+=chunk.length;if(size>limit)throw new Error('订阅文件过大');chunks.push(chunk);}
  return {buffer:Buffer.concat(chunks),meta:{etag:response.headers.get('etag')||'',lastModified:response.headers.get('last-modified')||'',checkedAt:Date.now()}};
 }
 throw new Error('订阅重定向次数过多');
}
async function stop(runtime){const child=runtime.child;if(!child)return;runtime.child=null;runtime.readyRoot=null;await new Promise(resolve=>{const timer=setTimeout(()=>child.kill('SIGKILL'),3000);child.once('exit',(code,signal)=>{runtimeLog.write({level:code?'error':'info',runtimeId:runtime.id,message:'Cat子进程退出',code,signal});clearTimeout(timer);resolve()});child.kill('SIGTERM');});}
// 运行时重置：等价于 TVBox 那种"杀进程重开、下次是干净实例"。
// 为什么需要：cat 的 vod_cache 被抽干/客户端中途断开会留下僵尸下载任务，
// 它对已删除的 .dl 每 0.3 秒重试一次且永不放弃，最后把整个运行时拖到
// 连站点路由都 404（2026-12-05 22:20~22:32 现场就是这么断流的）。
// 这里把子进程停掉、清掉 vod_cache、立刻重新拉起（带补丁、预热 /config），
// 下次播放请求直接命中干净实例，不用等用户去重启容器。
async function resetRuntime(runtime,reason){
 if(!runtime||stopping)return;
 // 有活跃取流一律不重置：重置 = 杀子进程，正在播的会话会立刻断流。
 // 只打 pending 标记，等最后一个请求自然结束再由 res.on('close') 触发。
 // 这条守卫让"上层误判"也伤不到播放，是比调用方判断更可靠的最后一道闸。
 if((runtime.active||0)>0){
  // 只有僵尸熔断才需要"等空了再清"；播放结束这类上层信号遇到在播就直接放弃，
  // 否则用户在播时按一下退出就会把正在看的流记成一笔待重置债务。
  if(reason.indexOf('zombie')>=0)runtime.zombiePending=true;
  runtimeLog.write({level:'warn',runtimeId:runtime.id,message:'跳过重置：仍有活跃取流 reason='+reason});
  return;
 }
 try{await stop(runtime);}catch{}
 runtime.initialized=new Map();
 runtime.zombieHits=[];
 try{await fs.rm(runtime.path+'/vod_cache',{recursive:true,force:true,maxRetries:2});}catch{}
 runtimeLog.write({level:'info',runtimeId:runtime.id,message:'Cat运行时已重置 reason='+reason});
 // 预启动：把冷启动成本提前吃掉，下次播放解析时实例已经就绪。
 start(runtime);
 try{await ready(runtime);}catch(error){runtimeLog.write({level:'warn',runtimeId:runtime.id,message:'Cat重置后预热失败 '+String(error&&error.message||error).slice(0,160)});}
}
// 僵尸任务熔断：同一个运行时 60 秒内出现 40 条 vod_cache ENOENT 就判定
// 它已经卡死，自动重置；5 分钟内只重置一次，避免和真正的坏源互相刷。
const ZOMBIE_WINDOW_MS=60000,ZOMBIE_LIMIT=40,ZOMBIE_COOLDOWN_MS=5*60*1000;
function noteZombie(runtime){
 const now=Date.now();
 runtime.zombieHits=(runtime.zombieHits||[]).filter(t=>now-t<ZOMBIE_WINDOW_MS);
 runtime.zombieHits.push(now);
 if(runtime.zombieHits.length<ZOMBIE_LIMIT)return;
 if(runtime.zombieResetting||now-(runtime.zombieResetAt||0)<ZOMBIE_COOLDOWN_MS)return;
 // 还有活跃取流就只做标记，等最后一个请求结束再重置（见 res.on('close')）。
 if((runtime.active||0)>0){runtime.zombiePending=true;return;}
 runtime.zombieResetting=true;runtime.zombieResetAt=now;
 runtimeLog.write({level:'warn',runtimeId:runtime.id,message:'检测到 vod_cache 僵尸循环 '+runtime.zombieHits.length+' 次/60 秒，自动重置运行时'});
 resetRuntime(runtime,'zombie').catch(()=>{}).finally(()=>{runtime.zombieResetting=false;});
}
function start(runtime){if(runtime.child||stopping)return;
 // 出站 TLS：社区源里有相当一部分站点的证书已过期（2026-12-05 实测
 // “搜索|百度”直接报 certificate has expired，整站搜索/播放全废），
 // cat 子进程的 fetch 会因此直接失败。这里只对子进程放开证书校验，
 // 网关自身（订阅拉取、管理接口）仍走严格校验。
 // 需要恢复严格校验时设 OKBOX_CAT_STRICT_TLS=1。
 const strictTls=process.env.OKBOX_CAT_STRICT_TLS==='1';
 // 预加载 vod-guard：把 cat 取块逻辑对缺失分片的"无限 open 重试"改成 3 次即中止。
 const nodeOptions=[process.env.NODE_OPTIONS||'', '--require', runtime.path+'/bridge-runtime/vod-guard.cjs'].filter(Boolean).join(' ');
 const child=spawn(process.execPath,[runtime.path+'/bridge-runtime/index.js'],{cwd:runtime.path,env:{PATH:process.env.PATH,HOME:runtime.path,NODE_ENV:'production',CAT_ENABLE_PAN123_COMMUNITY:process.env.CAT_ENABLE_PAN123_COMMUNITY!=='0'?'1':'0',NODE_OPTIONS:nodeOptions,...catNetworkEnv(process.env,configuredFileProxy),NODE_TLS_REJECT_UNAUTHORIZED:strictTls?'1':'0',PORT:String(runtime.port),HOST:'127.0.0.1',NODE_PATH:runtime.path},stdio:['ignore','pipe','pipe']});
 if(!strictTls)runtimeLog.write({level:'info',runtimeId:runtime.id,message:'cat子进程已放开出站TLS校验（社区源证书过期兼容，OKBOX_CAT_STRICT_TLS=1 可关闭）'});runtime.child=child;capture(child.stdout,runtime,'stdout');capture(child.stderr,runtime,'stderr');runtime.initialized=new Map();child.on('error',()=>{});child.once('exit',(code,signal)=>{runtimeLog.write({level:code?'error':'info',runtimeId:runtime.id,message:'Cat子进程退出',code,signal});if(runtime.child===child){runtime.child=null;runtime.readyRoot=null;}});}
async function readyOnce(runtime){
 let original=await fs.readFile(runtime.path+'/index.js','utf8');
 // 2026-12-10：CatVodOpen 架构源（OKBOX CatVodOpen，自建 OKbox-cat）不经 /proxy
 // 代理——它的 play 直接返回 CDN 直链并自带 Cookie/UA header，App 侧
 // StreamCacheServer 天然按直连缓存处理。instrumentCat 的锚点（fastify
 // /website/api/credentials、/proxy/:provider/:sessionId）在这类 bundle 里
 // 根本不存在，补丁未命中是"架构不同"而不是"结构变化"，重试毫无意义，
 // 还会刷误导性的 warn。识别到就直接按 open 模式放行。
 const isOpenArchitecture=original.indexOf('OKBOX CatVodOpen')>=0;
 let patched=isOpenArchitecture?{enabled:true,cachePatched:false,directPatched:false,proxyPatched:false,searchPatched:false,source:original}:instrumentCat(original);
 // 补丁没命中就绝不能照常启动：那样会退化成 cat 原生的"代理 + 100MB 缓存"
 // 模式——同一部片 FantaPlayer 直连能播，我们却因分片丢失反复断流。
 // 2026-12-05 现场：23:56:34 / 23:57:13 两次重启后 credential/cache/direct/proxy
 // 四项同时 false。补丁匹配依赖 bundle 结构，读文件/重下会有竞态，所以重试；
 // 仍不命中就明确失败，让上层看到"补丁未命中"，而不是静默降级成断流。
 for(let attempt=0;attempt<3&&!patched.enabled&&!isOpenArchitecture;attempt+=1){
  await new Promise(resolve=>setTimeout(resolve,400));
  original=await fs.readFile(runtime.path+'/index.js','utf8');
  patched=instrumentCat(original);
 }
 // 补丁没命中时不再让整个运行时起不来：那会把"直连不可用"放大成
 // "搜索/详情/播放全挂"。现在降级启动（cat 原生代理 + 缓存），只记 warn，
 // 并在 /api/state 的 message 里能看出来；直连能力等 bundle 带回熟悉结构后
 // 会在下次启动自动恢复。
 if(!patched.enabled&&!isOpenArchitecture){
  runtimeLog.write({level:'warn',runtimeId:runtime.id,message:'cat补丁未命中（bundle 结构变化）：本运行时降级为原生模式（无直连，走 /api/media），其余功能保持可用'});
 }
 if(isOpenArchitecture){
  runtimeLog.write({level:'info',runtimeId:runtime.id,message:'CatVodOpen 架构源：播放地址自带直链+header，无需 cat 补丁'});
 }
 // 让"直连补丁有没有生效"在网关日志里可见：生效了才有 /__okbox/direct 可取真实地址，
 // 没生效时播放会静默退回 /api/media（表现就是所有字节仍然绕 NAS）。
 runtimeLog.write({level:(patched.directPatched||isOpenArchitecture)?'info':'warn',runtimeId:runtime.id,message:'cat补丁 credential='+patched.enabled+' cache='+patched.cachePatched+' direct='+patched.directPatched+' proxy='+patched.proxyPatched+' search='+patched.searchPatched+(isOpenArchitecture?' (open架构无需补丁)':'')});await fs.mkdir(runtime.path+'/bridge-runtime',{recursive:true});await fs.writeFile(runtime.path+'/bridge-runtime/package.json',JSON.stringify({type:'commonjs'}));await fs.writeFile(runtime.path+'/bridge-runtime/index.js',patched.source,{mode:0o600});
 // 预加载 vod-guard（见 runtime/vod-guard.cjs）：把对缺失分片的无限 open
 // 重试改成 3 次即中止，避免请求永不结束 + 日志被 ENOENT 刷爆。
 await fs.copyFile(new URL('./vod-guard.cjs',import.meta.url),runtime.path+'/bridge-runtime/vod-guard.cjs').catch(error=>{runtimeLog.write({level:'warn',runtimeId:runtime.id,message:'vod-guard 写入失败 '+String(error&&error.message||error).slice(0,120)});});runtime.credentialHook=patched.enabled;start(runtime);const deadline=Date.now()+45000;while(Date.now()<deadline){try{const response=await fetch(`http://127.0.0.1:${runtime.port}/config`,{signal:AbortSignal.timeout(2000)});if(response.ok){const root=await response.json();if(Array.isArray(root.video?.sites)){runtime.readyRoot=root;return root;}}}catch{}if(!runtime.child)throw new Error('Cat 程序启动失败或不兼容');await new Promise(resolve=>setTimeout(resolve,250));}throw new Error('Cat 程序启动超时');}
async function ready(runtime){if(runtime.startupPending)return runtime.startupPending;if(runtime.child&&runtime.readyRoot)return runtime.readyRoot;runtime.startupPending=readyOnce(runtime).finally(()=>{runtime.startupPending=null;});return runtime.startupPending;}
async function catalog(value){const url=sourceUrl(value),id=crypto.createHash('sha256').update(url.href).digest('hex').slice(0,24);let runtime=runtimes.get(id);if(!runtime){runtime={id,path:dir+'/'+id,port:nextPort++};runtimes.set(id,runtime);}if(runtime.pending)return runtime.pending;
 runtime.pending=(async()=>{await fs.mkdir(runtime.path,{recursive:true});await fs.writeFile(runtime.path+'/source.json',JSON.stringify({url:url.href}),{mode:0o600});
  const scriptUrl=new URL(url);scriptUrl.pathname=scriptUrl.pathname.replace(/\.md5$/,'');let script,expected;
  if(url.pathname.endsWith('.md5')){expected=(await download(url,128)).toString().trim().toLowerCase();if(!/^[a-f0-9]{32}$/.test(expected))throw new Error('Cat 校验文件格式无效');}
  const current=await fs.readFile(runtime.path+'/index.js').catch(()=>null);
  if(expected){
   if(!current||crypto.createHash('md5').update(current).digest('hex')!==expected){script=await download(scriptUrl,16*1024*1024);if(crypto.createHash('md5').update(script).digest('hex')!==expected)throw new Error('Cat 程序校验失败');}
  }else{
   const metaPath=runtime.path+'/script.http.json';
   const meta=await fs.readFile(metaPath,'utf8').then(text=>JSON.parse(text)).catch(()=>null);
   const fetched=await downloadConditional(scriptUrl,16*1024*1024,meta);
   if(!fetched.notModified){
    script=fetched.buffer;
    if(fetched.meta)await fs.writeFile(metaPath,JSON.stringify(fetched.meta),{mode:0o600}).catch(()=>{});
   }
  }
  if(script&&(!current||!current.equals(script))){await fs.writeFile(runtime.path+'/index.js.next',script);await fs.rename(runtime.path+'/index.js.next',runtime.path+'/index.js');await stop(runtime);}
  const root=await ready(runtime);return {id,root};
 })().finally(()=>{runtime.pending=null});return runtime.pending;
}
async function restore(id){let runtime=runtimes.get(id);if(!runtime){const stored=JSON.parse(await fs.readFile(dir+'/'+id+'/source.json','utf8'));sourceUrl(stored.url);runtime={id,path:dir+'/'+id,port:nextPort++};runtimes.set(id,runtime);}await ready(runtime);return runtime;}
const server=http.createServer(async(req,res)=>{try{
 const url=new URL(req.url,'http://localhost');
 if(url.pathname==='/health'){res.setHeader('content-type','application/json');res.end(JSON.stringify({ok:true,runtimes:runtimes.size}));return;}
 // 运行时重置入口（网关在"播放结束/长时间空闲/僵尸熔断"时调用）。
 // id 省略表示重置全部运行时。
 if(url.pathname==='/__okbox/reset'&&req.method==='POST'){
  let body='';for await(const chunk of req){body+=chunk;if(body.length>4096)throw new Error('请求过大');}
  let payload={};try{payload=JSON.parse(body||'{}');}catch{}
  const targets=[...runtimes.values()].filter(r=>!payload.id||r.id===payload.id);
  await Promise.all(targets.map(r=>resetRuntime(r,String(payload.reason||'manual'))));
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({ok:true,reset:targets.map(r=>r.id)}));return;
 }
 if(url.pathname==='/catalog'&&req.method==='POST'){let body='';for await(const chunk of req){body+=chunk;if(body.length>16384)throw new Error('请求过大');}const result=await catalog(JSON.parse(body).url);res.setHeader('content-type','application/json');res.end(JSON.stringify(result));return;}
 // 弹幕透传：/r/<id>/danmaku[/api/v2/...] 直接转发到该 runtime 子进程（bundle 自带弹幕服务）。
 const dmMatch=url.pathname.match(/^\/r\/([a-f0-9]{24})\/danmaku(\/.*)?$/);
 if(dmMatch){
  try{const dmRuntime=await restore(dmMatch[1]);
   let dmBody='';if(req.method!=='GET'&&req.method!=='HEAD'){for await(const chunk of req){dmBody+=chunk;if(dmBody.length>65536)throw new Error('请求过大');}}
   const dmPath=(dmMatch[2]||'')+url.search;
   const dmResponse=await fetch(`http://127.0.0.1:${dmRuntime.port}${dmPath||'/danmaku'}`,{method:req.method==='POST'?'POST':'GET',
    headers:{...(req.headers['content-type']?{'content-type':req.headers['content-type']}:{})},...(dmBody?{body:dmBody}:{}),signal:AbortSignal.timeout(25000)});
   res.writeHead(dmResponse.status,{'content-type':dmResponse.headers.get('content-type')||'application/json; charset=utf-8','cache-control':'no-store'});
   res.end(Buffer.from(await dmResponse.arrayBuffer()));return;
  }catch(error){res.writeHead(502,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify({message:String(error.message||error)}));return;}
 } const match=url.pathname.match(/^\/r\/([a-f0-9]{24})(\/.*)$/);if(!match){res.writeHead(404);res.end();return;}
 const runtime=await restore(match[1]);
 // 活跃取流计数：僵尸熔断必须等这一个运行时的请求都结束才动手，
 // 否则会把正在正常播放的片源一起掐断。
 runtime.active=(runtime.active||0)+1;
 res.on('close',()=>{
  runtime.active=Math.max(0,(runtime.active||1)-1);
  if(runtime.active===0&&runtime.zombiePending){runtime.zombiePending=false;void resetRuntime(runtime,'zombie-after-idle');}
 });
 // Cat clients initialize each Spider before browsing. Keep this state tied
 // to the child process so a restart does not reuse old initialization.
 const spider=match[2].match(/^(\/spider\/[^/]+\/\d+)\/(home|category|search|detail|play)$/);
 if(spider){const prefix=spider[1];if(!runtime.initialized.has(prefix)){
  const pending=(async()=>{const reply=await fetch('http://127.0.0.1:'+runtime.port+prefix+'/init',{method:'POST',headers:{'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(30000)});if(!reply.ok&&reply.status!==404){const failure=await reply.json().catch(()=>({}));throw new Error('Cat 初始化失败：'+String(failure.message||failure.error||reply.status).slice(0,180));}await reply.body?.cancel();})();
  runtime.initialized.set(prefix,pending);pending.catch(()=>runtime.initialized.delete(prefix));
 }await runtime.initialized.get(prefix);}
 const headers={...req.headers,host:`127.0.0.1:${runtime.port}`};delete headers.authorization;
 const upstream=http.request({hostname:'127.0.0.1',port:runtime.port,path:match[2]+url.search,method:req.method,headers},response=>{res.writeHead(response.statusCode,response.headers);response.pipe(res)});upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end('Cat 服务连接失败')});req.pipe(upstream);
 }catch(error){if(!res.headersSent)res.writeHead(502,{'content-type':'application/json'});const code=error?.cause?.code||error?.code;res.end(JSON.stringify({error:code==='ECONNREFUSED'?'Cat 内部爬虫服务尚未就绪或已退出，请重试；并非订阅站点拒绝连接':catDownloadError(error)}));}});
server.listen(port,process.env.HOST||'127.0.0.1',()=>{
 // 版本指纹：每次容器重启打一行，用来判断"跑的是不是含护栏的那版"。
 // guard=vod-guard 表示缺失分片护栏已挂载；reset=targeted 表示只重置本次会话的运行时。
 runtimeLog.write({level:'info',message:'cat-loader ready guard=vod-guard reset=targeted tls='+(process.env.OKBOX_CAT_STRICT_TLS==='1'?'strict':'relaxed')});
});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,async()=>{stopping=true;server.close();await Promise.all([...runtimes.values()].map(stop));process.exit(0)});
