import { z } from 'zod'
import { defineTool, type UnrealAgentTool } from './defineTool'
import { callUe } from './defineUeTool'
import { PLUGIN_UPDATE_HINT } from './adapted/project/pluginUpdateHint'

import {
  changeId,
  blueprintPath,
  blueprintHistory,
  blueprintRestored
} from './blueprintChangeResult'

const query = z
  .object({
    blueprint_path: blueprintPath
      .optional()
      .describe('蓝图包路径，如 /Game/Doors/BP_Door。省略时看整个工程。'),
    change_id: changeId.optional().describe('指定历史记录。省略时展开最新一笔。'),
    summary: z
      .boolean()
      .optional()
      .describe(
        '日常核验用 true，一次返回各笔变更分类计数和 ID，不展开 diff。恢复前按 ID 读取明细。'
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .max(511)
      .optional()
      .describe('查看下一页时传回同一 change_id 和 next_offset。')
  })
  .strict()
const restore = z
  .object({ change_id: changeId.describe('先通过 blueprint_changes 确认要恢复的记录。') })
  .strict()

async function request(method: string, params: Record<string, unknown>): Promise<unknown> {
  try {
    return await callUe(method, params, { timeoutMs: 30000 })
  } catch (error) {
    if (String(error).includes('Unknown method'))
      throw new Error('当前插件不支持蓝图修改记录。' + PLUGIN_UPDATE_HINT)
    throw error
  }
}

export function blueprintChangeTools(): UnrealAgentTool<never>[] {
  return [
    defineTool({
      name: 'blueprint_changes',
      namespace: 'ue.blueprint',
      risk: 'safe',
      concurrency: 'parallel',
      description:
        '查看本次启动 UE 编辑器后自动记录的最近 32 笔蓝图工具修改。无需手动创建快照。默认展开最新一笔，按节点 GUID 对比节点、连线、引脚、默认值、组件属性和布局。每页 25 项，最多保留 512 项，truncated 表示不完整。恢复前用 change_id 核对 can_restore 和差异。',
      input: query,
      execute: async (input: z.infer<typeof query>) => {
        if (input.summary && input.offset !== undefined) throw new Error('摘要不支持翻页。')
        if (input.offset && !input.change_id)
          throw new Error('翻页必须传回 change_id，避免读到其他修改。')
        const data = blueprintHistory.parse(await request('blueprint.changes', input))
        const first = data.changes[0]
        if (
          (input.change_id &&
            (first?.change_id !== input.change_id || data.changes.length !== 1)) ||
          data.changes.some(
            (c) =>
              input.blueprint_path &&
              c.blueprint_path.toLowerCase() !== input.blueprint_path.toLowerCase()
          ) ||
          (first &&
            ((!first.diff && !(input.summary && first.counts)) || first.can_restore === undefined))
        ) {
          throw new Error('修改记录与请求不一致，请重新查询。')
        }
        return {
          text: JSON.stringify(data),
          details: data
        }
      }
    }),
    defineTool({
      name: 'blueprint_restore_change',
      namespace: 'ue.blueprint',
      risk: 'destructive',
      concurrency: 'sequential',
      description:
        '仅在用户要求恢复时使用。按 blueprint_changes 返回的 change_id 恢复一笔蓝图修改并回读核验。只允许栈顶独立事务，遇到后续修改、工程不匹配或过期请停止，不要改用批量撤销。恢复后按需编译、验证和保存。',
      input: restore,
      execute: async (input: z.infer<typeof restore>) => {
        const result = blueprintRestored.safeParse(await request('blueprint.restore_change', input))
        if (!result.success || result.data.change_id !== input.change_id) {
          throw new Error('无法核实恢复结果，请读取蓝图当前状态，不要重复撤销。')
        }
        return { text: JSON.stringify(result.data), details: result.data }
      }
    })
  ] as unknown as UnrealAgentTool<never>[]
}
