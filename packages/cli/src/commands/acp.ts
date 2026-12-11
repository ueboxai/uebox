/**
 * `uebox acp` —— 给虚幻编辑器 5.9 的 Agent 面板当 Agent（Agent Client Protocol，stdio）。
 *
 * 编辑器里的设置：Editor Preferences → Unreal Assistant → External Agent，
 * Agent 选 Custom，程序填 uebox（或 uebox.cmd 的完整路径），参数填 `acp`。
 * 盒子的设置页可以一键写好这几项。
 *
 * 这条命令不出信封：stdout 是协议本身，一直跑到编辑器关掉面板（标准输入关闭）。
 */

import { openBoxLink } from '../acp/boxLink.js'
import { UeboxAcpAgent } from '../acp/agent.js'
import { StdioConnection } from '../acp/stdio.js'
import { resolveConnection } from '../config.js'

export interface AcpOptions {
  configPath?: string
  env?: NodeJS.ProcessEnv
  version: string
}

export async function runAcp(options: AcpOptions): Promise<void> {
  const log = (line: string): void => {
    process.stderr.write(`${line}\n`)
  }
  const connection = new StdioConnection(process.stdin, process.stdout, log)
  const agent = new UeboxAcpAgent(
    connection,
    async () =>
      openBoxLink(
        await resolveConnection({
          ...(options.configPath ? { configPath: options.configPath } : {}),
          ...(options.env ? { env: options.env } : {})
        })
      ),
    options.version
  )
  try {
    await connection.serve(agent)
  } finally {
    agent.close()
  }
}
