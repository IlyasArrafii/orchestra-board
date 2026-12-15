import { useEffect, useState } from 'react'
import { ArrowRight, Loader2 } from 'lucide-react'
import type { Agent, BoardItem, BoardPolicy, Column, Decision, Verdict } from '@protocol'
import { personaName, suggestedAssignee, type MovePlan, type RenameMap } from '@shared/model'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { AgentSelect, noSuggestion, suggestionSource } from './agent-select'
import { ColumnDot } from './icons'

/** `note` prefills the note, as "Send back with the review" does; `verdict` preselects a Done verdict (Next step's Done menu). */
export type PendingMove = { item: BoardItem; to: Column; plan: Exclude<MovePlan, { action: 'refuse' }>; note?: string; verdict?: Verdict }

const VERDICT_TEXT: Record<Verdict, { title: string; detail: string }> = {
  Merged: { title: 'Merged', detail: 'The work is merged into the branch.' },
  Approved: { title: 'Approved (PR open)', detail: 'The work is accepted; a pull request is open.' },
  Closed: { title: 'Closed', detail: 'Not doing it, or done another way.' }
}

/** Confirms what a move writes to the spec, and which agent the board starts. */
export function MoveDialog({
  pending,
  agents,
  renamed,
  decision,
  board,
  onCancel,
  onConfirm
}: {
  pending: PendingMove | null
  agents: Agent[]
  /** team.json `renamed`, so an Assignee line naming an old ID still suggests the agent. */
  renamed: RenameMap
  decision?: Decision
  /** The team's picker and reviews, so the suggestion names the bar only when the board would act by itself. */
  board?: Pick<BoardPolicy, 'picker' | 'reviews'>
  onCancel: () => void
  onConfirm: (input: { verdict?: Verdict; note: string; agent?: string }) => Promise<void>
}) {
  const [verdict, setVerdict] = useState<Verdict | undefined>()
  const [note, setNote] = useState('')
  const [agent, setAgent] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setVerdict(pending?.plan.action === 'verdict' ? (pending.verdict && pending.plan.options.includes(pending.verdict) ? pending.verdict : pending.plan.options[0]) : undefined)
    setNote(pending?.note ?? '')
    setAgent(pending && pending.item.persona === '-' ? suggestedAssignee(pending.item, agents, decision, renamed) ?? '' : '')
    setBusy(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending])

  if (!pending) return null
  const { item, to, plan } = pending
  const assignee = item.persona === '-' ? null : personaName(item.persona, agents)
  const choosing = plan.action === 'start' && !assignee
  const chosen = agent ? personaName(agent, agents) : null
  const copy =
    plan.action === 'start'
      ? {
          title: assignee ? `Start ${assignee} now?` : 'Who does this task?',
          body: assignee
            ? `The board starts ${assignee} in Orca on this spec right away. When ${assignee} reports, the card moves to Under Review and its review starts (or the board asks you who reviews it).`
            : `No one is assigned yet. Pick the agent; the board assigns the task and starts them right away.`,
          notePlaceholder: '',
          action: assignee ? `Start ${assignee}` : chosen ? `Assign and start ${chosen}` : 'Assign and start'
        }
      : plan.action === 'changes'
        ? {
            title: 'Send back with changes',
            body: `Your note goes under "## Review" in the spec, and ${assignee ?? 'the agent'} takes it on in its open session, or starts again when that session is closed, and amends the task's commit. When it reports, a new review round starts.`,
            notePlaceholder: 'What should change?',
            action: assignee ? `Send back to ${assignee}` : 'Send back'
          }
        : { title: 'Mark as done', body: 'A verdict line is added under "## Review" in the spec, which moves the card to Done.', notePlaceholder: 'Optional note, e.g. a PR link', action: 'Mark as done' }
  const needsNote = plan.action === 'changes'

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
      {/* Never taller than the window: the header and the footer stay in view, the body between them scrolls. A move with a note is wider, since the note is what the person reads there. */}
      <DialogContent className={cn('flex max-h-[calc(100dvh-2rem)] flex-col [&>*]:min-w-0', needsNote ? 'sm:max-w-[640px]' : 'sm:max-w-md')}>
        <DialogHeader className="shrink-0">
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.body}</DialogDescription>
        </DialogHeader>
        {/* The padding keeps the fields' focus rings inside the scrolling box. */}
        <div className="-m-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-1">
          <div className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs">
            <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
            <ColumnDot column={item.column} />
            <ArrowRight className="size-3 text-muted-foreground" />
            <ColumnDot column={to} />
            <span className="text-muted-foreground">{to}</span>
          </div>
          {choosing && (
            <div className="grid gap-1.5">
              <Label id="move-agent-label">Assignee</Label>
              <AgentSelect
                agents={agents}
                value={agent}
                onChange={setAgent}
                suggested={suggestedAssignee(item, agents, decision, renamed)}
                source={suggestionSource(item.proposedAssignee, agents, suggestedAssignee(item, agents, decision, renamed), decision, 'assignee', board, renamed)}
                empty={noSuggestion(decision, 'assignee')}
                labelledBy="move-agent-label"
              />
            </div>
          )}
          {plan.action === 'verdict' && (
            <div className="grid gap-2" role="radiogroup" aria-label="Verdict">
              {plan.options.map((option) => (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={verdict === option}
                  onClick={() => setVerdict(option)}
                  className={cn('rounded-md border px-3 py-2 text-left transition-colors hover:bg-accent/60', verdict === option && 'border-status-progress bg-accent/60')}
                >
                  <div className="text-[13px] font-medium">{VERDICT_TEXT[option].title}</div>
                  <div className="text-xs text-muted-foreground">{VERDICT_TEXT[option].detail}</div>
                </button>
              ))}
            </div>
          )}
          {copy.notePlaceholder && (
            <div className="grid gap-1.5">
              <Label htmlFor="move-note">{needsNote ? 'Changes' : 'Note'}</Label>
              {/* It grows with its text up to 40% of the window, then scrolls inside. */}
              <Textarea id="move-note" value={note} onChange={(event) => setNote(event.target.value)} placeholder={copy.notePlaceholder} className="max-h-[40dvh] min-h-20 overflow-y-auto" />
            </div>
          )}
        </div>
        <DialogFooter className="shrink-0">
          <Button variant="outline" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button
            disabled={busy || (needsNote && !note.trim()) || (plan.action === 'verdict' && !verdict) || (choosing && !agent)}
            onClick={async () => {
              setBusy(true)
              await onConfirm({ verdict, note, agent: choosing ? agent : undefined })
              setBusy(false)
            }}
          >
            {busy && <Loader2 className="animate-spin" />}
            {copy.action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
