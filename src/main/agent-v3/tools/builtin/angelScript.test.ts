/** @vitest-environment node */
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAngelScriptQueryTool } from './angelScript'
import { angelScriptResult, type AngelScriptResult } from './angelScriptTypeDb'

const connect = vi.hoisted(() => vi.fn())
const resolveEditor = vi.hoisted(() => vi.fn())
vi.mock('./angelScriptEditor', () => ({
  angelScriptEditor: resolveEditor,
  EditorError: class extends Error {}
}))
vi.mock('node:net', async (original) => ({
  ...(await original<typeof import('node:net')>()),
  createConnection: connect
}))

const tool = createAngelScriptQueryTool()
beforeEach(() => {
  connect.mockReset()
  resolveEditor.mockReset().mockResolvedValue({ key: 'default', port: 27099 })
})

async function run(action: string, query?: string, extra = {}): Promise<AngelScriptResult> {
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
    expect(resolveEditor).not.toHaveBeenCalled()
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
      connected: false,
      failure: 'protocol_error'
    })
  })

  it('reads fragmented frames, shares one snapshot and clears it after failed refresh', async () => {
    const frame = databaseFrame({
      APlayer: { inherits: 'ABase', properties: { Health: ['int', 'hp'] } },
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
    expect((await run('members', 'Global', { filter: 'Spawn' })).hits[0]).toMatchObject({
      ownerKind: 'global',
      signature: 'AActor SpawnActor()'
    })
    expect((await run('hierarchy', 'APlayer')).hits).toMatchObject([
      { name: 'APlayer' },
      { name: 'ABase' },
      { name: 'AMissing', missing: true }
    ])
    expect(connect).toHaveBeenCalledOnce()
    reply(frame)
    expect((await tool.execute('status', { action: 'status' })).details).toMatchObject({
      connected: false,
      failure: 'connection_failed'
    })
    reply(frame)
    await expect(run('type', 'APlayer')).rejects.toThrow('27099')
    expect(connect).toHaveBeenCalledTimes(3)
  })

  it('distinguishes type and namespace members without inflating the direct count', async () => {
    reply(
      databaseFrame({
        FLinearColor: { isStruct: true, properties: { R: ['float'] }, methods: { ToHex: {} } },
        __FLinearColor: { methods: [{ name: 'MakeFromHex', return: 'FLinearColor' }] },
        __Utility: { methods: { Test: {} } }
      }),
      finished
    )
    await run('status')
    expect((await run('type', 'FLinearColor')).hits).toMatchObject([
      { kind: 'struct', memberCount: 2 }
    ])
    const both = await run('members', 'FLinearColor', { filter: 'Hex' })
    expect(both.outcome).toBe('ok')
    expect(both.hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ownerKind: 'namespace',
          signature: 'FLinearColor FLinearColor::MakeFromHex()'
        }),
        expect.objectContaining({ ownerKind: 'type', signature: 'void FLinearColor::ToHex()' })
      ])
    )
    expect((await run('members', 'Utility', { filter: 'Test' })).hits[0].ownerKind).toBe(
      'namespace'
    )
  })

  it('treats prefixed enum records as types, not namespaces', async () => {
    reply(
      databaseFrame({
        __EProbe: { isEnum: true, properties: { First: ['EProbe'] } },
        __Utility: { methods: { Test: {} } }
      }),
      finished
    )
    await run('status')
    expect((await run('type', 'EProbe')).hits).toMatchObject([{ kind: 'enum', memberCount: 1 }])
    expect((await run('members', 'EProbe', { filter: 'First' })).hits).toMatchObject([
      { ownerKind: 'type', signature: 'EProbe EProbe::First' }
    ])
    expect((await run('hierarchy', 'EProbe')).outcome).toBe('ok')
    expect((await run('type', 'Utility')).hits[0].kind).toBe('namespace')
    expect((await run('hierarchy', 'Utility')).outcome).toBe('type_not_found')
  })

  it('uses supertype for type relationships but never to inherit members', async () => {
    reply(
      databaseFrame({
        Child: { supertype: 'Base' },
        Base: { methods: { Jump: {} } }
      }),
      finished
    )
    await run('status')
    expect((await run('hierarchy', 'Child')).hits.map((hit) => hit.name)).toEqual(['Child', 'Base'])
    expect(await run('members', 'Child', { filter: 'Jump', inherited: true })).toMatchObject({
      outcome: 'no_match',
      hits: []
    })
  })

  it('keeps partial matches without inheriting a parent namespace or masking missing types', async () => {
    reply(
      databaseFrame({
        Child: { inherits: 'Base' },
        Base: { inherits: 'Missing', methods: { Jump: {} } },
        __Base: { methods: { JumpStatic: {} } },
        __Missing: { methods: { JumpFake: {} } }
      }),
      finished
    )
    await run('status')
    const result = await run('members', 'Child', { filter: 'Jump', inherited: true })
    expect(result).toMatchObject({
      outcome: 'incomplete_hierarchy',
      missingType: 'Missing',
      hits: [{ owner: 'Base', ownerKind: 'type', name: 'Jump' }]
    })
    expect(await run('members', 'Child', { filter: 'Fake', inherited: true })).toMatchObject({
      outcome: 'incomplete_hierarchy',
      missingType: 'Missing',
      hits: []
    })
    expect((await run('hierarchy', 'Child')).hits.at(-1)).toMatchObject({
      name: 'Missing',
      missing: true
    })
    const missing = await tool.execute('unknown', {
      action: 'members',
      query: 'AScript',
      filter: 'Jump'
    })
    expect(angelScriptResult.parse(missing.details)).toMatchObject({
      outcome: 'type_not_found',
      hits: []
    })
    expect(missing.content[0]).toMatchObject({ text: expect.stringContaining('Script/') })
    expect(missing.content[0]).toMatchObject({
      text: expect.stringMatching(/grep_local_files.*read_local_file/)
    })
  })

  it('keeps call restrictions and the zero-based return type argument for each overload', async () => {
    const flags = { callable: false, protected: true, defaultsonly: true, outputTypeIndex: 0 }
    reply(
      databaseFrame({
        A: {
          methods: [
            { name: 'Find', ...flags, args: [{ type: 'UClass' }], return: 'UObject' },
            { name: 'Find', callable: true, protected: false, defaultsonly: false }
          ]
        }
      }),
      finished
    )
    await run('status')
    const result = await tool.execute('flags', { action: 'members', query: 'A', filter: 'Find' })
    expect(angelScriptResult.parse(result.details).hits).toMatchObject([
      flags,
      { callable: true, protected: false, defaultsonly: false }
    ])
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('不可直接调用') })
  })

  it('shares an expired download without cancelling other readers and retries after failure', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10000)
    try {
      reply(databaseFrame({ Old: {} }), finished)
      await run('status')
      now.mockReturnValue(26000)
      reply(databaseFrame({ A: {} }), finished)
      const controller = new AbortController()
      const first = tool.execute('first', { action: 'type', query: 'A' }, controller.signal)
      const second = run('type', 'A')
      controller.abort()
      await expect(first).rejects.toThrow()
      expect((await second).hits[0].name).toBe('A')
      expect(connect).toHaveBeenCalledTimes(2)
      now.mockReturnValue(42000)
      reply(finished)
      const failed = await Promise.allSettled([run('type', 'A'), run('type', 'A')])
      expect(failed.map((item) => item.status)).toEqual(['rejected', 'rejected'])
      expect(connect).toHaveBeenCalledTimes(3)
      reply(databaseFrame({ B: {} }), finished)
      expect((await run('type', 'B')).hits[0].name).toBe('B')
    } finally {
      now.mockRestore()
    }
  })

  it('expires snapshots, stops at cycles and rejects malformed frames', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10000)
    try {
      reply(databaseFrame({ A: { supertype: 'B' }, B: { supertype: 'A' } }), finished)
      await tool.execute('status', { action: 'status' })
      expect(await run('hierarchy', 'A', { limit: 1 })).toMatchObject({
        total: 2,
        truncated: true,
        outcome: 'incomplete_hierarchy'
      })
      now.mockReturnValue(26000)
      reply(Buffer.from([255, 255, 255, 255, 2]))
      await expect(run('type', 'A')).rejects.toThrow('格式异常')
      expect(connect).toHaveBeenCalledTimes(2)
    } finally {
      now.mockRestore()
    }
  })

  it('keeps two editors separate in flight, on a cache hit and after a restart on the same port', async () => {
    const first = { key: 'one/12/27099', port: 27099 }
    const second = { key: 'two/15/27110', port: 27110 }
    resolveEditor.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    reply(databaseFrame({ One: {} }), finished)
    reply(databaseFrame({ Two: {} }), finished)
    const results = await Promise.all([run('type', 'One'), run('type', 'Two')])
    expect(results.map((r) => r.hits[0].name)).toEqual(['One', 'Two'])
    expect(connect.mock.calls.map(([options]) => options.port)).toEqual([27099, 27110])
    resolveEditor.mockResolvedValue(second)
    await run('type', 'Two')
    expect(connect).toHaveBeenCalledTimes(2)
    resolveEditor.mockResolvedValue({ key: 'two/16/27110', port: 27110 })
    reply(databaseFrame({ New: {} }), finished)
    expect(await run('type', 'Two')).toMatchObject({ outcome: 'type_not_found', port: 27110 })
    expect(connect).toHaveBeenCalledTimes(3)
  })

  it('accepts optional and extra metadata without inventing flags, but reports incompatible records', async () => {
    reply(
      databaseFrame({
        Old: { methods: { Find: { return: 'int' } } },
        New: { future: true, methods: [{ name: 'Find', metadata: 42, callable: false }] },
        Bad: { methods: [{ name: 'Find', args: 'unknown' }] }
      }),
      finished
    )
    await run('status')
    const old = await run('members', 'Old', { filter: 'Find' })
    expect(old.hits[0]).not.toHaveProperty('callable')
    const modern = await run('members', 'New', { filter: 'Find' })
    expect(modern.hits[0].callable).toBe(false)
    expect(modern.hits[0]).not.toHaveProperty('metadata')
    await expect(run('members', 'Bad', { filter: 'Find' })).rejects.toThrow('格式异常')
    expect(connect).toHaveBeenCalledOnce()
  })

  it('reports malformed JSON without exposing payload and never falls back to stale data', async () => {
    const broken = databaseFrame({ A: {} })
    broken[9] = 0x21
    reply(broken, finished)
    expect(await run('status')).toMatchObject({
      connected: false,
      failure: 'protocol_error',
      message: expect.stringContaining('插件版本')
    })
    resolveEditor.mockRejectedValue(new Error('internal process details'))
    expect(await run('status')).toMatchObject({
      connected: false,
      failure: 'editor_unavailable',
      message: expect.not.stringContaining('internal')
    })
    expect(connect).toHaveBeenCalledOnce()
  })
})
