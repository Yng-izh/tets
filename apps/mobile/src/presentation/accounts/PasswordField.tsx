// WhaleFall UI V1: historical CSS coordinates in comments are provenance, not the new visual contract.
/**
 * auth 表单零件 + 密码输入框（W14-02 子项 A5）。
 *
 * ── 为什么这个文件里还装着四张 auth 页共用的零件 ────────────────────────────
 * 本工作包的写域只有 `accounts/*Screen.tsx` 与 `PasswordField.tsx`，公共零件不能另开文件；
 * 而登录 / 注册 / 找回密码 / 两步验证要的是**同一份**旧版属性
 * （`src/components/auth/AuthPages.module.css` 的 `.page / .card / .title / .banner /
 *   .notice / .field / .label / .input / .fieldError / .hint / .linkButton`），
 * 四份各抄一遍必然漂移。所以统一落在这里，各屏只做组合。
 * 每个样式块都标了「对应旧版 <文件>:<行号> <选择器>」，逐属性搬，不做近似。
 *
 * ── 密码框本身（原有口径，未变） ─────────────────────────────────────────────
 * 为什么不用 `@jingluo/ui-native` 的 `Input`：那个组件没有 `secureTextEntry` / `autoComplete`
 * 这类「密码专用」的 props（它是通用单行输入）。为了不改别人包的公开 API（也为了不再多一份
 * 密码框实现），这里直接在 RN 的 `TextInput` 上把密码该有的四件事一次做对：
 *
 *   1. `secureTextEntry`：默认遮住；`showPassword` 只是**用户主动**切换的临时态；
 *   2. `autoComplete` / `textContentType`：让系统密码管理器能认出来并自动填充
 *      （没有这两个属性时 iOS 的「自动填充密码」不会出现，用户只能手打长密码）；
 *   3. `autoCorrect={false}` / `autoCapitalize="none"`：密码里出现智能纠错或首字母大写是灾难；
 *   4. **本组件里没有任何 console / 任何把 value 拼进错误的语句** —— 明文只经 `onChangeText`
 *      回到 ViewModel 的 `state.password`，不写日志、不进错误对象（用例静态扫描守着）。
 *
 * 无障碍：切换按钮带 `accessibilityRole="button"` 与读屏标签，且**不显示明文时也念得出**「显示密码」。
 */
import type { ReactNode } from 'react'
import { presentation } from '../../../../../packages/design-tokens/presentation.js'
import { useState } from 'react'
import type { StyleProp, TextInputProps, ViewStyle } from 'react-native'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'

import { IconToastError16, TEST_IDS, useTokens } from '@jingluo/ui-native'

import { SettingsPageFrame } from '../settings/SettingsPageFrame.js'
import { ACCOUNT_TEST_IDS } from './accountTestIds.js'

export interface PasswordFieldProps {
  readonly value: string
  readonly onChangeText: (text: string) => void
  readonly label: string
  readonly placeholder: string
  readonly visible: boolean
  readonly onToggleVisible: () => void
  readonly showLabel: string
  readonly hideLabel: string
  /** 自动填充用的语义：当前密码 / 新密码 / 一次性验证码 */
  readonly autoComplete: 'current-password' | 'new-password' | 'one-time-code'
  readonly errorText?: string
  readonly testID: string
  readonly toggleTestID: string
  readonly editable?: boolean
  readonly onSubmitEditing?: () => void
  readonly autoFocus?: boolean
  readonly compactLabel?: boolean
}

/*
 * ────────────────────────────── 共用零件 ──────────────────────────────
 */

export interface AuthPageProps {
  readonly title: string
  readonly testID: string
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly children: ReactNode
}

/**
 * 对应旧版 `AuthPages.module.css:10-19` `.page`：
 * `display:flex; flex-direction:column; justify-content:center; box-sizing:border-box;
 *  min-height:100vh; padding:32px 20px calc(32px + env(safe-area-inset-bottom));
 *  background-color: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary)`
 *
 * RN 差异：`min-height:100vh` → `flexGrow:1`（ScrollView 内容容器撑满一屏）；
 * `env(safe-area-inset-bottom)` 由路由层量到的 `insets` 传入（RN 无 env()）。
 */
export function AuthPage(props: AuthPageProps): ReactNode {
  const tokens = useTokens()
  return (
    <SettingsPageFrame title={props.title}>
    <ScrollView
      testID={props.testID}
      // `:17` `background-color: var(--dsw-alias-bg-base)`
      style={{ flex: 1, backgroundColor: tokens.color.sidebarFill }}
      contentContainerStyle={{
        // `:12-13` display:flex / flex-direction:column（RN 默认即 column）
        flexDirection: 'column',
        // `:13` `justify-content: center`
        justifyContent: 'flex-start',
        // `:15` `min-height: 100vh`
        flexGrow: 1,
        // `:16` `padding: 32px 20px calc(32px + env(safe-area-inset-bottom))`
        paddingTop: 0,
        paddingHorizontal: presentation.pageGutter,
        paddingBottom: tokens.space.xxl,
      }}
      keyboardShouldPersistTaps="handled"
    >
      <AuthCard>{props.children}</AuthCard>
    </ScrollView>
    </SettingsPageFrame>
  )
}

/**
 * 对应旧版 `AuthPages.module.css:21-29` `.card`：
 * `display:flex; flex-direction:column; gap:18px; box-sizing:border-box;
 *  width:100%; max-width:372px; margin:0 auto`
 */
export function AuthCard(props: { readonly children: ReactNode }): ReactNode {
  const tokens = useTokens()
  return (
    <View
      style={{
        flexDirection: 'column',
        // `:24` `gap: 18px`
        gap: tokens.space.snug,
        // `:26-27` `width: 100%; max-width: 372px`
        width: '100%',
        maxWidth: presentation.contentMaxWidth,
        backgroundColor: tokens.color.bgElevated,
        borderRadius: presentation.cardRadius,
        paddingHorizontal: presentation.cardPadding,
        paddingVertical: 20,
        // `:28` `margin: 0 auto`（= 水平居中）
        alignSelf: 'center',
      }}
    >
      <View style={{ width: '100%', maxWidth: presentation.authMaxWidth, alignSelf: 'center', gap: 12 }}>
        {props.children}
      </View>
    </View>
  )
}

/** The account tabs use the existing route callbacks and never own auth state. */
export function AuthTabs({ mode, loginLabel, registerLabel, onChange, otherTestID, disabled }: {
  readonly mode: 'login' | 'register'
  readonly loginLabel: string
  readonly registerLabel: string
  readonly onChange: () => void
  readonly otherTestID: string
  readonly disabled: boolean
}): ReactNode {
  const tokens = useTokens()
  return (
    <View accessibilityRole="tablist" style={{ flexDirection: 'row', padding: 2, borderRadius: 10, backgroundColor: tokens.color.inputFill }}>
      {(['login', 'register'] as const).map((tab) => {
        const selected = mode === tab
        const label = tab === 'login' ? loginLabel : registerLabel
        return <Pressable key={tab} testID={selected ? undefined : otherTestID} accessibilityRole="tab"
          accessibilityState={{ selected, disabled: !selected && disabled }} accessibilityLabel={label}
          disabled={selected || disabled} onPress={onChange}
          style={{ flex: 1, minHeight: 38, borderRadius: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: selected ? tokens.color.bgElevated : 'transparent' }}>
          <Text style={{ fontSize: 14, lineHeight: 20, color: selected ? tokens.color.text : tokens.color.textSecondary, fontWeight: selected ? '600' : '400' }}>{label}</Text>
        </Pressable>
      })}
    </View>
  )
}

/**
 * 对应旧版 `AuthPages.module.css:31-37` `.title`：
 * `margin:0; font-size:22px; font-weight:600; line-height:30px; letter-spacing:-0.2px`
 *
 * 不用 `AppText variant="title"`：那是旧版设置面板的 17/24/500（`Settings.module.css:786-788`），
 * auth 页标题是另一档 22/30/600 + 负字距，`tokens.type` 里没有这一档（h2 是 22/32/700）。
 */
export function AuthTitle(props: { readonly children: string }): ReactNode {
  const tokens = useTokens()
  return (
    <Text
      accessibilityRole="header"
      style={{
        // `:32` `margin: 0` —— RN Text 无外边距默认值，无需声明
        fontSize: 22,
        fontWeight: '600',
        lineHeight: 30,
        letterSpacing: -0.2,
        // `:18` 页面级 `color: var(--dsw-alias-label-primary)` 的继承值，RN 无级联必须显式给
        color: tokens.color.text,
      }}
    >
      {props.children}
    </Text>
  )
}

export type AuthBannerTone = 'error' | 'notice'

export interface AuthBannerProps {
  readonly tone: AuthBannerTone
  readonly text: string
  readonly testID?: string
}

/**
 * 两档提示条，旧版是两条独立规则：
 *  · `error` → `AuthPages.module.css:40-51` `.banner`（`align-items:flex-start; gap:8px;
 *    padding:10px 12px; border-radius:10px; background-color:var(--dsw-alias-interactive-bg-hover-danger);
 *    color:var(--dsw-alias-state-error-primary); font-size:13px; line-height:20px`）+ `:53-56` `.bannerIcon`
 *  · `notice` → `AuthPages.module.css:58-67` `.notice`（同样 10/12 + 圆角 10，
 *    底 `--dsw-alias-interactive-bg-hover`、字 `--dsw-alias-label-secondary`、13/20，无图标）
 */
export function AuthBanner(props: AuthBannerProps): ReactNode {
  const tokens = useTokens()
  if (props.tone === 'notice') {
    return (
      <View
        testID={props.testID}
        accessibilityRole="alert"
        style={{
          // `:59` `display: block` → 单子节点，盒模型与文字同宽流式排布
          paddingVertical: tokens.space.gap,
          paddingHorizontal: tokens.space.md,
          borderRadius: tokens.radius.md,
          // `:62` `background-color: var(--dsw-alias-interactive-bg-hover)`
          backgroundColor: tokens.color.interactiveHover,
        }}
      >
        <Text
          style={[
            // `:64-65` `font-size: 13px; line-height: 20px`
            tokens.type.chip,
            // `:63` `color: var(--dsw-alias-label-secondary)`
            { color: tokens.color.textSecondary },
          ]}
        >
          {props.text}
        </Text>
      </View>
    )
  }
  return (
    <View
      testID={props.testID}
      accessibilityRole="alert"
      style={{
        flexDirection: 'row',
        // `:42` `align-items: flex-start`
        alignItems: 'flex-start',
        // `:43` `gap: 8px`
        gap: tokens.space.sm,
        // `:44` `padding: 10px 12px`
        paddingVertical: tokens.space.gap,
        paddingHorizontal: tokens.space.md,
        // `:45` `border-radius: 10px`
        borderRadius: tokens.radius.md,
        // `:46` `background-color: var(--dsw-alias-interactive-bg-hover-danger)`
        backgroundColor: tokens.color.hoverDanger,
      }}
    >
      {/*
       * `:53-56` `.bannerIcon { flex-shrink: 0; margin-top: 2px }`：
       * RN 的 Svg 组件自带 `style` 出口，直接给 marginTop，不额外包一层 View。
       * 图标沿用旧版同一个 `IconToastError16`（`LoginPage.tsx:15`），颜色取 `.banner` 的字色。
       */}
      <IconToastError16 color={tokens.color.danger} style={{ marginTop: tokens.space.xxs }} />
      <Text
        style={[
          // `:48-49` `font-size: 13px; line-height: 20px`
          tokens.type.chip,
          // `:47` `color: var(--dsw-alias-state-error-primary)`
          { flex: 1, color: tokens.color.danger },
        ]}
      >
        {props.text}
      </Text>
    </View>
  )
}

export interface AuthLinkButtonProps {
  readonly label: string
  readonly onPress: () => void
  readonly testID: string
  readonly disabled?: boolean
  /** 旧版找回密码页左上返回带一个 `‹` 前缀（`ResetPasswordPage.tsx:307` 的 aria-hidden span） */
  readonly chevron?: boolean
  /** 行内对齐：居中页面用 `center`，左上返回用 `flex-start`（旧版 `.forgotRow` / `.backRow` 各管一处） */
  readonly alignSelf?: 'center' | 'flex-start'
}

/**
 * 对应旧版 `AuthPages.module.css:199-214` `.linkButton`：
 * `min-height:32px; padding:4px 2px; border:0; background:none; color:var(--dsw-alias-brand-text);
 *  font-size:13px; line-height:20px`；`:210-213` `&:disabled { color: var(--dsw-alias-label-caption) }`
 */
export function AuthLinkButton(props: AuthLinkButtonProps): ReactNode {
  const tokens = useTokens()
  const disabled = props.disabled === true
  // `:199` 注释「48px 高」是文档笔误，真值是 `min-height: 32px`；RN 用 hitSlop 补到 44 触控下界
  const touchPadY = Math.max(0, (tokens.control.minTouchTarget - tokens.control.height.s) / 2)
  const color = disabled
    ? // `:211` `color: var(--dsw-alias-label-caption)`
      tokens.color.labelCaption
    : // `:203` `color: var(--dsw-alias-brand-text)`
      tokens.color.brandText
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      accessibilityLabel={props.label}
      hitSlop={{ top: touchPadY, bottom: touchPadY, left: tokens.control.hitSlop, right: tokens.control.hitSlop }}
      style={{
        // `:200` `min-height: 32px`
        minHeight: tokens.control.height.s,
        // `:201` `padding: 4px 2px`
        paddingVertical: tokens.space.xs,
        paddingHorizontal: tokens.space.xxs,
        justifyContent: 'center',
        // 旧版是 inline 文字按钮（宽度贴内容），RN 里用 alignSelf 复现，不留整行可点区
        alignSelf: props.alignSelf ?? 'center',
      }}
    >
      <Text
        style={[
          // `:206-207` `font-size: 13px; line-height: 20px`
          tokens.type.chip,
          { color },
        ]}
        numberOfLines={1}
      >
        {props.chevron === true ? (
          // 旧版 `‹&nbsp;` 在 aria-hidden span 里：读屏不念，视觉上留一个极窄的前缀
          <Text accessibilityElementsHidden importantForAccessibility="no">
            {'‹ '}
          </Text>
        ) : null}
        {props.label}
      </Text>
    </Pressable>
  )
}

export interface AuthFieldFrameProps {
  readonly label: string
  readonly children: ReactNode
  /** 本地校验没过时的红字（`.fieldError`），给了即为错误态 */
  readonly errorText?: string
  /** 字段下方的说明（`.hint`：发码提示 / 冷却倒计时这类中性说明） */
  readonly hint?: string
  readonly compactLabel?: boolean
}

/**
 * 对应旧版 `AuthPages.module.css:75-80` `.field`（`display:flex; flex-direction:column;
 * gap:6px; min-width:0`）+ `:82-87` `.label`（`color:var(--dsw-alias-label-secondary);
 * font-size:13px; line-height:18px; user-select:none`）+ `:132-136` `.fieldError`
 * （`color:var(--dsw-alias-state-error-primary); font-size:12px; line-height:18px`）
 * + `:138-142` `.hint`（`color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:18px`）
 */
export function AuthFieldFrame(props: AuthFieldFrameProps): ReactNode {
  const tokens = useTokens()
  const invalid = props.errorText !== undefined && props.errorText !== ''
  return (
    <View style={styles.field}>
      {props.compactLabel ? null : <Text
        style={{
          // `:83` `color: var(--dsw-alias-label-secondary)`
          color: tokens.color.textSecondary,
          // `:84-85` `font-size: 13px; line-height: 18px`（13/18 没有令牌：chip 是 13/20）
          fontSize: 13,
          lineHeight: 18,
          // `:86` `user-select: none`
          userSelect: 'none',
        }}
      >
        {props.label}
      </Text>}
      {props.children}
      {invalid ? (
        <Text
          testID={TEST_IDS.common.inputError}
          style={[
            // `:134-135` `font-size: 12px; line-height: 18px`
            tokens.type.caption,
            // `:133` `color: var(--dsw-alias-state-error-primary)`
            { color: tokens.color.danger },
          ]}
        >
          {props.errorText}
        </Text>
      ) : null}
      {props.hint === undefined ? null : (
        <Text
          style={[
            // `:140-141` `font-size: 12px; line-height: 18px`
            tokens.type.caption,
            // `:139` `color: var(--dsw-alias-label-tertiary)`
            { color: tokens.color.textMuted },
          ]}
        >
          {props.hint}
        </Text>
      )}
    </View>
  )
}

export interface AuthInputProps {
  readonly testID: string
  readonly label: string
  readonly value: string
  readonly onChangeText: (text: string) => void
  readonly placeholder?: string
  /** 错误态：旧版 `.inputInvalid` 只染红描边（`AuthPages.module.css:128-130`） */
  readonly invalid?: boolean
  readonly editable?: boolean
  readonly secureTextEntry?: boolean
  readonly autoComplete?: TextInputProps['autoComplete']
  readonly textContentType?: TextInputProps['textContentType']
  readonly keyboardType?: TextInputProps['keyboardType']
  readonly autoCapitalize?: 'none' | 'sentences' | 'characters'
  readonly autoCorrect?: boolean
  readonly maxLength?: number
  readonly autoFocus?: boolean
  readonly returnKeyType?: 'done' | 'go' | 'next' | 'default'
  readonly onSubmitEditing?: () => void
  readonly onFocus?: () => void
  readonly onBlur?: () => void
  /** 外层盒子的补充样式（验证码行里要 `flex: 1` 吃满剩余宽度） */
  readonly containerStyle?: StyleProp<ViewStyle>
}

/**
 * 对应旧版 `AuthPages.module.css:89-125` `.input` + `:128-130` `.inputInvalid`：
 * `box-sizing:border-box; width:100%; min-height:44px; padding:11px 12px;
 *  border:1px solid var(--dsw-alias-border-l2); border-radius:10px;
 *  background-color:var(--dsw-specific-login-input); color:var(--dsw-alias-label-primary);
 *  font-size:14px; line-height:20px; outline:none`
 *  · `:103-105` `&::placeholder { color: var(--dsw-alias-label-caption) }`
 *  · `:110-114` `&:focus { border-color: var(--dsw-alias-brand-primary);
 *    outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px }`
 *
 * 结构：描边/圆角/底色在**外层 View**（RN 的 TextInput 描边会把光标区一起画进去，
 * 且盒高不好对齐 44），内层 TextInput 只负责文字。44 = 上 11 + 行高 20 + 下 11 + 上下描边 2。
 */
export function AuthInput(props: AuthInputProps): ReactNode {
  const tokens = useTokens()
  const [focused, setFocused] = useState(false)
  const invalid = props.invalid === true
  return (
    <View
      style={[
        styles.inputBox,
        {
          // `:92` `min-height: 44px`
          minHeight: presentation.fieldHeight,
          // `:93` `padding: 11px 12px`（11 无令牌，12 = space.md）
          paddingVertical: 11,
          paddingHorizontal: tokens.space.md,
          // `:95` `border-radius: 10px`
          borderRadius: presentation.fieldRadius,
          // `:94` `border: 1px solid var(--dsw-alias-border-l2)`；`:111` / `:121` 聚焦换 brand；
          // `:129` `.inputInvalid { border-color: var(--dsw-alias-state-error-primary) }`（红边优先级最高）
          borderColor: invalid
            ? tokens.color.danger
            : focused
              ? tokens.color.accent
              : 'transparent',
          // `:96` `background-color: var(--dsw-specific-login-input)`
          backgroundColor: tokens.color.loginInput,
          /*
           * `:112-113` `outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px`
           * RN 没有 outline，用 `boxShadow` 画同一条环：CSS 的「2px 宽 + 外扩 1px」等效于
           * 从边框盒外沿起 3px 的环（spread 3）。单层环用一条字符串即可。
           */
          boxShadow: undefined,
        },
        props.containerStyle,
      ]}
    >
      <TextInput
        testID={props.testID}
        value={props.value}
        onChangeText={props.onChangeText}
        placeholder={props.placeholder}
        // `:104` `&::placeholder { color: var(--dsw-alias-label-caption) }`
        placeholderTextColor={tokens.color.textMuted}
        secureTextEntry={props.secureTextEntry === true}
        autoComplete={props.autoComplete}
        textContentType={props.textContentType}
        keyboardType={props.keyboardType}
        autoCapitalize={props.autoCapitalize}
        autoCorrect={props.autoCorrect}
        maxLength={props.maxLength}
        editable={props.editable}
        autoFocus={props.autoFocus}
        returnKeyType={props.returnKeyType}
        onSubmitEditing={props.onSubmitEditing}
        onFocus={() => {
          setFocused(true)
          props.onFocus?.()
        }}
        onBlur={() => {
          setFocused(false)
          props.onBlur?.()
        }}
        accessibilityLabel={props.label}
        accessibilityState={{ disabled: props.editable === false }}
        style={[
          styles.inputText,
          // `:97` `color: var(--dsw-alias-label-primary)`
          { color: tokens.color.text },
        ]}
      />
    </View>
  )
}

/*
 * ────────────────────────────── 密码框 ──────────────────────────────
 */

export function PasswordField(props: PasswordFieldProps) {
  const invalid = props.errorText !== undefined && props.errorText !== ''
  return (
    <AuthFieldFrame label={props.label} errorText={props.errorText} compactLabel={props.compactLabel}>
      {/*
       * 旧版密码框就是一个 `type="password"` 的 `.input`，没有「显示/隐藏」控件；
       * 这一行是 RN 侧既有能力（property 与 testID 都在），保留，但视觉上按 `.linkButton` 收，
       * 不新造一套按钮样式。
       */}
      <View style={styles.passwordRow}>
        <AuthInput
          testID={props.testID}
          label={props.label}
          value={props.value}
          onChangeText={props.onChangeText}
          placeholder={props.placeholder}
          invalid={invalid}
          secureTextEntry={!props.visible}
          autoComplete={props.autoComplete}
          textContentType={props.autoComplete === 'new-password' ? 'newPassword' : 'password'}
          autoCorrect={false}
          autoCapitalize="none"
          editable={props.editable}
          autoFocus={props.autoFocus}
          onSubmitEditing={props.onSubmitEditing}
          returnKeyType="done"
          containerStyle={styles.passwordInput}
        />
        <AuthLinkButton
          testID={props.toggleTestID}
          label={props.visible ? props.hideLabel : props.showLabel}
          onPress={props.onToggleVisible}
          disabled={props.editable === false}
        />
      </View>
    </AuthFieldFrame>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `AuthPages.module.css:75-80` `.field`（`gap: 6px; min-width: 0`；6 无令牌档） */
  field: { flexDirection: 'column', gap: 6, minWidth: 0 },
  /** 对应旧版 `AuthPages.module.css:89-94` `.input` 的盒模型部分（颜色随主题，见组件内联样式） */
  inputBox: {
    // `:94` `border: 1px solid …`（颜色在运行时给）
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  /** 对应旧版 `AuthPages.module.css:98-101` `font: inherit; font-size: 14px; line-height: 20px` */
  inputText: { flex: 1, padding: 0, fontSize: 14, lineHeight: 20 },
  /** 密码行：输入框吃满宽度、切换按钮固定（旧版无此行，间距沿用 `.codeRow` 的 8） */
  passwordRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  passwordInput: { flex: 1, minWidth: 0 },
})

/** 登录页与 2FA 页共用的默认 testID 组合，避免每处各拼一份 */
export const LOGIN_PASSWORD_TEST_IDS = {
  field: ACCOUNT_TEST_IDS.loginPassword,
  toggle: ACCOUNT_TEST_IDS.loginPasswordToggle,
} as const
