/**
 * Config plugin：让 JS bundle 任务的输入指纹包含仓库根 `src/` 与 `packages/`。
 *
 * 现场（实测）：`apps/mobile/android/app/build.gradle` 的 `react { root }` 是 `apps/mobile`，
 * RN Gradle Plugin 的 `BundleHermesCTask` 用 `project.fileTree(root)` 当自己的 `@InputFiles`，
 * 所以**仓库根 `src/`、`packages/` 下的共享源码根本不在 Gradle 的输入指纹里**。改共享层后
 * `createBundleReleaseJsAndAssets` 被判 `UP-TO-DATE`：16 秒 BUILD SUCCESSFUL、APK 时间戳不动、
 * 包内还是旧 JS（详见 `.gradle` 片段头注释与 scripts/build-android-release.sh）。
 *
 * 本插件只做一件事：`expo prebuild` 生成 `android/app/build.gradle` 之后，把同目录
 * `android/shared-source-bundle-inputs.gradle` 的内容内联到文件末尾的 marker 之间（幂等覆盖）。
 *
 * 为什么必须走 config plugin 而不是手改：`apps/mobile/android/` 是 prebuild 生成物
 * （`.gitignore` 第 67 行），手改在下一次 prebuild 时 100% 被覆盖 —— 这类「改完当场有效、
 * 下次构建静默失效」的修法比不修更坏。
 *
 * 为什么不读 `__dirname`：config plugin 会被按 CJS / ESM 两种形态转译执行（与 app.config.ts 同一
 * 个坑）。这里只承认两条路径来源：插件 props 里传进来的绝对路径（app.config.ts 已经把仓库根算好了），
 * 以及从 `process.cwd()` 向上找仓库根。两处都找不到就抛错（失败关闭，绝不静默跳过补丁）。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { createRunOncePlugin, withAppBuildGradle } from '@expo/config-plugins'
import type { ConfigPlugin } from '@expo/config-plugins'

/** 补丁块的起止标记：注入器靠它做幂等替换（重复 prebuild 不会叠加出第二份）。 */
export const MARKER_BEGIN = '// >>> jingluo:shared-source-bundle-inputs >>>'
export const MARKER_END = '// <<< jingluo:shared-source-bundle-inputs <<<'

/** 片段相对**仓库根**的路径（node scripts/patch-android-bundle-inputs.mjs 用的是同一份）。 */
export const SNIPPET_RELATIVE_PATH = 'apps/mobile/plugins/android/shared-source-bundle-inputs.gradle'

export type SharedSourceBundleInputsProps = {
  /** 片段绝对路径；app.config.ts 会传（它本来就按 cwd 向上找仓库根，见该文件头注释）。 */
  readonly snippetPath?: string
}

/** 仓库根标记：两个文件同时存在才算根（与 app.config.ts 同一口径）。 */
const ROOT_MARKERS = ['config/appIdentity.json', 'package.json'] as const
const MAX_WALK_UP = 8

const findRepoRootFromCwd = (): string => {
  let current = process.cwd()
  for (let depth = 0; depth <= MAX_WALK_UP; depth += 1) {
    const isRoot = ROOT_MARKERS.every((marker) => {
      try {
        readFileSync(path.join(current, marker))
        return true
      } catch {
        return false
      }
    })
    if (isRoot) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }
  throw new Error(
    `withSharedSourceBundleInputs：找不到仓库根（需要同时含 ${ROOT_MARKERS.join(' + ')}）；` +
      `cwd=${process.cwd()}。补丁缺失会让「改了根 src/ 却把旧 JS 打进 APK」复发，所以这里不兜底。`,
  )
}

const resolveSnippetPath = (props: SharedSourceBundleInputsProps | undefined): string => {
  if (props?.snippetPath) {
    return props.snippetPath
  }
  return path.join(findRepoRootFromCwd(), SNIPPET_RELATIVE_PATH)
}

/**
 * 幂等注入：已有 marker 就整块替换（片段内容改了会跟着更新），没有就追加到文件末尾。
 * 只做文本拼接，不解析 Groovy —— 生成物结构由 RN/Expo 模板决定，多余的正则只会成为下一个坑。
 */
export const injectSnippet = (contents: string, snippet: string): string => {
  const block = `${MARKER_BEGIN}\n${snippet.trimEnd()}\n${MARKER_END}`
  const begin = contents.indexOf(MARKER_BEGIN)
  const end = contents.indexOf(MARKER_END)
  if (begin >= 0 && end > begin) {
    return `${contents.slice(0, begin)}${block}${contents.slice(end + MARKER_END.length)}`
  }
  return `${contents.trimEnd()}\n\n${block}\n`
}

const withPatchedAppBuildGradle: ConfigPlugin<SharedSourceBundleInputsProps> = (config, props) =>
  withAppBuildGradle(config, (cfg) => {
    const snippetPath = resolveSnippetPath(props)
    let snippet: string
    try {
      snippet = readFileSync(snippetPath, 'utf8')
    } catch (error) {
      throw new Error(
        `withSharedSourceBundleInputs：读不到 Gradle 片段 ${snippetPath}` +
          `（${error instanceof Error ? error.message : String(error)}）`,
      )
    }
    cfg.modResults.contents = injectSnippet(cfg.modResults.contents, snippet)
    return cfg
  })

export const withSharedSourceBundleInputs: ConfigPlugin<SharedSourceBundleInputsProps> =
  createRunOncePlugin(withPatchedAppBuildGradle, 'with-shared-source-bundle-inputs', '0.1.0')

export default withSharedSourceBundleInputs
