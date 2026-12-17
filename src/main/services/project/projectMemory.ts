import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { readUeJsonFile, readUeTextFile } from '../../utils/ueTextFile'
import {
  checkpoint,
  checkpointInput,
  learned,
  regression,
  sensitive,
  type Checkpoint
} from './taskContinuity'
import { capturesSavedFiles } from './taskCapture'
import { taskId, type Task } from './taskFiles'

// Engine facts are refreshed from disk, never reconstructed from a conversation.
// Only remember curated receipts and explicitly requested project conventions.
const identifier = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N}_. -]+$/u)
export const convention = z
  .object({
    topic: identifier.describe(
      'Required short project topic, for example Door angle. Reuse the exact topic when correcting or forgetting.'
    ),
    fact: z
      .string()
      .trim()
      .min(1)
      .max(400)
      .nullable()
      .describe('The user-confirmed rule to remember, or null to forget this topic.')
  })
  .strict()

const event = z.object({
  at: z.number(),
  tool: z.string(),
  status: z.string(),
  targets: z.array(z.string()),
  fields: z.array(z.string()).optional(),
  keys: z.array(z.string()).optional(),
  checks: z.number().optional(),
  replay: taskId.optional(),
  saved_package: z.string().optional(),
  failed: z.number().optional(),
  images: z.array(z.string()).optional(),
  observations: z.array(z.string()).optional()
})
export type Evidence = z.infer<typeof event>
const memory = z.object({
  version: z.literal(1),
  project: z.string(),
  notes: z.array(z.object({ topic: identifier, fact: z.string(), at: z.number() })),
  checkpoints: z.array(checkpoint).default([]),
  regressions: z.array(regression).default([]),
  tasks: z.array(z.object({ id: taskId, omitted: z.number(), events: z.array(event) }))
})
type Memory = z.infer<typeof memory>
export type RecordOfWork = Memory['tasks'][number]

const pending = new Map<string, Promise<unknown>>()
export class ProjectMemory {
  private readonly file: string
  constructor(
    private readonly project: string,
    storage: string
  ) {
    const id = createHash('sha256').update(resolve(project)).digest('hex')
    this.file = join(storage, 'ProjectMemory', id + '.json')
  }

  async read(): Promise<Memory> {
    try {
      const state = memory.parse(JSON.parse(await fs.readFile(this.file, 'utf8')))
      if (state.project !== this.project) throw new Error('Project mismatch')
      return state
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      return {
        version: 1,
        project: this.project,
        notes: [],
        tasks: [],
        checkpoints: [],
        regressions: []
      }
    }
  }

  // Multiple parallel tools can finish in the same turn. Never truncate an
  // unreadable journal or let a failed write hide another call's evidence.
  private async update(change: (state: Memory) => void): Promise<Memory> {
    const work = Promise.resolve(pending.get(this.file))
      .catch(() => undefined)
      .then(async () => {
        const state = await this.read()
        change(state)
        const tmp = this.file + '.' + randomUUID()
        await fs.mkdir(dirname(tmp), { recursive: true })
        await fs.writeFile(tmp, JSON.stringify(memory.parse(state)), { flag: 'wx', mode: 0o600 })
        await fs.rename(tmp, this.file)
        return this.read()
      })
    pending.set(this.file, work)
    try {
      return await work
    } finally {
      if (pending.get(this.file) === work) pending.delete(this.file)
    }
  }

  async remember(
    input: z.infer<typeof convention>
  ): Promise<{ topic: string; fact: string | null }> {
    const { topic, fact } = convention.parse(input)
    if (fact && sensitive.test(fact)) throw new Error('Do not store secrets in project memory.')
    const state = await this.update((data) => {
      data.notes = data.notes.filter((n) => n.topic !== topic)
      if (fact) data.notes.unshift({ topic, fact, at: Date.now() })
      if (data.notes.length > 32)
        throw new Error('Project memory holds 32 topics. Update an existing topic.')
    })
    return { topic, fact: state.notes.find((n) => n.topic === topic)?.fact ?? null }
  }

  async checkpoint(
    turn: string,
    input: z.infer<typeof checkpointInput>,
    expected?: number
  ): Promise<Checkpoint | null> {
    const { goal, next, checkpoint_id: id, close } = checkpointInput.parse(input)
    const state = await this.update((data) => {
      const point = data.checkpoints.find((p) => p.id === (id ?? turn))
      if (id && !point) throw new Error('Unknown checkpoint.')
      if (close) {
        if (!id || goal || next) throw new Error('Close with just checkpoint_id and close.')
        data.checkpoints = data.checkpoints.filter((p) => p.id !== id)
        return
      }
      if (point && point.updated !== expected && id)
        throw new Error('Checkpoint changed. Read it again.')
      if (!point && (!goal || !next)) throw new Error('Provide goal and next for a new checkpoint.')
      if (data.checkpoints.some((p) => p !== point && p.turns.includes(turn)))
        throw new Error('This turn already belongs to another checkpoint.')
      const row =
        point ?? checkpoint.parse({ goal, next, id: turn, turns: [turn], writes: [], updated: 0 })
      if (!row.turns.includes(turn)) row.turns.push(turn)
      if (next) row.next = next
      row.updated = Math.max(Date.now(), row.updated + 1)
      if (
        data.tasks.find((t) => t.id === turn)?.events.some((e) => capturesSavedFiles(e.tool)) &&
        !row.writes.includes(turn)
      )
        row.writes.push(turn)
      data.checkpoints = [row, ...data.checkpoints.filter((p) => p !== point)]
      if (data.checkpoints.length > 8) throw new Error('Finish an existing task first.')
    })
    return state.checkpoints.find((p) => p.id === (id ?? turn)) ?? null
  }

  async forgetRegression(id: string): Promise<void> {
    await this.update((data) => {
      if (!data.regressions.some((r) => r.id === id))
        throw new Error('Unknown regression in this project.')
      data.regressions = data.regressions.filter((r) => r.id !== id)
    })
  }

  async record(id: string, item: Evidence, args?: unknown, raw?: unknown): Promise<void> {
    await this.update((data) => {
      const row = data.tasks.find((t) => t.id === id) ?? {
        id,
        events: [] as Evidence[],
        omitted: 0
      }
      const point = data.checkpoints.find((p) => p.turns.includes(id))
      if (point) {
        point.updated = Math.max(Date.now(), point.updated + 1)
        if (capturesSavedFiles(item.tool) && !point.writes.includes(id)) point.writes.push(id)
      }
      if (item.tool === 'ue_playtest' && item.status === 'passed' && !item.replay) {
        const test = learned(id, row.events, args, raw)
        if (test) {
          // A map-only retest must not forget a previously verified Blueprint.
          const previous = data.regressions.find((c) => c.id === test.id)
          if (previous)
            test.packages = [...new Set([...test.packages, ...previous.packages])].slice(0, 64)
          data.regressions = [test, ...data.regressions.filter((c) => c.id !== test.id)].slice(
            0,
            24
          )
        }
      }
      row.events.push(item)
      if (row.events.length > 48) {
        // Keep the first observation even when many edits followed.
        const firstPlay = row.events.findIndex((e) => e.tool === 'ue_playtest')
        row.events.splice(firstPlay === 0 ? 1 : 0, 1)
        row.omitted++
      }
      data.tasks = [row, ...data.tasks.filter((t) => t.id !== id)].slice(0, 24)
    })
  }
}

async function regular(file: string): Promise<boolean> {
  const stat = await fs.lstat(file).catch(() => null)
  return !!stat?.isFile() && stat.size <= 2 * 1024 * 1024
}

async function config(root: string, file: string): Promise<string> {
  const dir = join(root, 'Config')
  const path = join(dir, file)
  if (!(await fs.lstat(dir).catch(() => null))?.isDirectory() || !(await regular(path))) return ''
  return readUeTextFile(path)
}

// Bounded breadth-first search. Only conventional asset names are hints; the
// editor owns classes and inheritance. Do not follow junctions or load packages.
async function catalog(
  root: string,
  search: string
): Promise<{ maps: string[]; assets: string[]; scanned: number; truncated: boolean }> {
  const content = join(root, 'Content')
  const dirs = ['']
  const maps: string[] = [],
    assets: string[] = []
  let scanned = 0,
    truncated = false
  if (!(await fs.lstat(content).catch(() => null))?.isDirectory())
    return { maps, assets, scanned, truncated }
  for (let i = 0; i < dirs.length; i++) {
    const dir = dirs[i]
    const entries = await fs.readdir(join(content, dir), { withFileTypes: true }).catch(() => null)
    if (!entries) {
      truncated = true
      continue
    }
    for (const entry of entries) {
      const name = dir + entry.name
      if (entry.isDirectory() && !entry.name.startsWith('__') && !entry.name.startsWith('.')) {
        if (dirs.length < 256) dirs.push(name + '/')
        else truncated = true
      }
      if (!entry.isFile() || !/\.(?:umap|uasset)$/i.test(name)) continue
      if (++scanned > 12000) return { maps, assets, scanned: scanned - 1, truncated: true }
      if (search && !name.toLowerCase().includes(search)) continue
      const path = '/Game/' + name.replace(/\.[^.]+$/, '')
      const list = /\.umap$/i.test(name) ? maps : assets
      if (list === assets && !search && !/^(?:BP|WBP|ABP|IA|IMC|GM|PC|BPI)_/i.test(entry.name))
        continue
      if (list.length < 16) list.push(path)
      else truncated = true
    }
  }
  return { maps, assets, scanned, truncated }
}

interface ProjectBrief {
  project: string
  engine?: string
  modules?: string[]
  defaults: Record<string, string>
  legacy_actions: string[][]
  asset_hints: Awaited<ReturnType<typeof catalog>>
  notes: Memory['notes']
  checkpoints: Pick<Checkpoint, 'id' | 'goal' | 'next' | 'updated'>[]
  regressions: { id: string; map: string; targets: string[] }[]
  note_count: number
  historical: {
    task_id: string
    at: number
    restored: boolean
    files?: string[]
    targets: string[]
    last_play?: Pick<Evidence, 'at' | 'status' | 'keys' | 'checks' | 'fields' | 'observations'> & {
      later_activity: boolean
    }
  }[]
  snapshots: { task_id: string; updated: number; restored: boolean; files: string[] }[]
}

export async function projectBrief(
  project: string,
  state: Memory,
  tasks: Task[],
  query = ''
): Promise<ProjectBrief> {
  const root = dirname(project)
  const search = query.trim().toLowerCase()
  const [descriptor, engine, input, inventory] = await Promise.all([
    regular(project).then((ok) =>
      ok
        ? readUeJsonFile<{ EngineAssociation?: string; Modules?: { Name: string }[] }>(project)
        : null
    ),
    config(root, 'DefaultEngine.ini'),
    config(root, 'DefaultInput.ini'),
    catalog(root, search)
  ])
  const defaults: Record<string, string> = {}
  let mapsSection = false
  for (const line of engine.split(/\r?\n/)) {
    if (line.trim().startsWith('['))
      mapsSection = line.trim().toLowerCase() === '[/script/enginesettings.gamemapssettings]'
    const match =
      mapsSection &&
      /^\s*(EditorStartupMap|GameDefaultMap|GlobalDefaultGameMode|GameInstanceClass)\s*=\s*([/\p{L}\p{N}_.-]+)\s*$/iu.exec(
        line
      )
    if (match) defaults[match[1]] = match[2]
  }
  const mappings = [
    ...input.matchAll(/^\s*\+?ActionMappings=\(ActionName="([^"]{1,80})",.*?\bKey=(\w+)/gim)
  ]
    .slice(0, 20)
    .map((m) => [m[1], m[2]])
  const matches = (v: unknown): boolean =>
    !search || JSON.stringify(v).toLowerCase().includes(search)
  const recent = state.tasks.map((t) => {
    const last = t.events[t.events.length - 1]
    const play = t.events.filter((e) => e.tool === 'ue_playtest').at(-1)
    const task = tasks.find((a) => a.id === t.id)
    const targets = [...new Set(t.events.flatMap((e) => e.targets))]
    return {
      task_id: t.id,
      at: last?.at,
      restored: !!task?.restored,
      files: task?.files.slice(0, 12).map((f) => f.path),
      targets: targets.slice(0, 16),
      ...(play && {
        last_play: {
          at: play.at,
          status: play.status,
          keys: play.keys,
          checks: play.checks,
          fields: play.fields,
          observations: play.observations?.slice(0, 2),
          later_activity: last !== play
        }
      })
    }
  })
  return {
    project: basename(project),
    engine: descriptor?.EngineAssociation,
    modules: descriptor?.Modules?.slice(0, 16).map((m) => m.Name),
    defaults,
    legacy_actions: mappings,
    asset_hints: inventory,
    notes: state.notes.filter(matches).slice(0, search ? 32 : 8),
    note_count: state.notes.length,
    checkpoints: state.checkpoints
      .map(({ id, goal, next, updated }) => ({ id, goal, next, updated }))
      .filter(matches),
    regressions: state.regressions
      .map(({ id, map, scenario }) => ({ id, map, targets: scenario.targets }))
      .filter(matches),
    historical: recent.filter(matches).slice(0, 3),
    snapshots: tasks
      .filter((t) => matches(t.files.map((f) => f.path)))
      .slice(0, 3)
      .map((t) => ({
        task_id: t.id,
        updated: t.updated,
        restored: !!t.restored,
        files: t.files.slice(0, 12).map((f) => f.path)
      }))
  }
}
