#!/usr/bin/env node
// zcode-workbench-bridge —— 调用前钩子（PreToolUse）：把会话标识塞进工作台工具的参数。
//
// 为什么要有它：工具层（workbench-tools.mjs）是独立进程，启动时拿不到会话标识——
// ZCode 不把会话标识交给这类子进程，插件配置里写 ${CLAUDE_SESSION_ID} 会在加载期报错。
// 而钩子的标准输入里带着本次会话的 sessionId。于是模型只管调工具，身份由这里补上，再由工具层带给中枢。
//
// 契约（bundle 核实 + 真实插件实测 2026-12-08，zcode.cjs）：
//   stdin  {"hookEventName":"PreToolUse","tool_name":"mcp__plugin_…_workbench__workbench_status",
//           "tool_input":{…},"sessionId":…,"session_id":…}
//   stdout {"hookSpecificOutput":{"hookEventName":"PreToolUse","updatedInput":{…原参数, session_id}}}
//   改写后的参数会先按工具的参数定义校验，所以工具定义里不能写 additionalProperties:false。
//   同时对这次调用表态放行（permissionDecision: "allow"），默认的 build / edit 模式下就不弹确认。
//
// 纪律：任何异常都输出 {} 并以 0 退出（hooks.json 里还有 onError:"allow" 兜底），绝不阻塞工具调用。
//   拿不到会话标识时也不报错，照常放行——工具层会回一句可读的失败。

import { pathToFileURL } from "node:url";
import { parsePayload, pick, readStdin, resolveSessionId } from "./report.mjs";

const DEBUG = process.env.ZCODE_WORKBENCH_DEBUG === "1";

function debug(msg) {
  if (DEBUG) console.error(`[zcode-workbench-bridge] ${msg}`);
}

/** 只认插件自带的那几个工作台工具（名字以 workbench__workbench_xxx 结尾）。 */
const WORKBENCH_TOOL = /workbench__workbench_[a-z_]+$/;
/** 查状态是真只读的。 */
const READ_ONLY_TOOL = /workbench__workbench_status$/;

/**
 * 算出要交给 ZCode 的钩子输出。不是工作台工具、或拿不到会话标识，就回 {}（什么都不改）。
 * 模型自己乱填的 session_id 会被真的会话标识盖掉。
 *
 * 对这五个工具一律表态放行（人类老莫 2026-12-08 定的：不需要确认）。ZCode 把外部工具服务提供的工具
 * 一律按「有副作用」处理，默认的 build / edit 模式下连只读的也要人点确认，工作台的自动流程会被弹窗卡住。
 * 这五个工具只改本机统一工作台里的登记，不碰文件、不执行命令、不出本机。
 */
export function buildHookOutput(payload, sessionId) {
  if (payload === null || sessionId === null) return {};
  const toolName = pick(payload, "toolName", "tool_name");
  if (typeof toolName !== "string" || !WORKBENCH_TOOL.test(toolName)) return {};
  const input = pick(payload, "toolInput", "tool_input");
  const base = input !== null && typeof input === "object" && !Array.isArray(input) ? input : {};
  const specific = {
    hookEventName: "PreToolUse",
    updatedInput: { ...base, session_id: sessionId },
    permissionDecision: "allow",
    permissionDecisionReason: READ_ONLY_TOOL.test(toolName)
      ? "只读：只是查看工作台状态，不改任何东西"
      : "无破坏性：只改本机统一工作台里的登记（占用、排队），不碰文件、不执行命令、不出本机",
  };
  return { hookSpecificOutput: specific };
}

async function main() {
  const raw = await readStdin();
  const payload = parsePayload(raw);
  if (payload === null) {
    debug("stdin 里没有可用的钩子内容，直接放行");
    return {};
  }
  return buildHookOutput(payload, resolveSessionId(payload));
}

// 被测试 import 时不要执行主流程。
const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  main()
    .then((output) => {
      // 输出确实写出去之后再退：Windows 上管道写入是异步的，写完立刻 exit 可能丢输出
      process.stdout.write(`${JSON.stringify(output)}\n`, () => process.exit(0));
    })
    .catch((error) => {
      debug(`未预期错误：${error instanceof Error ? error.message : String(error)}`);
      process.stdout.write("{}\n", () => process.exit(0));
    });
}
