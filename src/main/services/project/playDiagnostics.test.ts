/** @vitest-environment node */
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  classifyLine,
  readDiagnostics,
  scanProject,
  toolIssues,
  withDiagnostics
} from './playDiagnostics'

let root: string
let project: string
let log: string
const alert = vi.fn()
async function read(turn = 'a'): Promise<unknown> {
  return (
    await withDiagnostics(
      project,
      turn,
      'ue_diagnostics',
      async () => ({ details: await readDiagnostics() }),
      alert
    )
  ).details
}
beforeEach(async () => {
  alert.mockReset()
  root = await fs.mkdtemp(join(tmpdir(), 'play-diagnostics-'))
  project = join(root, 'Demo.uproject')
  log = join(root, 'Saved/Logs/Demo.log')
  await fs.mkdir(join(root, 'Saved/Logs'), { recursive: true })
  await fs.writeFile(log, '[00][ 1]LogMaterial: Warning: Failed to compile OldMat\n')
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

it('baselines before the first edit, compares compiler runs and isolates turns', async () => {
  await withDiagnostics(
    project,
    'a',
    'blueprint_compile',
    async () => {
      await fs.appendFile(
        log,
        '[04][ 2]LogMaterial: Warning: Failed to compile OldMat\nLogLinker: Warning: Failed to load /Game/Missing\n'
      )
      await fs.mkdir(join(root, 'Saved/Crashes/UECC-Windows-test'), { recursive: true })
      return { details: { diagnostics: [{ severity: 'Error', message: 'Pin Foo missing' }] } }
    },
    alert
  )
  expect(alert).toHaveBeenCalledOnce()
  await withDiagnostics(
    project,
    'a',
    'blueprint_compile',
    async () => ({ details: { compiled: true } }),
    alert
  )
  expect(await read()).toMatchObject({
    preexisting_count: 1,
    newly_observed_count: 1,
    newly_observed: [{ source: 'asset' }],
    new_crash_reports: ['UECC-Windows-test'],
    previous_same_tool: { tool: 'blueprint_compile', issues: [{ message: 'Pin Foo missing' }] },
    latest_run: { issues: [] }
  })
  expect(await read('b')).toMatchObject({
    preexisting_count: 2,
    newly_observed_count: 0,
    new_crash_reports: []
  })
})

it('keeps runtime, native build, material, and crash evidence separate', () => {
  expect(
    toolIssues('ue_playtest', { warnings: ['Blueprint Runtime Error: Accessed None'] })
  ).toMatchObject([{ source: 'runtime', severity: 'error' }])
  expect(
    toolIssues('cpp_compile', { build_log: 'Game.cpp(13): error C2100: invalid indirection' })
  ).toMatchObject([{ source: 'cpp', severity: 'error' }])
  expect(toolIssues('material_compile', { errors: ['invalid expression'] })).toMatchObject([
    { source: 'material', severity: 'error' }
  ])
  expect(classifyLine('Fatal error: Unhandled Exception')).toMatchObject({ source: 'crash' })
  expect(classifyLine('LogHttp: Warning: visiting a URL')).toBeUndefined()
  expect(classifyLine('LogScript: Error: token=private')).not.toHaveProperty(
    'message',
    expect.stringContaining('private')
  )
})

it('preserves the original exception and a scrubbed diagnostic for repair', async () => {
  await expect(
    withDiagnostics(
      project,
      'a',
      'blueprint_compile',
      async () => {
        throw new Error('bad pin https://invalid/path')
      },
      alert
    )
  ).rejects.toThrow('bad pin')
  expect(JSON.stringify(await read())).not.toContain('invalid/path')
  await expect(readDiagnostics()).rejects.toThrow('Codex')
})

it('never follows log junctions or reports missing logs as clean', async () => {
  await fs.rename(join(root, 'Saved/Logs'), join(root, 'elsewhere'))
  await fs.symlink(join(root, 'elsewhere'), join(root, 'Saved/Logs'), 'junction')
  expect(await scanProject(project)).toMatchObject({ log: 'unavailable', issues: [] })
})
