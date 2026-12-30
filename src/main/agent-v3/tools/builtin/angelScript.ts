import { defineTool, type UnrealAgentTool } from '../defineTool'
import { angelScriptInput, queryTypeDb } from './angelScriptTypeDb'

export function createAngelScriptQueryTool(): UnrealAgentTool<never> {
  return defineTool({
    name: 'angelscript_query',
    namespace: 'local',
    risk: 'safe',
    description:
      '只读查询本机 Unreal AngelScript 编辑器 TypeDB。type 查类型，hierarchy 查继承链，' +
      'members 用 query 和 filter 查成员签名，可加 inherited=true。status 检查连接并刷新缓存。',
    input: angelScriptInput,
    execute: async (args, { signal }) => {
      const details = await queryTypeDb(args, signal)
      const note =
        details.connected === false
          ? '未取得 AngelScript TypeDB，请检查编辑器及本机 27099 端口。'
          : 'TypeDB 不提供工程身份，最多缓存 15 秒。切换工程后请核对编辑器并用 status 刷新。'
      return { text: note + '\n' + JSON.stringify(details), details }
    }
  }) as unknown as UnrealAgentTool<never>
}
