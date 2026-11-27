/**
 * `src/infrastructure/backup/` —— 备份**文件**适配层（W13-07）。
 *
 * 只放「把一份备份写成一堆文件、再读回来」的实现，不含任何恢复现场数据的入口（那归
 * `services/chat/protection/**` 的原子恢复）。见 `privateDirBackupAdapter.ts` 头注释。
 */
export * from './privateDirBackupAdapter.js'
