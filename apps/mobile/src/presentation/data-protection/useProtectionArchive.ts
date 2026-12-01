/**
 * 数据保护屏 · 加密归档面板的 React 侧胶水（P0-07）。
 *
 * 分工（三层，各自可单独读）：
 *   · `portableArchive.ts`：容器格式、加解密、校验、预览、确认后写库 —— 纯函数，可在 `node --test` 断言；
 *   · **本文件**：把真实端口接起来（`features.history` / 备份加密端口 / fflate ZIP / 摘要 /
 *     文件选择器 / 系统分享），并持有「选文件 → （带密码的旧文件才问密码）→ 预览 → 确认」的界面状态；
 *     **导出不设密码**：点「导出所有聊天记录」直接打成普通 ZIP 并拉起系统分享（`plainExport.ts`）；
 *     旧的加密归档导出（`exportPortableArchive`）代码保留在 `portableArchive.ts`，本文件不再调用它；
 *   · `ProtectionScreen.tsx`：只负责把状态画出来。
 *
 * 三条纪律：
 *   1. **只在用户主动操作时发生**：没有定时器、没有后台任务、没有任何上传路径 —— 整条链路只有
 *      「点导出」和「点导入 / 从链接导入 + 选文件 + （旧加密文件才输密码）+ 确认」；
 *   2. **密码不落盘**：只活在 React 状态里，导入旧加密文件时用一次，用完即清（切换面板也清）；
 *   3. **接线状态如实**：`wired` 由真实端口算出来（缺 `history`），界面据此禁用按钮；
 *      旧加密文件的解密引擎缺失只影响那一类文件（`missing` 进诊断区），不影响普通 ZIP —— 绝不写死 true。
 */
import * as DocumentPicker from 'expo-document-picker'
import * as Sharing from 'expo-sharing'
import { useCallback, useMemo, useRef, useState } from 'react'

import type { NativeAesGcmHost } from '@jingluo/infrastructure/crypto/native'
import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import { readUriBytes, writeCacheBytes } from '@jingluo/infrastructure/filesystem/native'

import { createQuickCryptoHost } from '../../infrastructure/platform/native/quickCryptoNative.js'
import { createMobileBackupCrypto } from '../../shell/adapters/dataProtectionDeps.js'
import { useShellRuntime } from '../../shell/providers.js'
import type { ArchiveInspection, ImportPlan } from '@jingluo/core/history'

import { unzipArchive, zipArchive } from '../settings/archiveZip.js'
import { createNativeExportCacheIo, removeImportCopy } from './exportCacheNativeIo.js'
import { deliverExportFile, readImportCopyThenDiscard } from './exportCacheSweep.js'
import { detectImportFormat } from './importDetect.js'
import { checkImportLink } from './linkImport.js'
import { exportPlainArchive, PLAIN_ARCHIVE_MIME } from './plainExport.js'
import type { PlainExportPorts } from './plainExport.js'
import type {
  PortableCryptoSelection,
  PortableFailure,
  PortableHistoryPorts,
  PortablePreparedImport,
  PortableWiring,
} from './portableArchive.js'
import {
  commitPortableImport,
  describePortableWiring,
  portableCryptoSelectionOf,
  resolvePortableCryptoSelection,
  formatImportPreview,
  PORTABLE_MIME_TYPE,
  preparePortableImport,
} from './portableArchive.js'
import type { UserMessageContext } from './userMessages.js'
import { briefReasonOf, COPY, IMPORT_MESSAGES, joinUserMessage, rawReasonOf, toUserMessage } from './userMessages.js'

/** 容器形状（鸭子类型）：只认本面板真正用到的两口。 */
type ContainerLike = {
  readonly features?: {
    readonly history?: Partial<PortableHistoryPorts> | null
    readonly sessions?: { readonly list?: () => Promise<unknown> } | null
  } | null
}

const asHistory = (container: unknown): PortableHistoryPorts | null => {
  const history = (container as ContainerLike | null)?.features?.history
  if (history === undefined || history === null) {
    return null
  }
  if (
    typeof history.export !== 'function' ||
    typeof history.inspect !== 'function' ||
    typeof history.plan !== 'function' ||
    typeof history.commit !== 'function'
  ) {
    return null
  }
  return history as PortableHistoryPorts
}

/** PBKDF2 盐长度（与备份容器头的盐一致：16 字节）。 */
const SALT_BYTES = 16

/**
 * 原生加密宿主（`react-native-quick-crypto` 的 node:crypto 形状 API）。
 * 取不到 = 这台宿主没有原生实现，交给 WebCrypto 路径并如实报原因（绝不降级明文）。
 */
const nativeCryptoHost = (): NativeAesGcmHost | null => {
  try {
    return createQuickCryptoHost()
  } catch {
    return null
  }
}

/** 原生路径的盐：宿主 `randomBytes`（Hermes 上未必有 `crypto.getRandomValues`，盐造不出来就导不出）。 */
const nativeSalt =
  (host: NativeAesGcmHost) =>
  (): Uint8Array => {
    const bytes = new Uint8Array(host.api.randomBytes(SALT_BYTES))
    if (bytes.length !== SALT_BYTES) {
      throw new Error(`宿主 randomBytes(${String(SALT_BYTES)}) 返回 ${String(bytes.length)} 字节：无法生成 PBKDF2 盐`)
    }
    return bytes
  }

/**
 * 用户主动归档的加密端口来源：**与本地备份同一个引擎选择**（`createMobileBackupCrypto()`）。
 *
 * 为什么必须是它：Hermes 没有 `crypto.subtle`，就地 `createBackupCrypto()` 造出来的端口
 * 在真机上「装配看着成功、点导出必然失败」。有原生宿主就走原生（格式与容器头一个字不变，
 * 两边互解），没有才走 WebCrypto —— 而 WebCrypto 这条仍要按宿主能力自检：
 * 缺能力时返回 null（缺就是缺），不塞一个每次调用都抛的假实现。
 */
const archiveCryptoSelection = (): PortableCryptoSelection | null => {
  const host = nativeCryptoHost()
  try {
    const selection = createMobileBackupCrypto(host === null ? {} : { nativeHost: host })
    if (selection.kind === 'webcrypto' && !hasWebCrypto()) {
      return null
    }
    return portableCryptoSelectionOf(selection, selection.kind === 'native' && host !== null ? nativeSalt(host) : newSalt)
  } catch {
    // 原生宿主形状不全（缺 pbkdf2Sync / createCipheriv…）或端口构造失败：如实报「没有可用引擎」。
    return null
  }
}

/**
 * 接线状态（唯一判据）。屏幕的 `archives.encryptedWired` 与面板的 `wired` 都取自这里，
 * 于是「界面禁用按钮」与「deps 里报未接线」不可能各说一套。
 */
export const describeProtectionArchiveWiring = (container: unknown): PortableWiring =>
  describePortableWiring({
    history: asHistory(container),
    crypto: resolvePortableCryptoSelection(archiveCryptoSelection()).crypto,
    codec: true,
    deliver: true,
  })

/**
 * 宿主 WebCrypto 是否齐活（同步判定，只用于 WebCrypto 这条叶子路径）。
 * 原生路径不靠它：那条由引擎自己真自检（`selection.probe()`），两者不互相代表。
 */
const hasWebCrypto = (): boolean => {
  const host = (globalThis as { crypto?: { subtle?: Partial<SubtleCrypto> } }).crypto
  const subtle = host?.subtle
  return (
    typeof subtle?.encrypt === 'function' &&
    typeof subtle?.decrypt === 'function' &&
    typeof subtle?.importKey === 'function' &&
    typeof subtle?.deriveKey === 'function'
  )
}

/** PBKDF2 盐的唯一来源：宿主 CSPRNG（禁止 Math.random，与备份加密端口同一纪律）。 */
const newSalt = (): Uint8Array => {
  const host = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto
  if (host === undefined || typeof host.getRandomValues !== 'function') {
    throw new Error('宿主没有 crypto.getRandomValues：无法生成 PBKDF2 盐')
  }
  const salt = new Uint8Array(SALT_BYTES)
  host.getRandomValues(salt)
  return salt
}

/**
 * 交付出口（写缓存 → 系统分享面板），MIME 与面板标题由调用方给：
 * 普通 ZIP 导出走 `application/zip`；旧加密归档（保留的 JLPK 路径）走它自己的 MIME。
 * 先清扫旧的导出缓存（宽限期 60 分钟，不会删本次文件），再写本次文件、拉起分享。
 * 分享面板拉起即 resolve，不代表对方读完 —— 所以绝不在 shareAsync 之后立刻删。
 */
const shareDeliver =
  (mimeType: string, dialogTitle: string) =>
  async (bytes: Uint8Array, fileName: string) =>
    deliverExportFile({
      fileName,
      bytes,
      io: createNativeExportCacheIo(),
      writeCache: writeCacheBytes,
      shareAvailable: () => Sharing.isAvailableAsync(),
      share: (uri) => Sharing.shareAsync(uri, { mimeType, dialogTitle }),
    })

/** 会话 id 列表：`listSessions` 在壳里被包过一层，数组与 `{ sessions: [...] }` 两种形状都认。 */
const sessionIdsOf = (value: unknown): readonly string[] => {
  const rows = Array.isArray(value)
    ? value
    : typeof value === 'object' && value !== null && Array.isArray((value as { sessions?: unknown }).sessions)
      ? (value as { sessions: unknown[] }).sessions
      : []
  return rows
    .map((row) => (typeof row === 'object' && row !== null ? (row as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === 'string')
}

export interface ProtectionArchiveNotice {
  readonly tone: 'ok' | 'error'
  /** 已经是人话（经过 `toUserMessage`），可直接显示 */
  readonly text: string
  /** 补充一句；规格表里的句子已自带「怎么办」，通常为 null */
  readonly hint: string | null
  /** 这条提示属于哪一行（页面把它画在对应行的下面） */
  readonly origin: ProtectionArchiveOrigin
  /** 导入成功：提示旁给「去查看」（回聊天页） */
  readonly viewChats: boolean
}

/** 动作来源：导出 / 选文件导入 / 从链接导入。 */
export type ProtectionArchiveOrigin = 'export' | 'import' | 'link'

/** 密码输入阶段：先选文件、识别成带密码的旧文件（JLPK）后才会出现；普通 ZIP 不问。 */
export interface ProtectionArchivePrompt {
  readonly purpose: 'import'
  readonly value: string
  readonly fileName: string | null
  readonly error: string | null
}

/** 确认弹窗的两个数字：**来自真实 preview / inspect 结果**，不写死。 */
export interface ImportConfirmView {
  readonly conversations: number
  readonly attachments: number
}

export interface ProtectionArchiveState {
  /** 导出链路是否接线（只需要 history 用例：导出是不设密码的普通 ZIP，不依赖加密引擎） */
  readonly wired: boolean
  /** 导入入口是否可用（只需要 history 用例；加密引擎缺失只影响带密码的旧文件，不影响普通 ZIP） */
  readonly importWired: boolean
  /** 缺哪几项（只进诊断区） */
  readonly missing: readonly string[]
  readonly busyText: string | null
  /** 最近一次动作来自哪一行（忙碌文字挂在那一行） */
  readonly origin: ProtectionArchiveOrigin
  readonly prompt: ProtectionArchivePrompt | null
  /** 非 null = 应当显示确认弹窗 */
  readonly confirm: ImportConfirmView | null
  readonly notice: ProtectionArchiveNotice | null
  /** 最近一次失败的原始原因（只进诊断区与 console） */
  readonly rawError: string | null
  /** 最近一次导出回执（含技术参数，只进诊断区） */
  readonly receipt: string | null
  /** 最近一次导入预览明细（含技术参数，只进诊断区） */
  readonly previewDetail: string | null
}

export interface ProtectionArchiveApi {
  readonly state: ProtectionArchiveState
  readonly onExport: () => void
  /** 统一导入入口：选一个文件 → 按文件头自动识别 → 走对应链路 */
  readonly onImport: () => void
  /** 从链接导入：下载后走同一条识别链路 */
  readonly onImportFromLink: (url: string) => void
  readonly onChangePassphrase: (text: string) => void
  readonly onSubmitPassphrase: () => void
  readonly onConfirmImport: () => void
  readonly onCancel: () => void
  readonly dismissNotice: () => void
}

/** DeepSeek ZIP 一路的错误 → 结论码（再交给 `toUserMessage`；原始原因另存诊断区）。 */
const importFailureCodeOf = (error: unknown): string => {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown } | null)?.code
  if (name === 'ArchiveZipError') {
    if (message.includes('not-zip')) {
      return 'not-zip'
    }
    return message.includes('too-many-entries') || message.includes('too-large') ? 'too-large' : 'corrupt-container'
  }
  if (message.includes('historyImportUnprotected')) {
    // 保护点没建成：导入没有开始，本机数据未动 —— 与「已回滚」同一句人话
    return 'commit-failed'
  }
  if (name === 'HistoryError') {
    return code === 'archiveFormatUnsupported' ? 'unsupported-version' : 'corrupt-container'
  }
  return 'import-failed'
}

type PendingImport =
  | { readonly kind: 'backup'; readonly prepared: PortablePreparedImport }
  | { readonly kind: 'zip'; readonly inspection: ArchiveInspection; readonly plan: ImportPlan }

export interface UseProtectionArchiveOptions {
  /** 当前是否只读安全模式（只读时禁止导入，导出不受影响） */
  readonly readOnly: boolean
  /** 导入成功后的重读钩子（会话数变了，保护状态要重算） */
  readonly onImported: () => void
}

export const useProtectionArchive = (options: UseProtectionArchiveOptions): ProtectionArchiveApi => {
  const runtime = useShellRuntime()
  const [busyText, setBusyText] = useState<string | null>(null)
  const [prompt, setPrompt] = useState<ProtectionArchivePrompt | null>(null)
  const [pending, setPending] = useState<PendingImport | null>(null)
  const [receipt, setReceipt] = useState<string | null>(null)
  const [notice, setNotice] = useState<ProtectionArchiveNotice | null>(null)
  const [rawError, setRawError] = useState<string | null>(null)
  const [previewDetail, setPreviewDetail] = useState<string | null>(null)
  const [picked, setPicked] = useState<{ readonly name: string; readonly bytes: Uint8Array } | null>(null)
  /** 最近一次动作来自哪一行：之后产生的提示都挂在那一行下面 */
  const originRef = useRef<ProtectionArchiveOrigin>('import')

  /** 装配真实端口；任何一项缺失都不塞假实现（缺就是缺，界面照实禁用，原因进诊断区） */
  const ports = useMemo(() => {
    const history = asHistory(runtime.container)
    // 加密端口来自「与本地备份同一个引擎选择」：有原生宿主就走原生（Hermes 上这是唯一能跑的路），
    // 否则走 WebCrypto；两边都拿不到就是 null —— 此时导出不接线，鲸落备份文件也无法解密。
    const selected = resolvePortableCryptoSelection(archiveCryptoSelection())
    const wiring = describeProtectionArchiveWiring(runtime.container)
    const listSessions = async (): Promise<unknown> => runtime.container?.features.sessions.list()
    if (history === null || selected.crypto === null) {
      return { wiring, history, value: null, listSessions }
    }
    return {
      wiring,
      history,
      listSessions,
      value: {
        history,
        crypto: selected.crypto,
        pack: zipArchive,
        unpack: unzipArchive,
        sha256: async (bytes: Uint8Array) => sha256Hex(bytes),
        newSalt: selected.newSalt ?? newSalt,
        existing: async () => ({
          sessionIds: sessionIdsOf(await listSessions()),
          // 本机没有「附件摘要」查询端口：附件按新增处理（commit 端口按 id upsert，不会写重复行）
          attachments: [],
        }),
        now: () => Date.now(),
        // 旧加密归档（JLPK）的交付出口：主界面不再走导出，保留给折叠区与测试
        deliver: shareDeliver(PORTABLE_MIME_TYPE, '导出聊天记录'),
      },
    }
  }, [runtime.container])

  /** 普通 ZIP 导出的端口：只依赖 history 用例 + ZIP 打包 + 系统分享，不依赖加密引擎 */
  const plainPorts: PlainExportPorts | null = useMemo(
    () =>
      ports.history === null
        ? null
        : {
            history: ports.history,
            pack: zipArchive,
            now: () => Date.now(),
            deliver: shareDeliver(PLAIN_ARCHIVE_MIME, '导出聊天记录'),
          },
    [ports.history],
  )

  const wired = plainPorts !== null
  const importWired = ports.history !== null

  /** 一条提示 → 挂在最近动作的那一行下面 */
  const showNotice = useCallback((tone: 'ok' | 'error', text: string, viewChats = false) => {
    setNotice({ tone, text, hint: null, origin: originRef.current, viewChats })
  }, [])

  const resetFlow = useCallback(() => {
    setPrompt(null)
    setPending(null)
    setPicked(null)
  }, [])

  /** 一条失败 → 人话进 notice，原始原因进诊断区与 console（默认可见文案里没有它）。 */
  const reportFailure = useCallback(
    (code: string, context: UserMessageContext, raw: unknown, classifyAs?: string) => {
      // 诊断（console + 折叠区「最近一次原始错误」）用完整原因；用户可见文案仍按简短原因归类（文案不变）。
      const rawText = rawReasonOf(raw)
      console.warn(`[protection] ${context} 失败 code=${code}：${rawText}`)
      setRawError(`${code}${rawText === '' ? '' : ` | ${rawText}`}`)
      showNotice('error', joinUserMessage(toUserMessage({ code, reason: classifyAs ?? briefReasonOf(raw) }, context)))
      setReceipt(null)
    },
    [showNotice],
  )

  const reportPortableFailure = useCallback(
    (failure: PortableFailure, context: UserMessageContext) => {
      const brief = `${failure.title}${failure.detail === undefined ? '' : `（${failure.detail}）`}`
      reportFailure(
        failure.code,
        context,
        failure.rawDetail === undefined ? brief : `${failure.title}（${failure.rawDetail}）`,
        brief,
      )
    },
    [reportFailure],
  )

  /**
   * 导出所有聊天记录：**不设密码**，点一下直接打成普通 ZIP 并拉起系统分享。
   * 失败走 `toUserMessage`（`empty-export` / `share-unavailable` / 兜底句）；原始原因只进诊断区。
   */
  const onExport = useCallback(() => {
    originRef.current = 'export'
    setNotice(null)
    setReceipt(null)
    setRawError(null)
    if (plainPorts === null) {
      reportFailure('export-failed', 'export', ports.wiring.missing.join('；'))
      return
    }
    if (busyText !== null) {
      return
    }
    setPending(null)
    setPicked(null)
    setPrompt(null)
    setBusyText(COPY.busyExporting)
    void exportPlainArchive(plainPorts)
      .then((result) => {
        if (!result.ok) {
          reportFailure(result.code, 'export', result.raw, result.code)
          return
        }
        setRawError(null)
        setReceipt(
          `已交给系统分享面板：${result.fileName}（${String(result.bytes)} 字节；${String(result.sessions)} 个会话 / ${String(result.attachments)} 个附件；普通 ZIP，未加密）`,
        )
        showNotice('ok', COPY.exportDone)
      })
      .catch((error: unknown) => {
        reportFailure('export-failed', 'export', error)
      })
      .finally(() => {
        setBusyText(null)
      })
  }, [plainPorts, ports, busyText, reportFailure, showNotice])

  /** 拿到字节之后的统一处理：按文件头识别，再分别走鲸落备份文件 / DeepSeek ZIP 两条链路。 */
  const importBytes = useCallback(
    (name: string, bytes: Uint8Array) => {
      const format = detectImportFormat(bytes)
      if (format === 'unknown') {
        reportFailure('unrecognized', 'import', `文件头不是 JLPK1 / ZIP（${String(bytes.length)} 字节）：${name}`)
        return
      }
      if (format === 'jlpk') {
        if (ports.value === null) {
          reportFailure('crypto-unavailable', 'import', ports.wiring.missing.join('；'))
          return
        }
        setPicked({ name, bytes })
        setPrompt({ purpose: 'import', value: '', fileName: name, error: null })
        return
      }
      // DeepSeek 导出的 ZIP：不需要口令，直接解包、校验、生成计划，然后等用户确认
      const history = ports.history
      if (history === null) {
        reportFailure('import-failed', 'import', 'history 用例没装配')
        return
      }
      setBusyText(COPY.busyChecking)
      void (async () => {
        try {
          const entries = await unzipArchive(bytes)
          const inspection = history.inspect(entries)
          const existing = { sessionIds: sessionIdsOf(await ports.listSessions()), attachments: [] }
          const plan = history.plan(inspection, existing, { strategy: 'merge' })
          setPreviewDetail(
            `ZIP 导入预览：${String(inspection.stats.sessions)} 个会话 / ${String(inspection.stats.messages)} 条消息 / ` +
              `${String(inspection.stats.attachments)} 个附件（原件 ${String(inspection.stats.originals)} 个，缺原件 ${String(inspection.stats.missingOriginals)} 个）；策略 merge`,
          )
          setPending({ kind: 'zip', inspection, plan })
        } catch (error) {
          reportFailure(importFailureCodeOf(error), 'import', error)
        } finally {
          setBusyText(null)
        }
      })()
    },
    [ports, reportFailure],
  )

  const onImport = useCallback(() => {
    originRef.current = 'import'
    setNotice(null)
    setReceipt(null)
    setRawError(null)
    if (!importWired) {
      reportFailure('import-failed', 'import', ports.wiring.missing.join('；'))
      return
    }
    if (options.readOnly) {
      reportFailure('read-only', 'import', '只读安全模式下不能导入')
      return
    }
    setBusyText(COPY.busyReading)
    void (async () => {
      try {
        const result = await DocumentPicker.getDocumentAsync({
          // 不按扩展名过滤，也不看扩展名：识别只看文件头（改名后缀照样认得出来）
          type: '*/*',
          copyToCacheDirectory: true,
          multiple: false,
        })
        if (result.canceled || result.assets.length === 0) {
          return
        }
        const asset = result.assets[0]
        if (asset === undefined) {
          return
        }
        // `copyToCacheDirectory: true` 产生的缓存副本：读完（成功或失败）立刻删，不留在缓存里。
        const bytes = await readImportCopyThenDiscard(asset.uri, { read: readUriBytes, remove: removeImportCopy })
        setBusyText(null)
        importBytes(asset.name, bytes)
      } catch (error) {
        console.warn(`[protection] 读取文件失败：${rawReasonOf(error)}`)
        setRawError(`read-file | ${rawReasonOf(error)}`)
        showNotice('error', COPY.readFileFailed)
      } finally {
        setBusyText(null)
      }
    })()
  }, [importWired, ports, options.readOnly, importBytes, reportFailure, showNotice])

  const onImportFromLink = useCallback(
    (url: string) => {
      originRef.current = 'link'
      setNotice(null)
      setRawError(null)
      if (!importWired || busyText !== null) {
        return
      }
      if (options.readOnly) {
        reportFailure('read-only', 'import', '只读安全模式下不能导入')
        return
      }
      // 只收 https://：Android 默认禁止明文 http，放行只会得到一句含糊的「下载没有成功」
      const checked = checkImportLink(url)
      if (!checked.ok) {
        showNotice('error', COPY.linkInvalid)
        return
      }
      const trimmed = checked.url
      setBusyText(COPY.busyDownloading)
      void (async () => {
        try {
          const response = await fetch(trimmed)
          if (!response.ok) {
            setRawError(`download | HTTP ${String(response.status)}`)
            showNotice('error', COPY.linkDownloadFailed)
            return
          }
          const bytes = new Uint8Array(await response.arrayBuffer())
          setBusyText(null)
          importBytes('链接下载', bytes)
        } catch (error) {
          console.warn(`[protection] 下载失败：${rawReasonOf(error)}`)
          setRawError(`download | ${rawReasonOf(error)}`)
          showNotice('error', COPY.linkDownloadFailed)
        } finally {
          setBusyText(null)
        }
      })()
    },
    [importWired, busyText, options.readOnly, importBytes, reportFailure, showNotice],
  )

  const onChangePassphrase = useCallback((text: string) => {
    setPrompt((current) => (current === null ? null : { ...current, value: text, error: null }))
  }, [])

  const onSubmitPassphrase = useCallback(() => {
    if (prompt === null || ports.value === null || busyText !== null) {
      return
    }
    const active = ports.value
    const passphrase = prompt.value
    setNotice(null)
    setReceipt(null)

    if (passphrase.trim() === '') {
      setPrompt({ ...prompt, error: COPY.importPassphraseRequired })
      return
    }
    if (picked === null) {
      setPrompt(null)
      return
    }
    setBusyText(COPY.busyChecking)
    void preparePortableImport({
      ports: active,
      bytes: picked.bytes,
      passphrase,
      strategy: 'merge',
      readOnly: options.readOnly,
    })
      .then((result) => {
        if (!result.ok) {
          if (result.failure.code === 'passphrase-or-tamper') {
            // 密码错：留在密码框里重试（不丢掉已选的文件），原始原因进诊断区
            setRawError(`${result.failure.code} | ${result.failure.title}`)
            setPrompt({ ...prompt, error: IMPORT_MESSAGES.wrongPassphrase })
            return
          }
          reportPortableFailure(result.failure, 'import')
          resetFlow()
          return
        }
        const warnings = result.prepared.preview.warnings.map((warning) => `${warning.code}: ${warning.name}`)
        setPreviewDetail([formatImportPreview(result.prepared.preview), ...warnings].join('\n'))
        setPending({ kind: 'backup', prepared: result.prepared })
        setPrompt(null)
      })
      .catch((error: unknown) => {
        reportFailure(importFailureCodeOf(error), 'import', error)
        resetFlow()
      })
      .finally(() => {
        setBusyText(null)
      })
  }, [prompt, ports, busyText, picked, options.readOnly, reportFailure, reportPortableFailure, resetFlow])

  const onConfirmImport = useCallback(() => {
    if (pending === null || busyText !== null) {
      return
    }
    setBusyText(COPY.busyImporting)

    const done = (added: number, merged: number): void => {
      setRawError(null)
      showNotice('ok', COPY.importDone(added, merged), true)
      setReceipt(null)
      options.onImported()
    }

    if (pending.kind === 'backup') {
      if (ports.value === null) {
        setBusyText(null)
        return
      }
      void commitPortableImport({
        ports: ports.value,
        prepared: pending.prepared,
        // 唯一执行点：点过「确认导入」才构造这个凭据；没确认就没有它
        confirm: { confirmed: true },
      })
        .then((result) => {
          if (!result.ok) {
            reportPortableFailure(result.failure, 'import')
            return
          }
          done(result.added, result.merged)
        })
        .catch((error: unknown) => {
          reportFailure('commit-failed', 'import', error)
        })
        .finally(() => {
          setBusyText(null)
          resetFlow()
        })
      return
    }

    const history = ports.history
    if (history === null) {
      setBusyText(null)
      return
    }
    const { plan, inspection } = pending
    void history
      .commit({ plan, document: inspection.document, originals: inspection.originals })
      .then(() => {
        done(
          plan.sessions.filter((session) => session.action === 'insert').length,
          plan.sessions.filter((session) => session.action === 'merge').length,
        )
      })
      .catch((error: unknown) => {
        // 提交是单个事务：抛错 = 已整体回滚
        reportFailure('commit-failed', 'import', error)
      })
      .finally(() => {
        setBusyText(null)
        resetFlow()
      })
  }, [pending, busyText, ports, options, reportFailure, reportPortableFailure, resetFlow, showNotice])

  const onCancel = useCallback(() => {
    resetFlow()
    setBusyText(null)
  }, [resetFlow])

  const dismissNotice = useCallback(() => setNotice(null), [])

  const confirm: ImportConfirmView | null =
    pending === null
      ? null
      : pending.kind === 'backup'
        ? {
            conversations: pending.prepared.preview.stats.sessions,
            attachments: pending.prepared.preview.stats.attachments,
          }
        : { conversations: pending.inspection.stats.sessions, attachments: pending.inspection.stats.attachments }

  return {
    state: {
      wired,
      importWired,
      missing: ports.wiring.missing,
      busyText,
      origin: originRef.current,
      prompt,
      confirm,
      notice,
      rawError,
      receipt,
      previewDetail,
    },
    onExport,
    onImport,
    onImportFromLink,
    onChangePassphrase,
    onSubmitPassphrase,
    onConfirmImport,
    onCancel,
    dismissNotice,
  }
}
