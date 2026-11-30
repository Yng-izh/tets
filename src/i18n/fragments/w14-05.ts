/**
 * W14-05 文案片段：设置页 13 个区块 / 数据保护页 / 存储与迁移状态。
 *
 * 为什么单独成一个片段文件：`src/i18n/index.ts` 的合并点属于合并步（本包写集不含它），
 * 而本包的文案要能被单测逐条核对（「明确不支持」的原因、三级空间提示、「不可撤销」的确认文案
 * 都是**行为**，写错了就是功能错了）。所以文案在这里以纯数据形式给出：
 *
 *   · `w14_05_zh` / `w14_05_en` 两份**键集必须完全一致**（用例逐字比对，缺一个就是漏翻）；
 *   · 键名只用 `settings.` / `protection.` 前缀（与本包的两个屏幕一一对应）；
 *   · 不带占位符语法糖：需要插值的地方由调用方拼（例如尾号），文案里只写 `{tail}` 这种说明性占位，
 *     本包不引第三方格式化库。
 *
 * 三条口径写在文案里，不是写在注释里（用户看到的就是这几句）：
 *   1. 「本版不支持」必须带**具体缺什么**，不许出现「暂不可用 / 未知错误」这类不说话的词；
 *   2. 空间未知且负载大时说「无法确认空间是否足够」，**绝不**说「空间不足」（后者会让用户去删文件）；
 *   3. 危险动作的确认正文必须写明**不可撤销**。
 */

export type W14_05Message = string

export const w14_05_zh = Object.freeze({
  // ───────────────────────── 设置页：通用 ─────────────────────────
  'settings.title': '设置',
  'settings.badge.wired': '已接',
  'settings.badge.unsupported': '本版不支持',
  'settings.badge.wiredHint': '该区块已接到真实实现，改动立即生效',
  'settings.badge.unsupportedHint': '该区块本版不提供，原因写在下面',
  /*
   * T8（新增 key，必要）：`(main)` 分组的整屏页补了返回入口，返回键需要一个读屏标签。
   * 旧版这四页（设置 / 钱包 / 模型 / 数据保护）都是可点遮罩关闭的弹层，迁移成整屏路由后
   * 没有返回入口；主词典里没有「返回上一页 / 返回聊天」这类通用 key，而本次写域只含
   * `src/i18n/fragments/*`，所以放在这里。前缀沿用本片段约定的 `settings.`（片段用例要求
   * 键名只用 `settings.` / `protection.` 前缀，见 tests/unit/w14-05-settings-vm.test.mjs）。
   */
  'settings.action.backToChat': '返回聊天',
  'settings.action.openProtection': '打开数据保护',
  'settings.action.openStorage': '查看存储与迁移状态',
  'settings.action.resetPreferences': '恢复默认设置（重置本机偏好）',
  'settings.credential.tail': '尾号 {tail}',
  'settings.credential.none': '未填写',
  'settings.credential.neverShown': '出于安全考虑，界面只显示尾号，永远不显示全文',
  'settings.preference.theme.system': '跟随系统',
  'settings.preference.theme.light': '浅色',
  'settings.preference.theme.dark': '深色',
  'settings.preference.streamFlush': '流式刷新节奏 {ms}ms（允许 30–60ms）',
  'settings.streamFlush.clamped': '你设置的值超出 30–60ms，已夹取到最近的合法值；数值会显示为生效值。',

  // ───────────────────────── 设置页：13 个区块的标题 ─────────────────────────
  'settings.block.models.label': '模型与 API Key',
  'settings.block.accounts.label': '账号认领',
  'settings.block.redeem.label': '卡密兑换',
  'settings.block.ledger.label': '钱包额度与流水',
  'settings.block.orders.label': '订单流水',
  'settings.block.updates.label': '检查更新',
  'settings.block.feedback.label': '意见反馈与诊断',
  'settings.block.appearance.label': '外观主题',
  'settings.block.streamFlush.label': '流式刷新节奏',
  'settings.block.dataProtection.label': '数据保护与备份',
  'settings.block.storage.label': '存储与迁移状态',
  'settings.block.history.label': '清空聊天历史',
  'settings.block.sessions.label': '删除全部会话',

  // ───────────────────────── 设置页：9 条「本版不支持」的原因（按缺的能力写） ─────────────────────────
  'settings.reason.modelsNotWired':
    '本版不提供：密钥托管槽与模型探活传输都还没装配。Key 不能安全落盘，因此模型来源、探活、选用全部不可用。',
  'settings.reason.accountsNotWired':
    '本版不提供：账号网关还没装配（手机号 / 第三方身份校验缺服务端）。认领会把身份写进没有校验的地方，所以不做。',
  'settings.reason.walletNotWired':
    '本版不提供：额度服务还没装配。读不到服务端权威值，就只能显示缓存投影，而缓存值不能当余额用。',
  'settings.reason.idsNotWired':
    '本版不提供：幂等键来源还没装配。没有它，「重试」和「第二次兑换」会变成同一件事，服务端会二次扣减。',
  'settings.reason.feedbackNotWired':
    '本版不提供：诊断采集与上传还没装配。没有渲染前的脱敏预览就不许提交，所以整块不做。',
  'settings.reason.purchasesNotWired':
    '本版不提供：购买服务还没装配。订单快照读不到本地台账，显示空列表会被误读成「没有订单」。',
  'settings.reason.appUpdateNotWired':
    '本版不提供：更新清单与验签还没装配。没有验签就无法区分「可更新」和「被篡改的清单」，只能不做。',
  'settings.reason.historyStoreNotWired':
    '本版不提供：会话存储的清空入口还没装配。清空历史是不可撤销的破坏性动作，没有真实实现时不允许点。',
  'settings.reason.sessionsStoreNotWired':
    '本版不提供：会话库的批量删除入口还没装配。删除全部会话不可撤销，没有真实实现时不允许点。',
  'settings.reason.multipleNotWired': '本版不提供：该区块依赖的能力都还没装配（见下方清单）。',
  'settings.reason.missingLabel': '缺少的能力：',

  // ───────────────────────── 设置页：危险动作的二次确认 ─────────────────────────
  'settings.danger.historyClear.label': '清空聊天历史',
  'settings.danger.historyClear.title': '确认清空聊天历史？',
  'settings.danger.historyClear.body': '这会删除本机全部聊天记录，不可撤销，也无法从服务器找回。',
  'settings.danger.sessionsDelete.label': '删除全部会话',
  'settings.danger.sessionsDelete.title': '确认删除全部会话？',
  'settings.danger.sessionsDelete.body': '这会删除全部会话及其消息与附件索引，不可撤销，也无法从服务器找回。',
  'settings.danger.resetKey.label': '重置 API Key',
  'settings.danger.resetKey.title': '确认重置 API Key？',
  'settings.danger.resetKey.body': '这会抹掉本机保存的 Key，不可撤销：旧 Key 无法从本机恢复（只能去服务商重新签发）。',
  'settings.danger.resetPreferences.label': '恢复默认设置',
  'settings.danger.resetPreferences.title': '确认恢复默认设置？',
  'settings.danger.resetPreferences.body': '这会把主题与刷新节奏写回出厂值，你的本机偏好设置不可撤销。',
  'settings.danger.irreversible': '不可撤销：确认后没有撤销入口，也不会留下可回滚的副本。',
  'settings.danger.acknowledge': '我已了解此操作不可撤销',
  'settings.danger.confirm': '确认执行',
  'settings.danger.cancel': '取消',
  'settings.danger.unavailableHint': '该动作本版不支持，确认门已就位但执行入口不可用。',
  'settings.danger.rejected.notArmed': '要先发起该动作，弹窗确认才会出现（不能跳过确认直接执行）。',
  'settings.danger.rejected.ackRequired': '必须先勾选「不可撤销」确认，才能执行。',

  // ───────────────────────── 设置页：存储与迁移状态（子项 C） ─────────────────────────
  'settings.storage.title': '存储与迁移状态',
  'settings.storage.row.dbVersion': '数据库版本',
  'settings.storage.row.targetVersion': '目标版本',
  'settings.storage.row.lastMigration': '上次迁移',
  'settings.storage.version.unknown': '读不到（升级 App 后重试）',
  'settings.storage.migration.succeeded': '成功',
  'settings.storage.migration.failed': '失败',
  'settings.storage.migration.running': '中断（正在执行时被关闭）',
  'settings.storage.migration.none': '未执行',
  'settings.storage.migration.detail': '原因代码：{code}（迁移失败不会删除你的数据，失败前会先落一份可校验快照）',
  'settings.storage.blocked.title': '存储被占用，未开始写入',
  'settings.storage.blocked.body':
    '另一个标签页或窗口正占着同一份本地存储。请关闭其他标签页后重启 App；如果刚崩溃过，重启一次即可恢复。',
  'settings.storage.versionTooNew.title': '数据来自更新版本的 App',
  'settings.storage.versionTooNew.body':
    '这份数据是更高版本的 App 写的，当前版本不认识它。请把 App 升级到最新版本后再打开。',
  'settings.storage.dataNotLost': '数据没有丢失：以上两种情况都只是拒绝写入，不会删除或覆盖任何已有数据。',
  'settings.storage.readOnly.banner': '需更新后才能继续发送：当前处于只读模式，读会话 / 导出 / 打开设置仍可用。',
  'settings.storage.readOnly.requiredVersion': '请升级到版本号 {code} 及以上。',

  // ───────────────────────── 数据保护页：保护状态卡 ─────────────────────────
  'protection.title': '数据保护',
  'protection.card.title': '保护状态',
  'protection.card.encryption': '加密归档',
  'protection.card.encryption.on': '已开启（PBKDF2 600k + AES-GCM）',
  'protection.card.encryption.off': '未开启',
  'protection.card.encryption.absent': '尚未建立密钥（重启应用时会自动建立）',
  'protection.card.encryption.unknown': '未知（读不到密钥槽状态）',
  'protection.card.lastBackup': '上次备份',
  'protection.card.lastBackup.never': '还没有备份过',
  'protection.card.generation': '快照代数',
  'protection.card.generation.value': '第 {generation} 代（共 {points} 个恢复点）',
  'protection.card.freeSpace': '剩余可用空间',
  'protection.card.freeSpace.unknown': '系统没有返回剩余空间',
  'protection.card.freeSpace.value': '可用 {free}，其中 {headroom} 需要留作余量',

  // ───────────────────────── 数据保护页：立即备份 ─────────────────────────
  'protection.backup.now': '立即备份',
  'protection.backup.busy': '备份中…',
  'protection.backup.done': '备份完成：第 {generation} 代，{sessions} 个会话 / {files} 个对象',
  'protection.backup.failed': '备份失败：{detail}',
  'protection.backup.toPrivateDir': '写入私有目录（主归档 + 附件归档 + 状态 + 清单最后原子写）',

  // ───────────────────────── 数据保护页：三级空间提示（含「无法确认」） ─────────────────────────
  'protection.space.allow.title': '空间足够',
  'protection.space.allow.body': '本次要写 {payload}，可用 {free}，余量充足。',
  'protection.space.warn.title': '空间够用但余量偏低',
  'protection.space.warn.body':
    '本次要写 {payload}，可用 {free}，低于 15% 的安全余量（建议 {required}）。写入过程中若其它程序占用空间，备份可能中途失败。',
  'protection.space.insufficient.title': '空间不足',
  'protection.space.insufficient.body': '本次需要 {payload}，设备只剩 {free}。请先清理空间，或换一个小一点的导入包。',
  'protection.space.unknown.title': '无法确认空间是否足够',
  'protection.space.unknown.body':
    '系统没有返回剩余空间，而这次要写入 {payload}（超过 8 MB 的安全放行阈值）。请先在系统设置里确认余量，或改用更小的包后重试。',
  'protection.space.unknown.smallAllow': '这次只写入 {payload}（低于 8 MB），系统没给剩余空间也照常写入。',

  // ───────────────────────── 数据保护页：恢复点列表 ─────────────────────────
  'protection.points.title': '恢复点',
  'protection.points.empty': '还没有恢复点（点「立即备份」生成第一份）',
  'protection.points.unreadable': '读不到恢复点目录：这不等于「没有备份」，请重试或检查存储权限。',
  'protection.points.row.sessions': '会话 {sessions} 个',
  'protection.points.row.objects': '对象 {objects} 个（缺失 {missing}）',
  'protection.points.valid': '校验通过',
  'protection.points.invalid': '校验未通过：{reasons}',
  'protection.points.protected': '受保护，不会被自动清理',
  'protection.points.notProtected': '会被保留策略按新旧淘汰',
  'protection.points.select': '选它恢复',
  'protection.points.selected': '已选中',

  // ───────────────────────── 数据保护页：恢复流程 ─────────────────────────
  'protection.restore.step.confirm': '确认要恢复这一代',
  'protection.restore.step.safetyBackup': '先做一次安全备份',
  'protection.restore.step.apply': '执行恢复',
  'protection.restore.step.verify': '回读校验结果',
  'protection.restore.safetyNotice': '恢复会先对本机现状做一次安全备份；即使恢复结果不对，也能退回到恢复前的状态。',
  'protection.restore.safetyBackup.skippedEmpty': '本机库是空的，没有数据可备份：直接恢复，不因「先备份」把恢复卡死。',
  'protection.restore.safetyBackup.skippedUnreadable': '本机库打不开（丢失或未初始化），没有数据可备份：直接恢复。',
  'protection.restore.confirm': '开始恢复',
  'protection.restore.running': '正在恢复…',
  'protection.restore.cancel': '取消',
  'protection.restore.result.success': '恢复成功：{sessions} 个会话 / {files} 个对象已回到所选恢复点。',
  'protection.restore.result.partial': '部分成功：{sessions} 个会话已恢复，{missing} 个对象缺失。',
  'protection.restore.result.partialDetail': '缺失明细：{detail}',
  'protection.restore.result.failed': '恢复失败：{reason}',
  'protection.restore.targetProtected': '刚用来恢复的这一代已加入保护集，不会被自动清理。',

  // ───────────────────────── 数据保护页：导出 / 导入归档 ─────────────────────────
  'protection.archive.export': '导出加密归档',
  'protection.archive.export.hint': '导出走既有内核：PBKDF2 600k 派生密钥 + AES-GCM 加密，口令不落盘。',
  'protection.archive.import': '导入归档',
  'protection.archive.import.hint': '导入前会逐条校验包内条目；任何一条不合规就整包拒绝，不会写一半。',
  'protection.archive.import.ok': '校验通过：{entries} 个条目，清单在最前面。',

  // 六类导入错误：逐类给文案，不许合并成「导入失败」
  'protection.import.error.notZip': '不是有效的 ZIP 包（文件头对不上或已损坏）',
  'protection.import.error.notZip.hint': '确认选的是本 App 导出的 .zip 归档，而不是 .json 或改名后的其它文件。',
  'protection.import.error.empty': '空包（没有任何条目）',
  'protection.import.error.empty.hint': '空包通常是导出中断留下的。请重新导出一次完整归档。',
  'protection.import.error.manifestNotFirst': '清单不是包里的第一个条目（无法确认数据完整性）',
  'protection.import.error.manifestNotFirst.hint': '本 App 的导出把清单写在最后、读取要求它在最前；顺序不对的包一律不认。',
  'protection.import.error.truncated': '包被截断（清单声明的条目数与实际不符）',
  'protection.import.error.truncated.hint': '下载或拷贝没有完成。请重新拷贝原始文件，不要用预览工具另存。',
  'protection.import.error.pathTraversal': '条目路径试图越出备份目录（形如 ../evil.json）',
  'protection.import.error.pathTraversal.hint': '这类条目一律拒绝，不会被解析成本地路径；请只导入本 App 自己导出的包。',
  'protection.import.error.duplicateEntry': '同一个包里有同名条目（无法判断该信任哪一个）',
  'protection.import.error.duplicateEntry.hint': '同名条目可能是拼接或重打包的包。请重新导出一份干净归档。',
})

export const w14_05_en = Object.freeze({
  'settings.title': 'Settings',
  'settings.badge.wired': 'Connected',
  'settings.badge.unsupported': 'Not in this build',
  'settings.badge.wiredHint': 'This block is connected to a real implementation; changes apply immediately',
  'settings.badge.unsupportedHint': 'This block is not provided in this build; the reason is shown below',
  // T8：返回入口的读屏标签（中文见上，两语必须同键集）
  'settings.action.backToChat': 'Back to chat',
  'settings.action.openProtection': 'Open data protection',
  'settings.action.openStorage': 'View storage & migration status',
  'settings.action.resetPreferences': 'Restore defaults (reset local preferences)',
  'settings.credential.tail': 'ends with {tail}',
  'settings.credential.none': 'not set',
  'settings.credential.neverShown': 'For safety the UI only shows the last digits, never the full value',
  'settings.preference.theme.system': 'Follow system',
  'settings.preference.theme.light': 'Light',
  'settings.preference.theme.dark': 'Dark',
  'settings.preference.streamFlush': 'Stream flush {ms}ms (allowed 30-60ms)',
  'settings.streamFlush.clamped':
    'Your value was outside 30-60ms and was clamped to the nearest legal value; the shown number is the effective one.',

  'settings.block.models.label': 'Models & API key',
  'settings.block.accounts.label': 'Account claim',
  'settings.block.redeem.label': 'Card redemption',
  'settings.block.ledger.label': 'Wallet balance & usage',
  'settings.block.orders.label': 'Order history',
  'settings.block.updates.label': 'Check for updates',
  'settings.block.feedback.label': 'Feedback & diagnostics',
  'settings.block.appearance.label': 'Appearance',
  'settings.block.streamFlush.label': 'Stream flush rate',
  'settings.block.dataProtection.label': 'Data protection & backup',
  'settings.block.storage.label': 'Storage & migration status',
  'settings.block.history.label': 'Clear chat history',
  'settings.block.sessions.label': 'Delete all sessions',

  'settings.reason.modelsNotWired':
    'Not provided in this build: neither the key vault slot nor the model probe transport is wired. A key cannot be stored safely, so model sources, probing and selection are all unavailable.',
  'settings.reason.accountsNotWired':
    'Not provided in this build: the account gateway is not wired (no server side for phone / third-party verification). Claiming would write an identity nobody verified, so we do not do it.',
  'settings.reason.walletNotWired':
    'Not provided in this build: the wallet service is not wired. Without the authoritative server value we could only show a cached projection, and a cached value is not a balance.',
  'settings.reason.idsNotWired':
    'Not provided in this build: the idempotency-key source is not wired. Without it a retry and a second redemption become the same request and the server double-charges.',
  'settings.reason.feedbackNotWired':
    'Not provided in this build: diagnostics collection and upload are not wired. Nothing may be submitted without a redaction preview, so the whole block stays off.',
  'settings.reason.purchasesNotWired':
    'Not provided in this build: the purchases service is not wired. Without the local ledger snapshot an empty list would be misread as "no orders".',
  'settings.reason.appUpdateNotWired':
    'Not provided in this build: the update manifest and its signature check are not wired. Without verification we cannot tell "available" from a tampered manifest.',
  'settings.reason.historyStoreNotWired':
    'Not provided in this build: no wired entry point clears the session store. Clearing history is irreversible, so the action stays unavailable until it is real.',
  'settings.reason.sessionsStoreNotWired':
    'Not provided in this build: no wired entry point deletes sessions in bulk. Deleting all sessions is irreversible, so the action stays unavailable until it is real.',
  'settings.reason.multipleNotWired': 'Not provided in this build: none of the capabilities this block needs is wired (see the list below).',
  'settings.reason.missingLabel': 'Missing capabilities:',

  'settings.danger.historyClear.label': 'Clear chat history',
  'settings.danger.historyClear.title': 'Clear chat history?',
  'settings.danger.historyClear.body': 'This deletes every chat record on this device. It cannot be undone and cannot be recovered from a server.',
  'settings.danger.sessionsDelete.label': 'Delete all sessions',
  'settings.danger.sessionsDelete.title': 'Delete all sessions?',
  'settings.danger.sessionsDelete.body':
    'This deletes every session with its messages and attachment index. It cannot be undone and cannot be recovered from a server.',
  'settings.danger.resetKey.label': 'Reset API key',
  'settings.danger.resetKey.title': 'Reset the API key?',
  'settings.danger.resetKey.body':
    'This wipes the key stored on this device. It cannot be undone: the old key cannot be restored locally (only reissued by the provider).',
  'settings.danger.resetPreferences.label': 'Restore defaults',
  'settings.danger.resetPreferences.title': 'Restore default settings?',
  'settings.danger.resetPreferences.body':
    'This writes theme and flush rate back to factory values; your local preferences cannot be undone.',
  'settings.danger.irreversible': 'Irreversible: there is no undo entry and no rollback copy is kept.',
  'settings.danger.acknowledge': 'I understand this cannot be undone',
  'settings.danger.confirm': 'Confirm',
  'settings.danger.cancel': 'Cancel',
  'settings.danger.unavailableHint': 'Not provided in this build: the confirmation gate exists but the action itself cannot run.',
  'settings.danger.rejected.notArmed': 'Start the action first; the dialog only appears for an action you initiated.',
  'settings.danger.rejected.ackRequired': 'You must tick the "cannot be undone" confirmation before running it.',

  'settings.storage.title': 'Storage & migration status',
  'settings.storage.row.dbVersion': 'Database version',
  'settings.storage.row.targetVersion': 'Target version',
  'settings.storage.row.lastMigration': 'Last migration',
  'settings.storage.version.unknown': 'unreadable (retry after updating the app)',
  'settings.storage.migration.succeeded': 'succeeded',
  'settings.storage.migration.failed': 'failed',
  'settings.storage.migration.running': 'interrupted (app closed while running)',
  'settings.storage.migration.none': 'not executed',
  'settings.storage.migration.detail':
    'Reason code: {code} (a failed migration never deletes your data; a verifiable snapshot is taken first)',
  'settings.storage.blocked.title': 'Storage is held by another tab, nothing written yet',
  'settings.storage.blocked.body':
    'Another tab or window holds the same local storage. Close the other tabs and restart the app; if it just crashed, one restart is enough.',
  'settings.storage.versionTooNew.title': 'Data comes from a newer app version',
  'settings.storage.versionTooNew.body':
    'This data was written by a newer version than this build understands. Please update the app and open it again.',
  'settings.storage.dataNotLost':
    'No data was lost: both cases only refuse to write; nothing existing is deleted or overwritten.',
  'settings.storage.readOnly.banner':
    'Update required before sending: read-only mode. Reading sessions, exporting and opening settings still work.',
  'settings.storage.readOnly.requiredVersion': 'Please update to version code {code} or later.',

  'protection.title': 'Data protection',
  'protection.card.title': 'Protection status',
  'protection.card.encryption': 'Encrypted archive',
  'protection.card.encryption.on': 'enabled (PBKDF2 600k + AES-GCM)',
  'protection.card.encryption.off': 'disabled',
  'protection.card.encryption.absent': 'not set up yet (the key is created on next app start)',
  'protection.card.encryption.unknown': 'unknown (key vault state unreadable)',
  'protection.card.lastBackup': 'Last backup',
  'protection.card.lastBackup.never': 'never backed up',
  'protection.card.generation': 'Snapshot generation',
  'protection.card.generation.value': 'generation {generation} ({points} recovery points)',
  'protection.card.freeSpace': 'Free space',
  'protection.card.freeSpace.unknown': 'the system did not report free space',
  'protection.card.freeSpace.value': '{free} free, of which {headroom} is needed as headroom',

  'protection.backup.now': 'Back up now',
  'protection.backup.busy': 'Backing up…',
  'protection.backup.done': 'Backup done: generation {generation}, {sessions} sessions / {files} objects',
  'protection.backup.failed': 'Backup failed: {detail}',
  'protection.backup.toPrivateDir':
    'Written to the private directory (main archive + attachments archive + status + manifest written last, atomically)',

  'protection.space.allow.title': 'Enough space',
  'protection.space.allow.body': 'This write needs {payload}; {free} is free, headroom is fine.',
  'protection.space.warn.title': 'Fits, but headroom is low',
  'protection.space.warn.body':
    'This write needs {payload}; {free} is free, below the 15% safety headroom (recommended {required}). If another process takes space meanwhile the backup may fail halfway.',
  'protection.space.insufficient.title': 'Not enough space',
  'protection.space.insufficient.body':
    'This write needs {payload} but only {free} is left. Free up space first, or import a smaller package.',
  'protection.space.unknown.title': 'Cannot confirm whether space is enough',
  'protection.space.unknown.body':
    'The system did not report free space and this write is {payload} (above the 8 MB safe-pass threshold). Check the device space first, or retry with a smaller package.',
  'protection.space.unknown.smallAllow':
    'This write is only {payload} (below 8 MB), so it proceeds even without a free-space report.',

  'protection.points.title': 'Recovery points',
  'protection.points.empty': 'No recovery points yet (press "Back up now" to create the first one)',
  'protection.points.unreadable':
    'Cannot read the recovery point directory: that is not the same as "no backup". Retry or check storage permission.',
  'protection.points.row.sessions': '{sessions} sessions',
  'protection.points.row.objects': '{objects} objects ({missing} missing)',
  'protection.points.valid': 'verified',
  'protection.points.invalid': 'not verified: {reasons}',
  'protection.points.protected': 'Protected, will not be cleaned up automatically',
  'protection.points.notProtected': 'May be evicted by the retention policy',
  'protection.points.select': 'Restore this one',
  'protection.points.selected': 'selected',

  'protection.restore.step.confirm': 'Confirm the generation to restore',
  'protection.restore.step.safetyBackup': 'Take a safety backup first',
  'protection.restore.step.apply': 'Apply the restore',
  'protection.restore.step.verify': 'Read back and verify the result',
  'protection.restore.safetyNotice':
    'A restore first takes a safety backup of the current state, so you can go back even if the result is wrong.',
  'protection.restore.safetyBackup.skippedEmpty':
    'The local store is empty, so there is nothing to back up: the restore proceeds instead of being blocked by "back up first".',
  'protection.restore.safetyBackup.skippedUnreadable':
    'The local store cannot be opened (lost or uninitialised), so there is nothing to back up: the restore proceeds.',
  'protection.restore.confirm': 'Start restore',
  'protection.restore.running': 'Restoring…',
  'protection.restore.cancel': 'Cancel',
  'protection.restore.result.success': 'Restore succeeded: {sessions} sessions / {files} objects are back at the chosen point.',
  'protection.restore.result.partial': 'Partly succeeded: {sessions} sessions restored, {missing} objects missing.',
  'protection.restore.result.partialDetail': 'Missing detail: {detail}',
  'protection.restore.result.failed': 'Restore failed: {reason}',
  'protection.restore.targetProtected': 'The generation just used for the restore was added to the protected set and will not be cleaned up.',

  'protection.archive.export': 'Export encrypted archive',
  'protection.archive.export.hint':
    'Export goes through the existing kernel: PBKDF2 600k key derivation plus AES-GCM; the passphrase is never persisted.',
  'protection.archive.import': 'Import archive',
  'protection.archive.import.hint':
    'Every entry is validated before import; if one entry is unacceptable the whole package is rejected, nothing is written halfway.',
  'protection.archive.import.ok': 'Validated: {entries} entries, manifest first.',

  'protection.import.error.notZip': 'Not a valid ZIP package (bad header or corrupt file)',
  'protection.import.error.notZip.hint': 'Make sure you picked a .zip archive exported by this app, not a .json or a renamed file.',
  'protection.import.error.empty': 'Empty package (no entries at all)',
  'protection.import.error.empty.hint': 'An empty package usually means the export was interrupted. Export a fresh archive.',
  'protection.import.error.manifestNotFirst': 'The manifest is not the first entry (integrity cannot be established)',
  'protection.import.error.manifestNotFirst.hint':
    'This app writes the manifest last and requires it first on read; a package in another order is rejected.',
  'protection.import.error.truncated': 'Package is truncated (declared entry count does not match)',
  'protection.import.error.truncated.hint':
    'The download or copy did not finish. Copy the original file again; do not "save as" through a preview tool.',
  'protection.import.error.pathTraversal': 'An entry path tries to escape the backup directory (e.g. ../evil.json)',
  'protection.import.error.pathTraversal.hint':
    'Such entries are always rejected and never resolved into a local path. Only import packages this app exported.',
  'protection.import.error.duplicateEntry': 'The package contains duplicate entry names (no way to tell which to trust)',
  'protection.import.error.duplicateEntry.hint':
    'Duplicates usually mean a spliced or repacked archive. Export a clean one again.',
})

/** 两份片段的键集必须一致（用例逐字比对）。这里直接给出便于调用方断言。 */
export const W14_05_KEYS: readonly string[] = Object.freeze(Object.keys(w14_05_zh))
