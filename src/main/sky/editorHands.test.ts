/** @vitest-environment node */
import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import type { SkyTarget } from '../../shared/sky'
import type { SkyHands } from './contracts'
import { withEditor, type EditorCall } from './editorHands'

const target: SkyTarget = {
  id: 'u1',
  source: 'ue',
  name: '投射阴影',
  role: 'checkbox',
  rect: { x: 0, y: 0, width: 10, height: 10 }
}

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function setup(reply: object | undefined) {
  const base = {
    click: vi.fn(async () => ({ ok: true, detail: '老办法' })),
    type: vi.fn(async () => ({ ok: true, detail: '老办法' })),
    drag: vi.fn(async () => ({ ok: true, detail: '老办法' }))
  }
  const call = vi.fn(async () => reply)
  return { base, call, hands: withEditor(base as unknown as SkyHands, call as EditorCall) }
}

it('编辑器里的控件交给插件按，把按完的值带回来', async () => {
  const s = setup({ ok: true, handled: true, target: { value: 'True' } })
  await expect(s.hands.click(target, { count: 2 })).resolves.toEqual({
    ok: true,
    state: 'done',
    detail: '双击了「投射阴影」。现在的值：True'
  })
  expect(s.call).toHaveBeenCalledWith(
    'ui.press',
    { id: 'u1', button: 'left', count: 2 },
    expect.any(Number)
  )
  expect(s.base.click).not.toHaveBeenCalled()
})

it('随包插件注册按键和输入命令，输入结果使用控件实际读回值', async () => {
  const commands = readFileSync(
    'plugin/UnrealAgentLink/Source/UnrealAgentLink/Private/Commands/UAL_UiCommands.cpp',
    'utf8'
  )
  expect(commands).toContain('CommandMap.Add(TEXT("ui.press"), &Handle_Press)')
  expect(commands).toContain('CommandMap.Add(TEXT("ui.type"), &Handle_Type)')
  const s = setup({ ok: true, handled: true, value: '100', target: { value: '0' } })
  const result = await s.hands.type('250', target)
  expect(s.call).toHaveBeenCalledWith('ui.type', { id: target.id, text: '250' }, expect.any(Number))
  expect(result.detail).toContain('100')
  expect(result.detail).not.toContain('250')
  expect(s.base.type).not.toHaveBeenCalled()
})

it.each([
  { ok: true, handled: true, modal: 'Save' },
  { ok: false, handled: false, modal: true },
  { ok: true, handled: true, busy: true },
  { ok: false, handled: false, busy: true }
])('阻塞时不确认写入，也不改用系统键盘重试 %o', async (reply) => {
  const s = setup(reply)
  const result = await s.hands.type('250', target)
  expect(result).toMatchObject({ ok: false, state: 'pending' })
  expect(result.detail).toContain('待确认')
  expect(result.detail).not.toContain('已经确认')
  expect(s.base.type).not.toHaveBeenCalled()
})

it('插件仅向目标控件及子控件输入，弹窗期间拒绝排队执行非 UI 请求', () => {
  const dir = 'plugin/UnrealAgentLink/Source/UnrealAgentLink/Private/Commands/'
  const ui = readFileSync(dir + 'UAL_UiCommands.cpp', 'utf8')
  const guard = ui.indexOf('FocusPath.ContainsWidget(Original.Get())')
  expect(guard).toBeGreaterThan(0)
  expect(ui.indexOf('SendText(Focused.ToSharedRef(), Typing)')).toBeGreaterThan(guard)
  const handler = readFileSync(dir + 'UAL_CommandHandler.cpp', 'utf8')
  const blocked = handler.slice(
    handler.indexOf('if (FUAL_UiCommands::BlockedByDialog'),
    handler.indexOf('const FHandlerFunc* Handler = CommandMap.Find')
  )
  expect(blocked).toContain('SendError(RequestId, 409')
  expect(blocked).not.toContain('AddTicker')
})

it('派发后丢失回执时不回退到模拟鼠标，派发前的权限错误仍原样返回', async () => {
  const s = setup(undefined)
  s.call.mockRejectedValueOnce(new Error('request timed out'))
  await expect(s.hands.click(target)).resolves.toMatchObject({ ok: false, state: 'pending' })
  expect(s.base.click).not.toHaveBeenCalled()
  const denied = withEditor({} as SkyHands, () => {
    throw new Error('disabled')
  })
  await expect(denied.click(target)).rejects.toThrow('disabled')
})

it('没有连接时保留发送前的错误，不误记为已操作', async () => {
  const s = setup(undefined)
  s.call.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'E_CLIENT_NOT_FOUND' }))
  await expect(s.hands.click(target)).rejects.toThrow('offline')
  expect(s.base.click).not.toHaveBeenCalled()
})

it('灰的不点；控件没反应就让人看画面', async () => {
  const off = setup({ ok: false, error: 'disabled' })
  await expect(off.hands.click(target)).resolves.toMatchObject({
    state: 'failed',
    detail: expect.stringContaining('灰的')
  })
  const dead = setup({ ok: true, handled: false })
  await expect(dead.hands.type('250', target)).resolves.toMatchObject({ ok: false, state: 'sent' })
  expect(dead.base.type).not.toHaveBeenCalled()
})

it('从面板拖到视口里的一点：编号和坐标混着用，没落下去不算成', async () => {
  const spot: SkyTarget = {
    ...target,
    id: 'point-1',
    source: 'vision',
    editor: true,
    rect: { x: 90, y: 40, width: 20, height: 20 }
  }
  const s = setup({ ok: true, handled: true, dropped: true, created: ['Cube'] })
  await expect(s.hands.drag(target, spot)).resolves.toMatchObject({
    ok: true,
    detail: expect.stringContaining('场景里多了「Cube」')
  })
  expect(s.call).toHaveBeenCalledWith(
    'ui.drag',
    { from: { id: 'u1' }, to: { x: 100, y: 50 } },
    expect.any(Number)
  )
  const missed = setup({ ok: true, handled: true, dropped: false })
  await expect(missed.hands.drag(target, spot)).resolves.toMatchObject({ ok: false })
  const stuck = setup({ ok: false, error: 'not_draggable', side: 'from' })
  await expect(stuck.hands.drag(target, spot)).resolves.toMatchObject({
    detail: expect.stringContaining('起点：它拖不动')
  })
  // 旧插件：不拿落不下去的模拟拖拽充数
  const old = setup({ code: 404 })
  await expect(old.hands.drag(target, spot)).resolves.toMatchObject({ state: 'failed' })
  expect(old.base.drag).not.toHaveBeenCalled()
  await s.hands.drag(target, { ...spot, editor: false })
  expect(s.base.drag).toHaveBeenCalledOnce()
})

it('插件太旧、没连着、不是编辑器里的东西：用原来那双手', async () => {
  for (const reply of [undefined, { code: 404 }]) {
    const s = setup(reply)
    await expect(s.hands.click(target)).resolves.toMatchObject({ detail: '老办法' })
  }
  const s = setup({ ok: true, handled: true })
  await s.hands.click({ ...target, source: 'uia' })
  await s.hands.type('字', undefined)
  expect(s.call).not.toHaveBeenCalled()
})
