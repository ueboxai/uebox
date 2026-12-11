import { describe, expect, it, vi } from 'vitest'

import {
  ASSISTANT_SECTION,
  editorPanelSettings,
  installEditorPanel,
  type EditorPanelDeps,
  type PanelProject
} from './editorPanelInstall'

function deps(
  projects: PanelProject[],
  over: Partial<EditorPanelDeps> = {}
): EditorPanelDeps & {
  writes: Array<[string, string, string]>
} {
  const writes: Array<[string, string, string]> = []
  return {
    writes,
    projects: async () => projects,
    cli: async () => ({ path: 'C:\\Program Files\\Unreal Box\\uebox.cmd' }),
    setConfig: async (connectionId, key, value) => {
      writes.push([connectionId, key, value])
    },
    ...over
  }
}

const p59 = { connectionId: 'c1', projectName: 'Runner', engineVersion: '5.9.0' }
const p57 = { connectionId: 'c2', projectName: 'Old', engineVersion: '5.7.4' }

describe('installEditorPanel', () => {
  it('段名是设置类固定的那个', () => {
    expect(ASSISTANT_SECTION).toBe('/Script/AIAssistant.AIAssistantContextUser')
  })

  it('只写 5.9 及以上的工程：开关、Custom、程序路径、参数 acp', async () => {
    const d = deps([p59, p57])
    const result = await installEditorPanel(d)
    expect(result).toEqual({ done: ['Runner'], failed: [] })
    expect(d.writes).toEqual(
      editorPanelSettings('C:\\Program Files\\Unreal Box\\uebox.cmd').map(({ key, value }) => [
        'c1',
        key,
        value
      ])
    )
    expect(d.writes.map((w) => w[1])).toEqual([
      'bUseExternalAgent',
      'ExternalAgent',
      'CustomAgentCommand',
      'CustomAgentArguments'
    ])
  })

  it('没有命令行程序（开发模式）就报原因，不写任何东西', async () => {
    const d = deps([p59], {
      cli: async () => ({ path: null, reason: '开发模式下不提供命令行程序' })
    })
    await expect(installEditorPanel(d)).rejects.toThrow('开发模式')
    expect(d.writes).toEqual([])
  })

  it('没连编辑器、或者全是老版本：分别说清楚', async () => {
    await expect(installEditorPanel(deps([]))).rejects.toThrow('没有连着的虚幻编辑器')
    await expect(installEditorPanel(deps([p57]))).rejects.toThrow('低于 UE 5.9')
  })

  it('部分失败如实列出，全失败按错误抛', async () => {
    const other = { connectionId: 'c3', projectName: 'Jam', engineVersion: '5.9.1' }
    const setConfig = vi.fn(async (connectionId: string) => {
      if (connectionId === 'c3') throw new Error('写盘失败')
    })
    const partial = await installEditorPanel(deps([p59, other], { setConfig }))
    expect(partial).toEqual({ done: ['Runner'], failed: [{ project: 'Jam', error: '写盘失败' }] })

    await expect(installEditorPanel(deps([other], { setConfig }))).rejects.toThrow('Jam：写盘失败')
  })
})
