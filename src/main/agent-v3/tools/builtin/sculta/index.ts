import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { getSessionProjectPath, getTargetProjectPath } from '../../../core/projectTargetContext'
import { isSameProjectPath } from '../../../core/projectPathKey'
import { defineTool, type UnrealAgentTool } from '../../defineTool'
import { assertPathAllowed } from '../pathBoundary'
import { buildMesh, digest, resourceRoot } from './engine'

const identifier = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/)
  .refine((s) => !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s))
const common = {
  name: identifier.describe('Stable ASCII asset identifier, e.g. SM_Grille. Keep on edits.'),
  local: z
    .boolean()
    .optional()
    .describe(
      'Use the Documents library even with a bound UE project. Without a project this is automatic.'
    )
}
const input = z.object({
  ...common,
  name: common.name.optional(),
  action: z.enum(['list', 'read', 'build']),
  code: z
    .string()
    .trim()
    .min(1)
    .max(64000)
    .optional()
    .describe(
      'Complete Sculta-Pipe source, centimetres, Z up. All public parts form one static mesh.'
    ),
  base_revision: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('0 for new models. On edits use the latest revision returned by read.'),
  pivot: z
    .enum(['base', 'center', 'origin'])
    .optional()
    .describe(
      'Default bottom centre. origin preserves the modeled origin. Omit on edits to retain.'
    )
})
const commitInput = z.object({ ...common, revision: z.number().int().positive() })
const manifest = z.object({
  pivot: z.enum(['base', 'center', 'origin']),
  meshHash: z.string(),
  sourceHash: z.string(),
  sizeCm: z.array(z.number()).length(3),
  triangles: z.number().int().positive(),
  materials: z.array(z.string())
})

function projectRoot(): string | undefined {
  const session = getSessionProjectPath()
  const active = getTargetProjectPath()
  if (session && active && !isSameProjectPath(session, active))
    throw new Error('UE project differs from the bound session')
  const path = session || active
  return path ? resolve(/\.uproject$/i.test(path) ? dirname(path) : path) : undefined
}

async function check(path: string, kind: 'file' | 'directory', max = 0): Promise<void> {
  const entry = await lstat(path)
  if (
    entry.isSymbolicLink() ||
    (kind === 'file' ? !entry.isFile() || entry.size > max : !entry.isDirectory())
  ) {
    throw new Error('Unexpected Sculta path or size: ' + path)
  }
}

async function directory(
  project: string | undefined,
  name?: string,
  create = false
): Promise<string> {
  let path = project ?? (await import('electron')).app.getPath('documents')
  for (const segment of [
    ...(project ? ['SourceArt'] : []),
    'UnrealBox',
    'Sculta',
    ...(name ? [name] : [])
  ]) {
    path = join(path, segment)
    const denied = assertPathAllowed(path, create ? 'write' : 'read')
    if (denied) throw new Error(denied)
    if (create)
      await mkdir(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
    await check(path, 'directory')
  }
  return path
}

async function latest(path: string): Promise<number> {
  let n = 0
  for (const file of await readdir(path, { withFileTypes: true })) {
    if (file.isDirectory() && /^r[1-9]\d{0,8}$/.test(file.name))
      n = Math.max(n, Number(file.name.slice(1)))
  }
  return n
}

type Revision = z.infer<typeof manifest> & {
  name: string
  revision: number
  source_path: string
  model_path?: string
  code: string
  sourceChanged: boolean
}

async function readRevision(path: string, name: string, revision: number): Promise<Revision> {
  const dir = join(path, 'r' + revision)
  await check(dir, 'directory')
  const source = join(dir, name + '.sculta')
  const model = join(dir, name + '.glb')
  const record = join(dir, 'manifest.json')
  await check(record, 'file', 1024 * 1024)
  await check(source, 'file', 256000)
  const info = manifest.parse(JSON.parse(await readFile(record, 'utf8')))
  const code = await readFile(source, 'utf8')
  // The editable source remains usable even when an export was removed.
  let valid = false
  try {
    await check(model, 'file', 128 * 1024 * 1024)
    valid = digest(await readFile(model)) === info.meshHash
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return {
    name,
    revision,
    ...info,
    source_path: source,
    model_path: valid ? model : undefined,
    code,
    sourceChanged: digest(code) !== info.sourceHash
  }
}

const modelTool = defineTool({
  name: 'sculta_model',
  namespace: 'box',
  input,
  risk: 'mutating',
  riskFor: ({ action }) => (action === 'build' ? 'mutating' : 'safe'),
  concurrency: 'sequential',
  description: `内置本地参数化 3D 建模、机械道具、硬表面、建筑构件、倒角开孔、模型预览与改尺寸。无需 Blender、账号或联网。Use sculta-modeling skill. list 列模型，read 读取可编辑源和 revision，build 用完整 Sculta-Pipe 建模，所有命名零件合并为一件。例：plate=box(120,60,8) | bevel("all",1,3) | cut(cyl(10,12)) | unwrap()。多视图和 GLB 自动展示。通知用户实际尺寸，导入或更新使用 ue_import_sculta。保留同名旧版。`,
  async execute(args, { signal }) {
    const project = args.local ? undefined : projectRoot()
    const local = !project
    const { action, name } = args
    if (action === 'list') {
      const models: { name: string; revision: number }[] = []
      try {
        const dir = await directory(project)
        for (const file of await readdir(dir, { withFileTypes: true })) {
          if (!file.isDirectory() || !identifier.safeParse(file.name).success) continue
          const revision = await latest(join(dir, file.name))
          if (revision) models.push({ name: file.name, revision })
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
      return { text: JSON.stringify({ local, models }) }
    }
    if (!name) throw new Error('name required')
    const path = await directory(project, name, action === 'build')
    const current = await latest(path)
    if (action === 'read') {
      if (!current) throw new Error('Model not found')
      const info = await readRevision(path, name, current)
      const rebuild = !info.model_path || info.sourceChanged
      return {
        text: JSON.stringify({ local, ...info, rebuild }),
        details: rebuild ? undefined : info
      }
    }
    if (!args.code || current !== (args.base_revision ?? 0))
      throw new Error(
        'Provide code and current base_revision. Read the model before editing. Current revision: ' +
          current
      )
    // Persist the units too: standalone Sculta defaults to metres.
    const code = /^units\s*\(/.test(args.code) ? args.code : 'units("cm")\n' + args.code
    const pivot = args.pivot ?? (current ? (await readRevision(path, name, current)).pivot : 'base')
    const revision = current + 1
    const stage = await mkdtemp(join(path, '.build-'))
    try {
      const { geometry, report, png } = await buildMesh(
        await resourceRoot(),
        stage,
        name,
        code,
        pivot,
        signal
      )
      const metadata = { ...geometry, sourceHash: digest(code), pivot }
      await writeFile(join(stage, name + '.sculta'), code, { flag: 'wx' })
      await writeFile(join(stage, 'manifest.json'), JSON.stringify(metadata, null, 2), {
        flag: 'wx'
      })
      signal?.throwIfAborted()
      // A non-empty revision directory cannot be replaced by a concurrent rename.
      const target = join(path, 'r' + revision)
      // On Windows the just-closed child can briefly hold its working directory open.
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(stage, target)
          break
        } catch (error) {
          if (
            process.platform !== 'win32' ||
            (error as NodeJS.ErrnoException).code !== 'EPERM' ||
            attempt >= 4 ||
            (await latest(path)) !== current
          )
            throw error
          await delay(50 * 2 ** attempt, undefined, { signal })
        }
      }
      const { code: savedCode, ...info } = await readRevision(path, name, revision)
      if (!info.model_path) throw new Error('GLB verification failed. Read the latest revision.')
      if (savedCode !== code)
        throw new Error('Source changed during build. Read the latest revision.')
      const details = { success: true, local, ...info }
      return {
        details,
        text:
          JSON.stringify(details) +
          '\n' +
          report +
          '\n对于单个实心板上的独立贯穿孔，g 应等于通孔总数。孔合并时检查排列方向的刀具宽度是否小于间距。预览已自动展示，符合要求即可停止试建。',
        images: [{ data: png, mimeType: 'image/png' }]
      }
    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 3 })
    }
  }
})

const importTool = defineTool({
  name: 'ue_import_sculta',
  namespace: 'ue.content',
  input: commitInput,
  risk: 'mutating',
  concurrency: 'sequential',
  description:
    '将 sculta_model 已预览的最新版本导入当前 UE 工程，或更新同名 Sculta 静态网格，按槽名保留 UE 材质。传建模回执里的 name、revision、local。只写 /Game/UnrealBox/Sculta 下本工具管理的资产，返回实际资产路径、尺寸和材质。不会自动摆放。',
  async execute({ name, revision, local }, { signal }) {
    const project = projectRoot()
    if (!project) throw new Error('Select the target UE project first')
    const path = await directory(local ? undefined : project, name)
    if (revision !== (await latest(path)))
      throw new Error('Stale revision. Read and preview the latest model before import.')
    const asset = await readRevision(path, name, revision)
    if (!asset.model_path) throw new Error('GLB missing or changed. Rebuild before import.')
    if (asset.sourceChanged) throw new Error('Source changed. Build a new revision first.')
    const script = await readFile(join(await resourceRoot(), 'import_mesh.py'), 'utf8')
    const request = {
      project,
      name,
      revision,
      local: !!local,
      path: asset.model_path,
      hash: asset.meshHash,
      size: asset.sizeCm,
      pivot: asset.pivot
    }
    const { runEditorPython } = await import('../../../core/editorPython')
    const result = await runEditorPython(
      `_sculta_ctx={'request': ${JSON.stringify(JSON.stringify(request))}}
exec(${JSON.stringify(script)}, _sculta_ctx)
output_data=_sculta_ctx['receipt']
del _sculta_ctx`,
      'Sculta ' + name,
      300000,
      signal
    )
    const output = result.output
    if (!result.success || !output?.asset_path || !output.saved)
      throw new Error(result.error || 'Unconfirmed UE import. Inspect the target before retrying.')
    return { text: JSON.stringify(output), details: output }
  }
})

export const scultaTools = [modelTool, importTool] as unknown as UnrealAgentTool<never>[]
