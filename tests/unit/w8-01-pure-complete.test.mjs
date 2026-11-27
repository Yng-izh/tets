// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W8-01 · 纯内核收口守卫（P2-6 剩余 2/6 + ARCH-PURE-NONDET 最后一条豁免）。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-01-pure-complete.test.mjs
//
// 这个文件守四件事，每件都带一条「移除防护就变红」的对照：
//   [1] 真实仓库里 pure/ + CONFIG.pureFiles 的每个文件逐个零命中 Date / 随机 / 定时器 / eval；
//   [2] allowlist 的 ARCH-PURE-NONDET 条目真的没了、ALLOW_MAX 真的收紧（不是写着「已收口」而条目还在）；
//   [3] 负向对照：往临时树的 pureSessions.ts 塞一处 new Date() / setTimeout，check-architecture 必须 exit 1
//       （--root 指向临时目录，工作树不动）；
//   [4] 注入是**必填**的：少注入日界端口 / 端口对象，纯函数必须抛错 —— 不许按运行时时区静默分组。
// 另外补两条行为断言（端口真的被用、旧入口仍是薄接线），证明「收口」不是把代码搬走就算完。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const arch = await import(pathToFileURL(path.join(ROOT, 'scripts', 'check-architecture.mjs')).href)
const { CONFIG, ALLOWLIST, ALLOW_MAX, main, pureStrictHits, scan } = arch

installTsResolve()

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const DAY = 86_400_000

/** 与 check-architecture 的 pureSegments 同口径：pure/kernel 目录下的任意深度 + CONFIG.pureFiles 显式清单 */
const isPureFile = (rel) =>
  CONFIG.pureFiles.includes(rel) ||
  rel
    .split('/')
    .slice(0, -1)
    .some((segment) => CONFIG.pureDirNames.includes(segment))

/** 进程内跑门禁（沙箱/CI 里不依赖 child_process），返回 exit code 与全部输出 */
const runCheck = (args) => {
  const lines = []
  const code = main(args, { out: (line) => lines.push(line), err: (line) => lines.push(line) })
  return { code, out: lines.join('\n') }
}

// ───────────────────────── [1] 真实仓库纯度 ─────────────────────────
test('[1] 真实仓库：pure/ 与显式纯文件清单逐个零命中（Date / 随机 / 定时器 / eval / 平台全局）', () => {
  const { files } = scan(ROOT)
  const pureFiles = [...files.keys()].filter(isPureFile)
  // 搬家后的两个新模块必须在扫描集合里：否则「零命中」只是没扫到
  for (const rel of [
    'src/services/chat/pure/reply.ts',
    'src/services/chat/pure/autoTitleQueue.ts',
    'src/services/chat/pureSessions.ts',
  ]) {
    assert.ok(pureFiles.includes(rel), `${rel} 应在纯度扫描集合里`)
  }
  for (const rel of pureFiles) {
    const hits = pureStrictHits(files.get(rel).parsed.pureCode)
    assert.deepEqual(
      hits.map((hit) => `${hit.rule} ${hit.name}@${hit.line}`),
      [],
      `${rel} 仍有非纯命中（时钟/随机/定时器必须经注入的 ports）`
    )
  }
  // 闭包里不得再出现 i18n：reply → latestReminder 那条边是本次收口的唯一目的
  for (const rel of ['src/services/chat/pure/reply.ts', 'src/services/chat/pureSessions.ts']) {
    const specs = files.get(rel).parsed.specs.map((spec) => spec.spec)
    for (const spec of specs) {
      assert.ok(!/i18n|latestReminder|store\.js/.test(spec), `${rel} 不得 import '${spec}'`)
    }
  }
})

test('[2] allowlist：ARCH-PURE-NONDET 条目已删，ALLOW_MAX 收紧到只剩 UI 一类', () => {
  assert.deepEqual(
    ALLOWLIST.filter((entry) => entry.rule === 'ARCH-PURE-NONDET'),
    [],
    'pureSessions.ts 的 Date 豁免应随「日界改注入」一起删掉'
  )
  assert.equal(ALLOW_MAX['ARCH-PURE-NONDET'], undefined, '条目删了，上限也必须消失（不留空额度）')
  // 合并后 W8-02/W8-03 又删掉全部 9 条 UI 豁免，上限随之归 0（只减不增）。
  assert.deepEqual(ALLOW_MAX, { 'ARCH-UI-NO-INFRA': 0 })
  // 条目数必须真的降下来：9 条、合计 9 处（只减不增口径）
  assert.equal(ALLOWLIST.length, 0)
  assert.equal(
    ALLOWLIST.reduce((sum, entry) => sum + entry.max, 0),
    0
  )
  const real = runCheck([])
  assert.equal(real.code, 0, real.out)
  assert.match(real.out, /allowlist 放行 0 处/)
  assert.match(real.out, /check:architecture PASS/)
})

// ───────────────────────── [3] 负向对照：变异注入 ─────────────────────────
const TREE = {
  'src/services/chat/pure/a.ts': 'export const a = 1\n',
  'src/services/chat/pure/b.ts': 'export const b = 1\n',
  'src/services/chat/pure/c.ts': 'export const c = 1\n',
  'src/services/chat/pure/d.ts': 'export const d = 1\n',
  'src/services/chat/pureMessages.ts': 'export const m = 1\n',
  'src/services/chat/waitHintController.ts': 'export const w = 1\n',
  'src/utils/format.ts': 'export const monthKey = () => null\n',
  'src/services/chat/types.ts':
    'export type SessionSummary = { id: string; title: string; updatedAt: number }\n',
  'src/services/contracts/api.ts': 'export type Api = { id: string }\n',
  'src/services/contracts/chat.ts': 'export type Chat = Api\n',
}
const SUBJECT = 'src/services/chat/pureSessions.ts'
const fixtures = []

/** 在临时目录里建树：被测文件用**真实源码**，其余用最小桩（守卫要守的是真代码） */
const makeTree = (subjectSource) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8-01-pure-'))
  fixtures.push(dir)
  const files = { ...TREE, [SUBJECT]: subjectSource }
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text)
  }
  return dir
}

process.on('exit', () => {
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true })
})

test('[3] 负向对照：塞回 new Date() / setTimeout 时门禁必须 exit 1（干净树先 exit 0）', () => {
  const realSource = read(SUBJECT)
  const clean = makeTree(realSource)
  const cleanRun = runCheck(['--root', clean])
  assert.equal(cleanRun.code, 0, `真实 pureSessions.ts 本身必须干净：\n${cleanRun.out}`)

  // 变异 1：时钟 —— 就是本条豁免原先放行的那一处写法
  const clock = makeTree(`${realSource}\nconst drift = new Date(0).getTime()\n`)
  const clockRun = runCheck(['--root', clock])
  assert.equal(clockRun.code, 1, `塞了 new Date() 必须红：\n${clockRun.out}`)
  assert.match(clockRun.out, new RegExp(`${SUBJECT}:\\d+  ARCH-PURE-NONDET`))
  assert.match(clockRun.out, /使用 Date/)

  // 变异 2：定时器 —— 证明这条守卫不是只认 Date
  const timer = makeTree(`${realSource}\nconst later = setTimeout(() => 1, 0)\n`)
  const timerRun = runCheck(['--root', timer])
  assert.equal(timerRun.code, 1, `塞了 setTimeout 必须红：\n${timerRun.out}`)
  assert.match(timerRun.out, new RegExp(`${SUBJECT}:\\d+  ARCH-PURE-NONDET`))

  // 变异 3：随机 —— 同一个 (rule,file) 的第二处命中，不能被「一处额度」遮住
  const random = makeTree(`${realSource}\nconst pick = Math.random()\n`)
  const randomRun = runCheck(['--root', random])
  assert.equal(randomRun.code, 1, `塞了 Math.random 必须红：\n${randomRun.out}`)
  assert.match(randomRun.out, /Math\.random/)
})

// ───────────────────────── [4] 注入必填 ─────────────────────────
const { groupSessionsPure } = await loadTsModule('src/services/chat/pureSessions.ts')
const pureReply = await loadTsModule('src/services/chat/pure/reply.ts')

test('[4] 负向对照：不注入日界端口时 groupSessionsPure 必须抛错（不许按运行时时区静默分组）', () => {
  const now = 1_800_000_000_000
  const sessions = [{ id: 'a', title: 'a', updatedAt: now - 3_600_000 }]
  assert.throws(() => groupSessionsPure(sessions, now, (key) => key), TypeError)
})

test('[4b] 不注入端口时 toRequestMessages 必须抛错（不许退回「不归一化」的静默降级）', () => {
  const history = [
    { role: 'user', id: 'u1', content: 'q1', files: [] },
    {
      role: 'assistant',
      id: 'a1',
      status: 'done',
      stopReason: 'end_turn',
      prefix: false,
      blocks: [{ type: 'text', text: 'A1', citations: [] }],
      latestReminder: 'd,w,p,l',
    },
  ]
  const question = { role: 'user', id: 'u2', content: 'q2', files: [] }
  assert.throws(() => pureReply.toRequestMessages(history, question, undefined, false), TypeError)
  // 纯层给的默认端口只有三个：normalizeReminder 必须由装配层补
  assert.deepEqual(Object.keys(pureReply.defaultEffectPorts).sort(), [
    'readRoundAnchor',
    'rememberRoundAnchor',
    'reportTrim',
  ])
})

// ───────────────────────── 行为：注入即替换 ─────────────────────────
test('[5] 日界端口决定分组：同一个会话按注入的 startOfDay 落到不同组', () => {
  const now = 1_800_000_000_000
  const sessions = [{ id: 'a', title: 'a', updatedAt: now - 3_600_000 }]
  const t = (key) => `<${key}>`
  const at = (dayStart) => groupSessionsPure(sessions, now, t, () => dayStart)[0]
  assert.equal(at(now - 3_600_000).key, 'sessionHistoryTimelineLabelToday')
  assert.equal(at(now - 2 * DAY).key, 'sessionHistoryTimelineLabel7days')
  assert.equal(at(now - 10 * DAY).key, 'sessionHistoryTimelineLabel30days')
  // 一个月以前走月份键（不翻译），与搬家前一致
  assert.match(at(now - 40 * DAY).key, /^\d{4}-\d{2}$/)
})

test('[6] 快照归一化端口注入即替换：toRequestMessages 用的是注入的 normalizeReminder', () => {
  const seen = []
  const ports = {
    readRoundAnchor: () => undefined,
    rememberRoundAnchor: () => {},
    reportTrim: () => {},
    // 幂等：真实实现（latestReminder.ts 补第三段空位）也是幂等的，五段原样返回
    normalizeReminder: (reminder) => {
      seen.push(reminder)
      return reminder.includes('<injected>') ? reminder : `${reminder},<injected>`
    },
  }
  const history = [
    { role: 'user', id: 'u1', content: 'q1', files: [] },
    {
      role: 'assistant',
      id: 'a1',
      status: 'done',
      stopReason: 'end_turn',
      prefix: false,
      blocks: [{ type: 'text', text: 'A1', citations: [] }],
      latestReminder: 'd,w,p,l',
    },
  ]
  const question = { role: 'user', id: 'u2', content: 'q2', files: [] }
  const messages = pureReply.toRequestMessages(history, question, undefined, false, 'x,y', { ports })
  // 历史行为：同一条快照会过两次归一化（建 unit 一次、落 messages 时再一次）——
  // 真实实现幂等（五段原样返回）所以无感；这里照实钉住调用序列，防止注入被绕过。
  assert.deepEqual(seen, ['d,w,p,l', 'd,w,p,l,<injected>', 'x,y'], '两处快照都必须过注入的归一化')
  assert.deepEqual(messages[0], { role: 'latest_reminder', content: 'd,w,p,l,<injected>' })
  assert.deepEqual(messages.at(-2), { role: 'latest_reminder', content: 'x,y,<injected>' })
})

// ───────────────────────── 薄接线契约 ─────────────────────────
test('[7] 旧入口仍是薄接线：i18n 那条边只在 chat/reply.ts，逻辑全在 pure/reply.ts', () => {
  const adapter = read('src/services/chat/reply.ts')
  assert.match(adapter, /from '\.\/latestReminder\.js'/, 'i18n 依赖只能出现在装配层')
  assert.match(adapter, /defaultReplyEffectPorts/)
  assert.match(adapter, /pureToRequestMessages\(/)
  assert.ok(!/export const applyEvent/.test(adapter), '装配层不得再留实现')

  const pure = read('src/services/chat/pure/reply.ts')
  assert.ok(!/latestReminder\.js/.test(pure), '纯层不得 import latestReminder（带 i18n 值导入）')
  assert.match(pure, /export const applyEvent/)
  assert.match(pure, /normalizeReminder: \(reminder: string\) => string/)

  // 日界同口径：Date 只出现在 sessionGroups.ts；纯文件去注释后连 new Date 都不该有
  assert.ok(!/new Date/.test(arch.codeOnly(read(SUBJECT))))
  assert.match(read('src/services/chat/sessionGroups.ts'), /new Date\(atMs\)/)
})

test('[8] autoTitleQueue（P2-6 第 6 项）：机制在 pure/，chat/ 只剩预算与生产绑定', () => {
  const pure = read('src/services/chat/pure/autoTitleQueue.ts')
  assert.match(pure, /export const createAutoTitleLimiter/)
  assert.match(pure, /export const createIsAutoTitleThrottled/)
  assert.ok(!/setTimeout|setInterval|Math\.random|new Date/.test(pure), '纯层不得含定时器/随机/时钟')

  const adapter = read('src/services/chat/autoTitleQueue.ts')
  assert.match(adapter, /from '\.\/pure\/autoTitleQueue\.js'/)
  assert.match(adapter, /classifyApiError/, '分类器绑定留在装配层')
  assert.ok(!/createAutoTitleLimiter = |const createAutoTitleLimiter/.test(adapter))
})
