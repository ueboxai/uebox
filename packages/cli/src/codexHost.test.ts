/** @vitest-environment node */
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { connectCodexHost } from './codexHost.js'
import { UeboxError } from './errors.js'
import type { Session } from './connection.js'

let dir: string
let config: string
const save = (port: number, enabled = true): Promise<void> =>
  fs.writeFile(
    config,
    JSON.stringify({ enabled, defaultOnApplied: true, port, token: 'fixture-' + port })
  )

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'cold start '))
  config = join(dir, 'mcp-server.json')
  await save(29800)
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

it('wakes once for a bound project and rereads the host port and credentials', async () => {
  const launch = vi.fn(async () => save(29802))
  const ready = {} as Session
  const dial = vi
    .fn()
    .mockRejectedValueOnce(new UeboxError('SERVICE_UNAVAILABLE', 'offline'))
    .mockResolvedValueOnce(ready)
  expect(await connectCodexHost(config, true, launch, dial)).toBe(ready)
  expect(launch).toHaveBeenCalledOnce()
  expect(dial).toHaveBeenLastCalledWith(
    expect.objectContaining({ url: 'http://127.0.0.1:29802/', token: 'fixture-29802' })
  )
})

it('never launches for an unbound directory, a disabled service or rejected credentials', async () => {
  const launch = vi.fn()
  const dial = vi
    .fn()
    .mockRejectedValueOnce(new UeboxError('SERVICE_UNAVAILABLE', 'offline'))
    .mockRejectedValueOnce(new UeboxError('AUTH_FAILED', 'denied'))
  await expect(connectCodexHost(config, false, launch, dial)).rejects.toThrow('offline')
  await expect(connectCodexHost(config, true, launch, dial)).rejects.toThrow('令牌')
  await save(29800, false)
  await expect(connectCodexHost(config, true, launch, dial)).rejects.toThrow('已关闭')
  expect(launch).not.toHaveBeenCalled()
  expect(dial).toHaveBeenCalledTimes(2)
})
