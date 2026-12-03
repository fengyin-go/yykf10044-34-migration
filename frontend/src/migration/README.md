# 本地存档 → IndexedDB 迁移子系统

旧版账本把 20 个模块的记录存在浏览器 `localStorage` 的 `nursery-marker:entries`
单一存档里。上线新版设备数据库（IndexedDB）前，本子系统负责把存量苗木与观测完整
搬过去，并在多标签并存的现场保证切换安全。

## 切换状态机

所有参与兼容的标签共享同一份切换状态（`nursery-marker:switch-state`，经
`storage` 事件跨标签广播）：

| 状态 | 含义 | 旧标签写入 | 兼容标签写入 |
| --- | --- | --- | --- |
| `LEGACY` | 旧账本正式有效 | 受理 | 不直接办理 |
| `PREPARING` | 兼容标签准备设备库、迁移进行中 | 受理并记流水 | 双写 |
| `COMPAT` | 回执已出，双写对账中 | 受理（旧账本侧） | 双写 |
| `ROLLED_BACK` | 环境回滚，旧入口恢复正式 | 受理 | 只读 |
| `SWITCHED` | IndexedDB 成为正式账本 | **拒绝**，须关闭/重开 | 以设备库为准 |

状态只能按 `LEGACY → PREPARING → COMPAT → SWITCHED` 推进，`COMPAT` 可回滚到
`ROLLED_BACK`，回滚后可重新 `beginPreparing()` 再办一次迁移。

## 关键保证

- **存量完整带过**：迁移先全量快照，再回放快照检查点之后旧账本真实受理的增量；
  回执携带搬移前后逐模块行数与 FNV-1a 指纹，必须逐项一致才出具。
- **中断安全**：第一次迁移故障时半成品设备库直接丢弃，不发回执；测量员在拿到回执前
  从生长记录的任何接续都被闸门拒绝。
- **回执驱动接续**：`MigrationReceipt` 落 localStorage 与设备库 meta，迁移结果同步到
  生长记录待办（`nursery-marker:growth-todo`），`requestContinuation` 同时校验回执、
  待办同步状态与旧标签退出情况。
- **随切换对账**：`reconcile()` 先逐笔核对成功写入的编号/状态/读数指纹，再做模块级
  全量指纹比对，把没有切换期流水的历史读数也覆盖进来。
- **旧标签闸门**：`SWITCHED` 后旧代码标签的点击被拒绝，且本地改动回滚、流水登记
  `legacy_rejected`，未受理点击不会冒充已办；正式化要求旧标签全部退出。
- **回滚可查**：`ROLLED_BACK` 后旧入口可经流水账查询兼容阶段真实落定的写入。

## 目录

```text
src/migration/
├── constants.ts              存储键、状态名、账本版本号
├── types.ts                  回执、流水账、待办、可用性查询的类型
├── browser.ts                假 localStorage（含跨标签事件）/ 内存 IndexedDB / 标签登记
├── util.ts                   稳定序列化、FNV-1a 指纹、旧账本读写
├── switch-coordinator.ts     状态机、迁移/回执、双写闸门、对账、回滚、正式化
├── app-pages.ts              LegacyAppPage（不识别迁移）与 CompatAppPage（参与切换）
├── scenario-fixture.ts       旧设备装置：N12、N13 与两笔生长读数
└── __tests__/
    ├── migration.scenario.test.ts  题目四阶段验收场景
    └── switch-state.test.ts        多标签状态同步与办理依据分歧
```

## 运行

```bash
npm run test:migration   # Node 内置测试运行器 + 类型剥离，7 个用例
npm run demo:migration   # 可读的端到端演练，打印回执与各阶段核对结果
npm run typecheck        # vue-tsc
npm run build            # 生产构建
```

测试不依赖浏览器：`browser.ts` 用与标准存储同构的内存实现模拟手机上的多标签环境，
生产接入真实 IndexedDB 时只需让真实实现满足 `BrowserLike` 接口。
