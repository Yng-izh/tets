// [layer: unit | 依赖: 无（纯 Node，零浏览器，不发真实网络） | 耗时: <1s]
// W13-02 子项 D：`createLegacyQuotaClaim` —— 历史额度认领的**硬顺序**与**会话代次**。
//
// 覆盖（逐条对应工作包要求）：
//   [D1] 顺序：「先写设备指纹 → 再发认领请求」，且指纹值确实进了请求体
//   [D2] 开关关着 → 立刻返回、**零痕迹**（不写指纹 / 不发请求 / 不发布状态 / 不惊动订阅者）
//   [D3] 指纹慢 → 1.5s 上限（用例里压到 10ms）不阻塞认领，按「没写成」继续
//   [D4] 指纹抛错 → 静默，认领照发
//   [D5] 指纹期间切号 → **不发请求**，且结果不写进状态
//   [D6] 请求期间切号 → 结果丢弃，且不发布（A 的额度不许落到 B 的钱包页）
//   [D7] 传输层抛错 / 业务失败 → 归 failed，**永不抛**
//   [D8] 同一代并发调用 → 复用一次执行（连点重试不发两个请求）
//
// 运行：node --import ./tests/helpers/injected.mjs --test tests/unit/w13-02-legacy-claim.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { DEFAULT_CLAIM_PATH, DEFAULT_FINGERPRINT_TIMEOUT_MS, createLegacyQuotaClaim } = await loadTsModule(
  'src/infrastructure/providers/legacyQuotaClaim.ts'
)

const NOW = 1_700_000_000_000
const FINGERPRINT = 'device-fp-fixture-4b21'

const deferred = () => {
  let resolve
  const promise = new Promise((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** 注入式假传输：记录调用顺序，由 handler 决定回什么 */
const createFakeTransport = (handler) => {
  const calls = []
  const transport = {
    async call(init) {
      calls.push({
        method: init.method,
        path: init.path,
        body: init.body,
        timeoutMs: init.timeoutMs,
      })
      return await handler(init, calls.length - 1)
    },
  }
  return { transport, calls }
}

const ok = (status, data) => ({ ok: true, status, data })
const failed = (kind, message, status = null) => ({ ok: false, kind, status, message })

test('[D1] 顺序：先写设备指纹，再发认领请求（指纹进 body）', async () => {
  const order = []
  const { transport, calls } = createFakeTransport(() => {
    order.push('claim')
    return ok(200, { quota: 12.5 })
  })
  const claim = createLegacyQuotaClaim({
    enabled: true,
    transport,
    nowMs: () => NOW,
    writeDeviceFingerprint: async () => {
      order.push('fingerprint')
      return FINGERPRINT
    },
    getSessionEpoch: () => 1,
  })

  const snapshot = await claim.claim()

  assert.deepEqual(order, ['fingerprint', 'claim'], '指纹必须排在请求之前')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, DEFAULT_CLAIM_PATH)
  assert.equal(calls[0].method, 'POST')
  assert.deepEqual(calls[0].body, { deviceFp: FINGERPRINT })
  assert.equal(calls[0].timeoutMs, 20000)
  assert.equal(snapshot.status, 'claimed')
  assert.equal(snapshot.quotaYuan, 12.5, '额度按元原样读，不做换算')
  assert.equal(snapshot.deviceFpWritten, true)
  assert.equal(snapshot.claimEpoch, 1)
  assert.equal(snapshot.updatedAtMs, NOW)
  assert.deepEqual(claim.getSnapshot(), snapshot, '结果要写进可观察状态')
})

test('[D1b] 认领结果为零 → empty（不是「失败」，也不用弹错）', async () => {
  const { transport } = createFakeTransport(() => ok(200, { quota: 0 }))
  const claim = createLegacyQuotaClaim({
    enabled: true,
    transport,
    writeDeviceFingerprint: async () => FINGERPRINT,
    getSessionEpoch: () => 1,
  })
  const snapshot = await claim.claim()
  assert.equal(snapshot.status, 'empty')
  assert.equal(snapshot.quotaYuan, null)
})

test('[D2] 开关关着：零痕迹（不写指纹、不发请求、不发布状态）', async () => {
  let fingerprintCalls = 0
  let claims = 0
  const { transport } = createFakeTransport(() => {
    claims += 1
    return ok(200, { quota: 99 })
  })
  const claim = createLegacyQuotaClaim({
    enabled: false,
    transport,
    writeDeviceFingerprint: async () => {
      fingerprintCalls += 1
      return FINGERPRINT
    },
    getSessionEpoch: () => 1,
  })
  let notified = 0
  claim.subscribe(() => {
    notified += 1
  })

  const snapshot = await claim.claim()

  assert.equal(snapshot.status, 'disabled')
  assert.equal(fingerprintCalls, 0, '关着就不许写指纹（零痕迹）')
  assert.equal(claims, 0, '关着就不许发请求')
  assert.equal(notified, 0, '关着不许惊动订阅者')
  assert.equal(claim.getSnapshot().status, 'idle', '状态保持 idle：没有发生过任何事')
})

test('[D3] 指纹慢：到上限就当没写成，认领照发', async () => {
  const never = deferred()
  const { transport, calls } = createFakeTransport(() => ok(200, { quota: 5 }))
  const claim = createLegacyQuotaClaim({
    enabled: true,
    transport,
    fingerprintTimeoutMs: 10,
    nowMs: () => NOW,
    writeDeviceFingerprint: () => never.promise.then(() => FINGERPRINT),
    getSessionEpoch: () => 1,
  })
  const startedAt = Date.now()
  const snapshot = await claim.claim()
  const elapsed = Date.now() - startedAt

  assert.ok(elapsed < 1000, `指纹上限必须生效，实际等了 ${elapsed}ms`)
  assert.equal(calls.length, 1, '指纹没写成也要发认领（否则永远停在「等指纹」）')
  assert.deepEqual(calls[0].body, {}, '没指纹就不带这个字段，不编一个假的')
  assert.equal(snapshot.status, 'claimed')
  assert.equal(snapshot.deviceFpWritten, false)
  never.resolve() // 收尾，避免悬挂的 promise 影响后续用例
  assert.equal(DEFAULT_FINGERPRINT_TIMEOUT_MS, 1500, '缺省上限是 1.5 秒（上游口径）')
})

test('[D4] 指纹抛错：静默，认领照发', async () => {
  const { transport, calls } = createFakeTransport(() => ok(200, { quota: 1 }))
  const claim = createLegacyQuotaClaim({
    enabled: true,
    transport,
    writeDeviceFingerprint: async () => {
      throw new Error('指纹服务挂了')
    },
    getSessionEpoch: () => 1,
  })
  const snapshot = await claim.claim()
  assert.equal(calls.length, 1)
  assert.equal(snapshot.status, 'claimed')
  assert.equal(snapshot.deviceFpWritten, false)
})

test('[D5] 指纹期间切号：不发请求，结果不写进状态', async () => {
  let epoch = 1
  const gate = deferred()
  const { transport, calls } = createFakeTransport(() => ok(200, { quota: 50 }))
  const claim = createLegacyQuotaClaim({
    enabled: true,
    transport,
    nowMs: () => NOW,
    writeDeviceFingerprint: async () => {
      await gate.promise
      return FINGERPRINT
    },
    getSessionEpoch: () => epoch,
  })
  let notified = 0
  claim.subscribe(() => {
    notified += 1
  })

  const pending = claim.claim()
  epoch = 2 // 用户切号
  gate.resolve()
  const snapshot = await pending

  assert.equal(calls.length, 0, '代数变了就不许再发请求')
  assert.equal(snapshot.status, 'superseded')
  assert.equal(notified, 0, '换代后不许发布状态（否则 B 会看到 A 的结论）')
  assert.equal(claim.getSnapshot().status, 'idle')
})

test('[D6] 请求期间切号：结果丢弃，不发布', async () => {
  let epoch = 1
  const gate = deferred()
  const { transport, calls } = createFakeTransport(async () => {
    await gate.promise
    return ok(200, { quota: 50 })
  })
  const claim = createLegacyQuotaClaim({
    enabled: true,
    transport,
    nowMs: () => NOW,
    writeDeviceFingerprint: async () => FINGERPRINT,
    getSessionEpoch: () => epoch,
  })
  let notified = 0
  claim.subscribe(() => {
    notified += 1
  })

  const pending = claim.claim()
  // 等请求真的发出去，再模拟切号
  for (let i = 0; i < 200 && calls.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  assert.equal(calls.length, 1)
  epoch = 7
  gate.resolve()
  const snapshot = await pending

  assert.equal(snapshot.status, 'superseded')
  assert.equal(snapshot.quotaYuan, null)
  assert.equal(notified, 0)
  assert.equal(claim.getSnapshot().status, 'idle', 'A 的额度不许落到 B 的钱包页')
})

test('[D7] 传输层失败 / 抛错：归 failed，永不抛', async () => {
  const soft = createFakeTransport(() => failed('network', 'ECONNREFUSED'))
  const softClaim = createLegacyQuotaClaim({
    enabled: true,
    transport: soft.transport,
    nowMs: () => NOW,
    writeDeviceFingerprint: async () => FINGERPRINT,
    getSessionEpoch: () => 1,
  })
  const softSnapshot = await softClaim.claim()
  assert.equal(softSnapshot.status, 'failed')
  assert.equal(softSnapshot.message.includes('ECONNREFUSED'), false, '原始错误文本不透给界面')

  const hard = createFakeTransport(() => {
    throw new Error('传输层炸了')
  })
  const hardClaim = createLegacyQuotaClaim({
    enabled: true,
    transport: hard.transport,
    nowMs: () => NOW,
    writeDeviceFingerprint: async () => FINGERPRINT,
    getSessionEpoch: () => 1,
  })
  const hardSnapshot = await hardClaim.claim() // 不 reject 才算过
  assert.equal(hardSnapshot.status, 'failed')
  assert.equal(hardSnapshot.message.includes('炸了'), false)
})

test('[D8] 同代并发：复用一次执行（连点重试不发两个请求）', async () => {
  let resolveClaim
  const gate = new Promise((settle) => {
    resolveClaim = settle
  })
  const { transport, calls } = createFakeTransport(async () => {
    await gate
    return ok(200, { quota: 8 })
  })
  const claim = createLegacyQuotaClaim({
    enabled: true,
    transport,
    nowMs: () => NOW,
    writeDeviceFingerprint: async () => FINGERPRINT,
    getSessionEpoch: () => 3,
  })

  const first = claim.claim()
  const second = claim.claim()
  resolveClaim()
  const [a, b] = await Promise.all([first, second])

  assert.equal(calls.length, 1, '同一代只允许发一次')
  assert.equal(a, b, '并发调用拿到同一个结果')
  assert.equal(a.status, 'claimed')
})

test('[D9] 认领金额只在元上取值：不推导、不换算', async () => {
  const { transport } = createFakeTransport(() => ok(200, { data: { claimed_yuan: '3.25' } }))
  const claim = createLegacyQuotaClaim({
    enabled: true,
    transport,
    writeDeviceFingerprint: async () => FINGERPRINT,
    getSessionEpoch: () => 1,
  })
  const snapshot = await claim.claim()
  assert.equal(snapshot.quotaYuan, 3.25, '字符串数字也要归一成数字，且按元原样')
  assert.equal(snapshot.status, 'claimed')
})
