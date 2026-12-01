// [layer: unit | 依赖: 内存 SQLite 真仓储 + 真 listSessions 用例 + 真 history 用例 | 耗时: <10s]
//
// 回归：设置页旧导入路径（`settings/dataManagementRuntime.ts` 的 `runArchiveImport`）里有一份
// 与「重复导入回执虚报」同根因的 `sessionIdsOf` 副本：只认「数组 / { sessions }」，认不出
// `features.sessions.list()` 的真返回 `SessionResult`（`{ ok: true, value: [{ id }] }`），
// 于是「本机已有会话」恒为空 → 重复导入全被计划成 insert → 回执谎报新增、`skip` 方式一个都不跳过。
// `{ ok:false }` 时旧副本同样静默当成空表继续导。
//
// 现在本仓所有「解析 sessions.list() 返回值」的调用点只走 `data-protection/existingSessions.ts`
// 的 `sessionIdsOf`（或像下面清单那样显式检查 `ok` 后抛错）；本文件钉住行为与结构。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/settings-sessionids-existing.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { buildFixtureArchive, createEnv, history, rows } from './attach-import-harness.mjs'

installTsResolve()

const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')

const SETTINGS_RT = 'apps/mobile/src/presentation/settings/dataManagementRuntime.ts'
const { runArchiveImport } = await loadTsModule(SETTINGS_RT)
const { listSessions } = await loadTsModule('src/features/sessions/application/listSessions.ts')

const fixture = await buildFixtureArchive()

/** 与 assembleFeatures.ts 的 `sessions.list` 同一个调用：真返回形状 = SessionResult<SessionSummary[]>。 */
const realList = (env) => () => listSessions({ store: env.sessionStore })

/** 设置页的端口形状（与 useDataManagement.asPorts 产出一致），history 全部走真用例。 */
const portsOf = (env, list = realList(env)) => {
  const commits = []
  return {
    commits,
    history: {
      export: (options) => history.exportHistory(env.deps.export, options),
      inspect: (entries) => history.inspectArchive(entries),
      plan: (inspection, existing, options) => history.planImport(inspection, existing, options),
      commit: async (input) => {
        commits.push(input)
        return history.commitImport(input, env.deps.commit, env.deps.protection)
      },
    },
    sessions: { list },
  }
}

const sessionCount = async (env) => (await rows(env.driver, 'SELECT id FROM sessions')).length

test('SET-1 真 {ok,value} 形状：首次导入全部新增，同文件再导入判定为已有（merge）', async () => {
  const env = await createEnv()
  const listed = await realList(env)()
  assert.equal(listed.ok, true, '前提：真 listSessions 返回 SessionResult 成功形')

  const first = await runArchiveImport(portsOf(env), fixture.entries, 'merge')
  assert.equal(first.added, 3)
  assert.equal(first.merged, 0)
  assert.equal(await sessionCount(env), 3)

  const again = await runArchiveImport(portsOf(env), fixture.entries, 'merge')
  assert.equal(again.added, 0, '同一份文件再导入：一个都不是新增（旧副本认不出 value，这里会是 3）')
  assert.equal(again.merged, 3, '三个会话都应判定为本机已有并合并')
  assert.equal(await sessionCount(env), 3, '数据不重复')
})

test('SET-2 重复导入选「跳过已存在」：三个都跳过，回执跳过数=3、新增=0', async () => {
  const env = await createEnv()
  await runArchiveImport(portsOf(env), fixture.entries, 'merge')
  const again = await runArchiveImport(portsOf(env), fixture.entries, 'skip')
  assert.equal(again.skipped, 3, '旧副本把已有会话当成新增，skip 方式一个都跳不掉')
  assert.equal(again.added, 0)
})

test('SET-3 {ok:false}：抛错且不调用 commit（不静默当成空表继续导）', async () => {
  const env = await createEnv()
  await runArchiveImport(portsOf(env), fixture.entries, 'merge')
  const failing = portsOf(env, async () => ({ ok: false, error: { code: 'session-store-failed', message: '读库失败' } }))
  await assert.rejects(() => runArchiveImport(failing, fixture.entries, 'merge'), /无法识别|无法判断/)
  assert.equal(failing.commits.length, 0, '读不出本机会话时一个字节都不写')
})

test('SET-4 认不出的形状 / 行无 id：同样抛错，不写入', async () => {
  const env = await createEnv()
  for (const bad of [undefined, {}, { ok: true }, { ok: true, value: [{ title: '无 id' }] }]) {
    const ports = portsOf(env, async () => bad)
    await assert.rejects(() => runArchiveImport(ports, fixture.entries, 'merge'), /无法识别|无法判断|没有字符串 id/)
    assert.equal(ports.commits.length, 0, `应拒绝：${JSON.stringify(bad)}`)
  }
})

test('SET-5 结构钉子：设置页导入运行时不再有本地 sessionIdsOf 副本，改用 existingSessions', () => {
  const src = read(SETTINGS_RT)
  assert.doesNotMatch(src, /const\s+sessionIdsOf\s*=/, '不得再出现本地 sessionIdsOf 副本')
  assert.match(src, /from '\.\.\/data-protection\/existingSessions\.js'/)
  assert.match(src, /existingTargetOf\(\(\) => ports\.sessions\.list\(\)\)/)
  assert.doesNotMatch(src, /\(value as \{ sessions\?: unknown \}\)\.sessions/, '旧的 { sessions } 解析不得回来')
})

test('SET-6 结构钉子：设置页导入回执用计划计数（added/merged），不拿包内会话数冒充新增', () => {
  const src = read('apps/mobile/src/presentation/settings/useDataManagement.ts')
  assert.match(src, /新增 \$\{outcome\.added\} 个会话/)
  assert.match(src, /合并 \$\{outcome\.merged\} 个/)
  assert.doesNotMatch(src, /导入完成：\$\{outcome\.sessions\} 个会话/)
})

/**
 * 全仓清单：每个解析 `sessions.list()` / `listSessions()` 返回值的调用点。
 * 要么复用 existingSessions.sessionIdsOf，要么显式检查 `ok` 且失败时抛错 / 进错误态 —— 不得静默当空表。
 */
test('SET-7 结构钉子：全仓 sessions.list() 调用点在 ok:false 时都不静默当成空列表', () => {
  // 设置页「删除全部会话」：以前 `if (!listed.ok) return` → 危险操作被记成成功、实际一条没删
  const settings = read('apps/mobile/app/(main)/settings.tsx')
  assert.match(settings, /sessionIdsOf\(await sessions\.list\(\)\)/)
  assert.doesNotMatch(settings, /if \(!listed\.ok\) \{\s*return\s*\}/)
  assert.match(settings, /from '\.\.\/\.\.\/src\/presentation\/data-protection\/existingSessions\.js'/)

  // 数据保护页导入：两处 existing 都来自 existingTargetOf
  const archive = read('apps/mobile/src/presentation/data-protection/useProtectionArchive.ts')
  assert.match(archive, /import \{ existingTargetOf, receiptCountsOf \} from '\.\/existingSessions\.js'/)
  assert.equal((archive.match(/existingTargetOf\(/g) ?? []).length, 2)
  assert.doesNotMatch(archive, /const\s+sessionIdsOf\s*=/)

  // 数据保护页体积探测：ok:false 抛错（probeDataVolume 转成 unreadable）
  const dp = read('apps/mobile/app/(screen)/data-protection.tsx')
  assert.match(dp, /if \(!listed\.ok \|\| listed\.value === undefined\) \{\s*throw new Error/)

  // Web 会话页：ok:false 进错误态
  const web = read('src/presentation/settings/useSessionsScreen.ts')
  assert.match(web, /const listed = await listSessions\(/)
  assert.match(web, /if \(!listed\.ok\) \{\s*\/\/ 失败关闭/)

  // 全仓不得再有第二份 sessionIdsOf 实现
  for (const rel of [
    SETTINGS_RT,
    'apps/mobile/src/presentation/settings/useDataManagement.ts',
    'apps/mobile/app/(main)/settings.tsx',
    'apps/mobile/app/(screen)/data-protection.tsx',
  ]) {
    assert.doesNotMatch(read(rel), /const\s+sessionIdsOf\s*=/, `${rel} 不得有本地 sessionIdsOf`)
  }
})
