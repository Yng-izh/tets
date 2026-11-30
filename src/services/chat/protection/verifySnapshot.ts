/**
 * Phase 4 门面：对账真源已迁到 `packages/core/src/data-protection/policy/verifySnapshot.ts`。
 *
 * 唯一的**注入点**：core 侧的 `verifySnapshot` 要求调用方给出 `canonicalize`（manifest 摘要要按
 * canonical 字节算），因为 canonical 序列化住在应用层的 `./canonical.ts`，core 不许反向依赖。
 * 本文件把 `canonicalBytes` 接上去 —— 判定逻辑一行都不在这里。
 */
import { canonicalBytes } from './canonical.js'
import { verifySnapshot as verifySnapshotWithPorts } from
  '../../../../packages/core/src/data-protection/policy/verifySnapshot.js'
import type { SnapshotManifest, SnapshotPort, VerifyOptions, VerifyResult } from './types.js'

export const verifySnapshot = async (
  manifest: SnapshotManifest,
  port: Pick<SnapshotPort, 'readObject'>,
  options: VerifyOptions
): Promise<VerifyResult> =>
  verifySnapshotWithPorts(manifest, port, { ...options, canonicalize: canonicalBytes })
