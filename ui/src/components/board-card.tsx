import { CircleDot, MessageCircleQuestionMark } from 'lucide-react'
import type { Agent, BoardItem, Decision } from '@protocol'
import { activityTime, followUpLabel, markNeedsYou, ordinal, relativeTime, shortLabel, slotPlace, stateTone, waitsForStart } from '@shared/model'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { AgentAvatar, PriorityIcon, StatusIcon } from './icons'

export function identOf(item: BoardItem): string {
  return item.specFile ? item.name : item.taskId ?? item.key
}

const TONE_CLASS: Record<string, string> = {
  danger: 'border-destructive/40 text-destructive',
  warning: 'border-status-review/40 text-status-review',
  ok: 'border-status-done/40 text-status-done',
  queue: 'border-dashed text-muted-foreground',
  '': 'text-muted-foreground'
}

/**
 * A card whose worker needs you (stopped with no report, or escalated) reads as a problem whatever its state. A
 * paused worker (an idle turn, a usage limit) needs nobody yet: its label says so, in a neutral tone. The label is the
 * short one (a waiting card counts its tasks), cut with an ellipsis at its end when it is wider than its space; the
 * tooltip has the full label the board wrote.
 */
export function StateBadge({ item, className }: { item: BoardItem; className?: string }) {
  const place = slotPlace(item)
  return (
    <Badge
      variant="outline"
      className={cn('h-5 max-w-full justify-start rounded-full px-2 text-[11px] font-normal', TONE_CLASS[markNeedsYou(item.attention) ? 'danger' : item.attention ? '' : item.slot ? 'queue' : stateTone(item.state)], className)}
      title={item.slot?.place ? `${item.label}: ${ordinal(item.slot.place)} in line, ${item.slot.busy} of ${item.slot.max} slots taken` : item.label}
    >
      {/* The badge is a flex box, whose own text takes no ellipsis: the text sits in a block that truncates. */}
      <span className="min-w-0 truncate">
        {shortLabel(item)}
        {place && <span className="tabular-nums">{place}</span>}
      </span>
    </Badge>
  )
}

/** An escalation from the card's worker; a stopped worker says so in the state badge instead. */
export function NeedsYouBadge({ item }: { item: BoardItem }) {
  if (item.attention?.kind !== 'escalation') return null
  return (
    <Badge variant="outline" className={cn('h-5 shrink-0 rounded-full px-2 text-[11px] font-normal', TONE_CLASS.danger)} title={`${item.attention.agent}: ${item.attention.text}`}>
      Needs you
    </Badge>
  )
}

/** The lead's open questions and the open actions for you on the card, in any column, Done included. */
export function QuestionsBadge({ item }: { item: BoardItem }) {
  const count = item.openQuestions ?? 0
  if (!count) return null
  const said = `${count} open ${count === 1 ? 'question or action' : 'questions and actions'} for you from the lead: History has the command that answers each`
  return (
    <Badge variant="outline" className={cn('h-5 shrink-0 gap-1 rounded-full px-2 text-[11px] font-normal tabular-nums', TONE_CLASS.warning)} title={said} aria-label={said}>
      <MessageCircleQuestionMark className="size-3" aria-hidden />
      {count}
    </Badge>
  )
}

const FIT_CLASS: Record<string, string> = {
  'Strong fit': 'border-status-done/40 text-status-done',
  'Good fit': 'border-status-done/40 text-status-done',
  'Partial fit': 'border-status-review/40 text-status-review',
  'Poor fit': 'border-destructive/40 text-destructive'
}

/** A fit level's pill; `confidence` goes in its tooltip when the pill stands for one agent's fit. */
export function FitPill({ level, confidence, short = false }: { level: string; confidence?: number; short?: boolean }) {
  return (
    <Badge variant="outline" className={cn('h-5 shrink-0 rounded-full px-2 text-[11px] font-normal', FIT_CLASS[level])} title={`Jev · ${level}${confidence === undefined ? '' : ` · confidence ${confidence.toFixed(2)}`}`}>
      {!short && <CircleDot />}
      {short ? level.replace(/ fit$/, '') : level}
    </Badge>
  )
}

export function FitBadge({ decision }: { decision: Decision | undefined }) {
  if (!decision?.fit) return null
  return <FitPill level={decision.fit.level} confidence={decision.fit.confidence} />
}

export function BoardCard({
  item,
  agents,
  decision,
  now,
  selected = false,
  compact = false,
  dragging = false,
  className
}: {
  item: BoardItem
  agents: Agent[]
  decision?: Decision
  now: number
  selected?: boolean
  compact?: boolean
  dragging?: boolean
  className?: string
}) {
  const time = activityTime(item)
  return (
    <div
      className={cn(
        'flex flex-col gap-1.5 rounded-lg border bg-card p-3 text-left text-card-foreground shadow-xs transition-[border-color,box-shadow] select-none',
        'hover:border-foreground/25',
        selected && 'border-status-progress ring-1 ring-status-progress',
        dragging && 'rotate-1 shadow-xl ring-1 ring-status-progress',
        className
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <StatusIcon column={item.column} />
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">{identOf(item)}</span>
        {item.priority !== '-' && <PriorityIcon priority={item.priority} />}
      </div>
      <p className={cn('text-[13px] leading-snug font-medium', compact ? 'line-clamp-1' : 'line-clamp-2')}>{item.title}</p>
      {!compact && item.followUpOf && (
        <p className="truncate text-[11px] text-muted-foreground" title={followUpLabel(item) ?? undefined}>
          {followUpLabel(item)}
          {waitsForStart(item) ? ' · waits for Start' : ''}
        </p>
      )}
      <div className={cn('flex min-w-0 items-center gap-1.5', compact ? 'flex-nowrap' : 'flex-wrap')}>
        {!compact && <AgentAvatar persona={item.persona} agents={agents} />}
        <StateBadge item={item} className={compact ? 'min-w-0 shrink' : undefined} />
        <NeedsYouBadge item={item} />
        <QuestionsBadge item={item} />
        {!compact && <FitBadge decision={decision} />}
        {time !== null && <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">{relativeTime(time, now)}</span>}
      </div>
    </div>
  )
}
