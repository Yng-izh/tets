# W4-F 报告：`test:dl-release` 在 Windows 上基线红（N7）

- **WP**：W4-F（`test:dl-release` 在 Windows 上基线红）
- **分支**：`wp/w4-f`（基于 `integration/p3` @ `068e2e08`）
- **状态**：**DONE_PENDING_REVIEW**（不自签 PASS）
- **执行机**：Windows 11 + Node **v22.23.2**，工作树 `05-工作仓库/wt/w4f`（`node_modules` 为指向主仓库的 junction；
  全程**没有** `pnpm install` / `npm install` / `git push`）

---

## 1. 根因（W4-C 已定位，本次复核确认）

`deploy/dl-release/test/*.test.mjs` 起真服务端、真 ZIP/AXML、真 HTTP，只有 `aapt2` 是替身。
替身被写成 **`#!/bin/sh` 脚本**（`server-buildtype.test.mjs` 与 `domain10-server-contract.test.mjs` 各一份），
`server.mjs` 用 `execFile(AAPT2, ['dump','badging',file])` 直接执行它。

Windows 上：没有 `sh`、也不认 shebang、`.mjs`/无扩展名脚本无 exec 位 →

```
execFile('<tmp>/aapt2', ['dump','badging','x'])  →  ERR=ENOENT spawn ...aapt2 ENOENT
```

`aapt2Badging` reject → 服务端按契约回 `400 INVALID_APK`（"无法解析 APK 元信息"）→
凡是需要「上传成功」的用例全部连带红。**不是 aapt2 缺失**（生产用的真 aapt2 与这条路径无关）。

修前实测第二条同类红（W4-C 未提到，本次修完第一条才暴露）：**目录 fsync**。

```
fsp.open(APK_DIR,'r')  → ok
dh.sync()              → EPERM: operation not permitted, fsync      （Windows 不支持 fsync 目录句柄）
```

它让**已经 rename 成功**的 APK 落盘被 `catch` 成 `500 INTERNAL APK 落盘失败`；同样一条也挡住
`writeJsonAtomic` 的最后一步（`500 INTERNAL releases.json 更新失败`）。生产机是 Linux，POSIX 上这条是有效的
崩溃一致性保证，所以在 Windows 上「跑不起来」纯属平台能力差异，不是断言问题。

修前基线（干净树，`node --test deploy/dl-release/test/*.test.mjs`，原始输出见
`evidence/w4-f-before.log`）：

```
1..37
# tests 37
# suites 0
# pass 28
# fail 9
# cancelled 0
# skipped 0
# todo 0
```

9 条红：

```
not ok 15 - U5 限流：每分钟 1 次额度用完后 → 429 RATE_LIMITED 且带 Retry-After
not ok 16 - U6 防降级：versionCode 不大于线上 latest → 409 VERSION_CONFLICT，一个字节都不落盘
not ok 17 - U7 变体冲突：APK 内标记 internal vs 服务器白名单 standard → 409 VARIANT_CONFLICT
not ok 18 - U8 同版本重传幂等：两次 200、回包 sha256 与字节一致、清单里只留一条
not ok 21 - 字段缺失 → 保留历史行为：按 versionName 推导（-beta → prerelease）
not ok 22 - 字段缺失 + 正式版本号 → stable（buildTypeFor 的另一个分支）
not ok 23 - 合法显式值原样写入（版本号推导会得 stable，显式 prerelease 必须写 prerelease）
not ok 24 - 历史清单脏（buildType:"release"）→ 409 MANIFEST_DIRTY，APK 与 releases.json 都不落盘
not ok 25 - 清单干净 + 合法 buildType → 200，且落盘的清单整份合法
```

典型报错行（U5，第 15 条）：

```
第 1 次上传应成功：{"ok":false,"error":{"code":"INVALID_APK","message":"无法解析 APK 元信息（不是合法 APK？）"}}
400 !== 200
```

---

## 2. 修法（3 个文件，全部在写集内）

### 2.1 `deploy/dl-release/server.mjs` — 新增「aapt2 执行层」（只改「怎么跑这个可执行文件」）

```js
function aapt2SpawnPlan(args) {
  const ext = path.extname(AAPT2).toLowerCase();
  if (ext === '.mjs' || ext === '.js') {
    return { command: process.execPath, args: [AAPT2, ...args], options: {} };
  }
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    return { command: quoteForWindowsShell(AAPT2), args: args.map(quoteForWindowsShell), options: { shell: true } };
  }
  return { command: AAPT2, args, options: {} };
}

function execAapt2(args, options, callback) {
  const plan = aapt2SpawnPlan(args);
  execFile(plan.command, plan.args, { ...options, ...plan.options }, callback);
}
```

- 原生二进制（生产 `/opt/dl-release/bin/aapt2`，Linux ELF）走**原样分支**，`command/args/options` 与改动前逐字一致。
- `.mjs` / `.js` → `process.execPath` 前缀（node 不认 shebang、不看 exec 位）。
- win32 上的 `.cmd` / `.bat` → `shell: true`（Node 自 CVE-2024-27980 修复起禁止 `execFile` 直接起批处理），
  shell 模式只把命令与参数用空格拼接，所以路径带空白时自己加引号。
- 两个调用点（`aapt2Badging` / `aapt2VariantMarker`）只把 `execFile(AAPT2, [...])` 换成 `execAapt2([...])`；
  **参数、`timeout`、`maxBuffer`、第一行解析、`dump xmltree` 逻辑、`badging output unparsable` → reject 一字未改。**

### 2.2 `deploy/dl-release/server.mjs` — `fsyncDir()`（目录 fsync 按平台退化）

抽出 `fsyncDir(dir, ctx)`，`writeJsonAtomic` 与 APK 落盘都调它：

```js
async function fsyncDir(dir, ctx = {}) {
  try {
    const dh = await fsp.open(dir, 'r');
    try { await dh.sync(); } finally { await dh.close(); }
  } catch (e) {
    if (process.platform !== 'win32') { throw e; }   // 非 win32：仍然 fail-closed，语义不变
    log('dir_fsync_unavailable', { dir, error: e.message, ...ctx });
  }
}
```

- Windows 上 fsync 目录句柄必然 `EPERM`，把「已经成功的 rename」判成 500 是错误分类；
- 只在 win32 降级成一条 `dir_fsync_unavailable` 日志，其它平台**照旧抛错**（Linux 生产语义零变化）；
- 顺带把这两处重复代码收成一处。

### 2.3 两份契约用例的假 aapt2：`#!/bin/sh` → `.mjs`（node 跑）

`deploy/dl-release/test/domain10-server-contract.test.mjs`、`deploy/dl-release/test/server-buildtype.test.mjs`：

```js
const stub = path.join(work, 'aapt2.mjs')
fs.writeFileSync(stub, `import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(stubLog)}, args.join(' ') + '\\n')
if (args[0] === 'dump' && args[1] === 'badging') fs.writeFileSync(1, fs.readFileSync(${JSON.stringify(badgingFile)}))
`)
```

- 替身**仍然只回放文本**（badging / xmltree），调用记录格式（`args.join(' ')` 一行一条）与原来 `echo "$*"` 等价 ——
  三条依赖它的断言（"不该解析时 log 为空"、"必须真的读到 xmltree"）原样保留；
- 去掉了 `{ mode: 0o755 }`：Windows 上没有 exec 位，写了也无意义，留着反而误导；
- **断言一条没动**：U5 限流（429 + Retry-After）、U6 防降级（409 + 零落盘）、U7 变体冲突、U8 幂等、
  U1–U4 拒收矩阵、buildType 五条、入口钉住那条，全部保持原强度。

### 改动文件清单（写集内，逐个点名）

| 文件 | 改动 |
| --- | --- |
| `deploy/dl-release/server.mjs` | + `aapt2 执行层`（`quoteForWindowsShell` / `aapt2SpawnPlan` / `execAapt2`）、`fsyncDir()`，两个 aapt2 调用点与两处目录 fsync 改调用新层 |
| `deploy/dl-release/test/domain10-server-contract.test.mjs` | 假 aapt2 改 `.mjs`（node 跑），注释说明原因 |
| `deploy/dl-release/test/server-buildtype.test.mjs` | 同上（该文件的替身是第二份 `#!/bin/sh`，W4-C 的最小复现只提到 domain10 那份） |
| `02-交付台账/refactor-deliverables/evidence/w4-f-report.md` | 本报告 |
| `02-交付台账/refactor-deliverables/evidence/w4-f-*.log` | 原始输出留证（修前 / 修后 / 两个变异 / N7 / `.cmd` 分支冒烟） |

**没有**碰 `src/`、`tests/`、`scripts/`、`docs/capabilities/*.md`、`package.json`、`pnpm-lock.yaml`。

---

## 3. 为什么这不是降门禁

1. **没有一条 `SKIP` / `t.skip` / 平台前置跳过**：`# skipped 0`、`# todo 0` 在修前修后都一样（修前 0、修后 0），
   37 条全部真跑。跑的过程中「红」换成了「绿」，靠的是让替身与服务端在 Windows 上**真的跑起来**，
   而不是让用例绕开平台。`docs/TESTING-POLICY.md:399` 的 `SKIP(env)` 红线没碰。
2. **断言强度不变**：限流（429/Retry-After）、`INVALID_APK` 分类、防降级零落盘、变体冲突、幂等这些**都是真契约**，
   本次一行未改；变异自证（第 5 节）证明它们仍然会红。
3. **`AAPT2` 的失败语义没被绕过**：`badging` 解析不出来仍然 reject → `400 INVALID_APK`；
   仍然是 `execFile` 真起进程（没有 import 替身模块、没有在测试里注入函数）。
4. **fsync 的退化只在 win32**：Linux 上目录 fsync 失败仍然 500，这正是生产要的行为。

---

## 4. 修后原始输出（全绿）

命令（与 `pnpm run test:dl-release` 的 script 内容逐字等价：`node --test deploy/dl-release/test/*.test.mjs`，
本机不跑 pnpm 脚本，直接跑等价命令）：

```
$ node --test deploy/dl-release/test/*.test.mjs
...
1..37
# tests 37
# suites 0
# pass 37
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 2166.1284
$ echo $?
0
```

完整原始输出：`evidence/w4-f-after.log`。

**N7**（`tests/unit/gate-negative-controls.test.mjs` 的 `test:dl-release` 负向对照，只跑该条）也已转绿：

```
$ node --test --test-name-pattern="N7" tests/unit/gate-negative-controls.test.mjs
ok 1 - N7 test:dl-release：塞一条必红用例 → 34 条那个入口必须 exit≠0，删掉后必须 exit 0
# tests 1
# pass 1
# fail 0
```

（N7 的正例要求干净树上 `test:dl-release` exit 0 —— 基线红时它必然红；现绿色见 `evidence/w4-f-n7-after.log`。）

---

## 5. 变异自证（2 个，都必须红）

### 变异 1：让 aapt2 替身返回坏输出 → 红

改 `domain10-server-contract.test.mjs` 的替身，`dump badging` 时吐 `this is not aapt2 badging output`：

```
$ node --test deploy/dl-release/test/*.test.mjs
not ok 15 - U5 限流：每分钟 1 次额度用完后 → 429 RATE_LIMITED 且带 Retry-After
not ok 16 - U6 防降级：versionCode 不大于线上 latest → 409 VERSION_CONFLICT，一个字节都不落盘
not ok 17 - U7 变体冲突：APK 内标记 internal vs 服务器白名单 standard → 409 VARIANT_CONFLICT
not ok 18 - U8 同版本重传幂等：两次 200、回包 sha256 与字节一致、清单里只留一条
# pass 33
# fail 4
$ echo $? → 1
```

（证明：解析失败仍被分类成 `INVALID_APK`，且这 4 条依赖真实 badging 内容的用例会红 —— 它们不是靠替身"空跑"变绿的。）
原始输出：`evidence/w4-f-mutation1-stub-bad-output.log`。改回用 `git checkout -- <file>`，已还原。

### 变异 2：让解析逻辑丢字段 → 红

改 `server.mjs` 的 `aapt2Badging` 返回值，把 `versionName: vn[1]` 改成 `versionName: ''`（少一个字段）：

```
$ node --test deploy/dl-release/test/*.test.mjs
not ok 15 - U5 限流：每分钟 1 次额度用完后 → 429 RATE_LIMITED 且带 Retry-After
not ok 18 - U8 同版本重传幂等：两次 200、回包 sha256 与字节一致、清单里只留一条
not ok 21 - 字段缺失 → 保留历史行为：按 versionName 推导（-beta → prerelease）
not ok 23 - 合法显式值原样写入（版本号推导会得 stable，显式 prerelease 必须写 prerelease）
not ok 25 - 清单干净 + 合法 buildType → 200，且落盘的清单整份合法
# pass 32
# fail 5
$ echo $? → 1
```

原始输出：`evidence/w4-f-mutation2-drop-field.log`。已 `git checkout --` 还原，工作树干净。

### 附：win32 `.cmd` 分支的人工冒烟（用例套里没覆盖这条，见第 8 节）

`DL_AAPT2=<tmp>/aapt2.cmd`（`@echo %* >> log` + `echo package: name=... versionCode='18' versionName='1.4.0'`）起真服务端，
用仓库里**已有的** `tests/fixtures/domain10/apk-fixture.mjs` 造真 APK 上传（一次性脚本放 `/tmp`，未写仓库）：

```
STATUS 200 {"ok":true,"url":"https://dl.example.test/apk/deepseek-chat-1.4.0.apk","latest":"1.4.0",...}
AAPT2_CALLS dump badging ...\.upload-14408-...apk
            dump xmltree ...\.upload-14408-...apk --file AndroidManifest.xml
APK_DIR [ 'deepseek-chat-1.4.0.apk' ]
LOGS ... event=dir_fsync_unavailable dir="...\apk" error="EPERM: operation not permitted, fsync"
     ... event=release_ok version="1.4.0" versionCode="18" buildType="stable" overwrite="false"
```

即：`.cmd` 替身被 `shell: true` 起得来、参数照原样送达、badging 被正确解析、APK 真落盘、目录 fsync 按设计降级。
原始输出：`evidence/w4-f-cmd-branch-smoke.log`。

---

## 6. 门禁表（最终树，退出码实测）

| 门禁 | 命令 | 退出码 | 备注 |
| --- | --- | --- | --- |
| 类型 | `npx tsc --noEmit` | **0** | 无输出 |
| Lint（门禁口径） | `npx oxlint src` | **0** | `Found 0 warnings and 0 errors.` 267 files / 100 rules |
| 测试布局 | `node scripts/check-test-layout.mjs --strict` | **0** | 孤儿 0 / 命名违规 0 / 落位违规 0 / fixture 散放 0 / 基线豁免 0 |
| 测试重复 | `node scripts/check-test-duplication.mjs` | **0** | 逐字重复 0 组 / 标题跨层 0 |
| 被测门禁本体 | `node --test deploy/dl-release/test/*.test.mjs` | **0** | 37/37 |

补充（非门禁口径，只做"没连带弄红"的确认）：`npx oxlint deploy/dl-release` 报 **88 条既有 `curly` 类错误**
（`deploy/` 从来不在 `oxlint src` 的门禁范围内，修前同样存在，与本次改动无关）。
本次新增代码**没有新增任何一条**：改前 `server.mjs` 32 条、改后 31 条（我把 `if (...) throw e;`
写成带花括号的形态，与协调者在 `068e2e08` 修的 oxlint 风格一致），新增的 264–295 行区间零命中。

---

## 7. 对生产语义的影响评估

| 面 | 影响 | 结论 |
| --- | --- | --- |
| 调用真 aapt2 | `AAPT2` 不以 `.mjs/.js/.cmd/.bat` 结尾（生产 `/opt/dl-release/bin/aapt2`）→ 走原样分支，`execFile` 的 command/args/options 与改前逐字相同 | **零变化** |
| `dump badging` 解析 | 解析代码、正则、首行截取、`badging output unparsable` → reject | **零变化** |
| `INVALID_APK` 分类 | reject 后 `400 INVALID_APK` 的路径与文案未动 | **零变化** |
| `dump xmltree` 变体判定 | 只换了执行入口；`xmltree_failed` → `variant: null` 语义未动 | **零变化** |
| 目录 fsync（Linux 生产） | 仍然 `open(dir,'r')` + `sync()`，失败仍然抛错 → `500`（fail-closed） | **零变化** |
| 目录 fsync（Windows） | 新增一条 `dir_fsync_unavailable` 日志并继续；Windows 上本来这条就不可能成功 | 仅影响非生产平台 |
| 新增可执行形态 | `DL_AAPT2` 指向脚本时能跑（算是把「配置指向脚本」从"ENOENT"变成"能跑"） | 新增能力，无既有行为被改 |
| 安全面 | `.cmd/.bat` 走 `shell:true` 只对**运维配置的** `DL_AAPT2` 生效，且路径/参数自行加引号；不引入用户可控输入（APK 文件名由服务端生成，落盘路径来自 `APK_DIR`） | 需注意：`shell:true` 分支的路径若含 `"` 不支持（Windows 文件名不允许 `"`） |

一句话：**改动全在「怎么执行这个可执行文件」与「目录 fsync 在无此能力的平台上如何退化」这两层，
校验链（鉴权 → content-type → 体积 → 字段 → 包名 → debuggable → 变体 → 防降级 → 整份清单 → 落盘）的顺序与判据一字未变。**

---

## 8. 未覆盖项 / 剩余风险

1. **真 aapt2 未在本机跑**：本机无 Android SDK / aapt2 二进制（这是这批用例一开始就用替身的原因）。
   本次只保证「原生二进制走的分支与被改前的 `execFile(AAPT2, ...)` 完全一致」，没有拿真 aapt2 端到端验证过。
2. **win32 `.cmd/.bat` 分支不在用例套内**：只做了一次性人工冒烟（第 5 节末，含 200 + 两次调用 + 落盘）。
   要长期钉住它，需要一条 win32-only 用例——那会在 Linux 上变成 `skipped`，与
   `docs/TESTING-POLICY.md:399`（`SKIP(env)` 不算绿）冲突，所以本次**没有**加，留给评审决定。
3. **`shell: true` 的引号策略**：只处理空白（`"..."` 包裹）；路径里出现 `"` 不支持（Windows 文件名合法字符集不含 `"`）。
   未做转义矩阵测试。
4. **只在 Windows + Node v22.23.2 实测**；Linux 上**没有**复跑（POSIX 路径行为未改：目录 fsync 仍 fail-closed，
   aapt2 走原样分支），但这是"未实测"而不是"已验证无回归"。
5. **macOS**：`.mjs` 分支与 Unix 目录 fsync 都应正常，未实测。
6. 本次没有触碰限流实现本身；U5 那条仍然是「每分钟 1 次额度用完后 429 + Retry-After」，只是现在它在 Windows 上
   真的能先成功上传一次了。

---

## 9. 复现命令（评审用）

```bash
cd 05-工作仓库/wt/w4f
node --test deploy/dl-release/test/*.test.mjs        # 期望 37/37、exit 0
npx tsc --noEmit                                     # 期望 exit 0
npx oxlint src                                       # 期望 exit 0
node scripts/check-test-layout.mjs --strict          # 期望 exit 0
node scripts/check-test-duplication.mjs              # 期望 exit 0
node --test --test-name-pattern="N7" tests/unit/gate-negative-controls.test.mjs   # 期望 ok 1
```
