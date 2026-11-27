// [layer: unit | 依赖: 无（纯 Node，无浏览器 / 构建 / 网络） | 耗时: <1s]
//
// W8-05：`store.ts` 拆成 slices + orchestrators 之后的两道锁。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-05-store-slices.test.mjs
//
// 这一包是**零行为变更**的重构，所以这里只钉「拆分不能顺手改掉的东西」：
//   [1] 对外状态字段集合与拆分前逐字一致（基线从 `git show <基线提交>:src/services/chat/store.ts` 取，
//       再和文件里的快照常量对一遍——快照自己漂了也会红）
//   [2] 对外导出名（值 + 类型）一个都不能少，`store.ts` 只剩装配（行数上限）
//   [3] 每个切片都能**脱离 store.ts 单例**自己 `createStore`：端口注入是唯一依赖
//   [4] 切片 / 编排器不依赖 `window`：源码级 + 运行期（本进程没有 DOM）双重断言
//
// 为什么值得单独测：拆分前只有一个 1588 行的单例文件，字段与导出名是「事实」；
// 拆分后它们变成「约定」——只要有人把某个字段塞进切片私有状态、或重命名导出，
// 界面与 `backup.ts` 就会在现场才炸，而类型检查看不出「字段少了」。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { createStore } from 'zustand/vanilla'
import { ROOT, installChatEnv, loadTsModule } from '../helpers/dom-env.mjs'

/** 拆分前的基线提交（W8-05 分支的起点）：字段 / 导出名清单都从它的 store.ts 取 */
const BASELINE_COMMIT = 'b3711773'

// ── 基线快照：常量 + 与真实基线 blob 交叉校验（见 [1] / [2]）────────────────────────────

/** `ChatState` 的 12 个字段（拆分前，按声明顺序）：多一个、少一个、改名都算对外行为变更 */
const BASELINE_STATE_FIELDS = [
  'ready',
  'initError',
  'importingHistory',
  'sessions',
  'sessionCache',
  'sessionLoadErrors',
  'sessionSaveErrors',
  'activeId',
  'streaming',
  'importSkipped',
  'importSummary',
  'waitHints',
]

/** 拆分前 store.ts 导出的运行期名字（`backup.ts` / 组件 / 用例按名字读） */
const BASELINE_VALUE_EXPORTS = [
  'STREAM_RETRY_LIMIT',
  'bindChatPersistence',
  'configureSessionRepository',
  'continueReply',
  'decideStreamRetry',
  'editMessage',
  'getSessionRepository',
  'importHistoryInto',
  'initChat',
  'newChat',
  'pinSession',
  'regenerateReply',
  'removeSession',
  'renameSession',
  'replaceHistory',
  'retrySaveSessions',
  'retryUpload',
  'selectMessageVersion',
  'selectSession',
  'sendMessage',
  'stopReply',
  'useChatStore',
]

/** 拆分前的类型导出（编译期契约：`HistoryImportSummary` 被 backup.ts 与界面直接引用） */
const BASELINE_TYPE_EXPORTS = ['HistoryImportResult', 'HistoryImportSummary', 'StreamRetryDecision']

/** 拆分前 store.ts 里出现过的 `export class`（异常类，`instanceof` 的判据不能换身份） */
const BASELINE_CLASS_EXPORTS = ['PartialHistoryImportError']

// Windows 上 git 输出带 CRLF，先把换行统一，按 `\n}\n` 找类型块才不会跑偏
const baselineSource = () =>
  execFileSync('git', ['show', `${BASELINE_COMMIT}:src/services/chat/store.ts`], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  }).replace(/\r\n/g, '\n')

/** 从 `type ChatState = { … }` 里取字段名（忽略注释放行、可选标记） */
const stateFieldsOf = (source) => {
  const start = source.indexOf('type ChatState = {')
  assert.ok(start >= 0, '基线 store.ts 里找不到 type ChatState')
  const body = source.slice(start, source.indexOf('\n}\n', start))
  return [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => match[1]).sort()
}

const valueExportsOf = (source) =>
  [...source.matchAll(/^export (?:const|let|function|class) (\w+)/gm)].map((m) => m[1]).sort()

const typeExportsOf = (source) =>
  [
    ...source.matchAll(/^export type (\w+)/gm),
    ...source.matchAll(/^export type \{ ?(\w+) ?\}/gm),
  ]
    .map((m) => m[1])
    .sort()

/** 去掉注释再找 `window`：注释里提到 window 是文字，不是依赖 */
const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1')

// 本文件里没有 setupDom：整个进程都没有 DOM，这正是 [4] 的前提。
assert.equal('window' in globalThis, false, '本用例必须在无 DOM 的进程里跑') // eslint-disable-line no-restricted-globals

// 构建期注入值：单测直接 import .ts，没有打包器替换 `__API_ORIGIN__`（同其它 store 用例）
globalThis.__API_ORIGIN__ = 'https://api.test.invalid'

const env = installChatEnv()

// ── [1] 对外状态字段集合 ────────────────────────────────────────────────────────────────

test('[1] useChatStore.getState() 的字段集合与拆分前逐字一致', async () => {
  const baseline = baselineSource()
  // 先证明快照常量确实等于基线（否则下面的断言只是在和手抄清单对答案）
  assert.deepEqual(
    stateFieldsOf(baseline),
    [...BASELINE_STATE_FIELDS].sort(),
    '基线字段清单已变化：快照需要更新'
  )
  assert.equal(BASELINE_STATE_FIELDS.length, 12, 'ChatState 字段数（拆分前是 12）')

  const store = await loadTsModule('src/services/chat/store.ts')
  const state = store.useChatStore.getState()
  assert.deepEqual(Object.keys(state).sort(), [...BASELINE_STATE_FIELDS].sort())
  // 少数几个初值本身就是行为契约（首屏判空态、导入状态、等待提示默认空表）
  assert.equal(state.ready, false)
  assert.equal(state.activeId, null)
  assert.equal(state.importingHistory, false)
  assert.deepEqual(state.sessions, [])
  assert.deepEqual(state.waitHints, {})
  assert.equal(state.importSummary, null)
})

// ── [2] 对外导出名 + store.ts 只剩装配 ─────────────────────────────────────────────────

test('[2] 拆分前导出的名字一个都没少（值 / 类型 / 异常类）', async () => {
  const baseline = baselineSource()
  assert.deepEqual(valueExportsOf(baseline), [...BASELINE_VALUE_EXPORTS, ...BASELINE_CLASS_EXPORTS].sort())
  assert.deepEqual(typeExportsOf(baseline), BASELINE_TYPE_EXPORTS)

  const store = await loadTsModule('src/services/chat/store.ts')
  for (const name of [...BASELINE_VALUE_EXPORTS, ...BASELINE_CLASS_EXPORTS]) {
    assert.ok(name in store, `store.ts 丢了导出：${name}`)
  }
  for (const name of BASELINE_VALUE_EXPORTS.filter((name) => name !== 'STREAM_RETRY_LIMIT')) {
    assert.equal(typeof store[name], 'function', `${name} 必须是函数（对外签名）`)
  }
  assert.equal(typeof store.STREAM_RETRY_LIMIT, 'number')
  assert.ok(store.STREAM_RETRY_LIMIT > 0)
  // 异常类必须还是同一个类（`instanceof` 判据）
  assert.ok(store.PartialHistoryImportError.prototype instanceof Error)
  // 类型导出在编译期，运行期只能查源码里的 export type 行
  const current = readFileSync(path.join(ROOT, 'src/services/chat/store.ts'), 'utf8')
  for (const name of BASELINE_TYPE_EXPORTS) {
    assert.match(
      current,
      new RegExp(`export type \\{[^}]*\\b${name}\\b[^}]*\\}`),
      `store.ts 丢了类型导出：${name}`
    )
  }
})

test('[2b] store.ts 只剩装配：不超过 600 行，且不再自己实现流 / 导入逻辑', () => {
  const current = readFileSync(path.join(ROOT, 'src/services/chat/store.ts'), 'utf8')
  const lines = current.split('\n').length
  assert.ok(lines <= 600, `store.ts 应当 ≤600 行（实际 ${lines} 行）`)
  // 逻辑必须已经搬走：这些实现细节不该再出现在装配文件里
  for (const pattern of [/for await \(const event of/, /createStreamRetryDecider\(/, /archive\//]) {
    assert.doesNotMatch(current, pattern, `store.ts 里仍有实现细节：${pattern}`)
  }
  // 装配点仍在：单例、切片、编排器、等待提示端口
  for (const pattern of [
    /create<ChatState>/,
    /createChatRuntime\(/,
    /createSessionsSlice\(/,
    /createMessagesSlice\(/,
    /createDraftSlice\(/,
    /createStreamOrchestrator\(/,
    /createHistoryImportCoordinator\(/,
    /createWaitHints\(/,
  ]) {
    assert.match(current, pattern, `store.ts 缺少装配点：${pattern}`)
  }
})

// ── [3] 每个切片都能脱离单例独立装配 ───────────────────────────────────────────────────

const fakeRepository = {
  loadSessionSummaries: async () => [],
  loadSession: async () => undefined,
  saveSession: async () => {},
  saveFiles: async () => {},
  loadFile: async () => undefined,
  deleteSession: async () => {},
  pinSession: async () => {},
  renameSession: async () => {},
}

const fakeDiagnostics = {
  record: () => {},
  recordEvent: () => {},
  recordAction: () => {},
  captureStateSnapshot: async () => '',
  errorMeta: () => ({}),
}

/** 每个切片都拿这份最小装配：一个空 store + 一个运行时，谁都不碰 store.ts 的单例 */
const assemble = async () => {
  const slices = await loadTsModule('src/services/chat/slices/sessionsSlice.ts')
  const runtimeModule = await loadTsModule('src/services/chat/slices/runtime.ts')
  const store = createStore(() => ({
    ...slices.sessionsInitialState,
    streaming: {},
    importSkipped: [],
    importSummary: null,
    waitHints: {},
  }))
  const runtime = runtimeModule.createChatRuntime({
    get: store.getState,
    set: store.setState,
    subscribe: store.subscribe,
    repository: () => fakeRepository,
    reportStorageError: () => () => {},
  })
  const ports = {
    get: store.getState,
    set: store.setState,
    runtime,
    repository: () => fakeRepository,
    reportStorageError: () => () => {},
    reportSessionDamage: () => {},
    diagnostics: fakeDiagnostics,
  }
  return { slices, runtimeModule, store, runtime, ports }
}

test('[3] 会话切片独立装配：字段自带初值，动作只改自己这份 state', async () => {
  const { slices, store, ports } = await assemble()
  assert.deepEqual(
    Object.keys(slices.sessionsInitialState).sort(),
    [
      'activeId',
      'importingHistory',
      'initError',
      'ready',
      'sessionCache',
      'sessionLoadErrors',
      'sessionSaveErrors',
      'sessions',
    ],
    '会话切片的初值字段（其余字段由 store.ts 在装配处补齐）'
  )
  const sessions = slices.createSessionsSlice(ports)
  assert.deepEqual(Object.keys(sessions).sort(), [
    'ensureSessionLoaded',
    'groupedSessions',
    'initChat',
    'newChat',
    'pinSession',
    'removeSession',
    'renameSession',
    'selectSession',
  ])
  store.setState({ activeId: 's1' })
  sessions.newChat()
  assert.equal(store.getState().activeId, null, 'newChat 回到欢迎页')
  assert.deepEqual(sessions.groupedSessions(), [], '空列表分组不炸')
})

test('[3b] 消息 / 草稿 / 等待提示切片独立装配', async () => {
  const { runtime, store } = await assemble()

  const messages = (await loadTsModule('src/services/chat/slices/messagesSlice.ts')).createMessagesSlice(
    { runtime }
  )
  assert.deepEqual(Object.keys(messages).sort(), [
    'applyReply',
    'refreshRequest',
    'saveServerIds',
    'selectMessageVersion',
  ])
  // 没有这个会话时原样返回请求（不抛错、不凭空造消息）
  const round = {
    history: [],
    question: { id: 'q1', role: 'user', content: 'hi', files: [] },
  }
  assert.deepEqual(messages.refreshRequest('missing', round), round)

  const drafts = (await loadTsModule('src/services/chat/slices/draftSlice.ts')).createDraftSlice({
    runtime,
  })
  assert.deepEqual(Object.keys(drafts).sort(), [
    'commitDraft',
    'prepareDraft',
    'registerPendingFiles',
  ])

  const hints = (await loadTsModule('src/services/chat/slices/waitHints.ts')).createWaitHints(
    store.setState
  )
  assert.deepEqual(Object.keys(hints).sort(), ['armWaitHints', 'clearWaitHints', 'setWaitStage'])
  // 起点设在 60s 前：三档都过点了，这时切阶段才会真的落到 state（首档 5s 之前本来就不该有提示）
  hints.armWaitHints('s1', Date.now() - 60_000)
  hints.setWaitStage('s1', 'connecting')
  assert.equal(store.getState().waitHints.s1?.stage, 'connecting', '阶段写进本切片自己的 state')
  hints.clearWaitHints('s1')
  assert.equal(store.getState().waitHints.s1, undefined, '清掉后不留空壳')

  // 设置切片是纯读取口（没有自己的 state）：端口替身 + 设置 / 模型 / 协议的取值口
  const settings = (await loadTsModule('src/services/chat/slices/settingsSlice.ts')).settingsSlice
  for (const key of ['planPorts', 'continuePorts', 'read', 'model', 'spec']) {
    assert.ok(key in settings, `设置切片缺少读取口：${key}`)
  }
})

test('[3c] 运行时独立装配：共享原语不依赖单例', async () => {
  const { runtime, runtimeModule } = await assemble()
  assert.deepEqual(runtime.sortSessions([]), [])
  assert.equal(runtime.getSession('missing'), undefined)
  assert.ok(!runtime.canStartRound('missing'), '没有这个会话时不能开始新一轮')
  assert.equal(typeof runtime.touchSession, 'function')
  assert.equal(typeof runtime.persist, 'function')
  // 收尾修复是模块级函数（不挂在运行时实例上），同样不该依赖单例
  assert.equal(typeof runtimeModule.settleInterrupted, 'function')
})

// ── [4] 不依赖 window ──────────────────────────────────────────────────────────────────

const NEW_MODULES = [
  'src/services/chat/slices/types.ts',
  'src/services/chat/slices/runtime.ts',
  'src/services/chat/slices/sessionsSlice.ts',
  'src/services/chat/slices/messagesSlice.ts',
  'src/services/chat/slices/draftSlice.ts',
  'src/services/chat/slices/settingsSlice.ts',
  'src/services/chat/slices/waitHints.ts',
  'src/services/chat/orchestrators/streamOrchestrator.ts',
  'src/services/chat/orchestrators/historyImportCoordinator.ts',
]

test('[4] 新增的切片 / 编排器都不引用 window（源码级）', () => {
  // 唯一允许的例外：`bindChatPersistence` 退出前要挂 pagehide 监听（拆分前就在 store.ts 里，
  // 而且只在被调用时才碰 window，装配期不需要 DOM）。除此之外多一处 window 都算引入 DOM 依赖。
  const allowed = /window\.(?:add|remove)EventListener\('pagehide'/
  for (const file of NEW_MODULES) {
    const code = stripComments(readFileSync(path.join(ROOT, file), 'utf8'))
    const offenders = code
      .split('\n')
      .filter((line) => /\bwindow\b/.test(line) && !allowed.test(line))
    assert.deepEqual(offenders, [], `${file} 不得依赖 window`)
  }
  assert.equal(typeof env.stub, 'function', '装配环境可用（替身按路径给出）')
})

test('[4b] 无 DOM 也能装配：所有切片在本进程（没有 window）装配成功', async () => {
  assert.equal('window' in globalThis, false)
  const { slices, runtimeModule, store, ports } = await assemble()
  assert.equal(typeof slices.createSessionsSlice(ports).sendMessage, 'undefined', '会话切片不越界实现发送')
  assert.equal(typeof store.getState, 'function')
  assert.equal(typeof runtimeModule.createChatRuntime, 'function')
})
