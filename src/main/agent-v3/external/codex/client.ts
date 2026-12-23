/**
 * 和 `codex app-server` 说话：一行一条 JSON，不带 `jsonrpc` 字段。
 *
 * 一个进程服务所有对话，通知和请求都带 `threadId`，由 `service.ts` 分发。
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'

import type { CodexNotification, CodexServerRequest, RpcError } from './protocol'

export class CodexRpcError extends Error {
  constructor(
    readonly method: string,
    readonly rpc: RpcError
  ) {
    super(rpc.message)
    this.name = 'CodexRpcError'
  }
}

/** 进程没了。跟协议报错分开：这种情况重新拉起来就行 */
export class CodexExitedError extends Error {
  constructor(detail: string) {
    super(detail)
    this.name = 'CodexExitedError'
  }
}

export interface CodexTransport {
  stdin: Writable
  stdout: Readable
  onExit: (listener: (detail: string) => void) => void
  kill: () => void
}

export interface CodexClientHandlers {
  onNotification: (message: CodexNotification) => void
  /** 返回值就是回给 Codex 的 `result`；抛错按协议错误回 */
  onRequest: (message: CodexServerRequest) => Promise<unknown>
  onExit: (error: CodexExitedError) => void
}

const STDERR_TAIL = 2000

export function spawnCodex(executable: string): CodexTransport {
  const child = spawn(executable, ['app-server'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL)
  })
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    onExit: (listener) => {
      child.once('error', (error) => listener(error.message))
      child.once('exit', (code, signal) =>
        listener(stderr.trim() || `Codex exited (${signal ?? code ?? 'unknown'})`)
      )
    },
    kill: () => {
      child.kill()
    }
  }
}

export class CodexClient {
  private nextId = 0
  private readonly pending = new Map<
    number,
    { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  private exited: CodexExitedError | null = null

  constructor(
    private readonly transport: CodexTransport,
    private readonly handlers: CodexClientHandlers
  ) {
    createInterface({ input: transport.stdout }).on('line', (line) => this.receive(line))
    // 进程刚退出时往里写会报 EPIPE，没人接就把主进程带崩
    transport.stdin.on('error', () => undefined)
    transport.onExit((detail) => this.close(detail))
  }

  get alive(): boolean {
    return this.exited === null
  }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.exited) return Promise.reject(this.exited)
    const id = ++this.nextId
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject })
      this.write({ id, method, params })
    })
  }

  notify(method: string): void {
    this.write({ method })
  }

  kill(): void {
    this.transport.kill()
    this.close('Codex stopped')
  }

  private write(message: unknown): void {
    if (this.exited) return
    this.transport.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private receive(line: string): void {
    let message: { id?: number | string; method?: string; params?: unknown } & {
      result?: unknown
      error?: RpcError
    }
    try {
      message = JSON.parse(line)
    } catch {
      return
    }

    if (message.method === undefined) {
      const waiting = this.pending.get(message.id as number)
      if (!waiting) return
      this.pending.delete(message.id as number)
      if (message.error) waiting.reject(new CodexRpcError(waiting.method, message.error))
      else waiting.resolve(message.result)
      return
    }

    const params = (message.params ?? {}) as Record<string, unknown>
    if (message.id === undefined) {
      this.handlers.onNotification({ method: message.method, params })
      return
    }

    const id = message.id
    // Codex 在等这条的答复，哪怕处理时出错也得回，否则那一轮就永远停在这里
    Promise.resolve()
      .then(() => this.handlers.onRequest({ id, method: message.method as string, params }))
      .then((result) => this.write({ id, result }))
      .catch((error: unknown) =>
        this.write({
          id,
          error: { code: -32601, message: error instanceof Error ? error.message : String(error) }
        })
      )
  }

  private close(detail: string): void {
    if (this.exited) return
    this.exited = new CodexExitedError(detail)
    for (const waiting of this.pending.values()) waiting.reject(this.exited)
    this.pending.clear()
    this.handlers.onExit(this.exited)
  }
}
