// [layer: unit | 依赖: 无（纯 Node；只调纯函数） | 耗时: <1s]
//
// 「聊天记录与备份」页：错误翻译表（规格 §3）逐行钉住 + §2 导入文案 + 备份结论不泄露原始原因。
//
//   §1 翻译表七行，每行「原始原因 → 用户文案」都有断言，输出不含 §6 禁用词；
//   §2 回滚完成 / 回滚有残留两句话不得混用（互为负向对照）；
//   §3 §2 的导入文案：口令错 / 无法识别 / 已回滚；
//   §4 原始原因绝不进用户文案（喂带技术词的原始原因，输出里一个字都不能出现）；
//   §5 `runBackupWithFeedback`：每个失败分支都过翻译表，`text` 不含原始原因，`raw` 才有；
//   §6 人话时间 / 四态卡片 / 存储卡片。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-page-user-messages.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const DP = 'apps/mobile/src/presentation/data-protection'
const msgMod = await loadTsModule(`${DP}/userMessages.ts`)
const cardMod = await loadTsModule(`${DP}/protectionStatusCard.ts`)
const storageMod = await loadTsModule(`${DP}/storageCardView.ts`)
const spaceMod = await loadTsModule(`${DP}/backupSpace.ts`)
const feedbackMod = await loadTsModule(`${DP}/backupFeedback.ts`)

const { toUserMessage, MESSAGES, IMPORT_MESSAGES, COPY, formatFriendlyTime, joinUserMessage, rawReasonOf } = msgMod
const MB = 1024 * 1024

/** 规格 §6 禁用词（与 FILE-STORAGE-UX-SPEC.md 逐字一致）。 */
const BANNED = [
  'capability', '预检', '迁移完成标记', '创建新库', 'PBKDF2', 'AES', 'GCM', '密钥槽', 'keyVersion', 'kdfVersion',
  '快照代数', '墓碑', '闭包', 'manifest', 'COMMITTED', 'journal', 'scope', 'SQLite', 'CAS', '内容寻址', 'SHA',
  'revision', '原子', '写入私有目录', 'Error', 'guard-failed', 'SnapshotCaptureError', 'BackupCryptoError',
]
const bannedIn = (text) => BANNED.filter((word) => text.includes(word))
const visible = (message) => joinUserMessage(message)

// ───────────────────────────────────────────────────────── §1 规格 §3 七行

test('§3 第 1 行：空间 insufficient →「手机剩余空间不足，至少需要腾出 {X MB} 后再试」', () => {
  const byBlock = toUserMessage({ blockedBy: 'insufficient', shortfallBytes: 18 * MB }, 'backup')
  assert.equal(byBlock.text, '手机剩余空间不足，至少需要腾出 18 MB 后再试')
  // X 来自真实差额，不写死：换一个数字，句子里的数字必须跟着变
  assert.equal(
    toUserMessage({ blockedBy: 'insufficient', shortfallBytes: 256 * MB }).text,
    '手机剩余空间不足，至少需要腾出 256 MB 后再试',
  )
  // 字符串入口（错误码）与 blockedBy 入口同一句话；没有差额时不编数字
  assert.equal(toUserMessage('insufficient').text, '手机剩余空间不足，请先腾出一些空间后再试')
  assert.equal(toUserMessage('space-insufficient').text, MESSAGES.spaceInsufficient(null))
  // 原始原因里带「空间不足」字样也归到这一行
  assert.equal(toUserMessage('空间不足：还差 1234 字节').text, MESSAGES.spaceInsufficient(null))
})

test('§3 第 2 行：空间 unknown →「暂时无法确认剩余空间…」，且与「不足」不是同一句', () => {
  const expected = '暂时无法确认剩余空间，请稍后重试；仍失败请先清理手机存储'
  assert.equal(toUserMessage({ blockedBy: 'unknown' }).text, expected)
  assert.equal(toUserMessage('unknown').text, expected)
  assert.equal(toUserMessage('space-unknown').text, expected)
  assert.notEqual(toUserMessage({ blockedBy: 'unknown' }).text, toUserMessage({ blockedBy: 'insufficient' }).text)
  assert.equal(expected.includes('空间不足'), false, '「无法确认」不许说成「空间不足」')
})

test('§3 第 3 行：crypto-unavailable / 密钥槽不可读 →「加密环境异常，已为你暂停备份…」', () => {
  const expected = '加密环境异常，已为你暂停备份（不会生成未加密的备份）。请重启应用后重试'
  for (const input of [
    'crypto-unavailable',
    'key-slot-unreadable',
    'key-slot-absent',
    'encryption-unavailable',
    '密钥槽不可读',
    { reason: 'SecureStore 读 v2 失败：密钥槽读不出来' },
    { code: 'crypto-unavailable', reason: 'BackupCryptoError: unavailable' },
  ]) {
    assert.equal(toUserMessage(input).text, expected, JSON.stringify(input))
  }
  assert.match(expected, /不会生成未加密的备份/, '必须明说不降级明文')
})

test('§3 第 4 行：恢复 / 导入回滚完成 →「操作未完成，你的聊天记录保持原样，没有受到影响」', () => {
  const expected = '操作未完成，你的聊天记录保持原样，没有受到影响'
  for (const input of ['rolled-back', 'rollback-complete', 'writeback-failed', 'verify-failed', '现场已回滚', '回滚完成']) {
    assert.equal(toUserMessage(input, 'restore').text, expected, input)
  }
})

test('§3 第 5 行：回滚有残留(applying) →「上次操作没有完全结束，应用会在下次启动时自动处理，请先不要卸载应用」', () => {
  const expected = '上次操作没有完全结束，应用会在下次启动时自动处理，请先不要卸载应用'
  for (const input of ['applying', 'rollback-residue', 'residual', '回滚有残留', { code: 'applying', reason: 'apply 阶段中断' }]) {
    assert.equal(toUserMessage(input, 'restore').text, expected, JSON.stringify(input))
  }
})

test('§3 第 6 行：墓碑 / 权限 / scope 类 →「这条记录不属于当前账号，已跳过」', () => {
  const expected = '这条记录不属于当前账号，已跳过'
  for (const input of ['not-owned', '墓碑读不出来', 'tombstone mismatch', '权限不足', 'permission denied', 'scope mismatch: acct-2']) {
    assert.equal(toUserMessage(input).text, expected, input)
  }
})

test('§3 第 7 行：其它未归类 → 兜底句（各动作只换动词）', () => {
  const fallback = '备份暂时没有成功。请重试；仍失败请在下方复制诊断信息反馈给我们'
  assert.equal(MESSAGES.fallback, fallback)
  for (const input of ['totally-new-failure', '某个没见过的原因', {}, null, undefined, '', 42, new Error('boom')]) {
    assert.equal(toUserMessage(input).text, fallback, String(input))
  }
  // 各动作的兜底句都带「重试」与「复制诊断信息」，并且不含技术词
  for (const context of ['restore', 'import', 'export', 'storage']) {
    const text = toUserMessage('totally-new-failure', context).text
    assert.match(text, /请重试；仍失败请在下方复制诊断信息反馈给我们/, context)
    assert.notEqual(text, fallback, `${context} 应换成各自的动词`)
  }
})

test('§3 全表输出：不含任何 §6 禁用词、非空、不含大括号占位符', () => {
  const inputs = [
    { blockedBy: 'insufficient', shortfallBytes: 3 * MB }, { blockedBy: 'insufficient' }, { blockedBy: 'unknown' },
    'crypto-unavailable', 'key-slot-unreadable', 'rolled-back', 'applying', 'not-owned', 'tombstone-unreadable',
    'passphrase-or-tamper', 'passphrase-required', 'unsupported-version', 'not-archive', 'not-zip', 'corrupt-container',
    'empty', 'manifest-not-first', 'truncated', 'path-traversal', 'duplicate-entry', 'too-large', 'hash-mismatch',
    'invalid-input', 'commit-failed', 'read-only', 'empty-export', 'share-unavailable', 'not-confirmed', 'whatever',
  ]
  for (const context of ['backup', 'restore', 'import', 'export', 'storage']) {
    for (const input of inputs) {
      const text = visible(toUserMessage(input, context))
      assert.ok(text.length > 0, `${context}/${JSON.stringify(input)} 不能是空串`)
      assert.deepEqual(bannedIn(text), [], `${context}/${JSON.stringify(input)} →「${text}」含禁用词`)
      assert.equal(/[{}]/.test(text), false, `「${text}」里不能有未填的占位符`)
    }
  }
  // COPY 里的每一句（含函数产出）也不含禁用词
  const samples = []
  for (const value of Object.values(COPY)) {
    samples.push(typeof value === 'function' ? value('测试文件.zip', 3) : value)
  }
  samples.push(COPY.confirmImportBody(2, 5), COPY.importDone(1, 0), COPY.importDone(1, 2), COPY.storageUsed('42 MB'))
  for (const text of samples) {
    assert.deepEqual(bannedIn(String(text)), [], `COPY「${text}」含禁用词`)
  }
})

// ───────────────────────────────────────────────────────── §2 两句话不得混用

test('回滚完成 / 回滚有残留：两句话互斥，任何输入都不会得到对方的那一句', () => {
  const done = MESSAGES.rollbackDone
  const residue = MESSAGES.rollbackResidue
  assert.notEqual(done, residue)
  assert.equal(done.includes('下次启动'), false, '「回滚完成」不许带「下次启动再处理」')
  assert.equal(residue.includes('保持原样'), false, '「有残留」不许说「保持原样」')
  assert.equal(residue.includes('没有受到影响'), false, '「有残留」不许说「没有受到影响」')
  assert.match(residue, /请先不要卸载应用/)

  const rollbackInputs = ['rolled-back', 'rollback-complete', 'commit-failed', 'writeback-failed', 'verify-failed', '已回滚']
  const residueInputs = ['applying', 'rollback-residue', 'residual', '回滚有残留']
  for (const context of ['restore', 'import', 'backup']) {
    for (const input of rollbackInputs) {
      const text = toUserMessage(input, context).text
      assert.notEqual(text, residue, `${context}/${input} 不许得到「残留」那句`)
    }
    for (const input of residueInputs) {
      const text = toUserMessage(input, context).text
      assert.equal(text, residue, `${context}/${input}`)
      assert.notEqual(text, done)
      assert.notEqual(text, IMPORT_MESSAGES.rolledBack)
    }
  }
  // 同时带两种线索时，按「有残留」处理（保守：不能对用户说「没有影响」）
  assert.equal(toUserMessage({ code: 'rolled-back', reason: 'applying 阶段回滚中断，有残留' }, 'restore').text, residue)
})

// ───────────────────────────────────────────────────────── §3 规格 §2 的导入文案

test('§2 导入文案：密码错误 / 无法识别 / 已回滚 / 成功（界面一律叫「密码」，不叫「口令」）', () => {
  assert.equal(toUserMessage('passphrase-or-tamper', 'import').text, '密码不正确，请重试')
  assert.equal(toUserMessage('passphrase-required', 'import').text, '请输入密码')
  assert.equal(IMPORT_MESSAGES.wrongPassphrase.includes('口令'), false)
  const unrecognized = '这个文件无法识别，请确认选择的是鲸落导出的聊天记录文件或 DeepSeek 导出的 ZIP'
  for (const code of [
    'not-archive', 'not-zip', 'corrupt-container', 'empty', 'manifest-not-first', 'truncated',
    'path-traversal', 'duplicate-entry', 'too-large', 'hash-mismatch', 'invalid-input', 'unrecognized',
  ]) {
    assert.equal(toUserMessage(code, 'import').text, unrecognized, code)
  }
  // 导入事务失败（已整体回滚）用 §2 的专句；恢复场景用 §3 的句子
  assert.equal(toUserMessage('commit-failed', 'import').text, '导入未完成，你原来的聊天记录没有受到任何影响，可以重试。')
  assert.equal(toUserMessage('commit-failed', 'restore').text, MESSAGES.rollbackDone)
  // 导入回执如实：全部已存在 / 新增 / 有合并（三种句子互不相同）
  assert.equal(COPY.importDone(0, 0), '这些对话已经在手机里了，没有重复导入')
  assert.equal(COPY.importDone(3, 0), '导入完成，新增 3 个对话')
  assert.equal(COPY.importDone(3, 2), '导入完成，新增 3 个，合并 2 个已有对话')
  assert.equal(COPY.exportDone, '聊天记录文件已生成')
  assert.equal(COPY.backupDone, '备份完成')
  // 带密码的旧文件在本机打不开：导入场景不借用「暂停备份」那一句
  assert.notEqual(toUserMessage('crypto-unavailable', 'import').text, MESSAGES.cryptoUnavailable)
  assert.equal(toUserMessage('crypto-unavailable', 'import').text, IMPORT_MESSAGES.cannotOpenProtected)
})

test('§2 确认弹窗：N、M 来自参数，不写死', () => {
  assert.equal(COPY.confirmImportBody(12, 34), '识别到 12 个对话、34 个附件。导入后将与现有记录合并，不会覆盖当前对话。')
  assert.equal(COPY.confirmImportBody(0, 0), '识别到 0 个对话、0 个附件。导入后将与现有记录合并，不会覆盖当前对话。')
})

// ───────────────────────────────────────────────────────── §4 原始原因不泄露

test('原始原因绝不进用户文案：技术词、错误码、路径、字节数一个字都不能出现在输出里', () => {
  const dirty = [
    'SnapshotCaptureError: guard-failed at /data/user/0/com.jingluo/files/backup/manifest.json',
    'BackupCryptoError: auth-failed PBKDF2 AES-GCM keyVersion=3 SQLite CAS journal COMMITTED',
    { code: 'weird-code-7f3a', reason: 'revision 12 scope acct-9 SHA-256 mismatch 内容寻址 闭包 原子 写入私有目录' },
  ]
  for (const input of dirty) {
    for (const context of ['backup', 'restore', 'import', 'export', 'storage']) {
      const text = visible(toUserMessage(input, context))
      assert.deepEqual(bannedIn(text), [], `${context}「${text}」`)
      for (const leak of ['/data/user', 'manifest.json', 'weird-code-7f3a', 'acct-9', 'revision 12']) {
        assert.equal(text.includes(leak), false, `「${text}」泄露了 ${leak}`)
      }
    }
  }
  // 原始原因要留给诊断区：rawReasonOf 保留全文
  assert.match(rawReasonOf(dirty[0]), /guard-failed/)
  assert.match(rawReasonOf(new TypeError('x')), /TypeError: x/)
  assert.match(rawReasonOf({ code: 'a', reason: 'b' }), /a \| b/)
})

// ───────────────────────────────────────────────────────── §5 备份结论

const okSlot = { state: 'established', detail: 'v2 记录合法', keyVersion: 2 }
const baseRuntime = { freeBytes: 10_000 * MB, readOnly: false, feature: { backup: async () => ({ ok: true }) } }
const allowSpace = spaceMod.planOperationSpace({
  operation: 'backup',
  volume: { mainStoreBytes: 10 * MB, assetBytes: 10 * MB },
  freeBytes: 10_000 * MB,
})

const run = (overrides = {}) =>
  feedbackMod.runBackupWithFeedback({
    runtime: baseRuntime,
    space: allowSpace,
    probeKeySlot: async () => okSlot,
    execute: async () => ({ ok: true, space: allowSpace, recoveryPointId: 'rp1', generation: 7, sessions: 3, files: 9 }),
    now: () => 1_700_000_000_000,
    warn: () => undefined,
    ...overrides,
  })

test('§5 备份成功：text 恰为「备份完成」，带完成时刻', async () => {
  const feedback = await run()
  assert.equal(feedback.ok, true)
  assert.equal(feedback.text, '备份完成')
  assert.equal(feedback.doneAtMs, 1_700_000_000_000)
  assert.equal(feedback.raw, null)
})

test('§5 备份失败：每个分支都是翻译表里的人话，原始原因只在 raw', async () => {
  const slotUnreadable = await run({ probeKeySlot: async () => ({ state: 'unreadable', detail: 'SecureStore.getItemAsync 抛 E_KEYSTORE', keyVersion: null }) })
  assert.equal(slotUnreadable.ok, false)
  assert.equal(slotUnreadable.text, MESSAGES.cryptoUnavailable)
  assert.match(slotUnreadable.raw, /E_KEYSTORE/, '原始原因进 raw（诊断区）')
  assert.equal(slotUnreadable.text.includes('E_KEYSTORE'), false)

  const slotAbsent = await run({ probeKeySlot: async () => ({ state: 'absent', detail: '槽是空的', keyVersion: null }) })
  assert.equal(slotAbsent.text, MESSAGES.cryptoUnavailable)

  // 空间不足：差额来自预算视图（100MB 数据 ×3 份 vs 10MB 可用）
  const tight = spaceMod.planOperationSpace({
    operation: 'backup',
    volume: { mainStoreBytes: 100 * MB, assetBytes: 100 * MB },
    freeBytes: 10 * MB,
  })
  const insufficient = await run({ space: tight })
  assert.equal(insufficient.ok, false)
  assert.match(insufficient.text, /^手机剩余空间不足，至少需要腾出 \d+(\.\d)? (KB|MB|GB) 后再试$/)

  const unknownSpace = spaceMod.planOperationSpace({ operation: 'backup', volume: null, freeBytes: 10_000 * MB })
  const unknown = await run({ space: unknownSpace })
  assert.equal(unknown.text, MESSAGES.spaceUnknown)

  const crypto = await run({
    execute: async () => ({ ok: false, reason: 'backup-failed', space: allowSpace, detailKey: 'x', detailText: 'BackupCryptoError: 加密端口不可用' }),
  })
  assert.equal(crypto.text, MESSAGES.cryptoUnavailable)

  const tombstone = await run({
    execute: async () => ({ ok: false, reason: 'backup-failed', space: allowSpace, detailKey: 'x', detailText: '墓碑读不出来' }),
  })
  // 整个备份被拒（不是「跳过一条记录」），所以走兜底句，不套「已跳过」
  assert.equal(tombstone.text, MESSAGES.fallback)

  const generic = await run({
    execute: async () => ({ ok: false, reason: 'backup-failed', space: allowSpace, detailKey: 'x', detailText: 'SnapshotCaptureError: guard-failed' }),
  })
  assert.equal(generic.text, MESSAGES.fallback)
  assert.match(generic.raw, /guard-failed/)

  const threw = await run({ execute: async () => { throw new Error('socket hang up SQLite busy') } })
  assert.equal(threw.ok, false)
  assert.equal(threw.text, MESSAGES.fallback)
  assert.match(threw.raw, /SQLite busy/)

  const readOnly = await run({ execute: async () => ({ ok: false, reason: 'read-only', space: allowSpace, detailKey: 'x' }) })
  assert.equal(readOnly.text, COPY.safeModeBanner)

  for (const feedback of [slotUnreadable, slotAbsent, insufficient, unknown, crypto, tombstone, generic, threw, readOnly]) {
    assert.deepEqual(bannedIn(feedback.text), [], `「${feedback.text}」`)
    assert.ok(feedback.text.length > 0)
  }
})

// ───────────────────────────────────────────────────────── §6 时间 / 卡片 / 存储

test('§6 人话时间：今天 / 昨天 / 12月3日（跨年带年份），非法值不编', () => {
  const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime()
  const now = at(2026, 12, 20, 18, 5)
  assert.equal(formatFriendlyTime(at(2026, 12, 20, 14, 30), now), '今天 14:30')
  assert.equal(formatFriendlyTime(at(2026, 12, 19, 9, 12), now), '昨天 09:12')
  assert.equal(formatFriendlyTime(at(2026, 12, 3, 8, 0), now), '12月3日')
  assert.equal(formatFriendlyTime(at(2025, 12, 3, 8, 0), now), '2025年12月3日')
  // 跨午夜：23:59 与 00:01 不在同一天
  assert.equal(formatFriendlyTime(at(2026, 12, 19, 23, 59), at(2026, 12, 20, 0, 1)), '昨天 23:59')
  for (const bad of [null, undefined, NaN, -1, Infinity]) {
    assert.equal(formatFriendlyTime(bad, now), '')
  }
})

test('§6 卡片一四态：标题 / 副标题逐字符合规格，优先级 备份中 > 异常 > 正常 > 未备份', () => {
  const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime()
  const now = at(2026, 12, 20, 18, 5)
  const base = { busy: false, lastBackupAtMs: at(2026, 12, 20, 14, 30), nowMs: now, failure: null, encryptionUnreadable: false }

  const ok = cardMod.buildUserProtectionCard(base)
  assert.deepEqual([ok.state, ok.title, ok.subtitle], ['ok', '聊天记录已加密保护', '上次备份：今天 14:30'])

  const none = cardMod.buildUserProtectionCard({ ...base, lastBackupAtMs: null })
  assert.deepEqual([none.state, none.title, none.subtitle], ['none', '尚未备份', '点击下方按钮，立即为聊天记录生成一份本机保护'])

  const busy = cardMod.buildUserProtectionCard({ ...base, busy: true })
  assert.deepEqual([busy.state, busy.title, busy.subtitle], ['busy', '正在备份…', '请稍候，期间可以继续使用'])

  const error = cardMod.buildUserProtectionCard({ ...base, failure: toUserMessage({ blockedBy: 'unknown' }) })
  assert.equal(error.state, 'error')
  assert.equal(error.title, '备份暂时不可用')
  assert.equal(error.subtitle, MESSAGES.spaceUnknown)

  // 密钥槽读不出来也是异常态（拒绝备份，不降级）
  const keyBroken = cardMod.buildUserProtectionCard({ ...base, encryptionUnreadable: true })
  assert.equal(keyBroken.state, 'error')
  assert.equal(keyBroken.subtitle, MESSAGES.cryptoUnavailable)

  // 备份中压过异常；异常压过「正常」
  assert.equal(cardMod.buildUserProtectionCard({ ...base, busy: true, failure: toUserMessage('x') }).state, 'busy')
  assert.equal(cardMod.buildUserProtectionCard({ ...base, failure: toUserMessage('x') }).state, 'error')
  for (const card of [ok, none, busy, error, keyBroken]) {
    assert.deepEqual(bannedIn(`${card.title}${card.subtitle}`), [])
  }
  // 「卸载应用会清除本机数据…」那句已从页面删除（意思并入导出行下的小字）
  assert.equal(COPY.backupFootnote, undefined)
  assert.equal(COPY.exportHint, '换手机或卸载应用前，请先导出。文件没有设置密码，请只发给你信任的人。')
})

test('§6 存储卡片：读失败不显示 0 / 未注入置灰且不编数据 / 去重 >= 1MB 才出现', () => {
  const build = storageMod.buildStorageCardView

  const ready = build({ phase: 'ready', summary: { usedBytes: 42 * MB, dedupeSavedBytes: 18 * MB } }, false)
  assert.equal(ready.usedText, '已使用 42 MB')
  assert.equal(ready.usedValue, '42 MB')
  assert.equal(ready.dedupeText, '已自动合并重复文件，节省 18 MB')
  assert.equal(ready.clearDisabled, false)
  assert.equal(ready.clearLabel, '清理缓存')
  assert.equal(ready.promise, '只清理缓存，不会删除聊天记录和附件')

  // 节省不到 1MB：不出现这一行；刚好 1MB：出现
  assert.equal(build({ phase: 'ready', summary: { usedBytes: 5 * MB, dedupeSavedBytes: MB - 1 } }, false).dedupeText, null)
  assert.notEqual(build({ phase: 'ready', summary: { usedBytes: 5 * MB, dedupeSavedBytes: MB } }, false).dedupeText, null)

  // 读失败：「暂时无法读取占用情况」，且没有任何「已使用 0」
  const unreadable = build({ phase: 'unreadable' }, false)
  assert.equal(unreadable.statusText, '暂时无法读取占用情况')
  assert.equal(unreadable.usedText, null)
  assert.equal(unreadable.usedValue, null)
  assert.equal(unreadable.dedupeText, null)

  // 端口未注入：按钮置灰 + 「暂不可用」，没有任何数字
  const unavailable = build({ phase: 'unavailable' }, false)
  assert.equal(unavailable.clearDisabled, true)
  assert.equal(unavailable.statusText, '暂不可用')
  assert.equal(unavailable.usedText, null)
  assert.equal(unavailable.dedupeText, null)

  // 清理中：按钮置灰
  assert.equal(build({ phase: 'ready', summary: { usedBytes: 1, dedupeSavedBytes: 0 } }, true).clearDisabled, true)

  // 脏读数（NaN / 负数）不得显示成数字
  assert.equal(build({ phase: 'ready', summary: { usedBytes: NaN, dedupeSavedBytes: 0 } }, false).usedText, null)
  assert.equal(build({ phase: 'ready', summary: { usedBytes: -5, dedupeSavedBytes: 0 } }, false).statusText, '暂时无法读取占用情况')

  assert.equal(storageMod.describeClearResult(5 * MB), '已清理 5.0 MB')
  assert.equal(storageMod.describeClearResult(0), '没有需要清理的内容')
  assert.equal(storageMod.describeClearResult(NaN), '没有需要清理的内容')
})
