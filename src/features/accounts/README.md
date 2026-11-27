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

## 用例

`tests/unit/w8-08-feat-commerce-account.test.mjs`：切号后旧请求结果被丢弃（A13/B14）、
token 与模型 Key 分槽、退出清缓存。
