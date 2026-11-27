/**
 * ClipboardAudioPort —— 剪贴板与提示音的统一端口（11 §6「Clipboard / Audio」）。
 *
 * 为什么把两件事放一个端口：它们共用同一条失败语义 —— **权限被拒必须返回明确错误**，
 * 而不是「什么都没发生」或「返回 true」。旧代码 `utils/clipboard.ts` 在权限受限时走
 * `document.execCommand('copy')` 兜底并回一个 boolean；那个 boolean 到了 UI 层有两种用法
 * （有的地方当成功直接提示「已复制」），这就是 11 §6 要堵的假成功。
 *
 * 本端口的口径：
 *   - `writeText` / `readText` / `playCue` **成功即 resolve，失败即抛**（{@link ClipboardAudioError}）。
 *     没有 boolean 返回值 —— 也就没有「true 但其实没写成」这条路。
 *   - 权限被拒 → `kind: 'denied'`；浏览器没有这个 API（非安全上下文 / 老 WebView）→ 能力 blocked；
 *     音频被自动播放策略拦下 → `kind: 'autoplay-blocked'`（这跟权限拒绝是两种现场，用户可执行的动作不同）。
 */
import type { Capability } from './capability.js'

export const CLIPBOARD_AUDIO_PORT = 'clipboardAudioPort'

export type ClipboardAudioErrorKind =
  /** 系统/用户拒绝了权限（剪贴板读写、音频播放） */
  | 'denied'
  /** 宿主没有这个 API（非安全上下文、老 WebView、未注入宿主） */
  | 'unsupported'
  /** 音频被自动播放策略挂起：需要用户手势后才能播 */
  | 'autoplay-blocked'
  /** 播放中途失败（解码 / 设备被占用） */
  | 'playback-failed'

export class ClipboardAudioError extends Error {
  readonly kind: ClipboardAudioErrorKind

  constructor(kind: ClipboardAudioErrorKind, message: string, cause?: unknown) {
    // 同 FilePortError：不传 `super(message, { cause })`，那是 Chrome 93+，项目最低 WebView 是 83
    super(message)
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause
    }
    this.name = 'ClipboardAudioError'
    this.kind = kind
  }
}

/** 提示音的种类（不是音色参数：音色由适配器决定，上层只表达语义） */
export type AudioCue = 'copy-done' | 'copy-failed' | 'notify'

export type ClipboardAudioCapability = {
  readonly clipboard: Capability
  readonly audio: Capability
}

export interface ClipboardAudioPort {
  capability(): ClipboardAudioCapability
  /** 成功 resolve；权限拒绝抛 `denied`，能力缺失抛 CapabilityError。绝不返回 boolean */
  writeText(text: string): Promise<void>
  /** 剪贴板为空返回空串（那是合法结果，不是失败）；权限拒绝抛 `denied` */
  readText(): Promise<string>
  /** 播放一个提示音；被自动播放策略拦下抛 `autoplay-blocked` */
  playCue(cue: AudioCue): Promise<void>
}

const errorNameOf = (error: unknown): string => {
  const name = (error as { name?: unknown } | null)?.name
  return typeof name === 'string' ? name : ''
}

const isDenial = (name: string): boolean => name === 'NotAllowedError' || name === 'SecurityError'
const isUnsupported = (name: string): boolean =>
  name === 'NotSupportedError' || name === 'ReferenceError' || name === 'TypeError'

/**
 * 剪贴板失败归类。
 *
 * 判据不是「抛了什么」，而是「用户能做什么」：NotAllowed/Security → 权限；NotSupported/缺 API →
 * 宿主不支持；其余按 unsupported 兜底 —— 宁可说「这个环境不支持」，也不要把未知失败说成「已复制」。
 */
export const classifyClipboardFailure = (error: unknown): ClipboardAudioError => {
  if (error instanceof ClipboardAudioError) {
    return error
  }
  const name = errorNameOf(error)
  const message = error instanceof Error ? error.message : String(error)
  if (isDenial(name)) {
    return new ClipboardAudioError('denied', `clipboard permission denied: ${message}`, error)
  }
  if (isUnsupported(name)) {
    return new ClipboardAudioError('unsupported', `clipboard unavailable: ${message}`, error)
  }
  return new ClipboardAudioError('unsupported', `clipboard failed: ${message}`, error)
}

/** 音频失败归类：NotAllowed → 自动播放策略；其余 → 播放失败（两种现场给用户的下一步不一样） */
export const classifyAudioFailure = (error: unknown): ClipboardAudioError => {
  if (error instanceof ClipboardAudioError) {
    return error
  }
  const name = errorNameOf(error)
  const message = error instanceof Error ? error.message : String(error)
  if (isDenial(name)) {
    return new ClipboardAudioError('autoplay-blocked', `audio blocked by autoplay policy: ${message}`, error)
  }
  if (isUnsupported(name)) {
    return new ClipboardAudioError('unsupported', `audio unavailable: ${message}`, error)
  }
  return new ClipboardAudioError('playback-failed', `audio playback failed: ${message}`, error)
}

/** 端口对象上允许出现的方法名（合同测试据此拒绝「写入返回 boolean」这类假成功签名） */
export const CLIPBOARD_AUDIO_PORT_METHODS: readonly string[] = ['capability', 'writeText', 'readText', 'playCue']
