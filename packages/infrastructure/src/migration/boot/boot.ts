/**
 * P3-i（W5-3）：把 F15 四态判定接进真实启动入口的**唯一通路**。
 *
 * 三步固定顺序 —— `src/main.tsx` 的启动序列与 `src/services/chat/db.ts` 的启动初始化都只走这里：
 *   1. `readBootFacts` 取事实（journal / 状态文件 / 存储见证 / 旧库概况）。**只读**：不建库、不写文件。
 *   2. `classifyLaunch`（w4-b 的纯函数）判定四态。本文件**不复制**任何判定逻辑。
 *   3. `bootContinuation` 决定「继续启动」还是「落只读恢复入口」（10 §5.8）。
 *
 * 两条不可退让的接线口径：
 *   · `mayInitializeEmptyDatabase()` 是**唯一**允许建空库的入口，且要求 `state` 同时是
 *     `fresh-install`。w4-b 的警告「接线的 WP 若把 mayInitializeEmptyDatabase 当常规初始化开关用，
 *     清库仍可能发生」在这里落成双保险：即便上游把布尔值错写成 true，只要状态不是首次安装，
 *     本函数仍返回 false。
 *   · 事实读不出来一律 fail-closed（`refuseBoot`）：看不到 ≠ 没有，宁可拒启动也不猜、不重建。
 *
 * 事实全部经端口注入（时钟 / 校验和 / 存储 / 旧库），所以单测能用 fake-indexeddb 加替身端口跑
 * **真实启动顺序**，不必碰真 IDB（见 tests/unit/w5-boot-migration.test.mjs）。
 */
import { readJournal } from './journal.js'
import { classifyLaunch, type LaunchInput, type SourceSnapshot } from './launch.js'
import type { Checksum, Clock, IdSource, StorageWitness, TextStore } from './ports.js'
import { readStateFile } from './state.js'
import type { LaunchDecision, RecoveryOption } from './types.js'

/** 启动判定所需的全部事实端口。实现（真实 / 替身）由调用方给。 */
export type BootPorts = {
  readonly clock: Clock
  readonly ids: IdSource
  readonly checksum: Checksum
  readonly journalStore: TextStore
  readonly stateStore: TextStore
  /** 存储侧的第二见证人（目标库里 `meta.committed_at` 一类事实）。读不了要如实报 unavailable。 */
  readonly witness: () => Promise<StorageWitness>
  /** 旧库概况（可用性 + 版本 + 业务记录数）。读不了必须 `available:false`，不能当成「没有旧数据」。 */
  readonly source: () => Promise<SourceSnapshot>
  /** 已验证可恢复的快照 id（新→旧）。只用于给出恢复路径，不参与状态判定。 */
  readonly verifiedSnapshots?: readonly string[]
}

/** 启动序列的走向：`app` = 继续启动（渲染应用）；`recovery` = 只读恢复入口（不渲染应用、不碰数据）。 */
export const BOOT_CONTINUATIONS = ['app', 'recovery'] as const
export type BootContinuation = (typeof BOOT_CONTINUATIONS)[number]

/** 落在只读恢复入口的状态（10 §5.8）：状态未知、迁移失败。 */
export const READ_ONLY_STATES: readonly LaunchDecision['state'][] = ['state-unknown', 'migration-failed']

/**
 * `refuseBoot` 给出的恢复选项：只有「只读模式」与「导出并联系支持」。
 * 没有已验证快照就不给「从快照恢复」（10 §5.9 DS05/DS10：无证据不得自称可恢复）——
 * 判定失败时我们连快照清单都没读到，所以这里不画饼。
 */
const REFUSE_RECOVERY: readonly RecoveryOption[] = ['read-only-mode', 'export-and-contact-support']

/**
 * 取启动事实：journal → 状态文件 → 存储见证 → 旧库概况。
 * 顺序固定且**只读**：这一步不许建库、不许改写任何文件（损坏的 journal / 状态文件原样保留）。
 */
export const readBootFacts = async (ports: BootPorts): Promise<LaunchInput> => {
  const journal = await readJournal(ports.journalStore)
  const state = await readStateFile(ports.stateStore, ports.checksum)
  const witness = await ports.witness()
  const source = await ports.source()
  return {
    state,
    journal,
    witness,
    source,
    ...(ports.verifiedSnapshots === undefined ? {} : { verifiedSnapshots: ports.verifiedSnapshots }),
  }
}

/** 判定四态（F15）。纯组装：判定逻辑在 launch.ts，本函数只负责「先取事实、再判定」。 */
export const decideBoot = async (ports: BootPorts): Promise<LaunchDecision> => classifyLaunch(await readBootFacts(ports))

/** 判定本身失败时的 fail-closed 结果：拒启动 + 只读恢复入口，绝不清库、绝不重建。 */
export const refuseBoot = (reason: string): LaunchDecision => ({
  state: 'state-unknown',
  action: 'refuse',
  mayInitializeEmptyDatabase: false,
  mayClearExistingData: false,
  reasons: [reason],
  recovery: { readOnly: true, options: REFUSE_RECOVERY },
})

/**
 * `mayInitializeEmptyDatabase` 的**唯一**合法用法（全仓只在启动初始化那里调一次）。
 *
 * 不只看布尔值，还要求 `state` 恰是 `fresh-install`：w4-b 已经把「清库」这条路从类型层面删掉
 * （`mayClearExistingData` 是字面量 false），但它的原话警告仍然成立 —— 接线方如果把布尔字段
 * 当常规初始化开关用，清库依然可能发生。所以这里把 state 一起钉住。
 */
export const mayInitializeEmptyDatabase = (decision: LaunchDecision): boolean =>
  decision.state === 'fresh-install' && decision.mayInitializeEmptyDatabase === true

/**
 * 判定 → 走向。
 * 拒启动（`action: 'refuse'`）或落在只读状态（`state-unknown` / `migration-failed`）→ 只读恢复入口；
 * 其余（首次安装 / 发现旧数据 / 已迁移）→ 继续启动。
 */
export const bootContinuation = (decision: LaunchDecision): BootContinuation => {
  if (decision.action === 'refuse') {
    return 'recovery'
  }
  if (READ_ONLY_STATES.includes(decision.state)) {
    return 'recovery'
  }
  return 'app'
}
