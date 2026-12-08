import {createTianyiQrAuth,checkTianyiWeb} from './runtime/tianyi-web-auth.mjs';
import {checkTianyiSession} from './runtime/tianyi-session-check.mjs';
import {serveBuiltinCat} from './runtime/builtin-cat.mjs';
import {maskGithubSecrets} from './runtime/github-subscription.mjs';
import {readAliApiResponse} from './runtime/ali-api-response.mjs';
import {createAliPlayback,aliShare,aliEpisode} from './runtime/ali-playback.mjs';
import {retryDelay,refreshDue} from './runtime/subscription-retry.mjs';
import {writeRequestError} from './runtime/http-error-response.mjs';
import {createRuntimeLog,redact} from './runtime/runtime-log.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {ucCatCredentials} from './runtime/uc-tv-credentials.mjs';
import {isCatSetupSite} from './runtime/cat-source-policy.mjs';
import {rewriteCatPosters} from './runtime/cat-posters.mjs';
import {isDj92Site,dj92Request} from './runtime/dj92-adapter.mjs';
import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

import tls from "node:tls";

import {probeMedia} from './runtime/media-probe.mjs';
import {sourceVerificationPage} from './runtime/source-verification-page.mjs';
import {fetchMediaUpstream,forwardMediaBody} from './runtime/media-forward.mjs';
import {mediaClientResult} from './runtime/media-client-result.mjs';
import {createAliPreviewFetch} from './runtime/ali-media-redirect.mjs';
import {resolvePlayerPage,streamTsMedia} from './runtime/player-page.mjs';

import {catNodeEnabled,catNodeCatalog,catNodeRequest,catNodeDanmaku,isCatNodeSubscription,nodeCrawlerStatus} from './runtime/cat-node-client.mjs';
import {createCatAccountSync,catSyncProviders} from './runtime/cat-account-sync.mjs';
import {createAlistSite} from './runtime/alist-site.mjs';
import {createDirectLinkResolver,probePlayable,pickPlayHeaders,toHeaderFields} from './runtime/cat-direct-link.mjs';
import { fileURLToPath } from "node:url";
import { loadMediaTokenSecret, createMediaTokenCodec } from "./runtime/media-token.mjs";
import { CloudHost } from "./runtime/cloud-host.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 9978);
const HOST = process.env.HOST || "::";
const CONFIG_PATH = path.resolve(process.env.CONFIG_PATH || path.join(ROOT, "data", "config.json"));
const requestContext=new AsyncLocalStorage();
const persistentLog=createRuntimeLog(path.join(path.dirname(CONFIG_PATH),'logs'));
const CATALOG_CACHE_PATH = path.join(path.dirname(CONFIG_PATH), "catalog-cache.json");
const cloudHost = new CloudHost(path.join(path.dirname(CONFIG_PATH), "cloud"),log);
const aliPlayback=createAliPlayback({cacheFile:path.join(path.dirname(CONFIG_PATH),"ali-transfers.json"),credentials:()=>cloudHost.call({action:'credentials',provider:'aliyun'}),persist:values=>cloudHost.call({action:'ali-playback-persist',values:{refreshToken:values.refreshToken,access_token:values.accessToken,driveId:values.driveId}}),request:async (url,options)=>{const r=await remoteFetch(url,{...options,signal:AbortSignal.timeout(20000)});return readAliApiResponse(r);}});
const mediaFetch=createAliPreviewFetch({fetcher:remoteFetch,authorization:()=>aliPlayback.mediaAuthorization()});
const catAccountSyncs=new Map(),catSyncStates=new Map();
let pendingAccountSync=Promise.resolve();
// 每个 runtime 最近一次账号同步成功的时刻：目录请求在 20 秒内不重复同步。
const catAccountSyncAt = new Map();
function scheduleAccountSync(){pendingAccountSync=pendingAccountSync.catch(()=>{}).then(()=>syncCatAccounts()).catch(error=>log('账号后台同步失败',{status:502,code:error.code}));}
const tianyiQrAuth=createTianyiQrAuth({fetcher:(...args)=>remoteFetch(...args),save:async(values,name)=>{const checked=await checkTianyiWeb(values,remoteFetch);if(checked.state!=='valid')throw Error(checked.message);const saved=await cloudHost.call({action:'save',provider:'tianyi',name,values});const account=saved.accounts?.find(x=>x.provider==='tianyi');if(!account)throw Error('天翼账号保存失败');const result=await cloudHost.call({action:'tianyi-check-result',id:account.id,...checked});return {...result,state:'complete',message:checked.message};}});
async function syncCatAccounts(runtimeBase){
 if(!catNodeEnabled())return [];
 const bases=runtimeBase?[runtimeBase]:[...new Set(tvboxSites.map(site=>site.runtimeBase).filter(Boolean))];
 const results=[];for(const base of bases){if(!catAccountSyncs.has(base))catAccountSyncs.set(base,createCatAccountSync({baseUrl:base+'/',credentials:provider=>provider==='uc'?ucCatCredentials(p=>cloudHost.call({action:'credentials',provider:p})):cloudHost.call({action:'credentials',provider}),fetcher:(...args)=>remoteFetch(...args)}));const state=await catAccountSyncs.get(base)();catSyncStates.set(base,state);results.push(...state);}return results;
}

// ---- 网盘账号有效期巡检（2026-12-05）----
// 厂商都不公开 cookie/token 的有效期，接口里也没有"有效期"字段，唯一可靠的办法
// 就是定期真校验一次：每 6 小时把全部账号打一遍 validate，记下结果与最近一次通过
// 的时间（validatedAt），页面上就能看到"上次通过 → 现在失效"的真实寿命。
// 实测教训：115/迅雷/移动/UCTV/天翼 都是显示 valid 的缓存状态，实际早掉了，
// 一直等到播放时才报"请重新登录"，非常被动。
// 巡检周期默认 30 天（厂商有效期普遍在 1~2 个月，且随时可能被异地登录踢掉）；
// 除了定时巡检，管理页每个账号的「检查」按钮走 POST validate，点一次就实时刷新一次。
const ACCOUNT_CHECK_HOURS = Math.max(1, Number(process.env.OKBOX_ACCOUNT_CHECK_HOURS || 24 * 30));
// 启动瞬间 Bridge 可能还没吐账号列表，先等一小会儿重试，别把这一轮当成已巡检。
const ACCOUNT_CHECK_RETRY_MS = Math.max(10 * 1000, Number(process.env.OKBOX_ACCOUNT_CHECK_RETRY_MIN || 5) * 60 * 1000);
const ACCOUNT_CHECK_CONCURRENCY = Math.max(1, Number(process.env.OKBOX_ACCOUNT_CHECK_CONCURRENCY || 2));
// 单个账号的校验上限：有的网盘接口会一直挂着不回包，不加超时整轮巡检就永远结束不了。
const ACCOUNT_CHECK_ITEM_TIMEOUT_MS = Math.max(5000, Number(process.env.OKBOX_ACCOUNT_CHECK_ITEM_TIMEOUT_SEC || 20) * 1000);
const accountCheck = { lastRunAt: 0, lastAttemptAt: 0, retryAt: 0, running: false, results: [] };

/** 单个账号实时校验。天翼没有通用 validate，必须走只读网页检查（与 HTTP 层同一条路）。 */
async function validateCloudAccount(account) {
  if (account.provider === 'tianyi') {
    const secret = await cloudHost.call({ action: 'credentials', provider: 'tianyi' });
    const checked = await checkTianyiWeb(secret, remoteFetch);
    const result = await cloudHost.call({ action: 'tianyi-check-result', id: account.id, ...checked });
    return { state: result.state, message: result.message || checked.message || '' };
  }
  const result = await cloudHost.call({ action: 'validate', id: account.id });
  return { state: result.state, message: result.message || '' };
}

// ---- 播放失败 → 账号失效复检 ----
// 只认"登录态"类错误，避免把片源本身的问题误判成账号失效。
const LOGIN_ERROR_PATTERN = /重新登录|未配置|Cookie|Token|token|登录|失效|无效|过期|expired|invalid|401|403|4006|unauthor/i;
const PROVIDER_HINTS = [
  [/115/, 'pan115'],
  [/UC\s*TV|UCTV|uctv/, 'uctv'],
  [/UC/, 'uc'],
  [/夸克/, 'quark'],
  [/阿里/, 'aliyun'],
  [/百度/, 'baidu'],
  [/迅雷/, 'thunder'],
  [/移动|139/, 'mobile139'],
  [/天翼|189/, 'tianyi'],
  [/B站|bilibili/i, 'bilibili'],
  [/123/, 'pan123']
];
const accountRecheckAt = new Map();

function providerFromLoginError(message) {
  const text = String(message || '');
  if (!text || !LOGIN_ERROR_PATTERN.test(text)) return '';
  for (const [pattern, provider] of PROVIDER_HINTS) if (pattern.test(text)) return provider;
  return '';
}

/** 播放时上游说"请重新登录"，就对那个账号做一次真校验（不盲标），结果立刻进账号列表。 */
async function recheckAccountAfterPlaybackError(error, site) {
  const provider = providerFromLoginError(error && error.message);
  if (!provider) return;
  // 同一个账号 5 分钟内只复检一次：播放重试很容易连发好几个同样的错误。
  const lastAt = accountRecheckAt.get(provider) || 0;
  if (Date.now() - lastAt < 5 * 60 * 1000) return;
  accountRecheckAt.set(provider, Date.now());
  try {
    const catalog = await cloudHost.call({ action: 'catalog' });
    const account = (catalog.accounts || []).find((item) => item.provider === provider && !item.disabled);
    if (!account) return;
    const checked = await validateCloudAccount(account);
    accountCheck.results = [...accountCheck.results.filter((item) => item.id !== account.id), {
      id: account.id, provider, name: account.name, state: checked.state, providerMessage: checked.message,
      previousState: account.state, previousValidatedAt: Number(account.validatedAt) || 0,
      triggeredByPlayback: true, manualAt: Date.now()
    }].sort((left, right) => String(left.name).localeCompare(String(right.name)));
    log('播放失败账号复检', {
      provider, site: site && site.name, state: checked.state,
      trigger: String((error && error.message) || '').slice(0, 120)
    });
  } catch (inner) {
    log('播放失败账号复检异常', { provider, message: String((inner && inner.message) || inner).slice(0, 120) });
  }
}

/** 新增账号 / 扫码登录完成后立即校验一次：页面不用再手动点「检查」就能看到真实状态。 */
async function autoValidateAfterLogin(body, fallbackResult) {
  try {
    const catalog = await cloudHost.call({ action: 'catalog' });
    const accounts = catalog.accounts || [];
    let target = body.id ? accounts.find((item) => item.id === body.id) : undefined;
    // save 类请求没有 id，只能按 provider 找（同一网盘只留一个主账号）。
    if (!target && body.provider) target = accounts.find((item) => item.provider === body.provider && !item.disabled);
    if (!target) return fallbackResult;
    const checked = await validateCloudAccount(target);
    log('登录后自动校验', {
      provider: target.provider, name: target.name,
      state: checked.state, providerMessage: String(checked.message || '').slice(0, 120)
    });
    const fresh = withCatAccountStatus(await cloudHost.call({ action: 'catalog' }));
    const freshAccount = (fresh.accounts || []).find((item) => item.id === target.id);
    if (freshAccount) {
      accountCheck.results = [...accountCheck.results.filter((item) => item.id !== freshAccount.id), {
        id: freshAccount.id, provider: freshAccount.provider, name: freshAccount.name,
        state: freshAccount.state, message: freshAccount.validationMessage || checked.message || '',
        previousState: target.state, previousValidatedAt: Number(target.validatedAt) || 0, source: 'auto-after-login',
        manual: true, manualAt: Date.now()
      }].sort((left, right) => String(left.name).localeCompare(String(right.name)));
      if (accountCheck.lastRunAt === 0) accountCheck.lastRunAt = Date.now();
    }
    return fresh;
  } catch (error) {
    log('登录后自动校验失败', { message: String((error && error.message) || error).slice(0, 120) });
    return fallbackResult;
  }
}

/** 单账号校验加超时，避免某个网盘接口挂住拖死整轮巡检。 */
async function validateCloudAccountWithTimeout(account) {
  let timer;
  try {
    return await Promise.race([
      validateCloudAccount(account),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('校验超时')), ACCOUNT_CHECK_ITEM_TIMEOUT_MS); })
    ]);
  } finally { clearTimeout(timer); }
}

/** 全量巡检：限并发，单个失败不影响其它账号。 */
async function revalidateCloudAccounts(reason = 'schedule') {
  // 双重保护：并发请求/页面轮询不能连着触发同一轮巡检（实测会被打成日志风暴）。
  if (accountCheck.running) return accountCheck.results;
  if (reason === 'stale-read' && Date.now() - accountCheck.lastAttemptAt < 60 * 1000) return accountCheck.results;
  accountCheck.running = true;
  accountCheck.lastAttemptAt = Date.now();
  const started = Date.now();
  try {
    const catalog = await cloudHost.call({ action: 'catalog' });
    const accounts = (catalog.accounts || []).filter((account) => !account.disabled);
    if (accounts.length === 0) {
      // 刚启动时 Bridge 还没吐账号列表，这时别把 lastRunAt 记成已巡检，5 分钟后重试。
      log('账号巡检跳过', { reason, note: '账号列表暂未就绪，5 分钟后重试' });
      accountCheck.lastRunAt = 0;
      accountCheck.retryAt = Date.now() + ACCOUNT_CHECK_RETRY_MS;
      return accountCheck.results;
    }
    const results = [];
    let cursor = 0;
    const workers = [];
    for (let index = 0; index < Math.min(ACCOUNT_CHECK_CONCURRENCY, accounts.length); index++) {
      workers.push(async () => {
        while (cursor < accounts.length) {
          const account = accounts[cursor++];
          const base = {
            id: account.id, provider: account.provider, name: account.name,
            previousState: account.state || '', previousValidatedAt: Number(account.validatedAt) || 0
          };
          try {
            const checked = await validateCloudAccountWithTimeout(account);
            results.push({ ...base, state: checked.state, message: checked.message });
            if (checked.state !== 'valid') {
              log('账号巡检发现失效', {
                reason, provider: account.provider, name: account.name, providerMessage: checked.message,
                lastValidatedAt: new Date(base.previousValidatedAt || 0).toISOString()
              });
            }
          } catch (error) {
            results.push({ ...base, state: 'error', message: String((error && error.message) || error).slice(0, 160) });
          }
        }
      });
    }
    // workers 里存的是函数，必须逐个调用；直接 Promise.all(workers) 只会把函数当值 resolve，巡检等于没跑。
    await Promise.all(workers.map((run) => run()));
    accountCheck.lastRunAt = Date.now();
    accountCheck.results = results.sort((left, right) => String(left.name).localeCompare(String(right.name)));
    if (results.length > 0) {
      log('账号巡检完成', {
        reason, accounts: results.length,
        invalid: results.filter((item) => item.state !== 'valid').map((item) => item.provider),
        durationMs: Date.now() - started
      });
    }
  } catch (error) {
    log('账号巡检失败', { reason, message: String((error && error.message) || error).slice(0, 160) });
  } finally {
    accountCheck.running = false;
  }
  return accountCheck.results;
}

function scheduleAccountCheck() {
  const intervalMs = Math.max(60 * 1000, ACCOUNT_CHECK_HOURS * 3600 * 1000);
  // 注意：30 天 = 2.592e9 ms 超过 setTimeout 的 32 位上限（约 24.8 天），
  // 直接 setInterval 会被 Node 截断成 1ms，变成死循环巡检；所以用到期时间 + 分段休眠接力。
  const MAX_DELAY = 60 * 60 * 1000;
  let dueAt = Date.now() + 10000; // 启动 10 秒后先跑一遍：重启即刷新，不看旧缓存。
  const arm = () => {
    // 账号列表还没就绪时会登记 retryAt，优先按它重试，别傻等 30 天。
    const target = accountCheck.retryAt ? Math.min(dueAt, accountCheck.retryAt) : dueAt;
    const wait = Math.min(MAX_DELAY, Math.max(0, target - Date.now()));
    setTimeout(() => {
      const now = Date.now();
      if (accountCheck.retryAt && now >= accountCheck.retryAt) {
        accountCheck.retryAt = 0;
        void revalidateCloudAccounts('retry');
      } else if (now >= dueAt) {
        void revalidateCloudAccounts('schedule');
        dueAt = now + intervalMs;
      }
      arm();
    }, wait).unref();
  };
  arm();
}
function catAccountStatus(account){
 if(account.provider==='aliyun')return {state:'bridge',message:'Bridge 阿里分享播放驱动已接入'};
 if(!catSyncProviders.includes(account.provider))return {state:'unsupported',message:'当前 Cat 凭据接口尚未接通'};
 const activeBases=new Set(activeTvboxSites().map(site=>site.runtimeBase).filter(Boolean));
 const states=[...catSyncStates.entries()].filter(([base])=>activeBases.has(base)).flatMap(([,states])=>states).filter(x=>x.provider===account.provider);
 if(!states.length)return {state:'pending',message:'等待订阅爬虫启动并同步'};
 if(states.some(x=>x.state==='error'))return {state:'error',message:'爬虫凭据同步失败，请重试'};
 if(states.some(x=>x.state==='stored'))return {state:'stored',message:'凭据已交给Docker；当前Cat没有对应播放驱动'};
 if(states.some(x=>x.state==='synced'))return {state:'synced',message:'已同步到订阅爬虫'};
 if(states.some(x=>x.state==='unsupported'))return {state:'unsupported',message:'该订阅未提供对应凭据接口'};
 return {state:'missing',message:account.disabled?'已停用并清除爬虫凭据':'尚无可同步凭据'};
}
function withCatAccountStatus(result){return {...result,accounts:(result.accounts||[]).map(account=>({...account,catSync:catAccountStatus(account)}))};}

const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || "").trim();
const VERSION = "0.5";
// 构建标记：同版本号可能有多次构建（例如 0.5 的解析表修订），部署后一眼能确认
// 跑的是哪一份产物，不用猜。
const BUILD = String(process.env.BUILD_TAG || "2026-12-06-direct").trim();
const TVBOX_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";
const TVBOX_ACCEPT = "application/json, text/plain, */*";
const TVBOX_HEADERS = { accept: TVBOX_ACCEPT, "accept-language": "zh-CN,zh;q=0.9", "user-agent": TVBOX_USER_AGENT };
const startedAt = Date.now();
const logs = [];
// 媒体令牌：自包含 HMAC 签名（见 runtime/media-token.mjs 的注释）。
// 以前令牌是纯内存 Map 的键，网关一重启整张表就清空，手机里已经拿到的
// /api/media?token=... 全部 404「播放地址已过期」，正在播的片子当场断流——
// 2026-12-05 生产日志 14:07:21、14:29:00~01 两批共 20 条 404 就是重启导致的。
// 现在令牌自带地址/请求头/过期时间，重启后密钥不变就能继续验签。
// 密钥落盘 data/media-token.secret；多实例部署用 MEDIA_TOKEN_SECRET 统一指定
// （换密钥会让所有已下发地址立即失效）。
const mediaPlaylistEntries = new Set();
// A finished VOD playlist is re-signed for every request, so each re-read
// invalidates the segment URLs the player is already using; a seek or a
// reconnect then aborts in-flight segments and starts them over. Cache the
// rewritten playlist per source for a short window so repeated reads stay
// byte-identical and keep the same segment tokens.
const mediaPlaylistRewrites = new Map();
const MEDIA_PLAYLIST_REWRITE_TTL = 20 * 60 * 1000;
// 取流令牌的有效期。原来是 30 分钟的滑动窗口：手机长时间退后台（超过半小时
// 没有任何分片请求）后令牌必然过期，回前台重载继续用旧地址就被这里 404 拒掉，
// 播放器侧表现为 END_FILE error=-13、"视频正在加载中"长转。默认拉到 12 小时，
// 仍按每次访问滑动续期；可用 MEDIA_TOKEN_TTL_MIN 覆盖。
const MEDIA_TOKEN_TTL_MIN = (() => {
  const value = Number(process.env.MEDIA_TOKEN_TTL_MIN || 720);
  return Number.isFinite(value) && value > 0 ? value : 720;
})();
const MEDIA_TOKEN_TTL_MS = MEDIA_TOKEN_TTL_MIN * 60 * 1000;
// 令牌编解码器：签名密钥落盘在 data 目录，重启不换密钥，所以重启后已经
// 下发给播放器的 /api/media 地址仍然有效（见 runtime/media-token.mjs）。
const mediaTokenCodec = createMediaTokenCodec({
  secret: loadMediaTokenSecret({
    envValue: process.env.MEDIA_TOKEN_SECRET,
    dataDir: path.dirname(CONFIG_PATH),
    onError: (error) => {
      try {
        log("媒体令牌密钥落盘失败", { status: 500, code: error && error.code });
      } catch {}
    }
  }),
  ttlMs: MEDIA_TOKEN_TTL_MS
});
let tvboxSites = [];
// cat 网盘源直连：cat 的播放地址是 /proxy/<provider>/<uuid>，真实 CDN 地址藏在
// cat 子进程内存里。运行时补丁给它加了一个只读接口，这里把 uuid 换成真实地址，
// 先用 2 字节 Range 探一次，通了才下发给播放器，所以不会把 403 的地址丢给用户。
const resolveCatDirectLink = createDirectLinkResolver({
  fetcher: (...args) => remoteFetch(...args),
  token: String(process.env.OKBOX_DIRECT_TOKEN || '')
});
const CAT_DIRECT_ENABLED = String(process.env.OKBOX_CAT_DIRECT || '1') !== '0';
// AList 直连站点（可选）：配了 OKBOX_ALIST_URL 就会出现在源列表里。
// 它和 cat 源并列，但播放走 AList 的 /d/ 直链，字节不经过本网关。
const ALIST_URL = String(process.env.OKBOX_ALIST_URL || '').replace(/\/+$/, '');
const ALIST_TOKEN = String(process.env.OKBOX_ALIST_TOKEN || '');
const ALIST_ROOT = String(process.env.OKBOX_ALIST_ROOT || '/');
const alistSite = ALIST_URL ? createAlistSite({
  baseUrl: ALIST_URL, token: ALIST_TOKEN, root: ALIST_ROOT,
  // direct（默认）直接给网盘 CDN 直链，少一次 302；302 则借 AList 的 /d/ 跳转。
  mode: process.env.OKBOX_ALIST_MODE || 'direct',
  // 部分网盘直链要 Referer/UA 才不 403，例如 {"Referer":"https://pan.quark.cn"}。
  headers: (() => {
    const raw = String(process.env.OKBOX_ALIST_HEADERS || '').trim();
    if (!raw) return null;
    try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? parsed : null; } catch { return null; }
  })(),
  fetcher: (...args) => remoteFetch(...args)
}) : null;
function withAlistSite(list) {
  const sites = Array.isArray(list) ? list.filter((site) => site.runtime !== 'alist') : [];
  if (!alistSite) return sites;
  return [{ key: alistSite.key, name: 'AList 网盘', runtime: 'alist', runtimeBase: ALIST_URL,
    searchable: true, configName: 'AList', configId: 'alist' }, ...sites];
}
let sourceCatalogErrors = [];
let configStatuses = [];
const configMetadata = new Map();
const catalogCache = new Map();

// Remember hosts for which Docker's configured resolver failed. A source
// import often makes several requests to the same host; repeating the failed
// resolver path for each request made imports needlessly slow.
const publicDnsCache = new Map();
const PUBLIC_DNS_CACHE_MS = Math.max(60_000, Number(process.env.TVBOX_DNS_CACHE_MS || 10 * 60_000));
let refreshTimer;
let catalogRefreshJob;
let outboundProxy = "";
let outboundProxySource = "";

let config = {
  settings: { playMode: "proxy", defaultSiteId: "" },
  configUrls: [],
  refreshMinutes: 60,
  sites: []
};

function log(message, details = {}) {
  const item = persistentLog.write({level:details.status>=400||/失败|中断/.test(message)?'error':'info',...requestContext.getStore(),message,...details});
  logs.push(item);
  if (logs.length > 300) logs.shift();
  console.log(JSON.stringify(item));
}

function proxyStatus() {
  if (!outboundProxy) return { enabled: false, source: "none", protocol: "" };
  try {
    return { enabled: true, source: outboundProxySource, protocol: new URL(outboundProxy).protocol.replace(":", "") };
  } catch {
    return { enabled: true, source: outboundProxySource, protocol: "unknown" };
  }
}

function noProxyMatches(target) {
  const values = String(process.env.NO_PROXY || process.env.no_proxy || "")
    .split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (!values.length) return false;
  const hostname = target.hostname.toLowerCase();
  const hostPort = `${hostname}:${target.port || (target.protocol === "https:" ? "443" : "80")}`;
  return values.some((item) => item === "*" || item === hostname || item === hostPort ||
    (item.startsWith(".") && hostname.endsWith(item)) || (item.startsWith("*.") && hostname.endsWith(item.slice(1))));
}

function requestHeaders(value) {
  const result = {};
  if (value instanceof Headers) {
    for (const [name, item] of value.entries()) result[name] = item;
  } else {
    for (const [name, item] of Object.entries(value || {})) result[name.toLowerCase()] = String(item);
  }
  return result;
}

function proxyHeaders(proxy, targetHeaders) {
  const headers = { ...targetHeaders };
  if (proxy.username || proxy.password) {
    const credentials = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64");
    headers["proxy-authorization"] = `Basic ${credentials}`;
  }
  return headers;
}

function nodeResponse(response, finalUrl) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers || {})) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : String(value));
  }
  return {
    status: response.statusCode || 502,
    statusText: response.statusMessage || "",
    ok: (response.statusCode || 500) >= 200 && (response.statusCode || 500) < 300,
    url: finalUrl,
    headers,
    body: response,
    text: () => new Promise((resolve, reject) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve(body));
      response.on("error", reject);
    })
  };
}

function requestBody(options) {
  if (options.body === undefined || options.body === null) return undefined;
  if (typeof options.body === "string" || Buffer.isBuffer(options.body) || options.body instanceof Uint8Array) return options.body;
  return String(options.body);
}

function proxyRequestOnce(target, options, proxy) {
  const method = String(options.method || "GET").toUpperCase();
  const headers = requestHeaders(options.headers);
  headers.host = headers.host || target.host;
  const body = requestBody(options);
  const client = proxy.protocol === "https:" ? https : http;
  const signal = options.signal;
  return new Promise((resolve, reject) => {
    const requestOptions = {
      protocol: proxy.protocol,
      hostname: proxy.hostname,
      port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
      method,
      path: target.toString(),
      headers: proxyHeaders(proxy, headers),
      agent: false
    };
    const request = client.request(requestOptions, (response) => resolve(nodeResponse(response, target.toString())));
    const cleanup = () => signal?.removeEventListener?.("abort", abort);
    const abort = () => request.destroy(createError(504, "上游请求已取消"));
    request.once("error", (error) => { cleanup(); reject(error); });
    request.once("response", cleanup);
    if (signal) {
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
    }
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function proxyHttpsRequestOnce(target, options, proxy) {
  const method = String(options.method || "GET").toUpperCase();
  const headers = requestHeaders(options.headers);
  headers.host = headers.host || target.host;
  const body = requestBody(options);
  const client = proxy.protocol === "https:" ? https : http;
  const signal = options.signal;
  return new Promise((resolve, reject) => {
    const connectOptions = {
      protocol: proxy.protocol,
      hostname: proxy.hostname,
      port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: target.host,
      headers: proxyHeaders(proxy, { host: target.host }),
      agent: false
    };
    const connectRequest = client.request(connectOptions);
    let settled = false;
    const abort = () => connectRequest.destroy(createError(504, "上游请求已取消"));
    const cleanup = () => signal?.removeEventListener?.("abort", abort);
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    connectRequest.once("error", fail);
    connectRequest.once("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        return fail(createError(502, `HTTP 代理 CONNECT 返回 ${response.statusCode}`));
      }
      const secureSocket = tls.connect({ socket, servername: target.hostname });
      secureSocket.once("error", fail);
      secureSocket.once("secureConnect", () => {
        const requestOptions = {
          protocol: "https:",
          hostname: target.hostname,
          port: target.port || 443,
          method,
          path: `${target.pathname || "/"}${target.search || ""}`,
          headers,
          agent: false,
          createConnection: () => secureSocket
        };
        const request = https.request(requestOptions, (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(nodeResponse(result, target.toString()));
        });
        request.once("error", fail);
        if (signal?.aborted) return request.destroy(createError(504, "上游请求已取消"));
        if (body !== undefined) request.write(body);
        request.end();
      });
    });
    if (signal) {
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
    }
    connectRequest.end();
  });
}

async function proxyFetch(url, options = {}) {
  const target = new URL(url);
  const proxy = new URL(outboundProxy);
  if (!/^https?:$/.test(proxy.protocol)) throw createError(502, `暂不支持 ${proxy.protocol} 出站代理，请使用 HTTP/HTTPS 代理`);
  const response = target.protocol === "https:"
    ? await proxyHttpsRequestOnce(target, options, proxy)
    : await proxyRequestOnce(target, options, proxy);
  const redirect = String(options.redirect || "follow").toLowerCase();
  const location = response.headers.get("location");
  if (redirect === "follow" && location && [301, 302, 303, 307, 308].includes(response.status) && Number(options._redirectCount || 0) < 5) {
    const next = { ...options, _redirectCount: Number(options._redirectCount || 0) + 1 };
    if ([301, 302, 303].includes(response.status) && !["GET", "HEAD"].includes(String(options.method || "GET").toUpperCase())) {
      next.method = "GET";
      delete next.body;
      const nextHeaders = requestHeaders(next.headers);
      delete nextHeaders["content-length"];
      delete nextHeaders["content-type"];
      next.headers = nextHeaders;
    }
    response.body?.resume?.();
    return proxyFetch(new URL(location, target).toString(), next);
  }
  return response;
}

async function loadOutboundProxy() {
  const envProxy = String(process.env.OUTBOUND_PROXY || process.env.TVBOX_PROXY || "").trim();
  if (envProxy) {
    outboundProxy = envProxy;
    outboundProxySource = "environment";
  } else {
    try {
      const proxyPath = process.env.PROXY_FILE || path.join(path.dirname(CONFIG_PATH), "proxy.txt");
      const value = (await fs.readFile(proxyPath, "utf8")).split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith("#"));
      outboundProxy = value || "";
      outboundProxySource = value ? proxyPath : "none";
    } catch {
      outboundProxy = "";
      outboundProxySource = "none";
    }
  }
  if (outboundProxy) {
    try {
      const parsed = new URL(outboundProxy);
      if (!/^https?:$/.test(parsed.protocol)) throw new Error(`不支持 ${parsed.protocol}`);
      log("出站代理已启用", { source: outboundProxySource, protocol: parsed.protocol });
    } catch (error) {
      log("出站代理配置无效", { source: outboundProxySource, message: error.message });
      outboundProxy = "";
      outboundProxySource = "none";
    }
  }
}

async function remoteFetch(url, options = {}) {
  const target = new URL(url);
  if (!outboundProxy || noProxyMatches(target)) {
    const cached = publicDnsCache.get(target.hostname.toLowerCase());
    if (cached && cached.expiresAt > Date.now()) {
      try {
        return await dnsFallbackFetch(target, options, undefined, cached.address, true);
      } catch {
        // CDN records can rotate. Clear a failed cached route and use the
        // ordinary resolver path as a safe recovery route.
        publicDnsCache.delete(target.hostname.toLowerCase());
      }
    }
    try {
      return await fetch(url, options);
    } catch (error) {
      const code = error?.cause?.code || error?.code;
      if (!["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "ENETUNREACH"].includes(code)) throw error;
      return dnsFallbackFetch(target, options, error);
    }
  }
  return proxyFetch(target.toString(), options);
}

async function resolvePublicIpv4(hostname) {
  const servers = [process.env.TVBOX_DNS, "223.5.5.5", "119.29.29.29", "1.1.1.1", "8.8.8.8"].filter(Boolean);
  let lastError;
  for (const server of servers) {
    try {
      const resolver = new dns.Resolver();
      resolver.setServers([server]);
      const addresses = await resolver.resolve4(hostname);
      if (addresses?.length) return addresses[0];
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("公网 DNS 无法解析 " + hostname);
}

function rememberPublicIpv4(hostname, address) {
  if (hostname && address) {
    publicDnsCache.set(String(hostname).toLowerCase(), { address, expiresAt: Date.now() + PUBLIC_DNS_CACHE_MS });
  }
}

function directIpRequest(target, options, address) {
  const client = target.protocol === "https:" ? https : http;
  const headers = requestHeaders(options.headers);
  headers.host = headers.host || target.host;
  const body = requestBody(options);
  return new Promise((resolve, reject) => {
    const requestOptions = {
      protocol: target.protocol,
      hostname: address,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      path: (target.pathname || "/") + (target.search || ""),
      method: String(options.method || "GET").toUpperCase(),
      headers,
      agent: false
    };
    if (target.protocol === "https:") requestOptions.servername = target.hostname;
    const request = client.request(requestOptions, (response) => resolve(nodeResponse(response, target.toString())));
    const abort = () => request.destroy(createError(504, "上游请求已取消"));
    request.once("error", reject);
    if (options.signal) {
      if (options.signal.aborted) return abort();
      options.signal.addEventListener("abort", abort, { once: true });
    }
    if (body !== undefined) request.write(body);
    request.end();
  });
}

async function dnsFallbackFetch(target, options, originalError, preferredAddress = "", cached = false) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(target.hostname)) throw originalError;
  let current = target;
  let currentOptions = { ...options };
  for (let count = 0; count <= 5; count++) {
    let address = current.hostname.toLowerCase() === target.hostname.toLowerCase() ? preferredAddress : "";
    if (!address) {
      const remembered = publicDnsCache.get(current.hostname.toLowerCase());
      address = remembered && remembered.expiresAt > Date.now() ? remembered.address : "";
    }
    if (!address) {
      try {
        address = await resolvePublicIpv4(current.hostname);
        rememberPublicIpv4(current.hostname, address);
      } catch (error) {
        throw createError(502, "DNS 解析失败：" + current.hostname + "（默认 DNS 和公网 DNS 均失败：" + error.message + "）");
      }
    }
    if (!cached || current.hostname.toLowerCase() !== target.hostname.toLowerCase()) {
      log("使用公网 DNS 回退访问上游", { host: current.hostname, address });
    }
    const response = await directIpRequest(current, currentOptions, address);
    const location = response.headers.get("location");
    if (String(currentOptions.redirect || "follow").toLowerCase() !== "follow" ||
        !location || ![301, 302, 303, 307, 308].includes(response.status) || count === 5) return response;
    const next = new URL(location, current);
    if ([301, 302, 303].includes(response.status) && !["GET", "HEAD"].includes(String(currentOptions.method || "GET").toUpperCase())) {
      currentOptions = { ...currentOptions, method: "GET" };
      delete currentOptions.body;
    }
    response.body?.resume?.();
    current = next;
    preferredAddress = "";
    cached = false;
  }
  throw originalError;
}

function json(res, status, value, headers = {}) {
  const body = JSON.stringify(value,(_key,item)=>typeof item==='string'?maskGithubSecrets(item):item);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...headers
  });
  res.end(body);
}

function text(res, status, value, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, { "content-type": contentType, "content-length": Buffer.byteLength(value) });
  res.end(value);
}

function errorResponse(res, error) {
  const status = Number(error?.statusCode || 500);
  const message = error instanceof Error ? error.message : String(error);
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    log("响应传输中断，已关闭当前连接", { message });
  } else {
    log("request failed", { status, message });
  }
  // Android Bridge documents `error`; the management page also consumes
  // `message`, so expose both names for compatible diagnostics.
  writeRequestError(res, status, message, json);
}

function createError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function readJsonBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2 * 1024 * 1024) throw createError(413, "请求体过大");
  }
  if (!body.trim()) return {};
  try {
    const parsed=JSON.parse(body);
    const context=requestContext.getStore();
    if(context&&parsed&&typeof parsed==='object'){
      Object.assign(context,{action:parsed.action,siteKey:parsed.siteKey,source:tvboxSites.find(x=>x.key===parsed.siteKey)?.name,keyword:parsed.keyword,resourceId:parsed.action==='player'?crypto.createHash('sha256').update(String(parsed.id||'')).digest('hex').slice(0,16):parsed.id,flag:parsed.flag});
      if(['/api/spider','/api/fallback'].includes(context.path))log('请求开始');
    }
    return parsed;
  } catch {
    throw createError(400, "JSON 格式错误");
  }
}

function normalizeConfig(value) {
  const configUrls = Array.isArray(value?.configUrls) ? value.configUrls.map((item, index) => {
    const sourceUrl = typeof item === "string" ? item.trim() : String(item?.url || "").trim();
    if (!isCatNodeSubscription(sourceUrl)) throw createError(400, "订阅地址无效，请填写 HTTP/HTTPS 或 github:// 的 Cat JS 订阅地址");
    const id = String(typeof item === "string" ? index : item?.id ?? index);
    let defaultName = id;
    try { defaultName = new URL(sourceUrl).hostname || id; } catch {}
    return {
      id,
      name: String(typeof item === "string" ? defaultName : item?.name || defaultName).trim() || defaultName,
      url: sourceUrl,
      enabled: typeof item === "string" ? true : item?.enabled !== false
    };
  }) : [];
  const playMode = ["redirect", "proxy"].includes(value?.settings?.playMode) ? value.settings.playMode : "proxy";
  const defaultSiteId = String(value?.settings?.defaultSiteId || "");
  const refreshMinutes = Math.min(1440, Math.max(5, Number(value?.refreshMinutes || 60)));
  // `sites` remains an empty internal compatibility slot for the old /vod
  // handlers. New configurations never accept or expose AList site records.
  const activeId = configUrls.some(item => item.id === String(value?.activeId)) ? String(value.activeId) : (configUrls[0]?.id || "");
  return { settings: { playMode, defaultSiteId }, configUrls, refreshMinutes, sites: [], activeId, deviceSelections: value?.deviceSelections || {}, revision: Number(value?.revision || 0) };
}

function selectedSubscriptionId() {
 const client=requestContext.getStore()?.clientId;
 return client ? (config.deviceSelections?.[client] || config.activeId) : config.activeId;
}
function activeTvboxSites() {
  // AList 源不属于任何订阅，但必须一直可选，所以先并入再按订阅过滤。
  const sites = withAlistSite(tvboxSites);
  const active = selectedSubscriptionId();
  return sites.filter(site => (site.runtime === 'alist' || site.configId === active) && !isCatSetupSite(site));
}

function subscriptionCatalog() {
  return {
    version: VERSION,
    activeId: selectedSubscriptionId() || "", revision: config.revision || 0,
    bridge: bridgeHealth(),
    sources: config.configUrls.map(item => {
      const status = configStatuses.find(status => status.id === item.id);
      return { ...item, active: item.id === selectedSubscriptionId(), state: ({ok:"ready",refreshing:"fetching"})[status?.state] || status?.state || "pending",
        siteCount: tvboxSites.filter(site => site.configId === item.id && !isCatSetupSite(site)).length,
        nextRetryAt: status?.nextRetryAt || null,
        error: ["error", "stale"].includes(status?.state) ? status.message : "" };
    })
  };
}

function bridgeHealth() {
  const status = configStatuses.find(item => item.id === selectedSubscriptionId());
  const count = activeTvboxSites().length;
  return { state: count ? "ready" : status?.state === "refreshing" ? "loading" : "error",
    message: count ? "配置已加载" : status?.message || "请添加订阅源", sources: count,
    url: config.configUrls.find(item => item.id === selectedSubscriptionId())?.url || "" };
}

async function subscriptionAction(body) {
  const id = String(body.id || "");
  if (body.action === "select") {
    const target = config.configUrls.find(item => item.id === id && item.enabled);
    if (!target) throw createError(404, "订阅源不存在或已停用");
    if (!tvboxSites.some(site => site.configId === id)) throw createError(409, "订阅尚未抓取成功，请等待抓取完成后切换");
    const client=requestContext.getStore()?.clientId;
    if(!client) throw createError(400,'缺少设备标识');
    await saveConfig({...config,deviceSelections:{...config.deviceSelections,[client]:id}});
    return { ...subscriptionCatalog(), accepted: true };
  }
  if (body.action === "save") {
    const previous=config.configUrls.find(item=>item.id===id);if(previous && body.url===maskGithubSecrets(previous.url))body.url=previous.url;
    if(!isCatNodeSubscription(String(body.url||'')))throw createError(400,'只支持 Cat Node .js 或 .js.md5 订阅，不支持 JSON 订阅');
    const nextId = id || crypto.randomUUID();
    const entries = config.configUrls.filter(item => item.id !== nextId);
    entries.push({ id: nextId, name: String(body.name || ""), url: String(body.url || ""), enabled: true });
    await saveAndRefresh({ ...config, configUrls: entries }, nextId);
    return { ...subscriptionCatalog(), accepted: true };
  }
  if (body.action === "delete") {
    if (!config.configUrls.some(item => item.id === id)) throw createError(404, "订阅源不存在");
    const entries = config.configUrls.filter(item => item.id !== id);
    cancelCatalogRefresh(id, "订阅已删除");
    await saveConfig({ ...config, configUrls: entries, revision: (config.revision || 0) + 1 });
    tvboxSites = tvboxSites.filter(site => site.configId !== id);
    catalogCache.delete(id);
    configMetadata.delete(id);
    configStatuses = configStatuses.filter(status => status.id !== id);
    await saveCatalogCache();
    return { ...subscriptionCatalog(), accepted: true };
  }
  if (body.action === "reload") {
    startCatalogRefresh();
    return { ...subscriptionCatalog(), accepted: true };
  }
  // 2026-12-06：后台"查看站点"按钮没有实际作用，改为按源"刷新站点"——
  // 只重新抓取指定订阅，不整体重刷，速度更快也不会打断其它源的缓存。
  if (body.action === "refresh") {
    if (id && !config.configUrls.some(item => item.id === id)) throw createError(404, "订阅源不存在");
    startCatalogRefresh(id);
    return { ...subscriptionCatalog(), accepted: true };
  }
  throw createError(400, "未知订阅操作");
}

function publicConfig() {
  return {
    version: VERSION,
    activeId: config.activeId, revision: config.revision,
    settings: config.settings,
    configUrls: config.configUrls,
    refreshMinutes: config.refreshMinutes,
    sources: withAlistSite(tvboxSites).filter(site=>!isCatSetupSite(site)).map((site) => bridgeSource(site)),
    sourceErrors: sourceCatalogErrors,
    configStatuses,
    network: { proxy: proxyStatus() }
  };
}

async function saveConfig(next) {
  if((next.configUrls||[]).some(item=>!isCatNodeSubscription(typeof item==='string'?item:item.url)))throw createError(400,'只支持 Cat Node .js 或 .js.md5 订阅，不支持 JSON 订阅');
  config = normalizeConfig(next);
  await fs.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
  await fs.writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  log("TVBox configuration saved", { configUrls: config.configUrls.length });
}

async function saveAndRefresh(next, refreshId = "") {
  await saveConfig(next);
  scheduleCatalogRefresh();
  startCatalogRefresh(refreshId);
  return publicConfig();
}

function isRefreshAbort(error, signal) {
  return Boolean(signal?.aborted) || error?.name === "AbortError" || error?.cause?.name === "AbortError";
}

function markRefreshCancelled(onlyId, message = "已取消抓取") {
  for (const status of configStatuses) {
    if (onlyId && status.id !== onlyId) continue;
    if (status.state === "refreshing") {
      status.state = "cancelled";
      status.message = message;
      status.cancelledAt = new Date().toISOString();
    }
  }
}

function cancelCatalogRefresh(onlyId = "", message = "已取消抓取") {
  if (!catalogRefreshJob) return false;
  // A full refresh includes every row, so an edit to any row cancels it.
  if (onlyId && catalogRefreshJob.onlyId && catalogRefreshJob.onlyId !== onlyId) return false;
  catalogRefreshJob.controller.abort();
  markRefreshCancelled(catalogRefreshJob.onlyId || onlyId, message);
  return true;
}

function startCatalogRefresh(onlyId = "") {
  cancelCatalogRefresh("", "被新的订阅操作取消");
  const controller = new AbortController();
  const job = { onlyId, controller, startedAt: Date.now() };
  catalogRefreshJob = job;
  // Management requests must return immediately. A broken URL is handled by
  // the background job and must never lock the add/edit form.
  void refreshTvboxCatalog(onlyId, controller.signal)
    .catch((error) => {
      if (!isRefreshAbort(error, controller.signal)) log("后台订阅刷新失败", { id: onlyId || "all", message: error.message });
    })
    .finally(() => { if (catalogRefreshJob === job) catalogRefreshJob = undefined; });
}

async function loadConfig() {
  try {
    config = normalizeConfig(JSON.parse(await fs.readFile(CONFIG_PATH, "utf8")));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await saveConfig({ settings: { playMode: "proxy", defaultSiteId: "" }, configUrls: [], refreshMinutes: 60 });
  }
  const entries=config.configUrls.filter(item=>isCatNodeSubscription(item.url));
  if(entries.length!==config.configUrls.length)await saveConfig({...config,configUrls:entries,activeId:entries.some(item=>item.id===config.activeId)?config.activeId:(entries[0]?.id||''),revision:(config.revision||0)+1});
}

async function loadCatalogCache() {
  try {
    const value = JSON.parse(await fs.readFile(CATALOG_CACHE_PATH, "utf8"));
    for (const [id, item] of Object.entries(value || {})) {
      if (isCatNodeSubscription(item?.url) && Array.isArray(item.sites)) catalogCache.set(String(id), {...item, sites:item.sites.filter(site=>site.runtime==='cat-node' && site.runtimeBase)});
    }
  } catch (error) {
    if (error?.code !== "ENOENT") log("解析缓存读取失败", { message: error.message });
  }
}

async function saveCatalogCache() {
  const value = Object.fromEntries(catalogCache.entries());
  await fs.mkdir(path.dirname(CATALOG_CACHE_PATH), { recursive: true });
  await fs.writeFile(CATALOG_CACHE_PATH, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function restoreCatalogCache() {
  const restored = [];
  const statuses = [];
  for (const item of config.configUrls) {
    const cached = catalogCache.get(item.id);
    if (item.enabled && cached?.url === item.url && cached.sites?.length) {
      restored.push(...cached.sites.map((site) => ({ ...site, configName: item.name })));
      configMetadata.set(item.id, cached.metadata || { parses: [], lives: [], rules: [] });
      statuses.push({ id: item.id, name: item.name, url: item.url, enabled: true, state: "stale", message: `使用上次成功缓存（${cached.sites.length} 个源），正在刷新`, sourceCount: cached.sites.length, cachedAt: cached.savedAt || null, fetchedAt: null });
    } else {
      statuses.push({ id: item.id, name: item.name, url: item.url, enabled: item.enabled, state: item.enabled ? "refreshing" : "disabled", message: item.enabled ? "正在抓取…" : "已停用", sourceCount: 0, fetchedAt: null });
    }
  }
  tvboxSites = withAlistSite(restored);
  configStatuses = statuses;
}

function requireAdmin(req) {
  if (!ADMIN_TOKEN) return;
  const supplied = String(req.headers["x-admin-token"] || "").trim();
  if (supplied !== ADMIN_TOKEN) throw createError(401, "需要管理令牌");
}

function publicBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const protocol = forwarded || "http";
  return `${protocol}://${req.headers.host || `localhost:${PORT}`}`;
}

function isDockerExecutableTvboxSite(site){
  if(site.runtime==='alist')return !!alistSite;
  return site.runtime==='cat-node' && catNodeEnabled();
}

async function fetchConfigUrl(configUrl, signal) {
 if(!isCatNodeSubscription(configUrl))throw createError(400,'只支持 Cat Node .js 或 .js.md5 订阅，不支持 JSON 订阅');
 if(!catNodeEnabled())throw createError(503,'Cat Node 服务未启用');
 return {sites:await catNodeCatalog(remoteFetch,signal,configUrl),metadata:{parses:[],lives:[],rules:[]},status:200,finalUrl:configUrl,contentType:'application/javascript'};
}

async function refreshTvboxCatalog(onlyId = "", signal) {
  const next = [];
  const errors = onlyId ? sourceCatalogErrors.filter((item) => item.id !== onlyId) : [];
  if (!onlyId) configMetadata.clear();
  else configMetadata.delete(onlyId);
  const previousStatuses = new Map(configStatuses.map((item) => [item.id, item]));
  const statuses = config.configUrls.map((configItem) => {
    const previous = previousStatuses.get(configItem.id);
    if (onlyId && configItem.id !== onlyId && previous) return previous;
    return {
    id: configItem.id,
    name: configItem.name,
    url: configItem.url,
    enabled: configItem.enabled,
    state: configItem.enabled ? "refreshing" : "disabled",
    message: configItem.enabled ? "正在抓取…" : "已停用",
    sourceCount: 0,
    failureCount: previous?.failureCount || 0,
    fetchedAt: null
    };
  });
  if (onlyId) next.push(...tvboxSites.filter((site) => site.configId !== onlyId));
  configStatuses = statuses;
  const targets = onlyId ? config.configUrls.filter((item) => item.id === onlyId) : config.configUrls;
  for (const configItem of targets) {
    const status = statuses.find((item) => item.id === configItem.id);
    if (!configItem.enabled) continue;
    try {
      const result = await fetchConfigUrl(configItem.url, signal);
      if(signal?.aborted) return publicConfig();
      const sites = result.sites;
      configMetadata.set(configItem.id, result.metadata || { parses: [], lives: [], rules: [] });
      const mappedSites = [];
      for (const site of sites) {
        // Do not merge or deduplicate sources from different configuration
        // addresses. Prefixing the key keeps each source independently
        // addressable by Bridge even when two configs use the same raw key.
        const rawKey = site.key || "site";
        const key = `${configItem.id}:${rawKey}`;
        mappedSites.push({
          ...site,
          key,
          rawKey,
          configId: configItem.id,
          configName: configItem.name
        });
      }
      next.push(...mappedSites);
      const previousSites=tvboxSites.filter(site=>site.configId===configItem.id);
      tvboxSites=[...tvboxSites.filter(site=>site.configId!==configItem.id && config.configUrls.some(item=>item.id===site.configId && item.enabled)),...mappedSites];
      if(previousSites.length && config.activeId===configItem.id && JSON.stringify(previousSites)!==JSON.stringify(mappedSites)) {
        await saveConfig({...config,revision:(config.revision||0)+1});
      }
      catalogCache.set(configItem.id, { url: configItem.url, sites: mappedSites, metadata: result.metadata || { parses: [], lives: [], rules: [] }, savedAt: new Date().toISOString() });
      status.state = "ok";
      status.failureCount = 0;
      status.nextRetryAt = null;
      status.message = `抓取成功，解析 ${sites.length} 个源`;
      status.sourceCount = sites.length;
      status.httpStatus = result.status;
      status.finalUrl = result.finalUrl;
      status.contentType = result.contentType;
      status.fetchedAt = new Date().toISOString();
      log("TVBox 配置已刷新", { id: configItem.id, url: configItem.url, sources: sites.length });
    } catch (error) {
      if (isRefreshAbort(error, signal)) {
        status.state = "cancelled";
        status.message = "已取消抓取";
        status.cancelledAt = new Date().toISOString();
        log("TVBox 配置抓取已取消", { id: configItem.id, url: configItem.url });
        // Do not publish the partially assembled catalogue.  Keeping the
        // previous successful data means cancelling a slow or mistyped URL
        // cannot make unrelated subscriptions disappear from OKBOX.
        return publicConfig();
      }
      const message = error.message || "抓取失败";
      const cached = catalogCache.get(configItem.id);
      status.state = "error";
      status.failureCount = (status.failureCount || 0) + 1;
      status.nextRetryAt = Date.now() + retryDelay(status.failureCount);
      status.message = message;
      status.fetchedAt = new Date().toISOString();
      if (cached?.url === configItem.url && cached.sites?.length) {
        const cachedSites = cached.sites.map((site) => ({ ...site, configName: configItem.name }));
        next.push(...cachedSites);
        configMetadata.set(configItem.id, cached.metadata || { parses: [], lives: [], rules: [] });
        status.state = "stale";
        status.message = `抓取失败，沿用上次成功缓存（${cachedSites.length} 个源）：${message}`;
        status.sourceCount = cachedSites.length;
        status.cachedAt = cached.savedAt || null;
      }
      errors.push({ id: configItem.id, name: configItem.name, url: configItem.url, message });
      log("TVBox 配置刷新失败", { id: configItem.id, url: configItem.url, message });
    }
  }
  if(signal?.aborted)return publicConfig();
  tvboxSites = withAlistSite(next);
  sourceCatalogErrors = errors;
  configStatuses = statuses;
  await saveCatalogCache().catch((error) => log("解析缓存保存失败", { message: error.message }));
  return publicConfig();
}

function scheduleCatalogRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  // Check subscription freshness, not video pages. Never cancel an in-flight
  // user operation just because an automatic timer fired.
  refreshTimer = setInterval(() => {
    if(catalogRefreshJob)return;
    const now=Date.now();
    const due=config.configUrls.find(item=>item.enabled && refreshDue(configStatuses.find(s=>s.id===item.id),now,config.refreshMinutes));
    if(due)startCatalogRefresh(due.id);
  },15000);
}

function tvboxSite(key) {
  const site = tvboxSites.find((item) => item.key === String(key || ""));
  if (!site || isCatSetupSite(site)) throw createError(404, "TVBox 源不存在或配置尚未刷新");
  return site;
}

function tvboxResult(value) {
  if (!value || typeof value !== "object") throw createError(502, "TVBox 源返回了无效数据");
  if (value.code === undefined && value.list === undefined && value.vod_list === undefined && value.data === undefined && value.class === undefined) {
    return { code: 1, msg: "", page: 1, pagecount: 1, limit: 100, total: 0, list: [] };
  }
  return value;
}

function normalizeHttpHeaders(value) {
  if (value && typeof value === "object") return value;
  const textValue = String(value || "").trim();
  if (!textValue) return {};
  try {
    const parsed = JSON.parse(textValue);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return Object.fromEntries(textValue.split(/[&|\n]/).map((item) => item.trim()).filter(Boolean).map((item) => {
    const index = item.indexOf("=");
    return index > 0 ? [item.slice(0, index).trim(), item.slice(index + 1).trim()] : [item, ""];
  }));
}

function bridgeSource(site) {
  return {
    key: site.key || site.id,
    name: site.name,
    type: Number(site.type || 3),
    searchable: site.searchable ? 1 : 0,
    quickSearch: site.searchable ? 1 : 0,
    filterable: site.filterable ? 1 : 0,
    verification:site.verification===true,
    runtime: site.runtime || "unknown",
    nodeCrawler: nodeCrawlerStatus(site),
    catAdapter: site.runtime==='cat-node',
    dockerExecutable: isDockerExecutableTvboxSite(site),
    configId: site.configId || "",
    sourceUrl: site.sourceUrl || "",
    rawKey: site.rawKey || site.key || site.id || ""
  };
}

// 令牌编解码全部交给 runtime/media-token.mjs：
// issue() 生成自包含签名令牌，resolve() 验签还原 entry（重启后仍有效）。
function mediaToken(entry) {
  return mediaTokenCodec.issue(entry);
}

function getMediaToken(token) {
  const entry = mediaTokenCodec.resolve(token);
  if (!entry) throw createError(404, "播放地址已过期，请重新打开视频");
  return entry;
}

// 网关自己发的地址（/api/media）或回环地址不该再当成"直链"下发，
// 它们要么本来就该由本机代理，要么手机根本访问不到。
function isOwnMediaUrl(req,url){
 try{
  const target=new URL(url),base=new URL(publicBaseUrl(req));
  if(target.host===base.host)return true;
  return ['127.0.0.1','localhost','0.0.0.0','::1'].includes(target.hostname);
 }catch{return true;}
}

async function bridgeTvboxRuntimePlayer(req,request,site){
 // 记住这个站点落在哪个 cat 运行时上：播放结束时只重置这一个，避免全量
 // 重置把别的会话一起打断（2026-12-05 23:02 现场就是 4 个运行时被一起杀）。
 if(!isDj92Site(site)&&!aliEpisode(request.id))rememberCatRuntime(site);
 if(!isDj92Site(site)&&!aliEpisode(request.id)){await pendingAccountSync;await syncCatAccounts(site.runtimeBase);}
 let value;
 try{
  value=aliEpisode(request.id)?await aliPlayback.play(request.id):isDj92Site(site)?await dj92Request(request,remoteFetch):await catNodeRequest(site,request,remoteFetch);
 }catch(error){
  // 播放失败顺手做一次账号失效复检：上游一句"请重新登录"过去只能等到用户
  // 主动去点检查，现在当天就能在账号列表里标红。
  void recheckAccountAfterPlaybackError(error, site);
  throw error;
 }
 if(Number(value?.parse)||Number(value?.jx))value=await resolvePlayerPage(value,remoteFetch,normalizeHttpHeaders(value.header||value.headers));
 const url=String(value?.url||value?.streamUrl||'').trim();if(!/^https?:\/\//i.test(url))throw createError(502,'Cat Node 没有返回 HTTP 播放地址');
 // 源站/解析服务给的提示（msg）原先直接丢掉，出问题时只剩一句通用报错。
 // 记进网关日志，排障时能看到源站到底说了什么；不改变下发内容。
 const notice=String(value?.msg||'').trim();if(notice)log('片源提示',{message:notice.slice(0,160),site:site.name});
 // 直连优先：把 cat 的 /proxy/<provider>/<uuid> 换成网盘 CDN 真实地址，
 // 播放器这一跳就到 CDN，字节不再经 NAS。探不通就退回 /api/media，行为不变。
 if(CAT_DIRECT_ENABLED&&/\/proxy\/[A-Za-z0-9_]+\/[0-9a-fA-F-]{16,64}/.test(url)){
  const direct=await resolveCatDirectLink({proxyUrl:url,signal:req?.signal?AbortSignal.any([req.signal,AbortSignal.timeout(9000)]):AbortSignal.timeout(9000)}).catch(()=>null);
  if(direct){
   const directResult=mediaClientResult({...value,url:direct.url},direct.url);
   // 直连时把防盗链需要的头一起下发，App 会在 mpv 的 http-header-fields
   // 里带上；否则百度/夸克 CDN 会 403，又得退回 NAS 代理。
   if(direct.headerFields)directResult.headerFields=direct.headerFields;
   log('直连下发',{site:site.name,host:(()=>{try{return new URL(direct.url).host;}catch{return '';}})()});
   return directResult;
  }
  // 直连拿不到也要留下痕迹：到底是子进程里没建档（查表 miss）还是探活没过，
  // 2026-12-06 现场就是"补丁日志 direct=true 但查表 404"互相矛盾，靠这条定位。
  else log('直连未命中',{site:site.name});
 }
 // 片源本身就给绝对地址（普通网页源/直链源）：同样直接下发，别再包一层代理。
 // 判定只看"带上播放器会带的这几个头能不能拿到 200/206"，不再要求裸连也通
 // —— 防盗链源本来就只认 Referer/UA，裸探失败不代表手机播不了。
 if(CAT_DIRECT_ENABLED&&!isOwnMediaUrl(req,url)&&!/\/(proxy|api\/media)\//.test(new URL(url).pathname)){
  const allHeaders=normalizeHttpHeaders(value.header||value.headers);
  const safe=pickPlayHeaders(allHeaders);
  if(await probePlayable({url,headers:safe,fetcher:remoteFetch,signal:AbortSignal.timeout(7000)})){
   const directResult=mediaClientResult({...value,url},url);
   const headerFields=toHeaderFields(safe);
   if(headerFields)directResult.headerFields=headerFields;
   log('直连下发',{site:site.name,host:(()=>{try{return new URL(url).host;}catch{return '';}})()});
   return directResult;
  }
  // 2026-12-06 夸克极速现场：转码 CDN（video-play-c-*.pds.quark.cn）只认 Cookie，
  // SAFE_PLAY_HEADERS 不含 cookie 导致探活 403，静默落回 /api/media 令牌壳，
  // 又踩回"playback-end 重置会话 → 令牌 404 → 取流中断"的老坑。
  // 补上 Cookie 再探一次：能过就直链下发，Cookie 只随播放地址进用户自己的
  // 播放器（mpv http-header-fields），不出网关、不落盘。
  const withCookie={...safe};
  for(const [key,val] of Object.entries(allHeaders)){
   if(String(key).toLowerCase()!=='cookie')continue;
   const text=String(val??'').trim();
   if(text&&!/[\r\n]/.test(text))withCookie[key]=text;
  }
  if(Object.keys(withCookie).length>Object.keys(safe).length
   &&await probePlayable({url,headers:withCookie,fetcher:remoteFetch,signal:AbortSignal.timeout(7000)})){
   const directResult=mediaClientResult({...value,url},url);
   const headerFields=toHeaderFields(withCookie,['cookie']);
   if(headerFields)directResult.headerFields=headerFields;
   log('直连下发',{site:site.name,host:(()=>{try{return new URL(url).host;}catch{return '';}})(),cookieProbe:'1'});
   return directResult;
  }
 }
 // 最后的兜底分两类：
 // ① cat 运行时的 /r/<rid>/… 地址：直接透传给播放器（/r/ 公网路由），
 //    不再包 /api/media 令牌壳——运行时被 playback-end 重置后旧令牌指向的
 //    会话立刻 404（2026-12-06 玩偶夸克现场），而 /r 地址自包含（pst）、
 //    无令牌、child 重启后仍有效。
 // ② 其它地址（HLS、普通代理源）：继续用令牌壳，行为不变。
 try {
  const parsed = new URL(url);
  if (/^\/r\/[a-f0-9]{24}\//.test(parsed.pathname)) {
   const proxyUrl = publicBaseUrl(req) + parsed.pathname + parsed.search;
   const passthrough = mediaClientResult({ ...value, url: proxyUrl }, proxyUrl);
   const headerFields = toHeaderFields(normalizeHttpHeaders(value.header || value.headers));
   if (headerFields) passthrough.headerFields = headerFields;
   log('运行时透传下发', { site: site.name });
   return passthrough;
  }
 } catch {}
 const token=mediaToken({url,siteId:site.key,resourcePath:url,headers:normalizeHttpHeaders(value.header||value.headers),transform:value.mediaTransform});
 return mediaClientResult(value,publicBaseUrl(req)+'/api/media?token='+encodeURIComponent(token));
}

// 目录类响应的短期缓存：网盘源取一次详情要 10 秒（要枚举上千集），
// 用户从详情页返回、重进、或播放前再取一次时不该再等一遍。
// 只缓存成功的 home/category/search/detail，播放结果绝不缓存。
const spiderResponseCache = new Map();
const SPIDER_CACHE_TTL_MS = { home: 45e3, category: 30e3, search: 60e3, detail: 120e3 };
function spiderCacheKey(site, request) {
  const action = String(request.action || '');
  if (!SPIDER_CACHE_TTL_MS[action]) return '';
  if (request.noCache === true || request.refresh === true) return '';
  const filters = request.extend ? JSON.stringify(request.extend) : '';
  return [site.key, action, request.id || '', request.categoryId || '', request.page || '', request.keyword || '', filters].join('|');
}
function spiderCacheGet(key) {
  const hit = key ? spiderResponseCache.get(key) : undefined;
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) { spiderResponseCache.delete(key); return null; }
  hit.expiresAt = Date.now() + hit.ttl; // 命中后续期，连续翻页不会反复打源站
  return hit.value;
}
function spiderCacheSet(key, value) {
  if (!key) return;
  const ttl = SPIDER_CACHE_TTL_MS[key.split('|')[1]] || 0;
  if (!ttl) return;
  if (spiderResponseCache.size >= 240) {
    const oldest = spiderResponseCache.keys().next().value;
    spiderResponseCache.delete(oldest);
  }
  spiderResponseCache.set(key, { value, ttl, expiresAt: Date.now() + ttl });
}

async function bridgeTvboxSpider(req,request,site){
 if(site.runtime==='alist'){
   // AList 源：解析和换链都交给 AList，播放直接给 /d/ 直链（或网盘 raw_url），
   // 网关只转发 JSON，不代理任何字节。和 alist-tvbox 的形态一致。
   const action=String(request.action||'');
   const page=Number(request.page)||1;
   if(action==='home')return tvboxResult(await alistSite.home());
   if(action==='category')return tvboxResult(await alistSite.category(request.categoryId||request.tid,page));
   if(action==='search')return tvboxResult(await alistSite.search(request.keyword||request.wd,page));
   if(action==='detail')return tvboxResult(await alistSite.detail(request.id));
   if(action==='player'){
     const played=await alistSite.play(request.id||request.flag);
     const url=String(played?.url||'');
     if(!/^https?:\/\//i.test(url))throw createError(502,'AList 没有返回可播放地址');
     // 客户端读 streamUrl；这里必须是直链，不能再包成 /api/media。
     // 直链接的是网盘 CDN，播放器这一跳就到底，字节不经过网关也不经过 AList。
     const out={url,streamUrl:url,parse:0,jx:0,msg:''};
     if(played?.headers&&Object.keys(played.headers).length)out.headers=played.headers;
     return out;
   }
   throw createError(400,`AList 不支持的操作：${action||'空'}`);
 }
 if(!isDockerExecutableTvboxSite(site))throw createError(501,`源“${site.name}”尚未匹配 Cat Node 适配器`);
 if(request.action==='player')return bridgeTvboxRuntimePlayer(req,request,site);
 if(request.action==='detail'&&aliShare(request.id))return tvboxResult(await aliPlayback.detail(request.id));
 // 账号同步只为取凭据，但它决定"受保护目录能不能读"（私有阿里/UC 列表），
 // 所以仍然等：先等后台同步，再做一次按 runtime 的同步。为了不让详情页被拖慢，
 // 最近 20 秒内同步成功过的 runtime 直接跳过这一轮。
 if(!isDj92Site(site)){
   // 启动时那次全量同步要把所有 runtime 的账号都推一遍，可能要几十秒。
   // 详情页最多陪它等 3 秒；真正决定"能不能读私有目录"的是下面这一次
   // 按 runtime 的同步，它仍然必须成功，失败就直接抛出去，
   // 绝不能拿没凭据的请求去撞受保护目录（有测试守着这条）。
   await Promise.race([pendingAccountSync.catch(()=>{}),new Promise(resolve=>setTimeout(resolve,3000))]);
   const lastSync=catAccountSyncAt.get(site.runtimeBase)||0;
   if(Date.now()-lastSync>20000){await syncCatAccounts(site.runtimeBase);catAccountSyncAt.set(site.runtimeBase,Date.now());}
 }
 const cacheKey=spiderCacheKey(site,request),cached=spiderCacheGet(cacheKey);
 if(cached)return tvboxResult(rewriteCatPosters(cached,site,url=>publicBaseUrl(req)+'/api/media?token='+
   encodeURIComponent(mediaToken({url,siteId:site.key,headers:{}}))));
 const value=isDj92Site(site)?await dj92Request(request,remoteFetch):await catNodeRequest(site,request,remoteFetch);
 rememberCatRuntime(site);
 spiderCacheSet(cacheKey,value);
 return tvboxResult(rewriteCatPosters(value,site,url=>publicBaseUrl(req)+'/api/media?token='+
   encodeURIComponent(mediaToken({url,siteId:site.key,headers:{}}))));
}

// ---- Cat 运行时按播放事件重置（对齐 TVBox 的"干净实例"）----
// 为什么需要：cat 的 vod_cache 在客户端中途断开后会留下僵尸下载任务，对着
// 已删除的 .dl 每 0.3 秒重试且永不退出，最终把运行时拖到站点路由都 404
// （2026-12-05 22:20~22:32 现场）。TVBox 把 cat 跑在手机进程里，退出播放
// 就天然清空；我们的 cat 跑在 NAS 上长驻，必须显式清。
// 规则：所有 /api/media 取流请求结束后，若连续 CAT_IDLE_RESET_MS 没有新的
// 取流请求，就停子进程 + 清 vod_cache + 重新预热。暂停/缓冲期间播放器仍
// 持有连接或会继续发请求，所以不会把正在看的片子掐断。
// 默认 15 分钟，可用 OKBOX_CAT_IDLE_RESET_MIN 调整（最小 1 分钟）。
// 为什么是 15 而不是 10：App 回前台在后台 ≥10 分钟时会先探活旧地址
// （FOREGROUND_PROBE_BACKGROUND_MS=600000）。探活会打一次 /api/media，
// 这里必须晚于它，否则两边在同一分钟抢跑——探活刚判活，运行时又被重置，
// 用户按播放就吃一次 404。探活本身会把空闲计时推后，等于用户在场就不重置。
// 惰性读取：模块顶层不碰 process，避免 vm 沙箱里的老测试报 process is not defined。
let catIdleResetMsCache = 0;
function catIdleResetMs() {
  if (!catIdleResetMsCache) {
    const minutes = Number(process.env.OKBOX_CAT_IDLE_RESET_MIN || 15);
    catIdleResetMsCache = Math.max(60000, (Number.isFinite(minutes) && minutes > 0 ? minutes : 15) * 60 * 1000);
  }
  return catIdleResetMsCache;
}
let mediaInFlight = 0;
let mediaIdleTimer = null;
let mediaActiveSinceReset = false;

function catLoaderBase() {
  return String(process.env.CAT_NODE_URL || '').replace(/\/+$/, '');
}

// 从站点运行地址里取出 cat 运行时 id（.../r/<24hex>），用于"只重置真正用过
// 的那个运行时"。全量重置 4 个运行时会把无关会话一起打断，而且预热要 30 秒
// 以上（实测 fetch 超时）。
const catRuntimeBySite = new Map();
let lastCatRuntimeId = '';

function rememberCatRuntime(site) {
  const id = /\/r\/([a-f0-9]{24})/.exec(String(site?.runtimeBase || ''))?.[1];
  if (!id) return '';
  catRuntimeBySite.set(site.key, id);
  lastCatRuntimeId = id;
  return id;
}

async function resetCatRuntimes(reason, runtimeId) {
  const base = catLoaderBase();
  if (!base) return false;
  try {
    const response = await fetch(base + '/__okbox/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(runtimeId ? { reason, id: runtimeId } : { reason }),
      signal: AbortSignal.timeout(90000)
    });
    const result = await response.json().catch(() => ({}));
    log('Cat运行时重置完成', { reason, runtimeId: runtimeId || 'all', status: response.status, reset: result.reset });
    return response.ok;
  } catch (error) {
    log('Cat运行时重置失败', { reason, runtimeId: runtimeId || 'all', code: error.code || '', message: String(error.message || error).slice(0, 160) });
    return false;
  }
}

function noteMediaStart() {
  mediaInFlight += 1;
  mediaActiveSinceReset = true;
  if (mediaIdleTimer) {
    clearTimeout(mediaIdleTimer);
    mediaIdleTimer = null;
  }
}

function noteMediaEnd() {
  mediaInFlight = Math.max(0, mediaInFlight - 1);
  if (mediaInFlight > 0) return;
  if (!mediaActiveSinceReset) return;
  scheduleCatReset('idle', catIdleResetMs());
}

// 排一次延迟重置；Delay 期间只要来新的取流请求（noteMediaStart）就会被取消。
// runtimeId 为空表示全量（只用在"确定没有任何会话"的空闲兜底上）。
function scheduleCatReset(reason, delayMs, runtimeId) {
  if (mediaIdleTimer) clearTimeout(mediaIdleTimer);
  mediaIdleTimer = setTimeout(() => {
    mediaIdleTimer = null;
    if (mediaInFlight > 0) return;
    mediaActiveSinceReset = false;
    void resetCatRuntimes(reason, runtimeId || '');
  }, delayMs);
}

async function bridgeSpider(req, request) {
  const action = String(request.action || "").trim();
  if(['verification','verify'].includes(action))throw createError(400,'源站验证请使用管理接口');
  const remoteSite = withAlistSite(tvboxSites).find((item) => item.key === String(request.siteKey || "").trim());
  if (remoteSite && !isCatSetupSite(remoteSite)) return bridgeTvboxSpider(req, request, remoteSite);
  throw createError(400, `不支持的 Bridge 操作：${action || "空操作"}`);
}

async function proxyMediaToken(req, res, token) {
  const entry = getMediaToken(token);
  // 取流也要刷新"最近使用的运行时"：App 可能直接从历史记录起播（不再走
  // /api/spider），只靠解析记录会错认目标运行时。
  const residentRuntimeId = catRuntimeBySite.get(String(entry.siteId || ''));
  if (residentRuntimeId) lastCatRuntimeId = residentRuntimeId;
  // 播放会话标记：见 noteMediaStart/noteMediaEnd 的注释。
  noteMediaStart();
  res.on('close', noteMediaEnd);
  const headers = { ...(entry.headers || {}) };
  // An open-ended request from byte zero can be served as a full 200 response.
  // The source's PNG prefix must be removed before demuxers sniff the stream.
  // Re-framed TS transforms shift every byte after the stripped prefix, so a
  // byte range taken from the raw source would land mid-packet and desynchronise
  // the client. Serve the whole segment instead of a misaligned slice.
  const reframedTs = ['hhjx-ts','hls-ts'].includes(entry.transform);
  if (req.headers.range && !reframedTs && !entry.url.toLowerCase().includes('.m3u8')) headers.range = req.headers.range;
  // Source-provided request headers are part of its playback contract.
  // Replacing its UA with the client's UA can return an anti-bot page.
  // Otherwise keep the HTTP client's stable default, independent of player UA.
  // Key on the resource actually requested: child segment tokens inherit the
  // parent's resourcePath, so keying on resourcePath would make a segment
  // request hit the cached playlist. Only playlist URLs may use this cache.
  const playlistCacheKey = req.method === 'GET' && entry.url.toLowerCase().includes('.m3u8')
    ? `${entry.siteId || ''}|${entry.url}`
    : '';
  if (playlistCacheKey) {
    const rewrite = mediaPlaylistRewrites.get(playlistCacheKey);
    if (rewrite && rewrite.expiresAt > Date.now()) {
      return text(res, 200, rewrite.output, "application/vnd.apple.mpegurl; charset=utf-8");
    }
    if (rewrite) mediaPlaylistRewrites.delete(playlistCacheKey);
  }
  const cachedPlaylist = req.method === 'GET' && entry.playlist;
  // Cat 运行时的播放地址是它自己的本地缓存服务（/r/<id>/…）。它是"按需下载"的：
  // 播放器要的那一段还没从网盘拉下来时，它直接回 404（ENOENT），而不是等一会儿。
  // 客户端拿到 404 就判死（ExoPlayer/mpv 都是），表现就是"取流中断"。
  // 所以这里不能在 404 上直接放行：等到它把块拉下来（最多 8 秒），
  // 实在没有才回 503 + Retry-After，让播放器当作"暂时不可用"重试，
  // 而不是当成"文件不存在"放弃。
  let catRuntimeMedia = false;try{catRuntimeMedia=/^\/r\/[a-f0-9]{24}\//i.test(new URL(entry.url).pathname);}catch{}
  const headerTimeout = catRuntimeMedia ? 90000 : 30000;
  const mediaRetries = catRuntimeMedia ? 0 : 2;
  const CAT_RETRYABLE = new Set([404, 500, 502, 503, 504, 522, 524]);
  let upstream = cachedPlaylist ? new Response(cachedPlaylist.source,{headers:{'content-type':'application/vnd.apple.mpegurl'}}) : await fetchMediaUpstream(mediaFetch,entry.url,{method:req.method,headers,redirect:'follow'},res,headerTimeout,mediaRetries);
  if(catRuntimeMedia && !cachedPlaylist && CAT_RETRYABLE.has(upstream.status) && req.method !== 'POST'){
    const deadline=Date.now()+8000;
    while(Date.now()<deadline && !res.destroyed && !res.writableEnded && CAT_RETRYABLE.has(upstream.status)){
      try{await upstream.arrayBuffer();}catch{}
      await new Promise(resolve=>setTimeout(resolve,250));
      if(res.destroyed||res.writableEnded)break;
      upstream=await fetchMediaUpstream(mediaFetch,entry.url,{method:req.method,headers,redirect:'follow'},res,headerTimeout,0);
    }
    // 还是没准备好：告诉播放器"稍后再来"，不要告诉它"文件没有"。
    // 还是没准备好：先试一次网盘真实地址（直连补丁能拿到的话，这一块自己就能取，
    // 不用再等 cat 把分片落盘），拿不到才告诉播放器"稍后再来"。
    if(CAT_RETRYABLE.has(upstream.status) && CAT_DIRECT_ENABLED){
      const direct=await resolveCatDirectLink({proxyUrl:entry.url}).catch(()=>null);
      if(direct){
        try{await upstream.arrayBuffer();}catch{}
        const directHeaders={...direct.headers};
        const range=req.headers.range || headers.range;
        if(range)directHeaders.range=range;
        upstream=await fetchMediaUpstream(mediaFetch,direct.url,{method:req.method,headers:directHeaders,redirect:'follow'},res,headerTimeout,0);
      }
    }
    if(CAT_RETRYABLE.has(upstream.status)){
      try{await upstream.arrayBuffer();}catch{}
      upstream=new Response(null,{status:503,headers:{'retry-after':'1'}});
    }
  }
  const contentType = String(upstream.headers.get("content-type") || "").toLowerCase();
  const playlist = contentType.includes("mpegurl") || entry.url.toLowerCase().includes(".m3u8");
  if (req.method === "GET" && playlist && upstream.body) {
    const source = await upstream.text();
    const base = cachedPlaylist?.base || upstream.url || entry.url;
    const vodPlaylist = upstream.ok && source.trimStart().startsWith('#EXTM3U') && source.length<=2*1024*1024 && /#EXT-X-(?:ENDLIST|PLAYLIST-TYPE:VOD)/.test(source);
    if(vodPlaylist) {
      for(const item of mediaPlaylistEntries) if(item.expiresAt<=Date.now()){delete item.playlist;mediaPlaylistEntries.delete(item);}
      if(!mediaPlaylistEntries.has(entry) && mediaPlaylistEntries.size>=16){const oldest=mediaPlaylistEntries.values().next().value;delete oldest.playlist;mediaPlaylistEntries.delete(oldest);}
      entry.playlist={source,base};mediaPlaylistEntries.add(entry);
    }
    const proxyChild = (value) => {
      const candidate = String(value || "").trim();
      if (!candidate) return candidate;
      try {
        const child = new URL(candidate, base).toString();
        const childToken = mediaToken({ url: child, siteId: entry.siteId, resourcePath: entry.resourcePath, headers: entry.headers || {}, transform:entry.transform || 'hls-ts' });
        return `/api/media?token=${encodeURIComponent(childToken)}`;
      } catch {
        return candidate;
      }
    };
    const output = source.split(/\r?\n/).map((line) => {
      const value = line.trim();
      if (!value) return line;
      // HLS uses URI attributes for AES keys, init maps and alternate media.
      // They may be relative paths, so rewriting only non-comment segment
      // lines causes an encrypted playlist to load but fail at decryption.
      if (value.startsWith("#")) {
        return line.replace(/URI=(['"])(.*?)\1/g, (_match, quote, target) => `URI=${quote}${proxyChild(target)}${quote}`);
      }
      return proxyChild(value);
    }).join("\n");
    // Keep a finished VOD playlist stable so a seek/reconnect reuses the same
    // segment URLs instead of invalidating the ones already in flight.
    if (vodPlaylist && playlistCacheKey) {
      if (mediaPlaylistRewrites.size >= 32) {
        const oldest = mediaPlaylistRewrites.keys().next().value;
        mediaPlaylistRewrites.delete(oldest);
      }
      mediaPlaylistRewrites.set(playlistCacheKey, { output, expiresAt: Date.now() + MEDIA_PLAYLIST_REWRITE_TTL });
    }
    return text(res, upstream.ok ? 200 : upstream.status, output, "application/vnd.apple.mpegurl; charset=utf-8");
  }
  if(req.method === "GET" && upstream.status===200 && ['hhjx-ts','hls-ts'].includes(entry.transform) && upstream.body) return streamTsMedia(upstream,res);
  const outputHeaders = {};
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag", "retry-after"]) {
    const value = upstream.headers.get(name);
    if (value) outputHeaders[name] = value;
  }
  res.writeHead(upstream.status, outputHeaders);
  if (req.method === "HEAD" || !upstream.body) return res.end();
  await forwardMediaBody(upstream,res,15000,()=>log('媒体上游空闲超时',{path:String(req.url||'').slice(0,80)}));
}

// Cat 运行时播放地址的公网透传（/r/<rid>/spider/.../proxy/...?pst=…）。
// 2026-12-06 现场结论：直链探活失败时如果下发 /api/media 令牌壳，一旦运行时被
// playback-end 重置，壳里的旧会话立即 404，播放器报"取流中断"。而 /r 地址是
// 自包含的（pst 里带真实网盘地址），loader 会把 rid 路由到当前 child 端口，
// child 重启后依然有效——这就是"无令牌、不依赖会话"的稳定播放地址。
async function handleCatRuntimeProxy(req, res, pathname, search) {
  const loaderOrigin = String(process.env.CAT_NODE_URL || "http://127.0.0.1:9988").replace(/\/+$/, "");
  const target = `${loaderOrigin}${pathname}${search || ""}`;
  const headers = {};
  if (req.headers.range) headers.range = req.headers.range;
  let upstream = await fetchMediaUpstream(mediaFetch, target, { method: req.method, headers, redirect: "follow" }, res, 90000, 0);
  // 与 /api/media 同款保护：cat 缓存服务对"分片未落盘"回 404，重试到 8 秒
  // 再判死；期间先试一次 pst 直连，块能自己取就不用等落盘。
  const CAT_RETRYABLE = new Set([404, 500, 502, 503, 504, 522, 524]);
  if (CAT_RETRYABLE.has(upstream.status) && req.method !== "POST") {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !res.destroyed && !res.writableEnded && CAT_RETRYABLE.has(upstream.status)) {
      try { await upstream.arrayBuffer(); } catch {}
      if (CAT_DIRECT_ENABLED) {
        const direct = await resolveCatDirectLink({ proxyUrl: target }).catch(() => null);
        if (direct) {
          const directHeaders = { ...direct.headers };
          if (headers.range) directHeaders.range = headers.range;
          upstream = await fetchMediaUpstream(mediaFetch, direct.url, { method: req.method, headers: directHeaders, redirect: "follow" }, res, 90000, 0);
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (res.destroyed || res.writableEnded) return;
      upstream = await fetchMediaUpstream(mediaFetch, target, { method: req.method, headers, redirect: "follow" }, res, 90000, 0);
    }
    if (CAT_RETRYABLE.has(upstream.status)) {
      try { await upstream.arrayBuffer(); } catch {}
      upstream = new Response(null, { status: 503, headers: { "retry-after": "1" } });
    }
  }
  const outputHeaders = {};
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag", "retry-after"]) {
    const value = upstream.headers.get(name);
    if (value) outputHeaders[name] = value;
  }
  res.writeHead(upstream.status, outputHeaders);
  if (req.method === "HEAD" || !upstream.body) return res.end();
  // 15 秒上游空闲看门狗：cat 代理在数据末端可能既不给数据也不回 EOF（真机
  // 现场播放卡死在续播点），这里把无声挂起转成提前 EOF，触发 App 重新解析。
  await forwardMediaBody(upstream, res, 15000, () => {
    log("媒体上游空闲超时", { path: pathname.slice(0, 80) });
  });
}

function subscriptionConfig(req, requestedId) {
  // Keep every subscription address independent. `/sub/{id}` is the
  // server-owned subscription generated for exactly one remote config URL.
  const ids = config.configUrls.map((item) => item.id);
  const selectedId = !requestedId ? selectedSubscriptionId() : requestedId === "0" && !ids.includes("0") ? ids[0] : requestedId;
  if (selectedId === "all") throw createError(400, "请使用多仓入口选择独立订阅，不支持合并全部仓库");
  const activeSites = tvboxSites.filter((site) => !isCatSetupSite(site) && site.configId === selectedId);
  const metadata = configMetadata.get(selectedId) || { parses: [], lives: [], rules: [] };
  const base = publicBaseUrl(req);
  const sites = activeSites.map((site) => ({
    key: site.key,
    name: site.name,
    // The generated subscription is served by Bridge, so clients should
    // call our HTTP endpoint instead of downloading the original Spider.
    type: 1,
    api: `${base}/vod?site=${encodeURIComponent(site.key)}`,
    // OKBOX uses this flag to exclude incompatible cached sites.
    dockerExecutable: isDockerExecutableTvboxSite(site),
    searchable: isDockerExecutableTvboxSite(site) && site.searchable ? 1 : 0,
    verification: site.verification === true,
    quickSearch: isDockerExecutableTvboxSite(site) && site.searchable ? 1 : 0,
    filterable: site.filterable ? 1 : 0
  }));
  return {
    spider: "",
    wallpaper: "",
    sites,
    // Keep live channels, parsers and rules from the selected TVBox config
    // visible to clients. The source list itself remains Bridge-generated and
    // is never merged with another subscription.
    parses: metadata.parses || [],
    lives: metadata.lives || [],
    rules: metadata.rules || [],
    ext: { configId: selectedId || "", sites: activeSites.map((site) => ({ id: site.key, name: site.name })) }
  };
}

async function tvboxVodResponse(req, url) {
  const site = tvboxSite(url.searchParams.get("site"));
  if (!isDockerExecutableTvboxSite(site)) {
    throw createError(409, `源“${site.name}”不是当前可执行的 Cat Node 站点，请刷新订阅`);
  }
  const ids = String(url.searchParams.get("ids") || "").trim();
  const keyword = String(url.searchParams.get("wd") || "").trim();
  const categoryId = String(url.searchParams.get("t") || "").trim();
  const request = { siteKey: site.key, page: Math.max(1, Number(url.searchParams.get("pg") || 1)) };
  const play = String(url.searchParams.get("play") || "").trim();
  if (play) { request.action = "player"; request.id = play; request.flag = String(url.searchParams.get("flag") || ""); }
  else if (ids) { request.action = "detail"; request.id = ids; }
  else if (keyword) { request.action = "search"; request.keyword = keyword; }
  else if (categoryId) { request.action = "category"; request.categoryId = categoryId; }
  else request.action = "home";
  return bridgeTvboxSpider(req, request, site);
}

// TVBoxOS changes a failed title to another source by searching the exact
// title, loading its detail, then restoring the matching episode. Keep that
// decision in Docker so OKBOX has one portable path for every supported
// runtime instead of duplicating source-specific fallback rules in the app.
function fallbackTitle(value) {
  return String(value || "").toLowerCase()
    .replace(/[\s·：:《》「」【】\[\]（）()<>]/g, "").trim();
}

function fallbackRecords(value) {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value.list)) return value.list;
  if (Array.isArray(value.vod_list)) return value.vod_list;
  if (Array.isArray(value.data)) return value.data;
  if (Array.isArray(value.result)) return value.result;
  if (value.data && typeof value.data === "object") return fallbackRecords(value.data);
  if (value.result && typeof value.result === "object") return fallbackRecords(value.result);
  if (value.vod && typeof value.vod === "object") return [value.vod];
  if (value.vod_id !== undefined || value.id !== undefined || value.vod_name || value.name || value.title) return [value];
  return [];
}

function fallbackVodTitle(vod) {
  return String(vod?.vod_name || vod?.name || vod?.title || "").trim();
}

function fallbackVodId(vod) {
  return String(vod?.vod_id ?? vod?.id ?? "").trim();
}

function fallbackEpisodes(vod) {
  const flags = String(vod?.vod_play_from || vod?.play_from || "").split("$$$");
  const groups = String(vod?.vod_play_url || vod?.playUrl || "").split("$$$");
  const episodes = [];
  groups.forEach((group, groupIndex) => {
    if (!String(group || "").trim()) return;
    const defaultFlag = "线路 " + String(groupIndex + 1);
    const flag = String(flags[groupIndex] || defaultFlag).trim() || defaultFlag;
    String(group).split("#").forEach((record, episodeIndex) => {
      const text = String(record || "").trim();
      if (!text) return;
      const marker = text.indexOf("$");
      const name = (marker >= 0 ? text.slice(0, marker) : String(episodeIndex + 1)).trim() || String(episodeIndex + 1);
      const id = (marker >= 0 ? text.slice(marker + 1) : text).trim();
      if (id) episodes.push({ name, id, flag, groupIndex, episodeIndex });
    });
  });
  return episodes;
}

function fallbackEpisodeNumber(value) {
  const match = String(value || "").replace(/第\s*/g, "").match(/(\d{1,4})\s*(?:集|话|期|\b)/i);
  return match ? Number(match[1]) : Number.NaN;
}

function selectFallbackEpisode(vod, desired = {}) {
  const episodes = fallbackEpisodes(vod);
  if (!episodes.length) return undefined;
  const name = fallbackTitle(desired.name || "");
  const exact = name ? episodes.find((episode) => fallbackTitle(episode.name) === name) : undefined;
  if (exact) return exact;
  const desiredNumber = fallbackEpisodeNumber(desired.name);
  if (Number.isFinite(desiredNumber)) {
    const numbered = episodes.find((episode) => fallbackEpisodeNumber(episode.name) === desiredNumber);
    if (numbered) return numbered;
  }
  const index = Number(desired.index);
  if (Number.isInteger(index) && index >= 0) {
    const sameGroup = episodes.find((episode) => episode.groupIndex === Number(desired.groupIndex || 0) && episode.episodeIndex === index);
    if (sameGroup) return sameGroup;
    const sameIndex = episodes.find((episode) => episode.episodeIndex === index);
    if (sameIndex) return sameIndex;
  }
  return episodes[0];
}

async function tvboxPlaybackFallback(req, request) {
  const title = String(request.title || "").trim();
  const normalizedTitle = fallbackTitle(title);
  if (!normalizedTitle) throw createError(400, "自动换源需要视频标题");
  const originSiteKey = String(request.originSiteKey || "").trim();
  const episode = request.episode && typeof request.episode === "object" ? request.episode : {};
  // A bounded sequential search keeps a failing upstream from turning a tap
  // into dozens of concurrent Spider executions. Successful portable sources
  // are tried in subscription order, using TVBoxOS's exact-title rule.
  const candidates = tvboxSites.filter((site) => site.key !== originSiteKey &&
    isDockerExecutableTvboxSite(site) && site.searchable).slice(0, 24);
  const attempts = [];
  for (const site of candidates) {
    try {
      const searched = await bridgeTvboxSpider(req, { action: "search", siteKey: site.key, keyword: title, page: 1, quick: false }, site);
      const match = fallbackRecords(searched).find((vod) => fallbackTitle(fallbackVodTitle(vod)) === normalizedTitle);
      if (!match) {
        attempts.push({ source: site.name, state: "not-found" });
        continue;
      }
      const id = fallbackVodId(match);
      if (!id) {
        attempts.push({ source: site.name, state: "missing-detail" });
        continue;
      }
      const detailed = await bridgeTvboxSpider(req, { action: "detail", siteKey: site.key, id }, site);
      const vod = fallbackRecords(detailed)[0] || match;
      const selected = selectFallbackEpisode(vod, episode);
      if (!selected) {
        attempts.push({ source: site.name, state: "missing-episode" });
        continue;
      }
      const player = await bridgeTvboxSpider(req, { action: "player", siteKey: site.key, id: selected.id, flag: selected.flag }, site);
      const streamUrl = String(player?.streamUrl || playerUrlFromResult(player) || "").trim();
      if (!/^https?:\/\//i.test(streamUrl)) {
        attempts.push({ source: site.name, state: "no-play-url" });
        continue;
      }
      log("TVBox 自动换源成功", { title, origin: originSiteKey, target: site.key, episode: selected.name });
      return { ok: true, title, source: { key: site.key, name: site.name }, episode: selected, player, attempts };
    } catch (error) {
      attempts.push({ source: site.name, state: "failed", message: String(error?.message || "播放失败").slice(0, 120) });
    }
  }
  throw createError(502, "未找到可播放的替代源：" + title);
}

async function serveStatic(req, res, pathname) {
  const relative = pathname === "/admin" || pathname === "/" ? "index.html" : pathname.replace(/^\//, "");
  if (relative.includes("..")) throw createError(404, "Not found");
  const filePath = path.join(ROOT, "public", relative);
  try {
    const content = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
    // The management page is served from the same container image as the
    // service. Avoid stale app.js after a Docker recreate, otherwise the
    // newly added cancel action may remain invisible in the browser.
    res.writeHead(200, { "content-type": types[ext] || "application/octet-stream", "content-length": content.length, "cache-control": "no-store" });
    res.end(content);
  } catch {
    throw createError(404, "Not found");
  }
}

async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;
  if(await serveBuiltinCat(req,res,pathname,ROOT))return;
  // 订阅源内置弹幕：/d/<siteKey>/api/v2/... 直接转发到该源的 Cat 运行时（bundle 自带
  // 弹弹play v2 兼容服务），客户端把 `/d/<siteKey>` 当弹幕接口基址。
  if (pathname.startsWith("/d/")) {
    const rest = pathname.slice(3);
    const slash = rest.indexOf("/");
    const siteKey = decodeURIComponent(slash < 0 ? rest : rest.slice(0, slash));
    const suffix = slash < 0 ? "" : rest.slice(slash);
    const site = activeTvboxSites().find(item => String(item.key) === siteKey);
    if (!site || site.runtime !== "cat-node" || !site.runtimeBase) return json(res, 404, { error: "该源没有内置弹幕" });
    let body = "";
    if (req.method !== "GET" && req.method !== "HEAD") {
      for await (const chunk of req) { body += chunk; if (body.length > 65536) throw createError(413, "请求过大"); }
    }
    const query = new URL(req.url || "/", "http://localhost").search;
    const result = await catNodeDanmaku(site, (suffix || "/danmaku") + query, req.method, remoteFetch, body || undefined);
    res.writeHead(result.status, { "content-type": result.contentType, "cache-control": "no-store" });
    return res.end(result.text);
  }  if (pathname.startsWith("/cloud/")) {
    if (!["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) throw createError(403,"凭据接口仅限服务端内部使用");
    if (pathname === "/cloud/config") return json(res,200,await cloudHost.call({action:"gateway-config"}));
    if (pathname === "/cloud/tokenm") return json(res,200,await cloudHost.call({action:"gateway-token"}));
    if (pathname.startsWith("/cloud/credential/")) {const value=await cloudHost.call({action:"gateway-credential",provider:pathname.slice(18)});res.writeHead(200,{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"});return res.end(String(value||""));}
    throw createError(404,"接口不存在");
  }
  if (pathname === "/health" || pathname === "/api/health") {
    return json(res, 200, {
      ok: true,
      ...bridgeHealth(),
      service: "tvbox-lite",
      version: VERSION,
      build: BUILD,
      sources: activeTvboxSites().length,
      proxy: proxyStatus(),
      catNode: {enabled:catNodeEnabled()},
      uptimeMs: Date.now() - startedAt
    });
  }
  // App 退出播放时的清理信号（不需要管理令牌）。延迟 15 秒重置 cat 运行时：
  // 切集/换线会紧接着发新的取流请求，noteMediaStart 会取消这次重置。
  if (pathname === "/__okbox/playback-end") {
    if (catLoaderBase()) {
      // 只重置本次播放真正用到的那个运行时。全量重置会把其它会话一起打断，
      // 而且 4 个运行时同时预热实测超过 30 秒。
      scheduleCatReset('client-stop', 15000, lastCatRuntimeId);
      log('收到播放结束信号', { pendingMedia: mediaInFlight, runtimeId: lastCatRuntimeId || 'all' });
    }
    return json(res, 200, { ok: true });
  }
  // OKBOX calls the Bridge protocol without the admin token.  Only the
  // management APIs are protected; source browsing and playback remain LAN
  // service APIs so the client can use them directly.
  const publicApi = pathname === "/api/subscriptions" || pathname === "/api/sources" || pathname === "/api/spider" || pathname === "/api/fallback" || pathname === "/api/media" || pathname === "/api/media.m3u8" || pathname === "/api/media/info";
  if (pathname.startsWith("/api/") && !publicApi) requireAdmin(req);
  if(pathname==='/api/source-verification'&&req.method==='POST'){
    const body=await readJsonBody(req);if(!['verification','verify'].includes(body.action))throw createError(400,'未知源站验证操作');
    const site=activeTvboxSites().find(s=>s.key===String(body.siteKey||''));if(!site||site.runtime!=='cat-node'||site.verification!==true)throw createError(400,'该源尚无人工验证接口');
    return json(res,200,await catNodeRequest(site,{action:body.action,keyword:String(body.keyword||'').slice(0,200),code:String(body.code||'').slice(0,12)},remoteFetch));
  }
  if(pathname==='/source-verification'&&req.method==='GET')return text(res,200,sourceVerificationPage,'text/html; charset=utf-8');
  if(pathname==='/api/crawlers/status' && req.method==='GET')return json(res,200,{subscriptions:configStatuses,sites:tvboxSites.filter(site=>!isCatSetupSite(site)).map(site=>({key:site.key,name:site.name,api:site.api,configId:site.configId,...nodeCrawlerStatus(site)}))});

  if (pathname === "/api/cloud/accounts" && req.method === "GET") {
    // 列表超过一个巡检周期没刷新过，就在后台补一次；本次先返回现有状态，
    // 前端刷新后即可看到新状态与"上次通过"的时间戳。
    if (!accountCheck.running && Date.now() - accountCheck.lastRunAt > ACCOUNT_CHECK_HOURS * 3600 * 1000) {
      void revalidateCloudAccounts('stale-read');
    }
    const catalog = withCatAccountStatus(await cloudHost.call({action:"catalog"}));
    return json(res, 200, {
      ...catalog,
      accountCheck: {
        lastRunAt: accountCheck.lastRunAt,
        running: accountCheck.running,
        intervalHours: ACCOUNT_CHECK_HOURS,
        results: accountCheck.results
      }
    });
  }
  if (pathname === "/api/cloud/gateway" && req.method === "GET") return json(res,200,await cloudHost.call({action:"gateway-status"}));
  if (pathname === "/api/cloud/accounts" && req.method === "POST") {
    const body = await readJsonBody(req);
    const allowed = new Set(["save","delete","enable","disable","login","validate","auth-start","auth-poll","auth-cancel","tianyi-sms-send","tianyi-sms-submit","thunder-sms-send","thunder-sms-submit"]);
    if (!allowed.has(body.action)) throw createError(400, "未知网盘账号操作");
    let result=await tianyiQrAuth(body,requestContext.getStore()?.clientId||'');
    if(['tianyi-sms-send','tianyi-sms-submit'].includes(body.action))throw createError(400,'天翼已改为扫码登录，不使用短信登录');
    if(['validate','login'].includes(body.action)){
      const catalog=await cloudHost.call({action:'catalog'}),account=catalog.accounts?.find(item=>item.id===body.id&&item.provider==='tianyi');
      if(account&&!account.disabled){
        const secret=await cloudHost.call({action:'credentials',provider:'tianyi'}),checked=await checkTianyiWeb(secret,remoteFetch);
        log('天翼只读会话校验',{state:checked.state,endpoint:checked.networkRequested?'api.cloud.189.cn/open/file/listFiles.action':'none',networkRequested:checked.networkRequested===true,passwordSubmitted:false,autoLogin:false,providerMessage:checked.message});
        result=await cloudHost.call({action:'tianyi-check-result',id:body.id,...checked});
      }
    }
    if(!result)result=await cloudHost.call(body);
    if(body.action==='login'&&result.accounts?.some(account=>account.id===body.id&&account.provider==='tianyi'))log('天翼登录结果',{state:result.state,verificationType:result.verificationType||'',providerMessage:result.message});
    if(body.action==='tianyi-sms-send')log('天翼短信发送结果',{sent:result.sent===true,providerCode:result.code??0,providerMessage:result.message});
    if(catNodeEnabled() && (['save','delete','enable','disable'].includes(body.action)||['login','tianyi-sms-submit'].includes(body.action)&&result.state==='valid'||body.action==='auth-poll'&&result.state==='complete'))scheduleAccountSync();
    // 添加网盘 / 重新登录成功后立即校验，前端拿到的就是最新状态（不需要再点「检查」）。
    if(['save','auth-poll','tianyi-sms-submit','login'].includes(body.action) &&
      (body.action!=='auth-poll' || result.state==='complete')){
      result=await autoValidateAfterLogin(body,result);
    }
    // 手动「检查」：把这一个账号的实时结果合并进巡检快照，页面上"上次校验"能立刻更新，
    // 不用等下一轮定时的全量巡检。
    if(['validate','login'].includes(body.action)&&result.accounts){
      const checked=result.accounts.find(item=>item.id===body.id);
      if(checked){
        const entry={
          id: checked.id, provider: checked.provider, name: checked.name,
          state: checked.state, message: checked.validationMessage || result.message || '',
          previousState: checked.state, previousValidatedAt: Number(checked.validatedAt)||0, source: 'manual-check',
          manual: true, manualAt: Date.now()
        };
        accountCheck.results = [...accountCheck.results.filter(item=>item.id!==checked.id), entry]
          .sort((left,right)=>String(left.name).localeCompare(String(right.name)));
        if(accountCheck.lastRunAt===0)accountCheck.lastRunAt=Date.now();
      }
    }
    return json(res, 200, result.accounts?withCatAccountStatus(result):result);
  }
  if (pathname === "/api/cloud/inspect" && req.method === "POST") return json(res, 200, await cloudHost.call({...await readJsonBody(req),action:"inspect"}));

  if (pathname === "/api/subscriptions" && req.method === "GET") return json(res, 200, subscriptionCatalog());
  if (pathname === "/api/subscriptions" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (body.action !== "select") requireAdmin(req);
    return json(res, 200, await subscriptionAction(body));
  }

  if (req.method === "GET" && pathname === "/api/sources") {
    const sites = activeTvboxSites().map(bridgeSource);
    return json(res, 200, { sites, errors: sourceCatalogErrors });
  }
  if (req.method === "POST" && pathname === "/api/spider") {
    const request = await readJsonBody(req);
    return json(res, 200, await bridgeSpider(req, request));
  }
  if (req.method === "POST" && pathname === "/api/fallback") {
    const request = await readJsonBody(req);
    return json(res, 200, await tvboxPlaybackFallback(req, request));
  }
  // 服务端择优（/api/best）已删除：App 点哪个源就解析哪个源。
  // OKBOX appends a `.m3u8` suffix to the bridge playlist URL it requests; accept
  // it on the same handler so the first play does not 404 and rebuild the session.
  if ((req.method === "GET" || req.method === "HEAD") && (pathname === "/api/media" || pathname === "/api/media.m3u8")) {
    return proxyMediaToken(req, res, url.searchParams.get("token"));
  }
  // Cat 运行时播放地址公网透传：直链失败时的稳定兜底（见 handleCatRuntimeProxy）。
  if ((req.method === "GET" || req.method === "HEAD") && /^\/r\/[a-f0-9]{24}\//.test(pathname)) {
    return handleCatRuntimeProxy(req, res, pathname, url.search);
  }
  if (req.method === "GET" && pathname === "/api/media/info") {
    const entry = getMediaToken(url.searchParams.get("token"));
    const value = `${entry.url} ${entry.resourcePath || ""}`.toLowerCase();
    const kind = value.includes(".m3u8") ? "hls" : value.includes(".mkv") || value.includes(".webm") ? "mkv" : value.includes(".mp4") || value.includes(".mov") ? "mp4" : "direct";
    const probeEntry=kind==='hls'||entry.transform==='hhjx-ts'?{url:`http://127.0.0.1:${PORT}/api/media?token=${encodeURIComponent(url.searchParams.get('token'))}`,headers:{}}:entry;
    return json(res, 200, await probeMedia(probeEntry,kind));
  }

  if (req.method === "GET" && pathname === "/api/state") return json(res, 200, publicConfig());
  if (req.method === "GET" && (pathname === "/api/logs" || pathname === "/api/logs/export")) {
    const entries=persistentLog.read({since:url.searchParams.get('since')||'',until:url.searchParams.get('until')||'',level:url.searchParams.get('level')||'',q:url.searchParams.get('q')||'',limit:pathname.endsWith('/export')?100000:url.searchParams.get('limit')||500});
    if(pathname.endsWith('/export')){res.setHeader('content-disposition','attachment; filename="okbox-logs.jsonl"');return text(res,200,entries.map(x=>JSON.stringify(x)).join('\n'),'text/plain; charset=utf-8');}
    return json(res,200,entries);
  }
  if (req.method === "PUT" && pathname.startsWith("/api/config-url/")) {
    const id = decodeURIComponent(pathname.slice("/api/config-url/".length)).trim();
    if (!id) throw createError(400, "配置地址 ID 不能为空");
    const body = await readJsonBody(req);
    const existing = config.configUrls.find((item) => item.id === id);
    const nextItem = {
      id,
      name: String(body.name || existing?.name || "").trim(),
      url: String(body.url || "").trim(),
      enabled: body.enabled !== false
    };
    if (!nextItem.url) throw createError(400, "配置地址不能为空");
    const nextUrls = config.configUrls.some((item) => item.id === id)
      ? config.configUrls.map((item) => item.id === id ? nextItem : item)
      : [...config.configUrls, nextItem];
    return json(res, 200, await saveAndRefresh({ ...config, configUrls: nextUrls }, id));
  }
  if (req.method === "DELETE" && pathname.startsWith("/api/config-url/")) {
    const id = decodeURIComponent(pathname.slice("/api/config-url/".length)).trim();
    if (!config.configUrls.some((item) => item.id === id)) throw createError(404, "配置地址不存在");
    const nextUrls = config.configUrls.filter((item) => item.id !== id);
    cancelCatalogRefresh(id, "订阅已删除，停止抓取");
    catalogCache.delete(id);
    await saveCatalogCache().catch(() => {});
    return json(res, 200, await saveAndRefresh({ ...config, configUrls: nextUrls, revision: (config.revision || 0) + 1 }, id));
  }
  if (req.method === "POST" && pathname.startsWith("/api/config-url/") && pathname.endsWith("/cancel")) {
    const id = decodeURIComponent(pathname.slice("/api/config-url/".length, -"/cancel".length)).trim();
    if (!config.configUrls.some((item) => item.id === id)) throw createError(404, "配置地址不存在");
    const cancelled = cancelCatalogRefresh(id);
    if (!cancelled) markRefreshCancelled(id);
    return json(res, 200, { ...publicConfig(), cancelled: true });
  }
  if (req.method === "PUT" && pathname === "/api/config") {
    const body = await readJsonBody(req);
    return json(res, 200, await saveAndRefresh({ ...config, settings: body.settings || config.settings, configUrls: body.configUrls || config.configUrls, refreshMinutes: body.refreshMinutes || config.refreshMinutes }));
  }
  if (req.method === "POST" && pathname === "/api/refresh") {
    startCatalogRefresh();
    return json(res, 200, publicConfig());
  }
  if (req.method === "POST" && pathname === "/api/reload") {
    await loadConfig();
    startCatalogRefresh();
    return json(res, 200, publicConfig());
  }
  if (req.method === "GET" && (pathname === "/sub" || pathname.startsWith("/sub/"))) {
    if(pathname === "/sub/okbox.json") return json(res,200,{format:"okbox-bridge-warehouse/v3",name:"OKBOX",bridge:publicBaseUrl(req),...subscriptionCatalog(),urls:config.configUrls.map(item=>({id:item.id,name:item.name,url:`${publicBaseUrl(req)}/sub/${encodeURIComponent(item.id)}.json`}))});
    const requestedId = pathname.split("/")[2] || "";
    return json(res, 200, subscriptionConfig(req, requestedId.replace(/\.json$/,"")));
  }
  if (req.method === "GET" && pathname === "/vod") {
    if (url.searchParams.has("site") && tvboxSites.some((site) => site.key === url.searchParams.get("site"))) {
      return json(res, 200, await tvboxVodResponse(req, url));
    }
    throw createError(404,"请选择有效影视源");
  }
  if (req.method === "GET" && (pathname === "/" || pathname === "/admin" || pathname.startsWith("/assets/"))) return serveStatic(req, res, pathname);
  throw createError(404, "Not found");
}

await loadConfig();
await loadCatalogCache();
await loadOutboundProxy();
restoreCatalogCache();
startCatalogRefresh();
scheduleCatalogRefresh();
const server = http.createServer((req, res) => {
  const requestedClient=new URL(req.url,'http://localhost').searchParams.get('clientId') || req.headers['x-okbox-client-id'];
  const clientId=crypto.createHash('sha256').update(String(requestedClient || ('legacy:'+req.socket.remoteAddress))).digest('hex');
  const context={clientId,requestId:crypto.randomUUID(),method:req.method,path:new URL(req.url,'http://localhost').pathname};
  requestContext.run(context,()=>{
    const start=Date.now();let bytes=0,finished=false;
    const originalWrite=res.write.bind(res),originalEnd=res.end.bind(res);
    res.write=function(chunk,...args){if(chunk)bytes+=Buffer.isBuffer(chunk)?chunk.length:Buffer.byteLength(String(chunk));return originalWrite(chunk,...args);};
    res.end=function(chunk,...args){if(chunk)bytes+=Buffer.isBuffer(chunk)?chunk.length:Buffer.byteLength(String(chunk));return originalEnd(chunk,...args);};
    const record=(outcome)=>{if(['/api/logs','/api/logs/export','/api/health','/health','/api/subscriptions'].includes(context.path))return;log('请求完成',{...context,status:res.statusCode,range:req.headers.range||'',bytes,durationMs:Date.now()-start,outcome});};
    res.once('finish',()=>{finished=true;record('completed');});
    res.once('close',()=>{if(!finished)record('connection-closed');});
    res.setHeader('x-request-id',context.requestId);
    handler(req,res).catch(error=>errorResponse(res,error));
  });
});
process.on('uncaughtExceptionMonitor',error=>log('进程未捕获异常',{status:500,message:error.message,stack:error.stack}));
process.on("SIGTERM", () => { cloudHost.close(); server.close(() => process.exit(0)); });
process.on("SIGINT", () => { cloudHost.close(); server.close(() => process.exit(0)); });
// 播放器的 HLS 清单刷新间隔 = 目标时长（本服务 8~12s），Node 默认 keepAliveTimeout 只有 5s，
// 会让 ffmpeg 复用中的空闲连接在刷新前被服务端 RST，表现为
// "hls: keepalive request failed ... Connection aborted ... retrying with new connection"。
// 这里把空闲超时放到播放器刷新间隔的两倍以上。
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 0;
server.listen(PORT, HOST, () => log("tvbox-lite started", { host: HOST, port: PORT, config: CONFIG_PATH }));
// 网盘账号有效期巡检：启动跑一次 + 每 6 小时一次。
scheduleAccountCheck();
// 冷启动预热：cat 运行时是"第一次被访问才拉起子进程"的，容器刚重启时
// 第一个目录请求要额外背几秒的启动开销，App 侧就表现为开页转圈。
// 这里在启动 3 秒后悄悄把第一个网关源的 home 拉一遍（失败只记日志），
// 用户真正点进来时运行时已经是热的，home 还能直接命中下面那层缓存。
setTimeout(()=>{
  const site=tvboxSites.find(item=>isDockerExecutableTvboxSite(item));
  if(!site)return;
  catNodeRequest(site,{action:'home'},remoteFetch).then(value=>{
    spiderCacheSet(spiderCacheKey(site,{action:'home'}),value);
    log('启动预热完成',{site:site.name});
  }).catch(error=>log('启动预热失败',{status:502,code:error.code,site:site.name}));
},3000);

