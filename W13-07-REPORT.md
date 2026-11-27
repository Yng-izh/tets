# W13-07 报告：备份保留策略 / 写盘空间预判 / FilePort 备份适配器

- 分支：`wp/w13-07`，基线 `bd08757e`
- 上游口径：2.0.2 `#993` ~ `#1007` 的**用户可感知备份产品行为**（保留几份、空间够不够、备份文件长什么样）
- 工作方式：**没有**新建第二套保护内核。三个子项分别是既有内核之上的策略层（A / B，纯函数）与文件适配层（C，经注入端口）。

---

## 1. 改动清单

| 文件 | 类型 | 内容 |
|---|---|---|
| `src/features/data-protection/retention.ts` | 新增 | 子项 A：`planRetention` / `requiresSafetyBackupBeforeRestore` + 常量（3 / 2 / 5） |
| `src/features/data-protection/writeSpaceJudge.ts` | 新增 | 子项 B：`judgeWriteSpace` / `assertWriteSpaceAllows` / `formatBytes` / 阈值常量 |
| `src/features/data-protection/index.ts` | 修改 | 追加两个模块的 re-export（+ 头注释说明） |
| `src/features/data-protection/README.md` | 修改 | 公开 API 表补 4 个用例；新增「与 `services/chat/protection/**` 内核的边界」表与 W13-07 测试映射 |
| `src/infrastructure/backup/privateDirBackupAdapter.ts` | 新增 | 子项 C：`createBackupSet` / `listBackupSets` / `restoreFromSet` / `pruneByRetention`（+ `sweepTemporaries` / `readStatus` / `createFilePortRename` / `parseManifest`） |
| `src/infrastructure/backup/index.ts` | 新增 | 该目录唯一出口 |
| `tests/unit/w13-07-retention.test.mjs` | 新增 | 14 条 |
| `tests/unit/w13-07-write-space.test.mjs` | 新增 | 11 条 |
| `tests/unit/w13-07-backup-adapter.test.mjs` | 新增 | 9 条 |
| `W13-07-REPORT.md` | 新增 | 本文件 |

未改动的相关文件（工作包允许但本次无需改）：`src/features/history/protection.ts`（导入守卫，与本子项无关）。
`src/services/**`、`docs/**`、`packages/**`、`apps/mobile/**`、`config/**`、`scripts/**` 一行未动。

`node_modules` 的处理：开工时 `require('fflate')` 失败（worktree 无依赖），按 `..\w12-05` 的做法建了
`node_modules` → `..\w12-05\node_modules` 的 **junction**（`fs.symlinkSync(src, dst, 'junction')`；
`mklink /J` 在 git-bash 下没传进参数）。未安装任何包，未改 `package.json` / `pnpm-lock.yaml`。

---

## 2. 三个子项的要点

### A. 保留策略（3 + 2，且豁免当前恢复目标）

`planRetention({entries, keepManual=3, keepSafety=2, protectIds}) → {keep, remove, reasons}`

- **两个桶各自记名额**：`manual`（手动 / 自动）取最新 3，`safety`（恢复前安全备份）取最新 K=2；
  总上限 5 = `MAX_TOTAL_BACKUPS`。安全备份不吃手动的名额，反之亦然（用例逐桶断言）。
- **`protectIds` 是硬豁免**：本次恢复选中的那个备份**永不被删**，而且**不占名额**
  （它在最旧位置时也只是「多留一份」，不会把一份正常备份挤掉）。清理入口 `pruneByRetention`
  还会再挡一次，调用方把 ids 传错也删不掉它（#1005 / #1006）。
- **NaN 时间戳不占最新保护位**：`sort` 里 NaN 的比较恒为 false，直接排序会让它乱序落进「最新 3 份」
  并把真最新的一份挤出去。实现上把时间不可用的条目整段排在可用条目**之后**，且**一个名额都不分**；
  只有被 `protectIds` 命中才保留，`reasons` 记 `timestamp-unusable`。
- **空库 / 丢库不挡死恢复**（#993）：`requiresSafetyBackupBeforeRestore({capturableObjects, datastoreReadable})`
  只在**真有的可备份**时 `required: true`；空库 / 丢库返回 `required: false` + `datastore-empty` /
  `datastore-unreadable`，并给出原因（跳过也留证据，不静默）。
- 纯函数：全序排序（createdAt 降序 + id 升序），不依赖 `Array#sort` 稳定性、不读时钟。
- `reasons` 的代码表写在文件头（`newest-manual` / `newest-safety` / `protected` / `over-manual-quota` /
  `over-safety-quota` / `timestamp-unusable`）。

### B. 写盘空间分级预判（#1002 / #1003）

`judgeWriteSpace({freeBytes, payloadBytes, headroomRatio}) → {kind, message?, freeBytes, payloadBytes, requiredBytes}`

| 情况 | kind | 文案 |
|---|---|---|
| 已知且 `free ≥ payload×1.15` | `allow` | 无（不啰嗦） |
| 已知、写得下但不足 15% 余量 | `allow-with-warning` | 说明余量不足、可能中途失败 |
| 已知且 `free < payload` | `block-insufficient` | 「**空间不足**：需要 X，只剩 Y」 |
| **未知**且 `payload ≤ 8 MiB` | `allow` | 说明查不到空间但量小，照常写 |
| **未知**且 `payload > 8 MiB` | `block-unknown-large` | 「**无法确认**空间是否足够」（**不含**「空间不足」四字） |
| 负载大小本身是脏值 | `block-unknown-large` | 「无法确认…（负载大小未知）」 |

- **只吃注入的 `freeBytes`**，本函数不碰 `navigator.storage.estimate()`：那是本站点 **quota**，
  不是设备剩余空间，会给出「空间充足」的假绿灯（注释里写清了为什么）。
- 阈值写死成常量并注明依据：`UNKNOWN_SPACE_SMALL_PAYLOAD_MAX_BYTES = 8 MiB`
  （本仓单次写入的常见量级；把这一档堵死等于让「存一条笔记」在拿不到 freeBytes 的宿主上永久失败）、
  `DEFAULT_HEADROOM_RATIO = 0.15`（够写但不足余量时给警告而不是拒绝）。
- 「先判空间再落盘」的机械版：`assertWriteSpaceAllows(verdict)`，阻断即抛 `WriteSpaceBlockedError`
  ——返回值可以被 `void` 掉，抛错不会。

### C. 基于 `FilePort` 的跨平台 Zip 备份适配器

产物照抄上游形态：`backups/b-<ts>.zip` / `.attachments.zip` / `.manifest.json` / `status.json`。

- **清单最后写**：顺序固定为 主归档 → 附件归档 → `status.json` → **清单**，每一件都先写 `<名>.tmp`
  再经注入的 `AtomicRenamePort` 改名，清单是最后一个完成改名的文件。`FilePort` 没有 `rename`，
  所以它是**独立必填端口**（不注入就编译不过，而不是悄悄降级成「直接写最终名」）；
  宿主没有原生 rename 时用同模块的 `createFilePortRename(files)`（读→写→删，非原子，但有效性
  从不由「文件存在」判定，见下）。
- **有效性由清单 + 分片对账判定**：`listBackupSets` 只枚举能解析、且主 / 附件归档都在的清单
  （`verifyBytes: true` 时再核字节数与 sha256）；`.tmp` 残留与缺清单的半成品永远看不见，
  解析不了的清单进 `rejected` 并写明原因（不静默丢）。`status.json` 是**提示性**文件，
  记录 `lastAttempt`（含中断的那次）与已落地的集合，从不参与有效性判定。
- **恢复只回读内容**：`restoreFromSet` 先核归档 sha256，再逐条目核长度 + sha256，然后解出
  **正文**（UTF-8）与**原件字节 + MIME** 交回调用方；任何一处对不上就 `checksum-mismatch`，
  不带出半截数据。它**没有**写现场数据的能力（换库归内核的原子恢复入口）。
- 跨平台：只 import `fflate` 与 `type FilePort`，摘要经注入的 `ChecksumPort`（不 import `node:crypto`），
  结构断言钉住不许出现 `expo-file-system` / `react-native` / `@capacitor` / `node:fs`。

---

## 3. 验收结果（逐条真跑）

| # | 命令 | 结果 | 证据 |
|---|---|---|---|
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-07-retention.test.mjs` | **PASS** | `# tests 14 / # pass 14 / # fail 0` |
| 2 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-07-backup-adapter.test.mjs` | **PASS** | `# tests 9 / # pass 9 / # fail 0` |
| 2b | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-07-write-space.test.mjs` | **PASS** | `# tests 11 / # pass 11 / # fail 0`（子项 B 的用例，本包自加） |
| 3 | `node tests/run-layer.mjs unit` | **FAIL（1/305 文件）**，原因不在本包代码 | `Total 305: PASS 304, FAIL 1, NODE-SKIP 4`；红的是 `tests/unit/capabilities-docs-sync.test.mjs`。基线（改动前）同命令为 `Total 302: PASS 302, FAIL 0` |
| 4 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS** | 无输出、exit 0 |
| 5 | `node scripts/check-architecture.mjs` | **PASS** | `扫描 469 个 src 文件（pure/kernel 22，闭包 35，contracts 2）`、`allowlist 放行 0 处`、`check:architecture PASS` |
| 6 | `node scripts/check-module-boundaries.mjs` | **PASS** | `15 个 feature / 121 个文件，跨 feature 引用 3 处`、`D08 文档契约违规 0 条`、`check:module-boundaries PASS` |

### 关于第 3 条的红：与本包逻辑无关，但**本包无权修**

`tests/unit/capabilities-docs-sync.test.mjs` 会用 `src/**` 的**实时文件数**去核对 `docs/capabilities/*.md`
里记的快照数。本包按要求新增了 **4 个 `.ts`** 文件，于是实时清点从 552 / 428 变成 556 / 432，
三处「扫描范围」行对不上：

- `api.md:11`：`552` → `556`、`428` → `432`（`.tsx` 58 / `.css` 45 / `.html` 1 / `.md` 20 不变）
- `css.md:15`：`532` → `536`、`487` → `491`；`css.md:16` 的口径拆分同样要改成 `432 .ts` 与 `= 536`
- `host.md:7`：`487` → `491`

已复算确认**只差文件数、不差命中**：用 `scripts/lib/apiAssumptionAudit.mjs` 现场重算
`filesScanned 556 / total 66 / byVerdict {baseline:27, entry-polyfill:36, uncovered:3}`，与 `api.md` §一
表里的 36 / 27 / 3 **完全一致**，且本包 4 个新文件**没有任何一条被盘点的 API 命中**（`my hits: (none)`）；
`css.md` 的 355 处 / 39 个文件与 `host.md` 的命中分布同理未变。

**修法只有一处、但落在 `docs/**`**，而本工作包的第 4 条铁律明确禁止改 `docs/**`，所以**没有动**，
留成交付/集成步一次性补齐（任何并行包只要往 `src/` 里加文件都会撞到同一条，建议集成步统一复算一次）。
其中 `api.md` 那行前两位数字正好是 `[556, 432]`、`css.md` 是 `[536, …, 491]`、`host.md` 是 `[491]`，
就是失败信息里 `expected` 侧的原值，可直接照抄。

---

## 4. 与既有 `src/services/chat/protection/**` 内核的边界

| 层 | 位置 | 负责 | 不负责 |
|---|---|---|---|
| **内核**（已过 DP-1 / DP-2 / P3-f / P3-i 验收，本包**一行未改**） | `src/services/chat/protection/**`（24 文件）+ `services/chat/backup.ts` | 一致性快照、PBKDF2 600k + AES-GCM 加密归档、墓碑防复活、流式 1s/4KiB 检查点、作用域隔离、恢复安全模式、**快照代**配额（`restoreRetention.ts`：generation / dependsOn / quotaBytes / 受保护点） | 备份**产品行为**：留几份、空间够不够、zip 里放什么 |
| **策略层**（本包 A / B） | `src/features/data-protection/retention.ts`、`writeSpaceJudge.ts` | 保留与空间闸的**判定**，纯函数、无 IO / 无时钟 | 读写任何数据；不认识 IndexedDB 与文件系统 |
| **文件适配层**（本包 C） | `src/infrastructure/backup/privateDirBackupAdapter.ts` | `b-<ts>.zip` 四件套的落盘与回读、清单最后原子提交、条目级 sha256 对账 | 恢复现场数据（只把正文与 MIME 解出来交回调用方，换库归内核的原子恢复入口） |

一句话：**内核管「快照与恢复怎么做到不丢、不假」，本包管「留哪几份、写不写得下、zip 长什么样」。**

为什么「保留策略」有两处实现却不叫两套并存：
- `protection/restoreRetention.ts` 的输入是**快照代**（`generation` / `dependsOn` / `quotaBytes` /
  `protected`），解决的是存储配额与依赖闭包；`retention.ts` 的输入是**用户可见的备份文件清单**
  （`kind` / `createdAt`，容许 NaN），解决的是「最新 3 + 安全备份 2 + 豁免恢复目标」的产品规则。
  两者输入形状、口径、失败语义都不同，混成一个函数会让任一边改口径都动到另一边断言。
- 本包**没有**复制任何加密 / 快照 / 恢复算法；`retention.ts` 与 `writeSpaceJudge.ts` 不 import 内核，
  内核也不认识它们；适配器只 import `fflate` 与 `type FilePort`。
- 装配方向是单向的：**策略层判定 → 适配器执行 → 内核的原子恢复入口换库**。适配器不反向驱动内核。

---

## 5. 未覆盖项 / 已知限制

1. **未在真机验证文件系统行为**（明确结论，不是「应该没问题」）。所有用例跑的是内存 `FilePort` fake
   + 真实 fflate 压缩。以下都只是按契约推理、未经设备验证：
   - Capacitor Filesystem / SAF 下的大文件写、断电/强杀后的 `.tmp` 残留形态；
   - 原生 `renameTo`（SAF 不支持同名覆盖的机型）与 `createFilePortRename` 回退路径的实际耗时与原子性；
   - 附件归档在 Android 低余量设备上的 `ENOSPC` 表现（`commitFile` 会把它归为 `write-failed`，未做重试）。
2. **`freeBytes` 端口未接线**：本包只交付纯判定；原生侧「查剩余空间」的实现（以及不能用
   `navigator.storage.estimate()` 这条纪律）属于后续接线，本次没有新增平台适配文件（`src/infrastructure/platform/**` 禁改）。
3. **策略层还没有调用点**：`planRetention` 尚未接进「备份完成后自动清理」与「恢复后清理」的界面流程；
   `assertWriteSpaceAllows` 还没有接进 URL 导入落盘路径（那些调用点在 `src/services/**`、`src/features/history/**`，
   本包禁改）。当前是「判定可用、接线待做」的状态，不是「已生效」。
4. **`pruneByRetention` 只删文件、不删索引**：本包的备份集合没有独立索引库（有效性只由清单决定），
   所以不存在「删了文件但索引还在」的问题；但也没有「回收站 / 撤销删除」——误删由调用方按 `protectIds` 防。
5. **文案未国际化**：判定与失败文案是中文常量，未走 `src/i18n/**`（禁改）。
6. `status.json` 写在清单之前，因此**最后一次成功创建之后、下一次操作之前**，`status.json` 的 `sets`
   里可能暂时缺最新那一份；有效性判定不受影响（只由清单决定），已在文件头注明。
