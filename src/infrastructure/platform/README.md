# 平台适配端口（W8-16）

本目录补齐 11 §6 端口表里 Web 端与原生端都缺的**六个**端口。每个端口三件套：

| 文件 | 作用 |
| --- | --- |
| `xxxPort.ts` | 契约：类型、错误种类、共享的分类 / 校验函数、能力探测返回什么 |
| `xxxPortWeb.ts` | Web 实现：把浏览器 API 或注入的原生桥收成一个端口 |
| `xxxPortFake.ts` | 测试替身：可脚本化失败，供合同测试与界面开发用 |

`capability.ts` 是共同词汇：`available` / `degraded` / `blocked` + 原因（`supported` /
`permission-denied` / `insecure-context` / `missing-bridge` / `not-implemented` /
`unsupported-platform` / `notice-only`）。**能力缺失只能降级或阻断**：`blocked` 由
`requireCapability()` 抛 `CapabilityError`，`degraded` 必须带一条给人看的原因。没有「返回
true 假装成功」这条路（C08 / A29）。

合同测试：`tests/unit/w8-16-platform-adapters-contract.test.mjs` —— 同一组检查跑 Web 与 fake
两份实现，另有负向对照（每个防护都配一个「故意去掉它」的实现，必须让对应检查变红）。

## 六个端口

| 端口 | 一句话职责 | 关键否决点 |
| --- | --- | --- |
| `lifecyclePort` | 前后台可见性 + 在线 / 离线提示 | `connectivityProvesService` 恒为 `false`：有网 ≠ 服务可用，任何「服务可达」API 都不提供 |
| `clipboardAudioPort` | 剪贴板读写 + 提示音 | 权限拒绝 / 自动播放被拦 → 抛 `denied` / `autoplay-blocked`，绝不 resolve |
| `checkoutPort` | 打开收款页 + 支付核验 | 只有 `verifiedBy: 'server'` 的 `paid` 才算已付；客户端自报与打开页面都不产生支付结论 |
| `deviceIdentityPort` | 设备标识 | 禁止跨平台同一指纹（idfv / idfa / oaid / imei / androidId / mac / serial … 一律拒绝） |
| `appUpdatePort` | 更新检查与安装 | 渠道白名单 + 验签（无验签实现则阻断）+ runtimeVersion 兼容 + 禁止降级 |
| `dataProtectionPort` | F15 门面：快照 / 备份 / 恢复 | 恢复必须先预览拿一次性票据；底层 `{ ok: false }` 转异常；覆盖型导入必须显式确认 |

### 能力矩阵（当前实现）

| 端口 | Web（浏览器） | 原生（Expo） | 没有后端时 |
| --- | --- | --- | --- |
| lifecycle | `available`（连通性读不到时 `degraded/not-implemented`） | 由 `AppState`/`NetInfo` 注入同一 `LifecycleHost` | `blocked/missing-bridge` |
| clipboard+audio | `available`；拒绝时 `degraded/permission-denied` | 同一套 Web API 走 WebView | `blocked/missing-bridge` |
| checkout | 有核验接口才 `available` | 原生收银台桥 | 无核验接口 → `blocked`（整条流程不可用，不是「先付再说」） |
| deviceIdentity | `available`（站点存储） | 平台 keystore 桥 | `blocked/missing-bridge` |
| appUpdate | `degraded/notice-only`：只能提示新版本，不能安装 | 更新桥 + 公钥验签 | 无验签实现 → `degraded/missing-bridge`，`apply()` 抛 `signature-required` |
| dataProtection | 有快照运行时 `available`；无归档后端时归档 `blocked/not-implemented` | 同一门面（后端由原生侧提供） | 快照 `blocked/missing-bridge` |

## 六个 Android 自研 Java 插件 → Expo Modules / Config Plugin 迁移表

原有 6 个自研 Java 插件是 WebView 时代的胶水。迁移到 Expo Modules（原生能力）+ Config Plugin
（构建期注入）后，对应关系如下。**「状态」列全部是 `NOT_RUN`：本工作包只写了 TS 端口层，
没有在真机上安装 / 运行过任何一个原生模块**（见下方声明）。

| 原 Java 插件 | 能力 | Expo Modules（运行时）/ Config Plugin（构建期） | 对应 TS 端口 | 状态 |
| --- | --- | --- | --- | --- |
| `AppUpdate` | 检查更新、下载 APK、拉起系统安装器 | Expo Module `AppUpdate`：`installed()` / `latest(channel)` / `install(url, sha256)`；Config Plugin 注入渠道名与验签公钥（`expo-build-properties` + 自定义 plugin 写 `AndroidManifest` meta-data） | `appUpdatePort` | NOT_RUN |
| `CheckoutBrowser` | 打开内置收款页 / 外部浏览器、返回结果 | Expo Module `CheckoutBrowser`：`openPayPage(url) → opened`；回调只回「已打开/已关闭」，**不回支付结果**（支付状态一律服务端查单） | `checkoutPort` | NOT_RUN |
| `DeviceFingerprint` | 生成 / 读取设备标识（原实现会拼硬件字段） | Expo Module `DeviceIdentity`：`read()` / `rotate()`，只允许返回平台 keystore 里的**安装级**随机 id；不允许返回 idfv/oaid/imei 等硬件字段（端口层做了深度扫描，返回即拒） | `deviceIdentityPort` | NOT_RUN |
| `DiagnosticsDevice` | 设备与崩溃诊断采集 | 复用 `expo-application` / `expo-device` 读非标识类信息；崩溃走 `sentry-expo`；Config Plugin 注入 DSN。**不并入** `deviceIdentityPort`（诊断信息与身份是两件事，混用就会把硬件字段带进身份） | 既有 `services/diagnostics`（端口未重写） | NOT_RUN |
| `ExportText` | 导出文本到剪贴板 / 分享 / 另存 | `expo-clipboard`（剪贴板）+ `expo-sharing` / `expo-file-system`（另存）；对应 `navigator.clipboard` 的降级链在 `clipboardAudioPortWeb.ts` | `clipboardAudioPort`（剪贴板部分） | NOT_RUN |
| `ExternalFile` | 打开外部文件 / 选择文件 | `expo-document-picker`（选择）+ `expo-file-system` + `expo-intent-launcher`（打开）；Config Plugin 声明 `content://` FileProvider 与 `<queries>` | 既有 `services/platform/filePort`（另有合同测试） | NOT_RUN |

迁移原则：**Java 侧的每个「能力」都必须能在 TS 端口层被探测（`capability()`）并能在缺失时
降级/阻断**。插件名、桥方法与上面表格不一致时，以端口为准改桥，不要把端口的门禁移到 Java 里
（移过去之后 iOS 侧就是空白，而空白会被当成「成功」）。

## 真机未验证声明（NOT_RUN）

以下全部 **NOT_RUN**，本工作包没有跑过任何真机 / 模拟器 / 原生构建：

- 6 个 Expo Module（`AppUpdate` / `CheckoutBrowser` / `DeviceIdentity` / 诊断 / `expo-clipboard` 链路 / `expo-document-picker` 链路）的**实际安装与调用**：NOT_RUN。
- 安装包验签（公钥打包、签名不匹配时的拒绝路径）：NOT_RUN。TS 侧只验证了「没有验签实现就阻断」与「验签返回 false 就拒绝」，公钥与真实签名的验证未在设备上执行。
- Android 系统安装器拉起、`content://` FileProvider 授权、`<queries>` 可见性：NOT_RUN。
- iOS 侧（App Store 不允许自更新）：NOT_RUN，预期 `appUpdatePort` 恒为 `degraded/notice-only`，未在 iOS 上验证。
- `dataProtectionPort` 在真实 IDB + 原生文件系统上的恢复（含断电式中断后的回滚点）：NOT_RUN。门面只包住 `services/chat/backup.ts` 已有行为，那部分由 DP-1 / P3-f / W6-B 的用例覆盖，**不是本工作包重新验证的**。
- 权限拒绝的真实系统弹窗（剪贴板 / 麦克风 / 通知）：NOT_RUN。TS 侧用注入宿主模拟 `NotAllowedError`，真实系统行为未验证。

Web 侧已在纯 Node 环境用注入宿主跑通合同测试（不依赖浏览器 API）；这不等于浏览器现场验证，
浏览器差异（Safari 剪贴板手势要求、AudioContext 首次用户手势）仍是 NOT_RUN。

## 交叉依赖（不在本包写作用域内，未修改）

- `services/appUpdate.ts::nativeUpdate` —— 真实的更新桥仍是这一层的旧实现；`appUpdatePortWeb` 只接受注入，未替换它。
- `services/chat/backup.ts::openRestoreRuntime` —— `dataProtectionPortWeb.openWebDataProtection()` 动态调用它，未改动其语义。
- `utils/clipboard.ts::copyText` 目前返回 boolean 的旧调用点仍在用；`clipboardAudioPort` 是新契约，旧调用点迁移属于调用方工作包。
