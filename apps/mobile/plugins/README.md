# 六个原生能力怎么接（骨架说明 · 未安装未验证）

本目录的 config plugin：前两个是**骨架**（未装依赖时的历史状态，未跑过真机）；第三个是 P2 为
「改了根 `src/` 却把旧 JS 打进 APK」补的，已在 `apps/mobile` 真机包（release）上实测过：

| 文件 | 作用 | 类型检查 / lint |
|---|---|---|
| `withMobileCapabilities.ts` | 六项能力要的两条 Android 权限（幂等） | 不在 `tsc` include 内，未类型检查 |
| `withAndroidNativeModules.ts` | 四个旧 Capacitor 模块（AppUpdate / CheckoutBrowser / DeviceFingerprint / DiagnosticsDevice）的名字登记 + `FileProvider` + Custom Tabs 的 `<queries>` | 同上（W11-04 新增，唯一门禁是 `tests/unit/w11-04-android-native-modules.test.mjs` 的源码静态断言） |
| `withSharedSourceBundleInputs.ts` | 把仓库根 `src/`、`packages/` 叠进 JS bundle 任务的输入指纹（P2 假缓存坑，见文末） | 靠 `scripts/build-android-release.sh` 的出包后校验把关 |

两份都依赖 `@expo/config-plugins` —— 它**不在**依赖清单里（也不许新装），所以这两个文件在仓库里
既没被 `tsc` 检查、也没被 `oxlint` 扫到（根 `lint` 脚本的范围是 `src`）。下面的逐项说明让 P4
不必重新想一遍；写在这里而不是写在代码注释里，是因为这些是**决策**，不是某一行实现。


能力键与 `src/shell/composeRoot.ts` 的 `MOBILE_CAPABILITIES` 一一对应，装配层的 `capabilities`
报告只认这六个键。

---

## 1. `sqlite-main-store` —— 主存储（expo-sqlite）

- 依赖：`expo-sqlite`。
- 端口：迁移模块的 `SourcePort`（旧数据，只读）/ `TargetPort`（staging → 提交）在原生侧应分别由
  SQLite 打开的两个库提供；`SourcePort` 在原生上打开的是**迁移前的旧库文件**，不是当前主库。
- 失败关闭：库打不开 / schema 版本不在 `SUPPORTED_SOURCE_VERSIONS`（v12–v14）→ 判定为
  `state-unknown`，进只读安全模式。**禁止**「打不开就建个空库」。
- 不许做的：不要在原生侧复用 IndexedDB 的 `filePortIdb.ts`；那条路只属于 Web。

## 2. `secure-credentials` —— 凭据（expo-secure-store → Keystore / Keychain）

- 依赖：`expo-secure-store`（底层 Android Keystore + EncryptedSharedPreferences，iOS Keychain）。
- 端口：`SecureStorePort`（get / set / remove / keys），失败一律 `SecureStoreError`。
- 接好后必须把 `secureCredential` 的后端 `protection` 从 `'plain-storage'` 置成
  `'os-protected'`，否则它会继续写明文镜像（W4-G 的结论，见 `src/services/platform/secureStoreSelection.ts`）。
- 失败关闭：`unavailable` / `denied` → 相关操作拒绝执行并提示，不许退回 localStorage 明文兜底。

## 3. `files-and-originals` —— 文件与原件（expo-file-system + SAF / DocumentPicker）

- 依赖：`expo-file-system`、`expo-document-picker`。
- 端口：`FilePort`（逻辑路径 readBytes / writeBytes / exists / remove / list）。
- 原生映射：逻辑路径 → 应用私有目录下的相对路径；**不得**把逻辑路径直接当绝对路径用
  （`normalizeLogicalPath` 已经拒绝绝对路径与 `..`，这是有意的）。
- 失败关闭：`denied` / `unavailable` → 上传与导出都拒绝，不许「跳过附件继续保存」（会造出缺原件的会话）。

## 4. `archive-share` —— 归档导入导出（expo-sharing + Android intent filter）

- 依赖：`expo-sharing`、`expo-linking`；Android 侧需要 `intent-filter`（`ACTION_VIEW` +
  `application/zip`）才能「从文件管理器直接导入」。
- 端口：现有 `history/zipReader.ts` / `zipWriter.ts` 是纯逻辑（`fflate`），移动端只是把字节交给
  `FilePort` 或用 share sheet 送出。
- 失败关闭：导入失败一律**不改动现有数据**（staging 失败只清 staging，见 `db.ts` 的注释口径），
  未知格式的关键块拒绝恢复并保护原件。

## 5. `speech` —— 语音输入与朗读

- 依赖：`expo-speech`（朗读）；录音与识别需要原生权限 `RECORD_AUDIO`
  （已由 `withMobileCapabilities.ts` 声明）+ 具体识别模块（候选，P1 未核验）。
- 现状：Web 侧的 `src/services/speech/*` 依赖浏览器 `MediaRecorder` / Web Speech，不能直接搬。
- 失败关闭：没有权限 / 设备不支持 → 隐藏入口并如实提示，不要留一个点了没反应的按钮。

## 6. `in-app-update` —— 应用内更新

- 依赖：`expo-file-system`（下载）+ 原生安装 intent（权限 `REQUEST_INSTALL_PACKAGES` 已声明）。
- 端口：更新清单解析复用 `src/services/updateManifest.ts`（纯逻辑）；下载/安装是平台适配。
- 硬约束：只有**同一 native runtimeVersion** 的包才允许投递；签名校验失败必须拒绝安装并提示，
  **不得**用「先装再说」绕过（09/10 卷与 04 §3.1 的要求）。
- 失败关闭：`allowInsecureUpdateTransport=false` 时 `http://` 地址一律拒绝（`config/appIdentity.json`
  是真源，`scripts/check-identity.mjs` 会拦）。

---

## 本骨架现在真正做的事

`withMobileCapabilities.ts` 只声明两条 Android 权限（幂等、重复 prebuild 不会长出重复节点）：

| 权限 | 属于哪个能力 | 为什么必须显式申请 |
|---|---|---|
| `android.permission.REQUEST_INSTALL_PACKAGES` | `in-app-update` | 侧载渠道下载 APK 后要拉起系统安装器 |
| `android.permission.RECORD_AUDIO` | `speech` | 语音输入要录音 |

不加别的权限：每多一条都要在隐私政策与商店表单里解释一次。

## 未做（NOT_RUN）

- 未 `expo prebuild`，未检查生成的 `AndroidManifest.xml` / `Info.plist`。
- 未在真机或模拟器运行任何一条能力（无真机、未安装依赖、未构建）。
- 未写 iOS 侧 `Info.plist` 项（`NSMicrophoneUsageDescription` 等）——等 P1 锁定 SDK 后随插件一起补。

---

## P2 补的一条不变量：共享源码必须进 Gradle 的 bundle 输入（`withSharedSourceBundleInputs.ts`）

它不属于「六个原生能力」，但与上面的插件同源：**只能通过 config plugin 落到生成物上**。

- 现场（实测）：`apps/mobile/android/app/build.gradle` 的 `react { root }` 是 `apps/mobile`，
  RN Gradle Plugin 的 `BundleHermesCTask` 用 `project.fileTree(root)` 当 `@InputFiles` ——
  仓库根 `src/` 与 `packages/` 根本不在输入指纹里。于是改共享层后
  `createBundleReleaseJsAndAssets` 判 `UP-TO-DATE`：16 秒 `BUILD SUCCESSFUL`、APK 时间戳不动、
  包内还是旧 JS（以前只能手动删 `app/build/generated/assets/react/release` 绕过）。
- 修法：`withSharedSourceBundleInputs.ts` 在 prebuild 之后把
  `android/shared-source-bundle-inputs.gradle` 内联进生成的 `app/build.gradle`（marker 之间，幂等）。
  片段只给 bundle 任务**追加** `TaskInputs.files`，不改 `root`、不用 `extraPackagerArgs`、
  不做强制清理——保留增量构建。
- 不经过 prebuild 的场合（`--gradle-only`、直接 `gradlew`）：`node scripts/patch-android-bundle-inputs.mjs`
  补同一段；`scripts/build-android-release.sh` 每次出包前都会跑它，出包后校验
  「bundle 任务真的跑了」+「APK 里的 bundle 与 `build/generated` 下的逐字节一致」。
