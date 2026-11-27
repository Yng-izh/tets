# apps/mobile —— Expo + RN 移动端骨架（W8-17）

> **现状一句话**：只有骨架与装配层。**依赖未 install、未构建、未上真机（NOT_RUN）**，
> 没有页面移植（页面属 w8-18）。任何「跑起来正常」的说法目前都不成立。

## 这个包里有什么

| 路径 | 职责 | 状态 |
|---|---|---|
| `app.config.ts` | Expo 配置。包名 / 应用名读 `config/appIdentity.json`，版本 / versionCode 读根 `package.json`（**不硬编码**），指向 `eas.json` | 已写，未执行 |
| `eas.json` | `development` / `preview` / `production` 三档 profile；`appVersionSource: local` 让包号只认 app config 的真源 | 已写，未提交云端构建 |
| `app/_layout.tsx` `app/index.tsx` `app/settings/*` | Expo Router 薄路由，页面只做 `<Slot/>` 级壳 | 已写，未渲染 |
| `src/shell/composeRoot.ts` | 组合根：平台 → 端口 → feature 用例的**唯一**装配点 | 已写，**单测覆盖** |
| `src/shell/bootstrap.ts` | 启动五态拦截 | 已写，**单测逐态覆盖** |
| `src/shell/providers.tsx` | 主题 / 阅读设置 / 全局错误边界 | 已写，未渲染（RN 未安装） |
| `plugins/withMobileCapabilities.ts` | config plugin 骨架（两条 Android 权限，幂等） | 已写，未 prebuild |
| `plugins/README.md` | 六个原生能力怎么接、失败怎么关闭 | 文档 |

## 没有接入根 tsconfig（属 P4）

根 `tsconfig.json` 的 `include` 只有 `src` + `rspack.config.ts`，**`apps/mobile/**` 不在其中**。
本包因此没有参与主线 `npx tsc --noEmit`。原因不是疏忽：`providers.tsx` 与 `app/**` 需要
`react-native` / `expo` 的类型，而这些包**没有安装**；把没装类型的目录塞进根 tsconfig 只会让主线
类型门禁直接变红，且红得毫无信息量。

因此本包另给了一份 `tsconfig.json`，只覆盖**不依赖任何 RN/expo 模块**的两个装配文件：

```bash
npx tsc -p apps/mobile/tsconfig.json --noEmit   # composeRoot + bootstrap；未安装 RN 依赖也能跑
```

`providers.tsx` 与 `app/**` **既没有类型检查、也没有运行过**（NOT_RUN）。收进根 tsconfig、
接上 `jest-expo` / RNTL / Maestro 属 P4（见 04 §3 测试行）。

## 装配层契约（`composeRoot`）

```ts
const root = composeRoot({
  platform: 'ios' | 'android' | 'web',
  ports: {
    network, secureStore, files,          // 三份基础设施端口
    clock, ids, checksum,                 // 时间 / id / 校验和全部注入（业务侧零 Date/Math.random）
    journalStore, stateStore,             // 迁移 journal + 状态文件
    snapshot, source, target,             // 快照 / 旧库（只读）/ 目标库（无 clear 路径）
    witness, sourceSnapshot,              // 启动判定的两个事实源
    verifiedSnapshots?, listSnapshots?, idbConsistency?,   // 恢复入口的可选证据
  },
  capabilities?: Partial<CapabilityReport>,
})

root.features.boot.decide()                 // F15 判定（复用 migration/boot.ts，不复制逻辑）
root.features.migration.run()               // 迁移编排（幂等、无清库路径、失败原样抛）
root.features.dataProtection.detect()       // 只读安全模式的一致性证据
await root.dispose()                        // 关掉 source / target 句柄
```

三条刻意做成「不好用也不能走偏」的约束：

1. **缺端口直接抛**（列出全部缺失项），不塞默认实现 —— 静默降级的代价是「保存看着成功、其实没写」。
2. **未知平台直接抛**：平台差异只允许出现在装配层，多一个平台值必须先改规范。
3. **Web 的能力报告逐项降级**（存储 → IDB、凭据 → 明文 localStorage、应用内更新 → 不可用），
   而不是一律 `available`：恢复页/诊断要按它决定给不给「从快照恢复」这类路径。

## 启动五态（`runBootstrap`）

| 终态 | 触发 | 会做什么 |
|---|---|---|
| `normal` | `fresh-install` / `migrated` | 进应用；只有 `fresh-install` 才会（且必须再过一道 `mayInitializeEmptyDatabase()`）调用建空库钩子 |
| `legacy-data-found` → `migrating` → `normal` | 有旧数据、目标未提交 | 跑迁移 → **复判**为 `migrated` 才进应用 |
| `migration-failed` | 上次失败 / 本次抛错 / 迁移后复判不是稳态 | 数据保持原样，退回恢复入口；**不自动重跑、不清库** |
| `read-only-safe-mode` | `state-unknown` / 拒启动 / 取事实抛错 | 只读 + 导出；附加一致性证据读不出来也只记录原因，不改变结论 |

负向对照（已写进单测）：把决策伪造成「`migration-failed` 但 `mayInitializeEmptyDatabase: true`」
（模拟上游错标），启动仍**不得**调用建空库钩子 —— 双重保险在 `boot.mayInitializeEmptyDatabase()`
里（它同时要求 `state === 'fresh-install'`）。

## 跨 WP 依赖（本包没有动别人的文件）

- `src/services/chat/storage/migration/**`（`boot.ts` / `launch.ts` / `migrator.ts` / `state.ts` / `ports.ts`）
  —— 启动判定与迁移编排的唯一真源，本包只调用。**改动它们属于 W4-B / W5-3 的 write scope。**
- `src/services/chat/protection/restoreSafeMode.ts` —— 只读安全模式的一致性判定。
- `src/services/net/port.ts` / `platform/filePort.ts` / `platform/secureStore.ts` —— 端口合同（仅 type import）。
- P4 需要把这些临时 deep import 收敛成 `packages/contracts` / `packages/features`（03 §2.1），
  届时 `composeRoot` 的签名不变、只换 import 路径。

## 依赖声明（未安装）

`package.json` 里的依赖**只是声明**。带 `*` 的版本号是刻意的：本机没安装，写不出可信的精确版本，
编一个精确版本比写 `*` 更危险。P1 锁定 Expo SDK 后用 `npx expo install <pkg>` 统一改写并锁 lockfile。
`expo ~58.0.0` / `react-native 0.88.0` / `react 19.3.0` 取自 04 §3 的**候选**基线，
**不是已验证事实**（规范原文要求 P1 重新核对官方兼容表）。

## 怎么复核本包

```bash
# 装配层类型（只覆盖两个纯逻辑文件）
npx tsc -p apps/mobile/tsconfig.json --noEmit

# 组合根 + 五态（fake 端口，不碰网络/IDB）
node --import ./tests/helpers/injected.mjs tests/unit/w8-17-mobile-shell-compose.test.mjs

# 本目录的 lint（见下）
./node_modules/.bin/oxlint apps/mobile
```

`apps/mobile/.oxlintrc.json` 只关了一条 `import/no-default-export`：Expo Router 的页面文件与
`app.config.ts` 都是框架按 **default export** 加载的，这条规则在本目录不可能满足。主线门禁是
`oxlint src`（不含本目录），所以这不是为了绕过门禁，而是让「本目录 lint」也能跑到 0 违规、
不留下 6 条只能靠口头解释的假红。

真机 / 模拟器 / `expo start` / EAS 构建 / `expo-doctor`：**全部 NOT_RUN**（无依赖安装、无原生工程）。
