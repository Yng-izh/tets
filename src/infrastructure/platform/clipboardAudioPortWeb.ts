/**
 * ClipboardAudioPort 的 Web 实现：包住 `navigator.clipboard` 与 `AudioContext`。
 *
 * 宿主注入的理由同 lifecyclePortWeb：单测无 DOM、页面只该有一份实例、能力缺失要能表达成 `null`。
 *
 * 平台事实（11 §6「浏览器能力；权限拒绝返回明确错误」）：
 *   - `navigator.clipboard` 在**非安全上下文**（局域网 http）里是 undefined —— 这不是「权限拒绝」，
 *     是根本没有 API。能力报 blocked / insecure-context，调用抛 CapabilityError。
 *   - 音频受自动播放策略约束：没有用户手势时 `resume()` 可能一直挂着。这里的做法是给 resume 一个
 *     预算，超预算即抛 `autoplay-blocked` —— **不挂死调用方，也不假装播过了**。
 */
import {
  CLIPBOARD_AUDIO_PORT,
  ClipboardAudioError,
  classifyAudioFailure,
  classifyClipboardFailure,
  type AudioCue,
  type ClipboardAudioPort,
} from './clipboardAudioPort.js'
import {
  capabilityAvailable,
  capabilityBlocked,
  capabilityDegraded,
  requireCapability,
  type Capability,
} from './capability.js'

/** 剪贴板宿主的真实来源（navigator.clipboard / Expo Clipboard） */
export type ClipboardHost = {
  writeText(text: string): Promise<void>
  readText(): Promise<string>
}

/** 提示音宿主（AudioContext / Expo Audio） */
export type AudioHost = {
  play(cue: AudioCue): Promise<void>
}

export type WebClipboardAudioOptions = {
  /** undefined = 用浏览器默认；null = 宿主没有剪贴板能力（阻断） */
  clipboard?: ClipboardHost | null
  /** undefined = 用浏览器默认；null = 宿主没有音频能力（音频能力报 blocked，剪贴板仍可用） */
  audio?: AudioHost | null
  /** 非安全上下文（http 页面）：剪贴板 API 语义上是「不存在」，不是「被拒」 */
  insecure?: boolean
}

/** AudioContext 的构造器形状（`webkitAudioContext` 是老 WebView 的前缀名） */
type AudioContextLike = {
  state: string
  currentTime: number
  destination: unknown
  resume(): Promise<void>
  close(): Promise<void>
  createOscillator(): {
    frequency: { value: number }
    type: string
    connect(target: unknown): void
    start(): void
    stop(when: number): void
  }
  createGain(): { gain: { value: number }; connect(target: unknown): void }
}

const audioContextCtor = (): (new () => AudioContextLike) | null => {
  const scope = globalThis as {
    AudioContext?: new () => AudioContextLike
    webkitAudioContext?: new () => AudioContextLike
  }
  return scope.AudioContext ?? scope.webkitAudioContext ?? null
}

/** 浏览器默认剪贴板宿主；`navigator.clipboard` 不存在时返回 null（能力阻断） */
export const browserClipboardHost = (): ClipboardHost | null => {
  const nav = (globalThis as { navigator?: { clipboard?: { writeText?: unknown; readText?: unknown } } })
    .navigator
  const clipboard = nav?.clipboard
  if (clipboard === undefined) {
    return null
  }
  const { writeText, readText } = clipboard
  if (typeof writeText !== 'function' || typeof readText !== 'function') {
    return null
  }
  return {
    writeText: (text) => (writeText as (value: string) => Promise<void>).call(clipboard, text),
    readText: () => (readText as () => Promise<string>).call(clipboard),
  }
}

/** 每个提示音的频率与时长（毫秒）。语义在端口层，音色在这里 */
const CUE_TONE: Record<AudioCue, { frequency: number; durationMs: number }> = {
  'copy-done': { frequency: 880, durationMs: 90 },
  'copy-failed': { frequency: 320, durationMs: 160 },
  notify: { frequency: 660, durationMs: 70 },
}

/** 等 resume() 的预算：超时按「自动播放被拦」处理，不让调用方无限等待 */
const RESUME_BUDGET_MS = 2000

const withBudget = async <T>(work: Promise<T>, ms: number): Promise<T | 'budget-exceeded'> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<'budget-exceeded'>((resolve) => {
    timer = setTimeout(() => resolve('budget-exceeded'), ms)
  })
  try {
    return await Promise.race([work, budget])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

const playTone = async (cue: AudioCue): Promise<void> => {
  const Ctor = audioContextCtor()
  if (Ctor === null) {
    throw new ClipboardAudioError('unsupported', 'no AudioContext in this host')
  }
  const tone = CUE_TONE[cue]
  const context = new Ctor()
  try {
    if (context.state === 'suspended') {
      const resumed = await withBudget(context.resume(), RESUME_BUDGET_MS)
      if (resumed === 'budget-exceeded') {
        throw new ClipboardAudioError('autoplay-blocked', '音频被自动播放策略挂起：需要用户手势后才能播')
      }
    }
    const oscillator = context.createOscillator()
    const gain = context.createGain()
    gain.gain.value = 0.08
    oscillator.type = 'sine'
    oscillator.frequency.value = tone.frequency
    oscillator.connect(gain)
    gain.connect(context.destination)
    oscillator.start()
    oscillator.stop(context.currentTime + tone.durationMs / 1000)
    // 已经排进音频队列：等到时长结束再 resolve，保证「resolve 之后声音确实响过了」
    await new Promise<void>((resolve) => {
      setTimeout(resolve, tone.durationMs)
    })
  } finally {
    await context.close()
  }
}

/** 浏览器默认音频宿主；宿主没有 AudioContext 时返回 null（音频能力阻断，剪贴板不受影响） */
export const browserAudioHost = (): AudioHost | null =>
  audioContextCtor() === null ? null : { play: (cue) => playTone(cue) }

export const createWebClipboardAudioPort = (
  options: WebClipboardAudioOptions = {}
): ClipboardAudioPort => {
  const insecure = options.insecure === true
  const clipboard = options.clipboard === undefined ? browserClipboardHost() : options.clipboard
  const audio = options.audio === undefined ? browserAudioHost() : options.audio
  const clipboardCapability = (): Capability => {
    if (clipboard === null) {
      return insecure
        ? capabilityBlocked('insecure-context', '剪贴板需要在 https 或 localhost 下使用（当前页不是安全上下文）')
        : capabilityBlocked('missing-bridge', '当前宿主没有剪贴板 API')
    }
    return capabilityAvailable()
  }
  const audioCapability = (): Capability => {
    if (audio === null) {
      return capabilityBlocked('missing-bridge', '当前宿主没有音频播放能力；提示音不播放，其余功能不受影响')
    }
    return capabilityAvailable()
  }
  const requireHost = <T>(value: T | null, capability: Capability): T => {
    requireCapability(CLIPBOARD_AUDIO_PORT, capability)
    // requireCapability 已排除 blocked；这里的判断是为了不写非空断言
    if (value === null) {
      throw new ClipboardAudioError('unsupported', 'clipboard/audio host is not injected')
    }
    return value
  }
  return {
    capability: () => ({ clipboard: clipboardCapability(), audio: audioCapability() }),
    async writeText(text) {
      const host = requireHost(clipboard, clipboardCapability())
      try {
        await host.writeText(text)
      } catch (error) {
        throw classifyClipboardFailure(error)
      }
    },
    async readText() {
      const host = requireHost(clipboard, clipboardCapability())
      try {
        return await host.readText()
      } catch (error) {
        throw classifyClipboardFailure(error)
      }
    },
    async playCue(cue) {
      const host = requireHost(audio, audioCapability())
      try {
        await host.play(cue)
      } catch (error) {
        throw classifyAudioFailure(error)
      }
    },
  }
}

/**
 * 权限被系统拒绝时的能力标注（由组合根在 `navigator.permissions.query` 之后告知）。
 * 为什么仍算 degraded 而不是 blocked：权限可能被用户随时改回，写入本身会给出 `denied` 错误，
 * 界面据此显示「去设置里开权限」比整块功能消失更可操作。
 */
export const clipboardPermissionCapability = (state: 'granted' | 'denied' | 'prompt'): Capability =>
  state === 'denied'
    ? capabilityDegraded('permission-denied', '系统已拒绝剪贴板权限：复制会失败，请到系统设置里打开')
    : capabilityAvailable()
