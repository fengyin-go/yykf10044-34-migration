// 端到端演练：把题目描述的迁移故事完整跑一遍并打印可读报告。
// 运行：node --import ./scripts/ts-test-hooks.mjs --experimental-strip-types scripts/migration-demo.ts

import { createBrowserHost } from '../src/migration/browser'
import { SwitchCoordinator } from '../src/migration/switch-coordinator'
import { CompatAppPage, LegacyAppPage, businessNoOf } from '../src/migration/app-pages'
import { G1, G2, N12, N13, seedLegacyDeviceArchive } from '../src/migration/scenario-fixture'
import { rowHash } from '../src/migration/util'
import type { EntryRow } from '../src/data/types'

function line(title: string): void {
  console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 64 - title.length))}`)
}

function printReceipt(receipt: ReturnType<CompatAppPage['receipt']>): void {
  if (!receipt) return
  console.log('设备存量迁移回执：')
  console.log(`  回执编号      ${receipt.receiptId}`)
  console.log(`  迁移尝试      第 ${receipt.migrationAttempt} 次（中断标记 ${receipt.interrupted}）`)
  console.log(`  切换状态      ${receipt.stateAtIssue}`)
  console.log(`  苗木存量      ${receipt.seedlingCount} 株（${receipt.modules.join('、')}）`)
  console.log(`  生长读数      ${receipt.growthReadingCount} 笔`)
  console.log(`  待办已同步    ${receipt.growthTodoSynced}`)
  console.log(`  落定业务编号  ${receipt.settledBusinessNos.join('、') || '（无切换期写入）'}`)
  for (const before of receipt.beforeChecksums) {
    const after = receipt.afterChecksums.find((item) => item.moduleKey === before.moduleKey)!
    const ok = before.rowCount === after.rowCount && before.hash === after.hash
    console.log(`  指纹 ${before.moduleKey.padEnd(9)} 行数 ${String(before.rowCount).padStart(2)}  ${ok ? '一致 ✓' : '不一致 ✗'}  ${before.hash}`)
  }
}

function rowBrief(archive: Record<string, EntryRow[]>, moduleKey: string, no: string): string {
  const row = archive[moduleKey].find((item) => businessNoOf(moduleKey, item) === no)!
  const reading = moduleKey === 'growth' ? ` 株高变化=${row['株高变化']} 胸径变化=${row['胸径变化']}` : ` 株高厘米=${row['株高厘米']}`
  return `id=${row.id} 编号=${no} 状态=${row.status}${reading}`
}

const host = createBrowserHost()
const coordinatorTab = host.openTab('compat')
const coordinator = new SwitchCoordinator(coordinatorTab)

line('0. 旧设备播种（N12、N13 + 两笔生长读数），状态 LEGACY')
const seedTab = host.openTab('legacy')
seedLegacyDeviceArchive(seedTab)
seedTab.close()

line('1. 兼容标签准备新数据库，第一次迁移中断')
const compatTab = host.openTab('compat')
const compat = new CompatAppPage(compatTab.tabId, compatTab, coordinator)
compat.beginPreparing()
console.log('切换状态 ->', coordinator.getState())
try {
  compat.runMigration({ faultAtSnapshot: true })
} catch (error) {
  console.log('迁移中断：', (error as Error).message)
}
console.log('回执是否出具：', compat.receipt() === null ? '否（测量员不能接续）' : '是')
console.log('设备库半成品是否保留：', host.idbHost.exists() ? '是（错误）' : '否，已丢弃 ✓')
console.log('生长记录接续尝试：', compat.requestContinuation(N12).reason)

line('2. 旧标签（不识别迁移）确认 N12 后关闭')
const legacyTab = host.openTab('legacy')
const legacy = new LegacyAppPage(legacyTab.tabId, legacyTab, coordinator)
const n12Outcome = legacy.confirm('seedling', N12, '已确认')
console.log(`旧标签确认 N12：受理=${n12Outcome.accepted}，${n12Outcome.message}`)
console.log('技术员访问 N12 的办理依据：')
console.log('  旧标签：', coordinator.availability(N12, 'legacy').basis)
console.log('  兼容标签：', coordinator.availability(N12, 'compat').basis)
legacyTab.close()
console.log('旧标签已关闭，仍开着的旧标签数：', host.tabs.openLegacyTabs().length)

line('3. 兼容标签确认 N13，并重新办理迁移（第 2 次）')
const n13Outcome = compat.confirm('seedling', N13, '已确认')
console.log(`兼容标签确认 N13：受理=${n13Outcome.accepted}，${n13Outcome.message}`)
const receipt = compat.runMigration()
printReceipt(receipt)

line('4. 从生长记录尝试接续（依回执闸门）')
console.log('未迁移编号的接续：', compat.requestContinuation('NOT-MIGRATED').reason)
const continuation = compat.requestContinuation(N12)
console.log(`N12 接续：allowed=${continuation.allowed}，${continuation.reason}`)

line('5. 随切换对账（两笔成功确认 + 两笔历史读数）')
const reconcile = compat.reconcile()
console.log(`对账结果 ok=${reconcile.ok}，逐笔核对 ${reconcile.checked} 笔，差异：${reconcile.mismatches.join('；') || '无'}`)

line('6. 回退核对：回滚后旧入口可查真实落定写入')
compat.rollback('现场环境回滚到旧版链路')
console.log('切换状态 ->', coordinator.getState())
const settled = [...new Map(coordinator.querySettledWrites().map((entry) => [entry.businessNo, entry])).values()]
console.log('旧入口可查的落定写入：', settled.map((entry) => `${entry.businessNo}(${entry.statusAfter})`).join('、'))
const rolledArchive = JSON.parse(host.storageHost.getItem('nursery-marker:entries')!) as Record<string, EntryRow[]>
for (const no of [N12, N13]) console.log('  苗木', rowBrief(rolledArchive, 'seedling', no))
for (const no of [G1, G2]) console.log('  读数', rowBrief(rolledArchive, 'growth', no))

line('7. 升级核对：重新迁移（第 3 次）并正式化')
compat.beginPreparing()
const receipt3 = compat.runMigration()
console.log(`第 ${receipt3.migrationAttempt} 次迁移完成，对账 ok=${compat.reconcile().ok}`)

// 旧标签未退出时正式化必须被挡住。
const staleLegacy = host.openTab('legacy')
const blocked = compat.promote()
console.log('旧标签仍开着时正式化：', blocked.promoted ? '错误地放行' : `被挡住（${blocked.reason}）`)
staleLegacy.close()

const promoted = compat.promote()
console.log('旧标签全部退出后正式化：', promoted.promoted ? `成功（${promoted.reason}）` : promoted.reason)
console.log('切换状态 ->', coordinator.getState(), '，账本版本 ->', coordinator.ledgerVersion())

line('8. 正式账本核对 + 未受理旧点击不冒充已办')
const staleTab = host.openTab('legacy')
const stalePage = new LegacyAppPage(staleTab.tabId, staleTab, coordinator)
const before = rowBrief(host.idbHost.readAll(), 'seedling', N12)
const staleClick = stalePage.confirm('seedling', N12, '已撤回')
console.log('SWITCHED 后旧代码标签点击：', staleClick.ok ? '错误地受理' : `已拒绝（${staleClick.message}）`)
const after = rowBrief(host.idbHost.readAll(), 'seedling', N12)
console.log('N12 记录未被改动：', before === after ? '是 ✓' : '否 ✗')
for (const no of [N12, N13]) console.log('  正式设备库苗木', rowBrief(host.idbHost.readAll(), 'seedling', no))
for (const no of [G1, G2]) console.log('  正式设备库读数', rowBrief(host.idbHost.readAll(), 'growth', no))
console.log('被拒绝的旧点击流水：', coordinator.queryRejectedWrites().map((entry) => `${entry.businessNo}/${entry.kind}`).join('、'))
console.log('')
