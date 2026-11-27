# accounts（F05 账号域）

登录 / 注册 / 退出 / 刷新 / 绑定第三方身份。**没有 UI**，只有端口 + 纯状态机 + 一个服务外壳。

## 文件

| 文件 | 作用 |
| --- | --- |
| `types.ts` | 契约。`token` 槽与 `modelKey` 槽是**两个类型**，合成一个就会串号 |
| `ports.ts` | 注入端口：`AccountGateway`（网络）、`SessionStorePort`（持久化）、`AccountCachePort`（账号级缓存）、`CancelScope` |
| `pure/sessionMachine.ts` | 纯状态迁移 + `epoch` 世代校验。**不读时钟、不用随机数、不用 globalThis** |
| `pure/selectors.ts` | 纯 selector。缓存键、是否已登录、模型 Key 是否属于当前账号……`nowMs` 全部当参数传入 |
| `accountCache.ts` | 带归属的账号缓存（切号清上一个人的派生数据，含 owner=null 的共享条目） |
| `service.ts` | `login` / `register` / `refresh` / `bind` / `logout` / `switchAccount` / `setModelKey` |

## owner（负责人）

W8-08。端口增删必须同步 `tests/unit/w8-08-feat-commerce-account.test.mjs` 与 05 §4 的 F05 行。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 入口 | 说明 |
|---|---|---|
| 登录 / 注册 / 刷新 / 绑定 | `createAccountsService(deps)` → `login` / `register` / `refresh` / `bind` | 网关三态（`ok` / `failed` / `cancelled`）分开处理；取消不是错误 |
| 退出 / 切号 | 同上：`logout(accountId?)` / `switchAccount(accountId)` | 先 `cancelAll()` → 再换代 → 最后清缓存与落库 |
| 模型 Key | 同上：`setModelKey(sourceId, key \| null)` | 只走 `writeModelKey`；未登录抛 `AccountError('noSession')` |
| 初始快照 | `emptySessionSnapshot()` / `createInitialSnapshot()` | 调用方拿不到「隐式默认快照」 |
| 状态机（纯） | `applySignedIn` / `applySignedOut` / `applySwitchedIn` / `applyIdentity` / `applyTokenRefresh` / `applyModelKey` / `applyFailure` / `beginTransition` / `isStaleEpoch` / `emptyModelKeySlot` | 纯迁移 + `epoch` 世代校验，不读时钟、不用随机数 |
| 选择器（纯） | `selectIsSignedIn` / `selectAccessToken` / `selectTokenSlot` / `selectTokenRemainingMs` / `selectNeedsRefresh` / `selectModelKey` / `selectSessionFingerprint` / `selectCacheNamespace` / `selectSessionSummary` | `nowMs` 全部当参数传入 |
| 缓存 | `createAccountCache(port)` → `AccountCache` | 带归属的账号缓存；切号清上一个人的派生数据（含 `owner=null` 的共享条目） |
| 取消 | `createCancelScope()` → `CancelScope` | `cancelled` 只翻一次；监听顺序即注册顺序 |
| 错误/类型 | `AccountError` / `AccountErrorKind` / `AccountResult`；`AccountIdentity` / `AuthTokens` / `StoredSession` / `SessionSnapshot` / `TokenSlot` / `ModelKeySlot` / `LoginInput` / `RegisterInput` / `BindInput` | `AccountResult` 失败里 `staleResult` 是**正常路径**，不抛异常 |

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| **会话 token 槽**（按 `accountId`） | **本模块**（`SessionStorePort.readSession`/`writeSession`/`dropSession`） | 唯一写者；token 只走这三个方法 |
| **模型 Key 槽**（按 `accountId` + 来源） | **本模块**（`readModelKey`/`writeModelKey`） | 唯一写者；与 token 是**两个命名空间**，谁也不能写另一个 |
| **账号级派生缓存**（会话列表 / 草稿索引 / 首屏数据） | **本模块**（`AccountCachePort.clearAccount` / `clearAll`） | 切号与退出负责清干净，返回实际清掉的条数 |
| 身份 / 凭证真值 | 服务端（经 `AccountGateway`） | 只读；本层不落 `password`、不缓存 Key 明文以外的派生值 |
| 「过期与否」的判定 | 本模块纯 selector（`selectNeedsRefresh(snapshot, nowMs, skew)`） | 刻意**没有时钟端口**：时间由调用方传入 |
| 当前模型选择（来源 + 地址 + 模型） | `models`（F04） | 本模块**不存**，只保管该账号的 Key 槽 |

## 依赖白名单

- **零**外部 import：本目录只用自身文件（`types.ts` / `ports.ts` / `pure/*` 由 `index.ts` 与 `service.ts` 内部引用）。
- 不 import `src/services/**`、其他 feature、`idb`、`@capacitor/*`、`src/app/**` —— 网络、存储、缓存、取消全部注入。

禁止：`services/chat/db.ts`、`store.ts`、`api/client.ts`、任何 `Date.now` / `Math.random` / `setTimeout`
（纯层尤其：`.oxlintrc.json` 与 `pure/` 规则都盯着这一点）。

## 三条不变量（改动前先读）

1. **换代与清理的顺序**：`logout` / `switchAccount` 先 `cancelAll()`，再 `emit` 换代快照（`epoch + 1`），
   最后才清缓存与落库。反过来写会出现「清理期间旧结果看到旧代数 = 当前代数 → 写回」。
2. **旧任务不得回写**：取消是尽力而为（传输层可能已经收完响应），所以每条写入路径在落库**前**再校验一次
   代数；`commitSignIn` 还多一步补偿 —— 代变了就把刚写的 token 删掉。被丢弃的结果返回
   `{ ok: false, error: { kind: 'staleResult' } }`，**不抛异常**（切号不是错误）。
3. **token 与模型 Key 分槽**：token 只走 `writeSession` / `dropSession`；模型 Key 只走 `writeModelKey`。
   `setModelKey` 在未登录时抛 `AccountError('noSession')`（失败关闭：Key 必须挂在某个账号上）。

## 缓存策略

本仓库**没有 TanStack Query**，也没有为这件事加依赖的计划。这里的做法是手写：
`selectSessionFingerprint(snapshot)`（`accountId#epoch#phase`）当缓存键，键变了缓存即失效；
过期判断用 `selectNeedsRefresh(snapshot, nowMs, skewMs)` 这种「nowMs 由调用方传入」的纯函数。

> 接入 TanStack Query 是 **P4 的可选演进**（本包不引入依赖、不改根 `package.json`）。
> 真要接的时候，上面这些 selector 就是 queryKey / staleTime 的现成输入，`epoch` 天然是
> `queryKey` 里那个「切号即变」的部分。

## 测试映射

`tests/unit/w8-08-feat-commerce-account.test.mjs`：

- A13：退出登录时在途刷新结果被丢弃，token 槽与账号缓存一起清空；
- B14：切账号时在途刷新结果被丢弃，目标账号的 token 槽不被覆盖；
- 对照：**不换代**时同一刷新会写回 token 槽（证明丢弃来自代数校验，而不是刷新失效）；
- token 与模型 Key 分槽：改 Key 不动 token、退出清两槽、未登录写 Key 失败关闭。
