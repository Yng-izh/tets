// [layer: unit | 依赖: 无（纯函数 + 中文词典） | 耗时: <2s]
//
// 「复制诊断信息」的文本不许泄漏 i18n key / 裸毫秒时间戳（设备验收 G8 的偏差 1）：
//   · 旧实现把 `row.valueKey` 原样塞进文本：`加密归档: protection.card.encryption.on`、
//     `快照代数: protection.card.generation.value`、`上次备份: 1796053592938`；
//   · 现在文本走与折叠区同一套 `cardRowValueText` / `cardRowDetailText`：人话 + 保留工程原值。
//
// 判定 key 的正则：/\b[a-z]+(\.[a-zA-Z]+){2,}\b/（小写开头、至少三段点分标识）。
// 它会误伤**真实的存储键名**：`jingluo.backup.keyRef.v2` 是密钥槽的 SecureStore 键名，
// 诊断文本里写它是给排查者对照实机用的（它不是 i18n key，也不会被翻译）。
// 处理方式：扫描前把 STORAGE_KEY_WHITELIST 里的**精确字符串**抹掉，再跑正则；
// 白名单只放「确实是存储键名」的条目，新增条目要在这里写明它是什么 —— 不是放宽正则。
// 另外再做一道**词典全量扫描**：词典里的每个 key 都不许作为子串出现在文本里（不依赖正则形状）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-diagnostics-no-keys.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const report = await loadTsModule('apps/mobile/src/presentation/data-protection/diagnosticsReport.ts')
const { buildProtectionStatusCard } = await loadTsModule('apps/mobile/src/presentation/data-protection/protectionStatusCard.ts')
const { w14_05_zh: zh } = await loadTsModule('src/i18n/fragments/w14-05.ts')

const KEY_PATTERN = /\b[a-z]+(\.[a-zA-Z]+){2,}\b/
const KEY_PATTERN_GLOBAL = /\b[a-z]+(\.[a-zA-Z]+){2,}\b/g
/** 真实存储键名（不是 i18n key）。精确匹配、整串抹掉。 */
const STORAGE_KEY_WHITELIST = ['jingluo.backup.keyRef.v2', 'jingluo.backup.keyRef.v1']

const scrub = (text) => STORAGE_KEY_WHITELIST.reduce((acc, name) => acc.split(name).join(''), text)
const keysIn = (text) => scrub(text).match(KEY_PATTERN_GLOBAL) ?? []

/** 与线上一致的翻译口径，但缺 key 直接抛（线上会悄悄变成「内容暂时无法显示」，测试里要红）。 */
const t = (key) => {
  const value = zh[key]
  if (typeof value !== 'string') throw new Error(`词典缺 key：${key}`)
  return value
}

const AT = new Date(2026, 10, 30, 23, 49, 0).getTime()
const LAST = new Date(2026, 10, 30, 23, 46, 32).getTime()
const pad2 = (n) => String(n).padStart(2, '0')
const stamp = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

const SLOT_DETAIL =
  '密钥槽 jingluo.backup.keyRef.v2 读出合法记录：keyVersion=1 / kdfVersion=1 / 记录格式 v2（读口：v2 → v1 回退；jingluo.backup.keyRef.v2=259B）'

const textFor = (facts, pointOverrides = {}) => {
  const card = buildProtectionStatusCard(facts)
  const point = {
    generation: 3,
    operationText: 'backup',
    createdAtMs: LAST,
    sessions: 1,
    objects: 0,
    valid: true,
    ...pointOverrides,
  }
  return report.buildDiagnosticsReport(AT, {
    cardRows: report.diagnosticsCardRows(card.rows, t),
    keySlot: { state: 'established', keyVersion: 1, detail: SLOT_DETAIL },
    space: { tier: 'sufficient', allow: true, freeBytes: 5810499584, payloadBytes: 968, requiredBytes: 2227 },
    points: [report.diagnosticsPointLine(point)],
    storage: ['used=968', 'dedupeSaved=0'],
    archiveMissing: [],
    rawError: null,
    previewDetail: null,
  })
}

const STATES = {
  'on + 2 代 + 有备份': {
    encryption: 'on',
    encryptionDetail: SLOT_DETAIL,
    lastBackupAtMs: LAST,
    generation: 2,
    points: 2,
    freeBytes: 5810499584,
    payloadBytes: 968,
  },
  'off + 无恢复点 + 没备份过': { encryption: 'off', lastBackupAtMs: null, generation: null, points: 0, freeBytes: 5810499584 },
  'absent + 空间未知': { encryption: 'absent', lastBackupAtMs: LAST, generation: 1, points: 1, freeBytes: null },
  'unknown + 全空': { encryption: 'unknown', lastBackupAtMs: null, generation: null, points: 0, freeBytes: null },
}

for (const [name, facts] of Object.entries(STATES)) {
  test(`NO-KEYS | ${name}：诊断文本里没有 i18n key，词典里的 key 也不作为子串出现`, () => {
    const text = textFor(facts)
    assert.deepEqual(keysIn(text), [], `不许出现点分 key：${keysIn(text).join(', ')}\n${text}`)
    for (const key of Object.keys(zh)) {
      assert.ok(!text.includes(key), `词典 key 泄漏进诊断文本：${key}`)
    }
  })
}

test('HUMAN-TEXT | 加密 / 快照代数 / 上次备份：人话 + 保留工程原值', () => {
  const text = textFor(STATES['on + 2 代 + 有备份'])
  assert.match(text, /加密归档: 已开启（PBKDF2 600k \+ AES-GCM）（密钥槽 jingluo\.backup\.keyRef\.v2 读出合法记录/)
  assert.ok(text.includes('快照代数: 第 2 代（共 2 个恢复点）'), text)
  assert.ok(text.includes(`上次备份: ${stamp(LAST)}（原始值 ${String(LAST)}）`), text)
  assert.ok(text.includes('剩余可用空间: '), text)
  assert.ok(!/上次备份: \d{13}\n/.test(text), '时间不许只剩裸毫秒')
})

test('HUMAN-TEXT | 没备份过 / 没恢复点：写人话或破折号，不写 key', () => {
  const text = textFor(STATES['off + 无恢复点 + 没备份过'])
  assert.ok(text.includes('加密归档: 未开启'), text)
  assert.ok(text.includes('上次备份: 还没有备份过'), text)
  assert.ok(text.includes('快照代数: —'), text)
})

test('POINT-LINE | 恢复点行带可读时间与原始毫秒，会话数原样（真实会话数由数据层保证）', () => {
  const text = textFor(STATES['on + 2 代 + 有备份'], { sessions: 1 })
  assert.ok(text.includes(`#3 backup ${stamp(LAST)}（${String(LAST)}） sessions=1 objects=0 valid=true`), text)
})

test('WHITELIST | 真实存储键名 jingluo.backup.keyRef.v2 不算泄漏，但白名单只抹精确串', () => {
  assert.ok(KEY_PATTERN.test('jingluo.backup.keyRef.v2'), '前置：正则确实会命中存储键名（所以才需要白名单）')
  assert.deepEqual(keysIn('密钥槽 jingluo.backup.keyRef.v2=259B'), [])
  assert.deepEqual(keysIn('jingluo.backup.keyRef.v2 / protection.card.encryption.on'), ['protection.card.encryption.on'])
})

// ─────────────────────────────────────────────────────── 证伪：旧实现必须红

test('FALSIFY | 旧实现（valueKey / 毫秒数原样塞进文本）一定被本检查抓到', () => {
  const facts = STATES['on + 2 代 + 有备份']
  const card = buildProtectionStatusCard(facts)
  const legacyRows = card.rows.map((row) => ({
    label: t(row.labelKey),
    value: row.valueText ?? (typeof row.valueMs === 'number' ? String(row.valueMs) : (row.valueKey ?? '—')),
    detail: row.detailText,
  }))
  const legacy = report.buildDiagnosticsReport(AT, {
    cardRows: legacyRows,
    keySlot: null,
    space: { tier: 'sufficient', allow: true, freeBytes: 1, payloadBytes: 1, requiredBytes: 1 },
    points: [],
    storage: [],
    archiveMissing: [],
    rawError: null,
    previewDetail: null,
  })
  assert.ok(legacy.includes('加密归档: protection.card.encryption.on'), '复现设备上看到的原文')
  assert.deepEqual(keysIn(legacy).sort(), ['protection.card.encryption.on', 'protection.card.generation.value'])
  assert.ok(Object.keys(zh).some((key) => legacy.includes(key)), '词典全量扫描同样能抓到')
  assert.ok(/上次备份: \d{13}/.test(legacy), '裸毫秒时间戳也能被抓到')
  // 随手喂一段含 key 的文本：检查本身必须红
  assert.notDeepEqual(keysIn('快照代数: protection.card.generation.value'), [])
})

test('FALSIFY | 缺词典 key 时 t 抛错（线上会静默变成占位文案），不会悄悄通过', () => {
  assert.throws(() => t('protection.card.__not_exist__'), /词典缺 key/)
})
