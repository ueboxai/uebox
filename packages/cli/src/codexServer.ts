/** One stdio connection per Codex workspace. Never use the single-editor fallback. */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool
} from '@modelcontextprotocol/sdk/types.js'
import { CLI_CONTRACT_VERSION, requireContract, type Session } from './connection.js'
import { findProjectUpwards } from './project.js'
import type { ToolMeta } from './tools.js'

const helpers = new Set(['ue_session_health', 'box_status', 'load_skill', 'read_skill_resource'])

async function binding(cwd: string): Promise<{ path?: string; message: string }> {
  try {
    const path = await findProjectUpwards(cwd, true)
    if (path) return { path, message: 'Codex workspace target: ' + JSON.stringify(path) }
    return { message: 'No .uproject in this workspace. Open the Unreal project folder in Codex.' }
  } catch (error) {
    return {
      message: `Cannot bind this workspace. Open a folder with one .uproject in Codex. ${(error as Error).message}`
    }
  }
}

export async function createCodexServer(session: Session, cwd: string): Promise<Server> {
  if (!requireContract(session).projectTargeting)
    throw new Error('UEBOX does not support project binding.')
  const initial = await binding(cwd)
  const tools = new Map<string, Tool>()
  let cursor: string | undefined
  do {
    const page = await session.client.listTools({ cursor })
    for (const tool of page.tools) {
      const meta = tool._meta?.unrealBox as ToolMeta | undefined
      // Only expose editor calls with a server-enforced target and the read-only discovery tools.
      if (!meta || meta.requiresExplicitApproval !== false) continue
      if (helpers.has(tool.name)) {
        if (meta.projectScoped !== false || meta.risk !== 'safe') continue
      } else if (!initial.path || meta.projectScoped !== true) continue
      tools.set(tool.name, tool)
    }
    cursor = page.nextCursor
  } while (cursor)

  const server = new Server(
    { name: 'uebox', version: '1.0.0' },
    {
      capabilities: { tools: {} },
      instructions: [
        session.client.getInstructions(),
        initial.message,
        'Only the Codex workspace target can receive editor operations, regardless of other online projects.'
      ].join('\n')
    }
  )
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...tools.values()] }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const fail = (text: string): CallToolResult => ({
      isError: true,
      content: [{ type: 'text', text }]
    })
    if (!tools.has(params.name)) return fail('Tool unavailable in this workspace.')
    const scoped = !helpers.has(params.name)
    if (scoped) {
      if (!initial.path) return fail(initial.message)
      const current = await binding(cwd)
      if (current.path !== initial.path)
        return fail('Workspace changed. Reopen the project in Codex. ' + current.message)
    }
    // Build fresh metadata. Neither a caller-supplied project nor a stale editor connection can override it.
    const progressToken = params._meta?.progressToken
    const result = await session.client.callTool(
      {
        name: params.name,
        arguments: params.arguments,
        _meta: {
          unrealBox: {
            cliContractVersion: CLI_CONTRACT_VERSION,
            ...(scoped && { projectPath: initial.path })
          }
        }
      },
      undefined,
      {
        signal: extra.signal,
        timeout: 180_000,
        ...(progressToken !== undefined && {
          onprogress: (update) =>
            void extra
              .sendNotification({
                method: 'notifications/progress',
                params: { ...update, progressToken }
              })
              .catch(() => undefined)
        })
      }
    )
    if (params.name === 'ue_session_health' && Array.isArray(result.content)) {
      const hint =
        initial.path && tools.has('blueprint_impact')
          ? '\nFor shared behavior compare Blueprint defaults and level overrides with blueprint_impact. Check existing project tests and log evidence before adding simulated input.'
          : ''
      result.content.unshift({ type: 'text', text: initial.message + hint + '\n' })
    }
    return result
  })
  server.onclose = () => void session.close()
  return server
}
