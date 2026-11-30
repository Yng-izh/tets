/**
 * `SecureKv` 的绑定处（W14-02 子项 B1）：把 `@jingluo/infrastructure/security/native` 的安全存储
 * 端口收成 `SecureKv`。
 *
 * 为什么还要这一层：`secureSessionStore.ts`（键名、序列化、校验、错误文案）必须能在纯 Node 单测里
 * 裸跑，所以它只认一个三方法的 `SecureKv` 端口；本文件是「端口 → 真实现」的唯一黏合点，不做判断。
 *
 * Phase 6 平台库收口：以前这里直接
 * `import { deleteItemAsync, getItemAsync, setItemAsync } from 'expo-secure-store'`，
 * 于是 `expo-secure-store` 在 app 树里有一处直连（门禁 `MONO-PLATFORM-ISOLATION` 只允许它出现在
 * `packages/infrastructure/src/security/native.ts`）。现在平台库只在那个文件里出现，这里只引用包名。
 *
 * 平台约束（如实写在代码里，不是承诺）：
 *   - Android 上值由 Keystore 派生的密钥加密后落在 SharedPreferences，**不是**明文；
 *   - iOS 上走 Keychain，默认 `WHEN_UNLOCKED`；
 *   - 卸载重装不一定清空（iOS Keychain 会保留），所以 `clearAccount` 仍然是必须的显式动作。
 * 真机行为未验证：见 `W14-02-REPORT.md` 的「未覆盖」（证据等级 L0）。
 */
import { createNativeSecureStore } from '@jingluo/infrastructure/security/native'

import type { SecureKv } from './secureSessionStore.js'

/** 把原生安全存储端口收成 `SecureKv`（键名 / 序列化 / 校验都在 `secureSessionStore.ts`） */
export const createExpoSecureKv = (): SecureKv => createNativeSecureStore()
