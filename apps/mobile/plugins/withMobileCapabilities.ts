/**
 * Config plugin 骨架：把「Web 侧靠浏览器/宿主提供、原生侧必须显式申请」的能力收在一处。
 *
 * 为什么要有 config plugin，而不是在 Expo 模块里加就行：
 *   六个能力里只有两个真正需要改原生配置（清单权限），其余是库级集成。把两个权限写在这里，
 *   好处是「Expo prebuild 出来的 AndroidManifest 由代码决定」，而不是靠人记得手改 manifest ——
 *   手改的 manifest 在下次 prebuild 时会被覆盖，这类问题在真机验收前完全看不见。
 *
 * 现状（必须如实）：本文件**没有安装 @expo/config-plugins**，也没有跑过 `expo prebuild`，
 * 所以它既未被类型检查、也未被真机验证 —— NOT_RUN。真正接线属 P4。
 * 六个能力各自的接法见同目录 README.md（一节一项，含所需依赖与失败关闭口径）。
 */
import { createRunOncePlugin, withAndroidManifest } from '@expo/config-plugins'
import type { ConfigPlugin } from '@expo/config-plugins'

/**
 * 必须显式申请的权限（其余能力由库自己带清单）。
 *   · REQUEST_INSTALL_PACKAGES —— 应用内更新（下载 APK 后拉起系统安装器；只在侧载渠道用）
 *   · RECORD_AUDIO              —— 语音输入（speech 能力）
 * 不加任何「顺手加上」的权限：每多一条都要在隐私政策与商店表单里解释。
 */
export const REQUIRED_ANDROID_PERMISSIONS = [
  'android.permission.REQUEST_INSTALL_PACKAGES',
  'android.permission.RECORD_AUDIO',
] as const

/**
 * 幂等地把权限写进 AndroidManifest：
 *   · 已存在同名 `uses-permission` 就跳过（重复 prebuild 不能长出重复节点）；
 *   · 只加 `android:name`，不写 maxSdkVersion 之类的语义修饰（那属于具体能力的设计）。
 */
const withRequiredPermissions: ConfigPlugin = (config) =>
  withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest
    const permissions = manifest['uses-permission'] ?? []
    for (const name of REQUIRED_ANDROID_PERMISSIONS) {
      const exists = permissions.some((entry) => entry.$['android:name'] === name)
      if (!exists) {
        permissions.push({ $: { 'android:name': name } })
      }
    }
    manifest['uses-permission'] = permissions
    return cfg
  })

/**
 * 插件导出。`createRunOncePlugin` 让同一份 config 里重复声明本插件时只生效一次
 * （多 profile / 多 preset 拼装时很容易重复）。
 */
export const withMobileCapabilities: ConfigPlugin = createRunOncePlugin(
  withRequiredPermissions,
  'with-mobile-capabilities',
  '0.1.0',
)

export default withMobileCapabilities
