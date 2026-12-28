import type Database from 'better-sqlite3'
import {
  parseAssetQuery,
  type SearchReference,
  type DiscoveryStatus
} from '../../../shared/assetDiscovery'
import { cachedPicture } from '../models/assetDiscoveryIndex'
import type { DiscoveryInput, DiscoveryPage } from '../models/assetDiscovery'
import type { AssetSearchCriteria } from '../models/assetSearchCore'
import { isAssetVectorEnabled, getAssetVectorStatus } from '../models/assetVectorIndex'
import { discoverOffMainThread, QueryCancelledError } from './assetQueryRunner'
import { warmDiscovery } from './assetDiscoveryJobs'
import { queryVisual } from './visualEncoder'
import { embedSearchQuery, startAssetSemanticIndexing } from './assetSemanticService'

export async function discoverAssets(
  db: Database.Database,
  publicDb: Database.Database | null,
  criteria: AssetSearchCriteria,
  reference?: SearchReference,
  group?: string
): Promise<DiscoveryPage & { status: DiscoveryStatus }> {
  if ((criteria.keyword?.length ?? 0) > 1000) throw new Error('queryTooLong')
  const input: DiscoveryInput = parseAssetQuery(criteria.keyword ?? '')
  if (!input.text && !input.constraints.length && !reference && !input.exclude.length)
    throw new Error('emptyQuery')
  const status = await warmDiscovery(db)
  let warning = status.error
  if (reference) {
    if (!status.visual) throw new Error('enableVisual')
    if (reference.assetKey) {
      input.picture = cachedPicture(db, reference.assetKey)
      input.omit = reference.assetKey
      if (!input.picture) throw new Error(status.pending ? 'indexing' : 'missingPreview')
    } else {
      const data = reference.image
      if (!data || data.length > 16 * 1024 * 1024 || !/^[a-z0-9+/]+=*$/i.test(data))
        throw new Error('invalidImage')
      input.picture = await queryVisual({ images: [data] })
    }
    input.reference = true
  } else if (input.text && status.visual && status.images) {
    try {
      input.picture = await queryVisual({ text: input.text })
    } catch {
      warning = 'modelFailed'
    }
  }
  if (!db.open) throw new QueryCancelledError('vault closed')
  if (input.text && isAssetVectorEnabled(db)) {
    try {
      const info = getAssetVectorStatus(db)
      if (info.pending) startAssetSemanticIndexing(db, publicDb ?? undefined)
      const embedding = await embedSearchQuery(input.text)
      if (embedding?.length === info.dimension) input.textVector = embedding
      else warning = 'textUnavailable'
    } catch {
      warning = 'textUnavailable'
    }
  }
  if (!db.open) throw new QueryCancelledError('vault closed')
  const page = await discoverOffMainThread(db, criteria, publicDb, input, group)
  return { ...page, status, warning: page.warning ?? warning }
}
