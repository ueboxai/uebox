import { z } from 'zod'

export const changeId = z.string().regex(/^[a-f0-9]{32}$/i)
export const blueprintPath = z.string().regex(/^\/[^./\\:]+(?:\/[^./\\:]+)+$/)

const row = z.object({
  kind: z.string(),
  target: z.string(),
  change: z.enum(['added', 'removed', 'changed']),
  before: z.string().optional(),
  after: z.string().optional(),
  truncated: z.boolean().optional()
})

export const blueprintHistory = z.object({
  changes: z.array(
    z.object({
      change_id: changeId,
      blueprint_path: blueprintPath,
      action: z.string(),
      time: z.string(),
      total: z.number().int().positive(),
      counts: z.record(z.string(), z.number().int().positive()).optional(),
      restored: z.boolean(),
      can_restore: z.boolean().optional(),
      blocked_reason: z.string().optional(),
      diff: z.array(row).optional(),
      next_offset: z.number().int().optional(),
      truncated: z.boolean().optional()
    })
  )
})
export const blueprintRestored = z.object({
  change_id: changeId,
  blueprint_path: blueprintPath,
  restored: z.literal(true),
  dirty: z.boolean()
})
