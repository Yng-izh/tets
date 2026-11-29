/**
 * `@jingluo/ui-native` 公开入口。
 *
 * 只导出「屏幕能用」的东西：主题、组件、chat 组件、testID 表。
 * `guards.ts` 故意**不**从这里导出 —— 它是静态检查工具（给用例用），
 * 业务代码不该 import 它，避免有人用它做运行期判断（扫描源码永远不该发生在运行期）。
 */
export * from './components/index.js'
export * from './chat/index.js'
export * from './search/index.js'
// 公告栏（旧版 `src/components/announcements/`）：徽标 / 列表 / 强制阅读弹窗 + 5 秒倒计时
export * from './announcements/index.js'
export * from './icons/index.js'
export { TEST_IDS, TEST_ID_PATTERN, itemTestId, testId, type TestIdTree } from './testIDs.js'
export { pickTokens, normalizeScheme, type ColorScheme, type Tokens } from './theme/tokens.js'
export { useTokens } from './theme/useTokens.js'
