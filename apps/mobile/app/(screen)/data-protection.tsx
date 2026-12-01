/**
 * 「聊天记录与备份」页路由 —— `/data-protection`（深链 `jingluo://data-protection` 保持可达）。
 *
 * 页面按 `docs/product/FILE-STORAGE-UX-SPEC.md` §2 做成面向小白用户的极简版，风格与其它设置页一致：
 *   「导出所有聊天记录」→「导入聊天记录」→「从链接导入」→「已使用 X」+「清理缓存」→ 底部小字「遇到问题？查看诊断信息」。
 *
 * 底层机制一个没少（四级写盘空间判断 / 加密备份 / 受保护恢复点 / 恢复写回闭环 / 旧加密归档读取 / 只读安全模式），
 * 只是默认界面只讲人话：
 *   · 导出**不设密码**：点一下直接生成普通 ZIP 并拉起系统分享；
 *   · 导入是**统一入口**：选一个文件，按文件头自动识别；只有带密码的旧文件才问「密码」，普通 ZIP 直接导；
 *   · 从链接导入只收 https://；
 *   · 失败一律经 `toUserMessage`（规格 §3）；原始原因只进折叠区与 console；
 *   · 存储只读 `container.ports.storageSummary`（装配层注入）；没注入就置灰说明「暂不可用」，不编数据；
 *   · 「立即备份」与恢复点列表（从本机备份恢复）收进折叠区；自动备份由后台调度器静默运行。
 */
import { SettingsPageFrame } from '../../src/presentation/settings/SettingsPageFrame.js'
import { useRouteAction } from '../../src/presentation/settings/useRouteAction.js'
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'

import { readAvailableDiskSpaceBytes } from '@jingluo/infrastructure/filesystem/native'
import { translateUntrusted } from '../../../../src/i18n/index.js'
import { ProtectionScreen } from '../../src/presentation/data-protection/ProtectionScreen.js'
import type { ProtectionRestoreView, ScreenNotice } from '../../src/presentation/data-protection/ProtectionScreen.js'
import type { CopyDiagnosticsState } from '../../src/presentation/data-protection/DiagnosticsPanel.js'
import {
  buildProtectionScreenBundle,
  executeBackupNow,
  executeRestoreFlow,
  probeDataVolume,
  toDataVolume,
} from '../../src/presentation/data-protection/protectionRuntime.js'
import type { DataVolumeReading } from '../../src/presentation/data-protection/protectionRuntime.js'
import { runBackupWithFeedback, spaceInputOf } from '../../src/presentation/data-protection/backupFeedback.js'
import {
  buildDiagnosticsReport,
  diagnosticsCardRows,
  diagnosticsPointLine,
  KEY_SLOT_PROBING_TEXT,
} from '../../src/presentation/data-protection/diagnosticsReport.js'
import type { EncryptionState } from '../../src/presentation/data-protection/protectionStatusCard.js'
import { buildUserProtectionCard } from '../../src/presentation/data-protection/protectionStatusCard.js'
import type { StorageReading } from '../../src/presentation/data-protection/storageCardView.js'
import { buildStorageCardView, describeClearResult } from '../../src/presentation/data-protection/storageCardView.js'
import type { StorageSummaryPort } from '../../src/presentation/data-protection/storageSummaryPort.js'
import { COPY, rawReasonOf, toUserMessage } from '../../src/presentation/data-protection/userMessages.js'
import type { UserMessage } from '../../src/presentation/data-protection/userMessages.js'
import type { BackupKeySlotReading } from '../../src/shell/adapters/backupKeySlot.js'
import { probeBackupKeySlot } from '../../src/shell/adapters/backupKeySlot.js'
import { loadExpoClipboardModule } from '../../src/shell/adapters/productionPorts.js'
import { createNativeExportCacheIo } from '../../src/presentation/data-protection/exportCacheNativeIo.js'
import { sweepExportCacheQuietly } from '../../src/presentation/data-protection/exportCacheSweep.js'
import { useProtectionArchive } from '../../src/presentation/data-protection/useProtectionArchive.js'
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
 */
const probeFreeBytes = (): number | null => {
  try {
    return readAvailableDiskSpaceBytes()
  } catch {
    return null
  }
}

/**
 * S08：探测**真实数据体积**（主库正文 + 附件/素材实际字节）。
 * 读不到就如实返回失败，**不**回落成 0：0 的意思是「库里没有数据」，和「量不出来」是两件事。
 */
const probeVolume = async (
  features: { sessions?: { list?: unknown; open?: unknown } } | null | undefined,
): Promise<DataVolumeReading> => {
  const list = features?.sessions?.list
  const open = features?.sessions?.open
  if (typeof list !== 'function' || typeof open !== 'function') {
    return { ok: false, reason: 'not-wired', detail: '会话仓储没有接上：读不到主库与附件的实际字节' }
  }
  return probeDataVolume({
    listSessionIds: async () => {
      const listed = await (list as () => Promise<{ ok: boolean; value?: readonly { id: string }[] }>)()
      if (!listed.ok || listed.value === undefined) {
        throw new Error('会话列表读不出来（store 失败）')
      }
      return listed.value.map((summary) => summary.id)
    },
    openSession: async (id: string) => {
      const opened = await (open as (sessionId: string) => Promise<{ ok: boolean; value?: unknown }>)(id)
      if (!opened.ok) {
        throw new Error(`会话 ${id} 打不开（store 失败）`)
      }
      return opened.value
    },
  })
}

/** 「存储空间」数据口：只取装配层注入的 `container.ports.storageSummary`；没注入 = null（页面置灰，不编数据）。 */
const storagePortOf = (container: unknown): StorageSummaryPort | null => {
  const slot = (container as { ports?: { storageSummary?: Partial<StorageSummaryPort> | null } } | null)?.ports
    ?.storageSummary
  if (slot === undefined || slot === null) {
    return null
  }
  return typeof slot.readSummary === 'function' && typeof slot.clearTempCache === 'function'
    ? (slot as StorageSummaryPort)
    : null
}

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
  const router = useRouter()
  const runRouteAction = useRouteAction()
  /** 「去查看」：与设置页外壳的关闭行为一致，回聊天页 */
  const onViewChats = useCallback(() => runRouteAction(() => router.dismissTo('/')), [router, runRouteAction])
  const [view, setView] = useState<DataProtectionView | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [protectIds, setProtectIds] = useState<readonly string[]>([])
  const [restoreResult, setRestoreResult] = useState<RestoreResultView | null>(null)
  const [freeBytes, setFreeBytes] = useState<number | null>(null)
  /** 真实数据体积（会话正文 + 附件/素材）；失败态如实保留，界面据此显示「无法确认」 */
  const [volume, setVolume] = useState<DataVolumeReading | null>(null)
  /** 恢复进行中：确认按钮置灰，避免重复点出两轮写回 */
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [restoreNotice, setRestoreNotice] = useState<ScreenNotice | null>(null)
  const [restoreRaw, setRestoreRaw] = useState<string | null>(null)
  /** 备份进行中：挡住连点，同时让卡片立刻显示「正在备份…」 */
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupNotice, setBackupNotice] = useState<ScreenNotice | null>(null)
  /** 最近一次备份失败的人话结论（成功后清空）；非 null = 卡片一进入「备份暂时不可用」 */
  const [backupFailure, setBackupFailure] = useState<UserMessage | null>(null)
  const [backupRaw, setBackupRaw] = useState<string | null>(null)
  /** 本页刚刚备份成功的时刻：让副标题立刻有具体时间，不用等恢复点目录重读 */
  const [lastSuccessAtMs, setLastSuccessAtMs] = useState<number | null>(null)
  /** 密钥槽的真实读数；`null` = 还没探到（首次渲染） */
  const [keySlot, setKeySlot] = useState<BackupKeySlotReading | null>(null)
  const [storageReading, setStorageReading] = useState<StorageReading>({ phase: 'loading' })
  const [clearing, setClearing] = useState(false)
  const [storageNotice, setStorageNotice] = useState<ScreenNotice | null>(null)
  const [storageRaw, setStorageRaw] = useState<string | null>(null)
  const [copyState, setCopyState] = useState<CopyDiagnosticsState>('idle')

  const storagePort = useMemo(() => storagePortOf(runtime.container), [runtime.container])

  const deps: ScreenDeps = useMemo(
    () => ({
      surface: runtime.container === null ? null : runtime.container.features.dataProtection,
      readOnly: runtime.readOnly,
      now: () => Date.now(),
      // 本屏的导出 / 导入是否可点由 `useProtectionArchive` 的真实接线状态决定；这里只告诉视图层「加密归档入口存在」
      archives: { encryptedWired: true, plaintextWired: false },
    }),
    [runtime.container, runtime.readOnly],
  )

  /** 读存储占用：读不到 = `unreadable`（不显示 0）；端口没注入 = `unavailable`（按钮置灰） */
  const readStorage = useCallback(() => {
    if (storagePort === null) {
      setStorageReading({ phase: 'unavailable' })
      return
    }
    void storagePort
      .readSummary()
      .then((summary) => {
        setStorageReading({ phase: 'ready', summary })
      })
      .catch((error: unknown) => {
        console.warn(`[protection] 存储占用读不出来：${rawReasonOf(error)}`)
        setStorageRaw(`storage-read | ${rawReasonOf(error)}`)
        setStorageReading({ phase: 'unreadable' })
      })
  }, [storagePort])

  const reload = useCallback(() => {
    let alive = true
    // 每次重读都重新探一次余量：备份 / 恢复之后真实余量变了，缓存旧值等于报假数
    setFreeBytes(probeFreeBytes())
    void probeVolume(runtime.container?.features).then((next) => {
      if (alive) {
        setVolume(next)
      }
    })
    void buildDataProtectionView(deps).then((next) => {
      if (alive) {
        setView(next)
      }
    })
    // 密钥槽：读不出来时**必须**把具体原因写进日志：release 包上这是唯一的现场证据。
    void probeBackupKeySlot(runtime.container?.ports.secureStore ?? null).then((reading) => {
      if (!alive) {
        return
      }
      if (reading.state === 'unreadable') {
        console.warn(`[protection] 密钥槽状态读不出来：${reading.detail}`)
      } else {
        console.warn(`[protection] 密钥槽状态：${reading.state}（${reading.detail}）`)
      }
      setKeySlot(reading)
    })
    readStorage()
    return () => {
      alive = false
    }
  }, [deps, runtime.container, readStorage])

  useEffect(() => reload(), [reload])

  // 打开本页时回收过期的导出缓存（宽限期 60 分钟；失败只记日志，不影响页面）。启动期清扫就靠这一处。
  useEffect(() => {
    void sweepExportCacheQuietly({ io: createNativeExportCacheIo() })
  }, [])

  const pointsInput = useMemo(() => (view === null ? [] : toRecoveryPointInputs(view)), [view])
  const unreadable = view !== null && !view.points.ok && runtime.container !== null

  const encryptionState: EncryptionState =
    keySlot === null
      ? 'unknown'
      : keySlot.state === 'established'
        ? 'on'
        : keySlot.state === 'absent'
          ? 'absent'
          : 'unknown'

  const encryptionDetail = keySlot === null ? KEY_SLOT_PROBING_TEXT : keySlot.detail

  const bundle = useMemo(
    () =>
      buildProtectionScreenBundle({
        encryption: encryptionState,
        encryptionDetail,
        freeBytes,
        volume: toDataVolume(volume),
        operation: 'backup',
        points: pointsInput,
        unreadable,
        protectIds,
        selectedId,
      }),
    [pointsInput, unreadable, protectIds, selectedId, freeBytes, volume, encryptionState, encryptionDetail],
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

  /**
   * 立即备份：**点一次必有一条可见结论**。
   * 回调**进门就**让卡片显示「正在备份…」；结论（成功 / 被拒 / 抛错）一律由 `runBackupWithFeedback`
   * 给出人话：成功 =「备份完成」，失败 = 规格 §3 的翻译句（卡片进入「备份暂时不可用」）。
   */
  const onBackupNow = useCallback(() => {
    if (backupBusy) {
      return
    }
    setBackupBusy(true)
    setBackupNotice(null)
    void runBackupWithFeedback({
      runtime: {
        freeBytes,
        // 真实体积（读不到 = null → 空间判断「无法确认」→ 拒绝备份，不按 0 放行）
        volume: toDataVolume(volume),
        readOnly: view?.readOnly ?? runtime.readOnly,
        feature: runtime.container?.features.dataProtection ?? null,
      },
      space: bundle.space,
      probeKeySlot: () => probeBackupKeySlot(runtime.container?.ports.secureStore ?? null),
      execute: executeBackupNow,
      now: () => Date.now(),
      warn: (message) => console.warn(message),
    })
      .then((feedback) => {
        console.warn(`[protection] 立即备份结论 ${feedback.code}：${feedback.text}`)
        if (feedback.ok) {
          setBackupFailure(null)
          setBackupRaw(null)
          setLastSuccessAtMs(feedback.doneAtMs)
          setBackupNotice({ ok: true, text: feedback.text })
        } else {
          setBackupFailure({ text: feedback.text })
          setBackupRaw(feedback.raw)
        }
        reload()
      })
      .catch((error: unknown) => {
        // 兜底：结论函数本身炸了也不能静默 —— 卡片上必须出现一句话
        console.warn(`[protection] 立即备份结论生成失败：${rawReasonOf(error)}`)
        setBackupFailure(toUserMessage({ code: 'backup-failed' }, 'backup'))
        setBackupRaw(rawReasonOf(error))
        reload()
      })
      .finally(() => {
        setBackupBusy(false)
      })
  }, [backupBusy, freeBytes, volume, view?.readOnly, runtime.readOnly, runtime.container, bundle.space, reload])

  const onConfirmRestore = useCallback(() => {
    if (selectedId === null || restoreBusy) {
      return
    }
    const targetId = selectedId
    const targetLabel = restoreView.plan === null ? '目标代' : `第 ${String(restoreView.plan.targetGeneration)} 代`
    setSelectedId(null)
    setRestoreBusy(true)
    setRestoreRaw(null)
    setRestoreNotice({ ok: true, text: `正在恢复${targetLabel}…` })
    void executeRestoreFlow({
      points: pointsInput,
      targetId,
      capturableObjects: pointsInput.length,
      datastoreReadable: !unreadable,
      previouslyProtected: protectIds,
      readOnly: view?.readOnly ?? runtime.readOnly,
      feature: runtime.container?.features.dataProtection ?? null,
      // S08：恢复是高风险操作（覆盖现场），先按真实体积 + 剩余空间过闸
      space: { volume: toDataVolume(volume), freeBytes },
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
    })
      .then((outcome) => {
        setProtectIds(outcome.protectIds)
        setRestoreResult(outcome.resultView)
        if (outcome.ok) {
          setRestoreNotice({
            ok: true,
            text: `恢复完成：已回到${targetLabel}，${String(outcome.resultView.sessions ?? 0)} 个会话 / ${String(outcome.resultView.files ?? 0)} 个对象`,
          })
        } else {
          setRestoreRaw(`restore | ${outcome.code}`)
          setRestoreNotice({
            ok: false,
            text: toUserMessage(outcome.code === 'space-blocked' ? spaceInputOf(bundle.space) : { code: outcome.code }, 'restore').text,
          })
        }
        reload()
      })
      .catch((error: unknown) => {
        console.warn(`[protection] 恢复抛错：${rawReasonOf(error)}`)
        setRestoreRaw(`restore | ${rawReasonOf(error)}`)
        setRestoreNotice({ ok: false, text: toUserMessage({ code: 'restore-failed' }, 'restore').text })
        reload()
      })
      .finally(() => {
        setRestoreBusy(false)
      })
  }, [
    selectedId,
    restoreBusy,
    restoreView.plan,
    pointsInput,
    unreadable,
    protectIds,
    view?.readOnly,
    runtime.readOnly,
    runtime.container,
    reload,
    volume,
    freeBytes,
    bundle.space,
  ])

  /** 统一导入 / 导出：状态机与端口全在 `useProtectionArchive`；导入成功后保护状态与占用都要重读。 */
  const archive = useProtectionArchive({
    readOnly: runtime.readOnly,
    onImported: reload,
  })

  /** 清理临时缓存：只清可重建缓存，成败都给一句人话。 */
  const onClearCache = useCallback(() => {
    if (storagePort === null || clearing) {
      return
    }
    setClearing(true)
    setStorageNotice(null)
    void storagePort
      .clearTempCache()
      .then((result) => {
        setStorageNotice({ ok: true, text: describeClearResult(result.freedBytes) })
        readStorage()
      })
      .catch((error: unknown) => {
        console.warn(`[protection] 清理临时缓存失败：${rawReasonOf(error)}`)
        setStorageRaw(`storage-clear | ${rawReasonOf(error)}`)
        setStorageNotice({ ok: false, text: toUserMessage({ code: 'clear-failed' }, 'storage').text })
      })
      .finally(() => {
        setClearing(false)
      })
  }, [storagePort, clearing, readStorage])

  const rawErrorText = useMemo(() => {
    const lines = [
      backupRaw === null ? null : `backup | ${backupRaw}`,
      archive.state.rawError === null ? null : `transfer | ${archive.state.rawError}`,
      storageRaw,
      restoreRaw,
    ].filter((line): line is string => line !== null)
    return lines.length === 0 ? null : lines.join('\n')
  }, [backupRaw, archive.state.rawError, storageRaw, restoreRaw])

  const t = useCallback((key: string) => translateUntrusted(key), [])

  const onCopyDiagnostics = useCallback(() => {
    const report = buildDiagnosticsReport(Date.now(), {
      cardRows: diagnosticsCardRows(bundle.card.rows, t),
      keySlot,
      space: bundle.space,
      points: bundle.points.items.map((item) => diagnosticsPointLine(item)),
      storage:
        storageReading.phase === 'ready'
          ? [`used=${String(storageReading.summary.usedBytes)}`, `dedupeSaved=${String(storageReading.summary.dedupeSavedBytes)}`]
          : [`phase=${storageReading.phase}`],
      archiveMissing: archive.state.missing,
      rawError: rawErrorText,
      previewDetail: archive.state.previewDetail,
    })
    void loadExpoClipboardModule()
      .then((clipboard) => clipboard.setStringAsync(report))
      .then((written) => {
        setCopyState(written === false ? 'failed' : 'done')
      })
      .catch((error: unknown) => {
        console.warn(`[protection] 复制诊断信息失败：${rawReasonOf(error)}`)
        setCopyState('failed')
      })
  }, [bundle, keySlot, storageReading, archive.state.missing, archive.state.previewDetail, rawErrorText, t])

  if (view === null) {
    return (
      <SettingsPageFrame title={COPY.pageTitle}>
        <View style={[styles.centered, { backgroundColor: tokens.color.sidebarFill }]}>
          <ActivityIndicator />
          <Text style={[styles.body, { color: tokens.color.text }]}>{COPY.loading}</Text>
        </View>
      </SettingsPageFrame>
    )
  }

  const rowOfLastBackup = bundle.card.rows.find((row) => row.id === 'lastBackup')
  const pointsLastBackupMs = typeof rowOfLastBackup?.valueMs === 'number' ? rowOfLastBackup.valueMs : null
  const lastBackupAtMs =
    pointsLastBackupMs === null
      ? lastSuccessAtMs
      : lastSuccessAtMs === null
        ? pointsLastBackupMs
        : Math.max(pointsLastBackupMs, lastSuccessAtMs)

  const userCard = buildUserProtectionCard({
    busy: backupBusy,
    lastBackupAtMs,
    nowMs: Date.now(),
    failure: backupFailure,
    encryptionUnreadable: keySlot !== null && keySlot.state === 'unreadable',
  })

  return (
    <SettingsPageFrame title={COPY.pageTitle}>
      <View style={[styles.flex, { backgroundColor: tokens.color.sidebarFill }]}>
        <ProtectionScreen
          safeModeActive={view.safeMode.active}
          transfer={archive.state}
          storage={buildStorageCardView(storageReading, clearing)}
          storageNotice={storageNotice}
          insets={{ top: 0, bottom: 0 }}
          onViewChats={onViewChats}
          onExport={archive.onExport}
          onImport={archive.onImport}
          onImportFromLink={archive.onImportFromLink}
          onPassphraseChange={archive.onChangePassphrase}
          onPassphraseSubmit={archive.onSubmitPassphrase}
          onConfirmImport={archive.onConfirmImport}
          onCancelImport={archive.onCancel}
          onClearCache={onClearCache}
          diagnostics={{
            backup: { card: userCard, busy: backupBusy, notice: backupNotice, onBackupNow },
            card: bundle.card,
            space: bundle.space,
            points: bundle.points,
            restore: restoreView,
            restoreBusy,
            restoreNotice,
            safeMode: view.safeMode,
            archiveMissing: archive.state.missing,
            rawError: rawErrorText,
            receipt: archive.state.receipt,
            previewDetail: archive.state.previewDetail,
            copyAvailable: true,
            copyState,
            t,
            onCopy: onCopyDiagnostics,
            onSelectPoint: (id) => {
              setRestoreResult(null)
              setSelectedId(id)
            },
            onConfirmRestore,
            onCancelRestore: () => setSelectedId(null),
            onDismissResult: () => setRestoreResult(null),
          }}
        />
      </View>
    </SettingsPageFrame>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  body: { fontSize: 14 },
})
