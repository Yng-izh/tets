/**
 * snapshotBeforeDestructive —— 覆盖导入 / 清空历史前的「捕获 → 对账 → 提交 → 才放行」闭环。
 *
 * 契约（B05/B13/B24 的核心约束）：
 *   1. capture 失败/抛错 → 直接抛出，不跑 destructive op，不 commit。
 *   2. verify 失败（ok:false）或抛错 → discard 这一代暂存，抛出 SnapshotGuardError，不跑 destructive op。
 *   3. verify 通过 → commit 暂存代，再运行 destructive op。
 *   4. destructive op 本身抛错 → 原样向上抛；此时快照已 commit（符合「先护住旧数据，再动手」，
 *      不属于本函数职责内的失败）。
 *   4b. verify 通过后还要把**落盘**的 manifest 从存储读回再校验（D6/F5）：读不回 / 与 capture 返回值不一致 / 对账失败都拦截。
 *   5. 全程不吞异常：任何一步的 reject 都会从本函数 reject 出去。
 */

import { canonicalBytes } from './canonical.js'
import type { HashFn, LiveCounts, SnapshotManifest, SnapshotPort, VerifyFailure, VerifyResult } from './types.js'
import { verifySnapshot } from './verifySnapshot.js'
import type { DestructiveOperation } from './types.js'

export class SnapshotGuardError extends Error {
  readonly phase: 'capture' | 'verify'
  readonly verifyResult?: VerifyResult

  constructor(phase: 'capture' | 'verify', message: string, verifyResult?: VerifyResult) {
    super(message)
    this.name = 'SnapshotGuardError'
    this.phase = phase
    this.verifyResult = verifyResult
  }
}

export type SnapshotBeforeDestructiveDeps = {
  port: SnapshotPort
  hash: HashFn
  /** 捕获完成后立即重新读一遍现场计数，供 verify 的 expectedLive 使用（检测捕获期间的并发写）。 */
  readLiveCounts?: () => Promise<LiveCounts>
  onVerified?: (manifest: SnapshotManifest) => void
}

/**
 * @param operation 守护哪个破坏性操作（仅用于 capture 请求与日志，不改变逻辑分支）。
 * @param run 真正执行破坏性写入的函数；只有快照验证通过才会被调用。
 * @returns run() 的返回值。
 */
export const snapshotBeforeDestructive = async <T>(
  operation: DestructiveOperation,
  deps: SnapshotBeforeDestructiveDeps,
  run: () => Promise<T>
): Promise<T> => {
  const { port, hash, readLiveCounts, onVerified } = deps

  // 1) capture：失败直接向上抛，不做任何提交或清理（还没有东西可清理）。
  const manifest = await port.capture({ operation })

  // 2) verify：capture 产出的 manifest 必须能独立对账；任何失败都 discard + 抛错，绝不放行。
  let result: VerifyResult
  try {
    // 区分「没传 readLiveCounts」与「传了但读不到有效结果」：后者一律失败关闭，不能当成未提供。
    let expectedLive: LiveCounts | undefined
    if (readLiveCounts) {
      const live: unknown = await readLiveCounts()
      if (typeof live !== 'object' || live === null || Array.isArray(live)) {
        throw new TypeError('readLiveCounts returned a non-object result')
      }
      expectedLive = live as LiveCounts
    }
    result = await verifySnapshot(manifest, port, { hash, expectedLive })
    if (result.ok) {
      result = await verifyStoredManifest(port, manifest, { hash, expectedLive }, result)
    }
    // 空快照只有在调用方用现场计数交叉确认过「现场确实为空」时才可信；
    // 否则（例如 capture 枚举失败却返回空 manifest）会把空备份当成有效快照放行。
    if (result.ok && manifest.objects.length === 0 && expectedLive === undefined) {
      result = {
        ok: false,
        checkedObjects: result.checkedObjects,
        failures: [
          { code: 'live-mismatch', detail: 'empty snapshot requires readLiveCounts to confirm the live data is empty' },
        ],
      }
    }
  } catch (err) {
    await discardSafely(port, backupIdOf(manifest))
    throw new SnapshotGuardError(
      'verify',
      `snapshot verification threw before destructive op "${operation}": ${String(err)}`
    )
  }

  if (!result.ok) {
    await discardSafely(port, backupIdOf(manifest))
    const summary = result.failures.map((f) => `${f.code}:${f.detail}`).join('; ')
    throw new SnapshotGuardError(
      'verify',
      `snapshot verification failed before destructive op "${operation}" (${result.failures.length} failure(s)): ${summary}`,
      result
    )
  }

  // 3) commit：验证通过的代次才可以被当作「有效快照」。
  try {
    await port.commit(manifest.backupId)
  } catch (err) {
    // commit 失败：暂存代不可作为有效快照，丢弃后把原错误抛出；destructive op 不执行。
    await discardSafely(port, manifest.backupId)
    throw err
  }
  onVerified?.(manifest)

  // 4) 只有在快照确认落地之后，才允许真正执行破坏性操作。
  return run()
}

/**
 * D6/F5：capture 返回的是内存里的 manifest；将来恢复读的是落盘那份。commit 前把落盘的读回来：
 * 与已验证的 manifest canonical 字节完全一致才算数（一致则其对账结果等价，不必重读全部对象）；
 * 不一致说明落盘时被改动，对它重新对账并附上 manifest-divergent。
 */
const verifyStoredManifest = async (
  port: SnapshotPort,
  captured: SnapshotManifest,
  opts: { hash: HashFn; expectedLive: LiveCounts | undefined },
  passed: VerifyResult
): Promise<VerifyResult> => {
  const bad = (code: VerifyFailure['code'], detail: string): VerifyResult => ({
    ok: false,
    checkedObjects: passed.checkedObjects,
    failures: [{ code, detail }],
  })
  let stored: SnapshotManifest | undefined
  try {
    stored = await port.readManifest(captured.backupId)
  } catch (err) {
    return bad('manifest-unreadable', `readManifest threw: ${String(err).slice(0, 120)}`)
  }
  if (typeof stored !== 'object' || stored === null) {
    return bad('manifest-unreadable', 'stored manifest is missing')
  }
  const a = canonicalBytes(captured)
  const b = canonicalBytes(stored)
  if (a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i])) {return passed}
  const again = await verifySnapshot(stored, port, opts)
  return {
    ok: false,
    checkedObjects: again.checkedObjects,
    failures: [...again.failures, { code: 'manifest-divergent', detail: 'stored manifest differs from the captured manifest' }],
  }
}

const backupIdOf = (manifest: SnapshotManifest | null | undefined): string =>
  typeof manifest?.backupId === 'string' ? manifest.backupId : ''

/** discard 本身失败不应掩盖真正的验证失败；吞掉 discard 的异常，只记录。 */
const discardSafely = async (port: SnapshotPort, backupId: string): Promise<void> => {
  if (!backupId) {return}
  try {
    await port.discard(backupId)
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[dp-1] snapshot discard failed (non-fatal, original verify failure still applies)', err)
  }
}
