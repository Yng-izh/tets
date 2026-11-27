/**
 * 数据保护页占位壳（F15 / 10 §5.8 的入口）。
 *
 * 这里**故意只写文案、不写按钮逻辑**：恢复、重试迁移、导出都是会动用户数据的动作，
 * 必须绑到 src/shell/bootstrap.ts 给出的 `recoveryOptions` 上（哪些路径真的可用由判定决定），
 * 而不是页面上摆一排「看起来能点」的按钮。缺可用路径时给的是「导出并联系支持」这一条兜底，
 * 不是假成功。
 */
import type { ReactNode } from 'react'
import { Text, View } from 'react-native'

const BOOT_STATES = [
  '正常：首次安装或已完成迁移，直接进入应用',
  '发现旧数据：启动时迁移到新结构，操作前先拍快照并验证',
  '迁移中：迁移进行中，不要退出应用',
  '迁移失败：数据保持原样，可重试迁移或从已验证快照恢复',
  '只读安全模式：状态读不懂或三方见证矛盾，禁止写入，只允许导出',
] as const

export default function DataProtectionScreen(): ReactNode {
  return (
    <View style={{ flex: 1, padding: 24, gap: 12 }}>
      <Text style={{ fontSize: 18, fontWeight: '600' }}>数据保护</Text>
      {BOOT_STATES.map((line) => (
        <Text key={line}>{line}</Text>
      ))}
      <Text>恢复与导出的按钮在 P4 接线后出现（需真实端口实现与真机验证）。</Text>
    </View>
  )
}
