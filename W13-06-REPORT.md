# W13-06 报告：公告强制阅读门禁 + 启动检查更新 / 只读闸门

分支 `wp/w13-06`，基线 `bd08757e`。范围：子项 A（公告 `readGate` + 缓存策略 + 远程适配器）、
子项 B（启动检查 + `updateGate` 判定顺序 + 强制更新只读模式）。

## 1. 改动清单

| 文件 | 性质 | 内容 |
|---|---|---|
| `src/features/announcements/readGate.ts` | 新增 | 5 秒强制阅读门禁：纯状态机 + 门禁账 `{ [id]: finishedAt }`，时钟全注入 |
| `src/features/announcements/cachePolicy.ts` | 新增 | 1h TTL 刷新判定、冷启动首帧、失败静默（`unread` 不抹成 0） |
| `src/infrastructure/announcements/remoteAdapter.ts` | 新建目录 | 主备静态站拉取（主失败退备）+ 宽松解析（单行坏标出）+ 失败返 `null`，传输经 `NetworkPort` |
| `src/features/updates/startupGate.ts` | 新增 | `planStartupCheck` / `fetchManifestWithTimeout` / `decideGate` / `decideStartupGate`，判定顺序照抄上游 |
| `src/features/updates/readOnlyMode.ts` | 新增 | `forced` 命中后的只读模式领域入口（白名单动作 + Shell 可读状态） |
| `src/features/announcements/index.ts` | 修改 | 追加 `export * from './readGate.js'` / `'./cachePolicy.js'` |
| `src/features/updates/index.ts` | 修改 | 追加 `export * from './startupGate.js'` / `'./readOnlyMode.js'` |
| `src/features/announcements/README.md`、`src/features/updates/README.md` | 修改 | 公开 API / 数据归属 / 依赖白名单 / 测试映射补齐（D08 文档契约） |
| `tests/unit/w13-06-read-gate.test.mjs` | 新增 | 18 个用例（子项 A） |
| `tests/unit/w13-06-startup-gate.test.mjs` | 新增 | 16 个用例（子项 B + 只读模式） |

未改动：`docs/**`、`apps/mobile/**`、`packages/**`、`src/i18n/**`、`config/**`、`scripts/**`、其他 feature、
`src/services/**`、`src/infrastructure/{storage,platform,providers}/**`、`package.json`、锁文件。

> 前置：worktree 缺 `node_modules`，按 `..\w12-05` 的做法建了 junction
> `node_modules → wt\lead\node_modules`（未执行任何 install，未改 `package.json` / `pnpm-lock.yaml`）。

## 2. 子项 A 要点（公告）

- **两份账互不顶替**：已读表（`index.ts` 的 `AnnouncementReadStore`）与门禁账（`readGate.ts`，键
  `chat-demo:announcement-gate-book`，`{ [id]: finishedAt }`）分开存。按 **id** 记账：「这条已强制读满 5 秒，
  永远不再强制」。`finish` 只在 `canDismiss` 时写账（读不满 5 秒不许自标永久已读），且已存在时保留第一次
  `finishedAt`（幂等）。
- **计时规则写死并测到**（`readGate.ts` 文件头 R1–R4）：累计只取 `tick` 之间的墙钟增量；单次增量 < 0（时钟回拨）
  按 0；`lastTickAt` 单调不减（`max`），因此**回拨不会把 `remainMs` 抬到超过初始 5000**；`accumulatedMs`
  封顶 5000，`canDismiss = remainMs <= 0`。
- **切后台再回来**：`pauseGate` 冻结（后台时间不计入）、`resumeGate` 从当前时刻继续且**累计不清零**
  —— 首页→详情→返回不需要再读一遍 5 秒；冻结期间连点也关不掉。
- **冷启动先吃缓存**：`hydrateFromCache` 首帧就给出条目 + 未读数（`unreadCount` 在领域层一次算完），
  不会出现「红点先消失再出现」。
- **失败静默**：`applyListResult` 在 `ok:false` 时只写 `degraded`，`items` / `unread` / `lastSuccessAt`
  一个都不动 —— 「断网把 3 条未读抹成 0」在结构上做不到；配合既有 `unread: null`（未知而非 0）口径。
- **1h TTL + 页面重新可见**：`shouldRefresh({lastSuccessAt, now, visible})`，`age > 1h` 才算过期
  （59min / 60min 不刷，61min 刷）；不可见不刷；时钟回拨按「新鲜」处理（不狂刷）。`refreshReason`
  是唯一实现，`shouldRefresh` 只是它的布尔投影。
- **远程适配器**：`fetchAnnouncements({network, baseUrls, signal?, timeoutMs?})` 按 `baseUrls` 顺序试，
  第一个能拿到合法载荷的算成功并记下 `baseUrl`（备用站命中要留痕）；单行坏（缺字段 / 级别不认识 / id 重复 /
  非对象）进 `invalid`（带原始下标 + 原因），其余照常给；载荷整体不是条目数组才换下一个 base；
  **全挂返回 `null`、永不抛错**；域名只来自注入的 `baseUrls`，本文件不认识 `fetch`。
  `createAnnouncementPort` 把它包成 `AnnouncementPort`：坏行已被摘掉（上层严格校验照常通过、坏行经
  `lastInvalid()` 上报），全挂时**抛错**让上层降级成 `ok:false / unread:null`（返回 `[]` 会被当成
  「服务端说一条都没有」，正是要防的事；文件内已注明这两层合同的差别）。

## 3. 子项 B 要点（更新闸门）

判定顺序与上游 `updateGate` 逐条对齐，代码里就是 `decideGate` 的语句顺序：

0. `versionCode` 非正整数 → `none`（`invalid-version-code`）。**本机版本读不出来不是「你必须升级」的证据**；
1. 距上次检查 < 6h → `skip-throttled`，**不发请求**、改用快照判定；节流命中却没有快照 → `none`
   （不升级成 `forced`）；时钟回拨按「刚检查过」处理；
2. 拉清单：`fetchManifestWithTimeout` 2.5 秒 `AbortController` 超时，失败分 `timeout` / `network` /
   `manifest` 三档，一律 `none`（fail-open）；
3. 选版本：`evaluateUpdate`（= `policy.ts`，真源 `selectUpdate`）抛错 / 无候选（`up-to-date` /
   `no-installable-variant` / `integrity` / `policy-error`）→ `none`；
4. 档位：`normal` → `none`；`soft` → snooze 判定（窗口内 `none: snoozed`，窗口外 `soft` 并给
   `snoozeUntil = now + 7d`）；`forced` → 进第 5、6 条；
5. 平台：非 Android（web / ios）→ **永不 `forced`**（`forced-platform-not-android`）；
6. 快照时效：来自缓存快照且快照 > 24h（或给不出年龄）→ 不判 `forced`（`forced-stale-snapshot`）；
   同一条快照是 `soft` 时照常展示（可关闭的那一档不受 24h 限制）。

两条刻意取舍都落到代码与用例上：**拉清单失败不回落快照**（`decideStartupGate` 在 `fetch` 分支失败时直接
`fetch-<reason>`，即便快照里有 `forced`）；**不写第二份策略**（`evaluateUpdate` 直接复用，本文件只加
档位 / 平台 / 快照时效 / snooze 四条）。

只读模式（`readOnlyMode.ts`）：只有 `forced` 才 `active`；白名单允许 `read-session` / `export` /
`open-settings`，禁止 `send-message` / `paid-action`，**名单外动作一律禁止（fail-closed）**；
`toShellSnapshot` 给 Shell 一个窄投影（`readOnly` / `reason` / `requiredVersionCode`），不写 UI、不落库。

## 4. 验收结果

| 命令 | 结果 | 证据 |
|---|---|---|
| `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-06-read-gate.test.mjs` | **PASS** | `# tests 18 / pass 18 / fail 0` |
| `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-06-startup-gate.test.mjs` | **PASS** | `# tests 16 / pass 16 / fail 0` |
| `node tests/run-layer.mjs unit` | **PASS（带 1 条基线既有 FAIL）** | 见下 |
| `node node_modules/typescript/bin/tsc --noEmit` | **PASS** | 无输出，exit 0 |
| `node scripts/check-architecture.mjs` | **PASS** | 扫描 470 个 src 文件，10 条规则，allowlist 0 命中 |
| `node scripts/check-module-boundaries.mjs` | **PASS** | 15 个 feature / 123 个文件，D08 违规 0，跨 feature 引用 3 处（既有） |

`node tests/run-layer.mjs unit` 的完整结论：**304 条里 PASS 303 / FAIL 1**。唯一 FAIL 是
`tests/unit/capabilities-docs-sync.test.mjs` —— **基线 `bd08757e` 上就红**（本次改动前先跑过一次基线，
当时 `Total 302: PASS 301, FAIL 1`，同一条用例）。该用例要求同步 `docs/**`，而本工作包按铁律禁止改 `docs/**`，
因此如实记为「基线既有失败、非本包引入」，未伪造 PASS。

（同一轮里有 8 个文件在**合并批次内**先红、随后被 runner 的「单文件重跑」判定为 PASS —— 输出里带
`（单文件重跑，与批内结果不同）`，最终计数以单文件重跑为准；这类批内波动在基线那一轮也出现过一次，
不是本包引入。最终 Total 行是权威结论。）

过程中另修掉一处**本包引入**的红：`gate-negative-controls` 的 N2 lint 正例（干净仓库必须 exit 0）
被 `readOnlyMode.ts` 的 `(string & {})` 触发 `typescript(ban-types)`。已改成 `type ShellAction = string`
并补注释，`tsc` 与 `gate-negative-controls`（10/10）随后全绿。

未覆盖 / 未做：`NOT_RUN` —— 无。真实清单源与真实公告源**未联调**（见下）。

## 5. 未覆盖项（真实清单源 / 公告源未联调）

- **真实公告源未联调**：`remoteAdapter` 只与本地假 `NetworkPort` 跑过（主备回退、坏行、全挂、aborted）。
  真实静态站的载荷形状/缓存头/网关 502 页表现没有实测，`path`（`/announcements.json`）与三种包裹形状
  （数组 / `{announcements}` / `{items}`）是按旧代码与约定推断的。
- **真实更新清单源未联调**：`fetchManifestWithTimeout` 的端口是替身（含「永不 resolve 直到 abort」的超时用例），
  没有对真 `releases.json` 跑过 2.5 秒预算；`updateTier`（`normal|soft|forced`）是本包引入的**清单侧新字段**，
  当前 `services/updateManifest.ts` 的 `parseManifest` 不产出它 —— 发版数据侧何时开始下发档位，需要一条后续工单，
  在此之前所有行都按 `normal` 处理（既不打扰也不锁人，行为安全但闸门不生效）。
- **接线未做**（按包边界）：公告页的 5 秒门禁组件、`visibilitychange` → `pauseGate/resumeGate`、
  `LifecyclePort` 订阅、启动闸门的组合根注入、Shell 侧按钮禁用，都要在 Shell / 后续工作包里接；
  本包只到领域层与适配器层（纯函数 + 可序列化状态）。
- **snooze 存储未接线**：`decideGate` 接受 `snoozeUntil`，但「用户点稍后提醒 → 落哪张表」不在本包范围
  （碰存储会越界到 `src/infrastructure/storage/**`）。
- **未跑**：`pnpm run lint` 未作为独立命令跑过（`gate-negative-controls` 的 N2 正例已覆盖
  `oxlint src rspack.config.ts` 全仓 exit 0）；构建 / 端到端 / 真机均不在本包验收范围。
