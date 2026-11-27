/**
 * 幂等键台账（F07）：同一把键只允许生效一次。
 *
 * 为什么需要它：支付回调、建单、发起支付这三个动作的重试语义都是「同一件事再说一遍」，
 * 而网络层无法保证只到达一次。台账是唯一能回答「这把我是不是已经处理过」的地方，
 * 且必须由**注入**（`PurchasesDeps.ledger`）—— 注入后用例才能把台账换成「无记忆」的桩，
 * 证明「去掉幂等键之后重复回调真的会入账两次」（负向对照）。
 *
 * 纯数据结构：不读时钟（atMs 由调用方传）、不用全局、不做 IO。
 */
export interface LedgerEntry {
  readonly key: string
  readonly value: string
  readonly atMs: number
}

export type RecordOutcome =
  | { readonly kind: 'recorded' }
  | { readonly kind: 'duplicate'; readonly entry: LedgerEntry }

export interface Ledger {
  has(key: string): boolean
  get(key: string): LedgerEntry | null
  record(key: string, value: string, atMs: number): RecordOutcome
  size(): number
  entries(): readonly LedgerEntry[]
}

export const createLedger = (): Ledger => {
  const entries = new Map<string, LedgerEntry>()
  return {
    has(key: string): boolean {
      return entries.has(key)
    },
    get(key: string): LedgerEntry | null {
      const entry = entries.get(key)
      return entry === undefined ? null : entry
    },
    record(key: string, value: string, atMs: number): RecordOutcome {
      const existing = entries.get(key)
      if (existing !== undefined) {
        return { kind: 'duplicate', entry: existing }
      }
      entries.set(key, { key, value, atMs })
      return { kind: 'recorded' }
    },
    size(): number {
      return entries.size
    },
    entries(): readonly LedgerEntry[] {
      return [...entries.values()]
    },
  }
}
