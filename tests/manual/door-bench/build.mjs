// Generate the source project once. Never build in an existing user project.
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readUeJsonFile, readUeTextFile } from '../../../src/main/utils/ueTextFile.ts'

function run(exe, args) {
  const result = spawnSync(exe, args, { stdio: 'inherit', windowsHide: true, timeout: 600000 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(exe + ' exited ' + result.status)
}

const here = import.meta.dirname
const root = resolve(here, '../../../.tmp/door-bench')
if (!process.env.UE_57_ROOT) throw new Error('Set UE_57_ROOT to the UE 5.7 installation directory')
const ue = resolve(process.env.UE_57_ROOT)
const binaries = join(ue, 'Engine/Binaries')
const template = join(ue, 'Templates/TP_ThirdPersonBP')
const descriptor = await readUeJsonFile(join(template, 'TP_ThirdPersonBP.uproject'))
mkdirSync(root, { recursive: true })
const suite = mkdtempSync(join(root, 'suite-'))
const seed = join(suite, 'seed')
const noProbe = process.argv.includes('--no-probe')
const project = join(seed, 'DoorBench.uproject')
console.log('Suite:', suite)
mkdirSync(seed)
cpSync(join(here, 'Source'), join(seed, 'Source'), { recursive: true })
// For an independent player test, omit the probe class from the game module
// itself. Never modify a previously generated project or the normal fixture.
if (noProbe) {
  for (const [file, marker] of [
    ['BenchDoor.h', '// Only active in test sessions'],
    ['BenchDoor.cpp', 'ABenchProbe::ABenchProbe()']
  ]) {
    const path = join(seed, 'Source/DoorBench', file)
    const text = readFileSync(path, 'utf8')
    const end = text.indexOf(marker)
    if (end < 0 || text.slice(0, end).includes('BenchProbe')) throw new Error('Unexpected fixture')
    writeFileSync(path, text.slice(0, end))
  }
}
cpSync(join(template, 'Content'), join(seed, 'Content'), { recursive: true })
for (const pack of ['Input', 'Characters', 'LevelPrototyping']) {
  cpSync(
    join(ue, 'Templates/TemplateResources/High', pack, 'Content'),
    join(seed, 'Content', pack),
    {
      recursive: true
    }
  )
}
mkdirSync(join(seed, 'Config'))
for (const ini of ['DefaultEngine.ini', 'DefaultInput.ini', 'DefaultGame.ini']) {
  const content = await readUeTextFile(join(template, 'Config', ini))
  writeFileSync(join(seed, 'Config', ini), content.replaceAll('TP_ThirdPersonBP', 'DoorBench'))
}
descriptor.EngineAssociation = '5.7'
descriptor.Modules = [{ Name: 'DoorBench', Type: 'Runtime', LoadingPhase: 'Default' }]
descriptor.Plugins.push(
  { Name: 'PythonScriptPlugin', Enabled: true },
  { Name: 'EditorScriptingUtilities', Enabled: true },
  { Name: 'UnrealAgentLink', Enabled: true }
)
writeFileSync(project, JSON.stringify(descriptor, null, 2))
const plugin = join(seed, 'Plugins/UnrealAgentLink')
mkdirSync(plugin, { recursive: true })
run('tar', ['-xf', resolve(here, '../../../resources/plugins/UnrealAgentLink57.zip'), '-C', plugin])
run(join(binaries, 'ThirdParty/DotNet/8.0.412/win-x64/dotnet.exe'), [
  join(binaries, 'DotNET/UnrealBuildTool/UnrealBuildTool.dll'),
  'DoorBenchEditor',
  'Win64',
  'Development',
  '-Project=' + project,
  '-NoEngineChanges',
  '-NoHotReloadFromIDE'
])
run(join(binaries, 'Win64/UnrealEditor-Cmd.exe'), [
  project,
  '/Engine/Maps/Entry',
  '-ExecutePythonScript=' + join(here, 'seed.py'),
  '-unattended',
  '-nullrhi',
  '-nosound',
  '-NoSplash',
  '-NoP4',
  '-NoAnalytics',
  '-NoLiveCoding',
  '-NoLoadStartupPackages',
  '-NoShaderCompile',
  '-DisablePlugins=UnrealAgentLink'
])
const log = readFileSync(join(seed, 'Saved/Logs/DoorBench.log'), 'utf8')
if (!log.includes('LogPython: DB_SEED_READY') || log.includes('LogPython: Error:')) {
  throw new Error('Seed generation failed. Check ' + join(seed, 'Saved/Logs/DoorBench.log'))
}
for (const asset of [
  'Single.umap',
  'Team.umap',
  'BP_Door.uasset',
  'BP_StandardDoor.uasset',
  'BP_HintDoor.uasset',
  ...(noProbe ? [] : ['BP_Probe.uasset'])
]) {
  if (!statSync(join(seed, 'Content/Bench', asset)).size) throw new Error('Empty ' + asset)
}
console.log('Built:', suite)
