import test from 'node:test';
import assert from 'node:assert/strict';
import {patchCatSearchFallback} from '../runtime/cat-search-fallback.mjs';

// 从 9280 真实 bundle（fcb485c4）里摘出的 search 片段，混淆名原样保留。
const SAMPLE =
  'async search(S){let I=S.body||{},C=String(I.wd||I.key||"").trim(),N=rd0(I.page||I.pg||1);' +
  'if(!C)return Ne({page:N,pagecount:1,list:[]});' +
  'let D=await yjt(_.siteUrl,C,N),L=bjt(D,_.siteUrl);' +
  'return Ne({page:N,pagecount:L.length<10?N:N+1,list:L})}';

test('search fallback 补丁命中并注入 suggest 兜底', () => {
  const r = patchCatSearchFallback(SAMPLE);
  assert.equal(r.enabled, true, JSON.stringify(r));
  assert.ok(r.source.includes('__okboxSug'));
  assert.ok(r.source.includes('/index.php/ajax/suggest'));
  assert.ok(r.source.includes('encodeURIComponent(C)'));
  // 原有变量引用不被破坏：bjt(D,_.siteUrl) 与 Ne({page:N... 都还在
  assert.ok(r.source.includes('bjt(D,_.siteUrl)'));
  assert.ok(r.source.includes('pagecount:D.__okboxSug?') === false);
  assert.ok(r.source.includes('Ne({page:N,pagecount:1,list:D.__okboxSug})'));
});

test('已是补丁形态时不重复注入', () => {
  const once = patchCatSearchFallback(SAMPLE).source;
  const again = patchCatSearchFallback(once);
  assert.equal(again.enabled, true);
  assert.equal(again.reason, 'already');
  assert.equal(again.source, once);
});

test('结构对不上时原样返回（绝不改坏 bundle）', () => {
  const other = 'async search(S){return customLogic(S)}';
  const r = patchCatSearchFallback(other);
  assert.equal(r.enabled, false);
  assert.equal(r.source, other);
});

test('9280 真实 bundle 离线命中（结构锚点回归）', async () => {
  // 有真实 bundle 缓存就跑；没有就跳过（CI/离线环境不挂）
  const file = 'C:/Users/楠/Downloads/_cat_index.js';
  const fs = await import('node:fs');
  if (!fs.existsSync(file)) return;
  const src = fs.readFileSync(file, 'utf8');
  const r = patchCatSearchFallback(src);
  assert.equal(r.enabled, true);
  assert.equal(r.reason, 'patched');
  assert.ok(r.source.includes('__okboxSug'));
});
