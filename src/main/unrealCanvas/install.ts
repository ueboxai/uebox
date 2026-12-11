/**
 * 把盒子的 Canvas 扩展写进 Unreal Canvas 的插件目录。
 *
 * Canvas 的数据目录在 `%APPDATA%\com.epicgames.unrealcanvas`（`MERLIN_DATA_DIR` 可改），
 * 插件目录是其下的 `plugins/`。放在这里的扩展按「已安装」对待：用户在 Canvas 的
 * Settings ▸ Extensions 里点一次 Allow、批准一次本机地址，之后就能在 Model 菜单里选盒子的模型。
 * 盒子不替用户点这两下：那是 Canvas 给用户的确认，不该绕过去。
 *
 * 编辑器里的 Canvas 面板和独立的 UnrealCanvasApp 共用这一个数据目录，写一次两边都有。
 */

import { promises as fs } from 'fs'
import { join } from 'path'

import {
  CANVAS_EXTENSION_ID,
  canvasExtensionFiles,
  type CanvasExtensionTarget
} from './extensionFiles'

export interface CanvasInstallDeps {
  /** 系统的应用数据目录（Windows 上是 `%APPDATA%`） */
  appData: string
  env: NodeJS.ProcessEnv
  target(): Promise<CanvasExtensionTarget>
}

export function canvasDataDir(appData: string, env: NodeJS.ProcessEnv): string {
  const custom = env.MERLIN_DATA_DIR?.trim()
  return custom || join(appData, 'com.epicgames.unrealcanvas')
}

export function canvasExtensionDir(appData: string, env: NodeJS.ProcessEnv): string {
  return join(canvasDataDir(appData, env), 'plugins', CANVAS_EXTENSION_ID)
}

/** 写入（覆盖）扩展，回扩展所在的文件夹 */
export async function installCanvasExtension(deps: CanvasInstallDeps): Promise<string> {
  const dir = canvasExtensionDir(deps.appData, deps.env)
  const files = canvasExtensionFiles(await deps.target())
  // 先清掉旧版本：旧版里有、新版里删掉的模型定义不能留着
  await fs.rm(join(dir, 'schemas'), { recursive: true, force: true })
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path)
    await fs.mkdir(join(file, '..'), { recursive: true })
    await fs.writeFile(file, content, 'utf8')
  }
  return dir
}

/**
 * 已经写过的话按当前端口和令牌重写一遍；没写过什么也不做。
 *
 * 换令牌、改端口之后调用，否则 Canvas 拿着旧令牌只会收到 401。
 */
export async function refreshCanvasExtension(deps: CanvasInstallDeps): Promise<boolean> {
  const manifest = join(canvasExtensionDir(deps.appData, deps.env), 'extension.json')
  try {
    await fs.access(manifest)
  } catch {
    return false
  }
  await installCanvasExtension(deps)
  return true
}
