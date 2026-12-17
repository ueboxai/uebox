/** @vitest-environment node */
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { TaskFiles } from './taskFiles'
import { capturesSavedFiles } from './taskCapture'

let root: string
let store: TaskFiles
const id = 'a'.repeat(32)
const bp = 'Content/Door.uasset'
const map = 'Content/Test.umap'
const project = (): string => join(root, 'Test.uproject')
const reopen = (): TaskFiles => new TaskFiles(project(), join(root, 'profile'))
const write = (file: string, value: string): Promise<void> => fs.writeFile(join(root, file), value)
const read = async (file: string): Promise<string> =>
  (await fs.readFile(join(root, file))).toString()
const closed = async (): Promise<void> => {}
const checksum = (s: string): string => createHash('md5').update(s).digest('hex')

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'task 文件 '))
  await fs.mkdir(join(root, 'Content'))
  await fs.writeFile(project(), '{}')
  store = reopen()
  await write(bp, 'original')
  await write(map, 'level')
})
afterEach(async () => fs.rm(root, { recursive: true, force: true }))

async function save(path: string, after: string | null, tool = 'edit'): Promise<void> {
  const task = await store.begin(id, tool)
  const dir = join(root, 'Saved/UnrealBox/TaskStaging', task.pending!)
  await fs.mkdir(dir, { recursive: true })
  const backup = await fs.copyFile(join(root, path), join(dir, '0')).then(
    () => '0',
    (err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
      return ''
    }
  )
  if (after === null) await fs.unlink(join(root, path))
  else await write(path, after)
  await store.finish(task, {
    version: 1,
    errors: [],
    files: [{ path, backup, after: after === null ? '' : checksum(after) }]
  })
}

it('restores the earliest bytes of a multi-save turn after restart, including creations and deletions', async () => {
  await save(bp, 'one')
  await save(bp, 'two')
  await save(map, null)
  const created = 'Content/New.uasset'
  await save(created, 'generated')
  store = reopen()
  const [task] = await store.list()
  expect(task.id).toBe(id)
  expect(await store.restore(task, closed)).toEqual([bp, map, created])
  expect(await read(bp)).toBe('original')
  expect(await read(map)).toBe('level')
  await expect(read(created)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(store.restore(await reopen().load(id), closed)).rejects.toThrow('已恢复')
})

it('groups in-editor Python and native level writes but protects a later manual edit', async () => {
  expect(capturesSavedFiles('ue_run_python_script')).toBe(true)
  expect(capturesSavedFiles('ue_run_console_command')).toBe(false)
  await save(map, 'placed', 'ue_replace_mesh_actors')
  await save(map, 'adjusted', 'ue_run_python_script')
  const task = await reopen().load(id)
  expect(task.tools).toEqual(['ue_replace_mesh_actors', 'ue_run_python_script'])
  expect(task.files).toHaveLength(1)
  await write(map, 'manual')
  await expect(store.begin(id, 'ue_run_python_script')).rejects.toThrow(map)
  await expect(store.restore(task, closed)).rejects.toThrow(map)
  expect(await read(map)).toBe('manual')
})

it('a user edit to one file blocks the whole task and any further writes in that turn', async () => {
  await save(bp, 'agent')
  await save(map, 'edited')
  await write(map, 'user')
  await expect(store.begin(id, 'edit')).rejects.toThrow(map)
  await expect(store.restore(await store.load(id), closed)).rejects.toThrow(map)
  expect(await read(bp)).toBe('agent')
  expect(await read(map)).toBe('user')
})

it('rolls back earlier files if another writer wins after the preflight', async () => {
  await save(bp, 'agent')
  await save(map, 'edited')
  let checks = 0
  await expect(
    store.restore(await store.load(id), async () => {
      if (++checks === 2) await write(map, 'racing user edit')
    })
  ).rejects.toThrow(map)
  expect(await read(bp)).toBe('agent')
  expect(await read(map)).toBe('racing user edit')
})

it('never restores an interrupted capture or skips a missing backup', async () => {
  await save(bp, 'after')
  await store.begin(id, 'edit')
  await expect(reopen().restore(await reopen().load(id), closed)).rejects.toThrow('中断')
  expect(await read(bp)).toBe('after')
})

it('checks the stored content before touching the editor or live files', async () => {
  await save(bp, 'after')
  const task = await store.load(id)
  const dir = join(root, 'profile/TaskSnapshots')
  const [key] = await fs.readdir(dir)
  await fs.writeFile(join(dir, key, task.files[0].before!), 'corrupt')
  await expect(store.restore(task, closed)).rejects.toThrow(bp)
  expect(await read(bp)).toBe('after')
})

it('rejects manual changes between the engine write and the disk receipt', async () => {
  const task = await store.begin(id, 'edit')
  await expect(
    store.finish(task, {
      version: 1,
      errors: [],
      files: [{ path: bp, backup: '', after: checksum('other') }]
    })
  ).rejects.toThrow(bp)
  await expect(store.restore(await store.load(id), closed)).rejects.toThrow(bp)
})

it.each([
  'Content/../other.uasset',
  'Content/x\\..\\y.uasset',
  'Other.uproject',
  'Saved/test.cpp',
  'Content/X:stream.uasset'
])('rejects an unsafe receipt path %s', async (path) => {
  const task = await store.begin(id, 'edit')
  await expect(
    store.finish(task, { version: 1, errors: [], files: [{ path, backup: '', after: '' }] })
  ).rejects.toThrow()
})

it('refuses junctions even if introduced between capture and restore', async () => {
  await save(bp, 'agent')
  await fs.rename(join(root, 'Content'), join(root, 'moved'))
  await fs.symlink(join(root, 'moved'), join(root, 'Content'), 'junction')
  await expect(store.restore(await store.load(id), closed)).rejects.toThrow('链接')
  expect(await read(bp)).toBe('agent')
})
