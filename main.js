// main.js —— AI 友好浏览器主进程
// 能力：真实浏览器渲染 / 网页抽取为 Markdown / AI 自动化原语 / 本地 HTTP 工具接口 / 内置 Agent 循环
const { app, BrowserWindow, ipcMain, shell, WebContentsView, BrowserView, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');

const { JSDOM } = require('jsdom');
const { Readability } = require('@mozilla/readability');
const TurndownService = require('turndown');

const { cleanMarkdown, toSourcePage, refineSource } = require('./src/main/clean');
const L = require('./src/main/library');
const { runBatch } = require('./src/main/batch');
const robots = require('./src/main/robots');
const { createStore } = require('./src/main/store');
// 视频转写模块可能尚未就绪/依赖缺失，缺失时降级为「不支持视频转写」而不是启动崩溃
let video = null;
try { video = require('./src/main/video'); } catch (e) { console.warn('[视频转写] 模块加载失败，已禁用：', e.message); }

const TABBAR_H = 36;           // 顶部标签栏高度（px）
const TOOLBAR_H = 54;          // 工具栏高度（px）
const TOP_OFFSET = TABBAR_H + TOOLBAR_H; // 浏览器视图距窗口顶部偏移
const PANEL_W = 420;          // 右侧 AI 面板宽度（px）
const HTTP_PORT = 18765;      // 本地 AI 工具接口端口
const CDP_PORT = 9222;        // Chrome DevTools Protocol 端口（Playwright 可接管）
const HOME_PAGE = 'https://www.baidu.com';

// 允许外部 Playwright / Puppeteer 通过 CDP 接管本浏览器（视频同款"可被自动化"能力）
app.commandLine.appendSwitch('remote-debugging-port', String(CDP_PORT));
// 反爬增强：隐藏 Chromium 自动化特征（navigator.webdriver 等），降低被识别为机器人的概率
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('excludeSwitches', 'enable-automation');
// 禁用预渲染：部分网站（如百度）会触发大量 Prerender，每个预渲染页都是独立渲染进程，
// 曾实测同一页面瞬间创建 70+ 个进程、吃掉数 GB 内存并导致界面卡死闪烁
app.commandLine.appendSwitch('disable-features', 'Prerender2');
// 监控 webContents 创建：数量异常增长时能从日志立即定位
app.on('web-contents-created', (_e, wc) => {
  console.log('[webContents创建]', wc.getType());
});

// 窗口安全网：本应用只允许存在一个主窗口。
// 任何页面弹窗/意外创建的额外窗口一律立即关闭，避免出现「无限开窗」把内存吃爆。
app.on('browser-window-created', (_e, w) => {
  if (mainWin && w !== mainWin) {
    console.warn('[安全网] 检测到意外窗口，正在关闭：', (() => { try { return w.webContents.getURL().slice(0, 100); } catch { return '(未知)'; } })());
    try { w.close(); } catch {}
  }
});

// ---------- 配置与访问令牌 ----------
// 环境变量 AI_BROWSER_USER_DATA 可覆盖配置目录（测试/多实例隔离用）
if (process.env.AI_BROWSER_USER_DATA) app.setPath('userData', process.env.AI_BROWSER_USER_DATA);
const userDataDir = () => app.getPath('userData');
const configPath = () => path.join(userDataDir(), 'config.json');
const defaultConfig = {
  baseURL: 'https://api.deepseek.com/v1', // OpenAI 兼容地址，可改智谱/OpenAI 等
  apiKey: '',
  model: 'deepseek-chat',
  maxSteps: 12,
  // 图片多模态转写（抓取的图片/视频调多模态模型转成文字）
  visionEnabled: false,
  vlModel: 'qwen-vl-plus', // 视觉模型名（智谱 glm-4v-flash 免费 / OpenAI gpt-4o-mini 等）
  vlBaseURL: '',            // 视觉模型接口地址，留空则复用 baseURL
  vlApiKey: '',             // 视觉模型 Key，留空则复用 apiKey
  vlMaxImages: 5,           // 每页最多转写图片数（控制成本）
  // Raw → Source 清洗
  cleanOnScrape: true,      // 抓取时自动跑纯代码清洗（去页脚/备案/导航噪声）
  refineOnScrape: false,    // 抓取时额外调模型精炼成 source 页（Lab1 模板，消耗 token）
  // 视频转写（视频内容转成带时间戳文字）
  respectRobots: true,      // 批量抓取前检查目标站 robots.txt（合规）
  humanize: true,           // 拟人化交互：贝塞尔鼠标轨迹 + 可信点击 + 随机停顿
  allowEval: false,         // 是否允许 HTTP eval 动作（在页面执行任意 JS，高风险，默认关闭）
  videoEnabled: false,      // 抓到视频时做转写（需 ffmpeg + ASR 接口）
  asrModel: 'whisper-1',    // ASR 模型名
  asrBaseURL: '',           // ASR 接口地址，留空复用 baseURL
  asrApiKey: '',            // ASR Key，留空复用 apiKey
  asrLanguage: 'zh'
};
function loadConfig() {
  try { return { ...defaultConfig, ...JSON.parse(fs.readFileSync(configPath(), 'utf8')) }; }
  catch { return { ...defaultConfig }; }
}
function saveConfig(cfg) {
  fs.mkdirSync(userDataDir(), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2), 'utf8');
}
// 本地 HTTP 接口令牌（首次启动自动生成，仅本机访问也强制校验）
function getToken() {
  const f = path.join(userDataDir(), 'token.txt');
  let token = '';
  if (fs.existsSync(f)) {
    // 确保令牌文件仅当前用户可读写（0600），避免同机其他用户读取
    try { if ((fs.statSync(f).mode & 0o077) !== 0) fs.chmodSync(f, 0o600); } catch {}
    try { token = String(fs.readFileSync(f, 'utf8')).trim(); } catch { token = ''; }
  }
  // 文件损坏或被清空时重新生成，绝不能返回空令牌（否则空 header 会绕过校验）
  if (token.length < 16) {
    token = crypto.randomBytes(16).toString('hex');
    fs.mkdirSync(userDataDir(), { recursive: true });
    fs.writeFileSync(f, token, { encoding: 'utf8', mode: 0o600 });
  }
  return token;
}

// 回给 HTTP 调用方的错误消息：只取首行、去路径/行号样式、限长
function sanitizeErrorForClient(e) {
  const raw = e && e.message ? String(e.message) : String(e);
  const line = raw.split('\n').find((l) => l.trim()) || '动作执行失败';
  return line
    .replace(/\s+at\s+.*$/, '')                       // "at ..." 堆栈行
    .replace(/\(?[^()\s]*:\d+(?::\d+)?\)?/g, '')    // 文件:行:列
    .slice(0, 300)
    .trim() || '动作执行失败';
}

// 常量时间比较，避免通过响应时间侧信道猜测令牌
function safeEqual(a, b) {
  // 只接受非空字符串；数组（重复 header）或 undefined 一律判否
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || b.length === 0) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch { return false; }
}

// 抓取结果目录（Raw 层）
// 打包成 .app 后 getAppPath() 指向应用包内部（可能只读、且不应写入），
// 打包版把抓取结果放到「文稿/AI友好浏览器/抓取结果」；开发版仍用项目内 scraped/
const APP_PATH = app.getAppPath();
const IS_BUNDLED = app.isPackaged || /\.app[\\/]Contents[\\/]Resources[\\/]app$/i.test(APP_PATH);
// 打包版优先写「文稿」，不可写时依次降级到 userData / 临时目录，避免启动即崩
const scrapedDir = (() => {
  const candidates = IS_BUNDLED
    ? [
        path.join(app.getPath('documents'), 'AI友好浏览器', '抓取结果'),
        path.join(app.getPath('userData'), '抓取结果'),
        path.join(require('os').tmpdir(), 'AI友好浏览器-抓取结果'),
      ]
    : [path.join(APP_PATH, 'scraped')];
  for (const dir of candidates) {
    try { fs.mkdirSync(dir, { recursive: true }); return dir; }
    catch (e) { console.warn('[抓取目录] 不可写，尝试下一个:', dir, e.message); }
  }
  return candidates[candidates.length - 1];
})();

// ---------- 本地数据存储（历史 / 书签 / 下载 / 用量） ----------
const storeFile = (name) => path.join(userDataDir(), name);
const historyStore = createStore(storeFile('history.json'), { items: [] });
const bookmarkStore = createStore(storeFile('bookmarks.json'), { items: [] });
const downloadStore = createStore(storeFile('downloads.json'), { items: [] });
const usageStore = createStore(storeFile('usage.json'), {
  llm: { calls: 0, promptTokens: 0, completionTokens: 0 },
  vision: { calls: 0, images: 0 },
  asr: { calls: 0, seconds: 0 },
  byModel: {},
  startedAt: new Date().toISOString(),
});
historyStore.load(); bookmarkStore.load(); downloadStore.load(); usageStore.load();

// 记录用量：模型返回 usage 时累加（无 usage 就只计次数）
function recordUsage(kind, model, usage) {
  const u = usageStore.data;
  if (!u[kind]) u[kind] = { calls: 0 };
  u[kind].calls = (u[kind].calls || 0) + 1;
  const p = usage?.prompt_tokens || usage?.input_tokens || 0;
  const c = usage?.completion_tokens || usage?.output_tokens || 0;
  if (kind === 'llm') {
    u.llm.promptTokens += p; u.llm.completionTokens += c;
  }
  if (model) {
    u.byModel[model] = u.byModel[model] || { calls: 0, promptTokens: 0, completionTokens: 0 };
    u.byModel[model].calls++;
    u.byModel[model].promptTokens += p;
    u.byModel[model].completionTokens += c;
  }
  usageStore.save();
}
function recordHistory(url, title) {
  if (!url || !/^https?:/i.test(url)) return;
  const items = historyStore.data.items;
  const last = items[0];
  if (last && last.url === url && Date.now() - last.ts < 3000) return; // 短时间重复导航不重复记
  historyStore.push('items', { url, title: title || url, ts: Date.now() }, 2000);
}
const isBookmarked = (url) => bookmarkStore.data.items.some((b) => b.url === url);
function toggleBookmark(url, title) {
  if (isBookmarked(url)) {
    bookmarkStore.remove('items', (b) => b.url === url);
    bookmarkStore.save();
    return false;
  }
  bookmarkStore.push('items', { url, title: title || url, ts: Date.now() });
  return true;
}

// ---------- 窗口与多标签浏览器视图 ----------
let win, panelOpen = false;
const useNewAPI = typeof WebContentsView !== 'undefined'; // Electron >= 30
let tabSeq = 0;               // 标签自增 id
let tabs = [];                // [{ id, view, title, url, loading, favicon }]
let activeTabId = null;       // 当前激活标签 id
let mainWin = null;           // 唯一主窗口（用于关闭意外弹出的窗口）

const MAX_TABS = 20;          // 标签数硬上限，防止页面弹窗把进程开爆
const POPUP_WINDOW_MS = 5000; // 弹窗风暴检测窗口（毫秒）
const POPUP_MAX_IN_WINDOW = 3;// 该时间窗口内最多允许几个页面自发弹窗
let popupTimes = [];          // 最近的弹窗时间戳
let createTabCalls = 0;       // createTab 调用计数（诊断无限开窗用）

function activeTab() { return tabs.find(t => t.id === activeTabId) || null; }

/**
 * 页面弹窗处理（window.open / target=_blank）
 * 背景：Electron 默认会把页面弹窗变成真实新窗口，遇到带弹窗脚本的站点（如百度首页）
 * 会无限开窗吃满内存。这里统一改成「有上限地转成标签页」，并拒绝弹窗风暴。
 */
function handlePagePopup(details) {
  const url = details && details.url ? details.url : String(details || '');
  const disposition = (details && details.disposition) || 'new-window';
  if (!/^https?:\/\//i.test(url)) return { action: 'deny' };
  // 脚本发起的 window.open（多用于广告/弹窗）一律拒绝；只有用户点链接的新标签请求才转标签页
  if (disposition === 'new-window') {
    console.log('[弹窗拦截] 拒绝脚本弹窗：', url.slice(0, 100));
    return { action: 'deny' };
  }
  const now = Date.now();
  popupTimes = popupTimes.filter((t) => now - t < POPUP_WINDOW_MS);
  if (popupTimes.length >= POPUP_MAX_IN_WINDOW) {
    console.warn(`[弹窗拦截] ${POPUP_WINDOW_MS}ms 内弹窗过多，已拒绝：${url.slice(0, 100)}`);
    return { action: 'deny' };
  }
  if (tabs.length >= MAX_TABS) {
    console.warn(`[弹窗拦截] 标签数已达上限 ${MAX_TABS}，已拒绝：${url.slice(0, 100)}`);
    return { action: 'deny' };
  }
  popupTimes.push(now);
  console.log('[弹窗] 转为新标签：', url.slice(0, 100));
  createTab(url);
  return { action: 'deny' };  // 不让 Electron 自己建窗口，改由我们建标签
}

function createTab(url = HOME_PAGE) {
  // 调试：定位谁在反复调用（设 AB_DEBUG_TAB=1 时输出调用栈）
  if (process.env.AB_DEBUG_TAB) {
    const st = new Error().stack.split('\n').slice(2, 5).map((l) => l.trim()).join(' <- ');
    console.log(`[createTab调试] 调用次数=${createTabCalls} url=${String(url).slice(0, 60)} 栈=${st}`);
  }
  createTabCalls++;
  if (tabs.length >= MAX_TABS) {
    console.warn(`[标签] 已达上限 ${MAX_TABS}，拒绝新建：${String(url).slice(0, 100)}`);
    const cur = activeTab();
    return cur || { id: activeTabId, view: null, title: '', url: '' };
  }
  const prefs = { contextIsolation: true, nodeIntegration: false, sandbox: false };
  let v;
  if (useNewAPI) {
    v = new WebContentsView({ webPreferences: prefs });
    win.contentView.addChildView(v);
  } else {
    v = new BrowserView({ webPreferences: prefs });
    win.setBrowserView(v);
  }
  v.setBackgroundColor('#ffffff'); // 消除重绘时的白闪
  // 拦截页面弹窗：转成受控标签页，避免无限开窗（曾实测百度首页把窗口开爆）
  try { v.webContents.setWindowOpenHandler((details) => handlePagePopup(details)); } catch (e) { console.warn('[弹窗] 挂载失败', e.message); }
  // 反爬增强：去掉 UA 里的 Electron 标识（默认 UA 会让部分站点直接判定为自动化工具）
  try {
    const chromeVer = process.versions.chrome || '120.0.0.0';
    const ua = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
    v.webContents.setUserAgent(ua);
    try { v.webContents.session.setUserAgent(ua, 'zh-CN,zh;q=0.9,en;q=0.8'); } catch { /* ignore */ }
  } catch {}

  const tab = { id: ++tabSeq, view: v, title: '新标签页', url, loading: false };
  tabs.push(tab);

  // 只有激活标签的事件才发给 UI，避免后台标签导航刷掉地址栏
  const sendIfActive = (info) => { if (tab.id === activeTabId) win && win.webContents.send('nav:update', info); };
  const syncTabList = () => win && win.webContents.send('tabs:update', { activeTabId, tabs: tabs.map(tabSummary) });

  v.webContents.on('page-title-updated', (e, title) => { e.preventDefault(); tab.title = title; sendIfActive({ title }); syncTabList(); });
  v.webContents.on('page-favicon-updated', (_e, icons) => { if (icons && icons.length) { tab.favicon = icons[icons.length - 1]; syncTabList(); } });
  v.webContents.on('did-navigate', (_e, url) => {
    tab.url = url;
    try { recordHistory(url, v.webContents.getTitle()); } catch {}
    sendIfActive({ url, canBack: v.webContents.navigationHistory.canGoBack(), canForward: v.webContents.navigationHistory.canGoForward() });
    syncTabList();
  });
  v.webContents.on('did-navigate-in-page', (_e, url) => { tab.url = url; sendIfActive({ url }); syncTabList(); });
  v.webContents.on('did-start-loading', () => { tab.loading = true; sendIfActive({ loading: true }); syncTabList(); });
  v.webContents.on('did-stop-loading', () => { tab.loading = false; sendIfActive({ loading: false }); syncTabList(); });
  v.webContents.on('render-process-gone', (_e, details) => { console.error(`[标签${tab.id}渲染进程崩溃]`, details.reason); });

  activateTab(tab.id, { skipLoad: true });
  v.webContents.loadURL(url);
  syncTabList();
  return tab;
}

function tabSummary(t) {
  return { id: t.id, title: t.title || t.url || '新标签页', url: t.url, loading: t.loading, favicon: t.favicon || '' };
}

function activateTab(id, { skipLoad = false } = {}) {
  const tab = tabs.find(t => t.id === id);
  if (!tab || !win) return;
  activeTabId = id;
  // 只显示激活标签，其余隐藏（隐藏后不重排、不销毁，后台可继续加载）
  tabs.forEach(t => setVisible(t, t.id === id));
  layoutView();
  win.webContents.send('tabs:update', { activeTabId, tabs: tabs.map(tabSummary) });
  if (!skipLoad) {
    // 界面同步当前标签状态
    win.webContents.send('nav:update', {
      url: tab.view.webContents.getURL(),
      title: tab.view.webContents.getTitle(),
      loading: tab.loading,
      canBack: tab.view.webContents.navigationHistory.canGoBack(),
      canForward: tab.view.webContents.navigationHistory.canGoForward()
    });
  }
}

function setVisible(tab, visible) {
  if (useNewAPI) {
    if (visible) {
      if (!win.contentView.children.includes(tab.view)) win.contentView.addChildView(tab.view);
    } else {
      if (win.contentView.children.includes(tab.view)) win.contentView.removeChildView(tab.view);
    }
  } else {
    // 老 API 只支持单个 BrowserView：非激活标签从窗口摘下
    if (visible) win.setBrowserView(tab.view);
    else if (win.getBrowserView() === tab.view) win.setBrowserView(null);
  }
}

function closeTab(id) {
  const idx = tabs.findIndex(t => t.id === id);
  if (idx === -1) return;
  const [tab] = tabs.splice(idx, 1);
  const wasActive = tab.id === activeTabId;
  if (useNewAPI) win.contentView.removeChildView(tab.view);
  else if (win.getBrowserView() === tab.view) win.setBrowserView(null);
  tab.view.webContents.close(); // 释放渲染进程
  // 全部关完再开一个新空白标签，保持浏览器可用
  if (tabs.length === 0) { createTab(); return; }
  if (wasActive) activateTab(tabs[Math.min(idx, tabs.length - 1)].id);
  else win.webContents.send('tabs:update', { activeTabId, tabs: tabs.map(tabSummary) });
}

let lastBounds = null;
let lastBoundsView = null;   // 上一次设过边界的视图
function layoutView() {
  const tab = activeTab();
  if (!tab || !win) return;
  const [w, h] = win.getContentSize();
  const right = panelOpen ? PANEL_W : 0;
  const bounds = { x: 0, y: TOP_OFFSET, width: Math.round(Math.max(0, w - right)), height: Math.round(Math.max(0, h - TOP_OFFSET)) };
  // 去重：窗口缩放时 macOS 会高频触发 resize，尺寸没变就不重设，避免抖动。
  // 注意必须带上「哪个视图」一起判断：新标签/切换标签时尺寸没变，但新视图从未设过边界，
  // 只按尺寸去重会跳过它，导致该标签视图尺寸为 0x0（页面不可见、截图 0x0）。
  const sameSize = lastBounds && lastBounds.x === bounds.x && lastBounds.y === bounds.y &&
    lastBounds.width === bounds.width && lastBounds.height === bounds.height;
  if (sameSize && lastBoundsView === tab.view) return;
  lastBounds = bounds;
  lastBoundsView = tab.view;
  tab.view.setBounds(bounds);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    title: 'AI 友好浏览器 · LLM Wiki 实操',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  win.setMenuBarVisibility(false);
  mainWin = win;
  // 界面窗口本身不允许打开任何弹窗（界面里没有需要新窗口的链接）
  try { win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); } catch {}

  // 下载监听：记录到下载库并推送到界面
  win.webContents.session.on('will-download', (_e, item) => {
    const rec = { id: crypto.randomBytes(6).toString('hex'), file: item.getFilename(), url: item.getURL(), total: item.getTotalBytes(), received: 0, state: 'started', ts: Date.now() };
    downloadStore.push('items', rec, 500);
    const send = () => win && win.webContents.send('download:update', { ...rec, received: item.getReceivedBytes(), state: item.getState() });
    item.on('updated', (_ev, st) => { rec.received = item.getReceivedBytes(); rec.state = st; send(); });
    item.once('done', (_ev, st) => {
      rec.state = st; rec.received = item.getReceivedBytes(); rec.path = item.getSavePath();
      downloadStore.save();
      if (win && !win.isDestroyed()) win.webContents.send('download:update', rec);
    });
    send();
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  // 只能执行一次：ready-to-show 在窗口内容变化（如 addChildView）后会再次触发，
  // 若用 on + createTab，会形成「建标签→窗口重绘→再建标签」的无限循环（曾把窗口开爆）
  win.once('ready-to-show', () => createTab());
  win.on('resize', layoutView);
}

// ---------- 导航与标签 IPC ----------
function requireView() {
  const t = activeTab();
  if (!t) throw new Error('没有可用的标签页');
  return t.view.webContents;
}
ipcMain.handle('nav:go', (_e, url) => {
  if (!url) return;
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  requireView().loadURL(url);
});
ipcMain.handle('nav:back', () => { const wc = requireView(); wc.navigationHistory.canGoBack() && wc.navigationHistory.goBack(); });
ipcMain.handle('nav:forward', () => { const wc = requireView(); wc.navigationHistory.canGoForward() && wc.navigationHistory.goForward(); });
ipcMain.handle('nav:reload', () => requireView().reload());

ipcMain.handle('tab:new', (_e, url) => createTab(url).id);
ipcMain.handle('tab:activate', (_e, id) => activateTab(id));
ipcMain.handle('tab:close', (_e, id) => closeTab(id));
ipcMain.handle('tab:list', () => ({ activeTabId, tabs: tabs.map(tabSummary) }));
ipcMain.handle('tab:active', () => activeTabId);
ipcMain.handle('panel:set', (_e, open) => { panelOpen = open; layoutView(); });
ipcMain.handle('scraped:open', () => shell.openPath(scrapedDir));
ipcMain.handle('config:get', () => loadConfig());
ipcMain.handle('config:set', (_e, cfg) => { saveConfig({ ...loadConfig(), ...cfg }); return true; });
ipcMain.handle('app:info', () => ({
  httpPort: HTTP_PORT, cdpPort: CDP_PORT, token: getToken(), scrapedDir,
  electron: process.versions.electron, node: process.versions.node
}));

// ---------- 网页 → Markdown 抽取 ----------
async function extractMarkdown({ vision = true } = {}) {
  const wc = requireView(); // 始终抽取当前激活标签
  const url = wc.getURL();
  const title = wc.getTitle();
  const html = await wc.executeJavaScript('document.documentElement.outerHTML');
  const dom = new JSDOM(html, { url });
  const doc = dom.window.document;
  doc.querySelectorAll('script,style,noscript,iframe,svg').forEach(n => n.remove());

  // Readability 解析时会修改 DOM，所以用独立副本；失败则回退为整页转 Markdown
  let article = null;
  try {
    const readerDom = new JSDOM(html, { url });
    readerDom.window.document.querySelectorAll('script,style,noscript,iframe,svg').forEach(n => n.remove());
    article = new Readability(readerDom.window.document).parse();
  } catch { article = null; }

  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  // 图片转写：可见图先占位，稍后调多模态模型把占位符换成文字描述
  // 注意：不看 lazyload 的 data-src（常是无效占位图），srcset 在 JSDOM 里不解析也忽略
  td.addRule('imageTranscribe', { filter: 'img', replacement: (_c, node) => {
    const src = node.getAttribute('src') || '';
    const alt = (node.getAttribute('alt') || '').trim();
    if (!/^https?:\/\//i.test(src)) return alt ? `（图：${alt}）` : '';
    return `<!--IMG ${src}-->${alt ? `（图：${alt}）` : ''}`;
  }});
  // 正文优先用 Readability 结果；失败时退整页 body
  let body = article ? td.turndown(article.content) : td.turndown(doc.body || '');

  // ---- 图片多模态转写（Raw 层增强：图片内容 → 文字）----
  let visionNote = '';
  const cfg = loadConfig();
  const hasPlaceholder = /<!--IMG /.test(body);
  if (vision && cfg.visionEnabled && cfg.apiKey && hasPlaceholder) {
    try {
      const imgs = await collectVisibleImages(wc, cfg.vlMaxImages || 5);
      console.log(`[图片转写] 页面可见图片 ${imgs.length} 张，开始转写`);
      if (imgs.length) {
        let done = 0;
        for (const im of imgs) {
          try {
            const desc = await transcribeImage(wc, im.src, cfg);
            if (desc) {
              done++;
              // 替换该图占位符（按 src 匹配；同一个 src 多处占位也一并替换）
              body = body.replace(new RegExp(`<!--IMG ${escapeReg(im.src)}-->(（图：[^）]*）)?`, 'g'),
                `\n> 🖼️ [图片转写] ${desc}\n`);
            }
          } catch (e) { console.error('[图片转写失败]', im.src.slice(0, 80), e.message); }
        }
        // 未转写的占位符清理掉，只保留 alt 文本
        body = body.replace(/<!--IMG [^>]*-->/g, '');
        visionNote = `（已转写图片 ${done}/${imgs.length} 张）`;
      } else {
        body = body.replace(/<!--IMG [^>]*-->/g, '');
        visionNote = '（页面无可见图片）';
      }
    } catch (e) {
      body = body.replace(/<!--IMG [^>]*-->/g, ''); // 失败降级：丢占位符保 alt
      visionNote = `（图片转写失败已跳过：${e.message}）`;
    }
  } else {
    body = body.replace(/<!--IMG [^>]*-->/g, ''); // 未启用转写：丢占位符
  }

  // ---- 视频转写（视频内容转成带时间戳文字）----
  if (vision && cfg.videoEnabled && video) {
    try {
      const vids = await video.detectVideos(wc);
      if (vids.length) {
        const ok = await video.ffmpegAvailable();
        if (!ok) {
          visionNote += `${visionNote ? ' ｜ ' : ''}视频转写跳过：未检测到 ffmpeg（macOS 可用 brew install ffmpeg 安装）`;
        } else {
          let vDone = 0;
          for (const v of vids.slice(0, 2)) {   // 每页最多转 2 个视频，控制耗时与费用
            try {
              const r = await video.transcribeVideo(wc, v.src, cfg);
              vDone++;
              recordUsage('asr', cfg.asrModel, null);
              body += `\n\n${r.markdown}`;
            } catch (e) { console.error('[视频转写失败]', v.src.slice(0, 80), e.message); }
          }
          visionNote += `${visionNote ? ' ｜ ' : ''}已转写视频 ${vDone}/${Math.min(vids.length, 2)} 个`;
        }
      }
    } catch (e) {
      console.error('[视频探测失败]', e.message);
    }
  }

  body = body.replace(/\n{3,}/g, '\n\n').trim();

  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const md = `# ${article?.title || title}\n\n> 来源：${url}\n> 抓取时间：${stamp}${visionNote ? '\n> ' + visionNote : ''}\n\n---\n\n${body}\n`;
  return { title: article?.title || title, url, markdown: md };
}

function escapeReg(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// 收集页面上可见的、尺寸达标的图片（限正文区域优先），返回 [{src, w, h, index}]
async function collectVisibleImages(wc, maxImages) {
  return wc.executeJavaScript(`(function collectImages() {
    const out = [];
    const seen = new Set();
    document.querySelectorAll('img').forEach((el) => {
      const r = el.getBoundingClientRect();
      const w = r.width, h = r.height;
      if (w < 100 || h < 100) return;                  // 过滤小图标/头像
      const src = el.currentSrc || el.src || el.getAttribute('data-src') || '';
      if (!/^https?:\\/\\//i.test(src)) return;
      if (seen.has(src)) return;
      seen.add(src);
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return;
      out.push({ src, w: Math.round(w), h: Math.round(h) });
    });
    return out.slice(0, ${Math.max(1, Number(maxImages) || 5)});
  })()`);
}

// 下载图片（带上页面 Cookie 绕过基础防盗链），转 base64 后调视觉模型转写
async function transcribeImage(wc, src, cfg) {
  // 安全：只允许 http/https 公网地址；仅在与页面同源时携带 Cookie/Referer，防 SSRF 与登录态外泄
  let target;
  try { target = new URL(String(src)); } catch { throw new Error('图片地址不合法'); }
  if (!/^https?:$/.test(target.protocol)) throw new Error(`不支持的图片协议 ${target.protocol}`);
  if (video && typeof video.assertPublicHttpUrl === 'function') video.assertPublicHttpUrl(src);

  const pageUrl = (() => { try { return wc.getURL(); } catch { return ''; } })();
  let sameOrigin = false;
  try { sameOrigin = !!(pageUrl && new URL(pageUrl).origin === target.origin); } catch { sameOrigin = false; }

  let cookieHeader = '';
  if (sameOrigin) {
    try {
      cookieHeader = (await wc.session.cookies.get({ url: src })).map(c => `${c.name}=${c.value}`).join('; ');
    } catch { cookieHeader = ''; }
  }
  const headers = {
    'User-Agent': wc.getUserAgent(),
    ...(sameOrigin && cookieHeader ? { Cookie: cookieHeader } : {}),
    ...(sameOrigin ? { Referer: pageUrl } : {}),
  };
  // 安全要求：必须经 video 模块的统一防护（SSRF + DNS 固定 + 重定向剥敏）发请求，
  // 模块不可用时宁可失败，也不退回无防护的裸 fetch
  if (!video || typeof video.fetchGuarded !== 'function') {
    throw new Error('图片转写安全模块未加载，已拒绝请求');
  }
  const resp = await video.fetchGuarded(src, headers, { signal: AbortSignal.timeout(15000) });
  if (!resp.ok) throw new Error(`图片下载失败 ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > 8 * 1024 * 1024) throw new Error('图片超过 8MB');
  const mime = resp.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
  const b64 = buf.toString('base64');

  const baseURL = (cfg.vlBaseURL || cfg.baseURL).replace(/\/$/, '');
  const apiKey = cfg.vlApiKey || cfg.apiKey;
  const apiResp = await fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: cfg.vlModel || 'qwen-vl-plus',
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
          { type: 'text', text: '用中文简洁描述这张图片的内容（100字以内），这是从网页抓取的配图。只输出描述文字。' }
        ]
      }],
      temperature: 0.1
    }),
    signal: AbortSignal.timeout(30000)
  });
  if (!apiResp.ok) throw new Error(`视觉模型接口错误 ${apiResp.status}: ${(await apiResp.text()).slice(0, 120)}`);
  const data = await apiResp.json();
  // 图片转写同样计入用量，否则统计会漏掉「抓取时转写」这部分消耗
  recordUsage('vision', cfg.vlModel || 'qwen-vl-plus', data.usage);
  usageStore.data.vision.images = (usageStore.data.vision.images || 0) + 1;
  usageStore.save();
  const text = data.choices?.[0]?.message?.content || '';
  return text.trim().slice(0, 300);
}

function safeName(s) {
  return (s || 'page').replace(/[\\/:*?"<>|#\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'page';
}

// ---------- Raw → Source 清洗 + 入库（+ 抓取库） ----------
// 统一入口：抽取 → 清洗 → （可选 AI 精炼）→ 写文件 → 更新 manifest → 刷新 index.md
async function saveToLibrary({ title, url, markdown, name, doClean, doRefine, vision = true }) {
  const cfg = loadConfig();
  const wantClean = doClean !== undefined ? doClean : cfg.cleanOnScrape !== false;
  const wantRefine = doRefine !== undefined ? doRefine : !!cfg.refineOnScrape;

  let rawBody = markdown;
  let stats = {};
  let interact = [];
  let mode = 'raw';

  if (wantClean) {
    // 从已组装好的 Markdown 里剥掉我们自己的元信息头，只清洗正文
    const parts = String(markdown).split(/\n---\n/);
    const body = parts.length > 1 ? parts.slice(1).join('\n---\n') : markdown;
    const c = cleanMarkdown(body);
    stats = c.stats; interact = c.interact;
    mode = 'source';
    markdown = toSourcePage({ title, url, body: c.body, interact, stats });
  }

  if (wantRefine && cfg.apiKey) {
    try {
      const bodyOnly = String(markdown).split(/\n---\n/).slice(1).join('\n---\n') || markdown;
      markdown = await refineSource((msgs) => callLLM(cfg, msgs), { title, url, body: bodyOnly });
      mode = 'refined';
    } catch (e) {
      console.error('[AI 精炼失败，保留清洗结果]', e.message);
    }
  }

  const m = L.loadManifest(scrapedDir);
  const host = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  // 内容指纹必须排除易变的元信息行（抓取时间/精炼时间），否则每次抓取指纹都变，
  // 增量去重（unchanged 判定）会永远失效
  const hash = L.contentHash(String(markdown)
    .split('\n')
    .filter((l) => !/^>\s*(抓取时间|精炼时间|生成时间)[:：]/.test(l.trim()))
    .join('\n'));
  const prev = L.findByUrl(m, url);

  let file = prev ? prev.file : L.uniqueFile(scrapedDir, `${name || title}`, '.md');
  // 内容没变且模式没变：不重复写盘，只回报 unchanged（增量抓取）
  const same = prev && prev.hash === hash && prev.mode === mode;
  if (!same) fs.writeFileSync(path.join(scrapedDir, file), markdown, 'utf8');

  const page = {
    id: prev?.id || L.contentHash(url + Date.now()),
    file, title, url, host,
    time: new Date().toISOString(),
    chars: markdown.length,
    rawChars: stats.rawChars || markdown.length,
    removedLines: stats.removedLines || 0,
    interactCount: interact.length,
    images: (markdown.match(/\[图片转写\]/g) || []).length,
    hash, mode,
  };
  const res = L.upsert(m, page);
  L.saveManifest(scrapedDir, m);
  const idx = L.writeIndex(scrapedDir, m);

  return {
    title, url, markdown, path: path.join(scrapedDir, file), file,
    status: same ? 'unchanged' : res.status,
    mode, stats, index: idx.path, total: m.pages.length,
  };
}

ipcMain.handle('page:scrape', async (_e, opts = {}) => {
  const r = await extractMarkdown({ vision: opts.vision !== false });
  return await saveToLibrary({ ...r, name: opts.name, doClean: opts.clean, doRefine: opts.refine });
});

// 清洗预览（不写盘，只看规则去噪效果）
ipcMain.handle('clean:preview', async (_e, markdown) => {
  const parts = String(markdown).split(/\n---\n/);
  const body = parts.length > 1 ? parts.slice(1).join('\n---\n') : markdown;
  const c = cleanMarkdown(body);
  return { body: c.body, stats: c.stats, interact: c.interact };
});

// ---------- 抓取库管理 ----------
ipcMain.handle('library:list', () => {
  const m = L.loadManifest(scrapedDir);
  return { pages: m.pages.slice().sort((a, b) => String(b.time).localeCompare(String(a.time))), stats: L.stats(m), dir: scrapedDir };
});
ipcMain.handle('library:index', () => {
  const m = L.loadManifest(scrapedDir);
  return L.writeIndex(scrapedDir, m);
});
ipcMain.handle('library:remove', (_e, id) => {
  const m = L.loadManifest(scrapedDir);
  const p = L.removePage(m, id);
  if (!p) return { ok: false };
  L.removeFile(scrapedDir, p.file);
  L.saveManifest(scrapedDir, m);
  L.writeIndex(scrapedDir, m);
  return { ok: true, removed: p.file };
});
ipcMain.handle('library:open', (_e, file) => shell.openPath(path.join(scrapedDir, file)));
ipcMain.handle('library:openDir', () => shell.openPath(scrapedDir));

// ---------- 批量抓取 ----------
let batchStopFlag = false;
ipcMain.handle('batch:start', async (_e, spec = {}) => {
  batchStopFlag = false;
  const emit = (ev) => win && win.webContents.send('batch:event', ev);
  try {
    const summary = await runBatch(spec, {
      navigate: actNavigate,
      waitLoad: () => waitLoad(requireView()),
      extract: ({ vision }) => extractMarkdown({ vision: !!vision }),
      findNext: clickNextPage,
      save: ({ title, url, markdown }) => saveToLibrary({ title, url, markdown, doClean: spec.clean, doRefine: spec.refine, vision: !!spec.vision }),
      emit,
      sleep,
      isStopped: () => batchStopFlag,
    });
    return summary;
  } catch (e) {
    emit({ type: 'error', message: e.message });
    return { error: e.message };
  }
});
ipcMain.handle('batch:stop', () => { batchStopFlag = true; return true; });

// ---------- 历史 / 书签 / 下载 / 用量（P2） ----------
ipcMain.handle('history:list', (_e, q) => {
  const items = historyStore.data.items || [];
  if (!q) return items.slice(0, 500);
  const kw = String(q).toLowerCase();
  return items.filter((h) => (h.title || '').toLowerCase().includes(kw) || (h.url || '').toLowerCase().includes(kw)).slice(0, 500);
});
ipcMain.handle('history:clear', () => { historyStore.clear('items'); historyStore.saveNow(); return true; });
ipcMain.handle('history:remove', (_e, ts) => { historyStore.remove('items', (h) => h.ts === ts); historyStore.saveNow(); return true; });

ipcMain.handle('bookmark:list', () => bookmarkStore.data.items || []);
ipcMain.handle('bookmark:toggle', (_e, { url, title }) => toggleBookmark(url, title));
ipcMain.handle('bookmark:state', (_e, url) => isBookmarked(url));
ipcMain.handle('bookmark:remove', (_e, url) => { bookmarkStore.remove('items', (b) => b.url === url); bookmarkStore.saveNow(); return true; });
ipcMain.handle('bookmark:clear', () => { bookmarkStore.clear('items'); bookmarkStore.saveNow(); return true; });

ipcMain.handle('download:list', () => downloadStore.data.items || []);
ipcMain.handle('download:clear', () => { downloadStore.clear('items'); downloadStore.saveNow(); return true; });
ipcMain.handle('download:show', (_e, p) => shell.showItemInFolder(p));

ipcMain.handle('usage:get', () => usageStore.data);
ipcMain.handle('usage:reset', () => { usageStore.set('llm', { calls: 0, promptTokens: 0, completionTokens: 0 }); usageStore.set('vision', { calls: 0, images: 0 }); usageStore.set('asr', { calls: 0, seconds: 0 }); usageStore.set('byModel', {}); usageStore.set('startedAt', new Date().toISOString()); usageStore.saveNow(); return usageStore.data; });

// 视频：探测当前页视频 + 转写（P1.7）
ipcMain.handle('video:detect', async () => {
  if (!video) return { ok: false, error: '视频转写模块未加载' };
  try { return { ok: true, videos: await video.detectVideos(requireView()), ffmpeg: await video.ffmpegAvailable() }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('video:transcribe', async (_e, url) => {
  if (!video) return { ok: false, error: '视频转写模块未加载' };
  const cfg = loadConfig();
  try {
    const r = await video.transcribeVideo(requireView(), url, cfg);
    recordUsage('asr', cfg.asrModel, null);
    usageStore.data.asr.seconds = (usageStore.data.asr.seconds || 0) + Math.round(r.durationSec || 0);
    usageStore.save();
    return { ok: true, ...r };
  } catch (e) { return { ok: false, error: e.message }; }
});

// 找「下一页」并点击：先按常见文案/aria-label 匹配，再按 rel=next
async function clickNextPage() {
  const found = await requireView().executeJavaScript(`(function(){
    const pats = [/^下一页$/, /^下页$/, /^next$/i, /下一页/, /next\\s*page/i, /^›$/, /^»$/];
    const cands = [...document.querySelectorAll('a,button,[role=button]')];
    for (const el of cands) {
      const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || el.title || '').trim();
      const rel = (el.getAttribute('rel') || '').toLowerCase();
      if (rel === 'next' || pats.some((re) => re.test(t))) {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        el.scrollIntoView({ block: 'center' });
        ['pointerover','mouseover','mousedown','mouseup','click'].forEach((ty) =>
          el.dispatchEvent(new MouseEvent(ty, { bubbles: true, cancelable: true, view: window })));
        return t.slice(0, 20) || 'next';
      }
    }
    return '';
  })()`);
  if (!found) return false;
  console.log('[批量抓取] 已点击下一页：', found);
  await sleep(1500);
  return true;
}

// ---------- AI 自动化原语（注入页面执行，模拟真人：滚动/点击/键盘） ----------
// 元素定位：优先稳定选择器（CSS path / role+name），index 仅作兼容后备。
// 解决旧版「数组下标一变就失效」的问题：选择器在页面重排后仍可用。
const LOCATOR_HELPERS = `
  function aiCssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      let sel = node.tagName.toLowerCase();
      const stable = node.getAttribute && (node.getAttribute('data-testid') || node.getAttribute('name') || node.getAttribute('aria-label'));
      if (stable) {
        const attr = node.getAttribute('data-testid') ? 'data-testid' : (node.getAttribute('name') ? 'name' : 'aria-label');
        sel += '[' + attr + '="' + String(stable).replace(/"/g, '\\"') + '"]';
        parts.unshift(sel);
        const candidate = parts.join(' > ');
        try { if (document.querySelectorAll(candidate).length === 1) return candidate; } catch (e) {}
        break;
      }
      const parent = node.parentElement;
      if (parent) {
        const sameTag = [...parent.children].filter((c) => c.tagName === node.tagName);
        if (sameTag.length > 1) sel += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
      }
      parts.unshift(sel);
      if (parent === document.body || !parent) break;
      node = parent;
    }
    return parts.join(' > ');
  }
  function aiRole(el) {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit;
    const t = el.tagName.toLowerCase();
    if (t === 'a') return 'link';
    if (t === 'button') return 'button';
    if (t === 'input') return el.type === 'submit' || el.type === 'button' ? 'button' : (el.type === 'checkbox' ? 'checkbox' : 'textbox');
    if (t === 'textarea') return 'textbox';
    if (t === 'select') return 'combobox';
    return t;
  }
  function aiName(el) {
    return (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('name') || el.getAttribute('placeholder')) ||
      el.innerText || el.value || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
  }
  // 按定位器找元素：支持 index / selector / role+name 三种
  function aiFind(loc) {
    if (loc === null || loc === undefined) return null;
    if (typeof loc === 'number' || /^\\d+$/.test(String(loc))) {
      return (window.__aiEls || [])[Number(loc)] || null;
    }
    if (typeof loc === 'object') {
      if (loc.selector) { try { return document.querySelector(loc.selector); } catch (e) { return null; } }
      if (loc.role || loc.name) {
        const cands = [...document.querySelectorAll('a,button,input,textarea,select,[role],[contenteditable=true]')];
        const hit = cands.find((el) => (!loc.role || aiRole(el) === loc.role) &&
          (!loc.name || aiName(el).toLowerCase().includes(String(loc.name).toLowerCase())));
        if (hit) return hit;
        if (loc.selector) { try { return document.querySelector(loc.selector); } catch (e) {} }
        return null;
      }
    }
    // 字符串当作 CSS 选择器
    if (typeof loc === 'string') {
      try { const el = document.querySelector(loc); if (el) return el; } catch (e) {}
      const num = Number(loc);
      if (!Number.isNaN(num)) return (window.__aiEls || [])[num] || null;
    }
    return null;
  }
`;

const SNAPSHOT_FN = `(function aiSnapshot() {${LOCATOR_HELPERS}
  const els = [], lines = [], meta = [];
  const sel = 'a[href],button,input,textarea,select,[role=button],[onclick],[contenteditable=true]';
  document.querySelectorAll(sel).forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return;
    const tag = el.tagName.toLowerCase();
    const type = tag === 'a' ? '链接'
      : tag === 'input' ? '输入框:' + (el.type || 'text')
      : tag === 'textarea' ? '文本域'
      : tag === 'select' ? '下拉框'
      : (el.getAttribute('role') || '按钮');
    const label = aiName(el);
    const href = tag === 'a' ? el.href : '';
    const cssPath = aiCssPath(el);
    const role = aiRole(el);
    els.push(el);
    meta.push({ index: els.length - 1, type, name: label, role, selector: cssPath, href });
    const idx = els.length - 1;
    // 同时给模型稳定定位信息，便于页面变化后仍能点击
    lines.push('[' + idx + '] ' + type + ' "' + label + '"' + (href ? ' → ' + href : '') +
      (cssPath ? '  ⟨sel: ' + cssPath + '⟩' : ''));
  });
  window.__aiEls = els;
  return { url: location.href, title: document.title, elements: lines, elementsMeta: meta };
})()`;

const CLICK_FN = `(function(loc){${LOCATOR_HELPERS}
  const el = aiFind(loc);
  if (!el) return '未找到元素 ' + JSON.stringify(loc);
  el.scrollIntoView({block:'center'});
  ['pointerover','mouseover','mousedown','mouseup','click'].forEach(t=>el.dispatchEvent(new MouseEvent(t,{bubbles:true,cancelable:true,view:window})));
  return '已点击 ' + (aiName(el) || el.tagName);})`;

const TYPE_FN = `(function(loc,text){${LOCATOR_HELPERS}
  const el = aiFind(loc);
  if (!el) return '未找到元素 ' + JSON.stringify(loc);
  el.focus();
  const tag=el.tagName;
  if(tag==='INPUT'||tag==='TEXTAREA'){
    const proto=tag==='INPUT'?HTMLInputElement.prototype:HTMLTextAreaElement.prototype;
    const setter=Object.getOwnPropertyDescriptor(proto,'value').set;
    setter.call(el,text);
    el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
  }else{el.textContent=text;el.dispatchEvent(new InputEvent('input',{bubbles:true}));}
  return '已输入到 ' + (aiName(el) || el.tagName);})`;

const KEY_FN = `(function(key){
  const kd=new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true});
  const a=document.activeElement;
  if(a){a.dispatchEvent(kd);if(key==='Enter'&&a.form){try{a.form.requestSubmit();}catch(e){a.form.submit();}}}
  document.dispatchEvent(new KeyboardEvent('keyup',{key,bubbles:true}));
  return '已按键 '+key;})`;

// 等待时长上限：防止调用方传入极大 ms 长时间占住定时器（CodeQL js/resource-exhaustion）
const MAX_SLEEP_MS = 60000;
const clampWaitMs = (ms) => Math.max(0, Math.min(Number(ms) || 1000, MAX_SLEEP_MS));
const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, Math.min(Number(ms) || 0, MAX_SLEEP_MS))));

// 等待主框架加载完成或失败（带超时兜底），比固定 sleep 更可靠
function waitLoad(wc, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; wc.removeListener('did-finish-load', onFinish); wc.removeListener('did-fail-load', onFail); resolve(); } };
    const onFinish = () => { console.log('[页面加载完成]', wc.getURL()); finish(); };
    const onFail = (_e, code, desc, validatedURL, isMainFrame) => {
      // 广告等子框架失败不影响主页面，只有主框架失败才提前结束等待
      if (!isMainFrame) return;
      console.error('[主框架加载失败]', code, desc, validatedURL);
      finish();
    };
    wc.on('did-finish-load', onFinish);
    wc.on('did-fail-load', onFail);
    setTimeout(finish, timeoutMs);
  });
}

async function snapshot() {
  const wc = requireView();
  // 每次重新编号
  await wc.executeJavaScript('window.__aiEls = [];');
  return wc.executeJavaScript(SNAPSHOT_FN);
}
// 把动作对象里的定位信息统一成定位器：selector > role+name > index
function locatorFrom(o = {}) {
  if (o.selector) return { selector: o.selector };
  // role 与 name 必须成对出现才做语义定位，避免只给 name 时匹配到任意同名元素
  if (o.role !== undefined && o.role !== null && String(o.role).trim() !== '') {
    if (o.name === undefined || o.name === null || String(o.name).trim() === '') return null;
    return { role: String(o.role), name: String(o.name) };
  }
  if (o.index !== undefined && o.index !== null) return o.index;
  if (o.locator !== undefined) return o.locator;
  return null;
}

// loc 可以是：数字下标 / CSS 选择器字符串 / {selector} / {role,name}
// ---------- 拟人化交互（humanize，默认开）----------
// 贝塞尔鼠标轨迹 + 可信点击（sendInputEvent 产生 isTrusted 事件）+ 随机停顿。
// 不伪造硬件指纹、不做验证码破解。
const HUMAN_TARGET_FN = `(function(loc){${LOCATOR_HELPERS}
  const el = aiFind(loc);
  if (!el) return null;
  el.scrollIntoView({block:'center'});
  const r = el.getBoundingClientRect();
  if (!r || r.width <= 0 || r.height <= 0) return null;
  return { x: Math.round(r.left + r.width * (0.35 + Math.random()*0.3)), y: Math.round(r.top + r.height * (0.35 + Math.random()*0.3)), name: aiName(el) || el.tagName };
})`;

let lastMouse = { x: 420, y: 260 };

function buildHumanPath(x0, y0, x1, y1) {
  // 二次贝塞尔：控制点偏离直线中点，产生弧度
  const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  const dx = x1 - x0, dy = y1 - y0;
  const len = Math.max(1, Math.hypot(dx, dy));
  const bend = Math.min(120, len * 0.25) * (Math.random() < 0.5 ? -1 : 1);
  const cx = mx + (-dy / len) * bend + (Math.random() - 0.5) * 20;
  const cy = my + (dx / len) * bend + (Math.random() - 0.5) * 20;
  const steps = Math.max(6, Math.min(28, Math.round(len / 25)));
  const pts = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    pts.push({
      x: Math.round(u*u*x0 + 2*u*t*cx + t*t*x1 + (Math.random() - 0.5) * 2),
      y: Math.round(u*u*y0 + 2*u*t*cy + t*t*y1 + (Math.random() - 0.5) * 2),
    });
  }
  return pts;
}

async function humanMoveTo(wc, x, y) {
  const pts = buildHumanPath(lastMouse.x, lastMouse.y, x, y);
  for (const p of pts) {
    try { wc.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y }); } catch { /* ignore */ }
    await sleep(8 + Math.random() * 16);
  }
  lastMouse = { x, y };
}

async function actClick(loc) {
  const wc = requireView();
  if (loadConfig().humanize !== false) {
    try {
      const t = await wc.executeJavaScript(HUMAN_TARGET_FN + `(${JSON.stringify(loc)})`);
      if (t && Number.isFinite(t.x) && Number.isFinite(t.y)) {
        await sleep(120 + Math.random() * 380);   // 移动前停顿
        await humanMoveTo(wc, t.x, t.y);
        await sleep(60 + Math.random() * 140);    // 落点后停顿
        wc.sendInputEvent({ type: 'mouseDown', x: t.x, y: t.y, button: 'left', clickCount: 1 });
        await sleep(30 + Math.random() * 70);
        wc.sendInputEvent({ type: 'mouseUp', x: t.x, y: t.y, button: 'left', clickCount: 1 });
        await sleep(1200);
        return '已点击 ' + (t.name || '');
      }
    } catch (e) { console.warn('[拟人点击] 失败，回退默认点击:', e.message); }
  }
  const r = await wc.executeJavaScript(CLICK_FN + `(${JSON.stringify(loc)})`);
  await sleep(1200); // 等 SPA 跳转/渲染
  return r;
}
async function actType(loc, text, key) {
  const wc = requireView();
  const r = await wc.executeJavaScript(TYPE_FN + `(${JSON.stringify(loc)}, ${JSON.stringify(String(text))})`);
  if (key) await wc.executeJavaScript(KEY_FN + `(${JSON.stringify(key)})`);
  await sleep(900);
  return r;
}
async function actScroll(y) {
  await requireView().executeJavaScript(`window.scrollBy({top:${Number(y) || 600},behavior:'instant'})`);
  await sleep(400);
  return `已滚动 ${y || 600}px`;
}
// 读取当前页的 HTTP 响应状态（performance navigation timing，Chromium 支持）
async function pageResponseStatus() {
  try {
    const code = await requireView().executeJavaScript(
      `(performance.getEntriesByType('navigation')[0] || {}).responseStatus || 0`
    );
    return Number(code) || 0;
  } catch { return 0; }
}

// 简单的验证码识别：只看常见标记，命中就暂停批量、让用户手动完成
async function detectCaptcha() {
  try {
    return await requireView().executeJavaScript(`(function(){
      const el = document.querySelector('iframe[src*="captcha"], .geetest_holder, .geetest_panel, #nc_1_wrapper, .nc-container, .captcha-container, #captcha, [class*="captcha"]');
      if (el) return true;
      const t = (document.body && document.body.innerText || '').slice(0, 3000);
      return /请完成(下方)?(安全)?验证|滑动验证|拖动滑块|人机验证|安全验证|验证码|verify you are (a )?human|i'?m not a robot/i.test(t);
    })()`);
  } catch { return false; }
}

async function actNavigate(url) {
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  const wc = requireView();
  await wc.loadURL(url);
  await waitLoad(wc);
  // 拟人化：随机停留（像人在看页面），代替固定 800ms
  await sleep(loadConfig().humanize === false ? 800 : 600 + Math.random() * 900);
  return `已打开 ${wc.getURL()} ｜ ${wc.getTitle()}`;
}
async function actSave(name) {
  const r = await extractMarkdown();
  const saved = await saveToLibrary({ ...r, name });
  const modeText = saved.mode === 'refined' ? '已 AI 精炼' : (saved.mode === 'source' ? '已清洗' : '原始');
  return `已保存（${modeText}｜${saved.status}）：${saved.file}（正文约 ${r.markdown.length} 字，库内共 ${saved.total} 篇）`;
}

// ---------- 内置 AI Agent（ReAct：推理→动作→观察） ----------
let agentStopFlag = false;
const SYSTEM_PROMPT = `你是一个操作浏览器完成任务的智能体。每轮你会收到当前页面快照（可交互元素带编号和稳定选择器）以及上一步观察结果。
你只能输出一个 JSON 对象，不要输出 JSON 以外的任何内容。可用动作：
{"action":"navigate","url":"打开网址"}
{"action":"click","index":编号}
{"action":"click","selector":"CSS选择器"}
{"action":"click","role":"button","name":"按钮文字"}
{"action":"type","index":编号,"text":"要输入的内容","key":"Enter 可选，输入完按回车"}
{"action":"type","selector":"CSS选择器","text":"要输入的内容"}
{"action":"scroll","y":600}
{"action":"wait","ms":1000}
{"action":"screenshot"}  —— 截图当前页面（视觉模式下每轮已自动附带截图，一般无需手动调用）
{"action":"extract"}  —— 抽取当前页正文为 Markdown 文本（不保存）
{"action":"save","name":"文件名可选"}  —— 抽取正文并保存成 Markdown 文件（自动清洗并入库）
{"action":"done","answer":"给用户的最终结果"}
要求：先在 thought 里简述判断；一次只做一个动作；优先用快照里的 ⟨sel: ...⟩ 选择器定位元素（比编号更稳定，页面变化后仍可用）；编号必须来自最新快照；信息找齐后用 save 保存再 done。
输出格式：{"thought":"...","action":"...", ...}`;

// 视觉模型调用：与 callLLM 同构，但支持把截图作为 image_url 一起发（OpenAI 兼容格式）
// messages 里可带 images: [base64]，形如 [{role, content, images?}]
async function callVLM(cfg, messages) {
  const body = messages.map((m) => {
    if (!m.images || !m.images.length) return { role: m.role, content: m.content };
    return {
      role: m.role,
      content: [
        { type: 'text', text: m.content },
        ...m.images.map((b64) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } })),
      ],
    };
  });
  const baseURL = (cfg.vlBaseURL || cfg.baseURL).replace(/\/$/, '');
  const apiKey = cfg.vlApiKey || cfg.apiKey;
  const resp = await fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: cfg.vlModel || 'qwen-vl-plus', messages: body, temperature: 0.2 }),
    signal: AbortSignal.timeout(120000),
  });
  if (!resp.ok) throw new Error(`视觉模型接口错误 ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json();
  recordUsage('vision', cfg.vlModel, data.usage);
  const imgs = messages.reduce((n, m) => n + ((m.images || []).length), 0);
  if (imgs) { usageStore.data.vision.images = (usageStore.data.vision.images || 0) + imgs; usageStore.save(); }
  return data.choices?.[0]?.message?.content || '';
}

function emit(ev) { win && win.webContents.send('agent:event', ev); }

function parseAction(text) {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('模型未输出 JSON：' + text.slice(0, 120));
  return JSON.parse(m[0]);
}

async function callLLM(cfg, messages) {
  const resp = await fetch(`${cfg.baseURL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({ model: cfg.model, messages, temperature: 0.2 }),
    signal: AbortSignal.timeout(120000) // 2 分钟超时，避免请求悬挂
  });
  if (!resp.ok) throw new Error(`模型接口错误 ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json();
  recordUsage('llm', cfg.model, data.usage);
  return data.choices?.[0]?.message?.content || '';
}

// 视觉模式：截图当前页交给多模态模型（能处理 canvas/纯图片页面）
async function captureScreenshot() {
  const wc = requireView();
  // 主路径：CDP 截图（从渲染器取帧，不受窗口被遮挡/最小化影响）
  try {
    const dbg = wc.debugger;
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
      await dbg.sendCommand('Page.enable');   // 不启用 Page 域时 captureScreenshot 可能一直挂起
    }
    // 加超时：某些环境下 CDP 截图会挂住，不能让 Agent 卡死
    const res = await Promise.race([
      dbg.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('CDP 截图超时')), 8000)),
    ]);
    console.log('[截图] CDP 返回数据长度:', res && res.data ? res.data.length : '(空)');
    if (res && res.data && res.data.length > 200) {
      let img = nativeImage.createFromBuffer(Buffer.from(res.data, 'base64'));
      let size = img.getSize();
      if (size.width > 0 && size.height > 0) {
        // 长边压到 1280 以内，控制 token 与体积
        if (size.width > 1280 || size.height > 1280) {
          img = img.resize(size.width >= size.height ? { width: 1280 } : { height: 1280 });
          size = img.getSize();
        }
        return { b64: img.toPNG().toString('base64'), w: size.width, h: size.height };
      }
    }
  } catch (e) {
    console.warn('[截图] CDP 方式不可用，回退 capturePage：', e.message);
  }

  // 兜底：capturePage（窗口被遮挡时可能返回空图，重试几次）
  let img = null, size = null;
  try { if (win && win.isMinimized()) win.restore(); if (win) win.moveTop(); } catch {}
  for (let attempt = 0; attempt < 4; attempt++) {
    img = await wc.capturePage();
    size = img.getSize();
    console.log(`[截图] capturePage 第${attempt + 1}次: ${size.width}x${size.height} empty=${img.isEmpty()} visible=${wc.isCurrentlyAudible ? 'n/a' : 'n/a'}`);
    if (size.width > 0 && size.height > 0 && !img.isEmpty()) break;
    await sleep(300);
  }
  if (!size || size.width === 0 || size.height === 0) {
    throw new Error('截图失败（窗口未完成渲染），已回退纯文本模式');
  }
  const scaled = (size.width > 1280 || size.height > 1280)
    ? img.resize(size.width >= size.height ? { width: 1280 } : { height: 1280 })
    : img;
  return { b64: scaled.toPNG().toString('base64'), w: size.width, h: size.height };
}

async function runAgent(goal, opts = {}) {
  const cfg = loadConfig();
  if (!cfg.apiKey) throw new Error('请先在「设置」里填写 API Key（OpenAI 兼容接口）');
  agentStopFlag = false;
  const useVision = !!opts.vision && !!(cfg.vlApiKey || cfg.apiKey);
  const vlm = { ...cfg, vlModel: cfg.vlModel || 'qwen-vl-plus' };
  const messages = [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: `任务：${goal}` }];

  for (let step = 1; step <= (cfg.maxSteps || 12); step++) {
    if (agentStopFlag) return emit({ type: 'stop' });
    const snap = await snapshot();
    let snapText = `【第 ${step} 步页面快照】\n标题：${snap.title}\n地址：${snap.url}\n可交互元素：\n${snap.elements.slice(0, 80).join('\n') || '（无可见可交互元素）'}`;

    let reply;
    if (useVision) {
      // 视觉模式：附带截图（用独立的视觉调用，避免把大图塞进长上下文）
      try {
        const shot = await captureScreenshot();
        snapText += `\n\n【页面截图】尺寸 ${shot.w}x${shot.h}，见附图。`;
        reply = await callVLM(vlm, [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: snapText, images: [shot.b64] },
        ]);
        emit({ type: 'screenshot', step, w: shot.w, h: shot.h });
      } catch (e) {
        emit({ type: 'obs', text: `截图失败，回退纯文本模式：${e.message}` });
        reply = await callLLM(cfg, [...messages, { role: 'user', content: snapText }]);
      }
    } else {
      reply = await callLLM(cfg, [...messages, { role: 'user', content: snapText }]);
    }

    messages.push({ role: 'assistant', content: reply });
    const a = parseAction(reply);
    emit({ type: 'step', step, thought: a.thought || '', action: a.action, raw: a });
    if (a.action === 'done') return emit({ type: 'final', answer: a.answer || '' });

    // 定位器优先级：selector > role+name > index（编号仍是兼容后备）
    const loc = locatorFrom(a);

    let observation;
    try {
      switch (a.action) {
        case 'navigate': observation = await actNavigate(a.url); break;
        case 'click': observation = await actClick(loc); break;
        case 'type': observation = await actType(loc, a.text, a.key); break;
        case 'scroll': observation = await actScroll(a.y); break;
        case 'wait': { const ms = clampWaitMs(a.ms); await sleep(ms); observation = `等待 ${ms}ms`; break; }
        case 'screenshot': { const shot = await captureScreenshot(); observation = `已截图 ${shot.w}x${shot.h}（${Math.round(shot.b64.length / 1024)}KB）`; emit({ type: 'screenshot', step, w: shot.w, h: shot.h }); break; }
        // extract 是 Agent 的「看一眼」动作，每步都会调用：跳过图片转写，避免 步数×图片数 的视觉调用开销
        case 'extract': { const r = await extractMarkdown({ vision: false }); observation = `抽取成功，正文前 800 字：\n${r.markdown.slice(0, 800)}`; break; }
        case 'save': observation = await actSave(a.name); break;
        default: observation = '未知动作：' + a.action;
      }
    } catch (e) {
      // 单步失败不再中断整个任务：把错误当观察结果反馈给模型，让它换一种做法
      observation = `本步执行出错：${e.message}。请换一种方式重试（可先用 snapshot 重新定位元素）。`;
    }
    emit({ type: 'obs', text: observation });
    messages.push({ role: 'user', content: '观察结果：' + observation });
  }
  emit({ type: 'final', answer: '已达最大步数，任务结束。' });
}

ipcMain.handle('agent:start', async (_e, goal, opts) => {
  try { await runAgent(goal, opts || {}); } catch (err) { emit({ type: 'error', text: err.message }); }
});
ipcMain.handle('agent:stop', () => { agentStopFlag = true; return true; });

// ---------- 本地 HTTP 工具接口（外部 AI / 脚本驱动浏览器） ----------
// 用法：POST http://127.0.0.1:18765/api/action  Header: x-ai-token: <令牌>
//       Body: {"action":"snapshot"} / {"action":"click","index":3} / {"action":"scrape"} ...
async function dispatchAction(body) {
  switch (body.action) {
    // 在页面上下文执行 JS 并返回结果（AI 操作浏览器的通用能力；接口仅本机+令牌保护）
    case 'eval': {
      if (loadConfig().allowEval !== true) {
        throw new Error('eval 动作未启用：请在「设置」中勾选「允许 eval」后重试（高风险能力）');
      }
      const code = String(body.script || body.code || '');
      if (!code) throw new Error('缺少 script 参数');
      const result = await requireView().executeJavaScript(`(async () => { ${code} })()`);
      return { result };
    }
    case 'snapshot': return await snapshot();
    case 'navigate': return { observation: await actNavigate(body.url) };
    case 'click': return { observation: await actClick(locatorFrom(body)) };
    case 'type': return { observation: await actType(locatorFrom(body), body.text, body.key) };
    case 'scroll': return { observation: await actScroll(body.y) };
    case 'wait': await sleep(clampWaitMs(body.ms)); return { observation: 'ok' };
    case 'scrape': {
      const r = await extractMarkdown({ vision: body.vision !== false });
      return await saveToLibrary({ ...r, name: body.name, doClean: body.clean, doRefine: body.refine });
    }
    case 'extract': { const r = await extractMarkdown({ vision: body.vision === true });
      return { title: r.title, url: r.url, markdown: r.markdown }; }
    case 'save': { const r = await extractMarkdown({ vision: body.vision !== false });
      return await saveToLibrary({ ...r, name: body.name, doClean: body.clean, doRefine: body.refine }); }
    case 'clean': { const r = await extractMarkdown({ vision: false });
      const c = cleanMarkdown(String(r.markdown).split(/\n---\n/).slice(1).join('\n---\n') || r.markdown);
      return { title: r.title, url: r.url, stats: c.stats, interact: c.interact, markdown: toSourcePage({ title: r.title, url: r.url, body: c.body, interact: c.interact, stats: c.stats }) }; }
    case 'library': { const m = L.loadManifest(scrapedDir); return { dir: scrapedDir, stats: L.stats(m), pages: m.pages }; }
    case 'library:index': { const m = L.loadManifest(scrapedDir); return L.writeIndex(scrapedDir, m); }
    case 'batch': return await runBatch(body, {
      navigate: actNavigate,
      waitLoad: () => waitLoad(requireView()),
      extract: ({ vision }) => extractMarkdown({ vision: !!vision }),
      findNext: clickNextPage,
      save: ({ title, url, markdown }) => saveToLibrary({ title, url, markdown, doClean: body.clean, doRefine: body.refine, vision: !!body.vision }),
      emit: () => {},
      sleep,
      isStopped: () => false,
      robotsAllowed: (url) => (loadConfig().respectRobots === false ? Promise.resolve(true) : robots.isAllowedByRobots(url)),
      getStatus: pageResponseStatus,
      detectCaptcha,
    });
    // 优雅退出：让 Chromium 把 Cookie/缓存正常落盘（强杀会丢登录态）
    case 'quit': {
      setTimeout(() => { try { app.quit(); } catch (e) { console.error('[退出失败]', e.message); } }, 300);
      return { observation: '已触发优雅退出（Cookie 会正常保存）' };
    }
    case 'info': { const wc = requireView();
      return { url: wc.getURL(), title: wc.getTitle(), activeTabId, tabs: tabs.map(tabSummary) }; }
    case 'tabs': return { activeTabId, tabs: tabs.map(tabSummary) };
    case 'tab:new': { const id = createTab(body.url).id;
      return { observation: '已新建标签 ' + id, activeTabId: id, tabs: tabs.map(tabSummary) }; }
    case 'tab:activate': { activateTab(Number(body.id));
      const wc = requireView();
      return { observation: `已切换到标签 ${body.id}: ${wc.getURL()}` }; }
    case 'tab:close': { closeTab(Number(body.id));
      return { observation: '已关闭标签 ' + body.id, activeTabId, tabs: tabs.map(tabSummary) }; }
    default: throw new Error('未知 action: ' + body.action);
  }
}

function startHttpApi() {
  const server = http.createServer(async (req, res) => {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/health') return json(200, { ok: true });
    if (req.method !== 'POST' || req.url !== '/api/action') return json(404, { error: 'not found' });
    if (!safeEqual(req.headers['x-ai-token'], getToken())) return json(401, { error: '令牌错误，请在应用「设置」中查看令牌' });
    let raw = '';
    let tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return;
      raw += c;
      if (raw.length > 1e6) {
        tooLarge = true;
        json(413, { error: '请求体超过 1MB 上限' });
        req.destroy();
      }
    });
    req.on('end', async () => {
      if (tooLarge) return;
      let body;
      try { body = JSON.parse(raw || '{}'); }
      catch { return json(400, { error: '请求体不是合法 JSON' }); }
      try { json(200, await dispatchAction(body)); }
      catch (e) {
        // 细节只进本地日志；回给调用方的是一条脱敏后的短消息（防 js/stack-trace-exposure）
        console.error('[HTTP action 失败]', e && e.stack ? e.stack : e);
        json(500, { error: sanitizeErrorForClient(e) });
      }
    });
  });
  server.on('error', (e) => {
    if (e && e.code === 'EADDRINUSE') {
      console.error(`[AI浏览器] HTTP 端口 ${HTTP_PORT} 已被占用（可能已有实例在运行），本次不再启动接口`);
    } else {
      console.error('[AI浏览器] HTTP 服务异常:', e && e.message ? e.message : e);
    }
  });
  server.listen(HTTP_PORT, '127.0.0.1', () => {
    console.log(`[AI浏览器] HTTP 工具接口: http://127.0.0.1:${HTTP_PORT}/api/action`);
    console.log(`[AI浏览器] CDP 调试端口: ${CDP_PORT}（Playwright 可用 connectOverCDP 接管）`);
    console.log('[AI浏览器] 接口令牌:', getToken());
    console.log('[AI浏览器] 抓取目录:', scrapedDir);
  });
}

app.whenReady().then(() => {
  createWindow();
  startHttpApi();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
