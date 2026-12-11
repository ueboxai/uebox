/**
 * ACP 的传输层：标准输入输出上按行分隔的 JSON-RPC 2.0。
 *
 * stdout 只许写协议消息 —— 一行一条。日志一律走 stderr，编辑器会把 stderr 的最后几行
 * 当作 Agent 退出的原因显示出来。
 */

import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'

import { AcpError, type AcpClient } from './agent.js'

export interface AcpHandler {
  handle(method: string, params: Record<string, unknown>): Promise<unknown>
  notification(method: string, params: Record<string, unknown>): Promise<void>
}

interface Message {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string }
}

export class StdioConnection implements AcpClient {
  private nextId = 1
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  private handler?: AcpHandler

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly log: (line: string) => void = () => undefined
  ) {}

  /** 开始读。输入关掉（编辑器关了面板）时 resolve */
  serve(handler: AcpHandler): Promise<void> {
    this.handler = handler
    const lines = createInterface({ input: this.input, crlfDelay: Infinity })
    lines.on('line', (line) => {
      if (line.trim()) void this.receive(line)
    })
    return new Promise((resolve) =>
      lines.on('close', () => {
        for (const waiter of this.pending.values()) waiter.reject(new Error('closed'))
        this.pending.clear()
        resolve()
      })
    )
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params })
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  private write(message: Message): void {
    this.output.write(`${JSON.stringify(message)}\n`)
  }

  private async receive(line: string): Promise<void> {
    let message: Message
    try {
      message = JSON.parse(line) as Message
    } catch {
      this.write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }

    // 面板回的是我们发出去的请求（审批）
    if (message.method === undefined && message.id !== undefined && message.id !== null) {
      const waiter = this.pending.get(Number(message.id))
      if (!waiter) return
      this.pending.delete(Number(message.id))
      if (message.error) waiter.reject(new Error(message.error.message ?? 'error'))
      else waiter.resolve(message.result)
      return
    }

    if (typeof message.method !== 'string' || !this.handler) return
    const params = (
      message.params && typeof message.params === 'object' ? message.params : {}
    ) as Record<string, unknown>

    if (message.id === undefined || message.id === null) {
      await this.handler.notification(message.method, params).catch((error: unknown) => {
        this.log(`[uebox acp] ${message.method} 出错：${(error as Error).message}`)
      })
      return
    }

    try {
      const result = await this.handler.handle(message.method, params)
      this.write({ jsonrpc: '2.0', id: message.id, result: result ?? null })
    } catch (error) {
      const code = error instanceof AcpError ? error.code : -32603
      // 面板只显示 message：UeboxError 的下一步提示要并进去，不然用户只看到「连不上」
      const hint = (error as { hint?: unknown }).hint
      const base = error instanceof Error ? error.message : String(error)
      const text = typeof hint === 'string' && hint ? `${base}${hint}` : base
      this.log(`[uebox acp] ${message.method} 失败：${text}`)
      this.write({ jsonrpc: '2.0', id: message.id, error: { code, message: text } })
    }
  }
}
