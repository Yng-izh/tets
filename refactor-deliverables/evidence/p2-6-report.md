# P2-6 执行报告：收拢 chat 纯函数到 `pure/`

- 基准：`bad889fa`（独立 worktree `D:\all_project\_wt_p2-6`，分支 `refactor/p2-6`）
- 范围依据：`refactor-deliverables/audit/modules.md` §4 第 5 点
- 方法：**严禁重写**。只用 `git mv` 逐字搬移，搬完用 `git diff -M HEAD` 核对差异只在 import 相对路径行，原位留一行 `export * from './pure/xxx.js'`。

## 1. 逐文件判断

| 文件 | 处置 | 依据 |
|---|---|---|
| `requestBody.ts` | **移入** `pure/requestBody.ts` | 只 import `../api/providers.js`（→ `../../api/providers.js`）与 `../api/types.js`（type-only）。`providers.ts` 继续依赖 `internalBuild.ts`，两者均无 DOM/IDB/Capacitor/i18n/store。`git mv` 后与 HEAD 相比仅 2 行 import 路径从 `../api/` 改为 `../../api/`，其余逐字节一致 |
| `contextBudget.ts` | **移入** `pure/contextBudget.ts` | 原 `:23` `import { LIMITS } from '../limits.js'` 按 lead 指示**不改 limits.ts**，`git mv` 后原样改成 `'../../limits.js'`（多一层目录），其余逐字节一致。`limits.ts` 本身无平台依赖（只依赖 `chat/history/importLimit.ts` 的一个常量） |
| `reply.ts` | **留原位**，不动 | import `./contextBudget.js`、`./types.js`、`./latestReminder.js`、`../api/types.js`；`latestReminder.ts` 依赖 `../../i18n/index.js`（`translate`）与 `../settings.js`（Locale 类型），命中守卫禁止项 `import:i18n`。未做任何改写，contextBudget 已移走后 `reply.ts` 仍从旧位 re-export 的 `./contextBudget.js` 导入，行为不变 |
| `streamNotice.ts` | **留原位**，不动 | `:1` `import type { TranslationKey } from '../../i18n/index.js'`，命中 `import:i18n` |
| `waitStage.ts` | **留原位**，不动 | `:1` `import type { TranslationKey, TranslationMessage } from '../../i18n/index.js'`，命中 `import:i18n`；且依赖同样留原位的 `streamNotice.ts` |
| `autoTitleQueue.ts` | **留原位**，不动 | `:17` `import { classifyApiError } from '../api/errors.js'` → `errors.ts:1` `import { ApiError } from './client.js'` → `client.ts` 直接 `import { Capacitor, CapacitorHttp } from '@capacitor/core'`（`client.ts:688-690` 的平台分支），传递闭包命中 `import:@capacitor` |

4/6 文件因真实平台依赖（i18n 或经 `errors→client` 传递到 `@capacitor/core`）留在原位，未做任何重写，只是确认后不动。

## 2. 旧入口 re-export

```
src/services/chat/requestBody.ts    → export * from './pure/requestBody.js'
src/services/chat/contextBudget.ts  → export * from './pure/contextBudget.js'
```

`store.ts`、`reply.ts` 等调用方的 import 路径未改，均通过旧入口透传，`store.ts` 未触碰。

## 3. 新增守卫测试

`tests/unit/p2-chat-pure-no-platform.test.mjs`：

- 对 `src/services/chat/pure/` 下文件做**直接依赖**扫描（import 说明符命中 `react`/`idb`/`@capacitor`/`store`/`i18n`/`polyfills`，或源码命中 `window.`/`document.`/`localStorage`/`sessionStorage`/`indexedDB`/`navigator.`/`Capacitor` 全局）；
- 再沿相对 import 求**传递闭包**（含 `../../api/providers.js`、`../../api/internalBuild.ts`、`../../limits.js`、`chat/history/importLimit.ts` 等），闭包内同样零命中，且断言闭包确实扩展出了 pure/ 之外的文件（防止扫描器空转）；
- 负向自证：14 条内置违规样本逐条必须被扫出，3 条干净样本（含注释里出现 `window.kept` / `document.body` / `{type:'document'}` 字面量）必须零命中，并对真实闭包临时注入一行 `@capacitor/core` + `window.location` 验证确实会被抓到。

单独运行：`node tests/unit/p2-chat-pure-no-platform.test.mjs` → 5/5 通过。

## 4. docs/capabilities 计数同步

`capabilities-docs-sync.test.mjs` 对 `src/**` 文件总数做实时复算断言；新增 `pure/requestBody.ts`、`pure/contextBudget.ts` 两个 `.ts` 文件使总数 +2（`.ts` 263→265，其余 `.ts/.tsx/.html` 217→219）。按该测试本身的口径（断言实时复算 == 文档登记值）同步更新了三份文档的扫描范围行，**未改动任何测试断言逻辑**：

- `docs/capabilities/api.md:11`：263→265 个文件，160→162 个 `.ts`
- `docs/capabilities/css.md:15-16`：262→264 个文件，160→162 个 `.ts`（`.css`/`.tsx`/`.html` 不变）
- `docs/capabilities/host.md:7,9`：217→219 个文件，160→162 个 `.ts`

命中总数、分类分布、按 API/能力分项统计均未变（两个新文件只用 `requestGates`/`LIMITS` 等既有导出与基础语法，不引入任何被盘点的浏览器 API）。

## 5. 全部命令与退出码

| 命令 | 退出码 |
|---|---|
| `node scripts/test-fast.mjs`（基线，首次，未重建 dist-standard） | 1（黄金套件因 `dist-standard/` 陈旧 + playwright 并发资源竞争 FAIL，详见下） |
| `npx tsc -p tsconfig.json` | **0** |
| `npx oxlint src rspack.config.ts` | **0**（0 warnings/errors，219 files） |
| `node scripts/test-fast.mjs`（重跑，dist-standard 已就位） | **0**（tsc PASS 1617ms；unit-fast PASS 166/166，43.9s；golden PASS 10/10，12.0s；合计 57.6s，预算内） |
| `node --import ./tests/helpers/injected.mjs tests/unit/capabilities-docs-sync.test.mjs` | **0**（12/12） |
| `node tests/unit/p2-chat-pure-no-platform.test.mjs` | **0**（5/5） |
| `node tests/unit/thinking-adapters.test.mjs` | **0** |
| `node tests/unit/context-budget.test.mjs` | **0** |
| `node tests/unit/chat-wait-stage.test.mjs` | **0** |
| `node tests/unit/chat-wait-notice.test.mjs` | **0** |
| `node --import ./tests/helpers/injected.mjs tests/unit/limits-config.test.mjs` | **0** |
| `node --import ./tests/helpers/injected.mjs tests/unit/chat-context-budget-long-session.test.mjs` | **0** |
| `node --import ./tests/helpers/injected.mjs tests/unit/chat-prefix-stability-345.test.mjs` | **0** |
| `node tests/which.mjs --self-test` | **0** |

说明：首次 `test-fast` 的黄金套件失败是环境问题（`dist-standard/` 首次构建触发 + Playwright 并发跑 10 条用例时 Chromium profile 临时文件 `EBUSY`），与本次代码改动无关；按 lead 指示 `DIST_OUT=dist-standard node scripts/build.mjs` 重建产物后，第二次整条 `test-fast` 全绿，退出码 0。

`tests/which.mjs` 对 pure/ 新路径与两处旧入口的分析：四个改动文件均未命中 `RULES`/自动反查/同目录兄弟规则，统一回落到 `src/` 兜底（`src/ 下未命中任何映射规则 → 回落 unit + integration 全量`）——这是该脚本对任何未登记路径的既有行为，不是本次改动引入的缺口；守卫测试文件本身被正确识别为「改动用例本身只跑它自己」。

## 6. 范围确认

- 未改动 `store.ts`、UI、`db.ts`、迁移代码。
- 未改动 `limits.ts`（按 lead 指示，`contextBudget.ts:23` 对 `limits.ts` 的依赖方向维持 bad889fa 现状，只是搬移后改了相对路径深度）。
- `docs/capabilities/*.md` 的改动仅为 `capabilities-docs-sync.test.mjs` 要求的文件计数同步，未改动该测试文件本身。
