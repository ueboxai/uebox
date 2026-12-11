/**
 * 本机编辑器的对话通道：虚幻编辑器 5.9 的 Agent 面板（Unreal Assistant）经 `uebox acp`
 * 在盒子里开对话、收流式正文、答审批和反问。
 *
 * 协议就是手机遥控用的 Rebox 协议，同一套路由、同一套事件，只换了两样：
 *
 * - **不听自己的端口**，挂在盒子对外的 MCP 服务上（`/rc/` 前缀），只收回环连接。
 * - **不走设备配对**，认的是 MCP 服务的令牌。CLI 本来就从盒子的配置文件里读这个令牌，
 *   用户在编辑器里选了盒子就能用，不用再去设置里配对一台「设备」。
 *
 * 对话照旧由主窗口渲染层写：编辑器面板里发的消息，盒子的对话列表里同样看得到、接得上。
 */

import { app } from 'electron'

import { observeAgentRuns } from '../agent-v3/host/runObserver'
import { readGoalState, readTeamState } from '../ipc/agentV3Team'
import { remoteRenderImage, remoteSendCommand } from './index'
import type { RemoteDevice } from './remoteAuth'
import { RemoteServer, type AttachedRemote, type RemoteAuthPort } from './remoteServer'

/** 面板这条连接在协议里的身份。只在本机，所以固定一个 */
export const LOCAL_EDITOR_DEVICE: RemoteDevice = {
  id: 'local-editor',
  name: 'Unreal Editor',
  scope: 'operate',
  createdAt: 0,
  lastSeenAt: 0
}

/** 认 MCP 服务的令牌；没有配对这一步 */
export function localAuth(isHostToken: (token: string) => boolean): RemoteAuthPort {
  return {
    verify: async (token: unknown) =>
      typeof token === 'string' && token && isHostToken(token)
        ? { ...LOCAL_EDITOR_DEVICE, lastSeenAt: Date.now() }
        : null,
    pair: async () => null
  }
}

export function attachLocalLink(isHostToken: (token: string) => boolean): AttachedRemote {
  const server = new RemoteServer({
    auth: localAuth(isHostToken),
    product: { id: 'uebox', name: 'UEBox', version: app.getVersion() },
    renderImage: remoteRenderImage,
    teamState: readTeamState,
    goalState: readGoalState,
    userData: app.getPath('userData'),
    sendCommand: remoteSendCommand,
    observe: observeAgentRuns
  })
  return server.attach()
}
