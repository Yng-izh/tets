/**
 * F11 memory —— 模块唯一公开入口（D01）。
 *
 * 公开能力：`recall` / `update`（含 `rebuild`）/ `clearSession`。
 * 原文（会话消息）**不归本模块**：它只经只读的 `TranscriptPort` 读到，
 * 清理记忆只删派生记录，见 README.md 的「数据归属」。
 */
export {
  MemoryError,
  type MemoryErrorCode,
} from './domain/errors.js'
export { deriveEntries, type DeriveInput } from './domain/derive.js'
export type {
  DerivedEntry,
  DerivedKind,
  OriginalTurn,
  SessionId,
} from './domain/memoryRecord.js'
export type {
  ClockPort,
  DerivedMemoryStorePort,
  IdPort,
  MemoryDeps,
  TranscriptPort,
} from './ports/index.js'
export { createMemoryFake, type MemoryFake } from './ports/fake.js'
export {
  recall,
  type RecallHit,
  type RecallInput,
  type RecallResult,
} from './application/recall.js'
export {
  rebuild,
  update,
  type MemoryUpdateInput,
  type MemoryUpdateResult,
} from './application/update.js'
export { clearSession, type ClearSessionResult } from './application/clearSession.js'
export {
  createDerivedMemoryStore,
  DERIVED_KEY_PREFIX,
  derivedKey,
  type StorageLike,
} from './infrastructure/derivedStore.js'
