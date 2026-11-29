/** Pure UI navigation policy. No persistence, timers or router dependency. */
export type SettingsPage = 'home' | 'general' | 'account' | 'profile' | 'appearance' | 'voice' | 'data' | 'announce'

export function parentSettingsPage(page: SettingsPage): SettingsPage {
  return page === 'profile' ? 'account' : 'home'
}

export function settingsPageDirection(from: SettingsPage, to: SettingsPage): -1 | 1 {
  return to === 'home' || (from === 'profile' && to === 'account') ? -1 : 1
}

/** Synchronous lock: two taps before React commits must not push two screens. */
export function createNavigationGate() {
  let locked = false
  return {
    acquire(): boolean {
      if (locked) return false
      locked = true
      return true
    },
    release(): void { locked = false },
  }
}
