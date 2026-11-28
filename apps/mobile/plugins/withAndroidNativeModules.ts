/**
 * ============================================================================
 * 这是**骨架**（SKELETON）。真实现待迁 —— 本文件不写一行 Java / Kotlin。
 * ============================================================================
 *
 * 它只做两件事：把四个原生模块的**名字**登记进 Expo 的 prebuild 流程，并把它们跑起来必需的
 * 清单项（FileProvider + 路径白名单、Custom Tabs 的可见性查询）声明出来。模块类本身由后续的
 * 迁移包补（原实现在旧壳 `android/app/src/main/java/com/example/deepseekchat/`，逐字搬过去
 * 即可，逻辑不要重写）；在那之前 `expo prebuild` 出来的工程**不会**有这些类，所以本文件的
 * meta-data 值是 `skeleton-pending-migration` —— 一眼能看出「登记了，但实现还没搬」。
 *
 * 对应关系（详情见 `src/infrastructure/platform/native/README.md` 的映射表）：
 *
 *   AppUpdate           ← AppUpdatePlugin.java（SHA-256 + 签名证书比对 + 禁降级 + FileProvider 安装）
 *   CheckoutBrowser     ← CheckoutBrowserPlugin.java（Custom Tabs 拉起 + 回前台）
 *   DeviceFingerprint   ← DeviceFingerprintPlugin.java（sha256(ANDROID_ID + 包名)，老用户身份）
 *   DiagnosticsDevice   ← DiagnosticsDevicePlugin.java（渲染进程崩溃事件 / 快照）
 *
 * 为什么用 meta-data 登记而不是往 `MainApplication` 里塞 `XxxPackage()`：
 *   那个写法会在真实现还没搬进来的时候直接编译失败（引用了不存在的类），一红就挡住整个 prebuild；
 *   而 meta-data 是**声明**，不会让构建挂掉，又能让「登记了哪几个模块」在
 *   `android/app/src/main/AndroidManifest.xml` 里可审、可被用例静态断言。
 *   真实现迁入后，Expo Modules 的 autolinking（`expo-module.config.json`）接管注册，
 *   这几条 meta-data 保留作为运行期核对用（旧 `AppUpdatePlugin` 读 `ARTIFACT_VARIANT` 也是同一手法）。
 *
 * ── W14-06：这一版已在真机上被 `expo prebuild` 跑通过（见 `W14-06-REPORT.md`）────────────
 * 修掉的三处 API 用法错误（骨架版写的时候没有安装依赖、也没有真跑过，所以没被发现）：
 *
 *   1. `config.modResults` 是**整份 XML 根**（`{ manifest: {...} }`），不是 `<manifest>` 本身。
 *      骨架版直接读 `config.modResults.application`，永远拿到 `undefined`，于是把
 *      「prebuild 结果不完整」误报成 manifest 缺 `<application>`。现在统一经
 *      `readManifest()` 取 `modResults.manifest`，缺 `manifest` 键时抛出带实际键名的错误。
 *   2. `<queries>` 是 `<manifest>` 的子节点（不是根对象的兄弟），骨架版挂错了层级 —— 那样写出来
 *      的 AndroidManifest 里 `queries` 会被 XML 序列化器丢在错误位置，Custom Tabs 的
 *      `resolveActivity()` 依旧是 null（表现仍是「收银台点了没反应」）。
 *   3. `@xml/file_provider_paths` 之前只被引用、没人生成：aapt2 在
 *      `processDebugResources` 阶段直接失败（`resource xml/file_provider_paths not found`）。
 *      现在由 `withFileProviderPaths`（dangerous mod）落盘。
 *
 * 依赖：`@expo/config-plugins` 在 `apps/mobile` 的 devDependencies 里（`~58.0.14`），
 * 不需要新装任何包。
 */
import { createRunOncePlugin, withAndroidManifest, withDangerousMod } from '@expo/config-plugins'
import type { ConfigPlugin, ExpoConfig } from '@expo/config-plugins'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 四个原生模块的**单一登记处**。名字必须与旧插件的 `@CapacitorPlugin(name = ...)` 一致：
 * 不一样的话，老壳与新壳在诊断 / 服务端埋点里就是两个模块，排障时对不上号。
 */
export const NATIVE_MODULE_NAMES = {
  appUpdate: 'AppUpdate',
  checkoutBrowser: 'CheckoutBrowser',
  deviceIdentity: 'DeviceFingerprint',
  renderProcessGuard: 'DiagnosticsDevice',
} as const

/** meta-data 的键前缀（`com.jingluo.native-module.AppUpdate` 一类） */
export const MODULE_META_PREFIX = 'com.jingluo.native-module.'

/** 骨架期登记值：真实现搬进来之后改成版本号 / `expo-modules` */
export const SKELETON_VALUE = 'skeleton-pending-migration'

/** FileProvider 路径白名单的 resource 名（清单里写 `@xml/<它>`） */
export const FILE_PROVIDER_PATHS_RESOURCE = 'file_provider_paths'

/**
 * 路径白名单的正文。与旧壳 `android/app/src/main/res/xml/file_paths.xml` 的授权面**逐条对齐**：
 * 应用内更新的 APK 落在 cache（下载中）/ external（拷贝给系统安装器），除此之外不开放别的目录。
 * 收紧（比如只留 `apk/` 子目录）属于 AppUpdate 真实现的决定，不在骨架里做 —— 写一个猜的子目录，
 * `content://` 授权就会指向不存在的目录，表现为「下载完了点安装没反应」。
 */
export const FILE_PROVIDER_PATHS_XML = `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <cache-path name="apk_cache" path="." />
    <external-cache-path name="apk_cache_external" path="." />
    <external-path name="apk_external" path="." />
</paths>
`

type ManifestElement = { $?: Record<string, string> }
type ManifestApplication = ManifestElement & {
  'meta-data'?: ManifestElement[]
  provider?: (ManifestElement & { 'meta-data'?: ManifestElement[] })[]
}
type ManifestIntent = { action?: ManifestElement[]; data?: ManifestElement[] }
type ManifestQueries = { intent?: ManifestIntent[] }
type AndroidManifestRoot = {
  manifest?: {
    application?: ManifestApplication[]
    queries?: ManifestQueries[]
    $?: Record<string, string>
  }
}

/**
 * 取 `<manifest>` 根节点。`config.modResults` 是 **XML 根对象**（`{ manifest: {...} }`）；
 * 拿不到就抛错 —— 失败关闭，绝不在一份认不出的清单上继续改（改错了 xml 会写回磁盘，
 * 而错误的清单会被 aapt2 或安装期报成完全不相干的错误）。
 */
const readManifest = (config: ExpoConfig) => {
  const root = (config as unknown as { modResults?: AndroidManifestRoot }).modResults
  const manifest = root?.manifest
  if (manifest === undefined) {
    const keys = root === undefined || root === null ? String(root) : Object.keys(root).join(', ')
    throw new Error(
      `withAndroidNativeModules：config.modResults 里没有 manifest 根节点（实际键：${keys}）——` +
        'prebuild 结果不完整，拒绝在残缺清单上登记原生模块',
    )
  }
  return manifest
}

/** 取 `<application>`；没有就是工具故障（正常 prebuild 一定有），不静默跳过 */
const requireApplication = (manifest: NonNullable<AndroidManifestRoot['manifest']>): ManifestApplication => {
  const application = manifest.application?.[0]
  if (application === undefined) {
    throw new Error(
      'withAndroidNativeModules：AndroidManifest 里没有 <application> —— prebuild 结果不完整，拒绝在残缺清单上登记原生模块',
    )
  }
  return application
}

/** 登记一个模块名（幂等：重复 prebuild 不会长出重复 meta-data） */
const withModuleMetaData = (moduleName: string): ConfigPlugin =>
  (config) =>
    withAndroidManifest(config, (cfg) => {
      const application = requireApplication(readManifest(cfg))
      const key = `${MODULE_META_PREFIX}${moduleName}`
      const metaData = application['meta-data'] ?? []
      if (!metaData.some((entry) => entry.$?.['android:name'] === key)) {
        metaData.push({ $: { 'android:name': key, 'android:value': SKELETON_VALUE } })
      }
      application['meta-data'] = metaData
      return cfg
    })

/**
 * 应用内更新要的 `FileProvider`：安装包必须用 `content://` 交给系统安装器
 * （`file://` 在 Android 7+ 会被 `FileUriExposedException` 直接打断）。
 *
 * authority 取 `<applicationId>.fileprovider` —— 与旧 Java 的
 * `getPackageName() + ".fileprovider"` 完全一致；包名从 `config.android.package` 取
 * （它由 `app.config.ts` 从 `config/appIdentity.json` 读，本文件不写死包名）。
 */
const withUpdateFileProvider: ConfigPlugin = (config) =>
  withAndroidManifest(config, (cfg) => {
    const applicationId = cfg.android?.package
    if (applicationId === undefined || applicationId === '') {
      throw new Error('withAndroidNativeModules：缺 config.android.package，无法为 FileProvider 生成 authority')
    }
    const application = requireApplication(readManifest(cfg))
    const authority = `${applicationId}.fileprovider`
    const providers = application.provider ?? []
    if (!providers.some((entry) => entry.$?.['android:authorities'] === authority)) {
      providers.push({
        $: {
          'android:name': 'androidx.core.content.FileProvider',
          'android:authorities': authority,
          'android:exported': 'false',
          'android:grantUriPermissions': 'true',
        },
        'meta-data': [
          {
            $: {
              'android:name': 'android.support.FILE_PROVIDER_PATHS',
              'android:resource': `@xml/${FILE_PROVIDER_PATHS_RESOURCE}`,
            },
          },
        ],
      })
    }
    application.provider = providers
    return cfg
  })

/**
 * 落盘 `res/xml/file_provider_paths.xml`。
 *
 * 为什么必须有：清单里只要出现 `@xml/file_provider_paths`，aapt2 就会在
 * `processDebugResources` 阶段找这个资源；找不到是**构建期硬失败**
 * （`resource xml/file_provider_paths not found`），而不是运行期降级。
 *
 * 用 dangerous mod：它是不经过 XML 编辑器、直接写文件的动作，这正是「新增一个资源文件」需要的；
 * 且 dangerous mod 在其它 mod 之前运行，顺序上先有文件、后写清单引用。
 * 幂等：内容一致就不重写（保留 mtime，避免每次 prebuild 都让构建缓存失效）。
 */
const withFileProviderPaths: ConfigPlugin = (config) =>
  withDangerousMod(config, [
    'android',
    async (cfg) => {
      const platformRoot = cfg.modRequest.platformProjectRoot
      const xmlDir = path.join(platformRoot, 'app', 'src', 'main', 'res', 'xml')
      const target = path.join(xmlDir, `${FILE_PROVIDER_PATHS_RESOURCE}.xml`)
      fs.mkdirSync(xmlDir, { recursive: true })
      if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== FILE_PROVIDER_PATHS_XML) {
        fs.writeFileSync(target, FILE_PROVIDER_PATHS_XML, 'utf8')
      }
      return cfg
    },
  ])

/**
 * Custom Tabs 的可见性查询（Android 11+ 的包可见性）。没有 `<queries>` 时
 * `resolveActivity()` 恒为 null，表现是「收银台点了没反应」，而日志里一个字都没有。
 * 只声明 `https` 的 VIEW intent：不枚举浏览器包名（枚举会随浏览器改名而失效）。
 */
const withCustomTabsQueries: ConfigPlugin = (config) =>
  withAndroidManifest(config, (cfg) => {
    const manifest = readManifest(cfg)
    const queries = manifest.queries ?? []
    const already = queries.some((group) =>
      (group.intent ?? []).some((intent) =>
        (intent.data ?? []).some((data) => data.$?.['android:scheme'] === 'https'),
      ),
    )
    if (!already) {
      queries.push({
        intent: [
          {
            action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
            data: [{ $: { 'android:scheme': 'https' } }],
          },
        ],
      })
    }
    manifest.queries = queries
    return cfg
  })

/** 四个模块各自的入口（单独导出，便于只接某一个的构建 profile 复用） */
export const withAndroidAppUpdate: ConfigPlugin = createRunOncePlugin(
  withModuleMetaData(NATIVE_MODULE_NAMES.appUpdate),
  'with-android-app-update',
  '0.1.0',
)

export const withAndroidCheckoutBrowser: ConfigPlugin = createRunOncePlugin(
  withModuleMetaData(NATIVE_MODULE_NAMES.checkoutBrowser),
  'with-android-checkout-browser',
  '0.1.0',
)

export const withAndroidDeviceIdentity: ConfigPlugin = createRunOncePlugin(
  withModuleMetaData(NATIVE_MODULE_NAMES.deviceIdentity),
  'with-android-device-identity',
  '0.1.0',
)

export const withAndroidRenderProcessGuard: ConfigPlugin = createRunOncePlugin(
  withModuleMetaData(NATIVE_MODULE_NAMES.renderProcessGuard),
  'with-android-render-process-guard',
  '0.1.0',
)

/**
 * 总入口：把四个模块 + 两条清单项串起来。顺序无关（每条都是幂等且互不改同一节点），
 * 但保持「先登记模块、再补齐它们依赖的清单项」这个可读顺序。
 */
export const withAndroidNativeModules: ConfigPlugin = createRunOncePlugin(
  (config) =>
    [
      withAndroidAppUpdate,
      withAndroidCheckoutBrowser,
      withAndroidDeviceIdentity,
      withAndroidRenderProcessGuard,
      withUpdateFileProvider,
      withCustomTabsQueries,
      withFileProviderPaths,
    ].reduce((current, plugin) => plugin(current), config),
  'with-android-native-modules',
  '0.1.0',
)

export default withAndroidNativeModules
