import { z } from 'zod'
import { currentMainLanguage } from '../../i18n'
import { getCallTargetProjectPath } from '../core/projectTargetContext'
import { taskId } from '../../services/project/taskFiles'
import { defineTool, type UnrealAgentTool } from './defineTool'

function root(): string {
  const path = getCallTargetProjectPath()
  if (!path)
    throw new Error(
      currentMainLanguage() === 'en-US'
        ? 'Open the project folder in Codex.'
        : '请在 Codex 打开具体工程目录。'
    )
  return path
}

export function taskHistoryTools(): UnrealAgentTool<never>[] {
  return [
    defineTool({
      name: 'ue_task_history',
      namespace: 'ue.system',
      risk: 'safe',
      concurrency: 'parallel',
      description:
        'Review saved Codex task snapshots for this workspace, even with UE closed. Omit task_id for recent tasks and latest details. Inspect an exact task_id for affected files, conflicts and can_restore. Does not include unsaved edits or direct filesystem changes.',
      input: z
        .object({ task_id: taskId.optional(), offset: z.number().int().nonnegative().optional() })
        .strict(),
      execute: async ({ task_id, offset }) => {
        const { history } = await import('../../services/project/taskHistory')
        const data = await history(root(), task_id, offset)
        return { text: JSON.stringify(data), details: data }
      }
    }),
    defineTool({
      name: 'ue_restore_task',
      namespace: 'ue.system',
      risk: 'destructive',
      concurrency: 'sequential',
      description:
        'Only on explicit user request to roll back a saved task. First inspect ue_task_history for that task_id. Restores ALL recorded files, removing files created by the task. If open, clean UE will close and reopen. Dirty editors and changed files block the entire operation. Never force, retry blindly or work around conflicts.',
      input: z.object({ task_id: taskId }).strict(),
      execute: async ({ task_id }, ctx) => {
        const { restoreTask } = await import('../../services/project/taskHistory')
        const data = await restoreTask(root(), task_id, ctx.signal)
        return { text: JSON.stringify(data), details: data }
      }
    })
  ] as unknown as UnrealAgentTool<never>[]
}
