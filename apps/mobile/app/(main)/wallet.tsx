/**
 * 移动端「钱包」路由（W14-03 子项 C / W15-03 子项 B 运行时真链路接线）：
 * 余额卡 + 自动兑现三态 + 手输卡密兑换 + 订单列表 + 网页支付回跳对账。
 *
 * 业务判断在 `apps/mobile/src/presentation/wallet/walletViewModel.ts`（纯函数），
 * 异步编排在 `apps/mobile/src/presentation/wallet/walletRuntime.ts`（纯注入控制器），
 * 本文件只喂状态、翻手势、传「为什么不能点」。
 *
 * 端口来源：
 *   1. 支持通过 `props.deps` 直接注入 `WalletRuntimeDeps`（单测 / 独立挂载）；
 *   2. 否则尝试从 `useShellRuntime()` 的 `container` 中提取（若无 `ShellRuntimeProvider` 则安全回退为空 deps）；
 *   3. `redeemWired` 由两件事同时成立才为真：`deps` 提供了真实 `executeAutoRedeem`（`isRedeemWired`）
 *      **且**容器里确实装着可提交的兑换服务（`features.wallet.service.redeem`）。缺一条就如实置灰 ——
 *      按钮看起来能用但什么都不做，比置灰糟得多；
 *   4. 时间格式化（`Date`）只出现在本路由，不在 ViewModel 里 —— VM 的纯性由用例守着。
 */
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useReducer, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import {
  WalletScreen,
  createWalletRuntimeDeps,
  createWalletState,
  formatYuanWithSymbol,
  isRedeemWired,
  reduceWallet,
  runWalletPayReturn,
  runWalletStartup,
  walletScreenView,
  type WalletContainerLike,
  type WalletRuntimeDeps,
} from '../../src/presentation/wallet/index.js'
import { useShellRuntime } from '../../src/shell/providers.js'
import { openPayLink } from '../../../../src/services/ours/useCases.js'
import { redeemRequestIdOf } from '../../../../src/features/wallet/index.js'
import { zh as w1403Zh } from '../../../../src/i18n/fragments/w14-03.js'
import { isTranslationKey, translateUntrusted } from '../../../../src/i18n/index.js'

const t = (key: string): string =>
  isTranslationKey(key) ? translateUntrusted(key) : ((w1403Zh as Record<string, string>)[key] ?? key)

/** 两位补零（时间格式化用） */
const pad2 = (value: number): string => String(value).padStart(2, '0')

/**
 * 毫秒时间戳 → `YYYY-MM-DD HH:mm`，取**设备本地时区**。
 *
 * 原先写的是 `new Date(ms).toISOString()` 再切串 —— 那是 UTC，东八区会把 17:20 显示成
 * 09:20（整屏订单时间偏 8 小时）。这里用 `getFullYear/getMonth/getDate/getHours/getMinutes`
 * 直取本地时间，不引入任何格式化依赖；读不到 / 非法值返回空串（不编一个时间）。
 */
const formatTimestamp = (ms: number | null): string => {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return ''
  }
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`
}

const useOptionalWalletContainer = (): WalletContainerLike | null => {
  try {
    const runtime = useShellRuntime()
    return (runtime.container ?? null) as WalletContainerLike | null
  } catch {
    return null
  }
}

/**
 * 兑换服务的提交函数。
 *
 * `redeem` 已经正式声明在 `WalletContainerLike.features.wallet.service` 上（类型直接引用领域
 * `RedeemInput` / `WalletResult<RedeemOutcome>`），所以这里不再就地另写一份收窄类型，
 * 直接从容器类型上取 —— 契约只有一处，改一处两边同步。
 *
 * 容器没装 / 没有这个方法就返回 `undefined`（调用方据此如实置灰，绝不假装能用）。
 */
const readRedeemService = (container: WalletContainerLike | null) => {
  const service = container?.features?.wallet?.service
  const redeem = service?.redeem
  if (service === undefined || typeof redeem !== 'function') {
    return undefined
  }
  return redeem.bind(service)
}

/** 账本域的失败档位 → 文案 key（不新增 key：复用既有的 ours… / wallet… 词条） */
const redeemErrorKeyOf = (kind: string): string => {
  if (kind === 'timeout') {
    return 'oursErrTimeout'
  }
  if (kind === 'network') {
    return 'oursErrNetwork'
  }
  return 'wallet.noticeRedeemFailed'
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

  /** 手输卡密的提交路径：容器里真的装着 `features.wallet.service.redeem` 才有 */
  const submitRedeem = readRedeemService(container)
  /**
   * 兑换通道可用 = 自动兑现端口接线 **且** 手输提交路径存在。
   * 两者合一才让按钮变亮：只要有一条路缺失，「兑换」这个承诺就不成立。
   */
  const redeemWired = isRedeemWired(deps) && submitRedeem !== undefined

  /** 「充值」正在打开收款页（防止连点开出两个内嵌浏览器） */
  const [openingPay, setOpeningPay] = useState(false)
  /** 收款页打不开 / 兑换结果的一句话如实提示；null = 没有 */
  const [payNotice, setPayNotice] = useState<string | null>(null)
  /** 兑换请求进行中：屏幕层据此禁用输入框与按钮，防止连点开出两笔 */
  const [redeeming, setRedeeming] = useState(false)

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

  /**
   * 充值：走真实的收款页通道（`src/services/ours/useCases.ts` 的 `openPayLink`）——
   * 每次现取 `/api/pay-link` 的地址并在 App 内浏览器打开；取不到 / 打不开就把**服务端给的
   * 失败文案**原样显示出来。注意：`onClosed` 只代表「用户回来了」，**不代表付款成功**，
   * 所以这里只重刷余额与订单事实，绝不自报入账。
   */
  const onRecharge = useCallback((): void => {
    if (openingPay) {
      return
    }
    setPayNotice(null)
    setOpeningPay(true)
    void openPayLink(() => {
      void runWalletStartup(dispatch, deps)
    })
      .then((outcome) => {
        if (outcome.status === 'error') {
          setPayNotice(t(outcome.messageKey))
        }
      })
      .catch(() => {
        setPayNotice(t('oursPayUnavailable'))
      })
      .finally(() => {
        setOpeningPay(false)
      })
  }, [deps, openingPay])

  /**
   * 订单区「刷新」：**唯一入口是页面底部那份订单列表**（`features.purchases.service.orders()`
   * → `runWalletStartup` 已加载进 `view.orders`）。这里不再另开弹层重复展示同一份订单，
   * 只负责「重新拉一次」余额与订单。
   */
  const onOpenTransactions = useCallback((): void => {
    void runWalletStartup(dispatch, deps)
  }, [deps])

  /**
   * 手输卡密兑换（旧版 `src/components/settings/OursServicesDialog.tsx:1461-1466` 的
   * `submitRedeem(cardNo)` 等价路径）。
   *
   * 修的就是这个 bug：以前 `WalletScreen` 的兑换按钮直接调 `onGoRedeem()` 且**不传任何参数**，
   * 这里又只做 `runWalletStartup`（刷新一次事实）——于是用户敲进输入框的卡密被整条丢弃，
   * 点一下只有页面数字闪一下，服务端什么也没收到。现在卡密确实提交给账本域的
   * `WalletService.redeem({ cardNo, requestId })`。
   *
   * 幂等键按卡密确定（`redeemRequestIdOf(cardNo)` = `redeem:<cardNo>`）：同一张卡 = 同一个
   * requestId，连点 / 重试打到服务端是同一笔，不会重复入账；卡密原文只随请求体的 `cardNo`
   * 发出，不落日志、不进本地状态、也不作为界面回显。
   *
   * 返回 `true` = 服务端已受理（屏幕层据此清空输入框）；`false` = 没受理（卡密留在框里可重试）。
   */
  const onGoRedeem = useCallback(
    async (cardNo: string): Promise<boolean> => {
      const card = cardNo.trim()
      if (redeeming) {
        // 连点：第一次请求还在飞，直接忽略后续点击
        return false
      }
      if (card === '') {
        setPayNotice(t('oursErrCardMissing'))
        return false
      }
      const redeem = readRedeemService(container)
      if (redeem === undefined) {
        // 没有兑换通道就如实说，绝不假装受理
        setPayNotice(t('wallet.redeemUnwired'))
        return false
      }
      setPayNotice(null)
      setRedeeming(true)
      try {
        const result = await redeem({ cardNo: card, requestId: redeemRequestIdOf(card) })
        if (!result.ok) {
          setPayNotice(t(redeemErrorKeyOf(result.error.kind)))
          if (result.error.kind === 'timeout') {
            // 超时 = 结果未知（可能已入账）：按领域纪律先去查账本，**不自动重试**
            await runWalletStartup(dispatch, deps)
          }
          return false
        }
        if (result.value.pending) {
          // 202 / 处理中：不是失败，也不能当成已到账
          setPayNotice(t('oursRedeemProcessing'))
        } else {
          setPayNotice(translateUntrusted('oursRedeemSuccess', { points: formatYuanWithSymbol(result.value.points) }))
        }
        // 兑换回执不带权威余额（移动端网关 `balance: null`）→ 重读一次账本与订单，
        // 界面上的数字只认服务端，不自己加
        await runWalletStartup(dispatch, deps)
        return true
      } catch {
        setPayNotice(t('wallet.noticeRedeemFailed'))
        return false
      } finally {
        setRedeeming(false)
      }
    },
    [container, deps, redeeming],
  )

  return (
    <View style={styles.root}>
      <WalletScreen
        view={view}
        t={t}
        redeemWired={redeemWired}
        redeemBusy={redeeming}
        onRecharge={onRecharge}
        onOpenTransactions={onOpenTransactions}
        onGoRedeem={onGoRedeem}
        onDismissToast={() => dispatch({ type: 'dismiss-toast' })}
      />

      {payNotice === null ? null : (
        <Pressable
          testID="wallet-pay-notice"
          accessibilityRole="alert"
          onPress={() => setPayNotice(null)}
          style={styles.notice}
        >
          <Text style={styles.noticeText}>{payNotice}</Text>
        </Pressable>
      )}

    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  notice: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 24,
    padding: 12,
    borderRadius: 8,
    backgroundColor: '#111418',
  },
  noticeText: { color: '#ffffff', fontSize: 13 },
})
