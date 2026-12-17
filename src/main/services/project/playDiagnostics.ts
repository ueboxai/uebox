import { AsyncLocalStorage } from 'node:async_hooks'
import { promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'

type Issue = { source: string; severity: 'error' | 'warning'; message: string }
type Scan = { issues: Issue[]; log: string; crashes: string[]; limited: boolean }
type Run = { tool: string; issues: Issue[] }
type Session = {
  project: string
  baseline: Scan
  last?: Run
  runs: Map<string, Run>
  previous?: Run
}

const sessions = new Map<string, Session>()
const current = new AsyncLocalStorage<Session>()
const maxBytes = 512 * 1024

function safeLine(line: string): string {
  return line
    .replace(/^(?:\[[^\]]{0,40}\])+\s*/, '')
    .trim()
    .replace(/https?:\/\/[^\s]+/gi, '[url]')
    .replace(
      /(?:authorization|bearer|cookie|password|token|api[_ -]?key|secret|credentials?|signature|access[_ -]?key)\b.*/i,
      '[redacted]'
    )
    .replace(/(?:sk-|ghp_|github_pat_)[a-zA-Z0-9_-]{12,}/g, '[redacted]')
    .slice(0, 360)
}

export function classifyLine(raw: string): Issue | undefined {
  const line = safeLine(raw)
  if (
    !line ||
    /(?:LogUALCommand|LogWebSockets|LogHttp|LogPython: Display|LogInit: Command Line)/i.test(line)
  )
    return
  const fatal = /fatal error|unhandled exception|ensure condition failed|assertion failed/i.test(
    line
  )
  const runtime =
    /accessed none|blueprint runtime error|infinite loop detected|script stack overflow/i.test(line)
  const asset =
    /failed to (?:load|find)|couldn.t find file|missing (?:package|asset)|unable to find package|can't find file/i.test(
      line
    )
  const cpp = /\b(?:error|warning) (?:C|LNK|MSB|CS)\d+|\.cpp\(\d+\)|\.h\(\d+\)/i.test(line)
  const error = fatal || runtime || /\berror(?::|\s+[A-Z]*\d+)|failed to compile/i.test(line)
  if (!error && !/\bwarning[: ]/i.test(line)) return
  const source = fatal
    ? 'crash'
    : runtime
      ? 'runtime'
      : cpp
        ? 'cpp'
        : asset
          ? 'asset'
          : /material|shader/i.test(line)
            ? 'material'
            : /blueprint|kismet/i.test(line)
              ? 'blueprint'
              : 'engine'
  return { source, severity: error ? 'error' : 'warning', message: line }
}

function unique(issues: Issue[]): Issue[] {
  const seen = new Map<string, Issue>()
  for (const issue of issues) seen.set(issue.severity + issue.message, issue)
  return [...seen.values()].sort((a, b) => a.severity.localeCompare(b.severity))
}

// Only read this workspace's editor log. Never accept a model-supplied log path,
// follow Saved junctions, or return raw logs/command lines as context.
export async function scanProject(project: string): Promise<Scan> {
  const saved = join(dirname(project), 'Saved')
  const result: Scan = { issues: [], log: 'unavailable', crashes: [], limited: false }
  try {
    if ((await fs.lstat(saved)).isSymbolicLink()) return result
    const crashes = join(saved, 'Crashes')
    const directory = await fs.lstat(crashes).catch(() => null)
    if (directory?.isDirectory()) {
      result.crashes = (await fs.readdir(crashes, { withFileTypes: true }))
        .filter((x) => x.isDirectory() && /^UE[45]?CC-[\w-]+$/i.test(x.name))
        .map((x) => x.name)
    }
    const logs = join(saved, 'Logs')
    if (!(await fs.lstat(logs)).isDirectory()) return result
    const path = join(logs, basename(project, '.uproject') + '.log')
    if (!(await fs.lstat(path)).isFile()) return result
    const file = await fs.open(path, 'r')
    try {
      const size = (await file.stat()).size
      const bytes = Buffer.alloc(Math.min(size, maxBytes))
      const read = await file.read(bytes, 0, bytes.length, size - bytes.length)
      const lines = bytes.subarray(0, read.bytesRead).toString('utf8').split(/\r?\n/)
      if (size > maxBytes) lines.shift()
      result.log = basename(path)
      result.limited = size > maxBytes
      const issues = unique(lines.flatMap((line) => classifyLine(line) ?? []))
      if (issues.length > 150) result.limited = true
      result.issues = issues.slice(0, 150)
    } finally {
      await file.close()
    }
  } catch {
    result.log = 'unavailable'
  }
  return result
}

export function toolIssues(tool: string, raw: unknown): Issue[] {
  const data = (raw ?? {}) as Record<string, unknown>
  const issues: Issue[] = []
  const source = tool.startsWith('material')
    ? 'material'
    : tool.startsWith('cpp')
      ? 'cpp'
      : tool.startsWith('blueprint')
        ? 'blueprint'
        : 'runtime'
  for (const key of ['errors', 'warnings', 'diagnostics', 'blueprint_errors', 'compile_errors']) {
    const rows = data[key]
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      const text = typeof row === 'string' ? row : row?.message
      if (typeof text !== 'string') continue
      const warning = key === 'warnings' || /warning/i.test(String(row?.severity ?? row?.type))
      const parsed = classifyLine(text)
      issues.push({
        source:
          key === 'blueprint_errors'
            ? 'blueprint'
            : parsed?.source === 'runtime'
              ? 'runtime'
              : source,
        severity: warning && parsed?.severity !== 'error' ? 'warning' : 'error',
        message: safeLine(text)
      })
    }
  }
  if (tool === 'ue_playtest' && data.scenario) {
    const scenario = data.scenario as { failures?: string[]; missing?: string[]; reason?: string }
    for (const message of scenario.failures ?? [])
      issues.push({ source: 'scenario', severity: 'error', message: safeLine(message) })
    for (const message of scenario.missing ?? [])
      issues.push({ source: 'scenario', severity: 'warning', message: safeLine(message) })
    if (scenario.reason)
      issues.push({ source: 'scenario', severity: 'warning', message: safeLine(scenario.reason) })
  }
  for (const name of ['output', 'build_log']) {
    const output = data[name]
    if (typeof output === 'string' && source === 'cpp')
      for (const line of output.split(/\r?\n/)) {
        const issue = classifyLine(line)
        if (issue) issues.push({ ...issue, source })
      }
  }
  if (
    !issues.length &&
    (data.compiled === false ||
      data.status === 'Error' ||
      data.compile_status === 'Error' ||
      Number(data.error_count) > 0)
  )
    issues.push({
      source,
      severity: 'error',
      message: 'Check ' + tool + ' result for compile or runtime failure.'
    })
  return unique(issues).slice(0, 30)
}

// A turn's baseline is taken before its first play, compile or edit. Log tails
// are bounded, so this identifies newly observed signatures, not causality.
export function compareEvidence(
  baseline: Scan,
  now: Scan,
  run?: Run,
  previous?: Run
): Record<string, unknown> {
  const known = new Set(baseline.issues.map((x) => x.severity + x.message))
  const recent = now.issues.filter((x) => !known.has(x.severity + x.message))
  return {
    log: now.log,
    baseline_log: baseline.log,
    limited: now.limited || baseline.limited,
    preexisting: baseline.issues.slice(0, 12),
    preexisting_count: baseline.issues.length,
    newly_observed: recent.slice(0, 24),
    newly_observed_count: recent.length,
    new_crash_reports: now.crashes.filter((name) => !baseline.crashes.includes(name)).slice(-5),
    latest_run: run,
    previous_same_tool: previous,
    guidance:
      'Log signatures are historical, not proof of cause or resolution. Check current compiler results and replay the same scenario. Use ue_get_crash_logs for crash details.'
  }
}
export async function readDiagnostics(): Promise<Record<string, unknown>> {
  const state = current.getStore()
  if (!state) throw new Error('Open one Unreal project with the current Codex plugin.')
  return compareEvidence(
    state.baseline,
    await scanProject(state.project),
    state.last,
    state.previous
  )
}

export async function withDiagnostics<T extends { details?: unknown }>(
  project: string,
  id: string,
  tool: string,
  execute: () => Promise<T>,
  notify: (text: string) => void
): Promise<T> {
  const key = project + '#' + id
  let state = sessions.get(key)
  if (!state) {
    const baseline = await scanProject(project)
    state = sessions.get(key) ?? { project, baseline, runs: new Map() }
    sessions.set(key, state)
    if (sessions.size > 24) sessions.delete(sessions.keys().next().value!)
  }
  if (tool === 'ue_diagnostics') return current.run(state, execute)
  const record = (issues: Issue[]): void => {
    state.previous = state.runs.get(tool)
    state.last = { tool, issues }
    state.runs.set(tool, state.last)
  }
  let result: T
  try {
    result = await execute()
  } catch (error) {
    record([
      {
        source: tool,
        severity: 'error',
        message: safeLine(String((error as Error)?.message ?? error))
      }
    ])
    throw error
  }
  // Diagnostic enrichment must not turn a completed write into a retry.
  let issues: Issue[]
  try {
    issues = toolIssues(tool, result.details)
  } catch {
    issues = [
      {
        source: tool,
        severity: 'warning',
        message: 'Could not summarize the receipt. Check the original result.'
      }
    ]
  }
  if (issues.length || tool === 'ue_playtest' || tool.includes('compile')) record(issues)
  if (issues.length)
    notify(
      'Diagnostics: ' +
        issues.length +
        ' issue(s) from ' +
        tool +
        '. Inspect ue_diagnostics and repeat after repair.'
    )
  return result
}
