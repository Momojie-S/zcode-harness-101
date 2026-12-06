# zcode-mcp-instructions 设计总览

> 目标一页讲完；真正的分叉决策只记这里不拆 ADR（后续出现再升格）。

## 目标

MCP server 在 initialize 握手时可以声明 `instructions`（server 级提示词）。ZCode 本体**不读取**这个字段（bundle 核实 2026-12-06，证据见下），server 写了等于白写。本插件在会话启动时自行与各 server 握手收集 instructions，拼成一段文本经 `additionalContext` 注入模型上下文。

### ZCode 不读 instructions 的证据（zcode.cjs 打包文件搜索）

1. 打包的 MCP SDK 把 instructions 存进 `Client._instructions` 并提供 `getInstructions()`——但全文件该方法只有定义、**零调用**
2. Claude Code 用来拼接提示词的字符串 `MCP server instructions` / `serverInstructions` 在 zcode.cjs **零命中**
3. ZCode 组 system prompt 的段落类型清单（attachment 类型数组，40 类）里**没有** MCP instructions 类目

## 非目标

- 不替代 ZCode 自有的 MCP 连接（工具调用照走主程序连接；本插件只补 instructions 一项）
- 不收集插件携带的 MCP server（v1 范围决策 D1）
- 不做握手结果缓存（v1 决策 D2，见「未来工作」）
- 不解析/改写 instructions 内容，纯透传

## 工作原理

```
会话启动(startup/resume/clear/compact) → ZCode 触发 SessionStart(钩子省略 matcher = 四来源全接)
  → node scripts/inject-mcp-instructions.mjs,stdin 收 { cwd, source, ... }
  → 收集配置:用户级 ~/.zcode/cli/config.json(mcp.servers,fallback ~/.agents/mcp.json)
            + workspace 级从 cwd 向上逐层(.zcode/config.json → zcode.json → .agents/mcp.json 同层 fallback,遇 .git 封底)
  → 同名合并(user 覆盖 workspace;workspace 内近层覆盖远层) + 字段规范化(遗留字段迁移)
  → 并发握手每个 server(手写 JSON-RPC initialize,单 server 5s 超时):
      stdio: spawn 起进程、写 initialize、按行读 stdout 找 id=1 响应、取 result.instructions、杀进程树
      http/sse: POST initialize(JSON 或 SSE 响应都解析)、取 result.instructions
  → 有 instructions 的拼成「说明头 + ## server 名 + 内容」(按名排序,总长自截断 24000)
  → stdout {hookSpecificOutput:{hookEventName:"SessionStart", additionalContext:...}}
  → ZCode 把 additionalContext 持久化为模型可见、UI 隐藏的 system reminder
  → 无 server/全部无 instructions/任何失败:stdout {} 静默放行
```

压缩后不丢：SessionStart 的 compact 来源会重跑钩子，重新握手再注入。

## 关键决策

- **D1 v1 只收用户级 + workspace 级**：插件携带的 server（documents/image-search 等官方插件捆绑的）不收集——官方插件基本不写 instructions，而收集要扫全部已装插件的 cache 目录，成本高收益低，还会拖慢会话启动。将来要扩再做。
- **D2 不做握手缓存**：每次 SessionStart（含 resume/compact）都重新握手。代价是每次启动多 1~5 秒（取决于最慢的 server）；换来 instructions 始终新鲜、实现零状态。缓存（按配置 hash 键 + TTL）记入未来工作。
- **D3 手写 JSON-RPC，不引 MCP SDK**：握手只差一条 initialize 请求，node 内建 spawn/fetch 就够，插件目录保持零依赖（不背 node_modules）。SSE 形态响应按 `data:` 行兜底解析。
- **D4 windows spawn 走 shell:true + 自拼命令行**：`npx` 等命令在 windows 是 `.cmd`，node 出于安全不允许无 shell 直接 spawn（CVE-2024-27980 后）。引号策略两轮迭代后定型：**只对 cmd 真会解析坏的字符加双引号**（空格/引号/圆括号/`&|<>^`）——第一版「安全集之外全加」把 `=`、`/`、`@` 也包了，引号经 `npx.cmd` 批处理转发链被重组，把 `--browserUrl=... --flag2 --flag3` 三个参数吸成一个（server 报 not valid URL，实测踩过）；无引号圆括号则会让 cmd 解析崩掉（`node -e setTimeout(()=>{},60000)` 裸拼 exit 1，单测盯着）。杀进程树用 `taskkill /T`（shell 链下直接 kill 只杀得到 shell）。unix 走原生 spawn（execvp 搜 PATH）+ SIGKILL。
- **D5 失败静默跳过**：单 server 超时/起不来/无 instructions 都不进注入、不报错（`onError: allow` + 脚本全路径兜底输出 `{}`），绝不阻塞会话启动。排障开 `ZCODE_MCP_INSTRUCTIONS_DEBUG=1` 看 stderr（进 `~/.zcode/cli/log/`）。
- **D6 与 ZCode 自有连接并存**：钩子与 server 之间是独立的第二条连接，拿到 instructions 即杀进程。stdio 型 server 会被同时起两个实例（ZCode 一个、钩子一个）；纯读型 server 无影响，有全局副作用的 server 需留意（边界项）。
- **D7 注入 JSON 而非裸 stdout**：ZCode 对裸 stdout 不注入（bundle 核实，与 Claude Code 不同）；输出 schema 严格（多余键校验失败），只发 `hookSpecificOutput.additionalContext` 公认字段；单条上限 24,000 字符（ZCode 端 `boc=24e3`）先自截断加显式标记。

## 实测记录（2026-12-06，本机）

- momoyu-soul（http 型，`http://127.0.0.1:21011/mcp/agent`）：握手成功，**instructions 真实拿到并注入**——即 ZCode 本体收下但丢弃的那份内容
- chrome-devtools（stdio 型，`cmd /c npx -y chrome-devtools-mcp@1.14.0`）：握手 3~4 秒完成（npx 解析链 + 起进程 + 连 CDP 的启动开销），instructions 为 null（该 server 未写）——链路修复（D4 引号策略第二版）后实测，v0.1.1
- workspace 级作用域真实探针：临时目录 `.zcode/config.json` 配 workspace 级 server，钩子以该目录为 cwd 收集成功，与用户级 server 并存注入

## 边界与限制

- 单次注入总长 24,000 字符；多 server 超长时尾部 server 进不了上下文（有显式标记）
- 握手超时默认 5 秒/server（`ZCODE_MCP_INSTRUCTIONS_TIMEOUT_MS` 可调），npx 冷缓存可能超时跳过，下个会话 npm 缓存热了能赶上
- fetch 不走系统代理（node undici 默认行为）：需要代理才能通的远程 http 型 server 收集不到；本机/局域网型不受影响
- workspace 向上搜索无 git 仓库时读到文件系统根，可能路过 home 层读进 `~/.agents/mcp.json`（与用户级 fallback 同文件，合并幂等，无实际危害）
- 钩子解释器依赖 node 在 PATH（同本仓其他插件）

## 未来工作

- 握手结果缓存：按「server 名 + 配置摘要」键存插件数据目录，TTL 内直接用——把启动开销降到只发生在配置变化时
- 收集插件携带的 server（D1 扩展）
- 黑名单/白名单：按 server 名跳过不想要的注入

## 验证状态

已过（本机，无需装插件）：
- 单元测试 + mock 冒烟 20 项（`node test-mcp-instructions.mjs`）：normalize/merge/配置收集（作用域、fallback、逐层、封底）/拼接截断/JSON-RPC 与 SSE 解析/stdio 真握手/http JSON 与 SSE 真握手/失败不抛/端到端注入/同名覆盖/放行路径

已过（2026-12-06 真实环境 smoke）：
- 用本机真实配置模拟钩子调用：momoyu-soul 的 instructions 注入成功（见「实测记录」）

待验证（装机后）：
- 桌面版新会话端到端：装好后模型能复述 momoyu-soul 的 instructions
