/**
 * W14-02 · 账号界面（登录 / 注册 / 两步验证 / 找回密码 / 资料页）的 i18n 片段。
 *
 * 为什么是一个「片段」而不是直接写进 `zh.ts` / `en.ts`：本次工作包的写集只允许新增这一个文件，
 * 汇总入口（`src/i18n/index.ts` 的 `TranslationKey` 联合、`zh.ts` / `en.ts` 的合并）由 lead 在
 * 合并步统一接线。这样并行的 W14-0x 之间不会互相改同一个大文件、也不会互相覆盖。
 *
 * 三条口径：
 *   1. **键名统一带 `auth.` 前缀**：合并时按前缀合并到主表，不需要人工逐个挑。
 *   2. **zh / en 键集合必须完全一致**：`w14-02-accounts-vm.test.mjs` 有一条断言守着
 *      （缺一个键就会出现「英文界面里冒出中文」或 `⟦missing:…⟧`）。
 *   3. **占位符用 `{name}`**：与 `src/i18n/index.ts` 的 `replace(/\{(\w+)\}/g, …)` 同一套语法。
 *
 * 文案纪律（都是「不误导用户」的具体要求，不是措辞偏好）：
 *   - 凭据错误只说「邮箱或密码不正确」，**不**说「账号不存在」（那等于给撞库者一个账号枚举接口）；
 *   - 服务端故障只说「服务暂时不可用」，**绝不**说成密码错 —— 服务端挂了还怪用户密码是最恶劣的误导；
 *   - 限流单独一句话，不能显示成「验证码错误」（否则用户会一直重发、一直被限）；
 *   - 余额一律「元」+ 一位小数，不出现「额度」这种含义模糊的词。
 */

/** 中文文案（键名 → 文案）。占位符：`{seconds}` / `{amount}` / `{email}` */
export const zh = {
  // ── 通用字段 / 动作 ─────────────────────────────────────────────
  'auth.field.email': '邮箱',
  'auth.field.emailPlaceholder': 'you@example.com',
  'auth.field.password': '密码',
  'auth.field.passwordPlaceholder': '请输入密码',
  'auth.field.newPassword': '新密码',
  'auth.field.newPasswordPlaceholder': '至少 8 位，建议字母加数字',
  'auth.field.verifyCode': '验证码',
  'auth.field.verifyCodePlaceholder': '6 位数字',
  'auth.field.showPassword': '显示密码',
  'auth.field.hidePassword': '隐藏密码',
  'auth.field.autofillEmail': '邮箱地址',
  'auth.field.autofillCurrentPassword': '当前密码',
  'auth.field.autofillNewPassword': '新密码',
  'auth.field.autofillOneTimeCode': '一次性验证码',

  // ── 本地校验（行内提示） ────────────────────────────────────────
  'auth.validation.emailRequired': '请填写邮箱',
  'auth.validation.emailFormat': '邮箱格式不正确，例如 you@example.com',
  'auth.validation.passwordRequired': '请填写密码',
  'auth.validation.passwordTooShort': '密码至少 8 位',
  'auth.validation.newPasswordSame': '新密码不能和原密码相同',
  'auth.validation.codeRequired': '请填写验证码',
  'auth.validation.codeFormat': '验证码是 6 位数字',
  'auth.validation.fixBeforeSubmit': '请先修正上面的填写问题',

  // ── 错误分类（四类 + 细分） ─────────────────────────────────────
  'auth.error.credentials': '邮箱或密码不正确',
  'auth.error.network': '网络连接失败，请检查网络后重试',
  'auth.error.maintenance': '服务暂时不可用，请稍后再试（这不是你的密码问题）',
  'auth.error.unknown': '登录没有完成，请稍后重试',
  'auth.error.rateLimited': '操作太频繁，请稍后再试',
  'auth.error.verification': '验证码不正确或已过期',
  'auth.error.emailTaken': '该邮箱已注册，请直接登录',
  'auth.error.registerClosed': '注册通道已关闭，暂不开放新账号注册',
  'auth.error.suspended': '该账号已被停用，请联系客服处理',
  'auth.error.sessionExpired': '登录状态已过期，请重新登录',
  'auth.error.badInput': '提交的内容不符合要求，请检查后重试',
  'auth.error.unsupported': '当前版本暂不支持该操作',

  // ── 登录 ────────────────────────────────────────────────────────
  'auth.login.title': '登录鲸落',
  'auth.sheet.title': '账号',
  'auth.tab.login': '登录',
  'auth.tab.register': '注册',
  'auth.login.subtitle': '用邮箱和密码登录，token 只保存在系统安全存储里',
  'auth.login.submit': '登录',
  'auth.login.submitting': '正在登录…',
  'auth.login.forgotPassword': '忘记密码？',
  'auth.login.toRegister': '还没有账号？注册',
  'auth.login.noEntryWired': '（本页路由 /login 已就绪；入口链接由合并步接进根布局）',

  // ── 注册 ────────────────────────────────────────────────────────
  'auth.register.title': '注册新账号',
  'auth.register.submit': '注册',
  'auth.register.submitting': '正在注册…',
  'auth.register.toLogin': '已有账号？去登录',
  'auth.register.sendCode': '发送验证码',
  'auth.register.resendIn': '{seconds} 秒后可重发',
  'auth.register.sendingCode': '正在发送…',
  'auth.register.codeSentHint': '验证码已发送到 {email}，有效期以邮件为准',

  // ── 两步验证 ────────────────────────────────────────────────────
  'auth.twoFactor.title': '两步验证',
  'auth.twoFactor.subtitle': '请输入验证器或邮箱收到的 6 位验证码',
  'auth.twoFactor.submit': '验证',
  'auth.twoFactor.submitting': '正在验证…',
  'auth.twoFactor.back': '返回上一步',

  // ── 忘记密码 / 重置密码 ─────────────────────────────────────────
  'auth.forgot.title': '找回密码',
  'auth.forgot.subtitle': '填写注册邮箱，我们会发送一条重置验证码',
  'auth.forgot.submit': '发送验证码',
  'auth.forgot.toLogin': '返回登录',
  'auth.reset.title': '重置密码',
  'auth.reset.subtitle': '输入收到的验证码和新密码',
  'auth.reset.submit': '重置密码',
  'auth.reset.submitting': '正在重置…',
  'auth.reset.back': '返回登录',
  'auth.reset.done': '密码已重置，请用新密码登录',

  // ── 账号状态三态 ────────────────────────────────────────────────
  'auth.status.signedIn': '已登录',
  'auth.status.signedOut': '未登录',
  'auth.status.signedOutDetail': '登录后可以同步余额与消费记录',
  'auth.status.tokenExpired': '登录已过期',
  'auth.status.tokenExpiredDetail': '为保证安全，token 到期必须重新登录；本机缓存已失效',
  'auth.status.relogin': '重新登录',

  // ── 资料页 ──────────────────────────────────────────────────────
  'auth.profile.title': '账号资料',
  'auth.profile.email': '邮箱',
  'auth.profile.binding': '绑定状态',
  'auth.profile.bindingBound': '已绑定',
  'auth.profile.bindingUnbound': '未绑定',
  'auth.profile.bindingUnknown': '绑定状态未知',
  'auth.profile.bindingUnsupported': '当前版本暂不支持绑定',
  'auth.profile.bindingUnsupportedDetail': '服务端还没有开放绑定接口，这一版点了也不会有任何效果，所以按钮直接置灰',
  'auth.profile.balance': '余额',
  'auth.profile.balanceValue': '{amount}',
  'auth.profile.balanceUnknown': '暂时读不到余额',
  'auth.profile.guest': '登录后才能查看资料与余额',
  'auth.profile.logout': '退出登录',
  'auth.profile.logoutAll': '退出所有设备',
  'auth.profile.logoutAllHint': '会在服务端吊销全部会话，其它设备需要重新登录',
  'auth.profile.logoutAllFailed': '本机已退出，但服务端吊销没成功，请到其它设备上手动退出',

  // ── 历史额度认领提示（0 元不提示） ──────────────────────────────
  'auth.quota.claimed': '已为你认领历史额度 {amount}',
  'auth.quota.dismiss': '知道了',

  // ── 切号 ────────────────────────────────────────────────────────
  'auth.switch.title': '切换账号',
  'auth.switch.clearedCache': '已清理上一个账号的余额与消费记录缓存',
} as const

/** 英文文案。键集合必须与 `zh` 完全一致（用例守着）。 */
export const en: Record<keyof typeof zh, string> = {
  'auth.field.email': 'Email',
  'auth.field.emailPlaceholder': 'you@example.com',
  'auth.field.password': 'Password',
  'auth.field.passwordPlaceholder': 'Enter your password',
  'auth.field.newPassword': 'New password',
  'auth.field.newPasswordPlaceholder': 'At least 8 characters, letters and digits',
  'auth.field.verifyCode': 'Verification code',
  'auth.field.verifyCodePlaceholder': '6 digits',
  'auth.field.showPassword': 'Show password',
  'auth.field.hidePassword': 'Hide password',
  'auth.field.autofillEmail': 'Email address',
  'auth.field.autofillCurrentPassword': 'Current password',
  'auth.field.autofillNewPassword': 'New password',
  'auth.field.autofillOneTimeCode': 'One-time code',

  'auth.validation.emailRequired': 'Enter your email',
  'auth.validation.emailFormat': 'That email address is not valid (e.g. you@example.com)',
  'auth.validation.passwordRequired': 'Enter your password',
  'auth.validation.passwordTooShort': 'Use at least 8 characters',
  'auth.validation.newPasswordSame': 'The new password must differ from the old one',
  'auth.validation.codeRequired': 'Enter the verification code',
  'auth.validation.codeFormat': 'The verification code is 6 digits',
  'auth.validation.fixBeforeSubmit': 'Fix the highlighted fields first',

  'auth.error.credentials': 'Incorrect email or password',
  'auth.error.network': 'Network unreachable. Check your connection and try again',
  'auth.error.maintenance': 'The service is temporarily unavailable. Try again shortly (this is not your password)',
  'auth.error.unknown': 'Sign-in did not complete. Please try again',
  'auth.error.rateLimited': 'Too many attempts. Wait a moment and try again',
  'auth.error.verification': 'That verification code is wrong or expired',
  'auth.error.emailTaken': 'This email is already registered — sign in instead',
  'auth.error.registerClosed': 'Registration is closed right now',
  'auth.error.suspended': 'This account is suspended. Contact support',
  'auth.error.sessionExpired': 'Your session expired. Sign in again',
  'auth.error.badInput': 'Some submitted values are not acceptable. Check them and retry',
  'auth.error.unsupported': 'This build does not support that operation',

  'auth.login.title': 'Sign in to Jingluo',
  'auth.sheet.title': 'Account',
  'auth.tab.login': 'Sign in',
  'auth.tab.register': 'Register',
  'auth.login.subtitle': 'Sign in with email and password; the token stays in the OS secure store',
  'auth.login.submit': 'Sign in',
  'auth.login.submitting': 'Signing in…',
  'auth.login.forgotPassword': 'Forgot password?',
  'auth.login.toRegister': 'No account yet? Register',
  'auth.login.noEntryWired': '(Route /login is ready; the entry link is wired up in the merge step)',

  'auth.register.title': 'Create an account',
  'auth.register.submit': 'Register',
  'auth.register.submitting': 'Registering…',
  'auth.register.toLogin': 'Already have an account? Sign in',
  'auth.register.sendCode': 'Send code',
  'auth.register.resendIn': 'Resend in {seconds}s',
  'auth.register.sendingCode': 'Sending…',
  'auth.register.codeSentHint': 'Code sent to {email}; validity follows the email',

  'auth.twoFactor.title': 'Two-factor verification',
  'auth.twoFactor.subtitle': 'Enter the 6-digit code from your authenticator or email',
  'auth.twoFactor.submit': 'Verify',
  'auth.twoFactor.submitting': 'Verifying…',
  'auth.twoFactor.back': 'Back',

  'auth.forgot.title': 'Reset your password',
  'auth.forgot.subtitle': 'Enter the registered email and we will send a reset code',
  'auth.forgot.submit': 'Send code',
  'auth.forgot.toLogin': 'Back to sign in',
  'auth.reset.title': 'Set a new password',
  'auth.reset.subtitle': 'Enter the code you received and the new password',
  'auth.reset.submit': 'Reset password',
  'auth.reset.submitting': 'Resetting…',
  'auth.reset.back': 'Back to sign in',
  'auth.reset.done': 'Password reset. Sign in with the new password',

  'auth.status.signedIn': 'Signed in',
  'auth.status.signedOut': 'Signed out',
  'auth.status.signedOutDetail': 'Sign in to sync your balance and purchase history',
  'auth.status.tokenExpired': 'Session expired',
  'auth.status.tokenExpiredDetail': 'For safety, an expired token always requires signing in again; local cache is stale',
  'auth.status.relogin': 'Sign in again',

  'auth.profile.title': 'Account',
  'auth.profile.email': 'Email',
  'auth.profile.binding': 'Binding',
  'auth.profile.bindingBound': 'Bound',
  'auth.profile.bindingUnbound': 'Not bound',
  'auth.profile.bindingUnknown': 'Binding status unknown',
  'auth.profile.bindingUnsupported': 'Binding is not supported in this build',
  'auth.profile.bindingUnsupportedDetail':
    'The server has not exposed the binding endpoint yet, so the button is disabled instead of doing nothing',
  'auth.profile.balance': 'Balance',
  'auth.profile.balanceValue': '{amount}',
  'auth.profile.balanceUnknown': 'Balance is not readable right now',
  'auth.profile.guest': 'Sign in to see your account and balance',
  'auth.profile.logout': 'Sign out',
  'auth.profile.logoutAll': 'Sign out of all devices',
  'auth.profile.logoutAllHint': 'Revokes every session on the server; other devices must sign in again',
  'auth.profile.logoutAllFailed': 'Signed out locally, but the server revoke failed — sign out on your other devices manually',

  'auth.quota.claimed': 'Claimed {amount} of historical credit for you',
  'auth.quota.dismiss': 'Got it',

  'auth.switch.title': 'Switch account',
  'auth.switch.clearedCache': 'Cleared the previous account balance and purchase cache',
}

/** 本片段导出的全部文案键（合并步与用例都用它枚举，避免手抄键名）。 */
export type W14AuthKey = keyof typeof zh

export const W14_AUTH_ZH_KEYS: readonly W14AuthKey[] = Object.keys(zh) as W14AuthKey[]
