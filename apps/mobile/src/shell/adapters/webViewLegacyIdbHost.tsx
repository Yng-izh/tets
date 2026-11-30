/**
 * S01-1：旧库 IDB 探测桥的**宿主实现**（`react-native-webview`）。
 *
 * 分工：`legacyMigrationBridge.ts` 负责「探测脚本长什么样、结论怎么翻译、桥挂在哪」，
 * 本文件只负责**真的把那段脚本在旧 origin 里跑起来**。三条硬口径（每条都对应一次真实事故）：
 *
 *   1. **`baseUrl` 必须是旧壳那个 origin**。IndexedDB 按 origin 分账：换成别的 origin 读到的是
 *      另一个（空的）库，而「空」会被判断成「用户没有旧数据」。Android 的 Capacitor 壳缺省是
 *      `https://localhost`（见仓库根 `capacitor.config.ts`：没有配 `server.origin`，所以走缺省 scheme），
 *      iOS 是 `capacitor://localhost`。—— 由调用方按平台选一个传进来。
 *   2. **只注入 `assertProbeScriptContract` 通过的那段脚本**。脚本由
 *      `createWebViewLegacyIdbProbeChannel` 生成并先做结构负控（不带版本号的 `.open(` 会被当场拒掉），
 *      本文件只负责套一层「把结果 postMessage 回壳」的驱动，不改写探测逻辑、不碰 IDB。
 *   3. **失败就是失败**：超时 / WebView 报错 / 回包不是 JSON —— 一律 reject，由上层翻成
 *      `probe-failed`（**绝不**翻成 `not-found`）。
 *
 * 为什么用「队列 + 一个离屏 WebView」而不是每次新建：WebView 实例很贵，冷启动一次要几百毫秒；
 * 而且同一时刻只允许一次探测在跑 —— 两个 WebView 抢同一个 origin 的 IDB 会把彼此的结论串掉。
 *
 * 真机验证：**NOT_RUN**。本文件只能证明「接线与失败路径按合同行事」（Node 单测用替身宿主驱动
 * `createWebViewLegacyIdbProbeChannel`）；「Android WebView 里 `databases()` 能列出旧库」必须
 * 真机确认，且**要求新 APK 覆盖安装同一个 applicationId**（WebView 数据目录按应用隔离，
 * 换成另一个包名就看不到旧库 —— 那种情况下探到 `not-found` 是事实，不是缺陷）。
 */
import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { WebView } from 'react-native-webview'

import {
  LEGACY_PROBE_DEFAULT_TIMEOUT_MS,
  LEGACY_PROBE_MESSAGE_KIND,
  type WebViewLegacyIdbHost,
} from './legacyMigrationBridge.js'

/** 一次进行中的探测（渲染离屏 WebView 所需要的最小信息）。 */
export type ActiveLegacyProbe = {
  readonly token: number
  readonly html: string
  readonly origin: string
}

type Job = {
  readonly token: number
  readonly active: ActiveLegacyProbe
  readonly timeoutMs: number
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | null
}

export type LegacyIdbProbeWebViewHost = WebViewLegacyIdbHost & {
  /** 订阅「当前要渲染哪一次探测」（组件用它决定挂不挂 WebView）。 */
  subscribe(listener: (active: ActiveLegacyProbe | null) => void): () => void
  /** 当前探测（组件首次渲染时读一次，避免错过挂载前的那次通知）。 */
  current(): ActiveLegacyProbe | null
  /**
   * WebView 交回结果（`payload` 原样，字符串就交给通道层解析；`Error` = 宿主侧失败）。
   * **过期回包（token 不匹配）直接丢弃**：上一次探测的迟到消息不许当成这一次的结论。
   */
  settle(token: number, payload: unknown): void
}

/**
 * 把探测脚本包成一张「只做回传」的页面。
 *
 * 页面里**不出现任何绝对地址**（origin 由 `baseUrl` 落实），也不碰 IDB —— 唯一做的事是：
 * 跑传入的那段 IIFE，把它的 Promise 结果（或异常）序列化后 `postMessage` 回壳。
 * 刻意不用可选链 / `??`：旧 WebView 内核版本参差（与探测脚本同一口径）。
 */
export const buildLegacyProbeHtml = (token: number, script: string): string => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body><script>
(function () {
  'use strict'
  var TOKEN = ${token};
  function post(payload) {
    try { window.ReactNativeWebView.postMessage(JSON.stringify(payload)); } catch (error) {}
  }
  function fail(error) {
    post({
      kind: ${JSON.stringify(LEGACY_PROBE_MESSAGE_KIND)},
      status: 'probe-failed',
      reason: 'driver-threw:' + String(error && error.message ? error.message : error),
      token: TOKEN
    });
  }
  try {
    var run = ${script};
    Promise.resolve(run).then(post, fail);
  } catch (error) { fail(error); }
})();
</script></body></html>`

/**
 * 造探测宿主（**单例**语义：一个进程一个）。返回的对象既是 `WebViewLegacyIdbHost`
 * （`runProbe`），也是宿主组件订阅的那份状态源。
 */
export const createLegacyIdbProbeWebViewHost = (): LegacyIdbProbeWebViewHost => {
  let nextToken = 1
  let current: Job | null = null
  const queue: Job[] = []
  const listeners = new Set<(active: ActiveLegacyProbe | null) => void>()

  const notify = (): void => {
    const snapshot = current === null ? null : current.active
    for (const listener of [...listeners]) {
      listener(snapshot)
    }
  }

  const finish = (job: Job, settle: () => void): void => {
    if (job.timer !== null) {
      clearTimeout(job.timer)
      job.timer = null
    }
    if (current === job) {
      current = null
    }
    settle()
    // 关掉当前 WebView（换成 null）→ 再起下一个（同一时刻只有一个在跑）。
    notify()
    pump()
  }

  const pump = (): void => {
    if (current !== null) {
      return
    }
    const job = queue.shift()
    if (job === undefined) {
      notify()
      return
    }
    current = job
    job.timer = setTimeout(() => {
      job.timer = null
      finish(job, () => job.reject(new Error(`legacy-probe-timeout:${job.timeoutMs}ms`)))
    }, Math.max(1, job.timeoutMs))
    notify()
  }

  return {
    current: () => (current === null ? null : current.active),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    settle: (token, payload) => {
      const job = current
      if (job === null || job.token !== token) {
        // 迟到 / 错配的回包：丢掉（不是这一次的结论）。
        return
      }
      if (payload instanceof Error) {
        finish(job, () => job.reject(payload))
        return
      }
      if (typeof payload === 'string') {
        let parsed: unknown
        try {
          parsed = JSON.parse(payload) as unknown
        } catch (error) {
          finish(job, () =>
            job.reject(
              new Error(
                `legacy-probe-reply-not-json:${error instanceof Error ? error.message : String(error)}`,
              ),
            ),
          )
          return
        }
        finish(job, () => job.resolve(parsed))
        return
      }
      finish(job, () => job.resolve(payload))
    },
    runProbe: ({ script, origin, timeoutMs }) =>
      new Promise<unknown>((resolve, reject) => {
        const token = nextToken
        nextToken += 1
        queue.push({
          token,
          active: { token, origin, html: buildLegacyProbeHtml(token, script) },
          timeoutMs: timeoutMs > 0 ? timeoutMs : LEGACY_PROBE_DEFAULT_TIMEOUT_MS,
          resolve,
          reject,
          timer: null,
        })
        pump()
      }),
  }
}

/**
 * 离屏 WebView 宿主。挂在根布局里（不进入任何可见界面）：只在有探测在跑时渲染一个 1×1、
 * 透明、不接收触摸的 WebView，跑完立刻卸掉。
 *
 * 为什么必须真的渲染而不是 `new WebView()`：RN 的 WebView 是原生视图，只有进 React 树才会
 * 被创建/加载。所以「宿主」= 这份状态源 + 这个组件，两者缺一不可。
 */
export const LegacyIdbProbeWebViewHost = ({
  host,
}: {
  readonly host: LegacyIdbProbeWebViewHost
}): ReactNode => {
  const [active, setActive] = useState<ActiveLegacyProbe | null>(() => host.current())
  useEffect(() => {
    setActive(host.current())
    return host.subscribe(setActive)
  }, [host])
  if (active === null) {
    return null
  }
  return (
    <View style={styles.offscreen} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <WebView
        key={active.token}
        source={{ html: active.html, baseUrl: active.origin }}
        // 旧 origin 必须被放行：baseUrl 换了就是另一个（空的）IDB。
        originWhitelist={[active.origin, 'about:blank']}
        javaScriptEnabled
        domStorageEnabled
        allowFileAccess={false}
        onMessage={(event) => host.settle(active.token, event.nativeEvent.data)}
        onError={() => host.settle(active.token, new Error('legacy-probe-webview-error'))}
        onHttpError={() => host.settle(active.token, new Error('legacy-probe-webview-http-error'))}
        style={styles.webview}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  // 1×1 透明 + 移出屏幕：不进布局、不被用户看到，但**仍然是真实存在的原生视图**（0×0 在部分
  // Android WebView 上不会加载页面）。
  offscreen: { position: 'absolute', top: -2, left: -2, width: 1, height: 1, opacity: 0 },
  webview: { width: 1, height: 1, backgroundColor: 'transparent' },
})
