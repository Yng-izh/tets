# W14-02 账号界面交付报告

- 工作包：**W14-02**（账号 UI：登录 / 注册 / 两步验证 / 找回密码 / 资料页 + 登录后会话落地 + 历史额度认领提示）
- 分支：`wp/w14-02`（基线 `8d4de7ea`），**未 push、未触碰 `main` / `integration/p3`**
- 证据等级：**L0 —— 全部证据来自源码、类型检查、静态守卫与纯 Node 单测。没有任何一项在真机 / 模拟器 / 真实网关上跑过。**
- 上游依赖：W13-02 的账号域（`src/features/accounts/**`）与消费网关注入面（`src/infrastructure/providers/**`）—— **本次一行未改**。

---

## 0. 一句话结论

五个账号页面（登录 / 注册 / 两步验证 / 找回或重置密码 / 资料页）连同三态、错误四分类、发码倒计时、
会话安全落地与「0 元不提示」的认领提示全部实现，`36/36` 单测通过、两套 `tsc` 通过、两道架构守卫通过；
**`node tests/run-layer.mjs unit` 有 1 条红**（`capabilities-docs-sync`），原因与处置见 §5.2 —— 不是逻辑错，
是「新增一个 `src/` 文件」与「`docs/capabilities/*.md` 的盘点数字必须跟着加 1」之间的冲突，而 `docs/**` 不在本包写集内。

---

## 1. 页面清单

路由在 `apps/mobile/app/(auth)/`，界面组件在 `apps/mobile/src/presentation/accounts/`（**路由文件只做接线，不写判断**）。

| 页面 | 路由 | 界面组件 | ViewModel | 覆盖子项 |
|---|---|---|---|---|
| 登录 | `app/(auth)/login.tsx` → `/login` | `LoginScreen.tsx` | `loginViewModel.ts` | A1 |
| 注册 | `app/(auth)/register.tsx` → `/register` | `RegisterScreen.tsx` | `registerViewModel.ts` | A2 |
| 两步验证 | `app/(auth)/two-factor.tsx` → `/two-factor` | `TwoFactorScreen.tsx` | `twoFactorViewModel.ts` | A3 |
| 找回 / 重置密码 | `app/(auth)/forgot-password.tsx` → `/forgot-password` | `PasswordResetScreen.tsx`（一屏两态） | `passwordResetViewModel.ts` | A4 |
| 资料 / 账号状态 | `app/(auth)/profile.tsx` → `/profile` | `ProfileScreen.tsx` | `accountStatusViewModel.ts` | C1/C2/C3 |
| 密码输入（共用） | — | `PasswordField.tsx` | —（受控组件） | A5 |

分组布局 `app/(auth)/_layout.tsx` 用 `Stack`（不是 `Slot`）：找回密码是一条三步链路，用户按系统返回
必须能回到上一屏；`Slot` 没有返回栈，返回键会直接退出应用。

**资料页为什么也放在 `(auth)`**：本包写集只覆盖 `app/(auth)/**`，不能新建 `app/(main)/`。
括号分组不进 URL，所以路径仍是 `/profile`；合并时若要挪进主分组只是移动文件，逻辑零改动。

**没有 `(auth)/index.tsx`**：它会与既有的 `app/index.tsx`（聊天工作台）抢同一个 `/`，Expo Router 会直接报冲突。

---

## 2. ViewModel 接口（纯函数，全部 `(state, event) -> state`）

统一四条纪律：**

1. `*ViewModel.ts` 里**没有** `Date` / `Date.now` / `setTimeout` / `setInterval` / `Math.random` / `performance.now`；
   所有时刻由事件的 `nowMs` 带进来（有用例里的静态扫描守着，见 `[13] ViewModel 纯性`）。
2. 判断只有一处：能不能提交 = 拿不拿得到载荷。**载荷为 `null` 就是不许发请求**，屏幕层不许再写第二份 `if`。
3. 状态里只留**错误分类**（如 `'credentials'`），不留服务端错误正文；成功之后清掉密码明文。
4. 不做导航：跳转是路由层的事，ViewModel 只给「意图位」（如 `backRequested`）。

| 模块 | 主要导出 |
|---|---|
| `authValidation.ts` | `EMAIL_PATTERN` `MIN_PASSWORD_LENGTH=8` `VERIFY_CODE_LENGTH=6` `normalizeEmail` `filterVerifyCode` `validateEmail` `validateLoginPassword` `validateNewPassword` `validatePasswordChange` `validateVerifyCode` `validateLoginForm` `validateRegisterForm` |
| `authErrors.ts` | `AuthErrorCategory`（13 类）`LoginErrorGroup`（4 类）`classifyAuthError` `classifyVerifyCodeError` `classifyTwoFactorError` `groupLoginError` `errorCopyKey` `isSilentError` |
| `verifyCodeCooldown.ts` | `VERIFY_CODE_COOLDOWN_MS=60000` `idleCooldown` `startCooldown` `tickCooldown` `cooldownRemainingSeconds` `isCooldownActive` `sendCodeLabelKey` |
| `loginViewModel.ts` | `LoginViewState` `createLoginState` `canSubmitLogin` `loginSubmission` `loginErrorCopyKey` `awaitingTwoFactor` `reduceLogin` |
| `registerViewModel.ts` | `RegisterViewState` `createRegisterState` `canSendCode` `cooldownSeconds` `sendCodeButtonLabelKey` `sendCodeButtonParams` `canSubmitRegister` `registerSubmission` `registerErrorCopyKey` `sendCodeErrorCopyKey` `sendCodeRateLimited` `reduceRegister` |
| `twoFactorViewModel.ts` | `TwoFactorViewState` `createTwoFactorState` `twoFactorSubmission` `canSubmitTwoFactor` `twoFactorErrorCopyKey` `reduceTwoFactor` |
| `passwordResetViewModel.ts` | `PasswordResetViewState`（`step: 'request' \| 'confirm'`）`createPasswordResetState` `resetRequestSubmission` `resetConfirmSubmission` `canSubmitResetConfirm` `resetErrorCopyKey` `sendResetCodeErrorCopyKey` `reducePasswordReset` |
| `accountStatusViewModel.ts` | `AccountViewerState = 'signedIn' \| 'signedOut' \| 'tokenExpired'` `selectViewerState` `selectAccountStatusView` `formatYuan` `selectProfileView` `LOGOUT_OPTIONS` |
| `legacyQuotaClaimNotice.ts` | `ClaimSnapshotLike` `QuotaNotice` `HIDDEN_QUOTA_NOTICE` `toQuotaNotice` `dismissQuotaNotice` `createPostLoginClaim`（`run()` 永不抛） |
| `secureSessionStore.ts` | `SecureKv` `createSecureSessionStore`（实现 `SessionStorePort` + `clearAccount`）`redactSession` `MAX_SECURE_VALUE_BYTES=2048` |
| `accountSession.ts` | `AccountsServiceLike` `asAccountsServiceLike` `createAccountSession` → `signIn` / `signUp` / `switchAccount` / `signOut` / `signOutAllDevices` / `getQuotaNotice` / `dismissQuotaNotice` |
| `accountsRuntime.ts` | `AccountsContainerLike` `AuthExtras` `createAccountScreenDeps` `useAccountScreenDeps` `authExtrasMissing` |
| `authScreenControllers.ts` | `useLoginController` `useRegisterController` `useTwoFactorController` `usePasswordResetController` `useProfileController` `useProfileView`（唯一持有时钟/定时器的层） |
| `authI18n.ts` | `createAuthTranslator('zh' \| 'en')`：读 `src/i18n/fragments/w14-02.ts`，缺键回落 zh，再缺返回 `⟦missing:键⟧` |
| `accountTestIds.ts` | `ACCOUNT_TEST_IDS`（area = `accounts`，由 `@jingluo/ui-native` 的 `testId()` 派生，**不内联字面量**） |

---

## 3. 错误分类表

**核心口径：绝不「一律显示『账号或密码错误』」。** 分类只看 `kind` + `status`；唯一看文案的两处是 403（服务端只给 message）与 400/422 里的验证码提示。

| 服务端事实 | `classifyAuthError` | 登录页四分类 | 界面文案键 | 用户能做的动作 |
|---|---|---|---|---|
| 401 + `invalidCredentials` | `credentials` | **凭据错误** | `auth.error.credentials` | 改邮箱/密码，或去找回密码 |
| `network` | `network` | **网络失败** | `auth.error.network` | 看网络、重试 |
| 5xx / 无状态码的 `server` | `maintenance` | **服务端维护** | `auth.error.maintenance`（明说「这不是你的密码问题」） | 等，或稍后重试 |
| 其余 / `null` | `unknown` | **未知** | `auth.error.unknown` | 重试 + 报障 |
| 429 / `rateLimited` | `rateLimited` | unknown（文案独立） | `auth.error.rateLimited` | 等一会儿 |
| 401 之后提交验证码 | `verification` | — | `auth.error.verification` | 重看验证码 |
| 409 + 注册 / `emailTaken` | `emailTaken` | — | `auth.error.emailTaken` | 换邮箱或去登录 |
| 403 文案含「注册已关闭」 | `registerClosed` | — | `auth.error.registerClosed` | 无（通道关闭） |
| 403 文案含「停用/封禁」 | `suspended` | — | `auth.error.suspended` | 联系客服 |
| `noSession` | `sessionExpired` | — | `auth.error.sessionExpired` | 重新登录 |
| `badResponse` 400/422（非验证码） | `badInput` | — | `auth.error.badInput` | 改输入 |
| `badResponse` 文案含 `unsupported` | `unsupported` | — | `auth.error.unsupported` | 无（本版本没有该能力） |
| `staleResult` | `superseded` | **静默** | （空串，不显示） | 无（结果已被换代丢弃） |

两条负向控制（有用例守着）：

- **5xx 就算 message 写着「邮箱或密码不正确」也必须归 `maintenance`** —— 服务端挂了还说密码错是最恶劣的误导。
- **发码 429 必须与「验证码错误」分开显示** —— 混在一起用户会一直重发、一直被限、永远出不来。

### 三态与余额口径（子项 C）

| 状态 | 标题文案 | 允许账号操作 |
|---|---|---|
| `signedIn` | `auth.status.signedIn` | 是 |
| `signedOut` | `auth.status.signedOut` + `…Detail` | 否 |
| `tokenExpired` | `auth.status.tokenExpired` + `…Detail`（**不写成「未登录」**） | 否，只有「重新登录」 |

- 余额：`formatYuan(12.34) === '12.3 元'`（**元 + 一位小数**）；读不到 → `auth.profile.balanceUnknown`，**不显示 0**；
  界面任何位置都不出现「额度」二字（该词只出现在「历史额度认领」这一处既有名词里）。
- 绑定：`bindingSupported` 缺省 `false`（失败关闭），按钮置灰 + 写明 `auth.profile.bindingUnsupported`
  「当前版本暂不支持绑定」—— **不留可点的死按钮**。

---

## 4. 子项落地对照

### A1 登录
邮箱 + 密码；行内校验（邮箱格式 / 密码非空）；提交中按钮 `busy` + `loginSubmission` 返回 `null`（双重守门，连点只累加
`duplicateSubmits`）；四类错误分四格显示；密码输入有显示/隐藏切换与自动填充提示。

> 登录页的密码校验**只判非空**，不判 8 位：老用户的短密码在服务端是合法的，本地拦死等于把人锁在门外。
> 8 位规则只用于「注册」与「重置密码」。

### A2 注册
邮箱 + 密码 + 验证码；「发送验证码」60 秒倒计时（服务端 5/min）；发码错误**单独一格**（`registerSendCodeError`），
不与「注册」那格混用；倒计时中硬按不发请求，只累加 `blockedSendCodeRequests`；发起**失败不起跳**（服务端已经限流，本地别再罚 60 秒）。

### A3 两步验证
6 位码、`challenge_token` 流程、支持返回。返回是显式意图位 `backRequested`，路由跳完必须 `backHandled` 消费
（不清位会导致「登录页 ↔ 2FA 页」来回弹）。空票据可提交（见 §6 第 1 条）。

### A4 找回 / 重置密码
两步：发码（按邮箱）→ 验证码 + 新密码。与注册共享同一套 60 秒倒计时口径。重置成功后清掉密码明文并提示
`auth.reset.done`「密码已重置，请用新密码登录」。

### A5 密码字段
`secureTextEntry` 默认遮住；`autoComplete`（`current-password` / `new-password`）+ `textContentType` 让系统密码管理器能填充；
`autoCorrect={false}` / `autoCapitalize="none"`；**本域源码零 `console`**（用例静态扫描守着），错误对象只装分类、不装正文。

### B1 token 落地
`secureSessionStore.ts` 实现 `SessionStorePort`，背后是 `expoSecureStoreKv.ts`（**全仓唯一 import `expo-secure-store` 的文件**）。
三份 key 各归各的命名空间：`jingluo.auth.session:<id>` / `jingluo.auth.modelkey:<id>` / `jingluo.auth.index`。
失败路径抛的是**固定文案**（`安全存储操作失败（read）`），不携带任何存储值；`redactSession()` 只说明「有没有 token、何时过期」。
写入前拦三件事：空 token、非法 accountId（含 `:` 等于伪造命名空间）、超过 2 KiB 的值（截断的 JSON 读回来是「会话损坏」，比写失败更难查）。

### B2 登录后认领历史额度
`createPostLoginClaim` 严格按 ①②③④：

1. 开关关着 → **零痕迹返回**（不写指纹、不发请求、不改状态，`steps` 为空数组）
2. 先写设备指纹（失败静默）
3. 再发认领请求（带指纹）
4. 结果落状态

结果 → `toQuotaNotice`：只有 `status==='claimed' && quotaYuan > 0` 才显示「已为你认领历史额度 X 元」，**可关闭**；
`0 元` / 失败 / 开关关着 / 会话换代 → **一个字都不显示**。金额用 `> 0` 判断而不是判断显示文本（0.04 元确实认领到了，
显示成「0.0 元」也仍然提示）。

### B3 切号清缓存
`switchAccount()` 在切换**之后**清上一个账号的缓存（余额 / 卡密 / 消费记录），并且**由本层自己做**、不依赖 W13 service 顺手清
（有用例用「不清缓存的假 service」证明是本层清掉的）。同时验证 **B 自己的缓存原样保留**（不许 `clearAll` 一把梭）。

### B4 退出
- 退出登录：清 token → 清模型 Key → 清缓存 → 提示归零 → 快照回 `signedOut`（路由据此回登录页）。
- 退出所有设备：**先** `/api/v1/auth/revoke-all-sessions`、**再**清本地；吊销失败也照样清本地，并**如实**返回
  `remoteRevoked=false` + `auth.profile.logoutAllFailed`（不假装成功）。未接线时同样如实报失败。

### C 三态 / 资料页 / D i18n
见 §3。i18n 全部在 `src/i18n/fragments/w14-02.ts`（`zh` / `en` 键集合一致，全部 `auth.` 前缀，180 行键值）；
`src/i18n/index.ts` / `zh.ts` / `en.ts` **一行未改**（合并由 lead 做）。

---

## 5. 验收逐条结果

命令在 `C:\Users\gzb\jingluo-rebuild\05-工作仓库\wt\w14-02`（Windows + MSYS bash，Node v22.23.2）逐条**真跑**。

| # | 命令 | 结果 | 证据 |
|---|---|---|---|
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-02-accounts-vm.test.mjs` | **PASS** | `# tests 36 / # pass 36 / # fail 0 / duration_ms 242` |
| 2 | `node tests/run-layer.mjs unit` | **FAIL（1/322）** | `Total 322: PASS 321, FAIL 1, SKIP(env) 0, NODE-SKIP 4; elapsed 126829ms` —— 红的是 `tests/unit/capabilities-docs-sync.test.mjs`，见 §5.2 |
| 3 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS** | 退出码 0，无输出 |
| 4 | `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit` | **PASS** | 退出码 0，无输出 |
| 5 | `node scripts/check-architecture.mjs` | **PASS** | `规则 10 条；扫描 506 个 src 文件（pure/kernel 24，闭包 37，contracts 2）` / `allowlist 放行 0 处` / `check:architecture PASS` |
| 6 | `node scripts/check-module-boundaries.mjs` | **PASS** | `规则 6 条；扫描 src/features 下 15 个 feature / 140 个文件，跨 feature 引用 3 处` / `D08 文档契约违规 0 条` / `check:module-boundaries PASS` |

### 5.1 第 1 条覆盖了什么（13 组，含负向对照）

| 组 | 断言要点 |
|---|---|
| [1] 校验 | 邮箱必填/格式/归一化；登录密码只判非空、注册重置才要 8 位；全空格不算合法邮箱 |
| [2] 四类错误 | 四类文案键互不相同；**5xx 说「密码不正确」也归维护**；403 三分（注册关闭/停用/其余）；429 单列；`staleResult` 静默 |
| [3] 防重复 | 登录/注册/2FA/重置四种表单提交中都拿不到载荷；重复按只累加计数；失败后可重试；成功清密码明文 |
| [4] 倒计时 | 60→59→30→1→0 单调；到 0 重新启用；**发码 429 独立成格**且不污染注册错误格；失败不起跳；验证码只留数字 ≤6 位 |
| [5] 2FA | 5 位不可提交、第 7 位被截掉、错误归 `verification`、维护态不冒充验证码错、返回意图位要消费、空票据可提交 |
| [6] 找回密码 | 发码成功直接进第二步；新密码太短不可提交；成功后清明文；发码限流单列；返回回第一步并清码 |
| [7] 认领 | 开关关→零痕迹；`['fingerprint','claim']` 顺序断言；`>0` 才提示、0/失败/换代都不提示；关闭是终局；切号中断（只走了指纹、请求没发）整体丢弃 |
| [8] 切号清缓存 | 清 A 的余额/卡密/消费记录；**B 的缓存必须还在**；清缓存是本层显式做的（用不清缓存的假 service 证明） |
| [9] 退出 | 清 token / 清模型 Key / 清缓存 / 提示归零 / 快照 `signedOut`；全设备先 `revokeAll` 后 `logout`；吊销抛异常也清本地并报失败；未接线不假装成功；登录成功自动认领、失败不认领 |
| [10] 安全存储 | 读写往返、索引维护、按账号隔离、清 A 不动 B；**三条失败路径的错误文案都不含 token**；脱敏摘要不含 token；拦空 token / 非法 accountId / 超 2 KiB 且失败后不留半条会话 |
| [11] 三态/资料 | 过期态不冒充「未登录」；`formatYuan` 一位小数与 `NaN` 返回 `null`；余额读不到不显示 0；绑定置灰 + 原因；接线后 `bindingSupported:true` 才可用 |
| [12] i18n | `zh`/`en` 键集合一致、全 `auth.` 前缀、≥60 键、四类错误键存在、`auth.profile.balance` 不含「额度」；**本域引用的每个键都能在片段里找到** |
| [13] 静态 | 本域源码零 `console`（含扫描器自证）；`*ViewModel.ts` 无 `Date`/定时器/随机（含负向对照）；不碰 AsyncStorage/IDB/localStorage；源码与用例都不含真实账号特征 |

### 5.2 第 2 条那 1 条红：是什么，为什么，怎么处置

**红的是** `tests/unit/capabilities-docs-sync.test.mjs`（3 个断言：api.md / css.md / host.md 的「扫描范围文件数」）：

```
api.md  扫描范围：actual 592  expected 593
css.md  扫描范围：actual 572  expected 573
host.md 扫描范围：actual 527  expected 528
```

**归因（已用两次对照运行钉死）**：

- 把 `src/i18n/fragments/w14-02.ts` 临时移走再跑同一条用例 → **12/12 全过**；放回来 → 9/12。
- 也就是说，红的原因是「`src/` 下多了一个文件」，而 `docs/capabilities/*.md` 里的盘点数字是按基线那一版数的。
  **新增 1 个 `src/` 文件，这三份文档的数字就必须各 +1**，而我不能改 `docs/**`（写集明令排除，见铁律第 4 条）。
- 这不是逻辑缺陷，也不是我把谁的代码改坏了：`check-architecture` / `check-module-boundaries` / 两道 `tsc` 全绿，
  其余 321 条单测全绿。

**处置（留给 lead，二选一，都在合并步骤）**：

1. 重跑盘点：`node scripts/audit-capabilities.mjs --write`（或文档里写明的那条重算命令）重新生成
   `docs/capabilities/{api,css,host}.md` 的三处计数；
2. 或如果认为 `i18n` 片段不该进审计口径，把 `src/i18n/fragments/**` 加进 `scripts/lib/vendoredPaths.mjs` 之类的作用域排除名单。

我**不建议**为了这条红去改自己写集之外的文件，也不建议把数字手改到文档里假装同步 —— 那样下一次又会漂。

另外：`node tests/run-layer.mjs unit` 会顺带改写 `tests/flaky-registry.json`（不在写集内），
已用 `git checkout -- tests/flaky-registry.json` 还原，**提交内容不含它**。

---

## 6. 未覆盖 / 已知缺口（不许当完成）

1. **未在真机 / 模拟器渲染过一行**。全部页面只有类型检查与静态守卫背书；布局、深色模式、刘海屏安全区、
   键盘遮挡、iOS 密码自动填充面板**都没看过**。`ZERO_INSETS` 是**缺省值而不是估算值**：真机上应由路由层传
   `useSafeAreaInsets()`，这一步合并时接。
2. **未对真实网关登录过**。干净的单测只证明「给定这个错误体，界面这样分类」。
   `test@example.com` / `Example123!` 从未发向任何服务端；派单里提到的那个测试账号**从未被输入过**，
   也不出现在任何源码、fixture、报告或提交里（有用例 `[13] 没有把真实账号密码写进本域源码或用例` 守着）。
3. **`challenge_token` 拿不到**：W13 的 `ConsumeAuthGateway.login()` 只接受 `loginWithTwoFactor` 入参方向的票据，
   **不会**把服务端返回的 `challenge_token` 透到返回值里。所以 2FA 页面的票据只能从外部带进来
   （路由查询参数），为空时按「邮箱 + 6 位码」提交。这是上游现状，不是本包漏做；要根治需在 W13 的 `login()` 返回值里加票据字段。
4. **网关扩展面（发码 / 2FA / 找回 / 重置 / 吊销全部会话）在本包里接不上**：
   `assembleFeatureContainers` 对外只暴露 `container.features.accounts.service`，`ConsumeAuthGateway`
   实例没有出口，而 `apps/mobile/src/shell/**` 不在写集内。因此 `AuthExtras` 恒为 `null`，
   这五个动作在真机上点下去会显示 `auth.error.unsupported`「当前版本暂不支持」—— **失败关闭，不是假成功**。
   接线只有一步：合并时把网关塞进 `AccountScreenDeps.extras`（`accountsRuntime.ts` 已留好挂点）。
5. **`SessionStorePort` 的装配**：本包交付了 `expo-secure-store` 实现（`secureSessionStore.ts` + `expoSecureStoreKv.ts`），
   但 W13 `accounts` 端口里那份 store 由 `featurePorts.ts` 注入（不在写集内）。合并时须把它换成这里的实现，
   否则「token 只进 SecureStore」只在本层成立、在 service 那一侧不成立。
6. **登录后的认领在真机上仍是关的**：`createPostLoginClaim` 需要「写指纹 + 发认领请求」两个端口，
   两者都在网关/端口后面；`accountsRuntime.ts` 里 `claim: null`，所以 `getQuotaNotice()` 恒为不可见。
   逻辑与顺序已被单测钉死，但**没在真机上跑过一次认领**。
7. **资料页的余额与绑定状态恒为「读不到」**：`fetchProfile` 同样在网关扩展面上（见第 4 条），
   路由传的是 `profile: null`，所以页面显示 `auth.profile.balanceUnknown` 而不是真实余额。
8. **入口还没挂**：`app/_layout.tsx` / `app/index.tsx` 都不在写集内，`/login` 是一条可达路由但**从主界面点不进去**。
   合并时需要在主界面加一个入口链接（文案 `auth.login.noEntryWired` 已备好）。
9. **无 UI 截图**：AGENTS.md 要求 390 / 360 两个宽度的截图，本次**一张没有**（没有真机/模拟器环境）。
10. **`accountTestIds.ts` 是临时表**：`TEST_IDS`（`w8.*`）归 W8-18，本次不能动，所以用同一个 `testId()` 构造器
    派生了一张本地表（形状仍是 `w8.accounts.*`）。合并后建议并进 `TEST_IDS.accounts`，屏幕层只改一行 import。

---

## 7. 写集自检

改动路径（`git status --porcelain -uall`，全部在允许范围内）：

```
新增  apps/mobile/app/(auth)/{_layout,login,register,two-factor,forgot-password,profile}.tsx
新增  apps/mobile/src/presentation/accounts/**                 (26 个文件)
新增  src/i18n/fragments/w14-02.ts                            (唯一新增的 i18n 文件)
新增  tests/unit/w14-02-accounts-vm.test.mjs
新增  W14-02-REPORT.md                                        (本文件)
```

**未改**：`package.json` / 锁文件 / `src/i18n/index.ts` / `zh.ts` / `en.ts` / `src/features/**` /
`src/infrastructure/**` / `apps/mobile/src/shell/**` / `apps/mobile/app/_layout.tsx` / `docs/**` /
`scripts/**` / `packages/**` / `tests/flaky-registry.json`（跑测试被改写，已还原）。
**未执行**：`pnpm install` / `npm install` / `git push`，未触碰 `main` 与 `integration/p3`。

---

## 8. 证据等级

**L0。** 依据：`docs/TESTING-POLICY.md` 的分级 —— 源码 + 类型检查 + 静态守卫 + 纯 Node 单测属于 L0；
L1 需要真实运行（真机/模拟器渲染），L2 需要真实服务端往返。本包**一项 L1/L2 都没有**，
上表所有 PASS 都只能读作「在这一层、按这些断言，行为是这样的」。
