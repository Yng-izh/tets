// [layer: unit | 纯 Node（注入假 storage / 假 cipher），零浏览器零网络 | 耗时: <1s]
//
// P3-d：SecureStorePort 合同。同一套检查跑在三个主体上：
//   fake、Web 适配器（明文）、Web 适配器（带注入的 cipher）。
// 合同覆盖：空值、覆盖写、并发写后写覆盖、损坏值分类为 corrupt（不抛未分类异常）、
// 不可用/被拒分类、非法参数。负控：故意写错的实现必须让合同变红。
// 原生 Keystore/Keychain 实现本机无法验证，不在本文件范围（BLOCKED，见报告）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installResolveHooks } from '../helpers/contract.mjs'

installResolveHooks()

const { SecureStoreError } = await import('../../src/services/platform/secureStore.ts')
const { createWebSecureStore } = await import('../../src/services/platform/secureStoreWeb.ts')
const { createFakeSecureStore } = await import('../../src/services/platform/secureStoreFake.ts')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const isKind = (kind) => (error) => error instanceof SecureStoreError && error.kind === kind
const sorted = (list) => [...list].sort()

// 合同检查：名字 → (subject) => Promise。subject = { store, corrupt(key), breakWith(kind) }
const checks = {
  'missing-key-is-null': async ({ store }) => {
    assert.equal(await store.get('nope'), null)
  },
  'empty-string-roundtrip': async ({ store }) => {
    await store.set('k', '')
    assert.equal(await store.get('k'), '')
    assert.deepEqual(await store.keys(), ['k'])
  },
  'overwrite-replaces': async ({ store }) => {
    await store.set('k', 'v1')
    await store.set('k', 'v2')
    assert.equal(await store.get('k'), 'v2')
    assert.deepEqual(await store.keys(), ['k'])
  },
  'unicode-and-large-value': async ({ store }) => {
    const big = '密钥🔑'.repeat(40_000)
    await store.set('big', big)
    await store.set('nul', 'a\u0000b')
    assert.equal(await store.get('big'), big)
    assert.equal(await store.get('nul'), 'a\u0000b')
  },
  'remove-and-keys': async ({ store }) => {
    assert.deepEqual(await store.keys(), [])
    await store.set('a', '1')
    await store.set('b', '2')
    assert.deepEqual(sorted(await store.keys()), ['a', 'b'])
    await store.remove('a')
    await store.remove('never-existed')
    assert.equal(await store.get('a'), null)
    assert.equal(await store.get('b'), '2')
    assert.deepEqual(await store.keys(), ['b'])
  },
  'concurrent-last-write-wins': async ({ store }) => {
    await Promise.all([store.set('k', 'a'), store.set('k', 'b'), store.set('k', 'c')])
    assert.equal(await store.get('k'), 'c')
    await Promise.all([store.set('k', 'd'), store.remove('k')])
    assert.equal(await store.get('k'), null)
    await Promise.all([store.remove('k'), store.set('k', 'e')])
    assert.equal(await store.get('k'), 'e')
  },
  'corrupt-value-is-classified': async ({ store, corrupt }) => {
    await store.set('bad', 'x')
    await store.set('good', 'y')
    await corrupt('bad')
    await assert.rejects(store.get('bad'), isKind('corrupt'))
    assert.equal(await store.get('good'), 'y')
    assert.ok((await store.keys()).includes('bad'))
    await store.set('bad', 'repaired')
    assert.equal(await store.get('bad'), 'repaired')
    await corrupt('bad')
    await store.remove('bad')
    assert.equal(await store.get('bad'), null)
  },
  'invalid-arguments-rejected': async ({ store }) => {
    await assert.rejects(store.get(''), TypeError)
    await assert.rejects(store.set('', 'v'), TypeError)
    await assert.rejects(store.set('k', 1), TypeError)
    await assert.rejects(store.set('k', null), TypeError)
    await assert.rejects(store.remove(''), TypeError)
    assert.deepEqual(await store.keys(), [])
  },
  'unavailable-is-classified': async ({ store, breakWith }) => {
    breakWith('unavailable')
    for (const op of [() => store.get('k'), () => store.set('k', 'v'), () => store.remove('k'), () => store.keys()]) {
      await assert.rejects(op(), isKind('unavailable'))
    }
  },
  'denied-is-classified': async ({ store, breakWith }) => {
    breakWith('denied')
    for (const op of [() => store.get('k'), () => store.set('k', 'v'), () => store.remove('k'), () => store.keys()]) {
      await assert.rejects(op(), isKind('denied'))
    }
  },
  'recovers-after-fault-cleared': async ({ store, breakWith }) => {
    await store.set('k', 'v')
    breakWith('unavailable')
    await assert.rejects(store.get('k'), isKind('unavailable'))
    breakWith(null)
    assert.equal(await store.get('k'), 'v')
  },
}

const runContract = async (makeSubject) => {
  const failed = []
  for (const [name, check] of Object.entries(checks)) {
    try {
      await check(await makeSubject())
    } catch (error) {
      failed.push({ name, error })
    }
  }
  return failed
}
const describeFailures = (failed) => failed.map((item) => `${item.name}: ${item.error.message}`).join('\n')

// 假 storage：getItem/setItem/removeItem/key/length 同 Web Storage；可注入故障（按 DOMException 名）
const createMemoryStorage = () => {
  const map = new Map()
  let fault = null
  const guard = () => {
    if (fault) throw Object.assign(new Error('storage fault'), { name: fault })
  }
  return {
    getItem: (key) => (guard(), map.has(key) ? map.get(key) : null),
    setItem: (key, value) => (guard(), void map.set(key, String(value))),
    removeItem: (key) => (guard(), void map.delete(key)),
    key: (index) => (guard(), [...map.keys()][index] ?? null),
    get length() {
      guard()
      return map.size
    },
    raw: map,
    failWith: (name) => void (fault = name),
  }
}

// 假 cipher：base64 + 标签；encrypt 按调用序号倒置延迟（先发的更慢），逼出乱序写
const createTestCipher = () => {
  let calls = 0
  return {
    async encrypt(plain) {
      await sleep(Math.max(0, 30 - 10 * calls++))
      return `enc:${Buffer.from(plain, 'utf8').toString('base64')}`
    },
    async decrypt(blob) {
      if (!blob.startsWith('enc:')) throw new Error('bad tag')
      return Buffer.from(blob.slice(4), 'base64').toString('utf8')
    },
  }
}

const FAULT_NAME = { unavailable: 'InvalidStateError', denied: 'SecurityError' }
const webSubject = (withCipher) => () => {
  const storage = createMemoryStorage()
  const store = createWebSecureStore({ storage, prefix: 'sec:', cipher: withCipher ? createTestCipher() : undefined })
  return {
    store,
    corrupt: (key) => storage.raw.set(`sec:${key}`, withCipher ? 'c1:garbage' : 'garbage'),
    breakWith: (kind) => storage.failWith(kind === null ? null : FAULT_NAME[kind]),
  }
}
const fakeSubject = () => {
  const store = createFakeSecureStore()
  return { store, corrupt: (key) => store.corrupt(key), breakWith: (kind) => store.failWith(kind) }
}

// 负控：在真 fake 上各改坏一处，合同必须点名变红
const brokenSubject = (patch) => () => {
  const base = fakeSubject()
  return { ...base, store: { get: (k) => base.store.get(k), set: (k, v) => base.store.set(k, v), remove: (k) => base.store.remove(k), keys: () => base.store.keys(), ...patch(base.store) } }
}
const NEGATIVE = {
  // N1：set 遇到已有 key 就丢弃（覆盖写失效）
  'neg-no-overwrite': brokenSubject((real) => ({
    set: async (key, value) => ((await real.keys()).includes(key) ? undefined : real.set(key, value)),
  })),
  // N2：损坏值抛出未分类 Error（不是 SecureStoreError）
  'neg-unclassified-corrupt': brokenSubject((real) => ({
    get: (key) => real.get(key).catch((error) => { throw new Error(`boom: ${error.message}`) }),
  })),
  // N3：先发的写后落地（并发乱序）
  'neg-reordered-writes': brokenSubject((real) => {
    let calls = 0
    return { set: async (key, value) => { await sleep(Math.max(0, 30 - 10 * calls++)); return real.set(key, value) } }
  }),
  // N4：空串当成不存在
  'neg-empty-as-null': brokenSubject((real) => ({
    get: async (key) => ((await real.get(key)) === '' ? null : real.get(key)),
  })),
}
const EXPECT_RED = {
  'neg-no-overwrite': 'overwrite-replaces',
  'neg-unclassified-corrupt': 'corrupt-value-is-classified',
  'neg-reordered-writes': 'concurrent-last-write-wins',
  'neg-empty-as-null': 'empty-string-roundtrip',
}

for (const [label, make] of [['fake', fakeSubject], ['web-plain', webSubject(false)], ['web-cipher', webSubject(true)]]) {
  test(`SecureStore 合同：${label} 全部通过`, async () => {
    const failed = await runContract(make)
    assert.equal(failed.length, 0, describeFailures(failed))
  })
}

test('SecureStore 合同负控：故意写错的实现必须让对应检查变红', async () => {
  for (const [label, make] of Object.entries(NEGATIVE)) {
    const failed = await runContract(make)
    assert.ok(
      failed.some((item) => item.name === EXPECT_RED[label]),
      `${label} 应让 ${EXPECT_RED[label]} 变红，实际红：[${failed.map((item) => item.name).join(', ')}]`
    )
  }
})

test('Web 适配器：前缀隔离、密文不含明文、篡改与标签错配归为 corrupt', async () => {
  const storage = createMemoryStorage()
  storage.setItem('other:foreign', 'x')
  const secret = 'sk-very-secret-value'
  const store = createWebSecureStore({ storage, prefix: 'sec:', cipher: createTestCipher() })
  await store.set('api', secret)
  assert.deepEqual(await store.keys(), ['api'])
  assert.ok(![...storage.raw.values()].some((value) => value.includes(secret)), '存储里不得出现明文')
  storage.raw.set('sec:plain', 'p1:legacy-plaintext')
  await assert.rejects(store.get('plain'), isKind('corrupt'))
  await assert.rejects(createWebSecureStore({ storage: null }).get('k'), isKind('unavailable'))
  const plain = createWebSecureStore({ storage: createMemoryStorage(), prefix: 'sec:' })
  await plain.set('k', 'v')
  assert.equal(await plain.get('k'), 'v')
})
