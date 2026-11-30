/**
 * 导入文件的**格式自动识别**：只看文件头（魔数），**不看扩展名**。
 *
 * 用户把 `.jlpk` 改名成 `.zip`（或反过来）、或者文件管理器丢了后缀，都不能影响判断。
 *   · `JLPK1`           → 鲸落备份文件（加密容器，先要口令）
 *   · `PK\x03\x04`      → ZIP（DeepSeek 导出的压缩包；含一份普通 ZIP 的本地文件头）
 *   · `PK\x05\x06`      → 空 ZIP（只有目录结尾记录），仍按 ZIP 走，由后续校验给出「没有内容」
 *   · 其余 / 空文件 / 不足 4 字节 → 无法识别
 *
 * 纯函数、无依赖：`node --test` 直接加载。
 */
export type ImportFormat = 'jlpk' | 'zip' | 'unknown'

/** 与 `portableArchive.ts` 的容器魔数一致（`JLPK1`）；这里单独写一份是为了本文件零依赖，测试里互相印证。 */
const JLPK_MAGIC: readonly number[] = [0x4a, 0x4c, 0x50, 0x4b, 0x31]
const ZIP_LOCAL_HEADER: readonly number[] = [0x50, 0x4b, 0x03, 0x04]
const ZIP_EMPTY_ARCHIVE: readonly number[] = [0x50, 0x4b, 0x05, 0x06]

const startsWith = (bytes: Uint8Array, magic: readonly number[]): boolean =>
  bytes.length >= magic.length && magic.every((code, index) => bytes[index] === code)

export const detectImportFormat = (bytes: unknown): ImportFormat => {
  if (!(bytes instanceof Uint8Array)) {
    return 'unknown'
  }
  if (startsWith(bytes, JLPK_MAGIC)) {
    return 'jlpk'
  }
  if (startsWith(bytes, ZIP_LOCAL_HEADER) || startsWith(bytes, ZIP_EMPTY_ARCHIVE)) {
    return 'zip'
  }
  return 'unknown'
}
