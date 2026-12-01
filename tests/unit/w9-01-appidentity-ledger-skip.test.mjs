// [layer: unit | 依赖: 无（纯 Node 文件系统，临时目录里造一份迷你仓库；不读网络 / 不起浏览器） | 耗时: <2s]
//
// W9-01：`scripts/lib/appIdentity.mjs` 的身份字面量扫描必须跳过 `02-交付台账/`。
//
// 为什么：台账区是**过程记录**，`.gitignore` 整目录挡住、按设计不入库。但它以前仍在扫描范围内，
// 结果是台账里抄进一段含包名 / 应用名的交付记录，`scripts/check-identity.mjs` 与
// `tests/unit/app-identity.test.mjs` 立刻变红 —— 而那条红既不能改台账（= 篡改交付证据）、
// 也不该动身份断言，属于「门禁把不该管的东西管了」。
//
// 判据分两层：
//   ① 机制层（临时目录）：同一份内容、同一个文件名，只改**目录名**——
//      `02-交付台账/` 下不许命中，`02-交付台账-复刻/` 下必须命中。
//      这一层是真正的负向对照：证明「扫不到台账」是 skip 生效，而不是扫描器恒假 / 目录没扫到。
//   ② 真实仓库层：台账本体在仓外、本机不一定有，所以在真仓根**临时**造一份
//      `02-交付台账/__probe__.md`（含应用包名），断言 `scanIdentityLiterals(REPO_ROOT)` 不返回它、
//      `.gitignore` 挡住它；`try/finally` 删掉探针（目录是本次新建的连目录一起删），结束后
//      `git status --porcelain` 不得有残留。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { loadAppIdentity, REPO_ROOT, scanIdentityLiterals } from '../../scripts/lib/appIdentity.mjs'

const LEDGER_DIR_NAME = '02-交付台账'
/** 与 skip 目录**同前缀但不同名**的对照目录：名字不在 SKIP 集合里，必须照常被抓到 */
const TWIN_DIR_NAME = `${LEDGER_DIR_NAME}-复刻`

/** 迷你仓库：只有 config/appIdentity.json（身份唯一来源）+ 本次要考察的目录 */
const makeFixtureRoot = (identitySource) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'w9-01-appidentity-'))
  mkdirSync(path.join(root, 'config'), { recursive: true })
  writeFileSync(path.join(root, 'config', 'appIdentity.json'), identitySource, 'utf8')
  return root
}


test('身份扫描跳过 02-交付台账/：同内容换目录名，台账里漏不掉、对照目录照样被抓', () => {
  // 身份配置用真仓库那一份：既保证字段齐全，也让「要扫的字面量」与生产完全同源。
  const identitySource = readFileSync(path.join(REPO_ROOT, 'config', 'appIdentity.json'), 'utf8')
  const root = makeFixtureRoot(identitySource)
  try {
    const { applicationId } = loadAppIdentity(root)
    // 台账里的典型正文：一段带包名的交付记录（这就是以前会把门禁打红的那种内容）
    const ledgerNote = `# 交付记录\n\n本包改动涉及 ${applicationId} 的更新渠道清单，逐条见下表。\n`

    const ledgerFile = path.join(root, LEDGER_DIR_NAME, 'refactor-deliverables', 'evidence', 'w9-99-report.md')
    const twinFile = path.join(root, TWIN_DIR_NAME, 'refactor-deliverables', 'evidence', 'w9-99-report.md')
    mkdirSync(path.dirname(ledgerFile), { recursive: true })
    mkdirSync(path.dirname(twinFile), { recursive: true })
    writeFileSync(ledgerFile, ledgerNote, 'utf8')
    writeFileSync(twinFile, ledgerNote, 'utf8')

    const hits = scanIdentityLiterals(root)
    const files = hits.map((hit) => hit.file)
    const ledgerPrefix = `${LEDGER_DIR_NAME}/`
    const twinPrefix = `${TWIN_DIR_NAME}/`

    // 负向对照（本文件的存在理由）：对照目录**必须**命中 —— 证明扫描器真的在跑、内容是能被抓到的。
    assert.ok(
      files.some((file) => file.startsWith(twinPrefix)),
      `负向对照失败：${TWIN_DIR_NAME}/ 下的身份字面量没被抓到，说明扫描器根本没扫到这份内容（那么「台账没命中」也是假绿）：\n${files.join('\n')}`
    )
    // 正题：同一份内容、同一个文件名，只在台账目录下 → 必须一条都不返回。
    assert.deepEqual(
      files.filter((file) => file.startsWith(ledgerPrefix)),
      [],
      `${LEDGER_DIR_NAME}/ 下的文件不该进身份扫描结果（台账是过程记录，不在门禁范围内）：\n${files.join('\n')}`
    )
    // 命中该落在对照目录的那一份上，且真的是一行一条（不是只报文件不报位置）
    const twinHit = hits.find((hit) => hit.file.startsWith(twinPrefix))
    assert.equal(twinHit.needle, applicationId)
    assert.ok(twinHit.line >= 1, '命中必须带行号，否则报错信息指不到地方')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const git = (args) => {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: REPO_ROOT, encoding: 'utf8' })
  return { status: result.status, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') }
}

test('真实仓库：临时放进 02-交付台账/ 的含包名探针不进扫描结果、被 .gitignore 挡住、结束后无残留', () => {
  const { applicationId } = loadAppIdentity(REPO_ROOT)
  const ledgerAbs = path.join(REPO_ROOT, LEDGER_DIR_NAME)
  const probeRel = `${LEDGER_DIR_NAME}/__probe__.md`
  const probeAbs = path.join(REPO_ROOT, probeRel)
  assert.ok(!existsSync(probeAbs), `探针文件已存在（上次没清干净？）：${probeAbs}`)

  const createdDir = !existsSync(ledgerAbs)
  try {
    mkdirSync(ledgerAbs, { recursive: true })
    writeFileSync(probeAbs, `# W9-01 探针\n\n本行含应用包名 ${applicationId}，扫描器不该看到它。\n`, 'utf8')

    const hits = scanIdentityLiterals(REPO_ROOT)
    assert.deepEqual(
      hits.filter((hit) => hit.file === probeRel || hit.file.startsWith(`${LEDGER_DIR_NAME}/`)).map((hit) => `${hit.file}:${hit.line}`),
      [],
      `台账区又进了身份扫描结果（SKIP_DIR_NAMES 里的 ${LEDGER_DIR_NAME} 被谁删掉了？）`
    )

    const ignored = git(['check-ignore', '-q', probeRel])
    assert.equal(ignored.status, 0, `.gitignore 没挡住 ${probeRel}（台账会在下一次 git add -A 时进索引）：${ignored.stderr}`)
  } finally {
    rmSync(probeAbs, { force: true })
    if (createdDir) rmSync(ledgerAbs, { recursive: true, force: true })
  }

  assert.ok(!existsSync(probeAbs), `探针没删掉：${probeAbs}`)
  if (createdDir) assert.ok(!existsSync(ledgerAbs), `本次新建的台账目录没删掉：${ledgerAbs}`)
  const status = git(['status', '--porcelain', '--ignored', '--', LEDGER_DIR_NAME])
  assert.equal(status.status, 0, `git status 跑不起来：${status.stderr}`)
  assert.equal(status.stdout.includes('__probe__'), false, `git status 里还有探针残留：\n${status.stdout}`)
})
