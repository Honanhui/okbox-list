import test from 'node:test';
import assert from 'node:assert/strict';
import {patchCatDirectLink,createDirectLinkResolver,pickPlayHeaders} from '../runtime/cat-direct-link.mjs';

// 这两行是从真实 bundle 里摘出来的锚点形态（变量名会被混淆，所以补丁按结构匹配）。
const SAMPLE = [
  'function mount(o,t){t.proxy&&(o.get("/proxy/:provider/:sessionId",t.proxy.bind(t)),o.get("/proxy/*",t.proxy.bind(t)))}',
  'async function iY(e,t,n,o,c,l={}){let d="11111111-2222-3333-4444-555555555555",',
  'm={url:n,headers:o,provider:t,threads:l.threads||16,chunkKB:l.chunkKB||512};',
  'return e.set(d,m),Al(`${c}/proxy/${t}/${d}`,m)}'
].join('');

function register(merged, app) {
  // 只跑补丁后的 mount()，用来拿到注入的路由处理器。
  new Function('app', 'Al', `${merged};mount(app,{proxy(){}});`)(app, (u) => u);
  return app;
}

test('补丁能被真实锚点命中，并让所有参数原样落到内存表里', async () => {
  const result = patchCatDirectLink(SAMPLE, { token: 'tk' });
  assert.equal(result.enabled, true);
  assert.match(result.source, /\/__okbox\/direct\/:id/);
  assert.match(result.source, /__okboxDirect/);

  const app = { get(path, handler) { app.routes.set(path, handler); }, routes: new Map() };
  const table = new Map();
  const merged = result.source;
  const api = new Function('app', 'Al', `${merged};mount(app,{proxy(){}});return {iY};`)(app, (url) => url);
  const store = { set: (key, value) => table.set(key, value) };
  const url = await api.iY(store, 'quark', 'https://cdn.example.com/a.mp4?sign=1',
    { 'User-Agent': 'ua', Cookie: 'secret' }, 'http://nas:5244/spider/muou/3');
  assert.match(url, /\/proxy\/quark\/11111111-2222-3333-4444-555555555555$/);
  assert.equal(typeof app.routes.get('/__okbox/direct/:id'), 'function');
  assert.equal(table.get('11111111-2222-3333-4444-555555555555').url, 'https://cdn.example.com/a.mp4?sign=1');
});

test('直链接口要带令牌，而且只下发 UA/Referer 这类安全头', async () => {
  const merged = patchCatDirectLink(SAMPLE, { token: 'tk' }).source;
  const routes = new Map();
  const app = { get(path, handler) { routes.set(path, handler); } };
  new Function('app', 'Al', `${merged};mount(app,{proxy(){}});`)(app, (u) => u);
  const handler = routes.get('/__okbox/direct/:id');
  assert.equal(typeof handler, 'function');

  const table = globalThis.__okboxDirect = new Map();
  table.set('abc', { url: 'https://cdn/a.mp4', headers: { 'User-Agent': 'ua', Cookie: 'c' }, provider: 'quark', at: Date.now() });
  const call = (id, token) => new Promise(resolve => {
    const res = { statusCode: 0, body: null, status(code) { this.statusCode = code; return this; }, json(payload) { this.body = payload; return this; } };
    handler({ params: { id }, query: token ? { token } : {} }, res);
    setTimeout(() => resolve(res), 0);
  });
  const ok = await call('abc', 'tk');
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.url, 'https://cdn/a.mp4');
  assert.deepEqual(pickPlayHeaders(ok.body.headers), { 'User-Agent': 'ua' });

  const denied = await call('abc', 'bad');
  assert.equal(denied.statusCode, 403);
  const missing = await call('nope', 'tk');
  assert.equal(missing.statusCode, 404);
});

test('解析器先用 2 字节 Range 探活，403 就退回代理', async () => {
  const seen = [];
  const fetcher = async (url, init = {}) => {
    seen.push({ url, headers: init.headers || {} });
    if (url.includes('/__okbox/direct/')) {
      return { ok: true, json: async () => ({ url: 'https://cdn.example.com/a.mp4', headers: { 'User-Agent': 'ua', Cookie: 'nope' } }) };
    }
    return { status: url.includes('cdn.example.com') ? 206 : 403, body: { cancel: async () => {} } };
  };
  const resolve = createDirectLinkResolver({ fetcher, token: 'tk' });
  const direct = await resolve({ proxyUrl: 'http://nas:5244/spider/muou/3/proxy/quark/11111111-2222-3333-4444-555555555555' });
  assert.equal(direct.url, 'https://cdn.example.com/a.mp4');
  assert.deepEqual(direct.headers, { 'User-Agent': 'ua' });
  assert.equal(seen[0].url, 'http://nas:5244/spider/muou/3/__okbox/direct/11111111-2222-3333-4444-555555555555?token=tk');
  assert.equal(seen[1].headers.range, 'bytes=0-1');
  assert.equal(seen[1].headers.Cookie, undefined);

  const blocked = createDirectLinkResolver({
    fetcher: async (url) => (url.includes('/__okbox/direct/')
      ? { ok: true, json: async () => ({ url: 'https://cdn.example.com/a.mp4' }) }
      : { status: 403, body: { cancel: async () => {} } })
  });
  assert.equal(await blocked({ proxyUrl: 'http://nas:5244/spider/muou/3/proxy/quark/11111111-2222-3333-4444-555555555555' }), null);
});

test('不是 /proxy/ 形态的地址原样不动，走原来的代理逻辑', async () => {
  const resolve = createDirectLinkResolver({ fetcher: async () => { throw new Error('不该发请求'); } });
  assert.equal(await resolve({ proxyUrl: 'https://cdn.example.com/a.mp4' }), null);
  assert.equal(await resolve({ proxyUrl: '' }), null);
});

// 木偶这类 spider 用的类：provider 是成员表达式 this.id（2026-12-06 现场 404 根因）。
// 旧锚点只认纯标识符，建档悄悄漏掉这批站点，直连接口查表 404 → 回落 /api/media。
const MUOU_SAMPLE = [
  'function mount(o,t){t.proxy&&(o.get("/proxy/:provider/:sessionId",t.proxy.bind(t)),o.get("/proxy/*",t.proxy.bind(t)))}',
  'class Proxy9 {id="quark";sessions=new Map();',
  'async createProxyUrl(t,n,o){if(!t)return"";let c=sc0.default.randomUUID(),',
  'l={url:t,headers:n,threads:16,chunkKB:1024,createdAt:Date.now()};',
  'return this.sessions.set(c,l),Al(`${o}/proxy/${this.id}/${c}`,l)}}'
].join('');

test('play URL 自带 pst 时直接解码真实地址，不依赖子进程查表', async () => {
  // 2026-12-06 现场：/__okbox/direct 查表持续 miss（size=0），但 /proxy/<uuid>?pst=
  // 自包含真实地址。解析器应优先解码 pst，探活通过就下发。
  const entry = { url: 'https://appall01.baidupcs.com/file/real.mp4', headers: { Referer: 'https://pan.baidu.com/', 'User-Agent': 'ua' } };
  const pst = Buffer.from(JSON.stringify(entry), 'utf8').toString('base64url');
  const seen = [];
  const fetcher = async (url, init = {}) => {
    seen.push(url);
    if (url.includes('/__okbox/direct/')) throw new Error('不该再查子进程直连接口');
    const referer = (init.headers || {}).Referer;
    return { status: referer ? 206 : 403, body: { cancel: async () => {} } };
  };
  const resolve = createDirectLinkResolver({ fetcher, token: 'tk' });
  const proxyUrl = `http://127.0.0.1:9988/r/74f69ac68e401b6213f83de9/spider/huban/3/proxy/baidu/04aae32e-c807-4e97-bdaf-9f567770efe9?pst=${pst}`;
  const direct = await resolve({ proxyUrl });
  assert.equal(direct.url, 'https://appall01.baidupcs.com/file/real.mp4');
  assert.equal(direct.headerFields, 'Referer: https://pan.baidu.com/, User-Agent: ua');
  assert.equal(seen.some(u => u.includes('/__okbox/direct/')), false);

  // pst 解不出来（损坏/缺失）时回退到查表路径
  const fetcher2 = async (url) => {
    if (url.includes('/__okbox/direct/')) return { ok: true, json: async () => ({ url: 'https://cdn.example.com/a.mp4', headers: {} }) };
    return { status: 206, body: { cancel: async () => {} } };
  };
  const resolve2 = createDirectLinkResolver({ fetcher: fetcher2, token: 'tk' });
  const fallback = await resolve2({ proxyUrl: 'http://nas:5244/spider/muou/3/proxy/quark/11111111-2222-3333-4444-555555555555' });
  assert.equal(fallback.url, 'https://cdn.example.com/a.mp4');
});

test('成员表达式 builder（this.id）也要建档，provider 取模板变量', async () => {  const result = patchCatDirectLink(MUOU_SAMPLE, { token: 'tk' });
  assert.equal(result.enabled, true, '旧版在这里 enabled=false（proxy-url），就是现场 404 的根因');
  assert.match(result.source, /__okboxDirect/);
  assert.match(result.source, /provider:this\.id/);

  const merged = result.source;
  const routes = new Map();
  const app = { get(path, handler) { routes.set(path, handler); } };
  const cls = new Function('Al', 'sc0', `${merged};return Proxy9;`)((u) => u, { default: { randomUUID: () => 'aaaa-bbbb-cccc-dddd' } });
  const inst = new cls();
  const url = await inst.createProxyUrl('https://cdn.example.com/a.mp4', { 'User-Agent': 'ua' }, 'http://nas:5244/spider/muou/3');
  const table = globalThis.__okboxDirect;
  const id = url.split('/').pop();
  const hit = table.get(id);
  assert.equal(hit.url, 'https://cdn.example.com/a.mp4');
  assert.equal(hit.provider, 'quark');
  assert.deepEqual(hit.headers, { 'User-Agent': 'ua' });
});

test('只认带 Referer 的请求：带上头能 206 就下发直链并附 headerFields', async () => {
  // 百度/夸克 CDN 校验 Referer，裸连必然 403。放宽判定后不应再要求裸探通过，
  // 而是把播放器将要用到的头一并下发（App 侧 mpv 带 http-header-fields）。
  const fetcher = async (url, init = {}) => {
    if (url.includes('/__okbox/direct/')) {
      return { ok: true, json: async () => ({ url: 'https://cdn.example.com/a.mp4', headers: { Referer: 'https://pan.baidu.com/', 'User-Agent': 'ua', Cookie: 'nope' } }) };
    }
    const referer = (init.headers || {}).Referer;
    return { status: referer ? 206 : 403, body: { cancel: async () => {} } };
  };
  const resolve = createDirectLinkResolver({ fetcher, token: 'tk' });
  const direct = await resolve({ proxyUrl: 'http://nas:5244/spider/muou/3/proxy/baidu/11111111-2222-3333-4444-555555555555' });
  assert.equal(direct.url, 'https://cdn.example.com/a.mp4');
  assert.equal(direct.headerFields, 'Referer: https://pan.baidu.com/, User-Agent: ua');
  assert.equal(direct.headerFields.includes('nope'), false);
});
