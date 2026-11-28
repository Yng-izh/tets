/**
 * `SecureKv` 的 expo-secure-store 实现（W14-02 子项 B1 的唯一绑定处）。
 *
 * 为什么单独一个文件，而不是直接在 `secureSessionStore.ts` 里 `import * as SecureStore`：
 * `expo-secure-store` 的入口会拉进 `react-native`，在纯 Node 单测里 import 一次就炸。
 * 拆开之后：**纯逻辑**（键名、序列化、校验、错误文案）在 `secureSessionStore.ts` 里可以裸 Node 测，
 * 只有这一个 12 行的文件依赖平台模块，而它不做任何判断 —— 判断都在被它实现的那个端口之外。
 *
 * 平台约束（如实写在代码里，不是承诺）：
 *   - Android 上值由 Keystore 派生的密钥加密后落在 SharedPreferences，**不是**明文；
 *   - iOS 上走 Keychain，默认 `WHEN_UNLOCKED`；
 *   - 卸载重装不一定清空（iOS Keychain 会保留），所以 `clearAccount` 仍然是必须的显式动作。
 * 真机行为未验证：见 `W14-02-REPORT.md` 的「未覆盖」（证据等级 L0）。
 */
import { deleteItemAsync, getItemAsync, setItemAsync } from 'expo-secure-store'

import type { SecureKv } from './secureSessionStore.js'

/** 把 expo-secure-store 的三个异步方法收成 `SecureKv` 端口 */
export const createExpoSecureKv = (): SecureKv => ({
  get: (key: string): Promise<string | null> => getItemAsync(key),
  set: (key: string, value: string): Promise<void> => setItemAsync(key, value),
  remove: (key: string): Promise<void> => deleteItemAsync(key),
})
