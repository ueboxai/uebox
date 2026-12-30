/** @vitest-environment node */
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createCanvasProxy, type CanvasProxyDeps } from './proxy'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve)))
  )
})

async function serve(deps: Partial<CanvasProxyDeps>): Promise<string> {
  const proxy = createCanvasProxy({
    generateImages: vi.fn(),
    generateVideo: vi.fn(),
    generateModel3d: vi.fn(),
    fetch: vi.fn(),
    ...deps
  } as CanvasProxyDeps)
  const server = createServer((req, res) => proxy.handle(req, res))
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function post(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
}

async function waitFor(base: string, id: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 50; i++) {
    const body = (await (await fetch(`${base}/canvas/v1/jobs/${id}`)).json()) as Record<
      string,
      unknown
    >
    if (body.status !== 'running') return body
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('job never finished')
}

describe('Canvas 代理：生图（同步）', () => {
  it('一次只要一张，参数原样交给盒子，图以 b64_json 同步返回', async () => {
    const generateImages = vi.fn().mockResolvedValue([{ base64: 'AAAA', mediaType: 'image/png' }])
    const base = await serve({ generateImages })

    const response = await post(base, '/canvas/v1/images', {
      prompt: ' a red cube ',
      aspectRatio: '16:9',
      size: '2K',
      seed: 42,
      images: 'data:image/png;base64,QUJD'
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: [{ b64_json: 'AAAA' }] })
    expect(generateImages).toHaveBeenCalledWith({
      prompt: 'a red cube',
      count: 1,
      adaptOptions: true,
      size: '2K',
      aspectRatio: '16:9',
      seed: 42,
      referenceImages: ['data:image/png;base64,QUJD']
    })
  })

  it('没设的种子（-1）不发；没有参考图就不带', async () => {
    const generateImages = vi.fn().mockResolvedValue([{ base64: 'B', mediaType: 'image/png' }])
    const base = await serve({ generateImages })
    await post(base, '/canvas/v1/images', { prompt: 'x', seed: -1 })
    expect(generateImages.mock.calls[0][0]).toEqual({
      prompt: 'x',
      count: 1,
      adaptOptions: true
    })
  })

  it('盒子报错时回非 2xx，error.message 是盒子的原话', async () => {
    const base = await serve({
      generateImages: vi.fn().mockRejectedValue(new Error('还没有绑定生图模型'))
    })
    const response = await post(base, '/canvas/v1/images', { prompt: 'x' })
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: { message: '还没有绑定生图模型' } })
  })

  it('空提示词回 400', async () => {
    const base = await serve({})
    const response = await post(base, '/canvas/v1/images', { prompt: '  ' })
    expect(response.status).toBe(400)
  })
})

describe('Canvas 代理：视频与 3D（轮询）', () => {
  it('提交立刻回任务号；做完后给本端口的下载地址，下载转发厂商文件', async () => {
    let finish: (value: unknown) => void = () => undefined
    const generateVideo = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const remote = vi
      .fn()
      .mockResolvedValue(
        new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'video/mp4' } })
      )
    const base = await serve({ generateVideo, fetch: remote } as Partial<CanvasProxyDeps>)

    const submit = await post(base, '/canvas/v1/videos', {
      prompt: 'waves',
      duration: '5',
      resolution: '1080p',
      aspectRatio: '1.33:1',
      generateAudio: true,
      firstFrame: 'data:image/png;base64,QQ=='
    })
    const { id } = (await submit.json()) as { id: string }
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    expect(generateVideo).toHaveBeenCalledWith({
      prompt: 'waves',
      images: [{ url: 'data:image/png;base64,QQ==', role: 'first_frame' }],
      duration: 5,
      // 不在盒子列表里的比例（Canvas 的 Match）交给厂商按图定
      ratio: 'adaptive',
      resolution: '1080p',
      audio: true
    })

    expect(await (await fetch(`${base}/canvas/v1/jobs/${id}`)).json()).toEqual({
      status: 'running'
    })

    finish({ url: 'https://cdn.example.com/v.mp4', job: { id: 'j' }, usage: null })
    const done = await waitFor(base, id)
    expect(done).toEqual({
      status: 'done',
      url: `${base}/canvas/v1/jobs/${id}/file`
    })

    const file = await fetch(done.url as string)
    expect(file.headers.get('content-type')).toBe('video/mp4')
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3])
    expect(remote).toHaveBeenCalledWith('https://cdn.example.com/v.mp4')
  })

  it('任务失败时报 failed 和盒子的原话', async () => {
    const base = await serve({
      generateVideo: vi.fn().mockRejectedValue(new Error('额度不足'))
    })
    const { id } = (await (await post(base, '/canvas/v1/videos', { prompt: 'x' })).json()) as {
      id: string
    }
    expect(await waitFor(base, id)).toEqual({ status: 'failed', error: { message: '额度不足' } })
  })

  it('3D 优先取 GLB，图以数组交给盒子', async () => {
    const generateModel3d = vi.fn().mockResolvedValue({
      files: [
        { url: 'https://cdn.example.com/t.png', name: 'texture.png' },
        { url: 'https://cdn.example.com/m.glb?sig=1', name: 'model.glb' }
      ],
      job: { poll: 'a', download: 'a', cost: null }
    })
    const remote = vi.fn().mockResolvedValue(new Response('glb'))
    const base = await serve({ generateModel3d, fetch: remote } as Partial<CanvasProxyDeps>)

    const { id } = (await (
      await post(base, '/canvas/v1/meshes', { prompt: '', image: 'data:image/png;base64,QQ==' })
    ).json()) as { id: string }
    expect(generateModel3d).toHaveBeenCalledWith({
      images: ['data:image/png;base64,QQ=='],
      format: 'glb'
    })
    const done = await waitFor(base, id)
    await (await fetch(done.url as string)).text()
    expect(remote).toHaveBeenCalledWith('https://cdn.example.com/m.glb?sig=1')
  })

  it('3D 提示词和图都没有时回 400，不提交', async () => {
    const generateModel3d = vi.fn()
    const base = await serve({ generateModel3d })
    expect((await post(base, '/canvas/v1/meshes', { prompt: '' })).status).toBe(400)
    expect(generateModel3d).not.toHaveBeenCalled()
  })

  it('不认识的任务号按失败收场，Canvas 不会一直等', async () => {
    const base = await serve({})
    const body = await (await fetch(`${base}/canvas/v1/jobs/${'0'.repeat(32)}`)).json()
    expect(body.status).toBe('failed')
  })
})
