'use strict';

/**
 * 视频转写模块（独立、纯 CommonJS、无第三方依赖）
 *
 * 用途：把网页里的 <video> 抓到主进程，下载 → ffmpeg 抽音频 → 调 OpenAI 兼容的
 *      /audio/transcriptions 接口（whisper 等）→ 组装成带时间戳的 Markdown。
 *
 * 对外接口：module.exports = { ffmpegAvailable, detectVideos, transcribeVideo }
 */

const fs = require('fs');
const os = require('os');
const dns = require('dns');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
// undici 用于把「已校验的解析结果」固定到连接上，堵住 DNS rebinding 的 TOCTOU 窗口
let undici = null;
try { undici = require('undici'); } catch { undici = null; }

// 默认参数（均可被 opts 覆盖）
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120 * 1000;   // 下载视频超时
const DEFAULT_ASR_TIMEOUT_MS = 300 * 1000;        // 语音转写接口超时
const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;      // 视频体积上限 200MB
const MIN_SIZE = 100;                             // 过滤小于 100x100 的视频
const FFMPEG_TIMEOUT_MS = 120 * 1000;             // ffmpeg 抽音频超时

// 统一的 ffmpeg 缺失提示
const FFMPEG_MISSING_MSG = '未检测到 ffmpeg，请先安装（macOS: brew install ffmpeg）后才能做视频转写';

// ---------------------------------------------------------------------------
// 1. 页面内视频探测
// ---------------------------------------------------------------------------

// 注入页面执行的采集函数：优先 currentSrc → src → 内部 <source>，过滤空/blob:/小尺寸。
// 注意：这里的反斜杠是给「页面里的 JS」用的，在模板字符串中无需额外转义（刻意避免正则里的 \s 之类）。
const DETECT_VIDEOS_FN = `(function collectVideos() {
  const out = [];
  const seen = new Set();
  const nodes = document.querySelectorAll('video');
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    let src = el.currentSrc || el.src || '';
    if (!src) {
      const s = el.querySelector('source[src]');
      if (s) src = s.src || s.getAttribute('src') || '';
    }
    src = String(src || '').trim();
    if (!src) continue;                                    // 过滤空 src
    if (src.slice(0, 5).toLowerCase() === 'blob:') continue; // blob: 主进程无法下载
    const rect = typeof el.getBoundingClientRect === 'function'
      ? el.getBoundingClientRect() : { width: 0, height: 0 };
    // 优先真实视频分辨率，未加载出元数据时退回元素显示尺寸
    const width = Math.round(el.videoWidth || rect.width || 0);
    const height = Math.round(el.videoHeight || rect.height || 0);
    if (width < ${MIN_SIZE} || height < ${MIN_SIZE}) continue; // 过滤小尺寸/隐藏视频
    if (seen.has(src)) continue;
    seen.add(src);
    const d = Number(el.duration);
    out.push({
      src,
      poster: el.poster || '',
      duration: Number.isFinite(d) && d > 0 ? d : 0,
      width,
      height
    });
  }
  return out;
})()`;

/**
 * 收集页面中所有可下载的 <video>。
 * @param {Electron.WebContents} wc 目标 webContents
 * @returns {Promise<Array<{src:string, poster:string, duration:number, width:number, height:number}>>}
 */
// ---------- URL 安全（防 SSRF / 本地文件读取 / Cookie 外泄） ----------
function isPrivateIPv4(h) {
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const o = m.slice(1, 5).map(Number);
  if (o.some((n) => n < 0 || n > 255)) return true; // 非法八位组一律拒绝
  const [a, b] = o;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && o[2] === 0) return true;      // 192.0.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return true;      // 198.18.0.0/15
  if (a === 192 && b === 88 && o[2] === 99) return true;     // 192.88.99.0/24
  if (a >= 240) return true;                                 // 240.0.0.0/4 + 广播
  if (a === 192 && b === 0 && o[2] === 2) return true;       // TEST-NET-1
  if (a === 198 && b === 51 && o[2] === 100) return true;    // TEST-NET-2
  if (a === 203 && b === 0 && o[2] === 113) return true;     // TEST-NET-3
  return false;
}

// 展开 IPv6（处理 :: 缩写），返回 8 组 16 位整数
function expandIPv6(h) {
  // 先处理内嵌 IPv4 写法（::ffff:192.168.1.1 / ::192.168.1.1）
  const v4 = h.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const o = [v4[2], v4[3], v4[4], v4[5]].map(Number);
    if (o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((o[0] << 8) | o[1]).toString(16);
    const lo = ((o[2] << 8) | o[3]).toString(16);
    h = `${v4[1]}${hi}:${lo}`;
  }
  const parts = h.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => parseInt(g || '0', 16));
  return nums.some((n) => Number.isNaN(n)) ? null : nums;
}

function isPrivateHost(host) {
  let h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost') return true;
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.localhost')) return true;

  // IPv4（new URL() 已把十进制/十六进制等混淆写法归一化为点分形式）
  if (isPrivateIPv4(h)) return true;

  // IPv6
  if (h.includes(':')) {
    const g = expandIPv6(h);
    if (!g) return true; // 解析不了的一律拒绝
    // ::1 回环
    if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true;
    // :: 未指定
    if (g.every((n) => n === 0)) return true;
    // fe80::/10 链路本地
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // fc00::/7 唯一本地地址
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // ff00::/8 组播
    if ((g[0] & 0xff00) === 0xff00) return true;
    // 2001:db8::/32 文档地址
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    // fec0::/10 站点本地（已废弃）
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    // ::a.b.c.d IPv4-compatible（已废弃但仍可能被用来绕过）
    if (g.slice(0, 6).every((n) => n === 0)) {
      const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
      if (isPrivateIPv4(v4)) return true;
    }
    // ::ffff:a.b.c.d IPv4 映射
    if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) {
      const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
      // IPv4-mapped 一律视为不安全（可能被用来绕过点分形式检查）
      return true;
    }
    return false;
  }
  return false;
}

/** 只允许公网 http/https；拒绝 file:/ftp:/localhost/内网，防止主进程被页面诱导去读本地或内网资源 */
function assertPublicHttpUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error('地址不是合法 URL'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error(`不支持的协议 ${u.protocol}（仅允许 http/https）`);
  if (isPrivateHost(u.hostname)) throw new Error('拒绝访问本机或内网地址');
  return u;
}

/** 逐跳校验重定向；跨 origin 时丢弃 Cookie/Referer，避免登录态被重定向泄漏到第三方域 */
// 跨 origin 时必须剥离的敏感头（Cookie / 登录态 / API Key 等）
const SENSITIVE_HEADERS = new Set([
  'cookie', 'referer', 'authorization', 'proxy-authorization',
  'x-api-key', 'x-ai-token', 'x-csrf-token', 'x-xsrf-token',
]);

const SENSITIVE_HEADER_RE = /^(cookie|authorization)$|^x-.*(key|token|auth|secret)/i;

function stripSensitiveHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const key = String(k).toLowerCase();
    if (SENSITIVE_HEADERS.has(key) || SENSITIVE_HEADER_RE.test(key)) continue;
    out[k] = v;
  }
  return out;
}

/** 逐跳校验重定向：跨 origin 或 https→http 降级时剥离敏感头，防止登录态外泄 */
async function fetchGuarded(rawUrl, headers, init = {}, maxHops = 4) {
  const original = assertPublicHttpUrl(rawUrl);
  let current = original.toString();
  let hdrs = { ...headers };
  let stripped = false;
  for (let hop = 0; hop <= maxHops; hop++) {
    const u = assertPublicHttpUrl(current);
    await assertResolvedPublic(u); // 解析后再查一次，防 DNS rebinding
    // https 降级到 http 时不再携带任何敏感头
    if (hop > 0 && original.protocol === 'https:' && u.protocol === 'http:' && !stripped) {
      hdrs = stripSensitiveHeaders(hdrs);
      stripped = true;
    }
    const resp = await pinnedFetch(current, { ...init, headers: hdrs, redirect: 'manual' });
    if (resp.status >= 300 && resp.status < 400) {
      try { if (resp.body && typeof resp.body.cancel === 'function') await resp.body.cancel(); } catch { /* ignore */ }
      const loc = resp.headers.get('location');
      if (!loc) throw new Error('重定向缺少 Location');
      const next = new URL(loc, current).toString();
      const nextU = assertPublicHttpUrl(next);
      // 与「最初请求的 origin」比较：一旦跨域就永久剥离，后续跳回也不再加回
      if (!stripped && nextU.origin !== original.origin) {
        hdrs = stripSensitiveHeaders(hdrs);
        stripped = true;
      }
      current = next;
      continue;
    }
    return resp;
  }
  throw new Error('重定向次数过多');
}

/** 再做一次 DNS 解析校验：防 127.0.0.1.nip.io 这类「公网域名解析到内网 IP」的绕过 */
async function assertResolvedPublic(u) {
  const host = String(u.hostname || '').replace(/^\[|\]$/g, '');
  if (!host) throw new Error('地址缺少主机名');
  // 纯 IP 字面量已在 assertPublicHttpUrl 校验过
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return;
  let addrs;
  try {
    addrs = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`域名解析失败：${host}`);
  }
  for (const a of addrs) {
    if (isPrivateHost(a.address)) {
      throw new Error(`域名 ${host} 解析到内网地址 ${a.address}，已拒绝`);
    }
  }
}

// ---------- DNS 固定：把校验过的 IP 绑定到实际连接（防 TOCTOU / rebinding） ----------
let pinnedDispatcher = null;
function getPinnedDispatcher() {
  if (pinnedDispatcher || !undici || typeof undici.Agent !== 'function') return pinnedDispatcher;
  pinnedDispatcher = new undici.Agent({
    connect: {
      // 连接时再校验一次解析结果：即使校验与连接之间 DNS 变了，也会被拦下
      lookup(hostname, options, callback) {
        dns.lookup(hostname, options, (err, address, family) => {
          if (err) return callback(err);
          // options.all 为真时 address 是 [{address, family}] 数组，必须逐个校验
          const list = Array.isArray(address) ? address : [{ address, family }];
          for (const entry of list) {
            const ip = entry && entry.address;
            if (!ip || isPrivateHost(ip)) {
              return callback(new Error(`连接被拒绝：${hostname} 解析到内网地址 ${ip || '未知'}`));
            }
          }
          // 按 dns.lookup 的契约回传：all → 数组；否则 → (address, family)
          if (options && options.all) return callback(null, list);
          const first = list[0] || {};
          return callback(null, first.address, first.family);
        });
      },
    },
  });
  return pinnedDispatcher;
}

// DNS 固定必须生效：undici 不可用时直接拒绝，绝不静默退回无固定的普通 fetch
// （否则 assertResolvedPublic 与真实连接之间存在 TOCTOU 窗口）
function pinnedFetch(url, init) {
  const dispatcher = getPinnedDispatcher();
  if (!dispatcher || !undici || typeof undici.fetch !== 'function') {
    throw new Error('安全组件 undici 未加载，已拒绝请求（无法固定 DNS 解析结果）');
  }
  return undici.fetch(url, { ...init, dispatcher });
}

async function detectVideos(wc) {
  if (!wc || typeof wc.executeJavaScript !== 'function') {
    throw new Error('detectVideos 需要传入 Electron 的 webContents 对象');
  }
  const raw = await wc.executeJavaScript(DETECT_VIDEOS_FN);
  const list = Array.isArray(raw) ? raw : [];
  // 主进程侧再兜一遍底（页面脚本可能被站点改写），保证返回结构稳定
  return list
    .filter((v) => v && typeof v.src === 'string' && v.src && !/^blob:/i.test(v.src))
    .filter((v) => Number(v.width) >= MIN_SIZE && Number(v.height) >= MIN_SIZE)
    .map((v) => ({
      src: v.src,
      poster: typeof v.poster === 'string' ? v.poster : '',
      duration: Number.isFinite(Number(v.duration)) && Number(v.duration) > 0 ? Number(v.duration) : 0,
      width: Math.round(Number(v.width) || 0),
      height: Math.round(Number(v.height) || 0)
    }));
}

// ---------------------------------------------------------------------------
// 2. ffmpeg 可用性检测
// ---------------------------------------------------------------------------

/**
 * 检测系统是否安装了 ffmpeg（spawn 失败/ENOENT 一律返回 false，不抛错）。
 * @returns {Promise<boolean>}
 */
function ffmpegAvailable() {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('ffmpeg', ['-version']);
    } catch {
      return resolve(false); // 例如 spawn 本身被策略拦截
    }
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    // 版本信息可能很长，丢掉即可，避免占内存
    if (child.stdout) child.stdout.on('data', () => {});
    if (child.stderr) child.stderr.on('data', () => {});
    child.on('error', () => finish(false)); // ENOENT：没装 ffmpeg
    child.on('close', (code) => finish(code === 0));
  });
}

// ---------------------------------------------------------------------------
// 3. 视频转写主流程
// ---------------------------------------------------------------------------

/**
 * 下载视频 → 抽音频 → 调 ASR → 组装带时间戳的 Markdown；临时文件在 finally 中清理。
 * @param {Electron.WebContents} wc
 * @param {string} videoUrl
 * @param {object} cfg 配置：asrBaseURL/baseURL、asrApiKey/apiKey、asrModel、asrLanguage
 * @param {object} [opts] { downloadTimeoutMs, timeoutMs, maxBytes }
 * @returns {Promise<{text:string, segments:Array, markdown:string, durationSec:number}>}
 */
async function transcribeVideo(wc, videoUrl, cfg, opts) {
  const conf = cfg || {};
  const options = opts || {};
  const downloadTimeoutMs = Number(options.downloadTimeoutMs) > 0
    ? Number(options.downloadTimeoutMs) : DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const asrTimeoutMs = Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs) : DEFAULT_ASR_TIMEOUT_MS;
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;

  if (!videoUrl || typeof videoUrl !== 'string') throw new Error('视频地址为空，无法转写');
  assertPublicHttpUrl(videoUrl); // 拒绝 file:/内网/本机地址

  // 临时文件路径：系统临时目录 + 随机 hex，避免并发冲突，也保证不落到 workspace
  const token = crypto.randomBytes(8).toString('hex');
  const videoPath = path.join(os.tmpdir(), `ai-browser-video-${token}${guessExt(videoUrl)}`);
  const audioPath = path.join(os.tmpdir(), `ai-browser-audio-${token}.wav`);

  try {
    // ---- 3.1 下载视频（带页面 Cookie / Referer / UA，绕过基础防盗链）----
    const headers = await buildDownloadHeaders(wc, videoUrl);
    let resp;
    try {
      resp = await fetchGuarded(videoUrl, headers, { signal: AbortSignal.timeout(downloadTimeoutMs) });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new Error(`视频下载超时（超过 ${Math.round(downloadTimeoutMs / 1000)} 秒）`);
      }
      throw new Error(`视频下载失败：${e && e.message ? e.message : String(e)}`);
    }
    if (!resp.ok) throw new Error(`视频下载失败 ${resp.status} ${resp.statusText || ''}`.trim());

    let bytes;
    try {
      bytes = await readBodyLimited(resp, maxBytes);
    } catch (e) {
      if (e && e.isUserFacing) throw e; // 超限等我们自己的中文错误，原样抛出
      // 传输中途卡住也会触发 abort，这里统一转成中文超时提示
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new Error(`视频下载超时（超过 ${Math.round(downloadTimeoutMs / 1000)} 秒）`);
      }
      throw new Error(`视频下载失败：${e && e.message ? e.message : String(e)}`);
    }
    if (!bytes || bytes.length === 0) throw new Error('视频下载失败：响应内容为空');
    await fs.promises.writeFile(videoPath, bytes);

    // ---- 3.2 抽音频（ffmpeg，参数数组形式，不拼 shell 字符串）----
    if (!(await ffmpegAvailable())) throw new Error(FFMPEG_MISSING_MSG);
    await extractAudio(videoPath, audioPath);

    // ---- 3.3 调 ASR 接口 ----
    const data = await callAsr(audioPath, conf, asrTimeoutMs);

    // ---- 3.4 组装结果 ----
    const rawSegments = Array.isArray(data.segments) ? data.segments : [];
    const segments = rawSegments
      .map((s) => ({
        start: toFiniteNumber(s && s.start, 0),
        end: toFiniteNumber(s && s.end, 0),
        text: s && s.text != null ? String(s.text).trim() : ''
      }))
      .filter((s) => s.text); // 丢掉空段（whisper 偶尔会吐空文本）

    const respText = data.text != null ? String(data.text).trim() : '';
    const text = respText || segments.map((s) => s.text).join('\n');
    if (!text) throw new Error('语音转写接口未返回文本内容（可能是视频没有音轨或没有人声）');

    // 时长：优先最后一段的 end，其次接口返回的 duration，最后 0
    const lastEnd = segments.length ? segments[segments.length - 1].end : NaN;
    const apiDuration = toFiniteNumber(data.duration, NaN);
    const durationSec = Number.isFinite(lastEnd) && lastEnd > 0
      ? lastEnd
      : (Number.isFinite(apiDuration) && apiDuration > 0 ? apiDuration : await wavDurationSec(audioPath));

    return {
      text,
      segments,
      markdown: buildMarkdown(segments, text, durationSec),
      durationSec
    };
  } finally {
    // ---- 3.5 无论成功失败都清理临时文件 ----
    await rmQuiet(videoPath);
    await rmQuiet(audioPath);
  }
}

// DashScope OpenAI 兼容模式：qwen3-asr-flash 用 chat/completions + input_audio（data URI）
// 返回与 whisper verbose_json 同形状的最小子集：{ text, segments: [], duration: 0 }
async function callAsrDashScopeChat(audioPath, cfg, timeoutMs) {
  const baseURL = String(cfg.asrBaseURL || cfg.baseURL || '').replace(/\/+$/, '');
  if (!baseURL) throw new Error('未配置语音转写接口地址（cfg.asrBaseURL 或 cfg.baseURL）');
  const endpoint = `${baseURL}/chat/completions`;
  let url;
  try { url = new URL(endpoint); } catch { throw new Error('ASR 接口地址不是合法 URL'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error(`ASR 接口仅支持 http/https，当前为 ${url.protocol}`);
  assertPublicHttpUrl(url.toString());
  await assertResolvedPublic(url);

  const apiKey = cfg.asrApiKey || cfg.apiKey || '';
  const model = cfg.asrModel || 'qwen3-asr-flash';
  const language = cfg.asrLanguage || 'zh';

  const audioBuf = await fs.promises.readFile(audioPath);
  const MAX_ASR_AUDIO = 30 * 1024 * 1024; // 30MB 原始 wav（base64 后约 40MB）
  if (audioBuf.length > MAX_ASR_AUDIO) {
    throw new Error(`音频过大（${(audioBuf.length / 1024 / 1024).toFixed(1)}MB），超过 ${MAX_ASR_AUDIO / 1024 / 1024}MB 上限，请换短视频再试`);
  }
  const b64 = audioBuf.toString('base64');
  const payload = {
    model,
    messages: [{
      role: 'user',
      content: [{ type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${b64}` } }],
    }],
    asr_options: { language, enable_itn: true },
  };

  let resp;
  try {
    resp = await pinnedFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new Error(`语音转写超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
    }
    throw new Error(`语音转写请求失败：${e && e.message ? e.message : String(e)}`);
  }

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`语音转写接口错误 ${resp.status}：${body.slice(0, 200)}`);
  }

  let data;
  try { data = await resp.json(); } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new Error(`语音转写超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
    }
    throw new Error(`语音转写接口返回的不是合法 JSON：${e && e.message ? e.message : String(e)}`);
  }
  const content = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content : '';
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text) throw new Error('语音转写接口未返回文本内容');
  return { text, segments: [], duration: 0 };
}

// ---------------------------------------------------------------------------
// 内部工具函数
// ---------------------------------------------------------------------------

// 从 URL 推断扩展名，识别不了就用 .mp4
function guessExt(url) {
  try {
    const p = new URL(url).pathname || '';
    const ext = path.extname(p).toLowerCase();
    if (/^\.[a-z0-9]{1,5}$/.test(ext)) return ext;
  } catch {
    // data:/非法 URL 等，走默认值
  }
  return '.mp4';
}

// 组装下载请求头：页面 Cookie + Referer + UA
async function buildDownloadHeaders(wc, url) {
  const headers = {};
  try {
    if (wc && typeof wc.getUserAgent === 'function') headers['User-Agent'] = wc.getUserAgent();
    // 仅当目标与当前页面同源时才附带 Referer / Cookie：
    // 否则页面上的任意 URL 都可能把登录态带到第三方域
    let sameOrigin = false;
    try {
      const pageUrl = typeof wc.getURL === 'function' ? wc.getURL() : '';
      sameOrigin = !!(pageUrl && new URL(pageUrl).origin === new URL(url, pageUrl).origin);
    } catch { sameOrigin = false; }
    if (!sameOrigin) return headers;
    headers.Referer = wc.getURL();
    if (wc.session && wc.session.cookies && typeof wc.session.cookies.get === 'function') {
      const list = await wc.session.cookies.get({ url });
      const cookie = (Array.isArray(list) ? list : []).map((c) => `${c.name}=${c.value}`).join('; ');
      if (cookie) headers.Cookie = cookie;
    }
  } catch {
    // 取 Cookie 失败不阻断下载，尽量裸请求
  }
  return headers;
}

// 带 isUserFacing 标记的错误：已经是面向用户的中文提示，外层不要再包一层
function userError(msg) {
  const e = new Error(msg);
  e.isUserFacing = true;
  return e;
}

// 流式读取响应体并限制体积上限
async function readBodyLimited(resp, maxBytes) {
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > maxBytes) throw userError(tooLargeMsg(maxBytes));
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* 忽略取消异常 */ }
        throw userError(tooLargeMsg(maxBytes));
      }
      chunks.push(chunk);
    }
  } catch (e) {
    // 读流异常（超时中止等）也要释放底层连接，避免悬挂
    try { await reader.cancel(); } catch { /* ignore */ }
    throw e;
  }
  return Buffer.concat(chunks);
}

function tooLargeMsg(maxBytes) {
  const mb = maxBytes / 1024 / 1024;
  const shown = mb >= 10 ? String(Math.round(mb)) : String(Math.round(mb * 10) / 10);
  return `视频体积超过上限 ${shown}MB，已跳过转写`;
}

// ffmpeg 抽音频：-vn 去视频、单声道 16k 采样、wav 输出
function extractAudio(input, output, timeoutMs = FFMPEG_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let timer = null;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(arg);
    };
    try {
      child = spawn('ffmpeg', ['-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', output]);
    } catch (e) {
      return reject(new Error(`${FFMPEG_MISSING_MSG}（${e && e.message ? e.message : String(e)}）`));
    }
    // 超时保护：ffmpeg 遇到损坏/超大/网络流输入可能一直不退出
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(reject, new Error(`ffmpeg 抽取音频超时（超过 ${Math.round(timeoutMs / 1000)} 秒），已终止`));
    }, timeoutMs);
    let stderr = '';
    if (child.stderr) {
      child.stderr.on('data', (d) => {
        stderr += d.toString();
        if (stderr.length > 4000) stderr = stderr.slice(-4000); // 只留尾部，避免爆内存
      });
    }
    if (child.stdout) child.stdout.on('data', () => {});
    child.on('error', (e) => {
      finish(reject, e && e.code === 'ENOENT'
        ? new Error(FFMPEG_MISSING_MSG)
        : new Error(`ffmpeg 启动失败：${e && e.message ? e.message : String(e)}`));
    });
    child.on('close', (code) => {
      if (code === 0) return finish(resolve);
      finish(reject, new Error(`ffmpeg 抽取音频失败（退出码 ${code}）：${stderr.trim().slice(-300)}`));
    });
  });
}

// 调 OpenAI 兼容的 /audio/transcriptions 接口（FormData + Blob，Node 18+ 内置）
async function callAsr(audioPath, cfg, timeoutMs) {
  const baseURL = String(cfg.asrBaseURL || cfg.baseURL || '').replace(/\/+$/, '');
  if (!baseURL) throw new Error('未配置语音转写接口地址（cfg.asrBaseURL 或 cfg.baseURL）');
  // 校验 ASR 端点：只允许 http/https，避免 Bearer Key 被发往 file:/ftp: 等目标
  let asrUrl;
  try { asrUrl = new URL(`${baseURL}/audio/transcriptions`); } catch { throw new Error('ASR 接口地址不是合法 URL'); }
  if (!/^https?:$/.test(asrUrl.protocol)) throw new Error(`ASR 接口仅支持 http/https，当前为 ${asrUrl.protocol}`);
  // 与下载路径一致：拒绝本机/内网地址，避免 Key 与音频被发往内部服务
  assertPublicHttpUrl(asrUrl.toString());
  await assertResolvedPublic(asrUrl);
  const apiKey = cfg.asrApiKey || cfg.apiKey || '';
  const model = cfg.asrModel || 'whisper-1';
  const language = cfg.asrLanguage || 'zh';

  // DashScope 的 qwen3-asr-flash 走 chat/completions（input_audio），不是 OpenAI 的 /audio/transcriptions。
  // 约定：模型名 qwen* 自动走 DashScope 通道；也可显式设 cfg.asrProtocol = 'dashscope-chat'。
  if (cfg.asrProtocol === 'dashscope-chat' || (!cfg.asrProtocol && /^qwen/i.test(model))) {
    return callAsrDashScopeChat(audioPath, cfg, timeoutMs);
  }

  const buf = await fs.promises.readFile(audioPath);
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  form.append('language', language);

  let resp;
  try {
    resp = await pinnedFetch(`${baseURL}/audio/transcriptions`, {
      method: 'POST',
      // 不要手写 Content-Type，交给 FormData 自动带 multipart boundary
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      body: form,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new Error(`语音转写超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
    }
    throw new Error(`语音转写请求失败：${e && e.message ? e.message : String(e)}`);
  }

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`语音转写接口错误 ${resp.status}：${body.slice(0, 200)}`);
  }
  try {
    return await resp.json();
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new Error(`语音转写超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`); // 读响应体时卡住
    }
    throw new Error(`语音转写接口返回的不是合法 JSON：${e && e.message ? e.message : String(e)}`);
  }
}

// 秒 → mm:ss（超过一小时用 hh:mm:ss）
function fmtTime(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${p(h)}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

// 按时间戳组装 Markdown；没有 segments 时直接输出整段文字（保留头部）
// 从 WAV 头算时长（DashScope 的 qwen3-asr-flash 不返回 segments/duration，用作兜底）
async function wavDurationSec(filePath) {
  let h = null;
  try {
    // 只读文件头（4KB），避免把几十 MB 的 WAV 整个读进来阻塞主进程
    h = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await h.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    if (head.length < 44 || head.toString('ascii', 0, 4) !== 'RIFF') return 0;
    const stat = await h.stat();
    let offset = 12;
    let byteRate = 0;
    while (offset + 8 <= head.length) {
      const id = head.toString('ascii', offset, offset + 4);
      const size = head.readUInt32LE(offset + 4);
      if (id === 'fmt ' && size >= 16 && offset + 16 + 4 <= head.length) byteRate = head.readUInt32LE(offset + 16);
      if (id === 'data') {
        if (!byteRate) return 0;
        return Math.round(Math.min(size, stat.size - offset - 8) / byteRate);
      }
      offset += 8 + size + (size % 2);
    }
    return 0;
  } catch { return 0; }
  finally { if (h) { try { await h.close(); } catch { /* ignore */ } } }
}

function buildMarkdown(segments, fullText, durationSec) {
  const header = segments.length
    ? `> 🎬 **视频转写**（时长 ${fmtTime(durationSec)}，共 ${segments.length} 段）`
    : `> 🎬 **视频转写**（时长 ${fmtTime(durationSec)}）`;
  const blocks = segments.length
    ? segments.map((s) => `**[${fmtTime(s.start)}]** ${String(s.text).replace(/\s+/g, ' ').trim()}`)
    : [String(fullText || '').trim()];
  return `${header}\n\n${blocks.filter(Boolean).join('\n\n')}\n`;
}

function toFiniteNumber(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// 安静删除临时文件（不存在/失败都不抛）
async function rmQuiet(p) {
  if (!p) return;
  try {
    await fs.promises.rm(p, { force: true });
  } catch {
    // 清理失败不影响主流程
  }
}

module.exports = { ffmpegAvailable, detectVideos, transcribeVideo, assertPublicHttpUrl, assertResolvedPublic, fetchGuarded, isPrivateHost };
