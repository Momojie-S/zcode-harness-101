# zcode-workbench-bridge

**一句话作用**：把 ZCode 桌面版会话接进本机「统一工作台」（`agent-workbench`，`127.0.0.1:21012`）——用钩子上报会话忙闲、会话启动时拉取待办通知并注入自己的会话标识，同时带上工作台的 MCP 工具（登记桌面占用 / 排队 / 查全局状态）。

## 环境要求

- ZCode 桌面版（实测 **3.15.3 / 打包 CLI 0.18.3**，2026-12-08）
- 本机 `agent-workbench` 中枢在跑：计划任务 `agent-workbench AutoStart` 常驻 `127.0.0.1:21012`（没跑时插件自动 fail-open，不影响会话）
- 钩子解释器：`node` 在 PATH（同本仓其他插件）

## 用法

装好即可，无需任何操作：

- **会话启动**（新会话 / 恢复 / 清空 / 压缩）：上报一次 `idle`，并把自己的会话标识与「待办通知」经 `additionalContext` 注进上下文。
- **你发消息**：上报 `running`——看板立刻能看到这个会话在干活。
- **回合结束**：上报 `idle`。
- 模型要占用桌面时调用 `workbench_claim_desktop` / `workbench_queue` / `workbench_release` / `workbench_status`（工具由本插件自带的 MCP server 提供）。

额度中断（1308）**不在钩子里识别**：中断之后会话就停了，没有钩子会再触发。改由中枢只读扫 `tasks-index.sqlite` 识别，并在额度恢复时刻往 `automations` 表写一条一次性任务让桌面版自己续跑（机制见中枢仓库 `src/zcode.ts`）。

## 安装

本仓是本地开发市场（`dev-zcode-harness-101`，目录 `D:\code\workspace\zcode-harness-101\plugins`）：

```powershell
$exe = 'D:\code\softwares\ZCode\ZCode.exe'
$cli = 'D:\code\softwares\ZCode\resources\glm\zcode.cjs'
$env:ELECTRON_RUN_AS_NODE = '1'
& $exe $cli plugins marketplace update dev-zcode-harness-101
& $exe $cli plugins install zcode-workbench-bridge@dev-zcode-harness-101
& $exe $cli plugins list    # 应看到 zcode-workbench-bridge ... [enabled]，hooks: 3, mcp: plugin:zcode-workbench-bridge:workbench
$env:ELECTRON_RUN_AS_NODE = $null
```

装完 `/ plugins disable`、`/ plugins enable` 或在插件面板里开关；**新会话**才会加载钩子。

## 配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `ZCODE_WORKBENCH_ENDPOINT` | `http://127.0.0.1:21012` | 中枢地址（改端口时设它） |
| `ZCODE_WORKBENCH_TIMEOUT_MS` | `2500` | 单次请求超时；中枢慢时钩子也不会拖住会话启动 |
| `ZCODE_WORKBENCH_DEBUG` | 未设置 | 设 `1` 时把排障信息写 stderr（进 `~/.zcode/cli/log/`） |

MCP 地址写在 `.zcode-plugin/plugin.json` 的 `mcpServers` 里：`http://127.0.0.1:21012/mcp/agent?host=zcode`。**地址里不带会话 id 是刻意的**（插件级 MCP 配置在加载期解析，`${CLAUDE_SESSION_ID}` 会直接报错），身份靠钩子注入的会话标识 + 中枢侧解析。

## 验证

```powershell
node test-report.mjs        # 冒烟：纯函数 + 真实子进程跑钩子脚本（假中枢）
```

真机验证要点：新开一个 ZCode 会话 → 看板 `http://127.0.0.1:21012/` 上出现该会话（`ZCODE` 列）→ 发一条消息，状态变「干活中」→ 回合结束变「空闲」；问模型「你的工作台会话标识是什么」应能答出。

设计取舍与踩坑记录见 [docs/design/overview.md](docs/design/overview.md)。
