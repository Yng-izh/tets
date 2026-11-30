/**
 * Metro 配置 —— 只解决两件在本仓库里必须显式说明的事，其余全部沿用 Expo 默认值。
 *
 * ① **NodeNext 风格的 `.js` 说明符**（这一条是 W14-06 阻塞 APK 的直接原因）
 *    全仓 TypeScript 按 NodeNext 写导入：`import { ChatWorkbench } from './ChatWorkbench.js'`，
 *    而磁盘上的真身是 `.tsx`。`tsc` 认这套、Node 认这套，但 Metro 默认**不做**这层映射，
 *    于是 `:app:createBundleReleaseJsAndAssets` 直接 `Unable to resolve './ChatWorkbench.js'`。
 *    两种修法（改全部 import 后缀 / 在这里做解析兜底）里选后者：import 后缀是 400+ 个文件的
 *    既定约定，改它等于让「模块解析策略」这件事在仓库里出现第二套口径。
 *
 *    实现上**只在默认解析失败后**才尝试 `.ts` / `.tsx` / `.jsx`：真实存在的 `.js`（依赖包里的
 *    那些）永远不会被这套兜底改指向，因此不会悄悄改变任何第三方包的入口。
 *
 * ② **monorepo：`apps/mobile` 与仓库根共享代码与依赖**
 *    `apps/mobile/src/**` 有 53 个文件从仓库根 `src/features/**`、`src/infrastructure/**` 导入
 *    （业务模块层与基础设施层是**单仓共享**的，不是移动端私有副本）。Metro 默认的 watch 范围是
 *    projectRoot，根目录的源码既不会被监听也不会被转译，因此必须显式扩大 watchFolders 并把
 *    两处 node_modules 都登记进解析路径。
 *
 * 不改的东西（说明为什么）：`transformer` / `serializer` / `server` 一律保持 Expo 默认 ——
 * 本文件的职责只有「找到文件」，打包产物形态由 Expo 的默认链路负责。
 */
const path = require('node:path')

const { getDefaultConfig } = require('expo/metro-config')

const projectRoot = __dirname
const repoRoot = path.resolve(projectRoot, '..', '..')

const config = getDefaultConfig(projectRoot)

// ① monorepo：监听仓库根（共享 src/），并同时从两个 node_modules 里找依赖
config.watchFolders = [repoRoot]
config.resolver.nodeModulesPaths = [
  path.join(projectRoot, 'node_modules'),
  path.join(repoRoot, 'node_modules'),
]


// Phase 2：packages/* 之间以 @jingluo/* 裸包名引用；仓库不建 workspace 链接，
// 这里把包名映射到源码目录（子路径 @jingluo/contracts/files → packages/contracts/src/files）。
config.resolver.extraNodeModules = {
  ...(config.resolver.extraNodeModules ?? {}),
  '@jingluo/contracts': path.join(repoRoot, 'packages/contracts/src'),
  '@jingluo/core': path.join(repoRoot, 'packages/core/src'),
  '@jingluo/infrastructure': path.join(repoRoot, 'packages/infrastructure/src'),
  // Phase 5：移动端也按包名引用 ui-native。此前 45 处 `@jingluo/ui-native` 只靠 tsc paths 解析，
  // Metro 侧一直缺这条映射 —— 真打 APK 会 ERR_MODULE_NOT_FOUND。
  '@jingluo/ui-native': path.join(repoRoot, 'packages/ui-native/src'),
  // Phase 6：design-tokens 建包。它的源码在包根（没有 src/ 层），所以映射到包根而不是包根 + '/src'：
  // `@jingluo/design-tokens/presentation` → packages/design-tokens/presentation（subjectExts 里补 .ts）。
  '@jingluo/design-tokens': path.join(repoRoot, 'packages/design-tokens'),
}
// ② `.js` 说明符 → 同名 `.ts` / `.tsx` / `.jsx`（仅在默认解析失败后兜底）
const JS_SPECIFIER = /\.(?:js|jsx|mjs|cjs)$/
const TS_FALLBACK_EXTS = ['.ts', '.tsx', '.jsx']

const upstreamResolveRequest = config.resolver.resolveRequest

// Phase 5：exports 表里「子路径 ≠ 目录/文件名」的入口，extraNodeModules 只能按目录拼接，拼出来的
// 路径并不存在（private-dir → backup/private-dir，真身是 private-dir-adapter.ts）。用精确说明符
// 别名兜住。其余子路径（core/assets、core/history、core/data-protection、infrastructure/parsers、
// infrastructure/storage/sqlite、infrastructure/filesystem/native、contracts/*）拼出来就是真实
// 文件或目录入口，Metro 自己能收 —— 别名表刻意只登记收不了的那一条，不做第二套通配解析。
const PKG_SUBPATH_ALIASES = {
  '@jingluo/infrastructure/backup/private-dir': path.join(
    repoRoot,
    'packages/infrastructure/src/backup/private-dir-adapter',
  ),
  // Phase 6：ui-native 的 `./settings` 入口是 settings/SettingsDialogShell.tsx —— 拼成目录拿到的是
  // `src/settings`（没有 index.ts），只能按精确说明符别名兜住。`./update`（update/index.ts）与
  // `./theme/themePreference`（theme/themePreference.ts）拼出来就是真目录入口 / 真文件，Metro 自己能收。
  '@jingluo/ui-native/settings': path.join(repoRoot, 'packages/ui-native/src/settings/SettingsDialogShell'),
}

config.resolver.resolveRequest = (context, moduleName, platform) => {
  const resolveWith = (specifier) =>
    upstreamResolveRequest === undefined || upstreamResolveRequest === null
      ? context.resolveRequest(context, specifier, platform)
      : upstreamResolveRequest(context, specifier, platform)

  const aliased = PKG_SUBPATH_ALIASES[moduleName]
  if (aliased !== undefined) {
    try {
      return resolveWith(aliased)
    } catch (error) {
      // 别名落空就继续走原来的默认解析链，报错信息仍指向用户写的包名
    }
  }

  try {
    return resolveWith(moduleName)
  } catch (error) {
    if (!JS_SPECIFIER.test(moduleName)) {
      throw error
    }
    const stem = moduleName.replace(JS_SPECIFIER, '')
    for (const ext of TS_FALLBACK_EXTS) {
      try {
        return resolveWith(`${stem}${ext}`)
      } catch {
        // 这个后缀没有对应文件，继续试下一个；全部试完仍失败就抛原始错误
      }
    }
    throw error
  }
}

// ③ 预注入构建期全局常量（与 rspack.config.ts 的 DefinePlugin / tests/helpers/injected.mjs 同源）：
//    仓库共享层（src/i18n/index.ts、src/services/updateManifest.ts、src/services/diagnostics/* 等）
//    在模块顶层直接读取 `__ENDPOINTS__` / `__APP_VERSION__` / `__APP_VERSION_CODE__` /
//    `__API_ORIGIN__` / `__INTERNAL_BUILD__`。Web 端由 rspack DefinePlugin 注入，单测由
//    tests/helpers/injected.mjs 预加载；Metro 没有 DefinePlugin，通过 serializer.getPolyfills
//    在 metroRequire 执行前把 config/endpoints.json 与根 package.json 的真源生成到预加载脚本中。
const fs = require('node:fs')

const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
const endpointsJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config', 'endpoints.json'), 'utf8'))

const injectedGlobalsPath = path.join(projectRoot, 'node_modules', '.cache', 'jingluo-metro-globals.js')
fs.mkdirSync(path.dirname(injectedGlobalsPath), { recursive: true })
fs.writeFileSync(
  injectedGlobalsPath,
  [
    '// Auto-generated by apps/mobile/metro.config.js from config/endpoints.json & package.json',
    'var g = typeof globalThis !== "undefined" ? globalThis : typeof global !== "undefined" ? global : this;',
    `if (typeof g.__ENDPOINTS__ === "undefined") g.__ENDPOINTS__ = ${JSON.stringify({
      chatBaseUrl: endpointsJson.chatBaseUrl,
      inviteBaseUrl: endpointsJson.inviteBaseUrl,
      feedbackUrl: endpointsJson.feedbackUrl,
      legacyHosts: endpointsJson.legacyHosts,
      allowedHosts: endpointsJson.allowedHosts,
      dlPrimaryBase: endpointsJson.download.primaryBase,
      dlFallbackBase: endpointsJson.download.fallbackBase,
    })};`,
    `if (typeof g.__APP_VERSION__ === "undefined") g.__APP_VERSION__ = ${JSON.stringify(String(rootPkg.version || '').trim())};`,
    `if (typeof g.__APP_VERSION_CODE__ === "undefined") g.__APP_VERSION_CODE__ = ${JSON.stringify(Number(rootPkg.androidVersionCode || 0) || 0)};`,
    'if (typeof g.__API_ORIGIN__ === "undefined") g.__API_ORIGIN__ = "https://api.deepseek.com";',
    `if (typeof g.__INTERNAL_BUILD__ === "undefined") g.__INTERNAL_BUILD__ = ${JSON.stringify(process.env.INTERNAL_BUILD === '1')};`,
    '',
  ].join('\n'),
  'utf8',
)

const upstreamGetPolyfills = config.serializer?.getPolyfills
config.serializer = {
  ...config.serializer,
  getPolyfills: (ctx) => {
    const base = typeof upstreamGetPolyfills === 'function' ? upstreamGetPolyfills(ctx) : []
    return [...base, injectedGlobalsPath]
  },
}

module.exports = config
