# W14-07 工作报告：安卓模拟器冒烟 / 截图采证 / 覆盖升级演练 / 手动验收清单

- 工作包：W14-07（安卓设备侧验收工具链）
- 分支：`wp/w14-07` ｜ 基线：`8d4de7ea`
- 设备：`emulator-5580`（AVD `t2-api33`）｜ 包名 `com.example.deepseekchat`（label 鲸落）
- **`emulator-5554` 全程未碰**（外部陈旧构建）：脚本层默认拒绝，真跑时只操作 `-s emulator-5580`

## 1. 结论（一句话）

四个子项全部落地并**真跑过**：`--dry-run` / `--help` / 演练脚本 / 单测层四条验收命令全部通过；
真机侧只跑到「设备在线 + 启停轮询 + 截图与 UI dump 落盘」这一步就停了 ——
**APK 不存在（W14-06 还没产出构建产物），所以安装及之后的每一步都是 NOT_RUN，不是 PASS。**
没有伪造任何一条通过。

## 2. 改动清单

| 文件 | 类型 | 内容 |
| --- | --- | --- |
| `scripts/emu-smoke.mjs` | 新增 | 子项 A：8 步冒烟（adb / 设备 / 安装 / 启动 / logcat / 真号登录 / 发消息 / 汇总），每步必备截图 + UI dump |
| `scripts/emu-screenshot.mjs` | 新增 | 子项 B：按步骤名采证，`<step>.png` + 同时刻 `<step>.xml` + `index.md` 索引 |
| `tests/e2e/android-migration.test.mjs` | 新增 | 子项 C：L1 覆盖对账 / L2 强杀恢复 / L3 删除墓碑 / L4 十万字长会话 / L5 证据清单 |
| `tests/e2e/fixtures/android/adb-driver.mjs` | 新增 | 三处共用的设备驱动（解析真 adb、轮询 boot、dump 解析、截图、凭证打码、台账） |
| `tests/e2e/fixtures/android/README.md` | 新增 | 该目录的用途与三条约定（只有脚本与说明，无图无号无密） |
| `docs/W14-07-手动验收清单.md` | 新增 | 子项 D：13 项人照着点的清单（前置/步骤/期望/怎么判失败） |
| `W14-07-REPORT.md` | 新增 | 本报告 |

没有改 `src/**`、`apps/mobile/**`、`packages/**`，也没有改 `scripts/`、`tests/`、`docs/` 下任何既有文件
（`git status` 里这七个之外没有任何改动）。未执行任何 `pnpm/npm install`，`package.json` 与 `pnpm-lock.yaml`
本次全程未被触碰。

## 3. 脚本用法

```bash
# A. 自动冒烟（-dry-run 先看计划；去掉 --dry-run 才动设备）
node scripts/emu-smoke.mjs --serial emulator-5580 --dry-run
node scripts/emu-smoke.mjs --serial emulator-5580 \
  --apk apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
JINGLUO_TEST_EMAIL=... JINGLUO_TEST_PASSWORD=... \
  node scripts/emu-smoke.mjs --serial emulator-5580        # 登录 / 发消息两步需要这两个环境变量

# B. 按步骤采证（每步图 + 同一时刻的 UI dump + index.md）
node scripts/emu-screenshot.mjs --help
node scripts/emu-screenshot.mjs --serial emulator-5580 --steps 首页,新建会话,发送后

# C. 覆盖升级演练（L1 需要旧包 + 新包；其余层只要新包）
JINGLUO_OLD_APK=<旧包> JINGLUO_NEW_APK=<新包> ANDROID_SERIAL=emulator-5580 \
  node --import ./tests/helpers/injected.mjs --test tests/e2e/android-migration.test.mjs
```

关键选项（两个脚本共有）：`--serial` / `--out-dir` / `--dry-run` / `--allow-shared-emu`。
`emu-smoke` 另有 `--apk` / `--avd` / `--port` / `--emulator` / `--no-launch` / `--boot-timeout` /
`--login-timeout` / `--reply-timeout` / `--json`。

**凭证纪律**：脚本只从 `JINGLUO_TEST_EMAIL` / `JINGLUO_TEST_PASSWORD` 读；缺失 → 登录与发消息标 `NOT_RUN`。
所有日志 / 证据文件 / JSON 都过 `makeRedactor()`：email 落成 `2067…qq.com`，password 一律 `<已脱敏>`。
本报告、清单、脚本、fixture 里没有任何一处账号或密码原文。

**APK 缺失是一等公民**：`--apk` 默认找 `apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk`
（缺失回退旧的 `android/app/build/outputs/apk/...`）；找不到就把安装及之后全部标 `NOT_RUN` 并写明路径，
不会假装跑过。

## 4. 验收（逐条真跑，如实记录）

### 4.1 `node scripts/emu-smoke.mjs --serial emulator-5580 --dry-run` → 退出码 0

无设备、无 APK、无凭证的前提下干净退出，并列出计划（原文摘录）：

```
[emu-smoke] DRY-RUN：不做任何设备操作，只列出将要执行的步骤
  目标设备      emulator-5580
  AVD / 端口    t2-api33 / 5580（设备不在线时才拉起）
  APK           缺失：<repo>/apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk（安装及之后将 NOT_RUN）
  证据目录      <系统临时目录>/jingluo-emu-shots/<时间戳>
  凭证          email=未设置 / password=未设置
  adb           <dsh>/tools/platform-tools/adb.exe（来源 wrapper:adb.cmd）
  emulator      未找到（设备不在线时无法自动拉起）

  #  步骤                       前置                      计划
  1  检查 adb 可用（adb version / adb devices）           ok        将执行
  2  确认 emulator-5580 在线；不在线则拉起 AVD t2-api33…   ok        将执行
  3  adb install -r <apk>（记录首次安装还是覆盖安装）       apk       将 NOT_RUN（缺 apk）
  4  am start -n com.example.deepseekchat/.MainActivity…  ok        将执行
  5  抓 logcat（ReactNativeJS / AndroidRuntime / 包名）…   ok        将执行
  6  真号登录（填邮箱 / 密码 / 点登录 → 等主界面出现）      credentials 将 NOT_RUN（缺 credentials）
  7  发一条消息并等回复（或超时）                          ok        将执行
  8  汇总：每步截图 + UI dump + summary.json               ok        将执行
```

（`emulator 未找到` 是真实的：本机 `adb` 是 DSH 的 `.cmd` 包装器，指向
`<dsh>/tools/platform-tools/adb.exe`，而同机组装的 emulator 不在这个目录下。dry-run 因此如实报「拉不起来」，
而不是假装能拉起；真跑时我用 `--no-launch` + 手动起的模拟器绕开了这一点。）

### 4.2 `node scripts/emu-screenshot.mjs --help` → 退出码 0

打印用法与退出码口径（产物：`<step>.png` + `<step>.xml` + `index.md`）。
另跑了一次 `--steps 首页,chat --dry-run`，输出「将要采集」清单后退出码 0。

### 4.3 `node --import ./tests/helpers/injected.mjs --test tests/e2e/android-migration.test.mjs` → 退出码 0

```
ok 1 - L1 覆盖升级：造数据 → 升级 → 逐条对账（会话数/消息数/附件数/标题） # SKIP NOT_RUN 设备不可用：emulator-5580 不在线 …
ok 2 - L2 强杀恢复：发送中途 force-stop → 重启 → 未完成发送/检查点是否有效   # SKIP NOT_RUN 设备不可用：…
ok 3 - L3 删除墓碑：删除会话 → 重启 → 确认没有复活                          # SKIP NOT_RUN 设备不可用：…
ok 4 - L4 10 万字长会话：打开耗时 + 滚动到底是否卡死                        # SKIP NOT_RUN 设备不可用：…
ok 5 - L5 证据：截图 / UI dump / 结果 JSON 是否齐全                        # SKIP NOT_RUN 无证据：…
# tests 5 / pass 0 / fail 0 / skipped 5
```

**这是刻意的结果**：没有设备、没有 APK 时五个层全部 `NOT_RUN`（TAP 里是 `# SKIP`），
退出码 0 表示「没有失败」，不表示「验过了」。台账（`result.json` + stderr 的人读表格）同时列出每一层缺什么。

### 4.4 `node tests/run-layer.mjs unit` → 退出码 0

```
Total 321: PASS 321, FAIL 0, SKIP(env) 0, NODE-SKIP 4; elapsed 137882ms
```

> 环境备注（如实记录）：本工作树一开始**没有 `node_modules`**，第一次跑同一命令是
> `Total 321: PASS 145, FAIL 176`，176 条全是 `ERR_MODULE_NOT_FOUND`（`zustand` / `fake-indexeddb` /
> `@capacitor/core` / `idb` / `react` …），即「依赖没装」而不是代码坏了。按 W12/W13 的既有做法把
> `node_modules` 做成指向 `wt/lead/node_modules` 的目录 junction（未执行任何 install、未改 lock）后重跑，
> 321/321 全绿。该 junction 不受 git 跟踪。

### 4.5 真机侧实际跑到哪一步（`emulator-5580` 在线时的真实输出）

用 `emulator -avd t2-api33 -port 5580 -no-window` 起机，`--no-launch` 让脚本只做探测：

```
  ✓ [PASS] S1-adb      — <dsh>/tools/platform-tools/adb.exe（来源 wrapper:adb.cmd）
  ✓ [PASS] S2-device   — emulator-5580 已在线，get-state=device；sys.boot_completed 轮询 29 次 / 61535ms
  · [NOT_RUN] S3-install  — APK 不存在：…/apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
  · [NOT_RUN] S4-launch   — 未安装成功，无法启动
  · [NOT_RUN] S5-logcat   — 应用未启动成功，logcat 判定无意义
  · [NOT_RUN] S6-login    — 应用未启动成功
  · [NOT_RUN] S7-message  — 未登录成功（S6）
  ✓ [PASS] S8-evidence — 截图 + UI dump 落在 <系统临时目录>/jingluo-emu-shots/w14-07-real

  PASS 3 / FAIL 0 / NOT_RUN 5 / OBS 0
```

同目录里留下的是**真图真 dump**（不是占位）：

```
s2-device.png   826781 B   s2-device.xml   10142 B
s3-install.png   18606 B   s3-install.xml  11562 B
s4-launch.png  1341803 B   s4-launch.xml   11562 B
s6-login.png   1342693 B   s6-login.xml    11928 B
s7-message.png 1342350 B
```

即：`screencap` 与 `uiautomator dump` 这条采证链在真设备上通了；**没有 APK 就到此为止**。
跑完 `adb -s emulator-5580 emu kill` 收机（内存有限，不占着）。`emulator-5554` 全程只有 `adb devices`
读过一次，任何命令都没对它下过。

### 4.6 仓库自带门禁（本次改动不新违规）

```
node scripts/check-test-layout.mjs --strict   → OK（孤儿 0 / 命名 0 / 落位 0 / fixture 散放 0；e2e 层 4 个文件）
node scripts/check-repo-hygiene.mjs           → OK（263 个文本文件，无本机绝对路径、无大文件）
node scripts/check-doc-refs.mjs               → 无硬错误（唯一 WARN 在 docs/capabilities/host.md，非本次改动）
```

## 5. 实现要点（为什么这么写）

### 5.1 一条铁律：结论必须来自设备输出

- 安装：只认 `adb install` 输出里的 `Success`，并先用 `pm list packages` 判「首次安装 / 覆盖安装」。
- 启动：`am start -W` 的 `Status: ok`，失败退 `monkey`；再用 `pidof` + `dumpsys window` 的
  `mCurrentFocus` 双证据确认真的在前台（只看 `am start` 会漏掉「Activity 起来又崩」）。
- 崩溃：`logcat -c` → 启动 → `logcat -d` 全量落盘，按 `FATAL EXCEPTION|ANR in` 判；JS 层报错单列 `OBS`，
  不混进 PASS（很多人把它当成「没崩=没事」）。
- 登录 / 发消息：全部走 `uiautomator dump` 解析出的**真实节点**（EditText 数量、bounds、文案），
  点不到就 `NOT_RUN` 并把当时的界面文本原样打出来供人校准 —— 不猜坐标、不猜「应该进去了」。

### 5.2 轮询终态，不 sleep 固定秒数

`waitFor()` 只认终态（`sys.boot_completed=1` / 界面文本出现 / 进程 pid），并记录**采样次数与耗时**。
实测这次冷启动轮询了 29 次、61535ms —— 固定 `sleep 30` 的写法在这里必红。

### 5.3 为什么驱动单独一份（`tests/e2e/fixtures/android/adb-driver.mjs`）

三处入口共用「解析 adb → attach 指定 serial → dump → 截图 → 打码」这一套。各抄一份的下场是三份各自漂移：
有的 attach 到 5554，有的把密码写进 logcat 摘录。放 `fixtures/` 而不是 `scripts/`，是因为
`check-test-layout.mjs` 的 `walkTests` 会把 `fixtures/` 排除在用例枚举之外 —— 它不会被当成「跑不到的孤儿用例」。

### 5.4 Windows 上的两个坑（都写进了代码注释）

1. `execFileSync('adb')` 在本机必然 `ENOENT`：PATH 上的 `adb` 是 `.cmd` 包装器，而 `.cmd/.bat` 必须经
   shell 执行。驱动因此会**从包装器脚本内容里抠出真 exe 的绝对路径**（问它自己，不猜常见安装位）。
2. `uiautomator dump` 在界面动画中会 `could not get idle state`，所以 dump 带 3 次重试；
   它**看不到 WebView 内部 DOM** —— 遇到这种界面一律 `NOT_RUN`，不当成「界面上什么都没有」。

## 6. 手动清单索引（`docs/W14-07-手动验收清单.md`）

| # | 检查项 | 自动化能覆盖吗 |
| --- | --- | --- |
| 1 | 登录（含冷启动保持登录态） | `emu-smoke` S6（需环境变量） |
| 2 | 发消息（含流式逐字、输入框清空、标题更新） | `emu-smoke` S7 |
| 3 | 附件上传（图片 / 文档） | **不能**：系统文件选择器不归脚本点 |
| 4 | 代码块行号（连续、对齐、横滚不飘、复制不夹行号） | **不能**：要看渲染像素 |
| 5 | 公式复制（粘出原始 TeX） | **不能**：系统剪贴板 |
| 6 | 表格复制（粘出 GFM 源码） | **不能**：系统剪贴板 |
| 7 | 会话分支（切换不串台、重启仍在） | 部分（L1 只验数量） |
| 8 | 备份（产物非空、不覆盖成空） | **不能** |
| 9 | 恢复（清数据后导入、条数一致、幂等） | **不能** |
| 10 | 覆盖升级（Success、不崩、数据在、不翻倍） | `android-migration` L1（需旧包+新包） |
| 11 | 强杀恢复（未完成发送不丢、不重复） | `android-migration` L2 |
| 12 | 删除墓碑（重启后不复活） | `android-migration` L3 |
| 13 | 只读模式（拦截有提示、能复位） | **不能**：要看提示文案 |

每项都写了「前置条件 / 操作步骤 / 期望结果 / 怎么判定失败」，通用失败信号（崩溃 / 白屏 / 卡死）
与留证命令（`screencap` + `uiautomator dump`，或 `emu-screenshot.mjs`）放在第 0 节。

## 7. 未覆盖项（明确写出来，不含糊）

1. **安装 → 启动 → 登录 → 发消息 → 崩溃检测：全部 NOT_RUN。** 根因只有一个：`apps/mobile/android/`
   目录还不存在，APK 没有产出（W14-06 在另一条分支上打通 Gradle）。**这不是 PASS，也不是 FAIL。**
2. **真号登录没验过。** 本次环境里 `JINGLUO_TEST_EMAIL` / `JINGLUO_TEST_PASSWORD` 未设置，脚本按约定
   标 `NOT_RUN`；没有 APK 也就没有登录页可点。登录选择器（两个 EditText / 登录按钮文案）**尚未在真机上校准**。
3. **附件数对账固定 NOT_RUN。** 造附件要走 `ACTION_GET_CONTENT` 系统文件选择器，脚本不代替人点选；
   所以 L1 的「附件数」这一格永远是 NOT_RUN，只能靠手动清单第 3 项。
4. **条数对账依赖 `run-as` + 本机 `sqlite3`。** 两者任一缺失，L1 只能记 `NOT_RUN` 并附数据文件清单
   （尺寸/文件名），不编数字。本机目前没有 `sqlite3` 可执行文件，`adb-driver` 会在运行时如实报告这一点。
5. **界面选择器未校准。** 会话行 / 消息节点 / 删除入口的定位目前靠通用规则（`新建`/`发送` 文案、
   EditText、clickable），并为会话行与消息节点留了 `JINGLUO_SESSION_ITEM_ID` / `JINGLUO_MESSAGE_ITEM_ID`
   两个旋钮。真机上第一次跑大概率会因为找不到入口而 `NOT_RUN` —— 那时请把当时的 UI dump 拿来校准，
   **不要**放宽成「找不到就当 0 条」。
6. **10 万字长会话的预算还没被真实数据校准。** 打开预算默认 8000ms、滚动预算 40 次滑动，都是待实测值；
   第一次真跑后应该按实测数字收紧，而不是反过来放宽到「总能过」。
7. **多端同步 / 云端回灌导致的「墓碑复活」** 只能手动验（清单第 12 项的最后半句）。
