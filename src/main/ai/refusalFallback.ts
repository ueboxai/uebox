import { bindingSeesImages } from '../../shared/aiProvider'
import { readSettings } from './store'
import type { AiProviderSettings, ModelRole, ProviderConfig } from './types'

/**
 * 模型拒答时换一个模型重来。
 *
 * Claude 的安全分类器会误伤正常请求（「参考图 + 改写提示词」就被判成过反向工程），
 * 同一个请求再发给它结果一样，官方给的办法就是配一个接手的模型。这里不走厂商的
 * `fallbacks` 参数：它只在 Anthropic 官方端点有效，中转站未必转发；换成用户自己
 * 绑过的其他模型，哪种协议都能用。
 */

/** 模型拒绝回答。按内核给的 `rawStopReason` 判定，不看报错文字 */
export class ModelRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModelRefusedError'
  }
}

export interface CompletionBinding {
  provider: ProviderConfig
  modelId: string
}

/** 接手的顺序。都是对话模型的角色，嵌入、生图那些接不了 */
const TAKEOVER_ROLES: readonly ModelRole[] = ['chat', 'agent', 'vision', 'summary']

/** 用户绑过的、和拒答的那个不是同一个模型的绑定。带图时只留看得懂图的 */
export function takeoverBindings(
  settings: AiProviderSettings,
  refused: CompletionBinding,
  hasImages: boolean
): CompletionBinding[] {
  // 只比模型 id：同一个模型换个渠道，拒答的还是它
  const seen = new Set([refused.modelId])
  const result: CompletionBinding[] = []
  for (const role of TAKEOVER_ROLES) {
    const binding = settings.roles[role]
    if (!binding || seen.has(binding.modelId)) continue
    // 「视觉」不查能力位，理由同 findVisionCapableRole
    if (hasImages && role !== 'vision' && !bindingSeesImages(settings, binding)) continue
    const provider = settings.providers.find((item) => item.id === binding.providerId)
    if (!provider) continue
    seen.add(binding.modelId)
    result.push({ provider, modelId: binding.modelId })
  }
  return result
}

/** 发一次；被拒答就依次换用户绑过的其他模型。全都不成时抛最初那次拒答 */
export async function runWithRefusalFallback<T>(
  binding: CompletionBinding,
  hasImages: boolean,
  run: (binding: CompletionBinding) => Promise<T>
): Promise<T> {
  try {
    return await run(binding)
  } catch (error) {
    if (!(error instanceof ModelRefusedError)) throw error
    for (const next of takeoverBindings(await readSettings(), binding, hasImages)) {
      console.warn(`[AI] ${binding.modelId} 拒答，改用 ${next.modelId}`)
      try {
        return await run(next)
      } catch (nextError) {
        console.warn(`[AI] ${next.modelId} 接手失败:`, nextError)
      }
    }
    throw error
  }
}
