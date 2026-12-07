// library.js —— 抓取库：manifest 索引、去重与增量、index.md 生成
// 对应课程：Raw 层的资产管理 + 第⑥步 index 目录的雏形
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MANIFEST = 'manifest.json';
const INDEX = 'index.md';

const manifestPath = (dir) => path.join(dir, MANIFEST);

function loadManifest(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(manifestPath(dir), 'utf8'));
    if (!Array.isArray(m.pages)) m.pages = [];
    return { version: 1, pages: [], ...m };
  } catch {
    return { version: 1, pages: [], createdAt: new Date().toISOString() };
  }
}

function saveManifest(dir, m) {
  m.updatedAt = new Date().toISOString();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(manifestPath(dir), JSON.stringify(m, null, 2), 'utf8');
}

// 内容指纹：用于判断「重抓同一页内容是否变了」（增量抓取的核心）
const contentHash = (s) => crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex').slice(0, 16);

// URL 归一化：忽略 hash、末尾斜杠、常见追踪参数，避免同一页被当成两页
function normalizeUrl(u) {
  try {
    const url = new URL(u);
    url.hash = '';
    [...url.searchParams.keys()].forEach((k) => {
      if (/^(utm_|spm|from|share|ref|fr|src)/i.test(k)) url.searchParams.delete(k);
    });
    let s = url.toString();
    if (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch { return String(u || '').trim(); }
}

const findByUrl = (m, url) => {
  const key = normalizeUrl(url);
  return m.pages.find((p) => normalizeUrl(p.url) === key) || null;
};

/**
 * 写入/更新一条记录
 * @returns {{status:'added'|'updated'|'unchanged', page:object, previous?:object}}
 */
function upsert(m, page) {
  const prev = findByUrl(m, page.url);
  if (!prev) {
    m.pages.push(page);
    return { status: 'added', page };
  }
  if (prev.hash && page.hash && prev.hash === page.hash && prev.mode === page.mode) {
    return { status: 'unchanged', page: prev };
  }
  Object.assign(prev, page, { id: prev.id, firstSeen: prev.firstSeen || prev.time });
  return { status: 'updated', page: prev, previous: prev };
}

function removePage(m, id) {
  const i = m.pages.findIndex((p) => p.id === id);
  if (i === -1) return null;
  const [p] = m.pages.splice(i, 1);
  return p;
}

const fmtTime = (iso) => (iso || '').replace('T', ' ').slice(0, 16);

// Markdown 链接里的文件名：保留中文（Obsidian/编辑器更友好），只转义空格与括号
const linkSafe = (f) => String(f).replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');

/** 生成 index.md 目录（课程第⑥步雏形：按来源站点分栏 + 统计） */
function writeIndex(dir, m) {
  const byHost = new Map();
  for (const p of m.pages) {
    const h = p.host || '(未知来源)';
    if (!byHost.has(h)) byHost.set(h, []);
    byHost.get(h).push(p);
  }
  const totalChars = m.pages.reduce((s, p) => s + (p.chars || 0), 0);
  const lines = [];
  lines.push('# 抓取库目录 index');
  lines.push('');
  lines.push(`> 生成时间：${new Date().toISOString().replace('T', ' ').slice(0, 19)}`);
  lines.push(`> 页面总数：${m.pages.length} ｜ 来源站点：${byHost.size} ｜ 正文合计：${totalChars} 字`);
  lines.push('>');
  lines.push('> 说明：本目录是 LLM Wiki 的入口页雏形。问答时先读本页定位，再定向打开具体页面，不必遍历全部内容。');
  lines.push('');

  // 概览表
  lines.push('## 站点概览');
  lines.push('');
  lines.push('| 站点 | 页面数 | 正文字数 |');
  lines.push('|---|---|---|');
  [...byHost.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .forEach(([h, ps]) => lines.push(`| ${h} | ${ps.length} | ${ps.reduce((s, p) => s + (p.chars || 0), 0)} |`));
  lines.push('');

  // 分栏清单
  for (const [h, ps] of [...byHost.entries()].sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`## ${h}（${ps.length} 篇）`);
    lines.push('');
    ps.sort((a, b) => String(b.time).localeCompare(String(a.time)));
    for (const p of ps) {
      const tags = [];
      if (p.mode === 'refined') tags.push('精炼');
      if (p.interactCount) tags.push(`互动${p.interactCount}`);
      if (p.images) tags.push(`图${p.images}`);
      lines.push(`- [${p.title}](${linkSafe(p.file)}) —— ${p.chars} 字${tags.length ? ' ｜ ' + tags.join(' ｜ ') : ''} ｜ ${fmtTime(p.time)}`);
    }
    lines.push('');
  }

  // 最近抓取
  lines.push('## 最近抓取');
  lines.push('');
  [...m.pages].sort((a, b) => String(b.time).localeCompare(String(a.time))).slice(0, 10)
    .forEach((p) => lines.push(`- ${fmtTime(p.time)} ｜ [${p.title}](${linkSafe(p.file)}) ｜ ${p.host}`));
  lines.push('');

  const md = lines.join('\n');
  fs.writeFileSync(path.join(dir, INDEX), md, 'utf8');
  return { path: path.join(dir, INDEX), markdown: md };
}

// 生成安全的文件名（保留中文，去掉路径分隔符与控制字符）
function safeName(s, max = 80) {
  return (s || 'page')
    .replace(/[\\/:*?"<>|#\n\r\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[_\s]+|[_\s]+$/g, '')
    .slice(0, max) || 'page';
}

function uniqueFile(dir, base, ext = '.md') {
  let name = `${safeName(base)}${ext}`;
  let i = 1;
  while (fs.existsSync(path.join(dir, name))) {
    name = `${safeName(base)}_${i}${ext}`;
    i++;
    if (i > 500) break;
  }
  return name;
}

function removeFile(dir, file) {
  try { fs.rmSync(path.join(dir, file), { force: true }); return true; } catch { return false; }
}

function stats(m) {
  const hosts = new Set(m.pages.map((p) => p.host));
  return {
    pages: m.pages.length,
    hosts: hosts.size,
    chars: m.pages.reduce((s, p) => s + (p.chars || 0), 0),
    refined: m.pages.filter((p) => p.mode === 'refined').length,
    images: m.pages.reduce((s, p) => s + (p.images || 0), 0),
  };
}

module.exports = {
  MANIFEST, INDEX, manifestPath,
  loadManifest, saveManifest, contentHash, normalizeUrl, findByUrl, upsert,
  removePage, writeIndex, safeName, uniqueFile, removeFile, stats,
};
