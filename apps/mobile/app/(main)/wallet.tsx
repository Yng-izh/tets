/**
 * 移动端「钱包」路由（W14-03 子项 C / W15-03 子项 B 运行时真链路接线）：
 * 余额卡 + 自动兑现三态 + 订单列表 + 网页支付回跳对账。
 *
 * 业务判断在 `apps/mobile/src/presentation/wallet/walletViewModel.ts`（纯函数），
 * 异步编排在 `apps/mobile/src/presentation/wallet/walletRuntime.ts`（纯注入控制器），
 * 本文件只喂状态、翻手势、传「为什么不能点」。
 *
 * 端口来源：
 *   1. 支持通过 `props.deps` 直接注入 `WalletRuntimeDeps`（单测 / 独立挂载）；
 *   2. 否则尝试从 `useShellRuntime()` 的 `container` 中提取（若无 `ShellRuntimeProvider` 则安全回退为空 deps）；
 *   3. `redeemWired` 由 `deps` 是否提供真实 `executeAutoRedeem` 函数（`isRedeemWired`）动态决定，
 *      不再硬编码 `false`；
 *   4. 时间格式化（`Date`）只出现在本路由，不在 ViewModel 里 —— VM 的纯性由用例守着。
 */
import type { ReactNode } from 'react'
import { useEffect, useMemo, useReducer } from 'react'

import {
  WalletScreen,
  createWalletRuntimeDeps,
  createWalletState,
  isRedeemWired,
  reduceWallet,
  runWalletPayReturn,
  runWalletStartup,
  walletScreenView,
  type WalletContainerLike,
  type WalletRuntimeDeps,
} from '../../src/presentation/wallet/index.js'
import { useShellRuntime } from '../../src/shell/providers.js'
import { zh as w1403Zh } from '../../../../src/i18n/fragments/w14-03.js'
import { isTranslationKey, translateUntrusted } from '../../../../src/i18n/index.js'

const t = (key: string): string =>
  isTranslationKey(key) ? translateUntrusted(key) : ((w1403Zh as Record<string, string>)[key] ?? key)

/** 毫秒时间戳 → `YYYY-MM-DD HH:mm`（UTC；真接线后应换成按设备时区格式化） */
const formatTimestamp = (ms: number | null): string => {
  if (ms === null) {
    return ''
  }
  const iso = new Date(ms).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`
}

const useOptionalWalletContainer = (): WalletContainerLike | null => {
  try {
    const runtime = useShellRuntime()
    return (runtime.container ?? null) as WalletContainerLike | null
  } catch {
    return null
  }
}

export interface WalletRouteProps {
  readonly deps?: WalletRuntimeDeps
  /** 网页支付回跳 URL / query（传入时触发一次回跳对账链路） */
  readonly payReturnUrl?: string | null
}

export default function WalletRoute(props: WalletRouteProps = {}): ReactNode {
  const container = useOptionalWalletContainer()
  const deps = useMemo(
    () => createWalletRuntimeDeps(container, props.deps),
    [container, props.deps],
  )
  const [state, dispatch] = useReducer(reduceWallet, undefined, () => createWalletState())
  const view = walletScreenView(state, formatTimestamp)
  const redeemWired = isRedeemWired(deps)

  useEffect(() => {
    // 打开钱包：自动调 loadWalletFacts() → dispatch loaded → 自动生成 redeem-plan 并执行自动兑现
    void runWalletStartup(dispatch, deps)
  }, [deps])

  useEffect(() => {
    if (props.payReturnUrl === undefined || props.payReturnUrl === null) {
      return
    }
    void runWalletPayReturn(state, dispatch, deps, props.payReturnUrl)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.payReturnUrl, deps])

  return (
    <WalletScreen
      view={view}
      t={t}
      redeemWired={redeemWired}
      onRecharge={() => undefined}
      onOpenTransactions={() => undefined}
      onGoRedeem={() => {
        void runWalletStartup(dispatch, deps)
      }}
      onDismissToast={() => dispatch({ type: 'dismiss-toast' })}
    />
  )
}
