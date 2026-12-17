/** @vitest-environment node */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { tmpdir } from 'node:os'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { readUeJsonFile, readUeTextFile } from '../../utils/ueTextFile'
import { listEngineTemplates } from './engineTemplates'
import { materialize, selectTemplate } from './newWorkspace'
import { createProjectTool } from '../../agent-v3/tools/createProject'

let dir: string, root: string, src: string
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'workspace-'))
  root = join(dir, 'New Game')
  src = join(dir, 'Templates', 'TP_ThirdPerson')
  await fs.mkdir(join(src, 'Config'), { recursive: true })
  await fs.mkdir(join(src, 'Source'))
  await fs.mkdir(root)
  await fs.writeFile(
    join(src, 'TP_ThirdPerson.uproject'),
    JSON.stringify({ EngineAssociation: '' })
  )
  await fs.writeFile(
    join(src, 'Config', 'DefaultEngine.ini'),
    Buffer.from('\uFEFF[Settings]\nTitle=测试', 'utf16le')
  )
})
afterEach(async () => {
  await fs.rm(dir, { force: true, recursive: true })
})
const templates = (): ReturnType<typeof listEngineTemplates> =>
  listEngineTemplates([
    { version: '5.7', rootPath: dir },
    { version: '5.6', rootPath: dir }
  ])
it('selects a local template, handles C++ prerequisites and binds a descriptor with the actual engine', async () => {
  const all = await templates()
  expect(() => selectTemplate(all, {})).toThrow(/ThirdPersonBP/)
  expect(() => selectTemplate(all, { cpp: true, engine: '5.4' })).toThrow()
  expect(selectTemplate(all, { cpp: true, engine: '5.6' }).engineVersion).toBe('5.6')
  const template = selectTemplate(all, { cpp: true })
  await fs.mkdir(join(root, '.git'))
  const target = await materialize(root, template, 'Sample')
  expect(target).toBe(join(root, 'Sample.uproject'))
  expect(await readUeJsonFile(target)).toMatchObject({ EngineAssociation: '5.7' })
  const config = await readUeTextFile(join(root, 'Config', 'DefaultEngine.ini'))
  expect(config).toContain('Title=测试')
  expect(config).toContain('/Script/Sample.SampleCharacter')
  await expect(materialize(root, template, 'Other')).rejects.toThrow(/not empty/)
})
it('keeps user files and rejects path input, invalid names and missing template packs', async () => {
  const t = selectTemplate(await templates(), { cpp: true })
  for (const name of ['../Other', 'CON', 'Engine'])
    await expect(materialize(root, t, name)).rejects.toThrow()
  await expect(createProjectTool.execute('id', { project_path: dir })).rejects.toThrow()
  await expect(
    materialize(root, { ...t, sharedContentPacks: ['Missing'] }, 'Game')
  ).rejects.toThrow(/Missing/)
  expect(await fs.readdir(root)).toEqual([])
  await fs.writeFile(join(root, '.git'), 'gitdir: elsewhere')
  await expect(materialize(root, t, 'Game')).rejects.toThrow(/not empty/)
  await fs.unlink(join(root, '.git'))
  await fs.writeFile(join(root, 'keep'), 'user')
  await expect(materialize(root, t, 'Game')).rejects.toThrow()
  expect(await fs.readFile(join(root, 'keep'), 'utf8')).toBe('user')
})
