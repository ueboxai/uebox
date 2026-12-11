/**
 * 一键把盒子设成虚幻编辑器 5.9 Agent 面板（Unreal Assistant）用的 Agent。
 *
 * 手工流程：Editor Preferences → Unreal Assistant → External Agent，勾上开关、Agent 选
 * Custom、程序填 uebox.cmd 的完整路径、参数加一条 `acp`，再重启编辑器。路径要去盒子的
 * 安装目录里找，UE 开发者不该干这个。这里替用户写好这四项。
 *
 * ## 为什么经插件写，不直接改 ini 文件
 *
 * 这几项存在工程的 `Saved/Config/<平台>Editor/EditorPerProjectUserSettings.ini`。编辑器开着时
 * 它在内存里有一份，退出时整份写回 —— 外面直接改文件，编辑器一关就被冲掉了。
 * 经 UnrealAgentLink 的 `project.set_config` 写的是编辑器内存里那份并立即落盘，两边一致。
 * 设置对象在编辑器启动时读，所以要重启编辑器才生效；编辑器第一次启动这个程序前会问用户。
 *
 * 这几项在设置类 `UAIAssistantContextUser`（AIAssistantEditor 模块）里，段名由它的
 * `OverrideConfigSection` 固定为 `/Script/AIAssistant.AIAssistantContextUser`。
 */

import { usesRelocatedMcpSettings } from './epicToolsets'

export const ASSISTANT_SECTION = '/Script/AIAssistant.AIAssistantContextUser'

/** 要写的四项。数组属性 `CustomAgentArguments` 只有一个元素，按单键写即可 */
export function editorPanelSettings(command: string): Array<{ key: string; value: string }> {
  return [
    { key: 'bUseExternalAgent', value: 'True' },
    { key: 'ExternalAgent', value: 'Custom' },
    { key: 'CustomAgentCommand', value: command },
    { key: 'CustomAgentArguments', value: 'acp' }
  ]
}

export interface PanelProject {
  connectionId: string
  projectName: string
  engineVersion: string
}

export interface EditorPanelDeps {
  projects(): Promise<PanelProject[]>
  /** uebox 启动器的完整路径；没有时给原因 */
  cli(): Promise<{ path: string | null; reason?: string }>
  setConfig(connectionId: string, key: string, value: string): Promise<void>
}

export interface EditorPanelResult {
  /** 写好的工程 */
  done: string[]
  /** 没写成的工程和原因 */
  failed: Array<{ project: string; error: string }>
}

/**
 * 给每个连着的 5.9 工程写一遍。
 *
 * 有一个没写成，回执里如实列出来；一个都没写成按错误抛（AGENTS.md §5 第 14 条）。
 */
export async function installEditorPanel(deps: EditorPanelDeps): Promise<EditorPanelResult> {
  const cli = await deps.cli()
  if (!cli.path) throw new Error(cli.reason || '找不到 uebox 命令行程序，请重新安装虚幻盒子。')

  const all = await deps.projects()
  const targets = all.filter((project) => usesRelocatedMcpSettings(project.engineVersion))
  if (targets.length === 0) {
    throw new Error(
      all.length === 0
        ? '没有连着的虚幻编辑器。用 UE 5.9 打开工程，等它连上盒子后再试。'
        : '连着的工程都低于 UE 5.9。Agent 面板是 UE 5.9 才有的。'
    )
  }

  const result: EditorPanelResult = { done: [], failed: [] }
  for (const project of targets) {
    try {
      for (const { key, value } of editorPanelSettings(cli.path)) {
        await deps.setConfig(project.connectionId, key, value)
      }
      result.done.push(project.projectName)
    } catch (error) {
      result.failed.push({ project: project.projectName, error: (error as Error).message })
    }
  }

  if (result.done.length === 0) {
    throw new Error(result.failed.map((item) => `${item.project}：${item.error}`).join('；'))
  }
  return result
}

/** 真依赖：已连接的工程、随安装包发的 CLI、插件的 `project.set_config` */
export async function installEditorPanelForConnected(): Promise<EditorPanelResult> {
  return installEditorPanel({
    async projects() {
      const { projectManager } = await import('../../../services/project/projectManager')
      return projectManager.getInteractiveProjects()
    },
    async cli() {
      const { cliStatus } = await import('../../../services/cli')
      const status = await cliStatus()
      return { path: status.path, ...(status.reason ? { reason: status.reason } : {}) }
    },
    async setConfig(connectionId, key, value) {
      const { serviceManager } = await import('../../../services')
      await serviceManager
        .getWebSocketService()
        .callRequest(
          'project.set_config',
          { config_name: 'EditorPerProjectUserSettings', section: ASSISTANT_SECTION, key, value },
          connectionId,
          15_000
        )
    }
  })
}
