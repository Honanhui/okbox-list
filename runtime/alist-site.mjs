// AList 站点适配：把 AList 的目录/文件直接变成可播放条目。
//
// 为什么这么做：AList 的原生能力就是"给一条直链，播放器自己连网盘"。
// cat 的播放结果是它自己的缓存地址（/r/<id>/…），所有字节都要经过 NAS；
// AList 的 /d/<path>?sign= 在网盘支持直连时就是一个 302，播放器直连 CDN。
// 这条路径和 alist-tvbox 完全一致，区别只是我们把它接进了 OKBOX 的源列表。
//
// 实测（AList v3，Local 驱动）：/d/ 带 sign 可匿名访问、支持 Range（206）；
// /api/fs/get 返回 raw_url（网盘直链）与 sign。播放取 raw_url，取不到再退回 /d/。

const VIDEO_EXT = /\.(mp4|mkv|avi|ts|m2ts|m3u8|flv|mov|wmv|webm|rmvb|mpg|mpeg|iso|m4v)$/i;

function joinPath(base, name) {
  const left = String(base || '/').replace(/\/+$/, '');
  return `${left}/${name}`.replace(/\/{2,}/g, '/');
}

function isLoopback(url) {
  try {
    const host = new URL(url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '0.0.0.0' || host === '::1';
  } catch { return false; }
}

/** AList 返回的 raw_url 有时是 127.0.0.1（容器内视角），手机是访问不到的。 */
function reachable(url, baseUrl) {
  if (!isLoopback(url)) return url;
  try {
    const origin = new URL(baseUrl).origin;
    const parsed = new URL(url);
    return origin + parsed.pathname + parsed.search;
  } catch { return url; }
}

export function createAlistSite(options) {
  const baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
  const token = String(options.token || '');
  const rootPath = String(options.root || '/');
  const fetcher = options.fetcher || fetch;
  const pageSize = Math.max(20, Number(options.pageSize || 100));
  // direct：直链直给（少一跳）；302：借 AList 的 /d/ 跳一次。两者字节都不经网关。
  const mode = String(options.mode || process.env.OKBOX_ALIST_MODE || 'direct').toLowerCase() === '302' ? '302' : 'direct';
  const playHeaders = options.headers && typeof options.headers === 'object' ? options.headers : null;

  async function call(apiPath, body) {
    const response = await fetcher(baseUrl + apiPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw new Error(`AList 接口 HTTP ${response.status}`);
    const json = await response.json();
    if (json.code !== 200) throw new Error(json.message || 'AList 接口返回失败');
    return json.data;
  }

  async function list(dir, page) {
    const data = await call('/api/fs/list', { path: dir, password: '', page: page || 1, per_page: pageSize, refresh: false });
    const content = Array.isArray(data?.content) ? data.content : [];
    return { content, total: Number(data?.total) || content.length };
  }

  async function stat(filePath) {
    return call('/api/fs/get', { path: filePath, password: '' });
  }

  /**
   * 播放地址：参照 AList 的换链模式，不照搬它的 302 动作。
   *
   * AList 之所以必须回 302，是因为它的客户端是别人的播放器，只认一个 URL；
   * 我们要面对的是自己的 App，能直接收 JSON 里的地址，所以可以省掉这一跳：
   *   direct（默认）：直接给网盘 CDN 直链（raw_url，带签名），播放器连过去就是终点。
   *   302（OKBOX_ALIST_MODE=302）：给 /d/<path>?sign=，由 AList 回 302 再转到 CDN。
   * 两种都满足"字节不经过网关"；直连只是少一次 302 往返。
   * 直链拿不到时（驱动不给 raw_url）一律退回 /d/。
   */
  async function playUrl(filePath) {
    const data = await stat(filePath);
    const sign = String(data?.sign || '').trim();
    const raw = String(data?.raw_url || '').trim();
    const hasRaw = /^https?:\/\//i.test(raw);
    const signedUrl = () => {
      const quoted = filePath.split('/').map((part) => encodeURIComponent(part)).join('/');
      return reachable(`${baseUrl}/d${quoted.startsWith('/') ? '' : '/'}${quoted}?sign=${encodeURIComponent(sign)}`, baseUrl);
    };
    if (mode === '302' && sign) return signedUrl();
    if (hasRaw) return reachable(raw, baseUrl);
    if (sign) return signedUrl();
    throw new Error('AList 没有返回播放签名或直链');
  }

  function toItem(dir, entry) {
    const itemPath = joinPath(dir, entry.name);
    return {
      vod_id: itemPath,
      vod_name: entry.name,
      vod_pic: '',
      vod_remarks: entry.is_dir ? '文件夹' : (Number(entry.size) > 0 ? `${(Number(entry.size) / 1048576).toFixed(0)}MB` : ''),
      vod_play_url: entry.is_dir ? '' : `${entry.name}$${itemPath}`
    };
  }

  async function browse(dir, page) {
    const { content, total } = await list(dir, page);
    const dirs = content.filter((entry) => entry.is_dir);
    const files = content.filter((entry) => !entry.is_dir && VIDEO_EXT.test(entry.name));
    return { list: [...dirs, ...files].map((entry) => toItem(dir, entry)), total };
  }

  return {
    key: 'okbox-alist',
    async home() {
      return browse(rootPath, 1);
    },
    async category(categoryId, page) {
      return browse(categoryId || rootPath, page);
    },
    async search(keyword, page) {
      const data = await call('/api/fs/search', {
        parent: rootPath, keywords: keyword, scope: 0, page: page || 1, per_page: pageSize
      });
      const content = Array.isArray(data?.content) ? data.content : [];
      return {
        list: content.filter((entry) => !entry.is_dir && VIDEO_EXT.test(entry.name)).map((entry) => ({
          vod_id: joinPath(String(entry.parent || rootPath), entry.name),
          vod_name: entry.name,
          vod_pic: '',
          vod_remarks: '',
          vod_play_url: `${entry.name}$${joinPath(String(entry.parent || rootPath), entry.name)}`
        }))
      };
    },
    async detail(id) {
      const entry = await stat(id).catch(() => null);
      if (entry && entry.name && entry.is_dir === false) {
        return {
          list: [{
            vod_id: id, vod_name: entry.name, vod_pic: '', vod_remarks: '',
            vod_play_from: 'AList', vod_play_url: `${entry.name}$${id}`
          }]
        };
      }
      const { content } = await list(id);
      // 一个文件夹就是一季：里面所有视频文件按名称排序当剧集。
      const episodes = content
        .filter((item) => !item.is_dir && VIDEO_EXT.test(item.name))
        .sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }))
        .map((item) => `${item.name}$${joinPath(id, item.name)}`)
        .join('#');
      const name = id.split('/').filter(Boolean).pop() || 'AList';
      return { list: [{ vod_id: id, vod_name: name, vod_pic: '', vod_remarks: '', vod_play_from: 'AList', vod_play_url: episodes }] };
    },
    async play(id) {
      const url = await playUrl(id);
      return playHeaders ? { url, headers: playHeaders } : { url };
    }
  };
}
