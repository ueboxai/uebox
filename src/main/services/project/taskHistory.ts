import { currentMainLanguage } from '../../i18n'
import { app } from 'electron'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { serviceManager } from '..'
import { expectEditorClose } from '../../agent-v3/core/team/editorWatch'
import {
  normalizeProjectPath,
  resolveExternalTarget
} from '../../agent-v3/capabilities/mcp/externalTarget'
import UnrealProcessDetector from '../../utils/UnrealProcessDetector'
import { prepareWorkspace, workspaceFile } from './prepareWorkspace'
import { taskCapture } from './taskCapture'
import { TaskFiles, type Task, receipt } from './taskFiles'

const msg = (zh: string, en: string): string => (currentMainLanguage() === 'en-US' ? en : zh)

const busy = new Set<string>()

export async function exclusive<T>(project: string, work: () => Promise<T>): Promise<T> {
  const key = normalizeProjectPath(project)
  if (busy.has(key))
    throw new Error(
      msg(
        '该工程正在写入或恢复任务，请等待完成再继续。',
        'A write or restore is in progress for this project. Wait for completion.'
      )
    )
  busy.add(key)
  try {
    return await work()
  } finally {
    busy.delete(key)
  }
}

function connection(project: string): string | undefined {
  return resolveExternalTarget({ projectPath: dirname(project) }, true)?.connectionId
}

function store(project: string): TaskFiles {
  return new TaskFiles(project, app.getPath('userData'))
}

export async function captureTask<T>(
  root: string,
  connectionId: string,
  id: string,
  name: string,
  execute: () => Promise<T>
): Promise<{ result: T; note?: string }> {
  const project = await workspaceFile(root)
  return exclusive(project, async () => {
    if (connection(project) !== connectionId)
      throw new Error(
        msg('工程连接已变化，请重新检查。', 'Project connection changed. Check again.')
      )
    const ws = serviceManager.getWebSocketService()
    const probe = await ws
      .callRequest('editor.task_receipt', {}, connectionId, 10000)
      .catch(() => null)
    if (!receipt.safeParse(probe).success)
      throw new Error(
        msg(
          '未开始修改。请从项目卡片更新 UnrealAgentLink 并重启 UE，当前插件不支持任务快照。',
          'No changes made. Check the connection, update UnrealAgentLink from the project card and restart UE.'
        )
      )
    const files = store(project)
    // After attaching a new turn, keep checking files owned by earlier
    // milestones too. A hand edit can land after the initial resume check.
    const { ProjectMemory } = await import('./projectMemory')
    const memory = new ProjectMemory(project, app.getPath('userData'))
    const point = (await memory.read()).checkpoints.find(
      (p) => p.turns.length > 1 && p.turns.includes(id)
    )
    if (point) {
      const { resume } = await import('./taskContinuity')
      const status = await resume(memory, files, async () => [], point.id)
      if (!status.can_resume)
        throw new Error('Resume blocked. Inspect ue_resume. ' + status.conflicts.join(', '))
    }
    const task = await files.begin(id, name)
    const op = task.pending!
    const created: { path: string; backup: string; after: string }[] = []
    // A tool can fail after saving some packages. Collect the receipt even then.
    const outcome = await taskCapture
      .run({ id: op, owner: id, connectionId, created }, async () => execute())
      .then(
        (result) => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error })
      )
    try {
      const data = receipt.parse(
        await ws.callRequest('editor.task_receipt', { id: op }, connectionId, 30000)
      )
      data.files.unshift(...created)
      await files.finish(task, data)
    } catch (error) {
      throw new Error(
        msg(
          '操作可能已经执行，但快照无法核实。先回读，切勿重复写入。',
          'The action may have run but its snapshot is unverified. Read back before retrying. '
        ) + (error as Error).message
      )
    }
    if (!outcome.ok) throw outcome.error
    const result = outcome.result
    return {
      result,
      note: task.files.length
        ? 'Task snapshot ' +
          task.id +
          ' · ' +
          task.files.length +
          ' saved file(s). Inspect ue_task_history before rollback.'
        : undefined
    }
  })
}

export async function editorConflicts(project: string): Promise<string[]> {
  const id = connection(project)
  if (!id)
    return (await UnrealProcessDetector.findRunningProjectByPath(project, { throwOnError: true }))
      ? [
          msg(
            '编辑器运行中但未连接，请等待连接或安全关闭后再试',
            'Editor running but disconnected. Wait for connection or close it safely.'
          )
        ]
      : []
  const dirty = await serviceManager.getWebSocketService().callRequest<{
    ok: boolean
    touched: { package: string }[]
    other: { package: string }[]
    unsavable: string[]
  }>('editor.get_dirty', {}, id, 10000)
  if (
    !dirty?.ok ||
    !Array.isArray(dirty.touched) ||
    !Array.isArray(dirty.other) ||
    !Array.isArray(dirty.unsavable)
  )
    throw new Error(
      msg('无法核对未保存内容，未执行恢复。', 'Could not check unsaved changes. Restore cancelled.')
    )
  return [...dirty.touched, ...dirty.other]
    .map((x) => x.package)
    .concat(dirty.unsavable)
    .map((name) => msg('未保存 ', 'Unsaved ') + name)
}

async function describe(files: TaskFiles, task: Task): Promise<Record<string, unknown>> {
  const conflicts = [...(await files.conflicts(task)), ...(await editorConflicts(task.project))]
  return {
    task_id: task.id,
    updated: new Date(task.updated).toISOString(),
    tools: task.tools,
    restored: !!task.restored,
    can_restore: !!task.files.length && !conflicts.length,
    conflicts,
    files: task.files.map((f) => ({
      path: f.path,
      change: !f.before ? 'created' : !f.after ? 'deleted' : 'modified'
    }))
  }
}

export async function history(
  root: string,
  id?: string,
  offset = 0
): Promise<Record<string, unknown>> {
  const project = await workspaceFile(root)
  const files = store(project)
  if (id) return describe(files, await files.load(id))
  const tasks = await files.list()
  return {
    project,
    latest: tasks.length && !offset ? await describe(files, tasks[0]) : null,
    next_offset: offset + 30 < tasks.length ? offset + 30 : undefined,
    tasks: tasks.slice(offset, offset + 30).map((task) => ({
      task_id: task.id,
      updated: new Date(task.updated).toISOString(),
      files: task.files.length,
      tools: task.tools,
      restored: !!task.restored,
      incomplete: !!task.pending || !!task.blocked.length
    })),
    total: tasks.length
  }
}

export async function restoreTask(
  root: string,
  id: string,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const project = await workspaceFile(root)
  return exclusive(project, async () => {
    const files = store(project)
    const task = await files.load(id)
    const preview = await describe(files, task)
    if (!preview.can_restore)
      throw new Error(
        msg(
          '未执行恢复，存在冲突或无可恢复文件。',
          'Nothing restored. Conflicts or no saved files. '
        ) + JSON.stringify(preview.conflicts)
      )
    const active = connection(project)
    const running = (): Promise<boolean> =>
      UnrealProcessDetector.findRunningProjectByPath(project, { throwOnError: true }).then(Boolean)
    if (active) {
      signal?.throwIfAborted()
      const result = await serviceManager.getWebSocketService().callRequest<{
        ok: boolean
        closing: boolean
      }>('editor.quit', { force: false }, active, 15000)
      if (!result?.ok || !result.closing)
        throw new Error(
          msg(
            'UE 未确认安全退出，没有恢复任何文件。',
            'Editor did not confirm a safe exit. No files restored.'
          )
        )
      expectEditorClose(dirname(project))
      const end = Date.now() + 60000
      while (connection(project) || (await running())) {
        if (Date.now() > end)
          throw new Error(
            msg(
              'UE 尚未退出，未改动文件。请检查编辑器后重试。',
              'Editor still running. No files changed. Check UE before retrying.'
            )
          )
        await sleep(1000, undefined, { signal })
      }
    }
    const restored = await files.restore(task, async () => {
      signal?.throwIfAborted()
      if (connection(project) || (await running()) || (await workspaceFile(project)) !== project)
        throw new Error(
          msg(
            '工程仍在使用或路径已变化，未执行恢复。',
            'Workspace in use or changed. Restore cancelled.'
          )
        )
    })
    if (active) {
      try {
        await prepareWorkspace(project, signal)
      } catch (error) {
        throw new Error(
          msg(
            '重新打开编辑器失败。磁盘上的任务已恢复且校验通过，请勿重复恢复。',
            'Reopening UE failed. File restore verified. Do not repeat it. '
          ) + (error as Error).message
        )
      }
    }
    return { task_id: id, restored, verified: true, editor_reconnected: !!active }
  })
}
