import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, Trash2 } from 'lucide-react'
import type { Agent, BoardItem, OmittedDoneCard } from '@protocol'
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

/** A group's name in capitals, and the lead's triage it comes from (" · from <lead>'s triage") as written, on one line: the full text on hover. */
function GroupLabel({ label }: { label: string }) {
  const at = label.indexOf(' · ')
  const [name, from] = at < 0 ? [label, ''] : [label.slice(0, at), label.slice(at)]
  return (
    <div className="truncate px-0.5 pt-1 text-[10px] font-medium tracking-wide text-muted-foreground" title={label}>
      <span className="uppercase">{name}</span>
      {from}
    </div>
  )
}

/** A title that names no card, on one line: the title is cut with an ellipsis, "not on the board" never is. */
function MissingRow({ title, waiting = false }: { title: string; waiting?: boolean }) {
  return (
    <div className={cn('flex min-w-0 items-center gap-2 rounded-md border border-dashed px-2 py-1.5 text-xs', waiting ? 'border-status-review/40 text-status-review/80' : 'text-muted-foreground')} title={title}>
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <span className="shrink-0 whitespace-nowrap">not on the board</span>
    </div>
  )
}

function OmittedRow({ card, onOpen }: { card: OmittedDoneCard; onOpen: (key: string) => void }) {
  return (
    <button type="button" className="block w-full min-w-0 rounded-md border px-2 py-1.5 text-left text-xs hover:bg-accent" title={card.title} onClick={() => onOpen(card.key)}>
      <span className="block truncate">{card.title}</span>
      <span className="block text-muted-foreground">Older Done card left out of the board load</span>
    </button>
  )
}

/**
 * One of the lead's Why lines: at most two lines, with "more" when it is longer and "less" to fold it again. It is
 * measured while folded, and again when the panel's width changes it.
 */
function WhyLine({ text }: { text: string }) {
  const line = useRef<HTMLParagraphElement>(null)
  const [open, setOpen] = useState(false)
  const [long, setLong] = useState(false)
  useLayoutEffect(() => {
    const box = line.current
    if (!box || open) return
    const measure = () => setLong(box.scrollHeight > box.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    return () => observer.disconnect()
  }, [open, text])
  return (
    <div className="px-0.5 text-xs text-muted-foreground">
      <p ref={line} className={cn('[overflow-wrap:anywhere]', !open && 'line-clamp-2')}>
        <span className="font-medium text-foreground">Why:</span> {text}
      </p>
      {long && (
        <button type="button" className="hover:text-foreground hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'less' : 'more'}
        </button>
      )}
    </div>
  )
}

/**
 * One linked card on one line: its title, cut with an ellipsis, then its status and agent, which never shrink. The card
 * ID and the full title are in the row's tooltip. `note` follows the title ("waits for this") and is never cut;
 * `action` sits beside the row, outside its button.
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
    <div className="flex min-w-0 items-center gap-1">
      <button
        type="button"
        className={cn('flex min-w-0 flex-1 items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs hover:bg-accent', waited && 'border-status-review/40', muted && 'text-muted-foreground')}
        title={`${ident} · ${item.title}`}
        onClick={() => onOpen(item.key)}>
        <span className="min-w-0 flex-1 truncate">{item.title}</span>
        {note && <span className="shrink-0 whitespace-nowrap text-status-review">· {note}</span>}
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
                    {group.link.item ? (
                      <LinkRow link={{ item: group.link.item, waited: false }} agents={agents} onOpen={onOpen} />
                    ) : group.link.omitted ? (
                      <OmittedRow card={group.link.omitted} onOpen={onOpen} />
                    ) : (
                      <MissingRow title={group.link.title} />
                    )}
                    {(detail?.followUpWhy ?? []).map((why, index) => (
                      <WhyLine key={index} text={whyText(why)} />
                    ))}
                  </div>
                )
              case 'follow-ups':
                return (
                  <div key={group.kind} className="space-y-1">
                    <GroupLabel label={group.label} />
                    <FollowUpRows links={group.links} folded={group.folded} agents={agents} onOpen={onOpen} onRemove={setRemoving} />
                    {also && (
                      <button type="button" className="block w-full truncate px-0.5 text-left text-xs text-muted-foreground hover:text-foreground hover:underline" title={also} onClick={onHistory}>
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
                    {links.omittedBlockedBy.map((card) => <OmittedRow key={card.key} card={card} onOpen={onOpen} />)}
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
