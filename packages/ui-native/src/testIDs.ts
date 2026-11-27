/**
 * testID 规范与**唯一稳定 ID**的单一真源。
 *
 * 为什么要一个集中表：11-platform-chat §6.1 要求「关键动作可被读屏识别，并通过唯一且稳定的
 * testID 定位」。以前（Web 树）testID 是各组件里的内联字面量，E2E 与截图脚本靠字符串搜索，
 * 改一个字就断一批脚本，而且没人能回答「这个 testID 有没有被用过第二次」。这里把三件事变成
 * 机械可查：
 *   1. 形状：`w8.<area>.<element>`，area/element 只用 ASCII 字母数字（中文/空格/下划线会把
 *      各类选择器与脚本历史搞乱）；
 *   2. 唯一：所有静态 testID 必须由 `TEST_IDS` 提供，值全表唯一（`collectTestIds` 可查）；
 *   3. 不内联：组件/屏幕源码里禁止 `testID="..."` 字面量（`scanTestIdSources` 可查）。
 *
 * 列表项（消息气泡、恢复点行）无法预先生成，用 `itemTestId(area, element, key)` 按业务主键派生：
 * 它的唯一性由列表 keyExtractor 用同一个主键保证（见 chat/MessageList.tsx 的稳定 ID 契约）。
 *
 * 本文件是纯函数 + 冻结数据，不 import react-native，能被 node:test 直接覆盖。
 */

export const TEST_ID_PREFIX = 'w8'

/** `w8.<area>.<element>`；两段都必须是 ASCII 字母开头的驼峰/短标识 */
export const TEST_ID_PATTERN = /^w8\.[a-z][a-zA-Z0-9]*\.[a-zA-Z][a-zA-Z0-9]*$/

/** 派生 ID 的附加段：只允许 ASCII 字母数字与 `-`（业务主键里的其它字符一律替换成 `-`） */
const ID_SEGMENT_UNSAFE = /[^a-zA-Z0-9-]/g

export const testId = (area: string, element: string): string => {
  const value = `${TEST_ID_PREFIX}.${area}.${element}`
  if (!TEST_ID_PATTERN.test(value)) {
    throw new Error(`testID 形状非法：${value}（要求 w8.<area>.<element>）`)
  }
  return value
}

/** 列表项 testID：`itemTestId('chat', 'bubble', 'm-42')` → `w8.chat.bubble.m-42` */
export const itemTestId = (area: string, element: string, key: string): string => {
  const base = testId(area, element)
  const segment = key.replace(ID_SEGMENT_UNSAFE, '-')
  if (segment.length === 0) {
    throw new Error(`列表项 testID 的主键为空：${area}.${element}`)
  }
  return `${base}.${segment}`
}

/**
 * 静态 testID 全表。命名规则：area 用业务域（common / chat / dataProtection / settings），
 * element 用「动词 + 名词」或「名词 + 用途」，**不出现行号/序号**（序号会随需求变动漂移）。
 */
export const TEST_IDS = Object.freeze({
  common: Object.freeze({
    button: testId('common', 'button'),
    text: testId('common', 'text'),
    input: testId('common', 'input'),
    inputCounter: testId('common', 'inputCounter'),
    inputError: testId('common', 'inputError'),
    modal: testId('common', 'modal'),
    modalConfirm: testId('common', 'modalConfirm'),
    modalCancel: testId('common', 'modalCancel'),
    toast: testId('common', 'toast'),
    toastAction: testId('common', 'toastAction'),
    list: testId('common', 'list'),
    emptyState: testId('common', 'emptyState'),
    emptyStateAction: testId('common', 'emptyStateAction'),
    errorState: testId('common', 'errorState'),
    errorStateRetry: testId('common', 'errorStateRetry'),
  }),
  chat: Object.freeze({
    screen: testId('chat', 'screen'),
    messageList: testId('chat', 'messageList'),
    messageBubble: testId('chat', 'messageBubble'),
    messageStatus: testId('chat', 'messageStatus'),
    streamCursor: testId('chat', 'streamCursor'),
    composer: testId('chat', 'composer'),
    composerInput: testId('chat', 'composerInput'),
    composerSend: testId('chat', 'composerSend'),
    composerStop: testId('chat', 'composerStop'),
    composerBlocked: testId('chat', 'composerBlocked'),
    jumpToBottom: testId('chat', 'jumpToBottom'),
    restorePreview: testId('chat', 'restorePreview'),
    restoreConfirm: testId('chat', 'restoreConfirm'),
    restoreCancel: testId('chat', 'restoreCancel'),
    restoreTruncatedWarn: testId('chat', 'restoreTruncatedWarn'),
    errorBanner: testId('chat', 'errorBanner'),
  }),
  dataProtection: Object.freeze({
    screen: testId('dataProtection', 'screen'),
    statusBadge: testId('dataProtection', 'statusBadge'),
    lastSavedRow: testId('dataProtection', 'lastSavedRow'),
    snapshotRow: testId('dataProtection', 'snapshotRow'),
    pendingRow: testId('dataProtection', 'pendingRow'),
    limitationRow: testId('dataProtection', 'limitationRow'),
    failureRow: testId('dataProtection', 'failureRow'),
    failureDetail: testId('dataProtection', 'failureDetail'),
    claimWarning: testId('dataProtection', 'claimWarning'),
    backupNow: testId('dataProtection', 'backupNow'),
    exportEncrypted: testId('dataProtection', 'exportEncrypted'),
    restoreEntry: testId('dataProtection', 'restoreEntry'),
    restorePreview: testId('dataProtection', 'restorePreview'),
    restoreConfirm: testId('dataProtection', 'restoreConfirm'),
    dismissFailure: testId('dataProtection', 'dismissFailure'),
  }),
  settings: Object.freeze({
    screen: testId('settings', 'screen'),
    sectionChat: testId('settings', 'sectionChat'),
    sectionAppearance: testId('settings', 'sectionAppearance'),
    sectionDataProtection: testId('settings', 'sectionDataProtection'),
    streamFlushSwitch: testId('settings', 'streamFlushSwitch'),
    themeOption: testId('settings', 'themeOption'),
    resetButton: testId('settings', 'resetButton'),
  }),
} as const)

export type TestIdTree = typeof TEST_IDS

export interface TestIdFinding {
  readonly kind: 'duplicate' | 'malformed'
  readonly path: string
  readonly detail: string
}

export interface TestIdCollection {
  readonly ids: readonly string[]
  readonly findings: readonly TestIdFinding[]
}

/**
 * 遍历 testID 树：查重复与形状。
 * 入参用 unknown 而不是 TestIdTree，是为了让用例能喂一棵**故意违规**的树（负向对照）。
 */
export const collectTestIds = (tree: unknown): TestIdCollection => {
  const ids: string[] = []
  const findings: TestIdFinding[] = []
  const walk = (node: unknown, path: string): void => {
    if (typeof node === 'string') {
      ids.push(node)
      if (!TEST_ID_PATTERN.test(node)) {
        findings.push({ kind: 'malformed', path, detail: node })
      }
      return
    }
    if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        walk(child, path === '' ? key : `${path}.${key}`)
      }
    }
  }
  walk(tree, '')
  const seen = new Map<string, string>()
  for (const id of ids) {
    const first = seen.get(id)
    if (first !== undefined) {
      findings.push({ kind: 'duplicate', path: first, detail: id })
    } else {
      seen.set(id, id)
    }
  }
  return { ids, findings }
}
