/**
 * 移动端「会话抽屉」—— 分组列表 / 置顶 / 重命名 / 删除 / 全文搜索 / 点选或新建回跳主聊天工作台（W11-07 + W15-06）。
 *
 * 这一层只做四件事：把控制器状态画出来、把用户手势转成控制器动作、把「为什么不让我点」
 * 如实显示在按钮旁边、以及在用户点选已有会话或点击「开启新对话」时跳回 `/` 并切换会话。
 * 业务判断全部在 `src/presentation/settings/useSessionsScreen.ts`。
 *
 * 端口从哪来：当壳容器已就绪（`runtime.container !== null`）时，由 `createSessionsPorts(container)`
 * 把容器里真实存在的能力接进 `createSessionsScreen`（会话仓储 / 时钟 / 搜索 / 清空历史 / 账号作用域 /
 * 附件引用与回收）。仍然接不上的（删除会话要的墓碑落盘 `tombstones`）保持不伪造 ——
 * 对应区块禁用操作，并给用户一句能懂的话（见 `UNAVAILABLE_HINT`；端口层的
 * `UNWIRED_LABEL = '未接线'` 是内部工程说明，**不许**原样显示给用户）。
 *
 * 文案：分组标签、空标题、删除确认全部回退主词典（`src/i18n/zh.ts`），页面里不再另存一份中文。
 */
import { FlashList } from '@shopify/flash-list'
import { Link, useLocalSearchParams, useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'

import { useTokens, type Tokens } from '@jingluo/ui-native'
import { IconPinOutline16 } from '@jingluo/ui-native/icons'

import { translateUntrusted } from '../../../../src/i18n/index.js'
import { createSessionsScreen, useSessionsScreen } from '../../../../src/presentation/settings/index.js'
import type {
  AccountScopePort,
  AttachmentReclaimPort,
  ClearHistoryPort,
  SessionAttachmentRefsPort,
  SessionSearchPort,
  SessionsScreenPorts,
} from '../../../../src/presentation/settings/index.js'
import type { SessionSummary } from '../../../../src/services/contracts/chat.js'
import { getReplyText } from '../../../../src/services/chat/pure/reply.js'
import type { RootContainer } from '../../src/shell/composeRoot.js'
import { SHELL_DEVICE_SCOPE_ID } from '../../src/shell/deletionTombstoneWiring.js'
import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { withDeleteSessionBackupNote } from '../../src/presentation/chat/deleteSessionCopy.js'

/**
 * 分组标签走**主词典**：key 名与旧版逐字一致（`sessionHistoryTimelineLabelToday` / `Yesterday` /
 * `7days` / `30days`，见 `src/i18n/zh.ts:34-37` 的「今天 / 昨天 / 7 天内 / 30 天内」）。
 *
 * 以前这里另写了一份中文表（「近 7 天」「近 30 天」），与旧版措辞不一致，属双轨；
 * 现在删掉本地表直接取主词典。月份分组用分组 key 本身当标签（`pureSessions.groupSessionsPure:50`），
 * 不会走到这里，所以不认识的 key 也不会被显示成兜底文案。
 */
const translateTimelineLabel = (key: string): string => translateUntrusted(key)

/**
 * 端口层的 `note` 是「未接线：缺少 <端口名>」这种内部工程说明（`src/presentation/settings/ports.ts:19-22`，
 * `UNWIRED_LABEL = '未接线'`）——**不许**原样端给用户。这里只给一句用户能懂的话并带上功能名；
 * 缺了哪几个端口由开发者看报告/日志，不占用户界面。
 */
const UNAVAILABLE_HINT = '该功能暂不可用'
const unavailableText = (label: string): string => `${UNAVAILABLE_HINT}：${label}`

/** 构造返回主工作台并切换到指定会话的目标路由（`null` 表示新建对话）。 */
export const buildSessionSwitchHref = (sessionId: string | null): string =>
  sessionId === null || sessionId.trim() === '' ? '/?sessionId=new' : `/?sessionId=${encodeURIComponent(sessionId)}`

/**
 * WP-C：把容器里**真实存在**的能力接成会话抽屉的端口。
 *
 * 每一条都写明来源；接不上的一律不写（控制器把该区块判成 `wired:false` 并禁用操作，
 * 界面按 `unavailableText()` 给用户一句能懂的话，端口名只留在内部说明里）。
 * 说明两处必须说清的边界：
 *   · `tombstones`（删除会话的墓碑落盘）**没有**接 —— 移动端唯一的墓碑后端 `tombstoneStore` 用的是
 *     IndexedDB（idb），移动端没有 idb，也没有任何读端会读它；写进别处（例如 settings 键值表）只是
 *     「写了一条没人读的记录」，等于用空实现骗过 `wired` 判定。所以删除会话保持未接线并如实说明；
 *   · `search` 不是 SQLite FTS5，而是**真的扫盘**：先比会话标题，再逐会话读消息正文（提问正文 +
 *     助手回复的文本块）。返回的是真实命中的会话 id，不是伪造结果；代价是 O(会话数 × 消息数)，
 *     大库会慢，P4 应换成 FTS5 索引。
 */
const createSessionsPorts = (container: RootContainer): SessionsScreenPorts => {
  const store = container.ports.features.sessions.store
  const attachmentPorts = container.ports.features.attachments

  const search: SessionSearchPort = {
    async search(query, options) {
      const needle = query.trim().toLowerCase()
      if (needle === '') {
        return []
      }
      const limit = options?.limit !== undefined && options.limit > 0 ? options.limit : Number.POSITIVE_INFINITY
      const summaries = await store.loadSessionSummaries()
      const hits: string[] = []
      for (const summary of summaries) {
        if (hits.length >= limit) {
          break
        }
        if (summary.title.toLowerCase().includes(needle)) {
          hits.push(summary.id)
          continue
        }
        const session = await store.loadSession(summary.id)
        if (session === undefined) {
          continue
        }
        const matched = session.messages.some((message) =>
          message.role === 'user'
            ? message.content.toLowerCase().includes(needle)
            : getReplyText(message).toLowerCase().includes(needle)
        )
        if (matched) {
          hits.push(summary.id)
        }
      }
      return hits
    },
  }

  const clearHistory: ClearHistoryPort = {
    async clear() {
      // 语义（见 settings/ports.ts 的 ClearHistoryPort）：清空全部消息、**保留会话**，且不写墓碑。
      // 破坏性操作前先拍一代恢复点（与 Web 的 backup.clearHistory 同一条 DP-2 口径）：
      // 拍不出来就不清 —— 宁可让用户看到失败，也不要默默把历史删干净。
      const snapshot = await container.features.dataProtection.backup()
      if (!snapshot.ok) {
        throw new Error(`清空前的恢复点没有落地（${snapshot.reason}）：${snapshot.detail}，因此没有清空任何消息`)
      }
      const summaries = await store.loadSessionSummaries()
      const clearedAt = container.ports.clock.now()
      for (const summary of summaries) {
        const session = await store.loadSession(summary.id)
        if (session === undefined || session.messages.length === 0) {
          continue
        }
        // 整会话覆盖写：消息清空、`rootMessageId: null`（合同里 null = 空会话），会话本身保留。
        // SQLite 仓储是 INSERT OR REPLACE + 外键级联，旧消息与附件引用会一起消失。
        await store.saveSession({ ...session, messages: [], rootMessageId: null, updatedAt: clearedAt })
      }
    },
  }

  const scope: AccountScopePort = {
    async currentScopeId() {
      // 账号作用域 = 当前登录账号 id；没有账号体系时退化到设备 scope（与恢复侧同一个常量，
      // 用例钉过它等于 `protection/activeScope.DEVICE_SCOPE_ID`），不猜一个不存在的账号。
      const identity = container.features.accounts.service.getSnapshot().identity
      return identity === null ? SHELL_DEVICE_SCOPE_ID : identity.accountId
    },
  }

  const attachmentRefs: SessionAttachmentRefsPort = {
    async refsOf(sessionId) {
      // 会话引用了哪些原件：真实来源是 `message_attachments` 引用表（按 session_id 取）。
      const refs = await attachmentPorts.refs.readAll()
      const fileIds = [...new Set(refs.filter((ref) => ref.sessionId === sessionId).map((ref) => ref.attachmentId))]
      // 资源（asset）在移动端没有「按会话归属」的引用表（`app_assets` 是按固定 key 存的聊天背景），
      // 所以这里如实给空集，而不是编几个 id 出来。
      return { fileIds, assetIds: [] }
    },
  }

  const attachments: AttachmentReclaimPort = {
    async reclaim(input) {
      // 复用 F03 的 release 用例：按会话缩减引用，只有引用归零且没有在途解析 / 上传时才删原件字节。
      // 自己再写一遍「数引用 + 删文件」就是第二份真源，且一定会漏掉 deferred 那两种情况。
      const released = await container.features.attachments.release({ kind: 'session', sessionId: input.sessionId })
      return { removedFiles: released.collected, removedAssets: [] }
    },
  }

  return {
    store,
    clock: container.ports.clock,
    translate: translateTimelineLabel,
    search,
    clearHistory,
    scope,
    attachmentRefs,
    attachments,
  }
}

/** 扁平化后的行：分组标题行 + 会话行（FlashList 需要一个一维数组 + 稳定 key）。 */
type Row =
  | { readonly kind: 'group'; readonly key: string; readonly label: string }
  | { readonly kind: 'session'; readonly key: string; readonly session: SessionSummary }

const toRows = (state: ReturnType<ReturnType<typeof createSessionsScreen>['getState']>): Row[] => {
  const rows: Row[] = []
  for (const group of state.groups) {
    rows.push({ kind: 'group', key: `g:${group.key}`, label: group.label })
    for (const session of group.sessions) {
      rows.push({ kind: 'session', key: `s:${session.id}`, session })
    }
  }
  return rows
}

/**
 * 会话行里的置顶标记（旧版 `sider/SessionItem.module.css:98-103` 的 `.pin`：
 * 16px 线图钉、`margin-left: 4px`（手机档 2px）、颜色 `--dsw-alias-label-secondary`）。
 * 图标用 `@jingluo/ui-native/icons` 里由旧版 `base/icons.tsx` 原样搬过来的 `IconPinOutline16`；
 * 以前这里是在标题里拼 `📌 ` emoji（还带一个尾随空格），既不是旧版图标，也违反「禁止 emoji 当图标」。
 */
export default function SessionsScreen(): ReactNode {
  /**
   * 状态栏 / 导航条让位：全站唯一入口见 `src/shell/screenInsets.ts`。
   * 这一页 `headerShown: false`（自绘标题行），原生 header 不会替它让开系统栏 ——
   * 不补的话标题行会顶到状态栏里，最后一行会话会压在导航条下面。
   */
  const insets = useScreenInsets()
  const runtime = useShellRuntime()
  const router = useRouter()
  const tokens = useTokens()
  // 配色全部来自 tokens（浅/暗两套），所以样式表跟着 token 走，不能在模块级 `StyleSheet.create` 里写死。
  const styles = useMemo(() => createStyles(tokens), [tokens])
  /**
   * 选中行文字色 = `--dsw-alias-brand-primary-invert`：浅色 `theme.css:130` = blue-500、
   * 暗色 `theme.css:183` = bluish-00。tokens 里没有这条 alias（它两侧不是同一个语义档），
   * 按旧版逐条对表取：浅色 `accent`（= blue-500）、暗色 `palette.bluish00`（= bluish-00）。
   */
  const activeTextColor = tokens.scheme === 'dark' ? tokens.palette.bluish00 : tokens.color.accent
  /**
   * 当前会话 id：由聊天工作台的抽屉在跳转时带过来（`/sessions?current=<id>`，
   * 见 `app/index.tsx` 的「查看全部会话」入口）。旧版侧栏是常驻列，靠 `sessions` 里的
   * `activeSessionId` 就地判定；移动端是独立整屏，只能从路由参数拿。
   * 拿不到（空/`new`）就**不高亮任何一行**，不猜一个「大概是这个」的会话。
   */
  const params = useLocalSearchParams<{ current?: string }>()
  const currentParam = typeof params.current === 'string' ? params.current.trim() : ''
  const currentSessionId = currentParam === '' || currentParam === 'new' ? null : currentParam

  const ports: SessionsScreenPorts = useMemo(() => {
    if (runtime.container === null) {
      return {}
    }
    return createSessionsPorts(runtime.container)
  }, [runtime.container])

  const screen = useMemo(() => createSessionsScreen(ports), [ports])
  const state = useSessionsScreen(screen)
  const [renaming, setRenaming] = useState<{ readonly id: string; readonly title: string } | null>(null)

  useEffect(() => {
    if (state.blocks.list.wired) {
      void screen.refresh()
    }
  }, [screen, state.blocks.list.wired])

  const onSelectSession = (sessionId: string): void => {
    router.replace(buildSessionSwitchHref(sessionId))
  }

  const onStartNewSession = (): void => {
    router.replace(buildSessionSwitchHref(null))
  }

  /**
   * 删除会话前的二次确认。
   *
   * 旧版依据 `sider/Sider.tsx:195-231`：点「删除」先弹确认层，标题 `deleteSessionModalContentTitle`
   * （「永久删除对话」，`zh.ts:23`）、正文 `deleteSessionWithFilesDescription`
   * （「删除后，该对话及其中上传的文件将不可恢复。确认删除吗？」，`zh.ts:24`），取消 / 删除两个按钮。
   * 移动端用系统 `Alert`（不引入新的组件依赖），删除键标 `destructive`，取消是默认动作。
   */
  const confirmDeleteSession = (session: SessionSummary): void => {
    Alert.alert(
      translateUntrusted('deleteSessionModalContentTitle'),
      withDeleteSessionBackupNote(translateUntrusted('deleteSessionWithFilesDescription')),
      [
        { text: translateUntrusted('cancel'), style: 'cancel' },
        {
          text: translateUntrusted('delete'),
          style: 'destructive',
          onPress: () => {
            void screen.removeSession(session.id)
          },
        },
      ]
    )
  }

  const rows = toRows(state)
  const deleteBlock = state.blocks.delete
  const pinBlock = state.blocks.pin
  const renameBlock = state.blocks.rename

  return (
    <View style={[styles.page, { paddingTop: insets.top, paddingBottom: insets.bottom, backgroundColor: tokens.color.bg }]}>
      <View style={styles.headerRow}>
        <Text style={styles.title}>会话</Text>
        <View style={styles.rowActions}>
          <Pressable style={styles.action} onPress={onStartNewSession}>
            <Text style={styles.actionText}>{translateUntrusted('newChat')}</Text>
          </Pressable>
          <Link href="/">
            <Text style={styles.actionText}>返回聊天</Text>
          </Link>
        </View>
      </View>

      <TextInput
        style={styles.search}
        placeholder="搜索会话（全文）"
        value={state.query}
        onChangeText={(text) => {
          void screen.setQuery(text)
        }}
        autoCorrect={false}
      />
      {state.search.kind === 'unwired' ? (
        <Text style={styles.warn} accessibilityRole="alert">
          {unavailableText(state.blocks.search.label)}
        </Text>
      ) : null}
      {state.search.kind === 'searching' ? <ActivityIndicator /> : null}
      {state.search.kind === 'ok' ? (
        <Text style={styles.muted}>{`命中 ${state.search.ids.length} 条`}</Text>
      ) : null}
      {state.search.kind === 'error' ? (
        <Text style={styles.danger} accessibilityRole="alert">
          {`搜索失败：${state.search.detail}`}
        </Text>
      ) : null}

      <Pressable
        style={[styles.action, !deleteBlock.wired && styles.actionDisabled]}
        disabled={!deleteBlock.wired}
        accessibilityState={{ disabled: !deleteBlock.wired }}
        onPress={() => {
          void screen.clearHistory()
        }}
      >
        <Text style={styles.actionText}>清空历史</Text>
      </Pressable>
      {!state.blocks['clear-history'].wired ? (
        <Text style={styles.muted}>{unavailableText(state.blocks['clear-history'].label)}</Text>
      ) : null}

      {state.status === 'error' && state.error !== null ? (
        <View style={styles.errorBox} accessibilityRole="alert">
          <Text style={styles.danger}>{`读取会话失败（${state.error.code}）`}</Text>
          <Text style={styles.muted}>{state.error.detail}</Text>
          <Pressable
            style={styles.action}
            onPress={() => {
              void screen.refresh()
            }}
          >
            <Text style={styles.actionText}>重试</Text>
          </Pressable>
        </View>
      ) : null}

      {state.status === 'unwired' ? (
        <View style={styles.warnBox} accessibilityRole="alert">
          <Text style={styles.warn}>{unavailableText(state.blocks.list.label)}</Text>
        </View>
      ) : null}

      <FlashList
        data={rows}
        keyExtractor={(row: Row) => row.key}
        renderItem={({ item }: { item: Row }) => {
          if (item.kind === 'group') {
            return <Text style={styles.groupHeader}>{item.label}</Text>
          }
          const session = item.session
          const pinned = typeof session.pinnedAt === 'number'
          /**
           * 当前会话高亮：旧版 `SessionItem.module.css:20-25`（`.item.active`）——
           * 底 `--dsw-specific-sidebar-nav-item-active-accent`、文字 `--dsw-alias-brand-primary-invert`。
           * 移动端是独立整屏，当前会话只能从路由参数拿（见上面的注释），拿不到就谁都不高亮。
           */
          const active = currentSessionId !== null && session.id === currentSessionId
          return (
            <View
              style={[
                styles.row,
                { backgroundColor: active ? tokens.color.sidebarNavActiveAccent : 'transparent' },
              ]}
            >
              <View style={styles.rowMain}>
                <View style={styles.rowTitleLine}>
                  <Pressable style={styles.rowTitlePress} onPress={() => onSelectSession(session.id)}>
                    {/* 旧版 `SessionItem.tsx:46`：`session.title || t('untitledChat')` —— 空标题回落「新对话」 */}
                    <Text
                      style={[styles.rowTitle, { color: active ? activeTextColor : tokens.color.text }]}
                      numberOfLines={1}
                    >
                      {session.title === '' ? translateUntrusted('untitledChat') : session.title}
                    </Text>
                  </Pressable>
                  {/* 置顶标记（旧版 `.pin`，在标题**之后**）：16px 线图钉 + `margin-left: 2px` */}
                  {pinned ? (
                    <View style={styles.pin}>
                      <IconPinOutline16 size={16} color={tokens.color.textSecondary} />
                    </View>
                  ) : null}
                </View>
                {renaming?.id === session.id ? (
                  <View style={styles.inline}>
                    <TextInput
                      style={styles.inlineInput}
                      value={renaming.title}
                      onChangeText={(text) => setRenaming({ id: session.id, title: text })}
                      autoFocus
                    />
                    <Pressable
                      style={styles.action}
                      onPress={() => {
                        void screen.rename(session.id, renaming.title).then(() => setRenaming(null))
                      }}
                    >
                      <Text style={styles.actionText}>保存</Text>
                    </Pressable>
                    <Pressable style={styles.action} onPress={() => setRenaming(null)}>
                      <Text style={styles.actionText}>取消</Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
              <View style={styles.rowActions}>
                <Pressable
                  style={[styles.action, !pinBlock.wired && styles.actionDisabled]}
                  disabled={!pinBlock.wired}
                  accessibilityState={{ disabled: !pinBlock.wired }}
                  onPress={() => {
                    void screen.togglePin(session.id)
                  }}
                >
                  <Text style={styles.actionText}>{pinned ? '取消置顶' : '置顶'}</Text>
                </Pressable>
                <Pressable
                  style={[styles.action, !renameBlock.wired && styles.actionDisabled]}
                  disabled={!renameBlock.wired}
                  accessibilityState={{ disabled: !renameBlock.wired }}
                  onPress={() => setRenaming({ id: session.id, title: session.title })}
                >
                  <Text style={styles.actionText}>重命名</Text>
                </Pressable>
                <Pressable
                  style={[styles.action, !deleteBlock.wired && styles.actionDisabled]}
                  disabled={!deleteBlock.wired}
                  accessibilityState={{ disabled: !deleteBlock.wired }}
                  onPress={() => confirmDeleteSession(session)}
                >
                  <Text style={styles.dangerActionText}>{translateUntrusted('delete')}</Text>
                </Pressable>
              </View>
            </View>
          )
        }}
        ListEmptyComponent={
          state.status === 'unwired' ? null : (
            <View style={styles.emptyBox}>
              <Text style={styles.muted}>
                {state.status === 'loading' ? '正在读取会话…' : '还没有会话'}
              </Text>
            </View>
          )
        }
      />

      {/* 被拒的操作要留下痕迹：按钮 disabled 的同时把原因写出来，不让用户对着死按钮猜。 */}
      {state.refusal !== null ? (
        <Text style={styles.danger} accessibilityRole="alert">
          {`${state.refusal.code}：${state.refusal.detail}`}
        </Text>
      ) : null}
      {!deleteBlock.wired ? <Text style={styles.muted}>{unavailableText(deleteBlock.label)}</Text> : null}
    </View>
  )
}

/**
 * 整屏会话列表的样式表。**跟着 tokens 走**（浅/暗两套配色），所以用函数生成，
 * 模块级 `StyleSheet.create` 里不能再写死颜色。
 *
 * 每一行的几何全部取旧版 `sider/SessionItem.module.css` 的**手机断点档**（`:138-156`），
 * 分组标题取 `sider/Sider.module.css` 的 `.sectionHeader` 手机档（`:651-655`），
 * 与配套抽屉（`app/index.tsx` 的 `DrawerSessionRow` / `sectionHeader`）逐值一致 ——
 * 「同一行会话」在抽屉里和整屏里必须长得一样，否则用户会觉得点了跳到了另一个列表。
 * 旧版没有这个整屏页（侧栏是常驻列），行语义按 `SessionItem` 对齐。
 */
const createStyles = (tokens: Tokens) =>
  StyleSheet.create({
    page: { flex: 1, backgroundColor: tokens.color.bg },
    // 顶部标题行：`.appName`（`Sider.module.css:25-35`）20px/22px/600 + 品牌色；
    // 行本身取 `.top`（`:13-23`）的 `padding: 15px 0 10px 4px` 与 `margin-bottom: 16px`，
    // 左右 12 是 `.sider` 的 `padding: 6px 12px 0` 里的水平 12
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginBottom: 16,
      paddingTop: 15,
      paddingBottom: 10,
      paddingLeft: 16,
      paddingRight: 12,
    },
    title: { minWidth: 0, fontSize: 20, lineHeight: 22, fontWeight: '600', color: tokens.color.text },
    // 搜索框：`.searchRow`（`:106-123`）+ 手机档（`:612-614`）—— `height: 40px`、
    // `padding: 0 4px 0 10px`、`border-radius: 100px`、底 `--dsw-alias-bg-skeleton`
    search: {
      height: 44,
      marginHorizontal: 16,
      marginTop: 8,
      paddingHorizontal: 10,
      borderRadius: 100,
      backgroundColor: tokens.color.inputFill,
      color: tokens.color.text,
      fontSize: 16,
      lineHeight: 22,
    },
    // 分组标题：`.sectionHeader`（`:412-423`）+ 手机档（`:651-655`）
    // `padding: 4px 10px 3px; font-size: 14px; line-height: 22px; font-weight: 500`
    groupHeader: {
      paddingTop: 4,
      paddingBottom: 3,
      paddingHorizontal: 22,
      fontSize: 14,
      lineHeight: 22,
      fontWeight: '500',
      color: tokens.color.textMuted,
      backgroundColor: tokens.color.bg,
    },
    // 会话行（手机档）：`.item`（`SessionItem.module.css:138-144`）
    // `height: 44px; padding: 11px 6px 11px 12px; border-radius: 16px`
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 48,
      marginHorizontal: 12,
      paddingTop: 11,
      paddingBottom: 11,
      paddingLeft: 12,
      paddingRight: 6,
      borderRadius: 16,
    },
    rowMain: { flex: 1, minWidth: 0 },
    rowTitleLine: { flexDirection: 'row', alignItems: 'center' },
    rowTitlePress: { flex: 1, minWidth: 0 },
    // `.title`（`:89-96`）+ 手机档（`:146-148`）：16px / 行高 22px
    rowTitle: { fontSize: 16, lineHeight: 22 },
    // `.pin`（`:98-103`）+ 触摸档（`:133-135`）：`margin-left: 2px`、不收缩
    pin: { flexDirection: 'row', alignItems: 'center', flexShrink: 0, marginLeft: 2 },
    // 行末操作区取 `.action` 触摸档（`:125-131`）的 `margin-left: 4px` + 右对齐；
    // 里面三个文字按钮用 `.selectionDelete`（`:349-360`）的 `padding: 4px 6px; border-radius: 8px;
    // font-size: 14px; line-height: 20px`
    rowActions: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      flexShrink: 0,
      marginLeft: 4,
      gap: 2,
    },
    inline: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingTop: 4 },
    // 重命名输入框：`.renameInput` 手机档（`:150-155`）
    // `height: 44px; padding: 0 12px; border-radius: 16px; font-size: 16px`、`border: 1px solid brand-primary`
    inlineInput: {
      flex: 1,
      height: 44,
      paddingHorizontal: 12,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: tokens.color.accent,
      backgroundColor: tokens.color.inputBg,
      color: tokens.color.text,
      fontSize: 16,
    },
    action: { paddingHorizontal: 6, paddingVertical: 4, borderRadius: 8 },
    // 旧版 `.listHeaderLink:disabled` / `.selectionDelete:disabled`（`:342-345` / `:368-372`）的 opacities
    actionDisabled: { opacity: 0.6 },
    actionText: { fontSize: 14, lineHeight: 20, color: tokens.color.brandText },
    dangerActionText: { fontSize: 14, lineHeight: 20, color: tokens.color.danger },
    warn: { paddingHorizontal: 12, fontSize: 13, lineHeight: 20, color: tokens.color.warning },
    warnBox: {
      marginHorizontal: 12,
      padding: 10,
      gap: 4,
      borderWidth: 1,
      borderColor: tokens.color.warning,
      backgroundColor: tokens.color.warningBg,
      borderRadius: 8,
    },
    errorBox: {
      marginHorizontal: 12,
      padding: 10,
      gap: 4,
      borderWidth: 1,
      borderColor: tokens.color.danger,
      borderRadius: 8,
    },
    emptyBox: { paddingVertical: 24, alignItems: 'center' },
    // 辅助说明文字：旧版最小档 12px/18px（`theme.css:268-269` `--dsw-font-xs` 一族的 caption 档）
    muted: { paddingHorizontal: 12, fontSize: 12, lineHeight: 18, color: tokens.color.textMuted },
    danger: { paddingHorizontal: 12, fontSize: 12, lineHeight: 18, color: tokens.color.danger },
  })
