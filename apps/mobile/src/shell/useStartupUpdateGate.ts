/**
 * 启动更新门禁的 React 挂载点：冷启动跑一次 `checkStartupUpdateGate`，把结果交给根布局。
 *
 * 为什么是 hook 而不是塞进 `_layout` 的某个 effect：根布局已经很长（启动四态 + 救急页），
 * 门禁的「什么时候问、问不到怎么办」单独放这里，根布局只读返回值。
 *
 * 版本号 / 变体 / 平台取法与 `services/appUpdate.ts` 的 `bundledApp()` / `currentVariant()` 同口径，
 * 但**不 import 那个文件**：它顶层登记了 Capacitor 原生桥，RN 里不能加载。
 */
import { useEffect, useState } from 'react'
import { Platform } from 'react-native'

import { createReleaseManifestPort } from './adapters/updates.js'
import { checkStartupUpdateGate, defaultChannelForVersion, NO_UPDATE_GATE } from './updateGateRuntime.js'
import type { ShellUpdateGate } from './updateGateRuntime.js'

/** 构建期注入的本机版本（Metro 预注入脚本 / app.config 同源）；缺失时读成 0 → 闸门 none。 */
export const installedVersion = (): { readonly name: string; readonly code: number } => ({
  name: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
  code: typeof __APP_VERSION_CODE__ !== 'undefined' ? __APP_VERSION_CODE__ : 0,
})

const runProductionCheck = async (): Promise<ShellUpdateGate> => {
  const installed = installedVersion()
  return checkStartupUpdateGate({
    port: createReleaseManifestPort(),
    installedVersionCode: installed.code,
    variant: typeof __INTERNAL_BUILD__ !== 'undefined' && __INTERNAL_BUILD__ ? 'internal' : 'standard',
    // 渠道：移动端没有 `localStorage`，真源读（`resolveUpdateChannel`）必然回落到默认值，
    // 所以直接取默认渠道 —— 也避免一条逃出本包根的跨包相对 import（MONO-CROSS-PKG-REL）。
    channel: defaultChannelForVersion(installed.name),
    platform: Platform.OS,
    now: () => Date.now(),
  })
}

/** 返回门禁结果；检查期间与任何失败都是 `NO_UPDATE_GATE`（不拦）。 */
export const useStartupUpdateGate = (): ShellUpdateGate => {
  const [gate, setGate] = useState<ShellUpdateGate>(NO_UPDATE_GATE)
  useEffect(() => {
    let alive = true
    void runProductionCheck()
      .then((next) => {
        if (alive) {
          setGate(next)
        }
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])
  return gate
}
