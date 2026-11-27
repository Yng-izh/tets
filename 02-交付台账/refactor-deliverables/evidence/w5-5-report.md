# W5-5 报告：T4 集成测试查出的 G8 / G9 收口

- **WP**：W5-5（T4 报告 §3 的 G8「fake 仓库未抽到 helpers / 未声明 capabilities」+ G9「`IDB_KNOWN_DEFECTS` 没有新增即红保护」）
- **分支**：`wp/w5-5`（基于 `integration/p3` @ **`1d28ec0d`**）
- **工作树**：`05-工作仓库/wt/w55`（`node_modules` 为指向主仓库的 junction）
- **执行机**：Windows 11 + Node **v22.23.2**
- **状态**：**DONE_PENDING_REVIEW**（不自签 PASS）
- **写集**：只改测试与测试助手，**`src/` 零改动**（唯一一次 `src/` 接触是 G9 反向自证的临时注入，已 `git checkout` 还原，见 §4）
- 全程**没有** `pnpm install` / `npm install` / `git push`

---

## 0. 结论速览

| 项 | 结果 |
|---|---|
| **G8** | **已闭**：`makeFakeRepo` 抽到 `tests/helpers/fake-repository.mjs`；能力声明（含 `summaryOrder: 'unspecified'`）从测试文件搬到 helper 并导出，其它 WP 可直接 import |
| **G9** | **已闭**：合同套件新增「登记守护」——`IDB_KNOWN_DEFECTS` 每一个 id 都必须有同名 `KD-*` 用例，否则红；反向自证（临时塞 `KD-FAKE-PROBE`）实测 **exit 1、恰好那一条红**；W4-D 遗留的 `FIXED_DEFECTS` 过滤已删 |
| `p3a-fake-repository-contract` 用例数 | 33 → **33**（未减） |
| `p3a-idb-repository-contract` 用例数 | 27 → **28**（未减，+1 = 新增登记守护） |
| `t4-repository-parity` | **4/4 绿**（未动该文件） |
| 7 条门禁 | 全部 **exit 0**（见 §5 门禁表） |

---

## 1. G8：内存 fake 抽到 helpers（附抽取前后对比）

### 1.1 改了什么

**新建** `tests/helpers/fake-repository.mjs`（108 行），导出四个符号：

| 导出 | 作用 | 为什么必须存在 |
|---|---|---|
| `makeFakeRepo(fault)` | 内存实现本体（`sessions`/`files` 两个 Map，结构化克隆存取），`fault` 注入一种故意的错误 | T4 报告要求的「其它 WP 可复用」；原先是本文件 `export` 在 `*.test.mjs` 里，`import` 会把 33 条用例连带注册，等于不可用（`t4-repository-parity` 只能自己再抄一份，G6 的接线缺口） |
| `FAKE_SUMMARY_ORDER` | 即 `{ summaryOrder: 'unspecified' }` | G8 明确要求的**顺序口径声明**：内存 fake 是 Map 插入序 = 不作保证，与 IDB 的 `id-asc` 不同 |
| `FAKE_CAPABILITIES` | `{ transactions: true, revision: false, writeConflict: 'last-write-wins', ...FAKE_SUMMARY_ORDER }` | G8 明确要求的**capabilities 声明**（原 fake 完全没有声明，字段集合必须与合同套件 `CAP_KEYS` 一致，否则 `runCase` 直接判红） |
| `FAKE_KNOWN_DEFECTS` | `['KD-FILE-ORPHAN-ON-REPLACE']` | 这个内存实现**确实**「整会话替换后不清理旧附件」——缺陷属于 fake 自己，不是套件的一部分；抽出去后这条事实也该跟着 fake 走 |
| `makeFakeBackend(fault, { caps, knownDefects })` | 合同套件要的 `makeRepo()` 工厂（原先测试内的 `makeFake`） | 让复用方一行接线：`runRepositoryContract('X', makeFakeBackend(undefined))` |

关键语义**逐字保留**（不动行为，只搬家）：`alias / drop-fields / truncate / fat-summary / empty-object /
non-atomic / fixed / pin-undefined-key / leak-files` 九种 fault 的判断位置与顺序全部照抄，
包括 `saveSession` 里「先 `staged` 再整体写」的原子性顺序（`SAVE-ATOMIC` 负控靠它）。

新增一处**必要的小改**（不是行为变更）：`makeFakeBackend` 的入参从三个位置参数改成
`(fault, { caps, knownDefects })`。原先 `knownDefects` 的默认值是 `[]`，**保持** `[]`——
因为 `makeFakeBackend('fixed')` 语义是「缺陷已修的 fake」，若默认就登记 KD，那条 `KD-*` 用例会
断言「缺陷仍在」而变红（`KD-FILE-ORPHAN-ON-REPLACE` 用例断言 `exists(f1) === kd.has(KD)`）。
默认 `[]` 是对的原口径，现在由调用点显式传 `FAKE_KNOWN_DEFECTS`，读起来比以前清楚。

### 1.2 抽取前后文件对比

| 文件 | 改前 | 改后 | 说明 |
|---|---|---|---|
| `tests/helpers/fake-repository.mjs` | 不存在 | **108 行**（新建） | fake 本体（~88 行，从测试搬运）+ 三个常量 + 工厂 + 文件头口径说明 |
| `tests/unit/p3a-fake-repository-contract.test.mjs` | 125 行 | **59 行** | numstat **+16 / −82**：删掉 `clone`/`fileIdsOf`/`summaryOf`/`makeFakeRepo`/`fakeCaps`/`makeFake` 六块，改成 2 行 import + 7 条用例改用 `makeFakeBackend(...)` |
| `tests/unit/p3a-idb-repository-contract.test.mjs` | 57 行 | **81 行** | numstat **+28 / −4**：见 §2（删 `FIXED_DEFECTS` 过滤 + 加登记守护 + 头部注释） |
| `tests/domain-map.json` | — | **未改** | **不需要 +1 行**：`src/services/chat/storage/**` 早已映射到 `tests/unit/p3a-*.test.mjs`（第 181 行），本次只新增了 `tests/helpers/*`，而 domain-map 只登记「改动路径 → `.test.mjs`」，helper 不是用例文件（`scripts/test-affected.mjs` / `test-report.mjs` 都不校验 helper 是否被映射） |

`git diff --cached --stat -- tests`（提交前）：

```
 tests/helpers/fake-repository.mjs                | 108 ++++++++++++++++++++++++++++
 tests/unit/p3a-fake-repository-contract.test.mjs |  98 ++++---------------------
 tests/unit/p3a-idb-repository-contract.test.mjs  |  32 +++++++++++-
 3 files changed, 152 insertions(+), 86 deletions(-)
```

numstat（逐文件增删：`+新增 / −删除`）：

```
108   0    tests/helpers/fake-repository.mjs
 16  82    tests/unit/p3a-fake-repository-contract.test.mjs
 28   4    tests/unit/p3a-idb-repository-contract.test.mjs
```

改后测试文件只剩「注册合同套件 + 7 条负控/门控用例」，没有任何实现细节：

```js
import { FAKE_CAPABILITIES, FAKE_KNOWN_DEFECTS, makeFakeBackend } from '../helpers/fake-repository.mjs'
import { evaluateRepositoryContract, runRepositoryContract } from '../helpers/repository-contract.mjs'

// 内存 fake 与 IDB 一样“整会话替换后不清理旧附件”，所以也登记同一个已知缺陷；缺陷不是套件的一部分。
runRepositoryContract('Fake(memory)', makeFakeBackend(undefined, { knownDefects: FAKE_KNOWN_DEFECTS }), { test })
```

### 1.3 顺带说明（不在本 WP 写集，未动）

`tests/unit/t4-repository-parity.test.mjs` 第 27–30 行仍带一份**自己抄的** `makeFakeRepo`，注释里写着
「P3-a 的 makeFakeRepo 定义在 `*.test.mjs` 里，import 它会把那 33 条合同用例连带注册进本文件，且它没有导出到
helpers —— 见报告的接线缺口 G6」。G8 抽出去之后**这个理由已经失效**（现在 import helper 不会注册任何用例），
但该文件在 W5-5 的「不得改」清单里，所以本次**没有接线**。留给后续 WP 一条：把 t4 的
`makeFakeRepo` 删掉，改 `import { makeFakeRepo } from '../helpers/fake-repository.mjs'`
（它的 `dropFields` 负控参数与 fake 的 `fault` 口径不同，接线时需要一小段适配）。

---

## 2. G9：`IDB_KNOWN_DEFECTS` 新增即红

### 2.1 删掉 W4-D 的 `FIXED_DEFECTS` 过滤

改前（`p3a-idb-repository-contract.test.mjs`）：

```js
/** 已修复的缺陷：`src/services/chat/storage/capabilities.ts` 的 IDB_KNOWN_DEFECTS 里还留着登记（该文件不在 W4-D 写集），这里过滤掉。 */
const FIXED_DEFECTS = ['KD-FILE-ORPHAN-ON-REPLACE']
const knownDefects = () => [...storage.IDB_KNOWN_DEFECTS].filter((id) => !FIXED_DEFECTS.includes(id))
```

改后：

```js
/**
 * 直接照抄登记，**不做任何过滤**（T4 G9）：W4-D 遗留的 `FIXED_DEFECTS` 过滤已删——登记表已空，
 * 过滤没有意义，留着反而会把将来新增的登记悄悄吃掉，让「新增即红」失效。
 */
const knownDefects = () => [...storage.IDB_KNOWN_DEFECTS]
```

为什么必须删：`src/services/chat/storage/capabilities.ts` 的 `IDB_KNOWN_DEFECTS` 现在是 `[]`，
过滤是空操作；但它是一条**白名单后门** —— 将来有人把 id 加回登记表，只要恰好等于
`KD-FILE-ORPHAN-ON-REPLACE` 就被静默吃掉，用例照旧全绿，缺陷重新变回「靠人记」。
（`FIXED_DEFECTS` 当初存在的原因是 W4-D 的写集不含 `capabilities.ts`，现在那个前提也没了。）

### 2.2 新增登记守护（+1 条用例）

```js
/** 合同套件里现有的用例 id（G9 守护要拿它和登记表逐条对）。 */
const CONTRACT_CASE_IDS = new Set(CONTRACT_CASES.map((c) => c.id))

test('登记守护 G9：IDB_KNOWN_DEFECTS 的每个 id 都有同名 KD-* 合同用例（新增即红）', () => {
  const registered = knownDefects()
  const missing = registered.filter((id) => !CONTRACT_CASE_IDS.has(id))
  assert.deepEqual(missing, [], `IDB_KNOWN_DEFECTS 登记了却没有同名 KD-* 合同用例：${missing.join(', ')} ……`)
  for (const id of registered) {
    assert.match(String(id), /^KD-/, `已知缺陷编号必须是 KD-* 形状：${String(id)}`)
  }
})
```

两条断言各挡一种失效：

1. **登记了却没有用例** → 缺陷永远不被断言（既不会红也不会绿），合同套件看着全绿却漏掉它。`missing` 非空即红。
2. **id 形状不是 `KD-*`** → 用例命名约定（`KD-<缺陷名>`，断言「现状 = 缺陷仍在」）失效，将来人肉搜不到。

为什么这条断言放在 `tests/unit/p3a-idb-repository-contract.test.mjs` 而不是共享 helper：
`tests/helpers/repository-contract.mjs` **不在 W5-5 写集**（它也不该知道具体后端的能力表），
而「登记表 ↔ 用例 id」的对应关系只有 IDB 这一侧有；依赖 `CONTRACT_CASES`（上一版已从 helper 导出）
就够逐条对齐了。

### 2.3 当前空集通过 ≠ 没在守

任务书已经点名：`IDB_KNOWN_DEFECTS` 现在是**空数组**（`KD-FILE-ORPHAN-ON-REPLACE` 已由 W4-D 修好并删了登记），
所以「逐个要求同 id 用例存在」在今天的状态下是**空集通过**——一条永远成立的断言等于没断言。
因此必须另做一次**反向自证**（§4）：临时往登记表塞一个假 id，看它是否真的红。

---

## 3. 用例数对照（改前 / 改后）

| 文件 | 改前 | 改后 | 增减 |
|---|---|---|---|
| `p3a-fake-repository-contract.test.mjs` | **33**（26 合同 + 7 本地） | **33**（26 合同 + 7 本地） | **±0**（抽取不改用例数，只搬家） |
| `p3a-idb-repository-contract.test.mjs` | **27**（26 合同 + 1 条 KD 反向） | **28**（26 合同 + 1 条 KD 反向 + 1 条登记守护） | **+1** |
| `t4-repository-parity.test.mjs`（未改） | 4 | 4 | ±0 |

原始汇总（改后，`node --import ./tests/helpers/injected.mjs <file>`）：

```
# p3a-fake-repository-contract.test.mjs
1..33
# tests 33
# suites 0
# pass 33
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

```
# p3a-idb-repository-contract.test.mjs
ok 27 - 登记守护 G9：IDB_KNOWN_DEFECTS 的每个 id 都有同名 KD-* 合同用例（新增即红）
ok 28 - KD 反向：KD-FILE-ORPHAN-ON-REPLACE 已修复 —— 即使在 knownDefects 里不登记，IDB 也必须通过（缺陷不再存在）
1..28
# tests 28
# suites 0
# pass 28
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

```
# t4-repository-parity.test.mjs
ok 1 - 链路2-a 富会话（多分支树 + 附件引用 + 状态字段）：fake 与 IDB 的 load 结果深相等且等于原值
ok 2 - 链路2-b 独立跑一遍 P3-a 合同用例表，确认合同口径在本 worktree 上与两后端一致
ok 3 - 链路2-c 附件：两个后端都可按 id 取回同一份字节（共用引用不重复保存）
ok 4 - 负控：丢字段的 fake 必须让「深相等」变红（证明该断言有鉴别力）
# tests 4  # pass 4  # fail 0
```

改前基线（同一命令，干净树）：`p3a-fake` **33/33 pass**、`p3a-idb` **27/27 pass**、`t4` **4/4 pass**。

---

## 4. G9 反向自证：塞假 id 必须红（原始输出 + 还原证明）

### 4.1 注入（临时，`src/` 唯一一次接触）

```js
// src/services/chat/storage/capabilities.ts 第 34 行，临时改成：
export const IDB_KNOWN_DEFECTS: readonly KnownDefectId[] = ['KD-FAKE-PROBE' as unknown as KnownDefectId]
```

（`as unknown as` 只是为了让 `KnownDefectId = never` 的单点实验不触发类型噪音；整个注入 30 秒内被 `git checkout` 撤销，
最终提交里 `src/` 零改动。`--experimental-transform-types` 运行时只剥类型，不看类型对错。）

### 4.2 实测输出（**退出码 1**，恰好那一条红，其余 27 条照旧绿）

```
$ node --import ./tests/helpers/injected.mjs tests/unit/p3a-idb-repository-contract.test.mjs
EXIT=1

not ok 27 - 登记守护 G9：IDB_KNOWN_DEFECTS 的每个 id 都有同名 KD-* 合同用例（新增即红）
  ---
  duration_ms: 1.0737
  type: 'test'
  location: '.../tests/unit/p3a-idb-repository-contract.test.mjs:61:1'
  failureType: 'testCodeFailure'
  error: |-
    IDB_KNOWN_DEFECTS 登记了却没有同名 KD-* 合同用例：KD-FAKE-PROBE —— 缺陷登记必须能被用例断言，否则等于没测；要么补用例，要么删登记
    + actual - expected

    + [
    +   'KD-FAKE-PROBE'
    + ]
    - []

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  operator: 'deepStrictEqual'

# tests 28
# pass 27
# fail 1
```

要点：红的是**守卫本身**，26 条合同用例 + 1 条 KD 反向仍是 `pass`——说明这条断言只在「登记了没用例」时触发，
不会误伤真实合同口径；`# fail 1` + `EXIT=1` 就是「新增即红」的证据。

### 4.3 还原证明

```
$ git checkout -- src/services/chat/storage/capabilities.ts
$ git status --porcelain -- src/
                                    ← 输出为空
$ grep -n "IDB_KNOWN_DEFECTS: readonly" src/services/chat/storage/capabilities.ts
34:export const IDB_KNOWN_DEFECTS: readonly KnownDefectId[] = []
$ git diff HEAD -- src/services/chat/storage/capabilities.ts | wc -l
0                                   ← 与基线逐字一致
```

还原后重跑（顺序：自动恢复 → 三条用例文件 → 门禁）：

```
p3a-fake-repository-contract  EXIT=0  # tests 33  # pass 33  # fail 0
p3a-idb-repository-contract   EXIT=0  # tests 28  # pass 28  # fail 0   ← 空集通过，守卫无假红
t4-repository-parity          EXIT=0  # tests 4   # pass 4   # fail 0
```

---

## 5. 门禁表（本 worktree 实跑，退出码原样）

| # | 命令 | 退出码 | 关键输出 |
|---|---|---|---|
| 1 | `node --import ./tests/helpers/injected.mjs tests/unit/p3a-fake-repository-contract.test.mjs` | **0** | `# tests 33 / # pass 33 / # fail 0` |
| 2 | `node --import ./tests/helpers/injected.mjs tests/unit/p3a-idb-repository-contract.test.mjs` | **0** | `# tests 28 / # pass 28 / # fail 0` |
| 3 | `node --import ./tests/helpers/injected.mjs tests/unit/t4-repository-parity.test.mjs` | **0** | `# tests 4 / # pass 4 / # fail 0` |
| 4 | `npx tsc --noEmit` | **0** | 无诊断（`src/` 未改，测试文件不在 tsc 范围） |
| 5 | `npx oxlint src` | **0** | `Found 0 warnings and 0 errors.`（278 files / 100 rules） |
| 6 | `node scripts/check-test-layout.mjs --strict` | **0** | `孤儿 0（新 0）/ 命名违规 0（新 0）/ 落位违规 0 / fixture 散放 0 / 基线豁免 0 / 失真条目 0`；`check:test-layout OK`（322 个用例文件，新 helper 在 `tests/helpers/` 内，被 `walkTests` 跳过） |
| 7 | `node scripts/check-test-duplication.mjs` | **0** | `逐字重复 0 组（其中跨层 0）/ 关键词跨层 5 / 标题跨层 0 / 白名单放行 0 / 基线豁免 3`；`check:test-duplication OK` |
| 8 | `node scripts/check-architecture.mjs` | **0** | `check:architecture PASS`（10 条规则，260 个 src 文件） |

**已知红项**：`tests/unit/capabilities-docs-sync.test.mjs`（任务书点名，不算本次失败；本 WP 也没碰它）。
除此之外本 WP 相关范围内**没有其它红**。

> 抽取是否让重复检测变好：helper 里的 fake 与 `t4-repository-parity` 里那份自抄实现仍然「同语义两处」，
> 但 `check-test-duplication` 的 R1 只扫 `tests/{unit,integration,regression,e2e,device}` 下的 `*.test.mjs`
> （不扫 `tests/helpers/`），而且两份实现的行数/形状本就不同 —— 实测仍是 `逐字重复 0 组`、基线豁免 3 组（与改前一致）。

---

## 6. 未做 / 风险 / 交给后续

1. **t4 的 fake 未接线**（§1.3）：该文件在「不得改」清单里，G8 只要求把 fake 抽出去并可供复用；
   真正的「一处实现两处用」要等 t4 那边改 import，附带 `dropFields` → `fault` 的适配。
2. **G9 只守「登记表 → 用例」这一个方向**。反方向（套件里有 `KD-*` 用例、但后端已不再登记它）由合同用例自己守：
   `KD-*` 用例断言 `exists(f1) === kd.has(KD)`，不登记而缺陷仍在时它自己就红。两个方向合起来才是完整的，
   本次没有额外交给 G9 是因为那已经是既有机制。
3. **`KnownDefectId = never`**：`IDB_KNOWN_DEFECTS` 一旦真的要新增登记，必须先把这个类型改宽（`src/` 侧改动），
   否则 tsc 会拦。这是**有意**的：登记一个缺陷本身就是 `src/` 决策，不该由测试单方面塞进去。
   §4 的自证因此用 `as unknown as` 绕过——那是实验，不是可以进主干的写法。
4. `IDB_KNOWN_DEFECTS` 为空 → 登记守护当前是**空集通过**；它的守护力由 §4 的反向自证证明，
   而不是由「今天绿着」证明。这条要写进 review 关注点。
