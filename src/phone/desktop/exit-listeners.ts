import type { UnlistenFn } from '@tauri-apps/api/event'
import type { CloseRequestedEvent, Window } from '@tauri-apps/api/window'

export function watchDesktopExitRequests({
  onWindow,
  onClose,
  onQuit,
  onError,
}: {
  onWindow: (win: Window) => void
  onClose: (win: Window, event: CloseRequestedEvent) => void | Promise<void>
  onQuit: (win: Window) => void | Promise<void>
  onError: () => void
}): UnlistenFn {
  let disposed = false
  let unlistenClose: UnlistenFn | undefined
  let unlistenQuit: UnlistenFn | undefined

  void Promise.all([import('@tauri-apps/api/window'), import('@tauri-apps/api/event')])
    .then(async ([{ getCurrentWindow }, { listen }]) => {
      if (disposed) return
      const win = getCurrentWindow()
      onWindow(win)
      const stopClose = await win.onCloseRequested(event => onClose(win, event))
      if (disposed) {
        await stopClose()
        return
      }
      unlistenClose = stopClose

      const stopQuit = await listen('simhub://quit-requested', () => onQuit(win))
      if (disposed) await stopQuit()
      else unlistenQuit = stopQuit
    })
    .catch(() => {
      if (!disposed) onError()
    })

  return () => {
    disposed = true
    unlistenClose?.()
    unlistenQuit?.()
  }
}
