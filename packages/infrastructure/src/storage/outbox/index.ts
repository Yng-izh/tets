/**
 * `@jingluo/infrastructure/storage/outbox` 的公开入口（Phase 3 存储切片）。
 *
 * 真源 `./outboxJournal.ts` 自 `src/infrastructure/storage/outboxJournal.ts` 整份迁入（零 import：
 * checksum 与事务 runner 全部由 `OutboxJournalDeps` 注入，所以搬家没有牵动任何依赖）。
 * 旧路径 `src/infrastructure/storage/outboxJournal.ts` 保留为一行 `export *` 门面，
 * `services/chat/store.ts` / `streamCheckpointWiring.ts` 与用例无需改动。
 */
export * from './outboxJournal.js'
