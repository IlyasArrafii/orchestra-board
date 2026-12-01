// The tabs under a card's description: Report (every round of work), Reviewer (every review round) and
// History (every step). Agent-written text renders through Markdown, as text only.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, ExternalLink, FileDiff, FileText, Loader2, Play } from 'lucide-react'
import { toast } from 'sonner'
import type { Agent, BoardItem, RoundCommit, SavedReportInfo, TaskRound } from '@protocol'
import {
  VERDICT_LABEL,
  briefBody,
  countsAsFailed,
  formatDuration,
  isTaskCard,
  latestReportOf,
  linkOf,
  historySteps,
  parseUtc,
  personaName,
  relativeTime,
  shortLabel,
  reviewVerdict,
  roundLaunchLabel,
  roundStatus,
  roundsOf,
  waitsForStart,
  type ReviewVerdict,
  type StepTone,
  triageTaskRows,
  triageRowText
} from '@shared/model'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { messageOf, request } from '@/lib/orca'
import { cn } from '@/lib/utils'
import { DiffDialog } from './diff-view'
import { MergeSection, type MergeProps } from './merge-section'
import { AgentAvatar } from './icons'
import { CopyButton } from './copy-button'
import { Markdown } from './markdown'

export const fullTime = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })
/** A date-only review line names a UTC day, so it shows as that day. */
const dayOnly = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

const STEP_DOT: Record<StepTone, string> = {
  backlog: 'bg-status-backlog',
  progress: 'bg-status-progress',
  review: 'bg-status-review',
  done: 'bg-status-done',
  danger: 'bg-destructive',
  note: 'border-2 border-muted-foreground bg-transparent'
}

const VERDICT_CLASS: Record<ReviewVerdict, string> = {
  approve: 'border-status-done/40 text-status-done',
  'approve-with-changes': 'border-status-review/40 text-status-review',
  'request-changes': 'border-destructive/40 text-destructive'
}

const STATUS_CLASS: Record<string, string> = {
  succeeded: 'text-status-done',
  failed: 'text-destructive',
  working: 'text-status-progress'
}

/** "44m ago", with the local date and time on hover. */
export function Time({ ms, now, className }: { ms: number; now: number; className?: string }) {
  return (
    <time dateTime={new Date(ms).toISOString()} title={fullTime.format(ms)} className={className}>
      {relativeTime(ms, now)}
    </time>
  )
}

function DateOnly({ date }: { date: string }) {
  const ms = Date.parse(`${date}T00:00:00Z`)
  return (
    <time dateTime={date} title="Only the date was written for this step">
      {Number.isNaN(ms) ? date : dayOnly.format(ms)}
    </time>
  )
}

/**
 * Shows the first `lines` lines of its content. A longer content gets Show more (`toggle: 'button'`) or opens
 * when clicked (`'click'`). Heights are in em of this block, so its font size sets the line height.
 */
function Clamp({ lines, toggle = 'button', className, children }: { lines: number; toggle?: 'button' | 'click'; className?: string; children: ReactNode }) {
  const outer = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [long, setLong] = useState(false)
  useLayoutEffect(() => {
    const box = outer.current
    const content = inner.current
    if (!box || !content) return
    const measure = () => setLong(content.offsetHeight > parseFloat(getComputedStyle(box).fontSize) * lines * 1.625 + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(content)
    return () => observer.disconnect()
  }, [lines])
  const clamped = long && !open
  const flip = () => setOpen((value) => !value)
  // The block itself is the toggle. It holds markdown (lists, paragraphs), which a <button> may not contain,
  // so it takes the button role, focus and Enter or Space instead.
  const clickable = long && toggle === 'click'
  return (
    <div className={className}>
      <div
        ref={outer}
        className={cn(
          'overflow-hidden leading-relaxed',
          clamped && '[mask-image:linear-gradient(#000_55%,transparent)]',
          clickable && 'cursor-pointer rounded-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'
        )}
        style={{ maxHeight: clamped ? `${lines * 1.625}em` : undefined }}
        role={clickable ? 'button' : undefined}
        tabIndex={clickable ? 0 : undefined}
        aria-expanded={clickable ? open : undefined}
        onClick={clickable ? flip : undefined}
        onKeyDown={
          clickable
            ? (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                flip()
              }
            : undefined
        }
        title={clickable ? (open ? 'Click to collapse' : 'Click to read all') : undefined}
      >
        <div ref={inner}>{children}</div>
      </div>
      {long && toggle === 'button' && (
        <Button variant="link" size="sm" className="h-auto px-0 text-muted-foreground" onClick={flip}>
          {open ? 'Show less' : 'Show more'}
        </Button>
      )}
    </div>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>
}

/** The details could not load (board.item failed, for example with an answer too large for Orca). */
export function Failed({ message }: { message: string }) {
  return (
    <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
      {message}
    </p>
  )
}

type FileTotal = { path: string; added: number | null; removed: number | null }

/** The files a round's commits changed, with their lines added and removed summed over the commits. */
function fileTotals(commits: RoundCommit[]): FileTotal[] {
  const totals = new Map<string, FileTotal>()
  for (const commit of [...commits].reverse()) {
    for (const file of commit.files) {
      const total = totals.get(file.path) ?? { path: file.path, added: 0, removed: 0 }
      total.added = total.added === null || file.added === null ? null : total.added + file.added
      total.removed = total.removed === null || file.removed === null ? null : total.removed + file.removed
      totals.set(file.path, total)
    }
  }
  return [...totals.values()]
}

function LineCounts({ added, removed }: { added: number | null; removed: number | null }) {
  if (added === null || removed === null) return <span className="shrink-0 text-muted-foreground">binary</span>
  return (
    <span className="shrink-0 font-mono text-[11px] tabular-nums">
      <span className="text-status-done">+{added}</span> <span className="text-destructive">−{removed}</span>
    </span>
  )
}

function Label({ children }: { children: ReactNode }) {
  return <p className="mb-1 text-xs font-medium text-muted-foreground">{children}</p>
}

/** The round's commits on the task branch and the files they changed; else the files its report lists. */
function RoundChanges({ round, finished }: { round: TaskRound; finished: boolean }) {
  const commits = round.commits ?? []
  if (commits.length) {
    const files = fileTotals(commits)
    const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0)
    const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0)
    return (
      <div className="space-y-3">
        <div>
          <Label>
            {commits.length} {commits.length === 1 ? 'commit' : 'commits'}
          </Label>
          <ul className="space-y-0.5">
            {commits.map((commit) => (
              <li key={commit.hash} className="flex min-w-0 items-baseline gap-2 text-xs">
                <code className="shrink-0 font-mono text-[11px] text-muted-foreground" title={`${commit.hash}\n${fullTime.format(Date.parse(commit.committedAt))}`}>
                  {commit.hash.slice(0, 7)}
                </code>
                <span className="min-w-0 truncate" title={commit.subject}>
                  {commit.subject}
                </span>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <Label>
            {files.length} {files.length === 1 ? 'file' : 'files'} changed · <LineCounts added={added} removed={removed} />
          </Label>
          <ul className="space-y-0.5">
            {files.map((file) => (
              <li key={file.path} className="flex min-w-0 items-baseline gap-2 text-xs">
                <code className="block min-w-0 flex-1 truncate font-mono text-[11px]" title={file.path}>
                  {file.path}
                </code>
                <LineCounts added={file.added} removed={file.removed} />
              </li>
            ))}
          </ul>
        </div>
      </div>
    )
  }
  const listed = round.report?.filesModified ?? []
  if (!listed.length) return finished ? <p className="text-xs text-muted-foreground">No commits on the task branch and no changed files in the report.</p> : null
  return (
    <div>
      <Label>
        {listed.length} {listed.length === 1 ? 'file' : 'files'} changed, as the report lists them
      </Label>
      <ul className="space-y-0.5">
        {listed.map((file) => (
          <li key={file} className="min-w-0 text-xs">
            <code className="block truncate font-mono text-[11px]" title={file}>
              {file}
            </code>
          </li>
        ))}
      </ul>
    </div>
  )
}

type LoadedReport = { text: string | null; info: SavedReportInfo } | { error: string }

export function ReportDialog({ title, description, children, onClose }: {
  title: string
  description: ReactNode
  children: ReactNode
  onClose: () => void
}) {
  return (
    <Dialog open onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="flex max-h-[90vh] w-[min(900px,96vw)] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none">
        <header className="border-b px-4 py-3 pr-12">
          <DialogTitle className="text-[15px] leading-snug">Full report · {title}</DialogTitle>
          <DialogDescription asChild>
            <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">{description}</div>
          </DialogDescription>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[13px]">{children}</div>
      </DialogContent>
    </Dialog>
  )
}

/** The full report the card's history keeps for one task, read when it opens (task.fullReport). */
function FullReportDialog({ cardKey, round, now, onClose }: { cardKey: string; round: TaskRound; now: number; onClose: () => void }) {
  const [loaded, setLoaded] = useState<LoadedReport | null>(null)
  useEffect(() => {
    let live = true
    request('task.fullReport', { key: cardKey, taskId: round.taskId })
      .then((result) => live && setLoaded(result))
      .catch((error) => live && setLoaded({ error: messageOf(error) }))
    return () => {
      live = false
    }
  }, [cardKey, round.taskId])
  const info = loaded && 'info' in loaded ? loaded.info : round.fullReport
  const saved = info ? parseUtc(info.savedAt) : null
  let content: ReactNode
  if (!loaded) content = <Empty>Reading the saved report…</Empty>
  else if ('error' in loaded) content = <Failed message={loaded.error} />
  else if (loaded.text === null) content = <Empty>{missingNote(loaded.info)}</Empty>
  else content = <Markdown source={loaded.text} />
  return (
    <ReportDialog
      title={`round ${round.round}`}
      onClose={onClose}
      description={
        <>
          <p>
            The copy the board kept in the card's history
            {saved !== null && (
              <>
                {' '}
                <Time ms={saved} now={now} />
              </>
            )}
            {info?.cut ? ', cut at the size the board keeps.' : '.'}
          </p>
          {info && (
            <p className="truncate font-mono text-[11px]" title={info.path}>
              {info.path}
            </p>
          )}
        </>
      }
    >
      {content}
    </ReportDialog>
  )
}

/** Why the board kept no text of a report file: its path was relative with no worktree to read it in, or it was gone. */
const missingNote = (info: SavedReportInfo) =>
  info.relative ? 'The report path was not absolute, and the task had no worktree to read it in.' : 'The report file was gone when the agent reported.'

/** Full report for a task whose agent named a report file; a note when the board could not read the file. */
function FullReport({ cardKey, round, now }: { cardKey: string; round: TaskRound; now: number }) {
  const [open, setOpen] = useState(false)
  const info = round.fullReport
  if (!info) return null
  if (info.missing) {
    return (
      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]" title={info.path}>
        {missingNote(info)}
      </p>
    )
  }
  return (
    <>
      <Button variant="outline" size="xs" onClick={() => setOpen(true)}>
        <FileText /> Full report
      </Button>
      {open && <FullReportDialog cardKey={cardKey} round={round} now={now} onClose={() => setOpen(false)} />}
    </>
  )
}

function RoundBlock({
  cardKey,
  round,
  persona,
  agents,
  now,
  loaded,
  changes,
  onViewChanges,
  merge
}: {
  /** The card (or review) the round belongs to, for Full report. */
  cardKey: string
  round: TaskRound
  persona: string
  agents: Agent[]
  now: number
  loaded: boolean
  changes: boolean
  /** The latest round of a card with its own branch and commits: View changes, under its files. */
  onViewChanges?: () => void
  /** The latest round of a final or Merged card: the Merge section under its files, which holds View changes. */
  merge?: ReactNode
}) {
  const started = parseUtc(round.createdAt)
  const finished = parseUtc(round.completedAt)
  const status = roundStatus(round)
  const who = round.persona ?? persona
  const launch = roundLaunchLabel(round)
  const report = round.report
  return (
    <section className="rounded-md border">
      <header className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 border-b px-3 py-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">Round {round.round}</span>
        <span aria-hidden="true">·</span>
        <AgentAvatar persona={who} agents={agents} className="size-4 text-[9px]" />
        <span className="text-foreground">{personaName(who, agents)}</span>
        {launch && (
          <>
            <span aria-hidden="true">·</span>
            <span className="font-mono text-[11px]" title="The model and effort this round ran with">
              {launch}
            </span>
          </>
        )}
        <span aria-hidden="true">·</span>
        <span className={STATUS_CLASS[status]}>{status}</span>
        {finished !== null ? (
          <>
            <span aria-hidden="true">·</span>
            <span>
              finished <Time ms={finished} now={now} />
            </span>
            {started !== null && (
              <>
                <span aria-hidden="true">·</span>
                <span>took {formatDuration(finished - started)}</span>
              </>
            )}
          </>
        ) : (
          started !== null && (
            <>
              <span aria-hidden="true">·</span>
              <span>
                started <Time ms={started} now={now} />
              </span>
            </>
          )
        )}
      </header>
      <div className="space-y-3 px-3 py-3">
        {report?.subject && <p className="text-[13px] font-semibold [overflow-wrap:anywhere]">{report.subject}</p>}
        {report?.body ? (
          <Clamp lines={8} className="text-[13px]">
            <Markdown source={report.body} />
          </Clamp>
        ) : !loaded && finished !== null ? (
          <Empty>Loading…</Empty>
        ) : (
          !report && <Empty>{finished !== null ? 'No report.' : 'No report yet.'}</Empty>
        )}
        {loaded && changes && <RoundChanges round={round} finished={finished !== null} />}
        {loaded && (round.fullReport || (!merge && onViewChanges)) && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <FullReport cardKey={cardKey} round={round} now={now} />
            {!merge && onViewChanges && (
              <Button variant="outline" size="xs" onClick={onViewChanges}>
                <FileDiff /> View changes
              </Button>
            )}
          </div>
        )}
        {loaded && merge}
      </div>
    </section>
  )
}

/** Every round of the work, the latest first, each with its report, commits and changed files (a review changes none). */
export function ReportTab({ card, loaded, error, agents, now, merge }: { card: BoardItem; loaded: boolean; error?: string | null; agents: Agent[]; now: number; merge?: MergeProps }) {
  const [viewing, setViewing] = useState(false)
  const rounds = [...roundsOf(card)].reverse()
  if (error) return <Failed message={error} />
  if (!rounds.length) return <Empty>Not started yet. Each round of work shows here once an agent starts it.</Empty>
  // A task card with a branch of its own and at least one commit on it (also one the board saved before deleting the branch).
  const ownBranch = Boolean(isTaskCard(card) && card.branch && card.branch !== 'new' && card.branch !== 'current')
  const diffable = ownBranch && rounds.some((round) => (round.commits ?? []).length > 0)
  // A task card's rounds list their commits and files (a review, a consult or a triage changes none).
  const changes = !linkOf(card)
  return (
    <div className="space-y-3">
      {rounds.map((round, index) => (
        <RoundBlock
          key={round.taskId}
          cardKey={card.key}
          round={round}
          persona={card.persona}
          agents={agents}
          now={now}
          loaded={loaded}
          changes={changes}
          onViewChanges={diffable && index === 0 ? () => setViewing(true) : undefined}
          merge={
            index === 0 && merge?.shown ? (
              // Next step's Go to merge scrolls here.
              <div data-merge-section>
                <MergeSection
                  card={card}
                  now={now}
                  merge={merge}
                  // The round block above lists this round's commits: the merged section does not say them again.
                  commitsListed={Boolean(loaded && changes && round.commits?.length)}
                  onViewChanges={diffable ? () => setViewing(true) : undefined}
                />
              </div>
            ) : undefined
          }
        />
      ))}
      {viewing && <DiffDialog card={card} now={now} onClose={() => setViewing(false)} />}
    </div>
  )
}

/** The verdict's short form, for a narrow row (the details' Reviewer row); the full verdict is its title. */
const VERDICT_SHORT: Record<ReviewVerdict, string> = { approve: 'Approve', 'approve-with-changes': 'With changes', 'request-changes': 'Changes' }

export function VerdictBadge({ verdict, short = false }: { verdict: ReviewVerdict; short?: boolean }) {
  return (
    <Badge variant="outline" className={cn('h-5 rounded-full px-2 text-[11px] font-normal', VERDICT_CLASS[verdict])} title={short ? VERDICT_LABEL[verdict] : undefined}>
      {short ? VERDICT_SHORT[verdict] : VERDICT_LABEL[verdict]}
    </Badge>
  )
}

function ReviewRow({ review, agents, now, onOpenReview }: { review: BoardItem; agents: Agent[]; now: number; onOpenReview: (review: BoardItem) => void }) {
  const [open, setOpen] = useState(false)
  // board.item sends a review's report body once, in its latest round.
  const latest = roundsOf(review).at(-1)
  const report = latest?.report ?? review.report
  const launch = latest ? roundLaunchLabel(latest) : null
  const verdict = reviewVerdict(report?.subject)
  const started = parseUtc(review.createdAt)
  const finished = parseUtc(review.completedAt)
  const name = personaName(review.persona, agents)
  const state = countsAsFailed(review) ? 'stopped' : finished === null ? (started === null ? 'not started' : 'reviewing') : verdict ? null : 'no verdict'
  return (
    <li className="rounded-md border">
      <button type="button" className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left hover:bg-accent/50" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <AgentAvatar persona={review.persona} agents={agents} className="size-4 text-[9px]" />
        <span className="min-w-0 truncate text-[13px] font-medium">{name}</span>
        <span className="shrink-0 text-xs text-muted-foreground">Round {review.reviewRound ?? 1}</span>
        {launch && (
          <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground" title={`Ran with ${launch}`}>
            · {launch}
          </span>
        )}
        {verdict && <VerdictBadge verdict={verdict} />}
        {state && <span className={cn('shrink-0 text-xs', state === 'stopped' ? 'text-destructive' : 'text-muted-foreground')}>{state}</span>}
        <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">
          {finished !== null ? <Time ms={finished} now={now} /> : started !== null ? <>started <Time ms={started} now={now} /></> : null}
        </span>
      </button>
      {open && (
        <div className="space-y-2 border-t px-3 py-3">
          {report?.subject && <p className="text-[13px] font-semibold [overflow-wrap:anywhere]">{report.subject}</p>}
          {report?.body ? (
            <Clamp lines={8} className="text-[13px]">
              <Markdown source={report.body} />
            </Clamp>
          ) : (
            <Empty>{finished !== null ? `${name} left no report.` : `${name} has not reported yet.`}</Empty>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="xs" onClick={() => onOpenReview(review)}>
              <ExternalLink /> Open review
            </Button>
            {latest && <FullReport cardKey={review.key} round={latest} now={now} />}
          </div>
        </div>
      )}
    </li>
  )
}

/** Every review round, the latest first; a row opens to its report, and Open review shows the whole review. */
export function ReviewerTab({
  card,
  loaded,
  error,
  agents,
  now,
  onOpenReview
}: {
  card: BoardItem
  loaded: boolean
  error?: string | null
  agents: Agent[]
  now: number
  onOpenReview: (review: BoardItem) => void
}) {
  if (error) return <Failed message={error} />
  if (!loaded) return <Empty>Loading…</Empty>
  const reviews = [...(card.reviewTasks ?? [])].reverse()
  if (!reviews.length) {
    return (
      <Empty>
        {card.column === 'Under Review' && card.specFile
          ? 'No review yet. Start one from Reviewer on the right. Drag the card to Done when you accept it, or to In Progress to send it back with changes.'
          : 'No review yet.'}
      </Empty>
    )
  }
  return (
    <ul className="space-y-2">
      {reviews.map((review) => (
        <ReviewRow key={review.key} review={review} agents={agents} now={now} onOpenReview={onOpenReview} />
      ))}
    </ul>
  )
}

/** What a triage's History entry does with the tasks it wrote: open one, start one (the same confirm as Start), or start them all. */
export type FollowUpActions = { onOpen: (key: string) => void; onStart: (item: BoardItem) => void; onChanged: () => void }

/**
 * The tasks a finished triage wrote, under its History entry: each once, by the title its report names, with its status, a
 * Start while it waits for one. A title that names no card (cardNamed, the links' one rule) reads "removed by you" when
 * it was removed, else "not on the board" (inbox/ rejected it, or the lead never wrote it). Start all starts every one
 * that has an agent.
 */
function TriageTasks({ card, triageKey, agents, actions }: { card: BoardItem; triageKey: string; agents: Agent[]; actions: FollowUpActions }) {
  const [busy, setBusy] = useState(false)
  const triage = card.triageTasks?.find((entry) => entry.key === triageKey)
  if (!triage || triage.status !== 'completed') return null
  const report = latestReportOf(triage)
  const { rows, ready } = triageTaskRows(report?.body, card.followUps ?? [])
  if (!rows.length) return null
  const startAll = async () => {
    setBusy(true)
    const started: string[] = []
    try {
      for (const item of ready) {
        await request('task.move', { key: item.key, to: 'In Progress', ...(item.persona === '-' && item.proposedAssignee ? { agent: item.proposedAssignee } : {}) })
        started.push(item.title)
      }
      toast.success(`Started ${started.length} follow-up${started.length === 1 ? '' : 's'}.`)
    } catch (error) {
      toast.error(`${started.length ? `Started ${started.join(', ')}; then: ` : ''}${messageOf(error)}`)
    } finally {
      setBusy(false)
      actions.onChanged()
    }
  }
  return (
    <div className="mt-1.5 space-y-1" aria-label="Tasks the triage wrote">
      {rows.map((row) =>
        row.item ? (
          <div key={row.title} className="flex min-w-0 items-center gap-2 text-xs">
            <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:underline" onClick={() => actions.onOpen((row.item as BoardItem).key)} title={row.item.title}>
              <AgentAvatar persona={row.item.persona === '-' ? (row.item.proposedAssignee ?? '-') : row.item.persona} agents={agents} className="size-4 shrink-0 text-[9px]" />
              <span className="truncate">{row.item.title}</span>
              <span className="shrink-0 text-muted-foreground" title={row.item.label}>· {waitsForStart(row.item) ? 'waits for Start' : shortLabel(row.item)}</span>
            </button>
            {waitsForStart(row.item) && (
              <Button variant="outline" size="xs" disabled={busy} onClick={() => actions.onStart(row.item as BoardItem)}>
                <Play /> Start
              </Button>
            )}
          </div>
        ) : (
          <p key={row.title} className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {triageRowText(row.title, card.removedFollowUps)}
          </p>
        )
      )}
      {ready.length > 1 && (
        <Button variant="outline" size="xs" disabled={busy} onClick={() => void startAll()}>
          {busy ? <Loader2 className="animate-spin" /> : <Play />} Start all ({ready.length})
        </Button>
      )}
    </div>
  )
}

/** Every step, oldest first, with its time and who did it; a note shows two lines and opens on click. A consult through the board opens. */
export function HistoryTab({ card, agents, now, onOpenConsult, followUp }: { card: BoardItem; agents: Agent[]; now: number; onOpenConsult?: (consult: BoardItem) => void; followUp?: FollowUpActions }) {
  const steps = historySteps(card, agents)
  if (!steps.length) return <Empty>Nothing yet.</Empty>
  return (
    <ol>
      {steps.map((step, index) => (
        <li key={index} className="relative grid grid-cols-[18px_minmax(0,1fr)] gap-2.5 pb-3.5 last:pb-0">
          {index < steps.length - 1 && <span className="absolute top-4 bottom-0 left-[8px] w-0.5 bg-border" aria-hidden="true" />}
          <span className={cn('relative mt-1.5 ml-1 size-2.5 rounded-full ring-4 ring-popover', STEP_DOT[step.tone])} aria-hidden="true" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-[13px] font-medium">{step.title}</span>
              {step.aside && <span className="text-xs text-muted-foreground">{step.aside}</span>}
              <span className="text-xs text-muted-foreground">
                {step.by && <>{step.by} · </>}
                {step.when !== null ? (
                  step.estimated ? (
                    <span title="The spec was saved again after the task started, so this is the start time.">
                      by <Time ms={step.when} now={now} />
                    </span>
                  ) : (
                    <Time ms={step.when} now={now} />
                  )
                ) : (
                  step.date && <DateOnly date={step.date} />
                )}
              </span>
            </div>
            {step.detail && (
              <Clamp lines={2} toggle="click" className="mt-0.5 text-xs text-muted-foreground">
                <Markdown source={step.detail} className="text-xs leading-relaxed" />
              </Clamp>
            )}
            {step.command && (
              <div className="mt-1 flex min-w-0 items-center gap-1">
                <code className="min-w-0 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]" title={step.command}>
                  {step.command}
                </code>
                <CopyButton text={step.command} label="Copy the command" />
              </div>
            )}
            {step.consult && onOpenConsult && (() => {
              const consult = card.consultTasks?.find((entry) => entry.key === step.consult)
              return consult ? (
                <Button variant="link" size="sm" className="h-auto px-0 text-xs" onClick={() => onOpenConsult(consult)}>
                  <ExternalLink /> Open consult
                </Button>
              ) : null
            })()}
            {step.triage && followUp && <TriageTasks card={card} triageKey={step.triage} agents={agents} actions={followUp} />}
            {step.triage && onOpenConsult && (() => {
              const triage = card.triageTasks?.find((entry) => entry.key === step.triage)
              return triage ? (
                <Button variant="link" size="sm" className="h-auto px-0 text-xs" onClick={() => onOpenConsult(triage)}>
                  <ExternalLink /> Open triage
                </Button>
              ) : null
            })()}
          </div>
        </li>
      ))}
    </ol>
  )
}

/**
 * Report, Reviewer and History, Report open first. A review shows only its own Report and History.
 * `tab` and `onTab` keep the open tab with the caller, so it outlives these tabs (an opened review and Back).
 */
export function CardTabs({
  card,
  loaded,
  error,
  agents,
  now,
  tab,
  onTab,
  onOpenReview,
  onOpenConsult,
  followUp,
  merge
}: {
  card: BoardItem
  loaded: boolean
  error?: string | null
  agents: Agent[]
  now: number
  tab?: string
  onTab?: (tab: string) => void
  onOpenReview?: (review: BoardItem) => void
  onOpenConsult?: (consult: BoardItem) => void
  /** Open and start the tasks a triage of the card wrote, from its History entry. */
  followUp?: FollowUpActions
  /** A task card's Merge section (Approve & merge), at the end of its Report tab. */
  merge?: MergeProps
}) {
  const rounds = roundsOf(card).length
  const reviews = card.reviewTasks?.length ?? 0
  return (
    <Tabs defaultValue="report" value={tab} onValueChange={onTab} className="mt-6">
      <TabsList aria-label="Work on this task">
        <TabsTrigger value="report">Report{rounds > 0 && <Count n={rounds} />}</TabsTrigger>
        {onOpenReview && <TabsTrigger value="reviewer">Reviewer{reviews > 0 && <Count n={reviews} />}</TabsTrigger>}
        <TabsTrigger value="history">History</TabsTrigger>
      </TabsList>
      <TabsContent value="report">
        <ReportTab card={card} loaded={loaded} error={error} agents={agents} now={now} merge={merge} />
      </TabsContent>
      {onOpenReview && (
        <TabsContent value="reviewer">
          <ReviewerTab card={card} loaded={loaded} error={error} agents={agents} now={now} onOpenReview={onOpenReview} />
        </TabsContent>
      )}
      <TabsContent value="history">
        <HistoryTab card={card} agents={agents} now={now} onOpenConsult={onOpenConsult} followUp={followUp} />
      </TabsContent>
    </Tabs>
  )
}

function Count({ n }: { n: number }) {
  return <span className="rounded-full bg-muted px-1.5 text-[11px] font-normal text-muted-foreground">{n}</span>
}

/** A review opened from the Reviewer tab (or a consult from History), inside the task's details: its brief, report and history. */
export function ReviewDetail({ review, taskTitle, agents, now, onBack, title }: { review: BoardItem; taskTitle: string; agents: Agent[]; now: number; onBack: () => void; title: ReactNode }) {
  const brief = briefBody(review.brief ?? '')
  return (
    <>
      <button type="button" className="mb-3 flex max-w-full items-center gap-1 text-xs text-muted-foreground hover:text-foreground" onClick={onBack}>
        <ArrowLeft className="size-3.5 shrink-0" />
        <span className="truncate">Back to {taskTitle}</span>
      </button>
      {title}
      {brief ? <Markdown source={brief} /> : <Empty>No brief.</Empty>}
      <CardTabs card={review} loaded agents={agents} now={now} />
    </>
  )
}
