// 本地存档 -> IndexedDB 设备数据库迁移：统一的存储键、状态名与账本版本。
// 旧版账本把各模块记录存在浏览器 localStorage 的单一存档里；
// 新版设备数据库使用 IndexedDB，迁移期间通过下列键协调多标签切换。

export const LEDGER_STORAGE_KEY = 'nursery-marker:entries'
export const SWITCH_STATE_KEY = 'nursery-marker:switch-state'
export const SWITCH_JOURNAL_KEY = 'nursery-marker:switch-journal'
export const SWITCH_RECEIPT_KEY = 'nursery-marker:migration-receipt'
export const SWITCH_TABS_KEY = 'nursery-marker:tab-registry'
export const GROWTH_TODO_KEY = 'nursery-marker:growth-todo'

export const DEVICE_DB_NAME = 'nursery-marker-device-db'
export const DEVICE_DB_VERSION = 1
export const STORE_ENTRIES = 'entries'
export const STORE_META = 'meta'

// 切换状态机：
// LEGACY     旧账本正式有效，兼容版本只观察不接管
// PREPARING  兼容标签正在准备新数据库，存量迁移进行中，旧标签仍可受理写入
// COMPAT     迁移回执已落定，新旧双写对账，旧入口仍可查真实落定的写入
// ROLLED_BACK 环境回滚，旧入口恢复正式，未受理的旧点击不保留
// SWITCHED   新存档（IndexedDB）成为正式账本，仅在旧标签全部退出后可达
export const SWITCH_STATES = ['LEGACY', 'PREPARING', 'COMPAT', 'ROLLED_BACK', 'SWITCHED'] as const
export type SwitchState = (typeof SWITCH_STATES)[number]

export const LEDGER_VERSION_LEGACY = 'ledger-local-v1'
export const LEDGER_VERSION_DEVICE = 'ledger-device-idb-v1'
