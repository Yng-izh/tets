/**
 * S01：**真正的**旧 WebView IDB 探测桥 + 迁移完成标记（Expo 壳侧适配器）。
 *
 * 与 `legacyIdbProbe.ts` 的分工：那个文件是**端口与判定**（探测结论怎么翻译成 ok / not-found /
 * capability-blocked / probe-failed），本文件是**通道与证据**（真的去旧 origin 里把库列出来、
 * 带版本只读打开、读计数；以及「这台机器已经迁过」这件事怎么被可靠记住）。
 *
 * 四条硬口径（每条都对应一次真实的「旧数据凭空消失」）：
 *
 *   1. **只允许「列库 + 带版本只读打开」**。`indexedDB.open(name)` 在库不存在时会**新建一个空库** ——
 *      那正好把「旧数据不见了」伪装成「旧数据是空的」。所以页面脚本先查 `indexedDB.databases()`
 *      （列库），命中之后用**清单里读到的版本号**去 `open(name, version)`。版本号相等 ⇒ 不触发
 *      upgrade ⇒ 不建 store、不写 meta；版本号不等 ⇒ 浏览器抛错（而不是给我们升/降级）。
 *      万一仍然走进 `onupgradeneeded`（= 库其实不存在），脚本当场 abort，绝不让它把空库建出来。
 *      {@link assertProbeScriptContract} 是这条口径的**结构负控**：脚本里任何一处 `.open(`
 *      只要参数少于两个（= 没带版本号）就判定违约，不允许注入。
 *   2. **原 origin、同一数据存储上下文**。IDB 按 origin 分账，`baseUrl` 换成别的 origin 读到的是
 *      另一个（空的）库。所以 origin 由 {@link LEGACY_IDB_ORIGIN} 固定、由 WebView host 的
 *      `source.baseUrl` 落实 —— 页面脚本里不出现任何绝对地址，换 origin 一定是改这个常量。
 *   3. **完整读取范围只枚举与计数**：会话 / 消息 / 附件 / 设置 / 草稿 / 删除墓碑六类都进
 *      {@link LEGACY_PROBE_SCOPE}；探测阶段只报「每个 store 有几条」，不把正文搬出来（按需读取）。
 *      缺的 store 如实报缺（v12 设备本来就没有 `attachments` / `sessionMemory`，那不是错）。
 *   4. **迁移完成标记独立于探测**：{@link createLegacyMigrationMarkerStore} 把「已迁移」写成一条
 *      带版本、带目标 schema 版本、带尝试 id 的提交记录。已完成的用户开机时读这条标记就够，
 *      **不再依赖**去旧 WebView 里探一次（WebView 通道在覆盖安装后并不是永远可用）。
 *      标记坏了 / 读不出来 ⇒ 不认（既不当已迁移，也不覆盖那条坏记录），退回真实探测。
 *
 * 本文件零平台依赖：WebView 的宿主能力（加载页面、收发消息、超时）由构造参数注入，
 * 页面脚本是**字符串**（不在本进程执行）。因此 Node 单测可以：① 用 fake-indexeddb 顶替
 * `globalThis.indexedDB` 后**真的执行**这段脚本；② 用替身 host 驱动整条通道。
 */

// ───────────────────────── 旧库身份（抄自 db.ts / W11-02 提取器，逐条带出处） ─────────────────────────

/** 旧库名。出处 `src/services/chat/db.ts:100` / 基础设施 `CHAT_DB_NAME`（`'chat-demo'`）。 */
export const LEGACY_IDB_DB_NAME = 'chat-demo'

/**
 * 旧壳的 origin。
 *
 * IDB 按 origin 分账：WebView 必须用旧壳当年那个 origin 打开页面，否则读到的是另一个（空的）库。
 * 旧壳是 Capacitor 8 打包的本地页面，Android 的默认 scheme 是 `https://localhost`
 * （见仓库根 `capacitor.config.ts`）；iOS 缺省 `capacitor://localhost`。
 * 这里给 Android 口径的缺省值 + 逐个登记备选，host 侧按平台选一个传进 `baseUrl`。
 */
export const LEGACY_IDB_ORIGIN = 'https://localhost'
export const LEGACY_IDB_ORIGIN_ALTERNATIVES: readonly string[] = Object.freeze([
  'https://localhost',
  'capacitor://localhost',
  'http://localhost',
])

/** 页面 → 壳侧的唯一消息种类。对不上就是「加载的脚本不是这一版」，不许猜着解析。 */
export const LEGACY_PROBE_MESSAGE_KIND = 'jingluo-legacy-idb-probe'

/**
 * 探测**完整读取范围**：六类用户数据各对应哪些旧 store。
 *
 * 出处（`src/services/chat/db.ts` 的建库语句 + `protection/tombstoneStore.ts:38`）：
 *   · 会话 `sessions`；消息是会话文档里的 `messages[]`（所以「消息计数」要游标过一遍会话）；
 *   · 附件 `files`（原件在 `blob` 字段）/ v13+ 的 `attachments` / `attachmentTexts`；
 *   · 设置与用户素材共用 `appAssets`（键值 store，设置项按 key 存）；
 *   · 草稿 = 导入暂存区 `sessionsStaging` / `filesStaging`（用户写了没发出去的内容落在这一对里）；
 *   · 删除墓碑 `tombstones`。
 *
 * `required: true` 只标 v12 就有的三张业务表（`db.ts` 的 `LEGACY_DATA_STORES` 口径，外加
 * 设置所在的 `appAssets`）：v12 设备上本来没有别的表，把可选层写成必选等于把每台 v12 设备
 * 判成「没读完」。
 */
export type LegacyProbeScopeEntry = {
  readonly category: 'sessions' | 'messages' | 'attachments' | 'settings' | 'drafts' | 'deletion-tombstones'
  readonly stores: readonly string[]
  readonly required: boolean
}

export const LEGACY_PROBE_SCOPE: readonly LegacyProbeScopeEntry[] = Object.freeze([
  { category: 'sessions', stores: Object.freeze(['sessions']), required: true },
  { category: 'messages', stores: Object.freeze(['sessions']), required: true },
  { category: 'attachments', stores: Object.freeze(['files', 'attachments', 'attachmentTexts']), required: true },
  { category: 'settings', stores: Object.freeze(['appAssets']), required: true },
  { category: 'drafts', stores: Object.freeze(['sessionsStaging', 'filesStaging']), required: false },
  { category: 'deletion-tombstones', stores: Object.freeze(['tombstones']), required: false },
])

/** 算「业务记录总数」的三张表（与 `db.ts` 的 `LEGACY_DATA_STORES` 同口径：staging 是中间态、素材不是创作）。 */
export const LEGACY_PROBE_BUSINESS_STORES: readonly string[] = Object.freeze(['sessions', 'sessionSummaries', 'files'])

/** 所有可能出现的 store（各范围条目 + 业务表去重排序）。 */
export const LEGACY_PROBE_KNOWN_STORES: readonly string[] = Object.freeze([
  ...new Set([...LEGACY_PROBE_SCOPE.flatMap((entry) => [...entry.stores]), ...LEGACY_PROBE_BUSINESS_STORES]),
].sort())

// ───────────────────────── 页面脚本（在本进程只当字符串） ─────────────────────────

export type LegacyProbeScriptOptions = {
  readonly dbName?: string
  readonly messageKind?: string
}

/**
 * 造注入到旧 origin 页面里的探测脚本。
 *
 * 返回一个 **IIFE**，执行结果是一个 `Promise`（`ok` / `not-found` / `unreadable` /
 * `version-unknown` / `probe-failed`）。写法上刻意不用可选链与 `??`（旧 WebView 内核版本参差），
 * 并且全篇只有一处 `open(` —— 就是带版本号的那一处。
 */
export const buildLegacyProbeScript = (options: LegacyProbeScriptOptions = {}): string => {
  const dbName = JSON.stringify(options.dbName ?? LEGACY_IDB_DB_NAME)
  const kind = JSON.stringify(options.messageKind ?? LEGACY_PROBE_MESSAGE_KIND)
  const scope = JSON.stringify(
    LEGACY_PROBE_SCOPE.map((entry) => ({ category: entry.category, stores: entry.stores, required: entry.required })),
  )
  const business = JSON.stringify([...LEGACY_PROBE_BUSINESS_STORES])
  return `(function () {
  'use strict'
  var DB_NAME = ${dbName};
  var KIND = ${kind};
  var SCOPE = ${scope};
  var BUSINESS = ${business};
  function bad(status, reason) { return { kind: KIND, status: status, reason: reason }; }
  function done(status, version, recordCount, stores, counts, scopeCounts) {
    return {
      kind: KIND, status: status, version: version, recordCount: recordCount,
      stores: stores, counts: counts, scope: scopeCounts, reason: ''
    };
  }
  function countStore(db, store) {
    return new Promise(function (resolve, reject) {
      var seen = -1;
      try {
        var tx = db.transaction(store, 'readonly');
        var request = tx.objectStore(store).count();
        request.onsuccess = function () { seen = request.result; };
        request.onerror = function () { reject(request.error || new Error('count-failed:' + store)); };
        tx.oncomplete = function () { resolve(seen); };
        tx.onabort = function () { reject(tx.error || new Error('count-aborted:' + store)); };
      } catch (error) { reject(error); }
    });
  }
  function countMessages(db) {
    return new Promise(function (resolve, reject) {
      var total = 0;
      try {
        var tx = db.transaction('sessions', 'readonly');
        var request = tx.objectStore('sessions').openCursor();
        request.onsuccess = function () {
          var cursor = request.result;
          if (!cursor) { return; }
          var row = cursor.value || {};
          var messages = row.messages;
          if (messages && typeof messages.length === 'number') { total += messages.length; }
          cursor.continue();
        };
        request.onerror = function () { reject(request.error || new Error('cursor-failed:sessions')); };
        tx.oncomplete = function () { resolve(total); };
        tx.onabort = function () { reject(tx.error || new Error('cursor-aborted:sessions')); };
      } catch (error) { reject(error); }
    });
  }
  function openWithVersion(factory, name, version) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var request = factory.open(name, version);
      request.onupgradeneeded = function () {
        try { if (request.transaction) { request.transaction.abort(); } } catch (error) {}
      };
      request.onblocked = function () {
        if (settled) { return; }
        settled = true;
        reject(new Error('open-blocked'));
      };
      request.onerror = function () {
        if (settled) { return; }
        settled = true;
        reject(request.error || new Error('open-failed'));
      };
      request.onsuccess = function () {
        if (settled) { return; }
        settled = true;
        var db = request.result;
        if (db.version !== version) {
          try { db.close(); } catch (error) {}
          reject(new Error('open-version-mismatch'));
          return;
        }
        resolve(db);
      };
    });
  }
  return (function () {
    try {
      var factory = globalThis.indexedDB;
      if (!factory || typeof factory.databases !== 'function') {
        return Promise.resolve(bad('unreadable', 'no-databases-api'));
      }
      return factory.databases().then(function (listed) {
        var match = null;
        for (var index = 0; index < listed.length; index += 1) {
          var entry = listed[index];
          if (entry && entry.name === DB_NAME) { match = entry; break; }
        }
        if (match === null) { return bad('not-found', 'absent-from-databases-listing'); }
        var version = match.version;
        if (typeof version !== 'number' || version < 1) {
          return bad('version-unknown', 'listing-without-version');
        }
        return openWithVersion(factory, DB_NAME, version).then(function (db) {
          var stores = Array.prototype.slice.call(db.objectStoreNames);
          var counts = {};
          var chain = Promise.resolve();
          stores.forEach(function (store) {
            chain = chain.then(function () {
              return countStore(db, store).then(function (n) { counts[store] = n; });
            });
          });
          return chain.then(function () {
            var recordCount = 0;
            BUSINESS.forEach(function (store) {
              if (typeof counts[store] === 'number') { recordCount += counts[store]; }
            });
            var scopeCounts = {};
            SCOPE.forEach(function (entry) {
              var sum = 0;
              var present = false;
              entry.stores.forEach(function (store) {
                if (typeof counts[store] === 'number') { sum += counts[store]; present = true; }
              });
              scopeCounts[entry.category] = present ? sum : null;
            });
            return countMessages(db).then(
              function (n) { return n; },
              function () { return null; }
            ).then(function (messages) {
              if (typeof scopeCounts.messages === 'number') { scopeCounts.messages = messages; }
              try { db.close(); } catch (error) {}
              return done('ok', db.version, recordCount, stores, counts, scopeCounts);
            });
          });
        }, function (error) {
          return bad(
            'unreadable',
            'open-failed:' + String(error && error.message ? error.message : error)
          );
        });
      }, function (error) {
        return bad(
          'unreadable',
          'databases-listing-failed:' + String(error && error.message ? error.message : error)
        );
      });
    } catch (error) {
      return Promise.resolve(
        bad('probe-failed', 'script-threw:' + String(error && error.message ? error.message : error))
      );
    }
  })();
})()`
}

/**
 * 探测脚本的**结构负控**：只允许「列库 + 带版本只读打开」。
 *
 * 判据（任一命中即违约）：
 *   ① 脚本里出现 `.open(` 但参数少于两个 ⇒ 那是会建空库的 open；
 *   ② 出现 `createObjectStore` / `deleteObjectStore` / `readwrite` ⇒ 那是改结构或写库；
 *   ③ 没有 `databases(` ⇒ 没有列库这一步，无法区分「没有」和「看不到」。
 *
 * 为什么必须是可执行的结构检查而不是注释里的约定：注入脚本是字符串，类型系统管不到它；
 * 真正的负控只能落在「注入前扫一遍」这一步。
 */
export const assertProbeScriptContract = (script: string): readonly string[] => {
  const violations: string[] = []
  if (typeof script !== 'string' || script.trim() === '') {
    return ['脚本为空']
  }
  if (!script.includes('databases(')) {
    violations.push('缺 databases()：没有列库这一步')
  }
  if (/createObjectStore|deleteObjectStore/.test(script)) {
    violations.push('出现 createObjectStore / deleteObjectStore：探测不许改结构')
  }
  if (/readwrite/.test(script)) {
    violations.push('出现 readwrite 事务：探测只允许 readonly')
  }
  for (const call of script.matchAll(/\.open\s*\(([^)]*)\)/g)) {
    const args = (call[1] ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '')
    if (args.length < 2) {
      violations.push(`.open(${call[1] ?? ''}) 没有带版本号：库不存在时会建出空库`)
    }
  }
  return violations
}

// ───────────────────────── 通道（WebView host 注入） ─────────────────────────

/**
 * WebView 宿主能力。**只认这一件事**：在旧 origin 里执行一段脚本，把结果交回来（超时由 host 负责）。
 *
 * 生产实现（壳侧，`react-native-webview` 已在 apps/mobile 依赖里）：
 *   `<WebView source={{ html, baseUrl: LEGACY_IDB_ORIGIN }} onMessage={...} onError={...} />`，
 *   把 {@link buildLegacyProbeScript} 的产物经 `injectedJavaScript` 注入，`nativeEvent.data`
 *   交回一个 JSON 字符串。**baseUrl 必须是旧 origin**，否则 IDB 分账会读到另一个空库。
 */
export type WebViewLegacyIdbHost = {
  readonly runProbe: (input: {
    readonly script: string
    readonly dbName: string
    readonly origin: string
    readonly timeoutMs: number
  }) => Promise<unknown>
}

export type LegacyProbeChannelOptions = {
  readonly dbName?: string
  readonly origin?: string
  readonly timeoutMs?: number
}

/** 探测超时缺省 15s：旧 WebView 冷启动 + 大库计数，太快会把「慢」误报成「失败」。 */
export const LEGACY_PROBE_DEFAULT_TIMEOUT_MS = 15_000

export type LegacyProbeRequestLike = {
  readonly op: string
  readonly dbName?: string
}

/** 把一个 WebView host 包成探测通道（端口只认 `request`）。 */
export const createWebViewLegacyIdbProbeChannel = (
  host: WebViewLegacyIdbHost,
  options: LegacyProbeChannelOptions = {},
): { readonly request: (request: LegacyProbeRequestLike) => Promise<unknown> } => ({
  request: async (request) => {
    const dbName = request.dbName ?? options.dbName ?? LEGACY_IDB_DB_NAME
    const script = buildLegacyProbeScript({ dbName })
    const violations = assertProbeScriptContract(script)
    if (violations.length > 0) {
      // 自己造出来的脚本违约是**实现缺陷**，不许注进用户设备：当场失败（上层翻成 probe-failed）。
      throw new Error(`legacy-probe-script-contract:${violations.join('；')}`)
    }
    const raw = await host.runProbe({
      script,
      dbName,
      origin: options.origin ?? LEGACY_IDB_ORIGIN,
      timeoutMs: options.timeoutMs ?? LEGACY_PROBE_DEFAULT_TIMEOUT_MS,
    })
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as unknown
      } catch (error) {
        throw new Error(`legacy-probe-reply-not-json:${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return raw
  },
})

/** 探测桥注册点（与 `bootPorts.ts` 的 `LEGACY_PROBE_BRIDGE_GLOBAL` 同一字符串）。 */
export const LEGACY_PROBE_BRIDGE_GLOBAL_KEY = '__jingluoLegacyIdbProbeBridge'

/**
 * 把真实通道挂到全局注册点：`bootPorts.resolveLegacyProbeBridge()` 会原样交给装配层。
 * 返回「卸下」函数（页面卸载 / 热重载时清干净，避免把旧 host 留在全局）。
 */
export const installLegacyProbeBridge = (
  host: WebViewLegacyIdbHost,
  options: LegacyProbeChannelOptions & { readonly globalObject?: Record<string, unknown> } = {},
): (() => void) => {
  const globalObject = options.globalObject ?? (globalThis as unknown as Record<string, unknown>)
  const channel = createWebViewLegacyIdbProbeChannel(host, options)
  const previous = globalObject[LEGACY_PROBE_BRIDGE_GLOBAL_KEY]
  globalObject[LEGACY_PROBE_BRIDGE_GLOBAL_KEY] = channel
  return () => {
    if (previous === undefined) {
      delete globalObject[LEGACY_PROBE_BRIDGE_GLOBAL_KEY]
    } else {
      globalObject[LEGACY_PROBE_BRIDGE_GLOBAL_KEY] = previous
    }
  }
}

// ───────────────────────── 迁移完成标记 ─────────────────────────

/** 标记记录的 schema 标识（写进 JSON，防「把别的东西当标记用」）。 */
export const LEGACY_MIGRATION_MARKER_SCHEMA = 'jingluo.legacy-migration.marker' as const
/** 当前标记格式版本。**只增不改**：字段语义变了就 bump，旧版本按登记表继续读。 */
export const LEGACY_MIGRATION_MARKER_VERSION = 1
export const LEGACY_MIGRATION_MARKER_VERSIONS: readonly number[] = Object.freeze([1])
/**
 * 本仓库当前的迁移目标 schema 版本（`packages/infrastructure/src/migration/boot/types.ts` 的
 * `TARGET_SCHEMA_VERSION`）。
 *
 * 为什么不 import 它：apps/mobile 的类型 program 只登记了真正用到的
 * `@jingluo/infrastructure/*` 子路径（见 `apps/mobile/tsconfig.json` 的 paths），
 * `migration` 那条没有登记；加一条映射要改别人的文件。所以此处逐字复制，
 * `tests/unit/s01-*.test.mjs` 现场 import 那份常量与本常量**逐字比对**，改一处漏另一处会当场变红。
 */
export const LEGACY_MIGRATION_TARGET_SCHEMA_VERSION = 15
/** 迁移引擎版本（与 `MIGRATION_ENGINE_VERSION` 同口径：引擎语义变了 +1，旧标记随之作废）。 */
export const LEGACY_MIGRATION_ENGINE_VERSION = 1
/** 存储键（SecureStore / 文件 / 键值存储都按它取）。 */
export const LEGACY_MIGRATION_MARKER_KEY = 'jingluo.legacy-migration.marker.v1'

/** 一条「已迁移」标记。字段全部来自真实迁移的回执，不是「大概迁过」。 */
export type LegacyMigrationMarker = {
  readonly schema: typeof LEGACY_MIGRATION_MARKER_SCHEMA
  readonly markerVersion: number
  readonly engineVersion: number
  /** 源 schema 版本（v12–v15）。 */
  readonly sourceVersion: number
  /** 迁移落地的目标 schema 版本（必须 ≥ 本仓库当前目标）。 */
  readonly targetSchemaVersion: number
  /** 提交时刻（ms since epoch，注入时钟）。 */
  readonly completedAt: number
  /** 迁移尝试 id（与 journal 的 attemptId 对得上 ⇒ 可以被复核）。 */
  readonly attemptId: string
  /** 只有真正提交过才允许写这条标记；写死成字面量，让「半迁移即标完成」写不出来。 */
  readonly state: 'committed'
  /** 校验已通过（DS02：没有验证通过的操作前快照不得标完成）。 */
  readonly verified: true
}

export type LegacyMigrationMarkerStatus = 'migrated' | 'absent' | 'invalid' | 'read-failed'

export type LegacyMigrationMarkerRead = {
  readonly status: LegacyMigrationMarkerStatus
  readonly marker?: LegacyMigrationMarker
  /** 一句话原因（进日志；不含用户内容）。 */
  readonly detail: string
}

const isRecordOf = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isSafeCountOf = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/**
 * 解析 + 校验一条标记。**每一步都拒，不做字段补齐**：
 *   · 缺 `markerVersion` ⇒ invalid（不是「按 1 处理」）；
 *   · 未登记版本 ⇒ invalid（不猜）；
 *   · `state` 不是 `committed` 或 `verified` 不是 `true` ⇒ invalid（半迁移不许当完成）；
 *   · `targetSchemaVersion` 低于当前目标 ⇒ invalid（迁到 v14 的库不能当作「已迁到 v15」）；
 *   · `sourceVersion` 不是正的整数 ⇒ invalid（不知道从哪个版本迁来的标记不可信）。
 */
export const parseLegacyMigrationMarker = (raw: unknown): LegacyMigrationMarkerRead => {
  if (!isRecordOf(raw)) {
    return { status: 'invalid', detail: '标记不是对象' }
  }
  if (raw['schema'] !== LEGACY_MIGRATION_MARKER_SCHEMA) {
    return { status: 'invalid', detail: `标记 schema 不是 ${LEGACY_MIGRATION_MARKER_SCHEMA}` }
  }
  const markerVersion = raw['markerVersion']
  if (!isSafeCountOf(markerVersion) || !LEGACY_MIGRATION_MARKER_VERSIONS.includes(markerVersion)) {
    return { status: 'invalid', detail: `未登记的标记版本 ${String(markerVersion)}` }
  }
  if (!isSafeCountOf(raw['engineVersion'])) {
    return { status: 'invalid', detail: `标记 engineVersion 不合法：${String(raw['engineVersion'])}` }
  }
  if (raw['state'] !== 'committed') {
    return { status: 'invalid', detail: `标记 state 不是 committed：${String(raw['state'])}` }
  }
  if (raw['verified'] !== true) {
    return { status: 'invalid', detail: '标记没有「校验通过」证据：不许当已完成' }
  }
  const sourceVersion = raw['sourceVersion']
  if (!isSafeCountOf(sourceVersion) || sourceVersion < 12) {
    return { status: 'invalid', detail: `标记 sourceVersion 不合法：${String(sourceVersion)}` }
  }
  const targetSchemaVersion = raw['targetSchemaVersion']
  if (!isSafeCountOf(targetSchemaVersion)) {
    return { status: 'invalid', detail: `标记 targetSchemaVersion 不合法：${String(targetSchemaVersion)}` }
  }
  if (targetSchemaVersion < LEGACY_MIGRATION_TARGET_SCHEMA_VERSION) {
    return {
      status: 'invalid',
      detail:
        `标记只迁到 v${targetSchemaVersion}，低于当前目标 v${LEGACY_MIGRATION_TARGET_SCHEMA_VERSION}：` +
        '不能当成「已经迁到当前结构」',
    }
  }
  if (!isSafeCountOf(raw['completedAt'])) {
    return { status: 'invalid', detail: `标记 completedAt 不合法：${String(raw['completedAt'])}` }
  }
  const attemptId = raw['attemptId']
  if (typeof attemptId !== 'string' || attemptId === '') {
    return { status: 'invalid', detail: '标记缺 attemptId：无法与 journal 复核' }
  }
  return {
    status: 'migrated',
    detail: `已迁移：v${sourceVersion} → v${targetSchemaVersion}（${attemptId}）`,
    marker: {
      schema: LEGACY_MIGRATION_MARKER_SCHEMA,
      markerVersion,
      engineVersion: raw['engineVersion'],
      sourceVersion,
      targetSchemaVersion,
      completedAt: raw['completedAt'],
      attemptId,
      state: 'committed',
      verified: true,
    },
  }
}

/** 标记存储（生产 = SecureStore 键值口 / 文件；单测 = 内存）。 */
export type LegacyMigrationMarkerPorts = {
  readonly read: () => Promise<string | null>
  readonly write: (value: string) => Promise<void>
  readonly remove?: () => Promise<void>
  readonly now: () => number
}

export type LegacyMigrationMarkerCommitInput = {
  readonly sourceVersion: number
  readonly targetSchemaVersion: number
  readonly attemptId: string
}

export type LegacyMigrationMarkerStore = {
  /** 只读加载。空 ⇒ absent；坏 ⇒ invalid；读不出来 ⇒ read-failed。**绝不写**。 */
  read(): Promise<LegacyMigrationMarkerRead>
  /**
   * 提交一条「已迁移」标记。已有可读标记 ⇒ 拒绝覆盖；已有**坏**标记 ⇒ 同样拒绝
   * （覆盖坏证据 = 把「上次到底迁没迁完」这件事抹掉）。
   */
  commit(input: LegacyMigrationMarkerCommitInput): Promise<LegacyMigrationMarkerRead>
  /** 清掉标记（只在破坏性演练 / 换账号重置时用；生产路径不该调它）。 */
  clear(): Promise<void>
}

export const createLegacyMigrationMarkerStore = (
  ports: LegacyMigrationMarkerPorts,
): LegacyMigrationMarkerStore => {
  const read = async (): Promise<LegacyMigrationMarkerRead> => {
    let raw: string | null
    try {
      raw = await ports.read()
    } catch (error) {
      return {
        status: 'read-failed',
        detail: `读迁移标记失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (raw === null || raw === undefined || raw.trim() === '') {
      return { status: 'absent', detail: '存储里没有迁移完成标记（可能从未迁移过）' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return { status: 'invalid', detail: '迁移标记的 JSON 解不开（保留原值，不覆盖）' }
    }
    return parseLegacyMigrationMarker(parsed)
  }

  const commit = async (input: LegacyMigrationMarkerCommitInput): Promise<LegacyMigrationMarkerRead> => {
    const existing = await read()
    if (existing.status === 'migrated') {
      return { status: 'invalid', detail: '存储里已有迁移完成标记：拒绝覆盖（覆盖会让「迁过」变得不可复核）' }
    }
    if (existing.status === 'invalid' || existing.status === 'read-failed') {
      return existing
    }
    const marker: LegacyMigrationMarker = {
      schema: LEGACY_MIGRATION_MARKER_SCHEMA,
      markerVersion: LEGACY_MIGRATION_MARKER_VERSION,
      engineVersion: LEGACY_MIGRATION_ENGINE_VERSION,
      sourceVersion: input.sourceVersion,
      targetSchemaVersion: input.targetSchemaVersion,
      completedAt: ports.now(),
      attemptId: input.attemptId,
      state: 'committed',
      verified: true,
    }
    const checked = parseLegacyMigrationMarker(marker)
    if (checked.status !== 'migrated') {
      return checked
    }
    await ports.write(JSON.stringify(marker))
    return checked
  }

  const clear = async (): Promise<void> => {
    if (ports.remove === undefined) {
      await ports.write('')
      return
    }
    await ports.remove()
  }

  return { read, commit, clear }
}
