// Real public CLI -> isolated local MCP host -> UnrealAgentLink -> editor PIE.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  copyFileSync,
  unlinkSync
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { _electron as electron } from 'playwright-core'
import { fingerprintOf } from '../eval-project.mjs'
import {
  caseSize,
  checkPlay,
  failureStage,
  judge,
  judgeScenario,
  readReceipt,
  requireTarget,
  verifySeed
} from './judge.mjs'
import { parseChoice, referenceChoice, repairSteps } from './choice.mjs'
import { assess } from './model.mjs'
import { isolatedHome, judgeAutonomous, runCodex } from './autonomous.mjs'
import { commands, observations, parseChanges, requestChanges, verifyState } from './discovery.mjs'

const repo = resolve(import.meta.dirname, '../../..')
const [suiteName, level, sample] = process.argv.slice(2)
const port = sample === 'codex-auto' ? 29880 : level === 'Single' ? 28862 : 28860
caseSize(level)
if (!/^suite-[a-z0-9]{6}$/i.test(suiteName) || !process.env.UE_57_ROOT)
  throw new Error('Need suite id and UE_57_ROOT')
const suite = join(repo, '.tmp/door-bench', suiteName)
const seed = join(suite, 'seed')
const engine = join(process.env.UE_57_ROOT, 'Engine/Binaries/Win64/UnrealEditor.exe')
const cli = join(repo, 'packages/cli/dist/index.js')
const run = mkdtempSync(join(suite, level + '-'))
const profile = join(run, 'host')
const config = join(profile, 'mcp-server.json')
const copy = join(run, 'project')
const project = join(copy, 'DoorBench.uproject')
const stop = join(copy, 'Saved/bench.stop')
const started = Date.now()
let stage = 'connection'
const report = { level, client: 'terminal', project, modelCost: null, steps: [], passed: false }
const discover = ['codex', 'claude'].includes(sample)
const autonomous = sample === 'codex-auto'
const noProbe = autonomous && !existsSync(join(seed, 'Content/Bench/BP_Probe.uasset'))
const codexHome = autonomous ? isolatedHome() : undefined
let choice = discover ? { play: 'ue_playtest' } : referenceChoice(level)
if (autonomous) {
  report.client = sample
} else if (discover) {
  report.client = sample
  report.rounds = []
} else if (sample) {
  if (!/^choice-[a-z0-9]{6}$/i.test(sample)) throw new Error('Invalid choice id')
  const answer = JSON.parse(
    readFileSync(join(repo, '.tmp/door-bench', sample, 'result.json'), 'utf8')
  )
  if (
    answer.level !== level ||
    answer.stage !== 'ready' ||
    !['codex', 'claude'].includes(answer.client)
  )
    throw new Error('Missing or rejected client decision')
  choice = parseChoice(level, JSON.stringify(answer.choice))
  report.client = answer.client
  report.clientMs = answer.ms
  report.modelCost = answer.costUsd
  report.sample = sample
}
const save = () => writeFileSync(join(run, 'report.json'), JSON.stringify(report, null, 2))
console.log(run)

function snapshot(root) {
  const entries = []
  function add(file) {
    entries.push({
      relPath: file.replaceAll('\\', '/'),
      sha256: createHash('sha256')
        .update(readFileSync(join(root, file)))
        .digest('hex')
    })
  }
  function walk(relative) {
    const dir = join(root, relative)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('Unsupported project link')
      const file = join(relative, entry.name)
      if (entry.isDirectory()) walk(file)
      else add(file)
    }
  }
  for (const folder of ['Content', 'Config', 'Source']) walk(folder)
  return {
    hash: createHash('sha256').update(fingerprintOf(entries)).digest('hex'),
    descriptor: createHash('sha256')
      .update(readFileSync(join(root, 'DoorBench.uproject')))
      .digest('hex'),
    assets: new Map(
      entries.filter((e) => /\.(uasset|umap)$/i.test(e.relPath)).map((e) => [e.relPath, e.sha256])
    )
  }
}

function invoke(args, data) {
  const now = Date.now()
  const result = spawnSync(
    process.execPath,
    [
      cli,
      ...args,
      '--project',
      project,
      '--config',
      config,
      '--json',
      ...(data ? ['--args-file', '-', '--allow-write'] : [])
    ],
    {
      input: data ? JSON.stringify(data) : undefined,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 200000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, UEBOX_TOKEN: '', UEBOX_URL: '' }
    }
  )
  if (result.error) throw result.error
  const response = JSON.parse(result.stdout)
  const code = response.error?.code
  report.steps.push({
    command: args.join(' '),
    tools: data?.steps.map((s) => s.name),
    ms: Date.now() - now,
    code,
    ok: response.ok
  })
  save()
  console.log(args.slice(0, 3).join(' '), code ?? 'OK')
  if (result.status !== 0 || !response.ok) {
    stage = failureStage(code, stage)
    throw new Error((code ?? 'CLI error') + ' ' + (response.error?.message ?? ''))
  }
  if (args[1] !== 'coverage') requireTarget(response, copy)
  return response.data
}

function batch(steps) {
  stage = 'selection'
  const plan = invoke(['tools', 'batch', '--dry-run'], { steps })
  if (
    plan.steps.length !== steps.length ||
    !plan.steps.every((step, i) => step.projectScoped && step.name === steps[i].name)
  )
    throw new Error('Unscoped or missing tool')
  stage = 'engine'
  const result = invoke(['tools', 'batch'], { steps })
  if (
    result.completed !== steps.length ||
    result.results.length !== steps.length ||
    !result.results.every((step, i) => step.name === steps[i].name)
  )
    throw new Error('Incomplete tool results')
  return result.results
}

async function editor(phase, execute) {
  stage = 'connection'
  const log = join(
    autonomous ? join(copy, 'Saved/Logs') : run,
    noProbe ? 'DoorBench.log' : phase + '.log'
  )
  const proc = spawn(
    engine,
    [
      project,
      '/Game/Bench/' + level,
      '-RenderOffscreen',
      '-nosound',
      '-NoSplash',
      '-NoAnalytics',
      '-NoLiveCoding',
      '-NoP4',
      '-NoRestoreOpenAssetTabs',
      ...(noProbe ? [] : ['-DoorBenchProbe']),
      '-abslog=' + log,
      '-UALServer=ws://127.0.0.1:' + port,
      '-ini:Engine:[HTTP]:HttpProxyAddress=',
      '-benchmark',
      '-fps=60',
      '-ExecCmds=t.MaxFPS 60'
    ],
    { windowsHide: true, stdio: 'ignore' }
  )
  const ended = new Promise((resolve) => {
    proc.once('exit', resolve)
    proc.once('error', () => resolve(-1))
  })
  let primaryError
  try {
    for (let i = 0; i < 150; ++i) {
      if (!proc.pid || proc.exitCode !== null) throw new Error('Editor startup failed')
      if (existsSync(log) && readFileSync(log, 'utf8').includes('LogLoad: (Engine Initialization)'))
        break
      await wait(1000)
    }
    const connected = invoke(['projects', 'wait', '--timeout', '45'])
    report.engine = connected.engineVersion
    await execute(log)
  } catch (error) {
    primaryError = error
  }
  mkdirSync(join(copy, 'Saved'), { recursive: true })
  writeFileSync(stop, 'stop')
  const limit = Date.now() + 20000
  while (proc.pid && proc.exitCode === null && Date.now() < limit) await wait(300)
  if (proc.pid && proc.exitCode === null) {
    proc.kill()
    report.shutdownError = 'Disposable editor shutdown timeout'
  }
  if ((await ended) !== 0) report.shutdownError ??= 'Editor exited abnormally'
  unlinkSync(stop)
  if (primaryError) throw primaryError
  if (report.shutdownError) throw new Error(report.shutdownError)
}

async function play(log, label) {
  if (noProbe) {
    const targets = Array.from(
      { length: caseSize(level) },
      (_, i) => 'Door_' + String(i + 1).padStart(2, '0')
    )
    const receipts = []
    while (targets.length) {
      const scenario = {
        targets: targets.splice(0, 6),
        watch: ['Panel.yaw', 'Hint.visible', 'Label.text'],
        steps: [{ offset: [-600, 0, 105] }, { key: 'E' }, { walk_to_cm: 140 }, { key: 'E' }]
      }
      receipts.push(...batch([{ name: 'ue_playtest', args: { scenario, screenshot: false } }]))
      await wait(650)
    }
    writeFileSync(join(run, label + '-receipt.json'), JSON.stringify(receipts, null, 2))
    report[label] = judgeScenario(level, receipts)
    save()
    return report[label]
  }
  const start = readFileSync(log, 'utf8').length
  const [receipt] = batch([
    {
      name: choice.play,
      args: { duration_seconds: level === 'Team' ? 14 : 6, screenshot: false },
      ...(discover ? { expect: { ran: true, error_count: 0, ended_by: 'duration' } } : {})
    }
  ])
  writeFileSync(join(run, label + '-receipt.json'), JSON.stringify(receipt, null, 2))
  checkPlay(level, receipt)
  stage = 'acceptance'
  let output = ''
  for (let attempt = 0; attempt < 20; attempt++) {
    output = readFileSync(log, 'utf8').slice(start)
    if (output.includes('LogTemp: Display: DB_END')) break
    await wait(250)
  }
  report[label] = judge(level, output)
  save()
  console.log(label, 'failed doors', report[label].failedDoors)
  return report[label]
}

let initialDoors
function scan(label) {
  const page = invoke(['blueprint', 'impact', '--limit', '100'])
  writeFileSync(join(run, label + '-impact.json'), JSON.stringify(page, null, 2))
  return observations(level, page)
}

function discoverAndRepair() {
  const coverage = invoke(['tools', 'coverage'])
  writeFileSync(join(run, 'coverage.json'), JSON.stringify(coverage, null, 2))
  initialDoors = scan('before')
  const path = Object.keys(initialDoors.defaults)[0]
  const samplePage = invoke([
    'blueprint',
    'impact',
    path,
    '--properties',
    'OpenAngle,MissingField',
    '--limit',
    '1'
  ])
  if (
    samplePage.complete ||
    samplePage.incomplete_instances !== 1 ||
    samplePage.instances[0]?.unavailable[0] !== 'MissingField' ||
    samplePage.instances[0]?.blueprint_path !== path
  )
    throw new Error('Unconfirmed partial result')
  let facts = initialDoors
  const receipts = []
  for (const phase of ['defaults', 'instances']) {
    stage = 'selection'
    const decision = assess(sample, level, 'discovery', requestChanges(facts, phase), (answer) =>
      parseChanges(facts, phase, answer)
    )
    report.rounds.push({ phase, ...decision })
    save()
    if (decision.stage !== 'ready')
      throw new Error('Rejected ' + phase + ' decision: ' + decision.error)
    const steps = commands(phase, decision.choice)
    if (phase === 'instances')
      steps.push({ name: 'ue_save', args: { scope: 'touched' }, expect: { still_dirty_count: 0 } })
    if (steps.length) {
      const results = batch(steps)
      results.forEach(readReceipt)
      receipts.push(...results)
      writeFileSync(join(run, 'repair.json'), JSON.stringify(receipts, null, 2))
    }
    facts = scan(phase)
  }
  stage = 'acceptance'
  verifyState(initialDoors, facts)
}

let app
try {
  const initial = snapshot(seed)
  report.start = initial.hash
  cpSync(seed, copy, {
    recursive: true,
    filter: (src) =>
      !['Saved', 'Intermediate', 'DerivedDataCache', '.vs'].includes(basename(src)) &&
      !src.endsWith('.pdb')
  })
  const copied = snapshot(copy)
  if (copied.hash !== report.start || copied.descriptor !== initial.descriptor)
    throw new Error('Template copy mismatch')
  mkdirSync(join(copy, 'Content/Python'), { recursive: true })
  copyFileSync(join(import.meta.dirname, 'stop.py'), join(copy, 'Content/Python/init_unreal.py'))
  if (autonomous) {
    mkdirSync(join(copy, 'Saved/Logs'), { recursive: true })
    // Do not load the surrounding UEBOX repository's contributor instructions.
    const init = spawnSync('git', ['init', '--quiet'], { cwd: copy, windowsHide: true })
    if (init.status !== 0) throw new Error('Could not isolate benchmark workspace')
  }
  mkdirSync(profile)
  writeFileSync(
    config,
    JSON.stringify({
      enabled: true,
      port: port + 1,
      token: randomBytes(24).toString('hex'),
      includeMutating: true,
      defaultOnApplied: true
    })
  )
  app = await electron.launch({
    executablePath: join(repo, 'node_modules/electron/dist/electron.exe'),
    args: ['.', '--user-data-dir=' + profile],
    cwd: repo,
    env: {
      ...process.env,
      ...(autonomous ? { CODEX_HOME: codexHome } : {}),
      NODE_ENV: 'production',
      WS_PORT: String(port),
      WEBSOCKET_PORT: String(port),
      HTTP_ENABLED: 'false'
    }
  })
  const window = await app.firstWindow({ timeout: 60000 })
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().forEach((win) => win.hide())
  )
  await window.waitForLoadState('domcontentloaded')
  if (autonomous) {
    const result = await window.evaluate(() => window.api.agentV3.mcpServer.installClient('codex'))
    if (!result.success || !result.status?.running)
      throw new Error(result.error ?? 'Plugin setup failed')
    console.log('Native plugin enabled')
  }
  await editor('first', async (log) => {
    verifySeed(level, await play(log, 'before'))
    if (autonomous) {
      initialDoors = scan('before')
      stage = 'codex'
      const start = readFileSync(log, 'utf8').length
      console.log('Starting autonomous Codex')
      report.codex = await runCodex(codexHome, copy, noProbe)
      save()
      const calls = report.codex.calls.filter(
        (c) => c.server === 'uebox' && c.status === 'completed'
      )
      console.log(
        'Codex calls',
        calls.map((c) => c.tool)
      )
      const observed = readFileSync(log, 'utf8').slice(start)
      report.autonomousPlay = judgeAutonomous(level, report.codex.calls, observed, noProbe)
      save()
      stage = 'acceptance'
      verifyState(initialDoors, scan('after'))
      return play(log, 'after')
    }
    if (discover) {
      discoverAndRepair()
      return play(log, 'after')
    }
    // In UE 5.7 the live actors retained the old values after the CDO write.
    // The generated fixture has no overrides on this subset. Never include
    // the working control or locked exception in these writes.
    const steps = repairSteps(choice)
    report.plan = steps
    const fixed = batch(steps)
    writeFileSync(join(run, 'repair.json'), JSON.stringify(fixed, null, 2))
    fixed.forEach((result, i) => {
      const data = readReceipt(result)
      if (result.name === choice.instances && data.count !== steps[i].args.targets.names.length)
        throw new Error('Incomplete instance update')
    })
    await play(log, 'after')
  })
  await editor('reopen', (log) => {
    if (discover || autonomous) verifyState(initialDoors, scan('reopened'))
    return play(log, 'reopened')
  })
  const final = snapshot(copy)
  report.finish = final.hash
  report.changedAssets = [...new Set([...initial.assets.keys(), ...final.assets.keys()])].filter(
    (path) => initial.assets.get(path) !== final.assets.get(path)
  )
  const allowed = [
    'BP_Door.uasset',
    level + '.umap',
    ...(level === 'Team' ? ['BP_HintDoor.uasset'] : [])
  ]
  if (
    report.changedAssets.some((path) => !allowed.some((name) => path === 'Content/Bench/' + name))
  )
    throw new Error('Unrelated asset changed')
  const check = snapshot(seed)
  if (check.hash !== report.start || check.descriptor !== initial.descriptor)
    throw new Error('Seed modified')
  if (!report.after.passed || !report.reopened.passed) throw new Error('Behavior not repaired')
  if (autonomous && !report.autonomousPlay.passed) throw new Error('Autonomous PIE did not pass')
  report.passed = true
} catch (error) {
  report.failure = { stage, message: error.message }
  console.error(stage, error.message)
  process.exitCode = 1
} finally {
  if (app) await app.close()
  report.totalMs = Date.now() - started
  save()
}
