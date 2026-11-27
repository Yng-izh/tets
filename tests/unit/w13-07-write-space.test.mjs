// [layer: unit | 依赖: 无（纯 Node；只调纯函数，不查 navigator.storage、不碰文件系统） | 耗时: <1s]
//
// W13-07 子项 B：写盘空间分级预判（上游 #1002 / #1003）。
//
// 钉住三件必须成立的事：
//   §1 空间**已知**时按数字说话：够 → 放行；够但不足余量 → 放行并警告；真不够 → 阻断且说「空间不足」；
//   §2 空间**未知**时不许拿「不足」当结论：小负载放行（不堵死用户），超大负载阻断，
//      但文案必须是「**无法确认**空间是否足够」；
//   §3 判定结果可以被 `void` 掉，所以另给 `assertWriteSpaceAllows`：阻断就抛，调用方不可能漏判。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-07-write-space.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const {
  judgeWriteSpace,
  assertWriteSpaceAllows,
  isWriteBlocked,
  formatBytes,
  WriteSpaceBlockedError,
  UNKNOWN_SPACE_SMALL_PAYLOAD_MAX_BYTES,
  DEFAULT_HEADROOM_RATIO,
} = await loadTsModule('src/features/data-protection/writeSpaceJudge.ts')

const MB = 1024 * 1024

test('§1 常量有依据：未知空间阈值 8 MiB、余量 15%', () => {
  assert.equal(UNKNOWN_SPACE_SMALL_PAYLOAD_MAX_BYTES, 8 * MB)
  assert.equal(DEFAULT_HEADROOM_RATIO, 0.15)
})

test('§1 已知充足 → allow，且不啰嗦（不产生 warning 文案）', () => {
  const verdict = judgeWriteSpace({ freeBytes: 100 * MB, payloadBytes: 10 * MB })
  assert.equal(verdict.kind, 'allow')
  assert.equal(verdict.message, undefined)
  assert.equal(verdict.requiredBytes, Math.ceil(10 * MB * 1.15))
  assert.equal(verdict.freeBytes, 100 * MB)
})

test('§1 已知刚好够（等于含余量的需求）→ allow，不多说一句', () => {
  const payload = 10 * MB
  const required = Math.ceil(payload * 1.15)
  assert.equal(judgeWriteSpace({ freeBytes: required, payloadBytes: payload }).kind, 'allow')
  assert.equal(judgeWriteSpace({ freeBytes: required - 1, payloadBytes: payload }).kind, 'allow-with-warning')
})

test('§1 写得下但余量不足 → allow-with-warning（不阻断：明明写得下却不让写同样是错的）', () => {
  const verdict = judgeWriteSpace({ freeBytes: 10 * MB + 1024, payloadBytes: 10 * MB })
  assert.equal(verdict.kind, 'allow-with-warning')
  assert.match(verdict.message, /余量/)
  assert.equal(isWriteBlocked(verdict), false)
})

test('§1 已知不足 → block-insufficient，文案明确说「空间不足」并给出两个数字', () => {
  const verdict = judgeWriteSpace({ freeBytes: 1 * MB, payloadBytes: 10 * MB })
  assert.equal(verdict.kind, 'block-insufficient')
  assert.match(verdict.message, /空间不足/)
  assert.match(verdict.message, /10\.0 MB/)
  assert.match(verdict.message, /1\.0 MB/)
  assert.equal(isWriteBlocked(verdict), true)
})

test('§2 未知 + 小负载 → 放行（查不到空间不能把用户堵死，这是 #1003 的原话）', () => {
  for (const freeBytes of [null, undefined, Number.NaN, -1, Number.POSITIVE_INFINITY]) {
    const verdict = judgeWriteSpace({ freeBytes, payloadBytes: 1 * MB })
    assert.equal(verdict.kind, 'allow', `freeBytes=${String(freeBytes)} 时小负载必须放行`)
    assert.equal(verdict.freeBytes, null, '未知就是 null，不许编一个数字出来')
    assert.equal(isWriteBlocked(verdict), false)
  }
})

test('§2 未知 + 超大负载 → block-unknown-large，文案是「无法确认」而**不是**「空间不足」', () => {
  const verdict = judgeWriteSpace({ freeBytes: Number.NaN, payloadBytes: 50 * MB })
  assert.equal(verdict.kind, 'block-unknown-large')
  assert.match(verdict.message, /无法确认/, '不知道就说不知道')
  assert.doesNotMatch(verdict.message, /空间不足/, '不许把「查不到」谎报成「空间不足」（#1002）')
  assert.equal(isWriteBlocked(verdict), true)
  // 未知空间时的阈值就是那 8 MiB：刚好等于放行、多一个字节就阻断。
  assert.equal(judgeWriteSpace({ freeBytes: null, payloadBytes: 8 * MB }).kind, 'allow')
  assert.equal(judgeWriteSpace({ freeBytes: null, payloadBytes: 8 * MB + 1 }).kind, 'block-unknown-large')
})

test('§2 负载大小本身是脏值 → 也只说「无法确认」，不猜成「不足」也不放行', () => {
  for (const payloadBytes of [Number.NaN, -5, null, undefined]) {
    const verdict = judgeWriteSpace({ freeBytes: 100 * MB, payloadBytes })
    assert.equal(verdict.kind, 'block-unknown-large')
    assert.match(verdict.message, /无法确认/)
    assert.doesNotMatch(verdict.message, /空间不足/)
  }
})

test('§1 余量比例可注入：ratio 0 时「刚好够」不算紧', () => {
  const verdict = judgeWriteSpace({ freeBytes: 10 * MB, payloadBytes: 10 * MB, headroomRatio: 0 })
  assert.equal(verdict.kind, 'allow')
  assert.equal(verdict.requiredBytes, 10 * MB)
  // 脏 ratio 回落默认值（不因为传了个 NaN 就把闸开到最大）。
  const dirty = judgeWriteSpace({ freeBytes: 10 * MB, payloadBytes: 10 * MB, headroomRatio: Number.NaN })
  assert.equal(dirty.kind, 'allow-with-warning')
})

test('§3 assertWriteSpaceAllows：放行原样返回，阻断抛 WriteSpaceBlockedError（带 kind）', () => {
  const allowed = judgeWriteSpace({ freeBytes: 100 * MB, payloadBytes: 1 * MB })
  assert.equal(assertWriteSpaceAllows(allowed), allowed, '放行时原样返回判定结果')

  for (const blocked of [
    judgeWriteSpace({ freeBytes: 1 * MB, payloadBytes: 100 * MB }),
    judgeWriteSpace({ freeBytes: null, payloadBytes: 100 * MB }),
  ]) {
    assert.throws(
      () => assertWriteSpaceAllows(blocked),
      (err) => {
        assert.ok(err instanceof WriteSpaceBlockedError)
        assert.equal(err.kind, blocked.kind)
        assert.equal(err.message, blocked.message, '抛出来的文案与判定结果一致，界面不需要再编一套')
        return true
      }
    )
  }
})

test('formatBytes：给人看的短串（KiB / MB），脏值不抛错', () => {
  assert.equal(formatBytes(1536), '1.5 KiB')
  assert.equal(formatBytes(10 * MB), '10.0 MB')
  assert.match(formatBytes(Number.NaN), /NaN/)
})
