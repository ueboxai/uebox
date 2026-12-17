import { z } from 'zod'
import { getCallTargetProjectPath } from '../core/projectTargetContext'
import { defineTool, type UnrealAgentTool } from './defineTool'
import type { Delivery } from '../../services/project/delivery'

async function bound(): Promise<string> {
  const root = getCallTargetProjectPath()
  if (!root) throw new Error('Open the project in Codex first.')
  const { workspaceFile } = await import('../../services/project/prepareWorkspace')
  return workspaceFile(root)
}
function receipt(job?: Delivery): { text: string; details: Record<string, unknown> } {
  const details = job
    ? {
        ...job,
        ...(job.status === 'running'
          ? { next: 'Poll ue_delivery_status until ready or failed.' }
          : {})
      }
    : { status: 'none' }
  return { text: JSON.stringify(details), details }
}
export function deliveryTools(): UnrealAgentTool<never>[] {
  return [
    defineTool({
      name: 'ue_deliver',
      namespace: 'ue.system',
      risk: 'mutating',
      concurrency: 'sequential',
      description:
        'Only for an explicit request to package this trusted project. Build the saved Win64 Development game, cook maps, create a ZIP and test-launch locally. No upload. No need to start UE. Omit arguments to start or rejoin a running build. Poll ue_delivery_status until finished. Pass cancel_id only to cancel that job at user request.',
      input: z.object({ cancel_id: z.string().uuid().optional() }).strict(),
      execute: async ({ cancel_id }, ctx) => {
        const project = await bound()
        const { startDelivery, deliveryStatus } = await import('../../services/project/delivery')
        ctx.signal?.throwIfAborted()
        return receipt(
          cancel_id
            ? await deliveryStatus(project, 5, cancel_id, ctx.signal)
            : await startDelivery(project)
        )
      }
    }),
    defineTool({
      name: 'ue_delivery_status',
      namespace: 'ue.system',
      risk: 'safe',
      concurrency: 'parallel',
      description:
        'Latest local delivery for this project, including after reconnect. Wait up to 30 seconds per poll. Only ready confirms creation and launch of this build. Link the whole ZIP, executable and report. Historical results do not prove current files or gameplay.',
      input: z.object({ wait_seconds: z.number().int().min(0).max(30).optional() }).strict(),
      execute: async ({ wait_seconds }, ctx) => {
        const { deliveryStatus } = await import('../../services/project/delivery')
        return receipt(
          await deliveryStatus(await bound(), wait_seconds ?? 0, undefined, ctx.signal)
        )
      }
    })
  ] as unknown as UnrealAgentTool<never>[]
}
