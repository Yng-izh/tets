/**
 * 认领状态的字面量联合（与 W13-02 `legacyQuotaClaim.ts` 的 `LegacyQuotaClaimStatus` 逐值一致）。
 *
 * 为什么不直接 `import type { LegacyQuotaClaimSnapshot }`：那会把 Presentation 层钉死到
 * `src/infrastructure/providers/*` 这条**基础设施**路径上，违反「Presentation → Feature / contracts」
 * 的依赖方向（03-architecture §2.2）。这里改成结构性契约：字段形状一致即可，装配时把真实现的
 * 快照直接传进来（结构兼容，无需转换）。
 *
 * 代价是这份字面量表要与上游保持同步 —— 所以它只有 6 个值，且取值就是上游的取值；
 * 一旦上游加值，`tsc` 会在装配点（`accountSession.ts` 的断言处）报错，不会静默漂移。
 */
export type LegacyQuotaClaimStatusLike = 'idle' | 'disabled' | 'superseded' | 'claimed' | 'empty' | 'failed'
