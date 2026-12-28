#!/usr/bin/env node
/**
 * 把图像搜索的安装包传到 R2 和国内镜像。安装包由 scripts/build-asset-search-pack.py 做。
 *
 *   node scripts/release-asset-search-pack.mjs <安装包目录>             # 演练
 *   node scripts/release-asset-search-pack.mjs <安装包目录> --publish   # 真传
 *
 * 传到 dl/asset-search/<版本>/，和 package.json 的 assetSearchSources 对应。用的环境变量和
 * release-dl.mjs 一样（R2_* / MIRROR_*）。
 *
 * 版本目录发出去就不能改：已经装了旧版盒子的人还在按旧清单校验。所以服务器上已有同名文件时，
 * sha256 一致就跳过，不一致或没记录就报错，不覆盖。换内容要换 PACK_VERSION。
 */
import { createHash, createHmac } from 'node:crypto'
import { createReadStream, readFileSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const PUBLISH = process.argv.includes('--publish')
const source = process.argv.slice(2).find((arg) => !arg.startsWith('--'))
if (!source) throw new Error('要写明安装包目录')

const PART = 16 * 1024 * 1024
const PARALLEL = 4
const ATTEMPTS = 6

try {
  process.loadEnvFile(join(ROOT, '.env'))
} catch {
  // 没有 .env 就只认真实环境变量
}
const env = (name) => {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`缺环境变量 ${name}`)
  return value
}
const BUCKETS = [
  {
    name: 'R2',
    host: `${env('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`,
    region: 'auto',
    bucket: env('R2_BUCKET'),
    accessKey: env('R2_ACCESS_KEY_ID'),
    secretKey: env('R2_SECRET_ACCESS_KEY')
  },
  {
    name: '国内镜像',
    host: env('MIRROR_S3_ENDPOINT')
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, ''),
    region: process.env.MIRROR_S3_REGION?.trim() || 'us-east-1',
    bucket: env('MIRROR_S3_BUCKET'),
    accessKey: env('MIRROR_S3_ACCESS_KEY_ID'),
    secretKey: env('MIRROR_S3_SECRET_ACCESS_KEY')
  }
]

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const hmac = (key, data) => createHmac('sha256', key).update(data).digest()
const MB = (size) => `${(size / 1024 / 1024).toFixed(1)} MB`

async function hashFile(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** 发一个 SigV4 签名的请求。网络断了和 5xx 重试；4xx 是配置错，直接抛 */
async function request(cfg, method, key, { query = {}, headers = {}, body } = {}) {
  const path = `/${cfg.bucket}/${key}`
  const search = Object.keys(query)
    .sort()
    .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(query[name])}`)
    .join('&')
  const payloadHash = sha256(body ?? '')
  for (let attempt = 1; ; attempt++) {
    const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
    const all = {
      ...headers,
      host: cfg.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': date
    }
    const names = Object.keys(all).sort()
    const canonical = [
      method,
      path,
      search,
      names.map((name) => `${name}:${all[name]}\n`).join(''),
      names.join(';'),
      payloadHash
    ].join('\n')
    const scope = `${date.slice(0, 8)}/${cfg.region}/s3/aws4_request`
    const signingKey = scope.split('/').reduce(hmac, `AWS4${cfg.secretKey}`)
    const signature = createHmac('sha256', signingKey)
      .update(['AWS4-HMAC-SHA256', date, scope, sha256(canonical)].join('\n'))
      .digest('hex')
    let failure
    try {
      const response = await fetch(`https://${cfg.host}${path}${search ? `?${search}` : ''}`, {
        method,
        body,
        headers: {
          ...all,
          authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`
        }
      })
      const text = await response.text()
      if (response.ok || (method === 'HEAD' && response.status === 404)) return { response, text }
      failure = new Error(`${cfg.name} ${method} ${key} → ${response.status}\n${text}`)
      if (response.status < 500) throw Object.assign(failure, { fatal: true })
    } catch (error) {
      if (error.fatal) throw error
      failure = error
    }
    if (attempt >= ATTEMPTS) throw failure
    await new Promise((done) => setTimeout(done, attempt * 3000))
  }
}

async function upload(cfg, file, key) {
  const { response } = await request(cfg, 'HEAD', key)
  if (response.ok) {
    if (response.headers.get('x-amz-meta-sha256') !== file.sha256)
      throw new Error(`${cfg.name} 上已有 ${key}，内容不一样或没记录 sha256，不覆盖`)
    console.log(`${cfg.name} 已有，跳过 ${key}`)
    return
  }
  const headers = {
    'content-type': 'application/octet-stream',
    'cache-control': 'public, max-age=31536000, immutable',
    'x-amz-meta-sha256': file.sha256
  }
  const path = join(source, file.path)
  if (file.size <= PART) {
    await request(cfg, 'PUT', key, { headers, body: readFileSync(path) })
    console.log(`${cfg.name} 传完 ${key}`)
    return
  }

  const created = await request(cfg, 'POST', key, { query: { uploads: '' }, headers })
  const uploadId = /<UploadId>([^<]+)</.exec(created.text)?.[1]
  if (!uploadId) throw new Error(`${cfg.name} 没有给出 UploadId`)
  const count = Math.ceil(file.size / PART)
  const tags = new Array(count)
  const handle = await open(path, 'r')
  try {
    let next = 0
    let done = 0
    let shown = 0
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        for (let index = next++; index < count; index = next++) {
          const offset = index * PART
          const body = Buffer.alloc(Math.min(PART, file.size - offset))
          await handle.read(body, 0, body.length, offset)
          const part = await request(cfg, 'PUT', key, {
            query: { partNumber: String(index + 1), uploadId },
            body
          })
          tags[index] = part.response.headers.get('etag')
          const percent = Math.floor((++done / count) * 10) * 10
          if (percent > shown) {
            shown = percent
            console.log(`${cfg.name} ${file.path} ${percent}%`)
          }
        }
      })
    )
    const parts = tags
      .map((tag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${tag}</ETag></Part>`)
      .join('')
    const finished = await request(cfg, 'POST', key, {
      query: { uploadId },
      body: `<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`
    })
    // 合并失败时也可能回 200，错误写在正文里
    if (finished.text.includes('<Error>')) throw new Error(`${cfg.name} 合并失败\n${finished.text}`)
  } catch (error) {
    // 不清掉的话，传了一半的分块会一直占着存储计费
    await request(cfg, 'DELETE', key, { query: { uploadId } }).catch(() => undefined)
    throw error
  } finally {
    await handle.close()
  }
  console.log(`${cfg.name} 传完 ${key}`)
}

const listing = readFileSync(
  join(ROOT, 'src/main/sqliteDataBase/services/visualPackFiles.ts'),
  'utf8'
)
const version = /PACK_VERSION = '([^']+)'/.exec(listing)[1]
const { files } = JSON.parse(readFileSync(join(source, 'files.json'), 'utf8'))
for (const file of files) {
  const path = join(source, file.path)
  if (statSync(path).size !== file.size || (await hashFile(path)) !== file.sha256)
    throw new Error(`${file.path} 和 files.json 对不上`)
  // 盒子按 visualPackFiles.ts 校验，传了不一样的，用户下完也装不上
  if (!listing.includes(file.sha256)) throw new Error(`visualPackFiles.ts 里没有这份 ${file.path}`)
}
files.sort((a, b) => a.size - b.size)
for (const file of files)
  console.log(`${MB(file.size).padStart(10)}  dl/asset-search/${version}/${file.path}`)
if (!PUBLISH) {
  console.log('演练结束，什么都没传。真传加 --publish')
} else {
  const results = await Promise.allSettled(
    BUCKETS.map(async (cfg) => {
      for (const file of files) await upload(cfg, file, `dl/asset-search/${version}/${file.path}`)
      console.log(`${cfg.name} 全部传完`)
    })
  )
  for (const { reason } of results) {
    if (!reason) continue
    console.error(reason.message, reason.cause?.message ?? '')
    process.exitCode = 1
  }
}
