import { useEffect, useState } from 'react'
import { ChevronDown, ChevronUp, Eye, EyeOff, Link2, PlugZap, RefreshCw, Unplug } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { parseProvisioningSmsHint, type SmsStreamState } from '@/phone/sms/types'
import type { SmsController } from '@/phone/sms/use-sms'

const streamBadge: Record<SmsStreamState, { label: string; variant: 'secondary' | 'info' | 'success' | 'error' }> = {
  disconnected: { label: '未连接', variant: 'secondary' },
  connecting: { label: '实时通道连接中', variant: 'info' },
  live: { label: '实时连接', variant: 'success' },
  error: { label: '连接异常', variant: 'error' },
}

export function SmsConnectionBar({ sms }: { sms: SmsController }) {
  const [urlInput, setUrlInput] = useState(sms.baseUrl)
  const [tokenInput, setTokenInput] = useState('')
  const [showToken, setShowToken] = useState(false)
  const [expanded, setExpanded] = useState(!sms.connected)

  useEffect(() => {
    if (sms.baseUrl && !urlInput) {
      setUrlInput(sms.baseUrl)
    }
  }, [sms.baseUrl, urlInput])

  useEffect(() => {
    if (sms.connected) {
      setExpanded(false)
    } else {
      setExpanded(true)
    }
  }, [sms.connected])

  function applyProvisioningPaste(raw: string, target: 'url' | 'token') {
    const hint = parseProvisioningSmsHint(raw)
    if (hint) {
      setUrlInput(hint.baseUrl)
      setTokenInput(hint.token)
      return
    }
    if (target === 'url') setUrlInput(raw)
    else setTokenInput(raw)
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    void sms.connect(urlInput, tokenInput)
  }

  const hostLabel = (() => {
    try {
      return new URL(sms.baseUrl).host
    } catch {
      return sms.baseUrl || '未配置网关'
    }
  })()

  const badge = streamBadge[sms.streamState]

  return (
    <section aria-label="短信通道连接" className="border-b border-border bg-panel/60 px-4 py-2.5 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <Link2 size={14} className="shrink-0 text-muted-foreground" />
          <span className="truncate font-mono text-foreground">{sms.connected ? hostLabel : '未连接短信通道'}</span>
          <Badge variant={badge.variant} size="sm">{badge.label}</Badge>
          {sms.streamNotice && (
            <span className="hidden truncate text-[11px] text-warning md:inline">{sms.streamNotice}</span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {sms.connected && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                loading={sms.loadingThreads}
                onClick={() => void sms.refreshThreads()}
              >
                <RefreshCw size={13} />刷新
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => {
                  setTokenInput('')
                  sms.disconnect()
                }}
              >
                <Unplug size={13} />断开
              </Button>
            </>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setExpanded(v => !v)}
          >
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            {expanded ? '收起' : '连接设置'}
          </Button>
        </div>
      </div>

      {expanded && (
        <form onSubmit={handleSubmit} className="mt-2.5 grid gap-2 border-t border-border/60 pt-2.5">
          <div className="grid grid-cols-1 gap-2 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.5fr)_auto]">
            <div className="grid gap-1">
              <Label htmlFor="sms-gateway-url" className="text-[11px] text-muted-foreground">网关 HTTP(S) 地址</Label>
              <Input
                id="sms-gateway-url"
                size="sm"
                value={urlInput}
                onChange={e => applyProvisioningPaste(e.target.value, 'url')}
                placeholder="https://gateway.example.com 或 http://127.0.0.1:8463"
                spellCheck={false}
                className="font-mono text-xs"
              />
            </div>

            <div className="grid gap-1">
              <Label htmlFor="sms-bearer-token" className="text-[11px] text-muted-foreground">
                Bearer Token（或直接粘贴可复用配网链接）
              </Label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="sms-bearer-token"
                  size="sm"
                  type={showToken ? 'text' : 'password'}
                  value={tokenInput}
                  onChange={e => applyProvisioningPaste(e.target.value, 'token')}
                  placeholder="粘贴配网链接、配网 Token 或本地管理员 Token"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono text-xs"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={showToken ? '隐藏 Token' : '显示 Token'}
                  onClick={() => setShowToken(v => !v)}
                >
                  {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
                </Button>
              </div>
            </div>

            <div className="flex items-end">
              <Button
                type="submit"
                size="sm"
                loading={sms.loadingThreads && !sms.connected}
                disabled={!urlInput.trim() || !tokenInput.trim()}
                className="w-full md:w-auto"
              >
                <PlugZap size={14} />{sms.connected ? '重新连接' : '连接短信通道'}
              </Button>
            </div>
          </div>

          <p className="text-[11px] text-muted-foreground">
            支持可复用配网 Token 或本地沙盒管理员 Token；Bearer 凭据仅驻留当前进程内存，不写入本地存储。
          </p>
        </form>
      )}
    </section>
  )
}
