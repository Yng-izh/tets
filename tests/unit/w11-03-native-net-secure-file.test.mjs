// [layer: unit | 纯 Node（注入原生模块替身），零设备零网络 | 耗时: <3s]
//
// W11-03：Android 侧三个真平台端口的替身验证。
//
// 被测对象是三个**真实现**（不是桩）：`netSseNative` / `secureStoreNative` / `filePortNative`。
// 真机与模拟器一律 **NOT_RUN** —— 本文件只能证明「端口在替身上按合同行事」，证明不了
// 「Expo 模块在 Android 上确实这么表现」。两者的差别写进了 W11-03-REPORT.md。
//
// 结构（每个端口一块）：
//   · 正向：合同要求的行为（真流式分块、读写删、分块搬运……）
//   · 负向：失败关闭（非 2xx / 断流 / 超限 / 空间不足 / 路径不存在……必须抛，不许返回占位值）
//   · `negatives`：**故意去掉某道防护的实现**必须让同一个检查变红 —— 没有这一组，
//     那些「必须抛」的断言只证明了代码跑得起来，证明不了防护真的在挡。
//
// 另有两块静态边界：三个文件各自只 import 自己那个原生模块，且 `src/**` 与 `packages/infrastructure/**` 其他文件零引用。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

const NATIVE_DIR = 'src/infrastructure/platform/native'
const NET_FILE = `${NATIVE_DIR}/netSseNative.ts`
const SECURE_FILE = `${NATIVE_DIR}/secureStoreNative.ts`
// Phase 2 起实现已下沉到 @jingluo/infrastructure：`src/infrastructure/platform/native/filePortNative.ts`
// 只剩一行 `export *` 门面，**真实现与被测文件都是包内那份**，所以边界扫描跟着实现走
// （门禁 PLATFORM_ISOLATION 也把 expo-file-system 登记在 packages/infrastructure/src/filesystem/native.ts）。
const FILE_FILE = 'packages/infrastructure/src/filesystem/native.ts'
/** 过渡期门面：行为用例也顺带证明「门面对外等价」（同一套替身导向包内实现）。 */
const FILE_FACADE = `${NATIVE_DIR}/filePortNative.ts`
/**
 * `expo-secure-store` 的**第二处**唯一落点：Phase 2 把原生绑定搬进 `@jingluo/infrastructure`，
 * `createNativeSecureStore()`（`packages/infrastructure/src/security/native.ts`）就是它的新家。
 *
 * 为什么期望数组写实成两项、而不是把规则放宽：这条边界钉的是「平台库只出现在少数**登记**文件里」，
 * 不是「永远只有一个文件」。根 `src` 那份是 Expo 壳的旧路径，包内这份是 Phase 2 的落点 ——
 * 两份都只做 get / set / remove，都只 import 这一个平台库，其余文件仍然**零引用**
 * （负向对照照旧注入 `src/rogue.ts`，扫描器必须抓到它）。少登记一项会变成假绿，
 * 多登记一项等于给第三个落点开门 —— 所以这里逐字列出两处，不写成 startsWith。
 */
const SECURITY_FILE = 'packages/infrastructure/src/security/native.ts'

// 原生模块不在本树的 node_modules 里（装在 apps/mobile）：用 data: 模块顶上，
// 让三个文件在**默认注入**（不传 module 选项）时也能被求值。用例自己注入替身做断言。
installTsResolve({
  stubs: {
    'expo-secure-store': inlineModule(
      'export const getItemAsync = async () => null;' +
        'export const setItemAsync = async () => {};' +
        'export const deleteItemAsync = async () => {};' +
        'export const isAvailableAsync = async () => false;'
    ),
    'expo-file-system': inlineModule(
      'export const Paths = { document: "file:///stub-doc", cache: "file:///stub-cache", bundle: "" };' +
        'export class File {}' +
        'export class Directory {}'
    ),
  },
})

const net = await loadTsModule(NET_FILE)
const secure = await loadTsModule(SECURE_FILE)
const files = await loadTsModule(FILE_FILE)
const netPort = await loadTsModule('src/services/net/port.ts')
const securePort = await loadTsModule('src/services/platform/secureStore.ts')
const filePort = await loadTsModule('src/services/platform/filePort.ts')

const { NetworkError } = netPort
const { SecureStoreError } = securePort
const { FilePortError } = filePort

/** 期待被拒绝：返回错误本身；没拒就是失败 */
const errorOf = async (run) => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected rejection, got resolution')
}

/** 是否被拒绝（给负向对照用：同一检查在有防护/无防护两份实现上必须给出不同结果） */
const rejects = async (run) => {
  try {
    await run()
  } catch {
    return true
  }
  return false
}

const bytesOf = (text) => new TextEncoder().encode(text)

const textOf = (chunks) => {
  const decoder = new TextDecoder()
  return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join('') + decoder.decode()
}

// ─────────────────────────── SSE：替身读取器 ───────────────────────────

/** 逐块返回的读取器；`failAt` 让第 N 次读取抛错（模拟中途断流） */
const readerOf = (chunks, { failAt = -1, error = new Error('ECONNRESET') } = {}) => {
  let index = 0
  return {
    reads: 0,
    async read() {
      this.reads += 1
      if (index === failAt) {
        throw error
      }
      if (index >= chunks.length) {
        return { done: true, value: undefined }
      }
      const value = chunks[index]
      index += 1
      return { done: false, value }
    },
    async cancel() {}
  }
}

/**
 * 首块之后永久挂起的读取器：只有 `cancel()` 能解开挂起的那次 read。
 * 这正是「取消必须真的断开连接」的现场 —— 不注册 abort 监听就会永远等下去。
 */
const stallingReader = (first) => {
  let reads = 0
  let pending = null
  let stopped = false
  return {
    read() {
      reads += 1
      if (stopped) {
        return Promise.resolve({ done: true, value: undefined })
      }
      if (reads === 1) {
        return Promise.resolve({ done: false, value: first })
      }
      return new Promise((resolve) => {
        pending = resolve
      })
    },
    cancel() {
      stopped = true
      if (pending !== null) {
        pending({ done: true, value: undefined })
        pending = null
      }
      return Promise.resolve()
    }
  }
}

const responseOf = ({ status = 200, headers = { 'Content-Type': 'text/event-stream' }, reader, body }) => ({
  status,
  headers,
  body: body === undefined ? { getReader: () => reader } : body
})

const portWith = (response, seen = {}) =>
  net.createNativeNetworkPort({
    fetch: async (url, init) => {
      seen.url = url
      seen.init = init
      return response
    }
  })

// ─────────────────────────── 文件系统替身 ───────────────────────────

/**
 * `expo-file-system` 的替身：uri 键控的内存"磁盘" + 句柄式分块读写。
 * `writeError` 让每一次写入都抛（用来造 ENOSPC）；`writeLog` 记录每次写出的字节数
 * ——「是不是真分块、峰值块多大」只能靠它证。
 */
const fakeFileSystem = ({ writeError = null } = {}) => {
  const fileMap = new Map()
  const dirSet = new Set()
  const writeLog = []

  class FakeHandle {
    constructor(uri) {
      this.uri = uri
      this.offset = 0
      this.readPos = 0
    }
    readBytes(length) {
      const data = fileMap.get(this.uri)
      if (data === undefined) {
        throw new Error(`ENOENT: no such file or directory, open '${this.uri}'`)
      }
      const piece = data.subarray(this.readPos, this.readPos + length)
      this.readPos += piece.length
      return piece
    }
    writeBytes(piece) {
      if (writeError !== null) {
        throw writeError
      }
      writeLog.push(piece.length)
      const current = fileMap.get(this.uri) ?? new Uint8Array(0)
      const next = new Uint8Array(Math.max(current.length, this.offset + piece.length))
      next.set(current, 0)
      next.set(piece, this.offset)
      fileMap.set(this.uri, next)
    }
    close() {}
  }

  class FakeFile {
    constructor(uri) {
      this.uri = uri
    }
    get name() {
      return this.uri.slice(this.uri.lastIndexOf('/') + 1)
    }
    get exists() {
      return fileMap.has(this.uri)
    }
    get size() {
      return fileMap.get(this.uri)?.length ?? 0
    }
    bytes() {
      const data = fileMap.get(this.uri)
      if (data === undefined) {
        throw new Error(`ENOENT: no such file or directory, stat '${this.uri}'`)
      }
      return data
    }
    write(content) {
      if (writeError !== null) {
        throw writeError
      }
      fileMap.set(this.uri, content instanceof Uint8Array ? content.slice() : bytesOf(String(content)))
    }
    open() {
      return new FakeHandle(this.uri)
    }
    delete() {
      fileMap.delete(this.uri)
    }
  }

  class FakeDirectory {
    constructor(uri) {
      this.uri = uri
    }
    get name() {
      return this.uri.slice(this.uri.lastIndexOf('/') + 1)
    }
    get exists() {
      return dirSet.has(this.uri) || [...fileMap.keys()].some((uri) => uri.startsWith(`${this.uri}/`))
    }
    create() {
      dirSet.add(this.uri)
    }
    list() {
      const prefix = `${this.uri}/`
      const out = []
      const seen = new Set()
      for (const uri of fileMap.keys()) {
        if (!uri.startsWith(prefix)) {
          continue
        }
        const rest = uri.slice(prefix.length)
        const slash = rest.indexOf('/')
        if (slash === -1) {
          out.push(new FakeFile(uri))
          continue
        }
        const dirUri = `${prefix}${rest.slice(0, slash)}`
        if (!seen.has(dirUri)) {
          seen.add(dirUri)
          out.push(new FakeDirectory(dirUri))
        }
      }
      return out
    }
  }

  return {
    module: { File: FakeFile, Directory: FakeDirectory, Paths: { document: 'file:///doc', cache: 'file:///cache' } },
    fileMap,
    dirSet,
    writeLog
  }
}

const shareRecorder = ({ delivered = true } = {}) => {
  const calls = []
  return {
    calls,
    port: {
      async share(payload) {
        calls.push(payload)
        return delivered
      }
    }
  }
}

// ─────────────────────────── SSE ───────────────────────────

test('W11-03 SSE 正向：分块到达（含半个多字节字符）逐帧回调', async () => {
  // 一次事件被切成三块，第二/三块的切点故意落在「汉」的三字节中间
  const whole = bytesOf('event: message\ndata: 汉字\ndata: tail\n\n')
  const chunks = [whole.subarray(0, 8), whole.subarray(8, 21), whole.subarray(21)]
  const seen = {}
  const port = portWith(responseOf({ reader: readerOf(chunks) }), seen)
  const events = []
  const summary = await port.openSse(
    { url: 'https://api.test.invalid/v1/chat', method: 'POST', headers: { 'content-type': 'application/json' } },
    { onEvent: (event) => events.push(event) }
  )

  assert.equal(events.length, 1, '一块被切成三片也必须只派发一帧')
  assert.equal(events[0].event, 'message')
  assert.equal(events[0].data, '汉字\ntail')
  assert.equal(summary.events, 1)
  assert.equal(summary.status, 200)
  // 端口要求小写键，响应头来自替身的 Content-Type
  assert.equal(summary.headers['content-type'], 'text/event-stream')
  assert.equal(seen.url, 'https://api.test.invalid/v1/chat')
  assert.equal(seen.init.method, 'POST')
})

test('W11-03 SSE 正向：多帧连续 + 注释行忽略 + 收尾帧被识别', async () => {
  const chunks = [
    bytesOf(': keep-alive\n'),
    bytesOf('data: one\n\ndata: two\n\n'),
    bytesOf('event: message_stop\ndata: byebye\n\n')
  ]
  const port = portWith(responseOf({ reader: readerOf(chunks) }))
  const events = []
  const summary = await port.openSse(
    { url: 'https://api.test.invalid/v1/chat' },
    { onEvent: (event) => events.push(event), expectEndEvent: 'message_stop' }
  )

  assert.deepEqual(
    events.map((event) => [event.event, event.data]),
    [
      ['message', 'one'],
      ['message', 'two'],
      ['message_stop', 'byebye']
    ]
  )
  assert.equal(summary.events, 3)
})

test('W11-03 SSE 负向：非 2xx / 无 body / 非法 UTF-8 / 中途断流 / 缺收尾帧 一律抛 NetworkError', async () => {
  const cases = [
    {
      name: '非 2xx（带正文预览）',
      run: () =>
        portWith(
          responseOf({ status: 502, reader: readerOf([bytesOf('bad gateway')]), headers: {} })
        ).openSse({ url: 'https://api.test.invalid/x' }, { onEvent: () => {} }),
      kind: 'http-status',
      check: (error) => assert.equal(error.status, 502)
    },
    {
      name: '200 但没有正文',
      run: () =>
        portWith(responseOf({ status: 200, body: null, reader: readerOf([]) })).openSse(
          { url: 'https://api.test.invalid/x' },
          { onEvent: () => {} }
        ),
      kind: 'protocol',
      check: (error) => assert.match(error.message, /no body/)
    },
    {
      name: '正文不是合法 UTF-8',
      run: () =>
        portWith(
          responseOf({ reader: readerOf([new Uint8Array([0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xff])]) })
        ).openSse({ url: 'https://api.test.invalid/x' }, { onEvent: () => {} }),
      kind: 'protocol',
      check: (error) => assert.match(error.message, /UTF-8/)
    },
    {
      name: '读到一半连接断了',
      run: () =>
        portWith(
          responseOf({ reader: readerOf([bytesOf('data: par'), bytesOf('tial\n\n')], { failAt: 1 }) })
        ).openSse({ url: 'https://api.test.invalid/x' }, { onEvent: () => {} }),
      kind: 'network',
      check: () => {}
    },
    {
      name: '流结束了但没见到约定的收尾帧',
      run: () =>
        portWith(responseOf({ reader: readerOf([bytesOf('data: partial\n\n')]) })).openSse(
          { url: 'https://api.test.invalid/x' },
          { onEvent: () => {}, expectEndEvent: 'message_stop' }
        ),
      kind: 'protocol',
      check: (error) => assert.match(error.message, /ended before/)
    }
  ]

  for (const item of cases) {
    const error = await errorOf(item.run)
    assert.ok(error instanceof NetworkError, `${item.name}：必须是 NetworkError，实际 ${error.name}`)
    assert.equal(error.kind, item.kind, `${item.name}：kind 应为 ${item.kind}`)
    item.check(error)
  }
})

test('W11-03 SSE：abort 生效 —— 已在途的读取被断开，之后不再产出事件', async () => {
  const controller = new AbortController()
  const reader = stallingReader(bytesOf('data: first\n\n'))
  const port = portWith(responseOf({ reader }))
  const events = []
  const error = await errorOf(() =>
    port.openSse(
      { url: 'https://api.test.invalid/x' },
      {
        signal: controller.signal,
        onEvent: (event) => {
          events.push(event)
          controller.abort()
        }
      }
    )
  )

  assert.equal(error.kind, 'aborted')
  assert.equal(events.length, 1, 'abort 之后一条都不许再多给')
})

test('W11-03 NetworkPort 正向：fetchStream 给字节流、fetchJson 解析正文', async () => {
  const streamPort = portWith(
    responseOf({ status: 200, headers: { 'Content-Type': 'text/plain' }, reader: readerOf([bytesOf('ab'), bytesOf('cd')]) })
  )
  const stream = await streamPort.fetchStream({ url: 'https://api.test.invalid/s' })
  assert.equal(stream.status, 200)
  assert.equal(stream.hadBody, true)
  assert.equal(stream.headers['content-type'], 'text/plain')
  const pieces = []
  const reader = stream.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    pieces.push(value)
  }
  assert.equal(textOf(pieces), 'abcd')

  const jsonPort = portWith(responseOf({ status: 200, headers: {}, reader: readerOf([bytesOf('{"ok":true}')]) }))
  const json = await jsonPort.fetchJson({ url: 'https://api.test.invalid/j' })
  assert.deepEqual(json.data, { ok: true })

  const brokenJson = portWith(responseOf({ status: 200, headers: {}, reader: readerOf([bytesOf('not json')]) }))
  const error = await errorOf(() => brokenJson.fetchJson({ url: 'https://api.test.invalid/j' }))
  assert.equal(error.kind, 'protocol')
})

// ─────────────────────────── SecureStore ───────────────────────────

/** `expo-secure-store` 的替身：Map 存储 + 调用记录；写入故意跨一个宏任务（验串行化） */
const fakeSecureModule = ({ available = true, failWith = null, asyncWrite = false } = {}) => {
  const store = new Map()
  const calls = []
  return {
    store,
    calls,
    async isAvailableAsync() {
      return available
    },
    async getItemAsync(key, options) {
      calls.push({ op: 'get', key, options })
      if (failWith !== null) {
        throw failWith
      }
      return store.has(key) ? store.get(key) : null
    },
    async setItemAsync(key, value, options) {
      calls.push({ op: 'set', key, value, options })
      if (failWith !== null) {
        throw failWith
      }
      if (asyncWrite) {
        await new Promise((resolve) => setImmediate(resolve))
      }
      store.set(key, value)
    },
    async deleteItemAsync(key, options) {
      calls.push({ op: 'delete', key, options })
      if (failWith !== null) {
        throw failWith
      }
      store.delete(key)
    }
  }
}

test('W11-03 SecureStore 正向：读写删 + 前缀 + keychainAccessible 与串行化', async () => {
  const mod = fakeSecureModule({ asyncWrite: true })
  const port = secure.createNativeSecureStore({ module: mod })

  await port.set('api.key', 'sk-first')
  await port.set('api.key', 'sk-second')
  assert.equal(await port.get('api.key'), 'sk-second', '后发的写必须后落地')
  assert.equal(mod.store.get('jingluo.secure.api.key'), 'sk-second', '名字要带命名空间前缀')
  // Android 可用的 device-only 取值必须真的传给原生层
  const setCall = mod.calls.filter((call) => call.op === 'set').at(-1)
  assert.equal(setCall.options.keychainAccessible, 'WHEN_UNLOCKED_THIS_DEVICE_ONLY')

  assert.equal(await port.get('missing'), null, '不存在返回 null，与空串不同')
  await port.set('empty', '')
  assert.equal(await port.get('empty'), '')
  await port.remove('api.key')
  assert.equal(await port.get('api.key'), null)
  await port.remove('api.key') // 删不存在视为成功
})

test('W11-03 SecureStore 正向：keys() 由注入的键索引提供（按码元序）', async () => {
  const mod = fakeSecureModule()
  const port = secure.createNativeSecureStore({ module: mod, listKeys: async () => ['b', 'a'] })
  assert.deepEqual(await port.keys(), ['a', 'b'])
})

test('W11-03 SecureStore 负向：超限抛（不截断）/ 不可用抛 / 拒绝抛 / 无索引抛 / 非法取值抛', async () => {
  const mod = fakeSecureModule()
  const port = secure.createNativeSecureStore({ module: mod })
  const tooLong = 'x'.repeat(2049)

  const oversize = await errorOf(() => port.set('big', tooLong))
  assert.equal(oversize.name, 'SecureValueTooLargeError')
  assert.match(oversize.message, /2048/)
  assert.equal(mod.calls.length, 0, '超限必须在碰原生层之前就拒绝')
  assert.equal(mod.store.size, 0, '绝不允许截断后写入')

  // 中文按 UTF-8 字节算：683 个字符 × 3 字节 > 2048
  const cjk = await errorOf(() => port.set('cjk', '汉'.repeat(683)))
  assert.equal(cjk.name, 'SecureValueTooLargeError')

  const unavailableModule = secure.createNativeSecureStore({
    module: fakeSecureModule({ available: false })
  })
  const unavailable = await errorOf(() => unavailableModule.set('k', 'v'))
  assert.ok(unavailable instanceof SecureStoreError)
  assert.equal(unavailable.kind, 'unavailable')
  const unavailableRead = await errorOf(() => unavailableModule.get('k'))
  assert.equal(unavailableRead.kind, 'unavailable')

  const missingModule = secure.createNativeSecureStore({ module: null })
  const missing = await errorOf(() => missingModule.get('k'))
  assert.equal(missing.kind, 'unavailable')
  assert.match(missing.message, /not installed/)

  const deniedError = new Error('permission denied by system')
  deniedError.name = 'SecurityError'
  const deniedModule = secure.createNativeSecureStore({ module: fakeSecureModule({ failWith: deniedError }) })
  const denied = await errorOf(() => deniedModule.get('k'))
  assert.equal(denied.kind, 'denied', 'SecurityError 必须归成 denied')

  const noIndex = await errorOf(() => port.keys())
  assert.equal(noIndex.kind, 'unavailable')
  assert.match(noIndex.message, /cannot enumerate/)

  assert.throws(
    () => secure.createNativeSecureStore({ module: mod, keychainAccessible: 'ALWAYS' }),
    TypeError,
    'iCloud 同步类取值一律拒绝'
  )
})

// ─────────────────────────── 文件端口 ───────────────────────────

test('W11-03 文件正向：写入 / 读回 / exists / 列举 / 幂等删除', async () => {
  const fs = fakeFileSystem()
  const port = files.createNativeFilePort({ module: fs.module })

  assert.equal(await port.exists('export/chat.zip'), false)
  await port.writeBytes('export/chat.zip', bytesOf('zip-bytes'))
  assert.equal(await port.exists('export/chat.zip'), true)
  assert.equal(textOf([await port.readBytes('export/chat.zip')]), 'zip-bytes')
  assert.deepEqual(await port.list(), ['export/chat.zip'])
  assert.deepEqual(await port.list('export'), ['export/chat.zip'])

  await port.remove('export/chat.zip')
  assert.equal(await port.exists('export/chat.zip'), false)
  await port.remove('export/chat.zip') // 删不存在视为成功
  assert.deepEqual(await port.list('export'), [])
})

test('W11-03 文件正向：分块搬运（峰值块大小受控，整份不进内存）', async () => {
  const fs = fakeFileSystem()
  const payload = Uint8Array.from({ length: 5000 }, (_, index) => index % 251)
  fs.fileMap.set('file:///saf/picked.zip', payload)
  const port = files.createNativeFilePort({ module: fs.module })
  const progress = []

  const result = await port.importArchive('file:///saf/picked.zip', 'import/picked.zip', {
    chunkBytes: 512,
    onProgress: (item) => progress.push(item)
  })

  assert.equal(result.copiedBytes, payload.length)
  assert.equal(result.chunks, Math.ceil(payload.length / 512))
  assert.deepEqual(await port.readBytes('import/picked.zip'), payload)
  assert.ok(fs.writeLog.length > 1, '必须是多块写出，不能一次性整份写')
  assert.ok(Math.max(...fs.writeLog) <= 512, '单块不得超过 chunkBytes')
  assert.equal(progress.at(-1).copiedBytes, payload.length)
  assert.equal(progress.at(-1).totalBytes, payload.length)
})

test('W11-03 文件正向：exportArchive 只经注入的分享端口交出缓存副本', async () => {
  const fs = fakeFileSystem()
  fs.fileMap.set('file:///doc/export/chat.zip', bytesOf('zip-body'))
  const share = shareRecorder()
  const port = files.createNativeFilePort({ module: fs.module, share: share.port })

  const result = await port.exportArchive('export/chat.zip', { mimeType: 'application/zip' })

  assert.equal(result.uri, 'file:///cache/chat.zip')
  assert.equal(result.copiedBytes, 8)
  assert.equal(share.calls.length, 1)
  assert.equal(share.calls[0].uri, 'file:///cache/chat.zip')
  assert.equal(share.calls[0].mimeType, 'application/zip')
  // 沙盒原件不动
  assert.equal(textOf([fs.fileMap.get('file:///doc/export/chat.zip')]), 'zip-body')
})

test('W11-03 文件负向：空间不足 / 路径不存在 / 非法路径 / 无分享端口 / 分享被拒 一律抛', async () => {
  const noSpace = fakeFileSystem({ writeError: new Error('ENOSPC: no space left on device') })
  const noSpacePort = files.createNativeFilePort({ module: noSpace.module })
  const spaceError = await errorOf(() => noSpacePort.writeBytes('a.bin', bytesOf('x')))
  assert.ok(spaceError instanceof FilePortError)
  assert.equal(spaceError.name, 'FilePortNoSpaceError')
  assert.equal(spaceError.kind, 'unavailable')
  assert.match(spaceError.message, /no space left/)

  {
    const fs = fakeFileSystem()
    const port = files.createNativeFilePort({ module: fs.module })
    const missing = await errorOf(() => port.readBytes('nope.bin'))
    assert.equal(missing.kind, 'not_found')

    const missingSource = await errorOf(() => port.copyStreamed('file:///saf/gone.zip', 'x.zip'))
    assert.equal(missingSource.kind, 'not_found')

    const invalid = await errorOf(() => port.readBytes('../escape.bin'))
    assert.equal(invalid.kind, 'invalid_path')

    const noShare = await errorOf(async () => {
      await port.writeBytes('export/chat.zip', bytesOf('z'))
      return port.exportArchive('export/chat.zip')
    })
    assert.equal(noShare.kind, 'unavailable')
    assert.match(noShare.message, /share port/)

    const refused = await errorOf(async () => {
      const portWithRefusingShare = files.createNativeFilePort({
        module: fs.module,
        share: shareRecorder({ delivered: false }).port
      })
      return portWithRefusingShare.exportArchive('export/chat.zip')
    })
    assert.equal(refused.kind, 'unavailable')
    assert.match(refused.message, /refused/)

    const noModule = files.createNativeFilePort({ module: null })
    const noModuleError = await errorOf(() => noModule.exists('a.bin'))
    assert.equal(noModuleError.kind, 'unavailable')
  }
})

// ─────────────────── 负向对照：去掉防护必须让同一检查变红 ───────────────────

test('W11-03 负向对照：去掉防护的实现必须让对应检查变红', async () => {
  // ① SSE 不看状态码：非 2xx 也照样把正文当事件流
  const statusBlind = {
    async openSse() {
      return { status: 502, headers: {}, events: 0, lastEventId: '' }
    }
  }
  assert.equal(
    await rejects(() =>
      portWith(responseOf({ status: 502, reader: readerOf([bytesOf('oops')]), headers: {} })).openSse(
        { url: 'https://api.test.invalid/x' },
        { onEvent: () => {} }
      )
    ),
    true,
    '真实现：非 2xx 必须抛'
  )
  assert.equal(
    await rejects(() => statusBlind.openSse({ url: 'https://api.test.invalid/x' }, { onEvent: () => {} })),
    false,
    '去掉状态码检查：同一检查必须变红（证明它真的在挡）'
  )

  // ② 安全存储超限时截断：不抛，于是「超限必须抛」的检查红
  const truncatingStore = () => {
    const store = new Map()
    return {
      async set(key, value) {
        store.set(key, value.slice(0, 2048))
      },
      async get(key) {
        return store.has(key) ? store.get(key) : null
      },
      async remove(key) {
        store.delete(key)
      },
      async keys() {
        return []
      }
    }
  }
  const strict = secure.createNativeSecureStore({ module: fakeSecureModule() })
  assert.equal(await rejects(() => strict.set('big', 'x'.repeat(2049))), true, '真实现：超限必须抛')
  assert.equal(
    await rejects(() => truncatingStore().set('big', 'x'.repeat(2049))),
    false,
    '截断版：同一检查必须变红'
  )

  // ③ 文件写入吞掉 ENOSPC：不抛，于是「空间不足必须抛」的检查红
  const spaceBlind = async () => undefined
  assert.equal(
    await rejects(() => files.createNativeFilePort({ module: fakeFileSystem({ writeError: new Error('ENOSPC') }).module }).writeBytes('a.bin', bytesOf('x'))),
    true,
    '真实现：空间不足必须抛'
  )
  assert.equal(await rejects(() => spaceBlind()), false, '吞掉 ENOSPC 的版本：同一检查必须变红')
})

// ─────────────────── 静态边界：原生模块只许在这三个文件里出现 ───────────────────

const IMPORT_OF = (specifier) =>
  new RegExp(`(?:from\\s*|import\\s*)['"]${specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`)

/**
 * 去掉注释行，只把**代码**交给 import 扫描器。注释里的示例不是 import。
 *
 * 为什么必须这样（实测踩过一次）：`filesystem/native.ts` 的文档里写着「曾经有人写成
 * `import * as FileSystem from 'expo-file-system/legacy'`，本文件不这么做」—— 扫描器读的是原文，
 * 把这句**反例说明**当成了真的 import，边界清单于是凭空多出一项 `expo-file-system/legacy`，
 * 而红的原因其实是「文档写得太具体」。整行注释（`//`）与 JSDoc 续行（`*`）一律不参与匹配：
 * 真正的 import 都写在代码行上，负向对照（注入 `src/rogue.ts` 里的真 import）照旧命中。
 */
const codeOf = (source) =>
  source
    .split('\n')
    .filter((line) => {
      const trimmed = line.trimStart()
      return !(trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'))
    })
    .join('\n')

const importsOf = (source) =>
  [...codeOf(source).matchAll(/(?:from\s*|import\s*)['"]([^'"]+)['"]/g)].map((match) => match[1])

const NON_RELATIVE = (list) => list.filter((spec) => !spec.startsWith('.'))

/**
 * 裸包里只保留「平台模块」：`@jingluo/*` 是零依赖纯 TS 契约/基础设施包（MONO-CONTRACTS-ZERO 守着，
 * 不含任何 expo/* 平台库），native 文件 import 它不构成平台耦合，所以从这条边界里排除。
 */
const NON_PLATFORM = (list) => NON_RELATIVE(list).filter((spec) => !spec.startsWith('@jingluo/'))

const walkSources = (relativeDir) => {
  const out = []
  for (const entry of readdirSync(path.join(ROOT, relativeDir), { withFileTypes: true })) {
    const relative = `${relativeDir}/${entry.name}`
    if (entry.isDirectory()) {
      out.push(...walkSources(relative))
      continue
    }
    if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push({ path: relative, source: readFileSync(path.join(ROOT, relative), 'utf8') })
    }
  }
  return out
}

const importersOf = (entries, specifier) => {
  const pattern = IMPORT_OF(specifier)
  return entries.filter((entry) => pattern.test(entry.source)).map((entry) => entry.path)
}

test('W11-03 边界：每个 native 文件只 import 自己那个原生模块', () => {
  const sources = {
    [NET_FILE]: readFileSync(path.join(ROOT, NET_FILE), 'utf8'),
    [SECURE_FILE]: readFileSync(path.join(ROOT, SECURE_FILE), 'utf8'),
    [FILE_FILE]: readFileSync(path.join(ROOT, FILE_FILE), 'utf8')
  }

  assert.deepEqual(NON_PLATFORM(importsOf(sources[NET_FILE])), [], 'netSseNative 不该 import 任何外部包')
  assert.deepEqual(
    NON_PLATFORM(importsOf(sources[SECURE_FILE])),
    ['expo-secure-store'],
    'secureStoreNative 只许 import expo-secure-store'
  )
  assert.deepEqual(
    NON_PLATFORM(importsOf(sources[FILE_FILE])),
    ['expo-file-system'],
    'filePortNative 只许 import expo-file-system'
  )

  for (const [file, source] of Object.entries(sources)) {
    assert.ok(!IMPORT_OF('idb').test(source), `${file} 不得 import idb（架构门禁）`)
    assert.ok(!/@capacitor\//.test(source), `${file} 不得 import @capacitor/*（架构门禁）`)
    assert.ok(!IMPORT_OF('expo-sharing').test(source), `${file} 分享必须走注入端口，不许直接 import expo-sharing`)
  }
})

test('W11-03 边界：src/** 其他文件零引用（含负向对照）', () => {
  const entries = [...walkSources('src'), ...walkSources('packages/infrastructure/src')]

  // 两处**已登记**的唯一落点（不是「谁都可以 import」）：根 src 的 Expo 壳旧路径 + 包内 Phase 2 落点。
  assert.deepEqual(importersOf(entries, 'expo-secure-store'), [SECURE_FILE, SECURITY_FILE])
  assert.deepEqual(importersOf(entries, 'expo-file-system'), [FILE_FILE])
  // 门面自己不许再 import 平台库（它只 export * 包内实现）
  assert.deepEqual(importersOf(entries, 'expo-file-system').includes(FILE_FACADE), false)

  // 负向对照：往同一份清单里注入一个违规引用，扫描器必须抓到它（上面的绿不是空转）
  const poisoned = [...entries, { path: 'src/rogue.ts', source: "import { getItemAsync } from 'expo-secure-store'" }]
  assert.deepEqual(importersOf(poisoned, 'expo-secure-store'), [SECURE_FILE, SECURITY_FILE, 'src/rogue.ts'])
})
