/**
 * 移动端「会话抽屉」—— 分组列表 / 置顶 / 重命名 / 删除 / 全文搜索 / 点选或新建回跳主聊天工作台（W11-07 + W15-06）。
 *
 * 这一层只做四件事：把控制器状态画出来、把用户手势转成控制器动作、把「为什么不让我点」
 * 如实显示在按钮旁边、以及在用户点选已有会话或点击「新建对话」时跳回 `/` 并切换会话。
 * 业务判断全部在 `src/presentation/settings/useSessionsScreen.ts`。
 *
 * 端口从哪来：当壳容器已就绪（`runtime.container !== null`）时，把容器里的 `sessions.store` 与 `clock`
 * 接进 `createSessionsScreen`，会话分组列表、置顶、重命名即可正常工作；
 * 尚未在壳里接线的端口（全文搜索 / 墓碑落盘 / 清空历史）保持不伪造 —— 对应区块如实显示「未接线：缺少 …」并禁用操作。
 */
import { FlashList } from '@shopify/flash-list'
import { Link, useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'

import {
  createSessionsScreen,
  UNWIRED_LABEL,
  useSessionsScreen,
} from '../../../../src/presentation/settings/index.js'
import type { SessionsScreenPorts } from '../../../../src/presentation/settings/index.js'
import type { SessionSummary } from '../../../../src/services/contracts/chat.js'
import { useShellRuntime } from '../../src/shell/providers.js'

const SESSION_TIMELINE_LABELS: Readonly<Record<string, string>> = {
  sessionHistoryTimelineLabelToday: '今天',
  sessionHistoryTimelineLabelYesterday: '昨天',
  sessionHistoryTimelineLabel7days: '近 7 天',
  sessionHistoryTimelineLabel30days: '近 30 天',
}

const translateTimelineLabel = (key: string): string => SESSION_TIMELINE_LABELS[key] ?? key

/** 构造返回主工作台并切换到指定会话的目标路由（`null` 表示新建对话）。 */
export const buildSessionSwitchHref = (sessionId: string | null): string =>
  sessionId === null || sessionId.trim() === '' ? '/?sessionId=new' : `/?sessionId=${encodeURIComponent(sessionId)}`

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

export default function SessionsScreen(): ReactNode {
  const runtime = useShellRuntime()
  const router = useRouter()

  const ports: SessionsScreenPorts = useMemo(() => {
    if (runtime.container === null) {
      return {}
    }
    return {
      store: runtime.container.ports.features.sessions.store,
      clock: runtime.container.ports.clock,
      translate: translateTimelineLabel,
    }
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

  const rows = toRows(state)
  const deleteBlock = state.blocks.delete
  const pinBlock = state.blocks.pin
  const renameBlock = state.blocks.rename

  return (
    <View style={styles.page}>
      <View style={styles.headerRow}>
        <Text style={styles.title}>会话</Text>
        <View style={styles.rowActions}>
          <Pressable style={styles.action} onPress={onStartNewSession}>
            <Text style={styles.actionText}>新建对话</Text>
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
          {`${UNWIRED_LABEL} · 全文搜索：${state.search.note}`}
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
        <Text style={styles.muted}>{state.blocks['clear-history'].note}</Text>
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
          <Text style={styles.warn}>{`${UNWIRED_LABEL} · ${state.blocks.list.label}`}</Text>
          <Text style={styles.muted}>{state.blocks.list.note}</Text>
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
          return (
            <View style={styles.row}>
              <View style={styles.rowMain}>
                <Pressable onPress={() => onSelectSession(session.id)}>
                  <Text style={styles.rowTitle} numberOfLines={1}>
                    {`${pinned ? '📌 ' : ''}${session.title}`}
                  </Text>
                </Pressable>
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
                  style={[styles.action, styles.dangerAction, !deleteBlock.wired && styles.actionDisabled]}
                  disabled={!deleteBlock.wired}
                  accessibilityState={{ disabled: !deleteBlock.wired }}
                  onPress={() => {
                    void screen.removeSession(session.id)
                  }}
                >
                  <Text style={styles.dangerActionText}>删除</Text>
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
      {!deleteBlock.wired ? <Text style={styles.muted}>{deleteBlock.note}</Text> : null}
    </View>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, padding: 16, gap: 8 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  title: { fontSize: 20, fontWeight: '600' },
  search: { borderWidth: 1, borderColor: '#e3e6ea', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 },
  groupHeader: { fontSize: 13, fontWeight: '600', color: '#5b6470', paddingTop: 12, paddingBottom: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 },
  rowMain: { flex: 1, gap: 4 },
  rowTitle: { fontSize: 15 },
  rowActions: { flexDirection: 'row', gap: 4, alignItems: 'center' },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  inlineInput: { flex: 1, borderWidth: 1, borderColor: '#e3e6ea', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4 },
  action: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: '#e3e6ea' },
  actionDisabled: { opacity: 0.45 },
  actionText: { fontSize: 13 },
  dangerAction: { borderColor: '#b3261e' },
  dangerActionText: { fontSize: 13, color: '#b3261e' },
  warn: { fontSize: 13, color: '#8a5a00' },
  warnBox: { borderWidth: 1, borderColor: '#e0c58a', backgroundColor: '#fdf6e3', borderRadius: 8, padding: 10, gap: 4 },
  errorBox: { borderWidth: 1, borderColor: '#b3261e', borderRadius: 8, padding: 10, gap: 4 },
  emptyBox: { paddingVertical: 24, alignItems: 'center' },
  muted: { fontSize: 12, color: '#5b6470' },
  danger: { fontSize: 12, color: '#b3261e' },
})
