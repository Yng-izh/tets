/**
 * F01–F15 用例容器的装配 —— 把 `featurePorts.ts` 检查过的端口分组，逐个包成界面能直接调的容器。
 *
 * 这一层**不做业务**：不判状态、不兜底、不缓存。每个方法都是「把注入的依赖原样递给公开用例」，
 * 这样：
 *   · 页面永远拿不到裸端口，也就写不出「自己拼一个仓储再存一遍」的第二条真源（D01/D03）；
 *   · 用例签名一改，这里编译期就红（参数类型全部用 `Parameters<typeof 公开用例>` 推出来）；
 *   · 单测可以用 fake 端口把整套装配跑起来，不需要真机、不需要 expo。
 *
 * data-protection（F15）的 `detect()` 不在这里：它要读迁移模块的状态文件与第二见证人，
 * 属于「装配层把两套端口接到一起」，留在 composeRoot 里显式写出来。
 */
import { createAccountsService } from '../../../../src/features/accounts/index.js'
import { listAnnouncements, markAnnouncementRead } from '../../../../src/features/announcements/index.js'
import {
  addAttachment,
  parseAttachment,
  releaseAttachments,
  resolveAttachment,
  uploadAttachment,
} from '../../../../src/features/attachments/index.js'
import { continueRound, regenerateRound, sendRound, stopRound } from '../../../../src/features/chat/index.js'
import {
  backupNow,
  getProtectionStatus,
  inspectRecoveryPoint,
  listRecoveryPoints,
  restoreRecoveryPoint,
} from '../../../../src/features/data-protection/index.js'
import { previewFeedback, submitFeedback } from '../../../../src/features/feedback/index.js'
import { commitImport, exportHistory, inspectArchive, mergeSessions, planImport } from '../../../../src/features/history/index.js'
import { clearSession, recall, update as updateMemory } from '../../../../src/features/memory/index.js'
import {
  appendMessage,
  applyEvent,
  branchOf,
  editMessage,
  selectMessageVersion,
  settleReply,
} from '../../../../src/features/messages/index.js'
import {
  currentSelection,
  listSources,
  probe,
  resolveCapabilities,
  resolveTarget,
  select as selectModel,
} from '../../../../src/features/models/index.js'
import { createPurchasesService } from '../../../../src/features/purchases/index.js'
import {
  deleteSession,
  forkSession,
  groupSessions,
  listSessions,
  openSession,
  renameSession,
} from '../../../../src/features/sessions/index.js'
import { get as readSetting, restoreDefault as resetSetting, update as writeSetting } from '../../../../src/features/settings/index.js'
import { checkForUpdate, evaluateUpdate, openUpdate, resolveUpdateChannel } from '../../../../src/features/updates/index.js'
import { createWalletService } from '../../../../src/features/wallet/index.js'
import type { FeaturePorts } from './featurePorts.js'

export type FeatureContainers = ReturnType<typeof assembleFeatureContainers>

/**
 * 由端口分组装配 15 个容器。调用前必须先过 `assertFeaturePorts`（composeRoot 已经做了）：
 * 本函数假定端口齐全，不再逐个判空 —— 同一件事检查两遍只会让人以为「这里也兜底」。
 */
export const assembleFeatureContainers = (ports: FeaturePorts) => {
  const sessions = {
    list: () => listSessions({ store: ports.sessions.store }),
    open: (id: Parameters<typeof openSession>[1]) => openSession({ store: ports.sessions.store }, id),
    rename: (id: Parameters<typeof renameSession>[1], title: Parameters<typeof renameSession>[2]) =>
      renameSession({ store: ports.sessions.store }, id, title),
    /**
     * 删除会话：先清该会话记忆（失败则会话不删，见 `deleteSession`），删成功后再回收附件原件
     * （按 `(sessionId, messageId)` 引用计数，别的会话仍在用的原件不会被删）。
     * 附件回收失败不回滚已成功的删除（会话已经没有入口可重试）：原件留在盘上，等下一次回收。
     */
    remove: async (id: Parameters<typeof deleteSession>[1]) => {
      const result = await deleteSession(
        {
          store: ports.sessions.store,
          ...(ports.sessions.memory === undefined ? {} : { memory: ports.sessions.memory }),
        },
        id,
      )
      if (result.ok) {
        try {
          await releaseAttachments(ports.attachments, { kind: 'session', sessionId: id })
        } catch {
          // 会话已删除：附件原件留待下一次回收，不把成功的删除报成失败
        }
      }
      return result
    },
    fork: (input: Parameters<typeof forkSession>[1]) =>
      forkSession({ store: ports.sessions.store, clock: ports.sessions.clock, ids: ports.sessions.ids }, input),
    group: (summaries: Parameters<typeof groupSessions>[0]) =>
      groupSessions(summaries, {
        clock: ports.sessions.clock,
        translate: ports.sessions.translate,
        ...(ports.sessions.startOfDay === undefined ? {} : { startOfDay: ports.sessions.startOfDay }),
      }),
  }

  const messages = {
    append: (input: Parameters<typeof appendMessage>[1]) =>
      appendMessage({ sessions: ports.messages.sessions, clock: ports.messages.clock }, input),
    edit: (input: Parameters<typeof editMessage>[1]) =>
      editMessage({ clock: ports.messages.clock, ids: ports.messages.ids }, input),
    selectVersion: (input: Parameters<typeof selectMessageVersion>[1]) =>
      selectMessageVersion({ clock: ports.messages.clock }, input),
    applyEvent: (input: Parameters<typeof applyEvent>[1]) => applyEvent({ clock: ports.messages.clock }, input),
    settle: (input: Parameters<typeof settleReply>[1]) => settleReply({ clock: ports.messages.clock }, input),
    branchOf: (session: Parameters<typeof branchOf>[0], id: Parameters<typeof branchOf>[1]) =>
      branchOf(session, id),
  }

  const chat = {
    send: (input: Parameters<typeof sendRound>[1]) => sendRound(ports.chat, input),
    regenerate: (input: Parameters<typeof regenerateRound>[1]) => regenerateRound(ports.chat, input),
    continue: (input: Parameters<typeof continueRound>[1]) => continueRound(ports.chat, input),
    stop: (sessionId: Parameters<typeof stopRound>[1]) => stopRound({ registry: ports.chat.registry }, sessionId),
  }

  const models = {
    sources: () => listSources(ports.models),
    probe: (input: Parameters<typeof probe>[1]) => probe(ports.models, input),
    select: (input: Parameters<typeof selectModel>[1]) => selectModel(ports.models, input),
    current: () => currentSelection(ports.models),
    capabilities: (sourceId: Parameters<typeof resolveCapabilities>[1]) => resolveCapabilities(ports.models, sourceId),
    /** 纯函数：只按事实与请求算目标，不读任何端口。 */
    target: (facts: Parameters<typeof resolveTarget>[0], request: Parameters<typeof resolveTarget>[1]) =>
      resolveTarget(facts, request),
  }

  const attachments = {
    add: (input: Parameters<typeof addAttachment>[1]) => addAttachment(ports.attachments, input),
    parse: (id: Parameters<typeof parseAttachment>[1], options: Parameters<typeof parseAttachment>[2]) =>
      parseAttachment(ports.attachments, id, options),
    upload: (id: Parameters<typeof uploadAttachment>[1], options: Parameters<typeof uploadAttachment>[2]) =>
      uploadAttachment(ports.attachments, id, options),
    resolve: (id: Parameters<typeof resolveAttachment>[1]) => resolveAttachment(ports.attachments, id),
    release: (input: Parameters<typeof releaseAttachments>[1]) => releaseAttachments(ports.attachments, input),
  }

  const history = {
    export: (options: Parameters<typeof exportHistory>[1]) => exportHistory(ports.history.export, options),
    inspect: (entries: Parameters<typeof inspectArchive>[0], limits: Parameters<typeof inspectArchive>[1]) =>
      inspectArchive(entries, limits),
    plan: (
      inspection: Parameters<typeof planImport>[0],
      existing: Parameters<typeof planImport>[1],
      options: Parameters<typeof planImport>[2],
    ) => planImport(inspection, existing, options),
    merge: (local: Parameters<typeof mergeSessions>[0], incoming: Parameters<typeof mergeSessions>[1]) =>
      mergeSessions(local, incoming),
    commit: (input: Parameters<typeof commitImport>[0]) =>
      commitImport(input, ports.history.commit, ports.history.protection),
  }

  const settings = {
    get: (spec: Parameters<typeof readSetting>[1]) => readSetting(ports.settings, spec),
    update: (spec: Parameters<typeof writeSetting>[1], value: Parameters<typeof writeSetting>[2]) =>
      writeSetting(ports.settings, spec, value),
    restoreDefault: (spec: Parameters<typeof resetSetting>[1]) => resetSetting(ports.settings, spec),
  }

  const memory = {
    recall: (input: Parameters<typeof recall>[1]) => recall(ports.memory, input),
    update: (input: Parameters<typeof updateMemory>[1]) => updateMemory(ports.memory, input),
    clear: (sessionId: Parameters<typeof clearSession>[1]) => clearSession(ports.memory, sessionId),
  }

  const feedback = {
    preview: (draft: Parameters<typeof previewFeedback>[0]) => previewFeedback(draft, ports.feedback.preview),
    submit: (draft: Parameters<typeof submitFeedback>[0], preview: Parameters<typeof submitFeedback>[1]['preview']) =>
      submitFeedback(draft, { ...ports.feedback.submit, preview }),
  }

  const announcements = {
    list: async (signal?: Parameters<typeof listAnnouncements>[0]['signal']) => {
      const result = await listAnnouncements({
        port: ports.announcements.port,
        store: ports.announcements.store,
        ...(signal === undefined ? {} : { signal }),
      })
      // 常驻诊断（logcat 里 grep `[announce]`）：界面把「降级」和「真的没有公告」都画成「暂无公告」，
      // 区分只能靠这一行。只写原因与条数，不写公告正文。
      if (!result.ok) {
        console.warn(
          `[announce] list degraded reason=${result.degraded?.reason ?? '-'} detail=${(result.degraded?.detail ?? '').slice(0, 120)}`,
        )
      } else if (result.items.length === 0) {
        console.warn('[announce] list ok but empty (server returned no announcements)')
      }
      return result
    },
    markRead: (id: Parameters<typeof markAnnouncementRead>[0], total: Parameters<typeof markAnnouncementRead>[1]['total']) =>
      markAnnouncementRead(id, { store: ports.announcements.store, total }),
    /** 读门禁账（冷启动时灌进内存账）；没接持久层 = 空账。 */
    readGateBook: (): Readonly<Record<string, number>> => ports.announcements.gateBook?.read() ?? {},
    /** 落门禁账（读满 5 秒那一刻调；只增不减，存储层会与已落盘的账合并）。 */
    saveGateBook: (book: Readonly<Record<string, number>>): void => {
      ports.announcements.gateBook?.write(book)
    },
  }

  const updates = {
    /**
     * 取清单并判更新。`signal` 是**必填**：端口把取消信号当合同的一部分（CheckDeps.signal: AbortSignal），
     * 装配层不替调用方编一个「永不取消」的信号 —— 那样页面切走之后请求还在飞。
     */
    check: (signal: Parameters<typeof checkForUpdate>[0]['signal']) =>
      checkForUpdate({ port: ports.updates.manifest, signal }),
    /** 纯判定：清单行 + 已装版本 + 渠道 → 决策（不读端口、不发请求）。 */
    evaluate: (input: Parameters<typeof evaluateUpdate>[0]) => evaluateUpdate(input),
    open: (input: Omit<Parameters<typeof openUpdate>[0], 'installer'>) =>
      openUpdate({ ...input, installer: ports.updates.installer }),
    channel: (fallback: Parameters<typeof resolveUpdateChannel>[0], storage?: Parameters<typeof resolveUpdateChannel>[1]) =>
      resolveUpdateChannel(fallback, storage),
  }

  const dataProtection = {
    backup: () => backupNow({ guard: ports.dataProtection.guard, catalog: ports.dataProtection.catalog }),
    points: () => listRecoveryPoints({ catalog: ports.dataProtection.catalog }),
    inspectPoint: (id: Parameters<typeof inspectRecoveryPoint>[0]) =>
      inspectRecoveryPoint(id, { catalog: ports.dataProtection.catalog }),
    restorePoint: (id: Parameters<typeof restoreRecoveryPoint>[0]) =>
      restoreRecoveryPoint(id, { port: ports.dataProtection.restore, catalog: ports.dataProtection.catalog }),
    status: () => getProtectionStatus({ catalog: ports.dataProtection.catalog, ...ports.dataProtection.status }),
  }

  return {
    accounts: {
      service: createAccountsService(ports.accounts),
      gateway: ports.accounts.gateway,
    },
    announcements,
    attachments,
    chat,
    dataProtection,
    feedback,
    history,
    memory,
    messages,
    models,
    purchases: { service: createPurchasesService(ports.purchases) },
    sessions,
    settings,
    updates,
    wallet: { service: createWalletService(ports.wallet) },
  }
}
