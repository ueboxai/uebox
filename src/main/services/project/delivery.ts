import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { z } from 'zod'
import {
  createPackageTool,
  createZipBuildTool,
  fatalLines,
  killTree,
  lowerPriority,
  type PackageResult,
  zipFileName
} from '../../agent-v3/tools/builtin/projectPackage'
import { currentMainLanguage } from '../../i18n'
import { readUeTextFile } from '../../utils/ueTextFile'
import { checked, digest } from './taskFiles'

const jobSchema = z.object({
  id: z.string().uuid(),
  project: z.string(),
  started: z.number(),
  ended: z.number().optional(),
  status: z.enum(['running', 'failed', 'cancelled', 'ready', 'interrupted']),
  stage: z.string(),
  folder: z.string(),
  error: z.string().optional(),
  uat_log: z.string().optional(),
  startup_log: z.string().optional(),
  map: z.string().optional(),
  exe: z.string().optional(),
  zip: z.string().optional(),
  bytes: z.number().optional(),
  sha256: z.string().optional(),
  report: z.string().optional(),
  reused_editor: z.boolean().optional()
})
export type Delivery = z.infer<typeof jobSchema>
type Job = { state: Delivery; controller: AbortController; finished: Promise<void> }
const jobs = new Map<string, Job>()
const msg = (zh: string, en: string): string => (currentMainLanguage() === 'en-US' ? en : zh)
const key = (file: string): string =>
  process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file)

export function verifyStartup(log: string, expected?: string): string {
  const failures = fatalLines(log)
  if (
    failures.length ||
    /Log\w+:\s+Error:|TravelFailure:|Failed to enter |Failed to load map/i.test(log)
  )
    throw new Error(
      failures[0] ?? msg('启动日志包含错误，请检查日志。', 'Startup errors. Inspect the game log.')
    )
  const match = /LogWorld:\s+Bringing World (\/[^\s.]+)(?:\.[^\s]+)? up for play/i.exec(log)
  if (!match || !/LogLoad:.*(?:seconds to LoadMap\(|Engine Initialization.*Total time)/i.test(log))
    throw new Error('No evidence of game startup and a playable map in the new log.')
  if (expected && match[1].toLowerCase() !== expected.toLowerCase())
    throw new Error('Expected ' + expected + ' but loaded ' + match[1])
  return match[1]
}

export function defaultMap(ini: string): string | undefined {
  let inSection = false,
    map: string | undefined
  for (const line of ini.split(/\r?\n/)) {
    if (line.trim().startsWith('['))
      inSection = line.trim().toLowerCase() === '[/script/enginesettings.gamemapssettings]'
    const match = inSection && /^\s*GameDefaultMap\s*=\s*"?([/\p{L}\p{N}_-]+)/iu.exec(line)
    if (match) map = match[1]
  }
  return map
}

// Only execute the game just produced in a fresh archive. The Windows bootstrap
// launcher may exit immediately and leave its child running, so test the game binary.
export async function binaries(
  folder: string,
  name: string
): Promise<{ launcher: string; game: string }> {
  const file = async (path: string): Promise<string | undefined> => {
    const full = await checked(folder, path)
    const stat = await fs.lstat(full).catch(() => null)
    return stat?.isFile() && stat.size > 0 ? full : undefined
  }
  const launcher = await file('Windows/' + name + '.exe')
  const base = 'Windows/' + name + '/Binaries/Win64/'
  const game = (await file(base + name + '.exe')) ?? (await file(base + 'UnrealGame.exe'))
  if (!launcher || !game)
    throw new Error('Missing Windows launcher or game binary in the new build.')
  return { launcher, game }
}

async function smoke(
  game: string,
  log: string,
  expected: string | undefined,
  signal: AbortSignal
): Promise<string> {
  signal.throwIfAborted()
  const child = spawn(
    game,
    [
      '-unattended',
      '-windowed',
      '-ResX=960',
      '-ResY=540',
      '-NoSound',
      '-nosplash',
      '-NoSteam',
      '-benchmark',
      '-fps=30',
      '-seconds=6',
      '-abslog=' + log,
      '-UserDir=' + join(dirname(log), 'TestUser')
    ],
    { cwd: dirname(game), windowsHide: true, stdio: 'ignore' }
  )
  lowerPriority(child)
  const stop = (): void => killTree(child)
  const timer = setTimeout(stop, 120000)
  signal.addEventListener('abort', stop, { once: true })
  const code = await new Promise<number | null>((done, reject) => {
    child.once('close', done)
    child.once('error', reject)
  }).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  })
  signal.throwIfAborted()
  if (code !== 0)
    throw new Error('Packaged game exited with code ' + String(code) + '. Inspect the startup log.')
  return verifyStartup(await fs.readFile(log, 'utf8'), expected)
}

// Live Coding locks the editor target across projects sharing an engine.
// Never close the editor or disable its lock. Only reuse a built C++ editor
// when the project's native sources have not changed since its build.
export async function canReuseEditor(project: string): Promise<boolean> {
  const root = dirname(project)
  const source = await checked(root, 'Source')
  const entries = await fs
    .readdir(source, { recursive: true, withFileTypes: true })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
  if (entries.some((e) => e.isSymbolicLink())) return false
  const inputs = entries.filter(
    (e) => e.isFile() && /\.(?:h|hpp|inl|c|cpp|cc|build\.cs|editor\.target\.cs)$/i.test(e.name)
  )
  if (!inputs.length) return true
  const path = await checked(
    root,
    'Binaries/Win64/' + basename(project, '.uproject') + 'Editor.target'
  )
  const stamp = await fs.stat(path).catch(() => null)
  if (!stamp?.isFile()) return false
  for (const file of inputs) {
    if ((await fs.stat(join(file.parentPath, file.name))).mtimeMs > stamp.mtimeMs) return false
  }
  return true
}

async function run(state: Delivery, signal: AbortSignal): Promise<void> {
  const { project, folder, id } = state
  const root = dirname(project),
    name = basename(project, '.uproject')
  const config = await checked(root, 'Config/DefaultEngine.ini')
  const expected = defaultMap(
    await readUeTextFile(config).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return ''
      throw e
    })
  )
  state.stage = 'BuildCookRun'
  state.uat_log = join(folder, 'uat.log')
  const pack = (reuseEditor: boolean): Promise<AgentToolResult<PackageResult>> =>
    createPackageTool({ reuseEditor }).execute(
      id,
      { project_path: root, configuration: 'Development', output_dir: folder },
      signal,
      (update) => {
        const line = update.content.find((block) => block.type === 'text')
        if (line?.type === 'text') state.stage = line.text
      }
    )
  const build = await pack(false).catch(async (error: unknown) => {
    signal.throwIfAborted()
    if (!/Unable to build while Live Coding is active/i.test(String(error))) throw error
    if (!(await canReuseEditor(project)))
      throw new Error(
        msg(
          'Live Coding 正在使用编辑器，且工程需要重新编译。请先保存并关闭使用此引擎的编辑器，再重试。',
          'Live Coding is active and the editor needs a rebuild. Save and close editors using this engine, then retry.'
        )
      )
    await fs.rename(join(folder, 'uat.log'), join(folder, 'uat-live-coding.log'))
    state.reused_editor = true
    return pack(true)
  })
  if (!build.details?.success || resolve(build.details.outputDir) !== folder)
    throw new Error('Packaging did not produce the expected archive.')
  const { launcher, game } = await binaries(folder, name)
  state.stage = 'ZIP'
  signal.throwIfAborted()
  const zipped = await createZipBuildTool().execute(
    id,
    { exe_path: launcher, team_name: 'Win64', game_name: /[a-z0-9]/i.test(name) ? name : 'Game' },
    signal
  )
  const zip = zipped.details
  if (!zip?.zipPath || zip.bytes < 1) throw new Error('Missing ZIP.')
  state.stage = 'Launch'
  state.startup_log = join(folder, 'startup.log')
  const map = await smoke(game, state.startup_log, expected, signal)
  state.stage = 'Verify'
  const sha256 = await digest(zip.zipPath)
  const { editorConflicts } = await import('./taskHistory')
  const conflicts = await editorConflicts(project)
  signal.throwIfAborted()
  if (conflicts.length)
    throw new Error(
      'Editor changed during packaging. Check before sharing. ' + conflicts.join(', ')
    )
  if (!sha256 || zip.bytes !== (await fs.stat(zip.zipPath)).size)
    throw new Error('ZIP changed during verification.')
  const report = join(folder, 'README.md')
  await fs.writeFile(
    report,
    [
      '# ' + name + ' · Win64 Development',
      '',
      msg(
        '解压整个 ZIP，打开 Windows 文件夹，运行 ',
        'Extract the whole ZIP, open Windows and run '
      ) +
        basename(launcher) +
        '.',
      '',
      msg('启动验证已通过，加载地图 ', 'Startup verified on ') + map + '.',
      msg(
        '此项检查确认打包版启动及地图加载，玩法请另做试玩验收。',
        'This verifies startup and map loading. Test gameplay separately.'
      ),
      '',
      basename(zip.zipPath) + ' · ' + zip.bytes + ' bytes',
      '',
      'SHA-256 \u0060' + sha256 + '\u0060',
      ''
    ].join('\n'),
    { flag: 'wx' }
  )
  Object.assign(state, {
    status: 'ready',
    stage: 'Complete',
    map,
    exe: launcher,
    zip: zip.zipPath,
    bytes: zip.bytes,
    sha256,
    report
  })
}

const output = 'Saved/UEBoxBuilds'
const stateFile = 'delivery.json'

// A historical receipt may outlive the artifacts. Never offer a project-supplied
// path or a missing/truncated ZIP as a ready download.
async function result(state: Delivery): Promise<Delivery> {
  if (state.status !== 'ready') return { ...state }
  const name = basename(state.project, '.uproject')
  const zipName = zipFileName('Win64', /[a-z0-9]/i.test(name) ? name : 'Game')
  const base = output + '/Codex-' + state.started + '-' + state.id
  const path = (file: string): Promise<string> => checked(dirname(state.project), base + '/' + file)
  const zip = await path(zipName)
  const stat = await fs.lstat(zip).catch(() => null)
  if (
    !stat?.isFile() ||
    !state.bytes ||
    stat.size !== state.bytes ||
    state.zip !== zip ||
    state.exe !== (await path('Windows/' + name + '.exe')) ||
    state.report !== (await path('README.md')) ||
    state.uat_log !== (await path('uat.log')) ||
    state.startup_log !== (await path('startup.log')) ||
    !state.map ||
    !state.sha256?.match(/^[0-9a-f]{64}$/)
  )
    throw new Error(
      msg(
        '本地交付记录与文件不符，请检查输出目录。',
        'Delivery files do not match the receipt. Check the output folder.'
      )
    )
  return { ...state }
}

// Persist only in the job's private output folder. Reading an old receipt never
// launches a binary or resumes a build after the host exits.
async function persist(state: Delivery): Promise<void> {
  const target = join(state.folder, stateFile)
  const temp = target + '.' + randomUUID()
  await fs.writeFile(temp, JSON.stringify(state, null, 2), { flag: 'wx' })
  await fs.rename(temp, target)
}
export async function lastDelivery(project: string): Promise<Delivery | undefined> {
  const root = dirname(project)
  const base = await checked(root, output)
  const entries = await fs
    .readdir(base, { withFileTypes: true })
    .catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return []
      throw e
    })
  const folder = entries
    .filter((e) => e.isDirectory() && /^Codex-\d{13}-[a-f0-9-]{36}$/.test(e.name))
    .map((e) => e.name)
    .sort()
    .at(-1)
  if (!folder) return
  const path = await checked(root, output + '/' + folder + '/' + stateFile)
  const state = jobSchema.parse(JSON.parse(await fs.readFile(path, 'utf8')))
  if (
    state.project !== project ||
    state.folder !== dirname(path) ||
    folder !== 'Codex-' + state.started + '-' + state.id
  )
    throw new Error('Mismatched delivery record.')
  if (state.status === 'running') state.status = 'interrupted'
  return result(state)
}

async function preflight(project: string): Promise<void> {
  if (process.platform !== 'win32')
    throw new Error('Codex delivery currently requires Windows and a Win64 game target.')
  const root = dirname(project)
  const { getPublicDatabase } = await import('../../sqliteDataBase')
  const { getProjectByPath } = await import('../../sqliteDataBase/models/project')
  const registered = getProjectByPath(getPublicDatabase(), root)?.originPath
  if (!registered || resolve(registered) !== project)
    throw new Error('Register this project in Unreal Box before building it.')
  const { appSettingsManager } = await import('../../appSettingsManager')
  const disabled = appSettingsManager.getSettings().agentDisabledTools ?? []
  if (
    ['project_package', 'project_smoke_test', 'project_zip_build'].some((name) =>
      disabled.includes(name)
    )
  )
    throw new Error('Packaging, launch check or ZIP creation disabled in Unreal Box.')
  const { editorConflicts } = await import('./taskHistory')
  const dirty = await editorConflicts(project)
  if (dirty.length) throw new Error('Resolve unsaved changes before packaging. ' + dirty.join(', '))
}

// One active build per project across all Codex sessions. Polling or a retry
// cannot start a second cook. Disconnecting a client does not cancel UAT.
export async function startDelivery(project: string): Promise<Delivery> {
  const handle = key(project)
  const current = jobs.get(handle)
  if (current?.state.status === 'running') return { ...current.state }
  const { exclusive } = await import('./taskHistory')
  const id = randomUUID(),
    started = Date.now()
  const folder = await checked(dirname(project), output + '/Codex-' + started + '-' + id)
  const state: Delivery = { id, project, folder, started, stage: 'Preparing', status: 'running' }
  const controller = new AbortController()
  const job: Job = { state, controller, finished: Promise.resolve() }
  await preflight(project)
  const concurrent = jobs.get(handle)
  if (concurrent?.state.status === 'running') return { ...concurrent.state }
  jobs.set(handle, job)
  job.finished = exclusive(project, async () => {
    await fs.mkdir(dirname(folder), { recursive: true })
    await fs.mkdir(folder)
    await persist(state)
    try {
      await run(state, controller.signal)
    } catch (error) {
      state.status = controller.signal.aborted ? 'cancelled' : 'failed'
      state.error = String((error as Error).message).slice(0, 2500)
    }
    state.ended = Date.now()
    await persist(state)
  }).catch((error: unknown) => {
    state.status = 'failed'
    state.error = String(error)
    state.ended = Date.now()
  })
  return { ...state }
}

export async function deliveryStatus(
  project: string,
  wait: number,
  cancel?: string,
  signal?: AbortSignal
): Promise<Delivery | undefined> {
  const job = jobs.get(key(project))
  if (cancel) {
    if (!job || job.state.id !== cancel || job.state.status !== 'running')
      throw new Error('No matching active delivery.')
    job.controller.abort()
  }
  if (!job) return lastDelivery(project)
  if (job.state.status === 'running' && wait > 0) {
    const timer = new AbortController()
    const stop = (): void => timer.abort()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      await Promise.race([job.finished, sleep(wait * 1000, undefined, { signal: timer.signal })])
    } finally {
      stop()
      signal?.removeEventListener('abort', stop)
    }
  }
  return result(job.state)
}
