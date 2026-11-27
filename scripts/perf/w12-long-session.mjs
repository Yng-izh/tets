#!/usr/bin/env node
/**
 * w12-long-session.mjs —— 10 万字超长会话的**数据面**性能压测（W12-04）。
 *
 * ## 与 W7-6 的关系：同一套方法学，同一个 seed
 *
 * `scripts/perf-bench.mjs`（W7-6）定的口径在这里**一条都没换**：
 *   - 固定种子 `0x5eed1e55`（mulberry32），样本内容全部由种子派生，不碰 `Math.random`、不用时钟造数据；
 *   - 每条路径**热机 3 次丢弃**（不测 JIT 冷启动）；
 *   - 每点采样 **20 次（下限 20，更少直接 exit 2）**；
 *   - 分位数 nearest-rank（升序第 `ceil(p·n)` 个），标准差为样本标准差（n−1）；
 *   - 每条路径标 `evidenceLevel: 'L0-node'`；真机项一律 `NOT_RUN`，不给数字、不给预测。
 * 所以本文件的数字与 `w7-6-report.md` 里的数字**可以直接并排看**（同机同 Node 才有意义）。
 *
 * ## 量的是什么（四条路径，全部走仓库里的真实实现，不另写等价物）
 *
 *  ① `render-prep`      **渲染数据准备**：会话 → 列表项（含分段 / 块索引）
 *      `services/chat/pureMessages.ts:getVisibleMessages`（分支路径走链）+ `buildMessageVersions`（版本索引）
 *      + `services/chat/view.ts:buildReplyView`（每条回复 → steps 分段 + 正文拼接 + 来源编号）
 *      + `components/messages/virtualRows.ts:buildLayout` / `findWindow`（行偏移表与挂载窗口）
 *
 *  ② `pure-logic`       **纯逻辑分段与拼接**（流式追加之外的另一条热路径：每轮发请求前都跑）
 *      `services/chat/pure/reply.ts:getContextRounds`（提问/回答配成轮次）
 *      + `toRequestMessages`（相邻 text 块拼接、思考/工具块分段、上下文预算窗口）
 *      + `foldReminders`（快照折出）。端口用**生产绑定** `services/chat/reply.ts:defaultReplyEffectPorts`。
 *
 *  ③ `stream-append`    **流式追加**：逐 chunk `applyEvent` 累加到目标字数
 *      `services/chat/pure/reply.ts:applyEvent`（`content_block_delta` 追加正文）
 *      第二个序列同时跑 `applyEvent + buildReplyView`（界面每帧真正干的事），用来暴露逐 chunk 全量重算。
 *      **判 O(n²) 的方式**：看每个 chunk 的耗时在流的前 1/10 与后 1/10 是否同量级。
 *
 *  ④ `checkpoint-write` **检查点落盘**（1s / 4 KiB 阈值链路，W8-13 + W9-02 / W10-03）
 *      `protection/streamCheckpoint.ts:decideCheckpoint`（真实阈值判定，阈值来自 `limits.ts`）
 *      → `infrastructure/storage/outboxJournal.ts:createOutboxJournal().append`
 *      （逐行重算校验和 + JSON 序列化 + 原子替换写）。校验和 = 生产同款
 *      `sha256:${webCryptoSha256(utf8(bodyText))}`（照 `store.ts:checkpointChecksum`）。
 *
 * ## 规模曲线
 *
 * 四个规模点 `1 000 / 10 000 / 50 000 / 100 000` 字**各自采满 20 样本**（不为了好看降低样本数），
 * 输出「单次耗时 / 每千字归一化耗时 / 相邻两点增长指数」。增长指数由**实测点**算出来（描述，
 * 不是预测）；>1.2 判非线性，1.2 以内算能当线性看。
 *
 * ## 样本形状（不是「一个 10 万字的字符串」）
 *
 * 用种子造一份**前缀一致**的会话流：1 万字的会话就是 10 万字会话的前 1 万字那几轮。
 * 每轮：用户提问 600–1400 字（8% 是 20–80 字的短问，例如「继续」），助手回复是提问的
 * **2.5–6 倍**，正文里混 Markdown 标题 / 无序列表 / 围栏代码块，并按服务端的真实行为
 * 切成 1–4 个相邻 text 块（这就是「块索引」的来源）。第 5 条回复固定写成 **≥20 000 字**的超长回复。
 * 100 000 字口径的自检不通过就让脚本 exit 1（宁可炸，不许悄悄换样本）。
 *
 * ## 用法
 *
 *   node scripts/perf/w12-long-session.mjs                 # 四路径 @10万字 + 规模曲线，人读表格
 *   node scripts/perf/w12-long-session.mjs --json           # 机器可读（stdout 只有 JSON）
 *   node scripts/perf/w12-long-session.mjs --samples 30     # 样本数（<20 直接 exit 2）
 *   node scripts/perf/w12-long-session.mjs --only stream-append
 *   node scripts/perf/w12-long-session.mjs --no-curve       # 跳过规模曲线（只跑 10 万字点）
 *
 * 退出码：0 跑完 / 1 某条路径跑挂或样本自检失败 / 2 用法错误。
 */

import { spawnSync } from 'node:child_process'
import { cpus, totalmem } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsResolve } from '../../tests/helpers/dom-env.mjs'

const SELF = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(SELF), '../..')
const SRC = path.join(ROOT, 'src')

// ───────────────────────────── 运行时不变量（口径与 W7-6 一致） ─────────────────────────────

/** 与 `scripts/perf-bench.mjs` 同一个种子。换它等于换样本，所以写死，不做参数。 */
const SEED = 0x5eed_1e55
/** 热机次数：丢弃，不进统计。 */
const WARMUP_RUNS = 3
/** 样本数下限：<20 的样本量报 P95 没有意义。 */
const MIN_SAMPLES = 20
const DEFAULT_SAMPLES = 20

/** 主口径：10 万字。 */
const MAIN_SCALE = 100_000
/** 规模曲线四点（字符数）。 */
const SCALES = [1_000, 10_000, 50_000, MAIN_SCALE]

/** 流式追加的「每 chunk 间隔」假设：40ms / chunk 是服务端实测常见量级，只用于让 1s 阈值有机会先到。 */
const STREAM_TICK_MS = 40

/** 样本形状常量（见文件头「样本形状」）。 */
const USER_MIN = 600
const USER_MAX = 1400
const SHORT_USER_RATIO = 0.08
const SHORT_USER_MIN = 20
const SHORT_USER_MAX = 80
const REPLY_FACTOR_MIN = 2.4
const REPLY_FACTOR_MAX = 4.2
/** 第 5 条回复强制为超长回复。 */
const LONG_REPLY_INDEX = 4
const LONG_REPLY_MIN = 20_000
/** 单条消息平均字数的允许区间。 */
const AVG_MESSAGE_MIN = 800
const AVG_MESSAGE_MAX = 3_000

const NOT_COVERED = Object.freeze([
  '真机 UI 帧率 / 主线程卡顿（需要 release 构建 + 设备帧耗时采集）',
  '真实 IO（IndexedDB / SQLite / 私有目录文件写入）：本脚本的存储端口是内存实现',
  'Markdown → AST 解析与 DOM 渲染（smd / React 提交阶段）：不在这四条路径里',
  '输入法 / 滚动 / 手势等交互路径',
])

const NOT_RUN_ITEMS = Object.freeze([
  {
    item: '10 万字会话的首屏可交互时间 / 滚动帧率',
    status: 'NOT_RUN',
    reason: '需要 release 构建 + 真机 + 帧耗时采集；Node 进程里没有渲染管线，本文件的毫秒数**不能**换算成帧率',
  },
  {
    item: '检查点真实落盘 IO（应用私有目录 / IDB 事务）',
    status: 'NOT_RUN',
    reason: '本脚本的 OutboxStore 是内存 Map；真实 IO 的写放大与 fsync 延迟不在此口径内',
  },
  {
    item: '低端机 / WebView 上的 SHA-256 与字符串处理',
    status: 'NOT_RUN',
    reason: '桌面 Node（V8 22）与低端 Android WebView 的 JIT 与字符串实现差异可达一个数量级，不可外推',
  },
])

// ───────────────────────────── 小工具（口径同 perf-bench） ─────────────────────────────

/** mulberry32：确定性 PRNG。 */
const makeRng = (seed) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 常用汉字池：只用来造「像中文」的固定样本，不构成任何语料声明。 */
const CJK_POOL =
  '的一是不了人我在有他这中大来上国个到说们为子和你地出道也时年到得就那要下以生会自着去之过家学对可她里后小么心多天而能好都然没日于起还发成事只作当想看文无开手十用主行方又如前所本见经头面公同三已老从动两长知民样现分将外但身些与高意进把法此实回二理美点月明其种声全工己话儿者向情部正名定女问力机给等几很业最间新什打便位因重被走电四第门相次东政海口使教西再平真听世气信北少关并内加化由却代军产入先山五太水万市眼体别处总才场师书比住员九笑性通目华报立马命张活难神数件安表原车白应路期叫死常提感金何更反合放做系计或司利受光王果亲界及今京务制解各任至清物台象记边共风战干接它许八特觉望直服毛林题建南度统色字请交爱让认算论百吃义科怎元社术结六功指思非流每青管夫连远资队跟带花快条院变联言权往展该领传近留红治决周保达办运武半候七必城父强步完革深区即求品士转量空甚众技轻程告江语英基派满式李息写识极令黄德收脸钱党倒未持取设始版双历越史商千片容研像找友孩站广改议形委早房音火际则首单据导影失拿网香似斯专石若兵弟谁校读志飞观争究包组造落视济喜离虽坐集编宝谈府拉黑且随格尽讲布杀微怕母调局根曾准团段终乐切级克精哪官示冷约企罪假密巴宁考皇坏讨牌伟哈择跳衣执简脚抗苏唱模胜游哥养素剧乱'

const cjkText = (rng, n) => {
  let out = ''
  for (let i = 0; i < n; i += 1) {
    out += CJK_POOL[Math.floor(rng() * CJK_POOL.length)]
  }
  return out
}

const nowMs = () => performance.now()

/** nearest-rank 分位数 + 样本标准差（n−1），与 perf-bench 完全一致。 */
const summarize = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b)
  const n = sorted.length
  const total = sorted.reduce((sum, value) => sum + value, 0)
  const mean = total / n
  const variance = n > 1 ? sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1) : 0
  const at = (p) => sorted[Math.min(Math.max(Math.ceil((p / 100) * n) - 1, 0), n - 1)]
  return {
    samples: n,
    p50: at(50),
    p95: at(95),
    max: sorted[n - 1],
    min: sorted[0],
    mean,
    stddev: Math.sqrt(variance),
    percentileMethod: 'nearest-rank on ascending samples（P95 = 升序第 ceil(0.95n) 个）',
    raw: sorted,
  }
}

const round = (value, digits = 3) => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

const digitsFor = (max) => (max < 0.01 ? 6 : max < 1 ? 5 : max < 100 ? 3 : 1)

const roundStats = (stats) => {
  const digits = digitsFor(stats.max)
  const trim = (value) => round(value, digits)
  return {
    ...stats,
    p50: trim(stats.p50),
    p95: trim(stats.p95),
    max: trim(stats.max),
    min: trim(stats.min),
    mean: trim(stats.mean),
    stddev: trim(stats.stddev),
    decimals: digits,
    raw: stats.raw.map(trim),
  }
}

const heapSnapshot = () => {
  const usage = process.memoryUsage()
  return { heapUsed: usage.heapUsed, rss: usage.rss }
}

const formatMs = (value) =>
  value >= 100
    ? value.toFixed(1)
    : value >= 10
      ? value.toFixed(2)
      : value >= 1
        ? value.toFixed(3)
        : value >= 0.01
          ? value.toFixed(4)
          : value.toFixed(6)

const pad = (value, width) => String(value).padEnd(width)
const padStart = (value, width) => String(value).padStart(width)

class UsageError extends Error {}

// ───────────────────────────── 被测源码的加载 ─────────────────────────────

const installSourceResolve = () => installTsResolve()

const loadSource = (relativePath) => import(pathToFileURL(path.join(SRC, relativePath)).href)

// ───────────────────────────── 确定性样本：真实形状的 10 万字会话 ─────────────────────────────

/** 代码块里的 ASCII 模板：让样本真的有「围栏代码块」，而不是一大段汉字。 */
const CODE_TEMPLATES = [
  (rng) => `export const reduce${cjkText(rng, 3)} = (items: Item[]): number =>`,
  (rng) => `  items.reduce((acc, item) => acc + item.${'value'}${Math.floor(rng() * 9)}, 0)`,
  () => '',
  () => 'const cache = new Map<string, Result>()',
  () => 'if (!cache.has(key)) {',
  () => '  cache.set(key, compute(key))',
  () => '}',
  () => 'return cache.get(key) ?? null',
  (rng) => `// ${cjkText(rng, 12)}`,
  () => 'await Promise.all(tasks.map((task) => task.run()))',
  () => 'for (const row of rows) {',
  () => '  if (row.status !== "done") continue',
  () => '  sink.push(row)',
  () => '}',
]

/** 一块 Markdown 单元。kind 用来统计样本形状（代码块数 / 列表项数）。 */
const markdownUnit = (rng, allowCode) => {
  const roll = rng()
  if (allowCode && roll < 0.14) {
    const lines = 3 + Math.floor(rng() * 8)
    const body = []
    for (let i = 0; i < lines; i += 1) {
      body.push(CODE_TEMPLATES[Math.floor(rng() * CODE_TEMPLATES.length)](rng))
    }
    return { kind: 'code', lines: 1, text: '```ts\n' + body.join('\n') + '\n```\n\n' }
  }
  if (roll < 0.36) {
    const count = 3 + Math.floor(rng() * 4)
    const items = []
    for (let i = 0; i < count; i += 1) {
      items.push(`- **${cjkText(rng, 5)}**：${cjkText(rng, 24 + Math.floor(rng() * 18))}`)
    }
    return { kind: 'list', lines: count, text: items.join('\n') + '\n\n' }
  }
  if (roll < 0.44) {
    return { kind: 'heading', lines: 0, text: `## ${cjkText(rng, 6 + Math.floor(rng() * 6))}\n\n` }
  }
  // 普通段落：2–5 句，句尾标点，混几个 ASCII 术语
  const sentences = 2 + Math.floor(rng() * 4)
  const parts = []
  for (let i = 0; i < sentences; i += 1) {
    const len = 18 + Math.floor(rng() * 40)
    const tail = rng() < 0.25 ? `（见 \`${cjkText(rng, 4)}.ts\`）` : ''
    parts.push(`${cjkText(rng, len)}${tail}${rng() < 0.7 ? '。' : '，'}`)
  }
  return { kind: 'prose', lines: 0, text: parts.join('') + '\n\n' }
}

/** 造一段 ≥ target 字的 Markdown 正文，并统计代码块 / 列表项 / 说出的块数。 */
const buildMarkdownBody = (rng, target, allowCode) => {
  const units = []
  let length = 0
  const shape = { codeBlocks: 0, listItems: 0, headings: 0, units: 0 }
  while (length < target) {
    const unit = markdownUnit(rng, allowCode)
    units.push(unit)
    length += unit.text.length
    shape.units += 1
    if (unit.kind === 'code') shape.codeBlocks += 1
    else if (unit.kind === 'list') shape.listItems += unit.lines
    else if (unit.kind === 'heading') shape.headings += 1
  }
  return { text: units.map((unit) => unit.text).join(''), shape }
}

/**
 * 把一段正文切成 `count` 个相邻 text 块。
 *
 * 切法照服务端真实行为：每块**带上自己的尾部空行**（`\n\n`），最后一块不带 —— 这样
 * `toAssistantParam` 里的 `text.text += block.text` 拼回来与原文逐字节相同（脚本内断言）。
 */
const splitIntoBlocks = (text, count) => {
  if (count <= 1) {
    return [text]
  }
  const paragraphs = text.split('\n\n')
  const size = Math.max(1, Math.ceil(paragraphs.length / count))
  const blocks = []
  for (let index = 0; index < paragraphs.length; index += size) {
    blocks.push(paragraphs.slice(index, index + size).join('\n\n'))
  }
  return blocks.map((block, index) => (index === blocks.length - 1 ? block : `${block}\n\n`))
}

/**
 * 造一条「前缀一致」的消息流：返回的 `messages` 从短到长，任一前 k 条就是一份更短的真实会话。
 * 一直造到累计正文字数 ≥ maxTarget 为止。
 */
const buildSessionStream = (seed, maxTarget) => {
  const rng = makeRng(seed)
  const messages = []
  const cumulative = []
  let total = 0
  let replyIndex = 0
  let created = 1_700_000_000_000
  const shape = { codeBlocks: 0, listItems: 0, headings: 0, textBlocks: 0, reminders: 0 }

  /** 长度口径 = 真正进正文的字符数（用户 = content，助手 = 各 text 块之和），不含 snapshot。 */
  const bodyLength = (message) =>
    message.role === 'user'
      ? message.content.length
      : message.blocks.reduce((sum, block) => sum + block.text.length, 0)

  const pushMessage = (message) => {
    messages.push(message)
    total += bodyLength(message)
    cumulative.push(total)
  }

  while (total < maxTarget || messages.length < 2) {
    // ── 用户提问 ──
    const short = rng() < SHORT_USER_RATIO
    const userLength = short
      ? SHORT_USER_MIN + Math.floor(rng() * (SHORT_USER_MAX - SHORT_USER_MIN + 1))
      : USER_MIN + Math.floor(rng() * (USER_MAX - USER_MIN + 1))
    const userBody = buildMarkdownBody(rng, userLength, rng() < 0.1)
    const userContent = userBody.text.trimEnd()
    let previousId = messages.length === 0 ? null : messages[messages.length - 1].id
    const userId = `w12-m${String(messages.length).padStart(4, '0')}`
    created += 1000
    pushMessage({
      id: userId,
      role: 'user',
      content: userContent,
      files: [],
      createdAt: created,
      parentId: previousId,
    })
    shape.codeBlocks += userBody.shape.codeBlocks
    shape.listItems += userBody.shape.listItems
    shape.headings += userBody.shape.headings

    // ── 助手回复（远长于提问；第 5 条是超长回复） ──
    const factor = REPLY_FACTOR_MIN + rng() * (REPLY_FACTOR_MAX - REPLY_FACTOR_MIN)
    const replyTarget =
      replyIndex === LONG_REPLY_INDEX
        ? LONG_REPLY_MIN + Math.floor(rng() * 1500)
        : Math.round(userLength * factor)
    const replyBody = buildMarkdownBody(rng, replyTarget, true)
    const blockCount = 1 + Math.floor(rng() * 3)
    const blocks = splitIntoBlocks(replyBody.text, blockCount).map((text) => ({
      type: 'text',
      text,
      citations: [],
    }))
    // 拼接自检：相邻 text 块直接相加必须还原原文（`toAssistantParam` 的拼接口径）。
    const rejoined = blocks.map((block) => block.text).join('')
    if (rejoined !== replyBody.text) {
      throw new Error('样本自检失败：text 块拼接还原不出原文')
    }
    const assistantId = `w12-m${String(messages.length).padStart(4, '0')}`
    created += 1000
    const assistant = {
      id: assistantId,
      role: 'assistant',
      createdAt: created,
      model: 'deepseek-chat',
      prefix: false,
      status: 'done',
      stopReason: 'end_turn',
      blocks,
      parentId: userId,
    }
    // 一半的回复带系统信息快照（#324 的真实形状），用来让 foldReminders / normalizeReminder 真的有输入。
    if (rng() < 0.5) {
      assistant.latestReminder = `今天是 2026 年 ${1 + Math.floor(rng() * 12)} 月；用户所在地：杭州；本轮已开启深度搜索。${cjkText(rng, 60)}`
      shape.reminders += 1
    }
    pushMessage(assistant)
    shape.codeBlocks += replyBody.shape.codeBlocks
    shape.listItems += replyBody.shape.listItems
    shape.headings += replyBody.shape.headings
    shape.textBlocks += blocks.length
    replyIndex += 1
  }

  // 存起来的就是「规范化后」的形状：rootMessageId + parentId / selectedChildId 链。
  for (let index = 0; index < messages.length; index += 1) {
    messages[index].selectedChildId =
      index + 1 < messages.length ? messages[index + 1].id : undefined
  }
  return { messages, cumulative, total, shape }
}

/**
 * 取「累计字数 ≥ target」的最短前缀，得到该规模点的会话。
 *
 * 一条消息不切开（切开就不是真实会话了），所以小规模点上会有自然的超出：
 * 1 000 字的目标落在第一条提问（600–1 400 字）之内 —— 一份 1 000 字的真实会话本来就只有一条消息。
 * 每个点的**实际字数**都单独报出来（曲线表的「实际(字)」列），增长指数也按实际字数算。
 */
const sliceFor = (stream, target) => {
  const total = stream.messages.length
  let count = total
  for (let k = 1; k <= total; k += 1) {
    if (stream.cumulative[k - 1] >= target) {
      count = k
      break
    }
  }
  const messages = stream.messages.slice(0, count)
  return { messages, chars: stream.cumulative[count - 1] }
}

/** 会话对象（含 rootMessageId，走 getVisibleMessages 的链式分支）。 */
const buildSession = (messages, id) => ({
  id,
  title: 'W12-04 长会话压测样本',
  createdAt: messages[0].createdAt,
  updatedAt: messages[messages.length - 1].createdAt,
  rootMessageId: messages[0].id,
  messages,
})

/** 把一段正文切成「像 SSE text_delta」的 chunk：多数 8–60 字，少数 120–260 字。 */
const chunkify = (rng, text) => {
  const chunks = []
  let index = 0
  while (index < text.length) {
    const big = rng() < 0.05
    const size = big ? 120 + Math.floor(rng() * 141) : 8 + Math.floor(rng() * 53)
    const end = Math.min(text.length, index + size)
    chunks.push(text.slice(index, end))
    index = end
  }
  return chunks
}

/** 单个规模点的全部样本（内容与切片都由同一个 seed 派生，故每个规模点前缀一致）。 */
const buildFixtures = (stream, scale, rngSeed) => {
  const { messages, chars } = sliceFor(stream, scale)
  const session = buildSession(messages, `w12-session-${scale}`)
  const userMessages = messages.filter((message) => message.role === 'user')
  const assistantMessages = messages.filter((message) => message.role === 'assistant')
  const userChars = userMessages.reduce((sum, message) => sum + message.content.length, 0)
  const replyChars = assistantMessages.reduce(
    (sum, message) => sum + message.blocks.reduce((inner, block) => inner + block.text.length, 0),
    0
  )
  const maxMessageChars = messages.reduce(
    (max, message) =>
      Math.max(
        max,
        message.role === 'user'
          ? message.content.length
          : message.blocks.reduce((inner, block) => inner + block.text.length, 0)
      ),
    0
  )
  const reminderChars = assistantMessages.reduce(
    (sum, message) => sum + (message.latestReminder?.length ?? 0),
    0
  )
  const blockCount = assistantMessages.reduce((sum, message) => sum + message.blocks.length, 0)
  const bodyChars = userChars + replyChars
  // 形状统计按**该规模点的实际前缀**重算（不能只用全局 stream.shape，那是最大规模点的数）
  let codeBlocks = 0
  let listItems = 0
  for (const message of messages) {
    const text =
      message.role === 'user'
        ? message.content
        : message.blocks.reduce((sum, block) => sum + block.text, '')
    codeBlocks += Math.floor((text.split('```').length - 1) / 2)
    listItems += (text.match(/^- /gmu) ?? []).length
  }

  // 流式追加的样本：一条与本会话同分布的正文，字数正好 = scale（追加到目标字数）。
  const rng = makeRng(rngSeed ^ 0x9e37_79b9)
  const streamBody = buildMarkdownBody(rng, scale, true).text
  const streamText = streamBody.slice(0, scale)
  const chunks = chunkify(rng, streamText)

  return {
    scale,
    session,
    messages,
    chars,
    bodyChars,
    userChars,
    replyChars,
    reminderChars,
    blockCount,
    maxMessageChars,
    messagesCount: messages.length,
    userCount: userMessages.length,
    assistantCount: assistantMessages.length,
    avgUserChars: userMessages.length === 0 ? 0 : userChars / userMessages.length,
    avgReplyChars: assistantMessages.length === 0 ? 0 : replyChars / assistantMessages.length,
    avgMessageChars: messages.length === 0 ? 0 : bodyChars / messages.length,
    codeBlocks,
    listItems,
    streamText,
    chunks,
    chunkChars: streamText.length / chunks.length,
  }
}

// ───────────────────────────── ① 渲染数据准备 ─────────────────────────────

const benchRenderPrep = async (fixtures) => {
  const [{ getVisibleMessages, buildMessageVersions }, view, virtualRows] = await Promise.all([
    loadSource('services/chat/pureMessages.ts'),
    loadSource('services/chat/view.ts'),
    loadSource('components/messages/virtualRows.ts'),
  ])

  const run = async () => {
    const started = nowMs()
    // 1) 当前分支路径（链式 Map + 走链）
    const visible = getVisibleMessages(fixtures.session)
    // 2) 兄弟版本索引（冷启动：previous 为空 Map，就是打开会话时的第一次调用）
    const versions = buildMessageVersions(fixtures.session, new Map())
    // 3) 每条回复 → 分段（steps）+ 正文 + 来源编号；块索引来自 blocks 的原始下标
    const rows = []
    let steps = 0
    let blockIndexes = 0
    let markdownChars = 0
    for (let index = 0; index < visible.length; index += 1) {
      const message = visible[index]
      if (message.role === 'assistant') {
        const replyView = view.buildReplyView(message, false)
        steps += replyView.steps.length
        blockIndexes += message.blocks.length
        markdownChars += replyView.answer?.markdown.length ?? 0
        rows.push({ id: message.id, kind: 'assistant', segments: replyView.steps.length })
      } else {
        rows.push({ id: message.id, kind: 'user', segments: 0 })
      }
      const version = versions.get(message.id)
      if (version === undefined) {
        throw new Error(`渲染数据准备自检失败：${message.id} 没有版本索引`)
      }
    }
    // 4) 行偏移表 + 挂载窗口（冷启动时高度全为估值）
    const layout = virtualRows.buildLayout(rows.map(() => undefined))
    const window = virtualRows.findWindow({ layout, scrollTop: layout.total, viewport: 800, anchorEnd: true })
    const ended = nowMs()
    if (rows.length !== visible.length || layout.heights.length !== rows.length) {
      throw new Error('渲染数据准备自检失败：行数与可见消息数不一致')
    }
    return {
      ms: ended - started,
      detail: {
        visibleMessages: visible.length,
        rows: rows.length,
        segments: steps,
        textBlocks: blockIndexes,
        markdownChars,
        layoutTotalPx: Math.round(layout.total),
        mountedRows: window.end - window.start,
      },
    }
  }

  return {
    id: 'render-prep',
    title: '① 渲染数据准备（会话 → 列表项：分支/版本索引 + 分段 + 块索引 + 行偏移）',
    spec: '打开一份 10 万字会话时，界面首帧需要的纯计算（不含 Markdown 解析与 DOM）',
    implementation: [
      'src/services/chat/pureMessages.ts:getVisibleMessages / buildMessageVersions',
      'src/services/chat/view.ts:buildReplyView',
      'src/components/messages/virtualRows.ts:buildLayout / findWindow',
    ],
    series: [{ name: 'render-prep', run, primary: true }],
  }
}

// ───────────────────────────── ② 纯逻辑分段与拼接 ─────────────────────────────

const loadReplyPorts = async () => {
  try {
    const module = await loadSource('services/chat/reply.ts')
    return {
      ports: module.defaultReplyEffectPorts,
      source: 'services/chat/reply.ts:defaultReplyEffectPorts（生产绑定，normalizeReminder 为真实实现）',
    }
  } catch (error) {
    const module = await loadSource('services/chat/pure/reply.ts')
    return {
      ports: { ...module.defaultEffectPorts, normalizeReminder: (reminder) => reminder },
      source: `纯层 defaultEffectPorts + 恒等 normalizeReminder（生产绑定加载失败：${error?.message ?? error}）`,
    }
  }
}

const benchPureLogic = async (fixtures) => {
  const reply = await loadSource('services/chat/pure/reply.ts')
  const { ports, source } = await loadReplyPorts()
  const { getContextRounds, toRequestMessages, foldReminders } = reply

  // 小规模点（1 000 字）只有一条提问：history 为空、没有 prefill 前缀，这也是真实形状。
  let lastUserIndex = -1
  for (let index = fixtures.messages.length - 1; index >= 0; index -= 1) {
    if (fixtures.messages[index].role === 'user') {
      lastUserIndex = index
      break
    }
  }
  const history = fixtures.messages.slice(0, Math.max(0, lastUserIndex))
  const question = fixtures.messages[Math.max(0, lastUserIndex)]
  const prefixMessage = lastUserIndex >= 0 ? fixtures.messages[lastUserIndex + 1] : undefined
  let lastDetail = {}

  const run = async () => {
    const started = nowMs()
    // 分段：把线性消息配成「提问 + 可用回答」的轮次
    const rounds = getContextRounds(history)
    // 拼接 + 预算窗口：相邻 text 块合并、思考/工具块分段、插入快照
    const requestMessages = toRequestMessages(history, question, prefixMessage, false, undefined, {
      ports,
    })
    // 快照折出（不支持 latest_reminder 的协议走这条）
    const folded = foldReminders(requestMessages)
    const ended = nowMs()
    // 自检：有历史就必须配出轮次；请求里至少要有本轮提问那一条。
    if (history.length >= 2 && rounds.length === 0) {
      throw new Error('纯逻辑自检失败：有历史却一轮都没配出来')
    }
    if (requestMessages.length === 0) {
      throw new Error('纯逻辑自检失败：请求为空')
    }
    let requestChars = 0
    for (const message of requestMessages) {
      requestChars += typeof message.content === 'string' ? message.content.length : 0
    }
    lastDetail = {
      rounds: rounds.length,
      requestMessages: requestMessages.length,
      requestChars,
      reminders: folded.reminders.length,
      assistantParams: requestMessages.filter((message) => message.role === 'assistant').length,
    }
    return { ms: ended - started, detail: lastDetail }
  }

  return {
    id: 'pure-logic',
    title: '② 纯逻辑：分段与拼接（pureMessages / reply.ts，每轮流式追加之外的另一条热路径）',
    spec: '每轮发请求前的 getContextRounds → toRequestMessages → foldReminders，全部是纯函数',
    implementation: [
      'src/services/chat/pure/reply.ts:getContextRounds / toRequestMessages / foldReminders',
      'src/services/chat/pure/contextBudget.ts:estimateChars / selectRoundWindow（toRequestMessages 内部）',
    ],
    portsSource: source,
    series: [{ name: 'pure-logic', run, primary: true }],
  }
}

// ───────────────────────────── ③ 流式追加 ─────────────────────────────

const benchStreamAppend = async (fixtures) => {
  const reply = await loadSource('services/chat/pure/reply.ts')
  const view = await loadSource('services/chat/view.ts')

  /** 一条流：从空回复开始，逐 chunk applyEvent 追加到目标字数。 */
  const streamOnce = (withView) => {
    const blockIndexes = new Map()
    let state = {
      id: 'w12-stream',
      role: 'assistant',
      createdAt: 1_700_000_000_000,
      model: 'deepseek-chat',
      prefix: false,
      status: 'streaming',
      blocks: [],
    }
    const timings = new Float64Array(fixtures.chunks.length)
    const started = nowMs()
    state = reply.applyEvent(
      state,
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: [] } },
      1_700_000_000_000,
      blockIndexes
    )
    for (let index = 0; index < fixtures.chunks.length; index += 1) {
      const tick = nowMs()
      state = reply.applyEvent(
        state,
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: fixtures.chunks[index] },
        },
        1_700_000_000_000 + index * STREAM_TICK_MS,
        blockIndexes
      )
      if (withView) {
        // 界面每帧真正干的第二件事：把整条回复重新推导成 steps / 正文 / 来源
        view.buildReplyView(state, true)
      }
      timings[index] = nowMs() - tick
    }
    const ended = nowMs()
    const text = reply.getReplyText(state)
    if (text.length !== fixtures.streamText.length) {
      throw new Error(`流式自检失败：追加后长度 ${text.length} ≠ ${fixtures.streamText.length}`)
    }
    return { ms: ended - started, timings }
  }

  const makeSeries = (withView, name, primary) => ({
    name,
    primary,
    run: async () => {
      const { ms, timings } = streamOnce(withView)
      const count = timings.length
      const decile = Math.max(1, Math.floor(count / 10))
      let head = 0
      for (let index = 0; index < decile; index += 1) head += timings[index]
      let tail = 0
      for (let index = count - decile; index < count; index += 1) tail += timings[index]
      const headMean = head / decile
      const tailMean = tail / decile
      return {
        ms,
        detail: {
          chunks: count,
          charsPerChunk: round(fixtures.chunkChars, 2),
          headMeanMs: round(headMean, 6),
          tailMeanMs: round(tailMean, 6),
          tailOverHead: headMean > 0 ? round(tailMean / headMean, 2) : null,
          perChunkMs: Array.from(timings),
        },
      }
    },
  })

  return {
    id: 'stream-append',
    title: '③ 流式追加（逐 chunk 追加到目标字数；判是否 O(n²)）',
    spec: '每 chunk 一次 applyEvent；tailOverHead = 后 1/10 chunk 均值 ÷ 前 1/10 chunk 均值',
    implementation: [
      'src/services/chat/pure/reply.ts:applyEvent（content_block_delta 追加正文）',
      'src/services/chat/view.ts:buildReplyView（第二个序列：每 chunk 重算一次，界面每帧的实际行为）',
    ],
    chunks: fixtures.chunks.length,
    chars: fixtures.streamText.length,
    series: [
      makeSeries(false, 'append（applyEvent）', true),
      makeSeries(true, 'append + buildReplyView（界面每帧）', false),
    ],
  }
}

// ───────────────────────────── ④ 检查点落盘 ─────────────────────────────

const benchCheckpoint = async (fixtures) => {
  const checkpoint = await loadSource('services/chat/protection/streamCheckpoint.ts')
  const journalModule = await loadSource('infrastructure/storage/outboxJournal.ts')
  const canonical = await loadSource('services/chat/protection/canonical.ts')

  /** 生产同款校验和（照 src/services/chat/store.ts:checkpointChecksum）。 */
  const checksum = async (text) => `sha256:${await canonical.webCryptoSha256(canonical.utf8(text))}`

  /**
   * 一条流：逐 chunk 判定阈值，写就真的走一遍 `journal.append`（校验和 + 序列化 + 原子写）。
   * `tickMs` 决定哪条阈值先到 —— 40ms/chunk 时 1s 先到，20ms/chunk 时 4KiB 先到。
   * 两个都测，是因为「落盘次数」正是这条链路成本的驱动量，不能只测其中一支。
   */
  const makeRun = (tickMs) => async () => {
    const store = new Map()
    const journal = journalModule.createOutboxJournal('w12-checkpoint', {
      store: {
        read: async (key) => store.get(key),
        write: async (key, text) => {
          store.set(key, text)
        },
      },
      checksum,
      transaction: (execute) => execute(),
    })
    let counters = checkpoint.noCheckpointProgress()
    let accumulated = ''
    let seq = 0
    const reasons = { bytes: 0, ms: 0 }
    const appendTimings = []
    const started = nowMs()
    for (let index = 0; index < fixtures.chunks.length; index += 1) {
      const chunk = fixtures.chunks[index]
      accumulated += chunk
      const decision = checkpoint.decideCheckpoint(counters, {
        bytes: canonical.utf8(chunk).length,
        elapsedMs: tickMs,
      })
      counters = decision.counters
      if (!decision.write) {
        continue
      }
      reasons[decision.reason === 'bytes' ? 'bytes' : 'ms'] += 1
      seq += 1
      const tick = nowMs()
      const outcome = await journal.append(seq, { text: accumulated, at: 1_700_000_000_000 + seq * 1000 })
      appendTimings.push(nowMs() - tick)
      if (outcome.kind !== 'appended') {
        throw new Error(`检查点自检失败：第 ${seq} 次 append 返回 ${outcome.kind}`)
      }
    }
    // 强制落盘：结束时的最后一段
    const forced = checkpoint.decideForcedCheckpoint(counters)
    if (forced.write) {
      seq += 1
      const tick = nowMs()
      await journal.append(seq, { text: accumulated, at: 1_700_000_000_000 + seq * 1000 })
      appendTimings.push(nowMs() - tick)
    }
    const ended = nowMs()
    // 重放自检：逐行校验和必须全通，且最后一条是全量正文
    const replayed = await journal.replay(0)
    if (replayed.length !== seq) {
      throw new Error(`检查点自检失败：重放 ${replayed.length} 条 ≠ 落了 ${seq} 条`)
    }
    const last = replayed[replayed.length - 1]
    if (last.text.length !== accumulated.length) {
      throw new Error('检查点自检失败：重放的正文长度与内存累计不一致')
    }
    return {
      ms: ended - started,
      detail: {
        checkpoints: seq,
        reasonBytes: reasons.bytes,
        reasonMs: reasons.ms,
        forcedWrites: forced.write ? 1 : 0,
        savedChars: last.text.length,
        journalBytes: store.get(journalModule.outboxKey('w12-checkpoint'))?.length ?? 0,
        perCheckpointMs: appendTimings,
      },
    }
  }

  return {
    id: 'checkpoint-write',
    title: '④ 检查点落盘（1s / 4KiB 阈值 → 序列化 + 校验和 + 原子写）',
    spec: '阈值取自 src/services/limits.ts（STREAM_CHECKPOINT_MS=1000 / STREAM_CHECKPOINT_BYTES=4096），每 chunk 间隔 40ms',
    implementation: [
      'src/services/chat/protection/streamCheckpoint.ts:decideCheckpoint / decideForcedCheckpoint',
      'src/infrastructure/storage/outboxJournal.ts:createOutboxJournal.append（逐行重算校验和 + JSONL 序列化）',
      'src/services/chat/protection/canonical.ts:utf8 / webCryptoSha256（生产同款 `sha256:` 前缀校验和）',
    ],
    series: [
      { name: 'ms 先到（40ms/chunk）', run: makeRun(STREAM_TICK_MS), primary: true },
      { name: 'bytes 先到（20ms/chunk）', run: makeRun(20), primary: false },
    ],
  }
}

const BENCH_FACTORIES = [benchRenderPrep, benchPureLogic, benchStreamAppend, benchCheckpoint]
const PATH_IDS = ['render-prep', 'pure-logic', 'stream-append', 'checkpoint-write']

// ───────────────────────────── 运行器 ─────────────────────────────

const runBench = async (bench, samples, { primaryOnly = false } = {}) => {
  const results = []
  for (const item of bench.series) {
    if (primaryOnly && item.primary !== true) continue
    const toParts = []
    for (let index = 0; index < WARMUP_RUNS; index += 1) {
      const warm = await item.run()
      toParts.push(...(warm.detail?.perChunkMs ?? warm.detail?.perCheckpointMs ?? []))
    }
    const heapBefore = heapSnapshot()
    const values = []
    const aggregated = []
    let lastDetail = {}
    for (let index = 0; index < samples; index += 1) {
      const result = await item.run()
      if (!Number.isFinite(result.ms) || result.ms <= 0) {
        throw new Error(`${bench.id}/${item.name} 第 ${index + 1} 次样本耗时非法：${result.ms}`)
      }
      values.push(result.ms)
      lastDetail = result.detail
      aggregated.push(...(result.detail?.perChunkMs ?? result.detail?.perCheckpointMs ?? []))
    }
    const heapAfter = heapSnapshot()
    const perOperation =
      aggregated.length > 0
        ? {
            kind: lastDetail.perChunkMs === undefined ? 'perCheckpoint' : 'perChunk',
            count: aggregated.length,
            stats: roundStats(summarize(aggregated)),
          }
        : null
    const { perChunkMs, perCheckpointMs, ...restDetail } = lastDetail
    results.push({
      name: item.name,
      primary: item.primary === true,
      stats: roundStats(summarize(values)),
      detail: restDetail,
      perOperation,
      heapUsedDeltaBytes: heapAfter.heapUsed - heapBefore.heapUsed,
      rssDeltaBytes: heapAfter.rss - heapBefore.rss,
    })
  }
  const primary = results.find((item) => item.primary) ?? results[0]
  return {
    id: bench.id,
    title: bench.title,
    spec: bench.spec,
    evidenceLevel: 'L0-node',
    implementation: bench.implementation,
    portsSource: bench.portsSource,
    workload: {
      chars: bench.chars ?? null,
      chunks: bench.chunks ?? null,
    },
    stats: primary.stats,
    series: results,
    heap: {
      method: 'process.memoryUsage() 采样前后差值；未强制 GC',
      heapUsedDeltaBytes: primary.heapUsedDeltaBytes,
      rssDeltaBytes: primary.rssDeltaBytes,
    },
    notCovered: [...NOT_COVERED],
  }
}

/** 每千字归一化耗时（ms / 1k 字）。 */
const per1k = (ms, chars) => (chars > 0 ? ms / (chars / 1000) : Number.NaN)

/**
 * 相邻两点的增长指数：T2/T1 = (S2/S1)^k ⇒ k = ln(T2/T1)/ln(S2/S1)。
 * 这是对**实测点**的描述，不是预测：k>1.2 判非线性。
 */
const growthExponent = (previous, current) =>
  Math.log(current.stats.p50 / previous.stats.p50) / Math.log(current.chars / previous.chars)

const renderScaleTable = (curve) => {
  const lines = []
  lines.push('')
  lines.push('规模曲线（每点 20 样本；同一 seed 的前缀一致样本；指数 k 由实测点算出，不是预测）')
  lines.push(
    pad('路径', 34) +
      pad('目标(字)', 10) +
      pad('实际(字)', 10) +
      pad('P50(ms)', 11) +
      pad('P95(ms)', 11) +
      pad('max(ms)', 11) +
      pad('ms/千字', 10) +
      pad('k', 7) +
      '判定'
  )
  lines.push('-'.repeat(120))
  for (const path of curve) {
    let previous = null
    for (const point of path.points) {
      const k = previous ? growthExponent(previous, point) : null
      const verdict =
        k === null ? '（基线）' : k > 1.6 ? '强非线性' : k > 1.2 ? '非线性' : '近似线性'
      lines.push(
        pad(path.id, 34) +
          padStart(point.scale, 10) +
          padStart(point.chars, 10) +
          padStart(formatMs(point.stats.p50), 11) +
          padStart(formatMs(point.stats.p95), 11) +
          padStart(formatMs(point.stats.max), 11) +
          padStart(formatMs(per1k(point.stats.p50, point.chars)).replace(/^/, ''), 10) +
          padStart(k === null ? '—' : k.toFixed(2), 7) +
          `  ${verdict}`
      )
      previous = point
    }
    lines.push('-'.repeat(120))
  }
  return lines.join('\n')
}

const renderTable = (report) => {
  const lines = []
  lines.push('')
  lines.push('W12-04 · 10 万字超长会话数据面压测（evidenceLevel=L0-node；真机项 NOT_RUN，本表数字不可换算成帧率）')
  lines.push(
    `node ${report.environment.node} / ${report.environment.platform} / ${report.environment.arch} · ` +
      `样本 ${report.options.samples} · 热机 ${report.options.warmupRuns} 次丢弃 · seed 0x${report.options.seed.toString(16)} · ` +
      `口径 ${report.options.scale} 字`
  )
  lines.push('')
  lines.push(
    pad('路径', 40) +
      pad('样本', 6) +
      pad('P50(ms)', 11) +
      pad('P95(ms)', 11) +
      pad('max(ms)', 11) +
      pad('min(ms)', 11) +
      pad('mean(ms)', 11) +
      pad('±stddev', 12) +
      'heapΔ'
  )
  lines.push('-'.repeat(126))
  for (const item of report.paths) {
    for (const series of item.series) {
      const label = series.primary ? item.id : `${item.id} / ${series.name}`
      lines.push(
        pad(label, 40) +
          pad(series.stats.samples, 6) +
          pad(formatMs(series.stats.p50), 11) +
          pad(formatMs(series.stats.p95), 11) +
          pad(formatMs(series.stats.max), 11) +
          pad(formatMs(series.stats.min), 11) +
          pad(formatMs(series.stats.mean), 11) +
          pad(`±${formatMs(series.stats.stddev)}`, 12) +
          `${Math.round(series.heapUsedDeltaBytes / 1024)}KB`
      )
    }
  }
  lines.push('')
  lines.push('样本形状（前缀一致；第 5 条回复固定 ≥20 000 字）')
  lines.push(
    pad('规模(字)', 12) +
      pad('实际字', 10) +
      pad('消息', 7) +
      pad('提问', 7) +
      pad('回复', 7) +
      pad('块', 6) +
      pad('代码块', 8) +
      pad('列表项', 8) +
      pad('最长消息', 10) +
      pad('均长', 8) +
      pad('提问均长', 10) +
      '回复均长'
  )
  for (const point of report.shape) {
    lines.push(
      padStart(point.scale, 12) +
        padStart(point.bodyChars, 10) +
        padStart(point.messages, 7) +
        padStart(point.userCount, 7) +
        padStart(point.assistantCount, 7) +
        padStart(point.blockCount, 6) +
        padStart(point.codeBlocks, 8) +
        padStart(point.listItems, 8) +
        padStart(point.maxMessageChars, 10) +
        padStart(Math.round(point.avgMessageChars), 8) +
        padStart(Math.round(point.avgUserChars), 10) +
        padStart(Math.round(point.avgReplyChars), 10)
    )
  }
  lines.push('')
  lines.push('逐 chunk / 逐检查点（20 样本的全部操作合并统计，不是「取一次样本」）')
  for (const item of report.paths) {
    for (const series of item.series) {
      if (!series.perOperation) continue
      const stats = series.perOperation.stats
      const unit = series.perOperation.kind === 'perChunk' ? 'chunk' : '检查点'
      const detail = series.detail
      const extra =
        detail.tailOverHead !== undefined
          ? ` · 尾/头 ${detail.tailOverHead}×`
          : detail.checkpoints !== undefined
            ? ` · 落盘 ${detail.checkpoints} 次（bytes ${detail.reasonBytes} / ms ${detail.reasonMs}）· journal ${(detail.journalBytes / 1024).toFixed(1)}KB`
            : ''
      lines.push(
        `  ${pad(series.primary ? item.id : `${item.id} / ${series.name}`, 44)}${pad(unit, 8)}n=${pad(series.perOperation.count, 7)}` +
          `P50 ${formatMs(stats.p50)}ms · P95 ${formatMs(stats.p95)}ms · max ${formatMs(stats.max)}ms · mean ${formatMs(stats.mean)}ms${extra}`
      )
    }
  }
  lines.push('')
  lines.push('NOT_RUN（一律不给数字）：')
  for (const item of report.notRun) {
    lines.push(`  - ${item.item}`)
  }
  if (report.curve) {
    lines.push(renderScaleTable(report.curve))
  }
  lines.push('')
  lines.push(`总耗时 ${formatMs(report.durationMs)}ms`)
  return lines.join('\n')
}

const parseArgs = (argv) => {
  const options = { json: false, samples: DEFAULT_SAMPLES, only: [], curve: true }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--no-curve') {
      options.curve = false
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    const [key, inline] = arg.replace(/^--/u, '').split('=')
    const take = () => (inline === undefined ? argv[(index += 1)] : inline)
    if (key === 'samples') {
      const value = Number(take())
      if (!Number.isInteger(value) || value < MIN_SAMPLES) {
        throw new UsageError(`--samples 必须是不小于 ${MIN_SAMPLES} 的整数（样本量再小，P95 就没有意义）`)
      }
      options.samples = value
      continue
    }
    if (key === 'only') {
      const value = String(take() ?? '')
      if (value === '') {
        throw new UsageError('--only 需要一个路径 id')
      }
      options.only.push(value)
      continue
    }
    throw new UsageError(`未知参数：${arg}`)
  }
  return options
}

const main = async () => {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`w12-long-session: ${error.message}\n`)
      process.exit(2)
    }
    throw error
  }
  if (options.help === true) {
    process.stdout.write(
      '用法：node scripts/perf/w12-long-session.mjs [--json] [--samples N>=20] [--only <path-id>] [--no-curve]\n' +
        `路径 id：${PATH_IDS.join(' / ')}\n`
    )
    return
  }
  for (const id of options.only) {
    if (!PATH_IDS.includes(id)) {
      process.stderr.write(
        `w12-long-session: 未知路径 id "${id}"，可选：${PATH_IDS.join(' / ')}\n`
      )
      process.exit(2)
    }
  }

  // 构建期注入值兜底（只影响「模块能不能加载」，不参与任何被测逻辑）。
  const endpoints = await import(pathToFileURL(path.join(ROOT, 'scripts/lib/endpoints.mjs')).href)
  globalThis.__ENDPOINTS__ ??= Object.freeze({
    chatBaseUrl: endpoints.chatBaseUrl,
    inviteBaseUrl: endpoints.inviteBaseUrl,
    feedbackUrl: endpoints.feedbackUrl,
    legacyHosts: Object.freeze([...endpoints.legacyHosts]),
    allowedHosts: Object.freeze([...endpoints.allowedHosts]),
    dlPrimaryBase: endpoints.downloadPrimaryBase,
    dlFallbackBase: endpoints.downloadFallbackBase,
  })
  globalThis.__API_ORIGIN__ ??= endpoints.chatBaseUrl
  globalThis.__INTERNAL_BUILD__ ??= false
  globalThis.__APP_VERSION__ ??= '0.0.0-w12-long-session'
  globalThis.__APP_VERSION_CODE__ ??= 0
  installSourceResolve()

  const startedAt = Date.now()
  const started = nowMs()

  // ── 样本：一条前缀一致的消息流，各规模点取前缀 ──
  const stream = buildSessionStream(SEED, MAIN_SCALE)
  const fixturesByScale = new Map()
  for (const scale of SCALES) {
    fixturesByScale.set(scale, buildFixtures(stream, scale, SEED))
  }
  const mainFixture = fixturesByScale.get(MAIN_SCALE)

  // ── 样本自检：不合格就 exit 1（宁可炸，不许悄悄换一份好看的样本） ──
  const shapeIssues = []
  if (mainFixture.bodyChars < MAIN_SCALE) {
    shapeIssues.push(`总字数 ${mainFixture.bodyChars} < ${MAIN_SCALE}`)
  }
  if (mainFixture.avgMessageChars < AVG_MESSAGE_MIN || mainFixture.avgMessageChars > AVG_MESSAGE_MAX) {
    shapeIssues.push(
      `单条消息平均 ${Math.round(mainFixture.avgMessageChars)} 字不在 [${AVG_MESSAGE_MIN}, ${AVG_MESSAGE_MAX}]`
    )
  }
  if (mainFixture.avgReplyChars < mainFixture.avgUserChars * 2.5) {
    shapeIssues.push(
      `回复均长 ${Math.round(mainFixture.avgReplyChars)} 不足提问均长 ${Math.round(mainFixture.avgUserChars)} 的 2.5 倍`
    )
  }
  const longestReply = Math.max(
    ...mainFixture.messages
      .filter((message) => message.role === 'assistant')
      .map((message) => message.blocks.reduce((sum, block) => sum + block.text.length, 0))
  )
  if (longestReply < LONG_REPLY_MIN) {
    shapeIssues.push(`最长回复 ${longestReply} < ${LONG_REPLY_MIN}`)
  }
  const sampleText = mainFixture.messages
    .map((message) =>
      message.role === 'user'
        ? message.content
        : message.blocks.map((block) => block.text).join('')
    )
    .join('\n')
  if (!sampleText.includes('```')) shapeIssues.push('样本里没有围栏代码块')
  if (!sampleText.includes('\n- ')) shapeIssues.push('样本里没有无序列表')
  if (shapeIssues.length > 0) {
    process.stderr.write(`w12-long-session: 样本自检失败：\n  - ${shapeIssues.join('\n  - ')}\n`)
    process.exit(1)
  }

  const selectedIds = options.only
  const runScale = async (scale) => {
    const fixtures = fixturesByScale.get(scale)
    const paths = []
    for (let index = 0; index < BENCH_FACTORIES.length; index += 1) {
      const id = PATH_IDS[index]
      if (selectedIds.length > 0 && !selectedIds.includes(id)) continue
      const bench = await BENCH_FACTORIES[index](fixtures)
      if (!options.json) {
        process.stderr.write(`… ${id} @${scale} 字（热机 ${WARMUP_RUNS} + 采样 ${options.samples}）\n`)
      }
      paths.push(await runBench(bench, options.samples))
    }
    return paths
  }

  const paths = await runScale(MAIN_SCALE)

  let curve = null
  if (options.curve) {
    curve = []
    for (let index = 0; index < BENCH_FACTORIES.length; index += 1) {
      const id = PATH_IDS[index]
      if (selectedIds.length > 0 && !selectedIds.includes(id)) continue
      const points = []
      for (const scale of SCALES) {
        const fixtures = fixturesByScale.get(scale)
        const bench = await BENCH_FACTORIES[index](fixtures)
        if (!options.json) {
          process.stderr.write(`… 规模曲线 ${id} @${scale} 字\n`)
        }
        const result = await runBench(bench, options.samples, { primaryOnly: true })
        const primary = result.series.find((series) => series.primary) ?? result.series[0]
        points.push({
          scale,
          chars: fixtures.bodyChars,
          stats: primary.stats,
          perOperation: primary.perOperation,
          detail: primary.detail,
        })
      }
      curve.push({ id, points })
    }
  }

  const durationMs = nowMs() - started
  const report = {
    tool: 'w12-long-session',
    schemaVersion: 1,
    generatedAt: new Date(startedAt).toISOString(),
    specClause: 'W12-04：10 万字超长会话性能压测（沿用 W7-6 方法学与同一 seed）',
    evidenceLevel: 'L0-node',
    evidenceLevelNote:
      '纯 Node 进程内的数据面基准：固定样本、固定种子、同一进程，量的是被测函数自身开销。' +
      '不是真机、不是 release 构建、不含渲染与真实 IO，因此不能用于判定任何真机门槛。',
    notCovered: [...NOT_COVERED],
    notRun: NOT_RUN_ITEMS.map((item) => ({ ...item })),
    baseline: {
      source: 'refactor-deliverables/evidence/w7-6-report.md（run A，n=20，seed 0x5eed1e55）',
      values: {
        'archive-package': { p50: 22.52, p95: 29.89 },
        'snapshot-reconcile': { p50: 13.28, p95: 15.27 },
        'pbkdf2-kek-cache': { p50: 78.02, p95: 82.49 },
        'kek-cache-hit': { p50: 0.0365, p95: 0.0731 },
      },
    },
    environment: {
      node: process.version,
      v8: process.versions.v8,
      platform: process.platform,
      arch: process.arch,
      cpus: cpus().length,
      totalMemBytes: totalmem(),
      execArgv: process.execArgv,
    },
    options: {
      samples: options.samples,
      warmupRuns: WARMUP_RUNS,
      seed: SEED,
      scale: MAIN_SCALE,
      scales: SCALES,
      streamTickMs: STREAM_TICK_MS,
      only: options.only,
      percentile: 'nearest-rank（升序第 ceil(p·n) 个）',
      stddev: '样本标准差（n−1）',
    },
    shape: SCALES.map((scale) => {
      const fixtures = fixturesByScale.get(scale)
      return {
        scale,
        bodyChars: fixtures.bodyChars,
        chars: fixtures.chars,
        messages: fixtures.messagesCount,
        userCount: fixtures.userCount,
        assistantCount: fixtures.assistantCount,
        blockCount: fixtures.blockCount,
        codeBlocks: fixtures.codeBlocks ?? null,
        listItems: fixtures.listItems ?? null,
        maxMessageChars: fixtures.maxMessageChars,
        avgMessageChars: round(fixtures.avgMessageChars, 1),
        avgUserChars: round(fixtures.avgUserChars, 1),
        avgReplyChars: round(fixtures.avgReplyChars, 1),
        reminderChars: fixtures.reminderChars,
        streamChunks: fixtures.chunks.length,
        charsPerChunk: round(fixtures.chunkChars, 2),
      }
    }),
    durationMs: round(durationMs, 1),
    paths,
    curve,
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    return
  }
  process.stdout.write(`${renderTable(report)}\n`)
}

// ───────────────────────────── 入口 ─────────────────────────────

const TRANSFORM_FLAG = '--experimental-transform-types'
if (!process.execArgv.includes(TRANSFORM_FLAG)) {
  // `src` 里有参数属性等非可擦语法：strip-only 会在 import 期抛错。父进程只转发退出码。
  const child = spawnSync(
    process.execPath,
    [TRANSFORM_FLAG, ...process.execArgv, SELF, ...process.argv.slice(2)],
    { stdio: 'inherit', env: process.env }
  )
  process.exit(child.status ?? 1)
}

try {
  await main()
} catch (error) {
  process.stderr.write(`w12-long-session 失败：${error?.stack ?? String(error)}\n`)
  process.exit(1)
}
