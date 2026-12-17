import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { getCallTargetProjectPath, getTargetConnectionId } from '../core/projectTargetContext'
import { defineTool } from './defineTool'
import { callUe } from './defineUeTool'

const input = z
  .object({
    route: z
      .array(z.string().trim().min(1).max(128))
      .min(1)
      .max(48)
      .optional()
      .describe(
        'Walk to exact unique actor labels, names or tags in order in one PIE session. Repeats allowed. Omit match and limit. Stops at a missing, ambiguous or blocked step.'
      ),
    watch_actor: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Read watch fields on $player, $gameMode or one exact actor name, label or tag throughout the walk. Omit to observe each target.'
      ),
    settle_seconds: z
      .number()
      .min(0.1)
      .max(3)
      .optional()
      .describe('Time before final reading at each stop. Default 0.35.'),
    match: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional()
      .describe(
        'Optional actor label, class or tag substring. Omit to discover likely interactables.'
      ),
    key: z
      .string()
      .regex(/^(?:[A-Z]|SpaceBar|Enter|LeftMouseButton|RightMouseButton|Gamepad_[A-Za-z_]+)$/)
      .nullable()
      .optional()
      .describe('Interaction key, default E. Null for movement only.'),
    radius_cm: z
      .number()
      .min(10)
      .max(400)
      .optional()
      .describe('Approach radius, default 130 cm. Use a small radius for overlap triggers.'),
    limit: z.number().int().min(1).max(48).optional().describe('Maximum visits, default 24.'),
    watch: z
      .array(z.string().regex(/^[\p{L}\p{N}_ ]{1,80}(?:\.(?:yaw|pitch|roll|visible|text))?$/u))
      .max(8)
      .optional()
      .describe(
        'Optional observed properties as in ue_playtest, e.g. bLocked, Hint.visible. Component motion is inspected automatically.'
      )
  })
  .strict()
const position = z.object({ x: z.number(), y: z.number(), z: z.number() })
const values = z.record(z.string(), z.union([z.string(), z.boolean(), z.number(), z.null()]))
const visit = z.object({
  requested: z.string().optional(),
  observer: z.string().optional(),
  departure: values.optional(),
  target: z.string(),
  name: z.string(),
  class: z.string(),
  location: position,
  player: position.optional(),
  distance_xy: z.number().optional(),
  route: z.string(),
  waypoints: z.number(),
  key: z.string().optional(),
  player_input: z.boolean().optional(),
  before: values.optional(),
  after: values.optional()
})
const response = z.object({
  ran: z.boolean(),
  error_count: z.number(),
  blueprint_errors: z.array(z.string()).optional(),
  levels: z.object({ persistent: z.object({ package: z.string() }) }).optional(),
  scenario: z.object({
    spawn: position.optional(),
    discovered: z.number(),
    ordered: z.boolean().optional(),
    error: z.string().optional(),
    complete: z.boolean(),
    samples: z
      .array(visit.extend({ status: z.enum(['reached', 'blocked', 'disappeared']) }))
      .max(48),
    interrupted: visit.optional()
  })
})
export function summarizeTour(
  raw: unknown,
  options: z.infer<typeof input>
): Record<string, unknown> {
  const report = response.safeParse(raw).data
  if (!report)
    throw new Error(
      'No exploration evidence. Update UnrealAgentLink on the project card and restart UE.'
    )
  const { scenario } = report
  if (
    options.route &&
    (!scenario.ordered ||
      scenario.discovered !== options.route.length ||
      scenario.samples.some((row, i) => row.requested !== options.route?.[i]))
  )
    throw new Error('Missing or mismatched route evidence. Update UnrealAgentLink and restart UE.')
  // Keep the same measurements for peers (e.g. a locked door that did not
  // move), without dumping every transform of every unrelated component.
  const motion = new Map<string, Set<string>>()
  const changes = scenario.samples.map(({ before, after, class: type }) => {
    const fields = Object.keys(before ?? {}).filter(
      (field) => before?.[field] != null && after?.[field] != null && before[field] !== after[field]
    )
    const peers = motion.get(type) ?? new Set<string>()
    for (const field of fields) peers.add(field)
    motion.set(type, peers)
    return fields
  })
  const visits = scenario.samples.map(({ departure, before, after, ...row }, index) => {
    const changed = changes[index]
    const peers = [...(motion.get(row.class) ?? [])].filter((field) => before?.[field] != null)
    const fields = [...new Set([...(options.watch ?? []), ...changed, ...peers])].slice(0, 16)
    const observed = Object.fromEntries(
      fields.map((field) => [field, [before?.[field] ?? null, after?.[field] ?? null]])
    )
    const confirmed =
      options.key === null || (row.player_input === true && row.key === (options.key ?? 'E'))
    return {
      ...row,
      departure:
        departure &&
        Object.fromEntries((options.watch ?? []).map((k) => [k, departure[k] ?? null])),
      observed,
      changes: changed.length,
      confirmed_input: options.key === null ? undefined : confirmed
    }
  })
  const reached = visits.filter((v) => v.status === 'reached')
  const unavailable = (options.watch ?? []).filter((field) =>
    reached.some((v) => v.observed[field]?.includes(null))
  )
  const missing =
    unavailable.length > 0 ||
    reached.some(
      (v) =>
        v.confirmed_input === false ||
        (options.watch_actor && !v.observer) ||
        (options.route && options.watch?.some((field) => v.departure?.[field] == null))
    )
  const errors = report.error_count + (report.blueprint_errors?.length ?? 0)
  const complete =
    report.ran &&
    scenario.spawn &&
    scenario.complete &&
    !scenario.error &&
    !missing &&
    reached.length === scenario.discovered &&
    reached.length > 0
  return {
    status: errors ? 'errors' : complete ? 'observed' : 'incomplete',
    level: report.levels?.persistent.package,
    spawn: scenario.spawn,
    ordered: scenario.ordered,
    reason: scenario.error,
    discovered: scenario.discovered,
    reached: reached.length,
    confirmed_inputs: reached.filter((v) => v.confirmed_input).length,
    unvisited: Math.max(0, scenario.discovered - visits.length),
    unavailable_watch: unavailable.length ? unavailable : undefined,
    interrupted: scenario.interrupted?.target,
    error_count: report.error_count,
    blueprint_errors: report.blueprint_errors,
    visits
  }
}

export const exploreTool = defineTool({
  name: 'ue_explore',
  namespace: 'ue.editor',
  risk: 'mutating',
  concurrency: 'sequential',
  description:
    'Walk from spawn in real PIE. Use {} for discovery or route for ordered gameplay (pickups, gates, goals). Use key:null to walk only. Track progress with watch_actor and watch. departure is before walking, observed pairs are [on arrival before key, after settling]. Verify effects, not just reach. No teleport. 60s maximum.',
  input,
  execute: async (options, ctx) => {
    if (options.route && (options.match || options.limit))
      throw new Error('Use route without match or limit.')
    if (options.watch_actor && !options.watch?.length)
      throw new Error('Specify the fields to watch on watch_actor.')
    if (!getCallTargetProjectPath() || !getTargetConnectionId())
      throw new Error('Connect the bound project in Codex first.')
    const scenario_id = randomUUID()
    const stop = (): void => {
      void callUe('pie.stop', { scenario_id, reason: 'cancelled' }).catch(() => undefined)
    }
    ctx.signal?.throwIfAborted()
    ctx.signal?.addEventListener('abort', stop, { once: true })
    try {
      const result = await callUe(
        'pie.run',
        {
          duration_seconds: 60,
          screenshot: false,
          scenario_id,
          scenario: {
            ...options,
            key: options.key === null ? '' : (options.key ?? 'E'),
            explore: true
          }
        },
        { signal: ctx.signal, timeoutMs: 110000 }
      )
      const details = summarizeTour(result, options)
      return { text: JSON.stringify(details), details }
    } finally {
      ctx.signal?.removeEventListener('abort', stop)
    }
  }
})
