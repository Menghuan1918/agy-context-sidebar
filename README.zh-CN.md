# agy-context-sidebar

[English](README.md) · MIT

Antigravity Desktop 的本地只读侧栏：显示当前对话的上下文占用、缓存命中率、累计 Token 趋势、分模型用量与估算费用。

## 安装
```bash
git clone https://github.com/Menghuan1918/agy-context-sidebar ~/.gemini/config/plugins/agy-context-sidebar
```
重启 Antigravity Desktop，打开 **Context** 侧栏。需要 Node.js ≥ 20。

## 隐私
仅读取 `~/.gemini/antigravity/brain` 下的对话记录（可用 `AGY_HOME` 覆盖），服务只监听 `127.0.0.1`，不向外发送任何数据。

## 配置
- `AGY_HOME`：Antigravity 数据目录
- `ANTIGRAVITY_SIDECAR_WEB_PORT`：端口（由宿主设置，默认 5173）
- 模型价格见 `sidecars/context-panel/pricing-catalog.json`，可自行修改。

## 致谢
灵感来自 [antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor)（GPL-3.0），本项目不包含其代码。

## 许可
[MIT](LICENSE)
