# AI 友好浏览器

「Electron + AI 浏览器自动化抓取工具」，

> 当前版本 **1.2.0** ｜ 变更记录见 [CHANGELOG.md](./CHANGELOG.md)

---

## 一、它解决什么问题


```
① 数据抓取 → ② Raw→Source 清洗 → ③ 关键词提取 → ④ 建词条空壳 → ⑤ 打双向链接 → ⑥ 生成 index
   ↑ 本项目
```

抓取方案有三档：API 接口（企业内部系统，90% 走这条）、爬虫（有网页没 API 的老系统）、
**RPA/浏览器自动化（反爬严苛站点）**。本项目对准第三档：**基于 Electron 开发自己的浏览器，模拟真人操作而非发 HTTP 请求**。


**合规提醒**：请仅用于个人学习研究，遵守目标站点 robots.txt 与访问频率限制，不要抓取个人隐私数据。

---

## 二、功能总览

### 浏览能力
| 功能 | 说明 |
|---|---|
| 多标签页 | 每标签独立渲染进程，后台标签隐藏但可继续加载 |
| 快捷键 | `⌘T` 新建 / `⌘W` 关闭 / `⌘D` 收藏 / `⌘1~9` 切换 / `⌘L` 地址栏 |
| 历史 / 书签 / 下载 | 本地 JSON 存储，面板内可搜索、移除 |
| 反爬增强 | 隐藏 `navigator.webdriver`、UA 去 Electron 标识、批量随机延迟、**拟人化交互**（贝塞尔鼠标轨迹 + 可信点击 + 随机停顿） |

### 抓取与清洗（P0）
| 功能 | 说明 |
|---|---|
| 正文抽取 | Readability + Turndown，失败自动降级整页转换 |
| **Raw→Source 清洗** | 纯代码去噪：备案/许可证/版权/社交导流/导航链接行/重复行；**互动数据单独保留** |
| **AI 精炼** | 可选：按模板生成 `核心主题/关键要点/关键词标签/相关实体`，内嵌 `[[双向链接]]` |
| **批量抓取** | 网址列表模式 + 自动翻页模式（自动找「下一页」），串行 + 随机延迟 |
| **合规抓取** | 批量前查目标站 robots.txt（禁止即跳过）；429/503 退避重试一次；检测到验证码暂停并提示手动完成 |
| **抓取库** | `manifest.json` 记录每篇；**内容指纹去重与增量**（unchanged/updated/added）；生成 `index.md` 目录 |

### AI 能力（P1）
| 功能 | 说明 |
|---|---|
| 内置 Agent | ReAct 循环：思考 → 动作 → 观察，8 类动作，单步失败不中断 |
| **稳定选择器** | 快照输出 `role`/`name`/`cssPath`；支持「编号 / CSS 选择器 / role+name」三种定位 |
| **Agent 视觉模式** | 每步截图交给多模态模型，可处理纯图片/canvas 页面 |
| 图片多模态转写 | 抓取时把可见大图转成文字描述，原位替换 |
| 视频转写 | ffmpeg 抽音频 + ASR，输出**带时间戳**文字（需装 ffmpeg）；DashScope `qwen3-asr-flash` 只返回整段文字（无时间戳） |

### 对外接口
| 接口 | 用途 |
|---|---|
| **HTTP 工具接口** | `POST http://127.0.0.1:18765/api/action`，令牌校验，20 个动作 |
| **MCP 服务器** | `node src/main/mcp-server.js`，14 个工具，可被 Claude Code / Cursor 等直接调用 |
| **CDP 端口** | `9222`，Playwright / Puppeteer 可 `connectOverCDP` 接管 |

### 工程化（P2）
- 用量统计（对话/视觉/语音调用次数与 token）
- electron-builder 打包配置（`npm run dist`）
- 分层测试（无需启动浏览器的静态检查 + 单元测试）

---

## 三、快速开始

```bash
npm install
npm start
```

**首次使用**：打开右侧「🤖 AI 面板 → 设置」，填入 OpenAI 兼容接口地址与 API Key。

### 关键配置项

| 配置 | 说明 |
|---|---|
| 接口地址 / 模型 / API Key | 对话模型（任何 OpenAI 兼容接口） |
| 抓取时自动清洗 | 默认开。纯代码去噪，不消耗 token |
| 抓取时 AI 精炼 | 默认关。生成 source 页，**消耗 token** |
| 图片转写 | 默认关。需填视觉模型（如 `qwen-vl-plus`、`glm-4v-flash`） |
| 视频转写 | 默认关。需系统装 ffmpeg + ASR 接口。`asrModel` 填 `whisper-1` 走 OpenAI `/audio/transcriptions` 兼容接口；填 `qwen3-asr-flash` 等 `qwen*` 模型自动走 DashScope chat 通道 |
| 允许 eval | **默认关（高风险）**。开启后 HTTP 的 `eval` 动作才能在页面执行任意 JS |
| 遵守 robots.txt | 默认开（`respectRobots`）。批量抓取前检查目标站 robots.txt，禁止的 URL 直接跳过 |
| 拟人化交互 | 默认开（`humanize`）。贝塞尔鼠标轨迹 + 可信点击 + 随机停顿；设 `false` 退回 JS 直接点击 |

> macOS 装 ffmpeg：`brew install ffmpeg`

### 环境变量

| 变量 | 用途 |
|---|---|
| `AI_BROWSER_USER_DATA` | 覆盖配置目录（测试/多实例隔离） |
| `AI_BROWSER_HTTP` | MCP 服务器指向的 HTTP 接口地址（默认 `http://127.0.0.1:18765`） |
| `AI_BROWSER_TOKEN` | MCP 服务器使用的令牌（默认读 userData 的 `token.txt`） |

### 数据与隐私（提交到 git 前必看）


注意事项：
- 不要把 `config.json` / `token.txt` 手动复制进项目目录
- 用 `AI_BROWSER_USER_DATA` 指到项目目录时，确认该目录已被 gitignore
- 关闭应用请**正常退出**（⌘Q 或关闭窗口），强制结束进程可能导致 Cookie 未落盘、登录态丢失

---

## 四、目录结构

```
main.js                 主进程：窗口/多标签、抽取、Agent、HTTP 接口、IPC
preload.js              渲染进程白名单 API
src/
  index.html            界面骨架（5 个面板：AI助手/抓取/文库/历史/设置）
  renderer.js           界面交互
  style.css             样式
  main/
    clean.js            Raw→Source 清洗规则 + AI 精炼
    library.js          抓取库：manifest / 去重 / index.md
    batch.js            批量抓取编排（依赖注入，可离线单测）
    store.js            通用 JSON 存储（历史/书签/下载/用量）
    video.js            视频转写（ffmpeg + ASR）
    mcp-server.js       MCP stdio 服务器
tests/
  static-check.js       IPC/DOM/接口一致性静态检查（零浏览器）
  unit.test.js          单元测试（零浏览器）
scraped/                Raw 层产出（Markdown + manifest.json + index.md）
```

---

## 五、测试

**默认测试不需要启动浏览器**（避免占用资源）：

```bash
npm run check   # 静态一致性：IPC 通道、DOM id、HTTP action、MCP 工具对齐
npm test        # 单元测试：清洗规则、去重增量、批量编排、存储、视频模块
```

真实浏览器相关的能力（截图、多标签渲染、真实模型调用）需要启动应用人工验证：

```bash
npm start
```

建议的最小验证路径：
1. 打开任意文章页 → 点「📄 抓取本页」→ 看「文库」面板是否入库、`scraped/index.md` 是否生成
2. 同一页再抓一次 → 状态应显示「内容未变化」（增量去重）
3. 「抓取」面板 → 批量抓取粘贴 2 个网址 → 观察进度与结果
4. 新建/切换/关闭标签 → 确认页面正常渲染（不要只测接口，要看画面）
5. 若配置了模型 Key → 「AI 助手」下达任务，或勾选「视觉模式」

---

## 六、HTTP 接口速查

```bash
TOKEN=$(cat "$HOME/Library/Application Support/ai-browser/token.txt")
curl -X POST http://127.0.0.1:18765/api/action \
  -H "x-ai-token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"action":"navigate","url":"https://example.com"}'
```

| action | 参数 | 说明 |
|---|---|---|
| `snapshot` | — | 可交互元素快照（含 `role`/`selector`） |
| `navigate` | `url` | 打开网址 |
| `click` / `type` | `index` 或 `selector` 或 `role`+`name` | 点击 / 输入 |
| `scroll` / `wait` | `y` / `ms` | 滚动 / 等待 |
| `extract` | — | 抽取正文（不保存） |
| `save` / `scrape` | `name`, `clean`, `refine` | 抽取并入库 |
| `clean` | — | 只做清洗并预览 |
| `library` / `library:index` | — | 库清单 / 生成目录 |
| `batch` | `urls` 或 `followNext`, `maxPages` | 批量抓取 |
| `tabs` / `tab:new` / `tab:activate` / `tab:close` | `id`, `url` | 标签管理 |
| `info` | — | 当前页与标签概览 |
| `eval` | `script` | 在页面执行 JS。**默认关闭**，需在设置里勾选「允许 eval」 |
| `quit` | — | 优雅退出（Cookie 正常保存） |

---

## 七、已知限制

### 使用前提
- 视频转写需系统安装 ffmpeg（未安装时转写会报错提示）

### 能力边界
- `blob:` 视频无法抓取
- 元素编号（`index`）依赖最近一次快照，页面重排后请用「选择器」定位
- 抓取库用 JSON 文件存储，页面数上万时建议换 SQLite
- 反检测能力有限：做了基础特征隐藏（`navigator.webdriver`、UA 去 Electron 标识）和**拟人化交互**（贝塞尔鼠标轨迹、可信点击、随机停顿）；**不做**验证码破解 / 代理轮换 / 指纹随机化

### 合规抓取（默认开启）
- 批量抓取前检查目标站 `robots.txt`，禁止的 URL 跳过
- 被限流（HTTP 429 / 503）时退避（30 秒）后重试一次，仍被限流则停止
- 检测到验证码 → 暂停批量并提示用户手动完成

### 验证记录（2026-12-18）
- qwen3-vl-plus 图片描述（3 张图）
- qwen3-asr-flash 语音转写（34 秒语音）
- deepseek-chat 端到端 Agent（2 步 navigate → done）

---

许可：[MIT](./LICENSE)
