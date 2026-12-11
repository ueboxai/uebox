// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0', getPath: () => '' } }))
vi.mock('./index', () => ({ remoteSendCommand: vi.fn(), remoteRenderImage: vi.fn() }))
vi.mock('../ipc/agentV3Team', () => ({ readGoalState: vi.fn(), readTeamState: vi.fn() }))

import { LOCAL_EDITOR_DEVICE, localAuth } from './localLink'

describe('localAuth', () => {
  const auth = localAuth((token) => token === 'host-token')

  it('认盒子对外服务的令牌，身份是本机编辑器、能操作', async () => {
    const device = await auth.verify('host-token')
    expect(device).toMatchObject({ id: LOCAL_EDITOR_DEVICE.id, scope: 'operate' })
  })

  it('别的令牌、空值、非字符串都不认', async () => {
    expect(await auth.verify('other')).toBeNull()
    expect(await auth.verify('')).toBeNull()
    expect(await auth.verify(undefined)).toBeNull()
  })

  it('没有配对这一步', async () => {
    expect(await auth.pair('ABCD2345', 'phone')).toBeNull()
  })
})
