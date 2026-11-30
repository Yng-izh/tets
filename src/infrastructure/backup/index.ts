/**
 * `src/infrastructure/backup/` —— 备份**文件**适配层（W13-07 / 解耦 Phase 4）。
 *
 * 真源已下沉到 `@jingluo/infrastructure/backup/*`；本目录只剩过渡期门面（Phase 5 收口后删除）。
 * 只放「把一份备份写成一堆文件、再读回来」的实现，不含任何恢复现场数据的入口（那归
 * `services/chat/protection/**` 的原子恢复）。见 `packages/infrastructure/src/backup/private-dir-adapter.ts` 头注释。
 */
export * from './privateDirBackupAdapter.js'
export * from '../../../packages/infrastructure/src/backup/crypto.js'
export * from '../../../packages/infrastructure/src/backup/key-store.js'
