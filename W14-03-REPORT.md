# W14-03 报告：模型来源三行手风琴 + 托管 Key + 协议自动适配 + 钱包自动兑现

- 工作包：**W14-03**
- 分支：`wp/w14-03`（基线 `8d4de7ea`），worktree `wt/w14-03`
- 证据等级：**L0** —— 纯 ViewModel 单测 + 静态守卫 + 两处 tsc + 两条架构门禁。
  **没有真机 / 模拟器渲染证据，没有真实兑换 / 托管 Key 网关联调**（见第 6 节「未覆盖」）。
- 结论：任务书 4 个子项（A/B/C/D）逐条实现并有用例钉住；6 条验收命令中 5 条通过、
  1 条（`run-layer unit`）的 1 个失败用例属**既有 docs 统计漂移且落在本包禁止写入的 `docs/**`**，
  如实记为 FAIL 并说明归属（第 5 节），未做任何「跳过 / 放宽 / 打桩让它变绿」的处理。

---

## 1. 页面清单（新增文件）

| 文件 | 类型 | 作用 |
| --- | --- | --- |
| `src/i18n/fragments/w14-03.ts` | 新增 | 文案片段：`zh` / `en` 同键对，键前缀 `models.` / `wallet.`（**未改** `src/i18n/index.ts`） |
| `apps/mobile/src/presentation/models/modelsViewModel.ts` | 新增 | 模型来源纯 ViewModel：reducer + 选择器（手风琴 / 托管 Key / 协议 / 探测） |
| `apps/mobile/src/presentation/models/modelsTestIds.ts` | 新增 | 局部 testID 表（`testId()/itemTestId()` 派生，不内联字面量） |
| `apps/mobile/src/presentation/models/ModelsScreen.tsx` | 新增 | 三行手风琴 + 子页（`ModelsScreenProps`，只渲染） |
| `apps/mobile/src/presentation/models/index.ts` | 新增 | 该目录公开入口 |
| `apps/mobile/src/presentation/wallet/walletViewModel.ts` | 新增 | 钱包纯 ViewModel：金额格式化 / 兑现三态 / 卡密遮罩 / 订单行 |
| `apps/mobile/src/presentation/wallet/walletTestIds.ts` | 新增 | 局部 testID 表 |
| `apps/mobile/src/presentation/wallet/WalletScreen.tsx` | 新增 | 余额卡 + 兑现区块 + 订单列表（只渲染） |
| `apps/mobile/src/presentation/wallet/index.ts` | 新增 | 该目录公开入口 |
| `apps/mobile/app/(main)/models.tsx` | 新增 | 路由：端口暂空 → 启动对齐一次 + 从设置页再对齐一次（诚实显示「未接线」） |
| `apps/mobile/app/(main)/wallet.tsx` | 新增 | 路由：端口暂空 → 自动派发一次兑现计划；时间格式化只在这一层用 `Date` |
| `tests/unit/w14-03-models-vm.test.mjs` | 新增 | 31 条用例（A~F 六组），一条命令覆盖全部要求 |
| `W14-03-REPORT.md` | 新增 | 本报告 |

未触碰：`src/features/**`、`src/infrastructure/**`、`src/i18n/index.ts`、`apps/mobile/src/shell/**`、
`apps/mobile/app/_layout.tsx`、`apps/mobile/app/(main)/settings.tsx`、`docs/**`、`scripts/**`、`packages/**`、
`package.json` 与锁文件（全程未执行任何 install）。

## 2. ViewModel 接口

### 2.1 模型来源（`modelsViewModel.ts`）

```ts
type ModelsState = {
  accordion: AccordionState           // 领域：行顺序 / 草稿 / 子页可见性
  managedKey: ManagedKeyState         // 领域：phase / keyTail / notice / reason
  protocol: ProtocolDraft             // 领域：两套协议槽位（切协议时搬家）
  detect: ProtocolDetectResult        // 本地同步判定（protocol / tier / reason）
  probe: { phase: 'idle'|'probing'|'done'|'failed'; protocol: ModelProtocol | null; reason: string | null }
  signedIn: boolean
  hint: ModelsHint | null
  alignTrigger: AlignTrigger | null   // 诊断：startup / settings-open-after-block / manual-retry
  probedBaseUrls: readonly string[]
}
type ModelsEvent =
  | { type:'startup'; signedIn; hasLocalKey; hasIssuedMarker; localKeyTail?; nowMs }
  | { type:'open-from-settings'; …同上 }        // 再对齐一次 + 清旧提示
  | { type:'open-row'; row: SourceRowId } | { type:'back' }
  | { type:'edit-draft'; row; patch } | { type:'reset-draft'; row }
  | { type:'retry-align'; … } | { type:'issue-succeeded'; keyTail; source; nowMs }
  | { type:'issue-failed'; reason; nowMs } | { type:'notice'; notice }
  | { type:'probe-started' } | { type:'probe-finished'; protocol: ModelProtocol | null; reason? }
```

选择器（全部纯函数，`nowMs` 一律由事件携带）：

```ts
modelsScreenView(state) → { rows: readonly ModelsRowView[]   // 顺序 = SOURCE_ROW_ORDER，界面不许重排
                          ; subPage: SubPageView
                          ; subPageTitleKey: string | null
                          ; alignment: AlignmentView
                          ; protocol: ProtocolView
                          ; hint: ModelsHint | null }
alignmentViewOf(state) → { status, statusKey, showKeySection: false /*字面量*/,
                           usesManagedKey, tailText /*仅 ready 时非 null*/, canRetry, isAligning, notice, reason }
protocolViewOf(state)  → { showSelector: false /*字面量*/, protocol, labelKey, tier, reason, probe, probeHintKey }
probeDecisionOf(state) → ProbeDecision（probe{timeoutMs:3000} | skip{reason}）
modelsRowViews(state) / rowLabelKeyOf(row) / protocolLabelKeyOf(protocol) / alignmentStatusKeyOf(status)
```

### 2.2 钱包（`walletViewModel.ts`）

```ts
formatYuan(12.5) === '12.5'；formatYuan(1234.56) === '1,234.6'；formatYuan(NaN) === '0.0'
formatYuanWithSymbol(12.5) === '¥12.5'；CURRENCY_SYMBOL === '¥'
cardDisplayOf('6222 0202 0000 3456') === '****3456'；≤4 位 → '****'；空 → null

type RedeemUiState =
  | { kind:'idle' } | { kind:'crediting'; orderId }
  | { kind:'credited'; orderId; amountText; noticeKey:'wallet.noticeCredited' }
  | { kind:'already-done'; orderId; amountText }          // 不二次入账、不二次提示
  | { kind:'processing'; orderId; noticeKey:'wallet.noticeProcessing'; manualKey:'wallet.goRedeem'; autoRetry:false }
  | { kind:'go-manual'; orderId|null; noticeKey:'wallet.noticeRedeemFailed'; manualKey:'wallet.goRedeem';
      reason:'card-missing'|'order-failed'|'unknown-status'|'failed'; autoRetry:false }

type WalletState = { balanceYuan, balanceUpdatedAtMs, orders, cardMasked /*只有遮罩*/, alreadyRedeemedOrderIds,
                     redeem, pendingRedeem, payReturn, toast }
type WalletEvent = loaded | pay-return | redeem-plan | redeem-outcome | balance-refreshed | dismiss-toast
walletScreenView(state, formatTimestamp) → { balance, redeem, toast, orders, cardText, emptyKey }
orderRowOf(order, { alreadyRedeemedOrderIds, formatTimestamp }) → { orderId, amountText, statusKey, timeText, redeemed, badgeKey }
shouldAutoRedeemAfterPayReturn(plan) → boolean   // already-settled 的 steps 里没有 autoRedeem
```

## 3. 逐项验收（任务书原文 → 实现 → 用例）

### A. 三行手风琴 + 内置服务托管 Key

| 要求 | 实现 | 用例 |
| --- | --- | --- |
| 三行固定顺序（内置 / 第三方 / 官方），点行才进子页 | 顺序取领域 `rowsView()`（= `SOURCE_ROW_ORDER`），单层手风琴 | A1、A2 |
| 内置行子页**结构上**没有 Key 区（不是隐藏/禁用） | `subPage.showKeySection === false`（领域）+ `alignment.showKeySection: false`（字面量）；渲染层 `CredentialFields`（唯一含 Key 输入框的组件）**只在 `showKeySection` 为真的分支挂载**，且全文件只有 1 处挂载点；数据层 `accordionReducer` 对 builtin 强制清空 `apiKey` | A3、A4、A5 |
| 「由服务下发」+ 仅在已对齐时给尾号 `••••abcd` | `models.managedKeyIssuedBy` 常显；`tailText` 仅 `status==='ready'` 时非 null（`maskKeyTailForDisplay`） | B3、B4 |
| 四态：对齐中 / 已对齐+重新对齐 / 失败可重试+原因 / 未登录 | `alignmentStatusKeyOf` 五档（含 idle）；`canRetry` 只在「自动重试也失败」后为真；`isAligning` 期间动作不可用 | B1、B2、B3、B4 |
| 启动时对齐一次 | 路由 `startup`；`planAlign({trigger:'startup'})` | B5 |
| 从设置页进入再对齐一次并清掉旧提示 | `open-from-settings` → `planAlign({trigger:'settings-open-after-block'})` + 用新对齐结果覆盖 `hint`；`notice` 被清 | B5 |
| 切源不丢数据 | 草稿按行存在手风琴状态；`edit-draft` 只写该行；协议搬家把槽位值**写回**同一份草稿 | C1、C2 |

### B. 第三方协议自动适配

| 要求 | 实现 | 用例 |
| --- | --- | --- |
| 去掉「请选择协议」选择器 | `protocol.showSelector: false`（字面量）；渲染层无 `<Switch>/<Picker>/RadioGroup/SegmentedControl` | D1 |
| 按本地同步状态显示「已识别为 OpenAI 兼容 / Anthropic 兼容」 | `detectProtocolWithReason`（host-marker > model-prefix > cached > existing > fallback）+ `protocolLabelKeyOf` | D2、D3 |
| 进第三方子页后台探一次（≤3s、同址一次、失败保留配置且不写缓存、轻提示、失败静默） | `probeDecisionOf` 包裹领域 `probePolicy`（`settings-thirdparty-subpage` 才探，`timeoutMs: 3000`，已探地址跳过）；`probe-finished(protocol:null)` → `hint: null`、配置不动、`cacheWrite` 不生效 | D4、D5 |
| 协议变化时把 baseUrl / model 带进目标槽位 | `commitProbeResult` → `applyProtocolChange` → 写回第三方草稿；界面值不丢 | D6 |

### C. 钱包

| 要求 | 实现 | 用例 |
| --- | --- | --- |
| 余额卡（元、一位小数）+ 充值/消费记录入口 | `balanceCardOf`（`¥1,234.6` + `wallet.unitYuan` + 两个入口 key） | E1 |
| 付款回来**自动**跑一次兑现（不要求手动点） | 路由挂载即派发 `redeem-plan`；屏幕在 `crediting` 态没有「开始兑现」按钮 | E2 |
| 成功轻提示「已到账 ¥X」 | `toast = {kind:'credited', amountText:'¥12.5'}`，余额 +12.5 | E2 |
| 失败给「去兑换」，不自动重试 | `go-manual`（`autoRetry:false`）；余额与已兑集合都不动 | E4、E5 |
| 处理中「处理中，稍后到账」+「去兑换」 | `processing`（`manualKey:'wallet.goRedeem'`, `autoRetry:false`，无到账提示、不改余额） | E3 |
| 订单列表：订单号 / 金额 / 状态 / 时间；已兑现显示「已到账」 | `orderRowOf` + `orderStatusKeyOf`（未知状态不猜成功）+ `badgeKey:'wallet.orderRedeemed'`；空列表给空态 | E9 |
| 绝不显示卡密原文，只 `****3456` | `loaded` 事件里当场 `redactCard`，状态只留 `cardMasked`；用例断言视图序列化里不含原文 | E8 |
| 幂等：回跳页刷新不二次入账 | 已兑集合去重 → `already-done`，不再给第二次「已到账」 | E6、E7 |

### D. i18n 片段

`src/i18n/fragments/w14-03.ts` 导出 `zh`（`as const`）与 `en: Record<keyof typeof zh, string>`；
键名统一 `models.` / `wallet.` 前缀；用例 F3 断言键集合齐平、无空文案、**文案内不含任何 Key / 卡密样本**、
且渲染层与 VM 引用的每个 key 都真实存在于片段中（少一个就是用户看到英文 key 名）。
**未修改** `src/i18n/index.ts`；合并接线由合并步统一做。

## 4. 静态守卫（新增文件同样受约束）

- ViewModel 纯性：两个 `*ViewModel.ts` 内无 `Date`、`setTimeout`、`setInterval`、`Math.random`、`performance.now`，
  也不 import `react-native`；时间全部由事件携带 / 调用方注入（用例 F1）。
- testID：局部表由 `testId()/itemTestId()` 派生、与 `packages/ui-native` 的 `TEST_IDS` 不撞号、
  渲染层无内联 `testID="…"` 字面量（用例 F2）。
- 领域复用：只从公开入口 `src/features/{models,wallet,purchases}/index.js` 取，不深链 `domain/`。

## 5. 验收命令实跑结果（在本 worktree 内逐条执行）

| # | 命令 | 结果 |
| --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-03-models-vm.test.mjs` | **PASS** —— `# tests 31 / # pass 31 / # fail 0` |
| 2 | `node tests/run-layer.mjs unit` | **FAIL（1 例，非本包）** —— `Total 322: PASS 321, FAIL 1`；失败用例 `tests/unit/capabilities-docs-sync.test.mjs`（`docs/capabilities/{api,css,host}.md` 的扫描范围/统计数字与实时复算不一致）。该用例只读 `docs/**`，而 `docs/**` 在本包**禁止写入**，无法在本包内修；且 `css.md` 的差异是「实际比文档少 1 个文件」，本包只新增 `.ts/.tsx/.mjs`、未删任何 css 文件 → 属既有统计漂移，需文档 owner 重算。**未做任何跳过/放宽**。 |
| 3 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS**（exit 0，无输出） |
| 4 | `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit` | **PASS**（exit 0；首轮报 `walletViewModel.ts(412,40) TS2345`，已修：联合元组元素收成 `never`，改为按 `readonly string[]` 读 `steps`） |
| 5 | `node scripts/check-architecture.mjs` | **PASS** —— `规则 10 条；扫描 506 个 src 文件…check:architecture PASS` |
| 6 | `node scripts/check-module-boundaries.mjs` | **PASS** —— `规则 6 条；扫描 15 个 feature / 140 个文件…D08 违规 0 条；PASS` |

补充说明（第 2 条）：`node tests/run-layer.mjs unit` 会改写 `tests/flaky-registry.json`（记录 lastGreen/lastSeen），
属 runner 记账噪声、不在本包写入范围，提交前已 `git checkout --` 还原，未混进本次提交。

## 6. 未覆盖 / 未验证（不做假 PASS）

1. **无真机 / 模拟器渲染证据（L0）**：`ModelsScreen` / `WalletScreen` 只通过 tsc 与静态扫描；
   没有 390 / 360 宽度的截图，没有点按手势实测，没有深链进入验证。
2. **无真实网关联调**：
   - 托管 Key 网关（下发 / 401 拦截 / 重新对齐）：路由里 `ALIGN_WIRED = false`，只跑计划、不发请求；
   - 协议探测通道：`PROBE_WIRED = false`，后台探测的**真实 ≤3s 计时与超时行为未验证**（`probePolicy` 的策略有用例，网络行为没有）；
   - 兑换 / 订单 / 余额 / 网页回跳：`REDEEM_WIRED = false`，`ConsumeRedeemResult` 的真实
     `accepted/pending/points` 组合未在真网关上验证；
   - 结论：**「已到账 / 处理中 / 去兑换」三态由领域计划 + 单测保证，端到端未跑通。**
3. **未接线处的界面形态**：路由端口为空对象，按钮 `disabled` 并显示「未接线」文案 —— 这是刻意的诚实态，
   但「接线后按钮可用」的形态没有证据。
4. **跨包文案合并未做**：片段文件独立存在，未合并进 `src/i18n/index.ts`，因此
   `scripts/check-i18n.mjs` 看不见这批 key（对该脚本而言等于不存在）；合并接线由合并步负责。
5. **时间显示口径**：路由用 UTC `YYYY-MM-DD HH:mm` 占位，未按设备时区处理（属接线期工作）。
6. **`tests/flaky-registry.json` 噪声**：见第 5 节末，未提交。
