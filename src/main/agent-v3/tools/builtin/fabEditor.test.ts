/** @vitest-environment node */
import { describe, expect, it, vi } from 'vitest'

import {
  UNAVAILABLE_TEXT,
  buildStartScript,
  callEditorFabTool,
  createFabEditorTool,
  unwrapValue,
  type PythonRunner
} from './fabEditor'

const noSleep = async (): Promise<void> => undefined

function runnerFrom(outputs: Record<string, unknown>[]): {
  run: PythonRunner
  scripts: string[]
} {
  const scripts: string[] = []
  const run: PythonRunner = async (script) => {
    scripts.push(script)
    return { success: true, output: outputs.shift() }
  }
  return { run, scripts }
}

async function runTool(
  run: PythonRunner,
  args: Record<string, unknown>
): Promise<{ text: string; isError: boolean }> {
  const tool = createFabEditorTool(run)
  try {
    const r = await tool.execute('call', args as never)
    return { text: r.content.map((c) => ('text' in c ? c.text : '')).join(''), isError: false }
  } catch (error) {
    return { text: (error as Error).message, isError: true }
  }
}

describe('callEditorFabTool', () => {
  it('没完成就轮询，完成后拆开 returnValue', async () => {
    const value = JSON.stringify({ returnValue: JSON.stringify({ results: [{ title: 'A' }] }) })
    const { run, scripts } = runnerFrom([
      { pending: 'k1' },
      { pending: 'k1' },
      { done: true, error: '', value }
    ])
    const r = await callEditorFabTool('SearchFabMyLibrary', { count: 3 }, undefined, run, noSleep)
    expect(r).toEqual({ kind: 'ok', value: { results: [{ title: 'A' }] } })
    expect(scripts).toHaveLength(3)
    expect(scripts[0]).toContain('execute_tool("FabToolset.FabToolset", "SearchFabMyLibrary"')
    expect(scripts[1]).toContain('"k1"')
  })

  it('编辑器里没有 Fab 工具集时如实说', async () => {
    const { run } = runnerFrom([{ unavailable: true }])
    expect(await callEditorFabTool('FabSignIn', {}, undefined, run, noSleep)).toEqual({
      kind: 'unavailable'
    })
  })

  it('引擎回的错误原样带出', async () => {
    const { run } = runnerFrom([{ done: true, error: 'Nobody is signed in to Fab', value: '' }])
    expect(await callEditorFabTool('SearchFabMyLibrary', {}, undefined, run, noSleep)).toEqual({
      kind: 'error',
      message: 'Nobody is signed in to Fab'
    })
  })

  it('参数按 JSON 字符串嵌进脚本，引号不会断', () => {
    const script = buildStartScript('SearchFabMyLibrary', { keywords: 'he said "hi"\\' })
    const literal = /execute_tool\("FabToolset\.FabToolset", "SearchFabMyLibrary", (".*")\)/.exec(
      script
    )![1]
    expect(JSON.parse(JSON.parse(literal))).toEqual({ keywords: 'he said "hi"\\' })
  })

  it('returnValue 不是 JSON 时原样给', () => {
    expect(unwrapValue(JSON.stringify({ returnValue: 'plain' }))).toBe('plain')
  })
})

describe('fab_editor', () => {
  it('查库按引擎的 camelCase 参数名传，并去掉缩略图地址', async () => {
    const value = JSON.stringify({
      returnValue: JSON.stringify({ results: [{ title: 'Pack', thumbnailUrl: 'https://x' }] })
    })
    const { run, scripts } = runnerFrom([{ done: true, error: '', value }])
    const r = await runTool(run, { action: 'library', query: 'spear', listing_types: 'animation' })
    expect(scripts[0]).toContain(
      JSON.stringify(JSON.stringify({ keywords: 'spear', listingTypes: 'animation' }))
    )
    expect(r.text).toContain('Pack')
    expect(r.text).not.toContain('thumbnailUrl')
  })

  it('install 把 installOption 的字段原样传过去', async () => {
    const { run, scripts } = runnerFrom([
      {
        done: true,
        error: '',
        value: JSON.stringify({ returnValue: '{"status":"handed-to-editor"}' })
      }
    ])
    await runTool(run, {
      action: 'install',
      uid: 'u1',
      asset_format: 'unreal-engine',
      engine_version: 'UE_5.8',
      distribution_method: 'asset_pack',
      title: 'Spear'
    })
    expect(scripts[0]).toContain(
      JSON.stringify(
        JSON.stringify({
          listingId: 'u1',
          assetFormat: 'unreal-engine',
          engineVersion: 'UE_5.8',
          distributionMethod: 'asset_pack',
          title: 'Spear'
        })
      )
    )
  })

  it('install 缺 asset_format 时不发请求', async () => {
    const run = vi.fn() as unknown as PythonRunner
    const r = await runTool(run, { action: 'install', uid: 'u1' })
    expect(r.isError).toBe(true)
    expect(run).not.toHaveBeenCalled()
  })

  it('编辑器太旧时告诉模型改走哪条路', async () => {
    const { run } = runnerFrom([{ unavailable: true }])
    const r = await runTool(run, { action: 'library' })
    expect(r.text).toBe(UNAVAILABLE_TEXT)
  })

  it('没连编辑器时说清楚要打开 5.8+ 工程', async () => {
    const run: PythonRunner = async () => ({ success: false, error: '没有连接的虚幻引擎项目' })
    const r = await runTool(run, { action: 'library' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('UE 5.8')
  })

  it('查库和看详情只读，安装和登录要审批', () => {
    const tool = createFabEditorTool()
    const riskFor = tool.unrealBox.riskFor!
    expect(riskFor({ action: 'library' })).toBe('safe')
    expect(riskFor({ action: 'details' })).toBe('safe')
    expect(riskFor({ action: 'install' })).toBe('mutating')
    expect(riskFor({ action: 'sign_in' })).toBe('mutating')
  })
})

describe('fab_editor 详情', () => {
  it('描述去掉 HTML 标签', async () => {
    const value = JSON.stringify({
      returnValue: JSON.stringify({
        title: 'X',
        description: '<p>Hello <strong>world</strong></p>'
      })
    })
    const { run } = runnerFrom([{ done: true, error: '', value }])
    const r = await runTool(run, { action: 'details', uid: 'u1' })
    expect(r.text).toContain('Hello world')
    expect(r.text).not.toContain('<strong>')
  })
})
