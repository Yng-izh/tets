# `native/` —— 六个原生能力的端口适配器（W11-04）

本目录是旧壳 `android/app/src/main/java/com/example/deepseekchat/` 里那批 Capacitor 插件的
**端口侧**。四个文件对应四个端口，原生模块句柄一律**注入**（装配层给），不在模块顶层
`registerPlugin` / `requireNativeModule`：

| 文件 | 端口 | 旧 Java | 状态 |
| --- | --- | --- | --- |
| `appUpdateNative.ts` | `AppUpdatePort` | `AppUpdatePlugin.java` | TS 侧完成：门禁 / 下载校验 / 安装调起的**判定**都在这里；真 Java 实现待迁（`apps/mobile/plugins/`） |
| `checkoutNative.ts` | `CheckoutPort` | `CheckoutBrowserPlugin.java` | 同上。Custom Tabs 拉起与「回前台」订阅已就位，结论只认服务端 |
| `deviceIdentityNative.ts` | `DeviceIdentityPort` | `DeviceFingerprintPlugin.java` | 算法**逐字节**同旧插件（含自带 SHA-256）；原生侧可以不提供原始 ANDROID_ID |
| `lifecycleNative.ts` | `LifecyclePort` + 崩溃上报口 | `RenderProcessGoneGuard.java` / `RenderProcessEventStore.java` / `DiagnosticsDevicePlugin.java` | AppState → 端口宿主；事件落盘读取 → `drain()` 水位线 |

未在本目录的两个：`ExportTextPlugin.java`（SAF 导出，属 `FilePort` 的调用方，不是平台端口）
与 `DiagnosticsDevicePlugin.snapshot()`（诊断采集层 `collector.ts` 自己接线，端口表里没有它）。

## 旧插件的方法 → 端口映射（逐项核对用）

### AppUpdatePlugin → `appUpdateNative`

| 旧方法 | 参数 | 返回 / 失败语义 | 端口侧 |
| --- | --- | --- | --- |
| `installed()` | — | `{ version, versionCode, artifactVariant }`；读失败 `reject('读取当前版本失败','INSTALLED_VERSION')` | `installed()`，形状不认识 → `blocked` |
| `manifest()` | — | `{ body, base }`（两个 base 依次试）；全失败 `reject(...,'MANIFEST_NETWORK')` | 不搬：清单解析属 `services/updateManifest.ts`，通过注入的 `latest(channel)` 给候选 |
| `download({id,url,sha256,size,versionCode})` | 见左 | `{ cached }`；校验失败 `reject(message, code)`，code ∈ `INVALID_URL`/`INVALID_HASH`/`INVALID_SIZE`/`SIZE_MISMATCH`/`HASH_MISMATCH`/`PACKAGE_MISMATCH`/`VARIANT_MISMATCH`/`VERSION_MISMATCH`/`SIGNATURE_MISMATCH`/`CANCELLED` | `download()`，并**要求**回它实际校验过的 `sha256`，端口与候选逐字节比对 |
| `install({sha256,size,versionCode})` | 见左 | `{ status: 'installer-opened' }`；失败同上（含 `INSTALLER_BUSY`） | `install()`，非 `installer-opened` 一律失败；`permission-required` → `blocked` |
| `permissionReturned` | — | `{ status:'permission-required', granted }`，**授权后不自动装** | 同上（`blocked` + 文案要求用户再点一次） |
| `downloadProgress` 事件 / `cancel({id})` | — | 进度帧（满格 = 校验通过）/ 取消 | **未接线**（见报告「已知缺口」） |

### CheckoutBrowserPlugin → `checkoutNative`

| 旧方法 | 参数 | 返回 / 失败语义 | 端口侧 |
| --- | --- | --- | --- |
| `open({url})` | 只放行 `https://` 前缀 | `{ opened: true }`；非 https / 起不来 → reject | `openPayPage()`（`requireHttpsPayUrl` 再查一遍，含主机白名单） |
| `resolveLocation({url})` | 同上 | `{ status, location }`（只取 302 的 Location，不跟随） | 可选句柄方法，端口结论不依赖它 |
| —（旧插件没有回前台事件） | — | — | `createNativeCheckoutReturnWatcher().subscribe()` |

### DeviceFingerprintPlugin → `deviceIdentityNative`

| 旧方法 | 参数 | 返回 / 失败语义 | 端口侧 |
| --- | --- | --- | --- |
| `deviceFingerprint()` | — | **永远 resolve**：`{ available:true, deviceFp, strength, source }` 或 `{ available:false, reason }`，`reason` ∈ `android_id_missing` / `android_id_placeholder` / `hash_failed` | `read()`；`available:false` → 抛错（端口没有「没有值」这条路），`deviceFp` 走 `interpretFingerprint` 的形状 + 常量双校验 |
| —（旧插件没有） | — | — | `androidId()`：迁移期句柄，交给 TS 侧 `sha256(lower(trim(ANDROID_ID)) + 包名)` |
| —（旧插件没有） | — | — | `rotate()`：句柄不提供就 `blocked`（客户端不许伪造新身份） |

### RenderProcessGoneGuard / RenderProcessEventStore / DiagnosticsDevicePlugin → `lifecycleNative`

| 旧成员 | 语义 | 端口侧 |
| --- | --- | --- |
| `handle(didCrash, detail)` | **永远 `return true`**（false 会让系统杀掉宿主进程）；重入只记日志 | 不搬：留在原生侧，JS 没有能做的部分 |
| `RenderProcessEventStore.read()` | 每行 `at\tevent\tdidCrash\tdetail` | `renderProcessEvents()` → `drain()` |
| `DiagnosticsDevice.renderProcessEvents()` | `{ events:[{at,event,didCrash,detail}], source }`；读失败 `reject(...,'RENDER_PROCESS_EVENTS_UNAVAILABLE')` | `drain()` 返回 `{ events, dropped }`，水位线注入 |
| `DiagnosticsDevice.snapshot()` | 机型 / 系统 / WebView | 不搬：`collector.ts` 已有接线 |
| —（`AppState`） | 前后台 | `createNativeLifecyclePort({ appState })` |

## 三件必须照抄的事（改了就出事）

1. **设备指纹算法**：`sha256(ANDROID_ID.trim().toLowerCase(Locale.US) + 包名)`，64 位小写十六进制。
   包名来自 `config/appIdentity.json` 的 `applicationId`（猜错 = 所有老用户变新用户）。
2. **禁降级**：候选 `versionCode` 必须**严格大于**已安装值；这一条只在
   `appUpdatePort.enforceCandidateGates` 里判，本目录不另写一份。
3. **支付结论只认服务端**：没有订单查询接口时整条链路 `blocked`（连收款页都不许开）。
