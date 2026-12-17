/**
 * 按 BuildPatch 清单把文件下到本地目录。
 *
 * 逐个文件写：每个文件先写成同目录下的 `.fabpart`，边写边算 SHA1，对上清单才改名成正式文件。
 * 中途断了、按了停止，留下的只有 `.fabpart`，正式文件要么完整要么不存在。
 *
 * 已经存在且 SHA1 对得上的文件直接跳过 —— 断了重下只补缺的，不重复下几百 MB。
 * 存在但内容不同的文件交给调用方决定（`conflicts`），这里不覆盖。
 *
 * 块按首次使用的顺序预取，最多同时攥着 `AHEAD` 个；一个块被用完（所有引用它的文件段都写了）
 * 就扔掉。清单里文件和块基本是顺着排的，所以内存只占几十 MB。
 */
import { createHash } from 'crypto'
import { createReadStream, promises as fs } from 'fs'
import path from 'path'

import {
  chunkPath,
  decodeChunk,
  type BuildPatchManifest,
  type FileEntry
} from './buildPatchManifest'

const AHEAD = 16
const CHUNK_TIMEOUT_MS = 60_000
const CHUNK_ATTEMPTS = 3

export interface BuildPatchProgress {
  doneBytes: number
  totalBytes: number
  doneFiles: number
  totalFiles: number
}

export interface BuildPatchPlan {
  /** 要下的文件 */
  pending: FileEntry[]
  /** 已经在且内容一致，跳过 */
  unchanged: FileEntry[]
  /** 已经在但内容不同 */
  conflicts: FileEntry[]
}

/** 清单里的路径不许跳出目标目录 */
export function resolveInside(root: string, relative: string): string {
  const target = path.resolve(root, relative)
  const rel = path.relative(path.resolve(root), target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel))
    throw new Error(`清单里的路径越界：${relative}`)
  return target
}

export async function fileSha1(file: string): Promise<string> {
  const hash = createHash('sha1')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

export async function planBuildPatch(
  manifest: BuildPatchManifest,
  root: string,
  files: FileEntry[] = manifest.files
): Promise<BuildPatchPlan> {
  const plan: BuildPatchPlan = { pending: [], unchanged: [], conflicts: [] }
  for (const file of files) {
    const target = resolveInside(root, file.filename)
    const stat = await fs.stat(target).catch(() => null)
    if (!stat) plan.pending.push(file)
    else if (stat.size === file.size && (await fileSha1(target)) === file.sha1)
      plan.unchanged.push(file)
    else plan.conflicts.push(file)
  }
  return plan
}

async function fetchChunk(
  bases: string[],
  rel: string,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch
): Promise<Buffer> {
  let lastError: unknown
  for (let attempt = 0; attempt < CHUNK_ATTEMPTS; attempt++) {
    const base = bases[attempt % bases.length]
    try {
      const timeout = AbortSignal.timeout(CHUNK_TIMEOUT_MS)
      const res = await fetchImpl(`${base}/${rel}`, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return decodeChunk(Buffer.from(await res.arrayBuffer()))
    } catch (error) {
      if (signal?.aborted) throw error
      lastError = error
    }
  }
  throw new Error(`块 ${rel} 下载失败：${(lastError as Error)?.message ?? lastError}`)
}

export async function downloadBuildPatch(options: {
  manifest: BuildPatchManifest
  baseUrls: string[]
  root: string
  files: FileEntry[]
  signal?: AbortSignal
  onProgress?: (p: BuildPatchProgress) => void
  fetchImpl?: typeof fetch
}): Promise<void> {
  const { manifest, baseUrls, root, files, signal, onProgress } = options
  const fetchImpl = options.fetchImpl ?? fetch
  if (!baseUrls.length) throw new Error('下载信息里没有分发地址')
  const bases = baseUrls.map((u) => u.replace(/\/+$/, ''))

  const refs = new Map<string, number>()
  const order: string[] = []
  for (const file of files) {
    for (const part of file.parts) {
      if (!refs.has(part.guid)) order.push(part.guid)
      refs.set(part.guid, (refs.get(part.guid) ?? 0) + 1)
    }
  }
  const cache = new Map<string, Promise<Buffer>>()
  let next = 0
  const load = (guid: string): Promise<Buffer> => {
    const chunk = manifest.chunks.get(guid)
    if (!chunk) throw new Error(`清单里找不到块 ${guid}`)
    const pending = fetchChunk(bases, chunkPath(manifest.featureLevel, chunk), signal, fetchImpl)
    // 预取的块可能在被用到之前就失败；先挂个空 catch，免得成了未处理的 rejection
    pending.catch(() => undefined)
    cache.set(guid, pending)
    return pending
  }
  const prefetch = (): void => {
    while (next < order.length && cache.size < AHEAD) {
      const guid = order[next++]
      if (!cache.has(guid) && (refs.get(guid) ?? 0) > 0) load(guid)
    }
  }

  const progress: BuildPatchProgress = {
    doneBytes: 0,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
    doneFiles: 0,
    totalFiles: files.length
  }

  for (const file of files) {
    signal?.throwIfAborted()
    const target = resolveInside(root, file.filename)
    const partial = `${target}.fabpart`
    await fs.mkdir(path.dirname(target), { recursive: true })
    const handle = await fs.open(partial, 'w')
    const hash = createHash('sha1')
    try {
      for (const part of file.parts) {
        prefetch()
        const data = await (cache.get(part.guid) ?? load(part.guid))
        const slice = data.subarray(part.offset, part.offset + part.size)
        if (slice.length !== part.size) throw new Error(`块 ${part.guid} 比清单记的短`)
        await handle.write(slice)
        hash.update(slice)
        const left = (refs.get(part.guid) ?? 1) - 1
        refs.set(part.guid, left)
        if (left <= 0) cache.delete(part.guid)
        progress.doneBytes += part.size
      }
    } finally {
      await handle.close()
    }
    if (hash.digest('hex') !== file.sha1) {
      await fs.rm(partial, { force: true })
      throw new Error(`${file.filename} 校验不通过`)
    }
    await fs.rename(partial, target)
    progress.doneFiles++
    onProgress?.({ ...progress })
  }
}

/** 直链文件（FBX、附加文件这类）流式写盘 */
export async function downloadDirectFile(options: {
  url: string
  target: string
  signal?: AbortSignal
  onProgress?: (doneBytes: number) => void
  fetchImpl?: typeof fetch
}): Promise<number> {
  const { url, target, signal, onProgress } = options
  const fetchImpl = options.fetchImpl ?? fetch
  const res = await fetchImpl(url, { signal })
  if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`)
  await fs.mkdir(path.dirname(target), { recursive: true })
  const partial = `${target}.fabpart`
  const handle = await fs.open(partial, 'w')
  let done = 0
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      await handle.write(chunk)
      done += chunk.length
      onProgress?.(done)
    }
  } finally {
    await handle.close()
  }
  await fs.rename(partial, target)
  return done
}
