import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { contentText } from '@earendil-works/pi-ai'
import { runWithTargetConnectionId } from '../agent-v3/core/projectTargetContext'
import type { FocusContext } from '../agent-v3/core/focusContext'
import { effectiveRisk, type UnrealAgentTool } from '../agent-v3/tools/defineTool'
import { isSameProjectPath } from '../agent-v3/core/projectPathKey'
import { skyOperation } from '../services/project/taskCapture'
import { serviceManager } from '../services'
import { projectManager } from '../services/project'
import type { SkyActResult } from './contracts'

/**
 * 快脑直接用的 UE 工具。
 *
 * 只挑「一句话一步」的那些，说明是手写的短版：完整定义两百多个、几十万字，
 * 每句话都带上会把首字拖慢几秒。要很多步的活（写蓝图、写 C++）走 `task` 交给主 Agent。
 */
const USAGE: Readonly<Record<string, string>> = {
  ue_get_actor:
    '{"targets":T,"properties":["属性名"],"return_transform":true}  查关卡里的物体。T 是 {"selection":true} 或 {"names":["…"]} 或 {"filter":{"class":"Light"}}',
  ue_inspect_components:
    '{"targets":T,"components":["组件名"],"properties":["属性名"]}  读组件的值',
  ue_set_property:
    '{"targets":T,"properties":{"Intensity":10000}}  改属性。颜色 {"r":255,"g":0,"b":0}，移动性 {"Mobility":"Movable"}，改名 {"ActorLabel":"新名"}',
  ue_set_transform:
    '{"targets":T,"operation":O}  O 是 {"set":{"location":{"z":200}}}、{"add":{"rotation":{"yaw":90}}}、{"multiply":{"scale":{"x":2,"y":2,"z":2}}} 或 {"snap_to_floor":true}。单位厘米',
  ue_spawn_actor:
    '{"instances":[{"asset_id":"cube","name":"名字","location":{"x":0,"y":0,"z":100}}]}  放物体。asset_id 写 cube、sphere、cylinder、plane、point_light、spot_light、directional_light、camera、类名或 /Game/ 路径',
  ue_destroy_actor: '{"targets":T}  从关卡里删物体，能退回',
  ue_focus_viewport: '{"names":["物体名"]} 或 {"selection":true}  视口对准',
  ue_locate: '{"actor":"物体名"} 或 {"asset":"/Game/…"}  在编辑器里选中物体，或打开资产',
  ue_content_search: '{"query":"关键词","filter_class":"Blueprint","limit":10}  搜工程里的资产',
  ue_content_describe: '{"path":"/Game/…","include_referencers":true}  看资产的依赖和被谁引用',
  ue_content_set_properties: '{"asset_path":"/Game/…","properties":{"属性":值}}  改资产设置并存盘',
  ue_content_delete: '{"paths":["/Game/…"]}  永久删除资产',
  material_apply: '{"targets":{"names":["物体名"]},"path":"/Game/材质"}  换材质',
  material_set_param: '{"path":"/Game/材质实例","params":[{"name":"参数","value":0.5}]}',
  blueprint_describe: '{"blueprint_path":"/Game/…"}  看蓝图的变量、组件和函数',
  blueprint_set_property:
    '{"blueprint_path":"/Game/…","component_name":"组件","properties":{"属性":值}}  改蓝图默认值',
  blueprint_compile: '{"blueprint_path":"/Game/…","save":true}',
  ue_get_current_level: '{}',
  ue_open_level: '{"path":"/Game/…"}  打开关卡。有没存的改动会拒绝',
  ue_list_unsaved: '{}  哪些没保存',
  ue_save: '{"scope":"all"}  保存',
  ue_playtest: '{"duration_seconds":5}  试运行，回报错误和打印',
  ue_message_log: '{"action":"get","category":"BlueprintLog","limit":20}  看消息日志',
  ue_get_performance_stats: '{}  帧率和各线程耗时',
  ue_find_heavy_assets: '{}  当前关卡里最费性能的网格',
  ue_light_census: '{}  关卡灯光统计',
  ue_get_config:
    '{"config_name":"Engine","section":"/Script/…","key":"…"}  读工程配置，ue_set_config 同形加 "value"',
  ue_set_config: '{"config_name":"Engine","section":"/Script/…","key":"…","value":"…"}',
  ue_run_console_command: '{"command":"stat fps"}  控制台指令'
}

/** 真收不回来的才倒数。删 Actor、改属性都在撤销栈里，不拦 */
const IRREVERSIBLE = new Set(['ue_content_delete', 'ue_open_level'])
const MAX_RESULT = 6_000
const RECONNECT_MS = 10_000

let cache: Map<string, UnrealAgentTool<never>> | undefined
async function registry(): Promise<Map<string, UnrealAgentTool<never>>> {
  if (cache) return cache
  // 工具注册表会叫醒半个主进程，打开 Sky 时才加载
  const { buildAllTools } = await import('../agent-v3/tools/registry')
  cache = new Map(buildAllTools().map((tool) => [tool.name, tool]))
  return cache
}

interface Target {
  connectionId: string
  projectPath: string
  name: string
}

/**
 * 改动有没有全部办成。工具的回执里凡是有一件没办成，都会带 ⚠️（见 tools/partialResult.ts）。
 * 没办成的要停下来让模型看到，不能接着念后面那句「做好了」。
 */
export const finished = (risk: string | undefined, text: string): boolean =>
  risk === 'safe' || !text.includes('⚠️')

export class SkyTools {
  private tools = new Map<string, UnrealAgentTool<never>>()
  /** 这次打开以来连上过工程 */
  private connected = false

  constructor(private projectPath?: string) {}

  /** @param disabled 用户在设置里关掉的工具，Sky 也不许用 */
  async load(disabled: readonly string[]): Promise<void> {
    const all = await registry()
    this.tools = new Map(
      Object.keys(USAGE).flatMap((name) => {
        const tool = all.get(name)
        return tool && !disabled.includes(name) ? [[name, tool] as const] : []
      })
    )
  }

  /** 给提示词的清单。没连着工程就一个都不给 */
  usage(): { name: string; usage: string }[] {
    if (!this.target()) return []
    return [...this.tools.keys()].map((name) => ({ name, usage: USAGE[name] }))
  }

  /** 连着的那个工程。同时开着几个又没指定时不猜，免得改错工程 */
  target(): Target | undefined {
    const projects = projectManager.getInteractiveProjects()
    const matches = this.projectPath
      ? projects.filter((item) => isSameProjectPath(item.projectPath, this.projectPath))
      : projects
    if (matches.length !== 1 || !matches[0].projectPath) return undefined
    const [project] = matches
    if (!this.projectPath) this.projectPath = project.projectPath
    this.connected = true
    return {
      connectionId: project.connectionId,
      projectPath: project.projectPath,
      name: project.projectName
    }
  }

  /** 为什么现在没有能操作的工程 */
  private missing(): string {
    const names = projectManager.getInteractiveProjects().map((item) => item.projectName)
    return !this.projectPath && names.length > 1
      ? `同时开着 ${names.length} 个工程（${names.join('、')}），不知道要操作哪个。请用户只留一个，或者从那个工程的对话里重新打开 Sky`
      : '没有连着的 UE 工程'
  }

  /** 编辑器打开大资产时会卡住几秒，连接断开又马上连回来。等一等，不要直接说没连着 */
  private async reconnected(signal: AbortSignal): Promise<Target | undefined> {
    const deadline = Date.now() + RECONNECT_MS
    for (;;) {
      signal.throwIfAborted()
      const target = this.target()
      if (target || !this.connected || Date.now() >= deadline) return target
      await setTimeout(250, undefined, { signal })
    }
  }

  risk(name: string, args: unknown): 'safe' | 'mutating' | 'destructive' | undefined {
    const tool = this.tools.get(name)
    if (!tool) return undefined
    if (IRREVERSIBLE.has(name)) return effectiveRisk(tool.unrealBox, args)
    return effectiveRisk(tool.unrealBox, args) === 'safe' ? 'safe' : 'mutating'
  }

  async run(
    name: string,
    args: unknown,
    signal: AbortSignal,
    operation?: string
  ): Promise<SkyActResult> {
    const tool = this.tools.get(name)
    const target = await this.reconnected(signal)
    if (!tool) return { ok: false, detail: `没有 ${name} 这个工具` }
    if (!target) return { ok: false, detail: this.missing() }
    signal.throwIfAborted()
    const execute = (): ReturnType<UnrealAgentTool<never>['execute']> =>
      runWithTargetConnectionId(target, () => tool.execute(randomUUID(), args as never, signal))
    const result = await (operation
      ? skyOperation.run({ id: operation, connectionId: target.connectionId }, execute)
      : execute())
    const text = contentText(result.content.filter((part) => part.type === 'text'))
    return {
      // 移动镜头不改工程，它的 ⚠️ 是「视线被挡住」这类提醒，不是没办成
      ok: name === 'ue_focus_viewport' || finished(this.risk(name, args), text),
      detail:
        text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}…（后面省略了）` : text || '做好了'
    }
  }

  async call<T>(command: string, params: object, timeoutMs = 5_000): Promise<T | undefined> {
    const target = this.target()
    if (!target) return undefined
    return serviceManager
      .getWebSocketService()
      .callRequest<T>(command, params as Record<string, unknown>, target.connectionId, timeoutMs)
  }

  /** 现场信息里 UE 那一行：开着什么、选中了什么。带路径，好让「这个」直接能用 */
  async focus(): Promise<string> {
    const target = this.target()
    if (!target) return this.missing()
    const focus = await this.call<FocusContext>('editor.get_focus_context', {}, 1_500)
    return [`工程 ${target.name}`, ...(focus ? describeFocus(focus) : [])].join('；')
  }

  async undo(operation: string): Promise<SkyActResult & { noSteps?: true }> {
    const done = await this.call<{
      ok: boolean
      steps_requested: number
      steps_applied: number
      step_titles?: string[]
      remaining?: number
      error?: string
    }>('editor.undo_owned', { operation }, 120_000)
    if (!done || !Number.isInteger(done.steps_requested))
      return { ok: false, detail: '未收到安全撤销回执，请检查工程连接和插件版本' }
    // UAL_UndoCommands 的「其他任务插入」也回 0/0，只有明确的空事务可以略过。
    if (
      done.ok === false &&
      done.steps_requested === 0 &&
      done.steps_applied === 0 &&
      done.error === 'No steps for this operation.'
    ) {
      return { ok: false, noSteps: true, detail: done.error }
    }
    if (
      done.ok !== true ||
      done.steps_requested <= 0 ||
      done.steps_applied !== done.steps_requested
    ) {
      return {
        ok: false,
        detail: `撤销未完成，已退回 ${done.steps_applied}/${done.steps_requested} 步，栈中剩余 ${done.remaining ?? '未知'} 步。${done.error ?? ''}`
      }
    }
    return {
      ok: true,
      detail: `退回了 ${done.steps_applied} 步：${(done.step_titles ?? []).slice(0, 5).join('、')}`
    }
  }
}

export function describeFocus(focus: FocusContext): string[] {
  const list = (items: string[], total: number): string =>
    items.slice(0, 5).join('、') + (total > 5 ? ` 等 ${total} 个` : '')
  const out: string[] = []
  const editor = focus.focusedEditor
  if (editor?.name) {
    const graph = focus.focusedGraph?.name ? `，图 ${focus.focusedGraph.name}` : ''
    out.push(`正开着 ${editor.name}（${editor.path}${graph}）`)
  }
  const nodes = focus.selectedNodes ?? []
  if (nodes.length) {
    out.push(
      `选中节点 ${list(
        nodes.map((node) => node.title || node.class),
        focus.selectedNodeCount ?? nodes.length
      )}`
    )
  }
  const actors = focus.selectedActors ?? []
  if (actors.length) {
    out.push(
      `关卡里选中 ${list(
        actors.map((actor) => `${actor.label || actor.name}（${actor.class}）`),
        focus.selectedActorCount ?? actors.length
      )}`
    )
  }
  const assets = focus.contentBrowser?.selectedAssets ?? []
  if (assets.length) {
    out.push(
      `内容浏览器选中 ${list(
        assets.map((asset) => asset.path),
        focus.contentBrowser?.selectedAssetCount ?? assets.length
      )}`
    )
  }
  return out
}
