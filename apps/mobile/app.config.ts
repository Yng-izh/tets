/**
 * Expo 应用配置 —— 03 §2.1 / 04 §3。
 *
 * 一条硬规矩：**身份与版本不许在本文件写死**。包名 / 应用名 / versionCode 各自都有唯一真源
 * （D06）：
 *   · 包名与应用名 ← `config/appIdentity.json`（全仓唯一来源，`scripts/check-identity.mjs` 会拦副本）
 *   · 版本号与构建号 ← 根 `package.json` 的 `version` / `androidVersionCode`
 * 在这里抄一份字面量的代价很具体：包名一换，设备指纹（androidId + 包名）就静默换掉老设备的账号身份
 * （#243 / #252 / #264 的教训）。所以本文件只做「读真源 → 拼配置」。
 *
 * 构建 profile 不在本文件：`eas.json` 持有 development / preview / production 三档，
 * 这里通过 `extra.eas.configFile` 明确指向它，避免下一个人以为 profile 藏在 app config 里。
 *
 * 为什么用「向上找仓库根」而不是 `import.meta.url` / `__dirname`：app.config.ts 会被 Expo 工具链
 * 按 CJS 或 ESM 两种形态转译执行（本地 `expo start`、EAS 构建、CI 各一种），`import.meta` 在 CJS 下
 * 直接抛，`__dirname` 在 ESM 下不存在。从 cwd 向上找 `config/appIdentity.json` 在两种形态下都成立，
 * 找不到就抛错（失败关闭，绝不退回硬编码的默认包名）。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

type AppIdentity = {
  readonly applicationId: string
  readonly namespace: string
  readonly label: { readonly zh: string; readonly en: string }
}

type RootPackage = {
  readonly version: string
  readonly androidVersionCode: number
}

/** 仓库根标记：这两个文件同时存在才算根（单看 package.json 会把 apps/mobile 误认成根）。 */
const ROOT_MARKERS = ['config/appIdentity.json', 'package.json'] as const
const MAX_WALK_UP = 8

const findRepoRoot = (): string => {
  let current = process.cwd()
  for (let depth = 0; depth <= MAX_WALK_UP; depth += 1) {
    const found = ROOT_MARKERS.every((marker) => {
      try {
        readFileSync(path.join(current, marker))
        return true
      } catch {
        return false
      }
    })
    if (found) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }
  throw new Error(
    `app.config.ts 找不到仓库根（需要同时含 ${ROOT_MARKERS.join(' + ')}）；cwd=${process.cwd()}。` +
      '不从硬编码默认值兜底：包名猜错会换掉老设备的账号身份。',
  )
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T

const repoRoot = findRepoRoot()
const identity = readJson<AppIdentity>(path.join(repoRoot, 'config', 'appIdentity.json'))
const rootPackage = readJson<RootPackage>(path.join(repoRoot, 'package.json'))

if (!identity.applicationId || !rootPackage.version || !rootPackage.androidVersionCode) {
  throw new Error('app.config.ts：身份或版本真源缺字段（applicationId / version / androidVersionCode）')
}

export default {
  name: identity.label.zh,
  slug: 'jingluo',
  scheme: 'jingluo',
  version: rootPackage.version,
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  newArchEnabled: true,
  ios: {
    bundleIdentifier: identity.applicationId,
    supportsTablet: true,
  },
  android: {
    package: identity.applicationId,
    // versionCode 直接取根 package.json：两个包号各写一份，迟早有一个忘了改。
    versionCode: rootPackage.androidVersionCode,
    // 侧载渠道（应用内更新）要求可安装包与安装权限，正式商店渠道由 profile 决定。
    permissions: [],
  },
  // 两个 config plugin 都是骨架（都未安装 @expo/config-plugins、未跑过 prebuild）：
  //   withMobileCapabilities   —— 六项能力要的清单权限
  //   withAndroidNativeModules —— 四个旧 Capacitor 原生模块的登记 + FileProvider / Custom Tabs 清单项
  plugins: [
    'expo-router',
    './plugins/withMobileCapabilities.ts',
    './plugins/withAndroidNativeModules.ts',
    // S02：原生备份加密引擎的 config plugin（node:crypto 形状的 JSI 实现；
    // 没有它 prebuild 出来的工程里没有这个原生模块，加密备份在设备上直接不可用）。
    'react-native-quick-crypto',
    // P2：「改了仓库根 src/ 却把旧 JS 打进 APK」的假缓存坑。
    // RN Gradle Plugin 的 bundle 任务只把 apps/mobile 那棵树当输入，共享层（仓库根 src/、
    // packages/）不在输入指纹里 → 改共享层后 gradle 判 UP-TO-DATE、包内还是旧 JS。
    // 这个插件在 prebuild 之后把 plugins/android/shared-source-bundle-inputs.gradle 内联进
    // 生成的 android/app/build.gradle；不经过 prebuild 的场合由
    // scripts/patch-android-bundle-inputs.mjs 补（scripts/build-android-release.sh 每次都会跑）。
    [
      './plugins/withSharedSourceBundleInputs.ts',
      { snippetPath: path.join(repoRoot, 'apps/mobile/plugins/android/shared-source-bundle-inputs.gradle') },
    ],
  ],
  experiments: { typedRoutes: true },
  extra: {
    // 三档构建 profile 的唯一位置；改 profile 去 eas.json，不要在这里加分支。
    eas: { configFile: 'eas.json' },
    identity: { source: 'config/appIdentity.json', namespace: identity.namespace, labelEn: identity.label.en },
  },
}
