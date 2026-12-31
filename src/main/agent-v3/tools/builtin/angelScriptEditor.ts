import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { listUnrealProcesses } from '../../../services/editorCrashWatch/processes'
import { getMacEditorProjects, listMacEditorProcesses } from '../../../utils/macUnrealProcesses'
import { readUeTextFile } from '../../../utils/ueTextFile'
import UnrealProcessDetector from '../../../utils/UnrealProcessDetector'
import { isSameProjectPath, projectPathKey } from '../../core/projectPathKey'
import { getSessionProjectPath, getTargetProjectPath } from '../../core/projectTargetContext'

const run = promisify(execFile)
const options = { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }
type Editor = { pid: number; project: string | null; command: string }

// 独立进程试玩和专用服务器用的也是编辑器程序，不能算成第二个编辑器。
const isGameProcess = (command: string): boolean =>
  /(?:^|\s)"?-(?:game|server)(?=["\s]|$)/i.test(command)

async function editors(): Promise<Editor[]> {
  if (process.platform === 'win32') {
    return (await listUnrealProcesses())
      .filter((row) => /^UnrealEditor(?:-Win64-\w+)?\.exe$/i.test(row.name))
      .map(({ pid, commandLine }) => ({
        pid,
        project: UnrealProcessDetector.extractProjectPath(commandLine),
        command: commandLine
      }))
  }
  if (process.platform === 'darwin') {
    return Promise.all(
      (await getMacEditorProjects()).map(async ({ pid, projectPath }) => {
        const { stdout } = await run(
          '/bin/ps',
          ['-ww', '-p', String(pid), '-o', 'command='],
          options
        )
        return { pid, project: projectPath, command: stdout.trim() }
      })
    )
  }
  // Linux 的 ps 也支持 pid=,comm=，从 /proc 保留工程路径中的空格。
  return Promise.all(
    (await listMacEditorProcesses()).map(async ({ pid }) => {
      const args = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0')
      const project = args.find((arg) => /\.uproject$/i.test(arg))?.replace(/^-project=/i, '')
      return { pid, project: project ?? null, command: args.join(' ') }
    })
  )
}

// 与 Hazelight 的优先级保持一致。ini 只取当前工程对应设置节，不猜测附近端口。
async function debugPort(project: string, command: string): Promise<number> {
  let value = /(?:^|\s)"?-asdebugport="?([^"\s]*)/i.exec(command)?.[1]
  if (value === undefined) {
    const file = join(dirname(project), 'Config', 'DefaultEngine.ini')
    const ini = await readUeTextFile(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    let active = false
    for (const line of ini.split(/\r?\n/)) {
      if (line.trimStart().startsWith('['))
        active = /^\s*\[\/Script\/AngelscriptCode\.AngelscriptSettings\]/i.test(line)
      const match = active && /^\s*ConnectionPort\s*=\s*"?([^;"\s]*)/i.exec(line)
      if (match) value = match[1]
    }
  }
  if (value === undefined) return 27099
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535)
    throw new EditorError('AngelScript 调试端口设置无效，请检查 ConnectionPort 或 -asdebugport。')
  return Number(value)
}

// 只认能接收 127.0.0.1 连接的监听者。不能仅凭工程配置向任意本机服务发送协议帧。
async function ownsPort(pid: number, port: number): Promise<boolean> {
  if (process.platform === 'win32') {
    const { stdout } = await run(
      join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe'),
      ['-ano', '-p', 'tcp'],
      options
    )
    const owners = stdout.split('\n').flatMap((line) => {
      const [, address, remote, , owner] = line.trim().split(/\s+/)
      return remote === '0.0.0.0:0' &&
        (address === `0.0.0.0:${port}` || address === `127.0.0.1:${port}`)
        ? [Number(owner)]
        : []
    })
    return owners.length === 1 && owners[0] === pid
  }
  const { stdout } = await run(
    process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof',
    ['-nP', '-i4TCP:' + port, '-sTCP:LISTEN', '-Fpn'],
    options
  )
  const owners = stdout.match(/^p\d+$/gm)
  return owners?.length === 1 && owners[0] === 'p' + pid && /^n(?:\*|127\.0\.0\.1):/m.test(stdout)
}

export class EditorError extends Error {}

type Endpoint = { key: string; port: number }
let recent: { project: string; pid: number; endpoint: Endpoint; expires: number } | undefined

async function resolveEditor(target: string | undefined, refresh: boolean): Promise<Endpoint> {
  // 已绑定的同一工程可省去反复启动 PowerShell，仍需重新确认 PID 持有该端口。
  // 未绑定时每次重查，避免多开编辑器后仍然选用之前的单一工程。
  const last = recent
  if (
    !refresh &&
    last &&
    Date.now() < last.expires &&
    isSameProjectPath(target, last.project) &&
    (await ownsPort(last.pid, last.endpoint.port).catch(() => false))
  )
    return last.endpoint
  const matches = (await editors()).filter(
    (row) => !isGameProcess(row.command) && (!target || isSameProjectPath(row.project, target))
  )
  if (matches.length > 1)
    throw new EditorError('有多个 UE 编辑器，请先在盒子中选定唯一的目标工程。')
  const editor = matches[0]
  if (!editor?.project || !isAbsolute(editor.project))
    throw new EditorError('无法定位目标工程的 UE 编辑器，请确认已打开工程。')
  const port = await debugPort(editor.project, editor.command)
  if (!(await ownsPort(editor.pid, port).catch(() => false)))
    throw new EditorError(
      `未确认本机 ${port} 端口属于目标编辑器，请核对 AngelScript 调试服务${process.platform === 'win32' ? '' : '和 lsof 是否可用'}。`
    )
  const endpoint = { port, key: JSON.stringify([projectPathKey(editor.project), editor.pid, port]) }
  recent = { project: editor.project, pid: editor.pid, endpoint, expires: Date.now() + 15000 }
  return endpoint
}

// 并发查询共享进程检测，但不跨工程复用，也不缓存端口归属。
const resolving = new Map<string, ReturnType<typeof resolveEditor>>()
export function angelScriptEditor(refresh: boolean): Promise<Endpoint> {
  const session = getSessionProjectPath()
  const active = getTargetProjectPath()
  if (session && active && !isSameProjectPath(session, active))
    throw new EditorError('当前编辑器与对话绑定的工程不同，请先核对目标。')
  const target = session || active
  const key = projectPathKey(target)
  let request = resolving.get(key)
  if (refresh || !request) {
    if (refresh) recent = undefined
    request = resolveEditor(target, refresh).finally(() => {
      if (resolving.get(key) === request) resolving.delete(key)
    })
    resolving.set(key, request)
  }
  return request
}
