# W13-03 交付报告：模型来源（内置托管 Key / 第三方协议自动适配）+ 钱包付款后自动兑现

- 工作包：**W13-03**
- 分支：`wp/w13-03`（基线 `bd08757e`）
- 范围：**纯领域逻辑 + 端口 + 一个自包含消费服务网关**，不含 UI（UI 由 W13-04 接）
- 铁律遵守情况：未跑任何 `pnpm/npm install`，未改 `package.json` / `pnpm-lock.yaml`，未 `git push`，未碰 `main` / `integration/p3`；
  `src/infrastructure/providers/` 下**只新增** `consumeCommercialGateway.ts`（`consumeHttp.ts` 属于并行工作包 W13-02，本包未创建也未修改）；
  未改 `docs/**`、`apps/mobile/**`、`packages/**`、`src/i18n/**`、`config/**`、`scripts/**`、其他 feature / services / storage / platform。
  没有 import 任何并行工作包的新文件（网关自带内联 HTTP 包装，不依赖 `consumeHttp.ts`）。

## 一、改动清单

### 新增（`src/`）

| 文件 | 内容 | 行数风格 |
| --- | --- | --- |
| `src/features/models/domain/managedKey.ts` | 内置服务托管 Key 的对齐状态机：`planAlign`（决策）+ `managedKeyReducer`（状态迁移）+ `managedKeyView`（界面投影） | 纯领域，时间由事件 `nowMs` 注入 |
| `src/features/models/domain/sourceAccordion.ts` | 三行单层手风琴（内置 / 第三方 / DeepSeek 官方）：`accordionReducer` / `subPageOf` / `rowsView` / `showKeySection` | 纯领域 |
| `src/features/models/domain/protocolDetect.ts` | 第三方协议五档判定 + 探测策略 + 探测结果提交 + 协议变化搬槽位 | 纯领域，零网络 |
| `src/features/wallet/pure/autoRedeem.ts` | 付款后自动兑现的纯决策与结算（幂等、遮盖卡号、无自动重试） | `pure/`（无 Date/Math.random/全局对象） |
| `src/features/purchases/pure/webPayReturn.ts` | 网页支付回跳解析与对账计划（回跳只当提示、先查服务端） | `pure/`（不用 `URL` 类，手写 query 解析） |
| `src/infrastructure/providers/consumeCommercialGateway.ts` | 消费服务网关：`/api/v1/keys`、`/api/v1/orders`、`/api/v1/redeem`（含 `/history`）、`/api/v1/usage`；`NetworkPort` 注入；60s 预算；错误分类；`deriveInferenceBaseUrl` | 新目录，自包含 |
| `tests/unit/w13-03-managed-key.test.mjs` | 12 个用例 | L0（内存桩） |
| `tests/unit/w13-03-auto-redeem.test.mjs` | 10 个用例 | L0（内存桩） |

### 修改（仅导出与文档同步，不动既有行为）

- `src/features/models/index.ts`：追加 `managedKey` / `sourceAccordion` / `protocolDetect` 的类型与函数导出。
- `src/features/wallet/index.ts`：追加 `autoRedeem` 导出。
- `src/features/purchases/index.ts`：追加 `webPayReturn` 导出。
- 三个 feature 的 `README.md`：公开 API 表各加一行（或一节），并登记 `tests/unit/w13-03-*.test.mjs` 的测试映射。

## 二、三个子项的关键点

### 子项 1：模型来源改为单层手风琴 + 内置服务托管 Key 自动领取

1. **三行单层手风琴**：`SOURCE_ROW_ORDER = ['builtin','thirdparty','deepseek-official']`，`rowsView()` 恒返回 3 行；
   点行才进子页（`subPageOf().visible`），子页有 `back`。**草稿按行独立保存**（`drafts`），`reset-draft` 只清当前行 —— 切源不丢已填数据。
2. **内置服务子页结构上没有 Key 区**：`showKeySection(row)` 对 `builtin` 恒 `false`；`accordionReducer` 的 `edit-draft` 对 `builtin` 强制把 `apiKey` 置空 ——
   即使调用方硬塞 Key 也存不进去（不是「藏起来」，是「存不下」）。`managedKeyView().showKeyField` 是字面量 `false`。
3. **Key 自动领取**：`planAlign` 按触发源决策 —— 未登录 `skip`；**旧状态「Key 对得上但缺下发标记」→ `adopt-local`（零网络解开，不重新下发）**；
   启动时已对齐 `aligned`（不重复领取）；`login-success` / `settings-open-after-block` / `manual-retry` 一律 `issue`（**即使 phase 已是 aligned 也再对齐一次**，并清掉上一次的拦截提示）。
   失败：第 1 次进 `retrying`（自动重试一次，`MANAGED_KEY_MAX_ISSUE_ATTEMPTS = 2`），第 2 次进 `retryable-failed`（`view.canRetry === true`，可见可重试），**不会静默停住**。
4. **零明文**：状态里只存 `keyTail`（后 4 位），投影只给 `••••abcd`；`maskKeyTail` 对短于 8 位的串返回 `null`（不猜）。
5. **推理 baseUrl 同源派生**：`deriveInferenceBaseUrl(consumeBaseUrl)` = 消费服务地址 + `/v1`，不引入第二个域名常量。

### 子项 2：第三方协议自动适配（取消用户的二选一）

1. **优先级五档，顺序不可换**：主机含 `anthropic` → 模型名 `claude*` → 上次判定缓存 → 既有配置 → 兜底 `openai-compatible`。
   `detectProtocolWithReason` 同时返回 `tier`，便于日志与测试断言来源。主机判定只取 host（去 scheme / userinfo / 端口 / 路径，小写化）——
   **路径里带 `anthropic` 不算**，`/anthropic/v1` 这种反向代理路径不会被误判。
2. **发送链路零网络**：`probePolicy({surface:'send-path'})` 恒 `skip('send-path-never-probes')` —— 发送时只做本地同步判定。
3. **设置子页后台探测一次**：`probePolicy({surface:'settings-thirdparty-subpage', baseUrl, probedBaseUrls})` 首次 `probe`（`timeoutMs = 3000`），
   同址归一后只探一次（`already-probed`），空地址不探；`commitProbeResult` 在**探测失败时 `cacheWrite: null` 且 `configChanged: false`**（不改配置、不落缓存，保留上次判定）。
4. **协议变化搬槽位**：`applyProtocolChange(draft, next)` 把地址/模型带进目标槽位的**空位**，源槽保留原值 —— 来回切不丢数据。

### 子项 3：钱包「付款后自动兑现」+ 网页支付回跳对账

1. **不需要用户点「兑现」**：`planAutoRedeem` 直接产出 `redeem` 计划，`settleRedeemAttempt` 只产出「**应提示已到账 ¥X**」的领域结果
   （`notice: {kind:'toast-credited', amountYuan, currency:'CNY'}`）。**Toast 由 UI 弹，领域层不碰 UI**。
2. **数据源是订单接口里最新的待兑现订单**（`fetchLatestPendingOrder` = `GET /api/v1/orders?status=paid&page=1&pageSize=1`），
   **不是「已兑流水」** —— 用流水当数据源会漏掉「已付款但还没兑」的订单。
3. **幂等不看运气看订单号**：`redeemRequestIdOf(orderId) = 'redeem:<orderId>'`；本地 `alreadyRedeemedOrderIds` 去重，同一单第二次进来是 `already-done` 且 `creditedYuan: 0`（不会出第二条到账提示、不会二次扣）。
4. **失败按原有守卫回滚**：`failed` → `rolledBack: true`，已兑集合不变，`autoRetry: false`；`processing`（202）→ `go-manual`，同样不自动重试。
   两种失败都给「去兑换」入口，但不替用户重试。
5. **卡密零明文**：`redactCard` 就地遮盖（`****` + 后 4 位，短串连尾号都不给）；计划/结算对象里只有遮盖形态，网关错误 message 只带端点标签、不带 `bodyText`，全程无日志。
6. **网页支付回跳对账**：`parsePayReturnUrl` 手写 query 解析（不依赖 `URL` 类，兼容裸参数串），`planWebPayReturn` 产出
   `queryOrderStatus → autoRedeem → refreshBalance` 三步计划；**计划里没有金额字段**（不可能照回跳里的 `total_fee` 入账）；
   同一订单 `pay-return:<orderId>` 幂等，已兑现只剩 `refreshBalance`；缺订单号 → `manual`（不猜订单）。
   回跳参数只保留键名、不留值（值里可能带签名/令牌）。

## 三、验收命令实跑结果

全部在本 worktree（Node v22.23.2）**真跑**，输出见下。

| # | 命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-03-managed-key.test.mjs` | **PASS** | `# tests 12 / # pass 12 / # fail 0` |
| 2 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-03-auto-redeem.test.mjs` | **PASS** | `# tests 10 / # pass 10 / # fail 0` |
| 3 | `node tests/run-layer.mjs unit` | **FAIL（1/304，与本包无关的文档快照计数）** | `Total 304: PASS 303, FAIL 1`；唯一失败 `tests/unit/capabilities-docs-sync.test.mjs`，原因见下「四」 |
| 4 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS** | 无输出，exit 0（strict + NodeNext，`noUnusedLocals` 等全开） |
| 5 | `node scripts/check-architecture.mjs` | **PASS** | `规则 10 条；扫描 471 个 src 文件 … check:architecture PASS`；allowlist 放行 0 处 |
| 6 | `node scripts/check-module-boundaries.mjs` | **PASS** | `规则 6 条；扫描 src/features 下 15 个 feature / 124 个文件，跨 feature 引用 3 处 … PASS`；D08 文档契约违规 0 条 |

补充（不在验收清单内，但被第 3 条覆盖）：`oxlint src` 在我的文件上曾经 53 条 `eslint(curly)`（`if (x) return y` 单行写法），
已全部补成大括号，现在 `Found 0 warnings and 0 errors`；`tests/unit/gate-negative-controls.test.mjs`（lint 正例/反例对照）单独跑 **PASS**。

两条新用例也被 `run-layer.mjs unit` 收进合并批次并作为独立文件登记：
`<< FILE tests/unit/w13-03-managed-key.test.mjs PASS tests=12 …`、`<< FILE tests/unit/w13-03-auto-redeem.test.mjs PASS tests=10 …`。

### 关于第 3 条那 1 个失败（不是本包代码问题，但必须说清）

`tests/unit/capabilities-docs-sync.test.mjs` 用 `walk(src/**)` 的**实时文件数**去对 `docs/capabilities/*.md` 里写死的「扫描范围」数字。
本包新增 6 个 `.ts` 文件后，实时清点是 **558 个文件 / 434 个 `.ts`**，而三份文档写的是 **552 / 428**（`api.md`、`css.md`、`host.md` 各一条断言红）。
失败的**只有「扫描范围」这一条**，命中总数、按 API/特性分项、`文件:行` 全部照旧 —— 因为新代码没有用到被盘点的任何一条 API。

- 修法只有一处：把三份文档里的 `552 → 558`、`428 → 434` 改掉（外加一行复核记录）。
- 但 `docs/**` 在本工作包的**禁写清单**里，我**没有改**。
- 建议：由合并方（或专门一张 docs 单）在合入 W13 系列时统一更新 `docs/capabilities/{api,css,host}.md` 的扫描范围数字。
  并行工作包只要新增 `src` 文件都会撞同一处，属于同一批修。

## 四、未覆盖 / 需要后续跟进（如实登记）

1. **真实消费服务未联调**：`consumeCommercialGateway.ts` 的四个端点路径、字段名（`key` / `items` / `points` / `total` 等）按任务契约与现有 fake 的形状实现，
   但**没有对着真实服务跑过**；真实响应若与 `normalize*` 的取值名不一致，需要在联调时补别名。证据等级 **L0**。
2. **没有真机/真实浏览器验证**：本包不含 UI，`webPayReturn` 只用构造的回跳 URL 验证；「真实支付渠道回跳 → 客户端接管」的整链路未测。
3. **安全存储未接**：`managedKey` 只产出「尾号 + 阶段」，Key 本体如何落 `SecureStore` 由 W13-04/存储层决定；本包不落盘、不打日志。
4. **60s 超时是常量**：`CONSUME_TIMEOUT_MS` 未与全局超时策略联动（现有 `NetworkPort` 允许按请求传 `timeoutMs`），如需统一阈值应另开单。
5. **`docs/capabilities` 计数**：见上，需 docs 侧更新（3 行数字）。
6. 未新增 i18n 文案：内置/第三方/官方三行的 `titleKey` / `subtitleKey` 只是**键名常量**，实际词条由 UI 工作包接（`scripts/check-i18n.mjs` 只扫 `t()` 字面量，故不受影响）。
