/**
 * 设置 →「数据管理」页的运行时（导入 / 导出）。
 *
 * 这一页以前**四颗按钮全是 `disabled` + `onPress={() => undefined}`** —— 也就是界面写着
 * 「上传 / 导入 / 下载」，点下去什么都不会发生，用户看到的就是「这一块全都用不了」。
 * 底层能力其实早就装配好了（`assembleFeatures.ts` 的 `features.history.{export,inspect,plan,commit}`
 * 与 `features.sessions.list`），缺的只是「按钮 → 链路」这一段接线，本文件补的就是它。
 *
 * 分工：
 *   · `archiveZip.ts`：字节 ↔ 条目（Hermes 里没有能用的 File/Blob，换 fflate 直连）
 *   · 本文件：条目录入 → `inspectArchive` → `planImport` → `commitImport`，以及导出反向
 *   · `useDataManagement.ts`：React 侧状态（选文件 / 选方式 / 进度 / 结果文案）
 *
 * 不写视觉、不碰 store：写入一律经 `features.history.commit`（它内部已带 data-protection
 * 保护点，缺保护点会**失败关闭**、一个字节都不写，见 `commitImport.ts`）。
 */
import type { ArchiveInspection } from '@jingluo/core/history'
import type { ArchiveEntry, ExistingTarget, ImportPlan } from '@jingluo/core/history'

// 「本机已有会话」与回执计数的唯一实现：认 `SessionResult` 的 `{ ok, value }`；`ok:false` / 认不出 → 抛错。
// 这里曾有一份只认「数组 / { sessions }」的本地副本，认不出 `value` → 已有会话恒为空 → 重复导入全被判成新增。
import { existingTargetOf, receiptCountsOf } from '../data-protection/existingSessions.js'

/** 导入方式（旧版三选：合并 / 跳过已存在 / 整包覆盖） */
export type ImportMode = 'merge' | 'skip' | 'replace'

export const IMPORT_MODE_LABEL: Readonly<Record<ImportMode, string>> = Object.freeze({
  merge: '合并（同会话取并集）',
  skip: '跳过已存在',
  replace: '整包覆盖（同 ID 会话被替换）',
})

/** 容器里 history / sessions 两份能力的最小形状（鸭子类型，和壳装配的产出一致） */
export interface DataManagementPorts {
  readonly history: {
    readonly export: (options?: { sessionIds?: readonly string[] }) => Promise<{
      readonly entries: readonly ArchiveEntry[]
      readonly stats?: { readonly sessions?: number; readonly messages?: number }
      readonly warnings?: readonly { readonly code: string }[]
    }>
    readonly inspect: (entries: readonly ArchiveEntry[]) => ArchiveInspection
    readonly plan: (inspection: ArchiveInspection, existing: ExistingTarget, options: { strategy: ImportMode }) => ImportPlan
    readonly commit: (input: { plan: ImportPlan; document: ArchiveInspection['document']; originals: ReadonlyMap<string, Uint8Array> }) => Promise<unknown>
  }
  readonly sessions: {
    readonly list: () => Promise<unknown>
  }
}

export interface ImportOutcome {
  readonly sessions: number
  readonly attachments: number
  readonly skipped: number
  /** 计划里 action=insert 的会话数（本机原本没有） */
  readonly added: number
  /** 计划里 action=merge 的会话数（本机已有、做并集） */
  readonly merged: number
  /** 计划里 action=replace 的会话数（本机已有、整条覆盖） */
  readonly replaced: number
}

/** 条目 → 校验 → 计划 → 写入。任一步失败都抛错，由调用方显示原因（不吞异常）。 */
export const runArchiveImport = async (
  ports: DataManagementPorts,
  entries: readonly ArchiveEntry[],
  mode: ImportMode,
): Promise<ImportOutcome> => {
  const inspection = ports.history.inspect(entries)
  // 读不出本机会话（`ok:false` / 形状认不出）→ 抛错，不当成「本机没有」继续导。
  // 附件摘要本机拿不到：按新增处理（commit 按 id 写入，重复写同一 id 不会产生第二份）。
  const existing: ExistingTarget = await existingTargetOf(() => ports.sessions.list())
  const plan = ports.history.plan(inspection, existing, { strategy: mode })
  await ports.history.commit({ plan, document: inspection.document, originals: inspection.originals })
  const skipped = plan.sessions.filter((session) => session.action === 'skip').length
  const replaced = plan.sessions.filter((session) => session.action === 'replace').length
  const { added, merged } = receiptCountsOf(plan)
  return {
    sessions: inspection.document.sessions.length,
    attachments: inspection.originals.size,
    skipped,
    added,
    merged,
    replaced,
  }
}

export interface ExportOutcome {
  readonly entries: readonly ArchiveEntry[]
  readonly sessions: number
  readonly missingAttachments: number
}

/** 导出全部会话（返回条目，落盘交给调用方；方便单测直接断言条目而不碰文件系统） */
export const runArchiveExport = async (ports: DataManagementPorts): Promise<ExportOutcome> => {
  const result = await ports.history.export()
  const warnings = result.warnings ?? []
  return {
    entries: result.entries,
    sessions: result.stats?.sessions ?? 0,
    missingAttachments: warnings.filter((warning) => warning.code === 'original-missing').length,
  }
}

/** 导出文件名：固定前缀 + 本地日期，便于用户在多份备份之间辨认 */
export const exportFileName = (now: Date): string => {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `jingluo-history-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.zip`
}

/** 人话错误文案：把已知错误类别翻译成用户能判断的句子，未知错误原样给 message */
export const describeArchiveError = (error: unknown): string => {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  if (name === 'ArchiveZipError') {
    if (message.includes('not-zip')) {
      return '这个文件不是 ZIP 备份包（DeepSeek 导出的压缩包应以 .zip 结尾）。'
    }
    if (message.includes('too-many-entries') || message.includes('too-large')) {
      return '这个备份包太大或条目过多，本机拒绝解压。'
    }
    return '这个备份包已损坏，无法解压。换一份再试；本机数据没有被改动。'
  }
  if (message.includes('historyImportUnprotected')) {
    return '导入保护点不可用，已中止；本机数据没有被改动。'
  }
  if (message.includes('archive')) {
    return `备份包内容不符合要求：${message}`
  }
  return message
}
