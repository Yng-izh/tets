# @jingluo/ui-native

RN 共享 UI 与聊天组件库（03-architecture §2.1 的 `packages/ui-native`）。

**边界先说清：本包在本仓库里只做类型与运行时声明，不 install、不构建、不跑真机。**
`node_modules` 里没有 `react-native`（也没有 Expo/FlashList），因此：

- 组件类型靠 `src/types/react-native.d.ts` 的**最小环境声明**（真 RN 装上后必须删掉，`w8-18` 用例里有一条断言守着这件事）；
- 真机 NOT_RUN —— 这份代码是「可以被独立评审的代码」，不是「已经跑起来的 App」；
- 所有**可测逻辑**都不在这里，而在 `apps/mobile/src/presentation/**` 的 ViewModel（`node:test` 覆盖）。
  组件只做渲染：无 `useState`、无定时器、无分支判断。

## 目录

```
src/
  types/react-native.d.ts   最小 RN 声明（StyleSheet / FlatList / Modal / KeyboardAvoidingView / Platform…）
  theme/tokens.ts           设计 token 单一真源（浅色/深色/间距/圆角/字号/触控/动效时长），冻结
  theme/useTokens.ts        useColorScheme() → 具体 token（null 回落 light）
  testIDs.ts                testID 单一真源 + collectTestIds() 全表唯一性检查
  guards.ts                 静态守卫：内联 testID / 交互组件缺 testID / 零 DOM
  components/               Button Text Input Modal Toast List EmptyState ErrorState
  chat/                     MessageList MessageBubble StreamCursor Composer
```

## 六条交互契约（代码里都有对应注释，这里是索引）

### 1. 长列表虚拟化 + 稳定 ID
`components/List.tsx` 把所有列表收敛到一处，显式给出 `LIST_WINDOW`（`initialNumToRender: 12`、
`maxToRenderPerBatch: 8`、`windowSize: 9`、`endReachedThreshold: 0.5`）与 `scrollEventThrottle={16}`。

- **稳定 ID**：`keyExtractor` 必填且必须是业务主键（消息用 `messageId`，不是下标）。
  用下标当 key，插入/删除时整屏重排、图片闪、输入焦点乱跳。
- **FlashList 是唯一替换点**：`List.tsx` 之上的组件都不认识 FlatList。切 FlashList 时只改
  `List.tsx` 里的一个 import（外加 `estimatedItemSize`），**上层零改动**。
- `pinNewContent` → `maintainVisibleContentPosition`，`false` 时用户上滑后可保住锚点。

### 2. 流式渲染：30–60ms 合并刷新
`apps/mobile/src/presentation/chat/chatViewModel.ts` 的 `STREAM_FLUSH_MIN_MS = 30` /
`STREAM_FLUSH_MAX_MS = 60`，`chatStreamRunner.ts` 的 `STREAM_TICK_INTERVAL_MS` 取 30 并做**模块级断言**
（越界直接抛错）。增量先进 buffer，到窗口才提交一次文本；**终态/停止/失败时必须先提交残留增量**
（否则最后一段字会永久丢失）。用例断言「3 次增量 = 1 次刷新」，也断言常量落在窗口内。

### 3. 上滑后锚点不动 + 「回到底部」
`viewport.pinnedToBottom` **只由 scroll 事件改变**。新消息到达、文本增长都不许把它改回 `true`，
也不许程序化滚动 —— 否则用户读历史时视野被反复拽走。距底 ≤ `JUMP_TO_BOTTOM_THRESHOLD_PX`(24)
算在底部（留余量，防手指微抖弹按钮）；`selectScrollView().showJumpToBottom` 只在用户离开底部时出现，
`jumpToBottom` 事件把 offset 顶到 `contentHeight - viewportHeight`。

### 4. 键盘避让 + 安全区
`ChatScreen` 最外层是 `KeyboardAvoidingView`：iOS `behavior="padding"`、Android `"height"`
（RN 两端**已知差异**，不是产品差异）。安全区一律**由 shell 注入 insets**（`insets.top/bottom` 进
`MessageList` 与 `Composer`），本包不 import `react-native-safe-area-context`——
真机接入时由 app shell 用 `useSafeAreaInsets()` 给值。

### 5. 中文输入法组合态不许误发
`Composer` 有 `composing` 属性：组合中发送按钮禁用并显示 `TEST_IDS.chat.composerBlocked` 的原因。
**真正的守门在 ViewModel**：`composer.composing === true` 时 `submit` 事件一律被拒（`blockedReason:
'ime-composing'`，不产生任何消息）。用例里有负向对照：同一份输入在 `composing: false` 时确实会发出，
证明这不是「永远不发」。另附 `COMPOSER_MAX_LENGTH` 截断，防一次粘贴把 JS 线程打死。

### 6. testID 命名约定
`w8.<area>.<element>`，只允许 ASCII 字母数字（`TEST_ID_PATTERN` 校验）：

- **静态**：一律来自 `TEST_IDS`，禁止内联字面量（`scanTestIdSources` 静态扫描 + 负向对照）；
- **列表项/动态**：`itemTestId(area, element, businessKey)`，非法字符归一成 `-`；
- **唯一性**：`collectTestIds(TEST_IDS)` 查重复与形状非法；
- **交互原语必须有 testID**：`scanInteractiveTestIds` 抓「用了 `Pressable`/`TextInput` 却没 testID」；
- 读屏语义：交互控件给 `accessibilityRole` / `accessibilityState` / `accessibilityHint`，
  流式光标 `accessibilityRole="progressbar"`，危险提示 `accessibilityLiveRegion="assertive"`。

## 设计 token

颜色/间距/圆角/字号/触控尺寸/动效时长全部来自 `theme/tokens.ts`，组件内**不出现原始色值**。
`useTokens()` = `pickTokens(normalizeScheme(useColorScheme()))`；`normalizeScheme(null|undefined) → 'light'`
（系统外观拿不到时不许崩）。token 树是冻结的 —— 误改要抛错，而不是静默漂移。

## 门禁（本包）

```bash
./node_modules/.bin/tsc -p packages/ui-native --noEmit   # 根 tsconfig 的 include 不含 packages/，必须单跑
./node_modules/.bin/oxlint packages/ui-native apps
node --import ./tests/helpers/injected.mjs tests/unit/w8-18-rn-presentation-vm.test.mjs
```

## 已知缺口（下一包接手时看这里）

1. **真机 NOT_RUN**：没有设备/模拟器验证，键盘避让、FlashList 切换、IME 行为都只是契约与类型，不是实测。
2. **`react-native` 是 stub**：装上真 RN 后删除 `src/types/react-native.d.ts`（用例会红，红了就删对了），
   并把 `Style` 的「所有字段可选」换成官方 `ViewStyle/TextStyle` 严格联合。
3. **FlashList 未切**：`List.tsx` 只有一处 import 要改，另需 `estimatedItemSize`（按气泡高度估）。
4. **`packages/design-tokens` 未落地**：token 暂放本包 `theme/tokens.ts`，该包建立后整体搬过去并改 import。
