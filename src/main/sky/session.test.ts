/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SkyEvent, SkyFrame } from '../../shared/sky'
import type { AiProviderSettings } from '../ai/types'

import { SkySession, userEdits, type SkyParts } from './session'
import { withEditor, type EditorCall } from './editorHands'
import { candidates, quietest } from './think'

vi.mock('../ai/piCompletion', () => ({ resolveModel: vi.fn(), assistantMessage: vi.fn() }))
vi.mock('../ai/store', () => ({ readSettings: vi.fn() }))

const frame = {
  id: 1,
  width: 960,
  height: 540,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  jpeg: new Uint8Array([1])
} as SkyFrame

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function setup(replies: string[]) {
  const sent: SkyEvent[] = []
  const tools = {
    load: vi.fn(),
    usage: () => [{ name: 'fps', usage: '{}' }],
    target: () => ({ connectionId: 'c', projectPath: 'H:/A', name: 'A' }),
    risk: (name: string, args: { force?: boolean }) => {
      if (name === 'ue_open_level' && args.force) return 'destructive'
      if (name === 'set' || name === 'ue_focus_viewport' || name === 'ue_open_level')
        return 'mutating'
      return name === 'fps' ? 'safe' : undefined
    },
    run: vi.fn<SkyParts['tools']['run']>(async () => ({
      ok: true,
      detail: '帧率 60'
    })),
    focus: async () => '',
    undo: vi.fn<SkyParts['tools']['undo']>(async () => ({ ok: true, detail: '退回了 2 步' })),
    call: async () => undefined
  }
  const asked: string[] = []
  const parts = {
    eye: {
      start: vi.fn(async () => undefined),
      stop: vi.fn(),
      running: true,
      latest: () => frame,
      recent: () => [],
      settle: async () => ({ changed: true })
    },
    finder: {
      windows: async () => [],
      at: async () => undefined,
      find: async () => [],
      track: async () => undefined
    },
    pen: {
      draw: vi.fn(),
      erase: vi.fn(),
      clear: vi.fn(),
      fly: vi.fn(),
      hideCursor: vi.fn(),
      list: () => []
    },
    hands: {},
    takeover: {
      guard: vi.fn(),
      idle: vi.fn(async () => true),
      userActive: false,
      expect: vi.fn(),
      onTake: () => () => undefined,
      onRelease: () => () => undefined,
      start: vi.fn(),
      stop: vi.fn()
    },
    mind: {
      seesImages: true,
      open: vi.fn(async () => undefined),
      think: async function* () {
        yield replies.shift() ?? 'done'
      },
      ask: vi.fn(async (_system: string, messages: { text: string }[]) => {
        asked.push(messages.at(-1)!.text)
        return replies.shift() ?? 'no'
      })
    },
    tools,
    store: {
      memoryFor: async () => '- 单位用米',
      remember: vi.fn(async () => undefined),
      listRoutines: async () => []
    }
  }
  const ports = {
    armStop: vi.fn(),
    send: (event: SkyEvent) => void sent.push(event),
    speak: vi.fn<(text: string) => boolean>(() => false),
    hush: vi.fn(),
    running: () => 0,
    pointer: () => ({ x: 0, y: 0 })
  }
  return {
    sent,
    parts,
    ports,
    tools,
    asked,
    sky: new SkySession(parts as unknown as SkyParts, ports)
  }
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('SkySession', () => {
  it('演示采集期间保留停止快捷键，自动到期后释放', async () => {
    const s = setup(['routine record "布光"\ndone'])
    await s.sky.brain.hear('看我演示布光')
    expect(s.sky.brain.busy).toBe(false)
    expect(s.ports.armStop).toHaveBeenLastCalledWith(true)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(s.ports.armStop).toHaveBeenLastCalledWith(false)
    s.sky.close()
  })

  it('说停止也结束演示采集，后续定时器不再读取画面', async () => {
    const s = setup(['routine record "布光"\ndone'])
    const latest = vi.spyOn(s.parts.eye, 'latest')
    await s.sky.open({ disabledTools: [] })
    s.sky.hear('看我演示布光')
    await vi.advanceTimersByTimeAsync(100)
    latest.mockClear()
    await vi.advanceTimersByTimeAsync(1500)
    expect(latest).toHaveBeenCalled()
    s.sky.listener.final('停止')
    latest.mockClear()
    await vi.advanceTimersByTimeAsync(3000)
    expect(latest).not.toHaveBeenCalled()
    expect(s.sent).toContainEqual({ type: 'stop-tasks' })
    s.sky.close()
  })

  it('没在通话就出字幕，在通话就念；记忆和工具进提示词', async () => {
    const s = setup(['say "在呢"\ndone', 'say "好"\ndone'])
    await s.sky.open({ disabledTools: [] })
    expect(s.sky.system()).toContain('单位用米')
    expect(s.sky.system()).toContain('fps {}')
    s.sky.hear('在吗')
    await vi.advanceTimersByTimeAsync(10)
    expect(s.sent).toContainEqual({ type: 'say', text: '在呢' })
    s.ports.speak.mockReturnValue(true)
    s.sky.hear('好的')
    await vi.advanceTimersByTimeAsync(10)
    expect(s.sent).not.toContainEqual({ type: 'say', text: '好' })
    s.sky.close()
    expect(s.parts.eye.stop).toHaveBeenCalled()
  })

  it('交出去的活带名字，主窗口没回应就如实说没交出去', async () => {
    const s = setup(['task "楼梯" "搭十级楼梯"\n', 'done'])
    s.sky.hear('搭个楼梯')
    await vi.advanceTimersByTimeAsync(10)
    const event = s.sent.find((item) => item.type === 'dispatch')
    expect(event).toMatchObject({ name: '楼梯', text: '搭十级楼梯' })
    await vi.advanceTimersByTimeAsync(16_000)
    expect(s.sky.brain.busy).toBe(false)
  })

  it('撤回退掉这一次改的全部几步，没有可退的就告诉它换办法', async () => {
    const s = setup(['ue set {}\n', 'done'])
    s.sky.hear('改一下')
    await vi.advanceTimersByTimeAsync(10)
    s.sky.hear('撤回')
    await vi.advanceTimersByTimeAsync(10)
    const operation = s.tools.run.mock.calls[0][3]
    expect(operation).toBeTruthy()
    expect(s.tools.undo).toHaveBeenCalledWith(operation)
  })

  it('跳过没有事务的视口操作，一次撤回只退最近一组真实改动', async () => {
    const s = setup(['ue set {}\ndone', 'ue set {}\ndone', 'ue ue_focus_viewport {}\ndone'])
    for (const text of ['调灯光', '移动物体', '对准物体']) await s.sky.brain.hear(text)
    const [light, move, focus] = s.tools.run.mock.calls.map((call) => call[3])
    s.tools.undo.mockResolvedValueOnce({ ok: false, noSteps: true, detail: '空事务' })
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo.mock.calls).toEqual([[focus], [move]])
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo).toHaveBeenLastCalledWith(light)
  })

  it('编辑器操作尚待确认，撤回不会越过它直接退更早的工程改动', async () => {
    const s = setup(['ue set {}\ndone', 'type "250"\ndone', 'done'])
    Object.assign(s.parts.hands, {
      type: async () => ({ ok: false, state: 'pending', detail: '操作结果待确认。' })
    })
    await s.sky.brain.hear('移动物体')
    await s.sky.brain.hear('输入数值')
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo).not.toHaveBeenCalled()
    expect(s.sent).toContainEqual({ type: 'say', text: expect.stringContaining('待确认') })
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo).toHaveBeenCalledOnce()
  })

  it('同一句话里模型重新规划并再次撤回，不算用户的第二次确认', async () => {
    const s = setup(['ue set {}\ndone', 'type "250"\ndone', 'done', 'undo', 'undo', 'done'])
    Object.assign(s.parts.hands, {
      type: async () => ({ ok: false, state: 'pending', detail: '操作结果待确认。' })
    })
    await s.sky.brain.hear('移动物体')
    await s.sky.brain.hear('输入数值')
    await s.sky.brain.hear('帮我把最后那个操作撤掉吧')
    expect(s.tools.undo).not.toHaveBeenCalled()
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo).toHaveBeenCalledOnce()
  })

  it.each([
    { ok: true, handled: true },
    { ok: false, busy: true }
  ])('操作发出后叫停，不等编辑器回执 %j 就能保护之前的改动，迟到结果不重复记账', async (reply) => {
    const s = setup(['ue set {}\ndone', 'type "250" into "大小"\ndone'])
    const target = {
      id: 'input',
      name: '大小',
      role: 'input',
      source: 'ue',
      rect: { x: 0, y: 0, width: 10, height: 10 }
    }
    Object.assign(s.parts.finder, { find: async () => [target], track: async () => target })
    const sent = Promise.withResolvers<void>()
    const ack = Promise.withResolvers<typeof reply>()
    const call = vi.fn(() => {
      sent.resolve()
      return ack.promise
    })
    Object.assign(s.parts.hands, withEditor({} as SkyParts['hands'], call as EditorCall))
    await s.sky.brain.hear('移动物体')
    const typing = s.sky.brain.hear('输入数值')
    await sent.promise
    s.sky.stop()
    await typing
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo).not.toHaveBeenCalled()
    expect(s.sent).toContainEqual({ type: 'say', text: expect.stringContaining('待确认') })
    ack.resolve(reply)
    await vi.advanceTimersByTimeAsync(0)
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo).toHaveBeenCalledOnce()
    expect(call).toHaveBeenCalledOnce()
  })

  it.each(['E_TIMEOUT', 'E_CONNECTION_CLOSED', 'interrupted'])(
    '编辑器操作结果未确认（%s），第一次撤回不越过它',
    async (code) => {
      const s = setup(['ue set {}\ndone', 'type "250" into "大小"\ndone', 'done'])
      const target = {
        id: 'input',
        name: '大小',
        role: 'input',
        source: 'ue',
        rect: { x: 0, y: 0, width: 10, height: 10 }
      }
      Object.assign(s.parts.finder, { find: async () => [target], track: async () => target })
      const call = vi.fn(async () => {
        if (code === 'interrupted') return { ok: false, error: code }
        throw Object.assign(new Error(code), { code })
      })
      Object.assign(s.parts.hands, withEditor({} as SkyParts['hands'], call as EditorCall))
      await s.sky.brain.hear('移动物体')
      await s.sky.brain.hear('输入数值')
      await s.sky.brain.hear('撤回')
      expect(call).toHaveBeenCalledOnce()
      expect(s.tools.undo).not.toHaveBeenCalled()
      expect(s.sent).toContainEqual({ type: 'say', text: expect.stringContaining('待确认') })
      await s.sky.brain.hear('撤回')
      expect(s.tools.undo).toHaveBeenCalledOnce()
    }
  )

  it('最近一步是点击就说退不了，不悄悄去退更早的改动；再说一次才退', async () => {
    const s = setup(['ue set {}\ndone', 'press delete\ndone'])
    const hands = s.parts.hands as { press?: unknown }
    hands.press = vi.fn(async () => ({ ok: true, state: 'done', detail: '按了' }))
    await s.sky.brain.hear('移动物体')
    await s.sky.brain.hear('按一下删除键')
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo).not.toHaveBeenCalled()
    expect(s.sent).toContainEqual({
      type: 'say',
      text: '上一步是按 delete，Sky 退不了。再说一次撤回，就退更早的改动。'
    })
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo).toHaveBeenCalledOnce()
  })

  it('改了配置这类不进撤销栈的，说清楚退不了；保存、试玩直接跳过', async () => {
    const s = setup(['ue set {}\ndone', 'ue ue_open_level {"path":"/Game/B"}\ndone'])
    await s.sky.brain.hear('移动物体')
    await s.sky.brain.hear('打开关卡')
    s.tools.undo.mockResolvedValueOnce({ ok: false, noSteps: true, detail: '空事务' })
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo).toHaveBeenCalledOnce()
    expect(s.sent).toContainEqual({ type: 'say', text: expect.stringContaining('打开关卡') })
  })

  it('撤销受阻时保留原操作，不越过其他任务或部分失败', async () => {
    const s = setup(['ue set {}\ndone', 'ue set {}\ndone'])
    await s.sky.brain.hear('调灯光')
    await s.sky.brain.hear('移动物体')
    const last = s.tools.run.mock.calls[1][3]
    s.tools.undo.mockResolvedValueOnce({ ok: false, detail: '其他任务已修改工程' })
    await s.sky.brain.hear('撤回')
    await s.sky.brain.hear('撤回')
    expect(s.tools.undo.mock.calls).toEqual([[last], [last]])
  })

  it('强制切图必须单独警告丢失改动，倒数中叫停不执行，普通切图不倒数', async () => {
    const s = setup([
      'countdown "打开地图"\nue ue_open_level {"path":"/Game/B","force":true}\ndone',
      'ue ue_open_level {"path":"/Game/B"}\ndone'
    ])
    const forced = s.sky.brain.hear('强制切换关卡')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(s.sent).toContainEqual({
      type: 'countdown',
      text: '丢弃未保存的改动并切换关卡',
      left: 2
    })
    s.sky.stop()
    await forced
    expect(s.tools.run).not.toHaveBeenCalled()
    await s.sky.brain.hear('正常打开关卡')
    expect(s.tools.run).toHaveBeenCalledOnce()
    expect(s.tools.run.mock.calls[0][1]).toEqual({ path: '/Game/B' })
  })

  it('学过的流程告诉模型叫什么，它才知道该照着做', async () => {
    const s = setup([])
    s.parts.store.listRoutines = async () => [{ name: '灯光规范' }] as never
    expect(s.sky.system()).not.toContain('灯光规范')
    await s.sky.refreshMemory()
    expect(s.sky.system()).toContain('「灯光规范」')
  })

  it('没在忙的时候按停，盯着的也放掉', async () => {
    const s = setup(['watch "编译完成" then "叫我"\ndone', 'no', 'no'])
    s.sky.hear('编译完叫我')
    await vi.advanceTimersByTimeAsync(10)
    s.sky.stop()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(s.asked).toHaveLength(0)
  })

  it('倒数三秒，期间按停就不做', async () => {
    const s = setup(['countdown "删除材质"\nue set {}\n'])
    s.sky.hear('删了吧')
    await vi.advanceTimersByTimeAsync(1_500)
    expect(s.sent.filter((item) => item.type === 'countdown').map((item) => item.left)).toEqual([
      3, 2
    ])
    s.sky.stop()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(s.tools.run).not.toHaveBeenCalled()
    expect(s.sent.at(-1)).not.toMatchObject({ type: 'countdown', left: 1 })
    expect(s.ports.hush).toHaveBeenCalled()
  })

  it('读对过一次就一直读它，数据没变不再问模型', async () => {
    const s = setup(['watch "帧率到 60" then "叫我"\ndone', 'ue fps {}', 'no'])
    s.sky.hear('帧率到 60 叫我')
    await vi.advanceTimersByTimeAsync(45_000)
    expect(s.asked).toHaveLength(2)
    expect(s.tools.run.mock.calls.length).toBeGreaterThan(2)
    // 隔久了还是会重新看一眼画面
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.asked.length).toBeGreaterThan(2)
    s.sky.close()
  })

  it('读了看不出来，下次告诉它换一个', async () => {
    const s = setup(['watch "帧率到 60" then "叫我"\ndone', 'ue fps {}', 'unsure', 'no'])
    s.sky.hear('帧率到 60 叫我')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(s.asked[2]).toContain('换一个：ue fps {}')
    s.sky.close()
  })

  it('盯着的条件画面上看不出来，会先用只读工具查一次', async () => {
    const s = setup(['watch "帧率到 60" then "叫我"\ndone', 'ue fps {}', 'yes', 'say "到了"\ndone'])
    s.sky.hear('帧率到 60 叫我')
    await vi.advanceTimersByTimeAsync(12_000)
    expect(s.asked[1]).toContain('帧率 60')
    expect(s.sent).toContainEqual({ type: 'say', text: '到了' })
    s.sky.close()
  })
})

it('关思考：Claude 不传才是关，关不掉的用最低档；别家传 off', () => {
  expect(quietest({ api: 'anthropic-messages' })).toBeUndefined()
  expect(quietest({ api: 'anthropic-messages', thinkingLevelMap: { off: null } })).toBe('low')
  expect(quietest({ api: 'openai-completions' })).toBe('off')
  expect(quietest({ api: 'openai-responses', thinkingLevelMap: { off: null } })).toBe('low')
})

it('用户的改动带事务编号', () => {
  expect(
    userEdits({
      entries: [
        {
          id: '7',
          title: '移动',
          objects: [{ name: '门', class: 'Actor' }],
          properties: ['Z = 200']
        }
      ]
    })
  ).toEqual(['7|移动：门（Actor）：Z = 200'])
})

it('有看得懂图的模型就只在它们里面挑，对话选的排最前', () => {
  const settings = {
    roles: {
      chat: { providerId: 'p', modelId: 'text' },
      vision: { providerId: 'p', modelId: 'see' },
      agent: { providerId: 'p', modelId: 'big' }
    },
    providers: [
      {
        id: 'p',
        kind: 'chat',
        models: [{ id: 'text' }, { id: 'see' }, { id: 'big', supportsVision: true }]
      }
    ]
  } as unknown as AiProviderSettings
  const picked = candidates(settings, { providerId: 'p', modelId: 'big' })
  expect(picked.map((mind) => mind.binding.modelId)).toEqual(['big', 'see'])
  // 没指定用途的，标价低的先进来测
  const priced = candidates(settings, undefined, (id) => (id === 'big' ? 1 : undefined))
  expect(priced.map((mind) => mind.binding.modelId)).toContain('big')
})
