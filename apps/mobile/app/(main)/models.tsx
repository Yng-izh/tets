/**
 * 移动端「模型来源」路由（W14-03 子项 A + B / W15-03 子项 A 运行时真链路接线）：
 * 三行手风琴 + 子页 + 托管 Key 对齐 + 协议自动适配。
 *
 * 与 `settings.tsx` / `sessions.tsx` 同一条纪律：业务判断在
 * `apps/mobile/src/presentation/models/modelsViewModel.ts`（纯函数），
 * 异步编排在 `apps/mobile/src/presentation/models/modelsRuntime.ts`（纯注入控制器），
 * 本文件只做三件事 —— 把状态喂给屏幕、把用户手势翻成控制器调用、把「为什么不能点」如实传下去。
 *
 * 端口来源：
 *   1. 支持通过 `props.deps` 直接注入 `ModelsRuntimeDeps`（单测 / 独立挂载）；
 *   2. 否则尝试从 `useShellRuntime()` 的 `container` 中提取（若无 `ShellRuntimeProvider` 则安全回退为空 deps）；
 *   3. `alignWired` 和 `probeWired` 由 `deps` 是否提供真实函数（`isAlignWired` / `isProbeWired`）动态决定，
 *      不再硬编码 `false`。
 */
import type { ReactNode } from 'react'
import { useEffect, useMemo, useReducer } from 'react'

import {
  ModelsScreen,
  createModelsRuntimeDeps,
  createModelsState,
  isAlignWired,
  isProbeWired,
  modelsScreenView,
  probeDecisionOf,
  reduceModels,
  runModelsAlign,
  runModelsProbe,
  type ModelsContainerLike,
  type ModelsRuntimeDeps,
} from '../../src/presentation/models/index.js'
import { useShellRuntime } from '../../src/shell/providers.js'
import type { SourceRowId } from '../../../../src/features/models/index.js'
import { zh as w1403Zh } from '../../../../src/i18n/fragments/w14-03.js'
import { isTranslationKey, translateUntrusted } from '../../../../src/i18n/index.js'

const t = (key: string): string =>
  isTranslationKey(key) ? translateUntrusted(key) : ((w1403Zh as Record<string, string>)[key] ?? key)

const useOptionalModelsContainer = (): ModelsContainerLike | null => {
  try {
    const runtime = useShellRuntime()
    return (runtime.container ?? null) as ModelsContainerLike | null
  } catch {
    return null
  }
}

export interface ModelsRouteProps {
  readonly deps?: ModelsRuntimeDeps
}

export default function ModelsRoute(props: ModelsRouteProps = {}): ReactNode {
  const container = useOptionalModelsContainer()
  const deps = useMemo(
    () => createModelsRuntimeDeps(container, props.deps),
    [container, props.deps],
  )
  const [state, dispatch] = useReducer(reduceModels, undefined, () => createModelsState())
  const view = modelsScreenView(state)
  const probeDecision = probeDecisionOf(state)
  const alignWired = isAlignWired(deps)
  const probeWired = isProbeWired(deps)

  // 启动对齐一次：由 runModelsAlign 读取登录快照并驱动远程下发（首次失败自动重试一次）
  useEffect(() => {
    void runModelsAlign(state, dispatch, deps, 'startup')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps])

  // 进第三方子页才允许后台探一次（≤3s、同址一次）；通道未接线时一次请求都不发
  useEffect(() => {
    if (!probeWired || probeDecision.kind !== 'probe') {
      return
    }
    void runModelsProbe(state, dispatch, deps)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probeWired, probeDecision.kind, deps])

  const openRow = (row: SourceRowId): void => {
    if (row === 'builtin') {
      // 从设置页进入内置服务子页：再对齐一次并清掉旧提示
      void runModelsAlign(state, dispatch, deps, 'settings-open-after-block')
    }
    dispatch({ type: 'open-row', row })
  }

  return (
    <ModelsScreen
      view={view}
      t={t}
      alignWired={alignWired}
      probeWired={probeWired}
      onOpenRow={openRow}
      onBack={() => dispatch({ type: 'back' })}
      onEditDraft={(row, patch) => dispatch({ type: 'edit-draft', row, patch })}
      onRetryAlign={() => {
        void runModelsAlign(state, dispatch, deps, 'manual-retry')
      }}
      onRealign={() => {
        void runModelsAlign(state, dispatch, deps, 'settings-open-after-block')
      }}
    />
  )
}
