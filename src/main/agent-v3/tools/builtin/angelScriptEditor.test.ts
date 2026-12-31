/** @vitest-environment node */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { angelScriptEditor } from './angelScriptEditor'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  target: vi.fn(),
  session: vi.fn(),
  ini: vi.fn(),
  exec: vi.fn(),
  mac: vi.fn(),
  linux: vi.fn(),
  cmdline: vi.fn()
}))
vi.mock('../../core/projectTargetContext', () => ({
  getTargetProjectPath: mocks.target,
  getSessionProjectPath: mocks.session
}))
vi.mock('../../../services/editorCrashWatch/processes', () => ({ listUnrealProcesses: mocks.list }))
vi.mock('../../../utils/ueTextFile', () => ({ readUeTextFile: mocks.ini }))
vi.mock('../../../utils/macUnrealProcesses', () => ({
  getMacEditorProjects: mocks.mac,
  listMacEditorProcesses: mocks.linux
}))
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  readFile: mocks.cmdline
}))
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: mocks.exec })
}))

const a = {
  name: 'UnrealEditor.exe',
  pid: 12,
  commandLine: 'UE "/A project/A.uproject" -asdebugport=27110'
}
const b = { name: 'UnrealEditor.exe', pid: 15, commandLine: 'UE /B/B.uproject' }
const sockets =
  'TCP 0.0.0.0:27110 0.0.0.0:0 LISTENING 12\r\nTCP 127.0.0.1:27099 0.0.0.0:0 LISTENING 15'

function platform(name: string): void {
  vi.stubGlobal('process', Object.create(process, { platform: { value: name } }))
}
beforeEach(() => {
  platform('win32')
  mocks.list.mockResolvedValue([a, b])
  mocks.exec.mockResolvedValue({ stdout: sockets })
  mocks.ini.mockResolvedValue('')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

it('requires a unique target and refuses mismatched session and editor bindings', async () => {
  await expect(angelScriptEditor(true)).rejects.toThrow('多个')
  mocks.target.mockReturnValue('/Unknown')
  await expect(angelScriptEditor(true)).rejects.toThrow('定位')
  mocks.session.mockReturnValue('/B')
  expect(() => angelScriptEditor(true)).toThrow('绑定')
  expect(mocks.exec).not.toHaveBeenCalled()
})

it('selects the project, prefers the launch argument, and checks ownership even on a recent hit', async () => {
  mocks.session.mockReturnValue('/A project')
  const first = await angelScriptEditor(true)
  expect(first.port).toBe(27110)
  expect(mocks.ini).not.toHaveBeenCalled()
  expect(await angelScriptEditor(false)).toEqual(first)
  expect(mocks.list).toHaveBeenCalledOnce()
  mocks.exec.mockResolvedValue({ stdout: sockets.replace('LISTENING 12', 'LISTENING 15') })
  await expect(angelScriptEditor(false)).rejects.toThrow('27110')
})

it('accepts only the project AngelScript setting, rejecting invalid ports before connecting', async () => {
  mocks.target.mockReturnValue('/B/B.uproject')
  mocks.ini.mockResolvedValue(
    '[Other]\nConnectionPort=30000\n[/Script/AngelscriptCode.AngelscriptSettings]\nConnectionPort=27200'
  )
  mocks.exec.mockResolvedValue({ stdout: sockets.replace('27099', '27200') })
  expect((await angelScriptEditor(true)).port).toBe(27200)
  mocks.ini.mockResolvedValue('[/Script/AngelscriptCode.AngelscriptSettings]\nConnectionPort=90000')
  await expect(angelScriptEditor(true)).rejects.toThrow('无效')
  expect(mocks.exec).toHaveBeenCalledOnce()
})

it('uses the default for a sole editor, but does not reuse it for an unbound second editor', async () => {
  mocks.list.mockResolvedValueOnce([b])
  expect((await angelScriptEditor(true)).port).toBe(27099)
  await expect(angelScriptEditor(false)).rejects.toThrow('多个')
})

it.each(['-game', '-server'])('ignores a %s process of the same project', async (flag) => {
  mocks.target.mockReturnValue('/B')
  mocks.list.mockResolvedValue([
    b,
    { ...b, pid: 16, commandLine: `UE /B/B.uproject /Game/Map ${flag} -log` }
  ])
  expect((await angelScriptEditor(true)).port).toBe(27099)
})

it('checks the macOS listener and rejects an ambiguous owner', async () => {
  platform('darwin')
  mocks.mac.mockResolvedValue([{ pid: 14, projectPath: '/Example/Game.uproject' }])
  mocks.exec
    .mockResolvedValueOnce({ stdout: 'UE -asdebugport=27111' })
    .mockResolvedValueOnce({ stdout: 'p14\nn*:27111\n' })
  expect((await angelScriptEditor(true)).port).toBe(27111)
  mocks.exec
    .mockResolvedValueOnce({ stdout: 'UE' })
    .mockResolvedValueOnce({ stdout: 'p14\nn*:27099\np123\nn127.0.0.1:27099\n' })
  await expect(angelScriptEditor(true)).rejects.toThrow('27099')
})

it('preserves spaces in Linux argv and fails closed when the listener cannot be verified', async () => {
  platform('linux')
  mocks.linux.mockResolvedValue([{ pid: 17 }])
  mocks.cmdline.mockResolvedValue('UE\0-project=/Space Game/Space.uproject\0-asdebugport=27111\0')
  mocks.target.mockReturnValue('/Space Game')
  mocks.exec
    .mockResolvedValueOnce({ stdout: 'p17\nn127.0.0.1:27111\n' })
    .mockRejectedValueOnce(new Error('missing lsof'))
  expect((await angelScriptEditor(true)).port).toBe(27111)
  await expect(angelScriptEditor(true)).rejects.toThrow('27111')
})
