import type { AssetFacts } from '../../../shared/assetDiscovery'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { stat, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { analyzeFromFile } from '../../utils/uasset-reader-new'
import { thumbnailFilenameOf } from './vaultThumbnailRefs'
import sharp from 'sharp'

interface ObjectData {
  ObjectPath: string
  ObjectClassName: string
  Tags: Array<{ Key: string; Value: string }>
}
interface PackageData {
  assetRegistryData?: { data: ObjectData[] }
  thumbnails?: {
    Index?: Array<{ ObjectPathWithoutPackageName?: string }>
    Thumbnails?: Array<{ ImageData?: Uint8Array }>
  }
}
export interface IndexFile {
  id: number
  assetKey: string
  filePath: string | null
  originPath: string | null
  imgLocalPath: string | null
  customPoster: string | null
  assetName: string
  version: number
  priority: number
}
export interface FileEvidence {
  facts: AssetFacts
  image?: Uint8Array
  hash?: string
}
export function measurePackage(pkg: PackageData, name: string): AssetFacts {
  const entries = pkg.assetRegistryData?.data ?? []
  const entry =
    entries.find((o) => o.ObjectPath?.toLowerCase() === name.toLowerCase()) ??
    (entries.length === 1 ? entries[0] : undefined)
  if (!entry) return {}
  const tags = Object.fromEntries(entry.Tags.map((t) => [t.Key, t.Value]))
  function numeric(key: string): number | undefined {
    const raw = tags[key]
    if (/^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) return Number(raw)
    return undefined
  }
  if (/(?:^|\.)Texture2D$/i.test(entry.ObjectClassName)) {
    const dims = /^(\d+)\s*x\s*(\d+)$/i.exec(tags.Dimensions ?? '')
    return dims ? { pixels: Math.max(+dims[1], +dims[2]) } : {}
  }
  if (!/(?:^|\.)StaticMesh$/i.test(entry.ObjectClassName)) return {}
  const dims = /^(\d+)[x×](\d+)[x×](\d+)$/i.exec(tags.ApproxSize?.trim())
  const [xCm, yCm, zCm] = dims
    ? dims.slice(1).map((s) => (+s > 0 && +s < 2147483648 ? +s : undefined))
    : []
  return {
    xCm,
    yCm,
    zCm,
    triangles: numeric('Triangles'),
    materials: numeric('Materials'),
    vertices: numeric('Vertices'),
    collisions: numeric('CollisionPrims'),
    lods: numeric('LODs'),
    nanite: /^(true|false)$/i.test(tags.NaniteEnabled)
      ? Number(/^true$/i.test(tags.NaniteEnabled))
      : undefined
  }
}
const raster = /\.(png|jpe?g|webp|bmp|gif|tiff?|avif)$/i
async function resolveFile(root: string, row: IndexFile): Promise<string | undefined> {
  for (const file of [row.filePath, row.originPath]) {
    if (!file || /^(?:[\\/]{2}|[a-z]+:\/\/)/i.test(file) || file.split(/[\\/]/).includes('..'))
      continue
    for (const path of isAbsolute(file)
      ? [file]
      : [resolve(root, file), resolve(root, 'assetData', file)]) {
      if ((await stat(path).catch(() => null))?.isFile()) return path
    }
  }
  return undefined
}
async function preview(input: Uint8Array | string): Promise<Buffer | undefined> {
  try {
    if (typeof input === 'string' && !raster.test(input)) return
    return await sharp(input, { limitInputPixels: 64000000 })
      .rotate()
      .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer()
  } catch {
    return undefined
  }
}
export async function measureFile(
  root: string,
  row: IndexFile,
  visual: boolean
): Promise<FileEvidence> {
  let facts: AssetFacts = {}
  let image: Buffer | undefined
  const path = await resolveFile(root, row)
  if (visual) {
    for (const field of [row.customPoster, row.imgLocalPath]) {
      const file = thumbnailFilenameOf(field)
      if (!file || basename(file) !== file || file.includes(':')) continue
      image = await preview(join(root, 'thumbnails', file))
      if (image) break
    }
  }
  if (path && /\.uasset$/i.test(path)) {
    const parsed = (await analyzeFromFile(path, {
      saveHexView: false,
      maxMetadataSize: 96 * 1024 * 1024
    })) as PackageData | Error
    if (!(parsed instanceof Error)) {
      const stem = basename(path, extname(path))
      const name = basename(row.assetName, extname(row.assetName))
      facts = measurePackage(parsed, name || stem)
      if (!image && visual) {
        const index =
          parsed.thumbnails?.Index?.findIndex(
            (i) => i.ObjectPathWithoutPackageName?.toLowerCase() === name.toLowerCase()
          ) ?? -1
        const thumbs = parsed.thumbnails?.Thumbnails
        const bytes = thumbs?.[index < 0 && thumbs.length === 1 ? 0 : index]?.ImageData
        if (bytes?.length) image = await preview(Buffer.from(bytes))
      }
    }
  } else if (path && raster.test(path)) {
    const meta = await sharp(path)
      .metadata()
      .catch(() => null)
    if (meta?.width && meta.height) facts.pixels = Math.max(meta.width, meta.height)
    if (visual && !image) image = await preview(path)
  }
  return {
    facts,
    image,
    hash: image ? createHash('sha256').update(image).digest('hex') : undefined
  }
}
/** 参考图先缩到和索引预览图一样大。编码器不收 2000 万像素以上的图，手机照片常常超过 */
export async function shrinkPicture(data: string): Promise<string> {
  const small = await preview(Buffer.from(data, 'base64'))
  if (!small) throw new Error('invalidImage')
  return small.toString('base64')
}
export async function localPicture(path: string): Promise<string> {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || !raster.test(path))
    throw new Error('invalidImage')
  const info = await stat(path)
  if (!info.isFile() || info.size > 12 * 1024 * 1024) throw new Error('invalidImage')
  return shrinkPicture((await readFile(path)).toString('base64'))
}
