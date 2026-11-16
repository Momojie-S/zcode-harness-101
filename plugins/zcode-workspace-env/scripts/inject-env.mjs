#!/usr/bin/env node
// zcode-workspace-env — ZCode PreToolUse 钩子
// 作用:桌面版会话不给 Bash 命令注入 workspace .env(CLI 形态原生支持,桌面版没有——见 docs/design/overview.md),
//      本钩子给每条 Bash 命令前拼接一行 loader:从命令执行目录向上找最近 .env,加载其中变量(已有值优先)。
// 契约(stdin,字段名两种拼法都收): { hookEventName, toolName|tool_name, toolInput|tool_input: { command, ... }, ... }
//       stdout: { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...toolInput, command: 新命令 } } }
//       不改写时输出 {}。钩子任何失败都静默放行(onError: allow),回到无注入的原生行为。
// 实证开关:收到 stdin 原文落 %TEMP%/zcode-workspace-env-last-payload.json(契约有出入时看它核对)。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// loader 行(bash,单行,拼在原命令之前;不转义原命令,零侵入):
//   向上找最近 .env → 逐行 KEY=VALUE → 键名合法才收(首字符字母/下划线,余字母数字下划线) → 已有值不覆盖(对齐 ZCode 原生 override:false)
export const LOADER =
  '__zwse() { local f= d="$PWD"; while :; do [ -f "$d/.env" ] && { f="$d/.env"; break; }; [ "$d" = / ] && break; d=$(dirname "$d"); done; ' +
  '[ -n "$f" ] || return 0; while IFS="=" read -r k v; do v="${v%$\'\\r\'}"; case "$k" in ""|"#"*) continue;; esac; ' +
  'case "$k" in [0-9]*|*[!A-Za-z0-9_]*) continue;; esac; [ -v "$k" ] || export "$k=$v"; done < "$f"; }; __zwse';

export function buildHookResponse(rawText) {
  const passthrough = "{}";
  if (!rawText || !rawText.trim()) return passthrough;
  try {
    fs.writeFileSync(path.join(os.tmpdir(), "zcode-workspace-env-last-payload.json"), rawText);
  } catch { /* 调试日志失败不影响主流程 */ }
  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch {
    return passthrough;
  }
  const toolName = payload.tool_name ?? payload.toolName;
  const toolInput = payload.tool_input ?? payload.toolInput;
  const command = toolInput?.command;
  if (toolName !== "Bash" || typeof command !== "string" || !command.trim()) return passthrough;
  const updated = { ...toolInput, command: LOADER + "\n" + command };
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: updated },
  });
}

// 直接执行时才读 stdin(被 test import 时不跑主流程)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch { /* 无 stdin,放行 */ }
  process.stdout.write(buildHookResponse(raw));
}
