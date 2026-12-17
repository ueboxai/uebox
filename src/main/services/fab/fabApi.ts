/**
 * Fab Agent API 客户端（https://www.fab.com/llms.txt）。
 *
 * 只读的匿名 HTTP 接口：搜商品、看详情、拿免费商品的下载信息、按名字找卖家。
 * 盒子没有 Epic 账号登录，所以一律不带 `Authorization` —— 付费商品、价格、
 * 18+ 详情对匿名调用方本来就拿不到，遇到时把 Fab 的原话和商品页地址交给模型，
 * 由它告诉用户去 fab.com。
 *
 * 限流（搜索 500 次/时、详情 60 次/分、下载信息 30 次/分）撞上会回 429：
 * `Retry-After` 短就等一下重试一次，长就直接报错，不在工具里干等几分钟。
 */

export const FAB_ORIGIN = 'https://www.fab.com'
const TIMEOUT_MS = 20_000
/** 429 时最多愿意替模型等多久 */
const MAX_RETRY_WAIT_MS = 10_000

export class FabApiError extends Error {
  readonly status: number
  readonly detail: string
  constructor(status: number, detail: string) {
    super(`Fab ${status}: ${detail}`)
    this.status = status
    this.detail = detail
  }
}

export type FabQuery = Record<string, string | number | boolean | string[] | undefined>

export function buildFabUrl(path: string, query: FabQuery = {}): string {
  const url = new URL(path, FAB_ORIGIN)
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === '') continue
    if (Array.isArray(value)) {
      if (value.length) url.searchParams.set(key, value.join(','))
    } else url.searchParams.set(key, String(value))
  }
  return url.toString()
}

function detailText(body: unknown, fallback: string): string {
  const detail = (body as { detail?: unknown } | null)?.detail
  if (typeof detail === 'string') return detail
  if (detail && typeof detail === 'object') {
    return Object.entries(detail as Record<string, unknown>)
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join('; ') : String(v)}`)
      .join('; ')
  }
  return fallback
}

function retryAfterMs(res: Response, attempt: number): number {
  const header = Number(res.headers.get('retry-after'))
  if (Number.isFinite(header) && header > 0) return header * 1000
  return 2000 * 2 ** attempt
}

export async function fabGet<T>(
  path: string,
  query: FabQuery = {},
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<T> {
  const url = buildFabUrl(path, query)
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    let res: Response
    try {
      res = await fetchImpl(url, {
        headers: { Accept: 'application/json' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      })
    } catch (error) {
      // 连接被重置这类网络抖动实测会碰上（fab.com 首个连接偶发 ECONNRESET），重来一次
      if (attempt === 0 && !signal?.aborted) continue
      throw error
    }
    const body: unknown = await res.json().catch(() => null)
    if (res.ok) return body as T
    if (res.status === 429) {
      const wait = retryAfterMs(res, attempt)
      if (attempt === 0 && wait <= MAX_RETRY_WAIT_MS) {
        await new Promise((r) => setTimeout(r, wait))
        continue
      }
      throw new FabApiError(429, `Fab 限流，请 ${Math.ceil(wait / 1000)} 秒后再试`)
    }
    throw new FabApiError(res.status, detailText(body, res.statusText))
  }
}

// ---- 响应里用到的字段 ----

export interface FabTechnicalSpecs {
  unrealEngineEngineVersions?: string[]
  unrealEngineTargetPlatforms?: string[]
  unrealEngineDistributionMethod?: string
  technicalDetails?: string
}

export interface FabAssetFormat {
  assetFormatType: { code: string; name: string }
  technicalSpecs?: FabTechnicalSpecs
}

export interface FabLicense {
  name: string
  slug?: string
  group?: string
  isFree?: boolean
}

export interface FabListingSummary {
  uid: string
  title: string
  fabUrl: string
  listingType?: string
  isFree: boolean
  isMature: boolean
  availableInEurope: boolean
  category?: { name: string } | null
  user?: { sellerName: string } | null
  licenses?: FabLicense[]
  ratings?: { averageRating: number; total: number } | null
  assetFormats?: FabAssetFormat[]
}

export interface FabSearchResponse {
  results: FabListingSummary[]
  cursors?: { next: string | null }
}

export interface FabListingDetails extends FabListingSummary {
  description?: string
  externalUrl?: string | null
  isAiGenerated?: boolean
  publishedAt?: string
}

export interface FabDownloadFile {
  type: string
  name: string
  downloadUrl: string | null
  distributionPointBaseUrls?: string[]
  fileSize: number | null
  engineVersions?: string[] | null
  buildVersion?: string
}

export interface FabDownloadInfo {
  downloadInfo: FabDownloadFile[] | null
  verseInfo: { versePath: string } | null
}

export interface FabSeller {
  sellerId: string
  sellerName: string
}

/** `5.5` / `UE_5.5` / `5.5.1` → `UE_5.5` */
export function toUeVersionTag(version: string): string | undefined {
  const m = /(\d+)\.(\d+)/.exec(version)
  return m ? `UE_${m[1]}.${m[2]}` : undefined
}

export function fabSearch(query: FabQuery, signal?: AbortSignal): Promise<FabSearchResponse> {
  return fabGet('/p/agents/listings/search', query, signal)
}

export function fabListing(uid: string, signal?: AbortSignal): Promise<FabListingDetails> {
  return fabGet(`/p/agents/listings/${encodeURIComponent(uid)}`, {}, signal)
}

export function fabDownloadInfo(
  uid: string,
  query: FabQuery,
  signal?: AbortSignal
): Promise<FabDownloadInfo> {
  return fabGet(`/p/agents/listings/${encodeURIComponent(uid)}/download-info`, query, signal)
}

export async function fabFindSeller(name: string, signal?: AbortSignal): Promise<FabSeller[]> {
  const res = await fabGet<{ results: FabSeller[] }>(
    '/p/agents/sellers/search',
    { q: name, count: 5 },
    signal
  )
  return res.results ?? []
}

// ---- EULA ----

export type FabAgreement = 'fab' | 'epic-content'

export const FAB_AGREEMENTS: Record<FabAgreement, { url: string; sentence: string }> = {
  fab: {
    url: 'https://www.fab.com/eula',
    sentence:
      'I have read and agree to the [Fab End User License Agreement](https://www.fab.com/eula).'
  },
  'epic-content': {
    url: 'https://www.unrealengine.com/eula/content',
    sentence:
      'I have read and agree to the [Epic Content License Agreement](https://www.unrealengine.com/eula/content).'
  }
}

/** 旧 UE 商城搬过来的商品走 Epic Content License Agreement，其余走 Fab EULA */
export function agreementForLicenses(licenses: FabLicense[] | undefined): FabAgreement {
  const legacy = (licenses ?? []).some((l) =>
    /legacy|uem/i.test(`${l.slug ?? ''} ${l.group ?? ''} ${l.name}`)
  )
  return legacy ? 'epic-content' : 'fab'
}

/** 403 的原话里点名要哪份协议 */
export function agreementFromRefusal(detail: string): FabAgreement | undefined {
  if (/Epic Content License/i.test(detail)) return 'epic-content'
  if (/Fab (End User License Agreement|EULA)/i.test(detail)) return 'fab'
  return undefined
}
