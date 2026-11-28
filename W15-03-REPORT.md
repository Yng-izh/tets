# W15-03 工作包交付报告：模型来源与钱包运行时真链路接线

- **分支**：`wp/w15-03`
- **基线**：`c35d5b95`
- **证据等级**：L0（Node 单测 + 内存 `NetworkPort` 驱动 `ConsumeCommercialGateway` 真链路 + TypeScript 双工程类型检查 + 架构/模块边界门禁；未在真机/模拟器运行 RN 界面）

---

## 1. 交付物清单（严格遵守写集白名单）

1. `apps/mobile/src/presentation/models/modelsRuntime.ts`（新建）
   - 定义鸭子类型结构接口 `ModelsRuntimeDeps`（无需 import `src/shell/**`）：`issueManagedKey`、`saveManagedKey`、`probeProtocol`、`readAuthSnapshot`、`saveProtocolCache`、`nowMs`。
   - 提供 `isAlignWired` / `isProbeWired` 动态开关判定、`createModelsRuntimeDeps` 容器提取器，以及对接 `ConsumeCommercialGateway`（`/api/v1/keys`）与安全存储回调的 `createGatewayIssueManagedKey`。
   - 实现 `runModelsAlign(state, dispatch, deps, trigger)`：
     - 按 `planAlign` 决策：`skip` / `adopt-local` / `aligned` 零网络落位；
     - `issue` 远程下发：首次失败按 W13-03 契约自动重试一次（`retrying` 阶段保持 `aligning` 提示）；成功则将明文 `apiKey` 仅写入安全存储回调，向 ViewModel 只派发 4 位 `keyTail`（零明文进 state）；连续两次失败落 `retryable-failed`（`needs-retry`），支持用户手动点重试恢复。
   - 实现 `runModelsProbe(state, dispatch, deps)`：
     - 进入第三方子页且 `probeDecisionOf(state).kind === 'probe'` 时，以 3000ms 预算调用 `deps.probeProtocol({ baseUrl, timeoutMs: 3000 })`；
     - 成功返回协议则派发 `probe-finished`（自动将已填 `baseUrl` / `model` 搬移到目标协议槽位且不丢草稿）并写入 `saveProtocolCache(host, protocol)`；
     - 超时 / 异常 / 返回 `null` 则静默派发 `{ type: 'probe-finished', protocol: null }`（不改配置、不写缓存、不留报错提示）。
2. `apps/mobile/src/presentation/models/index.ts`（更新）
   - 导出 `modelsRuntime.ts` 的全部运行时控制器与类型。
3. `apps/mobile/app/(main)/models.tsx`（更新）
   - 移除硬编码的 `const ALIGN_WIRED = false` 与 `const PROBE_WIRED = false`；
   - 支持从 `props.deps` 或 `useShellRuntime().container`（无 Provider 时安全回退为空 `deps`）提取 `ModelsRuntimeDeps`；
   - `alignWired` / `probeWired` 由 `isAlignWired(deps)` / `isProbeWired(deps)` 动态决定；
   - 翻译函数 `t` 优先使用 `src/i18n/index.ts` 的 `translateUntrusted`。
4. `apps/mobile/src/presentation/wallet/walletRuntime.ts`（新建）
   - 定义 `WalletRuntimeDeps`：`loadWalletFacts`、`executeAutoRedeem`、`executePayReturn`、`nowMs`。
   - 提供 `isRedeemWired` 动态开关判定、`createWalletRuntimeDeps` 容器提取器，以及对接 `ConsumeCommercialGateway.redeem`（`/api/v1/redeem`）与余额刷新的 `createGatewayAutoRedeem`。
   - 实现 `runWalletStartup(dispatch, deps)`：
     - 打开钱包自动调 `loadWalletFacts()` → `dispatch({ type: 'loaded', ... })`（卡密在入口当场脱敏为 `****3456`）→ 自动生成 `redeem-plan` → 若存在待兑 `paid` 订单且未在 `alreadyRedeemedOrderIds` 中，立即调用 `executeAutoRedeem` 并派发 `redeem-outcome`（已到账弹 `¥X` 轻提示并加余额；处理中/失败给「去兑换」且 `autoRetry: false`；同单二次触发落 `already-done` 零网络请求）。
   - 实现 `runWalletPayReturn(state, dispatch, deps, query)`：
     - 先跑 `planWebPayReturn`，第一步必为 `queryOrderStatus`（调 `executePayReturn(orderId)`，绝不采信 URL 参数中的伪造金额）；
     - 若服务端订单已付未兑（`paid`）则按服务端权威金额自动串入兑现；若已兑现（`already-settled` / `settled`）则只刷余额（幂等，不二次入账）。
5. `apps/mobile/src/presentation/wallet/index.ts`（更新）
   - 导出 `walletRuntime.ts` 的全部运行时控制器与类型。
6. `apps/mobile/app/(main)/wallet.tsx`（更新）
   - 移除硬编码的 `const REDEEM_WIRED = false`；
   - 接入 `walletRuntime`（`runWalletStartup` / `runWalletPayReturn` / `isRedeemWired`）与 `translateUntrusted`。
7. `tests/unit/w15-03-models-wallet-runtime.test.mjs`（新建）
   - 9 条单测完整覆盖托管 Key 下发真链路（首次失败自动重试一次成功、连续两次失败手动重试恢复、零明文）、第三方 3000ms 协议探测真链路（探测返回 `anthropic` 自动搬槽位写缓存、超时/异常静默不改配置不写缓存）、钱包启动自动兑现与网页支付回跳真链路（自动兑现加余额弹 `¥X`、同单二次零网络、卡密全程脱敏 `****3456`、回跳第一步查服务端忽略 URL 伪造金额、已兑现只刷余额）、路由活开关静态守卫。

---

## 2. 验收命令与真实输出

```text
$ node --import ./tests/helpers/injected.mjs --test tests/unit/w15-03-models-wallet-runtime.test.mjs
# tests 9 | pass 9 | fail 0

$ node --import ./tests/helpers/injected.mjs --test tests/unit/w14-03-models-vm.test.mjs
# tests 31 | pass 31 | fail 0

$ node node_modules/typescript/bin/tsc --noEmit
# exit code 0

$ node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit
# exit code 0

$ node scripts/check-architecture.mjs
# check:architecture PASS

$ node scripts/check-module-boundaries.mjs
# check:module-boundaries PASS
```

---

## 3. 未测边界与后续说明

- **壳层容器装配（`apps/mobile/src/shell/**`）**：受限于本包写集白名单（禁止修改 `apps/mobile/src/shell/**`），`RootContainer` 上的 `modelsRuntime` / `walletRuntime` 真实宿主端口注入留待壳层集成步完成；未注入时 `createModelsRuntimeDeps` / `createWalletRuntimeDeps` 安全回退为空 `deps`，界面如实反映未接线状态。
- **真机 UI 渲染**：本工作包在 Node 环境通过纯控制器与状态机驱动验证，未在 iOS/Android 真机或模拟器上做 RN 组件截图回归。
