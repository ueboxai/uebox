/** @vitest-environment node */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import {
  AcpError,
  pickProject,
  promptText,
  tailAfter,
  UeboxAcpAgent,
  type AcpClient
} from './agent.js'
import type { BoxEvent, BoxLink, BoxMessage, BoxProject } from './boxLink.js'
import { StdioConnection } from './stdio.js'

/** 假盒子：记下收到的命令，事件由测试手动推 */
class FakeLink implements BoxLink {
  calls: Array<[string, ...unknown[]]> = []
  listener?: (event: BoxEvent) => void
  final: BoxMessage[] = []
  projectList: BoxProject[] = []
  /** newChat 回来之前先推的事件（模拟对话刚建好时的竞争） */
  beforeChatReturns: BoxEvent[] = []

  async options(): Promise<{ projects: BoxProject[]; defaultApprovalMode?: string }> {
    return { projects: this.projectList, defaultApprovalMode: 'auto-edit' }
  }
  async setApprovalMode(chatId: string, mode: string): Promise<void> {
    this.calls.push(['setApprovalMode', chatId, mode])
  }
  async newChat(text: string, project?: BoxProject, approvalMode?: string): Promise<string> {
    this.calls.push(['newChat', text, project, ...(approvalMode ? [approvalMode] : [])])
    for (const event of this.beforeChatReturns) this.listener?.(event)
    return 'chat-1'
  }
  async send(chatId: string, text: string): Promise<void> {
    this.calls.push(['send', chatId, text])
  }
  async stop(chatId: string): Promise<void> {
    this.calls.push(['stop', chatId])
  }
  async approval(chatId: string, toolCallId: string, verdict: string): Promise<void> {
    this.calls.push(['approval', chatId, toolCallId, verdict])
  }
  async question(
    chatId: string,
    toolCallId: string,
    action: string,
    answers?: string[]
  ): Promise<void> {
    this.calls.push(['question', chatId, toolCallId, action, answers])
  }
  async messages(): Promise<BoxMessage[]> {
    return this.final
  }
  onEvent(listener: (event: BoxEvent) => void): () => void {
    this.listener = listener
    return () => undefined
  }
  close(): void {
    this.listener = undefined
  }
  emit(event: Omit<BoxEvent, 'chatId'> & { chatId?: string }): void {
    this.listener?.({ chatId: 'chat-1', ...event })
  }
}

/** 假面板：记下通知，审批按预设的选项回 */
class FakeClient implements AcpClient {
  updates: Array<Record<string, unknown>> = []
  requests: Array<{ method: string; params: Record<string, unknown> }> = []
  answers: Array<string | null> = []
  notify(_method: string, params: unknown): void {
    this.updates.push((params as { update: Record<string, unknown> }).update)
  }
  async request(method: string, params: unknown): Promise<unknown> {
    this.requests.push({ method, params: params as Record<string, unknown> })
    const pick = this.answers.shift()
    return pick === null || pick === undefined
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: pick } }
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

async function setup(): Promise<{
  agent: UeboxAcpAgent
  link: FakeLink
  client: FakeClient
  sessionId: string
}> {
  const link = new FakeLink()
  const client = new FakeClient()
  const agent = new UeboxAcpAgent(client, async () => link, '0.0.0-test')
  const { sessionId } = (await agent.handle('session/new', { cwd: tmpdir(), mcpServers: [] })) as {
    sessionId: string
  }
  return { agent, link, client, sessionId }
}

describe('UeboxAcpAgent', () => {
  it('initialize 报协议版本和不支持的能力', async () => {
    const { agent } = await setup()
    const result = (await agent.handle('initialize', { protocolVersion: 1 })) as Record<
      string,
      unknown
    >
    expect(result.protocolVersion).toBe(1)
    expect(result.agentCapabilities).toMatchObject({ loadSession: false })
  })

  it('第一句建对话、流式正文、工具和计划，done 结束成 end_turn', async () => {
    const { agent, link, client, sessionId } = await setup()
    const turn = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '加二段跳' }]
    })
    await tick()
    link.emit({ type: 'text', text: '好的，' })
    link.emit({ type: 'tool', toolName: 'blueprint_apply_graph', target: 'BP_Hero' })
    link.emit({
      type: 'tool-done',
      toolName: 'blueprint_apply_graph',
      plan: [{ content: '改蓝图', status: 'completed' }]
    })
    link.emit({ type: 'text', text: '改完了。' })
    link.final = [{ role: 'assistant', text: '好的，改完了。' }]
    link.emit({ type: 'done' })

    expect(await turn).toEqual({ stopReason: 'end_turn' })
    expect(link.calls[0]).toEqual(['newChat', '加二段跳', undefined])
    const kinds = client.updates.map((update) => update.sessionUpdate)
    expect(kinds).toEqual([
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'plan',
      'agent_message_chunk'
    ])
    expect(client.updates[1]).toMatchObject({
      title: 'blueprint_apply_graph · BP_Hero',
      kind: 'edit',
      status: 'in_progress'
    })
    expect(client.updates[2]).toMatchObject({
      toolCallId: client.updates[1].toolCallId,
      status: 'completed'
    })
  })

  it('第二句走 send，不再建对话', async () => {
    const { agent, link, sessionId } = await setup()
    const first = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '一' }]
    })
    await tick()
    link.emit({ type: 'done' })
    await first
    const second = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '二' }]
    })
    await tick()
    link.emit({ type: 'done' })
    await second
    expect(link.calls.filter((call) => call[0] === 'newChat')).toHaveLength(1)
    expect(link.calls).toContainEqual(['send', 'chat-1', '二'])
  })

  it('对话编号回来之前的正文不丢；盘上的尾巴补齐', async () => {
    const { agent, link, client, sessionId } = await setup()
    link.beforeChatReturns = [{ type: 'text', text: '早到的', chatId: 'chat-1' }]
    const turn = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'x' }]
    })
    await tick()
    link.final = [
      { role: 'user', text: 'x' },
      { role: 'assistant', text: '早到的和漏掉的' }
    ]
    link.emit({ type: 'done' })
    await turn
    const texts = client.updates.map(
      (update) => (update.content as { text?: string } | undefined)?.text
    )
    expect(texts).toEqual(['早到的', '和漏掉的'])
  })

  it('工具编号整个会话不重复；工具后面的正文另起一段', async () => {
    const { agent, link, client, sessionId } = await setup()
    for (const word of ['一', '二']) {
      const turn = agent.handle('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: word }]
      })
      await tick()
      link.emit({ type: 'text', text: '先看看。' })
      link.emit({ type: 'tool', toolName: 'list_local_dir' })
      link.emit({ type: 'tool-done', toolName: 'list_local_dir' })
      link.emit({ type: 'text', text: '看完了。' })
      link.emit({ type: 'done' })
      await turn
    }
    const ids = client.updates
      .filter((u) => u.sessionUpdate === 'tool_call')
      .map((u) => u.toolCallId)
    expect(new Set(ids).size).toBe(2)
    const texts = client.updates
      .filter((u) => u.sessionUpdate === 'agent_message_chunk')
      .map((u) => (u.content as { text: string }).text)
    expect(texts.slice(0, 2)).toEqual(['先看看。', '\n\n看完了。'])
  })

  it('审批档位当会话模式：默认跟盒子，建对话前选的带进去，建好后改的发给盒子', async () => {
    const link = new FakeLink()
    const agent = new UeboxAcpAgent(new FakeClient(), async () => link, 'test')
    const created = (await agent.handle('session/new', { cwd: tmpdir() })) as {
      sessionId: string
      modes: { currentModeId: string; availableModes: Array<{ id: string }> }
    }
    expect(created.modes.currentModeId).toBe('auto-edit')
    expect(created.modes.availableModes.map((mode) => mode.id)).toEqual([
      'read-only',
      'ask',
      'auto-edit',
      'yolo'
    ])

    const { sessionId } = created
    await agent.handle('session/set_mode', { sessionId, modeId: 'read-only' })
    const turn = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'x' }]
    })
    await tick()
    link.emit({ type: 'done' })
    await turn
    expect(link.calls[0]).toEqual(['newChat', 'x', undefined, 'read-only'])

    await agent.handle('session/set_mode', { sessionId, modeId: 'yolo' })
    expect(link.calls).toContainEqual(['setApprovalMode', 'chat-1', 'yolo'])
    await expect(agent.handle('session/set_mode', { sessionId, modeId: 'god' })).rejects.toThrow(
      '没有这个模式'
    )
  })

  it('别的对话的事件不串进来', async () => {
    const { agent, link, client, sessionId } = await setup()
    const turn = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'x' }]
    })
    await tick()
    link.emit({ type: 'text', text: '别人的', chatId: 'chat-2' })
    link.emit({ type: 'done' })
    await turn
    expect(client.updates).toEqual([])
  })

  it('审批转成 request_permission，回答原样交回盒子', async () => {
    const { agent, link, client, sessionId } = await setup()
    client.answers = ['always']
    const turn = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'x' }]
    })
    await tick()
    link.emit({
      type: 'approval',
      toolCallId: 'a1',
      toolName: 'ue_run_python_script',
      allowAlways: true
    })
    await tick()
    await tick()
    expect(client.requests[0].method).toBe('session/request_permission')
    const options = client.requests[0].params.options as Array<{ optionId: string; kind: string }>
    expect(options.map((option) => option.kind)).toEqual([
      'allow_once',
      'allow_always',
      'reject_once'
    ])
    expect(link.calls).toContainEqual(['approval', 'chat-1', 'a1', 'always'])
    link.emit({ type: 'done' })
    await turn
  })

  it('面板取消审批算拒绝', async () => {
    const { agent, link, client, sessionId } = await setup()
    client.answers = [null]
    const turn = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'x' }]
    })
    await tick()
    link.emit({ type: 'approval', toolCallId: 'a1', toolName: 'delete_assets', allowAlways: false })
    await tick()
    await tick()
    expect(link.calls).toContainEqual(['approval', 'chat-1', 'a1', 'reject'])
    link.emit({ type: 'done' })
    await turn
  })

  it('提问一问一问地问，选项和「你来定」都交回去', async () => {
    const { agent, link, client, sessionId } = await setup()
    client.answers = ['o1', 'delegate']
    const turn = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'x' }]
    })
    await tick()
    link.emit({
      type: 'question',
      toolCallId: 'q1',
      questions: [
        { question: '跳几段？', options: [{ label: '两段' }, { label: '三段' }] },
        { question: '要音效吗？', options: [{ label: '要' }, { label: '不要' }] }
      ]
    })
    for (let i = 0; i < 6; i++) await tick()
    expect(client.requests).toHaveLength(2)
    const answered = link.calls.find((call) => call[0] === 'question')
    expect(answered).toEqual(['question', 'chat-1', 'q1', 'accept', ['三段', '\u0000delegate']])
    link.emit({ type: 'done' })
    await turn
  })

  it('取消：发 stop，盒子回 stopped 后结束成 cancelled', async () => {
    const { agent, link, sessionId } = await setup()
    const turn = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'x' }]
    })
    await tick()
    await agent.notification('session/cancel', { sessionId })
    expect(link.calls).toContainEqual(['stop', 'chat-1'])
    link.emit({ type: 'stopped' })
    expect(await turn).toEqual({ stopReason: 'cancelled' })
  })

  it('盒子这一轮出错：prompt 回错误，带盒子的原话', async () => {
    const { agent, link, sessionId } = await setup()
    const turn = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'x' }]
    })
    await tick()
    link.emit({ type: 'error', message: '模型额度用完了' })
    await expect(turn).rejects.toThrow('模型额度用完了')
  })

  it('连接断了：正在跑的那一轮报错结束', async () => {
    const { agent, link, sessionId } = await setup()
    const turn = agent.handle('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'x' }]
    })
    await tick()
    link.listener?.({ type: 'link-closed', chatId: '' })
    await expect(turn).rejects.toThrow('连接断了')
  })
})

describe('tailAfter', () => {
  it('不看空白地对齐，回剩下的部分', () => {
    expect(tailAfter('先看看。\n\n看完了。还有一句', '先看看。看完了。')).toBe('还有一句')
  })
  it('全送过了、或者对不上，都不补', () => {
    expect(tailAfter('先看看。\n\n看完了。', '先看看。看完了。')).toBe('')
    expect(tailAfter('完全不同的回复', '先看看。')).toBe('')
  })
  it('一个字都没送到时补全文', () => {
    expect(tailAfter('全文', '')).toBe('全文')
  })
})

describe('promptText', () => {
  it('文本、引用的文件和嵌入的内容拼成一句', () => {
    expect(
      promptText([
        { type: 'text', text: '看看这个' },
        { type: 'resource_link', uri: 'file:///D:/Game/Source/Hero.cpp', name: 'Hero.cpp' },
        { type: 'resource', resource: { uri: 'file:///a.txt', text: 'hello' } }
      ])
    ).toBe('看看这个\n\n@file:///D:/Game/Source/Hero.cpp\n\nfile:///a.txt\n```\nhello\n```')
  })
})

describe('pickProject', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('按目录对上盒子登记的工程，登记的是 .uproject 也认', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-proj-'))
    dirs.push(dir)
    const picked = await pickProject(dir, [
      { name: 'Other', path: 'D:/Else' },
      { name: 'Demo', path: join(dir, 'Demo.uproject') }
    ])
    expect(picked).toEqual({ name: 'Demo', path: join(dir, 'Demo.uproject') })
  })

  it('没登记时按目录里的 .uproject 取名字', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-proj-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'Runner.uproject'), '{}')
    expect(await pickProject(dir, [])).toEqual({ name: 'Runner' })
  })

  it('目录里没有工程就不带', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-proj-'))
    dirs.push(dir)
    expect(await pickProject(dir, [])).toBeUndefined()
  })
})

describe('StdioConnection', () => {
  it('一行一条：请求回结果，未知方法回 -32601，错误把下一步提示并进 message', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const lines: string[] = []
    output.on('data', (chunk) => lines.push(...String(chunk).split('\n').filter(Boolean)))
    const connection = new StdioConnection(input, output)
    const served = connection.serve({
      handle: async (method) => {
        if (method === 'initialize') return { protocolVersion: 1 }
        if (method === 'boom')
          throw Object.assign(new Error('连不上虚幻盒子。'), { hint: '把盒子打开。' })
        throw new AcpError(-32601, 'nope')
      },
      notification: async () => undefined
    })
    input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n')
    input.write('{"jsonrpc":"2.0","id":2,"method":"whatever","params":{}}\n')
    input.write('{"jsonrpc":"2.0","id":3,"method":"boom","params":{}}\n')
    await tick()
    await tick()
    input.end()
    await served
    const byId = new Map(lines.map((line) => JSON.parse(line)).map((reply) => [reply.id, reply]))
    expect(byId.get(1)).toEqual({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } })
    expect(byId.get(2).error.code).toBe(-32601)
    expect(byId.get(3).error.message).toBe('连不上虚幻盒子。把盒子打开。')
  })

  it('发出去的请求收到回复就 resolve', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const connection = new StdioConnection(input, output)
    void connection.serve({ handle: async () => null, notification: async () => undefined })
    const pending = connection.request('session/request_permission', {})
    input.write(
      '{"jsonrpc":"2.0","id":1,"result":{"outcome":{"outcome":"selected","optionId":"approve"}}}\n'
    )
    await expect(pending).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'approve' }
    })
    input.end()
  })
})
