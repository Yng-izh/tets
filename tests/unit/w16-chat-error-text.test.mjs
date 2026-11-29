// [layer: unit | 依赖: 无 | 耗时: <2s]
// W16：聊天错误横幅的人话化。
//
// 真机现象：内置服务连不上时，用户看到的是「这一步没有完成 / HTTP 401 / chat-round-error」——
// 诊断码被当正文渲染，用户不知道下一步点哪儿。本用例锁住三件事：
//   ① 主文案里不再出现 `chat-round-error` / `HTTP 401` 这种原始码；
//   ② 401 指向「去设置改 Key」，429 指向「看额度」，5xx 说明「不是你的设置问题」；
//   ③ 后端已经给了人话时沿用它，不被套话覆盖。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { humanizeChatError } = await loadTsModule(
  'apps/mobile/src/presentation/chat/chatErrorText.ts',
)

const RAW_CODE = 'chat-round-error'

test('401 指到模型来源，且不把 HTTP 状态当正文', () => {
  const text = humanizeChatError({ code: RAW_CODE, message: 'HTTP 401' })
  assert.equal(text.title, 'API Key 不可用')
  assert.ok(text.description.includes('模型来源'), '要让用户知道去哪儿改 Key')
  assert.ok(!text.description.includes('401'), '状态码不进正文')
  assert.ok(!text.description.includes(RAW_CODE), '内部码不进正文')
})

test('429 / 额度不足指向额度页', () => {
  const text = humanizeChatError({ code: 'rate-limited', message: 'HTTP 429 Too Many Requests' })
  assert.ok(text.title.includes('额度') || text.title.includes('频繁'))
  assert.ok(text.description.includes('额度与卡密'))
  assert.ok(!text.description.includes('429'))
})

test('5xx 明说不是用户设置问题', () => {
  const text = humanizeChatError({ code: 'chat-round-error', message: 'HTTP 502 Bad Gateway' })
  assert.equal(text.title, '服务端出错了')
  assert.ok(text.description.includes('不像你这边的设置问题'))
})

test('网络类失败给「内容不会丢」的安抚', () => {
  const text = humanizeChatError({ code: 'network-error', message: 'Failed to fetch' })
  assert.equal(text.title, '连不上服务端')
  assert.ok(text.description.includes('不会丢'))
})

test('后端已经给了人话就沿用', () => {
  const text = humanizeChatError({ code: RAW_CODE, message: '当前模型已下线，请换一个模型' })
  assert.equal(text.description, '当前模型已下线，请换一个模型')
})

test('只有诊断串时给可操作的套话，绝不回显内部码', () => {
  const text = humanizeChatError({ code: RAW_CODE, message: RAW_CODE })
  assert.equal(text.title, '这条消息没发出去')
  assert.ok(!text.description.includes(RAW_CODE))
  assert.ok(!text.description.includes('HTTP'))
  assert.ok(text.description.includes('重试'))
})
