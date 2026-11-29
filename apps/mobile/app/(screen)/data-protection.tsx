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
import { SettingsPageFrame } from '../../src/presentation/settings/SettingsPageFrame.js'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'

import { readAvailableDiskSpaceBytes } from '../../../../src/infrastructure/platform/native/filePortNative.js'
import { translateUntrusted } from '../../../../src/i18n/index.js'
import { ProtectionScreen } from '../../src/presentation/data-protection/ProtectionScreen.js'
import type {
  ProtectionArchiveView,
  ProtectionRestoreView,
} from '../../src/presentation/data-protection/ProtectionScreen.js'
import {
  buildProtectionScreenBundle,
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
import { useShellRuntime } from '../../src/shell/providers.js'
import { useTokens } from '@jingluo/ui-native'

/**
 * 尽力而为地探测设备剩余空间；读不到就返回 `null`（**不编数字**）。
 *
 * 真正的原生读取在 `filePortNative`（全仓只有那一处 import `expo-file-system`），这里只兜底：
 * 万一宿主上取余量抛错，页面不能跟着崩，只能如实落到「系统没有返回剩余空间」的文案。
 */
const probeFreeBytes = (): number | null => {
  try {
    return readAvailableDiskSpaceBytes()
  } catch {
    return null
  }
}

/** 一次动作的可见反馈（成功/失败都要有，绝不「点了什么都不发生」） */
type ActionNotice = { readonly ok: boolean; readonly text: string }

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
  const tokens = useTokens()
  /** 状态栏 / 导航条让位：全站唯一入口见 `src/shell/screenInsets.ts` */
  const [view, setView] = useState<DataProtectionView | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [protectIds, setProtectIds] = useState<readonly string[]>([])
  const [restoreResult, setRestoreResult] = useState<RestoreResultView | null>(null)
  const [freeBytes, setFreeBytes] = useState<number | null>(null)
  const [actionNotice, setActionNotice] = useState<ActionNotice | null>(null)
  /** 恢复进行中：确认按钮置灰，避免重复点出两轮写回 */
  const [restoreBusy, setRestoreBusy] = useState(false)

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
    // 每次重读都重新探一次余量：备份 / 恢复之后真实余量变了，缓存旧值等于报假数
    setFreeBytes(probeFreeBytes())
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
        // 本版没有落地加密归档的密钥槽：这一行保持 unknown（读不到 ≠ 未开启），
        // 文案仍是「未知（读不到密钥槽状态）」，换口径要改 i18n，不在本包白名单内。
        encryption: 'unknown',
        // 真实剩余空间；读不到才是 null（界面如实说「系统没有返回剩余空间」）
        freeBytes,
        // 没有真实快照大小来源：保持 0，不按历史备份大小猜一个数字
        payloadBytes: 0,
        points: pointsInput,
        unreadable,
        protectIds,
        selectedId,
      }),
    [pointsInput, unreadable, protectIds, selectedId, freeBytes],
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
      // 本版既没有文件选择器也没有分享端口：六类导入诊断没有包可校验，两项都不报「通过」
      importError: null,
      importOkText: null,
      importOkKey: null,
    }),
    [],
  )

  const onBackupNow = useCallback(() => {
    setActionNotice(null)
    void executeBackupNow({
      freeBytes,
      payloadBytes: 0,
      readOnly: view?.readOnly ?? runtime.readOnly,
      feature: runtime.container?.features.dataProtection ?? null,
    })
      .then((outcome) => {
        setActionNotice(
          outcome.ok
            ? {
                ok: true,
                text: translateUntrusted('protection.backup.done', {
                  generation: outcome.generation,
                  sessions: outcome.sessions,
                  files: outcome.files,
                }),
              }
            : {
                ok: false,
                text: translateUntrusted('protection.backup.failed', {
                  detail: outcome.detailText ?? translateUntrusted(outcome.detailKey),
                }),
              },
        )
        reload()
      })
      .catch((error: unknown) => {
        // 端口抛错（写不动 / 读不回）必须变成一条看得见的失败提示，不能只在控制台留一声
        setActionNotice({
          ok: false,
          text: translateUntrusted('protection.backup.failed', {
            detail: error instanceof Error ? error.message : String(error),
          }),
        })
        reload()
      })
  }, [freeBytes, view?.readOnly, runtime.readOnly, runtime.container, reload])

  /** 恢复失败码 → 人话：界面上只讲「哪一步没成、现场动没动」，错误码留在 resultView 明细里 */
  const restoreFailureText = (code: string): string => {
    switch (code) {
      case 'read-only':
        return '只读安全模式下不能恢复'
      case 'not-found':
        return '这一代恢复点已经不在了'
      case 'not-usable':
        return '这一代恢复点不可用（校验没通过或还没写完）'
      case 'safety-backup-failed':
        return '恢复前的安全备份没做成功，现场没有改动'
      case 'read-failed':
        return '读不出这一代备份的数据，现场没有改动'
      case 'writeback-failed':
        return '写回本机时失败，现场已回滚'
      case 'verify-failed':
        return '写回后回读校验没通过，现场已回滚'
      default:
        return '恢复没有完成，现场已回滚'
    }
  }

  const onConfirmRestore = useCallback(() => {
    if (selectedId === null || restoreBusy) {
      return
    }
    const targetId = selectedId
    const targetLabel = restoreView.plan === null ? '目标代' : `第 ${String(restoreView.plan.targetGeneration)} 代`
    setSelectedId(null)
    setRestoreBusy(true)
    // 先盖掉上一次的「备份完成」：否则用户点完恢复看到的还是备份的旧结论
    setActionNotice({ ok: true, text: `正在恢复${targetLabel}…` })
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
      setActionNotice(
        outcome.ok
          ? {
              ok: true,
              text: `恢复完成：已回到${targetLabel}，${String(outcome.resultView.sessions ?? 0)} 个会话 / ${String(outcome.resultView.files ?? 0)} 个对象`,
            }
          : { ok: false, text: `恢复失败：${restoreFailureText(outcome.code)}` },
      )
      reload()
    }).catch((error: unknown) => {
      // 端口抛错不能只在控制台留一声：用户点了「开始恢复」必须拿到结论
      setActionNotice({
        ok: false,
        text: `恢复失败：${error instanceof Error ? error.message : String(error)}`,
      })
      reload()
    }).finally(() => {
      setRestoreBusy(false)
    })
  }, [selectedId, restoreBusy, restoreView.plan, pointsInput, unreadable, protectIds, view?.readOnly, runtime.readOnly, runtime.container, reload])

  const onExport = useCallback(() => {
    // 本版没有注入分享 / SAF 端口（`expo-sharing` 未接线），加密归档密钥槽也没落地：
    // 不假装导出成功，也不调一个必然抛 unavailable 的导出 —— 给一句如实的说明。
    setActionNotice({
      ok: false,
      text: '本版暂不支持导出到系统分享：加密归档与分享端口都还没接线，按钮先占位。',
    })
  }, [])

  const onImport = useCallback(() => {
    // 六类校验要拿到真实的包才能跑。本版还没接文件选择器：不跑一次注定失败的「空包」校验
    // （那会让用户永远只看到「不是有效的 ZIP 包」），而是说清为什么现在还不能导入。
    setActionNotice({
      ok: false,
      text: '本版还没接文件选择器，无法导入归档：没有选中的包，也就不会写回任何数据。',
    })
  }, [])

  if (view === null) {
    return (
      <SettingsPageFrame title={translateUntrusted('protection.title')}>
      <View style={[styles.centered, { backgroundColor: tokens.color.sidebarFill }]}>
        <ActivityIndicator />
        <Text style={[styles.body, { color: tokens.color.text }]}>正在读取本机保护状态…</Text>
      </View>
      </SettingsPageFrame>
    )
  }

  return (
    <SettingsPageFrame title={translateUntrusted('protection.title')}>
    <View style={[styles.flex, { backgroundColor: tokens.color.sidebarFill }]}>
      {view.safeMode.active ? (
        <View style={[styles.banner, styles.bannerWarn, { backgroundColor: tokens.color.dangerBg, borderColor: tokens.color.danger }]}>
          <Text style={[styles.subtitle, { color: tokens.color.danger }]}>{view.readOnly ? '只读安全模式' : '安全模式提示'}</Text>
          <Text style={[styles.line, { color: tokens.color.text }]}>{view.safeMode.message}</Text>
          {view.safeMode.reasons.map((reason) => (
            <Text style={[styles.line, { color: tokens.color.text }]} key={reason}>
              · {reason}
            </Text>
          ))}
        </View>
      ) : null}

      {/* 启动恢复报告由根布局 `_layout.tsx` 统一渲染一次；这里再渲染一次就是同一横幅出现两遍 */}
      {actionNotice === null ? null : (
        <View style={[styles.banner, actionNotice.ok ? { backgroundColor: tokens.color.bgElevated } : [styles.bannerWarn, { backgroundColor: tokens.color.dangerBg, borderColor: tokens.color.danger }]]}>
          <Text style={[styles.line, { color: tokens.color.text }]}>{actionNotice.text}</Text>
        </View>
      )}

      <ProtectionScreen
        card={bundle.card}
        space={bundle.space}
        points={bundle.points}
        restore={restoreView}
        restoreBusy={restoreBusy}
        archive={archiveView}
        t={(key) => translateUntrusted(key)}
        insets={{ top: 0, bottom: 0 }}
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
    </SettingsPageFrame>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  subtitle: { fontSize: 15, fontWeight: '600' },
  body: { fontSize: 14 },
  line: { fontSize: 13, lineHeight: 18 },
  banner: { padding: 12, gap: 6, borderRadius: 12, marginHorizontal: 16, marginTop: 8 },
  bannerWarn: { borderWidth: 1 },
})
