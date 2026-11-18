import { useState, type ReactNode } from 'react'
import { ChevronRight, Trash2 } from 'lucide-react'
import type { Agent, BoardItem } from '@protocol'
import { alsoLine, linkCount, linkGroups, linkStatus, removableFollowUp, whyText, type LinkedCard, type LinkedCards } from '@shared/model'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import { identOf } from './board-card'
import { AgentAvatar } from './icons'
import { RemoveDialog } from './remove-dialog'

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

/** A group's name in capitals, and the lead's triage it comes from (" · from <lead>'s triage") as written. */
function GroupLabel({ label }: { label: string }) {
  const at = label.indexOf(' · ')
  const [name, from] = at < 0 ? [label, ''] : [label.slice(0, at), label.slice(at)]
  return (
    <div className="px-0.5 pt-1 text-[10px] font-medium tracking-wide text-muted-foreground [overflow-wrap:anywhere]">
      <span className="uppercase">{name}</span>
      {from}
    </div>
  )
}

/** A title that names no card: it wraps in full, so "not on the board" is never cut off. */
function MissingRow({ title, waiting = false }: { title: string; waiting?: boolean }) {
  return (
    <div className={cn('rounded-md border border-dashed px-2 py-1.5 text-xs [overflow-wrap:anywhere]', waiting ? 'border-status-review/40 text-status-review/80' : 'text-muted-foreground')}>
      {title} · not on the board
    </div>
  )
}

/**
 * One linked card: its ID, title, status and agent, wrapping in full (never cut with an ellipsis). `note` follows the
 * title ("waits for this"); `action` sits beside the row, outside its button.
 */
function LinkRow({ link, agents, onOpen, marked = false, note, action }: { link: LinkedCard; agents: Agent[]; onOpen: (key: string) => void; marked?: boolean; note?: string; action?: ReactNode }) {
  const { item } = link
  // "Is blocked by" marks the cards still waited for, and "Has follow-ups" a follow-up that waits for this card, in the
  // color the Waiting state uses; the other rows of "Is blocked by" are muted.
  const waited = (marked || Boolean(note)) && link.waited
  const muted = item.column === 'Done' || (marked && !link.waited)
  const ident = identOf(item)
  const status = linkStatus(item)
  return (
    <div className="flex min-w-0 items-start gap-1">
      <button
        type="button"
        className={cn('flex min-w-0 flex-1 items-start gap-2 rounded-md border px-2 py-1.5 text-left text-xs hover:bg-accent', waited && 'border-status-review/40', muted && 'text-muted-foreground')}
        onClick={() => onOpen(item.key)}>
        <span className={cn('max-w-[38%] shrink-0 font-mono text-[11px] [overflow-wrap:anywhere]', waited ? 'text-status-review' : 'text-muted-foreground')}>{ident}</span>
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {item.title}
          {note && <span className="text-status-review"> · {note}</span>}
        </span>
        <Badge variant="outline" className={cn('h-5 shrink-0 rounded-full px-1.5 text-[10px] font-normal uppercase', item.column === 'Done' ? 'text-status-done' : 'text-muted-foreground')}>
          {status}
        </Badge>
        <AgentAvatar persona={item.persona === '-' ? (item.proposedAssignee ?? '-') : item.persona} agents={agents} className="size-4 shrink-0 text-[9px]" />
      </button>
      {action}
    </div>
  )
}

/** "Has follow-ups": each follow-up with its status, Remove on one not started yet; folded to one line once all are Done. */
function FollowUpRows({ links, folded, agents, onOpen, onRemove }: { links: LinkedCard[]; folded: string | null; agents: Agent[]; onOpen: (key: string) => void; onRemove: (item: BoardItem) => void }) {
  const [unfolded, setUnfolded] = useState(false)
  if (folded && !unfolded) {
    return (
      <button type="button" className="flex w-full items-center gap-1 rounded-md border px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent" aria-expanded={false} onClick={() => setUnfolded(true)}>
        <ChevronRight className="size-3.5 shrink-0" />
        {folded}
      </button>
    )
  }
  return (
    <>
      {links.map((link) => (
        <LinkRow
          key={link.item.key}
          link={link}
          agents={agents}
          onOpen={onOpen}
          note={link.waited ? 'waits for this' : undefined}
          action={
            removableFollowUp(link.item) ? (
              <Button variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground hover:text-destructive" aria-label={`Remove ${link.item.title}`} title="Remove this follow-up: it has not started" onClick={() => onRemove(link.item)}>
                <Trash2 />
              </Button>
            ) : undefined
          }
        />
      ))}
    </>
  )
}

/**
 * A card's links as an issue tracker's "Linked work tasks" under a separator, in this order: the card a lead's triage
 * wrote this one from (with the lead's Why lines), the follow-ups its own triages wrote (with what else they said),
 * then its dependencies both ways. Nothing when it has none. `detail` is the card's details, once they load.
 */
export function LinkedWorkTasks({
  links,
  agents,
  items,
  detail,
  onOpen,
  onHistory,
  onChanged
}: {
  links: LinkedCards
  agents: Agent[]
  items: BoardItem[]
  detail: BoardItem | null
  onOpen: (key: string) => void
  onHistory: () => void
  onChanged: () => void
}) {
  const [open, setOpen] = useState(() => !readCollapsed())
  const [removing, setRemoving] = useState<BoardItem | null>(null)
  const count = linkCount(links)
  if (!count) return null
  const waited = links.blockedBy.filter((link) => link.waited)
  const done = links.blockedBy.filter((link) => !link.waited)
  const missingRows = links.missing.map((title) => <MissingRow key={title} title={title} waiting={links.waiting} />)
  const also = alsoLine(detail?.triageCounts)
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
          {linkGroups(links).map((group) => {
            switch (group.kind) {
              case 'follow-up-of':
                return (
                  <div key={group.kind} className="space-y-1">
                    <GroupLabel label={group.label} />
                    {group.link.item ? <LinkRow link={{ item: group.link.item, waited: false }} agents={agents} onOpen={onOpen} /> : <MissingRow title={group.link.title} />}
                    {(detail?.followUpWhy ?? []).map((why, index) => (
                      <p key={index} className="px-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        <span className="font-medium text-foreground">Why:</span> {whyText(why)}
                      </p>
                    ))}
                  </div>
                )
              case 'follow-ups':
                return (
                  <div key={group.kind} className="space-y-1">
                    <GroupLabel label={group.label} />
                    <FollowUpRows links={group.links} folded={group.folded} agents={agents} onOpen={onOpen} onRemove={setRemoving} />
                    {also && (
                      <button type="button" className="px-0.5 text-left text-xs text-muted-foreground hover:text-foreground hover:underline [overflow-wrap:anywhere]" onClick={onHistory}>
                        {also}
                      </button>
                    )}
                  </div>
                )
              case 'blocked-by':
                return (
                  <div key={group.kind} className="space-y-1">
                    <GroupLabel label={group.label} />
                    {waited.map((link) => (
                      <LinkRow key={link.item.key} link={link} agents={agents} onOpen={onOpen} marked />
                    ))}
                    {/* While this card waits, a title with no card keeps it waiting too, so it sits with the waited-for rows, before the Done ones. */}
                    {links.waiting && missingRows}
                    {done.map((link) => (
                      <LinkRow key={link.item.key} link={link} agents={agents} onOpen={onOpen} marked />
                    ))}
                    {!links.waiting && missingRows}
                  </div>
                )
              case 'blocks':
                return (
                  <div key={group.kind} className="space-y-1">
                    <GroupLabel label={group.label} />
                    {group.links.map((link) => (
                      <LinkRow key={link.item.key} link={link} agents={agents} onOpen={onOpen} />
                    ))}
                  </div>
                )
            }
          })}
        </div>
      )}
      {removing && (
        <RemoveDialog
          item={removing}
          items={items}
          open
          onOpenChange={(next) => !next && setRemoving(null)}
          onRemoved={() => {
            setRemoving(null)
            onChanged()
          }}
        />
      )}
    </div>
  )
}
