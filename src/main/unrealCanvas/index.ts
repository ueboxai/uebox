/**
 * Unreal Canvas 接入：本机代理（`proxy.ts`）和随盒子发的扩展（`extension/`、`install.ts`）。
 *
 * 这里只接真依赖。全部动态 import：生图、视频、3D 链路不进开机路径的静态依赖图。
 */

import type { CanvasProxy } from './proxy'
import type { CanvasInstallDeps } from './install'

export async function createBoxCanvasProxy(): Promise<CanvasProxy> {
  const [{ createCanvasProxy }, image, video, model3d] = await Promise.all([
    import('./proxy'),
    import('../ai/imageGeneration'),
    import('../ai/video'),
    import('../ai/model3d')
  ])
  return createCanvasProxy({
    generateImages: image.generateImages,
    generateVideo: video.generateVideo,
    generateModel3d: model3d.generateModel3d,
    fetch: globalThis.fetch.bind(globalThis)
  })
}

async function installDeps(): Promise<CanvasInstallDeps> {
  const { app } = await import('electron')
  return {
    appData: app.getPath('appData'),
    env: process.env,
    async target() {
      const { readHostSettings } = await import('../agent-v3/capabilities/mcp/hostStore')
      const settings = await readHostSettings()
      return { address: `http://127.0.0.1:${settings.port}`, token: settings.token }
    }
  }
}

/** 设置页「写入 Unreal Canvas」 */
export async function installBoxCanvasExtension(): Promise<string> {
  const { installCanvasExtension } = await import('./install')
  return installCanvasExtension(await installDeps())
}

/** 换令牌、改端口之后：写过的扩展跟着更新 */
export async function refreshBoxCanvasExtension(): Promise<void> {
  const { refreshCanvasExtension } = await import('./install')
  await refreshCanvasExtension(await installDeps())
}
