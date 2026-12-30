import type { SkyTarget } from '../../shared/sky'
import { runAbortable } from '../agent-v3/tools/abortable'
import { mt } from '../i18n'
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
  modal?: string | boolean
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

// 给插件的十秒忙碌检测留出回执时间。
const TIMEOUT_MS = 12_000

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
    // 发出去以后停止只能取消等待。立刻留下待确认记录，避免下一句话先于回执撤掉以前的改动。
    let reply: Reply | undefined
    let submitted = false
    try {
      reply = await runAbortable(command, signal, () => {
        const response = call<Reply>(command, params, TIMEOUT_MS)
        submitted = true
        return response
      })
    } catch (error) {
      // 请求超时或断线时编辑器可能已经执行。发送前的权限、目标检查失败仍走原错误。
      const code = (error as { code?: string } | null)?.code
      if (
        !signal?.aborted &&
        (!submitted || code === 'E_CLIENT_NOT_FOUND' || code === 'E_MESSAGE_TOO_LARGE')
      )
        throw error
      return { ok: false, state: 'pending', detail: mt('sky.unconfirmed') }
    }
    // interrupted 也可能发生在已输入文字、等待回车时。不能当作肯定没有写入。
    if (signal?.aborted || reply?.error === 'interrupted')
      return { ok: false, state: 'pending', detail: mt('sky.unconfirmed') }
    if (!reply || reply.code === 404) return undefined
    // 兼容旧插件：弹窗或忙碌时即使带着 handled，也只证明事件发出去了。
    if (reply.modal || reply.busy) {
      const title = typeof reply.modal === 'string' ? `「${reply.modal}」` : ''
      return {
        ok: false,
        // 弹窗本身就会改变画面，不能走 sent 的画面变化推断。
        state: 'pending',
        detail: reply.modal
          ? `操作结果待确认，先处理编辑器对话框${title}，再检查实际结果。`
          : '编辑器仍忙，操作结果待确认。先检查画面，避免重复执行。'
      }
    }
    if (!reply.ok) {
      const reason = REASONS[reply.error ?? ''] ?? reply.error ?? '编辑器没说原因'
      const side = reply.side && (reply.side === 'from' ? '起点：' : '终点：')
      return { ok: false, state: 'failed', detail: `没做成：${action}。${side ?? ''}${reason}` }
    }
    const value = reply.value ?? reply.target?.value
    const after = [
      value !== undefined && `现在的值：${value.slice(0, 80)}`,
      reply.opened && `弹出了「${reply.opened}」`,
      reply.created?.length && `场景里多了「${reply.created.join('」「')}」`,
      reply.changed && `用户的撤销栈多了一步「${reply.changed}」`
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
        (await direct('ui.type', { id: target.id, text }, `输入到${named(target)}`, signal)) ??
        hands.type(text, target, signal)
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
