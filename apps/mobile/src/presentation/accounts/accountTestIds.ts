/**
 * 账号界面的 testID 表（W14-02）。
 *
 * 为什么单独一张表而不是内联字面量：`packages/ui-native/src/guards.ts` 的 `scanTestIdSources`
 * 明令禁止组件里出现 `testID="…"` 字面量（改一个字就断一批脚本），而 `TEST_IDS`（`w8.*`）
 * 归 W8-18 所有、本次工作包的写集不许动它。所以这里用同一个 `testId()` 构造器派生本域的表：
 * 形状仍是 `w8.<area>.<element>`，area 固定 `accounts`，唯一性由本文件保证。
 *
 * 等 lead 合并时把这张表并进 `TEST_IDS.accounts`，屏幕层只需改一行 import。
 */
import { testId } from '@jingluo/ui-native'

export const ACCOUNT_TEST_IDS = Object.freeze({
  // 登录
  loginScreen: testId('accounts', 'loginScreen'),
  loginEmail: testId('accounts', 'loginEmail'),
  loginPassword: testId('accounts', 'loginPassword'),
  loginPasswordToggle: testId('accounts', 'loginPasswordToggle'),
  loginSubmit: testId('accounts', 'loginSubmit'),
  loginError: testId('accounts', 'loginError'),
  loginForgot: testId('accounts', 'loginForgot'),
  loginToRegister: testId('accounts', 'loginToRegister'),

  // 注册
  registerScreen: testId('accounts', 'registerScreen'),
  registerEmail: testId('accounts', 'registerEmail'),
  registerPassword: testId('accounts', 'registerPassword'),
  registerPasswordToggle: testId('accounts', 'registerPasswordToggle'),
  registerVerifyCode: testId('accounts', 'registerVerifyCode'),
  registerSendCode: testId('accounts', 'registerSendCode'),
  registerSubmit: testId('accounts', 'registerSubmit'),
  registerError: testId('accounts', 'registerError'),
  registerSendCodeError: testId('accounts', 'registerSendCodeError'),
  registerToLogin: testId('accounts', 'registerToLogin'),

  // 两步验证
  twoFactorScreen: testId('accounts', 'twoFactorScreen'),
  twoFactorCode: testId('accounts', 'twoFactorCode'),
  twoFactorSubmit: testId('accounts', 'twoFactorSubmit'),
  twoFactorBack: testId('accounts', 'twoFactorBack'),
  twoFactorError: testId('accounts', 'twoFactorError'),

  // 忘记 / 重置密码
  forgotScreen: testId('accounts', 'forgotScreen'),
  forgotEmail: testId('accounts', 'forgotEmail'),
  forgotSubmit: testId('accounts', 'forgotSubmit'),
  forgotError: testId('accounts', 'forgotError'),
  resetScreen: testId('accounts', 'resetScreen'),
  resetCode: testId('accounts', 'resetCode'),
  resetPassword: testId('accounts', 'resetPassword'),
  resetPasswordToggle: testId('accounts', 'resetPasswordToggle'),
  resetBack: testId('accounts', 'resetBack'),
  resetSubmit: testId('accounts', 'resetSubmit'),
  resetError: testId('accounts', 'resetError'),

  // 资料页 / 状态
  profileScreen: testId('accounts', 'profileScreen'),
  profileStatus: testId('accounts', 'profileStatus'),
  profileEmail: testId('accounts', 'profileEmail'),
  profileBinding: testId('accounts', 'profileBinding'),
  profileBalance: testId('accounts', 'profileBalance'),
  profileBindingButton: testId('accounts', 'profileBindingButton'),
  profileLogout: testId('accounts', 'profileLogout'),
  profileLogoutAll: testId('accounts', 'profileLogoutAll'),

  // 认领提示
  quotaNotice: testId('accounts', 'quotaNotice'),
  quotaNoticeDismiss: testId('accounts', 'quotaNoticeDismiss'),
})
