import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { SmsApiClient } from './client'
import { connectSmsEventStream } from './sse'
import {
  deriveGatewayBaseUrlFromSipServer,
  generateIdempotencyKey,
  loadSmsBaseUrl,
  normalizeGatewayBaseUrl,
  parseProvisioningSmsHint,
  saveSmsBaseUrl,
  type SmsAnalysis,
  type SmsApproval,
  type SmsEvent,
  type SmsMessage,
  type SmsResolveApprovalOutcome,
  type SmsSendOutcome,
  type SmsStreamState,
  type SmsThread,
} from './types'

export interface SmsDataState {
  threads: SmsThread[]
  messagesByThread: Record<string, SmsMessage[]>
  analysesByThread: Record<string, SmsAnalysis[]>
  approvalsByThread: Record<string, SmsApproval[]>
}

export const emptySmsDataState: SmsDataState = {
  threads: [],
  messagesByThread: {},
  analysesByThread: {},
  approvalsByThread: {},
}

function compareTimestampAsc(a: SmsMessage, b: SmsMessage): number {
  const ta = Date.parse(a.created_at) || 0
  const tb = Date.parse(b.created_at) || 0
  if (ta !== tb) return ta - tb
  return a.id.localeCompare(b.id)
}

function sortThreadsDesc(threads: SmsThread[]): SmsThread[] {
  return [...threads].sort((a, b) => {
    const ta = Date.parse(a.last_message_at) || 0
    const tb = Date.parse(b.last_message_at) || 0
    if (ta !== tb) return tb - ta
    return b.id.localeCompare(a.id)
  })
}

export function upsertMessageSorted(list: SmsMessage[], incoming: SmsMessage): SmsMessage[] {
  const idx = list.findIndex(item => item.id === incoming.id)
  const next = idx === -1 ? [...list, incoming] : list.map((item, i) => (i === idx ? incoming : item))
  next.sort(compareTimestampAsc)
  return next
}

function upsertById<T extends { id: string }>(list: T[], incoming: T): T[] {
  const idx = list.findIndex(item => item.id === incoming.id)
  return idx === -1 ? [incoming, ...list] : list.map((item, i) => (i === idx ? incoming : item))
}

function previewText(body: string): string {
  const clean = body.replace(/[\r\n]+/g, ' ').trim()
  return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean
}

export function applySmsEventToState(
  state: SmsDataState,
  ev: SmsEvent,
  activeThreadId: string | null,
): { next: SmsDataState; shouldMarkRead: boolean; riskAlert?: string } {
  let messagesByThread = state.messagesByThread
  let analysesByThread = state.analysesByThread
  let approvalsByThread = state.approvalsByThread
  if (ev.message && ev.thread_id) {
    const existing = state.messagesByThread[ev.thread_id] ?? []
    messagesByThread = {
      ...state.messagesByThread,
      [ev.thread_id]: upsertMessageSorted(existing, ev.message),
    }
  }
  if (ev.analysis && ev.thread_id) {
    const existing = state.analysesByThread[ev.thread_id] ?? []
    analysesByThread = {
      ...state.analysesByThread,
      [ev.thread_id]: upsertById(existing, ev.analysis),
    }
  }
  if (ev.approval && ev.thread_id) {
    const existing = state.approvalsByThread[ev.thread_id] ?? []
    approvalsByThread = {
      ...state.approvalsByThread,
      [ev.thread_id]: upsertById(existing, ev.approval),
    }
  }

  let shouldMarkRead = false
  let riskAlert: string | undefined
  let threads = state.threads

  if (ev.thread_id) {
    const existingThread = state.threads.find(t => t.id === ev.thread_id)
    const msg = ev.message
    const isActive = activeThreadId === ev.thread_id

    if (ev.type === 'sms.risk_alert') {
      riskAlert = `号码 ${ev.own_number || existingThread?.own_number || ''} 收到运营商风控提醒，已暂停 AI 自动外发。`
    }

    if (existingThread) {
      const unreadDelta = ev.type === 'sms.received' && !isActive ? 1 : 0
      if (ev.type === 'sms.received' && isActive) {
        shouldMarkRead = true
      }
      const updated: SmsThread = {
        ...existingThread,
        ...(msg ? {
          last_message_at: msg.created_at || existingThread.last_message_at,
          last_body_preview: previewText(msg.body) || existingThread.last_body_preview,
          last_backend: msg.backend_source || existingThread.last_backend,
          last_line_ref: msg.line_ref ?? existingThread.last_line_ref,
        } : {}),
        ...(ev.analysis ? {
          last_category: ev.analysis.category || existingThread.last_category,
          last_summary: ev.analysis.summary || existingThread.last_summary,
        } : {}),
        unread_count: isActive ? 0 : existingThread.unread_count + unreadDelta,
        ai_suspended: existingThread.ai_suspended || ev.type === 'sms.risk_alert',
      }
      threads = sortThreadsDesc(state.threads.map(t => (t.id === ev.thread_id ? updated : t)))
    } else if (msg) {
      if (ev.type === 'sms.received' && isActive) {
        shouldMarkRead = true
      }
      const created: SmsThread = {
        id: ev.thread_id,
        own_number: msg.own_number || ev.own_number,
        peer_number: msg.peer_number,
        last_backend: msg.backend_source,
        last_line_ref: msg.line_ref,
        unread_count: ev.type === 'sms.received' && !isActive ? 1 : 0,
        last_message_at: msg.created_at || ev.observed_at,
        last_body_preview: previewText(msg.body),
        ai_suspended: ev.type === 'sms.risk_alert',
      }
      threads = sortThreadsDesc([created, ...state.threads])
    }
  }

  return {
    next: { threads, messagesByThread, analysesByThread, approvalsByThread },
    shouldMarkRead,
    riskAlert,
  }
}

export function applySentMessageToState(state: SmsDataState, msg: SmsMessage): SmsDataState {
  const existingMsgs = state.messagesByThread[msg.thread_id] ?? []
  const messagesByThread = {
    ...state.messagesByThread,
    [msg.thread_id]: upsertMessageSorted(existingMsgs, msg),
  }
  const existingThread = state.threads.find(t => t.id === msg.thread_id)
  const nextThread: SmsThread = existingThread
    ? {
        ...existingThread,
        last_backend: msg.backend_source || existingThread.last_backend,
        last_line_ref: msg.line_ref ?? existingThread.last_line_ref,
        last_message_at: msg.created_at || existingThread.last_message_at,
        last_body_preview: previewText(msg.body) || existingThread.last_body_preview,
      }
    : {
        id: msg.thread_id,
        own_number: msg.own_number,
        peer_number: msg.peer_number,
        last_backend: msg.backend_source,
        last_line_ref: msg.line_ref,
        unread_count: 0,
        last_message_at: msg.created_at,
        last_body_preview: previewText(msg.body),
        ai_suspended: false,
      }
  const threads = existingThread
    ? sortThreadsDesc(state.threads.map(t => (t.id === msg.thread_id ? nextThread : t)))
    : sortThreadsDesc([nextThread, ...state.threads])

  return { ...state, threads, messagesByThread }
}

export function useSms(options: { defaultServer?: string; ownNumbers: string[] }) {
  const [baseUrl, setBaseUrl] = useState<string>(() => {
    return loadSmsBaseUrl() || deriveGatewayBaseUrlFromSipServer(options.defaultServer)
  })
  // Bearer token stays strictly in React memory; never written to localStorage/sessionStorage.
  const [token, setToken] = useState('')
  const [connected, setConnected] = useState(false)
  const [streamState, setStreamState] = useState<SmsStreamState>('disconnected')
  const [streamNotice, setStreamNotice] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [riskAlert, setRiskAlert] = useState('')
  const [data, setData] = useState<SmsDataState>(emptySmsDataState)
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null)
  const [composeOpen, setComposeOpen] = useState(false)
  const [loadingThreads, setLoadingThreads] = useState(false)
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [sending, setSending] = useState(false)
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null)
  const [epochNonce, setEpochNonce] = useState(0)

  const selectedThreadRef = useRef<string | null>(null)
  selectedThreadRef.current = selectedThreadId

  const clientRef = useRef<SmsApiClient | null>(null)
  const streamAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (connected || baseUrl.trim()) return
    const derived = deriveGatewayBaseUrlFromSipServer(options.defaultServer)
    if (derived) setBaseUrl(derived)
  }, [options.defaultServer, baseUrl, connected])

  const loadThreadMessages = useCallback(async (threadId: string, client: SmsApiClient, markRead: boolean) => {
    setLoadingMessages(true)
    try {
      const detail = await client.getThreadDetail(threadId)
      setData(prev => ({
        ...prev,
        messagesByThread: {
          ...prev.messagesByThread,
          [threadId]: detail.messages,
        },
        analysesByThread: {
          ...prev.analysesByThread,
          [threadId]: detail.analyses,
        },
        approvalsByThread: {
          ...prev.approvalsByThread,
          [threadId]: detail.approvals,
        },
      }))
      if (markRead) {
        await client.markThreadRead(threadId).catch(() => {})
        setData(prev => ({
          ...prev,
          threads: prev.threads.map(t => (t.id === threadId ? { ...t, unread_count: 0 } : t)),
        }))
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载短信消息失败。')
    } finally {
      setLoadingMessages(false)
    }
  }, [])

  const refreshThreads = useCallback(async () => {
    const client = clientRef.current
    if (!client) return
    setLoadingThreads(true)
    setError('')
    try {
      const res = await client.listThreads({ limit: 100 })
      const sorted = sortThreadsDesc(res.threads)
      setData(prev => ({
        ...prev,
        threads: sorted,
      }))
      const currentId = selectedThreadRef.current
      if (currentId && sorted.some(t => t.id === currentId)) {
        const currentThread = sorted.find(t => t.id === currentId)
        await loadThreadMessages(currentId, client, (currentThread?.unread_count ?? 0) > 0)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '刷新短信会话失败。')
    } finally {
      setLoadingThreads(false)
    }
  }, [loadThreadMessages])

  const disconnect = useCallback(() => {
    streamAbortRef.current?.abort()
    streamAbortRef.current = null
    clientRef.current = null
    setToken('')
    setConnected(false)
    setStreamState('disconnected')
    setStreamNotice('')
    setComposeOpen(false)
    setSelectedThreadId(null)
    setData(emptySmsDataState)
    setError('')
    setNotice('')
    setRiskAlert('')
  }, [])

  useEffect(() => {
    return () => {
      streamAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (!connected || !token || !baseUrl) return
    const controller = new AbortController()
    streamAbortRef.current = controller

    void connectSmsEventStream({
      baseUrl,
      token,
      signal: controller.signal,
      onStateChange: (nextState, msg) => {
        setStreamState(nextState)
        setStreamNotice(msg ?? '')
      },
      onEpochReset: () => {
        setEpochNonce(n => n + 1)
      },
      onEvent: ev => {
        const activeId = selectedThreadRef.current
        let markReadNeeded = false
        setData(prev => {
          const outcome = applySmsEventToState(prev, ev, activeId)
          markReadNeeded = outcome.shouldMarkRead
          if (outcome.riskAlert) setRiskAlert(outcome.riskAlert)
          return outcome.next
        })
        if (markReadNeeded && ev.thread_id) {
          void clientRef.current?.markThreadRead(ev.thread_id).catch(() => {})
        }
      },
    })

    return () => {
      controller.abort()
    }
  }, [connected, baseUrl, token])

  useEffect(() => {
    if (!connected || epochNonce === 0) return
    void refreshThreads()
  }, [connected, epochNonce, refreshThreads])

  const connect = useCallback(async (rawUrl: string, rawToken: string) => {
    setError('')
    setNotice('')
    let targetUrl = rawUrl.trim()
    let targetToken = rawToken.trim()

    const hintFromToken = parseProvisioningSmsHint(targetToken)
    const hintFromUrl = parseProvisioningSmsHint(targetUrl)
    const hint = hintFromToken ?? hintFromUrl
    if (hint) {
      targetUrl = hint.baseUrl
      targetToken = hint.token
    }

    const normalizedUrl = normalizeGatewayBaseUrl(targetUrl)
    const client = new SmsApiClient(normalizedUrl, targetToken)
    setLoadingThreads(true)
    try {
      const res = await client.listThreads({ limit: 100 })
      const sorted = sortThreadsDesc(res.threads)
      saveSmsBaseUrl(normalizedUrl)
      clientRef.current = client
      setBaseUrl(normalizedUrl)
      setToken(targetToken)
      setConnected(true)
      setData({ threads: sorted, messagesByThread: {}, analysesByThread: {}, approvalsByThread: {} })
      const firstId = sorted[0]?.id ?? null
      setSelectedThreadId(firstId)
      setComposeOpen(sorted.length === 0)
      if (firstId) {
        await loadThreadMessages(firstId, client, (sorted[0]?.unread_count ?? 0) > 0)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法连接短信通道。')
    } finally {
      setLoadingThreads(false)
    }
  }, [loadThreadMessages])

  const selectThread = useCallback((threadId: string) => {
    setComposeOpen(false)
    setSelectedThreadId(threadId)
    setError('')
    const client = clientRef.current
    if (!client) return
    const thread = data.threads.find(t => t.id === threadId)
    void loadThreadMessages(threadId, client, (thread?.unread_count ?? 0) > 0)
  }, [data.threads, loadThreadMessages])

  const startCompose = useCallback(() => {
    setComposeOpen(true)
    setError('')
    setNotice('')
  }, [])

  const sendMessage = useCallback(async (ownNumber: string, to: string, body: string): Promise<SmsSendOutcome | null> => {
    const client = clientRef.current
    if (!client) {
      setError('请先连接短信通道。')
      return null
    }
    const cleanOwn = ownNumber.trim()
    const cleanTo = to.trim()
    const cleanBody = body.trim()
    if (!cleanOwn || !cleanTo || !cleanBody) {
      setError('本机号码、收件人号码和短信内容均不能为空。')
      return null
    }
    setSending(true)
    setError('')
    setNotice('')
    try {
      const outcome = await client.sendMessage({
        own_number: cleanOwn,
        to: cleanTo,
        body: body,
        idempotency_key: generateIdempotencyKey(),
      })
      setData(prev => applySentMessageToState(prev, outcome.message))
      setSelectedThreadId(outcome.message.thread_id)
      setComposeOpen(false)
      if (outcome.uncertain) {
        setNotice('网关发信状态未确认（已记为 unknown），系统将自动对账，请勿重复发送。')
      }
      return outcome
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '发送短信失败。')
      return null
    } finally {
      setSending(false)
    }
  }, [])

  const resolveApproval = useCallback(async (
    approvalId: string,
    action: 'approve' | 'reject',
    editedBody?: string,
  ): Promise<SmsResolveApprovalOutcome | null> => {
    const client = clientRef.current
    if (!client) {
      setError('请先连接短信通道。')
      return null
    }
    setResolvingApprovalId(approvalId)
    setError('')
    setNotice('')
    try {
      const outcome = await client.resolveApproval(approvalId, action, editedBody)
      setData(prev => {
        let next = prev
        if (outcome.send?.message) {
          next = applySentMessageToState(next, outcome.send.message)
        }
        const tid = outcome.approval.thread_id
        const existing = next.approvalsByThread[tid] ?? []
        return {
          ...next,
          approvalsByThread: {
            ...next.approvalsByThread,
            [tid]: upsertById(existing, outcome.approval),
          },
        }
      })
      if (outcome.send?.uncertain) {
        setNotice('网关发信状态未确认（已记为 unknown），系统将自动对账，请勿重复发送。')
      }
      return outcome
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '处理 AI 建议回复失败。')
      return null
    } finally {
      setResolvingApprovalId(null)
    }
  }, [])

  const activeThread = useMemo(
    () => data.threads.find(t => t.id === selectedThreadId) ?? null,
    [data.threads, selectedThreadId],
  )

  const activeMessages = useMemo(
    () => (selectedThreadId ? (data.messagesByThread[selectedThreadId] ?? []) : []),
    [data.messagesByThread, selectedThreadId],
  )

  const activeAnalyses = useMemo(
    () => (selectedThreadId ? (data.analysesByThread[selectedThreadId] ?? []) : []),
    [data.analysesByThread, selectedThreadId],
  )

  const activePendingApprovals = useMemo(() => {
    if (!selectedThreadId) return []
    return (data.approvalsByThread[selectedThreadId] ?? []).filter(a => a.status === 'pending')
  }, [data.approvalsByThread, selectedThreadId])

  const totalUnread = useMemo(
    () => data.threads.reduce((sum, t) => sum + (t.unread_count || 0), 0),
    [data.threads],
  )

  const availableOwnNumbers = useMemo(() => {
    const set = new Set<string>()
    for (const num of options.ownNumbers) {
      const n = num.trim()
      if (n) set.add(n)
    }
    for (const t of data.threads) {
      const n = t.own_number.trim()
      if (n) set.add(n)
    }
    return [...set]
  }, [options.ownNumbers, data.threads])

  return {
    baseUrl,
    connected,
    streamState,
    streamNotice,
    error,
    notice,
    riskAlert,
    threads: data.threads,
    activeThread,
    activeMessages,
    activeAnalyses,
    activePendingApprovals,
    selectedThreadId,
    composeOpen,
    loadingThreads,
    loadingMessages,
    sending,
    resolvingApprovalId,
    totalUnread,
    availableOwnNumbers,
    setBaseUrl,
    clearError: () => setError(''),
    clearNotice: () => setNotice(''),
    clearRiskAlert: () => setRiskAlert(''),
    connect,
    disconnect,
    refreshThreads,
    selectThread,
    startCompose,
    sendMessage,
    resolveApproval,
  }
}

export type SmsController = ReturnType<typeof useSms>
