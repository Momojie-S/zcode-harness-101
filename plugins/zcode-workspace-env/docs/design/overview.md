# zcode-workspace-env 设计总览

> 目标一页讲完；真正的分叉决策只记这里不拆 ADR（后续出现再升格）。

## 目标

ZCode **桌面版**会话里，Bash 工具的命令自动获得 workspace `.env` 里的环境变量——对齐 CLI/headless 形态的原生行为（从 cwd 向上找最近 `.env`，进程已有值优先），让同一份 `.env` 在两种形态下都生效。

## 非目标

- 不处理 MCP server 的 env（那是 `.zcode/config.json` → `mcp.servers.*.env` 的原生能力）
- 不做加密 vault / 远程 secrets（ZCode CLI 内嵌 dotenvx 的 vault 能力不复制，自家 `.env` 是明文简单键值）
- 不改变 CLI 形态的原生注入——插件在 CLI 形态装上也无害（幂等：loader 不覆盖已有值，原生已注入的变量 loader 会跳过）

## 工作原理

```
模型发 Bash 调用 → ZCode 触发 PreToolUse(matcher: Bash)
  → node scripts/inject-env.mjs,stdin 收 {toolName|tool_name, toolInput|tool_input:{command,...}}
  → 生成 loader 行(见下) 拼在原命令之前:loader + "\n" + 原命令(原命令零改动、零转义)
  → stdout {hookSpecificOutput:{hookEventName:"PreToolUse", updatedInput:{...toolInput, command:改写后}}}
  → ZCode 用 updatedInput 替换原工具输入并执行
```

loader（单行 bash，见 `scripts/inject-env.mjs` 的 `LOADER`）：定义并立即调用 `__zwse` 函数——从 `$PWD` 向上找最近的 `.env`，逐行 `KEY=VALUE` 解析，键名合法（首字符字母/下划线，其余字母数字/下划线）且当前未设置才 `export`；找不到 `.env` 直接返回。

## 关键决策

- **D1 拼接而非包裹**：loader 独占首行 + 原命令原样换行在后，不做引号包裹/eval——任意多行、heredoc、特殊字符命令都零风险。
- **D2 已有值优先**：`[ -v "$k" ] || export`——对齐 ZCode 原生 dotenv 的 `override:false` 语义；CLI 形态装了不冲突，agent 自己 export 过的值也不被覆盖。
- **D3 向上找最近 `.env`**：对齐原生 `findDotenv`——agent cd 进子目录仍生效；副作用一致：父目录的 `.env` 也会命中（与 CLI 形态行为相同，不是本插件引入的差异）。
- **D4 node 单文件**：stdin/stdout JSON 处理简单，本机 PATH 有 node；不依赖 ZCode 内部路径。代价：目标机器需要 node（环境要求写明；真受限再出 pwsh 版）。
- **D5 契约实证兜底**：钩子 stdin 的字段拼法（camelCase/snake_case）已在 ZCode 程序包里核对为两种都兼容，但**真实载荷没见过**——脚本把收到的 stdin 原文落 `%TEMP%\zcode-workspace-env-last-payload.json`，首次安装实测若有出入照日志改解析。（2026-11-16 闭合：真实载荷两种拼法**并存双写**，现有解析正确，无需改。）
- **D6 失败即放行**：`onError: allow` + 脚本内部任何异常都输出 `{}`——钩子挂了只退回「无注入」的原生行为，绝不阻断命令。

## 边界与限制

- `.env` 解析是简化版：`KEY=VALUE` 直取、`#` 注释行跳过、**值不做引号剥离/变量展开**（与 dotenvx 有差距；自家文件都是无引号简单值，够用）
- 只挂 Bash 工具；每次 Bash 调用都会跑一遍钩子（node 冷启 ~50ms，量级可忽略）
- Windows 家族路径：loader 用 `$PWD`/`dirname`，Git Bash 语义下工作正常（已实测）；其他平台未测

## 验证状态

已过（本机，无需装插件）：
- 单元测试 6 项（`node test-inject.mjs`）：改写/放行/字段拼法/多行保留/坏输入
- loader 真实 bash 冒烟：子目录向上命中 `.env`、已有值不覆盖、非法键名（`BAD-KEY`、`1ALSO_BAD`、带空格）静默跳过

已过（2026-11-16 装机实测，CLI 形态 headless）：
1. 安装走 CLI 即可（不必 UI）：`node <捆绑 zcode.cjs> plugins marketplace add <本仓 plugins 目录>` + `plugins install zcode-workspace-env@dev-zcode-harness-101`，装后 `[enabled]`、hooks 1
2. 钩子触发与真实载荷（D5 闭合）：载荷字段 camelCase/snake_case 并存双写，现有解析正确
3. 改写路径端到端：会话内 `declare -F __zwse` 探到 loader 函数（原生注入只能设变量、定义不了函数）——`updatedInput` 确被 ZCode 采纳执行
4. CLI 形态幂等：原生注入与 loader 并存，命令正常执行不冲突
5. 注意：已开的会话**不热加载**插件钩子，装/改插件后要新开会话才生效

待验证（桌面版主场景）：
- 桌面版**新开**会话，在含 `.env` 的 workspace 跑 `printenv <键名>`，确认注入生效
