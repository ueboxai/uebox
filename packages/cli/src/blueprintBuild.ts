import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'

const create = 'blueprint_create'
const configure = 'blueprint_set_property'
const write = 'blueprint_apply_graph'
const compile = 'blueprint_compile'
export const buildName = 'blueprint_build'

/** Compose only permitted tools. All writes still go through the host permission and capture layers. */
export function exposeBlueprintBuild(tools: Map<string, Tool>): void {
  const base = tools.get(create)
  const graph = tools.get(write)?.inputSchema.properties
  if (!base || !graph?.nodes || !graph.connections || !tools.has(compile) || !tools.has(configure))
    return
  tools.set(buildName, {
    name: buildName,
    description:
      'New Actor Blueprint only. Create components with properties, optionally configure DefaultSceneRoot, write one EventGraph, compile and save in one call. Use blueprint_apply_graph node and wire syntax. Stops on partial results. Never rerun after partial creation.',
    inputSchema: {
      type: 'object',
      properties: {
        ...base.inputSchema.properties,
        root_properties: {
          type: 'object',
          description: 'Optional DefaultSceneRoot settings, e.g. {"Mobility":"Static"}.'
        },
        nodes: graph.nodes,
        connections: graph.connections
      },
      required: ['name', 'nodes'],
      additionalProperties: false
    }
  })
}

type Args = Record<string, unknown>
type Send = (name: string, args: Args) => Promise<CallToolResult>

function packageOf(path: unknown): string | undefined {
  if (typeof path !== 'string') return
  const [pkg, object, ...extra] = path.split('.')
  if (
    !/^\/Game(?:\/[^.\\/:]+)+$/.test(pkg) ||
    extra.length ||
    (object && object !== pkg.split('/').pop())
  )
    return
  return pkg
}

export async function buildBlueprint(args: Args, send: Send): Promise<CallToolResult> {
  const { nodes, connections, root_properties, ...asset } = args
  const receipts: Args = {}
  let stage = create
  let path: string | undefined
  let reply: CallToolResult | undefined
  const stop = (reason: string): CallToolResult => ({
    isError: true,
    content: [
      {
        type: 'text',
        text: `${Object.keys(receipts).length} succeeded / 1 failed at ${stage}. ${reason} Inspect ${path ?? 'the project'} before retrying.\n${JSON.stringify(receipts)}`
      },
      ...(reply?.content ?? [])
    ]
  })
  if (
    !Array.isArray(nodes) ||
    !nodes.length ||
    (connections !== undefined && !Array.isArray(connections)) ||
    (root_properties !== undefined &&
      (!root_properties || typeof root_properties !== 'object' || Array.isArray(root_properties)))
  )
    return stop('Invalid nodes, connections or root properties. No write started.')
  const notes: CallToolResult['content'] = []
  async function step(name: string, input: Args): Promise<Args> {
    stage = name
    reply = undefined
    reply = await send(name, input)
    if (reply.isError || !reply.structuredContent)
      throw new Error('Missing verified result or tool error.')
    // Retain separate host warnings, including incomplete task snapshots.
    notes.push(...reply.content.slice(1))
    return reply.structuredContent
  }
  try {
    const made = await step(create, asset)
    path = packageOf(made.blueprint_path)
    if (!path || made.created !== true || made.saved !== true || made.failed_count !== 0)
      return stop('Not a clean new Blueprint. No graph write attempted.')
    receipts[create] = made
    if (root_properties !== undefined) {
      const root = await step(configure, {
        blueprint_path: path,
        component_name: 'DefaultSceneRoot',
        properties: root_properties,
        auto_compile: false
      })
      if (
        root.success !== true ||
        packageOf(root.blueprint_path) !== path ||
        root.component_name !== 'DefaultSceneRoot'
      )
        return stop('Check root component properties.')
      receipts[configure] = root
    }
    const graph = await step(write, {
      blueprint_path: path,
      nodes,
      connections: connections ?? [],
      clear_existing: true,
      compile: false
    })
    if (
      packageOf(graph.blueprint_path) !== path ||
      typeof graph.created_count !== 'number' ||
      typeof graph.connection_count !== 'number'
    )
      return stop('Unexpected graph receipt.')
    receipts[write] = graph
    const result = await step(compile, { blueprint_path: path, save: true })
    if (result.success !== true || result.saved !== true || packageOf(result.path) !== path)
      return stop('Compilation or final save not verified.')
    receipts[compile] = result
    return { content: [{ type: 'text', text: JSON.stringify(receipts) }, ...notes] }
  } catch (error) {
    return stop(error instanceof Error ? error.message : String(error))
  }
}
