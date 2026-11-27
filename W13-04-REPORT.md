# W13-04 报告：附件正文注入上下文 / 渠道能力闸门 / 解析器端口与实现 / 附件仓储与外部导入

- 分支：`wp/w13-04`（基线 `bd08757e`）
- 工作区：`05-工作仓库/wt/w13-04`
- 范围：只改 `src/features/attachments/**`、新建 `src/infrastructure/attachments/**`、`tests/unit/w13-04-*.test.mjs`、本报告
- 依赖：**零新增**（`package.json` / `pnpm-lock.yaml` 未动，未执行任何 install）

---

## 一、改动清单

### 新增（`src/features/attachments/`）

| 文件 | 内容 |
|---|---|
| `parserPort.ts` | `ParserPort` / `ParserInput` / `ParserOutput` / `ParsedDocument` / `ParserCachePort` 端口形状；`parseCacheKey`（`<sha256>@<parserVersion>`）、`selectParser`、`assertWithinParserLimits`、`fileExtensionOf`；失败分类 `AttachmentParseError`（`encrypted` / `corrupt` / `unsupported` / `too-large` / `no-capability`）+ `parserFail` / `isAttachmentParseError`；`DEFAULT_PARSER_LIMITS`（复用 `LIMITS.attachments.maxSizeMb`） |
| `contextBuilder.ts` | 子项 A：`buildContextPlan` / `renderContextText` / `estimateTokens` / `truncateToTokens` / `TRUNCATION_MARKER`（纯函数，零 IO） |
| `providerCapabilityGate.ts` | 子项 B：`gateAttachmentSend` / `removeBlockedAttachments` / `channelKindOf` / `supportsDocumentAttachments` / `degradeUnavailable` |
| `index.ts`（改） | 追加导出上面三个模块；既有导出不变 |
| `README.md`（改） | 公开 API 表补 4 行、测试映射补 W13-04 三个用例文件 |

### 新增（`src/infrastructure/attachments/`，基础设施层）

| 文件 | 内容 |
|---|---|
| `parsers/txt.ts` | **真实现**：BOM 剥离（UTF-8 / UTF-16LE / UTF-16BE）+ 换行归一（CRLF/CR → LF）+ NUL 与非法 UTF-8 失败关闭 + 字节/字符预算 |
| `parsers/docx.ts` | **真实现**：`fflate.unzipSync` 只解 `word/document.xml`，token 状态机抽正文（`w:p`→换行、`w:br`/`w:cr`→换行、`w:tab`→制表符、XML 实体解码、`w:delText`/`w:instrText` 排除并计入 `warnings`）；CFB → `encrypted`，非 zip / 解不开 / 缺部件 → `corrupt` |
| `parsers/pdf.ts` | **桩 + 明确失败**：头校验（`%PDF-` 缺失 → `corrupt`）、`/Encrypt` → `encrypted`、其余 → `no-capability`（带 `requiredDependency` 与用户可读文案）；**不返回空正文** |
| `parsers/index.ts` | 注册表 `createParserRegistry`（选解析器 → 预算 → 缓存键 → 命中即返回）+ `createMemoryParserCache` + `DEFAULT_PARSERS`（顺序 docx→pdf→txt） |
| `attachmentRepository.ts` | 子项 D：三表 → `AttachmentPorts`（meta / original / serverId / parse progress）+ `ParserCachePort`（`attachment_texts`）。只做映射与 SQL；坏 `payload` 抛错；`writeMeta` 保留既有 `server_id` |
| `externalImportPort.ts` | 子项 D：外部文件（用鲸落打开 / 分享 / 剪贴板）→ 草稿的端口契约 + `materializeExternalImport` + 内存 fake（队列 / peek / drain / 拒绝账本） |
| `index.ts` | 公开出口 |

### 新增（测试）

- `tests/unit/w13-04-parsers.test.mjs`（26 条）
- `tests/unit/w13-04-attachment-gate.test.mjs`（27 条）
- `tests/unit/w13-04-repository.test.mjs`（14 条）

---

## 二、四子项要点

### A. `contextBuilder.ts` —— 发送前注入计划

- **取舍可见**：超预算的一份进 `injected[]` 且 `kind: 'truncated'`、`omittedChars`/`omittedTokens` 非零、正文尾部追加 `…（后文已省略）`；完全放不下的进 `dropped[]`（`reason: 'budget-exhausted'`，detail 带「需要 N token，剩余 M」）。`notices[]` 汇总成一条可直接显示的话。**没有任何一条会静默消失。**
- **去重**：按 `sha256`（同一份原件换名字仍是同一份）优先、退回 `attachmentId`（id 本身是 `att:<sha256>`）；本会话更早轮次已注入的按 `already-injected` 跳过，不占预算。
- **解析中**：进 `pending[]` + `notices[code='parsing']`，不参与注入。
- 纯函数：无时钟、无随机、无 IO；同入参两次调用 `deepEqual`（用例 CTX-12 断言）。
- token 估算是**确定性近似**：CJK 1 字 ≈ 1 token，其余 4 字符 ≈ 1 token（`estimateTokens`，换成真 tokenizer 只改这一个函数）。截断按**码点**切，不劈开代理对（CTX-15）。

### B. `providerCapabilityGate.ts` —— 渠道能力闸门

- 能力表只有一处（`supportsDocumentAttachments`）：`official` 不支持文档，`third-party` / `internal` 支持，`unknown` **失败关闭**（按不支持处理）。
- `gateAttachmentSend({providerKind, drafts})` → `{ allowed, blocked, recovery, removableIds, degraded }`。`providerKind` 同时接受 `services/api/providers.ts` 的原始 `ProviderKind`（`deepseek`/`anthropic`/`openai`/`ours`）与本模块的能力档位写法，**不新增跨层 import**。
- **官方渠道 + 文档 → `blocked: [official-no-document-attachment]` + `recovery: 'remove'` + `removableIds`**；配 `removeBlockedAttachments` 让「移除并发送」有确定实现（用例 GATE-05 走完「拦截 → 移除 → 重新判定放行」全程）。
- #955：`readable: false` 只进 `degraded`（`attachment-unavailable`），**永不拦截**；`degradeUnavailable` 返回正文原样 + 缺失项标「<文件名>（附件不可用）」，不抛错、不吞正文。
- 文案：给出 `code`（界面映射 i18n）+ 中文兜底 `label`（本包不许改 `src/i18n/**`，但「静默」比「文案不完全本地化」危险得多）。

### C. 解析器（端口注入形态）

- 缓存键 = **`sha256 + parserVersion`**（`parseCacheKey` → `<sha256>@<parserVersion>`；版本串自带 `@` 也能正确拆分）。同内容同版本只解析一次（CACHE-01）；版本变化键变、必然重算（CACHE-02）；不同内容互不串味（CACHE-03）。
- **只缓存成功**：失败不写缓存，避免一次误判被永久锁死（CACHE-04）。
- 失败分类明确、互不折叠：`encrypted`（CFB 容器 / PDF `/Encrypt`）、`corrupt`（非 zip / zip 解不开 / 缺 `word/document.xml` / 无 `%PDF-` 头 / NUL 字节 / 非法 UTF-8）、`unsupported`（不认识的扩展名）、`too-large`（字节或字符超限，**拒绝不截断**）、`no-capability`（PDF）。
- **PDF 一项见第三节，标 NOT_RUN。**

### D. `attachmentRepository.ts` + 外部导入端口

- 三表映射：`attachment_meta`（保真 `payload` JSON + 可查询投影列）、`file_objects`（BLOB 原件 + sha256）、`attachment_texts`（解析文本缓存 + 解析进度保留行）。
- 纪律：坏 `payload` **抛错**（不静默当空元数据）；`writeMeta` 先读旧 `server_id` 再写（`INSERT OR REPLACE` 会先删行，否则一次改名就把上传结果抹掉 —— REPO-04 专门断言）；`saveServerId` 对不存在的附件抛错；`writeOriginal` 缺元数据时给出「必须先写元数据」而不是外键报错。
- `externalImportPort.ts`：懒读取（`readBytes()` 而非字节字段，分享进来的是 URI）、每条请求带 `requestId`、拒绝必须带原因（`name-missing` / `empty-file` / `too-large` / `read-failed` / `unsupported` / `user-cancelled`）+ 内存 fake（`enqueue` / `peek` / `drain` / `rejections`）。

---

## 三、PDF：NOT_RUN（如实标注）

**结论：本包没有 PDF 正文解析能力，`pdf.ts` 是桩，一调用就抛 `no-capability`（不是返回空正文、不是返回二进制噪声）。**

- 缺什么：`package.json` 里没有任何 PDF 解析依赖。PDF 正文抽取需要「流解码（Flate/LZW）+ 交叉引用表 + 字体编码 / ToUnicode CMap」，零依赖自研等于重写 pdf.js，超出本包且必然不可靠。本包已确认**不能**安装：铁律禁止 `pnpm install` / 改 `package.json` / `pnpm-lock.yaml`。
- 建议最小依赖：`pdfjs-dist`（已在 `pdf.ts` 的 `PDF_REQUIRED_DEPENDENCY` 常量里写明，错误详情也带这个字段）。
- 需要谁批准：**仓库依赖审批（维护者 / release 负责人）+ 本波次工作包编排者**。批准并加入依赖后，只需把 `pdf.ts` 的 `parse` 换成真实现、`parserVersion` 从 `pdf@0` 抬到 `pdf@1`（缓存键会自动失效），端口与调用方一行不用改。
- 现在做对的四件事（都已真跑）：无能力时**失败关闭**；`%PDF-` 缺失报 `corrupt`（不把改名文件引向「等 PDF 支持」）；`/Encrypt` 报 `encrypted`（原因比「无能力」更准确、更能指导用户）；错误详情带 `requiredDependency` 与可读文案。

**因此 PDF 的真解析路径 = NOT_RUN**；`tests/unit/w13-04-parsers.test.mjs` 的 PDF-01/02/03 断言的是「桩给出的错误分类正确」，不是「PDF 文本抽取正确」。

---

## 四、验收结果（逐条真跑）

| 命令 | 结果 |
|---|---|
| `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-04-parsers.test.mjs` | **PASS** — tests 26 / pass 26 / fail 0 |
| `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-04-attachment-gate.test.mjs` | **PASS** — tests 27 / pass 27 / fail 0 |
| `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-04-repository.test.mjs` | **PASS** — tests 14 / pass 14 / fail 0 |
| `node tests/run-layer.mjs unit` | **PASS 304 / FAIL 1 / SKIP(env) 0 / NODE-SKIP 4**（Total 305，elapsed 125.7s）。唯一 FAIL 是 `tests/unit/capabilities-docs-sync.test.mjs`（**既有漂移，非本包改动**，见第五节）；NODE-SKIP 4 条是 `dist/` 无产物与 POSIX 进程组用例的环境性跳过，与本包无关 |
| `node node_modules/typescript/bin/tsc --noEmit` | **PASS**（exit 0，无输出） |
| `node scripts/check-architecture.mjs` | **PASS** — 规则 10 条，扫描 475 个 src 文件，allowlist 放行 0 处 |
| `node scripts/check-module-boundaries.mjs` | **PASS** — 15 个 feature / 122 个文件，跨 feature 引用 3 处（均非本包），D08 文档契约违规 0 条 |

补充执行环境说明：本 worktree 起初没有 `node_modules`，按 `..\w12-05` 的做法建了指向 `wt\lead\node_modules` 的 junction（`mklink /J`），未安装任何包。第一次尝试失败一次（`mklink` 未成功、`require('idb')` 报 MODULE_NOT_FOUND），第二次成功（`node -e "require('idb');require('fflate')"` → `ok`）。

---

## 五、唯一红灯的归因（不是本包引入）

`tests/unit/capabilities-docs-sync.test.mjs` 失败 3~4 条子测试，形态是「`docs/capabilities/api.md` / `css.md` 里登记的数字与实时复算不一致」，例如 `expected: 21, actual: 20`、`expected: 68, actual: 66`。

**归因理由（两条独立证据）**：

1. **方向不可能**：本包对 `src/**` 的改动全是**新增文件** + `index.ts` 追加导出。该用例的复算口径是「扫描 `src/**` 后统计命中」。新增文件只可能让命中变**多**，而失败形态是复算值比文档值**少**（21→20、68→66）= 文档记的比代码里存在的东西多，属于文档快照漂移，只能是别的改动删/改代码后没人更新文档。
2. **`docs/**` 未被本包触碰**：`git status` 只有 `src/features/attachments/*`、`src/infrastructure/attachments/*`、`tests/unit/w13-04-*`（本报告另计）。

**处置建议**：由维护 `docs/capabilities/*.md` 的那条线按 `scripts/lib/*AssumptionAudit.mjs` 的复算结果刷新快照；本包不越界改 `docs/**`（铁律第 4 条）。

---

## 六、未覆盖项 / 后续

1. **PDF 真解析** —— NOT_RUN，见第三节（缺依赖 + 待批准）。
2. **真机 / 真 SQLite** —— 仓储只在内存 SQL 替身（`memoryDriver.ts`）上验证：真机 `expo-sqlite`、磁盘满、加密库、大 BLOB 写入性能均 **NOT_RUN**（与本仓 W8-11 同口径）。`file_objects.bytes` 存 BLOB 的形态在真机上应改为「原件路径 + 哈希」（schema 注释已写明），本包未改 schema。
3. **`attachment_texts` 缺列** —— 该表没有 `cursor` / `carry_hex` / `warnings` 列（schema 归 `storage/**`，本包禁止改）。因此
   - 解析进度（`ParseProgress.cursor` / `carryHex`）用保留 `parser_version = 'parse-progress@1'` 的行 + `content` 存 JSON、`char_count` 存 cursor 来承载；
   - 解析文本缓存命中时 `warnings` 为空数组（正文与版本准确）。
   建议后续给该表补 `cursor` / `carry_hex` / `warnings` 三列后把这两处临时映射换成真实列。
4. **`message_attachments` 引用面** —— 按任务范围只封装三表，引用关系仍由 `storage/sqlite/repository.ts` + `refCounts.ts` 负责，本包未重写。
5. **平台层真实入口** —— `externalImportPort` 只有契约 + 内存 fake；`Intent.ACTION_SEND` / iOS Share Extension / Web `postMessage` 的真实现属 `src/infrastructure/platform/**`（别的包的范围），此处 **NOT_RUN**。
6. **UI 接线** —— 闸门与注入计划都是逻辑层产物：界面按钮「结构上不出现」、草稿残留时的「移除并发送」按钮、`notices` 的展示都还没接（`apps/mobile/**` / `components/**` 不在本包范围）。i18n 文案映射（`code` → 翻译键）同样待接。
