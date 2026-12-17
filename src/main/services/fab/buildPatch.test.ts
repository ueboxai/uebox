/** @vitest-environment node */
import { mkdtempSync, promises as fs, rmSync } from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'

import { chunkPath, decodeChunk, parseBuildPatchManifest } from './buildPatchManifest'
import { downloadBuildPatch, planBuildPatch, resolveInside } from './buildPatchDownload'
import { encodeChunk, encodeManifest, type TestChunk, type TestFile } from './buildPatchTestKit'

const G1 = '0000000A0000000B0000000C0000000D'
const G2 = '1111111122222222333333334444444F'

function fixture(): { chunks: TestChunk[]; files: TestFile[] } {
  const c1 = Buffer.from('AAAAABBBBB')
  const c2 = Buffer.from('CCCCCDDDDD')
  return {
    chunks: [
      { guid: G1, hash: 0x1234n, data: c1 },
      { guid: G2, hash: 0xabcdefn, data: c2 }
    ],
    files: [
      // 跨两个块
      {
        filename: 'Content/Pack/A.uasset',
        content: Buffer.from('BBBBBCCCCC'),
        parts: [
          { guid: G1, offset: 5, size: 5 },
          { guid: G2, offset: 0, size: 5 }
        ]
      },
      {
        filename: 'Content/Pack/Sub/B.uasset',
        content: Buffer.from('AAAAADDDDD'),
        parts: [
          { guid: G1, offset: 0, size: 5 },
          { guid: G2, offset: 5, size: 5 }
        ]
      }
    ]
  }
}

function fakeCdn(
  chunks: TestChunk[],
  featureLevel = 21
): { fetchImpl: typeof fetch; served: string[] } {
  const served: string[] = []
  const byPath = new Map(
    chunks.map((c) => [
      chunkPath(featureLevel, {
        guid: c.guid,
        hash: c.hash.toString(16).toUpperCase().padStart(16, '0'),
        groupNum: 7,
        windowSize: 0,
        fileSize: 0
      }),
      encodeChunk(c)
    ])
  )
  const fetchImpl = (async (url: string) => {
    const rel = String(url).replace(/^https:\/\/cdn\.test\/Cloud\//, '')
    served.push(rel)
    const body = byPath.get(rel)
    return body ? new Response(new Uint8Array(body)) : new Response('', { status: 404 })
  }) as unknown as typeof fetch
  return { fetchImpl, served }
}

let dirs: string[] = []
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'fab-bp-'))
  dirs.push(d)
  return d
}

describe('BuildPatch 清单', () => {
  it('解析出块和文件，路径按 feature level 拼', () => {
    const { chunks, files } = fixture()
    const m = parseBuildPatchManifest(encodeManifest(chunks, files))
    expect(m.featureLevel).toBe(21)
    expect(m.appName).toBe('TestApp')
    expect(m.files.map((f) => [f.filename, f.size])).toEqual([
      ['Content/Pack/A.uasset', 10],
      ['Content/Pack/Sub/B.uasset', 10]
    ])
    const c = m.chunks.get(G2)!
    expect(c.hash).toBe('0000000000ABCDEF')
    expect(chunkPath(m.featureLevel, c)).toBe(`ChunksV4/07/0000000000ABCDEF_${G2}.chunk`)
    expect(chunkPath(5, c)).toMatch(/^ChunksV2\//)
  })

  it('校验和不对的清单拒收', () => {
    const { chunks, files } = fixture()
    const buf = encodeManifest(chunks, files)
    buf[20] ^= 0xff
    expect(() => parseBuildPatchManifest(buf)).toThrow('清单校验失败')
  })

  it('块解压后还原原始数据', () => {
    const chunk = fixture().chunks[0]
    expect(decodeChunk(encodeChunk(chunk)).toString()).toBe('AAAAABBBBB')
  })
})

describe('按清单下载', () => {
  it('拼出文件、每个块只下一次', async () => {
    const { chunks, files } = fixture()
    const m = parseBuildPatchManifest(encodeManifest(chunks, files))
    const root = tmp()
    const { fetchImpl, served } = fakeCdn(chunks)
    const progress: number[] = []
    await downloadBuildPatch({
      manifest: m,
      baseUrls: ['https://cdn.test/Cloud/'],
      root,
      files: m.files,
      fetchImpl,
      onProgress: (p) => progress.push(p.doneFiles)
    })
    expect(await fs.readFile(path.join(root, 'Content/Pack/A.uasset'), 'utf8')).toBe('BBBBBCCCCC')
    expect(await fs.readFile(path.join(root, 'Content/Pack/Sub/B.uasset'), 'utf8')).toBe(
      'AAAAADDDDD'
    )
    expect(served).toHaveLength(2)
    expect(progress).toEqual([1, 2])
  })

  it('已有相同文件跳过，内容不同的记为冲突', async () => {
    const { chunks, files } = fixture()
    const m = parseBuildPatchManifest(encodeManifest(chunks, files))
    const root = tmp()
    await fs.mkdir(path.join(root, 'Content/Pack/Sub'), { recursive: true })
    await fs.writeFile(path.join(root, 'Content/Pack/A.uasset'), 'BBBBBCCCCC')
    await fs.writeFile(path.join(root, 'Content/Pack/Sub/B.uasset'), 'changed')
    const plan = await planBuildPatch(m, root)
    expect(plan.unchanged.map((f) => f.filename)).toEqual(['Content/Pack/A.uasset'])
    expect(plan.conflicts.map((f) => f.filename)).toEqual(['Content/Pack/Sub/B.uasset'])
    expect(plan.pending).toEqual([])
  })

  it('块内容对不上清单时不留下正式文件', async () => {
    const { chunks, files } = fixture()
    files[0].content = Buffer.from('XXXXXXXXXX')
    const m = parseBuildPatchManifest(encodeManifest(chunks, files))
    const root = tmp()
    const { fetchImpl } = fakeCdn(chunks)
    await expect(
      downloadBuildPatch({
        manifest: m,
        baseUrls: ['https://cdn.test/Cloud'],
        root,
        files: m.files,
        fetchImpl
      })
    ).rejects.toThrow('校验不通过')
    await expect(fs.stat(path.join(root, 'Content/Pack/A.uasset'))).rejects.toThrow()
    await expect(fs.stat(path.join(root, 'Content/Pack/A.uasset.fabpart'))).rejects.toThrow()
  })

  it('清单路径跳出目标目录时拒绝', () => {
    expect(() => resolveInside('C:/proj', '../evil.dll')).toThrow('越界')
    expect(() => resolveInside('C:/proj', 'C:/Windows/evil.dll')).toThrow('越界')
  })
})
