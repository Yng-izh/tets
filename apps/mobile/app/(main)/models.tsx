/**
 * 移动端「模型来源」路由（W14-03 子项 A + B）：三行手风琴 + 子页 + 托管 Key 对齐 + 协议自动适配。
 *
 * 与 `settings.tsx` / `sessions.tsx` 同一条纪律：业务判断全在
 * `apps/mobile/src/presentation/models/modelsViewModel.ts`（纯函数），本文件只做三件事 ——
 * 把状态喂给屏幕、把用户手势翻成事件、把「为什么不能点」如实传下去。
 *
 * **端口在这里恒为空对象，这是刻意的**：托管 Key 网关（`/api/v1/keys`）、协议探测通道、
 * 账号登录态都属 P4 装配（装配点在 `apps/mobile/src/shell/**`，不在本工作包写入范围）。
 * 于是：
 *   · `signedIn` 只能是 `false` → 启动对齐按 `planAlign('startup')` 得到 `skip('signed-out')`，
 *     界面显示「请先登录」，**不会**伪造「已对齐」；
 *   · `alignWired` / `probeWired` 都是 `false` → 按钮 disabled 并显示「未接线」，
 *     不发任何请求、不写任何缓存。
 *
 * 进入本屏时做两件事（任务书 A4）：启动对齐一次；用户从设置页点进内置服务子页时再对齐一次
 * （`open-from-settings` —— 那条路径同时把上一次的拦截提示清掉）。
 */
import type { ReactNode } from 'react'
import { useEffect, useReducer } from 'react'

import {
  ModelsScreen,
  createModelsState,
  modelsScreenView,
  probeDecisionOf,
  reduceModels,
} from '../../src/presentation/models/index.js'
import type { SourceRowId } from '../../../../src/features/models/index.js'
import { zh as w1403Zh } from '../../../../src/i18n/fragments/w14-03.js'

/** 见文件头：P4 之前没有网关 / 探测通道，所以这两项恒为未接线；账号态也没有端口，一律按未登录处理 */
const ALIGN_WIRED = false
const PROBE_WIRED = false

const t = (key: string): string => (w1403Zh as Record<string, string>)[key] ?? key

export default function ModelsRoute(): ReactNode {
  const [state, dispatch] = useReducer(reduceModels, undefined, () => createModelsState())
  const view = modelsScreenView(state)
  const probeDecision = probeDecisionOf(state)

  // 启动对齐一次：未登录就 skip（给出「请先登录」），绝不用假端口把「已对齐」走绿
  useEffect(() => {
    dispatch({
      type: 'startup',
      signedIn: false,
      hasLocalKey: false,
      hasIssuedMarker: false,
      nowMs: Date.now(),
    })
  }, [])

  // 进第三方子页才允许后台探一次（≤3s、同址一次）；通道未接线时一次请求都不发
  useEffect(() => {
    if (!PROBE_WIRED || probeDecision.kind !== 'probe') {
      return
    }
    dispatch({ type: 'probe-started' })
    // 真接线后在这里发起一次探测（`probeDecision.timeoutMs`），结果 dispatch `probe-finished`；
    // 失败 / 超时 dispatch `{ type: 'probe-finished', protocol: null }`：静默、不改配置、不落缓存。
  }, [probeDecision.kind])

  const openRow = (row: SourceRowId): void => {
    if (row === 'builtin') {
      // 从设置页进入内置服务子页：再对齐一次并清掉旧提示
      dispatch({
        type: 'open-from-settings',
        signedIn: false,
        hasLocalKey: false,
        hasIssuedMarker: false,
        nowMs: Date.now(),
      })
    }
    dispatch({ type: 'open-row', row })
  }

  return (
    <ModelsScreen
      view={view}
      t={t}
      alignWired={ALIGN_WIRED}
      probeWired={PROBE_WIRED}
      onOpenRow={openRow}
      onBack={() => dispatch({ type: 'back' })}
      onEditDraft={(row, patch) => dispatch({ type: 'edit-draft', row, patch })}
      onRetryAlign={() =>
        dispatch({ type: 'retry-align', hasLocalKey: false, hasIssuedMarker: false, nowMs: Date.now() })
      }
      onRealign={() =>
        dispatch({
          type: 'open-from-settings',
          signedIn: false,
          hasLocalKey: false,
          hasIssuedMarker: false,
          nowMs: Date.now(),
        })
      }
    />
  )
}
