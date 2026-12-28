import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import source from './visualEncoder.py?raw'

// Pin model + preprocessing, not just dimensions. No network access or dynamic Python code from a vault.
export const visualRevision = '787800c8990e6f058423089178e718139608408c'
const home = join(homedir(), '.uebox', 'asset-search')
const python = join(
  home,
  'runtime',
  process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'
)
const root = join(
  process.env.HF_HUB_CACHE ||
    join(process.env.HF_HOME || join(homedir(), '.cache', 'huggingface'), 'hub'),
  'models--google--siglip2-large-patch16-256',
  'snapshots',
  visualRevision
)

export function visualInstalled(): boolean {
  return (
    existsSync(python) &&
    ['model.safetensors', 'config.json', 'tokenizer.json', 'preprocessor_config.json'].every(
      (name) => existsSync(join(root, name))
    )
  )
}

type Batch = { text: string } | { images: string[] }
let processHandle: ChildProcessWithoutNullStreams | undefined
let idle: NodeJS.Timeout | undefined
let pending:
  | { resolve: (value: (Buffer | null)[]) => void; reject: (error: Error) => void }
  | undefined
interface Waiting {
  input: Batch
  resolve: (value: (Buffer | null)[]) => void
  reject: (error: unknown) => void
}
const waiting: Waiting[] = []
let draining = false

function stop(child: ChildProcessWithoutNullStreams, reason: string): void {
  if (processHandle !== child) return
  processHandle = undefined
  pending?.reject(new Error(reason))
  pending = undefined
  child.kill()
}
function start(): ChildProcessWithoutNullStreams {
  if (!visualInstalled()) throw new Error('modelMissing')
  const child = spawn(python, ['-I', '-u', '-c', source, root], {
    cwd: home,
    windowsHide: true,
    stdio: 'pipe'
  })
  processHandle = child
  child.on('error', () => stop(child, 'modelFailed'))
  child.stdin.on('error', () => stop(child, 'modelFailed'))
  child.on('exit', () => stop(child, 'modelFailed'))
  child.stderr.on('data', (data) => console.warn('[SigLIP]', String(data).slice(-500)))
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (processHandle !== child || !pending) return
    try {
      const values: unknown = JSON.parse(line)
      if (!Array.isArray(values)) throw new Error('modelFailed')
      pending.resolve(
        values.map((v) => {
          if (v === null) return null
          const vec = Buffer.from(String(v), 'base64')
          if (vec.length !== 4096) throw new Error('modelFailed')
          return vec
        })
      )
      pending = undefined
    } catch {
      stop(child, 'modelFailed')
    }
  })
  return child
}

async function encode(input: Batch): Promise<(Buffer | null)[]> {
  clearTimeout(idle)
  // A cold start includes mapping several GiB of weights from disk.
  const timeout = processHandle ? 150000 : 480000
  const child = processHandle ?? start()
  const timer = setTimeout(() => stop(child, 'modelTimeout'), timeout)
  try {
    const result = await new Promise<(Buffer | null)[]>((resolve, reject) => {
      pending = { resolve, reject }
      child.stdin.write(JSON.stringify(input) + '\n')
    })
    if (result.length !== ('text' in input ? 1 : input.images.length))
      throw new Error('modelFailed')
    return result
  } finally {
    clearTimeout(timer)
    idle = setTimeout(() => stop(child, 'idle'), 90000)
    idle.unref()
  }
}

async function drain(): Promise<void> {
  if (draining) return
  draining = true
  for (let job = waiting.shift(); job; job = waiting.shift()) {
    await encode(job.input).then(job.resolve, job.reject)
  }
  draining = false
}

/** 编码器一次只算一批。`urgent` 是用户在等的查询，排到后台索引前面 */
export function encodeVisual(input: Batch, urgent = false): Promise<(Buffer | null)[]> {
  return new Promise((resolve, reject) => {
    const job = { input, resolve, reject }
    if (urgent) waiting.unshift(job)
    else waiting.push(job)
    void drain()
  })
}

// Keep neither image bytes nor filenames for repeated queries / paging.
const recent = new Map<string, Promise<Buffer>>()
export function queryVisual(input: Batch): Promise<Buffer> {
  const key = createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const prior = recent.get(key)
  if (prior) return prior
  const run = encodeVisual(input, true).then(([vector]) => {
    if (!vector) throw new Error('invalidImage')
    return vector
  })
  if (recent.size >= 32) recent.delete(recent.keys().next().value!)
  recent.set(key, run)
  run.catch(() => {
    if (recent.get(key) === run) recent.delete(key)
  })
  return run
}

export function stopVisualEncoder(): void {
  if (processHandle) stop(processHandle, 'closed')
}
