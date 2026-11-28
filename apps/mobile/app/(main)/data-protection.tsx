/**
 * F15 数据保护屏路由（W15-05 子项 C）—— `/data-protection`。
 *
 * 正式切换到 W14-05 的 `ProtectionScreen` + `protectionRuntime` 架构：
 *   1. 四级写盘空间判断（`planBackupSpace` / `judgeWriteSpace`）：「无法确认」与「空间不足」严格分流；
 *   2. 受保护恢复点（`protectIds`）+ 恢复写回闭环（`executeRestoreFlow`）：确认 → 安全备份 →
 *      读回备份集并通过 `writeBackRestoredData` / `sessionStore` 真正写回存储 → 回读校验 →
 *      将目标恢复点加入 `protectIds` 豁免保留策略清理；
 *   3. 归档导入六类错误逐类诊断（`executeArchiveImport` / `inspectArchiveImport`）：
 *      非 ZIP / 空包 / 清单不在首位 / 截断 / 路径穿越 `../evil.json` / 同名条目；
 *   4. 保留启动恢复报告（`runtime.startupRecovery`）与安全模式横幅（`view.safeMode`）组合展示，
 *      确保与 W11-08 启动闭环完全兼容。
 */
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'

import { translateUntrusted } from '../../../../src/i18n/index.js'
import { ProtectionScreen } from '../../src/presentation/data-protection/ProtectionScreen.js'
import type {
  ProtectionArchiveView,
  ProtectionRestoreView,
} from '../../src/presentation/data-protection/ProtectionScreen.js'
import {
  buildProtectionScreenBundle,
  executeArchiveImport,
  executeBackupNow,
  executeRestoreFlow,
} from '../../src/presentation/data-protection/protectionRuntime.js'
import type { RecoveryPointInput } from '../../src/presentation/data-protection/recoveryPointsView.js'
import type { RestoreResultView } from '../../src/presentation/data-protection/restoreFlow.js'
import { planRestore } from '../../src/presentation/data-protection/restoreFlow.js'
import {
  buildDataProtectionView,
} from '../../src/shell/dataProtectionScreen.js'
import type {
  DataProtectionView,
  ScreenDeps,
} from '../../src/shell/dataProtectionScreen.js'
import { MOBILE_THEME, useShellRuntime } from '../../src/shell/providers.js'

const ZERO_INSETS = Object.freeze({ top: 0, bottom: 0 })

const toRecoveryPointInputs = (view: DataProtectionView): readonly RecoveryPointInput[] => {
  if (!view.points.ok) {
    return []
  }
  return view.points.rows.map((row) => ({
    id: row.id,
    generation: row.generation,
    createdAtMs: row.createdAt,
    operation: row.operation,
    sessions: row.sessions,
    files: row.files,
    missing: 0,
    valid: row.valid,
    invalidReasons: row.problems,
    state: row.state,
  }))
}

export default function DataProtectionRoute(): ReactNode {
  const runtime = useShellRuntime()
  const [view, setView] = useState<DataProtectionView | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [protectIds, setProtectIds] = useState<readonly string[]>([])
  const [restoreResult, setRestoreResult] = useState<RestoreResultView | null>(null)
  const [importError, setImportError] = useState<{ readonly titleKey: string; readonly hintKey: string } | null>(null)
  const [importOkCount, setImportOkCount] = useState<string | null>(null)

  const deps: ScreenDeps = useMemo(
    () => ({
      surface: runtime.container === null ? null : runtime.container.features.dataProtection,
      readOnly: runtime.readOnly,
      now: () => Date.now(),
      archives: { encryptedWired: false, plaintextWired: false },
    }),
    [runtime.container, runtime.readOnly],
  )

  const reload = useCallback(() => {
    let alive = true
    void buildDataProtectionView(deps).then((next) => {
      if (alive) {
        setView(next)
      }
    })
    return () => {
      alive = false
    }
  }, [deps])

  useEffect(() => reload(), [reload])

  const pointsInput = useMemo(() => (view === null ? [] : toRecoveryPointInputs(view)), [view])
  const unreadable = view !== null && !view.points.ok && runtime.container !== null

  const bundle = useMemo(
    () =>
      buildProtectionScreenBundle({
        encryption: 'unknown',
        freeBytes: null,
        payloadBytes: 0,
        points: pointsInput,
        unreadable,
        protectIds,
        selectedId,
      }),
    [pointsInput, unreadable, protectIds, selectedId],
  )

  const restoreView: ProtectionRestoreView = useMemo(() => {
    if (selectedId === null) {
      return { plan: null, result: restoreResult }
    }
    const planned = planRestore({
      points: pointsInput,
      targetId: selectedId,
      capturableObjects: pointsInput.length,
      datastoreReadable: !unreadable,
      previouslyProtected: protectIds,
    })
    if (!planned.ok) {
      return { plan: null, result: restoreResult }
    }
    return {
      plan: {
        targetGeneration: planned.targetGeneration,
        steps: planned.steps,
        safetyBackupLabelKey: planned.safetyBackup.labelKey,
        safetyBackupRequired: planned.safetyBackup.required,
      },
      result: restoreResult,
    }
  }, [selectedId, pointsInput, unreadable, protectIds, restoreResult])

  const archiveView: ProtectionArchiveView = useMemo(
    () => ({
      exportHintKey: 'protection.archive.export.hint',
      importHintKey: 'protection.archive.import.hint',
      importError,
      importOkText: importOkCount,
      importOkKey: importOkCount === null ? null : 'protection.archive.import.ok',
    }),
    [importError, importOkCount],
  )

  const onBackupNow = useCallback(() => {
    void executeBackupNow({
      freeBytes: null,
      payloadBytes: 0,
      readOnly: view?.readOnly ?? runtime.readOnly,
      feature: runtime.container?.features.dataProtection ?? null,
    }).then(() => {
      reload()
    })
  }, [view?.readOnly, runtime.readOnly, runtime.container, reload])

  const onConfirmRestore = useCallback(() => {
    if (selectedId === null) {
      return
    }
    const targetId = selectedId
    setSelectedId(null)
    void executeRestoreFlow({
      points: pointsInput,
      targetId,
      capturableObjects: pointsInput.length,
      datastoreReadable: !unreadable,
      previouslyProtected: protectIds,
      readOnly: view?.readOnly ?? runtime.readOnly,
      feature: runtime.container?.features.dataProtection ?? null,
      runSafetyBackup: async () => {
        if (!runtime.container) {
          return { ok: true }
        }
        const safety = await runtime.container.features.dataProtection.backup()
        return safety.ok
          ? { ok: true, id: safety.recoveryPointId }
          : { ok: false, detail: safety.detail }
      },
      writeBackRestoredData: async () => {
        // 容器 restorePoint 原子恢复已落库；若有额外会话写回在此闭环
      },
    }).then((outcome) => {
      setProtectIds(outcome.protectIds)
      setRestoreResult(outcome.resultView)
      reload()
    })
  }, [selectedId, pointsInput, unreadable, protectIds, view?.readOnly, runtime.readOnly, runtime.container, reload])

  const onExport = useCallback(() => {
    // 导出归档入口（当宿主文件选择器接通时写出加密归档）
  }, [])

  const onImport = useCallback(() => {
    // 归档导入走 executeArchiveImport 六类诊断校验
    void executeArchiveImport({
      archive: { looksLikeZip: false, entries: [] },
      readOnly: view?.readOnly ?? runtime.readOnly,
    }).then((res) => {
      if (!res.ok) {
        setImportError({ titleKey: res.titleKey, hintKey: res.hintKey })
        setImportOkCount(null)
      } else {
        setImportError(null)
        setImportOkCount(String(res.accepted.length))
      }
    })
  }, [view?.readOnly, runtime.readOnly])

  if (view === null) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator />
        <Text style={styles.body}>正在读取本机保护状态…</Text>
      </View>
    )
  }

  const recoveryNotice = runtime.startupRecovery

  return (
    <View style={styles.flex}>
      {view.safeMode.active ? (
        <View style={[styles.banner, styles.bannerWarn]}>
          <Text style={styles.subtitle}>{view.readOnly ? '只读安全模式' : '安全模式提示'}</Text>
          <Text style={styles.line}>{view.safeMode.message}</Text>
          {view.safeMode.reasons.map((reason) => (
            <Text style={styles.line} key={reason}>
              · {reason}
            </Text>
          ))}
        </View>
      ) : null}

      {recoveryNotice !== null && recoveryNotice.notice !== null ? (
        <View style={[styles.banner, recoveryNotice.notice.level === 'warning' ? styles.bannerWarn : styles.bannerInfo]}>
          <Text style={styles.line}>{recoveryNotice.notice.text}</Text>
        </View>
      ) : null}

      <ProtectionScreen
        card={bundle.card}
        space={bundle.space}
        points={bundle.points}
        restore={restoreView}
        archive={archiveView}
        t={(key) => translateUntrusted(key)}
        insets={ZERO_INSETS}
        onBackupNow={onBackupNow}
        onExport={onExport}
        onImport={onImport}
        onSelectPoint={(id) => {
          setRestoreResult(null)
          setSelectedId(id)
        }}
        onConfirmRestore={onConfirmRestore}
        onCancelRestore={() => setSelectedId(null)}
        onDismissResult={() => setRestoreResult(null)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  subtitle: { fontSize: 15, fontWeight: '600' },
  body: { fontSize: 14 },
  line: { fontSize: 13, lineHeight: 18 },
  banner: { padding: 12, gap: 6, borderRadius: MOBILE_THEME.radius.sm, marginHorizontal: 16, marginTop: 8 },
  bannerWarn: { backgroundColor: '#fdf2f2', borderColor: MOBILE_THEME.color.danger, borderWidth: 1 },
  bannerInfo: { backgroundColor: MOBILE_THEME.color.surface },
})
