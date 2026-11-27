/**
 * F12 反馈模块的唯一入口。
 * 用法（界面侧）：createFeedbackDraft → previewFeedback（用户点「查看要上传的内容」）→ submitFeedback。
 * 导出走 exportFeedbackBundle；三者都不碰网络与存储，接线由调用方注入端口。
 */
export * from './types.js'
export * from './draft.js'
export * from './submit.js'
