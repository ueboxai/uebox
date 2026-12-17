import { currentMainLanguage } from '../../i18n'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, promises as fs } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'

const msg = (zh: string, en: string): string => (currentMainLanguage() === 'en-US' ? en : zh)

const hash = z.string().regex(/^[a-f0-9]{64}$/)
export const taskId = z.string().regex(/^[a-f0-9]{32}$/)
const entry = z.object({ path: z.string(), before: hash.nullable(), after: hash.nullable() })
const manifest = z.object({
  id: taskId,
  project: z.string(),
  updated: z.number(),
  tools: z.array(z.string()),
  files: z.array(entry),
  blocked: z.array(z.string()),
  pending: taskId.optional(),
  restored: z.number().optional()
})
export type Task = z.infer<typeof manifest>
export const receipt = z.object({
  version: z.literal(1),
  errors: z.array(z.string()),
  files: z.array(
    z.object({
      path: z.string(),
      backup: z.string().regex(/^\d*$/),
      after: z.string().regex(/^(?:[a-f0-9]{32})?$/i)
    })
  )
})

export async function digest(file: string, algorithm = 'sha256'): Promise<string | null> {
  const result = createHash(algorithm)
  try {
    for await (const chunk of createReadStream(file)) result.update(chunk)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  return result.digest('hex')
}

export async function checked(root: string, path: string): Promise<string> {
  const parts = path.split('/')
  let current = root
  for (const part of parts) {
    if (
      !part ||
      part.includes(':') ||
      part.includes('\\') ||
      part.includes('\0') ||
      /[. ]$/.test(part)
    )
      throw new Error(msg('不安全的快照路径。', 'Unsafe snapshot path.'))
    current = join(current, part)
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (stat?.isSymbolicLink())
      throw new Error(
        msg('快照路径经过符号链接或目录联接。', 'The path crosses a symlink or junction.')
      )
  }
  return current
}

// Only the editor may identify files, never the model. Store original bytes
// outside the workspace so an imported project cannot supply its own rollback.
export class TaskFiles {
  private readonly dir: string
  private readonly root: string

  constructor(
    private readonly project: string,
    storage: string
  ) {
    this.root = dirname(project)
    const key = createHash('sha256').update(resolve(project)).digest('hex')
    this.dir = join(storage, 'TaskSnapshots', key)
  }

  private target(path: string): Promise<string> {
    if (
      path !== basename(this.project) &&
      !/^Content\/.+\.(uasset|umap|uexp|ubulk|uptnl)$/i.test(path) &&
      !/^Config\/Default[^/]*\.ini$/i.test(path) &&
      !/^Source\/.+\.(h|cpp)$/i.test(path)
    )
      throw new Error(msg('此文件不属于支持的工程内容。', 'Unsupported project file.'))
    return checked(this.root, path)
  }

  private record(id: string): string {
    return join(this.dir, taskId.parse(id) + '.json')
  }

  async load(id: string): Promise<Task> {
    const task = manifest.parse(JSON.parse(await fs.readFile(this.record(id), 'utf8')))
    if (task.project !== this.project || task.id !== id)
      throw new Error(msg('任务与当前工程不匹配。', 'The task belongs to another project.'))
    return task
  }

  private async save(task: Task): Promise<void> {
    const file = this.record(task.id)
    const tmp = file + '.' + randomUUID()
    await fs.mkdir(this.dir, { recursive: true })
    await fs.writeFile(tmp, JSON.stringify(task), { flag: 'wx' })
    await fs.rename(tmp, file)
  }

  async list(): Promise<Task[]> {
    const files = await fs.readdir(this.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const records: Task[] = []
    for (const name of files) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) continue
      const item = await this.load(name.slice(0, -5))
      if (item.files.length || item.pending || item.blocked.length) records.push(item)
    }
    return records.sort((a, b) => b.updated - a.updated)
  }

  async begin(id: string, tool: string): Promise<Task> {
    const task: Task = await this.load(id).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return { id, project: this.project, updated: Date.now(), files: [], tools: [], blocked: [] }
    })
    if (task.pending || task.restored || task.blocked.length)
      throw new Error(
        msg(
          '该任务已有冲突或中断，请检查 ue_task_history。',
          'Task interrupted or blocked. Inspect ue_task_history.'
        )
      )
    const conflicts = await this.conflicts(task)
    if (conflicts.length)
      throw new Error(
        msg('文件已有后续修改，已停止写入。', 'Write blocked by subsequent changes to ') +
          conflicts.join(', ')
      )
    task.pending = randomUUID().replaceAll('-', '')
    if (!task.tools.includes(tool)) task.tools.push(tool)
    task.updated = Date.now()
    await this.save(task)
    return task
  }

  async finish(task: Task, raw: unknown): Promise<void> {
    const data = receipt.parse(raw)
    const op = taskId.parse(task.pending)
    task.blocked.push(...data.errors)
    for (const row of data.files) {
      const target = await this.target(row.path)
      const stage = row.backup
        ? await checked(this.root, 'Saved/UnrealBox/TaskStaging/' + op + '/' + row.backup)
        : null
      const before = stage ? await digest(stage) : null
      if (stage && !before) throw new Error(msg('找不到原始快照。', 'Missing original snapshot.'))
      const after = await digest(target)
      // The transport checksum links the disk image to the engine response.
      // Persistent conflict checks and the backup itself always use SHA-256.
      if (((await digest(target, 'md5')) ?? '') !== row.after.toLowerCase()) {
        task.blocked.push(row.path)
        continue
      }
      const old = task.files.find((file) => file.path === row.path)
      if (old && old.after !== before) {
        task.blocked.push(row.path)
        continue
      }
      if (before !== after) {
        if (!old && before && stage) {
          const blob = join(this.dir, before)
          await fs
            .copyFile(stage, blob, constants.COPYFILE_EXCL)
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'EEXIST') throw error
            })
          if ((await digest(blob)) !== before)
            throw new Error(msg('原始快照校验失败。', 'Original snapshot failed verification.'))
        }
        if (old) old.after = after
        else task.files.push({ path: row.path, before, after })
      }
    }
    task.files = task.files.filter((file) => file.before !== file.after)
    task.updated = Date.now()
    delete task.pending
    await this.save(task)
    if (task.blocked.length)
      throw new Error(
        msg('存在未能安全记录的文件。', 'Could not safely record ') + task.blocked.join(', ')
      )
    // Do not discard the only preimage if persisting the record failed.
    const staging = 'Saved/UnrealBox/TaskStaging/' + op
    for (const { backup } of data.files) {
      if (backup)
        await checked(this.root, staging + '/' + backup)
          .then((path) => fs.unlink(path))
          .catch(() => undefined)
    }
    await checked(this.root, staging)
      .then((dir) => fs.rmdir(dir))
      .catch(() => undefined)
  }

  async conflicts(task: Task): Promise<string[]> {
    const conflicts = [...task.blocked]
    if (task.pending)
      conflicts.push(
        msg(
          '上次操作中断，无法确认最终状态',
          'Previous operation interrupted. Final state unknown.'
        )
      )
    if (task.restored) return [msg('已恢复', 'Already restored')]
    for (const file of task.files) {
      if (
        (await digest(await this.target(file.path))) !== file.after ||
        (file.before && (await digest(join(this.dir, file.before))) !== file.before)
      )
        conflicts.push(file.path)
    }
    return conflicts
  }

  async restore(task: Task, ensureClosed: () => Promise<void>): Promise<string[]> {
    const conflicts = await this.conflicts(task)
    if (conflicts.length || !task.files.length)
      throw new Error(msg('无法安全恢复。', 'Unsafe to restore. ') + conflicts.join(', '))
    await ensureClosed()
    const steps: Array<{ path: string; moved?: string; staged?: string; written?: string }> = []
    task.pending = randomUUID().replaceAll('-', '')
    await this.save(task)
    try {
      for (const file of task.files) {
        const path = await this.target(file.path)
        const step: (typeof steps)[number] = { path }
        steps.push(step)
        if (file.before) {
          const tmp = path + '.' + task.pending + '.restore'
          await fs.copyFile(join(this.dir, file.before), tmp, constants.COPYFILE_EXCL)
          step.staged = tmp
          if ((await digest(tmp)) !== file.before)
            throw new Error(msg('快照损坏。', 'Corrupt snapshot.'))
        }
      }
      await ensureClosed()
      for (const [i, file] of task.files.entries()) {
        const step = steps[i]
        const target = await this.target(file.path)
        if (file.after) {
          const moved = target + '.' + task.pending + '.previous'
          await fs.rename(target, moved)
          step.moved = moved
          if ((await digest(moved)) !== file.after)
            throw new Error(msg('恢复时文件已变化。', 'File changed during restore. ') + file.path)
        }
        // Exclusive creation. A competing writer must never be overwritten.
        if (step.staged && file.before) {
          await fs.copyFile(step.staged, target, constants.COPYFILE_EXCL)
          step.written = file.before
        }
      }
      for (const file of task.files) {
        if ((await digest(await this.target(file.path))) !== file.before)
          throw new Error(
            msg('恢复后校验失败。', 'Restored file failed verification. ') + file.path
          )
      }
      task.restored = Date.now()
      delete task.pending
      await this.save(task)
    } catch (error) {
      const failed: string[] = []
      for (const step of steps.reverse()) {
        try {
          if (step.written && (await digest(step.path)) === step.written) await fs.unlink(step.path)
          if (step.moved) {
            await fs.copyFile(step.moved, step.path, constants.COPYFILE_EXCL)
            await fs.unlink(step.moved)
          }
        } catch {
          failed.push(step.path)
        }
      }
      if (failed.length)
        throw new Error(
          msg(
            '恢复中断，保留了现场和备份。请检查 ',
            'Restore interrupted. Backups retained. Check '
          ) + failed.join(', ')
        )
      delete task.restored
      delete task.pending
      await this.save(task)
      throw error
    } finally {
      for (const step of steps) {
        if (step.staged) await fs.unlink(step.staged).catch(() => undefined)
      }
    }
    for (const step of steps) {
      if (step.moved) await fs.unlink(step.moved).catch(() => undefined)
    }
    return task.files.map((file) => file.path)
  }
}
