# W5-3 报告：P3-i 启动流程接线（journal + F15 四态检查接进真实启动入口）

- **WP**：W5-3（P3-i 启动流程接线）
- **分支**：`wp/w5-3`（基于 `integration/p3` @ `1d28ec0d`）
- **状态**：**DONE_PENDING_REVIEW**（不自签 PASS）
- **执行机**：Windows 11 + Node **v22.23.2**，工作树 `05-工作仓库/wt/w53`（`node_modules` 为指向主仓库的
  junction；全程**没有** `pnpm install` / `npm install` / `git push`）
- **写集**：`src/main.tsx`、`src/services/chat/db.ts`（仅启动初始化 + journal）、
  `src/services/chat/storage/migration/{boot.ts(新),index.ts}`、`tests/unit/w5-boot-migration.test.mjs`(新)、
  本报告。写集外**零改动**（`store.ts` / `backup.ts` / `reply.ts` / `client.ts` / `net/**` / `protection/**` /
  `docs/capabilities/*.md` / `limits.ts` / `package.json` / `pnpm-lock.yaml` 全部未碰，`git status` 可核）。

---

## 1. 结论先说

1. **四态检查现在真的在启动路径上**：`src/main.tsx` 的第一件事（polyfill 之后）是 `await runChatBoot()`，
   判定发生在任何建库/写数据之前；只有判成「继续启动」才渲染 `<App/>`。
2. **`fresh-install` 是唯一能初始化空库的状态**，且这道闸门是双保险（见第 4 节）：
   `runChatBoot` 里唯一调 `mayInitializeEmptyDatabase(decision)`，该函数同时要求
   `decision.state === 'fresh-install'` 且布尔字段为 true。任何「别的状态也顺手初始化」的接线写法都会被这次
   新增的用例打红（第 8 节变异 M1 有原文）。
3. **`state-unknown` / `migration-failed` 落只读恢复入口**：不渲染 `<App/>`（应用一挂载就会读写会话库，
   那等于把「拒启动」变成「先启动再说」），页面只给判定码 + 人工路径，**不做任何写操作**。
4. **journal 写入顺序被钉死**：`开始记录 → 碰数据 → meta → 结果记录 → 状态文件`，
   也就是任务书要求的两条：「先记开始再碰数据」「meta（结果见证）先于状态文件（进度见证）」。
5. 判定的**事实层**来自一次**只读**探针（`openDB` 不带版本号 = 不触发 upgrade），拒启动时不建库、
   不写 journal、不写状态文件、不改写损坏的 journal/状态文件（用例逐条断言）。

---

## 2. 启动序列（判定顺序）

```
main.tsx
  import './polyfills/legacy.js'        ← 仍必须是第一条 import（issue #13，用例 ⑧ 静态钉）
  ensureKatex / theme / flex-gap / reading / migrateConfigOnce / diagnostics  ← 与 WP 前完全一致
  __DEEPSEEK_BOOTED__ = true / setCustomerIdProvider(...)                     ← 与 WP 前完全一致
        │
        └─ await runChatBoot()          ← 【新增】启动闸门（唯一入口）
              │
              ├─ ① readBootFacts（**只读**，顺序固定）
              │      journal   ← localStorage['chat-demo:migration:migration-journal.jsonl']
              │      状态文件   ← localStorage['chat-demo:migration:migration-state.json']（带 checksum 校验）
              │      存储见证   ← chat-demo.appAssets 的 migration.committed_at / migration.migrated_from
              │      旧库概况   ← 同一次只读探针（库是否存在 / 版本 / 业务记录数）
              │
              ├─ ② classifyLaunch(...)    ← w4-b 的纯函数，11 条优先级；本 WP **不复制**判定逻辑
              │
              ├─ ③ mayInitializeEmptyDatabase(decision)？
              │      false → 不初始化，看 continuation
              │      true  → 只有 fresh-install 会走到下面这段（**唯一**建空库的地方）
              │
              └─ ④ bootContinuation(decision) → 'app' | 'recovery'
                     'app'      → root.render(<ErrorBoundary><App/></ErrorBoundary>)
                     'recovery' → root.render(<RecoveryEntry decision={...}/>)
```

初始化（只有 `fresh-install` 走）的写入顺序，**这条顺序才是本 WP 的核心**：

```
① writeJournal(开始记录, outcome=running, phase=preflight)   ← 先记开始（此时 chat-demo 仍不存在）
② getDB()                                                    ← 才碰数据（建立/打开 v12 结构）
③ writeCommitWitness(committed_at, migrated_from)            ← meta（结果见证）先
④ writeJournal(同一 attemptId, outcome=succeeded, committed)  ← journal 记结果
⑤ writeStateFile(phase=committed, attemptId=…, seq=1)        ← 状态文件最后
```

失败路径：任一步抛错 → 补一条 `outcome=failed` + 状态文件 `phase=failed`（写不进去也**不吞**错误，
原因串里带 `journal-record-failed`）→ 重新只读判定 → 落只读恢复入口。**不清库、不「重来一次」、不猜。**

为什么 `fromVersion = 0` / `toVersion = 12`：首次安装没有旧 schema（0），实际建出来的是 `DB_VERSION = 12`；
**不是 15**。v15 迁移的**执行**不在本 WP（P3-i 只接线判定与 journal 落盘），写成 15 会让 journal 撒谎。

---

## 3. 四态各自落到哪里

| 判定状态 | action | 建空库？ | 写 journal/状态文件？ | 落点 | 依据 |
| --- | --- | --- | --- | --- | --- |
| `fresh-install` | `initialize` | **是（唯一）** | 是，按第 2 节顺序 | 初始化后渲染 `<App/>` | 首次安装唯一可初始化点 |
| `legacy-data-found` | `migrate` | 否 | 否（判定阶段一行不写） | 渲染 `<App/>`，走**既有 v12 启动路径** | 旧数据能原地读；v15 迁移执行不属本 WP |
| `migration-failed` | `resume` | 否 | 否 | **只读恢复入口** | 10 §5.8：拒启动 + 恢复入口 |
| `state-unknown` | `refuse` | 否 | 否 | **只读恢复入口** | 同上；判定 fail-closed 也归这一类 |
| （稳态）`migrated` | `open` | 否 | 否 | 渲染 `<App/>` | 已迁移，正常启动 |

`legacy-data-found` 与 `migration-failed` 的区别值得点明：前者是「用户机器上就是旧数据，正常」，
拒启动会等于把老用户的 App 直接锁死；后者是「上一次动作没写完结局」，必须人工确认才能继续。
两者的 `mayInitializeEmptyDatabase` 都是 false —— 「不许初始化空库」和「能不能打开」是两件事。

恢复入口内容（`src/main.tsx` 的 `RecoveryEntry`，无新 CSS 文件，仅内联样式）：

- 一行 `describeLaunchDecision(decision)` 判定码（state / action / reasons 原样）；
- `decision.recovery.options` 的逐条中文说明，其中「从已验证快照恢复」「重试迁移」两条**明写
  「本次启动不会自动执行，需人工」**——10 §5.9 DS05/DS10 不允许在没有证据时画「可恢复」的饼；
- 一个「重新检查一次」按钮 = `location.reload()`（重跑同一条 guarded 判定，**不写任何数据**）。

---

## 4. `mayInitializeEmptyDatabase` 的「唯一 true 点」——准确复述

任务书写的是「它的类型锁不得改」，这里把实际形状写准（w4-b 的实现与任务书的措辞有一处出入，按代码复述）：

- `types.ts` 里 `LaunchDecision.mayInitializeEmptyDatabase` 的类型是 **`boolean`**（**不是**字面量 true）；
- **字面量锁在 `mayClearExistingData` 上：`readonly mayClearExistingData: false`** —— 也就是说
  「清库」这条路在类型层面就已经被删掉了，接线方连表达它的方式都没有；
- `STATE_MATRIX` 里 `mayInitializeEmptyDatabase: true` 的**只有 `fresh-install` 一格**，
  `p3b-f15-launch` 的矩阵用例逐格断言过；
- 因为它是 `boolean` 而不是字面量，w4-b 的原话警告成立：「**接线方若把它当常规初始化开关用，清库仍可能发生**」。
  本 WP 的处置是双保险 —— `migration/boot.ts` 提供唯一访问器：

  ```ts
  export const mayInitializeEmptyDatabase = (decision: LaunchDecision): boolean =>
    decision.state === 'fresh-install' && decision.mayInitializeEmptyDatabase === true
  ```

  全仓**只有** `db.ts` 的 `runChatBoot` 调它一次；`!mayInitializeEmptyDatabase(decision)` 为真时
  连 `getDB()` 都不会被调用。变异 M1 证明：把闸门放开成 `state === 'fresh-install' || state === 'state-unknown'`，
  用例立刻红（第 8 节）。
- `grep -rn "mayInitializeEmptyDatabase" src/` 的落点（本次接线后）：
  `types.ts`（类型）、`launch.ts`（`STATE_MATRIX` 与判定产出）、`boot.ts`（唯一访问器）、
  `db.ts`（唯一调用点）。**渲染层（`main.tsx`）不碰这个字段**，它只看 `continuation`。

---

## 5. 事实层：一个必须说明的语义修正（本 WP 的实质发现之一）

w4-b 的 `StorageWitness` 同时支持 `committedAt` / `migratedFrom` / **`hasData`**，其中 `hasData` 的原意是
「**目标库**里已经有业务数据，比一行元数据更强的提交证据」。它在 `launch.ts` 第 7 条里能把一台
「journal 缺失、但有数据」的机器判成 `migrated`。

**在本 WP 的接线里这个语义不成立**：源库与「目标库」是**同一个** `chat-demo`
（v15 目标库的建立属于迁移执行 WP，不在本次写集）。如果照搬，把 `hasData` 报成
`chat-demo.sessions.length > 0`，那么**任何一台有会话、但从来没有 journal 的旧机器都会被判成
`migrated`** —— 四态检查里的 `legacy-data-found` 就永远不会出现在真实用户机上，而且会掩盖「确实没迁移过」这件事。

所以 `probeAppDatabase()` **刻意不上报 `hasData`**，见证里只有 `committed_at` / `migrated_from`
（即「已提交」只能由 meta 证明）。代码里留了原因注释；用例 ④（有 3 会话 / 2 附件 / 2 暂存、无 journal）
断言的正是 `legacy-data-found`，如果哪天有人把 `hasData` 加回去，这条会红。

代价（记入残余风险）：`reconcileJournalAndWitness` 里「journal 说 committed、meta 丢了、但库里有数据」
那条**可自愈**的分支在本接线里退化成 `journalCommittedButMetaMissing` → `state-unknown` → 拒启动。
方向上是安全的（宁可拒启动也不猜），代价是这类损坏要人工介入。真正修它需要「源/目标分离」的 v15 目标库，
那是迁移执行 WP 的事。

---

## 6. journal / 状态文件 / meta 的落点与理由

| 东西 | 落点 | 为什么 |
| --- | --- | --- |
| journal（JSONL，header + 每次尝试一行，同 `attemptId` 覆盖写，`seq` 递增） | `localStorage['chat-demo:migration:migration-journal.jsonl']` | 单键 `setItem` 是**原子替换**，符合 `TextStore` 合同；不占 IDB 事务，也不需要动 schema |
| 状态文件（最后完成步骤 + checksum） | `localStorage['chat-demo:migration:migration-state.json']` | 同上；与 journal **分开两个键**，才能做「两份见证互相对账」 |
| meta / 结果见证（`committed_at`、`migrated_from`） | `chat-demo.appAssets` 的 `migration.committed_at` / `migration.migrated_from`（`{key, blob, updatedAt}` 形状） | **不新建 `meta` store**：那要改 `DB_VERSION`，而任务书要求 v12 升级路径与既有快照原样保留（`dp2-guard-backend` 还钉着 `const DB_VERSION = 12` 与 `openDB<ChatDB>('chat-demo', DB_VERSION`）。`appAssets` 是 v12 schema 里唯一现成的 key-value store，写两个固定键既不动结构也不碰会话/摘要/原件 |

- 校验和端口：`sha256:` + `webCryptoSha256(utf8(text))`（复用 `protection/canonical.ts` 的同一实现，
  不再造第二份哈希）；**`crypto.subtle` 缺失时退化为 `fnv1a32:`**（确定性弱校验和）。
  理由：极旧内核/非安全上下文拿不到哈希时，硬失败会让首启永远停在恢复入口；
  降级后能力仍在「发现截断、半截写入、旧值被覆盖」，但**不抗篡改**（记入残余风险）。
- 探针的只读性：`databaseExists(globalThis.indexedDB, 'chat-demo')` →
  `false` = 库不存在（首次安装的机器事实）→ 直接返回，连 `open` 都不调；
  `true` → `openDB('chat-demo')`（**不带版本号，不触发 upgrade**）读 store 名/版本/记录数后 `close()`；
  `undefined`（老内核没有 `IDBFactory.databases()`）→ 打开后按 `objectStoreNames.length === 0` 当不存在处理。
  探针抛错 → `witness.unavailable` → **拒启动**（「读不了 ≠ 没提交」）。
- 旧库记录数只数 `sessions` / `sessionSummaries` / `files`（staging 是导入中间态、appAssets 是素材，
  都不算「用户创作」）。
- 一次启动只探一次（`probed ??= probeAppDatabase()`），witness 与 source 共用同一份事实；
  初始化失败后置空重探一次，用「补记后的事实」重新判定，而不是拿旧结论继续。

---

## 7. 新增用例（`tests/unit/w5-boot-migration.test.mjs`，9 条）

跑法（任务书要求，**不是** `node --test`）：

```
node --import ./tests/helpers/injected.mjs tests/unit/w5-boot-migration.test.mjs
```

| # | 用例 | 断言要点 |
| --- | --- | --- |
| ① | fresh-install 真实启动顺序（真 `getDB` + fake-indexeddb） | 第一次 journal 写入时 `chat-demo` **还不存在**且内容 `outcome=running`；结果记录写在数据面之后；**写状态文件时 `appAssets.committed_at` 已存在**（meta 先于状态文件）；journal 只有 1 条且 `phase=committed`；v12 六个 store 全建出；`migrated_from='0'`；**第二次启动 = `migrated` 且不新增尝试** |
| ② | journal 损坏 → `state-unknown` | `reasons=[journal-corrupt]`；`initialized=false`；`continuation='recovery'`；**`openDatabase` 一次没调**；损坏文件字节不变；无状态文件；**库没被建出来**；恢复项只有 `read-only-mode`/`export-and-contact-support` |
| ② | 状态文件损坏 → `state-unknown` | `reasons=[state-file-corrupt]`；损坏的状态文件原样保留；不写 journal |
| ③ | journal 有未完结尝试 + 旧数据 → `migration-failed` | `action=resume`；`reasons=[journal-unfinished]`；`continuation='recovery'`；**不补记、不开新尝试**（entries 仍是 1 条 running） |
| ④ | 只有旧数据、无迁移痕迹 → `legacy-data-found` | `mayInitializeEmptyDatabase=false`；`initialized=false`；`continuation='app'`；不写 journal/状态文件；`chat-demo` 六个 store 原样在（数据一根毫毛没动） |
| ⑤ | 事实读不出来 → fail-closed | `IDBFactory.databases()` 抛错 → `state-unknown`/`refuse`、`reasons=[storage-metadata-unreadable]`、不碰数据；`journalStore.read` 抛错 → `reasons` 以 `boot-facts-unreadable:` 开头、`continuation='recovery'`（**异常不外抛成白屏**） |
| ⑥ | `mayInitializeEmptyDatabase` 双保险 | 即便判定对象把布尔值写成 `true`，`state-unknown`/`migration-failed`/`legacy-data-found` 仍为 false，只有 `fresh-install` 为 true；`bootContinuation` 四态 + `refuseBoot` 走向全覆盖 |
| ⑦ | 四态都被真跑到 | `observed` 集合必须含四个状态（防「没测到所以看着绿」） |
| ⑧ | `main.tsx` 静态钉 | `import { runChatBoot, type ChatBootOutcome }`；`await runChatBoot()`；`outcome.continuation === 'recovery'` → `root.render(<RecoveryEntry`；`void boot()`；`root.render(<ErrorBoundary>`；polyfill 仍是第一条 import（按代码行过滤注释后判定） |

实现说明（为什么这么测）：`src/main.tsx` 在 Node 里跑不起来（依赖 DOM/JSX/主题），所以「接线存在」
用文件级静态钉（⑧），与 `dp2-guard-backend` 对 `db.ts` 的口径一致；**启动顺序与四态落点则是真跑**——
用 fake-indexeddb 的独立 `IDBFactory` 换掉 `globalThis.indexedDB`（`withFactory`，用完还原），
时钟/ID/校验和/journal/状态文件全部注入，**全程不碰真 IDB**。
`fake-indexeddb/auto` 只用来把 `IDBRequest`/`IDBTransaction` 等构造器装进全局（idb 内部用
`instanceof IDBRequest`；缺了会 `ReferenceError`），每个用例仍用自己的 factory，互不污染。

---

## 8. 变异自证（3 个，都必须红）

### 变异 M1：把 `state-unknown` 当 `fresh-install`（可初始化）→ 红

改 `db.ts` 的闸门：`if (!mayInitializeEmptyDatabase(decision))` →
`if (!(decision.state === 'fresh-install' || decision.state === 'state-unknown'))`：

```
ok 1 - ① fresh-install：…
not ok 2 - ② state-unknown（journal 损坏）：拒启动 → 只读恢复入口，不建库、不写一个字节
  expected: false     actual: true          ← 拒启动时不许建库
not ok 3 - ② state-unknown（状态文件损坏）：同样拒启动，且不改写损坏的状态文件
  expected: 0         actual: 1             ← 一次都不许碰数据
not ok 6 - ⑤ 事实读不出来：fail-closed（拒启动），不猜、不建库
  expected: 0         actual: 1
# pass 6
# fail 3
$ echo $? → 1
```

### 变异 M2：跳过 journal 开始记录（先碰数据、再留痕）→ 红

删掉 `await writeJournal(ports.journalStore, started.journal) // ① 先记开始` 这一行：

```
not ok 1 - ① fresh-install：开始记录先落盘 → 碰数据 → meta → 结果 → 状态文件（真实 fake IDB）
  expected: 2         actual: 1             ← journal 少了「开始」那条
# pass 8
# fail 1
$ echo $? → 1
```

### 变异 M3：把 meta 写到状态文件之后（顺序颠倒）→ 红

把 `writeCommitWitness(...)` 整段挪到 `writeStateFile(...)` 后面：

```
not ok 1 - ① fresh-install：…
  error: '状态文件写出时 meta 见证必须已经落盘'
# pass 8
# fail 1
$ echo $? → 1
```

三个变异都改完即还原（`cp /tmp/w53-db.ts.orig src/services/chat/db.ts`），还原后
`git diff --numstat src/services/chat/db.ts` = `300 0`（纯追加、无删除），用例回到 9/9 绿。
**注意**：变异输出没有另存 `.log` 文件（与 w4-f 的做法不同），上面的原文是逐字粘贴。

---

## 9. 门禁表（最终树，退出码实测）

| 门禁 | 命令 | 退出码 | 备注 |
| --- | --- | --- | --- |
| 构建（先跑） | `DIST_OUT=dist-standard node scripts/build.mjs` | **0** | `Rspack compiled successfully`，`dist-standard/` 已生成 |
| 类型 | `npx tsc --noEmit` | **0** | strict / NodeNext / `noUnusedLocals` 全过 |
| Lint | `npx oxlint src` | **0** | 0 warnings / 0 errors，279 files，100 rules |
| 架构 | `node scripts/check-architecture.mjs` | **0** | `ARCH-UI-NO-INFRA` allowlist 仍是 9/9（`main.tsx` 新增的 import 走的是 services 层，非 components/app 层） |
| 用例布局 | `node scripts/check-test-layout.mjs --strict` | **0** | 323 个 `.test.mjs`，孤儿 0 / 命名违规 0 / 落位 0 / fixture 散放 0 |
| 用例重复 | `node scripts/check-test-duplication.mjs` | **0** | 逐字重复 0 组（新用例复用 `helpers/p3b-idb.mjs`，没有复制 ≥20 行） |
| 阈值收敛 | `node scripts/check-limits.mjs` | **0** | 9 个 watched 文件、未收敛 0 处（`db.ts` 不在 watched 列表内） |
| 实现重复 | `node scripts/check-duplicate-impl.mjs` | **0** | 499 个 `.mjs/.js/.cjs`，字节重复 0 组 |
| 新用例 | `node --import ./tests/helpers/injected.mjs tests/unit/w5-boot-migration.test.mjs` | **0** | `# pass 9 # fail 0` |
| 回归（任务书要求必须绿） | `… tests/unit/p3b-journal.test.mjs` | **0** | `# pass 12 # fail 0` |
| 回归（同上） | `… tests/unit/p3b-f15-launch.test.mjs` | **0** | `# pass 9 # fail 0`（含「migration/** 不得出现 deleteDatabase/.clear/Date.now/Math.random」的结构不变量，新文件 `boot.ts` 遵守） |
| 回归（同上） | `… tests/unit/p3b-upgrade-drill.test.mjs` | **0** | `# pass 7 # fail 0` |

写集内两个文件的**连带回归**也逐个跑过（都 EXIT=0）：

```
dp2-guard-backend            # pass 7   （DB_VERSION=12 与 openDB('chat-demo', DB_VERSION 静态钉仍绿）
domain04-session-crud-matrix # pass 16
p3a-idb-repository-contract  # pass 27
t4-repository-parity         # pass 4
t4-restore-chain             # pass 3
w4d-file-orphan-gc           # pass 6
config-migration             # pass 6
reading-settings             # pass 7
intl-displaynames-fallback   # pass 11
legacy-bundle-target         # pass 5
gate-negative-controls       # pass 10
guard-check-architecture     # pass 20
```

已知基线红、**与本次改动无关**：`tests/unit/capabilities-docs-sync.test.mjs`（本 WP 不碰
`docs/capabilities/*.md`，也未修它）。

---

## 10. 明确未做 / 不声称（NOT_RUN）

以下**全部 NOT_RUN**，本 WP 一条都没有验证，因此**不得**在任何地方写成「已通过」：

- **真机升级**（把一台装着 v12 数据的真机/真 WebView 升到本包）：NOT_RUN
- **强杀进程**（初始化中途 `kill -9` / 划掉后台）：NOT_RUN
- **掉电**（写入过程中断电）：NOT_RUN
- **磁盘写满 / localStorage 配额打满**：NOT_RUN
- **WebView 83 真机首启**（只做了 `tsc`/`oxlint`/构建层面的 target 约束）：NOT_RUN
- **恢复动作本身**（从快照回滚、重试迁移、导出诊断包）：NOT_RUN —— 本 WP 只**显示**这些选项并写明「需人工」

本 WP 能保证的只有一件事：**逻辑层不会因为状态文件/journal 损坏而丢数据**——
判定读不出来就拒启动（不猜、不重建、不清库），判成坏就落只读恢复入口，初始化只在首次安装发生且顺序被钉死。
**它不能保证**掉电/强杀时机下的物理一致性（那是 fsync 级的问题，本环境无能力验证）。

关于 `state-file-corrupt-and-sqlite-meta-committed`（`SAFE_MODE_REASONS.stateCorruptMetaCommitted`）：
**本 WP 没有修它，也不能写成「已修」**。根因（真机上状态文件损坏时 SQLite/IDB 侧 meta 恰好已提交的那条
时序）在本次环境里**未复现**；本次只是让它**被判成 `state-unknown` 并拒启动**（fail-closed），
而不是被误判成「可重来」—— 这与「修好」是两件事。

---

## 11. 残余风险（按严重度）

1. **`hasData` 语义缺失导致的退路变窄**（第 5 节）：「journal 说 committed、meta 丢了、数据还在」这类损坏
   现在会落 `state-unknown` 拒启动，需要人工介入；w4-b 原本有一条可自愈分支。修它要等「源/目标分离」的
   v15 目标库（迁移执行 WP）。
2. **校验和可能退化**：无 `crypto.subtle` 的内核上，journal/状态文件的校验和是 FNV-1a（发现截断有效、抗篡改无效）。
   若攻击者能写 localStorage，这道校验拦不住定向伪造。
3. **localStorage 本身可能不可用**（隐私模式/配额 0）：`migrationTextStore` 会抛 → `runChatBoot` catch →
   `boot-facts-unreadable` → **所有用户都落只读恢复入口**。fail-closed 方向正确，但可用性是悬崖式的：
   真机上若普遍如此，等于全员被拒启动。**这一条最需要在真机首启时确认（本次 NOT_RUN）**。
4. **探针在无 `IDBFactory.databases()` 的内核上会建出一个空库**（版本 1、无 store）。它不影响判定
   （按「没有 store」当不存在），但那台机器会留下一个空的 `chat-demo`；如果后续真的走 `getDB()`
   升级到 12，属于既有 v12 升级路径的正常行为。属于「可接受但要知道」的行为。
5. **恢复入口没有真正的恢复动作**：只有重跑判定 + 人工路径文案。用户被拒启动后除了联系支持没有自助出口，
   这是当前安全姿态（10 §5.8/§5.9）的必然结果，不是遗漏。
6. **`legacy-data-found` 只是「放行」，不是「迁移」**：老用户仍停在 v12 结构上，v15 迁移的**执行**（以及
   `runMigration` 的真实调用点）属于后续 WP。本 WP 只保证它不会被误判成 `fresh-install` 而建空库。

---

## 12. 后续 follow-up（不在本 WP 写集内）

- 「源库 ≠ 目标库」的 v15 目标库建立 + `runMigration` 真实调用（含 `hasData` 见证恢复、可自愈分支回归）。
- 恢复动作实现（快照回滚 / 重试迁移 / 导出诊断包），以及恢复入口的按钮从 `location.reload()` 换成真动作。
- 真机首启四条（升级 / 强杀 / 掉电 / 磁盘满）的验证方案与记录表。
- `verifiedSnapshots` 的真实枚举（本 WP 传 `undefined`，所以恢复项里不会出现「从已验证快照恢复」以免画饼）。
