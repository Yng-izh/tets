/**
 * 「写反馈」/「检查日志完整性」的表格层。
 *
 * 为什么单独一个组件而不是继续长在设置页里：设置页（`SettingsScreen.tsx`）只做渲染，
 * 一屏已经有十几块内容；把表单、提交状态、自检结果塞进去会让那一页再也没人敢动。
 * 这里只做「画 + 收集输入」，判定与端口调用全在 `feedbackRuntime.ts`（零 React、可单测）。
 *
 * 视觉：颜色一律取 `useTokens()`，控件用 `@jingluo/ui-native` 的既有组件
 * （`Modal` = RN Modal 的封层 + 进出场动效、`Input` = RN TextInput 的封装、`Button` = RN Pressable 的封装）；
 * 只有自检开关这一类「行内可点区域」直接用 RN 的 `Pressable`，因为它没有对应的既有组件。
 *
 * 三条界面上的硬约束（都有事故背景）：
 *   1. 提交中禁用按钮（`busy`）：重复点会发两次请求，第二份载荷还带不同的指纹；
 *   2. 成功只报「回执编号」：没有 id 的「成功」在 runtime 里已经按未送达处理，
 *      这里不能出现「已提交」这种没有凭据的话；
 *   3. 自检结果一律照实显示：拿不到日志就写「拿不到」，不写「未发现问题」。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'

import type { Tokens } from '@jingluo/ui-native'
import { AppText, Button, Input, Modal, itemTestId, testId, useTokens } from '@jingluo/ui-native'

import {
  checkLogIntegrity,
  describeFeedbackError,
  MAX_FEEDBACK_CONTACT_CHARS,
  MAX_FEEDBACK_DESCRIPTION_CHARS,
  previewFeedbackDraft,
  submitFeedbackDraft,
  type FeedbackCategory,
  type FeedbackIntegrityReport,
  type FeedbackPreviewResult,
  type FeedbackRuntimePorts,
} from './feedbackRuntime.js'

export interface FeedbackSheetProps {
  readonly visible: boolean
  readonly onClose: () => void
  /**
   * 容器里的反馈端口（`readFeedbackPorts(useShellRuntime().container)`）。
   * 允许为 null：没接线时界面要把原因写出来，而不是点了没反应。
   */
  readonly ports: FeedbackRuntimePorts | null
  /** true = 从「检查日志完整性」进来：自检面板直接展开并立刻跑一次 */
  readonly integrity?: boolean
}

/** 分类三档：与 `src/services/diagnostics/types.ts` 的 `FeedbackCategory` 一一对应（不多一档）。 */
const CATEGORY_OPTIONS: readonly { readonly value: FeedbackCategory; readonly label: string }[] = [
  { value: 'bug', label: '问题反馈' },
  { value: 'feature', label: '功能建议' },
  { value: 'other', label: '其他' },
]

const IDS = {
  sheet: testId('settings', 'feedbackSheet'),
  integrityPanel: testId('settings', 'feedbackIntegrityPanel'),
  integrityToggle: testId('settings', 'feedbackIntegrityToggle'),
  integrityRerun: testId('settings', 'feedbackIntegrityRerun'),
  description: testId('settings', 'feedbackDescription'),
  contact: testId('settings', 'feedbackContact'),
  consent: testId('settings', 'feedbackConsent'),
  preview: testId('settings', 'feedbackPreview'),
  submit: testId('settings', 'feedbackSubmit'),
  close: testId('settings', 'feedbackClose'),
  status: testId('settings', 'feedbackStatus'),
} as const

type StatusTone = 'ok' | 'error' | 'busy'

interface SheetStatus {
  readonly tone: StatusTone
  readonly text: string
}

const statusBackground = (tokens: Tokens, tone: StatusTone): string => {
  switch (tone) {
    case 'ok':
      return tokens.color.okBg
    case 'error':
      return tokens.color.dangerBg
    case 'busy':
    default:
      return tokens.color.bgSunken
  }
}

const statusTextTone = (tone: StatusTone): 'ok' | 'danger' | 'muted' => {
  switch (tone) {
    case 'ok':
      return 'ok'
    case 'error':
      return 'danger'
    case 'busy':
    default:
      return 'muted'
  }
}

export function FeedbackSheet(props: FeedbackSheetProps): ReactElement {
  const tokens = useTokens()
  const { height: windowHeight } = useWindowDimensions()

  const [category, setCategory] = useState<FeedbackCategory>('bug')
  const [description, setDescription] = useState('')
  const [contact, setContact] = useState('')
  /**
   * 「一起上传正文与联系方式」的勾选。默认关：`src/features/feedback` 的口径是
   * 「未获同意 `userContent` 恒为 null」，隐私默认值宁可少传，界面不替用户先勾上。
   */
  const [allowUserContent, setAllowUserContent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<SheetStatus | null>(null)
  const [preview, setPreview] = useState<FeedbackPreviewResult | null>(null)
  const [report, setReport] = useState<FeedbackIntegrityReport | null>(null)
  const [integrityBusy, setIntegrityBusy] = useState(false)
  const [showIntegrity, setShowIntegrity] = useState(props.integrity === true)

  const runIntegrity = useCallback(() => {
    setIntegrityBusy(true)
    void (async () => {
      try {
        setReport(await checkLogIntegrity(props.ports))
      } catch (error) {
        // 自检本身炸了也要说清：留 null 会让人以为「没跑过」，那和「没问题」长得太像。
        setReport(null)
        setStatus({ tone: 'error', text: `自检没能跑完：${describeFeedbackError(error)}` })
      } finally {
        setIntegrityBusy(false)
      }
    })()
  }, [props.ports])

  // 每次打开都按入口同步一次：从「检查日志完整性」进来就展开并立刻自查，
  // 从「写反馈」进来则收起（用户按需展开），草稿内容保留不清空。
  useEffect(() => {
    if (!props.visible) {
      return
    }
    setShowIntegrity(props.integrity === true)
    if (props.integrity === true) {
      runIntegrity()
    }
  }, [props.visible, props.integrity, runIntegrity])

  const onPreview = useCallback(() => {
    if (busy) {
      return
    }
    setBusy(true)
    setStatus({ tone: 'busy', text: '正在整理要上传的内容…' })
    void (async () => {
      try {
        const result = await previewFeedbackDraft(props.ports, { category, description, contact, allowUserContent })
        setPreview(result)
        setStatus(
          result.ok
            ? {
                tone: 'ok',
                text: `要上传 ${result.fields.length} 类诊断信息${result.includesUserContent ? '，外加你写的正文' : '，不含你写的正文'}。`,
              }
            : { tone: 'error', text: result.message },
        )
      } catch (error) {
        setPreview(null)
        setStatus({ tone: 'error', text: `预览失败：${describeFeedbackError(error)}` })
      } finally {
        setBusy(false)
      }
    })()
  }, [allowUserContent, busy, category, contact, description, props.ports])

  const onSubmit = useCallback(() => {
    if (busy) {
      return
    }
    if (!allowUserContent) {
      // 未勾选时载荷里的 `userContent` 恒为 null —— 提交上去只是一份诊断日志，
      // 用户写的问题一个字都不会到达。与其报「已提交」让人以为说清楚了，不如先挡住。
      setStatus({
        tone: 'error',
        text: '请先勾选「一起上传我写的正文」：不勾选时只会发出诊断日志，你写的内容不会被发送。',
      })
      return
    }
    setBusy(true)
    setStatus({ tone: 'busy', text: '正在提交…' })
    void (async () => {
      try {
        const result = await submitFeedbackDraft(props.ports, { category, description, contact, allowUserContent })
        setStatus(
          result.ok
            ? {
                tone: 'ok',
                text: `反馈已提交，回执编号 ${result.id}（含正文，诊断 ${result.fields.length} 类、脱敏替换 ${result.redactedCount} 处）。`,
              }
            : { tone: 'error', text: result.message },
        )
      } catch (error) {
        setStatus({ tone: 'error', text: `提交失败：${describeFeedbackError(error)}` })
      } finally {
        setBusy(false)
      }
    })()
  }, [allowUserContent, busy, category, contact, description, props.ports])

  const onRequestClose = useCallback(() => {
    if (busy) {
      return
    }
    props.onClose()
  }, [busy, props])

  const title = props.integrity === true ? '日志完整性自检' : '写反馈'
  const portsMissing = props.ports === null

  return (
    <Modal
      visible={props.visible}
      title={title}
      onRequestClose={onRequestClose}
      // 提交中不可关闭：关掉浮层并不会取消已经在飞的请求，只会让人以为没发出去。
      dismissible={!busy}
      showCancelButton={false}
      testID={IDS.sheet}
    >
      <ScrollView
        style={{ maxHeight: Math.max(240, Math.round(windowHeight * 0.52)) }}
        contentContainerStyle={{ gap: tokens.space.md }}
        keyboardShouldPersistTaps="handled"
      >
        <View style={{ gap: tokens.space.xs }}>
          <AppText variant="caption" tone="muted">
            反馈类型
          </AppText>
          <View style={[styles.row, { gap: tokens.space.sm }]}>
            {CATEGORY_OPTIONS.map((option) => (
              <Button
                key={option.value}
                testID={itemTestId('settings', 'feedbackCategory', option.value)}
                label={option.label}
                size="m"
                variant={category === option.value ? 'primary' : 'secondary'}
                disabled={busy}
                onPress={() => setCategory(option.value)}
              />
            ))}
          </View>
        </View>

        <Input
          testID={IDS.description}
          label="问题描述"
          value={description}
          onChangeText={setDescription}
          placeholder="说清楚什么操作、看到什么、期望什么"
          multiline
          maxLength={MAX_FEEDBACK_DESCRIPTION_CHARS}
          editable={!busy}
          accessibilityHint="多行输入，最多 4000 字"
        />

        <Input
          testID={IDS.contact}
          label="联系方式（可选）"
          value={contact}
          onChangeText={setContact}
          placeholder="邮箱或 QQ，方便我们回复你"
          maxLength={MAX_FEEDBACK_CONTACT_CHARS}
          editable={!busy}
          accessibilityHint="只在你勾选一起上传时才会发送"
        />

        <Pressable
          testID={IDS.consent}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: allowUserContent, disabled: busy }}
          accessibilityLabel="一起上传我写的正文与联系方式"
          disabled={busy}
          onPress={() => setAllowUserContent((current) => !current)}
          style={[styles.row, { gap: tokens.space.sm, paddingVertical: tokens.space.xs }]}
        >
          <View
            style={[
              styles.checkbox,
              {
                borderRadius: tokens.radius.sm,
                borderColor: allowUserContent ? tokens.color.accent : tokens.color.borderStrong,
                backgroundColor: allowUserContent ? tokens.color.accent : tokens.color.bgElevated,
              },
            ]}
          />
          <AppText variant="body" tone="secondary">
            一起上传我写的正文与联系方式（不勾选时只发诊断日志）
          </AppText>
        </Pressable>

        <View style={[styles.row, { gap: tokens.space.sm, flexWrap: 'wrap' }]}>
          <Button
            testID={IDS.preview}
            label="查看要上传的内容"
            variant="secondary"
            size="m"
            disabled={busy || portsMissing}
            onPress={onPreview}
          />
          <Button
            testID={IDS.submit}
            label="提交反馈"
            busyLabel="提交中…"
            variant="primary"
            size="m"
            busy={busy}
            disabled={busy || portsMissing}
            onPress={onSubmit}
          />
          <Button
            testID={IDS.close}
            label="关闭"
            variant="secondary"
            size="m"
            disabled={busy}
            onPress={onRequestClose}
          />
        </View>

        {portsMissing ? (
          <AppText variant="caption" tone="warning" selectable>
            反馈端口没有接上（容器里没有 features.feedback）：可以填写，但预览与提交都发不出去。
          </AppText>
        ) : null}

        {status === null ? null : (
          <View
            testID={IDS.status}
            style={[
              styles.banner,
              {
                borderRadius: tokens.radius.md,
                paddingVertical: tokens.space.sm,
                paddingHorizontal: tokens.space.md,
                backgroundColor: statusBackground(tokens, status.tone),
              },
            ]}
          >
            <AppText variant="caption" tone={statusTextTone(status.tone)} selectable>
              {status.text}
            </AppText>
          </View>
        )}

        {preview !== null && preview.ok ? (
          <View
            style={[
              styles.banner,
              {
                borderRadius: tokens.radius.md,
                paddingVertical: tokens.space.sm,
                paddingHorizontal: tokens.space.md,
                backgroundColor: tokens.color.bgSunken,
                gap: tokens.space.xxs,
              },
            ]}
          >
            <AppText variant="caption" tone="secondary" selectable>
              {`要上传的诊断字段（${preview.fields.length}）：${preview.fields.join('、') || '无'}`}
            </AppText>
            <AppText variant="caption" tone="muted">
              {`脱敏替换 ${preview.redactedCount} 处；${preview.includesUserContent ? '包含你写的正文' : '不含正文（未勾选）'}`}
            </AppText>
            {preview.leaks.length === 0 ? null : (
              <AppText variant="caption" tone="danger" selectable>
                {`脱敏后仍有 ${preview.leaks.length} 处可疑值（${preview.leaks.slice(0, 3).join(', ')}）：这样提交会被拒绝，请先改动相关内容。`}
              </AppText>
            )}
          </View>
        ) : null}

        {/* 日志完整性自检：从「检查日志完整性」进来时默认展开 */}
        <Pressable
          testID={IDS.integrityToggle}
          accessibilityRole="button"
          accessibilityState={{ expanded: showIntegrity }}
          accessibilityLabel="日志完整性自检"
          disabled={integrityBusy}
          onPress={() => {
            setShowIntegrity((current) => !current)
            if (!showIntegrity) {
              runIntegrity()
            }
          }}
          style={[styles.row, styles.toggle, { borderColor: tokens.color.borderSoft, gap: tokens.space.sm }]}
        >
          <AppText variant="body" tone="primary">
            {showIntegrity ? '收起日志完整性自检' : '展开日志完整性自检'}
          </AppText>
          <AppText variant="caption" tone="muted">
            {integrityBusy ? '检查中…' : report === null ? '还没检查' : report.ok ? '全部通过' : '有未通过项'}
          </AppText>
        </Pressable>

        {showIntegrity ? (
          <View testID={IDS.integrityPanel} style={{ gap: tokens.space.xs }}>
            {report === null ? (
              <AppText variant="caption" tone="muted">
                {integrityBusy ? '正在读取诊断快照…' : '还没有检查结果。'}
              </AppText>
            ) : (
              <>
                <AppText variant="caption" tone={report.ok ? 'ok' : 'danger'} selectable>
                  {report.ok
                    ? '自检通过：日志能覆盖到关键证据，脱敏也生效了。'
                    : '自检未通过：下面标「未通过」的项就是缺证据或读不到的地方，不要当成「没问题」。'}
                </AppText>
                {report.checks.map((check) => (
                  <View key={check.id} style={{ gap: tokens.space.xxs }}>
                    <AppText variant="caption" tone={check.ok ? 'ok' : 'danger'} selectable>
                      {`${check.ok ? '通过' : '未通过'}：${check.label}`}
                    </AppText>
                    <AppText variant="caption" tone="muted" selectable>
                      {check.detail}
                    </AppText>
                  </View>
                ))}
              </>
            )}
            <Button
              testID={IDS.integrityRerun}
              label={integrityBusy ? '重新检查中…' : '重新检查'}
              variant="secondary"
              size="s"
              busy={integrityBusy}
              disabled={integrityBusy || portsMissing}
              onPress={runIntegrity}
            />
          </View>
        ) : null}
      </ScrollView>
    </Modal>
  )
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  // 「同意上传」的方块标记：20×20，只借 border/backgroundColor 表达勾选态（配色走 token）
  checkbox: {
    width: 20,
    height: 20,
    borderWidth: 2,
  },
  banner: {
    flexDirection: 'column',
  },
  toggle: {
    justifyContent: 'space-between',
    borderTopWidth: 1,
    paddingTop: 8,
  },
})
