#!/usr/bin/env node
// zcode-workbench-bridge —— 统一工作台的 ZCode 侧钩子。
//
// 用法（由 hooks/hooks.json 调用）：
//   node report.mjs session-start   SessionStart：登记会话 + 拉待办通知，经 additionalContext 注入
//   node report.mjs prompt          UserPromptSubmit：标记 running
//   node report.mjs stop            Stop：标记 idle
//
// 同目录另有两个脚本，合起来是插件自带的工具层：inject-session.mjs（调用前钩子，往工具参数里塞会话标识）、
// workbench-tools.mjs（向会话提供五个工作台工具的本地服务）。
//
// 契约（bundle 核实 2026-12-08，zcode.cjs）：
//   stdin  {"hookEventName","sessionId","cwd","source",…} 是小写驼峰副本
//          （主进程把事件对象整体 spread 进 payload，另外还带 snake_case 的 hook_event_name / session_id）
//   stdout SessionStart 可发 {"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"…"}}
//          UserPromptSubmit / Stop 同样认 additionalContext，本脚本这两处不发内容，只回 {}
//
// 纪律：
//   - 中枢不在线 / 超时 / 返回怪东西，一律静默放回 {}，绝不阻塞会话（fail-open）；
//   - 单次钩子总时长控制在 5 秒内（钩子层 timeoutMs 15 秒兜底）；
//   - 不做任何本地状态缓存，纯粹「上报 + 取一次通知」。

import { pathToFileURL } from "node:url";

const ENDPOINT = (process.env.ZCODE_WORKBENCH_ENDPOINT || "http://127.0.0.1:21012").replace(/\/+$/, "");
const MODE = process.argv[2] || "prompt";
const REQUEST_TIMEOUT_MS = Number(process.env.ZCODE_WORKBENCH_TIMEOUT_MS) || 2500;
const DEBUG = process.env.ZCODE_WORKBENCH_DEBUG === "1";

function debug(msg) {
  if (DEBUG) console.error(`[zcode-workbench-bridge] ${msg}`);
}

// ---------- stdin ----------

export function readStdin() {
  return new Promise((resolve) => {
    let raw = "";
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      // 收工就不必再持有 stdin：留着会把事件循环撑住，钩子进程退不出去
      try {
        process.stdin.destroy();
      } catch {
        /* ignore */
      }
      resolve(raw);
    };
    if (process.stdin.isTTY) return done();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) {
        done();
        process.stdin.destroy();
      }
    });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
    // 极端情况下 stdin 不给 end（父进程早退）：1 秒后自己收工
    setTimeout(done, 1000).unref?.();
  });
}

export function parsePayload(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const value = JSON.parse(raw);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** 从两种命名里取字段：主进程会同时给 camelCase 和 snake_case。 */
export function pick(payload, camel, snake) {
  if (payload === null || typeof payload !== "object") return undefined;
  const a = payload[camel];
  if (a !== undefined && a !== null) return a;
  return payload[snake];
}

export function resolveSessionId(payload) {
  const id = pick(payload, "sessionId", "session_id");
  if (typeof id === "string" && id.trim() !== "") return id.trim();
  const env = process.env.ZCODE_SESSION_ID || process.env.CLAUDE_SESSION_ID;
  return typeof env === "string" && env.trim() !== "" ? env.trim() : null;
}

export function resolveCwd(payload) {
  const cwd = pick(payload, "cwd", "cwd");
  if (typeof cwd === "string" && cwd.trim() !== "") return cwd;
  const env = process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR;
  if (typeof env === "string" && env.trim() !== "") return env;
  return process.cwd();
}

// ---------- 中枢交互 ----------

async function postReport(body) {
  const res = await fetch(`${ENDPOINT}/api/report`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  debug(`report status=${res.status}`);
  return res.ok;
}

/** 取一次待办通知（waitMs=0 让中枢立即返回，绝不挂住钩子）。 */
async function pollInstructions(sessionId) {
  const url =
    `${ENDPOINT}/api/poll?host=zcode&sessionId=${encodeURIComponent(sessionId)}&waitMs=0`;
  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) return [];
  const body = await res.json();
  const list = Array.isArray(body?.instructions) ? body.instructions : [];
  return list.filter((i) => i !== null && typeof i === "object" && typeof i.message === "string");
}

/**
 * 拼出会话启动时注入的那段说明。不用告诉模型自己的会话标识：工具由插件自带，
 * 调用前钩子（inject-session.mjs）会把标识塞进参数。
 */
export function buildAdditionalContext(instructions) {
  const lines = [
    "[本机统一工作台] 需要独占电脑桌面（鼠标键盘、前台窗口、游戏画面）前，先调 workbench_claim_desktop 登记；用完调 workbench_release 释放。",
    "桌面被别人占着就调 workbench_queue 排队；想看全局谁在用什么，调 workbench_status。这些工具不用填会话标识。",
  ];
  if (instructions.length > 0) {
    lines.push("", "以下是工作台给你的待办通知：");
    for (const i of instructions) {
      lines.push("- " + i.message.replace(/\s*\n\s*/g, " ").trim());
    }
  }
  return lines.join("\n");
}

// ---------- 主流程 ----------

async function main() {
  const raw = await readStdin();
  const payload = parsePayload(raw);
  const sessionId = resolveSessionId(payload);
  if (sessionId === null) {
    debug("拿不到会话 id，直接放行");
    return {};
  }
  const cwd = resolveCwd(payload);
  const status = MODE === "prompt" ? "running" : "idle";

  let reported = false;
  try {
    reported = await postReport({
      host: "zcode",
      sessionId,
      status,
      workspacePath: cwd,
      title: null,
      ownerPid: null,
    });
  } catch (error) {
    debug(`上报失败：${error instanceof Error ? error.message : String(error)}`);
  }

  // 中枢不在线时不要往上下文里塞没用的提示
  if (!reported) return {};
  // 会话启动时拉一次待办；你发消息时也拉一次——ZCode 平时没有别的时机把通知送进会话，
  // 只在启动时拉的话，「占用时间到了」这类提醒要等它下次启动或压缩才能看到。
  // 只发提示（additionalContext），不改用户发的消息本身。
  const fromSessionStart = MODE === "session-start";
  if (MODE !== "session-start" && MODE !== "prompt") return {};

  let instructions = [];
  try {
    instructions = await pollInstructions(sessionId);
  } catch (error) {
    debug(`取通知失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!fromSessionStart) {
    // 你发消息时的注入：只放待办通知本身，不重复那段使用规矩
    if (instructions.length === 0) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext:
          "以下是工作台给你的待办通知：\n" +
          instructions.map((i) => "- " + i.message.replace(/\s*\n\s*/g, " ").trim()).join("\n"),
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: buildAdditionalContext(instructions),
    },
  };
}

// 被测试 import 时不要执行主流程（只有直接运行才读 stdin、发请求）。
const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  main()
    .then((output) => {
      process.stdout.write(`${JSON.stringify(output)}\n`);
    })
    .catch((error) => {
      debug(`未预期错误：${error instanceof Error ? error.message : String(error)}`);
      process.stdout.write("{}\n");
    });
}
