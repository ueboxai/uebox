import { defineTool, type UnrealAgentTool } from '../defineTool'
import { angelScriptInput, queryTypeDb } from './angelScriptTypeDb'

const guidance = {
  type_not_found: 'TypeDB 未找到该类型。',
  no_match: '本次筛选没有匹配的成员。',
  incomplete_hierarchy: '继承链不完整，结果只包含已核实的部分。'
}

export function createAngelScriptQueryTool(): UnrealAgentTool<never> {
  return defineTool({
    name: 'angelscript_query',
    namespace: 'local',
    risk: 'safe',
    description:
      '只读查询本机 Unreal AngelScript 编辑器 TypeDB。type 查类型，hierarchy 查继承链，' +
      'members 用 query 和 filter 查类型及同名命名空间的成员，可加 inherited=true。status 检查连接并刷新缓存。',
    input: angelScriptInput,
    execute: async (args, { signal }) => {
      const details = await queryTypeDb(args, signal)
      const note =
        details.connected === false
          ? '未取得 AngelScript TypeDB，请检查编辑器及本机 27099 端口。'
          : 'TypeDB 不提供工程身份，最多缓存 15 秒。切换工程后请核对编辑器并用 status 刷新。'
      const lines = [note]
      if (details.outcome && details.outcome !== 'ok') {
        lines.push(
          guidance[details.outcome] +
            '自定义 .as 类可能不在 TypeDB 中，请改查工程 Script/ 下的源码。'
        )
      }
      if (
        details.hits.some(
          (hit) =>
            hit.callable === false ||
            hit.protected ||
            hit.defaultsonly ||
            hit.outputTypeIndex != null
        )
      ) {
        lines.push(
          'callable=false 不可直接调用，protected 限制访问，defaultsonly 仅限默认值初始化。outputTypeIndex 指向决定返回类型的参数（从 0 开始）。'
        )
      }
      return { text: [...lines, JSON.stringify(details)].join('\n'), details }
    }
  }) as unknown as UnrealAgentTool<never>
}
