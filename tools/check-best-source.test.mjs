import test from 'node:test';
import assert from 'node:assert/strict';
import {createBestStore, normalizedTitle, normalizedEpisode, poolKey, qualityOf} from '../runtime/best-source.mjs';

test('标题与集数归一化：不同源的同一集落进同一个池 key',()=>{
  assert.equal(normalizedTitle('嫁金钗（臻彩）'),normalizedTitle('嫁金钗'));
  assert.equal(normalizedEpisode('第03集'),'#3');
  assert.equal(normalizedEpisode('03'),'#3');
  assert.equal(normalizedEpisode('S01E03'),'#3');
  assert.equal(normalizedEpisode('[7.8GB]03 4K.mp4'),'#3');
  assert.equal(poolKey('嫁金钗','第3集'),poolKey('嫁金钗（臻彩）','03'));
});

test('评分：成功的源排前面，连续失败被压下去',()=>{
  const store=createBestStore();
  const sites=[{key:'a'},{key:'b'},{key:'c'}];
  store.note('a',{ok:false});
  store.note('a',{ok:false});
  store.note('b',{ok:true,ttfbMs:400,quality:1});
  const ranked=store.rank(sites).map((item)=>item.site.key);
  assert.equal(ranked[0],'b','出过地址的源必须排最前');
  assert.equal(ranked[ranked.length-1],'a','连续失败的源必须垫底');
  assert.ok(store.scoreOf('b')>store.scoreOf('c'),'有成绩的源要高于无样本源');
});

test('rank：排除名单与同分时的原源优先',()=>{
  const store=createBestStore();
  const sites=[{key:'x'},{key:'y'},{key:'z'}];
  const ranked=store.rank(sites,{exclude:['y'],originSiteKey:'z'}).map((item)=>item.site.key);
  assert.deepEqual(ranked,['z','x']);
});

test('候选池：写入后可命中，TTL 过期后失效，forget 立即清掉',()=>{
  let clock=1000;
  const store=createBestStore({ttlMs:500,now:()=>clock});
  store.put('嫁金钗','第1集',{url:'https://cdn.test/a.mp4',siteKey:'k',siteName:'源',episode:{name:'第1集'},player:{streamUrl:'https://s/api/media?token=t'}});
  assert.ok(store.get('嫁金钗','第1集'));
  assert.ok(store.get('嫁金钗',''),'空集名要能命中"本片默认最优"');
  clock+=600;
  assert.equal(store.get('嫁金钗','第1集'),undefined,'过期必须失效，不能让播放器拿到旧令牌');
  store.put('嫁金钗','第1集',{url:'https://cdn.test/a.mp4',siteKey:'k'});
  store.forget('嫁金钗','第1集');
  assert.equal(store.get('嫁金钗','第1集'),undefined);
});

test('raceResolve：谁先出地址就用谁，慢的不再拖住起播',async()=>{
  const store=createBestStore();
  const started=Date.now();
  const slow=async()=>{ await new Promise((resolve)=>setTimeout(resolve,800)); return {url:'https://cdn.test/slow'}; };
  const fast=async()=>{ await new Promise((resolve)=>setTimeout(resolve,50)); return {url:'https://cdn.test/fast'}; };
  const result=await store.raceResolve([slow,fast],3000);
  assert.equal(result.url,'https://cdn.test/fast');
  assert.ok(Date.now()-started<500,'必须等服务返回，不能被 800ms 的慢源挡住');
});

test('raceResolve：全部失败或超时要返回 undefined，不能挂住请求',async()=>{
  const store=createBestStore();
  const fail=async()=>({state:'not-found'});
  assert.equal(await store.raceResolve([fail,fail],2000),undefined);
  const hang=()=>new Promise(()=>{});
  const started=Date.now();
  assert.equal(await store.raceResolve([hang],300),undefined);
  assert.ok(Date.now()-started<900,'deadline 必须生效');
  assert.equal(await store.raceResolve([],1000),undefined,'没有候选要立刻返回');
});

test('质量分只用于排序，不影响可播性',()=>{
  assert.ok(qualityOf('4K 原画')>qualityOf('1080p'));
  assert.ok(qualityOf('1080p')>qualityOf('720p'));
  assert.ok(qualityOf('未知')>0);
});
