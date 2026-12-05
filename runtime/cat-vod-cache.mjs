// cat 自带的播放缓存（vod_cache）默认只有 100MB / 256 项。
//
// 实测问题：4K 网盘源单集动辄几个 GB，100MB 的缓存池很快被抽干；
// 抽干后它的取块逻辑（PDt）只会对着缺失的 .dl 反复 open，不会重新下载，
// 于是日志里每 0.3 秒刷一条 ENOENT，播放器侧就是"取流中断 / 连续取流中断"。
//
// 这里把预算改成可配（默认 1GB、2048 项），并且用磁盘剩余空间的 20% 封顶，
// 避免在 NAS 上把盘写满。任何一步不成立都退回原来的 100MB，行为与不打补丁一致。
const DEFAULT_MB = 1024;
const DEFAULT_ENTRIES = 2048;

function budgetExpression(dirVariable, megabytes) {
  const bytes = Math.floor(megabytes) * 1024 * 1024;
  // statfsSync 在 Node 18.15+ 才有；老 Node 或异常时返回 0，
  // 由外层 Math.max(100MB, …) 兜回默认预算。
  return 'Math.max(100*1024*1024,Math.min(' + String(bytes) +
    ',(()=>{try{const fs=require("fs");if(typeof fs.statfsSync!=="function")return 0;' +
    'const s=fs.statfsSync(' + dirVariable + ');return Math.floor(s.bavail*s.bsize*0.2)}catch{return 0}})()))';
}

/** 把 cat bundle 里的 vod_cache 预算放大；匹配不到就原样返回。 */
export function patchCatVodCache(source, options = {}) {
  const megabytes = Number(options.megabytes || process.env.OKBOX_VOD_CACHE_MB || DEFAULT_MB) || DEFAULT_MB;
  const entries = Math.max(256, Number(options.entries || process.env.OKBOX_VOD_CACHE_ENTRIES || DEFAULT_ENTRIES) || DEFAULT_ENTRIES);
  if (!(megabytes > 0)) return { source, enabled: false };
  // 变量名在不同 bundle 版本里是混淆过的（DH/RDt/NDt、cG/ETt/TTt …），
  // 所以按结构匹配：目录常量、预算常量、条目常量三者紧挨着出现。
  const pattern = /([A-Za-z_$][\w$]*)=[A-Za-z_$][\w$]*\.default\.join\(process\.env\.NODE_PATH\|\|process\.cwd\(\),"vod_cache"\),([A-Za-z_$][\w$]*)=100\*1024\*1024,([A-Za-z_$][\w$]*)=256/g;
  let hits = 0;
  const output = source.replace(pattern, (whole, dir, budget, entry) => {
    hits += 1;
    return whole
      .replace(String(budget) + '=100*1024*1024', String(budget) + '=' + budgetExpression(dir, megabytes))
      .replace(',' + String(entry) + '=256', ',' + String(entry) + '=' + String(entries));
  });
  return { source: output, enabled: hits > 0 };
}
