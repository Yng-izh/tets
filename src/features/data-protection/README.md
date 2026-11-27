# F15 data-protection（备份 / 恢复点 / 恢复 / 数据保护状态）

逻辑模块：目录 + 公开 `index.ts`。**包住已有的** `services/chat/protection/**` 与 `services/chat/backup.ts`，
不重写快照与恢复逻辑（那些已过 DP-1/DP-2/P3-f/P3-i 验收）。

三条不可退让的约束（DS09 / B24）：

1. **不拥有第二份可编辑主库**：端口里**没有任何写现场数据的方法** —— 目录端口只有 `list`/`preview`，
   恢复只能经一个原子入口 `restore`（内部 staging → 校验 → 单事务提交）；
2. **状态必须如实**：「已保存」「已备份」「用户已存外部副本」是三件不同的事，各由独立证据端口给出；
   拿不到证据就是 `unknown`（`TruthState` 三态），既不是 `yes` 也不是 `no`；
3. **伪造成功必须被拒**：`backupNow` 只有**回读到**「新增了一代 + 它是 `committed` + 逐对象校验通过」才算成功；
   恢复端口返回 `ok:true` 却缺计数一律判失败。

## owner（负责人）

W8-10。改动必须同步 `tests/unit/w8-10-feat-ops-protection.test.mjs` §2/§3 与「不拥有第二份可编辑主库」源码级断言。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 入口 | 说明 |
|---|---|---|
| 立刻备份 | `backupNow({guard, catalog})` | 守卫内 capture → 对账 → commit；成功要回读到**新增且校验通过**的一代 |
| 列出恢复点 | `listRecoveryPoints({catalog})` | 逐对象校验后统计 `verified`；目录读不到 → `reason: 'unreadable'`（不返回空列表） |
| 查看恢复点 | `inspectRecoveryPoint(id, {catalog, ...})` | 分四种原因：`not-found` / `not-committed` / `invalid` / `unreadable`；`diff` 无现场视图时为 `null` |
| 恢复 | `restoreRecoveryPoint(id, {port, catalog, ...})` | 只走原子 `restore`；结果必须带计数，否则 `inconsistent-result` |
| 保护状态 | `getProtectionStatus({catalog, now, saved, externalCopy?})` | 三个维度各自读证据，互不顶替；`asOf` 由注入 `now` 给出 |
| 类型 | `TruthState` / `RecoveryPointRow` / `RecoveryPointPreview` / `BackupOutcome` / `RecoveryPointListResult` / `RecoveryPointInspectResult` / `RestoreOutcome` / `ProtectionStatus` / `StatusDimension` / 各端口 | 端口与 DTO |

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| 现场数据（会话树 / 消息 / 原件） | 主库与 `attachments` / `history` 各自的端口 | **只读、且只经恢复端口整体替换**；本层没有写一条会话的能力 |
| **恢复点目录**（代 / `state` / 逐对象 sha256 / 计数） | `services/chat/protection/**`（生产 = `openRestoreRuntime()` 的 `list`/`preview`） | 只读经 `RecoveryPointCatalog`；本层不 setProtected、不改快照库 |
| 「已保存」证据（最后一次确认落盘时间） | 存储写入方（`SavedEvidencePort`） | 只读；拿不到 = `unknown` |
| 「用户已另存外部副本」 | 用户确认 / 导出落地的事实（`ExternalCopyPort`） | 只读；本层不推断、不因为「有恢复点」就说已另存 |
| 备份 / 恢复结论（`BackupOutcome` / `RestoreOutcome`） | **本模块** | 本层唯一产出物，纯派生、不落库 |

生产装配见 `index.ts` 头注释里的装配示例（`openRestoreRuntime` + `createPreRestoreSnapshotGuard`）。

## 依赖白名单

- 本目录内文件（`types.ts` ← `backup.ts` / `points.ts` / `status.ts` ← `index.ts`）。
- **零**外部 import：不 import `services/chat/db.ts`、`store.ts`、`protection/*`、`backup.ts` 的实现，
  也不 import `idb` / `@capacitor/*` / `src/app/**` —— 快照与恢复能力一律经端口注入。

禁止（有源码级断言）：本目录出现 `db` / `store` / `idb` 直连，或出现第二个可写主库的入口。

## 测试映射

`tests/unit/w8-10-feat-ops-protection.test.mjs` §2/§3：

- `listRecoveryPoints`：校验数如实统计；目录读不到**不许**返回空列表冒充「没有恢复点」；
- `inspect`：找到 / 找不到 / 未提交 / 校验不过各有明确原因；
- `restore`：成功带计数；失败带 `phase`/`code`；恢复点不存在时连端口都不调；
- `getProtectionStatus`：三态互不顶替（有恢复点 ≠ 已保存 ≠ 已另存）；
- `backupNow`：守卫 resolve 但目录没多一代 → 失败；新增的一代未通过校验 → 失败；只有校验通过才报成功；
- 负向对照：把「校验通过才标 committed」改成「守卫返回即成功」，同一断言立刻变红；
- `restore` 端口返回 `ok:true` 却缺计数 → 判失败（伪造成功）；
- 结构断言：本目录不拥有第二份可编辑主库（没有 db/store/idb 直连）。
