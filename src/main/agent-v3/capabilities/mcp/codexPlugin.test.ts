/** @vitest-environment node */
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import { installLocalPlugin } from './codexPlugin'

vi.mock('electron', () => ({ app: {} }))
vi.mock('./hostStore', () => ({ hostUrl: () => 'http://127.0.0.1:8790/' }))

let root: string
const settings = { enabled: true, port: 8790, token: 'fixture-only', includeMutating: false }
const legacy = {
  name: 'unreal-box',
  enabled: true,
  transport: {
    type: 'streamable_http',
    url: 'http://127.0.0.1:8790/',
    http_headers: { Authorization: 'Bearer ' + settings.token }
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), '盒子 Codex '))
  await fs.writeFile(join(root, 'SKILL.md'), 'UE skill')
  await fs.writeFile(join(root, 'codexMcp.js'), 'bridge')
})

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

function fixture(
  existing: unknown[] = [],
  restrictions: unknown = {}
): {
  options: Parameters<typeof installLocalPlugin>[0]
  run: Mock<(args: string[]) => Promise<string>>
  installedPath: string
} {
  const options = {
    root,
    executable: 'Box.exe',
    bridge: join(root, 'codexMcp.js'),
    skillSource: join(root, 'SKILL.md'),
    hostConfig: join(root, 'mcp-server.json'),
    settings
  }
  const installedPath = join(root, 'plugins/uebox')
  const entries = [...existing]
  const run = vi.fn(async (args: string[]) => {
    const cmd = args.join(' ')
    if (cmd === 'mcp list --json') return JSON.stringify(entries)
    if (cmd.startsWith('mcp get ')) return JSON.stringify(restrictions)
    if (cmd.startsWith('plugin marketplace add '))
      return JSON.stringify({ marketplaceName: 'unreal-box-local', installedRoot: root })
    if (cmd === 'plugin add uebox@unreal-box-local --json') {
      const config = JSON.parse(await fs.readFile(join(installedPath, '.mcp.json'), 'utf8'))
      entries.push({
        name: 'uebox',
        enabled: true,
        transport: { type: 'stdio', ...config.mcpServers.uebox }
      })
      return JSON.stringify({ pluginId: 'uebox@unreal-box-local', installedPath })
    }
    if (cmd === 'mcp remove unreal-box') return ''
    throw new Error('Unexpected command')
  })
  return { options, run, installedPath }
}

it('installs a native skill and a stdio server without a credential copy, fixed cwd or second server', async () => {
  const { options, run, installedPath } = fixture()
  await installLocalPlugin(options, run)
  await installLocalPlugin(options, run)
  const manifest = JSON.parse(
    await fs.readFile(join(installedPath, '.codex-plugin/plugin.json'), 'utf8')
  )
  expect(manifest).toMatchObject({ name: 'uebox', skills: './skills/', mcpServers: './.mcp.json' })
  const text = await fs.readFile(join(installedPath, manifest.mcpServers), 'utf8')
  expect(text).not.toContain(settings.token)
  expect(JSON.parse(text).mcpServers).toEqual({
    uebox: {
      command: options.executable,
      args: [options.bridge, options.hostConfig],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      startup_timeout_sec: 45,
      tool_timeout_sec: 190
    }
  })
  expect(await fs.readFile(join(installedPath, manifest.skills, 'uebox/SKILL.md'), 'utf8')).toBe(
    'UE skill'
  )
  expect(run.mock.calls.flat(2)).not.toContain('remove')
})

it('migrates just the matching old connection after installation succeeds', async () => {
  const { options, run } = fixture([legacy, { name: 'other' }])
  await installLocalPlugin(options, run)
  const commands = run.mock.calls.map(([args]) => args.join(' '))
  expect(commands.filter((c) => c.startsWith('mcp remove'))).toEqual(['mcp remove unreal-box'])
  expect(commands.indexOf('mcp remove unreal-box')).toBeGreaterThan(
    commands.indexOf('plugin add uebox@unreal-box-local --json')
  )
})

it.each([
  [{ ...legacy, enabled: false }, {}],
  [{ ...legacy, transport: { ...legacy.transport, url: 'http://127.0.0.1:9999/' } }, {}],
  [legacy, { enabled_tools: ['read'] }],
  [legacy, { disabled_tools: ['write'] }]
])('leaves conflicting or restricted MCP entries untouched', async (entry, restrictions) => {
  const { options, run } = fixture([entry], restrictions)
  await expect(installLocalPlugin(options, run)).rejects.toThrow('检查')
  expect(run.mock.calls.flat(2)).not.toContain('remove')
  expect(run.mock.calls.flat(2)).not.toContain('add')
})

it('keeps existing settings on CLI failure and conceals CLI stderr', async () => {
  const { options, run } = fixture([legacy])
  run.mockRejectedValueOnce(new Error(settings.token))
  await expect(installLocalPlugin(options, run)).rejects.toThrow(
    /^读取 Codex 配置失败。请检查 Codex 配置和版本后重试。$/
  )
  expect(run).toHaveBeenCalledTimes(1)
})
