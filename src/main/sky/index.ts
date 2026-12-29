import { globalShortcut, screen } from 'electron'
import { mt } from '../i18n'
import type { SkyEvent, SkySettings, SkyWindow } from '../../shared/sky'
import { appSettingsManager } from '../appSettingsManager'
import type { ModelBinding } from '../ai/types'
import type { SkyHands, SkyPen } from './contracts'
import { closeSky, setCurrentSky, skyStore, skyVoice } from './current'
import { withEditor } from './editorHands'
import { electronEye } from './eye'
import { electronFinder, type SkyFinderDeps } from './finder'
import { createSkyHands, parseChord } from './hands'
import { ScreenPen } from './pen'
import { SkySession } from './session'
import { electronTakeover } from './takeover'
import { SkyMind } from './think'
import { SkyTools } from './tools'
import { editorWindowList, topAt, UE_EDITOR } from './windows'

/**
 * 建一个 Sky：把眼、手、笔、模型接到真的屏幕和 UE 上。牵扯的东西多，打开时才加载；
 * 「现在开着的是哪个」在 `current.ts`。
 */

export async function openSky(
  send: (event: SkyEvent) => void,
  model?: ModelBinding,
  projectPath?: string
): Promise<void> {
  const requireAccess = (): void => {
    if (!appSettingsManager.getAgentComputerUseEnabled())
      throw new Error(mt('sky.computerDisabled'))
  }
  requireAccess()
  closeSky()
  const settings: SkySettings = appSettingsManager.getSkySettings()
  const { callDriver } = await import('../agent-v3/capabilities/computerUse')
  const { selfIdentity } = await import('../agent-v3/tools/builtin/computer')
  const tools = new SkyTools(projectPath)
  const editorOnly = settings.scope === 'editor'
  let editor: SkyWindow | undefined
  let editorProcess: { connection: string; pid: number } | undefined
  const boundPid = (): number | undefined =>
    editorProcess && tools.target()?.connectionId === editorProcess.connection
      ? editorProcess.pid
      : undefined
  const driver: SkyFinderDeps['driver'] = async (command, args, signal) => {
    requireAccess()
    signal?.throwIfAborted()
    if (editorOnly && command === 'list_windows') {
      const result = await callDriver(command, args, signal)
      return editorWindowList(result, boundPid(), selfIdentity())
    }
    if (editorOnly && args.pid !== undefined && args.pid !== boundPid()) {
      throw new Error('当前仅允许访问绑定的虚幻编辑器')
    }
    if (command === 'get_window_state' && args.include_screenshot !== false) {
      const viewing = eye.viewSignal
      if (!viewing || (editorOnly && (!editor || editor.windowId !== args.window_id))) {
        throw new Error('当前不允许查看这个窗口')
      }
      return callDriver(command, args, signal ? AbortSignal.any([signal, viewing]) : viewing)
    }
    return callDriver(command, args, signal)
  }
  const finder = electronFinder({
    call: (command, params, timeoutMs) => tools.call(command, params, timeoutMs),
    driver,
    view: (window) => {
      if (!appSettingsManager.getAgentComputerUseEnabled() || !eye.viewSignal) return undefined
      if (!editorOnly) return { signal: eye.viewSignal }
      if (
        editor?.pid !== window.pid ||
        editor.windowId !== window.windowId ||
        tools.target()?.connectionId !== editorProcess?.connection
      )
        return undefined
      const frame = eye.latest()
      return frame && { signal: eye.viewSignal, frame }
    }
  })
  const selectEditor = async (): Promise<SkyWindow | undefined> => {
    const target = tools.target()
    if (!target) {
      editor = undefined
      return undefined
    }
    const connection = target.connectionId
    if (editorProcess?.connection !== connection) {
      const info = await tools.call<{ pid?: number }>('ui.process', {}, 1500)
      if (!info?.pid) return undefined
      editorProcess = { connection, pid: info.pid }
    }
    const pid = editorProcess.pid
    const all = await finder.windows()
    if (tools.target()?.connectionId !== connection) return undefined
    editor = all
      .filter((win) => win.pid === pid && UE_EDITOR.test(win.app) && win.visible && !win.minimized)
      .sort((a, b) => b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height)[0]
    return editor
  }
  const eye = await electronEye(editorOnly ? selectEditor : undefined)
  const takeover = await electronTakeover(
    // 弹出来的菜单、对话框是另一个窗口，同一个程序的都算
    async (point, window) => topAt(await finder.windows(), point)?.pid === window.pid
  )
  const screenPen = new ScreenPen({
    track: async (target) => {
      const now = await finder.track(target)
      // 被别的窗口挡住了，标记不能浮在别人的窗口上
      return now?.covered ? undefined : now
    },
    contentProtection: !settings.showInRecording
  })

  // Sky 干活时 Esc 就是停。平时不占着，别的程序的 Esc 照常用
  let armed = false
  const arm = (on: boolean): void => {
    if (armed === on) return
    if (on) armed = globalShortcut.register('Escape', () => session.stop())
    else {
      globalShortcut.unregister('Escape')
      armed = false
    }
  }
  const driverHands = withEditor(
    createSkyHands({ call: driver, takeover, self: selfIdentity() }),
    (command, params, timeoutMs) => {
      requireAccess()
      if (!tools.target()) throw new Error('没有连着的 UE 工程')
      return tools.call(command, params, timeoutMs)
    }
  )
  const hands: SkyHands = {
    ...driverHands,
    press: async (chord, window, signal) => {
      // 它自己按的 Esc 不能把自己叫停
      const own = parseChord(chord)?.key === 'escape' && armed
      if (own) arm(false)
      try {
        return await driverHands.press(chord, window, signal)
      } finally {
        if (own) arm(session.brain.busy)
      }
    }
  }

  const mind = new SkyMind(() => session.system(), skyStore().mind)
  requireAccess()
  const session: SkySession = new SkySession(
    {
      eye,
      finder,
      pen: settings.speed === 'fast' ? quickPen(screenPen) : screenPen,
      hands,
      takeover,
      mind,
      tools,
      store: skyStore()
    },
    {
      send: (event) => {
        if (event.type === 'phase') arm(event.phase === 'thinking' || event.phase === 'acting')
        send(event)
      },
      speak: (text) => skyVoice().speak(text),
      hush: () => skyVoice().hush(),
      running: () => skyVoice().running(),
      pointer: () => {
        const point = screen.getCursorScreenPoint()
        return process.platform === 'win32' ? screen.dipToScreenPoint(point) : point
      }
    }
  )
  const close = (): void => {
    arm(false)
    session.close()
    screenPen.dispose()
  }
  setCurrentSky({ session, close })
  try {
    await Promise.all([
      session.open({
        model,
        ...(settings.lookModel ? { lookModel: settings.lookModel } : {}),
        disabledTools: appSettingsManager.getSettings().agentDisabledTools
      }),
      screenPen.prepare()
    ])
  } catch (error) {
    closeSky()
    throw error
  }
}

/** 小光标照样飞过去，只是不等它飞到 */
function quickPen(pen: ScreenPen): SkyPen {
  return {
    draw: (ink, target) => pen.draw(ink, target),
    erase: (id) => pen.erase(id),
    clear: () => pen.clear(),
    fly: async (rect, label) => {
      void pen.fly(rect, label).catch(() => undefined)
    },
    hideCursor: () => pen.hideCursor(),
    list: () => pen.list()
  }
}
