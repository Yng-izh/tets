# W13-08 工作报告：代码块行号 / 公式源码 / 表格复制为 GFM

- 工作包：W13-08（上游 #486 / #821 的**纯逻辑**部分，不写 UI）
- 分支：`wp/w13-08` ｜ 基线：`bd08757e`
- 依赖：**没有执行任何** `pnpm install` / `npm install`，`package.json` / `pnpm-lock.yaml` 全程 `git diff` 为空。
  `node_modules` 是指向 `wt/lead/node_modules` 的目录 junction（`wt/lead/node_modules` 本身指向
  `05-工作仓库/deepseekapp/node_modules`），与 `w12-05` / `w13-01`~`w13-04` 的做法一致（本机无符号链接权限，
  用 `New-Item -ItemType Junction` 而不是 `ln -s`）。前置校验
  `node -e "require('mdast-util-from-markdown');require('mdast-util-gfm');require('prismjs')"` → `ok`。

## 1. 结论（一句话）

三个子项的纯逻辑全部落地并有 24 条单测（含往返一致性与负向对照）全绿；`tsc --noEmit` 与 `check:architecture` 通过；
`node tests/run-layer.mjs unit` **305 个文件中 304 绿、1 红** —— 唯一红的是 `capabilities-docs-sync`，
原因是本包新增 4 个 `src` 文件后 `docs/**` 的盘点数字过期，而 `docs/**` 属本包禁区，只能留给集成阶段重新生成。

## 2. 改动清单

| 文件 | 类型 | 内容 |
| --- | --- | --- |
| `src/services/markdown/codeLines.ts` | 新增 | 子项 A：`computeCodeLines` / `numberVisualLines` / `guessExtensionByLanguage` |
| `src/services/markdown/mathCompat.ts` | 新增 | 子项 B：`normalizeMathNode` / `isMathNode`（公式节点形态归一） |
| `src/services/markdown/mathSource.ts` | 新增 | 子项 B：`extractMathSource` / `collectMathBlocks`（原始 TeX 提取） |
| `src/services/markdown/toGfm.ts` | 新增 | 子项 C：`tableToGfm`（表格 → 可粘回的 GFM 源码） |
| `tests/unit/w13-08-code-lines.test.mjs` | 新增 | 子项 A 的 6 条单测 |
| `tests/unit/w13-08-math-source.test.mjs` | 新增 | 子项 B 的 10 条单测 |
| `tests/unit/w13-08-table-gfm.test.mjs` | 新增 | 子项 C 的 8 条单测 |
| `W13-08-REPORT.md` | 新增 | 本报告 |

没有改动任何既有文件（`git diff` 为空）；`docs/**`、`apps/mobile/**`、`packages/**`、`src/i18n/**`、
`config/**`、`scripts/**`、`src/features|infrastructure|app|components` 全部未触碰。
`run-layer` 会写 `tests/flaky-registry.json`，已 `git checkout --` 还原，未纳入提交。

## 3. 三个子项要点

### 子项 A：代码块行号（`codeLines.ts`）

- **行数口径写死并测到**（文件头有表）：`''` → 0 行；`'a\n'` → 1 行；`'a\nb\n'` → 2 行（**末尾换行不产生多余空行**）；
  `'a\nb\n\n'` → 3 行（作者手写的空行保留，只吃掉末尾那一个终结符）；`'\n'` → 1 行。
- **三种换行** `\r\n` / `\r` / `\n` 等价；`\r` 不出现在任何一行的 `text` 里（否则 RN `<Text>` 里会多一个不可见回车）。
  真解析确认 mdast 原样保留 CRLF / CR，所以这三条是拿真 `code` 节点测的，不是自造输入。
- **「折行不算新的一行」落在 `numberVisualLines`**：同一条源码行折出来的续行 `no` 为 `null`（留空、不重复编号），
  行号只在源码行的第一个视觉行上出现 —— 渲染层拿 `null` 画等宽空档即可，Web 与 RN 不会各写一份口径。
- **`guessExtensionByLanguage`**：只取 info string 第一个词、大小写不敏感、前导点忽略，覆盖约 90 个常见语言/别名；
  认不出来一律 `.txt`（**不猜** —— 猜错的扩展名会让人双击用错程序打开）。
- 行号/换行的两个开关**默认值（行号关、换行开）是 UI 状态**，不在本包（见 §5）。

### 子项 B：公式源码提取（`mathCompat.ts` / `mathSource.ts`）

- `extractMathSource(node)` → 原始 TeX；`collectMathBlocks(ast, source?)` → `[{ kind, source, index, closed }]`，
  行内行间共用同一个 `index` 计数器（文档顺序，0 起）。
- **`source` 逐字**：不转义、不加反斜杠、不折叠空白。实测 `\alpha 中文`、`\sum_{i=1}^{n} 中文 \times 2` 逐字相等。
- **trim 只有一处，且不是本层做的**（已测到并写进注释）：`micromark-extension-llm-math` 切**行内**定界符时
  已经吃掉首尾空白（`$ x + 1 $` → `'x + 1'`）；**行间不 trim**（`$$\n  x^2  \n$$` → `'  x^2  '`，缩进是排版信息）。
  本层不再二次 trim。
- **形态归一**：`inlineMath` → inline、`math` / `mathBlock`（窄契约）→ block、`inlineCode` 值形如 `$x$` / `$$x$$`
  → 剥掉定界符后归一到 inline / block（没装公式扩展的解析器就是这个形状）；
  普通行内代码、纯 `text` 节点、未知 `type`、缺 `value`、非对象 → **`null`，不猜**（否则正文里的 `$5` 会被当公式）。
- **未闭合不崩**：`$$\nx + 1\n` 照常产出 `block` 记录且 `closed: false`（mdast 对未闭合/已闭合给的是同一种节点，
  只能回原文看收尾定界符，`trimEnd` 处理 `$$   ` 这种行尾空白）；行内 `$x + 1` 压根不成节点（`collect` 返回 `[]`），
  天然不崩。不传原文时 `closed` 一律 `true` —— 无从判断就不凭空报未闭合。

### 子项 C：表格复制为 GFM（`toGfm.ts`）

- 对齐映射：`left → :---`、`right → ---:`、`center → :---:`、`null → ---`（`null` **不**默认成左对齐）。
- 单元格内 `|` → `\|`（含代码段里的竖线：GFM 要求如此，不转义整块会退化成段落，已测到）。
- 单元格内换行 → **`<br>`**（写死，不选空格；空格会把两句话粘成一个词）。粘回去时它是 `html` 节点，
  视觉等价、节点不等价，报告里说清楚。
- 行长度不齐：列数 = `max(align.length, 各行单元格数)`，缺的补空、多的保留，产出仍是合法 GFM；
  **只有表头** → 表头 + 分隔行；**一列都没有** → `''`（没有可复制内容，硬造 `|  |` 只会粘出一张假表）；
  有 `align` 无行 → 按列数产出空表头的合法表格；非对象入参不抛错、给 `''`。
- 文本节点的反斜杠先加倍再转义竖线（否则 `C:\Users` 拼出的 `\\|` 会被读成「转义反斜杠 + 列分隔符」，表格当场切错列）。
- 兼容两种节点：mdast `table`（`children`）与 `astContract.ts` 的 `MdTable`（`head` + `rows`）。

## 4. 验收结果（逐条真跑）

| # | 命令 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-08-code-lines.test.mjs` | **PASS** | `# tests 6 / pass 6 / fail 0` |
| 2 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-08-math-source.test.mjs` | **PASS** | `# tests 10 / pass 10 / fail 0` |
| 3 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-08-table-gfm.test.mjs` | **PASS** | `# tests 8 / pass 8 / fail 0` |
| 4 | `node tests/run-layer.mjs unit` | **FAIL（1 个文件红，与本包改动有关，但修它要动 `docs/**`）** | `Total 305: PASS 304, FAIL 1, NODE-SKIP 4`；本包三个文件在层内也是绿：`<< PASS tests/unit/w13-08-code-lines.test.mjs (6 用例)` / `math-source (10)` / `table-gfm (8)` |
| 5 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS** | 无输出、exit 0 |
| 6 | `node scripts/check-architecture.mjs` | **PASS** | `check:architecture 规则 10 条；扫描 469 个 src 文件` → `check:architecture PASS` |

### 4.1 关于第 4 条的那一个红（必须说清楚，不能算成存量）

`tests/unit/capabilities-docs-sync.test.mjs`：12 个子用例 **7 pass / 5 fail**，失败的是
`api.md` 的扫描范围、`api.md` 的按 API 分项（`Object.hasOwn`）、`api.md` 的逐条命中、
`css.md` 的扫描范围与命中总数、`host.md` 的扫描范围与风险分布。

数字（文档记录的 vs 实时复算的）：

- 扫描文件总数：文档 **552** / 实时 **556** —— 差的正是本包新增的 4 个 `src/*.ts`；
- `Object.hasOwn` 命中：文档 **19** / 实时 **20** —— 差的是 `codeLines.ts` 里那一次（`Object.hasOwn(extensions, first)`）；
- 逐条命中处数：文档 **66** / 实时 **69** —— 差的是新文件里被盘点的新 API 用法。

也就是说：**这个红是本包引入的**（新增 `src` 文件，文档的盘点数字必然过期），不是基线存量。
修它要改 `docs/**`（`docs/.../api.md` / `css.md` / `host.md` 的扫描范围与命中表），而本包铁律明确禁止改 `docs/**`
—— 所以我**没有**动它，也没有为了「让门禁变绿」去扭曲实现（比如弃用 `Object.hasOwn` 改成手写判断）：
那只够把命中数拉回一位，文件数仍然对不上，门禁照样红，且会把代码写差。
正确的收口是集成阶段按 `tests/unit/capabilities-docs-sync.test.mjs` 的口径重新生成这几份盘点文档。

除这一个文件外，`run-layer unit` 的其余 304 个文件全绿（含本包三个新文件）。

## 5. 未覆盖项 / 移交后续

1. **未接 RN 渲染层**：本包只产出纯逻辑（行列表、公式源码、GFM 字符串），没有接 `apps/mobile/**` 的
   `Text` / `View` 渲染树，也没有做 RN 侧的折行测量（`numberVisualLines` 的入参「视觉行」需要渲染层给出）。
2. **未做 UI 开关**：代码块标题栏的「行号 / 换行」两个按钮、公式的「复制」按钮、表格的「复制为 GFM」按钮
   都没做（本包不含 UI）。上游口径里**行号默认关、换行默认开**属于这两个开关的初始状态，留给 UI 工作包；
   本包只保证「打开行号后按源码行编号、折行不另起号」这条逻辑成立。
3. **未接剪贴板**：`collectMathBlocks` / `tableToGfm` 只返回字符串，剪贴板 API 与 Web/RN 分支留给 UI 包。
4. **未做 i18n**：按任务书要求，界面文案（「复制」「行号」「未闭合公式」等）留到后续 UI 工作包统一加。
5. **`docs/**` 盘点文档过期**（见 §4.1）：需在集成阶段重新生成 `api.md` / `css.md` / `host.md`。
6. 边界未测（本次未要求，且缺真机/渲染层才能定性）：超长行在 390 / 360 宽度下的真实折行位置；
   KaTeX 渲染失败时的降级（属既有 `katex.ts` 口径，未在本次范围内改动）。
