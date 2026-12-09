# zcode-workbench-bridge

**一句话作用**：把 ZCode 桌面版会话接进本机「统一工作台」（`agent-workbench`，`127.0.0.1:21012`）——用钩子上报会话忙闲、会话启动时拉取待办通知，并由**插件自己**向会话提供工作台工具（登记桌面占用 / 排队 / 查全局状态）。模型调用工具时不用填会话标识，插件在内部带上。

本机专用、私有插件，不发布。

## 环境要求

- ZCode 桌面版（实测 **3.15.3 / 打包 CLI 0.18.3**，2026-12-08）
- 本机 `agent-workbench` 中枢在跑：计划任务 `agent-workbench AutoStart` 常驻 `127.0.0.1:21012`（没跑时插件自动 fail-open，不影响会话）
- `node` 在 PATH：既跑钩子脚本，也跑工具层脚本（同本仓其他插件）

## 用法

装好即可，无需任何操作：

- **会话启动**（新会话 / 恢复 / 清空 / 压缩）：上报一次 `idle`，并把「用桌面前先登记」的使用规矩和待办通知经 `additionalContext` 注进上下文。
- **你发消息**：上报 `running`——看板立刻能看到这个会话在干活。
- **回合结束**：上报 `idle`。
- **模型调用工作台工具**（`workbench_claim_desktop` / `workbench_queue` / `workbench_release` / `workbench_status` / `workbench_cancel`）：每次调用之前，插件的调用前钩子会把当前会话的标识塞进参数。模型看不到也不用填。
- **登记要报预计时长**（`workbench_claim_desktop` 的 `minutes` 参数，默认 30 分钟，最长 4 小时）。同一会话再登记一次就是延长，重新计时。到点工作台会发一条提醒；不延长也不释放，宽限 45 分钟后占用自动收回给排队的人。
- **会话没了就立刻结束占用**：占着桌面的会话如果被归档或删除，中枢每 15 秒的扫描会发现并结束占用，不用等心跳超时。
- **排队放行**：桌面空出来后工作台自动放行队首，并给它默认 30 分钟，它也可以自己再报更长的时长。
- **确认弹窗**：五个工作台工具在任何模式下都不弹确认（人类老莫 2026-12-08 定的）。ZCode 默认对这类工具一律要人点确认，插件用调用前钩子替它们放行——它们只改本机工作台里的登记，不碰文件、不执行命令、不出本机。

额度中断（1308）**不在钩子里识别**：中断之后会话就停了，没有钩子会再触发。改由中枢只读扫 `tasks-index.sqlite` 识别，并在额度恢复时刻往 `automations` 表写一条一次性任务让桌面版自己续跑（机制见中枢仓库 `src/zcode.ts`）。

## 工具是怎么提供的

会话**不再直连**中枢的 MCP。原因是 ZCode 插件级的 MCP 配置在加载期解析，地址里写不进「本次会话」的标识（`${CLAUDE_SESSION_ID}` 直接报错），中枢只能猜调用者是谁——几个会话同时在跑就认不出。现在的做法是两件套：

1. **工具层**：插件清单 `mcpServers.workbench` 指向插件自带的本地脚本 `scripts/workbench-tools.mjs`（`type: stdio`）。每个会话各起一个，它列出五个工具，并用普通 HTTP 调中枢的 `POST /api/tool`。
2. **调用前钩子**：`scripts/inject-session.mjs`（`PreToolUse`，只匹配五个工作台工具）。工具层启动时拿不到会话标识，而这个钩子拿得到，它把标识塞进这次调用的参数，工具层再带给中枢。

工具的定义（名字、说明、参数）和 DSH 插件里的保持一字不差。参数里不出现 `session_id`，也不写 `additionalProperties: false`——钩子塞进来的字段要能通过 ZCode 的参数校验。

工具层还负责**续占用心跳**：ZCode 只在钩子触发时才向中枢报到，一个长回合里可能几分钟没有动静，而中枢 60 秒收不到心跳就把占用收回。工具层在会话存活期间一直在，由它每 20 秒调一次中枢的 `POST /api/heartbeat`（只续占用，不改会话忙闲）。它只证明「这个会话的进程还活着、还在盯着桌面」，不决定占用什么时候结束——那由登记时报的预计时长和提醒后的宽限期决定。

工具层进程**常驻，不自己退出**。ZCode 对自己装的插件的工具服务，进程一退出就把它的工具从会话的工具列表里删掉，也不会自动重连——只有官方内置插件例外（所以它们可以「空闲就退出、下次调用再拉起」）。工具消失之后，只有重装插件、会话进程重启或上下文压缩才会回来。0.2.5 曾让工具层「10 分钟没收到消息就自己退出」，结果是任何会话 10 分钟没调工作台，五个工具就从这个会话里消失，模型点名也点不到（2026-12-09 在两个真实会话里踩到）。0.2.6 去掉了。

## 安装

本仓是本地开发市场（`dev-zcode-harness-101`，目录 `D:\code\workspace\zcode-harness-101\plugins`）：

```powershell
$exe = 'D:\code\softwares\ZCode\ZCode.exe'
$cli = 'D:\code\softwares\ZCode\resources\glm\zcode.cjs'
$env:ELECTRON_RUN_AS_NODE = '1'
& $exe $cli plugins marketplace update dev-zcode-harness-101
& $exe $cli plugins install zcode-workbench-bridge@dev-zcode-harness-101
& $exe $cli plugins list    # 应看到 zcode-workbench-bridge ... [enabled]，hooks: 4, mcp: plugin:zcode-workbench-bridge:workbench
$env:ELECTRON_RUN_AS_NODE = $null
```

改了代码要**升版本号再刷新重装**才生效（安装副本不跟踪源码）。装完 `/ plugins disable`、`/ plugins enable` 或在插件面板里开关。

重装之后有两样东西生效的时间不一样，要留意：

- **工具服务**立刻给所有会话换成新的。
- **钩子**在会话进程启动时才装载。已经开着的会话还用着旧的一套钩子，要等它的进程重启（比如重开桌面版）。

两样对不上的时候（新工具配旧钩子），旧会话里调用工作台工具会回「工作台没能认出这个会话：调用前的钩子没有把会话标识带进来」。这不是插件坏了，把那个会话重开一次就好。

**重装的那一刻**，桌面版会给**所有**会话重连**全部**工具服务，不只是本插件的：旧的工具层进程被关掉，每个会话各起一个新的，项目自己配的工具服务也会跟着重启。2026-12-08 的日志里，一次重装让 52 个会话各重连了一遍，控制游戏的 `sr_od` 也重启了 23 次。所以**有会话正在用工具服务干活时（比如正在操作游戏）不要装**。

装完之后每个活跃会话各留一个工具层进程（约 30 MB），直到那个会话的进程退出。这是正常现象，不是泄漏。

## 配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `ZCODE_WORKBENCH_ENDPOINT` | `http://127.0.0.1:21012` | 中枢地址（改端口时设它），钩子和工具层共用 |
| `ZCODE_WORKBENCH_TIMEOUT_MS` | `2500` | 单次请求超时；中枢慢时钩子也不会拖住会话启动 |
| `ZCODE_WORKBENCH_HEARTBEAT_MS` | `20000` | 登记占用后续心跳的间隔；中枢的占用超时是 60 秒 |
| `ZCODE_WORKBENCH_DEBUG` | 未设置 | 设 `1` 时把排障信息写 stderr（进 `~/.zcode/cli/log/`） |

## 验证

```powershell
node test-report.mjs        # 冒烟 19 项：纯函数、真实子进程、调用前钩子、工具层（假中枢）、续心跳、空闲不自退
```

真机验证要点：新开两个 ZCode 会话 → 甲调用 `workbench_claim_desktop` 成功 → 乙调用被拒，提示里的占用者是**甲的会话** → 乙排队 → 甲释放（或 60 秒没有心跳后被自动收回）→ 乙下一轮启动时看到「工作台通知」。

2026-12-08 的无界面实测（独立数据目录 + 私有中枢，装的就是本仓这份插件）走通了这条链，记录见 [docs/design/overview.md](docs/design/overview.md)。

设计取舍与踩坑记录见 [docs/design/overview.md](docs/design/overview.md)。
