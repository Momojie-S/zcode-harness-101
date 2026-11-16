// 纯函数单元测试:node test-inject.mjs 直接跑,不依赖 ZCode 环境
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { buildHookResponse, LOADER } from "./scripts/inject-env.mjs";

let passed = 0;
function t(name, fn) {
  fn();
  passed++;
  console.log("ok -", name);
}

t("非 Bash 工具放行", () => {
  assert.equal(buildHookResponse(JSON.stringify({ tool_name: "Read", tool_input: { command: "x" } })), "{}");
});

t("Bash 命令被拼接 loader,原命令原样保留", () => {
  const r = JSON.parse(buildHookResponse(JSON.stringify({ tool_name: "Bash", tool_input: { command: "printenv FOO", timeout: 120 } })));
  const c = r.hookSpecificOutput.updatedInput.command;
  assert.ok(c.startsWith(LOADER + "\n"), "loader 在首行");
  assert.ok(c.endsWith("\nprintenv FOO"), "原命令原样在 loader 之后");
  assert.equal(r.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(r.hookSpecificOutput.updatedInput.timeout, 120, "其余 toolInput 字段保留");
});

t("字段名驼峰拼法同样识别", () => {
  const r = JSON.parse(buildHookResponse(JSON.stringify({ toolName: "Bash", toolInput: { command: "ls" } })));
  assert.notEqual(r, {});
});

t("多行命令整段保留", () => {
  const cmd = "cd /tmp\nfor i in 1 2 3; do\necho $i\ndone";
  const r = JSON.parse(buildHookResponse(JSON.stringify({ tool_name: "Bash", tool_input: { command: cmd } })));
  assert.ok(r.hookSpecificOutput.updatedInput.command.endsWith("\n" + cmd));
});

t("空命令/坏 JSON/空 stdin 放行", () => {
  assert.equal(buildHookResponse(""), "{}");
  assert.equal(buildHookResponse("not json"), "{}");
  assert.equal(buildHookResponse(JSON.stringify({ tool_name: "Bash", tool_input: { command: "" } })), "{}");
});

t("loader 自身可被 bash 语法解析(整段改写命令 bash -n 冒烟)", () => {
  const full = LOADER + "\necho ok";
  execFileSync("bash", ["-n", "-c", full], { stdio: "pipe" });
});

console.log(`\n${passed} passed`);
