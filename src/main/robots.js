// robots.js —— 抓取前遵守目标站 robots.txt（合规侧「反爬」处理）
//
// 设计：
//   - 每个 origin 缓存一份 robots.txt（默认 1 小时），避免反复请求
//   - 解析 User-agent: * 的 Allow/Disallow；支持 * 通配符与 $ 结尾锚点
//   - 最长匹配优先，Allow 与 Disallow 等长时 Allow 胜（RFC 9309）
//   - 取不到 robots.txt / 网络失败 / 非 http(s) → 默认允许（标准行为）
//   - fetch 可注入，便于离线单测
'use strict';

const UA_TOKEN = 'ai-browser';
const DEFAULT_TTL_MS = 60 * 60 * 1000;   // 1 小时
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_ROBOTS_BYTES = 512 * 1024;     // 不解析超大文件

const cache = new Map(); // origin -> { rules: Array<{type, path, re}> | null, exp: number }

function ruleToRegex(path) {
  // 转义正则特殊字符，但保留 * 与 $
  let p = String(path).replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  p = p.replace(/\*/g, '.*');
  if (p.endsWith('$')) {
    return new RegExp('^' + p.slice(0, -1) + '$');
  }
  return new RegExp('^' + p);
}

/** 从 robots.txt 文本中抽出 User-agent: * (及 ai-browser) 组的 Allow/Disallow 规则 */
function parseRobots(text, uaToken = UA_TOKEN) {
  const groups = [];
  let cur = null;
  let lastWasAgent = false;

  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const val = line.slice(i + 1).trim();

    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else if (key === 'allow' || key === 'disallow') {
      lastWasAgent = false;
      if (cur) cur.rules.push({ type: key, path: val });
    } else {
      lastWasAgent = false;
    }
  }

  // 选中适用于我们的组：先精确匹配 uaToken，再退到 *
  const token = String(uaToken || '').toLowerCase();
  const matched = groups.filter((g) => g.agents.some((a) => a === token));
  const star = groups.filter((g) => g.agents.some((a) => a === '*'));
  const use = matched.length ? matched : star;

  const rules = [];
  for (const g of use) {
    for (const r of g.rules) {
      if (!r.path) continue; // 空的 Disallow 表示不限制
      rules.push({ type: r.type, path: r.path, re: ruleToRegex(r.path) });
    }
  }
  return rules;
}

/** 判断某路径（pathname + search）是否被解析后的规则允许 */
function isAllowedPath(rules, path) {
  if (!rules || !rules.length) return true;
  const p = String(path || '/');
  let bestLen = -1;
  let bestAllow = true; // 无匹配时默认允许

  for (const r of rules) {
    if (!r.re.test(p)) continue;
    const len = r.path.length;
    if (len > bestLen) { bestLen = len; bestAllow = r.type === 'allow'; }
    else if (len === bestLen && r.type === 'allow') bestAllow = true;
  }
  return bestAllow;
}

/** 取某 origin 的 robots 规则（带缓存）；拿不到返回 null（= 不限制） */
async function getRules(origin, opts = {}) {
  const ttl = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : DEFAULT_TTL_MS;
  const now = Date.now();
  const hit = cache.get(origin);
  if (hit && hit.exp > now) return hit.rules;

  const fetchFn = opts.fetch || globalThis.fetch;
  let rules = null;
  try {
    const res = await fetchFn(`${origin}/robots.txt`, {
      signal: AbortSignal.timeout(Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS),
      redirect: 'follow',
    });
    if (res && res.ok) {
      const text = await res.text();
      if (text && text.length <= MAX_ROBOTS_BYTES) rules = parseRobots(text, opts.uaToken || UA_TOKEN);
    }
  } catch { rules = null; }

  cache.set(origin, { rules, exp: now + ttl });
  return rules;
}

/** 合规检查入口：URL 是否被 robots.txt 允许抓取 */
async function isAllowedByRobots(url, opts = {}) {
  try {
    const u = new URL(String(url));
    if (!/^https?:$/.test(u.protocol)) return true;
    const rules = await getRules(u.origin, opts);
    if (!rules) return true;
    return isAllowedPath(rules, u.pathname + u.search);
  } catch {
    return true;
  }
}

function clearCache() { cache.clear(); }

module.exports = { parseRobots, isAllowedPath, isAllowedByRobots, clearCache };
