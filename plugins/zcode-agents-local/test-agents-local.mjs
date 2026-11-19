// 纯函数单元测试:node test-agents-local.mjs 直接跑,不依赖 ZCode 环境
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  FILE_NAME,
  MAX_CHARS,
  buildAdditionalContext,
  buildHookResponse,
  findAgentsLocal,
} from "./scripts/inject-agents-local.mjs";

let passed = 0;
function t(name, fn) {
  fn();
  passed++;
  console.log("ok -", name);
}

// fixture 树(tmp 根放 .git 给向上搜索封底,防测试走出临时目录):
//   tmp/.git/  proj/{.git/, AGENTS.local.md, sub/inner/}  bare/(无文件)  blank/{AGENTS.local.md 纯空白}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-agents-local-test-"));
fs.mkdirSync(path.join(tmp, ".git"));
const proj = path.join(tmp, "proj");
fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
fs.mkdirSync(path.join(proj, "sub", "inner"), { recursive: true });
const CONTENT = "# 个人指令\n- 规则一\n- 规则二\n";
fs.writeFileSync(path.join(proj, FILE_NAME), CONTENT);
const bare = path.join(tmp, "bare");
fs.mkdirSync(bare);
const blank = path.join(tmp, "blank");
fs.mkdirSync(blank);
fs.writeFileSync(path.join(blank, FILE_NAME), "   \n\t\n");

t("空 stdin / 坏 JSON 放行", () => {
  assert.equal(buildHookResponse(""), "{}");
  assert.equal(buildHookResponse("   "), "{}");
  assert.equal(buildHookResponse("not json"), "{}");
});

t("workspace 无 AGENTS.local.md 放行(.git 封底不再向上)", () => {
  assert.equal(findAgentsLocal(bare), null);
  assert.equal(buildHookResponse(JSON.stringify({ hookEventName: "SessionStart", cwd: bare })), "{}");
});

t("命中文件:注入内容含原文,事件名 SessionStart", () => {
  const r = JSON.parse(buildHookResponse(JSON.stringify({ hookEventName: "SessionStart", cwd: proj })));
  assert.equal(r.hookSpecificOutput.hookEventName, "SessionStart");
  const ctx = r.hookSpecificOutput.additionalContext;
  assert.ok(ctx.includes(CONTENT.trim()), "文件原文在内");
  assert.ok(ctx.includes("AGENTS.local.md"), "说明头在内");
});

t("子目录 cwd 向上命中项目根的文件", () => {
  const r = JSON.parse(buildHookResponse(JSON.stringify({ cwd: path.join(proj, "sub", "inner") })));
  assert.ok(r.hookSpecificOutput.additionalContext.includes("- 规则二"));
});

t("cwd 缺失时回落 ZCODE_PROJECT_DIR", () => {
  const prev = process.env.ZCODE_PROJECT_DIR;
  process.env.ZCODE_PROJECT_DIR = proj;
  try {
    const r = JSON.parse(buildHookResponse("{}"));
    assert.ok(r.hookSpecificOutput.additionalContext.includes("- 规则一"));
  } finally {
    if (prev === undefined) delete process.env.ZCODE_PROJECT_DIR;
    else process.env.ZCODE_PROJECT_DIR = prev;
  }
});

t("纯空白文件放行", () => {
  assert.equal(buildHookResponse(JSON.stringify({ cwd: blank })), "{}");
});

t("超长截断:总长 ≤ 24000 且显式标记在末尾", () => {
  const ctx = buildAdditionalContext("x".repeat(30000));
  assert.ok(ctx.length <= MAX_CHARS, `实际长度 ${ctx.length}`);
  assert.ok(ctx.endsWith("已截断；完整内容请直接读文件]"), "截断标记在末尾");
  assert.ok(!buildAdditionalContext(CONTENT).includes("已截断"), "正常长度不打标记");
});

t("BOM 去除与 CRLF 归一化", () => {
  const ctx = buildAdditionalContext("\uFEFF# 标题\r\n- 条目\r\n");
  assert.ok(!ctx.includes("\uFEFF"), "BOM 已去除");
  assert.ok(!ctx.includes("\r"), "CRLF 已归一为 LF");
});

t("脚本入口端到端:stdin 进 JSON 出", () => {
  const out = execFileSync(
    process.execPath,
    [path.join(import.meta.dirname, "scripts", "inject-agents-local.mjs")],
    { input: JSON.stringify({ hookEventName: "SessionStart", cwd: proj }), encoding: "utf8" },
  );
  assert.ok(JSON.parse(out).hookSpecificOutput.additionalContext.includes("- 规则一"));
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed`);
