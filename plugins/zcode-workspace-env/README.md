# zcode-workspace-env

桌面版会话按 workspace 注入 `.env`：PreToolUse 钩子给每条 Bash 命令拼一行加载前缀（从当前目录向上找最近的 `.env`，已有值不覆盖），补齐桌面版与 CLI 形态的环境变量差异。

## 环境要求

- ZCode（桌面版或 CLI 形态；桌面版是本插件的主场景——CLI 形态原生已注入，装了幂等无害）
- node 在 PATH（钩子脚本是 node 单文件；本机 `D:\code\env\node-v24.13.1-win-x64`）

## 用法

workspace 根放 `.env`（`KEY=VALUE` 一行一个，`#` 注释）→ 会话里 Bash 命令自动获得其中变量。安装后无需任何配置。

## 安装

插件市场 → 添加 → 粘贴本仓 `plugins/` 目录（本地开发市场）→ Personal → dev-zcode-harness-101 → zcode-workspace-env → Install。命令行等价：`zcode plugins marketplace add <本仓 plugins 目录>` → `zcode plugins install zcode-workspace-env@dev-zcode-harness-101`。装/改后需新开会话生效。

## 配置

无（v0.1 零配置）。

## 验证

装好后新开会话，在含 `.env` 的 workspace 跑 `printenv <键名>`，应输出 `.env` 里的值。设计细节与验证清单见 [docs/design/overview.md](docs/design/overview.md)。
