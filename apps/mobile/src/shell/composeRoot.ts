/**
 * 移动端组合根（依赖注入容器）—— 03 §2「Application Shell 负责依赖注入」与 §2.1 目录约定的落点。
 *
 * 为什么必须有这一层，而不是让页面自己 new 一个网络客户端 / 自己 open 一个数据库：
 *   · D02 要求业务与基础设施都不认识宿主平台，D05 要求平台分支只允许出现在装配/适配层。
 *     于是「平台 → 端口实现」的唯一映射点被限定成这个文件：页面拿到的永远是装配好的用例，
 *     拿不到 `Platform.OS === 'ios'` 这种分支（页面在 w8-18）。
 *   · 装配失败必须**失败关闭**（WP 公约第 4 条）：缺端口、平台拼错一律抛错。这里刻意不提供
 *     「缺什么就用默认实现顶上」的兜底 —— 一个静默降级的 undefined 端点，代价是「保存看起来成功、
 *     其实什么都没写」，那种 bug 在真机上要等到用户发现聊天记录没了才会暴露。
 *   · 端口的实现（expo-sqlite / SecureStore / FileSystem / fetch）当前**没有**：本包只做骨架，
 *     实现与真机验证属 P4。所以本文件只接收端口、不 import 任何 expo/react-native 模块，
 *     这样同一份装配能被 Node 单测用 fake 端口完整驱动（tests/unit/w8-17-mobile-shell-compose.test.mjs）。
 *
 * 依赖方向（临时状态，P4 收敛）：端口的类型与三个 feature 用例的**纯逻辑**仍住在旧 Web 工程
 * `src/services/**`。抽成 `packages/contracts` / `packages/features` 属于 P4，本包不搬代码，
 * 因此这里是 deep import（D01 的临时例外）。跨 WP 依赖已写进 apps/mobile/README.md。
 */
import type { BootContinuation, BootPorts } from '../../../../src/services/chat/storage/migration/boot.js'
import { bootContinuation, decideBoot, mayInitializeEmptyDatabase } from '../../../../src/services/chat/storage/migration/boot.js'
import type { SourceSnapshot } from '../../../../src/services/chat/storage/migration/launch.js'
import type {
  Checksum,
  Clock,
  IdSource,
  MigrationDeps,
  SnapshotPort,
  SourcePort,
  StorageWitness,
  TargetPort,
  TextStore,
} from '../../../../src/services/chat/storage/migration/ports.js'
import { readStateFile } from '../../../../src/services/chat/storage/migration/state.js'
import type { StateRead } from '../../../../src/services/chat/storage/migration/state.js'
import { runMigration } from '../../../../src/services/chat/storage/migration/migrator.js'
import type { MigrationRunResult } from '../../../../src/services/chat/storage/migration/migrator.js'
import type { LaunchDecision } from '../../../../src/services/chat/storage/migration/types.js'
import { detectInconsistentState } from '../../../../src/services/chat/protection/restoreSafeMode.js'
import type { IdbConsistencyRead, SafeModeResult, StateFileRead } from '../../../../src/services/chat/protection/restoreSafeMode.js'
import type { SnapshotInfo } from '../../../../src/services/chat/protection/restoreTypes.js'
import type { NetworkPort } from '../../../../src/services/net/port.js'
import type { FilePort } from '../../../../src/services/platform/filePort.js'
import type { SecureStorePort } from '../../../../src/services/platform/secureStore.js'

/** 平台枚举只有这三档：D05 允许的平台差异面就这么大，多一个值必须先改规范。 */
export const MOBILE_PLATFORMS = ['ios', 'android', 'web'] as const
export type MobilePlatform = (typeof MOBILE_PLATFORMS)[number]

/**
 * 六个原生能力（与 apps/mobile/plugins/README.md 一节一项对应）。
 * 用「能力」而不是「插件名」做键：换实现（Expo 官方模块 / 自研 config plugin）不该改装配层的接口。
 */
export const MOBILE_CAPABILITIES = [
  'sqlite-main-store',
  'secure-credentials',
  'files-and-originals',
  'archive-share',
  'speech',
  'in-app-update',
] as const
export type MobileCapability = (typeof MOBILE_CAPABILITIES)[number]

/**
 * `degraded` 不是「功能可用性打折」的模糊说法，而是三条具体事实之一：
 * 实现存在但介质/权限面与目标基线不同（Web 的 IDB 存储、明文 localStorage）；
 * `unavailable` = 这个平台上根本没有该能力（应用内更新只在签名 Android 包上有）。
 */
export type CapabilityStatus = 'available' | 'degraded' | 'unavailable'
export type CapabilityReport = Readonly<Record<MobileCapability, CapabilityStatus>>

/**
 * 装配层需要的**全部**端口。字段顺序照启动顺序排：判定 → 迁移 → 保护。
 * 所有端口都是合同（接口），实现由各平台适配器给；本文件不认识任何一个具体实现。
 */
export type MobilePorts = {
  /** 流式网络（SSE）与 JSON 请求：Web 用 net/web.ts，原生用 expo/fetch 包装（P4）。 */
  readonly network: NetworkPort
  /** 凭据存取：原生应给 Keystore/Keychain，Web 只有明文 localStorage（W4-G 已如实登记）。 */
  readonly secureStore: SecureStorePort
  /** 二进制原件（附件、归档）：逻辑路径端口，与宿主文件系统无关。 */
  readonly files: FilePort
  readonly clock: Clock
  readonly ids: IdSource
  readonly checksum: Checksum
  /** 迁移 journal（逐次尝试）与状态文件（最后完成步骤）：两个独立键值存储。 */
  readonly journalStore: TextStore
  readonly stateStore: TextStore
  /** 操作前快照：没有验证通过的快照不得开始破坏性迁移。 */
  readonly snapshot: SnapshotPort
  /** 旧数据源（只读）与迁移目标（staging → 提交）：端口层面都没有 clear/delete 方法。 */
  readonly source: SourcePort
  readonly target: TargetPort
  /** 存储侧第二见证人（目标库的 meta.committed_at 一类事实）。 */
  readonly witness: () => Promise<StorageWitness>
  /** 旧库概况。读不了必须 `available:false`：读不了 ≠ 没有旧数据。 */
  readonly sourceSnapshot: () => Promise<SourceSnapshot>
  /** 已验证可恢复的快照 id（新→旧）；只用于给出恢复路径，不参与状态判定。 */
  readonly verifiedSnapshots?: () => Promise<readonly string[]>
  /** 恢复入口展示用的快照清单；缺省时恢复页只显示 boot 给出的路径。 */
  readonly listSnapshots?: () => Promise<readonly SnapshotInfo[]>
  /** 只读安全模式的附加一致性读（摘要/会话互指）；缺省时不判这一项，不猜。 */
  readonly idbConsistency?: () => Promise<IdbConsistencyRead>
}

export type RootEnvironment = {
  readonly platform: MobilePlatform
  readonly ports: MobilePorts
  /** 平台能力覆盖：缺省按平台给基线（见 platformCapabilities），显式给了就逐项覆盖。 */
  readonly capabilities?: Partial<CapabilityReport>
}

/** 装配出来的三个 feature 用例组。每一组都只依赖注入的端口，不持有平台知识。 */
export type RootFeatures = {
  /** 启动判定（F15）：唯一允许回答「能不能建空库」的入口。 */
  readonly boot: {
    decide(): Promise<LaunchDecision>
    continuation(decision: LaunchDecision): BootContinuation
    mayInitializeEmptyDatabase(decision: LaunchDecision): boolean
    readonly ports: BootPorts
  }
  /** 迁移编排：可重入、幂等、无清库路径；失败原样抛出（不吞异常）。 */
  readonly migration: {
    run(options?: { readonly label?: string; readonly skipStores?: readonly string[] }): Promise<MigrationRunResult>
    readonly deps: MigrationDeps
  }
  /** 数据保护：只读安全模式的一致性判定（恢复页要给出 reason 才能让人知道该做什么）。 */
  readonly dataProtection: {
    detect(): Promise<SafeModeResult>
  }
}

export type RootContainer = {
  readonly platform: MobilePlatform
  readonly capabilities: CapabilityReport
  readonly ports: MobilePorts
  readonly features: RootFeatures
  /**
   * 释放宿主资源（源库/目标库句柄）。装配层负责生命周期，用例不持有长连接。
   * 两个 close 都要跑：一个失败不能把另一个的句柄留在进程里。
   */
  dispose(): Promise<void>
}

/** 原生基线：六个能力都按目标基线提供；任何一项做不到就该在 env.capabilities 里如实登记。 */
const NATIVE_CAPABILITIES: CapabilityReport = {
  'sqlite-main-store': 'available',
  'secure-credentials': 'available',
  'files-and-originals': 'available',
  'archive-share': 'available',
  speech: 'available',
  'in-app-update': 'available',
}

/**
 * Web 基线刻意逐项登记成 degraded：这不是保守估计，而是当前 Web 工程的既有事实
 * （存储是 IDB、凭据是明文 localStorage、没有 SAF/系统分享、应用内更新是 Android 专属）。
 * 把它写成 available 会让恢复页/诊断高估能力，正是 03 §2「平台适配不得随意返回假成功」禁止的。
 */
const WEB_CAPABILITIES: CapabilityReport = {
  'sqlite-main-store': 'degraded',
  'secure-credentials': 'degraded',
  'files-and-originals': 'degraded',
  'archive-share': 'degraded',
  speech: 'degraded',
  'in-app-update': 'unavailable',
}

export const platformCapabilities = (
  platform: MobilePlatform,
  overrides: Partial<CapabilityReport> = {},
): CapabilityReport => {
  const base = platform === 'web' ? WEB_CAPABILITIES : NATIVE_CAPABILITIES
  const merged: Record<MobileCapability, CapabilityStatus> = { ...base }
  for (const capability of MOBILE_CAPABILITIES) {
    const override = overrides[capability]
    if (override !== undefined) {
      merged[capability] = override
    }
  }
  return merged
}

/**
 * 端口完整性检查。列出**全部**缺失项再抛（逐个抛只会让人修一个跑一次）。
 * 判定口径是「能调用」：函数端口查 typeof，对象端口查是否存在。
 */
const assertPorts = (ports: MobilePorts): void => {
  const required: readonly (keyof MobilePorts)[] = [
    'network',
    'secureStore',
    'files',
    'clock',
    'ids',
    'checksum',
    'journalStore',
    'stateStore',
    'snapshot',
    'source',
    'target',
    'witness',
    'sourceSnapshot',
  ]
  const missing = required.filter((name) => ports[name] === undefined || ports[name] === null)
  if (missing.length > 0) {
    // 失败关闭：不塞默认实现，也不继续装配出一个「一半能用」的容器。
    throw new TypeError(`composeRoot：缺少端口 ${missing.join(', ')}（装配层不做默认实现兜底）`)
  }
}

/** 状态文件（迁移模块自己的读法）→ 安全模式判定要的粗视图；未知字段不猜。 */
const toSafeModeStateFile = (state: StateRead): StateFileRead => {
  if (state.kind === 'absent') {
    return { kind: 'absent' }
  }
  if (state.kind === 'corrupt') {
    return { kind: 'corrupt' }
  }
  return {
    kind: 'ok',
    phase: state.file.phase,
    ...(state.file.sourceFingerprint === undefined ? {} : { sourceFingerprint: state.file.sourceFingerprint }),
  }
}

/**
 * 组合根。**只做装配**：不读盘、不发请求、不判定业务——所有副作用都留在用例与端口里，
 * 这样容器本身可以在任何环境下被构造（单测不必碰真 IDB / 真网络）。
 */
export const composeRoot = (env: RootEnvironment): RootContainer => {
  if (!MOBILE_PLATFORMS.includes(env.platform)) {
    throw new TypeError(`composeRoot：未知平台 ${String(env.platform)}（允许：${MOBILE_PLATFORMS.join(' / ')}）`)
  }
  const { ports } = env
  assertPorts(ports)

  const bootPorts: BootPorts = {
    clock: ports.clock,
    ids: ports.ids,
    checksum: ports.checksum,
    journalStore: ports.journalStore,
    stateStore: ports.stateStore,
    witness: ports.witness,
    source: ports.sourceSnapshot,
  }

  /**
   * 每次判定前现读一次「已验证快照清单」：它是恢复入口的提示，不是判定输入，
   * 但也不能在容器构造时读死——用户可能刚刚恢复了某一代。读失败不算判定失败：
   * 少一条恢复路径总比拿旧清单画饼好（`verifiedSnapshots` 缺省 = 只给「导出并联系支持」）。
   */
  const bootFacts = async (): Promise<BootPorts> => {
    if (ports.verifiedSnapshots === undefined) {
      return bootPorts
    }
    try {
      return { ...bootPorts, verifiedSnapshots: await ports.verifiedSnapshots() }
    } catch {
      return bootPorts
    }
  }

  const migrationDeps: MigrationDeps = {
    clock: ports.clock,
    ids: ports.ids,
    checksum: ports.checksum,
    journalStore: ports.journalStore,
    stateStore: ports.stateStore,
    snapshot: ports.snapshot,
    source: ports.source,
    target: ports.target,
  }

  const features: RootFeatures = {
    boot: {
      decide: async () => decideBoot(await bootFacts()),
      continuation: (decision) => bootContinuation(decision),
      mayInitializeEmptyDatabase: (decision) => mayInitializeEmptyDatabase(decision),
      ports: bootPorts,
    },
    migration: {
      run: (options = {}) => runMigration(migrationDeps, options),
      deps: migrationDeps,
    },
    dataProtection: {
      detect: () =>
        detectInconsistentState({
          readStateFile: async () => toSafeModeStateFile(await readStateFile(ports.stateStore, ports.checksum)),
          readSqliteWitness: () => ports.witness(),
          ...(ports.idbConsistency === undefined ? {} : { readIdbConsistency: ports.idbConsistency }),
          ...(ports.listSnapshots === undefined ? {} : { listSnapshots: ports.listSnapshots }),
        }),
    },
  }

  return {
    platform: env.platform,
    capabilities: platformCapabilities(env.platform, env.capabilities),
    ports,
    features,
    dispose: async () => {
      const errors: unknown[] = []
      for (const close of [ports.source, ports.target]) {
        try {
          await close.close()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length > 0) {
        // 句柄没释放是真实故障（下次启动可能撞上锁），不许静默；但两条 close 都已经尝试过了。
        throw errors[0]
      }
    },
  }
}
