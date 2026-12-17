/** @vitest-environment node */
import { describe, it, expect } from 'vitest'
import { scenarioSchema, assessScenario, scenarioIssue } from './playScenario'

const step = {
  key: 'E',
  expect: [
    { field: 'Knob.yaw', equals: 90 },
    { field: 'Prompt.visible', equals: false }
  ]
}
const plan = { targets: ['Lever'], watch: ['Knob.yaw', 'Prompt.visible'], steps: [step] }
const row = {
  target: 'Lever',
  step: 0,
  time: 0.6,
  distance_xy: 121,
  player: [105, 60, 92],
  key: 'E',
  viewport_handled: false,
  player_input: true,
  values: { 'Knob.yaw': 89.9999, 'Prompt.visible': false }
}
const report = { complete: true, samples: [row] }

describe('Codex PIE scenarios', () => {
  it('accepts observed player input even when the gameplay handler does not consume it', () => {
    expect(assessScenario(plan, report, false)).toMatchObject({
      status: 'passed',
      checks: 2,
      samples: [row]
    })
  })
  it('reports observed values instead of echoing expectations', () => {
    const samples = [{ ...row, values: { ...row.values, 'Knob.yaw': 15 } }]
    expect(assessScenario(plan, { complete: true, samples }, false)).toMatchObject({
      status: 'failed',
      failed_checks: 1,
      failures: [expect.stringContaining('observed 15')],
      samples
    })
  })
  it('does not pass an untested scenario or a run with engine errors', () => {
    expect(assessScenario({ ...plan, steps: [{ key: 'E' }] }, report, false).status).toBe(
      'observed'
    )
    expect(assessScenario(plan, report, true).status).toBe('failed')
  })
  it.each([
    undefined,
    { complete: false, samples: [] },
    { complete: true, samples: [{ ...row, player_input: false }] },
    { complete: true, samples: [{ ...row, values: { 'Prompt.visible': null } }] },
    { complete: true, samples: [{ ...row, step: 1 }] },
    { complete: true, samples: [{ ...row, target: 'Other' }] }
  ])('incomplete, missing, wrong-target and unconfirmed input are inconclusive', (raw) => {
    expect(assessScenario(plan, raw, false).status).toBe('inconclusive')
  })
  it('rejects mixed actions, unobserved checks and oversized plans', () => {
    expect(scenarioIssue({ ...plan, steps: [{ key: 'E', walk_to_cm: 150 }] })).toBeTruthy()
    expect(scenarioIssue({ ...plan, watch: ['Other'] })).toBeTruthy()
    expect(
      scenarioIssue({
        ...plan,
        targets: Array.from({ length: 16 }, (_, i) => String(i)),
        steps: Array(8).fill(step)
      })
    ).toBeTruthy()
    expect(scenarioSchema.safeParse({ ...plan, steps: [{ offset: [1, 2] }] }).success).toBe(false)
    expect(scenarioSchema.safeParse({ ...plan, watch: ['Owner.Object.Secret'] }).success).toBe(
      false
    )
    expect(scenarioSchema.safeParse({ ...plan, steps: [{ command: 'exec' }] }).success).toBe(false)
    expect(scenarioSchema.safeParse(plan).success).toBe(true)
  })
})
