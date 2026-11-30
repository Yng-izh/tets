/**
 * 数据保护屏 · 加密归档面板的 React 侧胶水（P0-07）。
 *
 * 分工（三层，各自可单独读）：
 *   · `portableArchive.ts`：容器格式、加解密、校验、预览、确认后写库 —— 纯函数，可在 `node --test` 断言；
 *   · **本文件**：把真实端口接起来（`features.history` / 备份加密端口 / fflate ZIP / 摘要 /
 *     文件选择器 / 系统分享），并持有「口令输入 → 预览 → 确认」的界面状态；
 *   · `ProtectionScreen.tsx`：只负责把状态画出来。
 *
 * 三条纪律：
 *   1. **只在用户主动操作时发生**：没有定时器、没有后台任务、没有任何上传路径 —— 整条链路只有
 *      「点导出 + 当场输入口令」和「点导入 + 选文件 + 输口令 + 确认」两个入口；
 *   2. **口令不落盘**：只活在 React 状态里，导出/导入各用一次，用完即清（切换面板也清）；
 *   3. **接线状态如实**：`wired` 由真实端口算出来（缺 `history` / 缺 WebCrypto / 缺 ZIP / 缺分享
 *      出口各报各的），界面据此禁用按钮并逐条说明缺什么 —— 绝不写死 true。
 */
import * as DocumentPicker from 'expo-document-picker'
import * as Sharing from 'expo-sharing'
import { useCallback, useMemo, useState } from 'react'

import type { NativeAesGcmHost } from '@jingluo/infrastructure/crypto/native'
import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import { readUriBytes, writeCacheBytes } from '@jingluo/infrastructure/filesystem/native'

import { createQuickCryptoHost } from '../../infrastructure/platform/native/quickCryptoNative.js'
import { createMobileBackupCrypto } from '../../shell/adapters/dataProtectionDeps.js'
import { useShellRuntime } from '../../shell/providers.js'
import { unzipArchive, zipArchive } from '../settings/archiveZip.js'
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
  exportPortableArchive,
  formatExportReceipt,
  formatImportPreview,
  formatImportReceipt,
  PORTABLE_MIME_TYPE,
  preparePortableImport,
  resolvePortableFailure,
} from './portableArchive.js'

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
  readonly text: string
  /** 失败时的可执行建议（成功态为 null） */
  readonly hint: string | null
}

/** 口令输入阶段。`picked` 只有导入方向有（先选文件再要口令）。 */
export interface ProtectionArchivePrompt {
  readonly purpose: 'export' | 'import'
  readonly value: string
  readonly fileName: string | null
  readonly error: string | null
}

export interface ProtectionArchiveState {
  /** 真实接线状态（由端口算出来，不是常量） */
  readonly wired: boolean
  readonly missing: readonly string[]
  readonly busyText: string | null
  readonly prompt: ProtectionArchivePrompt | null
  readonly previewText: string | null
  readonly previewWarnings: readonly string[]
  readonly receipt: string | null
  readonly notice: ProtectionArchiveNotice | null
}

export interface ProtectionArchiveApi {
  readonly state: ProtectionArchiveState
  readonly onExport: () => void
  readonly onImport: () => void
  readonly onChangePassphrase: (text: string) => void
  readonly onSubmitPassphrase: () => void
  readonly onConfirmImport: () => void
  readonly onCancel: () => void
  readonly dismissNotice: () => void
}

const translateFailure = (failure: PortableFailure, translate: (key: string) => string): ProtectionArchiveNotice => {
  const resolved = resolvePortableFailure(failure, translate)
  return {
    tone: 'error',
    text: failure.detail === undefined ? resolved.title : `${resolved.title}（${failure.detail}）`,
    hint: resolved.hint,
  }
}

export interface UseProtectionArchiveOptions {
  /** 当前是否只读安全模式（只读时禁止导入，导出不受影响） */
  readonly readOnly: boolean
  readonly translate: (key: string) => string
  /** 导入成功后的重读钩子（会话数变了，保护状态要重算） */
  readonly onImported: () => void
}

export const useProtectionArchive = (options: UseProtectionArchiveOptions): ProtectionArchiveApi => {
  const runtime = useShellRuntime()
  const [busyText, setBusyText] = useState<string | null>(null)
  const [prompt, setPrompt] = useState<ProtectionArchivePrompt | null>(null)
  const [prepared, setPrepared] = useState<PortablePreparedImport | null>(null)
  const [receipt, setReceipt] = useState<string | null>(null)
  const [notice, setNotice] = useState<ProtectionArchiveNotice | null>(null)
  const [picked, setPicked] = useState<{ readonly name: string; readonly bytes: Uint8Array } | null>(null)

  /** 装配真实端口；任何一项缺失都不塞假实现（缺就是缺，界面照实说） */
  const ports = useMemo(() => {
    const history = asHistory(runtime.container)
    // 加密端口来自「与本地备份同一个引擎选择」：有原生宿主就走原生（Hermes 上这是唯一能跑的路），
    // 否则走 WebCrypto；两边都拿不到就是 null —— 此时不接线，界面如实禁用并说明原因。
    const selected = resolvePortableCryptoSelection(archiveCryptoSelection())
    const wiring = describeProtectionArchiveWiring(runtime.container)
    if (history === null || selected.crypto === null) {
      return { wiring, value: null }
    }
    return {
      wiring,
      value: {
        history,
        crypto: selected.crypto,
        pack: zipArchive,
        unpack: unzipArchive,
        sha256: async (bytes: Uint8Array) => sha256Hex(bytes),
        newSalt: selected.newSalt ?? newSalt,
        existing: async () => ({
          sessionIds: sessionIdsOf(await runtime.container?.features.sessions.list()),
          // 本机没有「附件摘要」查询端口：附件按新增处理（commit 端口按 id upsert，不会写重复行）
          attachments: [],
        }),
        now: () => Date.now(),
        deliver: async (bytes: Uint8Array, fileName: string) => {
          const uri = await writeCacheBytes(fileName, bytes)
          const available = await Sharing.isAvailableAsync()
          if (!available) {
            return { ok: false as const, reason: `本机没有系统分享面板；字节只落在应用缓存 ${fileName}（会被系统清理）` }
          }
          await Sharing.shareAsync(uri, { mimeType: PORTABLE_MIME_TYPE, dialogTitle: '导出加密归档' })
          return { ok: true as const, uri }
        },
      },
    }
  }, [runtime.container])

  const wired = ports.wiring.wired

  const resetFlow = useCallback(() => {
    setPrompt(null)
    setPrepared(null)
    setPicked(null)
  }, [])

  const fail = useCallback(
    (failure: PortableFailure) => {
      setNotice(translateFailure(failure, options.translate))
      setReceipt(null)
    },
    [options.translate],
  )

  const onExport = useCallback(() => {
    setNotice(null)
    setReceipt(null)
    if (!wired || ports.value === null) {
      setNotice({
        tone: 'error',
        text: '加密归档导出没有接线，本版不会假装导出成功。',
        hint: ports.wiring.missing.join('；'),
      })
      return
    }
    setPrepared(null)
    setPicked(null)
    setPrompt({ purpose: 'export', value: '', fileName: null, error: null })
  }, [wired, ports])

  const onImport = useCallback(() => {
    setNotice(null)
    setReceipt(null)
    if (!wired || ports.value === null) {
      setNotice({
        tone: 'error',
        text: '加密归档导入没有接线，本版不会跑一次注定失败的校验。',
        hint: ports.wiring.missing.join('；'),
      })
      return
    }
    if (options.readOnly) {
      setNotice({ tone: 'error', text: '只读安全模式下不能导入：导入会覆盖现场。', hint: '先退出安全模式（重启应用、修好存储问题）再试；本机数据没有被改动。' })
      return
    }
    setBusyText('正在打开文件选择器…')
    void (async () => {
      try {
        const result = await DocumentPicker.getDocumentAsync({
          // 不按扩展名过滤：用户可能把 .jlpk 改名，容器校验会给出「不是本 App 的加密归档」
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
        const bytes = await readUriBytes(asset.uri)
        setPicked({ name: asset.name, bytes })
        setPrompt({ purpose: 'import', value: '', fileName: asset.name, error: null })
      } catch (error) {
        setNotice({
          tone: 'error',
          text: `读取文件失败：${error instanceof Error ? error.message : String(error)}`,
          hint: '文件可能不在本地了（或被系统清理），重新选一次。本机数据没有被改动。',
        })
      } finally {
        setBusyText(null)
      }
    })()
  }, [wired, ports, options.readOnly])

  const onChangePassphrase = useCallback((text: string) => {
    setPrompt((current) => (current === null ? null : { ...current, value: text, error: null }))
  }, [])

  const onSubmitPassphrase = useCallback(() => {
    if (prompt === null || ports.value === null || busyText !== null) {
      return
    }
    const active = ports.value
    const passphrase = prompt.value
    if (passphrase.trim() === '') {
      setPrompt({ ...prompt, error: '口令不能为空' })
      return
    }
    setNotice(null)
    setReceipt(null)

    if (prompt.purpose === 'export') {
      setBusyText('正在打包并加密…（PBKDF2 派生需要一点时间）')
      void exportPortableArchive({ ports: active, passphrase })
        .then((result) => {
          if (!result.ok) {
            fail(result.failure)
            return
          }
          setReceipt(formatExportReceipt(result.receipt))
          setNotice({
            tone: 'ok',
            text: `已交给系统分享面板：${result.receipt.fileName}`,
            hint: '是否保存成功、保存在哪里由系统面板与你决定；本机没有上传任何内容。',
          })
        })
        .catch((error: unknown) => {
          setNotice({
            tone: 'error',
            text: `导出失败：${error instanceof Error ? error.message : String(error)}`,
            hint: '本机数据没有被改动；可以再试一次。',
          })
        })
        .finally(() => {
          setBusyText(null)
          resetFlow()
        })
      return
    }

    if (picked === null) {
      setPrompt({ ...prompt, error: '还没有选中文件' })
      return
    }
    setBusyText('正在校验容器、解密并核对摘要…（PBKDF2 派生需要一点时间）')
    void preparePortableImport({
      ports: active,
      bytes: picked.bytes,
      passphrase,
      strategy: 'merge',
      readOnly: options.readOnly,
    })
      .then((result) => {
        if (!result.ok) {
          fail(result.failure)
          resetFlow()
          return
        }
        setPrepared(result.prepared)
        setPrompt(null)
      })
      .catch((error: unknown) => {
        setNotice({
          tone: 'error',
          text: `校验失败：${error instanceof Error ? error.message : String(error)}`,
          hint: '本机数据没有被改动。',
        })
        resetFlow()
      })
      .finally(() => {
        setBusyText(null)
      })
  }, [prompt, ports, busyText, picked, options.readOnly, fail, resetFlow])

  const onConfirmImport = useCallback(() => {
    if (prepared === null || ports.value === null || busyText !== null) {
      return
    }
    setBusyText('正在写入本机（事务提交，失败会整体回滚）…')
    void commitPortableImport({
      ports: ports.value,
      prepared,
      // 唯一执行点：点过「确认导入」才构造这个凭据；没确认就没有它
      confirm: { confirmed: true },
    })
      .then((result) => {
        if (!result.ok) {
          fail(result.failure)
          return
        }
        setNotice({ tone: 'ok', text: formatImportReceipt(result), hint: null })
        setReceipt(null)
        options.onImported()
      })
      .catch((error: unknown) => {
        setNotice({
          tone: 'error',
          text: `导入失败：${error instanceof Error ? error.message : String(error)}`,
          hint: '事务已回滚，本机数据没有被改动。',
        })
      })
      .finally(() => {
        setBusyText(null)
        resetFlow()
      })
  }, [prepared, ports, busyText, options, fail, resetFlow])

  const onCancel = useCallback(() => {
    resetFlow()
    setBusyText(null)
  }, [resetFlow])

  const dismissNotice = useCallback(() => setNotice(null), [])

  const previewText = prepared === null ? null : formatImportPreview(prepared.preview)
  const previewWarnings =
    prepared === null
      ? []
      : prepared.preview.warnings.map((warning) =>
          warning.code === 'original-missing'
            ? `附件「${warning.name}」没有带原件：导入后只写元数据（不伪造字节）`
            : `附件「${warning.name}」没有记录摘要：导入后无法校验（不现编摘要）`,
        )

  return {
    state: {
      wired,
      missing: ports.wiring.missing,
      busyText,
      prompt,
      previewText,
      previewWarnings,
      receipt,
      notice,
    },
    onExport,
    onImport,
    onChangePassphrase,
    onSubmitPassphrase,
    onConfirmImport,
    onCancel,
    dismissNotice,
  }
}
