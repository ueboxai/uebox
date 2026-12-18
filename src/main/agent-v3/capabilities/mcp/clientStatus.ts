/**
 * 设置页「外部客户端」那几行的「已配置」：每次打开设置页从磁盘上读一遍。
 *
 * 只认指向**当前**这台盒子的配置：端口或令牌换过、旧配置连不上的，算没配，
 * 用户再点一次「一键配置」就修好了。只读文件，不调客户端的命令行（Codex 的
 * `mcp list` 要起进程、输出里还带令牌）。
 */

import { promises as fs } from 'fs'
import { join, resolve } from 'path'

import { hostUrl, type McpHostSettings } from './hostStore'
import { ASSISTANT_SECTION } from './editorPanelInstall'

export type ClientId = 'codex' | 'claude-code' | 'unreal-editor' | 'unreal-canvas'
export type ClientStatus = Record<ClientId, boolean>

export const CODEX_PLUGIN = 'uebox@unreal-box-local'
const CODEX_MARKET = 'unreal-box-local'

async function read(path: string): Promise<string | null> {
  return fs.readFile(path, 'utf8').catch(() => null)
}

/** 去掉 Windows 的 `\\?\` 长路径前缀，再按大小写不敏感比较 */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const full = resolve(p.replace(/^\\\\\?\\/, ''))
    return process.platform === 'win32' ? full.toLowerCase() : full
  }
  return norm(a) === norm(b)
}

/** TOML 里某一节（到下一个 `[` 开头的行为止）的正文 */
function tomlSection(raw: string, header: string): string | null {
  const lines = raw.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === header)
  if (start < 0) return null
  const end = lines.findIndex((line, i) => i > start && line.trim().startsWith('['))
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n')
}

function tomlString(section: string, key: string): string | null {
  const match = section.match(
    new RegExp(`^\\s*${key}\\s*=\\s*(?:'([^']*)'|"((?:[^"\\\\]|\\\\.)*)")`, 'm')
  )
  if (!match) return null
  return match[1] ?? match[2].replace(/\\\\/g, '\\')
}

/** Codex：插件已启用，且插件市场指向这台盒子的目录 */
export function codexConfigured(raw: string | null, marketRoot: string): boolean {
  if (!raw) return false
  const plugin = tomlSection(raw, `[plugins."${CODEX_PLUGIN}"]`)
  if (!plugin || !/^\s*enabled\s*=\s*true\s*$/m.test(plugin)) return false
  const market = tomlSection(raw, `[marketplaces.${CODEX_MARKET}]`)
  const source = market && tomlString(market, 'source')
  return !!source && samePath(source, marketRoot)
}

/** Claude Code：顶层 `mcpServers` 里有一条连这台盒子的，名字不限（用户可能手改过） */
export function claudeCodeConfigured(raw: string | null, settings: McpHostSettings): boolean {
  if (!raw) return false
  let servers: unknown
  try {
    servers = (JSON.parse(raw) as { mcpServers?: unknown }).mcpServers
  } catch {
    return false
  }
  if (!servers || typeof servers !== 'object') return false
  const url = hostUrl(settings)
  return Object.values(servers).some((entry) => {
    const server = entry as { url?: string; headers?: Record<string, string> }
    return server?.url === url && server.headers?.Authorization === `Bearer ${settings.token}`
  })
}

/** 虚幻编辑器 Agent 面板：工程的编辑器设置里开着外部 Agent，且程序是盒子的 uebox 启动器 */
export function editorPanelConfigured(raw: string | null, command: string): boolean {
  if (!raw) return false
  const section = tomlSection(raw, `[${ASSISTANT_SECTION}]`)
  if (!section) return false
  const value = (key: string): string | undefined =>
    section.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]?.trim()
  return (
    value('bUseExternalAgent') === 'True' &&
    value('ExternalAgent') === 'Custom' &&
    value('CustomAgentArguments') === 'acp' &&
    !!value('CustomAgentCommand') &&
    samePath(value('CustomAgentCommand')!.replace(/^"|"$/g, ''), command)
  )
}

export interface ClientStatusDeps {
  settings: McpHostSettings
  codexConfig: string
  codexMarketRoot: string
  claudeConfig: string
  canvasManifest: string
  /** 连着的 UE 5.9+ 工程目录 */
  editorProjects: string[]
  /** uebox 启动器的完整路径；没有就是 null */
  cli: string | null
}

export async function detectClients(deps: ClientStatusDeps): Promise<ClientStatus> {
  const editorDir = process.platform === 'darwin' ? 'MacEditor' : 'WindowsEditor'
  const [codex, claude, canvas, ...editors] = await Promise.all([
    read(deps.codexConfig),
    read(deps.claudeConfig),
    fs.access(deps.canvasManifest).then(
      () => true,
      () => false
    ),
    ...deps.editorProjects.map((dir) =>
      read(join(dir, 'Saved/Config', editorDir, 'EditorPerProjectUserSettings.ini'))
    )
  ])
  return {
    codex: codexConfigured(codex as string | null, deps.codexMarketRoot),
    'claude-code': claudeCodeConfigured(claude as string | null, deps.settings),
    'unreal-editor':
      !!deps.cli && editors.some((raw) => editorPanelConfigured(raw as string | null, deps.cli!)),
    'unreal-canvas': canvas as boolean
  }
}
