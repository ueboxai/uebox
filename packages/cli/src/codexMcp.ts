import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createCodexServer } from './codexServer.js'
import { readHostConfig } from './config.js'
import { connect } from './connection.js'

async function main(): Promise<void> {
  const session = await connect(await readHostConfig(process.argv[2]))
  try {
    const server = await createCodexServer(session, process.cwd())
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
