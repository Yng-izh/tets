/**
 * F08 attachments 的公开出口。
 *
 * 只导出行为与类型；端口实现（IndexedDB / SQLite / 内存）由装配方提供 ——
 * 这样同一个用例既能在无浏览器环境下跑，也能在真机上跑同一套断言。
 */

export * from './types.js'
export * from './errors.js'
export * from './refCounts.js'
export * from './add.js'
export * from './parse.js'
export * from './upload.js'
export * from './resolve.js'
export * from './release.js'
