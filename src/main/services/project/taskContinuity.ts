import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  publicScenario,
  scenarioIssue,
  scenarioSchema
} from '../../agent-v3/tools/adapted/ue-editor/playScenario'
import { taskId, type TaskFiles } from './taskFiles'
import type { Evidence, ProjectMemory } from './projectMemory'

export const sensitive =
  /(?:api[_ -]?key|access[_ -]?token|password|secret|密码|密钥)\s*[:=]|bearer\s+\S+|sk-[\w-]{15,}/i
const label = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine((v) => !sensitive.test(v), 'Do not store secrets.')
export const checkpointInput = z
  .object({
    goal: label.optional().describe('Short goal when starting, never a transcript.'),
    next: label.optional().describe('One remaining step, grounded in verified progress.'),
    checkpoint_id: taskId.optional(),
    close: z
      .boolean()
      .optional()
      .describe(
        'Remove the checkpoint after verification or if the user abandons it. Does not change project files.'
      )
  })
  .strict()
export const checkpoint = z.object({
  id: taskId,
  goal: label,
  next: label,
  updated: z.number(),
  turns: z.array(taskId).min(1),
  writes: z.array(taskId)
})
export type Checkpoint = z.infer<typeof checkpoint>
export async function resume(
  memory: ProjectMemory,
  files: TaskFiles,
  editor: () => Promise<string[]>,
  id?: string
): Promise<{
  checkpoint: Checkpoint | null
  can_resume: boolean
  conflicts: string[]
  saved: string[]
  recent: Evidence[]
}> {
  const state = await memory.read()
  if (!id && state.checkpoints.length > 1)
    throw new Error('Multiple tasks. Choose the matching checkpoint in ue_project_memory.')
  const point = id ? state.checkpoints.find((p) => p.id === id) : state.checkpoints[0]
  if (id && !point) throw new Error('Unknown checkpoint in this project.')
  if (!point) return { checkpoint: null, can_resume: false, conflicts: [], saved: [], recent: [] }
  // Compare the most recent saved version of each file. An earlier turn may
  // have been superseded by another verified turn in this same task.
  const seen = new Set<string>()
  const conflicts: string[] = []
  for (const turn of [...point.turns].reverse()) {
    const task = await files.load(turn).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      if (point.writes.includes(turn)) conflicts.push('Missing snapshot ' + turn)
      return null
    })
    if (!task) continue
    const latest = task.files.filter((f) => !seen.has(f.path))
    conflicts.push(...(await files.conflicts({ ...task, files: latest })))
    for (const f of latest) seen.add(f.path)
  }
  conflicts.push(...(await editor()))
  const recent = state.tasks
    .filter((t) => point.turns.includes(t.id))
    .flatMap((t) => t.events)
    .sort((a, b) => a.at - b.at)
    .slice(-6)
  return { checkpoint: point, can_resume: !conflicts.length, conflicts, saved: [...seen], recent }
}

// A replay is data for the same limited PIE runner. Never persist an events
// array, a command, console keys, capture requests or the raw call metadata.
const replayable = scenarioSchema.refine(
  (plan) =>
    !scenarioIssue(plan) &&
    plan.steps.some((step) => step.expect?.length) &&
    plan.steps.every(
      (step) =>
        !step.frame &&
        (!step.key ||
          /^(?:[A-Z]|SpaceBar|Enter|LeftMouseButton|RightMouseButton|Gamepad_[A-Za-z_]+)$/.test(
            step.key
          ))
    ) &&
    !sensitive.test(JSON.stringify(plan))
)
export const regression = z.object({
  id: taskId,
  map: z.string().regex(/^\/Game\/[^.]+$/),
  packages: z.array(z.string()),
  scenario: replayable,
  source: taskId
})
export type Regression = z.infer<typeof regression>
const playResult = z.object({
  success: z.literal(true),
  ran: z.literal(true),
  error_count: z.literal(0),
  blueprint_errors: z.array(z.string()).max(0).nullish(),
  levels: z.object({ persistent: z.object({ package: z.string() }) }),
  scenario: publicScenario
})
// Editing a Blueprint can save it immediately. Include only confirmed saves
// since the preceding explicit save, without changing ue_save's own receipt.
export function savedBlueprints(events: Evidence[]): string[] {
  const names = new Set<string>()
  for (const event of events.slice(0, -1).reverse()) {
    if (event.tool === 'ue_save') break
    if (event.saved_package) names.add(event.saved_package)
  }
  return [...names]
}
export function learned(
  id: string,
  history: Evidence[],
  args: unknown,
  raw: unknown
): Regression | undefined {
  const work = history.filter((e) => e.tool !== 'ue_playtest')
  const save = work.at(-1)
  if (save?.tool !== 'ue_save') return
  const blueprints = savedBlueprints(work)
  if (save.status !== 'clean' && !(save.status === 'unchanged' && blueprints.length)) return
  const input = z
    .object({ scenario: scenarioSchema, remember: z.boolean().optional() })
    .safeParse(args).data
  const result = playResult.safeParse(raw).data
  if (
    !input ||
    input.remember === false ||
    result?.scenario.status !== 'passed' ||
    !result.scenario.checks ||
    result.scenario.failed_checks
  )
    return
  const scenario = input.scenario
  for (const step of scenario.steps) delete step.frame
  const map = result.levels.persistent.package
  const key = createHash('sha256')
    .update(JSON.stringify([map, scenario]))
    .digest('hex')
    .slice(0, 32)
  return regression.safeParse({
    id: key,
    source: id,
    map,
    packages: [...new Set([...save.targets, ...blueprints, map])],
    scenario
  }).data
}

interface Run {
  id: string
  status: 'passed' | 'failed' | 'inconclusive'
  checks?: number
  reason?: string
  failures?: string[]
}
export interface RegressionReport {
  status: 'skipped' | 'failed' | 'inconclusive' | 'passed'
  runs: Run[]
  remaining: string[]
}
export async function replayRelated(
  cases: Regression[],
  result: unknown,
  enabled: boolean,
  current: () => Promise<string | undefined>,
  play: (test: Regression) => Promise<unknown>,
  blueprints: string[] = []
): Promise<RegressionReport | undefined> {
  const save = z
    .object({
      success: z.literal(true),
      saved: z.array(z.string()).default([]),
      still_dirty_count: z.number(),
      failed_count: z.number().optional(),
      skipped: z.array(z.string()).optional(),
      not_loaded: z.array(z.string()).optional()
    })
    .safeParse(result).data
  if (!save) return
  const packages = new Set([...save.saved, ...blueprints])
  const related = cases.filter((c) => c.packages.some((name) => packages.has(name)))
  if (!related.length) return
  const runs: Run[] = []
  const remaining = related.map((c) => c.id)
  if (
    !enabled ||
    save.still_dirty_count ||
    save.failed_count ||
    save.skipped?.length ||
    save.not_loaded?.length
  )
    return { status: 'skipped', runs, remaining }
  for (const test of related) {
    if (runs.length >= 3) break
    try {
      if ((await current()) !== test.map) continue
      const outcome = await play(test)
      const evidence = playResult.safeParse(outcome).data
      const scenario = evidence?.scenario
      const run: Run = { id: test.id, status: 'inconclusive' }
      if (evidence?.levels.persistent.package === test.map && scenario) {
        run.checks = scenario.checks
        run.failures = scenario.failures?.slice(0, 4)
        run.reason = scenario.reason
        if (scenario.status === 'failed' || scenario.failed_checks) run.status = 'failed'
        else if (scenario.status === 'passed' && scenario.checks) run.status = 'passed'
      } else run.reason = 'No clean matching PIE result. Inspect diagnostics.'
      runs.push(run)
      remaining.splice(remaining.indexOf(test.id), 1)
      if (run.status === 'inconclusive') break
    } catch {
      break
    }
  }
  const status = runs.some((r) => r.status === 'failed')
    ? 'failed'
    : !runs.length
      ? 'skipped'
      : remaining.length || runs.some((r) => r.status !== 'passed')
        ? 'inconclusive'
        : 'passed'
  return { status, runs, remaining }
}
