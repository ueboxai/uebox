import { promises as fs } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { readUeJsonFile, readUeTextFile } from '../../utils/ueTextFile'
import {
  instantiateEngineTemplate,
  listEngineTemplates,
  validateProjectName,
  type EngineTemplate
} from './engineTemplates'

type Options = { name?: string; cpp?: boolean; engine?: string }
const reserved =
  /^(?:CON|PRN|AUX|NUL|COM\d|LPT\d|Engine|Core|UnrealEd|TP_ThirdPerson|TP_ThirdPersonBP)$/i
export function selectTemplate(templates: EngineTemplate[], options: Options): EngineTemplate {
  const id = options.cpp ? 'TP_ThirdPerson' : 'TP_ThirdPersonBP'
  const found = templates
    .filter(
      (t) =>
        t.templateName === id &&
        t.needsCode === !!options.cpp &&
        /^5\.\d+$/.test(t.engineVersion) &&
        (!options.engine || options.engine === t.engineVersion)
    )
    .sort((a, b) => b.engineVersion.localeCompare(a.engineVersion, 'en', { numeric: true }))[0]
  if (!found)
    throw new Error(
      'Install Unreal Engine with Templates and Feature Packs. Missing ' +
        id +
        ' ' +
        (options.engine ?? '')
    )
  return found
}

async function requireEmpty(root: string, staging?: string): Promise<void> {
  if (
    !isAbsolute(root) ||
    /^(?:\\\\|\/\/)/.test(root) ||
    root === parse(root).root ||
    !(await fs.lstat(root)).isDirectory()
  )
    throw new Error('Select an empty local project directory.')
  const entries = await fs.readdir(root, { withFileTypes: true })
  if (entries.some((e) => e.name !== staging && !(e.name === '.git' && e.isDirectory())))
    throw new Error('Workspace is not empty. Existing files were left untouched.')
}

// Binary template Blueprints still reference the original script module and
// native parent classes after UE's template rules rename the C++ source files.
async function redirectParents(root: string, name: string, template: string): Promise<void> {
  const ini = join(root, 'Config', 'DefaultEngine.ini')
  const original = await readUeTextFile(ini)
  const redirects = [
    '[CoreRedirects]',
    `+PackageRedirects=(OldName="/Script/${template}",NewName="/Script/${name}")`
  ]
  for (const suffix of ['Character', 'GameMode', 'PlayerController']) {
    redirects.push(
      `+ClassRedirects=(OldName="/Script/${template}.${template}${suffix}",NewName="/Script/${name}.${name}${suffix}")`
    )
  }
  await fs.writeFile(ini, original + '\n' + redirects.join('\n') + '\n')
}

export async function materialize(
  root: string,
  template: EngineTemplate,
  name: string,
  signal?: AbortSignal
): Promise<string> {
  await requireEmpty(root)
  if (validateProjectName(name) || reserved.test(name))
    throw new Error('Choose another Unreal project name.')
  const staging = await fs.mkdtemp(join(root, '.uebox-'))
  try {
    const { projectDir, sharedPacks } = await instantiateEngineTemplate({
      template,
      projectName: name,
      targetDir: staging
    })
    const missing = template.sharedContentPacks.filter((pack) => !sharedPacks.includes(pack))
    if (missing.length)
      throw new Error('Missing engine template content packs: ' + missing.join(', '))
    if (template.needsCode) await redirectParents(projectDir, name, template.templateName)
    const file = name + '.uproject'
    const entries = await fs.readdir(projectDir)
    if (!entries.includes(file) || entries.some((e) => /^\.git/i.test(e)))
      throw new Error('Unexpected Unreal template contents.')
    await requireEmpty(root, basename(staging))
    signal?.throwIfAborted()
    // Publish the descriptor last so a partial copy cannot become a bound project.
    for (const entry of [...entries.filter((e) => e !== file), file]) {
      const dest = join(root, entry)
      if (
        await fs.lstat(dest).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return null
        })
      )
        throw new Error('New workspace file appeared during creation: ' + entry)
      await fs.rename(join(projectDir, entry), dest)
    }
    return join(root, file)
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
}

export async function createWorkspace(
  input: string,
  options: Options,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  if (!isAbsolute(input)) throw new Error('Missing absolute workspace target.')
  const root = resolve(input)
  await requireEmpty(root)
  const folder = basename(root)
  const name =
    options.name ??
    (/^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(folder) && !reserved.test(folder)
      ? folder
      : 'ThirdPersonGame')
  const { appSettingsManager } = await import('../../appSettingsManager')
  if (
    appSettingsManager.getSettings().agentDisabledTools?.includes('project_manage') ||
    appSettingsManager.isUALinkOptedOut(join(root, name + '.uproject'))
  )
    throw new Error('Project creation or connection plugin disabled in Unreal Box.')
  const { default: manager } = await import('../../utils/UnrealPathManager')
  const templates = await listEngineTemplates(await manager.findUnrealEnginePaths())
  const template = selectTemplate(templates, options)
  const { registerProjectByUproject } = await import('../../sqliteDataBase/ipc/project')
  const project = await materialize(root, template, name, signal)
  const registration = await registerProjectByUproject(project, { connectNewWorkspace: true })
  if (!registration.data?.originPath || resolve(registration.data.originPath) !== project)
    throw new Error(
      'Project written but registration failed. Reopen ' +
        project +
        ' in Unreal Box. ' +
        (registration.error ?? '')
    )
  const { pluginFailure } = registration
  const data = await readUeJsonFile<{
    EngineAssociation?: string
    Plugins?: { Name: string; Enabled?: boolean }[]
  }>(project)
  if (
    pluginFailure ||
    !data.Plugins?.some((p) => p.Name === 'UnrealAgentLink' && p.Enabled) ||
    !(await manager.isProjectPluginUpToDate(
      join(dirname(project), 'Plugins', 'UnrealAgentLink'),
      template.engineVersion
    ))
  )
    throw new Error(
      'Project written but the connection plugin is unavailable. Reinstall via project card. ' +
        project +
        ' ' +
        (pluginFailure ?? '')
    )
  return {
    project,
    engine: data.EngineAssociation,
    template: template.templateName,
    registered: true,
    plugin: true,
    next: template.needsCode
      ? 'Edit Source then ue_prepare_project({build:true})'
      : 'ue_prepare_project({})'
  }
}
