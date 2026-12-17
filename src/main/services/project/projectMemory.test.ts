import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { it, expect, afterEach, beforeEach, vi } from 'vitest'
import { ProjectMemory, projectBrief } from './projectMemory'
import { taskReport } from './taskReport'
import { evidence, recordWork, verifiedImages } from './taskEvidence'
let dir: string, project: string, store: ProjectMemory
const id = 'b'.repeat(32)
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'memory-'))
  project = join(dir, '项目.uproject')
  await fs.writeFile(
    project,
    Buffer.from('\uFEFF{"EngineAssociation":"5.7","Modules":[{"Name":"Game"}]}', 'utf16le')
  )
  store = new ProjectMemory(project, dir)
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

it('re-reads project hints without loading packages or private config values', async () => {
  await fs.mkdir(join(dir, 'Content', 'Doors'), { recursive: true })
  await fs.mkdir(join(dir, 'Config'))
  await fs.writeFile(join(dir, 'Content/Doors/BP_Gate.uasset'), '')
  await fs.writeFile(
    join(dir, 'Config/DefaultEngine.ini'),
    Buffer.from(
      '\uFEFF[/Script/EngineSettings.GameMapsSettings]\nEditorStartupMap=/Game/A\nToken=hidden',
      'utf16le'
    )
  )
  await fs.writeFile(
    join(dir, 'Config/DefaultInput.ini'),
    '+ActionMappings=(ActionName="Open",Key=E)\n'
  )
  const first = await projectBrief(project, await store.read(), [])
  expect(first).toMatchObject({
    modules: ['Game'],
    engine: '5.7',
    defaults: { EditorStartupMap: '/Game/A' },
    legacy_actions: [['Open', 'E']],
    asset_hints: { assets: ['/Game/Doors/BP_Gate'] }
  })
  expect(JSON.stringify(first)).not.toContain('hidden')
  await fs.writeFile(
    join(dir, 'Config/DefaultEngine.ini'),
    '[/Script/EngineSettings.GameMapsSettings]\nGameDefaultMap=/Game/B'
  )
  await fs.rename(join(dir, 'Content/Doors/BP_Gate.uasset'), join(dir, 'Content/Doors/Team.umap'))
  const second = await projectBrief(project, await store.read(), [], 'team')
  expect(second.defaults).toEqual({ GameDefaultMap: '/Game/B' })
  expect(second.asset_hints.maps).toEqual(['/Game/Doors/Team'])
  expect(second.asset_hints.assets).toEqual([])
})
it('isolates projects, retains explicit local facts across restart and supports correction and forgetting', async () => {
  await store.remember({ topic: '交互', fact: '按 E' })
  const next = new ProjectMemory(project, dir)
  expect((await next.read()).notes[0].fact).toBe('按 E')
  expect((await new ProjectMemory(join(dir, 'copy', '项目.uproject'), dir).read()).notes).toEqual(
    []
  )
  expect(await next.remember({ topic: '交互', fact: '按 F' })).toEqual({
    topic: '交互',
    fact: '按 F'
  })
  expect((await next.read()).notes.length).toBe(1)
  await expect(next.remember({ topic: 'secret', fact: 'password=mock' })).rejects.toThrow()
  await next.remember({ topic: '交互', fact: null })
  expect((await store.read()).notes).toEqual([])
})
it('retains real readings from parallel calls, never prompt text, property strings or errors', async () => {
  const raw = {
    scenario: {
      status: 'passed',
      checks: 1,
      samples: [
        {
          step: 1,
          target: 'Red',
          time: 1,
          distance_xy: 150,
          player: [0, 0, 1],
          key: 'F',
          player_input: true,
          values: { 'Panel.yaw': 45, secret: 'sensitive' }
        }
      ]
    },
    print_strings: ['sensitive']
  }
  await Promise.all([
    store.record(id, await evidence(project, 'ue_playtest', raw, false)),
    store.record(
      id,
      await evidence(project, 'blueprint_compile', { path: '/Game/BP_X', status: 'Error' }, false)
    )
  ])
  const snapshot = await new ProjectMemory(project, dir).read()
  expect(snapshot.tasks[0].events.length).toBe(2)
  const brief = await projectBrief(project, snapshot, [], 'red')
  expect(brief.historical[0].last_play).toMatchObject({
    keys: ['F'],
    observations: ['Red 150cm F Panel.yaw=45'],
    later_activity: true
  })
  expect(JSON.stringify(snapshot)).not.toContain('sensitive')
  expect((await projectBrief(project, snapshot, [], 'no_match')).historical).toEqual([])
})
it('requires permission, same image bytes and an in-project UE screenshot', async () => {
  const folder = join(dir, 'Saved/Screenshots/UAL')
  await fs.mkdir(folder, { recursive: true })
  const image = join(folder, 'UAL_proof.png')
  await fs.writeFile(image, 'pixels')
  const data = { image_paths: [image, join(dir, 'UAL_other.png')] }
  await fs.writeFile(data.image_paths[1], 'other')
  const item = await evidence(project, 'ue_playtest', data, true)
  expect(item.status).toBe('inconclusive')
  expect(await verifiedImages(project, item, true)).toEqual([image])
  expect(await verifiedImages(project, item, false)).toEqual([])
  expect((await evidence(project, 'ue_playtest', data, false)).images).toBeUndefined()
  await fs.writeFile(image, 'new')
  expect(await verifiedImages(project, item, true)).toEqual([])
})
it('preserves the real error or returned receipt even if persistence fails', async () => {
  const run = vi.fn(async () => ({ details: { status: 'UpToDate' } }))
  const warn = vi.fn()
  await expect(
    recordWork(project, project, id, 'blueprint_compile', true, run, warn)
  ).resolves.toEqual({ details: { status: 'UpToDate' } })
  expect(run).toHaveBeenCalledTimes(1)
  expect(warn).toHaveBeenCalledOnce()
  await expect(
    recordWork(
      project,
      dir,
      id,
      'ue_save',
      true,
      async () => {
        throw new Error('original')
      },
      warn
    )
  ).rejects.toThrow('original')
  expect((await store.read()).tasks[0].events[0].status).toBe('error')
})
it('generates comparable evidence and refreshes blocked restore state and missing images', async () => {
  const folder = join(dir, 'Saved/Screenshots/UAL')
  await fs.mkdir(folder, { recursive: true })
  const image = join(folder, 'UAL_shot.png')
  await fs.writeFile(image, 'original')
  const play = await evidence(
    project,
    'ue_playtest',
    {
      image_paths: [image],
      scenario: {
        status: 'observed',
        samples: [
          { target: 'Door', step: 1, time: 1, distance_xy: 1, player: [0, 0, 1], values: {} }
        ]
      }
    },
    true
  )
  const saved = await evidence(
    project,
    'ue_save',
    { success: true, saved: ['/Game/Team'], still_dirty_count: 0 },
    true
  )
  expect(
    (await evidence(project, 'ue_save', { success: true, saved: [], still_dirty_count: 0 }, true))
      .status
  ).not.toBe('clean')
  const work = { id, omitted: 0, events: [play, saved, play] }
  const snapshot = {
    task_id: id,
    restored: false,
    can_restore: true,
    conflicts: [],
    files: [{ path: 'Content/b.uasset', change: 'modified' }]
  }
  const report = await taskReport(project, dir, id, work, snapshot, true)
  expect(report.can_restore).toBe(true)
  expect(await fs.readFile(report.report, 'utf8')).toMatch(/修改前|Before edits/)
  const conflict = await taskReport(
    project,
    dir,
    id,
    work,
    { ...snapshot, can_restore: false, conflicts: ['unsaved | x'] },
    false
  )
  expect(conflict.can_restore).toBe(false)
  expect(conflict.pictures).toEqual([])
  expect(await fs.readFile(report.report, 'utf8')).not.toContain('UAL_shot')
  await expect(taskReport(project, dir, 'a'.repeat(32), work, snapshot, true)).rejects.toThrow()
})
