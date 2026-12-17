/** Claude Code uses a JSON entry. Codex installs a native workspace-aware plugin. */

import { promises as fs } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'

import { hostUrl, readHostSettings, type McpHostSettings } from './hostStore'

export type McpClientId = 'claude-code' | 'codex'

export const SERVER_NAME = 'unreal-box'

export function clientConfigPath(client: McpClientId, env = process.env): string {
  if (client === 'claude-code') return join(homedir(), '.claude.json')
  return join(env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml')
}

/** Claude Code：顶层 `mcpServers` 里放一条 HTTP 服务，其余字段一个不碰 */
export function mergeClaudeCodeConfig(raw: string | null, settings: McpHostSettings): string {
  let config: Record<string, unknown> = {}
  if (raw && raw.trim()) {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('配置文件不是一个 JSON 对象')
    }
    config = parsed as Record<string, unknown>
  }
  const servers =
    config.mcpServers && typeof config.mcpServers === 'object' && !Array.isArray(config.mcpServers)
      ? (config.mcpServers as Record<string, unknown>)
      : {}
  config.mcpServers = {
    ...servers,
    [SERVER_NAME]: {
      type: 'http',
      url: hostUrl(settings),
      headers: { Authorization: `Bearer ${settings.token}` }
    }
  }
  return `${JSON.stringify(config, null, 2)}\n`
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  const temp = `${path}.uebox-${process.pid}.tmp`
  await fs.writeFile(temp, content, 'utf8')
  await fs.rename(temp, path)
}

export async function installMcpClient(client: McpClientId): Promise<{ path: string }> {
  const settings = await readHostSettings()
  if (client === 'codex') {
    const { installCodexPlugin } = await import('./codexPlugin')
    return installCodexPlugin(settings)
  }
  const path = clientConfigPath(client)
  const raw = await readIfExists(path)
  let next: string
  try {
    next = mergeClaudeCodeConfig(raw, settings)
  } catch (error) {
    throw new Error(
      `${path} 解析失败，没有改动：${error instanceof Error ? error.message : String(error)}`
    )
  }
  await writeAtomic(path, next)
  return { path }
}
