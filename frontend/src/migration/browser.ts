// 浏览器环境模拟：localStorage（带跨标签 storage 事件）、IndexedDB（内存版）
// 与标签会话登记。生产环境用真浏览器对象，测试环境用同一接口注入，
// 这样切换协调逻辑只依赖标准存储语义，不依赖测试桩。

import {
  DEVICE_DB_NAME,
  DEVICE_DB_VERSION,
  STORE_ENTRIES,
  STORE_META,
  SWITCH_TABS_KEY,
} from './constants'
import type { EntryRow } from '@/data/types'
import type { TabSession } from './types'

export type StorageListener = (event: { key: string | null; newValue: string | null; oldValue: string | null }) => void

// 一个手机上的所有标签共享同一份 LocalStorageHost。
export class LocalStorageHost {
  private data = new Map<string, string>()
  private listeners = new Map<string, Set<StorageListener>>()

  getItem(key: string): string | null {
    return this.data.has(key) ? this.data.get(key)! : null
  }

  setItem(key: string, value: string): void {
    const oldValue = this.getItem(key)
    this.data.set(key, value)
    this.dispatch(key, oldValue, value)
  }

  removeItem(key: string): void {
    const oldValue = this.getItem(key)
    this.data.delete(key)
    this.dispatch(key, oldValue, null)
  }

  subscribe(listener: StorageListener): () => void {
    const id = `l${Math.random().toString(36).slice(2)}`
    this.listeners.set(id, new Set([listener]))
    return () => {
      this.listeners.delete(id)
    }
  }

  // 真实浏览器里 storage 事件只发给“其他”标签，发起标签自己不触发。
  private dispatch(key: string | null, oldValue: string | null, newValue: string | null): void {
    for (const set of this.listeners.values()) {
      for (const listener of set) listener({ key, oldValue, newValue })
    }
  }

  snapshot(): Map<string, string> {
    return new Map(this.data)
  }
}

// 每个标签拿到的 localStorage 视图，写入通过共享 host 广播。
export class WindowLocalStorage {
  private readonly host: LocalStorageHost

  constructor(host: LocalStorageHost) {
    this.host = host
  }

  getItem(key: string): string | null {
    return this.host.getItem(key)
  }

  setItem(key: string, value: string): void {
    this.host.setItem(key, value)
  }

  removeItem(key: string): void {
    this.host.removeItem(key)
  }

  // 订阅其他标签触发的 storage 事件（发起标签自身不收到，与浏览器语义一致）。
  subscribe(listener: StorageListener): () => void {
    return this.host.subscribe(listener)
  }
}

// 内存版 IndexedDB：按 objectStore 存键值，keyPath 为 id（条目）或 key（元数据）。
export interface DeviceDatabase {
  name: string
  version: number
  entries: Map<string, EntryRow[]>
  meta: Map<string, unknown>
}

export class IndexedDbHost {
  readonly databases = new Map<string, DeviceDatabase>()
  private fault: (() => Error | null) | null = null

  // 故障注入：迁移过程中调用时返回错误，模拟第一次迁移中断。
  injectFault(rule: (() => Error | null) | null): void {
    this.fault = rule
  }

  private triggerFault(op: string): void {
    if (this.fault) {
      const error = this.fault()
      if (error) {
        error.message = `[${op}] ${error.message}`
        throw error
      }
    }
  }

  open(): DeviceDatabase {
    let db = this.databases.get(DEVICE_DB_NAME)
    if (!db) {
      db = { name: DEVICE_DB_NAME, version: DEVICE_DB_VERSION, entries: new Map(), meta: new Map() }
      this.databases.set(DEVICE_DB_NAME, db)
    }
    return db
  }

  exists(): boolean {
    return this.databases.has(DEVICE_DB_NAME)
  }

  // 迁移中断后丢弃半成品数据库，保证失败不留半截正式数据。
  drop(): void {
    this.databases.delete(DEVICE_DB_NAME)
  }

  bulkPut(moduleKey: string, rows: EntryRow[]): void {
    this.triggerFault('idb.bulkPut')
    const db = this.open()
    db.entries.set(moduleKey, rows.map((row) => JSON.parse(JSON.stringify(row))))
  }

  putMeta(key: string, value: unknown): void {
    this.triggerFault('idb.putMeta')
    this.open().meta.set(key, JSON.parse(JSON.stringify(value)))
  }

  readAll(): Record<string, EntryRow[]> {
    const db = this.open()
    const out: Record<string, EntryRow[]> = {}
    for (const [key, rows] of db.entries) out[key] = JSON.parse(JSON.stringify(rows))
    return out
  }

  list(moduleKey: string): EntryRow[] {
    const db = this.open()
    const rows = db.entries.get(moduleKey) ?? []
    return JSON.parse(JSON.stringify(rows))
  }

  upsert(moduleKey: string, row: EntryRow): void {
    this.triggerFault('idb.upsert')
    const db = this.open()
    const rows = db.entries.get(moduleKey) ?? []
    const index = rows.findIndex((item) => item.id === row.id)
    const copy = JSON.parse(JSON.stringify(row))
    if (index >= 0) rows[index] = copy
    else rows.push(copy)
    db.entries.set(moduleKey, rows)
  }

  meta<T>(key: string): T | undefined {
    const value = this.open().meta.get(key)
    return value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as T)
  }
}

// 标签会话登记：兼容版本据此判断是否还有只认识旧账本的标签开着。
export class TabRegistry {
  private readonly host: LocalStorageHost

  constructor(host: LocalStorageHost) {
    this.host = host
  }

  register(build: 'legacy' | 'compat'): string {
    const tabId = `tab-${build}-${Math.random().toString(36).slice(2, 8)}`
    const sessions = this.read()
    sessions.push({ tabId, build, openedAt: new Date().toISOString(), closed: false })
    this.write(sessions)
    return tabId
  }

  close(tabId: string): void {
    const sessions = this.read().map((session) =>
      session.tabId === tabId ? { ...session, closed: true } : session,
    )
    this.write(sessions)
  }

  openLegacyTabs(): TabSession[] {
    return this.read().filter((session) => session.build === 'legacy' && !session.closed)
  }

  openCompatTabs(): TabSession[] {
    return this.read().filter((session) => session.build === 'compat' && !session.closed)
  }

  private read(): TabSession[] {
    const raw = this.host.getItem(SWITCH_TABS_KEY)
    if (!raw) return []
    try {
      return JSON.parse(raw) as TabSession[]
    } catch {
      return []
    }
  }

  private write(sessions: TabSession[]): void {
    this.host.setItem(SWITCH_TABS_KEY, JSON.stringify(sessions))
  }
}

export interface BrowserLike {
  localStorage: WindowLocalStorage
  indexedDb: IndexedDbHost
  tabs: TabRegistry
}

export function createBrowserHost(): {
  storageHost: LocalStorageHost
  idbHost: IndexedDbHost
  tabs: TabRegistry
  openTab: (build: 'legacy' | 'compat') => BrowserLike & { tabId: string; close: () => void }
} {
  const storageHost = new LocalStorageHost()
  const idbHost = new IndexedDbHost()
  const registry = new TabRegistry(storageHost)

  return {
    storageHost,
    idbHost,
    tabs: registry,
    openTab(build) {
      const tabId = registry.register(build)
      return {
        tabId,
        localStorage: new WindowLocalStorage(storageHost),
        indexedDb: idbHost,
        tabs: registry,
        close() {
          registry.close(tabId)
        },
      }
    },
  }
}
