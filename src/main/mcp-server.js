#!/usr/bin/env node
// mcp-server.js —— AI 友好浏览器的独立 MCP（Model Context Protocol）服务器
// 用途：把这个 Electron 浏览器暴露的本地 HTTP 工具接口，包装成标准 MCP 工具，
//       让 Claude Code / Cursor 等支持 MCP 的 Agent 直接把浏览器当工具使用。
//
// 启动：node src/main/mcp-server.js
// 协议：MCP over stdio —— JSON-RPC 2.0，newline-delimited JSON（一行一个 JSON 消息，\n 结尾）
//       注意：不是 LSP 那种 Content-Length 分帧。
//
// 环境变量：
//   AI_BROWSER_HTTP      覆盖 HTTP 接口地址，默认 http://127.0.0.1:18765
//   AI_BROWSER_TOKEN     直接指定令牌（优先级最高）
//   AI_BROWSER_USER_DATA 指定应用 userData 目录（令牌文件在其下的 token.txt）
//
// 铁律：stdout 只允许输出 JSON-RPC 消息；所有日志一律走 stderr。

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ---------- 基础常量 ----------
const SERVER_NAME = 'ai-browser';
const SERVER_VERSION = '1.0.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05'; // 客户端未提供时回退的协议版本
const DEFAULT_HTTP_BASE = 'http://127.0.0.1:18765';
const DEFAULT_TIMEOUT_MS = 60 * 1000;        // 普通工具请求超时：60 秒
const BATCH_TIMEOUT_MS = 600 * 1000;         // 批量抓取超时：600 秒

/** 只写 stderr 的日志函数（绝不能污染 stdout） */
function log(...args) {
  process.stderr.write('[ai-browser-mcp] ' + args.map(String).join(' ') + '\n');
}

// ---------- 令牌解析 ----------
// 优先级：AI_BROWSER_TOKEN → $AI_BROWSER_USER_DATA/token.txt → 各平台 Electron userData 约定
function platformTokenPath() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    // macOS 默认：~/Library/Application Support/<appName>/token.txt
    return path.join(home, 'Library', 'Application Support', 'ai-browser', 'token.txt');
  }
  if (process.platform === 'win32') {
    // Windows 默认：%APPDATA%\<appName>\token.txt
    const appdata = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appdata, 'ai-browser', 'token.txt');
  }
  // Linux 等：~/.config/<appName>/token.txt（遵循 XDG）
  const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(configHome, 'ai-browser', 'token.txt');
}

/** 按优先级列出所有候选令牌文件路径（用于错误提示） */
function candidateTokenPaths() {
  const list = [];
  if (process.env.AI_BROWSER_USER_DATA) {
    list.push(path.join(process.env.AI_BROWSER_USER_DATA, 'token.txt'));
  }
  list.push(platformTokenPath());
  return list;
}

/**
 * 每次调用都重新解析一次令牌（令牌可能在应用里被重置）。
 * @returns {{token: string, source: string} | {error: string}}
 */
function resolveToken() {
  // 1) 环境变量令牌
  const envToken = (process.env.AI_BROWSER_TOKEN || '').trim();
  if (envToken) return { token: envToken, source: '环境变量 AI_BROWSER_TOKEN' };

  // 2) 依次尝试各个候选文件
  const tried = [];
  for (const file of candidateTokenPaths()) {
    tried.push(file);
    try {
      if (!fs.existsSync(file)) continue;
      const token = fs.readFileSync(file, 'utf8').trim();
      if (token) return { token, source: file };
      tried[tried.length - 1] = file + '（文件为空）';
    } catch (e) {
      tried[tried.length - 1] = file + '（读取失败: ' + e.message + '）';
    }
  }

  return {
    error:
      '找不到浏览器访问令牌。请任选一种方式提供：\n' +
      '  1) 设置环境变量 AI_BROWSER_TOKEN=<令牌>\n' +
      '  2) 设置 AI_BROWSER_USER_DATA 指向应用数据目录（读取其下 token.txt）\n' +
      '  3) 启动一次 AI 友好浏览器，令牌会自动生成在：\n' +
      tried.map((p) => '     - ' + p).join('\n') +
      '\n  也可以在浏览器应用「设置」里查看当前令牌。'
  };
}

// ---------- HTTP 转发 ----------
/** 构造 /api/action 的完整 URL（AI_BROWSER_HTTP 允许带路径前缀） */
function actionUrl() {
  const raw = (process.env.AI_BROWSER_HTTP || DEFAULT_HTTP_BASE).trim();
  let base;
  try {
    base = new URL(raw);
  } catch {
    throw new Error(`环境变量 AI_BROWSER_HTTP 不是合法地址：${raw}`);
  }
  const prefix = base.pathname.replace(/\/+$/, ''); // 去掉尾部斜杠
  const url = new URL(prefix + '/api/action', base.origin);
  return url;
}

/**
 * 调用浏览器 HTTP 工具接口。
 * @param {object} payload 形如 { action: 'navigate', url: '...' }
 * @param {number} timeoutMs 超时毫秒数
 * @returns {Promise<object>} 后端返回的 JSON 对象
 * @throws {Error} 网络错误 / 超时 / 后端返回 error 时抛出
 */
function callBrowserHttp(payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = actionUrl();
    } catch (e) {
      return reject(e);
    }

    const tokenInfo = resolveToken();
    if (tokenInfo.error) {
      const err = new Error(tokenInfo.error);
      err.code = 'NO_TOKEN';
      return reject(err);
    }

    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const lib = url.protocol === 'https:' ? https : http;

    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'x-ai-token': tokenInfo.token
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            // 后端返回了非 JSON（极少见），原样作为错误抛出
          }
          const status = res.statusCode || 0;

          // 后端在出错时返回 { error: '...' }（含「未知 action: xxx」）
          if (data && typeof data === 'object' && data.error) {
            const err = new Error(String(data.error));
            err.httpStatus = status;
            return reject(err);
          }
          if (status < 200 || status >= 300) {
            const err = new Error(`HTTP ${status}：${text.slice(0, 500) || '(空响应)'}`);
            err.httpStatus = status;
            return reject(err);
          }
          resolve(data === null ? {} : data);
        });
      }
    );

    req.on('error', (e) => {
      if (e && (e.code === 'ECONNREFUSED' || e.code === 'EHOSTUNREACH' || e.code === 'ENOTFOUND')) {
        const err = new Error(
          `无法连接浏览器 HTTP 接口（${url.origin}）：${e.message}\n` +
            '请确认 AI 友好浏览器已经启动，且 AI_BROWSER_HTTP 指向正确的地址。'
        );
        err.code = e.code;
        return reject(err);
      }
      reject(e);
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求超时（${timeoutMs} ms）：浏览器在超时时间内没有响应`));
    });

    req.write(body);
    req.end();
  });
}

// ---------- 结果格式化（把后端 JSON 变成模型易读的文本） ----------
function describeTabs(activeTabId, tabs) {
  if (!Array.isArray(tabs) || tabs.length === 0) return '（没有标签）';
  return tabs
    .map((t) => {
      const mark = t.id === activeTabId ? '*' : ' ';
      const loading = t.loading ? '（加载中）' : '';
      return `${mark} [${t.id}] ${t.title || '(无标题)'}${loading} — ${t.url || ''}`;
    })
    .join('\n');
}

/** 把 snapshot 的 elements 逐行展开；兼容字符串数组与对象数组 */
function formatElements(elements) {
  if (!Array.isArray(elements) || elements.length === 0) return '（当前页面没有找到可交互元素）';
  return elements
    .map((el, i) => {
      if (typeof el === 'string') return el;
      if (el && typeof el === 'object') {
        const idx = el.index !== undefined ? el.index : el.i !== undefined ? el.i : i;
        const tag = el.tag || el.tagName || '';
        const text = el.text || el.label || el.name || el.value || '';
        const extra = el.href ? ` -> ${el.href}` : '';
        return `[${idx}] ${tag} ${JSON.stringify(String(text))}${extra}`.trim();
      }
      return `[${i}] ${String(el)}`;
    })
    .join('\n');
}

/** Markdown 正文预览：默认截取前 800 字 */
function previewMarkdown(md, limit = 800) {
  const s = String(md || '');
  if (!s) return '（正文为空）';
  return s.length > limit ? s.slice(0, limit) + `\n……（正文共 ${s.length} 字，此处截取前 ${limit} 字）` : s;
}

/** 判断是否为提取类结果（scrape / save / extract） */
function isExtractResult(data) {
  return data && typeof data === 'object' && typeof data.markdown === 'string';
}

/**
 * 按 action 把后端返回格式化成可读文本。
 * 未知结构则回退为格式化 JSON。
 */
function formatResult(action, data) {
  const d = data && typeof data === 'object' ? data : {};

  // 提取类：标题 / URL / 保存路径 / 正文预览
  if (isExtractResult(d)) {
    const lines = [];
    lines.push(`标题：${d.title || '(无标题)'}`);
    lines.push(`网址：${d.url || '(未知)'}`);
    if (d.path) lines.push(`已保存到：${d.path}`);
    lines.push('');
    lines.push(previewMarkdown(d.markdown));
    return lines.join('\n');
  }

  switch (action) {
    case 'snapshot': {
      const lines = [];
      if (d.title) lines.push(`标题：${d.title}`);
      if (d.url) lines.push(`网址：${d.url}`);
      const count = Array.isArray(d.elements) ? d.elements.length : 0;
      lines.push(`可交互元素：${count} 个`);
      lines.push('');
      lines.push(formatElements(d.elements));
      return lines.join('\n');
    }

    case 'tabs':
      return [`当前标签：${d.activeTabId}`, '', describeTabs(d.activeTabId, d.tabs)].join('\n');

    case 'info': {
      const lines = [`标题：${d.title || '(无标题)'}`, `网址：${d.url || '(未知)'}`, `当前标签：${d.activeTabId}`, '', '全部标签：'];
      lines.push(describeTabs(d.activeTabId, d.tabs));
      return lines.join('\n');
    }

    default: {
      // 操作类：优先展示 observation，再补充标签信息
      const lines = [];
      if (typeof d.observation === 'string' && d.observation) lines.push(d.observation);
      if (d.activeTabId !== undefined && d.tabs) {
        lines.push('');
        lines.push(`当前标签：${d.activeTabId}`);
        lines.push(describeTabs(d.activeTabId, d.tabs));
      }
      // observation 缺失（例如 wait）时回退 JSON
      if (lines.length === 0) return JSON.stringify(d, null, 2);
      return lines.join('\n');
    }
  }
}

// ---------- 工具清单（14 个） ----------
const TOOLS = [
  {
    name: 'browser_snapshot',
    description: '获取当前页面的可交互元素快照（带编号）。后续 click / type 使用这里的编号 index。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    action: 'snapshot'
  },
  {
    name: 'browser_navigate',
    description: '在当前标签打开指定网址（未写协议会自动补 https://）。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '要打开的网址，例如 https://example.com' } },
      required: ['url']
    },
    action: 'navigate',
    build: (a) => ({ action: 'navigate', url: a.url })
  },
  {
    name: 'browser_click',
    description: '点击指定编号的元素（编号来自 browser_snapshot）。',
    inputSchema: {
      type: 'object',
      properties: { index: { type: 'integer', description: '元素编号，来自 browser_snapshot' } },
      required: ['index']
    },
    action: 'click',
    build: (a) => ({ action: 'click', index: Number(a.index) })
  },
  {
    name: 'browser_type',
    description: '在指定编号的输入框里输入文字，可选输入后按键（如 Enter）。',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'integer', description: '输入框元素编号，来自 browser_snapshot' },
        text: { type: 'string', description: '要输入的文字' },
        key: { type: 'string', description: '输入完成后按下的按键，如 Enter（可选）' }
      },
      required: ['index', 'text']
    },
    action: 'type',
    build: (a) => {
      const payload = { action: 'type', index: Number(a.index), text: String(a.text) };
      if (a.key) payload.key = String(a.key);
      return payload;
    }
  },
  {
    name: 'browser_scroll',
    description: '滚动当前页面，默认向下滚动 600 像素。',
    inputSchema: {
      type: 'object',
      properties: { y: { type: 'integer', description: '纵向滚动像素，正数向下、负数向上，默认 600' } },
      required: []
    },
    action: 'scroll',
    build: (a) => ({ action: 'scroll', y: a.y === undefined || a.y === null ? 600 : Number(a.y) })
  },
  {
    name: 'browser_wait',
    description: '等待指定毫秒数，用于等页面加载或动态渲染，默认 1000 毫秒。',
    inputSchema: {
      type: 'object',
      properties: { ms: { type: 'integer', description: '等待毫秒数，默认 1000' } },
      required: []
    },
    action: 'wait',
    build: (a) => ({ action: 'wait', ms: a.ms === undefined || a.ms === null ? 1000 : Number(a.ms) })
  },
  {
    name: 'browser_scrape',
    description: '抽取当前页正文为 Markdown 并保存成文件，返回保存路径与正文预览。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: '保存文件名（可选，不传则用网页标题）' } },
      required: []
    },
    action: 'scrape',
    build: (a) => (a.name ? { action: 'scrape', name: String(a.name) } : { action: 'scrape' })
  },
  {
    name: 'browser_extract',
    description: '抽取当前页正文为 Markdown（只在内存返回，不保存文件）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    action: 'extract'
  },
  {
    name: 'browser_info',
    description: '查看当前页面与标签概览（网址、标题、当前标签 id、全部标签）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    action: 'info'
  },
  {
    name: 'browser_tabs',
    description: '列出所有标签（id、标题、网址、是否加载中）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    action: 'tabs'
  },
  {
    name: 'browser_tab_new',
    description: '新建一个标签，可选直接打开某个网址。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '新标签要打开的网址（可选）' } },
      required: []
    },
    action: 'tab:new',
    build: (a) => (a.url ? { action: 'tab:new', url: String(a.url) } : { action: 'tab:new' })
  },
  {
    name: 'browser_tab_activate',
    description: '切换到指定 id 的标签。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', description: '标签 id，来自 browser_tabs' } },
      required: ['id']
    },
    action: 'tab:activate',
    build: (a) => ({ action: 'tab:activate', id: Number(a.id) })
  },
  {
    name: 'browser_tab_close',
    description: '关闭指定 id 的标签。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', description: '要关闭的标签 id，来自 browser_tabs' } },
      required: ['id']
    },
    action: 'tab:close',
    build: (a) => ({ action: 'tab:close', id: Number(a.id) })
  },
  {
    name: 'browser_batch',
    description: '批量抓取多个网址的正文并保存为 Markdown 文件。注意：该接口可能尚未在浏览器端实现，若返回「未知 action」错误请如实告知用户。',
    inputSchema: {
      type: 'object',
      properties: {
        urls: { type: 'array', items: { type: 'string' }, description: '要批量抓取的网址列表' },
        name: { type: 'string', description: '保存文件名前缀（可选）' },
        maxPages: { type: 'integer', description: '每个网址最多抓取的页数，默认 10，最大 100（可选）' },
        followNext: { type: 'boolean', description: '是否自动跟随「下一页」继续抓取，默认 false（可选）' }
      },
      required: ['urls']
    },
    action: 'batch',
    build: (a) => {
      const payload = { action: 'batch', urls: Array.isArray(a.urls) ? a.urls.map(String) : [] };
      if (a.name) payload.name = String(a.name);
      // 以下为浏览器端 runBatch 已支持的透传参数（可选）
      if (a.maxPages !== undefined && a.maxPages !== null) payload.maxPages = Number(a.maxPages);
      if (a.followNext !== undefined && a.followNext !== null) payload.followNext = !!a.followNext;
      return payload;
    }
  }
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

// ---------- 工具调用 ----------
/** 简单的必填参数校验，避免把明显残缺的请求打到浏览器 */
function validateArgs(tool, args) {
  const schema = tool.inputSchema || {};
  const required = schema.required || [];
  const props = schema.properties || {};

  for (const key of required) {
    const v = args[key];
    if (v === undefined || v === null || v === '') {
      return `缺少必填参数「${key}」（工具 ${tool.name}）`;
    }
  }

  // 类型/数值校验：避免 NaN 传到后端变成非法动作
  for (const [key, def] of Object.entries(props)) {
    const v = args[key];
    if (v === undefined || v === null) continue;
    const type = def && def.type;
    if (type === 'integer' || type === 'number') {
      const n = Number(v);
      if (!Number.isFinite(n)) return `参数「${key}」必须是数字（收到 ${JSON.stringify(v)}）`;
      if (type === 'integer' && !Number.isInteger(n)) return `参数「${key}」必须是整数（收到 ${JSON.stringify(v)}）`;
    } else if (type === 'string' && typeof v !== 'string') {
      return `参数「${key}」必须是字符串（收到 ${typeof v}）`;
    } else if (type === 'boolean' && typeof v !== 'boolean') {
      return `参数「${key}」必须是布尔值（收到 ${typeof v}）`;
    }
  }
  return null;
}

/**
 * 执行一次 tools/call。
 * 按 MCP 规范：工具错误不抛成 JSON-RPC error，而是放进 content 且 isError: true。
 * @returns {Promise<{content: Array<{type: string, text: string}>, isError: boolean}>}
 */
async function callTool(name, args) {
  const tool = TOOL_MAP.get(name);
  if (!tool) {
    return { content: [{ type: 'text', text: `未知工具：${name}` }], isError: true };
  }

  const a = args && typeof args === 'object' ? args : {};
  const invalid = validateArgs(tool, a);
  if (invalid) {
    return { content: [{ type: 'text', text: invalid }], isError: true };
  }

  const timeoutMs = tool.action === 'batch' ? BATCH_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;

  try {
    // build 可能因参数问题抛错，必须放在 try 内，否则请求收不到 JSON-RPC 响应
    const payload = tool.build ? tool.build(a) : { action: tool.action };
    const data = await callBrowserHttp(payload, timeoutMs);
    return { content: [{ type: 'text', text: formatResult(tool.action, data) }], isError: false };
  } catch (e) {
    // 原样返回后端错误（例如未知 action），绝不伪造成功
    const detail = e && e.message ? e.message : String(e);
    const prefix = e && e.httpStatus ? `浏览器接口错误（HTTP ${e.httpStatus}）：` : '浏览器操作失败：';
    return { content: [{ type: 'text', text: prefix + detail }], isError: true };
  }
}

// ---------- JSON-RPC / MCP 协议处理 ----------
function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  sendMessage({ jsonrpc: '2.0', id, error });
}

/** 处理单条 JSON-RPC 消息；通知（无 id）不产生响应 */
async function handleMessage(msg) {
  // JSON-RPC 消息必须是对象；数组/字符串/数字等直接拒绝
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    sendError(null, -32600, 'Invalid Request: 期望 JSON-RPC 对象');
    return;
  }
  const hasId = msg.id !== undefined && msg.id !== null;
  const method = msg.method;

  // 通知：一律不回复
  if (!hasId) {
    if (method === 'notifications/initialized' || method === 'initialized') {
      log('收到 initialized 通知');
    } else if (method) {
      log('忽略通知:', method);
    }
    return;
  }

  switch (method) {
    case 'initialize': {
      const params = msg.params || {};
      const protocolVersion = params.protocolVersion || DEFAULT_PROTOCOL_VERSION;
      sendResult(msg.id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
      });
      return;
    }

    case 'ping':
      sendResult(msg.id, {});
      return;

    case 'tools/list':
      sendResult(msg.id, {
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema
        }))
      });
      return;

    case 'tools/call': {
      const params = msg.params || {};
      const result = await callTool(params.name, params.arguments);
      sendResult(msg.id, result);
      return;
    }

    default:
      sendError(msg.id, -32601, `Method not found: ${method}`);
  }
}

// ---------- stdin 主循环（newline-delimited JSON） ----------
// 串行队列：保证响应顺序与请求顺序一致，并避免异步交错。
let queue = Promise.resolve();

function enqueue(msg) {
  queue = queue.then(() => handleMessage(msg)).catch((e) => {
    log('处理消息异常:', e && e.stack ? e.stack : String(e));
    // 尽力回一条错误响应，避免调用方一直等待
    try {
      if (msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null) {
        sendError(msg.id, -32603, `Internal error: ${e && e.message ? e.message : String(e)}`);
      }
    } catch { /* 输出已关闭，忽略 */ }
  });
}

let buffer = '';
process.stdin.setEncoding('utf8');

process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).replace(/\r$/, '').trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      log('JSON 解析失败:', e.message);
      sendError(null, -32700, 'Parse error: 收到的不是合法 JSON');
      continue;
    }
    enqueue(msg);
  }
});

process.stdin.on('end', () => {
  // 处理最后一行没有换行符的残留内容
  const line = buffer.replace(/\r$/, '').trim();
  buffer = '';
  if (line) {
    try {
      enqueue(JSON.parse(line));
    } catch (e) {
      log('JSON 解析失败:', e.message);
      sendError(null, -32700, 'Parse error: 收到的不是合法 JSON');
    }
  }
  // 等待队列清空后再退出，避免丢失最后的响应
  queue.then(() => process.exit(0));
});

process.stdin.on('error', (e) => log('stdin 错误:', e.message));

// 启动日志只走 stderr
log(`MCP 服务器已启动（stdio / newline-delimited JSON）：${SERVER_NAME} v${SERVER_VERSION}`);
log(`HTTP 接口地址：${process.env.AI_BROWSER_HTTP || DEFAULT_HTTP_BASE}（可用 AI_BROWSER_HTTP 覆盖）`);
{
  const t = resolveToken();
  if (t.error) log('警告：' + t.error.replace(/\n/g, '\n  '));
  else log('令牌来源：' + t.source);
}
