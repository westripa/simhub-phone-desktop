import {
  normalizeGatewayBaseUrl,
  type SmsAnalysis,
  type SmsApproval,
  type SmsMessage,
  type SmsResolveApprovalOutcome,
  type SmsSendOutcome,
  type SmsSendRequest,
  type SmsThread,
} from './types'

export type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export class SmsApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'SmsApiError'
    this.status = status
    this.code = code
  }
}

function mapSmsErrorMessage(status: number, code: string, fallback?: string): string {
  switch (code) {
    case 'UNAUTHORIZED':
      return '短信通道鉴权失败：Token 无效、已过期，或属于已消耗的一次性配网链接。'
    case 'FORBIDDEN':
      return '无权访问或使用该号码操作短信。'
    case 'LINE_NOT_READY':
      return '该号码当前未在线或短信能力尚未就绪。'
    case 'RATE_LIMITED':
      return '发送频率或每日限额已达上限，请稍后再试。'
    case 'AI_SUSPENDED':
      return '该线路已触发运营商风控熔断，已暂停 AI 自动外发。'
    case 'IDEMPOTENCY_CONFLICT':
      return '幂等键冲突：相同 Idempotency-Key 不能用于不同收件人或内容。'
    case 'APPROVAL_ALREADY_RESOLVED':
      return '该条 AI 建议草稿已被处理，不能重复发送。'
    case 'APPROVAL_EXPIRED':
      return '该条 AI 建议草稿已过期，请直接输入内容发送。'
    case 'NOT_FOUND':
      return '未找到对应短信会话。'
    case 'INVALID_ARGUMENT':
      return fallback && fallback !== code ? fallback : '短信请求参数无效，请检查号码和正文内容。'
    default:
      if (status === 401) return '短信通道未授权，请检查 Bearer Token。'
      if (status === 403) return '没有权限执行该短信操作。'
      return fallback ? `${fallback}（HTTP ${status}）` : `短信网关请求失败（HTTP ${status}）。`
  }
}

async function parseErrorResponse(response: Response): Promise<SmsApiError> {
  let code = ''
  let message = ''
  try {
    const raw = await response.text()
    if (raw) {
      const parsed = JSON.parse(raw) as { error?: { code?: string; message?: string }; code?: string; message?: string }
      code = (parsed?.error?.code ?? parsed?.code ?? '').trim()
      message = (parsed?.error?.message ?? parsed?.message ?? '').trim()
    }
  } catch {
    // Ignore malformed JSON error payload.
  }
  return new SmsApiError(response.status, code || `HTTP_${response.status}`, mapSmsErrorMessage(response.status, code, message))
}

export class SmsApiClient {
  readonly baseUrl: string
  private readonly token: string
  private readonly fetcher: Fetcher

  constructor(baseUrl: string, token: string, fetcher: Fetcher = (input, init) => fetch(input, init)) {
    this.baseUrl = normalizeGatewayBaseUrl(baseUrl)
    const trimmedToken = token.trim()
    if (!trimmedToken) {
      throw new Error('请输入短信通道 Bearer Token。')
    }
    this.token = trimmedToken
    this.fetcher = fetcher
  }

  private headers(extra?: Record<string, string>): HeadersInit {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    }
  }

  async listThreads(
    opts?: { number?: string; category?: string; cursor?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<{ threads: SmsThread[]; nextCursor: string }> {
    const url = new URL(`${this.baseUrl}/api/v1/sms/threads`)
    if (opts?.number?.trim()) url.searchParams.set('number', opts.number.trim())
    if (opts?.category?.trim()) url.searchParams.set('category', opts.category.trim())
    if (opts?.cursor?.trim()) url.searchParams.set('cursor', opts.cursor.trim())
    if (opts?.limit && opts.limit > 0) url.searchParams.set('limit', String(opts.limit))

    const res = await this.fetcher(url.toString(), {
      method: 'GET',
      headers: this.headers(),
      cache: 'no-store',
      signal,
    })
    if (!res.ok) throw await parseErrorResponse(res)
    const data = await res.json() as { threads?: SmsThread[] | null; next_cursor?: string }
    return {
      threads: Array.isArray(data.threads) ? data.threads : [],
      nextCursor: typeof data.next_cursor === 'string' ? data.next_cursor : '',
    }
  }

  async getThreadDetail(
    threadId: string,
    opts?: { before?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<{ messages: SmsMessage[]; analyses: SmsAnalysis[]; approvals: SmsApproval[] }> {
    const url = new URL(`${this.baseUrl}/api/v1/sms/threads/${encodeURIComponent(threadId)}/messages`)
    if (opts?.before?.trim()) url.searchParams.set('before', opts.before.trim())
    if (opts?.limit && opts.limit > 0) url.searchParams.set('limit', String(opts.limit))

    const res = await this.fetcher(url.toString(), {
      method: 'GET',
      headers: this.headers(),
      cache: 'no-store',
      signal,
    })
    if (!res.ok) throw await parseErrorResponse(res)
    const data = await res.json() as {
      messages?: SmsMessage[] | null
      analyses?: SmsAnalysis[] | null
      approvals?: SmsApproval[] | null
    }
    const messages = Array.isArray(data.messages) ? [...data.messages] : []
    messages.sort((a, b) => {
      const ta = Date.parse(a.created_at) || 0
      const tb = Date.parse(b.created_at) || 0
      if (ta !== tb) return ta - tb
      return a.id.localeCompare(b.id)
    })
    return {
      messages,
      analyses: Array.isArray(data.analyses) ? data.analyses : [],
      approvals: Array.isArray(data.approvals) ? data.approvals : [],
    }
  }

  async listMessages(
    threadId: string,
    opts?: { before?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<SmsMessage[]> {
    const detail = await this.getThreadDetail(threadId, opts, signal)
    return detail.messages
  }

  async resolveApproval(
    approvalId: string,
    action: 'approve' | 'reject',
    editedBody?: string,
    signal?: AbortSignal,
  ): Promise<SmsResolveApprovalOutcome> {
    const payload = action === 'approve' && editedBody?.trim()
      ? { action, edited_body: editedBody }
      : { action }
    const res = await this.fetcher(`${this.baseUrl}/api/v1/sms/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
      cache: 'no-store',
      signal,
    })
    if (!res.ok && res.status !== 202) {
      throw await parseErrorResponse(res)
    }
    const data = await res.json() as SmsResolveApprovalOutcome
    if (data.send) {
      data.send.uncertain = data.send.uncertain || res.status === 202 || data.send.message?.status === 'unknown'
    }
    return data
  }

  async sendMessage(req: SmsSendRequest, signal?: AbortSignal): Promise<SmsSendOutcome> {
    const res = await this.fetcher(`${this.baseUrl}/api/v1/sms/messages`, {
      method: 'POST',
      headers: this.headers({
        'Content-Type': 'application/json',
        'Idempotency-Key': req.idempotency_key,
      }),
      body: JSON.stringify(req),
      cache: 'no-store',
      signal,
    })
    if (!res.ok && res.status !== 202) {
      throw await parseErrorResponse(res)
    }
    const outcome = await res.json() as SmsSendOutcome
    return {
      ...outcome,
      uncertain: outcome.uncertain || res.status === 202 || outcome.message?.status === 'unknown',
    }
  }

  async markThreadRead(threadId: string, signal?: AbortSignal): Promise<void> {
    const res = await this.fetcher(`${this.baseUrl}/api/v1/sms/threads/${encodeURIComponent(threadId)}/read`, {
      method: 'POST',
      headers: this.headers(),
      cache: 'no-store',
      signal,
    })
    if (!res.ok) throw await parseErrorResponse(res)
  }
}
