import test from 'node:test';
import assert from 'node:assert/strict';
import {patchCatFastUrlCache} from '../runtime/cat-fast-url-cache.mjs';

const SAMPLE = `
var jVt=function(e){return [...new Set((e||[]).map(function(x){return String(x||'').trim().replace(/\\/+$/,'')}))].filter(Boolean)};
async function tu(e,t,n={}){let o=jVt(e);if(!o.length)return"";
 let probeCount=globalThis.__probes||(globalThis.__probes=0);
 const ok=await t(o[0]);globalThis.__probes=probeCount+1;
 if(!ok)return"";
 return o[0];}
`;

test('FastSiteUrl 竞速函数被包缓存，第二次调用不再探活', async () => {
  const {source, enabled, count} = patchCatFastUrlCache(SAMPLE);
  assert.equal(enabled, true);
  assert.equal(count, 1);
  assert.ok(source.includes('__okboxFastUrl'), '应写入缓存标记');
  assert.ok(source.includes('async function tu__okboxCached('), '原函数应被重命名');

  // 实际执行：第二次调用应命中缓存，探活次数不再增长
  globalThis.__probes = 0;
  const tester = async () => true;
  const fn = new Function(source + '; return tu;')();
  const first = await fn(['https://a.example.com/', 'https://b.example.com/'], tester);
  assert.equal(first, 'https://a.example.com');
  assert.equal(globalThis.__probes, 1);
  const second = await fn(['https://a.example.com/', 'https://b.example.com/'], tester);
  assert.equal(second, 'https://a.example.com');
  assert.equal(globalThis.__probes, 1, '第二次应走缓存，不再探活');
});

test('探测失败（返回空串）不缓存，下次照常竞速', async () => {
  const {source} = patchCatFastUrlCache(SAMPLE);
  globalThis.__probes = 0;
  const fn = new Function(source + '; return tu;')();
  const r1 = await fn(['https://x.example.com'], async () => false);
  assert.equal(r1, '');
  const r2 = await fn(['https://x.example.com'], async () => false);
  assert.equal(r2, '');
  assert.equal(globalThis.__probes, 2, '失败不缓存，两次都实际探活');
});

test('已注入的源不重复打补丁', () => {
  const once = patchCatFastUrlCache(SAMPLE).source;
  const again = patchCatFastUrlCache(once);
  assert.equal(again.enabled, true);
  assert.equal(again.reason, 'already');
  assert.equal(again.count, 0);
});

