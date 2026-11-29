/**
 * 强制更新门禁的**壳层编排**（无 React、无 react-native，可被 node 单测直接加载）。
 *
 * 数据流（一次冷启动一次检查）：
 *   ① 谁拉取：`fetchManifestWithTimeout`（2.5 秒超时，永不抛）经注入的清单端口取 `releases.json`；
 *   ② 谁判档：`deriveStartupUpdateGate`（`bootstrap/updateGate.ts` → W13-06 `decideStartupGate`，
 *      判定顺序不在这里重写）；
 *   ③ 谁比较：`confirmForcedUpdate`（`features/updates/requiredVersion.ts`）——闸门说 forced 之后，
 *      再核一次「requiredVersionCode > 本机 versionCode」，两处同时成立才锁；
 *   ④ 谁渲染：`useStartupUpdateGate`（拿结果）→ `app/_layout.tsx` 放进 `ShellRuntime.updateGate`
 *      → `ForcedUpdateDialog`（弹窗）。
 *
 * 为什么不塞进 `runStartupSequence` 的 `updateGate` 依赖：启动序列文件头明确写了「不在启动序列里发网络请求」，
 * 而且它是 await 的，等清单会把首屏最多拖 2.5 秒；门禁结果晚到一点没关系（只读约束作用于判定之后的入口）。
 *
 * 失败一律放行：拉不到 / 超时 / 清单脏 / 版本号读不出来 / 非 Android → `NO_UPDATE_GATE`。
 * 不能因为「检查更新失败」就把用户锁在 App 外面。
 */
import { fetchManifestWithTimeout, confirmForcedUpdate } from '../../../../src/features/updates/index.js'
import type { UpdateManifestPort } from '../../../../src/features/updates/index.js'
import type { ArtifactVariant, UpdateChannel } from '../../../../src/services/updateManifest.js'
import { deriveStartupUpdateGate } from '../bootstrap/updateGate.js'

/** 放进 `ShellRuntime` 的门禁结果：窄投影，界面只读它，不自己判档位。 */
export type ShellUpdateGate = {
  /** 是否处于强制更新（已通过「档位 + 版本号比较」双重确认） */
  readonly forced: boolean
  /** 服务端要求的最低版本号；未强制时为 `null` */
  readonly requiredVersionCode: number | null
  /** 目标版本名（展示用）；读不到为 `null` */
  readonly requiredVersionName: string | null
  /** 更新说明（来自清单那一条）；没有为空数组 */
  readonly changes: readonly string[]
  /** 安装包字节数；没有为 `null` */
  readonly size: number | null
}

/** 「不拦」的唯一实例（冻结，可安全共享）。 */
export const NO_UPDATE_GATE: ShellUpdateGate = Object.freeze({
  forced: false,
  requiredVersionCode: null,
  requiredVersionName: null,
  changes: Object.freeze([]) as readonly string[],
  size: null,
})

export type StartupUpdateCheckDeps = {
  readonly port: UpdateManifestPort
  /** 本机 versionCode（构建期注入）；非正整数时闸门直接 none */
  readonly installedVersionCode: number
  readonly variant: ArtifactVariant
  readonly channel: UpdateChannel
  /** 平台名；只有 `android` 才可能 forced（网页 / iOS 刷新即最新，不许锁） */
  readonly platform: string
  readonly now: () => number
  readonly timeoutMs?: number
  readonly setTimeoutFn?: (handler: () => void, ms: number) => unknown
  readonly clearTimeoutFn?: (handle: unknown) => void
}

/**
 * 渠道默认值：版本名带 `-`（如 `1.4.0-beta.10`）说明装的是预发布包。
 * 与旧版 `updateGate.ts` 的 `defaultChannel` 同一口径（旧版注释：设置页同一条口径）。
 */
export const defaultChannelForVersion = (versionName: string): UpdateChannel =>
  /-/.test(versionName) ? 'prerelease' : 'stable'

/**
 * 启动时检查一次。**永不抛错**：任何异常都收成 `NO_UPDATE_GATE`。
 *
 * `lastCheckedAt` / `snapshot` 固定传 `null`：移动端没有 `localStorage`，节流与快照的持久化属于
 * 设置页「检查更新」那条链路；这里每次冷启动问一次（2.5 秒超时、失败放行），宁可多问也不用陈旧快照锁人。
 */
export const checkStartupUpdateGate = async (deps: StartupUpdateCheckDeps): Promise<ShellUpdateGate> => {
  try {
    const outcome = await fetchManifestWithTimeout({
      port: deps.port,
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
      ...(deps.setTimeoutFn === undefined ? {} : { setTimeoutFn: deps.setTimeoutFn }),
      ...(deps.clearTimeoutFn === undefined ? {} : { clearTimeoutFn: deps.clearTimeoutFn }),
    })
    const state = deriveStartupUpdateGate({
      versionCode: deps.installedVersionCode,
      variant: deps.variant,
      channel: deps.channel,
      platform: deps.platform,
      now: deps.now(),
      lastCheckedAt: null,
      snapshot: null,
      fetchOutcome: outcome,
      snoozeUntil: null,
    })
    const verdict = confirmForcedUpdate({
      gate: state.readOnly,
      installedVersionCode: deps.installedVersionCode,
    })
    if (!verdict.blocked) {
      return NO_UPDATE_GATE
    }
    const release = state.gate.release
    return {
      forced: true,
      requiredVersionCode: verdict.requiredVersionCode,
      requiredVersionName: release?.version ?? null,
      changes: release?.changes ?? [],
      size: typeof release?.size === 'number' ? release.size : null,
    }
  } catch {
    // 闸门自己宣称永不抛；真抛了也只当「没什么要拦的」（fail-open 的第二道保险）
    return NO_UPDATE_GATE
  }
}
