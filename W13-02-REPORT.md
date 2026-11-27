# W13-02 交付报告：消费网关适配（HTTP 基座 / 账号网关 / 历史额度认领）

- 工作包：**W13-02**
- 分支：`wp/w13-02`（基线 `bd08757e`）
- 日期：2026-11-28
- 结论：**四个子项全部落地并有用例覆盖；验收 7 条命令 6 条 PASS，1 条因 `docs/**` 计数器漂移而 FAIL（详见 §5.1，需由持有 `docs/` 写权限的人补两处数字）**

---

## 1. 为什么需要这个包

`src/features/accounts/` 此前已有完整契约与状态机（`types.ts` / `ports.ts` / `service.ts` / `pure/sessionMachine.ts` / `accountCache.ts`），但 **`AccountGateway` 没有任何真实实现** —— 全仓 grep `/auth/login` 为空，真实账号（如 W14 要注入的那批）根本登不进来。本包补的就是这一层：把消费网关的 HTTP 翻译成账号域的契约，并顺手把「登录后认领历史额度」这条硬顺序链路做对。

## 2. 改动清单

### 新增

| 文件 | 作用 |
| --- | --- |
| `src/infrastructure/providers/consumeHttp.ts` | 子项 B：可注入的消费网关传输（单飞刷新 + 重放一次 + 60s 预算 + 错误分类） |
| `src/infrastructure/providers/consumeAuthGateway.ts` | 子项 C：`AccountGateway` 的真实实现 + 7 个网关扩展方法 + 用户归一化 |
| `src/infrastructure/providers/legacyQuotaClaim.ts` | 子项 D：历史额度认领（先指纹后请求 + 会话代次守卫，永不抛） |
| `src/infrastructure/providers/index.ts` | 该目录的公开出口（只导出类型与工厂，不导出内部实现细节） |
| `tests/unit/w13-02-consume-http.test.mjs` | 8 条：传输基座（含并发 401 单飞、刷新失败清态） |
| `tests/unit/w13-02-account-gateway.test.mjs` | 10 条：登录 / 401 / 注册设备码 / 403 三种文案 / 忘记密码 / profile / 切号清缓存 |
| `tests/unit/w13-02-legacy-claim.test.mjs` | 10 条：认领顺序 / 零痕迹 / 指纹超时 / 换代丢弃 / 永不抛 / 同代单飞 |

### 修改

| 文件 | 改动 |
| --- | --- |
| `config/endpoints.json` | 子项 A：补上游 2.0.2 的 `consume` / `pay` / `migration` / `update` 四段（照抄 `03-代码快照/upstream-92b87a24/config/endpoints.json`）；`allowedHosts` 增加 `apia.ecsafe.cn`、`allowedPorts` 增加 `443`；`download.primaryBase` 由 `http://62.106.70.167:8888` 改为上游 `https://jingluo.nekoai.com.cn`（`fallbackBase` 仍是 `https://dl.rose7.cn`） |

**未改**：`package.json` / `pnpm-lock.yaml` / `scripts/**` / `docs/**` / `apps/mobile/**` / `packages/**` / `src/i18n/**` / `src/services/**` / `src/features/` 除 accounts 以外的任何模块。`scripts/check-endpoints.mjs` 没有改动（配置结构变化被现有 schema 完全吸收）。

### 关于子项 A 的降级（**需要 lead 决定是否补做**）

要求是「把端点从 1.4.0-beta.10 的裸 IP 改成 `https://apia.ecsafe.cn`」。**这次只做到「新增 2.0.2 网关段」，「三个 1.x 老字段整体搬到新域名」被三个越界约束卡住**：

1. `scripts/lib/endpointsSchema.mjs` 要求 `chatBaseUrl` / `inviteBaseUrl` / `feedbackUrl` **同主机**、且主机 ∈ `allowedHosts`。三个都写 `https://apia.ecsafe.cn` 能过 schema，但……
2. `src/services/diagnostics/fields.ts:201` 的 `endpointKeyFromUrl` **只按 origin 反查 key**，三者同源会让它们全部塌成 `chatBaseUrl`，`tests/unit/diagnostics-log-fields.test.mjs` 用例 D（断言三个 URL 各得各的 key）必红。该文件与该用例都不在本包写权限内。
3. `allowedHosts` 里去掉 `140.210.13.146` 会让 `src/services/invite/{api,bind,rotate}.ts`、`diagnostics/{collector,transport.legacy}.ts`、`components/settings/OursServicesDialog.tsx` 约 7 行**注释**里的老 IP 从「豁免」变「违规」（`check-hardcoded-ip.mjs` 只在主机被豁免时放过注释），同样越界。

所以本包的处理是：**新网关（consume/pay）已指向 `https://apia.ecsafe.cn`，老的三条 1.x 业务地址保持原状**，`allowedHosts` 同时容纳新老主机。后续承接单需要同时动 `src/services/diagnostics/fields.ts`（改成按 path 反查）+ 那条用例 + `src/services/invite/*` 的注释，才能把三个字段一起迁走。

## 3. 四个子项的做法与关键口径

### A. 端点上移

- `consume.baseUrl` / `pay.baseUrl` = `https://apia.ecsafe.cn`，`consume.apiV1Prefix` = `/api/v1`、`gatewayPrefix` = `/v1`，超时 `read 10s / write 20s / redeem 30s`，`migration.enabled = false`（未开通，代码里也据此零痕迹跳过）。
- `download.primaryBase` 换到上游新分发机，`fallbackBase` 不变；`android/app/build.gradle` 的 `DL_BASE_PATTERN`（`https?://host[:port]`）能接受新值，Java / TS / gradle 里依旧零地址副本。
- 落库口径仍只有一个来源：代码里不写任何主机字面量（`check-endpoints` / `check-hardcoded-ip` 双绿）。

### B. `consumeHttp.ts`（传输基座）

导出与要求一致：`ConsumeCallResult<T>` / `ConsumeRequestInit` / `ConsumeTransportDeps` / `ConsumeTransport` / `createConsumeTransport`，另加 `DEFAULT_CONSUME_TIMEOUT_MS = 60000` 与 `joinConsumeUrl`。

- **JWT 只进 header**：`Authorization: Bearer <token>`，不进 URL、不进日志、不进错误 message（用例 [`B1`][`B3`] 断言 token 不出现在 `url` 与结果 JSON 里）。
- **单飞刷新 + 重放一次**：401 先过 `singleFlightRefresh()`（同一时刻只一个刷新 promise，其余 join），成功后**重放一次**且 `retryOn401:false`（防递归）；重放仍 401 ⇒ 判会话真没了。
- **超时**：缺省 60000ms，可被 `ConsumeRequestInit.timeoutMs` 覆盖（`migration` 用 20s）。
- **错误五分类**：`network` / `timeout` / `http`（带状态与解析后的 body）/ `parse`（`NetworkPort` 的 `protocol`）/ `session`（401 且刷新救不回来）。
- **刷新失败即清态**：`onSessionLost()` 只调一次（并发 401 不弹三次「登录已失效」），且**不静默重试**。

### C. `consumeAuthGateway.ts`（`AccountGateway` 实现）

契约 `login/register/refresh/bind` 一字未改（`AccountGateway & {...}` 扩展 7 个方法：`sendVerifyCode` / `loginWithTwoFactor` / `forgotPassword` / `resetPassword` / `fetchPublicSettings` / `fetchProfile` / `revokeAllSessions`）。

- **用户归一化**：`toConsumeUser` 同时吃 `/api/v1/user/profile` 与登录 / 注册体里的 `user`；`id|account_id|user_id`、`display_name|nickname`、`balance|credits` 在这一处收口，数字 id 归一成字符串，认不出来的字段给中性值、**不 throw**。
- **「当前用户」只有 `/api/v1/user/profile`**：用例 `[C6]` 断言不出现 `/auth/me`。
- **401 语义分流**：登录类 401 ⇒ `invalidCredentials`（登录本来没带 token）；带 token 的调用 401 且刷新失败 ⇒ `noSession`。
- **403 三种文案**：`注册通道已关闭…` / `该账号已被停用…` / `当前账号没有执行该操作的权限`（`AccountErrorKind` 没有 `forbidden`，统一落到 `server` + 403）。分类依据是响应体的 `code`/`message` 关键词。
- **注册设备码**：`normalizeDeviceId` 只放行 8–128 字符、`[A-Za-z0-9._:-]`、非单一字符常量、非占位字面量；**非法值整条字段不发**（用例 `[C3]`）。`verify_code` / `invitation_code` / `aff_code` 同样「空值不发」。
- **凭据不入日志/错误/用例**：无任何 `console`；错误 message 全是写死的程序文案；用例里的密码 / token 全是 `pw-fixture-…` / `…-not-a-real-jwt` 这类合成值。唯一的服务端原文透传是**忘记密码成功文案**（上游口径），失败一律归一化成中文文案（用例 `[C5]`）。
- **`bind()` 显式失败**：上游白名单里**没有**绑定端点，不发明 URL，直接回 `badResponse` + 明确文案。
- **刷新身份兜底**：`/auth/refresh` 通常不回 `user`，通过注入的 `readIdentity()` 接回当前身份；都没有则 `badResponse` 失败（不臆造身份）。
- 金额一律**元**、不换算、不缓存（`balanceYuan` 原样读出）。

### D. `legacyQuotaClaim.ts`（历史额度认领）

硬顺序落成代码，顺序不满足就会发出「缺 deviceFp」的请求：

1. **开关关着 ⇒ 立刻返回**：不写指纹、不发请求、不发布状态、不惊动订阅者（用例 `[D2]` 用 4 个计数器钉死「零痕迹」）。
2. **先写设备指纹**：内部 1.5s 上限（`DEFAULT_FINGERPRINT_TIMEOUT_MS`），超时 / 抛错都当「没写成」，`then(v=>v,()=>null)` 兜住避免 unhandled rejection（`[D3]` `[D4]`）。
3. **再发** `claimLegacyMigration`（`POST /api/v1/legacy/claim`，20s，指纹写成了才带 `deviceFp`）。
4. **写进可观察状态**：`subscribe()` + `getSnapshot()`。

**会话代次守卫**：发起时抓 `getSessionEpoch()`；指纹之后、请求之后各校验一次，变了就返回 `superseded` 且**不发布状态、不发请求**（`[D5]` 指纹期间切号不发请求；`[D6]` 请求期间切号丢弃结果 —— A 的额度不许落到 B 的钱包页）。`claim()` **永不抛**（业务失败、传输层抛错都归 `failed`，`[D7]`）；同代并发复用一次执行（`[D8]`）；额度只认服务端给的元，`0` ⇒ `empty`（`[D1b]` `[D9]`）。

## 4. 验收命令逐条结果

| # | 命令 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-02-account-gateway.test.mjs` | **PASS**（exit 0） | `# tests 10 / pass 10 / fail 0` |
| 1b | `… --test tests/unit/w13-02-consume-http.test.mjs` | **PASS**（exit 0） | `# tests 8 / pass 8 / fail 0` |
| 1c | `… --test tests/unit/w13-02-legacy-claim.test.mjs` | **PASS**（exit 0） | `# tests 10 / pass 10 / fail 0` |
| 2 | `node tests/run-layer.mjs unit` | **FAIL**（exit 1） | `Total 305: PASS 304, FAIL 1`；唯一红的是 `tests/unit/capabilities-docs-sync.test.mjs`，原因是 `docs/**` 计数器漂移（§5.1）。基线同命令为 `PASS 302 / FAIL 0`，计数差 3 即本包新增的 3 个用例文件 |
| 3 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS**（exit 0） | 无输出 |
| 4 | `node scripts/check-architecture.mjs` | **PASS**（exit 0） | 规则 10 条 / 469 个 src 文件 / allowlist 0 处 |
| 5 | `node scripts/check-module-boundaries.mjs` | **PASS**（exit 0） | 6 条规则 / 15 个 feature / 跨 feature 3 处（均为既有合法声明）/ 违规 0 |
| 6 | `node scripts/check-endpoints.mjs` | **PASS**（exit 0） | 1088 个代码文件 + 506 个客户端文件，地址零副本 |
| 7 | `node scripts/check-hardcoded-ip.mjs` | **PASS**（exit 0） | 662 个文件，违规 0 处（豁免 `140.210.13.146`, `apia.ecsafe.cn`） |
| 附 | `node node_modules/oxlint/bin/oxlint src rspack.config.ts`（`pnpm lint` 等价） | **PASS**（exit 0） | `0 warnings and 0 errors` / 491 文件 |

## 5. 未覆盖与已知缺口

### 5.1【必须由持有 `docs/` 写权限的人补】能力盘点文档计数

`tests/unit/capabilities-docs-sync.test.mjs` 会把 `docs/capabilities/*.md` 里手写的文件数与实时复算比对。本包在 `src/` 下新增了 **4 个源文件**（`consumeHttp.ts` / `consumeAuthGateway.ts` / `legacyQuotaClaim.ts` / `index.ts`），并引入了 `AbortController` 用法，因此下列数字必红（`docs/**` 在本包写权限之外，故未改）：

- `docs/capabilities/api.md:11`：`共 552 个文件（428 .ts / …）` → **556 / 432**
- `docs/capabilities/css.md:16`：`45 .css + 428 .ts + 58 .tsx + 1 .html = 532` → **432 `.ts` / `= 536`**
- `docs/capabilities/host.md:7,9`：`487` → **491**（`.ts` 428 → **432**）
- `docs/capabilities/host.md` 另有 **总计 / verdict 分布 / 风险分布** 与 **「AbortController」行的命中 / 分类计数** 需要按复算更新（新代码里 `consumeAuthGateway.ts:459` 有 `new AbortController()`：账号域的 `CancelSignal` → 传输层 `AbortSignal` 的桥）。

我在本地**临时**改过 api/css/host 的数字验证过这条路径（`api.md` 那条断言改完即转绿），**随后已 `git checkout -- docs/` 全部还原**，仓库里没有 docs 改动（`git status docs/` 为空）。改完跑 `node tests/run-layer.mjs unit --case tests/unit/capabilities-docs-sync.test.mjs` 即可看到剩下要改的具体 `actual / expected`。

### 5.2 未接真网络 / 未真机验证

- 所有用例用的是**注入式假 `NetworkPort`**，**没有**对 `https://apia.ecsafe.cn` 发过任何真实请求：真实网关的字段名（`display_name` / `balance` / `deviceId` 大小写）、`403` 实际 `code` 字面量、`2fa` 的 `challenge_token` 形状都按上游 2.0.2 快照与命名习惯推断，**需要用 W14 注入的真实测试账号打一次冒烟**。首次联调建议先跑 `fetchPublicSettings` + `fetchProfile` 两条只读接口。
- `login` / `register` 响应若**不带 `user`**，身份回落到「规范化邮箱当 `accountId`」（同一邮箱稳定，不臆造昵称）。真实网关联调后如果发现服务端有更稳定的 `user.id`，应改为强制要求 `user`。
- 未在真机 / 浏览器上验证（本包是纯逻辑层，无 DOM、无界面改动）。

### 5.3 显式不支持

- `bind()`（手机号 / 微信绑定）：上游白名单没有绑定端点，返回明确失败而不是打一个不存在的路径。接入绑定需要在 `config/endpoints.json` 与白名单里先加端点。
- `legacyQuotaClaim` 的 `migration.enabled` 当前为 `false`：功能未开通，走「零痕迹」分支。

### 5.4 接线尚未发生

本包**只提供**适配器与工厂，没有把它们接进 `src/app` 的依赖装配点（该装配点在 `src/features/accounts` 之外）。接线方需要：

```ts
import { createConsumeTransport, createConsumeAuthGateway } from '../infrastructure/providers/index.js'
import { createAccountsService } from '../features/accounts/service.js'

const transport = createConsumeTransport({
  network,                         // src/services/net/ 的 NetworkPort 实现
  baseUrl: endpoints.consume.baseUrl,
  readAccessToken: () => sessionStore.readAccessToken(),   // 每次现读，不要缓存一份到内存
  refreshOnce: async () => gateway.refresh(rawRefreshToken, signal).then(...) || null,
  onSessionLost: () => accountsService.logout(),           // 清态 + 回登录页
})
const gateway = createConsumeAuthGateway({
  transport,
  readIdentity: () => accountsService.getSnapshot().identity,
  readDeviceId: () => deviceFingerprint.read(),
})
```

## 6. 一句话总结

账号域以前只有契约没有实现，现在有了：**传输基座把 401 单飞刷新 / 重放一次 / 超时 / 错误五分类做对，账号网关把身份与 403 三种文案归一，额度认领把「先指纹后请求 + 换代丢弃」的硬顺序钉死**；28 条新用例全绿，7 条验收命令 6 绿，唯一的红是 `docs/capabilities/*.md` 里需要跟着补的 4 个文件计数（本包无 `docs/` 写权限）。
