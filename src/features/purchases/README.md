# purchases（F07 订单域）

建单 / 支付 / 对账 / 恢复 + 支付回调。**没有 UI**，只有端口 + 纯状态机 + 幂等台账 + 服务外壳。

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

## 用例

`tests/unit/w8-08-feat-commerce-account.test.mjs`：重复回调只入账一次（A14/A15，含
「去掉幂等键后变红」的负向对照）、超时先查询、恢复不改账本。
