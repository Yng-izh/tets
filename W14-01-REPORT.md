# W14-01 装配闭环 / 真实现接线 / 启动序列 —— 完成报告

- 工作包：**W14-01**
- 分支：`wp/w14-01`（基线 `8d4de7ea`）
- 工作区：`05-工作仓库/wt/w14-01`
- 证据等级：**L0** —— 全部证据来自源码 + 单元测试 + 类型检查。**没有**真机 / 模拟器运行证据；凡是需要真机的结论都标了「未验证」。

---

## 0. 一句话结论

| 子项 | 结论 |
| --- | --- |
| A 装配闭环 | **完成**：`assembleMobilePorts(registry, seed)` 一次列全**所有**缺口（4 槽位 + 5 seed）、重复注册点名报错、空注册表 fail-closed（不退化）、`describeAssembly(registry)` 清单可自检。 |
| B 复用 Wave 13 实现 | **部分完成（4/15 真接上）**：`sessions` / `attachments` / `announcements` / `updates` 接的是真实现（真仓储 / 真远程适配器 / 真清单拉取）；`memory` 只接了**派生存储**（原文投影 `TranscriptPort` 缺）；`dataProtection` **未接**（恢复点目录在当前仓里没有可用实现）。逐项见 §2。 |
| C 启动序列 | **完成**：`assemble → read-persistence → migrate → enter-ui` 顺序由结构固定；四态 `ready / blocked / version-too-new / recovering` 互斥；`blocked` / `version-too-new` 不可能进主界面；六项能力按**实际装配结果**复算。 |

新增/修改的文件（**全部在写集白名单内**）：

```
apps/mobile/src/shell/featureWiring.ts               （改：装配闭环 + 注册表 + 清单）
apps/mobile/src/shell/adapters/storage.ts            （新）
apps/mobile/src/shell/adapters/sql.ts                （新）
apps/mobile/src/shell/adapters/sessionStore.ts       （新）
apps/mobile/src/shell/adapters/memoryDeps.ts         （新）
apps/mobile/src/shell/adapters/attachmentDeps.ts     （新）
apps/mobile/src/shell/adapters/announcements.ts      （新）
apps/mobile/src/shell/adapters/updates.ts            （新）
apps/mobile/src/shell/adapters/accounts.ts           （新）
apps/mobile/src/shell/adapters/wiringStatus.ts       （新）
apps/mobile/src/shell/adapters/index.ts              （新）
apps/mobile/src/bootstrap/bootState.ts               （新）
apps/mobile/src/bootstrap/startupSequence.ts         （新）
apps/mobile/src/bootstrap/capabilities.ts            （新）
apps/mobile/src/bootstrap/updateGate.ts              （新）
apps/mobile/src/bootstrap/index.ts                   （新）
tests/unit/w14-01-assembly.test.mjs                  （新，16 例）
tests/unit/w14-01-bootstrap.test.mjs                 （新，14 例）
W14-01-REPORT.md                                     （本文件）
```

**没动**：`src/**`、`apps/mobile/app/**`、`apps/mobile/src/presentation/**`、`apps/mobile/src/infrastructure/**`、`packages/**`、`docs/**`、`scripts/**`、`package.json` / lock。

---

## 1. 子项 A：装配闭环（`registerPortSlot` 的真收口）

### 1.1 做了什么

`apps/mobile/src/shell/featureWiring.ts` 从「有注册表但装配只认识第一个缺口」升级成真正的收口点：

1. **`PortRegistry` / `createPortRegistry()`** —— 显式注册表。`register(slot, factory, { origin, replace })`；
   **同一槽位注册两次默认抛 `PortSlotConflictError`**（`code: 'duplicate-slot'`，字段 `slot` / `firstOrigin` / `secondOrigin`，消息里点名），
   只有 `{ replace: true }` 或先 `unregister()` 才允许换人。进程级注册表 `defaultPortRegistry` 同规则。
2. **`assembleMobilePorts(registry, seed)`** —— 返回**完整** `MobilePorts`。缺口收集在**任何工厂被调用之前**完成，
   所以「装配已经要失败」时**不会顺带开库 / 读文件**（没有副作用先行）。缺一条就抛 `PortAssemblyError`，
   `gaps` 里是**全部**缺口：4 个 port-slot + 5 个 seed 项（`features` / `snapshot` / `clock` / `ids` / `checksum`），
   每条带 `detail`（等谁的什么），不是「遇到第一个就抛」。
3. **不退化**：空注册表 + 无 seed ⇒ 抛（`code: 'missing-ports'`）。没有「返回一份空端口先把流程跑通」的分支。
4. **`describeAssembly(registry)`** —— 四行清单（`slot` / `wired` / `state` / `origin` / `purpose` / `waitingFor` /
   `owner` / `deliverable` / `members` / `provides`）。`members` / `provides` 直接取 `SLOT_CONTRACTS`，
   诊断层不另抄一份真源。`describePortSlots()` 保留为它的投影（`w11-08` 的 28 例仍全绿）。
5. **工厂失败也不降级**：槽位工厂抛错 ⇒ `PortAssemblyError`，`detail` 带原因码与原话（例：`sqlite-open-failed / 磁盘已满`）；
   工厂返回的对象缺合同成员 ⇒ 点名缺哪几个成员。

### 1.2 装配表（当前状态）

| 槽位 | 交付方 | 已接？ | provider（真实现落点） | 说明 |
| --- | --- | --- | --- | --- |
| `sqlite` | W11-01 | 由宿主注入 | `infrastructure/storage/sqlite`（`expoSqliteDriver` / `memoryDriver`）+ `shell/adapters/sessionStore.ts`、`sql.ts`、`memoryDeps.ts`、`attachmentDeps.ts` | 装配契约只要求 `target` / `witness` / `journalStore` / `stateStore`；适配层已经把其中的仓储、SQL 执行器、派生记忆、附件端口都接上 |
| `legacy-idb` | W11-02 | 由宿主注入 | `infrastructure/storage/sqlite` + 旧库源端口 | 迁移源；本包不自己开旧库 |
| `host-ports` | W11-03 | 由宿主注入 | `network` / `secureStore` / `files` 三个宿主端口 | 真机上分别由 fetch 包装、Keystore/Keychain、文件系统实现 |
| `native-adapters` | W11-04 | 由宿主注入 | `infrastructure/platform/native` 五端口组 | 装配时逐端口查合同方法（`assertAdapters`） |
| seed `features` | — | ✅ 已接 | `featurePorts.ts` 的 15 组（4 组真接，见 §2） | 缺任何一组成员都会在装配时报出来 |
| seed `snapshot` / `clock` / `ids` / `checksum` | — | ✅ 已接 | 由 `app/` 层注入 | —— |

> **已接 vs 仍缺**：四个**槽位**本身由宿主（`app/` 层）注册，本包提供的是「注册表 + 装配 + 适配层」；
> 缺的是 `app/_layout.tsx` 里改成调用新的 `runStartupSequence`（该文件属禁写区 `apps/mobile/app/**`，本包未动，见 §5）。

---

## 2. 子项 B：Wave 13 实现的接线逐项状态

`apps/mobile/src/shell/adapters/wiringStatus.ts` 里有一张 15 行的状态表（`describeFeatureWiring()`），
`tests/unit/w14-01-assembly.test.mjs` 逐行钉住「wired ⇒ 有 provider、未 wired ⇒ 写明缺什么」。

| feature | 状态 | provider / 还缺什么 |
| --- | --- | --- |
| `sessions` | ✅ **wired** | `adapters/sessionStore.ts:createMobileSessionStore` → `createSqliteSessionRepository`（真仓储，只做收窄，不重写读写） |
| `attachments` | ✅ **wired** | `adapters/attachmentDeps.ts`：存储端口来自 `createSqliteAttachmentRepository`；引用计数端口 `createMessageAttachmentRefPort` 落在 `message_attachments` 表 |
| `announcements` | ✅ **wired** | `adapters/announcements.ts`：`createAnnouncementPort`（W13-06 远程适配器，主备 + 宽松解析 + 全挂抛错）+ 已读账（同步 `StorageLike`） |
| `updates` | ✅ **wired** | `adapters/updates.ts:createReleaseManifestPort` → `services/updateManifest.fetchManifest`（主备发布机、脏清单不冒充好清单） |
| `memory` | ⚠️ **部分** | 派生存储已接（`adapters/memoryDeps.ts:createSqlDerivedMemoryStore`，落 `session_memory` 表，坏数据抛错不冒充「没有记忆」）；**仍缺** `TranscriptPort`（原文只读投影，原文归会话存储，需要一个会话消息→原文轮次的映射） |
| `accounts` | ⚠️ **部分** | 网关已接（`adapters/accounts.ts:createMobileAccountGateway` → `createConsumeTransport` + `createConsumeAuthGateway`，401 单飞刷新 / 只调一次 `onSessionLost`）；**仍缺** `SessionStorePort`（账号侧）与 `AccountCachePort` 的落地，且 token 需安全存储 |
| `dataProtection` | ❌ **未接** | 生产实现应是 `services/chat/backup.ts` 的还原运行时（依赖 IDB / 还原事务），本包没有对应适配；`infrastructure/backup/privateDirBackupAdapter` 的 `{createBackupSet, listBackupSets, …}` 与 `RecoveryPointCatalog {list, preview}` 形状不同，硬凑会造出「假装有备份」的第二真源 —— 因此不接 |
| `chat` | ❌ 未接 | 缺 SSE 客户端 / 轮次注册表在移动端的适配 |
| `messages` | ❌ 未接 | 缺 `SessionExistencePort` / `MessageIdPort` 实现 |
| `models` / `wallet` / `purchases` / `history` / `feedback` / `settings` | ❌ 未接 | 各自缺一份适配（渠道目录与探活、余额投影、订单网关、导入导出事务、脱敏预览与诊断采集、跨会话键值存储） |

> 未接的 9 组**不影响**启动：`featurePorts.assertFeaturePorts` 在装配时就要求 15 组齐全，
> 所以真机入口在接完之前会停在 `blocked`（并列出缺哪一组），而不是「进了界面才发现某个按钮点了没反应」。

---

## 3. 子项 C：启动序列与四态

### 3.1 顺序（结构固定，不提供「跳过某一步」的开关）

`apps/mobile/src/bootstrap/startupSequence.ts`：

```
assemble ──失败──▶ blocked（steps 只有 ['assemble']，不读持久化、不迁移、不进界面）
   │
read-persistence ──version-too-new──▶ version-too-new（不迁移、不进界面）
   │  ──读不出来──▶ recovering（容器保留，给导出）
migrate ──非 normal──▶ recovering（容器保留，给恢复入口）
   │
enter-ui ──只有 ready 才走到这里──▶ ready
```

四条硬口径（单测逐条钉住）：
1. `blocked` / `version-too-new` 时 `steps` 里**没有** `migrate`，也**没有** `enter-ui`；
2. `mayRenderMainUi(state)` 只在 `ready` 为 `true`（`bootState.ts` 里唯一一处判定，别处不许再判）；
3. `recovering` 时**保留容器**（导出路径要用），但不进主界面；
4. 更新闸门算不出来时 **fail-open 不锁人**（`readOnly: null`），不静默 —— 但也不伪造「已是最新」。

### 3.2 四态（互斥，判别联合）

| kind | 触发 | 允许进主界面 | 界面该给什么 |
| --- | --- | --- | --- |
| `ready` | 装配成功 + 持久化 OK + 迁移 `normal` | ✅ 唯一允许 | 正常进主界面 |
| `blocked` | 装配失败（缺端口 / 未知平台 / 工厂抛错 / 缺合同成员） | ❌ | 逐条列出 `gaps`（缺什么、等谁） |
| `version-too-new` | 持久化里的 schema 版本比本应用新（装了旧版本 / 回滚过） | ❌ | 「数据比应用新，请升级」+ `foundVersion` / `supportedVersion`；**不许当数据损坏去清库** |
| `recovering` | 迁移失败 / 状态读不懂 / 只读安全模式 | ❌ | 恢复入口（按 `recoveryOptions`）+ `phase` + 失败原因 |

`version-too-new` 与「数据损坏」是两件事：数据是好的，只是现在的代码读不动它 —— 所以处置是「别写、别迁、别进界面」，
而不是清库（清库会让用户丢数据，比不动更坏）。

### 3.3 六项能力：按**实际装配结果**复算（不是平台静态基线）

`apps/mobile/src/bootstrap/capabilities.ts` 的 `deriveCapabilityTable({platform, registry, adapterCapabilities})`：

判定顺序（顺序即语义）：**槽位缺席 ⇒ `unavailable`** → **端口自报（`capability()`）照抄，`blocked` 翻成 `unavailable`** → **Web 介质 `degraded`**。

实测三种场景（单测断言值，非臆测）：

| 能力 | 承载槽位 / 成员 | 四槽位齐全（原生） | 空注册表 | Web |
| --- | --- | --- | --- | --- |
| `sqlite-main-store` | `sqlite.target` | `available` | `unavailable` | `degraded` |
| `secure-credentials` | `host-ports.secureStore` | `available` | `unavailable` | `degraded` |
| `files-and-originals` | `host-ports.files` | `available` | `unavailable` | `degraded` |
| `archive-share` | `native-adapters.adapters` | `available` | `unavailable` | `degraded` |
| `speech` | `native-adapters` → `clipboardAudio.audio` 自报 | `available` | `unavailable` | `degraded` |
| `in-app-update` | `native-adapters` → `appUpdate` 自报 | `available` | `unavailable` | `degraded` |

- 端口自报 `blocked` 时该能力恒为 `unavailable`（单测：`clipboardAudio.audio` = `blocked` ⇒ `speech` = `unavailable`，其余五项不受牵连）；
- 缺 `host-ports` 时只有 `secure-credentials` / `files-and-originals` 掉，`sqlite-main-store` / `archive-share` 保持 `available`；
- **不往上抬**：永远不会因为「槽位在」就把 `blocked` 说成 `available`。

---

## 4. 验收：逐条真跑

环境：Node 22.23.2，TypeScript 7.0.2，Windows（MSYS bash），无真机 / 无模拟器。

| # | 命令 | 结果 |
| --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-01-assembly.test.mjs` | **PASS** —— `# tests 16 / # pass 16 / # fail 0` |
| 2 | `node tests/run-layer.mjs unit` | **PASS** —— `Total 323: PASS 323, FAIL 0, SKIP(env) 0, NODE-SKIP 4`（elapsed 122.9s）。4 个 NODE-SKIP 是 `dist/` 无产物的既有跳过（`domain10-release-gate-matrix` / `legacy-bundle-target` ×2 / `test-runtime` 的 POSIX 组），与本次改动无关；另有 30 处既有 timing 警告（警告级，不阻塞） |
| 3 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS** —— 退出码 0，0 error |
| 4 | `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit` | **PASS** —— 退出码 0，0 error |
| 5 | `node node_modules/typescript/bin/tsc -p packages/ui-native/tsconfig.json --noEmit` | **PASS** —— 退出码 0，0 error |
| 6 | `node scripts/check-architecture.mjs` | **PASS** —— 规则 10 条，扫描 505 个 src 文件，allowlist 放行 0 处（上限 `ARCH-UI-NO-INFRA: 0`） |
| 7 | `node scripts/check-module-boundaries.mjs` | **PASS** —— 15 个 feature / 140 文件，跨 feature 引用 3 处（均为既有 allowlist 内），`{"MOD-DEEP-IMPORT":0,"MOD-CROSS-FEATURE":0,"MOD-CYCLE":0,"MOD-NONLITERAL":0}`，D08 违规 0 |

补充执行（非验收清单，用于本次自查）：`node --import ./tests/helpers/injected.mjs --test tests/unit/w14-01-bootstrap.test.mjs` → **PASS**（14/14）。

**NOT_RUN**（环境不具备，未伪造）：
- 真机 / 模拟器启动：`NOT_RUN`（无设备，L0）。
- `apps/mobile/app/_layout.tsx` 接上新启动序列后的端到端行为：`NOT_RUN`（该文件在禁写区，见 §5）。
- `expo-sqlite` 真库上的 `message_attachments` 外键行为（引用登记要求会话与消息先落库）：`NOT_RUN`（需真库）。

---

## 5. 已知缺口与前置条件（未接的部分为什么没接）

1. **入口仍是旧路径**：`apps/mobile/app/_layout.tsx` 现在调 `startShell(createMobileEnvironmentLoader(seed))`，
   **没有**调 `runStartupSequence`。原因：`apps/mobile/app/**` 是 W14-01 的禁写区。
   前置：由持有 `app/` 写权限的工作包改成
   `const { state } = await runStartupSequence({ load, readPersistence, updateGate })`，并 `if (!mayRenderMainUi(state)) return <BootScreen state={state} />`。
   **在改之前，四态逻辑已就绪但真机不会走到**（这一点不许在别处写成「已接入」）。
2. **`TranscriptPort` 未实现** ⇒ `memory` 的 `recall` 类用例仍不可用。前置：在会话存储侧提供一个
   「`Session.messages` → `OriginalTurn{turnId, sessionId, text}`」的只读投影（原文归会话存储，不能由 memory 反向依赖）。
3. **`AccountCachePort` / 账号侧 `SessionStorePort`** 未落地 ⇒ 账号用例仍不可用。前置：token 的安全存储（`host-ports.secureStore`）+ 切号清缓存策略。
4. **`dataProtection` 的 `RecoveryPointCatalog`** 没有可用实现。前置：把 `services/chat/backup.ts` 的还原运行时接进来（依赖 IDB / 还原事务），
   或新增一份 `{list, preview}` 适配 —— 二者都需要 Web 侧的还原运行时，属跨阶段前置。
5. **`message_attachments` 的外键**：引用登记要求 `sessions(id)` 与 `messages(message_key)` 已存在；`ordinal` 取「当前最大 + 1」。
   真机未验证（L0）。
6. **`adapters/*` 一律不碰宿主**：驱动、`NetworkPort`、`baseUrl`、token 三个回调都由 `app/` 层注入，
   所以「真实现」的最后一公里是宿主注入，不在本包（这也是本包敢说不碰 expo / RN 的原因）。

---

## 6. 写集与纪律自查

- 写集白名单：`apps/mobile/src/shell/**`（含新增 `adapters/`）、`apps/mobile/src/bootstrap/**`（新建）、
  `tests/unit/w14-01-*.test.mjs`、`W14-01-REPORT.md` —— 本次改动**全部**落在其中。
- 禁写区：`src/**`（根）、`apps/mobile/app/**`、`apps/mobile/src/presentation/**`、`apps/mobile/src/infrastructure/**`、
  `packages/**`、`docs/**`、`scripts/**`、`src/i18n/**` —— **一行未改**（`git status` 可核）。
- 未执行 `pnpm/npm install`，未改 `package.json` / lock；未 `git push`；只在 `wp/w14-01` 上提交。
- 证据等级 **L0**：以上所有 PASS 都是「源码 + 单测 + 类型检查 + 门禁脚本」的证据，**没有一条**是真机运行结论。
