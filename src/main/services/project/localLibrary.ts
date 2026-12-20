import { createHash } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import { getDatabaseManager, getPublicDatabase } from '../../sqliteDataBase'
import type { VaultInfo } from '../../sqliteDataBase/VaultManager'
import {
  type AssetData,
  getAssetDataByKey,
  getAssetDataBySoftPath
} from '../../sqliteDataBase/models/assetData'
import { getAssetRowsByIds, rankedSearchVault } from '../../sqliteDataBase/models/assetRankedSearch'
import { runAcrossVaults } from '../../agent-v3/tools/adapted/asset/vaultScope'
import { callUe } from '../../agent-v3/tools/defineUeTool'
import { getTargetConnectionId } from '../../agent-v3/core/projectTargetContext'
import { readUeJsonFile } from '../../utils/ueTextFile'
import UnrealPathManager from '../../utils/UnrealPathManager'
import {
  compareAssetToResolvedProjectEngineVersion,
  resolveProjectEngineVersion
} from '../../ipc/projectEngineVersion'
import { readPackageImports } from './packageImports'
import { checked, digest } from './taskFiles'
import { taskCapture } from './taskCapture'
import { workspaceFile } from './prepareWorkspace'

const formats = new Set([
  '.uasset',
  '.png',
  '.jpg',
  '.jpeg',
  '.tga',
  '.exr',
  '.hdr',
  '.bmp',
  '.tif',
  '.tiff',
  '.fbx',
  '.obj',
  '.gltf',
  '.glb',
  '.wav'
])
const hash = (s: string): string => createHash('sha256').update(s).digest('hex')
const sourceOf = (vault: VaultInfo, a: AssetData): string =>
  String((vault.vaultType === 'reference' ? a.originPath : a.filePath) ?? '')
const token = (vault: VaultInfo, a: AssetData): string =>
  hash(
    JSON.stringify([
      vault.id,
      a.assetKey,
      a.assetName,
      sourceOf(vault, a),
      a.softPath,
      a.modifiedTime
    ])
  )
const isLocal = (path: string): boolean => !!path && !/^(?:[\\/]{2}|[a-z]{2,}:)/i.test(path)
const packageName = (path: string): string => {
  const name = path.replace(/\.([^./]+)$/, '')
  if (
    !/^\/Game(?:\/[\p{L}\p{N}_-]+)+$/u.test(name) ||
    (name !== path && path !== name + '.' + basename(name))
  )
    throw new Error('Unsupported local package path. Use a saved /Game asset.')
  return name
}
export async function localSource(vault: VaultInfo, a: AssetData): Promise<string> {
  const path = sourceOf(vault, a)
  if (!isLocal(path) || !isLocal(vault.path) || !['reference', 'backup'].includes(vault.vaultType))
    throw new Error('Only files in a local library can be used.')
  const file = resolve(vault.path, path)
  const base = vault.vaultType === 'reference' ? dirname(file) : resolve(vault.path)
  const rel = relative(base, file)
  if (!rel || rel.split(sep).includes('..') || isAbsolute(rel) || !isLocal(file))
    throw new Error('File outside library.')
  const real = await fs.realpath(file)
  // Compare against the canonical root: realpath expands 8.3 short names (C:\Users\RUNNER~1)
  // and the root's own junctions; links inside the library are still rejected by checked().
  const expected = await checked(await fs.realpath(base), rel.split(sep).join('/'))
  if (real !== expected || !(await fs.stat(file)).isFile())
    throw new Error('Missing or redirected library file.')
  return real
}

interface Hit {
  ref: string
  library: string
  name: string
  kind: string
  format: string
  version?: string
  package?: string
  supported: boolean
}
export function findLocal(
  db: Database.Database,
  vault: VaultInfo,
  query: string,
  limit: number,
  publicDb?: Database.Database
): Hit[] {
  const result = rankedSearchVault(db, {
    query,
    need: limit,
    filter: { showDependencies: false },
    publicDb
  })
  const ids = result?.hits.map((h) => h.id) ?? []
  const byId = new Map(getAssetRowsByIds(db, ids).map((a) => [a.id, a]))
  const rows = ids.map((id) => byId.get(id)).filter((a): a is AssetData => !!a)
  // Short terms, newly indexed assets and legacy vaults may have no FTS hits.
  if (rows.length < limit) {
    const extra = db
      .prepare(
        'SELECT * FROM assetData WHERE isDelete=0 AND COALESCE(isDependency,0)=0 AND (instr(lower(assetName),lower(?))>0 OR instr(lower(className),lower(?))>0 OR instr(lower(assetType),lower(?))>0) ORDER BY assetName,id LIMIT ?'
      )
      .all(query, query, query, limit) as AssetData[]
    rows.push(...extra.filter((a) => !byId.has(a.id)))
  }
  return rows.slice(0, limit).map((a) => {
    const path = sourceOf(vault, a)
    const format = extname(path).toLowerCase()
    return {
      ref: vault.id + '/' + a.assetKey + '/' + token(vault, a),
      library: vault.name,
      name: a.assetName,
      kind: String(a.className || a.assetType || a.classKey || ''),
      format,
      version: a.engineVersion,
      package: a.softPath?.startsWith('/Game/') ? a.softPath : undefined,
      supported:
        formats.has(format) &&
        isLocal(path) &&
        (format !== '.uasset' || !!a.softPath?.startsWith('/Game/'))
    }
  })
}
export async function searchLocal(
  project: string,
  query: string,
  limit: number,
  library?: string
): Promise<Record<string, unknown>> {
  await workspaceFile(project)
  const scope = await runAcrossVaults(
    library,
    (db, v) => findLocal(db, v, query, limit, getPublicDatabase()),
    { localOnly: true }
  )
  if (scope.error) throw new Error(scope.error)
  const current = getDatabaseManager().getVaultManager().getCurrentVault()?.id
  const hits = scope.runs.flatMap((r) =>
    (r.value ?? []).map((hit) => ({ ...hit, active: r.vault.id === current }))
  )
  const priority = (a: Hit): number =>
    Number(a.name.toLowerCase().includes(query.toLowerCase())) + Number(a.supported)
  hits.sort((a, b) => priority(b) - priority(a))
  return {
    libraries: scope.runs.filter((r) => r.value).map((r) => r.vault.name),
    skipped: scope.skippedVaults,
    unavailable: scope.runs.filter((r) => r.error).map((r) => r.vault.name),
    results: hits.slice(0, limit),
    more: hits.length > limit || scope.runs.some((r) => r.value?.length === limit)
  }
}

interface Part {
  source: string
  target: string
  path: string
  checksum: string
}
export async function planLocalPackages(
  project: string,
  main: AssetData,
  vault: VaultInfo,
  lookup: (name: string) => AssetData | undefined,
  read = readPackageImports
): Promise<Part[]> {
  const root = dirname(project)
  const descriptor = await readUeJsonFile<{ EngineAssociation?: string }>(project)
  const version = await resolveProjectEngineVersion(descriptor.EngineAssociation, UnrealPathManager)
  const files: Part[] = []
  const queue = [packageName(main.softPath ?? '')]
  const seen = new Set<string>()
  for (const name of queue) {
    if (seen.has(name)) continue
    seen.add(name)
    if (seen.size > 5000) throw new Error('Dependency graph exceeds 5000 packages.')
    const asset = name === queue[0] ? main : lookup(name)
    const base = 'Content/' + name.slice(6)
    if (!asset) {
      const existing = await checked(root, base + '.uasset')
      if ((await fs.stat(existing).catch(() => null))?.isFile()) continue
      throw new Error('Missing dependency ' + name)
    }
    if (compareAssetToResolvedProjectEngineVersion(asset.engineVersion, version).comparison > 0)
      throw new Error('Asset needs a newer engine: ' + name)
    const source = await localSource(vault, asset)
    if (extname(source).toLowerCase() !== '.uasset' || packageName(asset.softPath ?? '') !== name)
      throw new Error('Not a matching asset package: ' + name)
    const deps = await read(source, { selfSoftPath: name })
    if (!deps) throw new Error('Unreadable package: ' + name)
    for (const dep of deps) queue.push(packageName(dep))
    // Check every destination before creating anything, including same-size
    // changes that the normal interactive fast path can skip.
    for (const ext of ['.uexp', '.ubulk', '.uptnl', '.uasset']) {
      const path = base + ext
      const target = await checked(root, path)
      const part = ext === '.uasset' ? source : source.slice(0, -7) + ext
      const stat = await fs.lstat(part).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e
        return null
      })
      if (stat && !stat.isFile()) throw new Error('Unsafe package part: ' + path)
      const checksum = stat ? await digest(part, 'md5') : null
      const old = await digest(target, 'md5')
      if (old && old !== checksum)
        throw new Error('Different file exists, nothing overwritten: ' + path)
      if (!old && checksum) files.push({ source: part, target, path, checksum })
    }
  }
  return files
}

async function describe(
  path: string,
  signal?: AbortSignal
): Promise<{ path: string; kind: string; package: string; spawn?: { asset_id: string } }> {
  const name = packageName(path)
  for (let i = 0; i < 12; i++) {
    signal?.throwIfAborted()
    const row = await callUe<{ path: string; class: string; package: string }>(
      'content.describe',
      { path: name, include_dependencies: false, include_referencers: false },
      { timeoutMs: 8000, signal }
    ).catch(() => null)
    if (row?.package === name && row.path && row.class && row.class !== 'Package')
      return {
        path: row.path,
        package: row.package,
        kind: row.class,
        ...(row.class === 'StaticMesh' ? { spawn: { asset_id: row.path } } : {})
      }
    await delay(350, undefined, { signal })
  }
  throw new Error('UE did not confirm the imported asset. Inspect Content before retrying: ' + name)
}

export async function importLocal(
  root: string,
  ref: string,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const project = await workspaceFile(root)
  const manager = getDatabaseManager().getVaultManager()
  const [vaultId, key, stamp] = ref.split('/')
  const current = manager.getCurrentVault()
  if (
    current?.id !== vaultId ||
    !['backup', 'reference'].includes(current.vaultType) ||
    !isLocal(current.path)
  )
    throw new Error(
      'Activate the matching local library in Unreal Box, then search again. No library was switched.'
    )
  const connection = getTargetConnectionId()
  if (!connection) throw new Error('Start the bound editor first.')
  return manager.withVaultDatabase(vaultId, async (db, vault) => {
    const asset = getAssetDataByKey(db, key)
    if (!asset || token(vault, asset) !== stamp)
      throw new Error('Asset changed or removed. Search the library again.')
    const file = await localSource(vault, asset)
    const format = extname(file).toLowerCase()
    if (!formats.has(format)) throw new Error('Unsupported local asset format.')
    const check = async (): Promise<void> => {
      signal?.throwIfAborted()
      if (
        manager.getCurrentVault()?.id !== vaultId ||
        connection !== getTargetConnectionId() ||
        project !== (await workspaceFile(root))
      )
        throw new Error('Workspace or library changed. Check before resuming.')
    }
    const capture = taskCapture.getStore()
    if (!capture?.created || capture.connectionId !== connection)
      throw new Error('A bound Codex task is required to import assets.')
    const clean = async (matches: (name: string) => boolean): Promise<void> => {
      const dirty = await callUe<{
        ok: boolean
        touched: { package: string }[]
        other: { package: string }[]
        unsavable: string[]
      }>('editor.get_dirty', {}, { signal, timeoutMs: 10000 })
      if (
        !dirty?.ok ||
        [...dirty.touched, ...dirty.other]
          .map((d) => d.package)
          .concat(dirty.unsavable)
          .some(matches)
      )
        throw new Error('Check unsaved editor content before importing.')
    }
    if (format === '.uasset') {
      const plan = await planLocalPackages(project, asset, vault, (name) =>
        getAssetDataBySoftPath(db, name)
      )
      await check()
      const names = new Set(
        plan.map((p) => ('/Game/' + p.path.slice(8).split('.')[0]).toLowerCase())
      )
      names.add(packageName(asset.softPath ?? '').toLowerCase())
      await clean((name) => names.has(name.toLowerCase()))
      // Commit sidecars before their primary and dependencies before the root.
      const ordered = plan
        .filter((p) => !p.path.endsWith('.uasset'))
        .concat(plan.filter((p) => p.path.endsWith('.uasset')).reverse())
      for (const p of ordered) {
        signal?.throwIfAborted()
        await checked(dirname(project), p.path)
        await fs.mkdir(dirname(p.target), { recursive: true })
        await fs.copyFile(p.source, p.target, constants.COPYFILE_EXCL)
        capture.created.push({ path: p.path, backup: '', after: p.checksum })
        if ((await digest(p.target, 'md5')) !== p.checksum)
          throw new Error('Copy verification failed. Inspect task history.')
      }
      await check()
      return {
        source: asset.assetName,
        copied: ordered.length,
        assets: [await describe(asset.softPath ?? '', signal)]
      }
    }
    const dest = '/Game/UnrealBox/Local/A_' + hash(ref).slice(0, 20)
    await clean((name) => name.toLowerCase().startsWith(dest.toLowerCase() + '/'))
    const folder = await checked(dirname(project), 'Content/' + dest.slice(6))
    if (
      (
        await fs.readdir(folder).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== 'ENOENT') throw e
          return []
        })
      ).length
    )
      throw new Error(
        'Import folder already has files. Inspect ' + dest + ' and reuse the existing assets.'
      )
    await check()
    const { importExternalFilesToProject } = await import('../../ipc/projectImport')
    const result = await importExternalFilesToProject({
      files: [file],
      destinationPath: dest,
      overwrite: false,
      targetConnectionId: connection
    })
    if (!result.success || !result.imported?.length)
      throw new Error(result.error || 'UE did not confirm import. Inspect ' + dest)
    const assets: Awaited<ReturnType<typeof describe>>[] = []
    for (const item of result.imported) {
      if (!item.path.startsWith(dest + '/'))
        throw new Error('Unexpected import destination. Inspect the editor.')
      assets.push(await describe(item.path, signal))
    }
    return { source: asset.assetName, assets }
  })
}
