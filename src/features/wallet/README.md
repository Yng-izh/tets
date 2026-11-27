# wallet（F06 账本域）

余额 / 兑换 / 使用记录 / 领取。**没有 UI**，只有端口 + 纯 selector + 一个服务外壳。

## 唯一权威：服务端账本

落成四条禁令（每条都能在 `service.ts` 里指到行）：

1. **没有写账通道。** 网关端口上没有 `setBalance`，服务上也没有「本地加积分」的方法。
   `applyLocalBalance(points)` 存在只是为了**显式拒绝**：它抛 `WalletError('localWriteForbidden')`，
   不是一条可用路径。静默忽略比抛错更危险 —— 那会让人以为本地改成功了。
2. **数值方向只有一条：** `服务端响应 → serverBalance → 展示投影 →（可选）落缓存`。
   缓存**从不**回写 `serverBalance`；回写只发生在 `fetchBalance` / `redeem` / `claim` 的服务端响应上。
   `restoreFromCache()` 因此只能产出 `authoritative: false` 的投影，且不会把已有的权威值降级成猜测值。
3. **超时 ≠ 失败。** `redeem` / `claim` 超时返回 `{ kind: 'timeout' }`，文案要求先查账本；
   自动重试被刻意排除（重试必须带同一个 `requestId`，由调用方拍板）。
4. **缺幂等键失败关闭。** `requestId` 为空一律 `missingIdempotencyKey`，绝不替调用方编随机 / 时间戳 id。

## 预算与阈值

`WALLET_BALANCE_MAX_AGE_MS` / `WALLET_USAGE_PAGE_LIMIT` 定义在 `types.ts`。
没有搬进 `src/services/limits.ts` 的原因是：该文件不在 W8-08 的 write scope 内。
P4 收口时把这两个常量上移进 `LIMITS`，并把本目录加进 `scripts/check-limits.mjs` 的 `WATCHED` 清单。

## 缓存策略（手写）

`pure/cachePolicy.ts` 的 `decideBalanceFetch()`：在飞 → `join`；账本可能刚被服务端改过
（`authoritativeWritePending`，即刚兑换 202 / 刚收到支付回调）→ 必 `fetch`；没有服务端值或已过期 → `fetch`；
否则 `hit`。TTL 单独用是不够的 —— 上面那两种时机里，缓存里的是「旧的正确值」，按 TTL 命中就会给用户
看一个已经不对的余额。

本仓库**没有 TanStack Query**，也不引入。接入它属于 **P4 的可选演进**（`decideBalanceFetch` 的
输入就是现成的 `staleTime` / `refetchOnWindowFocus` 语义）。

## 用例

`tests/unit/w8-08-feat-commerce-account.test.mjs`：余额不因本地恢复而回写（B19）、
缺幂等键失败关闭、缓存决策顺序。
