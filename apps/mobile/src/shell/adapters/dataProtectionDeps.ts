/**
 * F05 dataProtection（= 03 §2.1 的 F15）真实端口接线（W15-02 子项 A）。
 *
 * 结合 `src/infrastructure/backup/privateDirBackupAdapter.ts`（注入 `FilePort`）
 * 与 SQLite 会话/附件快照状态，实现 `FeaturePorts['dataProtection']`：
 *   · `catalog: RecoveryPointCatalog` —— 调用 `backupAdapter.listBackupSets({ verifyBytes: true })`
 *     枚举并校验恢复点，预览时调用 `backupAdapter.restoreFromSet(id)` 计算会话与附件计数；
 *   · `guard: SnapshotGuardFn` —— 备份/恢复前将当前 SQLite 会话（或保底快照标记）写入 `backupAdapter.createBackupSet`，
 *     确保生成可核对的清单与 ZIP 分片后再执行受保护动作；
 *   · `restore: RestorePort` —— 从 `backupAdapter.restoreFromSet(id)` 读取并恢复会话到 `SessionStorePort`，
 *     返回真实恢复计数 `{ sessions, files, missingFiles }`；
 *   · `status` —— `{ now, saved, externalCopy }` 三态独立证据端口。
 */
import type {
  ExternalCopyPort,
  RecoveryPointCatalog,
  RecoveryPointPreview,
  RecoveryPointRow,
  RestorePort,
  RestorePortResult,
  SavedEvidencePort,
  SnapshotGuardFn,
} from '../../../../../src/features/data-protection/index.js'
import type { SessionStorePort } from '../../../../../src/features/sessions/index.js'
import {
  createFilePortRename,
  createPrivateDirBackupAdapter,
  type AtomicRenamePort,
  type BackupDocumentInput,
  type ChecksumPort,
  type PrivateDirBackupAdapter,
} from '../../../../../src/infrastructure/backup/privateDirBackupAdapter.js'
import type { Session } from '../../../../../src/services/contracts/chat.js'
import type { FilePort } from '../../../../../src/services/platform/filePort.js'
import type { FeaturePorts } from '../featurePorts.js'

const parseBackupNumber = (id: string, index: number): number => {
  const match = /^b-(\d+)$/.exec(id)
  if (match && match[1]) {
    const num = Number(match[1])
    if (Number.isSafeInteger(num)) {
      return num
    }
  }
  return index + 1
}

export type MobileDataProtectionDepsInput = {
  readonly files: FilePort
  readonly sessionStore: SessionStorePort
  readonly sha256Hex: (bytes: Uint8Array) => Promise<string>
  readonly now?: () => number
  readonly rename?: AtomicRenamePort
  readonly dir?: string
  readonly saved?: SavedEvidencePort
  readonly externalCopy?: ExternalCopyPort
}

export type MobileDataProtectionWiring = FeaturePorts['dataProtection'] & {
  readonly adapter: PrivateDirBackupAdapter
}

export const createMobileDataProtectionDeps = (
  input: MobileDataProtectionDepsInput,
): MobileDataProtectionWiring => {
  const now = input.now ?? Date.now
  const checksum: ChecksumPort = {
    sha256Hex: (bytes) => input.sha256Hex(bytes),
  }
  const rename = input.rename ?? createFilePortRename(input.files)
  const adapter = createPrivateDirBackupAdapter({
    files: input.files,
    checksum,
    now,
    rename,
    ...(input.dir === undefined ? {} : { dir: input.dir }),
  })

  let lastWriteAt: number | null = null

  const captureCurrentSnapshot = async (): Promise<string> => {
    const summaries = await input.sessionStore.loadSessionSummaries()
    const documents: BackupDocumentInput[] = []
    for (const summary of summaries) {
      const session = await input.sessionStore.loadSession(summary.id)
      if (session !== undefined) {
        documents.push({
          id: session.id,
          body: JSON.stringify(session),
        })
      }
    }
    if (documents.length === 0) {
      // 空库备份也写一条元数据文档，满足 parseManifest「非空归档」结构校验，且恢复时识别为 0 条会话
      documents.push({
        id: '__empty_snapshot__',
        body: JSON.stringify({ emptySnapshot: true, capturedAt: now() }),
      })
    }
    const created = await adapter.createBackupSet({ documents })
    if (!created.ok) {
      throw new Error(`创建恢复点失败（${created.reason}）：${created.detail}`)
    }
    lastWriteAt = created.manifest.createdAt
    return created.id
  }

  const catalog: RecoveryPointCatalog = {
    list: async (): Promise<readonly RecoveryPointRow[]> => {
      const listed = await adapter.listBackupSets({ verifyBytes: true })
      if (!listed.ok) {
        throw new Error(listed.detail ?? '无法读取恢复点目录')
      }
      const chronological = [...listed.sets].sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      )
      const genById = new Map<string, number>()
      chronological.forEach((set, idx) => {
        genById.set(set.id, idx + 1)
      })
      return listed.sets.map((set, idx): RecoveryPointRow => ({
        id: set.id,
        generation: genById.get(set.id) ?? parseBackupNumber(set.id, idx),
        createdAt: set.createdAt,
        operation: 'backup',
        state: 'committed',
        valid: set.complete,
        invalidReasons: set.problems,
        sessions: set.documents,
        files: set.attachments,
        missing: set.complete ? 0 : set.problems.length,
        bytes: set.bytes,
      }))
    },
    preview: async (id: string): Promise<RecoveryPointPreview> => {
      const restored = await adapter.restoreFromSet(id)
      if (!restored.ok) {
        throw new Error(`预览恢复点 ${id} 失败（${restored.reason}）：${restored.detail}`)
      }
      let sessionCount = 0
      let messageCount = 0
      for (const doc of restored.documents) {
        if (doc.id === '__empty_snapshot__') {
          continue
        }
        sessionCount += 1
        try {
          const parsed = JSON.parse(doc.body) as { messages?: unknown[] }
          if (Array.isArray(parsed.messages)) {
            messageCount += parsed.messages.length
          }
        } catch {
          // 保持计数为已解析部分
        }
      }
      return {
        id: restored.id,
        counts: {
          sessions: sessionCount,
          files: restored.attachments.length,
          missing: 0,
          messages: messageCount,
        },
        diff: null,
      }
    },
  }

  const guard: SnapshotGuardFn = async <T>(run: () => Promise<T>): Promise<T> => {
    await captureCurrentSnapshot()
    return run()
  }

  const restore: RestorePort = {
    restore: async (id: string): Promise<RestorePortResult> => {
      const rollbackId = await captureCurrentSnapshot()
      const restored = await adapter.restoreFromSet(id)
      if (!restored.ok) {
        return {
          ok: false,
          phase: 'read-archive',
          code: restored.reason,
          detail: restored.detail,
          rollbackPointIds: [rollbackId],
        }
      }
      let restoredSessions = 0
      for (const doc of restored.documents) {
        if (doc.id === '__empty_snapshot__') {
          continue
        }
        const session = JSON.parse(doc.body) as Session
        await input.sessionStore.saveSession(session)
        restoredSessions += 1
      }
      lastWriteAt = now()
      return {
        ok: true,
        rollbackPointIds: [rollbackId],
        restored: {
          sessions: restoredSessions,
          files: restored.attachments.length,
          missingFiles: 0,
        },
      }
    },
  }

  const defaultSaved: SavedEvidencePort = {
    lastAcknowledgedWrite: async () => (lastWriteAt === null ? null : { at: lastWriteAt }),
  }

  return {
    adapter,
    catalog,
    guard,
    restore,
    status: {
      now,
      saved: input.saved ?? defaultSaved,
      ...(input.externalCopy === undefined ? {} : { externalCopy: input.externalCopy }),
    },
  }
}
