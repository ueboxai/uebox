import { mkdtemp, mkdir, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

import {
  claudeCodeConfigured,
  codexConfigured,
  detectClients,
  editorPanelConfigured
} from './clientStatus'

const SETTINGS = { enabled: true, port: 17861, token: 'tok', includeMutating: true }
const ROOT = 'C:\\Users\\me\\AppData\\Roaming\\unreal-box\\codex-marketplace'

const codexToml = (enabled: boolean, source = '\\\\?\\' + ROOT): string => `
[marketplaces.unreal-box-local]
source_type = "local"
source = '${source}'

[plugins."uebox@unreal-box-local"]
enabled = ${enabled}

[features]
foo = true
`

describe('Codex', () => {
  it('插件启用且市场指向这台盒子才算配好', () => {
    expect(codexConfigured(codexToml(true), ROOT)).toBe(true)
    expect(codexConfigured(codexToml(false), ROOT)).toBe(false)
    expect(codexConfigured(codexToml(true, 'D:\\other'), ROOT)).toBe(false)
    expect(codexConfigured(null, ROOT)).toBe(false)
  })
})

describe('Claude Code', () => {
  const entry = (url: string, token: string): string =>
    JSON.stringify({
      mcpServers: { uebox: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } }
    })

  it('名字不限，地址和令牌对上就算', () => {
    expect(claudeCodeConfigured(entry('http://127.0.0.1:17861/', 'tok'), SETTINGS)).toBe(true)
  })

  it('换过令牌或端口的旧配置不算', () => {
    expect(claudeCodeConfigured(entry('http://127.0.0.1:17861/', 'old'), SETTINGS)).toBe(false)
    expect(claudeCodeConfigured(entry('http://127.0.0.1:9999/', 'tok'), SETTINGS)).toBe(false)
  })

  it('文件坏了不抛', () => {
    expect(claudeCodeConfigured('{', SETTINGS)).toBe(false)
  })
})

describe('虚幻编辑器 Agent 面板', () => {
  const ini = (command: string, use = 'True'): string => `[/Script/Other]
bUseExternalAgent=False

[/Script/AIAssistant.AIAssistantContextUser]
bUseExternalAgent=${use}
ExternalAgent=Custom
CustomAgentCommand=${command}
CustomAgentArguments=acp
`
  const CLI = 'C:\\Program Files\\Unreal Box\\uebox.cmd'

  it('开着外部 Agent 且程序是盒子的启动器', () => {
    expect(editorPanelConfigured(ini(CLI), CLI)).toBe(true)
    expect(editorPanelConfigured(ini(CLI, 'False'), CLI)).toBe(false)
    expect(editorPanelConfigured(ini('C:\\other.exe'), CLI)).toBe(false)
  })
})

it('从磁盘汇总四个客户端', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uebox-clients-'))
  const project = join(dir, 'Game')
  const editorDir = process.platform === 'darwin' ? 'MacEditor' : 'WindowsEditor'
  await mkdir(join(project, 'Saved/Config', editorDir), { recursive: true })
  await writeFile(
    join(project, 'Saved/Config', editorDir, 'EditorPerProjectUserSettings.ini'),
    '[/Script/AIAssistant.AIAssistantContextUser]\nbUseExternalAgent=True\nExternalAgent=Custom\nCustomAgentCommand=C:\\uebox.cmd\nCustomAgentArguments=acp\n'
  )
  await writeFile(join(dir, 'config.toml'), codexToml(true, join(dir, 'market')))
  await writeFile(join(dir, 'extension.json'), '{}')

  const status = await detectClients({
    settings: SETTINGS,
    codexConfig: join(dir, 'config.toml'),
    codexMarketRoot: join(dir, 'market'),
    claudeConfig: join(dir, 'missing.json'),
    canvasManifest: join(dir, 'extension.json'),
    editorProjects: [project],
    cli: 'C:\\uebox.cmd'
  })

  expect(status).toEqual({
    codex: true,
    'claude-code': false,
    'unreal-editor': true,
    'unreal-canvas': true
  })
})
