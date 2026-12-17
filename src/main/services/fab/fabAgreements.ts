/**
 * 用户接受过哪几份 Fab 下载协议。
 *
 * Fab 的规矩：匿名下载免费商品前要给用户看协议、等他同意，才能带 `user_accepted_eula=true`；
 * 同意可以存进用户设置，之后不必每次再问。Fab EULA 和 Epic Content License Agreement
 * 分开记 —— 旧 UE 商城的商品走后者。
 *
 * 单独一个小文件放在 userData 下，不挤进 app-settings.json：那边按白名单逐项回读，
 * 这里只有一个字段，也不需要设置页。
 */
import { promises as fs } from 'fs'
import path from 'path'

import type { FabAgreement } from './fabApi'

const FILE_NAME = 'fab-agreements.json'

async function defaultDir(): Promise<string> {
  const { app } = await import('electron')
  return app.getPath('userData')
}

export async function readAcceptedAgreements(dir?: string): Promise<Set<FabAgreement>> {
  try {
    const raw = await fs.readFile(path.join(dir ?? (await defaultDir()), FILE_NAME), 'utf8')
    const list = (JSON.parse(raw) as { accepted?: unknown }).accepted
    return new Set(
      Array.isArray(list)
        ? list.filter((x): x is FabAgreement => x === 'fab' || x === 'epic-content')
        : []
    )
  } catch {
    return new Set()
  }
}

export async function recordAcceptedAgreement(
  agreement: FabAgreement,
  dir?: string
): Promise<void> {
  const base = dir ?? (await defaultDir())
  const accepted = await readAcceptedAgreements(base)
  accepted.add(agreement)
  await fs.mkdir(base, { recursive: true })
  await fs.writeFile(
    path.join(base, FILE_NAME),
    JSON.stringify({ accepted: [...accepted] }, null, 2)
  )
}
