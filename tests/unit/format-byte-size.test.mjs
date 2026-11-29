// [layer: unit | 依赖: 无（纯 Node；只调纯函数） | 耗时: <1s]
//
// 字节格式化收敛：全仓只剩 src/utils/formatBytes.ts 一份分档规则。
//
// 钉住四件事：
//   §1 边界值：0 / 1023 / 1024 / 1048575 / 1048576 / 1073741823 / 1073741824 / 5209989120；
//   §2 没有「4969.0 MB」：>= 1024 MB 必须进 GB 档（修复前 5209989120 字节显示成 4969.0 MB）；
//   §3 进位看「显示出来的值」：1048575 不许显示成「1024 KB」，1073741823 不许显示成「1024.0 MB」；
//   §4 各调用点保留自己的导出名与历史写法（无空格 / KiB / 脏值文案），但都走同一份分档。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/format-byte-size.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { formatByteSize } = await loadTsModule('src/utils/formatBytes.ts')
const { formatImportBytes } = await loadTsModule('src/services/chat/history/importLimit.ts')
const { formatBytes } = await loadTsModule('src/features/data-protection/writeSpaceJudge.ts')

const KB = 1024
const MB = 1024 * KB
const GB = 1024 * MB

test('§1 边界值（默认写法：数字与单位之间一个空格）', () => {
  const table = [
    [0, '0 B'],
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [1048575, '1.0 MB'],
    [1048576, '1.0 MB'],
    [1073741823, '1.0 GB'],
    [1073741824, '1.0 GB'],
    [5209989120, '4.9 GB'],
  ]
  for (const [bytes, expected] of table) {
    assert.equal(formatByteSize(bytes), expected, `${bytes} 字节`)
  }
})

test('§2 5209989120 字节显示 4.9 GB，而不是 4969.0 MB', () => {
  const text = formatByteSize(5209989120)
  assert.equal(text, '4.9 GB')
  assert.doesNotMatch(text, /4969/)
  assert.doesNotMatch(text, /MB/)
})

test('§2 GB 档的下沿：1023.9 MB 以内留在 MB，1024 MB 起进 GB', () => {
  assert.equal(formatByteSize(1000 * MB), '1000.0 MB')
  assert.equal(formatByteSize(1023 * MB), '1023.0 MB')
  assert.equal(formatByteSize(1024 * MB), '1.0 GB')
  assert.equal(formatByteSize(10 * GB), '10.0 GB')
})

test('§3 进位按显示值：取整后到 1024 就进下一档，不出现「1024 KB」「1024.0 MB」', () => {
  assert.doesNotMatch(formatByteSize(1048575), /1024/)
  assert.doesNotMatch(formatByteSize(1073741823), /1024/)
  assert.equal(formatByteSize(1048575), '1.0 MB')
  assert.equal(formatByteSize(1073741823), '1.0 GB')
})

test('KB 档：不足 10 KB 保留 1 位小数，其余取整；MB 固定 1 位小数', () => {
  assert.equal(formatByteSize(1536), '1.5 KB')
  assert.equal(formatByteSize(9 * KB), '9.0 KB')
  assert.equal(formatByteSize(10 * KB), '10 KB')
  assert.equal(formatByteSize(512 * KB), '512 KB')
  assert.equal(formatByteSize(10 * MB), '10.0 MB')
  assert.equal(formatByteSize(512 * MB), '512.0 MB')
})

test('TB 档沿用保护页原先的上限单位', () => {
  assert.equal(formatByteSize(1024 * GB), '1.0 TB')
})

test('脏值不抛错：原样回显数字，不编造换算', () => {
  assert.match(formatByteSize(Number.NaN), /NaN/)
  assert.match(formatByteSize(-1), /-1/)
  assert.match(formatByteSize(Number.POSITIVE_INFINITY), /Infinity/)
})

test('§4 导入限额：保持无空格写法，历史单测钉着 205.0MB / 200.0MB', () => {
  assert.equal(formatImportBytes(0), '0B')
  assert.equal(formatImportBytes(1023), '1023B')
  assert.equal(formatImportBytes(1536), '1.5KB')
  assert.equal(formatImportBytes(205 * MB), '205.0MB')
  assert.equal(formatImportBytes(200 * MB), '200.0MB')
  assert.equal(formatImportBytes(5209989120), '4.9GB')
})

test('§4 写盘空间预判：KB 档写 KiB，脏值说「字节」，GB 档生效', () => {
  assert.equal(formatBytes(1536), '1.5 KiB')
  assert.equal(formatBytes(10 * MB), '10.0 MB')
  assert.equal(formatBytes(5209989120), '4.9 GB')
  assert.equal(formatBytes(Number.NaN), 'NaN 字节')
  assert.equal(formatBytes(-5), '-5 字节')
})
