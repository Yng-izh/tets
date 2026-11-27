# W12-05 报告：Web 端真构建 + 真浏览器端到端跑通 + 截图

- 分支：`wp/w12-05`　worktree：`C:\Users\gzb\jingluo-rebuild\05-工作仓库\wt\w12-05`　基线：`3d512018`
- 环境：Windows / MSYS bash，node `v22.23.2`，pnpm `12.21.0`，rspack `2.0.2`，playwright `1.64.1`（Chromium `156.0.8078.4`）
- 依赖来源：**没有执行任何 `pnpm install` / `npx playwright install`**。本 worktree 的 `node_modules` 是指向 `wt/lead/node_modules` 的软链，playwright 与 chromium 都在既有依赖里；`pnpm-lock.yaml`、`package.json` 全程 `git diff` 为空。

## 1. 结论（一句话）

真构建成功、真 chromium 跑通、10 万字长会话的浏览器实测拿到真实数字、6 张验收截图 + 4 张移动图已落盘；e2e 层 3 个用例里 **1 PASS / 2 FAIL**，两个 FAIL 都**不是本次改动引入**（一个是环境缺 `E2E_API_KEY`，一个是既有断言与现行文案不匹配，见 §3.2/§3.3）。

## 2. 真构建

```
cd C:\Users\gzb\jingluo-rebuild\05-工作仓库\wt\w12-05
pnpm run build            # = node scripts/build.mjs → rspack（standard 变体 → dist/）
```

实测（`/tmp/w1205-build2.log`，本次报告采用这一跑）：

| 项 | 数字 |
| --- | --- |
| 墙钟总耗时（`time pnpm run build`） | **1.361 s** |
| rspack 编译 | **822 ms**（前一次 813 ms） |
| 产物 | `dist/` 5.3 MB，`dist/index.html`、`dist/build-info.json`、`dist/static/js/main.e78e97fb.js` |
| build-info | `variant=standard`、`main=main.e78e97fb.js`、`hash=e78e97fb`、`version=1.4.0-beta.10`、`builtAt=2026-11-27T17:33:44.882Z` |

「不允许拿陈旧产物冒充」这件事没有靠自觉，靠三道守卫（都在用例里跑，失败即 `SKIP(env)` = 退出码 77，**不计 PASS**）：

1. `requireDist()` —— `dist/index.html` 不存在直接 SKIP；
2. `verifyDist(dist, {variant:'standard'})` —— 产物种类必须对、且不得比 `src/**` 旧；
3. `verifyAppUrl(appUrl, dist)` —— 端口上 serve 的 `main.<hash>.js` 必须与本地 dist 同名。

本次三张截图与长会话用例指向的是**同一份产物**：`main.e78e97fb.js`（重跑一次 build 复算，hash 不变）。

> 说明：最初那次 build 的日志里 pnpm 打了一段依赖解析输出（`+ @rspack/core 2.0.2 …Done in 547ms`，走本地 store，未联网、未新增包、lockfile 未变）。为了不留下歧义，报告里引用的是随后**单独一条** `pnpm run build` 的干净日志。

## 3. E2E 结果

### 3.1 分层跑（`node tests/run-layer.mjs e2e`，日志 `/tmp/w1205-e2e.log`）

```
Total 3: PASS 1, FAIL 2, SKIP(env) 0, NODE-SKIP 0; elapsed 48429ms
```

| 用例 | 结果 | 说明 |
| --- | --- | --- |
| `tests/e2e/long-session-100k.test.mjs`（**本次新增**） | **PASS**（17511 ms） | 10 万字长会话真浏览器实测，见 §4 |
| `tests/e2e/diagnostics-upload.test.mjs`（既有） | **FAIL** | 既有：断言与现行文案不匹配，见 §3.2 |
| `tests/e2e/real-upstream.test.mjs`（既有） | **FAIL** | 环境缺件：`E2E_API_KEY` 未设置，见 §3.3 |

回归复测：改完最后一处写法后单独重跑新增用例 `node tests/run-layer.mjs e2e --case tests/e2e/long-session-100k.test.mjs` → `Total 1: PASS 1, FAIL 0`（6451 ms）。

### 3.2 `diagnostics-upload` 的 FAIL（既有红，不是本次引入）

真实提交到 `140.210.13.146:60012/feedback` 全部通过：拿到工单 id、抓到真实 POST、body 只有五个字段、`logSize` 与本地字节一致、180KB 预算与 300KB→150KB 裁剪、连接重置后降级 50KB 重试，**都 ok**。唯一一条红是文案断言：

```
✗ 提示不是可读文案："截图、描述或关键日志超过上传预算（180 KiB）或服务端上限；请缩小截图或减少描述后重试，截图不会被自动移除（截图、描述或关键日志超过上传预算（180 KiB）或服务端上限，请缩小截图或减少描述后重试；截图不会被自动移除）"
```

判读：界面弹出的是**可读中文**（“超过上传预算（180 KiB）或服务端上限，请缩小截图…”），只是文案里没有该用例期待的字样；而且这条字符串被**重复拼接了两遍**（括号前后各一遍），这是产品侧拼装问题，值得单独开单。断言侧与产品侧都要改，属既有问题：

- 我没改 `src/**`，也没改这个用例；`git status` 只有 3 个新增未跟踪文件（§8）。
- 建议：另开 issue——① 成功/失败提示拼接去重（同一句话不要出现两次）；② 用例断言改为匹配现行文案的稳定片段（如「超过上传预算」），别匹配已废弃的措辞。

### 3.3 `real-upstream` 的 FAIL（环境缺件）

```
缺少 E2E_API_KEY：E2E_API_KEY=sk-xxx node tests/e2e/real-upstream.test.mjs
<< FAIL tests/e2e/real-upstream.test.mjs (375ms)
```

本机没有真上游密钥，这条**无法真跑**。注意两层口径不一致：直接跑分层是 FAIL（脚本自己 `process.exit` 非 0），走 `verify-refactor` 的 precheck 则判 `SKIP(env)`。我不把它写成通过。

### 3.4 `verify-refactor --only ux`（日志 `/tmp/w1205-ux.log`）

```
01/2 G-UX node tests/run-layer.mjs e2e      SKIP(env)   0ms   e2e 环境缺件：E2E_API_KEY 未设置
02/2 G-UX node tests/run-layer.mjs device   PASS        251ms
Gate G-UX: SKIP(env)    总计 2 步：PASS 1, FAIL 0, SKIP(env) 1
结论：BLOCKED（必需证据缺失）　退出码：2
```

退出码 **2**（0 全通过 / 1 有 FAIL / 2 必需证据缺失），**不是 0**。原因是 G-UX 的 `e2eEnvProblem()` 要求 `E2E_API_KEY` + 可达的 `APP_URL`，缺密钥就整组 SKIP；我没有用任何方式绕开这个 precheck 去把门禁刷绿。

## 4. 10 万字长会话浏览器实测（真实数字）

### 4.1 怎么造的、怎么量的

- 数据：`tests/e2e/long-session-lib.mjs`（新增，导出 `buildLongConversation()` / `TARGET_CHARS` / `TAIL_MARKER`）。确定性 PRNG（mulberry32，seed 固定），同 seed 同输出，字符数可复算。形状与 `store.saveSession` 落盘一致（助手消息用 `blocks[{type:'text'}]`；**不写** `rootMessageId`，字段缺省 = 线性列表，写 `null` 会变空会话）。
- 注入：`seedSessions()` 直接写真实 IndexedDB（`chat-demo`，v12，`sessions`/`sessionSummaries`），**不靠 UI 发几十轮消息攒历史**——那样量出来的数会混进 mock 上游的抖动。
- 断言「真的是 10 万字」不靠生成器自报：注入后**从 IndexedDB 里读回来**再数字符，`100858 ≥ 100000`。
- 「历史渲染到末条」不靠第一条，靠**尾标记** `［10 万字会话结束标记］` 出现在 DOM。
- 时序全部在页内 `performance.now()` 取，不含 Playwright 往返开销。

### 4.2 数字（`/tmp/w1205-long2.log`）

| 指标 | 实测 |
| --- | --- |
| 会话规模 | **100 858 字符** / 70 条消息（35 轮），用户 8 800 + 助手 92 058 |
| IndexedDB 回读校验 | 100 858 字符 / 70 条 ✅ |
| **A 首屏可交互**（导航 → 输入框可键入） | **235.6 ms**（另两跑 261.6 / 262.3 ms） |
| 首屏 paint | first-paint 228 ms / FCP 228 ms / DCL 125.3 ms / load 136.7 ms |
| **B 打开 10 万字会话 → 历史到末条** | **70.7 ms**（另两跑 97.0 / 98.2 ms） |
| 虚拟化 | DOM 节点 **191** 个（与 70 条历史无关）；body 文本 2 689 字符 |
| 滚动容器 | scrollHeight 94 114 px，可视 740 px（内容实际高 88 796 px） |
| **C 滚到底部帧耗时** | 121 帧 / 2 016.2 ms 从顶到底 |
| 帧间隔 | p50 **16.7 ms** / p95 **16.7 ms** / 最长 **16.8 ms**；>32 ms **0 帧**；>50 ms **0 帧** |
| 每帧脚本+布局 | p50 **0 ms** / p95 **0.1 ms** / 最长 **0.1 ms** |
| longtask | **0 条** |
| 环境 rAF 基线（不滚动 40 帧） | p50 16.7 ms（≈60 Hz，说明上面 16.7 ms 是**真·不丢帧**，不是被 30 Hz 掩盖） |
| 是否真到底 | scrollTop 88 056 = maxScroll 88 056 ✅ |
| **D 输入框可输入** | 33 字符真键盘输入 29 ms（`delay=0`，含 IPC），回读**逐字一致**，发送按钮可用 |
| 未捕获异常 | pageerror 0 |

口径与限制（别过度解读）：

- 「帧间隔」是 rAF 交付间隔；「每帧脚本+布局」是回调内 scrollTop 赋值 + 强制一次同步布局的耗时。两者一起看：脚本侧 0.1 ms、掉帧 0 帧 → **这个 88 796 px 的滚动距离在 1280×800 @60 Hz 上没有可测卡顿**。
- 这是**一次滚动（顶→底）+ 一次反向（底→顶，不强制布局，p50 仍是 16.7 ms）**，不是长时间连续拖拽；也没有覆盖「流式回答滚动着增长」与「图片/代码块混排」两种形态（见 §7）。
- 数字与机器强相关：16 核 / 32 GB / headless Chromium 156 / dpr 1 / Windows。换机不可横向对比。
- 中途踩到的一个坑值得留给后面的人：**不要在页面上压着一层模态去量帧耗时**。设置弹窗（首启无 Key 时 `App.tsx` 会调 `ensureApiKey() → openSettings('data')`）开着的同一段滚动，帧间隔从 16.7 ms 掉到 33.3 ms、48/121 帧 >32 ms，看起来像应用掉帧，其实是多了一层全屏遮罩。用例里现在会先关弹窗再量，并把这条写进注释。

## 5. 截图（验收证据）

全部由 `tests/e2e/screenshots.mjs` 在**真 chromium** 里拍 `main.e78e97fb.js` 这份产物；桌面 `1280×800`，移动 `390×844`。清单同目录 `screenshots.json`（含 hash、URL、逐张 `prove` 字段）。

输出目录：`C:\Users\gzb\jingluo-rebuild\02-交付台账\refactor-deliverables\screenshots\w12\web\`

| # | 绝对路径 | 证明了什么 |
| --- | --- | --- |
| 01 | `C:\Users\gzb\jingluo-rebuild\02-交付台账\refactor-deliverables\screenshots\w12\web\01-first-paint.png` | **首屏空态**：欢迎语 + 模式切换 + 可用输入框 + 侧栏，无会话时的真实首屏（不是模板页） |
| 02 | `...\02-chat-normal.png` | **正常多轮会话**：3 轮真流式回答（本机 mock 上游 / Anthropic 协议渠道），用户气泡、助手气泡、思考行、输入框与发送键齐全 |
| 03 | `...\03-chat-long-100k.png` | **10 万字长会话滚到最底部**：末条助手消息末尾的尾标记「［10 万字会话结束标记］」在视口内，scrollTop = maxScroll（88 056 px），输入框仍在视口内未被顶走 |
| 04 | `...\04-settings.png` | **设置页（通用设置）**：主题 / 语言 / 朗读音色 / 位置等分区真渲染 |
| 05 | `...\05-data-protection.png` | **数据保护**：`设置 → 数据管理 → 本机快照` 区块——导入 / 清空 / 恢复前的快照与保护点、预览与恢复入口 |
| 06 | `...\06-import-export.png` | **导出/导入入口**：「导入历史对话」「导出所有历史对话（含加密口令）」两个入口同屏 |
| 01m | `...\01-first-paint-mobile.png` | 同一产物 390×844 下的首屏空态 |
| 02m | `...\02-chat-normal-mobile.png` | 同一多轮会话在 390×844 下的样式（窄屏布局） |
| 03m | `...\03-chat-long-100k-mobile.png` | 同一 10 万字会话在 390×844 下滚到最底部 |
| 04m | `...\04-settings-mobile.png` | 设置页在 390×844 下的样式 |

两处必须说清的措辞（避免图片被读成别的意思）：

1. **本仓 Web 端没有独立的「数据保护」页面**。数据保护相关能力在 `设置 → 数据管理` 里（「本机快照/保护点」区块 + 导入/导出区块）。05/06 拍的就是这两个区块，报告标题写「数据保护（本机快照区块）」，不假装存在一个 `/protection` 页面。
2. **移动图是用 `setViewportSize` 改视口宽度拍的**，不是移动设备仿真：布局/断点是真的，但**没有触摸、没有软键盘、没有真实 DPR/UA**。真机结论见 §6。

## 6. 只在 Web 上验证过、Android 未验证的部分

以下都是本次**只在真 chromium（Web）**里跑过/拍过的，Android 侧（W12-02 / W12-03 的活）**一概未验证**：

1. 10 万字长会话的**滚动流畅度**——真机 GPU/降频/高刷（90/120 Hz）下的帧间隔、`scrollTop` 抖动、惯性滚动表现。
2. 长会话里**软键盘弹起时**输入框是否被顶走、`visualViewport` 变化后的粘底行为。
3. **输入法上屏**（拼音/中文联想）与 `enterkeyhint=send` 在 Android WebView/壳里的实际行为（Web 只验了 `document.execCommand` 级别的键盘输入回读）。
4. 虚拟列表在 **Android WebView（Chromium 版本低于桌面）**上的行为——尤其 `scrollbar-gutter` 不支持时的槽位回退与横向跳动。
5. **返回键/手势返回**、进程被杀后恢复、后台切回前台时长会话的重新挂载。
6. 导入/导出（05/06 两个入口）在 Android 上的文件选择器、分享面板、剪贴板与大文件（>100 MB）路径。
7. 设置弹窗首启自动打开这一行为在 Android 上的表现（Web 是在 headless 里观察到的），以及 `SecureStore` 在 Android 的实现差异。
8. 深/浅色、系统字体缩放（`fontScale`）对长会话行高与虚拟列表估值的影响。

## 7. 未测边界（本次明确没做）

- 长会话只覆盖「纯文本 35 轮」；未覆盖**图片/代码块/表格混排**、未覆盖「流式回答边生成边滚动」、未覆盖连续拖拽 30 s 以上的稳定性。
- 只测 1 份 10 万字（100 858 字符）；没测 50 万 / 100 万字。
- 只跑 Windows headless Chromium；未跑 Firefox/WebKit，未跑真机。
- 未测内存占用（没有取 `performance.memory` / heap snapshot），只测了 DOM 节点数与帧耗时。
- 未跑 `device` 层之外的安卓用例（本机无 adb 设备；`device` 层 251 ms PASS 属于空跑/跳过口径，不代表真机通过）。

## 8. 改动清单

只新增 3 个文件，**没有改 `src/**`**，也没有改既有用例（`git status --porcelain` 输出即下面三行）：

```
?? tests/e2e/long-session-lib.mjs        10 万字会话生成器（确定性，用例与截图共用同一份）
?? tests/e2e/long-session-100k.test.mjs  新增长会话浏览器实测用例（layer: e2e，自带 dist 守卫，端口 0 自起服务）
?? tests/e2e/screenshots.mjs             截图驱动（非 *.test.mjs，不会被 run-layer 当用例跑）
```

设计取舍一句话：生成器单独抽成非测试文件，是为了让**用例量的**和**截图拍的**是同一份会话——否则会出现「数字是 A、图是 B」的双重证据互相矛盾。本 worktree 里没有 W12-04 的长会话生成器可复用（`tests/unit/chat-context-budget-long-session.test.mjs` 造的是「几百轮短消息的上下文预算」，不是一份 10 万字会话，且会连带拉起 dom-env 替身），所以新写。

## 9. 复现命令

```bash
cd C:/Users/gzb/jingluo-rebuild/05-工作仓库/wt/w12-05

pnpm run build                                              # 出真产物（~1.4 s）
node tests/run-layer.mjs e2e --case tests/e2e/long-session-100k.test.mjs   # 10 万字实测，期望 PASS
node tests/e2e/screenshots.mjs                              # 6 张桌面 + 4 张移动，写到台账目录
node tests/run-layer.mjs e2e                                # 整层（本机预期 PASS 1 / FAIL 2，见 §3）
node scripts/verify-refactor.mjs --only ux                  # 本机预期 SKIP(env)，退出码 2
```

可选环境变量：`DIST_DIR`（换产物目录）、`PORT`（换端口，默认 0 = 系统分配）、`OUT_DIR`（换截输出目录）、`E2E_API_KEY`+`E2E_APP_URL`（`real-upstream` 真跑才需要）。

## 10. 任务书里对不上的一处

任务书要求「先读 `WP-BRIEF.md`」，但**本 worktree 没有这个文件**（`wt/w12-05`、`wt/w12-01`、`wt/w12-04`、`wt/lead` 均无；只有 w8/w9/w10/w11 有）。本报告以任务书正文为规格执行；若 `WP-BRIEF.md` 里另有验收口径（例如截图命名、门禁阈值），需要补发给我再对齐。
