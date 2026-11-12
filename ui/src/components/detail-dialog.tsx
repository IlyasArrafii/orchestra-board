import { useRef, useState, type ReactNode } from 'react'
import { Check, ChevronRight, CircleDot, Copy, ExternalLink, Eye, Loader2, Play, RotateCcw, Sparkles, StepForward } from 'lucide-react'
import { toast } from 'sonner'
import type { BoardItem, BoardSnapshot, Column, ItemState, Priority } from '@protocol'
import {
  COLUMNS,
  approveWithChanges,
  briefBody,
  currentTriage,
  followUpLabel,
  triageVerdict,
  waitsForStart,
  countsAsFailed,
  editableBeforeStart,
  formatDuration,
  linkedCards,
  linkedSpecFile,
  mergeBlocker,
  parseUtc,
  jevActsAlone,
  jevNobodyFits,
  jevNote,
  jevWhyNot,
  personaName,
  planMove,
  rankedFits,
  reviewHandbackNote,
  roundsOf,
  suggestedReviewer
} from '@shared/model'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { messageOf, request } from '@/lib/orca'
import { cn } from '@/lib/utils'
import { FitPill, NeedsYouBadge, StateBadge, identOf } from './board-card'
import { CardTabs, ReviewDetail, Time } from './card-history'
import { AgentAvatar, ColumnDot, PriorityIcon, StatusIcon } from './icons'
import { LinkedWorkTasks } from './linked-work-tasks'
import { Markdown } from './markdown'

const UNASSIGNED = '__unassigned'
/** States where the card is on its way to starting, so Start shows but cannot be pressed. */
const WAITING: ReadonlySet<ItemState> = new Set(['waiting', 'queued-deps', 'queued-ready'])

/** A field that cannot change now, with the reason on hover. The trigger ignores the pointer so the wrapper gets it. */
function Locked({ reason, children }: { reason: string | null; children: ReactNode }) {
  if (!reason) return <>{children}</>
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div tabIndex={0} className="cursor-not-allowed rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 [&_button]:pointer-events-none">
          {children}
        </div>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{reason}</TooltipContent>
    </Tooltip>
  )
}

/** Copies text, through the async clipboard when the frame may use it, else a selected textarea beside `button`. */
async function copyText(text: string, button: HTMLElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    return
  } catch {
    // Orca's plugin frame denies clipboard-write; the selection copy below works on a click.
  }
  // The textarea sits next to the button, inside the modal: its focus trap would pull focus back from one
  // under document.body, and the copy would then find nothing selected.
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.setAttribute('aria-hidden', 'true')
  area.tabIndex = -1
  Object.assign(area.style, { position: 'absolute', top: '0', left: '0', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' })
  ;(button.parentElement ?? button).appendChild(area)
  let copied = false
  try {
    area.focus({ preventScroll: true })
    area.select()
    copied = document.execCommand('copy')
  } finally {
    area.remove()
    button.focus({ preventScroll: true })
  }
  if (!copied) throw new Error('The clipboard is not available here.')
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className="size-6 shrink-0 text-muted-foreground"
      aria-label={label}
      title={label}
      onClick={(event) =>
        copyText(text, event.currentTarget).then(
          () => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          },
          (error) => toast.error(messageOf(error))
        )
      }
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </Button>
  )
}

/** A collapsed group of rows under a small header. */
function More({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" className="flex w-full items-center gap-1.5 py-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
        More
      </button>
      {open && <div className="mt-1 space-y-1">{children}</div>}
    </div>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[84px_minmax(0,1fr)] items-center gap-3 py-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="min-w-0 text-[13px]">{children}</div>
    </div>
  )
}

/**
 * Starts a card that has not started, through the same confirm as dragging it to In Progress.
 * A waiting card gets the button disabled with planMove's reason; any other card gets none.
 */
function StartButton({ item, agents, onMove }: { item: BoardItem; agents: BoardSnapshot['agents']; onMove: (item: BoardItem, to: Column) => void }) {
  if (!item.specFile) return null
  const plan = planMove(item, 'In Progress')
  if (plan.action === 'start') {
    return (
      <Button size="sm" onClick={() => onMove(item, 'In Progress')}>
        <Play /> {item.persona === '-' ? 'Start…' : `Start ${personaName(item.persona, agents)}`}
      </Button>
    )
  }
  if (plan.action !== 'refuse' || !WAITING.has(item.state)) return null
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* aria-disabled rather than disabled: a disabled button gets no focus or hover, so its tooltip could never show. */}
        <Button size="sm" aria-disabled="true" className="cursor-not-allowed opacity-50" onClick={(event) => event.preventDefault()}>
          <Play /> Start
        </Button>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{plan.reason}</TooltipContent>
    </Tooltip>
  )
}

function LinkCard({ item, onOpen }: { item: BoardItem; onOpen: (key: string) => void }) {
  return (
    <button type="button" className="flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs hover:bg-accent" onClick={() => onOpen(item.key)} title={item.title}>
      <StatusIcon column={item.column} />
      <span className="truncate">{item.title}</span>
    </button>
  )
}

export function DetailDialog({
  item,
  reviewKey = null,
  detail,
  detailError,
  snapshot,
  now,
  onClose,
  onOpen,
  onMove,
  onChanged
}: {
  item: BoardItem | null
  /** A review of this task to open first (a review searched for or linked to); it shows once the details load. */
  reviewKey?: string | null
  detail: BoardItem | null
  /** Why `detail` could not load; the description and tabs show it instead of Loading. */
  detailError: string | null
  snapshot: BoardSnapshot
  now: number
  onClose: () => void
  onOpen: (key: string) => void
  onMove: (item: BoardItem, to: Column, note?: string) => void
  onChanged: (nextKey?: string) => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const openSpecRef = useRef<HTMLButtonElement>(null)
  const [reviewerChoice, setReviewerChoice] = useState<string | undefined>()
  /** The review opened from the Reviewer tab; the left column shows it until Back. */
  const [openReviewKey, setOpenReviewKey] = useState<string | null>(reviewKey)
  /** The open tab lives here, so Back from an opened review returns to the Reviewer tab. */
  const [tab, setTab] = useState(reviewKey ? 'reviewer' : 'report')
  if (!item) return null
  const agents = snapshot.agents
  const decision = snapshot.decisions[item.key]
  const agent = agents.find((entry) => entry.id === item.persona)
  const team = agent?.team ? snapshot.teams.find((entry) => entry.id === agent.team) : undefined
  const editable = editableBeforeStart(item)
  const links = linkedCards(item, snapshot.items, snapshot.renamed)
  const started = parseUtc(item.createdAt)
  const finished = parseUtc(item.completedAt)
  const brief = briefBody(detail?.brief ?? '')
  // The board's card is the fresher one; the details add the brief, the full reports, the rounds and the reviews.
  const card: BoardItem = detail
    ? { ...item, brief: detail.brief, report: detail.report, rounds: detail.rounds, reviewTasks: detail.reviewTasks, consultTasks: detail.consultTasks, triageTasks: detail.triageTasks, followUps: detail.followUps }
    : item
  // A review from the Reviewer tab, or a consult from History: both open in the left column until Back.
  const openReview = openReviewKey ? [...(detail?.reviewTasks ?? []), ...(detail?.consultTasks ?? []), ...(detail?.triageTasks ?? [])].find((entry) => entry.key === openReviewKey) : undefined
  const branch = item.branch && item.branch !== 'new' && item.branch !== 'current' ? item.branch : null
  // Only the details of a Done card carry it, while that card still holds sessions (or, Merged, its worktree).
  const cleanup = item.column === 'Done' ? detail?.cleanup : null
  const workers = agents.filter((entry) => entry.agent && entry.active)
  const fits = rankedFits(decision)
  const fitOf = (id: string) => decision?.fits?.[id]
  const isReview = Boolean(item.reviews)
  // A review started before its task's agent was renamed names the spec by the old ID; `renamed` still reaches it.
  const reviewedSpec = item.reviews ? linkedSpecFile(item.reviews, (file) => snapshot.items.some((entry) => entry.specFile === file), snapshot.renamed) : null
  const reviewed = reviewedSpec ? snapshot.items.find((entry) => entry.specFile === reviewedSpec) : undefined
  const reviewCard = item.reviewer ? snapshot.items.find((entry) => entry.key === item.reviewer?.key) : undefined
  const reviewers = workers.filter((entry) => entry.id !== item.persona)
  const jevReviewer = decision?.reviewer && decision.reviewer.agent !== item.persona && !jevNobodyFits(decision.reviewer) ? decision.reviewer.agent : null
  // The suggestion (the lead's **Reviewer:** line, else Jev) only prefills; the review starts with whoever you pick.
  const suggestedBy = suggestedReviewer(item, agents, decision, snapshot.renamed)
  const canReview = !isReview && Boolean(item.specFile) && item.column === 'Under Review'
  // Jev's Noul saying nobody can review leaves the choice to you: nothing is prefilled.
  const nobodyReviews = jevNobodyFits(decision?.reviewer)
  const chosenReviewer = reviewerChoice ?? suggestedBy ?? (nobodyReviews ? undefined : reviewers[0]?.id)
  // Why the review waits for your click, under the picker: Jev's pick with its probability and the reason it did not start.
  const reviewWaitNote = decision?.reviewer && !isReview && suggestedBy === jevReviewer
    ? nobodyReviews
      ? `${jevWhyNot(decision.reviewer, 'reviewer')}: pick who should review it`
      : jevReviewer
        ? jevNote(decision.reviewer, 'reviewer', jevActsAlone(snapshot.board, 'reviewer'))
        : null
    : null
  // A finished review can go back to the implementer as the note of a Changes requested round.
  const reviewDone = !isReview && item.column === 'Under Review' && item.persona !== '-' && item.reviewer?.status === 'completed'
  // The same note the board writes when it sends a review back by itself, from the review in full (the details' copy):
  // until the details load, the button waits.
  const fullReview = item.reviewer ? detail?.reviewTasks?.find((entry) => entry.key === item.reviewer?.key) : undefined
  // board.item sends a started review's report body once, in its latest round: the review's own copy has no body.
  const fullReport = fullReview ? roundsOf(fullReview).at(-1)?.report ?? fullReview.report : undefined
  const reviewNote = fullReview && item.reviewer
    ? reviewHandbackNote({ reviewer: personaName(item.reviewer.persona, agents), round: item.reviewer.round, subject: fullReport?.subject, body: fullReport?.body })
    : null
  // Why the button waits, when it does: the details are loading, could not load, or hold no copy of this review.
  const reviewNoteMissing = reviewNote
    ? null
    : !detail
      ? detailError
        ? `The details could not load, so the review cannot go with it: ${detailError.replace(/\.$/, '')}. Close and reopen the card to try again.`
        : 'Loading the review…'
      : 'The details have no copy of this review yet. Refresh the board to load it.'
  const reviewerState = (reviewer: { status: string | null; workerEnded?: boolean }) =>
    reviewer.status === 'completed' ? 'reported' : countsAsFailed(reviewer) ? 'stopped' : reviewer.status ? 'reviewing' : 'not started'
  // The review of the current round opens inside these details (a review is never a card of its own), as soon as the details have it.
  const showReviewer = (key: string) => {
    setOpenReviewKey(key)
    setTab('reviewer')
  }
  const lockedReason = editable.ok ? null : editable.reason
  // The Merge section at the end of the Report tab: on a final card (its review approves), and on a Merged one.
  const merge = {
    shown: !isReview && (item.state === 'merged' || mergeBlocker(item, reviewCard) === null),
    resolverName: personaName(snapshot.board.resolver ?? item.persona, agents),
    workerName: personaName(item.persona, agents),
    onSendBack: (note: string) => onMove(item, 'In Progress', note),
    // "Approve with changes" may merge, but the section says so plainly and offers Send back with the review.
    review: (() => {
      const shown = approveWithChanges(reviewCard, detail?.reviewTasks)
      return shown && reviewCard ? { reviewer: personaName(reviewCard.persona, agents), ...shown, note: reviewNote, noteMissing: reviewNoteMissing } : null
    })(),
    // The lead's triage of this round: running, ready to merge, or what blocks it (with Send back's note).
    triage: (() => {
      const triage = currentTriage(item, detail?.triageTasks)
      const lead = triage ? personaName(triage.persona, agents) : ''
      const verdict = triage ? triageVerdict(item, detail?.triageTasks, lead) : null
      return verdict ? { lead, ...verdict } : null
    })()
  }
  // A follow-up a lead's triage wrote: who wrote it, of which task, and that only Start starts it.
  const followUpNote = followUpLabel(item)

  const run = async (label: string, call: () => Promise<{ key?: string } | unknown>, done: string | ((result: { key?: string; message?: string }) => string)) => {
    setBusy(label)
    try {
      const result = (await call()) as { key?: string; message?: string }
      toast.success(typeof done === 'string' ? done : done(result))
      onChanged(result?.key)
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        // Open spec keeps the opening focus it had before Start sat left of it; a focused Start on a waiting card would pop its tooltip.
        onOpenAutoFocus={(event) => {
          if (!openSpecRef.current) return
          event.preventDefault()
          openSpecRef.current.focus()
        }}
        className="flex h-[min(880px,92vh)] w-[min(1120px,96vw)] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none">
        <DialogDescription className="sr-only">Card details</DialogDescription>
        <header className="flex items-center gap-2.5 border-b px-4 py-3">
          <StatusIcon column={item.column} className="size-4" />
          <Badge variant="outline" className="max-w-[50%] truncate rounded-md font-mono text-[11px] font-normal text-muted-foreground">
            {identOf(item)}
          </Badge>
          <span className="flex-1" />
          <StartButton item={item} agents={agents} onMove={onMove} />
          {item.specFile && (
            <Button ref={openSpecRef} variant="outline" size="sm" onClick={() => request('board.openSpec', { specFile: item.specFile as string }).catch((error) => toast.error(messageOf(error)))}>
              <ExternalLink /> Open spec
            </Button>
          )}
          <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
            ✕
          </Button>
        </header>
        <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(0,1fr)_320px]">
          <div className="min-h-0 overflow-y-auto px-6 pt-5 pb-8">
            {openReview ? (
              <ReviewDetail
                review={openReview}
                taskTitle={item.title}
                agents={agents}
                now={now}
                onBack={() => setOpenReviewKey(null)}
                title={<DialogTitle className="mb-3 text-lg leading-snug font-semibold [overflow-wrap:anywhere]">{openReview.title}</DialogTitle>}
              />
            ) : (
              <>
                <DialogTitle className="mb-3 text-lg leading-snug font-semibold [overflow-wrap:anywhere]">{item.title}</DialogTitle>
                {brief ? (
                  <Markdown source={brief} />
                ) : (
                  <p className="text-sm text-muted-foreground">{detail ? 'No brief.' : detailError ? 'The details could not load.' : 'Loading…'}</p>
                )}
                <CardTabs
                  card={card}
                  loaded={Boolean(detail)}
                  error={detail ? null : detailError}
                  agents={agents}
                  now={now}
                  tab={tab}
                  onTab={setTab}
                  onOpenReview={(review) => setOpenReviewKey(review.key)}
                  onOpenConsult={(consult) => setOpenReviewKey(consult.key)}
                  followUp={{ onOpen, onStart: (followUp) => onMove(followUp, 'In Progress'), onChanged: () => onChanged() }}
                  merge={merge}
                />
              </>
            )}
          </div>

          <aside className="min-h-0 overflow-x-hidden overflow-y-auto border-t bg-muted/20 px-4 py-4 md:border-t-0 md:border-l" aria-label="Properties">
            <div className="space-y-1">
              {item.attention?.kind === 'paused' && (
                <Row label="Paused">
                  <div className="space-y-1">
                    <p className="text-xs leading-snug text-muted-foreground">
                      {item.attention.reason === 'limit'
                        ? item.attention.resets
                          ? `${item.attention.text} The board tells ${item.attention.agent} to continue a minute after it resets ${item.attention.resets}.`
                          : `${item.attention.text} The message names no reset time.`
                        : `${item.attention.text} It turns into Needs you after 15 minutes without a report or any activity.`}
                    </p>
                    {item.attention.reason === 'idle' && item.attention.lastLine && <p className="truncate font-mono text-[11px] text-muted-foreground" title={item.attention.lastLine}>{item.attention.lastLine}</p>}
                    {item.attention.reason === 'limit' && !item.attention.resetAt && (
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={busy !== null}
                        title={`Tells ${item.attention.agent} to continue where it stopped and finish with worker_done`}
                        onClick={() => run('continue', () => request('task.continue', { key: item.key }), (result) => result.message ?? 'Told to continue.')}>
                        {busy === 'continue' ? <Loader2 className="animate-spin" /> : <StepForward />} Continue
                      </Button>
                    )}
                  </div>
                </Row>
              )}
              {item.attention && item.attention.kind !== 'paused' && (
                <Row label="Needs you">
                  <div className="space-y-1">
                    <p className="text-xs leading-snug text-destructive">
                      {item.attention.kind === 'escalation' ? `${item.attention.agent}: ${item.attention.text}` : item.attention.text}
                    </p>
                    {item.attention.kind !== 'escalation' && (
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={busy !== null}
                        title={
                          item.attention.kind === 'silent'
                            ? `Stops ${item.attention.agent}'s dispatch, then starts ${item.attention.agent} again on the same task, spec and branch`
                            : `Starts ${item.attention.agent} again on the same task, spec and branch`
                        }
                        onClick={() => run('retry', () => request('task.retry', { key: item.key }), (result) => result.message ?? 'Started again.')}>
                        {busy === 'retry' ? <Loader2 className="animate-spin" /> : <RotateCcw />} {item.attention.kind === 'silent' ? 'Stop and retry' : 'Retry'}
                      </Button>
                    )}
                  </div>
                </Row>
              )}
              {followUpNote && (
                <Row label="Follow-up">
                  <p className="text-xs leading-snug text-muted-foreground">
                    {followUpNote}.{waitsForStart(item) ? ` It waits in Backlog until you press Start${item.persona === '-' && item.proposedAssignee ? `, with ${personaName(item.proposedAssignee, agents)} suggested` : ''}.` : ''}
                  </p>
                </Row>
              )}
              <Row label="Status">
                <Select value={item.column} onValueChange={(value) => onMove(item, value as Column)}>
                  <SelectTrigger size="sm" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {COLUMNS.map((column) => {
                      const plan = column === item.column ? null : planMove(item, column)
                      return (
                        <SelectItem key={column} value={column} disabled={Boolean(plan && plan.action === 'refuse')}>
                          <ColumnDot column={column} /> {column}
                        </SelectItem>
                      )
                    })}
                  </SelectContent>
                </Select>
              </Row>
              <Row label="Assignee">
                <Locked reason={lockedReason}>
                  <Select
                    value={item.persona === '-' ? UNASSIGNED : item.persona}
                    disabled={!editable.ok || busy !== null}
                    onValueChange={(value) => run('assign', () => request('task.assign', { key: item.key, agent: value === UNASSIGNED ? null : value }), value === UNASSIGNED ? 'Unassigned: Jev picks when it starts.' : `Assigned to ${personaName(value, agents)}.`)}
                  >
                    <SelectTrigger size="sm" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={UNASSIGNED}>
                        <AgentAvatar persona="-" agents={agents} className="size-4 text-[9px]" /> Jev picks at start
                      </SelectItem>
                      {(item.persona === '-' || workers.some((entry) => entry.id === item.persona) ? workers : [...workers, ...agents.filter((entry) => entry.id === item.persona)]).map((entry) => {
                        const fit = fitOf(entry.id)
                        return (
                          <SelectItem key={entry.id} value={entry.id}>
                            <AgentAvatar persona={entry.id} agents={agents} className="size-4 text-[9px]" /> {entry.name}
                            {fit && <FitPill level={fit.level} confidence={fit.confidence} short />}
                          </SelectItem>
                        )
                      })}
                    </SelectContent>
                  </Select>
                </Locked>
              </Row>
              {agent && (
                <p className="truncate pl-[96px] text-[11px] text-muted-foreground" title={`${agent.role}${team ? ` · ${team.name}` : ''}`}>
                  {agent.role}
                  {team ? ` · ${team.name}` : ''}
                </p>
              )}
              <Row label="Priority">
                <Locked reason={lockedReason}>
                  <Select
                    value={item.priority === '-' ? undefined : item.priority}
                    disabled={!editable.ok || busy !== null}
                    onValueChange={(value) => run('priority', () => request('task.priority', { key: item.key, priority: value as Exclude<Priority, '-'> }), `Priority set to ${value}.`)}
                  >
                    <SelectTrigger size="sm" className="w-full">
                      <SelectValue placeholder={<span className="flex items-center gap-2"><PriorityIcon priority="-" /> No priority</span>} />
                    </SelectTrigger>
                    <SelectContent>
                      {(['P1', 'P2', 'P3'] as const).map((priority) => (
                        <SelectItem key={priority} value={priority}>
                          <PriorityIcon priority={priority} /> {priority} · {priority === 'P1' ? 'Urgent' : priority === 'P2' ? 'Normal' : 'Can wait'}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Locked>
              </Row>
              {reviewed && (
                <Row label="Reviews">
                  <LinkCard item={reviewed} onOpen={onOpen} />
                </Row>
              )}
              {!isReview && item.specFile && (
                <Row label="Reviewer">
                  <div className="space-y-1.5">
                    {item.reviewer ? (
                      <button type="button" className="flex max-w-full items-center gap-1.5 text-xs hover:underline" onClick={() => showReviewer(item.reviewer?.key as string)}>
                        <AgentAvatar persona={item.reviewer.persona} agents={agents} className="size-4 text-[9px]" />
                        <span className="truncate">{personaName(item.reviewer.persona, agents)}</span>
                        <span className="shrink-0 text-muted-foreground">
                          · {reviewerState(item.reviewer)}
                          {item.reviewer.round > 1 ? ` · round ${item.reviewer.round}` : ''}
                        </span>
                      </button>
                    ) : canReview && reviewers.length > 0 ? null : jevReviewer ? (
                      <span className="flex min-w-0 items-center gap-1.5 text-xs">
                        <AgentAvatar persona={jevReviewer} agents={agents} className="size-4 text-[9px]" />
                        <span className="truncate">{personaName(jevReviewer, agents)}</span>
                        <span className="min-w-0 truncate text-muted-foreground">· {decision?.reviewer ? jevNote(decision.reviewer, 'reviewer', jevActsAlone(snapshot.board, 'reviewer')) : "Jev's pick"}</span>
                      </span>
                    ) : decision?.reviewer && jevNobodyFits(decision.reviewer) ? (
                      <span className="text-xs text-muted-foreground">{jevWhyNot(decision.reviewer, 'reviewer')}: the board asks you when the work is reported</span>
                    ) : (
                      <span className="text-xs text-muted-foreground">{snapshot.board.reviews === 'auto' ? 'Starts when the work is reported, or the board asks you' : 'The board asks you when the work is reported'}</span>
                    )}
                    {canReview && reviewers.length > 0 && (
                      <div className="flex items-center gap-1.5">
                        <Select value={chosenReviewer} onValueChange={setReviewerChoice} disabled={busy !== null}>
                          <SelectTrigger size="sm" className="h-7 min-w-0 flex-1 text-xs" aria-label="Reviewer">
                            <SelectValue placeholder="Reviewer" />
                          </SelectTrigger>
                          <SelectContent>
                            {reviewers.map((entry) => (
                              <SelectItem key={entry.id} value={entry.id}>
                                <AgentAvatar persona={entry.id} agents={agents} className="size-4 text-[9px]" /> {entry.name}
                                {entry.id === jevReviewer && <Sparkles className="size-3 text-status-progress" aria-label="Jev's pick" />}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Button
                          variant="outline"
                          size="xs"
                          className="h-7"
                          title={item.reviewer ? "Start this agent's review of this round: the review spec it already has, else a new one" : 'Start the review now'}
                          disabled={busy !== null || !chosenReviewer}
                          onClick={() =>
                            run(
                              'review',
                              () => request('task.review', { key: item.key, reviewer: chosenReviewer }),
                              (result) => result.message ?? 'Review started.'
                            )
                          }
                        >
                          {busy === 'review' ? <Loader2 className="animate-spin" /> : <Eye />}
                          Review
                        </Button>
                      </div>
                    )}
                    {canReview && reviewers.length > 0 && reviewWaitNote && <p className="text-xs text-muted-foreground">{reviewWaitNote}</p>}
                    {reviewDone && (
                      <Button variant="outline" size="xs" className="h-auto min-h-7 w-full justify-start py-1 text-left leading-snug whitespace-normal" title={reviewNoteMissing ?? undefined} disabled={busy !== null || !reviewNote} onClick={() => reviewNote && onMove(item, 'In Progress', reviewNote)}>
                        Send back to {personaName(item.persona, agents)} with the review
                      </Button>
                    )}
                    {reviewDone && reviewNoteMissing && <p className="text-xs text-muted-foreground">{reviewNoteMissing}</p>}
                  </div>
                </Row>
              )}
              {item.specFile && (
                <Row label="Branch">
                  {branch ? (
                    <div className="flex min-w-0 items-center gap-1">
                      <span className="block min-w-0 flex-1 truncate font-mono text-xs" title={branch}>
                        {branch}
                      </span>
                      <CopyButton text={branch} label="Copy branch name" />
                    </div>
                  ) : (
                    <span className="block truncate text-xs text-muted-foreground">
                      {item.branch === 'new' || (!item.branch && snapshot.board.branch === 'new') ? 'new branch at start' : 'current checkout'}
                    </span>
                  )}
                </Row>
              )}
              {cleanup && (
                <Row label="Left over">
                  <div className="space-y-1">
                    <span className="block truncate text-xs text-muted-foreground" title={cleanup.worktree ?? cleanup.branch ?? undefined}>
                      {[
                        cleanup.sessions ? `${cleanup.sessions} open ${cleanup.sessions === 1 ? 'session' : 'sessions'}` : '',
                        cleanup.worktree ? 'its worktree' : '',
                        cleanup.branch ? 'its branch' : ''
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={busy !== null}
                      title={
                        item.state === 'merged' ? 'Closes the open sessions; removes the worktree and its branch once the branch has landed' : 'Closes the open sessions'
                      }
                      onClick={() => run('cleanup', () => request('task.cleanup', { key: item.key }), (result) => result.message ?? 'Cleaned up.')}>
                      {busy === 'cleanup' && <Loader2 className="animate-spin" />} Clean up
                    </Button>
                  </div>
                </Row>
              )}
            </div>

            <LinkedWorkTasks links={links} agents={agents} onOpen={onOpen} />

            <Separator className="my-3" />
            <More>
              <Row label="State">
                <div className="flex flex-wrap items-center gap-1.5">
                  <StateBadge item={item} />
                  <NeedsYouBadge item={item} />
                </div>
              </Row>
              <Row label="Jev">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">
                    {decision ? (
                      <>
                        Assessed <Time ms={decision.assessedAt} now={now} />
                      </>
                    ) : (
                      'Not assessed'
                    )}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={busy !== null}
                    onClick={() =>
                      run(
                        'jev',
                        async () => {
                          const result = await request('jev.assess', { key: item.key })
                          if (result.error) throw new Error(result.error)
                          return result
                        },
                        'Jev assessed the card.'
                      )
                    }
                  >
                    {busy === 'jev' ? <Loader2 className="animate-spin" /> : <Sparkles />}
                    {decision ? 'Re-assess' : 'Assess'}
                  </Button>
                </div>
              </Row>
              {decision && (
                <Row label="Best pick">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    {!jevNobodyFits(decision.suggested) ? (
                      <>
                        <AgentAvatar persona={decision.suggested.agent} agents={agents} className="size-4 text-[9px]" />
                        {personaName(decision.suggested.agent, agents)}
                        <span className="text-muted-foreground">{jevNote(decision.suggested, 'assignee', jevActsAlone(snapshot.board, 'assignee'))}</span>
                        {editable.ok && decision.suggested.agent !== item.persona && (
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={busy !== null}
                            onClick={() => run('assign', () => request('task.assign', { key: item.key, agent: decision.suggested.agent }), `Assigned to ${personaName(decision.suggested.agent, agents)}.`)}
                          >
                            Assign
                          </Button>
                        )}
                      </>
                    ) : (
                      <span className="text-muted-foreground">{jevWhyNot(decision.suggested, 'assignee')}</span>
                    )}
                    {item.priority === '-' && <span className="text-muted-foreground">· suggests {decision.priority.suggested}</span>}
                  </div>
                </Row>
              )}
              {fits.length > 0 && (
                <Row label="Agent fit">
                  <ul className="space-y-1">
                    {fits.map((fit) => (
                      <li key={fit.agent} className="flex items-center gap-1.5 text-xs">
                        <AgentAvatar persona={fit.agent} agents={agents} className="size-4 text-[9px]" />
                        <span className="min-w-0 flex-1 truncate">
                          {personaName(fit.agent, agents)}
                          {fit.agent === item.persona && <span className="text-muted-foreground"> · assignee</span>}
                          {fit.agent === jevReviewer && <span className="text-muted-foreground"> · reviewer</span>}
                        </span>
                        <FitPill level={fit.level} confidence={fit.confidence} short />
                      </li>
                    ))}
                  </ul>
                </Row>
              )}
              {item.runObjective && (
                <Row label="Run">
                  <span className="block truncate text-xs" title={`${item.runObjective}${item.runId ? ` (${item.runId})` : ''}`}>
                    {item.runObjective}
                  </span>
                </Row>
              )}
              {item.taskId && (
                <Row label="Task">
                  <code className="block truncate font-mono text-[11px]" title={item.taskId}>
                    {item.taskId}
                  </code>
                </Row>
              )}
              {started !== null && (
                <Row label="Started">
                  <Time ms={started} now={now} className="text-xs" />
                </Row>
              )}
              {finished !== null && (
                <Row label="Finished">
                  <span className="text-xs">
                    <Time ms={finished} now={now} />
                    {started !== null && <span className="text-muted-foreground"> · took {formatDuration(finished - started)}</span>}
                  </span>
                </Row>
              )}
              {item.specFile && (
                <Row label="Spec">
                  <code className="block truncate font-mono text-[11px]" title={item.specFile}>
                    {item.specFile}
                  </code>
                </Row>
              )}
              {decision && (
                <p className="pt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <CircleDot className="size-3" /> Jev {decision.model} · <Time ms={decision.assessedAt} now={now} />
                </p>
              )}
            </More>
          </aside>
        </div>
      </DialogContent>
    </Dialog>
  )
}
