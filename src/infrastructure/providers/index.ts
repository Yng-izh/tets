/**
 * `src/infrastructure/providers/` 的公开出口。
 *
 * 这一层是**消费网关的适配器**：它实现账号域（`src/features/accounts`）的契约，
 * 并在 `src/services/net/` 的 `NetworkPort` 之上提供「带会话的一次调用」。
 *
 * 谁该 import 这里：
 *   - 接线层（把真实网关注入 `createAccountsService` 的地方）；
 *   - 其他工作包里只做 type-only 引用的消费方 —— 那些签名**必须**与这里一致，
 *     因为它们拿到的是一份「说好了的」形状，不是一个实现。
 *
 * 谁不该 import 这里：界面（`src/components` / `src/app`）。界面只认账号域的
 * `src/features/accounts/index.ts`；直接摸适配器等于把「换网关」变成改界面。
 */

export type {
  ConsumeCallResult,
  ConsumeRequestInit,
  ConsumeTransport,
  ConsumeTransportDeps,
} from './consumeHttp.js'
export { DEFAULT_CONSUME_TIMEOUT_MS, createConsumeTransport, joinConsumeUrl } from './consumeHttp.js'

export type {
  ConsumeAuthGateway,
  ConsumeAuthGatewayDeps,
  ConsumePublicSettings,
  ConsumeRegisterInput,
  ConsumeUser,
  ForgotPasswordInput,
  PasswordResetAck,
  ResetPasswordInput,
  RevokeSessionsAck,
  SendVerifyCodeInput,
  SendVerifyCodeResult,
  TwoFactorLoginInput,
} from './consumeAuthGateway.js'
export {
  FORBIDDEN_COPY,
  classifyForbidden,
  createConsumeAuthGateway,
  normalizeDeviceId,
  toConsumeUser,
} from './consumeAuthGateway.js'

export type {
  LegacyQuotaClaim,
  LegacyQuotaClaimDeps,
  LegacyQuotaClaimSnapshot,
  LegacyQuotaClaimStatus,
} from './legacyQuotaClaim.js'
export {
  DEFAULT_CLAIM_PATH,
  DEFAULT_FINGERPRINT_TIMEOUT_MS,
  createLegacyQuotaClaim,
} from './legacyQuotaClaim.js'
