/** @vitest-environment node */
import { expect, it, vi } from 'vitest'

let projects: object[] = []
vi.mock('../services/project', () => ({
  projectManager: { getInteractiveProjects: () => projects }
}))
vi.mock('../agent-v3/tools/registry', () => ({
  buildAllTools: () => [
    { name: 'ue_run_console_command', unrealBox: { risk: 'destructive' } },
    { name: 'ue_destroy_actor', unrealBox: { risk: 'destructive' } },
    {
      name: 'ue_locate',
      unrealBox: {},
      execute: async () => ({ content: [{ type: 'text', text: '选中了' }] })
    },
    {
      name: 'ue_open_level',
      unrealBox: {
        risk: 'destructive',
        riskFor: (args: { force?: boolean }) => (args.force === true ? 'destructive' : 'mutating')
      }
    }
  ]
}))
const callRequest = vi.fn()
vi.mock('../services', () => ({
  serviceManager: { getWebSocketService: () => ({ callRequest }) }
}))

const { finished, SkyTools } = await import('./tools')

const a = { connectionId: 'a', projectPath: 'H:/A', projectName: 'A', connectedAt: 1 }
const b = { connectionId: 'b', projectPath: 'H:/B', projectName: 'B', connectedAt: 2 }

it('通用控制台命令必须倒数，能撤销的关卡 Actor 删除仍能直接操作', async () => {
  const tools = new SkyTools()
  await tools.load([])
  expect(tools.risk('ue_run_console_command', { command: 'stat fps' })).toBe('destructive')
  expect(tools.risk('ue_destroy_actor', {})).toBe('mutating')
})

it('普通切图仍由插件检查脏包，强制切图保留注册表的破坏性风险', async () => {
  const tools = new SkyTools()
  await tools.load([])
  expect(tools.risk('ue_open_level', {})).toBe('mutating')
  expect(tools.risk('ue_open_level', { force: false })).toBe('mutating')
  expect(tools.risk('ue_open_level', { force: true })).toBe('destructive')
  expect(tools.risk('ue_open_level', { force: 'true' })).toBe('destructive')
})

it('聊天绑定 A 后，B 后连接也不能接管，断开只能重连 A', async () => {
  projects = [b, a]
  const tools = new SkyTools('h:\\A\\A.uproject')
  expect(new SkyTools().target()).toBeUndefined()
  expect(tools.target()?.connectionId).toBe('a')
  await tools.focus()
  expect(callRequest).toHaveBeenLastCalledWith('editor.get_focus_context', {}, 'a', 1500)
  projects = [b]
  expect(tools.target()).toBeUndefined()
  await expect(tools.undo('op')).resolves.toMatchObject({ ok: false })
  expect(callRequest).toHaveBeenCalledOnce()
  projects = [b, { ...a, connectionId: 'a2' }]
  expect(tools.target()?.connectionId).toBe('a2')
  projects = []
})

it('同时开着两个工程又没指定：说清楚开着哪几个，不说没连着', async () => {
  projects = [a, b]
  const tools = new SkyTools()
  await expect(tools.focus()).resolves.toContain('同时开着 2 个工程（A、B）')
  projects = []
  await expect(tools.focus()).resolves.toBe('没有连着的 UE 工程')
})

it('仅发送带操作标识的撤销，其他任务插入、部分成功和缺失回执都不能报成功', async () => {
  projects = [a]
  const tools = new SkyTools()
  const done = { ok: true, steps_applied: 2, steps_requested: 2, remaining: 3 }
  callRequest.mockResolvedValueOnce({ ...done, ok: false, steps_applied: 1, error: 'refused' })
  const partial = await tools.undo('op')
  expect(partial.ok).toBe(false)
  expect(partial.detail).toContain('1/2')
  expect(partial.detail).toContain('refused')
  expect(callRequest).toHaveBeenLastCalledWith(
    'editor.undo_owned',
    { operation: 'op' },
    'a',
    120000
  )
  for (const reply of [
    { ...done, steps_applied: 1 },
    { ...done, ok: false },
    {
      ok: false,
      steps_requested: 0,
      steps_applied: 0,
      error: 'Another task has made changes. Undo refused.'
    },
    { ok: false, steps_requested: 0, steps_applied: 1, error: 'No steps for this operation.' },
    { code: 404 }
  ]) {
    callRequest.mockResolvedValueOnce(reply)
    const refused = await tools.undo('op')
    expect(refused.ok).toBe(false)
    expect(refused.noSteps).toBeUndefined()
  }
  callRequest.mockResolvedValueOnce({
    ok: false,
    steps_requested: 0,
    steps_applied: 0,
    error: 'No steps for this operation.'
  })
  await expect(tools.undo('op')).resolves.toMatchObject({ ok: false, noSteps: true })
  callRequest.mockResolvedValueOnce(done)
  await expect(tools.undo('op')).resolves.toMatchObject({ ok: true })
  projects = []
})

it('改动有一件没办成就算没做完，只是读取的不受影响', () => {
  expect(finished('mutating', '更新了 1 个 Actor')).toBe(true)
  expect(finished('mutating', '⚠️ 部分完成：1 项成功 / 1 项失败。')).toBe(false)
  expect(finished('destructive', '⚠️ 点名的 1 个目标在关卡里没找到')).toBe(false)
  expect(finished('safe', '⚠️ 结果只列了前 50 个')).toBe(true)
})

it('编辑器卡一下断开了：等它连回来再执行；从没连过就直接说', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const signal = new AbortController().signal
  const tools = new SkyTools()
  await tools.load([])
  await expect(tools.run('ue_locate', {}, signal)).resolves.toMatchObject({ ok: false })
  projects = [{ connectionId: 'c', projectPath: 'H:/A', projectName: 'A', connectedAt: 1 }]
  tools.target()
  const [back] = projects
  projects = []
  setTimeout(() => (projects = [back]), 300)
  await expect(tools.run('ue_locate', {}, signal)).resolves.toMatchObject({
    ok: true,
    detail: '选中了'
  })
  vi.useRealTimers()
})
