/**
 * 账号表单的本地校验（W14-02 子项 A1/A2/A4）。
 *
 * 全部是「行内提示」用的纯函数：返回 **i18n 键**而不是文案，也不做任何网络判断。
 * 缺值 / 格式错必须在**提交之前**就告诉用户；提交之后才发现「邮箱格式不对」等于白跑一趟网络。
 *
 * 三条口径：
 *   1. 登录页的密码只校验**非空**。长度是注册时的规则，拿它校验登录会让历史短密码的用户
 *      在本地就被拦住、连一次登录机会都没有（服务端才是唯一权威）。
 *   2. 注册 / 重置密码要求 ≥ 8 位。这是本包定的下界，与 `auth.validation.passwordTooShort` 对应。
 *   3. 邮箱一律 trim + 小写化后再提交：服务端把 `A@b.com` 与 `a@b.com` 当两个账号的场景
 *      我们既控制不了也不该猜，所以只做最常见的归一化，并且**展示**用用户输入的原样。
 */

/** 故意的宽松规则：只要求「本地部分@域名.后缀」。真正的合法性由服务端判定 */
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export const MIN_PASSWORD_LENGTH = 8
export const VERIFY_CODE_LENGTH = 6

/** 提交前归一化：去掉首尾空白并小写（`trim` 之后为空串说明用户只打了空格） */
export const normalizeEmail = (value: string): string => value.trim().toLowerCase()

/** 验证码只保留数字，并截到 6 位（粘贴整段邮件正文时也只取前 6 个数字） */
export const filterVerifyCode = (value: string): string => value.replace(/\D/g, '').slice(0, VERIFY_CODE_LENGTH)

/** 邮箱校验：返回 i18n 键，`null` 表示通过 */
export const validateEmail = (value: string): string | null => {
  const trimmed = value.trim()
  if (trimmed === '') {
    return 'auth.validation.emailRequired'
  }
  if (!EMAIL_PATTERN.test(trimmed)) {
    return 'auth.validation.emailFormat'
  }
  return null
}

/** 登录用密码校验：**只判非空**（原因见文件头第 1 条） */
export const validateLoginPassword = (value: string): string | null => (value === '' ? 'auth.validation.passwordRequired' : null)

/** 注册 / 重置用密码校验：非空 + 长度下界 */
export const validateNewPassword = (value: string): string | null => {
  if (value === '') {
    return 'auth.validation.passwordRequired'
  }
  if (value.length < MIN_PASSWORD_LENGTH) {
    return 'auth.validation.passwordTooShort'
  }
  return null
}

/** 重置密码时额外要求「新旧不同」：相同的话用户会以为重置成功了其实什么都没变 */
export const validatePasswordChange = (next: string, previous: string | null): string | null => {
  const base = validateNewPassword(next)
  if (base !== null) {
    return base
  }
  if (previous !== null && previous !== '' && next === previous) {
    return 'auth.validation.newPasswordSame'
  }
  return null
}

/** 验证码校验：非空 + 必须是 6 位数字 */
export const validateVerifyCode = (value: string): string | null => {
  const digits = filterVerifyCode(value)
  if (digits === '') {
    return 'auth.validation.codeRequired'
  }
  if (digits.length !== VERIFY_CODE_LENGTH) {
    return 'auth.validation.codeFormat'
  }
  return null
}

export interface LoginFormIssues {
  readonly email: string | null
  readonly password: string | null
  readonly ok: boolean
}

/** 登录表单整体校验（`ok` 为真才允许提交） */
export const validateLoginForm = (form: { readonly email: string; readonly password: string }): LoginFormIssues => {
  const email = validateEmail(form.email)
  const password = validateLoginPassword(form.password)
  return { email, password, ok: email === null && password === null }
}

export interface RegisterFormIssues {
  readonly email: string | null
  readonly password: string | null
  readonly verifyCode: string | null
  readonly ok: boolean
}

/**
 * 注册表单整体校验。验证码**只在服务端要求时**才参与：
 * `requireCode === false` 时（服务端没开邮箱验证）验证码留空也算通过，
 * 否则用户会在一个不要求验证码的实例上被本地拦住。
 */
export const validateRegisterForm = (
  form: { readonly email: string; readonly password: string; readonly verifyCode: string },
  options: { readonly requireCode: boolean } = { requireCode: true },
): RegisterFormIssues => {
  const email = validateEmail(form.email)
  const password = validateNewPassword(form.password)
  const verifyCode = options.requireCode ? validateVerifyCode(form.verifyCode) : null
  return { email, password, verifyCode, ok: email === null && password === null && verifyCode === null }
}
