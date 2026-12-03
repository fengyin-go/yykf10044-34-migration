// 两类标签页面：
// LegacyAppPage 只认识旧账本（localStorage），完全不读切换状态——
//   它的写入是否被受理由兼容侧协调器在流水账中登记；SWITCHED 后点击被拦截。
// CompatAppPage 能识别切换状态，PREPARING/COMPAT 下双写并随切换对账，
//   并向测量员提供设备可否办理、是否要等旧页面退出的查询。

import type { EntryRow } from '@/data/types'
import { LEDGER_STORAGE_KEY } from './constants'
import type { AvailabilityResult, GrowthTodoItem, MigrationReceipt } from './types'
import { cloneRows, readLegacyArchive, writeLegacyArchive } from './util'
import type { BrowserLike } from './browser'
import { SwitchCoordinator } from './switch-coordinator'

export interface ActionOutcome {
  ok: boolean
  message: string
  businessNo: string
  rowId: number
  statusAfter?: string
  accepted?: boolean
}

export function businessNoOf(moduleKey: string, row: EntryRow): string {
  if (moduleKey === 'seedling') return String(row['苗木编号'] ?? `ID-${row.id}`)
  return String(row['登记编号'] ?? `ID-${row.id}`)
}

function findRow(archive: Record<string, EntryRow[]>, moduleKey: string, businessNo: string): EntryRow | undefined {
  return archive[moduleKey]?.find((row) => businessNoOf(moduleKey, row) === businessNo)
}

// 旧版账本页面：直接读写 localStorage 存档，不感知 IndexedDB 与切换状态。
export class LegacyAppPage {
  readonly build = 'legacy' as const
  readonly tabId: string
  private readonly browser: BrowserLike
  private readonly coordinator: SwitchCoordinator

  constructor(tabId: string, browser: BrowserLike, coordinator: SwitchCoordinator) {
    this.tabId = tabId
    this.browser = browser
    this.coordinator = coordinator
  }

  private archive(): Record<string, EntryRow[]> {
    return readLegacyArchive(this.browser.localStorage)
  }

  viewRow(moduleKey: string, businessNo: string): EntryRow | undefined {
    const row = findRow(this.archive(), moduleKey, businessNo)
    return row ? cloneRows(row) : undefined
  }

  // 旧标签的确认：先尝试落旧账本，再由协调器判定该点击在当前切换状态是否受理。
  confirm(moduleKey: string, businessNo: string, action: string): ActionOutcome {
    const archive = this.archive()
    const row = findRow(archive, moduleKey, businessNo)
    if (!row) return { ok: false, message: `旧账本找不到 ${businessNo}`, businessNo, rowId: 0, accepted: false }
    const target = action
    const updated: EntryRow = { ...row, status: target, pending: target !== '已确认', abnormal: row.abnormal }
    const nextRows = archive[moduleKey].map((item) => (item.id === row.id ? updated : item))
    writeLegacyArchive(this.browser.localStorage, { ...archive, [moduleKey]: nextRows })

    const verdict = this.coordinator.acceptWrite({
      tabId: this.tabId,
      build: 'legacy',
      moduleKey,
      rowId: row.id,
      businessNo,
      detail: `旧标签${action} ${businessNo}`,
      statusAfter: target,
    })
    if (!verdict.accepted) {
      // 未受理的旧点击不能冒充已办：回滚本次本地改动，旧账本保持原状。
      writeLegacyArchive(this.browser.localStorage, archive)
      return { ok: false, message: verdict.reason, businessNo, rowId: row.id, accepted: false }
    }
    return { ok: true, message: `旧账本已${action} ${businessNo}`, businessNo, rowId: row.id, statusAfter: target, accepted: true }
  }
}

// 兼容版页面：识别切换状态，按状态决定单写旧账本还是双写到 IndexedDB。
export class CompatAppPage {
  readonly build = 'compat' as const
  readonly tabId: string
  private readonly browser: BrowserLike
  private readonly coordinator: SwitchCoordinator

  constructor(tabId: string, browser: BrowserLike, coordinator: SwitchCoordinator) {
    this.tabId = tabId
    this.browser = browser
    this.coordinator = coordinator
  }

  private archive(): Record<string, EntryRow[]> {
    return readLegacyArchive(this.browser.localStorage)
  }

  // 兼容标签看到的“办理依据”随切换状态改变，这正是与旧标签出现版本分歧的来源。
  basisOf(): string {
    return this.coordinator.availability('(probe)', 'compat').basis
  }

  viewRow(moduleKey: string, businessNo: string): EntryRow | undefined {
    const state = this.coordinator.getState()
    if (state === 'SWITCHED') {
      const row = this.browser.indexedDb.list(moduleKey).find((item) => businessNoOf(moduleKey, item) === businessNo)
      return row ? cloneRows(row) : undefined
    }
    const row = findRow(this.archive(), moduleKey, businessNo)
    return row ? cloneRows(row) : undefined
  }

  confirm(moduleKey: string, businessNo: string, action: string): ActionOutcome {
    const state = this.coordinator.getState()
    if (state === 'LEGACY') {
      return { ok: false, message: '设备库尚未准备，兼容标签不直接办理，请使用旧账本', businessNo, rowId: 0 }
    }

    const archive = this.archive()
    const legacyRow = findRow(archive, moduleKey, businessNo)
    if (!legacyRow) return { ok: false, message: `旧账本找不到 ${businessNo}`, businessNo, rowId: 0 }
    const updated: EntryRow = { ...legacyRow, status: action, pending: action !== '已确认', abnormal: legacyRow.abnormal }
    const nextArchive = { ...archive, [moduleKey]: archive[moduleKey].map((item) => (item.id === legacyRow.id ? updated : item)) }

    const verdict = this.coordinator.acceptWrite({
      tabId: this.tabId,
      build: 'compat',
      moduleKey,
      rowId: legacyRow.id,
      businessNo,
      detail: `兼容标签${action} ${businessNo}`,
      statusAfter: action,
    })
    if (!verdict.accepted) {
      return { ok: false, message: verdict.reason, businessNo, rowId: legacyRow.id, accepted: false }
    }
    // 双写：旧账本 + IndexedDB 同步落定。
    writeLegacyArchive(this.browser.localStorage, nextArchive)
    this.browser.indexedDb.upsert(moduleKey, updated)
    return { ok: true, message: `双写已${action} ${businessNo}（状态 ${state}）`, businessNo, rowId: legacyRow.id, statusAfter: action, accepted: true }
  }

  // 迁移流程入口（由准备新数据库的兼容标签触发）。
  beginPreparing(): void {
    this.coordinator.beginPreparing()
  }

  runMigration(options: { faultAtSnapshot?: boolean } = {}): MigrationReceipt {
    return this.coordinator.runMigration(options)
  }

  rollback(reason: string): void {
    this.coordinator.rollback(reason)
  }

  promote(): { promoted: boolean; reason: string } {
    return this.coordinator.promote()
  }

  reconcile(): { ok: boolean; checked: number; mismatches: string[] } {
    return this.coordinator.reconcile()
  }

  availability(businessNo: string): AvailabilityResult {
    return this.coordinator.availability(businessNo, 'compat')
  }

  requestContinuation(businessNo: string): { allowed: boolean; reason: string; item?: GrowthTodoItem } {
    return this.coordinator.requestContinuation(businessNo)
  }

  growthTodos(): GrowthTodoItem[] {
    return this.coordinator.listGrowthTodos()
  }

  receipt(): MigrationReceipt | null {
    return this.coordinator.getReceipt()
  }

  rawLegacyStorageKey(): string {
    return LEDGER_STORAGE_KEY
  }
}
