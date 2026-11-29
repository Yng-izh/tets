/**
 * EmailBindPanel：「邮箱绑定」面板的**纯渲染**复刻（旧版 `src/components/consume/EmailBindPanel.tsx`
 * 容器 + `emailBindPanelModel.ts:311 EmailBindPanelView` 的结构）。
 *
 * 样式真源是 `src/components/consume/panels.module.css`（四个面板共用），样式块按
 * 「对应旧版 panels.module.css:<行号> <选择器>」逐条标注；颜色一律追到 `src/app/theme.css` 的
 * 别名令牌再落 `tokens.color.*`，不出现字面 hex。
 *
 * 结构按旧版还原：
 *   当前绑定状态（一格统计，长邮箱占一整行）→ 「必须先验证」说明（部署方要求才出现）→
 *   阅读态（已绑定：换绑 / 解绑 / 二次确认红底一行；未绑定：一个「绑定邮箱」主按钮）或
 *   表单态（邮箱输入框 → 验证码 + 发送按钮一行 → 提交 / 取消）→ 动作失败块 → 结果提示句。
 *
 * 只做 UI：当前绑定、草稿、busy、倒计时剩余秒数、动作全部由 props 传入。旧版容器的
 * `consume.settings/auth/email` 调用、`setInterval` 倒计时一律不搬（那是路由层的事）。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text as RNText, TextInput, View } from 'react-native'

import { Button, pickTokens, useTokens } from '@jingluo/ui-native'

const metrics = pickTokens('light')

/** 一个动作按钮 */
export interface EmailAction {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
  readonly disabled?: boolean
  readonly variant?: 'primary' | 'secondary' | 'danger' | 'dangerOutlined'
  readonly size?: 's' | 'm'
}

/** 上屏错误（文案由调用方按 `error.i18nKey` 取好） */
export interface EmailErrorView {
  readonly text: string
  readonly detail?: string
  readonly needLogin?: boolean
  readonly retry?: { readonly testID: string; readonly onPress: () => void }
}

/** 当前绑定信息三态（旧版 `state.info`） */
export type EmailBindInfoView =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly error: EmailErrorView }
  | {
      readonly kind: 'ready'
      /** 上屏用的当前邮箱（已打码）或「未绑定」文案 */
      readonly currentEmailText: string
      /** 部署方要求先验证邮箱（旧版 `info.emailVerifyEnabled`） */
      readonly verifyRequired: boolean
      readonly bound: boolean
      /** 允许解绑（旧版 `info.canUnbind`） */
      readonly canUnbind: boolean
    }

/** 面板状态（受控：草稿、模式、二次确认、busy 全在调用方） */
export interface EmailBindState {
  readonly info: EmailBindInfoView
  readonly mode: 'view' | 'form'
  readonly confirmUnbind: boolean
  readonly busy: boolean
  readonly draftEmail: string
  readonly draftCode: string
  /** 动作失败块（给 null / 不传就不画） */
  readonly actionError?: EmailErrorView
  /** 结果提示句（已绑 / 已解绑 / 验证码已发 + 剩余秒数，由调用方拼好） */
  readonly notice?: string
}

export interface EmailBindPanelProps {
  /** i18n 取值函数：key 沿用旧版（`emailBindBind` / `sub2authEmail` / `sub2authEmailVerifyRequired` /
   *  `emailBindChange` / `emailBindUnbind` / `emailBindUnbindConfirm` / `cancel` /
   *  `emailBindCannotUnbind` / `emailBindCodeLabel` / `emailBindSendCode` /
   *  `consumeLoadingMore` / `retry` / `consumeNeedLogin`） */
  readonly t: (key: string) => string
  readonly state: EmailBindState
  /** 倒计时剩余秒数（0 = 可以再发；旧版容器每秒算好传进来） */
  readonly remainingSeconds: number
  readonly onStartBind: () => void
  readonly onCancelForm: () => void
  readonly onDraftEmail: (email: string) => void
  readonly onDraftCode: (code: string) => void
  readonly onSendCode: () => void
  readonly onSubmit: () => void
  readonly onAskUnbind: () => void
  readonly onCancelUnbind: () => void
  readonly onUnbind: () => void
  readonly onRetry: () => void
  readonly testID?: string
}

/** 动作行：对应旧版 `panels.module.css:336-345` `.actions` / `.actions > *` */
const ActionRow = (props: { readonly actions: readonly EmailAction[] }): ReactNode => {
  if (props.actions.length === 0) {
    return null
  }
  return (
    <View style={styles.actions}>
      {props.actions.map((action) => (
        <View key={action.testID} style={styles.actionSlot}>
          <Button
            label={action.label}
            testID={action.testID}
            onPress={action.onPress}
            size={action.size ?? 's'}
            variant={action.variant ?? 'secondary'}
            disabled={action.disabled === true}
          />
        </View>
      ))}
    </View>
  )
}

/** 失败块：对应旧版 `panels.module.css:111-129` `.error` / `.errorText` / `.error > * + *` */
const ErrorBlock = (props: { readonly error: EmailErrorView; readonly t: (key: string) => string }): ReactNode => {
  const tokens = useTokens()
  return (
    <View style={[styles.error, { backgroundColor: tokens.color.hoverDanger }]}>
      <RNText style={[metrics.type.chip, styles.errorText, { color: tokens.color.danger }]}>
        {props.error.text}
      </RNText>
      {props.error.detail === undefined ? null : (
        <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>{props.error.detail}</RNText>
      )}
      {props.error.needLogin === true ? (
        <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>
          {props.t('consumeNeedLogin')}
        </RNText>
      ) : null}
      {props.error.retry === undefined ? null : (
        <View style={styles.actionSlot}>
          <Button
            label={props.t('retry')}
            testID={props.error.retry.testID}
            onPress={props.error.retry.onPress}
            size="s"
            variant="secondary"
          />
        </View>
      )}
    </View>
  )
}

export function EmailBindPanel(props: EmailBindPanelProps): ReactNode {
  const tokens = useTokens()
  const { t, state, remainingSeconds } = props
  const info = state.info
  const inputStyle = [
    styles.input,
    { borderColor: tokens.color.border, backgroundColor: tokens.color.bg, color: tokens.color.text },
  ]

  return (
    <View
      testID={props.testID}
      style={[styles.panel, { borderColor: tokens.color.border, backgroundColor: tokens.color.bg }]}
    >
      <RNText style={[styles.panelTitle, { color: tokens.color.text }]} accessibilityRole="header">
        {t('emailBindBind')}
      </RNText>

      {info.kind === 'loading' ? (
        <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
          {t('consumeLoadingMore')}
        </RNText>
      ) : null}

      {info.kind === 'failed' ? <ErrorBlock error={info.error} t={t} /> : null}

      {info.kind === 'ready' ? (
        <>
          {/* 当前绑定：一格统计（对应旧版 `panels.module.css:42-81` `.stats` / `.stat` /
              `.statWide` / `.statLabel` / `.statValue`；长邮箱占满一整行） */}
          <View style={styles.stats}>
            <View style={[styles.stat, styles.statWide, { backgroundColor: tokens.color.bgLayer3 }]}>
              <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>{t('sub2authEmail')}</RNText>
              <RNText style={[styles.statValue, { color: tokens.color.text }]}>{info.currentEmailText}</RNText>
            </View>
          </View>

          {info.verifyRequired ? (
            <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
              {t('sub2authEmailVerifyRequired')}
            </RNText>
          ) : null}

          {state.mode === 'view' ? (
            info.bound ? (
              // 已绑定：换绑按钮 + （解绑按钮 | 二次确认红底一行 | 不能解绑的说明）
              <View style={styles.actions}>
                <View style={styles.actionSlot}>
                  <Button
                    label={t('emailBindChange')}
                    testID="email-bind-change"
                    onPress={props.onStartBind}
                    size="s"
                    variant="secondary"
                  />
                </View>
                {info.canUnbind ? (
                  state.confirmUnbind ? (
                    // 二次确认：对应旧版 `panels.module.css:313-334` `.confirm` / `.confirmText` / `.confirm > button`
                    <View style={[styles.confirm, { backgroundColor: tokens.color.hoverDanger }]}>
                      <RNText style={[styles.confirmText, { color: tokens.color.text }]}>
                        {t('emailBindUnbindConfirm')}
                      </RNText>
                      <View style={styles.actionSlot}>
                        <Button
                          label={t('emailBindUnbind')}
                          testID="email-bind-unbind-yes"
                          onPress={props.onUnbind}
                          size="s"
                          variant="danger"
                          disabled={state.busy}
                        />
                      </View>
                      <View style={styles.actionSlot}>
                        <Button
                          label={t('cancel')}
                          testID="email-bind-unbind-no"
                          onPress={props.onCancelUnbind}
                          size="s"
                          variant="secondary"
                        />
                      </View>
                    </View>
                  ) : (
                    <View style={styles.actionSlot}>
                      <Button
                        label={t('emailBindUnbind')}
                        testID="email-bind-unbind"
                        onPress={props.onAskUnbind}
                        size="s"
                        variant="dangerOutlined"
                      />
                    </View>
                  )
                ) : (
                  <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
                    {t('emailBindCannotUnbind')}
                  </RNText>
                )}
              </View>
            ) : (
              <View style={styles.actionSlot}>
                <Button
                  label={t('emailBindBind')}
                  testID="email-bind-start"
                  onPress={props.onStartBind}
                  size="m"
                  variant="primary"
                />
              </View>
            )
          ) : (
            // 表单态：对应旧版 `panels.module.css:286-311` `.form` / `.form > * + *` / `.input`，
            // 以及 `:273-284` `.createRow` / `.createRow > .input`（行内输入框吃掉剩余宽度）
            <View style={styles.form}>
              <TextInput
                value={state.draftEmail}
                onChangeText={props.onDraftEmail}
                placeholder={t('sub2authEmail')}
                placeholderTextColor={tokens.color.textMuted}
                accessibilityLabel={t('sub2authEmail')}
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                style={inputStyle}
              />
              <View style={styles.createRow}>
                <TextInput
                  value={state.draftCode}
                  onChangeText={props.onDraftCode}
                  placeholder={t('emailBindCodeLabel')}
                  placeholderTextColor={tokens.color.textMuted}
                  accessibilityLabel={t('emailBindCodeLabel')}
                  keyboardType="number-pad"
                  style={[inputStyle, styles.inputInRow]}
                />
                <View style={styles.actionSlot}>
                  <Button
                    label={t('emailBindSendCode')}
                    testID="email-bind-send-code"
                    onPress={props.onSendCode}
                    size="s"
                    variant="secondary"
                    disabled={remainingSeconds > 0 || state.busy}
                  />
                </View>
              </View>
              <ActionRow
                actions={[
                  {
                    label: t('emailBindBind'),
                    testID: 'email-bind-submit',
                    onPress: props.onSubmit,
                    size: 'm',
                    variant: 'primary',
                    disabled: state.busy,
                  },
                  {
                    label: t('cancel'),
                    testID: 'email-bind-cancel',
                    onPress: props.onCancelForm,
                    size: 'm',
                    variant: 'secondary',
                  },
                ]}
              />
            </View>
          )}
        </>
      ) : null}

      {/* 动作失败：没有重试（重试同一动作也只会再失败一次，旧版 `panels.ts:450` 就不传 onRetry） */}
      {state.actionError === undefined ? null : <ErrorBlock error={state.actionError} t={t} />}

      {/* 结果提示：对应旧版 `panels.module.css:90-95` `.notice`（margin-top 8 / brand-text / 13px-20px） */}
      {state.notice === undefined ? null : (
        <RNText style={[metrics.type.chip, styles.notice, { color: tokens.color.brandText }]}>
          {state.notice}
        </RNText>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  // 面板外壳：对应旧版 panels.module.css:11-24 `.panel`
  panel: {
    flexDirection: 'column',
    width: '100%',
    paddingVertical: metrics.space.lg, // 16
    paddingHorizontal: metrics.space.tight, // 14
    borderWidth: 1,
    borderRadius: metrics.radius.lg, // 16
  },
  // 标题：对应旧版 :26-31 `.panelTitle`（margin 0 0 4px / 16px / 24px / 600）
  panelTitle: {
    marginBottom: metrics.space.xs,
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '600',
  },
  // 统计容器：对应旧版 :42-46 `.stats`
  stats: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 6,
  },
  // 统计格：对应旧版 :48-57 `.stat`
  stat: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    flexDirection: 'column',
    minWidth: 0,
    marginTop: metrics.space.xs,
    marginRight: metrics.space.sm,
    marginBottom: metrics.space.xs,
    paddingVertical: metrics.space.sm,
    paddingHorizontal: metrics.space.gap,
    borderRadius: metrics.radius.panel,
  },
  // 独占一行：对应旧版 :64-67 `.statWide`（flex 1 1 100% / 去掉右外边距；邮箱这类长值不许断字）
  statWide: {
    flexBasis: '100%',
    marginRight: 0,
  },
  // 统计值：对应旧版 :75-81 `.statValue`（15px / 22px / 600）
  statValue: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: '600',
  },
  // 说明行：对应旧版 :83-88 `.hint`（margin 6px 0 0 / 12px / 18px / 三级色）
  hint: {
    marginTop: 6,
  },
  // 结果提示：对应旧版 :90-95 `.notice`（margin 8px 0 0 / brand-text / 13px / 20px）
  notice: {
    marginTop: metrics.space.sm,
  },
  // 失败块：对应旧版 :111-118 `.error` + `:127-129` `.error > * + *`
  error: {
    marginTop: metrics.space.sm,
    paddingVertical: metrics.space.gap,
    paddingHorizontal: metrics.space.md,
    borderRadius: metrics.radius.panel,
    gap: metrics.space.sm,
  },
  // 错误文案：对应旧版 :120-125 `.errorText`
  errorText: {
    margin: 0,
  },
  // 动作行：对应旧版 :336-341 `.actions`（可换行 / 居中 / margin-top 8）
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginTop: metrics.space.sm,
  },
  // 动作子项：对应旧版 :343-345 `.actions > *`（margin 6px 8px 0 0）
  actionSlot: {
    marginTop: 6,
    marginRight: metrics.space.sm,
  },
  // 表单容器：对应旧版 :286-294 `.form` / `.form > * + *`（column / 子项间隔 8）
  form: {
    flexDirection: 'column',
    marginTop: metrics.space.sm,
    gap: metrics.space.sm,
  },
  // 行内输入 + 按钮：对应旧版 :273-278 `.createRow`（可换行 / 居中 / margin-top 8）
  createRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  // 输入框：对应旧版 :296-311 `.input`（min-height 40 / padding 8 10 / 1px 描边 border-l2 /
  // 圆角 10 / 底 bg-base / 14px-22px；margin 4px 8px 4px 0）
  input: {
    minWidth: 0,
    minHeight: metrics.control.height.l, // 40
    marginVertical: metrics.space.xs, // 4
    marginRight: metrics.space.sm, // 8
    paddingVertical: metrics.space.sm, // 8
    paddingHorizontal: metrics.space.gap, // 10
    borderWidth: 1,
    borderRadius: metrics.radius.md, // 10
    fontSize: 14,
  },
  // 行内输入：对应旧版 :282-284 `.createRow > .input { flex: 1 1 140px }`
  // （列方向表单里 `flex: 0 1 auto` 的输入框不许把这里拉成一整块空白）
  inputInRow: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 140,
  },
  // 二次确认块：对应旧版 :314-322 `.confirm`（可换行 / 居中 / margin-top 8 / padding 10 / 圆角 12 / 红底）
  confirm: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginTop: metrics.space.sm,
    padding: metrics.space.gap, // 10
    borderRadius: metrics.radius.panel, // 12
  },
  // 确认文案：对应旧版 :324-330 `.confirmText`（flex 1 1 100% / margin 0 0 8px / 主文字色 / 13px-20px）
  confirmText: {
    flexBasis: '100%',
    marginBottom: metrics.space.sm,
    fontSize: 13,
    lineHeight: 20,
  },
})
