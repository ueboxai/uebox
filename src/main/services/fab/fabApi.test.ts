/** @vitest-environment node */
import { describe, expect, it, vi } from 'vitest'

import {
  FabApiError,
  agreementForLicenses,
  agreementFromRefusal,
  buildFabUrl,
  fabGet,
  toUeVersionTag
} from './fabApi'

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers })
}

describe('fabApi', () => {
  it('多值参数用逗号拼，空值不发', () => {
    const url = new URL(
      buildFabUrl('/p/agents/listings/search', {
        asset_formats: ['unreal-engine', 'fbx'],
        q: '',
        is_free: undefined,
        count: 5
      })
    )
    expect(url.searchParams.get('asset_formats')).toBe('unreal-engine,fbx')
    expect(url.searchParams.has('q')).toBe(false)
    expect(url.searchParams.has('is_free')).toBe(false)
    expect(url.searchParams.get('count')).toBe('5')
  })

  it('校验错误把字段和原因拼进报错', async () => {
    const fetchImpl = vi.fn(async () =>
      json(
        { detail: { minUnrealEngineVersion: ['5.3 is not a valid Unreal Engine version'] } },
        400
      )
    ) as unknown as typeof fetch
    await expect(fabGet('/x', {}, undefined, fetchImpl)).rejects.toMatchObject({
      status: 400,
      detail: 'minUnrealEngineVersion: 5.3 is not a valid Unreal Engine version'
    })
  })

  it('429 且 Retry-After 很短时等一下重试一次', async () => {
    vi.useFakeTimers()
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ detail: 'slow down' }, 429, { 'retry-after': '1' }))
      .mockResolvedValueOnce(json({ ok: 1 })) as unknown as typeof fetch
    const pending = fabGet('/x', {}, undefined, fetchImpl)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toEqual({ ok: 1 })
    vi.useRealTimers()
  })

  it('429 要等很久时不干等，直接报错', async () => {
    const fetchImpl = vi.fn(async () =>
      json({ detail: 'slow down' }, 429, { 'retry-after': '120' })
    ) as unknown as typeof fetch
    await expect(fabGet('/x', {}, undefined, fetchImpl)).rejects.toBeInstanceOf(FabApiError)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('版本号统一成 UE_ 前缀', () => {
    expect(toUeVersionTag('5.5')).toBe('UE_5.5')
    expect(toUeVersionTag('UE_5.4')).toBe('UE_5.4')
    expect(toUeVersionTag('5.6.1')).toBe('UE_5.6')
    expect(toUeVersionTag('{GUID}')).toBeUndefined()
  })

  it('认得出要哪份协议', () => {
    expect(agreementForLicenses([{ name: 'Personal', slug: 'personal' }])).toBe('fab')
    expect(agreementForLicenses([{ name: 'Standard License', slug: 'uem-legacy' }])).toBe(
      'epic-content'
    )
    expect(agreementFromRefusal('You must accept the Epic Content License Agreement (…)')).toBe(
      'epic-content'
    )
    expect(agreementFromRefusal('Show the user the Fab EULA (https://www.fab.com/eula)')).toBe(
      'fab'
    )
  })
})

describe('fabApi 网络抖动', () => {
  it('连接被重置时重来一次', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(json({ ok: 1 })) as unknown as typeof fetch
    await expect(fabGet('/x', {}, undefined, fetchImpl)).resolves.toEqual({ ok: 1 })
  })
})
