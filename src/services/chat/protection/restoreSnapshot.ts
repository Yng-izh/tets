/**
 * P3-f：恢复快照（先验证 → 留回滚点 → 暂存 → 暂存校验 → 原子提交）。
 *   0 admit    ：W9-03 新增。删除墓碑 / 密钥擦除 / 账号 scope 判定（10 §5.6、DS06/DS07、B12/B14）。
 *                墓碑命中的对象**逐对象丢弃**（不写回 = 不复活）；密钥版本已被擦除、scope 不符、
 *                判定不了（没有墓碑来源 / 没有密钥环 / 归属未知）一律拒绝整次恢复 —— 失败关闭。
 *                旧归档（没有 `scopeId` 或只有设备全局占位符）走**显式归属迁移**：首次恢复认领到
 *                当前账号并把这次决定落盘，之后的恢复按认领结果判定（见 `evaluateRestoreAdmission`）。
 *   1 preview  ：读落盘 manifest，校验摘要与全部对象 sha256（previewRestore）。失败 → 不碰任何东西。
 *   2 guard    ：对「当前现场」再做一次快照（pre-restore 回滚点）。失败（含配额）→ 停止，现场与旧快照原样。
 *   3 stage    ：再读一次 manifest 比对（F5 读回）；逐对象二次读取 + sha256 → 写入 staging。失败 → 丢弃 staging。
 *   4 verify-staged：读回 staging，计数与逐对象 sha256 对账；缺失对象不得被伪造成字节。
 *   5 commit   ：一个事务替换正式数据；失败整体回滚。回滚点始终保留，不自动删除。
 * 缺失附件（manifest.missingObjects）原样保持「缺图」状态：会话仍引用它，files 里没有对应字节。
 *
 * 为什么第 0 阶段必须在预览**之前**：预览会为了对账去解每一个对象。密钥版本已被擦除的那一代，
 * 解开就会失败在「解不开」上，用户看到的是「快照损坏」；而真相是「这一份按注销合同被擦除了，
 * 不得恢复」。判定先行，才能给出正确且不撒谎的理由，也才能在一次都不碰归档的前提下拒绝。
 */
import { canonicalBytes } from './canonical.js'
import {
  assertRestoreAllowed,
  DeletionContractError,
  evaluateRestoreGate,
  type DeletionContractCode,
  type RestoreGateVerdict,
  type SealedGenerationRef,
} from './deletionContract.js'
import { DEVICE_SCOPE_ID, readLiveCountsFrom, type LiveSource } from './idbAdapter.js'
import { previewRestore } from './restorePreview.js'
import { RestoreError, type GenerationInfo, type RestorePhase, type RestoreTarget, type SnapshotCatalog } from './restoreTypes.js'
import { assertScopeMatches, normalizeScopeId, ScopeIsolationError } from './scopeIsolation.js'
import type { HashFn, SnapshotManifest, SnapshotMissingEntry, SnapshotObjectEntry } from './types.js'

// ───────────────────────── W9-03：删除 / 擦除 / 归属判定（第 0 阶段） ─────────────────────────

/**
 * 一次「这个账号拥有这份归档」的显式认领决定。
 *
 * 旧客户端没有账号概念（`manifest.scopeId` 字段都不存在，或只有 `device-global` 这个占位符），
 * 一刀切拒绝会让老用户升级后**无法恢复自己的快照**；一刀切放行则等于没有隔离。10 §5.6 的折中：
 * 首次恢复时显式认领到当前账号，并**把这次决定写下来**（审计可回答「这份归档从哪一时刻起属于谁」），
 * 之后按认领结果判定 —— 换个账号再恢复就必然 `scope-mismatch`。
 */
export type RestoreScopeClaim = {
  scopeId: string
  /** 认领时刻（毫秒），由调用方注入时钟。 */
  claimedAt: number
  /** 归档原本的声明，写进记录便于审计区分两种旧形态。 */
  origin: 'missing-scope' | 'device-global'
}

const CLAIM_ORIGINS: readonly RestoreScopeClaim['origin'][] = ['missing-scope', 'device-global']

/**
 * 校验认领记录。认领是**归属事实**，读回时逐字段重校验：落盘字节可能来自未知版本或被手改，
 * 「按现有字段尽量读」等于给跨账号恢复开后门。
 */
export const readScopeClaim = (raw: unknown): RestoreScopeClaim => {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('scope claim must be an object')
  }
  const source = raw as { scopeId?: unknown; claimedAt?: unknown; origin?: unknown }
  const scopeId = normalizeScopeId(source.scopeId)
  if (scopeId === null) {
    throw new Error('scope claim does not identify an account scope')
  }
  if (typeof source.claimedAt !== 'number' || !Number.isFinite(source.claimedAt)) {
    throw new Error('scope claim has no finite claimedAt')
  }
  if (!CLAIM_ORIGINS.includes(source.origin as RestoreScopeClaim['origin'])) {
    throw new Error('scope claim has an unknown origin')
  }
  return { scopeId, claimedAt: source.claimedAt, origin: source.origin as RestoreScopeClaim['origin'] }
}

/** 认领决策的落盘端口。没有它 = 旧归档无法完成归属迁移 ⇒ 拒绝恢复（不猜归属）。 */
export type RestoreScopeClaimPort = {
  readScopeClaim(backupId: string): Promise<RestoreScopeClaim | undefined>
  /** 写入必须是**一次性**的：已有不同 scope 的认领时实现方必须抛错，不得覆盖（覆盖 = 转移归属）。 */
  writeScopeClaim(backupId: string, claim: RestoreScopeClaim): Promise<void>
}

/**
 * 密钥环可读性端口：只回答「这个版本的密钥材料还在不在」。
 * 端口故障必须上抛（由调用方折成 `key-ring-unreadable`），**不得**吞成「已擦除」或「还在」。
 */
export type RestoreKeyRingPort = {
  readKeyMaterial(keyVersion: string): Promise<string | undefined>
}

/** 恢复判定上下文。`protection` 缺省 **不是**「放行」，而是 `protection-unconfigured` 失败关闭。 */
export type RestoreProtectionDeps = {
  /** 当前活动账号 scope；未知 ⇒ 拒绝（不回落成任何默认账号）。 */
  activeScopeId: unknown
  /**
   * 墓碑（落盘字节一律重新校验，见 `deletionContract.tombstoneIndex`）。
   * 空数组是「明确声明本机没有永久删除记录」；`undefined` 只能由调用方在类型外表达 —— 那种情况
   * 一律当作判定不了（`restoreIdb.restoreFromIdb` 会直接拒绝）。
   */
  tombstones: readonly unknown[]
  scopeClaims?: RestoreScopeClaimPort
  keyRing?: RestoreKeyRingPort
}

export type RestoreAdmissionInput = {
  /** 正在恢复的那一代（也是「选定的代」）。 */
  backupId: string
  activeScopeId: unknown
  /** 归档自带的 scope 声明（缺失 / `device-global` 占位符 = 需要归属迁移）。 */
  archiveScopeId: unknown
  objectIds: readonly string[]
  /** 全部可恢复代及其密钥版本声明（gate 用来判「整份归档是否还解得开」）。 */
  generations: readonly SealedGenerationRef[]
  tombstones: readonly unknown[]
  availableKeyVersions: readonly string[] | undefined
  /** 已记录的认领决策（没有 = 还没认领过）。 */
  claim: RestoreScopeClaim | undefined
  /** 是否具备落盘认领决策的能力。 */
  claimPortAvailable: boolean
  /** 认领时间戳（调用方注入时钟）。 */
  claimedAt: number
}

export type RestoreAdmission = {
  /** 与 `deletionContract.RestoreGateVerdict` 同形，可直接交给 `assertRestoreAllowed`。 */
  verdict: RestoreGateVerdict
  /** 判定用的归属 scope（认领之后 = 当前账号）。 */
  archiveScopeId: string | null
  /** 首次恢复旧归档时需要落盘的一次性认领决策。 */
  claim?: RestoreScopeClaim
}

export type RestoreAdmissionFn = (input: RestoreAdmissionInput) => Promise<RestoreAdmission>

const isDeviceGlobalScope = (raw: unknown): boolean =>
  typeof raw === 'string' && raw.trim() === DEVICE_SCOPE_ID

/** 归属判定用 `assertScopeMatches`（同一套口径：未知 / 跨账号都拒），把它的错误码折成判定理由。 */
const scopeReason = (declared: string | null, active: unknown): 'scope-unknown' | 'scope-mismatch' | null => {
  try {
    assertScopeMatches(declared, active, 'restore archive')
    return null
  } catch (err) {
    if (err instanceof ScopeIsolationError) {
      return err.code === 'scope-mismatch' ? 'scope-mismatch' : 'scope-unknown'
    }
    throw err
  }
}

/**
 * 默认判定：scope 闸 + 墓碑闸 + 密钥闸，三道都过才允许写回。
 *
 * 返回判定而不抛错（与 `evaluateRestoreGate` 同风格），让 UI 一次列出全部拒绝理由；
 * 真正执行恢复的一方必须调 `assertRestoreAllowed(verdict)`（见 `runRestore`），否则等于没这道门。
 */
export const evaluateRestoreAdmission: RestoreAdmissionFn = async (input) => {
  const declared = normalizeScopeId(input.archiveScopeId)
  const placeholder = isDeviceGlobalScope(input.archiveScopeId)
  // 「没声明归属」的两种旧形态：字段缺省 / 只有设备全局占位符。两者都要走显式认领。
  const unclaimed = declared === null || placeholder
  const active = normalizeScopeId(input.activeScopeId)
  const extra: DeletionContractCode[] = []
  let effective: string | null = null
  let claim: RestoreScopeClaim | undefined

  if (input.claim !== undefined) {
    // 已认领：认领记录是归属事实来源。归档自称的 scope 与认领记录矛盾 ⇒ 两份归属都不可信。
    if (!unclaimed && declared !== input.claim.scopeId) {
      extra.push('scope-mismatch')
    }
    effective = input.claim.scopeId
  } else if (!unclaimed) {
    effective = declared
  } else if (active === null) {
    // 不知道现在是谁 ⇒ 认给谁都是猜（可能把 A 的旧归档认给 B）。
    extra.push('scope-unknown')
  } else if (!input.claimPortAvailable) {
    // 能认领但记不下来 ⇒ 这个决定没有证据，下次可能被另一个账号重新认领。宁可拒绝。
    extra.push('scope-unknown')
  } else {
    effective = active
    claim = { scopeId: active, claimedAt: input.claimedAt, origin: placeholder ? 'device-global' : 'missing-scope' }
  }

  const scope = effective === null ? null : scopeReason(effective, input.activeScopeId)
  const gate = evaluateRestoreGate({
    activeScopeId: input.activeScopeId,
    archiveScopeId: effective,
    objectIds: input.objectIds,
    generations: input.generations,
    chosenBackupId: input.backupId,
    tombstones: input.tombstones,
    availableKeyVersions: input.availableKeyVersions,
  })
  const reasons = [...new Set<DeletionContractCode>([...extra, ...(scope === null ? [] : [scope]), ...gate.reasons])]
  const allowed = reasons.length === 0
  return {
    verdict: {
      allowed,
      reasons,
      scopeId: active,
      // 未通过时一律不给「可恢复对象」：调用方拿到非空列表就不能被误当成可以写回。
      restoredObjectIds: allowed ? gate.restoredObjectIds : [],
      droppedObjectIds: gate.droppedObjectIds,
      droppedGenerations: gate.droppedGenerations,
    },
    archiveScopeId: effective,
    ...(claim === undefined ? {} : { claim }),
  }
}

/** 快照目录可额外提供的判定上下文（`restoreIdb.openIdbSnapshotCatalog` 实现它）。 */
export type RestoreProtectionCatalog = {
  restoreProtection(): Promise<RestoreProtectionDeps>
}

// ───────────────────────── 恢复流程本体 ─────────────────────────

export type RestoreDeps = {
  catalog: SnapshotCatalog
  target: RestoreTarget
  hash: HashFn
  /** 调用方装配的「恢复前快照」守卫（操作名 pre-restore）；只有它通过才会继续。 */
  guard: <T>(run: () => Promise<T>) => Promise<T>
  /** 可选：提交后用现场读取端口做计数对账。 */
  live?: LiveSource
  /**
   * W9-03：删除 / 擦除 / 账号归属的判定上下文。缺省时从 `catalog.restoreProtection()`
   * 取（`restoreIdb` 的目录句柄提供）；两者都没有 ⇒ `protection-unconfigured` **拒绝恢复**。
   */
  protection?: RestoreProtectionDeps
  /** 判定时钟（认领决策的时间戳）。注入以便测试可预期。 */
  now?: () => number
  /** 判定函数。缺省 = `evaluateRestoreAdmission`（墓碑 + 密钥 + scope 三道闸）；换掉即换掉整道门。 */
  admission?: RestoreAdmissionFn
}

export type RestoreResult = {
  ok: true
  snapshotId: string
  rollbackPointIds: string[]
  restored: { sessions: number; files: number; missingFiles: number }
  /** W9-03：这次恢复的归属判定结果（审计要能回答「为什么少了这些对象」）。 */
  protection: {
    /** 判定用的归属 scope；null = 判定不了（正常路径不会返回）。 */
    archiveScopeId: string | null
    /** 这次恢复是否为旧归档落盘了归属认领。 */
    claimed: boolean
    /** 因墓碑被丢弃、没有写回的对象（= 未被复活）。 */
    droppedObjectIds: readonly string[]
  }
}

const decoder = new TextDecoder()
/** 两份 manifest 的 canonical 串（仅用于判断读回是否一致）。 */
const sameManifest = (a: SnapshotManifest, b: SnapshotManifest): boolean =>
  decoder.decode(canonicalBytes(a)) === decoder.decode(canonicalBytes(b))

const fail = (phase: RestorePhase, code: string, detail: string, rollback: readonly string[], cause?: unknown): RestoreError => {
  const err = new RestoreError(phase, code, detail, cause === undefined ? undefined : { cause })
  err.rollbackPointIds = rollback
  return err
}

const committedIds = async (catalog: SnapshotCatalog): Promise<Set<string>> =>
  new Set((await catalog.listGenerations()).filter((g) => g.state === 'committed').map((g) => g.backupId))

/** 文件对象不存 MIME：从引用它的会话消息里取（db.ts updateStagingFileTypes 同口径）；没人引用则为空串。 */
const mimeIndex = (sessions: readonly unknown[]): Map<string, string> => {
  const out = new Map<string, string>()
  for (const s of sessions) {
    const messages = (s as { messages?: unknown }).messages
    if (!Array.isArray(messages)) {continue}
    for (const m of messages as Array<{ role?: unknown; files?: unknown }>) {
      if (m?.role !== 'user' || !Array.isArray(m.files)) {continue}
      for (const f of m.files as Array<{ id?: unknown; mimeType?: unknown }>) {
        if (typeof f?.id === 'string' && typeof f.mimeType === 'string' && !out.has(f.id)) {out.set(f.id, f.mimeType)}
      }
    }
  }
  return out
}

const readVerified = async (
  deps: RestoreDeps,
  manifest: SnapshotManifest,
  entry: SnapshotObjectEntry,
  rollback: readonly string[]
): Promise<Uint8Array> => {
  const bytes = await deps.catalog.readObject(manifest.backupId, entry.id)
  if (!(bytes instanceof Uint8Array)) {throw fail('stage', 'object-missing', entry.id.slice(0, 60), rollback)}
  if (bytes.byteLength !== entry.byteLength) {throw fail('stage', 'length-mismatch', entry.id.slice(0, 60), rollback)}
  if ((await deps.hash(bytes)) !== entry.sha256) {throw fail('stage', 'hash-mismatch', entry.id.slice(0, 60), rollback)}
  return bytes
}

/** 只暂存**判定允许写回**的对象（墓碑命中的已经不在 `objects` 里，因此不会被复活）。 */
const stageAll = async (
  deps: RestoreDeps,
  manifest: SnapshotManifest,
  objects: readonly SnapshotObjectEntry[],
  rollback: readonly string[]
): Promise<void> => {
  const { target } = deps
  await target.clearStaging()
  const sessions: unknown[] = []
  const files: Array<{ entry: SnapshotObjectEntry; bytes: Uint8Array }> = []
  for (const entry of objects) {
    if (entry.kind === 'asset') {throw fail('stage', 'unsupported-kind', entry.id.slice(0, 60), rollback)}
    const bytes = await readVerified(deps, manifest, entry, rollback)
    if (entry.kind === 'file') {
      files.push({ entry, bytes })
      continue
    }
    try {
      const session: unknown = JSON.parse(decoder.decode(bytes))
      sessions.push(session)
      await target.stageSession(entry.id.slice('session:'.length), session)
    } catch (err) {
      throw fail('stage', 'stage-failed', entry.id.slice(0, 60), rollback, err)
    }
  }
  const mimes = mimeIndex(sessions)
  for (const { entry, bytes } of files) {
    const id = entry.id.slice('file:'.length)
    try {
      await target.stageFile(id, bytes, mimes.get(id) ?? '')
    } catch (err) {
      throw fail('stage', 'stage-failed', entry.id.slice(0, 60), rollback, err)
    }
  }
}

const sortedEq = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i])

const verifyStaged = async (
  deps: RestoreDeps,
  objects: readonly SnapshotObjectEntry[],
  manifest: SnapshotManifest,
  rollback: readonly string[]
): Promise<void> => {
  const { target, hash } = deps
  const bad = (code: string, detail: string): RestoreError => fail('verify-staged', code, detail, rollback)
  const want = (kind: 'session' | 'file'): SnapshotObjectEntry[] => objects.filter((o) => o.kind === kind)
  const sIds = await target.listStagedSessionIds()
  const fIds = await target.listStagedFileIds()
  if (!sortedEq(sIds, want('session').map((o) => o.id.slice(8)))) {
    throw bad('count-mismatch', `sessions staged=${sIds.length} allowed=${want('session').length}`)
  }
  if (!sortedEq(fIds, want('file').map((o) => o.id.slice(5)))) {
    throw bad('count-mismatch', `files staged=${fIds.length} allowed=${want('file').length}`)
  }
  // 缺失对象不得出现在 staging 里（不伪造字节）。被墓碑丢弃、因而没要求暂存的同样不许出现。
  for (const m of manifest.missingObjects ?? []) {
    if (fIds.includes(m.id.slice(5))) {throw bad('forged-missing', m.id.slice(0, 60))}
  }
  for (const entry of want('session')) {
    const s = await target.readStagedSession(entry.id.slice(8))
    if (s === undefined || (await hash(canonicalBytes(s))) !== entry.sha256) {throw bad('hash-mismatch', entry.id.slice(0, 60))}
  }
  for (const entry of want('file')) {
    const bytes = await target.readStagedFile(entry.id.slice(5))
    if (!(bytes instanceof Uint8Array) || (await hash(bytes)) !== entry.sha256) {
      throw bad('hash-mismatch', entry.id.slice(0, 60))
    }
  }
}

/**
 * 写回后仍需「缺图」的那些条目：引用它的会话全部被墓碑丢弃时，这条 missing 也不再出现在现场
 * （现场计数由 `readLiveCountsFrom` 从存活会话重新数出来，两边必须同口径）。
 */
const missingFor = (manifest: SnapshotManifest, objects: readonly SnapshotObjectEntry[]): SnapshotMissingEntry[] => {
  const sessions = new Set(objects.filter((o) => o.kind === 'session').map((o) => o.id))
  return (manifest.missingObjects ?? []).filter((entry) => entry.referencedBy.some((id) => sessions.has(id)))
}

const newRollbackPoints = async (catalog: SnapshotCatalog, before: ReadonlySet<string>): Promise<string[]> =>
  [...(await committedIds(catalog))].filter((id) => !before.has(id))

const bestEffort = async (fn: () => Promise<void>): Promise<void> => {
  try {
    await fn()
  } catch {
    // 清理失败不得掩盖原始错误；残留的 staging 下次 clearStaging 会清掉，且不影响正式数据。
  }
}

// ───────────────────────── 第 0 阶段：判定 ─────────────────────────

/** `manifest.encryption.keyVersion` 的判定口径：`null` = 明文代；`undefined` = 归档没声明（判定不了）。 */
const declaredKeyVersion = (manifest: SnapshotManifest | undefined): string | null | undefined => {
  if (manifest === undefined) {return undefined}
  const encryption = (manifest as { encryption?: unknown }).encryption
  if (encryption === null || typeof encryption !== 'object') {return undefined}
  const keyVersion = (encryption as { keyVersion?: unknown }).keyVersion
  if (keyVersion === null) {return null}
  return typeof keyVersion === 'string' && keyVersion !== '' ? keyVersion : undefined
}

/**
 * 当前密钥环里**还读得出材料**的版本号。
 *
 * 只问归档实际声明过的那些版本（端口没有枚举能力，见 `snapshotKeyManager.openHostSnapshotSecureStore`）。
 * 密钥环端口缺失 ⇒ 返回 `undefined` ⇒ gate 报 `key-ring-unreadable`；端口抛错同样折成 `undefined` ——
 * 两种情况都是「无法排除已被擦除」，正确处置是拒绝，而不是假设「没被擦」。
 */
const readableKeyVersions = async (
  keyRing: RestoreKeyRingPort | undefined,
  generations: readonly SealedGenerationRef[]
): Promise<readonly string[] | undefined> => {
  if (keyRing === undefined) {return undefined}
  const wanted = [...new Set(generations.map((g) => g.keyVersion))].filter(
    (v): v is string => typeof v === 'string' && v !== ''
  )
  try {
    const available: string[] = []
    for (const version of wanted) {
      const material = await keyRing.readKeyMaterial(version)
      if (typeof material === 'string' && material.length > 0) {available.push(version)}
    }
    return available
  } catch {
    return undefined
  }
}

/** 只有 manifest 读得出来、且已提交的代才可能是恢复候选（读不出 manifest 的代本来也恢复不了）。 */
const restorableGenerations = (gens: readonly GenerationInfo[]): SealedGenerationRef[] =>
  gens
    .filter((g) => g.state === 'committed' && g.manifest !== undefined)
    .map((g) => ({ backupId: g.backupId, keyVersion: declaredKeyVersion(g.manifest) }))

const resolveProtection = async (deps: RestoreDeps): Promise<RestoreProtectionDeps> => {
  if (deps.protection !== undefined) {return deps.protection}
  const capability = (deps.catalog as Partial<RestoreProtectionCatalog>).restoreProtection
  if (typeof capability === 'function') {return await capability.call(deps.catalog)}
  throw fail(
    'preview',
    'protection-unconfigured',
    'restore requires a deletion/scope protection context (no deps.protection and the catalog offers none)',
    []
  )
}

const admissionFor = async (
  deps: RestoreDeps,
  protection: RestoreProtectionDeps,
  gens: readonly GenerationInfo[],
  manifest: SnapshotManifest
): Promise<RestoreAdmission> => {
  const evaluate = deps.admission ?? evaluateRestoreAdmission
  const generations = restorableGenerations(gens)
  const claimPort = protection.scopeClaims
  const claim = claimPort === undefined ? undefined : await claimPort.readScopeClaim(manifest.backupId)
  return await evaluate({
    backupId: manifest.backupId,
    activeScopeId: protection.activeScopeId,
    archiveScopeId: manifest.scopeId,
    objectIds: manifest.objects.map((o) => o.id),
    generations,
    tombstones: protection.tombstones,
    availableKeyVersions: await readableKeyVersions(protection.keyRing, generations),
    claim,
    claimPortAvailable: claimPort !== undefined,
    claimedAt: (deps.now ?? Date.now)(),
  })
}

/** 未通过就抛：这里调的是 W8-14 的 `assertRestoreAllowed`，与合同层同一道门。 */
const assertAdmitted = (admission: RestoreAdmission, rollback: readonly string[]): void => {
  try {
    assertRestoreAllowed(admission.verdict)
  } catch (err) {
    if (err instanceof DeletionContractError) {
      throw fail('preview', err.code, `${err.message}; scope=${String(admission.archiveScopeId)}`, rollback, err)
    }
    throw err
  }
}

const runRestore = async (
  snapshotId: string,
  gens: readonly GenerationInfo[],
  protection: RestoreProtectionDeps,
  deps: RestoreDeps
): Promise<RestoreResult> => {
  const { catalog, target } = deps
  const preview = await previewRestore(snapshotId, { catalog, hash: deps.hash })
  const manifest = preview.manifest

  // 第 0 阶段：判定先行（不给判定就不许写回）。判定失败时还没留回滚点，快照库与现场都原样。
  let admission: RestoreAdmission
  try {
    admission = await admissionFor(deps, protection, gens, manifest)
  } catch (err) {
    if (err instanceof RestoreError) {throw err}
    throw fail('preview', 'protection-unavailable', String(err).slice(0, 200), [], err)
  }
  assertAdmitted(admission, [])

  const allowed = new Set(admission.verdict.restoredObjectIds)
  const objects = manifest.objects.filter((entry) => allowed.has(entry.id))
  const before = await committedIds(catalog)
  try {
    await deps.guard(async () => {})
  } catch (err) {
    const made = await newRollbackPoints(catalog, before)
    const code = (err as { name?: string }).name === 'SnapshotGuardError' ? 'guard-rejected' : 'guard-failed'
    throw fail('guard', code, String(err).slice(0, 200), made, err)
  }
  const rollback = await newRollbackPoints(catalog, before)
  try {
    const again = await catalog.readManifest(snapshotId)
    if (!again || !sameManifest(again, manifest)) {throw fail('stage', 'manifest-divergent', snapshotId, rollback)}
    await stageAll(deps, manifest, objects, rollback)
    await verifyStaged(deps, objects, manifest, rollback)
  } catch (err) {
    await bestEffort(() => target.discardStaging())
    throw err instanceof RestoreError ? err : fail('stage', 'stage-failed', String(err).slice(0, 200), rollback, err)
  }
  let counts: { sessions: number; files: number }
  try {
    counts = await target.commitStaged()
  } catch (err) {
    await bestEffort(() => target.discardStaging())
    throw fail('commit', 'commit-failed', String(err).slice(0, 200), rollback, err)
  }
  // 归属认领落盘放在提交**之后**：提交失败（现场原样）时不留任何归属痕迹。
  // 代价写在报告里：提交成功而认领写失败 ⇒ post-commit 报错，数据已在，归属没记下来。
  if (admission.claim !== undefined) {
    try {
      const claimPort = protection.scopeClaims
      if (claimPort === undefined) {throw new Error('no scope claim port')}
      await claimPort.writeScopeClaim(snapshotId, admission.claim)
    } catch (err) {
      throw fail('post-commit', 'scope-claim-failed', String(err).slice(0, 200), rollback, err)
    }
  }
  const missing = missingFor(manifest, objects)
  await postCommitCheck(deps, objects, counts, missing, rollback)
  return {
    ok: true,
    snapshotId,
    rollbackPointIds: rollback,
    restored: { sessions: counts.sessions, files: counts.files, missingFiles: missing.length },
    protection: {
      archiveScopeId: admission.archiveScopeId,
      claimed: admission.claim !== undefined,
      droppedObjectIds: admission.verdict.droppedObjectIds,
    },
  }
}

const postCommitCheck = async (
  deps: RestoreDeps,
  objects: readonly SnapshotObjectEntry[],
  counts: { sessions: number; files: number },
  missing: readonly SnapshotMissingEntry[],
  rollback: readonly string[]
): Promise<void> => {
  const wantSessions = objects.filter((o) => o.kind === 'session').length
  const wantFiles = objects.filter((o) => o.kind === 'file').length
  if (counts.sessions !== wantSessions || counts.files !== wantFiles) {
    throw fail('post-commit', 'count-mismatch', `committed ${counts.sessions}/${counts.files}`, rollback)
  }
  if (!deps.live) {return}
  const live = await readLiveCountsFrom(deps.live)
  if (live.sessions !== counts.sessions || live.files !== counts.files || live.missingFiles !== missing.length) {
    throw fail('post-commit', 'live-mismatch', `live ${live.sessions}/${live.files}/${live.missingFiles}`, rollback)
  }
}

/**
 * 恢复快照。除 post-commit 阶段外，任一阶段失败都保证正式数据原样；回滚点（pre-restore）一经落盘就保留。
 * 恢复期间源快照被临时标记为受保护，避免回滚点提交时的剪枝把它挤掉；结束后还原原标记。
 *
 * W9-03：开始动手前必须先拿到判定上下文（删除墓碑 / 密钥 / 账号归属），拿不到就什么都不做。
 */
export const restoreSnapshot = async (snapshotId: string, deps: RestoreDeps): Promise<RestoreResult> => {
  const protection = await resolveProtection(deps)
  const gens = await deps.catalog.listGenerations()
  const gen = gens.find((g) => g.backupId === snapshotId)
  const wasProtected = gen?.protected === true
  if (gen && gen.state === 'committed' && !wasProtected) {await deps.catalog.setProtected(snapshotId, true)}
  try {
    return await runRestore(snapshotId, gens, protection, deps)
  } finally {
    if (gen && gen.state === 'committed' && !wasProtected) {
      await bestEffort(() => deps.catalog.setProtected(snapshotId, false))
    }
  }
}
