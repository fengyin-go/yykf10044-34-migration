// 切换协调器：所有参与兼容的标签共享同一份切换状态（localStorage 广播），
// 负责准备 IndexedDB 设备库、出具设备存量迁移回执、双写对账、回滚与正式化。
// 不认识本模块的旧标签不会读写切换状态，只继续操作旧账本存档。

import type { EntryRow } from '@/data/types'
import {
  GROWTH_TODO_KEY,
  LEDGER_VERSION_DEVICE,
  LEDGER_VERSION_LEGACY,
  SWITCH_JOURNAL_KEY,
  SWITCH_RECEIPT_KEY,
  SWITCH_STATE_KEY,
  type SwitchState,
} from './constants'
import type {
  AvailabilityResult,
  GrowthTodoItem,
  JournalEntry,
  JournalKind,
  MigrationReceipt,
} from './types'
import { cloneRows, moduleChecksums, readLegacyArchive, rowHash, writeLegacyArchive } from './util'
import type { BrowserLike } from './browser'

export interface AcceptWriteInput {
  tabId: string
  build: 'legacy' | 'compat'
  moduleKey: string
  rowId: number
  businessNo: string
  detail: string
  statusAfter: string
}

export interface AcceptResult {
  accepted: boolean
  reason: string
}

export class SwitchCoordinator {
  private state: SwitchState = 'LEGACY'
  private journals: JournalEntry[] = []
  private seq = 0
  private runCount = 0
  private snapshotCheckpoint: { seq: number; at: string } | null = null
  private stateListeners = new Set<(state: SwitchState) => void>()
  private readonly browser: BrowserLike

  constructor(browser: BrowserLike) {
    this.browser = browser
    this.hydrate()
  }

  // ---- 状态持久化与跨标签同步 -------------------------------------------

  private hydrate(): void {
    const raw = this.browser.localStorage.getItem(SWITCH_STATE_KEY)
    if (raw) this.state = raw as SwitchState
    this.journals = this.readJson<JournalEntry[]>(SWITCH_JOURNAL_KEY) ?? []
    this.seq = this.journals.reduce((max, item) => Math.max(max, item.seq), 0)
    const receipt = this.readJson<MigrationReceipt>(SWITCH_RECEIPT_KEY)
    if (receipt) this.runCount = Math.max(this.runCount, receipt.migrationAttempt)
  }

  subscribe(listener: (state: SwitchState) => void): () => void {
    this.stateListeners.add(listener)
    const storage = this.browser.localStorage as unknown as {
      subscribe?: (fn: (event: { key: string | null }) => void) => () => void
    }
    const off = storage.subscribe
      ? storage.subscribe((event) => {
          if (event.key === SWITCH_STATE_KEY) {
            const raw = this.browser.localStorage.getItem(SWITCH_STATE_KEY)
            if (raw && raw !== this.state) {
              this.state = raw as SwitchState
              listener(this.state)
            }
          }
          if (event.key === SWITCH_JOURNAL_KEY) {
            this.journals = this.readJson<JournalEntry[]>(SWITCH_JOURNAL_KEY) ?? this.journals
            this.seq = this.journals.reduce((max, item) => Math.max(max, item.seq), 0)
          }
        })
      : () => undefined
    return () => {
      this.stateListeners.delete(listener)
      off()
    }
  }

  getState(): SwitchState {
    return this.state
  }

  ledgerVersion(): string {
    return this.state === 'SWITCHED' ? LEDGER_VERSION_DEVICE : LEDGER_VERSION_LEGACY
  }

  private setState(next: SwitchState): void {
    this.state = next
    this.browser.localStorage.setItem(SWITCH_STATE_KEY, next)
    for (const listener of this.stateListeners) listener(next)
  }

  private readJson<T>(key: string): T | null {
    const raw = this.browser.localStorage.getItem(key)
    if (!raw) return null
    try {
      return JSON.parse(raw) as T
    } catch {
      return null
    }
  }

  private appendJournal(kind: JournalKind, accepted: boolean, input: Partial<AcceptWriteInput> & { detail: string }): JournalEntry {
    this.journals = [...this.journals]
    const entry: JournalEntry = {
      seq: (this.seq += 1),
      at: new Date().toISOString(),
      kind,
      tabId: input.tabId ?? 'coordinator',
      build: input.build ?? 'compat',
      moduleKey: input.moduleKey ?? '_switch',
      rowId: input.rowId ?? 0,
      businessNo: input.businessNo ?? '-',
      accepted,
      detail: input.detail,
      statusAfter: input.statusAfter,
    }
    this.journals.push(entry)
    this.browser.localStorage.setItem(SWITCH_JOURNAL_KEY, JSON.stringify(this.journals))
    return entry
  }

  journalView(): JournalEntry[] {
    return cloneRows(this.journals)
  }

  // ---- 写入受理闸门 -----------------------------------------------------
  // 兼容阶段：兼容标签走双写；旧标签只写旧账本，流水账仍登记以便随切换对账。
  // SWITCHED 后旧代码标签的点击一律不受理，必须由操作员关闭或重新打开。
  acceptWrite(input: AcceptWriteInput): AcceptResult {
    if (this.state === 'SWITCHED' && input.build === 'legacy') {
      this.appendJournal('legacy_rejected', false, { ...input, detail: `旧标签点击未受理（正式账本已切换）：${input.detail}` })
      return { accepted: false, reason: '新存档已成为正式账本，旧代码标签须关闭或重新打开后再办' }
    }
    if (this.state === 'ROLLED_BACK' && input.build === 'legacy') {
      this.appendJournal('legacy_write', true, { ...input, detail: `回滚后旧入口受理：${input.detail}` })
      return { accepted: true, reason: '环境已回滚，旧账本恢复正式' }
    }
    if (this.state === 'COMPAT' && input.build === 'compat') {
      this.appendJournal('compat_dual_write', true, input)
      return { accepted: true, reason: '兼容阶段双写：旧账本与设备库同时落定' }
    }
    if ((this.state === 'LEGACY' || this.state === 'PREPARING') && input.build === 'legacy') {
      this.appendJournal('legacy_write', true, input)
      return { accepted: true, reason: '旧账本正式有效，写入已落定' }
    }
    if ((this.state === 'LEGACY' || this.state === 'PREPARING' || this.state === 'COMPAT') && input.build === 'compat') {
      this.appendJournal('compat_dual_write', true, input)
      return { accepted: true, reason: '兼容写入已同步旧账本与设备库' }
    }
    this.appendJournal('legacy_rejected', false, { ...input, detail: `当前状态 ${this.state} 不受理该点击` })
    return { accepted: false, reason: `当前切换状态 ${this.state} 不受理该点击` }
  }

  // ---- 设备存量迁移 -----------------------------------------------------

  beginPreparing(): void {
    if (this.state !== 'LEGACY' && this.state !== 'ROLLED_BACK') {
      throw new Error(`只有 LEGACY/ROLLED_BACK 才能准备新数据库，当前 ${this.state}`)
    }
    // 快照检查点：记录旧账本基线与流水账位置，中断后重试只搬增量。
    const archive = readLegacyArchive(this.browser.localStorage)
    this.snapshotCheckpoint = { seq: this.seq, at: new Date().toISOString() }
    this.browser.indexedDb.putMeta('snapshot-baseline', {
      preparedAt: this.snapshotCheckpoint.at,
      journalSeq: this.snapshotCheckpoint.seq,
      modules: Object.keys(archive).sort(),
    })
    this.setState('PREPARING')
  }

  // 迁移：先全量快照，再回放检查点之后旧账本真实落定的写入。
  // faultOnce 注入第一次迁移的中断点；中断后半成品设备库被丢弃，不发回执。
  runMigration(options: { faultAtSnapshot?: boolean } = {}): MigrationReceipt {
    if (this.state !== 'PREPARING') throw new Error(`迁移只能在 PREPARING 进行，当前 ${this.state}`)
    const checkpoint = this.snapshotCheckpoint
    if (!checkpoint) throw new Error('缺少快照检查点，请先 beginPreparing')
    const attempt = (this.runCount += 1)

    const beforeArchive = readLegacyArchive(this.browser.localStorage)
    const beforeChecksums = moduleChecksums(beforeArchive)

    if (options.faultAtSnapshot) {
      this.browser.indexedDb.injectFault(() => new Error('设备写入中断：模拟第一次迁移失败'))
    }
    try {
      for (const moduleKey of Object.keys(beforeArchive).sort()) {
        this.browser.indexedDb.bulkPut(moduleKey, beforeArchive[moduleKey])
      }
    } catch (error) {
      // 中断：丢弃半成品，保留旧账本与流水账，不发回执，测量员不能接续。
      this.browser.indexedDb.injectFault(null)
      this.browser.indexedDb.drop()
      this.appendJournal('migration_snapshot', false, {
        build: 'compat',
        detail: `第 ${attempt} 次迁移中断：${(error as Error).message}；半成品设备库已丢弃`,
      })
      throw error
    }
    this.browser.indexedDb.injectFault(null)
    this.appendJournal('migration_snapshot', true, {
      build: 'compat',
      detail: `第 ${attempt} 次迁移：全量快照 ${beforeChecksums.length} 个模块完成`,
    })

    // 增量回放：检查点之后、旧账本真实受理且未被拒绝的写入。
    const replayed = this.replayIncremental(checkpoint.seq, beforeArchive)

    const afterArchive = this.browser.indexedDb.readAll()
    const afterChecksums = moduleChecksums(afterArchive)
    this.verifyChecksums(beforeChecksums, afterChecksums)

    const settled = this.journals
      .filter((entry) => entry.accepted && entry.businessNo !== '-')
      .map((entry) => entry.businessNo)
    const settledBusinessNos = [...new Set(settled)].sort()

    const receipt: MigrationReceipt = {
      receiptId: `RCP-${String(attempt).padStart(2, '0')}-${Date.now().toString(36)}`,
      migrationAttempt: attempt,
      stateAtIssue: 'COMPAT',
      issuedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      interrupted: false,
      modules: Object.keys(beforeArchive).sort(),
      seedlingCount: beforeArchive.seedling?.length ?? 0,
      growthReadingCount: beforeArchive.growth?.length ?? 0,
      beforeChecksums,
      afterChecksums,
      journalSeqFrom: checkpoint.seq + 1,
      journalSeqTo: this.seq,
      settledBusinessNos,
      growthTodoSynced: false,
    }
    this.browser.localStorage.setItem(SWITCH_RECEIPT_KEY, JSON.stringify(receipt))
    this.browser.indexedDb.putMeta('migration-receipt', receipt)
    this.setState('COMPAT')
    const synced = this.syncGrowthTodos(receipt)
    return synced
  }

  private replayIncremental(checkpointSeq: number, beforeArchive: Record<string, EntryRow[]>): JournalEntry[] {
    const delta = this.journals.filter(
      (entry) =>
        entry.seq > checkpointSeq &&
        entry.accepted &&
        (entry.kind === 'legacy_write' || entry.kind === 'compat_dual_write'),
    )
    const seen = new Set<string>()
    const out: JournalEntry[] = []
    for (const entry of delta) {
      const dedupeKey = `${entry.moduleKey}:${entry.rowId}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      // 以旧账本当前内容为准回放，保证搬移前后原编号/确认状态/历史读数一致。
      const current = beforeArchive[entry.moduleKey]?.find((row) => row.id === entry.rowId)
      if (current) {
        this.browser.indexedDb.upsert(entry.moduleKey, current)
        const logged = this.appendJournal('migration_replay', true, {
          build: 'compat',
          moduleKey: entry.moduleKey,
          rowId: entry.rowId,
          businessNo: entry.businessNo,
          detail: `回放增量写入 ${entry.businessNo}（来源流水 #${entry.seq}）`,
          statusAfter: current.status,
        })
        out.push(logged)
      }
    }
    return out
  }

  private verifyChecksums(
    before: { moduleKey: string; rowCount: number; hash: string }[],
    after: { moduleKey: string; rowCount: number; hash: string }[],
  ): void {
    if (before.length !== after.length) {
      throw new Error('迁移指纹核对失败：模块数量不一致')
    }
    for (const item of before) {
      const target = after.find((row) => row.moduleKey === item.moduleKey)
      if (!target || target.rowCount !== item.rowCount || target.hash !== item.hash) {
        throw new Error(`迁移指纹核对失败：模块 ${item.moduleKey} 搬移前后不一致`)
      }
    }
  }

  getReceipt(): MigrationReceipt | null {
    return this.readJson<MigrationReceipt>(SWITCH_RECEIPT_KEY)
  }

  // 已反馈成功的写入随切换对账：逐笔比对旧账本与设备库的编号、状态、读数指纹，
  // 再按模块做全量指纹比对，把未在流水账中出现的存量（如两笔历史读数）也覆盖进来。
  reconcile(): { ok: boolean; checked: number; mismatches: string[] } {
    const accepted = this.journals.filter(
      (entry) => entry.accepted && entry.kind !== 'rollback_marker' && entry.kind !== 'promotion_marker' && entry.businessNo !== '-',
    )
    const legacy = readLegacyArchive(this.browser.localStorage)
    const device = this.browser.indexedDb.readAll()
    const mismatches: string[] = []
    const checkedKeys = new Set<string>()
    for (const entry of accepted) {
      const key = `${entry.moduleKey}:${entry.rowId}`
      if (checkedKeys.has(key)) continue
      checkedKeys.add(key)
      const legacyRow = legacy[entry.moduleKey]?.find((row) => row.id === entry.rowId)
      const deviceRow = device[entry.moduleKey]?.find((row) => row.id === entry.rowId)
      if (!legacyRow || !deviceRow) {
        mismatches.push(`${entry.businessNo}: 两侧记录缺失（legacy=${Boolean(legacyRow)}, device=${Boolean(deviceRow)}）`)
        continue
      }
      if (rowHash([legacyRow]) !== rowHash([deviceRow])) {
        mismatches.push(`${entry.businessNo}: 编号/状态/历史读数指纹不一致`)
      }
      if (legacyRow.status !== entry.statusAfter && deviceRow.status !== entry.statusAfter) {
        mismatches.push(`${entry.businessNo}: 确认状态与流水账不符`)
      }
    }
    // 模块级全量对账：每个模块的行数与整表指纹必须两侧一致，覆盖全部存量读数。
    for (const moduleKey of new Set([...Object.keys(legacy), ...Object.keys(device)]).values()) {
      const legacyRows = legacy[moduleKey] ?? []
      const deviceRows = device[moduleKey] ?? []
      if (legacyRows.length !== deviceRows.length) {
        mismatches.push(`${moduleKey}: 行数不一致（legacy=${legacyRows.length}, device=${deviceRows.length}）`)
        continue
      }
      if (rowHash(legacyRows) !== rowHash(deviceRows)) {
        mismatches.push(`${moduleKey}: 全量指纹不一致，搬移前后存在漂移`)
      }
    }
    return { ok: mismatches.length === 0, checked: checkedKeys.size, mismatches }
  }

  // ---- 生长记录待办 -----------------------------------------------------

  private syncGrowthTodos(receipt: MigrationReceipt): MigrationReceipt {
    const archive = readLegacyArchive(this.browser.localStorage)
    const items: GrowthTodoItem[] = []
    for (const moduleKey of ['seedling', 'growth']) {
      for (const row of archive[moduleKey] ?? []) {
        const businessNo = String(row[moduleKey === 'seedling' ? '苗木编号' : '登记编号'] ?? `ID-${row.id}`)
        items.push({
          moduleKey,
          rowId: row.id,
          businessNo,
          title: moduleKey === 'seedling' ? `苗木 ${businessNo} 接续办理` : `生长读数 ${businessNo} 接续核对`,
          continuationBlocked: true,
          blockReason: '等待设备存量迁移回执确认',
          migratedAt: receipt.completedAt,
          receiptId: receipt.receiptId,
          continuedAt: null,
        })
      }
    }
    this.browser.localStorage.setItem(GROWTH_TODO_KEY, JSON.stringify(items))
    const updated = { ...receipt, growthTodoSynced: true }
    this.browser.localStorage.setItem(SWITCH_RECEIPT_KEY, JSON.stringify(updated))
    this.browser.indexedDb.putMeta('migration-receipt', updated)
    return updated
  }

  listGrowthTodos(): GrowthTodoItem[] {
    return this.readJson<GrowthTodoItem[]>(GROWTH_TODO_KEY) ?? []
  }

  // 依设备存量迁移回执才能接续：回执缺失/未同步一律拒绝。
  requestContinuation(businessNo: string): { allowed: boolean; reason: string; item?: GrowthTodoItem } {
    const receipt = this.getReceipt()
    const todos = this.listGrowthTodos()
    const item = todos.find((todo) => todo.businessNo === businessNo)
    if (!receipt) return { allowed: false, reason: '迁移回执尚未出具，不能接续' }
    if (!receipt.growthTodoSynced || !item) {
      return { allowed: false, reason: '迁移结果尚未同步到生长记录待办，不能接续' }
    }
    if (this.state === 'PREPARING') return { allowed: false, reason: '设备库仍在准备中，不能接续' }
    if (this.state === 'SWITCHED' && this.browser.tabs.openLegacyTabs().length > 0) {
      return { allowed: false, reason: '仍有旧标签未退出，不能接续' }
    }
    const updated = todos.map((todo) =>
      todo.businessNo === businessNo ? { ...todo, continuationBlocked: false, blockReason: '', continuedAt: new Date().toISOString() } : todo,
    )
    this.browser.localStorage.setItem(GROWTH_TODO_KEY, JSON.stringify(updated))
    return { allowed: true, reason: `回执 ${receipt.receiptId} 已确认，允许接续`, item: updated.find((todo) => todo.businessNo === businessNo) }
  }

  // ---- 回滚与正式化 -----------------------------------------------------

  rollback(reason: string): void {
    if (this.state !== 'COMPAT') throw new Error(`只有 COMPAT 可回滚，当前 ${this.state}`)
    this.appendJournal('rollback_marker', true, { build: 'compat', detail: `环境回滚：${reason}` })
    // 设备库下线但保留，旧入口仍可查询兼容阶段真实落定的写入（通过流水账）。
    this.setState('ROLLED_BACK')
  }

  // 仍跑旧代码的标签全部退出后，才允许新存档成为正式账本。
  promote(): { promoted: boolean; reason: string } {
    if (this.state !== 'COMPAT' && this.state !== 'ROLLED_BACK') {
      return { promoted: false, reason: `当前状态 ${this.state} 不允许正式化` }
    }
    const legacyOpen = this.browser.tabs.openLegacyTabs()
    if (legacyOpen.length > 0) {
      return { promoted: false, reason: `仍有 ${legacyOpen.length} 个旧标签开着，须操作员关闭或重新打开` }
    }
    const receipt = this.getReceipt()
    if (!receipt) return { promoted: false, reason: '缺少迁移回执，不能正式化' }
    const reconcile = this.reconcile()
    if (!reconcile.ok) return { promoted: false, reason: `对账未通过：${reconcile.mismatches.join('；')}` }
    // 正式化瞬间把设备库内容固化为正式账本，并停止旧存档受理。
    const deviceArchive = this.browser.indexedDb.readAll()
    writeLegacyArchive(this.browser.localStorage, deviceArchive)
    this.browser.indexedDb.putMeta('official-ledger', {
      promotedAt: new Date().toISOString(),
      receiptId: receipt.receiptId,
    })
    this.appendJournal('promotion_marker', true, { build: 'compat', detail: 'IndexedDB 新存档成为正式账本' })
    this.setState('SWITCHED')
    return { promoted: true, reason: '新存档已成为正式账本' }
  }

  // 测量员查询某设备当前可否办理、是否要等旧页面退出。
  availability(businessNo: string, build: 'legacy' | 'compat'): AvailabilityResult {
    const openLegacy = this.browser.tabs.openLegacyTabs().length
    const receipt = this.getReceipt()
    const base = {
      businessNo,
      state: this.state,
      ledgerVersion: this.ledgerVersion(),
      openLegacyTabs: openLegacy,
    }
    if (this.state === 'LEGACY' || this.state === 'PREPARING') {
      return {
        ...base,
        processable: build === 'legacy',
        mustWaitForLegacyExit: false,
        continuationAllowed: false,
        basis: build === 'legacy' ? '旧账本（localStorage）' : '兼容视图：迁移未完成，只读旧账本',
        reason: build === 'legacy' ? '旧账本正式有效' : '设备库准备中，兼容标签暂不受理新办理',
      }
    }
    if (this.state === 'COMPAT') {
      return {
        ...base,
        processable: true,
        mustWaitForLegacyExit: openLegacy > 0,
        continuationAllowed: Boolean(receipt?.growthTodoSynced),
        basis: build === 'legacy' ? '旧账本（双写对账中）' : '设备库 IndexedDB（双写对账中）',
        reason:
          openLegacy > 0
            ? `迁移回执已出；仍有 ${openLegacy} 个旧标签，正式化前须等其退出`
            : '迁移回执已出，双写对账中，可办理并可接续',
      }
    }
    if (this.state === 'ROLLED_BACK') {
      return {
        ...base,
        processable: build === 'legacy',
        mustWaitForLegacyExit: false,
        continuationAllowed: false,
        basis: '旧账本（已回滚，兼容阶段落定写入可经流水账查询）',
        reason: build === 'legacy' ? '环境回滚，旧入口恢复办理' : '兼容标签只读，需重新办理迁移',
      }
    }
    return {
      ...base,
      processable: build === 'compat',
      mustWaitForLegacyExit: false,
      continuationAllowed: true,
      basis: '设备库 IndexedDB（正式账本）',
      reason: build === 'compat' ? '新存档正式有效' : '旧代码标签已停用，请关闭或重新打开为兼容版本',
    }
  }

  // 回滚后旧入口查询兼容阶段真实落定的写入；被拒绝的点击不会出现在结果里。
  querySettledWrites(): JournalEntry[] {
    return this.journals.filter(
      (entry) =>
        entry.accepted &&
        (entry.kind === 'legacy_write' || entry.kind === 'compat_dual_write' || entry.kind === 'migration_replay'),
    )
  }

  // 未受理的业务点击（迁移中断属于基础设施故障，不算测量员点击，不在此列）。
  queryRejectedWrites(): JournalEntry[] {
    return this.journals.filter((entry) => !entry.accepted && entry.kind === 'legacy_rejected')
  }
}
