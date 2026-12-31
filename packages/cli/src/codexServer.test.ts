/** @vitest-environment node */
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createCodexServer, snapshotId } from './codexServer.js'
import { connect, type Session } from './connection.js'
import { startFakeBox, type FakeBox, type FakeTool } from './testServer.js'

let dir: string
let box: FakeBox
let session: Session
let client: Client
let queryMeta: NonNullable<FakeTool['meta']>
const edit = vi.fn((_args: unknown, path?: string) => ({
  content: [{ type: 'text', text: path ?? 'unexpected fallback' }],
  structuredContent: { path }
}))

beforeEach(async () => {
  edit.mockClear()
  queryMeta = { namespace: 'local', risk: 'safe' }
  dir = (await fs.mkdtemp(join(tmpdir(), 'Codex 工程 '))).replaceAll('\\', '/')
  await fs.mkdir(join(dir, 'Source'))
  await fs.writeFile(join(dir, 'Game.uproject'), '{}')
  box = await startFakeBox({
    token: 'fixture',
    tools: [
      {
        name: 'ue_create_project',
        meta: { namespace: 'ue.system', risk: 'mutating', projectScoped: true },
        handle: async (_args, path) => {
          if (path !== dir + '/Source') throw new Error('wrong target')
          await fs.writeFile(join(path, 'New.uproject'), '{}', { flag: 'wx' })
          return { content: [{ type: 'text', text: 'created' }] }
        }
      },
      {
        name: 'edit',
        meta: { namespace: 'ue.test', risk: 'mutating', projectScoped: true },
        handle: edit
      },
      {
        name: 'ask',
        meta: {
          namespace: 'ue.test',
          risk: 'mutating',
          projectScoped: true,
          requiresExplicitApproval: true
        },
        handle: edit
      },
      { name: 'task', meta: { namespace: 'agent', risk: 'destructive' }, handle: edit },
      {
        name: 'ue_session_health',
        meta: { namespace: 'ue.test', risk: 'safe' },
        handle: () => ({ content: [{ type: 'text', text: 'other editor online' }] })
      },
      {
        name: 'angelscript_query',
        meta: queryMeta,
        handle: () => ({ content: [{ type: 'text', text: 'FVector' }] })
      },
      {
        name: 'read_local_file',
        meta: { namespace: 'local', risk: 'safe' },
        handle: () => ({ content: [{ type: 'text', text: 'local file' }] })
      }
    ]
  })
  session = await connect({ url: box.url, token: 'fixture', source: 'test' })
  client = new Client({ name: 'simulated-codex', version: '1' })
})

afterEach(async () => {
  await client.close()
  await session.close()
  await box.close()
  await fs.rm(dir, { recursive: true, force: true })
})

async function openWorkspace(reconnect?: () => Promise<Session>): Promise<void> {
  const server = await createCodexServer(session, join(dir, 'Source'), reconnect)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
}

it('pins creation to an empty directory and verifies the binding on every subsequent call', async () => {
  await fs.unlink(join(dir, 'Game.uproject'))
  await openWorkspace()
  expect((await client.callTool({ name: 'edit' })).isError).toBe(true)
  const created = await client.callTool({
    name: 'ue_create_project',
    _meta: { unrealBox: { projectPath: 'elsewhere' } }
  })
  expect(created.isError).not.toBe(true)
  expect((await client.callTool({ name: 'ue_create_project' })).isError).toBe(true)
  expect((await client.callTool({ name: 'edit' })).structuredContent).toEqual({
    path: dir + '/Source'
  })
  await fs.writeFile(join(dir, 'Source/Another.uproject'), '{}')
  expect((await client.callTool({ name: 'edit' })).isError).toBe(true)
})

it('refuses a directory populated after the empty workspace handshake', async () => {
  await fs.unlink(join(dir, 'Game.uproject'))
  await openWorkspace()
  await fs.writeFile(join(dir, 'Source/User.txt'), 'important')
  expect((await client.callTool({ name: 'ue_create_project' })).isError).toBe(true)
  expect(await fs.readdir(join(dir, 'Source'))).toEqual(['User.txt'])
})

it('groups calls by Codex thread and turn without passing private metadata downstream', async () => {
  const metadata = (thread_id: string, turn_id: string): Record<string, unknown> => ({
    'x-codex-turn-metadata': { thread_id, turn_id }
  })
  const first = metadata('thread', 'turn')
  const id = snapshotId(first, 'batch')
  expect(id).toMatch(/^[a-f0-9]{32}$/)
  expect(snapshotId(first, 'reconnected')).toBe(id)
  expect(snapshotId(metadata('other', 'turn'), 'batch')).not.toBe(id)
  expect(snapshotId(metadata('thread', 'next'), 'batch')).not.toBe(id)
  expect(snapshotId(undefined, 'batch')).toBe('batch')
  await openWorkspace()
  const dispatch = vi.spyOn(session.client, 'callTool')
  await client.callTool({ name: 'edit', _meta: { ...first, private: 'local' } })
  expect(dispatch.mock.calls[0][0]._meta).toEqual({
    unrealBox: {
      projectPath: dir,
      snapshotId: id,
      cliContractVersion: expect.any(Number)
    }
  })
})

it('reconnects before dispatch without replaying a mutation or losing the binding', async () => {
  const reconnect = vi.fn(() => connect({ url: box.url, token: 'fixture', source: 'test' }))
  await openWorkspace(reconnect)
  vi.spyOn(session.client, 'ping').mockRejectedValueOnce(new Error('expired session'))
  const reply = await client.callTool({ name: 'edit' })
  expect(reply.structuredContent).toEqual({ path: dir })
  expect(reconnect).toHaveBeenCalledOnce()
  expect(edit).toHaveBeenCalledOnce()
})

it('pins the nearest project, forwards actual results, ignores client targeting and refuses unlisted tools', async () => {
  await openWorkspace()
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
    'edit',
    'ue_session_health',
    'angelscript_query'
  ])
  const reply = await client.callTool({
    name: 'edit',
    _meta: { unrealBox: { projectPath: 'other' } }
  })
  expect(reply.structuredContent).toEqual({ path: dir })
  expect((await client.callTool({ name: 'task' })).isError).toBe(true)
  expect(edit).toHaveBeenCalledTimes(1)
})

it('exposes the read-only AngelScript TypeDB query for the workspace project without granting local file access', async () => {
  await openWorkspace()
  const dispatch = vi.spyOn(session.client, 'callTool')
  const reply = await client.callTool({
    name: 'angelscript_query',
    _meta: { unrealBox: { projectPath: 'other' } }
  })
  expect(reply.content).toEqual([{ type: 'text', text: 'FVector' }])
  expect(dispatch.mock.calls[0][0]._meta).toEqual({
    unrealBox: { projectPath: dir, cliContractVersion: expect.any(Number) }
  })
  expect((await client.callTool({ name: 'read_local_file' })).isError).toBe(true)
  await fs.writeFile(join(dir, 'Source/Nested.uproject'), '{}')
  expect((await client.callTool({ name: 'angelscript_query' })).isError).toBe(true)
  expect(dispatch).toHaveBeenCalledOnce()
})

it('queries AngelScript without a project when the workspace has none', async () => {
  await fs.writeFile(join(dir, 'Another.uproject'), '{}')
  await openWorkspace()
  const dispatch = vi.spyOn(session.client, 'callTool')
  expect((await client.callTool({ name: 'angelscript_query' })).isError).toBeFalsy()
  expect(dispatch.mock.calls[0][0]._meta).toEqual({
    unrealBox: { cliContractVersion: expect.any(Number) }
  })
})

it.each([{ risk: 'mutating' }, { projectScoped: true }, { requiresExplicitApproval: true }])(
  'hides the AngelScript query when the host changes its permissions to %j',
  async (override) => {
    Object.assign(queryMeta, override)
    await openWorkspace()
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('angelscript_query')
    expect((await client.callTool({ name: 'angelscript_query' })).isError).toBe(true)
  }
)

it.each(['.git', 'ambiguous', 'changed'])(
  'rejects %s workspaces even with another online editor',
  async (kind) => {
    if (kind === '.git') await fs.writeFile(join(dir, 'Source/.git'), 'gitdir: elsewhere')
    if (kind === 'ambiguous') await fs.writeFile(join(dir, 'Another.uproject'), '{}')
    await openWorkspace()
    if (kind === 'changed') {
      await fs.writeFile(join(dir, 'Source/Nested.uproject'), '{}')
    } else {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
        'ue_session_health',
        'angelscript_query'
      ])
    }
    const health = await client.callTool({ name: 'ue_session_health' })
    expect(health.content).toHaveLength(2)
    expect((await client.callTool({ name: 'edit' })).isError).toBe(true)
    expect(edit).not.toHaveBeenCalled()
  }
)

it('rejects a host that would silently ignore project targeting', async () => {
  await expect(
    createCodexServer(
      { ...session, capability: { ...session.capability!, projectTargeting: false } },
      dir
    )
  ).rejects.toThrow('binding')
})

it('shows brief data only once after connecting and only to the bound project', async () => {
  const memory = vi.fn((_args: unknown, path?: string) => ({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          defaults: {},
          notes: [{ topic: 'door', fact: 'E' }],
          checkpoints: [{ id: 'pending-task', next: 'retest doors' }],
          regressions: [{ scenario: 'omit me' }],
          historical: [],
          snapshots: [],
          private: 'omit me',
          path
        })
      }
    ]
  }))
  const local = await startFakeBox({
    token: 'fixture',
    tools: [
      {
        name: 'ue_prepare_project',
        meta: { namespace: 'ue.system', risk: 'mutating', projectScoped: true },
        handle: edit
      },
      {
        name: 'ue_project_memory',
        meta: { namespace: 'ue.system', risk: 'safe', projectScoped: true },
        handle: memory
      }
    ]
  })
  await session.close()
  session = await connect({ url: local.url, token: 'fixture', source: 'test' })
  try {
    await openWorkspace()
    const first = await client.callTool({ name: 'ue_prepare_project' })
    expect(client.getInstructions()).toContain('offscreen=true')
    expect(client.getInstructions()).not.toContain('blueprint_build')
    expect(client.getInstructions()!.length).toBeLessThan(900)
    expect(JSON.stringify(first.content)).toContain('door')
    expect(JSON.stringify(first.content)).toContain('retest doors')
    expect(JSON.stringify(first.content)).not.toContain('omit me')
    expect(memory.mock.calls[0][1]).toBe(dir)
    await client.callTool({ name: 'ue_prepare_project' })
    expect(memory).toHaveBeenCalledOnce()
  } finally {
    await client.close()
    await session.close()
    await local.close()
  }
})

it('revokes stale tools if the host restarts with stricter permissions', async () => {
  const limited = await startFakeBox({ token: 'fixture', tools: [] })
  try {
    await openWorkspace(() => connect({ url: limited.url, token: 'fixture', source: 'test' }))
    vi.spyOn(session.client, 'ping').mockRejectedValueOnce(new Error('expired'))
    expect((await client.callTool({ name: 'edit' })).isError).toBe(true)
    expect((await client.listTools()).tools).toEqual([])
    expect(edit).not.toHaveBeenCalled()
  } finally {
    await client.close()
    await limited.close()
  }
})
