// [layer: unit | 依赖: 无（子进程里用 resolve hook 屏蔽 fake-indexeddb） | 耗时: <3s]
// D6 / F4：fake-indexeddb 必须在 package.json / pnpm-lock.yaml 声明；
// 依赖 IDB 的测试在缺依赖时必须「失败」（退出码非 0），不得静默 skip 后仍然绿。
//   node --import ./tests/helpers/injected.mjs tests/unit/dp6-fake-indexeddb-dep.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const ROOT = new URL('../../', import.meta.url)
const read = (p) => readFileSync(new URL(p, ROOT), 'utf8')
const IDB_TESTS = ['dp2-guard-backend', 'dp6-idb-retention']

test('package.json devDependencies 声明 fake-indexeddb（精确版本）', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.devDependencies?.['fake-indexeddb'] ?? '', /^\d+\.\d+\.\d+$/)
})

test('pnpm-lock.yaml 的 importers / packages / snapshots 都有 fake-indexeddb 条目且与 package.json 一致', () => {
  const version = JSON.parse(read('package.json')).devDependencies?.['fake-indexeddb']
  const lock = read('pnpm-lock.yaml')
  assert.ok(version, 'package.json 未声明')
  assert.match(lock, new RegExp(`      fake-indexeddb:\\n        specifier: ${version}\\n        version: ${version}\\n`))
  assert.match(lock, new RegExp(`\\n  fake-indexeddb@${version}:\\n    resolution: \\{integrity: sha512-[A-Za-z0-9+/=]+\\}`))
  assert.match(lock, new RegExp(`\\n  fake-indexeddb@${version}: \\{\\}\\n`))
})

const BLOCK = `
import { register } from 'node:module'
register('data:text/javascript,' + encodeURIComponent(\`
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('fake-indexeddb')) { throw new Error('blocked: fake-indexeddb unavailable (test)') }
  return next(specifier, context)
}\`))
`
// 外层若是 node --test / test-fast 起的，会带 NODE_TEST_CONTEXT，子进程会改用序列化输出而不是 TAP 文本。
const cleanEnv = () => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  return env
}
const run = (file, block) => spawnSync(
  process.execPath,
  // 固定用 TAP 报告器：下面的断言看的是 TAP 的 `# skipped N` 行。Node 24 的默认报告器在非 TTY 下
  // 改成了 spec 风格（`ℹ skipped 0`），不固定的话「是否静默 skip」这条判据会随 Node 版本失效。
  [...(block ? ['--import', `data:text/javascript,${encodeURIComponent(BLOCK)}`] : []), '--import', './tests/helpers/injected.mjs', '--test-reporter=tap', `tests/unit/${file}.test.mjs`],
  { cwd: new URL('.', ROOT), encoding: 'utf8', timeout: 120_000, env: cleanEnv() },
)

for (const name of IDB_TESTS) {
  test(`${name}：缺 fake-indexeddb 时失败（退出码非 0），不是静默 skip`, () => {
    const blocked = run(name, true)
    assert.notEqual(blocked.status, 0, `缺依赖仍退出 0：${blocked.stdout.slice(-400)}`)
    assert.doesNotMatch(blocked.stdout, /# skipped [1-9]/)
  })
}

test('对照：不屏蔽时 IDB 测试正常通过（证明上面的失败来自缺依赖）', () => {
  const ok = run('dp2-guard-backend', false)
  assert.equal(ok.status, 0, ok.stdout.slice(-600))
  assert.match(ok.stdout, /# skipped 0/)
})
