/**
 * 设置 →「账户与消费」页的账号入口状态（W15 修复：登录态可见 + 可退出）。
 *
 * 此前「账号」行恒为 `push('/login')`：登录成功后回到本页，仍显示「登录 / 注册」，
 * 用户看不到自己登录了、也没有任何退出入口（退出逻辑躺在零引用的 `ProfileScreen`）。
 *
 * 这里把那份逻辑搬过来：
 *   · 登录态 = 容器里账号服务的快照（`identity` 与 `token` 都在）。订阅快照变化（登录 / 退出 /
 *     冷启动恢复完成 / 刷新被拒后被清）后重渲染；
 *   · 退出登录 = `session.signOut()`（本机清会话 + 清账号缓存）；
 *   · 退出所有设备 = `session.signOutAllDevices()`：**先服务端吊销、再清本机**；服务端没吊销成功时，
 *     本机仍会退出，但把 `auth.profile.logoutAllFailed` 原样告诉用户（不假装成功）。
 * 只读端口、不碰视觉；确认弹窗由调用方（屏幕）负责。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'

import { useShellRuntime } from '../../shell/providers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../accounts/accountsRuntime.js'

export interface AccountEntryState {
  readonly signedIn: boolean
  /** 账号标识（邮箱）；未登录为 null */
  readonly email: string | null
  /** 账号 ID（旧版「账户」页的 Account ID 行）；未登录为 null */
  readonly accountId: string | null
  /** 退出进行中（按钮置灰、防连点） */
  readonly busy: boolean
  /** 上一次「退出所有设备」的提示键（服务端没吊销成功时给）；null = 没有 */
  readonly noticeKey: string | null
  /** 本机没装配出账号能力（容器为 null）：入口按未登录画，退出不可用 */
  readonly available: boolean
  readonly onLogout: () => void
  readonly onLogoutAll: () => void
}

type Subscribable = { subscribe?: (listener: () => void) => () => void }

export const useAccountEntry = (): AccountEntryState => {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const [, setTick] = useState(0)
  const [busy, setBusy] = useState(false)
  const [noticeKey, setNoticeKey] = useState<string | null>(null)

  useEffect(() => {
    if (container === null) {
      return
    }
    const service = container.features.accounts.service as Subscribable
    if (typeof service.subscribe !== 'function') {
      return
    }
    return service.subscribe(() => setTick((value) => value + 1))
  }, [container])

  const snapshot = deps === null ? null : deps.session.getSnapshot()
  const signedIn = snapshot !== null && snapshot.identity !== null && snapshot.token !== null
  const email = snapshot !== null && signedIn ? (snapshot.identity?.email ?? null) : null
  const accountId = snapshot !== null && signedIn ? (snapshot.identity?.accountId ?? null) : null

  const onLogout = useCallback(() => {
    if (deps === null) {
      return
    }
    setBusy(true)
    setNoticeKey(null)
    void deps.session
      .signOut()
      .catch(() => undefined)
      .finally(() => {
        setBusy(false)
        setTick((value) => value + 1)
      })
  }, [deps])

  const onLogoutAll = useCallback(() => {
    if (deps === null) {
      return
    }
    setBusy(true)
    void deps.session
      .signOutAllDevices()
      .then((outcome) => {
        setNoticeKey(outcome.remoteRevoked ? null : 'auth.profile.logoutAllFailed')
      })
      .catch(() => {
        setNoticeKey('auth.profile.logoutAllFailed')
      })
      .finally(() => {
        setBusy(false)
        setTick((value) => value + 1)
      })
  }, [deps])

  return useMemo(
    () => ({ signedIn, email, accountId, busy, noticeKey, available: deps !== null, onLogout, onLogoutAll }),
    [signedIn, email, accountId, busy, noticeKey, deps, onLogout, onLogoutAll],
  )
}
