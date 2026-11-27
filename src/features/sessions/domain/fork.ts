import { getVisibleMessages } from '../../../services/chat/pureMessages.js'
import type { Session } from '../../../services/contracts/chat.js'

/** fork 需要的新 id 源；由装配层注入（域不自己造 id，纯层也不许读随机源）。 */
export type SessionIdSource = { next(): string }

/**
 * 会话级分支（fork）：把「源会话当前可见路径上、到 atMessageId 为止」的那一段复制成新会话。
 *
 * 为什么复制的是**可见路径**而不是整棵消息树：分支的语义是「从这里另起一条」。
 * 把没被选中的兄弟版本一起搬过去，新会话里就会出现用户从未选过的历史，
 * 于是「我分出来的是我正在看的那一版」这个承诺就假了。复制可见路径得到的正是用户此刻看到的那段。
 *
 * 为什么消息 id 全部重新生成：消息 id 只在会话内有意义，沿用会让「两个会话里的同一条消息」
 * 在诊断日志与去重口径里无法区分（db.ts 按会话主键存取不会冲突，但日志会）。
 *
 * 为什么 newIds 先算一遍：父子指针要指向**新** id，边生成边拼无法回头引用前一条。
 * 返回 null 表示锚点不在这条路径上，由用例转成 fork-point-not-found（不猜、不降级）。
 */
export const forkSessionFrom = (
  source: Session,
  atMessageId: string | undefined,
  ids: SessionIdSource,
  now: number
): Session | null => {
  const path = getVisibleMessages(source)
  const end = atMessageId === undefined ? path.length - 1 : path.findIndex((item) => item.id === atMessageId)
  if (end < 0 || path.length === 0) {
    return null
  }
  const slice = path.slice(0, end + 1)
  const newIds = slice.map(() => ids.next())
  const messages = slice.map((message, index) => ({
    ...message,
    id: newIds[index] as string,
    parentId: index === 0 ? null : (newIds[index - 1] as string),
    // 末条必须显式清空：`...message` 会把它在源会话里选中的子节点带过来，
    // 留着就成了指向不存在消息的悬空指针（可见路径遍历会在那里断掉）。
    selectedChildId: index === slice.length - 1 ? undefined : newIds[index + 1],
  }))
  return {
    id: ids.next(),
    title: source.title,
    createdAt: now,
    updatedAt: now,
    messages,
    rootMessageId: newIds[0] ?? null,
    // 故意不复制 pinnedAt：置顶是用户对这个会话在**列表里**的选择，新分支要自己决定位置。
    // 同样不复制 archiveExtras：未知归档字段只在归档往返里原样搬运，fork 产出的不是归档。
  }
}
