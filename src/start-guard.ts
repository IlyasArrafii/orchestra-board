// Has this spec been started already? Asked before every start, and before an assign or priority change, which
// are only allowed before the start. The board lags behind Orca (a new task shows up a refresh later), and a
// request can be cut off after Orca made the task but before the board recorded it, so the answer comes from
// Orca's task list for the board Run and from state/orchestra-runs.json, not from the card alone.
import type { BoardItem } from './protocol'
import { countsAsFailed } from './shared/model'
import { aboveReview, CONSULTS_LINE, REVIEWS_LINE, type OrcaTaskRow, type RecordedRun } from './task-actions'

/** A start recorded this recently counts as "started", whatever the board shows yet. */
export const RECENT_START_MS = 10 * 60_000
const FINISHED = new Set(['completed', 'failed'])

/** Orca's timestamps: "2026-11-07 16:41:23" (UTC, no zone) or ISO. Null when unreadable. */
export function orcaTime(value: string | null | undefined): number | null {
  const text = String(value ?? '').trim()
  if (!text) return null
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text
  const time = Date.parse(iso)
  return Number.isFinite(time) ? time : null
}

const normalize = (text: string) => text.replace(/\r\n/g, '\n')

/** A review (or consult) spec: its `**Reviews:**` (`**Consults:**`) line, above any `## Review`, names its card. */
const isReviewSpec = (text: string) => REVIEWS_LINE.test(aboveReview(text)) || CONSULTS_LINE.test(aboveReview(text))

/**
 * The tasks started on this spec, linked the way the reader (board-read.ts) links them: Orca's copy is the start of the file
 * (only a review is appended later); failing that, Orca's copy has the file's `# Task:` line (an edited spec).
 * A review spec links by its start only: every review of a card has the same `# Task:` line, and nothing edits a
 * review spec after its start.
 */
export function tasksOfSpec(tasks: OrcaTaskRow[], specText: string): OrcaTaskRow[] {
  const text = normalize(specText)
  const copies = tasks.filter((task) => task.spec && normalize(task.spec).trimEnd())
  const exact = copies.filter((task) => text.startsWith(normalize(task.spec as string).trimEnd()))
  if (exact.length || isReviewSpec(text)) return exact
  const heading = /^# Task:.*$/m.exec(text)?.[0].trimEnd()
  return heading ? copies.filter((task) => normalize(task.spec as string).split('\n').includes(heading)) : []
}

export type StartCheck = {
  /** `start`: the card has never run (also asked before an assign or priority change). `rework`: it ran and reported, and starts again. */
  kind: 'start' | 'rework'
  /** The card as the board last saw it: its task, and for a rework its earlier rounds' tasks. */
  item: Pick<BoardItem, 'taskId'> & Partial<Pick<BoardItem, 'olderTaskIds'>>
  /** The spec file's text now. */
  specText: string
  /** Every key the card had while locked (see CardLock.names). */
  keys: readonly string[]
  runs: RecordedRun[]
  /** The board Run's tasks (`orca orchestration task-list --run <board run> --full`). */
  tasks: OrcaTaskRow[]
  /** Tasks the reader saw blocked with their worker ended and no gate pending (workerEnded): finished, as failed ones are. */
  ended?: ReadonlySet<string>
  now: number
}

/**
 * Why the card must not start (or change) now, as "Orca task <id> (<status>)", or null when it may. A card that
 * never ran may have no task at all. A rework may follow its own finished task (one whose worker ended blocked counts,
 * see `ended`), but not a task still running or a recent start Orca does not show as finished. Nor may it follow a
 * read of the card older than the board's own last start of it: a recent work start Orca has that is none of the
 * card's rounds as the board saw them is that rework, started already, even once it finished.
 */
export function earlierStart(check: StartCheck): string | null {
  const status = (id: string) => check.tasks.find((task) => task.id === id)?.status ?? null
  const finished = (id: string) => FINISHED.has(status(id) ?? '') || countsAsFailed({ status: status(id), workerEnded: check.ended?.has(id) })
  const blocks = (id: string) => check.kind === 'start' || !finished(id)
  const describe = (id: string) => `Orca task ${id}${status(id) ? ` (${status(id)})` : ''}`
  if (check.kind === 'start' && check.item.taskId) return describe(check.item.taskId)
  const matched = tasksOfSpec(check.tasks, check.specText).filter((task) => blocks(task.id))
  const latest = matched.sort((a, b) => (orcaTime(b.created_at) ?? 0) - (orcaTime(a.created_at) ?? 0))[0]
  if (latest) return describe(latest.id)
  const seen = new Set([check.item.taskId, ...(check.item.olderTaskIds ?? [])])
  const unseen = (run: RecordedRun) => check.kind === 'rework' && run.kind === 'work' && !seen.has(run.taskId) && status(run.taskId) !== null
  const recent = check.runs
    .filter((run) => check.keys.includes(run.key) && check.now - (orcaTime(run.startedAt) ?? 0) < RECENT_START_MS && (blocks(run.taskId) || unseen(run)))
    .sort((a, b) => (orcaTime(b.startedAt) ?? 0) - (orcaTime(a.startedAt) ?? 0))[0]
  return recent ? `${describe(recent.taskId)}, started ${recent.startedAt}` : null
}
