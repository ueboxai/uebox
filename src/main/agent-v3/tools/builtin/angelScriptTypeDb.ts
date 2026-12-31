import { createConnection } from 'node:net'
import { z } from 'zod'
import { angelScriptEditor, EditorError } from './angelScriptEditor'

const action = z.enum(['type', 'members', 'hierarchy', 'status'])
const term = z.string().trim().min(1).max(160)
export const angelScriptInput = z.strictObject({
  action,
  query: term.optional().describe('除 status 外必填，类型名区分大小写。查全局函数用 Global'),
  filter: term.optional().describe('仅 members 必填，按成员名或签名筛选，例如 Location'),
  inherited: z.boolean().optional().describe('仅 members 可选，包含父类成员'),
  limit: z.number().int().min(1).max(30).optional()
})
type AngelScriptInput = z.infer<typeof angelScriptInput>

const methodFlags = {
  callable: z.boolean().optional(),
  protected: z.boolean().optional(),
  defaultsonly: z.boolean().optional(),
  outputTypeIndex: z.number().int().optional()
}
const hit = z.object({
  name: z.string(),
  kind: z.string(),
  owner: z.string().optional(),
  ownerKind: z.enum(['type', 'namespace', 'global']).optional(),
  ...methodFlags,
  signature: z.string().optional(),
  memberCount: z.number().optional(),
  superType: z.string().optional(),
  missing: z.boolean().optional()
})
export const angelScriptResult = z.object({
  action,
  query: z.string().optional(),
  filter: z.string().optional(),
  source: z.literal('angelscript/typedb'),
  outcome: z.enum(['ok', 'type_not_found', 'no_match', 'incomplete_hierarchy']).optional(),
  missingType: z.string().optional(),
  connected: z.boolean().optional(),
  port: z.number().int().optional(),
  failure: z.enum(['editor_unavailable', 'protocol_error', 'connection_failed']).optional(),
  message: z.string().optional(),
  types: z.number().optional(),
  total: z.number(),
  truncated: z.boolean(),
  hits: z.array(hit)
})
export type AngelScriptResult = z.infer<typeof angelScriptResult>

type Database = Map<string, unknown>
type Hit = AngelScriptResult['hits'][number]

// Hazelight 调试协议：请求的长度包含消息编号，回复的长度只计算正文。
// 这里只发 RequestDebugDatabase，并在 DebugDatabaseFinished 时关闭连接。
const requestTypes = Buffer.from([1, 0, 0, 0, 1])
const databasePage = 2
const databaseEnd = 26

class ProtocolError extends Error {
  constructor() {
    super(
      'AngelScript TypeDB 数据格式异常，可能与当前插件版本不兼容，请核对协议并查阅 Script/ 源码。'
    )
  }
}

async function loadDatabase(port: number, signal: AbortSignal): Promise<Database> {
  const deadline = AbortSignal.timeout(30_000)
  const socket = createConnection({
    host: '127.0.0.1',
    port,
    signal: AbortSignal.any([signal, deadline])
  })
  const packets = socket[Symbol.asyncIterator]()
  let unread: Buffer = Buffer.alloc(0)
  let budget = 64 * 1024 * 1024
  // TCP 分段与报文边界无关。按需取出字节，保留同一分段中下一帧的数据。
  async function take(bytes: number): Promise<Buffer> {
    if (bytes < 0 || bytes > budget) throw new ProtocolError()
    budget -= bytes
    const result = Buffer.alloc(bytes)
    let written = 0
    while (written < bytes) {
      if (!unread.length) {
        const next = await packets.next()
        if (next.done || !Buffer.isBuffer(next.value)) throw new Error('Incomplete TypeDB frame')
        unread = next.value
      }
      const used = unread.copy(result, written)
      written += used
      unread = unread.subarray(used)
    }
    return result
  }

  const records: Database = new Map()
  try {
    socket.write(requestTypes)
    for (;;) {
      const header = await take(5)
      const body = await take(header.readInt32LE())
      switch (header[4]) {
        case databasePage:
          for (const [name, data] of decodePage(body)) records.set(name, data)
          break
        case databaseEnd:
          if (!records.size) throw new ProtocolError()
          return records
      }
    }
  } finally {
    socket.destroy()
  }
}

// 每个数据页是 UE 序列化的一个 FString，长度包含末尾的空字符。
function decodePage(body: Buffer): [string, unknown][] {
  if (body.length < 4) throw new ProtocolError()
  const count = body.readInt32LE()
  const wide = count < 0
  const width = wide ? 2 : 1
  if (
    !count ||
    Math.abs(count) * width !== body.length - 4 ||
    body.readUIntLE(body.length - width, width) !== 0
  ) {
    throw new ProtocolError()
  }
  let page: unknown
  try {
    page = JSON.parse(body.toString(wide ? 'utf16le' : 'utf8', 4, body.length - width))
  } catch {
    throw new ProtocolError()
  }
  if (!page || typeof page !== 'object' || Array.isArray(page)) throw new ProtocolError()
  return Object.entries(page)
}

// 只保留最近一个完整快照，工程、PID 和端口均一致时才可命中。
let cached: { key: string; db: Database; expires: number } | undefined
type Download = { promise: Promise<Database>; controller: AbortController; readers: number }
const downloads = new Map<string, Download>()
async function database(
  key: string,
  port: number,
  refresh: boolean,
  signal?: AbortSignal
): Promise<Database> {
  if (!refresh && cached?.key === key && Date.now() < cached.expires) return cached.db
  let request = downloads.get(key)
  if (refresh || !request) {
    if (cached?.key === key) cached = undefined
    const controller = new AbortController()
    request = { promise: loadDatabase(port, controller.signal), controller, readers: 0 }
    downloads.set(key, request)
  }
  // 同一快照的读者独立取消。最后一个读者退出时才关闭连接。
  request.readers++
  const cancel = (): void => {
    if (--request.readers > 0) return
    if (downloads.get(key) === request) downloads.delete(key)
    request.controller.abort()
  }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const db = await request.promise
    if (downloads.get(key) === request) cached = { key, db, expires: Date.now() + 15000 }
    signal?.throwIfAborted()
    return db
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (downloads.get(key) === request) downloads.delete(key)
  }
}

// 仅解析查询涉及的记录。方法用数组保留重载，同时接受按名称组织的记录。
const declaration = z.object({
  ...methodFlags,
  name: z.string().optional(),
  return: z.string().default('void'),
  const: z.boolean().optional(),
  args: z
    .array(
      z.object({
        type: z.string(),
        name: z.string().nullish(),
        default: z.union([z.string(), z.number(), z.boolean()]).nullish()
      })
    )
    .nullish()
})
const typeInfo = z.object({
  inherits: z.string().nullish(),
  supertype: z.string().nullish(),
  isEnum: z.boolean().optional(),
  isStruct: z.boolean().optional(),
  methods: z.union([z.array(declaration), z.record(z.string(), declaration)]).nullish(),
  properties: z
    .record(
      z.string(),
      z.union([z.tuple([z.string()]).rest(z.unknown()), z.string(), z.object({ type: z.string() })])
    )
    .nullish()
})

type TypeInfo = z.infer<typeof typeInfo>
function readInfo(db: Database, key: string): TypeInfo | undefined {
  if (!db.has(key)) return
  const parsed = typeInfo.safeParse(db.get(key))
  if (!parsed.success) throw new ProtocolError()
  return parsed.data
}

function members(owner: string, ownerKind: NonNullable<Hit['ownerKind']>, info: TypeInfo): Hit[] {
  const scope = ownerKind === 'global' ? '' : owner + '::'
  const fields: Hit[] = Object.entries(info.properties ?? {}).map(([name, prop]) => {
    const type = Array.isArray(prop) ? prop[0] : typeof prop === 'string' ? prop : prop.type
    return { name, owner, ownerKind, kind: 'property', signature: type + ' ' + scope + name }
  })
  const functions: Hit[] = Object.entries<z.infer<typeof declaration>>(info.methods ?? {}).map(
    ([key, fn]) => {
      const { name: declaredName, args, return: returnType, const: isConst, ...flags } = fn
      if (!declaredName && Array.isArray(info.methods)) throw new ProtocolError()
      const name = declaredName || key
      const parameters = (args ?? []).map((arg) => {
        const label = [arg.type, arg.name].filter(Boolean).join(' ')
        return arg.default == null ? label : [label, String(arg.default)].join(' = ')
      })
      const call = scope + name + '(' + parameters.join(', ') + ')'
      const signature = [returnType, call, isConst && 'const'].filter(Boolean).join(' ')
      return { name, owner, ownerKind, kind: 'function', signature, ...flags }
    }
  )
  return functions.concat(fields)
}

type Lookup = Pick<AngelScriptResult, 'hits' | 'outcome' | 'missingType'>

function lookup(db: Database, name: string, args: AngelScriptInput): Lookup {
  const hits: Hit[] = []
  const global = name === 'Global'
  let info = global ? undefined : readInfo(db, name)
  // 只有原始查询可以命中命名空间，沿父类查找时只接受类型记录。
  let namespace =
    args.action === 'members' || !info ? readInfo(db, global ? '__' : '__' + name) : undefined
  // 枚举在 TypeDB 里也带 __ 前缀，官方客户端按类型处理。
  if (!info && namespace?.isEnum) {
    info = namespace
    namespace = undefined
  }
  if (args.action === 'hierarchy') namespace = undefined
  const record = info ?? namespace
  if (!record) return { hits, outcome: 'type_not_found', missingType: name }
  if (args.action === 'type') {
    const kind = !info ? 'namespace' : info.isEnum ? 'enum' : info.isStruct ? 'struct' : 'type'
    const memberCount =
      Object.keys(record.methods ?? {}).length + Object.keys(record.properties ?? {}).length
    const superType = info?.inherits || info?.supertype || undefined
    return { hits: [{ name, kind, memberCount, superType }], outcome: 'ok' }
  }

  const term = args.filter?.toLowerCase() ?? ''
  const collect = (owner: string, kind: NonNullable<Hit['ownerKind']>, record: TypeInfo): void => {
    for (const entry of members(owner, kind, record)) {
      if (entry.signature?.toLowerCase().includes(term)) hits.push(entry)
    }
  }
  if (namespace) collect(name, global ? 'global' : 'namespace', namespace)
  const visited = new Set<string>()
  while (info) {
    if (visited.has(name)) return { hits, outcome: 'incomplete_hierarchy' }
    visited.add(name)
    // supertype 表达类型关系，不提供可继承成员。
    let parent: string | null | undefined
    if (args.action === 'members') {
      collect(name, 'type', info)
      parent = args.inherited ? info.inherits : undefined
    } else {
      parent = info.inherits || info.supertype || undefined
      hits.push({ name, kind: 'type', superType: parent })
    }
    if (!parent) break
    name = parent
    info = readInfo(db, name)
    if (!info) {
      if (args.action === 'hierarchy') hits.push({ name, kind: 'type', missing: true })
      return { hits, outcome: 'incomplete_hierarchy', missingType: name }
    }
  }
  return { hits, outcome: hits.length ? 'ok' : 'no_match' }
}

export async function queryTypeDb(
  args: AngelScriptInput,
  signal?: AbortSignal
): Promise<AngelScriptResult> {
  const { action, query, filter, limit = 10 } = args
  signal?.throwIfAborted()
  if (action !== 'status' && !query) throw new Error('请用 query 指定类型名。')
  if (action === 'members' && !filter) throw new Error('members 需要 filter，例如 Location。')
  if (action !== 'members' && (filter || args.inherited !== undefined))
    throw new Error('只有 members 支持 filter 和 inherited。')
  const result = {
    source: 'angelscript/typedb' as const,
    action,
    query,
    filter,
    hits: [],
    total: 0,
    truncated: false
  }
  let port: number | undefined
  try {
    const editor = await angelScriptEditor(action === 'status')
    port = editor.port
    signal?.throwIfAborted()
    const db = await database(editor.key, port, action === 'status', signal)
    if (!query || action === 'status') return { ...result, port, connected: true, types: db.size }
    const { hits, outcome, missingType } = lookup(db, query, args)
    return {
      ...result,
      port,
      outcome,
      missingType,
      hits: hits.slice(0, limit),
      total: hits.length,
      truncated: hits.length > limit
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (action === 'status') cached = undefined
    const failure =
      error instanceof ProtocolError
        ? 'protocol_error'
        : port
          ? 'connection_failed'
          : 'editor_unavailable'
    const message =
      error instanceof EditorError || error instanceof ProtocolError
        ? error.message
        : port
          ? `未取得本机 127.0.0.1:${port} 的 AngelScript TypeDB，请检查调试服务或重试。`
          : '无法核对 UE 编辑器进程和工程，请检查本机进程查询权限。'
    if (action === 'status') return { ...result, port, connected: false, failure, message }
    throw new Error(message)
  }
}
