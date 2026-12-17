import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { publicScenario } from '../../agent-v3/tools/adapted/ue-editor/playScenario'
import { ProjectMemory, type Evidence } from './projectMemory'

const strings = (v: unknown): string[] =>
  Array.isArray(v)
    ? v
        .filter((s): s is string => typeof s === 'string')
        .slice(0, 16)
        .map((s) => s.slice(0, 256))
    : []
const objects = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x) => x && typeof x === 'object').slice(0, 16) : []
const unique = (values: string[]): string[] => [...new Set(values)].slice(0, 16)

// Only keep fingerprints and names of engine captures. A later replacement,
// deleted file or junction cannot silently become the proof of an earlier run.
async function screenshot(project: string, path: string): Promise<string | null> {
  const name = basename(path)
  const root = dirname(project)
  if (!/^(?:UAL_|UAShot_)[a-z0-9_.-]+\.png$/i.test(name)) return null
  let dir = root
  for (const segment of ['Saved', 'Screenshots', 'UAL']) {
    dir = join(dir, segment)
    if (!(await fs.lstat(dir)).isDirectory()) return null
  }
  const file = join(dir, name)
  if (resolve(path) !== file) return null
  const stat = await fs.lstat(file)
  if (!stat.isFile() || stat.size > 24 * 1024 * 1024) return null
  return (
    createHash('sha256')
      .update(await fs.readFile(file))
      .digest('hex') +
    '/' +
    name
  )
}

export async function verifiedImages(
  project: string,
  event: Evidence,
  allowed: boolean
): Promise<string[]> {
  const result: string[] = []
  if (allowed)
    for (const ref of event.images ?? []) {
      const path = join(dirname(project), 'Saved', 'Screenshots', 'UAL', basename(ref))
      if ((await screenshot(project, path).catch(() => null)) === ref) result.push(path)
    }
  return result
}

export async function evidence(
  project: string,
  tool: string,
  raw: unknown,
  allowed: boolean
): Promise<Evidence> {
  const d: Record<string, unknown> = z.record(z.string(), z.unknown()).safeParse(raw).data ?? {}
  const failed = typeof d.failed_count === 'number' ? d.failed_count : undefined
  const event: Evidence = {
    tool,
    at: Date.now(),
    targets: [],
    status: d.success === false || failed ? 'failed' : 'returned',
    failed
  }
  if (raw === undefined) event.status = 'error'
  if (tool === 'ue_playtest') {
    const play = publicScenario.safeParse(d.scenario).data
    if (play) {
      event.status = play.status
      event.checks = play.checks
      event.failed = play.failed_checks
      event.targets = unique(play.samples.map((s) => s.target))
      event.keys = unique(play.samples.flatMap((s) => (s.key && s.player_input ? [s.key] : [])))
      event.fields = unique(play.samples.flatMap((s) => Object.keys(s.values)))
      // Never store arbitrary property strings, prompt text, logs or input payloads.
      event.observations = play.samples
        .filter((s) => s.target === event.targets[0] && s.player_input)
        .slice(0, 4)
        .map((s) => {
          const fields = Object.entries(s.values)
            .filter(
              ([k, v]) =>
                /\.(?:visible|yaw|pitch|roll)$/.test(k) &&
                (typeof v === 'number' || typeof v === 'boolean')
            )
            .map(([k, v]) => k + '=' + (typeof v === 'number' ? Number(v.toFixed(2)) : v))
          return s.target + ' ' + s.distance_xy + 'cm ' + s.key + ' ' + fields.join(' ')
        })
    } else if (raw !== undefined) event.status = 'inconclusive'
    if (
      d.success === false ||
      d.ran === false ||
      Number(d.error_count) > 0 ||
      objects(d.blueprint_errors).length ||
      strings(d.blueprint_errors).length
    )
      event.status = 'failed'
    if (allowed) {
      const paths = unique([...strings(d.image_paths), ...strings([d.screenshot_path])])
      for (const path of paths.slice(0, 2)) {
        const ref = await screenshot(project, path).catch(() => null)
        if (ref) (event.images ??= []).push(ref)
      }
    }
  } else if (tool === 'ue_explore') {
    if (['observed', 'incomplete', 'errors'].includes(String(d.status)))
      event.status = String(d.status)
    event.targets = unique(strings(objects(d.visits).map((v) => v.target)))
    event.keys = unique(
      strings(
        objects(d.visits)
          .filter((v) => v.confirmed_input === true)
          .map((v) => v.key)
      )
    )
  } else if (tool === 'ue_save') {
    event.targets = strings(d.saved)
    if (strings(d.not_loaded).length || strings(d.skipped).length) event.status = 'partial'
    else if (d.still_dirty_count)
      event.status = failed || d.success === false || d.failed ? 'failed' : 'dirty'
    else if (
      d.success === true &&
      !failed &&
      !d.failed &&
      d.still_dirty_count === 0 &&
      event.targets.length
    )
      event.status = 'clean'
    else if (
      d.success === true &&
      !failed &&
      !d.failed &&
      d.still_dirty_count === 0 &&
      d.saved_count === 0
    )
      event.status = 'unchanged'
  } else {
    event.targets = unique(
      strings([
        d.blueprint_path,
        d.path,
        ...objects(d.actors).map((a) => a.name ?? a.path),
        ...objects(d.assets).map((a) => a.path)
      ])
    )
    if (d.success === true && !failed && d.saved === true && tool.startsWith('blueprint_')) {
      const path = event.targets.find((name) => name.startsWith('/Game/'))
      if (path) event.saved_package = path.split('.')[0]
    }
    if (d.success === true && !failed && tool !== 'blueprint_compile') event.status = 'completed'
    event.fields = unique([
      ...strings(objects(d.modified_properties).map((p) => p.name)),
      ...objects(d.actors).flatMap((a) =>
        a.updated && typeof a.updated === 'object' ? Object.keys(a.updated) : []
      )
    ])
    if (tool === 'blueprint_compile' && typeof d.status === 'string' && event.status !== 'failed')
      event.status = d.status.slice(0, 40)
  }
  return event
}

// Evidence must never cause a confirmed write to be retried, including when
// the journal is corrupt or the disk is full. Preserve the original error.
export async function recordWork<T extends { details?: unknown }>(
  project: string,
  storage: string,
  id: string,
  tool: string,
  allowed: boolean,
  run: () => Promise<T>,
  warn: () => void,
  args?: unknown,
  replay?: string
): Promise<T> {
  let value: T | undefined
  try {
    value = await run()
    return value
  } finally {
    try {
      await new ProjectMemory(project, storage).record(
        id,
        { ...(await evidence(project, tool, value?.details, allowed)), replay },
        args,
        value?.details
      )
    } catch {
      warn()
    }
  }
}
