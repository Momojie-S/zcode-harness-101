# zcode-agents-local 设计总览

> 目标一页讲完；真正的分叉决策只记这里不拆 ADR（后续出现再升格）。

## 目标

workspace 的 `AGENTS.local.md`（个人指令，gitignore 不提交）在会话启动时自动进入模型上下文——补齐 ZCode 原生不加载该文件的缺口：原生指令加载器只认 `~/.zcode/AGENTS.md` 与 workspace 的 `AGENTS.md`（bundle 核实：候选名单就是 `["AGENTS.md"]`，`AGENTS.local` 零命中）。

## 非目标

- 不做会话中逐轮刷新（文件改了要新会话或 /clear 才生效——对齐 AGENTS.md 一次加载语义）
- 不支持多文件/通配/自定义文件名（单文件 `AGENTS.local.md`，v0.1 够用）
- 不兼容 `CLAUDE.local.md` 等别名（ZCode 指令体系只有 AGENTS.md，连 CLAUDE.md 都没有）
- 不改变 CLI/桌面任何形态的原生加载行为

## 工作原理

```
会话启动(startup/resume/clear/compact) → ZCode 触发 SessionStart(钩子省略 matcher = 四来源全接)
  → node scripts/inject-agents-local.mjs,stdin 收 { cwd, source, ... }
  → 从 cwd 向上逐级找 AGENTS.local.md(遇含 .git 的项目根或文件系统根停止)
  → 找到且非空:stdout {hookSpecificOutput:{hookEventName:"SessionStart", additionalContext:"说明头+文件内容"}}
  → ZCode 把 additionalContext 持久化为模型可见、UI 隐藏的 system reminder,首轮模型调用前进上下文
  → 文件不存在/空/读失败:stdout {} 静默放行
```

## 关键决策

- **D1 SessionStart 而非 UserPromptSubmit**：会话级指令注入一次即可；UserPromptSubmit 逐轮触发，重复注入烧 token，且该事件还有拦截 prompt 的能力（`preventContinuation`），风险面大。SessionStart 在首轮、首次模型调用前注入，正合「指令」语义。
- **D2 省略 matcher（四来源全接）**：startup/clear/compact 后都（重新）注入；resume 时 ZCode 端有内容去重（与最近一条 hook_context 相同则 `skipped_duplicate`），不会重复。只接 startup 的话 /clear 或 compact 之后指令会丢。
- **D3 additionalContext JSON，而非裸 stdout**：ZCode 对裸 stdout 不注入（bundle 核实：不以 `{` 开头的 stdout 在 exit 0 时被静默丢弃，与 Claude Code 的 SessionStart 裸 stdout 注入不同）；输出 schema 严格（多余键校验失败），只发公认字段。
- **D4 向上搜索 + `.git` 封底**：对齐原生 AGENTS.md「从 cwd 向上到项目根」的语义，会话开在子目录也生效；`.git` 目录作项目根标志，越过根不再外溢。
- **D5 24,000 字符自截断**：ZCode 对单条 additionalContext 超长会静默截断加 `...`（尾部丢失无提示）；脚本先自行截断并附显式标记，提示去读原文件。
- **D6 失败即放行**：`onError: allow` + 脚本内部任何异常都输出 `{}`——钩子挂了只退回「无注入」的原生行为，绝不影响会话启动。与 zcode-workspace-env 不同，本钩子不做 stdin 原文落盘兜底：契约更简单（只需 cwd），排障走 `~/.zcode/cli/log/` 的钩子执行记录。

## 边界与限制

- 单条注入上限 24,000 字符（ZCode 端限制）；超长文件尾部进不了上下文，上下文里只有显式标记提示
- 会话中修改 `AGENTS.local.md` 不刷新，需新会话或 /clear（D2 的代价）
- 只透传文件内容，不做解析/分段；BOM 去除、CRLF 归一为 LF 后注入
- 钩子解释器依赖 node 在 PATH（同 zcode-workspace-env）

## 验证状态

已过（本机，无需装插件）：
- 单元测试 9 项（`node test-agents-local.mjs`）：放行（空 stdin/坏 JSON/无文件/空白文件）、命中注入、子目录向上、cwd 回落、超长截断、BOM-CRLF、脚本入口端到端

待验证（装机）：
- CLI 装机 `[enabled]` → 桌面版**新开**会话（本仓有真实 AGENTS.local.md），确认模型收到文件内容；日志 `~/.zcode/cli/log/` 有 SessionStart 钩子 fired 记录
- 反例：无 AGENTS.local.md 的 workspace 新开会话，无注入、日志无报错
