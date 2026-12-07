# -*- coding: utf-8 -*-
"""
外部 AI / 脚本驱动「AI 友好浏览器」的最小示例（仅用 Python 标准库）。

原理：浏览器主进程在本机 18765 端口开放了工具接口，
任何程序（包括另一个 Agent）都能像视频演示那样"看页面 → 点按钮 → 输入 → 抓取保存"。

使用前：
1. 先 npm start 启动浏览器
2. 在应用「设置」里复制接口令牌，填到下面 TOKEN
3. python3.11 ai_agent_demo.py
"""
import json
import urllib.request

BASE = "http://127.0.0.1:18765"
TOKEN = "把设置页里的令牌粘贴到这里"


def call(action: str, **params):
    """调用浏览器工具：snapshot / navigate / click / type / scroll / scrape / info"""
    body = json.dumps({"action": action, **params}).encode("utf-8")
    req = urllib.request.Request(
        f"{BASE}/api/action",
        data=body,
        headers={"Content-Type": "application/json", "x-ai-token": TOKEN},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    # 1. 打开一个网页（真实浏览器渲染，带着你的登录态）
    print(call("navigate", url="https://example.com"))

    # 2. 看页面快照：拿到带编号的可交互元素清单（喂给大模型就可实现 Agent 操作）
    snap = call("snapshot")
    print("标题：", snap["title"])
    print("地址：", snap["url"])
    print("前 10 个可交互元素：")
    for line in snap["elements"][:10]:
        print(" ", line)

    # 3. 点击某个编号元素（编号来自上一步快照）
    # print(call("click", index=0))

    # 4. 在编号为 1 的输入框打字并回车
    # print(call("type", index=1, text="LLM Wiki", key="Enter"))

    # 5. 滚动、抽取正文并保存成 Markdown（自动写入应用的 scraped/ 目录）
    print(call("scroll", y=600))
    saved = call("scrape", name="示例页面")
    print("已保存：", saved["path"])


if __name__ == "__main__":
    main()
