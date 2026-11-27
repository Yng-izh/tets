// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W8-03（D03 / D07）：UI 直连平台与 DB 的 3 条豁免清零 + 平台能力端口。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-03-ui-no-infra-platform.test.mjs
//
// 三段断言，缺一段都不算完成：
//   1. 静态：MessageFile / AppUpdateField / FeedbackDialog 不再 import `@capacitor/core` 与 `chat/db.ts`，
//      改调 `services/platform/runtimeInfoPort.ts`；allowlist 里这 3 个文件的条目为 0，
//      且 `ALLOW_MAX['ARCH-UI-NO-INFRA']` 必须等于实际条目数（只能降不能涨，收口目标 0）。
//   2. 负向对照（会把「移除防护后是否变红」演一遍）：
//      · 临时目录里放一个组件直连 `chat/db.ts` → 扫描器必须 exit 1 并报 ARCH-UI-NO-INFRA；
//      · `--allowlist` 传一条未命中的过期条目 → 必须 exit 1；
//      · 反过来，`--allowlist` 传一条真命中的条目 → 必须 exit 0（allowlist 非空时机制仍可用）。
//   3. 端口行为：网页/原生两实现的探测结果、fake 的记录与自相矛盾保护、附件读取端口的
//      注入与失败关闭（读失败必须拒绝，不许吞成「没有原件」）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsResolve, loadTsModule, inlineModule } from '../helpers/dom-env.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const arch = await import(pathToFileURL(path.join(ROOT, 'scripts', 'check-architecture.mjs')).href)
const { main, ALLOWLIST, ALLOW_MAX } = arch

/** 本包负责的 3 个文件：豁免归零的证据就落在这份清单上 */
const OWNED = [
  'src/components/messages/MessageFile.tsx',
  'src/components/settings/AppUpdateField.tsx',
  'src/components/settings/FeedbackDialog.tsx',
]
const UI_RULE = 'ARCH-UI-NO-INFRA'
const UI_ENTRIES = ALLOWLIST.filter((entry) => entry.rule === UI_RULE)

const readSource = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), 'utf8')
/** 只认 import 语句，不认注释里提到的包名（注释里写「不许 import @capacitor/core」是解释，不是违规） */
const importsOf = (source) =>
  [...source.matchAll(/^\s*import\b[^;\n]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])

// ───────────────────────── 1. 静态：组件不再直连平台/DB ─────────────────────────
test('w8-03：三个组件不再直接 import @capacitor/core 或 chat/db.ts', () => {
  for (const file of OWNED) {
    const imports = importsOf(readSource(file))
    assert.ok(
      !imports.includes('@capacitor/core'),
      `${file} 仍直接 import @capacitor/core（应改调 getRuntimeInfo()）`
    )
    assert.ok(
      !imports.some((specifier) => /(^|\/)chat\/db\.js$/.test(specifier)),
      `${file} 仍直接 import chat/db.ts（应改调 getAttachmentReader()）`
    )
    assert.ok(
      imports.some((specifier) => specifier.endsWith('services/platform/runtimeInfoPort.js')),
      `${file} 没有引用平台端口 runtimeInfoPort.js —— 端口没接上就等于豁免只是被删了`
    )
  }
  // 端口实现必须仍然指向真存储：把 loadFile 包一层是迁移，不是把读原件的能力弄丢
  const port = readSource('src/services/platform/runtimeInfoPort.ts')
  assert.match(port, /import \{ loadFile \} from '\.\.\/chat\/db\.js'/, '端口默认实现必须包 chat/db.ts 的 loadFile')
})

test('w8-03：allowlist 里这 3 条已删除，且 ARCH-UI-NO-INFRA 上限不得高于实际条目数', () => {
  for (const file of OWNED) {
    const leftovers = ALLOWLIST.filter((entry) => entry.file === file)
    assert.deepEqual(leftovers, [], `${file} 仍有 allowlist 条目：${JSON.stringify(leftovers)}`)
  }
  // 只能降不能涨：上限必须与实际条目数逐一吻合。W8-02 合并后条目归零，这条断言会强制把上限写成 0
  // （本包单独看是 6：剩下 6 条属于商业化 / API 探测，见 .wp-task.md 的跨包说明）
  assert.equal(
    ALLOW_MAX[UI_RULE],
    UI_ENTRIES.length,
    `${UI_RULE} 上限 ${ALLOW_MAX[UI_RULE]} 与实际条目数 ${UI_ENTRIES.length} 不一致（只允许下调）`
  )
  assert.ok(ALLOW_MAX[UI_RULE] <= 6, `${UI_RULE} 上限 ${ALLOW_MAX[UI_RULE]} 突破了本包删除 3 条后的 6`)
})

test('w8-03：真实仓库跑一次扫描器必须 exit 0', () => {
  const lines = []
  const code = main([], { out: (line) => lines.push(line), err: (line) => lines.push(line) })
  assert.equal(code, 0, `扫描真实仓库应为 0：\n${lines.join('\n')}`)
})

// ───────────────────────── 2. 负向对照（临时目录，不碰工作树） ─────────────────────────
const CLEAN = {
  'src/services/limits.ts': 'export const LIMITS = { a: 1 }\n',
  'src/services/chat/db.ts': 'export const loadFile = async () => undefined\n',
  'src/services/chat/pure/a.ts': "import { LIMITS } from '../../limits.js'\nexport const a = LIMITS.a\n",
  'src/services/chat/pure/b.ts': 'export const b = 1\n',
  'src/services/chat/pure/c.ts': 'export const c = 1\n',
  'src/services/chat/pure/d.ts': 'export const d = 1\n',
  'src/services/chat/pureMessages.ts': 'export const m = 1\n',
  'src/services/chat/pureSessions.ts': 'export const ps = 1\n',
  'src/services/chat/waitHintController.ts': 'export const w = 1\n',
  'src/services/contracts/api.ts': 'export type Api = { id: string }\n',
  'src/services/contracts/chat.ts': "import type { Api } from './api.js'\nexport type Chat = Api\n",
  'src/i18n/index.ts': 'export type K = string\nexport const translate = (k: K) => k\n',
  'src/components/Fine.tsx': "import { LIMITS } from '../services/limits.js'\nexport const Fine = LIMITS.a\n",
}
/** 故意违规：组件直接读 DB —— 与 MessageFile 迁移前一模一样 */
const LEAKY = {
  'src/components/Leaky.tsx': "import { loadFile } from '../services/chat/db.js'\nexport const Leaky = loadFile\n",
}

const fixtures = []
const makeTree = (overrides = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8-03-arch-'))
  fixtures.push(dir)
  for (const [file, text] of Object.entries({ ...CLEAN, ...overrides })) {
    const abs = path.join(dir, file)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text)
  }
  return dir
}
const exec = (args) => {
  const lines = []
  const code = main(args, { out: (line) => lines.push(line), err: (line) => lines.push(line) })
  return { code, out: lines.join('\n') }
}
const allowFile = (dir, entries, caps) => {
  const file = path.join(dir, 'allowlist.json')
  fs.writeFileSync(file, JSON.stringify({ entries, caps }))
  return ['--allowlist', file]
}

test('w8-03 负向对照：组件直连 chat/db.ts 时必须 exit 1 并报 ARCH-UI-NO-INFRA', () => {
  const dir = makeTree(LEAKY)
  const { code, out } = exec(['--root', dir])
  assert.equal(code, 1, `应 exit 1：\n${out}`)
  assert.ok(out.includes(`src/components/Leaky.tsx:1  ${UI_RULE}`), `缺少 ARCH-UI-NO-INFRA 报行：\n${out}`)
})

test('w8-03 负向对照：未命中的过期条目必须 exit 1', () => {
  const dir = makeTree()
  const { code, out } = exec([
    '--root',
    dir,
    ...allowFile(
      dir,
      [
        {
          rule: UI_RULE,
          file: 'src/components/Gone.tsx',
          detail: 'src/services/chat/db.ts',
          max: 1,
          reason: '负向对照：这条没有任何命中（过期条目）',
        },
      ],
      { [UI_RULE]: 1 }
    ),
  ])
  assert.equal(code, 1, `过期条目应 exit 1：\n${out}`)
  assert.ok(out.includes('过期条目'), `缺少「过期条目」提示：\n${out}`)
})

test('w8-03：allowlist 机制在非空时仍然可用（真命中的条目放行后 exit 0）', () => {
  const dir = makeTree(LEAKY)
  const { code, out } = exec([
    '--root',
    dir,
    ...allowFile(
      dir,
      [
        {
          rule: UI_RULE,
          file: 'src/components/Leaky.tsx',
          detail: 'src/services/chat/db.ts',
          max: 1,
          reason: '负向对照的另一面：条目命中时扫描器必须还能放行（将来真需要时不用改机制）',
        },
      ],
      { [UI_RULE]: 1 }
    ),
  ])
  assert.equal(code, 0, `命中条目后应 exit 0：\n${out}`)
})

process.on('exit', () => {
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true })
})

// ───────────────────────── 3. 端口行为 ─────────────────────────
installTsResolve({
  stubs: {
    '@capacitor/core': inlineModule(
      [
        'export const Capacitor = {',
        "  isNativePlatform: () => globalThis.__capNative === true,",
        "  getPlatform: () => globalThis.__capNative === true ? 'android' : 'web',",
        '}',
        'export const registerPlugin = (name) => ({',
        '  name,',
        '  open: async (options) => { globalThis.__capOpened = options },',
        '})',
      ].join('\n')
    ),
    // 存储层替身：只有 id === 'present' 有原件，其余视为「没有原件」（导入的文档附件就是这样）
    '../chat/db.js': inlineModule(
      'export const loadFile = async (id) => (id === "present" ? { id } : undefined)'
    ),
  },
})
const port = await loadTsModule('src/services/platform/runtimeInfoPort.ts')

test('w8-03：网页实现的探测结果是 web / 非原生，且版本号取构建期注入值', () => {
  const web = port.createWebRuntimeInfo({ appVersion: '1.2.3' })
  assert.equal(web.appVersion(), '1.2.3')
  assert.equal(web.platformName(), 'web')
  assert.equal(web.isNative(), false)
  // 没注入版本时给空串（不编一个 0.0.0 给用户看）
  assert.equal(port.createWebRuntimeInfo().appVersion(), port.buildAppVersion())
})

test('w8-03：网页实现打不开链接时报 unavailable，不静默成功', async () => {
  const web = port.createWebRuntimeInfo()
  const original = globalThis.open
  delete globalThis.open
  try {
    await assert.rejects(web.openInAppBrowser('https://example.test/x'), (error) => {
      assert.equal(error.name, 'RuntimeInfoError')
      assert.equal(error.kind, 'unavailable')
      return true
    })
    const opened = []
    globalThis.open = (...args) => opened.push(args)
    await web.openInAppBrowser('https://example.test/y')
    assert.deepEqual(opened, [['https://example.test/y', '_blank', 'noreferrer']])
  } finally {
    if (original === undefined) {
      delete globalThis.open
    } else {
      globalThis.open = original
    }
  }
})

test('w8-03：fake 记录打开的链接，并由平台名推出 isNative（不允许自相矛盾）', async () => {
  const fake = port.createFakeRuntimeInfo({ native: true, appVersion: '9.9.9' })
  assert.equal(fake.isNative(), true)
  assert.equal(fake.platformName(), 'android')
  assert.equal(fake.appVersion(), '9.9.9')
  await fake.openInAppBrowser('https://example.test/manual')
  assert.deepEqual(fake.opened, ['https://example.test/manual'])

  const ios = port.createFakeRuntimeInfo({ platformName: 'ios', native: false })
  assert.equal(ios.isNative(), true, 'ios 平台不可能是「非原生壳」，fake 必须自己纠正')
  await assert.rejects(fake.openInAppBrowser(''), (error) => error.kind === 'unavailable')
})

test('w8-03：按宿主自动选实现，且端口可注入/可恢复（测试换实现不改组件）', () => {
  port.configureRuntimeInfo()
  globalThis.__capNative = false
  assert.equal(port.getRuntimeInfo().isNative(), false)
  assert.equal(port.getRuntimeInfo().platformName(), 'web')

  globalThis.__capNative = true
  port.configureRuntimeInfo()
  assert.equal(port.getRuntimeInfo().isNative(), true)
  assert.equal(port.getRuntimeInfo().platformName(), 'android')

  const injected = port.createFakeRuntimeInfo({ native: false })
  port.configureRuntimeInfo(injected)
  assert.equal(port.getRuntimeInfo(), injected, '注入后组件拿到的必须是注入的那一个')
  port.configureRuntimeInfo()
  globalThis.__capNative = false
})

test('w8-03：原生实现的原生桥调用只经端口（registerPlugin 在端口里调一次）', async () => {
  const native = port.createNativeRuntimeInfo({ appVersion: '1.0.0' })
  await native.openInAppBrowser('https://example.test/apk')
  assert.deepEqual(globalThis.__capOpened, {
    url: 'https://example.test/apk',
    presentationStyle: 'popover',
  })
  await assert.rejects(native.openInAppBrowser(''), (error) => error.kind === 'unavailable')
})

test('w8-03：附件读取端口默认包 chat/db.ts 的 loadFile，可注入，且读失败必须拒绝（不吞成「没有原件」）', async () => {
  port.configureAttachmentReader()
  const reader = port.getAttachmentReader()
  assert.deepEqual(await reader.read('present'), { id: 'present' })
  assert.equal(await reader.read('missing'), undefined, '没有原件是正常状态，返回 undefined')

  const injected = { read: async (id) => ({ id: `fake-${id}` }) }
  port.configureAttachmentReader(injected)
  assert.equal(port.getAttachmentReader(), injected)
  assert.deepEqual(await port.getAttachmentReader().read('x'), { id: 'fake-x' })
  port.configureAttachmentReader()

  const broken = port.createDbAttachmentReader(async () => {
    throw new Error('storage exploded')
  })
  await assert.rejects(broken.read('present'), /storage exploded/)
})
