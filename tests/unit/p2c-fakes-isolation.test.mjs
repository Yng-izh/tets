// [layer: unit | 纯 Node（内存 fake + 门禁脚本子进程），零浏览器零网络 | 耗时: <3s]
//
// P2-c：测试替身剥离 + 门禁回归。
//
// 守四件事（Phase 2 把 `filePortFake.ts` / `secureStoreFake.ts` 搬进 `packages/testing/` 之后）：
//   ① 迁移真的完成：门面（`src/services/platform/*Fake.ts`）与真源的导出符号集合**逐字相同**
//      —— 只迁一半（真源少一个 createMemoryByteStore、门面漏一个类型）在这里当场红；
//   ② 替身行为没被搬坏：写后读到同字节、`remove` 不存在路径视为成功、`list(prefix)` 按**段边界**递归；
//   ③ 包守卫：`packages/testing/package.json` 的 exports 不写 `"./*"` 通配（否则退化成可任意深层导入）；
//   ④ 门禁自检：`check-mono-boundaries.mjs --self-test` 退出码 0（棘轮 + 替身判据都还活着）。
//
// 为什么这些断言值得单独一个文件：迁移类改动的失效方式全是「静默降级」——门面还能 import（门面在）、
// 测试还能跑（跑到的是空实现或少了半个导出）。只有把「符号集合」和「合同行为」同时钉住，迁移才是可回滚的。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

import { ROOT, installResolveHooks, readJson } from '../helpers/contract.mjs'

installResolveHooks()

const facadeFilePort = await import('../../src/services/platform/filePortFake.ts')
const sourceFilePort = await import('../../packages/testing/src/fakes/file-port.ts')
const facadeSecureStore = await import('../../src/services/platform/secureStoreFake.ts')
const sourceSecureStore = await import('../../packages/testing/src/fakes/secure-store.ts')
const { FilePortError } = await import('@jingluo/contracts/files')
const { SecureStoreError } = await import('@jingluo/contracts/security')

// 硬编码清单：真源与门面都必须恰好是这些（多一个少一个都算迁移失败）。
// 类型（`FakeFilePort` / `MemoryByteStore` / `FakeSecureStore`）在运行期被擦除，这里只列值导出。
const FILE_PORT_EXPORTS = ['createFakeFilePort', 'createMemoryByteStore']
const SECURE_STORE_EXPORTS = ['createFakeSecureStore']

const keysOf = (mod) => Object.keys(mod).sort()
const isKind = (error, kind) => error instanceof FilePortError && error.kind === kind

test('门面与真源导出符号集合一致（filePortFake）', () => {
  assert.deepEqual(keysOf(sourceFilePort), FILE_PORT_EXPORTS, '真源导出集合漂了')
  assert.deepEqual(keysOf(facadeFilePort), FILE_PORT_EXPORTS, '门面导出集合漂了')
  // 门面是 `export *`，所以两者必须是同一个函数对象（不是两份实现）
  assert.equal(facadeFilePort.createFakeFilePort, sourceFilePort.createFakeFilePort)
  assert.equal(facadeFilePort.createMemoryByteStore, sourceFilePort.createMemoryByteStore)
})

test('门面与真源导出符号集合一致（secureStoreFake）', () => {
  assert.deepEqual(keysOf(sourceSecureStore), SECURE_STORE_EXPORTS, '真源导出集合漂了')
  assert.deepEqual(keysOf(facadeSecureStore), SECURE_STORE_EXPORTS, '门面导出集合漂了')
  assert.equal(facadeSecureStore.createFakeSecureStore, sourceSecureStore.createFakeSecureStore)
})

test('Fake FilePort 合同：写后读到同字节（且返回副本，不共享引用）', async () => {
  const port = sourceFilePort.createFakeFilePort()
  const payload = new Uint8Array([0, 1, 2, 250, 255])
  await port.writeBytes('dir/sub/x.bin', payload)
  const back = await port.readBytes('dir/sub/x.bin')
  assert.deepEqual([...back], [...payload])
  assert.equal(await port.exists('dir/sub/x.bin'), true)

  // 读出来的必须是副本：改它不该污染仓库里的字节（否则上层「先拿后改」会静默改坏原件）
  back[0] = 99
  assert.deepEqual([...(await port.readBytes('dir/sub/x.bin'))], [...payload])

  // 覆盖写：后写覆盖前写
  await port.writeBytes('dir/sub/x.bin', new Uint8Array([9]))
  assert.deepEqual([...(await port.readBytes('dir/sub/x.bin'))], [9])
})

test('Fake FilePort 合同：remove 不存在路径视为成功；读才报 not_found', async () => {
  const port = sourceFilePort.createFakeFilePort()
  await assert.doesNotReject(port.remove('never/existed.bin'))
  assert.equal(await port.exists('never/existed.bin'), false)
  await assert.rejects(port.readBytes('never/existed.bin'), (error) => isKind(error, 'not_found'))
})

test('Fake FilePort 合同：list(prefix) 按段边界递归，不做前缀字符串匹配', async () => {
  const port = sourceFilePort.createFakeFilePort()
  for (const path of ['dir/b.bin', 'dir/sub/a.bin', 'dir/sub/deep/c.bin', 'dirx/other.bin', 'top.bin']) {
    await port.writeBytes(path, new TextEncoder().encode(path))
  }

  // 段边界：`dirx/other.bin` 不以 `dir/` 开头，不能被 list('dir') 捞出来
  assert.deepEqual(await port.list('dir'), ['dir/b.bin', 'dir/sub/a.bin', 'dir/sub/deep/c.bin'])
  // 递归到底层
  assert.deepEqual(await port.list('dir/sub'), ['dir/sub/a.bin', 'dir/sub/deep/c.bin'])
  // 空 prefix = 全库，按字典序
  assert.deepEqual(await port.list(), ['dir/b.bin', 'dir/sub/a.bin', 'dir/sub/deep/c.bin', 'dirx/other.bin', 'top.bin'])
  // 不存在的目录是空列表，不是错误
  assert.deepEqual(await port.list('nope'), [])
})

test('Fake SecureStore 合同：set 后 get 到同值，remove 幂等，损坏态报 corrupt', async () => {
  const store = sourceSecureStore.createFakeSecureStore()
  assert.equal(await store.get('token'), null)
  await store.set('token', 'v1')
  assert.equal(await store.get('token'), 'v1')
  await store.remove('token')
  await assert.doesNotReject(store.remove('token'))
  assert.equal(await store.get('token'), null)

  // 损坏态（注入的故障面）：读 corrupt，写一次即恢复
  await store.set('token', 'v2')
  store.corrupt('token')
  await assert.rejects(store.get('token'), (error) => error instanceof SecureStoreError)
  await store.set('token', 'v3')
  assert.equal(await store.get('token'), 'v3')

  // 入参校验：空 key / 非字符串 value 是 TypeError（契约层的 assert*）
  await assert.rejects(store.set('', 'x'), (error) => error instanceof TypeError)
  await assert.rejects(store.set('k', 123), (error) => error instanceof TypeError)
})

test('包守卫：packages/testing 的 exports 只开具体子路径，不含 "./*" 通配', () => {
  const pkg = readJson('packages/testing/package.json')
  assert.equal(pkg.name, '@jingluo/testing')
  assert.equal(pkg.private, true, '测试替身包必须是 private（不许发布）')
  assert.equal(pkg.type, 'module')
  assert.deepEqual(
    Object.keys(pkg.exports).sort(),
    ['./fakes/file-port', './fakes/secure-store'],
    'exports 只允许这两个 fake 子路径',
  )
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    assert.ok(!subpath.includes('*'), `禁止通配导出：${subpath}`)
    assert.ok(String(target).startsWith('./src/'), `导出必须落到 ./src/ 下：${subpath} → ${target}`)
  }
  // matrixNote 必须把「谁不许 import 本包」写死在包里（不能只写在文档里）
  assert.match(pkg.matrixNote, /MONO-NO-FAKE-IN-PROD/)
  assert.match(pkg.matrixNote, /Phase 5/)
})

test('门禁自检：check-mono-boundaries.mjs --self-test 退出 0', () => {
  const result = spawnSync(process.execPath, ['scripts/check-mono-boundaries.mjs', '--self-test'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, `self-test 失败：\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /✓ self-test/)
})

test('负控：导出集合漂移必须被抓住（证明一致性断言不是空跑）', () => {
  // 漏项：真源有 2 个导出，门面只剩 1 个
  const drifted = { createFakeFilePort: sourceFilePort.createFakeFilePort }
  assert.throws(() => assert.deepEqual(keysOf(drifted), FILE_PORT_EXPORTS))
  // 多项：门面里又长回一份旧实现（迁移没删干净）
  const extra = { ...sourceFilePort, legacyMemoryStore: () => ({}) }
  assert.throws(() => assert.deepEqual(keysOf(extra), FILE_PORT_EXPORTS))
})
