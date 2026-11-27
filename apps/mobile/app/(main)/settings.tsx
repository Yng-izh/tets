/**
 * 移动端设置屏 —— 模型 / 账号 / 卡密 / 钱包流水 / 更新 / 反馈（W11-07）。
 *
 * 与 `sessions.tsx` 同一条纪律：业务判断在 `src/presentation/settings/useSettingsScreen.ts`，
 * 本文件只画状态、转手势、显示「为什么不能点」。
 *
 * **端口在这里恒为空对象，这是刻意的**：真实现（SecureStore 凭证槽 / 探活传输 / 兑换网关 /
 * 更新清单与验签 / 诊断采集与脱敏）属 P4，装配点在 `apps/mobile/src/shell/**`（不在本 WP 的
 * 写入范围）。不伪造端口 —— 一个假端口会让「兑换成功」「更新可用」变成伪成功。
 * 于是每个区块都显示「未接线：缺少 …」并且按钮 disabled。
 */
import type { ReactNode } from 'react'
import { useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'

import {
  createSettingsScreen,
  UNWIRED_LABEL,
  UPDATE_DISABLED_LABEL,
  useSettingsScreen,
} from '../../../../src/presentation/settings/index.js'
import type { SettingsScreenPorts } from '../../../../src/presentation/settings/index.js'

/** 见文件头：P4 之前这里就是空的。 */
const SETTINGS_PORTS: SettingsScreenPorts = {}

/** 一个区块的外壳：标题 + 未接线说明 + 内容。所有区块共用，避免六份各写一遍。 */
const Section = (props: {
  readonly title: string
  readonly note: string
  readonly wired: boolean
  readonly children: ReactNode
}): ReactNode => (
  <View style={[styles.section, !props.wired && styles.sectionDisabled]}>
    <Text style={styles.sectionTitle}>{props.title}</Text>
    {props.wired ? null : (
      <Text style={styles.warn} accessibilityRole="alert">
        {`${UNWIRED_LABEL} · ${props.note}`}
      </Text>
    )}
    {props.children}
  </View>
)

/** 按钮：`disabled` 与 `accessibilityState` 一起给，避免「看起来能点、点了没反应」。 */
const Action = (props: {
  readonly label: string
  readonly disabled: boolean
  readonly onPress: () => void
  readonly danger?: boolean
}): ReactNode => (
  <Pressable
    style={[styles.action, props.danger === true && styles.dangerAction, props.disabled && styles.actionDisabled]}
    disabled={props.disabled}
    accessibilityState={{ disabled: props.disabled }}
    onPress={props.onPress}
  >
    <Text style={props.danger === true ? styles.dangerActionText : styles.actionText}>{props.label}</Text>
  </Pressable>
)

export default function SettingsScreen(): ReactNode {
  const [screen] = useState(() => createSettingsScreen(SETTINGS_PORTS))
  const state = useSettingsScreen(screen)

  const [apiKey, setApiKey] = useState('')
  const [cardNo, setCardNo] = useState('')
  const [description, setDescription] = useState('')

  const blocks = state.blocks
  const modelsWired = blocks.models.wired
  const redeemWired = blocks.redeem.wired
  const feedbackWired = blocks.feedback.wired

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text style={styles.title}>设置</Text>

      <Section title={blocks.models.label} note={blocks.models.note} wired={modelsWired}>
        {state.sources.length === 0 ? (
          <Text style={styles.muted}>{modelsWired ? '还没有可用的模型来源' : '来源列表要等端口接上才会出现'}</Text>
        ) : (
          state.sources.map((source) => (
            <View style={styles.row} key={source.sourceId}>
              <Text style={styles.rowTitle}>{`${source.sourceId}${source.hasCredential ? '' : '（未填 Key）'}`}</Text>
              <View style={styles.rowActions}>
                <Action
                  label="探活"
                  disabled={!modelsWired}
                  onPress={() => {
                    void screen.probeSource(source.sourceId)
                  }}
                />
                <Action
                  label="选用"
                  disabled={!modelsWired}
                  onPress={() => {
                    void screen.chooseModel(source.sourceId)
                  }}
                />
              </View>
            </View>
          ))
        )}
        <TextInput
          style={styles.input}
          placeholder="API Key（只写入安全存储，不会回显）"
          value={apiKey}
          onChangeText={setApiKey}
          secureTextEntry
          autoCorrect={false}
        />
        <View style={styles.row}>
          <Action
            label="保存 Key"
            disabled={!modelsWired}
            onPress={() => {
              const sourceId = state.sources[0]?.sourceId
              if (sourceId !== undefined) {
                void screen.saveKey(sourceId, apiKey).then(() => setApiKey(''))
              }
            }}
          />
          <Text style={styles.muted}>{state.saveKey.detail ?? ''}</Text>
        </View>
        {state.probe.kind === 'pending' ? <Text style={styles.muted}>探活中…</Text> : null}
        {state.probe.kind === 'ok' ? (
          <Text style={styles.ok}>{`探活成功：${state.probe.model} · ${state.probe.latencyMs}ms`}</Text>
        ) : null}
        {state.probe.kind === 'fail' ? (
          <Text style={styles.danger} accessibilityRole="alert">
            {`探活失败：${state.probe.reason}`}
          </Text>
        ) : null}
        {state.selection === null ? null : (
          <Text style={styles.muted}>{`当前选择：${state.selection.sourceId} / ${state.selection.model}`}</Text>
        )}
      </Section>

      <Section title={blocks.accounts.label} note={blocks.accounts.note} wired={blocks.accounts.wired}>
        <Text style={styles.muted}>
          {state.account === null ? '未登录' : `${state.account.phase} · ${state.account.displayName ?? '（无昵称）'}`}
        </Text>
        <Action
          label="认领本机数据到账号"
          disabled={!blocks.accounts.wired}
          onPress={() => {
            void screen.claimAccount({ provider: 'phone', assertion: '' })
          }}
        />
        {state.claim.kind === 'fail' ? (
          <Text style={styles.danger} accessibilityRole="alert">
            {`认领失败：${state.claim.detail ?? ''}`}
          </Text>
        ) : null}
      </Section>

      <Section title={blocks.redeem.label} note={blocks.redeem.note} wired={redeemWired}>
        <TextInput
          style={styles.input}
          placeholder="卡密"
          value={cardNo}
          onChangeText={setCardNo}
          autoCorrect={false}
        />
        <Action
          label="兑换"
          disabled={!redeemWired}
          onPress={() => {
            // 同一张卡密重复点「兑换」不会二次扣减：控制器对同一卡密复用同一个幂等键。
            void screen.redeemCard(cardNo)
          }}
        />
        {state.redeem.kind === 'pending' ? <Text style={styles.muted}>兑换中…</Text> : null}
        {state.redeem.kind === 'ok' ? (
          <Text style={styles.ok}>
            {state.redeem.pending
              ? `已提交，等账本刷新（${state.redeem.points} 点，尚未确认到账）`
              : `兑换成功 +${state.redeem.points} 点`}
          </Text>
        ) : null}
        {state.redeem.kind === 'fail' ? (
          <Text style={styles.danger} accessibilityRole="alert">
            {`兑换失败：${state.redeem.detail}`}
          </Text>
        ) : null}
      </Section>

      <Section title={blocks.ledger.label} note={blocks.ledger.note} wired={blocks.ledger.wired}>
        <Text style={styles.muted}>
          {state.balance === null
            ? '额度未读到'
            : `${state.balance.points === null ? '—' : state.balance.points} 点（${state.balance.authoritative ? '服务端权威值' : '缓存投影，非权威'}）`}
        </Text>
        {state.usage.length === 0 ? (
          <Text style={styles.muted}>暂无流水</Text>
        ) : (
          state.usage.map((record) => (
            <Text style={styles.line} key={record.id}>
              {`${record.pointsDelta > 0 ? '+' : ''}${record.pointsDelta} · ${record.reason}`}
            </Text>
          ))
        )}
        <Action
          label="刷新额度"
          disabled={!blocks.ledger.wired}
          onPress={() => {
            void screen.reloadLedger()
          }}
        />
        {state.ledgerError === null ? null : (
          <Text style={styles.danger} accessibilityRole="alert">
            {`额度读取失败：${state.ledgerError}`}
          </Text>
        )}
      </Section>

      <Section title={blocks.orders.label} note={blocks.orders.note} wired={blocks.orders.wired}>
        {state.orders.length === 0 ? (
          <Text style={styles.muted}>{blocks.orders.wired ? '暂无订单' : '订单要等端口接上才会出现'}</Text>
        ) : (
          state.orders.map((order) => (
            <Text style={styles.line} key={order.id}>
              {`${order.id} · ${order.status}`}
            </Text>
          ))
        )}
      </Section>

      <Section title={blocks.updates.label} note={blocks.updates.note} wired={blocks.updates.wired}>
        <Action
          label="检查更新"
          disabled={!blocks.updates.wired}
          onPress={() => {
            void screen.checkUpdate('stable')
          }}
        />
        {state.update.kind === 'checking' ? <Text style={styles.muted}>检查中…</Text> : null}
        {state.update.kind === 'up-to-date' ? <Text style={styles.ok}>{`已是最新（${state.update.version}）`}</Text> : null}
        {state.update.kind === 'available' ? (
          <Text style={styles.ok}>{`可更新：${state.update.version}（${state.update.versionCode}）`}</Text>
        ) : null}
        {state.update.kind === 'notice-only' ? (
          <Text style={styles.muted}>{`本平台只能提示下载：${state.update.noticeUrl}`}</Text>
        ) : null}
        {state.update.kind === 'disabled' ? (
          // 验签失败 / 能力被阻断都落在这里：**不**显示「可更新」。
          <Text style={styles.danger} accessibilityRole="alert">
            {`${UPDATE_DISABLED_LABEL}：${state.update.detail}`}
          </Text>
        ) : null}
        {state.update.kind === 'failed' ? (
          <Text style={styles.danger} accessibilityRole="alert">
            {`检查更新失败：${state.update.detail}`}
          </Text>
        ) : null}
      </Section>

      <Section title={blocks.feedback.label} note={blocks.feedback.note} wired={feedbackWired}>
        <TextInput
          style={[styles.input, styles.multiline]}
          placeholder="说说遇到的问题（正文默认不上传）"
          value={description}
          onChangeText={setDescription}
          multiline
        />
        <View style={styles.row}>
          <Action
            label="预览要上传的内容"
            disabled={!feedbackWired}
            onPress={() => {
              void screen.previewFeedbackDraft({
                description,
                category: 'bug',
                allowUserContent: false,
              })
            }}
          />
          <Action
            label="导出脱敏诊断"
            disabled={!feedbackWired}
            onPress={() => {
              screen.exportFeedback()
            }}
          />
        </View>
        {state.feedback.preview === null ? null : (
          <Text style={styles.muted}>
            {`预览：诊断字段 ${state.feedback.preview.diagnostics.fields.length} 项，脱敏替换 ${state.feedback.preview.diagnostics.redactedCount} 处，正文${state.feedback.preview.includesUserContent ? '会' : '不会'}上传`}
          </Text>
        )}
        {state.feedback.bundle === null ? null : (
          <Text style={styles.bundle} selectable>
            {state.feedback.bundle}
          </Text>
        )}
        {state.feedback.status === 'failed' ? (
          <Text style={styles.danger} accessibilityRole="alert">
            {`反馈失败：${state.feedback.detail ?? ''}`}
          </Text>
        ) : null}
      </Section>

      {/* 被拒的动作必须留痕：disabled 的同时把原因写出来。 */}
      {state.refusal === null ? null : (
        <Text style={styles.danger} accessibilityRole="alert">
          {`${state.refusal.code}：${state.refusal.detail}`}
        </Text>
      )}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 12 },
  title: { fontSize: 20, fontWeight: '600' },
  section: { borderWidth: 1, borderColor: '#e3e6ea', borderRadius: 10, padding: 12, gap: 8 },
  sectionDisabled: { backgroundColor: '#f6f7f9' },
  sectionTitle: { fontSize: 16, fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowTitle: { flex: 1, fontSize: 14 },
  rowActions: { flexDirection: 'row', gap: 4 },
  input: { borderWidth: 1, borderColor: '#e3e6ea', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 },
  multiline: { minHeight: 76, textAlignVertical: 'top' },
  action: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: '#e3e6ea' },
  actionDisabled: { opacity: 0.45 },
  actionText: { fontSize: 13 },
  dangerAction: { borderColor: '#b3261e' },
  dangerActionText: { fontSize: 13, color: '#b3261e' },
  line: { fontSize: 13 },
  muted: { fontSize: 12, color: '#5b6470' },
  ok: { fontSize: 12, color: '#1a7f37' },
  warn: { fontSize: 12, color: '#8a5a00' },
  danger: { fontSize: 12, color: '#b3261e' },
  bundle: { fontSize: 11, color: '#111418', fontFamily: 'monospace' },
})
