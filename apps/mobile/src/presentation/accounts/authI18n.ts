/**
 * 账号文案的取词器（W14-02 子项 D）。
 *
 * `src/i18n/index.ts` 的 `t()` 目前不认识 `auth.*` 键 —— 片段 `src/i18n/fragments/w14-02.ts`
 * 还没并进 `zh`，而那个文件归 lead 在合并步骤改（本工作包写集不许动它）。
 * 所以在合并之前，账号界面用这里的取词器读**同一份片段**：
 * 合并之后只需把 `createAuthTranslator` 的实现换成 `src/i18n` 的 `t`，界面与 ViewModel 一行都不用改。
 *
 * 两个约定：
 *   · 缺 `en` 的键回落到 `zh`，再缺就返回 `⟦missing:键⟧` —— 让人一眼看见缺什么，
 *     不静默显示空串（空按钮比报错更难查）。
 *   · 插值只支持 `{name}` 形态，与 `src/i18n/index.ts` 的 `template.replace(/\{(\w+)\}/g, …)` 一致，
 *     合并时不会因为占位符语法不同而对不上。
 */
import { en, zh } from '../../../../../src/i18n/fragments/w14-02.js'

export type AuthLocale = 'zh' | 'en'

export type AuthTranslator = (key: string, params?: Record<string, string | number>) => string

const interpolate = (template: string, params: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name]
    return value === undefined ? match : String(value)
  })

const lookup = (table: Readonly<Record<string, string>>, key: string): string | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined

export const createAuthTranslator = (locale: AuthLocale = 'zh'): AuthTranslator => {
  const primary = locale === 'en' ? (en as Readonly<Record<string, string>>) : (zh as Readonly<Record<string, string>>)
  const fallback = zh as Readonly<Record<string, string>>
  return (key, params) => {
    const template = lookup(primary, key) ?? lookup(fallback, key)
    if (template === undefined) {
      return `⟦missing:${key}⟧`
    }
    return params === undefined ? template : interpolate(template, params)
  }
}
