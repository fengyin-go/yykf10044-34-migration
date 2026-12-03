// 旧设备本地存档装置：两台苗木 N12、N13 与两笔生长读数，
// 按旧账本格式（nursery-marker:entries）播种到 localStorage。
// 装置里的原编号、确认状态、历史读数在整个迁移/回滚/升级过程中必须保持一致。

import type { EntryRow } from '@/data/types'
import { LEDGER_STORAGE_KEY } from './constants'
import type { BrowserLike } from './browser'

export const N12 = 'N12'
export const N13 = 'N13'
export const G1 = 'G-READ-01'
export const G2 = 'G-READ-02'

function seedlingRow(id: number, no: string, height: number): EntryRow {
  return {
    id,
    status: '待确认',
    pending: true,
    abnormal: false,
    苗木编号: no,
    树种名称: '杉木',
    种植日期: '2026-03-12',
    株高厘米: String(height),
    登记编号: no,
    负责人: '测量员甲',
    附注: '旧设备存量',
  }
}

function growthRow(id: number, no: string, date: string, heightDelta: string, diameterDelta: string): EntryRow {
  return {
    id,
    status: '已确认',
    pending: false,
    abnormal: false,
    记录日期: date,
    株高变化: heightDelta,
    胸径变化: diameterDelta,
    冠幅变化: '3.0',
    登记编号: no,
    负责人: '测量员甲',
    附注: '历史读数',
  }
}

export function seedLegacyDeviceArchive(browser: BrowserLike): Record<string, EntryRow[]> {
  const archive: Record<string, EntryRow[]> = {
    seedling: [seedlingRow(12, N12, 82), seedlingRow(13, N13, 76)],
    growth: [
      growthRow(101, G1, '2026-10-01', '4.2', '0.3'),
      growthRow(102, G2, '2026-11-01', '3.6', '0.2'),
    ],
  }
  browser.localStorage.setItem(LEDGER_STORAGE_KEY, JSON.stringify(archive))
  return archive
}

// 关键记录的一致性指纹，供各阶段断言原编号/确认状态/历史读数未漂移。
export function expectedRecordShape() {
  return {
    seedling: {
      [N12]: { id: 12, status_chain: ['待确认', '已确认'], 株高厘米: '82' },
      [N13]: { id: 13, status_chain: ['待确认', '已确认'], 株高厘米: '76' },
    },
    growth: {
      [G1]: { id: 101, 记录日期: '2026-10-01', 株高变化: '4.2', 胸径变化: '0.3', status: '已确认' },
      [G2]: { id: 102, 记录日期: '2026-11-01', 株高变化: '3.6', 胸径变化: '0.2', status: '已确认' },
    },
  }
}
