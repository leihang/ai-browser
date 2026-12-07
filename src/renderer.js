// renderer.js —— 工具栏、标签栏与面板交互
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (ts) => { try { return new Date(ts).toLocaleString('zh-CN', { hour12: false }); } catch { return ''; } };

// ---------- 导航 ----------
$('back').onclick = () => window.api.navBack();
$('forward').onclick = () => window.api.navForward();
$('reload').onclick = () => window.api.navReload();
$('go').onclick = go;
$('url').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
function go() {
  const u = $('url').value.trim();
  if (u) window.api.navGo(u);
}
let currentUrl = '';
window.api.onNavUpdate((info) => {
  if (info.url) { $('url').value = info.url; currentUrl = info.url; refreshStar(); }
  if (info.title) document.title = info.title;
});

// 收藏
async function refreshStar() {
  try {
    const on = await window.api.bookmarkState(currentUrl);
    $('star').textContent = on ? '★' : '☆';
    $('star').style.color = on ? '#f5a623' : '';
  } catch {}
}
$('star').onclick = async () => {
  const on = await window.api.bookmarkToggle({ url: currentUrl, title: document.title });
  $('star').textContent = on ? '★' : '☆';
  $('star').style.color = on ? '#f5a623' : '';
};

// ---------- 标签栏 ----------
let activeTabId = null;
const tabsEl = $('tabs');

function renderTabs(payload) {
  const list = Array.isArray(payload) ? payload : (payload.tabs || []);
  if (payload && payload.activeTabId != null) activeTabId = payload.activeTabId;
  else if (list.length && !list.some(t => t.id === activeTabId)) activeTabId = list[0].id;
  tabsEl.innerHTML = '';
  list.forEach((t) => {
    const div = document.createElement('div');
    div.className = 'tab-item' + (t.id === activeTabId ? ' active' : '');
    div.title = (t.title || '') + '\n' + (t.url || '');
    const ico = t.loading
      ? '<span class="loading"></span>'
      : (t.favicon ? `<img class="favicon" src="${esc(t.favicon)}" onerror="this.style.visibility='hidden'" />` : '<span class="favicon"></span>');
    div.innerHTML = `${ico}<span class="label"></span><button class="close" title="关闭标签">✕</button>`;
    div.querySelector('.label').textContent = t.title || '新标签页';
    div.onclick = () => { if (t.id !== activeTabId) window.api.tabActivate(t.id); };
    div.onauxclick = (e) => { if (e.button === 1) window.api.tabClose(t.id); };
    div.querySelector('.close').onclick = (e) => { e.stopPropagation(); window.api.tabClose(t.id); };
    tabsEl.appendChild(div);
  });
  const activeEl = tabsEl.querySelector('.tab-item.active');
  if (activeEl) activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

window.api.onTabsUpdate((payload) => renderTabs(payload));
window.api.tabList().then((payload) => renderTabs(payload));

// 快捷键：⌘T 新建 / ⌘W 关闭 / ⌘D 收藏 / ⌘1~9 切换 / ⌘L 聚焦地址栏
document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (!mod) return;
  const k = e.key.toLowerCase();
  if (k === 't') { e.preventDefault(); window.api.tabNew(); }
  else if (k === 'w') { e.preventDefault(); if (activeTabId != null) window.api.tabClose(activeTabId); }
  else if (k === 'd') { e.preventDefault(); $('star').click(); }
  else if (k === 'l') { e.preventDefault(); $('url').focus(); $('url').select(); }
  else if (/^[1-9]$/.test(e.key)) {
    e.preventDefault();
    window.api.tabList().then(({ tabs }) => {
      const idx = e.key === '9' ? tabs.length - 1 : Number(e.key) - 1;
      if (tabs[idx]) window.api.tabActivate(tabs[idx].id);
    });
  }
});
$('newTab').onclick = () => window.api.tabNew();

// ---------- 右侧抽屉 ----------
let panelOpen = false;
$('panel').onclick = () => {
  panelOpen = !panelOpen;
  $('drawer').classList.toggle('open', panelOpen);
  window.api.setPanel(panelOpen);
  if (panelOpen) { loadSettings(); loadLibrary(); loadHistory(); }
};
document.querySelectorAll('.tab').forEach((t) => {
  t.onclick = () => {
    document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.tabpane').forEach(x => x.classList.remove('active'));
    t.classList.add('active');
    $('tab-' + t.dataset.tab).classList.add('active');
    if (t.dataset.tab === 'library') loadLibrary();
    if (t.dataset.tab === 'history') loadHistory();
    if (t.dataset.tab === 'settings') { loadSettings(); loadUsage(); }
  };
});
// 历史子标签
document.querySelectorAll('.subtab').forEach((s) => {
  s.onclick = () => {
    document.querySelectorAll('.subtab').forEach(x => x.classList.remove('active'));
    s.classList.add('active');
    loadHistory();
  };
});

// ---------- 单页抓取 ----------
async function doScrape() {
  $('scrapeMeta').textContent = '正在抽取…';
  try {
    const r = await window.api.scrape({});
    $('mdResult').value = r.markdown;
    $('scrapeMeta').textContent = `${r.status === 'unchanged' ? '内容未变化' : '已入库'}：${r.file}（${r.mode === 'refined' ? 'AI 精炼' : r.mode === 'source' ? '已清洗' : '原始'} ｜ 库内 ${r.total} 篇）`;
    loadLibrary();
  } catch (e) {
    $('scrapeMeta').textContent = '抽取失败：' + e.message;
  }
}
$('scrape').onclick = doScrape;
$('scrape2').onclick = doScrape;

// 清洗预览
$('cleanPreview').onclick = async () => {
  $('scrapeMeta').textContent = '正在预览清洗效果…';
  try {
    const r = await window.api.cleanPreview($('mdResult').value || '');
    $('mdResult').value = r.markdown;
    $('scrapeMeta').textContent = `清洗：去噪 ${r.stats.removedLines} 行（${r.stats.rawChars} → ${r.stats.cleanChars} 字），互动数据 ${r.interact.length} 条`;
  } catch (e) { $('scrapeMeta').textContent = '预览失败：' + e.message; }
};

// 视频探测 / 转写
$('videoGo').onclick = async () => {
  $('scrapeMeta').textContent = '正在探测页面视频…';
  const d = await window.api.videoDetect();
  if (!d.ok) { $('scrapeMeta').textContent = '视频功能不可用：' + d.error; return; }
  if (!d.videos.length) { $('scrapeMeta').textContent = '当前页没有可转写的视频（blob/小尺寸已过滤）'; return; }
  if (!d.ffmpeg) { $('scrapeMeta').textContent = `检测到 ${d.videos.length} 个视频，但系统未安装 ffmpeg，无法转写（macOS: brew install ffmpeg）`; return; }
  $('scrapeMeta').textContent = `检测到 ${d.videos.length} 个视频，正在转写第 1 个（可能较慢）…`;
  const r = await window.api.videoTranscribe(d.videos[0].src);
  if (!r.ok) { $('scrapeMeta').textContent = '转写失败：' + r.error; return; }
  $('mdResult').value += '\n\n' + r.markdown;
  $('scrapeMeta').textContent = `视频转写完成：时长 ${Math.round(r.durationSec)} 秒，${(r.segments || []).length} 段`;
};

// ---------- 批量抓取 ----------
const blog = (cls, text) => {
  const div = document.createElement('div');
  div.className = 'log-' + cls;
  div.textContent = text;
  $('batchLog').appendChild(div);
  $('batchLog').scrollTop = $('batchLog').scrollHeight;
};
$('batchGo').onclick = async () => {
  const mode = $('batchMode').value;
  const urls = $('batchUrls').value.split('\n').map(s => s.trim()).filter(Boolean);
  if (mode === 'list' && !urls.length) { alert('请先粘贴要抓取的网址（每行一个）'); return; }
  $('batchLog').innerHTML = '';
  const spec = {
    urls, followNext: mode === 'next',
    maxPages: Number($('batchPages').value) || 10,
    clean: $('batchClean').checked, refine: $('batchRefine').checked, vision: $('batchVision').checked,
  };
  blog('action', mode === 'next' ? `开始自动翻页抓取（最多 ${spec.maxPages} 页）` : `开始批量抓取 ${urls.length} 个网址`);
  const s = await window.api.batchStart(spec);
  if (s && s.error) blog('error', '❌ ' + s.error);
};
$('batchStop').onclick = () => window.api.batchStop();
window.api.onBatchEvent((ev) => {
  if (ev.type === 'progress') blog('step', `[${ev.index}/${ev.total}] ${ev.url}`);
  else if (ev.type === 'page') blog('final', `✅ ${ev.label || ''} ${ev.title} → ${ev.status}（${ev.file}）`);
  else if (ev.type === 'error') blog('error', '❌ ' + ev.message);
  else if (ev.type === 'no-more-pages') blog('obs', `已到最后一页（共 ${ev.page} 页）`);
  else if (ev.type === 'stopped') blog('obs', `已停止，已完成 ${ev.done} 页`);
  else if (ev.type === 'done') {
    const s = ev.summary;
    blog('final', `批量完成：共 ${s.total} ｜ 新增 ${s.added} ｜ 更新 ${s.updated} ｜ 未变 ${s.unchanged} ｜ 失败 ${s.failed}`);
    loadLibrary();
  }
});

// ---------- 抓取库 ----------
let libData = { pages: [], stats: {} };
async function loadLibrary() {
  try {
    libData = await window.api.libraryList();
    const s = libData.stats;
    $('libStats').textContent = `共 ${s.pages} 篇 ｜ ${s.hosts} 个站点 ｜ 正文 ${s.chars} 字 ｜ 已精炼 ${s.refined} ｜ 图片转写 ${s.images}`;
    renderLibrary($('libSearch').value.trim());
  } catch (e) { $('libStats').textContent = '读取失败：' + e.message; }
}
function renderLibrary(kw) {
  const box = $('libList');
  box.innerHTML = '';
  const list = (libData.pages || []).filter((p) => !kw ||
    (p.title || '').toLowerCase().includes(kw.toLowerCase()) ||
    (p.url || '').toLowerCase().includes(kw.toLowerCase()) ||
    (p.host || '').toLowerCase().includes(kw.toLowerCase()));
  if (!list.length) { box.innerHTML = '<div class="meta" style="padding:10px">暂无记录</div>'; return; }
  list.forEach((p) => {
    const div = document.createElement('div');
    div.className = 'item';
    div.innerHTML =
      `<div class="item-main"><div class="item-title"></div><div class="item-sub"></div></div>` +
      `<div class="item-actions"><button class="mini open">打开</button><button class="mini reindex" title="重新精炼该页">精炼</button><button class="mini del">删除</button></div>`;
    div.querySelector('.item-title').textContent = p.title || p.file;
    div.querySelector('.item-sub').textContent =
      `${p.host} ｜ ${p.chars} 字 ｜ ${p.mode === 'refined' ? 'AI 精炼' : p.mode === 'source' ? '已清洗' : '原始'}` +
      `${p.removedLines ? ' ｜ 去噪 ' + p.removedLines + ' 行' : ''}${p.interactCount ? ' ｜ 互动 ' + p.interactCount : ''} ｜ ${fmtTime(p.time)}`;
    div.querySelector('.open').onclick = () => window.api.libraryOpen(p.file);
    div.querySelector('.del').onclick = async () => {
      if (!confirm(`删除《${p.title}》？文件也会一并删除。`)) return;
      await window.api.libraryRemove(p.id);
      loadLibrary();
    };
    div.querySelector('.reindex').onclick = () => {
      window.api.navGo(p.url);
      $('batchRefine').checked = true;
    };
    box.appendChild(div);
  });
}
$('libSearch').oninput = () => renderLibrary($('libSearch').value.trim());
$('libRefresh').onclick = loadLibrary;
$('libOpenDir').onclick = () => window.api.libraryOpenDir();
$('libIndex').onclick = async () => {
  const r = await window.api.libraryIndex();
  $('libStats').textContent = '已生成 index.md：' + r.path;
};

// ---------- 历史 / 书签 / 下载 ----------
async function loadHistory() {
  const sub = document.querySelector('.subtab.active')?.dataset.sub || 'hist';
  const kw = $('histSearch').value.trim();
  const box = $('histList');
  box.innerHTML = '';
  let list = [];
  if (sub === 'hist') list = await window.api.historyList(kw);
  else if (sub === 'bookmarks') list = (await window.api.bookmarkList()).filter(b => !kw || (b.title + b.url).toLowerCase().includes(kw.toLowerCase()));
  else list = (await window.api.downloadList()).filter(d => !kw || (d.file + d.url).toLowerCase().includes(kw.toLowerCase()));

  if (!list.length) { box.innerHTML = '<div class="meta" style="padding:10px">暂无记录</div>'; return; }
  list.forEach((it) => {
    const div = document.createElement('div');
    div.className = 'item';
    if (sub === 'downloads') {
      div.innerHTML = `<div class="item-main"><div class="item-title"></div><div class="item-sub"></div></div><div class="item-actions"><button class="mini show">定位</button></div>`;
      div.querySelector('.item-title').textContent = it.file;
      div.querySelector('.item-sub').textContent = `${it.state} ｜ ${(it.received / 1024).toFixed(0)}KB${it.total ? ' / ' + (it.total / 1024).toFixed(0) + 'KB' : ''} ｜ ${fmtTime(it.ts)}`;
      div.querySelector('.show').onclick = () => it.path && window.api.downloadShow(it.path);
    } else {
      div.innerHTML = `<div class="item-main"><div class="item-title"></div><div class="item-sub"></div></div><div class="item-actions"><button class="mini open">打开</button><button class="mini del">移除</button></div>`;
      div.querySelector('.item-title').textContent = it.title || it.url;
      div.querySelector('.item-sub').textContent = `${it.url} ｜ ${fmtTime(it.ts)}`;
      div.querySelector('.open').onclick = () => window.api.navGo(it.url);
      div.querySelector('.del').onclick = async () => {
        if (sub === 'hist') await window.api.historyRemove(it.ts);
        else await window.api.bookmarkRemove(it.url);
        loadHistory();
      };
    }
    box.appendChild(div);
  });
}
$('histSearch').oninput = loadHistory;
$('histRefresh').onclick = loadHistory;
$('histClear').onclick = async () => {
  const sub = document.querySelector('.subtab.active')?.dataset.sub || 'hist';
  if (!confirm('确认清空当前列表？')) return;
  if (sub === 'hist') await window.api.historyClear();
  else if (sub === 'bookmarks') await window.api.bookmarkClear();
  else await window.api.downloadClear();
  loadHistory();
};
window.api.onDownloadUpdate(() => { if ($('tab-history').classList.contains('active')) loadHistory(); });

// ---------- AI Agent ----------
const log = (cls, text) => {
  const div = document.createElement('div');
  div.className = 'log-' + cls;
  div.textContent = text;
  $('agentLog').appendChild(div);
  $('agentLog').scrollTop = $('agentLog').scrollHeight;
};
$('agentGo').onclick = async () => {
  const goal = $('goal').value.trim();
  if (!goal) return;
  $('agentLog').innerHTML = '';
  log('action', '任务：' + goal + ($('agentVision').checked ? '（视觉模式）' : ''));
  await window.api.agentStart(goal, { vision: $('agentVision').checked });
};
$('agentStop').onclick = () => window.api.agentStop();
window.api.onAgentEvent((ev) => {
  if (ev.type === 'step') {
    log('step', `—— 第 ${ev.step} 步 ——`);
    if (ev.thought) log('thought', '思考：' + ev.thought);
    log('action', '动作：' + JSON.stringify(ev.raw));
  } else if (ev.type === 'obs') log('obs', '观察：' + ev.text);
  else if (ev.type === 'screenshot') log('step', `📷 已附带页面截图 ${ev.w}x${ev.h}`);
  else if (ev.type === 'final') log('final', '✅ ' + ev.answer);
  else if (ev.type === 'error') log('error', '❌ ' + ev.text);
  else if (ev.type === 'stop') log('obs', '已停止');
});

// ---------- 设置 ----------
async function loadSettings() {
  const [cfg, info] = await Promise.all([window.api.getConfig(), window.api.getInfo()]);
  $('baseURL').value = cfg.baseURL;
  $('model').value = cfg.model;
  $('apiKey').value = cfg.apiKey;
  $('maxSteps').value = cfg.maxSteps;
  $('cleanOnScrape').checked = cfg.cleanOnScrape !== false;
  $('allowEval').checked = !!cfg.allowEval;
  $('refineOnScrape').checked = !!cfg.refineOnScrape;
  $('visionEnabled').checked = !!cfg.visionEnabled;
  $('vlModel').value = cfg.vlModel || '';
  $('vlBaseURL').value = cfg.vlBaseURL || '';
  $('vlApiKey').value = cfg.vlApiKey || '';
  $('vlMaxImages').value = cfg.vlMaxImages || 5;
  $('videoEnabled').checked = !!cfg.videoEnabled;
  $('asrModel').value = cfg.asrModel || '';
  $('asrBaseURL').value = cfg.asrBaseURL || '';
  $('asrApiKey').value = cfg.asrApiKey || '';
  document.querySelectorAll('.port').forEach(e => { e.textContent = info.httpPort; });
  document.querySelectorAll('.cdp').forEach(e => { e.textContent = info.cdpPort; });
  $('appInfo').innerHTML =
    `HTTP 接口令牌（外部调用用）：<br><b>${esc(info.token)}</b><br><br>` +
    `抓取目录：${esc(info.scrapedDir)}<br>` +
    `Electron ${esc(info.electron)} / Node ${esc(info.node)}`;
}
async function loadUsage() {
  const u = await window.api.usageGet();
  const pct = (b) => (b || 0) > 0 ? b : 0;
  $('usageInfo').innerHTML =
    `<hr>用量统计（自 ${fmtTime(u.startedAt)}）：<br>` +
    `对话模型：${u.llm.calls} 次 ｜ 输入 ${pct(u.llm.promptTokens)} tokens ｜ 输出 ${pct(u.llm.completionTokens)} tokens<br>` +
    `视觉模型：${(u.vision || {}).calls || 0} 次<br>` +
    `语音转写：${(u.asr || {}).calls || 0} 次 ｜ ${(u.asr || {}).seconds || 0} 秒`;
}
$('saveCfg').onclick = async () => {
  await window.api.setConfig({
    baseURL: $('baseURL').value.trim(),
    model: $('model').value.trim(),
    apiKey: $('apiKey').value.trim(),
    maxSteps: Number($('maxSteps').value) || 12,
    cleanOnScrape: $('cleanOnScrape').checked,
    allowEval: $('allowEval').checked,
    refineOnScrape: $('refineOnScrape').checked,
    visionEnabled: $('visionEnabled').checked,
    vlModel: $('vlModel').value.trim(),
    vlBaseURL: $('vlBaseURL').value.trim(),
    vlApiKey: $('vlApiKey').value.trim(),
    vlMaxImages: Number($('vlMaxImages').value) || 5,
    videoEnabled: $('videoEnabled').checked,
    asrModel: $('asrModel').value.trim(),
    asrBaseURL: $('asrBaseURL').value.trim(),
    asrApiKey: $('asrApiKey').value.trim()
  });
  $('saveCfg').textContent = '已保存 ✓';
  setTimeout(() => { $('saveCfg').textContent = '保存配置'; }, 1500);
};
$('statsReset').onclick = async () => {
  if (!confirm('重置用量统计？')) return;
  await window.api.usageReset();
  loadUsage();
};
