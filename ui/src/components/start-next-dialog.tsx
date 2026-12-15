import { useEffect, useMemo, useState } from 'react'
import { Loader2, Play } from 'lucide-react'
import { toast } from 'sonner'
import type { BoardSnapshot, ReadyCard, ReadyList } from '@protocol'
import { firstTicks, personaName, queuedPlace, readyPriority, slotLine, startNextPlan } from '@shared/model'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { messageOf, request } from '@/lib/orca'
import { AgentSelect } from './agent-select'
import { AgentAvatar, PriorityIcon } from './icons'

const waitingText = (count: number) => `${count} ${count === 1 ? 'card waits' : 'cards wait'} for it`

/**
 * Start next…: every card that can start now, in the order the worker queue starts them, with the cards that wait for
 * unfinished tasks greyed below. The top cards are ticked, one per free worker slot. The button starts the first
 * ticked cards up to the free slots and queues the rest, which the board then starts by itself as slots free up. The
 * list is read again whenever the board changes behind it, so a card that started or closed meanwhile drops out.
 */
export function StartNextDialog({ open, snapshot, onClose, onOpen, onChanged }: { open: boolean; snapshot: BoardSnapshot | null; onClose: () => void; onOpen: (key: string) => void; onChanged: () => void }) {
  const [list, setList] = useState<ReadyList | null>(null)
  const [error, setError] = useState('')
  const [ticked, setTicked] = useState<Set<string> | null>(null)
  /** The worker chosen in a row whose card has none yet, by card key. */
  const [picks, setPicks] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const agents = snapshot?.agents ?? []

  useEffect(() => {
    if (!open) {
      setList(null)
      setTicked(null)
      setPicks({})
      setError('')
      return
    }
    let current = true
    request('board.ready').then(
      (next) => {
        if (!current) return
        setList(next)
        setError('')
        // First read: the top cards with a worker, one per free slot. Later reads keep the person's ticks on the cards still listed.
        setTicked((before) => (before ? new Set([...before].filter((key) => next.cards.some((card) => card.key === key))) : new Set(firstTicks(next.cards, next.free))))
      },
      (failure: unknown) => current && setError(messageOf(failure))
    )
    return () => {
      current = false
    }
  }, [open, snapshot])

  const workerOf = (card: ReadyCard) => picks[card.key] ?? card.agent
  const chosen = useMemo(() => (list && ticked ? list.cards.filter((card) => ticked.has(card.key) && (picks[card.key] ?? card.agent)) : []), [list, ticked, picks])
  const plan = startNextPlan(chosen.length, list?.free ?? 0)

  const toggle = (key: string, on: boolean) =>
    setTicked((before) => {
      const next = new Set(before ?? [])
      if (on) next.add(key)
      else next.delete(key)
      return next
    })

  const start = async () => {
    if (!chosen.length || busy) return
    setBusy(true)
    try {
      const result = await request('board.startNext', {
        cards: chosen.map((card) => {
          const worker = picks[card.key] ?? (card.suggested ? card.agent : null)
          return { key: card.key, agent: worker, kept: Boolean(card.suggested && worker && worker === card.agent) }
        })
      })
      ;(result.notStarted.length ? toast.warning : toast.success)(result.message, { duration: 12_000 })
      onChanged()
      onClose()
    } catch (failure) {
      toast.error(messageOf(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Start next</DialogTitle>
          <DialogDescription>
            The cards that can start now, in the order the worker queue starts them. The ticked cards start at once up to the free worker slots; the rest are queued, and the board starts them by itself as slots free up, also cards that wait for your Start.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : !list ? (
          <p className="text-sm text-muted-foreground">Reading the board…</p>
        ) : (
          <div className="grid gap-3">
            <p className="text-xs font-medium" aria-live="polite">
              {slotLine(list)}
            </p>
            <div className="max-h-[55vh] min-w-0 overflow-y-auto rounded-md border">
              {!list.cards.length && <p className="px-3 py-3 text-sm text-muted-foreground">No card can start now.</p>}
              <ol aria-label="Cards that can start now">
                {list.cards.map((card) => {
                  const worker = workerOf(card)
                  const queued = card.slot ? queuedPlace(card.slot) : null
                  const id = `start-next-worker-${card.place}`
                  return (
                    <li key={card.key} className="grid grid-cols-[auto_1.5rem_minmax(0,1fr)_minmax(0,11rem)] items-start gap-2 border-b px-3 py-2 last:border-b-0">
                      <input
                        type="checkbox"
                        className="mt-1 size-4 accent-primary"
                        checked={Boolean(ticked?.has(card.key) && worker)}
                        disabled={!worker || busy}
                        onChange={(event) => toggle(card.key, event.target.checked)}
                        aria-label={worker ? `Tick ${card.title}` : `Pick a worker for ${card.title} first`}
                      />
                      <span className="pt-0.5 text-right text-xs text-muted-foreground tabular-nums">{card.place}.</span>
                      <div className="min-w-0">
                        <button type="button" className="block max-w-full truncate text-left text-[13px] font-medium hover:underline" title={card.title} onClick={() => onOpen(card.key)}>
                          {card.title}
                        </button>
                        <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            <PriorityIcon priority={card.priority} /> {readyPriority(card)}
                          </span>
                          {card.manual && <span>· manual</span>}
                          {card.waiting > 0 && <span>· {waitingText(card.waiting)}</span>}
                          {queued && <span>· {queued}</span>}
                        </p>
                      </div>
                      {card.suggested || !worker ? (
                        <div className="min-w-0">
                          <span id={id} className="sr-only">
                            Worker for {card.title}
                          </span>
                          <AgentSelect
                            agents={agents}
                            value={worker ?? ''}
                            onChange={(agent) => {
                              setPicks((before) => ({ ...before, [card.key]: agent }))
                              toggle(card.key, true)
                            }}
                            suggested={card.suggested ? card.agent : null}
                            source={null}
                            empty="Pick a worker to tick it."
                            labelledBy={id}
                            disabled={busy}
                            size="sm"
                          />
                        </div>
                      ) : (
                        <span className="flex min-w-0 items-center gap-1.5 pt-0.5 text-xs">
                          <AgentAvatar persona={worker} agents={agents} className="size-4 shrink-0 text-[9px]" />
                          <span className="truncate">{personaName(worker, agents)}</span>
                        </span>
                      )}
                    </li>
                  )
                })}
              </ol>
              {list.waiting.length > 0 && (
                <ol aria-label="Cards that wait for unfinished tasks" className="border-t bg-muted/30">
                  {list.waiting.map((card) => (
                    <li key={card.key} className="grid grid-cols-[auto_1.5rem_minmax(0,1fr)_minmax(0,11rem)] items-start gap-2 border-b px-3 py-2 opacity-60 last:border-b-0">
                      <input type="checkbox" className="mt-1 size-4" checked={false} disabled aria-label={`${card.title} waits for ${card.waitsFor.join('; ')}`} />
                      <span />
                      <div className="min-w-0">
                        <button type="button" className="block max-w-full truncate text-left text-[13px] hover:underline" title={card.title} onClick={() => onOpen(card.key)}>
                          {card.title}
                        </button>
                        <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            <PriorityIcon priority={card.priority} /> {card.priority === '-' ? 'No priority' : card.priority}
                          </span>
                          <span>· waits for {card.waitsFor.join('; ')}</span>
                        </p>
                      </div>
                      <span className="flex min-w-0 items-center gap-1.5 pt-0.5 text-xs text-muted-foreground">
                        {card.agent && <AgentAvatar persona={card.agent} agents={agents} className="size-4 shrink-0 text-[9px]" />}
                        <span className="truncate">{card.agent ? personaName(card.agent, agents) : 'No worker yet'}</span>
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void start()} disabled={!chosen.length || busy || !list}>
            {busy ? <Loader2 className="animate-spin" /> : <Play />} {plan.label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
