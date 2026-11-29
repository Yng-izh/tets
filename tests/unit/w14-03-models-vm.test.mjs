// [layer: unit | 依赖: 无（纯 ViewModel + 源码静态扫描，不装 RN、不启设备） | 耗时: <5s]
//
// W14-03：模型来源（三行手风琴 / 内置托管 Key / 第三方协议自动适配）+ 钱包与自动兑现的 ViewModel。
//
// 这个文件守的是「界面上看得见的行为」，不是领域算得对不对（领域由 W13-03 的用例守）：
//   A. 三行手风琴的顺序固定、内置行**结构上**没有 Key 区（VM 投影 + 渲染源码两处）；
//   B. 托管 Key 四种对齐状态各自的界面映射（对齐中不可操作 / 已对齐给尾号 / 失败可重试 / 未登录）；
//   C. 切源不丢数据（A→B→A 回来后原值还在）；
//   D. 协议自动适配：没有二选一控件、结论文案映射、五档判据、探测策略（发送链路永不探）、协议变化搬槽位；
//   E. 钱包：兑现三态映射（已到账 / 处理中 / 去兑换）、金额格式化（元 / 一位小数 / 千分位）、卡密只有遮罩形态；
//   F. 静态守卫：ViewModel 纯性（无 Date / 定时器 / 随机）、testID 不内联且不与 `TEST_IDS` 撞号、文案 key 齐平。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w14-03-models-vm.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const models = await loadTsModule('apps/mobile/src/presentation/models/modelsViewModel.ts')
const wallet = await loadTsModule('apps/mobile/src/presentation/wallet/walletViewModel.ts')
const modelsIds = await loadTsModule('apps/mobile/src/presentation/models/modelsTestIds.ts')
const walletIds = await loadTsModule('apps/mobile/src/presentation/wallet/walletTestIds.ts')
const testIdsModule = await loadTsModule('packages/ui-native/src/testIDs.ts')
const fragment = await loadTsModule('src/i18n/fragments/w14-03.ts')

const { TEST_IDS, TEST_ID_PATTERN } = testIdsModule

/** 去掉注释后的源码（注释里写着「没有选择协议控件」也算命中，只看真代码） */
const codeOf = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')

/** 深冻结不重要，这里只要「读一次源码」的小工具 */
const sourceOf = (relative) => readFileSync(path.join(ROOT, relative), 'utf8')
const MODELS_SCREEN = 'apps/mobile/src/presentation/models/ModelsScreen.tsx'
const WALLET_SCREEN = 'apps/mobile/src/presentation/wallet/WalletScreen.tsx'

/** 事件工厂：所有 `nowMs` 都由调用方喂，VM 自己不取时间 */
const startup = (overrides = {}) => ({
  type: 'startup',
  signedIn: true,
  hasLocalKey: false,
  hasIssuedMarker: false,
  nowMs: 1_000,
  ...overrides,
})

const openRow = (row) => ({ type: 'open-row', row })
const editDraft = (row, patch) => ({ type: 'edit-draft', row, patch })

// ───────────────────────── A. 三行手风琴 ─────────────────────────

test('A1 三行顺序固定：内置 / 第三方 / DeepSeek 官方，界面不许自己排', () => {
  const view = models.modelsScreenView(models.createModelsState())
  assert.deepEqual(
    view.rows.map((row) => row.id),
    ['builtin', 'thirdparty', 'deepseek-official'],
    '顺序本身是行为（第一行 = 内置服务）',
  )
  assert.deepEqual([...models.MODELS_ROW_ORDER], ['builtin', 'thirdparty', 'deepseek-official'])
  // 列表页：没有展开任何子页
  assert.equal(view.subPage.visible, false, '停在列表时不该有可见子页')
})

test('A2 点某行才进子页，且一次只有一层（手风琴是单层）', () => {
  let state = models.createModelsState()
  state = models.reduceModels(state, openRow('thirdparty'))
  let view = models.modelsScreenView(state)
  assert.equal(view.subPage.visible, true)
  assert.equal(view.subPage.row, 'thirdparty')
  // 再点另一行 = 换成那一行（不是叠两层）
  state = models.reduceModels(state, openRow('builtin'))
  view = models.modelsScreenView(state)
  assert.equal(view.subPage.row, 'builtin')
  assert.equal(view.rows.filter((row) => row.isOpen).length, 1, '同时只能展开一行')
  // 返回 = 回到列表
  state = models.reduceModels(state, { type: 'back' })
  assert.equal(models.modelsScreenView(state).subPage.visible, false)
})

test('A3 内置服务子页结构上没有 Key 区：showKeySection 恒 false（两处投影都钉住）', () => {
  let state = models.createModelsState()
  state = models.reduceModels(state, openRow('builtin'))
  const view = models.modelsScreenView(state)
  assert.equal(view.subPage.showKeySection, false, '内置服务的 Key 区不是「禁用」，是「不存在」')
  assert.equal(view.alignment.showKeySection, false, '托管 Key 区块本身也不含 Key 输入')
  assert.equal(view.subPage.usesManagedKey, true, '内置服务的 Key 由服务端下发')

  // 第三方 / 官方行则是用户自己维护（这一行才该有 Key 输入）
  const third = models.modelsScreenView(models.reduceModels(state, openRow('thirdparty')))
  assert.equal(third.subPage.showKeySection, true)
  assert.equal(third.subPage.usesManagedKey, false)
})

test('A4 内置行连数据层都存不下 Key：硬塞 apiKey 也一律写空串', () => {
  let state = models.createModelsState()
  state = models.reduceModels(state, openRow('builtin'))
  state = models.reduceModels(state, editDraft('builtin', { apiKey: 'sk-not-a-real-key' }))
  assert.equal(models.modelsScreenView(state).subPage.draft.apiKey, '', '没有该字段就不该被写进去')
})

test('A5 渲染源码：凭证字段（唯一含 Key 输入框的组件）只在 showKeySection 分叉之后挂载一次', () => {
  const source = sourceOf(MODELS_SCREEN)
  const gate = source.indexOf('sub.showKeySection ?')
  assert.ok(gate > 0, '必须存在 showKeySection 的显式分叉')
  const mount = source.indexOf('<CredentialFields')
  assert.ok(mount > gate, 'CredentialFields 必须挂在 showKeySection 为真的分支里（内置行不在组件树中）')
  assert.equal(
    source.split('<CredentialFields').length - 1,
    1,
    '挂载点只能有一个 —— 多一处就说明有别的路径能渲染 Key 输入框',
  )
  assert.match(source, /MODELS_IDS\.fieldApiKey/, 'Key 输入框必须走 testID 表，不许内联字面量')
})

// ───────────────────────── B. 托管 Key 的四态 ─────────────────────────

test('B1 未登录 → signed-out：只提示先登录，不给可点动作', () => {
  const state = models.reduceModels(models.createModelsState(), startup({ signedIn: false }))
  const view = models.modelsScreenView(state)
  assert.equal(view.alignment.status, 'signed-out')
  assert.equal(view.alignment.statusKey, 'models.managedKeySignedOut')
  assert.equal(view.alignment.isAligning, false)
  assert.equal(view.alignment.canRetry, false)
  assert.equal(view.alignment.tailText, null, '未登录不可能有尾号')
  assert.deepEqual(view.hint, { kind: 'signed-out' })
  assert.equal(state.alignTrigger, 'startup')
})

test('B2 对齐中 → aligning：不可操作（canRetry=false 且 isAligning=true）', () => {
  let state = models.reduceModels(models.createModelsState(), startup())
  let view = models.modelsScreenView(state)
  assert.equal(view.alignment.status, 'aligning')
  assert.equal(view.alignment.statusKey, 'models.managedKeyAligning')
  assert.equal(view.alignment.isAligning, true)
  assert.equal(view.alignment.canRetry, false)

  // 第一次失败仍在自动重试（retrying）→ 界面还是「对齐中」，不提前报错
  state = models.reduceModels(state, { type: 'issue-failed', reason: 'network', nowMs: 2_000 })
  view = models.modelsScreenView(state)
  assert.equal(view.alignment.status, 'aligning')
  assert.equal(view.alignment.canRetry, false, '自动重试期间不许重复点')
})

test('B3 已对齐 → ready：显示尾号 ••••abcd（只在已对齐时才有）', () => {
  let state = models.reduceModels(models.createModelsState(), startup())
  state = models.reduceModels(state, {
    type: 'issue-succeeded',
    keyTail: 'abcd',
    source: 'issued',
    nowMs: 2_000,
  })
  const view = models.modelsScreenView(state)
  assert.equal(view.alignment.status, 'ready')
  assert.equal(view.alignment.statusKey, 'models.managedKeyAligned')
  assert.equal(view.alignment.tailText, '••••abcd', '尾号是唯一允许回显的片段')
  assert.equal(view.alignment.canRetry, false)
  assert.deepEqual(view.hint, { kind: 'aligned', tailText: '••••abcd' })
  // 零明文：投影里除了尾号没有任何 Key 形态的字段
  const serialized = JSON.stringify(view.alignment)
  assert.equal(serialized.includes('sk-'), false)
  assert.equal(/[0-9a-f]{16,}/.test(serialized), false, '投影里不该出现像 Key 的长串')
})

test('B4 失败可重试 → needs-retry：给原因 + canRetry=true；尾号必须消失', () => {
  let state = models.reduceModels(models.createModelsState(), startup())
  // 先对齐成功（有尾号），再被拦 401 → 重新对齐，连着失败两次
  state = models.reduceModels(state, { type: 'issue-succeeded', keyTail: 'abcd', source: 'existing', nowMs: 2_000 })
  state = models.reduceModels(state, {
    type: 'retry-align',
    hasLocalKey: true,
    hasIssuedMarker: true,
    nowMs: 3_000,
  })
  state = models.reduceModels(state, { type: 'issue-failed', reason: 'network', nowMs: 4_000 })
  state = models.reduceModels(state, { type: 'issue-failed', reason: 'server', nowMs: 5_000 })
  const view = models.modelsScreenView(state)
  assert.equal(view.alignment.status, 'needs-retry')
  assert.equal(view.alignment.statusKey, 'models.managedKeyRetry')
  assert.equal(view.alignment.canRetry, true, '重试按钮只在「自动重试也失败」之后才出现')
  assert.equal(view.alignment.isAligning, false)
  assert.equal(view.alignment.tailText, null, '对齐失败时没有可信尾号，不许沿用旧的')
  assert.ok(view.alignment.reason.length > 0, '失败必须给人话原因，不许静默')
})

test('B5 启动对齐一次；从设置页进入再对齐一次并清掉旧提示', () => {
  let state = models.reduceModels(models.createModelsState(), startup({ hasLocalKey: true, hasIssuedMarker: true }))
  assert.equal(state.alignTrigger, 'startup', '启动触发对齐一次')
  assert.equal(models.modelsScreenView(state).alignment.status, 'ready')

  // 发送被拦：挂上一条提示
  state = models.reduceModels(state, { type: 'notice', notice: 'Key 被服务端拒绝（401）' })
  assert.equal(models.modelsScreenView(state).alignment.notice, 'Key 被服务端拒绝（401）')

  // 从设置页进入：再对齐一次（即使已经是 aligned 也要再对齐）+ 清掉旧提示
  state = models.reduceModels(state, {
    type: 'open-from-settings',
    signedIn: true,
    hasLocalKey: true,
    hasIssuedMarker: true,
    nowMs: 6_000,
  })
  const view = models.modelsScreenView(state)
  assert.equal(state.alignTrigger, 'settings-open-after-block')
  assert.equal(view.alignment.notice, null, '旧提示属于上一次现场，重对齐后必须清掉')
  assert.equal(view.alignment.status, 'aligning', '「再对齐一次」是真的发一次，不是假装')
})

test('B6 旧状态（有 Key 但缺下发标记）按已对齐处理，零网络解开', () => {
  const state = models.reduceModels(
    models.createModelsState(),
    startup({ hasLocalKey: true, hasIssuedMarker: false, localKeyTail: 'wxyz' }),
  )
  const view = models.modelsScreenView(state)
  assert.equal(view.alignment.status, 'ready')
  assert.equal(view.alignment.tailText, '••••wxyz')
})

// ───────────────────────── C. 切源不丢数据 ─────────────────────────

test('C1 切源不丢已填数据：A(第三方)→B(内置)→A，原值还在', () => {
  let state = models.createModelsState()
  state = models.reduceModels(state, openRow('thirdparty'))
  state = models.reduceModels(state, editDraft('thirdparty', { baseUrl: 'https://relay.example.com/v1', model: 'gpt-test' }))
  state = models.reduceModels(state, { type: 'back' })
  state = models.reduceModels(state, openRow('builtin'))
  state = models.reduceModels(state, { type: 'back' })
  state = models.reduceModels(state, openRow('thirdparty'))
  const draft = models.modelsScreenView(state).subPage.draft
  assert.equal(draft.baseUrl, 'https://relay.example.com/v1')
  assert.equal(draft.model, 'gpt-test')
})

test('C2 各行的草稿互不影响（第三方的值不会跑到官方行）', () => {
  let state = models.createModelsState()
  state = models.reduceModels(state, openRow('thirdparty'))
  state = models.reduceModels(state, editDraft('thirdparty', { baseUrl: 'https://relay.example.com/v1' }))
  state = models.reduceModels(state, openRow('deepseek-official'))
  const official = models.modelsScreenView(state).subPage.draft
  assert.equal(official.baseUrl, '', '换一行就该是那一行自己的草稿')
  // 列表上「已配置」小标仍标在第三方行
  const rows = models.modelsScreenView(state).rows
  assert.equal(rows.find((row) => row.id === 'thirdparty').hasDraft, true)
  assert.equal(rows.find((row) => row.id === 'deepseek-official').hasDraft, false)
})

// ───────────────────────── D. 协议自动适配 ─────────────────────────

test('D1 界面上没有「请选择协议」：showSelector 恒 false，只显示结论', () => {
  const state = models.reduceModels(models.createModelsState(), openRow('thirdparty'))
  const view = models.modelsScreenView(state)
  assert.equal(view.protocol.showSelector, false, '二选一控件必须取消，用户不该被问这个')
  assert.equal(view.protocol.protocol, 'openai-compatible', '空地址兜底 OpenAI 兼容')
  assert.equal(view.protocol.labelKey, 'models.protocolDetectedOpenai')
  assert.match(sourceOf(MODELS_SCREEN), /MODELS_IDS\.protocolLine/, '结论行必须渲染')
  assert.doesNotMatch(
    codeOf(sourceOf(MODELS_SCREEN)),
    /<Switch|<Picker|RadioGroup|SegmentedControl|protocolSelector/,
    '渲染层不许出现协议选择控件',
  )
})

test('D2 结论文案映射：OpenAI 兼容 / Anthropic 兼容', () => {
  assert.equal(models.protocolLabelKeyOf('openai-compatible'), 'models.protocolDetectedOpenai')
  assert.equal(models.protocolLabelKeyOf('anthropic'), 'models.protocolDetectedAnthropic')
  // 五档判据（顺序不可换）：主机 anthropic > 模型 claude* > 缓存 > 既有配置 > 兜底
  const fx = fragment.zh
  for (const key of ['models.protocolDetectedOpenai', 'models.protocolDetectedAnthropic']) {
    assert.equal(typeof fx[key], 'string')
    assert.ok(fx[key].length > 0)
  }
})

test('D3 本地同步判定：地址/模型一改，结论立即跟着变（零网络零等待）', () => {
  let state = models.createModelsState()
  state = models.reduceModels(state, openRow('thirdparty'))
  state = models.reduceModels(state, editDraft('thirdparty', { model: 'claude-test-model' }))
  let view = models.modelsScreenView(state)
  assert.equal(view.protocol.protocol, 'anthropic')
  assert.equal(view.protocol.tier, 'model-prefix')

  state = models.reduceModels(state, editDraft('thirdparty', { model: 'gpt-test', baseUrl: 'https://anthropic.example.com/v1' }))
  view = models.modelsScreenView(state)
  assert.equal(view.protocol.protocol, 'anthropic')
  assert.equal(view.protocol.tier, 'host-marker', '主机标记优先于模型名')

  // 反向代理路径里带 anthropic 不算证据（只看主机）
  state = models.reduceModels(state, editDraft('thirdparty', { baseUrl: 'https://relay.example.com/anthropic/v1', model: 'gpt-test' }))
  assert.equal(models.modelsScreenView(state).protocol.protocol, 'openai-compatible')
})

test('D4 探测策略：只有停在该子页才探一次（≤3s、同址只探一次），发送链路永不探', () => {
  // 没进子页：不探
  assert.equal(models.probeDecisionOf(models.createModelsState()).kind, 'skip')

  // 进了子页但地址为空：不探
  let state = models.reduceModels(models.createModelsState(), openRow('thirdparty'))
  assert.deepEqual(models.probeDecisionOf(state), { kind: 'skip', reason: 'no-base-url' })

  // 有地址：探一次，预算 3000ms
  state = models.reduceModels(state, editDraft('thirdparty', { baseUrl: 'https://relay.example.com/v1' }))
  const first = models.probeDecisionOf(state)
  assert.equal(first.kind, 'probe')
  assert.equal(first.timeoutMs, 3000)

  // 探过之后同址不再探
  state = models.reduceModels(state, { type: 'probe-started' })
  assert.deepEqual(models.probeDecisionOf(state), { kind: 'skip', reason: 'already-probed' })
  assert.equal(models.modelsScreenView(state).protocol.probeHintKey, 'models.protocolProbing', '探测中给轻提示')
})

test('D5 探测失败静默：不改配置、不落缓存、不留提示', () => {
  let state = models.reduceModels(models.createModelsState(), openRow('thirdparty'))
  state = models.reduceModels(state, editDraft('thirdparty', { baseUrl: 'https://relay.example.com/v1', model: 'gpt-test' }))
  const before = models.modelsScreenView(state).protocol.protocol
  state = models.reduceModels(state, { type: 'probe-started' })
  state = models.reduceModels(state, { type: 'probe-finished', protocol: null })
  const view = models.modelsScreenView(state)
  assert.equal(view.protocol.probe.phase, 'failed')
  assert.equal(view.protocol.protocol, before, '探测失败不许改配置')
  assert.equal(view.hint, null, '失败静默：不弹错')
  assert.equal(view.protocol.probeHintKey, null)
})

test('D6 协议变化把已填的地址/模型搬进目标槽位，界面上不凭空消失', () => {
  let state = models.reduceModels(models.createModelsState(), openRow('thirdparty'))
  state = models.reduceModels(state, editDraft('thirdparty', { baseUrl: 'https://relay.example.com/v1', model: 'gpt-test' }))
  state = models.reduceModels(state, { type: 'probe-started' })
  state = models.reduceModels(state, { type: 'probe-finished', protocol: 'anthropic' })
  const view = models.modelsScreenView(state)
  assert.equal(view.protocol.protocol, 'anthropic')
  assert.equal(view.subPage.draft.baseUrl, 'https://relay.example.com/v1', '地址必须跟着搬过去')
  assert.equal(view.subPage.draft.model, 'gpt-test', '模型必须跟着搬过去')
  assert.deepEqual(view.hint, { kind: 'protocol-changed', protocol: 'anthropic' })
})

// ───────────────────────── E. 钱包与自动兑现 ─────────────────────────

const loaded = (overrides = {}) => ({
  type: 'loaded',
  balanceYuan: 0,
  balanceUpdatedAtMs: null,
  cardRaw: '6222020200003456',
  alreadyRedeemedOrderIds: [],
  orders: [],
  ...overrides,
})

const planEvent = (order) => ({ type: 'redeem-plan', latestPendingOrder: order })
const paidOrder = { orderId: 'ord-1', status: 'paid', amountYuan: 12.5 }

test('E1 金额：单位元、一位小数、大额千分位', () => {
  assert.equal(wallet.formatYuan(12.5), '12.5')
  assert.equal(wallet.formatYuan(0), '0.0', '零也要一位小数')
  assert.equal(wallet.formatYuan(1234.56), '1,234.6', '四舍五入到一位小数 + 千分位')
  assert.equal(wallet.formatYuan(1234567.89), '1,234,567.9')
  assert.equal(wallet.formatYuan(-1234.56), '-1,234.6')
  assert.equal(wallet.formatYuan(Number.NaN), '0.0', '非法输入不许变成 NaN 文案')
  assert.equal(wallet.formatYuanWithSymbol(12.5), '¥12.5')
  // 余额卡：金额 + 单位 + 两个入口
  const card = wallet.balanceCardOf(wallet.createWalletState({ balanceYuan: 1234.56 }))
  assert.equal(card.amountText, '¥1,234.6')
  assert.equal(card.unitKey, 'wallet.unitYuan')
  assert.equal(card.rechargeKey, 'wallet.recharge')
  assert.equal(card.transactionsKey, 'wallet.transactions')
})

test('E2 兑现成功 → 已到账 ¥X 轻提示，余额与去重集合一起前进', () => {
  let state = wallet.reduceWallet(wallet.createWalletState(), loaded({ balanceYuan: 100 }))
  state = wallet.reduceWallet(state, planEvent(paidOrder))
  assert.equal(state.redeem.kind, 'crediting', '付款回来就自动跑计划，不给用户「开始兑现」按钮')

  state = wallet.reduceWallet(state, { type: 'redeem-outcome', outcome: { kind: 'credited', points: 125 } })
  const view = wallet.walletScreenView(state, (ms) => String(ms))
  assert.equal(view.redeem.kind, 'credited')
  assert.equal(view.redeem.amountText, '¥12.5')
  assert.equal(view.redeem.noticeKey, 'wallet.noticeCredited')
  assert.deepEqual(view.toast, { kind: 'credited', textKey: 'wallet.noticeCredited', amountText: '¥12.5' })
  assert.equal(state.balanceYuan, 112.5, '到账金额来自订单，不是服务端点数回填')
  assert.deepEqual([...state.alreadyRedeemedOrderIds], ['ord-1'])
})

test('E3 处理中 → 「处理中，稍后到账」+ 去兑换，且不自动重试、不改余额', () => {
  let state = wallet.reduceWallet(wallet.createWalletState(), loaded({ balanceYuan: 100 }))
  state = wallet.reduceWallet(state, planEvent(paidOrder))
  state = wallet.reduceWallet(state, { type: 'redeem-outcome', outcome: { kind: 'processing' } })
  const view = wallet.walletScreenView(state, (ms) => String(ms))
  assert.equal(view.redeem.kind, 'processing')
  assert.equal(view.redeem.noticeKey, 'wallet.noticeProcessing')
  assert.equal(view.redeem.manualKey, 'wallet.goRedeem', '必须给出「去兑换」的出路')
  assert.equal(view.redeem.autoRetry, false, '处理中不许自动重试（会重复扣）')
  assert.equal(view.toast, null, '处理中不是「已到账」，不给到账提示')
  assert.equal(state.balanceYuan, 100, '处理中不改余额')
  assert.deepEqual([...state.alreadyRedeemedOrderIds], [], '处理中不改已兑集合')
})

test('E4 失败 → 只给「去兑换」，不自动重试、余额与去重集合都不动', () => {
  let state = wallet.reduceWallet(wallet.createWalletState(), loaded({ balanceYuan: 100 }))
  state = wallet.reduceWallet(state, planEvent(paidOrder))
  state = wallet.reduceWallet(state, {
    type: 'redeem-outcome',
    outcome: { kind: 'failed', reason: 'redeem-rejected' },
  })
  const view = wallet.walletScreenView(state, (ms) => String(ms))
  assert.equal(view.redeem.kind, 'go-manual')
  assert.equal(view.redeem.manualKey, 'wallet.goRedeem')
  assert.equal(view.redeem.autoRetry, false)
  assert.equal(view.redeem.reason, 'failed')
  assert.equal(state.balanceYuan, 100)
  assert.deepEqual([...state.alreadyRedeemedOrderIds], [])
})

test('E5 没有卡密 / 未知状态 → 也给「去兑换」而不是静默', () => {
  let state = wallet.reduceWallet(wallet.createWalletState(), loaded({ cardRaw: null }))
  state = wallet.reduceWallet(state, planEvent(paidOrder))
  assert.equal(state.redeem.kind, 'go-manual')
  assert.equal(state.redeem.reason, 'card-missing')

  let other = wallet.reduceWallet(wallet.createWalletState(), loaded({}))
  other = wallet.reduceWallet(other, planEvent({ orderId: 'ord-2', status: 'weird', amountYuan: 1 }))
  assert.equal(other.redeem.kind, 'go-manual')
  assert.equal(other.redeem.reason, 'unknown-status')
})

test('E6 幂等：同一订单不再入账第二次，也不再给第二次「已到账」提示', () => {
  let state = wallet.reduceWallet(wallet.createWalletState(), loaded({ balanceYuan: 0 }))
  state = wallet.reduceWallet(state, planEvent(paidOrder))
  state = wallet.reduceWallet(state, { type: 'redeem-outcome', outcome: { kind: 'credited', points: 125 } })
  assert.equal(state.balanceYuan, 12.5)

  // 回跳页刷新 / 又拉了一次同一笔订单
  state = wallet.reduceWallet(state, planEvent(paidOrder))
  const view = wallet.walletScreenView(state, (ms) => String(ms))
  assert.equal(view.redeem.kind, 'already-done')
  assert.equal(view.toast, null, '第二次到账提示就是重复入账的界面证据，不许出现')
  assert.equal(state.balanceYuan, 12.5)
})

test('E7 网页回跳：回跳参数只当提示，已兑现的订单只回读余额（不二次扣）', () => {
  let state = wallet.reduceWallet(wallet.createWalletState(), loaded({}))
  state = wallet.reduceWallet(state, {
    type: 'pay-return',
    url: 'https://pay.example.com/return?orderId=ord-9&status=paid&amount=99',
  })
  assert.equal(state.payReturn.kind, 'query-order')
  assert.equal(wallet.shouldAutoRedeemAfterPayReturn(state.payReturn), true)
  // 金额不来自回跳：计划里根本没有金额字段
  assert.equal(Object.hasOwn(state.payReturn, 'amountYuan'), false)

  state = wallet.reduceWallet(state, loaded({ alreadyRedeemedOrderIds: ['ord-9'] }))
  state = wallet.reduceWallet(state, {
    type: 'pay-return',
    url: 'https://pay.example.com/return?orderId=ord-9&status=paid',
  })
  assert.equal(state.payReturn.kind, 'already-settled')
  assert.equal(wallet.shouldAutoRedeemAfterPayReturn(state.payReturn), false, '已兑现只用回读余额')

  state = wallet.reduceWallet(state, { type: 'pay-return', url: 'https://pay.example.com/return?status=paid' })
  assert.equal(state.payReturn.kind, 'manual', '缺订单号交给人，不许猜一个订单')
})

test('E8 卡密脱敏：只有 ****3456 形态，视图里拿不到原文', () => {
  assert.equal(wallet.cardDisplayOf('6222020200003456'), '****3456')
  assert.equal(wallet.cardDisplayOf('6222 0202 0000 3456'), '****3456', '空格/横线要归一')
  assert.equal(wallet.cardDisplayOf('1234'), '****', '太短的卡密连尾号都不给')
  assert.equal(wallet.cardDisplayOf(''), null)
  assert.equal(wallet.cardDisplayOf(null), null)

  let state = wallet.reduceWallet(wallet.createWalletState(), loaded({}))
  const view = wallet.walletScreenView(state, (ms) => String(ms))
  assert.equal(view.cardText, '****3456')
  const serialized = JSON.stringify(view)
  assert.equal(serialized.includes('6222020200003456'), false, '视图里绝不许出现卡密原文')
  assert.match(sourceOf(WALLET_SCREEN), /WALLET_IDS\.cardMasked/, '卡密行必须走遮罩字段')
})

test('E9 订单列表：订单号 / 金额 / 状态 / 时间；已兑现的显示「已到账」', () => {
  const formatTimestamp = (ms) => (ms === null ? '' : `t${ms}`)
  const paid = wallet.orderRowOf(
    { orderId: 'ord-1', status: 'paid', amountYuan: 3, createdAtMs: 1_700_000_000_000 },
    { alreadyRedeemedOrderIds: [], formatTimestamp },
  )
  assert.equal(paid.amountText, '¥3.0')
  assert.equal(paid.statusKey, 'wallet.orderStatusPaid')
  assert.equal(paid.timeText, 't1700000000000')
  assert.equal(paid.redeemed, false)
  assert.equal(paid.badgeKey, null)

  const fulfilled = wallet.orderRowOf(
    { orderId: 'ord-2', status: 'fulfilled', amountYuan: 3, createdAtMs: null },
    { alreadyRedeemedOrderIds: [], formatTimestamp },
  )
  assert.equal(fulfilled.redeemed, true)
  assert.equal(fulfilled.badgeKey, 'wallet.orderRedeemed', '已兑现的显示「已到账」')

  const locallyRedeemed = wallet.orderRowOf(
    { orderId: 'ord-3', status: 'paid', amountYuan: 3, createdAtMs: null },
    { alreadyRedeemedOrderIds: ['ord-3'], formatTimestamp },
  )
  assert.equal(locallyRedeemed.redeemed, true, '本地已兑现也算「已到账」')

  // 空列表给空态（不是一片空白）
  const empty = wallet.walletScreenView(wallet.createWalletState(), formatTimestamp)
  assert.equal(empty.emptyKey, 'wallet.empty')
  assert.equal(empty.orders.length, 0)
})

// ───────────────────────── F. 静态守卫 ─────────────────────────

test('F1 ViewModel 纯性：没有 Date / 定时器 / 随机（时间由事件携带、格式化由调用方注入）', () => {
  const rules = [
    ['Date', /\bDate\b/],
    ['setTimeout', /\bsetTimeout\b/],
    ['setInterval', /\bsetInterval\b/],
    ['Math.random', /\bMath\s*\.\s*random\b/],
    ['performance', /\bperformance\s*\.\s*now\b/],
  ]
  for (const file of [
    'apps/mobile/src/presentation/models/modelsViewModel.ts',
    'apps/mobile/src/presentation/wallet/walletViewModel.ts',
  ]) {
    const source = sourceOf(file)
    assert.doesNotMatch(source, /from 'react-native'/, `${file} 不许 import react-native`)
    for (const [name, pattern] of rules) {
      assert.doesNotMatch(source, pattern, `${file} 里出现了 ${name}`)
    }
  }
})

test('F2 testID：局部表形状合规，且不与 ui-native 的 TEST_IDS 撞号', () => {
  const flatten = (node, out = []) => {
    for (const value of Object.values(node)) {
      if (typeof value === 'string') out.push(value)
      else if (value !== null && typeof value === 'object') flatten(value, out)
    }
    return out
  }
  const known = new Set(flatten(TEST_IDS))
  const local = [...flatten(modelsIds.MODELS_IDS), ...flatten(walletIds.WALLET_IDS)]
  assert.ok(local.length >= 20, `局部 testID 数量偏少（${local.length}）`)
  assert.equal(new Set(local).size, local.length, '局部表内部也不许重复')
  for (const id of local) {
    assert.match(id, TEST_ID_PATTERN, `形状非法：${id}`)
    assert.equal(known.has(id), false, `与管理表撞号：${id}`)
  }
  // 列表项按主键派生，同一个主键必须稳定
  assert.equal(modelsIds.modelsRowId('thirdparty'), 'w8.models.row.thirdparty')
  assert.equal(walletIds.walletOrderRowId('ord 1'), 'w8.wallet.orderRow.ord-1', '非法字符要归一')
  // 渲染层不许内联 testID 字面量
  for (const file of [MODELS_SCREEN, WALLET_SCREEN]) {
    assert.doesNotMatch(sourceOf(file), /testID\s*=\s*["'`]/, `${file} 里出现了内联 testID 字面量`)
  }
})

test('F3 文案：zh / en 键集合逐一齐平，键名统一 models. / wallet. 前缀，且不含任何真实 Key / 卡密样本', () => {
  const zhKeys = Object.keys(fragment.zh).sort()
  const enKeys = Object.keys(fragment.en).sort()
  assert.deepEqual(enKeys, zhKeys, 'zh 有、en 没（或反之）在片段里就是缺文案')
  for (const key of zhKeys) {
    assert.match(key, /^(models|wallet)\./, `键名必须带 models./wallet. 前缀：${key}`)
    assert.ok(fragment.zh[key].trim().length > 0 && fragment.en[key].trim().length > 0, `空文案：${key}`)
    for (const text of [fragment.zh[key], fragment.en[key]]) {
      assert.doesNotMatch(text, /sk-[A-Za-z0-9]{8,}/, `文案里不许出现 Key 样本：${key}`)
      assert.doesNotMatch(text, /\d{12,}/, `文案里不许出现长度的长数字串（像真卡密）：${key}`)
    }
  }
  // 渲染层引用的 key 必须真的在片段里 —— 少一个就是用户看到一串英文 key 名
  const referenced = new Set()
  for (const file of [
    'apps/mobile/src/presentation/models/modelsViewModel.ts',
    MODELS_SCREEN,
    'apps/mobile/src/presentation/wallet/walletViewModel.ts',
    WALLET_SCREEN,
    'apps/mobile/app/(screen)/models.tsx',
    'apps/mobile/app/(screen)/wallet.tsx',
  ]) {
    for (const match of sourceOf(file).matchAll(/'(models\.[a-zA-Z.]+|wallet\.[a-zA-Z.]+)'/g)) {
      referenced.add(match[1])
    }
  }
  assert.ok(referenced.size >= 20, `扫到的 key 太少（${referenced.size}），先确认扫描范围没漏`)
  for (const key of referenced) {
    assert.ok(Object.hasOwn(fragment.zh, key), `界面引用了片段里不存在的 key：${key}`)
  }
})
