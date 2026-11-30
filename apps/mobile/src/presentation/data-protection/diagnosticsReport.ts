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
