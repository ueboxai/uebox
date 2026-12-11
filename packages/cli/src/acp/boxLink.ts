/**
 * 连盒子的对话通道（`/rc/`，Rebox 协议），给 `uebox acp` 用。
 *
 * 和 MCP 同一个端口、同一个令牌（盒子主进程把 `/rc/` 挂在对外服务上，见主仓库
 * `src/main/remote/localLink.ts`）。HTTP 发命令，WebSocket 收实时事件。
 * 协议全文在 box-remote-app 仓库的 docs/PROTOCOL.zh-CN.md。
 */

import type { HostConnection } from '../config.js'
import { UeboxError } from '../errors.js'

/** 实时事件。只列这边用得到的字段，其余原样留着 */
export interface BoxEvent {
  type: string
  chatId: string
  text?: string
  toolName?: string
  target?: string
  toolCallId?: string
  allowAlways?: boolean
  risk?: string
  message?: string
  status?: string
  plan?: Array<{ content?: string; status?: string }>
  questions?: Array<{
    header?: string
    question: string
    multiSelect?: boolean
    options: Array<{ label: string; description?: string }>
  }>
}

export interface BoxProject {
  name: string
  path?: string
  connected?: boolean
}

export interface BoxOptions {
  projects: BoxProject[]
  /** 盒子当前的默认审批档位 */
  defaultApprovalMode?: string
}

export interface BoxMessage {
  role: string
  text?: string
  status?: string
  outcome?: string
}

/** `uebox acp` 用到的那几样操作。测试里换成假的 */
export interface BoxLink {
  options(): Promise<BoxOptions>
  newChat(text: string, project?: BoxProject, approvalMode?: string): Promise<string>
  setApprovalMode(chatId: string, approvalMode: string): Promise<void>
  send(chatId: string, text: string): Promise<void>
  stop(chatId: string): Promise<void>
  approval(
    chatId: string,
    toolCallId: string,
    verdict: 'approve' | 'always' | 'reject'
  ): Promise<void>
  question(
    chatId: string,
    toolCallId: string,
    action: 'accept' | 'decline' | 'cancel',
    answers?: string[]
  ): Promise<void>
  messages(chatId: string): Promise<BoxMessage[]>
  onEvent(listener: (event: BoxEvent) => void): () => void
  close(): void
}

/** 盒子回的错误码 → 给人看的话。面板会原样显示 */
const COMMAND_ERRORS: Record<string, string> = {
  noWindow: '虚幻盒子的主窗口没开。把盒子打开再发一次。',
  timeout: '虚幻盒子没有及时响应。确认盒子没有卡在弹窗上，再发一次。',
  busy: '这条对话还在跑。等它跑完，或者先停止。',
  unauthorized: '虚幻盒子不认这个令牌。重启一次编辑器面板里的 Agent 再试。'
}

function describe(status: number, body: { error?: string; message?: string }): string {
  const code = body.error ?? ''
  if (COMMAND_ERRORS[code]) return COMMAND_ERRORS[code]
  if (status === 404 && code === 'notFound') {
    return '这个虚幻盒子还不支持在编辑器面板里对话。把盒子更新到最新版。'
  }
  return `虚幻盒子拒绝了这次请求（${status} ${code || body.message || ''}）。`.replace(' ）', '）')
}

/** 最小的 WebSocket 形状。Node 22 起全局就有 WebSocket，这里不引依赖 */
interface SocketLike {
  readyState: number
  send(data: string): void
  close(): void
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void
}

type SocketCtor = new (url: string) => SocketLike

/** 连上并认证。认证失败、超时都按连不上处理 */
export async function openBoxLink(host: HostConnection, timeoutMs = 5_000): Promise<BoxLink> {
  const base = host.url.endsWith('/') ? host.url.slice(0, -1) : host.url
  const Socket = (globalThis as { WebSocket?: SocketCtor }).WebSocket
  if (!Socket) {
    throw new UeboxError(
      'SERVICE_UNAVAILABLE',
      '当前运行环境没有 WebSocket，连不上虚幻盒子的对话通道。',
      '用虚幻盒子安装目录里的 uebox.cmd 启动，或者换 Node 22 以上。'
    )
  }

  const listeners = new Set<(event: BoxEvent) => void>()
  const socket = new Socket(`${base.replace(/^http/, 'ws')}/rc/events`)
  let ready = false
  // 连上以后断了（盒子退出、重启了对外服务）：告诉上面，正在跑的那一轮就此结束
  socket.addEventListener('close', () => {
    if (!ready) return
    for (const listener of listeners) listener({ type: 'link-closed', chatId: '' })
  })

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close()
      reject(
        new UeboxError(
          'SERVICE_UNAVAILABLE',
          `连接虚幻盒子超时（${host.url}）。`,
          '确认虚幻盒子正在运行，且「MCP → 对外暴露虚幻引擎能力」开着。'
        )
      )
    }, timeoutMs)
    socket.addEventListener('open', () =>
      socket.send(JSON.stringify({ type: 'auth', token: host.token }))
    )
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(
        new UeboxError(
          'SERVICE_UNAVAILABLE',
          `连不上虚幻盒子（${host.url}）。`,
          '确认虚幻盒子正在运行，且「MCP → 对外暴露虚幻引擎能力」开着。'
        )
      )
    })
    socket.addEventListener('close', () => {
      clearTimeout(timer)
      reject(new UeboxError('AUTH_FAILED', '虚幻盒子拒绝了连接。', '把盒子更新到最新版再试。'))
    })
    socket.addEventListener('message', (event) => {
      let parsed: { type?: string } & Partial<BoxEvent>
      try {
        parsed = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (parsed.type === 'ready') {
        clearTimeout(timer)
        ready = true
        resolve()
        return
      }
      if (typeof parsed.chatId !== 'string') return
      for (const listener of listeners) listener(parsed as BoxEvent)
    })
  })

  const request = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    let response: Response
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${host.token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })
    } catch {
      throw new UeboxError('SERVICE_UNAVAILABLE', '和虚幻盒子的连接断了。', '确认盒子还开着。')
    }
    const data = (await response.json().catch(() => ({}))) as T & {
      error?: string
      message?: string
    }
    if (!response.ok) throw new UeboxError('TOOL_FAILED', describe(response.status, data))
    return data
  }

  const chatPath = (chatId: string): string => `/rc/chats/${encodeURIComponent(chatId)}`

  return {
    async options() {
      const data = await request<{ projects?: BoxProject[]; defaultApprovalMode?: string }>(
        'GET',
        '/rc/options'
      )
      return {
        projects: Array.isArray(data.projects) ? data.projects : [],
        ...(typeof data.defaultApprovalMode === 'string'
          ? { defaultApprovalMode: data.defaultApprovalMode }
          : {})
      }
    },
    async newChat(text, project, approvalMode) {
      const data = await request<{ chatId?: string }>('POST', '/rc/chats', {
        text,
        ...(project
          ? { project: { name: project.name, ...(project.path ? { path: project.path } : {}) } }
          : {}),
        ...(approvalMode ? { settings: { approvalMode } } : {})
      })
      if (!data.chatId) throw new UeboxError('TOOL_FAILED', '虚幻盒子没有回对话编号。')
      return data.chatId
    },
    async setApprovalMode(chatId, approvalMode) {
      await request('POST', `${chatPath(chatId)}/settings`, { approvalMode })
    },
    async send(chatId, text) {
      await request('POST', `${chatPath(chatId)}/send`, { text })
    },
    async stop(chatId) {
      await request('POST', `${chatPath(chatId)}/stop`, {})
    },
    async approval(chatId, toolCallId, verdict) {
      await request('POST', `${chatPath(chatId)}/approval`, { toolCallId, verdict })
    },
    async question(chatId, toolCallId, action, answers) {
      await request('POST', `${chatPath(chatId)}/question`, {
        toolCallId,
        action,
        ...(answers ? { answers } : {})
      })
    },
    async messages(chatId) {
      const data = await request<{ messages?: BoxMessage[] }>('GET', chatPath(chatId))
      return Array.isArray(data.messages) ? data.messages : []
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {
      listeners.clear()
      socket.close()
    }
  }
}
