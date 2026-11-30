// [layer: unit | 依赖: 无（读源码 + 纯 TS 文案常量） | 耗时: <1s]
//
// UX-ENTRY 文案与入口钉子（规格 docs/product/FILE-STORAGE-UX-SPEC.md §1 / §2 / §4）：
//   1. 首启页：标题 / 说明 / 主次按钮 / 二次确认文案逐字钉住；主按钮只能经二次确认才通知根布局；
//   2. 设置「数据」分组：只剩一个入口「聊天记录与备份」，去 `/data-protection`；旧「数据管理」「数据保护」入口不在；
//   3. 删除会话确认：两处弹窗都追加「删除后将永久移除，不会从备份中恢复。」；
//   4. `useDataManagement` 对外导出面不变（供「聊天记录与备份」页复用导入能力）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8')

const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')
const deleteCopy = await loadTsModule('apps/mobile/src/presentation/chat/deleteSessionCopy.ts')

const SCREEN = read('apps/mobile/src/presentation/rescue/FirstRunChoiceScreen.tsx')
const SETTINGS = read('apps/mobile/src/presentation/settings/SettingsScreen.tsx')

test('UX-ENTRY ① 首启页文案逐字等于规格 §1', () => {
  assert.equal(firstRun.FIRST_RUN_COPY.title, '欢迎使用鲸落')
  assert.equal(
    firstRun.FIRST_RUN_COPY.intro,
    '如果你之前用过旧版本，建议先导入旧版的备份；如果是第一次使用，直接开始即可。',
  )
  const byId = Object.fromEntries(firstRun.FIRST_RUN_OPTIONS.map((o) => [o.id, o.label]))
  assert.equal(byId['start-fresh'], '直接开始使用')
  assert.equal(byId['import-from-old-version'], '导入旧版聊天记录')
  assert.deepEqual(
    firstRun.FIRST_RUN_OPTIONS.map((o) => o.id),
    ['start-fresh', 'import-from-old-version'],
    '仍然只有两个正当前提，没有第三项',
  )
  const confirm = firstRun.FIRST_RUN_CONFIRM_COPY
  assert.equal(
    `${confirm.title}${confirm.message}`,
    '确认这台手机上没有旧版聊天记录吗？确认后将开始全新使用，旧记录无法自动找回。',
  )
  assert.equal(confirm.confirmLabel, '确认开始')
  assert.equal(confirm.cancelLabel, '再想想')
})

test('UX-ENTRY ① 主按钮必须先二次确认；不确认就不通知根布局（不建库）', () => {
  assert.match(SCREEN, /Alert\.alert\(\s*FIRST_RUN_CONFIRM_COPY\.title,\s*FIRST_RUN_CONFIRM_COPY\.message/)
  assert.match(SCREEN, /style=\{styles\.primaryButton\}\s+onPress=\{confirmStartFresh\}/, '主按钮只能走确认函数')
  const direct = SCREEN.match(/onChoose\('start-fresh'\)/g) ?? []
  assert.equal(direct.length, 1, "onChoose('start-fresh') 只能出现一次（在确认按钮里）")
  assert.match(
    SCREEN,
    /text: FIRST_RUN_CONFIRM_COPY\.confirmLabel, onPress: \(\) => onChoose\('start-fresh'\)/,
    '唯一的 start-fresh 调用必须挂在「确认开始」按钮上',
  )
  assert.doesNotMatch(
    SCREEN,
    /cancelLabel[^\n]*onPress/,
    '「再想想」不得触发任何选择',
  )
})

test('UX-ENTRY ① 首启页不再把预检结论等内部原因画出来', () => {
  assert.doesNotMatch(SCREEN, /\{reason\}|\{\s*reason\s*\}/, '页面不得渲染 reason')
  for (const old of ['预检结论', '卸载重装', '创建新库', '第一次在这台设备上启动', '全新开始']) {
    assert.ok(!SCREEN.includes(old), `首启页源码不得再出现旧口径「${old}」`)
  }
})

test('UX-ENTRY ② 设置「数据」分组只有一个入口「聊天记录与备份」→ /data-protection', () => {
  const start = SETTINGS.indexOf('<SettingsGroup title="数据">')
  assert.ok(start > 0, '主页必须有「数据」分组')
  const end = SETTINGS.indexOf('</SettingsGroup>', start)
  const group = SETTINGS.slice(start, end)
  assert.equal((group.match(/<SettingsRow/g) ?? []).length, 1, '数据分组下只保留一个入口')
  assert.match(group, /label="聊天记录与备份"/)
  assert.match(group, /onPress=\{openBackupPage\}/)
  assert.match(SETTINGS, /nav\.openRoute\('\/data-protection'\)/)
  assert.match(SETTINGS, /router\.push\('\/data-protection'\)/)
  // 旧入口名不再出现在任何用户可见位置（属性 / JSX 文本）
  assert.doesNotMatch(SETTINGS, /label="数据管理"|label="数据保护"|>数据管理<|>数据保护</)
  // 导入 / 链接导入 / 导出不再在设置里重复出现入口（统一到「聊天记录与备份」页）
  for (const gone of ['importZipButton', 'importLinkButton', 'importShareButton', 'exportAllButton']) {
    assert.ok(!SETTINGS.includes(gone), `${gone} 已迁出设置页`)
  }
  assert.ok(!SETTINGS.includes('useDataManagement'), '设置页不再直接使用 useDataManagement')
})

test('UX-ENTRY ② 反馈与日志入口保留（原「数据管理」页里的功能不丢）', () => {
  assert.match(SETTINGS, /label="反馈与日志"/)
  assert.match(SETTINGS, /testId\('settings', 'feedbackWrite'\)/)
  assert.match(SETTINGS, /testId\('settings', 'feedbackCheckLogs'\)/)
  assert.match(read('apps/mobile/app/(main)/settings.tsx'), /data: '反馈与日志'/)
})

test('UX-ENTRY ③ 删除会话确认两处都追加规格 §4 那一句', () => {
  assert.equal(deleteCopy.DELETE_SESSION_BACKUP_NOTE, '删除后将永久移除，不会从备份中恢复。')
  assert.equal(deleteCopy.withDeleteSessionBackupNote('甲。'), '甲。删除后将永久移除，不会从备份中恢复。')
  for (const rel of ['apps/mobile/app/index.tsx', 'apps/mobile/app/(screen)/sessions.tsx']) {
    const src = read(rel)
    assert.match(
      src,
      /withDeleteSessionBackupNote\(translateUntrusted\('deleteSessionWithFilesDescription'\)\)/,
      `${rel} 的删除确认必须带备份提示`,
    )
  }
})

test('UX-ENTRY ④ useDataManagement 对外导出面不变', () => {
  const src = read('apps/mobile/src/presentation/settings/useDataManagement.ts')
  assert.match(src, /export const useDataManagement = \(\): DataManagementApi/)
  assert.match(src, /export interface DataActionStatus/)
  assert.match(src, /export interface DataManagementApi/)
  for (const key of [
    'ready',
    'busy',
    'status',
    'importFromFile',
    'importFromLink',
    'exportAll',
    'clearStatus',
    'sessionCount',
    'setSessionCount',
  ]) {
    assert.match(src, new RegExp(`readonly ${key}:`), `DataManagementApi 必须仍有 ${key}`)
  }
})
