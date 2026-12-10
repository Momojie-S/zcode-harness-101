# AGENTS.md

本仓库是个人 ZCode（智谱官方 harness）插件合集 + ZCode 使用心得文档。指导在此仓库工作的 AI agent。全局指令在 `~/.zcode/AGENTS.md`（DSH 侧另有 `~/.dsh/AGENTS.md`），本文件只管本仓。

## 1. 仓库结构

```
zcode-harness-101/
├── plugins/                 # 插件合集：本地开发用普通目录（发布时再拆独立仓）
│   ├── marketplace.json     # 本地开发市场目录（首个插件落地时建）
│   ├── private/             # 私有插件（不发布，环境钉死本机）——只能是子模块，见 §2.1
│   └── third-party/         # 三方插件（他人源码，参考/收录）
├── docs/
│   ├── official-usage/      # ZCode 官方功能使用说明（活文档）
│   └── research/            # 调研笔记（版本快照，不追更）
├── scripts/                 # 探查/冒烟脚本（headless 冒烟 runner 等）
├── forks/                   # 官方仓 fork（读源码用；CLI 开源仓为 zai-org/ZCode）
├── .env                     # workspace 级环境变量（gitignore；ZCode CLI 形态原生自动加载，桌面版不加载——见 §4）
├── .temp/                   # 临时文件（gitignore）
├── AGENTS.md                # 本文件（提交）
├── AGENTS.local.md          # 个人指令（gitignore，不提交）
└── README.md                # 访客入口：插件目录表 + 文章索引
```

## 2. 插件开发规范

### 2.1 插件形态

ZCode 插件 = 一个目录 + `.zcode-plugin/plugin.json` 清单（兼容识别 `.claude-plugin/`）。清单必填 `name`（`^[a-z0-9][a-z0-9._-]{0,127}$`），可选组件字段：`skills` / `commands`（指向目录）、`hooks`（指向 `hooks/hooks.json`）、`mcpServers`（内联或文件）、`agents`。组件路径不得逃出插件根；钩子命令与 MCP 参数用 `${CLAUDE_PLUGIN_ROOT}` 引用运行时插件目录（不许猜 cache 安装路径），MCP 的 `cwd` 可用 `${ZCODE_PROJECT_DIR}` 指工作区。

命名：自研插件统一 `zcode-` 前缀（如 `zcode-workspace-env`），插件名 = 目录名 = 清单 name。

**私有插件只能是子模块，不能是普通文件夹**：本仓是公开仓，直接放在仓里的文件夹一推送就公开。做法是源码放它自己的私有仓（`Momojie-S/<插件名>`），在 `plugins/private/<插件名>` 以子模块挂进来——路径不变，本地市场清单的 `source` 照旧。2026-12-10 踩过：`zcode-workbench-bridge` 整份源码被当成普通文件夹推到了公开仓（历史按人类老莫的决定不改写）。往本仓提交前先看 `git status` 里 `plugins/private/` 下有没有新出现的普通文件夹，再对照 `git ls-files -s plugins | awk '$1=="160000"'` 里的子模块清单。

### 2.2 hooks（当前主力组件）

格式（官方插件实例核对过）：

```json
{ "hooks": { "PreToolUse": [
  { "matcher": "Bash", "hooks": [
    { "type": "command", "command": "<脚本>", "timeoutMs": 5000, "onError": "allow" }
  ]}
]}}
```

- 事件七种：SessionStart / UserPromptSubmit / PreToolUse / PermissionRequest / PostToolUse / PostToolUseFailure / Stop
- PreToolUse 钩子可返回 `updatedInput` **改写工具输入**（本机 ZCode 程序内已验证该路径存在）——按 workspace 注入 `.env` 的实现基础
- 配置文件里的 hooks 需 `hooks.enabled: true` 才运行；**插件携带的 hooks 自动启用**，不需要该开关

### 2.3 开发与验证流程

1. 在 `plugins/<name>/` 写源码与清单；插件内文档分层：README 面向使用者，原理/取舍放插件目录 `docs/design/`（README 不写原理，文末链接指向 design 文档——两处重复维护必漂移，DSH 仓有教训）
2. 首个插件落地时建 `plugins/marketplace.json`（本地开发市场：条目用相对 `source` 路径，市场名 `dev-` 前缀）
3. 安装/更新：UI（**插件市场 → 添加 → 粘贴本仓 `plugins` 目录** → 安装/刷新更新；管理入口 Settings → Plugins）或 CLI（2026-11-16 实测可用：`node <捆绑 zcode.cjs> plugins marketplace add <本仓 plugins 目录>`、`plugins install <名>@<市场>`、`uninstall|enable|disable|update`）；安装副本在 `~/.zcode/cli/plugins/cache/`。**已开的会话不热加载插件钩子，装/改后要新会话才生效**
4. 改代码后 **bump 版本 + 市场刷新重装**才生效——cache 安装副本不跟踪源码，没有热加载
5. 冒烟：桌面会话直接试；或 headless（`zcode.cjs -p`）跑探针——headless 需 API key 型 provider 覆盖配置（账号型 provider 起不来），机制与现成覆盖配置见 `D:\code\workspace\momojie-assistant\ops\home\zcode\zcode.md` §3/§4
6. 排障：zcode-guide 官方插件的 `diagnosing-*` 系列 skill（会话内可用）；日志在 `~/.zcode/cli/log/`

### 2.4 发布

暂不发布。将来发布：插件拆独立 GitHub 仓（市场指仓）或市场直接指本仓目录；转公开前敏感扫描（扫历史 `.env`/密钥类文件名 + `gho_|sk-` token 模式，`.gitignore` 排除 `.env` 是第一道防线——同 DSH 仓纪律）。

## 3. 本机 ZCode 机制备忘（插件开发的背景知识）

- **环境变量**：CLI/headless 形态原生从 workspace 根**向上找最近**的 `.env` 注入命令环境（进程已有值优先）；**桌面版会话不注入**——首个插件（zcode-workspace-env）要补的缺口。机制正典：`D:\code\workspace\momojie-assistant\ops\home\zcode\环境变量.md`
- 全局/项目 AGENTS.md、skills/commands/MCP/hooks 的作用域与优先级：zcode-guide 官方插件 `zcode-configuration-guide` skill
- ZCode 安装：桌面版 `D:\code\softwares\ZCode`（捆绑 CLI `resources\glm\zcode.cjs`，`-p` headless / `--json`）
- 本机无系统 Python，脚本用 node（`D:\code\env\node-v24.13.1-win-x64`）或 uv 环境

## 4. git 纪律

沿用全局指令的 git/gh 规范（双账户、commit 信息精简、并行期逐文件点名 add、commit 前核对 staged 集合）。推送前除敏感扫描外，还要确认 `plugins/private/` 下没有以普通文件夹形式存在的插件（§2.1）。本仓归属**Momojie-S**（2026-11-16 定）：local git 身份 `Momojie-S <momojie-s@outlook.com>`，GH_TOKEN 已写入本仓 `.env`（从 momojie-home 的 `.env` 经 gh API 验证身份后复制）。已建公开仓 https://github.com/Momojie-S/zcode-harness-101 ，remote `origin` 走 `github-momojie` host（SSH push/pull，与 gh token 无关）；建仓前已按 §2.4 做过全历史敏感扫描（通过）。
