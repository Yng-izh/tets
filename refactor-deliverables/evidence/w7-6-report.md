# W7-6：`scripts/perf-bench.mjs` —— G-PERF 的 L0 数据面证据

- **状态**：`DONE_PENDING_REVIEW`（**未自签 PASS**）
- **分支**：`wp/w7-6`（基线 `integration/p3` @ `ac718688`，不合并、不 push）
- **G-PERF 结论**：**仍为 `NOT_RUN`**。本单只把「数据面开销」从「没有入口」推进到「有 n=20 的实测原始数字」；
  17 §11.3 要求的「真实 release 设备原始指标与复测条件」一条都没满足，真机 / 低端机 / 真实 WebCrypto 全部 `NOT_RUN`。

---

## 1. 结论摘要（先看这段，别只看数字）

| 项 | 状态 | 依据 |
|---|---|---|
| `scripts/perf-bench.mjs` 存在且可跑 | ✅ | `node scripts/perf-bench.mjs`，退出码 0，总耗时 **3257.5 ms** |
| 5 条路径各 ≥20 样本 + 3 次热机丢弃 | ✅ | 每路径 `warmup=3` / `samples=20` |
| JSON 机器可读 + `evidenceLevel: 'L0-node'` | ✅ | `--json`，schema 见 §3 |
| 真机 UI 帧率 | **`NOT_RUN`** | 无 release 包、无设备、无帧耗时采集 |
| 真机 IO（真实 IDB / SQLite / 文件系统） | **`NOT_RUN`** | 端口是内存实现 |
| 低端机 PBKDF2 600k | **`NOT_RUN`** | 只有桌面 `node:crypto`，不可外推 |
| 真实 WebCrypto（浏览器/WebView SubtleCrypto） | **`NOT_RUN`** | 本脚本用 `node:crypto` |
| 冷启动 / 首屏可交互 / SSE 首段到 UI / 停止响应 / 滚动锚点 / 内存稳定性 | **`NOT_RUN`** | 全部依赖真机渲染与交互 |
| **G-PERF 门禁** | **`NOT_RUN`** | L0 数字**不**顶替真机证据；脚本自己在 `conclusion.status` 里写死 `NOT_RUN` |

> 本文件里的毫秒数**不能**换算成帧率，也**不能**代表低端机。它们只回答一件事：
> 这些数据面实现在数量级上有没有问题、KEK 缓存到底省了多少。

---

## 2. 环境与复测条件

| 项 | 值 |
|---|---|
| Node | `v22.23.2`（`--experimental-transform-types` 由脚本自己重新拉起一次，见脚本头注释） |
| 平台 | `win32 / x64`，16 核，34 203 402 240 B 内存 |
| 样本数 | 20 / 路径（`--samples` 下限就是 20，低于 20 直接 exit 2） |
| 热机 | **3 次丢弃**（不测 JIT 冷启动） |
| 种子 | `0x5eed1e55`（mulberry32；样本数据**不用** `Math.random`） |
| 分位数 | nearest-rank（升序第 `ceil(p·n)` 个） |
| 标准差 | 样本标准差（n−1） |
| 复测命令 | `node scripts/perf-bench.mjs` / `... --json` / `... --only <id>` / `... --samples 30` |

**注意（诚实标注）**：采样本机同时还有其它 WP 的构建/测试在跑，两次复跑的 P50 会漂到 1.5× 左右（见 §4 的 run A / run B 对照）。
所以这些数字只能当「数量级证据」，**不是**可用来卡阈值的稳定基线。

---

## 3. 实跑原始输出（run A：`node scripts/perf-bench.mjs`，人读表格，原样粘贴）

```
G-PERF 数据面基准（evidenceLevel=L0-node；真机项 NOT_RUN，本表数字不可换算成帧率）
node v22.23.2 / win32 / x64 · 样本 20 · 热机 3 次丢弃 · seed 0x5eed1e55

路径                            样本    P50(ms)     P95(ms)     max(ms)     min(ms)     mean(ms)    ±stddev     heapΔ
--------------------------------------------------------------------------------------------------------------------------
archive-package               20    22.52       29.89       30.03       21.17       23.70       ±2.741      -28597KB
snapshot-reconcile            20    13.28       15.27       17.10       11.95       13.62       ±1.194      1188KB
pbkdf2-kek-cache              20    78.02       82.49       86.56       75.29       78.85       ±2.848      490KB
pbkdf2-kek-cache / cacheHit   20    0.0365      0.0731      0.0777      0.0292      0.0420      ±0.0141     400KB
  ↳ 缓存收益：P50 2137.6× · 单次省 77.986ms · 一代 20 个对象 1560.5ms → 78.7ms
sse-decode                    20    0.4330      0.9500      2.090       0.4180      0.5530      ±0.3810     8847KB
context-window-trim           20    0.000819    0.000864    0.000867    0.000368    0.000773    ±0.000143   829KB

NOT_RUN（真机 / 低端机 / 真实 WebCrypto，一律不给数字）：
  - 真机 UI 帧率（16 §10 持续流式/滚动 ≥55 FPS）
  - 真机 IO（真实 IndexedDB / SQLite / 文件系统读写）
  - 低端机 PBKDF2 600k 派生耗时
  - 真实 WebCrypto（浏览器 / WebView SubtleCrypto）
  - 冷启动至可操作首页 / 首屏可交互 / SSE 首段到 UI / 停止响应 / 滚动锚点 / 内存稳定性

总耗时 3257.5ms
```

### 3.1 五条路径的「量的是什么」（全部走仓库里的真实实现）

| # | 路径 id | 被测实现 | 固定样本 |
|---|---|---|---|
| ① | `archive-package` | `history/zipWriter.ts:writeArchive`（fflate STORE）+ `history/toArchive.ts:toSessionFile` + `history/zipReader.ts:listArchivePaths` / `readArchive`（逐条 CRC 全读） | 1000 条消息 / **500 000** 汉字；会话 JSON **1 738 972 B**；图片 49 152 B；4 个条目 |
| ② | `snapshot-reconcile` | `protection/snapshotBeforeDestructive.ts` → `verifySnapshot.ts`（逐对象 `readObject` + sha256 重算）→ `commit`；`canonical.ts:canonicalBytes / webCryptoSha256` | 24 会话 + 48 附件 = **72 对象** / 1 911 854 B；内存 SnapshotPort（语义同 `idbAdapter`） |
| ③ | `pbkdf2-kek-cache` | `protection/snapshotCrypto.ts:sealSnapshotBlob` + `createSnapshotKekCache`；`DEFAULT_PBKDF2_ITERATIONS`=600 000（单一来源） | 同代固定盐 / 4 112 B 载荷 / `keyVersion=kv-perf-1`；CryptoPort=`node:crypto`（**不带** KDF 结果缓存） |
| ④ | `sse-decode` | `api/sse.ts:readServerSentEvents`（WHATWG 事件流解析） | **206 067 B** / **153 事件** / **7 片**，切点 = `29438, 58876, 88314, 117752, 147190, 176628`（每个切点后一字节都是 UTF-8 续字节 ⇒ 边界确实落在 CJK 3 字节字符中间） |
| ⑤ | `context-window-trim` | `chat/pure/contextBudget.ts:selectRoundWindow` | 1500 轮 / 806–3600 字符/轮 / 共 3 303 498 字符（1 101 166 token）；预算 `120 000 token / 200 轮`；每样本 200 次调用取平均 |

### 3.2 ③ 的缓存收益（本单最有用的一条）

| 场景 | P50 | 说明 |
|---|---|---|
| 首次派生（cold cache，每样本新建缓存） | **78.02 ms** | 真跑一次 PBKDF2-HMAC-SHA256 600 000 迭代，`derived=1 / hits=0`（脚本内断言） |
| 同代 KEK 缓存命中 | **0.0365 ms** | `derived` 不再增加、`hits` 增加（脚本内断言） |
| 收益 | **≈2137×** / 单次省 **77.986 ms** | 由实测 P50 相除，不是估计 |

按实测单次耗时的**算术推导**（不是另采样的样本）：同一代 20 个对象封装，
无缓存 ≈ `78.02 × 20 = 1560.5 ms`，有缓存 ≈ `78.02 + 0.0365 × 19 = 78.7 ms`。
JSON 里该字段标了 `computedFromMeasuredPerCall: true`。

---

## 4. 第二次复跑（run B：`--json`）—— 抖动的如实对照

同机同命令（仅并发负载不同）的 P50 对照：

| 路径 | run A P50 | run B P50 | 漂移 |
|---|---|---|---|
| archive-package | 22.52 | 32.96 | +46% |
| snapshot-reconcile | 13.28 | 19.66 | +48% |
| pbkdf2-kek-cache（derive） | 78.02 | 95.60 | +23% |
| pbkdf2-kek-cache（cacheHit） | 0.0365 | 0.0363 | ≈0 |
| sse-decode | 0.4330 | 1.007 | +133% |
| context-window-trim | 0.000819 | 0.0008 | ≈0 |

**这就是为什么单测里不断言任何绝对耗时阈值**：同一份代码在这台机器上两次跑就能差一倍以上，
写死「P50 ≤ X ms」只会换来一个和实现无关的假红。`performance.json` 里的数字取自 run A。

---

## 5. 脚本本身的自检（不是性能判定）

| 检查 | 结果 |
|---|---|
| `node scripts/perf-bench.mjs` | 退出码 0，总耗时 3 257.5 ms（run A） |
| `--json` 输出可 `JSON.parse` | ✅ |
| `--only sse-decode --samples 20` | ✅ 只返回 1 条路径 |
| `--samples 5` | ✅ 退出码 2（拒绝：<20 的样本报 P95 没意义） |
| `--only nope` | ✅ 退出码 2 |
| 每条路径的样本耗时 | 每次采样都断言 `> 0` 且有限，否则整条路径判失败 |
| ④ 的跨片解码 | 每次采样断言事件数 = 153（分片边界解错就会少事件） |
| ② 的对账闭环 | 每次采样断言走到了 `onVerified`（capture→verify→commit 全通） |
| ③ 的缓存统计 | 每次采样断言 `derived/hits` 落在期望分支（防「缓存没生效却报很快」） |

单测：`node tests/unit/w7-perf-bench.test.mjs` → **6 tests / 6 pass / 0 fail**（约 0.5 s + 内部 3 次全量/单条跑）。
它只断言：脚本能跑通、JSON 结构合规（五条路径 / `L0-node` / `notCovered` / `notRun` / `conclusion=NOT_RUN`）、
样本数 ≥20、`min ≤ P50 ≤ P95 ≤ max`、每条路径耗时非零、缓存命中确实快于首次派生、`--only` 真过滤、`--samples<20` 被拒。
**不**断言任何绝对耗时阈值。

---

## 6. 只改这些文件（写集）

| 文件 | 变更 |
|---|---|
| `scripts/perf-bench.mjs` | **新增**（约 1170 行） |
| `tests/unit/w7-perf-bench.test.mjs` | **新增**（6 个用例） |
| `tests/domain-map.json` | 只加 1 行：`"scripts/perf-bench.mjs": ["tests/unit/w7-perf-bench.test.mjs"]`（domain10） |
| `02-交付台账/refactor-deliverables/performance.json` | **只追加**：`l0DataPlane` 块 + 5 条 `evidenceTier=L0-node` 的 metrics + `counts.L0-node: 5` + `gaps` 3 条 + `lastUpdatedBy/At/Note` + `sources` 1 条。原有字段一个未删未改；`evidenceTier` 仍是 `PARTIAL`，真机项仍是 `NOT_RUN` |
| `refactor-deliverables/evidence/w7-6-report.md` | **新增**（本文件） |

**没动**：`scripts/verify-refactor.mjs`（另一个 WP 在改）、`package.json`（另一个 WP 在改）、`src/**`、`docs/**`。

---

## 7. 交给下一个 WP / 复核者的事

1. **`pnpm test:perf` 的接线在 `package.json`（不在本单写集）**：需要加
   `"test:perf": "node scripts/perf-bench.mjs --json"`。本单交付的是脚本本体与单测，**没有**改 `package.json`。
2. **`scripts/verify-refactor.mjs` 的 `G-PERF` 条目（不在本单写集）**：现在那条带 `notRunReason`
   「本仓库没有 test:perf / 基准夹具入口」。脚本落地后这句理由**已过期**，应由负责该文件的 WP
   改成真正执行 `node scripts/perf-bench.mjs` 并保持 `NOT_RUN`（因为真机项仍未覆盖），
   或在门禁里按 `evidenceLevel` 分层表达「L0 有数、真机无证」。**本单没有碰那个文件。**
3. 若要往 G-PERF 前进，缺的是**设备**不是代码：release 构建 + 至少两台物理设备（支持下限附近一台 + 主流一台），
   按 16 §10 采集冷启动 / 首屏 / 帧耗时 / 内存 / 停止响应 / 锚点，每项 ≥20 次并报 P50/P95。
4. 低端机 PBKDF2 600k 必须在该机上单独量（本条已写进 JSON 的 `notCovered`），**不能**用本单的 78 ms 外推。
