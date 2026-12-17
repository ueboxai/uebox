import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { dialog } from 'electron'
import {
  normalizeProjectPath,
  resolveExternalTarget
} from '../../agent-v3/capabilities/mcp/externalTarget'
import { appSettingsManager } from '../../appSettingsManager'
import { currentMainLanguage } from '../../i18n'
import { resolveProjectEngineVersion } from '../../ipc/projectEngineVersion'
import { getPublicDatabase } from '../../sqliteDataBase'
import { ensureUnrealAgentLinkPlugin } from '../../sqliteDataBase/ipc/project'
import { getProjectByPath } from '../../sqliteDataBase/models/project'
import { readUeJsonFile } from '../../utils/ueTextFile'
import { resolveEngineExecutable } from '../../utils/unrealEnginePlatform'
import UnrealPathManager from '../../utils/UnrealPathManager'
import UnrealProcessDetector from '../../utils/UnrealProcessDetector'
import { serviceManager } from '..'
import { ServerState } from '../websocket/types'
import { resolveEngineRoot } from './requiredPlugins'

const pending = new Map<string, Promise<string>>()
const msg = (zh: string, en: string): string => (currentMainLanguage() === 'en-US' ? en : zh)

// Never take an executable, engine switches or a choice between projects from the model.
export async function workspaceFile(input: string): Promise<string> {
  if (!isAbsolute(input) || /^(?:\\\\|\/\/)/.test(input))
    throw new Error(msg('请选择本地工程。', 'Select a local project.'))
  const file = /\.uproject$/i.test(input)
  const root = resolve(file ? dirname(input) : input)
  const projects = (await fs.readdir(root, { withFileTypes: true })).filter(
    (entry) => entry.isFile() && /\.uproject$/i.test(entry.name)
  )
  if (projects.length !== 1 || (file && projects[0].name !== basename(input)))
    throw new Error(
      msg('请打开只含一个 .uproject 的目录。', 'Open a folder with exactly one .uproject.')
    )
  return join(root, projects[0].name)
}

function active(file: string): string | undefined {
  return resolveExternalTarget({ projectPath: dirname(file) }, true)?.connectionId
}

async function start(file: string, port: number, signal?: AbortSignal): Promise<string> {
  if (active(file)) return 'connected'
  if (await UnrealProcessDetector.findRunningProjectByPath(file, { throwOnError: true }))
    return 'running'
  const root = dirname(file)
  const data = await readUeJsonFile<{
    EngineAssociation?: string
    Plugins?: { Name: string; Enabled?: boolean }[]
  }>(file)
  const engine = await resolveProjectEngineVersion(data.EngineAssociation, UnrealPathManager)
  const engineRoot = await resolveEngineRoot(engine)
  const editor = engineRoot && (await resolveEngineExecutable(engineRoot))
  if (!editor)
    throw new Error(
      msg(
        '未找到工程对应的引擎，请在盒子中添加引擎目录。',
        'Add the matching engine directory in Unreal Box.'
      ) +
        ' ' +
        engine.displayVersion
    )
  if (appSettingsManager.isUALinkOptedOut(file))
    throw new Error(
      msg(
        '此工程已移除连接插件。请在项目卡片右键菜单中重新安装。',
        'This project opted out. Reinstall UnrealAgentLink from the project card.'
      )
    )

  const plugin = join(root, 'Plugins', 'UnrealAgentLink')
  const installed =
    data.Plugins?.some((p) => p.Name === 'UnrealAgentLink' && p.Enabled) &&
    (await UnrealPathManager.isProjectPluginUpToDate(plugin, engine.comparableVersion ?? ''))
  const record = getProjectByPath(getPublicDatabase(), root)
  const registered = record?.originPath && resolve(record.originPath) === file
  // A new workspace can run arbitrary project code. A disabled auto-install is not consent.
  if (!registered || (!installed && !appSettingsManager.getAutoEnableUnrealAgentLink())) {
    const title = msg('用 Codex 开发', 'Develop with Codex')
    const decision = await dialog.showMessageBox({
      type: 'question',
      title,
      message: installed
        ? msg('信任此工程并在 UE 中打开？', 'Trust and open this project in UE?')
        : msg(
            '信任此工程，安装或更新连接插件并打开 UE？',
            'Trust this project, install or update UnrealAgentLink and open UE?'
          ),
      detail: file,
      buttons: [title, msg('取消', 'Cancel')],
      cancelId: 1,
      defaultId: 1
    })
    if (decision.response !== 0)
      throw new Error(msg('已取消打开工程。', 'Opening the project was cancelled.'))
  }

  signal?.throwIfAborted()
  if (
    active(file) ||
    (await UnrealProcessDetector.findRunningProjectByPath(file, { throwOnError: true }))
  )
    return 'running'
  await workspaceFile(file)
  if (!installed) {
    const { pluginFailure } = await ensureUnrealAgentLinkPlugin(file, { projectOnly: true })
    if (pluginFailure)
      throw new Error(
        msg(
          '连接插件安装失败，请从项目卡片重新安装。',
          'Reinstall UnrealAgentLink from the project card.'
        ) +
          ' ' +
          pluginFailure
      )
  }
  signal?.throwIfAborted()
  const executable =
    process.platform === 'darwin'
      ? join(editor, 'Contents', 'MacOS', basename(editor, '.app'))
      : editor
  await new Promise<void>((done, reject) => {
    const child = spawn(executable, [file, '-UALServer=ws://127.0.0.1:' + port], {
      cwd: dirname(executable),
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
  return 'launched'
}

export async function prepareWorkspace(
  input: string,
  signal?: AbortSignal,
  report?: (text: string) => void
): Promise<{ project: string; status: string; live: true }> {
  const file = await workspaceFile(input)
  const ws = serviceManager.getWebSocketService()
  const state = ws.getStatus()
  if (state.state !== ServerState.Listening)
    throw new Error(
      state.startError ?? msg('请在盒子中启动引擎服务。', 'Start the engine service in Unreal Box.')
    )
  const key = normalizeProjectPath(file)
  let starting = pending.get(key)
  if (!starting) {
    starting = start(file, state.port, signal)
    pending.set(key, starting)
    void starting.catch(() => pending.delete(key))
  }
  const status = await starting
  const deadline = Date.now() + 135_000
  try {
    report?.(msg('正在等待 UE 响应…', 'Waiting for Unreal Editor…') + ' ' + file)
    do {
      signal?.throwIfAborted()
      const id = active(file)
      if (id) {
        const reply = await ws
          .callRequest('system.get_project_info', {}, id, 10000)
          .catch(() => null)
        if (reply && active(file) === id) return { project: file, status, live: true }
      }
      await sleep(1000, undefined, { signal })
    } while (Date.now() < deadline)
    throw new Error(
      msg(
        '编辑器未响应。检查 UE 启动弹窗和 UnrealAgentLink 插件，加载完成后重试。',
        'Check UE startup dialogs and UnrealAgentLink, then retry after loading.'
      )
    )
  } finally {
    if (pending.get(key) === starting) pending.delete(key)
  }
}
