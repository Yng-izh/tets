/**
 * F15 数据保护屏（W11-08）—— `/data-protection`。
 *
 * 这一屏是本波唯一「会碰用户数据」的界面，所以它只显示**用例给的事实**，逻辑全在
 * `src/shell/dataProtectionScreen.ts`（可在 Node 单测里逐条断言），本文件只做渲染与点击。
 *
 * 五块内容，缺一块这屏就不能用：
 *   1. 备份健康三态卡片（已保存 / 已备份 / 已存设备外副本）—— 三件不同的事，各自 yes/no/unknown；
 *   2. 快照历史列表（代数 / 时间 / 操作 / 会话数 / 校验结论）；读不到目录就显示「读不到」，不显示空列表；
 *   3. 恢复前预览：先看清「将覆盖多少会话 + 与现场的差异」，确认后才允许恢复；
 *   4. 加密 / 明文归档的导出与导入入口：**没接线的显式写「未接线」并禁用**，不摆假按钮；
 *   5. 迁移失败 / 只读安全模式的救急页：整屏降级为只读，写动作全部禁用。
 *
 * 只读态来自壳（`useShellRuntime().readOnly`），本文件不自己判 —— 两处判定迟早不一致，
 * 而不一致的那一次一定是「该禁写的地方没禁」。
 */
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import {
  applyRestore,
  buildDataProtectionView,
  previewRestore,
  runBackup,
} from '../../src/shell/dataProtectionScreen'
import type {
  BackupAttempt,
  DataProtectionView,
  RestoreAttempt,
  RestorePreviewView,
  ScreenDeps,
} from '../../src/shell/dataProtectionScreen'
import { MOBILE_THEME, useShellRuntime } from '../../src/shell/providers'

const formatters = {
  time: (ms: number): string => new Date(ms).toLocaleString(),
  bytes: (bytes: number): string => `${Math.round(bytes / 1024)} KiB`,
}

const StateChip = ({ text, tone }: { readonly text: string; readonly tone: 'ok' | 'warn' | 'danger' | 'unknown' }): ReactNode => (
  <Text style={[styles.chip, styles[`chip_${tone}`]]}>{text}</Text>
)

const STATE_LABEL: Readonly<Record<'yes' | 'no' | 'unknown', string>> = {
  yes: '是',
  no: '否',
  unknown: '未知',
}

export default function DataProtectionRoute(): ReactNode {
  const runtime = useShellRuntime()
  const [view, setView] = useState<DataProtectionView | null>(null)
  const [preview, setPreview] = useState<RestorePreviewView | null>(null)
  const [restore, setRestore] = useState<RestoreAttempt | null>(null)
  const [backup, setBackup] = useState<BackupAttempt | null>(null)
  const [busy, setBusy] = useState(false)

  const deps: ScreenDeps = useMemo(
    () => ({
      // 只读态与容器都来自壳：`recovery` / `unavailable` 时容器是 null，屏上一切写动作自动禁用。
      surface: runtime.container === null ? null : runtime.container.features.dataProtection,
      readOnly: runtime.readOnly,
      now: () => Date.now(),
      // 归档端口今天都没接（加密包容器 / 明文归档端口属 P4）：显式写 false，屏上标「未接线」。
      archives: { encryptedWired: false, plaintextWired: false },
    }),
    [runtime.container, runtime.readOnly],
  )

  const reload = useCallback(() => {
    let alive = true
    setBusy(true)
    void buildDataProtectionView(deps)
      .then((next) => {
        if (alive) {
          setView(next)
        }
      })
      .finally(() => {
        if (alive) {
          setBusy(false)
        }
      })
    return () => {
      alive = false
    }
  }, [deps])

  useEffect(() => reload(), [reload])

  const onPreview = useCallback(
    (pointId: string) => {
      setRestore(null)
      void previewRestore(pointId, deps).then(setPreview)
    },
    [deps],
  )

  const onRestore = useCallback(
    (pointId: string) => {
      // 恢复是最后一次确认之后才做的事：先关掉预览，再把结果原样显示（成功/被拒/who blocked 三种）。
      setPreview(null)
      void applyRestore(pointId, deps).then((result) => {
        setRestore(result)
        reload()
      })
    },
    [deps, reload],
  )

  const onBackup = useCallback(() => {
    void runBackup(deps).then((result) => {
      setBackup(result)
      reload()
    })
  }, [deps, reload])

  if (view === null) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator />
        <Text style={styles.body}>正在读取本机保护状态…</Text>
      </View>
    )
  }

  const recoveryNotice = runtime.startupRecovery

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>数据保护</Text>

      {/* 救急页：安全模式（或启动就落在 recovery）时，整屏只读，先说明原因再谈操作。 */}
      {view.safeMode.active ? (
        <View style={[styles.banner, styles.bannerWarn]}>
          <Text style={styles.subtitle}>{view.readOnly ? '只读安全模式' : '安全模式提示'}</Text>
          <Text style={styles.line}>{view.safeMode.message}</Text>
          {view.safeMode.reasons.map((reason) => (
            <Text style={styles.line} key={reason}>
              · {reason}
            </Text>
          ))}
          <Text style={styles.hint}>写入类操作（备份 / 恢复 / 导入）在本模式下全部禁用；只允许查看与导出。</Text>
        </View>
      ) : null}

      {/* 启动恢复报告：失败时那句「未保存内容可能丢失」必须原样出现。 */}
      {recoveryNotice !== null && recoveryNotice.notice !== null ? (
        <View style={[styles.banner, recoveryNotice.notice.level === 'warning' ? styles.bannerWarn : styles.bannerInfo]}>
          <Text style={styles.line}>{recoveryNotice.notice.text}</Text>
        </View>
      ) : null}

      {/* 1. 三态卡片 */}
      <Text style={styles.subtitle}>备份健康状况</Text>
      {view.status.map((card) => (
        <View style={styles.card} key={card.id}>
          <Text style={styles.cardTitle}>{card.title}</Text>
          <StateChip text={STATE_LABEL[card.state]} tone={card.tone} />
          <Text style={styles.line}>{card.detail}</Text>
        </View>
      ))}

      {/* 2. 快照历史 */}
      <Text style={styles.subtitle}>快照历史（恢复点）</Text>
      {!view.points.ok ? (
        <Text style={[styles.line, styles.danger]}>{view.points.problem}</Text>
      ) : view.points.rows.length === 0 ? (
        <Text style={styles.line}>本机还没有任何恢复点。点下面的「立即备份」拍一代。</Text>
      ) : (
        view.points.rows.map((row) => (
          <View style={styles.card} key={row.id}>
            <Text style={styles.cardTitle}>
              #{row.generation} · {row.operation} · {formatters.time(row.createdAt)}
            </Text>
            <Text style={styles.line}>
              {row.sessions} 个会话 / {row.files} 个附件 / {formatters.bytes(row.bytes)} ·{' '}
              {row.valid ? '校验通过' : '校验未通过'} · {row.state}
            </Text>
            {row.problems.map((problem) => (
              <Text style={[styles.line, styles.danger]} key={problem}>
                ⚠ {problem}
              </Text>
            ))}
            <View style={styles.row}>
              <Pressable style={styles.button} onPress={() => onPreview(row.id)}>
                <Text style={styles.buttonText}>恢复前预览</Text>
              </Pressable>
            </View>
          </View>
        ))
      )}

      {/* 3. 恢复前预览：将覆盖多少会话 + 与现场的差异；确认才恢复。 */}
      {preview !== null ? (
        <View style={[styles.card, styles.preview]}>
          <Text style={styles.subtitle}>恢复前预览</Text>
          {!preview.ok ? (
            <Text style={[styles.line, styles.danger]}>
              预览失败（{preview.reason}）：{preview.detail}
            </Text>
          ) : (
            <>
              <Text style={styles.line}>
                这一代会把现场替换成 {preview.willOverwriteSessions} 个会话（{preview.files} 个附件，
                {preview.messages} 条消息）；缺 {preview.missing} 个对象。
              </Text>
              {preview.diff === null ? (
                <Text style={styles.hint}>没有现场只读视图：与当前数据的差异未知（不按「无差异」处理）。</Text>
              ) : (
                <Text style={styles.line}>
                  差异：会话 +{preview.diff.sessions.added} / -{preview.diff.sessions.removed} / ~
                  {preview.diff.sessions.changed}（不变 {preview.diff.sessions.same}）；附件 +
                  {preview.diff.files.added} / -{preview.diff.files.removed} / ~{preview.diff.files.changed}
                </Text>
              )}
              {preview.countMismatch !== null ? (
                <Text style={[styles.line, styles.danger]}>
                  ⚠ 两处计数不一致：目录行说 {preview.countMismatch.rowSessions} 个会话，预览说{' '}
                  {preview.countMismatch.previewSessions} 个 —— 恢复前请先弄清哪个是真的。
                </Text>
              ) : null}
              {preview.warnings.map((warning) => (
                <Text style={[styles.line, styles.danger]} key={warning}>
                  ⚠ {warning}
                </Text>
              ))}
              <View style={styles.row}>
                <Pressable
                  style={[styles.button, view.readOnly ? styles.buttonDisabled : null]}
                  disabled={view.readOnly}
                  onPress={() => onRestore(preview.pointId)}
                >
                  <Text style={styles.buttonText}>
                    {view.readOnly ? '只读安全模式：恢复已禁用' : '确认恢复（会覆盖现场）'}
                  </Text>
                </Pressable>
                <Pressable style={styles.button} onPress={() => setPreview(null)}>
                  <Text style={styles.buttonText}>取消</Text>
                </Pressable>
              </View>
            </>
          )}
        </View>
      ) : null}

      {/* 恢复结果：成功 / 被拒 / 被挡住，三种话说清楚，绝不统一成「操作失败」。 */}
      {restore !== null ? (
        <View style={styles.card}>
          <Text style={styles.subtitle}>恢复结果</Text>
          {restore.status === 'restored' ? (
            <Text style={styles.line}>
              已恢复：{restore.sessions} 个会话、{restore.files} 个附件（缺 {restore.missingFiles} 个）。
              回滚点：{restore.rollbackPointIds.join('、') || '（无）'}
            </Text>
          ) : restore.status === 'refused' ? (
            <Text style={[styles.line, restore.reason === 'tombstone' ? styles.danger : styles.line]}>
              {restore.message}
            </Text>
          ) : (
            <Text style={styles.line}>{restore.message}</Text>
          )}
        </View>
      ) : null}

      {/* 4. 归档入口：没接线的照实写「未接线」，按钮禁用。 */}
      <Text style={styles.subtitle}>归档导出 / 导入</Text>
      {view.archive.map((entry) => (
        <View style={styles.card} key={entry.id}>
          <Text style={styles.cardTitle}>{entry.label}</Text>
          <Pressable
            style={[styles.button, entry.disabledReason === null ? null : styles.buttonDisabled]}
            disabled={entry.disabledReason !== null}
          >
            <Text style={styles.buttonText}>
              {entry.disabledReason === null ? '选择…' : `不可用：${entry.disabledReason}`}
            </Text>
          </Pressable>
        </View>
      ))}

      {/* 5. 写动作（备份） */}
      <View style={styles.row}>
        <Pressable
          style={[styles.button, view.readOnly ? styles.buttonDisabled : null]}
          disabled={view.readOnly || busy}
          onPress={onBackup}
        >
          <Text style={styles.buttonText}>{view.readOnly ? '只读安全模式：备份已禁用' : '立即备份（拍一代快照）'}</Text>
        </Pressable>
        <Pressable style={styles.button} onPress={reload}>
          <Text style={styles.buttonText}>刷新</Text>
        </Pressable>
      </View>
      {backup !== null ? (
        <Text style={styles.line}>
          {backup.status === 'blocked'
            ? backup.message
            : backup.outcome.ok
              ? `备份完成：第 ${backup.outcome.generation} 代，${backup.outcome.sessions} 个会话 / ${backup.outcome.files} 个附件`
              : `备份未完成（${backup.outcome.reason}）：${backup.outcome.detail}`}
        </Text>
      ) : null}

      {view.problems.length > 0 ? (
        <View style={styles.banner}>
          <Text style={styles.subtitle}>已知问题</Text>
          {view.problems.map((problem) => (
            <Text style={[styles.line, styles.danger]} key={problem}>
              · {problem}
            </Text>
          ))}
        </View>
      ) : null}

      {view.notWired.length > 0 ? (
        <Text style={styles.hint}>本机还没接上的入口：{view.notWired.join('、')}</Text>
      ) : null}
      <Text style={styles.hint}>
        本机保护只解决「这台设备上的数据」；整机丢失 / 卸载请另存设备外副本。
      </Text>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: { padding: 24, gap: 12 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  title: { fontSize: 20, fontWeight: '700', color: MOBILE_THEME.color.text },
  subtitle: { fontSize: 15, fontWeight: '600', color: MOBILE_THEME.color.text },
  card: { padding: 12, gap: 6, borderRadius: MOBILE_THEME.radius.md, backgroundColor: MOBILE_THEME.color.surface },
  cardTitle: { fontSize: 14, fontWeight: '600', color: MOBILE_THEME.color.text },
  preview: { borderColor: MOBILE_THEME.color.border, borderWidth: 1 },
  banner: { padding: 12, gap: 6, borderRadius: MOBILE_THEME.radius.sm, backgroundColor: MOBILE_THEME.color.surface },
  bannerWarn: { backgroundColor: '#fdf2f2', borderColor: MOBILE_THEME.color.danger, borderWidth: 1 },
  bannerInfo: { backgroundColor: MOBILE_THEME.color.surface },
  row: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  body: { fontSize: 14, color: MOBILE_THEME.color.textMuted },
  line: { fontSize: 13, lineHeight: 18, color: MOBILE_THEME.color.text },
  hint: { fontSize: 12, lineHeight: 16, color: MOBILE_THEME.color.textMuted },
  danger: { color: MOBILE_THEME.color.danger },
  chip: { fontSize: 12, fontWeight: '600', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, overflow: 'hidden' },
  chip_ok: { backgroundColor: '#e6f4ea', color: '#1e6b33' },
  chip_warn: { backgroundColor: '#fef7e0', color: '#8a5a00' },
  chip_danger: { backgroundColor: '#fde7e7', color: MOBILE_THEME.color.danger },
  chip_unknown: { backgroundColor: '#eceff1', color: MOBILE_THEME.color.textMuted },
  button: {
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: MOBILE_THEME.radius.md,
    backgroundColor: MOBILE_THEME.color.background,
    borderColor: MOBILE_THEME.color.border,
    borderWidth: 1,
  },
  buttonDisabled: { opacity: 0.5 },
  buttonText: { fontSize: 13, color: MOBILE_THEME.color.text },
})
