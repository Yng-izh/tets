import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, type ReactNode } from 'react'
import { BackHandler } from 'react-native'
import { SettingsDialogShell } from '../../../../../packages/ui-native/src/settings/SettingsDialogShell.js'
import { translateUntrusted } from '../../../../../src/i18n/index.js'
import { useRouteAction } from './useRouteAction.js'
import { useScreenInsets } from '../../shell/screenInsets.js'

/** Shared reference-style chrome for standalone routes. No business state or nested scroll. */
export function SettingsPageFrame({ title, children, onLocalBack, backTestID, contentKey, contentDirection }: {
  readonly title: string
  readonly children: ReactNode
  readonly onLocalBack?: (() => void) | undefined
  readonly backTestID?: string | undefined
  readonly contentKey?: string | undefined
  readonly contentDirection?: -1 | 1 | undefined
}): ReactNode {
  const router = useRouter()
  const insets = useScreenInsets()
  const runRouteAction = useRouteAction()
  const onBack = useCallback(() => {
    if (onLocalBack) { onLocalBack(); return }
    runRouteAction(() => {
      if (router.canGoBack()) router.back()
      else router.replace('/settings')
    })
  }, [router, onLocalBack, runRouteAction])
  const onClose = useCallback(() => runRouteAction(() => router.dismissTo('/')), [router, runRouteAction])
  useFocusEffect(useCallback(() => {
    if (!onLocalBack) return undefined
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { onLocalBack(); return true })
    return () => subscription.remove()
  }, [onLocalBack]))
  return (
    <SettingsDialogShell title={title} onBack={onBack} onClose={onClose}
      backTestID={backTestID} backLabel={translateUntrusted('models.back')} closeLabel={translateUntrusted('close')}
      {...(contentKey === undefined ? {} : { contentKey })}
      {...(contentDirection === undefined ? {} : { contentDirection })}
      topInset={insets.top} bottomInset={insets.bottom} opaqueBackdrop scrollContent={false}>
      {children}
    </SettingsDialogShell>
  )
}
