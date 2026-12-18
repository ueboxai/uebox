/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  fabListing: vi.fn(),
  fabDownloadInfo: vi.fn(),
  fabSearch: vi.fn(),
  fabFindSeller: vi.fn()
}))
const agreements = vi.hoisted(() => ({ accepted: new Set<string>(), recorded: [] as string[] }))

vi.mock('../../../services/fab/fabApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/fab/fabApi')>()),
  ...api
}))
vi.mock('../../../services/fab/fabAgreements', () => ({
  readAcceptedAgreements: async () => new Set(agreements.accepted),
  recordAcceptedAgreement: async (a: string) => {
    agreements.recorded.push(a)
    agreements.accepted.add(a)
  }
}))
vi.mock('./accessScope', () => ({ assertInAccessScope: async () => undefined }))
vi.mock('../../core/projectTargetContext', () => ({ getTargetProjectPath: () => undefined }))

import { FabApiError } from '../../../services/fab/fabApi'
import type { BuildPatchManifest, FileEntry } from '../../../services/fab/buildPatchManifest'
import { createFabTools, layoutManifest } from './fab'

function file(filename: string): FileEntry {
  return { filename, sha1: '', parts: [], size: 1 }
}
function manifest(names: string[]): BuildPatchManifest {
  return {
    featureLevel: 21,
    appName: 'X',
    buildVersion: '',
    chunks: new Map(),
    files: names.map(file)
  }
}

const tools = Object.fromEntries(createFabTools().map((t) => [t.name, t]))
async function run(
  name: string,
  args: Record<string, unknown>
): Promise<{ text: string; isError: boolean }> {
  // isError 的结果会被 defineTool 转成 ToolFailure 抛出
  try {
    const result = await tools[name].execute('call', args as never)
    return { text: result.content.map((c) => ('text' in c ? c.text : '')).join(''), isError: false }
  } catch (error) {
    return { text: (error as Error).message, isError: true }
  }
}

const LISTING = {
  uid: 'u1',
  title: 'Sci-fi Panels',
  fabUrl: 'https://www.fab.com/listings/u1',
  isFree: true,
  isMature: false,
  availableInEurope: true,
  licenses: [
    { name: 'Personal', slug: 'personal', isFree: true },
    { name: 'Professional', slug: 'professional', isFree: false }
  ],
  assetFormats: [
    {
      assetFormatType: { code: 'unreal-engine', name: 'Unreal Engine' },
      technicalSpecs: { unrealEngineEngineVersions: ['UE_5.4', 'UE_5.5'] }
    }
  ]
}

beforeEach(() => {
  vi.clearAllMocks()
  agreements.accepted.clear()
  agreements.recorded = []
})

describe('layoutManifest', () => {
  it('素材包原样落到工程根', () => {
    const { layout, files } = layoutManifest(manifest(['Content/Pack/A.uasset']))
    expect(layout).toBe('content')
    expect(files[0].filename).toBe('Content/Pack/A.uasset')
  })

  it('代码插件从引擎目录改到工程 Plugins/<插件名>', () => {
    const { layout, files } = layoutManifest(
      manifest([
        'Engine/Plugins/Marketplace/WebUIec43V14/WebUI.uplugin',
        'Engine/Plugins/Marketplace/WebUIec43V14/Binaries/Win64/a.dll'
      ])
    )
    expect(layout).toBe('plugin')
    expect(files.map((f) => f.filename)).toEqual([
      'Plugins/WebUI/WebUI.uplugin',
      'Plugins/WebUI/Binaries/Win64/a.dll'
    ])
  })

  it('根目录有 .uproject 的是完整工程', () => {
    expect(layoutManifest(manifest(['Content/A.uasset', 'street.uproject'])).layout).toBe('project')
  })
})

describe('fab_download 的协议确认', () => {
  it('没同意过：不下载，给出 Fab 要求的原句并点明哪个许可证免费', async () => {
    api.fabListing.mockResolvedValue(LISTING)
    const r = await run('fab_download', { uid: 'u1', engine_version: '5.5', project_path: 'C:/p' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain(
      'I have read and agree to the [Fab End User License Agreement](https://www.fab.com/eula).'
    )
    expect(r.text).toContain('Personal')
    expect(r.text).toContain('Professional')
    expect(api.fabDownloadInfo).not.toHaveBeenCalled()
    expect(agreements.recorded).toEqual([])
  })

  it('用户同意后记下来，再按工程版本请求下载信息', async () => {
    api.fabListing.mockResolvedValue(LISTING)
    api.fabDownloadInfo.mockResolvedValue({ downloadInfo: [], verseInfo: null })
    await run('fab_download', {
      uid: 'u1',
      engine_version: '5.5',
      project_path: 'C:/p',
      user_accepted_eula: true
    })
    expect(agreements.recorded).toEqual(['fab'])
    expect(api.fabDownloadInfo).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({
        asset_format: 'unreal-engine',
        engine_version: 'UE_5.5',
        platform: 'Windows',
        user_accepted_eula: true
      }),
      undefined
    )
  })

  it('Fab 点名要 Epic Content License 时改问那一份', async () => {
    agreements.accepted.add('fab')
    api.fabListing.mockResolvedValue(LISTING)
    api.fabDownloadInfo.mockRejectedValue(
      new FabApiError(
        403,
        'You must accept the Epic Content License Agreement (https://www.unrealengine.com/eula/content) before downloading'
      )
    )
    const r = await run('fab_download', { uid: 'u1', engine_version: '5.5', project_path: 'C:/p' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain(
      'Epic Content License Agreement](https://www.unrealengine.com/eula/content)'
    )
  })

  it('商品不支持要的引擎版本时直接说支持哪些', async () => {
    agreements.accepted.add('fab')
    api.fabListing.mockResolvedValue(LISTING)
    const r = await run('fab_download', { uid: 'u1', engine_version: '5.7', project_path: 'C:/p' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('5.4、5.5')
    expect(api.fabDownloadInfo).not.toHaveBeenCalled()
  })

  it('付费商品不下载，送去商品页', async () => {
    api.fabListing.mockResolvedValue({ ...LISTING, isFree: false })
    const r = await run('fab_download', { uid: 'u1', engine_version: '5.5', project_path: 'C:/p' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('https://www.fab.com/listings/u1')
  })
})

describe('fab_search', () => {
  it('默认只搜 UE 格式，按版本过滤并标出免费、18+', async () => {
    api.fabSearch.mockResolvedValue({
      results: [{ ...LISTING, isMature: true, ratings: { averageRating: 4.66, total: 12 } }],
      cursors: { next: 'abc' }
    })
    const r = await run('fab_search', { query: 'corridor', engine_version: '5.5', free_only: true })
    expect(api.fabSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        q: 'corridor',
        asset_formats: ['unreal-engine'],
        is_free: true,
        min_unreal_engine_version: 'UE_5.5',
        max_unreal_engine_version: 'UE_5.5'
      }),
      undefined
    )
    expect(r.text).toContain('免费')
    expect(r.text).toContain('18+')
    expect(r.text).toContain('★4.7(12)')
    expect(r.text).toContain('cursor=abc')
  })
})

describe('fab_listing 报错', () => {
  it('404 的原话自带句号时不重复', async () => {
    api.fabListing.mockRejectedValue(new FabApiError(404, '未找到。'))
    const r = await run('fab_listing', { uid: 'nope' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('Fab 404：未找到。商品不存在')
  })
})
