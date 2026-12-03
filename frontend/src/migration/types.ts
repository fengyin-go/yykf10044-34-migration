import type { EntryRow } from '@/data/types'
import type { SwitchState } from './constants'

// 切换期间每一笔被受理/被拒绝的写入都进追加式流水账，供搬移、对账与回滚核对。
export type JournalKind =
  | 'legacy_write' // 旧账本真实受理并落定的写入
  | 'legacy_rejected' // 旧标签发起但切换协调未受理的点击
  | 'migration_snapshot' // 存量快照搬移
  | 'migration_replay' // 快照之后旧账本增量的回放
  | 'compat_dual_write' // 兼容阶段双写
  | 'rollback_marker' // 回滚标记
  | 'promotion_marker' // 新存档正式化标记

export interface JournalEntry {
  seq: number
  at: string
  kind: JournalKind
  tabId: string
  build: 'legacy' | 'compat'
  moduleKey: string
  rowId: number
  businessNo: string
  accepted: boolean
  detail: string
  statusAfter?: string
}

export interface ModuleChecksum {
  moduleKey: string
  rowCount: number
  hash: string
}

// 设备存量迁移回执：测量员据此判断何时可以安全接续。
export interface MigrationReceipt {
  receiptId: string
  migrationAttempt: number
  stateAtIssue: SwitchState
  issuedAt: string
  completedAt: string
  interrupted: boolean
  modules: string[]
  seedlingCount: number
  growthReadingCount: number
  // 搬移前（旧账本）与搬移后（设备库）各模块行数与指纹，必须逐项一致。
  beforeChecksums: ModuleChecksum[]
  afterChecksums: ModuleChecksum[]
  // 回执覆盖的流水账区间，成功写入随切换对账就靠它。
  journalSeqFrom: number
  journalSeqTo: number
  // 兼容阶段真实落定的业务编号（例如 N12、N13），回滚后旧入口可查。
  settledBusinessNos: string[]
  growthTodoSynced: boolean
}

export interface GrowthTodoItem {
  moduleKey: string
  rowId: number
  businessNo: string
  title: string
  // 迁移结果未同步、回执未到位前不可接续。
  continuationBlocked: boolean
  blockReason: string
  migratedAt: string | null
  receiptId: string | null
  continuedAt: string | null
}

// 测量员/技术员在任意标签查询某设备当前能否办理。
export interface AvailabilityResult {
  businessNo: string
  processable: boolean
  mustWaitForLegacyExit: boolean
  continuationAllowed: boolean
  state: SwitchState
  ledgerVersion: string
  basis: string
  openLegacyTabs: number
  reason: string
}

export interface LegacyArchive {
  version: string
  rows: Record<string, EntryRow[]>
}

export interface TabSession {
  tabId: string
  build: 'legacy' | 'compat'
  openedAt: string
  closed: boolean
}

export interface AssertionClaim {
  name: string
  ok: boolean
  detail: string
}
