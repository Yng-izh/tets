// [layer: unit | 依赖: 无（静态读源码）| 耗时: <1s]
//
// 「聊天记录与备份」页 v2 的结构钉子：
//   · 行与卡片复用设置页的 SettingsGroup / SettingsRow，不再自造 Button / Input / Modal 布局（防止又自造一套）；
//   · 折叠区默认收起，「立即备份」「恢复点列表」只在折叠区内；
//   · 导出不再依赖加密引擎，也不再走旧 JLPK 导出（但旧 JLPK 导出代码没被删）；
//   · 路由 / 深链 / 页面标题不变，页面外壳仍是 SettingsPageFrame。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-page-v2-structure.test.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT } from '../helpers/dom-env.mjs'

const DP = 'apps/mobile/src/presentation/data-protection'
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8')
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1')

test('V2-STRUCT-1 ProtectionScreen 复用 SettingsGroup / SettingsRow，不再自造按钮 / 输入框 / 卡片', () => {
  const screen = code(read(`${DP}/ProtectionScreen.tsx`))
  assert.match(screen, /import \{[^}]*\bSettingsGroup\b[^}]*\bSettingsRow\b[^}]*\} from '\.\.\/settings\/SettingsScreen\.js'/)
  assert.ok((screen.match(/<SettingsRow\b/g) ?? []).length >= 6, '导出 / 导入 / 链接 / 提交 / 已使用 / 清理缓存都是设置页的行')
  assert.ok((screen.match(/<SettingsGroup\b/g) ?? []).length >= 4, '一行一个卡片')
  // 旧版自造的零件不得回来
  const uiNativeImport = /import \{([^}]*)\} from '@jingluo\/ui-native'/.exec(screen)?.[1] ?? ''
  for (const banned of ['Button', 'Input', 'SectionCard']) {
    assert.equal(new RegExp(`\\b${banned}\\b`).test(uiNativeImport), false, `不得再从 ui-native 引入 ${banned}`)
  }
  assert.equal(/<Button\b|<Input\b|<SectionCard\b/.test(screen), false)
  assert.equal(/Modal[^\n]*from 'react-native'|\bModal,\s|, Modal\b/.test(screen.split('\n').filter((l) => /from 'react-native'/.test(l)).join('\n')), false, '不得再用 react-native 的裸 Modal 自造弹窗')
  // 弹窗用应用统一的 Modal（与设置页的确认弹窗同一个）
  assert.match(screen, /Modal[^\n]*from '@jingluo\/ui-native'|\bModal,/)
  // 屏幕里不再有旧的卡片结构
  for (const gone of ['uxBackupCard', 'uxTransferCard', 'uxBackupNow', 'uxPoints']) {
    assert.equal(screen.includes(gone), false, `默认可见部分不得含 ${gone}`)
  }
})

test('V2-STRUCT-2 折叠区默认收起；「立即备份」与恢复点列表只在折叠区（DiagnosticsPanel）内', () => {
  const screen = code(read(`${DP}/ProtectionScreen.tsx`))
  assert.match(screen, /const \[diagnosticsOpen, setDiagnosticsOpen\] = useState\(false\)/)
  assert.match(screen, /diagnosticsOpen \? <DiagnosticsPanel \{\.\.\.props\.diagnostics\} \/> : null/)
  assert.equal((screen.match(/<DiagnosticsPanel/g) ?? []).length, 1)
  const panel = code(read(`${DP}/DiagnosticsPanel.tsx`))
  assert.match(panel, /uxBackupNow/)
  assert.match(panel, /BACKUP_COPY\.backupButton/)
  assert.match(panel, /props\.backup\.onBackupNow/)
  assert.match(panel, /uxPoints/)
  assert.match(panel, /BACKUP_COPY\.restoreSectionTitle/)
  assert.match(panel, /onSelectPoint/)
  const backupCopy = read(`${DP}/backupCopy.ts`)
  assert.ok(backupCopy.includes('立即备份') && backupCopy.includes('从本机备份恢复'))
  // 路由把「立即备份」塞进 diagnostics.backup，而不是屏幕的一级 props
  const route = code(read('apps/mobile/app/(screen)/data-protection.tsx'))
  assert.match(route, /diagnostics=\{\{\s*backup: \{ card: userCard, busy: backupBusy, notice: backupNotice, onBackupNow \}/)
  assert.equal(/onBackupNow=\{/.test(route), false, '屏幕不再有一级「立即备份」入口')
  assert.equal(/card=\{userCard\}/.test(route), false)
  // 页面最底部一行小灰字：默认收起文案来自文案表
  assert.match(screen, /COPY\.diagnosticsToggleOpen/)
})

test('V2-STRUCT-3 导出不依赖加密引擎、不走旧 JLPK 导出；旧 JLPK 导出代码没删', () => {
  const hook = code(read(`${DP}/useProtectionArchive.ts`))
  assert.match(hook, /const wired = plainPorts !== null/)
  assert.match(hook, /exportPlainArchive\(plainPorts\)/)
  assert.match(hook, /shareDeliver\(PLAIN_ARCHIVE_MIME, /)
  assert.equal(/exportPortableArchive/.test(hook), false, '主界面导出不再调用 exportPortableArchive')
  assert.equal(/EXPORT_PASSPHRASE_MIN_LENGTH|exportPassphrase/.test(hook), false, '导出不再设密码')
  assert.equal(/features\.dataProtection|\.backup\(/.test(hook), false, '导出不碰保护点（它不是备份）')
  const archive = read(`${DP}/portableArchive.ts`)
  assert.match(archive, /export const exportPortableArchive = async/)
  assert.match(archive, /export const sealPortableContainer = async/)
  assert.match(archive, /export const portableFileName =/)
  // 导入仍要读旧 .jlpk：解密路径还在
  assert.match(hook, /preparePortableImport/)
  assert.match(hook, /commitPortableImport/)
})

test('V2-STRUCT-4 路由 / 深链 / 标题不变，外壳仍是 SettingsPageFrame（返回 + 关闭 + 居中标题）', () => {
  // expo-router 文件路由：app/(screen)/data-protection.tsx ⇒ /data-protection 与 jingluo://data-protection
  assert.ok(existsSync(path.join(ROOT, 'apps/mobile/app/(screen)/data-protection.tsx')), '路由 /data-protection 不变')
  assert.match(read('apps/mobile/app.config.ts'), /scheme: 'jingluo'/)
  const route = read('apps/mobile/app/(screen)/data-protection.tsx')
  assert.match(route, /<SettingsPageFrame title=\{COPY\.pageTitle\}>/)
  assert.match(read(`${DP}/userMessages.ts`), /pageTitle: '聊天记录与备份'/)
  const frame = read('apps/mobile/src/presentation/settings/SettingsPageFrame.tsx')
  assert.match(frame, /SettingsDialogShell/)
  assert.match(frame, /router\.dismissTo\('\/'\)/)
})

test('V2-STRUCT-5 设置首页仍从「聊天记录与备份」入口进 /data-protection（入口行不动）', () => {
  const settings = read('apps/mobile/src/presentation/settings/SettingsScreen.tsx')
  assert.match(settings, /nav\.openRoute\('\/data-protection'\)/)
  assert.match(settings, /router\.push\('\/data-protection'\)/)
})
