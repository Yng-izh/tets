// [layer: unit | 纯 Node（注入内存 legacy + Web 适配器 / fake 端口），零浏览器、零网络 | 耗时: <1s]
//
// W4-G：`SecureCredential`（凭据从旧明文位置搬进 SecureStorePort 的那一层）。
//
// 这里锁的是**行为口径**，不是实现细节：
//   [A1] 迁移：明文 → 介质 → 清明文，Key 一个字不变（介质里的值是同一把）
//   [A2][A3] 可重入：跑两遍 / 并发两遍，结果一致、介质只有一份、不复活明文
//   [A4][A6] 失败关闭：介质出问题就**不动**旧值（用户不会丢 Key），失败如实分类
//   [A5] 唯一的自愈：介质里的值损坏 + 旧明文还在 → 用旧明文重写
//   [A7][A8] 介质诚实：OS 托管 → 明文一律不写；不比明文强 → 镜像照写（兼容，不是加固）
//   [A9] 写进去读不回来 ≠ 成功（否则明文会被清掉、Key 就真丢了）
//   [A10][A11] 清除 / 迁移途中的新写入不被旧明文覆盖
//
// 明确不在本文件范围：真机 Keystore / iOS Keychain（本机无真机、无原生实现，BLOCKED）。
// Web 介质「明文换位置、不是加密」这件事在 [A1] 里有**正向断言**，不是只在注释里写写。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installResolveHooks } from '../helpers/contract.mjs'

installResolveHooks()

const { createSecureCredential } = await import('../../src/services/platform/secureCredential.ts')
const { createFakeSecureStore } = await import('../../src/services/platform/secureStoreFake.ts')
const { createWebLocalSecureBackend, SECURE_STORE_PREFIX } = await import(
  '../../src/services/platform/secureStoreSelection.ts'
)

const LEGACY_KEY = 'chat-demo:api-key'
const SECURE_KEY = 'api-key'
const OLD_KEY = 'sk-live-legacy-0123456789abcd'
const NEW_KEY = 'sk-live-rotated-0123456789wxyz'

/** 内存版 StorageLike / LegacyTextStore（两个接口的成员是并集，一份实现够用） */
const memoryText = (seed = {}) => {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
    key: (index) => [...map.keys()][index] ?? null,
    get length() {
      return map.size
    },
  }
}

/** OS 托管介质的替身：fake 端口 + 'os-protected'。真实 Keystore/Keychain 实现本机不存在（BLOCKED）。 */
const fakeOsBackend = (port) => ({ port, protection: 'os-protected', name: 'fake-keystore' })

const makeCredential = ({ seed = {}, port = null } = {}) => {
  const legacy = memoryText(seed)
  const storage = memoryText()
  const backend = port === null ? createWebLocalSecureBackend(storage) : { port, protection: 'plain-storage', name: 'fake-port' }
  const results = []
  const credential = createSecureCredential({
    backend,
    secureKey: SECURE_KEY,
    legacyKey: LEGACY_KEY,
    legacy,
    onResult: (result) => results.push(result),
  })
  return { credential, legacy, storage, backend, results }
}

test('[A1] 迁移：明文 → 介质 → 清明文，Key 一个字不变', async () => {
  const { credential, legacy, storage, backend } = makeCredential({ seed: { [LEGACY_KEY]: OLD_KEY } })

  // 迁移之前：同步读回落到旧明文 —— 这正是改动前的行为，老用户不会「升级后 Key 没了」
  assert.equal(credential.read(), OLD_KEY)

  const result = await credential.migrate()
  assert.equal(result.status, 'migrated')
  assert.equal(result.legacyRetained, undefined, '成功路径不该有「旧值还留着」的标记')

  assert.equal(await backend.port.get(SECURE_KEY), OLD_KEY, '介质里是同一把 Key')
  assert.equal(legacy.getItem(LEGACY_KEY), null, '迁移成功后明文残留必须清掉')
  assert.equal(credential.read(), OLD_KEY, '镜像接管之后读到的还是同一把')

  const raw = storage.getItem(`${SECURE_STORE_PREFIX}${SECURE_KEY}`)
  assert.equal(raw, `p1:${OLD_KEY}`, '落在 chat-demo:secure:api-key')
  // 诚实断言（W4-G 的核心口径）：Web 介质没有加密，密文里直接看得到 Key 原文 ——
  // 这只换了存储位置，不是加固。真提升要等原生 Keystore/Keychain（BLOCKED）。
  assert.ok(raw.includes(OLD_KEY), 'Web 适配器是明文换位置：不是加密，不许当加固讲')
})

test('[A2] 可重入：第二遍不再写、不再清，结论稳定', async () => {
  const { credential, legacy, backend } = makeCredential({ seed: { [LEGACY_KEY]: OLD_KEY } })

  const first = await credential.migrate()
  const second = await credential.migrate()

  assert.equal(first.status, 'migrated')
  assert.equal(second.status, 'hydrated', '第二遍：明文已被清、介质里有值 → 从介质恢复镜像')
  assert.equal(credential.read(), OLD_KEY)
  assert.equal(legacy.getItem(LEGACY_KEY), null, '不许把明文「复活」回去')
  assert.deepEqual(await backend.port.keys(), [SECURE_KEY], '介质里只有一份')
})

test('[A3] 并发两遍：结论与介质一致，不留半截状态', async () => {
  const { credential, legacy, backend } = makeCredential({ seed: { [LEGACY_KEY]: OLD_KEY } })

  const [a, b] = await Promise.all([credential.migrate(), credential.migrate()])
  for (const result of [a, b]) {
    assert.ok(
      result.status === 'migrated' || result.status === 'already-migrated',
      `并发迁移的合法结论只有 migrated / already-migrated，实际 ${result.status}`
    )
  }
  assert.equal(credential.read(), OLD_KEY)
  assert.equal(legacy.getItem(LEGACY_KEY), null)
  assert.deepEqual(await backend.port.keys(), [SECURE_KEY])
})

test('[A4] 失败关闭：介质写不进 → 旧明文原样留着，read() 照样是那把 Key', async () => {
  const port = createFakeSecureStore()
  port.failWith('unavailable')
  const { credential, legacy, results } = makeCredential({ seed: { [LEGACY_KEY]: OLD_KEY }, port })

  const result = await credential.migrate()

  assert.equal(result.status, 'failed')
  assert.equal(result.kind, 'unavailable')
  assert.equal(result.legacyRetained, true, '必须如实报告「旧值还在」，这是失败关闭的证据')
  assert.equal(legacy.getItem(LEGACY_KEY), OLD_KEY, '不许清掉用户手里唯一的 Key')
  assert.equal(credential.read(), OLD_KEY, '这一轮照样能发消息')
  assert.deepEqual(results.map((item) => item.status), ['failed'], '失败不许被静默吞掉')
})

test('[A5] 唯一的自愈：介质里的值损坏 + 旧明文还在 → 用旧明文重写介质', async () => {
  const port = createFakeSecureStore()
  await port.set(SECURE_KEY, 'previous-value')
  port.corrupt(SECURE_KEY)
  const { credential, legacy } = makeCredential({ seed: { [LEGACY_KEY]: OLD_KEY }, port })

  const result = await credential.migrate()

  assert.equal(result.status, 'migrated', '损坏的值被旧明文覆盖修好（不是把用户挡在门外）')
  assert.equal(await port.get(SECURE_KEY), OLD_KEY)
  assert.equal(legacy.getItem(LEGACY_KEY), null)
})

test('[A6] 介质读不出来 + 没有明文可迁 → failed（不清任何东西，也没什么可清）', async () => {
  const port = createFakeSecureStore()
  port.failWith('denied')
  const { credential, legacy } = makeCredential({ port })

  const result = await credential.migrate()

  assert.equal(result.status, 'failed')
  assert.equal(result.kind, 'denied')
  assert.equal(result.legacyRetained, false, '本来就没有旧值：不许假装「保住了」')
  assert.equal(credential.read(), '', '读不到就是空串（与改动前同一口径）')
  assert.equal(legacy.getItem(LEGACY_KEY), null)
})

test('[A7] 介质换成 OS 托管后：明文一律不写，历史残留同一个 tick 就清掉', async () => {
  const port = createFakeSecureStore()
  const legacy = memoryText({ [LEGACY_KEY]: OLD_KEY })
  const credential = createSecureCredential({
    backend: fakeOsBackend(port),
    secureKey: SECURE_KEY,
    legacyKey: LEGACY_KEY,
    legacy,
  })
  assert.equal(credential.mirrorsPlaintext(), false, 'OS 托管介质不该再写明文镜像')

  credential.write(NEW_KEY)
  assert.equal(credential.read(), NEW_KEY, '同步镜像立刻生效')
  assert.equal(legacy.getItem(LEGACY_KEY), null, '明文必须在同一个 tick 清掉，不许「稍后」')

  await credential.flush()
  assert.equal(await port.get(SECURE_KEY), NEW_KEY)
})

test('[A8] 介质不比明文强时：镜像照写 —— 这是兼容，不是加固', async () => {
  const port = createFakeSecureStore()
  const legacy = memoryText()
  const credential = createSecureCredential({
    backend: { port, protection: 'plain-storage', name: 'weak-medium' },
    secureKey: SECURE_KEY,
    legacyKey: LEGACY_KEY,
    legacy,
  })
  assert.equal(credential.mirrorsPlaintext(), true)

  credential.write(NEW_KEY)
  assert.equal(legacy.getItem(LEGACY_KEY), NEW_KEY, '同一个 tick 里旧读点就能读到（回退旧版本也靠它）')

  await credential.flush()
  assert.equal(await port.get(SECURE_KEY), NEW_KEY)
})

test('[A9] 写进去却读不回来 → verify-mismatch，明文不动（别把 Key 丢了）', async () => {
  const base = createFakeSecureStore()
  /** 只坏在「读回来」这一环：set 成功、get 返回别的值 */
  const liar = {
    get: async (key) => {
      const value = await base.get(key)
      return value === null ? null : `${value}-tampered`
    },
    set: (key, value) => base.set(key, value),
    remove: (key) => base.remove(key),
    keys: () => base.keys(),
  }
  const { credential, legacy } = makeCredential({ seed: { [LEGACY_KEY]: OLD_KEY }, port: liar })

  const result = await credential.migrate()

  assert.equal(result.status, 'failed')
  assert.equal(result.kind, 'verify-mismatch')
  assert.equal(legacy.getItem(LEGACY_KEY), OLD_KEY, '回读对不上就不许清明文')
  assert.equal(credential.read(), OLD_KEY)
})

test('[A10] 空串 = 清除：介质删掉、镜像也删掉', async () => {
  const { credential, legacy, backend } = makeCredential({ seed: { [LEGACY_KEY]: OLD_KEY } })
  await credential.migrate()

  credential.write('')
  await credential.flush()

  assert.equal(await backend.port.get(SECURE_KEY), null)
  assert.equal(legacy.getItem(LEGACY_KEY), null)
  assert.equal(credential.read(), '')
})

test('[A11] 迁移途中的新写入：迁移让位，旧明文不许把新 Key 覆盖回去', async () => {
  const base = createFakeSecureStore()
  let release = () => {}
  const gate = new Promise((resolve) => {
    release = resolve
  })
  /** 只让第一次 get 卡住：模拟「迁移还在路上时用户又保存了一次」 */
  const slow = {
    get: async (key) => {
      await gate
      return base.get(key)
    },
    set: (key, value) => base.set(key, value),
    remove: (key) => base.remove(key),
    keys: () => base.keys(),
  }
  const { credential, legacy } = makeCredential({ seed: { [LEGACY_KEY]: OLD_KEY }, port: slow })

  const pending = credential.migrate()
  credential.write(NEW_KEY)
  release()
  const result = await pending

  assert.equal(result.status, 'superseded', '迁移看到更新的写入就该让位')
  await credential.flush()
  assert.equal(await base.get(SECURE_KEY), NEW_KEY, '新 Key 不许被旧明文覆盖')
  assert.equal(credential.read(), NEW_KEY)
  assert.equal(legacy.getItem(LEGACY_KEY), NEW_KEY, '镜像跟着新值走')
})
