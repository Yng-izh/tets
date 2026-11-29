/**
 * 设置 →「数据管理」页里「写反馈 / 检查日志完整性」两颗按钮的运行时。
 *
 * 这两颗按钮一直是写死的 `disabled` + `onPress={() => undefined}`，而底层其实早就装好了：
 * `apps/mobile/src/shell/assembleFeatures.ts:176-181` 的 `features.feedback.{preview,submit}`
 * 就是 `src/features/feedback` 那两个函数的包装（`previewFeedback(draft, ports.feedback.preview)`
 * 与 `submitFeedback(draft, { ...ports.feedback.submit, preview })`）。缺的只是中间这一段编排。
 *
 * 为什么单独一层而不是写在 `FeedbackSheet.tsx` 里：
 *   · 这里零 React，可以在 node:test 里直接断言（草稿归一、失败翻译、自检结论都只依赖端口）；
 *   · 界面只负责「画」与「点了之后禁用按钮」，端口形状与判定口径只有这一份。
 *
 * 三条沿用 `src/features/feedback` 的硬约束（不要在界面层绕过）：
 *   1. 预览是凭据：`submitFeedback` 只认与当前草稿指纹一致的那份 `FeedbackPreview`，
 *      所以本层的提交路径**每次提交前都重新预览一次**（见 `submitFeedbackDraft` 的注释）；
 *   2. 没有诊断端口就等于没有诊断可传，绝不拿空对象冒充成功；
 *   3. `allowUserContent` 缺省 false —— 未勾选时正文与联系方式不会进载荷。
 */
import {
  createFeedbackDraft,
  findUnredactedLeaks,
  FeedbackPreviewError,
  type FeedbackDraft,
  type FeedbackPreview,
  type FeedbackRefusalCode,
  type FeedbackSubmitOutcome,
} from '../../../../../src/features/feedback/index.js'
import type { FeedbackCategory } from '../../../../../src/services/diagnostics/types.js'

export {
  MAX_FEEDBACK_CONTACT_CHARS,
  MAX_FEEDBACK_DESCRIPTION_CHARS,
} from '../../../../../src/features/feedback/index.js'
export type { FeedbackCategory } from '../../../../../src/services/diagnostics/types.js'

/**
 * 用户真正填的那几项（界面直接透传，本层负责归一）。
 *
 * 与 `FeedbackDraftInput` 的区别只在一处：`allowUserContent` 这里保留成「可选」，
 * 因为界面上它是一颗可关的勾选（默认关）。归一时缺省按 false 处理，由
 * `createFeedbackDraft` 统一收口，本层不另写一份默认值。
 */
export interface FeedbackDraftFields {
  readonly category: FeedbackCategory
  readonly description: string
  readonly contact?: string
  readonly allowUserContent?: boolean
}

/**
 * 容器里 `features.feedback` 的最小形状（鸭子类型）。
 *
 * 为什么用鸭子类型而不是把 `FeaturePorts` 引进来：与同页的 `useDataManagement.ts` 一个道理 ——
 * 界面层只认「调得到这两个方法」，壳怎么装配（真实端口 / 假端口 / 测试替身）与这里无关。
 * `submit` 的第二个参数必须是**刚预览过的那份凭据**，与 `assembleFeatures.ts:178-180` 一致。
 */
export interface FeedbackRuntimePorts {
  readonly preview: (draft: FeedbackDraft) => Promise<FeedbackPreview>
  readonly submit: (draft: FeedbackDraft, preview: FeedbackPreview) => Promise<FeedbackSubmitOutcome>
}

/** 本层会给出的失败码：`FeedbackRefusalCode` 之外再加三种「还没走到上传」的。 */
export type FeedbackFailureCode =
  | FeedbackRefusalCode
  /** 诊断采集抛错（`FeedbackPreviewError` 的第二种 code） */
  | 'diagnostics-failed'
  /** 容器里没有 `features.feedback` */
  | 'ports-missing'
  /** 正文是空的：连草稿都算不上，不该发网络请求 */
  | 'draft-empty'

export type FeedbackFailure = {
  readonly ok: false
  readonly code: FeedbackFailureCode
  /** 给人读的整句中文（界面直接上屏） */
  readonly message: string
  /** 机器可核对的原始原因（截断 200 字），只进日志/详情，不当主文案 */
  readonly detail: string
}

export type FeedbackPreviewResult =
  | {
      readonly ok: true
      /** 诊断快照的顶层字段名：界面据此如实列出「会传哪几类信息」 */
      readonly fields: readonly string[]
      /** 被脱敏端口替换掉的字符串条数（0 = 确实没命中，不等于「没脱敏」） */
      readonly redactedCount: number
      readonly includesUserContent: boolean
      /** 脱敏后仍像密钥/手机号的路径；非空时这次上传会被 `submitFeedback` 拒绝 */
      readonly leaks: readonly string[]
    }
  | FeedbackFailure

export type FeedbackSubmitResult =
  | {
      readonly ok: true
      /** 服务端回执编号；`submitFeedback` 只认非空 id 为送达，这里原样透出 */
      readonly id: string
      readonly fields: readonly string[]
      readonly redactedCount: number
      readonly includesUserContent: boolean
    }
  | FeedbackFailure

/** 一条自检项：`id` 稳定可断言，`label` 给人读，`detail` 写清「依据什么判的」 */
export interface FeedbackIntegrityCheck {
  readonly id: string
  readonly label: string
  readonly ok: boolean
  readonly detail: string
}

export interface FeedbackIntegrityReport {
  /** 全部检查都通过才算 true；任何一项拿不到数据也是 false */
  readonly ok: boolean
  readonly checks: readonly FeedbackIntegrityCheck[]
}

/**
 * 从壳容器里取反馈端口（`useShellRuntime().container` 的 `features.feedback`）。
 *
 * 缺任何一个方法都返回 null —— 让界面把按钮置灰并说清原因，而不是点了之后在运行时炸掉。
 */
type ContainerLike = {
  readonly features?: {
    readonly feedback?: {
      readonly preview?: unknown
      readonly submit?: unknown
    } | null
  } | null
}

export const readFeedbackPorts = (container: unknown): FeedbackRuntimePorts | null => {
  const feedback = (container as ContainerLike | null)?.features?.feedback
  if (feedback === undefined || feedback === null) {
    return null
  }
  const { preview, submit } = feedback
  if (typeof preview !== 'function' || typeof submit !== 'function') {
    return null
  }
  return {
    preview: preview as FeedbackRuntimePorts['preview'],
    submit: submit as FeedbackRuntimePorts['submit'],
  }
}

/** 草稿归一（去空白 / 截断 / 分类兜底）全部交给 `createFeedbackDraft`，本层不重复实现。 */
const buildDraft = (fields: FeedbackDraftFields): FeedbackDraft =>
  createFeedbackDraft(
    {
      description: fields.description,
      category: fields.category,
      contact: fields.contact ?? '',
      allowUserContent: fields.allowUserContent === true,
    },
    () => Date.now(),
  )

const errorDetail = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message.slice(0, 200)
  }
  return String(error).slice(0, 200)
}

/** 预览阶段抛出来的只有两种：端口没接（diagnostics-missing）/ 采集失败（diagnostics-failed）。 */
const previewFailureCode = (error: unknown): FeedbackFailureCode => {
  if (error instanceof FeedbackPreviewError && error.code === 'diagnostics-missing') {
    return 'diagnostics-missing'
  }
  if (error instanceof FeedbackPreviewError) {
    return 'diagnostics-failed'
  }
  return 'diagnostics-failed'
}

/** 错误码 → 一句能行动的中文。逐个写而不是拼模板：不同码对应完全不同的下一步动作。 */
const REFUSAL_TEXT: Readonly<Record<FeedbackRefusalCode, string>> = Object.freeze({
  'preview-required': '要上传的内容在预览之后变过，需要重新点一次「查看要上传的内容」再提交。',
  'diagnostics-missing': '没接上诊断日志采集端口，日志附件发不出去。',
  'unredacted-diagnostics': '日志里还有疑似密钥或手机号没被脱敏，为安全起见这次没有上传。',
  'forbidden-user-content': '没有勾选「一起上传正文」却带了正文，已拒绝上传（隐私口径宁可不发）。',
  'transport-failed': '上传失败：网络或服务端没有接受，请稍后重试。',
  'transport-invalid': '服务端回了「成功」但没有回执编号，按未送达处理，请稍后重试。',
})

/** 拒绝原因 → 中文整句（把 `detail` 作为括号补充，方便用户复述给客服）。 */
export const describeFeedbackRefusal = (code: FeedbackRefusalCode, detail: string): string => {
  const base = REFUSAL_TEXT[code]
  const trimmed = detail.trim().slice(0, 160)
  return trimmed === '' ? base : `${base}（${trimmed}）`
}

/**
 * 任意错误 → 人话中文。
 *
 * `FeedbackPreviewError.message` 是英文前缀 + 原始 detail（`feedback preview failed (code): ...`），
 * 直接上屏等于没翻译，所以这里按 code 分支，只把 detail 摘出来当括号说明。
 */
export const describeFeedbackError = (error: unknown): string => {
  if (error instanceof FeedbackPreviewError) {
    const detail = error.message.replace(/^feedback preview failed \([^)]*\):\s*/, '').slice(0, 160)
    const suffix = detail === '' ? '' : `（${detail}）`
    if (error.code === 'diagnostics-missing') {
      return `没接上诊断日志采集端口，日志附件暂不可用${suffix}`
    }
    return `诊断日志采集失败，日志附件暂不可用${suffix}`
  }
  if (error instanceof Error) {
    const message = error.message.trim()
    return message === '' ? '出现未知错误，请稍后重试。' : `出现错误：${message.slice(0, 160)}`
  }
  const text = typeof error === 'string' ? error.trim() : ''
  return text === '' ? '出现未知错误，请稍后重试。' : `出现错误：${text.slice(0, 160)}`
}

/**
 * 生成预览（用户点「查看要上传的内容」）。
 *
 * 走的是容器给的真实链路（采集 → 逐值脱敏），所以 `fields` / `redactedCount` / `leaks`
 * 都是这一份快照的真实数据；采集失败时如实返回 ok:false，不拿空对象冒充成功。
 */
export const previewFeedbackDraft = async (
  ports: FeedbackRuntimePorts | null,
  fields: FeedbackDraftFields,
): Promise<FeedbackPreviewResult> => {
  if (ports === null) {
    return {
      ok: false,
      code: 'ports-missing',
      message: '反馈功能没有接上（容器里没有 features.feedback），暂时无法预览要上传的内容。',
      detail: 'features.feedback 缺失',
    }
  }
  if (fields.description.trim() === '') {
    return {
      ok: false,
      code: 'draft-empty',
      message: '请先写下你遇到的问题，再看要上传的内容。',
      detail: 'description 为空',
    }
  }
  const draft = buildDraft(fields)
  try {
    const preview = await ports.preview(draft)
    return {
      ok: true,
      fields: preview.diagnostics.fields,
      redactedCount: preview.diagnostics.redactedCount,
      includesUserContent: preview.includesUserContent,
      leaks: findUnredactedLeaks(preview.diagnostics.redacted),
    }
  } catch (error) {
    return {
      ok: false,
      code: previewFailureCode(error),
      message: `读不到要上传的诊断日志：${describeFeedbackError(error)}`,
      detail: errorDetail(error),
    }
  }
}

/**
 * 提交反馈。
 *
 * 为什么提交前又预览一次（而不是复用界面上一次预览的凭据）：`submitFeedback` 会用
 * `draftFingerprint` 逐字比对「预览的那份」与「要发的那份」，本函数的入参只有草稿字段，
 * 手上没有界面那份凭据。现取一份的好处是**载荷与用户此刻看到的字段必然一致**；
 * 代价是多采集一次诊断（纯内存快照，不发网络）。界面上的「查看要上传的内容」仍然要给，
 * 因为那是用户决定「交不交」的唯一依据 —— 这里不省那一步，只是不把它当凭据。
 */
export const submitFeedbackDraft = async (
  ports: FeedbackRuntimePorts | null,
  fields: FeedbackDraftFields,
): Promise<FeedbackSubmitResult> => {
  if (ports === null) {
    return {
      ok: false,
      code: 'ports-missing',
      message: '反馈功能没有接上（容器里没有 features.feedback），暂时无法提交。',
      detail: 'features.feedback 缺失',
    }
  }
  if (fields.description.trim() === '') {
    return {
      ok: false,
      code: 'draft-empty',
      message: '请先写下你遇到的问题，再提交。',
      detail: 'description 为空',
    }
  }
  const draft = buildDraft(fields)
  let preview: FeedbackPreview
  try {
    preview = await ports.preview(draft)
  } catch (error) {
    return {
      ok: false,
      code: previewFailureCode(error),
      message: `没能准备好要上传的诊断日志，这次没有发送：${describeFeedbackError(error)}`,
      detail: errorDetail(error),
    }
  }
  let outcome: FeedbackSubmitOutcome
  try {
    outcome = await ports.submit(draft, preview)
  } catch (error) {
    // 端口抛错也是失败：不谎报成功，也不吞掉原因。
    return {
      ok: false,
      code: 'transport-failed',
      message: `上传失败：${describeFeedbackError(error)}`,
      detail: errorDetail(error),
    }
  }
  if (!outcome.ok) {
    return {
      ok: false,
      code: outcome.code,
      message: describeFeedbackRefusal(outcome.code, outcome.detail),
      detail: outcome.detail,
    }
  }
  return {
    ok: true,
    id: outcome.id,
    fields: preview.diagnostics.fields,
    redactedCount: preview.diagnostics.redactedCount,
    includesUserContent: preview.includesUserContent,
  }
}

// ---------------------------------------------------------------- 日志完整性自检

/**
 * 关键事件类型：与 `src/services/diagnostics/index.ts` 的 `EXPECTED_KINDS` 同口径
 * （那边是 Web 版「检查日志完整性」按钮用的口径，这里照抄一份而不是 import ——
 * 那个模块在装配时会连带拉起 IndexedDB 采集器与 `__ENDPOINTS__`，移动端壳不跑它）。
 */
const EXPECTED_KINDS: readonly string[] = [
  'app_launch',
  'state_snapshot',
  'nav',
  'net_request',
  'net_response',
]

/** 条数下限 / 时间跨度下限：同样是 `services/diagnostics/index.ts` 里 `analyze()` 的 few_logs / short_span 口径。 */
const MIN_LOG_COUNT = 10
const MIN_LOG_SPAN_MS = 1000

/** 自检里「日志」那几项的固定标题（拿不到数据时也要把这几行如实画出来，标成未通过）。 */
const LOG_CHECK_LABELS: readonly { readonly id: string; readonly label: string }[] = [
  { id: 'snapshot', label: '诊断快照不是空的' },
  { id: 'logs', label: '快照里带了日志条目' },
  { id: 'log-count', label: '日志条数足够（≥10 条）' },
  { id: 'log-span', label: '日志时间跨度足够（≥1 秒）' },
  { id: 'log-kinds', label: '关键事件类型都覆盖到' },
  { id: 'redaction', label: '脱敏后没有残留敏感值' },
]

type IntegrityLogRow = { readonly t: number; readonly kind: string }

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

/**
 * 从（已脱敏的）诊断快照里读 `logs` 数组。
 *
 * 返回 null 表示**快照里根本没有 logs 字段**（移动端当前的采集端口
 * `createMobileFeedbackDiagnosticsPort` 在没注入 `collectSnapshot` 时只回
 * `{ runtime, collected }`）—— 这种情况必须如实报「拿不到」，不能当成「没问题」。
 * 只取 `t` / `kind` 两个字段：自检要判断的是覆盖度，不需要正文。
 */
const readIntegrityLogs = (snapshot: Record<string, unknown>): readonly IntegrityLogRow[] | null => {
  const raw: unknown = snapshot.logs
  if (!Array.isArray(raw)) {
    return null
  }
  const rows: readonly unknown[] = raw
  const out: IntegrityLogRow[] = []
  for (const row of rows) {
    const record = asRecord(row)
    if (record === null) {
      continue
    }
    const t = record.t
    const kind = record.kind
    if (typeof t !== 'number' || typeof kind !== 'string') {
      continue
    }
    out.push({ t, kind })
  }
  return out
}

const unreachableChecks = (from: number, detail: string): readonly FeedbackIntegrityCheck[] =>
  LOG_CHECK_LABELS.slice(from).map((item) => ({ id: item.id, label: item.label, ok: false, detail }))

/**
 * 日志完整性自检。
 *
 * 它做什么：真的去调一次容器里的 `preview`（= 采集 → 逐值脱敏），拿**这一份真实快照**
 * 判断四件事 —— 有没有日志、条数够不够、时间跨度够不够、关键事件类型覆盖到没有，
 * 外加对整份快照跑一次 `findUnredactedLeaks`（脱敏是否真的生效）。
 *
 * 它不做什么：不编「未发现问题」。拿不到端口 / 采集抛错 / 快照里没有 logs 字段，
 * 一律 `ok:false` + 写清拿不到什么、为什么拿不到。这也是 Web 版
 * `src/components/settings/FeedbackDialog.tsx:750-764` 那块自检面板的口径
 * （条数 / 跨度 / 类型数 / 缺失类型 / 动作链）—— Web 版能直接调 `inspectLogCoverage()`，
 * 移动端壳拿不到那个全局采集器，只能经 `features.feedback.preview` 这条已装配的链路取快照。
 */
export const checkLogIntegrity = async (ports: FeedbackRuntimePorts | null): Promise<FeedbackIntegrityReport> => {
  const checks: FeedbackIntegrityCheck[] = []
  const hasPreview = ports !== null && typeof ports.preview === 'function'
  const hasSubmit = ports !== null && typeof ports.submit === 'function'
  checks.push({
    id: 'ports',
    label: '预览 / 提交端口已接线',
    ok: hasPreview && hasSubmit,
    detail:
      hasPreview && hasSubmit
        ? 'features.feedback.{preview,submit} 都调得到'
        : `缺${hasPreview ? '' : ' preview'}${hasSubmit ? '' : ' submit'}：容器里 features.feedback 不完整`,
  })
  if (!hasPreview || ports === null) {
    checks.push(...unreachableChecks(0, '预览端口没接上，读不到诊断快照，因此这一项判断不了。'))
    return { ok: false, checks }
  }

  const probeDraft = createFeedbackDraft(
    // 自检不带用户内容：正文空、不勾选同意，草稿指纹与 `userContent` 都不涉及用户填写的东西。
    { description: '', category: 'other', allowUserContent: false },
    () => Date.now(),
  )
  let preview: FeedbackPreview
  try {
    preview = await ports.preview(probeDraft)
  } catch (error) {
    checks.push(...unreachableChecks(0, `拉不到诊断快照：${describeFeedbackError(error)}`))
    return { ok: false, checks }
  }

  const snapshot = preview.diagnostics.redacted
  const fields = preview.diagnostics.fields
  checks.push({
    id: 'snapshot',
    label: '诊断快照不是空的',
    ok: fields.length > 0,
    detail:
      fields.length > 0
        ? `快照顶层字段 ${fields.length} 个：${fields.slice(0, 8).join('、')}；脱敏替换 ${preview.diagnostics.redactedCount} 处`
        : '采集端口返回了空对象：一个顶层字段都没有，这份快照说明不了任何事。',
  })

  const logs = readIntegrityLogs(snapshot)
  const fieldHint = fields.length > 0 ? `顶层字段只有：${fields.slice(0, 8).join('、')}` : '顶层字段为空'

  if (logs === null) {
    checks.push({
      id: 'logs',
      label: '快照里带了日志条目',
      ok: false,
      detail: `诊断快照里没有 logs 数组（${fieldHint}）。移动端采集端口在没注入真实快照读取器时只返回占位字段，拿不到日志就判断不了完整性。`,
    })
    checks.push(...unreachableChecks(2, '没有 logs 数组，这一项判断不了。'))
  } else if (logs.length === 0) {
    checks.push({
      id: 'logs',
      label: '快照里带了日志条目',
      ok: false,
      detail: 'logs 是空数组：缓冲区里一条日志都没有（可能是日志未初始化，或刚清空过）。',
    })
    checks.push(...unreachableChecks(2, '没有日志条目，这一项判断不了。'))
  } else {
    const spanMs = logs.length > 1 ? logs[logs.length - 1].t - logs[0].t : 0
    const kinds = [...new Set(logs.map((row) => row.kind))]
    const missing = EXPECTED_KINDS.filter((kind) => !kinds.includes(kind))

    checks.push({
      id: 'logs',
      label: '快照里带了日志条目',
      ok: true,
      detail: `读到 ${logs.length} 条日志条目，覆盖 ${kinds.length} 种事件类型。`,
    })
    checks.push({
      id: 'log-count',
      label: `日志条数足够（≥${MIN_LOG_COUNT} 条）`,
      ok: logs.length >= MIN_LOG_COUNT,
      detail:
        logs.length >= MIN_LOG_COUNT
          ? `共 ${logs.length} 条。`
          : `只有 ${logs.length} 条：条数太少时常见于「刚启动就反馈」，日志里可能还没有能定位问题的那几条。`,
    })
    checks.push({
      id: 'log-span',
      label: `日志时间跨度足够（≥${MIN_LOG_SPAN_MS / 1000} 秒）`,
      ok: spanMs >= MIN_LOG_SPAN_MS,
      detail: `首末条目相差 ${Math.round(spanMs / 1000)} 秒（${spanMs} ms）。`,
    })
    checks.push({
      id: 'log-kinds',
      label: '关键事件类型都覆盖到',
      ok: missing.length === 0,
      detail:
        missing.length === 0
          ? `五类关键事件都在：${EXPECTED_KINDS.join('、')}。`
          : `缺 ${missing.length} 类关键事件：${missing.join('、')}（已覆盖：${kinds.join('、') || '无'}）。`,
    })
  }

  const leaks = findUnredactedLeaks(snapshot)
  checks.push({
    id: 'redaction',
    label: '脱敏后没有残留敏感值',
    ok: leaks.length === 0,
    detail:
      leaks.length === 0
        ? '整份快照过了一遍脱敏探测（密钥 / Bearer / JWT / 手机号特征），没有命中。'
        : `命中 ${leaks.length} 处可疑值：${leaks.slice(0, 5).join(', ')}；这些字段不该被上传，提交会被拒绝。`,
  })

  return { ok: checks.every((check) => check.ok), checks }
}
