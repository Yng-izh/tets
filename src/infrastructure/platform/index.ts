/**
 * `src/infrastructure/platform/` —— 10 大平台适配端口里 W8-16 补齐的六个（11 §6 的端口表）。
 *
 * 已存在的端口不在这里搬家（`src/services/net/`、`storage/sessionRepository.ts`、
 * `src/services/platform/secureStore*.ts`、`filePort`、`diagnostics`）；本目录只装**新增**的：
 *
 *   lifecyclePort        AppState/visibility + online/offline
 *   clipboardAudioPort   剪贴板 / 提示音（权限拒绝返回明确错误）
 *   checkoutPort         收银台 + 支付核验（服务端说了算）
 *   deviceIdentityPort   设备标识（不伪造跨平台同一指纹）
 *   appUpdatePort        更新渠道 / 签名 / runtimeVersion 门禁
 *   dataProtectionPort   一致快照 / 备份 / 恢复的统一门面（包住已有 protection/backup）
 *
 * 每个端口三件套 + 能力探测（`capability.ts`）：`xxxPort.ts`（契约）、`xxxPortWeb.ts`（Web 实现）、
 * `xxxPortFake.ts`（测试替身）。迁移表与「真机未验证」声明见同目录 README.md。
 */
export * from './capability.js'

export * from './lifecyclePort.js'
export { browserLifecycleHost, createWebLifecyclePort } from './lifecyclePortWeb.js'
export type { LifecycleHost, WebLifecycleOptions } from './lifecyclePortWeb.js'
export { createFakeLifecyclePort } from './lifecyclePortFake.js'
export type { FakeLifecycleOptions, FakeLifecyclePort } from './lifecyclePortFake.js'

export * from './clipboardAudioPort.js'
export {
  browserAudioHost,
  browserClipboardHost,
  clipboardPermissionCapability,
  createWebClipboardAudioPort,
} from './clipboardAudioPortWeb.js'
export type {
  AudioHost,
  ClipboardHost,
  WebClipboardAudioOptions,
} from './clipboardAudioPortWeb.js'
export { createFakeClipboardAudioPort } from './clipboardAudioPortFake.js'
export type {
  FakeClipboardAudioOptions,
  FakeClipboardAudioPort,
} from './clipboardAudioPortFake.js'

export * from './checkoutPort.js'
export { createWebCheckoutPort } from './checkoutPortWeb.js'
export type { OrderLookup, PayPageOpener, WebCheckoutOptions } from './checkoutPortWeb.js'
export { createFakeCheckoutPort } from './checkoutPortFake.js'
export type { FakeCheckoutOptions, FakeCheckoutPort } from './checkoutPortFake.js'

export * from './deviceIdentityPort.js'
export {
  browserIdentityStorage,
  createWebDeviceIdentityPort,
} from './deviceIdentityPortWeb.js'
export type {
  IdentityStorage,
  NativeIdentitySource,
  WebDeviceIdentityOptions,
} from './deviceIdentityPortWeb.js'
export { createFakeDeviceIdentityPort } from './deviceIdentityPortFake.js'
export type {
  FakeDeviceIdentityOptions,
  FakeDeviceIdentityPort,
} from './deviceIdentityPortFake.js'

export * from './appUpdatePort.js'
export {
  bundledInstalledInfo,
  createWebAppUpdatePort,
  internalChannels,
  internalUpdatePolicy,
} from './appUpdatePortWeb.js'
export type { UpdateBridgeLike, WebAppUpdateOptions } from './appUpdatePortWeb.js'
export { createFakeAppUpdatePort } from './appUpdatePortFake.js'
export type { FakeAppUpdateOptions, FakeAppUpdatePort } from './appUpdatePortFake.js'

export * from './dataProtectionPort.js'
export { createDataProtectionCore } from './dataProtectionPortCore.js'
export type { DataProtectionCoreOptions } from './dataProtectionPortCore.js'
export {
  createWebDataProtectionPort,
  openWebDataProtection,
  snapshotBackendFromRestorePort,
} from './dataProtectionPortWeb.js'
export type {
  OpenWebDataProtectionOptions,
  WebDataProtectionHandle,
  WebDataProtectionOptions,
} from './dataProtectionPortWeb.js'
export { createFakeDataProtectionPort } from './dataProtectionPortFake.js'
export type {
  FakeDataProtectionOptions,
  FakeDataProtectionPort,
  FakeSnapshotSeed,
} from './dataProtectionPortFake.js'
