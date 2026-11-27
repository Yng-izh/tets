# W5-1 报告：P3-i 网络层接线（NetworkPort 接进生产入口 + 关闭 T4 的三个接线缺口）

- **工单**：W5-1（P3-i 网络层接线）
- **分支**：`wp/w5-1`（基线 `integration/p3` @ `1d28ec0d`）
- **worktree**：`C:\Users\gzb\jingluo-rebuild\05-工作仓库\wt\w51`
- **状态**：**DONE_PENDING_REVIEW**
- **改动面**（严格在允许写集内）：
  - `src/services/api/client.ts`（769 → 892 行）
  - `src/services/net/port.ts`（86 → 108 行）
  - `src/services/net/call.ts`（220 → 228 行）
  - `src/services/net/fake.ts`（119 → 125 行）
  - `tests/unit/w5-net-wiring.test.mjs`（新增，244 行 / 8 条用例）
  - 本报告 `02-交付台账/refactor-deliverables/evidence/w5-1-report.md`（新增）
  - **未动**：`src/services/chat/autoTitleQueue.ts`（在允许写集内但本单不需要）、`chat/store.ts`、`backup.ts`、`reply.ts`、`main.tsx`、`db.ts`、`docs/capabilities/*.md`、`limits.ts`、`package.json`、`pnpm-lock.yaml`

---

## 1. 接线前 / 接线后：一次请求的调用链

接线前（P3-c 建成但悬空：`src/services/net/**` 只有契约测试在用）：

```
request(url, init, { timeoutMs })                  ← 唯一出口，自带 AbortController + setTimeout
  └─ fetch(url, {...init, signal: controller.signal})   ← 直连全局 fetch；超时/取消/非 2xx/网页全在这一层手写
  └─ isHtmlResponse(response) → ApiError('protocol','upstream_returned_html')
  └─ !response.ok → status===401 ? markKeyRejected('request') : 0 → readErrorResponse(response)
  └─ 返回原始 Response 给 6 个调用点
```

接线后（端点是 `networkPort`，`api/client.ts` 是**唯一的接线层**）：

```
request(url, init, { timeoutMs })
  └─ networkPort.fetchStream({ url, method, headers, body, timeoutMs }, { signal })
        └─ web 适配器：beginCall(预算计时器 + 取消合成 + 预取消拦截)
             └─ fetch(url, { ..., signal: guard.signal })
             └─ 失败 → guard.release() + throw guard.classify(error)   ← NetworkError: timeout/aborted/network
             └─ 成功 → RawResponse{status, headers, body}
        └─ settleStream(guard, raw)
             ├─ hadBody = raw.body !== null            ← G4：底层有没有正文，只有这一层看得见
             ├─ wrapBody(raw.body ?? 空流, guard)      ← 正文读取失败统一成 NetworkError；cancel 真断连
             ├─ 非 2xx → readPreview(≤8KiB) → NetworkError('http-status', {status, headers, bodyText})
             └─ 2xx → guard.clearBudget() → { status, headers, body, hadBody }
  └─ 取消判定：callerSignal?.aborted ? throw callerSignal.reason（AbortError） : ↓
  └─ 非端口错误（例如响应对象畸形炸出的 TypeError）原样上抛，不伪装成 network
  └─ apiErrorFromNetwork(NetworkError) → 按 NETWORK_ERROR_KINDS 翻成 ApiError
        └─ http-status → httpStatusError()：① html 判定 ② 401 记账 ③ readErrorText 取文案/upstreamCode
  └─ toResponse(portResponse) → new Response(hadBody ? body : null, { status, headers })   ← G4 的还原点
  └─ isHtmlResponse(response) → ApiError('protocol','upstream_returned_html', 摘要)
  └─ 返回 Response 给 6 个调用点（协议没变，调用点一行都没改）
```

**为什么还原成 `Response` 而不是让调用点改协议**：`request()` 有 6 个调用点，全部按 `Response` 用
（`client.ts` 内部的校验 Key / 上传 / 删除附件 / 两条流式路径，外部 `updateManifest.ts:223`、
`chat/autoTitle.ts:308`、`api/embedding.ts:177`、`api/speech.ts:26/:57`）。接线只该换「谁去发请求」。
这层薄适配换来的是：下游 `.ok` / `.status` / `.statusText` / `.text()` / `.json()` / `.body` 语义不变，
`autoTitle.ts:274` 与 `client.ts:518/:579` 那三处 `!response.body || !contentType.includes('text/event-stream')`
守卫继续有效（见 §3 G4）。

**没有接线的一处（有意）**：`probeProvider` 仍是双通道自带传输（原生 `CapacitorHttp` / Web `fetch`）。
理由写在代码注释里：端口只有 Web 适配器，改了会把原生端的连通性探测打回 CORS；它的 401 记账
（`markKeyRejected('probe')`）本来就在端口外层，G2 要的「记账在端口外」在两条链路上都成立。
这是本单唯一的**已知残余风险**，见 §6。

---

## 2. G2（高）：401 的 `markKeyRejected` 必须在端口外层，且接线后仍然生效

**缺口**：T4 链路 5-g 实测——P3-c 的端口没有任何副作用钩子。如果把 401 处理写进端口，端口就会
依赖 store / 诊断 / Key 状态；如果不写，接线后「Key 被判失效 → 停止自动探测」整条链静默失效。

**修法**（三层一起钉住）：

| 位置 | 做法 |
| --- | --- |
| `src/services/net/port.ts:9-17` | 文件头写明两条分层约定：「端口无副作用，401 由调用方处理」「端口只管网络与字节，SSE 语义不在端口里」 |
| `src/services/api/client.ts:358-379`（`httpStatusError`） | 401 记账放在**端口外层的接线层**：`if (error.status === 401) { markKeyRejected('request') }` |
| `tests/unit/t4-error-mapping.test.mjs` 5-g（既有，未改） | 四个 net 文件里不许出现 `markKeyRejected\|keyRejection`；`client.ts` 里两个 stage 必须在 |

**顺序没有变**：html 判定仍在 401 之前，因此「网关返回一张 401 HTML 报错页」依旧落
`protocol`/`upstream_returned_html`，**不会**被记账成 Key 失效（与改动前 `isHtmlResponse` 在
`!response.ok` 之前判定一致）。

**回归证据**：`tests/unit/w5-net-wiring.test.mjs` 用例 1（改前端口接线若把记账接丢，这条红）。

---

## 3. G4（中）：`settleStream()` 把 `response.body === null` 归一成空流，会让守卫变死代码

**缺口**：端口契约要求 `body: ReadableStream<Uint8Array>`（永不为 null），所以 `settleStream` 用
`raw.body ?? emptyBody()` 兜底。接线后 `!response.body` 恒为 false —— `client.ts:518`/`:579` 的
「200 但没有正文 / 不是 SSE」落 `protocol` 的分支会变成死代码，「上游给了 200 却什么都没给」会被
当成「0 帧空流」甚至「空回答」。

**修法**：端口多回一个 `hadBody: boolean`（`raw.body !== null`），接线层据此把 body 还原成 null。

| 位置 | 内容 |
| --- | --- |
| `src/services/net/port.ts:76-90` | `NetworkStreamResponse.hadBody: boolean` + 为什么不能只看 `body` 的说明 |
| `src/services/net/call.ts:190,203` | `const hadBody = raw.body !== null`，随响应一起返回（注释说明不是包装后的流） |
| `src/services/net/fake.ts:21,96` | `FakeResponse.hadBody?: boolean`：fake 适配器也能造「200 + 没有正文」，不再只有真 fetch 能复现 |
| `src/services/api/client.ts:346-350`（`toResponse`） | `new Response(response.hadBody ? response.body : null, ...)` —— 还原点 |

**两条路各有测试**（帧计数那条也在）：

| 现场 | 结论 | 用例 |
| --- | --- | --- |
| 200 + 响应体为 null（`new Response(null, {status:200})`） | 落 `protocol`，不是 `stream_empty`、更不是空回答 | `w5-net-wiring` 用例 4 |
| 200 + 有响应体但 0 帧 | `kind='interrupted'` + `code='stream_empty'`（帧计数路径） | `w5-net-wiring` 用例 5 |
| 端口层：两种现场的 `hadBody` 分别是 false / true | `hadBody` 语义本身 | 用例 2（web 适配器）、用例 3（fake 适配器） |

---

## 4. G5（中）：`NetworkErrorKind ↔ ApiError.kind` 的显式映射表

**缺口**：7 个 `ApiError.kind` 里有 3 个（`stream` / `interrupted` / `idle`）在端口没有落点，
反向上端口的 `aborted` 在 `ApiError` 里没有对应 kind，`protocol` 的 html 半边也没归属。没有一张
显式表，接线时这类错就靠猜。

**表（`src/services/api/client.ts:122-128`，`NETWORK_ERROR_KINDS`）**

| NetworkErrorKind（端口） | ApiError.kind | 落点 / 说明 |
| --- | --- | --- |
| `network` | `network` | 连不上、读失败（`beginCall.classify` 兜底档） |
| `timeout` | `timeout` | 建连预算到点；文案要带秒数，走 `requestTimedOut(timeoutMs, detail)` |
| `http-status` | `http` | 非 2xx；状态码分档仍由 `api/errors.ts` 的 `classifyStatus` 做（401/402/413/429） |
| `protocol` | `protocol` | 响应体不是约定格式（如 JSON 非法）；**html 半边**在接线层判，`code='upstream_returned_html'` |
| `aborted` | **`null`（不进 ApiError）** | 见下 |

**反向：三个「端口没有、由上层定」的 kind（`src/services/api/client.ts:136`，`UPPER_LAYER_API_KINDS`）**

| ApiError.kind | 谁产 |
| --- | --- |
| `stream` | 上游在 SSE 流里回的错误帧：`streamMessage` / `streamOpenAIMessage` 判定后直接抛（`new ApiError('stream', ...)` 保留） |
| `interrupted` | 流没走到 `message_stop`（含 0 帧的 `stream_empty`，`code='stream_empty'`） |
| `idle` | 正文阶段连续没有新数据 → 接 `sse.ts` 的 `StreamIdleTimeoutError`（#150），`streamMessage` 的 catch 翻成 `idle` |

**`aborted` 的选择与理由：取消不进 ApiError。**
`request()` 在端口抛 `NetworkError('aborted')` 时，先看 `callerSignal?.aborted`：是就
`throw callerSignal.reason`（fetch 的 AbortError 同形），不是才走映射。三条理由：

1. **口径没变**：改动前「调用方取消」也是原样抛 fetch 的 AbortError，`api-request-timeout` 断言
   `error.name === 'AbortError'`；
2. **上层按 `signal.aborted` 判定「用户主动停止」**（`chat/store.ts` 的 stopped 分支），不是按
   `ApiError.kind`；给它造一个 kind 会多出一条没有消费者的分类；
3. **不能混进「接口失败」**：`classifyApiError` / `describeReply` / 重试策略都只认 ApiError，
   把取消包装成 `network` 会让「用户点了停止」被提示成网络异常（`chat-stream-interrupt` 有反例断言）。

映射表完整性由 `w5-net-wiring` 用例 6 机械校验：5 个端口档 + 3 个上层档**正好**覆盖 7 个
`ApiError.kind`（漏一个 = 有人产了没人接，多一个 = 有人接了没人产），且表内不许一码多投。

---

## 5. 门禁与回归（原始退出码）

命令均在本 worktree 根目录执行；`node_modules` 是 PowerShell junction 指向主仓。
**改 src 之后先 build 再跑测试**（否则黄金回归会报陈旧产物）。

| 门禁 | 命令 | 退出码 |
| --- | --- | --- |
| 构建 | `DIST_OUT=dist-standard node scripts/build.mjs` | **0**（`[build] OK dist-standard/ 已生成`，rspack 689ms） |
| 类型 | `npx tsc --noEmit` | **0** |
| Lint | `npx oxlint src` | **0**（`Found 0 warnings and 0 errors.` / 278 files / 100 rules） |
| 架构 | `node scripts/check-architecture.mjs` | **0**（10 条规则，260 文件，allowlist 仍 `{ARCH-UI-NO-INFRA:9, ARCH-PURE-NONDET:1}`，无新增条目） |
| 测试布局 | `node scripts/check-test-layout.mjs --strict` | **0**（孤儿 0 / 命名 0 / 落位 0 / fixture 散放 0 / 失真 0） |
| 测试重复 | `node scripts/check-test-duplication.mjs` | **0**（逐字重复 0 组，标题跨层 0） |
| 阈值 | `node scripts/check-limits.mjs` | **0**（9 文件，未收敛 0 处；`client.ts` 的唯一豁免 `1000` 仍是 1 次） |
| 本单用例 | `node --import ./tests/helpers/injected.mjs tests/unit/w5-net-wiring.test.mjs` | **0**（8 pass / 0 fail） |

必绿回归（逐文件跑，全部 `exit 0` / `# fail 0`）：

| 用例 | 通过数 | 退出码 |
| --- | --- | --- |
| `p2-7a-request-assembly` | — | 0 |
| `p2-7b-wait-hint-controller` | — | 0 |
| `p2-7c-stream-outcome` | 15 | 0 |
| `p2-7d-attachment-plan` / `p2-7e-chat-plans` / `p2-7e-chat-usecases-store` | — | 0 |
| `p2-chat-pure-no-platform` / `p2-contracts-no-platform` / `p2-messages-pure` | — | 0 |
| `p2-no-cycle-api-i18n` / `p2-no-cycle-chat-limits-app` / `p2-sessions-pure` / `p2-view-inject` | — | 0 |
| `p3c-network-port` | 22 | 0 |
| `p3c-sse-contract` | — | 0 |
| `openai-adapter` | — | 0 |
| `stream-idle-timeout` | 4 | 0 |
| `chat-stream-interrupt` | 5 | 0 |
| `auto-title-stream` | — | 0 |
| `api-request-timeout` | 7 | 0 |
| `upstream-html-classify-434` | 5 | 0 |
| `key-rejection-303` | 4 | 0 |
| `domain03-provider-probe-matrix` | 22 | 0 |
| `chat-retry-retryable` / `quota-exhausted` / `model-invalid-copy` / `thinking-adapters` / `official-error-classify` | — | 0 |
| `t4-net-seam` | 5 | 0 |
| `t4-error-mapping` | 7 | 0 |

**已知红（不是本单造成，且已用 `git stash` 前后对照确认）**：

```
tests/unit/capabilities-docs-sync.test.mjs              exit 1
  not ok 3 - api.md 的按 API 分项表覆盖全部命中的 API 且计数一致   expected 15 / actual 16
  not ok 4 - api.md 逐条命中表行数对不上                          expected 54 / actual 55
  not ok 2/5/8 - api.md / css.md / host.md 统计表与复算不一致
```

对照方法：`git stash push -u` → 跑同一条命令 → **同一组 `not ok`、同样的 15/16、54/55** → `git stash pop`
（恢复后 `sha1sum src/services/api/client.ts` = `be54d4d7c01517f300b624e77d511e0bdb4924b7`，与变异前一致）。

**没有任何既有断言被放宽、没有新增豁免**：`t4-net-seam` 的 `!response.body || !contentType.includes('text/event-stream')`
仍恰好 2 处（`client.ts:518`/`:579` 未改，`autoTitle.ts` 的守卫也没动），`t4-error-mapping` 的
`ApiErrorKind` 仍是 7 档原序，`port.ts` 仍写 `body: ReadableStream<Uint8Array>` 且无 `| null`。

---

## 6. 变异自证（真破坏 → 真变红 → 原样还原）

两处都是先备份、`sed` 就地破坏、跑用例、再 `cp` 还原并用 `sha1sum` 对齐。

**变异 1（G2）**：把 `httpStatusError` 里的 401 记账摘成注释

```
$ sha1sum src/services/api/client.ts
be54d4d7c01517f300b624e77d511e0bdb4924b7  src/services/api/client.ts
$ grep -n "MUTATION-1" src/services/api/client.ts
374:    // MUTATION-1: markKeyRejected('request') 被摘掉
$ node --import ./tests/helpers/injected.mjs tests/unit/w5-net-wiring.test.mjs
not ok 1 - [G2] 401 经端口之后仍然记一次「Key 已失效」，stage=request
# pass 7
# fail 1
TEST_EXIT=1
```

**变异 2（G4）**：把 `toResponse` 的 `response.hadBody ? response.body : null` 改回 `response.body`

```
$ node --import ./tests/helpers/injected.mjs tests/unit/w5-net-wiring.test.mjs
not ok 4 - [G4] 200 + 响应体为 null 的流式请求落 protocol，不会被当成「空回答」
# pass 7
# fail 1
TEST_EXIT=1
```

**还原**：

```
$ git stash pop / cp /tmp/client.orig2.ts src/services/api/client.ts
$ sha1sum src/services/api/client.ts
be54d4d7c01517f300b624e77d511e0bdb4924b7  src/services/api/client.ts   ← 与破坏前逐字节一致
$ node --import ./tests/helpers/injected.mjs tests/unit/w5-net-wiring.test.mjs   → exit 0（8 pass）
```

---

## 7. 未覆盖 / BLOCKED（不许写成通过）

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 真网络下的 SSE 空闲超时（#150，45000ms 真等待） | **NOT_RUN** | 单测用短阈值 + 桩流复现（`stream-idle-timeout` 绿），但「真上游挂住 45 秒」只有真网才成立，本单不跑真网 |
| 真机 / WebView 83 上的流式长回答 | **BLOCKED** | 需要真设备与真 Key；本 worktree 无设备、无私钥，只能给单测与构建证据 |
| 原生端 `probeProvider` 走 `CapacitorHttp` 的 401 记账 | **NOT_RUN（既有覆盖）** | 由 `domain03-provider-probe-matrix` 的 native 分支断言覆盖，非本单改动面 |
| 错误正文 > 8KiB 时的 `http` 文案 | **已知边界** | 端口只回 `BODY_PREVIEW_LIMIT` 预览，超长错误页的 JSON 会被截断 → 文案退回原文。错误页不会到 8KiB，未单独测 |
| `probeProvider` 未接端口（有意保留双通道） | **按设计** | 见 §1 结尾；残余风险：探测链路与 `request()` 的错误口径仍是两套（探测不产 ApiError，只产 `reason`） |

---

## 8. 一句话残余风险

`request()` 之外只剩 `probeProvider` 一条自建传输（原生必须走 `CapacitorHttp`），所以「网络口径唯一」
还差这一条；它不产 `ApiError`、只产 `reason`，接线收益低而原生回归风险高，建议单开一单（`NetProbe` 端口 +
原生适配器）再收口。
