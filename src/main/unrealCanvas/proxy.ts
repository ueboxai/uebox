/**
 * Unreal Canvas（UE 5.9）的模型来源：Canvas 的请求经盒子已有的生图、视频、3D 链路发出去。
 *
 * Canvas 只认它写死的几家厂商和用户手写的 JSON 模型定义，没有「填 Base URL」的地方。
 * 盒子随包发一个 Canvas 扩展（`extension/`），把模型指到这里；Key、套餐、中转站都留在
 * 盒子里，用户在 Canvas 里不用填任何凭据。
 *
 * 挂在对外 MCP 的端口上（`/canvas/`），和 `/rc/` 一样：回环 + 同一个令牌，由
 * `McpServerHost` 在进来之前验过。
 *
 * ## 每条路由只用一种应答方式
 *
 * Canvas 的一个模型定义要么同步（`rest-sync`）、要么轮询（`rest-poll`），不能混。
 * 盒子这边的厂商有的直接给图、有的给任务号（套餐生图就是两种都有），所以这里固定下来：
 *
 * - 生图：同步。等盒子把图拿全了再回，永远不回任务号。
 * - 视频、3D：轮询。提交立刻回一个本地任务号，任务在盒子里跑；Canvas 来查时报状态，
 *   做完了给一个本端口上的下载地址，由这里转发厂商的文件。厂商地址不交给 Canvas：
 *   下载要带令牌，令牌不能发到厂商那边去。
 */

import type { IncomingMessage, ServerResponse } from 'http'
import { randomBytes } from 'crypto'
import { Readable } from 'stream'

import type { GenerateImagesRequest, GeneratedImageData } from '../ai/imageGeneration'
import type {
  GenerateVideoRequest,
  GeneratedVideo,
  VideoImageInput,
  VideoRatio,
  VideoResolution
} from '../ai/video'
import type { GenerateModel3dRequest, GeneratedModel3d } from '../ai/model3d'

/** Canvas 路由的前缀 */
export const CANVAS_PREFIX = '/canvas/'

/** 参考图以 data URL 内联，四张大图也就几十 MB */
const MAX_BODY_BYTES = 64 * 1024 * 1024

/** 做完的任务留多久等 Canvas 来取；Canvas 一般几秒内就取走 */
const JOB_TTL_MS = 2 * 60 * 60 * 1000

/** 同时记着的任务上限，超了先丢最早做完的 */
const MAX_JOBS = 200

export interface CanvasProxyDeps {
  generateImages(request: GenerateImagesRequest): Promise<GeneratedImageData[]>
  generateVideo(request: GenerateVideoRequest): Promise<GeneratedVideo>
  generateModel3d(request: GenerateModel3dRequest): Promise<GeneratedModel3d>
  fetch: typeof fetch
  now?: () => number
}

type JobKind = 'video' | 'mesh'

interface Job {
  kind: JobKind
  status: 'running' | 'done' | 'failed'
  /** 厂商的成品地址，只在本进程里用 */
  remoteUrl?: string
  error?: string
  finishedAt?: number
}

export interface CanvasProxy {
  handle(req: IncomingMessage, res: ServerResponse): void
}

const VIDEO_RATIOS: VideoRatio[] = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']
const VIDEO_RESOLUTIONS: VideoResolution[] = ['480p', '720p', '1080p', '2k']

/** 输入不对：回 400，Canvas 把 `error.message` 原样显示在卡片上 */
class BadRequest extends Error {}

export function createCanvasProxy(deps: CanvasProxyDeps): CanvasProxy {
  const now = deps.now ?? Date.now
  const jobs = new Map<string, Job>()

  function sweep(): void {
    const cutoff = now() - JOB_TTL_MS
    for (const [id, job] of jobs) {
      if (job.finishedAt !== undefined && job.finishedAt < cutoff) jobs.delete(id)
    }
    if (jobs.size <= MAX_JOBS) return
    const finished = [...jobs].filter(([, job]) => job.finishedAt !== undefined)
    finished.sort(([, a], [, b]) => a.finishedAt! - b.finishedAt!)
    for (const [id] of finished.slice(0, jobs.size - MAX_JOBS)) jobs.delete(id)
  }

  function start(kind: JobKind, run: () => Promise<string>): string {
    sweep()
    const id = randomBytes(16).toString('hex')
    const job: Job = { kind, status: 'running' }
    jobs.set(id, job)
    run().then(
      (url) => {
        job.status = 'done'
        job.remoteUrl = url
        job.finishedAt = now()
      },
      (error: unknown) => {
        job.status = 'failed'
        job.error = errorMessage(error)
        job.finishedAt = now()
      }
    )
    return id
  }

  async function images(body: Record<string, unknown>): Promise<unknown> {
    const prompt = text(body.prompt)
    if (!prompt) throw new BadRequest('提示词是空的。')
    const references = list(body.images)
    const result = await deps.generateImages({
      prompt,
      // Canvas 的张数是发几次请求，每次只要一张
      count: 1,
      adaptOptions: true,
      ...(text(body.size) ? { size: text(body.size) } : {}),
      ...(text(body.aspectRatio) ? { aspectRatio: text(body.aspectRatio) } : {}),
      ...(seedOf(body.seed) !== undefined ? { seed: seedOf(body.seed) } : {}),
      ...(references.length > 0 ? { referenceImages: references } : {})
    })
    const first = result[0]
    if (!first) throw new Error('模型没有返回图片。')
    return { data: [{ b64_json: first.base64 }] }
  }

  function video(body: Record<string, unknown>): { id: string } {
    const prompt = text(body.prompt)
    if (!prompt) throw new BadRequest('视频需要提示词。')
    const frames: VideoImageInput[] = []
    const first = text(body.firstFrame)
    const last = text(body.lastFrame)
    if (first) frames.push({ url: first, role: 'first_frame' })
    if (last) frames.push({ url: last, role: 'last_frame' })
    const duration = Number(body.duration)
    const ratio = text(body.aspectRatio) as VideoRatio
    const resolution = text(body.resolution).toLowerCase() as VideoResolution
    const request: GenerateVideoRequest = {
      prompt,
      ...(frames.length > 0 ? { images: frames } : {}),
      ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
      // Canvas 的「Match」发的是参考图的比例，不在列表里的交给厂商按图定
      ...(ratio ? { ratio: VIDEO_RATIOS.includes(ratio) ? ratio : 'adaptive' } : {}),
      ...(VIDEO_RESOLUTIONS.includes(resolution) ? { resolution } : {}),
      ...(body.generateAudio === true || body.generateAudio === 'true' ? { audio: true } : {})
    }
    return { id: start('video', async () => (await deps.generateVideo(request)).url) }
  }

  function mesh(body: Record<string, unknown>): { id: string } {
    const prompt = text(body.prompt)
    const images = list(body.image)
    if (!prompt && images.length === 0) throw new BadRequest('3D 需要提示词或一张图。')
    const request: GenerateModel3dRequest = {
      ...(prompt ? { prompt } : {}),
      ...(images.length > 0 ? { images } : {}),
      format: 'glb'
    }
    return {
      id: start('mesh', async () => {
        const { files } = await deps.generateModel3d(request)
        const glb = files.find((file) => /\.glb$/i.test(file.name) || /\.glb(\?|$)/i.test(file.url))
        const chosen = glb ?? files[0]
        if (!chosen) throw new Error('模型没有返回文件。')
        return chosen.url
      })
    }
  }

  function status(id: string, req: IncomingMessage): unknown {
    const job = jobs.get(id)
    if (!job) return undefined
    if (job.status === 'running') return { status: 'running' }
    if (job.status === 'failed') return { status: 'failed', error: { message: job.error } }
    // 地址跟着 Canvas 调用的那个地址走：用户在 Canvas 里改过地址也取得到
    const host = req.headers.host ?? '127.0.0.1'
    return { status: 'done', url: `http://${host}${CANVAS_PREFIX}v1/jobs/${id}/file` }
  }

  async function file(id: string, res: ServerResponse): Promise<void> {
    const job = jobs.get(id)
    if (!job || job.status !== 'done' || !job.remoteUrl) {
      send(res, 404, { error: { message: '任务不存在或还没做完。' } })
      return
    }
    const upstream = await deps.fetch(job.remoteUrl)
    if (!upstream.ok || !upstream.body) {
      send(res, 502, { error: { message: `取回成品失败：HTTP ${upstream.status}` } })
      return
    }
    const type =
      upstream.headers.get('content-type') ??
      (job.kind === 'video' ? 'video/mp4' : 'model/gltf-binary')
    const length = upstream.headers.get('content-length')
    res.writeHead(200, { 'Content-Type': type, ...(length ? { 'Content-Length': length } : {}) })
    Readable.fromWeb(upstream.body as import('stream/web').ReadableStream).pipe(res)
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0]
    const rest = path.slice(CANVAS_PREFIX.length)
    try {
      if (req.method === 'POST' && rest === 'v1/images') {
        send(res, 200, await images(await readBody(req)))
        return
      }
      if (req.method === 'POST' && rest === 'v1/videos') {
        send(res, 200, video(await readBody(req)))
        return
      }
      if (req.method === 'POST' && rest === 'v1/meshes') {
        send(res, 200, mesh(await readBody(req)))
        return
      }
      const jobPath = /^v1\/jobs\/([0-9a-f]{32})(\/file)?$/.exec(rest)
      if (req.method === 'GET' && jobPath) {
        if (jobPath[2]) {
          await file(jobPath[1], res)
          return
        }
        const body = status(jobPath[1], req)
        if (body) send(res, 200, body)
        // 盒子重启过：任务跟着进程没了，Canvas 按失败收场，不要一直等
        else
          send(res, 200, {
            status: 'failed',
            error: { message: '虚幻盒子重启过，这个任务已经找不到了。' }
          })
        return
      }
      send(res, 404, { error: { message: `没有这个接口：${req.method} ${path}` } })
    } catch (error) {
      if (res.headersSent) {
        res.destroy(error as Error)
        return
      }
      send(res, error instanceof BadRequest ? 400 : 502, {
        error: { message: errorMessage(error) }
      })
    }
  }

  return {
    handle(req, res) {
      void route(req, res)
    }
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new BadRequest(`请求体超过 ${MAX_BODY_BYTES} 字节。`)
    chunks.push(buffer)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch (error) {
    throw new BadRequest(`请求体不是合法 JSON：${(error as Error).message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequest('请求体应当是一个 JSON 对象。')
  }
  return parsed as Record<string, unknown>
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : ''
}

/** 一张或一组都收：Canvas 单个输入给字符串，多个给数组 */
function list(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value]
  return items.map(text).filter(Boolean)
}

/** Canvas 没设种子时发 -1 或不发 */
function seedOf(value: unknown): number | undefined {
  const seed = Number(value)
  return Number.isInteger(seed) && seed >= 0 ? seed : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
