import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'

import { canvasExtensionFiles } from './extensionFiles'
import {
  canvasDataDir,
  canvasExtensionDir,
  installCanvasExtension,
  refreshCanvasExtension
} from './install'

const target = { address: 'http://127.0.0.1:17861', token: 'abc123' }
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempAppData(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'uebox-canvas-'))
  dirs.push(dir)
  return dir
}

describe('Canvas 扩展文件', () => {
  it('地址和令牌都填上，没有留下占位符', () => {
    const files = canvasExtensionFiles(target)
    const all = Object.values(files).join('\n')
    expect(all).not.toContain('@@')
    const manifest = JSON.parse(files['extension.json'])
    expect(manifest.networking.localAddresses[0]).toEqual({
      id: 'box',
      label: 'Unreal Box',
      default: 'http://127.0.0.1:17861'
    })
    const image = JSON.parse(files['schemas/services/image.json'])
    expect(image.transport.request.headers.Authorization).toBe('Bearer abc123')
    expect(image.transport.request.url).toBe('{{address.box}}/canvas/v1/images')
  })

  it('每份定义的 id 都以扩展 id 开头，只用盒子自己的 provider 和下载定义', () => {
    const files = canvasExtensionFiles(target)
    const schemas = Object.entries(files)
      .filter(([path]) => path.startsWith('schemas/'))
      .map(([, content]) => JSON.parse(content))
    const formats = new Set(
      schemas.filter((schema) => schema.kind === 'media-out').map((schema) => schema.consumes)
    )
    for (const schema of schemas) {
      expect(schema.id.startsWith('uebox.unreal-box.')).toBe(true)
      if (schema.kind !== 'service') continue
      expect(schema.provider).toBe('uebox.unreal-box.box')
      expect(schema.auth).toBe('none')
      for (const format of Object.values(schema.outputMediaRequirements)) {
        expect(formats.has(format)).toBe(true)
      }
    }
  })

  it('生图同步、视频和 3D 轮询，不混用', () => {
    const files = canvasExtensionFiles(target)
    const kind = (name: string): string =>
      JSON.parse(files[`schemas/services/${name}.json`]).transport.kind
    expect(kind('image')).toBe('rest-sync')
    expect(kind('video')).toBe('rest-poll')
    expect(kind('mesh')).toBe('rest-poll')
  })

  it('不是本机回环的地址、带怪字符的令牌都拒绝', () => {
    expect(() => canvasExtensionFiles({ ...target, address: 'http://10.0.0.2:17861' })).toThrow()
    expect(() => canvasExtensionFiles({ ...target, token: 'a"b' })).toThrow()
  })
})

describe('写进 Canvas 插件目录', () => {
  it('MERLIN_DATA_DIR 优先，否则是应用数据目录下的 com.epicgames.unrealcanvas', () => {
    expect(canvasDataDir('C:/AppData', {})).toBe(join('C:/AppData', 'com.epicgames.unrealcanvas'))
    expect(canvasDataDir('C:/AppData', { MERLIN_DATA_DIR: 'D:/merlin' })).toBe('D:/merlin')
  })

  it('写到 plugins/uebox.unreal-box，覆盖时清掉旧版的模型定义', async () => {
    const appData = await tempAppData()
    const dir = canvasExtensionDir(appData, {})
    await mkdir(join(dir, 'schemas', 'services'), { recursive: true })
    await writeFile(join(dir, 'schemas', 'services', 'old.json'), '{}')

    const written = await installCanvasExtension({ appData, env: {}, target: async () => target })

    expect(written).toBe(join(appData, 'com.epicgames.unrealcanvas', 'plugins', 'uebox.unreal-box'))
    expect((await readdir(join(dir, 'schemas', 'services'))).sort()).toEqual([
      'image.json',
      'mesh.json',
      'video.json'
    ])
    const manifest = JSON.parse(await readFile(join(dir, 'extension.json'), 'utf8'))
    expect(manifest.id).toBe('uebox.unreal-box')
  })

  it('没写过就不刷新；写过的按新令牌重写', async () => {
    const appData = await tempAppData()
    const deps = { appData, env: {}, target: async () => target }
    expect(await refreshCanvasExtension(deps)).toBe(false)

    await installCanvasExtension(deps)
    expect(
      await refreshCanvasExtension({ ...deps, target: async () => ({ ...target, token: 'new1' }) })
    ).toBe(true)
    const image = await readFile(
      join(canvasExtensionDir(appData, {}), 'schemas', 'services', 'image.json'),
      'utf8'
    )
    expect(image).toContain('Bearer new1')
  })
})
