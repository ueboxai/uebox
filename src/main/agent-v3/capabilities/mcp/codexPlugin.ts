/** Install a native, local Codex plugin through the client's own plugin manager. */
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { app, shell } from 'electron'
import { mcpHostSettingsPath } from './hostStore'

const execute = promisify(execFile)
const market = 'unreal-box-local'
const id = 'uebox@' + market
const skill = 'skills/uebox/SKILL.md'

type Run = (args: string[]) => Promise<string>

async function findCodex(cwd: string): Promise<Run> {
  const windows = process.platform === 'win32'
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  const candidates = dirs.map((dir) => join(dir, windows ? 'codex.exe' : 'codex'))
  if (windows) {
    // The Windows desktop app and the npm distribution can coexist, with different versions.
    if (process.env.LOCALAPPDATA)
      candidates.push(join(process.env.LOCALAPPDATA, 'OpenAI/Codex/bin/codex.exe'))
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
    const vendor = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc'
    for (const dir of dirs) {
      candidates.push(
        join(
          dir,
          'node_modules/@openai/codex/node_modules/@openai',
          'codex-win32-' + arch,
          'vendor',
          vendor,
          'bin/codex.exe'
        )
      )
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Codex.app/Contents/Resources/codex',
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex'
    )
  }

  // The desktop Store installation may bundle a newer CLI than the launcher in LocalAppData.
  if (windows && process.env.SystemRoot) {
    try {
      const { stdout } = await execute(
        join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-AppxPackage -Name OpenAI.Codex).InstallLocation'
        ],
        { cwd, windowsHide: true, timeout: 8000 }
      )
      if (isAbsolute(stdout.trim())) candidates.push(join(stdout.trim(), 'app/resources/codex.exe'))
    } catch {
      // The Store is optional.
    }
  }
  for (const file of new Set(candidates)) {
    try {
      await fs.access(file)
      const run: Run = async (args) =>
        (
          await execute(file, args, {
            cwd,
            windowsHide: true,
            timeout: 30_000,
            maxBuffer: 4 * 1024 * 1024
          })
        ).stdout
      await run(['plugin', 'add', '--help'])
      return run
    } catch {
      // An earlier CLI may have marketplace support but no plugin add.
    }
  }
  throw new Error('找不到支持 plugin add 的 Codex。请安装或更新 Codex CLI，重启虚幻盒子后重试。')
}

interface Installation {
  root: string
  executable: string
  bridge: string
  hostConfig: string
  skillSource: string
}

interface Entry {
  name: string
  enabled: boolean
  transport: {
    type: string
    url?: string
    command?: string
    args?: string[]
    http_headers?: Record<string, string>
  }
}

/** Versions 1.0.12 to 1.1.x wrote a loopback HTTP entry named unreal-box into Codex. */
function isLegacy(item: Entry): boolean {
  if (item.name !== 'unreal-box' || !item.transport.url) return false
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(item.transport.url).hostname)
  } catch {
    return false
  }
}

export async function installLocalPlugin(options: Installation, run: Run): Promise<void> {
  const { root, executable, bridge, hostConfig, skillSource } = options
  const dir = join(root, 'plugins/uebox')
  const write = async (path: string, data: unknown): Promise<void> => {
    await fs.writeFile(path, JSON.stringify(data, null, 2) + '\n', 'utf8')
  }
  await fs.access(bridge)
  await fs.mkdir(join(root, '.agents/plugins'), { recursive: true })
  await fs.mkdir(join(dir, '.codex-plugin'), { recursive: true })
  await fs.mkdir(join(dir, 'skills/uebox'), { recursive: true })
  await fs.copyFile(skillSource, join(dir, skill))
  await write(join(root, '.agents/plugins/marketplace.json'), {
    name: market,
    interface: { displayName: 'Unreal Box' },
    plugins: [
      {
        name: 'uebox',
        source: { source: 'local', path: './plugins/uebox' },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Productivity'
      }
    ]
  })
  await write(join(dir, '.codex-plugin/plugin.json'), {
    name: 'uebox',
    version: '1.0.0',
    description: 'Edit and verify Unreal Engine projects with Unreal Box.',
    skills: './skills/',
    mcpServers: './.mcp.json',
    interface: {
      displayName: 'Unreal Box',
      shortDescription: 'Connect Codex to your Unreal Editor workspace.'
    }
  })
  // Only pass the config path. The bridge reads the current loopback port and token at launch.
  const args = [bridge, hostConfig]
  await write(join(dir, '.mcp.json'), {
    mcpServers: {
      uebox: {
        command: executable,
        args,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        startup_timeout_sec: 45,
        tool_timeout_sec: 190
      }
    }
  })

  let stage = '读取 Codex 配置'
  let refusal = ''
  try {
    const list = async (): Promise<Entry[]> => JSON.parse(await run(['mcp', 'list', '--json']))
    const entries = await list()
    // A uebox entry from any Unreal Box install is this plugin and gets replaced below.
    const conflict = entries.find(
      (item) =>
        item.name === 'uebox' &&
        !(item.transport.type === 'stdio' && item.transport.args?.[0]?.endsWith('codexMcp.js'))
    )
    if (conflict) {
      refusal = 'Codex 里已有另一个名为 uebox 的 MCP 服务，请在 Codex 中删除它后重试。'
      throw new Error()
    }
    const legacy = entries.filter(isLegacy).map((item) => item.name)
    for (const name of legacy) {
      const original = JSON.parse(await run(['mcp', 'get', name, '--json']))
      if (original.enabled_tools || original.disabled_tools) {
        refusal = 'Codex 里的旧连接 ' + name + ' 设置了工具权限，请在 Codex 中删除它后重试。'
        throw new Error()
      }
    }
    stage = '注册本地插件市场'
    const source = JSON.parse(await run(['plugin', 'marketplace', 'add', root, '--json']))
    if (
      source.marketplaceName !== market ||
      (await fs.realpath(source.installedRoot)) !== (await fs.realpath(root))
    )
      throw new Error()
    stage = '安装 Unreal Box 插件'
    const result = JSON.parse(await run(['plugin', 'add', id, '--json']))
    if (result.pluginId !== id) throw new Error()
    for (const file of [skill, '.mcp.json']) {
      const [installed, expected] = await Promise.all([
        fs.readFile(join(result.installedPath, file)),
        fs.readFile(join(dir, file))
      ])
      if (!installed.equals(expected)) throw new Error()
    }
    stage = '迁移旧版 MCP 连接'
    for (const name of legacy) await run(['mcp', 'remove', name])
    stage = '确认 Codex 已启用插件'
    const server = (await list()).find((item) => item.name === 'uebox' && item.enabled)
    if (
      server?.transport.command !== executable ||
      server.transport.args?.[0] !== bridge ||
      server.transport.args[1] !== hostConfig
    )
      throw new Error()
  } catch {
    // CLI stderr / mcp list may contain user credentials. Never send them to the renderer.
    throw new Error(refusal || stage + '失败。请检查 Codex 配置和版本后重试。')
  }
}

export async function installCodexPlugin(
  reuse = false
): Promise<{ path: string; configured: boolean }> {
  const root = join(app.getPath('userData'), 'codex-marketplace')
  const bridge = app.isPackaged
    ? join(process.resourcesPath, 'cli/codexMcp.js')
    : join(app.getAppPath(), 'packages/cli/dist/codexMcp.js')
  await fs.mkdir(root, { recursive: true })
  const run = await findCodex(root)
  if (process.platform === 'win32') {
    // This stays under userData, never on the desktop or in Startup. The target
    // and arguments are fixed by the app, independent of the Codex workspace.
    const args = [
      ...(!app.isPackaged ? [app.getAppPath()] : []),
      '--hidden',
      '--user-data-dir=' + app.getPath('userData')
    ]
    const { config } = await import('../../../services/config')
    if (Number.isInteger(config.ws.port) && config.ws.port > 0 && config.ws.port <= 65535)
      args.push('--uebox-ws-port=' + config.ws.port)
    const written = shell.writeShortcutLink(join(root, 'Open Unreal Box.lnk'), 'create', {
      target: process.execPath,
      cwd: app.isPackaged ? process.resourcesPath : app.getAppPath(),
      args: args.map((arg) => '"' + arg + '"').join(' ')
    })
    if (!written) throw new Error('无法创建虚幻盒子启动快捷方式。请检查配置目录的权限。')
  }
  const options = {
    root,
    executable: process.execPath,
    bridge,
    hostConfig: mcpHostSettingsPath(),
    skillSource: join(app.getAppPath(), 'resources/codex', skill)
  }
  if (reuse) {
    // Do not reset a user's per-tool restrictions or reinstall the plugin on every card click.
    let entries: Entry[]
    try {
      entries = JSON.parse(await run(['mcp', 'list', '--json']))
    } catch {
      // The CLI output may contain a bearer token.
      throw new Error('无法读取 Codex 配置。请检查 Codex 版本后重试。')
    }
    const server = entries.find((item) => item.name === 'uebox')
    if (server && !server.enabled) throw new Error('请先在 Codex 中启用 Unreal Box 插件。')
    if (
      server?.enabled &&
      server.transport.command === options.executable &&
      server.transport.args?.[0] === bridge &&
      server.transport.args?.[1] === options.hostConfig &&
      !entries.some(isLegacy)
    ) {
      const dir = join(root, 'plugins/uebox')
      const current = await fs.readFile(join(dir, skill)).catch(() => null)
      const manifest = await fs.readFile(join(dir, '.mcp.json'), 'utf8').catch(() => '')
      if (
        current?.equals(await fs.readFile(options.skillSource)) &&
        manifest.includes('startup_timeout_sec')
      )
        return { path: root, configured: false }
    }
  }
  await installLocalPlugin(options, run)
  return { path: root, configured: true }
}
