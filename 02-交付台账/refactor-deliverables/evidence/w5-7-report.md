# W5-7 报告：`docs/capabilities/*` 终态重算

- **WP**：W5-7（`docs/capabilities/*` 终态重算 —— 全仓唯一一门红 `tests/unit/capabilities-docs-sync.test.mjs`）
- **分支**：`wp/w5-7`（基于 `integration/p3` @ **`0f6ff3429e6c0618fad71cef38a2999298b20447`**，`Merge wp/w5-6 into integration/p3`）
- **工作树**：`05-工作仓库/wt/w57`（`node_modules` 为指向主仓库的 junction，PowerShell `New-Item -ItemType Junction`）
- **执行机**：Windows 11 + Node **v22.23.2**
- **状态**：**DONE_PENDING_REVIEW**（不自签 PASS）
- **写集**：只有 `docs/capabilities/{api,css,host}.md` 三份文档 + 本报告。**`src/` / `tests/` / `scripts/` / `package.json` / `pnpm-lock.yaml` / `android/` 零改动**；`scripts/lib/*Audit.mjs` 与 `tests/unit/capabilities-docs-sync.test.mjs` 一行未动（复算逻辑不可动，只把文档对齐到复算结果）。
- 全程**没有** `pnpm install` / `npm install` / `git push`

---

## 0. 结论速览

| 项 | 结果 |
|---|---|
| `capabilities-docs-sync` | **12 / 12 全绿**（修复前 `pass 6 / fail 6`） |
| `run-layer unit` | **351 → `Total 251: PASS 251, FAIL 0`**（原文见 §5） |
| `check-capabilities` | `exit 0`（该工具读 `src/` 不读文档，**修复前后输出逐字相同**；文档已对齐到它的输出） |
| 7 条门禁 | 全部 **exit 0**（见 §5） |
| 改动文件数 | **4**（`api.md` / `css.md` / `host.md` + 本报告） |
| `behavior.md` | **未改**：复算仍为 4 条假设 / 成立 4 / 不成立 0 / 需探测 1，两条断言本来就绿，无一处需要动 |

---

## 1. 为什么红：漂移来源

本轮把 Wave 4 与 Wave 5 的 14 个分支全部合入 `integration/p3`，`src/` 新增了文件，盘点计数因此漂移：

| 新增文件 | 来源 | 对盘点的作用 |
|---|---|---|
| `src/services/chat/storage/migration/{boot,migrator,ports,state,types}.ts` | w4-b + w5-3 | 扫描范围 +5 |
| `src/services/chat/protection/snapshotCrypto.ts`、`snapshotCryptoTypes.ts` | w5-4 | 扫描范围 +2 |
| `src/services/chat/history/types.ts` | w4-a | 扫描范围 +1 |
| `src/services/platform/{secureCredential,secureStoreSelection}.ts` | w4-g | 扫描范围 +2 |
| 既有文件的行位移（`sse.ts` 增加 `LIMITS.streamMaxLineLength` 引用、`limit.ts` 加阈值项等） | 各分支 | 命中行 `文件:行` 整体位移 |

修复前 6 条红（`tests/unit/capabilities-docs-sync.test.mjs` 的原始证词）：

| # | 断言 | 文档写 | 实际算出 |
|---|---|---|---|
| 2 | api.md 扫描范围 | 314 文件 / 211 `.ts` | **328 / 225** |
| 3 | api.md §三 `Array.prototype.flatMap` | 16 | **15** |
| 4 | api.md 逐条命中处数 | 55 | **54** |
| 5 | css.md 扫描范围 | 313 / 268 其余 | **327 / 282** |
| 8 | host.md 扫描范围 | 268 | **282** |
| 9 | host.md 按能力统计 `localStorage` | 16 / 15 / 1 / 0 / 0 | **18 / 15 / 3 / 0 / 0** |

（第 1、6、7、10、11、12 条本来就绿，本次未碰它们守的内容 —— css 明细行、假阳性 0 条、host 0 命中清单、behavior 两张表。）

---

## 2. 改动前后逐项计数对照

### 2.1 扫描范围

| 文档 | 项 | 改前 | 改后（复算值） |
|---|---|---|---|
| `api.md` | `src/**` 文件总数 | **314** | **328** |
| `api.md` | `.ts` | **211** | **225** |
| `api.md` | `.tsx` / `.css` / `.html` / `.md` | 56 / 45 / 1 / 1 | 56 / 45 / 1 / 1（未变） |
| `css.md` | 源文件总数 | **313** | **327** |
| `css.md` | 其余 `.ts / .tsx / .html` | **268** | **282** |
| `css.md` | `.css` / `*.module.css` | 45 / 38 | 45 / 38（未变） |
| `css.md` | 口径拆分式 | 45 + 211 + 56 + 1 = **313** | 45 + 225 + 56 + 1 = **327** |
| `host.md` | `.ts / .tsx / .html` 文件数 | **268** | **282** |
| `host.md` | 拆分式 | `.ts` 211 / `.tsx` 56 / `.html` 1 = 268 | `.ts` **225** / `.tsx` 56 / `.html` 1 = **282** |

### 2.2 各类命中数

| 文档 | 项 | 改前 | 改后（复算值） |
|---|---|---|---|
| `api.md` | 命中总数 | 55 | **54** |
| `api.md` | 入口 polyfill（`entry-polyfill`） | 31 | 31（未变） |
| `api.md` | 基线内（`baseline`） | 23 | **22** |
| `api.md` | 真漏洞（`uncovered`） | 1 | 1（未变） |
| `css.md` | 命中总数 / 分布文件数 | 355 / 39 | 355 / 39（未变） |
| `css.md` | 已兜底 / 无风险 / 可接受降级 / 真实缺陷 / 假阳性（合计行） | 310 / 39 / 1 / 5 / 0 | 310 / 39 / 1 / 5 / 0（未变） |
| `host.md` | 命中总数 | 130 | **135** |
| `host.md` | 已有兜底 / 无风险 / 真实漏洞 / 需动态验证 | 73 / 43 / 5 / 9 | **72 / 49 / 5 / 9** |
| `host.md` | 风险 高 / 中 / 低 | 4 / 10 / 116 | 4 / 10 / **121** |

### 2.3 分项表行数（按 API / 按特性 / 按能力）

| 文档 | 表 | 改前行数 | 改后行数 | 说明 |
|---|---|---|---|---|
| `api.md` | §三 按 API 汇总 | 8 | 8 | 行数不变，`flatMap` 命中 16 → **15**（涉及文件仍 9）；其余 7 行计数/文件数与复算一致 |
| `css.md` | §1 逐特性统计 | 22（数据行） | 22 | 计数全部未变（嵌套 141 / flex gap 126 / `min()/max()` 21 / `inset` 16 / `:focus-visible` 13 / `@supports` 11 / `overscroll-behavior` 6 / `env()` 5 / `touch-action` 5 / `getComputedStyle` 3 / `backdrop-filter` 2 / `:where()/:is()` 1 / `scrollbar-gutter` 5 缺陷 / `:has()`、`@container`、`container-type` 0） |
| `host.md` | §各能力命中数 | 26 | 26 | 行数不变（26 个能力全覆盖），**计数按复算重写**：`Body.text/arrayBuffer` 18→**22**（兜底 10 / 无风险 12）、`localStorage` 16→**18**（15/3）、`AbortController` 15→**14**（14/0）；其余 23 行不变 |
| `behavior.md` | 盘点表 | 4 | 4 | 未改 |

### 2.4 明细表行数

| 文档 | 表 | 改前 | 改后 |
|---|---|---|---|
| `api.md` | §二 逐条命中 | 55 行（标题写「55 处」） | **54 行**（标题写「54 处」），135 个 `文件:行` 全部来自实跑命中清单 |
| `css.md` | §2.1–§2.8 明细 | 未动 | 未动（复算的 355 条命中行与文档已一致，第 6 条断言本来就绿） |
| `host.md` | §盘点表 | 130 行（且大量行号长期落后于代码） | **135 行，全部按实跑命中清单重生成**（见 §3） |

`api.md` 的具体重锚（同一清单内全部核对过）：

- `src/services/chat/history/toLocal.ts` 的 `flatMap` 4 处 → 3 处：`:77/:141/:214/:291` → `:116/:187/:268`
- `src/services/chat/db.ts`：`:48/:328` → `:63/:364`
- `src/services/chat/history/toArchive.ts`：`flatMap` `:61` → `:83`；`.at` `:258` → `:349`
- `src/services/chat/store.ts` 的 5 处 `Object.hasOwn`：`:152/:157/:244/:264/:504` → `:173/:178/:265/:285/:525`；`Promise.allSettled` `:1034` → `:1055`
- `src/services/chat/backup.ts` 的 `Object.hasOwn`：`:73` → `:158`

---

## 3. `host.md` 行号重生成的范围

上一版复核记录自己写着「§明细里的部分 `文件:行` 已落后于代码……本次不动」，这份欠账这次一次还清。

| 区块 | 改前 | 改后 |
|---|---|---|
| §盘点表（逐条 135 行） | 130 行，其中 1 行是手写描述而非 `文件:行`（`AppUpdateField.tsx` 的检查更新循环）、`collector.ts` 的 4 处仍指向 `:915/:975/:977/:1108` 等旧行 | **135 行，逐行 = `auditHostCapabilities().hits` 的 `file:line`**，无一例外；每行「假设内容」取自扫描器该命中的 `reason` |
| §真实漏洞与拆单 | `collector.ts:1108`（同族 `:975`、`:977`）、`collector.ts:915` | `collector.ts:1146`（同族 `:997`、`:999`）、`collector.ts:937`（配合 `:1093`） |
| §高危结论：依赖 fetch 是本尊 | `:835`、`:887-945`、`:846`、`:1037-1038`、`:1078`、`:1108`、`:1171-1241`、`:1385-1399`、`main.tsx:68` | `:857`、`:928-944`、`:903`、`:1046` / `:1060`、`:1093`、`:1146`、`:1208`、`:1437`、`main.tsx:75` |
| §高危结论 第 3 条（body 当流用的位置） | `client.ts:397-459`、`speech.ts:64-67`、`sse.ts:126-170`、`readAloud.ts:106`、`zipWriter.ts:86` | `client.ts:636-641`、`speech.ts:66-69`、`sse.ts:218`、`readAloud.ts:106`（未变）、`zipWriter.ts:142` |
| §需动态验证 | `appUpdate.ts:34`、`collector.ts:1459`、`fingerprint.ts`（无行号） | `appUpdate.ts:40`、`collector.ts:1509`、`fingerprint.ts:232` |
| §需动态验证 里的「0 命中」表述 | 「**全仓 `isPluginAvailable` 命中数为 0**」 | 「**全仓 `isPluginAvailable` 只有 2 处命中**（`capabilities.ts:218` / `:223`，同一个统一探测口）」——与文档自己下一节的 2 处命中不再自相矛盾 |
| §未覆盖的边界 第 7 条 | `src/index.html:17` 是注释里的 `Intl.DisplayNames` | `src/index.html:120`（实跑命中的就是这一行） |

**没动的东西（按约定）**：人的判断一律保留 —— 「#211 已修」「可接受降级」「判定规则不改，把口径写清楚比改宽规则重要」「判据是每处都有等价回退」这些结论原样在；`src/` 里 `scrollbar-gutter` 5 处仍记 `真实缺陷`（规则不认跨属性等价兜底），`Error 的 cause` 仍记 `uncovered`（字面量形状命中）。扫描器规则、`check-capabilities` 的 warn 级行为都未改。

---

## 4. `check-capabilities` 修复前后输出

该脚本读 `src/**` 与扫描器，**不读文档**，所以它的输出在本次修改前后逐字相同 —— 这正是「文档必须向复算看齐」的判定标准。修复前（`/tmp/cc0.log`，`exit 0`）：

```
扫描范围：src/** 共 328 个文件（.ts 225 / .tsx 56 / .css 45 / .html 1 / .md 1）
  类别 1 / 2 口径：全部 328 个（CSS、Markdown 对 API 判定整篇抹空）
  类别 3 口径：.ts/.tsx/.js/.mjs/.cjs/.jsx/.html 共 282 个（与 docs/capabilities/host.md 同源）
  类别 4 口径：docs/ui/209-behavior/*.json 的 3 份测量快照（宽度 360 / 390 / 412）

类别 1  JS 内置 API / 语言特性  命中 54   缺陷 1（uncovered 裸调用无兜底）      → docs/capabilities/api.md
类别 2  CSS 特性 / @supports    命中 355  缺陷 5（真实缺陷 5 + 探测假阳性 0）   → docs/capabilities/css.md
类别 3  平台与宿主能力          命中 135  缺陷 5（真实漏洞；另有需动态验证 9）  → docs/capabilities/host.md
类别 4  行为 / 布局假设         命中 4    缺陷 0（成立 4 / 不成立 0 / 未测 0）  → docs/capabilities/behavior.md

总命中 548（静态 544 + 行为 4 条假设结论）
各类缺陷数：api 1 / css 5 / host 5 / behavior 0 —— 合计 11
```

修复后（`/tmp/cc1.log`，`exit 0`）：**与上面逐字一致**（同样的 328 / 54 / 355 / 135 / 4、同样的 11 处缺陷清单、同样的 warn 级结论）。差别只在文档侧 —— 修复前那 6 条断言的红，逐条消掉。

---

## 5. 门禁表

| # | 命令 | exit | 证据 |
|---|---|---|---|
| 1 | `node --import ./tests/helpers/injected.mjs tests/unit/capabilities-docs-sync.test.mjs` | **0** | `# pass 12` / `# fail 0`；12 条 `ok` 逐条列出（`/tmp/c1.log`） |
| 2 | `node scripts/check-capabilities.mjs` | **0** | 见 §4（修正前后同文） |
| 3 | `npx tsc --noEmit` | **0** | 无输出（`/tmp/tsc.log`） |
| 4 | `npx oxlint src` | **0** | `Found 0 warnings and 0 errors. Finished in 67ms on 281 files with 100 rules` |
| 5 | `node scripts/check-architecture.mjs` | **0** | `/tmp/check-architecture.log` |
| 6 | `node scripts/check-test-layout.mjs --strict` | **0** | `/tmp/check-test-layout.log` |
| 7 | `node scripts/check-test-duplication.mjs` | **0** | `/tmp/check-test-duplication.log` |
| 8 | `node scripts/check-limits.mjs` | **0** | `/tmp/check-limits.log` |
| 9 | `node tests/run-layer.mjs unit` | **0** | 见下 |

`run-layer unit` 的 Total 行原文：

```
Total 251: PASS 251, FAIL 0, SKIP(env) 0, NODE-SKIP 4; elapsed 65538ms
```

（会话开始时读到的是 `Total 251: PASS 250, FAIL 1` —— 那 1 就是 `capabilities-docs-sync`。）

---

## 6. 方法留痕

- 数字**不是抄的**：写了一个临时脚本（放在 `C:/tmp`，不进仓库）直接 `import` 四个 `scripts/lib/*Audit.mjs`，按 `tests/unit/capabilities-docs-sync.test.mjs` 的口径（`src/**` 去 vendored；api/css 全量、host 只 `.ts/.tsx/.html`、behavior 读 3 份测量快照）跑一遍，把 `apiRows`（54）/ `hostRows`（135）/ `capRows`（26）三张表**由命中清单直接生成**再贴进文档，避免第三份手抄口径。
- 跑测试时输出一律 `> /tmp/*.log 2>&1` 重定向后读文件，**没有**把 stdout 接管道给 `grep`（这个环境的管道会打断批处理输出、造出假的「批内崩溃」）。
- 文档里每一处「人的判断」（已修 / 可接受降级 / 规则不改）一字未改；只钉了「数字是算出来的、行号是真的」。
- `behavior.md` 复算无变化（4 条假设全「成立」，`summary.falsified === 0`，正文里「没有一条假设被实测证伪」仍在），因此按写集约定不改。
