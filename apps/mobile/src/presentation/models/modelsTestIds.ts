/**
 * 模型来源屏的 testID **局部表**（W14-03）。
 *
 * 为什么不往 `packages/ui-native/src/testIDs.ts` 的 `TEST_IDS` 里加：那是 W11-05 的文件，
 * 本工作包的写入范围只有 `apps/mobile/src/presentation/models/**` + 路由 + i18n 片段。
 * 但「testID 必须唯一、必须由 `testId()/itemTestId()` 派生、不许内联字面量」这三条不能因为
 * 跨范围就松掉 —— 所以：
 *   · 全部经 ui-native 的 `testId()/itemTestId()` 生成（形状非法直接抛，不是靠自觉）；
 *   · 用**相对路径** import（不是 `@jingluo/ui-native`）：仓库没有 workspace 链接（不许 install），
 *     裸包名只在 tsc 的 paths 下能解析，node 侧跑不了；而这张表要在用例里被加载（断言不与管理表撞号）。
 */
import { itemTestId, testId } from '../../../../../packages/ui-native/src/testIDs.js'

export const MODELS_IDS = Object.freeze({
  screen: testId('models', 'screen'),
  /** 三行手风琴的整块列表（行本身按来源 id 派生） */
  rowList: testId('models', 'rowList'),
  subPage: testId('models', 'subPage'),
  back: testId('models', 'back'),
  /** 内置服务的托管 Key 状态块（这里**没有** Key 输入框） */
  managedKeyBlock: testId('models', 'managedKeyBlock'),
  managedKeyStatus: testId('models', 'managedKeyStatus'),
  managedKeyTail: testId('models', 'managedKeyTail'),
  managedKeyRetry: testId('models', 'managedKeyRetry'),
  managedKeyNotice: testId('models', 'managedKeyNotice'),
  /** 第三方子页的协议结论行（界面上没有选择控件） */
  protocolLine: testId('models', 'protocolLine'),
  probeHint: testId('models', 'probeHint'),
  fieldBaseUrl: testId('models', 'fieldBaseUrl'),
  fieldModel: testId('models', 'fieldModel'),
  fieldApiKey: testId('models', 'fieldApiKey'),
  hint: testId('models', 'hint'),
})

/** 手风琴某一行（三分支：内置 / 第三方 / 官方） */
export const modelsRowId = (row: string): string => itemTestId('models', 'row', row)
