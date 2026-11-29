/**
 * F14 更新：check / evaluate / openUpdate。
 *
 * 三段各自可以单独失败，且失败都不会被说成成功：
 *   · check 失败（断网 / 清单脏）→ `ok:false` + 原因；**不**返回空清单冒充「已是最新」；
 *   · evaluate 失败 → 见 `policy.ts` 的四类原因；
 *   · openUpdate 失败 → 安装器没被调用，或调用后失败，`ok:false` 带原因。
 *
 * 「生产不可绕过校验」落在 `openUpdate`：
 *   1. 必须有 `decision.ok === true`，且它指的 release 与要装的那份逐字段一致
 *      （防「用 A 的判定装 B 的包」）；
 *   2. 独立**重跑**完整性闸门（不信调用方说"验过了"）；
 *   3. 只有 `VerifiedRelease` 这个类型才进得了安装器端口 —— 少一个字段就编译不过。
 */
import {
  readUpdateChannel,
  type StorageLike,
  type UpdateChannel,
  type UpdateRelease,
} from '../../services/updateManifest.js'
import { verifyRelease } from './policy.js'
import type {
  CheckOutcome,
  InstalledInfo,
  OpenUpdateOutcome,
  UpdateDecision,
  UpdateInstallerPort,
  UpdateManifestPort,
} from './types.js'

export { evaluateUpdate, verifyRelease } from './policy.js'
export * from './types.js'
// 启动检查 + 更新闸门（上游 updateGate 的判定顺序）与强制更新的只读模式。
export * from './startupGate.js'
export * from './readOnlyMode.js'
// 强制更新版本门槛的纯比较（requiredVersionCode 与本机 versionCode）。
export * from './requiredVersion.js'

export type CheckDeps = {
  port: UpdateManifestPort
  signal: AbortSignal
}

/** 取清单：`aborted` 单独一类，因为「用户取消」和「网络坏了」对用户是两件事。 */
export const checkForUpdate = async (deps: CheckDeps): Promise<CheckOutcome> => {
  try {
    const result = await deps.port.fetch(deps.signal)
    return { ok: true, rows: result.rows, base: result.base }
  } catch (err) {
    if (deps.signal.aborted) {
      return { ok: false, reason: 'aborted', detail: '请求已取消' }
    }
    const detail = String(err).slice(0, 200)
    // 真源抛 INVALID_MANIFEST / INVALID_RELEASE 表示「拿到了字节但清单不可信」，
    // 与连不上要分开说：前者要人去看发布机，后者等网络。
    const manifestFault = /INVALID_MANIFEST|INVALID_RELEASE|MANIFEST_TOO_LARGE/.test(detail)
    return { ok: false, reason: manifestFault ? 'manifest' : 'network', detail }
  }
}

/** 渠道只从真源读（脏值回落调用方给的默认值），本层不自己判断 stable/prerelease。 */
export const resolveUpdateChannel = (fallback: UpdateChannel, storage?: StorageLike | null): UpdateChannel =>
  readUpdateChannel(fallback, storage)

export type OpenUpdateDeps = {
  /** 上一步 evaluate 的结论；`null` = 没评估过。 */
  decision: UpdateDecision | null
  /** 准备安装的那份清单记录（界面从 decision 里拿到的同一份）。 */
  release: UpdateRelease
  installed: InstalledInfo
  channel: UpdateChannel
  installer: UpdateInstallerPort
}

const refuse = (reason: 'not-evaluated' | 'integrity' | 'installer-failed', detail: string): OpenUpdateOutcome => ({
  ok: false,
  reason,
  detail,
})

export const openUpdate = async (deps: OpenUpdateDeps): Promise<OpenUpdateOutcome> => {
  const { decision } = deps
  if (!decision || !decision.ok) {
    return refuse('not-evaluated', '没有通过的评估结论：先 evaluate，再装')
  }
  const chosen = decision.release
  if (
    chosen.versionCode !== deps.release.versionCode ||
    chosen.sha256 !== deps.release.sha256 ||
    chosen.file !== deps.release.file
  ) {
    return refuse('not-evaluated', '评估结论与要安装的包不是同一份（versionCode / sha256 / file 不一致）')
  }
  const verified = verifyRelease(deps.release, deps.installed, deps.channel)
  if (!verified.ok) {
    return refuse('integrity', verified.problem)
  }
  try {
    const result = await deps.installer.install({ release: verified.release })
    return { ok: true, status: result.status }
  } catch (err) {
    return refuse('installer-failed', String(err).slice(0, 200))
  }
}
