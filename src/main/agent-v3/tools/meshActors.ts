import { z } from 'zod'
import { defineTool, type UnrealAgentTool } from './defineTool'
import { callUe } from './defineUeTool'

const query = z
  .object({
    mesh: z.string().trim().min(1).describe('Exact Static Mesh name or package/object path.'),
    near: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Unique actor label, class (BP_Name_C) or full actor path. Default world origin.'),
    limit: z.number().int().min(1).max(50).optional()
  })
  .strict()
const replace = z
  .object({
    paths: z
      .array(z.string().min(1))
      .min(1)
      .max(50)
      .refine((paths) => new Set(paths).size === paths.length),
    mesh: z
      .string()
      .regex(/^\/.+\.[^./]+$/)
      .describe('Exact mesh object path from ue_find_mesh_actors.'),
    blueprint_path: z
      .string()
      .regex(/^\/Game(?:\/[^./\\:]+)+$/)
      .describe('Compiled Actor Blueprint package, without object suffix.')
  })
  .strict()
const row = z
  .object({ path: z.string().min(1), transform: z.object({}).passthrough() })
  .passthrough()
const found = z.object({
  origin: z.object({}).passthrough().optional(),
  total: z.number().int().nonnegative(),
  actors: z.array(
    row.extend({
      mesh: z.string(),
      distance_cm: z.number().nonnegative(),
      replaceable: z.boolean()
    })
  )
})
const receipt = z.object({
  level: z.string(),
  dirty: z.boolean(),
  failed_count: z.number().int().nonnegative(),
  actors: z.array(
    row.extend({
      original: z.string(),
      original_hidden: z.boolean(),
      original_collision_off: z.boolean(),
      transform_matches: z.boolean()
    })
  )
})

export function meshActorTools(): UnrealAgentTool<never>[] {
  return [
    defineTool({
      name: 'ue_find_mesh_actors',
      namespace: 'ue.actor',
      risk: 'safe',
      concurrency: 'parallel',
      description:
        'Find standalone StaticMeshActors in the loaded editor level by mesh. Sorted by 3D actor-origin distance. Returns total, nearest transforms, materials and exact paths for replacement. No level dump.',
      input: query,
      execute: async (input: z.infer<typeof query>, ctx) => {
        const data = found.parse(await callUe('actor.find_mesh', input, { signal: ctx.signal }))
        return { text: JSON.stringify(data), details: data }
      }
    }),
    defineTool({
      name: 'ue_replace_mesh_actors',
      namespace: 'ue.actor',
      risk: 'mutating',
      concurrency: 'sequential',
      description:
        'Only for authorized in-place replacements. Spawn one compiled Blueprint per exact path from ue_find_mesh_actors, preserve transforms, hide originals and disable their collision. Current editable level only. Save with ue_save.',
      input: replace,
      execute: async (input: z.infer<typeof replace>, ctx) => {
        const data = receipt.parse(
          await callUe('actor.replace_mesh', input, { signal: ctx.signal })
        )
        if (
          data.actors.length !== input.paths.length ||
          data.actors.some((a, i) => a.original !== input.paths[i])
        )
          throw new Error('Unexpected replacement targets. Inspect the level before retrying.')
        const failures = data.actors.flatMap((a) => {
          const reasons = [
            !a.original_hidden && 'original visible',
            !a.original_collision_off && 'collision active',
            !a.transform_matches && 'transform mismatch'
          ].filter(Boolean)
          return reasons.length ? [a.original + ' ' + reasons.join(', ')] : []
        })
        if (failures.length !== data.failed_count)
          throw new Error('Inconsistent replacement receipt. Inspect the level before retrying.')
        const summary = [
          `${data.actors.length - failures.length} succeeded / ${failures.length} failed`,
          ...failures
        ].join('\n')
        if (failures.length === data.actors.length) throw new Error(summary)
        return { text: summary + '\n' + JSON.stringify(data), details: data }
      }
    })
  ] as unknown as UnrealAgentTool<never>[]
}
