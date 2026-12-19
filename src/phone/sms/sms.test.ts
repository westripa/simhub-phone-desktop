import { describe, expect, it } from 'bun:test'
import { SmsApiClient, SmsApiError } from './client'
import { connectSmsEventStream, parseSseBlock } from './sse'
import {
  deriveGatewayBaseUrlFromSipServer,
  extractOtpCode,
  loadSmsBaseUrl,
  normalizeGatewayBaseUrl,
  parseProvisioningSmsHint,
  saveSmsBaseUrl,
  type SmsEvent,
} from './types'
import { applySmsEventToState, emptySmsDataState } from './use-sms'

function makeMemoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(k: string) {
      return store.get(k) ?? null
    },
    key(index: number) {
      return [...store.keys()][index] ?? null
    },
    removeItem(k: string) {
      store.delete(k)
    },
    setItem(k: string, v: string) {
      store.set(k, v)
    },
  }
}

describe('sms types and security helpers', () => {
  it('enforces https or loopback http URLs without credentials', () => {
    expect(normalizeGatewayBaseUrl('https://gw.example.com/')).toBe('https://gw.example.com')
    expect(normalizeGatewayBaseUrl('http://127.0.0.1:8463/')).toBe('http://127.0.0.1:8463')
    expect(() => normalizeGatewayBaseUrl('http://192.168.1.5:8463')).toThrow()
    expect(() => normalizeGatewayBaseUrl('https://user:pass@gw.example.com')).toThrow()
    expect(() => normalizeGatewayBaseUrl('https://gw.example.com?token=123')).toThrow()
  })

  it('persists only baseUrl and derives provisioning/SIP URLs safely', () => {
    const storage = makeMemoryStorage()
    expect(saveSmsBaseUrl('https://gw.example.com/', storage)).toBe(true)
    expect(loadSmsBaseUrl(storage)).toBe('https://gw.example.com')
    const rawStored = storage.getItem('simhub.phone.sms.endpoint.v1') ?? ''
    expect(rawStored).not.toContain('token')

    expect(deriveGatewayBaseUrlFromSipServer('wss://gw.example.com/sip')).toBe('https://gw.example.com')
    expect(deriveGatewayBaseUrlFromSipServer('ws://127.0.0.1:8463/sip')).toBe('http://127.0.0.1:8463')
    expect(deriveGatewayBaseUrlFromSipServer('ws://10.0.0.5:8463/sip')).toBe('')

    expect(
      parseProvisioningSmsHint('linphone-config://https://gw.example.com/api/v1/provisioning/tok_abcdefghijklmnopqrstu'),
    ).toEqual({
      baseUrl: 'https://gw.example.com',
      token: 'tok_abcdefghijklmnopqrstu',
    })
  })

  it('extracts verification codes only when OTP context exists', () => {
    expect(extractOtpCode('【SimHub】您的登录验证码是 482910，5分钟内有效。')).toBe('482910')
    expect(extractOtpCode('Your verification code is 7391.')).toBe('7391')
    expect(extractOtpCode('请回电分机 10086 咨询订单问题。')).toBeNull()
  })
})

describe('SmsApiClient', () => {
  it('sends bearer + idempotency headers, handles 202 uncertain, sorts messages ascending, and maps errors', async () => {
    const seenRequests: Array<{ url: string; auth: string | null; idem: string | null }> = []
    const client = new SmsApiClient('https://gw.example.com', 'secret-token-1234567890', async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const headers = new Headers(init?.headers)
      seenRequests.push({
        url,
        auth: headers.get('Authorization'),
        idem: headers.get('Idempotency-Key'),
      })

      if (url.endsWith('/api/v1/sms/threads/t1/messages')) {
        return new Response(
          JSON.stringify({
            messages: [
              { id: 'm2', thread_id: 't1', direction: 'outbound', own_number: '+1', peer_number: '+2', backend_source: 'card_engine', body: 'second', kind: 'sms', source_actor: 'human', status: 'delivered', created_at: '2026-12-04T10:02:00Z', updated_at: '2026-12-04T10:02:00Z' },
              { id: 'm1', thread_id: 't1', direction: 'inbound', own_number: '+1', peer_number: '+2', backend_source: 'card_engine', body: 'first', kind: 'sms', source_actor: 'human', status: 'received', created_at: '2026-12-04T10:01:00Z', updated_at: '2026-12-04T10:01:00Z' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.endsWith('/api/v1/sms/messages') && seenRequests.length === 2) {
        return new Response(
          JSON.stringify({
            message: { id: 'm3', thread_id: 't1', direction: 'outbound', own_number: '+1', peer_number: '+2', backend_source: 'card_engine', body: 'maybe', kind: 'sms', source_actor: 'human', status: 'unknown', created_at: '2026-12-04T10:03:00Z', updated_at: '2026-12-04T10:03:00Z' },
            replayed: false,
            uncertain: false,
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        )
      }

      return new Response(
        JSON.stringify({ error: { code: 'FORBIDDEN', message: 'FORBIDDEN' } }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const msgs = await client.listMessages('t1')
    expect(msgs.map(m => m.id)).toEqual(['m1', 'm2'])
    expect(seenRequests[0].auth).toBe('Bearer secret-token-1234567890')

    const outcome = await client.sendMessage({
      own_number: '+1',
      to: '+2',
      body: 'maybe',
      idempotency_key: 'idem-1',
    })
    expect(outcome.uncertain).toBe(true)
    expect(seenRequests[1].idem).toBe('idem-1')

    await expect(
      client.sendMessage({ own_number: '+9', to: '+2', body: 'spoof', idempotency_key: 'idem-2' }),
    ).rejects.toBeInstanceOf(SmsApiError)
  })
})

describe('connectSmsEventStream and state reducer', () => {
  it('ignores keepalive comments, tracks cursor, triggers onEpochReset, and stops on 401', async () => {
    expect(parseSseBlock(': keepalive')).toBeNull()

    const enc = new TextEncoder()
    const events: SmsEvent[] = []
    let epochResets = 0
    let callNum = 0
    const seenUrls: string[] = []
    const ac = new AbortController()

    await connectSmsEventStream({
      baseUrl: 'http://127.0.0.1:8463',
      token: 'tok-stream',
      reconnectDelaysMs: [1],
      signal: ac.signal,
      onEpochReset: () => {
        epochResets++
      },
      onStateChange: () => {},
      onEvent: ev => {
        events.push(ev)
      },
      fetcher: async input => {
        seenUrls.push(typeof input === 'string' ? input : input.toString())
        callNum++
        if (callNum === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(enc.encode(': keepalive\n\n'))
              controller.enqueue(enc.encode('id: 5\nevent: sms.received\ndata: {"seq":5,"epoch":"ep-1","type":"sms.received","thread_id":"t1","own_number":"+1","observed_at":"2026-12-04T10:00:00Z"}\n\n'))
              controller.close()
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream', 'X-Event-Epoch': 'ep-1' },
          })
        }
        if (callNum === 2) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(enc.encode('id: 1\nevent: sms.status\ndata: {"seq":1,"epoch":"ep-2","type":"sms.status","thread_id":"t1","own_number":"+1","observed_at":"2026-12-04T10:01:00Z"}\n\n'))
              controller.close()
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream', 'X-Event-Epoch': 'ep-2' },
          })
        }
        return new Response('unauthorized', { status: 401 })
      },
    })

    expect(seenUrls[0]).toBe('http://127.0.0.1:8463/api/v1/sms/events?after=0')
    expect(seenUrls[1]).toBe('http://127.0.0.1:8463/api/v1/sms/events?after=5')
    // Epoch changed to ep-2 (triggering onEpochReset once), then delivered ep-2 seq=1 before disconnect -> reconnect resumes from after=1, then stops immediately on 401.
    expect(seenUrls[2]).toBe('http://127.0.0.1:8463/api/v1/sms/events?after=1')
    expect(seenUrls.length).toBe(3)
    expect(epochResets).toBe(1)
    expect(events.map(e => e.type)).toEqual(['sms.received', 'sms.status'])
  })

  it('reduces unread count, deduplicates status updates, and marks ai_suspended on risk alert', () => {
    const received = applySmsEventToState(
      emptySmsDataState,
      {
        seq: 1,
        epoch: 'ep-1',
        type: 'sms.received',
        thread_id: 't1',
        own_number: '+1',
        observed_at: '2026-12-04T10:00:00Z',
        message: {
          id: 'm1',
          thread_id: 't1',
          direction: 'inbound',
          own_number: '+1',
          peer_number: '+2',
          backend_source: 'card_engine',
          body: 'hello',
          kind: 'sms',
          source_actor: 'human',
          status: 'received',
          created_at: '2026-12-04T10:00:00Z',
          updated_at: '2026-12-04T10:00:00Z',
        },
      },
      null,
    )
    expect(received.next.threads[0].unread_count).toBe(1)
    expect(received.shouldMarkRead).toBe(false)

    const risk = applySmsEventToState(
      received.next,
      {
        seq: 2,
        epoch: 'ep-1',
        type: 'sms.risk_alert',
        thread_id: 't1',
        own_number: '+1',
        reason: 'carrier_warning_ai_suspended',
        observed_at: '2026-12-04T10:01:00Z',
      },
      't1',
    )
    expect(risk.next.threads[0].ai_suspended).toBe(true)
    expect(risk.next.threads[0].unread_count).toBe(0)
    expect(risk.riskAlert).toContain('暂停 AI')

    const analyzed = applySmsEventToState(
      risk.next,
      {
        seq: 3,
        epoch: 'ep-1',
        type: 'sms.analysis_ready',
        thread_id: 't1',
        own_number: '+1',
        observed_at: '2026-12-04T10:02:00Z',
        analysis: {
          id: 'ana-1',
          message_id: 'm1',
          thread_id: 't1',
          category: '客服咨询',
          risk_level: 'normal',
          summary: '客户询问订单状态',
          created_at: '2026-12-04T10:02:00Z',
        },
      },
      't1',
    )
    expect(analyzed.next.analysesByThread.t1?.length).toBe(1)
    expect(analyzed.next.threads[0].last_category).toBe('客服咨询')

    const approved = applySmsEventToState(
      analyzed.next,
      {
        seq: 4,
        epoch: 'ep-1',
        type: 'sms.approval_pending',
        thread_id: 't1',
        own_number: '+1',
        observed_at: '2026-12-04T10:03:00Z',
        approval: {
          id: 'apr-1',
          thread_id: 't1',
          draft_body: '您好，订单正在派送中。',
          rationale: '客服咨询草稿',
          status: 'pending',
          expires_at: '2026-12-05T10:03:00Z',
          created_at: '2026-12-04T10:03:00Z',
          updated_at: '2026-12-04T10:03:00Z',
        },
      },
      't1',
    )
    expect(approved.next.approvalsByThread.t1?.length).toBe(1)
  })
})
