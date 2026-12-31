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
        details.message ??
        `已核对本机编辑器端口 ${details.port}。缓存最多 15 秒，切换工程后用 status 刷新。`
      const lines = [note]
      if (details.outcome && details.outcome !== 'ok') {
        lines.push(
          guidance[details.outcome] +
            '自定义 .as 类可能不在 TypeDB 中。用 grep_local_files 在目标工程 Script/ 下定位声明，read_local_file 核对源码，再按需查父类。'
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
