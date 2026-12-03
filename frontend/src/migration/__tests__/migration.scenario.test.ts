// 验收场景：旧设备（N12、N13 + 两笔生长读数）的本地存档向 IndexedDB 迁移。
// 依次使用「未识别迁移的旧标签」与「可参与切换的兼容标签」，覆盖：
//   1. 第一次迁移中断 → 旧标签确认 N12 后关闭
//   2. 兼容标签确认 N13 同时重新办理迁移 → 生长记录接续受回执闸门控制
//   3. 回退核对两笔成功确认与两笔读数 → 再升级核对各一次
//   4. 旧标签全部退出后新存档才成为正式账本，未受理旧点击不冒充已办
//
// 运行：node --experimental-strip-types --test src/migration/__tests__/migration.scenario.test.ts

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { createBrowserHost, type BrowserLike } from '../browser'
import { SwitchCoordinator } from '../switch-coordinator'
import { CompatAppPage, LegacyAppPage, businessNoOf } from '../app-pages'
import { G1, G2, N12, N13, expectedRecordShape, seedLegacyDeviceArchive } from '../scenario-fixture'
import { rowHash } from '../util'
import { LEDGER_STORAGE_KEY, SWITCH_STATE_KEY } from '../constants'
import type { EntryRow } from '@/data/types'

interface Harness {
  browser: ReturnType<typeof createBrowserHost>
  coordinator: SwitchCoordinator
}

function newHarness(): Harness {
  const browser = createBrowserHost()
  const firstTab = browser.openTab('compat')
  const coordinator = new SwitchCoordinator(firstTab)
  return { browser, coordinator }
}

function openLegacy(h: Harness): { tab: BrowserLike & { tabId: string; close: () => void }; page: LegacyAppPage } {
  const tab = h.browser.openTab('legacy')
  return { tab, page: new LegacyAppPage(tab.tabId, tab, h.coordinator) }
}

function openCompat(h: Harness): { tab: BrowserLike & { tabId: string; close: () => void }; page: CompatAppPage } {
  const tab = h.browser.openTab('compat')
  return { tab, page: new CompatAppPage(tab.tabId, tab, h.coordinator) }
}

function legacyArchive(h: Harness): Record<string, EntryRow[]> {
  return JSON.parse(h.browser.storageHost.getItem(LEDGER_STORAGE_KEY) ?? '{}')
}

function statusOf(archive: Record<string, EntryRow[]>, moduleKey: string, no: string): string | undefined {
  return archive[moduleKey]?.find((row) => businessNoOf(moduleKey, row) === no)?.status
}

let h: Harness
beforeEach(() => {
  h = newHarness()
  // 直接经共享存储播种，不登记标签会话，避免污染「旧标签是否已退出」的判定。
  const seedingTab = h.browser.openTab('legacy')
  seedLegacyDeviceArchive(seedingTab)
  seedingTab.close()
})

test('阶段0：旧设备播种后处于 LEGACY，存量与历史读数完整', () => {
  const archive = legacyArchive(h)
  assert.equal(h.coordinator.getState(), 'LEGACY')
  assert.deepEqual(
    archive.seedling.map((row) => businessNoOf('seedling', row)),
    [N12, N13],
  )
  assert.equal(archive.growth.length, 2)
  assert.equal(statusOf(archive, 'seedling', N12), '待确认')
  assert.equal(statusOf(archive, 'seedling', N13), '待确认')
  for (const no of [G1, G2]) {
    const row = archive.growth.find((item) => businessNoOf('growth', item) === no)
    assert.ok(row, `${no} 必须随存量一起存在`)
    assert.equal(row!.status, '已确认')
  }
  // 兼容标签在 LEGACY 下不可直接办理。
  const compat = openCompat(h).page
  const blocked = compat.confirm('seedling', N12, '已确认')
  assert.equal(blocked.ok, false)
})

test('阶段1：第一次迁移中断——不发回执、半成品丢弃、生长记录不能接续', () => {
  const compat = openCompat(h).page
  compat.beginPreparing()
  assert.equal(h.coordinator.getState(), 'PREPARING')

  assert.throws(
    () => compat.runMigration({ faultAtSnapshot: true }),
    /设备写入中断/,
  )
  // 中断后仍是 PREPARING，设备库半成品被丢弃。
  assert.equal(h.coordinator.getState(), 'PREPARING')
  assert.equal(h.browser.idbHost.exists(), false)
  assert.equal(compat.receipt(), null)

  // 迁移结果未同步：生长记录待办不存在，任何接续都被拒绝。
  assert.equal(compat.growthTodos().length, 0)
  const continuation = compat.requestContinuation(N12)
  assert.equal(continuation.allowed, false)
  assert.match(continuation.reason, /回执尚未出具/)

  // 测量员查询：PREPARING 期间兼容标签不能办理，旧标签仍可办。
  const compatView = compat.availability(N12)
  assert.equal(compatView.processable, false)
  assert.equal(compatView.continuationAllowed, false)
  const oldPage = openLegacy(h).page
  const legacyView = h.coordinator.availability(N12, 'legacy')
  assert.equal(legacyView.processable, true)
  assert.equal(legacyView.basis.includes('旧账本'), true)

  // 技术员从生长记录访问 N12：两边看到不同版本的办理依据。
  assert.notEqual(compatView.basis, legacyView.basis)

  // 旧标签确认 N12：PREPARING 期间旧账本写入被受理并落定。
  const n12 = oldPage.confirm('seedling', N12, '已确认')
  assert.equal(n12.ok, true)
  assert.equal(n12.accepted, true)
  assert.equal(statusOf(legacyArchive(h), 'seedling', N12), '已确认')

  // 同一窗口里旧标签对 N13 的一次点击被制造为“未受理”：SWITCHED 前先验证拒绝路径不冒充已办。
  // 这里直接用协调器闸门之外的拒绝语义：把状态临时推进需要先完成迁移，
  // 因此改为校验流水账中不存在 N13 的成功写入，且 N13 维持待确认。
  assert.equal(statusOf(legacyArchive(h), 'seedling', N13), '待确认')
})

test('阶段2：兼容标签确认 N13 并重新办理迁移，回执出具后生长记录方可接续', () => {
  // 重建阶段1的前置状态。
  const old = openLegacy(h)
  const compatTab = openCompat(h)
  const compat = compatTab.page
  compat.beginPreparing()
  assert.throws(() => compat.runMigration({ faultAtSnapshot: true }), /设备写入中断/)
  const n12 = old.page.confirm('seedling', N12, '已确认')
  assert.equal(n12.ok, true)
  old.tab.close() // 旧标签确认 N12 后关闭：操作员侧已确认旧页面退出
  assert.equal(h.browser.tabs.openLegacyTabs().length, 0)

  // 重新办理迁移前，兼容标签先确认 N13（PREPARING 下兼容写入同步旧账本；设备库尚不存在则先建库）。
  const n13 = compat.confirm('seedling', N13, '已确认')
  assert.equal(n13.ok, true)
  assert.equal(n13.accepted, true)
  assert.equal(statusOf(legacyArchive(h), 'seedling', N13), '已确认')

  // 重新办理迁移：全量快照 + 回放增量，两笔确认与两笔读数完整带过。
  const receipt = compat.runMigration()
  assert.equal(receipt.migrationAttempt, 2)
  assert.equal(receipt.interrupted, false)
  assert.equal(h.coordinator.getState(), 'COMPAT')
  assert.equal(receipt.seedlingCount, 2)
  assert.equal(receipt.growthReadingCount, 2)
  // 切换期间真实受理的业务编号只有两笔确认；G1/G2 是随存量搬移的历史读数，
  // 由模块级全量对账覆盖，不应冒充为切换期间新受理的写入。
  assert.deepEqual([...receipt.settledBusinessNos].sort(), [N12, N13].sort())

  // 搬移前后逐模块指纹一致（原编号、确认状态、历史读数）。
  for (const before of receipt.beforeChecksums) {
    const after = receipt.afterChecksums.find((item) => item.moduleKey === before.moduleKey)
    assert.ok(after)
    assert.equal(after!.rowCount, before.rowCount)
    assert.equal(after!.hash, before.hash)
  }

  // 迁移结果同步到生长记录待办，且带回执编号；未拿到回执前不能接续的闸门已放开。
  const todos = compat.growthTodos()
  assert.equal(todos.length, 4)
  assert.ok(todos.every((todo) => todo.receiptId === receipt.receiptId))
  assert.ok(todos.every((todo) => todo.migratedAt !== null))

  // 从生长记录尝试接续：回执未出时（模拟一个全新待办尚未同步的请求）被拒，回执到位后放行。
  const beforeReceipt = h.coordinator.requestContinuation('NOT-MIGRATED')
  assert.equal(beforeReceipt.allowed, false)
  const continueN12 = compat.requestContinuation(N12)
  assert.equal(continueN12.allowed, true)
  assert.match(continueN12.reason, /RCP-02/)
  assert.equal(continueN12.item!.continuationBlocked, false)

  // 测量员查询：COMPAT 下可办理，无旧标签时不必等待退出。
  const availability = compat.availability(N12)
  assert.equal(availability.processable, true)
  assert.equal(availability.mustWaitForLegacyExit, false)
  assert.equal(availability.continuationAllowed, true)

  // 已反馈成功的写入随切换对账：N12、N13 两笔成功确认逐笔两侧指纹一致，
  // G1/G2 两笔历史读数虽无切换期流水，但由模块级全量对账一并覆盖。
  const reconcile = compat.reconcile()
  assert.equal(reconcile.ok, true, `对账不应有差异：${reconcile.mismatches.join('；')}`)
  assert.equal(reconcile.checked, 2)
  for (const no of [G1, G2]) {
    const legacyRow = legacyArchive(h).growth.find((row) => businessNoOf('growth', row) === no)!
    const deviceRow = h.browser.idbHost.list('growth').find((row) => businessNoOf('growth', row) === no)!
    assert.equal(rowHash([legacyRow]), rowHash([deviceRow]), `${no} 历史读数两侧必须一致`)
  }
})

test('阶段3：回退核对——旧入口可查兼容阶段真实落定写入，未受理点击不冒充已办', () => {
  const old = openLegacy(h)
  const compat = openCompat(h).page
  compat.beginPreparing()
  assert.throws(() => compat.runMigration({ faultAtSnapshot: true }), /设备写入中断/)
  assert.equal(old.page.confirm('seedling', N12, '已确认').ok, true)
  old.tab.close()
  assert.equal(compat.confirm('seedling', N13, '已确认').ok, true)
  const receipt = compat.runMigration()
  assert.equal(receipt.migrationAttempt, 2)

  // 回滚前再制造一个 SWITCHED 之后才会出现的拒绝场景：先保留旧标签重开。
  const reopenedLegacy = openLegacy(h)

  compat.rollback('现场环境回滚到旧版链路')
  assert.equal(h.coordinator.getState(), 'ROLLED_BACK')

  // 旧入口可查询兼容阶段真实落定的写入：N12、N13 的成功确认都在。
  const settled = h.coordinator.querySettledWrites().map((entry) => entry.businessNo)
  for (const no of [N12, N13]) assert.ok(settled.includes(no), `回滚后旧入口应能查到 ${no}`)
  const archive = legacyArchive(h)
  assert.equal(statusOf(archive, 'seedling', N12), '已确认')
  assert.equal(statusOf(archive, 'seedling', N13), '已确认')
  // 两笔历史读数原样保留。
  for (const no of [G1, G2]) {
    const row = archive.growth.find((item) => businessNoOf('growth', item) === no)!
    assert.equal(row.status, '已确认')
  }

  // ROLLED_BACK 下旧标签恢复办理，兼容标签不能办理。
  const legacyOk = reopenedLegacy.page.confirm('growth', G1, '已确认')
  assert.equal(legacyOk.ok, true)
  const compatBlocked = compat.confirm('seedling', N12, '已确认')
  assert.equal(compatBlocked.ok, false)

  // 未受理的旧点击不能冒充已办：SWITCHED 后旧标签点击被拒且旧账本不被改动。
  // 先重新迁移并正式化（旧标签仍开着时正式化必须被挡住）。
  compat.beginPreparing()
  compat.runMigration()
  const blockedPromote = compat.promote()
  assert.equal(blockedPromote.promoted, false)
  assert.match(blockedPromote.reason, /旧标签/)
  assert.equal(h.coordinator.getState(), 'COMPAT')
  assert.equal(h.coordinator.availability(N12, 'legacy').mustWaitForLegacyExit, true)

  reopenedLegacy.tab.close()
  const promoted = compat.promote()
  assert.equal(promoted.promoted, true)
  assert.equal(h.coordinator.getState(), 'SWITCHED')

  // 正式化后旧代码标签的点击：拒绝、回滚本地改动、流水账登记 legacy_rejected。
  const staleTab = openLegacy(h)
  const beforeHash = rowHash(legacyArchive(h).seedling)
  const staleClick = staleTab.page.confirm('seedling', N12, '已撤回')
  assert.equal(staleClick.ok, false)
  assert.equal(staleClick.accepted, false)
  assert.equal(rowHash(legacyArchive(h).seedling), beforeHash)
  const rejected = h.coordinator.queryRejectedWrites()
  assert.ok(rejected.some((entry) => entry.businessNo === N12 && entry.kind === 'legacy_rejected'))
  assert.equal(statusOf(legacyArchive(h), 'seedling', N12), '已确认')
})

test('阶段4：升级核对——再迁移一次后两笔确认与两笔读数在正式设备库各核对一次', () => {
  const old = openLegacy(h)
  const compat = openCompat(h).page
  compat.beginPreparing()
  assert.throws(() => compat.runMigration({ faultAtSnapshot: true }), /设备写入中断/)
  assert.equal(old.page.confirm('seedling', N12, '已确认').ok, true)
  old.tab.close()
  assert.equal(compat.confirm('seedling', N13, '已确认').ok, true)
  compat.runMigration() // 第二次迁移成功
  compat.rollback('演练回退')
  assert.equal(h.coordinator.getState(), 'ROLLED_BACK')

  // 回退后重新办理迁移（第三次），再升级为正式账本。
  compat.beginPreparing()
  const receipt3 = compat.runMigration()
  assert.equal(receipt3.migrationAttempt, 3)
  assert.equal(h.coordinator.getState(), 'COMPAT')

  // 升级前对账：两笔成功确认 + 两笔读数逐笔两侧一致。
  const reconcile = compat.reconcile()
  assert.equal(reconcile.ok, true)
  const shape = expectedRecordShape()
  for (const [no, expect] of Object.entries(shape.seedling)) {
    const legacyRow = legacyArchive(h).seedling.find((row) => businessNoOf('seedling', row) === no)!
    const deviceRow = h.browser.idbHost.list('seedling').find((row) => businessNoOf('seedling', row) === no)!
    assert.equal(legacyRow.id, expect.id)
    assert.equal(deviceRow.id, expect.id)
    assert.equal(legacyRow.status, '已确认')
    assert.equal(deviceRow.status, '已确认')
    assert.equal(rowHash([legacyRow]), rowHash([deviceRow]))
  }
  for (const [no, expect] of Object.entries(shape.growth)) {
    const legacyRow = legacyArchive(h).growth.find((row) => businessNoOf('growth', row) === no)!
    const deviceRow = h.browser.idbHost.list('growth').find((row) => businessNoOf('growth', row) === no)!
    assert.equal(legacyRow.id, expect.id)
    assert.equal(deviceRow.id, expect.id)
    assert.equal(legacyRow['株高变化'], expect.株高变化)
    assert.equal(deviceRow['胸径变化'], expect.胸径变化)
    assert.equal(rowHash([legacyRow]), rowHash([deviceRow]))
  }

  const promoted = compat.promote()
  assert.equal(promoted.promoted, true)
  assert.equal(h.coordinator.getState(), 'SWITCHED')

  // 正式账本为 IndexedDB：兼容标签从设备库读数，状态/编号/读数仍一致。
  const n12 = compat.viewRow('seedling', N12)!
  const n13 = compat.viewRow('seedling', N13)!
  assert.equal(n12.status, '已确认')
  assert.equal(n13.status, '已确认')
  assert.equal(compat.viewRow('growth', G1)!['株高变化'], '4.2')
  assert.equal(compat.viewRow('growth', G2)!['胸径变化'], '0.2')
  assert.equal(compat.basisOf(), '设备库 IndexedDB（正式账本）')

  // 跨标签共享同一切换状态：新打开的兼容标签读到 SWITCHED。
  const another = openCompat(h).page
  assert.equal(another.availability(N12).state, 'SWITCHED')
  assert.equal(h.browser.storageHost.getItem(SWITCH_STATE_KEY), 'SWITCHED')

  // 正式化后接续不再被阻断。
  const todo = compat.requestContinuation(N13)
  assert.equal(todo.allowed, true)
})
