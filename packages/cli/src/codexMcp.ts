import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { binding, createCodexServer } from './codexServer.js'
import { connectCodexHost } from './codexHost.js'
import type { Session } from './connection.js'

async function main(): Promise<void> {
  const cwd = process.cwd()
  const workspace = await binding(cwd)
  const reconnect = (): Promise<Session> =>
    connectCodexHost(process.argv[2], !!workspace.path || !!workspace.empty)
  const session = await reconnect()
  try {
    const server = await createCodexServer(session, cwd, reconnect)
    process.stdin.once('end', () => void server.close())
    await server.connect(new StdioServerTransport())
  } catch (error) {
    await session.close()
    throw error
  }
}

main().catch((error) => {
  console.error('Unreal Box:', (error as Error).message)
  process.exitCode = 1
})
