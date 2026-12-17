/** @vitest-environment node */
import { describe, expect, it, vi } from 'vitest'

vi.mock('./hostStore', () => ({
  hostUrl: (s: { port: number }) => `http://127.0.0.1:${s.port}/`,
  readHostSettings: vi.fn()
}))

import { clientConfigPath, mergeClaudeCodeConfig } from './clientInstall'

const settings = { enabled: true, port: 8790, token: 'tok', includeMutating: true }

describe('写进 Claude Code 的 ~/.claude.json', () => {
  it('只加 mcpServers.unreal-box，别的字段和别的服务原样保留', () => {
    const raw = JSON.stringify({
      numStartups: 42,
      projects: { 'D:/x': { allowedTools: [] } },
      mcpServers: { other: { command: 'npx' } }
    })
    const out = JSON.parse(mergeClaudeCodeConfig(raw, settings))
    expect(out.numStartups).toBe(42)
    expect(out.projects).toEqual({ 'D:/x': { allowedTools: [] } })
    expect(out.mcpServers.other).toEqual({ command: 'npx' })
    expect(out.mcpServers['unreal-box']).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:8790/',
      headers: { Authorization: 'Bearer tok' }
    })
  })

  it('文件不存在时新建', () => {
    expect(JSON.parse(mergeClaudeCodeConfig(null, settings)).mcpServers['unreal-box'].url).toBe(
      'http://127.0.0.1:8790/'
    )
  })

  it('解析不了就抛错，不覆盖用户的文件', () => {
    expect(() => mergeClaudeCodeConfig('{ broken', settings)).toThrow()
    expect(() => mergeClaudeCodeConfig('[1,2]', settings)).toThrow(/JSON 对象/)
  })
})

describe('写进 Codex 的 config.toml', () => {
  it('CODEX_HOME 优先', () => {
    expect(clientConfigPath('codex', { CODEX_HOME: 'D:/codex' })).toMatch(
      /^D:[\\/]codex[\\/]config\.toml$/
    )
  })
})
