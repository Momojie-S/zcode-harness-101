#!/usr/bin/env node
// zcode-workbench-bridge —— 插件自带的工作台工具层：一个本地 MCP 服务（走标准输入输出）。
//
// 为什么要有它：ZCode 的插件级 MCP 配置里写不进「本次会话」的标识，所以会话没法直连中枢的 MCP
// 让中枢认人（中枢只能猜，同时有几个会话在跑就认不出）。改成插件自己向会话提供这五个工具：
// 会话连的是本脚本，本脚本用普通 HTTP 调中枢的 POST /api/tool，身份由 inject-session.mjs（调用前钩子）
// 塞进参数。模型只管调工具，不用填会话标识。
//
// 契约（2026-12-08 用真实插件在无界面会话里实测）：
//   - 每个会话各起一个本脚本进程，启动时拿不到会话标识，别去环境变量里找；
//   - ZCode 会先派一个临时进程用 server/discover 试探新版协议，本脚本不认识就回 method not found，
//     它自己会退回旧版再正式握手（旧版走 initialize）；
//   - stdout 只写协议消息，调试信息走 stderr（ZCODE_WORKBENCH_DEBUG=1）。
//
// 顺带替持有桌面的会话续占用心跳：ZCode 只在钩子触发时才向中枢报到，一个长回合里可能几分钟没有动静，
// 而中枢 60 秒收不到心跳就把占用收回。本进程在会话存活期间一直在，所以由它每 20 秒续一次
// （只续占用，不改会话忙闲）。调用释放或会话进程退出（管道一关）才停。
//
// 本进程不能「空闲就自己退出」：ZCode 对非内置插件的工具服务，进程一退出就把它的工具从会话的工具列表里
// 删掉，而且不会自动重连——会话从此调不到工作台工具，直到重装插件或会话进程重启
// （2026-12-09 读程序包核实，并在两个真实会话里踩到）。只有官方内置插件例外。
//
// 纪律：中枢不在线 / 超时 / 返回怪东西，一律回 isError 加一句中文说明，不抛异常、不挂住会话。

import { pathToFileURL } from "node:url";

const ENDPOINT = (process.env.ZCODE_WORKBENCH_ENDPOINT || "http://127.0.0.1:21012").replace(/\/+$/, "");
const REQUEST_TIMEOUT_MS = Number(process.env.ZCODE_WORKBENCH_TIMEOUT_MS) || 2500;
/** 续占用心跳的间隔。中枢的占用超时是 60 秒，20 秒一次留足余量。 */
const HEARTBEAT_INTERVAL_MS = Number(process.env.ZCODE_WORKBENCH_HEARTBEAT_MS) || 20_000;
const DEBUG = process.env.ZCODE_WORKBENCH_DEBUG === "1";
const SERVER_INFO = { name: "zcode-workbench-bridge", version: "0.2.9" };

/** 本脚本跟得上的协议版本。更新的版本（2026-07-28 起）不在其中，客户端会自己退回旧版。 */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2025-06-18", "2025-11-25"];

/**
 * 五个工具的定义，和 DSH 插件里的保持一字不差（中枢下发的通知正文里直接写着这些工具名）。
 * 参数里不出现 session_id（模型不用填）；也不写 additionalProperties:false——
 * 调用前钩子塞进来的 session_id 要能通过 ZCode 的参数校验。
 */
const NOTE = "说明要做什么，便于别人判断要等多久。可省略。";
const MINUTES =
  "预计要用多久（分钟）。到点会提醒你；不延长也不释放，45 分钟后占用会被收回。默认 30，最长 240。";
/**
 * 工具标记照实写，ZCode 按它判风险：只读 = 低，有破坏性 = 高，没标 = 中。
 * 五个工具改的只是本机工作台里的登记，不碰文件、不执行命令、不出本机。
 */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const REGISTRY_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
export const TOOLS = [
  {
    name: "workbench_status",
    description:
      "查看本机统一工作台的当前状态：所有 DSH/ZCode 会话的忙闲、桌面占用者、排队顺序、额度中断台账。" +
      "在需要知道「现在有没有别的会话在用电脑」「谁在等我」时调用。",
    inputSchema: { type: "object", properties: {} },
    annotations: READ_ONLY,
  },
  {
    name: "workbench_claim_desktop",
    description:
      "登记「我接下来要用电脑桌面」（鼠标键盘、前台窗口、游戏画面、需要独占的浏览器操作），并报一个预计时长。" +
      "同一会话再次调用算延长占用、重新计时。成功返回持有状态；若已被别的会话占用，返回占用者和排队情况，" +
      "你可以选择排队或稍后再来。这是软锁：不会强制阻止别的会话，但大家应当先登记再动桌面。",
    inputSchema: {
      type: "object",
      properties: { note: { type: "string", description: NOTE }, minutes: { type: "number", description: MINUTES } },
    },
    annotations: REGISTRY_WRITE,
  },
  {
    name: "workbench_release",
    description:
      "释放「桌面占用」。用完桌面后调用，工作台会自动把名额放给排队中的下一位。" +
      "如果你不释放，预计时间到了会提醒你，再宽限 45 分钟就自动收回。",
    inputSchema: { type: "object", properties: {} },
    annotations: REGISTRY_WRITE,
  },
  {
    name: "workbench_queue",
    description:
      "登记排队等桌面。桌面空出来后，工作台会通知你，并给你留出排队时报的预计时长。" +
      "还在排队时再调一次可以改预计时长。",
    inputSchema: {
      type: "object",
      properties: { note: { type: "string", description: NOTE }, minutes: { type: "number", description: MINUTES } },
    },
    annotations: REGISTRY_WRITE,
  },
  {
    name: "workbench_cancel",
    description: "取消自己的排队请求。",
    inputSchema: { type: "object", properties: {} },
    annotations: REGISTRY_WRITE,
  },
];
export const TOOL_NAMES = TOOLS.map((t) => t.name);

/** 客户端要的版本我们跟得上就原样回，跟不上就回我们能跟上的最新一个。 */
export function negotiateProtocolVersion(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : SUPPORTED_PROTOCOL_VERSIONS.at(-1);
}

/**
 * 把一次工具调用整理成发给中枢的请求体。会话标识必须是钩子塞进来的那个（参数里的 session_id）。
 * 返回 { ok: true, body } 或 { ok: false, message }。
 */
export function buildToolRequest(name, args) {
  const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
  if (sessionId === "") {
    return {
      ok: false,
      message:
        "工作台没能认出这个会话：调用前的钩子没有把会话标识带进来，这次没有办成。" +
        "可以重试一次；还是不行的话，工作台插件需要检修。",
    };
  }
  const rest = { ...args };
  delete rest.session_id;
  return { ok: true, body: { host: "zcode", sessionId, tool: name, arguments: rest } };
}

function failure(text) {
  return { content: [{ type: "text", text }], isError: true };
}

/** 调中枢；任何失败都变成一句给模型看的中文。 */
export async function callHub(name, args, endpoint = ENDPOINT) {
  const request = buildToolRequest(name, args);
  if (!request.ok) return failure(request.message);

  let res;
  try {
    res = await fetch(`${endpoint}/api/tool`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    debug(`调中枢失败：${error instanceof Error ? error.message : String(error)}`);
    return failure("工作台不在线，这次没有办成。稍后可以重试。");
  }

  let body;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const isObject = body !== null && typeof body === "object";
  if (res.ok && isObject && body.ok === true) {
    return { content: [{ type: "text", text: typeof body.text === "string" ? body.text : "" }] };
  }
  // 中枢说没成功（ok:false），或回了带 error 的东西：把它的原话带给模型
  if (isObject && typeof body.error === "string") {
    return failure(`${body.error}（HTTP ${res.status}）`);
  }
  return failure(`工作台返回了看不懂的结果（HTTP ${res.status}），这次没有办成。`);
}

function debug(msg) {
  if (DEBUG) console.error(`[zcode-workbench-bridge] ${msg}`);
}

// ---------- 占用心跳 ----------

let heartbeatTimer = null;

/**
 * 开始替这个会话续桌面占用。登记占用或排队之后调用：排队的人被放行时就成了持有者，
 * 同样需要续。不是持有者时中枢会直接忽略，所以多续无害。
 */
function keepOccupancyAlive(sessionId) {
  if (heartbeatTimer !== null) return;
  heartbeatTimer = setInterval(() => {
    void sendHeartbeat(sessionId);
  }, HEARTBEAT_INTERVAL_MS);
  // 不靠它撑着进程：会话关掉管道时该照常退出
  heartbeatTimer.unref?.();
}

function stopKeepingOccupancyAlive() {
  if (heartbeatTimer === null) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

async function sendHeartbeat(sessionId) {
  try {
    const res = await fetch(`${ENDPOINT}/api/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ host: "zcode", sessionId }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    debug(`续占用心跳失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------- 协议消息 ----------

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

/** 处理一行消息。通知（没有 id）不回；其余请求一定带 id，处理完回一包。 */
async function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) return;
  const { id, method, params } = message;
  if (typeof method !== "string" || id === undefined || id === null) return;

  if (method === "initialize") {
    debug(
      `initialize：客户端要的协议版本 ${String(params?.protocolVersion)}（${String(params?.clientInfo?.name)}）`,
    );
    reply(id, {
      protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
    return;
  }
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") return reply(id, { tools: TOOLS });
  if (method === "tools/call") {
    const name = typeof params?.name === "string" ? params.name : "";
    const args = params?.arguments !== null && typeof params?.arguments === "object" ? params.arguments : {};
    const request = buildToolRequest(name, args);
    const result = await callHub(name, args);
    // 身份合法（钩子塞过会话标识）才谈得上替谁续心跳
    if (request.ok) {
      if (name === "workbench_claim_desktop" || name === "workbench_queue") {
        keepOccupancyAlive(request.body.sessionId);
      }
      if (name === "workbench_release") stopKeepingOccupancyAlive();
    }
    reply(id, result);
    return;
  }
  // 不认识的方法（比如新版协议的试探 server/discover）照实说 method not found，客户端会退回旧版
  replyError(id, -32601, `method not found: ${method}`);
}

// ---------- 主循环 ----------

/** 按行读标准输入，逐行处理；一行没处理完不开始下一行，回包顺序才和请求一致。 */
function serve(input) {
  let buffer = "";
  let chain = Promise.resolve();
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length === 0) continue;
      chain = chain.then(() => handleLine(line));
    }
  });
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  // 会话进程退出时会关掉管道，之后不再有活干，事件循环空了自己就退（退出码 0）；
  // 在飞的请求会先办完，回包也先写完。
  // 这里不调 process.exit：回包还没写完就退，Windows 上会以异常码 3221226505 收场（冒烟测试里踩到）。
  serve(process.stdin);
  // 管道出错（比如对端强行断开）同样交给事件循环收尾；不挂处理器会直接抛异常
  process.stdin.on("error", () => {});
  // 兜底：管道关了 5 秒还没退（不该发生），别留下来占资源
  process.stdin.once("end", () => {
    const fallback = setTimeout(() => process.exit(0), 5000);
    fallback.unref();
  });
}
