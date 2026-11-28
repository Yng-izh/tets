/**
 * 移动端设置屏路由（W15-05 子项 B）—— `/settings`。
 *
 * 正式切换到 W14-05 的 13 块终态架构（`SettingsScreen` + `selectSettingsPanels` + `settingsRuntime`）：
 *   · 通过 `extractSettingsPortsFromContainer(runtime.container)` 从壳容器动态提取端口：
 *     - 当 `container === null` 时返回 `{}`（4 已接 + 9 明确不支持，每块带具体原因）；
 *     - 当容器装配好 `features` 后，对应区块自动变为 `wired: true`；
 *   · 翻译走 `translateUntrusted`（`src/i18n/index.js`，已合并 `w14_05_zh` / `w14_05_en`）；
 *   · 连接外观主题三态循环（`nextTheme`）、打开数据保护页（`/data-protection`）、打开存储详情、
 *     以及危险操作三道确认门（`executeDangerousAction`）通过后的真实回调执行。
 */
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useCallback, useMemo, useReducer, useState } from 'react'

import { translateUntrusted } from '../../../../src/i18n/index.js'
import { TARGET_SCHEMA_VERSION } from '../../../../src/services/chat/storage/migration/types.js'
import {
  armDangerousAction,
  cancelDangerousAction,
  createDangerGate,
  setIrreversibleAcknowledged,
} from '../../src/presentation/settings/dangerousAction.js'
import type { DangerousActionId } from '../../src/presentation/settings/dangerousAction.js'
import { SettingsScreen, nextTheme } from '../../src/presentation/settings/SettingsScreen.js'
import { selectSettingsPanels } from '../../src/presentation/settings/settingsPanelsViewModel.js'
import {
  executeDangerousAction,
  extractSettingsPortsFromContainer,
} from '../../src/presentation/settings/settingsRuntime.js'
import type { DangerousActionHandlers } from '../../src/presentation/settings/settingsRuntime.js'
import { createSettingsState, reduceSettings } from '../../src/presentation/settings/settingsViewModel.js'
import { noReadOnly, unknownStorageFacts } from '../../src/presentation/settings/storageMigrationStatus.js'
import { useShellRuntime } from '../../src/shell/providers.js'

const ZERO_INSETS = Object.freeze({ top: 0, bottom: 0 })

export default function SettingsRoute(): ReactNode {
  const router = useRouter()
  const runtime = useShellRuntime()
  const [settingsState, dispatch] = useReducer(reduceSettings, undefined, () => createSettingsState())
  const [dangerGate, setDangerGate] = useState(() => createDangerGate())

  const ports = useMemo(
    () => extractSettingsPortsFromContainer(runtime.container),
    [runtime.container],
  )

  const readOnlyFacts = useMemo(
    () =>
      runtime.readOnly
        ? { readOnly: true, reason: 'forced-update' as const, requiredVersionCode: null }
        : noReadOnly(),
    [runtime.readOnly],
  )

  const storageFacts = useMemo(() => unknownStorageFacts(TARGET_SCHEMA_VERSION), [])

  const view = useMemo(
    () =>
      selectSettingsPanels({
        ports,
        preferences: {
          theme: settingsState.theme,
          streamFlushMs: settingsState.streamFlushMs,
          clampedFrom: settingsState.clampedFrom,
        },
        storage: storageFacts,
        readOnly: readOnlyFacts,
        dangerGate,
      }),
    [ports, settingsState.theme, settingsState.streamFlushMs, settingsState.clampedFrom, storageFacts, readOnlyFacts, dangerGate],
  )

  const handlers: DangerousActionHandlers = useMemo(
    () => ({
      resetPreferences: () => {
        dispatch({ type: 'reset' })
      },
      historyClear: async () => {
        const sessions = runtime.container?.features.sessions
        if (sessions === undefined) {
          return
        }
        const listed = await sessions.list()
        for (const summary of listed) {
          await sessions.remove(summary.id)
        }
      },
      sessionsDelete: async () => {
        const sessions = runtime.container?.features.sessions
        if (sessions === undefined) {
          return
        }
        const listed = await sessions.list()
        for (const summary of listed) {
          await sessions.remove(summary.id)
        }
      },
      resetKey: async () => {
        await runtime.container?.ports.secureStore.remove('api-key')
      },
    }),
    [runtime.container],
  )

  const onCycleTheme = useCallback(() => {
    dispatch({ type: 'setTheme', theme: nextTheme(settingsState.theme) })
  }, [settingsState.theme])

  const onOpenDataProtection = useCallback(() => {
    dispatch({ type: 'openDataProtection' })
    router.push('/data-protection')
  }, [router])

  const onOpenStorage = useCallback(() => {
    router.push('/data-protection')
  }, [router])

  const onArmDangerous = useCallback((id: DangerousActionId) => {
    setDangerGate((prev) => armDangerousAction(prev, id))
  }, [])

  const onAcknowledgeIrreversible = useCallback((acknowledged: boolean) => {
    setDangerGate((prev) => setIrreversibleAcknowledged(prev, acknowledged))
  }, [])

  const onCancelDangerous = useCallback(() => {
    setDangerGate(cancelDangerousAction())
  }, [])

  const onConfirmDangerous = useCallback(() => {
    const armedId = dangerGate.armed
    if (armedId === null) {
      return
    }
    void executeDangerousAction({
      gate: dangerGate,
      id: armedId,
      ports,
      handlers,
    }).then((result) => {
      if (result.ok) {
        setDangerGate(cancelDangerousAction())
      }
    })
  }, [dangerGate, ports, handlers])

  return (
    <SettingsScreen
      view={view}
      t={(key) => translateUntrusted(key)}
      insets={ZERO_INSETS}
      onCycleTheme={onCycleTheme}
      onOpenDataProtection={onOpenDataProtection}
      onOpenStorage={onOpenStorage}
      onArmDangerous={onArmDangerous}
      onAcknowledgeIrreversible={onAcknowledgeIrreversible}
      onConfirmDangerous={onConfirmDangerous}
      onCancelDangerous={onCancelDangerous}
    />
  )
}
