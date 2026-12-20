/** @vitest-environment node */
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import { installLocalPlugin } from './codexPlugin'

vi.mock('electron', () => ({ app: {} }))

let root: string
const token = 'fixture-only'
const legacy = {
  name: 'unreal-box',
  enabled: true,
  transport: {
    type: 'streamable_http',
    url: 'http://127.0.0.1:8790/',
    http_headers: { Authorization: 'Bearer ' + token }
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
    hostConfig: join(root, 'mcp-server.json')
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
      // Codex replaces the server the plugin provided before.
      const old = entries.findIndex((item) => (item as { name: string }).name === 'uebox')
      if (old >= 0) entries.splice(old, 1)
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
  expect(text).not.toContain(token)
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
  { ...legacy, enabled: false },
  { ...legacy, transport: { ...legacy.transport, url: 'http://localhost:9999/' } },
  { ...legacy, transport: { ...legacy.transport, http_headers: { Authorization: 'Bearer old' } } }
])('migrates a stale old connection after a port or token change', async (entry) => {
  const { options, run } = fixture([entry])
  await installLocalPlugin(options, run)
  expect(run.mock.calls.map(([args]) => args.join(' '))).toContain('mcp remove unreal-box')
})

it.each([
  { name: 'unreal-box', enabled: true, transport: { type: 'stdio', command: 'npx' } },
  { ...legacy, transport: { ...legacy.transport, url: 'https://example.com/mcp' } }
])('installs beside an unrelated unreal-box entry and keeps it', async (entry) => {
  const { options, run } = fixture([entry])
  await installLocalPlugin(options, run)
  expect(run.mock.calls.flat(2)).not.toContain('remove')
})

it('replaces the plugin server left by another Unreal Box install', async () => {
  const { options, run } = fixture([
    {
      name: 'uebox',
      enabled: true,
      transport: { type: 'stdio', command: 'Old.exe', args: ['old/codexMcp.js', 'old.json'] }
    }
  ])
  await installLocalPlugin(options, run)
  expect(run.mock.calls.map(([args]) => args.join(' '))).toContain(
    'plugin add uebox@unreal-box-local --json'
  )
})

it.each([
  [
    { name: 'uebox', enabled: true, transport: { type: 'stdio', command: 'npx' } },
    {},
    'Codex 里已有另一个名为 uebox 的 MCP 服务，请在 Codex 中删除它后重试。'
  ],
  [
    legacy,
    { enabled_tools: ['read'] },
    'Codex 里的旧连接 unreal-box 设置了工具权限，请在 Codex 中删除它后重试。'
  ],
  [
    legacy,
    { disabled_tools: ['write'] },
    'Codex 里的旧连接 unreal-box 设置了工具权限，请在 Codex 中删除它后重试。'
  ]
])(
  'leaves conflicting or restricted MCP entries untouched',
  async (entry, restrictions, message) => {
    const { options, run } = fixture([entry], restrictions)
    await expect(installLocalPlugin(options, run)).rejects.toThrow(new RegExp('^' + message + '$'))
    expect(run.mock.calls.flat(2)).not.toContain('remove')
    expect(run.mock.calls.flat(2)).not.toContain('add')
  }
)

it('keeps existing settings on CLI failure and conceals CLI stderr', async () => {
  const { options, run } = fixture([legacy])
  run.mockRejectedValueOnce(new Error(token))
  await expect(installLocalPlugin(options, run)).rejects.toThrow(
    /^读取 Codex 配置失败。请检查 Codex 配置和版本后重试。$/
  )
  expect(run).toHaveBeenCalledTimes(1)
})
