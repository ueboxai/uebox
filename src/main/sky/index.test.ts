/** @vitest-environment node */
import { expect, it, vi } from 'vitest'

vi.mock('electron', () => ({}))
vi.mock('../appSettingsManager', () => ({
  appSettingsManager: { getAgentComputerUseEnabled: () => false }
}))
vi.mock('../i18n', () => ({ mt: (key: string) => key }))
vi.mock('./tools', () => ({}))
vi.mock('./think', () => ({}))
vi.mock('./finder', () => ({}))
vi.mock('./pen', () => ({}))
vi.mock('./eye', () => ({ electronEye: vi.fn() }))
vi.mock('./takeover', () => ({ electronTakeover: vi.fn() }))

it('电脑权限关闭时主进程拒绝启动，不创建截屏或输入监听', async () => {
  const { openSky } = await import('./index')
  const { electronEye } = await import('./eye')
  const { electronTakeover } = await import('./takeover')
  await expect(openSky(vi.fn())).rejects.toThrow('sky.computerDisabled')
  expect(electronEye).not.toHaveBeenCalled()
  expect(electronTakeover).not.toHaveBeenCalled()
})
