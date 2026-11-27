// 会话存储合同套件的「内存 fake 后端」—— 与具体后端无关，供合同套件与后续接线共用（T4 G8 收口）。
//
// 为什么抽到 helpers（原来定义在 tests/unit/p3a-fake-repository-contract.test.mjs 里）：
// 定义在 `*.test.mjs` 里，别的文件 import 它就会把那 33 条合同用例连带注册一遍，
// 于是 `t4-repository-parity` 只能自己再抄一份同语义实现（G6 的接线缺口）。
// 现在 fake、能力声明、已知缺陷登记都在这里，后续 SQLite / 其它适配器接线直接：
//   import { FAKE_CAPABILITIES, makeFakeBackend, makeFakeRepo } from '../helpers/fake-repository.mjs'
//
// 顺序口径（G8 明确要求声明）：内存 fake 用 Map 插入序 → summaryOrder = 'unspecified'；
// IDB 是 'id-asc'。两者顺序口径不同，所以**摘要必须按集合比、不能按顺序比**
// （见 tests/unit/t4-repository-parity.test.mjs 的 parity()）。
//
// 已知缺陷：这个内存实现「整会话替换后不清理旧附件」是它的真实缺陷，所以它登记
// KD-FILE-ORPHAN-ON-REPLACE（fake 侧登记，与 IDB_KNOWN_DEFECTS 无关——IDB 那条已由 W4-D 修好）。

/** 内存 fake 的摘要顺序口径：Map 插入序，即「不作保证」。调用方必须自行排序。 */
export const FAKE_SUMMARY_ORDER = { summaryOrder: 'unspecified' }

/** 内存 fake 的能力声明：字段集合必须与合同套件的 CAP_KEYS 一致。 */
export const FAKE_CAPABILITIES = Object.freeze({
  transactions: true,
  revision: false,
  writeConflict: 'last-write-wins',
  ...FAKE_SUMMARY_ORDER,
})

/** 内存 fake 自己登记的已知缺陷（见文件头：它确实不清理「替换后不再被引用」的原件）。 */
export const FAKE_KNOWN_DEFECTS = Object.freeze(['KD-FILE-ORPHAN-ON-REPLACE'])

const clone = (v) => structuredClone(v)
const fileIdsOf = (s) => [...new Set(s.messages.flatMap((m) => (m.role === 'user' ? m.files.map((f) => f.id) : [])))]
const summaryOf = (s) => ({
  id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt,
  ...(s.pinnedAt === undefined ? {} : { pinnedAt: s.pinnedAt }),
})

/**
 * 内存实现。`fault` 指定一种**故意的错误**，undefined 表示正确实现；负控靠它证明合同用例有鉴别力：
 *   alias / drop-fields / truncate / fat-summary / empty-object / non-atomic / fixed /
 *   pin-undefined-key / leak-files
 */
export const makeFakeRepo = (fault) => {
  const sessions = new Map()
  const files = new Map()
  const stored = (s) => (fault === 'alias' ? s : clone(s))
  const prepare = (s) => {
    if (fault === 'drop-fields') {
      const c = clone(s)
      for (const m of c.messages) { delete m.selectedChildId }
      delete c.futureField
      return c
    }
    if (fault === 'truncate') {
      const c = clone(s)
      for (const m of c.messages) { if (m.role === 'user') { m.content = m.content.slice(0, 1000) } }
      return c
    }
    return stored(s)
  }
  const repo = {
    async loadSessionSummaries() {
      return [...sessions.values()].map((s) => (fault === 'fat-summary' ? { ...summaryOf(s), messages: clone(s.messages) } : summaryOf(s)))
    },
    async loadSession(id) {
      if (!sessions.has(id)) { return fault === 'empty-object' ? {} : undefined }
      return stored(sessions.get(id))
    },
    async saveSession(session, fs = []) {
      if (fault === 'non-atomic') { sessions.set(session.id, prepare(session)) }
      const staged = fs.map((f) => [f.id, f.blob]) // 不可序列化的附件在此抛错
      for (const f of fs) { clone(f) }
      for (const [id, blob] of staged) { files.set(id, blob) }
      sessions.set(session.id, prepare(session))
      if (fault === 'fixed') {
        const used = new Set([...sessions.values()].flatMap(fileIdsOf))
        for (const id of [...files.keys()]) { if (!used.has(id)) { files.delete(id) } }
      }
    },
    async pinSession(id, pinnedAt) {
      const s = sessions.get(id)
      if (!s) { return }
      if (pinnedAt === undefined && fault !== 'pin-undefined-key') { delete s.pinnedAt } else { s.pinnedAt = pinnedAt }
    },
    async renameSession(id, title) {
      const s = sessions.get(id)
      if (s) { s.title = title }
    },
    async deleteSession(id) {
      const s = sessions.get(id)
      sessions.delete(id)
      if (!s || fault === 'leak-files') { return }
      const still = new Set([...sessions.values()].flatMap(fileIdsOf))
      for (const f of fileIdsOf(s)) { if (!still.has(f)) { files.delete(f) } }
    },
    async loadFile(id) { return files.get(id) },
  }
  return repo
}

/**
 * 合同套件要的 makeRepo() 工厂：每次调用返回一份全新的空库 + 能力声明 + 已知缺陷登记。
 *   makeFakeBackend()                                  → 正确实现（登记 fake 自己的缺陷）
 *   makeFakeBackend('drop-fields')                     → 负控：故意丢字段
 *   makeFakeBackend('fixed', { knownDefects: [] })     → 已修复缺陷、不登记 KD
 */
export const makeFakeBackend = (fault, { caps = FAKE_CAPABILITIES, knownDefects = [] } = {}) => async () => ({
  repo: makeFakeRepo(fault), capabilities: caps, knownDefects: [...knownDefects],
})
