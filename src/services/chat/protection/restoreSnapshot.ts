/**
 * P3-f：恢复快照（先验证 → 留回滚点 → 暂存 → 暂存校验 → 原子提交）。
 *   1 preview  ：读落盘 manifest，校验摘要与全部对象 sha256（previewRestore）。失败 → 不碰任何东西。
 *   2 guard    ：对「当前现场」再做一次快照（pre-restore 回滚点）。失败（含配额）→ 停止，现场与旧快照原样。
 *   3 stage    ：再读一次 manifest 比对（F5 读回）；逐对象二次读取 + sha256 → 写入 staging。失败 → 丢弃 staging。
 *   4 verify-staged：读回 staging，计数与逐对象 sha256 与 manifest 对账；缺失对象不得被伪造成字节。
 *   5 commit   ：一个事务替换正式数据；失败整体回滚。回滚点始终保留，不自动删除。
 * 缺失附件（manifest.missingObjects）原样保持「缺图」状态：会话仍引用它，files 里没有对应字节。
 */
import { canonicalBytes } from './canonical.js'
import { readLiveCountsFrom, type LiveSource } from './idbAdapter.js'
import { previewRestore } from './restorePreview.js'
import { RestoreError, type RestorePhase, type RestoreTarget, type SnapshotCatalog } from './restoreTypes.js'
import type { HashFn, SnapshotManifest, SnapshotObjectEntry } from './types.js'

export type RestoreDeps = {
  catalog: SnapshotCatalog
  target: RestoreTarget
  hash: HashFn
  /** 调用方装配的「恢复前快照」守卫（操作名 pre-restore）；只有它通过才会继续。 */
  guard: <T>(run: () => Promise<T>) => Promise<T>
  /** 可选：提交后用现场读取端口做计数对账。 */
  live?: LiveSource
}

export type RestoreResult = {
  ok: true
  snapshotId: string
  rollbackPointIds: string[]
  restored: { sessions: number; files: number; missingFiles: number }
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

const stageAll = async (deps: RestoreDeps, manifest: SnapshotManifest, rollback: readonly string[]): Promise<void> => {
  const { target } = deps
  await target.clearStaging()
  const sessions: unknown[] = []
  const files: Array<{ entry: SnapshotObjectEntry; bytes: Uint8Array }> = []
  for (const entry of manifest.objects) {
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

const verifyStaged = async (deps: RestoreDeps, manifest: SnapshotManifest, rollback: readonly string[]): Promise<void> => {
  const { target, hash } = deps
  const bad = (code: string, detail: string): RestoreError => fail('verify-staged', code, detail, rollback)
  const want = (kind: 'session' | 'file'): SnapshotObjectEntry[] => manifest.objects.filter((o) => o.kind === kind)
  const sIds = await target.listStagedSessionIds()
  const fIds = await target.listStagedFileIds()
  if (!sortedEq(sIds, want('session').map((o) => o.id.slice(8)))) {
    throw bad('count-mismatch', `sessions staged=${sIds.length} manifest=${manifest.recordCounts.sessions}`)
  }
  if (!sortedEq(fIds, want('file').map((o) => o.id.slice(5)))) {
    throw bad('count-mismatch', `files staged=${fIds.length} manifest=${manifest.recordCounts.files}`)
  }
  // 缺失对象不得出现在 staging 里（不伪造字节）。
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

const newRollbackPoints = async (catalog: SnapshotCatalog, before: ReadonlySet<string>): Promise<string[]> =>
  [...(await committedIds(catalog))].filter((id) => !before.has(id))

const bestEffort = async (fn: () => Promise<void>): Promise<void> => {
  try {
    await fn()
  } catch {
    // 清理失败不得掩盖原始错误；残留的 staging 下次 clearStaging 会清掉，且不影响正式数据。
  }
}

const runRestore = async (snapshotId: string, deps: RestoreDeps): Promise<RestoreResult> => {
  const { catalog, target } = deps
  const preview = await previewRestore(snapshotId, { catalog, hash: deps.hash })
  const manifest = preview.manifest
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
    await stageAll(deps, manifest, rollback)
    await verifyStaged(deps, manifest, rollback)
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
  await postCommitCheck(deps, manifest, counts, rollback)
  return {
    ok: true,
    snapshotId,
    rollbackPointIds: rollback,
    restored: { sessions: counts.sessions, files: counts.files, missingFiles: manifest.missingObjects?.length ?? 0 },
  }
}

const postCommitCheck = async (
  deps: RestoreDeps,
  manifest: SnapshotManifest,
  counts: { sessions: number; files: number },
  rollback: readonly string[]
): Promise<void> => {
  if (counts.sessions !== manifest.recordCounts.sessions || counts.files !== manifest.recordCounts.files) {
    throw fail('post-commit', 'count-mismatch', `committed ${counts.sessions}/${counts.files}`, rollback)
  }
  if (!deps.live) {return}
  const live = await readLiveCountsFrom(deps.live)
  const wantMissing = manifest.missingObjects?.length ?? 0
  if (live.sessions !== counts.sessions || live.files !== counts.files || live.missingFiles !== wantMissing) {
    throw fail('post-commit', 'live-mismatch', `live ${live.sessions}/${live.files}/${live.missingFiles}`, rollback)
  }
}

/**
 * 恢复快照。除 post-commit 阶段外，任一阶段失败都保证正式数据原样；回滚点（pre-restore）一经落盘就保留。
 * 恢复期间源快照被临时标记为受保护，避免回滚点提交时的剪枝把它挤掉；结束后还原原标记。
 */
export const restoreSnapshot = async (snapshotId: string, deps: RestoreDeps): Promise<RestoreResult> => {
  const gen = (await deps.catalog.listGenerations()).find((g) => g.backupId === snapshotId)
  const wasProtected = gen?.protected === true
  if (gen && gen.state === 'committed' && !wasProtected) {await deps.catalog.setProtected(snapshotId, true)}
  try {
    return await runRestore(snapshotId, deps)
  } finally {
    if (gen && gen.state === 'committed' && !wasProtected) {
      await bestEffort(() => deps.catalog.setProtected(snapshotId, false))
    }
  }
}
