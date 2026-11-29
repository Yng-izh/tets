# Phase 1 验收报告（机器可读证据）

> **本文件只记录机器可读证据**：每条验收项的最终判定只能来自真实命令的**退出码 + 产物文件 + 输出摘要**。
> `PENDING` **不等于**通过，它只表示"尚未采集证据"；任何项不得以"看起来没问题""仅在 Mock 上跑通""人工观察正常"代替证据。
> 判定为 `BLOCKED` 的项必须写清三件事：**阻塞原因 / 复现命令 / 缺失的证据文件**，否则该行视为无效。
> 依据：`docs/architecture/FILE-STORAGE-DECOUPLE-PLAN.md` §六（5 层漏斗）；基线见 `decouple-baseline.json`（HEAD `fdf703f`）。

**图例**：`PENDING` 未采集 / `PASS` 有证据且达标 / `FAIL` 有证据但不达标 / `BLOCKED` 因前置缺失无法执行（须写原因）。
**命令可用性**：本表命令以当前仓库 `package.json` 为准；标 ⏳ 的条目属于 Phase 1 交付物（`check:deps`、`check:mono` / `check-mono-boundaries.mjs` 为 Phase 1 新增），在对应门禁落地前该行只能记 `PENDING`，不得记 `PASS`。

---

## Layer 1：静态类型、构建与架构门禁（全量 0 违例）

| # | 验收项 | 执行命令 | 通过标准 | 证据文件 | 状态 |
|---|---|---|---|---|---|
| 1.1 | 全仓类型检查（strict 全开） | `pnpm run type && pnpm --filter @jingluo/mobile run typecheck && pnpm -r run typecheck` | 三步均 exit 0，0 TS 错误 | `layer1-typecheck.log` | PENDING |
| 1.2 | 架构与包边界门禁 | `pnpm run check:architecture && pnpm run check:module-boundaries`；Phase 1 起追加 `&& pnpm run check:mono` ⏳ 与 `&& pnpm run check:deps` ⏳ | 全部 exit 0；`ALLOWLIST` 条目数 = 0；`ALLOW_MAX = 0`；负向 fixture 全部由红转绿 | `architecture-gate.json` | PENDING |
| 1.3 | 重复实现与仓库卫生门禁 | `pnpm run check:dup-impl && pnpm run check:hygiene && pnpm run check:identity && pnpm run check:endpoints` | 四步均 exit 0 | `layer1-hygiene.log` | PENDING |
| 1.4 | Web 产物与低内核兼容 | `pnpm build && pnpm run check:legacy && pnpm run check:bundle-target && pnpm run check:matrix` | 全部 exit 0；`dist/` 内 grep 不到 `expo-`、`*Fake*`、`memoryDriver` 字样 | `perf-and-bundle-report.json` | PENDING |
| 1.5 | Android APK 出包链 | `./build-apk.sh && pnpm run check:keystore` | debug 包成功产出且 `cap sync android` 无报错；keystore 门禁 exit 0 | `layer1-apk.log`、`android/app/build/outputs/apk/debug/*.apk` | PENDING |
| 1.6 | Mobile Metro/Hermes 打包 | `pnpm --filter @jingluo/mobile exec expo export --platform android` | 成功生成 JS/Hermes bundle，输出中 0 条 `Unable to resolve` | `layer1-metro-export.log` | PENDING |

## Layer 2：跨端同套件合同测试（Repository + FilePort + Backup）

> 同一套合同测试文件必须对 **三个真实实现** 全部通过；只跑单一实现不算通过。

| # | 合同套件 | 执行命令 | 实现矩阵（必须全覆盖） | 通过标准 | 状态 |
|---|---|---|---|---|---|
| 2.1 | `SessionRepository` + `AttachmentRepository`（`contract-c10-tri-storage-parity`） | `pnpm run test:contracts` | ①Web IDB ②Mobile SQLite（真 SQLite/Expo）③Memory Fake | 会话/消息树/分支/置顶/未知字段 `payload` 字节级无损往返；跨分支共享附件引用计数准确（删父/子会话不误删仍被引用原件）；高版本 `schemaVersion` 失败关闭 | PENDING |
| 2.2 | `FilePort` + `ContentAddressedStorePort`（`p3d-file-port-contract` 升级版） | `pnpm run test:contracts` | ①Web IDB ByteStore ②Native Expo FileSystem ③Memory Fake | 绝对路径 / `..` / `//` / `\` / `:` / NUL / 超长 全部抛 `invalid_path`；写入先 staging 再原子 rename；跨账号 `scopeId` 物理隔离；损坏文件回读检出 `hash-mismatch` | PENDING |
| 2.3 | `DocumentParserPort`（`w13-04-parsers`） | `pnpm run test:contracts` | `txt` / `docx` / `pdf` | 缓存键 `(sha256, parserVersion)` 命中准确；加密/损坏/超限/不支持/PDF 无能力严格返回 5 类机器码，**绝不返回空字符串** | PENDING |
| 2.4 | `BackupRepository` + `RecoveryPort` | `pnpm run test:contracts` | ①IDB Snapshot Backend ②PrivateDir FilePort Backend | 未 `commit` 代次不可见；破坏 manifest 或任一对象字节必检出认证/哈希失败；一次性确认票据重放被拒 | PENDING |

## Layer 3：数据安全与故障注入（对齐 `FILE-ENGINE-LAYER.md` §8 & DS01–DS10）

> 固定随机种子、合成 fixture，**禁止使用真实用户数据**；每个注入点须记录种子、复现命令与前后对账清单。

**表 3-A 七个注入边界 × 四类故障**

| # | 注入边界 | 注入方式 | 执行命令 | 通过标准 | 状态 |
|---|---|---|---|---|---|
| 3.1 | 数据库提交 | `kill` / `disk-full` / `corrupt` / `permission-denied` | `pnpm run test:backup`（含 `p3g-` / `p3h-`）+ `pnpm run test:recovery` | 提交前杀进程 RPO=0；无半记录；重放不产生重复 | PENDING |
| 3.2 | 文件发布（staging→rename） | 同上四类 | `pnpm run test:contracts`（FilePort/内容寻址） | 半写文件不可见；`objects/` 内无短写对象；失败后 staging 可回收 | PENDING |
| 3.3 | 快照 commit | 同上四类 | `pnpm run test:backup` | 未完成代次不可用，旧有效点可读，主数据无损 | PENDING |
| 3.4 | 导出完成（归档落盘） | 同上四类 | `pnpm run test:backup`（`import-` / `dp6-`） | 中断导出不产出"看似成功"的归档；临时文件不残留 | PENDING |
| 3.5 | 迁移切换（bridge） | 同上四类 | `pnpm run test:migration` | 切换原子；中断可续传；不重复迁移 | PENDING |
| 3.6 | 密钥轮换 | 同上四类 | `pnpm run test:recovery`（`w5-snapshot-crypto`） | 轮换后旧有效点仍可解密；错误密钥失败关闭 | PENDING |
| 3.7 | 恢复切换 | 同上四类 | `pnpm run test:recovery`（`t4-restore-chain` / `p3f-`） | 恢复前必有 `pre-restore` 快照；journal 可续传；不静默覆盖新增 | PENDING |

**表 3-B 用例组断言映射**

| # | 用例组 | 对应编号 | 执行命令 | 通过标准 | 状态 |
|---|---|---|---|---|---|
| 3.8 | 持久化与 L2 检查点 | B01, B02, DS01 | `pnpm run test:full` | A 类事务 RPO=0；SSE 断流/强杀恢复至最近 1s / 4KiB 检查点，不伪造终态 | PENDING |
| 3.9 | 损坏与并发一致性 | B03, B04, DS03 | `pnpm run test:full` | 禁止静默清库建空库；进入恢复安全模式并保留坏库证据；并发写 0 悬空附件 | PENDING |
| 3.10 | 快照原子性与回退 | B05, B06, B07, DS04, DS05 | `pnpm run test:backup` | 未完成代次不可用；篡改/丢失回退合法旧代次；轮换永删不到最后一个有效点 | PENDING |
| 3.11 | 恢复原子性与防复活 | B08, B11, B12, DS02, DS07 | `pnpm run test:recovery` | 恢复前落盘校验 `pre-restore`；切换原子；tombstone 不可复活 | PENDING |
| 3.12 | 安全、隔离与恶意输入 | B13, B14, B21, B22, DS06, DS10 | `pnpm run test:full` | 0 串号 / 0 跨 scope 泄露；Zip Slip、压缩炸弹、同名条目被熔断且不触主库；扫描 0 明文密钥/JWT/正文 | PENDING |
| 3.13 | 跨端主动导出与演进 | B16, B23, B24, E02, E07, E09, E10, DS09 | `pnpm run test:full && pnpm run test:device` | 双向导入 100% 对账；无归档反例明确不可恢复；重复导入不产生重复会话；未知字段无损；伪造成功报告必须被拒绝放行 | PENDING |

> B15 / B18（远端云备份）标注 `DEFERRED_SCOPE`：不执行、不伪造 PASS，在本报告中固定记 `DEFERRED`（非 `PASS`）。

## Layer 4：原地升级迁移与性能容量（真机必测）

**表 4-A Capacitor → Expo 原地升级对账（B09, B10）**

| # | 验收项 | 执行命令 | 通过标准 | 状态 |
|---|---|---|---|---|
| 4.1 | 旧包写入合成数据 | `./build-apk.sh`（旧版基线 APK）+ 真机安装并写入合成数据（IDB v12–v15 路径 + 缺原件合法态 + 多分支消息 + 设置/草稿 + 100MB 附件） | 合成数据集生成且 sha256 清单落盘 | PENDING |
| 4.2 | 覆盖升级与强对账 | `./build-apk.sh` 出新包 → 真机覆盖安装 → `pnpm run test:device` | 迁移前后记录数、ID、父子分支树、可用原件 `sha256`、正文、设置语义 **100% 一致** | PENDING |
| 4.3 | 升级前快照可恢复 | `pnpm run test:backup && pnpm run test:recovery` | 升级前固定快照真实可恢复，保留期 ≥ 30 天 | PENDING |
| 4.4 | 中断与磁盘不足重试 | `pnpm run test:migration` + 真机中断演练 | 中途强杀/磁盘不足重试不产生重复数据，可续传 | PENDING |

**表 4-B 性能与容量门槛（B20 / §10）**

| # | 验收项 | 执行命令 | 通过标准 | 状态 |
|---|---|---|---|---|
| 4.5 | 标准样本（1,000 消息 / 50 万中文字符 / 100MB 附件） | `pnpm run test:perf` | 迁移耗时主流设备 ≤ 60s（超标须有真实进度与断点恢复，完整性零妥协） | PENDING |
| 4.6 | 大附件、大量小文件、10x 样本 | `pnpm run test:perf` | 各场景均产出耗时/内存报告，无 OOM/ANR | PENDING |
| 4.7 | 恢复 RTO | `pnpm run test:recovery && pnpm run test:perf` | 本地快照损坏恢复 RTO ≤ 5 分钟；主动加密归档恢复 RTO ≤ 15 分钟 | PENDING |
| 4.8 | 反复备份/恢复与 20 次进出大对话 | `pnpm run test:perf` | 无 OOM / ANR；记录磁盘峰值与 RSS/PSS | PENDING |
| 4.9 | 低磁盘空间 | `pnpm run test:perf` | 只清可重建缓存与过期非依赖备份；不删用户正文；空间不足安全降级提示 | PENDING |

## Layer 5：最终放行 Checklist（硬门槛）

| # | 交付物 | 生成命令 | 通过标准 | 状态 |
|---|---|---|---|---|
| 5.1 | `architecture-gate.json` | `pnpm run check:architecture && pnpm run check:module-boundaries`（Phase 1 起 `&& pnpm run check:mono` ⏳ `&& pnpm run check:deps` ⏳） | 全 0 违例；负向控制全部拦截成功 | PENDING |
| 5.2 | `contract-parity-report.json` | `pnpm run test:contracts` | IDB / SQLite / Memory 仓储与 FilePort / Parser / Backup 合同 100% PASS | PENDING |
| 5.3 | `data-safety-matrix.json` | `pnpm run test:backup && pnpm run test:recovery && pnpm run test:full` | B01–B24（除 B15/B18）与 E02/E07/E09/E10 逐项带注入点、随机种子、复现命令与前后对账清单 | PENDING |
| 5.4 | `upgrade-reconcile-report.json` | `./build-apk.sh` × 2 + `pnpm run test:device` | Android（及 iOS）真机旧包→新包原地升级 100% 对账日志与截屏/hash 证据 | PENDING |
| 5.5 | `perf-and-bundle-report.json` | `pnpm build && pnpm run check:legacy && pnpm run check:bundle-target && pnpm run check:matrix && pnpm run test:perf` | Web `dist/` 无 `expo-*`/Fake 泄漏；100MB 附件迁移与备份恢复耗时/磁盘峰值实测 | PENDING |
| 5.6 | `doc-and-ownership-check` | 人工核对 `packages/{contracts,core,infrastructure,testing}` 各模块 `README.md` 与 `AGENTS.md` 红线同步 | 四个包边界文档齐备且与 §2.2 依赖矩阵一致 | PENDING |

---

**放行规则**：Layer 1 → 5 顺序执行，任一层出现 `FAIL` 或 `BLOCKED` 立即停止，不得跳层。任何一项缺证据即视为 `BLOCKED`（阻塞放行），绝不以"看起来没问题"或"仅跑通 Mock"放行。
