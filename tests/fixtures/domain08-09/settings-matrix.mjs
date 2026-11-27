/**
 * N2 设置项持久化矩阵的**唯一数据源**（域 9 · 设置与持久化）。
 *
 * 一行 = 一个设置项；三列 = 合法值生效 / 脏值回落 / 冷启动读回。
 * 覆盖功能点：F9-01（主题）· F9-02（字号字重行距）· F9-03（思考显示）· F9-04（快速/专家模式，持久化半边）
 * · F9-05（回车行为）· F9-06（界面语言）· F9-07（TTS 音色 / 智能搜索 / 侧边栏）· F9-08（更新渠道**不**持久化）
 * · F9-13（脏值容错）。
 *
 * 为什么一张表：域 9 天生条目多（13 个 `chat-demo:*` 键 + 1 个渠道键 + 1 个「本来就没有键」的契约），
 * 一项一条用例会炸；这也是吸收 `reading-settings` / `enter-key-mode` / `thinking-display` 三处
 * 「持久化 + 脏值」重复断言的容器（见 `docs/testing/coverage/domain08-09.md` §8.4）。
 *
 * 列的口径：
 *   - `legal`：`store` = 合法值落盘后的字符串；`expect` = 冷启动读回后应有的值；
 *     `value` = 调用写入口时传的值（默认等于 `store`，布尔项要单独给）；`also` = 同一写入口顺带写的其它键
 *   - `dirty`：`store` 是「手改坏 / 老版本残留」的存储内容，`expect` 是回落值
 *   - `write: null` = 这个键**只读**（位置信息 1.4.0-beta.1 起已从设置页移除，只剩读取与容错）
 *
 * 只放数据，断言在 `tests/unit/domain09-settings-persistence.test.mjs`。
 */

/** 标准构建（非内测）的默认渠道 */
export const DEFAULT_KIND = 'deepseek'

export const SETTING_ROWS = [
  {
    id: 'S1',
    fn: 'F9-01',
    label: '主题偏好（浅色 / 深色 / 跟随系统）',
    keys: ['chat-demo:theme-preference'],
    read: (m) => m.settings.useSettings.getState().themePreference,
    write: (m, value) => m.settings.setThemePreference(value),
    legal: [
      { store: 'light', expect: 'light' },
      { store: 'dark', expect: 'dark' },
      { store: 'system', expect: 'system' },
    ],
    dirty: [
      { store: 'Blue', expect: 'system' },
      { store: 'LIGHT', expect: 'system' },
      { store: '', expect: 'system' },
      { store: 'system ', expect: 'system' },
    ],
  },
  {
    id: 'S2',
    fn: 'F9-06',
    label: '界面语言（zh-CN / en-US）',
    keys: ['chat-demo:locale'],
    read: (m) => m.settings.useSettings.getState().locale,
    write: (m, value) => m.settings.setLocale(value),
    legal: [
      { store: 'zh-CN', expect: 'zh-CN' },
      { store: 'en-US', expect: 'en-US' },
    ],
    // 脏值回落到浏览器语言（zh 浏览器 → zh-CN，见 N2-e）
    dirty: [
      { store: 'fr-FR', expect: 'zh-CN' },
      { store: 'zh', expect: 'zh-CN' },
      { store: '', expect: 'zh-CN' },
    ],
  },
  {
    id: 'S3',
    fn: 'F9-13',
    label: '位置信息（**只读**键：设置页已移除，只剩读取与容错）',
    keys: ['chat-demo:location'],
    write: null,
    read: (m) => m.settings.useSettings.getState().location,
    // 口径按 zh 浏览器（读取侧对 zh 浏览器只认「国家 + 省市」齐全的记录）
    legal: [
      { store: '{"region":"CN","province":"110000"}', expect: { region: 'CN', province: '110000' } },
      { store: '{"region":"CN","province":"110000","city":"110100"}', expect: { region: 'CN', province: '110000', city: '110100' } },
      { store: 'null', expect: null },
    ],
    dirty: [
      { store: 'not-json', expect: null },
      { store: '[]', expect: null },
      { store: '{"region":"ZZ"}', expect: null },
      { store: '{"region":"CN","province":"999999"}', expect: null },
      // zh 浏览器下「只有 region 没有省份」= 选了国家却没选省市，读取侧按「没配过」处理
      { store: '{"region":"CN"}', expect: null },
      // zh 浏览器不保留境外记录（这些记录只对 en 浏览器有意义，见 N2-f）
      { store: '{"region":"US"}', expect: null },
    ],
  },
  {
    id: 'S4',
    fn: 'F9-07',
    label: 'TTS 音色',
    keys: ['chat-demo:tts-voice'],
    read: (m) => m.settings.useSettings.getState().ttsVoice,
    write: (m, value) => m.settings.setTtsVoice(value),
    legal: [
      { store: 'stella', expect: 'stella' },
      { store: 'tide', expect: 'tide' },
    ],
    dirty: [
      { store: 'Tide', expect: 'stella' },
      { store: 'other', expect: 'stella' },
      { store: '', expect: 'stella' },
    ],
  },
  {
    id: 'S5',
    fn: 'F9-04',
    label: '快速 / 专家模式（+ 兼容键 chat-demo:thinking）',
    keys: ['chat-demo:chat-mode', 'chat-demo:thinking'],
    read: (m) => m.settings.useSettings.getState().chatMode,
    write: (m, value) => m.settings.setChatMode(value),
    legal: [
      { value: 'fast', store: 'fast', expect: 'fast', also: { 'chat-demo:thinking': 'false' } },
      { value: 'expert', store: 'expert', expect: 'expert', also: { 'chat-demo:thinking': 'true' } },
    ],
    dirty: [
      // 老键「深度思考 = 开」的老用户升级后仍然算专家模式
      { store: { 'chat-demo:chat-mode': 'turbo', 'chat-demo:thinking': 'true' }, expect: 'expert' },
      { store: { 'chat-demo:chat-mode': 'turbo', 'chat-demo:thinking': 'false' }, expect: 'fast' },
      // 两个键都没有/只有脏主键时回落到**缺省档**。缺省档在 `ae4e2a37`（#443 / #363）被**故意**
      // 从 fast 改成 expert：「默认就思考，想省钱/要快可以自己关」，依据是 #363 的线上取证
      // （1516 个请求里 765 个显式 reasoning_effort=none、750 个不带思考字段、只有 1 个 high）。
      // 判据仍是「脏值不许留在 state 里」：`turbo` 必须被丢掉、回落到声明的缺省档，不是恒真。
      { store: { 'chat-demo:chat-mode': 'turbo' }, expect: 'expert' },
    ],
  },
  {
    id: 'S6',
    fn: 'F9-03',
    label: '思考过程显示方式',
    keys: ['chat-demo:thinking-display'],
    read: (m) => m.settings.useSettings.getState().thinkingDisplay,
    write: (m, value) => m.settings.setThinkingDisplay(value),
    legal: [
      { store: 'collapsed', expect: 'collapsed' },
      { store: 'expanded', expect: 'expanded' },
      { store: 'hidden', expect: 'hidden' },
    ],
    dirty: [
      { store: 'open', expect: 'collapsed' },
      { store: 'Collapsed', expect: 'collapsed' },
      { store: '', expect: 'collapsed' },
    ],
  },
  {
    id: 'S7',
    fn: 'F9-02',
    label: '阅读字号',
    keys: ['chat-demo:reading-font-size'],
    read: (m) => m.settings.useSettings.getState().readingFontSize,
    write: (m, value) => m.settings.setReadingFontSize(value),
    legal: [
      { store: 'small', expect: 'small' },
      { store: 'standard', expect: 'standard' },
      { store: 'large', expect: 'large' },
      { store: 'xlarge', expect: 'xlarge' },
    ],
    dirty: [
      { store: 'huge', expect: 'standard' },
      { store: '24px', expect: 'standard' },
      { store: '', expect: 'standard' },
    ],
  },
  {
    id: 'S8',
    fn: 'F9-02',
    label: '阅读字重',
    keys: ['chat-demo:reading-font-weight'],
    read: (m) => m.settings.useSettings.getState().readingFontWeight,
    write: (m, value) => m.settings.setReadingFontWeight(value),
    legal: [
      { store: 'regular', expect: 'regular' },
      { store: 'medium', expect: 'medium' },
      { store: 'bold', expect: 'bold' },
    ],
    dirty: [{ store: 'heavy', expect: 'regular' }, { store: '700', expect: 'regular' }],
  },
  {
    id: 'S9',
    fn: 'F9-02',
    label: '阅读行距',
    keys: ['chat-demo:reading-line-height'],
    read: (m) => m.settings.useSettings.getState().readingLineHeight,
    write: (m, value) => m.settings.setReadingLineHeight(value),
    legal: [
      { store: 'compact', expect: 'compact' },
      { store: 'standard', expect: 'standard' },
      { store: 'relaxed', expect: 'relaxed' },
    ],
    dirty: [{ store: 'wide', expect: 'standard' }, { store: '1.8', expect: 'standard' }],
  },
  {
    id: 'S10',
    fn: 'F9-05',
    label: '回车键行为',
    keys: ['chat-demo:enter-key-mode'],
    read: (m) => m.settings.useSettings.getState().enterKeyMode,
    write: (m, value) => m.settings.setEnterKeyMode(value),
    legal: [
      { store: 'enter-send', expect: 'enter-send' },
      { store: 'modifier-send', expect: 'modifier-send' },
      { store: 'button-only', expect: 'button-only' },
    ],
    dirty: [{ store: 'send', expect: 'enter-send' }, { store: '', expect: 'enter-send' }],
  },
  {
    id: 'S11',
    fn: 'F9-07',
    label: '智能搜索开关',
    keys: ['chat-demo:search'],
    read: (m) => m.settings.useSettings.getState().search,
    write: (m, value) => m.settings.setSearch(value),
    legal: [
      { value: true, store: 'true', expect: true },
      { value: false, store: 'false', expect: false },
    ],
    dirty: [{ store: 'TRUE', expect: false }, { store: '1', expect: false }, { store: '', expect: false }],
  },
  {
    id: 'S12',
    fn: 'F9-07',
    label: '侧边栏收起状态',
    keys: ['chat-demo:sider-collapsed'],
    read: (m) => m.settings.useSettings.getState().siderCollapsed,
    write: (m, value) => m.settings.setSiderCollapsed(value),
    legal: [
      { value: true, store: 'true', expect: true },
      { value: false, store: 'false', expect: false },
    ],
    dirty: [{ store: 'True', expect: false }, { store: 'yes', expect: false }],
  },
  {
    id: 'S13',
    fn: 'F9-08',
    label: '更新渠道（**不持久化**：重启按包版本号推断）',
    keys: [],
    // 没有写入口也没有存储键：这一行断言的是「契约」（见 N2-d 的静态断言）
    write: null,
    read: null,
  },
  {
    id: 'S14',
    fn: 'F9-13',
    label: '渠道选择（provider-kind，读回与脏值回落）',
    keys: ['chat-demo:provider-kind'],
    read: (m) => m.api.getProviderKind(),
    write: (m, value) => m.api.setProviderKind(value),
    legal: [
      { store: 'deepseek', expect: 'deepseek' },
      { store: 'anthropic', expect: 'anthropic' },
      { store: 'openai', expect: 'openai' },
      { store: 'ours', expect: 'ours' },
    ],
    dirty: [
      { store: 'gpt', expect: DEFAULT_KIND },
      { store: 'DeepSeek', expect: DEFAULT_KIND },
      { store: '', expect: DEFAULT_KIND },
    ],
  },
]

/** 更新渠道（S13）的契约证据：源码里没有任何存储读写，初值由包版本号推断 */
export const UPDATE_CHANNEL_CONTRACT = {
  file: 'src/components/settings/AppUpdateField.tsx',
  /**
   * 初值推断。
   *
   * `556067a2`（#470「渠道下拉语义表驱动验证」）之后，初值外面多套了一层
   * `readUpdateChannel(<推导值>)` —— 渠道从此**有**存储键、只是缺省仍由包版本号推断。
   * 所以这里放宽成「允许 `() => readUpdateChannel(…)` 这层包装」，但推导表达式本身
   * 仍必须逐字在场：`/-/.test(bundledApp().version) ? 'prerelease' : 'stable'`。
   * **不许改成恒真**：把这段推导删掉/换成写死的 'stable'，这条断言必须红。
   */
  derive:
    /useState<UpdateChannel>\(\s*(?:\(\)\s*=>\s*readUpdateChannel\(\s*)?\/-[/]\.test\(bundledApp\(\)\.version\)\s*\?\s*'prerelease'\s*:\s*'stable'\s*\)\s*\)/,
  /**
   * 不许出现的存储痕迹。
   *
   * `/localStorage/` 改成 `/localStorage\s*\./`：`556067a2`（#470）之后这个组件里有**两处注释**
   * 正常地提到 localStorage（第 142 行「snapshot 是失败那一刻从 localStorage 读到的」、
   * 第 313 行「上次成功拉到的清单还在 localStorage 里」），但它们只是说明缓存清单从哪来，
   * 不是这个组件自己读写存储。裸 `/localStorage/` 会把注释判成违规。
   * 判据仍是「代码里不许自己碰存储」：真的出现 `localStorage.getItem(...)` /
   * `localStorage.setItem(...)` 照样命中，不是恒真。
   */
  forbidden: [/localStorage\s*\./, /chat-demo:/, /setChannel\(\s*[^)]*\)[\s\S]{0,80}localStorage/],
}
