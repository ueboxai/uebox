/** @vitest-environment node */
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAngelScriptQueryTool } from './angelScript'
import { angelScriptResult, type AngelScriptResult } from './angelScriptTypeDb'

const connect = vi.hoisted(() => vi.fn())
vi.mock('node:net', async (original) => ({
  ...(await original<typeof import('node:net')>()),
  createConnection: connect
}))

const tool = createAngelScriptQueryTool()
beforeEach(() => {
  connect.mockReset()
})

async function run(action: string, query: string, extra = {}): Promise<AngelScriptResult> {
  const result = await tool.execute('as-test', { action, query, ...extra })
  return angelScriptResult.parse(result.details)
}

// 只模拟 TCP 传输。使用真实的消息帧、FString 解码、缓存及工具入口。
function reply(...chunks: Buffer[]): void {
  const stream = Readable.from(chunks)
  connect.mockReturnValueOnce(Object.assign(stream, { write: vi.fn() }))
}

function databaseFrame(value: unknown, wide = false): Buffer {
  const json = JSON.stringify(value) + '\0'
  const payload = Buffer.from(json, wide ? 'utf16le' : 'utf8')
  const header = Buffer.alloc(9)
  header.writeUInt32LE(payload.length + 4)
  header[4] = 2
  header.writeInt32LE(wide ? -json.length : payload.length, 5)
  return Buffer.concat([header, payload])
}

const finished = Buffer.from([0, 0, 0, 0, 26])

describe('read-only AngelScript TypeDB', () => {
  it.each([
    { action: 'search', query: 'Spawn' },
    { action: 'wiki', query: 'Attach' },
    { action: 'compile', query: 'Test.as' },
    { action: 'type', query: 'AActor', port: 8001 },
    { action: 'type', query: 'AActor', live: false },
    { action: 'type', query: '  ' },
    { action: 'members', query: 'AActor' },
    { action: 'hierarchy', inherited: true, query: 'AActor' },
    { action: 'type', query: 'AActor', limit: 31 }
  ])('rejects unsupported requests before connecting %j', async (args) => {
    await expect(tool.execute('invalid', args)).rejects.toThrow()
    expect(connect).not.toHaveBeenCalled()
  })

  it('preserves overloaded methods from editor arrays, ignoring unrelated frames', async () => {
    const types = databaseFrame({
      AProbe: {
        methods: [
          { name: 'Find', return: 'bool', args: [{ type: 'int', name: 'Index' }], const: true },
          { name: 'Find', return: 'bool', args: [{ type: 'FName', name: 'Key' }] }
        ],
        properties: { Ready: ['bool', 'Current state'] }
      }
    })
    reply(Buffer.concat([Buffer.from([2, 0, 0, 0, 31, 0, 0]), types, finished]))
    await tool.execute('status', { action: 'status' })
    expect((await run('type', 'AProbe')).hits[0].memberCount).toBe(3)
    const result = await run('members', 'AProbe', { filter: 'Find' })
    expect(result.source).toBe('angelscript/typedb')
    expect(result.hits.map((hit) => hit.signature)).toEqual([
      'bool AProbe::Find(int Index) const',
      'bool AProbe::Find(FName Key)'
    ])
    const invalid = databaseFrame({ AProbe: {} })
    invalid.writeInt32LE(1, 5)
    reply(invalid, finished)
    expect((await tool.execute('status', { action: 'status' })).details).toMatchObject({
      connected: false
    })
  })

  it('reads fragmented frames, shares one snapshot and clears it after failed refresh', async () => {
    const frame = databaseFrame({
      APlayer: { supertype: 'ABase', properties: { Health: ['int', 'hp'] } },
      ABase: {
        inherits: 'AMissing',
        methods: { Jump: { args: [{ type: 'float', name: 'Height', default: 0 }] } }
      }
    })
    reply(
      frame.subarray(0, 3),
      frame.subarray(3, 30),
      Buffer.concat([
        frame.subarray(30),
        databaseFrame(
          { __: { methods: { SpawnActor: { return: 'AActor' } } }, 角色: { isStruct: true } },
          true
        ),
        finished
      ])
    )
    expect((await tool.execute('status', { action: 'status' })).details).toMatchObject({
      connected: true
    })
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({ host: '127.0.0.1', port: 27099 })
    )
    expect((await run('type', '角色')).hits[0].kind).toBe('struct')
    expect((await run('members', 'APlayer', { filter: 'Health' })).hits[0].signature).toBe(
      'int APlayer::Health'
    )
    expect((await run('members', 'APlayer', { filter: 'Jump' })).hits).toEqual([])
    expect(
      (await run('members', 'APlayer', { filter: 'Jump', inherited: true })).hits
    ).toMatchObject([
      { name: 'Jump', owner: 'ABase', signature: 'void ABase::Jump(float Height = 0)' }
    ])
    expect((await run('members', 'Global', { filter: 'Spawn' })).hits[0].signature).toBe(
      'AActor SpawnActor()'
    )
    expect((await run('hierarchy', 'APlayer')).hits).toMatchObject([
      { name: 'APlayer' },
      { name: 'ABase' },
      { name: 'AMissing', missing: true }
    ])
    expect(connect).toHaveBeenCalledOnce()
    reply(frame)
    expect((await tool.execute('status', { action: 'status' })).details).toMatchObject({
      connected: false
    })
    reply(finished)
    await expect(run('type', 'APlayer')).rejects.toThrow('27099')
    expect(connect).toHaveBeenCalledTimes(3)
  })

  it('expires snapshots, stops at cycles and rejects malformed frames', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10000)
    try {
      reply(databaseFrame({ A: { supertype: 'B' }, B: { supertype: 'A' } }), finished)
      await tool.execute('status', { action: 'status' })
      expect(await run('hierarchy', 'A', { limit: 1 })).toMatchObject({ total: 2, truncated: true })
      now.mockReturnValue(26000)
      reply(Buffer.from([255, 255, 255, 255, 2]))
      await expect(run('type', 'A')).rejects.toThrow('27099')
      expect(connect).toHaveBeenCalledTimes(2)
    } finally {
      now.mockRestore()
    }
  })
})
