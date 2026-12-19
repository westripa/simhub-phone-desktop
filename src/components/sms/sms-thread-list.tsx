import { Plus, Search, ShieldAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { cn } from '@/lib/utils'
import { formatHistoryTime } from '@/phone/format'
import type { SmsThread } from '@/phone/sms/types'

export function SmsThreadList({
  threads,
  selectedThreadId,
  availableOwnNumbers,
  ownFilter,
  query,
  onOwnFilterChange,
  onQueryChange,
  onSelectThread,
  onCompose,
}: {
  threads: SmsThread[]
  selectedThreadId: string | null
  availableOwnNumbers: string[]
  ownFilter: string
  query: string
  onOwnFilterChange: (value: string) => void
  onQueryChange: (value: string) => void
  onSelectThread: (threadId: string) => void
  onCompose: () => void
}) {
  const cleanQuery = query.trim().toLowerCase()
  const filtered = threads.filter(thread => {
    if (ownFilter && thread.own_number !== ownFilter) return false
    if (!cleanQuery) return true
    return (
      thread.peer_number.toLowerCase().includes(cleanQuery) ||
      thread.own_number.toLowerCase().includes(cleanQuery) ||
      (thread.last_body_preview ?? '').toLowerCase().includes(cleanQuery)
    )
  })

  return (
    <aside className="flex w-full shrink-0 flex-col border-b border-border bg-panel/30 md:w-80 md:border-b-0 md:border-r">
      <div className="grid gap-2 border-b border-border p-3">
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              size="sm"
              aria-label="搜索短信会话"
              value={query}
              onChange={e => onQueryChange(e.target.value)}
              placeholder="搜索对方号码或内容"
              className="pl-7 text-xs"
            />
          </div>
          <Button type="button" size="sm" variant="outline" onClick={onCompose}>
            <Plus size={14} />新建
          </Button>
        </div>

        {availableOwnNumbers.length > 1 && (
          <select
            aria-label="按本机号码筛选"
            value={ownFilter}
            onChange={e => onOwnFilterChange(e.target.value)}
            className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
          >
            <option value="">全部本机号码（{availableOwnNumbers.length}）</option>
            {availableOwnNumbers.map(num => (
              <option key={num} value={num}>{num}</option>
            ))}
          </select>
        )}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        {filtered.length === 0 ? (
          <div className="p-4">
            <Empty className="py-8">
              <EmptyHeader>
                <EmptyTitle className="text-xs">
                  {threads.length === 0 ? '暂无短信会话' : '没有匹配的会话'}
                </EmptyTitle>
                <EmptyDescription className="text-[11px]">
                  {threads.length === 0 ? '点击右上角“新建”发送第一条短信，或等待新短信实时推送。' : '请调整筛选条件或清空搜索关键词。'}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <div className="grid gap-1 p-2">
            {filtered.map(thread => {
              const active = thread.id === selectedThreadId
              const ts = Date.parse(thread.last_message_at)
              return (
                <button
                  key={thread.id}
                  type="button"
                  onClick={() => onSelectThread(thread.id)}
                  className={cn(
                    'flex w-full flex-col gap-1 rounded-lg border px-3 py-2 text-left transition-colors',
                    active
                      ? 'border-primary/40 bg-accent/80'
                      : 'border-transparent hover:border-border hover:bg-accent/40',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs font-semibold text-foreground">
                      {thread.peer_number}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {thread.unread_count > 0 && (
                        <Badge variant="default" size="sm">{thread.unread_count}</Badge>
                      )}
                      <time className="text-[10px] tabular-nums text-muted-foreground">
                        {Number.isFinite(ts) ? formatHistoryTime(ts) : ''}
                      </time>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                    <span className="truncate font-mono">本机: {thread.own_number}</span>
                    {thread.ai_suspended && (
                      <Badge variant="warning" size="sm" className="gap-0.5">
                        <ShieldAlert size={10} />AI 已熔断
                      </Badge>
                    )}
                    {thread.last_category && (
                      <Badge variant="outline" size="sm">{thread.last_category}</Badge>
                    )}
                  </div>

                  {thread.last_body_preview && (
                    <p className="truncate text-[11px] text-muted-foreground">
                      {thread.last_body_preview}
                    </p>
                  )}
                </button>
              )
            })}
          </div>
        )}
      </ScrollArea>
    </aside>
  )
}
