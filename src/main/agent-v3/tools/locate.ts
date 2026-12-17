import { z } from 'zod'
import { defineTool } from './defineTool'
import { callUe } from './defineUeTool'
import { PLUGIN_UPDATE_HINT } from './adapted/project/pluginUpdateHint'

const input = z
  .object({
    actor: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .optional()
      .describe('Unique actor label, name or full path in the current level.'),
    asset: z
      .string()
      .regex(/^\/Game\/[\p{L}\p{N}_/-]+(?:\.[\p{L}\p{N}_-]+)?$/u)
      .max(512)
      .optional()
      .describe('Saved Blueprint or material package or object path.'),
    node_id: z
      .string()
      .regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i)
      .optional()
      .describe('Blueprint node GUID or material expression GUID, never a positional index.')
  })
  .strict()
const actor = z.object({ name: z.string(), label: z.string(), path: z.string(), class: z.string() })
const selection = z.object({
  selectedActors: z.array(actor).min(1),
  selectedActorCount: z.number()
})
const opened = z.object({
  opened: z.object({
    path: z.string(),
    type: z.string(),
    name: z.string(),
    isModified: z.boolean().optional()
  }),
  node_id: z.string().optional(),
  graph: z.string().optional(),
  title: z.string().optional()
})

export const locateTool = defineTool<typeof input, unknown>({
  name: 'ue_locate',
  namespace: 'ue.editor',
  risk: 'mutating',
  concurrency: 'sequential',
  description:
    'Only when asked to show or locate something in UE. Select and frame one visible actor OR open a Blueprint or material, optionally highlighting a node. Changes editor focus and selection, never switches maps or saves.',
  input,
  execute: async (args, ctx) => {
    if (!!args.actor === !!args.asset || (args.node_id && !args.asset))
      throw new Error('Choose one actor or one asset with an optional node GUID.')
    let raw: unknown
    try {
      raw = await callUe('editor.locate', args, { signal: ctx.signal, timeoutMs: 30000 })
    } catch (error) {
      if (String(error).includes('Unknown method')) throw new Error(PLUGIN_UPDATE_HINT)
      throw error
    }
    const target = args.actor
    if (target) {
      const data = selection.parse(raw)
      if (!data.selectedActors.some((a) => [a.label, a.name, a.path].includes(target)))
        throw new Error('Target selection unconfirmed. Check the current level.')
      return { text: JSON.stringify(data), details: data }
    }
    const data = opened.parse(raw)
    const guid = (s?: string): string => s?.replaceAll('-', '').toLowerCase() ?? ''
    if (
      !args.asset ||
      ![data.opened.path, data.opened.path.split('.')[0]].includes(args.asset) ||
      guid(args.node_id) !== guid(data.node_id)
    )
      throw new Error('Editor target unconfirmed. Refresh the graph or selection.')
    return { text: JSON.stringify(data), details: data }
  }
})
