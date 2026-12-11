/**
 * `uebox acp`：按 Agent Client Protocol 当一个 Agent，让虚幻编辑器 5.9 的 Agent 面板
 * （Unreal Assistant → External Agent → Custom）直接用盒子的大脑。
 *
 * ## 为什么做成桥，而不是在 CLI 里再跑一个 Agent
 *
 * 盒子的价值在盒子里：用户配好的模型（订阅、中转站、国产模型）、审批档位、技能、素材库、
 * 对话记录。CLI 里另起一个 Agent 等于把这些全丢掉。所以这里只做翻译：面板说 ACP，
 * 盒子说 Rebox 协议（手机遥控用的那套），一轮对话就是盒子里的一条真对话，
 * 盒子的对话列表里看得到、接得上。
 *
 * ## 映射
 *
 * | ACP                          | 盒子                                         |
 * |------------------------------|----------------------------------------------|
 * | session/new                  | 记下工程目录；对话在第一句话时才建            |
 * | session/prompt               | 第一句 `POST /rc/chats`，之后 `send`         |
 * | session/update 正文/工具/计划 | 事件 `text` / `tool` / `tool-done`           |
 * | session/request_permission   | 事件 `approval`、`question`（每问一次）       |
 * | session/cancel               | `stop`                                       |
 *
 * 一轮结束时再读一次盘上的最终回复，把流式没送到的尾巴补上（对话刚建好的那一瞬，
 * 盒子还查不到它，最早的几个正文增量可能没推出来）。
 */

import { readdir } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

import type { BoxEvent, BoxLink, BoxProject } from './boxLink.js'

export const ACP_PROTOCOL_VERSION = 1

/** 盒子的审批档位，名字和盒子输入框那个下拉一致。面板上显示成会话模式 */
export const APPROVAL_MODES = [
  { id: 'read-only', name: '只读' },
  { id: 'ask', name: '请求批准' },
  { id: 'auto-edit', name: '自动批准' },
  { id: 'yolo', name: '完全访问权限' }
] as const

/** 盒子里「交给 Agent 定」那一项的占位答案，和主仓库 `shared/agentQuestion.ts` 一致 */
const DELEGATED_ANSWER = '\u0000delegate'

/** 面板这一侧：发通知、发请求等回复 */
export interface AcpClient {
  notify(method: string, params: unknown): void
  request(method: string, params: unknown): Promise<unknown>
}

export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message)
  }
}

type StopReason = 'end_turn' | 'cancelled'

interface Turn {
  chatId?: string
  /** 对话编号回来之前收到的事件，回来以后按顺序补 */
  early: BoxEvent[]
  streamed: string
  /** 上一个推出去的是工具：接下来的正文另起一段，不然工具前后两段话粘在一起 */
  afterTool: boolean
  /** 同名工具可能并行，按开始顺序配对 */
  openTools: Map<string, string[]>
  cancelled: boolean
  finish(result: { stopReason: StopReason } | { error: string }): void
}

interface Session {
  id: string
  cwd: string
  chatId?: string
  project?: BoxProject
  turn?: Turn
  /** 工具编号整个会话递增：面板按编号认卡片，每轮从 1 数会把新工具记到旧卡片上 */
  toolSeq: number
  /** 面板选的审批档位；对话还没建时先记着，建的时候带上 */
  approvalMode?: string
}

let sessionCounter = 0

export class UeboxAcpAgent {
  private readonly sessions = new Map<string, Session>()
  private link?: BoxLink
  private unsubscribe?: () => void

  constructor(
    private readonly client: AcpClient,
    private readonly connect: () => Promise<BoxLink>,
    private readonly version: string
  ) {}

  async handle(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: { image: false, audio: false, embeddedContext: true }
          },
          authMethods: [],
          agentInfo: { name: 'uebox', title: 'Unreal Box', version: this.version }
        }
      case 'authenticate':
        return {}
      case 'session/new':
        return this.newSession(params)
      case 'session/prompt':
        return this.prompt(params)
      case 'session/set_mode':
        return this.setMode(params)
      default:
        throw new AcpError(-32601, `不支持的方法：${method}`)
    }
  }

  /** 面板发来的通知（没有 id 的消息） */
  async notification(method: string, params: Record<string, unknown>): Promise<void> {
    if (method !== 'session/cancel') return
    const session = this.sessions.get(String(params.sessionId ?? ''))
    const turn = session?.turn
    if (!session || !turn) return
    turn.cancelled = true
    if (!turn.chatId) return
    await this.link?.stop(turn.chatId).catch(() => undefined)
    // 盒子正常会推 `stopped`；万一没推，也别让面板一直转圈
    setTimeout(() => turn.finish({ stopReason: 'cancelled' }), 10_000).unref?.()
  }

  close(): void {
    this.unsubscribe?.()
    this.link?.close()
  }

  private async ensureLink(): Promise<BoxLink> {
    if (this.link) return this.link
    const link = await this.connect()
    this.link = link
    this.unsubscribe = link.onEvent((event) => this.onEvent(event))
    return link
  }

  private async newSession(params: Record<string, unknown>): Promise<unknown> {
    const cwd = typeof params.cwd === 'string' && params.cwd ? resolve(params.cwd) : process.cwd()
    const link = await this.ensureLink()
    const options = await link.options().catch(() => ({ projects: [] as BoxProject[] }))
    const project = await pickProject(cwd, options.projects)
    sessionCounter += 1
    const id = `uebox-${Date.now().toString(36)}-${sessionCounter}`
    this.sessions.set(id, { id, cwd, toolSeq: 0, ...(project ? { project } : {}) })
    const fallback = 'defaultApprovalMode' in options ? options.defaultApprovalMode : undefined
    const current = APPROVAL_MODES.some((mode) => mode.id === fallback) ? fallback! : 'ask'
    return {
      sessionId: id,
      modes: { currentModeId: current, availableModes: APPROVAL_MODES.map((mode) => ({ ...mode })) }
    }
  }

  private async setMode(params: Record<string, unknown>): Promise<Record<string, never>> {
    const session = this.sessions.get(String(params.sessionId ?? ''))
    if (!session) throw new AcpError(-32602, '没有这个会话，请新开一个。')
    const modeId = String(params.modeId ?? '')
    if (!APPROVAL_MODES.some((mode) => mode.id === modeId)) {
      throw new AcpError(-32602, `没有这个模式：${modeId}`)
    }
    session.approvalMode = modeId
    if (session.chatId) await (await this.ensureLink()).setApprovalMode(session.chatId, modeId)
    return {}
  }

  private async prompt(params: Record<string, unknown>): Promise<{ stopReason: StopReason }> {
    const session = this.sessions.get(String(params.sessionId ?? ''))
    if (!session) throw new AcpError(-32602, '没有这个会话，请新开一个。')
    if (session.turn) throw new AcpError(-32602, '上一句还在跑，等它结束或先停止。')
    const text = promptText(params.prompt)
    if (!text) throw new AcpError(-32602, '这一句是空的。')

    const link = await this.ensureLink()
    let resolveTurn: (result: { stopReason: StopReason } | { error: string }) => void = () =>
      undefined
    const done = new Promise<{ stopReason: StopReason } | { error: string }>((resolveDone) => {
      resolveTurn = resolveDone
    })
    const turn: Turn = {
      early: [],
      streamed: '',
      afterTool: false,
      openTools: new Map(),
      cancelled: false,
      finish: (result) => {
        if (session.turn !== turn) return
        session.turn = undefined
        resolveTurn(result)
      }
    }
    session.turn = turn

    try {
      if (session.chatId) {
        turn.chatId = session.chatId
        await link.send(session.chatId, text)
      } else {
        const chatId = await link.newChat(text, session.project, session.approvalMode)
        session.chatId = chatId
        turn.chatId = chatId
        for (const event of turn.early.splice(0)) this.apply(session, turn, event)
        // 对话编号回来之前面板就点了停止
        if (turn.cancelled) await link.stop(chatId).catch(() => undefined)
      }
    } catch (error) {
      session.turn = undefined
      throw new AcpError(-32000, (error as Error).message)
    }

    const result = await done
    if ('error' in result) throw new AcpError(-32000, result.error)
    if (result.stopReason === 'end_turn') await this.sendTail(session, turn)
    return result
  }

  private onEvent(event: BoxEvent): void {
    if (event.type === 'link-closed') {
      for (const session of this.sessions.values()) {
        session.turn?.finish({ error: '和虚幻盒子的连接断了。确认盒子还开着，再发一次。' })
      }
      this.link = undefined
      return
    }
    for (const session of this.sessions.values()) {
      const turn = session.turn
      if (!turn) continue
      if (!turn.chatId) {
        // 第一句话的对话编号还没回来：先攒着，编号对上了再补
        if (!session.chatId) turn.early.push(event)
        continue
      }
      if (event.chatId === turn.chatId) this.apply(session, turn, event)
    }
  }

  private update(session: Session, update: Record<string, unknown>): void {
    this.client.notify('session/update', { sessionId: session.id, update })
  }

  private apply(session: Session, turn: Turn, event: BoxEvent): void {
    if (event.chatId !== turn.chatId) return
    switch (event.type) {
      case 'text':
        if (!event.text) return
        turn.streamed += event.text
        this.update(session, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: turn.afterTool && turn.streamed !== event.text ? `\n\n${event.text}` : event.text
          }
        })
        turn.afterTool = false
        return
      case 'report':
        if (!event.message) return
        this.update(session, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: event.message }
        })
        return
      case 'tool': {
        const name = event.toolName ?? 'tool'
        session.toolSeq += 1
        turn.afterTool = true
        const id = `${turn.chatId}-t${session.toolSeq}`
        turn.openTools.set(name, [...(turn.openTools.get(name) ?? []), id])
        this.update(session, {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: event.target ? `${name} · ${event.target}` : name,
          kind: toolKind(name),
          status: 'in_progress'
        })
        return
      }
      case 'tool-done': {
        const name = event.toolName ?? 'tool'
        const queue = turn.openTools.get(name) ?? []
        const id = queue.shift()
        if (id) {
          this.update(session, {
            sessionUpdate: 'tool_call_update',
            toolCallId: id,
            status: 'completed'
          })
        }
        if (Array.isArray(event.plan) && event.plan.length > 0) {
          this.update(session, {
            sessionUpdate: 'plan',
            entries: event.plan.map((item) => ({
              content: String(item.content ?? ''),
              priority: 'medium',
              status: planStatus(item.status)
            }))
          })
        }
        return
      }
      case 'approval':
        void this.askApproval(session, turn, event)
        return
      case 'question':
        void this.askQuestions(session, turn, event)
        return
      case 'done':
        turn.finish({ stopReason: turn.cancelled ? 'cancelled' : 'end_turn' })
        return
      case 'stopped':
        turn.finish({ stopReason: 'cancelled' })
        return
      case 'error':
        if (turn.cancelled) turn.finish({ stopReason: 'cancelled' })
        else turn.finish({ error: event.message || '虚幻盒子这一轮出错了。' })
        return
    }
  }

  private async askApproval(session: Session, turn: Turn, event: BoxEvent): Promise<void> {
    const chatId = turn.chatId
    const toolCallId = event.toolCallId
    if (!chatId || !toolCallId || !this.link) return
    const options = [
      { optionId: 'approve', name: '允许', kind: 'allow_once' },
      ...(event.allowAlways
        ? [{ optionId: 'always', name: '总是允许', kind: 'allow_always' }]
        : []),
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' }
    ]
    const picked = await this.client
      .request('session/request_permission', {
        sessionId: session.id,
        toolCall: {
          toolCallId: `${chatId}-approval-${toolCallId}`,
          title: event.toolName ?? '',
          kind: toolKind(event.toolName ?? ''),
          status: 'pending'
        },
        options
      })
      .then(selectedOption)
      .catch(() => null)
    const verdict = picked === 'approve' || picked === 'always' ? picked : 'reject'
    // 用户可能已经在盒子里点过了，那时这边的回答会被拒，没关系
    await this.link.approval(chatId, toolCallId, verdict).catch(() => undefined)
  }

  /** 盒子的提问一次可能有几问，面板一次只能问一个选择题，就一问一问地问 */
  private async askQuestions(session: Session, turn: Turn, event: BoxEvent): Promise<void> {
    const chatId = turn.chatId
    const toolCallId = event.toolCallId
    const questions = event.questions ?? []
    if (!chatId || !toolCallId || !this.link || questions.length === 0) return

    const answers: string[] = []
    for (const [index, question] of questions.entries()) {
      const options = [
        ...question.options.map((option, i) => ({
          optionId: `o${i}`,
          name: option.label,
          kind: 'allow_once'
        })),
        { optionId: 'delegate', name: '你来定', kind: 'allow_once' }
      ]
      const picked = await this.client
        .request('session/request_permission', {
          sessionId: session.id,
          toolCall: {
            toolCallId: `${chatId}-question-${toolCallId}-${index}`,
            title: question.question,
            kind: 'think',
            status: 'pending'
          },
          options
        })
        .then(selectedOption)
        .catch(() => null)
      if (picked === null) {
        await this.link.question(chatId, toolCallId, 'cancel').catch(() => undefined)
        return
      }
      const option = /^o(\d+)$/.exec(picked)
      answers.push(
        option ? (question.options[Number(option[1])]?.label ?? DELEGATED_ANSWER) : DELEGATED_ANSWER
      )
    }

    const allDelegated = answers.every((answer) => answer === DELEGATED_ANSWER)
    await this.link
      .question(
        chatId,
        toolCallId,
        allDelegated ? 'decline' : 'accept',
        allDelegated ? undefined : answers
      )
      .catch(() => undefined)
  }

  /** 流式没送到的那部分正文，按盘上最终的回复补齐 */
  private async sendTail(session: Session, turn: Turn): Promise<void> {
    if (!turn.chatId || !this.link) return
    const messages = await this.link.messages(turn.chatId).catch(() => [])
    const last = [...messages].reverse().find((message) => message.role === 'assistant')
    const final = last?.text ?? ''
    if (!final || final === turn.streamed) return
    const tail = tailAfter(final, turn.streamed)
    if (!tail) return
    this.update(session, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: tail }
    })
  }
}

/**
 * 盘上的最终回复里，流式已经送过的那部分之后还剩什么。
 *
 * 比的时候不看空白：盘上的段落之间有换行，流式那边是原样拼接的。对不上（流式里有盘上
 * 没有的字）就不补，宁可少一截也不重复。
 */
export function tailAfter(final: string, streamed: string): string {
  let i = 0
  for (const char of streamed) {
    if (/\s/.test(char)) continue
    while (i < final.length && /\s/.test(final[i])) i += 1
    if (final[i] !== char) return ''
    i += 1
  }
  const tail = final.slice(i)
  return tail.trim() ? tail : ''
}

function selectedOption(result: unknown): string | null {
  const outcome = (result as { outcome?: { outcome?: string; optionId?: string } } | null)?.outcome
  return outcome?.outcome === 'selected' && typeof outcome.optionId === 'string'
    ? outcome.optionId
    : null
}

function planStatus(status: string | undefined): 'pending' | 'in_progress' | 'completed' {
  return status === 'completed' || status === 'in_progress' ? status : 'pending'
}

/** ACP 的工具分类只影响面板上的图标，认不出的一律 other */
export function toolKind(name: string): string {
  if (
    /^(read|get|list|describe|inspect|find|search|grep|library_search)/.test(name) ||
    /_(describe|get_graph|search|list)$/.test(name)
  ) {
    return /search|find|grep/.test(name) ? 'search' : 'read'
  }
  if (/delete|remove|destroy/.test(name)) return 'delete'
  if (/move|rename/.test(name)) return 'move'
  if (/run_shell|python|console|execute|compile|playtest|autoplay/.test(name)) return 'execute'
  if (/web_read|web_search|browser/.test(name)) return 'fetch'
  if (/write|edit|set_|create|apply|add_|spawn|import|save/.test(name)) return 'edit'
  return 'other'
}

/** 面板发来的内容块拼成一句话。引用的文件给路径，嵌进来的文本原样附上 */
export function promptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return ''
  const parts: string[] = []
  for (const block of prompt as Array<Record<string, unknown>>) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'resource_link' && typeof block.uri === 'string')
      parts.push(`@${block.uri}`)
    else if (block?.type === 'resource') {
      const resource = block.resource as { uri?: string; text?: string } | undefined
      if (resource?.text)
        parts.push(`${resource.uri ? `${resource.uri}\n` : ''}\`\`\`\n${resource.text}\n\`\`\``)
      else if (resource?.uri) parts.push(`@${resource.uri}`)
    }
  }
  return parts.join('\n\n').trim()
}

const normalize = (path: string): string =>
  resolve(path)
    .replace(/[\\/]+$/, '')
    .toLowerCase()

/**
 * 面板的工作目录对上盒子里登记的哪个工程。
 *
 * 盒子记的 `path` 可能是工程目录，也可能是 `.uproject` 文件。对不上登记的就按目录里的
 * `.uproject` 取名字交过去，盒子会按名字找；连 `.uproject` 都没有就不带工程。
 */
export async function pickProject(
  cwd: string,
  projects: BoxProject[]
): Promise<BoxProject | undefined> {
  const dir = normalize(cwd)
  const matched = projects.find((project) => {
    if (!project.path) return false
    const path = normalize(project.path)
    return path === dir || (path.endsWith('.uproject') && normalize(dirname(path)) === dir)
  })
  if (matched) return { name: matched.name, ...(matched.path ? { path: matched.path } : {}) }

  const entries = await readdir(cwd).catch(() => [] as string[])
  const uproject = entries.find((name) => name.toLowerCase().endsWith('.uproject'))
  if (!uproject) return undefined
  const name = basename(uproject, '.uproject')
  const byName = projects.find((project) => project.name === name)
  return byName ? { name: byName.name, ...(byName.path ? { path: byName.path } : {}) } : { name }
}
