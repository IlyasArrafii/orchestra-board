import { useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { CheckCircle2, ChevronDown, ChevronRight, Ellipsis, ExternalLink, Eye, FileText, GitMerge, ListX, Loader2, MessageSquarePlus, Play, RotateCcw, Send, Sparkles, StepForward, Trash2, Undo2 } from 'lucide-react'
import { toast } from 'sonner'
import { CopyButton } from './copy-button'
import type { BoardItem, BoardSnapshot, Bot, Column, Priority, Verdict } from '@protocol'
import {
  COLUMNS,
  approveWithChanges,
  boardReviewerPick,
  briefBody,
  briefSection,
  cardReportAvailable,
  cardReviewStatus,
  cardWithDetail,
  cleanupText,
  countsAsFailed,
  editableBeforeStart,
  fitsByLevel,
  heldReviewFailureText,
  linkedCards,
  linkedSpecFile,
  markNeedsYou,
  mergeBlocker,
  needsReviewer,
  nextStep,
  omittedLinksOf,
  jevNobodyFits,
  jevActsAlone,
  jevNote,
  jevWhyNot,
  personaName,
  planMove,
  relativeTime,
  resolveAgentRef,
  removalBlocked,
  reportedFailed,
  reportedFailedText,
  reviewHandbackNote,
  reviewVerdict,
  roundsHoldText,
  roundsOf,
  roundTime,
  isTaskCard,
  linkOf,
  steerRefusal,
  suggestedReviewerPick,
  suggestionFrom,
  type NextAction,
  type NextStep
} from '@shared/model'
import { withSentenceStop } from '@shared/sentence'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { messageOf, request } from '@/lib/orca'
import { toastCleanupAnswer, type CleanupAnswer } from '@/lib/cleanup-toast'
import { cn } from '@/lib/utils'
import { FitPill, NeedsYouBadge, StateBadge, identOf } from './board-card'
import { CardTabs, Empty, Failed, ReportDialog, ReviewDetail, Time, VerdictBadge, fullTime } from './card-history'
import { AgentAvatar, ColumnDot, PriorityIcon, StatusIcon } from './icons'
import { LinkedWorkTasks } from './linked-work-tasks'
import { Markdown } from './markdown'
import { cleanupStepId } from './merge-section'
import { CleanupStop } from './cleanup-stop'
import { RemoveDialog } from './remove-dialog'

const UNASSIGNED = '__unassigned'
const VERDICT_TITLE: Record<Verdict, string> = { Merged: 'Merged', Approved: 'Approved (PR open)', Closed: 'Closed' }

/**
 * A short-labelled button with its full wording on hover. A disabled one stays focusable (aria-disabled) so its
 * tooltip, which then says why it waits, still shows.
 */
function TipButton({ tip, disabled, onClick, className, ...props }: ComponentProps<typeof Button> & { tip: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          {...props}
          aria-disabled={disabled || undefined}
          className={cn(disabled && 'cursor-not-allowed opacity-50', className)}
          onClick={(event) => (disabled ? event.preventDefault() : onClick?.(event))}
        />
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{tip}</TooltipContent>
    </Tooltip>
  )
}

/** Who Next step says the card waits for. */
function waiterText(step: NextStep, agents: BoardSnapshot['agents']): string {
  if (step.waiter === 'board') return 'the board'
  if (step.waiter === 'you') return 'you'
  if (step.waiter === 'nobody') return 'nobody'
  return step.agent ? personaName(step.agent, agents) : 'an agent'
}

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

/**
 * The card's one Full report, built by the board from the card's history (task.cardReport) each time it opens, so it
 * holds every round, review, triage and the merge, and it still builds after the cleanup.
 */
function CardReportDialog({ cardKey, title, now, onClose }: { cardKey: string; title: string; now: number; onClose: () => void }) {
  const [loaded, setLoaded] = useState<{ markdown: string; builtAt: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    request('task.cardReport', { key: cardKey })
      .then((result) => live && setLoaded(result))
      .catch((failure) => live && setError(messageOf(failure)))
    return () => {
      live = false
    }
  }, [cardKey])
  const built = loaded ? Date.parse(loaded.builtAt) : Number.NaN
  return (
    <ReportDialog
      title={title}
      onClose={onClose}
      description={
        <p>
          The board built it from the card's history
          {Number.isFinite(built) && (
            <>
              {' '}
              <Time ms={built} now={now} />
            </>
          )}
          .
        </p>
      }
    >
      {error ? (
        <Failed message={error} />
      ) : loaded ? (
        <Markdown source={loaded.markdown} />
      ) : (
        <Empty>Building the report…</Empty>
      )}
    </ReportDialog>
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

/** Jev's pick: ✦ alone, with Jev's note (the probability, and why the board does not act on it) on hover. */
function JevMark({ note }: { note: string }) {
  return (
    <span role="img" className="flex shrink-0 items-center text-status-progress" aria-label={note} title={note}>
      {/* Its own colour: a Select trigger or item greys every svg that names no text- colour. */}
      <Sparkles className="size-3 text-status-progress" />
    </span>
  )
}

/**
 * Steer: an update to the task, sent to the card's running worker in its own session and recorded in the spec as a
 * Steer line. While steering does not apply, the row gives the reason and the way instead (steerRefusal).
 */
function SteerRow({ item, agents, disabled, onChanged }: { item: BoardItem; agents: BoardSnapshot['agents']; disabled: boolean; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [update, setUpdate] = useState('')
  const [sending, setSending] = useState(false)
  const refusal = steerRefusal(item)
  const worker = personaName(item.persona, agents)
  if (refusal) {
    return (
      <Row label="Steer">
        <p className="text-xs leading-snug text-muted-foreground">{refusal}</p>
      </Row>
    )
  }
  const send = async () => {
    setSending(true)
    try {
      const result = await request('task.steer', { key: item.key, update })
      // Unconfirmed: the update is recorded and may have gone, so the box closes (a second Send would record and send it
      // again) and the warning says to look at the worker's session. A refusal throws instead and keeps the box open.
      if (result.unconfirmed) toast.warning(result.message, { duration: 12_000 })
      else toast.success(result.message)
      setUpdate('')
      setOpen(false)
      onChanged()
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setSending(false)
    }
  }
  return (
    <Row label="Steer">
      {open ? (
        <div className="space-y-1.5">
          <Textarea
            aria-label={`Update for ${worker}`}
            value={update}
            autoFocus
            disabled={sending}
            onChange={(event) => setUpdate(event.target.value)}
            placeholder={`What ${worker} should change or add in this round`}
            className="min-h-20 text-xs md:text-xs"
          />
          <p className="text-[11px] leading-snug text-muted-foreground">{worker} gets it at once in its session and applies it in this round. It is recorded in the spec as a Steer line, so the review checks it too.</p>
          <div className="flex items-center gap-1.5">
            <Button size="xs" disabled={sending || disabled || !update.trim()} onClick={() => void send()}>
              {sending ? <Loader2 className="animate-spin" /> : <Send />} Send
            </Button>
            <Button variant="ghost" size="xs" disabled={sending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button variant="outline" size="xs" disabled={disabled} title={`Send ${worker} an update to its task, without stopping or restarting it`} onClick={() => setOpen(true)}>
          <MessageSquarePlus /> Steer
        </Button>
      )}
    </Row>
  )
}

/**
 * The details' header menu, apart from the flow buttons: Remove card, a destructive action behind its confirmation. A
 * Merged card shows it off, with the reason on hover; a review, consult or triage has no menu, since it goes with its card.
 */
function CardMenu({ item, onRemove }: { item: BoardItem; onRemove: () => void }) {
  if (linkOf(item)) return null
  const blocked = removalBlocked(item)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="More actions" title="More actions">
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {blocked ? (
          <Tooltip>
            <TooltipTrigger asChild>
              {/* aria-disabled rather than disabled: a disabled item gets no hover, so its tooltip could never show. */}
              <DropdownMenuItem aria-disabled="true" className="cursor-not-allowed opacity-50" onSelect={(event) => event.preventDefault()}>
                <Trash2 /> Remove card…
              </DropdownMenuItem>
            </TooltipTrigger>
            <TooltipContent side="left" className="max-w-xs">
              {blocked}
            </TooltipContent>
          </Tooltip>
        ) : (
          <DropdownMenuItem variant="destructive" onSelect={onRemove}>
            <Trash2 /> Remove card…
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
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
  jevConfigured,
  bots = [],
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
  /** Jev has a TypeSafe key (JevStatus.configured), so a card waiting on Jev's pick gets one. */
  jevConfigured: boolean
  /** The Orca bots the card can be assigned to (`bot:<name>`). */
  bots: Bot[]
  now: number
  onClose: () => void
  onOpen: (key: string) => void
  onMove: (item: BoardItem, to: Column, note?: string, verdict?: Verdict) => void
  onChanged: (nextKey?: string) => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const openSpecRef = useRef<HTMLButtonElement>(null)
  const [reviewerChoice, setReviewerChoice] = useState<string | undefined>()
  /** The review opened from the Reviewer tab; the left column shows it until Back. */
  const [openReviewKey, setOpenReviewKey] = useState<string | null>(reviewKey)
  /** The open tab lives here, so Back from an opened review returns to the Reviewer tab. */
  const [tab, setTab] = useState(reviewKey ? 'reviewer' : 'report')
  /** Once the card has a report, the brief folds to its Goal so the tabs stay in sight; this shows all of it. */
  const [fullBrief, setFullBrief] = useState(false)
  /** The card's one Full report, built from the history: open until it is closed. */
  const [reportOpen, setReportOpen] = useState(false)
  const leftRef = useRef<HTMLDivElement>(null)
  /** Go to merge was asked: scroll once the Report tab shows the Merge section (the details may still be loading). */
  const [mergeScroll, setMergeScroll] = useState(false)
  /** A Go to Cleanup press not used yet: the Cleanup group opens on it, so its lines show when scrolled to. */
  const [cleanupAsked, setCleanupAsked] = useState(false)
  // The press is used up once the Cleanup group opened for it: a later visit to the Report tab leaves the group as it is.
  const useUpCleanupAsk = useCallback(() => setCleanupAsked(false), [])
  const loaded = Boolean(detail)
  useEffect(() => {
    if (!mergeScroll) return
    const section = leftRef.current?.querySelector('[data-merge-section]')
    if (section) {
      section.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setMergeScroll(false)
    } else if (loaded) {
      setMergeScroll(false)
      toast.error('The Report tab shows no Merge section for this card.')
    }
  }, [mergeScroll, loaded, tab, openReviewKey])
  const [removing, setRemoving] = useState(false)
  if (!item) return null
  const agents = snapshot.agents
  const decision = snapshot.decisions[item.key]
  const agent = agents.find((entry) => entry.id === item.persona)
  const team = agent?.team ? snapshot.teams.find((entry) => entry.id === agent.team) : undefined
  const editable = editableBeforeStart(item)
  const links = linkedCards(item, snapshot.items, snapshot.renamed, omittedLinksOf(item, snapshot.items, snapshot.omittedDoneLinks))
  const brief = briefBody(detail?.brief ?? '')
  const card = cardWithDetail(item, detail)
  // A review from the Reviewer tab, or a consult from History: both open in the left column until Back.
  const openReview = openReviewKey ? [...(detail?.reviewTasks ?? []), ...(detail?.consultTasks ?? []), ...(detail?.triageTasks ?? [])].find((entry) => entry.key === openReviewKey) : undefined
  const branch = item.branch && item.branch !== 'new' && item.branch !== 'current' ? item.branch : null
  // Only the details of a Done card carry it, while that card still holds sessions (or, Merged, its worktree).
  const cleanup = item.column === 'Done' ? detail?.cleanup : null
  const cleanupWaiting = item.column === 'Done' ? detail?.cleanupWaiting : undefined
  const workers = agents.filter((entry) => entry.agent && entry.active)
  const fitOf = (id: string) => decision?.fits?.[id]
  const isReview = Boolean(item.reviews)
  // A review started before its task's agent was renamed names the spec by the old ID; `renamed` still reaches it.
  const reviewedSpec = item.reviews ? linkedSpecFile(item.reviews, (file) => snapshot.items.some((entry) => entry.specFile === file), snapshot.renamed) : null
  const reviewed = reviewedSpec ? snapshot.items.find((entry) => entry.specFile === reviewedSpec) : undefined
  const reviewerKey = item.reviewer?.key
  const fullReview = reviewerKey ? detail?.reviewTasks?.find((entry) => entry.key === reviewerKey) : undefined
  const reviewCard = reviewerKey ? snapshot.items.find((entry) => entry.key === reviewerKey) ?? fullReview : undefined
  const reportAvailable = item.cardReportAvailable ?? cardReportAvailable(card, reviewCard)
  const reviewers = workers.filter((entry) => entry.id !== item.persona)
  const jevReviewer = decision?.reviewer && decision.reviewer.agent !== item.persona && !jevNobodyFits(decision.reviewer) ? decision.reviewer.agent : null
  // The reviewer the board starts by itself when the work is reported, when the team's rules name a clear one.
  const autoReviewer = !isReview && item.specFile ? boardReviewerPick(item, snapshot.items, snapshot.board, agents, decision, snapshot.renamed) : null
  // The board starts a reported round's review only while it still waits for one: a running or finished review, or a
  // round reported as failed, leaves today's suggestion.
  // The board starts no review of a Done card: a Done card that never had one is not waiting for anything.
  const autoStarts = Boolean(autoReviewer) && item.column !== 'Done' && !snapshot.reviewFailed.includes(item.key) && (item.column !== 'Under Review' || needsReviewer(item))
  // The review the board starts prefills the reviewer it starts, with how it was picked; otherwise the suggestion
  // (the lead's **Reviewer:** line, else Jev, else the best fit). Either way, the review starts with whoever you pick.
  const prefilled = autoStarts ? autoReviewer : suggestedReviewerPick(item, agents, decision, snapshot.renamed)
  const prefilledBy = prefilled?.agent ?? null
  const prefilledFrom = prefilled ? suggestionFrom(prefilled.how) : null
  const canReview = !isReview && Boolean(item.specFile) && item.column === 'Under Review'
  // Jev's Noul saying nobody can review leaves the choice to you: nothing is prefilled.
  const nobodyReviews = jevNobodyFits(decision?.reviewer)
  const chosenReviewer = reviewerChoice ?? prefilledBy ?? (nobodyReviews ? undefined : reviewers[0]?.id)
  // A card left out of the board load keeps no review cards there: its details' review tasks tell its Reviewer row.
  const { hold, roundsText, doneNotReviewed, mergeHold, triage: triageNow } = cardReviewStatus({ ...item, review: card.review }, detail?.triageTasks, { ...snapshot, reviewTasks: detail?.reviewTasks })
  // The card's hand-back is written and only its worker's start is left (the snapshot's pendingSendBacks): the board retries it.
  const sendBackPending = snapshot.pendingSendBacks.includes(item.key)
  const step = nextStep({
    item, board: snapshot.board, agents, decision, renamed: snapshot.renamed, items: snapshot.items, review: reviewCard,
    reviewFailed: snapshot.reviewFailed.includes(item.key), sendBackPending,
    jevConfigured, cleanup, triage: triageNow
  })
  const waitingInNextStep = step && cleanupWaiting
  // The round's review, read once: its verdict for the Reviewer row.
  const verdict = item.reviewer?.status === 'completed' ? reviewVerdict(reviewCard?.report?.subject) : null
  // A finished review goes back to the implementer (Next step's Send back) as the note of a Changes requested round.
  // The same note the board writes when it sends a review back by itself, from the review in full (the details' copy):
  // until the details load, the button waits.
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
    reviewer.status === 'completed' ? 'no verdict' : countsAsFailed(reviewer) ? 'stopped' : reviewer.status ? 'reviewing' : 'not started'
  // The review of the current round opens inside these details (a review is never a card of its own), as soon as the details have it.
  const showReviewer = (key: string) => {
    setOpenReviewKey(key)
    setTab('reviewer')
  }
  const lockedReason = editable.ok ? null : editable.reason
  // The Merge section at the end of the Report tab: on a final card (its review approves), and on a Merged one.
  const merge = {
    shown: !isReview && (item.state === 'merged' || mergeBlocker(item, reviewCard, snapshot.board.reviewRounds) === null),
    roundsUsed: mergeHold,
    heldReviewFailure: heldReviewFailureText(hold, item, reviewCard, agents),
    // A round its worker reported as failed merges once its review approves: the section says what the worker reported.
    reportedFailed: !isReview && reportedFailed(item) ? reportedFailedText(personaName(item.persona, agents), item.taskId ? item.olderTaskIds.length + 1 : 1, item.report?.subject) : null,
    resolverName: personaName(snapshot.board.resolver ?? item.persona, agents),
    workerName: personaName(item.persona, agents),
    onSendBack: (note: string) => onMove(item, 'In Progress', note),
    // "Approve with changes" may merge, but the section says so plainly and offers Send back with the review.
    review: (() => {
      const shown = hold ? null : approveWithChanges(reviewCard, detail?.reviewTasks)
      return shown && reviewCard ? { reviewer: personaName(reviewCard.persona, agents), ...shown, note: reviewNote, noteMissing: reviewNoteMissing } : null
    })(),
    triage: triageNow,
    sendBackPending,
    left: Boolean(cleanup),
    waiting: cleanupWaiting,
    cleanupAsked,
    onCleanupAskedUsed: useUpCleanupAsk,
    onCleaned: () => onChanged()
  }
  // Go to Cleanup, on a card with a Merge section: the Report tab opens and scrolls to its Cleanup group, which holds Clean up.
  const showCleanup = () => {
    setOpenReviewKey(null)
    setTab('report')
    // The group opens to show what the cleanup did, even one the person folded.
    setCleanupAsked(true)
    // The tab and the section render, and the section reads its view, before the step is there to scroll to.
    let tries = 0
    const scroll = () => {
      const step = document.getElementById(cleanupStepId(item.key))
      if (step) step.scrollIntoView({ block: 'center', behavior: 'smooth' })
      else if (++tries < 40) window.setTimeout(scroll, 50)
    }
    window.setTimeout(scroll, 0)
  }
  // The assignee a lead's triage suggested for its follow-up, while it has none: Next step names it when it says who
  // the board gives the card to, else a caption under the Assignee row does.
  const triageSuggested = item.followUpOf && item.persona === '-' && item.proposedAssignee ? resolveAgentRef(item.proposedAssignee, agents, snapshot.renamed)?.id ?? item.proposedAssignee : null
  const triageCaption = triageSuggested && step?.suggested?.agent !== triageSuggested ? personaName(triageSuggested, agents) : null

  const run = async (
    label: string,
    call: () => Promise<{ key?: string } | unknown>,
    done: string | ((result: { key?: string; message?: string }) => string),
    /** How the message shows: a cleanup's from its result, anything else as a success (the default). */
    show: (answer: CleanupAnswer) => void = (answer) => toast.success(answer.message)
  ) => {
    setBusy(label)
    try {
      const result = (await call()) as { key?: string; message?: string; notStopped?: string[] }
      show({ ...result, message: typeof done === 'string' ? done : done(result) })
      onChanged(result?.key)
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  // Stop ends the runs the cleanup waits for; with none left (the cleanup is about to run) there is nothing to stop.
  const stopCleanup = cleanupWaiting && cleanupWaiting.runs.length > 0 && (
    <CleanupStop
      runs={cleanupWaiting.runs}
      size="sm"
      disabled={busy !== null}
      stopping={busy === 'stop-cleanup'}
      onStop={() => run('stop-cleanup', () => request('task.cleanup', { key: item.key, stop: true }), (result) => result.message ?? 'Clean up ran.', toastCleanupAnswer)}
    />
  )

  const hasReport = Boolean(item.report || card.rounds?.some((round) => round.report))
  // The Goal stands for the brief once there is a report; a brief without one shows its first paragraph.
  const goalSection = briefSection(brief, 'Goal')
  const goal = goalSection ? `## Goal\n\n${goalSection}` : brief.split(/\n\s*\n/)[0]?.trim() || ''
  const foldBrief = hasReport && !fullBrief && Boolean(goal) && goal !== brief.trim()

  const worker = personaName(item.persona, agents)
  const reviewerName = item.reviewer ? personaName(item.reviewer.persona, agents) : null
  const reviewRound = item.reviewer?.round ?? (item.taskId ? item.olderTaskIds.length + 1 : 1)

  /** Opens the Report tab and brings its Merge section (Approve & merge) into view. */
  const goToMerge = () => {
    setOpenReviewKey(null)
    setTab('report')
    setMergeScroll(true)
  }

  const startReview = () => run('review', () => request('task.review', { key: item.key, reviewer: chosenReviewer }), (result) => result.message ?? 'Review started.')

  // Jev's reviewer pick in words, for its ✦ mark's tooltip.
  const jevReviewerNote = decision?.reviewer ? jevNote(decision.reviewer, 'reviewer', jevActsAlone(snapshot.board, 'reviewer')) : ''

  /** The reviewer picker and Review, joined. Jev's pick carries ✦, its note on hover; the suggestion says where it comes from. */
  const reviewerGroup = (primary: boolean) => {
    if (reviewers.length === 0) return <p className="text-xs text-muted-foreground">No other active agent can review it.</p>
    const jevMark = (id: string) => (id === jevReviewer && decision?.reviewer ? <JevMark note={jevReviewerNote} /> : null)
    const chosenName = chosenReviewer ? personaName(chosenReviewer, agents) : null
    const pickerTip = [
      prefilledBy ? `${autoStarts ? 'The board starts' : 'Suggested'}: ${personaName(prefilledBy, agents)} (${prefilledFrom})` : nobodyReviews && decision?.reviewer ? `${jevWhyNot(decision.reviewer, 'reviewer')}: pick who should review it` : 'Pick who reviews it',
      // The closed picker's ✦ takes no hover of its own (Radix's SelectValue ignores the pointer): its note is here,
      // unless the suggestion already is Jev's and says it.
      jevReviewer && (jevReviewer !== prefilledBy || prefilled?.how.by !== 'jev') ? jevReviewerNote : ''
    ]
      .filter(Boolean)
      .join('. ')
    return (
      <ButtonGroup className="w-full min-w-0">
        <Select value={chosenReviewer} onValueChange={setReviewerChoice} disabled={busy !== null}>
          <Tooltip>
            <TooltipTrigger asChild>
              {/* h-7!, the Review button's height: the trigger's own data-[size=sm]:h-8 outranks a plain h-7 and comes after it in the CSS. */}
              <SelectTrigger size="sm" className="h-7! min-w-0 flex-1 text-xs" aria-label="Reviewer">
                <SelectValue placeholder="Reviewer">
                  {chosenReviewer && (
                    <span className="flex min-w-0 items-center gap-1.5">
                      <AgentAvatar persona={chosenReviewer} agents={agents} className="size-4 text-[9px]" />
                      <span className="truncate">{chosenName}</span>
                      {jevMark(chosenReviewer)}
                    </span>
                  )}
                </SelectValue>
              </SelectTrigger>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">{pickerTip}</TooltipContent>
          </Tooltip>
          <SelectContent>
            {reviewers.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                <AgentAvatar persona={entry.id} agents={agents} className="size-4 text-[9px]" /> {entry.name}
                {jevMark(entry.id)}
                {entry.id === prefilledBy && prefilled?.how.by !== 'jev' && <span className="text-muted-foreground">· {prefilledFrom}</span>}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <TipButton
          variant={primary ? 'default' : 'outline'}
          size="sm"
          className="h-7 text-xs"
          tip={`Start ${chosenName ?? 'the chosen agent'}'s review of round ${reviewRound}${item.reviewer ? ': the review spec it already has, else a new one' : ''}`}
          disabled={busy !== null || !chosenReviewer}
          onClick={startReview}>
          {busy === 'review' ? <Loader2 className="animate-spin" /> : <Eye />}
          Review
        </TipButton>
      </ButtonGroup>
    )
  }

  /** One of Next step's actions; the case's expected one is filled, its alternatives are outlined. */
  const actionButton = (action: NextAction, primary: boolean) => {
    const variant = primary ? 'default' : 'outline'
    const common = { size: 'sm' as const, className: 'h-7 text-xs', variant: variant as 'default' | 'outline' }
    switch (action.kind) {
      case 'start':
        return (
          <TipButton key="start" {...common} tip={item.persona === '-' ? 'Pick who does it, then start them in Orca on this spec' : `Start ${worker} in Orca on this spec`} onClick={() => onMove(item, 'In Progress')}>
            <Play /> Start
          </TipButton>
        )
      case 'unqueue':
        return (
          <TipButton
            key="unqueue"
            {...common}
            disabled={busy !== null}
            tip="You queued it in Start next…: take it out, and it waits for your Start again"
            onClick={() => run('unqueue', () => request('task.unqueue', { key: item.key }), (result) => result.message ?? 'Taken out of the queue.')}>
            {busy === 'unqueue' ? <Loader2 className="animate-spin" /> : <ListX />} Take out of the queue
          </TipButton>
        )
      case 'retry':
        return (
          <TipButton
            key="retry"
            {...common}
            disabled={busy !== null}
            tip={action.stop ? `Stops ${item.attention?.agent}'s dispatch, then starts ${item.attention?.agent} again on the same task, spec and branch` : `Starts ${item.attention?.agent} again on the same task, spec and branch`}
            onClick={() => run('retry', () => request('task.retry', { key: item.key }), (result) => result.message ?? 'Started again.')}>
            {busy === 'retry' ? <Loader2 className="animate-spin" /> : <RotateCcw />} Retry
          </TipButton>
        )
      case 'send-back':
        // A held rework has reworked the last review already, and a round reported as failed has no review yet: Send back asks for your note.
        if (hold || step?.case === 'reported-failed') {
          return (
            <TipButton key="send-back" {...common} disabled={busy !== null} tip={`Send the card back to ${worker} with a note`} onClick={() => onMove(item, 'In Progress')}>
              <Undo2 /> Send back
            </TipButton>
          )
        }
        return (
          <TipButton
            key="send-back"
            {...common}
            disabled={busy !== null || !reviewNote}
            tip={reviewNoteMissing ?? `Send back to ${worker} with ${reviewerName ?? 'the reviewer'}'s review of round ${reviewRound}`}
            onClick={() => reviewNote && onMove(item, 'In Progress', reviewNote)}>
            <Undo2 /> Send back
          </TipButton>
        )
      case 'done':
        return (
          <DropdownMenu key="done">
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <Button {...common} disabled={busy !== null}>
                    <CheckCircle2 /> Done <ChevronDown />
                  </Button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs">Decide it is Done: {action.options.map((option) => VERDICT_TITLE[option]).join(', ')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end">
              {action.options.map((option) => (
                <DropdownMenuItem key={option} onSelect={() => onMove(item, 'Done', undefined, option)}>
                  {VERDICT_TITLE[option]}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )
      case 'merge':
        return (
          <TipButton key="merge" {...common} tip="Open the Report tab at its Merge section: Approve & merge, or View changes" onClick={goToMerge}>
            <GitMerge /> Go to merge
          </TipButton>
        )
      case 'open-review':
        return (
          <TipButton key="open-review" {...common} tip={`Open ${reviewerName ?? 'the reviewer'}'s review of round ${reviewRound}`} onClick={() => item.reviewer && showReviewer(item.reviewer.key)}>
            <Eye /> Open review
          </TipButton>
        )
      case 'cleanup':
        return (
          <TipButton
            key="cleanup"
            {...common}
            disabled={busy !== null}
            tip={item.state === 'merged' ? 'Closes the open sessions; removes the worktree and its branch once the branch has landed' : 'Closes the open sessions'}
            onClick={() => run('cleanup', () => request('task.cleanup', { key: item.key }), (result) => result.message ?? 'Cleaned up.')}>
            {busy === 'cleanup' ? <Loader2 className="animate-spin" /> : <Trash2 />} Clean up
          </TipButton>
        )
      case 'go-to-cleanup':
        return (
          <TipButton key="go-to-cleanup" {...common} tip="Open the Report tab at the Merge section's Cleanup group, which has Clean up" onClick={showCleanup}>
            Go to Cleanup <ChevronRight />
          </TipButton>
        )
      case 'review':
        return null
    }
  }

  const waited = links.blockedBy.filter((link) => link.waited)
  const reviewStep = Boolean(step?.actions.some((action) => action.kind === 'review'))
  const otherActions = step?.actions.filter((action) => action.kind !== 'review') ?? []
  const reviewerPickerHere = canReview && !reviewStep
  const fitGroups = fitsByLevel(decision)
  const time = roundTime(item, now)

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        // Open spec takes the opening focus: a focused button of Next step would pop its tooltip.
        onOpenAutoFocus={(event) => {
          if (!openSpecRef.current) return
          event.preventDefault()
          openSpecRef.current.focus()
        }}
        className="flex h-[min(880px,92vh)] w-[min(1280px,96vw)] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none">
        <DialogDescription className="sr-only">Card details</DialogDescription>
        <header className="flex items-center gap-2.5 border-b px-4 py-3">
          <StatusIcon column={item.column} className="size-4" />
          <div className="flex max-w-[50%] min-w-0 items-center gap-0.5">
            {/* The badge is a flex box, whose own text takes no ellipsis: the ID sits in a span that truncates. */}
            <Badge variant="outline" className="max-w-full min-w-0 shrink justify-start rounded-md font-mono text-[11px] font-normal text-muted-foreground" title={identOf(item)}>
              <span className="min-w-0 truncate">{identOf(item)}</span>
            </Badge>
            <CopyButton text={identOf(item)} label="Copy card ID" />
          </div>
          <span className="flex-1" />
          {item.specFile && (
            <Button ref={openSpecRef} variant="outline" size="sm" onClick={() => request('board.openSpec', { specFile: item.specFile as string }).catch((error) => toast.error(messageOf(error)))}>
              <ExternalLink /> Open spec
            </Button>
          )}
          <CardMenu item={item} onRemove={() => setRemoving(true)} />
          <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
            ✕
          </Button>
        </header>
        <RemoveDialog
          item={item}
          items={snapshot.items}
          open={removing}
          onOpenChange={setRemoving}
          onRemoved={() => {
            setRemoving(false)
            onClose()
            onChanged()
          }}
        />
        <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(0,1fr)_360px]">
          <div ref={leftRef} className="min-h-0 overflow-y-auto px-6 pt-5 pb-8">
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
                  <>
                    <Markdown source={foldBrief ? goal : brief} />
                    {hasReport && goal && goal !== brief.trim() && (
                      <button type="button" className="mt-2 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground" aria-expanded={!foldBrief} onClick={() => setFullBrief(!fullBrief)}>
                        <ChevronRight className={cn('size-3.5 transition-transform', !foldBrief && 'rotate-90')} />
                        {foldBrief ? 'Show the full brief' : 'Show only the goal'}
                      </button>
                    )}
                  </>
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
            {step && (
              <section aria-label="Next step" className="mb-3 space-y-2 rounded-md border bg-background px-3 py-2.5">
                <p className="text-xs text-muted-foreground">
                  Next step{!waitingInNextStep && <> · waits for <span className={cn('font-medium', step.waiter === 'you' ? 'text-foreground' : 'text-muted-foreground')}>{waiterText(step, agents)}</span></>}
                </p>
                <p className={cn('text-[13px] leading-snug [overflow-wrap:anywhere]', step.case === 'needs-you' && 'text-destructive')}>
                  {waitingInNextStep?.message ?? step.text}
                  {step.case === 'working' && (step.since != null ? <> (since <Time ms={step.since} now={now} />).</> : '.')}
                </p>
                {step.case === 'waits-for-tasks' && waited.length > 0 && (
                  <div className="space-y-1">
                    {waited.map((link) => (
                      <LinkCard key={link.item.key} item={link.item} onOpen={onOpen} />
                    ))}
                  </div>
                )}
                {reviewStep && reviewerGroup(step.waiter === 'you')}
                {/* The step's other actions and Full report share one row; the reviewer picker keeps its own, full width. */}
                {(otherActions.length > 0 || reportAvailable || stopCleanup) && (
                  <div className="flex flex-wrap items-center gap-2">
                    {otherActions.length > 0 && <ButtonGroup>{otherActions.map((action, index) => actionButton(action, !reviewStep && index === 0))}</ButtonGroup>}
                    {stopCleanup}
                    {reportAvailable && (
                      <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setReportOpen(true)}>
                        <FileText /> Full report
                      </Button>
                    )}
                  </div>
                )}
              </section>
            )}
            <div className="space-y-1">
              {item.attention?.kind === 'paused' && (
                <Row label="Paused">
                  <div className="space-y-1">
                    <p className="text-xs leading-snug text-muted-foreground">
                      {item.attention.reason === 'limit'
                        ? item.attention.resets
                          ? withSentenceStop(`${item.attention.text} The board tells ${item.attention.agent} to continue a minute after it resets ${item.attention.resets}`)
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
              {/* A card with no Next step of its own (a review shown as a card, an inline task) keeps these rows. */}
              {!step && item.attention && markNeedsYou(item.attention) && (
                <Row label="Needs you">
                  <div className="space-y-1">
                    <p className="text-xs leading-snug text-destructive">{item.attention.kind === 'escalation' ? `${item.attention.agent}: ${item.attention.text}` : item.attention.text}</p>
                    {item.attention.kind !== 'escalation' && <ButtonGroup>{actionButton({ kind: 'retry', stop: item.attention.kind === 'silent' }, false)}</ButtonGroup>}
                  </div>
                </Row>
              )}
              {!step && cleanup && (cleanup.sessions > 0 || cleanup.worktree || cleanup.branch) && (
                <Row label="Left over">
                  <div className="space-y-1">
                    <span className="block truncate text-xs text-muted-foreground" title={cleanupText(cleanup)}>{cleanupText(cleanup)}</span>
                    <div className="flex flex-wrap items-center gap-2">
                      {actionButton({ kind: cleanup.inMergeSection ? 'go-to-cleanup' : 'cleanup' }, false)}
                    </div>
                  </div>
                </Row>
              )}
              {!isReview && isTaskCard(item) && <SteerRow key={item.key} item={item} agents={agents} disabled={busy !== null} onChanged={() => onChanged()} />}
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
                      {bots.length > 0 && <SelectSeparator />}
                      {bots.map((bot) => (
                        <SelectItem key={bot.id} value={`bot:${bot.name}`}>
                          <AgentAvatar persona={`bot:${bot.name}`} agents={agents} className="size-4 text-[9px]" /> {bot.name}
                          <span className="text-muted-foreground">· bot</span>
                        </SelectItem>
                      ))}
                      {item.persona.startsWith('bot:') && !bots.some((bot) => `bot:${bot.name}` === item.persona) && (
                        <SelectItem key={item.persona} value={item.persona}>
                          <AgentAvatar persona={item.persona} agents={agents} className="size-4 text-[9px]" /> {personaName(item.persona, agents)}
                        </SelectItem>
                      )}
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
              {triageCaption && (
                <p className="truncate pl-[96px] text-[11px] text-muted-foreground" title={`Suggested by the triage: ${triageCaption}`}>
                  Suggested by the triage: {triageCaption}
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
                    {/* The picker first and the review's status as its caption, as in the Assignee row. Next step holds the picker when starting a review is the step; here it stays for another reviewer. */}
                    {reviewerPickerHere && reviewerGroup(false)}
                    {item.reviewer ? (
                      <button
                        type="button"
                        // text-left: a button centres its text, which would centre a short name inside its min-w-12 box.
                        className="flex max-w-full min-w-0 items-center gap-1.5 text-left text-xs hover:underline"
                        title={`Open ${reviewerName}'s review of round ${item.reviewer.round}`}
                        onClick={() => showReviewer(item.reviewer?.key as string)}>
                        <AgentAvatar persona={item.reviewer.persona} agents={agents} className="size-4 text-[9px]" />
                        <span className="min-w-12 truncate">{reviewerName}</span>
                        {verdict ? <VerdictBadge verdict={verdict} short /> : <span className="shrink-0 text-muted-foreground">· {reviewerState(item.reviewer)}</span>}
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">R{item.reviewer.round}</span>
                      </button>
                    ) : doneNotReviewed ? (
                      // The board starts no review of a Done card, so its row names no reviewer and no review still to come.
                      <span className="text-xs text-muted-foreground">{doneNotReviewed}</span>
                    ) : prefilled ? (
                      // Before a review: the prefilled reviewer, where it comes from, and whether the board starts it by itself.
                      (() => {
                        const shown = prefilled
                        const from = suggestionFrom(shown.how)
                        // Jev's suggestion is its ✦ mark, with Jev's note on hover; another keeps its words.
                        const byJev = shown.how.by === 'jev'
                        const when = autoStarts ? 'the board starts them' : item.column === 'Under Review' ? 'waits for you' : 'the board asks you'
                        const full = `${personaName(shown.agent, agents)}: ${from}; ${autoStarts ? 'the board starts them by itself' : 'the board waits for you to start a review'}${item.column === 'Under Review' ? '' : ' when the work is reported'}`
                        return (
                          <span className="block min-w-0 text-xs" title={full}>
                            <span className="flex min-w-0 items-center gap-1.5">
                              <AgentAvatar persona={shown.agent} agents={agents} className="size-4 text-[9px]" />
                              <span className="min-w-12 truncate">{personaName(shown.agent, agents)}</span>
                              {byJev && <JevMark note={decision?.reviewer?.agent === shown.agent ? jevReviewerNote : from} />}
                              <span className={cn('shrink-0', autoStarts ? 'text-muted-foreground' : 'text-foreground')}>· {when}</span>
                            </span>
                            {/* Where the suggestion comes from: on its own line unless the picker is in the row (its list and tooltip say it); Jev's is its mark. */}
                            {!canReview && !byJev && <span className="mt-0.5 block truncate pl-[22px] text-muted-foreground">{from}</span>}
                          </span>
                        )
                      })()
                    ) : decision?.reviewer && jevNobodyFits(decision.reviewer) ? (
                      <span className="text-xs text-muted-foreground">{jevWhyNot(decision.reviewer, 'reviewer')}: the board asks you when the work is reported</span>
                    ) : (
                      <span className="text-xs text-muted-foreground">{snapshot.board.reviews === 'auto' ? 'Starts when the work is reported, or the board asks you' : 'The board asks you when the work is reported'}</span>
                    )}
                    {/* The review rounds the card used, and the lead's send-back, which used none. */}
                    {roundsText.map((line) => (
                      <p key={line} className="text-xs leading-snug text-muted-foreground">
                        {line}
                      </p>
                    ))}
                    {hold && <p className="text-xs leading-snug text-status-review">{roundsHoldText(hold)}</p>}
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
            </div>

            <LinkedWorkTasks
              links={links}
              agents={agents}
              items={snapshot.items}
              detail={detail}
              onOpen={onOpen}
              onHistory={() => {
                setOpenReviewKey(null)
                setTab('history')
              }}
              onChanged={() => onChanged()}
            />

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
                  {decision ? (
                    <span className="text-xs text-muted-foreground" title={`${fullTime.format(decision.assessedAt)} · Jev ${decision.model}`}>
                      Assessed {relativeTime(decision.assessedAt, now)}
                    </span>
                  ) : (
                    <span className="text-xs text-muted-foreground">Not assessed</span>
                  )}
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
                        <JevMark note={jevNote(decision.suggested, 'assignee', jevActsAlone(snapshot.board, 'assignee'))} />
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
              {fitGroups.length > 0 && (
                <Row label="Agent fit">
                  {/* One line per level, Strong to Poor: the level's pill, then its agents, best first. */}
                  <ul className="space-y-1">
                    {fitGroups.map((group) => (
                      <li key={group.level} className="flex items-start gap-1.5 text-xs">
                        <FitPill level={group.level} short />
                        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                          {group.fits.map((fit) => {
                            const name = personaName(fit.agent, agents)
                            return (
                              <span key={fit.agent} className="flex h-5 max-w-full min-w-0 items-center gap-1" title={`${name}: ${fit.level}, confidence ${fit.confidence.toFixed(2)}`}>
                                <AgentAvatar persona={fit.agent} agents={agents} className="size-4 text-[9px]" />
                                <span className="truncate">{name}</span>
                              </span>
                            )
                          })}
                        </span>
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
              {time && (
                <Row label={time.label}>
                  <span className="block truncate text-xs" title={`Started ${fullTime.format(time.started)}${time.finished !== null ? `\nFinished ${fullTime.format(time.finished)}` : ''}`}>
                    {time.text}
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
            </More>
          </aside>
        </div>
      </DialogContent>
      {reportOpen && <CardReportDialog cardKey={item.key} title={item.title} now={now} onClose={() => setReportOpen(false)} />}
    </Dialog>
  )
}
