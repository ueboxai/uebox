import { z } from 'zod'
import { getCallTargetProjectPath } from '../core/projectTargetContext'
import { defineTool } from './defineTool'

export const prepareProjectTool = defineTool({
  name: 'ue_prepare_project',
  namespace: 'ue.system',
  risk: 'mutating',
  concurrency: 'sequential',
  description:
    'Start or reconnect the bound Unreal workspace for a live editor request. Reuses a running editor, checks UnrealAgentLink and waits for an engine response. No path arguments. Never opens another project. Do not call for file-only work.',
  input: z.object({}).strict(),
  execute: async (_, ctx) => {
    const root = getCallTargetProjectPath()
    if (!root) throw new Error('请打开含唯一 .uproject 的工程目录。')
    const { prepareWorkspace } = await import('../../services/project/prepareWorkspace')
    const result = await prepareWorkspace(root, ctx.signal, (text) => ctx.report({ text }))
    return { text: JSON.stringify(result), details: result }
  }
})
