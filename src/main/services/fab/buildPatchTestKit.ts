/**
 * 测试用：按 BuildPatch 的二进制格式造清单和块。只给 *.test.ts 用。
 */
import { createHash } from 'crypto'
import { deflateSync } from 'zlib'

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n >>> 0)
  return b
}
function u8(n: number): Buffer {
  return Buffer.from([n])
}
function fstring(s: string): Buffer {
  if (!s) return u32(0)
  return Buffer.concat([u32(s.length + 1), Buffer.from(s, 'latin1'), u8(0)])
}
function guidBytes(guid: string): Buffer {
  return Buffer.concat([0, 1, 2, 3].map((i) => u32(parseInt(guid.slice(i * 8, i * 8 + 8), 16))))
}
function section(content: Buffer): Buffer {
  return Buffer.concat([u32(content.length + 4), content])
}

export interface TestChunk {
  guid: string
  hash: bigint
  data: Buffer
}

export interface TestFile {
  filename: string
  content: Buffer
  parts: { guid: string; offset: number; size: number }[]
}

export function encodeManifest(chunks: TestChunk[], files: TestFile[], featureLevel = 21): Buffer {
  const meta = section(
    Buffer.concat([u8(0), u32(featureLevel), u8(0), u32(0), fstring('TestApp'), fstring('1.0')])
  )
  const hashes = chunks.map((c) => {
    const b = Buffer.alloc(8)
    b.writeBigUInt64LE(c.hash)
    return b
  })
  const sizes = chunks.map((c) => {
    const b = Buffer.alloc(8)
    b.writeBigInt64LE(BigInt(c.data.length))
    return b
  })
  const cdl = section(
    Buffer.concat([
      u8(0),
      u32(chunks.length),
      ...chunks.map((c) => guidBytes(c.guid)),
      ...hashes,
      ...chunks.map(() => Buffer.alloc(20)),
      ...chunks.map(() => u8(7)),
      ...chunks.map((c) => u32(c.data.length)),
      ...sizes
    ])
  )
  const fml = section(
    Buffer.concat([
      u8(0),
      u32(files.length),
      ...files.map((f) => fstring(f.filename)),
      ...files.map(() => fstring('')),
      ...files.map((f) => createHash('sha1').update(f.content).digest()),
      ...files.map(() => u8(0)),
      ...files.map(() => u32(0)),
      ...files.map((f) =>
        Buffer.concat([
          u32(f.parts.length),
          ...f.parts.map((p) =>
            Buffer.concat([u32(28), guidBytes(p.guid), u32(p.offset), u32(p.size)])
          )
        ])
      )
    ])
  )
  const body = Buffer.concat([meta, cdl, fml])
  const compressed = deflateSync(body)
  const header = Buffer.concat([
    u32(0x44bec00c),
    u32(41),
    u32(body.length),
    u32(compressed.length),
    createHash('sha1').update(body).digest(),
    u8(1),
    u32(21)
  ])
  return Buffer.concat([header, compressed])
}

export function encodeChunk(chunk: TestChunk): Buffer {
  const payload = deflateSync(chunk.data)
  const headerSize = 41
  const hash = Buffer.alloc(8)
  hash.writeBigUInt64LE(chunk.hash)
  return Buffer.concat([
    u32(0xb1fe3aa2),
    u32(1),
    u32(headerSize),
    u32(payload.length),
    guidBytes(chunk.guid),
    hash,
    u8(1),
    payload
  ])
}
