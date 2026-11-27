# W5-4 报告：本地快照存储的认证加密与密钥轮换（B13）

- **WP**：W5-4（`t3` 数据安全里**唯一**仍是 `BLOCKED` 的 B13）
- **分支**：`wp/w5-4`（基于 `integration/p3` @ `1d28ec0d`）
- **代码+用例提交**：`5b0184ce`
- **状态**：**DONE_PENDING_REVIEW**（不自签 PASS）
- **证据等级**：**L0** —— 本机没有真机、也没有 Android Keystore / iOS Keychain 后端
  （`package.json` 里没有任何相关插件），全部密码学跑在 Node（两套端口互相对账），
  密钥来源是内存 fake 的 `SecureStorePort`。**这不是真机通过，也不写成真机通过。**
- **执行机**：Windows 11 + Node **v22.23.2**，工作树 `05-工作仓库/wt/w54`
  （`node_modules` 是指向主仓库的 junction；全程**没有** `pnpm install` / `npm install` / `git push`）

---

## 1. 为什么这件事卡着（B13 的原文口径）

`02-交付台账/refactor-deliverables/evidence/t3-data-safety.md` 对 B13 的判定是
**快照存储只有 sha256 完整性校验**：`verifySnapshot` 会把 manifest 与每个对象的摘要重算一遍，
但摘要不是认证 —— 攻击者改完对象重算 `sha256`、改完 manifest 重算 `manifestSha256`，
`ok: true` 照样成立；对象之间互换位置、把上一代的数据放进这一代，也没有任何东西会拦。
**没有 manifest/对象的认证加密，也没有密钥轮换**，所以 B13 = `BLOCKED`。

`P3-g` 已经把"加密归档"这一套做完了（PBKDF2-SHA256 + AES-256-GCM、二级信封、111 字节版本化头部）。
本 WP 的任务不是重新发明，而是**把同一套原语同构地用到本地快照上**。

---

## 2. 复用了 P3-g 的什么（没有第二套 KDF）

| 复用项 | 来源 | 复用方式 |
| --- | --- | --- |
| `CryptoPort`（`getRandomBytes` / `pbkdf2Sha256` / `aesGcmEncrypt` / `aesGcmDecrypt` / `sha256`） | `src/services/chat/history/encryptedArchive.ts` | **直接 import 该类型**，不新定义端口 |
| `MIN_PBKDF2_ITERATIONS` / `DEFAULT_PBKDF2_ITERATIONS` / `MAX_PBKDF2_ITERATIONS`（10 万 / 60 万 / 1000 万） | 同上 | **直接 import 这三个常量**；`snapshotCrypto.ts` 里没有任何迭代次数字面量 |
| 二级信封结构（口令→KEK 包 CEK，CEK 加密内容） | 同上 | 同构：密钥材料 →KEK→ 包裹随机 CEK →CEK 加密单个 blob |
| 头部版本化纪律（魔数 / 头部版本 / 头长 / 算法标识 / KDF 标识 / KDF 参数块长度；未知版本**不跑 KDF** 直接 `unsupported-version`） | 同上 + `history/README.md`「加密归档封装格式」一节 | 同构，见第 3 节 |
| 结构与参数校验**全部先于**昂贵的 KDF；口令口径 NFKC 归一后 UTF-8 | 同上 | 同构（密钥材料按同一口径处理） |
| 错误类别语义（错密钥/篡改同类别同文案，不当密钥预言机） | `EncryptedArchiveError.kind` | 同构：`wrong-key-or-corrupt` 承担 `wrong-passphrase-or-corrupt` 的角色，`unsupported-version`/`weak-params`/`truncated`/`invalid-input` 同名同义 |
| 轮换语义（只重包内容密钥、密文段不动） | `rewrapArchive` | 同构：`rewrapSnapshotBlob`，见第 5 节 |
| 端口替身 | `tests/helpers/p3g-node-port.mjs`（`createNodePort`）、`history/encryptedArchiveWebCrypto.ts`（`createWebCryptoPort`） | 测试里两套端口互相对账，**未修改这些 helper** |
| 密钥来源端口 | `src/services/platform/secureStore.ts`（W4-G 的 `SecureStorePort`） | 直接复用（`get/set/remove/keys` + `SecureStoreError`），未新造端口 |

用例里有一条专门守这件事：`复用 P3-g 的口径：迭代次数常量是同一组，缺省值一致（没有第二套 KDF）`
—— 它断言 history 那边三个常量仍是 10 万/60 万/1000 万，且本层的密钥位置只有约定的两个逻辑 key。

新增文件只有两个（**`history/**` 一行未改**）：

- `src/services/chat/protection/snapshotCryptoTypes.ts`（类型、端口、常量；零运行时依赖）
- `src/services/chat/protection/snapshotCrypto.ts`（实现；只 import 上面两个模块的类型/常量）
- `src/services/chat/protection/index.ts`：**只加一行导出**

---

## 3. 头部格式与版本化纪律

魔数 ASCII `JLENCSNP`（`4a 4c 45 4e 43 53 4e 50`），与 ZIP 的 `PK`、归档的 `JLENCARC` 都不冲突。

| 偏移 | 长度 | 字段 | 说明 |
| --- | --- | --- | --- |
| 0 | 8 | `magic` | `JLENCSNP` |
| 8 | 2 | `headerVersion` | =1；未知值 → `unsupported-version` |
| 10 | 2 | `headerLength` | = `117 + K + S`（K=密钥版本字节数，S=subject 字节数） |
| 12 | 1 | `cipher` | =1 `aes-256-gcm` |
| 13 | 12 | `contentNonce` | 内容 GCM 的 IV |
| 25 | 4 | `generation` | 快照代数（u32，进 AAD） |
| 29 | 4 | `plainLength` | 明文长度（u32） |
| 33 | 1 | `kdfId` | =1 `pbkdf2-sha256` |
| 34 | 1 | `kdfParamsLen` | =20（4 迭代次数 + 16 盐）；换 KDF 时按长度走，不硬编码偏移 |
| 35 | 1 | `keyVersionLen` | K ∈ [1, 64] |
| 36 | 1 | `subjectLen` | S ∈ [1, 96] |
| 37 | K | `keyVersion` | 密钥版本标识（`[A-Za-z0-9][A-Za-z0-9._-]*`） |
| 37+K | S | `subject` | 对象 id（manifest 记录写 `manifest`） |
| 37+K+S | 4 | `iterations` | PBKDF2 迭代次数；< 10 万 → `weak-params`，> 1000 万 → `unsupported-version` |
| 41+K+S | 16 | `salt` | 每信封随机 |
| 57+K+S | 12 | `wrapNonce` | 包裹 CEK 的 IV |
| 69+K+S | 48 | `wrappedCek` | AES-256-GCM(KEK, CEK‖16B tag) |
| 117+K+S | n-头长 | `ciphertext‖tag` | AES-256-GCM(CEK, 明文) ‖ 16B tag |

- **内容 AAD** = `magic ‖ u16(版本) ‖ u8(算法) ‖ contentNonce ‖ u32(代数) ‖ u32(明文长度) ‖ u8(S) ‖ subject`
  —— 与归档同一条纪律：**不含**密钥版本/迭代次数/盐/包裹 nonce，所以轮换不必重加密内容。
  `subject` 用的是**调用方给出的存储位置**（不是头部自带的那份），于是"把 A 的密文挪到 B 的位置"必然失败。
- **包裹 AAD** = 头部 `0 .. headerLen-48` 的全部字节 ‖ 内容 tag —— 把包裹与"这一份密文"绑死，
  头部任何一位被改、内容 tag 被改，包裹就解不开。
- 结构与参数校验全部先于 KDF：截断 / 版本 / 算法 / KDF / 头长一致性 / 长度字段 / 迭代上下限，
  任何一条不过都不跑 PBKDF2。头部长度必须与 `117+K+S` 精确相等，密文长度必须等于 `明文长度+16`。
- 版本化纪律：布局要变 → 提 `headerVersion`；只换算法或 KDF → 置新标识位，老实现按标识拒绝而不是误读。
  未知 `headerVersion` 一律 `unsupported-version`（升级路径：Argon2 之后按 P3-g 的同一套标识位机制接进来）。

**API**（`src/services/chat/protection/snapshotCrypto.ts`，经 `index.ts` 导出）：
`sealSnapshotBlob` / `openSnapshotBlob` / `rewrapSnapshotBlob` / `isSealedSnapshot` /
`describeSealedSnapshot` / `snapshotContentDigest` / `createSnapshotKeyRing` / `SnapshotCryptoError` +
`SNAPSHOT_KEY_VERSION_STORE_KEY` / `SNAPSHOT_KEY_MATERIAL_PREFIX` / `SNAPSHOT_MANIFEST_SUBJECT`。

**可选能力**（不破坏既有路径）：密钥环里没有当前版本（`snapshot.keyVersion` 缺省）时，
`sealSnapshotBlob` 原样返回明文字节、`openSnapshotBlob` 对非信封字节原样返回 ——
`dp*` / `p3f-*` 的 sha256-only 写入与对账行为一行不用改。
反向的钉子：`openSnapshotBlob` 支持 `requireSealed: true`，非信封输入（含"魔数被剥掉"）一律拒绝，
接线层在这一代确实开了加密时必须传它，否则删掉魔数就能把读取降级成 sha256-only（见第 7 节边界 3）。

**密钥来源**：`createSnapshotKeyRing(store)` 只从注入的 `SecureStorePort` 读两个逻辑 key
（`snapshot.keyVersion` = 当前版本、`snapshot.keyMaterial.<版本>` = 材料），**只读不写**；
`protection/` 里没有 `localStorage`、没有原生插件、没有 IndexedDB、没有时钟、没有 `crypto.getRandomValues` 直调。

---

## 4. 四项负控的实测结果（全部拒绝）

用例 `tests/unit/w5-snapshot-crypto.test.mjs`，14 例全绿（`# pass 14 / # fail 0`，`duration_ms ≈ 640`）。

| 负控 | 做法 | 实测 | 结论 |
| --- | --- | --- | --- |
| **① 错误密钥** | 同版本换成另一份材料 open / rewrap；版本存在但材料缺失；材料缺失时 seal | `wrong-key-or-corrupt`（open）、`wrong-key-or-corrupt`（rewrap）、`no-key`（open）、`no-key`（seal） | 拒绝，且不返回任何明文（宁可报错也不降级成"明文"） |
| **② 篡改密文** | 密文区内 5 个位置翻 `0x01`、2 个位置翻 `0xFF`、6 种截断（0/1/8/头长-1/头长/长度-1）、尾部追加 1 字节 | 全部拒绝；追加字节 → `wrong-key-or-corrupt`，截断 → `truncated`/`wrong-key-or-corrupt` | 拒绝 |
| **②（补）头部逐字节** | 对 `headerLength = 117+2+8 = 127` 字节**逐字节**翻转后逐个 open | **127/127 全部拒绝** | 魔数/版本/头长/算法/KDF 标识/密钥版本/代数/明文长度/迭代/盐/包裹 nonce/包裹 CEK 每一位都被覆盖 |
| **③ 篡改 AAD** | A 的密文放到 B 位置、B 放到 A 位置、对象放到 manifest 位置、头部 `subject` 字段翻转、`expectedGeneration` 与头部代数错配 | 全部 `wrong-key-or-corrupt` | 对象 id 与代数都是**认证**的一部分，不是"存着好看"的字段 |
| **④ 轮换后可读** | `rewrap` 到新版本后 open；再换到第三个版本 | 明文逐字节一致（Node 与 WebCrypto 两套端口都验过）；密文段与内容摘要**逐字节不变**；头部 `keyVersion` 变为新版本、`iterations` 沿用头部值 | 通过；旧版本对新文件失效（只剩旧版本材料 → `no-key`；把新版本指到旧材料 → `wrong-key-or-corrupt`） |

另外把**已知取舍**钉成了断言（不只是写在文档里，`已知取舍钉成断言…` 一例）：
轮换前留下的旧副本 + 旧密钥**仍然解得开**；要真正吊销必须"解密 → 用新版本重新封装"（换 CEK），
重新封装后密文段与内容摘要都变了、旧密钥连材料都拿不到。

---

## 5. 轮换语义与已知取舍

- 语义**与 `rewrapArchive` 完全一致**：用旧版本材料解出 CEK → 用新版本材料（**新盐、新包裹 nonce**）重新包裹
  → 头部只换 `keyVersion / iterations / salt / wrapNonce / wrappedCek`，**密文段逐字节不动**。
  只校验头部与内容 tag（包裹 AAD 绑定了两者），**不解密内容主体**。明文（未启用加密）输入原样返回。
- 缺省 `iterations` 取头部记录的值（**不静默降级**），也可以显式给（用例验过 A→B→C 顺手调迭代）。
- ⚠️ **已知取舍（与 P3-g 同）**：CEK 没变，所以拿着**旧文件副本 + 旧版本密钥材料**的人仍然能解出内容。
  轮换能做的是"新写入与新副本用新密钥"；**要吊销已泄露的旧副本，必须解密再重新加密**（换 CEK）。
  这条取舍和 `history/README.md` 里写的是同一句话，本 WP 只是把它搬到了快照这一侧，并钉成了断言。

---

## 6. 门禁与回归（原始 exit code）

命令在工作树根执行；测试一律 `node --import ./tests/helpers/injected.mjs <file>`（不是 `node --test`）。
**改了 `src` 之后先 build 再跑测试**。

| 门禁 | 命令 | exit |
| --- | --- | --- |
| 类型 | `npx tsc --noEmit` | **0** |
| Lint | `npx oxlint src` | **0**（`Found 0 warnings and 0 errors.` / 280 files / 100 rules） |
| 架构 | `node scripts/check-architecture.mjs` | **0**（`check:architecture PASS`；allowlist 仍是 `{"ARCH-UI-NO-INFRA":9,"ARCH-PURE-NONDET":1}`，**没有新增豁免**） |
| 测试布局 | `node scripts/check-test-layout.mjs --strict` | **0**（孤儿 0 / 命名违规 0 / 落位违规 0 / fixture 散放 0） |
| 测试重复 | `node scripts/check-test-duplication.mjs` | **0**（逐字重复 0 组） |
| 阈值收敛 | `node scripts/check-limits.mjs` | **0**（扫 9 个文件，未收敛阈值 0 处） |
| 构建 | `DIST_OUT=dist-standard node scripts/build.mjs` | **0**（`Rspack compiled successfully` / `[build] OK dist-standard/ 已生成`） |
| 新用例 | `node --import ./tests/helpers/injected.mjs tests/unit/w5-snapshot-crypto.test.mjs` | **0**（`# pass 14 / # fail 0`） |

回归（既有数据安全用例，逐个跑，全部 exit 0）：

```
dp1-snapshot-core.test.mjs        exit=0  # pass 24 # fail 0
dp1-snapshot-hardening.test.mjs   exit=0  # pass 7  # fail 0
dp2-guard-backend.test.mjs        exit=0  # pass 7  # fail 0
dp2-idb-adapter.test.mjs          exit=0  # pass 12 # fail 0
dp2-wiring.test.mjs               exit=0  # pass 6  # fail 0
dp4-merge-plan.test.mjs           exit=0  # pass 6  # fail 0
dp4-merge-wiring.test.mjs         exit=0  # pass 10 # fail 0
dp6-fake-indexeddb-dep.test.mjs   exit=0  # pass 5  # fail 0
dp6-guard-required.test.mjs       exit=0  # pass 3  # fail 0
dp6-idb-retention.test.mjs        exit=0  # pass 8  # fail 0
dp6-manifest-readback.test.mjs    exit=0  # pass 6  # fail 0
dp6-missing-attachments.test.mjs  exit=0  # pass 11 # fail 0
p3f-restore-failclosed.test.mjs   exit=0  # pass 16 # fail 0
p3f-restore-roundtrip.test.mjs    exit=0  # pass 8  # fail 0
p3f-retention-protected.test.mjs  exit=0  # pass 13 # fail 0
p3f-safe-mode.test.mjs            exit=0  # pass 9  # fail 0
p3g-encrypted-archive.test.mjs    exit=0  # pass 11 # fail 0
p3g-encrypted-negative.test.mjs   exit=0  # pass 14 # fail 0
p3g-format-compat.test.mjs        exit=0  # pass 5  # fail 0
p3g-rewrap.test.mjs               exit=0  # pass 8  # fail 0
```

**已知红（不是本 WP 的失败）**：`tests/unit/capabilities-docs-sync.test.mjs` 红 ——
它是"文档盘点 ↔ 实时扫描"的对账用例，扫描范围内的**文件数**变了（本 WP 在
`src/services/chat/protection/` 新增 2 个文件），`docs/capabilities/api.md` 里的统计表没有跟着重算。
`docs/capabilities/*.md` 不在本 WP 写集内（禁止改），修法是重跑该盘点脚本更新文档，另开单处理。
原始输出：

```
not ok 2 - api.md 的扫描范围与统计表与实时复算一致
  error: |- api.md 扫描范围的文件数与实时清点不一致
```

---

## 7. 变异自证（原始输出）

自证口径：手工注入"实现写错了"的样子，跑同一条用例，红在**预期的那条断言上**，然后还原。

### M1：AAD 不再绑对象位置（"省掉位置比较，AAD 直接读头部自带的 subject"）

```diff
-  if (header.subject !== subject) {
-    return fail('wrong-key-or-corrupt')
-  }
+  void subject // MUTATION 1: 去掉位置比较
-  const subjectValue = subjectBytes(subject)
+  const subjectValue = utf8(header.subject) // MUTATION 1: AAD 用头部自带的 subject
```

```
not ok 7 - 负控③：AAD 绑定对象 id —— 把 A 的密文放到 B 的位置必拒
  error: |-
    A 放到 B 的位置
    + actual - expected
    + 'OK'
    - 'wrong-key-or-corrupt'
# tests 14 / # pass 13 / # fail 1     （exit=1）
```

→ 对象位置绑定确实由"独立比较 + AAD 绑定"两层共同守住：单去掉**一层**时另一层仍然拒绝（
这也是为什么 M1 必须同时去掉两层才变红 —— 深度防御不是冗余，是两条独立的拦截线）。

### M2：轮换时"顺手"把 CEK 也换掉（重新加密内容）

```diff
+  // MUTATION 2: 轮换时“顺手”换掉 CEK 并重新加密内容
+  const newCek = deps.crypto.getRandomBytes(KEY_LENGTH)
+  const content = await deps.crypto.aesGcmEncrypt(newCek, header.contentNonce,
+      await deps.crypto.aesGcmDecrypt(cek, header.contentNonce, bytes.subarray(header.headerLength), aad),
+      aad)
-  const content = bytes.subarray(header.headerLength)
+  ... wrapCek(newCek, …, tagOf(content), …)
```

```
not ok 9  - 负控④：轮换后可读；密文段逐字节不变、只重包了内容密钥；旧版本对新文件失效
  error: '密文段必须不变'
not ok 10 - 已知取舍钉成断言：轮换前留下的旧副本 + 旧密钥仍能解；吊销必须解密再重新加密
not ok 13 - 轮换链 A→B→C：只有最后版本可解，密文段始终不变，可顺带调整迭代次数
# tests 14 / # pass 11 / # fail 3     （exit=1）
```

→ "只重包内容密钥、密文不动"这条语义被守住了：任何"轮换时顺便换 CEK"的写法都会当场变红，
并且连"旧副本仍可解"这条取舍断言也一起红（因为它自己就是这条语义的推论）。

两次变异都还原：还原后 `# pass 14 / # fail 0`（exit=0），且 `git diff` 只剩 `index.ts` 与
`tests/domain-map.json` 各 1 行新增。

---

## 8. B13 的状态判定

- **B13 从 `BLOCKED` → 「代码层可测通过（L0）」**：
  本地快照的 manifest 与对象内容现在可以做**认证加密**（AES-256-GCM，AAD 绑定对象 id + 代数），
  篡改/错密钥/换位置/跨代重放都被拒绝；**密钥轮换**（`rewrap`，只重包内容密钥、密文不动）已实现，
  取舍与 P3-g 一致并已钉成断言。上面 8 项门禁与 21 个既有数据安全用例全绿。
- **涉及真机 Keystore / Keychain 的完整链路仍然 `BLOCKED`**：
  本机没有真机、`package.json` 里没有任何 Keystore/Keychain 插件，密钥材料现在来自注入端口的
  内存 fake。**「快照加密在真机上端到端可用」这条没有测过，不得记为真机 PASS。**
  真机侧要补的是：`SecureStorePort` 的原生后端实现 + 注入接线 + 真机往返/篡改/轮换的 L1 证据。
- 因此 `traceability.json` 里 B13 建议标成 **`CODE_LEVEL_PASS_L0`（真机链路 BLOCKED）**，
  不是 `DONE`，也不是 `PASS`。

---

## 9. 已知边界与残留风险

1. **（残留风险，一句话）** 每个信封一次 PBKDF2（缺省 60 万次迭代），而一个快照是
   manifest + N 个对象 —— 接线时若逐对象派生，写入/读取会被 KDF 拖慢（数十个对象量级即秒级），
   必须在接线层按「版本 + 盐」缓存 KEK，或改成"每版本派生一次、对象只用该 KEK 直接加密"的策略；
   本 WP 只把迭代次数做成可注入并记进头部（测试用 10 万次下限跑），**没有**做这个缓存。
2. **真机后端缺席**：`SecureStorePort` 的原生实现（Android Keystore / iOS Keychain）不存在，
   完整链路 BLOCKED（见第 8 节）。
3. **默认直通是降级面**：不传 `requireSealed` 时，非信封字节（含魔数被剥掉）按明文返回，
   由 sha256 对账层兜底。接线层在"这一代确实开了加密"的读取路径上**必须**传 `requireSealed: true`，
   否则攻击者删掉魔数就能把读取打回 sha256-only 路径。这条已写进类型注释与用例断言，但**接线层是否照做**不在本 WP 内。
4. **密钥生命周期不属于本层**：`createSnapshotKeyRing` 只读不写；装密钥、切当前版本、清理旧版本材料
   是接线层职责（本 WP 没实现，也不在写集内）。旧版本材料不删 → 取舍 5 说的旧副本可解一直成立。
5. **轮换不换 CEK**：旧副本 + 旧密钥仍可解，要吊销必须解密再加密（与 P3-g 同）。
6. **内存擦除**：明文与 CEK 在 JS 堆上无法可靠擦除（与 P3-g 同等边界）。
7. **容量上界**：`plainLength` 是 u32，单 blob > 4 GiB 会被 `invalid-input` 拒绝；代数上界 2³²-1；
   密钥版本 ≤ 64 字节、subject ≤ 96 字节（超了 `invalid-input`）。
8. **subject 是"存储位置"不是"内容指纹"**：它靠调用方如实给出（manifest 写 `manifest`，
   对象写 `session:<id>` / `file:<id>` / `asset:<key>` 这类稳定 id）。调用方若给错，只会导致解不开，
   不会导致解错 —— 但"给错"本身不会被本层纠正。

---

## 10. 提交

- 分支 `wp/w5-4`，代码+用例提交 **`5b0184ce`**
  （`feat(protection): 本地快照存储的认证加密与密钥轮换（W5-4 / B13）`），
  含 `snapshotCrypto.ts` / `snapshotCryptoTypes.ts` / `index.ts`(+1 行) /
  `tests/unit/w5-snapshot-crypto.test.mjs` / `tests/domain-map.json`(+1 行)。
- 本报告随下一个提交入库。
- **没有** `git push`、**没有**合并、**没有**清理工作树 —— 留给 review。
