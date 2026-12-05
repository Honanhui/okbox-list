// 服务端择优的两个数据面：
//   1. 源评分表（哪个源靠谱、出地址快、清晰度高）
//   2. 候选池（某部片某一集已经解析好的直链，App 起播时直接拿走）
// 这里只做纯数据与调度，不做 search/detail/player 的协议处理；
// 具体取流由 server.js 注入，保持模块可单独测试。
import fs from 'node:fs/promises';
import path from 'node:path';

// 源站标题常带画质前缀/后缀（「嫁金钗（臻彩）」「[4K] 某某」），
// 只去掉标签本身，不去掉括号里的正片名，避免把两部不同的片匹配到一起。
const QUALITY_TAG = /[（(【\[]\s*(?:臻彩|4k|8k|1080p|2160p|hdr(?:10)?\+?|杜比视界|蓝光|超清|高清|原画)\s*[）)】\]]/gi;

/** 标题归一化：只用于匹配，不用于展示。 */
export function normalizedTitle(value) {
  return String(value || '').replace(QUALITY_TAG, '').toLowerCase()
    .replace(/[\s·：:《》「」【】\[\]（）()<>]/g, '').trim();
}

/** 集数归一化：`第3集` / `03` / `S01E03` 都要落到同一个 key 上。 */
export function normalizedEpisode(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const explicit = text.match(/第\s*0*(\d{1,4})\s*(?:集|话|期)/) ||
    text.match(/\bS\d+[ ._-]*E0*(\d{1,4})(?=$|[^0-9])/i) ||
    text.match(/(?:^|[^A-Za-z0-9])E(?:P)?0*(\d{1,4})(?=$|[^A-Za-z0-9])/i);
  if (explicit) return '#' + String(Number(explicit[1]));
  const plain = text.replace(/\[[^\]]*(?:GB|MB|TB)[^\]]*\]/gi, '').trim()
    .match(/^(?:第)?0*(\d{1,4})(?:集|话|期)?(?=$|[.\s_-])/);
  if (plain) return '#' + String(Number(plain[1]));
  return text;
}

export function poolKey(title, episodeName) {
  return normalizedTitle(title) + '|' + normalizedEpisode(episodeName);
}

const DEFAULT_TTL_MS = 20 * 60 * 1000;
const MAX_POOL = 256;
const QUALITY_SCORE = { '4k': 1, '2160p': 1, '1080p': 0.66, '720p': 0.33 };

/** 清晰度从标题/集名里猜，只影响排序权重。 */
export function qualityOf(text) {
  const value = String(text || '').toLowerCase();
  if (/4k|2160p|uhd/.test(value)) return 1;
  if (/1080p|蓝光|原画/.test(value)) return 0.66;
  if (/720p|高清/.test(value)) return 0.33;
  return 0.15;
}

export function createBestStore(options = {}) {
  const {
    persistPath = '',
    ttlMs = DEFAULT_TTL_MS,
    log = () => {},
    now = () => Date.now()
  } = options;
  const pool = new Map();
  const scores = new Map();
  let writing = Promise.resolve();
  let dirty = false;

  function scoreOf(siteKey) {
    const item = scores.get(siteKey);
    if (!item) {
      // 没有任何样本时给中间分，让新源有机会被探到，但不至于压过老源。
      return 0.45;
    }
    const samples = item.ok + item.fail;
    const okRate = (item.ok + 1) / (samples + 2);
    const ttfb = item.ttfbCount > 0 ? item.ttfbSum / item.ttfbCount : 3000;
    const speed = Math.max(0, Math.min(1, 1 - ttfb / 4000));
    const quality = item.quality || 0.15;
    let value = 0.5 * okRate + 0.3 * quality + 0.2 * speed;
    // 最近连续失败要压下去，避免每次都排在最前面再失败一遍。
    const recentFail = item.lastFailAt && item.lastOkAt
      ? item.lastFailAt > item.lastOkAt
      : Boolean(item.lastFailAt);
    if (recentFail) value -= 0.15;
    if (item.failStreak >= 2) value -= 0.1;
    return Math.max(0, Math.min(1, value));
  }

  function note(siteKey, result = {}) {
    if (!siteKey) return;
    const item = scores.get(siteKey) || {
      ok: 0, fail: 0, ttfbSum: 0, ttfbCount: 0, quality: 0,
      failStreak: 0, lastFailAt: 0, lastOkAt: 0
    };
    if (result.ok) {
      item.ok += 1;
      item.failStreak = 0;
      item.lastOkAt = now();
      const ttfb = Number(result.ttfbMs);
      if (Number.isFinite(ttfb) && ttfb > 0) {
        item.ttfbSum += ttfb;
        item.ttfbCount += 1;
      }
      if (Number.isFinite(Number(result.quality))) {
        item.quality = Math.max(item.quality * 0.7, Number(result.quality));
      }
    } else {
      item.fail += 1;
      item.failStreak += 1;
      item.lastFailAt = now();
    }
    scores.set(siteKey, item);
    dirty = true;
    scheduleSave();
  }

  /** 评分排序：分数高的在前，同分保持订阅顺序。 */
  function rank(sites, filter = {}) {
    const excluded = new Set((filter.exclude || []).filter(Boolean));
    const origin = String(filter.originSiteKey || '');
    const list = sites.filter((site) => site && site.key && !excluded.has(site.key));
    const withScore = list.map((site, index) => ({ site, index, score: scoreOf(site.key) }));
    withScore.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      // 同分时，用户当前点的源略优先，避免"看起来换了个源但没变好"。
      const leftOrigin = left.site.key === origin ? 1 : 0;
      const rightOrigin = right.site.key === origin ? 1 : 0;
      if (rightOrigin !== leftOrigin) return rightOrigin - leftOrigin;
      return left.index - right.index;
    });
    return withScore;
  }

  function get(title, episodeName) {
    const item = pool.get(poolKey(title, episodeName));
    if (!item) return undefined;
    if (item.expiresAt <= now()) {
      pool.delete(poolKey(title, episodeName));
      return undefined;
    }
    return item;
  }

  function put(title, episodeName, entry) {
    if (!title || !entry || !entry.url) return undefined;
    const key = poolKey(title, episodeName);
    const item = { ...entry, storedAt: now(), expiresAt: now() + ttlMs };
    pool.set(key, item);
    // 同时更新"本片默认最优"：预热时只知道片名、还不知道要点哪一集，
    // 起播那一刻要能按片名直接命中。
    if (normalizedEpisode(episodeName)) pool.set(poolKey(title, ''), item);
    // 同一部片的其它集留不久也没用，按容量淘汰最老的，防止无限增长。
    if (pool.size > MAX_POOL) {
      const oldest = [...pool.entries()].sort((a, b) => a[1].storedAt - b[1].storedAt)
        .slice(0, pool.size - MAX_POOL);
      for (const [key2] of oldest) pool.delete(key2);
    }
    dirty = true;
    scheduleSave();
    return item;
  }

  function prune() {
    const time = now();
    for (const [key, item] of pool) {
      if (item.expiresAt <= time) pool.delete(key);
    }
  }

  function snapshot() {
    return {
      savedAt: now(),
      scores: Object.fromEntries(scores),
      pool: Object.fromEntries(pool)
    };
  }

  function scheduleSave() {
    if (!persistPath) return;
    writing = writing.then(async () => {
      if (!dirty) return;
      dirty = false;
      try {
        await fs.mkdir(path.dirname(persistPath), { recursive: true, mode: 0o700 });
        const tmp = persistPath + '.tmp';
        await fs.writeFile(tmp, JSON.stringify(snapshot()), { mode: 0o600 });
        await fs.rename(tmp, persistPath);
      } catch (error) {
        log('择优缓存保存失败', { message: error.message });
      }
    }).catch(() => {});
  }

  async function load() {
    if (!persistPath) return;
    try {
      const raw = JSON.parse(await fs.readFile(persistPath, 'utf8'));
      for (const [key, value] of Object.entries(raw.scores || {})) {
        if (value && typeof value === 'object') scores.set(key, value);
      }
      const time = now();
      for (const [key, value] of Object.entries(raw.pool || {})) {
        if (value && value.expiresAt > time) pool.set(key, value);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') log('择优缓存读取失败', { message: error.message });
    }
  }

  function stats() {
    return { sites: scores.size, scripts: pool.size };
  }

  /**
   * 多个 worker 并发跑，谁先拿到地址就用谁；deadline 到了还没成功就返回 undefined。
   * worker 内部自己循环取下一个候选源，所以不会出现"3 个槽位被慢源占死"。
   */
  async function raceResolve(workers, deadlineMs) {
    if (!workers.length) return undefined;
    const limit = Math.max(0, Number(deadlineMs) || 0);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(undefined), limit);
      Promise.all(workers.map((worker) => Promise.resolve().then(worker)
        .then((value) => { if (value && value.url) finish(value); return value; })
        .catch(() => undefined)))
        .finally(() => finish(undefined));
    });
  }

  function forget(title, episodeName) {
    pool.delete(poolKey(title, episodeName));
  }

  return { note, scoreOf, rank, get, put, prune, load, stats, raceResolve, forget, poolKey };
}
