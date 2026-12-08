# zcode-workbench-bridge 设计总览

> 目标一页讲完。事实依据（钩子契约、无对外会话接口、automations 可外部写入、1308 识别口径）已经钉死在
> 「统一工作台」设计与交接文档里（`deepseek-harness-101/docs/workbench/设计与交接.md` §2），本文只记本插件的取舍。

## 目标

让 ZCode 桌面版会话在统一工作台里**可见**（忙闲）、**可寻址**（能用工作台的桌面占用/排队工具）、**可被唤醒**（额度中断自动续跑）。

## 非目标

- 不做额度检测：中断后会话就停了，没有钩子会再触发（这是事实层的硬约束，不是偷懒）。由中枢只读扫库识别。
- 不改 ZCode 的 MCP 连接机制，不自绘 UI。
- 不做本地状态缓存（无队列、无离线补投）。

## 工作原理

```
会话启动 → SessionStart 钩子 → node scripts/report.mjs session-start
   ├─ POST /api/report {host:zcode, sessionId, status:idle, workspacePath:cwd}
   ├─ GET  /api/poll?...&waitMs=0   （waitMs=0 = 立即返回，绝不在钩子里长轮询）
   └─ stdout {hookSpecificOutput:{hookEventName:"SessionStart", additionalContext:"<会话标识 + 待办通知>"}}
用户发消息 → UserPromptSubmit 钩子 → POST /api/report status=running → stdout {}
回合结束   → Stop 钩子            → POST /api/report status=idle    → stdout {}
模型要占桌面 → MCP 工具 workbench_*（插件自带 mcpServers，指向中枢 /mcp/agent?host=zcode）
额度恢复   → 中枢直接写 ZCode 的 automations 表（不经过本插件，故本插件无「唤醒」代码）
```

## 关键决策

- **D1 身份不写进 MCP 地址**：ZCode 的插件级 MCP 配置在加载期解析，`${CLAUDE_SESSION_ID}` 会抛
  `plugin variable requires a runtime session context`（bundle 核实 2026-12-08，`zcode.cjs` 的 `oA()`）。
  所以 MCP 地址只能是固定的 `?host=zcode`，身份交给两条路：①SessionStart 注入会话标识，模型调工具时用
  `session_id` 参数带上；②没带参数时中枢认「此刻唯一在跑的 ZCode 会话」。两条都不成立时工具返回一句可读的
  中文提示（列出候选会话），而不是瞎猜。
- **D2 钩子只在三处**：`SessionStart` / `UserPromptSubmit` / `Stop`。不挂 `PreToolUse`——每次工具调用多起一个
  node 进程的延迟不值得，忙闲到「回合」粒度够用了。
- **D3 SessionStart 拉通知用 `waitMs=0`**：中枢的 `/api/poll` 默认长轮询挂 25 秒，钩子里等不起；
  中枢为此支持 `waitMs` 参数（0 = 立即返回）。是中枢配合插件，而不是插件迁就中枢。
- **D4 中枢不在线就什么都不注入**：上报失败时不发 `additionalContext`——省得每个会话都带一段
  「你的会话标识是…」的废话；中枢起来后新会话自然就有了。
- **D5 失败一律静默**：任何异常都输出 `{}` 并以 0 退出（`onError: "allow"` 兜底），绝不阻塞会话启动；
  排障开 `ZCODE_WORKBENCH_DEBUG=1` 看 stderr。
- **D6 写完 stdout 主动退出**：钩子进程一旦残留句柄就会拖住会话启动；`process.stdout.write(cb → process.exit(0))`
  保证输出刷完即退，stdin 拿到数据后立刻 destroy。

## 实测记录（2026-12-08）

- 钩子契约从 `zcode.cjs` 读出：输入 payload 同时带 camelCase 与 snake_case（`sessionId`/`session_id`），
  平台会额外补 `agent_type`/`permission_mode`/`transcript_path`；输出支持
  `hookSpecificOutput.{PreToolUse,UserPromptSubmit,SessionStart,PostToolUse,PostToolUseFailure,PermissionRequest,Stop}.additionalContext`。
- `node test-report.mjs` 全绿（纯函数 4 项 + 真实子进程 5 项：SessionStart 注入、prompt/stop 上报、中枢不可达放行、无会话 id 放行）。
- 装进桌面版：`plugins list` 显示 `hooks: 3, mcp: plugin:zcode-workbench-bridge:workbench`。

## 边界与限制

- ZCode 只有钩子、没有心跳：会话长时间静默（模型在写代码）时不会刷新 `last_seen`，所以中枢对 ZCode 的判活窗口
  放宽到 30 分钟（DSH 是 90 秒）。
- **回合失败时没有 `Stop`**（真机发现 2026-12-08）：模型超时、被取消、出错收场的回合不会触发 Stop 钩子，
  本插件报不出「空闲」，中枢会一直挂着「干活中」。这不是插件能补的（七个钩子事件里没有「回合失败」），
  由中枢每 15 秒对照 ZCode 的逐回合记录核实并纠正；在那之前靠 30 分钟宽限兜底。
- 同一台机器同时跑多个 ZCode 会话时，模型若忘了带 `session_id`，工具会拒答并列出候选——这是有意的：
  瞎认人会导致「替别人排队」。
- 中枢没跑时插件完全静默（fail-open），但也就没有 MCP 工具可用。
