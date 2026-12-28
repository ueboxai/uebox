import type { SkyTarget } from '../../shared/sky'
import type { SkyActResult, SkyHands } from './contracts'
import { centerOf } from './windows'

/**
 * 编辑器里的控件由插件直接按，不走系统鼠标键盘。
 *
 * 虚幻收到后台投递的点击时，先看**真实鼠标**在哪个窗口上，再按坐标找控件。用户的鼠标停在
 * 主窗口时，点菜单项会落到菜单底下（2026-12-28 真机）。插件在编辑器内部派发就没有这回事，
 * 用户同时用着鼠标也不打架，还能读回按完之后的值。
 *
 * 插件太旧或者没连着时，退回原来那双手。
 */

interface Reply {
  code?: number
  ok?: boolean
  error?: string
  handled?: boolean
  target?: { value?: string }
  value?: string
  /** 按完弹出来的窗口或菜单 */
  opened?: string
  /** 弹了要先处理的对话框，编辑器在等人 */
  modal?: string
  /** 拖拽落下去了没有 */
  dropped?: boolean
  /** 拖进场景后多出来的物体 */
  created?: string[]
  /** 用户撤销栈上新的一步 */
  changed?: string
  /** 编辑器卡住了，结果还不知道 */
  busy?: boolean
  /** 拖拽出错时是哪一头 */
  side?: 'from' | 'to'
}

export type EditorCall = <T>(
  command: string,
  params: object,
  timeoutMs?: number
) => Promise<T | undefined>

const TIMEOUT_MS = 8_000

const REASONS: Record<string, string> = {
  disabled: '它现在是灰的，不能操作',
  unknown_id: '这个编号过期了，重新找一次',
  gone: '控件已经不在了，重新找一次',
  hidden: '控件滚出去了或者被盖住了，重新找一次',
  outside: '这个位置不在编辑器窗口上',
  not_editable: '这里不能打字',
  read_only: '它是只读的',
  not_draggable: '它拖不动，换别的办法',
  too_close: '起点和终点太近',
  in_use: '用户自己正拖着东西',
  interrupted: '中途用户点了别处，没做完'
}

export function withEditor(hands: SkyHands, call: EditorCall): SkyHands {
  /** 插件认的写法：有编号用编号，指着画面说的用坐标。不在编辑器里回 undefined */
  const address = (target: SkyTarget): { id: string } | { x: number; y: number } | undefined => {
    if (target.source === 'ue') return { id: target.id }
    return target.editor ? centerOf(target.rect) : undefined
  }

  /** 回 undefined：这条路走不通，换原来那双手 */
  async function direct(
    command: string,
    params: object,
    action: string,
    signal: AbortSignal | undefined
  ): Promise<SkyActResult | undefined> {
    signal?.throwIfAborted()
    const reply = await call<Reply>(command, params, TIMEOUT_MS)
    signal?.throwIfAborted()
    if (!reply || reply.code === 404) return undefined
    if (!reply.ok) {
      const reason = REASONS[reply.error ?? ''] ?? reply.error ?? '编辑器没说原因'
      const side = reply.side && (reply.side === 'from' ? '起点：' : '终点：')
      return { ok: false, state: 'failed', detail: `没做成：${action}。${side ?? ''}${reason}` }
    }
    const value = reply.value ?? reply.target?.value
    const after = [
      value !== undefined && `现在的值：${value.slice(0, 80)}`,
      reply.modal && `弹出了对话框「${reply.modal}」，编辑器在等它`,
      reply.opened && `弹出了「${reply.opened}」`,
      reply.created?.length && `场景里多了「${reply.created.join('」「')}」`,
      reply.changed && `用户的撤销栈多了一步「${reply.changed}」`,
      reply.busy && '编辑器还卡着，先看画面确认结果'
    ].filter(Boolean)
    return reply.handled && reply.dropped !== false
      ? { ok: true, state: 'done', detail: [action, ...after].join('。') }
      : { ok: false, state: 'sent', detail: `${action}，但控件没有反应。先看画面变没变。` }
  }

  const named = (target: SkyTarget): string => `「${target.name || target.role}」`

  return {
    ...hands,
    async click(target, options = {}, signal) {
      const at = address(target)
      if (!at) return hands.click(target, options, signal)
      const { button = 'left', count = 1 } = options
      const verb = button === 'right' ? '右键点了' : count === 2 ? '双击了' : '点了'
      return (
        (await direct('ui.press', { ...at, button, count }, verb + named(target), signal)) ??
        hands.click(target, options, signal)
      )
    },
    async type(text, target, signal) {
      if (target?.source !== 'ue') return hands.type(text, target, signal)
      return (
        (await direct(
          'ui.type',
          { id: target.id, text },
          `输入到${named(target)}，已经确认`,
          signal
        )) ?? hands.type(text, target, signal)
      )
    },
    async drag(from, to, signal) {
      const [start, end] = [address(from), address(to)]
      if (!start || !end) return hands.drag(from, to, signal)
      return (
        (await direct('ui.drag', { from: start, to: end }, `拖了${named(from)}`, signal)) ?? {
          // 后台模拟的拖拽在编辑器里落不下去，画面却会动，看着像做成了
          ok: false,
          state: 'failed',
          detail: '现在装的插件拖不了编辑器里的东西，换 ue 工具直接办'
        }
      )
    }
  }
}
