import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createCodexServer } from './codexServer.js'
import { connectCodexHost } from './codexHost.js'
import type { Session } from './connection.js'
import { findProjectUpwards } from './project.js'

async function main(): Promise<void> {
  const cwd = process.cwd()
  const bound = await findProjectUpwards(cwd, true).catch(() => undefined)
  const reconnect = (): Promise<Session> => connectCodexHost(process.argv[2], !!bound)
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
