# zcode-mcp-instructions

把 MCP server 的 `instructions`（server 级提示词）注入模型上下文。ZCode 本体不读取这个字段（server 写了也白写），本插件在会话启动时对各 server 重新做一次握手收集，经 `additionalContext` 注入。

## 环境要求

- ZCode（桌面版或 CLI 形态均可）
- node 在 PATH（钩子脚本是 node 单文件；本机 `D:\code\env\node-v24.13.1-win-x64`）

## 用法

装好即生效，无需配置。插件收集**用户级**（`~/.zcode/cli/config.json` 的 `mcp.servers`，fallback `~/.agents/mcp.json`）与 **workspace 级**（`.zcode/config.json` / `zcode.json` / `.agents/mcp.json`，从会话目录向上到项目根）配置的 MCP server，插件自带的 server 不收集。同名 server 按 ZCode 官方优先级合并（用户级覆盖 workspace 级）。

验证：装好后新开会话，问模型「你上下文里的 MCP server instructions 有哪些」，能复述的 server 说明注入生效；没有 server 写 instructions 时钩子静默放行。

## 安装

插件市场 → 添加 → 粘贴本仓 `plugins/` 目录（本地开发市场）→ Personal → dev-zcode-harness-101 → zcode-mcp-instructions → Install。命令行等价：`zcode plugins marketplace add <本仓 plugins 目录>` → `zcode plugins install zcode-mcp-instructions@dev-zcode-harness-101`。装/改后需新开会话生效。

## 配置

无必填。可选环境变量（进 ZCode 进程环境才可见）：

- `ZCODE_MCP_INSTRUCTIONS_TIMEOUT_MS`：单个 server 的握手超时，默认 5000。慢启动型 server（如 npx 冷缓存）可调大
- `ZCODE_MCP_INSTRUCTIONS_DEBUG=1`：钩子向 stderr 打握手过程日志（排障用，日志见 `~/.zcode/cli/log/`）

## 限制

- 单次注入总长上限 24,000 字符（ZCode 端限制），超长截断并带显式标记
- 超时（默认 5 秒）或握手失败的 server 直接跳过，不影响其余 server 与会话启动
- 插件与 MCP server 是两条独立连接：stdio 型 server 会被多起一个进程实例（握手完即杀），有全局副作用的 server 需留意
- server 改了 instructions 后新会话才生效（每次会话启动重新握手，无缓存）

设计细节与取舍见 [docs/design/overview.md](docs/design/overview.md)。
