/**
 * `expo-file-system` 的最小类型替身 —— 只为让 `tsc --noEmit` 解析得到这个说明符（理由同
 * `expoSecureStore.d.ts`：SDK 58 的包装在 `apps/mobile/node_modules`，根 tsconfig 看不见）。
 *
 * 只声明 `filePortNative.ts` 真正用到的那部分（SDK 52+ 的 File / Directory / Paths 新 API）：
 *
 *   const file = new File(uri)         file.exists / .size / .bytes() / .write() / .open() / .delete()
 *   const dir  = new Directory(uri)    dir.exists / .create() / .list()
 *   Paths.document / Paths.cache       沙盒根
 *
 * **真机安装验证 NOT_RUN**：这些签名是按 SDK 58 的公开文档抄的，没有在设备上跑过；
 * 真包与本声明不一致时以真包为准改 `filePortNative.ts` 的窄接口，别把门禁移到 d.ts 里。
 */
declare module 'expo-file-system' {
  /** 分块读写的句柄（大文件流式拷贝靠它，不把整个归档读进内存） */
  class FileHandle {
    /** 当前读写偏移；写入前由调用方显式赋值 */
    offset: number
    /** 读最多 length 字节；到末尾返回空 */
    readBytes(length: number): Uint8Array
    /** 从当前 offset 写入 */
    writeBytes(bytes: Uint8Array): void
    close(): void
  }

  class File {
    constructor(uri: string)
    readonly uri: string
    readonly name: string
    exists: boolean
    readonly size: number
    /** 整份读出（大文件禁止走这条） */
    bytes(): Uint8Array
    text(): Promise<string>
    /** 整份写入（大文件禁止走这条） */
    write(content: string | Uint8Array): void
    open(): FileHandle
    create(options?: { intermediates?: boolean; overwrite?: boolean }): void
    delete(): void
    move(destination: File | string): void
    copy(destination: File | string): void
  }

  class Directory {
    constructor(uri: string)
    readonly uri: string
    readonly name: string
    exists: boolean
    create(options?: { intermediates?: boolean; idempotent?: boolean }): void
    delete(): void
    list(): (File | Directory)[]
  }

  export const Paths: {
    readonly document: string
    readonly cache: string
    readonly bundle: string
  }

  export { File, Directory, FileHandle }
}
