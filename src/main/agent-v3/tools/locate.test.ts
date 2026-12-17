/** @vitest-environment node */
import { beforeEach, expect, it, vi } from 'vitest'
import { callUe } from './defineUeTool'
import { locateTool } from './locate'
vi.mock('./defineUeTool', () => ({ callUe: vi.fn() }))
const rpc = vi.mocked(callUe)
const asset = '/Game/Bench/BP_Door'
const node_id = 'a'.repeat(32)
beforeEach(() => vi.resetAllMocks())
it('changes focus only with write permission and returns actual actor identity from UE', async () => {
  expect(locateTool.unrealBox.risk).toBe('mutating')
  const actor = {
    name: 'BP_Door_C_5',
    label: 'Door_01',
    path: '/Game/Team.Team:PersistentLevel.BP_Door_C_5',
    class: 'BP_Door_C'
  }
  rpc.mockResolvedValue({ selectedActors: [actor], selectedActorCount: 1 })
  const result = await locateTool.execute('test', { actor: 'Door_01' })
  expect(result.details).toEqual({ selectedActors: [actor], selectedActorCount: 1 })
  await expect(locateTool.execute('test', { actor: 'Door_02' })).rejects.toThrow()
})
it('checks the selected asset and GUID, including material GUID formatting', async () => {
  const opened = { name: 'BP_Door', path: asset + '.BP_Door', type: 'blueprint', isModified: true }
  rpc.mockResolvedValue({
    opened,
    node_id: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',
    title: 'Actual'
  })
  expect((await locateTool.execute('test', { asset, node_id })).details).toMatchObject({
    opened,
    title: 'Actual'
  })
  await expect(locateTool.execute('test', { asset, node_id: 'c'.repeat(32) })).rejects.toThrow()
  await expect(locateTool.execute('test', { asset: '/Game/Another', node_id })).rejects.toThrow()
})
it('rejects mixed or positional targets before changing selection', async () => {
  for (const args of [
    {},
    { asset, actor: 'Door' },
    { actor: 'Door', node_id },
    { asset, node_id: 'Expression_0' },
    { asset: '/Game/../Private' }
  ])
    await expect(locateTool.execute('test', args)).rejects.toThrow()
  expect(rpc).not.toHaveBeenCalled()
})
