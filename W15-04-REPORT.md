# W15-04 报告：主聊天工作台富文本、附件托盘与会话分支无缝集成

- 工作包：`W15-04`
- 分支：`wp/w15-04`（基线 `c35d5b95`），工作区 `05-工作仓库/wt/w15-04`
- 证据等级：**L0**（纯 Node 单测 + 类型检查 + 架构与模块边界静态门禁；**未**在 iOS/Android 真机或模拟器上渲染与截图）

---

## 1. 改动清单

### 新增

| 文件 | 作用 |
| --- | --- |
| `tests/unit/w15-04-chat-workbench-rich-wiring.test.mjs` | 8 条单测，覆盖 `createRichChatHandlers` / `createChatScreenPorts` 的剪贴板复制、代码下载、会话分支、带附件发送（含超预算截断与官方渠道拦截后「移除并发送」）、以及 `ChatWorkbench` / `ChatComposer` 挂载契约 |
| `W15-04-REPORT.md` | 本报告 |

### 修改（均在写集白名单 `apps/mobile/src/presentation/chat/**` 内）

| 文件 | 改动说明 |
| --- | --- |
| `apps/mobile/src/presentation/chat/ChatWorkbench.tsx` | 保留全部既有 props 与 testID 契约、不引入内部 `useState`；通过可选 props（`richText`、`onCopyText`、`onDownloadCode`、`onRequestBranchFromHere`、`branchDialog`、`attachmentTray`）在 `MessageBubble.renderText` 挂载 `RichMessageBody`，在消息下方与 `BranchSwitcher` 并列挂载 `BranchFromHereEntry` + `BranchFromHereDialog`，并向 `ChatComposer` 透传 `attachmentTray` |
| `apps/mobile/src/presentation/chat/ChatComposer.tsx` | 保留全部既有 props 与 testID 契约、不引入内部 `useState`；新增可选 `attachmentTray?: AttachmentTrayProps`，提供时在输入框上方挂载 `<AttachmentTray />` |
| `apps/mobile/src/presentation/chat/chatScreenWiring.ts` | 新增 `buildAttachmentContext`、`resolveCodeDownloadPath`、`createRichChatHandlers`，并扩展 `createChatScreenPorts` 返回 `{ ...ports, rich }`：对接剪贴板 `clipboardAudio.writeText`、文件下载 `files.writeBytes`（后缀由 `guessExtensionByLanguage` 决定）、会话分支 `features.sessions.fork`、以及带已解析文档附件的预算拼装发送与官方渠道拦截恢复 |
| `apps/mobile/src/presentation/chat/chatRichViewModel.ts` | 跨 feature 导入统一收敛至公开入口 `src/features/attachments/index.js` 与 `src/features/sessions/index.js`（满足 D01 静态门禁）；新增 `normalizeProviderKind` 兼容 `deepseek-official` / `thirdparty` / `builtin` 等渠道标识 |
| `apps/mobile/src/presentation/chat/AttachmentTray.tsx` | 跨 feature 导入统一走 `src/features/attachments/index.js`；支持 `providerKind` 或 `channel` prop 传入渠道标识（`deepseek-official` 自动隐藏附件按钮） |

**写集核对**：未触碰 `packages/ui-native/**`、`src/**`、`apps/mobile/src/shell/**`、`apps/mobile/app/**`、`docs/**`、`scripts/**`、`package.json` 及 lock 文件。

---

## 2. 子项实现要点

### 子项 A：`ChatWorkbench.tsx` 与 `ChatComposer.tsx` 挂载富文本、分支与附件（向后兼容）

1. **向后兼容与零独立状态**：
   - `ChatWorkbenchProps` 与 `ChatComposerProps` 原有必填字段及 `TEST_IDS` / `CHAT_WORKBENCH_IDS` 一字未改；
   - `ChatWorkbench.tsx` 与 `ChatComposer.tsx` 均保持无 `useState`（符合 `w11-06-mobile-chat-screen.test.mjs` 的静态约束断言）。
2. **消息富文本渲染（`ChatWorkbench.tsx`）**：
   - 当传入 `richText={true}` 或 `onCopyText` / `onDownloadCode` 回调时，向 `<MessageBubble>` 注入 `renderText`，使用 `<RichMessageBody>` 渲染 Markdown 代码块、公式与表格，并将复制与下载事件透传给上层处理器。
3. **会话分支入口与确认弹层（`ChatWorkbench.tsx`）**：
   - 在每条消息下方（与 `BranchSwitcher` 同一 meta 行并列），当提供 `onRequestBranchFromHere` 时渲染 `<BranchFromHereEntry>`；
   - 当提供 `branchDialog` 时挂载受控的 `<BranchFromHereDialog>`。
4. **输入区附件托盘（`ChatComposer.tsx` / `AttachmentTray.tsx`）**：
   - `ChatComposer` 接收可选 `attachmentTray` prop 并在输入框上方渲染 `<AttachmentTray>`；
   - `AttachmentTray` 兼容 `providerKind` 与 `channel` 两种命名，且通过 `normalizeProviderKind` 将 `'deepseek-official'` 归一到 `'official'`，在官方渠道下结构上不渲染附件按钮，并在存在残留文档草稿时提供「移除并发送」入口。

### 子项 B：扩展 `chatScreenWiring.ts` 接入分支、剪贴板与附件上下文

1. **剪贴板复制（`rich.copyText`）**：
   - 对接 `container.ports.adapters.clipboardAudio.writeText(text)`，支持直接传字符串或 `RichCopyPayload`（`code` / `math-inline` / `math-block` / `table`），保证写入内容逐字等于代码源码、原始 TeX 或 GFM 表格。
2. **代码片段下载（`rich.downloadCode` / `resolveCodeDownloadPath`）**：
   - 使用 `guessExtensionByLanguage` 计算扩展名（`python` → `.py`、`ts` → `.ts`、`JavaScript` → `.js`、`md` → `.md`、未知或 `null` → `.txt`），将源码编码为 `Uint8Array` 后调用 `container.ports.files.writeBytes(path, bytes)` 落盘到沙箱逻辑目录（默认 `downloads/`）。
3. **会话分支（`rich.forkFromHere`）**：
   - 对接 `container.features.sessions.fork({ sessionId, atMessageId })`（兼容 `{ sourceSessionId, pivotMessageId }` 参数签名）；
   - 父会话保持不变，成功后返回 `{ ok: true, sessionId: newSessionId }` 并触发 `options.onBranchCreated?.(newSessionId)`。
4. **带附件发送与官方渠道「移除并发送」（`buildAttachmentContext` / `rich.sendWithAttachments` / `rich.removeBlockedAndSend`）**：
   - `buildAttachmentContext` 组合 `buildContextPlan` 与 `renderContextText`，将已解析文档附件按 token 预算拼装到提问正文前（超出预算时可见截断，标题注明截断字数、正文末尾带 `…（后文已省略）`）；
   - 发送前先经 `gateAttachmentSend` 检查渠道能力：若切到官方渠道（`deepseek-official` / `deepseek`）且含有文档附件，则拦截发送（不调底层 `chat.send`）；
   - 调用 `rich.removeBlockedAndSend` 时，通过 `removeBlockedAttachments` 清掉受限文档附件并成功发出正文。

---

## 3. 验收命令与实测结果

| # | 命令 | 结果 |
| --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w15-04-chat-workbench-rich-wiring.test.mjs` | **PASS**（8/8 通过） |
| 2 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-04-chat-vm.test.mjs` | **PASS**（19/19 通过） |
| 3 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w11-06-mobile-chat-screen.test.mjs` | **PASS**（35/35 通过，含修复 W14-04 遗留的 4 处跨 feature 深导后 D01 静态断言转绿） |
| 4 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS**（exit 0） |
| 5 | `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit` | **PASS**（exit 0） |
| 6 | `node node_modules/typescript/bin/tsc -p packages/ui-native/tsconfig.json --noEmit` | **PASS**（exit 0） |
| 7 | `node scripts/check-architecture.mjs` | **PASS**（规则 10 条；扫描 510 个 src 文件；0 违规） |
| 8 | `node scripts/check-module-boundaries.mjs` | **PASS**（规则 6 条；15 个 feature / 140 个文件；0 违规） |

---

## 4. 未测边界声明

1. **未在真机/模拟器渲染**：`ChatWorkbench` / `ChatComposer` 的 React Native 视图树在 Node 环境下仅通过 TypeScript 类型检查与源码挂载契约测试，未在 iOS / Android 真机上执行 UI 渲染与截图（390 / 360）。
2. **宿主页面路由跳转未接**：`apps/mobile/app/**` 在本工作包禁改名单中，`onBranchCreated(newSessionId)` 到 Expo Router `router.push` 的页面级跳转留待路由层工作包对接。
