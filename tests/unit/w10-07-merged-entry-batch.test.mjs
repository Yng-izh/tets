// [layer: unit | 纯 Node（起子进程跑合批入口 / run-layer），无浏览器无网络 | 耗时: ~4s]
// W10-07 任务 2：`merged-entry` 合批路径解析修复（W9-06 报的 D5）。
//
// 现象：`node tests/run-layer.mjs unit --only contract-` 合批时每个文件都报
// 「合并批次里登记了不存在的文件：…」，批进程 exit 2，9 个文件全部走单文件兜底，
// 合批等于从来没跑通过（只是被兜底盖住了，看起来是绿的）。
//
// 真因（不是「--only 把不存在的条目带了进来」）：`tests/helpers/merged-entry.mjs` 判绝对路径用的是
// `file.startsWith('/')`，而 run-layer 传进来的是 `path.join(layerDir, basename)` 拼好的**绝对路径**，
// Windows 上是 `C:\…\tests\unit\x.test.mjs` —— 首字符是盘符不是斜杠，于是被当成相对路径又拼到
// ROOT 后面（`<ROOT>\C:\…`），**每一个**文件都「不存在」。修成 `path.isAbsolute` 同时认 POSIX 与盘符。
//
// 本文件守四件事（每条都有负向对照）：
//   1. 回归：`unit --only contract-` 真的合批跑通（exit 0 且 contract-c1~c10 在批内 PASS，不走兜底）；
//   2. 绝对路径条目被接受（盘符形态），相对路径条目也仍然被接受（不许修好一个坏掉另一个）；
//   3. 登记了不存在的文件 → 合批**明确报错 + exit 2**，绝不静默跳过；
//   4. `tests/domain-map.json` 里的登记名必须都能映射到真实文件（塞个假名字进去，合批必须当场拒收）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const MERGED_ENTRY = path.join(ROOT, 'tests/helpers/merged-entry.mjs')
const PRELOAD = path.join(ROOT, 'tests/helpers/injected.mjs')
const RUN_LAYER = path.join(ROOT, 'tests/run-layer.mjs')
const DOMAIN_MAP = path.join(ROOT, 'tests/domain-map.json')

/**
 * 与 `tests/helpers/runtime.mjs` 的 `runMergedBatch` 同一组参数。
 * 少了 `--import injected.mjs` 那一步，批内用例会 `__ENDPOINTS__ is not defined`（构建期注入值）。
 */
const BATCH_ARGS = ['--experimental-transform-types', '--import', pathToFileURL(PRELOAD).href, MERGED_ENTRY]

/**
 * 子进程环境：摘掉 `NODE_TEST_CONTEXT`。
 *
 * 本文件既可能在 run-layer 里跑，也可能被 `node --test tests/unit/…` 直接跑 —— 后者的 runner 会给
 * 子进程塞 `NODE_TEST_CONTEXT`，子进程里的 `node:test` 就改用 v8 序列化 reporter，把 TAP 收尾行
 * 搅成不可解析的二进制碎片。合批结果本来就靠那些收尾行还原，环境不干净等于自带假红。
 */
const CLEAN_ENV = (() => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  return env
})()

const runBatch = (files) =>
  spawnSync(process.execPath, [...BATCH_ARGS, ...files], { cwd: ROOT, encoding: 'utf8', env: CLEAN_ENV, timeout: 120000 })

const runLayer = (args) =>
  spawnSync(process.execPath, [RUN_LAYER, ...args], { cwd: ROOT, encoding: 'utf8', env: CLEAN_ENV, timeout: 240000 })

/* ── 1. 回归：合批真实跑通（不是「兜底跑通」） ──────────────────────────── */

/** 整个文件只跑一次（三个 spawn 加起来约 3s，共享同一份输出）。 */
const CONTRACT_RUN = runLayer(['unit', '--only', 'contract-', '--jobs', '1', '--no-record'])

test('W10-07 合批回归：unit --only contract- exit 0，且 contract-c1~c10 在**批内**全部 PASS', () => {
  const { stdout, stderr, status } = CONTRACT_RUN
  assert.equal(status, 0, `合批必须 exit 0：\n${stdout}\n${stderr}`)

  // 批内的证据是 `<< FILE <相对路径> PASS` 收尾行：只有真并进同一个进程才会有这行
  for (const slug of [
    'contract-c1-releases-schema',
    'contract-c2-select-update',
    'contract-c3-import-limits',
    'contract-c4-order-state',
    'contract-c6-quota-key',
    'contract-c7-download-terminal',
    'contract-c8-gate-negative',
    'contract-c9-email',
    'contract-c10-tri-storage-parity',
  ]) {
    assert.match(
      stdout,
      new RegExp(`<< FILE tests/unit/${slug}\\.test\\.mjs PASS`),
      `${slug} 没有在批内跑成（是不是又退回单文件了？）：\n${stdout.slice(-2000)}`
    )
  }

  // 10 个 contract 文件都得有结局（c5 在 UNIT_SOLO 里，走单文件，但同样得跑）
  const passed = new Set(
    [...stdout.matchAll(/<< PASS tests\/unit\/contract-c(\d+)-[^\s]+/g)].map((match) => Number(match[1]))
  )
  assert.deepEqual([...passed].sort((left, right) => left - right), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

  // 修复前的三种痕迹一条都不许有：条目判不存在 / 批内崩溃 / 单文件兜底
  assert.ok(!stdout.includes('不存在的文件'), `又出现「登记了不存在的文件」：\n${stdout.slice(-2000)}`)
  assert.ok(!stdout.includes('批内崩溃'), `合批又崩了：\n${stdout.slice(-2000)}`)
  assert.ok(!stdout.includes('单文件重跑'), `又触发兜底重跑了（合批没真跑通）：\n${stdout.slice(-2000)}`)
  assert.ok(!stdout.includes('⚠ 批次'), `批次里还有红：\n${stdout.slice(-2000)}`)
})

/* ── 2. 路径形态：绝对（盘符）与相对都要收 ─────────────────────────────── */

const FIXTURE_DIR = mkdtempSync(path.join(tmpdir(), 'w10-07-merged-'))
const writeFixture = (name, title) => {
  const file = path.join(FIXTURE_DIR, name)
  writeFileSync(
    file,
    [`import test from 'node:test'`, `import assert from 'node:assert/strict'`, ``, `test('${title}', () => {`, `  assert.equal(1, 1)`, `})`, ``].join('\n')
  )
  return file
}

test('W10-07 路径形态：绝对路径（Windows 盘符）条目被接受，相对路径条目也仍然被接受', () => {
  const first = writeFixture('probe-a.test.mjs', 'W10-07 探针 A')
  const second = writeFixture('probe-b.test.mjs', 'W10-07 探针 B')

  // 修复前：`C:\…` 不以 `/` 开头 → 被判「不存在」，整批 exit 2
  const absolute = runBatch([first, second])
  assert.equal(absolute.status, 0, `绝对路径条目必须被接受：\n${absolute.stdout}\n${absolute.stderr}`)
  assert.ok(!absolute.stdout.includes('不存在的文件'), absolute.stderr)
  assert.match(absolute.stdout, /<< FILE [^\n]*probe-a\.test\.mjs PASS/)
  assert.match(absolute.stdout, /<< FILE [^\n]*probe-b\.test\.mjs PASS/)
  assert.equal([...absolute.stdout.matchAll(/^<< FILE .* PASS /gm)].length, 2, '两个文件都要有收尾行')

  // 相对路径（run-layer 以外的老调用方）不许因为这次修复而坏掉
  const relative = runBatch(['tests/unit/contract-c4-order-state.test.mjs'])
  assert.equal(relative.status, 0, `相对路径条目必须仍然被接受：\n${relative.stdout}\n${relative.stderr}`)
  assert.match(relative.stdout, /<< FILE tests\/unit\/contract-c4-order-state\.test\.mjs PASS/)
})

/* ── 3. 负向对照：登记了不存在的文件 → 明确报错 + exit 非 0 ─────────────── */

test('W10-07 负向对照：批次里登记了不存在的文件 → 点名报错且 exit 2（不许静默跳过）', () => {
  const gone = path.join(FIXTURE_DIR, 'gone-after-rename.test.mjs')
  assert.ok(!existsSync(gone), '前置：这个文件本来就不存在')

  const result = runBatch([gone])
  assert.equal(result.status, 2, `必须 exit 2（不是 0、也不是 1）：\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stderr, /合并批次里登记了不存在的文件/)
  assert.match(result.stderr, /gone-after-rename\.test\.mjs/)
  assert.match(result.stderr, /解析为/, '报错要带上解析后的绝对路径，否则跨平台对不上号')
  // 一个文件都没跑：不存在就当场退出，不许「跳过它继续跑别人」再报绿
  assert.ok(!result.stdout.includes('<< FILE'), `不该有任何文件被执行：\n${result.stdout}`)
})

/* ── 4. domain-map 登记名 → 实际文件 ───────────────────────────────────── */

const readDomainMap = () => JSON.parse(readFileSync(DOMAIN_MAP, 'utf8'))

/** 登记册里的**文件名条目**（不含 glob 模式）：这些是「名字 → 文件」的硬映射，必须逐个对得上。 */
const registeredFiles = (map) => {
  const entries = new Set()
  for (const domain of map.domains) {
    assert.ok(domain.id && domain.paths, `domain-map 域结构不符：${JSON.stringify(domain).slice(0, 120)}`)
    for (const list of Object.values(domain.paths)) {
      for (const entry of list) {
        if (!entry.includes('*') && !entry.includes('?')) {
          entries.add(entry)
        }
      }
    }
  }
  return [...entries].sort()
}

test('W10-07 domain-map：登记名都能映射到真实文件；塞一个不存在的名字必须被合批当场拒收', () => {
  const map = readDomainMap()
  const honest = registeredFiles(map)
  assert.ok(honest.length > 100, `登记册条目太少（${honest.length}），这条断言会变成摆设`)
  assert.deepEqual(
    honest.filter((file) => !existsSync(path.join(ROOT, file))),
    [],
    'domain-map 里登记了仓库里不存在的文件（改名/删文件忘了同步登记册）'
  )

  // 负向对照：往登记册里塞一个「改了名」的文件名，合批必须拒绝，而不是悄悄少跑一个
  const registered = 'tests/unit/contract-c9-email.test.mjs'
  const stale = 'tests/unit/contract-c9-email-legacy.test.mjs'
  assert.ok(honest.includes(registered), `登记册里找不到 ${registered}（domain-map 被改过结构？）`)
  assert.ok(!existsSync(path.join(ROOT, stale)), '前置：这个文件名必须不存在')
  const mutated = readDomainMap()
  for (const domain of mutated.domains) {
    for (const list of Object.values(domain.paths)) {
      const index = list.indexOf(registered)
      if (index >= 0) {
        list[index] = stale
      }
    }
  }
  const mutatedFile = path.join(FIXTURE_DIR, 'domain-map.mutated.json')
  writeFileSync(mutatedFile, JSON.stringify(mutated, null, 2))

  const staleRegistry = registeredFiles(JSON.parse(readFileSync(mutatedFile, 'utf8')))
  const missing = staleRegistry.filter((file) => !existsSync(path.join(ROOT, file)))
  assert.deepEqual(missing, [stale], `注入后应当恰好一条映射不上：${missing.join(', ')}`)

  // 合批拿到的就是这张表展开出来的计划：不存在的名字必须让它 exit 2 并点名
  const result = runBatch([...missing, ...honest.slice(0, 1).map((file) => path.join(ROOT, file))])
  assert.equal(result.status, 2, `登记了不存在的文件必须 exit 2：\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stderr, /合并批次里登记了不存在的文件/)
  assert.match(result.stderr, /contract-c9-email-legacy\.test\.mjs/)
})
