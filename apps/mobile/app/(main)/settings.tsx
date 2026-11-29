/**
 * 设置弹层容器 —— `/settings`：**一个**弹层 + 内部切页。
 *
 * 为什么是一个容器而不是 8 个路由：旧版 Android App 的「设置」本来就是一个
 * `android.app.Dialog`，6 个子页共用一个外框，切页只换内容。做成独立路由后每点一个子页
 * 就推一个新的透明原生 Screen，于是「聊天页 + 设置主页 + 设置子页」三层同时做 alpha 合成
 * （切页肉眼可见卡顿），而且每个子页都要重跑一次装配（重读端口、重算区块、重读存储）。
 * 现在外壳与装配都留在本文件，子页只是这里换掉的一块内容 —— 只有一次装配、一个屏幕。
 * 子页路由（`/settings/xxx`）仍然存在，但只做重定向（服务深链与旧链接）。
 *
 * 三个职责：
 *   1. **装配**：`useSettingsRouteModel()` 从壳容器提取端口、跑 `selectSettingsPanels`、
 *      持有危险动作确认门，产出 `SettingsScreenProps`。**全容器只调一次**；
 *   2. **切页状态**：当前是哪一页（`useState<SettingsPage>`，初值来自 `?page=` 深链），
 *      通过 `SettingsNavProvider` 交给外壳与各级行；系统返回键在子页里退回主页；
 *   3. **渲染**：外框 `SettingsDialogShell` 一次画好，内容随当前页换（`SettingsHomePage` /
 *      7 个子页组件），换页只做一个 100ms 淡入。
 *
 * 装配逻辑一字未改：端口提取、journal 事实读取、危险动作三道确认门、`executeDangerousAction`
 * 的回调实现（清空历史 / 删会话 / 重置 Key）全部照搬原实现，只是从页面内联搬进了 hook。
 */
import { useLocalSearchParams, useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Animated, BackHandler } from 'react-native'

import { translateUntrusted } from '../../../../src/i18n/index.js'
import { readJournal } from '../../../../src/services/chat/storage/migration/journal.js'
import { TARGET_SCHEMA_VERSION } from '../../../../src/services/chat/storage/migration/types.js'
import {
  armDangerousAction,
  cancelDangerousAction,
  createDangerGate,
  setIrreversibleAcknowledged,
} from '../../src/presentation/settings/dangerousAction.js'
import type { DangerousActionId } from '../../src/presentation/settings/dangerousAction.js'
import {
  SettingsAccountPage,
  SettingsAnnouncePage,
  SettingsAppearancePage,
  SettingsDataPage,
  SettingsGeneralPage,
  SettingsHomePage,
  SettingsProfilePage,
  SettingsVoicePage,
  useSettingsDialogNav,
} from '../../src/presentation/settings/SettingsScreen.js'
import type { SettingsScreenProps } from '../../src/presentation/settings/SettingsScreen.js'
import type { SettingsNav, SettingsPage } from '../../src/presentation/settings/settingsNavContext.js'
import { SettingsNavProvider } from '../../src/presentation/settings/settingsNavContext.js'
import { selectSettingsPanels } from '../../src/presentation/settings/settingsPanelsViewModel.js'
import {
  executeDangerousAction,
  extractSettingsPortsFromContainer,
} from '../../src/presentation/settings/settingsRuntime.js'
import type { DangerousActionHandlers } from '../../src/presentation/settings/settingsRuntime.js'
import {
  attachSettingsPersistence,
  resetSettingsToDefault,
  useSettingsStore,
} from '../../src/presentation/settings/settingsStore.js'
import type { ThemePreference } from '../../src/presentation/settings/settingsViewModel.js'
import type { StorageFacts } from '../../src/presentation/settings/storageMigrationStatus.js'
import { noReadOnly, unknownStorageFacts } from '../../src/presentation/settings/storageMigrationStatus.js'
import { MODEL_CREDENTIAL_KEY_PREFIX } from '../../src/shell/adapters/modelsDeps.js'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useShellRuntime } from '../../src/shell/providers.js'
// 外壳画在容器这一层：跨子页复用同一个弹层，切页时它不重挂、不重新计算窗口高度
import { SettingsDialogShell } from '../../../../packages/ui-native/src/settings/SettingsDialogShell.js'

/**
 * 从迁移 journal 读出「数据库版本 / 上次迁移」两项事实（原来用的是 `unknownStorageFacts`，
 * 那是「我不去读，直接说不知道」的占位 —— 于是界面永远显示「读不到（升级 App 后重试）」）。
 *
 * 为什么读 journal 而不是 SQL：容器暴露的是 `ports.journalStore`（迁移 journal 的文本存储），
 * 没有 SQLite driver 句柄；而 `schema_tables.schema_version` 是**每表**版本（当前全为 1），
 * 本来也不能当库级版本用（见 `infrastructure/storage/sqlite/expoSqliteDriver.ts` 的注释）。
 * journal 每次尝试都记 `fromVersion → toVersion`，所以：
 *   · dbVersion     = 最近一次**成功**尝试的 `toVersion`（没有成功记录就如实 null）
 *   · lastMigration = 最后一条尝试的 outcome / 失败码 / 结束时刻
 * journal 读不懂（corrupt）或读失败一律返回 null：调用方继续显示「读不到」，绝不编数字。
 */
const readStorageFacts = async (
  store: Parameters<typeof readJournal>[0] | undefined,
  readDatabaseVersion?: () => Promise<number | null>,
): Promise<StorageFacts | null> => {
  if (store === undefined) {
    return null
  }
  /**
   * 库里真值优先：`PRAGMA user_version` 才是「现在这个库是第几版」。
   * journal 只记本机跑过哪些迁移，新建库根本没 journal —— 旧实现拿它当唯一来源，
   * 于是新装/新建库永远显示「读不到（升级 App 后重试）」，把正常状态说成了故障。
   */
  const versionRead = readDatabaseVersion === undefined ? null : await readDatabaseVersion()
  const read = await readJournal(store)
  if (read.kind === 'corrupt') {
    return null
  }
  if (read.kind === 'absent') {
    // journal 不存在 = 从未执行过迁移（「未执行」是事实，和「读不到」不是一回事）
    return {
      dbVersion: versionRead,
      targetVersion: TARGET_SCHEMA_VERSION,
      lastMigration: { outcome: 'none', code: null, atMs: null },
      block: 'none',
    }
  }
  const entries = read.journal.entries
  let dbVersion: number | null = versionRead
  for (const entry of entries) {
    if (entry.outcome === 'succeeded') {
      dbVersion = versionRead ?? entry.toVersion
    }
  }
  const last = entries.length === 0 ? undefined : entries[entries.length - 1]
  return {
    dbVersion,
    targetVersion: TARGET_SCHEMA_VERSION,
    lastMigration:
      last === undefined
        ? null
        : {
            outcome: last.outcome,
            code: last.failure === undefined ? null : last.failure.code,
            atMs: last.endedAt === undefined ? null : last.endedAt,
          },
    block: 'none',
  }
}

/**
 * 设置屏的统一装配：主页与 6 个子页都调它。
 *
 * **偏好状态不再由本 hook 持有**：原先这里是
 * `useReducer(reduceSettings, undefined, () => createSettingsState())`，于是 7 个路由页各自
 * 拿到一份独立内存状态 —— 在「外观」里切深色，进 `/settings/appearance` 看不到、回主页又变回去，
 * 都是这一个原因。现在状态搬进了 `settingsStore.ts` 的模块级单例（zustand），本 hook 只**订阅**：
 * 主页与 6 个子页读的是同一份 `theme` / `streamFlushMs`，页面卸载重挂也不丢；
 * 容器装了 F13 的键值端口时还会落盘（冷启动读回），没有端口就退化为进程内单例。
 *
 * reducer 语义一字未改：仍然只走 `settingsViewModel.reduceSettings`（夹取 30–60ms、`clampedFrom`
 * 留痕、`navigationIntent` 全部照旧），本 hook 只是不再自己造 state。
 */
export const useSettingsRouteModel = (): SettingsScreenProps => {
  const router = useRouter()
  const runtime = useShellRuntime()
  // 订阅外部 store（dispatch 是稳定引用，选择器只取它，不引起额外重渲染）
  const settingsState = useSettingsStore((store) => store.state)
  const dispatch = useSettingsStore((store) => store.dispatch)
  const [dangerGate, setDangerGate] = useState(() => createDangerGate())

  /**
   * 接上偏好落盘：`ports.features.settings.store` 就是 `shell/adapters/settingsDeps.ts` 装进容器的
   * F13 键值端口（SQLite `settings` 表 / 键值介质）。`attachSettingsPersistence` 幂等 ——
   * 每个子页挂载都会调一次，但只订阅一次、只读回一次；端口未装配时它直接返回，偏好仍是进程内单例。
   */
  const settingsPreferencePort = runtime.container?.ports.features.settings.store
  useEffect(() => {
    void attachSettingsPersistence(settingsPreferencePort).catch(() => undefined)
  }, [settingsPreferencePort])

  const ports = useMemo(() => extractSettingsPortsFromContainer(runtime.container), [runtime.container])

  /**
   * 只读（强制更新）事实。目标版本号来自 `runtime.updateGate.requiredVersionCode`
   * （`shell/updateGateRuntime.ts` 的启动检查结果，已通过「档位 + 版本号比较」双重确认，`providers.tsx`
   * 把它放进 `ShellRuntime`）。门禁没拿到版本号（`null`）时仍走 `SettingsScreen` 的「读不到目标版本号」分支，
   * 不编数字。本机版本号由 Metro 注入的 `__APP_VERSION_CODE__` 提供，比较在门禁里已做完。
   */
  const requiredVersionCode = runtime.updateGate.requiredVersionCode
  const readOnlyFacts = useMemo(
    () =>
      runtime.readOnly
        ? { readOnly: true, reason: 'forced-update' as const, requiredVersionCode }
        : noReadOnly(),
    [runtime.readOnly, requiredVersionCode],
  )

  const [storageFacts, setStorageFacts] = useState<StorageFacts>(() => unknownStorageFacts(TARGET_SCHEMA_VERSION))

  // 读到真实值就替换；读不到（无 journal / corrupt / 抛错）就保留「如实未知」的占位
  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      const facts = await readStorageFacts(
        runtime.container?.ports.journalStore,
        runtime.container?.ports.readDatabaseVersion,
      )
      if (!cancelled && facts !== null) {
        setStorageFacts(facts)
      }
    }
    void load().catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [runtime.container])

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
      /**
       * 恢复默认 = 状态回缺省 + **删掉落盘的键**（不是一个普通 dispatch）：
       * 只回状态的话，下次冷启动又会把存储里的旧偏好读回来，「恢复默认」等于没做。
       */
      resetPreferences: () => resetSettingsToDefault(),
      /**
       * 清空聊天历史 ≠ 删除全部会话。
       *   · 清空历史：会话本身留着（标题、置顶、创建时间都还在），只把消息清掉；
       *   · 删除会话：连会话一起删。
       *
       * F12 的 `sessions` 用例没有「批量删消息、保留会话」的入口，所以这里直接走 store
       * （`loadSessionSummaries → loadSession → saveSession(messages: [])`），
       * 与 `app/(main)/sessions.tsx` 里 clearHistory 的实现保持同一口径。
       * 落盘失败原样抛出：不许吞成「已清空」。
       */
      historyClear: async () => {
        const container = runtime.container
        if (container === null || container === undefined) {
          return
        }
        const store = container.ports.features.sessions.store
        const now = container.ports.clock.now()
        const summaries = await store.loadSessionSummaries()
        for (const summary of summaries) {
          const session = await store.loadSession(summary.id)
          if (session === undefined || session.messages.length === 0) {
            continue
          }
          await store.saveSession({ ...session, messages: [], rootMessageId: null, updatedAt: now })
        }
      },
      sessionsDelete: async () => {
        const sessions = runtime.container?.features.sessions
        if (sessions === undefined) {
          return
        }
        const listed = await sessions.list()
        if (!listed.ok) {
          return
        }
        for (const summary of listed.value) {
          await sessions.remove(summary.id)
        }
      },
      /**
       * 重置模型 Key —— 真正在用的凭据有两处，两处都要清，否则「点了重置，Key 还在」：
       *   ① models 的 `CredentialsPort`：安全存储键 `jingluo.models.credential.<sourceId>`；
       *   ② 账号服务的模型 Key 槽：`features.accounts.service.setModelKey(null)`。
       */
      resetKey: async () => {
        const container = runtime.container
        const secureStore = container?.ports.secureStore
        if (secureStore === undefined) {
          // 失败关闭：读不到安全存储就说失败，不假装清掉了
          throw new Error('安全存储未装配，无法清除模型 Key')
        }
        const keys = await secureStore.keys()
        for (const key of keys) {
          if (key.startsWith(MODEL_CREDENTIAL_KEY_PREFIX)) {
            await secureStore.remove(key)
          }
        }
        const models = container?.ports.features.models
        if (models !== undefined) {
          const sources = await models.catalog.list()
          for (const source of sources) {
            await models.credentials.erase(source.sourceId)
          }
        }
        try {
          await container?.features.accounts.service.setModelKey(null)
        } catch {
          // 没有登录态 → 没有账号槽可清
        }
      },
    }),
    [runtime.container],
  )

  /** 外观页的三张卡直接选档（旧版就是这样：点哪张选哪档，不是循环） */
  const onSelectTheme = useCallback((preference: ThemePreference) => {
    dispatch({ type: 'setTheme', theme: preference })
  }, [])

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

  /**
   * 弹层底边要停在系统导航条上沿（旧版实测 dp 736 = 窗口 760 − 底部 24），
   * 所以必须用真实 safe-area；原来写死 `ZERO_INSETS` 会让弹层贴到窗口底。
   */
  const insets = useSafeAreaInsets()

  return useMemo(
    () => ({
      view,
      t: (key: string) => translateUntrusted(key),
      insets,
      onSelectTheme,
      onOpenDataProtection,
      onOpenStorage,
      onArmDangerous,
      onAcknowledgeIrreversible,
      onConfirmDangerous,
      onCancelDangerous,
    }),
    [
      view,
      onSelectTheme,
      onOpenDataProtection,
      onOpenStorage,
      onArmDangerous,
      onAcknowledgeIrreversible,
      onConfirmDangerous,
      onCancelDangerous,
      insets,
    ],
  )
}

/* ── 容器：一个弹层 + 内部切页 ─────────────────────────────────────────────── */

/**
 * 7 个子页的中文标题 —— 沿用各子页作为独立路由时的标题，切页时**只换标题不换外框**。
 * 主页标题不在这里：它来自 `view.titleKey`（要翻译）。
 */
const SUBPAGE_TITLES: Record<Exclude<SettingsPage, 'home'>, string> = {
  general: '通用',
  account: '账户与消费',
  profile: '账户',
  appearance: '外观',
  voice: '语音',
  data: '数据管理',
  announce: '公告栏',
}

/** `?page=` 的合法取值。数组而不是对象：这里只要「包不包含」，不需要映射。 */
const SETTINGS_PAGES: readonly SettingsPage[] = [
  'home',
  'general',
  'account',
  'profile',
  'appearance',
  'voice',
  'data',
  'announce',
]

/** 深链参数 → 页：非法值（拼错、旧链接、`page=` 空串）一律回落主页，不抛错也不留空白页 */
const toSettingsPage = (raw: string | undefined): SettingsPage =>
  SETTINGS_PAGES.find((page) => page === raw) ?? 'home'

/** 切页淡入时长：100ms 足够暗示「换了一块内容」，又不至于让人等（不做转场动画） */
const PAGE_FADE_MS = 100

/**
 * 当前页的内容块。7 个子页组件都只吃 `SettingsScreenProps`（纯内容、自己不画外壳），
 * 所以这里只需要换组件 —— 装配、外壳、状态全在容器里，不重复。
 */
const renderPage = (current: SettingsPage, model: SettingsScreenProps): ReactNode => {
  switch (current) {
    case 'general':
      return <SettingsGeneralPage {...model} />
    case 'account':
      return <SettingsAccountPage {...model} />
    case 'profile':
      return <SettingsProfilePage {...model} />
    case 'appearance':
      return <SettingsAppearancePage {...model} />
    case 'voice':
      return <SettingsVoicePage {...model} />
    case 'data':
      return <SettingsDataPage {...model} />
    case 'announce':
      return <SettingsAnnouncePage {...model} />
    case 'home':
    default:
      return <SettingsHomePage {...model} />
  }
}

/**
 * 设置弹层容器。
 *
 * 与改动前的差别只有一处，但影响全局：以前 7 个路由各画一遍外壳、各跑一次装配；
 * 现在外壳与装配都只在这里出现一次，子页只是同一棵树里换掉的一块内容。
 */
export default function SettingsRoute(): ReactNode {
  // 装配只跑一次：端口提取、区块计算、storageFacts 读取都在这一句里
  const model = useSettingsRouteModel()
  /**
   * 深链支持：`/settings?page=data` 直接落在「数据管理」。
   * 不用泛型参数（`useLocalSearchParams<{ page?: string }>()`）是因为这里是可选参数、
   * 值还可能是数组，`typeof === 'string'` 是唯一不需要断言就安全的读法。
   */
  const params = useLocalSearchParams()
  const pageParam = typeof params.page === 'string' ? params.page : undefined
  const [page, setPage] = useState<SettingsPage>(() => toSettingsPage(pageParam))

  /**
   * 参数变了就跟着换页：从子页路由重定向进来（`/settings/data` → `/settings?page=data`）时，
   * 同一个容器可能被复用，只在挂载时读一次会停在主页。依赖用 `params.page` 这个字符串本身，
   * 而不是 `params` 对象（后者每次渲染都是新引用，会让内部切页被强制拉回）。
   */
  useEffect(() => {
    setPage(toSettingsPage(pageParam))
  }, [pageParam])

  const openPage = useCallback((next: SettingsPage) => {
    setPage(next)
  }, [])
  const back = useCallback(() => {
    setPage('home')
  }, [])

  /**
   * 系统返回键：子页里退回主页，主页里**不拦** —— 交给默认行为关掉整个弹层（回聊天页）。
   * 这是旧版 Dialog 的行为：返回键先退出子页，再退设置。
   * 订阅必须在 cleanup 里 `remove`：切页会重新订阅，漏掉 cleanup 就会叠出多个监听。
   */
  useEffect(() => {
    if (page === 'home') {
      return undefined
    }
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      back()
      return true
    })
    return () => {
      subscription.remove()
    }
  }, [page, back])

  /**
   * 切页淡入：换内容时从透明过渡到不透明。只动 opacity、走 native driver ——
   * 旧版切页是「同一弹层换内容」，没有任何位移，所以这里也不做转场。
   */
  const fade = useRef(new Animated.Value(1)).current
  useEffect(() => {
    fade.setValue(0)
    const animation = Animated.timing(fade, {
      toValue: 1,
      duration: PAGE_FADE_MS,
      useNativeDriver: true,
    })
    animation.start()
    return () => {
      animation.stop()
    }
  }, [page, fade])

  /** 右上 × 的语义没变：关掉整个弹层（回上一屏 / 深链进来时回主页），复用旧的实现 */
  const dialogNav = useSettingsDialogNav()
  const nav = useMemo<SettingsNav>(
    () => ({ page, openPage, back, close: dialogNav.onClose }),
    [page, openPage, back, dialogNav.onClose]
  )

  const title = page === 'home' ? model.t(model.view.titleKey) : SUBPAGE_TITLES[page]

  return (
    <SettingsNavProvider value={nav}>
      <SettingsDialogShell
        title={title}
        onClose={nav.close}
        // 主页没有返回行（旧版就是这样）；子页回到的是**容器内的主页**，不是一个新路由
        onBack={page === 'home' ? null : nav.back}
        bottomInset={model.insets.bottom}
      >
        <Animated.View style={{ opacity: fade }}>{renderPage(page, model)}</Animated.View>
      </SettingsDialogShell>
    </SettingsNavProvider>
  )
}
