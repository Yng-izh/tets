/**
 * D4：merge / skip 增量导入的快照守卫。
 *
 * 增量导入一般只新增；但 merge 遇到同 id 且包内不更旧的会话会整条覆盖本地会话，
 * 新增会话引用的附件 id 若本地已存在，搬运时也会覆盖本地原件——这两类才是破坏性写，需要先快照。
 * 纯新增 / 全部被跳过的导入不快照（避免每次导入都付全量复制成本）。
 *
 * 判定口径与 `history/mergeSessions.ts` 的 `planMerge` 同源（直接复用），
 * 预判在 commit 之前、基于暂存与本地的只读视图；预判读取失败一律失败关闭（抛错，不合并）。
 */

import type { HistoryCommitGuard } from './guard.js'
import { createHistoryCommitGuard } from './guard.js'
import type { MergePreviewSource } from './idbBackends.js'
import { openIdbMergePreview } from './idbBackends.js'
import { planMerge, type MergePlan, type MergePolicy } from '../history/mergeSessions.js'

/** 纯判定：有会话被覆盖，或有将被搬运的附件 id 撞上本地已有附件，才算破坏性。 */
export const planMergeDestructiveness = (plan: MergePlan, collidingFileCount = 0): boolean =>
  plan.overwritten > 0 || collidingFileCount > 0

export const previewMergeDestructiveness = async (
  source: MergePreviewSource,
  policy: MergePolicy
): Promise<boolean> => {
  const staged = await source.readStaged()
  const local = await source.readLocalUpdatedAt(staged.map((item) => item.id))
  const plan = planMerge(staged, (id) => local.get(id), policy)
  const written = new Set(plan.written)
  // 与 db.mergeStaging 同口径：只搬运「被写入」会话引用的附件；被跳过的会话附件不动。
  const files = [...new Set(staged.filter((item) => written.has(item.id)).flatMap((item) => item.files))]
  const colliding = files.length === 0 ? new Set<string>() : await source.existingFileIds(files)
  return planMergeDestructiveness(plan, colliding.size)
}

export type MergeGuardOverrides = {
  openPreview?: () => Promise<MergePreviewSource>
  guard?: HistoryCommitGuard
}

export const createMergeCommitGuard =
  (policy: MergePolicy, overrides: MergeGuardOverrides = {}): HistoryCommitGuard =>
  async <T>(run: () => Promise<T>): Promise<T> => {
    const source = await (overrides.openPreview ?? openIdbMergePreview)()
    let destructive: boolean
    try {
      destructive = await previewMergeDestructiveness(source, policy)
    } finally {
      source.close()
    }
    if (!destructive) {
      return run()
    }
    return (overrides.guard ?? createHistoryCommitGuard('import-merge'))(run)
  }
