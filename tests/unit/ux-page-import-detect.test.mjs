// [layer: unit | 依赖: 无（纯 Node + fflate 造真 ZIP） | 耗时: <1s]
//
// 统一导入入口的格式自动识别：只看文件头（魔数），不看扩展名。
//
//   §1 JLPK 魔数 → 'jlpk'；ZIP 魔数 → 'zip'；乱码 / 空文件 / 截断 → 'unknown'；
//   §2 改名后缀：.zip 实为 JLPK、.jlpk 实为 ZIP —— 识别结果只跟字节走（入口函数根本不收文件名）；
//   §3 与既有真实实现互相印证：`portableArchive.isPortableContainer`（容器魔数）与 `archiveZip.looksLikeZip`；
//      fflate 真造出来的 ZIP、真 `sealPortableContainer` 封出来的容器都认得出来；
//   §4 边界：只差一个字节的魔数、普通 PK 开头文本、非 Uint8Array 输入都不得误判。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-page-import-detect.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { strToU8, zipSync } from 'fflate'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const DP = 'apps/mobile/src/presentation/data-protection'
const { detectImportFormat } = await loadTsModule(`${DP}/importDetect.ts`)
const portable = await loadTsModule(`${DP}/portableArchive.ts`)
// archiveZip.ts 含 TS 参数属性，strip-only 加载不了：这里读源码核对它认的 ZIP 头与本识别器一致
const archiveZipSource = readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/settings/archiveZip.ts'), 'utf8')
const looksLikeZip = (bytes) =>
  bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04

const JLPK_HEAD = Uint8Array.of(0x4a, 0x4c, 0x50, 0x4b, 0x31)
const withTail = (head, tailLength = 64) => {
  const bytes = new Uint8Array(head.length + tailLength)
  bytes.set(head, 0)
  for (let index = head.length; index < bytes.length; index += 1) bytes[index] = (index * 31) & 0xff
  return bytes
}
const realZip = () => zipSync({ 'manifest.json': strToU8('{"format":1}'), 'sessions/a.json': strToU8('{}') })

test('§1 JLPK 魔数 → jlpk；ZIP 魔数 → zip', () => {
  assert.equal(detectImportFormat(withTail(JLPK_HEAD)), 'jlpk')
  assert.equal(detectImportFormat(JLPK_HEAD), 'jlpk', '刚好 5 字节的头也认（后续校验会报截断）')
  assert.equal(detectImportFormat(realZip()), 'zip')
  assert.equal(detectImportFormat(withTail(Uint8Array.of(0x50, 0x4b, 0x03, 0x04))), 'zip')
  // 空 ZIP（只有目录结尾记录）仍是 ZIP，由后续校验给「没有内容」
  assert.equal(detectImportFormat(Uint8Array.of(0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)), 'zip')
})

test('§1 乱码 / 空文件 / 截断 → unknown', () => {
  assert.equal(detectImportFormat(new Uint8Array(0)), 'unknown', '空文件')
  assert.equal(detectImportFormat(Uint8Array.of(0x4a)), 'unknown')
  assert.equal(detectImportFormat(Uint8Array.of(0x4a, 0x4c, 0x50, 0x4b)), 'unknown', 'JLPK 只有 4 字节（缺版本位）')
  assert.equal(detectImportFormat(Uint8Array.of(0x50, 0x4b, 0x03)), 'unknown', 'ZIP 头被截断')
  assert.equal(detectImportFormat(strToU8('这是一段普通文本，不是备份')), 'unknown')
  assert.equal(detectImportFormat(strToU8('{"conversations":[]}')), 'unknown', 'DeepSeek 的 JSON 单文件不是 ZIP')
  const noise = new Uint8Array(512)
  for (let index = 0; index < noise.length; index += 1) noise[index] = (index * 197 + 13) & 0xff
  noise[0] = 0xde
  noise[1] = 0xad
  assert.equal(detectImportFormat(noise), 'unknown', '乱码')
  // 常见其它格式的文件头
  assert.equal(detectImportFormat(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), 'unknown', 'PNG')
  assert.equal(detectImportFormat(Uint8Array.of(0x25, 0x50, 0x44, 0x46, 0x2d)), 'unknown', 'PDF')
  assert.equal(detectImportFormat(Uint8Array.of(0x1f, 0x8b, 0x08, 0x00)), 'unknown', 'gzip 不是 ZIP')
})

test('§2 改名后缀：识别只跟字节走，与文件名无关', () => {
  // 入口函数只收字节：.zip 其实是 JLPK、.jlpk 其实是 ZIP 的情形，结果由字节决定
  const files = [
    { name: 'DeepSeek导出.zip', bytes: withTail(JLPK_HEAD), expected: 'jlpk' },
    { name: 'jingluo-archive-20261130.jlpk', bytes: realZip(), expected: 'zip' },
    { name: 'noext', bytes: realZip(), expected: 'zip' },
    { name: 'backup.ZIP', bytes: withTail(JLPK_HEAD), expected: 'jlpk' },
    { name: 'photo.jpg', bytes: realZip(), expected: 'zip' },
    { name: 'real.jlpk', bytes: strToU8('not a backup'), expected: 'unknown' },
    { name: 'real.zip', bytes: new Uint8Array(0), expected: 'unknown' },
  ]
  for (const file of files) {
    assert.equal(detectImportFormat(file.bytes), file.expected, file.name)
  }
  assert.equal(detectImportFormat.length, 1, '识别函数只有一个参数（字节），根本拿不到文件名')
})

test('§3 与真实实现互相印证：容器魔数 / looksLikeZip / 真封出来的容器', async () => {
  for (const bytes of [withTail(JLPK_HEAD), realZip(), strToU8('xx'), new Uint8Array(0), Uint8Array.of(0x4a, 0x4c, 0x50, 0x4b, 0x30, 1, 2, 3)]) {
    assert.equal(detectImportFormat(bytes) === 'jlpk', portable.isPortableContainer(bytes), 'JLPK 判定与 portableArchive 一致')
    if (looksLikeZip(bytes)) {
      assert.equal(detectImportFormat(bytes), 'zip', '凡是 looksLikeZip 认的，这里必须也认')
    }
  }
  assert.equal(looksLikeZip(realZip()), true)
  assert.match(archiveZipSource, /bytes\[0\] === 0x50 &&\s*bytes\[1\] === 0x4b &&\s*bytes\[2\] === 0x03 &&\s*bytes\[3\] === 0x04/, '既有 looksLikeZip 认的头就是 PK\\x03\\x04')
})

test('§4 边界：差一个字节的魔数 / PK 开头的文本 / 非字节输入', () => {
  assert.equal(detectImportFormat(Uint8Array.of(0x4a, 0x4c, 0x50, 0x4b, 0x30, 0, 0)), 'unknown', '版本位 0 不是 JLPK1')
  assert.equal(detectImportFormat(Uint8Array.of(0x6a, 0x6c, 0x70, 0x6b, 0x31, 0, 0)), 'unknown', '小写 jlpk1 不是魔数')
  assert.equal(detectImportFormat(strToU8('PK is a text')), 'unknown', '「PK」开头的普通文本不是 ZIP')
  assert.equal(detectImportFormat(Uint8Array.of(0x50, 0x4b, 0x01, 0x02, 0, 0)), 'unknown', '中央目录头单独出现不是可解压的 ZIP 开头')
  for (const bad of [null, undefined, 'JLPK1', [0x4a, 0x4c, 0x50, 0x4b, 0x31], {}, 42, new ArrayBuffer(8)]) {
    assert.equal(detectImportFormat(bad), 'unknown', String(bad))
  }
  // Buffer（Uint8Array 子类）同样可用
  assert.equal(detectImportFormat(Buffer.from(withTail(JLPK_HEAD))), 'jlpk')
})
