# zcode-harness-101

个人 ZCode（智谱官方 harness）插件开发集。插件以普通目录存放在 `plugins/` 下，本地开发市场安装；发布时再拆独立仓。

## 插件目录

| 插件 | 路径 | 作用 |
|------|------|------|
| zcode-workspace-env（可用：2026-11-16 CLI+桌面版装机实测通过） | `plugins/zcode-workspace-env` | 桌面版会话按 workspace 注入 `.env`：PreToolUse 钩子改写 Bash 命令补加载前缀，补齐桌面版与 CLI 形态的环境变量差异 |
| zcode-agents-local（可用：2026-11-19 桌面版装机实测通过） | `plugins/zcode-agents-local` | 会话启动时把 workspace 的 `AGENTS.local.md`（个人指令，gitignore 不提交）注入模型上下文：SessionStart 钩子读文件经 `additionalContext` 注入，补齐原生不加载该文件的缺口 |
| zcode-mcp-instructions（可用：2026-12-06 桌面版装机实测通过） | `plugins/zcode-mcp-instructions` | 会话启动时与用户级/workspace 级的 MCP server 握手，收集 ZCode 本体不读取的 `instructions` 字段（server 级提示词）经 `additionalContext` 注入，补齐 server 写了白写的缺口 |

## 私有插件 / 第三方

| 插件 | 路径 | 作用 |
|------|------|------|
| zcode-workbench-bridge（0.2.9：2026-12-09 装上桌面版；登记/排队带预计时长，发消息时也拉待办通知） | `plugins/private/zcode-workbench-bridge`（子模块；源码在私有仓 `Momojie-S/zcode-workbench-bridge`） | 把 ZCode 桌面版会话接进本机「统一工作台」（`127.0.0.1:21012`）：四个钩子上报忙闲，会话启动和发消息时拉待办通知，并由插件自己提供工作台工具（自带的本地工具层加一个调用前钩子，会话标识由插件带上，模型不用填；会话不再直连中枢的 MCP）。登记或排队后自动续心跳，直到释放。额度中断（1308）的自动续跑由中枢侧写 `automations` 表完成，不经过本插件 |

私有插件同样走本地开发市场安装（`marketplace.json` 里已登记，`source` 指向 `./private/<插件>`）。

## 使用心得笔记

（暂无——`docs/official-usage/` 待首篇；调研笔记在 `docs/research/`）
