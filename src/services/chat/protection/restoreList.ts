/**
 * P3-f：列出快照（只读）。逐代校验 manifest 与全部对象 sha256；校验失败的代标记 valid=false 并给出原因，不隐藏。
 */
import { verifySnapshot } from './verifySnapshot.js'
import type { GenerationInfo, SnapshotCatalog, SnapshotInfo } from './restoreTypes.js'
import { snapshotOperationLabel, type HashFn } from './types.js'

export type ListDeps = { catalog: Pick<SnapshotCatalog, 'listGenerations' | 'readObject'>; hash: HashFn }

const invalidInfo = (g: GenerationInfo, reasons: string[]): SnapshotInfo => ({
  snapshotId: g.backupId,
  generation: g.generation,
  createdAt: g.manifest?.createdAt ?? g.createdAt,
  // 旧代记录（DP-2 时期）没有 operation 字段：回落成可读值，不再显示成 unknown（P3-i / 白名单批 2）。
  operation: snapshotOperationLabel(g.operation),
  state: g.state,
  protected: g.protected === true,
  sessions: g.manifest?.recordCounts.sessions ?? 0,
  files: g.manifest?.recordCounts.files ?? 0,
  objects: g.manifest?.objects.length ?? 0,
  missing: g.manifest?.missingObjects?.length ?? 0,
  bytes: g.manifest?.objects.reduce((sum, o) => sum + o.byteLength, 0) ?? 0,
  valid: false,
  invalidReasons: reasons,
})

const describe = async (g: GenerationInfo, deps: ListDeps): Promise<SnapshotInfo> => {
  if (g.state !== 'committed') {return invalidInfo(g, ['not-committed'])}
  if (!g.manifest) {return invalidInfo(g, ['manifest-unreadable'])}
  let result
  try {
    result = await verifySnapshot(g.manifest, deps.catalog, { hash: deps.hash })
  } catch (err) {
    return invalidInfo(g, [`verify-threw:${String(err).slice(0, 80)}`])
  }
  const info = invalidInfo(g, result.failures.map((f) => `${f.code}:${f.detail}`))
  return { ...info, valid: result.ok }
}

/** 新→旧。读取枚举失败直接抛错（不返回空列表冒充「没有快照」）。 */
export const listSnapshots = async (deps: ListDeps): Promise<SnapshotInfo[]> => {
  const gens = [...(await deps.catalog.listGenerations())].sort((a, b) => b.generation - a.generation)
  const infos: SnapshotInfo[] = []
  for (const g of gens) {infos.push(await describe(g, deps))}
  return infos
}
