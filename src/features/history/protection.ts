/**
 * F09 protection：把 `services/chat/protection/guard.ts` 的快照守卫接到导入入口。
 *
 * 为什么必须走它：覆盖导入是**破坏性操作**，09 §5.3 要求「变更前有可验证快照」。
 * guard 已经实现「捕获 → 独立对账 → 提交快照 → 才放行」，这里只做两件事：
 *   1. 用 `'import-overwrite'` 这个操作名（与 dp-2 的口径一致，恢复点列表能认出来）；
 *   2. 在 run 里发一张**授权凭据**（`verified: true`）。凭据只在 guard 放行之后才产生，
 *      因此「没有快照也想写库」在本模块里无法表达。
 *
 * 密钥 / 后端由 guard 自己决定（生产默认：宿主存储 + AES-256-GCM 信封，拿不到密钥就抛错）；
 * 测试通过 `overrides.open` 注入内存端口，**不绕过** guard 的校验逻辑。
 */

import { createHistoryCommitGuard, type GuardOverrides } from '../../services/chat/protection/guard.js'
import type { ProtectionPort, ProtectionReceipt } from './types.js'

/** 导入的破坏性操作名（与 dp-2 / backup.ts 的既有取值一致）。 */
export const IMPORT_PROTECTION_OPERATION = 'import-overwrite'

export const createImportProtection = (overrides: GuardOverrides = {}): ProtectionPort => {
  const guard = createHistoryCommitGuard(IMPORT_PROTECTION_OPERATION, overrides)
  return {
    run: <T>(run: (receipt: ProtectionReceipt) => Promise<T>): Promise<T> =>
      guard(async () => {
        const receipt: ProtectionReceipt = { operation: IMPORT_PROTECTION_OPERATION, verified: true }
        return run(Object.freeze(receipt))
      }),
  }
}
