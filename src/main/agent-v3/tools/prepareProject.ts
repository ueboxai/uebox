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
  input: z
    .object({
      offscreen: z
        .boolean()
        .optional()
        .describe(
          'Launch silently in the background with rendering and PIE. Reuse any live editor unchanged.'
        ),
      build: z
        .boolean()
        .optional()
        .describe(
          'Compile the registered C++ Editor target before launch. Use true after editing new native code while UE is closed. Does not close a running editor.'
        )
    })
    .strict(),
  execute: async ({ build, offscreen }, ctx) => {
    const root = getCallTargetProjectPath()
    if (!root) throw new Error('请打开含唯一 .uproject 的工程目录。')
    const { prepareWorkspace } = await import('../../services/project/prepareWorkspace')
    const result = await prepareWorkspace(
      root,
      ctx.signal,
      (text) => ctx.report({ text }),
      build,
      offscreen
    )
    return { text: JSON.stringify(result), details: result }
  }
})
