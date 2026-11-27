// CSS 变量解析的最小工具集（只给测试用，不含断言、不读文件）。
//
// 为什么抽出来：`src/app/theme.css` 那套变量的「真值」被两个用例同时核对 ——
//   · tests/unit/w8-15-design-tokens-ast.test.mjs（生成值 → CSS 值单向比对）
//   · tests/unit/w10-07-tokens-css-parity.test.mjs（键集 + 值双向闭合）
// 两边原先各抄一份 `stripCssComments` / `topLevelRules` / 拆声明 / `var()` 链解析（逐字相同 37 行，
// check:test-duplication 的 R1 抓到的就是它）。抄两份的代价不是行数，是**口径会走散**：
// 一处把 `@media` 里的归零块算进结果、另一处不算，比对就变成假红/假绿，而两个文件都还是绿的。
//
// 这里只做「把 CSS 文本切成规则、把规则体切成声明、按 var() 链求值」这三件纯机械的事：
//   · 哪些文件算真源 —— `CSS_FILES`（两边必须同一份清单）；
//   · 「哪些选择器在某个主题下生效」「值怎么归一（`0.2s` ≡ `200ms` 还是只折叠空白）」——
//     是各用例自己的口径，留在各自文件里，不在这里替它们决定。
//
//   import { CSS_FILES, stripCssComments, topLevelRules, customProperties } from '../helpers/css-rules.mjs'

/** Web 端实际生效的变量全部来自这三份文件（不许各写一套清单）。 */
export const CSS_FILES = ['src/app/theme.css', 'src/styles/reading.css', 'src/app/motion.css']

/** 去掉注释：注释里的 `{` `}` 会破坏按大括号切规则的逻辑。 */
export const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')

/**
 * 只取顶层规则。
 *
 * `@media`（含 `prefers-reduced-motion` 归零块）与 `@keyframes` 内部**必须整块跳过**：
 * 归零块里也写了 `--motion-duration-*: 0.01ms`，混进来会覆盖正常值，比对就变成假红/假绿。
 * 返回 `[{ selector, body }]`，`selector` 已 trim（`body` 是未归一化的原文）。
 */
export const topLevelRules = (css) => {
  const rules = []
  let buffer = ''
  let index = 0
  while (index < css.length) {
    const char = css[index]
    if (char === '{') {
      let depth = 1
      let cursor = index + 1
      while (cursor < css.length && depth > 0) {
        if (css[cursor] === '{') {
          depth += 1
        } else if (css[cursor] === '}') {
          depth -= 1
        }
        cursor += 1
      }
      const selector = buffer.trim()
      const body = css.slice(index + 1, cursor - 1)
      buffer = ''
      if (!selector.startsWith('@')) {
        rules.push({ selector, body })
      }
      index = cursor
      continue
    }
    if (char === '}') {
      buffer = ''
      index += 1
      continue
    }
    buffer += char
    index += 1
  }
  return rules
}

/**
 * 规则体里拆声明：只留 `--*` 自定义属性，返回 `[[name, value], ...]`。
 * 括号内的 `;` 不算分隔符（`cubic-bezier(...)` / 字体族里的逗号都不会被切坏）。
 */
export const customProperties = (body) => {
  const chunks = []
  let depth = 0
  let start = 0
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (char === '(') {
      depth += 1
    } else if (char === ')') {
      depth -= 1
    } else if (char === ';' && depth === 0) {
      chunks.push(body.slice(start, index))
      start = index + 1
    }
  }
  chunks.push(body.slice(start))
  return chunks
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith('--'))
    .map((chunk) => {
      const colon = chunk.indexOf(':')
      return [chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim()]
    })
}

/**
 * 造一个 `resolveVariable(name, table)`：解析 `var()` 链（含 fallback），解析不到返回 `undefined`
 * —— 那是「CSS 里没有这个变量」，与「值不相等」必须区分开（前者是键集缺项，后者是观感变了）。
 *
 * **归一化由调用方给**：本函数只管递归求值，最后一步用 `normalise` 收尾。两个用例的归一化口径
 * 不同（一个只折叠空白，一个还要把 `0.2s` 折成 `200ms`），所以做成参数而不是在这里二选一。
 */
export const variableResolver = (normalise) => {
  const resolve = (name, table, seen = new Set()) => {
    if (seen.has(name) || !table.has(name)) {
      return undefined
    }
    seen.add(name)
    let missing = false
    const value = table.get(name).replace(/var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^()]*))?\)/g, (_match, ref, fallback) => {
      const resolved = resolve(ref, table, seen)
      if (resolved !== undefined) {
        return resolved
      }
      if (fallback !== undefined) {
        return fallback.trim()
      }
      missing = true
      return ''
    })
    return missing ? undefined : normalise(value)
  }
  return resolve
}
