// [layer: unit | 依赖: 无（纯 Node；只调纯函数，不碰文件系统 / IndexedDB / 压缩库） | 耗时: <1s]
//
// W14-05 子项 B：数据保护页 —— 保护状态卡、空间三级提示、恢复点列表、恢复流程、归档导入六类诊断。
//
// 钉住七件必须成立的事：
//   §1 状态卡四行各自独立：加密 unknown ≠ off、空间未知 ≠ 空间不足；
//   §2 空间分级四档，「无法确认」与「空间不足」**不共用任何一句文案**（错一个字用户就去删文件）；
//   §3 恢复点：读不到目录 ≠ 空列表；`protectIds` 命中的项必须有「受保护，不会被自动清理」；
//   §4 恢复前先安全备份（空库/丢库不挡死恢复，但要写明跳过理由）；
//   §5 恢复后**目标代仍保留**：6 份里只留 3 份时，被用来恢复的那一代不许出现在 remove 里；
//   §6 结果三态：成功 / 部分成功（带缺失明细）/ 失败（带阶段与原因），`ok:true` 但对象缺失不算成功；
//   §7 导入六类错误逐类区分，且越界条目恒不落地（`../evil.json` 永远不会出现在 accepted 里）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w14-05-protection-vm.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const cardMod = await loadTsModule('apps/mobile/src/presentation/data-protection/protectionStatusCard.ts')
const spaceMod = await loadTsModule('apps/mobile/src/presentation/data-protection/backupSpace.ts')
const pointsMod = await loadTsModule('apps/mobile/src/presentation/data-protection/recoveryPointsView.ts')
const restoreMod = await loadTsModule('apps/mobile/src/presentation/data-protection/restoreFlow.ts')
const archiveMod = await loadTsModule('apps/mobile/src/presentation/data-protection/archiveImport.ts')
const i18n = await loadTsModule('src/i18n/fragments/w14-05.ts')

const ZH = i18n.w14_05_zh
const EN = i18n.w14_05_en
const MB = 1024 * 1024

const collectKeys = (value, out = new Set()) => {
  if (typeof value === 'string') {
    if (value.startsWith('settings.') || value.startsWith('protection.')) out.add(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out)
    return out
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectKeys(item, out)
  }
  return out
}

const point = (over) => ({
  id: 'p1',
  generation: 1,
  createdAtMs: 1_000,
  operation: 'manual-backup',
  sessions: 3,
  files: 5,
  missing: 0,
  valid: true,
  invalidReasons: [],
  state: 'committed',
  ...over,
})

test('§1 状态卡：加密 unknown 不算开启；空间未知不算不足', () => {
  const unknown = cardMod.buildProtectionStatusCard({
    encryption: 'unknown',
    lastBackupAtMs: null,
    generation: null,
    points: 0,
    freeBytes: null,
  })
  assert.equal(unknown.encryptionOn, false)
  assert.equal(unknown.encryptionKey, 'protection.card.encryption.unknown')
  assert.notEqual(unknown.encryptionKey, 'protection.card.encryption.off')
  assert.equal(unknown.freeSpaceUnknown, true)
  assert.equal(unknown.freeSpaceKey, 'protection.card.freeSpace.unknown')
  assert.equal(unknown.hasGeneration, false)
  assert.equal(unknown.lastBackupKey, 'protection.card.lastBackup.never')
  // 四行都要在，各有各的 label
  assert.deepEqual(
    unknown.rows.map((row) => row.id),
    ['encryption', 'lastBackup', 'generation', 'freeSpace'],
  )

  const on = cardMod.buildProtectionStatusCard({
    encryption: 'on',
    lastBackupAtMs: 1_700_000_000_000,
    generation: 7,
    points: 4,
    freeBytes: 512 * MB,
    payloadBytes: 20 * MB,
  })
  assert.equal(on.encryptionOn, true)
  assert.equal(on.freeSpaceUnknown, false)
  assert.equal(on.hasGeneration, true)
  assert.equal(on.rows.find((r) => r.id === 'freeSpace').valueText, '512.0 MB')

  const keys = collectKeys(on)
  for (const key of keys) {
    assert.ok(ZH[key] && EN[key], `缺文案：${key}`)
  }
})

test('§2 空间四档：未知大包说"无法确认"，绝不说"空间不足"', () => {
  const sufficient = spaceMod.planBackupSpace({ freeBytes: 2_000 * MB, payloadBytes: 20 * MB })
  assert.equal(sufficient.tier, 'sufficient')
  assert.equal(sufficient.allow, true)

  const low = spaceMod.planBackupSpace({ freeBytes: 21 * MB, payloadBytes: 20 * MB })
  assert.equal(low.tier, 'low-headroom')
  assert.equal(low.allow, true)

  const insufficient = spaceMod.planBackupSpace({ freeBytes: 5 * MB, payloadBytes: 20 * MB })
  assert.equal(insufficient.tier, 'insufficient')
  assert.equal(insufficient.allow, false)
  assert.ok(/空间不足/.test(ZH[insufficient.titleKey]))
  assert.equal(insufficient.titleKey, 'protection.space.insufficient.title')

  // 空间未知 + 大包 → 「无法确认」，不是「不足」
  const unknownLarge = spaceMod.planBackupSpace({ freeBytes: null, payloadBytes: 50 * MB })
  assert.equal(unknownLarge.tier, 'unknown-large')
  assert.equal(unknownLarge.allow, false)
  assert.equal(unknownLarge.conclusive, false)
  assert.notEqual(unknownLarge.titleKey, insufficient.titleKey)
  assert.notEqual(unknownLarge.bodyKey, insufficient.bodyKey)
  assert.ok(/无法确认/.test(ZH[unknownLarge.titleKey]))
  assert.ok(!/空间不足/.test(ZH[unknownLarge.titleKey]))
  assert.ok(!/空间不足/.test(ZH[unknownLarge.bodyKey]))

  // 两组 key 完全不相交
  for (const key of spaceMod.UNKNOWN_SPACE_KEYS) {
    assert.ok(!spaceMod.INSUFFICIENT_KEYS.includes(key))
  }

  // 空间未知 + 小包 → 照常放行，并说明「没给余量但这次很小」
  const unknownSmall = spaceMod.planBackupSpace({ freeBytes: null, payloadBytes: 1 * MB })
  assert.equal(unknownSmall.tier, 'sufficient')
  assert.equal(unknownSmall.allow, true)
  assert.equal(unknownSmall.bodyKey, 'protection.space.unknown.smallAllow')
  assert.ok(/8 MB/.test(ZH[unknownSmall.bodyKey]))

  // 负载大小本身未知 → 也是「无法确认」，不许当成「够」也不许当成「不足」
  const unknownPayload = spaceMod.planBackupSpace({ freeBytes: 100 * MB, payloadBytes: null })
  assert.equal(unknownPayload.tier, 'unknown-large')
  assert.equal(unknownPayload.allow, false)

  for (const key of collectKeys([sufficient, low, insufficient, unknownLarge, unknownSmall, unknownPayload])) {
    assert.ok(ZH[key] && EN[key], `缺文案：${key}`)
  }
})

test('§3 恢复点列表：读不到目录 ≠ 空；受保护项带标记；staging / 校验未过不许恢复', () => {
  const unreadable = pointsMod.buildRecoveryPointList({ points: [], unreadable: true })
  assert.equal(unreadable.status, 'unreadable')
  assert.ok(unreadable.unreadableKey)
  assert.equal(unreadable.emptyKey, null)
  assert.ok(/读不到/.test(ZH[unreadable.unreadableKey]))

  const empty = pointsMod.buildRecoveryPointList({ points: [] })
  assert.equal(empty.status, 'empty')
  assert.ok(empty.emptyKey)
  assert.equal(empty.unreadableKey, null)

  const list = pointsMod.buildRecoveryPointList({
    points: [
      point({ id: 'p1', generation: 1, createdAtMs: 1_000 }),
      point({ id: 'p3', generation: 3, createdAtMs: 3_000, state: 'staging' }),
      point({ id: 'p2', generation: 2, createdAtMs: 2_000, valid: false, invalidReasons: ['checksum-mismatch'] }),
    ],
    protectIds: ['p2'],
    selectedId: 'p1',
  })
  assert.equal(list.status, 'ok')
  // 新 → 旧
  assert.deepEqual(
    list.items.map((item) => item.id),
    ['p3', 'p2', 'p1'],
  )
  const protectedItem = list.items.find((item) => item.id === 'p2')
  assert.equal(protectedItem.protected, true)
  assert.equal(protectedItem.protectKey, 'protection.points.protected')
  assert.ok(/受保护，不会被自动清理/.test(ZH[protectedItem.protectKey]))
  assert.equal(protectedItem.valid, false)
  assert.equal(protectedItem.invalidDetail, 'checksum-mismatch')
  assert.notEqual(protectedItem.restoreBlockedKey, null)

  // 只有校验通过的 committed 代可恢复
  assert.equal(list.items.find((item) => item.id === 'p1').restoreBlockedKey, null)
  assert.equal(list.usableCount, 1)
  assert.equal(list.items.find((item) => item.id === 'p1').selected, true)

  // 未保护项要如实说"会被保留策略淘汰"
  assert.equal(list.items.find((item) => item.id === 'p1').protectKey, 'protection.points.notProtected')

  for (const key of collectKeys(list)) {
    assert.ok(ZH[key] && EN[key], `缺文案：${key}`)
  }
})

test('§4 恢复前先安全备份；空库 / 丢库不挡死恢复但要写明跳过理由', () => {
  const points = [point({ id: 'p1' })]

  const needed = restoreMod.planRestore({
    points,
    targetId: 'p1',
    capturableObjects: 12,
    datastoreReadable: true,
  })
  assert.equal(needed.ok, true)
  assert.equal(needed.safetyBackup.required, true)
  assert.equal(needed.safetyBackup.reason, 'capture-needed')
  assert.equal(needed.safetyBackup.labelKey, 'protection.restore.safetyNotice')
  // 四步：确认 → 安全备份 → 执行 → 回读校验
  assert.deepEqual(
    needed.steps.map((step) => step.id),
    ['confirm', 'safetyBackup', 'apply', 'verify'],
  )

  const emptyDb = restoreMod.planRestore({ points, targetId: 'p1', capturableObjects: 0, datastoreReadable: true })
  assert.equal(emptyDb.ok, true)
  assert.equal(emptyDb.safetyBackup.required, false)
  assert.equal(emptyDb.safetyBackup.reason, 'datastore-empty')
  assert.ok(ZH[emptyDb.safetyBackup.labelKey])

  const lostDb = restoreMod.planRestore({ points, targetId: 'p1', capturableObjects: 9, datastoreReadable: false })
  assert.equal(lostDb.ok, true)
  assert.equal(lostDb.safetyBackup.reason, 'datastore-unreadable')
  assert.ok(ZH[lostDb.safetyBackup.labelKey])

  // 目标不存在 / 不可用 → 拒绝，而不是"尽量恢复"
  const missing = restoreMod.planRestore({ points, targetId: 'nope', capturableObjects: 1, datastoreReadable: true })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'not-found')
  const staging = restoreMod.planRestore({
    points: [point({ id: 'p1', state: 'staging' })],
    targetId: 'p1',
    capturableObjects: 1,
    datastoreReadable: true,
  })
  assert.equal(staging.ok, false)
  assert.equal(staging.code, 'not-usable')

  for (const key of collectKeys([needed, emptyDb, lostDb, missing, staging])) {
    assert.ok(ZH[key] && EN[key], `缺文案：${key}`)
  }
})

test('§5 恢复后目标代仍保留：6 份只留 3 份，被恢复的那一代不许被清掉', () => {
  const points = [1, 2, 3, 4, 5, 6].map((n) =>
    point({ id: `p${n}`, generation: n, createdAtMs: n * 1_000, sessions: n, files: n }),
  )
  // 目标是最旧的一代：没有保护就一定被淘汰，所以这条断言能证明保护真的生效
  const plan = restoreMod.planRestore({
    points,
    targetId: 'p1',
    capturableObjects: 4,
    datastoreReadable: true,
  })
  assert.equal(plan.ok, true)
  assert.ok(plan.retention.remove.length > 0, '6 份只留 3 份，应当有被淘汰的')
  assert.equal(plan.retention.keep.includes('p1'), true)
  assert.equal(plan.retention.remove.includes('p1'), false)
  assert.equal(plan.targetRetained, true)
  assert.deepEqual(plan.protectIds, ['p1'])

  // 之前恢复过的一代也要继续保住（否则连续恢复两次会把第一次的目标清掉）
  const chained = restoreMod.planRestore({
    points,
    targetId: 'p2',
    capturableObjects: 4,
    datastoreReadable: true,
    previouslyProtected: ['p1', 'p2'],
  })
  assert.equal(chained.ok, true)
  assert.deepEqual(chained.protectIds, ['p1', 'p2'])
  assert.equal(chained.retention.keep.includes('p1'), true)
  assert.equal(chained.retention.keep.includes('p2'), true)
})

test('§6 结果三态：成功 / 部分成功带明细 / 失败带阶段与原因', () => {
  const success = restoreMod.buildRestoreResult(
    { ok: true, restored: { sessions: 3, files: 5, missingFiles: 0 }, rollbackPointIds: ['safety1'] },
    { targetRetained: true },
  )
  assert.equal(success.status, 'success')
  assert.equal(success.missing, 0)
  assert.equal(success.detailText, null)
  assert.equal(success.targetKept, true)

  // ok:true 但对象缺失 → 部分成功，不是成功
  const partial = restoreMod.buildRestoreResult(
    { ok: true, restored: { sessions: 3, files: 4, missingFiles: 2 }, rollbackPointIds: [] },
    { targetRetained: true },
  )
  assert.equal(partial.status, 'partial')
  assert.equal(partial.missing, 2)
  assert.equal(partial.detailText, '2')
  assert.ok(ZH[partial.detailLabelKey])
  assert.notEqual(partial.status, 'success')

  const failed = restoreMod.buildRestoreResult(
    { ok: false, reason: 'checksum-mismatch', phase: 'verify', code: 'E_CHECKSUM', detail: '第 3 个对象校验失败' },
    { targetRetained: true },
  )
  assert.equal(failed.status, 'failed')
  assert.equal(failed.detailText, 'verify/E_CHECKSUM: 第 3 个对象校验失败')
  assert.equal(failed.sessions, null)

  for (const key of collectKeys([success, partial, failed])) {
    assert.ok(ZH[key] && EN[key], `缺文案：${key}`)
  }
})

test('§7 导入六类错误逐类区分', () => {
  const ok = archiveMod.inspectArchiveImport({
    looksLikeZip: true,
    entries: [{ name: 'manifest.json' }, { name: 'main.bin' }],
    declaredCount: 2,
  })
  assert.equal(ok.ok, true)
  assert.deepEqual([...ok.accepted], ['manifest.json', 'main.bin'])

  const cases = [
    ['not-zip', { looksLikeZip: false, entries: [{ name: 'manifest.json' }] }],
    ['empty', { looksLikeZip: true, entries: [] }],
    ['manifest-not-first', { looksLikeZip: true, entries: [{ name: 'main.bin' }, { name: 'manifest.json' }] }],
    ['truncated', { looksLikeZip: true, entries: [{ name: 'manifest.json' }, { name: 'main.bin' }], declaredCount: 5 }],
    ['path-traversal', { looksLikeZip: true, entries: [{ name: 'manifest.json' }, { name: '../evil.json' }] }],
    [
      'duplicate-entry',
      { looksLikeZip: true, entries: [{ name: 'manifest.json' }, { name: 'main.bin' }, { name: 'MAIN.bin' }] },
    ],
  ]

  const seen = new Set()
  for (const [code, input] of cases) {
    const result = archiveMod.inspectArchiveImport(input)
    assert.equal(result.ok, false, `${code} 不该通过`)
    assert.equal(result.code, code)
    assert.ok(ZH[result.titleKey], `zh 缺文案：${result.titleKey}`)
    assert.ok(ZH[result.hintKey], `zh 缺提示：${result.hintKey}`)
    assert.ok(EN[result.titleKey] && EN[result.hintKey])
    // 六类必须互不相同（合并成一句"导入失败"就失去诊断意义）
    assert.ok(!seen.has(result.titleKey), `${code} 与其它错误共用文案`)
    seen.add(result.titleKey)
    // 失败时一个条目都不许落地
    assert.deepEqual([...result.accepted], [])
  }
  assert.equal(seen.size, 6)
  assert.deepEqual([...archiveMod.ARCHIVE_IMPORT_ERROR_CODES].sort(), cases.map(([code]) => code).sort())

  // 路径穿越：无论出现在哪一位，整包拒绝，且 `../evil.json` 永不成为可写路径
  const traversal = archiveMod.inspectArchiveImport({
    looksLikeZip: true,
    entries: [{ name: 'manifest.json' }, { name: 'a/b.json' }, { name: '../../evil.json' }],
  })
  assert.equal(traversal.code, 'path-traversal')
  assert.equal(traversal.accepted.includes('../evil.json'), false)
  assert.equal(traversal.accepted.includes('../../evil.json'), false)
  assert.deepEqual(
    traversal.rejected.map((entry) => entry.name),
    ['../../evil.json'],
  )

  // 越界判定的边界：绝对路径 / 盘符 / 反斜杠 / 空段 / 点段 都算，百分号编码不算（不解码）
  for (const bad of ['/etc/passwd', 'C:/x', 'a\\b', 'a//b', 'a/', './a', '../a', 'a/../b', '']) {
    assert.equal(archiveMod.isUnsafeEntryName(bad), true, `应当拒绝：${bad}`)
  }
  for (const good of ['manifest.json', 'a/b.json', '%2e%2e/evil.json', 'backups/main-1.bin']) {
    assert.equal(archiveMod.isUnsafeEntryName(good), false, `不该拒绝：${good}`)
  }
  const encoded = archiveMod.inspectArchiveImport({
    looksLikeZip: true,
    entries: [{ name: 'manifest.json' }, { name: '%2e%2e/evil.json' }],
  })
  assert.equal(encoded.ok, true, '百分号编码只是名字里有百分号（与 FilePort 同口径，不解码）')

  // 导出/导入的加密事实：内核是 PBKDF2 600k + AES-GCM，口令不落盘
  assert.equal(archiveMod.ARCHIVE_CRYPTO_FACTS.iterations, 600_000)
  assert.equal(archiveMod.ARCHIVE_CRYPTO_FACTS.cipher, 'AES-GCM')
  assert.equal(archiveMod.ARCHIVE_CRYPTO_FACTS.passphrasePersisted, false)
})
