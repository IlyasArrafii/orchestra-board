// The Merge section at the end of the Report tab, under the latest round's commit and files: what lands where, each
// check of Approve & merge as it runs, a conflict with its resolver, and after the merge what landed and what the
// cleanup did. The worker runs it all (src/merge.ts, task.merge); this only shows it and asks for it. While there are
// conflicts, View conflicts (and each conflicting path) opens them in View changes' look (conflicts-view.tsx).
import { useEffect, useRef, useState } from 'react'
import { Check, ChevronRight, CircleAlert, CircleDashed, FileDiff, GitCompareArrows, GitMerge, Loader2, Minus, Pause, Play, Wand2, X } from 'lucide-react'
import { toast } from 'sonner'
import type { BoardItem, CleanupPart, CleanupWaiting, MergeStep, MergeView } from '@protocol'
import { cleanupLines, mergeGroups, shortCommand, type MergeGroup } from '@shared/merge-steps'
import { CleanupStop } from './cleanup-stop'
import { failureExcerpt, formatDuration, formatRunDuration, triageWaitText, type TriageVerdict } from '@shared/model'
import { ConflictDialog } from '@/components/conflicts-view'
import { CopyButton } from '@/components/copy-button'
import { Button } from '@/components/ui/button'
import { messageOf, request } from '@/lib/orca'
import { cn } from '@/lib/utils'

const fullTime = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
const clockTime = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })

/** What the section needs from the card's details beyond the card. */
export type MergeProps = {
  /** The card is final (mergeBlocker), or Merged: the section shows. */
  shown: boolean
  /** Who resolves a conflict: Settings → Board's agent, else the task's worker. */
  resolverName: string
  /**
   * The latest round is the rework of the last review round, which the board does not review again: the line the
   * section shows above the steps ("Round 2 reworked …'s review of round 1 and was not reviewed again …"), else null.
   */
  roundsUsed: string | null
  /** The failed extra review of the held round, shown next to the hold. */
  heldReviewFailure: string | null
  /**
   * The latest round's worker reported it as failed (reportedFailed), and its review approves: the line the section
   * shows above the steps ("Agent A reported round 1 as failed: …"), else null. The merge checks still decide the merge.
   */
  reportedFailed: string | null
  /** The task's worker, for Send back. */
  workerName: string
  /** Sends the card back to its worker with this note (the same confirm as moving it to In Progress). */
  onSendBack: (note: string) => void
  /**
   * The review of the latest round when it approves with changes: it may merge, but the section says so, with the
   * review's subject and first findings, and offers Send back with the review (`note`). Null for a plain Approve.
   * `note` is null until the card's details hold the review in full; `noteMissing` then says why Send back waits.
   */
  review: { reviewer: string; subject: string; findings: string[]; note: string | null; noteMissing: string | null } | null
  /**
   * The lead's triage of the latest round, when one ran: still running, stopped, or its blocking items with the note Send back
   * with the lead's reasons writes (null when nothing blocks: the card is ready to merge), and what it changed in the worktree. Null without a triage.
   */
  triage: (TriageVerdict & { lead: string }) | null
  /** The card still holds something to clean up (its details' "Left over"): the Cleanup step offers Clean up. */
  left: boolean
  waiting?: CleanupWaiting
  /** After Clean up: the card's details are read again, so the side panel's "Left over" follows. */
  onCleaned: () => void
}

/** The element id of a card's Cleanup step, which the side panel's "Left over" scrolls to. */
export const cleanupStepId = (key: string) => `merge-cleanup-${key}`

const STEP_ICON: Record<MergeStep['state'], typeof Check> = { pending: CircleDashed, running: Loader2, passed: Check, failed: X, skipped: Minus }
const STEP_CLASS: Record<MergeStep['state'], string> = {
  pending: 'text-muted-foreground',
  running: 'animate-spin text-status-progress',
  passed: 'text-status-done',
  failed: 'text-destructive',
  skipped: 'text-muted-foreground'
}

function Totals({ view }: { view: MergeView }) {
  if (!view.totals) return null
  const { files, added, removed } = view.totals
  return (
    <span className="font-mono text-[11px] tabular-nums">
      {files} {files === 1 ? 'file' : 'files'} <span className="text-status-done">+{added}</span> <span className="text-destructive">−{removed}</span>
    </span>
  )
}

/** The team's checkout a failed step found: its wrong branch, the files in the way, what to do, and the folder to copy. */
function CheckoutBlock({ checkout }: { checkout: NonNullable<MergeStep['checkout']> }) {
  return (
    <div className="mt-0.5 space-y-1 pl-5.5 text-[11px]">
      {checkout.branch !== checkout.base && (
        <p className="text-destructive [overflow-wrap:anywhere]">
          It is on {checkout.branch ?? 'a detached HEAD'}, not {checkout.base}: switch the checkout to {checkout.base}.
        </p>
      )}
      {checkout.files.length > 0 && (
        <>
          <ul className="space-y-0.5" aria-label="Files in the team's checkout">
            {checkout.files.map((file) => (
              <li key={file.path} className="min-w-0">
                <code className="font-mono [overflow-wrap:anywhere]">{file.path}</code>
                <span className="text-muted-foreground">
                  {' · '}
                  {file.kind}
                  {file.empty && ' · empty file'}
                </span>
              </li>
            ))}
          </ul>
          {checkout.more > 0 && <p className="text-destructive">and {checkout.more} more</p>}
          <p className="text-destructive">The board never changes your checkout. Commit, move or delete these files, then press Approve &amp; merge again.</p>
        </>
      )}
      <div className="flex min-w-0 items-center gap-1">
        <code className="min-w-0 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]" title={checkout.root}>
          {checkout.root}
        </code>
        <CopyButton text={checkout.root} label="Copy the checkout's path" />
      </div>
    </div>
  )
}

function StepRow({ entry, marked, conflicts, onOpenConflict }: { entry: MergeStep; marked: boolean; conflicts: string[]; onOpenConflict?: (path: string) => void }) {
  const Icon = STEP_ICON[entry.state]
  const ref = useRef<HTMLLIElement>(null)
  // A failed step is scrolled into view once, when it fails.
  useEffect(() => {
    if (marked) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [marked])
  return (
    <li ref={ref} className={cn('text-xs', marked && '-mx-1.5 rounded-sm bg-destructive/5 px-1.5 py-1 ring-1 ring-destructive/40')} aria-current={marked ? 'step' : undefined}>
      <div className="flex min-w-0 items-baseline gap-2">
        <Icon className={cn('size-3.5 shrink-0 translate-y-0.5', STEP_CLASS[entry.state])} aria-label={entry.state} />
        <span className={cn('shrink-0', entry.state === 'skipped' && 'text-muted-foreground')}>{entry.name}</span>
        {entry.command && (
          <code className="min-w-0 truncate font-mono text-[11px] text-muted-foreground" title={entry.command}>
            {shortCommand(entry.command)}
          </code>
        )}
        {entry.ms !== null && entry.state !== 'running' && <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">{formatRunDuration(entry.ms)}</span>}
      </div>
      {entry.detail && !entry.checkout && <p className={cn('pl-5.5 text-[11px] [overflow-wrap:anywhere]', entry.state === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>{entry.detail}</p>}
      {entry.checkout && <CheckoutBlock checkout={entry.checkout} />}
      {entry.state === 'failed' && conflicts.length > 0 && (
        <ul className="mt-0.5 space-y-0.5 pl-5.5" aria-label="Conflicting files">
          {conflicts.map((file) => (
            <li key={file}>
              {onOpenConflict ? (
                <button type="button" className="block max-w-full truncate text-left font-mono text-[11px] hover:underline" title={`View the conflicts in ${file}`} onClick={() => onOpenConflict(file)}>
                  {file}
                </button>
              ) : (
                <code className="block truncate font-mono text-[11px]" title={file}>
                  {file}
                </code>
              )}
            </li>
          ))}
        </ul>
      )}
      {entry.state === 'failed' && entry.failing && (
        <pre
          aria-label="Failing tests"
          className="mt-1 ml-5.5 max-h-56 overflow-auto rounded-sm border border-destructive/40 bg-destructive/5 p-2 font-mono text-[11px] leading-snug whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {entry.failing}
        </pre>
      )}
      {entry.state === 'failed' && entry.output && (
        <pre aria-label="End of the output" className="mt-1 ml-5.5 max-h-56 overflow-auto rounded-sm border bg-muted/40 p-2 font-mono text-[11px] leading-snug whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.output.trimEnd()}</pre>
      )}
    </li>
  )
}

/** A group's row: its outcome, its name, how many of its steps passed and their time; a click folds or opens it. */
function GroupRow({ group, open, onToggle }: { group: MergeGroup; open: boolean; onToggle: () => void }) {
  const Icon = STEP_ICON[group.state]
  return (
    <button type="button" className="flex w-full min-w-0 items-baseline gap-1.5 rounded-sm text-left text-xs hover:bg-muted/50" aria-expanded={open} onClick={onToggle}>
      <ChevronRight className={cn('size-3 shrink-0 translate-y-0.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
      <Icon className={cn('size-3.5 shrink-0 translate-y-0.5', STEP_CLASS[group.state])} aria-label={group.state} />
      <span className="shrink-0 font-medium">{group.name}</span>
      <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
        {group.passed} of {group.steps.length}
        {group.ms !== null && group.state !== 'running' && ` · ${formatRunDuration(group.ms)}`}
      </span>
    </button>
  )
}

/**
 * Approve & merge's steps in their groups. A group whose steps all passed is folded and opens with a click; the
 * running group and a failed one are open, a failed step marked. The Merge group is one row, never folded. Before
 * the first click there are no steps, so no groups.
 */
function Steps({ steps, conflicts, onOpenConflict }: { steps: MergeStep[]; conflicts: string[]; onOpenConflict?: (path: string) => void }) {
  /** The person's clicks, by group and outcome: a group whose outcome changes opens or folds as the new one says. */
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  // A new click starts with no steps: the groups open or fold as the new run says, not as the last one was left.
  useEffect(() => {
    if (!steps.length) setToggled({})
  }, [steps.length])
  if (!steps.length) return null
  return (
    <div className="space-y-1.5" aria-label="Checks">
      {mergeGroups(steps).map((group) => {
        if (group.id === 'merge') {
          return (
            <ol key={group.id} className="pl-[18px]" aria-label={group.name}>
              {group.steps.map((entry, index) => (
                <StepRow key={index} entry={entry} marked={entry.state === 'failed'} conflicts={[]} />
              ))}
            </ol>
          )
        }
        const id = `${group.id}:${group.state}`
        const open = toggled[id] ?? group.open
        return (
          <div key={group.id}>
            <GroupRow group={group} open={open} onToggle={() => setToggled((current) => ({ ...current, [id]: !open }))} />
            {open && (
              <ol className="mt-1 space-y-1 pl-[18px]" aria-label={group.name}>
                {group.steps.map((entry, index) => (
                  <StepRow key={`${entry.kind}-${index}`} entry={entry} marked={index === group.failed} conflicts={entry.kind === 'trial' || entry.kind === 'merge' ? conflicts : []} onOpenConflict={onOpenConflict} />
                ))}
              </ol>
            )}
          </div>
        )
      })}
    </div>
  )
}

const PART_ICON: Record<CleanupPart['state'], typeof Check> = { done: Check, none: Minus, kept: CircleAlert }
const PART_CLASS: Record<CleanupPart['state'], string> = { done: 'text-status-done', none: 'text-muted-foreground', kept: 'text-status-review' }

function CleanupLine({ state, label, text, title }: { state: CleanupPart['state']; label: string; text: string; title: string }) {
  const Icon = PART_ICON[state]
  return (
    <li className="flex min-w-0 items-baseline gap-2 text-xs" title={title || undefined}>
      <Icon className={cn('size-3.5 shrink-0 translate-y-0.5', PART_CLASS[state])} aria-label={state} />
      <span className="shrink-0">{label}</span>
      {text && <span className={cn('min-w-0 text-[11px] [overflow-wrap:anywhere]', state === 'kept' ? 'text-status-review' : 'text-muted-foreground')}>{text}</span>}
    </li>
  )
}

/**
 * The Cleanup step after the merge: one line each for the sessions, the worktree and the branch, with a tick or the
 * reason it kept them (the dispatch IDs only in each line's tooltip), and the card's one Clean up on the step's own
 * row. A card merged before the cleanup was kept part by part shows its sentence.
 */
function CleanupStep({ id, view, left, waiting, busy, onCleanUp }: { id: string; view: MergeView; left: boolean; waiting?: CleanupWaiting; busy: string | null; onCleanUp: (stop?: true) => void }) {
  const lines = view.cleanupResult ? cleanupLines(view.cleanupResult) : null
  const warn = left || Boolean(waiting || lines?.some((line) => line.state === 'kept'))
  const Icon = warn ? CircleAlert : Check
  return (
    <div id={id} className="scroll-mt-4 space-y-1" aria-label="Cleanup">
      <div className="flex min-h-6 min-w-0 items-center gap-1.5 text-xs">
        <Icon className={cn('ml-[18px] size-3.5 shrink-0', warn ? 'text-status-review' : 'text-status-done')} aria-label={warn ? 'kept' : 'passed'} />
        <span className="font-medium">Cleanup</span>
        {(left || waiting) && (
          <div className="ml-auto flex flex-wrap justify-end gap-1.5">
            {left && (
              <Button variant="outline" size="xs" disabled={busy !== null} title="Closes the open sessions; removes the worktree and its branch once the branch has landed" onClick={() => onCleanUp()}>
                {busy === 'cleanup' && <Loader2 className="animate-spin" />} Clean up
              </Button>
            )}
            {waiting && <CleanupStop runs={waiting.runs} size="xs" disabled={busy !== null} stopping={busy === 'stop-cleanup'} onStop={() => onCleanUp(true)} />}
          </div>
        )}
      </div>
      {waiting ? (
        <p className="pl-[38px] text-[11px] text-status-review [overflow-wrap:anywhere]">{waiting.message}</p>
      ) : lines ? (
        <ul className="space-y-0.5 pl-[18px]">
          {lines.map((line) => (
            <CleanupLine key={line.label} {...line} />
          ))}
        </ul>
      ) : (
        view.cleanup && <p className={cn('pl-[38px] text-[11px] [overflow-wrap:anywhere]', view.cleanupLeft ? 'text-status-review' : 'text-muted-foreground')}>{view.cleanup}</p>
      )}
    </div>
  )
}

/**
 * The note Send back writes: the failing check, its command and its result, then only the part of its output that
 * reports the failure (failureExcerpt), and how to see the whole output; or the refusal.
 */
function failureNote(view: MergeView): string {
  const failed = view.steps.find((entry) => entry.state === 'failed' && entry.worker)
  if (!failed) return `Approve & merge did not merge: ${view.message ?? 'a check failed'}. Fix it, keep the task one commit, and report again.`
  const excerpt = failureExcerpt(failed.output)
  return [
    `Approve & merge did not merge: the check "${failed.name}" failed${failed.command ? ` (\`${failed.command}\`)` : ''}. ${failed.detail}`.trim(),
    // The board's own list of the failing tests, when the output marks no failure the excerpt could start at.
    ...(failed.failing && !excerpt?.found ? ['', 'The failing tests:', '', '```', failed.failing, '```'] : []),
    ...(excerpt ? ['', excerpt.found ? 'The failure:' : 'The end of its output:', '', '```', excerpt.text, '```'] : []),
    ...(failed.command ? ['', `Run \`${failed.command}\` to see the whole output.`] : []),
    '',
    'Fix it so the check passes, keep the task one commit (amend), and report again.'
  ].join('\n')
}

export function MergeSection({ card, now, merge, onViewChanges }: { card: BoardItem; now: number; merge: MergeProps; onViewChanges?: () => void }) {
  const [view, setView] = useState<MergeView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  /** The worker answered: a null view then means this card has no Merge section (one merged outside the board). */
  const [answered, setAnswered] = useState(false)
  /** View conflicts is open: at the file clicked in the section, or at the top (null). */
  const [conflictsAt, setConflictsAt] = useState<{ path: string | null } | null>(null)
  // Read again when the card moves (a review, a resolver, the merge): base, commit and totals are git's as of now.
  const stamp = `${card.key}|${card.column}|${card.state}|${card.taskId}|${card.reviewer?.status ?? ''}`
  useEffect(() => {
    if (!merge.shown) return
    let live = true
    request('task.mergeStatus', { key: card.key })
      .then((answer) => {
        if (!live) return
        setView(answer.view)
        setError(null)
        setAnswered(true)
      })
      .catch((failure) => live && setError(messageOf(failure)))
    const subscription = orca.plugin.on('merge.changed', (next) => {
      if (next.key === card.key) setView(next)
    })
    return () => {
      live = false
      subscription.dispose()
    }
  }, [stamp, card.key, merge.shown])
  // View conflicts only while there are conflicts: at the conflict, and while a resolver works on it (not while
  // Approve & merge checks again).
  const hasConflicts = (view?.phase === 'conflict' || view?.phase === 'resolving') && busy !== 'merge' && Boolean(view?.conflicts.length)
  // Once the conflicts are gone the open dialog closes for good, so the next conflict does not reopen it by itself.
  useEffect(() => {
    if (!hasConflicts) setConflictsAt(null)
  }, [hasConflicts])

  if (!merge.shown) return null
  if (answered && !view) {
    return onViewChanges ? (
      <div className="flex justify-end">
        <Button variant="outline" size="xs" onClick={onViewChanges}>
          <FileDiff /> View changes
        </Button>
      </div>
    ) : null
  }
  const act = async (label: string, call: () => Promise<{ view: MergeView; message?: string }>) => {
    setBusy(label)
    try {
      const answer = await call()
      setView(answer.view)
      if (answer.message) {
        if (label === 'stop-cleanup') toast(answer.message)
        else toast.success(answer.message)
      }
    } catch (failure) {
      toast.error(messageOf(failure))
    } finally {
      setBusy(null)
    }
  }
  const phase = view?.phase ?? 'ready'
  const running = phase === 'checking' || busy === 'merge'
  const base = view?.base ?? 'the base branch'
  // Send back only for what the worker can fix: a failed check, or the task's own shape (not the team's checkout).
  const failedStep = view?.steps.find((entry) => entry.state === 'failed' && entry.worker)
  const merged = phase === 'merged' && view?.merge
  const resolver = phase === 'resolving' ? (view?.resolver ?? null) : null
  // Paused: it ended a turn without reporting and Orca has not shown it working since, or it has been quiet 15 minutes.
  const pausedSince = resolver?.pausedAt && (!resolver.activeAt || resolver.waiting) ? (resolver.waiting && resolver.activeAt ? resolver.activeAt : resolver.pausedAt) : null

  return (
    <section className="mt-1 space-y-2.5 border-t pt-3" aria-label="Merge">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
        <span className="flex items-center gap-1.5 text-[13px] font-semibold">
          <GitMerge className="size-3.5" /> Merge
        </span>
        {merged && view ? (
          <span className="text-status-done">
            ✓ Merged into <span className="font-mono">{base}</span> · <code className="font-mono text-[11px]" title={view.merge?.hash}>{view.merge?.hash.slice(0, 7)}</code> ·{' '}
            <time dateTime={view.merge?.at} title={view.merge ? fullTime.format(Date.parse(view.merge.at)) : undefined}>
              {view.merge ? fullTime.format(Date.parse(view.merge.at)) : ''}
            </time>
          </span>
        ) : (
          view?.base && (
            <span className="text-muted-foreground">
              into <span className="font-mono text-foreground">{view.base}</span>
            </span>
          )
        )}
        {view && (
          <span className="ml-auto">
            <Totals view={view} />
          </span>
        )}
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {!view && !error && <p className="text-xs text-muted-foreground">Loading…</p>}
      {view?.commit && (
        <div className="text-xs">
          <p className="flex min-w-0 items-baseline gap-2">
            <code className="shrink-0 font-mono text-[11px] text-muted-foreground" title={view.commit.hash}>
              {view.commit.hash.slice(0, 7)}
            </code>
            <span className="min-w-0 truncate font-medium" title={view.commit.subject}>
              {view.commit.subject}
            </span>
          </p>
          {!merged && view.commit.count > 1 && <p className="text-[11px] text-muted-foreground">{view.commit.count} commits on the branch: they land as one, with this message.</p>}
        </div>
      )}
      {merge.review && !merged && (
        <div className="rounded-sm border border-status-review/40 bg-status-review/5 px-2 py-1.5 text-xs">
          <p className="[overflow-wrap:anywhere]">
            <span className="font-medium text-status-review">Review: Approve with changes</span> by {merge.review.reviewer}
            {merge.review.subject && <span className="text-muted-foreground"> · {merge.review.subject}</span>}
          </p>
          {merge.review.findings.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
              {merge.review.findings.map((line, index) => (
                <li key={index} className="[overflow-wrap:anywhere]">
                  {line}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {merge.heldReviewFailure && !merged && <p className="text-xs text-destructive [overflow-wrap:anywhere]">{merge.heldReviewFailure}</p>}
      {merge.roundsUsed && !merged && <p className="text-xs text-status-review [overflow-wrap:anywhere]">{merge.roundsUsed}</p>}
      {merge.reportedFailed && !merged && <p className="text-xs text-destructive [overflow-wrap:anywhere]">{merge.reportedFailed}</p>}
      {merge.triage && !merged && (
        merge.triage.running ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" /> {merge.triage.lead} is triaging what the task leaves over.
          </p>
        ) : merge.triage.blocks.length ? (
          <div className="rounded-sm border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-xs">
            <p className="font-medium text-destructive">
              Not ready to merge: {merge.triage.lead}'s triage says {merge.triage.blocks.length === 1 ? 'an item blocks' : `${merge.triage.blocks.length} items block`} the merge
            </p>
            <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
              {merge.triage.blocks.map((item, index) => (
                <li key={index} className="[overflow-wrap:anywhere]">
                  {item.text}
                  {item.detail && ` — ${item.detail}`}
                </li>
              ))}
            </ul>
            {merge.triage.sentBefore && <p className="mt-1 text-[11px] text-status-review [overflow-wrap:anywhere]">{triageWaitText(merge.triage.sentBefore)}</p>}
          </div>
        ) : merge.triage.stopped ? (
          <p className="text-xs text-status-review [overflow-wrap:anywhere]">
            {merge.triage.reportedFailure
              ? <>{merge.triage.reportedFailure}<br />Nothing was triaged, so what the task leaves over is still open.</>
              : <>{merge.triage.lead}'s triage stopped without a report: nothing was triaged, so what the task leaves over is still open.</>}
          </p>
        ) : merge.triage.changed ? null : (
          <p className="text-xs text-status-done">{merge.triage.lead} triaged what the task leaves over: ready to merge.</p>
        )
      )}
      {merge.triage?.changed && !merged && (
        <p className="rounded-sm border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-xs text-destructive [overflow-wrap:anywhere]">
          {merge.triage.lead}'s triage changed the task's worktree ({merge.triage.changed}). The review did not see this change: check it before you merge.
        </p>
      )}
      {view && <Steps steps={view.steps} conflicts={view.conflicts} onOpenConflict={hasConflicts ? (path) => setConflictsAt({ path }) : undefined} />}
      {view?.message && <p className={cn('text-xs [overflow-wrap:anywhere]', phase === 'failed' || phase === 'conflict' ? 'text-destructive' : 'text-muted-foreground')}>{view.message}</p>}
      {resolver?.restored && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{resolver.restored}</p>}
      {resolver && pausedSince && (
        <p className="flex items-center gap-1.5 text-xs text-status-review [overflow-wrap:anywhere]">
          <Pause className="size-3.5 shrink-0" />
          <span>
            {resolver.resetAt
              ? `${resolver.name} paused: usage limit, resets ${resolver.resets ?? 'soon'}`
              : <>{resolver.name} paused without reporting (since <time dateTime={pausedSince} title={fullTime.format(Date.parse(pausedSince))}>{clockTime.format(Date.parse(pausedSince))}</time>).</>}
            {resolver.waiting ? ' It has shown no activity since, and waits for you.' : ''}
          </span>
        </p>
      )}
      {resolver && !pausedSince && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" /> {resolver.name} is resolving the conflicts in the task's worktree (started {formatDuration(Math.max(0, now - Date.parse(resolver.startedAt)))} ago).
        </p>
      )}
      {view?.resolver?.report && phase === 'resolved' && (
        <p className="text-xs [overflow-wrap:anywhere]">
          <span className="text-status-done">{view.resolver.name} resolved the conflicts:</span> {view.resolver.report}
        </p>
      )}
      {merged && view && (
        <CleanupStep
          id={cleanupStepId(card.key)}
          view={view}
          left={view.cleanupLeft || merge.left}
          waiting={merge.waiting}
          busy={busy}
          onCleanUp={(stop) =>
            act(stop ? 'stop-cleanup' : 'cleanup', async () => {
              const cleaned = await request('task.cleanup', { key: card.key, stop })
              const next = await request('task.mergeStatus', { key: card.key })
              merge.onCleaned()
              // The Cleanup step shows what it did; the sentence, with its dispatch IDs, is in the plugin's log. A cleanup
              // that waits for the lead's run did nothing yet: its sentence says so.
              return { view: next.view ?? view, message: cleaned.waits ? cleaned.message : 'Clean up ran: the Cleanup step shows what it did.' }
            })
          }
        />
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {failedStep && phase === 'failed' && view && (
          <Button variant="outline" size="xs" disabled={busy !== null} onClick={() => merge.onSendBack(failureNote(view))}>
            Send back to {merge.workerName} with this failure
          </Button>
        )}
        {merge.triage?.note && !merged && (
          <Button variant="outline" size="xs" disabled={busy !== null || running} onClick={() => merge.triage?.note && merge.onSendBack(merge.triage.note)}>
            Send back to {merge.workerName} with the lead's reasons
          </Button>
        )}
        {merge.review && !merged && (
          <Button
            variant="outline"
            size="xs"
            title={merge.review.noteMissing ?? undefined}
            disabled={busy !== null || running || !merge.review.note}
            onClick={() => merge.review?.note && merge.onSendBack(merge.review.note)}
          >
            Send back to {merge.workerName} with the review
          </Button>
        )}
        {resolver && pausedSince && (
          <Button variant="outline" size="xs" disabled={busy !== null} title={`Tells ${resolver.name}, on its dispatch, to finish resolving and report`} onClick={() => act('continue', () => request('task.continueResolve', { key: card.key }))}>
            {busy === 'continue' ? <Loader2 className="animate-spin" /> : <Play />} Continue
          </Button>
        )}
        {resolver && (
          <Button
            variant="outline"
            size="xs"
            disabled={busy !== null}
            title="Stops the resolver that has not reported, and aborts the rebase it left in the task's worktree, so the conflict can be resolved again"
            onClick={() => act('stop', () => request('task.stopResolve', { key: card.key }))}
          >
            {busy === 'stop' && <Loader2 className="animate-spin" />} Stop {resolver.name}
          </Button>
        )}
        {hasConflicts && (
          <Button variant="outline" size="xs" onClick={() => setConflictsAt({ path: null })}>
            <GitCompareArrows /> View conflicts
          </Button>
        )}
        {phase === 'conflict' && (
          <Button variant="outline" size="xs" disabled={busy !== null} onClick={() => act('resolve', () => request('task.resolve', { key: card.key }))}>
            {busy === 'resolve' ? <Loader2 className="animate-spin" /> : <Wand2 />} Resolve conflicts with {merge.resolverName}
          </Button>
        )}
        {onViewChanges && (
          <Button variant="outline" size="xs" onClick={onViewChanges}>
            <FileDiff /> View changes
          </Button>
        )}
        {!merged && (
          <Button
            size="xs"
            disabled={busy !== null || running || !view}
            title={`Checks the landing, runs the project's checks on the merge with ${base} in a temporary worktree, then merges with --no-ff. Nothing is pushed.`}
            onClick={() => act('merge', () => request('task.merge', { key: card.key }))}
          >
            {running ? <Loader2 className="animate-spin" /> : <GitMerge />} {running ? 'Checking…' : 'Approve & merge'}
          </Button>
        )}
      </div>
      {conflictsAt && hasConflicts && view && (
        <ConflictDialog
          card={card}
          base={base}
          branch={view.branch ?? card.branch ?? 'the task branch'}
          phase={phase}
          resolverName={resolver?.name ?? merge.resolverName}
          initialPath={conflictsAt.path}
          onResolving={setView}
          onClose={() => setConflictsAt(null)}
        />
      )}
    </section>
  )
}
