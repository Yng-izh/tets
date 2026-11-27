# 类型收口报告（W11-09 专项 · type-single-copy）

提交：`e651c774 类型收口：react-native 双 peer 变体归一到单份类型`
改动面（4 个 path，+40 / −84）：

| 文件 | 性质 |
| --- | --- |
| `apps/mobile/src/presentation/chat/flash-list.d.ts` | **删除**（手写 `declare module '@shopify/flash-list'`） |
| `apps/mobile/src/presentation/chat/ChatComposer.tsx` | 手抄的 props 面换成官方类型 + 两个组合事件 |
| `apps/mobile/src/presentation/chat/ChatWorkbench.tsx` | `FlashListHandle` → `FlashListRef<T>`；MVICP 用真类型 |
| `apps/mobile/tsconfig.json` | 只加注释（记清 6 条 paths 为什么承重），paths 内容未改 |

工作树里别人的东西（`apps/mobile/app/settings/*` 的暂存删除、`src/shell/*` 与 `List.tsx`、`tests/flaky-registry.json`）
**没有进这次提交**；其中 `List.tsx` / `shell/*` 的"改动"经 `git diff --ignore-cr-at-eol` 核实是纯 CRLF 翻页、内容零变化。

---

## ① 两份 RN 类型是怎么进来的（trace 证据）

先把物理现场摆清楚。本 worktree 的 `node_modules` 是一根**符号链接**，指向共享树：

```
$ ls -ld node_modules
node_modules -> C:\Users\gzb\jingluo-rebuild\05-工作仓库\deepseekapp\node_modules
```

共享树里 RN 0.88.1 确实存在**两份 peer 变体**（pnpm 按 importer 的 peer 组合各装一份）：

```
node_modules/.pnpm/react-native@0.88.1_@babel+_0f9a0a26717729df1e68b3c72f0fb1cb/node_modules/{react -> react@19.3.0, react-native}
node_modules/.pnpm/react-native@0.88.1_@babel+_9c09dd0ea95008d2147a41f79e147c0c/node_modules/{react -> react@18.3.1, react-native}
```

`apps/mobile/node_modules/react-native` 指向 **19.3.0** 那一份；根树没有 `react-native`（只有 `react@18.3.1` / `@types/react@18.3.31`）。

**但"两份都进了 `tsc -p apps/mobile` 这个 program"这条前提，在现在的配置下不成立。** 逐条数集：

```
$ node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit --traceResolution > /tmp/trace-mobile.log 2>&1
$ grep -o "Module name 'react-native' was successfully resolved to '[^']*'" /tmp/trace-mobile.log | sort -u
Module name 'react-native' was successfully resolved to '.../deepseekapp/node_modules/.pnpm/
  react-native@0.88.1_@babel+_0f9a0a26717729df1e68b3c72f0fb1cb/node_modules/react-native/types_generated/index.d.ts'
# 唯一一条。Package ID 只有一个：
$ grep -o "Package ID 'react-native/[^']*'" /tmp/trace-mobile.log | grep -o "@0\.88\.1.*" | sort -u | head -3
@0.88.1+@types/react@19.3.3+react@19.3.0     ← 全部 7000+ 行 trace，没有任何一条是 react@18.3.1
$ grep -c "9c09dd0ea95008d2147a41f79e147c0c" /tmp/trace-mobile.log
0
```

（trace 里 `react@18.3.1` 只以 `zustand@4.4.7+@types/react@18.3.31+react@18.3.1` 的形态出现 —— 那是根树那份 zustand，
跟 RN 的类型不是一回事。它没进 RN 的解析路径。）

**两条 error 的真凶不是 RN 双副本，而是两份"手写类型"顶在真类型前面。** 它们恰好把 props 判成了 RN 的
`ScrollViewProps` / `ViewProps` 形状，所以症状看起来完全像"拿到了另一份 RN 类型"：

### 真凶 A：`apps/mobile/src/presentation/chat/flash-list.d.ts`（TS2353 的唯一来源）

```ts
declare module '@shopify/flash-list' {
  export interface FlashListProps<ItemT> {
    ...
    readonly maintainVisibleContentPosition?:
      { readonly minIndexForVisible: number; readonly autoscrollToTopThreshold?: number } | null
  }
}
```

这条 `declare module` 是**非通配的 ambient 模块声明**，对 `import { FlashList } from '@shopify/flash-list'`
这种非相对导入**优先于**真实的包解析 —— 于是 2.3.3 的 `dist/FlashListProps.d.ts` 根本没被读进来。
报错文本里的类型字符串与上面那个内联对象**逐字一致**：

```
packages/ui-native/src/components/List.tsx(75,9): error TS2353: ... 'disabled' does not exist in type
  '{ readonly minIndexForVisible: number; readonly autoscrollToTopThreshold?: number | undefined; }'.
```

而真包（单一副本 `@shopify/flash-list@2.3.3_@_c047117a...`，`dist/FlashListProps.d.ts:31/292`）是：

```ts
export interface FlashListProps<TItem> extends Omit<ScrollViewProps, "maintainVisibleContentPosition"> {
  maintainVisibleContentPosition?: { disabled?: boolean; autoscrollToTopThreshold?: number; ...; startRenderingFromBottom?: boolean }
```

**为什么这解释了"同一个 List.tsx，`-p packages/ui-native` 绿、`-p apps/mobile` 红"**：那个 `.d.ts` 住在
`apps/mobile/src/` 里，只被 `apps/mobile/tsconfig.json` 的 `include`（`["src", "../../packages/ui-native/src", "../../src/env.d.ts"]`）
收进来；`packages/ui-native/tsconfig.json` 的 include 只有 `"src"`，看不到它。

### 真凶 B：`ChatComposer.tsx` 里手抄的 `CompositionTextInputProps`（TS2769 的唯一来源）

```ts
type CompositionTextInputProps = { ... readonly style: StyleProp<ViewStyle> ... }
const CompositionTextInput = TextInput as unknown as ComponentType<CompositionTextInputProps>
```

真 RN 0.88.1（`types_generated`）里 `TextInputProps` 是 `Omit<ViewProps,"style"> & ... & TextInputBaseProps`，
而 `TextInputBaseProps.style?: TextStyleProp`（`Libraries/Components/TextInput/TextInput.flow.d.ts:734`，
`TextStyleProp` 由 `Libraries/StyleSheet/StyleSheet` 导出）—— `color` 在它里面是完全合法的。
手抄成 `StyleProp<ViewStyle>` 之后，`style={[styles.input, { color, backgroundColor, ... }]}` 的第二项被当成
`ViewStyle`，`color` 就被判成多余属性。

这条是**二次伤害**：HEAD 上原本写的是 `StyleProp<Style>`（`color` 合法），是在排查"双副本"时被改成
`StyleProp<ViewStyle>` 的（`git diff HEAD~1 -- ChatComposer.tsx` 可见），等于把一个 tsconfig 问题按到了代码上。

---

## ② 我用什么手段归一到一份

1. **删掉 `apps/mobile/src/presentation/chat/flash-list.d.ts`。**
   该文件自己的头注释就写着"装上真包后必须删除本文件"，`tests/unit/w11-06-mobile-chat-screen.test.mjs:642`
   那条守卫是现成的：`node_modules/@shopify/flash-list/package.json` 存在却不删 → 判红。
   删掉之后 `@shopify/flash-list` 走 `paths` 落到**唯一**那份 2.3.3 的 `dist/index.d.ts`，
   `maintainVisibleContentPosition` 立刻是 `{ disabled?, autoscrollToTopThreshold?, autoscrollToBottomThreshold?,
   animateAutoScrollToBottom?, startRenderingFromBottom? }` —— `List.tsx` **一行没动**就绿了（`{disabled, startRenderingFromBottom}` 本来就是对的）。
2. **`ChatComposer` 不再手抄 props 面**：`type CompositionTextInputProps = ComponentProps<typeof TextInput> & { onCompositionStart; onCompositionEnd }`。
   手抄面会漂（漂过一次就出了这条错），改成取官方全量类型 + **只 ADD** 那两个官方没有的 key。
   cast 本身不能删：真 RN 的 `TextInputProps` 确实**没有** `onCompositionStart/onCompositionEnd`
   （`TextInput.flow.d.ts` 全文无这两个 key），删了就透传不了组合态。
3. **`ChatWorkbench` 换成真 API**（删桩后暴露出来的两处）：
   - `import { FlashList, type FlashListRef }` + `useRef<FlashListRef<MessageItemView> | null>(null)`；
   - `maintainVisibleContentPosition={pinned ? { disabled: true } : undefined}`。
     语义与改动前**逐条对齐**：原来 `pinned ? null : { minIndexForVisible: 0 }` 表达"跟随底部 → 不保锚点；
     已上滑 → 保锚点"。FlashList v2 的开关是 `disabled`（默认开启 = 保锚点），所以 `pinned → {disabled:true}`、
     `!pinned → undefined(=默认开启)`。`scrollToEnd({animated:false})` 签名不变。
4. **`apps/mobile/tsconfig.json` 只加注释**，记清 6 条 paths 为什么承重（实测根树 `react-native` /
   `react-native-reanimated` / `@shopify/flash-list` **全部缺失**，只有 `apps/mobile/node_modules` 有；
   而 TS 的 node 解析只往**上**走，从 `packages/ui-native/src` 出发永远到不了兄弟目录 `apps/mobile`）。
   paths 是 program 级全局的，ui-native 的 import 在这份 program 里自动继承 —— 不需要 ui-native 自己也写一份。
   `packages/ui-native/tsconfig.json` 的 `lib: ["ESNext"]` 零 DOM 防线**原样保留**。

## ③ 有没有"靠 tsconfig 掩盖、换环境会复发"的残留

1. **`apps/mobile/tsconfig.json` 那 6 条 paths 是承重件，不是保险。** 真接 pnpm workspace（`@jingluo/ui-native` 变成
   workspace 依赖）时必须连它们一起删；只要根树仍然装不到 RN，删了就是硬错（Cannot find module），
   **不会**静默退回另一份类型 —— 这点是安全的：失败方式响，不是哑。
2. **共享树里 RN 的两份 peer 变体还在**（19.3.0 / 18.3.1）。当前 program 只够得着 19.3.0 那一份，
   但 `apps/mobile/tsconfig.json` 的 `react-native` 这条 paths 是唯一的"只此一份"保证；有人删了它、
   或往根树塞一个 `react-native`，双副本立刻回来。根治在依赖矩阵（workspace 链接），不在 tsconfig。
   → **建议跟进单**：接 Expo/workspace 之后删 `paths` 并复查。
3. **两份手写类型的坑已经拔掉一处，但要防再生**：`declare module '<真包名>'` 在本仓库现在是二等公民。
   已有守卫只覆盖 `@shopify/flash-list`（w11-06）；`react-native` / `react-native-reanimated` / `expo-*` 没有同构守卫。
   → **建议跟进单**：把"装了真包就不许留本地 `declare module`"做成通用的扫描（`scripts/` 里一条静态检查）。
4. **`ChatComposer` 的 cast 仍在**（按 ②.2 的理由必须留）。它是"官方类型缺两个 key"的显式桥，不是掩盖：
   两个 prop 都写在类型里、也写在 JSX 上，平台不回调时是 NOT_RUN，不会被记成已测。
5. `List.tsx` / `ChatComposer.tsx` 的**行为、样式、props 语义一律未改**；没有 `as any` / `as never` / `@ts-expect-error`；
   `maintainVisibleContentPosition` 用的是 2.3.3 的真形状（`disabled` / `startRenderingFromBottom`），**没有**退回 `{minIndexForVisible}`。

---

## 验收（本 worktree，最终树）

```
node node_modules/typescript/bin/tsc --noEmit                              → 0
node node_modules/typescript/bin/tsc -p packages/ui-native/tsconfig.json --noEmit → 0
node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit  → 0
./node_modules/.bin/oxlint src                                             → 0（486 files / 0 warning / 0 error）
node scripts/check-architecture.mjs --no-stats                             → 0
node scripts/check-module-boundaries.mjs                                   → 0（PASS，allowlist 放行 0）
node scripts/check-test-layout.mjs --strict                                → 0（孤儿 0 / 命名违规 0 / 落位违规 0）
node scripts/check-limits.mjs                                              → 0（未收敛阈值 0 处）
node tests/run-layer.mjs unit → Total 302: PASS 301, FAIL 1, NODE-SKIP 1
```

唯一 FAIL 是 `tests/unit/capabilities-docs-sync.test.mjs`（合并步台账重算）：它只扫 `ROOT/src`（`const SRC = path.join(ROOT,'src')`），
本次改动全在 `apps/` + `packages/`；实测差值是 `552→534` / `428→411` / `20→19` 这种十位数漂移，与删掉 1 个 `.d.ts` 无关。
NODE-SKIP 1 是 `test-runtime.test.mjs` 的 POSIX 进程组用例（Windows 上按设计跳过）。

（注：`node tests/run-layer unit` 不是入口，`tests/run-layer` 不存在；正确入口是 `node tests/run-layer.mjs unit`。）

## 给下一步的一句话

那两个 error **从来不是 RN 双副本造成的**，是 W11-05/W11-06 时代为"没装真包"写的两份手写类型钉在了真类型前面；
删桩之后 `List.tsx` 一行未改即绿。真副本问题只体现在 `paths` 需要长期维护，根治要等 workspace 链接。
