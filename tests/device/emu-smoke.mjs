// [layer: device | 依赖: Android 模拟器 + adb + 已构建 APK | 耗时: 约 1 分钟] 说明见 tests/README.md
// 模拟器最小验收（EMU 等级证据，**不是真机 PASS**；runbook 规定真机与模拟器结果不可混用）。
//
// 环境变量：
//   ADB             adb 可执行文件（默认 PATH 里的 adb）
//   APK             候选 APK 路径（必填，缺失或不存在 → 退出码 2）
//   AVD_PORT        模拟器控制台端口，设备序列号 = emulator-<AVD_PORT>（默认 5570）
//   PACKAGE         包名（默认 com.example.deepseekchat）
//   OUT_DIR         截图 / logcat / 结果 JSON 输出目录（默认系统临时目录下 emu-smoke-<时间戳>）
//   UPGRADE_APK     可选：在候选包之上 adb install -r 覆盖的另一个 APK（需同签名且版本更高才会成功），不给则该步骤 NOT_RUN
//   FRESH_INSTALL=1 安装前先 adb uninstall（清数据、避免版本降级冲突；不会对 5554 执行，除非 ALLOW_SHARED_EMU=1）
//   ALLOW_SHARED_EMU=1  允许对 AVD_PORT=5554（共用实例）操作；默认拒绝，避免破坏别人的会话
//
// 退出码：0 = 全部必选步骤 PASS；1 = 有步骤 FAIL；2 = 缺依赖 / 参数错误（未执行任何设备操作）。
// 不会假 PASS：任何必选步骤未能执行都按 FAIL/退出码非 0 处理。stdout 最后输出一份 JSON 摘要。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const env = process.env
const ADB = env.ADB || 'adb'
const APK = env.APK || ''
const AVD_PORT = Number(env.AVD_PORT || 5570)
const PACKAGE = env.PACKAGE || 'com.example.deepseekchat'
const UPGRADE_APK = env.UPGRADE_APK || ''
const SERIAL = `emulator-${AVD_PORT}`
const OUT_DIR = env.OUT_DIR || path.join(tmpdir(), `emu-smoke-${Date.now()}`)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const steps = []
const summary = {
  evidenceLevel: 'EMU',
  note: '模拟器证据，不得登记为真机 PASS',
  serial: SERIAL,
  package: PACKAGE,
  outDir: OUT_DIR,
  steps,
}

const finish = (code, reason) => {
  summary.exitCode = code
  if (reason) summary.reason = reason
  summary.overall = code === 0 ? 'PASS' : code === 2 ? 'ERROR_PRECONDITION' : 'FAIL'
  console.log(JSON.stringify(summary, null, 2))
  process.exit(code)
}

const step = (name, status, detail = {}) => {
  steps.push({ name, status, ...detail })
  console.error(`[emu-smoke] ${status} ${name}${detail.note ? ` — ${detail.note}` : ''}`)
}

const adb = (...args) =>
  execFileSync(ADB, ['-s', SERIAL, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
const adbSafe = (...args) => {
  try {
    return { ok: true, out: adb(...args) }
  } catch (error) {
    return { ok: false, out: `${error.stdout ?? ''}${error.stderr ?? ''}${error.message}` }
  }
}

// ---------- 前置检查：任何一项缺失都以退出码 2 结束，不碰设备 ----------
if (!Number.isInteger(AVD_PORT) || AVD_PORT < 5554 || AVD_PORT > 5584 || AVD_PORT % 2 !== 0) {
  finish(2, `AVD_PORT 非法：${env.AVD_PORT}（需为 5554–5584 的偶数）`)
}
if (AVD_PORT === 5554 && env.ALLOW_SHARED_EMU !== '1') {
  finish(2, 'AVD_PORT=5554 是共用实例，默认拒绝；确需使用请设 ALLOW_SHARED_EMU=1')
}
if (!APK) finish(2, '未设置 APK 环境变量（候选 APK 路径）')
if (!existsSync(APK)) finish(2, `APK 不存在：${APK}`)
try {
  summary.adbVersion = execFileSync(ADB, ['version'], { encoding: 'utf8' }).split('\n')[0]
} catch (error) {
  finish(2, `无法执行 adb（ADB=${ADB}）：${error.code ?? error.message}`)
}
const devices = execFileSync(ADB, ['devices'], { encoding: 'utf8' })
if (!new RegExp(`^${SERIAL}\\s+device\\b`, 'm').test(devices)) {
  finish(2, `adb devices 中没有处于 device 状态的 ${SERIAL}：\n${devices.trim()}`)
}
mkdirSync(OUT_DIR, { recursive: true })

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
summary.apk = { path: APK, sha256: sha256(APK) }

/** 极简页面级 CDP 客户端（Node 22 自带 WebSocket） */
const connectCdp = async (url) => {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = () => reject(new Error('cdp ws error'))
  })
  let nextId = 0
  const pending = new Map()
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data)
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)))
    else waiter.resolve(message.result)
  }
  return {
    evaluate: async (expression) => {
      const id = ++nextId
      const result = await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        socket.send(
          JSON.stringify({
            id,
            method: 'Runtime.evaluate',
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        )
      })
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
      return result.result.value
    },
    close: () => socket.close(),
  }
}

const waitBoot = async () => {
  for (let i = 0; i < 90; i += 1) {
    const r = adbSafe('shell', 'getprop', 'sys.boot_completed')
    if (r.ok && r.out.trim() === '1') return true
    await sleep(2000)
  }
  return false
}

const pidOf = () => {
  const r = adbSafe('shell', 'pidof', PACKAGE)
  return r.ok ? (r.out.trim().split(/\s+/).find((x) => /^\d+$/.test(x)) ?? '') : ''
}

const coldStart = () => {
  adbSafe('shell', 'am', 'force-stop', PACKAGE)
  const r = adbSafe('shell', 'am', 'start', '-W', '-n', `${PACKAGE}/.MainActivity`)
  const totalTime = /TotalTime:\s*(\d+)/.exec(r.out)?.[1]
  const launchState = /LaunchState:\s*(\w+)/.exec(r.out)?.[1]
  return { ok: r.ok && /Status:\s*ok/.test(r.out), totalTime: Number(totalTime), launchState, raw: r.out.trim() }
}

const withCdp = async (fn) => {
  let pid = ''
  for (let i = 0; i < 30 && !pid; i += 1) {
    pid = pidOf()
    if (!pid) await sleep(500)
  }
  if (!pid) throw new Error('app 进程不存在')
  let socketName = ''
  for (let i = 0; i < 30 && !socketName; i += 1) {
    const unix = adbSafe('shell', 'cat', '/proc/net/unix').out
    socketName = new RegExp(`@(webview_devtools_remote_${pid})\\b`).exec(unix)?.[1] ?? ''
    if (!socketName) await sleep(1000)
  }
  if (!socketName) throw new Error(`找不到 webview_devtools_remote_${pid}`)
  const port = adb('forward', 'tcp:0', `localabstract:${socketName}`).trim()
  try {
    let page
    for (let i = 0; i < 20 && !page; i += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
        page = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl)
      } catch {
        /* 重试 */
      }
      if (!page) await sleep(1000)
    }
    if (!page) throw new Error('CDP 没有 page 目标')
    const cdp = await connectCdp(page.webSocketDebuggerUrl)
    try {
      return await fn(cdp, page)
    } finally {
      cdp.close()
    }
  } finally {
    adbSafe('forward', '--remove', `tcp:${port}`)
  }
}

const screenshot = (name) => {
  const file = path.join(OUT_DIR, name)
  const buf = execFileSync(ADB, ['-s', SERIAL, 'exec-out', 'screencap', '-p'], {
    maxBuffer: 64 * 1024 * 1024,
  })
  writeFileSync(file, buf)
  return file
}

const aaptBadging = () => {
  const aapt = env.AAPT
  if (!aapt) return null
  try {
    return execFileSync(aapt, ['dump', 'badging', path.basename(APK)], { encoding: 'utf8', cwd: path.dirname(path.resolve(APK)) }).split('\n')[0]
  } catch {
    return null
  }
}
summary.badging = aaptBadging()

// ---------- 步骤 ----------
try {
  const booted = await waitBoot()
  summary.device = {
    release: adbSafe('shell', 'getprop', 'ro.build.version.release').out.trim(),
    sdk: adbSafe('shell', 'getprop', 'ro.build.version.sdk').out.trim(),
    abi: adbSafe('shell', 'getprop', 'ro.product.cpu.abi').out.trim(),
    qemu: adbSafe('shell', 'getprop', 'ro.kernel.qemu').out.trim(),
  }
  step('boot', booted ? 'PASS' : 'FAIL', { note: `boot_completed=${booted ? 1 : '未就绪'}` })
  if (!booted) finish(1, '模拟器未在超时内启动完成')

  adbSafe('logcat', '-c')
  if (env.FRESH_INSTALL === '1') {
    const un = adbSafe('uninstall', PACKAGE)
    step('fresh-uninstall', 'PASS', { note: '仅在独立 AVD 上使用：先卸载以清除旧数据/避免版本降级冲突', raw: un.out.trim() })
  }
  const install = adbSafe('install', '-r', APK)
  step('install', install.ok && /Success/.test(install.out) ? 'PASS' : 'FAIL', { raw: install.out.trim() })
  if (!/Success/.test(install.out)) finish(1, 'adb install 失败')
  const pkg = adbSafe('shell', 'dumpsys', 'package', PACKAGE).out
  summary.installed = {
    versionCode: /versionCode=(\d+)/.exec(pkg)?.[1],
    versionName: /versionName=([^\s]+)/.exec(pkg)?.[1],
  }

  const cold = coldStart()
  step('cold-start', cold.ok && cold.launchState === 'COLD' ? 'PASS' : 'FAIL', {
    totalTimeMs: cold.totalTime,
    launchState: cold.launchState,
    raw: cold.raw,
  })
  await sleep(4000)
  const shot = screenshot('emu-01-home.png')
  step('screenshot', 'PASS', { note: '需人工/read_image 确认首页渲染', file: shot })

  const log1 = adbSafe('logcat', '-d').out
  writeFileSync(path.join(OUT_DIR, 'logcat-start.txt'), log1)
  const bad = log1.split('\n').filter((l) => /FATAL EXCEPTION|ANR in /.test(l))
  step('logcat-fatal-anr', bad.length === 0 ? 'PASS' : 'FAIL', { matches: bad.slice(0, 5), lines: log1.split('\n').length })

  // 强杀后数据保留：localStorage + IndexedDB 标记（只证明 WebView 存储在强杀后保留，不涉及业务 SQLite）
  // 两个标记：flushed = 写入后等 FLUSH_WAIT_MS 再杀（必须保留）；fresh = 写入后立刻杀（localStorage 受
  // Chromium 异步落盘影响可能丢，只作观察记录 observation，不判失败；IndexedDB 事务已 complete，必须保留）。
  const FLUSH_WAIT_MS = Number(env.FLUSH_WAIT_MS || 6000)
  const stamp = Date.now()
  const flushed = `emu-flushed-${stamp}`
  const fresh = `emu-fresh-${stamp}`
  const writeExpr = (tag, value) => `(async()=>{
        localStorage.setItem('__emu_ls_${tag}__', ${JSON.stringify(value)});
        await new Promise((res,rej)=>{const r=indexedDB.open('__emu_probe_db__',1);
          r.onupgradeneeded=()=>r.result.createObjectStore('kv');
          r.onsuccess=()=>{const tx=r.result.transaction('kv','readwrite');tx.objectStore('kv').put(${JSON.stringify(value)},'${tag}');tx.oncomplete=()=>{r.result.close();res()};tx.onerror=()=>rej(tx.error)};
          r.onerror=()=>rej(r.error)});
        return true})()`
  try {
    await withCdp(async (cdp) => {
      await cdp.evaluate(writeExpr('flushed', flushed))
      await sleep(FLUSH_WAIT_MS)
      await cdp.evaluate(writeExpr('fresh', fresh))
    })
    adb('shell', 'am', 'force-stop', PACKAGE)
    let afterPid = pidOf()
    for (let i = 0; i < 6 && afterPid; i += 1) { await sleep(500); afterPid = pidOf() }
    const cold2 = coldStart()
    await sleep(3000)
    const readBack = await withCdp((cdp) =>
      cdp.evaluate(`(async()=>{
        const idbGet = (k) => new Promise((res,rej)=>{const r=indexedDB.open('__emu_probe_db__',1);
          r.onsuccess=()=>{const g=r.result.transaction('kv').objectStore('kv').get(k);g.onsuccess=()=>{r.result.close();res(g.result??null)};g.onerror=()=>rej(g.error)};
          r.onerror=()=>rej(r.error)});
        const out = {lsFlushed: localStorage.getItem('__emu_ls_flushed__'), lsFresh: localStorage.getItem('__emu_ls_fresh__'),
          idbFlushed: await idbGet('flushed'), idbFresh: await idbGet('fresh')};
        localStorage.removeItem('__emu_ls_flushed__'); localStorage.removeItem('__emu_ls_fresh__'); indexedDB.deleteDatabase('__emu_probe_db__');
        return out})()`),
    )
    const ok =
      readBack.lsFlushed === flushed && readBack.idbFlushed === flushed && readBack.idbFresh === fresh && cold2.ok && !afterPid
    step('kill-restart-persist', ok ? 'PASS' : 'FAIL', {
      note: '仅证明强杀后 WebView localStorage(已落盘窗口后)/IndexedDB 保留且冷启动不崩；未触碰业务 SQLite',
      coldTotalTimeMs: cold2.totalTime,
      coldOk: cold2.ok,
      coldLaunchState: cold2.launchState,
      pidAfterForceStop: afterPid || null,
      readBack,
      observation: readBack.lsFresh === fresh ? 'localStorage 即写即杀也保留' : 'localStorage 即写即杀未保留（Chromium 异步落盘，WebView 行为，非 app 缺陷证据）',
    })
    const log2 = adbSafe('logcat', '-d').out
    writeFileSync(path.join(OUT_DIR, 'logcat-after-restart.txt'), log2)
    const bad2 = log2.split('\n').filter((l) => /FATAL EXCEPTION|ANR in /.test(l))
    step('logcat-fatal-anr-after-restart', bad2.length === 0 ? 'PASS' : 'FAIL', { matches: bad2.slice(0, 5) })
  } catch (error) {
    step('kill-restart-persist', 'FAIL', { note: String(error?.message ?? error) })
  }

  // 覆盖安装（可选）：在候选包已装、已写入标记的状态下，用 UPGRADE_APK 做 adb install -r 覆盖，
  // 再冷启动读回标记。UPGRADE_APK 必须是版本更高且同签名的包才能成功；签名不符 / 版本降级会如实 FAIL。
  if (!UPGRADE_APK) {
    step('install-over', 'NOT_RUN', { note: '未提供 UPGRADE_APK' })
  } else if (!existsSync(UPGRADE_APK)) {
    step('install-over', 'FAIL', { note: `UPGRADE_APK 不存在：${UPGRADE_APK}` })
  } else {
    const upMarker = `emu-upg-${Date.now()}`
    let wrote = false
    try {
      await withCdp((cdp) => cdp.evaluate(`(async()=>{ await new Promise((res,rej)=>{const r=indexedDB.open('__emu_probe_db__',1);
          r.onupgradeneeded=()=>r.result.createObjectStore('kv');
          r.onsuccess=()=>{const tx=r.result.transaction('kv','readwrite');tx.objectStore('kv').put(${JSON.stringify(upMarker)},'upg');tx.oncomplete=()=>{r.result.close();res()};tx.onerror=()=>rej(tx.error)};
          r.onerror=()=>rej(r.error)}); return true})()`))
      wrote = true
    } catch (error) {
      step('install-over', 'FAIL', { note: `写标记失败：${error?.message ?? error}` })
    }
    if (wrote) {
      const up = adbSafe('install', '-r', UPGRADE_APK)
      const installedOk = /Success/.test(up.out)
      let kept = null
      if (installedOk) {
        const c = coldStart()
        await sleep(3000)
        try {
          kept = await withCdp((cdp) => cdp.evaluate(`(async()=>{ const v = await new Promise((res,rej)=>{const r=indexedDB.open('__emu_probe_db__',1);
            r.onsuccess=()=>{const g=r.result.transaction('kv').objectStore('kv').get('upg');g.onsuccess=()=>{r.result.close();res(g.result??null)};g.onerror=()=>rej(g.error)};
            r.onerror=()=>rej(r.error)}); indexedDB.deleteDatabase('__emu_probe_db__'); return v})()`))
        } catch (error) {
          kept = `读回失败：${error?.message ?? error}`
        }
        summary.afterOverInstall = {
          versionCode: /versionCode=(\d+)/.exec(adbSafe('shell', 'dumpsys', 'package', PACKAGE).out)?.[1],
          coldTotalTimeMs: c.totalTime,
        }
      }
      step('install-over', installedOk && kept === upMarker ? 'PASS' : 'FAIL', {
        note: '覆盖安装后 IndexedDB 标记是否保留（只证明 WebView 存储，不含业务 SQLite；升级包来源若不明仅作冒烟）',
        upgradeApkSha256: sha256(UPGRADE_APK),
        raw: up.out.trim(),
        markerKept: kept === upMarker,
      })
    }
  }
} catch (error) {
  step('unexpected', 'FAIL', { note: String(error?.stack ?? error) })
}

writeFileSync(path.join(OUT_DIR, 'emu-smoke-result.json'), JSON.stringify(summary, null, 2))
const failed = steps.filter((s) => s.status === 'FAIL')
// NOT_RUN 的可选步骤不算失败，但会原样出现在摘要中
finish(failed.length === 0 ? 0 : 1, failed.length ? `失败步骤：${failed.map((s) => s.name).join(', ')}` : undefined)
