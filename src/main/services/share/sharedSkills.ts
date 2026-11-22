/**
 * 以前从官网共享库装的技能。共享功能已下线，这里只剩技能页的来源标记：
 * 技能文件夹里有 `.share.json`（id、版本、作者）的，技能页显示「共享 · 第 N 版」。
 */
import { readFile } from 'fs/promises'
import { join } from 'path'
import { isUserSkillPath } from '../../agent-v3/capabilities/skills'
import type { SharedSkillOrigin } from '../../../shared/share'
import type { SkillMetadata } from '../../agent-v3/capabilities/skillsService/SkillsService'

export const SHARE_META_FILE = '.share.json'

interface ShareMeta {
  id: string
  version: number
  author: string
}

async function readShareMeta(skillDir: string): Promise<ShareMeta | null> {
  try {
    const data = JSON.parse(await readFile(join(skillDir, SHARE_META_FILE), 'utf8')) as ShareMeta
    return typeof data.id === 'string' && typeof data.version === 'number' ? data : null
  } catch {
    return null
  }
}

/** 技能页的来源标记：用户目录里哪些技能是从共享库装的 */
export async function sharedSkillOrigins(
  skills: readonly SkillMetadata[]
): Promise<Map<string, SharedSkillOrigin>> {
  const out = new Map<string, SharedSkillOrigin>()
  await Promise.all(
    skills
      .filter((s) => isUserSkillPath(s.path))
      .map(async (s) => {
        const meta = await readShareMeta(s.path)
        if (meta && meta.id === s.name)
          out.set(s.name, { version: meta.version, author: meta.author })
      })
  )
  return out
}
