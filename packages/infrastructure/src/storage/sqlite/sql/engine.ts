/**
 * 内存 SQL 执行引擎：内存替身的「内核」，实现真语义而不是 no-op。
 *
 * 为什么值得写这么多：08 §5.1 要求 schema 有外键/业务完整性/CHECK 与事务边界，而 CI 里没有真 SQLite。
 * 若替身只是「按表名存取对象」，那么「事务回滚后不留半条记录」「外键违例必须抛错」这两条就永远测不了
 * —— 用例会绿，而且绿得毫无意义。所以这里真的实现：
 *   · 约束：PRIMARY KEY / UNIQUE / NOT NULL / CHECK 表达式 / 外键（立即 + DEFERRABLE INITIALLY DEFERRED 提交校验）；
 *   · 事务：BEGIN/COMMIT/ROLLBACK，回滚恢复整库快照；语句级失败只回滚该语句（隐式语句事务）；
 *   · 写时索引维护：CREATE INDEX 后每行插入/更新/删除都同步索引，UNIQUE 索引真的拒重。
 *
 * 刻意**不**实现：JOIN、聚合、子查询、CTE、触发器、视图、ALTER。仓储 SQL 不需要它们，
 * 而半成品实现会让「支持」变成一句空话 —— 遇到就用 `sql-unsupported` 报错。
 */
import { SqliteError, type SqlValue } from '../driver.js'
import type { CheckConstraint, ColumnDef, Expr, ForeignKeyDef, IndexDef, Statement, TableDef } from './ast.js'

type Row = Readonly<Record<string, SqlValue>>

type RowEntry = { readonly rowId: number; readonly values: Row }

/** 索引桶：索引键 → 主键集合。 */
type IndexBucket = Map<string, Set<string>>

type TableState = {
  readonly def: TableDef
  readonly rows: Map<string, RowEntry>
  nextRowId: number
  readonly indexes: Map<string, IndexBucket>
}

type TableSnapshot = {
  readonly def: TableDef
  readonly rows: ReadonlyMap<string, RowEntry>
  readonly nextRowId: number
  readonly indexes: ReadonlyMap<string, IndexBucket>
}

type PendingForeignKey = {
  readonly table: string
  readonly primaryKey: string
  readonly foreignKey: ForeignKeyDef
}

type Snapshot = {
  readonly tables: ReadonlyMap<string, TableSnapshot>
  readonly pending: readonly PendingForeignKey[]
}

export type EngineResult = { readonly changes: number; readonly lastInsertRowId: number }

export type EngineSelectStatement = {
  readonly table: string
  readonly columns: '*' | readonly string[]
  readonly where: Expr | null
  readonly orderBy: readonly { readonly column: string; readonly descending: boolean }[]
  readonly limit: number | null
}

/** 键编码：类型前缀让 `1` 与 `'1'` 落在不同的桶里（SQLite 也是不同类型不相等）。 */
const encodeValue = (value: SqlValue): string => {
  if (value === null) {
    return 'z'
  }
  if (typeof value === 'number') {
    return `n${value}`
  }
  if (typeof value === 'string') {
    return `s${value}`
  }
  let hex = ''
  for (const byte of value) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return `b${hex}`
}

const keyOf = (values: Row, columns: readonly string[]): string =>
  columns.map((column) => encodeValue(values[column] ?? null)).join('\u001f')

/** SQL 的真值判定：NULL 是「未知」（由调用方区分），这里只回答「是否为真」。 */
const isTruthy = (value: SqlValue): boolean => {
  if (value === null) {
    return false
  }
  if (typeof value === 'number') {
    return value !== 0
  }
  if (typeof value === 'string') {
    return value !== ''
  }
  return value.byteLength > 0
}

const equals = (left: SqlValue, right: SqlValue): boolean => {
  if (left === null || right === null) {
    return false
  }
  if (typeof left === 'number' && typeof right === 'number') {
    return left === right
  }
  if (typeof left === 'string' && typeof right === 'string') {
    return left === right
  }
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return encodeValue(left) === encodeValue(right)
  }
  // 类型不同的两个值在 SQLite 里不相等（也从不抛错）；这里同口径。
  return false
}

const compare = (left: SqlValue, right: SqlValue): number => {
  if (typeof left === 'number' && typeof right === 'number') {
    return left < right ? -1 : left > right ? 1 : 0
  }
  if (typeof left === 'string' && typeof right === 'string') {
    return left < right ? -1 : left > right ? 1 : 0
  }
  throw new SqliteError('sql-unsupported', `比较的两侧必须是同一种类型：${describeValue(left)} vs ${describeValue(right)}`)
}

const describeValue = (value: SqlValue): string => {
  if (value === null) {
    return 'NULL'
  }
  if (typeof value === 'number') {
    return `number(${value})`
  }
  if (typeof value === 'string') {
    const text = value.length > 32 ? `${value.slice(0, 32)}…` : value
    return `text(${JSON.stringify(text)})`
  }
  return `blob(${value.byteLength}B)`
}

export class MemorySqliteEngine {
  private readonly tables = new Map<string, TableState>()
  private readonly indexDefs = new Map<string, IndexDef>()
  private foreignKeysEnabled = false
  private transactionSnapshot: Snapshot | null = null
  private pendingForeignKeys: PendingForeignKey[] = []
  private lastInsertRowId = 0
  private closed = false

  get inTransaction(): boolean {
    return this.transactionSnapshot !== null
  }

  get foreignKeys(): boolean {
    return this.foreignKeysEnabled
  }

  get lastRowId(): number {
    return this.lastInsertRowId
  }

  tableNames(): readonly string[] {
    return [...this.tables.keys()]
  }

  /** 只读诊断：索引里登记的主键条目数（用例用它确认索引真的被维护，不是装饰）。 */
  indexEntryCount(indexName: string): number {
    let total = 0
    for (const table of this.tables.values()) {
      const bucket = table.indexes.get(indexName)
      if (bucket === undefined) {
        continue
      }
      for (const keys of bucket.values()) {
        total += keys.size
      }
    }
    return total
  }

  columnNames(tableName: string): readonly string[] {
    return this.table(tableName).def.columns.map((column) => column.name)
  }

  close(): void {
    this.closed = true
    this.tables.clear()
    this.indexDefs.clear()
    this.transactionSnapshot = null
    this.pendingForeignKeys = []
  }

  execute(statement: Statement, params: readonly SqlValue[]): EngineResult {
    this.assertOpen()
    switch (statement.kind) {
      case 'pragma':
        return this.pragma(statement.name, statement.flag)
      case 'begin':
        return this.begin()
      case 'commit':
        return this.commit()
      case 'rollback':
        return this.rollback()
      case 'create-table':
        return this.createTable(statement.ifNotExists, statement.def)
      case 'create-index':
        return this.createIndex(statement.ifNotExists, statement.def)
      case 'insert':
        return this.atomic(() => this.insert(statement, params))
      case 'update':
        return this.atomic(() => this.update(statement, params))
      case 'delete':
        return this.atomic(() => this.deleteRows(statement.table, statement.where, params))
      case 'select':
        this.selectRows(statement, params)
        return { changes: 0, lastInsertRowId: this.lastInsertRowId }
    }
  }

  // ───────────────────────── DDL ─────────────────────────

  private pragma(name: string, flag: boolean | null): EngineResult {
    if (name !== 'foreign_keys') {
      throw new SqliteError('sql-unsupported', `不支持的 PRAGMA ${name}（只支持 foreign_keys）`)
    }
    if (flag !== null) {
      this.foreignKeysEnabled = flag
    }
    return { changes: 0, lastInsertRowId: this.lastInsertRowId }
  }

  private createTable(ifNotExists: boolean, def: TableDef): EngineResult {
    if (this.tables.has(def.name)) {
      if (ifNotExists) {
        return { changes: 0, lastInsertRowId: this.lastInsertRowId }
      }
      throw new SqliteError('sql-unsupported', `表 ${def.name} 已存在`)
    }
    this.validateTableDef(def)
    this.tables.set(def.name, { def, rows: new Map(), nextRowId: 1, indexes: new Map() })
    return { changes: 0, lastInsertRowId: this.lastInsertRowId }
  }

  private validateTableDef(def: TableDef): void {
    const names = new Set<string>()
    for (const column of def.columns) {
      if (names.has(column.name)) {
        throw new SqliteError('sql-unsupported', `表 ${def.name} 列名重复：${column.name}`)
      }
      names.add(column.name)
    }
    const requireColumns = (columns: readonly string[], what: string): void => {
      for (const column of columns) {
        if (!names.has(column)) {
          throw new SqliteError('sql-unsupported', `表 ${def.name} 的 ${what} 引用了不存在的列 ${column}`)
        }
      }
    }
    requireColumns(def.primaryKey, '主键')
    for (const unique of def.uniques) {
      requireColumns(unique, 'UNIQUE')
    }
    for (const foreignKey of def.foreignKeys) {
      requireColumns(foreignKey.columns, '外键')
    }
  }

  private createIndex(ifNotExists: boolean, def: IndexDef): EngineResult {
    const table = this.table(def.table)
    if (this.indexDefs.has(def.name)) {
      if (ifNotExists) {
        return { changes: 0, lastInsertRowId: this.lastInsertRowId }
      }
      throw new SqliteError('sql-unsupported', `索引 ${def.name} 已存在`)
    }
    for (const column of def.columns) {
      this.column(table, column)
    }
    const bucket: IndexBucket = new Map()
    for (const [primaryKey, entry] of table.rows) {
      const indexKey = keyOf(entry.values, def.columns)
      const keys = bucket.get(indexKey)
      if (keys === undefined) {
        bucket.set(indexKey, new Set([primaryKey]))
        continue
      }
      if (def.unique) {
        throw new SqliteError('constraint-unique', `建唯一索引 ${def.name} 失败：已有重复键`)
      }
      keys.add(primaryKey)
    }
    this.indexDefs.set(def.name, def)
    table.indexes.set(def.name, bucket)
    return { changes: 0, lastInsertRowId: this.lastInsertRowId }
  }

  // ───────────────────────── 事务 ─────────────────────────

  private begin(): EngineResult {
    if (this.transactionSnapshot !== null) {
      throw new SqliteError('state-transaction', '不支持嵌套事务（真机上的嵌套要用 savepoint，替身不提供半吊子语义）')
    }
    this.transactionSnapshot = this.snapshot()
    this.pendingForeignKeys = []
    return { changes: 0, lastInsertRowId: this.lastInsertRowId }
  }

  private commit(): EngineResult {
    const snapshot = this.transactionSnapshot
    if (snapshot === null) {
      throw new SqliteError('state-transaction', 'COMMIT 没有对应的事务')
    }
    try {
      this.verifyPendingForeignKeys()
    } catch (error) {
      // 延迟外键在提交点才发现违例：整库回滚，绝不「提交一半再报错」。
      this.restore(snapshot)
      this.transactionSnapshot = null
      this.pendingForeignKeys = []
      throw error
    }
    this.transactionSnapshot = null
    this.pendingForeignKeys = []
    return { changes: 0, lastInsertRowId: this.lastInsertRowId }
  }

  private rollback(): EngineResult {
    const snapshot = this.transactionSnapshot
    if (snapshot === null) {
      throw new SqliteError('state-transaction', 'ROLLBACK 没有对应的事务')
    }
    this.restore(snapshot)
    this.transactionSnapshot = null
    this.pendingForeignKeys = []
    return { changes: 0, lastInsertRowId: this.lastInsertRowId }
  }

  private atomic<T>(work: () => T): T {
    const snapshot = this.snapshot()
    try {
      return work()
    } catch (error) {
      // 语句级原子性：真 SQLite 一条语句失败只回滚这条语句（隐式语句事务），已存在的行不变。
      this.restore(snapshot)
      throw error
    }
  }

  private snapshot(): Snapshot {
    const tables = new Map<string, TableSnapshot>()
    for (const [name, state] of this.tables) {
      tables.set(name, {
        def: state.def,
        rows: new Map(state.rows),
        nextRowId: state.nextRowId,
        indexes: copyIndexes(state.indexes),
      })
    }
    return { tables, pending: [...this.pendingForeignKeys] }
  }

  private restore(snapshot: Snapshot): void {
    for (const name of [...this.tables.keys()]) {
      if (!snapshot.tables.has(name)) {
        this.tables.delete(name)
      }
    }
    for (const [name, saved] of snapshot.tables) {
      this.tables.set(name, {
        def: saved.def,
        rows: new Map(saved.rows),
        nextRowId: saved.nextRowId,
        indexes: copyIndexes(saved.indexes),
      })
    }
    this.pendingForeignKeys = [...snapshot.pending]
  }

  // ───────────────────────── DML ─────────────────────────

  private insert(statement: Extract<Statement, { kind: 'insert' }>, params: readonly SqlValue[]): EngineResult {
    const table = this.table(statement.table)
    const provided = new Set<string>()
    const values: Record<string, SqlValue> = {}
    for (const column of table.def.columns) {
      values[column.name] = null
    }
    const columns = statement.columns ?? table.def.columns.map((column) => column.name)
    if (columns.length !== statement.values.length) {
      throw new SqliteError('sql-unsupported', `${statement.table}: 列数(${columns.length})与值数(${statement.values.length})不一致`)
    }
    for (let index = 0; index < columns.length; index += 1) {
      const column = this.column(table, columns[index] ?? '')
      values[column.name] = this.evaluate(statement.values[index] ?? { kind: 'literal', value: null }, {}, params)
      provided.add(column.name)
    }
    for (const column of table.def.columns) {
      if (provided.has(column.name) || column.defaultExpr === null) {
        continue
      }
      values[column.name] = this.evaluate(column.defaultExpr, {}, params)
    }

    const primaryKey = keyOf(values, table.def.primaryKey)
    const existing = table.rows.get(primaryKey)
    if (existing !== undefined) {
      if (statement.or === 'ignore') {
        return { changes: 0, lastInsertRowId: this.lastInsertRowId }
      }
      if (statement.or === 'replace') {
        // REPLACE 的语义是「删掉冲突行再插入」，所以冲突行的子行也要走 ON DELETE 动作。
        this.removeRow(table, primaryKey)
      } else {
        throw new SqliteError('constraint-primary-key', `${statement.table} 主键冲突：${primaryKey}`)
      }
    }

    this.validateRow(table, values, null)
    this.putRow(table, values, null, null)
    this.lastInsertRowId = table.nextRowId - 1
    return { changes: 1, lastInsertRowId: this.lastInsertRowId }
  }

  private update(statement: Extract<Statement, { kind: 'update' }>, params: readonly SqlValue[]): EngineResult {
    const table = this.table(statement.table)
    for (const assignment of statement.assignments) {
      this.column(table, assignment.column)
    }
    const matched = this.matching(table, statement.where, params)
    let changes = 0
    for (const target of matched) {
      const values: Record<string, SqlValue> = { ...target.entry.values }
      for (const assignment of statement.assignments) {
        values[assignment.column] = this.evaluate(assignment.value, target.entry.values, params)
      }
      this.validateRow(table, values, target.key)
      this.putRow(table, values, target.key, target.entry)
      changes += 1
    }
    return { changes, lastInsertRowId: this.lastInsertRowId }
  }

  private deleteRows(tableName: string, where: Expr | null, params: readonly SqlValue[]): EngineResult {
    const table = this.table(tableName)
    const matched = this.matching(table, where, params)
    for (const target of matched) {
      this.removeRow(table, target.key)
    }
    return { changes: matched.length, lastInsertRowId: this.lastInsertRowId }
  }

  /** SELECT 的行结果。执行面（execute）不需要返回值时才调用它，驱动层用它填 all()/get()。 */
  selectRows(statement: EngineSelectStatement, params: readonly SqlValue[]): Record<string, SqlValue>[] {
    const table = this.table(statement.table)
    const columns = statement.columns === '*'
      ? table.def.columns.map((column) => column.name)
      : [...statement.columns]
    for (const column of columns) {
      this.column(table, column)
    }
    for (const term of statement.orderBy) {
      this.column(table, term.column)
    }
    let entries = this.matching(table, statement.where, params).map((target) => target.entry)
    if (statement.orderBy.length > 0) {
      const terms = statement.orderBy
      entries = [...entries].sort((left, right) => {
        for (const term of terms) {
          const order = compareForOrder(left.values[term.column] ?? null, right.values[term.column] ?? null)
          if (order !== 0) {
            return term.descending ? -order : order
          }
        }
        return 0
      })
    }
    if (statement.limit !== null) {
      entries = entries.slice(0, statement.limit)
    }
    return entries.map((entry) => {
      const row: Record<string, SqlValue> = {}
      for (const column of columns) {
        row[column] = entry.values[column] ?? null
      }
      return row
    })
  }

  private matching(table: TableState, where: Expr | null, params: readonly SqlValue[]): { key: string; entry: RowEntry }[] {
    const matched: { key: string; entry: RowEntry }[] = []
    for (const [key, entry] of table.rows) {
      if (where === null || isTruthy(this.evaluate(where, entry.values, params))) {
        matched.push({ key, entry })
      }
    }
    return matched
  }

  // ───────────────────────── 约束 ─────────────────────────

  private validateRow(table: TableState, values: Record<string, SqlValue>, selfKey: string | null): void {
    for (const column of table.def.columns) {
      this.checkColumn(table, column, values)
      for (const check of column.checks) {
        this.checkConstraint(table, check, values)
      }
    }
    for (const check of table.def.checks) {
      this.checkConstraint(table, check, values)
    }
    for (const column of table.def.primaryKey) {
      if ((values[column] ?? null) === null) {
        throw new SqliteError('constraint-not-null', `${table.def.name}.${column} 是主键，不能为空`)
      }
    }
    const primaryKey = keyOf(values, table.def.primaryKey)
    const existing = table.rows.get(primaryKey)
    if (existing !== undefined && selfKey !== primaryKey) {
      throw new SqliteError('constraint-primary-key', `${table.def.name} 主键冲突：${primaryKey}`)
    }
    for (const unique of table.def.uniques) {
      const uniqueKey = keyOf(values, unique)
      for (const [candidateKey, candidate] of table.rows) {
        if (candidateKey === selfKey) {
          continue
        }
        if (keyOf(candidate.values, unique) === uniqueKey) {
          throw new SqliteError('constraint-unique', `${table.def.name}(${unique.join(', ')}) 重复`)
        }
      }
    }
    for (const [indexName, bucket] of table.indexes) {
      const def = this.indexDefs.get(indexName)
      if (def === undefined || !def.unique) {
        continue
      }
      const keys = bucket.get(keyOf(values, def.columns))
      if (keys === undefined) {
        continue
      }
      const conflict = [...keys].some((candidate) => candidate !== selfKey)
      if (conflict) {
        throw new SqliteError('constraint-unique', `唯一索引 ${indexName} 键重复`)
      }
    }
    this.checkForeignKeys(table, values)
  }

  private checkColumn(table: TableState, column: ColumnDef, values: Record<string, SqlValue>): void {
    const value = values[column.name] ?? null
    if (value === null) {
      if (column.notNull) {
        throw new SqliteError('constraint-not-null', `${table.def.name}.${column.name} 不能为空`)
      }
      return
    }
    if (column.type === 'TEXT' && typeof value !== 'string') {
      throw new SqliteError('bind-invalid', `${table.def.name}.${column.name} 声明 TEXT，实际 ${describeValue(value)}`)
    }
    if (column.type === 'INTEGER' && (typeof value !== 'number' || !Number.isInteger(value))) {
      throw new SqliteError('bind-invalid', `${table.def.name}.${column.name} 声明 INTEGER，实际 ${describeValue(value)}`)
    }
    if (column.type === 'REAL' && typeof value !== 'number') {
      throw new SqliteError('bind-invalid', `${table.def.name}.${column.name} 声明 REAL，实际 ${describeValue(value)}`)
    }
    if (column.type === 'BLOB' && !(value instanceof Uint8Array)) {
      throw new SqliteError('bind-invalid', `${table.def.name}.${column.name} 声明 BLOB，实际 ${describeValue(value)}`)
    }
  }

  private checkConstraint(table: TableState, check: CheckConstraint, values: Record<string, SqlValue>): void {
    const outcome = this.evaluate(check.expr, values, [])
    // SQL 语义：CHECK 只在结果为「假」时失败，结果为未知（NULL）视为通过。
    if (outcome === null || isTruthy(outcome)) {
      return
    }
    throw new SqliteError('constraint-check', `${table.def.name} CHECK (${check.source}) 不成立：${describeValue(outcome)}`)
  }

  private checkForeignKeys(table: TableState, values: Record<string, SqlValue>): void {
    if (!this.foreignKeysEnabled) {
      // 真 SQLite 默认不启用外键；`PRAGMA foreign_keys = OFF` 之后确实不再校验。同口径。
      return
    }
    for (const foreignKey of table.def.foreignKeys) {
      const childValues = foreignKey.columns.map((column) => values[column] ?? null)
      if (childValues.every((value) => value === null)) {
        continue
      }
      if (foreignKey.deferred) {
        this.pendingForeignKeys.push({
          table: table.def.name,
          primaryKey: keyOf(values, table.def.primaryKey),
          foreignKey,
        })
        continue
      }
      if (!this.parentExists(foreignKey, childValues)) {
        throw new SqliteError(
          'constraint-foreign-key',
          `${table.def.name}(${foreignKey.columns.join(', ')}) 引用了不存在的 ${foreignKey.parentTable} 行：${childValues.map(describeValue).join(', ')}`,
        )
      }
    }
  }

  private parentExists(foreignKey: ForeignKeyDef, childValues: readonly SqlValue[]): boolean {
    const parent = this.tables.get(foreignKey.parentTable)
    if (parent === undefined) {
      throw new SqliteError('sql-unsupported', `外键引用了不存在的表 ${foreignKey.parentTable}`)
    }
    for (const entry of parent.rows.values()) {
      const matches = foreignKey.parentColumns.every((column, index) =>
        equals(entry.values[column] ?? null, childValues[index] ?? null))
      if (matches) {
        return true
      }
    }
    return false
  }

  private verifyPendingForeignKeys(): void {
    if (!this.foreignKeysEnabled) {
      this.pendingForeignKeys = []
      return
    }
    for (const pending of this.pendingForeignKeys) {
      const table = this.tables.get(pending.table)
      if (table === undefined) {
        continue
      }
      const entry = table.rows.get(pending.primaryKey)
      if (entry === undefined) {
        // 本事务里又把这行删了：没有对象可校验（真 SQLite 也不会为不存在的行报外键错）。
        continue
      }
      const childValues = pending.foreignKey.columns.map((column) => entry.values[column] ?? null)
      if (childValues.every((value) => value === null)) {
        continue
      }
      if (!this.parentExists(pending.foreignKey, childValues)) {
        throw new SqliteError(
          'constraint-foreign-key',
          `提交时外键校验失败：${pending.table}(${pending.foreignKey.columns.join(', ')}) → ${pending.foreignKey.parentTable} 悬空引用 ${childValues.map(describeValue).join(', ')}`,
        )
      }
    }
  }

  // ───────────────────────── 行与索引 ─────────────────────────

  private putRow(table: TableState, values: Record<string, SqlValue>, previousKey: string | null, previous: RowEntry | null): string {
    const key = keyOf(values, table.def.primaryKey)
    if (previous !== null && previousKey !== null) {
      this.dropIndexEntries(table, previousKey, previous.values)
      if (previousKey !== key) {
        table.rows.delete(previousKey)
      }
    }
    const rowId = previous === null ? this.nextRowId(table) : previous.rowId
    table.rows.set(key, { rowId, values })
    this.addIndexEntries(table, key, values)
    return key
  }

  private nextRowId(table: TableState): number {
    const rowId = table.nextRowId
    table.nextRowId += 1
    return rowId
  }

  private removeRow(table: TableState, primaryKey: string): void {
    const entry = table.rows.get(primaryKey)
    if (entry === undefined) {
      return
    }
    this.applyOnDeleteActions(table, entry.values)
    this.dropIndexEntries(table, primaryKey, entry.values)
    table.rows.delete(primaryKey)
  }

  private applyOnDeleteActions(parent: TableState, parentValues: Row): void {
    if (!this.foreignKeysEnabled) {
      // 真 SQLite 的口径：外键没开时删父行**不触发**任何 ON DELETE 动作，子行原样留着。
      // 替身以前不管开关都级联 —— 于是「覆盖写靠级联清子行」这种只在真机上错的写法，
      // 在内存替身上永远是绿的（真机首条消息 UNIQUE(session_id, ordinal) 就是这么漏过去的）。
      return
    }
    const childTables = [...this.tables.values()]
    for (const childTable of childTables) {
      for (const foreignKey of childTable.def.foreignKeys) {
        if (foreignKey.parentTable !== parent.def.name) {
          continue
        }
        const victims: string[] = []
        for (const [childKey, childEntry] of childTable.rows) {
          const matches = foreignKey.columns.every((column, index) =>
            equals(childEntry.values[column] ?? null, parentValues[foreignKey.parentColumns[index]] ?? null))
          if (matches) {
            victims.push(childKey)
          }
        }
        for (const victim of victims) {
          if (foreignKey.onDelete === 'cascade') {
            this.removeRow(childTable, victim)
            continue
          }
          if (foreignKey.onDelete === 'set-null') {
            this.setColumnsNull(childTable, victim, foreignKey.columns)
            continue
          }
          throw new SqliteError(
            'constraint-foreign-key',
            `不能删除 ${parent.def.name} 行：仍被 ${childTable.def.name}(${foreignKey.columns.join(', ')}) 引用（ON DELETE RESTRICT）`,
          )
        }
      }
    }
  }

  private setColumnsNull(table: TableState, primaryKey: string, columns: readonly string[]): void {
    const entry = table.rows.get(primaryKey)
    if (entry === undefined) {
      return
    }
    const values: Record<string, SqlValue> = { ...entry.values }
    for (const column of columns) {
      values[column] = null
    }
    this.validateRow(table, values, primaryKey)
    this.putRow(table, values, primaryKey, entry)
  }

  private addIndexEntries(table: TableState, primaryKey: string, values: Row): void {
    for (const [indexName, bucket] of table.indexes) {
      const def = this.indexDefs.get(indexName)
      if (def === undefined) {
        continue
      }
      const indexKey = keyOf(values, def.columns)
      const keys = bucket.get(indexKey)
      if (keys === undefined) {
        bucket.set(indexKey, new Set([primaryKey]))
        continue
      }
      keys.add(primaryKey)
    }
  }

  private dropIndexEntries(table: TableState, primaryKey: string, values: Row): void {
    for (const [indexName, bucket] of table.indexes) {
      const def = this.indexDefs.get(indexName)
      if (def === undefined) {
        continue
      }
      const indexKey = keyOf(values, def.columns)
      const keys = bucket.get(indexKey)
      if (keys === undefined) {
        continue
      }
      keys.delete(primaryKey)
      if (keys.size === 0) {
        bucket.delete(indexKey)
      }
    }
  }

  // ───────────────────────── 表达式求值 ─────────────────────────

  private evaluate(expr: Expr, row: Row, params: readonly SqlValue[]): SqlValue {
    switch (expr.kind) {
      case 'literal':
        return expr.value
      case 'column': {
        if (!Object.hasOwn(row, expr.name)) {
          throw new SqliteError('sql-unsupported', `未知列 ${expr.name}`)
        }
        return row[expr.name] ?? null
      }
      case 'param': {
        const value = params[expr.index]
        if (value === undefined) {
          throw new SqliteError('bind-invalid', `缺少第 ${expr.index + 1} 个绑定参数`)
        }
        return value
      }
      case 'and': {
        let sawNull = false
        for (const operand of expr.operands) {
          const value = this.evaluate(operand, row, params)
          if (value === null) {
            sawNull = true
            continue
          }
          if (!isTruthy(value)) {
            return 0
          }
        }
        return sawNull ? null : 1
      }
      case 'or': {
        let sawNull = false
        for (const operand of expr.operands) {
          const value = this.evaluate(operand, row, params)
          if (value === null) {
            sawNull = true
            continue
          }
          if (isTruthy(value)) {
            return 1
          }
        }
        return sawNull ? null : 0
      }
      case 'not': {
        const value = this.evaluate(expr.operand, row, params)
        if (value === null) {
          return null
        }
        return isTruthy(value) ? 0 : 1
      }
      case 'compare': {
        const left = this.evaluate(expr.left, row, params)
        const right = this.evaluate(expr.right, row, params)
        if (left === null || right === null) {
          return null
        }
        const order = compare(left, right)
        if (expr.op === '=') {
          return order === 0 ? 1 : 0
        }
        if (expr.op === '!=') {
          return order === 0 ? 0 : 1
        }
        if (expr.op === '<') {
          return order < 0 ? 1 : 0
        }
        if (expr.op === '<=') {
          return order <= 0 ? 1 : 0
        }
        if (expr.op === '>') {
          return order > 0 ? 1 : 0
        }
        return order >= 0 ? 1 : 0
      }
      case 'is': {
        const value = this.evaluate(expr.operand, row, params)
        const same = value === null && expr.value === null
          ? true
          : equals(value, expr.value)
        const truthy = same ? 1 : 0
        if (!expr.negated) {
          return truthy
        }
        return truthy === 1 ? 0 : 1
      }
      case 'in': {
        const value = this.evaluate(expr.operand, row, params)
        if (value === null) {
          return null
        }
        let sawNull = false
        let found = false
        for (const item of expr.list) {
          const candidate = this.evaluate(item, row, params)
          if (candidate === null) {
            sawNull = true
            continue
          }
          if (equals(value, candidate)) {
            found = true
            break
          }
        }
        if (found) {
          return expr.negated ? 0 : 1
        }
        if (sawNull) {
          return null
        }
        return expr.negated ? 1 : 0
      }
      case 'call':
        return this.call(expr.name, expr.args, row, params)
    }
  }

  private call(name: string, args: readonly Expr[], row: Row, params: readonly SqlValue[]): SqlValue {
    const values = args.map((arg) => this.evaluate(arg, row, params))
    const requireArgs = (count: number): void => {
      if (values.length !== count) {
        throw new SqliteError('sql-unsupported', `${name}() 需要 ${count} 个参数，实际 ${values.length}`)
      }
    }
    if (name === 'length') {
      requireArgs(1)
      const value = values[0] ?? null
      if (value === null) {
        return null
      }
      if (typeof value === 'string') {
        return [...value].length
      }
      if (value instanceof Uint8Array) {
        return value.byteLength
      }
      throw new SqliteError('sql-unsupported', `length() 只支持 text / blob，实际 ${describeValue(value)}`)
    }
    if (name === 'typeof') {
      requireArgs(1)
      const value = values[0] ?? null
      if (value === null) {
        return 'null'
      }
      if (typeof value === 'number') {
        return Number.isInteger(value) ? 'integer' : 'real'
      }
      if (typeof value === 'string') {
        return 'text'
      }
      return 'blob'
    }
    if (name === 'coalesce' || name === 'ifnull') {
      if (values.length === 0) {
        throw new SqliteError('sql-unsupported', `${name}() 至少需要 1 个参数`)
      }
      for (const value of values) {
        if (value !== null) {
          return value
        }
      }
      return null
    }
    if (name === 'abs') {
      requireArgs(1)
      const value = values[0] ?? null
      if (value === null) {
        return null
      }
      if (typeof value !== 'number') {
        throw new SqliteError('sql-unsupported', `abs() 只支持数字，实际 ${describeValue(value)}`)
      }
      return Math.abs(value)
    }
    if (name === 'lower' || name === 'upper') {
      requireArgs(1)
      const value = values[0] ?? null
      if (value === null) {
        return null
      }
      if (typeof value !== 'string') {
        throw new SqliteError('sql-unsupported', `${name}() 只支持 text，实际 ${describeValue(value)}`)
      }
      return name === 'lower' ? value.toLowerCase() : value.toUpperCase()
    }
    throw new SqliteError('sql-unsupported', `不支持的函数 ${name}`)
  }

  // ───────────────────────── 工具 ─────────────────────────

  private table(name: string): TableState {
    const table = this.tables.get(name)
    if (table === undefined) {
      throw new SqliteError('sql-unsupported', `表不存在：${name}`)
    }
    return table
  }

  private column(table: TableState, name: string): ColumnDef {
    const column = table.def.columns.find((candidate) => candidate.name === name)
    if (column === undefined) {
      throw new SqliteError('sql-unsupported', `${table.def.name} 没有列 ${name}`)
    }
    return column
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new SqliteError('driver-closed', '连接已关闭')
    }
  }
}

const copyIndexes = (source: ReadonlyMap<string, IndexBucket>): Map<string, IndexBucket> => {
  const copy = new Map<string, IndexBucket>()
  for (const [name, bucket] of source) {
    const next: IndexBucket = new Map()
    for (const [key, keys] of bucket) {
      next.set(key, new Set(keys))
    }
    copy.set(name, next)
  }
  return copy
}

const compareForOrder = (left: SqlValue, right: SqlValue): number => {
  // SQLite 的 ASC 把 NULL 排在最前（BINARY collation 下字符串按码元比较），这里同口径。
  if (left === null && right === null) {
    return 0
  }
  if (left === null) {
    return -1
  }
  if (right === null) {
    return 1
  }
  return compare(left, right)
}
