/**
 * `@jingluo/infrastructure/backup` —— 备份的**文件侧**实现（Phase 4 / W13-07）。
 *
 * 只放「把一份备份写成一堆文件、再读回来 / 认证 / 防复活」的实现，不含任何恢复现场数据的入口
 * （那归 `services/chat/protection/**` 的原子恢复）。见 `private-dir-adapter.ts` 头注释。
 *
 * 两个子路径对外也单独开放（`package.json` exports）：
 *   · `./backup/private-dir` —— 适配器本体（`createPrivateDirBackupAdapter`）；
 *   · `./backup/crypto`      —— 认证加密端口（`createBackupCrypto` / `BackupCryptoPort`）。
 * 分开开放是为了让只需要端口的调用方（例如 IDB 备份后端）不必把整份 ZIP 适配器拖进依赖图。
 */
export * from './crypto.js'
export * from './private-dir-adapter.js'
