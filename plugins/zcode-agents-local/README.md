# zcode-agents-local

会话启动时把 workspace 的 `AGENTS.local.md`（个人指令，gitignore 不提交）注入模型上下文：SessionStart 钩子读文件、经 `additionalContext` 注入，补齐 ZCode 原生不加载该文件的缺口（原生只认 `AGENTS.md`）。

## 环境要求

- ZCode（桌面版或 CLI 形态均可，钩子在两种形态下行为一致）
- node 在 PATH（钩子脚本是 node 单文件；本机 `D:\code\env\node-v24.13.1-win-x64`）

## 用法

workspace 放 `AGENTS.local.md`（个人指令，建议加进 `.gitignore`）→ 新开会话自动生效，安装后无需任何配置。从会话工作目录向上找（到含 `.git` 的项目根为止），会话开在子目录也能命中。

## 安装

插件市场 → 添加 → 粘贴本仓 `plugins/` 目录（本地开发市场）→ Personal → dev-zcode-harness-101 → zcode-agents-local → Install。命令行等价：`zcode plugins marketplace add <本仓 plugins 目录>` → `zcode plugins install zcode-agents-local@dev-zcode-harness-101`。装/改后需新开会话生效。

## 配置

无（v0.1 零配置）。

## 验证

装好后新开会话，问模型「AGENTS.local.md 里写了什么」，应能复述文件内容；无该文件的 workspace 里钩子静默放行（日志无报错）。设计细节与取舍见 [docs/design/overview.md](docs/design/overview.md)。
