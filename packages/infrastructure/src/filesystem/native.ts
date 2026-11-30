/**
 * 原生（Expo `expo-file-system`，SDK 52+ 的 File / Directory API）文件端口的真实现：
 * 归档的导入 / 导出走**分块流式拷贝**，绝不把整个 zip 读进内存。
 *
 * 为什么不能只实现 `FilePort.readBytes`：那个方法的返回值就是 `Uint8Array`，天生要求整份在内存里。
 * 归档动辄几十上百 MB（`LIMITS.importMaxBytes` 默认 200MB），用它搬 zip 只会在低端机上 OOM。
 * 所以本文件在 `FilePort` 之上补三个归档专用方法（{@link NativeArchiveFilePort}）：
 *
 *   copyStreamed(sourceUri, targetPath)   任意 uri → 沙盒逻辑路径，按 `chunkBytes` 分块
 *   importArchive(sourceUri, targetPath)  SAF / 分享进来的内容 → 沙盒（同上，语义命名）
 *   exportArchive(logicalPath, options)   沙盒 → 缓存副本 → **注入的分享端口**（不 import expo-sharing）
 *
 * 三条硬约束：
 *
 * 1. **分块读写**：`File.open()` 拿句柄，`readBytes(chunkBytes)` → `writeBytes` 循环；
 *    峰值内存 ≈ 一个块（默认 256KiB），与文件大小无关。分块次数进 `onProgress`，可被单测断言。
 * 2. **分享出口可替换**：`expo-sharing` / SAF 不在这里直接调，走注入的 {@link NativeSharePort}。
 *    没注入 → `exportArchive` 抛 `unavailable`，**不**返回一个「已导出」的假结果。
 * 3. **失败关闭**：空间不足 / 权限拒绝 / 路径不存在一律抛 `FilePortError`（kind 沿用
 *    `services/platform/filePort.ts` 的四档）；空间不足单独给 {@link FilePortNoSpaceError}
 *    （kind 仍是 `unavailable`，不新增对外 kind）。
 *
 * 逻辑路径规则、`remove` 幂等、`list` 段边界等语义**不在这里重写**：直接用
 * `services/platform/filePort.ts` 的 `normalizeLogicalPath` / `assertBytes` / `classifyFileFault`。
 *
 * 依赖注入：`expo-file-system` 的模块与分享端口都从构造参数进来，单测注入替身即可；
 * `expo-file-system` 的 import **只在本文件出现一处**。
 *
 * SDK 58 的两处运行期形态（照文档抄的签名曾把这两条写错，真机上直接炸，见 W11-03 回归）：
 *   · `Paths.document` / `Paths.cache` 是 **`Directory` 实例**，字符串在 `.uri` 上 → 统一走 `toUri`；
 *   · `File.bytes()` 返回 **`Promise<Uint8Array>`**（同步版是 `bytesSync()`）→ 调用处必须 `await`。
 *
 * 真机 / 模拟器验证：**NOT_RUN**（见 W11-03-REPORT.md）。
 */
import * as ExpoFileSystem from 'expo-file-system'

import {
  FilePortError,
  assertBytes,
  classifyFileFault,
  normalizeLogicalPath,
} from '@jingluo/contracts/files'
import type { FilePort } from '@jingluo/contracts/files'

/** 默认单块字节数：256KiB（峰值内存约为它的两倍：读缓冲 + 写缓冲） */
export const DEFAULT_COPY_CHUNK_BYTES = 256 * 1024

export type NativeFileHandle = {
  /** 读写偏移；写入前由调用方显式赋值（追加写不靠「当前位置」隐式推进） */
  offset: number
  /** 最多读 length 字节；到文件末尾返回空数组 */
  readBytes(length: number): Uint8Array | Promise<Uint8Array>
  /** 从当前 offset 写入 */
  writeBytes(bytes: Uint8Array): void | Promise<void>
  close(): void
}

export type NativeFileEntry = {
  readonly uri: string
  readonly name: string
  exists: boolean
  readonly size: number
  /**
   * 整份读出（大文件禁止走这条，用句柄分块）。
   *
   * **异步**：SDK 52+ 的 `File.bytes()` 返回 `Promise<Uint8Array>`（同步版另有 `bytesSync()`）。
   * 类型上两者都收，调用方必须 `await` —— 不 await 拿到的是 Promise 对象，
   * `instanceof Uint8Array` 恒为 false，每次读文件都会被误判成「文件损坏」。
   */
  bytes(): Uint8Array | Promise<Uint8Array>
  /** 整份写入（SDK 52+ 返回 `Promise<void>`，另有 `writeSync()`） */
  write(content: string | Uint8Array): void | Promise<void>
  open(): NativeFileHandle
  delete(): void
}

/**
 * 目录列表里的一项。目录与文件的区分用**鸭子类型**（目录有 `list`），
 * 不用 `instanceof` —— 注入的替身与真包不是同一个类构造器。
 */
export type NativeDirectoryChild = {
  readonly uri: string
  readonly name: string
  /** 目录才有；文件缺省 */
  list?: () => NativeDirectoryChild[]
}

export type NativeDirectoryEntry = NativeDirectoryChild & {
  exists: boolean
  create(options?: { intermediates?: boolean; idempotent?: boolean }): void
  list(): NativeDirectoryChild[]
}

/**
 * 路径取值的三种真实形态（`Paths.document` / `Paths.cache` / `baseUri` 都走它）：
 *
 *   · `string`                 —— 老版本 API 与单测替身给的就是一串 uri；
 *   · `{ uri: string }`        —— **SDK 52+ 的 `Paths.document` 是 `Directory` 实例**，
 *                                 字符串在它的 `.uri` 上（`file:///data/user/0/<pkg>/files/`）；
 *   · 其它                     —— 明确的 `unavailable`，不做「凑合当字符串用」。
 *
 * 这一条是「读不到恢复点目录」的真正原因：对 `Directory` 实例调 `.replace()` 会抛
 * `TypeError: uri.replace is not a function`，`listBackupSets` 第一步就炸。
 */
export type NativePathLike = string | { readonly uri: string }

/** 注入点：`expo-file-system` 的模块形状（只写本端口用到的成员） */
export type NativeFileSystemModule = {
  File: new (uri: string) => NativeFileEntry
  Directory: new (uri: string) => NativeDirectoryEntry
  Paths: {
    document: NativePathLike
    cache: NativePathLike
    /** 设备剩余空间（字节）；SDK 52+ 有这个只读属性，老宿主可能没有 → 缺省即「读不到」 */
    availableDiskSpace?: number
  }
}

/** 注入点：分享 / SAF 出口（`expo-sharing` 由组合根注入，端口层不认识它） */
export type NativeSharePayload = {
  uri: string
  mimeType: string
  dialogTitle?: string
}

export type NativeSharePort = {
  /** 真的交出去了返回 true；宿主拒绝 / 不可用返回 false（端口会把它转成抛错） */
  share(payload: NativeSharePayload): Promise<boolean>
}

export type NativeFilePortOptions = {
  /** 缺省用真 `expo-file-system`；`null` = 宿主没有这个能力（每次调用都抛 unavailable） */
  module?: NativeFileSystemModule | null
  /** 沙盒根；缺省取 `module.Paths.document`。字符串或 `Directory` 实例（取 `.uri`）都收 */
  baseUri?: NativePathLike
  /** 分享出口；不注入则 `exportArchive` 抛 unavailable */
  share?: NativeSharePort
  /** 默认分块大小，可被单次调用的 `chunkBytes` 覆盖 */
  chunkBytes?: number
}

export type CopyProgress = {
  copiedBytes: number
  totalBytes: number
  /** 已完成的块数（证明是分块搬的，不是一次性整份读） */
  chunks: number
}

export type CopyOptions = {
  chunkBytes?: number
  onProgress?: (progress: CopyProgress) => void
}

export type CopyResult = {
  copiedBytes: number
  totalBytes: number
  chunks: number
}

export type ArchiveExportOptions = CopyOptions & {
  mimeType?: string
  dialogTitle?: string
  /** 缓存副本的文件名；缺省用源文件名 */
  fileName?: string
}

export type ArchiveExportResult = CopyResult & {
  /** 交给分享端口的缓存副本 uri */
  uri: string
}

/** 文件端口的原生实现：`FilePort` + 归档流式三件套 */
export type NativeArchiveFilePort = FilePort & {
  copyStreamed(
    sourceUri: string,
    targetPath: string,
    options?: CopyOptions
  ): Promise<CopyResult>
  importArchive(
    sourceUri: string,
    targetPath: string,
    options?: CopyOptions
  ): Promise<CopyResult>
  exportArchive(path: string, options?: ArchiveExportOptions): Promise<ArchiveExportResult>
}

/**
 * 空间不足。kind 仍是 `unavailable`（沿用端口既有四档，不新增 kind）：
 * 对调用方来说「这块介质现在写不进去」，与介质不可用是同一档处置（降级 / 提示清理空间），
 * 但类型上区分开，避免上层把「磁盘满」当成「Keystore 式不可用」而永久放弃写入。
 */
export class FilePortNoSpaceError extends FilePortError {
  /** 出问题的逻辑路径 / uri（给人看的定位信息） */
  readonly target: string

  constructor(target: string, cause?: unknown) {
    super('unavailable', `no space left on device while writing ${target}`, cause)
    this.name = 'FilePortNoSpaceError'
    this.target = target
  }
}

const NO_SPACE = /(?:ENOSPC|no space left|not enough space|insufficient (?:storage|space)|disk is full|disk full)/i
const DENIED = /(?:EACCES|EPERM|permission denied|not authorized|operation not permitted)/i
const MISSING = /(?:ENOENT|does not exist|no such file|not found)/i

/** 底层异常归类：空间 → 权限 → 不存在，其余交给端口既有的 `classifyFileFault` */
const classifyNativeFault = (error: unknown, target: string): FilePortError => {
  if (error instanceof FilePortError) {
    return error
  }
  const message =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  if (NO_SPACE.test(message)) {
    return new FilePortNoSpaceError(target, error)
  }
  if (DENIED.test(message)) {
    return new FilePortError('denied', `file access denied: ${target}`, error)
  }
  if (MISSING.test(message)) {
    return new FilePortError('not_found', `no such file: ${target}`, error)
  }
  return classifyFileFault(error)
}

const trimTrailing = (uri: string): string => uri.replace(/\/+$/, '')

/**
 * 把 {@link NativePathLike} 归一成 uri 字符串。
 *
 * 只在**进入**本端口时做一次：里面所有字符串操作（`trimTrailing` / 拼 `/` / 判断前缀）
 * 拿到的就一定是 `string`，不会再出现「对 Directory 实例调 `.replace()`」那类运行期爆点。
 * 认不出形态时抛 `unavailable`（kind 不新增，仍是既有四档），而不是悄悄把对象当路径用。
 */
const toUri = (value: NativePathLike | null | undefined, label: string): string => {
  const raw =
    typeof value === 'string' ? value : value !== null && typeof value === 'object' ? value.uri : undefined
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new FilePortError('unavailable', `${label} is not a usable uri: ${typeof value}`)
  }
  return raw
}

const assertChunkBytes = (value: unknown, label: string): number => {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new TypeError(`${label} must be a positive integer, got ${String(value)}`)
  }
  return value as number
}

const defaultModule = ExpoFileSystem as unknown as NativeFileSystemModule

/**
 * 尽力而为地读**设备剩余空间**（字节）。
 *
 * 为什么探测放在本文件、而不是放在屏幕里：`expo-file-system` 全仓只在本文件 import 一处
 * （见文件头「模块纪律」）。屏幕要真实数字，就从这里拿；单测注入替身也只需要替
 * `Paths.availableDiskSpace`。
 *
 * 读不到（宿主没有这个字段、原生取值抛错、返回 NaN / 负数）一律返回 `null` ——
 * 上层据此落到「系统没有返回剩余空间」的诚实文案，**绝不编一个数字**替它。
 */
export const readAvailableDiskSpaceBytes = (
  module: NativeFileSystemModule | null = defaultModule
): number | null => {
  try {
    if (module === null) {
      return null
    }
    const value = module.Paths.availableDiskSpace
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
  } catch {
    // 原生属性取值失败（老宿主 / 权限 / Web 壳）不是错误状态，只是「不知道」
    return null
  }
}

export const createNativeFilePort = (
  options: NativeFilePortOptions = {}
): NativeArchiveFilePort => {
  const native = options.module === undefined ? defaultModule : options.module
  const defaultChunkBytes = assertChunkBytes(
    options.chunkBytes ?? DEFAULT_COPY_CHUNK_BYTES,
    'chunkBytes'
  )
  const share = options.share

  const requireModule = (): NativeFileSystemModule => {
    if (native === null) {
      throw new FilePortError('unavailable', 'expo-file-system module is not installed')
    }
    return native
  }

  // 沙盒根：`baseUri` 与 `Paths.document` 都可能是 Directory 实例，统一走 toUri 取字符串
  const base = (): string =>
    trimTrailing(
      options.baseUri === undefined
        ? toUri(requireModule().Paths.document, 'Paths.document')
        : toUri(options.baseUri, 'baseUri')
    )
  const uriOf = (logical: string): string => `${base()}/${logical}`
  const logicalOf = (uri: string): string => {
    const root = `${base()}/`
    return uri.startsWith(root) ? uri.slice(root.length) : uri
  }

  const fileAt = (logical: string): NativeFileEntry => {
    const mod = requireModule()
    return new mod.File(uriOf(logical))
  }

  const dirAt = (relative: string): NativeDirectoryEntry => {
    const mod = requireModule()
    return new mod.Directory(relative === '' ? base() : `${base()}/${relative}`)
  }

  /** 目标父目录不存在就建（`intermediates`：一次建多层） */
  const ensureParentUri = (mod: NativeFileSystemModule, targetUri: string): void => {
    const slash = targetUri.lastIndexOf('/')
    if (slash <= 0) {
      return
    }
    const dir = new mod.Directory(targetUri.slice(0, slash))
    if (!dir.exists) {
      dir.create({ intermediates: true, idempotent: true })
    }
  }

  const closeQuietly = (handle: NativeFileHandle): void => {
    try {
      handle.close()
    } catch (error) {
      // 关闭失败不该掩盖拷贝结论（真正的失败在读写那一步已经抛过了）
      void error
    }
  }

  const run = async <T>(target: string, task: () => Promise<T> | T): Promise<T> => {
    try {
      return await task()
    } catch (error) {
      throw classifyNativeFault(error, target)
    }
  }

  /** 分块拷贝的核心：只在这一处碰句柄，峰值内存 = 一个块 */
  const copyToUri = async (
    sourceUri: string,
    targetUri: string,
    copyOptions: CopyOptions
  ): Promise<CopyResult> =>
    run(targetUri, async () => {
      const mod = requireModule()
      const chunkBytes = assertChunkBytes(copyOptions.chunkBytes ?? defaultChunkBytes, 'chunkBytes')
      const onProgress = copyOptions.onProgress
      const source = new mod.File(sourceUri)
      if (!source.exists) {
        throw new FilePortError('not_found', `no such file: ${sourceUri}`)
      }
      const totalBytes = source.size
      ensureParentUri(mod, targetUri)
      const target = new mod.File(targetUri)
      if (target.exists) {
        // 覆盖写：先删掉旧文件，否则旧内容的尾巴会留在新文件后面
        target.delete()
      }
      const input = source.open()
      const output = target.open()
      let copiedBytes = 0
      let chunks = 0
      try {
        for (;;) {
          const piece = await input.readBytes(chunkBytes)
          const bytes = piece instanceof Uint8Array ? piece : new Uint8Array(0)
          if (bytes.length === 0) {
            break
          }
          output.offset = copiedBytes
          await output.writeBytes(bytes)
          copiedBytes += bytes.length
          chunks += 1
          if (onProgress !== undefined) {
            onProgress({ copiedBytes, totalBytes, chunks })
          }
          if (totalBytes > 0 && copiedBytes >= totalBytes) {
            // 源大小是已知的：到量就停，避免宿主 readBytes 不返回空导致死循环
            break
          }
        }
      } finally {
        closeQuietly(input)
        closeQuietly(output)
      }
      return { copiedBytes, totalBytes, chunks }
    })

  const collectFrom = (dir: NativeDirectoryChild, out: string[]): void => {
    // 必须按方法调用（`dir.list()`）：注入的目录对象可能是类实例，解构出来的函数拿不到 this
    if (typeof dir.list !== 'function') {
      out.push(logicalOf(dir.uri))
      return
    }
    for (const child of dir.list()) {
      collectFrom(child, out)
    }
  }

  return {
    async readBytes(path) {
      const logical = normalizeLogicalPath(path)
      return run(logical, async () => {
        const file = fileAt(logical)
        if (!file.exists) {
          throw new FilePortError('not_found', `no such file: ${logical}`)
        }
        // 必须 await：SDK 52+ 的 `File.bytes()` 返回 Promise，不 await 拿到的是 Promise 对象，
        // 下面的 instanceof 恒为 false → 每次读文件都被误判成 corrupt
        const bytes = await file.bytes()
        if (!(bytes instanceof Uint8Array)) {
          throw new FilePortError('corrupt', `file is corrupt: ${logical}`)
        }
        return bytes.slice()
      })
    },

    async writeBytes(path, bytes) {
      const logical = normalizeLogicalPath(path)
      const copy = assertBytes(bytes).slice()
      return run(logical, async () => {
        const mod = requireModule()
        ensureParentUri(mod, uriOf(logical))
        const file = new mod.File(uriOf(logical))
        // 同理 await：`write()` 在新 API 里是异步的，不等它落地就 reload 会读到「还没写完」
        await file.write(copy)
      })
    },

    async exists(path) {
      const logical = normalizeLogicalPath(path)
      return run(logical, () => fileAt(logical).exists)
    },

    async remove(path) {
      const logical = normalizeLogicalPath(path)
      return run(logical, () => {
        const file = fileAt(logical)
        // 删不存在的文件视为成功（端口约定）
        if (file.exists) {
          file.delete()
        }
      })
    },

    async list(prefix) {
      const dir = prefix === undefined || prefix === '' ? '' : normalizeLogicalPath(prefix)
      return run(dir === '' ? 'list' : dir, () => {
        const root = dirAt(dir)
        if (!root.exists) {
          return []
        }
        const out: string[] = []
        collectFrom(root, out)
        return out.sort()
      })
    },

    async copyStreamed(sourceUri, targetPath, copyOptions = {}) {
      const logical = normalizeLogicalPath(targetPath)
      return copyToUri(sourceUri, uriOf(logical), copyOptions)
    },

    async importArchive(sourceUri, targetPath, copyOptions = {}) {
      // 导入与 copyStreamed 是同一条流式路径；留一个归档语义的名字给接线层，读代码时不用猜方向
      const logical = normalizeLogicalPath(targetPath)
      return copyToUri(sourceUri, uriOf(logical), copyOptions)
    },

    async exportArchive(path, exportOptions = {}) {
      const logical = normalizeLogicalPath(path)
      return run(logical, async () => {
        const mod = requireModule()
        const file = new mod.File(uriOf(logical))
        if (!file.exists) {
          throw new FilePortError('not_found', `no such file: ${logical}`)
        }
        if (share === undefined) {
          throw new FilePortError(
            'unavailable',
            'no share port injected (cannot hand the archive to SAF/sharing)'
          )
        }
        // 导出的是缓存副本：沙盒原件保持不动，分享端拿到的是这份临时文件
        const targetUri = `${trimTrailing(toUri(mod.Paths.cache, 'Paths.cache'))}/${
          exportOptions.fileName ?? file.name
        }`
        const copied = await copyToUri(file.uri, targetUri, {
          ...(exportOptions.chunkBytes === undefined ? {} : { chunkBytes: exportOptions.chunkBytes }),
          ...(exportOptions.onProgress === undefined ? {} : { onProgress: exportOptions.onProgress }),
        })
        const delivered = await share.share({
          uri: targetUri,
          mimeType: exportOptions.mimeType ?? 'application/zip',
          ...(exportOptions.dialogTitle === undefined
            ? {}
            : { dialogTitle: exportOptions.dialogTitle }),
        })
        if (!delivered) {
          // 分享端口说没交出去：不能当成「已导出」
          throw new FilePortError(
            'unavailable',
            'share port refused to deliver the archive (not treated as exported)'
          )
        }
        return { uri: targetUri, ...copied }
      })
    },
  }
}

/* ── 整份字节 ⇄ uri：归档导入 / 导出用的两个动作 ────────────────────────────────
 *
 * 为什么需要它们：屏幕（`useDataManagement.ts`）只要两件事 —— 「把用户选中的 ZIP 变成字节」和
 * 「把打包好的字节写成缓存里的一个文件，再交给分享面板」。它不需要整个 `FilePort`（那套是**逻辑
 * 路径 + 分块流**，给备份 / 恢复搬几十上百 MB 的归档用）。收口前屏幕直接
 * `import * as FileSystem from 'expo-file-system/legacy'`，于是平台库在 `apps/mobile` 里出现了
 * 第二处直连（门禁只允许 `expo-file-system` 出现在本文件）。
 *
 * 用本文件已在用的 SDK 52+ File API 实现，不额外 import `expo-file-system/legacy` —— 理由不只是
 * 「少一个 platform 依赖点」，还有体积与峰值内存：legacy 的
 * `readAsStringAsync(..., { encoding: 'Base64' })` 要先把字节编成一整条 base64 字符串，调用方再
 * 解回字节；`File.bytes()` / `File.write(Uint8Array)` 直接搬字节，省掉一次编解码和一份常驻大字符串。
 *
 * 与 `FilePort` 的分工：这两个函数吃 / 吐**任意 uri**（DocumentPicker 的缓存副本、缓存目录），
 * 不做逻辑路径归一（`normalizeLogicalPath` 会把 `file:///…` 判成非法）。归档导入之后的落盘仍然
 * 走 `FilePort`，边界清晰。
 */

/** 这两个动作的注入点：与 {@link NativeFilePortOptions.module} 同一口径 */
export type NativeUriIoOptions = {
  /** 缺省用真 `expo-file-system`；`null` = 宿主没有这个能力（调用即抛 unavailable） */
  module?: NativeFileSystemModule | null
}

/** 缓存文件名只允许安全字符：拼 uri 时不接受分隔符进来（`../` 之类直接 TypeError，不是转义） */
const CACHE_FILE_NAME = /^[A-Za-z0-9._-]+$/

const resolveModule = (options: NativeUriIoOptions): NativeFileSystemModule => {
  const native = options.module === undefined ? defaultModule : options.module
  if (native === null) {
    throw new FilePortError('unavailable', 'expo-file-system module is not installed')
  }
  return native
}

/** 与 `createNativeFilePort` 里的 `run` 同一口径：底层异常一律归到端口的四档 kind 上 */
const runUri = async <T>(target: string, task: () => Promise<T> | T): Promise<T> => {
  try {
    return await task()
  } catch (error) {
    throw classifyNativeFault(error, target)
  }
}

/**
 * 读任意 `file://` uri 的**整份**字节（DocumentPicker 的缓存副本、分享进来的临时文件）。
 *
 * 大文件不要走这里（它按定义要求整份进内存），那种场景用 `createNativeFilePort().importArchive`。
 * 文件不存在抛 `not_found`、读回来不是字节抛 `corrupt`、空间/权限按 `classifyNativeFault` 分类 ——
 * 一律抛，不返回空数组假装「文件是空的」。
 */
export const readUriBytes = (uri: string, options: NativeUriIoOptions = {}): Promise<Uint8Array> => {
  const mod = resolveModule(options)
  return runUri(uri, async () => {
    const file = new mod.File(uri)
    if (!file.exists) {
      throw new FilePortError('not_found', `no such file: ${uri}`)
    }
    // 必须 await：SDK 52+ 的 `File.bytes()` 返回 Promise，不 await 拿到的是 Promise 对象，
    // 下面的 instanceof 恒为 false → 每次读都被误判成 corrupt
    const bytes = await file.bytes()
    if (!(bytes instanceof Uint8Array)) {
      throw new FilePortError('corrupt', `file is corrupt: ${uri}`)
    }
    return bytes.slice()
  })
}

/**
 * 把字节写成**缓存目录**下的一个文件，返回它的 uri（交给 `expo-sharing` 的就是这一份副本）。
 *
 * 写出的是副本，不是原件：调用方拿到的 uri 只用于「交出去」，缓存由系统回收，不需要也不该由这里
 * 清理。覆盖同名旧文件（先删再写）—— 否则上一次导出的尾巴会留在新文件后面。
 */
export const writeCacheBytes = (
  fileName: string,
  bytes: Uint8Array,
  options: NativeUriIoOptions = {}
): Promise<string> => {
  const mod = resolveModule(options)
  if (!CACHE_FILE_NAME.test(fileName)) {
    throw new TypeError(`cache file name must match ${String(CACHE_FILE_NAME)}, got ${fileName}`)
  }
  const copy = assertBytes(bytes).slice()
  const cacheUri = trimTrailing(toUri(mod.Paths.cache, 'Paths.cache'))
  const targetUri = `${cacheUri}/${fileName}`
  return runUri(targetUri, async () => {
    // 缓存目录按约定已存在，但宿主清过缓存 / 首启时可能不在：建一次是幂等动作
    const dir = new mod.Directory(cacheUri)
    if (!dir.exists) {
      dir.create({ intermediates: true, idempotent: true })
    }
    const target = new mod.File(targetUri)
    if (target.exists) {
      target.delete()
    }
    await target.write(copy)
    return targetUri
  })
}
