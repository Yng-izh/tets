# W14-04 报告：聊天富内容交互（代码块工具条 / 公式复制 / 表格 GFM / 附件三态 / 会话分支 / i18n 片段）

- 工作包：`W14-04`
- 分支：`wp/w14-04`（基线 `8d4de7ea`），工作区 `05-工作仓库/wt/w14-04`
- 证据等级：**L0**（纯 Node 单测 + 类型检查 + 静态门禁；**未**真机渲染、**未**测真实文件选择器与剪贴板）

---

## 1. 改动清单

### 新增

| 文件 | 作用 |
| --- | --- |
| `src/i18n/fragments/w14-04.ts` | 子项 F：`chat.` 前缀文案片段（`zh` / `en` 同键钉死 + `formatW14_04` 占位符替换） |
| `apps/mobile/src/presentation/chat/chatRichViewModel.ts` | **纯 ViewModel（无 React/RN/剪贴板/IO）**：A–E 五个子项的全部可测口径 |
| `apps/mobile/src/presentation/chat/RichMessageBody.tsx` | Markdown → RN 渲染接线（代码块 / 表格 / 行间公式 / 行内公式 / 段落列表引用） |
| `apps/mobile/src/presentation/chat/AttachmentTray.tsx` | 子项 D 接线：`expo-document-picker` 选文件 + 三态 + 渠道闸门 + 移除并发送 |
| `apps/mobile/src/presentation/chat/BranchFromHereDialog.tsx` | 子项 E 接线：「从这里分支」入口 + 确认弹层 + 创建后 `onCreated(newSessionId)` |
| `packages/ui-native/src/chat/chatToolIds.ts` | 本包自己的 testID 表（复用 `testId()` / `itemTestId()` 的形状契约） |
| `packages/ui-native/src/chat/CopyChip.tsx` | 小号文字按钮（复制 / 下载 / 开关），`accessibilityState.selected` 承载开关状态 |
| `packages/ui-native/src/chat/CodeBlockCard.tsx` | 代码块卡片 + 工具条（语言标签 / 行号 / 换行 / 复制 / 下载） |
| `packages/ui-native/src/chat/InlineMathText.tsx` | 行内公式（长按 / 轻点复制，**不打断行高**） |
| `packages/ui-native/src/chat/AttachmentChip.tsx` | 附件条目三态展示 |
| `packages/ui-native/src/chat/BranchFromHereSheet.tsx` | 分支确认弹层（复用共享 `Modal`） |
| `tests/unit/w14-04-chat-vm.test.mjs` | 19 条单测，覆盖验收清单要求的全部 ViewModel 口径 |
| `W14-04-REPORT.md` | 本文件 |

### 修改

| 文件 | 改动 |
| --- | --- |
| `packages/ui-native/src/chat/index.ts` | 追加导出上述 6 个组件 / 1 张 ID 表（纯追加，不改既有导出行） |

**未改**（禁改清单全部遵守）：`src/services/markdown/**`（只调用）、`src/features/**`、`src/infrastructure/**`、`src/i18n/index.ts`、`apps/mobile/src/shell/**`、`apps/mobile/app/_layout.tsx`、`docs/**`、`scripts/**`、`packages/ui-native/src/{theme,components,testIDs.ts}`。`package.json` / lock 未动。

---

## 2. 六个子项要点

### A. 代码块工具条

- 开关状态：`DEFAULT_CODE_TOOLBAR_STATE = { showLineNumbers: false, wrap: true }` —— **行号默认关、换行默认开**；`toggleCodeToolbar` 返回新对象（渲染层靠引用判断是否重排），且**只翻一个键**（开行号不会顺手把换行关掉）。
- 行号：一律走 `computeCodeLines`（1 起、末尾换行不多一行）。开行号 + 有视觉行时走 `numberVisualLines`：**软换行的续行 `no: null`**，渲染时行号列留空（`codeGutterId` 那个格子空着）而不是跳过 —— 留空才能让代码列对齐。
- 关掉换行时**忽略**传入的视觉行（否则开关等于没生效）：`wrap === false` → 按源码行渲染，`numberOfLines={1}`。
- 下载名：`代码片段` + `guessExtensionByLanguage(language)`，未知语言/未写语言回落 `.txt`。
- 复制：`copyText` **逐字等于源码原文**（含末尾换行），永不带行号列、不带语言标签。

### B. 公式复制

- 行内 + 行间共用 `collectMathBlocks` / `extractMathSource`，复制的是**原始 TeX**（`\frac{1}{2}` 这种逐字保留，不从渲染结果反推）。
- 行间：公式下方 `mathFooter` 里一个「复制」小入口（`CHAT_TOOL_IDS.mathCopy`）。
- 行内：`InlineMathText` = 无样式外层 `RNText`（保持同一行内流）+ 内层 `AppText`（字号行高全来自 token），`onPress` / `onLongPress` 都复制 —— **行高不变**。
- 未闭合 `$$`：`mathPresentationOf` 判成 `{ mode: 'plain-text', reason: 'unclosed' }`，按原文渲染 + 一句说明，**不给复制入口**（半截 TeX 不做「假复制」），不崩。

### C. 表格复制为 GFM

- `tableCopyPlan` 产出 `tableToGfm` 的 GFM 源码（含 `---:` 对齐标记、单元格竖线转义、列宽补齐），可直接粘回 Markdown。
- 展示用 `preview` 网格由 AST 直接取（不把 GFM 反过来解析）。
- 空表 `copyable === false` + `emptyNotice`：不给一个点了什么都不会发生的按钮。

### D. 文档附件交互

1. 三态：`parsing`（选完立刻插入）→ `parsed`（带 `{chars}` 字数）→ `failed`。等待期间禁用附件按钮，防连点同一份大文件。
2. 五类失败**各有独立 key**，映射 `ParserErrorCode` 五档：`encrypted` / `corrupt` / `unsupported` / `no-capability`（**PDF 走这条**）/ `too-large`（文案带实际上限，`25MB` 这种）。**不出现**笼统的「解析失败」；非解析器错误也不塞进这五类，改说「内部错误，可重试」。
3. 官方渠道：`showAttachButton = supportsDocumentAttachments(channel)` → `false` 时**根本不渲染**该按钮（不是 disabled、不是灰掉）。草稿里残留历史文档附件时 `showRemoveAndSend === true` + `removableIds`（只有 `document` 参与拦截，图片安全），按下走 `removeBlockedAttachments` 得到剩余草稿并发送。
4. 附件读不出来：`messageAttachmentView` 保证 `text` **逐字不变**，附件只影响自己那一行（`附件不可用`），另给带数量的提示条。

### E. 会话分支入口

- `branchConfirmView(session, atMessageId)` 的数字**只来自** `branchPointOf`：`kept` / `dropped` 不做第二次计算。
- 弹层显示「带入 N 条；**之后的 M 条不会带入**」；`dropped === 0` 时改说「全部带入」（不显示「之后的 0 条」这种别扭文案）。
- 锚点不在可见路径 → `confirmable: false`，只解释不给确认按钮（不降级成末条）。
- 创建：`BranchFromHereDialog` 调注入的 `createBranch`（装配层接 W13-05 `forkSession`）→ 成功 `onCreated(newSessionId)` 由路由跳转；失败**不关弹层**（否则用户以为点漏了），把原因追加到弹层文案。

### F. i18n 片段

- `src/i18n/fragments/w14-04.ts`：`w14_04Zh`（真源） + `w14_04En: Record<keyof typeof zh, string>`（**缺键即编译错误**）+ `w14_04Fragment` + `formatW14_04`（只认 `{name}`，`replaceAll` 精确替换，找不到的占位符原样保留）。
- 未改 `src/i18n/index.ts`（合并由该文件 owner 做）。

---

## 3. 验收逐条结果（全部真跑，命令与结论照抄）

| # | 命令 | 结果 |
| --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-04-chat-vm.test.mjs` | **PASS** —— `# tests 19 / # pass 19 / # fail 0`（389ms） |
| 2 | `node tests/run-layer.mjs unit` | **FAIL 1 / 322** —— `Total 322: PASS 321, FAIL 1, SKIP(env) 0, NODE-SKIP 4`。唯一红的是 `tests/unit/capabilities-docs-sync.test.mjs`，**由本包改动引起**，见下方「已知红」 |
| 3 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS**（exit 0，无输出；扫描 506 个 src 文件） |
| 4 | `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit` | **PASS**（exit 0） |
| 5 | `node node_modules/typescript/bin/tsc -p packages/ui-native/tsconfig.json --noEmit` | **PASS**（exit 0；首轮曾报 2 处 `tokens.color.surface` 不存在，改用 `bgElevated` 后清零） |
| 6 | `node scripts/check-architecture.mjs` | **PASS**（`规则 10 条；扫描 506 个 src 文件`，`allowlist 放行 0 处`） |
| 7 | `node scripts/check-module-boundaries.mjs` | **PASS**（`15 个 feature / 140 个文件，跨 feature 引用 3 处`，`D08 文档契约违规 0 条`） |

### 已知红（必须由别人接一手）

`node tests/run-layer.mjs unit` 的 1 条 FAIL：

```
tests/unit/capabilities-docs-sync.test.mjs
  not ok 2 - api.md 的扫描范围与统计表与实时复算一致
    + actual   (docs/capabilities/api.md)  592, 468, 58, 45, 1, 20
    - expected (实时复算)                  593, 469, 58, 45, 1, 20
```

- **原因**：本包新增了 `src/i18n/fragments/w14-04.ts`（`src` 下多 1 个 `.ts`），`docs/capabilities/api.md` 的快照未同步。
- **因果已实测确认**：把该片段临时移开再跑同一用例 → `# pass 12 / # fail 0`；移回即红。不是环境问题、不是既有红。
- **为什么本包不能修**：`docs/**` 在 W14-04 的禁改清单里。需要 docs owner 把 `api.md` 的「扫描范围」行按新数字 +1（总数 592→593、`.ts` 468→469；若 `API.filesScanned` 单列断言，也要同步）。

---

## 4. 未覆盖 / 未测（不冒充）

1. **未真机渲染**：`CodeBlockCard` / `InlineMathText` / `AttachmentChip` / `BranchFromHereSheet` 只过了 `tsc -p packages/ui-native`，没在 iOS/Android 上截图（390/360 两档都没拍）。行号列的宽度用 `MONO_CHAR_RATIO = 0.65` 估字符宽（RN 拿不到字体度量），**实际对齐未经真机确认**。
2. **「续行不编号」的真机路径**：ViewModel + 单测覆盖了 `no: null` 的数据口径，但 `RichMessageBody` 目前**不传** `visualLines`（RN 里要拿真实折行点得用 `onTextLayout`，属未做项）。所以真机上「行号开关」打开时按源码行编号，折行续行的 `no: null` 能力是**就绪但未接线**。
3. **未测真实文件选择器**：`expo-document-picker` 的 `getDocumentAsync` 只在类型层通过（`tsc -p apps/mobile`），没有真机点选；`parseDocument`（字节读取 + W13-04 解析器编排）是注入点，本包未实现、未测。
4. **未测真实剪贴板**：`onCopy` / `onDownloadCode` 都是注入回调。仓库当前**没有** `expo-clipboard` 依赖（`apps/mobile/package.json` 只有 `expo-document-picker` / `expo-file-system`），按铁律不许装包，因此「复制到系统剪贴板」与「下载落盘」都停在回调边界，**没有端到端验证**。
5. **未测路由跳转**：`onCreated(newSessionId)` 之后的 `router.push` 不在本包改动范围（`apps/mobile/app/**` 未动）。
6. **表格无横向滚动**：预览网格按 `flex: 1` 均分列宽，列多时会挤；未做横向滚动容器（列表内嵌套滚动有冲突风险，未验证）。
7. `AttachmentTray` 的附件 id 用组件内计数器（`att-draft-N`），未与 F08 附件表的真实 `att-…` id 打通（装配层接 `addAttachment` 时才成立）。
