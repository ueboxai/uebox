/**
 * 随盒子发的 Unreal Canvas 扩展（`extension/` 下的 JSON），写盘前填上本机地址和令牌。
 *
 * 文件本身是 Canvas 的扩展格式，原样维护在 `extension/`，这里只做两处替换：
 * `@@ADDRESS@@` 换成对外 MCP 的地址（`http://127.0.0.1:<端口>`），
 * `@@TOKEN@@` 换成它的令牌。令牌写在用户自己的 Canvas 数据目录里，和写进
 * Claude Code 配置的那份是同一个，不进安装包。
 */

import manifest from './extension/extension.json'
import provider from './extension/schemas/providers/box.json'
import imageOut from './extension/schemas/media-out/image.json'
import videoOut from './extension/schemas/media-out/video.json'
import meshOut from './extension/schemas/media-out/mesh.json'
import imageService from './extension/schemas/services/image.json'
import videoService from './extension/schemas/services/video.json'
import meshService from './extension/schemas/services/mesh.json'

/** 扩展 id，也是它在 Canvas 插件目录里的文件夹名 */
export const CANVAS_EXTENSION_ID = manifest.id

const TEMPLATES: Record<string, unknown> = {
  'extension.json': manifest,
  'schemas/providers/box.json': provider,
  'schemas/media-out/image.json': imageOut,
  'schemas/media-out/video.json': videoOut,
  'schemas/media-out/mesh.json': meshOut,
  'schemas/services/image.json': imageService,
  'schemas/services/video.json': videoService,
  'schemas/services/mesh.json': meshService
}

export interface CanvasExtensionTarget {
  /** 形如 `http://127.0.0.1:17861`，不带结尾斜杠 */
  address: string
  token: string
}

/** 相对路径 → 文件内容 */
export function canvasExtensionFiles(target: CanvasExtensionTarget): Record<string, string> {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(target.address)) {
    throw new Error(`Canvas 扩展的地址不对：${target.address}`)
  }
  if (!/^[A-Za-z0-9_-]+$/.test(target.token)) throw new Error('令牌含有不能写进 JSON 的字符。')
  const files: Record<string, string> = {}
  for (const [path, template] of Object.entries(TEMPLATES)) {
    files[path] =
      JSON.stringify(template, null, 2)
        .replaceAll('@@ADDRESS@@', target.address)
        .replaceAll('@@TOKEN@@', target.token) + '\n'
  }
  return files
}
