/**
 * DP-2：把 snapshotBeforeDestructive 接到历史覆盖导入 / 清空历史的生产入口。
 * 返回的函数形如 `(run) => Promise<T>`：先快照并对账，通过才执行 run；任何失败都失败关闭，run 不执行。
 * readLiveCounts 恒传入（review-dp-1 O3）：空快照只有现场确认为空才放行。
 */

import { webCryptoSha256 } from './canonical.js'
import { createIdbSnapshotPort, readLiveCountsFrom } from './idbAdapter.js'
import { openIdbLiveSource, openIdbSnapshotStore } from './idbBackends.js'
import { snapshotBeforeDestructive } from './snapshotBeforeDestructive.js'
import type { DestructiveOperation, HashFn, SnapshotPort } from './types.js'

export type GuardBackends = {
  port: SnapshotPort
  readLiveCounts: () => Promise<{ sessions: number; files: number; assets: number }>
  close: () => void
}

export type GuardOverrides = {
  open?: () => Promise<GuardBackends>
  hash?: HashFn
}

const appVersion = (): string => {
  try {
    return typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : 'unknown'
  } catch {
    return 'unknown'
  }
}

const openDefault = async (hash: HashFn): Promise<GuardBackends> => {
  const live = await openIdbLiveSource()
  let store: Awaited<ReturnType<typeof openIdbSnapshotStore>>
  try {
    store = await openIdbSnapshotStore()
  } catch (err) {
    live.close()
    throw err
  }
  return {
    port: createIdbSnapshotPort({ live, store, hash, appVersion: appVersion() }),
    readLiveCounts: () => readLiveCountsFrom(live),
    close: () => {
      live.close()
      store.close()
    },
  }
}

export type HistoryCommitGuard = <T>(run: () => Promise<T>) => Promise<T>

export const createHistoryCommitGuard =
  (operation: DestructiveOperation, overrides: GuardOverrides = {}): HistoryCommitGuard =>
  async <T>(run: () => Promise<T>): Promise<T> => {
    const hash = overrides.hash ?? webCryptoSha256
    const backends = await (overrides.open ? overrides.open() : openDefault(hash))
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
