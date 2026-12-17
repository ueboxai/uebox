/** @vitest-environment node */
import { it, expect, vi, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import {
  binaries,
  canReuseEditor,
  defaultMap,
  deliveryStatus,
  lastDelivery,
  verifyStartup
} from './delivery'
import { deliveryTools } from '../../agent-v3/tools/delivery'

vi.mock('../../utils/UnrealPathManager', () => ({ default: {} }))
let dir: string, project: string
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'delivery-'))
  project = join(dir, 'Door.uproject')
})
afterEach(async () => {
  await fs.rm(dir, { force: true, recursive: true })
})
it('uses the actual game map and rejects missing startup evidence, fallback maps and crashes', () => {
  const map = defaultMap(
    '[Other]\nGameDefaultMap=/Game/Ignore\n[/Script/EngineSettings.GameMapsSettings]\nEditorStartupMap=/Game/Editor\nGameDefaultMap=/Game/Bench/Team.Team'
  )
  expect(map).toBe('/Game/Bench/Team')
  const log =
    'LogWorld: Bringing World /Game/Bench/Team.Team up for play\nLogLoad: Took 0.2 seconds to LoadMap(/Game/Bench/Team)'
  expect(verifyStartup(log, map)).toBe(map)
  for (const failed of [
    '',
    'LogLoad: Game class is Demo\nLogWorld: Bringing World /Game/Bench/Team.Team up for play',
    log.replace('Team', 'Entry'),
    log + '\nFatal error: crash',
    log + '\nLogStreaming: Error: missing package'
  ])
    expect(() => verifyStartup(failed, map)).toThrow()
})
it('does not reuse a missing or stale editor target when Live Coding is active', async () => {
  expect(await canReuseEditor(project)).toBe(true)
  const source = join(dir, 'Source', 'Door', 'Door.cpp')
  await fs.mkdir(join(dir, 'Source', 'Door'), { recursive: true })
  await fs.writeFile(source, 'code')
  expect(await canReuseEditor(project)).toBe(false)
  await fs.mkdir(join(dir, 'Binaries', 'Win64'), { recursive: true })
  await fs.writeFile(join(dir, 'Binaries', 'Win64', 'DoorEditor.target'), 'built')
  expect(await canReuseEditor(project)).toBe(true)
  const later = new Date(Date.now() + 5000)
  await fs.utimes(source, later, later)
  expect(await canReuseEditor(project)).toBe(false)
})
it('never picks the first executable or treats the bootstrap as the game', async () => {
  const bin = join(dir, 'Windows/Door/Binaries/Win64')
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(join(dir, 'Windows/Door.exe'), 'launcher')
  await fs.writeFile(join(bin, 'CrashReportClient.exe'), 'other')
  await expect(binaries(dir, 'Door')).rejects.toThrow(/binary/)
  await fs.writeFile(join(bin, 'Door.exe'), 'game')
  expect((await binaries(dir, 'Door')).game).toBe(join(bin, 'Door.exe'))
})
it('recovers a receipt for the same workspace only and never restarts interrupted work', async () => {
  const id = randomUUID(),
    started = Date.now()
  const folder = join(dir, 'Saved/UEBoxBuilds', 'Codex-' + started + '-' + id)
  await fs.mkdir(folder, { recursive: true })
  const state = { folder, id, started, project, stage: 'ZIP', status: 'running' }
  await fs.writeFile(join(folder, 'delivery.json'), JSON.stringify(state))
  expect(await deliveryStatus(project, 0)).toMatchObject({ status: 'interrupted', id })
  await expect(lastDelivery(join(dir, 'Other.uproject'))).rejects.toThrow(/Mismatched/)
  await expect(deliveryStatus(project, 0, id)).rejects.toThrow(/matching/)
})
it('never returns a redirected or missing ZIP as ready after restart', async () => {
  const id = randomUUID(),
    started = Date.now()
  const folder = join(dir, 'Saved/UEBoxBuilds', 'Codex-' + started + '-' + id)
  await fs.mkdir(folder, { recursive: true })
  const zip = join(folder, 'Win64_Door.zip')
  const state = {
    folder,
    id,
    started,
    project,
    stage: 'Complete',
    status: 'ready',
    zip,
    bytes: 4,
    sha256: 'a'.repeat(64),
    map: '/Game/Team',
    exe: join(folder, 'Windows/Door.exe'),
    report: join(folder, 'README.md'),
    uat_log: join(folder, 'uat.log'),
    startup_log: join(folder, 'startup.log')
  }
  const file = join(folder, 'delivery.json')
  await fs.writeFile(file, JSON.stringify(state))
  await expect(lastDelivery(project)).rejects.toThrow()
  await fs.writeFile(zip, 'test')
  await expect(lastDelivery(project)).resolves.toMatchObject({ status: 'ready', zip })
  await fs.writeFile(file, JSON.stringify({ ...state, zip: join(dir, 'Other.zip') }))
  await expect(lastDelivery(project)).rejects.toThrow()
})
it('exposes no arbitrary build directory, project, binary or command arguments to Codex', async () => {
  const [start, status] = deliveryTools()
  expect(start.unrealBox.risk).toBe('mutating')
  expect(status.unrealBox.risk).toBe('safe')
  for (const name of ['args', 'exe_path', 'project_path', 'output_dir'])
    await expect(start.execute('test', { [name]: 'outside' })).rejects.toThrow(/Unrecognized/)
  await expect(status.execute('test', { wait_seconds: 31 })).rejects.toThrow()
})
