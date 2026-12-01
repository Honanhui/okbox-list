// 解析服务表：把"需要网页解析"的线路从"写死一家"改成"可配置、按序尝试"。
//
// 三种适配器：
//   hhjx  —— window.__HHJX_BOOTSTRAP__ + /api/parse 协议（历史适配，行为不变）
//   json  —— 通用 JSON 解析接口：GET/POST ?url=<媒体页>，响应里取 url/playUrl/data.url
//   page  —— 通用页面提取：抓页面 HTML，从内联脚本/JSON 里提取 .m3u8 / .mp4 地址
//
// 配置来源（按优先级）：
//   1. 环境变量 PARSE_SERVICES（JSON 数组字符串）
//   2. $PARSE_SERVICES_FILE，默认 /data/parse-services.json
//   3. 内置：仅 hhjx
// 条目结构：
//   {"name":"示例","type":"json","hosts":["parse.example.com"],"endpoint":"https://parse.example.com/api",
//    "method":"GET","urlParam":"url","referer":"https://parse.example.com/"}
// hosts 为空表示"任意站点都可用"（只会作为兜底，按数组顺序尝试）。
import fs from 'node:fs';

const HHJX_HOST = 'hhjx.hhplayer.com';
const BUILTIN = [{ name: 'hhjx', type: 'hhjx', hosts: [HHJX_HOST] }];
let cached = null;
let cachedFrom = '';

function normalize(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && typeof item === 'object')
    .map((item) => ({
      name: String(item.name || item.type || 'parse').slice(0, 40),
      type: String(item.type || 'page').toLowerCase(),
      hosts: Array.isArray(item.hosts) ? item.hosts.map((h) => String(h).toLowerCase()).filter(Boolean) : [],
      endpoint: String(item.endpoint || '').trim(),
      method: String(item.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET',
      urlParam: String(item.urlParam || 'url'),
      referer: String(item.referer || '').trim()
    }))
    .filter((item) => ['hhjx', 'json', 'page'].includes(item.type));
}

export function parseServices() {
  const fromEnv = String(process.env.PARSE_SERVICES || '').trim();
  const file = String(process.env.PARSE_SERVICES_FILE || '/data/parse-services.json').trim();
  const key = fromEnv || file;
  if (cached && cachedFrom === key) return cached;
  let list = null;
  if (fromEnv) {
    try { list = normalize(JSON.parse(fromEnv)); } catch { list = null; }
  }
  if (!list && file) {
    try { list = normalize(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { list = null; }
  }
  if (!list || list.length === 0) list = BUILTIN;
  // hhjx 永远留在表里（配置里没写也补上），避免老线路回归失败。
  if (!list.some((item) => item.type === 'hhjx')) list = [...BUILTIN, ...list];
  cached = list;
  cachedFrom = key;
  return cached;
}

export function servicesForHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return parseServices().filter((item) => item.hosts.includes(host));
}

export function genericServices() {
  return parseServices().filter((item) => item.hosts.length === 0);
}

export function hhjxHost() { return HHJX_HOST; }
