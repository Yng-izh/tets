/**
 * W13-06 启动闸门 / 只读模式在启动序列里的**接入点**（W14-01 子项 C 第 3 条）。
 *
 * 本文件不做判定，只做三件事：
 *   1. 把「启动时要问的那几个事实」（本机版本号 / 平台 / 上次检查时刻 / 快照 / 渠道 / 变体 / snooze）
 *      原样交给 `decideStartupGate`（W13-06 的唯一真源，判定顺序在那里，一个字都不在这里重写）；
 *   2. 把 `forced` 那一档翻成**只读模式**（`readOnlyModeForGate`）并投影成 Shell 可读的窄快照
 *      （`readOnly` / `reason` / `requiredVersionCode`）；
 *   3. 把结果包成 `{ gate, readOnly }` 交给启动序列 —— 界面只读这两块，不自己判档位。
 *
 * 为什么本包不自己弹窗 / 不加 UI：启动闸门的**决策**必须与渲染分开，否则「强制更新」这件事
 * 就会被写进某个页面的 effect 里，第二个入口忘了判 = 用户可以绕过只读。判定在这里，UI 在 `app/`。
 */
import { decideStartupGate } from '../../../../src/features/updates/index.js'
import type { StartupGateInput, GateDecision } from '../../../../src/features/updates/index.js'
import { readOnlyModeForGate, toShellSnapshot } from '../../../../src/features/updates/index.js'
import type { ShellReadOnlySnapshot } from '../../../../src/features/updates/index.js'

export type StartupUpdateGateState = {
  /** 档位判定（`none` / `soft` / `forced` + 原因码）。 */
  readonly gate: GateDecision
  /** Shell 窄投影：要不要锁 + 锁的原因 + 目标版本号。 */
  readonly readOnly: ShellReadOnlySnapshot
  /** 这次判定是否来自缓存快照（陈旧快照不许判 forced，由 W13-06 保证）。 */
  readonly fromSnapshot: boolean
}

/** 启动时算一次闸门（**无副作用**：不发请求、不写存储，拉清单由调用方先做完再传快照进来）。 */
export const deriveStartupUpdateGate = (input: StartupGateInput): StartupUpdateGateState => {
  const result = decideStartupGate(input)
  return {
    gate: result.decision,
    readOnly: toShellSnapshot(readOnlyModeForGate(result.decision, input.now)),
    fromSnapshot: result.fromSnapshot,
  }
}

export type { StartupGateInput, GateDecision, ShellReadOnlySnapshot }
