/**
 * 组件库的**静态守卫**（只处理源码文本，不碰文件系统、不碰 react-native）。
 *
 * 为什么放在源码里而不是只写在用例里：这三条都是「写代码时最容易破的约定」，
 * 用例里现写一遍扫描器的话，扫描器本身没有负向对照就没人信 —— 所以扫描器是被测代码，
 * 用例给它同时喂合规样本与**故意违规样本**（tests/unit/w8-18-rn-presentation-vm.test.mjs）。
 *
 * 三条：
 *   scanTestIdSources     —— 禁止 testID 内联字面量（必须来自 TEST_IDS，否则全表唯一性无从保证）
 *   scanInteractiveTestIds —— 交互组件（Pressable / TextInput / Button）所在文件必须出现 testID
 *   scanForbiddenDomApis  —— 组件零 DOM：不许 document / window / localStorage / HTML 标签 / innerHTML
 */

import { TEST_ID_PREFIX } from './testIDs.js'

export interface SourceFile {
  readonly file: string
  readonly source: string
}

export interface GuardFinding {
  readonly kind: string
  readonly file: string
  readonly line: number
  readonly detail: string
}

const lineOf = (source: string, index: number): number => {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1
    }
  }
  return line
}

/**
 * 抹掉注释与字符串内容（保留行号）：避掉两类假红 ——
 *   1. 注释里写「这里不许用 window」；
 *   2. 用户可见文案里出现 "document" 之类的词。
 * 字符串里的 `${…}` 不做特殊处理（本包组件不拼字符串表达式）。
 */
export const blankCommentsAndStrings = (source: string): string => {
  let out = ''
  let i = 0
  let quote = ''
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      if (ch === '\\' && i + 1 < source.length) {
        out += '  '
        i += 2
        continue
      }
      if (ch === quote) {
        quote = ''
        out += ch
        i += 1
        continue
      }
      out += ch === '\n' ? '\n' : ' '
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? source.length : end + 2
      out += source.slice(i, stop).replace(/[^\n]/g, ' ')
      i = stop
      continue
    }
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i)
      const stop = end === -1 ? source.length : end
      out += ' '.repeat(stop - i)
      i = stop
      continue
    }
    out += ch
    i += 1
  }
  return out
}

const TEST_ID_ATTR = /testID\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*([^}]*?)\s*\})/g

/**
 * 只允许 `testID={TEST_IDS.x.y}` / `testID={itemTestId(...)}` / `testID={props.testID}` 这类表达式，
 * 出现字符串字面量（含模板字面量）即违规：字面量一多，全表唯一性就退化成「靠自觉」。
 */
export const scanTestIdSources = (sources: readonly SourceFile[]): GuardFinding[] => {
  const findings: GuardFinding[] = []
  for (const { file, source } of sources) {
    // 先抹掉注释与字符串内容：否则「文档/错误文案里提到 testID="x"」会被误判成违规。
    // 注意 JSX 的 testID="w8.x" 抹完变成 testID="   "（引号保留），仍然会被下面判成内联字面量 ——
    // 也就是说这一步只去假红，不放宽规则（用例里有对应对照）。
    const scanned = blankCommentsAndStrings(source)
    TEST_ID_ATTR.lastIndex = 0
    let match = TEST_ID_ATTR.exec(scanned)
    while (match !== null) {
      const literal = match[1] ?? match[2]
      const expression = match[3]
      if (literal !== undefined) {
        findings.push({
          kind: 'testid-inline-literal',
          file,
          line: lineOf(source, match.index),
          detail: 'testID 是内联字面量，必须改成 TEST_IDS 常量或 itemTestId()',
        })
      } else if (expression !== undefined && expression.startsWith('`')) {
        findings.push({
          kind: 'testid-inline-literal',
          file,
          line: lineOf(source, match.index),
          detail: 'testID 用了模板字面量，必须走 itemTestId()',
        })
      }
      match = TEST_ID_ATTR.exec(scanned)
    }
  }
  return findings
}

/** 交互原语出现在文件里、却整个文件没有 testID → 读屏与脚本都定位不到（11 §6.1） */
const INTERACTIVE_USAGE = /<(Pressable|TextInput)\b|from '(?:\.\.\/)+components\/Button\.js'/

export const scanInteractiveTestIds = (sources: readonly SourceFile[]): GuardFinding[] => {
  const findings: GuardFinding[] = []
  for (const { file, source } of sources) {
    const code = blankCommentsAndStrings(source)
    const usage = INTERACTIVE_USAGE.exec(code)
    if (usage === null) {
      continue
    }
    if (!/testID/.test(code)) {
      findings.push({
        kind: 'testid-missing',
        file,
        line: lineOf(code, usage.index),
        detail: `用到 ${usage[1] ?? 'Button'} 但文件里没有任何 testID`,
      })
    }
  }
  return findings
}

/**
 * 零 DOM：RN 里没有 DOM，出现这些符号说明有人把 Web 组件（或 Web 的写法）搬进来了 ——
 * 那种代码在 RN 上不是"降级"，是直接 ReferenceError。
 */
const DOM_RULES: readonly (readonly [string, RegExp])[] = [
  ['document', /\bdocument\s*[.[]/],
  ['window', /\bwindow\s*[.[]/],
  ['localStorage', /\blocalStorage\b/],
  ['sessionStorage', /\bsessionStorage\b/],
  ['indexedDB', /\bindexedDB\b/],
  ['navigator', /\bnavigator\s*[.[]/],
  ['html-tag', /<\/?(?:div|span|p|section|button|input|ul|li)\b/],
  ['innerHTML', /\bdangerouslySetInnerHTML\b|\binnerHTML\b/],
  ['getElementById', /\bgetElementById\b|\bquerySelector\b/],
  ['addEventListener', /\baddEventListener\b/],
]

export const scanForbiddenDomApis = (sources: readonly SourceFile[]): GuardFinding[] => {
  const findings: GuardFinding[] = []
  for (const { file, source } of sources) {
    const code = blankCommentsAndStrings(source)
    for (const [name, pattern] of DOM_RULES) {
      const match = pattern.exec(code)
      if (match !== null) {
        findings.push({
          kind: 'dom-api',
          file,
          line: lineOf(code, match.index),
          detail: `${name}: ${match[0].trim()}`,
        })
      }
    }
  }
  return findings
}

/** 组件树的统一前缀检查用：某个字符串是否以本库前缀开头 */
export const isOwnTestId = (value: string): boolean => value.startsWith(`${TEST_ID_PREFIX}.`)
