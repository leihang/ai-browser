// clean.js —— Raw → Source 清洗（课程流水线第②步）
// 设计原则（来自课程）：清洗是确定性规则，纯代码完成，不消耗大模型；
// 只有「AI 精炼成 source 页」（Lab1 模板）才需要调模型。
//
// 删除：页脚备案/许可证/版权、社交导流、导航链接行、空链接、JavaScript 提示、重复噪声行
// 保留：正文、图片 alt 痕迹、互动数据（点赞/评论/收藏 —— 课程特意保留，用于判断受欢迎程度）

// 每行超过这个长度就不当噪声删（避免误删含"版权"字样的正文段落）
const NOISE_MAX_LEN = 140;

// 行级噪声规则：命中即删（配合长度上限）
const NOISE_RULES = [
  /[京津冀沪粤浙苏鲁川闽皖湘鄂豫冀晋辽吉黑蒙宁新藏青甘陕渝桂黔滇琼]ICP[备证]?\s*[0-9\-号]*/,
  /公网安备|公安备案|网安备|beian\.(mps|miit)\.gov\.cn/,
  /互联网新闻信息服务许可证|网络文化经营许可证|信息网络传播视听节目许可证|增值电信业务经营许可证/,
  /互联网宗教信息服务许可证|药品医疗器械网络信息服务备案|医疗器械网络交易服务/,
  /药品网络交易服务第三方平台备案|营业性演出许可证|广播电视节目制作经营许可证/,
  /营业执照|统一社会信用代码/,
  // 只匹配明确的页脚版权声明；不要用裸「版权归」，否则会误删「版权归属」这类正常论述
  /©\s*\d{4}|版权所有|版权归[^。；，]{0,20}所有|保留所有权利|Copyright\s*©?\s*\d{4}/i,
  /免责声明|法律责任|如有侵权|举报邮箱|联系客服|客服电话|服务热线/,
  /关注我们|扫码关注|微信公众号|官方微博|抖音号|点击关注|订阅我们|加入社群/,
  /请(关闭|开启).{0,12}(JavaScript|JS|脚本)/i,
  /^\s*(\[\]\([^)]*\)\s*)+$/,                     // 纯空链接行
  /^\s*[\|\-\s]{6,}\s*$/,                          // 纯分隔符行
  /^\s*(首页|导航|菜单|返回顶部|回到顶部|更多|展开|收起)\s*$/,
  /^\s*(广告|推广|赞助内容|Sponsored)\s*$/i,
];

// 互动数据：课程要求保留（点赞/评论/收藏等），单独抽出来标注
const INTERACT_RE = /(点赞|获赞|赞同|评论|回复|收藏|转发|分享|浏览|阅读|播放)[^\d]{0,6}(\d[\d,\.]*\s*(万|w|k|千)?)|(\d[\d,\.]*\s*(万|w|k|千)?)\s*(次|个|条)?\s*(点赞|评论|收藏|转发|浏览|阅读|播放)/i;

const isNavLine = (line) => {
  const links = line.match(/\[[^\]]*\]\([^)]*\)/g) || [];
  const textOnly = line.replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/[|\-•·\s]/g, '');
  return links.length >= 4 && textOnly.length <= 12;   // 多个链接 + 几乎没有正文 = 导航条
};

/**
 * 清洗 Markdown 正文
 * @param {string} body 原始正文（已由 Readability/Turndown 转好）
 * @returns {{body: string, removed: number, interact: string[], stats: object}}
 */
function cleanMarkdown(body) {
  body = typeof body === 'string' ? body : '';
  const rawChars = body.length;
  const lines = body.split('\n');
  const out = [];
  const interact = [];
  const seenShort = new Map();     // 短行去重计数
  let removed = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/[ \t]+$/g, '').replace(/^[ \t]+/g, (m) => (m.length > 3 ? '  ' : m));
    const trimmed = line.trim();

    if (!trimmed) { out.push(''); continue; }

    // 1) 过长行不当噪声（可能是正文）
    const shortEnough = trimmed.length <= NOISE_MAX_LEN;

    // 2) 规则命中即删
    if (shortEnough && NOISE_RULES.some((re) => re.test(trimmed))) { removed++; continue; }

    // 3) 导航链接行
    if (isNavLine(trimmed)) { removed++; continue; }

    // 4) 互动数据行：抽出来，不放进正文
    if (INTERACT_RE.test(trimmed) && trimmed.length <= 80) {
      interact.push(trimmed.replace(/^[>*\-\s]+/, ''));
      continue;
    }

    // 5) 极短重复行（页脚反复出现的词）
    if (trimmed.length <= 12) {
      const n = (seenShort.get(trimmed) || 0) + 1;
      seenShort.set(trimmed, n);
      if (n >= 4) { removed++; continue; }
    }

    out.push(line);
  }

  let cleaned = out.join('\n');
  // 6) 全局重复的长行去重：只针对「噪声型」重复（纯链接行、无标点广告语），
  //    避免误删正文中合法重复的句子（如列表项）
  const isNoiseLike = (t) =>
    /^(\[.*\]\(.*\)|<.*>|M{0,3}\s*$)/.test(t) ||     // 纯链接/HTML 残留/空标题
    !/[。！？；，、：""'']/.test(t) && t.length < 120;   // 无标点的短广告语
  const lineCount = new Map();
  cleaned.split('\n').forEach((l) => {
    const t = l.trim();
    if (t.length > 30 && isNoiseLike(t)) lineCount.set(t, (lineCount.get(t) || 0) + 1);
  });
  if ([...lineCount.values()].some((v) => v > 2)) {
    const emitted = new Set();
    cleaned = cleaned.split('\n').filter((l) => {
      const t = l.trim();
      if (t.length > 30 && lineCount.get(t) > 2) {
        if (emitted.has(t)) { removed++; return false; }
        emitted.add(t);
      }
      return true;
    }).join('\n');
  }

  // 7) 压缩空行、去首尾
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();

  return {
    body: cleaned,
    removed,
    interact,
    stats: { rawChars, cleanChars: cleaned.length, removedLines: removed, interactCount: interact.length },
  };
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

/**
 * 组装 source 页（对课程三层的 Raw→Source 中间态）
 */
function toSourcePage({ title, url, body, interact = [], stats = {}, stamp }) {
  body = typeof body === 'string' ? body : '';
  const host = hostOf(url);
  const when = stamp || new Date().toISOString().replace('T', ' ').slice(0, 19);
  const rawChars = Number(stats.rawChars) || 0;
  const cleanChars = Number(stats.cleanChars) || 0;
  const ratio = rawChars ? Math.round((1 - cleanChars / rawChars) * 100) : 0;
  const meta = [
    `> 原始链接：${url}`,
    `> 来源域名：${host}`,
    `> 抓取时间：${when}`,
    `> 正文约 ${body.length} 字（去噪 ${stats.removedLines || 0} 行，约 ${ratio}%）`,
  ];
  const interactBlock = interact.length
    ? `\n## 互动数据\n\n${interact.slice(0, 10).map((s) => `- ${s}`).join('\n')}\n`
    : '';

  return `# ${title}\n\n${meta.join('\n')}\n${interactBlock}\n---\n\n${body}\n`;
}

// ---------------- AI 精炼（课程 Lab1 模板，可选，消耗模型） ----------------
const REFINE_PROMPT = `你是 LLM Wiki 编译器。根据给定网页原文，输出一页 Wiki/source Markdown。

硬性规则：
1. 只保留原文事实，不编造数字、人名、机构名；原文没提到的信息写「原文未提及」。
2. 专有名词（产品/公司/项目/人物/技术概念）用 [[中文标准名]] 双向链接包裹，同一实体全篇同名。
3. 结构必须完整包含以下小标题：
   ## 核心主题
   ## 关键要点
   ## 关键词标签
   ## 相关实体 / 关联概念
4. 关键要点用无序列表，每条尽量可独立引用；总长控制在 800～1500 汉字。
5. 不要复制大段原文，不要广告话术、水印描述、页脚备案信息。
6. 直接输出 Markdown，不要任何解释性开场白。`;

/**
 * 调模型把正文精炼成 source 页（Lab1）
 * @param {(messages:any[])=>Promise<string>} callLLM 由调用方注入的模型调用函数
 */
async function refineSource(callLLM, { title, url, body }) {
  body = typeof body === 'string' ? body : '';
  if (typeof callLLM !== 'function') throw new Error('refineSource 需要传入 callLLM 函数');
  const MAX_INPUT = 12000;
  const truncated = body.length > MAX_INPUT ? `\n\n（注：原文较长，已截断至前 ${MAX_INPUT} 字）` : '';
  const input = `网页标题：${title}\n网页地址：${url}\n\n网页原文（已清洗）：\n${body.slice(0, MAX_INPUT)}${truncated}`;
  const reply = await callLLM([
    { role: 'system', content: REFINE_PROMPT },
    { role: 'user', content: input },
  ]);
  const text = String(reply || '').trim();
  const when = new Date().toISOString().replace('T', ' ').slice(0, 19);
  return `# ${title}\n\n> 原始链接：${url}\n> 来源域名：${hostOf(url)}\n> 精炼时间：${when}\n> 说明：本页由 AI 依据 Raw 原文编译（Ingest-time Intelligence）\n\n---\n\n${text}\n`;
}

module.exports = { cleanMarkdown, toSourcePage, refineSource, hostOf, INTERACT_RE };
