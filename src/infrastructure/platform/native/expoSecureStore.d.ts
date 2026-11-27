/**
 * `expo-secure-store` 的最小类型替身 —— **只为让 `tsc --noEmit` 在这棵树上解析得到这个说明符**。
 *
 * 为什么需要它：`expo-secure-store@58.0.3` 装在 `apps/mobile/node_modules` 里（见
 * `apps/mobile/package.json`），而根 `tsconfig.json` 的 include 只有 `["src", "rspack.config.ts"]`，
 * 类型解析不跨到 `apps/mobile`。没有这份声明，`src/infrastructure/platform/native/secureStoreNative.ts`
 * 的那一行 import 就是 TS2307，整条类型门禁跟着红。
 *
 * 三条纪律：
 * 1. **只有形状，没有行为**：这里不复制 SDK 的实现，也不假装类型是权威的。签名照
 *    expo-secure-store 58 的公开 API（`getItemAsync` / `setItemAsync` / `deleteItemAsync` /
 *    `isAvailableAsync`）抄，参数保持结构化，改动 SDK 版本时要对着真包核一遍 —— 真机安装验证
 *    **NOT_RUN**（见 W11-03-REPORT.md）。
 * 2. **不扩大对外语义**：`secureStoreNative.ts` 只按自己声明的窄接口（`NativeSecureStoreModule`）
 *    使用它，所以这份替身缺什么都不会变成「端口悄悄降级」。
 * 3. 一旦依赖在根 node_modules 里可解析（或在根 tsconfig 里加了 paths），**删掉这份文件**，
 *    让真类型接管。
 */
declare module 'expo-secure-store' {
  export type SecureStoreOptions = {
    keychainService?: string
    requireAuthentication?: boolean
    keychainAccessible?: string
    authenticationPrompt?: string
  }

  /** 读；不存在返回 null（不是抛错） */
  export function getItemAsync(key: string, options?: SecureStoreOptions): Promise<string | null>
  /** 写；单值大小受 SecureStore 实现限制 */
  export function setItemAsync(
    key: string,
    value: string,
    options?: SecureStoreOptions
  ): Promise<void>
  /** 删；删不存在的 key 不抛错 */
  export function deleteItemAsync(key: string, options?: SecureStoreOptions): Promise<void>
  /** Keystore 是否可用（模拟器 / 未装 Engines 时可能为 false） */
  export function isAvailableAsync(): Promise<boolean>
  export function canUseBiometricAuthentication(): boolean

  /** keychainAccessible 的 iOS 取值（Android 侧忽略；本仓库只用 *_THIS_DEVICE_ONLY 一组） */
  export const AFTER_FIRST_UNLOCK: string
  export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: string
  export const WHEN_PASSCODE_SET_THIS_DEVICE_ONLY: string
  export const WHEN_UNLOCKED: string
  export const WHEN_UNLOCKED_THIS_DEVICE_ONLY: string
}
