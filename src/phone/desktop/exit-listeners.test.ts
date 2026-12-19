import { expect, test } from 'bun:test'
import { TauriEvent } from '@tauri-apps/api/event'
import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { watchDesktopExitRequests } from './exit-listeners'

test('托盘退出监听注册失败后，组件卸载仍会解绑已经注册的关窗监听', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { crypto: globalThis.crypto },
  })

  try {
    mockWindows('main')
    const unlistened: unknown[] = []
    mockIPC((command, args) => {
      const event = args && 'event' in args ? args.event : undefined
      if (command === 'plugin:event|listen' && event === TauriEvent.WINDOW_CLOSE_REQUESTED) return 1
      if (command === 'plugin:event|listen' && event === 'simhub://quit-requested') {
        throw new Error('quit listener unavailable')
      }
      if (command === 'plugin:event|unlisten') {
        unlistened.push(event)
        return
      }
      throw new Error(`unexpected Tauri call: ${command}`)
    })

    let registrationFailed!: () => void
    const failed = new Promise<void>(resolve => { registrationFailed = resolve })
    const unmount = watchDesktopExitRequests({
      onWindow: () => {},
      onClose: () => {},
      onQuit: () => {},
      onError: registrationFailed,
    })

    await failed
    expect(unlistened).toEqual([])
    unmount()
    expect(unlistened).toEqual([TauriEvent.WINDOW_CLOSE_REQUESTED])
  } finally {
    clearMocks()
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
