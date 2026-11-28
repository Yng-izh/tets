# W15-01 交付报告：账号 2FA 挑战票据、网关扩展面（AuthExtras）与历史额度认领接线

- 工作包：**W15-01**
- 分支：`wp/w15-01`（基线 `c35d5b95`），**未 push、未触碰 `main` / `integration/p3`**
- 证据等级：**L0**（源码、两套 `tsc` 类型检查、架构与模块边界静态守卫、Node 注入式单测；未在真机/模拟器或真实线上网关执行）

---

## 1. 背景与解决的问题

在 W13-02 与 W14-02 交付后，账号域与移动端账号界面之间还存在两处断点：
1. **2FA 登录挑战票据（`challenge_token`）断链**：`consumeAuthGateway.login()` 在遇到服务端返回 `{ two_factor_required: true, challenge_token: '...' }`（或 HTTP 200/202/401/403 携带 `requires_2fa` / `code: 'two_factor_required'` / 仅含 `challenge_token` 无 `access_token`）时，会进入 `parseTokenPayload === null` 分支并笼统报错 `badResponse: '认证响应里没有 access token'`；`loginViewModel` 与 `useLoginController` 也未能从 `login` 结果中提取 `challengeToken` 并传给 `/two-factor` 路由与 `twoFactorViewModel`。
2. **`accountsRuntime.ts` 网关扩展面与认领未接线**：`createAccountScreenDeps` 原先硬编码了 `extras: null`、`revokeAllSessions: null`、`claim: null`，并且总是本地新建 `store` 与 `cache`，导致发验证码、两步验证登录、找回密码、重置密码、退出所有设备、资料页 `fetchProfile` 以及历史额度认领无法从容器的 `ConsumeAuthGateway` 与端口真源跑通。

---

## 2. 改动清单

| 文件 | 改动说明 |
| --- | --- |
| `src/features/accounts/types.ts` | 在 `AccountErrorBody` 与 `AccountError` 上增加可选字段 `readonly challengeToken?: string` 与 `readonly twoFactorRequired?: boolean`（保持 `AccountErrorKind` 联合类型不变，100% 兼容既有单测） |
| `src/features/accounts/service.ts` | `toErrorBody` 保留 `AccountError` 上的 `challengeToken` 与 `twoFactorRequired` 字段 |
| `src/infrastructure/providers/consumeAuthGateway.ts` | 新增 `parseTwoFactorChallenge`：在 `login()` 的 2xx 与非 2xx（401/403 等）分支识别 `two_factor_required` / `requires_2fa` / `code: 'two_factor_required'` 或含 `challenge_token`/`challengeToken` 而无 `access_token` 的响应，返回携带 `twoFactorRequired: true` 与 `challengeToken` 的结构化结果，不再误报“认证响应里没有 access token” |
| `apps/mobile/src/presentation/accounts/authErrors.ts` | 新增 `isTwoFactorChallenge` 与 `readTwoFactorChallengeToken` 纯函数，统一识别 2FA 挑战响应并提取票据 |
| `apps/mobile/src/presentation/accounts/loginViewModel.ts` | `LoginViewState` 增加 `challengeToken: string \| null`（与 `twoFactorChallenge` 同步）及 `loginChallengeToken(state)` 选择器；`reduceLogin` 在 `submitFailed` 收到 2FA 挑战时自动写入 `challengeToken`、清空 `errorCategory`，使 `awaitingTwoFactor(state) === true` |
| `apps/mobile/src/presentation/accounts/accountSession.ts` | 新增 `commitTwoFactorSignIn(tokens)`：在 2FA 验证通过后将 `AuthTokens` 写入 `SessionStorePort`、切换/同步会话快照为 `signedIn`，并触发 `PostLoginClaim` 历史额度认领 |
| `apps/mobile/src/presentation/accounts/accountsRuntime.ts` | 扩展 `AccountsContainerLike` 支持 `features.accounts.{gateway, claim}` 与 `ports.features.accounts.{gateway, store, cache}`；检测到 `ConsumeAuthGateway` 时自动构造真实 `AuthExtras`（内部用 `createCancelScope()` 传 `signal`）、接线 `revokeAllSessions` / `claim` / `fetchProfile`，并优先复用容器 `store` 与 `cache` |
| `apps/mobile/src/presentation/accounts/authScreenControllers.ts` | `AuthNavigation.onRequireTwoFactor` 扩展 `{ email, challengeToken }`；`useLoginController` 识别 2FA 挑战并跳转；`useProfileView` 在未显式传入 `profile` 时自动通过 `deps.fetchProfile` 拉取网关资料；`useProfileController` 同步 `session.getQuotaNotice()` |
| `apps/mobile/app/(auth)/login.tsx` | `onRequireTwoFactor` 跳转 `/two-factor` 时将 `email` 与 `challengeToken` 一并编码进路由参数 |
| `apps/mobile/app/(auth)/register.tsx` | 同步 `AuthNavigation.onRequireTwoFactor` 签名，支持携带 `challengeToken` |
| `apps/mobile/app/(auth)/two-factor.tsx` | 支持从路由参数读取 `challengeToken`（兼容 `challenge_token`）并传入 `useTwoFactorController` |
| `tests/unit/w15-01-accounts-2fa-wiring.test.mjs` | 新增 W15-01 专项单测（覆盖子项 A 与子项 B 全链路及负向对照） |

---

## 3. 验收命令与实测结果

在工作区 `C:\Users\gzb\jingluo-rebuild\05-工作仓库\wt\w15-01` 逐条执行：

| # | 验收命令 | 结果 | 输出摘要 |
| --- | --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w15-01-accounts-2fa-wiring.test.mjs` | **PASS** | `# tests 7 / # pass 7 / # fail 0` |
| 2 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-02-account-gateway.test.mjs` | **PASS** | `# tests 10 / # pass 10 / # fail 0` |
| 2b | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-02-consume-http.test.mjs` | **PASS** | `# tests 8 / # pass 8 / # fail 0` |
| 2c | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-02-legacy-claim.test.mjs` | **PASS** | `# tests 10 / # pass 10 / # fail 0` |
| 3 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-02-accounts-vm.test.mjs` | **PASS** | `# tests 36 / # pass 36 / # fail 0` |
| 4 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS** | 退出码 0，零错误 |
| 5 | `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit` | **PASS** | 退出码 0，零错误 |
| 6 | `node scripts/check-architecture.mjs` | **PASS** | `规则 10 条；扫描 510 个 src 文件；allowlist 放行 0 处；check:architecture PASS` |
| 7 | `node scripts/check-module-boundaries.mjs` | **PASS** | `规则 6 条；扫描 src/features 下 15 个 feature / 140 个文件；违规 0 条；check:module-boundaries PASS` |

此外回归了关联门禁：`tests/unit/w8-08-feat-commerce-account.test.mjs`（13/13 PASS）、`tests/unit/w8-18-rn-presentation-vm.test.mjs`（31/31 PASS）、`tests/unit/capabilities-docs-sync.test.mjs`（12/12 PASS）、`scripts/check-endpoints.mjs`（PASS）、`scripts/check-hardcoded-ip.mjs`（PASS）。

---

## 4. 写集与铁律自检

- 未执行 `pnpm/npm install`，未修改 `package.json` 或 lock 文件。
- 未执行 `git push`，未触碰 `main` / `integration/p3`。
- 未修改 `apps/mobile/src/shell/**`、`apps/mobile/app/_layout.tsx`、`apps/mobile/app/(main)/**`、`docs/**`、`scripts/**`。
- 所有修改与新增文件均严格落在 W15-01 写集白名单内。
