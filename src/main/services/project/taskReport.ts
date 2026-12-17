import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { currentMainLanguage } from '../../i18n'
import { verifiedImages } from './taskEvidence'
import type { Evidence, RecordOfWork } from './projectMemory'
import { taskId } from './taskFiles'

const snapshot = z.object({
  task_id: taskId,
  restored: z.boolean(),
  can_restore: z.boolean(),
  conflicts: z.array(z.string()),
  files: z.array(z.object({ path: z.string(), change: z.string() }))
})
const escapeCell = (s: string): string =>
  s.replace(/[\r\n]+/g, ' ').replace(/[\\|\x60*_<>[\]~!]/g, '\\$&')

interface Picture {
  run: number
  target?: string
  path: string
}
type TaskReport = z.infer<typeof snapshot> & {
  as_of: string
  report: string
  status: string
  omitted: number
  events: Omit<Evidence, 'images'>[]
  pictures: Picture[]
}

// A report is a dated view of a task, never a permission to roll it back.
// Regenerate on request so restore state and screenshot permissions are rechecked.
export async function taskReport(
  project: string,
  storage: string,
  id: string,
  work: RecordOfWork | undefined,
  raw: unknown,
  allowed: boolean
): Promise<TaskReport> {
  const task = raw ? snapshot.parse(raw) : null
  if ((work && work.id !== id) || (task && task.task_id !== id) || (!task && !work))
    throw new Error('Unknown task in this project.')
  const en = currentMainLanguage() === 'en-US'
  const t = (zh: string, english: string): string => (en ? english : zh)
  const at = new Date().toISOString()
  const status = task?.restored
    ? t('已经恢复', 'Already restored')
    : task?.can_restore
      ? t('快照文件当前可恢复', 'Snapshot files currently restorable')
      : task?.conflicts.length
        ? t('存在冲突，不能恢复', 'Restore blocked by conflicts')
        : t('无可恢复的文件快照', 'No restorable snapshot')
  const translations = new Map(
    Object.entries({
      modified: '修改',
      created: '新增',
      deleted: '删除',
      completed: '已执行',
      clean: '已保存，无剩余脏包',
      dirty: '仍有未保存内容',
      passed: '通过',
      failed: '失败',
      observed: '已观察，未断言',
      inconclusive: '证据不足',
      error: '调用异常',
      returned: '已返回，结果未核验'
    })
  )
  const describe = (v: string): string => escapeCell(en ? v : (translations.get(v) ?? v))
  const lines = [
    '# ' + escapeCell(basename(project, '.uproject')) + ' · ' + t('任务验收', 'Task review'),
    '',
    at + ' · ' + id,
    '',
    '**' + status + '**',
    t(
      '仅适用于记录的文件。恢复前需重新检查未保存内容和文件冲突。',
      'Recorded files only. Recheck unsaved edits and conflicts before restoring.'
    ),
    ...(task?.conflicts ?? []).map((c) => '- ' + escapeCell(c)),
    '',
    '## ' + t('已记录的文件', 'Recorded files'),
    '',
    ...(task?.files.map((f) => '- ' + describe(f.change) + ' · ' + escapeCell(f.path)) ?? []),
    ...(!task?.files.length ? [t('没有已保存文件的记录。', 'No saved files recorded.')] : [])
  ]
  const events = work?.events ?? []
  const indices = events.flatMap((e, i) => (e.tool === 'ue_playtest' ? [i] : []))
  const plays = indices.map((i) => events[i])
  const pictures: Picture[] = []
  let run = 0
  lines.push(
    '',
    '## ' + t('执行与复测', 'Actions and checks'),
    '',
    t(
      '每行只描述该次操作。未观测到结果或仅完成调用均不代表通过。',
      'Each row is a single result. Returned or missing observations do not imply a pass.'
    )
  )
  if (work?.omitted)
    lines.push('', t('已省略早期记录数 ', 'Earlier entries omitted ') + work.omitted)
  if (events.length)
    lines.push(
      '',
      t('| 操作 | 引擎结果 | 对象及属性 |', '| Action | Result | Targets and fields |'),
      '| --- | --- | --- |'
    )
  else lines.push('', t('没有保留试玩或编译证据。', 'No retained play or compilation evidence.'))
  for (const event of events) {
    const isPlay = event.tool === 'ue_playtest'
    const label = isPlay
      ? (event.replay ? t('自动回归 ', 'Auto regression ') : t('试玩 ', 'Play ')) + ++run
      : event.tool
    const checks = event.checks === undefined ? '' : ' · ' + event.checks + t(' 项检查', ' checks')
    const failed = event.failed ? ' · ' + event.failed + t(' 失败', ' failed') : ''
    const names = [...event.targets, ...(event.fields ?? []), ...(event.keys ?? [])]
    lines.push(
      '| ' +
        escapeCell(label) +
        ' | ' +
        describe(event.status) +
        checks +
        failed +
        ' | ' +
        escapeCell(names.join(', ')) +
        ' |'
    )
    if (isPlay && pictures.length < 12) {
      const paths = await verifiedImages(project, event, allowed)
      if (paths.length) pictures.push({ run, target: event.targets[0], path: paths[0] })
    }
  }
  const samples = plays.flatMap((e, i) =>
    (e.observations ?? []).map((row) => '- ' + (i + 1) + ' · ' + escapeCell(row))
  )
  if (samples.length)
    lines.push(
      '',
      '## ' +
        t(
          '玩家输入与实测值（每轮首个目标）',
          'Confirmed input and measurements (first target per run)'
        ),
      '',
      ...samples
    )
  lines.push('', '## ' + t('试玩关键画面', 'Playtest frames'), '')
  if (!pictures.length) lines.push(t('无可核验的截图。', 'No verifiable screenshots available.'))
  const before = pictures.find(
    (p) => p.target && events.slice(0, indices[p.run - 1]).every((e) => e.tool === 'ue_playtest')
  )
  const after =
    before &&
    !work?.omitted &&
    [...pictures]
      .reverse()
      .find(
        (p) =>
          p.target === before.target &&
          events
            .slice(0, indices[p.run - 1])
            .some((e) => e.tool === 'ue_save' && e.status === 'clean') &&
          events.slice(indices[p.run - 1]).every((e) => e.tool === 'ue_playtest')
      )
  const link = (path: string): string =>
    pathToFileURL(path).href.replaceAll('(', '%28').replaceAll(')', '%29')
  if (before && after) {
    lines.push(
      '### ' + escapeCell(before.target ?? ''),
      '',
      t('| 修改前 | 保存后 |', '| Before edits | After save |'),
      '| --- | --- |',
      '| ![' +
        before.run +
        '](' +
        link(before.path) +
        ') | ![' +
        after.run +
        '](' +
        link(after.path) +
        ') |',
      ''
    )
  }
  for (const picture of pictures) {
    if (after && (picture === before || picture === after)) continue
    const label = t('试玩 ', 'Play ') + picture.run + ' · ' + escapeCell(picture.target ?? 'PIE')
    lines.push('### ' + label, '', '![' + label + '](' + link(picture.path) + ')', '')
  }
  if (pictures.length >= 12)
    lines.push(t('仅显示前 12 组画面。', 'Only the first 12 sets of frames are shown.'))
  const dir = join(storage, 'ProjectMemory', createHash('sha256').update(project).digest('hex'))
  const file = join(dir, taskId.parse(id) + '.md')
  const tmp = file + '.' + randomUUID()
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(tmp, lines.join('\n') + '\n', { flag: 'wx', mode: 0o600 })
  await fs.rename(tmp, file)
  return {
    task_id: id,
    as_of: at,
    report: file,
    status,
    can_restore: !!task?.can_restore,
    restored: !!task?.restored,
    conflicts: task?.conflicts ?? [],
    files: task?.files ?? [],
    omitted: work?.omitted ?? 0,
    events: events.map(
      ({ tool, at, status, targets, checks, failed, fields, keys, observations }) => ({
        tool,
        at,
        status,
        targets,
        checks,
        failed,
        fields,
        keys,
        observations
      })
    ),
    pictures
  }
}
