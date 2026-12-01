// [layer: unit | 依赖: 无（纯函数 + 静态读源码）| 耗时: <1s]
//
// 规格 I：加密不可用时，折叠区里的「立即备份」仍然拒绝，**不降级成明文备份**；
// 主界面的「导出所有聊天记录」是用户自保的明文 ZIP，它不是备份、不产生保护点，两者互不混淆。
//
//   V2-GUARD-1 密钥槽读不出来 / 不存在：立即备份被拒，execute 一次都没调用，文案是「暂停备份」那一句
//   V2-GUARD-2 「暂停备份」句只属于备份 / 恢复场景：导出 / 清理 / 导入各用各的句子，不会把它借走
//   V2-GUARD-3 折叠区的备份入口仍走 runBackupWithFeedback（路由没有绕过拒绝逻辑），自动备份卡的异常态保留
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-page-v2-backup-guard.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const DP = 'apps/mobile/src/presentation/data-protection'
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8')
const feedbackMod = await loadTsModule(`${DP}/backupFeedback.ts`)
const spaceMod = await loadTsModule(`${DP}/backupSpace.ts`)
const cardMod = await loadTsModule(`${DP}/protectionStatusCard.ts`)
const { MESSAGES, IMPORT_MESSAGES, COPY, toUserMessage } = await loadTsModule(`${DP}/userMessages.ts`)

const MB = 1024 * 1024
const allowSpace = spaceMod.planOperationSpace({
  operation: 'backup',
  volume: { mainStoreBytes: 10 * MB, assetBytes: 10 * MB },
  freeBytes: 10_000 * MB,
})
const run = (slot, counter) =>
  feedbackMod.runBackupWithFeedback({
    runtime: { freeBytes: 10_000 * MB, readOnly: false, feature: { backup: async () => ({ ok: true }) } },
    space: allowSpace,
    probeKeySlot: async () => slot,
    execute: async () => {
      counter.calls += 1
      return { ok: true, space: allowSpace, recoveryPointId: 'rp1', generation: 7, sessions: 3, files: 9 }
    },
    now: () => 1_700_000_000_000,
    warn: () => undefined,
  })

test('V2-GUARD-1 加密不可用时「立即备份」仍拒绝：不执行备份、不降级明文，给「暂停备份」那一句', async () => {
  for (const slot of [
    { state: 'unreadable', detail: 'SecureStore 抛 E_KEYSTORE', keyVersion: null },
    { state: 'absent', detail: '槽是空的', keyVersion: null },
  ]) {
    const counter = { calls: 0 }
    const feedback = await run(slot, counter)
    assert.equal(feedback.ok, false, slot.state)
    assert.equal(counter.calls, 0, `${slot.state}：备份执行函数一次都不能被调用（不降级成明文备份）`)
    assert.equal(feedback.text, MESSAGES.cryptoUnavailable)
    assert.match(feedback.text, /不会生成未加密的备份/)
  }
  // 负控：密钥槽正常时同一条链路会执行并成功（证明上面的拒绝来自密钥槽，而不是 harness 坏了）
  const ok = { calls: 0 }
  const feedback = await run({ state: 'established', detail: 'v2', keyVersion: 2 }, ok)
  assert.equal(feedback.ok, true)
  assert.equal(ok.calls, 1)
  assert.equal(feedback.text, COPY.backupDone)
})

test('V2-GUARD-2 「暂停备份」那句只属于备份 / 恢复；导出、清理、导入各用各的句子', () => {
  for (const code of ['crypto-unavailable', 'key-slot-unreadable', 'encryption-unavailable']) {
    assert.equal(toUserMessage(code, 'backup').text, MESSAGES.cryptoUnavailable, `backup/${code}`)
    assert.equal(toUserMessage(code, 'restore').text, MESSAGES.cryptoUnavailable, `restore/${code}`)
    assert.equal(toUserMessage(code, 'import').text, IMPORT_MESSAGES.cannotOpenProtected, `import/${code}`)
    for (const context of ['export', 'storage']) {
      const text = toUserMessage(code, context).text
      assert.notEqual(text, MESSAGES.cryptoUnavailable, `${context}/${code} 不得借用「暂停备份」`)
      assert.equal(text.includes('加密'), false, `${context}/${code}「${text}」`)
    }
  }
  assert.equal(IMPORT_MESSAGES.cannotOpenProtected.includes('备份'), false)
})

test('V2-GUARD-3 折叠区的备份入口仍走 runBackupWithFeedback；密钥槽读不出来时卡片仍是异常态', () => {
  const route = read('apps/mobile/app/(screen)/data-protection.tsx')
  assert.match(route, /runBackupWithFeedback\(\{/)
  assert.match(route, /probeKeySlot: \(\) => probeBackupKeySlot\(/, '备份前探密钥槽')
  assert.match(route, /execute: executeBackupNow/)
  assert.match(route, /encryptionUnreadable: keySlot !== null && keySlot\.state === 'unreadable'/)
  const base = { busy: false, lastBackupAtMs: null, nowMs: 1, failure: null, encryptionUnreadable: true }
  const card = cardMod.buildUserProtectionCard(base)
  assert.equal(card.state, 'error')
  assert.equal(card.subtitle, MESSAGES.cryptoUnavailable)
  // 导出是自保的明文 ZIP，不是备份：不产生保护点
  assert.equal(/features\.dataProtection|\.backup\(/.test(read(`${DP}/useProtectionArchive.ts`)), false)
})
