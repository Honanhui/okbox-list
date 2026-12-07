export function assertMediaTarget(value){
 const url=new URL(value);let path;try{path=decodeURIComponent(url.pathname);}catch{throw Error('媒体路径编码无效');}
 if(/^\/cloud\/(?:credential(?:\/|$)|tokenm(?:\/|$)|config(?:\/|$))/.test(path)||/^\/__okbox\/credential(?:\/|$)/.test(path)||/^\/website\/api\/credential(?:\/|$)/.test(path))throw Error('内部凭据接口不能作为媒体地址');
}

// The deadline applies to connection/headers, not the duration of a movie.
// Closing/seeking on the player must also stop the old upstream download.
//
// retries: 瞬时抖动的段级上游重试。上游节点抖一下（连接被掐 / 头超时 / 5xx）
// 原本一次失败就把错误原样扔回播放器，播放器侧表现为 "Failed to open
// segment"，滚雪球成假 EOF 整集重载（2026-11-29 23:23 真机日志）。在桥接
// 这里就地消化，播放器根本感知不到。仅 GET/HEAD 幂等请求可安全重试；
// 客户端已断开（播放器放弃该请求）时不再重试。
// 注意：成功返回的路径必须保留 close 监听 —— 播放器断开时要靠它取消
// 上游 body 下载（seek/断开取消旧下载）。
const RETRYABLE_STATUS = new Set([500, 502, 503, 504, 522, 524]);
export async function fetchMediaUpstream(fetcher,url,options,res,headerTimeout=30000,retries=0,retryableStatus=RETRYABLE_STATUS){
 assertMediaTarget(url);
 const retryable = retries > 0 && (options.method || 'GET') !== 'POST';
 for(let attempt=0;;attempt++){
  const controller=new AbortController(),closed=()=>controller.abort();
  res.once('close',closed);
  const timer=setTimeout(()=>controller.abort(),headerTimeout);
  try{
   const response=await fetcher(url,{...options,signal:controller.signal});
   assertMediaTarget(response.url||url);
   if(retryable && attempt < retries && retryableStatus.has(response.status)){
    // 排空并释放这条上游连接，退避后重试一次。
    try { await response.arrayBuffer(); } catch {}
    clearTimeout(timer); res.removeListener('close',closed);
    if(res.writableEnded || res.destroyed) return response;
    await new Promise(resolve => setTimeout(resolve, 300 + attempt * 400));
    continue;
   }
   clearTimeout(timer); // 保留 close 监听：断开/seek 时取消 body 下载
   return response;
  }catch(error){
   clearTimeout(timer); res.removeListener('close',closed);
   if(!retryable || attempt >= retries || res.writableEnded || res.destroyed) throw error;
  }
  await new Promise(resolve => setTimeout(resolve, 300 + attempt * 400));
 }
}
export async function forwardMediaBody(upstream,res,idleTimeoutMs=0,onIdle=null){
 if(!upstream.body)return res.end();
 // 2026-12-06 现场真机日志：cat 代理的流在数据末端既不给数据也不回 EOF，
 // mpv 卡死在续播点（画面停、暂停/拖动全部无响应），App 的断流自愈链
 // 不会触发（mpv 没报 END_FILE）。空闲看门狗：上游连续 idleTimeoutMs
 // 毫秒没有给出任何字节就取消上游并结束响应，把"无声挂起"变成一次
 // 提前 EOF，交给播放器/App 的既有恢复链路处理。0 表示不启用。
 const reader=upstream.body.getReader();
 let timer=null;
 const kill=()=>{try{reader.cancel();}catch{}try{res.destroy();}catch{}if(onIdle)try{onIdle();}catch{}};
 const arm=()=>{if(idleTimeoutMs>0){clearTimeout(timer);timer=setTimeout(kill,idleTimeoutMs);}};
 try{
  arm();
  while(true){
   const {done,value}=await reader.read();
   arm();
   if(done)break;
   if(!res.write(value)){await new Promise(resolve=>res.once('drain',resolve));if(res.destroyed)break;}
  }
  clearTimeout(timer);
  if(!res.writableEnded&&!res.destroyed)res.end();
 }catch(error){
  clearTimeout(timer);
  try{reader.cancel();}catch{}
  if(!res.destroyed)res.destroy(error);
 }
}
