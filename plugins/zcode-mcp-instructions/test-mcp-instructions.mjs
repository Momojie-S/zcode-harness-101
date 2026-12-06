// 单元测试 + mock 冒烟:node test-mcp-instructions.mjs 直接跑,不依赖 ZCode 环境
// 纯函数用例不碰网络/进程;mock 冒烟用内置 mock stdio server(tmp 里的 node 脚本)与
// 本机 http server 验证两条握手链路真拿到 instructions,再走 buildHookResponse 端到端
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_CHARS,
  buildAdditionalContext,
  buildHookResponse,
  collectUserServers,
  collectWorkspaceLayers,
  extractInitializeResult,
  handshakeHttp,
  handshakeStdio,
  mergeServers,
  normalizeServer,
  parseSseBody,
} from "./scripts/inject-mcp-instructions.mjs";

let passed = 0;
async function t(name, fn) {
  await fn();
  passed++;
  console.log("ok -", name);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-mcp-instructions-test-"));
// fixture 根放 .git 给向上搜索封底,防 collectWorkspaceLayers 走出临时目录读到本机真实配置
fs.mkdirSync(path.join(tmp, ".git"));

// ---------- normalizeServer ----------

await t("normalize:command 推断 stdio,url 推断 http", () => {
  assert.equal(normalizeServer({ command: "node", args: ["a.mjs"] }).type, "stdio");
  assert.equal(normalizeServer({ url: "http://127.0.0.1:1/mcp" }).type, "http");
});

await t("normalize:遗留字段迁移 remote/environment/http_headers/enable", () => {
  const s = normalizeServer({ type: "remote", url: "http://x/mcp", environment: { A: "1" }, http_headers: { B: "2" } });
  assert.equal(s.type, "http");
  assert.deepEqual(s.env, { A: "1" });
  assert.deepEqual(s.headers, { B: "2" });
  assert.equal(normalizeServer({ command: "node", enable: false }), null);
  assert.equal(normalizeServer({ command: "node", enabled: false }), null);
});

await t("normalize:缺 command/url / 坏形态跳过", () => {
  assert.equal(normalizeServer({ type: "stdio" }), null);
  assert.equal(normalizeServer({ type: "http" }), null);
  assert.equal(normalizeServer("node"), null);
  assert.equal(normalizeServer(null), null);
  assert.deepEqual(normalizeServer({ command: "node", args: [1, "ok"] }).args, ["ok"]); // 非字符串参数过滤
});

// ---------- mergeServers ----------

await t("merge:user 覆盖 workspace 同名;workspace 近层覆盖远层", () => {
  const user = { a: { command: "user-a" }, shared: { command: "user-shared" } };
  const layers = [
    { dir: "cwd", servers: { shared: { command: "near-shared" }, c: { url: "http://c/mcp" } } },
    { dir: "root", servers: { shared: { command: "far-shared" }, b: { url: "http://b/mcp" } } },
  ];
  const merged = mergeServers(user, layers);
  const byName = Object.fromEntries(merged.map((s) => [s.name, s]));
  assert.equal(byName.shared.command, "user-shared"); // user 最高
  assert.equal(byName.a.command, "user-a");
  assert.equal(byName.c.url, "http://c/mcp");
  assert.equal(byName.b.url, "http://b/mcp");
  assert.equal(Object.keys(byName).length, 4);
});

await t("merge:近层 enabled:false 压制远层同名启用项", () => {
  const layers = [
    { dir: "cwd", servers: { x: { command: "near", enabled: false } } },
    { dir: "root", servers: { x: { command: "far" } } },
  ];
  assert.deepEqual(mergeServers({}, layers), []);
});

// ---------- 配置收集 ----------

await t("collectUserServers:zcode 系优先,空则 fallback .agents/mcp.json", () => {
  const home1 = path.join(tmp, "home1");
  fs.mkdirSync(path.join(home1, ".zcode", "cli"), { recursive: true });
  fs.mkdirSync(path.join(home1, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(home1, ".zcode", "cli", "config.json"), JSON.stringify({ mcp: { servers: { u1: { command: "n1" } } } }));
  fs.writeFileSync(path.join(home1, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { u2: { command: "n2" } } }));
  const got1 = collectUserServers(home1);
  assert.deepEqual(Object.keys(got1), ["u1"]); // .zcode 有 server → .agents 被整体忽略

  const home2 = path.join(tmp, "home2");
  fs.mkdirSync(path.join(home2, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(home2, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { u2: { command: "n2" } } }));
  assert.deepEqual(Object.keys(collectUserServers(home2)), ["u2"]); // 无 .zcode → fallback

  assert.deepEqual(collectUserServers(path.join(tmp, "home-empty")), {}); // 都没有 → 空
});

await t("collectWorkspaceLayers:三层形态各取其一,近→远有序,.git 封底", () => {
  const proj = path.join(tmp, "proj");
  const sub = path.join(proj, "sub");
  fs.mkdirSync(path.join(proj, ".zcode"), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(path.join(proj, ".git"));
  fs.writeFileSync(path.join(proj, ".zcode", "config.json"), JSON.stringify({ mcp: { servers: { w1: { command: "n1" } } } }));
  fs.writeFileSync(path.join(sub, "zcode.json"), JSON.stringify({ mcp: { servers: { w2: { command: "n2" } } } }));

  const layers = collectWorkspaceLayers(sub);
  assert.deepEqual(layers.map((l) => l.servers && Object.keys(l.servers)[0]), ["w2", "w1"]); // 近→远
  assert.equal(layers.length, 2); // .git 封底:sub 向上到 proj 停,不再外溢 tmp 根
});

await t("collectWorkspaceLayers:同层 .agents fallback 仅当 zcode 系无 server", () => {
  const p = path.join(tmp, "agents-fallback");
  fs.mkdirSync(path.join(p, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(p, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { f: { command: "n" } } }));
  assert.deepEqual(collectWorkspaceLayers(p).at(0).servers, { f: { command: "n" } });

  fs.mkdirSync(path.join(p, ".zcode"), { recursive: true });
  fs.writeFileSync(path.join(p, ".zcode", "config.json"), JSON.stringify({ mcp: { servers: { z: { command: "n" } } } }));
  assert.deepEqual(collectWorkspaceLayers(p).at(0).servers, { z: { command: "n" } }); // zcode 系出现 → agents 忽略
});

// ---------- 注入拼接 ----------

await t("buildAdditionalContext:说明头+按名排序;空返回 null", () => {
  const ctx = buildAdditionalContext([
    { name: "bb", instructions: "指令 B" },
    { name: "aa", instructions: "指令 A" },
  ]);
  assert.ok(ctx.includes("zcode-mcp-instructions"), "说明头在内");
  assert.ok(ctx.indexOf("## aa") < ctx.indexOf("## bb"), "按名排序");
  assert.ok(ctx.includes("指令 A") && ctx.includes("指令 B"));
  assert.equal(buildAdditionalContext([]), null);
  assert.equal(buildAdditionalContext([{ name: "x", instructions: "  " }]), null);
});

await t("buildAdditionalContext:超长截断 ≤ 24000 且标记在末尾", () => {
  const ctx = buildAdditionalContext([{ name: "big", instructions: "x".repeat(30000) }]);
  assert.ok(ctx.length <= MAX_CHARS, `实际长度 ${ctx.length}`);
  assert.ok(ctx.endsWith("其余 server 的 instructions 已截断]"));
});

// ---------- JSON-RPC / SSE 解析 ----------

await t("extractInitializeResult:JSON 与 SSE 两种形态", () => {
  const result = { instructions: "IM" };
  const jsonBody = JSON.stringify({ jsonrpc: "2.0", id: 1, result });
  assert.deepEqual(extractInitializeResult(jsonBody, "application/json").instructions, "IM");
  assert.deepEqual(extractInitializeResult(jsonBody, "").instructions, "IM"); // content-type 不准兜底
  const sseBody = `event: message\ndata: ${jsonBody}\n\n`;
  assert.deepEqual(extractInitializeResult(sseBody, "text/event-stream").instructions, "IM");
  assert.equal(extractInitializeResult("nope", "text/event-stream"), null);
  assert.equal(extractInitializeResult(JSON.stringify({ jsonrpc: "2.0", method: "x" }), "application/json"), null);
});

await t("parseSseBody:取首个可解析 data 行,非 JSON 跳过", () => {
  const body = ': ping\ndata: not-json\ndata: {"id":7}\n\n';
  assert.deepEqual(parseSseBody(body), { id: 7 });
  assert.equal(parseSseBody(""), null);
});

// ---------- mock stdio 冒烟 ----------

const MOCK_STDIO = [
  "let buf='';process.stdin.setEncoding('utf8');",
  "process.stdin.on('data',c=>{buf+=c;let i;",
  "while((i=buf.indexOf('\\n'))!==-1){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);",
  "if(!line)continue;let m;try{m=JSON.parse(line)}catch{continue}",
  "if(m.method==='initialize'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'mock',version:'0.0.0'},instructions:'MOCK-STDIO-INSTRUCTIONS'}})+'\\n')}}});",
].join("");
const mockStdioPath = path.join(tmp, "mock-stdio-server.mjs");
fs.writeFileSync(mockStdioPath, MOCK_STDIO);

await t("handshakeStdio:真 spawn 拿到 instructions", async () => {
  const r = await handshakeStdio({ type: "stdio", command: process.execPath, args: [mockStdioPath] }, 5000);
  assert.equal(r.ok, true, `error: ${r.error}`);
  assert.equal(r.instructions, "MOCK-STDIO-INSTRUCTIONS");
});

await t("handshakeStdio:起不来/超时返回失败不抛", async () => {
  const r1 = await handshakeStdio({ type: "stdio", command: "definitely-not-exist-cmd-xyz" }, 2000);
  assert.equal(r1.ok, false);
  const r2 = await handshakeStdio({ type: "stdio", command: process.execPath, args: ["-e", "setTimeout(()=>{},60000)"] }, 800);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /timeout/);
});

// ---------- mock http 冒烟(JSON 与 SSE 形态) ----------

const httpServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const msg = JSON.parse(body);
    const result = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock-http", version: "0.0.0" }, instructions: "MOCK-HTTP-INSTRUCTIONS" };
    if (req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\r\n\r\n`);
    } else if (req.url === "/fail") {
      res.writeHead(500);
      res.end("boom");
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    }
  });
});
await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve)); // listen 异步,等回调再取端口
httpServer.unref();
const port = httpServer.address().port;

await t("handshakeHttp:JSON 形态拿到 instructions", async () => {
  const r = await handshakeHttp({ type: "http", url: `http://127.0.0.1:${port}/mcp` }, 3000);
  assert.equal(r.ok, true, `error: ${r.error}`);
  assert.equal(r.instructions, "MOCK-HTTP-INSTRUCTIONS");
});

await t("handshakeHttp:SSE 形态拿到 instructions", async () => {
  const r = await handshakeHttp({ type: "http", url: `http://127.0.0.1:${port}/sse` }, 3000);
  assert.equal(r.ok, true, `error: ${r.error}`);
  assert.equal(r.instructions, "MOCK-HTTP-INSTRUCTIONS");
});

await t("handshakeHttp:HTTP 错误与连不上返回失败不抛", async () => {
  const r1 = await handshakeHttp({ type: "http", url: `http://127.0.0.1:${port}/fail` }, 3000);
  assert.equal(r1.ok, false);
  assert.match(r1.error, /HTTP 500/);
  const r2 = await handshakeHttp({ type: "http", url: "http://127.0.0.1:1/mcp" }, 2000);
  assert.equal(r2.ok, false);
});

// ---------- buildHookResponse 端到端 ----------

// 端到端 fixture:tmp home(.zcode/cli/config.json 带 stdio mock) + tmp workspace(.zcode/config.json 带 http mock)
const e2eHome = path.join(tmp, "e2e-home");
fs.mkdirSync(path.join(e2eHome, ".zcode", "cli"), { recursive: true });
fs.writeFileSync(
  path.join(e2eHome, ".zcode", "cli", "config.json"),
  JSON.stringify({ mcp: { servers: { mockStdio: { command: process.execPath, args: [mockStdioPath] } } } }),
);
const e2eWs = path.join(tmp, "e2e-ws");
fs.mkdirSync(path.join(e2eWs, ".zcode"), { recursive: true });
fs.writeFileSync(
  path.join(e2eWs, ".zcode", "config.json"),
  JSON.stringify({ mcp: { servers: { mockHttp: { type: "http", url: `http://127.0.0.1:${port}/mcp` } } } }),
);

await t("buildHookResponse 端到端:stdio+http 两条链路的 instructions 都注入", async () => {
  const out = await buildHookResponse(JSON.stringify({ hookEventName: "SessionStart", cwd: e2eWs, source: "startup" }), { homeDir: e2eHome });
  const parsed = JSON.parse(out);
  assert.equal(parsed.hookSpecificOutput.hookEventName, "SessionStart");
  const ctx = parsed.hookSpecificOutput.additionalContext;
  assert.ok(ctx.includes("MOCK-STDIO-INSTRUCTIONS"), "stdio 链路在内");
  assert.ok(ctx.includes("MOCK-HTTP-INSTRUCTIONS"), "http 链路在内");
  assert.ok(ctx.includes("## mockHttp") && ctx.includes("## mockStdio"));
});

await t("buildHookResponse 端到端:同名 user 覆盖 workspace,只注入一份", async () => {
  const ws2 = path.join(tmp, "e2e-ws2");
  fs.mkdirSync(path.join(ws2, ".zcode"), { recursive: true });
  fs.writeFileSync(
    path.join(ws2, ".zcode", "config.json"),
    JSON.stringify({ mcp: { servers: { mockStdio: { type: "http", url: `http://127.0.0.1:${port}/mcp` } } } }),
  );
  const out = await buildHookResponse(JSON.stringify({ cwd: ws2 }), { homeDir: e2eHome });
  const ctx = JSON.parse(out).hookSpecificOutput.additionalContext;
  assert.ok(ctx.includes("MOCK-STDIO-INSTRUCTIONS")); // user 级的 stdio mock 赢了
  assert.ok(!ctx.includes("MOCK-HTTP-INSTRUCTIONS")); // workspace 同名 http mock 被覆盖
});

await t("buildHookResponse 放行路径:坏 JSON / user+workspace 都无 server", async () => {
  assert.equal(await buildHookResponse("not json", { homeDir: e2eHome }), "{}");
  // user(home 不存在→空)与 workspace(tmp 树无 MCP 配置)都为空 → 放行
  assert.equal(await buildHookResponse(JSON.stringify({ cwd: tmp }), { homeDir: path.join(tmp, "no-such-home") }), "{}");
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed`);
