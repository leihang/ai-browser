// 静态一致性检查（零 Electron、零网络）
// 目的：不启动浏览器就能发现「IPC 通道没接上」这类真实集成 bug
// 用法：node tests/static-check.js
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`✅ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`❌ ${name}${detail ? ' — ' + detail : ''}`); }
};

// ---------- 1. 语法检查（全部 JS） ----------
const jsFiles = ['main.js', 'preload.js', 'src/renderer.js',
  'src/main/clean.js', 'src/main/library.js', 'src/main/batch.js',
  'src/main/store.js', 'src/main/video.js', 'src/main/mcp-server.js'];
for (const f of jsFiles) {
  try { execFileSync(process.execPath, ['--check', path.join(ROOT, f)], { stdio: 'pipe' }); }
  catch (e) { ok(`语法 ${f}`, false, String(e.stderr).split('\n')[0]); continue; }
}
ok('语法检查（全部 JS 文件）', true, `${jsFiles.length} 个文件`);

// ---------- 2. IPC 通道一致性 ----------
const main = read('main.js');
const preload = read('preload.js');
const renderer = read('src/renderer.js');
const html = read('src/index.html');

const handled = new Set([...main.matchAll(/ipcMain\.handle\(\s*'([^']+)'/g)].map((m) => m[1]));
const invoked = new Set([...preload.matchAll(/ipcRenderer\.invoke\(\s*'([^']+)'/g)].map((m) => m[1]));

// preload 暴露的通道必须都有主进程 handler
const missingHandler = [...invoked].filter((c) => !handled.has(c));
ok('preload → 主进程 handler 齐全', missingHandler.length === 0, missingHandler.length ? '缺: ' + missingHandler.join(', ') : `${invoked.size} 个通道`);

// 主进程 handler 中未被 preload 使用的（允许存在，但列出来提醒）
const unusedHandlers = [...handled].filter((c) => !invoked.has(c));
console.log(`   ℹ️  仅主进程内部/HTTP 使用的通道: ${unusedHandlers.length ? unusedHandlers.join(', ') : '无'}`);

// renderer 里用到的 window.api.X 必须在 preload 里暴露
const exposed = new Set([...preload.matchAll(/^\s{2}([A-Za-z0-9_]+):\s*\(/gm)].map((m) => m[1]));
const used = new Set([...renderer.matchAll(/window\.api\.([A-Za-z0-9_]+)/g)].map((m) => m[1]));
const notExposed = [...used].filter((k) => !exposed.has(k));
ok('renderer 用到的 api 都已在 preload 暴露', notExposed.length === 0, notExposed.length ? '缺: ' + notExposed.join(', ') : `${used.size} 个 API`);

// preload 暴露但 renderer 没用（提示，不算错）
const unusedApi = [...exposed].filter((k) => !used.has(k));
console.log(`   ℹ️  暴露但界面未用（供脚本/HTTP 用）: ${unusedApi.length ? unusedApi.join(', ') : '无'}`);

// ---------- 3. HTML 元素 id ↔ renderer 引用一致性 ----------
const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const refIds = [...renderer.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
const missingEl = [...new Set(refIds)].filter((id) => !htmlIds.has(id));
ok('renderer 引用的 DOM id 都存在', missingEl.length === 0, missingEl.length ? '缺: ' + missingEl.join(', ') : `${new Set(refIds).size} 个 id`);

// 反向：HTML 里声明了 class/tab 但 renderer 依赖的 data-tab 是否都有对应 section
const dataTabs = [...html.matchAll(/data-tab="([^"]+)"/g)].map((m) => m[1]);
const missingPane = dataTabs.filter((t) => !htmlIds.has('tab-' + t));
ok('每个面板标签都有对应 section', missingPane.length === 0, missingPane.length ? '缺: ' + missingPane.join(', ') : dataTabs.join(', '));

// ---------- 4. HTTP action ↔ 文档一致性 ----------
const dispatch = main.slice(main.indexOf('async function dispatchAction'));
const httpActions = new Set([...dispatch.matchAll(/case '([^']+)'/g)].map((m) => m[1]));
const documented = new Set([...html.matchAll(/(\w+(?::\w+)?)\s*\/\s*/g)].map((m) => m[1]));
ok('HTTP action 数量', httpActions.size >= 18, `${httpActions.size} 个: ${[...httpActions].join(', ')}`);

// 关键 action 必须存在（这些是外部/MCP 依赖的契约）
const required = ['snapshot', 'navigate', 'click', 'type', 'scroll', 'wait', 'extract', 'save', 'scrape', 'clean', 'library', 'library:index', 'batch', 'info', 'tabs', 'tab:new', 'tab:activate', 'tab:close'];
const missingAction = required.filter((a) => !httpActions.has(a));
ok('关键 HTTP action 齐全', missingAction.length === 0, missingAction.length ? '缺: ' + missingAction.join(', ') : required.length + ' 个必需项');

// ---------- 5. MCP 工具 ↔ HTTP action 对齐 ----------
const mcp = read('src/main/mcp-server.js');
const mcpActions = [...mcp.matchAll(/action:\s*'([^']+)'/g)].map((m) => m[1]);
const badMcp = mcpActions.filter((a) => !httpActions.has(a));
ok('MCP 调用的 action 都存在', badMcp.length === 0, badMcp.length ? '缺: ' + [...new Set(badMcp)].join(', ') : `${new Set(mcpActions).size} 个 action`);
const toolCount = (mcp.match(/name:\s*'browser_/g) || []).length;
ok('MCP 工具数量', toolCount >= 14, `${toolCount} 个工具`);

// ---------- 6. 危险模式检查 ----------
ok('未使用 shell 拼接执行 ffmpeg（应为 spawn 参数数组）', !/exec\(\s*[`'"][^`'"]*ffmpeg/.test(read('src/main/video.js')), 'video.js 用 spawn');
ok('HTTP 接口绑定 127.0.0.1', /listen\(HTTP_PORT,\s*'127\.0\.0\.1'/.test(main), '仅本机可访问');
ok('HTTP 接口强制令牌校验', /x-ai-token/.test(main) && /401/.test(main), '缺失令牌返回 401');
ok('contextIsolation 开启', /contextIsolation:\s*true/.test(main), '渲染进程隔离');
ok('无 nodeIntegration 泄露', !/nodeIntegration:\s*true/.test(main), 'nodeIntegration 未开启');

// ---------- 7. 防「无限开窗」回归（曾导致进程暴涨、电脑卡死） ----------
ok('ready-to-show 只绑一次（防止建标签→重绘→再建标签的死循环）',
  /win\.once\('ready-to-show'/.test(main), '使用 win.once');

ok('页面弹窗已被拦截', /setWindowOpenHandler/.test(main), '标签视图与界面窗口都挂载');

ok('存在窗口安全网（非主窗口立即关闭）',
  /browser-window-created/.test(main) && /mainWin/.test(main), '只允许一个主窗口');

ok('标签数有硬上限', /MAX_TABS\s*=\s*\d+/.test(main), (main.match(/MAX_TABS\s*=\s*(\d+)/) || [])[1] + ' 个');

ok('弹窗风暴有频率限制', /POPUP_MAX_IN_WINDOW/.test(main) && /popupTimes/.test(main), '时间窗口内限次');

console.log(`\n===== 通过 ${pass} / ${pass + fail} =====`);
process.exit(fail ? 1 : 0);
