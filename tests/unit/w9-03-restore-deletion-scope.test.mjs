// [layer: unit | 依赖: fake-indexeddb（devDependencies；缺失即失败，不 skip）| 耗时: <10s]
// W9-03：把删除墓碑防复活 / 密码学擦除 / 多账号 scope 隔离接进**恢复生产链路**
// （10 §5.6、DS06 / DS07、B12 / B14）。
//
// 验的是接线，不是合同：合同本身由 w8-14 守着，这里证明 `restoreSnapshot` 真把
// `evaluateRestoreGate` / `assertScopeMatches` 放在了「写任何东西之前」，并且判定不通过时
// 现场逐字节不变。
//
// 每条防护都配一条负向对照（本文件末尾那条「把判定短路成恒 true」的元用例）：
// 短路之后被删除的会话**必须**复活、被擦除密钥的归档**必须**恢复成功、跨账号**必须**读得进去 ——
// 否则上面那些「被拒绝」的断言就没有分辨力（空实现也能全绿）。
//
// 装配口径：快照用**明文**目录/存储（与 p3f 用例一致），这样 manifest 可以被就地改写来造
// 「密封代次」「旧归档无 scopeId」这些形态；真正的信封/密钥路径由 w6a / w7 覆盖。
// 密钥环取 p3f-env 的共享 fake SecureStore（`snapshotCrypto()`），擦除 = 把材料从那个 store 里 remove。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w9-03-restore-deletion-scope.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()
const {
  backends,
  canonicalBytes,
  corruptLive,
  createIdbSnapshotPort,
  dumpLive,
  dumpProtection,
  openDB,
  reset,
  seedLive,
  snapshotCrypto,
  webCryptoSha256,
} = await import('../helpers/p3f-env.mjs')
const { defaultProtection, loadRestore, openDeps, retentionGuard } = await import('../helpers/p3f-restore-env.mjs')
const { SNAPSHOT_KEY_MATERIAL_PREFIX } = await import('../../src/services/chat/protection/snapshotCrypto.ts')
const { objectTombstone, scopeTombstone } = await import('../../src/services/chat/protection/deletionContract.ts')

/** 注入时钟：归属认领记录的时间戳必须可预期。 */
const NOW = 1_700_000_000_000
const SCOPE_A = 'acct-A'
const SCOPE_B = 'acct-B'

/**
 * 造一代明文快照（DP-2 那套后端：`openIdbSnapshotStore()` 不传密钥端口）。
 * 为什么不用 `takeSnapshot`：本文件要**改写** manifest（scope / encryption），而密封代次的 manifest
 * 与明文副本是逐字节对账的，改了就读不出来 —— 那一层口径归 w7 守。
 */
const takePlainSnapshot = async () => {
  const live = await backends.openIdbLiveSource()
  const store = await backends.openIdbSnapshotStore()
  const port = createIdbSnapshotPort({ live, store, hash: webCryptoSha256 })
  try {
    const manifest = await port.capture({ operation: 'clear-history' })
    await port.commit(manifest.backupId)
    return manifest.backupId
  } finally {
    live.close()
    store.close()
  }
}

const latestCommitted = async () => {
  const { gens } = await dumpProtection()
  const committed = gens.filter((g) => g.state === 'committed')
  assert.ok(committed.length > 0, 'expected a committed generation')
  return committed[committed.length - 1].backupId
}

/** 就地改写某代的 manifest 并按同一口径重算摘要（`verifySnapshot.computeManifestDigest` 同算法）。 */
const patchManifest = async (backupId, mutate) => {
  const db = await openDB(backends.PROTECTION_DB_NAME)
  const rec = await db.get('generations', backupId)
  const next = mutate({ ...rec.manifest })
  next.manifestSha256 = ''
  next.manifestSha256 = await webCryptoSha256(canonicalBytes(next))
  await db.put('generations', { ...rec, manifest: next })
  db.close()
  return next
}

/** 判定上下文：默认（设备全局 + 空墓碑 + 共享密钥环）+ 本用例的覆盖项。 */
const protectionOf = async (catalog, over) => ({ ...(await defaultProtection(catalog)), ...over })

/** 走生产入口恢复；`over` 覆盖判定上下文，`admission` 换掉整道判定（负向对照用）。 */
const restore = async (snapshotId, { over = {}, admission } = {}) => {
  const m = await loadRestore()
  const d = await openDeps()
  try {
    return await m.restoreSnapshot(snapshotId, {
      catalog: d.catalog,
      target: d.target,
      hash: d.hash,
      live: d.live,
      guard: retentionGuard('pre-restore'),
      protection: await protectionOf(d.catalog, over),
      now: () => NOW,
      ...(admission === undefined ? {} : { admission }),
    })
  } finally {
    d.close()
  }
}

/** 读落盘的归属认领记录（走目录句柄的端口，不是直接翻 IDB）。 */
const claimOf = async (backupId) => {
  const m = await loadRestore()
  const catalog = await m.openIdbSnapshotCatalog()
  try {
    return await catalog.readScopeClaim(backupId)
  } finally {
    catalog.close()
  }
}

const summary = (live) => ({
  sessions: Object.keys(live.sessions).sort(),
  files: Object.keys(live.files).sort(),
})

/**
 * 拒绝必须带对码，且**现场逐字节不变**（失败关闭，不许"先写一半再说"）。
 * 收 thunk 而不是 promise：promise 若在 `await dumpLive()` 之前就创建，那段间隙里
 * 拒绝没人接手，node 会记成 unhandledRejection（用例假红）。
 */
const expectFailClosed = async (run, code) => {
  const before = await dumpLive()
  await assert.rejects(run(), (err) => {
    assert.equal(err.name, 'RestoreError', `expected RestoreError, got ${err.name}: ${err.message}`)
    assert.equal(err.code, code, `expected ${code}, got ${err.code} (${String(err.detail)})`)
    return true
  })
  assert.deepEqual(await dumpLive(), before, '被拒绝的恢复不得改动现场')
}

const seededArchive = async ({ scopeId = SCOPE_A } = {}) => {
  await reset()
  await seedLive()
  const id = await takePlainSnapshot()
  await patchManifest(id, (m) => ({ ...m, scopeId }))
  return id
}

test('对照：不带墓碑时同一份归档恢复成功、三个会话都在（下面「少了 s1」才有归因）', async () => {
  const id = await seededArchive()
  // 先把现场清空：恢复后能看到 s1/s2/s3，只可能是因为它们从归档被写回，而不是「本来就在」
  await corruptLive()
  const result = await restore(id, { over: { activeScopeId: SCOPE_A } })
  assert.equal(result.ok, true)
  assert.deepEqual(result.protection.droppedObjectIds, [])
  assert.deepEqual(summary(await dumpLive()), { sessions: ['s1', 's2', 's3'], files: ['f1', 'f2'] })
  assert.equal(result.restored.sessions, 3)
})

test('墓碑：永久删除过的会话不复活（按引用闭包一并删掉的附件也不复活）', async () => {
  const id = await seededArchive()
  await corruptLive()
  const result = await restore(id, {
    over: {
      activeScopeId: SCOPE_A,
      tombstones: [
        objectTombstone({ objectId: 'session:s1', reason: 'session-delete', deletedAt: 1, scopeId: SCOPE_A }),
        objectTombstone({ objectId: 'file:f2', reason: 'reference-collect', deletedAt: 2, scopeId: SCOPE_A }),
      ],
    },
  })
  assert.equal(result.ok, true)
  // 判定把两个对象摘掉了，恢复结果里必须看得到「为什么少了它们」
  assert.deepEqual([...result.protection.droppedObjectIds].sort(), ['file:f2', 'session:s1'])
  // f2 只被 s1 引用 ⇒ 两者一起消失，现场不留孤儿附件字节
  assert.deepEqual(summary(await dumpLive()), { sessions: ['s2', 's3'], files: ['f1'] })
  assert.equal(result.restored.sessions, 2)
  assert.equal(result.restored.files, 1)
  // 缺图仍然缺图（s2 引用 fx）
  assert.equal(result.restored.missingFiles, 1)
})

test('墓碑：整份归档已被永久删除（scope 墓碑）→ 拒绝恢复，现场不变', async () => {
  const id = await seededArchive()
  await expectFailClosed(
    () =>
      restore(id, {
        over: {
          activeScopeId: SCOPE_A,
          tombstones: [scopeTombstone({ deletedAt: 3, scopeId: SCOPE_A })],
        },
      }),
    'scope-erased'
  )
})

test('密码学擦除：密钥版本的密钥材料被擦掉后，同一份归档不得恢复；材料放回才恢复（负向对照）', async () => {
  const id = await seededArchive()
  // 造一份「声明用 v1 加密」的归档：明文目录读不出解密能力，判定的输入只有 manifest 的声明 + 密钥环
  await patchManifest(id, (m) => ({ ...m, encryption: { algorithm: 'AES-256-GCM', keyVersion: 'v1' } }))
  const fixture = await snapshotCrypto()
  const materialKey = `${SNAPSHOT_KEY_MATERIAL_PREFIX}v1`
  const material = await fixture.store.get(materialKey)
  assert.equal(typeof material, 'string', '前置：测试密钥环里应当有 v1 的材料')

  try {
    // 擦除 = 材料没了（注销合同里的 eraseKeyVersions 就是这个效果）
    await fixture.store.remove(materialKey)
    await expectFailClosed(() => restore(id, { over: { activeScopeId: SCOPE_A } }), 'key-erased')

    // 负向对照：材料放回去，同一份归档立刻恢复成功 —— 上面那条拒绝确实来自密钥可读性
    await fixture.store.set(materialKey, material)
    await corruptLive()
    const result = await restore(id, { over: { activeScopeId: SCOPE_A } })
    assert.equal(result.ok, true)
    assert.equal(result.restored.sessions, 3)
  } finally {
    await fixture.store.set(materialKey, material)
  }
})

test('scope 隔离：归档属于别的账号（scope 不符）→ 拒绝恢复，现场不变', async () => {
  const id = await seededArchive({ scopeId: SCOPE_B })
  await expectFailClosed(() => restore(id, { over: { activeScopeId: SCOPE_A } }), 'scope-mismatch')
})

test('scope 隔离：不知道现在是谁（activeScope 未知）→ 拒绝恢复，不猜归属', async () => {
  const id = await seededArchive()
  await expectFailClosed(() => restore(id, { over: { activeScopeId: undefined } }), 'scope-unknown')
})

test('旧归档（没有 scopeId）：首次恢复做显式归属迁移并落盘，之后换账号恢复必然被拒', async () => {
  const id = await seededArchive()
  // 旧客户端写下的 manifest 根本没有 scopeId 字段
  await patchManifest(id, (m) => {
    const next = { ...m }
    delete next.scopeId
    return next
  })
  assert.equal(await claimOf(id), undefined, '前置：迁移之前不该有认领记录')

  await corruptLive()
  const first = await restore(id, { over: { activeScopeId: SCOPE_A } })
  assert.equal(first.ok, true, '旧归档不得被一刀切拒绝（升级后要能恢复自己的快照）')
  assert.equal(first.protection.claimed, true)
  assert.equal(first.protection.archiveScopeId, SCOPE_A)
  // 决定必须留痕：认给谁、什么时候、原来是什么形态
  assert.deepEqual(await claimOf(id), { scopeId: SCOPE_A, claimedAt: NOW, origin: 'missing-scope' })

  // 认领是归属事实：换个账号再恢复同一份归档 → 跨账号读，拒绝
  await expectFailClosed(() => restore(id, { over: { activeScopeId: SCOPE_B } }), 'scope-mismatch')
  // 原账号仍然可以恢复（迁移不是一次性消耗）
  const again = await restore(id, { over: { activeScopeId: SCOPE_A } })
  assert.equal(again.ok, true)
  assert.equal(again.protection.claimed, false, '已认领就不再重复认领')
})

test('旧归档（scopeId 只有设备全局占位符）：同样走显式迁移，origin 记为 device-global', async () => {
  const id = await seededArchive({ scopeId: 'device-global' })
  const result = await restore(id, { over: { activeScopeId: SCOPE_A } })
  assert.equal(result.ok, true)
  assert.equal(result.protection.claimed, true)
  assert.deepEqual(await claimOf(id), { scopeId: SCOPE_A, claimedAt: NOW, origin: 'device-global' })
})

test('没有判定上下文 → protection-unconfigured（判定不了就什么都不做）', async () => {
  const id = await seededArchive()
  const m = await loadRestore()
  const d = await openDeps()
  const bare = {
    listGenerations: () => d.catalog.listGenerations(),
    readManifest: (x) => d.catalog.readManifest(x),
    readObject: (x, o) => d.catalog.readObject(x, o),
    setProtected: (x, v) => d.catalog.setProtected(x, v),
    setOperation: (x, op) => d.catalog.setOperation(x, op),
  }
  try {
    await expectFailClosed(
      () =>
        m.restoreSnapshot(id, {
          catalog: bare,
          target: d.target,
          hash: d.hash,
          live: d.live,
          guard: retentionGuard('pre-restore'),
        }),
      'protection-unconfigured'
    )
  } finally {
    d.close()
  }
})

test('负向对照：把判定短路成恒 true，上面四条防护全部失效（证明断言有分辨力）', async () => {
  const allowAll = async (input) => ({
    verdict: {
      allowed: true,
      reasons: [],
      scopeId: SCOPE_A,
      restoredObjectIds: [...input.objectIds],
      droppedObjectIds: [],
      droppedGenerations: [],
    },
    archiveScopeId: SCOPE_A,
  })

  // 1) 墓碑失效 ⇒ 被永久删除的会话被复活
  const tombstoned = await seededArchive()
  await corruptLive()
  const revived = await restore(tombstoned, {
    over: {
      activeScopeId: SCOPE_A,
      tombstones: [
        objectTombstone({ objectId: 'session:s1', reason: 'session-delete', deletedAt: 1, scopeId: SCOPE_A }),
        objectTombstone({ objectId: 'file:f2', reason: 'reference-collect', deletedAt: 2, scopeId: SCOPE_A }),
      ],
    },
    admission: allowAll,
  })
  assert.equal(revived.ok, true)
  assert.deepEqual(summary(await dumpLive()), { sessions: ['s1', 's2', 's3'], files: ['f1', 'f2'] })

  // 2) 密钥擦除失效 ⇒ 密钥材料不在，归档照样被写回
  const erased = await seededArchive()
  await patchManifest(erased, (m) => ({ ...m, encryption: { algorithm: 'AES-256-GCM', keyVersion: 'v1' } }))
  const fixture = await snapshotCrypto()
  const materialKey = `${SNAPSHOT_KEY_MATERIAL_PREFIX}v1`
  const material = await fixture.store.get(materialKey)
  try {
    await fixture.store.remove(materialKey)
    const viaErased = await restore(erased, { over: { activeScopeId: SCOPE_A }, admission: allowAll })
    assert.equal(viaErased.ok, true)
  } finally {
    await fixture.store.set(materialKey, material)
  }

  // 3) scope 隔离失效 ⇒ 别的账号的归档照样读得进来
  const foreign = await seededArchive({ scopeId: SCOPE_B })
  const stolen = await restore(foreign, { over: { activeScopeId: SCOPE_A }, admission: allowAll })
  assert.equal(stolen.ok, true)

  // 4) 归属迁移失效 ⇒ 旧归档被直接写回，且**没有**留下认领记录（归属无据可查）
  const legacy = await seededArchive()
  await corruptLive()
  await patchManifest(legacy, (m) => {
    const next = { ...m }
    delete next.scopeId
    return next
  })
  const unrecorded = await restore(legacy, { over: { activeScopeId: SCOPE_A }, admission: allowAll })
  assert.equal(unrecorded.ok, true)
  assert.equal(unrecorded.protection.claimed, false)
  assert.equal(await claimOf(legacy), undefined)
})
