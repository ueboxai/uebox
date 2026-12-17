// @vitest-environment node
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, it, expect, vi } from 'vitest'
import type { VaultInfo } from '../../sqliteDataBase/VaultManager'
import type { AssetData } from '../../sqliteDataBase/models/assetData'
import { localSource, planLocalPackages, importLocal, findLocal } from './localLibrary'
import { taskCapture } from './taskCapture'
const env = vi.hoisted(() => ({
  call: vi.fn(),
  current: vi.fn(),
  open: vi.fn(),
  asset: vi.fn(),
  project: vi.fn()
}))
vi.mock('../../sqliteDataBase', () => ({
  getDatabaseManager: () => ({
    getVaultManager: () => ({ getCurrentVault: env.current, withVaultDatabase: env.open })
  })
}))
vi.mock('../../sqliteDataBase/models/assetData', () => ({ getAssetDataByKey: env.asset }))
vi.mock('../../sqliteDataBase/models/assetRankedSearch', () => ({
  rankedSearchVault: () => null,
  getAssetRowsByIds: () => []
}))
vi.mock('../../agent-v3/tools/adapted/asset/vaultScope', () => ({}))
vi.mock('../../agent-v3/tools/defineUeTool', () => ({ callUe: env.call }))
vi.mock('../../agent-v3/core/projectTargetContext', () => ({ getTargetConnectionId: () => 'c' }))
vi.mock('../../utils/UnrealPathManager', () => ({ default: { isSourceBuildGUID: () => false } }))
vi.mock('./prepareWorkspace', () => ({ workspaceFile: env.project }))
vi.mock('./packageImports', () => ({ readPackageImports: async () => [] }))
let dir: string, project: string, vault: VaultInfo
const door = {
  assetKey: 'key',
  assetName: 'Door',
  softPath: '/Game/Doors/Door',
  filePath: 'Door.uasset',
  engineVersion: '5.7'
} as AssetData
const dep = { ...door, filePath: 'Hinge.uasset', softPath: '/Game/Hinge' }
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'local-vault-'))
  project = join(dir, '门.uproject')
  vault = { path: join(dir, 'local'), id: 'one', vaultType: 'backup', name: '门' } as VaultInfo
  await fs.mkdir(vault.path)
  await fs.mkdir(join(dir, 'Content/Doors'), { recursive: true })
  await fs.writeFile(project, Buffer.from('\uFEFF{"EngineAssociation":"5.7"}', 'utf16le'))
  await fs.writeFile(join(vault.path, 'Door.uasset'), 'open')
  env.project.mockResolvedValue(project)
  env.current.mockReturnValue(vault)
  env.open.mockImplementation((_id, fn) => fn({}, vault))
  env.asset.mockReturnValue(door)
  env.call.mockReset()
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})
it('rejects redirected, remote, missing and newer packages before copying', async () => {
  for (const filePath of [
    '../门.uproject',
    '//example/file.uasset',
    'https://example/a',
    'missing.uasset'
  ]) {
    await expect(localSource(vault, { ...door, filePath })).rejects.toThrow()
  }
  await expect(
    planLocalPackages(project, { ...door, engineVersion: '5.8' }, vault, () => undefined)
  ).rejects.toThrow(/newer/)
  await expect(
    planLocalPackages(
      project,
      door,
      vault,
      () => undefined,
      async () => ['/Game/Hinge']
    )
  ).rejects.toThrow(/Missing/)
  await expect(
    planLocalPackages(
      project,
      door,
      vault,
      () => undefined,
      async () => null
    )
  ).rejects.toThrow(/Unreadable/)
  expect(await fs.readdir(join(dir, 'Content/Doors'))).toEqual([])
})
it('walks dependency cycles once, keeps sidecars and rejects even same-length edits', async () => {
  await fs.writeFile(join(vault.path, 'Hinge.uasset'), '123')
  await fs.writeFile(join(vault.path, 'Hinge.ubulk'), '456')
  const plan = (): ReturnType<typeof planLocalPackages> =>
    planLocalPackages(
      project,
      door,
      vault,
      () => dep,
      async (file) => [file.endsWith('Door.uasset') ? '/Game/Hinge' : '/Game/Doors/Door']
    )
  expect((await plan()).map((p) => p.path)).toEqual([
    'Content/Doors/Door.uasset',
    'Content/Hinge.ubulk',
    'Content/Hinge.uasset'
  ])
  await fs.writeFile(join(dir, 'Content/Doors/Door.uasset'), 'open')
  expect(await plan()).toHaveLength(2)
  await fs.writeFile(join(dir, 'Content/Hinge.uasset'), '321')
  await expect(plan()).rejects.toThrow(/nothing overwritten/)
})
it('binds search references to the current record and returns the actual editor type and path', async () => {
  const db = { prepare: () => ({ all: () => [door] }) } as unknown as Parameters<
    typeof findLocal
  >[0]
  const [hit] = findLocal(db, vault, 'Door', 1)
  expect(JSON.stringify(hit)).not.toContain(vault.path)
  const created: { path: string; backup: string; after: string }[] = []
  const run = (): Promise<Record<string, unknown>> =>
    taskCapture.run({ owner: 't', id: 'op', connectionId: 'c', created }, () =>
      importLocal(dir, hit.ref)
    )
  env.asset.mockReturnValueOnce({ ...door, filePath: 'other.uasset' })
  await expect(run()).rejects.toThrow(/changed/)
  env.call.mockResolvedValueOnce({
    ok: true,
    touched: [],
    other: [{ package: door.softPath }],
    unsavable: []
  })
  await expect(run()).rejects.toThrow(/unsaved/)
  expect(created).toEqual([])
  env.call
    .mockResolvedValueOnce({ ok: true, touched: [], other: [], unsavable: [] })
    .mockResolvedValueOnce({
      path: door.softPath + '.Door',
      package: door.softPath,
      class: 'SkeletalMesh'
    })
  expect(await run()).toMatchObject({
    copied: 1,
    assets: [{ path: door.softPath + '.Door', kind: 'SkeletalMesh' }]
  })
  expect(created[0].path).toBe('Content/Doors/Door.uasset')
  env.current.mockReturnValueOnce({ ...vault, id: 'other' })
  await expect(run()).rejects.toThrow(/matching local/)
})
