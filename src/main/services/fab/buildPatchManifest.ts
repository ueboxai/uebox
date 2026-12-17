/**
 * Epic BuildPatch 清单（`.manifest`）解析。
 *
 * Fab 的 UE 格式素材不是一个 zip：download-info 回的是一份二进制清单，
 * 文件内容被切成约 1 MB 的块（chunk）放在 CDN 上，清单记着每个文件由哪些块的哪一段拼成。
 * 启动器、legendary 都是这么下的，这里只实现下载需要的那部分：
 *
 *   头（明文）→ zlib 压缩的正文 → Meta / ChunkDataList / FileManifestList 三段。
 *
 * 每段开头都写了自己的字节数，读完已知字段就按这个长度跳到段尾 —— 新版本往段尾加字段时
 * 旧代码照样能读。块的下载地址由 `chunkPath` 按清单的 feature level 拼出来。
 *
 * JSON 版清单（很老的格式）不支持，遇到就报错。
 */
import { inflateSync } from 'zlib'
import { createHash } from 'crypto'

const MANIFEST_MAGIC = 0x44bec00c

export interface ChunkInfo {
  /** 32 位十六进制大写，四个 u32 依次拼接 */
  guid: string
  /** 滚动哈希，16 位十六进制大写 */
  hash: string
  groupNum: number
  /** 块解压后的大小 */
  windowSize: number
  /** 块文件在 CDN 上的大小 */
  fileSize: number
}

export interface ChunkPart {
  guid: string
  /** 在块（解压后）里的起点 */
  offset: number
  size: number
}

export interface FileEntry {
  /** 清单里的相对路径，正斜杠 */
  filename: string
  /** 20 字节 SHA1，十六进制小写 */
  sha1: string
  parts: ChunkPart[]
  size: number
}

export interface BuildPatchManifest {
  featureLevel: number
  appName: string
  buildVersion: string
  chunks: Map<string, ChunkInfo>
  files: FileEntry[]
}

class Reader {
  pos = 0
  private readonly buf: Buffer
  constructor(buf: Buffer) {
    this.buf = buf
  }
  u8(): number {
    const v = this.buf.readUInt8(this.pos)
    this.pos += 1
    return v
  }
  u32(): number {
    const v = this.buf.readUInt32LE(this.pos)
    this.pos += 4
    return v
  }
  i32(): number {
    const v = this.buf.readInt32LE(this.pos)
    this.pos += 4
    return v
  }
  u64(): bigint {
    const v = this.buf.readBigUInt64LE(this.pos)
    this.pos += 8
    return v
  }
  i64(): number {
    const v = Number(this.buf.readBigInt64LE(this.pos))
    this.pos += 8
    return v
  }
  bytes(n: number): Buffer {
    const v = this.buf.subarray(this.pos, this.pos + n)
    if (v.length !== n) throw new Error('清单数据不完整')
    this.pos += n
    return v
  }
  guid(): string {
    let s = ''
    for (let i = 0; i < 4; i++) s += this.u32().toString(16).toUpperCase().padStart(8, '0')
    return s
  }
  /** UE 的 FString：长度为负是 UTF-16LE，为正是单字节；都带结尾的 \0 */
  fstring(): string {
    const len = this.i32()
    if (len === 0) return ''
    if (len < 0) {
      const raw = this.bytes(-len * 2)
      return raw.subarray(0, raw.length - 2).toString('utf16le')
    }
    const raw = this.bytes(len)
    return raw.subarray(0, raw.length - 1).toString('latin1')
  }
  stringArray(): string[] {
    const n = this.u32()
    const out: string[] = []
    for (let i = 0; i < n; i++) out.push(this.fstring())
    return out
  }
}

export function parseBuildPatchManifest(data: Buffer): BuildPatchManifest {
  if (data.length > 0 && data[0] === 0x7b) throw new Error('不支持 JSON 格式的旧版清单')
  const head = new Reader(data)
  if (head.u32() !== MANIFEST_MAGIC) throw new Error('不是 BuildPatch 清单')
  const headerSize = head.u32()
  const sizeUncompressed = head.u32()
  const sizeCompressed = head.u32()
  const sha1 = head.bytes(20).toString('hex')
  const storedAs = head.u8()

  let body = data.subarray(headerSize, headerSize + sizeCompressed)
  if (storedAs & 0x1) body = inflateSync(body)
  else if (storedAs & 0x2) throw new Error('清单是加密的，无法读取')
  if (body.length !== sizeUncompressed) throw new Error('清单解压后的大小不对')
  if (createHash('sha1').update(body).digest('hex') !== sha1) throw new Error('清单校验失败')

  const r = new Reader(body)

  // Meta
  const metaStart = r.pos
  const metaSize = r.u32()
  r.u8() // data version
  const featureLevel = r.u32()
  r.u8() // is file data
  r.u32() // app id
  const appName = r.fstring()
  const buildVersion = r.fstring()
  r.pos = metaStart + metaSize

  // ChunkDataList：每个字段是一整列，先所有块的 guid，再所有块的 hash……
  const cdlStart = r.pos
  const cdlSize = r.u32()
  r.u8()
  const chunkCount = r.u32()
  const guids: string[] = []
  for (let i = 0; i < chunkCount; i++) guids.push(r.guid())
  const hashes: string[] = []
  for (let i = 0; i < chunkCount; i++)
    hashes.push(r.u64().toString(16).toUpperCase().padStart(16, '0'))
  r.pos += 20 * chunkCount // sha1
  const groups: number[] = []
  for (let i = 0; i < chunkCount; i++) groups.push(r.u8())
  const windows: number[] = []
  for (let i = 0; i < chunkCount; i++) windows.push(r.u32())
  const chunks = new Map<string, ChunkInfo>()
  for (let i = 0; i < chunkCount; i++) {
    chunks.set(guids[i], {
      guid: guids[i],
      hash: hashes[i],
      groupNum: groups[i],
      windowSize: windows[i],
      fileSize: r.i64()
    })
  }
  r.pos = cdlStart + cdlSize

  // FileManifestList：同样按列存
  r.u32() // size
  r.u8() // version
  const fileCount = r.u32()
  const names: string[] = []
  for (let i = 0; i < fileCount; i++) names.push(r.fstring())
  for (let i = 0; i < fileCount; i++) r.fstring() // symlink target
  const shas: string[] = []
  for (let i = 0; i < fileCount; i++) shas.push(r.bytes(20).toString('hex'))
  r.pos += fileCount // flags
  for (let i = 0; i < fileCount; i++) r.stringArray() // install tags
  const files: FileEntry[] = []
  for (let i = 0; i < fileCount; i++) {
    const partCount = r.u32()
    const parts: ChunkPart[] = []
    let size = 0
    for (let p = 0; p < partCount; p++) {
      const partStart = r.pos
      const partSize = r.u32()
      const guid = r.guid()
      const offset = r.u32()
      const length = r.u32()
      r.pos = partStart + partSize
      parts.push({ guid, offset, size: length })
      size += length
    }
    files.push({ filename: names[i].replace(/\\/g, '/'), sha1: shas[i], parts, size })
  }

  return { featureLevel, appName, buildVersion, chunks, files }
}

function chunkDir(featureLevel: number): string {
  if (featureLevel >= 15) return 'ChunksV4'
  if (featureLevel >= 6) return 'ChunksV3'
  if (featureLevel >= 3) return 'ChunksV2'
  return 'Chunks'
}

/** 块相对 CloudDir 的路径 */
export function chunkPath(featureLevel: number, chunk: ChunkInfo): string {
  const group = String(chunk.groupNum).padStart(2, '0')
  return `${chunkDir(featureLevel)}/${group}/${chunk.hash}_${chunk.guid}.chunk`
}

const CHUNK_MAGIC = 0xb1fe3aa2

/** 块文件 → 解压后的数据 */
export function decodeChunk(data: Buffer): Buffer {
  const r = new Reader(data)
  if (r.u32() !== CHUNK_MAGIC) throw new Error('块文件头不对')
  r.u32() // header version
  const headerSize = r.u32()
  const compressedSize = r.u32()
  r.pos += 16 + 8 // guid + rolling hash
  const storedAs = r.u8()
  const payload = data.subarray(headerSize, headerSize + compressedSize)
  if (storedAs & 0x2) throw new Error('块是加密的，无法读取')
  return storedAs & 0x1 ? inflateSync(payload) : payload
}
