/**
 * 过渡期门面（Phase 3 存储切片）：L2 outbox / journal 的真源已迁到
 * `packages/infrastructure/src/storage/outbox/outboxJournal.ts`（`@jingluo/infrastructure/storage/outbox`）。
 *
 * 保留本路径只为零改动（`services/chat/store.ts`、`services/chat/protection/streamCheckpointWiring.ts`
 * 与用例继续按老路径 import）；本文件不再持有任何实现。
 */
export * from '../../../packages/infrastructure/src/storage/outbox/outboxJournal.js'
