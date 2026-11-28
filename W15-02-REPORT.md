# W15-02 工作包报告：移动端 15/15 Feature 真实适配器全量收口与一键生产装配

- **分支**：`wp/w15-02`
- **基线**：`c35d5b95`
- **写集白名单校验**：仅修改/新建 `apps/mobile/src/shell/**`、`tests/unit/w15-02-full-assembly.test.mjs`、`W15-02-REPORT.md`。未触碰 `src/**`（根）、`apps/mobile/app/**`、`apps/mobile/src/presentation/**`、`packages/**`、`docs/**`、`scripts/**`。

---

## 1. 背景与解决的问题

在 W14-01 中，`apps/mobile/src/shell/adapters/` 仅接通了 4/15 个 Feature（`sessions`、`attachments`、`announcements`、`updates`），其余 11 个 Feature 在接线表中仍为 `needs-adapter`，且缺少将 4 个 `PORT_SLOTS`（`sqlite`、`legacy-idb`、`host-ports`、`native-adapters`）与 15 个 `FeaturePorts` 一次性组装成 `RootEnvironment` 的生产级装配工厂。

本工作包（W15-02）完成了全部 15 个 Feature 适配器的真实收口，并提供了一键装配函数 `assembleFullMobileEnvironment`，在零静态宿主依赖（不静态 import `expo-*` / `react-native`）的前提下，实现了全链路启动序列（`assemble` → `read-persistence` → `migrate` → `enter-ui`）直达 `ready` 态且 15 个容器全部真实可调。

---

## 2. 交付明细

### 子项 A：补齐剩余 11 个 Feature 真实适配器（`apps/mobile/src/shell/adapters/`）

1. **`memoryDeps.ts`（补齐 `TranscriptPort`）**：
   - 新增 `createSessionTranscriptPort(sessionStore)`：基于 `SessionStorePort.loadSession(sessionId)` 读取会话并经 `getVisibleMessages` + `getReplyText` 投影为只读原文轮次 `OriginalTurn[]`。
   - `createMobileMemoryDeps` 支持直接传入 `sessionStore` 自动构造 `TranscriptPort`。
2. **`accounts.ts`（补齐完整 `AccountsDeps` + 暴露 `ConsumeAuthGateway`）**：
   - 新增 `createMobileAccountSessionStore(secureStore)`：基于 `SecureStorePort` 实现 token 槽（`session:<accountId>`）、模型 Key 槽（`modelkey:<accountId>`）分槽持久化及账号索引维护（`listAccountIds()`）。
   - 新增 `createMobileAccountsDeps({ network, secureStore, baseUrl, ... })`：结合 `createAccountCache()`、`createMobileAccountSessionStore` 与 `createMobileAccountGateway`，返回 `AccountsDeps & { gateway: ConsumeAuthGateway; readAccessToken; readAccountId }`。
3. **`messagesDeps.ts`（新建）**：
   - 导出 `createSessionExistencePort` 与 `createMobileMessagesDeps`，通过 `SessionStorePort.loadSession(id)` 判定会话存在性。
4. **`settingsDeps.ts`（新建）**：
   - 导出 `createSqlSettingsStore(driver)`（读写 SQLite `settings` 表，`erase` 直接 `DELETE` 回到缺省）与 `createStorageSettingsStore(storage)`，以及 `createMobileSettingsDeps`。
5. **`modelsDeps.ts`（新建）**：
   - 导出 `buildDefaultModelSources`、`createMobileProviderCatalog`（三源目录 `builtin` / `thirdparty` / `deepseek-official` 及兼容渠道，内置服务推理地址同源派生）、`createMobileCredentialsPort`（按 `sourceId` 分槽走 `SecureStorePort`）、`createMobileProbeTransport`（走 `NetworkPort.fetchJson` 探活）、`createMobileSelectionStore`（落 SQLite `settings` 表）与 `createMobileModelsDeps`。
6. **`walletDeps.ts` 与 `purchasesDeps.ts`（新建）**：
   - `walletDeps.ts`：结合 `createConsumeCommercialGateway`、`createConsumeTransport` 与 SQLite `wallet_cache` 表，实现 `createMobileWalletGateway`、`createSqlBalanceProjectionStore` 与 `createMobileWalletDeps`。
   - `purchasesDeps.ts`：结合 `createConsumeCommercialGateway`、`createConsumeTransport`、`createLedger` 与 SQLite `orders_cache` 表，实现 `createMobileOrderGateway` 与 `createMobilePurchasesDeps`。
7. **`chatDeps.ts`（新建）**：
   - 导出 `createChatCancellation`、`createChatRoundRegistry`、`createMobileChatTransport`（接入 `NetworkPort.fetchStream` + `readServerSentEvents` + `translateOpenAIStream`）与 `createMobileChatDeps`（复用 `SessionStorePort` 与 `canContinueReply`）。
8. **`historyDeps.ts`、`feedbackDeps.ts`、`dataProtectionDeps.ts`（新建）**：
   - `historyDeps.ts`：基于 `SessionStorePort` 与 `AttachmentPorts` 实现导出读口（`sessionToArchiveSession`）、导入事务（`archiveSessionToSession`）及导入前快照守卫 `ProtectionPort`。
   - `feedbackDeps.ts`：结合 `createRedactorPort(redact)` 脱敏器与 `NetworkPort.fetchJson`（`POST /api/v1/feedback`，校验非空回执 `id`）实现 `createMobileFeedbackDeps`。
   - `dataProtectionDeps.ts`：结合 `createPrivateDirBackupAdapter`（注入 `FilePort`）与 `SessionStorePort` 会话快照，实现 `FeaturePorts['dataProtection']`（`catalog`、`guard`、`restore`、`status`）。
9. **`attachmentDeps.ts`（兼容内存 SQL 引擎）**：
   - 将引用计数最大序号查询从 `SELECT MAX(ordinal)` 改为 `SELECT ordinal FROM message_attachments WHERE message_key = ? ORDER BY ordinal DESC LIMIT 1`，兼容内存 SQLite 引擎与真实 SQLite。

### 子项 B：更新 `assembleFeatures.ts` 与 `wiringStatus.ts`

1. **`assembleFeatures.ts`**：
   - `accounts` 容器除暴露 `{ service }` 外，同步暴露 `gateway: ports.accounts.gateway`，方便 UI 层调用网关扩展能力（如 `sendVerifyCode` / `loginWithTwoFactor` 等），且保持 `container.features.accounts.service` 兼容。
2. **`wiringStatus.ts`**：
   - 保留 `FEATURE_WIRING` / `describeFeatureWiring` / `wiredFeatureCount` 历史快照以 100% 兼容 `w14-01-assembly.test.mjs`；
   - 新增 `FULL_FEATURE_WIRING`、`describeFullFeatureWiring()` 与 `fullWiredFeatureCount()`（15/15 全部 `WIRED('adapters/...')`）。

### 子项 C：新建一键装配工厂 `apps/mobile/src/shell/adapters/productionAssembly.ts`

- 导出 `assembleFullMobileEnvironment(hostInput)`、`assembleFullFeaturePorts`、`createDefaultSqliteSlotPorts`、`createEmptyLegacyIdbSlotPorts`、`createSqlTextStore`：
  1. 在独立的 `PortRegistry`（或传入的 registry）上注册全部 4 个 `PORT_SLOTS`（`sqlite`、`legacy-idb`、`host-ports`、`native-adapters`）；
  2. 组装全部 15 个 `FeaturePorts`；
  3. 组装 `EnvironmentSeed` 并调用 `assembleMobilePorts(registry, seed)` 返回完整的 `RootEnvironment`；
  4. 传给 `composeRoot(env)` 或 `runStartupSequence({ load })` 可一步走完 `['assemble', 'read-persistence', 'migrate', 'enter-ui']` 到 `state.kind === 'ready'`。

---

## 3. 验证与测试结果

```text
node --import ./tests/helpers/injected.mjs --test tests/unit/w15-02-full-assembly.test.mjs       # PASS (2/2)
node --import ./tests/helpers/injected.mjs --test tests/unit/w14-01-assembly.test.mjs            # PASS (16/16)
node --import ./tests/helpers/injected.mjs --test tests/unit/w14-01-bootstrap.test.mjs           # PASS (14/14)
node --import ./tests/helpers/injected.mjs --test tests/unit/w11-08-mobile-f15-boot.test.mjs     # PASS (28/28)
node --import ./tests/helpers/injected.mjs --test tests/unit/w8-17-mobile-shell-compose.test.mjs # PASS (12/12)
node --import ./tests/helpers/injected.mjs --test tests/unit/w9-05-platform-shell-wiring.test.mjs# PASS (24/24)
node node_modules/typescript/bin/tsc --noEmit                                                    # PASS (0 errors)
node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit                       # PASS (0 errors)
node scripts/check-architecture.mjs                                                              # PASS
node scripts/check-module-boundaries.mjs                                                         # PASS
```
