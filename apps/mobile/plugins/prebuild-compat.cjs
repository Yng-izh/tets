/**
 * W14-06：让 `expo prebuild` 在本仓库（路径含 `05-工作仓库`）里真的能跑通。
 *
 * 这个文件必须在 expo CLI 之前加载（`NODE_OPTIONS=--require <本文件>`），做两件事：
 *
 *  1. `fs.cpSync` / `fs.promises.cp` 在 Windows + Node v22.23.2 上，**目标路径含非 ASCII 字符时
 *     静默什么都不做**（不抛错、不创建目录）。`@expo/cli` 的 copyTemplateFiles 正是用 cpSync
 *     把模板的 android 目录拷进项目，于是 prebuild 打印「√ Created native directory」但磁盘上
 *     一个文件都没有。实测：
 *       - cpSync(ascii 源, 非 ASCII 目标, {recursive:true}) → 目标不存在，且不抛异常
 *       - cpSync(ascii 源, ASCII 目标, {recursive:true})    → 正常
 *       - mkdirSync + copyFileSync 到同一个非 ASCII 目标   → 正常
 *     所以这里把 cpSync / fs.promises.cp 换成显式递归拷贝（mkdir + readdir + copyFile）。
 *
 *  2. `tinyglobby@0.2.17` 的 `globSync` 在「绝对路径 + `**` + 通配文件名」这类模式上**同步死循环**：
 *     事件循环被占住，连 setTimeout 都不触发。`@expo/config-plugins` 的 withPackageRefactor 在
 *     getCurrentPackageForProjectFile 里正是这种模式，于是 prebuild 永远停在「Running prebuild」。
 *     实测（同一台机器、同一个进程内）：
 *       - `.../android/app/src/main/java/**` + `/MainApplication.@(java|kt)`  → 4ms 返回
 *       - `.../android/app/src/main/java/**` + `/*.@(java|kt)`               → 永不返回
 *     修法：给 globSync 加一层实现 —— 带 `**` 的模式由本文件自己走目录树 + 做段匹配，
 *     其余模式仍然交给 tinyglobby 原实现。语义与 fast-glob 在意的点对齐：默认只返回**文件**、
 *     路径用 `/` 分隔、排序由调用方决定（expo 自己会 sort）。
 */
'use strict'
const fs = require('node:fs')
const path = require('node:path')

/* ── 1. cpSync：显式递归拷贝 ──────────────────────────────────────────────── */
function copyRecursive(src, dest) {
  const st = fs.lstatSync(src)
  if (st.isDirectory()) {
    if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true })
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      copyRecursive(path.join(src, entry.name), path.join(dest, entry.name))
    }
    return
  }
  if (st.isSymbolicLink()) {
    const target = fs.readlinkSync(src)
    try { fs.rmSync(dest, { force: true }) } catch (e) {}
    fs.symlinkSync(target, dest)
    return
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(src, dest)
}

function safeCopy(src, dest) {
  const st = fs.lstatSync(src)
  if (st.isDirectory()) {
    copyRecursive(src, dest)
    return
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(src, dest)
}

fs.cpSync = function (src, dest) { return safeCopy(src, dest) }
fs.promises.cp = async function (src, dest) { return safeCopy(src, dest) }

/* ── 2. globSync：带 ** 的模式自己走目录树 ───────────────────────────────── */
const MAGIC = /[*?]|@\(/

/** 把单个路径段编译成正则源码：`*`→任意非分隔符、`?`→单个非分隔符、`@(a|b)`→择一 */
function segmentToRegexSource(segment) {
  let out = ''
  let i = 0
  while (i < segment.length) {
    const ch = segment[i]
    if (ch === '@' && segment[i + 1] === '(') {
      let depth = 0
      let j = i + 1
      for (; j < segment.length; j += 1) {
        if (segment[j] === '(') depth += 1
        else if (segment[j] === ')') {
          depth -= 1
          if (depth === 0) break
        }
      }
      const body = segment.slice(i + 2, j)
      const alts = body.split('|').map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      out += '(?:' + alts.join('|') + ')'
      i = j + 1
      continue
    }
    if (ch === '*') { out += '[^/]*'; i += 1; continue }
    if (ch === '?') { out += '[^/]'; i += 1; continue }
    out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    i += 1
  }
  return out
}

function segmentsToRegex(segments) {
  const parts = []
  segments.forEach((segment, index) => {
    const isLast = index === segments.length - 1
    if (segment === '**') {
      parts.push(isLast ? '.*' : '(?:[^/]+/)*')
      return
    }
    parts.push(segmentToRegexSource(segment))
    if (!isLast) parts.push('/')
  })
  return parts.join('')
}

function globOne(pattern, options) {
  const opts = options || {}
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd()
  const isAbsolutePattern = path.isAbsolute(pattern)
  const absolute = isAbsolutePattern || opts.absolute === true
  const full = isAbsolutePattern ? path.normalize(pattern) : path.join(cwd, pattern)
  const segments = full.split(/[\\/]+/)
  const firstMagic = segments.findIndex((segment) => MAGIC.test(segment))
  const toOutput = (absolutePath) => {
    const normalized = absolutePath.split(path.sep).join('/')
    if (absolute) return normalized
    return path.relative(cwd, absolutePath).split(path.sep).join('/')
  }
  if (firstMagic === -1) {
    const literal = segments.join(path.sep)
    return fs.existsSync(literal) ? [toOutput(literal)] : []
  }
  const base = segments.slice(0, firstMagic).join(path.sep)
  if (!base || !fs.existsSync(base)) return []
  const regex = new RegExp('^' + segmentsToRegex(segments.slice(firstMagic)) + '$')
  const onlyFiles = opts.onlyFiles !== false
  const results = []
  const walk = (dir, relParts) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return }
    for (const entry of entries) {
      const childParts = relParts.concat(entry.name)
      const relative = childParts.join('/')
      if (entry.isDirectory()) {
        if (!onlyFiles && regex.test(relative)) results.push(path.join(dir, entry.name))
        walk(path.join(dir, entry.name), childParts)
        continue
      }
      if (regex.test(relative)) results.push(path.join(dir, entry.name))
    }
  }
  walk(base, [])
  return results.map(toOutput)
}

let patchNote = 'tinyglobby: 打补丁失败（未解析到模块）'
function patchTinyglobby(tg) {
  if (!tg || typeof tg.globSync !== 'function' || tg.__w14_06_patched) return tg
  const realGlobSync = tg.globSync
  const patched = function (patterns, options) {
    const list = Array.isArray(patterns) ? patterns : [patterns]
    if (!list.some((pattern) => pattern.indexOf('**') !== -1)) {
      return realGlobSync(patterns, options)
    }
    const results = []
    for (const pattern of list) {
      if (pattern.indexOf('**') !== -1) results.push.apply(results, globOne(pattern, options))
      else results.push.apply(results, realGlobSync(pattern, options))
    }
    return Array.from(new Set(results))
  }
  patched.__w14_06_patched = true
  tg.globSync = patched
  return tg
}

// tinyglobby 是 @expo/config-plugins 的依赖；从该包在**本项目**里的真实落点解析，
// 保证拿到的是 CLI 之后要用的同一个模块实例（不能从本文件所在目录解析）。
;(function installGlobPatch() {
  try {
    const { createRequire } = require('node:module')
    const projectRequire = createRequire(path.join(process.cwd(), 'package.json'))
    const configPluginsEntry = projectRequire.resolve('@expo/config-plugins')
    const tg = createRequire(configPluginsEntry)('tinyglobby')
    patchTinyglobby(tg)
    patchNote = 'tinyglobby: globSync 带 ** 的模式已由本文件接管'
  } catch (e) {
    patchNote = 'tinyglobby: 打补丁失败 ' + (e && e.message)
  }
})()

process.stderr.write('[w14-06] prebuild-compat: cpSync=patched, ' + patchNote + '\n')
