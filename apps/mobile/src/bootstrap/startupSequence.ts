/**
 * 启动序列（W14-01 子项 C）—— **先装配 → 再读持久化 → 再跑迁移 → 最后进界面**。
 *
 * 为什么顺序必须被结构固定住（而不是靠每位作者的自觉）：
 *   · 「先读持久化再装配」看起来只差一行，后果是**用户会先看到旧数据**：旧库还没迁移完，
 *     界面已经按旧结构渲染了一屏，随后迁移把数据换掉 —— 用户看到的是「我的聊天记录变了」；
 *   · 「先跑迁移再读持久化」更糟：迁移要读的正是持久化；
 *   · 「不管失败直接进界面」是最坏的一种：`blocked` / `version-too-new` 静默进主界面，
 *     用户看到空白会话列表，会认为**数据丢了**。
 * 所以本文件不提供「跳过某一步」的开关：`STARTUP_STEPS` 的顺序就是执行顺序，
 * 每一步只有在上一格成功之后才会被走到，走的路径原样记在 `steps` 里供测试与诊断核对。
 *
 * 四态互斥由 `bootState.ts` 的判别联合保证；本文件只负责**在正确的时刻**产出正确的那一态：
 *   assemble 失败            → blocked（并且 read-persistence / migrate / enter-ui 一格都不走）
 *   read-persistence 说版本更新 → version-too-new（同上，不迁移、不进界面）
 *   migrate 失败 / 只读        → recovering（给恢复入口）
 *   全绿                     → ready（**唯一**允许进主界面的一态）
 *
 * 本文件不 import react / react-native / expo：真机与单测跑的是同一段顺序逻辑。
 */
import { runBootstrap } from '../shell/bootstrap.js'
import type { BootstrapHooks, BootstrapOutcome } from '../shell/bootstrap.js'
import { composeRoot } from '../shell/composeRoot.js'
import type { RootContainer } from '../shell/composeRoot.js'
import type { ShellEnvironmentLoader } from '../shell/bootController.js'
import { PortAssemblyError } from '../shell/featureWiring.js'
import type { AssemblyGap } from '../shell/featureWiring.js'
import { readyOrRecovering } from './bootState.js'
import type { BootState } from './bootState.js'
import type { ShellReadOnlySnapshot } from './updateGate.js'

/** 启动的四格顺序（**这就是执行顺序**，不是一张可裁剪的清单）。 */
export const STARTUP_STEPS = ['assemble', 'read-persistence', 'migrate', 'enter-ui'] as const
export type StartupStep = (typeof STARTUP_STEPS)[number]

/**
 * 第二步（读持久化）的结论。
 *
 * `version-too-new` 的含义：库里的 schema 版本比本 App 认识的更新（装了旧版本 / 回滚过）。
 * 这**不是**数据损坏 —— 恰恰相反，数据是好的，只是现在的代码读不动它。
 * 所以它的处置是「不许写、不许迁移、不许进主界面，让用户升级」，而不是「进恢复模式清库」。
 */
export type PersistenceRead =
  | { readonly kind: 'ok' }
  | {
      readonly kind: 'version-too-new'
      readonly reason: string
      readonly foundVersion: number | null
      readonly supportedVersion: number
    }

export type StartupSequenceDeps = {
  /** 装配端口（真机 = `createMobileEnvironmentLoader(seed)`；单测 = 手搓 fake 槽位）。 */
  readonly load: ShellEnvironmentLoader
  /** 第二步：读持久化（迁移状态文件 / schema 版本）。缺省视为 `ok`（由 `runBootstrap` 自己读状态）。 */
  readonly readPersistence?: (container: RootContainer) => Promise<PersistenceRead>
  /** 第三步的钩子（阶段回调 / 首次安装建空库）。 */
  readonly hooks?: BootstrapHooks
  /**
   * 更新闸门（W13-06）的接入点：给一个**已经算好**的只读快照，本文件只把它透出去。
   * 不在启动序列里发网络请求 —— 拉清单是设置页/启动检查的事，那里能说「上次检查于 …」。
   */
  readonly updateGate?: () => Promise<ShellReadOnlySnapshot>
}

export type StartupSequenceResult = {
  readonly state: BootState
  /** 实际走过的步骤（顺序即事实）。 */
  readonly steps: readonly StartupStep[]
  /** 装配成功的容器（`blocked` 时为 null；`recovering` 时保留，用户可能要靠它导出）。 */
  readonly container: RootContainer | null
  /** 迁移结论（走到第三步才有）。 */
  readonly boot: BootstrapOutcome | null
  /** 只读模式快照（强制更新时非 null；不影响装配结论，界面据此禁用写操作）。 */
  readonly readOnly: ShellReadOnlySnapshot | null
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code.length > 0) {
    return code
  }
  return error instanceof TypeError ? 'assembly-contract' : 'unknown'
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const gapsOf = (error: unknown): readonly AssemblyGap[] =>
  error instanceof PortAssemblyError ? error.gaps : []

/**
 * 跑一次启动序列。**不抛错**：每一种失败都落成四态里的一态，把事实交给调用方。
 *
 * 三条硬口径（w14-01 的单测逐条钉住）：
 *   1. `blocked` / `version-too-new` 时 `steps` 里**没有** `migrate` 也没有 `enter-ui`；
 *   2. `mayRenderMainUi(state)` 只在 ready 时为 true（判定不在本文件重写，直接用 bootState 的）；
 *   3. `recovering` 时容器**保留**（导出路径要用），但不进主界面。
 */
export const runStartupSequence = async (deps: StartupSequenceDeps): Promise<StartupSequenceResult> => {
  const steps: StartupStep[] = []

  // ── 第一步：装配。失败即止（端口没有就没有后面一切，绝不能「先把界面跑起来」）。
  steps.push('assemble')
  let container: RootContainer
  try {
    container = composeRoot(await deps.load())
  } catch (error) {
    return {
      state: {
        kind: 'blocked',
        code: errorCode(error),
        reason: errorMessage(error),
        gaps: gapsOf(error),
      },
      steps,
      container: null,
      boot: null,
      readOnly: null,
    }
  }

  // 只读模式与装配无关：装配成功后算一次，失败也算不到这一步上来（它不需要端口）。
  let readOnly: ShellReadOnlySnapshot | null = null
  if (deps.updateGate !== undefined) {
    try {
      readOnly = await deps.updateGate()
    } catch {
      // 闸门算不出来就当没有（fail-open：算不出来的更新策略不许锁人，这与你不能因为
      // 「检查更新失败」就把人挡在门外是同一条口径）。不静默：`readOnly` 保持 null 即留痕。
      readOnly = null
    }
  }

  // ── 第二步：读持久化。版本比本应用新 ⇒ 停在这里（不迁移、不进主界面）。
  steps.push('read-persistence')
  if (deps.readPersistence !== undefined) {
    let read: PersistenceRead
    try {
      read = await deps.readPersistence(container)
    } catch (error) {
      // 读不出来不是「空库」：落成 version-too-new 那一档的兄弟情况没有，只能进恢复入口。
      // 用 recovering 而不是 blocked —— 容器是好的，用户还能导出。
      return {
        state: {
          kind: 'recovering',
          reason: `持久化状态读不出来：${errorMessage(error)}`,
          phase: 'read-only-safe-mode',
          recoveryOptions: ['export-archive'],
          failure: { code: errorCode(error), message: errorMessage(error) },
        },
        steps,
        container,
        boot: null,
        readOnly,
      }
    }
    if (read.kind === 'version-too-new') {
      return {
        state: {
          kind: 'version-too-new',
          reason: read.reason,
          foundVersion: read.foundVersion,
          supportedVersion: read.supportedVersion,
        },
        steps,
        container,
        boot: null,
        readOnly,
      }
    }
  }

  // ── 第三步：迁移（`runBootstrap` 内含五态判定与「只跑一次、不清库」）。
  steps.push('migrate')
  let boot: BootstrapOutcome
  try {
    boot = await runBootstrap(container, deps.hooks ?? {})
  } catch (error) {
    return {
      state: {
        kind: 'recovering',
        reason: `迁移流程抛错：${errorMessage(error)}`,
        phase: 'migration-failed',
        recoveryOptions: [],
        failure: { code: errorCode(error), message: errorMessage(error) },
      },
      steps,
      container,
      boot: null,
      readOnly,
    }
  }

  const state = readyOrRecovering(boot)
  if (state.kind === 'ready') {
    // ── 第四步：只有 ready 才走到「进界面」。
    steps.push('enter-ui')
  }

  return { state, steps, container, boot, readOnly }
}
