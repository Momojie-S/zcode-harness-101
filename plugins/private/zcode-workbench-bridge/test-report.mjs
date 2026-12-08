/**
 * zcode-workbench-bridge 冒烟测试。
 *
 * 两段：
 *   A. 纯函数（解析 stdin、取会话 id、拼注入文本）
 *   B. 真实子进程：起一个假中枢，按 ZCode 的钩子调用方式跑 report.mjs，校验
 *      上报体、SessionStart 的 additionalContext 输出、UserPromptSubmit/Stop 的放行输出、
 *      以及中枢不可达时仍然输出合法 JSON 不报错。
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

const ctxText = buildAdditionalContext('sess_x', [
  { kind: 'queue_granted', message: '工作台通知：桌面空出来了。\n轮到你了。' },
])
assert.match(ctxText, /sess_x/)
assert.match(ctxText, /workbench_claim_desktop/)
assert.match(ctxText, /桌面空出来了。 轮到你了。/, '通知里的换行应折成一行')
const bareCtx = buildAdditionalContext('sess_x', [])
assert.doesNotMatch(bareCtx, /待办通知/)
console.log('✓ A. 纯函数：payload 解析 / 会话 id / 注入文本')

// ---------- B. 真实子进程 ----------

const reports = []
const queued = new Map()
const fakeHub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/api/report' && req.method === 'POST') {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      reports.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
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

async function invoke(mode, stdinObj, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, mode], {
      env: { ...process.env, ZCODE_WORKBENCH_ENDPOINT: `http://127.0.0.1:${port}`, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`钩子脚本超时未退出（stdout=${stdout}）`))
    }, 20000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => (stderr += c))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(stdout.trim() === '' ? '{}' : stdout.trim()))
      } catch {
        reject(new Error(`stdout 不是 JSON：${stdout} / stderr=${stderr}`))
      }
    })
    // 照 ZCode 的做法：把事件对象写成一行 JSON 再结束 stdin
    child.stdin.end(`${JSON.stringify(stdinObj)}\n`)
  })
}

// B1. SessionStart：上报 + 拉通知 + 注入
queued.set('sess_z1', [{ kind: 'queue_granted', message: '轮到你了。' }])
const startOut = await invoke('session-start', {
  hookEventName: 'SessionStart',
  sessionId: 'sess_z1',
  session_id: 'sess_z1',
  cwd: 'D:/ws/demo',
  source: 'startup',
})
assert.equal(startOut.hookSpecificOutput.hookEventName, 'SessionStart')
assert.match(startOut.hookSpecificOutput.additionalContext, /sess_z1/)
assert.match(startOut.hookSpecificOutput.additionalContext, /轮到你了/)
assert.equal(reports.length, 1)
assert.deepEqual(
  { host: reports[0].host, sessionId: reports[0].sessionId, status: reports[0].status, workspacePath: reports[0].workspacePath },
  { host: 'zcode', sessionId: 'sess_z1', status: 'idle', workspacePath: 'D:/ws/demo' },
)
console.log('✓ B1. SessionStart：上报 idle 并注入会话标识 + 待办通知')

// B2. UserPromptSubmit：标记 running，不注入内容
const promptOut = await invoke('prompt', { hookEventName: 'UserPromptSubmit', sessionId: 'sess_z1', cwd: 'D:/ws/demo', prompt: '开始干活' })
assert.deepEqual(promptOut, {})
assert.equal(reports.at(-1).status, 'running')
console.log('✓ B2. UserPromptSubmit：上报 running')

// B3. Stop：标记 idle
const stopOut = await invoke('stop', { hookEventName: 'Stop', sessionId: 'sess_z1', cwd: 'D:/ws/demo', stop_hook_active: false })
assert.deepEqual(stopOut, {})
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
const deadOut = await invoke('session-start', { sessionId: 'sess_z2', cwd: 'D:/ws/demo' }, {
  ZCODE_WORKBENCH_ENDPOINT: `http://127.0.0.1:${deadPort}`,
})
assert.deepEqual(deadOut, {}, '中枢不在线时不注入任何内容')
console.log('✓ B4. 中枢不可达时静默放行（fail-open）')

// B5. 没有会话 id：不报错，直接放行
const noIdOut = await invoke('prompt', { cwd: 'D:/ws/demo' }, { ZCODE_SESSION_ID: '', CLAUDE_SESSION_ID: '' })
assert.deepEqual(noIdOut, {})
console.log('✓ B5. 拿不到会话 id 时放行')

await new Promise((r) => fakeHub.close(r))
console.log('\n全部冒烟通过')
