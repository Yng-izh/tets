/**
 * Expo Router 根布局 —— 只做「壳」：Provider 包装 + Slot 占位。
 *
 * 为什么这里**没有**接 `runBootstrap`：启动五态拦截的判定逻辑已在 src/shell/bootstrap.ts 完成并被
 * 单测逐态驱动，但要真正挂到路由上还需要 composeRoot 的**真端口实现**（expo-sqlite 的
 * SourcePort/TargetPort、SecureStore、FileSystem 等）。那些实现属于 P4，本包不 install、不构建，
 * 因此这里绝不塞一份「假端口」把启动流程走绿——那正是公约禁止的伪成功。
 * P4 接线的落点就在本文件的 `Slot` 外层：拿到 outcome 后 phase==='normal' 渲染 Slot，
 * 其余四态渲染恢复入口（src/presentation 下的恢复页，w8-18 之后）。
 */
import { Slot } from 'expo-router'
import type { ReactNode } from 'react'

import { MobileProviders } from '../src/shell/providers'

export default function RootLayout(): ReactNode {
  return (
    <MobileProviders>
      <Slot />
    </MobileProviders>
  )
}
