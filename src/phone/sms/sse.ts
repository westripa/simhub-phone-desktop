import type { Fetcher } from './client'
import { normalizeGatewayBaseUrl, type SmsEvent, type SmsStreamState } from './types'

export interface ParsedSseBlock {
  id?: string
  event?: string
  data?: string
}

export function parseSseBlock(rawBlock: string): ParsedSseBlock | null {
  const normalized = rawBlock.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const dataLines: string[] = []
  let id: string | undefined
  let event: string | undefined

  for (const line of normalized.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    if (field === 'data') dataLines.push(value)
    else if (field === 'event') event = value
    else if (field === 'id') id = value
  }

  if (!dataLines.length && id === undefined && event === undefined) {
    return null
  }
  return {
    ...(id !== undefined ? { id } : {}),
    ...(event !== undefined ? { event } : {}),
    ...(dataLines.length ? { data: dataLines.join('\n') } : {}),
  }
}

function waitWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function connectSmsEventStream(options: {
  baseUrl: string
  token: string
  initialAfter?: number
  fetcher?: Fetcher
  signal: AbortSignal
  onStateChange: (state: SmsStreamState, message?: string) => void
  onEvent: (ev: SmsEvent) => void
  onEpochReset?: () => void
  reconnectDelaysMs?: number[]
}): Promise<void> {
  const base = normalizeGatewayBaseUrl(options.baseUrl)
  const fetcher: Fetcher = options.fetcher ?? ((input, init) => fetch(input, init))
  const delays = options.reconnectDelaysMs?.length ? options.reconnectDelaysMs : [1000, 2000, 5000, 10000]

  let after = Math.max(0, options.initialAfter ?? 0)
  let lastEpoch = ''
  let attempt = 0

  while (!options.signal.aborted) {
    options.onStateChange('connecting')
    let response: Response
    try {
      const url = `${base}/api/v1/sms/events?after=${after}`
      response = await fetcher(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${options.token}`,
          Accept: 'text/event-stream',
        },
        cache: 'no-store',
        signal: options.signal,
      })
    } catch {
      if (options.signal.aborted) break
      const delay = delays[Math.min(attempt, delays.length - 1)]
      attempt++
      options.onStateChange('error', '短信实时通道连接中断，正在重连…')
      if (!(await waitWithAbort(delay, options.signal))) break
      continue
    }

    if (response.status === 401 || response.status === 403) {
      options.onStateChange(
        'error',
        response.status === 401
          ? '短信通道 Token 无效或已失效，请重新连接。'
          : '当前 Token 无权订阅短信实时事件。',
      )
      return
    }

    if (!response.ok || !response.body) {
      if (options.signal.aborted) break
      const delay = delays[Math.min(attempt, delays.length - 1)]
      attempt++
      options.onStateChange('error', `短信实时通道返回 HTTP ${response.status}，正在重连…`)
      if (!(await waitWithAbort(delay, options.signal))) break
      continue
    }

    const epochHeader = response.headers?.get?.('X-Event-Epoch')?.trim() ?? ''
    if (lastEpoch && epochHeader && epochHeader !== lastEpoch) {
      lastEpoch = epochHeader
      after = 0
      options.onEpochReset?.()
    } else if (epochHeader) {
      lastEpoch = epochHeader
    }

    attempt = 0
    options.onStateChange('live')

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      while (!options.signal.aborted) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const normalized = buffer.replace(/\r\n/g, '\n')
        const blocks = normalized.split('\n\n')
        buffer = blocks.pop() ?? ''

        for (const rawBlock of blocks) {
          const parsed = parseSseBlock(rawBlock)
          if (!parsed?.data) continue
          try {
            const ev = JSON.parse(parsed.data) as SmsEvent
            if (typeof ev.seq === 'number' && Number.isFinite(ev.seq)) {
              after = Math.max(after, ev.seq)
            }
            if (ev.epoch) {
              if (lastEpoch && ev.epoch !== lastEpoch) {
                lastEpoch = ev.epoch
                after = ev.seq ?? 0
                options.onEpochReset?.()
              } else {
                lastEpoch = ev.epoch
              }
            }
            options.onEvent(ev)
          } catch {
            // Ignore malformed SSE JSON payload rather than tearing down the stream.
          }
        }
      }
      const tail = decoder.decode()
      if (tail) {
        buffer += tail
      }
      for (const rawBlock of buffer.replace(/\r\n/g, '\n').split('\n\n')) {
        const parsed = parseSseBlock(rawBlock)
        if (!parsed?.data) continue
        try {
          const ev = JSON.parse(parsed.data) as SmsEvent
          if (typeof ev.seq === 'number' && Number.isFinite(ev.seq)) {
            after = Math.max(after, ev.seq)
          }
          options.onEvent(ev)
        } catch {
          // Ignore trailing partial JSON.
        }
      }
    } catch {
      // Stream read aborted or failed; loop handles backoff when not aborted.
    } finally {
      try {
        await reader.cancel()
      } catch {
        // Ignore reader cancel errors.
      }
    }

    if (options.signal.aborted) break
    const delay = delays[Math.min(attempt, delays.length - 1)]
    attempt++
    options.onStateChange('error', '短信实时连接已断开，正在重连…')
    if (!(await waitWithAbort(delay, options.signal))) break
  }

  if (options.signal.aborted) {
    options.onStateChange('disconnected')
  }
}
