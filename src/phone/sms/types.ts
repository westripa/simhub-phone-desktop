export type SmsDirection = 'inbound' | 'outbound'
export type SmsStreamState = 'disconnected' | 'connecting' | 'live' | 'error'

export interface SmsThread {
  id: string
  own_number: string
  peer_number: string
  last_backend: string
  last_line_ref?: string
  unread_count: number
  last_message_at: string
  last_body_preview?: string
  last_summary?: string
  last_category?: string
  ai_suspended: boolean
}

export interface SmsMessage {
  id: string
  thread_id: string
  direction: SmsDirection
  own_number: string
  peer_number: string
  backend_source: string
  line_ref?: string
  body: string
  kind: string
  engine_msg_id?: number
  idempotency_key?: string
  source_actor: string
  status: string
  failure_reason?: string
  created_at: string
  updated_at: string
}

export interface SmsSendRequest {
  own_number: string
  to: string
  body: string
  idempotency_key: string
}

export interface SmsSendOutcome {
  message: SmsMessage
  replayed: boolean
  uncertain: boolean
}

export interface SmsAnalysis {
  id: string
  message_id: string
  thread_id: string
  category: string
  otp_code?: string
  risk_level: 'normal' | 'spam' | 'phishing' | 'carrier_warning' | string
  summary: string
  suggested_reply?: string
  action_taken?: string
  usage_json?: Record<string, unknown>
  created_at: string
}

export interface SmsApproval {
  id: string
  thread_id: string
  trigger_message_id?: string
  draft_body: string
  rationale?: string
  status: 'pending' | 'sending' | 'approved' | 'edited_sent' | 'rejected' | 'expired' | string
  expires_at: string
  resolved_by?: string
  sent_message_id?: string
  created_at: string
  updated_at: string
}

export interface SmsResolveApprovalOutcome {
  approval: SmsApproval
  send?: SmsSendOutcome
}

export interface SmsEvent {
  seq: number
  epoch: string
  type: string
  thread_id: string
  own_number: string
  message?: SmsMessage
  analysis?: SmsAnalysis
  approval?: SmsApproval
  reason?: string
  observed_at: string
}

const smsEndpointStorageKey = 'simhub.phone.sms.endpoint.v1'
type EndpointStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]'
}

export function normalizeGatewayBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('请输入网关 HTTP(S) 地址。')
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('网关地址格式无效，请填写如 https://gateway.example.com 或 http://127.0.0.1:8463。')
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.host) {
    throw new Error('网关地址须使用 https://（仅本机回环地址允许 http://）。')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('网关地址不应包含凭据、查询参数或片段。')
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new Error('非本机回环地址必须使用 https:// 连接网关短信通道。')
  }
  const cleanPath = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${cleanPath === '/' ? '' : cleanPath}`
}

export function deriveGatewayBaseUrlFromSipServer(server?: string): string {
  const raw = server?.trim()
  if (!raw) return ''
  try {
    const url = new URL(raw)
    if (url.protocol === 'wss:') {
      return `https://${url.host}`
    }
    if (url.protocol === 'ws:' && isLoopbackHost(url.hostname)) {
      return `http://${url.host}`
    }
    return ''
  } catch {
    return ''
  }
}

export function parseProvisioningSmsHint(raw: string): { baseUrl: string; token: string } | null {
  let value = raw.trim()
  if (!value) return null
  const lower = value.toLowerCase()
  if (lower.startsWith('linphone-config://')) {
    value = value.slice('linphone-config://'.length).trim()
  } else if (lower.startsWith('linphone-config:')) {
    value = value.slice('linphone-config:'.length).trim()
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  const match = /^(.*)\/provisioning\/([A-Za-z0-9._~-]{20,128})\/?$/.exec(parsed.pathname)
  if (!match) return null
  const prefix = match[1].replace(/\/api\/v1$/, '')
  const candidateBase = `${parsed.origin}${prefix}`
  try {
    const baseUrl = normalizeGatewayBaseUrl(candidateBase)
    return { baseUrl, token: match[2] }
  } catch {
    return null
  }
}

const otpKeywordPattern = /(验证码|校验码|动态码|确认码|code|otp|passcode|pin|verification)/i
const otpDigitPattern = /\b([0-9]{4,8})\b/g

export function extractOtpCode(body: string): string | null {
  if (!body || !otpKeywordPattern.test(body)) return null
  const matches = [...body.matchAll(otpDigitPattern)]
  if (!matches.length) return null
  const fourToSix = matches.find(m => m[1].length >= 4 && m[1].length <= 6)
  return (fourToSix ?? matches[0])[1] ?? null
}

export function generateIdempotencyKey(): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  if (uuid) return uuid
  return `sms-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function smsStatusLabel(status: string): string {
  switch (status) {
    case 'queued':
      return '发送中'
    case 'accepted':
      return '已受理'
    case 'delivered':
      return '已送达'
    case 'failed':
      return '发送失败'
    case 'unknown':
      return '状态未确认'
    case 'received':
      return '已接收'
    default:
      return status || '未知'
  }
}

export type SmsBadgeVariant = 'info' | 'secondary' | 'success' | 'warning' | 'error'

export function smsStatusVariant(status: string): SmsBadgeVariant {
  switch (status) {
    case 'delivered':
      return 'success'
    case 'accepted':
    case 'queued':
      return 'info'
    case 'unknown':
      return 'warning'
    case 'failed':
      return 'error'
    default:
      return 'secondary'
  }
}

export function smsActorLabel(actor: string): string {
  switch (actor) {
    case 'ai_auto':
      return 'AI 自动'
    case 'ai_approved':
      return 'AI 审批'
    case 'human':
      return '人工'
    default:
      return actor || ''
  }
}

// Explicit allow-list: only persist the non-secret baseUrl, never any Bearer token.
export function loadSmsBaseUrl(storage?: EndpointStorage): string {
  try {
    const target = storage ?? globalThis.localStorage
    const parsed = JSON.parse(target.getItem(smsEndpointStorageKey) ?? 'null') as { version?: unknown; baseUrl?: unknown } | null
    if (!parsed || parsed.version !== 1 || typeof parsed.baseUrl !== 'string') return ''
    return normalizeGatewayBaseUrl(parsed.baseUrl)
  } catch {
    return ''
  }
}

export function saveSmsBaseUrl(baseUrl: string, storage?: EndpointStorage): boolean {
  try {
    const target = storage ?? globalThis.localStorage
    const clean = baseUrl.trim()
    if (!clean) {
      target.removeItem(smsEndpointStorageKey)
      return true
    }
    const normalized = normalizeGatewayBaseUrl(clean)
    target.setItem(smsEndpointStorageKey, JSON.stringify({ version: 1, baseUrl: normalized }))
    return true
  } catch {
    return false
  }
}
