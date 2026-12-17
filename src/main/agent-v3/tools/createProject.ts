import { z } from 'zod'
import { getCallTargetProjectPath, getTargetConnectionId } from '../core/projectTargetContext'
import { defineTool } from './defineTool'

export const createProjectTool = defineTool({
  name: 'ue_create_project',
  namespace: 'ue.system',
  risk: 'mutating',
  concurrency: 'sequential',
  description:
    'Only for an explicit request to create a new Unreal third-person game in this empty workspace. Uses a local engine template, registers it and adds the project connection plugin. No path, download, shell, or editor launch. Blueprint by default. For native gameplay set cpp:true, write the game using Codex in Source, then call ue_prepare_project with build:true.',
  input: z
    .object({
      name: z
        .string()
        .regex(/^[A-Za-z][A-Za-z0-9_]{0,19}$/)
        .optional()
        .describe(
          'Optional internal Unreal project name. Defaults to the folder name if valid, otherwise ThirdPersonGame.'
        ),
      cpp: z.boolean().optional(),
      engine: z
        .string()
        .regex(/^5\.\d+$/)
        .optional()
        .describe('Installed engine version, e.g. 5.7. Omit for newest available template.')
    })
    .strict(),
  execute: async (options, ctx) => {
    const root = getCallTargetProjectPath()
    if (!root || getTargetConnectionId()) throw new Error('Open an empty local directory in Codex.')
    const { createWorkspace } = await import('../../services/project/newWorkspace')
    const details = await createWorkspace(root, options, ctx.signal)
    return { text: JSON.stringify(details), details }
  }
})
