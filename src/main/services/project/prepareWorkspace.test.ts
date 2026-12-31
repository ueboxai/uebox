/** @vitest-environment node */
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { prepareWorkspace, workspaceFile } from './prepareWorkspace'

const f = vi.hoisted(() => ({
  target: vi.fn(),
  probe: vi.fn(),
  running: vi.fn(),
  batch: vi.fn(),
  install: vi.fn(),
  confirm: vi.fn(),
  registered: vi.fn(),
  current: vi.fn(),
  optedOut: vi.fn(),
  spawn: vi.fn(),
  build: vi.fn(),
  discoverable: vi.fn()
}))
vi.mock('node:child_process', () => ({ spawn: f.spawn }))
vi.mock('../../agent-v3/tools/adapted/ue-cpp/fullRebuild', () => ({
  buildScript: () => 'build',
  buildArgs: (target: string) => [target],
  runBuild: f.build,
  describeBuild: () => ({ ok: false, text: 'native compile failed' })
}))
vi.mock('electron', () => ({ dialog: { showMessageBox: f.confirm } }))
vi.mock('../../i18n', () => ({ currentMainLanguage: () => 'zh-CN' }))
vi.mock('../../agent-v3/capabilities/mcp/externalTarget', () => ({
  normalizeProjectPath: (path: string) => path,
  resolveExternalTarget: f.target
}))
vi.mock('../../appSettingsManager', () => ({
  appSettingsManager: {
    isUALinkOptedOut: f.optedOut,
    getSettings: () => ({}),
    getAutoEnableUnrealAgentLink: () => true
  }
}))
vi.mock('../../sqliteDataBase', () => ({ getPublicDatabase: () => ({}) }))
vi.mock('../../sqliteDataBase/ipc/project', () => ({ ensureUnrealAgentLinkPlugin: f.install }))
vi.mock('../../sqliteDataBase/models/project', () => ({ getProjectByPath: f.registered }))
vi.mock('../../utils/UnrealPathManager', () => ({
  default: { isProjectPluginUpToDate: f.current, isSourceBuildGUID: () => false }
}))
vi.mock('../../utils/unrealEnginePlatform', () => ({
  resolveEngineExecutable: () => 'UnrealEditor.exe'
}))
vi.mock('./requiredPlugins', () => ({ resolveEngineRoot: () => 'UE_5.7' }))
vi.mock('./projectManager', () => ({ projectManager: { getNonInteractiveProjects: f.batch } }))
vi.mock('../../utils/UnrealProcessDetector', () => ({
  default: { findRunningProjectByPath: f.running }
}))
vi.mock('..', () => ({
  serviceManager: {
    getWebSocketService: () => ({
      getStatus: () => ({ state: 'listening', port: 29884 }),
      isDiscoverable: f.discoverable,
      callRequest: f.probe
    })
  }
}))

let root: string
let file: string
beforeEach(async () => {
  vi.resetAllMocks()
  root = await fs.mkdtemp(join(tmpdir(), '冷启动 门 '))
  file = join(root, 'Demo.uproject')
  await fs.writeFile(
    file,
    JSON.stringify({
      EngineAssociation: '5.7',
      Plugins: [{ Name: 'UnrealAgentLink', Enabled: true }]
    })
  )
  f.target.mockReturnValue({})
  f.batch.mockReturnValue([])
  f.registered.mockReturnValue({ originPath: file })
  f.current.mockResolvedValue(true)
  f.probe.mockResolvedValue({ name: 'Demo' })
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

it('rejects missing, renamed, ambiguous and relative workspaces', async () => {
  expect(await workspaceFile(root)).toBe(file)
  await expect(workspaceFile('relative')).rejects.toThrow('本地')
  await expect(workspaceFile(join(root, 'Wrong.uproject'))).rejects.toThrow('一个')
  await fs.writeFile(join(root, 'Other.uproject'), '{}')
  await expect(prepareWorkspace(file)).rejects.toThrow('一个')
  expect(f.spawn).not.toHaveBeenCalled()
})

it('probes an already live project without installing or launching', async () => {
  f.target.mockReturnValue({ connectionId: 'A' })
  expect(await prepareWorkspace(file)).toEqual({ project: file, status: 'connected', live: true })
  expect(f.probe).toHaveBeenCalledWith('system.get_project_info', {}, 'A', 10000)
  expect(f.install).not.toHaveBeenCalled()
  expect(f.spawn).not.toHaveBeenCalled()
})

it('refuses to rebuild a live or unknown project', async () => {
  f.target.mockReturnValueOnce({ connectionId: 'A' })
  await expect(prepareWorkspace(root, undefined, undefined, true)).rejects.toThrow(
    /already running/
  )
  f.registered.mockReturnValueOnce(undefined)
  await expect(prepareWorkspace(root, undefined, undefined, true)).rejects.toThrow(/trusted/)
  expect(f.build).not.toHaveBeenCalled()
  expect(f.spawn).not.toHaveBeenCalled()
})

it('blocks launch on a failed native build and passes only the bound editor target', async () => {
  await fs.mkdir(join(root, 'Source'))
  await fs.writeFile(join(root, 'Source', 'DemoEditor.Target.cs'), '')
  await expect(prepareWorkspace(root, undefined, undefined, true)).rejects.toThrow(
    /native compile failed/
  )
  expect(f.build.mock.calls[0][1][0]).toBe('DemoEditor')
  expect(f.spawn).not.toHaveBeenCalled()
})

it('waits for a running project without another launch', async () => {
  f.running.mockImplementation(async () => {
    f.target.mockReturnValue({ connectionId: 'B' })
    return { pid: 10 }
  })
  expect(await prepareWorkspace(root)).toMatchObject({ status: 'running', live: true })
  expect(f.spawn).not.toHaveBeenCalled()
})

it('protects project opt-out and an untrusted folder even if auto installation is enabled', async () => {
  f.optedOut.mockReturnValueOnce(true)
  await expect(prepareWorkspace(root)).rejects.toThrow('已移除')
  f.registered.mockReturnValue(undefined)
  f.confirm.mockResolvedValue({ response: 1 })
  await expect(prepareWorkspace(root)).rejects.toThrow('取消')
  expect(f.install).not.toHaveBeenCalled()
  expect(f.spawn).not.toHaveBeenCalled()
})

it('keeps installation project-local, deduplicates launches and verifies the live editor', async () => {
  f.current.mockResolvedValue(false)
  f.install.mockResolvedValue({ pluginFailure: null })
  f.spawn.mockImplementation(() => ({
    unref: vi.fn(),
    once: (event: string, handler: () => void) => {
      if (event === 'spawn')
        setTimeout(() => {
          f.target.mockReturnValue({ connectionId: 'C' })
          handler()
        }, 30)
    }
  }))
  const results = await Promise.all([prepareWorkspace(root), prepareWorkspace(file)])
  expect(f.install).toHaveBeenCalledWith(file, { projectOnly: true })
  expect(f.spawn).toHaveBeenCalledOnce()
  expect(f.spawn.mock.calls[0][1]).toEqual([file, '-UALServer=ws://127.0.0.1:29884'])
  expect(results.every((r) => r.live)).toBe(true)
})

it('starts a silent rendering editor on the host port and verifies the bound project', async () => {
  f.spawn.mockImplementation(() => ({
    unref: vi.fn(),
    once: (event: string, handler: () => void) => {
      if (event === 'spawn') {
        f.target.mockReturnValue({ connectionId: 'offscreen' })
        handler()
      }
    }
  }))
  expect(await prepareWorkspace(root, undefined, undefined, false, true)).toMatchObject({
    live: true
  })
  expect(f.spawn.mock.calls[0][1]).toEqual([
    file,
    '-UALServer=ws://127.0.0.1:29884',
    '-RenderOffscreen',
    '-NoSound',
    '-NoSplash'
  ])
  expect(f.probe).toHaveBeenCalledWith('system.get_project_info', {}, 'offscreen', 10000)
})

it('lets the editor find a discoverable box so a later port change does not strand it', async () => {
  f.discoverable.mockReturnValue(true)
  f.spawn.mockImplementation(() => ({
    unref: vi.fn(),
    once: (event: string, handler: () => void) => {
      if (event === 'spawn') {
        f.target.mockReturnValue({ connectionId: 'found' })
        handler()
      }
    }
  }))
  expect(await prepareWorkspace(root)).toMatchObject({ live: true })
  expect(f.spawn.mock.calls[0][1]).toEqual([file])
})

it('diagnoses a batch-only editor without opening or taking it over', async () => {
  f.running.mockResolvedValue({ pid: 10 })
  f.batch.mockReturnValue([{ projectPath: file }])
  await expect(prepareWorkspace(file)).rejects.toThrow('offscreen=true')
  expect(f.spawn).not.toHaveBeenCalled()
  expect(f.probe).not.toHaveBeenCalled()
})

it('does not report readiness after a failed probe or a cancelled wait', async () => {
  const cancel = new AbortController()
  f.target.mockReturnValue({ connectionId: 'A' })
  f.probe.mockImplementation(async () => {
    cancel.abort()
    return null
  })
  await expect(prepareWorkspace(root, cancel.signal)).rejects.toThrow()
  expect(f.probe).toHaveBeenCalledOnce()
})
