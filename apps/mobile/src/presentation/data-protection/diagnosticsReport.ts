/**
 * 「复制诊断信息」的文本拼装，以及折叠区里的工程说明常量（纯函数 / 纯常量）。
 *
 * 内容只来自页面已经掌握的真实读数（折叠区展开后看到的那些），**不含**口令、聊天正文或附件内容。
 * 这个文件和 `DiagnosticsPanel.tsx` 一样属于「折叠区内部」：这里允许出现工程词，
 * 它们只在用户展开折叠区、或主动点「复制诊断信息」之后才出现，不在默认界面显示。
 */

/** 密钥槽尚在探测时，折叠区「加密」行的补充说明。 */
export const KEY_SLOT_PROBING_TEXT = '密钥槽状态正在探测（SecureStore 读 v2 → v1 回退）…'

export interface DiagnosticsReportInput {
  readonly cardRows: readonly { readonly label: string; readonly value: string; readonly detail: string | null }[]
  readonly keySlot: { readonly state: string; readonly keyVersion: number | null; readonly detail: string } | null
  readonly space: {
    readonly tier: string
    readonly allow: boolean
    readonly freeBytes: number | null
    readonly payloadBytes: number | null
    readonly requiredBytes: number | null
  }
  readonly points: readonly string[]
  readonly storage: readonly string[]
  readonly archiveMissing: readonly string[]
  readonly rawError: string | null
  readonly previewDetail: string | null
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

/** 毫秒时间戳 → 设备本地时区 `YYYY-MM-DD HH:mm`；缺失 / 非法给 `—`。折叠区与诊断文本共用这一份。 */
export const formatDiagnosticsTimestamp = (ms: number | null): string => {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return '—'
  }
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) {
    return '—'
  }
  return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(
    date.getMinutes(),
  )}`
}

/** 文案里的 `{name}` 占位符：`t()` 不接参数，只能在渲染侧 / 拼装侧填。 */
export const fillPlaceholders = (text: string, params: Readonly<Record<string, string>> | null | undefined): string => {
  if (params === null || params === undefined) {
    return text
  }
  return Object.entries(params).reduce((acc, [name, value]) => acc.split(`{${name}}`).join(value), text)
}

/** 保护状态卡一行的最小形状（`ProtectionCardRow` 的子集，避免本文件反向依赖卡片模块）。 */
export interface DiagnosticsCardRowSource {
  readonly labelKey: string
  readonly valueKey: string | null
  readonly params?: Readonly<Record<string, string>> | null
  readonly valueText: string | null
  readonly valueMs?: number | null
  readonly detailText: string | null
  readonly detailKey?: string | null
}

/** 一行的值：已格式化文本 → 时间戳 → i18n key（翻译并填占位符）；都没有给 `—`。永远不返回裸 key。 */
export const cardRowValueText = (row: DiagnosticsCardRowSource, t: (key: string) => string): string => {
  if (row.valueText !== null) {
    return row.valueText
  }
  if (typeof row.valueMs === 'number') {
    return formatDiagnosticsTimestamp(row.valueMs)
  }
  return row.valueKey === null ? '—' : fillPlaceholders(t(row.valueKey), row.params)
}

export const cardRowDetailText = (row: DiagnosticsCardRowSource, t: (key: string) => string): string | null => {
  if (row.detailText !== null) {
    return row.detailText
  }
  return row.detailKey === null || row.detailKey === undefined ? null : fillPlaceholders(t(row.detailKey), row.params)
}

/**
 * 诊断文本里的「保护状态」行：人话 + 保留工程原值。
 * 时间戳行追加「（原始值 <毫秒>）」，方便对照日志与磁盘上的 `b-<毫秒>` 文件名。
 */
export const diagnosticsCardRows = (
  rows: readonly DiagnosticsCardRowSource[],
  t: (key: string) => string,
): DiagnosticsReportInput['cardRows'] =>
  rows.map((row) => {
    const value = cardRowValueText(row, t)
    return {
      label: t(row.labelKey),
      value: typeof row.valueMs === 'number' && row.valueText === null ? `${value}（原始值 ${String(row.valueMs)}）` : value,
      detail: cardRowDetailText(row, t),
    }
  })

/** 诊断文本里的一行恢复点：代数 / 操作 / 时间（带原始毫秒）/ 真实会话数 / 对象数 / 是否有效。 */
export const diagnosticsPointLine = (item: {
  readonly generation: number
  readonly operationText: string
  readonly createdAtMs: number
  readonly sessions: number
  readonly objects: number
  readonly valid: boolean
}): string =>
  `#${String(item.generation)} ${item.operationText} ${formatDiagnosticsTimestamp(item.createdAtMs)}（${String(item.createdAtMs)}） ` +
  `sessions=${String(item.sessions)} objects=${String(item.objects)} valid=${String(item.valid)}`

export const buildDiagnosticsReport = (generatedAtMs: number, input: DiagnosticsReportInput): string => {
  const at = new Date(generatedAtMs)
  const stamp = Number.isNaN(at.getTime())
    ? '—'
    : `${String(at.getFullYear())}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ${pad2(at.getHours())}:${pad2(at.getMinutes())}:${pad2(at.getSeconds())}`
  const sections: readonly { readonly title: string; readonly lines: readonly string[] }[] = [
    {
      title: '保护状态',
      lines: input.cardRows.map((row) => `${row.label}: ${row.value}${row.detail === null ? '' : `（${row.detail}）`}`),
    },
    {
      title: '密钥槽',
      lines:
        input.keySlot === null
          ? ['尚未探测']
          : [`state=${input.keySlot.state}`, `keyVersion=${String(input.keySlot.keyVersion)}`, input.keySlot.detail],
    },
    {
      title: '空间预算',
      lines: [
        `tier=${input.space.tier} allow=${String(input.space.allow)}`,
        `free=${String(input.space.freeBytes)} payload=${String(input.space.payloadBytes)} required=${String(input.space.requiredBytes)}`,
      ],
    },
    { title: '恢复点', lines: input.points },
    { title: '存储', lines: input.storage },
    { title: '归档链路缺项', lines: input.archiveMissing },
    { title: '最近一次原始错误', lines: input.rawError === null ? [] : input.rawError.split('\n') },
    { title: '最近一次导入预览', lines: input.previewDetail === null ? [] : input.previewDetail.split('\n') },
  ]
  const body = sections
    .filter((section) => section.lines.length > 0)
    .map((section) => `[${section.title}]\n${section.lines.join('\n')}`)
  return [`鲸落 诊断信息（${stamp}）`, ...body].join('\n\n')
}
