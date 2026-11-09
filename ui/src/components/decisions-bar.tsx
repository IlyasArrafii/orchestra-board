import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import type { BoardItem, BoardSnapshot } from '@protocol'
import { needsReviewer, personaName, suggestedAssignee, suggestedReviewer } from '@shared/model'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { messageOf, request } from '@/lib/orca'
import { AgentSelect, suggestionSource } from './agent-select'
import { AgentAvatar, ColumnDot, PriorityIcon } from './icons'

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** Cards with no assignee yet, which only a person (or the picker) can give one. */
export function unassignedCards(items: BoardItem[]): BoardItem[] {
  return items.filter((item) => item.specFile && !item.reviews && item.persona === '-' && (item.state === 'not-started' || item.state === 'waiting'))
}

/**
 * The board's open questions to you: work that reported and needs a reviewer, and tasks with no assignee. The
 * team's picker (Jev, the lead, or nobody) only suggests; you confirm, so nothing starts without you here.
 */
export function DecisionsBar({ snapshot, onChanged }: { snapshot: BoardSnapshot; onChanged: () => Promise<void> }) {
  const [open, setOpen] = useState<'assign' | 'review' | null>(null)
  const unassigned = unassignedCards(snapshot.items)
  const reviews = snapshot.items.filter(needsReviewer)
  if (!unassigned.length && !reviews.length && !open) return null
  return (
    <>
      {(unassigned.length > 0 || reviews.length > 0) && (
        <div className="mx-4 mt-2 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-md border px-3 py-2 text-[13px]" role="status">
          {reviews.length > 0 && (
            <span className="flex flex-wrap items-center gap-2">
              <ColumnDot column="Under Review" />
              {plural(reviews.length, 'card needs a reviewer', 'cards need a reviewer')}
              <Button size="xs" variant="outline" onClick={() => setOpen('review')}>
                Choose reviewers
              </Button>
            </span>
          )}
          {unassigned.length > 0 && (
            <span className="flex flex-wrap items-center gap-2">
              <ColumnDot column="Backlog" />
              {plural(unassigned.length, 'task has no assignee', 'tasks have no assignee')}
              <Button size="xs" variant="outline" onClick={() => setOpen('assign')}>
                Assign
              </Button>
            </span>
          )}
        </div>
      )}
      <ChoiceDialog
        open={open === 'review'}
        title="Who reviews this work?"
        description="The worker reported. Pick a reviewer for each card; it starts in read-only mode on the card's spec. The implementer never reviews their own work."
        items={reviews}
        snapshot={snapshot}
        kind="review"
        onClose={() => setOpen(null)}
        onChanged={onChanged}
      />
      <ChoiceDialog
        open={open === 'assign'}
        title="Who does these tasks?"
        description="Assign keeps the card in Backlog; Start assigns it and starts the agent now. A card that waits for another task starts by itself once that one is Done."
        items={unassigned}
        snapshot={snapshot}
        kind="assign"
        onClose={() => setOpen(null)}
        onChanged={onChanged}
      />
    </>
  )
}

function ChoiceDialog({
  open,
  title,
  description,
  items,
  snapshot,
  kind,
  onClose,
  onChanged
}: {
  open: boolean
  title: string
  description: string
  items: BoardItem[]
  snapshot: BoardSnapshot
  kind: 'assign' | 'review'
  onClose: () => void
  onChanged: () => Promise<void>
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="flex max-h-[88vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 divide-y overflow-y-auto rounded-lg border">
          {items.map((item) => (
            <ChoiceRow key={item.key} item={item} snapshot={snapshot} kind={kind} onChanged={onChanged} />
          ))}
          {!items.length && <p className="px-4 py-6 text-center text-sm text-muted-foreground">Nothing left to decide here.</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ChoiceRow({ item, snapshot, kind, onChanged }: { item: BoardItem; snapshot: BoardSnapshot; kind: 'assign' | 'review'; onChanged: () => Promise<void> }) {
  const decision = snapshot.decisions[item.key]
  const suggested = kind === 'review' ? suggestedReviewer(item, snapshot.agents, decision) : suggestedAssignee(item, snapshot.agents, decision)
  const [agent, setAgent] = useState(suggested ?? '')
  const [busy, setBusy] = useState<string | null>(null)
  useEffect(() => {
    if (!agent && suggested) setAgent(suggested)
  }, [agent, suggested])
  const labelId = `choice-${kind}-${item.key.replace(/[^a-z0-9]/gi, '-')}`
  const waiting = item.state === 'waiting'

  const act = async (label: string, call: () => Promise<{ message?: string } | unknown>, done: string) => {
    setBusy(label)
    try {
      const result = (await call()) as { message?: string }
      toast.success(result?.message ?? done)
      await onChanged()
    } catch (error) {
      toast.error(messageOf(error))
      setBusy(null)
    }
  }

  return (
    <div className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,220px)_auto] sm:items-start">
      <div className="min-w-0">
        <p id={labelId} className="flex items-center gap-1.5 text-[13px] font-medium">
          <PriorityIcon priority={item.priority} />
          <span className="truncate">{item.title}</span>
        </p>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {kind === 'review' ? (
            <span className="inline-flex items-center gap-1">
              <AgentAvatar persona={item.persona} agents={snapshot.agents} className="size-4 text-[9px]" /> Done by {personaName(item.persona, snapshot.agents)}
              {item.report?.subject ? `: ${item.report.subject}` : ''}
            </span>
          ) : waiting ? (
            item.label
          ) : (
            item.specFile
          )}
        </p>
      </div>
      <AgentSelect
        agents={snapshot.agents}
        value={agent}
        onChange={setAgent}
        suggested={suggested}
        source={suggestionSource(kind === 'review' ? item.proposedReviewer : item.proposedAssignee, snapshot.agents, suggested, decision)}
        exclude={kind === 'review' ? item.persona : undefined}
        labelledBy={labelId}
        disabled={busy !== null}
        size="sm"
      />
      <div className="flex gap-1.5">
        {kind === 'review' ? (
          <Button size="sm" disabled={!agent || busy !== null} onClick={() => act('review', () => request('task.review', { key: item.key, reviewer: agent }), 'Review started.')}>
            {busy === 'review' && <Loader2 className="animate-spin" />}
            Start review
          </Button>
        ) : (
          <>
            <Button size="sm" variant="outline" disabled={!agent || busy !== null} onClick={() => act('assign', () => request('task.assign', { key: item.key, agent }), `Assigned to ${personaName(agent, snapshot.agents)}.`)}>
              {busy === 'assign' && <Loader2 className="animate-spin" />}
              Assign
            </Button>
            <Button
              size="sm"
              disabled={!agent || busy !== null || waiting}
              title={waiting ? 'It starts by itself once what it waits for is Done' : undefined}
              onClick={() => act('start', () => request('task.move', { key: item.key, to: 'In Progress', agent }), 'Started.')}
            >
              {busy === 'start' && <Loader2 className="animate-spin" />}
              Start
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
