/**
 * ============================================================================
 * 这是**骨架**（SKELETON）。真实现待迁 —— 本文件不写一行 Java / Kotlin。
 * ============================================================================
 *
 * 它只做两件事：把四个原生模块的**名字**登记进 Expo 的 prebuild 流程，并把它们跑起来必需的
 * 清单项（FileProvider、Custom Tabs 的可见性查询）声明出来。模块类本身由后续的迁移包补
 * （原实现在旧壳 `android/app/src/main/java/com/example/deepseekchat/`，逐字搬过去即可，
 * 逻辑不要重写）；在那之前 `expo prebuild` 出来的工程**不会**有这些类，
 * 所以本文件的 meta-data 值是 `skeleton-pending-migration` —— 一眼能看出「登记了，但实现还没搬」。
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
 * 没做的事（NOT_RUN，别当成做过了）：
 *   · 没有安装 `@expo/config-plugins`（依赖清单里没有，也不许新装），所以本文件**没被类型检查、
 *     没被真跑过**；`expo prebuild` 也没跑过。
 *   · 没有写 `@xml/file_provider_paths`（FileProvider 的路径白名单）：它要跟着真实的下载目录走，
 *     等文件系统那一路（`expo-file-system`）的落盘位置定下来再写，否则写一个猜的路径等于
 *     让 `content://` 授权指向不存在的目录。
 *   · 没有加任何 gradle 依赖（`androidx.browser` 等）：加依赖是迁移包的决定，不在骨架里做。
 */
import { createRunOncePlugin, withAndroidManifest } from '@expo/config-plugins'
import type { ConfigPlugin, ExpoConfig } from '@expo/config-plugins'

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

type ManifestApplication = {
  $?: Record<string, string>
  'meta-data'?: { $: Record<string, string> }[]
  provider?: { $: Record<string, string>; 'meta-data'?: { $: Record<string, string> }[] }[]
}

type ManifestLike = {
  application?: ManifestApplication[]
  queries?: { intent?: { action?: { $: Record<string, string> }[]; data?: { $: Record<string, string> }[] }[] }[]
}

/** 取 `<application>`；没有就是工具故障（正常 prebuild 一定有），不静默跳过 */
const requireApplication = (config: ExpoConfig): ManifestApplication => {
  const manifest = (config.modResults ?? {}) as ManifestLike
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
  withAndroidManifest((config) => {
    const application = requireApplication(config)
    const key = `${MODULE_META_PREFIX}${moduleName}`
    const metaData = application['meta-data'] ?? []
    if (!metaData.some((entry) => entry.$['android:name'] === key)) {
      metaData.push({ $: { 'android:name': key, 'android:value': SKELETON_VALUE } })
    }
    application['meta-data'] = metaData
    return config
  }) as ConfigPlugin

/**
 * 应用内更新要的 `FileProvider`：安装包必须用 `content://` 交给系统安装器
 * （`file://` 在 Android 7+ 会被 `FileUriExposedException` 直接打断）。
 *
 * authority 取 `<applicationId>.fileprovider` —— 与旧 Java 的
 * `getPackageName() + ".fileprovider"` 完全一致；包名从 `config.android.package` 取
 * （它由 `app.config.ts` 从 `config/appIdentity.json` 读，本文件不写死包名）。
 */
const withUpdateFileProvider: ConfigPlugin = withAndroidManifest((config) => {
  const applicationId = config.android?.package
  if (applicationId === undefined || applicationId === '') {
    throw new Error('withAndroidNativeModules：缺 config.android.package，无法为 FileProvider 生成 authority')
  }
  const application = requireApplication(config)
  const authority = `${applicationId}.fileprovider`
  const providers = application.provider ?? []
  if (!providers.some((entry) => entry.$['android:authorities'] === authority)) {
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
            'android:resource': '@xml/file_provider_paths',
          },
        },
      ],
    })
  }
  application.provider = providers
  return config
}) as ConfigPlugin

/**
 * Custom Tabs 的可见性查询（Android 11+ 的包可见性）。没有 `<queries>` 时
 * `resolveActivity()` 恒为 null，表现是「收银台点了没反应」，而日志里一个字都没有。
 * 只声明 `https` 的 VIEW intent：不枚举浏览器包名（枚举会随浏览器改名而失效）。
 */
const withCustomTabsQueries: ConfigPlugin = withAndroidManifest((config) => {
  const manifest = (config.modResults ?? {}) as ManifestLike
  const queries = manifest.queries ?? []
  const already = queries.some((group) =>
    (group.intent ?? []).some((intent) =>
      (intent.data ?? []).some((data) => data.$['android:scheme'] === 'https'),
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
  return config
}) as ConfigPlugin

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
    ].reduce((current, plugin) => plugin(current), config),
  'with-android-native-modules',
  '0.1.0',
)

export default withAndroidNativeModules
