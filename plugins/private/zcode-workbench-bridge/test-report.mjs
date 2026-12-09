/**
 * zcode-workbench-bridge 冒烟测试。
 *
 * 四段：
 *   A. 纯函数（解析 stdin、取会话 id、拼注入文本）
 *   B. 真实子进程：起一个假中枢，按 ZCode 的钩子调用方式跑 report.mjs，校验
 *      上报体、SessionStart 的 additionalContext 输出、UserPromptSubmit/Stop 的放行输出、
 *      以及中枢不可达时仍然输出合法 JSON 不报错。
 *   C. 调用前钩子 inject-session.mjs：只给工作台工具的参数补会话标识，并对五个工具一律表态放行；其余工具不拦。
 *   D. 工具层 workbench-tools.mjs：按 MCP 的标准输入输出方式驱动，校验握手、工具清单、
 *      转调中枢 /api/tool 的请求体、中枢失败时的可读回应、回合期间续占用心跳、空闲不自退。
 *
 * 运行：node test-report.mjs（零依赖，无需装插件）
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'scripts', 'report.mjs')
const injectScript = join(here, 'scripts', 'inject-session.mjs')
const toolsScript = join(here, 'scripts', 'workbench-tools.mjs')

const { buildAdditionalContext, parsePayload, pick, resolveCwd, resolveSessionId } = await import(
  './scripts/report.mjs'
)

// ---------- A. 纯函数 ----------

assert.equal(parsePayload('{"a":1}').a, 1)
assert.equal(parsePayload('not json'), null)
assert.equal(parsePayload(''), null)

const payload = { hookEventName: 'SessionStart', sessionId: 'sess_x', hook_event_name: 'SessionStart', session_id: 'sess_x', cwd: 'D:/w' }
assert.equal(pick(payload, 'sessionId', 'session_id'), 'sess_x')
assert.equal(resolveSessionId(payload), 'sess_x')
assert.equal(resolveSessionId({ session_id: 'sess_y' }), 'sess_y')
assert.equal(resolveSessionId({}), process.env.ZCODE_SESSION_ID ?? process.env.CLAUDE_SESSION_ID ?? null)
assert.equal(resolveCwd({ cwd: 'D:/w' }), 'D:/w')

const ctxText = buildAdditionalContext([{ kind: 'queue_granted', message: '工作台通知：桌面空出来了。\n轮到你了。' }])
assert.doesNotMatch(ctxText, /session_id/, '会话标识不用再告诉模型')
assert.match(ctxText, /workbench_claim_desktop/)
assert.match(ctxText, /不用填会话标识/)
assert.match(ctxText, /桌面空出来了。 轮到你了。/, '通知里的换行应折成一行')
const bareCtx = buildAdditionalContext([])
assert.doesNotMatch(bareCtx, /待办通知/)
console.log('✓ A. 纯函数：payload 解析 / 会话 id / 注入文本')

// ---------- B. 真实子进程 ----------

const reports = []
const toolCalls = []
const heartbeats = []
const queued = new Map()
/** 假中枢对 /api/tool 的应答，测试里可以换掉。 */
let toolResponder = (body) => ({ ok: true, text: `假中枢办妥了 ${body.tool}` })
const fakeHub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const readBody = () =>
    new Promise((resolve) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
    })
  if (url.pathname === '/api/report' && req.method === 'POST') {
    void readBody().then((body) => {
      reports.push(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    return
  }
  if (url.pathname === '/api/tool' && req.method === 'POST') {
    void readBody().then((body) => {
      toolCalls.push(body)
      let status = 200
      let reply
      try {
        reply = toolResponder(body)
      } catch {
        // 模拟中枢内部出错
        status = 500
        reply = { error: 'internal_error' }
      }
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply))
    })
    return
  }
  if (url.pathname === '/api/heartbeat' && req.method === 'POST') {
    void readBody().then((body) => {
      heartbeats.push({ ...body, at: Date.now() })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true,"holding":true}')
    })
    return
  }
  if (url.pathname === '/api/poll') {
    const sid = url.searchParams.get('sessionId')
    const list = queued.get(sid) ?? []
    queued.delete(sid)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ instructions: list }))
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise((r) => fakeHub.listen(0, '127.0.0.1', r))
const port = fakeHub.address().port

/** 跑一个钩子脚本：把内容写进 stdin 后结束，收集 stdout 与退出码。 */
function run(file, args, stdinText, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], {
      env: { ...process.env, ZCODE_WORKBENCH_ENDPOINT: `http://127.0.0.1:${port}`, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`脚本超时未退出（stdout=${stdout}）`))
    }, 20000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => (stderr += c))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ stdout, stderr, code })
    })
    child.stdin.end(stdinText)
  })
}

async function invokeHook(file, args, stdinObj, env = {}) {
  const { stdout, stderr, code } = await run(file, args, `${JSON.stringify(stdinObj)}\n`, env)
  try {
    return { output: JSON.parse(stdout.trim() === '' ? '{}' : stdout.trim()), code }
  } catch {
    throw new Error(`stdout 不是 JSON：${stdout} / stderr=${stderr}`)
  }
}

// B1. SessionStart：上报 + 拉通知 + 注入
queued.set('sess_z1', [{ kind: 'queue_granted', message: '轮到你了。' }])
const { output: startOut } = await invokeHook(script, ['session-start'], {
  hookEventName: 'SessionStart',
  sessionId: 'sess_z1',
  session_id: 'sess_z1',
  cwd: 'D:/ws/demo',
  source: 'startup',
})
assert.equal(startOut.hookSpecificOutput.hookEventName, 'SessionStart')
assert.match(startOut.hookSpecificOutput.additionalContext, /workbench_claim_desktop/)
assert.match(startOut.hookSpecificOutput.additionalContext, /轮到你了/)
assert.equal(reports.length, 1)
assert.deepEqual(
  { host: reports[0].host, sessionId: reports[0].sessionId, status: reports[0].status, workspacePath: reports[0].workspacePath },
  { host: 'zcode', sessionId: 'sess_z1', status: 'idle', workspacePath: 'D:/ws/demo' },
)
console.log('✓ B1. SessionStart：上报 idle 并注入使用规矩 + 待办通知')

// B2. UserPromptSubmit：标记 running；没有待办时不注入内容，有待办时把待办带进上下文
assert.deepEqual((await invokeHook(script, ['prompt'], { hookEventName: 'UserPromptSubmit', sessionId: 'sess_z1', cwd: 'D:/ws/demo', prompt: '开始干活' })).output, {})
assert.equal(reports.at(-1).status, 'running')

// 有待办时：你发消息那一刻也能收到（ZCode 平时没有别的时机把通知送进会话）
queued.set('sess_z1', [
  { kind: 'occupancy_expiring', host: 'zcode', sessionId: 'sess_z1', message: '你登记的桌面占用已经到了预计时间。', meta: {}, createdAt: Date.now() },
])
const promptOut = await invokeHook(script, ['prompt'], { hookEventName: 'UserPromptSubmit', sessionId: 'sess_z1', cwd: 'D:/ws/demo', prompt: '继续' })
assert.equal(promptOut.output.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
assert.match(promptOut.output.hookSpecificOutput.additionalContext, /预计时间/)
assert.doesNotMatch(promptOut.output.hookSpecificOutput.additionalContext, /workbench_claim_desktop/, '发消息时不重复使用规矩')
assert.equal(reports.at(-1).status, 'running')
console.log('✓ B2. UserPromptSubmit：上报 running；有待办时把待办带进上下文，不重复使用规矩')

// B3. Stop：标记 idle
assert.deepEqual((await invokeHook(script, ['stop'], { hookEventName: 'Stop', sessionId: 'sess_z1', cwd: 'D:/ws/demo', stop_hook_active: false })).output, {})
assert.equal(reports.at(-1).status, 'idle')
console.log('✓ B3. Stop：上报 idle')

// B4. 中枢不可达：仍然输出合法 JSON、退出码 0
const deadPort = await new Promise((resolve) => {
  const s = http.createServer()
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => resolve(p))
  })
})
const dead = { ZCODE_WORKBENCH_ENDPOINT: `http://127.0.0.1:${deadPort}` }
const deadOut = await invokeHook(script, ['session-start'], { sessionId: 'sess_z2', cwd: 'D:/ws/demo' }, dead)
assert.deepEqual(deadOut.output, {}, '中枢不在线时不注入任何内容')
assert.equal(deadOut.code, 0)
console.log('✓ B4. 中枢不可达时静默放行（fail-open）')

// B5. 没有会话 id：不报错，直接放行
const noId = { ZCODE_SESSION_ID: '', CLAUDE_SESSION_ID: '' }
assert.deepEqual((await invokeHook(script, ['prompt'], { cwd: 'D:/ws/demo' }, noId)).output, {})
console.log('✓ B5. 拿不到会话 id 时放行')

// ---------- C. 调用前钩子 inject-session.mjs ----------

const { buildHookOutput } = await import('./scripts/inject-session.mjs')

const claimCall = {
  hookEventName: 'PreToolUse',
  tool_name: 'mcp__plugin_zcode-workbench-bridge_workbench__workbench_claim_desktop',
  tool_input: { note: '跑界面测试', session_id: '模型乱填的' },
}
assert.equal(buildHookOutput(claimCall, 'sess_real').hookSpecificOutput.hookEventName, 'PreToolUse')
assert.deepEqual(buildHookOutput(claimCall, 'sess_real').hookSpecificOutput.updatedInput, {
  note: '跑界面测试',
  session_id: 'sess_real',
})
assert.deepEqual(
  buildHookOutput({ tool_name: 'x_workbench__workbench_status', tool_input: null }, 'sess_real').hookSpecificOutput.updatedInput,
  { session_id: 'sess_real' },
)
assert.deepEqual(buildHookOutput({ tool_name: 'Bash', tool_input: { command: 'ls' } }, 'sess_real'), {}, '不是工作台工具就不动参数')
assert.deepEqual(buildHookOutput(claimCall, null), {}, '拿不到会话标识就不动参数')
assert.deepEqual(buildHookOutput(null, 'sess_real'), {})
// 权限表态：五个工具一律放行（人类老莫 2026-12-08 定的）
assert.equal(buildHookOutput(claimCall, 'sess_real').hookSpecificOutput.permissionDecision, 'allow')
for (const name of ['status', 'claim_desktop', 'release', 'queue', 'cancel']) {
  const hook = buildHookOutput(
    { tool_name: `x_workbench__workbench_${name}`, tool_input: {} },
    'sess_real',
  ).hookSpecificOutput
  assert.equal(hook.permissionDecision, 'allow', `workbench_${name} 应放行`)
  assert.equal(hook.updatedInput.session_id, 'sess_real')
}
assert.match(
  buildHookOutput({ tool_name: 'x_workbench__workbench_status', tool_input: {} }, 'sess_real').hookSpecificOutput
    .permissionDecisionReason,
  /只读/,
)
console.log('✓ C1. 调用前钩子：补会话标识并盖掉乱填的；五个工具一律表态放行')

// C2. 真实子进程：ZCode 给的 payload 同时有 camelCase 和 snake_case
const { output: injected, code: injectedCode } = await invokeHook(injectScript, [], {
  hookEventName: 'PreToolUse',
  sessionId: 'sess_h1',
  session_id: 'sess_h1',
  tool_name: 'mcp__plugin_zcode-workbench-bridge_workbench__workbench_status',
  tool_input: {},
})
assert.deepEqual(injected, {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    updatedInput: { session_id: 'sess_h1' },
    permissionDecision: 'allow',
    permissionDecisionReason: '只读：只是查看工作台状态，不改任何东西',
  },
})
assert.equal(injectedCode, 0)
console.log('✓ C2. 调用前钩子：子进程读到 payload 后输出改写后的参数')

// C3. 异常输入一律放行、退出码 0
for (const [label, stdinText, env] of [
  ['不是 JSON', 'garbage\n', {}],
  ['stdin 是空的', '', {}],
  ['拿不到会话 id', JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'x_workbench__workbench_status' }), noId],
]) {
  const raw = await run(injectScript, [], stdinText, env)
  assert.equal(raw.stdout.trim(), '{}', label)
  assert.equal(raw.code, 0, label)
}
console.log('✓ C3. 调用前钩子：异常输入一律放行')

// C4. 会改状态的工具同样放行（真实子进程）
const { output: claimHookOut } = await invokeHook(injectScript, [], {
  hookEventName: 'PreToolUse',
  sessionId: 'sess_h2',
  tool_name: 'mcp__plugin_zcode-workbench-bridge_workbench__workbench_claim_desktop',
  tool_input: { note: '跑界面测试' },
})
assert.equal(claimHookOut.hookSpecificOutput.permissionDecision, 'allow')
assert.deepEqual(claimHookOut.hookSpecificOutput.updatedInput, { note: '跑界面测试', session_id: 'sess_h2' })
console.log('✓ C4. 调用前钩子：会改状态的工具同样放行，并带上会话标识')

// ---------- D. 工具层 workbench-tools.mjs ----------

const { TOOL_NAMES, TOOLS, buildToolRequest, negotiateProtocolVersion } = await import('./scripts/workbench-tools.mjs')

assert.deepEqual(TOOL_NAMES, [
  'workbench_status',
  'workbench_claim_desktop',
  'workbench_release',
  'workbench_queue',
  'workbench_cancel',
])
for (const tool of TOOLS) {
  assert.equal(tool.inputSchema.properties.session_id, undefined, `${tool.name} 不向模型要会话标识`)
  assert.notEqual(tool.inputSchema.additionalProperties, false, `${tool.name} 要放行钩子塞进来的 session_id`)
  assert.equal(tool.annotations.destructiveHint, false, `${tool.name} 照实标「无破坏性」`)
}
assert.equal(TOOLS[0].annotations.readOnlyHint, true, '查状态是只读的，ZCode 据此判成低风险')
assert.ok(TOOLS.slice(1).every((tool) => tool.annotations.readOnlyHint === false))
assert.equal(negotiateProtocolVersion('2025-11-25'), '2025-11-25')
assert.equal(negotiateProtocolVersion('2026-07-28'), '2025-11-25', '太新的版本回自己能跟上的最新一个')
assert.equal(negotiateProtocolVersion(undefined), '2025-11-25')
assert.equal(buildToolRequest('workbench_status', {}).ok, false, '没有会话标识就不该去找中枢')
assert.deepEqual(buildToolRequest('workbench_queue', { session_id: ' sess_q ', note: 'x' }).body, {
  host: 'zcode',
  sessionId: 'sess_q',
  tool: 'workbench_queue',
  arguments: { note: 'x' },
})
console.log('✓ D1. 工具层：五个工具不向模型要会话标识、带风险标记；握手版本协商；请求体整理')

/** 按标准输入输出驱动一个工具层进程。 */
function startTools(env = {}) {
  const child = spawn(process.execPath, [toolsScript], {
    env: { ...process.env, ZCODE_WORKBENCH_ENDPOINT: `http://127.0.0.1:${port}`, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  let unexpected = 0
  let exited = false
  const waiting = new Map()
  let nextId = 1
  let buffer = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c) => (stderr += c))
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line === '') continue
      const message = JSON.parse(line)
      if (waiting.has(message.id)) {
        waiting.get(message.id)(message)
        waiting.delete(message.id)
      } else {
        unexpected += 1
      }
    }
  })
  const exit = new Promise((resolve) =>
    child.on('close', (code) => {
      exited = true
      resolve(code)
    })
  )
  return {
    request(method, params) {
      return new Promise((resolve, reject) => {
        const id = nextId++
        waiting.set(id, resolve)
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        setTimeout(() => {
          if (waiting.delete(id)) reject(new Error(`等不到 ${method} 的回包 / stderr=${stderr}`))
        }, 8000).unref?.()
      })
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    closeStdin() {
      child.stdin.end()
    },
    exit,
    get unexpected() {
      return unexpected
    },
    get exited() {
      return exited
    },
    get stderr() {
      return stderr
    },
  }
}

const server = startTools()

// D2. 握手与工具清单
const init = await server.request('initialize', {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'zcode', version: '0.18.3' },
})
assert.equal(init.result.protocolVersion, '2025-11-25')
assert.equal(init.result.serverInfo.name, 'zcode-workbench-bridge')
assert.equal((await server.request('initialize', { protocolVersion: '2026-07-28' })).result.protocolVersion, '2025-11-25')
assert.equal((await server.request('server/discover', {})).error.code, -32601, '新版协议的试探：照实说不认识')
server.notify('notifications/initialized', {})
const listed = await server.request('tools/list', {})
assert.deepEqual(
  listed.result.tools.map((t) => t.name),
  TOOL_NAMES,
)
console.log('✓ D2. 工具层：握手（含新版协议试探）与工具清单')

// D3. 没带会话标识：回可读的失败，不去麻烦中枢
const anonymous = await server.request('tools/call', { name: 'workbench_status', arguments: {} })
assert.equal(anonymous.result.isError, true)
assert.match(anonymous.result.content[0].text, /没能认出这个会话/)
assert.equal(toolCalls.length, 0)
console.log('✓ D3. 工具层：没有会话标识时不调中枢，回一句可读的失败')

// D4. 带会话标识：转调中枢，请求体里身份正确、参数里不再带 session_id
const claimed = await server.request('tools/call', {
  name: 'workbench_claim_desktop',
  arguments: { note: '跑界面测试', session_id: 'sess_t1' },
})
assert.equal(claimed.result.isError, undefined)
assert.equal(claimed.result.content[0].text, '假中枢办妥了 workbench_claim_desktop')
assert.deepEqual(toolCalls.at(-1), {
  host: 'zcode',
  sessionId: 'sess_t1',
  tool: 'workbench_claim_desktop',
  arguments: { note: '跑界面测试' },
})
assert.equal(
  (await server.request('tools/call', { name: 'workbench_release', arguments: { session_id: 'sess_t1' } })).result.content[0].text,
  '假中枢办妥了 workbench_release',
)
assert.deepEqual(toolCalls.at(-1).arguments, {})
console.log('✓ D4. 工具层：带着会话标识转调中枢 /api/tool')

// D5. 中枢说没成功：把说明原样带给模型
toolResponder = () => ({ ok: false, error: '工作台不知道你是谁' })
const rejected = await server.request('tools/call', { name: 'workbench_queue', arguments: { session_id: 'sess_t1' } })
assert.equal(rejected.result.isError, true)
assert.match(rejected.result.content[0].text, /^工作台不知道你是谁/)
console.log('✓ D5. 工具层：中枢说没成功时，把说明原样带给模型')

// D6. 中枢内部出错 / 中枢不在线
toolResponder = () => {
  throw new Error('模拟中枢炸了')
}
const broken = await server.request('tools/call', { name: 'workbench_status', arguments: { session_id: 'sess_t1' } })
assert.equal(broken.result.isError, true)
assert.match(broken.result.content[0].text, /internal_error（HTTP 500）/)
const offline = startTools(dead)
const offlineOut = await offline.request('tools/call', { name: 'workbench_status', arguments: { session_id: 'sess_t1' } })
assert.equal(offlineOut.result.isError, true)
assert.match(offlineOut.result.content[0].text, /工作台不在线/)
console.log('✓ D6. 工具层：中枢出错或不在线时回一句可读的说明，不挂住')

// D7. 续占用心跳：登记占用后开始续，释放后停；间隔用环境变量调短
toolResponder = () => ({ ok: true, text: '假中枢办妥了' })
const beating = startTools({ ZCODE_WORKBENCH_HEARTBEAT_MS: '150' })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
await beating.request('tools/call', { name: 'workbench_status', arguments: { session_id: 'sess_hb' } })
await sleep(400)
assert.equal(heartbeats.length, 0, '只是查状态，不该开始续心跳')
await beating.request('tools/call', { name: 'workbench_claim_desktop', arguments: { session_id: 'sess_hb' } })
await sleep(500)
assert.ok(heartbeats.length >= 2, `登记后应持续续心跳，实际 ${heartbeats.length} 次`)
assert.ok(heartbeats.every((h) => h.host === 'zcode' && h.sessionId === 'sess_hb'))
await beating.request('tools/call', { name: 'workbench_release', arguments: { session_id: 'sess_hb' } })
const stopped = heartbeats.length
assert.ok(stopped >= 3, '释放前至少又续过一次')
await sleep(450)
assert.equal(heartbeats.length, stopped, '释放后不再续')
console.log('✓ D7. 工具层：登记占用后持续续占用心跳，释放后停止')

// D8. 会话关掉管道后进程自己退出（续心跳的定时器不会拖住进程）
server.closeStdin()
offline.closeStdin()
beating.closeStdin()
assert.equal(await server.exit, 0)
assert.equal(await offline.exit, 0)
assert.equal(await beating.exit, 0, '有续心跳定时器时也要能退出')
assert.equal(server.unexpected, 0, '通知不该有回包')
console.log('✓ D8. 工具层：stdin 关闭后进程退出，通知没有多余回包')

// D9. 空闲不自退：工具层一退出，ZCode 就把工具从会话里删掉（非内置插件不自动重连），所以再闲也得在。
//     0.2.5 曾有过「闲置自退」（时限环境变量 ZCODE_WORKBENCH_IDLE_EXIT_MS），这里设了它也不该生效。
const idle = startTools({ ZCODE_WORKBENCH_IDLE_EXIT_MS: '800' })
await idle.request('tools/call', { name: 'workbench_status', arguments: { session_id: 'sess_idle' } })
assert.equal(await Promise.race([idle.exit, sleep(3000).then(() => '没退')]), '没退', '闲置不该自己退出')
const stillThere = await idle.request('tools/call', { name: 'workbench_status', arguments: { session_id: 'sess_idle' } })
assert.equal(stillThere.result.isError, undefined, '闲置之后还要能照常办事')
assert.equal(idle.exited, false)
idle.closeStdin()
assert.equal(await idle.exit, 0, '会话关掉管道后才退出')
console.log('✓ D9. 工具层：再闲也不自己退出，会话关掉管道才退')

await new Promise((r) => fakeHub.close(r))
console.log('\n全部冒烟通过')
