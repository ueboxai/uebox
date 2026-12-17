import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ProjectMemory } from './projectMemory'
import { TaskFiles, digest } from './taskFiles'
import { learned, replayRelated, resume } from './taskContinuity'
import { recordWork } from './taskEvidence'

const id = 'a'.repeat(32),
  other = 'b'.repeat(32)
let dir: string, project: string, memory: ProjectMemory, files: TaskFiles
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'resume-'))
  project = join(dir, 'door.uproject')
  memory = new ProjectMemory(project, dir)
  files = new TaskFiles(project, dir)
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const map = '/Game/Team'
const step = { key: 'E', frame: true, expect: [{ field: 'Panel.yaw', equals: 90 }] }
const scenario = { targets: ['Door'], watch: ['Panel.yaw'], steps: [step] }
const save = { success: true, saved: [map], still_dirty_count: 0 }
const passed = {
  success: true,
  ran: true,
  error_count: 0,
  levels: { persistent: { package: map } },
  scenario: { status: 'passed', checks: 1, samples: [] }
}
const events = [{ tool: 'ue_save', status: 'clean', at: 1, targets: [map] }]
it('keeps only successful asserted post-save scenarios and strips capture requests and unrelated payloads', async () => {
  const warn = vi.fn()
  const play = (): Promise<unknown> =>
    recordWork(project, dir, id, 'ue_playtest', false, async () => ({ details: passed }), warn, {
      scenario,
      extra: 'do not store'
    })
  await play()
  expect((await memory.read()).regressions).toEqual([])
  await recordWork(project, dir, id, 'ue_save', false, async () => ({ details: save }), warn)
  await play()
  await play()
  const cases = (await new ProjectMemory(project, dir).read()).regressions
  expect(cases).toHaveLength(1)
  expect(cases[0].scenario.steps[0].frame).toBeUndefined()
  expect(JSON.stringify(cases)).not.toContain('do not store')
  expect(step.frame).toBe(true)
  expect(warn).not.toHaveBeenCalled()
  for (const args of [
    { scenario, remember: false },
    { scenario: { ...scenario, steps: [{ ...step, key: 'Tilde' }] } },
    { scenario: { ...scenario, steps: [{ key: 'E' }] } }
  ])
    expect(learned(id, events, args, passed)).toBeUndefined()
  expect(learned(id, events, { scenario }, { ...passed, error_count: 1 })).toBeUndefined()
  await memory.forgetRegression(cases[0].id)
  expect((await memory.read()).regressions).toEqual([])
})
it('associates immediately saved Blueprints without replaying them on every later empty save', async () => {
  const bp = '/Game/BP_Door'
  const write = {
    tool: 'blueprint_set_property',
    at: 1,
    status: 'completed',
    targets: [bp],
    saved_package: bp
  }
  const empty = { ...events[0], status: 'unchanged', targets: [] }
  const test = learned(id, [write, empty], { scenario }, passed)
  expect(test?.packages).toContain(bp)
  expect(learned(id, [write, empty, empty], { scenario }, passed)).toBeUndefined()
  const play = vi.fn(async () => passed)
  if (!test) throw new Error('Missing case')
  await replayRelated([test], { ...save, saved: [] }, true, async () => map, play, [bp])
  expect(play).toHaveBeenCalledOnce()
  await memory.record(id, write)
  await memory.record(id, events[0])
  const observed = { tool: 'ue_playtest', status: 'passed', at: 2, targets: ['Door'] }
  await memory.record(id, observed, { scenario }, passed)
  await memory.record(other, events[0])
  await memory.record(other, observed, { scenario }, passed)
  const retained = (await memory.read()).regressions
  expect(retained).toHaveLength(1)
  expect(retained[0].packages).toContain(bp)
  expect(
    (
      await replayRelated(
        retained,
        { success: true, saved_count: 0, still_dirty_count: 0 },
        true,
        async () => map,
        play,
        [bp]
      )
    )?.status
  ).toBe('passed')
})
it('does not launch PIE for dirty saves, unrelated packages, other maps, disabled tools or opt-out', async () => {
  const cases = [learned(id, events, { scenario }, passed)!]
  const play = vi.fn()
  expect(
    await replayRelated(cases, { ...save, saved: ['/Game/Other'] }, true, async () => map, play)
  ).toBeUndefined()
  expect((await replayRelated(cases, save, false, async () => map, play))?.status).toBe('skipped')
  expect(
    (await replayRelated(cases, { ...save, still_dirty_count: 1 }, true, async () => map, play))
      ?.status
  ).toBe('skipped')
  expect((await replayRelated(cases, save, true, async () => '/Game/Other', play))?.status).toBe(
    'skipped'
  )
  expect(play).not.toHaveBeenCalled()
})
it('distinguishes confirmed, failed, interrupted and partially covered runs without re-saving', async () => {
  const test = learned(id, events, { scenario }, passed)!
  const run = (result: unknown): ReturnType<typeof replayRelated> =>
    replayRelated(
      [test],
      save,
      true,
      async () => map,
      async () => result
    )
  expect((await run({ ...passed, blueprint_errors: null }))?.status).toBe('passed')
  expect(
    (
      await run({
        ...passed,
        scenario: { ...passed.scenario, status: 'failed', failures: ['Door'] }
      })
    )?.status
  ).toBe('failed')
  expect((await run({ ...passed, error_count: 2 }))?.status).toBe('inconclusive')
  expect((await run(undefined))?.status).toBe('inconclusive')
  const cases = ['a', 'b', 'c', 'd'].map((id) => ({ ...test, id: id.repeat(32) }))
  const result = await replayRelated(
    cases,
    save,
    true,
    async () => map,
    async () => passed
  )
  expect(result).toMatchObject({ status: 'inconclusive', remaining: ['d'.repeat(32)] })
})
it('restores the next step across restarts and blocks interrupted writes, live edits or changed files', async () => {
  const editor = vi.fn(async (): Promise<string[]> => [])
  await memory.checkpoint(id, { goal: '门', next: '保存后复测' })
  const check = (): ReturnType<typeof resume> =>
    resume(new ProjectMemory(project, dir), files, editor)
  expect((await check()).checkpoint?.next).toBe('保存后复测')
  const task = await files.begin(id, 'ue_save')
  expect((await check()).can_resume).toBe(false)
  const path = 'Content/Team.umap'
  await fs.mkdir(join(dir, 'Content'))
  await fs.writeFile(join(dir, path), 'one')
  await files.finish(task, {
    version: 1,
    files: [{ path, backup: '', after: await digest(join(dir, path), 'md5') }],
    errors: []
  })
  await memory.record(id, events[0])
  const status = await check()
  expect(status).toMatchObject({ can_resume: true, saved: [path], recent: events })
  await memory.checkpoint(
    other,
    { checkpoint_id: id, next: '测试锁门' },
    status.checkpoint?.updated
  )
  await expect(
    memory.checkpoint(other, { checkpoint_id: id, next: 'stale' }, status.checkpoint?.updated)
  ).rejects.toThrow(/changed/)
  editor.mockResolvedValueOnce(['user editing'])
  expect((await check()).can_resume).toBe(false)
  await fs.writeFile(join(dir, path), 'two')
  expect((await check()).conflicts).toContain(path)
  await memory.checkpoint(other, { checkpoint_id: id, close: true })
  expect((await check()).checkpoint).toBeNull()
  expect(await fs.readFile(join(dir, path), 'utf8')).toBe('two')
})
it('separates unfinished tasks by project and refuses ambiguous or sensitive input', async () => {
  await expect(memory.checkpoint(id, { goal: 'secret=private', next: 'test' })).rejects.toThrow()
  await memory.checkpoint(id, { goal: 'test', next: 'inspect' })
  await memory.checkpoint(other, { goal: 'test2', next: 'inspect' })
  await expect(resume(memory, files, async () => [])).rejects.toThrow(/Multiple tasks/)
  expect((await new ProjectMemory(project + '2', dir).read()).checkpoints).toEqual([])
})
