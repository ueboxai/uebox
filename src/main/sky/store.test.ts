/** @vitest-environment node */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SkyFrame } from '../../shared/sky'
import { SkyRoutines, added } from './routines'
import { SkyStore } from './store'

let folder = ''
let store: SkyStore
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'sky-store-'))
  store = new SkyStore(folder)
})
afterEach(() => rm(folder, { recursive: true, force: true }))

it('挨着记的几条都在；工程专属的只给那个工程；改空就是删', async () => {
  await Promise.all([store.remember('材质放在 /Game/Mats'), store.remember('单位用米', 'H:/A')])
  await store.remember('材质放在 /Game/Mats')
  expect(await store.memoryFor('H:/B')).toBe('- 材质放在 /Game/Mats')
  expect(await store.memoryFor('H:/A')).toContain('单位用米')
  const [first] = await store.listMemory()
  await store.editMemory(first.id, '')
  expect(await store.listMemory()).toHaveLength(1)
})

it('文件读坏了就报错，不拿空的盖掉用户攒的东西', async () => {
  await writeFile(join(folder, 'memory.json'), '{坏的')
  await expect(store.remember('新的')).rejects.toThrow('保持原样')
  expect(await readFile(join(folder, 'memory.json'), 'utf8')).toBe('{坏的')
})

it('撤销记录从头上掉出去之后，仍只认录制期间新增的', () => {
  expect(added(['a', 'b', 'c'], ['b', 'c', 'd'])).toEqual(['d'])
  expect(added(['a'], ['a'])).toEqual([])
  expect(added([], ['a'])).toEqual(['a'])
})

it('旧改动的数值在演示时变了，仍算旧的；演示时撤掉几条再做也对得上', () => {
  expect(
    added(['1|移动：X=0', '2|缩放：1'], ['1|移动：X=50', '2|缩放：1', '3|移动：X=50'])
  ).toEqual(['3|移动：X=50'])
  expect(added(['1|a', '2|b'], ['0|更早的', '1|a', '3|c'])).toEqual(['3|c'])
})

it('看用户做一遍，归纳成步骤存下来，换个说法也能照着做', async () => {
  let edits = ['1|旧改动']
  const summarize = vi.fn(async () => '1. 给【选中的物体】加盒体碰撞')
  const routines = new SkyRoutines({
    store,
    project: () => 'H:/A',
    edits: async () => edits,
    latest: () => ({ id: 1 }) as SkyFrame,
    summarize
  })
  const { signal } = new AbortController()
  expect((await routines.stop('加碰撞', signal)).ok).toBe(false)
  await routines.record('加碰撞', signal)
  edits = ['1|旧改动', '2|添加组件']
  expect(await routines.stop('加碰撞', signal)).toMatchObject({ ok: true })
  expect(summarize).toHaveBeenCalledWith(expect.objectContaining({ edits: ['2|添加组件'] }), signal)
  const run = await routines.run('碰撞', '换成球体')
  expect(run.detail).toContain('加盒体碰撞')
  expect(run.detail).toContain('换成球体')
  expect((await routines.run('贴花', undefined)).detail).toContain('加碰撞')
  expect((await routines.forget('加碰撞')).ok).toBe(true)
  expect((await routines.run('加碰撞', undefined)).ok).toBe(false)
})
