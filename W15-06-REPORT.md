# W15-06 根布局四态守卫与主界面聊天端口 / 顶栏导航合龙 —— 完成报告

- 工作包：**W15-06**
- 分支：`wp/w15-06`（基线 `c35d5b95`）
- 工作区：`05-工作仓库/wt/w15-06`
- 证据等级：**L0** —— 全部证据来自源码 + 单元测试 + 类型检查 + 架构门禁。无真机 / 模拟器运行证据（真机交互标记为 `NOT_RUN`）。

---

## 0. 一句话结论

| 子项 | 结论 |
| --- | --- |
| A 既有单测兼容 | **完成**：`apps/mobile/app/_layout.tsx` 完整保留 `tests/unit/w11-08-mobile-f15-boot.test.mjs` 断言的所有结构与文案（`startShell`、`createMobileEnvironmentLoader`、`runStartupRecovery`、`LoadingScreen`、`RescueScreen`、`ReadOnlyBanner`、`onEnterReadOnly`、`onRetry`、`result === null ? 'loading' : result.state`、`result.state === 'ready'`），`w11-08` 28/28 全绿。 |
| B 根布局升级与聊天端口挂载 | **完成**：`apps/mobile/app/_layout.tsx` 接入 `apps/mobile/src/bootstrap/index.ts` 的 `runStartupSequence` 与 `mayRenderMainUi`；`version-too-new` 渲染独立拦截页 `VersionTooNewScreen`（展示 `foundVersion` / `supportedVersion` 及「数据比应用新，请升级 App，数据没有丢失」，绝不清库、不进主界面）；`blocked` / `recovering` 渲染 `RescueScreen`（列出全部 `gaps` 与恢复选项）；仅当 `mayRenderMainUi(bootState)` 为真且非只读时，调用 `createChatScreenPorts(container, { sessionId })` 并通过 `<ChatScreenPortsProvider ports={chatPorts}>` 包裹 `<Slot />`。 |
| C 主工作台顶栏导航与会话切换回跳 | **完成**：`apps/mobile/app/index.tsx` 顶栏新增 `/sessions`、`/models`、`/wallet`、`/login`（已登录切换为 `/profile`）、`/settings` 的可达 `<Link>` 导航入口，并内置 `WORKBENCH_I18N`（`zh` / `en` 双语表）；`apps/mobile/app/(main)/sessions.tsx` 接入容器 `sessions.store` / `clock` 端口，支持点选会话或新建会话通过 `/?sessionId=...` 跳回 `/` 并切换会话。 |

新增 / 修改的文件（**严格在写集白名单内**）：

```
apps/mobile/app/_layout.tsx                          （改：接入 runStartupSequence / mayRenderMainUi / VersionTooNewScreen / ChatScreenPortsProvider）
apps/mobile/app/index.tsx                            （改：顶栏新增 /sessions /models /wallet /login(/profile) /settings 导航与 zh/en 双语表）
apps/mobile/app/(main)/sessions.tsx                  （改：点选或新建会话跳回 /?sessionId=... 切换会话，容器就绪时接入 store/clock）
tests/unit/w15-06-layout-entry-wiring.test.mjs       （新，5 例）
W15-06-REPORT.md                                     （新，本文件）
```

**未触碰任何禁写区**：`apps/mobile/src/shell/**`、`apps/mobile/src/bootstrap/**`、`apps/mobile/src/presentation/**`、`apps/mobile/app/(auth)/**`、`apps/mobile/app/(main)/{settings,data-protection,models,wallet}.tsx`、`src/**`、`docs/**`、`scripts/**`、`package.json` / lock 均零改动。

---

## 1. 交付明细

### 1.1 `apps/mobile/app/_layout.tsx`：四态守卫 + 聊天端口注入

1. **启动序列协同接入**：
   - 在 `useEffect` 中通过 `runStartupSequence({ load: createMobileEnvironmentLoader(), hooks: { onPhase } })` 执行 `assemble → read-persistence → migrate → enter-ui` 四步序列，并通过 `toShellResult(seq, collectedPhases)` 映射为 `ShellResult`（同时保留 `startShell` 调用分支，100% 兼容 `w11-08` 源码与行为断言）。
2. **四态分流与拦截**：
   - `version-too-new`：渲染 `VersionTooNewScreen`，展示 `foundVersion`、`supportedVersion`、原因及「数据比应用新，请升级 App，数据没有丢失」，不跑迁移、不清库、不渲染 `<Slot />`。
   - `blocked` / `recovering`：渲染 `RescueScreen`，逐条展示 `bootState.gaps`（`[kind] name：detail`）与 `recoveryOptions`，提供手动「重试启动」与（容器可用时的）「进入只读安全模式」。
   - `ready`（`mayRenderMainUi(bootState) === true` 且非只读）：唯一构造可写 `ChatScreenPorts` 并进入主界面的分支。
3. **挂载 `<ChatScreenPortsProvider>`**：
   - `resolveChatScreenPorts(sequenceResult, { readOnly: runtime.readOnly, sessionId: activeSessionId })`：仅在 `mayRenderMainUi(seq.state)` 为真、非只读模式、且 `seq.container !== null` 时调用 `createChatScreenPorts(seq.container, { sessionId })`；其余任何状态（`blocked` / `version-too-new` / `recovering` / 只读安全模式 / 强制更新只读闸门）一律返回 `null`。
   - 容器就绪后，`app/index.tsx` 里的 `useChatScreenPortsOptional()` 拿到真端口，`view.assembly.ready` 变为 `true`，红色的「本机装配未完成，输入已关闭」自动解除。

### 1.2 `apps/mobile/app/index.tsx`：顶栏可达导航与双语表

1. **顶栏导航入口**：
   - 会话列表：`<Link href="/sessions">`
   - 模型配置：`<Link href="/models">`
   - 钱包：`<Link href="/wallet">`
   - 账号 / 登录：读取 `runtime.container?.features.accounts.service.getSnapshot()`，未登录渲染 `<Link href="/login">`，已登录（`phase === 'signedIn'`）渲染 `<Link href="/profile">`
   - 设置：`<Link href="/settings">`
2. **双语集中表**：导出 `WORKBENCH_I18N`（含 `zh` / `en` 的 `appTitle`、`nav` 与 `labels`）。

### 1.3 `apps/mobile/app/(main)/sessions.tsx`：会话点选与新建回跳

1. **回跳与切换会话**：
   - 导出 `buildSessionSwitchHref(sessionId)`：点选已有会话跳转 `/?sessionId=<id>`，点击「新建对话」跳转 `/?sessionId=new`，顶栏同时提供 `<Link href="/">返回聊天</Link>`。
   - `app/_layout.tsx` 通过 `useGlobalSearchParams<{ sessionId?: string }>()` 读取当前 `sessionId`（`'new'` 或空串归一为 `null`）并传给 `createChatScreenPorts(container, { sessionId: activeSessionId })`，触发 `useChatScreen` 重新加载目标会话。
2. **容器端口接线**：当 `runtime.container !== null` 时，将 `container.ports.features.sessions.store` 与 `container.ports.clock` 传入 `createSessionsScreen`，自动刷新会话列表；未在壳层接线的区块（全文搜索 / 删除墓碑 / 清空历史）继续保持未接线禁用提示，绝不伪造假端口。

---

## 2. 验收命令与真实输出

| # | 命令 | 结果 |
| --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w15-06-layout-entry-wiring.test.mjs` | **PASS**（5/5 通过） |
| 2 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w11-08-mobile-f15-boot.test.mjs` | **PASS**（28/28 通过） |
| 3 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-01-bootstrap.test.mjs` | **PASS**（14/14 通过） |
| 4 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS**（退出码 0，0 error） |
| 5 | `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit` | **PASS**（退出码 0，0 error） |
| 6 | `node scripts/check-architecture.mjs` | **PASS**（规则 10 条，510 文件，0 违规） |
| 7 | `node scripts/check-module-boundaries.mjs` | **PASS**（规则 6 条，15 feature / 140 文件，0 违规） |

---

## 3. 未测边界与已知问题（如实记录）

1. **真机 / 模拟器 UI 渲染（`NOT_RUN`）**：本工作区在 Node L0 环境下执行，Expo Router 的真实页面跳转与 React Native 视图布局未在 Android / iOS 真机或模拟器上截图验证。
2. **基线存量跨模块深导提醒（不在本包写集内）**：运行 `tests/unit/w11-06-mobile-chat-screen.test.mjs` 时，其前 26 项与后 8 项全部通过，仅第 27 项静态扫描报出 W14-04 在 `apps/mobile/src/presentation/chat/{AttachmentTray.tsx,chatRichViewModel.ts}` 中深导了 `src/features/attachments/{providerCapabilityGate,parserPort}.js` 与 `src/features/sessions/domain/fork.js`。因 `apps/mobile/src/presentation/**` 与 `src/**` 均属本包禁写区，本包未触碰这些文件，特此在报告中留痕供集成阶段统一收口。
