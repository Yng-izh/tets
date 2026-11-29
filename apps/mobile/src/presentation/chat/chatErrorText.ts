/**
 * 聊天错误 → 用户能行动的人话。
 *
 * 之前界面把 `ChatError.code`（`chat-round-error`）和 HTTP 状态（`HTTP 401`）当正文渲染：
 * 那是诊断信息，不是用户能处理的内容。这里按「用户下一步点哪儿」分类给出标题 + 一句做法，
 * 原始码只用于分类，不再当主文案。
 *
 * 文案固定中文：与旧版界面同语言（`ChatSettingsSheet` 的 `LABELS.zh` 同一口径），
 * 等这一批文案并入主词典时再统一走 i18n。
 */

export interface ChatErrorText {
  readonly title: string
  readonly description: string
}

const contains = (haystack: string, needle: string): boolean => haystack.includes(needle)

/** `HTTP 401` / `chat-round-error` 这类纯诊断串：不该原样给用户看 */
const looksDiagnostic = (text: string): boolean =>
  /^HTTP \d{3}$/i.test(text.trim()) || /^[a-z0-9]+(-[a-z0-9]+)+$/i.test(text.trim())

export const humanizeChatError = (error: {
  readonly code: string
  readonly message: string
}): ChatErrorText => {
  const raw = `${error.code} ${error.message}`.toLowerCase()

  if (contains(raw, '401') || contains(raw, 'unauthorized') || contains(raw, 'invalid api key')) {
    return {
      title: 'API Key 不可用',
      description:
        '当前 Key 无效或已过期。到 设置 → 账户与消费 → 模型来源 重新选一次来源或填一次 Key，再回来重试。',
    }
  }
  if (contains(raw, '403') || contains(raw, 'forbidden')) {
    return {
      title: '这个来源没有这项权限',
      description: '当前 Key 或所选模型不允许这次请求。换一个模型，或到 设置 → 账户与消费 → 模型来源 换一个来源再试。',
    }
  }
  if (contains(raw, '429') || contains(raw, 'rate limit') || contains(raw, 'quota') || contains(raw, 'insufficient')) {
    return {
      title: '请求太频繁或额度用完了',
      description: '等几秒再重试；如果一直这样，到 设置 → 账户与消费 → 额度与卡密 看一下剩余额度。',
    }
  }
  if (
    contains(raw, 'timeout') ||
    contains(raw, 'network') ||
    contains(raw, 'econn') ||
    contains(raw, 'fetch') ||
    contains(raw, 'offline')
  ) {
    return {
      title: '连不上服务端',
      description: '检查网络后点重试；已经发出的内容不会丢。',
    }
  }
  if (/\b5\d\d\b/.test(raw)) {
    return {
      title: '服务端出错了',
      description: '这不像你这边的设置问题，稍后点重试。',
    }
  }
  // 后端已经给了人话（非诊断串）就沿用，别把有用信息换成套话
  if (error.message.trim() !== '' && !looksDiagnostic(error.message)) {
    return {
      title: '这条消息没发出去',
      description: error.message,
    }
  }
  return {
    title: '这条消息没发出去',
    description: '发送过程中断了。内容还在输入框里，点重试再发一次。',
  }
}
