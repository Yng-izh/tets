/**
 * P3-f：恢复预览（只读，不写任何东西）。
 * 先读落盘 manifest（只读一次）→ 全量校验 manifest 摘要与每个对象 sha256/长度 → 与现场逐对象比对出差异。
 * 任何校验失败都抛 RestoreError('preview')，不返回「部分可用」。
 */
import { canonicalBytes } from './canonical.js'
import type { LiveSource } from './idbAdapter.js'
import { RestoreError, type SnapshotCatalog } from './restoreTypes.js'
import type { HashFn, SnapshotManifest } from './types.js'
import { verifySnapshot } from './verifySnapshot.js'

export type DiffCount = { added: number; removed: number; changed: number; same: number }

export type RestorePreview = {
  snapshotId: string
  manifest: SnapshotManifest
  checkedObjects: number
  counts: { sessions: number; files: number; missing: number; messages: number }
  /** 没提供现场端口时为 null（不猜）。added=快照有现场无；removed=现场有快照无（恢复后会消失）。 */
  diff: { sessions: DiffCount; files: DiffCount } | null
}

export type PreviewDeps = {
  catalog: Pick<SnapshotCatalog, 'listGenerations' | 'readManifest' | 'readObject'>
  hash: HashFn
  live?: LiveSource
}

const diffKind = async (
  kind: 'session' | 'file',
  manifest: SnapshotManifest,
  liveIds: readonly string[],
  digestOf: (id: string) => Promise<string>
): Promise<DiffCount> => {
  const snap = new Map(manifest.objects.filter((o) => o.kind === kind).map((o) => [o.id, o.sha256]))
  const out: DiffCount = { added: 0, removed: 0, changed: 0, same: 0 }
  const seen = new Set<string>()
  for (const id of liveIds) {
    const key = `${kind}:${id}`
    seen.add(key)
    const expected = snap.get(key)
    if (expected === undefined) {out.removed += 1}
    else if ((await digestOf(id)) === expected) {out.same += 1}
    else {out.changed += 1}
  }
  out.added = [...snap.keys()].filter((key) => !seen.has(key)).length
  return out
}

const liveDiff = async (manifest: SnapshotManifest, live: LiveSource, hash: HashFn) => {
  const readOrThrow = async <T>(p: Promise<T | undefined>, what: string): Promise<T> => {
    const v = await p
    if (v === undefined || v === null) {throw new Error(`${what} listed but not readable`)}
    return v
  }
  try {
    const sessions = await diffKind('session', manifest, await live.listSessionIds(), async (id) =>
      hash(canonicalBytes(await readOrThrow(live.readSession(id), `session ${id}`)))
    )
    const files = await diffKind('file', manifest, await live.listFileIds(), async (id) =>
      hash(await readOrThrow(live.readFile(id), `file ${id}`))
    )
    return { sessions, files }
  } catch (err) {
    throw new RestoreError('preview', 'live-read-failed', String(err).slice(0, 160), { cause: err })
  }
}

export const previewRestore = async (snapshotId: string, deps: PreviewDeps): Promise<RestorePreview> => {
  const { catalog, hash, live } = deps
  const gen = (await catalog.listGenerations()).find((g) => g.backupId === snapshotId)
  if (!gen) {throw new RestoreError('preview', 'snapshot-not-found', snapshotId)}
  if (gen.state !== 'committed') {throw new RestoreError('preview', 'not-committed', snapshotId)}
  // 只读一次落盘 manifest：这是后续阶段「读回比对」的基准（F5）。
  const manifest = await catalog.readManifest(snapshotId)
  if (!manifest) {throw new RestoreError('preview', 'manifest-unreadable', snapshotId)}
  const result = await verifySnapshot(manifest, catalog, { hash })
  if (!result.ok) {
    const first = result.failures[0]
    const summary = result.failures.map((f) => `${f.code}:${f.detail}`).join('; ')
    throw new RestoreError('preview', first?.code ?? 'verify-failed', summary.slice(0, 400))
  }
  return {
    snapshotId,
    manifest,
    checkedObjects: result.checkedObjects,
    counts: {
      sessions: manifest.recordCounts.sessions,
      files: manifest.recordCounts.files,
      missing: manifest.missingObjects?.length ?? 0,
      messages: manifest.recordCounts.messages,
    },
    diff: live ? await liveDiff(manifest, live, hash) : null,
  }
}
