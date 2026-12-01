// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W8-13 · L2 流式正文持久化检查点（1s / 4KiB）与 outbox journal（09 §5.3–5.4、10:28、B02 / A19）。
//
// 被测实现两个，都是纯逻辑（不读时钟、不碰定时器、不碰随机）：
//   src/services/chat/protection/streamCheckpoint.ts  —— 「该不该落盘」的判定
//   src/infrastructure/storage/outboxJournal.ts       —— 落盘的幂等 seq / 校验和 / 重放 / 同事务提交
// 端口（store / checksum / transaction）在本文件里全部用确定性替身，不碰 IndexedDB、不碰网络。
//
// 负向对照（WP-BRIEF「每个新行为必须有一条负向对照」）：
//   T15 把「先到者优先」退化成「只看时间」之后，4 KiB 那条用例必须变红 —— 这里不靠注释承诺，
//   而是①跑一份退化实现并断言它给相反答案，②扫被测源码断言字节分支确实排在时间分支之前。
//   T7 / T10 / T11 / T12 / T14 的每一条都断言「移除那道防护就会得到错误结果」的那一侧。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const checkpoint = await loadTsModule('src/services/chat/protection/streamCheckpoint.ts')
const outbox = await loadTsModule('src/infrastructure/storage/outboxJournal.ts')
const limits = await loadTsModule('src/services/limits.ts')

/** 注入的校验和端口（与测试侧期望值同一实现，可复算）。 */
const sha256 = async (text) => createHash('sha256').update(text, 'utf8').digest('hex')

const T = 1_761_000_000_000

/** 内存 store + 记录「每次写在事务的第几层」的 runner（用来证明同事务，而不是靠注释声明）。 */
const setupOutbox = () => {
  const files = new Map()
  const log = []
  const state = { depth: 0 }
  const store = {
    read: async (key) => (files.has(key) ? files.get(key) : undefined),
    write: async (key, text) => {
      log.push({ key, depth: state.depth, text })
      files.set(key, text)
    },
  }
  const transaction = async (run) => {
    const backup = new Map(files)
    state.depth += 1
    try {
      return await run()
    } catch (error) {
      // 真事务的回滚：主记录失败时 journal 必须原样留着（唯一副本不能被一起抹掉）。
      files.clear()
      for (const [key, text] of backup) {
        files.set(key, text)
      }
      throw error
    } finally {
      state.depth -= 1
    }
  }
  const open = (messageId = 'm-1') =>
    outbox.createOutboxJournal(messageId, { store, checksum: sha256, transaction })
  return { files, log, store, transaction, open }
}

/** 去注释：注释里出现的阈值说明不能算作「实现里有这个分支」（T15 的结构断言要用干净源码）。 */
const stripComments = (source) => {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, '')
  return withoutBlock
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n')
}

const sourceOf = (repositoryPath) => readFileSync(path.join(ROOT, repositoryPath), 'utf8')

// ───────────────────────────── T1 阈值单一来源 ─────────────────────────────

test('T1 阈值只有一个来源：limits.ts 的 1000ms / 4096B，判定模块只引用不写数字', () => {
  assert.equal(limits.STREAM_CHECKPOINT_MS, 1000)
  assert.equal(limits.STREAM_CHECKPOINT_BYTES, 4096)
  assert.deepEqual(checkpoint.DEFAULT_CHECKPOINT_THRESHOLDS, {
    ms: limits.STREAM_CHECKPOINT_MS,
    bytes: limits.STREAM_CHECKPOINT_BYTES,
  })
  // 负向：判定模块里再来一份裸字面量就会与上面这条脱钩，所以直接禁掉。
  const source = stripComments(sourceOf('src/services/chat/protection/streamCheckpoint.ts'))
  assert.equal(/\b1000\b/.test(source), false, 'streamCheckpoint.ts 里不许再写 1000')
  assert.equal(/\b4096\b/.test(source), false, 'streamCheckpoint.ts 里不许再写 4096')
})

// ───────────────────────────── T2 4 KiB 先到 ─────────────────────────────

test('T2 4KiB 先到：一次灌进 4096 字节、只过了 100ms 也必须落盘（reason=bytes）', () => {
  const decision = checkpoint.decideCheckpoint(checkpoint.noCheckpointProgress(), {
    bytes: limits.STREAM_CHECKPOINT_BYTES,
    elapsedMs: 100,
  })
  assert.equal(decision.write, true)
  assert.equal(decision.reason, 'bytes')
  assert.deepEqual(decision.counters, { pendingMs: 0, pendingBytes: 0 }, '落盘后累计量归零')
  // 边界：少一个字节且时间没到 → 不许写（阈值不是「大于等于 4K 就算了」的模糊口径）。
  const below = checkpoint.decideCheckpoint(checkpoint.noCheckpointProgress(), {
    bytes: limits.STREAM_CHECKPOINT_BYTES - 1,
    elapsedMs: limits.STREAM_CHECKPOINT_MS - 1,
  })
  assert.equal(below.write, false)
  assert.equal(below.reason, 'none')
})

// ───────────────────────────── T3 1s 先到 ─────────────────────────────

test('T3 1s 先到：慢速小包攒够 1000ms 就落盘，即使字节数远不到 4KiB', () => {
  let counters = checkpoint.noCheckpointProgress()
  const seen = []
  for (let i = 0; i < 3; i += 1) {
    const decision = checkpoint.decideCheckpoint(counters, { bytes: 1000, elapsedMs: 400 })
    seen.push(decision)
    counters = decision.counters
  }
  assert.deepEqual(seen.map((d) => d.write), [false, false, true], '前两次攒、第三次到 1s 才落')
  assert.deepEqual(seen[1].counters, { pendingMs: 800, pendingBytes: 2000 }, '累计量必须接回去')
  assert.equal(seen[2].reason, 'ms')
  // 负向对照的一半：这 3 个 tick 一共只有 3000 字节，字节条件从头到尾都没成立。
  assert.ok(3000 < limits.STREAM_CHECKPOINT_BYTES)
})

// ───────────────────────────── T4 同时到达 ─────────────────────────────

test('T4 同一 tick 两条都到（1.2s + 8KiB）→ 判 bytes，且这个 tie-break 是显式口径', () => {
  const decision = checkpoint.decideCheckpoint(checkpoint.noCheckpointProgress(), {
    bytes: 8192,
    elapsedMs: 1200,
  })
  assert.equal(decision.write, true)
  assert.equal(decision.reason, 'bytes')
})

// ───────────────────────────── T5 未到阈值 ─────────────────────────────

test('T5 未到阈值：不写、继续累计，且不改入参（纯函数，调用方可安全地留着上一次的 counters）', () => {
  const counters = { pendingMs: 300, pendingBytes: 700 }
  const decision = checkpoint.decideCheckpoint(counters, { bytes: 300, elapsedMs: 200 })
  assert.equal(decision.write, false)
  assert.deepEqual(decision.counters, { pendingMs: 500, pendingBytes: 1000 })
  assert.deepEqual(counters, { pendingMs: 300, pendingBytes: 700 }, '入参对象不得被改')
  assert.equal(checkpoint.shouldCheckpoint(decision.counters, { bytes: 0, elapsedMs: 0 }), false)
})

// ───────────────────────────── T6 结束/停止立即提交 ─────────────────────────────

test('T6 结束/停止：还有未落盘字节就强制落一次（forced），已经一致则不写', () => {
  const pending = checkpoint.decideForcedCheckpoint({ pendingMs: 10, pendingBytes: 42 })
  assert.equal(pending.write, true)
  assert.equal(pending.reason, 'forced')
  assert.deepEqual(pending.counters, { pendingMs: 0, pendingBytes: 0 })

  const clean = checkpoint.decideForcedCheckpoint(checkpoint.noCheckpointProgress())
  assert.equal(clean.write, false)
  assert.equal(clean.reason, 'none')
})

// ───────────────────────────── T7 失败关闭 ─────────────────────────────

test('T7 非法输入失败关闭：负增量 / NaN / 零阈值一律抛错，不静默当成「不该写」', () => {
  const base = checkpoint.noCheckpointProgress()
  assert.throws(() => checkpoint.decideCheckpoint(base, { bytes: -1, elapsedMs: 10 }), /tick 含非法值/)
  assert.throws(() => checkpoint.decideCheckpoint(base, { bytes: 10, elapsedMs: Number.NaN }), /tick 含非法值/)
  assert.throws(
    () => checkpoint.decideCheckpoint({ pendingMs: -1, pendingBytes: 0 }, { bytes: 1, elapsedMs: 1 }),
    /counters 含非法值/
  )
  assert.throws(
    () => checkpoint.decideCheckpoint(base, { bytes: 1, elapsedMs: 1 }, { ms: 0, bytes: 4096 }),
    /thresholds 必须为正的有限数/
  )
  assert.throws(() => checkpoint.decideCheckpoint(base, null), /tick 不是对象/)
  // 负向：如果这些值被当成「不写」吞掉，流式正文会永远不落盘，且没有任何报错。
  assert.equal(checkpoint.decideCheckpoint(base, { bytes: 1, elapsedMs: 1 }).write, false, '合法的 1/1 仍然只是攒着')
})

// ───────────────────────────── T8 恢复语义（A19） ─────────────────────────────

test('T8 恢复语义：未提交检查点 ⇒「中断、有 N 字已保存」，且不伪造终态', () => {
  const notice = checkpoint.interruptedStreamNotice('你好🙂')
  assert.equal(notice.interrupted, true)
  assert.equal(notice.status, checkpoint.INTERRUPTED_STREAM_STATUS)
  assert.equal(notice.status, 'interrupted')
  // 码点数而不是 UTF-16 码元数：emoji 只算 1 个字（'你好🙂'.length === 4 会把 N 说大）。
  assert.equal(notice.savedChars, 3)
  assert.equal(notice.detail, '中断，有 3 字已保存')
  // A19 的负向：notice 上不许出现任何终态字段 —— 恢复出来的半截正文不是完成。
  assert.deepEqual(Object.keys(notice).sort(), ['detail', 'interrupted', 'savedChars', 'status'])
  assert.notEqual(notice.status, 'completed')
  assert.throws(() => checkpoint.interruptedStreamNotice(undefined), /不是字符串/)
})

// ───────────────────────────── T9 幂等 ─────────────────────────────

test('T9 重放幂等：同 seq 同内容写两次只有一条', async () => {
  const env = setupOutbox()
  const journal = env.open()
  const first = await journal.append(1, { text: '第一段', at: T })
  const writesAfterFirst = env.log.length
  const second = await journal.append(1, { text: '第一段', at: T })
  assert.equal(first.kind, 'appended')
  assert.equal(second.kind, 'duplicate')
  assert.deepEqual(second.entry, first.entry)

  const replayed = await journal.replay(0)
  assert.equal(replayed.length, 1)
  assert.equal(replayed[0].text, '第一段')
  // 只写了一次盘（第二次连 store.write 都没发生）：幂等不能靠「覆盖成一样的内容」来实现。
  // W13-01 起每次 append 落两次写：正文 JSONL 一行 + 旁路索引（outboxIndexKey，先正文后索引）。
  // 这里钉死第一次恰好是这两次写，第二次（重复）一次写都没有。
  assert.deepEqual(
    env.log.map((item) => item.key),
    [outbox.outboxKey('m-1'), outbox.outboxIndexKey('m-1')],
    '第一次 append：正文一行 + 索引；重复 append 不得再写任何键'
  )
  assert.equal(env.log.length, writesAfterFirst, '重复 append 不得产生任何 store.write')
  assert.match(env.files.get(outbox.outboxKey('m-1')), /^\{.*"kind":"stream-outbox"/)
})

test('T9b 同 seq 不同内容 ⇒ 判冲突抛错，且原文件不动（不许静默覆盖）', async () => {
  const env = setupOutbox()
  const journal = env.open()
  await journal.append(1, { text: '第一段', at: T })
  const before = env.files.get(outbox.outboxKey('m-1'))
  await assert.rejects(journal.append(1, { text: '另一段', at: T }), /seq-conflict:1/)
  assert.equal(env.files.get(outbox.outboxKey('m-1')), before, '冲突时文件必须原样')
})

// ───────────────────────────── T10/T11 序号契约 ─────────────────────────────

test('T10 序号单调：跳号与回退都失败关闭（缺号 = 上次没落盘，不许假装连续）', async () => {
  const env = setupOutbox()
  const journal = env.open()
  await journal.append(1, { text: 'a', at: T })
  await assert.rejects(journal.append(3, { text: 'c', at: T }), /seq-gap:3/)
  await journal.append(2, { text: 'b', at: T })
  await assert.rejects(journal.append(2, { text: 'b2', at: T }), /seq-conflict:2/)
  await assert.rejects(journal.append(0, { text: 'x', at: T }), /seq 必须是 >= 1 的整数/)
  await assert.rejects(journal.append(1.5, { text: 'x', at: T }), /seq 必须是 >= 1 的整数/)
  assert.deepEqual((await journal.replay(0)).map((entry) => entry.text), ['a', 'b'])
})

// ───────────────────────────── T12 校验和 ─────────────────────────────

test('T12 校验和：篡改正文后重放必须抛错，不返回「尽力而为的部分条目」', async () => {
  const env = setupOutbox()
  const journal = env.open()
  await journal.append(1, { text: '原始正文', at: T })
  await journal.append(2, { text: '原始正文追加', at: T })
  const key = outbox.outboxKey('m-1')
  assert.equal((await journal.replay(0)).length, 2)

  env.files.set(key, env.files.get(key).replace('原始正文追加', '被改过的正文'))
  await assert.rejects(journal.replay(0), /checksum-mismatch:2/)
  await assert.rejects(journal.append(3, { text: 'x', at: T }), /checksum-mismatch:2/, '追加前也要核验旧条目')

  // 头都读不懂的（别的 JSONL 被写进同一个键）同样判损坏，而不是当成空 journal 继续写。
  env.files.set(key, '{"kind":"migration-journal"}\n')
  await assert.rejects(journal.replay(0), /header-kind/)
})

// ───────────────────────────── T13 终态提交后清理 ─────────────────────────────

test('T13 终态提交后检查点被清理：commitWith 里写主记录 + 清 journal，之后重放为空', async () => {
  const env = setupOutbox()
  const journal = env.open()
  await journal.append(1, { text: '一段', at: T })
  await journal.append(2, { text: '一段一段', at: T })
  await journal.append(3, { text: '一段一段一段', at: T })
  assert.equal((await journal.replay(0)).length, 3)

  const outcome = await journal.commitWith(async () => {
    await env.store.write('messages', JSON.stringify({ id: 'm-1', text: '一段一段一段' }))
  })
  assert.equal(outcome.removed, 3)
  assert.deepEqual(await journal.replay(0), [], '提交之后检查点已清空')
  // 文件还在、头还在（下次 append 直接续写），而不是被删成「从来没有过」。
  const text = env.files.get(outbox.outboxKey('m-1'))
  assert.match(text, /"kind":"stream-outbox"/)
  assert.equal(text.trim().split('\n').length, 1, '只剩文件头')
  // 主记录确实落盘了（清理的前提是正文已经在主记录里）
  assert.equal(JSON.parse(env.files.get('messages')).text, '一段一段一段')
})

// ───────────────────────────── T14 同事务 ─────────────────────────────

test('T14 同事务：主记录与 journal 清理都在注入的事务里，且顺序是「先主记录、后清理」', async () => {
  const env = setupOutbox()
  const journal = env.open()
  await journal.append(1, { text: '正文', at: T })
  env.log.length = 0

  await journal.commitWith(async () => {
    await env.store.write('messages', '{"id":"m-1"}')
  })
  assert.deepEqual(
    env.log.map((item) => [item.key, item.depth]),
    [
      ['messages', 1],
      [outbox.outboxKey('m-1'), 1],
      // W13-01 旁路索引：清空 journal 后同步重写索引，也必须在同一事务内、排在主记录之后。
      [outbox.outboxIndexKey('m-1'), 1],
    ],
    '所有写都必须在事务内（depth=1），且主记录在前'
  )
})

test('T14b 主记录写失败：journal 原样保留（唯一副本不许被先清掉），错误上抛', async () => {
  const env = setupOutbox()
  const journal = env.open()
  await journal.append(1, { text: '正文', at: T })
  const before = env.files.get(outbox.outboxKey('m-1'))

  await assert.rejects(
    journal.commitWith(async () => {
      await env.store.write('messages', '{"id":"m-1"}')
      throw new Error('主记录写失败')
    }),
    /主记录写失败/
  )
  assert.equal(env.files.get(outbox.outboxKey('m-1')), before, '回滚后检查点还在')
  assert.equal((await journal.replay(0)).length, 1, '恢复路径仍能拿到那一段正文')
})

// ───────────────────────────── T15 负向对照（先到者优先） ─────────────────────────────

test('T15 负向对照：把「先到者优先」退化成「只看时间」，4KiB 用例必须变红', () => {
  // 退化实现：删掉字节分支，只留时间分支（就是最容易写成的那个版本）。
  const timeOnly = (counters, tick, thresholds) => {
    const pendingMs = counters.pendingMs + tick.elapsedMs
    const pendingBytes = counters.pendingBytes + tick.bytes
    if (pendingMs >= thresholds.ms) {
      return { write: true, reason: 'ms', counters: { pendingMs: 0, pendingBytes: 0 } }
    }
    return { write: false, reason: 'none', counters: { pendingMs, pendingBytes } }
  }
  const tick = { bytes: limits.STREAM_CHECKPOINT_BYTES, elapsedMs: 100 }
  const real = checkpoint.decideCheckpoint(checkpoint.noCheckpointProgress(), tick)
  const degraded = timeOnly(checkpoint.noCheckpointProgress(), tick, checkpoint.DEFAULT_CHECKPOINT_THRESHOLDS)
  assert.equal(real.write, true, '真实现：4KiB 到了就落盘')
  assert.equal(degraded.write, false, '退化实现：同一 tick 不落盘 —— 这就是 T2 会红的原因')
  assert.notEqual(real.reason, degraded.reason)

  // 结构断言（防止「代码里删了字节分支、但注释还在」这种情况让上面的用例变绿）：
  const source = stripComments(sourceOf('src/services/chat/protection/streamCheckpoint.ts'))
  const bytesAt = source.indexOf('thresholds.bytes')
  const msAt = source.indexOf('thresholds.ms')
  assert.ok(bytesAt > -1 && msAt > -1, '两条阈值分支都必须真的在代码里')
  assert.ok(bytesAt < msAt, '字节分支必须排在时间分支之前（先到者优先）')
})

// ───────────────────────────── T16 纯逻辑守卫 ─────────────────────────────

test('T16 纯逻辑：两个新模块都不读时钟/不定时/不随机/不碰宿主全局', () => {
  for (const file of [
    'src/services/chat/protection/streamCheckpoint.ts',
    'src/infrastructure/storage/outboxJournal.ts',
  ]) {
    const source = stripComments(sourceOf(file))
    for (const forbidden of [
      /\bDate\b/,
      /\bperformance\b/,
      /\bMath\.random\b/,
      /\bsetTimeout\b/,
      /\bsetInterval\b/,
      /\bnew Function\b/,
      /\bglobalThis\b/,
      /\bwindow\b/,
      /\bdocument\b/,
    ]) {
      assert.equal(forbidden.test(source), false, `${file} 出现了禁止的宿主能力：${forbidden}`)
    }
  }
})
