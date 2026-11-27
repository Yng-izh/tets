/**
 * W8-00：测试用「快照密钥端口」收口（供 dp2 / dp6 / p3f / w5 与 w8-00 回归用例复用）。
 *
 * 为什么需要它：W7-1 之后快照认证加密在**生产上默认开机**（`guard.ts` / `backup.ts` 的默认后端
 * 先 `openSnapshotCryptoOptions()`，密钥落宿主 `localStorage`）。Node 里没有宿主 `localStorage`，
 * 于是任何"无参"入口（`createHistoryCommitGuard(op)`、`openSnapshotCryptoOptions()`、
 * `createImportOverwriteSnapshotGuard()` ……）都会按**失败关闭**抛
 * `SecureStoreError('unavailable','host localStorage is not available for snapshot keys')`。
 *
 * 那正是要保住的行为（见 `w8-00-crypto-default-regression.test.mjs`），**不能**为了跑测试把它放宽。
 * 单测要跑，就必须显式注入一对测试端口：内存 `SecureStorePort` + `node:crypto` 端口，
 * 经各入口已有的 `crypto` 注入口传进去（`SnapshotCryptoOptions` / `SnapshotCryptoProvisionOptions`
 * 两者字段同形：`{ store, crypto, keyVersion, iterations }`）。
 *
 * 迭代次数统一取 100_000（与 `w6a-snapshot-crypto-idb.test.mjs` 同口径）：这是下限，
 * 600k 会让整套单测慢到不可接受；下限本身由 W5-4 / P3-g 的用例守。
 *
 * 注意（懒加载）：本文件在**函数内**才 import `.ts`，因为静态 import 会在宿主测试文件调用
 * `installTsResolve()` 之前求值 —— 那时还没有 `.js → .ts` 解析钩子，会 ERR_MODULE_NOT_FOUND。
 */
import { createNodePort } from './p3g-node-port.mjs'

/** 测试统一迭代次数（PBKDF2 下限口径，见文件头）。 */
export const SNAPSHOT_TEST_ITERATIONS = 100_000
/** 测试统一密钥版本。 */
export const SNAPSHOT_TEST_KEY_VERSION = 'v1'
/** 确定性密钥材料：32 字节的 64 个小写十六进制字符（形状必须过 `snapshotKeyManager` 的校验）。 */
export const SNAPSHOT_TEST_MATERIAL = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'

/**
 * 造一个密钥端口包。
 *
 * @param {object} [options]
 * @param {boolean} [options.seeded] `true`（缺省）= 预置密钥环（材料 + 版本指针），
 *   这样直接交给 `openIdbSnapshotStore(...)` / `openIdbSnapshotCatalog(...)` 就已经是"有密钥 ⇒ 必须信封"；
 *   `false` = 空密钥环，留给 `ensureKey()` 首次生成（用于钉"生成后能读回"这类行为）。
 * @param {string} [options.keyVersion]
 * @param {string} [options.material]
 * @param {number} [options.iterations]
 * @returns {Promise<{ store: object, crypto: object, keyVersion: string, iterations: number, options: object }>}
 */
export const createSnapshotCryptoFixture = async ({
  seeded = true,
  keyVersion = SNAPSHOT_TEST_KEY_VERSION,
  material = SNAPSHOT_TEST_MATERIAL,
  iterations = SNAPSHOT_TEST_ITERATIONS,
} = {}) => {
  const [{ createFakeSecureStore }, seal] = await Promise.all([
    import('../../src/services/platform/secureStoreFake.ts'),
    import('../../src/services/chat/protection/snapshotCrypto.ts'),
  ])
  const store = createFakeSecureStore()
  if (seeded) {
    // 先材料、后指针：与 snapshotKeyManager.ensureKey 的写序一致（中间崩溃只会留下"有材料没指针"）。
    await store.set(`${seal.SNAPSHOT_KEY_MATERIAL_PREFIX}${keyVersion}`, material)
    await store.set(seal.SNAPSHOT_KEY_VERSION_STORE_KEY, keyVersion)
  }
  const crypto = createNodePort({ cacheKdf: true })
  return { store, crypto, keyVersion, iterations, options: { store, crypto, keyVersion, iterations } }
}

/**
 * 判断一个错误是不是"密钥/认证"类的失败（不是具体 reason 前缀）。
 *
 * 用于把"篡改后必须失败"的期望从明文期的 `hash-mismatch` / `length-mismatch`
 * 改成与加密无关的口径：信封路的失败形态是 `SnapshotCryptoError`（`wrong-key-or-corrupt` 等）。
 * @param {unknown} error
 * @returns {boolean}
 */
export const isSnapshotAuthFailure = (error) =>
  (error !== null && typeof error === 'object' && error.name === 'SnapshotCryptoError') ||
  /hash-mismatch|length-mismatch|wrong-key-or-corrupt|Snapshot crypto/.test(String(error?.message ?? ''))
