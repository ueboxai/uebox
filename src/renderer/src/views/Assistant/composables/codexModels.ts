/** 本机 Codex 的模型清单。各处共用一份，读之前是空的 */

import { shallowRef } from 'vue'

import type { CodexHarnessModel } from '@core/shared/codexHarness'
import { agentV3API } from '@renderer/api/agentV3'
import { useChatMessagesStore } from '@renderer/store/modules/chatMessages'

import type { CodexModelSource } from './agentModelSelection'

const models = shallowRef<CodexHarnessModel[]>([])

/**
 * 问一次清单。要把 Codex 进程拉起来，头一回得几秒，所以只在用户打开模型下拉、
 * 或者这条对话本来就用 Codex 时才问，不在启动时问。主进程有缓存，重复问不费事。
 */
export async function loadCodexModels(): Promise<void> {
  try {
    models.value = await agentV3API.codexModels()
  } catch (error) {
    console.warn('[Codex] 读取模型清单失败:', error)
  }
}

export function codexModelSource(chatSid: string | undefined): CodexModelSource {
  return {
    models: models.value,
    started: !!chatSid && useChatMessagesStore().getMessages(chatSid).length > 0
  }
}
