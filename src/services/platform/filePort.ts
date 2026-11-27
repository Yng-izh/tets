/**
 * FilePort：二进制文件读写端口。路径是「逻辑路径」，与宿主文件系统无关。
 *
 * 逻辑路径规则（{@link normalizeLogicalPath}）：相对路径，用 `/` 分段，大小写敏感；
 * 每段非空，不得是 `.` / `..`，不得含 `\`、`:`、控制字符（含 NUL）；
 * 绝对路径、盘符、空段（`a//b`、结尾 `/`）、`..` 逃逸一律拒绝（invalid_path）。
 * 不做任何解码（`%2e%2e` 只是普通名字）。
 *
 * 约定：写入存副本、读出给副本；同一实例上的操作按调用顺序生效；
 * remove 不存在的文件视为成功；list(prefix) 按路径段边界匹配、递归、按码元序排序。
 * 原生实现（Capacitor Filesystem / SAF）不在本目录，本机无法验证。
 */
export type FilePortErrorKind = 'invalid_path' | 'not_found' | 'unavailable' | 'denied' | 'corrupt'

export class FilePortError extends Error {
  readonly kind: FilePortErrorKind

  constructor(kind: FilePortErrorKind, message: string, cause?: unknown) {
    // 同 SecureStoreError：`super(message, { cause })` 是 Chrome 93+ 的写法，WebView 83 会丢掉 cause
    super(message)
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause
    }
    this.name = 'FilePortError'
    this.kind = kind
  }
}

export interface FilePort {
  /** 不存在抛 not_found；内容不是字节抛 corrupt */
  readBytes(path: string): Promise<Uint8Array>
  writeBytes(path: string, bytes: Uint8Array): Promise<void>
  exists(path: string): Promise<boolean>
  remove(path: string): Promise<void>
  /** prefix 缺省或 '' 表示根；返回逻辑路径 */
  list(prefix?: string): Promise<string[]>
}

const MAX_PATH = 1024
const MAX_SEGMENT = 255
const hasForbiddenChar = (segment: string): boolean =>
  [...segment].some((ch) => {
    const code = ch.charCodeAt(0)
    return code < 0x20 || code === 0x7f || ch === '\\' || ch === ':'
  })

export const normalizeLogicalPath = (path: unknown): string => {
  const reject = (why: string): never => {
    throw new FilePortError('invalid_path', `invalid logical path: ${why}`)
  }
  if (typeof path !== 'string' || path === '') {
    return reject('must be a non-empty string')
  }
  if (path.length > MAX_PATH) {
    return reject('too long')
  }
  for (const segment of path.split('/')) {
    if (segment === '') {
      reject('empty segment (absolute path or "//")')
    }
    if (segment === '.' || segment === '..') {
      reject('"." / ".." segment')
    }
    if (segment.length > MAX_SEGMENT) {
      reject('segment too long')
    }
    if (hasForbiddenChar(segment)) {
      reject('forbidden character')
    }
  }
  return path
}

export const assertBytes = (bytes: unknown): Uint8Array => {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('FilePort bytes must be a Uint8Array')
  }
  return bytes
}

export const classifyFileFault = (error: unknown): FilePortError => {
  if (error instanceof FilePortError) {
    return error
  }
  const name = (error as { name?: unknown } | null)?.name
  const denied = name === 'SecurityError' || name === 'NotAllowedError'
  return new FilePortError(denied ? 'denied' : 'unavailable', denied ? 'file access denied' : 'file store unavailable', error)
}

/** 路径是否落在 prefix 目录下（段边界；prefix 为空表示根） */
export const isUnderPrefix = (path: string, prefix: string): boolean =>
  prefix === '' || path.startsWith(`${prefix}/`)
