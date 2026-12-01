/**
 * 「数据管理」页的 React 侧状态：选文件 / 选方式 / 进度 / 结果文案。
 *
 * 这里只做流程编排与错误翻译，真正的校验与写入在 `dataManagementRuntime.ts` 与
 * `features.history.*`（保护点、限额、事务都在那边，UI 不重复判断）。
 *
 * 为什么按钮现在才「点得动」：之前那一页的四颗按钮是硬编码 `disabled`，
 * 而 `features.history` / `features.sessions` 早就装配在容器里了 —— 缺的只是这一段。
 *
 * 平台能力一律经 `@jingluo/infrastructure/filesystem/native`（`readUriBytes` / `writeCacheBytes`）：
 * 屏幕不认识 `expo-file-system` —— 门禁 `MONO-PLATFORM-ISOLATION` 只允许平台库出现在
 * `packages/infrastructure/src/filesystem/native.ts`。
 */
import * as DocumentPicker from 'expo-document-picker'
import * as Sharing from 'expo-sharing'
import { useCallback, useMemo, useState } from 'react'
import { Alert } from 'react-native'

import { readUriBytes, writeCacheBytes } from '@jingluo/infrastructure/filesystem/native'

import { useShellRuntime } from '../../shell/providers.js'
import { unzipArchive, zipArchive } from './archiveZip.js'
import type { DataManagementPorts, ImportMode } from './dataManagementRuntime.js'
import {
  describeArchiveError,
  exportFileName,
  IMPORT_MODE_LABEL,
  runArchiveExport,
  runArchiveImport,
} from './dataManagementRuntime.js'

/** 结果横幅：`tone` 决定颜色，`text` 已经是给人读的整句 */
export interface DataActionStatus {
  readonly tone: 'ok' | 'error' | 'busy'
  readonly text: string
}

export interface DataManagementApi {
  /** 容器里两份能力都在才为 true；缺了按钮该置灰并说清原因 */
  readonly ready: boolean
  readonly busy: boolean
  readonly status: DataActionStatus | null
  /** 上传 ZIP 导入 */
  readonly importFromFile: () => void
  /** 从链接导入（URL 指向 ZIP） */
  readonly importFromLink: (url: string) => void
  /** 导出全部会话并调用系统分享 / 保存 */
  readonly exportAll: () => void
  readonly clearStatus: () => void
  /** 当前会话 ID（页面用来判断「有没有东西可导出」） */
  readonly sessionCount: number | null
  readonly setSessionCount: (count: number | null) => void
}

type ContainerLike = {
  readonly features?: {
    readonly history?: Partial<DataManagementPorts['history']>
    readonly sessions?: Partial<DataManagementPorts['sessions']>
  } | null
}

const asPorts = (container: unknown): DataManagementPorts | null => {
  const features = (container as ContainerLike | null)?.features
  const history = features?.history
  const sessions = features?.sessions
  if (history === undefined || history === null || sessions === undefined || sessions === null) {
    return null
  }
  if (
    typeof history.export !== 'function' ||
    typeof history.inspect !== 'function' ||
    typeof history.plan !== 'function' ||
    typeof history.commit !== 'function' ||
    typeof sessions.list !== 'function'
  ) {
    return null
  }
  return { history: history as DataManagementPorts['history'], sessions: sessions as DataManagementPorts['sessions'] }
}

export const useDataManagement = (): DataManagementApi => {
  const runtime = useShellRuntime()
  const ports = useMemo(() => asPorts(runtime.container), [runtime.container])
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<DataActionStatus | null>(null)
  const [sessionCount, setSessionCount] = useState<number | null>(null)

  const clearStatus = useCallback(() => setStatus(null), [])

  /** 三种导入方式让用户自己选（旧版是先选方式再导，这里顺序一致） */
  const pickMode = useCallback((onPick: (mode: ImportMode) => void) => {
    // Alert 的三按钮上限正好够用；取消不写入任何数据。
    Alert.alert('选择导入方式', '这个备份包里的会话与本机已有会话冲突时怎么处理？', [
      { text: '取消', style: 'cancel' },
      { text: IMPORT_MODE_LABEL.merge, onPress: () => onPick('merge') },
      { text: IMPORT_MODE_LABEL.skip, onPress: () => onPick('skip') },
      { text: IMPORT_MODE_LABEL.replace, onPress: () => onPick('replace') },
    ])
  }, [])

  const doImport = useCallback(
    async (bytes: Uint8Array, mode: ImportMode) => {
      if (ports === null) {
        return
      }
      setBusy(true)
      setStatus({ tone: 'busy', text: '正在解析备份包…' })
      try {
        const entries = await unzipArchive(bytes)
        const outcome = await runArchiveImport(ports, entries, mode)
        // 计数一律取自计划的 action（新增 = insert，合并 = merge，覆盖 = replace），不拿「包里有几个会话」冒充「新增了几个」。
        setStatus({
          tone: 'ok',
          text: `导入完成：新增 ${outcome.added} 个会话、合并 ${outcome.merged} 个、覆盖 ${outcome.replaced} 个、跳过 ${outcome.skipped} 个已存在会话；${outcome.attachments} 个附件原件。`,
        })
        setSessionCount(null)
      } catch (error) {
        setStatus({ tone: 'error', text: `导入失败：${describeArchiveError(error)}` })
      } finally {
        setBusy(false)
      }
    },
    [ports],
  )

  const importFromFile = useCallback(() => {
    if (ports === null || busy) {
      return
    }
    setStatus(null)
    void (async () => {
      try {
        const picked = await DocumentPicker.getDocumentAsync({
          type: ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
          copyToCacheDirectory: true,
          multiple: false,
        })
        if (picked.canceled || picked.assets.length === 0) {
          return
        }
        const asset = picked.assets[0]
        if (asset === undefined) {
          return
        }
        const bytes = await readUriBytes(asset.uri)
        pickMode((mode) => {
          void doImport(bytes, mode)
        })
      } catch (error) {
        setStatus({ tone: 'error', text: `读取文件失败：${describeArchiveError(error)}` })
      }
    })()
  }, [busy, doImport, pickMode, ports])

  const importFromLink = useCallback(
    (url: string) => {
      if (ports === null || busy) {
        return
      }
      const trimmed = url.trim()
      if (!/^https?:\/\//i.test(trimmed)) {
        setStatus({ tone: 'error', text: '链接必须以 http:// 或 https:// 开头。' })
        return
      }
      setStatus({ tone: 'busy', text: '正在下载备份包…' })
      void (async () => {
        try {
          const response = await fetch(trimmed)
          if (!response.ok) {
            setStatus({ tone: 'error', text: `下载失败：服务器返回 ${response.status}。` })
            return
          }
          const bytes = new Uint8Array(await response.arrayBuffer())
          pickMode((mode) => {
            void doImport(bytes, mode)
          })
        } catch (error) {
          setStatus({ tone: 'error', text: `下载失败：${describeArchiveError(error)}` })
        }
      })()
    },
    [busy, doImport, pickMode, ports],
  )

  const exportAll = useCallback(() => {
    if (ports === null || busy) {
      return
    }
    setBusy(true)
    setStatus({ tone: 'busy', text: '正在打包全部会话…' })
    void (async () => {
      try {
        const outcome = await runArchiveExport(ports)
        if (outcome.entries.length === 0) {
          setStatus({ tone: 'error', text: '当前没有可导出的对话。' })
          return
        }
        const zipBytes = await zipArchive(outcome.entries)
        const name = exportFileName(new Date())
        const uri = await writeCacheBytes(name, zipBytes)
        const available = await Sharing.isAvailableAsync()
        if (available) {
          await Sharing.shareAsync(uri, { mimeType: 'application/zip', dialogTitle: '导出历史对话' })
        }
        // 缺原件是合法状态，但必须说明，不能让人以为「全部导出了」
        const missing =
          outcome.missingAttachments > 0 ? `；${outcome.missingAttachments} 个附件原件缺失，只写了元数据` : ''
        setStatus({
          tone: 'ok',
          text: available
            ? `导出完成：${outcome.sessions} 个会话${missing}。`
            : `导出完成并已保存到应用缓存：${name}${missing}（本机没有可用的分享面板，文件在缓存目录）。`,
        })
      } catch (error) {
        setStatus({ tone: 'error', text: `导出失败：${describeArchiveError(error)}` })
      } finally {
        setBusy(false)
      }
    })()
  }, [busy, ports])

  return {
    ready: ports !== null,
    busy,
    status,
    importFromFile,
    importFromLink,
    exportAll,
    clearStatus,
    sessionCount,
    setSessionCount,
  }
}
