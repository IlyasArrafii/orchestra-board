import { useEffect, useState } from 'react'
import { AlertTriangle, Loader2, MessageCircleQuestionMark } from 'lucide-react'
import { toast } from 'sonner'
import type { BoardItem, BoardSnapshot, CardIssue, CardProblem } from '@protocol'
import { cardsNeedingReviewer, cardsReviewChanges, cardsRoundsUsed, cardsWithQuestions, dependencyCard, personaName, suggestedAssignee, suggestedReviewer, unassignedCards } from '@shared/model'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { messageOf, request } from '@/lib/orca'
import { AgentSelect, noSuggestion, suggestionSource } from './agent-select'
import { AgentAvatar, ColumnDot, PriorityIcon } from './icons'

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** What the team check found, as the bar says it: one phrase per kind of problem. */
export function problemSummary(problems: CardProblem[]): string[] {
  const cards = (test: (issue: CardIssue) => boolean) => problems.filter((problem) => problem.issues.some(test))
  const agents = cards((issue) => issue.line === 'Assignee' || issue.line === 'Reviewer')
  const missing = agents.every((problem) => problem.issues.every((issue) => (issue.line !== 'Assignee' && issue.line !== 'Reviewer') || issue.text.endsWith('does not exist')))
  const depends = cards((issue) => issue.line === 'Depends on')
  const prompts = cards((issue) => issue.line === 'Prompt')
  return [
    agents.length ? `${plural(agents.length, 'card names', 'cards name')} ${missing ? 'an agent that does not exist' : 'an agent the board cannot start'}` : '',
    depends.length ? `${plural(depends.length, 'card depends', 'cards depend')} on a task that is not on the board` : '',
    prompts.length ? `${plural(prompts.length, 'card has', 'cards have')} an agent with no prompt` : ''
  ].filter(Boolean)
}

/**
 * The board's open questions to you: work that reported and needs a reviewer the board does not start itself, a
 * rework whose review rounds are used up (one more review, or open the card to merge or send it back), a review that
 * asks for changes when the rounds are used (Open shows its card, where Send back and the verdicts are), tasks
 * with no assignee, cards the team check flagged, and the lead's questions for you (Open shows the first card that
 * has one; its History has the command that answers it). Here the team's picker (Jev, the lead, or nobody) only
 * suggests; you confirm, so nothing starts without you here, and the check never edits a spec by itself.
 */
export function DecisionsBar({ snapshot, onChanged, onOpen }: { snapshot: BoardSnapshot; onChanged: () => Promise<void>; onOpen: (key: string) => void }) {
  const [open, setOpen] = useState<'assign' | 'review' | 'rounds' | 'fix' | null>(null)
  const unassigned = unassignedCards(snapshot.items)
  const reviews = cardsNeedingReviewer(snapshot)
  const roundsUsed = cardsRoundsUsed(snapshot)
  const changes = cardsReviewChanges(snapshot)
  const problems = snapshot.problems
  const asked = cardsWithQuestions(snapshot.items)
  const questions = asked.reduce((sum, item) => sum + (item.openQuestions ?? 0), 0)
  if (!unassigned.length && !reviews.length && !roundsUsed.length && !changes.length && !problems.length && !questions && !open) return null
  return (
    <>
      {(unassigned.length > 0 || reviews.length > 0 || roundsUsed.length > 0 || changes.length > 0 || problems.length > 0 || questions > 0) && (
        <div className="mx-4 mt-2 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-md border px-3 py-2 text-[13px]" role="status">
          {questions > 0 && (
            <span className="flex flex-wrap items-center gap-2">
              <MessageCircleQuestionMark className="size-3.5 text-status-review" aria-hidden />
              {plural(questions, 'question for you', 'questions for you')}
              <Button size="xs" variant="outline" onClick={() => onOpen(asked[0].key)}>
                Open
              </Button>
            </span>
          )}
          {problems.length > 0 && (
            <span className="flex flex-wrap items-center gap-2">
              <AlertTriangle className="size-3.5 text-status-review" aria-hidden />
              {problemSummary(problems).join('; ')}
              <Button size="xs" variant="outline" onClick={() => setOpen('fix')}>
                Review
              </Button>
            </span>
          )}
          {reviews.length > 0 && (
            <span className="flex flex-wrap items-center gap-2">
              <ColumnDot column="Under Review" />
              {plural(reviews.length, 'card needs a reviewer', 'cards need a reviewer')}
              <Button size="xs" variant="outline" onClick={() => setOpen('review')}>
                Choose reviewers
              </Button>
            </span>
          )}
          {roundsUsed.length > 0 && (
            <span className="flex flex-wrap items-center gap-2">
              <ColumnDot column="Under Review" />
              {plural(roundsUsed.length, 'card was reworked and not reviewed again', 'cards were reworked and not reviewed again')}
              <Button size="xs" variant="outline" onClick={() => setOpen('rounds')}>
                Decide
              </Button>
            </span>
          )}
          {changes.length > 0 && (
            <span className="flex flex-wrap items-center gap-2">
              <ColumnDot column="Under Review" />
              {changes.length === 1 ? "1 card's review asks for changes; review rounds used" : `${changes.length} cards' reviews ask for changes; review rounds used`}
              <Button size="xs" variant="outline" onClick={() => onOpen(changes[0].item.key)}>
                Open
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
        open={open === 'rounds'}
        title="Review rounds used"
        description="The worker reworked the last review round's changes. The board reviews these cards no more (Settings → Decisions → Review rounds). Start one more review here, or open the card to Approve & merge or Send back."
        items={roundsUsed}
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
      <Dialog open={open === 'fix'} onOpenChange={(next) => !next && setOpen(null)}>
        <DialogContent className="flex max-h-[88vh] flex-col sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Cards that need a fix</DialogTitle>
            <DialogDescription>
              The team changed under these cards. For a card not started yet, pick the agent or drop the line. A started card keeps its spec as Orca has it. Dropping a
              Depends on entry can make a card ready: when every task it still depends on is Done, the board starts it on the next refresh.
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 divide-y overflow-y-auto rounded-lg border">
            {problems.map((problem) => (
              <ProblemRow key={problem.key} problem={problem} snapshot={snapshot} onChanged={onChanged} />
            ))}
            {!problems.length && <p className="px-4 py-6 text-center text-sm text-muted-foreground">Nothing left to fix.</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

/** One flagged card: each problem, and its fix while the card is not in Orca yet. */
function ProblemRow({ problem, snapshot, onChanged }: { problem: CardProblem; snapshot: BoardSnapshot; onChanged: () => Promise<void> }) {
  const item = snapshot.items.find((entry) => entry.key === problem.key)
  const [busy, setBusy] = useState<string | null>(null)
  const fix = async (label: string, line: 'Assignee' | 'Reviewer' | 'Depends on', value: string | null) => {
    setBusy(label)
    try {
      const result = await request('task.fixLine', { key: problem.key, line, value })
      toast.success(result.message)
      await onChanged()
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setBusy(null)
    }
  }
  return (
    <div className="grid gap-2 px-4 py-3">
      <p className="flex items-center gap-1.5 text-[13px] font-medium">
        {item && <PriorityIcon priority={item.priority} />}
        <span className="truncate">{problem.title}</span>
        {item && <span className="text-xs font-normal text-muted-foreground">· {item.column}</span>}
      </p>
      {problem.issues.map((issue, index) => (
        <IssueRow key={`${issue.line}-${issue.ref}-${index}`} issue={issue} item={item} fixable={problem.fixable} snapshot={snapshot} busy={busy} onFix={fix} id={`${problem.key}-${index}`} />
      ))}
      {!problem.fixable && <p className="text-[11px] text-muted-foreground">Started: Orca keeps its own copy of the spec, so its lines stay. A review that names no agent asks you to pick one.</p>}
    </div>
  )
}

function IssueRow({
  issue,
  item,
  fixable,
  snapshot,
  busy,
  onFix,
  id
}: {
  issue: CardIssue
  item: BoardItem | undefined
  fixable: boolean
  snapshot: BoardSnapshot
  busy: string | null
  onFix: (label: string, line: 'Assignee' | 'Reviewer' | 'Depends on', value: string | null) => Promise<void>
  id: string
}) {
  const [agent, setAgent] = useState('')
  const labelId = `issue-${id.replace(/[^a-z0-9]/gi, '-')}`
  const line = issue.line
  const text = <p id={labelId} className="text-xs text-muted-foreground">{issue.text}.</p>
  if (line === 'Prompt') {
    return (
      <div className="grid gap-0.5">
        {text}
        <p className="text-[11px] text-muted-foreground">Add the prompt in Settings → Agents.</p>
      </div>
    )
  }
  if (!fixable) return text
  if (line === 'Depends on') {
    const rest = (item?.dependsOn ?? []).filter((ref) => ref !== issue.ref)
    // A card left depending only on Done tasks is ready, and the worker's startReady starts it after the refresh:
    // with its assignee, or the picker's choice. With picker "me" an unassigned card waits for you instead.
    const starts = Boolean(item) && (item?.persona !== '-' || snapshot.board.picker !== 'me')
    const startsIt = starts && rest.length > 0 && rest.every((ref) => item && dependencyCard(ref, item, snapshot.items, snapshot.renamed)?.column === 'Done')
    return (
      <div className="grid gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {text}
          <Button size="xs" variant="outline" disabled={busy !== null} onClick={() => onFix(`drop-${id}`, line, rest.length ? rest.join('; ') : null)}>
            {busy === `drop-${id}` && <Loader2 className="animate-spin" />}
            {rest.length ? `Drop "${issue.ref}"` : 'Drop the line'}
          </Button>
        </div>
        {startsIt && <p className="text-[11px] text-status-review">Everything else it depends on is Done: once dropped, the board starts this card on the next refresh (its assignee, or the picker's choice).</p>}
      </div>
    )
  }
  return (
    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,220px)_auto] sm:items-start">
      {text}
      <AgentSelect
        agents={snapshot.agents}
        value={agent}
        onChange={setAgent}
        suggested={null}
        source={null}
        exclude={line === 'Reviewer' ? item?.persona : undefined}
        labelledBy={labelId}
        disabled={busy !== null}
        size="sm"
      />
      <div className="flex gap-1.5">
        <Button size="sm" disabled={!agent || busy !== null} onClick={() => onFix(`set-${id}`, line, agent)}>
          {busy === `set-${id}` && <Loader2 className="animate-spin" />}
          Set {line.toLowerCase()}
        </Button>
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => onFix(`drop-${id}`, line, null)}>
          {busy === `drop-${id}` && <Loader2 className="animate-spin" />}
          Drop the line
        </Button>
      </div>
    </div>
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
  const suggested = kind === 'review' ? suggestedReviewer(item, snapshot.agents, decision, snapshot.renamed) : suggestedAssignee(item, snapshot.agents, decision, snapshot.renamed)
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
        source={suggestionSource(kind === 'review' ? item.proposedReviewer : item.proposedAssignee, snapshot.agents, suggested, decision, kind === 'review' ? 'reviewer' : 'assignee', snapshot.board, snapshot.renamed)}
        empty={noSuggestion(decision, kind === 'review' ? 'reviewer' : 'assignee')}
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
