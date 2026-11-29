/**
 * 「设置 → 数据管理 → 导入分享会话」（粘贴 DeepSeek 官方分享链接 → 本机会话）的解析与导入内核。
 *
 * 本文件只被新建，不改任何既有文件；接线（把按钮从 `disabled` 接上来）由别人做。
 *
 * 它做两件事：
 *   1. {@link parseShareLink}：把用户粘贴的文本规范化成 `https://chat.deepseek.com/share/<id>`
 *      并取出 `shareId`。这一步是**纯字符串处理，已经完全实现**，不依赖任何外部依据。
 *   2. {@link importSharedConversation}：抓分享页/接口原文 → 解析成既有归档会话类型
 *      `ArchiveSessionFile` → 交给注入的写入函数落本机。编排已就位，
 *      但**「解析」这一段目前显式返回「本版不支持」**，原因见下。
 *
 * ── 查证结论（2026-11-29，本工作树 `05-工作仓库/wt/lead`） ──────────────────────
 *
 * A) 本仓库**没有**任何现成的 DeepSeek 分享链接解析器：
 *    · `src/services/chat/history/` 下 `urlImport.ts` 解析的是「导出包的 ZIP 下载直链」
 *      （Range 分块下载 + ZIP 魔数校验 + 走 `importHistory(file)`），与分享页无关；
 *      `schema.ts` / `toLocal.ts` / `format.ts` / `importArchive.ts` 全部围绕
 *      `deepseek_data-*.zip`（manifest.json + chat_sessions/{id}.json + chat_session_index.json）；
 *    · 全仓（排除 node_modules）grep `chat.deepseek.com/share`、`shareId`、`sharedConversation`、
 *      `分享会话` 均无命中，唯一命中是 `SettingsScreen.tsx` 里那句写死 `disabled` 的按钮本身。
 * B) 旧版 Web 的 `src/components/settings/SettingsDialog.tsx` 里**没有**「导入分享会话」这一块，
 *    也搜不到 `importShare` / `shareLink` —— 那一行按钮只存在于移动端设置页
 *    （`apps/mobile/src/presentation/settings/SettingsScreen.tsx` 的「导入分享会话」块），
 *    背后没有任何实现，不是「写好了没接线」，而是从来没写过。
 * C) 分享页本身**缺少数据结构依据**：
 *    · 实测 `GET https://chat.deepseek.com/share/<任意 id>` 返回 HTTP 200，正文只有 SPA 空壳
 *      （抓到的可见文本就是 "DeepSeek"），会话内容由前端脚本再发内部接口取；
 *    · 该内部接口既未公开，本仓库也没有任何响应样例/夹具可照抄字段名；
 *      DeepSeek 官方文档（api-docs.deepseek.com）只覆盖 /chat/completions 等开放 API，
 *      不含分享会话接口。
 *
 * ── 因此本版的选择：不硬造 ───────────────────────────────────────────────────
 *
 * 「把分享页映射成 `ArchiveSessionFile`」需要知道分享接口的真实字段名（消息树、role、片段类型、
 * 时间格式、标题）。缺少这份依据时照想象编字段名，写出来的只会是一个永远解析失败、
 * 却看起来"实现了"的模块——那比明确说"不支持"更糟。所以：
 *
 * · `parseShareLink` 真实现（不需要依据，且已有明确规则）；
 * · 导入链路真编排：抓取失败 → 网络失败原因；写入被拒 → 写入被拒原因；
 * · {@link sharePayloadToArchiveSession} 是**唯一的空缺位**，现在只做一件有意义的事：
 *   如实报告拿到的响应是什么形状（JSON / HTML / 纯文本、多少字符），并返回
 *   `sharePageUnrecognized`（页面结构不认识）；
 * · {@link SHARE_LINK_IMPORT_READY} 是总开关，保持 `false`：本版入口直接以结构化结果
 *   回答"本版不支持"，不去打无意义的网络请求。
 *
 * 要真正跑通，还需要（缺一不可）：
 *   1. 一份真实的分享接口响应样例（抓包或让服务端转发），据此把
 *      `sharePayloadToArchiveSession` 里的映射补完，并加进 `tests/fixtures/`；
 *   2. 一个能拿到该响应的通道：分享页是客户端渲染，直接 GET 页面拿不到会话数据，
 *      需要 App 直连该内部接口（含必要的请求头/风控处理，随时可能变），
 *      或由自家服务端做转发（推荐，接口变更只改服务端）；
 *   3. 本机写入的接入：见 {@link ShareImportDeps.writeSession} 注释里的既有链路；
 *   4. 上面 1–3 都成立后把 `SHARE_LINK_IMPORT_READY` 翻成 `true`，并把
 *      `SettingsScreen.tsx` 那行按钮的 `disabled` 拆掉。
 *
 * ── 约定 ────────────────────────────────────────────────────────────────────
 * · 不用 `any`、不用 `require()`、不新增任何 npm 依赖；
 * · 会话结构**复用**既有归档类型 `ArchiveSessionFile`（见 `src/services/chat/history/types.ts`），
 *   这里不另造一套会话/消息类型；
 * · 失败一律是**判别联合**而不是抛错：这些失败都是正常业务分支。
 */

import type { ArchiveSessionFile } from '../../../../../src/services/chat/history/types.js'

/**
 * 总开关：本版为 `false`。
 *
 * 显式标成 `boolean`（而不是字面量 `false`）是为了让下面的导入编排保持「活代码」：
 * 它要照常被类型检查，而不是因为常量折叠变成不可达分支。翻成 `true` 的唯一前提见文件头。
 */
export const SHARE_LINK_IMPORT_READY: boolean = false

/**
 * 官方分享链接的规范形态：`https://chat.deepseek.com/share/<shareId>`。
 * 这里只在文本里**定位**这段片段，真正的 url 一律由下方重新拼（见 parseShareLink 注释），
 * 所以用户文本里别处的域名不会被当成抓取目标。
 */
const SHARE_URL_PATTERN =
  /(?:https?:\/\/)?(?:www\.)?chat\.deepseek\.com\/share\/([A-Za-z0-9_-]{6,64})/i

/** 判断「是不是 DeepSeek 域名」用的宽松特征串（仅用于给出更准确的中文原因）。 */
const DEEPSEEK_HOST_HINT = 'chat.deepseek.com'

/** `parseShareLink` 可能给出的原因键。 */
export type ShareLinkReasonKey =
  /** 输入是空的（只粘贴了空白） */
  | 'shareLinkEmpty'
  /** 文本里没有 chat.deepseek.com，不是 DeepSeek 的链接 */
  | 'shareLinkNotDeepSeek'
  /** 是 DeepSeek 域名，但路径不是 /share/<id>（多半粘成了对话页或首页） */
  | 'shareLinkNotSharePath'
  /** 域名与 /share/ 都对，但 id 不合法或缺失（字符不在 [A-Za-z0-9_-] 或长度不足 6） */
  | 'shareLinkBadId'

/** {@link parseShareLink} 的结果：成功给出规范 url 与 shareId，失败给出原因键。 */
export type ShareLinkParseResult =
  | { ok: true; url: string; shareId: string }
  | { ok: false; reasonKey: ShareLinkReasonKey }

/** 链接层原因键 → 中文人话（界面直接显示这一句，不再自己拼）。 */
const SHARE_LINK_REASON_TEXT: Record<ShareLinkReasonKey, string> = {
  shareLinkEmpty: '请先粘贴 DeepSeek 分享链接。',
  shareLinkNotDeepSeek:
    '这不是 DeepSeek 的分享链接：链接里找不到 chat.deepseek.com。请打开要导入的会话，点「分享」复制官方链接。',
  shareLinkNotSharePath:
    '这是 DeepSeek 的链接，但不是分享链接：分享链接的路径形如 /share/xxxxxxxx。请在会话里点「分享」后复制链接。',
  shareLinkBadId:
    '分享链接里的会话 id 不合法（只允许字母、数字、- 和 _，长度 6–64 位）。可能是复制时被截断了，请整条重新复制。',
}

/** 链接层原因键 → 中文人话。 */
export const shareLinkReasonText = (reasonKey: ShareLinkReasonKey): string =>
  SHARE_LINK_REASON_TEXT[reasonKey]

/** 为了给出「id 不合法」这条更准确的原因：先看文本里有没有 /share/ 这一段。 */
const SHARE_PATH_HINT = /\/share\//i

/**
 * 从用户粘贴的文本里取出分享链接。
 *
 * 实现要点（都是有意为之）：
 * · **容忍包裹物**：从聊天框里复制常带着说明文字、引号、尖括号，所以用「在文本里定位」而不是
 *   整串匹配；`parseShareLink` 只要求文本中**含有**一条合法分享链接。
 * · **只信 id，不信原串**：返回的 `url` 一律重新拼成 `https://chat.deepseek.com/share/<id>`
 *   （scheme/host 都不用用户给的），这样即使原文里混了别的域名，也不会把抓取目标带偏。
 * · **协议随便、规范成 https**：用户粘贴 `http://` 或省略 `https://` 都能用；
 *   拼回去的统一是 https（DeepSeek 分享页只走 https）。
 * · 不依赖全局 `URL`：只用一条正则，Hermes / Node / 测试环境行为一致。
 */
export const parseShareLink = (raw: string): ShareLinkParseResult => {
  // 全角空格、换行、首尾引号之类：先清理，再判空。
  const text = raw.replace(/[\u3000\s]+/g, ' ').trim()
  if (text === '') {
    return { ok: false, reasonKey: 'shareLinkEmpty' }
  }
  const matched = SHARE_URL_PATTERN.exec(text)
  if (matched !== null) {
    const shareId = matched[1]
    return { ok: true, url: `https://chat.deepseek.com/share/${shareId}`, shareId }
  }
  // 没匹配上：按「差在哪一层」给原因，避免一律说「链接不对」让用户不知道该改什么。
  if (!text.toLowerCase().includes(DEEPSEEK_HOST_HINT)) {
    return { ok: false, reasonKey: 'shareLinkNotDeepSeek' }
  }
  if (!SHARE_PATH_HINT.test(text)) {
    return { ok: false, reasonKey: 'shareLinkNotSharePath' }
  }
  return { ok: false, reasonKey: 'shareLinkBadId' }
}

/** 抓取分享页/接口原文的结果（**原文**，不预先假设是 HTML 还是 JSON）。 */
export type ShareFetchResult =
  /** `text` 是响应正文原文：可能是 SPA 的 HTML 空壳，也可能是接口的 JSON。 */
  | { ok: true; text: string }
  /** 抓不到：网络不通、超时、离线，或服务端回了非 2xx（`status` 有值时为 HTTP 失败）。 */
  | { ok: false; reason: 'network' | 'http'; status?: number; detail?: string }

/** 写入本机的结果。 */
export type ShareWriteResult =
  /** 写入成功，给出本机会话 id。 */
  | { ok: true; sessionId: string }
  /** 写入被拒（存储满、迁移未完成、安全模式等），`detail` 是可直接展示的中文原因。 */
  | { ok: false; detail: string }

/**
 * 导入所需的外部能力，全部由接线方注入——本模块不认识 fetch，也不认识数据库。
 *
 * 为什么用注入而不是直接调：抓取通道还没定（App 直连内部接口 vs 自家服务端转发，见文件头），
 * 写入必须在既有链路上做（暂存 → 合并 → 提交，或者按 merge 策略走 features/history）。
 * 这两件事一变，本文件一行都不用改。
 */
export type ShareImportDeps = {
  /**
   * 按 shareId 取分享内容的**原文文本**。
   *
   * 注意：直接 GET `https://chat.deepseek.com/share/<id>` 只会拿到 SPA 空壳（实测正文只有
   * "DeepSeek"），拿不到会话数据；真正的实现要么直连那个内部接口（带必要请求头、随时可能变），
   * 要么由自家服务端转发后返回同一份 JSON。传哪一份都行——原文交给
   * {@link sharePayloadToArchiveSession} 判定。
   */
  fetchSharePayload: (shareId: string) => Promise<ShareFetchResult>
  /**
   * 把一个 `ArchiveSessionFile` 写进本机（既有链路，本模块不重复实现）：
   *
   * · 最小写法（单会话直写）：
   *   `toLocalSession(file)`（`src/services/chat/history/toLocal.ts`）得到
   *   `LocalSession { session, images }` → `db.saveSession(session, files)`
   *   （`src/services/chat/db.ts`）。
   * · 想走「导入暂存 + 合并策略」这套（推荐，和 ZIP 导入同一路径）：
   *   `toLocalSession(file)` → `db.addStagingSession(session)` + `db.saveStagingFiles(files)`
   *   → `db.commitStaging()`；要按 merge / skip / overwrite 生效则走
   *   `features/history` 的 `planImport` + `commitImport`。
   */
  writeSession: (file: ArchiveSessionFile) => Promise<ShareWriteResult>
}

/** 导入可选项。 */
export type ImportShareOptions = {
  /** 取消信号：抓取前后各查一次（抓取本身不支持中断时，靠这次检查避免把结果写进去）。 */
  signal?: AbortSignal
}

/** 导入层原因键：链接层的 4 个原因 + 导入过程自己的原因。 */
export type ImportShareReasonKey =
  | ShareLinkReasonKey
  /** 本版不支持：缺少分享页数据结构依据（见文件头），入口直接返回它，不发网络请求 */
  | 'shareImportUnsupported'
  /** 抓取失败（网络不通 / 超时 / 离线 / 非 2xx） */
  | 'shareFetchFailed'
  /** 拿到响应了，但结构不认识，无法映射成会话 */
  | 'sharePageUnrecognized'
  /** 解析出来是空会话（0 条消息），不写进本机 */
  | 'shareSessionEmpty'
  /** 本机写入被拒 */
  | 'shareWriteRejected'
  /** 用户取消 */
  | 'shareImportCancelled'

/**
 * {@link importSharedConversation} 的结果：判别联合。
 * 成功带导入的会话标题与消息条数；失败带原因键 + 中文可读原因。
 */
export type ImportShareOutcome =
  | { ok: true; title: string; messageCount: number; sessionId: string }
  | { ok: false; reasonKey: ImportShareReasonKey; message: string }

/** 导入层原因键 → 中文人话。 */
const IMPORT_REASON_TEXT: Record<ImportShareReasonKey, string> = {
  ...SHARE_LINK_REASON_TEXT,
  shareImportUnsupported:
    '本版不支持导入 DeepSeek 分享会话：缺少分享页的数据结构依据（分享页是客户端渲染的空壳，' +
    '内部接口未公开、仓库里也没有真实响应样例）。请改用上面的「上传」或「从链接导入」。',
  shareFetchFailed: '抓取分享内容失败：网络不通或服务端暂时不可用，请确认网络后重试。',
  sharePageUnrecognized: '分享内容的结构不认识：拿到的不是预期的会话数据（可能已改版或被拦截）。',
  shareSessionEmpty: '分享内容里没有可导入的消息（0 条），未写入本机。',
  shareWriteRejected: '本机写入被拒绝，导入未生效。',
  shareImportCancelled: '导入已取消，未写入本机。',
}

/** 导入层原因键 → 中文人话。 */
export const importShareReasonText = (reasonKey: ImportShareReasonKey): string =>
  IMPORT_REASON_TEXT[reasonKey]

/** 统一的失败结果构造：原因键与中文文案永远一起来，调用方不需要再查表。 */
const importFail = (
  reasonKey: ImportShareReasonKey,
  message?: string
): ImportShareOutcome => ({
  ok: false,
  reasonKey,
  message: message ?? IMPORT_REASON_TEXT[reasonKey],
})

/** 响应原文的形状判定结果（只做字符串级判断，不假设任何字段名）。 */
type PayloadShape = 'json' | 'html' | 'text' | 'empty'

/** 看一眼原文首字符就知道拿到的是什么：用来在"不认识"时如实说明，而不是含糊其辞。 */
const payloadShape = (text: string): PayloadShape => {
  const head = text.trim().slice(0, 1)
  if (head === '') {
    return 'empty'
  }
  if (head === '{' || head === '[') {
    return 'json'
  }
  if (head === '<') {
    return 'html'
  }
  return 'text'
}

/** 形状 → 中文说法（写进"结构不认识"的说明里）。 */
const SHAPE_TEXT: Record<PayloadShape, string> = {
  json: 'JSON',
  html: 'HTML（多半是分享页空壳）',
  text: '纯文本',
  empty: '空正文',
}

/**
 * 取消检查：写成函数而不是内联比较。
 *
 * 内联写两次 `signal?.aborted === true` 会被控制流分析收窄——第一处比较之后，
 * 第二处看到的类型已经是 `false | undefined`，与 `true` 无重叠，tsc 报 TS2367。
 * 抽成函数后每次都是一次新的布尔判断，语义不变、也不需要放宽类型。
 */
const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

/** 把响应原文映射成会话的结果。 */
type SharePayloadParseResult =
  | { ok: true; file: ArchiveSessionFile }
  | { ok: false; reasonKey: 'sharePageUnrecognized'; detail: string }

/**
 * 响应原文 → 既有归档会话类型 `ArchiveSessionFile`。
 *
 * **这是本模块唯一的空缺位，也是本版不能真正跑通的原因**：映射需要分享接口的真实字段名
 * （消息树/分支、role、片段类型、标题、时间格式），仓库里没有任何响应样例可依据，
 * DeepSeek 也没有公开这个接口。照想象编字段名会写出一个「看起来实现了、实际永远解析失败」的模块，
 * 所以这里只如实报告拿到的是什么形状，然后给出「结构不认识」。
 *
 * 补完时要做的（拿到真实样例后）：
 *   1. 用结构化收窄（`unknown` → 逐字段判类型）解析 JSON，**禁止** `as` 一把梭；
 *   2. 映射到 `ArchiveSessionFile`：会话 `id`（用 shareId 或生成稳定 id）、`title`、
 *      `pinned: false`、`current_message_id`（线性化后的末条）、`inserted_at` / `updated_at`
 *      （RFC 3339、Z 结尾）、`messages`（`id` 会话内自增、`parent_id` 表达分支、
 *      `role: 'USER' | 'ASSISTANT'`、`status: 'FINISHED'` 等、`fragments` 用
 *      `REQUEST` / `RESPONSE` / `THINK`）；
 *   3. 归档里没有的字段一律补成 `format.ts` 规定的空值（`thinking_enabled: false`、
 *      `search_enabled: false`、`accumulated_token_usage: 0`、`elapsed_secs: null`），
 *      **不要**为了"好看"编 token 数或状态；
 *   4. 样例进 `tests/fixtures/`，并补一条「真实样例 → 期望会话」的用例。
 */
const sharePayloadToArchiveSession = (text: string): SharePayloadParseResult => {
  const shape = payloadShape(text)
  return {
    ok: false,
    reasonKey: 'sharePageUnrecognized',
    detail: `响应是${SHAPE_TEXT[shape]}、共 ${text.length} 字符；本版没有分享页 schema 依据，无法映射成会话。`,
  }
}

/**
 * 抓分享页/接口 → 解析成会话 → 走注入的写入链路。
 *
 * 语义保证：
 * · **先校验链接**：链接不合法时一个网络请求都不发，直接给中文原因；
 * · 本版 `SHARE_LINK_IMPORT_READY === false`，入口立刻返回 `shareImportUnsupported`
 *   （不去打注定失败的请求、也不会给出"已实现"的假象）；开关翻成 `true` 后下面的编排才生效；
 * · 失败一律是判别联合，不抛错；写入被拒时**不会**有半截数据留在本机（由 `writeSession` 保证原子性）；
 * · 不修改任何既有文件：写入、抓取、合并策略都在外部。
 */
export const importSharedConversation = async (
  deps: ShareImportDeps,
  link: string,
  options: ImportShareOptions = {}
): Promise<ImportShareOutcome> => {
  const parsed = parseShareLink(link)
  if (!parsed.ok) {
    return importFail(parsed.reasonKey)
  }
  if (!SHARE_LINK_IMPORT_READY) {
    return importFail('shareImportUnsupported')
  }
  if (isAborted(options.signal)) {
    return importFail('shareImportCancelled')
  }
  // 抓取：只认 shareId，url 由解析层重新拼（用户原文里的 host 不参与请求）。
  let fetched: ShareFetchResult
  try {
    fetched = await deps.fetchSharePayload(parsed.shareId)
  } catch (error) {
    // 注入的抓取实现抛错也要收口成结构化结果，界面不需要 try/catch。
    const detail = error instanceof Error ? error.message : String(error)
    return importFail('shareFetchFailed', `${IMPORT_REASON_TEXT.shareFetchFailed}（${detail}）`)
  }
  if (!fetched.ok) {
    const suffix = fetched.status === undefined ? '' : `（HTTP ${fetched.status}）`
    return importFail('shareFetchFailed', `${IMPORT_REASON_TEXT.shareFetchFailed}${suffix}`)
  }
  // 抓完了再查一次取消：抓取本身可能不中断，但结果绝不能在取消后写进本机。
  if (isAborted(options.signal)) {
    return importFail('shareImportCancelled')
  }
  const parsedPayload = sharePayloadToArchiveSession(fetched.text)
  if (!parsedPayload.ok) {
    return importFail(parsedPayload.reasonKey, `${parsedPayload.detail}`)
  }
  const file = parsedPayload.file
  if (file.messages.length === 0) {
    return importFail('shareSessionEmpty')
  }
  let written: ShareWriteResult
  try {
    written = await deps.writeSession(file)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return importFail('shareWriteRejected', `${IMPORT_REASON_TEXT.shareWriteRejected}（${detail}）`)
  }
  if (!written.ok) {
    return importFail('shareWriteRejected', `${IMPORT_REASON_TEXT.shareWriteRejected}（${written.detail}）`)
  }
  return {
    ok: true,
    // 标题为空时给一个可读占位：`SessionFile.title` 允许 null，界面不该显示 "null"。
    title: file.title ?? '未命名会话',
    messageCount: file.messages.length,
    sessionId: written.sessionId,
  }
}
