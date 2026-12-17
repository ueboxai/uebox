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

export async function runCodex(home, copy, noProbe = false) {
  const request =
    prompt +
    (noProbe
      ? '工程没有预埋测试，请先走近、按键、观察提示和门板，再修复并复测所有门、远处和锁门。给出关键画面。只用虚幻盒子工具，不使用脚本或命令行。'
      : '')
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
    child.stdin.on('error', () => {}).end(request)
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
    prompt: request,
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
export function judgeAutonomous(level, calls, log, noProbe = false) {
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
  if (noProbe) {
    const firstEdit = own.findIndex((c) =>
      ['blueprint_set_property', 'ue_set_property'].includes(c.tool)
    )
    const playedBefore =
      firstEdit > 0 &&
      own
        .slice(0, firstEdit)
        .some(
          (c) =>
            c.tool === 'ue_playtest' &&
            c.receipt?.scenario?.samples?.some((s) => s.key === 'E' && s.player_input)
        )
    if (!playedBefore) throw new Error('No autonomous input before saving')
    const samples = own
      .slice(saved + 1)
      .filter((c) => c.tool === 'ue_playtest')
      .flatMap((c) => {
        checkPlay(level, { name: c.tool, structured: c.receipt })
        return ['observed', 'passed'].includes(c.receipt.scenario?.status) &&
          !c.receipt.blueprint_errors?.length
          ? c.receipt.scenario.samples
          : []
      })
    const verified = []
    const count = level === 'Team' ? 12 : 1
    for (let i = 1; i <= count; i++) {
      const presses = samples.filter(
        (s) => s.target === 'Door_' + String(i).padStart(2, '0') && s.key === 'E' && s.player_input
      )
      if (
        presses.some((s) => s.distance_xy > 200 && s.values['Panel.yaw'] === 0) &&
        presses.some(
          (s) =>
            s.distance_xy <= 200 &&
            Number.isFinite(s.values['Panel.yaw']) &&
            Math.abs(s.values['Panel.yaw'] - (i === 12 ? 0 : 90)) < 0.1
        )
      )
        verified.push(i)
    }
    return { passed: verified.length === count, verified }
  }
  const last = log.lastIndexOf('LogTemp: Display: DB_BEGIN')
  if (last < 0) throw new Error('Missing autonomous PIE samples')
  return judge(level, log.slice(last))
}
