// [layer: unit | 纯 Node（fake / 内存字节库 / fake-indexeddb），零浏览器零网络 | 耗时: <3s]
//
// P3-d：FilePort 合同。同一套检查跑在三个主体上：
//   fake、Web 适配器 + 内存字节库、Web 适配器 + IDB 字节库（fake-indexeddb，非真机 IDB）。
// 覆盖：空文件/覆盖写/字节拷贝/大文件往返/并发后写覆盖/损坏分类/路径逃逸必拒/故障分类。
// 负控：故意写错的实现必须让对应检查变红。原生 Filesystem/SAF 实现本机无法验证（BLOCKED，见报告）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { IDBFactory } from 'fake-indexeddb'

import { installResolveHooks } from '../helpers/contract.mjs'

installResolveHooks()

const { FilePortError } = await import('../../src/services/platform/filePort.ts')
const { createWebFilePort } = await import('../../src/services/platform/filePortWeb.ts')
const { createIdbByteStore } = await import('../../src/services/platform/filePortIdb.ts')
const { createFakeFilePort, createMemoryByteStore } = await import(
  '../../src/services/platform/filePortFake.ts'
)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const isKind = (kind) => (error) => error instanceof FilePortError && error.kind === kind
const bytesOf = (...values) => Uint8Array.from(values)
// 确定性伪随机字节（LCG）：不依赖 Math.random，失败可复现
const lcgBytes = (length, seed = 1) => {
  const out = new Uint8Array(length)
  let state = seed >>> 0
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    out[i] = state >>> 24
  }
  return out
}
const same = (a, b) => a instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b))

// 合同检查：名字 → (subject) => Promise。subject = { port, corrupt(path), breakWith(kind) }
const checks = {
  'missing-file': async ({ port }) => {
    assert.equal(await port.exists('a/none.bin'), false)
    await assert.rejects(port.readBytes('a/none.bin'), isKind('not_found'))
    await port.remove('a/none.bin')
    assert.deepEqual(await port.list(), [])
  },
  'roundtrip-and-empty-file': async ({ port }) => {
    await port.writeBytes('dir/sub/x.bin', bytesOf(0, 1, 2, 255))
    await port.writeBytes('empty', new Uint8Array(0))
    assert.ok(same(await port.readBytes('dir/sub/x.bin'), bytesOf(0, 1, 2, 255)))
    const empty = await port.readBytes('empty')
    assert.ok(empty instanceof Uint8Array && empty.length === 0)
    assert.equal(await port.exists('empty'), true)
    assert.equal(await port.exists('dir'), false)
  },
  'overwrite-replaces': async ({ port }) => {
    await port.writeBytes('f', bytesOf(1, 2, 3, 4, 5))
    await port.writeBytes('f', bytesOf(9))
    assert.ok(same(await port.readBytes('f'), bytesOf(9)))
    assert.deepEqual(await port.list(), ['f'])
  },
  'bytes-are-copied': async ({ port }) => {
    const input = bytesOf(1, 2, 3)
    await port.writeBytes('f', input)
    input[0] = 99
    const first = await port.readBytes('f')
    assert.ok(same(first, bytesOf(1, 2, 3)), '写入后改输入不得影响库内数据')
    first[1] = 77
    assert.ok(same(await port.readBytes('f'), bytesOf(1, 2, 3)), '改读出结果不得影响库内数据')
  },
  'large-roundtrip': async ({ port }) => {
    const big = lcgBytes(4 * 1024 * 1024 + 3)
    await port.writeBytes('big/archive.bin', big)
    assert.ok(same(await port.readBytes('big/archive.bin'), big), '4MiB 往返必须逐字节一致')
  },
  'list-prefix-segment-bounded': async ({ port }) => {
    for (const path of ['a/x', 'a/b/y', 'ab/z', 'a', 'top']) await port.writeBytes(path, bytesOf(1))
    assert.deepEqual(await port.list('a'), ['a/b/y', 'a/x'])
    assert.deepEqual(await port.list('a/b'), ['a/b/y'])
    assert.deepEqual(await port.list('nope'), [])
    assert.deepEqual(await port.list(''), ['a', 'a/b/y', 'a/x', 'ab/z', 'top'])
    await port.remove('a/x')
    assert.deepEqual(await port.list('a'), ['a/b/y'])
  },
  'path-escape-rejected': async ({ port }) => {
    const bad = ['../x', 'a/../b', 'a/..', '..', '/abs', '/', 'C:/x', 'a//b', 'a/', '', '.', 'a/./b', 'a\\b', 'a\u0000b', '..\\x']
    for (const path of bad) {
      const label = JSON.stringify(path)
      await assert.rejects(port.writeBytes(path, bytesOf(1)), isKind('invalid_path'), `write ${label}`)
      await assert.rejects(port.readBytes(path), isKind('invalid_path'), `read ${label}`)
      await assert.rejects(port.exists(path), isKind('invalid_path'), `exists ${label}`)
      await assert.rejects(port.remove(path), isKind('invalid_path'), `remove ${label}`)
    }
    for (const prefix of ['../x', '/abs', 'a//b', 'a/']) {
      await assert.rejects(port.list(prefix), isKind('invalid_path'), `list ${JSON.stringify(prefix)}`)
    }
    assert.deepEqual(await port.list(), [], '被拒的写不得留下任何文件')
  },
  'path-lookalikes-are-plain-names': async ({ port }) => {
    for (const path of ['..a', 'a..', '%2e%2e/x', '.hidden', '中文/文件 1.bin']) {
      await port.writeBytes(path, bytesOf(7))
      assert.ok(same(await port.readBytes(path), bytesOf(7)), path)
    }
    assert.equal((await port.list()).length, 5)
  },
  'concurrent-last-write-wins': async ({ port }) => {
    await Promise.all([port.writeBytes('k', bytesOf(1)), port.writeBytes('k', bytesOf(2)), port.writeBytes('k', bytesOf(3))])
    assert.ok(same(await port.readBytes('k'), bytesOf(3)))
    await Promise.all([port.writeBytes('k', bytesOf(4)), port.remove('k')])
    assert.equal(await port.exists('k'), false)
    await Promise.all([port.remove('k'), port.writeBytes('k', bytesOf(5))])
    assert.ok(same(await port.readBytes('k'), bytesOf(5)))
  },
  'corrupt-is-classified': async ({ port, corrupt }) => {
    await port.writeBytes('bad', bytesOf(1))
    await port.writeBytes('good', bytesOf(2))
    await corrupt('bad')
    await assert.rejects(port.readBytes('bad'), isKind('corrupt'))
    assert.ok(same(await port.readBytes('good'), bytesOf(2)))
    assert.ok((await port.list()).includes('bad'))
    await port.writeBytes('bad', bytesOf(3))
    assert.ok(same(await port.readBytes('bad'), bytesOf(3)))
    await corrupt('bad')
    await port.remove('bad')
    assert.equal(await port.exists('bad'), false)
  },
  'non-bytes-rejected': async ({ port }) => {
    for (const value of ['text', null, [1, 2], new ArrayBuffer(2)]) {
      await assert.rejects(port.writeBytes('f', value), TypeError)
    }
    assert.deepEqual(await port.list(), [])
  },
  'unavailable-and-denied-classified': async ({ port, breakWith }) => {
    for (const kind of ['unavailable', 'denied']) {
      breakWith(kind)
      for (const op of [() => port.readBytes('f'), () => port.writeBytes('f', bytesOf(1)), () => port.exists('f'), () => port.remove('f'), () => port.list()]) {
        await assert.rejects(op(), isKind(kind))
      }
    }
  },
  'recovers-after-fault-cleared': async ({ port, breakWith }) => {
    await port.writeBytes('f', bytesOf(8))
    breakWith('unavailable')
    await assert.rejects(port.readBytes('f'), isKind('unavailable'))
    breakWith(null)
    assert.ok(same(await port.readBytes('f'), bytesOf(8)))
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
const FAULT_NAME = { unavailable: 'InvalidStateError', denied: 'SecurityError' }
const faultError = (name) => Object.assign(new Error('backend fault'), { name })

const fakeSubject = () => {
  const port = createFakeFilePort()
  return { port, corrupt: (path) => port.corrupt(path), breakWith: (kind) => port.failWith(kind) }
}
const memorySubject = () => {
  const store = createMemoryByteStore()
  return {
    port: createWebFilePort({ store }),
    corrupt: (path) => store.raw.set(path, 'garbage'),
    breakWith: (kind) => store.failWith(kind === null ? null : FAULT_NAME[kind]),
  }
}
const rawIdbPut = (factory, dbName, key, value) =>
  new Promise((resolve, reject) => {
    const open = factory.open(dbName, 1)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('files', 'readwrite')
      tx.objectStore('files').put(value, key)
      tx.oncomplete = () => (db.close(), resolve())
      tx.onerror = () => reject(tx.error)
    }
  })
const idbSubject = () => {
  const real = new IDBFactory()
  let fault = null
  const factory = { open: (...args) => (fault ? (() => { throw faultError(fault) })() : real.open(...args)) }
  return {
    port: createWebFilePort({ store: createIdbByteStore({ factory, dbName: 'p3d-test' }) }),
    corrupt: (path) => rawIdbPut(real, 'p3d-test', path, 'garbage'),
    breakWith: (kind) => void (fault = kind === null ? null : FAULT_NAME[kind]),
  }
}

// 负控：各改坏一处，合同必须点名变红
const patched = (patch) => () => {
  const base = fakeSubject()
  const real = base.port
  return { ...base, port: { writeBytes: (p, b) => real.writeBytes(p, b), readBytes: (p) => real.readBytes(p), exists: (p) => real.exists(p), remove: (p) => real.remove(p), list: (p) => real.list(p), ...patch(real) } }
}
// N1：完全不校验路径的朴素 Map 实现
const unvalidatedSubject = () => {
  const map = new Map()
  const port = {
    writeBytes: async (path, bytes) => void map.set(path, bytes.slice()),
    readBytes: async (path) => map.get(path)?.slice() ?? Promise.reject(new FilePortError('not_found', path)),
    exists: async (path) => map.has(path),
    remove: async (path) => void map.delete(path),
    list: async (prefix = '') => [...map.keys()].filter((k) => prefix === '' || k.startsWith(`${prefix}/`)).sort(),
  }
  return { port, corrupt: () => {}, breakWith: () => {} }
}
const NEGATIVE = {
  'neg-no-path-validation': [unvalidatedSubject, 'path-escape-rejected'],
  // N2：存引用，调用方改输入/输出会改到库内
  'neg-aliasing': [patched(() => {
    const refs = new Map()
    return { writeBytes: (p, b) => (refs.set(p, b), Promise.resolve()), readBytes: async (p) => refs.get(p) }
  }), 'bytes-are-copied'],
  // N3：超过 1MiB 的文件被截断
  'neg-truncates-large': [patched((real) => ({
    writeBytes: (p, b) => real.writeBytes(p, b.length > 1 << 20 ? b.slice(0, 1 << 20) : b),
  })), 'large-roundtrip'],
  // N4：list 前缀不按段边界（a 会匹配 ab/z）
  'neg-prefix-not-segment-bounded': [patched((real) => ({
    list: async (prefix = '') => (await real.list('')).filter((k) => k.startsWith(prefix)),
  })), 'list-prefix-segment-bounded'],
  // N5：先发的写后落地
  'neg-reordered-writes': [patched((real) => {
    let calls = 0
    return { writeBytes: async (p, b) => { await sleep(Math.max(0, 30 - 10 * calls++)); return real.writeBytes(p, b) } }
  }), 'concurrent-last-write-wins'],
}

for (const [label, make] of [['fake', fakeSubject], ['web+memory', memorySubject], ['web+idb(fake-indexeddb)', idbSubject]]) {
  test(`FilePort 合同：${label} 全部通过`, async () => {
    const failed = await runContract(make)
    assert.equal(failed.length, 0, failed.map((item) => `${item.name}: ${item.error.message}`).join('\n'))
  })
}

test('FilePort 合同负控：故意写错的实现必须让对应检查变红', async () => {
  for (const [label, [make, expected]] of Object.entries(NEGATIVE)) {
    const failed = await runContract(make)
    assert.ok(
      failed.some((item) => item.name === expected),
      `${label} 应让 ${expected} 变红，实际红：[${failed.map((item) => item.name).join(', ')}]`
    )
  }
})

test('Web 适配器：后端缺失归为 unavailable，字节在 IDB 里是副本', async () => {
  await assert.rejects(createWebFilePort({ store: null }).readBytes('f'), isKind('unavailable'))
  await assert.rejects(createIdbByteStore({ factory: null }).get('f'), isKind('unavailable'))
  const subject = idbSubject()
  const input = lcgBytes(64)
  await subject.port.writeBytes('p', input)
  input.fill(0)
  assert.ok(same(await subject.port.readBytes('p'), lcgBytes(64)))
})
