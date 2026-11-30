/**
 * Expo Router 根布局 —— 启动四态（ready / blocked / version-too-new / recovering）
 * 与五态迁移拦截在壳上的**唯一挂载点**（W11-08 启动闭环 + W14-01 四态守卫 + W15-06 聊天端口合龙）。
 *
 * 这一层只做五件事，一件都不多做：
 *   1. 调 `runStartupSequence()`（src/bootstrap/index.ts，顺序固定为
 *      `assemble → read-persistence → migrate → enter-ui`）与 `startShell()`（src/shell/bootController.ts）；
 *   2. 按 `mayRenderMainUi(bootState)` 选界面：
 *      · `version-too-new` —— 渲染版本过新拦截页（展示 `foundVersion` / `supportedVersion` 及
 *        「数据比应用新，请升级 App，数据没有丢失」），绝不清库、绝不静默进主界面；
 *      · `blocked` / `recovering`（即 `result.state !== 'ready'`）—— 一律给 `RescueScreen`
 *        （列出全部 `gaps` 与恢复选项，可重试 / 可进只读安全模式）；
 *      · **只有 `mayRenderMainUi(bootState)` 为真（即 `ready`）**（或用户显式点击进入只读安全模式）时，
 *        才渲染 `<Slot />`；
 *   3. 在 `mayRenderMainUi(bootState)` 为真且 `result.container !== null` 时，调用
 *      `createChatScreenPorts(result.container, { sessionId: activeSessionId })` 构造聊天工作台端口，
 *      并用 `<ChatScreenPortsProvider ports={chatPorts}>` 包裹 `<Slot />`（只读安全模式或非 ready 态
 *      绝不暴露可写聊天端口）；
 *   4. 把 `unavailable` / `blocked` 的原因**原样**显示出来（缺哪个端口、等谁、为什么装配失败），
 *      不换成「加载失败，请重试」这种既不真也没用的话；
 *   5. 挂 `runStartupRecovery()`（src/shell/startupRecovery.ts）—— 把上次中断的流式回复恢复成中断态，
 *      并把「恢复了几条、每条多少字」交给界面。它**失败也不阻塞启动**，但必须把那句
 *      「未保存内容可能丢失」显示出来。
 *
 * 「迁移失败不许自动重试、不许清库」在这里同样是结构性的保证：本文件没有重试循环、
 * 没有清库调用，每次挂载 / 每次点「重试」只跑一次；重试是**用户点出来的动作**。
 */
import { Link, Slot, Stack, useGlobalSearchParams, usePathname } from 'expo-router'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useReducedMotion } from 'react-native-reanimated'
import { ActivityIndicator, AppState, Appearance, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import endpointsConfig from '../../../config/endpoints.json'
import { createNativeFilePort } from '@jingluo/infrastructure/filesystem/native'
import { createNativeNetworkPort } from '../../../src/infrastructure/platform/native/netSseNative.js'
import { createNativeSecureStore } from '../../../src/infrastructure/platform/native/secureStoreNative.js'
import { createExpoSqliteDriver } from '../../../src/infrastructure/storage/sqlite/expoSqliteDriver.js'
import { applySqliteSchema } from '../../../src/infrastructure/storage/sqlite/schema.js'
import { translateUntrusted } from '../../../src/i18n/index.js'
import { readPersistedTombstones } from '../../../src/services/chat/protection/tombstoneStore.js'
import {
  describeBootState,
  mayRenderMainUi,
  runStartupSequence,
  type BootState,
  type StartupSequenceResult,
  type VersionTooNewBootState,
} from '../src/bootstrap/index.js'
import { ChatScreenPortsProvider } from '../src/presentation/chat/chatScreenPortsContext.js'
import { restoreAccountSession } from '../src/presentation/accounts/sessionRestore.js'
import { attachSettingsPersistence, useSettingsStore } from '../src/presentation/settings/settingsStore.js'
import { createChatScreenPorts, recoverInterruptedReplies } from '../src/presentation/chat/chatScreenWiring.js'
import { assembleFullMobileEnvironment } from '../src/shell/adapters/productionAssembly.js'
import {
  BootDatabaseRefusedError,
  createBootPorts,
  describeBootPortDecisions,
  openDatabaseAfterLegacyProbe,
  resolveLegacyProbeBridge,
} from '../src/shell/adapters/bootPorts.js'
import { createProductionPlatformPorts } from '../src/shell/adapters/productionPorts.js'
import { startShell } from '../src/shell/bootController'
import type { ShellEnvironmentLoader, ShellResult, ShellState } from '../src/shell/bootController'
import type { BootPhase } from '../src/shell/bootstrap'
import type { MobilePlatform, PlatformPorts } from '../src/shell/composeRoot'
import { createMobileEnvironmentLoader, describePortSlots } from '../src/shell/featureWiring'
import { ForcedUpdateDialog } from '../src/shell/ForcedUpdateDialog'
import { MobileProviders, MOBILE_THEME, ShellRuntimeProvider } from '../src/shell/providers'
import type { ShellRuntime } from '../src/shell/providers'
import { useScreenInsets } from '../src/shell/screenInsets'
import { resolveActiveChatSession } from '../src/shell/chatRouteSession.js'
import { runStartupRecovery, registerChatRecoveryPort } from '../src/shell/startupRecovery'
import type { StartupRecoveryReport } from '../src/shell/startupRecovery'
import { useStartupUpdateGate } from '../src/shell/useStartupUpdateGate'
import { LEGACY_IDB_ORIGIN, installLegacyProbeBridge } from '../src/shell/adapters/legacyMigrationBridge.js'
import { LegacyIdbProbeWebViewHost, createLegacyIdbProbeWebViewHost } from '../src/shell/adapters/webViewLegacyIdbHost.js'
import { createQuickCryptoHost } from '../src/infrastructure/platform/native/quickCryptoNative.js'

/**
 * 旧库 IDB 所在的 origin（S01-1）。
 *
 * IndexedDB 按 origin 分账：探测 WebView 必须用**旧壳当年那个 origin** 打开页面，否则读到的是
 * 另一个（空的）库，而「空」会被判成「用户没有旧数据」。旧壳是 Capacitor 8 打的本地页面
 * （仓库根 `capacitor.config.ts` 没有配 `server.origin` ⇒ 走缺省 scheme）：
 *   · Android：`https://localhost`
 *   · iOS：`capacitor://localhost`
 * 两个都登记在 `LEGACY_IDB_ORIGIN_ALTERNATIVES` 里；这里只按平台选缺省值，不猜第三个。
 */
const resolveLegacyIdbOrigin = (): string =>
  Platform.OS === 'ios' ? 'capacitor://localhost' : LEGACY_IDB_ORIGIN

/**
 * 旧库探测桥的宿主（进程级单例）+ 注册。
 *
 * 为什么在**模块顶层**注册而不是在组件 effect 里：`createProductionHostLoader` 是在
 * `runStartupSequence` 里同步调用的，而 `resolveLegacyProbeBridge()` 只认
 * `globalThis.__jingluoLegacyIdbProbeBridge`。注册晚一步，探测就只能是 `capability-blocked`
 * （那就是启动被拒、进不了主界面的老症状）。WebView 本身由下面渲染的
 * `<LegacyIdbProbeWebViewHost />` 提供 —— 状态源先就位，视图随后挂载，探测会排队等它。
 */
const legacyProbeHost = createLegacyIdbProbeWebViewHost()
installLegacyProbeBridge(legacyProbeHost, { origin: resolveLegacyIdbOrigin() })

const resolveMobilePlatform = (): MobilePlatform => {
  if (Platform.OS === 'ios') {
    return 'ios'
  }
  if (Platform.OS === 'web') {
    return 'web'
  }
  return 'android'
}

const createProductionHostLoader = (onSessionLost: () => void): ShellEnvironmentLoader => async () => {
  // 平台端口先备好：这四件都不碰数据库文件，可以在「探测旧库」之前构造。
  const network = createNativeNetworkPort()
  const secureStore = createNativeSecureStore()
  const files = createNativeFilePort()

  // ① 三件安全能力的实情（P0-01 durableFiles / P0-03 readTombstones / P0-02 legacyProbe）。
  //    能拿到真实现就注入；拿不到就显式 blocked + 真实原因（口径见 `src/shell/adapters/bootPorts.ts`）。
  const bootPorts = createBootPorts({
    files,
    // 旧库探测桥（S01-1）：模块顶层已经把 `react-native-webview` 宿主挂到
    // `__jingluoLegacyIdbProbeBridge`，这里只是把它交出去。仍然保留 fail-closed 语义：
    // 桥没挂上（例如宿主拿不到 WebView）就返回 undefined ⇒ probe() 报 capability-blocked ⇒
    // 预检拒绝打开新库（不建空库、不把「不知道」说成「全新安装」），并在救急页给出可操作提示。
    legacyProbeChannel: resolveLegacyProbeBridge(),
    // 墓碑：直接给 `tombstoneStore` 的持久化读。读不出来它就抛，装配层的保护操作据此拒绝；
    // 这里**不**包成 `async () => []` —— 那等于替用户回答「本机没删过东西」。
    readTombstones: () => readPersistedTombstones(),
  })
  for (const line of describeBootPortDecisions(bootPorts.decisions)) {
    console.warn(`[boot] 端口 ${line}`)
  }

  // ② 顺序（P0-02）：**先探测旧库 → 拿到结论 → 只有允许才打开 SQLite / 执行 schema 初始化**。
  //    修复前是先 `createExpoSqliteDriver()` + `applySqliteSchema()`、再谈探测：那会在盘上留下一个
  //    结构完整而内容为空的新库，把「旧数据到底在不在」这个判定依据覆盖掉 —— 下一次启动只会看到
  //    一个可用的新库，「不知道」就被静默洗成「全新安装」。所以 open / initSchema 收进这个闸门。
  const opened = await openDatabaseAfterLegacyProbe(bootPorts.legacyProbe, {
    open: () => createExpoSqliteDriver({ databaseName: 'jingluo-main.db' }),
    initSchema: async (driver) => {
      await applySqliteSchema(driver, { now: () => Date.now() })
    },
  })
  if (opened.kind === 'refused') {
    // 拒绝是一种结论：带上 code（`legacy-store-capability-blocked` 等）与真实原因交给启动序列，
    // 由它落成 `blocked` 并进 RescueScreen —— 不在这里清库、也不兜底建空库。
    throw new BootDatabaseRefusedError(opened)
  }
  const driver = opened.driver
  // 平台端口**只能**是真实现或「明确不可用」，不许再挂测试替身（Phase 5 病灶 4）：
  //   · lifecycle —— 接 RN `AppState`（真实现；连通性因未装 NetInfo 而如实报 degraded）；
  //   · clipboardAudio / checkout / deviceIdentity / appUpdate —— 原生模块尚未迁入，
  //     `capability()` 自报 blocked/not-implemented，方法一律抛 CapabilityError（不返回假成功）。
  // 详细原因与「谁补」写在 `src/shell/adapters/productionPorts.ts` 的逐端口注释里。
  // `AppState` 是 RN 的全局单例（`currentState` 是属性而不是方法），这里包成端口要的
  // `AppStateHandle`（`currentState()` + `addListener`）两件事，别在端口里认识 react-native。
  const adapterAppState = {
    currentState: () => AppState.currentState,
    addListener: (event: 'change', listener: (state: unknown) => void) =>
      AppState.addEventListener(event, listener),
  }
  const adapters: PlatformPorts = createProductionPlatformPorts({ appState: adapterAppState })
  const environment = await assembleFullMobileEnvironment({
    platform: resolveMobilePlatform(),
    driver,
    network,
    secureStore,
    files,
    adapters,
    // S02-2：Hermes 没有 `crypto.subtle`，备份加密走原生引擎（`react-native-quick-crypto`）。
    // 取不到宿主 ⇒ 装配走 WebCrypto 并**如实失败关闭**（报 no-subtle），绝不降级明文。
    backupCryptoHost: createQuickCryptoHost(),
    baseUrl: endpointsConfig.consume.baseUrl,
    // 公告是静态站文件（`/announcements.json`），在分发站（download.*）上，不在消费网关（consume.baseUrl，该主机 404）。
    // 主备按顺序试，第一个回了合法载荷的算成功。
    announcementBaseUrls: [endpointsConfig.download.primaryBase, endpointsConfig.download.fallbackBase],
    translate: (key) => translateUntrusted(key),
    // 会话真失效（refresh 被服务端拒）才会走到这里；真刷新逻辑在 `adapters/accounts.ts` 的默认 token 源里。
    onSessionLost,
    // 三件安全能力的装配入参（P0-01 内容寻址 / P0-02 旧库探测 / P0-03 墓碑读口）：
    // 缺的键不出现，装配层因此走它自己的 fail-closed 分支，而不是「看起来成功」。
    ...bootPorts.hostInputs,
  })
  // WP-C：把启动恢复的进程级端口接上（此前全仓零调用点 ⇒ `runStartupRecovery()` 只会报 not-wired）。
  // 用的是同一个 `sessions.store` 实例 —— 容器随后由 `composeRoot(env)` 装配，拿到的正是这份 apply 过的
  // SQLite 仓储（此处 driver 已开、schema 已建）。**不在这里再 compose 一个容器**：那会装出两套
  // accounts / wallet 服务实例（两个缓存、两个台账），而恢复只需要仓储与时钟。
  registerChatRecoveryPort(() =>
    recoverInterruptedReplies({
      store: environment.ports.features.sessions.store,
      now: () => environment.ports.clock.now(),
    })
  )
  return environment
}

/**
 * 把 `runStartupSequence` 的四态结果投影为 `ShellResult`（保持 `ShellRuntime` 与既有 `RescueScreen` 100% 兼容）。
 * `mayRenderMainUi(seq.state)` 是唯一判断能否进主界面的守卫：
 *   · `ready`           → `state: 'ready'`
 *   · `blocked`         → `state: 'unavailable'`
 *   · `version-too-new` → `state: 'recovery'`（由专门的 `VersionTooNewScreen` 拦截，不进主界面、不清库）
 *   · `recovering`      → `state: 'recovery'`
 */
export const toShellResult = (seq: StartupSequenceResult, phases: readonly BootPhase[]): ShellResult => {
  const ready = mayRenderMainUi(seq.state)
  const shellState: ShellState = ready ? 'ready' : seq.state.kind === 'blocked' ? 'unavailable' : 'recovery'
  const failure =
    seq.state.kind === 'blocked'
      ? { code: seq.state.code, message: seq.state.reason }
      : seq.state.kind === 'recovering' && seq.state.failure !== null
        ? seq.state.failure
        : seq.state.kind === 'version-too-new'
          ? { code: 'version-too-new', message: seq.state.reason }
          : null
  return {
    state: shellState,
    bootstrap: seq.boot,
    container: seq.container,
    phases,
    failure,
  }
}

/**
 * 按启动四态与只读开关决定是否构造聊天工作台端口：
 *   · 只有 `mayRenderMainUi(bootState)` 为真（即 `ready`）、非只读模式、且 `container !== null` 时，
 *     才调用 `createChatScreenPorts(container, { sessionId })` 返回可写端口；
 *   · `blocked` / `version-too-new` / `recovering` 或只读模式下，一律返回 `null`（绝不暴露可写聊天端口）。
 *
 * `insets` 为什么从这里进：聊天工作台（首页顶栏 / 抽屉 / 输入区）与设置弹层的顶底让位
 * 都靠 `ports.insets`，而 `createChatScreenPorts` 的 `insets` 是**可选**参数（缺省 0）。
 * 以前这里没传 ⇒ `app/index.tsx` 一直走 `ZERO_INSETS` ⇒ 首页整屏上移 24dp（状态栏）、
 * 抽屉底行压在导航条上。根布局是唯一读窗口安全区的地方（见 `src/shell/screenInsets.ts`），
 * 所以只在这里把真值灌进端口，页面一个 `paddingTop` 字面量都不用写。
 */
export const resolveChatScreenPorts = (
  seq: StartupSequenceResult | null,
  options: {
    readonly readOnly: boolean
    readonly sessionId: string | null
    /** 系统栏 inset（状态栏 / 导航条）。缺省 = 独立挂载 / 装配未就绪，按 0 处理。 */
    readonly insets?: { readonly top: number; readonly bottom: number }
  },
) => {
  if (seq === null || options.readOnly || !mayRenderMainUi(seq.state) || seq.container === null) {
    return null
  }
  return createChatScreenPorts(seq.container, {
    sessionId: options.sessionId,
    ...(options.insets === undefined ? {} : { insets: options.insets }),
  })
}

/**
 * 启动恢复报告的横幅。三种状态各说各的话：
 *   · `recovered` —— 恢复了几条、每条多少字（用户能对上「那条被截断的回复」）；
 *   · `failed` / `not-wired` —— **原样**显示「未保存内容可能丢失」，不做安慰性改写；
 *   · `clear` —— 什么都不说（没东西可恢复不是需要打扰用户的事）。
 */
const RecoveryNotice = ({ report }: { readonly report: StartupRecoveryReport | null }): ReactNode => {
  if (report === null || report.notice === null) {
    return null
  }
  const warning = report.notice.level === 'warning'
  return (
    <View style={[styles.banner, warning ? styles.bannerWarn : styles.bannerInfo]}>
      <Text style={styles.line}>{report.notice.text}</Text>
      {report.recovered.length > 0 ? (
        <Text style={styles.line}>
          逐条：{report.recovered.map((entry) => `${entry.messageId}（${entry.savedChars} 字）`).join('、')}
        </Text>
      ) : null}
    </View>
  )
}

/**
 * 版本过新拦截页（`version-too-new`）：
 * 存储里的 schema 版本高于当前应用支持的版本。绝不清库、绝不迁移、绝不静默进主界面。
 */
const VersionTooNewScreen = ({
  state,
  report,
  onRetry,
}: {
  readonly state: VersionTooNewBootState
  readonly report: StartupRecoveryReport | null
  readonly onRetry: () => void
}): ReactNode => {
  const summary = describeBootState(state)
  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>{summary.title}</Text>
      <Text style={styles.body}>数据比应用新，请升级 App，数据没有丢失。</Text>
      <RecoveryNotice report={report} />
      <Text style={styles.line}>原因：{state.reason}</Text>
      <Text style={styles.line}>
        检测到的数据版本（foundVersion）：{state.foundVersion === null ? '未知' : String(state.foundVersion)}
      </Text>
      <Text style={styles.line}>当前应用支持版本（supportedVersion）：{String(state.supportedVersion)}</Text>
      <Text style={styles.hint}>
        为保护你的聊天记录，当前版本已拒绝写入与迁移，不会清空或覆盖任何已有数据。请升级到新版本后再打开。
      </Text>
      <Pressable style={styles.button} onPress={onRetry}>
        <Text style={styles.buttonText}>升级后重新检查（不会清库）</Text>
      </Pressable>
    </ScrollView>
  )
}

/**
 * 救急页：把「事实」摆出来（阶段 / 原因码 / 可走的路径 / 缺哪个端口），不做任何自动动作。
 * 两个按钮的语义不同，别混：「重试」= 再跑一次启动序列（用户主动）；「只读安全模式」= 进壳但不许写。
 */
const RescueScreen = ({
  result,
  bootState,
  report,
  phases,
  onRetry,
  onEnterReadOnly,
}: {
  readonly result: ShellResult
  readonly bootState: BootState | null
  readonly report: StartupRecoveryReport | null
  readonly phases: readonly BootPhase[]
  readonly onRetry: () => void
  readonly onEnterReadOnly: () => void
}): ReactNode => {
  const bootstrap = result.bootstrap
  const lines: string[] = []
  if (result.failure !== null) {
    lines.push(`原因：${result.failure.message}（${result.failure.code}）`)
  }
  if (bootState !== null && bootState.kind === 'blocked' && bootState.gaps.length > 0) {
    for (const gap of bootState.gaps) {
      lines.push(`缺口 [${gap.kind}] ${gap.name}：${gap.detail}`)
    }
  }
  if (bootState !== null && bootState.kind === 'recovering') {
    lines.push(`恢复阶段：${bootState.phase}`)
    if (bootState.recoveryOptions.length > 0) {
      lines.push(`恢复选项：${bootState.recoveryOptions.join(' / ')}`)
    }
  }
  if (phases.length > 0) {
    lines.push(`已走流程：${phases.join(' → ')}`)
  }
  if (bootstrap !== null) {
    lines.push(`阶段：${bootstrap.phase}`)
    lines.push(`判定：${bootstrap.decision.state}`)
    if (bootstrap.failure !== undefined) {
      lines.push(`迁移失败：${bootstrap.failure.message}（${bootstrap.failure.code}）`)
    }
    for (const reason of bootstrap.decision.reasons) {
      lines.push(`- ${reason}`)
    }
    lines.push(`可走的恢复路径：${bootstrap.recoveryOptions.join(' / ') || '（无）'}`)
    if (bootstrap.safeMode !== undefined) {
      for (const reason of bootstrap.safeMode.reasons) {
        lines.push(`安全模式证据：${reason}`)
      }
    }
  }
  // 「本机还没接上哪些端口」—— 未接线的槽位逐个点名（等谁、交付物），不让用户对着空白猜。
  const missing = describePortSlots().filter((slot) => slot.state === 'missing')
  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>
        {result.state === 'unavailable' ? '本机装配失败，无法进入应用' : '数据恢复入口'}
      </Text>
      <Text style={styles.body}>
        {result.state === 'unavailable'
          ? '这台机器缺少运行所需的端口，应用不会以「看起来正常」的状态启动。'
          : '数据保持原样：本页不重试迁移、不清理、不写入。请按下面列出的路径处理。'}
      </Text>
      <RecoveryNotice report={report} />
      {lines.map((line) => (
        <Text style={styles.line} key={line}>
          {line}
        </Text>
      ))}
      {/*
        旧库探测通道缺失时的**可操作提示**（S01-1）：这种情况是 fail-closed（拒绝打开新库），
        所以必须说清「卡在哪一步、能做三件事」，而不是让用户对着原因码干瞪眼。
      */}
      {result.failure !== null && result.failure.code.startsWith('legacy-store-') ? (
        <View>
          <Text style={styles.subtitle}>可以这样处理</Text>
          <Text style={styles.line}>1. 完全退出应用后重新打开（旧库探测要等 WebView 内核就绪，冷启动一次通常会成功）。</Text>
          <Text style={styles.line}>2. 若仍然停在这里：确认是**覆盖安装**同一个包名（WebView 的数据按应用隔离，换包名看不到旧库）。</Text>
          <Text style={styles.line}>3. 仍不行请勿卸载重装：卸载会一并清掉旧库。请带着本页原因联系支持，按「导出旧数据」流程处理。</Text>
        </View>
      ) : null}
      {missing.length > 0 ? (
        <View>
          <Text style={styles.subtitle}>还没接上的端口（装配契约）</Text>
          {missing.map((slot) => (
            <Text style={styles.line} key={slot.slot}>
              · {slot.slot}：等 {slot.owner} 的 {slot.deliverable}
            </Text>
          ))}
        </View>
      ) : null}
      <Pressable style={styles.button} onPress={onRetry}>
        <Text style={styles.buttonText}>重试启动（不会清库、不会重跑已完成的迁移）</Text>
      </Pressable>
      {bootstrap !== null || (bootState !== null && bootState.kind === 'recovering' && result.container !== null) ? (
        <Pressable style={styles.button} onPress={onEnterReadOnly}>
          <Text style={styles.buttonText}>进入只读安全模式（禁止写入，只能查看与导出）</Text>
        </Pressable>
      ) : (
        <Text style={styles.hint}>
          没有可用的用例容器，只读安全模式也不可用：这种情况下连「读」都没有可信来源。
        </Text>
      )}
    </ScrollView>
  )
}

const SESSION_EXPIRED_NOTICE = '登录已过期，请重新登录'

/** 登录态失效横幅：本机已清掉失效会话，点「重新登录」进登录页。 */
const SessionExpiredNotice = ({
  notice,
  onDismiss,
}: {
  readonly notice: string | null
  readonly onDismiss: () => void
}): ReactNode => {
  if (notice === null) {
    return null
  }
  return (
    <View style={[styles.banner, styles.bannerWarn]}>
      <Text style={styles.line}>{notice}</Text>
      <Link href="/login" onPress={onDismiss}>
        重新登录
      </Link>
      <Pressable onPress={onDismiss}>
        <Text style={styles.link}>知道了</Text>
      </Pressable>
    </View>
  )
}

/** 判定中：只有这一态允许转圈，并且把已经走过的阶段显示出来（卡在哪一步要看得见）。 */
const LoadingScreen = ({ phases }: { readonly phases: readonly BootPhase[] }): ReactNode => (
  <View style={styles.centered}>
    <ActivityIndicator />
    <Text style={styles.body}>正在检查本地数据…</Text>
    {phases.length > 0 ? <Text style={styles.hint}>{phases.join(' → ')}</Text> : null}
  </View>
)

/** 只读安全模式的常驻横幅：进了壳也要一直提醒「现在不许写」。 */
const ReadOnlyBanner = ({
  report,
  onExit,
}: {
  readonly report: StartupRecoveryReport | null
  readonly onExit: () => void
}): ReactNode => (
  <View style={[styles.banner, styles.bannerWarn]}>
    <Text style={styles.line}>只读安全模式：壳不执行任何写入动作，恢复 / 导入 / 删除全部禁用。</Text>
    <RecoveryNotice report={report} />
    <Link href="/data-protection">打开数据保护（只读）</Link>
    <Pressable onPress={onExit}>
      <Text style={styles.link}>重新启动以退出只读模式</Text>
    </Pressable>
  </View>
)

const readSessionIdParam = (raw: string | string[] | undefined): string | null => {
  const value = typeof raw === 'string' ? raw : Array.isArray(raw) ? (raw[0] ?? '') : ''
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === 'new') {
    return null
  }
  return trimmed
}

const Shell = (): ReactNode => null
export default function RootLayout(): ReactNode {
  const params = useGlobalSearchParams<{ sessionId?: string }>()
  const pathname = usePathname()
  const reducedMotion = useReducedMotion()
  const routeSessionId = readSessionIdParam(params.sessionId)
  const lastChatSessionId = useRef<string | null>(null)
  const activeSessionId = resolveActiveChatSession(pathname, routeSessionId, lastChatSessionId.current)
  useLayoutEffect(() => {
    if (pathname === '/') lastChatSessionId.current = routeSessionId
  }, [pathname, routeSessionId])
  /**
   * 状态栏 / 导航条 inset：**全站只读这一次**（见 `src/shell/screenInsets.ts` 的文件头）。
   * 往下只传 `{top, bottom}` 对象，不在任何页面里写 `paddingTop: 24` 之类的字面量。
   */
  const insets = useScreenInsets()
  const [attempt, setAttempt] = useState(0)
  const [sequenceResult, setSequenceResult] = useState<StartupSequenceResult | null>(null)
  const [result, setResult] = useState<ShellResult | null>(null)
  const [report, setReport] = useState<StartupRecoveryReport | null>(null)
  const [phases, setPhases] = useState<readonly BootPhase[]>([])
  const [readOnlyMode, setReadOnlyMode] = useState(false)
  /** 登录态失效提示（恢复被拒 / 运行中刷新被拒）；用户点关闭或重新登录后清掉。 */
  const [sessionNotice, setSessionNotice] = useState<string | null>(null)
  /**
   * 外观偏好 → 系统方案：除了 `useTokens()`（ui-native 主题 store）之外，把 RN 的 `Appearance` 也强制到
   * 用户选的档（`system` = 解除强制），这样直接读 `useColorScheme()` 的页面（侧栏等）和状态栏也一起跟随。
   */
  const themePreference = useSettingsStore((store) => store.state.theme)
  useEffect(() => {
    try {
      Appearance.setColorScheme(themePreference === 'system' ? 'unspecified' : themePreference)
    } catch {
      // 旧宿主没有这个 API：只失去「强制系统方案」，`useTokens` 仍按偏好换色
    }
  }, [themePreference])
  // 强制更新门禁：独立于启动序列，异步到达；检查中 / 失败 / 不强制都是「放行」。
  const updateGate = useStartupUpdateGate()

  useEffect(() => {
    let alive = true
    setSequenceResult(null)
    setResult(null)
    setPhases([])
    // 启动恢复与启动判定**并行**跑：恢复读检查点，判定读迁移状态，互不等待。
    // 恢复失败不许挡住启动 —— `runStartupRecovery` 自己不抛，只把事实带出来。
    // WP-C：这一次跑的时机早于 SQLite 装配，端口可能还没注册，因此它只给出「诚实但不完整」的结论；
    // 装配完成后（见下面 `bootPromise.then`）会用同一个 store 再跑一次并覆盖它。
    void runStartupRecovery().then((next) => {
      if (alive) {
        setReport(next)
      }
    })
    const collectedPhases: BootPhase[] = []
    const onPhase = (phase: BootPhase): void => {
      collectedPhases.push(phase)
      if (alive) {
        setPhases((prev) => [...prev, phase])
      }
    }
    const hasRegisteredSlots = describePortSlots().some((slot) => slot.state === 'registered')
    // 会话真失效：清本地登录态（service.logout 会 drop 会话、清缓存）并给出可点的「重新登录」提示。
    // 容器在装配完成后才有，所以用闭包变量晚绑定；容器还没出来时只记提示。
    let bootedContainer: ShellResult['container'] = null
    const handleSessionLost = (): void => {
      if (alive) {
        setSessionNotice(SESSION_EXPIRED_NOTICE)
      }
      if (bootedContainer !== null) {
        void bootedContainer.features.accounts.service.logout()
      }
    }
    const loader = hasRegisteredSlots ? createMobileEnvironmentLoader() : createProductionHostLoader(handleSessionLost)
    // 只跑一次（含用户点「重试」）：不轮询、不自增长循环、不重跑迁移。
    // 优先走 W14-01 的 `runStartupSequence`（`assemble → read-persistence → migrate → enter-ui` 四步守卫），
    // 并保持与 `startShell` 的契约一致。
    const bootPromise =
      typeof runStartupSequence === 'function'
        ? runStartupSequence({
            load: loader,
            readPersistence: async () => ({ kind: 'ok' }),
            hooks: { onPhase },
          }).then((seq) => ({ seq, shell: toShellResult(seq, collectedPhases) }))
        : startShell(loader, { onPhase }).then((shell) => ({ seq: null, shell }))
    void bootPromise.then(async ({ seq, shell }) => {
      if (!alive) {
        return
      }
      bootedContainer = shell.container
      // 启动恢复会话：SecureStore → 账号快照 + 内存 token；过期则先刷新，被拒则提示重新登录。
      // 只在主界面可渲染（ready）时做；最多等 2.5 秒让首屏拿到登录态，超时不阻塞（恢复在后台继续，
      // 设置页订阅了账号快照，完成后自会刷新）。
      if (shell.container !== null && shell.state === 'ready') {
        const container = shell.container
        const restoring = restoreAccountSession({
          service: container.features.accounts.service,
          store: container.ports.features.accounts.store,
          nowMs: () => Date.now(),
        }).then(
          (outcome) => {
            if (alive && outcome.status === 'expired') {
              setSessionNotice(SESSION_EXPIRED_NOTICE)
            }
          },
          () => undefined,
        )
        // 外观偏好冷启动读回：不然「深色」要等用户打开设置页才生效（首屏闪一下浅色）。幂等，读失败保持缺省。
        const themeHydrated = attachSettingsPersistence(container.ports.features.settings.store).catch(() => undefined)
        await Promise.race([
          Promise.all([restoring, themeHydrated]),
          new Promise<void>((resolve) => setTimeout(resolve, 2500)),
        ])
        if (!alive) {
          return
        }
      }
      setSequenceResult(seq)
      setResult(shell)
      // WP-C：启动顺序修正 —— 装配完成（driver 已开、schema 已建、容器可用）之后才跑真恢复，
      // 用容器里那份 store 重新注册端口再跑一次，覆盖掉上面那次在「未装配」状态下得到的结论。
      // 容器没装出来（blocked / recovering）就不重跑：那种情况下「未保存内容可能丢失」是诚实的结论。
      const container = shell.container
      if (container === null) {
        return
      }
      registerChatRecoveryPort(() =>
        recoverInterruptedReplies({
          store: container.ports.features.sessions.store,
          now: () => container.ports.clock.now(),
        })
      )
      void runStartupRecovery().then((next) => {
        if (alive) {
          setReport(next)
        }
      })
    })
    return () => {
      // 卸载时只解除回调，不 dispose 容器：容器随进程存活，句柄由 App 退出时统一关闭。
      alive = false
    }
  }, [attempt])

  const retry = useCallback(() => {
    setReadOnlyMode(false)
    setAttempt((value) => value + 1)
  }, [])

  const bootState: BootState | null = sequenceResult?.state ?? null
  const gateReadOnly = sequenceResult?.readOnly?.readOnly === true
  const isReady =
    result !== null &&
    result.state === 'ready' &&
    (bootState === null || mayRenderMainUi(bootState))

  const runtime: ShellRuntime = {
    state: result === null ? 'loading' : result.state,
    container: result === null ? null : result.container,
    // 只读由壳判定：非 ready 一律只读；ready 时看更新闸门或用户是否主动进了只读模式。
    // `updateGate.forced`：强制更新门禁（requiredVersionCode > 本机 versionCode）命中也锁，语义仍是「只读」。
    readOnly: readOnlyMode || gateReadOnly || updateGate.forced || (result !== null && result.state !== 'ready'),
    startupRecovery: report,
    updateGate,
  }

  const chatPorts = useMemo(
    () =>
      resolveChatScreenPorts(sequenceResult, {
        readOnly: runtime.readOnly,
        sessionId: activeSessionId,
        insets,
      }),
    [sequenceResult, runtime.readOnly, activeSessionId, insets],
  )

  return (
    <MobileProviders>
      <ShellRuntimeProvider value={runtime}>
        <Shell />
        {/* 强制更新弹窗挂在根部：不依赖启动四态，救急页 / 只读安全模式下也要能看到；不可关闭 */}
        <ForcedUpdateDialog />
        {/* 旧库探测桥的离屏 WebView（S01-1）：只在有探测在跑时存在，1×1 透明、不接触摸。 */}
        <LegacyIdbProbeWebViewHost host={legacyProbeHost} />
        {result === null ? <LoadingScreen phases={phases} /> : null}
        {result !== null && bootState !== null && bootState.kind === 'version-too-new' ? (
          <VersionTooNewScreen state={bootState} report={report} onRetry={retry} />
        ) : null}
        {result !== null &&
        (bootState === null || bootState.kind !== 'version-too-new') &&
        readOnlyMode ? (
          <ChatScreenPortsProvider ports={null}>
            <View style={styles.flex}>
              <ReadOnlyBanner report={report} onExit={retry} />
              <Slot />
            </View>
          </ChatScreenPortsProvider>
        ) : null}
        {result !== null && !readOnlyMode && isReady ? (
          <ChatScreenPortsProvider ports={chatPorts}>
            <View style={styles.flex}>
              <RecoveryNotice report={report} />
              <SessionExpiredNotice notice={sessionNotice} onDismiss={() => setSessionNotice(null)} />
              {/*
                根导航用 Stack，不是 Slot：Slot 没有导航栈，切分组就会把聊天页整个卸掉 —— 背后只剩一片白，
                回来还得重新装载。两个分组按语义分开呈现：
                  · `(main)` 仍是 transparentModal —— 它现在只剩设置弹层，弹层必须与背后的聊天页共存
                    （遮罩压暗的是**真实存在**的聊天界面，不是一张截图），所以聊天页留在下面不 detach，
                    代价是一次透明合成，而设置本来就是低频动作；
                  · `(screen)` 是普通推屏 —— 钱包 / 模型 / 数据保护 / 会话抽屉是换屏，聊天页应当正常 detach。
                    以前它们也在 `(main)` 里，于是每次进这些整屏页都要做整屏透明合成、聊天页还不释放，
                    那才是切页卡顿的结构性原因。V3 用原生淡入淡出连接同风格外壳，避免整屏横向滑动。
              */}
              <Stack screenOptions={{ headerShown: false, animation: 'none' }}>
                <Stack.Screen
                  name="(main)"
                  options={{
                    presentation: 'transparentModal',
                    animation: reducedMotion ? 'none' : 'fade',
                    animationDuration: 200,
                    contentStyle: { backgroundColor: 'transparent' },
                  }}
                />
                {/* The auxiliary groups are opaque: one native transition, not stacked transparent sheets. */}
                <Stack.Screen name="(screen)" options={{ animation: reducedMotion ? 'none' : 'fade', animationDuration: 180 }} />
                <Stack.Screen name="(auth)" options={{ animation: reducedMotion ? 'none' : 'fade', animationDuration: 180 }} />
              </Stack>
            </View>
          </ChatScreenPortsProvider>
        ) : null}
        {result !== null &&
        (bootState === null || bootState.kind !== 'version-too-new') &&
        !readOnlyMode &&
        result.state !== 'ready' ? (
          <RescueScreen
            result={result}
            bootState={bootState}
            report={report}
            phases={phases}
            onRetry={retry}
            onEnterReadOnly={() => setReadOnlyMode(true)}
          />
        ) : null}
      </ShellRuntimeProvider>
    </MobileProviders>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { padding: 24, gap: 12 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  title: { fontSize: 18, fontWeight: '600' },
  subtitle: { fontSize: 15, fontWeight: '600', marginTop: 8 },
  body: { fontSize: 14, lineHeight: 20 },
  line: { fontSize: 13, lineHeight: 18 },
  hint: { fontSize: 13, lineHeight: 18, color: MOBILE_THEME.color.textMuted },
  banner: { padding: 12, gap: 6, borderRadius: MOBILE_THEME.radius.sm },
  bannerWarn: { backgroundColor: '#fdf2f2', borderColor: MOBILE_THEME.color.danger, borderWidth: 1 },
  bannerInfo: { backgroundColor: MOBILE_THEME.color.surface },
  button: {
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: MOBILE_THEME.radius.md,
    backgroundColor: MOBILE_THEME.color.surface,
    borderColor: MOBILE_THEME.color.border,
    borderWidth: 1,
  },
  buttonText: { fontSize: 14, color: MOBILE_THEME.color.text },
  link: { fontSize: 14, color: MOBILE_THEME.color.danger },
})
