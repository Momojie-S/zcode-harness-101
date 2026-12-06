#!/usr/bin/env node
// zcode-mcp-instructions — ZCode SessionStart 钩子
// 作用:ZCode 本体不读取 MCP server 握手返回的 instructions 字段(bundle 核实 2026-12-06:
//      MCP SDK 把它存进 Client._instructions 并提供 getInstructions(),但全文件零调用;
//      system prompt 段落类型清单里也没有 MCP instructions 类目)。
//      本钩子在会话启动时自行与 MCP server 做 initialize 握手收集 instructions,
//      拼成一段文本经 additionalContext 注入(机制与决策见 docs/design/overview.md)。
// 契约(stdin): { hookEventName:"SessionStart", cwd:<会话工作目录>, source:"startup|resume|clear|compact", ... }
//       stdout: { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "<说明头+各 server instructions>" } }
//       无 server / 全部无 instructions / 任何失败都输出 {}(onError: allow),回到无注入的原生行为。
// 范围:只收集用户级与 workspace 级配置文件的 server;插件携带的 server 跳过(v1 决策,见 design D1)。
// 上限:ZCode 对单条 additionalContext 超 24000 字符会静默截断加 "...";本脚本先自行截断并加显式标记。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ZCode 端截断上限(bundle 里 boc=24e3);预留截断标记的位置,保证最终串 ≤ 24000
export const MAX_CHARS = 24000;
export const TRUNCATION_MARK = "\n\n[…已超过 24000 字符上限，其余 server 的 instructions 已截断]";
// 单个 server 的握手预算;并发跑,总时长 ≈ 最慢的一个(钩子层 timeoutMs 20000 兜底)。
// 慢启动型(npx 冷缓存)可用环境变量调大;超时的 server 直接跳过,不阻塞会话启动
export const PER_SERVER_TIMEOUT_MS = Number(process.env.ZCODE_MCP_INSTRUCTIONS_TIMEOUT_MS) || 5000;
const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "zcode-mcp-instructions", version: "0.1.0" };

// 排障日志走 stderr(不影响 stdout 协议),默认静默,设 ZCODE_MCP_INSTRUCTIONS_DEBUG=1 才输出
function debugLog(msg) {
  if (process.env.ZCODE_MCP_INSTRUCTIONS_DEBUG === "1") console.error(`[zcode-mcp-instructions] ${msg}`);
}

// ---------- stdin ----------

// workspace 定位 fallback 链:stdin cwd(ZCode 必带)→ 环境变量 → 进程 cwd
export function resolveWorkspaceDir(payload) {
  const cwd = payload?.cwd;
  if (typeof cwd === "string" && cwd.trim()) return cwd;
  return process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

export function parseHookPayload(rawText) {
  if (!rawText || !rawText.trim()) return null;
  try {
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

// ---------- 配置收集 ----------

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function serversMap(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

// 同层取值顺序:.zcode 系(.zcode/config.json → zcode.json)非空则用之,否则 .agents/mcp.json 同层 fallback
// (对齐官方语义:同作用域内 .zcode 定义了任何 server,该层 .agents/mcp.json 即被整体忽略)
function readLayerServers(dir) {
  const zc =
    serversMap(serversFromConfig(readJsonSafe(path.join(dir, ".zcode", "config.json")))) ??
    serversMap(serversFromConfig(readJsonSafe(path.join(dir, "zcode.json"))));
  if (zc && Object.keys(zc).length) return zc;
  const ag = serversMap(serversFromConfig(readJsonSafe(path.join(dir, ".agents", "mcp.json"))));
  return ag && Object.keys(ag).length ? ag : null;
}

// 用户级/工作区级配置文件都是 mcp.servers 嵌套;.agents/mcp.json 是顶层 mcpServers——这里统一取嵌套前的原样
function serversFromConfig(cfg) {
  return cfg?.mcp?.servers !== undefined ? cfg.mcp.servers : cfg?.mcpServers;
}

// 用户级:<home>/.zcode/cli/config.json 的 mcp.servers;为空时 fallback <home>/.agents/mcp.json 的 mcpServers
export function collectUserServers(homeDir = os.homedir()) {
  const zc = serversMap(serversFromConfig(readJsonSafe(path.join(homeDir, ".zcode", "cli", "config.json"))));
  if (zc && Object.keys(zc).length) return zc;
  const ag = serversMap(serversFromConfig(readJsonSafe(path.join(homeDir, ".agents", "mcp.json"))));
  return ag && Object.keys(ag).length ? ag : {};
}

// workspace 级:从 startDir 向上逐层收 readLayerServers;遇含 .git 的项目根或文件系统根停止
// 返回 [{dir, servers}] 近(cwd 层)→远(根方向)
export function collectWorkspaceLayers(startDir) {
  const layers = [];
  let d = path.resolve(startDir);
  for (;;) {
    const s = readLayerServers(d);
    if (s) layers.push({ dir: d, servers: s });
    if (fs.existsSync(path.join(d, ".git"))) break;
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return layers;
}

// 字段规范化 + 遗留字段迁移(remote→http / environment→env / http_headers→headers / enable→enabled);
// type 缺省按 command→stdio、url→http 推断;返回 null = 该 server 跳过(显式禁用/缺必要字段/形态不合)
export function normalizeServer(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.enabled === false || raw.enable === false) return null;
  const type = raw.type === "remote" ? "http" : raw.type;
  const env = raw.env ?? raw.environment;
  const headers = raw.headers ?? raw.http_headers;
  const url = typeof raw.url === "string" && raw.url.trim() ? raw.url.trim() : undefined;
  const command = typeof raw.command === "string" && raw.command.trim() ? raw.command.trim() : undefined;
  if (type === "stdio" || (!type && command)) {
    if (!command) return null;
    return {
      type: "stdio",
      command,
      args: Array.isArray(raw.args) ? raw.args.filter((a) => typeof a === "string") : [],
      cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd : undefined,
      env: env && typeof env === "object" ? { ...env } : undefined,
    };
  }
  if (type === "http" || type === "sse" || (!type && url)) {
    if (!url) return null;
    return {
      type: "http",
      url,
      headers: headers && typeof headers === "object" ? { ...headers } : undefined,
      env: env && typeof env === "object" ? { ...env } : undefined, // 遗留迁移;远程 server 通常用不到,无害保留
    };
  }
  return null;
}

// 合并:workspace 远→近逐层覆盖,最后 user 覆盖(官方同名优先级 CLI>env>user>workspace,CLI/env 不在文件收集范围);
// 先做 raw 覆盖再统一 normalize——近层 enabled:false 才能正确压制远层的同名启用项
export function mergeServers(userServers, workspaceLayers) {
  const rawByName = new Map();
  for (const layer of [...workspaceLayers].reverse()) {
    for (const [name, raw] of Object.entries(layer.servers)) rawByName.set(name, raw);
  }
  for (const [name, raw] of Object.entries(userServers ?? {})) rawByName.set(name, raw);
  const out = [];
  for (const [name, raw] of rawByName) {
    const cfg = normalizeServer(raw);
    if (cfg) out.push({ name, ...cfg });
  }
  return out;
}

// ---------- 握手 ----------

function makeInitializeRequest(id = 1) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
  };
}

// server 是本钩子私起的进程,握手完(成功/失败/超时)都要整树杀干净;
// windows 走 shell:true 时直接 kill 只杀得到 shell,必须 taskkill /T;unix 下子进程就是 server 本体,SIGKILL 即可
function killTree(child) {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).unref();
    } catch { /* 杀不掉就算了,进程随 server 自身超时机制终结 */ }
  } else {
    try {
      child.kill("SIGKILL");
    } catch { /* 同上 */ }
  }
}

// windows shell:true 拼接时 node 不自动加引号。引号只用于 cmd 真会解析坏的字符:
// 空格/引号(参数切分)、圆括号、&|<>^(命令与重定向元字符);
// =:@/, 这些 cmd 按字面量放行,不能加引号——引号经 npx.cmd 等批处理转发链会被重组,
// 把多个参数吸成一个(实测踩过:--browserUrl=... 加引号后 server 报 not valid URL)
function quoteWinArg(a) {
  return /[\s"&()<>|^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

// 从 stdout 行缓冲里找 id 匹配的 initialize 响应,取 result.instructions
export function handshakeStdio(cfg, timeoutMs = PER_SERVER_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child;
    let stdoutBuf = "";
    let done = false;
    let timer;
    const finish = (ok, instructions, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch { /* 管道可能已断 */ }
      killTree(child);
      resolve({ ok, instructions: instructions ?? null, error: error ?? null });
    };
    try {
      if (process.platform === "win32") {
        const cmdline = [cfg.command, ...cfg.args].map(quoteWinArg).join(" ");
        child = spawn(cmdline, {
          shell: true,
          windowsHide: true,
          env: { ...process.env, ...(cfg.env ?? {}) },
          cwd: cfg.cwd,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } else {
        child = spawn(cfg.command, cfg.args, {
          env: { ...process.env, ...(cfg.env ?? {}) },
          cwd: cfg.cwd,
          stdio: ["pipe", "pipe", "pipe"],
        });
      }
    } catch (e) {
      resolve({ ok: false, instructions: null, error: String(e) });
      return;
    }
    child.on("error", (e) => finish(false, null, String(e)));
    timer = setTimeout(() => finish(false, null, "handshake timeout"), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // 非协议行(启动横幅等),跳过
        }
        if (msg?.id === 1 && msg.result) {
          finish(true, msg.result.instructions ?? null, null);
          return;
        }
      }
    });
    child.on("exit", () => finish(false, null, "server exited before initialize response"));
    try {
      const initNotice = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
      child.stdin.write(`${JSON.stringify(makeInitializeRequest())}\n${initNotice}\n`);
    } catch (e) {
      finish(false, null, `stdin write failed: ${e}`);
    }
  });
}

// SSE 正文:取首个 JSON 可解析的 data: 载荷
export function parseSseBody(body) {
  for (const line of String(body).split(/\r?\n/)) {
    const m = /^data:\s*(.+)$/.exec(line);
    if (!m) continue;
    try {
      return JSON.parse(m[1].trim());
    } catch {
      continue; // 注释行或非 JSON 载荷
    }
  }
  return null;
}

// initialize 的 result:JSON 响应直取;SSE(或 content-type 不准)走 data: 行兜底
export function extractInitializeResult(body, contentType = "") {
  if (/text\/event-stream/i.test(contentType)) {
    const obj = parseSseBody(body);
    return obj && obj.result ? obj.result : null;
  }
  try {
    const obj = JSON.parse(body);
    if (obj && obj.result) return obj.result;
  } catch {
    /* body 不是整段 JSON,落到 SSE 解析 */
  }
  const obj = parseSseBody(body);
  return obj && obj.result ? obj.result : null;
}

// http/sse 型:一次 POST initialize 即可,拿到 instructions 就走(server 端会话由 ZCode 自有连接维护,互不相干)
export async function handshakeHttp(cfg, timeoutMs = PER_SERVER_TIMEOUT_MS) {
  try {
    const resp = await fetch(cfg.url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(cfg.headers ?? {}),
      },
      body: JSON.stringify(makeInitializeRequest()),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return { ok: false, instructions: null, error: `HTTP ${resp.status}` };
    const body = await resp.text();
    const result = extractInitializeResult(body, resp.headers.get("content-type") ?? "");
    if (!result) return { ok: false, instructions: null, error: "no initialize result in response" };
    return { ok: true, instructions: result.instructions ?? null, error: null };
  } catch (e) {
    return { ok: false, instructions: null, error: String(e?.message ?? e) };
  }
}

// 并发握手全部 server;只留「握手成功且有非空 instructions」的
export async function collectInstructions(servers, timeoutMs = PER_SERVER_TIMEOUT_MS) {
  const settled = await Promise.allSettled(
    servers.map(async (s) => {
      const r = s.type === "stdio" ? await handshakeStdio(s, timeoutMs) : await handshakeHttp(s, timeoutMs);
      debugLog(`${s.name}(${s.type}): ${r.ok ? (r.instructions ? "instructions ok" : "connected, no instructions") : `failed: ${r.error}`}`);
      if (r.ok && r.instructions && r.instructions.trim()) return { name: s.name, instructions: r.instructions };
      return null;
    }),
  );
  return settled.map((r) => (r.status === "fulfilled" ? r.value : null)).filter(Boolean);
}

// ---------- 注入 ----------

export function buildAdditionalContext(entries) {
  const usable = (entries ?? []).filter((e) => e?.instructions && e.instructions.trim());
  if (!usable.length) return null;
  const header =
    "以下是各 MCP server 在握手时声明的 instructions（server 级提示词；ZCode 本体不读取该字段，由 zcode-mcp-instructions 插件在会话启动时收集注入）：\n\n";
  const body = usable
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => `## ${e.name}\n${e.instructions.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim()}`)
    .join("\n\n");
  let ctx = header + body;
  if (ctx.length > MAX_CHARS) {
    ctx = ctx.slice(0, MAX_CHARS - TRUNCATION_MARK.length) + TRUNCATION_MARK;
  }
  return ctx;
}

export async function buildHookResponse(rawText, { homeDir = os.homedir(), timeoutMs = PER_SERVER_TIMEOUT_MS } = {}) {
  const passthrough = "{}";
  const payload = parseHookPayload(rawText);
  if (!payload) return passthrough;
  let servers;
  try {
    servers = mergeServers(collectUserServers(homeDir), collectWorkspaceLayers(resolveWorkspaceDir(payload)));
  } catch {
    return passthrough;
  }
  debugLog(`collected ${servers.length} server(s): ${servers.map((s) => s.name).join(", ") || "(none)"}`);
  if (!servers.length) return passthrough;
  let entries;
  try {
    entries = await collectInstructions(servers, timeoutMs);
  } catch {
    return passthrough;
  }
  const ctx = buildAdditionalContext(entries);
  if (!ctx) return passthrough;
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx },
  });
}

// 直接执行时才读 stdin(被 test import 时不跑主流程)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    /* 无 stdin,放行 */
  }
  buildHookResponse(raw)
    .then((out) => process.stdout.write(out))
    .catch(() => process.stdout.write("{}"));
}
