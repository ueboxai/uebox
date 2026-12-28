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
let serial: Promise<unknown> = Promise.resolve()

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

export function encodeVisual(input: Batch): Promise<(Buffer | null)[]> {
  const run = serial.then(() => encode(input))
  serial = run.catch(() => undefined)
  return run
}

// Keep neither image bytes nor filenames for repeated queries / paging.
const recent = new Map<string, Buffer>()
export async function queryVisual(input: Batch): Promise<Buffer> {
  const key = createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const prior = recent.get(key)
  if (prior) return prior
  const [vector] = await encodeVisual(input)
  if (!vector) throw new Error('invalidImage')
  if (recent.size >= 32) recent.delete(recent.keys().next().value!)
  recent.set(key, vector)
  return vector
}

export function stopVisualEncoder(): void {
  if (processHandle) stop(processHandle, 'closed')
}
