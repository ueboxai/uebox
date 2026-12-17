import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { expect, it, vi } from 'vitest'
import { buildBlueprint, exposeBlueprintBuild } from './blueprintBuild'

const input = {
  name: 'BP_New',
  nodes: [{ id: 'event', class: 'Event', member_name: 'ReceiveTick' }]
}
const blueprint_path = '/Game/BP_Actual.BP_Actual'
const created = { created: true, saved: true, failed_count: 0, blueprint_path }
const graph = { blueprint_path, created_count: 1, connection_count: 0 }
const compiled = { success: true, saved: true, path: blueprint_path }
const reply = (structuredContent: Record<string, unknown>): CallToolResult => ({
  content: [
    { type: 'text', text: 'raw' },
    { type: 'text', text: 'capture warning' }
  ],
  structuredContent
})

it('only offers the batch if every constituent tool is exposed', () => {
  const tools = new Map<string, Tool>()
  for (const name of [
    'blueprint_create',
    'blueprint_apply_graph',
    'blueprint_compile',
    'blueprint_set_property'
  ]) {
    exposeBlueprintBuild(tools)
    expect(tools.has('blueprint_build')).toBe(false)
    tools.set(name, {
      name,
      inputSchema: {
        type: 'object',
        properties: { nodes: { type: 'array' }, connections: { type: 'array' } }
      }
    })
  }
  exposeBlueprintBuild(tools)
  expect(tools.get('blueprint_build')?.inputSchema.required).toEqual(['name', 'nodes'])
})

it('uses the actual created path, compiles once after edits and preserves host warnings', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(reply(created))
    .mockResolvedValueOnce(
      reply({ success: true, blueprint_path, component_name: 'DefaultSceneRoot' })
    )
    .mockResolvedValueOnce(reply(graph))
    .mockResolvedValueOnce(reply(compiled))
  const result = await buildBlueprint({ ...input, root_properties: { Mobility: 'Static' } }, send)
  expect(result.isError).not.toBe(true)
  expect(send.mock.calls.map((c) => c[0])).toEqual([
    'blueprint_create',
    'blueprint_set_property',
    'blueprint_apply_graph',
    'blueprint_compile'
  ])
  expect(send.mock.calls[1][1]).toMatchObject({
    blueprint_path: '/Game/BP_Actual',
    auto_compile: false
  })
  expect(send.mock.calls[2][1]).toMatchObject({ blueprint_path: '/Game/BP_Actual', compile: false })
  expect(send.mock.calls[3][1]).toEqual({ blueprint_path: '/Game/BP_Actual', save: true })
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining('BP_Actual') })
  expect(result.content[1]).toMatchObject({ text: 'capture warning' })
})

it.each([
  { created: false },
  { failed_count: 1 },
  { saved: false },
  { blueprint_path: '/Engine/BP_Old' }
])('never changes a reused or uncertain asset %j', async (change) => {
  const send = vi.fn().mockResolvedValue(reply({ ...created, ...change }))
  expect((await buildBlueprint(input, send)).isError).toBe(true)
  expect(send).toHaveBeenCalledOnce()
})

it('stops on a lost reply without retry or compile', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(reply(created))
    .mockRejectedValueOnce(new Error('timeout'))
  const result = await buildBlueprint(input, send)
  expect(result.content[0]).toMatchObject({
    text: expect.stringMatching(/^1 succeeded \/ 1 failed.*timeout/)
  })
  expect(send).toHaveBeenCalledTimes(2)
})

it('does not report a saved Blueprint on failed final save', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(reply(created))
    .mockResolvedValueOnce(reply(graph))
    .mockResolvedValueOnce(reply({ ...compiled, saved: false }))
  expect((await buildBlueprint(input, send)).isError).toBe(true)
})
