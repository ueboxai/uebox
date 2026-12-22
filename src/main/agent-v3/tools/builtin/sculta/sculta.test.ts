// @vitest-environment node
import { mkdtemp, rm, writeFile, readdir, readFile, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { scultaTools } from './index'
import { digest } from './engine'

const context = vi.hoisted(() => ({ project: '', session: '', run: vi.fn(), build: vi.fn() }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename) }
})
vi.mock('../../../core/editorPython', () => ({ runEditorPython: context.run }))
vi.mock('../../../core/projectTargetContext', () => ({
  getTargetProjectPath: () => context.project,
  getSessionProjectPath: () => context.session
}))
vi.mock('electron', () => ({
  app: { getAppPath: () => process.cwd(), getPath: () => context.project }
}))
vi.mock('./engine', async (original) => ({
  ...(await original<typeof import('./engine')>()),
  buildMesh: context.build
}))

type Result = ReturnType<(typeof scultaTools)[number]['execute']>
const model = (args: Record<string, unknown>): Result => scultaTools[0].execute('build', args)
const send = (revision = 1): Result => scultaTools[1].execute('import', { name: 'Door', revision })
const input = { action: 'build', name: 'Door', code: 'door=box(100,20,220)' }
let dir: string
beforeEach(async () => {
  context.project = await mkdtemp(join(tmpdir(), 'sculta-test-'))
  dir = join(context.project, 'SourceArt', 'UnrealBox', 'Sculta', 'Door')
  context.session = ''
  context.build
    .mockReset()
    .mockImplementation(async (_root: string, stage: string, name: string) => {
      await writeFile(join(stage, name + '.glb'), 'test')
      return {
        geometry: {
          sizeCm: [100, 20, 220],
          triangles: 12,
          materials: ['Frame'],
          meshHash: digest('test')
        },
        report: 'ok',
        png: Buffer.from('png')
      }
    })
  context.run.mockReset()
})
afterEach(async () => {
  vi.mocked(rename).mockClear()
  await rm(context.project, { recursive: true, force: true })
})

it.runIf(process.platform === 'win32')(
  'retries a transient directory lock without rebuilding',
  async () => {
    vi.mocked(rename).mockRejectedValueOnce(
      Object.assign(new Error('directory in use'), { code: 'EPERM' })
    )
    const built = await model(input)
    expect(built.details).toMatchObject({ revision: 1 })
    expect(rename).toHaveBeenCalledTimes(2)
    expect(context.build).toHaveBeenCalledTimes(1)
  }
)

it('keeps immutable previews and reads the latest saved source across edits', async () => {
  const first = await model(input)
  expect(first.details).toMatchObject({ revision: 1, model_path: join(dir, 'r1', 'Door.glb') })
  await expect(model(input)).rejects.toThrow(/revision/)
  await model({ ...input, code: 'door=box(120,20,220)', base_revision: 1 })
  expect(await readFile(join(dir, 'r1', 'Door.sculta'), 'utf8')).toBe('units("cm")\n' + input.code)
  expect((await model({ action: 'read', name: 'Door' })).details).toMatchObject({
    revision: 2,
    code: 'units("cm")\ndoor=box(120,20,220)'
  })
  expect(JSON.stringify((await model({ action: 'list' })).content)).toContain('Door')
  await expect(send()).rejects.toThrow(/Stale/)
  expect(context.run).not.toHaveBeenCalled()
})

it('keeps local previews separate and can import one after connecting to a project', async () => {
  const local = { ...input, local: true }
  const built = await model(local)
  const path = join(context.project, 'UnrealBox', 'Sculta', 'Door', 'r1', 'Door.glb')
  expect(built.details).toMatchObject({ local: true, model_path: path })
  expect(JSON.stringify((await model({ action: 'list' })).content)).not.toContain('Door')
  context.run.mockResolvedValueOnce({
    success: true,
    output: { asset_path: '/Game/Imported/Door', saved: true }
  })
  await scultaTools[1].execute('import', { name: 'Door', revision: 1, local: true })
  const script: string = context.run.mock.calls[0][0]
  const literal = script.split('\n')[0].split("'request': ")[1].slice(0, -1)
  expect(JSON.parse(JSON.parse(literal))).toMatchObject({
    project: context.project,
    local: true,
    path
  })
})

it('rejects traversal, failed builds, modified output and cross-project writes', async () => {
  await expect(model({ ...input, name: '../Box' })).rejects.toThrow()
  context.build.mockRejectedValueOnce(new Error('bad geometry'))
  await expect(model(input)).rejects.toThrow('bad geometry')
  expect(await readdir(dir)).toEqual([])
  await model(input)
  await writeFile(join(dir, 'r1', 'Door.glb'), 'changed')
  await expect(send()).rejects.toThrow(/GLB/)
  const source = await model({ action: 'read', name: 'Door' })
  expect(source.details).toBeUndefined()
  expect(source.content[0]).toMatchObject({
    type: 'text',
    text: expect.stringContaining('"rebuild":true')
  })
  await model({ ...input, code: 'units("cm")\n' + input.code, base_revision: 1 })
  expect(await readFile(join(dir, 'r2', 'Door.sculta'), 'utf8')).toBe('units("cm")\n' + input.code)
  context.session = join(context.project, 'other')
  await expect(send()).rejects.toThrow(/bound session/)
  expect(context.run).not.toHaveBeenCalled()
})

it('uses the UE receipt rather than requested dimensions and never treats a partial write as success', async () => {
  await model(input)
  const output = {
    asset_path: '/Game/Imported/SavedDoor.SavedDoor',
    size_cm: [99.99, 20, 220],
    saved: true,
    status: 'created'
  }
  context.run.mockResolvedValueOnce({ success: true, output })
  expect((await send()).details).toEqual(output)
  context.run.mockResolvedValueOnce({
    success: false,
    error: 'Editor disconnected',
    unconfirmed: true
  })
  await expect(send()).rejects.toThrow('Editor disconnected')
  context.run.mockResolvedValueOnce({ success: true, output: { ...output, saved: false } })
  await expect(send()).rejects.toThrow(/Unconfirmed/)
  await writeFile(join(dir, 'r1', 'Door.sculta'), 'changed')
  await expect(send()).rejects.toThrow(/Source changed/)
})
