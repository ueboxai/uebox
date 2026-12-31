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
import { projectManager } from './projectManager'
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

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(
    (stat) => stat.isFile(),
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return false
      throw e
    }
  )
}

async function start(
  file: string,
  /** 编辑器自己找不到这个盒子时才传，传了就会一直只连这个地址 */
  port: number | undefined,
  signal?: AbortSignal,
  build = false,
  report?: (text: string) => void,
  offscreen = false
): Promise<string> {
  const connected = active(file)
  if (
    connected ||
    (await UnrealProcessDetector.findRunningProjectByPath(file, { throwOnError: true }))
  ) {
    if (build)
      throw new Error(
        'Editor already running. No rebuild performed. Use cpp_compile in the live editor.'
      )
    return connected ? 'connected' : 'running'
  }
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
  const name = basename(file, '.uproject')
  const target = name + 'Editor'
  const source = join(root, 'Source', target + '.Target.cs')
  const firstBuild =
    registered &&
    process.platform === 'win32' &&
    (await exists(source)) &&
    !(await exists(join(root, 'Binaries', 'Win64', target + '.target')))
  build = build || !!firstBuild
  if (
    build &&
    (!registered ||
      appSettingsManager.getSettings().agentDisabledTools?.includes('cpp_full_rebuild'))
  )
    throw new Error('Register this trusted project and enable C++ rebuilds in Unreal Box first.')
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
  if (build) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || !engineRoot)
      throw new Error('Cannot determine the native editor target.')
    await fs.access(source)
    const { buildArgs, buildScript, describeBuild, runBuild } = await import(
      '../../agent-v3/tools/adapted/ue-cpp/fullRebuild'
    )
    signal?.throwIfAborted()
    const args = buildArgs(target, file)
    // A new target has no loaded DLLs. Build it offline without IDE hot reload
    // so a different project's Live Coding session stays open. Never for a
    // source engine, an existing target or an editor already running here.
    if (firstBuild && (await exists(join(engineRoot, 'Engine', 'Build', 'InstalledBuild.txt'))))
      args.push('-NoHotReloadFromIDE')
    const result = await runBuild(buildScript(engineRoot), args, signal, (line) => {
      if (/^\[\d+\/\d+\]/.test(line)) report?.(line.slice(0, 150))
    })
    signal?.throwIfAborted()
    const outcome = describeBuild(result)
    if (!outcome.ok) throw new Error(outcome.text)
    if (
      active(file) ||
      (await UnrealProcessDetector.findRunningProjectByPath(file, { throwOnError: true }))
    )
      return 'running'
  }
  const executable =
    process.platform === 'darwin'
      ? join(editor, 'Contents', 'MacOS', basename(editor, '.app'))
      : editor
  await new Promise<void>((done, reject) => {
    const args = port ? [file, '-UALServer=ws://127.0.0.1:' + port] : [file]
    // Keep the interactive editor + RHI. Commandlets cannot serve live editor requests.
    if (offscreen) args.push('-RenderOffscreen', '-NoSound', '-NoSplash')
    const child = spawn(executable, args, {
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
  report?: (text: string) => void,
  build = false,
  offscreen = false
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
  if (starting && build) throw new Error('Already preparing this editor. No second build started.')
  if (!starting) {
    const port = ws.isDiscoverable() ? undefined : state.port
    starting = start(file, port, signal, build, report, offscreen)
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
      } else if (
        status === 'running' &&
        projectManager
          .getNonInteractiveProjects()
          .some((p) => normalizeProjectPath(p.projectPath) === key)
      ) {
        throw new Error(
          msg(
            '此工程仅有批处理连接。待其结束后用 ue_prepare_project(offscreen=true) 启动离屏编辑器，勿使用 -unattended 或 -nullrhi。',
            'Only a batch connection exists for this project. Once it exits use ue_prepare_project(offscreen=true), without -unattended or -nullrhi.'
          )
        )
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
