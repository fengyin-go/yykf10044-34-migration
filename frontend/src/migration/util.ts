// 确定性指纹：同一批记录在搬移前后必须得到同一哈希，不依赖 Node 内置库，
// 浏览器与测试环境都能运行。FNV-1a 64 位（用两个 32 位分量模拟）。

import type { EntryRow } from '@/data/types'
import { LEDGER_STORAGE_KEY } from './constants'
import type { ModuleChecksum } from './types'

function fnv1a64(input: string): string {
  let hi = 0x811c9dc5
  let lo = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    lo ^= code
    hi ^= 0
    // 16777619 乘法拆成 32 位分量
    const loMul = Math.imul(lo, 0x01000193) >>> 0
    const hiMul = (Math.imul(hi, 0x01000193) + Math.floor(lo / 0x10000) * 0x193) >>> 0
    lo = loMul
    hi = hiMul
  }
  return `fnv1a-${hi.toString(16).padStart(8, '0')}${lo.toString(16).padStart(8, '0')}`
}

// 按字段名排序后序列化，避免对象键顺序差异导致指纹漂移。
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`
}

export function rowHash(rows: EntryRow[]): string {
  return fnv1a64(stableStringify(rows))
}

export function moduleChecksums(archive: Record<string, EntryRow[]>): ModuleChecksum[] {
  return Object.keys(archive)
    .sort()
    .map((moduleKey) => {
      const rows = archive[moduleKey]
      return { moduleKey, rowCount: rows.length, hash: rowHash(rows) }
    })
}

export function findChecksum(checksums: ModuleChecksum[], moduleKey: string): ModuleChecksum {
  const found = checksums.find((item) => item.moduleKey === moduleKey)
  if (!found) throw new Error(`回执里缺少模块 ${moduleKey} 的指纹`)
  return found
}

export function cloneRows<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function readLegacyArchive(storage: { getItem(key: string): string | null }): Record<string, EntryRow[]> {
  const raw = storage.getItem(LEDGER_STORAGE_KEY)
  if (!raw) throw new Error('旧账本存档不存在，无法迁移')
  return JSON.parse(raw) as Record<string, EntryRow[]>
}

export function writeLegacyArchive(
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void },
  rows: Record<string, EntryRow[]>,
): void {
  storage.setItem(LEDGER_STORAGE_KEY, JSON.stringify(rows))
}
