// [layer: unit | 依赖: 无（内存 SQLite 驱动 + 内存宿主端口 + 真实内容寻址仓 / 真实备份适配器，不碰 RN / Expo） | 耗时: <20s]
//
// 装配层三处已确认缺陷的回归钉（productionAssembly.ts）：
//   ① **scopeId 装配时冻结**：boot 时求值成字符串 ⇒ 登录 / 切号后内容寻址仓仍写旧 `scopeHash`，
//      附件去重可跨账号命中（P0-06 串味）。要求：调用时求值，且会话仓与附件仓拿到同一个动态来源。
//   ② **备份目录不分 scope**：`input.dir` 没按 `scopeKey` 分目录 ⇒ `catalog.list()` 把 A 的恢复点
//      id 列给 B。要求：新写入落 `<dir>/<scopeKey>/`，读取先查新路径、找不到回落旧平铺路径，
//      并在目录结果上标 `legacy`（既有用户的旧备份不许凭空消失）。
//   ③ **加密能力与密钥未接线**：启动时没重探 `refreshBackupCryptoCapability()`，也没经
//      `createBackupKeyStore` 读密钥。要求：启动重探一次能力 + 经 key-store 读密钥；
//      能力不可用 / 密钥损坏 ⇒ 装配失败关闭并给真实原因（绝不静默明文）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/r2asm-scope.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { makeSession } from '../helpers/repository-contract.mjs'

installTsResolve()
installEndpointsGlobals()

const adapters = await loadTsModule('apps/mobile/src/shell/adapters/index.ts')
const assembly = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const { createMobileAttachmentDeps } = await loadTsModule('apps/mobile/src/shell/adapters/attachmentDeps.ts')
const { createMobileSessionStore } = await loadTsModule('apps/mobile/src/shell/adapters/sessionStore.ts')
const { createSqliteSessionRepository } = await loadTsModule('src/infrastructure/storage/sqlite/repository.ts')
const { createMemorySqliteDriver } = await loadTsModule('src/infrastructure/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('src/infrastructure/storage/sqlite/schema.ts')
const { composeRoot } = await loadTsModule('apps/mobile/src/shell/composeRoot.ts')
const { scopeKeyOf } = await loadTsModule('apps/mobile/src/shell/adapters/dataProtectionDeps.ts')
const { DEFAULT_BACKUP_DIR } = await loadTsModule('packages/infrastructure/src/backup/private-dir-adapter.ts')
const { normalizeLogicalPath, FilePortError } = await loadTsModule('src/services/platform/filePort.ts')

const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const BACKUP_KEY_REF_STORE_KEY = 'jingluo.backup.keyRef.v1'

// ───────────────────────────────────────────────────────── 内存宿主端口

/** 普通 `FilePort`（备份目录 / 暂存区用）。`paths()` 用来观测「到底写到了哪个路径」。 */
const createMemoryFilePort = () => {
  const map = new Map()
  const put = (rawPath, bytes) => map.set(normalizeLogicalPath(rawPath), new Uint8Array(bytes))
  return {
    map,
    paths: () => [...map.keys()].sort(),
    put,
    async readBytes(rawPath) {
      const p = normalizeLogicalPath(rawPath)
      const bytes = map.get(p)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${p}`)
      }
      return bytes.slice()
    },
    async writeBytes(rawPath, bytes) {
      put(rawPath, bytes)
    },
    async exists(rawPath) {
      return map.has(normalizeLogicalPath(rawPath))
    },
    async remove(rawPath) {
      map.delete(normalizeLogicalPath(rawPath))
    },
    async list(prefix = '') {
      const norm = prefix === '' ? '' : normalizeLogicalPath(prefix)
      return [...map.keys()].filter((key) => norm === '' || key === norm || key.startsWith(`${norm}/`)).sort()
    },
  }
}

/** 真的具备原子发布能力的端口（内容寻址仓要 `writeAtomic` / `stat`）。 */
const createDurableFilePort = () => {
  const map = new Map()
  const put = (rawPath, bytes) => {
    const p = normalizeLogicalPath(rawPath)
    map.set(p, new Uint8Array(bytes))
    return p
  }
  return {
    map,
    paths: () => [...map.keys()].sort(),
    async readBytes(rawPath) {
      const p = normalizeLogicalPath(rawPath)
      const bytes = map.get(p)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${p}`)
      }
      return bytes.slice()
    },
    async writeBytes(rawPath, bytes) {
      put(rawPath, bytes)
    },
    async exists(rawPath) {
      return map.has(normalizeLogicalPath(rawPath))
    },
    async remove(rawPath) {
      map.delete(normalizeLogicalPath(rawPath))
    },
    async list(prefix = '') {
      const norm = prefix === '' ? '' : normalizeLogicalPath(prefix)
      return [...map.keys()].filter((key) => norm === '' || key === norm || key.startsWith(`${norm}/`)).sort()
    },
    async writeAtomic(targetPath, bytes) {
      return { path: put(targetPath, bytes), byteLength: bytes.length, sha256: await sha256Hex(bytes) }
    },
    async renameAtomic(fromPath, toPath) {
      const from = normalizeLogicalPath(fromPath)
      const bytes = map.get(from)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${from}`)
      }
      map.delete(from)
      map.set(normalizeLogicalPath(toPath), bytes)
    },
    async stat(rawPath) {
      const bytes = map.get(normalizeLogicalPath(rawPath))
      return bytes === undefined ? null : { byteLength: bytes.length, mtimeMs: 1_700_000_000_000 }
    },
  }
}

const createMemoryNetworkPort = () => ({
  fetchJson: async () => ({ status: 200, headers: {}, data: {} }),
  fetchStream: async () => {
    throw new Error('r2asm-scope：本用例不发流式请求')
  },
})

const createMemorySecureStore = (initial = []) => {
  const map = new Map(initial)
  return {
    map,
    async get(key) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    },
  }
}

const createMemoryPlatformAdapters = () => {
  const capability = () => ({ status: 'available', reason: 'supported', detail: '' })
  return {
    lifecycle: {
      capability,
      snapshot: () => ({ foreground: true, networkOnline: true, updatedAt: 1_700_000_000_000 }),
      subscribe: () => () => {},
    },
    clipboardAudio: {
      capability: () => ({ clipboard: capability(), audio: capability() }),
      writeText: async () => {},
      readText: async () => '',
      playCue: async () => {},
    },
    checkout: {
      capability,
      openPayPage: async () => ({ status: 'opened' }),
      verifyPayment: async () => ({ status: 'verified' }),
    },
    deviceIdentity: {
      capability,
      read: async () => ({ deviceId: 'dev-r2asm', createdAt: 1_700_000_000_000 }),
      rotate: async () => ({ deviceId: 'dev-r2asm-2', createdAt: 1_700_000_001_000 }),
    },
    appUpdate: {
      capability,
      installed: async () => ({ version: '1.0.0', versionCode: 1 }),
      check: async () => ({ kind: 'up-to-date', installed: { version: '1.0.0', versionCode: 1 } }),
      apply: async () => ({ installed: true, versionCode: 2 }),
    },
  }
}

/** 造一份「已建表的宿主环境」—— 与真机启动时装配拿到的入参同形。 */
const createHost = async ({ durable = false, secureStore = createMemorySecureStore() } = {}) => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => Date.now() })
  const files = createMemoryFilePort()
  const base = {
    platform: 'ios',
    driver,
    network: createMemoryNetworkPort(),
    secureStore,
    files,
    adapters: createMemoryPlatformAdapters(),
    baseUrl: 'https://consume.example.com',
  }
  if (durable) {
    return { driver, files, durableFiles: createDurableFilePort(), base, secureStore }
  }
  return { driver, files, base, secureStore }
}

/** 登录一个账号（真的经过账号层的 scope 切换点）。 */
const loginAs = async (features, accountId) => {
  await features.accounts.store.writeSession({
    identity: { accountId, email: `${accountId}@example.com`, displayName: accountId },
    token: {
      accessToken: `access-${accountId}`,
      refreshToken: `refresh-${accountId}`,
      expiresAtMs: Date.now() + 3_600_000,
    },
  })
  const restored = await features.accounts.store.readSession(accountId)
  assert.equal(restored?.identity?.accountId, accountId, `登录 ${accountId} 后活动 scope 必须切到它`)
}

const listOf = async (port, attachmentId) => {
  try {
    const bytes = await port.readOriginal(attachmentId)
    return bytes === undefined ? 'missing' : Buffer.from(bytes).toString('utf8')
  } catch (error) {
    return `throw:${error?.kind ?? error?.name ?? 'error'}`
  }
}

// ───────────────────────────────────── ① 切号后内容寻址仓按新 scopeHash 分树 ─────────────────────────────────────

test('R2-asm ①：切号后内容寻址仓写新 scopeHash —— 同一份字节跨账号不复用对象（不串味）', async () => {
  const host = await createHost({ durable: true })
  const env = await adapters.assembleFullMobileEnvironment({
    ...host.base,
    durableFiles: host.durableFiles,
  })
  const features = composeRoot(env).ports.features
  const attachments = features.attachments.port

  const bytes = new TextEncoder().encode('同一份字节：跨账号不许命中同一个对象')
  const sha = await sha256Hex(bytes)
  const write = async (attachmentId) => {
    await attachments.writeMeta({
      id: attachmentId,
      name: 'same.txt',
      mimeType: 'text/plain',
      size: bytes.length,
      sha256: sha,
    })
    await attachments.writeOriginal(attachmentId, bytes)
  }
  const objectPaths = () => host.durableFiles.paths().filter((p) => p.startsWith(`objects/`) && p.endsWith(`/${sha}`))

  // 游客（装配刚完成时的活动 scope）
  await write('att:guest')
  const guestPaths = objectPaths()
  assert.equal(guestPaths.length, 1, `游客写下的原件应只有 1 个对象，实际：${guestPaths.join(', ')}`)

  await loginAs(features, 'acct-A')
  await write('att:a')
  const afterA = objectPaths()
  assert.equal(afterA.length, 2, `A 登录后同一份字节必须落到**另一个** scopeHash 树上（跨账号不复用），实际：${afterA.join(', ')}`)
  assert.equal(afterA.filter((p) => guestPaths.includes(p)).length, 1, '游客那份对象仍在（不是被覆盖）')

  await loginAs(features, 'acct-B')
  // 读路径也按「调用时的 scope」：B 还没有自己那份对象，就不许命中 A 的（跨账号探测）。
  const seenByB = await listOf(attachments, 'att:a')
  assert.notEqual(seenByB, Buffer.from(bytes).toString('utf8'), `B 的 scope 下不许命中 A 的原件（跨账号探测），实际读到：${seenByB}`)

  await write('att:b')
  const afterB = objectPaths()
  assert.equal(afterB.length, 3, `B 登录后同一份字节必须是第三个对象（不复用 A 的），实际：${afterB.join(', ')}`)

  // 切回 A：还看得见自己那份；同账号内重复字节仍复用同一个对象（去重没被这次修复弄坏）。
  await loginAs(features, 'acct-A')
  assert.equal(await listOf(attachments, 'att:a'), Buffer.from(bytes).toString('utf8'))
  await write('att:a2')
  assert.equal(objectPaths().length, 3, '同一账号内重复字节必须复用同一对象')
})

// ──────────────────────────────── ② 会话仓与附件仓拿到同一个动态 scope 来源 ────────────────────────────────

test('R2-asm ②：scopeId 是**调用时求值**，且会话仓与附件仓共用同一份绑定（切号一起切）', async () => {
  let current = 'guest'
  const binding = assembly.createMobileObjectBinding(
    { durableFiles: createDurableFilePort() },
    { hash: sha256Hex, now: () => 1_700_000_000_000, readScopeId: () => current },
  )
  assert.notEqual(binding, undefined, '注入 durableFiles 时必须有绑定')

  // 钉住缺陷本身：装配时求值成字符串的话，这里会一直是 'guest'。
  assert.equal(binding.scopeId, 'guest')
  current = 'acct-A'
  assert.equal(binding.scopeId, 'acct-A', 'scopeId 必须在**取用时**求值（装配时冻结 = P0-06 串味）')

  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => Date.now() })
  // 两侧都拿**同一个 binding 引用**（与 productionAssembly 的接线一致）
  const sessionStore = createMobileSessionStore(driver, { objects: binding })
  const sessionRepo = createSqliteSessionRepository(driver, { objects: binding })
  const attachments = createMobileAttachmentDeps({
    driver,
    hash: sha256Hex,
    options: { hasher: sha256Hex, now: () => Date.now(), objects: binding },
  })

  const bytes = new TextEncoder().encode('会话与附件必须落在同一个 scope 树里')
  const sha = await sha256Hex(bytes)
  await attachments.port.writeMeta({ id: 'att:shared', name: 'a.txt', mimeType: 'text/plain', size: bytes.length, sha256: sha })
  await attachments.port.writeOriginal('att:shared', bytes)

  // 会话仓用同一份绑定读同一个对象：两侧「同一个 scope 源」才会命中。
  const blob = await sessionRepo.loadFile('att:shared')
  assert.notEqual(blob, undefined, '会话仓必须能读到附件仓写下的对象（同一 scope 树）')
  assert.equal(Buffer.from(new Uint8Array(await blob.arrayBuffer())).toString('utf8'), Buffer.from(bytes).toString('utf8'))

  // 切号：两侧必须**一起**失效（同源），漏一个 = 有一侧还停在旧 scope。
  current = 'acct-B'
  const attachmentAfterSwitch = await listOf(attachments.port, 'att:shared')
  assert.notEqual(attachmentAfterSwitch, Buffer.from(bytes).toString('utf8'), '切号后附件仓不许再命中旧 scope 的对象')
  const switched = await sessionRepo.loadFile('att:shared').then(
    (value) => (value === undefined ? 'missing' : 'leaked'),
    (error) => `throw:${error?.kind ?? error?.name ?? 'error'}`,
  )
  assert.notEqual(switched, 'leaked', '切号后会话仓不许再读到旧 scope 的对象（与附件仓同源）')
  // 会话读本身照常（主库不分 scope，只有原件树分 scope）
  assert.deepEqual(await sessionStore.loadSessionSummaries(), [])
})

// ─────────────────────────────── ③ 新备份落 <dir>/<scopeKey>/，且不列给别的账号 ───────────────────────────────

test('R2-asm ③：新备份落 `<dir>/<scopeKey>/`；A 的恢复点 id 不列给 B', async () => {
  const host = await createHost()
  const env = await adapters.assembleFullMobileEnvironment({ ...host.base, readTombstones: async () => [] })
  const features = composeRoot(env).ports.features

  await loginAs(features, 'acct-A')
  await features.sessions.store.saveSession(
    makeSession('s-1', { messages: [{ id: 'u', role: 'user', content: '你好', files: [], createdAt: 1 }] }),
  )
  await features.dataProtection.guard(async () => undefined)

  const keyA = scopeKeyOf('acct-A')
  const rootPrefix = `${DEFAULT_BACKUP_DIR}/`
  const scopedPrefixA = `${rootPrefix}${keyA}/`
  const backupPaths = host.files.paths().filter((p) => p.startsWith(rootPrefix))
  assert.equal(
    backupPaths.some((p) => p.startsWith(scopedPrefixA) && p.endsWith('.manifest.json')),
    true,
    `新备份必须落 <dir>/<scopeKey>/：${backupPaths.join(', ')}`,
  )
  assert.deepEqual(
    backupPaths.filter((p) => !p.startsWith(scopedPrefixA)),
    [],
    '备份根目录下不许再出现平铺写入（否则隔离没做）',
  )

  const rowsA = await features.dataProtection.catalog.list()
  assert.equal(rowsA.length >= 1, true, 'A 自己要能看到自己的恢复点')
  assert.equal(rowsA.every((row) => row.legacy === undefined), true, '写在新布局里的那一代不该被标 legacy')

  // 换号：B 不该看见 A 的恢复点（缺陷原文：catalog.list() 把 A 的 id 列给 B）
  await loginAs(features, 'acct-B')
  const rowsB = await features.dataProtection.catalog.list()
  const leaked = rowsB.filter((row) => rowsA.some((own) => own.id === row.id))
  assert.deepEqual(leaked, [], `B 的目录里出现了 A 的恢复点：${leaked.map((row) => row.id).join(', ')}`)
})

// ─────────────────────────────── ④ 旧平铺备份仍可读（legacy 标注，不凭空消失） ───────────────────────────────

test('R2-asm ④：升级前写下（平铺）的备份仍可列出 / 预览，并标 legacy', async () => {
  const host = await createHost()
  const env = await adapters.assembleFullMobileEnvironment({ ...host.base, readTombstones: async () => [] })
  const features = composeRoot(env).ports.features

  await loginAs(features, 'acct-A')
  await features.sessions.store.saveSession(
    makeSession('s-legacy', { messages: [{ id: 'u', role: 'user', content: '旧布局', files: [], createdAt: 1 }] }),
  )
  await features.dataProtection.guard(async () => undefined)

  const rowsNew = await features.dataProtection.catalog.list()
  assert.equal(rowsNew.length, 1)
  const id = rowsNew[0].id

  // 把这一代**搬回旧的平铺布局** —— 等价于「用户升级前就写好的那份备份」。
  const rootPrefix = `${DEFAULT_BACKUP_DIR}/`
  const scopedPrefix = `${rootPrefix}${scopeKeyOf('acct-A')}/`
  for (const path of host.files.paths().filter((p) => p.startsWith(scopedPrefix))) {
    const bytes = await host.files.readBytes(path)
    await host.files.writeBytes(`${rootPrefix}${path.slice(scopedPrefix.length)}`, bytes)
    await host.files.remove(path)
  }
  assert.deepEqual(
    host.files.paths().filter((p) => p.startsWith(scopedPrefix)),
    [],
    '搬移之后新分区里应该什么都不剩（否则测的不是回退）',
  )

  const rowsLegacy = await features.dataProtection.catalog.list()
  assert.equal(rowsLegacy.length, 1, '旧平铺备份不许凭空消失')
  assert.equal(rowsLegacy[0].id, id)
  assert.equal(rowsLegacy[0].legacy, true, '回落旧路径读到的恢复点必须标 legacy')

  // 仍然可预览（能解密、能对上对象闭包）
  const preview = await features.dataProtection.catalog.preview(id)
  assert.equal(preview.counts.sessions, 1, `旧备份的会话数应可读出，实际：${JSON.stringify(preview.counts)}`)
})

// ───────────────────────── ⑤ 加密能力不可用 ⇒ 装配失败关闭（绝不落明文） ─────────────────────────

test('R2-asm ⑤：宿主没有 WebCrypto ⇒ 装配失败关闭并给真实原因（不静默明文）', async () => {
  const host = await createHost()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  // 模拟「有 getRandomValues 但没有 subtle」的壳（WebView 79 一类）：自检必须判不可用。
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: {
      getRandomValues: (target) => {
        for (let i = 0; i < target.length; i += 1) {
          target[i] = (i * 37 + 11) & 0xff
        }
        return target
      },
    },
  })
  try {
    await assert.rejects(
      () => adapters.assembleFullMobileEnvironment({ ...host.base }),
      (error) => {
        assert.match(String(error?.message), /备份加密能力自检未通过/)
        assert.match(String(error?.message), /no-subtle|宿主没有|不可信/)
        return true
      },
      '能力不可用时装配必须拒绝',
    )
  } finally {
    Object.defineProperty(globalThis, 'crypto', descriptor)
  }
  // 失败关闭的旁证：一个备份文件都没写出去（更没有明文备份）。
  assert.deepEqual(host.files.paths().filter((p) => p.includes('backup')), [])
})

// ───────────────────────── ⑥ 密钥记录损坏 ⇒ 装配失败关闭（不重建、不覆盖、不落明文） ─────────────────────────

test('R2-asm ⑥：备份密钥记录损坏 / 版本不认识 ⇒ 装配失败关闭，且不重建密钥', async () => {
  const corrupted = '{"schema":"jingluo.backup.keyRef","version":99,"keyVersion":1}'
  const secureStore = createMemorySecureStore([[BACKUP_KEY_REF_STORE_KEY, corrupted]])
  const host = await createHost({ secureStore })

  await assert.rejects(
    () => adapters.assembleFullMobileEnvironment({ ...host.base }),
    (error) => {
      assert.match(String(error?.message), /备份密钥不可用/)
      assert.match(String(error?.message), /unsupported-version/)
      return true
    },
  )
  assert.equal(await secureStore.get(BACKUP_KEY_REF_STORE_KEY), corrupted, '读坏时绝不许覆盖 / 重建那条记录')
  assert.deepEqual(host.files.paths().filter((p) => p.includes('backup')), [], '装配失败时不许留下任何备份文件')

  // JSON 都解不开也一样失败关闭（不是「当成没有、顺手生成一把」）。
  const brokenJson = createMemorySecureStore([[BACKUP_KEY_REF_STORE_KEY, '{not json']])
  const host2 = await createHost({ secureStore: brokenJson })
  await assert.rejects(
    () => adapters.assembleFullMobileEnvironment({ ...host2.base }),
    /备份密钥不可用/,
  )
  assert.equal(await brokenJson.get(BACKUP_KEY_REF_STORE_KEY), '{not json')
})

// ───────────── ⑦ 上一代（无版本头）密钥记录：补版本字段后仍可用（既不是重建也不丢旧备份） ─────────────

test('R2-asm ⑦：旧格式密钥记录按**同一份口令与盐**升级为版本化记录（KEK 不变）', async () => {
  const legacyRecord = JSON.stringify({
    keyVersion: 1,
    passphrase: 'legacy-passphrase-r2asm',
    saltHex: '000102030405060708090a0b0c0d0e0f',
  })
  const secureStore = createMemorySecureStore([[BACKUP_KEY_REF_STORE_KEY, legacyRecord]])

  const keyRef = await assembly.resolveBackupKeyRefAtBoot({ secureStore })
  assert.equal(keyRef.keyVersion, 1)
  assert.equal(keyRef.passphrase, 'legacy-passphrase-r2asm', '升级不许换口令（换了 = 旧备份永久打不开）')
  assert.equal(Buffer.from(keyRef.salt).toString('hex'), '000102030405060708090a0b0c0d0e0f', '升级不许换盐')

  const upgraded = JSON.parse(await secureStore.get(BACKUP_KEY_REF_STORE_KEY))
  assert.equal(upgraded.schema, 'jingluo.backup.keyRef', '升级后必须带上记录格式标识')
  assert.equal(upgraded.version, 1)
  assert.equal(upgraded.passphrase, 'legacy-passphrase-r2asm')
  assert.equal(upgraded.saltHex, '000102030405060708090a0b0c0d0e0f')
  assert.equal(typeof upgraded.kdfVersion, 'number')
  // 再跑一次必须幂等（读得出来就不再写）。
  const again = await assembly.resolveBackupKeyRefAtBoot({ secureStore })
  assert.deepEqual(JSON.parse(await secureStore.get(BACKUP_KEY_REF_STORE_KEY)), upgraded)
  assert.equal(again.passphrase, keyRef.passphrase)
})
