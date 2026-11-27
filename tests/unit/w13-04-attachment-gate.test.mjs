// [layer: unit | 依赖: 无（纯函数） | 耗时: <1s]
// W13-04 子项 A/B：发送前的上下文注入计划（预算 / 去重 / 解析中）+ 渠道能力闸门 + 缺失附件降级。
//
// 这份用例盯的是三条「静默事故」形态：
//   1. 预算不够时把附件悄悄丢掉（用户以为模型看过那份 PDF）；
//   2. 同一份原件在多轮里被重复注入（预算被同一段文字吃掉两遍）；
//   3. 官方渠道拦住了带文档的草稿，却不给移除出路（发不出去也删不掉）。
// 以及 #955 的反面：一个读不出来的历史附件不得拖死整条消息。
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-04-attachment-gate.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const contextModule = await loadTsModule('src/features/attachments/contextBuilder.ts')
const gateModule = await loadTsModule('src/features/attachments/providerCapabilityGate.ts')

const { buildContextPlan, estimateTokens, renderContextText, truncateToTokens, TRUNCATION_MARKER } = contextModule
const {
  channelKindOf,
  degradeUnavailable,
  gateAttachmentSend,
  removeBlockedAttachments,
  supportsDocumentAttachments,
} = gateModule

const doc = (id, text, extra = {}) => ({
  attachmentId: id,
  name: `${id}.txt`,
  status: 'parsed',
  text,
  ...extra,
})

// ───────────────────────── 子项 A：预算注入 ─────────────────────────

test('CTX-01 | 预算够：全部按全文注入，usedTokens = 各条之和，无提示', () => {
  const plan = buildContextPlan({
    attachments: [doc('a', 'AAAA'), doc('b', 'BBBB')],
    budget: { availableTokens: 100 },
  })
  assert.equal(plan.injected.length, 2)
  assert.deepEqual(
    plan.injected.map((item) => item.kind),
    ['full', 'full']
  )
  assert.equal(plan.usedTokens, plan.injected.reduce((sum, item) => sum + item.tokens, 0))
  assert.equal(plan.truncated, false)
  assert.deepEqual(plan.notices, [])
  assert.deepEqual(plan.dropped, [])
})

test('CTX-02 | 超预算 → 截断**可见**：kind=truncated + omittedChars + 正文带省略标记 + notice', () => {
  const text = 'A'.repeat(400) // 约 100 token
  const plan = buildContextPlan({ attachments: [doc('big', text)], budget: { availableTokens: 20 } })
  assert.equal(plan.injected.length, 1)
  const item = plan.injected[0]
  assert.equal(item.kind, 'truncated')
  assert.ok(item.omittedChars > 0, 'omittedChars 必须 > 0（截断不能是静默的）')
  assert.ok(item.omittedTokens > 0)
  assert.ok(item.tokens <= 20, `实际 ${item.tokens} 不得超过预算 20`)
  assert.ok(item.text.endsWith(TRUNCATION_MARKER), '截断后的正文必须带省略标记')
  assert.ok(item.text.length < text.length)
  assert.equal(plan.truncated, true)
  assert.deepEqual(
    plan.notices.map((notice) => notice.code),
    ['truncated']
  )
  assert.deepEqual(plan.notices[0].attachmentIds, ['big'])
})

test('CTX-03 | 预算被前一份吃光 → 后一份进 dropped（reason=budget-exhausted，带可核对数字）', () => {
  const plan = buildContextPlan({
    attachments: [doc('first', 'A'.repeat(400)), doc('second', 'B'.repeat(400))],
    // 'A'.repeat(400) ≈ 100 token：把预算用完后，第二份连一个 token 都放不下
    budget: { availableTokens: 100 },
  })
  assert.equal(plan.injected.length, 1)
  assert.equal(plan.injected[0].attachmentId, 'first')
  assert.equal(plan.dropped.length, 1)
  assert.equal(plan.dropped[0].attachmentId, 'second')
  assert.equal(plan.dropped[0].reason, 'budget-exhausted')
  assert.ok(/需要 \d+ token/.test(plan.dropped[0].detail))
  assert.deepEqual(
    plan.notices.map((notice) => notice.code),
    ['budget-exhausted']
  )
})

test('CTX-04 | 同一份内容（同 sha256）只注入一次，第二份标 duplicate（顺序即优先级）', () => {
  const plan = buildContextPlan({
    attachments: [
      doc('a', '同样的正文', { sha256: 'deadbeef' }),
      doc('a-copy', '同样的正文', { sha256: 'deadbeef' }),
    ],
    budget: { availableTokens: 100 },
  })
  assert.equal(plan.injected.length, 1)
  assert.equal(plan.injected[0].attachmentId, 'a')
  assert.equal(plan.dropped.length, 1)
  assert.equal(plan.dropped[0].reason, 'duplicate')
  assert.ok(plan.dropped[0].detail.includes('deadbeef'))
})

test('CTX-05 | 没有 sha256 时按 attachmentId 去重（同 id 出现两次也只注入一次）', () => {
  const plan = buildContextPlan({
    attachments: [doc('same', '正文'), doc('same', '正文')],
    budget: { availableTokens: 100 },
  })
  assert.equal(plan.injected.length, 1)
  assert.equal(plan.dropped[0].reason, 'duplicate')
})

test('CTX-06 | 更早轮次已注入 → already-injected（按引用去重，不吃预算）', () => {
  const plan = buildContextPlan({
    attachments: [doc('a', '已经注入过的全文', { alreadyInjected: true })],
    budget: { availableTokens: 100 },
  })
  assert.equal(plan.injected.length, 0)
  assert.equal(plan.dropped[0].reason, 'already-injected')
  assert.equal(plan.usedTokens, 0)
  assert.deepEqual(
    plan.notices.map((notice) => notice.code),
    ['duplicate']
  )
})

test('CTX-07 | 解析中的附件不注入，但进 pending 且有「解析中」提示（不许当它不存在）', () => {
  const plan = buildContextPlan({
    attachments: [{ attachmentId: 'p', name: 'p.pdf', status: 'parsing' }, doc('ok', '正文')],
    budget: { availableTokens: 100 },
  })
  assert.deepEqual(
    plan.pending.map((item) => item.attachmentId),
    ['p']
  )
  assert.equal(plan.injected.length, 1)
  assert.equal(plan.injected[0].attachmentId, 'ok')
  const pendingNotice = plan.notices.find((notice) => notice.code === 'parsing')
  assert.ok(pendingNotice !== undefined)
  assert.deepEqual(pendingNotice.attachmentIds, ['p'])
  assert.ok(pendingNotice.label.includes('解析'))
})

test('CTX-08 | 缺原件 / 解析失败 → dropped(unavailable)，不进上下文也不占预算', () => {
  const plan = buildContextPlan({
    attachments: [
      { attachmentId: 'm', name: 'missing.pdf', status: 'missing-original' },
      { attachmentId: 'f', name: 'broken.docx', status: 'failed' },
    ],
    budget: { availableTokens: 100 },
  })
  assert.equal(plan.injected.length, 0)
  assert.deepEqual(
    plan.dropped.map((item) => item.reason),
    ['unavailable', 'unavailable']
  )
  assert.equal(plan.usedTokens, 0)
  assert.deepEqual(
    plan.notices.map((notice) => notice.code),
    ['unavailable']
  )
})

test('CTX-09 | 空正文 → dropped(empty-text)（注入空串等于没注入，但不能假装没有这个附件）', () => {
  const plan = buildContextPlan({ attachments: [doc('empty', '')], budget: { availableTokens: 100 } })
  assert.equal(plan.injected.length, 0)
  assert.equal(plan.dropped[0].reason, 'empty-text')
})

test('CTX-10 | perAttachmentMaxTokens 生效：总预算充足也按单份上限截断', () => {
  const plan = buildContextPlan({
    attachments: [doc('a', 'A'.repeat(400))],
    budget: { availableTokens: 1000, perAttachmentMaxTokens: 10 },
  })
  assert.equal(plan.injected[0].kind, 'truncated')
  assert.ok(plan.injected[0].tokens <= 10)
})

test('CTX-11 | allowTruncation=false：放不下的整份丢弃（而不是偷偷截断）', () => {
  const plan = buildContextPlan({
    attachments: [doc('a', 'A'.repeat(400))],
    budget: { availableTokens: 10, allowTruncation: false },
  })
  assert.equal(plan.injected.length, 0)
  assert.equal(plan.dropped[0].reason, 'budget-exhausted')
})

test('CTX-12 | 纯函数：同一输入两次产出逐字段相等（可断言、可重放）', () => {
  const input = {
    attachments: [doc('a', 'A'.repeat(50)), { attachmentId: 'b', name: 'b', status: 'parsing' }, doc('c', 'CCCC', { sha256: 'x' })],
    budget: { availableTokens: 30 },
  }
  assert.deepEqual(buildContextPlan(input), buildContextPlan(input))
})

test('CTX-13 | 负数/0 预算不抛错：全部进 budget-exhausted（拒收只会变成崩溃）', () => {
  const plan = buildContextPlan({ attachments: [doc('a', 'AAA')], budget: { availableTokens: -5 } })
  assert.equal(plan.budgetTokens, 0)
  assert.equal(plan.dropped[0].reason, 'budget-exhausted')
})

test('CTX-14 | token 估算口径确定：CJK 1 字 ≈ 1 token，拉丁 4 字 ≈ 1 token', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('中文'), 2)
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('abcde'), 2)
})

test('CTX-15 | 截断按码点切，不劈开代理对（emoji 不会变成孤立代理）', () => {
  const text = '😀😀😀😀'
  const cut = truncateToTokens(text, 2)
  assert.ok(!/[\uD800-\uDBFF]$/.test(cut.text.replace(TRUNCATION_MARKER, '')), '截断结果不得以高位代理结尾')
  assert.ok(cut.omittedChars > 0)
})

test('CTX-16 | renderContextText：每份附件都带文件名，截断的在标题里注明', () => {
  const plan = buildContextPlan({
    attachments: [doc('a', 'AAAA'), doc('b', 'B'.repeat(400))],
    // 预算 10：a 占 1 token，b 只剩 9 → 截断（标题必须注明）
    budget: { availableTokens: 10 },
  })
  const rendered = renderContextText(plan)
  assert.ok(rendered.includes('【附件：a.txt】'))
  assert.ok(rendered.includes('【附件：b.txt，已截断'))
})

// ───────────────────────── 子项 B：渠道能力闸门 ─────────────────────────

test('GATE-01 | 官方渠道 + 文档附件 → blocked(official-no-document-attachment) + recovery=remove', () => {
  const result = gateAttachmentSend({
    providerKind: 'deepseek',
    drafts: [
      { attachmentId: 'doc1', name: '合同.pdf', kind: 'document' },
      { attachmentId: 'img1', name: '图.png', kind: 'image' },
    ],
  })
  assert.equal(result.allowed, false)
  assert.equal(result.blocked.length, 1)
  assert.equal(result.blocked[0].code, 'official-no-document-attachment')
  assert.deepEqual(result.blocked[0].attachmentIds, ['doc1'])
  assert.equal(result.recovery, 'remove')
  assert.deepEqual(result.removableIds, ['doc1'])
  assert.ok(result.blocked[0].label.includes('合同.pdf'), '提示文案必须点名是哪份文件')
})

test('GATE-02 | 官方渠道 + 只有图片 → 放行（官方支持图片，别一刀切）', () => {
  const result = gateAttachmentSend({
    providerKind: 'deepseek',
    drafts: [{ attachmentId: 'img1', name: '图.png', kind: 'image' }],
  })
  assert.equal(result.allowed, true)
  assert.deepEqual(result.blocked, [])
  assert.equal(result.recovery, 'none')
  assert.deepEqual(result.removableIds, [])
})

test('GATE-03 | 第三方 / 内部渠道 + 文档 → 放行', () => {
  for (const providerKind of ['anthropic', 'openai', 'ours']) {
    const result = gateAttachmentSend({ providerKind, drafts: [{ attachmentId: 'd', name: 'a.pdf', kind: 'document' }] })
    assert.equal(result.allowed, true, `${providerKind} 应支持文档附件`)
    assert.equal(result.recovery, 'none')
  }
})

test('GATE-04 | 认不出的渠道 → 失败关闭（按不支持文档拦下），仍给移除出路', () => {
  const result = gateAttachmentSend({
    providerKind: 'some-new-channel',
    drafts: [{ attachmentId: 'd', name: 'a.docx', kind: 'document' }],
  })
  assert.equal(result.allowed, false)
  assert.equal(result.blocked[0].code, 'unknown-channel-no-document-attachment')
  assert.equal(result.recovery, 'remove')
  assert.deepEqual(result.removableIds, ['d'])
})

test('GATE-05 | 残留草稿的出路是**可执行**的：移除闸门点名的附件后重新判定即放行', () => {
  const drafts = [
    { attachmentId: 'd1', name: '旧合同.pdf', kind: 'document' },
    { attachmentId: 'i1', name: '图.png', kind: 'image' },
  ]
  const gate = gateAttachmentSend({ providerKind: 'deepseek', drafts })
  assert.equal(gate.allowed, false)
  const remaining = removeBlockedAttachments(drafts, gate)
  assert.deepEqual(
    remaining.map((draft) => draft.attachmentId),
    ['i1']
  )
  const retry = gateAttachmentSend({ providerKind: 'deepseek', drafts: remaining })
  assert.equal(retry.allowed, true)
  assert.equal(retry.recovery, 'none')
})

test('GATE-06 | #955：附件读不出来**只降级、不拦截**（不得拖死整条消息）', () => {
  const result = gateAttachmentSend({
    providerKind: 'openai',
    drafts: [
      { attachmentId: 'ok', name: 'a.pdf', kind: 'document', readable: true },
      { attachmentId: 'gone', name: 'b.pdf', kind: 'document', readable: false },
    ],
  })
  assert.equal(result.allowed, true, '读不出来的附件不得拦截发送')
  assert.deepEqual(result.blocked, [])
  assert.equal(result.degraded.length, 1)
  assert.equal(result.degraded[0].code, 'attachment-unavailable')
  assert.deepEqual(result.degraded[0].attachmentIds, ['gone'])
})

test('GATE-07 | 官方渠道下「读不出来」也不额外拦：拦截原因只有能力一条', () => {
  const result = gateAttachmentSend({
    providerKind: 'deepseek',
    drafts: [{ attachmentId: 'd', name: 'a.pdf', kind: 'document', readable: false }],
  })
  assert.equal(result.allowed, false)
  assert.deepEqual(
    result.blocked.map((reason) => reason.code),
    ['official-no-document-attachment']
  )
  assert.deepEqual(
    result.degraded.map((reason) => reason.code),
    ['attachment-unavailable']
  )
})

test('GATE-08 | channelKindOf：原始 ProviderKind 与能力档位两种写法都认', () => {
  assert.equal(channelKindOf('deepseek'), 'official')
  assert.equal(channelKindOf('official'), 'official')
  assert.equal(channelKindOf('anthropic'), 'third-party')
  assert.equal(channelKindOf('third-party'), 'third-party')
  assert.equal(channelKindOf('ours'), 'internal')
  assert.equal(channelKindOf('  OPENAI '), 'third-party')
  assert.equal(channelKindOf('unknown-vendor'), 'unknown')
  assert.equal(supportsDocumentAttachments('official'), false)
  assert.equal(supportsDocumentAttachments('internal'), true)
})

test('DEGRADE-01 | 缺失附件降级：正文原样返回、附件标「附件不可用」、其余照常', () => {
  const view = degradeUnavailable({
    text: '这条消息的正文必须照常显示',
    attachments: [
      { attachmentId: 'ok', name: 'a.png' },
      { attachmentId: 'gone', name: 'b.png' },
    ],
    availableIds: ['ok'],
  })
  assert.equal(view.text, '这条消息的正文必须照常显示')
  assert.equal(view.degraded, true)
  assert.deepEqual(view.unavailableIds, ['gone'])
  const gone = view.attachments.find((item) => item.attachmentId === 'gone')
  assert.equal(gone.state, 'unavailable')
  assert.equal(gone.label, 'b.png（附件不可用）')
  const kept = view.attachments.find((item) => item.attachmentId === 'ok')
  assert.equal(kept.state, 'available')
  assert.equal(kept.label, 'a.png')
})

test('DEGRADE-02 | readable=false 也标不可用（不只看 availableIds）', () => {
  const view = degradeUnavailable({
    attachments: [{ attachmentId: 'x', name: 'x.pdf', readable: false }],
    availableIds: ['x'],
  })
  assert.equal(view.attachments[0].state, 'unavailable')
  assert.equal(view.degraded, true)
})

test('DEGRADE-03 | 空名附件有兜底文案；全部可用时 degraded=false', () => {
  const view = degradeUnavailable({
    attachments: [{ attachmentId: 'n', name: '' }],
    availableIds: ['n'],
  })
  assert.equal(view.attachments[0].state, 'available')
  assert.equal(view.attachments[0].label, '未命名附件')
  assert.equal(view.degraded, false)
  assert.deepEqual(view.unavailableIds, [])
  assert.equal(view.text, '')
})
