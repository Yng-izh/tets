# purchases（F07 订单域）

建单 / 支付 / 对账 / 恢复 + 支付回调。**没有 UI**，只有端口 + 纯状态机 + 幂等台账 + 服务外壳。

## owner（负责人）

W8-08。端口与状态机改动必须同步 `tests/unit/w8-08-feat-commerce-account.test.mjs` 的订单段（A14/A15 + 补偿/超时用例）。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 入口 | 说明 |
|---|---|---|
| 建单 | `createPurchasesService(deps)` → `createOrder({planId, requestId})` | 幂等键 `create:{requestId}`：回放返回同一单，不再打服务端 |
| 支付 | 同上 → `requestPay(orderId)` | 幂等键 `pay:{orderId}`：回放返回同一支付链接；超时/断网后**只** `fetchOrder`，不重发 |
| 回调 | 同上 → `handleCallback(callback)` | 幂等键 `callback:{callbackId}`；落 `paid` 后只发 `requestBalanceRefresh`（不带金额） |
| 查询 / 对账 | 同上 → `fetchOrder` / `reconcile` / `restore()` | 服务端落后于本地已支付 → `serverBehind` + 三步补偿 |
| 状态机（纯） | `ALLOWED_TRANSITIONS` / `ALL_ORDER_STATUSES` / `TERMINAL_STATUSES` / `createOrderState` / `transition` / `adoptServerState` / `isAllowedTransition` / `isTerminal` / `canRetryPay` / `orderCacheKey` | 迁移表是**数组对**（不是 `Record<状态, 状态[]>`）；同状态 `transition` 幂等且不自增 `revision` |
| 台账（纯） | `createLedger()` → `Ledger`（`record` → `RecordOutcome`） | 幂等台账，注入使用；`replay` 与 `recorded` 可区分 |
| 缓存策略（纯） | `decideOrderFetch(input)` / `ORDER_ACTIVE_MAX_AGE_MS` | 在飞 → `join`；终态 → 永久 `hit`；非终态过期 → `fetch` |
| 选择器（纯） | `selectOrderSummary` / `selectOrderCounts` / `selectActiveOrders` / `selectClosedOrders` / `selectCompensationOrderIds` / `selectNeedsBalanceRefresh` | 全部纯函数 |
| 网页支付回跳对账（纯，W13-03） | `planWebPayReturn({url, alreadyFulfilledOrderIds})` / `parsePayReturnUrl` / `planPayReturnReconcile` / `payReturnIdempotencyKeyOf` | 回跳参数只当提示：第一步永远是 `queryOrderStatus`，第二步才 `autoRedeem`，第三步 `refreshBalance`；计划里不带金额字段（不可能照回跳数字入账）；同一订单 `pay-return:<orderId>` 幂等，已兑现只剩回读余额；缺订单号 → `manual` |
| 错误/类型 | `PurchaseError` / `PurchaseErrorKind`；`OrderSnapshot` / `OrderStatus` / `PayOutcome` / `CallbackOutcome` / `CallbackReason` / `ReconcileAction` / `ReconcileOutcome` / `CompensationRecord` / `CompensationStep` / `CompensationStepCode` / `CreateOrderInput` / `PurchaseResult` / `ServerOrder` / `OrderCallOutcome` / `OrderGateway` / `BalanceRefreshPort` / `ClockPort` | `OrderCallOutcome.timeout` = **结果未知**，单独一态 |

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| 订单真值（状态 / 金额 / `updatedAt`） | 服务端（`OrderGateway` 的 `createOrder` / `fetchOrder` / `requestPay`） | 只读写这些调用；本地状态由 `adoptServerState` 向服务端对齐 |
| **本地订单状态机 + `revision`** | **本模块**（`pure/machine.ts`） | 唯一所有者；`revision` 让「入账一次 / 两次」可区分 |
| **幂等台账**（`create:` / `pay:` / `callback:` 三个键） | **本模块**（注入的 `PurchasesDeps.ledger`，`pure/ledger.ts`） | 唯一所有者；台账缺失时服务**不**自己编键 |
| 补偿队列（再查一次 / 开工单 / 转退款复核） | **本模块**（`compensationQueue()`，按订单幂等） | 唯一所有者；不硬改本地状态、不重复刷余额 |
| 订单缓存新鲜度 | 本模块 `decideOrderFetch`（纯函数） | 不落库，只给「要不要回源」的判定 |
| **余额** | `wallet`（F06）+ 服务端账本 | **完全不碰**：`BalanceRefreshPort` 只有 `reason`，没有金额参数，网关也没有加余额的方法 |

## 依赖白名单

- **零**外部 import：本目录只用自身文件（`types.ts` / `ports.ts` / `pure/*` 由 `index.ts` 与 `service.ts` 内部引用）。
- 不 import `src/services/**`、不 import `wallet` / `accounts`（跨 feature 也只在装配层拼），
  不 import `idb` / `@capacitor/*` / 支付 SDK / `src/app/**`。

禁止：任何「加余额 / 改账」的端口方法、`services/chat/db.ts`、直接 `fetch` 支付接口、
`Date.now` / `Math.random`（时间与 `requestId` 由调用方给）。

## 四条纪律

1. **支付回调不自行加余额。** 回调只做两件事：把订单迁到 `paid`，然后向账本域发
   `requestBalanceRefresh('paymentCallback')` —— 信号里**不带金额**，余额由账本域自己去问服务端。
   `CallbackOutcome` 里没有余额字段，网关端口上也没有「加余额」的方法：这层写不出加余额的代码。
2. **超时先查询，不盲目重试。** `requestPay` 超时 / 网络断后必走 `fetchOrder`：
   已支付 → `awaitingConfirmation`（等回调）；仍未支付 → `retryable`（允许用**同一个幂等键**再试）。
   内部永不自动重发 `requestPay`。
3. **幂等键覆盖三个动作。**
   - `create:{requestId}`：回放返回同一单，不再打服务端；
   - `pay:{orderId}`：回放返回同一个支付链接，绝不要第二个链接；
   - `callback:{callbackId}`：回放返回 `duplicate`，且**不再请求余额刷新**。

   台账是注入的（`PurchasesDeps.ledger`）。用例把台账换成「无记忆」桩跑一遍，证明
   **去掉幂等键之后同一回调真的会入账两次** —— 这是本包的负向对照。
4. **补偿路径明确。** 服务端落后于本地已支付状态（`adoptServerState` → `serverBehind`）时，
   不硬改本地、不重复刷余额，而是产出三步：再查一次 / 开工单 / 转退款复核，并按订单幂等
   登记进 `compensationQueue()`。

## 状态机

`pure/machine.ts` 的迁移表是**数组对**（`ALLOWED_TRANSITIONS`），不是 `Record<状态, 状态[]>` ——
后者要写 `ALLOWED[from]` 方括号取值，pure 目录禁用这种写法（能绕过所有静态检查）。
`transition(order, 同状态)` 是幂等空操作且**不自增 revision**，所以「入账一次」与「入账两次」
在 `revision` 上可区分。

## 缓存策略（手写）

`pure/cachePolicy.ts` 的 `decideOrderFetch()`：在飞 → `join`；终态订单 → 永久 `hit`
（状态不会再变）；非终态 → 超过 `ORDER_ACTIVE_MAX_AGE_MS` 就 `fetch`
（「用户在别的设备上付了款」只能从服务端知道）。

本仓库**没有 TanStack Query**，也不允许为这件事加依赖。接入 TanStack Query 是 **P4 的可选演进**：
`decideOrderFetch` 的输入正好是 `staleTime` + `refetchOnMount` 的语义，
`orderCacheKey(order)` 可以直接当 `queryKey`（`状态`/`revision` 变了自然失效）。

## 测试映射

`tests/unit/w8-08-feat-commerce-account.test.mjs`：

- A14/A15：同一支付回调只入账一次，重复回调不再请求余额刷新；
- 负向对照：把幂等台账换成「无记忆」实现后，同一回调会被入账两次（用例因此变红）；
- 幂等键：同一 `requestId` 重复建单只打一次服务端；「无记忆」台账下会建出第二单；
- 支付超时先查询不盲目重试：服务端仍是支付中 → 等待确认，`requestPay` 只发一次；
- 对账：服务端落后于本地已支付时给明确补偿步骤（按订单幂等，不刷余额）；
- 回调指向未知订单 / 验签失败：失败关闭，不静默放过。
