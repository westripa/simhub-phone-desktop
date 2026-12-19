import { useEffect, useMemo, useState } from 'react'
import { Check, Copy, MessageSquarePlus, MessageSquareText, Phone, Send, ShieldAlert, Sparkles, X } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Textarea } from '@/components/ui/textarea'
import { ViewHeader } from '@/components/workbench/view-header'
import { cn } from '@/lib/utils'
import { formatHistoryTime } from '@/phone/format'
import { extractOtpCode, smsActorLabel, smsStatusLabel, smsStatusVariant } from '@/phone/sms/types'
import type { SmsController } from '@/phone/sms/use-sms'
import { SmsConnectionBar } from './sms-connection-bar'
import { SmsThreadList } from './sms-thread-list'

const maxSmsChars = 4000

export function SmsView({
  sms,
  inCall,
  ready,
  onDialNumber,
}: {
  sms: SmsController
  inCall: boolean
  ready: boolean
  onDialNumber: (peer: string) => void
}) {
  const [query, setQuery] = useState('')
  const [ownFilter, setOwnFilter] = useState('')
  const [composeOwn, setComposeOwn] = useState('')
  const [composeTo, setComposeTo] = useState('')
  const [composeBody, setComposeBody] = useState('')
  const [replyBody, setReplyBody] = useState('')
  const [draftEdits, setDraftEdits] = useState<Record<string, string>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [copiedPeer, setCopiedPeer] = useState(false)

  const analysisByMessageId = useMemo(() => {
    const map = new Map<string, (typeof sms.activeAnalyses)[number]>()
    for (const a of sms.activeAnalyses) {
      if (a.message_id && !map.has(a.message_id)) {
        map.set(a.message_id, a)
      }
    }
    return map
  }, [sms.activeAnalyses])

  useEffect(() => {
    if (!composeOwn && sms.availableOwnNumbers[0]) {
      setComposeOwn(sms.availableOwnNumbers[0])
    }
  }, [sms.availableOwnNumbers, composeOwn])

  function copyValue(text: string, id: string | 'peer') {
    void navigator.clipboard?.writeText(text).then(() => {
      if (id === 'peer') {
        setCopiedPeer(true)
        setTimeout(() => setCopiedPeer(false), 1500)
      } else {
        setCopiedId(id)
        setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1500)
      }
    }).catch(() => {})
  }

  async function handleSendCompose(e: React.FormEvent) {
    e.preventDefault()
    const outcome = await sms.sendMessage(composeOwn, composeTo, composeBody)
    if (outcome) {
      setComposeTo('')
      setComposeBody('')
    }
  }

  async function handleSendReply(e?: React.FormEvent) {
    e?.preventDefault()
    if (!sms.activeThread) return
    const outcome = await sms.sendMessage(sms.activeThread.own_number, sms.activeThread.peer_number, replyBody)
    if (outcome) {
      setReplyBody('')
    }
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <ViewHeader title="短信" description="通过网关 HTTPS REST + SSE 实时收发短信">
        {sms.totalUnread > 0 && (
          <Badge variant="default" size="sm">{sms.totalUnread} 条未读</Badge>
        )}
        {sms.connected && (
          <Button type="button" size="xs" variant="outline" onClick={sms.startCompose}>
            <MessageSquarePlus size={13} />新建短信
          </Button>
        )}
      </ViewHeader>

      <SmsConnectionBar sms={sms} />

      {(sms.riskAlert || sms.error || sms.notice) && (
        <div className="grid gap-2 border-b border-border px-4 py-2 sm:px-6">
          {sms.riskAlert && (
            <Alert variant="warning">
              <ShieldAlert />
              <AlertTitle>运营商风控提示</AlertTitle>
              <AlertDescription className="flex items-center justify-between gap-2">
                <span>{sms.riskAlert}</span>
                <Button type="button" variant="ghost" size="icon-xs" aria-label="关闭风控提示" onClick={sms.clearRiskAlert}>
                  <X size={13} />
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {sms.error && (
            <Alert variant="error">
              <AlertTitle>操作失败</AlertTitle>
              <AlertDescription className="flex items-center justify-between gap-2">
                <span>{sms.error}</span>
                <Button type="button" variant="ghost" size="icon-xs" aria-label="关闭错误提示" onClick={sms.clearError}>
                  <X size={13} />
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {sms.notice && (
            <Alert variant="warning">
              <AlertTitle>状态提示</AlertTitle>
              <AlertDescription className="flex items-center justify-between gap-2">
                <span>{sms.notice}</span>
                <Button type="button" variant="ghost" size="icon-xs" aria-label="关闭状态提示" onClick={sms.clearNotice}>
                  <X size={13} />
                </Button>
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}

      {!sms.connected ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <Empty className="max-w-lg border border-dashed border-border bg-panel/40 p-8">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <MessageSquareText size={20} />
              </EmptyMedia>
              <EmptyTitle className="text-sm">连接 `sip-gateway` 短信通道</EmptyTitle>
              <EmptyDescription className="text-xs leading-relaxed">
                在上方输入网关地址与可复用配网链接 / Bearer Token（本地调试可使用 `admin_token_file` 令牌），即可按本机绑定号码查看会话、接收 SSE 实时入站短信并发送短信。
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <SmsThreadList
            threads={sms.threads}
            selectedThreadId={sms.composeOpen ? null : sms.selectedThreadId}
            availableOwnNumbers={sms.availableOwnNumbers}
            ownFilter={ownFilter}
            query={query}
            onOwnFilterChange={setOwnFilter}
            onQueryChange={setQuery}
            onSelectThread={sms.selectThread}
            onCompose={sms.startCompose}
          />

          <section aria-label="短信正文" className="flex min-h-0 min-w-0 flex-1 flex-col">
            {sms.composeOpen || !sms.activeThread ? (
              <form onSubmit={e => void handleSendCompose(e)} className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-4 p-4 sm:p-6">
                <div>
                  <h2 className="text-sm font-semibold">发送新短信</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    每次发送均携带唯一 `Idempotency-Key`；若网关返回状态未确认（202），将由后台自动对账。
                  </p>
                </div>

                <div className="grid gap-1.5">
                  <Label htmlFor="sms-compose-own" className="text-xs">发信号码（本机）</Label>
                  <Input
                    id="sms-compose-own"
                    list="sms-own-number-list"
                    value={composeOwn}
                    onChange={e => setComposeOwn(e.target.value)}
                    placeholder="例如 +15550000001"
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                  <datalist id="sms-own-number-list">
                    {sms.availableOwnNumbers.map(num => (
                      <option key={num} value={num} />
                    ))}
                  </datalist>
                </div>

                <div className="grid gap-1.5">
                  <Label htmlFor="sms-compose-to" className="text-xs">收件人号码</Label>
                  <Input
                    id="sms-compose-to"
                    value={composeTo}
                    onChange={e => setComposeTo(e.target.value)}
                    placeholder="例如 +15559990001"
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                </div>

                <div className="grid gap-1.5">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="sms-compose-body" className="text-xs">短信内容</Label>
                    <span className="text-[11px] tabular-nums text-muted-foreground">
                      {composeBody.length} / {maxSmsChars}
                    </span>
                  </div>
                  <Textarea
                    id="sms-compose-body"
                    rows={5}
                    maxLength={maxSmsChars}
                    value={composeBody}
                    onChange={e => setComposeBody(e.target.value)}
                    placeholder="输入短信内容…"
                  />
                </div>

                <div className="flex items-center justify-end gap-2">
                  {sms.activeThread && (
                    <Button type="button" variant="ghost" size="sm" onClick={() => sms.selectThread(sms.activeThread!.id)}>
                      返回会话
                    </Button>
                  )}
                  <Button
                    type="submit"
                    size="sm"
                    loading={sms.sending}
                    disabled={!composeOwn.trim() || !composeTo.trim() || !composeBody.trim()}
                  >
                    <Send size={14} />发送短信
                  </Button>
                </div>
              </form>
            ) : (
              <>
                <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5 sm:px-6">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h2 className="truncate font-mono text-sm font-semibold">{sms.activeThread.peer_number}</h2>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="复制对方号码"
                        onClick={() => copyValue(sms.activeThread!.peer_number, 'peer')}
                      >
                        {copiedPeer ? <Check size={13} className="text-success" /> : <Copy size={13} />}
                      </Button>
                    </div>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      本机号码: {sms.activeThread.own_number}
                      {sms.activeThread.last_line_ref ? ` · ${sms.activeThread.last_line_ref}` : ''}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {sms.activeThread.ai_suspended && (
                      <Badge variant="warning" size="sm">AI 自动回复已熔断（仅人工发送）</Badge>
                    )}
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={inCall || !ready}
                      onClick={() => onDialNumber(sms.activeThread!.peer_number)}
                    >
                      <Phone size={12} />呼叫
                    </Button>
                  </div>
                </header>

                <ScrollArea className="min-h-0 flex-1 px-4 py-4 sm:px-6">
                  {sms.loadingMessages && sms.activeMessages.length === 0 ? (
                    <div className="py-12 text-center text-xs text-muted-foreground">正在加载会话消息…</div>
                  ) : sms.activeMessages.length === 0 ? (
                    <div className="py-12 text-center text-xs text-muted-foreground">该会话暂无消息。</div>
                  ) : (
                    <div className="grid gap-3">
                      {sms.activeMessages.map(msg => {
                        const outbound = msg.direction === 'outbound'
                        const analysis = !outbound ? analysisByMessageId.get(msg.id) : undefined
                        const otp = !outbound ? (analysis?.otp_code || extractOtpCode(msg.body)) : null
                        const ts = Date.parse(msg.created_at)
                        const actorText = smsActorLabel(msg.source_actor)
                        return (
                          <div
                            key={msg.id}
                            className={cn('flex flex-col gap-1', outbound ? 'items-end' : 'items-start')}
                          >
                            <div
                              className={cn(
                                'max-w-[85%] rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed sm:max-w-[75%]',
                                outbound
                                  ? 'border-primary/25 bg-primary/10 text-foreground'
                                  : 'border-border bg-panel text-foreground',
                              )}
                            >
                              <p className="whitespace-pre-wrap break-words">{msg.body}</p>

                              {analysis && (
                                <div className="mt-2 grid gap-1 border-t border-border/60 pt-2 text-[11px]">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge variant="outline" size="sm" className="gap-1">
                                      <Sparkles size={10} />{analysis.category || 'AI 分析'}
                                    </Badge>
                                    {analysis.risk_level && analysis.risk_level !== 'normal' && (
                                      <Badge variant={analysis.risk_level === 'carrier_warning' || analysis.risk_level === 'phishing' ? 'error' : 'warning'} size="sm">
                                        {analysis.risk_level}
                                      </Badge>
                                    )}
                                  </div>
                                  {analysis.summary && (
                                    <p className="text-muted-foreground">{analysis.summary}</p>
                                  )}
                                </div>
                              )}

                              {otp && (
                                <div className="mt-2 border-t border-border/60 pt-2">
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="secondary"
                                    onClick={() => copyValue(otp, msg.id)}
                                  >
                                    {copiedId === msg.id ? <Check size={12} className="text-success" /> : <Copy size={12} />}
                                    {copiedId === msg.id ? `已复制 ${otp}` : `复制验证码 ${otp}`}
                                  </Button>
                                </div>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 px-1 text-[10px] text-muted-foreground">
                              <time className="tabular-nums">
                                {Number.isFinite(ts) ? formatHistoryTime(ts) : ''}
                              </time>
                              {msg.source_actor !== 'human' && actorText && (
                                <Badge variant="outline" size="sm">{actorText}</Badge>
                              )}
                              {outbound && (
                                <Badge variant={smsStatusVariant(msg.status)} size="sm">
                                  {smsStatusLabel(msg.status)}
                                </Badge>
                              )}
                              {msg.failure_reason && (
                                <span className="text-destructive">{msg.failure_reason}</span>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </ScrollArea>

                {sms.activePendingApprovals.length > 0 && (
                  <div className="grid gap-2 border-t border-border bg-accent/30 px-4 py-2.5 sm:px-6">
                    {sms.activePendingApprovals.map(apr => {
                      const editedVal = draftEdits[apr.id] ?? apr.draft_body
                      const modified = editedVal.trim() !== apr.draft_body.trim()
                      const busy = sms.resolvingApprovalId === apr.id
                      return (
                        <div key={apr.id} className="grid gap-2 rounded-lg border border-primary/30 bg-panel p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="flex items-center gap-1.5 font-medium text-foreground">
                              <Sparkles size={13} className="text-primary" />
                              AI 建议回复（待人工确认）
                            </span>
                            {apr.rationale && (
                              <span className="text-[11px] text-muted-foreground">{apr.rationale}</span>
                            )}
                          </div>
                          <Textarea
                            rows={2}
                            maxLength={maxSmsChars}
                            aria-label="编辑 AI 建议回复"
                            value={editedVal}
                            onChange={e => setDraftEdits(prev => ({ ...prev, [apr.id]: e.target.value }))}
                          />
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              onClick={() => void sms.resolveApproval(apr.id, 'reject')}
                            >
                              忽略
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              loading={busy}
                              disabled={!editedVal.trim()}
                              onClick={() => void sms.resolveApproval(apr.id, 'approve', modified ? editedVal : undefined)}
                            >
                              <Send size={12} />{modified ? '编辑后发送' : '一键发送'}
                            </Button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                <form
                  onSubmit={e => void handleSendReply(e)}
                  className="grid gap-2 border-t border-border bg-panel/50 px-4 py-3 sm:px-6"
                >
                  <Textarea
                    rows={2}
                    maxLength={maxSmsChars}
                    aria-label="回复短信内容"
                    value={replyBody}
                    onChange={e => setReplyBody(e.target.value)}
                    onKeyDown={e => {
                      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && replyBody.trim() && !sms.sending) {
                        e.preventDefault()
                        void handleSendReply()
                      }
                    }}
                    placeholder={`以 ${sms.activeThread.own_number} 回复 ${sms.activeThread.peer_number}（Ctrl+Enter 发送）…`}
                  />
                  <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span>{replyBody.length} / {maxSmsChars}</span>
                    <Button
                      type="submit"
                      size="sm"
                      loading={sms.sending}
                      disabled={!replyBody.trim()}
                    >
                      <Send size={13} />发送
                    </Button>
                  </div>
                </form>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
