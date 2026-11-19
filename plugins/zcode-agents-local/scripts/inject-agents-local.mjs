#!/usr/bin/env node
// zcode-agents-local — ZCode SessionStart 钩子
// 作用:ZCode 原生只加载 ~/.zcode/AGENTS.md 与 workspace 的 AGENTS.md,gitignore 的个人指令文件
//      AGENTS.local.md 没有任何加载通道;本钩子在会话启动时读 workspace 的 AGENTS.local.md,
//      经 additionalContext 注入会话早期上下文(机制见 docs/design/overview.md)。
// 契约(stdin): { hookEventName:"SessionStart", cwd:<会话工作目录>, source:"startup|resume|clear|compact", ... }
//       stdout: { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "<说明头+文件内容>" } }
//       文件不存在/空/读失败/任何解析失败都输出 {}(onError: allow),回到无注入的原生行为。
// 上限:ZCode 对单条 additionalContext 超 24000 字符会静默截断加 "...";本脚本先自行截断并加显式标记。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FILE_NAME = "AGENTS.local.md";
// ZCode 端截断上限(bundle 里 boc=24e3);预留截断标记的位置,保证最终串 ≤ 24000
export const MAX_CHARS = 24000;
export const TRUNCATION_MARK = "\n\n[AGENTS.local.md 超过 24000 字符上限，已截断；完整内容请直接读文件]";

// workspace 定位 fallback 链:stdin cwd(ZCode 必带)→ 环境变量 → 进程 cwd
export function resolveWorkspaceDir(payload) {
  const cwd = payload?.cwd;
  if (typeof cwd === "string" && cwd.trim()) return cwd;
  return process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

// 从 startDir 向上逐级找 AGENTS.local.md;每层先看文件、再看是否项目根——
// 遇到含 .git 的目录(项目根)或文件系统根停止,对齐原生 AGENTS.md 的向上搜索语义(越过根不再外溢)
export function findAgentsLocal(startDir) {
  let d = path.resolve(startDir);
  for (;;) {
    const f = path.join(d, FILE_NAME);
    try {
      if (fs.statSync(f).isFile()) return f;
    } catch { /* 该层没有,继续向上 */ }
    const parent = path.dirname(d);
    if (fs.existsSync(path.join(d, ".git")) || parent === d) return null;
    d = parent;
  }
}

// 说明头 + 文件正文(utf8,去 BOM,CRLF 归一 LF);总长超 MAX_CHARS 时截断并附显式标记
export function buildAdditionalContext(content) {
  const header = `以下是本 workspace 的 ${FILE_NAME} 内容（个人指令，gitignore 不提交；由 zcode-agents-local 插件在会话启动时注入）：\n\n`;
  const body = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  let ctx = header + body;
  if (ctx.length > MAX_CHARS) {
    ctx = ctx.slice(0, MAX_CHARS - TRUNCATION_MARK.length) + TRUNCATION_MARK;
  }
  return ctx;
}

export function buildHookResponse(rawText) {
  const passthrough = "{}";
  if (!rawText || !rawText.trim()) return passthrough;
  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch {
    return passthrough;
  }
  let file;
  try {
    file = findAgentsLocal(resolveWorkspaceDir(payload));
  } catch {
    return passthrough;
  }
  if (!file) return passthrough;
  let content;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return passthrough;
  }
  if (!content.trim()) return passthrough;
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: buildAdditionalContext(content) },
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
