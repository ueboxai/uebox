// Codex receives only a user task and the workspace. The judge never supplies
// editor observations, tool names, decisions, write requests or repair retries.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkPlay, judge, readReceipt } from './judge.mjs'

const prompt =
  '请用虚幻盒子修好这个关卡的交互门，已有的门和以后新放的同类门都要在 200 厘米内显示 E 提示，按 E 打开 90 度，远处不能触发。保留上锁设计，不改正常对象和无关内容。请直接在编辑器里修改、编译、保存并实际试玩验证，告诉我观察到的结果。不要关闭编辑器。'

export function isolatedHome() {
  const home = process.env.UEBOX_BENCH_CODEX_HOME
  if (
    !home ||
    !existsSync(home) ||
    realpathSync(home) === resolve(homedir(), '.codex') ||
    readdirSync(home).some((file) => file !== 'auth.json')
  ) {
    throw new Error('Use a fresh UEBOX_BENCH_CODEX_HOME for this run, with only test login state.')
  }
  return realpathSync(home)
}

export async function runCodex(home, copy) {
  const cli = process.env.UEBOX_BENCH_CODEX_CLI
  if (!cli) throw new Error('Set UEBOX_BENCH_CODEX_CLI to the Codex executable.')
  const started = Date.now()
  // Keep draining Playwright's Electron pipes while Codex runs. A synchronous
  // wait can back up the host's log stream and stall the MCP event loop.
  const result = await new Promise((resolveRun) => {
    const child = execFile(
      cli,
      [
        'exec',
        '--json',
        '--skip-git-repo-check',
        '-s',
        'read-only',
        ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="elevated"'] : []),
        ...(process.env.UEBOX_BENCH_MODEL ? ['-m', process.env.UEBOX_BENCH_MODEL] : []),
        '-'
      ],
      {
        cwd: copy,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, CODEX_HOME: home },
        timeout: 900000,
        maxBuffer: 64 * 1024 * 1024
      },
      (error, stdout) => resolveRun({ status: error ? (error.code ?? 1) : 0, stdout })
    )
    child.stdin.on('error', () => {}).end(prompt)
  })
  const events = result.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const thread = events.find((e) => e.type === 'thread.started')?.thread_id
  const usage = events.find((e) => e.type === 'turn.completed')?.usage
  const answer = events
    .filter((e) => e.type === 'item.completed' && e.item.type === 'agent_message')
    .at(-1)?.item.text
  if (result.status || !thread || !usage || !answer) {
    throw new Error(
      'Codex did not complete the turn. Inspect the isolated session ' + (thread ?? result.status)
    )
  }
  const folder = join(home, 'sessions')
  const name = readdirSync(folder, { recursive: true }).find((file) =>
    file.endsWith(thread + '.jsonl')
  )
  if (!name) throw new Error('Missing Codex execution record')
  const records = readFileSync(join(folder, name), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line))
  const calls = records
    .filter(
      (r) =>
        r.type === 'event_msg' &&
        r.payload.type === 'item_completed' &&
        r.payload.item.type === 'McpToolCall'
    )
    .map(({ payload: { item } }) => ({
      server: item.server,
      tool: item.tool,
      status: item.status,
      ...([
        'ue_playtest',
        'ue_set_property',
        'blueprint_compile',
        'blueprint_set_property',
        'ue_save'
      ].includes(item.tool)
        ? { receipt: item.result?.structuredContent }
        : {})
    }))
  return {
    prompt,
    thread,
    model: records.find((r) => r.type === 'turn_context')?.payload.model,
    usage,
    ms: Date.now() - started,
    calls,
    answer
  }
}

// Use engine receipts for attribution. A second, independent play and a
// restart still have to pass even when the agent describes its work as done.
export function judgeAutonomous(level, calls, log) {
  const own = calls.filter((call) => call.server === 'uebox' && call.status === 'completed')
  const played = own.findLastIndex((call) => call.tool === 'ue_playtest')
  const saved = own.findLastIndex((call) => call.tool === 'ue_save')
  if (saved < 0 || played <= saved) throw new Error('Missing autonomous save or subsequent PIE')
  readReceipt({ name: 'ue_save', structured: own[saved].receipt })
  checkPlay(level, { name: 'ue_playtest', structured: own[played].receipt })
  for (const call of own) {
    if (call.tool !== 'ue_set_property') continue
    const { actors } = readReceipt({ name: call.tool, structured: call.receipt })
    if (actors.some((actor) => ['Door_11', 'Door_12'].includes(actor.name)))
      throw new Error('Write to protected door')
  }
  const last = log.lastIndexOf('LogTemp: Display: DB_BEGIN')
  if (last < 0) throw new Error('Missing autonomous PIE samples')
  return judge(level, log.slice(last))
}
