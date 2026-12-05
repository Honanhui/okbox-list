import test from 'node:test';
import assert from 'node:assert/strict';
import {createAlistSite} from '../runtime/alist-site.mjs';

// 用真实 AList v3 的响应形状做桩：/api/fs/list 的 content、/api/fs/get 的 raw_url+sign。
function fixture(entries, getResult) {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    if (url.endsWith('/api/fs/list')) {
      return { ok: true, json: async () => ({ code: 200, data: { content: entries, total: entries.length } }) };
    }
    if (url.endsWith('/api/fs/get')) {
      return { ok: true, json: async () => ({ code: 200, data: getResult }) };
    }
    if (url.endsWith('/api/fs/search')) {
      return { ok: true, json: async () => ({ code: 200, data: { content: entries } }) };
    }
    throw new Error('unexpected ' + url);
  };
  return { calls, site: createAlistSite({ baseUrl: 'http://nas:5244', token: 't', root: '/影视', fetcher }) };
}

test('AList 首页列出文件夹和视频文件，非视频文件被过滤', async () => {
  const { site, calls } = fixture([
    { name: '嫁金钗', is_dir: true, size: 0 },
    { name: '说明.txt', is_dir: false, size: 10 },
    { name: 'demo.mp4', is_dir: false, size: 2048 }
  ], {});
  const page = await site.home();
  assert.deepEqual(page.list.map((item) => item.vod_name), ['嫁金钗', 'demo.mp4']);
  assert.equal(calls[0].body.path, '/影视');
  assert.equal(page.list[1].vod_remarks, '0MB');
});

test('详情把文件夹里的视频按自然序排成剧集', async () => {
  const entries = [
    { name: '第10集.mp4', is_dir: false, size: 1 },
    { name: '第2集.mp4', is_dir: false, size: 1 },
    { name: '第1集.mp4', is_dir: false, size: 1 }
  ];
  const { site } = fixture(entries, {});
  const detail = await site.detail('/影视/嫁金钗');
  assert.equal(detail.list[0].vod_play_from, 'AList');
  assert.deepEqual(detail.list[0].vod_play_url.split('#').map((part) => part.split('$')[0]),
    ['第1集.mp4', '第2集.mp4', '第10集.mp4']);
  assert.ok(detail.list[0].vod_play_url.endsWith('$/影视/嫁金钗/第10集.mp4'));
});

test('播放默认直接把网盘 CDN 直链给播放器，没有直链才退回 /d/ 签名地址', async () => {
  // 参照 AList 的换链模式而非照搬它的 302：我们能直接收地址，就少一跳。
  const direct = fixture([], { raw_url: 'https://cdn.example.com/a.mp4?token=1', sign: 'abc=:0' });
  assert.equal((await direct.site.play('/mnt/a.mp4')).url, 'https://cdn.example.com/a.mp4?token=1');
  // 驱动不给 raw_url（如 Local / 部分网盘）时借 AList 的 /d/。
  const signed = fixture([], { sign: 'abc=:0' });
  assert.equal((await signed.site.play('/mnt/a.mp4')).url, 'http://nas:5244/d/mnt/a.mp4?sign=abc%3D%3A0');
  const localOnly = fixture([], { raw_url: 'http://127.0.0.1:5244/p/mnt/a.mp4?sign=x' });
  assert.equal((await localOnly.site.play('/mnt/a.mp4')).url, 'http://nas:5244/p/mnt/a.mp4?sign=x');
});

test('OKBOX_ALIST_MODE=302 时改用 AList /d/ 跳转；可附带 Referer/UA 头', async () => {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push(url);
    if (url.endsWith('/api/fs/get')) {
      return { ok: true, json: async () => ({ code: 200, data: { raw_url: 'https://cdn.example.com/a.mp4', sign: 'abc=:0' } }) };
    }
    throw new Error('unexpected ' + url);
  };
  const site = createAlistSite({
    baseUrl: 'http://nas:5244', token: 't', root: '/', mode: '302',
    headers: { Referer: 'https://pan.quark.cn' }, fetcher
  });
  const played = await site.play('/mnt/a.mp4');
  assert.equal(played.url, 'http://nas:5244/d/mnt/a.mp4?sign=abc%3D%3A0');
  assert.deepEqual(played.headers, { Referer: 'https://pan.quark.cn' });
});
