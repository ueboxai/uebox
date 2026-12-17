import { z } from 'zod'

const field = z.string().regex(/^[\p{L}\p{N}_ ]{1,80}(?:\.(?:yaw|pitch|roll|visible|text))?$/u)
const scalar = z.union([z.string().max(128), z.number().finite(), z.boolean()])
const step = z
  .object({
    offset: z
      .array(z.number().finite().min(-100000).max(100000))
      .length(3)
      .optional()
      .describe(
        'PIE only. Place player at target + world XYZ cm and face target. Placement is not navigation.'
      ),
    walk_to_cm: z
      .number()
      .min(1)
      .max(100000)
      .optional()
      .describe(
        'Approach via pawn movement input until within XY radius. Direct line, no teleport or pathfinding.'
      ),
    key: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('Viewport FKey such as E or SpaceBar. Verify actual effects.'),
    hold: z
      .number()
      .int()
      .min(1)
      .max(120)
      .optional()
      .describe('Frames to hold the key before release, default 1.'),
    wait_frames: z
      .number()
      .int()
      .min(1)
      .max(120)
      .optional()
      .describe('Settle after the action, default 3 frames. With no action just wait and observe.'),
    frame: z
      .boolean()
      .optional()
      .describe(
        'Sample a key frame for the FIRST target after this step, subject to screenshot permission.'
      ),
    expect: z
      .array(z.object({ field, equals: scalar }).strict())
      .min(1)
      .max(8)
      .optional()
      .describe('Check watched values for every target at this step. Numbers tolerate 0.01.')
  })
  .strict()

export const scenarioSchema = z
  .object({
    targets: z
      .array(z.string().trim().min(1).max(128))
      .min(1)
      .max(16)
      .describe(
        'Exact unique PIE actor labels or names. The steps repeat for each target in one PIE run.'
      ),
    watch: z
      .array(field)
      .min(1)
      .max(8)
      .describe(
        'Editable actor scalar, yaw, hidden, Component.yaw/pitch/roll/visible, or owned TextBlock.text. Missing values return null.'
      ),
    steps: z
      .array(step)
      .min(1)
      .max(8)
      .describe('At most one action per step. Up to 96 samples per call.')
  })
  .strict()

type Scenario = z.infer<typeof scenarioSchema>
const sampleSchema = z.object({
  target: z.string(),
  step: z.number().int(),
  time: z.number(),
  distance_xy: z.number(),
  player: z.array(z.number()).length(3),
  key: z.string().optional(),
  viewport_handled: z.boolean().optional(),
  player_input: z.boolean().optional(),
  values: z.record(z.string(), scalar.nullable())
})
export const publicScenario = z.object({
  status: z.enum(['observed', 'inconclusive', 'passed', 'failed']),
  checks: z.number().optional(),
  failed_checks: z.number().optional(),
  engine_error: z.boolean().optional(),
  missing: z.array(z.string()).optional(),
  failures: z.array(z.string()).optional(),
  reason: z.string().optional(),
  samples: z.array(sampleSchema).max(96)
})

const reportSchema = z.object({
  complete: z.boolean(),
  error: z.string().optional(),
  samples: z.array(sampleSchema).max(96)
})

export function scenarioIssue(plan: Scenario): string | undefined {
  if (
    new Set(plan.targets).size !== plan.targets.length ||
    plan.targets.length * plan.steps.length > 96
  )
    return 'Use unique targets and at most 96 total steps.'
  for (const action of plan.steps) {
    if (
      [action.key, action.walk_to_cm, action.offset].filter((v) => v !== undefined).length > 1 ||
      (action.hold && !action.key)
    )
      return 'Choose one action per step. A hold duration requires a key.'
    if (action.expect?.some((check) => !plan.watch.includes(check.field)))
      return 'Each expected field must be in watch.'
  }
  return undefined
}

// A successful RPC just means the run returned. Only real post-action values
// count as evidence. Missing observations must not satisfy a negative check.
export function assessScenario(
  plan: Scenario,
  raw: unknown,
  engineError: boolean
): Record<string, unknown> {
  const parsed = reportSchema.safeParse(raw)
  if (!parsed.success)
    return {
      status: 'inconclusive',
      reason: 'No valid scenario evidence. Update UnrealAgentLink and retry.',
      samples: []
    }
  const { complete, error, samples } = parsed.data
  const failures: string[] = []
  const missing = new Set<string>()
  let checks = 0
  for (const [i, row] of samples.entries()) {
    const index = i % plan.steps.length
    const action = plan.steps[index]
    if (
      row.step !== index ||
      row.target !== plan.targets[Math.floor(i / plan.steps.length)] ||
      row.key !== action.key
    ) {
      missing.add('Unexpected sample or input order')
      continue
    }
    if (action.key && row.player_input !== true)
      missing.add('Player input did not confirm ' + action.key)
    if (action.walk_to_cm && row.distance_xy > action.walk_to_cm + 0.1)
      missing.add('Approach not confirmed')
    for (const name of plan.watch) {
      if (row.values[name] == null) missing.add(name)
    }
    for (const check of action.expect ?? []) {
      const value = row.values[check.field]
      if (value == null) continue
      checks++
      const matches =
        typeof value === 'number' && typeof check.equals === 'number'
          ? Math.abs(value - check.equals) <= 0.01
          : value === check.equals
      if (!matches)
        failures.push(
          row.target +
            ' step ' +
            index +
            ' ' +
            check.field +
            ' expected ' +
            JSON.stringify(check.equals) +
            ' observed ' +
            JSON.stringify(value)
        )
    }
  }
  if (!complete || error || samples.length !== plan.targets.length * plan.steps.length)
    missing.add(error || 'Incomplete run')
  const status =
    engineError || failures.length
      ? 'failed'
      : missing.size
        ? 'inconclusive'
        : checks
          ? 'passed'
          : 'observed'
  return {
    status,
    checks,
    engine_error: engineError,
    failed_checks: failures.length,
    failures: failures.slice(0, 24),
    missing: [...missing],
    samples
  }
}
