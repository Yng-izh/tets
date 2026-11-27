import type { WaitHint } from './waitStage.js'

/**
 * 同一档提示重复写入时保持引用不变，避免组件无谓重渲染。
 * 阶段与分档也要进签名：只换了阶段/档位（文案 key 恰好没变，例如重试期升到 30s）时，
 * 组件仍需要拿到新的 `tier` / `actions`。
 */
export const hintSignature = (hint: WaitHint) =>
  [
    hint.key,
    hint.params ? JSON.stringify(hint.params) : '',
    hint.stage ?? '',
    hint.tier?.afterMs ?? '',
    hint.actions ? '1' : '0',
  ].join('|')

/**
 * 换掉/清掉某个会话的等待提示，返回新的映射；没有变化时返回**同一个对象**（引用不变）。
 * 清掉时直接删键、不留 undefined 空壳（组件订阅的是 key 本身）。
 */
export const applyWaitHint = (
  hints: Record<string, WaitHint>,
  sessionId: string,
  hint?: WaitHint
): Record<string, WaitHint> => {
  const current = hints[sessionId]
  if (hint) {
    return current && hintSignature(current) === hintSignature(hint)
      ? hints
      : { ...hints, [sessionId]: hint }
  }
  if (!current) {
    return hints
  }
  const next: Record<string, WaitHint> = {}
  for (const [id, value] of Object.entries(hints)) {
    if (id !== sessionId) {
      next[id] = value
    }
  }
  return next
}
