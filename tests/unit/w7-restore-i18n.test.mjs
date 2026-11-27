// [layer: unit | 依赖: 无（纯 Node；只读源码 + 纯编排模块，无浏览器/IndexedDB） | 耗时: <5s]
//
// W7-5：把 W6-B 的快照恢复 UI 收口到项目既有规范。
//
// 四件事，都能在裸 Node 里断言：
//
//   §1 文案进词表：`RestoreSnapshots.tsx` / `ArchivePassphraseField.tsx` 里**没有**中文硬编码
//      （注释不算），快照 / 口令的 key 在 zh / en 两份词表里成对登记、占位符对齐、非空、
//      en 那份不含中文（否则等于把中文端给英文用户）。
//   §2 失败文案的契约：`restoreEntry` 直接产出**翻译 key**（不是自由文本），
//      key 一定在词表里，`detail` 只作 `{detail}` 参数；渲染后不留 `{...}` 占位符。
//   §3 导入互斥：恢复入口读的是真实忙碌态（store 的 `importingHistory` + 调用方的 `historyBusy`），
//      忙碌时**每一个**入口都关掉，并有一句说明为什么。
//   §4 三条不变式还在（收口不许把「失败关闭」改弱）：`loaded=false` 不显示「暂无快照」、
//      `preview===null` 进不了确认台、`dataState` 只有在有保证时才是 `unchanged`。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w7-restore-i18n.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { placeholders } from '../fixtures/domain05/hooks.mjs'

// 源码内部用 `.js` 说明符指向 `.ts` 文件（NodeNext 约定），裸 Node 得自己换后缀。
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const overridden = specifier.replace(/\.js$/, '.ts')
        return nextResolve(overridden, context)
      }
      throw error
    }
  },
})

const read = (relative) => readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8')

const { zh } = await import('../../src/i18n/zh.ts')
const { en } = await import('../../src/i18n/en.ts')
const { createRestoreEntry } = await import('../../src/components/settings/restoreEntry.ts')

const RESTORE_SOURCE = read('src/components/settings/RestoreSnapshots.tsx')
const PASSPHRASE_SOURCE = read('src/components/settings/ArchivePassphraseField.tsx')
const DIALOG_SOURCE = read('src/components/settings/SettingsDialog.tsx')
const ENTRY_SOURCE = read('src/components/settings/restoreEntry.ts')

/** 去掉块注释与行注释：中文写在注释里是本仓库的常态，判「硬编码文案」时不该算进去。 */
const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')

/** CJK 汉字 / CJK 标点 / 全角符号：任何一项出现在 en 文案或组件代码里都算破例。 */
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/

const keysOf = (table, prefix) => Object.keys(table).filter((key) => key.startsWith(prefix)).sort()

// ───────────────────────────────────────────── §1 文案进词表

const UI_FILES = [
  ['src/components/settings/RestoreSnapshots.tsx', RESTORE_SOURCE],
  ['src/components/settings/ArchivePassphraseField.tsx', PASSPHRASE_SOURCE],
]

for (const [name, source] of UI_FILES) {
  test(`${name}：除注释外没有中文硬编码（文案一律走 t()）`, () => {
    const code = stripComments(source)
    const hit = code.match(CJK)
    assert.equal(
      hit,
      null,
      `${name} 里还有中文硬编码：…${code.slice(Math.max(0, (hit?.index ?? 0) - 40), (hit?.index ?? 0) + 40)}…`
    )
  })
}

test('§1 快照 / 口令的 key：zh 与 en 成对、占位符对齐、非空', () => {
  for (const prefix of ['snapshotRestore', 'historyArchivePassphrase']) {
    const zhKeys = keysOf(zh, prefix)
    const enKeys = keysOf(en, prefix)
    assert.ok(zhKeys.length > 0, `${prefix} 一条 key 都没登记`)
    assert.deepEqual(enKeys, zhKeys, `${prefix} 的 zh / en key 不齐平`)
    for (const key of zhKeys) {
      assert.equal(typeof zh[key], 'string')
      assert.equal(typeof en[key], 'string')
      assert.ok(zh[key].trim().length > 0, `zh.${key} 是空的`)
      assert.ok(en[key].trim().length > 0, `en.${key} 是空的`)
      assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), `${key} 的占位符不一致`)
    }
  }
})

test('§1 en 的快照 / 口令文案里没有中文', () => {
  for (const prefix of ['snapshotRestore', 'historyArchivePassphrase']) {
    for (const key of keysOf(en, prefix)) {
      assert.equal(CJK.test(en[key]), false, `en.${key} 里还有中文：${en[key]}`)
    }
  }
})

test('§1 每条 key 都在 src/** 里被引用（不留孤立 key）', () => {
  const corpus = [RESTORE_SOURCE, PASSPHRASE_SOURCE, DIALOG_SOURCE, ENTRY_SOURCE].join('\n')
  for (const prefix of ['snapshotRestore', 'historyArchivePassphrase']) {
    for (const key of keysOf(zh, prefix)) {
      assert.ok(corpus.includes(`'${key}'`) || corpus.includes(`"${key}"`), `${key} 定义了但没人引用`)
    }
  }
})

test('§1 口令输入的标签 / 提示由调用方经 t() 注入（不再写死在调用点）', () => {
  for (const key of [
    'historyArchivePassphraseImportLabel',
    'historyArchivePassphraseImportHint',
    'historyArchivePassphraseExportLabel',
    'historyArchivePassphraseExportHint',
  ]) {
    assert.ok(DIALOG_SOURCE.includes(`t('${key}')`), `SettingsDialog 没把 ${key} 交给 t()`)
  }
  // 组件本身不含文案：label / hint 都是 props，这一条钉住「它不该长出自己的默认中文」。
  const component = stripComments(PASSPHRASE_SOURCE)
  assert.match(component, /label: string/)
  assert.match(component, /hint: string/)
})

// ───────────────────────────────────────────── §2 失败文案的契约（key，不是自由文本）

const T = 1_760_000_000_000

const row = (over = {}) => ({
  snapshotId: 'gen-3',
  generation: 3,
  createdAt: T,
  operation: 'import-overwrite',
  state: 'committed',
  protected: false,
  sessions: 2,
  files: 1,
  objects: 7,
  missing: 0,
  bytes: 4096,
  valid: true,
  invalidReasons: [],
  ...over,
})

const previewOf = (snapshotId) => ({
  snapshotId,
  counts: { sessions: 2, files: 1, messages: 4, missing: 0 },
  diff: null,
})

/** 假端口：每个动作都能单独失败（与 w6b-restore-entry.test.mjs 同一形状）。 */
const createPort = (over = {}) => ({
  list: async () => {
    if (over.listError) {
      throw over.listError
    }
    return over.rows ?? [row()]
  },
  preview: async (snapshotId) => {
    if (over.previewError) {
      throw over.previewError
    }
    return over.preview ?? previewOf(snapshotId)
  },
  setProtected: async () => {
    if (over.protectError) {
      throw over.protectError
    }
  },
  restore: async () => {
    if (over.restoreThrows) {
      throw over.restoreThrows
    }
    return (
      over.outcome ?? {
        ok: true,
        rollbackPointIds: ['pre-restore-1'],
        restored: { sessions: 2, files: 1, missingFiles: 0 },
      }
    )
  },
})

/** 走到「确认后执行」那一刻的编排（前面几步都成功）。 */
const confirmWith = async (over) => {
  const entry = createRestoreEntry(createPort(over))
  await entry.refresh()
  entry.select('gen-3')
  await entry.preview()
  entry.requestRestore()
  await entry.confirm()
  return entry.getState()
}

/**
 * 与 `src/i18n/index.ts` 的 fill 同一口径：只替换认得出的占位符。
 * `phase` / `rollback` 这两格由 UI 层补（阶段后缀、回滚点整句），这里按最保守的「补空串」渲染 ——
 * 断言的是「UI 补完之后不会再漏 `{...}` 给用户」，而不是替 UI 拼句子。
 */
const render = (table, failure) => {
  const params = { ...failure.params, phase: '', rollback: '' }
  return table[failure.textKey].replace(/\{(\w+)\}/g, (raw, name) =>
    params[name] === undefined ? raw : String(params[name])
  )
}

test('§2 每个失败都带翻译 key，且 key 在 zh / en 里都能查到', async () => {
  const cases = [
    await (async () => {
      const entry = createRestoreEntry(createPort({ listError: new Error('db blocked') }))
      await entry.refresh()
      return entry.getState()
    })(),
    await (async () => {
      const entry = createRestoreEntry(createPort({ previewError: new Error('manifest unreadable') }))
      await entry.refresh()
      entry.select('gen-3')
      await entry.preview()
      return entry.getState()
    })(),
    await (async () => {
      const entry = createRestoreEntry(createPort({ rows: [row({ valid: false, invalidReasons: ['hash'] })] }))
      await entry.refresh()
      entry.select('gen-3')
      return entry.getState()
    })(),
    await (async () => {
      const entry = createRestoreEntry(createPort({ protectError: new Error('readonly catalog') }))
      await entry.refresh()
      await entry.toggleProtected('gen-3')
      return entry.getState()
    })(),
    await confirmWith({ outcome: { ok: false, phase: 'stage', code: 'quota', detail: 'no room', rollbackPointIds: ['rp-9'] } }),
    await confirmWith({ outcome: { ok: false, phase: 'post-commit', code: 'verify', detail: 'mismatch', rollbackPointIds: [] } }),
    await confirmWith({ restoreThrows: new Error('port crashed') }),
  ]
  for (const state of cases) {
    const failure = state.failure
    assert.ok(failure !== null, '这一步本来应该失败')
    assert.equal(typeof failure.textKey, 'string')
    assert.ok(Object.hasOwn(zh, failure.textKey), `zh 里没有 ${failure.textKey}`)
    assert.ok(Object.hasOwn(en, failure.textKey), `en 里没有 ${failure.textKey}`)
    // `detail` 只作参数：文案里必须真有一个 {detail} 接住它，否则用户看不到原因。
    assert.equal(failure.params.detail, failure.detail)
    assert.ok(zh[failure.textKey].includes('{detail}'), `${failure.textKey} 的文案没有 {detail}`)
    // 渲染后不许把占位符漏给用户（缺参数是 #314 那一类病）。
    assert.equal(/\{\w+\}/.test(render(zh, failure)), false, `zh 渲染后还有占位符：${render(zh, failure)}`)
    assert.equal(/\{\w+\}/.test(render(en, failure)), false, `en 渲染后还有占位符：${render(en, failure)}`)
  }
})

test('§2 失败 key 跟着 dataState 走（未改动 / 已提交 / 无法确认 各有各的话）', async () => {
  const unchanged = await confirmWith({
    outcome: { ok: false, phase: 'stage', code: 'quota', detail: 'no room', rollbackPointIds: ['rp-9'] },
  })
  assert.equal(unchanged.failure.dataState, 'unchanged')
  assert.equal(unchanged.failure.textKey, 'snapshotRestoreFailureRestoreUnchanged')
  assert.equal(unchanged.failure.params.rollbackPoints, 'rp-9')

  const changed = await confirmWith({
    outcome: { ok: false, phase: 'post-commit', code: 'verify', detail: 'mismatch', rollbackPointIds: [] },
  })
  assert.equal(changed.failure.dataState, 'changed')
  assert.equal(changed.failure.textKey, 'snapshotRestoreFailureRestoreChanged')

  const unknown = await confirmWith({ restoreThrows: new Error('port crashed') })
  assert.equal(unknown.failure.dataState, 'unknown')
  assert.equal(unknown.failure.textKey, 'snapshotRestoreFailureRestoreUnknown')
})

test('§2 `restoreEntry` 自身不再拼用户文案：失败里没有自由文本字段', () => {
  // `detail` 是端口原文（参数），`textKey` 是 key，`params` 是参数表 —— 除了这三个没有别的文案载体。
  assert.match(ENTRY_SOURCE, /textKey: TranslationKey/)
  assert.match(ENTRY_SOURCE, /params: TranslationParams/)
  assert.equal(/text\s*:\s*`/.test(ENTRY_SOURCE), false, 'restoreEntry 里又出现了拼好的自由文本')
})

// ───────────────────────────────────────────── §3 导入互斥

test('§3 恢复入口接的是真实忙碌态：store 的 importingHistory + 调用方的 historyBusy', () => {
  const code = stripComments(RESTORE_SOURCE)
  // 锁的来源必须是真实状态名，不许自己造一个 importBusy 之类的影子变量。
  assert.match(code, /useChatStore\(\(state\) => state\.importingHistory\)/)
  assert.match(code, /historyBusy\?: boolean/)
  assert.match(code, /const locked = historyBusy \|\| importingHistory/)
  // 锁定后不能只是不响应：所有入口按钮都要真的 disabled，并且有一句说明。
  const blockedButtons = code.match(/disabled=\{blocked/g) ?? []
  assert.equal(blockedButtons.length, 4, `应当有 4 个入口按钮被 blocked 关掉，实际 ${blockedButtons.length}`)
  assert.match(code, /disabled=\{busy \|\| !row\.valid\}/)
  assert.match(code, /busy=\{blocked\}/)
  assert.match(code, /data-testid="restore-locked"/)
  assert.match(code, /t\('snapshotRestoreLocked'\)/)
})

test('§3 设置弹窗把 historyBusy 传下去（不传就等于没接互斥）', () => {
  assert.match(DIALOG_SOURCE, /<RestoreSnapshots historyBusy=\{historyBusy\} \/>/)
  assert.match(DIALOG_SOURCE, /const historyBusy = historyImport\.busy \|\| historyDelete\.busy \|\| replacingHistory/)
  assert.match(DIALOG_SOURCE, /const replacingHistory = useChatStore\(\(state\) => state\.importingHistory\)/)
})

// ───────────────────────────────────────────── §4 三条不变式（收口不许改弱）

test('§4 loaded=false 时不显示「暂无快照」：读列表失败只挂错误', async () => {
  const entry = createRestoreEntry(createPort({ listError: new Error('db blocked') }))
  await entry.refresh()
  const state = entry.getState()
  assert.equal(state.loaded, false)
  assert.deepEqual(state.rows, [])
  assert.equal(state.failure.step, 'list')
  assert.equal(state.failure.dataState, 'unchanged')
  // 界面按 loaded 分流：`暂无快照` 那一条只在 loaded=true 之后才可能命中。
  const code = stripComments(RESTORE_SOURCE)
  assert.match(code, /view === null \|\| !view\.loaded/)
  assert.match(code, /view\.rows\.length === 0/)
})

test('§4 preview===null 进不了确认台（请求无效，也不写数据）', async () => {
  const entry = createRestoreEntry(createPort({ previewError: new Error('manifest unreadable') }))
  await entry.refresh()
  entry.select('gen-3')
  await entry.preview()
  assert.equal(entry.getState().preview, null)
  entry.requestRestore()
  assert.equal(entry.getState().stage, 'idle')
})

test('§4 dataState 只在有保证时才是 unchanged（post-commit / 端口抛错都不许说「未改动」）', async () => {
  const changed = await confirmWith({
    outcome: { ok: false, phase: 'post-commit', code: 'verify', detail: 'mismatch', rollbackPointIds: [] },
  })
  assert.equal(changed.failure.dataState, 'changed')
  const unknown = await confirmWith({ restoreThrows: new Error('port crashed') })
  assert.equal(unknown.failure.dataState, 'unknown')
  for (const phase of ['preview', 'guard', 'stage', 'verify-staged', 'commit']) {
    const state = await confirmWith({
      outcome: { ok: false, phase, code: 'x', detail: 'd', rollbackPointIds: [] },
    })
    assert.equal(state.failure.dataState, 'unchanged', `${phase} 阶段失败应当仍是 unchanged`)
  }
})
