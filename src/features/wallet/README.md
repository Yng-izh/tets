# wallet（F06 账本域）

余额 / 兑换 / 使用记录 / 领取。**没有 UI**，只有端口 + 纯 selector + 一个服务外壳。

## owner（负责人）

W8-08。端口增删必须同步 `tests/unit/w8-08-feat-commerce-account.test.mjs` 的账本段（B19 + 幂等/缓存用例）。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 入口 | 说明 |
|---|---|---|
| 读余额 | `createWalletService(deps)` → `fetchBalance()` | 服务端响应是唯一权威；成功后**只在这里**抬 `serverBalance` |
| 使用记录 | 同上 → `fetchUsage({limit, cursor})` | 分页上限 `WALLET_USAGE_PAGE_LIMIT`；超时按「结果未知」处理 |
| 兑换 / 领取 | 同上 → `redeem({cardNo, requestId})` / `claim({requestId})` | 缺 `requestId` → `missingIdempotencyKey`（失败关闭，绝不替调用方编 id） |
| 首屏恢复 | 同上 → `restoreFromCache()` | 只能产出 `authoritative: false` 的投影，且不降级已有权威值 |
| 本地写账 | 同上 → `applyLocalBalance(points)` | **存在只为显式拒绝**：恒抛 `WalletError('localWriteForbidden')` |
| 展示态 | `shouldShowSyncing(snapshot)` | 「同步中」是独立状态，不靠「余额为空」猜 |
| 缓存策略（纯） | `decideBalanceFetch(input)` | 在飞 → `join`；有待确认的权威写入 / 无服务端值 / 过期 → `fetch`；否则 `hit` |
| 投影（纯） | `emptyProjection` / `projectFromServer` / `projectFromCache` / `projectPendingCredit` | 方向单向：服务端 → 投影 →（可选）缓存 |
| 选择器（纯） | `selectBalanceCacheKey` / `selectIsDisplayStale` / `selectProjectionAgeMs` / `selectUsageTotal` / `selectLatestUsage` | 全部纯函数 |
| 付款后自动兑现（纯，W13-03） | `planAutoRedeem(input)` / `settleRedeemAttempt(input)` / `redactCard` / `mergeRedeemedOrderIds` / `redeemRequestIdOf` | 数据源是「订单接口里最新的待兑现订单」，不是已兑流水；幂等键 `redeem:<orderId>` 由订单号确定，同一单不会二次扣；处理中/失败都给「去兑换」且 `autoRetry: false`；输出只带遮盖后的卡号（`CARD_MASK` + 后 4 位） |
| 常量/错误/类型 | `WALLET_BALANCE_MAX_AGE_MS` / `WALLET_USAGE_PAGE_LIMIT` / `WalletError` / `WalletErrorKind`；`WalletSnapshot` / `BalanceProjection` / `UsageRecord` / `UsagePage` / `RedeemInput` / `RedeemOutcome` / `ClaimOutcome` / `WalletResult` / `WalletGateway` / `WalletCallOutcome` / `BalanceProjectionStore` / `ClockPort` | `WalletCallOutcome.timeout` = **结果未知**，单独一态 |

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| **账本余额 / 使用记录** | 服务端（`WalletGateway.fetchBalance` / `fetchUsage` / `redeem` / `claim`） | 唯一权威来源；本地**没有**写账通道（`setBalance` 在端口上根本不存在） |
| **本地余额投影** | **本模块**（`BalanceProjectionStore.read`/`write`/`clear`） | 唯一所有者；只用于首屏展示，读出恒 `authoritative: false`，从不回写 `serverBalance` |
| 兑换 / 领取结果 | 服务端响应（`RedeemOutcome` / `ClaimOutcome`） | 只读；`timeout` 时保留「未知」语义，不猜入账 |
| 幂等键 `requestId` | 调用方 | 本层只校验非空，绝不生成 |
| 新鲜度 TTL | 本模块 `WALLET_BALANCE_MAX_AGE_MS` | 唯一所有者（P4 收口时上移进 `services/limits.ts` 的 `LIMITS`） |

## 依赖白名单

- **零**外部 import：本目录只用自身文件（`types.ts` / `ports.ts` / `pure/*` 由 `index.ts` 与 `service.ts` 内部引用）。
- 不 import `src/services/**`、不 import `purchases` / `accounts`（订单侧的余额刷新信号由装配层接），
  不 import `idb` / `@capacitor/*` / 支付 SDK / `src/app/**`。

禁止：任何「本地加积分 / 改余额」的可用路径（`applyLocalBalance` 只允许抛错）、
`services/chat/db.ts`、`Date.now` / `Math.random`（时间由 `ClockPort` 注入，id 由调用方给）。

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

## 测试映射

`tests/unit/w8-08-feat-commerce-account.test.mjs`：

- B19：余额不因本地恢复而回写（恢复只产出非权威投影，`applyLocalBalance` 被拒）；
- 账本：缺幂等键的兑换 / 领取失败关闭，且一次请求都不发；
- 手写缓存策略：新鲜余额命中缓存，有未确认入账时必须回读服务端。
