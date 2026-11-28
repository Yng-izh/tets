# W14-06 · Windows 上让 `expo prebuild` 真的跑通，并产出可安装 Android APK

- 分支：`wp/w14-06`，基线 `8d4de7ea`
- 环境：Windows 10 amd64 / Node v22.23.2 / pnpm 12.21.0 / JDK 21（`D:/android-tools/jdk-21.0.13+9`）
  / Android SDK `D:/android-sdk`（build-tools 35.0.0、36.0.0）/ Gradle `D:/android-tools/gradle-8.14.3`
- 仓库路径含非 ASCII：`...\05-工作仓库\wt\w14-06`
- 纪律：**没有装任何 npm 依赖**（无 `pnpm install` / `npm install`），根 `package.json` 的
  `version=1.4.0-beta.10` / `androidVersionCode=17` **未改动**，没有 `git push`。

## 0. 结论

| 子项 | 结论 | 一句话 |
| --- | --- | --- |
| A · prebuild 能在本机跑通 | **PASS** | 两个真实缺陷（`fs.cpSync` 非 ASCII 静默失效、`tinyglobby.globSync` 同步死循环）已定位并绕过，`√ Finished prebuild` |
| A · 产物齐全（gradle/manifest/file_provider/queries） | **PASS** | 逐项核对见 §4 |
| A.4 · versionCode 单源保持 | **PASS** | 根 `package.json` 仍是 17；`--version-code` 只覆盖生成物，双源风险见 §5 |
| B · Gradle 打出 APK | **FAIL** | 卡在 JS 打包 `:app:createBundleReleaseJsAndAssets`，完整报错见 §6.3；修复点在 W14-06 写入范围之外 |
| C · 签名指纹与 `appIdentity.json` 比对 | **部分** | 证书**文件**层已比对一致（`e7c5baee…`）；因无 APK，`apksigner verify --print-certs` 未在 APK 上执行 |

**没有把失败写成「理论可行」**：B 项就是失败，报错原文在 §6.3。

## 1. 子项 A：`withPackageRefactor` 卡死的根因

`expo prebuild` 的表现：打印 `√ Created native directory` → `- Running prebuild` → **永久挂住**。
`DEBUG='expo:config-plugins:*'` 时最后一行是

```
android.dangerous: withAndroidExpoPlugins ➜ withPlugins ➜ withStaticPlugin ➜ withPackageRefactor ➜ withDangerousMod
```

之后没有任何输出。逐层剥离后是**两个独立缺陷**，第一个不修，第二个根本走不到。

### 根因 1：`fs.cpSync` 在「目标路径含非 ASCII」时静默什么都不做

`@expo/cli` 的 `copyTemplateFiles` 用 `fs.cpSync` 把模板 `android/` 拷进项目。Node v22.23.2 +
Windows 下，目标路径带 `05-工作仓库` 时 **既不报错也不创建任何文件**，于是 prebuild 打印
「√ Created native directory」，磁盘上却是空的，后面所有 manifest / gradle mod 都在空气上跑。

实测（`cptest.mjs`，同一源目录、同样 `{recursive:true}`）：

| 目标路径 | 结果 |
| --- | --- |
| ASCII 临时目录 | 正常拷贝，返回 |
| 非 ASCII 仓库路径 | **不抛异常、目标目录不存在** |
| 非 ASCII 仓库路径 + `mkdirSync` + `copyFileSync` 手写递归 | 正常 |

修法：把 `fs.cpSync` / `fs.promises.cp` 换成显式递归拷贝（`mkdirSync` + `readdirSync` +
`copyFileSync`，符号链接用 `readlinkSync`+`symlinkSync` 还原）。

### 根因 2：`tinyglobby.globSync` 在「`**` + 通配文件名」模式上同步死循环

`@expo/config-plugins/build/android/Package.js:122` 里，`getCurrentPackageForProjectFile` 调

```js
globSync(path.join(projectRoot, `android/app/src/${type}/java/**/${fileName}.@(java|kt)`))
```

`withPackageRefactor` 的第一次调用就是它。`tinyglobby@0.2.17` 对这个模式**同步死循环**——事件
循环被占住（连 `setTimeout` 都不触发，所以看门狗也不会响），表现就是「卡在 Running prebuild」。

实测（同一进程、同一目录，逐个模式单独跑）：

| 模式（`.../android/app/src/main/java` 下） | 结果 |
| --- | --- |
| `**/MainApplication.@(java|kt)`（字面文件名） | 4ms 返回 |
| `**/*.@(java|kt)`（通配文件名） | **永不返回** |
| `**/*.java`（把扩展通配展开后） | 正常返回 |

也就是说：与「目录不存在」「非 ASCII」都无关，是**通配段 + `@()` 扩展通配**这个组合。
`globSync` 在整个 `@expo/config-plugins` / `@expo/prebuild-config` / `@expo/cli` 里只有 9 处调用，
Android 侧只有 2 处（`Package.js:122`、`Paths.js:152`），语义都是「找 Java/Kotlin 项目文件」。

修法：给 `tinyglobby.globSync` 加一层实现——带 `**` 的模式改由垫片自己走目录树 + 做段匹配
（支持 `**` / `*` / `?` / `@(a|b)`，默认只返回文件、`/` 分隔、`cwd`/`absolute` 与 fast-glob 对齐），
无 `**` 的模式仍交给原实现。不改 `node_modules`，不装包。

### 顺带排除的猜测（都不是原因，记录以免后来人重走）

- `MainApplication.@(java|kt)` 的 glob：4ms 返回，无关
- 用 junction / `subst W:` 把 cwd 变成 ASCII：无效，`process.cwd()` 会解回真实非 ASCII 路径
- `@expo/cli` 解析不到：**非问题**。`./node_modules/.bin/expo` 能直接跑（`58.1.22`）；
  `npx.cmd` / winuxcmd 的 `timeout.exe` 跑不了 sh shim，那是 shell 问题，不是解析问题
- `babel-preset-expo` 解析不到：**非问题**，prebuild 与 Metro 的 babel 变换都正常
  （打包报错是依赖解析，不是 babel）

### 修在哪

- 新增 `apps/mobile/plugins/prebuild-compat.cjs`（**不是** expo 配置插件，是 `--require` 垫片，
  文件头有完整说明），通过 `NODE_OPTIONS=--require` 在 expo CLI 之前加载
- 新增 `scripts/build-android.mjs`（一键：prebuild → versionCode 覆盖 → 证书 → Gradle → 校验）

## 2. 可复现的成功命令

prebuild 单独跑（**这是能跑通的那条**）：

```bash
cd apps/mobile
NODE_OPTIONS='--require C:/绝对路径/apps/mobile/plugins/prebuild-compat.cjs' \
  ./node_modules/.bin/expo prebuild --platform android --no-install
```

输出：

```
- Creating native directory (./android)
√ Created native directory
- Updating package.json
√ Updated package.json | no changes
- Running prebuild
» android: userInterfaceStyle: Install expo-system-ui in your project to enable this feature.
- Running prebuild
√ Finished prebuild
```

或者用脚本（推荐，路径不用手写）：

```bash
node scripts/build-android.mjs --prebuild-only          # 只 prebuild
node scripts/build-android.mjs --clean                  # 干净重来 + Gradle + 校验
node scripts/build-android.mjs --help
```

> **裸跑 `npx expo prebuild --platform android --no-install` 一定卡死**，因为它不加载垫片。
> 这不是「配置没写对」，是本机 Node/Windows + 非 ASCII 路径下的两个上游缺陷；要么带上
> `NODE_OPTIONS`，要么用脚本。长期解法（另开单）：把仓库挪到 ASCII 路径，或等
> tinyglobby / Node 修。

## 3. `@expo/cli` / `babel-preset-expo` 解析（未装任何包）

- `apps/mobile/node_modules/.bin/expo` → `58.1.22`，`exit 0`
- `@expo/cli` 在 pnpm 严格布局里是 `expo` 的**同级**目录
  （`.pnpm/expo@58.1.0_…/node_modules/@expo/cli`），从 `apps/mobile` 直接 `require.resolve('@expo/cli')`
  解析不到——但**没有任何地方需要这么做**：生成出来的 `android/app/build.gradle` 用的是
  `require.resolve('@expo/cli', { paths: [require.resolve('expo/package.json')] })`，
  `settings.gradle` 同理（`expo` / `react-native` 作为锚点）。实测 prebuild 与 Gradle 都解析成功。
- `babel-preset-expo@58.0.27` 由 `babel-preset-expo` 直接被 `expo` 依赖，Metro 打包时正常加载。

结论：**不需要装包、不需要改 node_modules**。为让 `require('idb')` 能在本 worktree 生效，
本 worktree 建了两个 junction（`node_modules`、`apps/mobile/node_modules` 指向 `wt/lead` 的
同名目录，目录内容的真实存储仍是 `deepseekapp/node_modules/.pnpm`）——这是本机 worktree 的
隔离手段，不入库。

## 4. prebuild 产物核对（逐项实际读文件）

| 检查项 | 结果 |
| --- | --- |
| `android/app/build.gradle` | 存在 |
| `namespace` | `com.example.deepseekchat` |
| `applicationId` | `com.example.deepseekchat` |
| `versionCode` | `17`（来自根 `package.json`） |
| `versionName` | `1.4.0-beta.10` |
| `minSdkVersion` / `targetSdkVersion` / `compileSdk` | 取自 `expo` 版本目录（24 / 36 / 36） |
| `AndroidManifest.xml` | 存在 |
| `res/xml/file_provider_paths.xml` | 存在，含 `cache-path` / `external-cache-path` / `external-path` |
| `file_provider` 声明 | `androidx.core.content.FileProvider`，`authorities="com.example.deepseekchat.fileprovider"`，`@xml/file_provider_paths`，`exported="false"` + `grantUriPermissions="true"` |
| Custom Tabs `<queries>` | `<intent><action VIEW/><category BROWSABLE/><data scheme="https"/></intent>` |
| 原生模块 meta-data | `AppUpdate` / `CheckoutBrowser` / `DeviceFingerprint` / `DiagnosticsDevice` 四条（`skeleton-pending-migration`，即骨架占位，符合当前阶段） |
| 安装权限 | `REQUEST_INSTALL_PACKAGES` 已声明 |
| Kotlin 包目录 | `android/app/src/main/java/com/example/deepseekchat/{MainActivity,MainApplication}.kt`（`withPackageRefactor` 确实执行了） |

`app.config.ts` 未做任何改动（版本/versionCode 从根 `package.json` 读，身份从
`config/appIdentity.json` 读）。

## 5. A.4 · versionCode 双源风险

- 根 `package.json`：`version=1.4.0-beta.10`、`androidVersionCode=17`，**一个字节都没动**
  （黄金测试钉着这两个值）。
- 若需要更高 versionCode 才能覆盖已装包，用
  `node scripts/build-android.mjs --version-code 18`：脚本**只改生成的
  `android/app/build.gradle`**（`versionCode 17` → `versionCode 18`），不动根 `package.json`。
  **双源风险**：此时 `package.json` 的 17 与 APK 里的 18 不一致，`config/appIdentity.json`
  之外的「声称的版本」会失真；发布流水线必须显式传同一个值，否则台账与实际包版本会漂移。
  这是本工作包刻意选择的权宜（改根值会打破黄金测试），**建议后续单**把 versionCode 收到
  单一来源（例如发布脚本注入 `android/app/build.gradle` 并回写台账）。

## 6. 子项 B：Gradle 构建 → **FAIL**（如实记录）

分三次推进，前两次是环境卡口（已解），第三次是**真实失败**。

### 6.1 卡口一：Java 17 toolchain（已解）

```
* What went wrong:
Could not determine the dependencies of task ':gradle-plugin:settings-plugin:compileKotlin'.
> Cannot find a Java installation on your machine (Windows 10 10.0 amd64) matching:
  {languageVersion=17, vendor=any vendor, implementation=vendor-specific, nativeImageCapable=false}.
  Some toolchain resolvers had provisioning failures: foojay (... Could not HEAD
  'https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1+2/OpenJDK17U-jdk_x64_windows_hotspot_17.0.21.1_2.zip'.).
```

本机只有 JDK 21，RN/Expo 的 gradle-plugin 要 **JDK 17 toolchain**，Gradle 试图自动下载而直连
GitHub 超时（`Connection timed out: getsockopt`）。本机 GitHub 必须走代理，于是给脚本加了
`--proxy http://127.0.0.1:7897`（映射成 `-Dhttp(s).proxyHost/Port` + `GRADLE_OPTS`），
Gradle 把 JDK 17 下载到 `~/.gradle/jdks`。

### 6.2 卡口二：AGP 要求 Gradle ≥ 9.4.1（已解）

```
Caused by: java.lang.IllegalStateException: Minimum supported Gradle version is 9.4.1. Current version is 8.14.3.
Try updating the 'distributionUrl' property in .../android/gradle/wrapper/gradle-wrapper.properties
to 'gradle-9.4.1-bin.zip'.
```

`D:/android-tools` 只有 Gradle 8.14.3，而 prebuild 生成的工程用 AGP 9（`gradle.properties` 里
`android.builtInKotlin=false` / `android.newDsl=false` 就是 AGP 9 的 opt-out）。用项目自带的
wrapper 拉 `distributionUrl`（已写在仓库里，不是新依赖）：

```bash
node scripts/build-android.mjs --gradle-only --gradle wrapper --proxy http://127.0.0.1:7897
```

→ `Welcome to Gradle 9.4.1!`，编译一路推进到 JS 打包。

### 6.3 真实失败：JS 打包（`:app:createBundleReleaseJsAndAssets`）

```
> Task :app:createBundleReleaseJsAndAssets
Expo Autolinking module resolution enabled
Starting Metro Bundler
...
 WARN  The package ...\deepseekapp\node_modules\.pnpm\expo@58.1.0_.../node_modules\expo contains an
       invalid package.json configuration. ...
 WARN  Attempted to import the module "...\apps\mobile\node_modules\expo-router\package.json" which
       is not listed in the "exports" of "...\.pnpm\expo-router@58.0.33_.../node_modules\expo-router" ...
Android Bundling failed 6982ms ..\..\deepseekapp\node_modules\.pnpm\expo-router@58.0.33_ea938bd40053c79fda0327db7fbde459\node_modules\expo-router\entry.js (1129 modules)
Unable to resolve "../src/presentation/chat/ChatWorkbench.js" from "apps\mobile\app\index.tsx"
  21 | import { ChatWorkbench, ZERO_INSETS, type ChatWorkbenchLabels } from '../src/presentation/chat/ChatWorkbench.js'

> Task :app:createBundleReleaseJsAndAssets FAILED
```

```
* What went wrong:
Execution failed for task ':app:createBundleReleaseJsAndAssets'.
> Process 'command 'cmd'' finished with non-zero exit value 1
```

`BUILD FAILED in 17m 18s`，脚本退出码 **1**，因此**没有任何 APK 产出**：

- APK 路径（本该在）：`apps/mobile/android/app/build/outputs/apk/release/app-release.apk` —— 不存在
- 大小 / `aapt dump badging` 关键行：**无法提供**
- `apksigner verify --print-certs`：**未在 APK 上执行**

事实层面：`apps/mobile/src/presentation/chat/ChatWorkbench.tsx` **存在**，而 `app/index.tsx`
用的是 ESM 风格 `.js` 后缀 import；Metro 没有把 `ChatWorkbench.js` 映射到 `ChatWorkbench.tsx`。
仓库里**没有** `metro.config.js`（也没有根级 metro 配置），走的是 Expo 默认配置；同时上面两条
`exports` 告警说明本 worktree 的依赖解析处于非干净状态（`apps/mobile/node_modules` 是指向
另一个 worktree 的 junction，本 worktree 未安装依赖）。

**为什么不在这里修**：可能的修法都要动 W14-06 写入范围**之外**的文件——新增
`apps/mobile/metro.config.js`（给 `resolver.sourceExts` / `.js`→`.tsx` 兜底）或改
`apps/mobile/app/**` 的 import 后缀。按工作包边界，这应另开单（见 §9）。

## 7. 子项 C：签名指纹

### 7.1 已完成的比对（证书文件层）

| 项 | 值 |
| --- | --- |
| `config/appIdentity.json` → `expectedCertSha256` | `e7c5baee517ca2b2258950e934521f2fad448d00f72f2ff7297bdf4fa00aa8a1` |
| 发布用证书 | `C:\Users\gzb\.android\debug.keystore`（`/root/.android/debug.keystore` 的本机同款，见 `docs/RELEASE-MANUAL.md` §3/§4） |
| `keytool -list -v` 读出的 SHA-256 | `E7:C5:BA:EE:51:7C:A2:B2:25:89:50:E9:34:52:1F:2F:AD:44:8D:00:F7:2F:2F:F7:29:7B:DF:4F:A0:0A:A8:A1` |
| 比对 | **一致** |
| **expo 模板自带的** `android/app/debug.keystore` | `FA:C6:17:45:…:3B:9C` —— **与期望不一致**，若直接用它签，已装用户**装不上** |

所以 `scripts/build-android.mjs` 会把发布证书复制到生成出来的
`android/app/debug.keystore`（release 构建类型在生成的 `build.gradle` 里用的就是
`signingConfigs.debug`），并在日志里打印比对结果。

### 7.2 未完成的部分（如实说明）

因为 §6.3 没有产出 APK，`apksigner verify --print-certs <apk>` 这一步**没跑**，
「APK 里的证书指纹 == expectedCertSha256」这一条**未被证明**（只证明了喂给构建的 keystore 是对的）。
APK 一旦能打出来，脚本会自动执行该步并打印两条指纹的比对结论。

### 7.3 覆盖安装命令与前置条件

```bash
adb devices                       # 先拿 serial
adb -s <serial> install -r "C:/…/apps/mobile/android/app/build/outputs/apk/release/app-release.apk"
```

`install -r` 能成功覆盖，必须**同时**满足：

1. **同包名**：已装包 `applicationId` 也是 `com.example.deepseekchat`
2. **同签名**：已装包的签名证书 == 新包签名证书（本例 `e7c5baee…`）；
   签名不同会被系统拒绝（`INSTALL_FAILED_UPDATE_INCOMPATIBLE`），只能先卸载（会丢数据）
3. **版本不降级**：已装 `versionCode` ≤ 新包 `versionCode`（本例根值 17；若已装机是 17 或更高，
   需要 `--version-code` 提到更高值，见 §5）
4. debug 构建类型额外要求：若新包是 debuggable，已装包也必须是 debuggable（同包名同签名下
   release→debug 覆盖会被拒）

## 8. 验收命令与实际退出码

| # | 命令 | 实际结果 |
| --- | --- | --- |
| 1 | `node -e "require('idb');console.log('ok')"` | `ok`，**exit 0**（需 §3 的两个 junction；未建时是 `MODULE_NOT_FOUND`） |
| 2 | `node scripts/build-android.mjs --help` | 打印帮助，**exit 0** |
| 3 | `cd apps/mobile && npx expo prebuild --platform android --no-install` | 裸命令**卡死**（被 kill）；带 `NODE_OPTIONS=--require …/prebuild-compat.cjs` 的等价命令 → `√ Finished prebuild`，**exit 0**。原因见 §1 |
| 4 | `node scripts/build-android.mjs` | **exit 1**（`:app:createBundleReleaseJsAndAssets` 失败，报错见 §6.3）。注：我用 `| tail` 包装观察输出，管道把外层退出码吃成 0；脚本自身 `process.exitCode = 1` |
| 5 | `apksigner verify --print-certs <apk>` | **未执行**（无 APK） |

## 9. 未覆盖项 / 风险 / 后续单

1. **【阻塞 B】JS 打包解析失败**（§6.3）：`app/**` 的 `.js` 后缀 import 指不到 `.tsx`，
   Metro 无 `metro.config.js` 兜底。需要：新增 `apps/mobile/metro.config.js` 或在
   `apps/mobile/app/**` 统一 import 后缀。**超出 W14-06 写入范围，未修**。
2. **本 worktree 依赖是 junction 借来的**（未安装依赖）：两条 `exports` 告警与此相关；
   打包失败是否也受其影响**未能隔离**（换到真正装过依赖的 worktree 复跑一次即可判定）。
3. **APK 层签名未被证明**（§7.2）：需要 B 先通。
4. **versionCode 双源**（§5）：根 `package.json` 与生成 `build.gradle` 可能不一致。
5. **原生模块仍是骨架**：manifest 里四条 `skeleton-pending-migration` 说明 Kotlin 侧
   AppUpdate / CheckoutBrowser / DeviceFingerprint / RenderProcessGuard 的实现不在本工作包内
   （`withAndroidNativeModules.ts` 只负责把声明写进 manifest / 资源）。
6. **构建耗时**：首次 `assembleRelease`（Gradle 9.4.1 下载 + JDK17 toolchain + CMake 原生编译）
   约 17 分钟且需要代理；后续增量会快很多。脚本日志固定写到
   `%TEMP%\jingluo-w14-06\logs\`（ASCII），`--project-cache-dir` 也在 ASCII 目录。
7. **裸 `expo prebuild` 仍然会卡**（§2 注）：垫片只在脚本/带 `NODE_OPTIONS` 时生效。
   根治要么搬仓库到 ASCII 路径，要么等上游修（Node `fs.cpSync` / tinyglobby）。
8. 为不让数百 MB 生成物入库，根 `.gitignore` 增加了 `apps/mobile/android/`。

## 10. 本次改动的文件

| 文件 | 说明 |
| --- | --- |
| `apps/mobile/plugins/prebuild-compat.cjs` | **新增**。`--require` 垫片：修 `fs.cpSync` 非 ASCII 静默失效 + 接管带 `**` 的 `globSync` |
| `apps/mobile/plugins/withAndroidNativeModules.ts` | 修 3 处真实 bug：`withAndroidManifest` 是**双参**不是柯里化；manifest mod 里要读 `config.modResults.manifest.application[0]`（原来读 `modResults.application`）；新增 `res/xml/file_provider_paths.xml` 的 dangerous mod |
| `scripts/build-android.mjs` | **新增**。一键 prebuild → versionCode 覆盖 → 证书 → Gradle → `apksigner` 校验，支持 `--help/--clean/--prebuild-only/--gradle-only/--dry-run/--variant/--version-code/--arch/--proxy/--gradle` |
| `.gitignore` | 增加 `apps/mobile/android/` |
| `apps/mobile/android/**` | prebuild 生成物，**不入库** |
