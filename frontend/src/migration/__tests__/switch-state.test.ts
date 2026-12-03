// 多标签一致性：参与兼容的页面共享同一切换状态；一个标签推进状态机，
// 其他已打开的兼容标签经 storage 事件立即跟上。旧标签不登记监听，保持无感知。

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { createBrowserHost } from '../browser'
import { SwitchCoordinator } from '../switch-coordinator'
import { CompatAppPage } from '../app-pages'
import { seedLegacyDeviceArchive, N12 } from '../scenario-fixture'
import { SWITCH_STATE_KEY } from '../constants'

let host: ReturnType<typeof createBrowserHost>

beforeEach(() => {
  host = createBrowserHost()
  const seedTab = host.openTab('legacy')
  seedLegacyDeviceArchive(seedTab)
  seedTab.close()
})

test('兼容标签之间通过 storage 事件共享切换状态', async () => {
  const tabA = host.openTab('compat')
  const tabB = host.openTab('compat')
  const coordA = new SwitchCoordinator(tabA)
  const coordB = new SwitchCoordinator(tabB)

  const seenByB: string[] = []
  coordB.subscribe((state) => seenByB.push(state))

  assert.equal(coordA.getState(), 'LEGACY')
  assert.equal(coordB.getState(), 'LEGACY')

  const pageA = new CompatAppPage(tabA.tabId, tabA, coordA)
  pageA.beginPreparing()
  await Promise.resolve()
  assert.equal(coordB.getState(), 'PREPARING')
  assert.deepEqual(seenByB, ['PREPARING'])

  pageA.runMigration()
  await Promise.resolve()
  assert.equal(coordB.getState(), 'COMPAT')
  assert.equal(coordB.getReceipt()?.receiptId, coordA.getReceipt()?.receiptId)

  // 两端查询 N12 的办理依据一致：不会再出现两个版本的办理依据。
  assert.equal(coordA.availability(N12, 'compat').basis, coordB.availability(N12, 'compat').basis)
  assert.equal(host.storageHost.getItem(SWITCH_STATE_KEY), 'COMPAT')
})

test('旧标签不认识切换状态：同一份存储下其可用性依据始终是旧账本', () => {
  const legacyTab = host.openTab('legacy')
  const compatTab = host.openTab('compat')
  const coordinator = new SwitchCoordinator(compatTab)
  const page = new CompatAppPage(compatTab.tabId, compatTab, coordinator)

  page.beginPreparing()
  page.runMigration()

  // 兼容侧已进入双写对账，旧侧仍按旧账本办理——两边版本依据不同。
  assert.equal(coordinator.availability(N12, 'compat').basis.includes('设备库'), true)
  assert.equal(coordinator.availability(N12, 'legacy').basis.includes('旧账本'), true)
  // 只要旧标签还开着，正式化就被挡住，测量员被告知要等旧页面退出。
  assert.equal(coordinator.availability(N12, 'compat').mustWaitForLegacyExit, true)
  assert.equal(legacyTab.tabs.openLegacyTabs().length, 1)
})
