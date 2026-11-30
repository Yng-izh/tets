/**
 * 过渡期门面（Phase 2）：测试替身真源已迁到 `packages/testing/src/fakes/secure-store.ts`。
 *
 * 保留本路径只为不打断既有单测；**生产代码不得 import 本文件** ——
 * `MONO-NO-FAKE-IN-PROD` 会把「生产入口引用 *Fake 门面」判为硬错误（方案病灶 4）。
 * Phase 5 收口时删除本文件，调用方改走 `@jingluo/testing/fakes/secure-store`。
 */
export * from '../../../packages/testing/src/fakes/secure-store.js'
