# Changelog

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)：`MAJOR.MINOR.PATCH`

## [1.2.1] - 2026-12-18

### 修复
- `readBodyLimited` 读流异常时 cancel，避免连接悬挂
- `stripSensitiveHeaders` 改模式匹配（覆盖 `x-*-key/token/auth/secret`）
- `buildDownloadHeaders` 相对 URL 先按页面地址解析再判同源
- `wavDurationSec` 改 async，只读 4KB 头 + stat（不再 `readFileSync` 阻塞主进程）

## [1.2.0] - 2026-12-18

### 新增

- **DashScope ASR 通道**：`asrModel` 填 `qwen*`（如 `qwen3-asr-flash`）自动走 DashScope chat/completions（`input_audio`）
- **WAV 时长兜底**：ASR 不返回时间戳时，从 WAV 头计算时长
- **合规抓取**（默认开启）：
  - 批量抓取前检查目标站 `robots.txt`（新增 `src/main/robots.js`）
  - HTTP 429 / 503 退避 30 秒，重试一次，仍被限流则停止
  - 验证码检测 → 暂停批量并提示用户手动完成
  - 新增配置 `respectRobots`（默认 `true`）
- **拟人化交互**（`humanize`，默认开启）：
  - 贝塞尔鼠标轨迹
  - `sendInputEvent` 可信点击（替代 JS 合成事件）
  - 随机停顿 / 页面停留
  - UA 语言头一致性（zh-CN）
- 真实服务验证：qwen3-vl-plus 图片描述 / qwen3-asr-flash 语音转写 / deepseek-chat 端到端 Agent

### 修复

- 安全：undici 缺失时 `pinnedFetch` 改为拒绝请求（不再静默降级为无 DNS 固定的普通 fetch）
- 安全：补全内网保留段（192.0.0.0/24、198.18.0.0/15、240.0.0.0/4、ff00::/8、2001:db8::/32 等）
- `lookup` 按 `dns.lookup` 契约回传（`options.all` → 数组）
- hostname 去尾点（`localhost.`）
- 3xx 响应体及时 `cancel`，避免连接池泄漏
- ASR 音频 30MB 上限
- `wavDurationSec` 读 fmt 块加边界检查
- ASR 响应体读取阶段超时映射

### 文档

- README：「已知限制」重排为 使用前提 / 能力边界 / 合规抓取 / 验证记录
- README：动作数 18 → 20（补 `eval`、`quit`）；补 `allowEval` 默认关闭说明
- AGENT使用说明：补 `eval`

## [1.1.0] - 2026-12-07

首个公开版本。

- Electron 多标签浏览器，页面正文抽取为 Markdown（Readability + Turndown）
- Raw→Source 清洗、AI 精炼、批量抓取、内容指纹去重、抓取库索引
- 内置 ReAct Agent + 视觉模式，稳定选择器（role/name/selector）
- HTTP 工具接口（127.0.0.1:18765 + 令牌）、MCP 服务器、CDP 9222
- 安全加固：SSRF 防护（IPv4/IPv6/内网/DNS 固定）、Cookie 同源限制、令牌常量时间比较、eval 默认关闭、ffmpeg 超时
- 分层测试：静态检查 + 单元测试（无需启动浏览器）
