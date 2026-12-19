/**
 * @vitest-environment node
 *
 * 编辑器重启之后，UE 官方 MCP 要能自己接上。
 *
 * 假 server 照 UE 的规矩办：会话表在进程里，进程一重启表就空了；带着不认识的
 * `Mcp-Session-Id` 来的请求一律回 404（`ModelContextProtocolServer.cpp`，
 * 「Unknown session id ...; client should reinitialize」）。
 */

import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { isSessionLost, McpClientManager } from './McpClientManager'

interface FakeEditor {
  url: string
  calls: string[]
  /** 下一次工具调用执行完之后掐断连接，模拟切 VPN */
  resetAfterNextCall: () => void
  stop: () => Promise<void>
}

async function startFakeEditor(port = 0): Promise<FakeEditor> {
  const sessions = new Map<string, StreamableHTTPServerTransport>()
  const calls: string[] = []
  let resetPending = false

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined

    const sessionId = req.headers['mcp-session-id'] as string | undefined
    if (resetPending && body?.method === 'tools/call') {
      resetPending = false
      calls.push(body.params.arguments.name)
      req.socket.destroy()
      return
    }
    if (sessionId) {
      const transport = sessions.get(sessionId)
      if (!transport) {
        res.writeHead(404).end()
        return
      }
      await transport.handleRequest(req, res, body)
      return
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => void sessions.set(id, transport)
    })
    const mcp = new McpServer({ name: 'fake-ue', version: '1.0.0' })
    mcp.registerTool('call_tool', { inputSchema: { name: z.string() } }, async ({ name }) => {
      calls.push(name)
      return { content: [{ type: 'text', text: `ran ${name}` }] }
    })
    await mcp.connect(transport)
    await transport.handleRequest(req, res, body)
  })

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  const actual = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${actual}/mcp`,
    calls,
    resetAfterNextCall: () => {
      resetPending = true
    },
    stop: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}

const portOf = (url: string): number => Number(new URL(url).port)

/**
 * 编辑器重启要好几秒，连接池早就把上一个进程的死连接清掉了。测试里
 * 停完马上起，不让出这一下的话测到的是同一毫秒内的连接池竞态，不是重启
 */
async function restart(editor: FakeEditor): Promise<FakeEditor> {
  await editor.stop()
  await new Promise((resolve) => setTimeout(resolve, 200))
  const next = await startFakeEditor(portOf(editor.url))
  cleanup.push(next.stop)
  return next
}

let cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn().catch(() => undefined)
  cleanup = []
})

async function connected(editor: FakeEditor): Promise<McpClientManager> {
  const manager = new McpClientManager()
  cleanup.push(() => manager.disconnectAll())
  await manager.connectAll({ 'ue-official': { type: 'http', url: editor.url } })
  expect(manager.getStatuses()[0]?.connected).toBe(true)
  return manager
}

const callTool = (
  manager: McpClientManager,
  name: string
): Promise<{ content: Array<{ text?: string }> }> =>
  manager.getTools()[0].execute('c1', { name }) as Promise<{ content: Array<{ text?: string }> }>

describe('UE 官方 MCP 断线重连', () => {
  it('编辑器重启后，下一次调用自动重新握手并且只执行一次', async () => {
    const first = await startFakeEditor()
    const manager = await connected(first)
    await callTool(manager, 'before')

    const second = await restart(first)

    const result = await callTool(manager, 'after')
    expect(result.content[0].text).toBe('ran after')
    // 旧会话的那一下被 404 拒在门外，新会话里只跑了一次
    expect(second.calls).toEqual(['after'])
    expect(manager.getStatuses()[0].connected).toBe(true)
    expect(manager.getStatuses()[0].error).toBeUndefined()
  }, 30_000)

  it('编辑器没开时报清楚，开了之后不用手动重连', async () => {
    const first = await startFakeEditor()
    const manager = await connected(first)
    const port = portOf(first.url)
    await first.stop()

    await expect(callTool(manager, 'x')).rejects.toThrow(/重新连接也没成功/)
    expect(manager.getStatuses()[0].connected).toBe(false)
    // 工具留着：同一段对话里编辑器起来之后还要接着用
    expect(manager.getTools()).toHaveLength(1)

    const second = await startFakeEditor(port)
    cleanup.push(second.stop)
    await expect(callTool(manager, 'y')).resolves.toMatchObject({
      content: [{ text: 'ran y' }]
    })
    expect(manager.isConnected('ue-official')).toBe(true)
  }, 30_000)

  it('连接被掐但编辑器还在时不重发，免得一次修改做两遍', async () => {
    const editor = await startFakeEditor()
    cleanup.push(editor.stop)
    const manager = await connected(editor)

    editor.resetAfterNextCall()
    await expect(callTool(manager, 'once')).rejects.toThrow()
    expect(editor.calls).toEqual(['once'])

    // 会话还在，之后照常用
    await callTool(manager, 'next')
    expect(editor.calls).toEqual(['once', 'next'])
  }, 30_000)

  it('并行的调用共用一次重新握手', async () => {
    const first = await startFakeEditor()
    const manager = await connected(first)
    const second = await restart(first)

    await Promise.all([callTool(manager, 'a'), callTool(manager, 'b'), callTool(manager, 'c')])
    expect([...second.calls].sort()).toEqual(['a', 'b', 'c'])
  }, 30_000)
})

describe('isSessionLost', () => {
  it('只认请求没被执行的几种', async () => {
    const { StreamableHTTPError } = await import(
      '@modelcontextprotocol/sdk/client/streamableHttp.js'
    )
    expect(isSessionLost(new StreamableHTTPError(404, 'x'))).toBe(true)
    expect(isSessionLost(new Error('Not connected'))).toBe(true)
    expect(isSessionLost(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))).toBe(
      true
    )

    expect(isSessionLost(new StreamableHTTPError(500, 'x'))).toBe(false)
    expect(isSessionLost(new StreamableHTTPError(503, 'Server is stopping'))).toBe(false)
    expect(isSessionLost(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))).toBe(
      false
    )
    expect(isSessionLost(new Error('MCP 工具 x 执行超时（120000ms）'))).toBe(false)
  })
})
