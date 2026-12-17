/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callUe } from './defineUeTool'
import { blueprintChangeTools } from './blueprintChanges'

vi.mock('./defineUeTool', () => ({ callUe: vi.fn() }))
const rpc = vi.mocked(callUe)
const [read, restore] = blueprintChangeTools()
const change_id = 'a'.repeat(32)
const blueprint_path = '/Game/Bench/BP_Door'
const entry = {
  change_id,
  blueprint_path,
  time: '2026-12-17',
  action: 'set_property',
  total: 1,
  restored: false,
  can_restore: true,
  diff: [
    { kind: 'property', target: 'defaults.OpenAngle', change: 'changed', before: '15', after: '78' }
  ]
}

beforeEach(() => vi.resetAllMocks())
describe('Blueprint history', () => {
  it('returns a machine-readable empty history', async () => {
    rpc.mockResolvedValue({ changes: [], __rpc: { code: 200 } })
    const result = await read.execute('r', {})
    expect(result.content).toEqual([{ type: 'text', text: '{"changes":[]}' }])
    expect(result.details).toEqual({ changes: [] })
  })

  it('keeps recovery out of read-only sessions', () => {
    expect(read.unrealBox.risk).toBe('safe')
    expect(restore.unrealBox.risk).toBe('destructive')
  })
  it('returns the observed diff and keeps pagination pinned to the change', async () => {
    rpc.mockResolvedValue({ changes: [entry] })
    const result = await read.execute('r', { change_id, offset: 25 })
    expect(rpc).toHaveBeenCalledWith(
      'blueprint.changes',
      { change_id, offset: 25 },
      expect.anything()
    )
    expect(result.details).toMatchObject({ changes: [entry] })
  })
  it('rejects pagination without a change ID', async () => {
    await expect(read.execute('r', { offset: 25 })).rejects.toThrow()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('returns aggregate counts and explicit coverage without paging through the diff', async () => {
    const change = {
      ...entry,
      diff: undefined,
      total: 530,
      truncated: true,
      counts: { 'pin.changed': 510, 'node.added': 2 },
      can_restore: false,
      blocked_reason: 'manual'
    }
    rpc.mockResolvedValue({ changes: [change] })
    expect((await read.execute('r', { summary: true })).details).toEqual({ changes: [change] })
    await expect(read.execute('r', {})).rejects.toThrow()
    await expect(read.execute('r', { summary: true, offset: 0 })).rejects.toThrow()
    expect(rpc).toHaveBeenCalledTimes(2)
  })
  it('refuses mismatched asset and ID responses', async () => {
    rpc.mockResolvedValue({ changes: [entry] })
    await expect(read.execute('r', { blueprint_path: '/Game/Other' })).rejects.toThrow()
    await expect(read.execute('r', { change_id: 'b'.repeat(32) })).rejects.toThrow()
  })
  it('requires a specific change before any restore', async () => {
    await expect(restore.execute('w', {})).rejects.toThrow()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('never retries a conflict as a generic undo', async () => {
    rpc.mockRejectedValue(new Error('Manual edit detected'))
    await expect(restore.execute('w', { change_id })).rejects.toThrow('Manual edit')
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('blueprint.restore_change', { change_id }, expect.anything())
  })
  it.each([{ restored: false }, { change_id: 'b'.repeat(32) }, { dirty: undefined }])(
    'never claims a failed or unverified restore %j',
    async (extra) => {
      rpc.mockResolvedValue({ change_id, blueprint_path, restored: true, dirty: true, ...extra })
      await expect(restore.execute('w', { change_id })).rejects.toThrow('无法核实')
    }
  )
  it('reports the editor asset and actual dirty flag after recovery', async () => {
    const receipt = { change_id, blueprint_path, restored: true, dirty: false }
    rpc.mockResolvedValue(receipt)
    expect((await restore.execute('w', { change_id })).details).toEqual(receipt)
  })
})
