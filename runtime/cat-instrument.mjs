import {fileURLToPath} from 'node:url';
import {patchCatSiteDiagnostics} from './cat-site-diagnostics.mjs';
import {patchCatVodCache} from './cat-vod-cache.mjs';
import {patchCatDirectLink} from './cat-direct-link.mjs';
import {patchCatProxyThreads} from './cat-proxy-tuning.mjs';
import {patchCatSearchFallback} from './cat-search-fallback.mjs';
import {patchCatFastUrlCache} from './cat-fast-url-cache.mjs';
export function instrumentCat(source){
 source=patchCatSiteDiagnostics(source).source;
 // FastSiteUrl 探活缓存：详情/播放前不再逐站重复探测 0.4~3.5 秒（10 分钟 TTL）。
 const fastUrlPatch=patchCatFastUrlCache(source);
 source=fastUrlPatch.source;
 // AJAX 空壳搜索站的兜底（见 cat-search-fallback.mjs 头注释）：HTML 搜不到时
 // 改走 /index.php/ajax/suggest。与其它补丁互相独立，匹配不到原样返回。
 const searchPatch=patchCatSearchFallback(source);
 source=searchPatch.source;
 // 4K 网盘源的"连续取流中断"很大一部分是 vod_cache 100MB 被抽干导致，
 // 这条补丁与凭据补丁互相独立：匹配不到就原样返回，不影响下面的注入。
 const cachePatch=patchCatVodCache(source);
 source=cachePatch.source;
 // 并发分片数压到 6：网盘侧被限流时，16~32 条连接会整批超时，
 // 播放器看到的就是"播一下停一下"。
 const proxyPatch=patchCatProxyThreads(source);
 source=proxyPatch.source;
 // 把网盘真实地址暴露给网关：cat 的 /proxy/<provider>/<uuid> 只存 uuid，
 // 真实 CDN 地址在子进程内存里，不暴露就只能经 NAS 中转。
 const directPatch=patchCatDirectLink(source,{token:process.env.OKBOX_DIRECT_TOKEN||''});
 source=directPatch.source;
 const pattern=/([A-Za-z_$][\w$]*)\.get\(["']\/website\/api\/credentials["'],async\(\)=>[A-Za-z_$][\w$]*\(\1\)\)/g;
 const matches=[...source.matchAll(pattern)];if(matches.length!==1)return {source,enabled:false,cachePatched:cachePatch.enabled,directPatched:directPatch.enabled,proxyPatched:proxyPatch.enabled,searchPatched:searchPatch.enabled};
 const thunder=source.match(/(?:var |,)([A-Za-z_$][\w$]*)=\{id:"thunder",name:/)?.[1];
 const hook=JSON.stringify(fileURLToPath(new URL('./cat-credential-hook.mjs',import.meta.url)));
 let result=source.replace(pattern,(whole,app)=>app+'.post("/__okbox/credential",async request=>(await import('+hook+')).applyCatCredential({db:'+app+'.db,thunderConfig:'+(thunder||'null')+'},request.body)), '+whole);
 // Restore the issuing OAuth client before native token checks after a restart.
 if(thunder){const check=new RegExp('function ([A-Za-z_$][\\w$]*)\\(e\\)\\{return e\\?\\.authVersion==='+thunder+'\\.authVersion');result=result.replace(check,(_,name)=>'function '+name+'(e){if(e?.authClientId&&e?.accessToken&&e?.refreshToken){'+thunder+'.clientId=e.authClientId;'+thunder+'.clientSecret=undefined;'+thunder+'.refreshSecret=undefined;}return e?.authVersion==='+thunder+'.authVersion');}
 // Never let an old cached 123 token survive account replacement or deletion.
 result=result.replace('async loginToken(){if(this.token&&Ui0(this.token))return this.token;','async loginToken(){this.token="";');
 result=result.replace('async isConfigured(){let t=await this.account();return!!(t.account&&t.password)}','async isConfigured(){const bucket=await this.credentials.getConfigBucket("pan123");return!!((bucket.account&&bucket.password)||bucket.auth)}');
 return {source:result,enabled:true,cachePatched:cachePatch.enabled,directPatched:directPatch.enabled,proxyPatched:proxyPatch.enabled,searchPatched:searchPatch.enabled};
}
