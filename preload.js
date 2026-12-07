// preload.js —— 渲染进程与主进程之间的最小白名单 API（contextIsolation 安全模型）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // 浏览器导航
  navGo: (url) => ipcRenderer.invoke('nav:go', url),
  navBack: () => ipcRenderer.invoke('nav:back'),
  navForward: () => ipcRenderer.invoke('nav:forward'),
  navReload: () => ipcRenderer.invoke('nav:reload'),
  onNavUpdate: (cb) => ipcRenderer.on('nav:update', (_e, info) => cb(info)),

  // 标签页
  tabNew: (url) => ipcRenderer.invoke('tab:new', url),
  tabActivate: (id) => ipcRenderer.invoke('tab:activate', id),
  tabClose: (id) => ipcRenderer.invoke('tab:close', id),
  tabList: () => ipcRenderer.invoke('tab:list'),
  onTabsUpdate: (cb) => ipcRenderer.on('tabs:update', (_e, tabs) => cb(tabs)),

  // 爬取与面板
  scrape: (opts) => ipcRenderer.invoke('page:scrape', opts),
  cleanPreview: (md) => ipcRenderer.invoke('clean:preview', md),
  setPanel: (open) => ipcRenderer.invoke('panel:set', open),
  openScraped: () => ipcRenderer.invoke('scraped:open'),

  // 抓取库（manifest + index）
  libraryList: () => ipcRenderer.invoke('library:list'),
  libraryIndex: () => ipcRenderer.invoke('library:index'),
  libraryRemove: (id) => ipcRenderer.invoke('library:remove', id),
  libraryOpen: (file) => ipcRenderer.invoke('library:open', file),
  libraryOpenDir: () => ipcRenderer.invoke('library:openDir'),

  // 批量抓取
  batchStart: (spec) => ipcRenderer.invoke('batch:start', spec),
  batchStop: () => ipcRenderer.invoke('batch:stop'),
  onBatchEvent: (cb) => ipcRenderer.on('batch:event', (_e, ev) => cb(ev)),

  // 配置
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (cfg) => ipcRenderer.invoke('config:set', cfg),
  getInfo: () => ipcRenderer.invoke('app:info'),

  // 历史 / 书签 / 下载
  historyList: (q) => ipcRenderer.invoke('history:list', q),
  historyRemove: (ts) => ipcRenderer.invoke('history:remove', ts),
  historyClear: () => ipcRenderer.invoke('history:clear'),
  bookmarkList: () => ipcRenderer.invoke('bookmark:list'),
  bookmarkToggle: (o) => ipcRenderer.invoke('bookmark:toggle', o),
  bookmarkState: (url) => ipcRenderer.invoke('bookmark:state', url),
  bookmarkRemove: (url) => ipcRenderer.invoke('bookmark:remove', url),
  bookmarkClear: () => ipcRenderer.invoke('bookmark:clear'),
  downloadList: () => ipcRenderer.invoke('download:list'),
  downloadClear: () => ipcRenderer.invoke('download:clear'),
  downloadShow: (p) => ipcRenderer.invoke('download:show', p),
  onDownloadUpdate: (cb) => ipcRenderer.on('download:update', (_e, d) => cb(d)),

  // 用量统计
  usageGet: () => ipcRenderer.invoke('usage:get'),
  usageReset: () => ipcRenderer.invoke('usage:reset'),

  // 视频转写
  videoDetect: () => ipcRenderer.invoke('video:detect'),
  videoTranscribe: (url) => ipcRenderer.invoke('video:transcribe', url),

  // AI Agent
  agentStart: (goal, opts) => ipcRenderer.invoke('agent:start', goal, opts),
  agentStop: () => ipcRenderer.invoke('agent:stop'),
  onAgentEvent: (cb) => ipcRenderer.on('agent:event', (_e, ev) => cb(ev))
});
