# AGENTS.md

本文件给所有参与本仓库的智能体与协作者看。**动手前先读规范正文。**

## 必读

- Issue 规范：[`docs/ISSUE-STANDARD.md`](docs/ISSUE-STANDARD.md)
- 协作流程（认领 / 分支 / 验收）：[`docs/CONTRIBUTING-ISSUES.md`](https://github.com/zzy-repo/deepseek-app/blob/test/429-error-mapping/docs/CONTRIBUTING-ISSUES.md)

## 三条硬规则

1. **任务只认 GitHub Issue。** 聊天里的口头计划不算任务；开工前把 Issue 状态改成 `status:in-progress`，完成后按该 Issue 的关闭条件关闭。
2. **一次只做一件事。** 一条 Issue 最多 5 项必做内容；发现问题另开 Issue 或记入 follow-up backlog，不在原单堆积。
3. **不许伪造完成。** 必须给修复前失败证据、回归真实输出、UI 截图（390 / 360）、未测边界。模拟结果不得写成真机通过。

## Issue 关闭纪律（closing keyword）

> **事故（2026-11-19，PR #389）**：正文第 49 行写了
> `Closes #362? 不——域 1+2 只是十域中的两域，母单 #362 保持开启。`
> 作者本意是**否定**，但 GitHub 的 closing keyword 解析器**只看字符串、不看语义**：
> squash 合并（14:44:51Z）后一秒（14:44:53Z）就把追踪单 #362 自动关了。而 #362 阶段二
> 实际只完成 2/5（A/E 完成，B/C/D 未完成）、L0 耗时目标未达成、6 个命名违规未改、
> 5 个 fixture 还在散放。16:09:06Z 才人工 reopen —— 那 1 小时 24 分里，这单对所有人
> 都是"看起来完成了"，剩余工作没有承接单。

规则：

1. **PR 正文禁止对追踪单用 closing keyword。** 目标是母单（标题带 `[TRACK]` / `[追踪]`
   的汇总单，如 #362 / #301 / #285 / #245 / #62）时，**只写 `Refs #N`**，
   不写 `Closes / Fixes / Resolves #N`（含 `Closes: #N`、大写的 `CLOSES #N`）。
2. **否定句一样会被匹配。** `Closes #362? 不` / `这个 PR 不 Closes #362` 都算数 ——
   关键词后面只要跟一个 `#数字` 就成立，问号、括号、"我是否定意思"一概不看。
   想表达"不关它"，**就别把那串字写出来**：写「母单 #362 保持开启」「Refs #362」即可。
   需要举例说明规则时，用 `Closes #N`（`N` 不是数字，构不成引用）。
3. **追踪单只允许人工关闭**，且必须在 checklist 全部 ✅ 之后，按下面的命令手动关。
   任何一个子项没完成就继续挂着，未完成项另开承接单。
4. **普通 issue 可以由 PR 自动关闭**，但**合并后必须核对被引用 issue 的状态**：
   `gh issue view <n> --json state,title,closedAt` 逐条确认；关错了立刻 reopen，
   并在该单评论里写清"被 PR 误关、剩余工作是什么"。
5. **合并前核对 CI 全绿，并且分清"是谁红的"。** `gh pr view <n> --json statusCheckRollup`；
   若红的是 main 上的既有问题、与你的改动无关，**先修 main，不要在红的基础上叠加 PR** ——
   PR 的 CI 跑的是 merge-ref（main + 你的分支），main 一红，所有在飞的 PR 都跟着红，
   最后谁也说不清是谁弄坏的。（实测：为 #362 落地本节的 #411 就被 #402 拖红 —— main 上
   `src/services/memory` 带 324 条 lint 错误，而 #402 是在自身 CI 已 FAILURE 时被合并的，见 #417。）

官方口径（GitHub docs: Linking a pull request to an issue）：关键词只有 9 个 ——
`close / closes / closed / fix / fixes / fixed / resolve / resolves / resolved`；可带冒号、
不分大小写；引用形态有 `#10`、`owner/repo#100`、完整 issue URL 三种；只看 **PR 描述和
commit message**，且只在 PR 指向**默认分支**时生效。自动关闭发生在**合并那一刻**，
写错了改正文也救不回来（只能 reopen）。

```bash
# 合并后核对被引用的 issue 有没有被误关
gh issue view <n> --json state,title,closedAt
# 追踪单人工关闭（先确认 checklist 全 ✅）
gh issue edit <n> --remove-label status:in-progress --add-label status:done
gh issue close <n> --comment "checklist 全 ✅，阶段 X 完成；剩余：<无/已转 #M>"

# 合并前自查 PR 正文（可选脚本，见下）
node scripts/check-issue-close-keywords.mjs --pr <pr-number>
node scripts/check-issue-close-keywords.mjs --body-file pr-body.md --strict
```

静态检查状态：`scripts/check-issue-close-keywords.mjs` 能查出「正文 closing keyword 指向
`[TRACK]`/`[追踪]` 单」，**但目前没有进 CI**——接线要改 `.github/workflows/ci.yml`
（加 `pull-requests: read` 权限 + 一步 `--strict`），而落地这条规则的那次改动只覆盖文档与
模板。**在接线完成前，它只能手动跑：别把"脚本存在"当成"规则生效"。** 追踪：见
[`docs/ISSUE-STANDARD.md`](docs/ISSUE-STANDARD.md) 第七节。

## 常用命令

```bash
# 认领
gh issue comment <n> --body "/claim 分支 feat/xxx"
gh issue edit <n> --remove-label status:todo --add-label status:in-progress

# 查看当前可做
gh issue list --label status:todo

# 关闭（先打 done 标签）
gh issue edit <n> --remove-label status:review --add-label status:done
gh issue close <n>
```

### 网络：GitHub 必须走代理

本机直连 github 不通（`github.com` 被解析到 `57.155.223.240`；`git fetch` 报
`RPC failed; curl 28 ... port 443`，`git push` 报 `GnuTLS recv error (-110)`）。
**所有** fetch / push / ls-remote / gh 命令都要带代理，否则表现为超时或 TLS 中断：

```bash
export https_proxy=http://127.0.0.1:7897
export http_proxy=http://127.0.0.1:7897

# 一次性写法（不常驻环境变量）
timeout 120 env https_proxy=http://127.0.0.1:7897 http_proxy=http://127.0.0.1:7897 \
  git fetch origin --prune
timeout 120 env https_proxy=http://127.0.0.1:7897 http_proxy=http://127.0.0.1:7897 \
  git push --force-with-lease=<branch>:<old-sha> origin <branch>

# 不依赖本地 ref 缓存的复核（推完必查）
timeout 60 env https_proxy=http://127.0.0.1:7897 git ls-remote --heads origin <branch>
# socks5 亦可：-x socks5h://127.0.0.1:7897，或 ALL_PROXY=socks5h://127.0.0.1:7897
```

磁盘卫生（清 `node_modules` 不删 worktree）见
[`docs/RELEASE-MANUAL.md`](docs/RELEASE-MANUAL.md) 第 10 节第 6 条。

## 禁止

- 提交真实 API Key、管理 Token、签名下载链接
- 把用户反馈原始日志 / 联系方式写进 Issue
- 直接 push `main`（发布走 release 分支）
- 同时跑多台模拟器；重构建串行（内存有限）
- `git add -A` 提交无关改动

## AI 协作红线（Monorepo 解耦，Phase 1 起生效）

> 本节自 Phase 1 起对本仓库所有 AI 编程会话生效。违反以下任一条的改动，即使 CI 暂时放行，也必须在合并前回退。
> 依据：`docs/architecture/FILE-STORAGE-DECOUPLE-PLAN.md` §5.4、§六。

### 1. 新增文件/存储能力前，先定 Port，再写实现

- **禁止什么**：未在 `packages/contracts` 定义或复用既有 Port，就直接写文件读写、对象存储、SQLite/IDB 事务、备份/归档代码；以及在 `apps/mobile/src/presentation/**`、`src/components/**` 中直接写任何存储或文件读写代码（含 `expo-file-system` / `expo-sqlite` / `idb` 的直接调用）。
- **为什么**：表现层直接碰 IO，会把平台细节、错误语义、清理责任粘在 UI 上，使 Web / Mobile / 测试替身无法共用同一套契约。本仓库 §1.2 病灶 1（页面层穿透 `src/infrastructure/platform/native/filePortNative.js`）与病灶 4（生产入口静态导入 `createFake*Port`）就是这么长出来的。
- **正确做法**：先在 `packages/contracts`（`./files`、`./storage`、`./backup`、`./attachments`、`./migration`）确认已有 Port，能复用就复用；确需新增则先补 Port 与错误码，再在 `packages/infrastructure` 落平台实现（按环境分入口），由 `apps/mobile/platform` 或 `shell/` 做装配注入；`app/**`、`presentation/**`、`components/**` 只允许依赖 Port 类型与 use case。

### 2. `packages/contracts` 只放契约，不放实现

- **禁止什么**：把平台实现（含任何 `expo-*` / `idb` / `react*` / `@capacitor/*` / DOM / Node 内置依赖）、IO 代码（读写文件、开库、ZIP/加密编解码）、或业务用例（编排、策略、时序决策）塞进 `packages/contracts`。
- **为什么**：contracts 是零依赖的类型真源，一旦引入实现就会被上层反向依赖，退化成第二个 `shared` 垃圾桶——这正是本次解耦要消灭的形态（§5.2 `MONO-CONTRACTS-ZERO` 规则）。它一旦变脏，Web/Mobile 双端包体和测试替身就再次耦合。
- **正确做法**：contracts 只写 Port 接口、DTO、错误码枚举、Limits 常量与极少量纯函数（如 `normalizeLogicalPath`）；平台实现进 `packages/infrastructure/<环境子路径>`，业务编排进 `packages/core/<域>`，测试替身进 `packages/testing`。判断标准：写进 contracts 的文件不得出现任何 `import` 第三方包。

### 3. 门禁阈值与 allowlist 只降不升

- **禁止什么**：抬高 `scripts/check-mono-boundaries.mjs` 的 `ALLOW_MAX`、往 allowlist 增加条目、加 `// eslint-disable` / `@ts-ignore` / 改 `tsconfig` `paths` 绕过边界检查，来消除边界报错。
- **为什么**：豁免是债务的隐形记账，加一条就等于永久放弃对一处越界的拦截；AI 在限流下最容易选这条"最快变绿"的路，几次之后门禁就形同虚设（§5.2 全部规则要求 `ALLOW_MAX = 0`）。
- **正确做法**：报错说明依赖方向错了，就修正依赖方向——把实现下沉到 `packages/infrastructure`、把用例上提到 `packages/core`、把契约补进 `packages/contracts`，改走 `@jingluo/*` 包名而非相对路径。`ALLOW_MAX` 只能随债务清理而下调，任何上调须在主 PR 描述里单列并由人评审。

### 4. 涉及 schema / 归档格式 / 文件布局的改动，必须四门禁全绿再提交

- **禁止什么**：改完就提交，或只跑单个测试/单个门禁；把"本地看起来没问题"当作通过。
- **为什么**：这几类改动同时影响 Web 与 Mobile 两端持久化、备份恢复与归档兼容，任何一处漏检都会在真机升级或恢复路径上变成数据事故（§六：任一层缺证据即 BLOCKED）。
- **正确做法**：提交前依次跑通，四步全 exit 0 才算完成：

```bash
node scripts/check-mono-boundaries.mjs
node scripts/check-architecture.mjs
node scripts/check-module-boundaries.mjs
pnpm test
```

  涉及归档格式或恢复路径时，再补 `pnpm run test:contracts && pnpm run test:backup && pnpm run test:recovery`；报告里贴真实退出码与输出摘要，不得编造结果。
