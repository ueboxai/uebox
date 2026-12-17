import { beforeEach, expect, it, vi } from 'vitest'
import { capturesSavedFiles } from '../../services/project/taskCapture'
import { callUe } from './defineUeTool'
import { meshActorTools } from './meshActors'

vi.mock('./defineUeTool', () => ({ callUe: vi.fn() }))
const rpc = vi.mocked(callUe)
const [find, replace] = meshActorTools()
const input = { paths: ['A', 'B'], mesh: '/Game/SM_Door.SM_Door', blueprint_path: '/Game/BP_Door' }
const actor = {
  original: 'A',
  path: 'Real_2',
  transform: { location: { x: 42 } },
  original_hidden: true,
  original_collision_off: true,
  transform_matches: true
}
const failed = { ...actor, original: 'B', path: 'Real_3', original_collision_off: false }
const receipt = { level: '/Game/Village', dirty: true, failed_count: 1, actors: [actor, failed] }
beforeEach(() => vi.resetAllMocks())
it('queries without a write and keeps the actual distance and total', async () => {
  const result = {
    total: 450,
    actors: [{ path: 'A', transform: {}, mesh: input.mesh, distance_cm: 99, replaceable: true }]
  }
  rpc.mockResolvedValue(result)
  expect((await find.execute('read', { mesh: 'SM_Door', limit: 1 })).details).toEqual(result)
  expect(find.unrealBox.risk).toBe('safe')
  expect(replace.unrealBox.risk).toBe('mutating')
  expect(capturesSavedFiles(replace.name)).toBe(true)
})
it('reports partial collision failure first and preserves actual spawned paths and transforms', async () => {
  rpc.mockResolvedValue(receipt)
  const r = await replace.execute('write', input)
  expect(r.content[0]).toMatchObject({
    text: expect.stringMatching(/^1 succeeded \/ 1 failed\nB collision active/)
  })
  expect(r.details).toEqual(receipt)
})
it('rejects duplicates before RPC and refuses unverifiable results or total failure', async () => {
  await expect(replace.execute('w', { ...input, paths: ['A', 'A'] })).rejects.toThrow()
  expect(rpc).not.toHaveBeenCalled()
  rpc.mockResolvedValue(receipt)
  await expect(replace.execute('w', { ...input, paths: ['B', 'A'] })).rejects.toThrow('Unexpected')
  rpc.mockResolvedValue({ ...receipt, actors: [failed] })
  await expect(replace.execute('w', { ...input, paths: ['B'] })).rejects.toThrow('0 succeeded')
})
