/**
 * DP-2：把 snapshotBeforeDestructive 接到历史覆盖导入 / 清空历史的生产入口。
 * 返回的函数形如 `(run) => Promise<T>`：先快照并对账，通过才执行 run；任何失败都失败关闭，run 不执行。
 * readLiveCounts 恒传入（review-dp-1 O3）：空快照只有现场确认为空才放行。
 */

import { webCryptoSha256 } from './canonical.js'
import { createIdbSnapshotPort, readLiveCountsFrom } from './idbAdapter.js'
import { openIdbLiveSource, openIdbSnapshotStore } from './idbBackends.js'
import { snapshotBeforeDestructive } from './snapshotBeforeDestructive.js'
import { openSnapshotCryptoOptions, snapshotEncryptionDeclaration, type SnapshotCryptoProvisionOptions } from './snapshotKeyManager.js'
import type { DestructiveOperation, HashFn, LiveCounts, SnapshotPort } from './types.js'

export type GuardBackends = {
  port: SnapshotPort
  readLiveCounts: () => Promise<LiveCounts>
  close: () => void
}

export type GuardOverrides = {
  open?: () => Promise<GuardBackends>
  hash?: HashFn
  /** W7-1：密钥端口（单测注入替身用；生产默认 = 宿主存储 + WebCrypto + v1）。 */
  crypto?: SnapshotCryptoProvisionOptions
}

const appVersion = (): string => {
  try {
    return typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * 默认后端 = **开机后的生产口径**（W7-1）。
 *
 * 此前这里是 `openIdbSnapshotStore()` —— 无参调用意味着"没有密钥环 ⇒ `enabled:false` ⇒ 逐字节明文"，
 * 也就是快照认证加密写好了却一直没开。现在改成先 `openSnapshotCryptoOptions()`（读或首次生成密钥），
 * 再把端口交给后端：
 *   - 拿到密钥 ⇒ 对象与 manifest 都过 AES-256-GCM 信封，`manifest.encryption` 据实写 `AES-256-GCM`；
 *   - 拿不到（端口故障 / 随机源故障 / 写后读回不一致）⇒ **抛错，run 不执行**（失败关闭），不退回明文。
 */
const openDefault = async (hash: HashFn, crypto?: SnapshotCryptoProvisionOptions): Promise<GuardBackends> => {
  const live = await openIdbLiveSource()
  try {
    const options = await openSnapshotCryptoOptions(crypto)
    const store = await openIdbSnapshotStore(options)
    return {
      port: createIdbSnapshotPort({
        live,
        store,
        hash,
        appVersion: appVersion(),
        encryption: snapshotEncryptionDeclaration(options),
      }),
      readLiveCounts: () => readLiveCountsFrom(live),
      close: () => {
        live.close()
        store.close()
      },
    }
  } catch (err) {
    live.close()
    throw err
  }
}

export type HistoryCommitGuard = <T>(run: () => Promise<T>) => Promise<T>

export const createHistoryCommitGuard =
  (operation: DestructiveOperation, overrides: GuardOverrides = {}): HistoryCommitGuard =>
  async <T>(run: () => Promise<T>): Promise<T> => {
    const hash = overrides.hash ?? webCryptoSha256
    const backends = await (overrides.open ? overrides.open() : openDefault(hash, overrides.crypto))
    let proceed = false
    try {
      // 先快照、对账、提交；连接在执行 run 之前关闭，避免占着连接阻塞 commitStaging 的事务。
      await snapshotBeforeDestructive(
        operation,
        { port: backends.port, hash, readLiveCounts: backends.readLiveCounts },
        async () => {
          proceed = true
        }
      )
    } finally {
      backends.close()
    }
    if (!proceed) {
      throw new Error('snapshot guard did not authorize the destructive operation')
    }
    return run()
  }
