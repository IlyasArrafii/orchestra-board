import { useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import type { Agent } from '@protocol'
import { linkStatus, type LinkedCard, type LinkedCards } from '@shared/model'
import { Badge } from '@/components/ui/badge'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import { identOf } from './board-card'
import { AgentAvatar } from './icons'

const STORAGE_KEY = 'orchestra-board.linked-work-tasks.collapsed'
/** Where the collapse lives when browser storage throws (a sandboxed frame, blocked site data): this page's lifetime. */
let collapsedFallback = false

function readCollapsed(): boolean {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY)
    return saved === null ? collapsedFallback : saved === '1'
  } catch {
    return collapsedFallback
  }
}

function writeCollapsed(collapsed: boolean): void {
  collapsedFallback = collapsed
  try {
    window.localStorage.setItem(STORAGE_KEY, collapsed ? '1' : '0')
  } catch {
    // The in-memory value above keeps it until the board reloads.
  }
}

function GroupLabel({ children }: { children: ReactNode }) {
  return <div className="px-0.5 pt-1 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">{children}</div>
}

function LinkRow({ link, agents, onOpen, marked = false }: { link: LinkedCard; agents: Agent[]; onOpen: (key: string) => void; marked?: boolean }) {
  const { item } = link
  // Only "Is blocked by" marks the cards still waited for, in the color the Waiting state uses; its other rows are muted.
  const waited = marked && link.waited
  const muted = item.column === 'Done' || (marked && !link.waited)
  const ident = identOf(item)
  const status = linkStatus(item)
  return (
    <button
      type="button"
      className={cn(
        'flex w-full min-w-0 items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs hover:bg-accent',
        waited && 'border-status-review/40',
        muted && 'text-muted-foreground'
      )}
      onClick={() => onOpen(item.key)}>
      <span className={cn('max-w-[38%] shrink-0 truncate font-mono text-[11px]', waited ? 'text-status-review' : 'text-muted-foreground')} title={ident}>
        {ident}
      </span>
      <span className="min-w-0 flex-1 truncate" title={item.title}>
        {item.title}
      </span>
      <Badge variant="outline" className={cn('h-5 shrink-0 rounded-full px-1.5 text-[10px] font-normal uppercase', item.column === 'Done' ? 'text-status-done' : 'text-muted-foreground')}>
        {status}
      </Badge>
      <AgentAvatar persona={item.persona} agents={agents} className="size-4 text-[9px]" />
    </button>
  )
}

/**
 * A card's dependencies both ways, and for a follow-up the card its triage came from, as an issue tracker's "Linked
 * work tasks" under a separator; nothing when it has none.
 */
export function LinkedWorkTasks({ links, agents, onOpen }: { links: LinkedCards; agents: Agent[]; onOpen: (key: string) => void }) {
  const [open, setOpen] = useState(() => !readCollapsed())
  const followUp = links.followUpOf
  const count = links.blockedBy.length + links.blocks.length + links.missing.length + (followUp ? 1 : 0)
  if (!count) return null
  const waited = links.blockedBy.filter((link) => link.waited)
  const done = links.blockedBy.filter((link) => !link.waited)
  const missingRows = links.missing.map((title) => (
    <div
      key={title}
      className={cn('truncate rounded-md border border-dashed px-2 py-1.5 text-xs', links.waiting ? 'border-status-review/40 text-status-review/80' : 'text-muted-foreground')}
      title={`${title} · not on the board`}>
      {title} · not on the board
    </div>
  ))
  const toggle = () => {
    writeCollapsed(open)
    setOpen(!open)
  }
  return (
    <div>
      <Separator className="my-3" />
      <button type="button" className="flex w-full items-center gap-1.5 py-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground" aria-expanded={open} onClick={toggle}>
        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
        Linked work tasks
        <span className="rounded-full bg-muted px-1.5 text-[10px] tabular-nums">{count}</span>
      </button>
      {open && (
        <div className="mt-1 space-y-1">
          {/* The card a lead's triage wrote this one from: a link between cards like the groups under it. */}
          {followUp && (
            <>
              <GroupLabel>
                Follow-up of <span className="normal-case">· from {followUp.from}'s triage</span>
              </GroupLabel>
              {followUp.item ? (
                <LinkRow link={{ item: followUp.item, waited: false }} agents={agents} onOpen={onOpen} />
              ) : (
                <div className="truncate rounded-md border border-dashed px-2 py-1.5 text-xs text-muted-foreground" title={`${followUp.title} · not on the board`}>
                  {followUp.title} · not on the board
                </div>
              )}
            </>
          )}
          {(links.blockedBy.length > 0 || links.missing.length > 0) && (
            <>
              <GroupLabel>Is blocked by</GroupLabel>
              {waited.map((link) => (
                <LinkRow key={link.item.key} link={link} agents={agents} onOpen={onOpen} marked />
              ))}
              {/* While this card waits, a title with no card keeps it waiting too, so it sits with the waited-for rows, before the Done ones. */}
              {links.waiting && missingRows}
              {done.map((link) => (
                <LinkRow key={link.item.key} link={link} agents={agents} onOpen={onOpen} marked />
              ))}
              {!links.waiting && missingRows}
            </>
          )}
          {links.blocks.length > 0 && (
            <>
              <GroupLabel>Blocks</GroupLabel>
              {links.blocks.map((link) => (
                <LinkRow key={link.item.key} link={link} agents={agents} onOpen={onOpen} />
              ))}
            </>
          )}
        </div>
      )}
    </div>
  )
}
