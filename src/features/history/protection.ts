/**
 * F09 protection：把 `services/chat/protection/guard.ts` 的快照守卫接到导入入口（**组合根**）。
 *
 * 为什么组合根留在装配侧、而不是 core：本文件只做「接线」。协议（`ProtectionPort`、凭据形状、
 * `'import-overwrite'` 操作名、以及 `commitImport` 对凭据的运行时核对）已经在
 * `@jingluo/core/history`；钩子是快照守卫，属数据保护切片（读宿主存储、跑 WebCrypto、开 IndexedDB）。
 * `packages/core` 被 MONO-CORE-PURE 与 MONO-CROSS-PKG-REL 明确禁止 import 根 `src/`，
 * 所以「core 的协议 + services 的守卫」只能在这里接起来 —— 对外形状与迁移前完全一致。
 *
 * 为什么必须走 guard：覆盖导入是**破坏性操作**，09 §5.3 要求「变更前有可验证快照」。
 * guard 已经实现「捕获 → 独立对账 → 提交快照 → 才放行」，这里只做两件事：
 *   1. 用 `'import-overwrite'` 这个操作名（与 dp-2 的口径一致，恢复点列表能认出来）；
 *   2. 凭据只在 guard 放行之后才产生（见 core/history/protection.ts），
 *      因此「没有快照也想写库」在本模块里无法表达。
 *
 * 密钥 / 后端由 guard 自己决定（生产默认：宿主存储 + AES-256-GCM 信封，拿不到密钥就抛错）；
 * 测试通过 `overrides.open` 注入内存端口，**不绕过** guard 的校验逻辑。
 */

import { createHistoryCommitGuard, type GuardOverrides } from '../../services/chat/protection/guard.js'
import { createImportProtection as createCoreImportProtection } from '../../../packages/core/src/history/protection.js'
import type { ProtectionPort } from '../../../packages/core/src/history/types.js'

/** 导入的破坏性操作名（与 dp-2 / backup.ts 的既有取值一致）。 */
export const IMPORT_PROTECTION_OPERATION = 'import-overwrite'

export const createImportProtection = (overrides: GuardOverrides = {}): ProtectionPort =>
  createCoreImportProtection(createHistoryCommitGuard(IMPORT_PROTECTION_OPERATION, overrides))
