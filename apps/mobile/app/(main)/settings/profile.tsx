/**
 * 设置子页路由 —— `/settings/profile`（账户详情：头像 + 邮箱、账户 ID、登录方式、退出登录）：
 * **只做重定向**，不画界面。
 *
 * 为什么只剩重定向：设置已退化回「一个容器 + 内部切页」（见 `settingsNavContext.tsx` 与
 * `app/(main)/settings.tsx`）。「账户与消费」里点「账号」只在容器里换一块内容，不推原生 Screen ——
 * 以前每推一层就是「聊天页 + 设置主页 + 设置子页」三层同时做 alpha 合成，切页肉眼可见卡顿。
 * 但这一层仍要服务两种入口：
 *   · 深链 / 外部跳转 `/settings/profile`；
 *   · 旧版 App 与旧文档里留下的链接。
 * 两者都收敛成容器参数 `?page=profile`，由容器决定画哪一页（未登录时那一行仍走 `/login`）。
 * 文件不能删：有测试断言这些子页文件存在（`tests/unit/w16-required-version-gate.test.mjs`）。
 */
import { Redirect } from 'expo-router'
import type { ReactNode } from 'react'

export default function SettingsProfileRedirect(): ReactNode {
  return <Redirect href="/settings?page=profile" />
}
