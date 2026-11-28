#!/usr/bin/env node
/**
 * emu-screenshot.mjs —— 按「步骤名」逐张采证（W14-07）。
 *
 * 为什么不是「拍一张图就算数」：一张 PNG 证明不了「界面上真的有什么」——
 * 它可能是上一帧、可能是动画中间态、也可能是黑屏。所以每一步都同时落三样东西：
 *   1. `<step>.png`  —— `adb exec-out screencap -p` 的原始字节（不转 base64，不吃内存）
 *   2. `<step>.xml`  —— 同一时刻 `uiautomator dump` 的 XML（界面上的真实文本 / 资源 id / bounds）
 *   3. `index.md`    —— 「步骤 → 图 → 当时界面关键文本」的人读索引
 *
 *   node scripts/emu-screenshot.mjs --help
 *   node scripts/emu-screenshot.mjs --steps home,login,chat            # 连续三次采证
 *   node scripts/emu-screenshot.mjs --serial emulator-5580 --steps 首页 设置
 *   node scripts/emu-screenshot.mjs --steps a,b --interval 1500 --out-dir <ASCII 目录>
 *   node scripts/emu-screenshot.mjs --steps a,b --dry-run              # 只列要拍的步骤
 *
 * 采集节奏：`--steps` 是**给人操作**用的 —— 脚本不会替你点界面（点哪一下属于用例，不属于采集器）。
 * 默认每步之间留 `--interval 1200` 毫秒，让人在这段时间里把界面切到下一步要拍的样子；
 * 也可以 `--interval 0` 纯机器节奏连拍。要「点一下再拍」的自动化见 `scripts/emu-smoke.mjs`。
 *
 * 选项：
 *   --serial <s>      目标设备（默认 emulator-5580；emulator-5554 是外部陈旧实例，默认拒绝）
 *   --steps <a,b,c>   步骤名（逗号或空格分隔；文件名会做安全化，中文保留）
 *   --out-dir <dir>   输出目录（默认 <系统临时目录>/jingluo-emu-shots/<时间戳>）
 *   --interval <ms>   每步之间等待（默认 1200；0 = 连拍）
 *   --allow-shared-emu 允许操作 emulator-5554（几乎永远不该加）
 *   --dry-run         只列出将要拍的步骤，不碰设备
 *   --json            额外把索引写成 index.json，并在 stdout 输出 JSON
 *   -h, --help        这份说明
 *
 * 退出码：0 = 全部步骤都拿到了 PNG+XML（或 dry-run）；1 = 有步骤只拿到一半/没拿到；
 *        2 = 用法错误。**设备不在线时退出码是 0 且每步标 NOT_RUN** —— 采不到证不是「失败」，是「没跑」，
 *        这一点和 smoke 的口径一致：不许用 0 冒充 PASS，也不许用 1 冒充「测过了但坏了」。
 */

import path from 'node:path'
import os from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import {
  DEFAULT_PORT,
  SHARED_SERIAL,
  capture,
  deviceState,
  listDevices,
  resolveAdb,
  truncate,
} from '../tests/e2e/fixtures/android/adb-driver.mjs'

const USAGE = `用法：node scripts/emu-screenshot.mjs --steps <a,b,c> [选项]

  --serial <s>       目标设备（默认 emulator-${DEFAULT_PORT}；${SHARED_SERIAL} 默认拒绝）
  --steps <a,b,c>    要采证的步骤名（逗号或空格分隔）
  --out-dir <dir>    输出目录（默认 <临时目录>/jingluo-emu-shots/<时间戳>）
  --interval <ms>    每步之间的等待（默认 1200；0 = 连拍）
  --allow-shared-emu 允许操作 ${SHARED_SERIAL}（几乎永远不该加）
  --dry-run          只列出要拍的步骤，不碰设备
  --json             额外写 index.json 并在 stdout 输出 JSON
  -h, --help         这份说明

产物：<step>.png + <step>.xml + index.md（步骤 → 图 → 当时界面关键文本）
退出码：0 全部拿到（或 dry-run / 设备不在线全标 NOT_RUN）；1 有步骤只拿到一半；2 用法错误`

class UsageError extends Error {}

const parseArgs = (argv) => {
  const opts = { serial: `emulator-${DEFAULT_PORT}`, steps: [], outDir: null, interval: 1200, dryRun: false, json: false, help: false, allowShared: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const takeValue = (name) => {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} 需要一个值`)
      i += 1
      return value
    }
    switch (arg) {
      case '--serial':
        opts.serial = takeValue(arg)
        break
      case '--steps': {
        // 支持 `--steps a,b,c` 与 `--steps a b c` 两种写法（人手上两种都会敲）
        const collected = []
        let cursor = i + 1
        while (argv[cursor] !== undefined && !argv[cursor].startsWith('--')) {
          collected.push(argv[cursor])
          cursor += 1
        }
        if (collected.length === 0) throw new UsageError('--steps 至少需要一个步骤名')
        i = cursor - 1
        opts.steps = collected.flatMap((item) => item.split(',')).map((s) => s.trim()).filter(Boolean)
        break
      }
      case '--out-dir':
        opts.outDir = takeValue(arg)
        break
      case '--interval': {
        const value = Number(takeValue(arg))
        if (!Number.isFinite(value) || value < 0) throw new UsageError('--interval 需要一个 >= 0 的数字（毫秒）')
        opts.interval = value
        break
      }
      case '--allow-shared-emu':
        opts.allowShared = true
        break
      case '--dry-run':
        opts.dryRun = true
        break
      case '--json':
        opts.json = true
        break
      case '--help':
      case '-h':
        opts.help = true
        break
      default:
        throw new UsageError(`未知参数：${arg}`)
    }
  }
  return opts
}

const timestamp = () => {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

const defaultOutDir = () => path.join(os.tmpdir(), 'jingluo-emu-shots', timestamp())

/** 文件名安全化：保留中日韩与字母数字，其余折成 `-`（Windows 上 `:` `*` `?` 都是非法字符） */
const safeFileName = (step) =>
  String(step)
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'step'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const main = async () => {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`[emu-screenshot] 用法错误：${error.message}\n\n${USAGE}\n`)
      return 2
    }
    throw error
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (opts.steps.length === 0) {
    process.stderr.write(`[emu-screenshot] 需要 --steps <a,b,c>（要拍哪些步骤）\n\n${USAGE}\n`)
    return 2
  }
  if (opts.serial === SHARED_SERIAL && !opts.allowShared) {
    process.stderr.write(
      `[emu-screenshot] 拒绝执行：${SHARED_SERIAL} 是外部陈旧构建（别人在用），默认一个字节都不碰；确需使用请显式 --allow-shared-emu\n`,
    )
    return 2
  }

  const outDir = path.resolve(opts.outDir ?? defaultOutDir())

  if (opts.dryRun) {
    const adbProbe = resolveAdb()
    const lines = [
      '[emu-screenshot] DRY-RUN：不做任何设备操作',
      `  目标设备  ${opts.serial}`,
      `  输出目录  ${outDir}`,
      `  间隔      ${opts.interval}ms`,
      `  adb       ${adbProbe.path ?? '未找到'}${adbProbe.path ? `（来源 ${adbProbe.source}）` : ''}`,
      '  将要采集：',
      ...opts.steps.map((step, index) => `    ${index + 1}. ${step} → ${safeFileName(step)}.png + ${safeFileName(step)}.xml`),
      '[emu-screenshot] DRY-RUN 结束：未截图、未 dump。',
    ]
    process.stdout.write(`${lines.join('\n')}\n`)
    return 0
  }

  mkdirSync(outDir, { recursive: true })
  const probe = resolveAdb()
  const rows = []
  let deviceReady = false
  let deviceNote = ''

  if (!probe.path) {
    deviceNote = '找不到可执行的 adb（.cmd/.bat 包装器不算：Node 不能直接执行它）'
  } else {
    const state = deviceState(probe.path, opts.serial)
    if (state.ok) {
      deviceReady = true
      deviceNote = `${opts.serial} 在线（get-state=device）`
    } else {
      const devices = listDevices(probe.path)
      deviceNote = `${opts.serial} 不在线（get-state=${state.state || '空'}）；adb devices：${devices.out.trim().replace(/\r?\n/g, ' | ')}`
    }
  }

  console.log(`[emu-screenshot] adb=${probe.path ?? '未找到'}`);
  console.log(`[emu-screenshot] 设备：${deviceNote}`)
  console.log(`[emu-screenshot] 输出：${outDir}`)

  for (let index = 0; index < opts.steps.length; index += 1) {
    const step = opts.steps[index]
    const base = safeFileName(step)
    if (!deviceReady) {
      rows.push({ step, base, status: 'NOT_RUN', png: null, xml: null, texts: [], note: deviceNote })
      console.log(`  · [NOT_RUN] ${step} — ${deviceNote}`)
      continue
    }
    const shot = await capture(probe.path, opts.serial, outDir, base)
    const ok = Boolean(shot.png && shot.xml)
    rows.push({
      step,
      base,
      status: ok ? 'PASS' : 'PARTIAL',
      png: shot.png,
      xml: shot.xml,
      pngBytes: shot.pngBytes,
      texts: shot.texts,
      note: ok ? `${shot.pngBytes} 字节 / ${shot.nodes.length} 个节点` : `缺 ${!shot.png ? 'PNG ' : ''}${!shot.xml ? 'XML' : ''}`,
    })
    console.log(`  ${ok ? '✓' : '✗'} [${ok ? 'PASS' : 'PARTIAL'}] ${step} → ${base}.png (${shot.pngBytes} 字节) / ${base}.xml (${shot.nodes.length} 节点)`)
    if (index < opts.steps.length - 1 && opts.interval > 0) await sleep(opts.interval)
  }

  // ── index.md：人读索引（步骤 → 图 → 当时界面关键文本）──
  const indexLines = [
    '# emu-screenshot 采集索引',
    '',
    `- 采集时间：${new Date().toISOString()}`,
    `- 设备：\`${opts.serial}\`（${deviceNote}）`,
    `- adb：\`${probe.path ?? '未找到'}\``,
    `- 输出目录：\`${outDir}\``,
    '',
    '每一步都是「PNG + 同一时刻的 uiautomator XML」两份并列：图证明人看到的样子，XML 证明界面上真的有哪些文本/控件。',
    '',
    '| # | 步骤 | 图 | XML 节点数 | 当时界面关键文本 |',
    '| --- | --- | --- | --- | --- |',
  ]
  rows.forEach((row, index) => {
    const texts = row.texts.slice(0, 6).map((t) => t.replace(/\|/g, '\\|')).join(' / ') || '（无文本节点）'
    const image = row.png ? `\`${path.basename(row.png)}\`` : '—'
    indexLines.push(
      `| ${index + 1} | ${row.step}${row.status === 'NOT_RUN' ? '（NOT_RUN）' : ''} | ${image} | ${row.xml ? row.texts.length : 0} | ${truncate(texts, 200)} |`,
    )
  })
  indexLines.push('')
  if (!deviceReady) {
    indexLines.push('> 设备不在线：本次**没有采集任何截图**，上表全部是 NOT_RUN。不要把它当成「界面没问题」。')
  }
  indexLines.push('', `采集结果：PASS ${rows.filter((r) => r.status === 'PASS').length} / PARTIAL ${rows.filter((r) => r.status === 'PARTIAL').length} / NOT_RUN ${rows.filter((r) => r.status === 'NOT_RUN').length}`)

  const indexPath = path.join(outDir, 'index.md')
  writeFileSync(indexPath, `${indexLines.join('\n')}\n`, 'utf8')

  const payload = {
    tool: 'scripts/emu-screenshot.mjs',
    at: new Date().toISOString(),
    serial: opts.serial,
    adb: probe.path,
    outDir,
    deviceReady,
    deviceNote,
    steps: rows.map((row) => ({ step: row.step, status: row.status, png: row.png, xml: row.xml, texts: row.texts.slice(0, 20), note: row.note })),
    index: indexPath,
  }
  if (opts.json) {
    writeFileSync(path.join(outDir, 'index.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  }

  console.log(`[emu-screenshot] index.md → ${indexPath}`)
  const partial = rows.filter((r) => r.status === 'PARTIAL')
  if (partial.length > 0) {
    console.error(`[emu-screenshot] 有 ${partial.length} 个步骤只拿到一半证据：${partial.map((r) => r.step).join(', ')}`)
    return 1
  }
  if (!deviceReady) {
    console.log('[emu-screenshot] 设备不在线：全部 NOT_RUN（没有假装拍到了图）。')
  }
  return 0
}

process.exitCode = await main()
