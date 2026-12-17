/** @vitest-environment node */
import { it, vi, expect, beforeEach } from 'vitest'
import { callUe } from './defineUeTool'
import { exploreTool, summarizeTour } from './explore'

vi.mock('./defineUeTool', () => ({ callUe: vi.fn() }))
vi.mock('../core/projectTargetContext', () => ({
  getTargetConnectionId: () => 'test',
  getCallTargetProjectPath: () => '/game'
}))
const rpc = vi.mocked(callUe)
beforeEach(() => {
  vi.resetAllMocks()
})
const spawn = { x: -600, y: 0, z: 92 }
const visit = {
  target: 'Door_7',
  name: 'Door_C_1',
  class: 'Hinge',
  location: { x: 30, y: 0, z: 0 },
  player: { x: -75, y: 0, z: 92 },
  distance_xy: 105,
  route: 'grid',
  waypoints: 3,
  status: 'reached',
  player_input: true,
  key: 'E',
  before: { 'Panel.yaw': 0, locked: false },
  after: { 'Panel.yaw': 15, locked: false }
}
const report = {
  ran: true,
  error_count: 0,
  scenario: { spawn, discovered: 1, complete: true, samples: [visit] }
}
it('uses no target list, teleport, external judge or captures and returns actual movement and changed values', async () => {
  rpc.mockResolvedValue(report)
  const result = await exploreTool.execute('tour', { watch: ['locked'] })
  expect(exploreTool.unrealBox.risk).toBe('mutating')
  expect(rpc.mock.calls[0][1]).toMatchObject({
    scenario: { explore: true, key: 'E', watch: ['locked'] },
    screenshot: false
  })
  expect(rpc.mock.calls[0][1].scenario).not.toHaveProperty('offset')
  expect(result.details).toMatchObject({
    status: 'observed',
    reached: 1,
    confirmed_inputs: 1,
    spawn,
    visits: [{ target: 'Door_7', observed: { 'Panel.yaw': [0, 15], locked: [false, false] } }]
  })
})
it('reports partial coverage, unavailable observations, errors and unconfirmed keys separately', () => {
  const blocked = { ...visit, target: 'Door_8', status: 'blocked', player_input: false }
  expect(
    summarizeTour(
      {
        ...report,
        scenario: { ...report.scenario, discovered: 3, complete: false, samples: [visit, blocked] }
      },
      {}
    )
  ).toMatchObject({ status: 'incomplete', reached: 1, unvisited: 1, confirmed_inputs: 1 })
  expect(summarizeTour(report, { watch: ['missing'] })).toMatchObject({
    status: 'incomplete',
    unavailable_watch: ['missing']
  })
  expect(summarizeTour(report, { key: 'F' })).toMatchObject({
    status: 'incomplete',
    confirmed_inputs: 0
  })
  expect(summarizeTour({ ...report, error_count: 1 }, {})).toMatchObject({ status: 'errors' })
  expect(() => summarizeTour({ ran: true }, {})).toThrow(/Update/)
})
it('keeps the actual unchanged value when a peer of the same class moved', () => {
  const stationary = { ...visit, target: 'Door_8', after: visit.before }
  expect(
    summarizeTour(
      {
        ...report,
        scenario: { ...report.scenario, discovered: 2, samples: [stationary, visit] }
      },
      {}
    )
  ).toMatchObject({
    status: 'observed',
    visits: [
      { changes: 0, observed: { 'Panel.yaw': [0, 0] } },
      { changes: 1, observed: { 'Panel.yaw': [0, 15] } }
    ]
  })
})
it('refuses arbitrary input or placements before starting PIE', async () => {
  await expect(exploreTool.execute('tour', { offset: [0, 0, 0] })).rejects.toThrow()
  await expect(exploreTool.execute('tour', { key: 'Tilde' })).rejects.toThrow()
  expect(rpc).not.toHaveBeenCalled()
})
