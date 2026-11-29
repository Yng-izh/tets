# @jingluo/contracts

跨端**零依赖**契约包：文件、存储、备份、迁移的端口（Port）与 DTO 唯一真源。

## 为什么存在

`apps/mobile` 与根 `src/`（Web/Capacitor）共用同一套领域代码。在 Phase 1 之前，这些端口散落在
`src/services/platform/`、`src/services/chat/storage/migration/` 等处，被两端用 240+ 处相对路径
`../../../../src/...` 穿透引用 —— 边界只写在文档里，没有任何机制拦得住下一处越界。

本包把这些契约收敛到**一个物理位置**，并配一条门禁（`scripts/check-mono-boundaries.mjs` 的
`MONO-CONTRACTS-ZERO`）保证它不会演变成第二个 `shared` 垃圾桶。

## 硬约束（门禁强制，不是建议）

| 规则 | 含义 |
|---|---|
| `MONO-CONTRACTS-ZERO` | 本包**不得** import 任何第三方库、平台库（`react*` / `expo*` / `idb` / `@capacitor/*`）、Node 内置、DOM 全局，也不得 import 其它 workspace 包 |
| `MONO-CROSS-PKG-REL` | 不得用 `../..` 逃出本包根去引用别的包或根 `src/`（必须走包名） |

契约里只允许：`type` / `interface` 声明，`const` 字面量、纯函数（如 `normalizeLogicalPath`）。
**业务规则、IO、平台实现、用例编排一律不得放进来。**

## 入口

| 子路径 | 内容 |
|---|---|
| `@jingluo/contracts/files` | `FilePort`、`DurableFilePort`、`ContentAddressedStorePort`、`FilePortError`、`normalizeLogicalPath` |
| `@jingluo/contracts/security` | `SecureStorePort`、`SecureStoreError`（S 类数据唯一入口） |
| `@jingluo/contracts/storage` | `BinarySource`、`StoredFileObjectRef`、`OutboxRecord`、`TransactionContext`、`UnitOfWork`、`StorageCapabilities` |
| `@jingluo/contracts/migration` | `Clock`、`IdSource`、`Checksum`、`TextStore`、`StorageWitness`、`SnapshotPort`、`SourcePort`、`TargetPort`、`MigrationDeps` |

## 过渡期状态（Phase 1）

旧路径保留一行 `export *` 门面，指向本包源码，保证既有调用方与 418 条测试零改动：

- `src/services/platform/filePort.ts` → `packages/contracts/src/files.ts`
- `src/services/platform/secureStore.ts` → `packages/contracts/src/security.ts`
- `src/services/chat/storage/migration/ports.ts` → `packages/contracts/src/migration.ts`

Phase 5 收口时把这些门面删掉，调用方改为 `@jingluo/contracts/<子路径>`。

> 说明：门面当前用**相对路径**而不是包名，是因为 Phase 1 还没让 `pnpm install` 建立
> workspace 链接（一次性换掉 240+ 处相对路径与解析器配置属于 Phase 5 的 write scope）。
> 包名解析在 Phase 1 已就位（`package.json` `exports` 已写好），切换只需改门面一行。

## 验收

```bash
node scripts/check-mono-boundaries.mjs   # 本包 0 违例
pnpm run type                            # 全仓 tsc 通过（门面与真源类型恒等）
pnpm test                                # 418 条用例行为不变
```
