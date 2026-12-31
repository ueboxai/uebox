import { execFile, spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { readHostConfig } from './config.js'
import { connect, type Session } from './connection.js'
import { UeboxError } from './errors.js'

// Only the Electron executable running this installed bridge can be launched.
// Neither the project nor MCP arguments supply an executable or a command line.
export async function wakeBox(config: string): Promise<void> {
  const executable = process.execPath
  if (!process.versions.electron) throw new Error('请从虚幻盒子重新配置 Codex 插件。')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  const dev = /^electron(?:\.exe)?$/i.test(basename(executable))
  const root = dev ? resolve(dirname(process.argv[1]), '../../..') : dirname(executable)
  const args = [...(dev ? [root] : []), '--hidden', '--user-data-dir=' + dirname(config)]
  if (process.platform === 'win32') {
    // The desktop must own the editor. Even a detached child of the CLI can be
    // terminated at the end of a turn, discarding unsaved work.
    const shortcut = join(dirname(config), 'codex-marketplace', 'Open Unreal Box.lnk')
    await access(shortcut).catch(() => {
      throw new Error('请在虚幻盒子里右键点击项目卡片，选择「用 Codex 开发」更新本地启动配置。')
    })
    await promisify(execFile)(
      join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe'),
      [shortcut],
      {
        env,
        cwd: root,
        windowsHide: true,
        timeout: 10000
      }
    ).catch((error: NodeJS.ErrnoException) => {
      // Explorer returns 1 when it delegates a launch to the existing desktop.
      if (Number(error.code) !== 1) throw error
    })
    return
  }
  await new Promise<void>((done, reject) => {
    const child = spawn(executable, args, {
      cwd: root,
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      done()
    })
  })
}

export async function connectCodexHost(
  config: string,
  bound: boolean,
  launch = wakeBox,
  dial = connect
): Promise<Session> {
  const deadline = Date.now() + 30_000
  let started = false
  for (;;) {
    const host = await readHostConfig(config, true)
    try {
      return await dial(host)
    } catch (error) {
      if (!bound || !(error instanceof UeboxError)) throw error
      if (error.code === 'AUTH_FAILED') {
        const fresh = await readHostConfig(config, true)
        if (fresh.token !== host.token || fresh.url !== host.url) return dial(fresh)
        throw new Error('虚幻盒子令牌失效。请在盒子设置 → MCP 中重新配置 Codex。')
      }
      if (error.code !== 'SERVICE_UNAVAILABLE') throw error
      if (Date.now() >= deadline)
        throw new Error('虚幻盒子未能启动。请检查设置 → MCP 的服务状态和端口，然后重新连接。')
      if (!started) {
        await launch(config)
        started = true
      }
      await sleep(500)
    }
  }
}
