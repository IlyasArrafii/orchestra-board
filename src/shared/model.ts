// Pure logic for the board editor: filtering, column order, the Flow layout, the activity timeline and
// time labels. No DOM and no Orca calls, so model.test.ts runs it in Node.
import type { Agent, BoardItem, FollowUpWhy, QuestionRecord, TriageCounts, BoardPolicy, BoardReport, BoardSnapshot, CardIssue, CleanupLeft, CatalogModel, CardProblem, DetectedAgent, Column, DiffFile, Decision, FitLevel, FitScore, ItemState, JevPick, PickHow, ReadyCard, RoundPick, TaskRound, TriageListed, Verdict, WorkerSlot, WatchStatus } from '../protocol'
import type { ItemAttention, MergeCheckConfig, OmittedDoneCard, OmittedDoneLinks } from '../protocol'
import { withSentenceStop } from './sentence'

export function sameMergeChecks(left: MergeCheckConfig[], right: MergeCheckConfig[]): boolean {
  return left.length === right.length && left.every((row, index) => row.name === right[index].name && row.command === right[index].command)
}

/** Keep the draft when it differs from the saved checks it was edited from. */
export function mergeCheckRowsAfterSave(rows: MergeCheckConfig[], previousSaved: MergeCheckConfig[], saved: MergeCheckConfig[]): MergeCheckConfig[] {
  return sameMergeChecks(rows, previousSaved) ? saved : rows
}

export const COLUMNS: Column[] = ['Backlog', 'In Progress', 'Under Review', 'Done']
export const DONE_SHOWN = 5

/** A board with no agents and no cards (no team folder yet, or a new one): it points to Settings. */
export function isEmptyTeam(snapshot: Pick<BoardSnapshot, 'agents' | 'items'>): boolean {
  return !snapshot.agents.length && !snapshot.items.length
}
const PRIORITY_RANK: Record<string, number> = { P1: 1, P2: 2, P3: 3 }
const SAME_MOMENT_MS = 2 * 60_000

export type Filters = { persona: string; priority: string; query: string }
export type ColumnGroup = { column: Column; items: BoardItem[]; total: number; hidden: number }
export type Tone = '' | 'danger' | 'warning' | 'queue' | 'ok'

export function parseUtc(iso: string | null | undefined): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

const rank = (item: BoardItem) => PRIORITY_RANK[item.priority] ?? 9

export function stateTone(state: ItemState): Tone {
  if (state === 'failed') return 'danger'
  if (state === 'changes-requested' || state === 'interim') return 'warning'
  if (state === 'queued-deps' || state === 'queued-ready' || state === 'waiting') return 'queue'
  if (state === 'approved' || state === 'merged' || state === 'closed') return 'ok'
  return ''
}

function matchesQuery(item: BoardItem, query: string): boolean {
  return [item.title, item.name, item.key, item.taskId, ...(item.olderTaskIds ?? []), item.runId, item.label, item.runObjective, item.report?.subject].some(
    (field) => typeof field === 'string' && field.toLowerCase().includes(query)
  )
}

export function filterItems(items: BoardItem[], filters: Filters): BoardItem[] {
  const query = filters.query.trim().toLowerCase()
  return items.filter((item) => {
    if (filters.persona !== 'all' && item.persona !== filters.persona) return false
    if (filters.priority !== 'all' && item.priority !== filters.priority) return false
    return !query || matchesQuery(item, query)
  })
}

/**
 * The card a review, a consult, a lead's triage or the lead's run on an answer belongs to, as its spec's
 * `**Reviews:**`, `**Consults:**`, `**Triages:**` or `**Answers:**` line names it; null for any other item. Every place
 * that tells those tasks from cards asks this.
 */
export function linkOf(item: Pick<BoardItem, 'reviews' | 'consults' | 'triages' | 'answers'>): string | null {
  return item.reviews ?? item.consults ?? item.triages ?? item.answers ?? null
}

/** A card of its own with a spec: not a review, a consult, a triage or an answer run, which live inside the card they name. */
export function isTaskCard(item: Pick<BoardItem, 'specFile' | 'reviews' | 'consults' | 'triages' | 'answers'>): boolean {
  return Boolean(item.specFile) && !linkOf(item)
}

/** Task cards by spec file: the cards a review or a consult can belong to (never a review or a consult itself). */
export function tasksBySpec(items: BoardItem[]): Map<string, BoardItem> {
  const map = new Map<string, BoardItem>()
  for (const item of items) {
    if (isTaskCard(item) && !map.has(item.specFile as string)) map.set(item.specFile as string, item)
  }
  return map
}

/**
 * A spec file under the ID its agent has now: `tasks/<old-id>-<rest>.md` → `tasks/<new-id>-<rest>.md` when the name
 * starts with an old ID team.json `renamed` maps (the longest, since IDs may hold dashes); null when it starts with none.
 * A rename moves the agent's specs this way but leaves the specs already in Orca as they are, so their `**Reviews:**`
 * and `**Depends on:**` lines may still name the old file.
 */
export function renamedSpecFile(file: string, renamed: RenameMap = {}): string | null {
  const name = /^tasks\/(.+)\.md$/i.exec(file.trim())?.[1]
  if (!name) return null
  const old = specOwner(name.toLowerCase(), Object.keys(renamed))
  return old ? `tasks/${renamed[old]}-${name.slice(old.length + 1)}.md` : null
}

/**
 * The spec file a `**Reviews:**` or `**Depends on:**` link reaches, as the reader (board-read.ts) resolves it: the file it names
 * while `has` it, else that file under its agent's new ID (renamedSpecFile); null when `has` neither.
 */
export function linkedSpecFile(file: string, has: (file: string) => boolean, renamed: RenameMap = {}): string | null {
  if (has(file)) return file
  const moved = renamedSpecFile(file, renamed)
  return moved && has(moved) ? moved : null
}

/**
 * The task a review or a consult belongs to, when that task is on the board: the card whose spec its `**Reviews:**`
 * (or `**Consults:**`) line names (or that spec after its agent was renamed, through `renamed`), as the reader and
 * the details link them. Null for a task, and for one whose task is gone (its spec was removed), which stays a card
 * of its own. A failed one also stays a card until it is resolved, so its red "Failed: needs a look" shows on the board;
 * `evenFailed` links it anyway, for what belongs to its task whatever its state (the card's history).
 */
export function ownerOf(
  item: BoardItem,
  items: BoardItem[],
  renamed: RenameMap = {},
  options: { bySpec?: Map<string, BoardItem>; evenFailed?: boolean } = {}
): BoardItem | null {
  const link = linkOf(item)
  if (!link || link === item.specFile || (item.state === 'failed' && !options.evenFailed)) return null
  const bySpec = options.bySpec ?? tasksBySpec(items)
  return bySpec.get(linkedSpecFile(link, (file) => bySpec.has(file), renamed) ?? '') ?? null
}

/** The cards the board counts: every item but the reviews that live inside their task. */
export function taskItems(items: BoardItem[], renamed: RenameMap = {}): BoardItem[] {
  const bySpec = tasksBySpec(items)
  return items.filter((item) => !ownerOf(item, items, renamed, { bySpec }))
}

/** Whether review `a` is of a later round than `b` (the newer one when the rounds are equal or unknown). */
function laterRound(a: BoardItem, b: BoardItem): boolean {
  return (a.reviewRound ?? 0) - (b.reviewRound ?? 0) > 0 || (a.reviewRound === b.reviewRound && a.time.localeCompare(b.time) > 0)
}

/** `foundBy`: card key → the review the search found the card by, when the card itself does not match. */
export type BoardCards = { cards: BoardItem[]; foundBy: Record<string, string> }

/**
 * The cards the Board and Flow show for the filters: tasks only. The assignee and priority filters look at the
 * task; the search also finds a task by the title, task ID or report of one of its reviews.
 */
export function boardCards(items: BoardItem[], filters: Filters, renamed: RenameMap = {}): BoardCards {
  const query = filters.query.trim().toLowerCase()
  const bySpec = tasksBySpec(items)
  const tasks = items.filter((item) => !ownerOf(item, items, renamed, { bySpec }))
  const foundBy: Record<string, string> = {}
  const byKey = new Map(items.map((item) => [item.key, item]))
  if (query) {
    for (const item of items) {
      const owner = ownerOf(item, items, renamed, { bySpec })
      if (!owner || matchesQuery(owner, query) || !matchesQuery(item, query)) continue
      // Several rounds can match (they share the task's title): the latest one opens.
      const found = byKey.get(foundBy[owner.key])
      if (!found || laterRound(item, found)) foundBy[owner.key] = item.key
    }
  }
  const cards = filterItems(tasks, { ...filters, query: '' }).filter((item) => !query || item.key in foundBy || matchesQuery(item, query))
  return { cards, foundBy }
}

/** Same order as the reader (board-read.ts): Done newest first, the rest by priority then oldest first. */
export function groupColumns(items: BoardItem[], showAllDone: boolean): ColumnGroup[] {
  return COLUMNS.map((column) => {
    const inColumn = items.filter((item) => item.column === column)
    const sorted =
      column === 'Done'
        ? [...inColumn].sort((a, b) => b.time.localeCompare(a.time))
        : [...inColumn].sort((a, b) => rank(a) - rank(b) || a.time.localeCompare(b.time))
    const visible = column === 'Done' && !showAllDone ? sorted.slice(0, DONE_SHOWN) : sorted
    return { column, items: visible, total: sorted.length, hidden: sorted.length - visible.length }
  })
}

/** Agents on the board, in team.json order, then unknown ids, then unassigned ('-'). */
export function personasOf(items: BoardItem[], agents: Agent[] = []): string[] {
  const order = agents.map((agent) => agent.id)
  const seen = [...new Set(items.map((item) => item.persona))]
  const position = (persona: string) => (persona === '-' ? 1e6 : order.includes(persona) ? order.indexOf(persona) : 1e3)
  return seen.sort((a, b) => position(a) - position(b) || a.localeCompare(b))
}

export function personaName(persona: string, agents: Agent[] = []): string {
  if (persona === '-') return 'Unassigned'
  if (persona.startsWith('bot:')) return persona.slice(4)
  return agents.find((agent) => agent.id === persona)?.name ?? persona.charAt(0).toUpperCase() + persona.slice(1)
}

export function indexByTask(items: BoardItem[]): Map<string, BoardItem> {
  const map = new Map<string, BoardItem>()
  for (const item of items) {
    if (item.taskId) map.set(item.taskId, item)
  }
  return map
}

export function dependentsOf(item: BoardItem, items: BoardItem[]): BoardItem[] {
  if (!item.taskId) return []
  return items.filter((other) => other.deps.includes(item.taskId as string))
}

/** When the card last moved: finished, started, or (backlog) the spec was saved. */
export function activityTime(item: BoardItem): number | null {
  return parseUtc(item.completedAt) ?? parseUtc(item.createdAt) ?? parseUtc(item.specModified)
}

export function relativeTime(ms: number, now: number): string {
  const seconds = Math.round((now - ms) / 1000)
  if (seconds < 45) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d ago`
  return `${Math.round(days / 30)}mo ago`
}

export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  if (hours < 24) return restMinutes ? `${hours}h ${restMinutes}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours ? `${days}d ${restHours}h` : `${days}d`
}

export function formatRunDuration(ms: number): string {
  if (ms >= 3_600_000) return formatDuration(ms)
  if (ms < 1_000) return '<1s'
  const seconds = Math.floor(ms / 1_000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const restSeconds = seconds % 60
  return restSeconds ? `${minutes}m ${restSeconds}s` : `${minutes}m`
}

/**
 * "Approved — 2026-11-08 14:05 UTC (Lead). note" → head, date, the time when the line has one, and the rest.
 * Lines written before times were added carry only a date; `when` is then null.
 */
export function parseReviewLine(line: string): { head: string; date: string | null; when: number | null; text: string } {
  const match = /^(.+?)\s+—\s+(?:(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?(?:\s*(?:UTC|Z))?)?)?\s*(.*)$/s.exec(line)
  if (!match) return { head: '', date: null, when: null, text: line }
  const [, head, date, time, text] = match
  const when = date && time ? Date.parse(`${date}T${time}:00Z`) : Number.NaN
  return { head, date: date ?? null, when: Number.isNaN(when) ? null : when, text }
}

/** One `## Review` entry: a line and the indented lines under it, which continue its note. */
export type ReviewEntry = { head: string; date: string | null; when: number | null; by: string | null; note: string }

/** The words the reader reads as a review line's verdict (board-read.ts, verdictOf). */
const REVIEW_HEAD = /^(Approved|Merged|Closed|Changes requested|Interim|Rework)\b/
/** A list item ("- …", "* …", "2. …", "2) …"): a finding under the line above, never a review line of its own. */
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s/

/**
 * The `## Review` lines as entries. An indented line continues the entry above (its note keeps the line breaks,
 * minus the two-space indent), so a numbered list of findings stays one entry. So does an unindented list item,
 * even one with a dash and a date, and any other line that neither starts with a verdict word nor carries a date.
 * "(Krisna). note" gives the author.
 */
export function reviewEntries(lines: string[]): ReviewEntry[] {
  const entries: ReviewEntry[] = []
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    if (!line.trim()) continue
    const last = entries[entries.length - 1]
    const parsed = parseReviewLine(line.trim())
    const startsEntry = !/^\s/.test(line) && !LIST_ITEM.test(line) && parsed.head !== '' && (parsed.date !== null || REVIEW_HEAD.test(line))
    if (last && !startsEntry) {
      const continued = line.replace(/^ {1,2}|^\t/, '')
      last.note = last.note ? `${last.note}\n${continued}` : continued.trim()
      continue
    }
    const author = /^\(([^)]*)\)\.?\s*(.*)$/s.exec(parsed.text)
    entries.push({ head: parsed.head, date: parsed.date, when: parsed.when, by: author ? author[1].trim() || null : null, note: (author ? author[2] : parsed.text).trim() })
  }
  return entries
}

/** The verdict a review report's subject starts with ("Approve with changes: …", "REQUEST CHANGES — …"). */
export type ReviewVerdict = 'approve' | 'approve-with-changes' | 'request-changes'

// Match the more specific forms before plain approval. "With no changes" (or zero) is a plain approval.
const REVIEW_VERDICTS: ReadonlyArray<readonly [ReviewVerdict, RegExp]> = [
  ['request-changes', /^(?:not|cannot|can['’]t|do(?:es)?\s+not|do(?:es)?n['’]t|won['’]t)[\s,-]+approv\w*/i],
  ['approve-with-changes', /^approved?[\s,-]+(?:with|w\/)[\s,-]+(?:(?!no\b|zero\b|0\b)\w+[\s,-]+)?changes\b/i],
  ['approve', /^approved?\b(?:[\s,-]+(?:(?:with|w\/)[\s,-]+(?:no|zero|0)[\s,-]+|without[\s,-]+)changes\b)?/i],
  ['request-changes', /^(?:request(?:s|ed|ing)?[\s,-]+changes|changes[\s,-]+requested)\b/i]
]

/** Read the verdict and the rest of the subject, keeping the subject's original case. */
export function reviewSubject(subject: string | null | undefined): { verdict: ReviewVerdict | null; subject: string } {
  const text = (subject ?? '')
    .replace(/^[\s*_`#>[\]-]+/, '')
    .replace(/^(?:verdict|review(?:\s+(?:round|r)\s*\d+)?)\s*[:—–-]\s*/i, '')
  for (const [verdict, pattern] of REVIEW_VERDICTS) {
    const match = pattern.exec(text)
    if (match) return { verdict, subject: text.slice(match[0].length).replace(/^[*_`\]]*[\s:,.;—–-]*/, '') }
  }
  return { verdict: null, subject: subject ?? '' }
}

export function reviewVerdict(subject: string | null | undefined): ReviewVerdict | null {
  return reviewSubject(subject).verdict
}

/** The card verdicts the board reads under `## Review` (board-read.ts, VERDICT_LINE), in the case it reads them. */
export const CARD_VERDICTS = ['Approved', 'Merged', 'Closed', 'Changes requested', 'Interim', 'Rework'] as const
const CARD_VERDICT = new RegExp(`^(${CARD_VERDICTS.join('|')})\\b`, 'i')

/**
 * The verdict a bot's reply reports, read from its first body line (where the handoff asks for it, botHandoffBody),
 * then its subject; null when it names none. The body goes first: `orchestration reply` takes no subject, so a
 * reply's subject is not the bot's own words and can be a card title that starts with a verdict word. The verdict
 * comes back in the case the reader reads, so "approved" is written as an Approved line the card moves on.
 */
export function botReplyVerdict(subject: string | null | undefined, body: string | null | undefined): string | null {
  for (const raw of [(body ?? '').trim().split('\n')[0], subject]) {
    const found = CARD_VERDICT.exec((raw ?? '').trim())
    if (found) return CARD_VERDICTS.find((verdict) => verdict.toLowerCase() === found[1].toLowerCase()) ?? null
  }
  return null
}

/**
 * The states of a bot card that still waits for the bot's next reply: handed over (`working`), or after an Interim
 * reply (`interim`, Under Review), since the handoff offers Interim and the final verdict follows it. Not
 * `changes-requested`: the board's own send-back writes Changes requested with its Rework line in one write, so a bot
 * card reads `working` again, and a bot's own Changes requested reply asks the board, which hands nothing back to it.
 */
const BOT_REPLY_STATES: ReadonlySet<ItemState> = new Set<ItemState>(['working', 'interim'])

/**
 * The card a bot's reply is about, among the bot's cards that wait for its reply (BOT_REPLY_STATES: In Progress, or
 * Under Review after an Interim reply): its only one, else the one whose title the reply's subject or body names. A
 * title counts where the reply names it as a whole word run and not only inside a longer title it also names ("Add
 * login" in "Add login endpoint"). `card` is null when the bot has no such card, or when it has several and the reply
 * names none or more than one of them: the board never guesses. `candidates` are those cards, for the log.
 */
export function botReplyCard<T extends Pick<BoardItem, 'persona' | 'state' | 'title'>>(
  items: Iterable<T>,
  from: string,
  subject: string | null | undefined,
  body: string | null | undefined
): { card: T | null; candidates: T[] } {
  const candidates = [...items].filter((item) => item.persona === from && BOT_REPLY_STATES.has(item.state))
  if (candidates.length <= 1) return { card: candidates[0] ?? null, candidates }
  const plain = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim()
  const reply = plain(`${subject ?? ''}\n${body ?? ''}`)
  const wordAt = (at: number) => at >= 0 && at < reply.length && /[\p{L}\p{N}]/u.test(reply[at])
  const spans = (title: string): Array<[number, number]> => {
    const found: Array<[number, number]> = []
    for (let at = title ? reply.indexOf(title) : -1; at !== -1; at = reply.indexOf(title, at + 1)) {
      if (!wordAt(at - 1) && !wordAt(at + title.length)) found.push([at, at + title.length])
    }
    return found
  }
  const hits = candidates.map((card) => ({ card, title: plain(card.title), spans: spans(plain(card.title)) })).filter((hit) => hit.spans.length)
  const named = hits.filter((hit) =>
    hit.spans.some(([start, end]) => !hits.some((other) => other.title.length > hit.title.length && other.spans.some(([outerStart, outerEnd]) => outerStart <= start && end <= outerEnd)))
  )
  return { card: named.length === 1 ? named[0].card : null, candidates }
}

/** A branch the board made for a task (orchestra/<spec>), the only kind Approve & merge lands. */
export const isTaskBranch = (branch: string | null | undefined): boolean => /^orchestra\/[a-z0-9][a-z0-9-]*$/.test(branch ?? '')

function latestReviewBlocker(item: BoardItem, round: number, review: Pick<BoardItem, 'report'> | null | undefined) {
  if (!roundReported(item)) return 'round-not-reported'
  if (!item.reviewer || item.reviewer.round !== round || !item.reviewer.status) return 'review-not-started'
  if (item.reviewer.status !== 'completed') return 'review-not-finished'
  const verdict = reviewVerdict(review?.report?.subject)
  if (verdict === 'request-changes') return 'changes-requested'
  if (!verdict) return 'no-verdict'
  return null
}

/**
 * Returns the reason a card cannot use Approve & merge, or null when it can. The task must be Under Review in its
 * own branch, with its latest round reported (roundReported). A running review blocks the merge, and a completed
 * review must approve (with or without changes). A held rework (roundsUsedHold)
 * can be merged by the person before an extra review starts or after it fails or stops without a report.
 * `review` is the card of the latest round's review (`item.reviewer.key`), which carries its report.
 * The person decides whether to merge when the lead's triage is still running or reports a blocking item. The
 * Merge section shows the triage status.
 */
export function mergeBlocker(item: BoardItem, review: Pick<BoardItem, 'report'> | null | undefined, reviewRounds: number): string | null {
  if (item.column !== 'Under Review' || !isTaskCard(item)) return 'Only a task card in Under Review is merged.'
  if (!isTaskBranch(item.branch)) return 'The task did not run in a branch of its own (orchestra/…), so the board does not merge it.'
  const round = item.taskId ? item.olderTaskIds.length + 1 : 1
  const blocker = latestReviewBlocker(item, round, review)
  if (blocker === 'round-not-reported') return countsAsFailed(item) ? 'The latest round failed without a report.' : 'The latest round has not reported.'
  // A reported rework with no rounds left is the person's to merge.
  if (roundsUsedHold(item, reviewRounds)) return null
  switch (blocker) {
    case 'review-not-started': return `Round ${round} has no review yet.`
    case 'review-not-finished': return `The review of round ${round} has not finished.`
    case 'changes-requested': return `The review of round ${round} asks for changes.`
    case 'no-verdict': return `The review of round ${round} gave no verdict.`
    case null: return null
  }
}

/** Closing a card with a failed latest round is shown as Failed, resolved. */
export function closedWithoutMerge(state: BoardItem['state']): boolean {
  return state === 'closed' || state === 'failed-resolved'
}

/**
 * Why a card has no Full report yet, or null when it has one: its latest round reported and the review of that round
 * approves (Approve, or Approve with changes), it is Done · Merged, or it was closed with a reported round.
 * After a failed or stopped review, the Full report waits for a new approving review, merge or closure.
 * `review` is the card of the latest round's review (`item.reviewer.key`), which carries its report subject.
 */
export function cardReportBlocker(item: BoardItem, review: Pick<BoardItem, 'report'> | null | undefined): string | null {
  if (!isTaskCard(item)) return `"${item.title}" is not a task card, so it has no Full report.`
  if (item.column === 'Done') {
    // The board records Merged only after work starts. The verdict outlasts the task IDs Orca lists.
    if (item.state === 'merged') return null
    if (!closedWithoutMerge(item.state)) return `"${item.title}" is Done · ${item.label}: its Full report appears once it is Merged or Closed.`
    const reported = item.rounds?.some((round) => roundReported(round)) || roundReported(item)
    return reported ? null : `"${item.title}" has no reported round, so its Full report would be empty.`
  }
  const round = item.taskId ? item.olderTaskIds.length + 1 : 1
  if (item.column === 'Backlog') return `"${item.title}" has not started, so it has no round to report.`
  if (item.column === 'In Progress') return `"${item.title}" is still working on round ${round}: its Full report appears once that round has reported and its review approves.`
  switch (latestReviewBlocker(item, round, review)) {
    case 'round-not-reported': return `Round ${round} has not reported, so there is nothing to report yet.`
    case 'review-not-started': return `Round ${round} has no review yet: its Full report appears once its review approves.`
    case 'review-not-finished':
      return countsAsFailed(item.reviewer)
        ? `The review of round ${round} stopped without a verdict: its Full report appears once a new review of the round approves, or once the card is Merged or Closed.`
        : `The review of round ${round} has not finished: its Full report appears once it delivers a verdict.`
    case 'changes-requested': return `The review of round ${round} asks for changes: its Full report appears once the next round is done and reviewed.`
    case 'no-verdict': return `The review of round ${round} gave no verdict, so its Full report is not ready.`
    case null: return null
  }
}

/** Whether the board can build the card's Full report (see cardReportBlocker). */
export function cardReportAvailable(item: BoardItem, review: Pick<BoardItem, 'report'> | null | undefined): boolean {
  return cardReportBlocker(item, review) === null
}

/**
 * What the Merge section shows of an "Approve with changes" review: its subject and the first lines of its findings,
 * or null for any other verdict. The snapshot's review card has no report body (lightItem), so the body comes from
 * the card's details (`board.item`'s reviewTasks), where it sits on the report or, once moved there, its latest round.
 */
export function approveWithChanges(review: Pick<BoardItem, 'key' | 'report'> | null | undefined, detailReviews: BoardItem[] | undefined, lines = 4): { subject: string; findings: string[] } | null {
  if (!review || reviewVerdict(review.report?.subject) !== 'approve-with-changes') return null
  const full = detailReviews?.find((entry) => entry.key === review.key)
  const body = full?.report?.body || full?.rounds?.at(-1)?.report?.body || review.report?.body || ''
  const findings = body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, lines)
  return { subject: review.report?.subject ?? '', findings }
}

export const VERDICT_LABEL: Record<ReviewVerdict, string> = {
  approve: 'Approve',
  'approve-with-changes': 'Approve with changes',
  'request-changes': 'Request changes'
}

/**
 * The note that hands a review back to its worker: a line naming the reviewer and the round, then the review's
 * subject and its full body.
 */
export function reviewHandbackNote(review: { reviewer: string; round: number; subject: string | null | undefined; body: string | null | undefined }): string {
  return [`${review.reviewer}'s review of round ${review.round}:`, (review.subject ?? '').trim(), (review.body ?? '').trim()].filter(Boolean).join('\n\n')
}

const PERSON = 'user'
const BOARD_AUTHOR = / via Orchestra Board$/
/** Who the board writes a line of the person's as (Changes requested, Send back, a verdict). */
export const PERSON_AUTHOR = `${PERSON} via Orchestra Board`

function boardAuthorName(by: string): string | null {
  return BOARD_AUTHOR.test(by) ? by.replace(BOARD_AUTHOR, '') : null
}

/**
 * Who writes the lines of a round the board sends back by itself: "<reviewer> via Orchestra Board". The board
 * controls the name it puts there, so the line reads back as the reviewer's: "(" and ")" go, which would end the
 * author early, and a name that reads as the person's ("user") gives way to the agent id ("agent <id>" when that
 * reads as the person's too).
 */
export function boardAuthor(reviewer: { id: string; name: string }): string {
  const clean = (text: string) => text.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim()
  const isPerson = (text: string) => !text || text.toLowerCase() === PERSON
  const name = clean(reviewer.name)
  const id = clean(reviewer.id)
  const who = !isPerson(name) ? name : !isPerson(id) ? id : `agent ${id || 'unknown'}`
  return `${who} via Orchestra Board`
}

/** Whether a Changes requested entry is one the board wrote by itself for a reviewer (boardAuthor), not the person's. */
function isAutomatic(entry: ReviewEntry): boolean {
  if (entry.head !== 'Changes requested' || !entry.by) return false
  const name = boardAuthorName(entry.by)
  return name !== null && name.trim().toLowerCase() !== PERSON
}

/**
 * What a hand-back note's first line names ("B's review of round 1:", "C's triage of round 1: these items block the
 * merge."): who, a review or a lead's triage, and the round. Null for a note of the person's own.
 */
const handbackOf = (entry: ReviewEntry): { who: string; kind: 'review' | 'triage'; round: number } | null => {
  const named = /^(.*)'s (review|triage) of round (\d+):/.exec(entry.note.split('\n')[0])
  return named ? { who: named[1].trim(), kind: named[2] as 'review' | 'triage', round: Number(named[3]) } : null
}

/** Who wrote a send-back, as the card's Full report names them. */
export function sendBackWho(entry: ReviewEntry): string {
  const by = entry.by?.trim()
  if (!by || by === PERSON_AUTHOR || by.toLowerCase() === PERSON) return 'you'
  const name = boardAuthorName(by)
  if (name === null) return by
  return `the board, for ${name}'s ${handbackOf(entry)?.kind ?? 'review'}`
}

/** The round a hand-back note names, or null for a note of the person's own. */
const handbackRound = (entry: ReviewEntry) => handbackOf(entry)?.round ?? null

/** Whether a hand-back's note is a lead's triage, not a review's. */
const isTriageHandback = (entry: ReviewEntry) => handbackOf(entry)?.kind === 'triage'

/**
 * Whether a round start is a review round the board sent back by itself: a review's hand-back the board signed for an
 * agent. A lead's blocking send-back is the lead's merge gate, not a review round: Review rounds never counts it.
 */
const isReviewRound = (entry: ReviewEntry) => isAutomatic(entry) && !isTriageHandback(entry)

/**
 * The card's Changes requested entries that each started a round, oldest first. A hand-back whose start failed and
 * was written again (the person's Send back of the same review) names the same round as the one after it: only the
 * later one counts. The hold (roundsUsedHold), the board's own send-backs (automaticRounds) and
 * the lead's (leadSendBacks) all read this list, so they never disagree on the rounds used.
 */
export function roundStarts(lines: string[]): ReviewEntry[] {
  const asked = reviewEntries(lines).filter((entry) => entry.head === 'Changes requested')
  return asked.filter((entry, index) => {
    const named = handbackRound(entry)
    return named === null || index === asked.length - 1 || named !== handbackRound(asked[index + 1])
  })
}

/**
 * Whether the card's `## Review` lines hold a hand-back: a Changes requested line the board, or a lead for its triage,
 * wrote by itself, not the person's own note. `reviewRoundsText` and the Reviewer row both read it.
 */
const hadHandback = (lines: string[]) => roundStarts(lines).some((entry) => handbackOf(entry))

/**
 * How many review rounds the board sent back to the worker by itself, from the card's `## Review` lines (roundStarts):
 * a review's hand-backs only. A lead's triage hand-back is no review round (leadSendBacks counts it).
 */
export function automaticRounds(lines: string[]): number {
  return roundStarts(lines).filter(isReviewRound).length
}

/**
 * The name a hand-back's signer goes by now: the name of the team's agent the signed name resolves to (namedAgent,
 * following `renamed`), else the name as signed.
 */
function signerName(signed: string, agents: Agent[], renamed?: RenameMap): string {
  return namedAgent(signed, agents, renamed)?.name ?? signed
}

/**
 * The send-backs the board made by itself for the card's lead's triage, oldest first: the lead's current name (the
 * team's agent the signed name resolves to, else the name as signed) and the triaged round. The board makes one per
 * card; a card sent back under an older rule may hold more. The person's Send back with the lead's reasons is not one
 * of them.
 */
export function leadSendBacks(lines: string[], agents: Agent[] = [], renamed?: RenameMap): Array<{ lead: string; round: number }> {
  return roundStarts(lines)
    .filter((entry) => isAutomatic(entry) && isTriageHandback(entry))
    .map((entry) => ({ lead: handbackSigner(entry, agents, renamed), round: handbackRound(entry) ?? 0 }))
}

function handbackSigner(entry: ReviewEntry, agents: Agent[], renamed?: RenameMap): string {
  const signed = (entry.by ?? '').replace(BOARD_AUTHOR, '').trim()
  return signerName(signed, agents, renamed)
}

/**
 * What round `round` had to fix when a lead's triage sent the card back (the board's send-back, or the person's Send
 * back with the lead's reasons): the lead's current name (the team's agent the note's name resolves to, else the name
 * as the note gives it), the triaged round and the blocking items of the note. Null for any other round.
 */
export function roundTriageFix(lines: string[], round: number, agents: Agent[], renamed: RenameMap): { lead: string; round: number; items: string[] } | null {
  if (round < 2) return null
  const started = roundStarts(lines)[round - 2]
  const named = started ? handbackOf(started) : null
  if (!started || named?.kind !== 'triage') return null
  const items = started.note
    .split('\n')
    .slice(1)
    .map((line) => line.trim().replace(/^\d+[.)]\s*/, ''))
    .filter(Boolean)
  return { lead: signerName(named.who, agents, renamed), round: named.round, items }
}

/**
 * What the card details say under the reviewer status of a task card that has had a review: the review rounds used
 * (the review hand-backs the board made by itself) of the setting, then each send-back for the lead's triage, which
 * used no review round. Empty for any other card. The reader names a reviewer only for a review of the current round,
 * so a card in a later round, reworking or waiting for its next review, shows it by the hand-backs its lines hold: a
 * review's, or a triage's (a triage follows an approving review).
 */
export function reviewRoundsText(item: BoardItem, reviewRounds: number, agents: Agent[] = [], renamed?: RenameMap): string[] {
  if (!isTaskCard(item)) return []
  const lines = item.review?.lines ?? []
  if (!item.reviewer && !hadHandback(lines)) return []
  return [
    `Review rounds: ${automaticRounds(lines)} of ${reviewRoundsOf(reviewRounds)} used`,
    ...leadSendBacks(lines, agents, renamed).map((sent) => `Went back once for ${sent.lead}'s triage of round ${sent.round}, not as a review round`)
  ]
}

/** Whether the board sent the card's last Changes requested by itself (so the next review goes to the same reviewer). */
export function lastRoundAutomatic(lines: string[]): boolean {
  const last = reviewEntries(lines)
    .filter((entry) => entry.head === 'Changes requested')
    .pop()
  return Boolean(last && isAutomatic(last))
}

/**
 * A `Steer` line under `## Review`: an update to the task sent to its running worker (task.steer). It is neither a
 * verdict nor a round: the reader's verdictOf (board-read.ts) does not read it, and it counts toward no review round.
 */
export const STEER_HEAD = 'Steer'

/**
 * Why a card's worker cannot be steered now, with the right way instead; null when it can. Steer is for a task card
 * whose worker is still on it: In Progress and working, paused (an idle turn or a usage limit), or Blocked with no
 * decision gate (its dispatch is still on the task, for example after it escalated). A worker the board stopped, or
 * one that is not answering, is retried first; a decision gate is answered through the gate.
 */
export function steerRefusal(item: Pick<BoardItem, 'title' | 'column' | 'state' | 'label' | 'taskId' | 'attention' | 'specFile' | 'reviews' | 'consults' | 'triages'>): string | null {
  const title = `"${item.title}"`
  if (!isTaskCard(item)) return `${title} is not a task card: only a task's own worker is steered, never a review, a consult or a triage.`
  if (item.column === 'Done') return `${title} is done: there is nothing to steer.`
  if (item.column === 'Under Review') return `${title} is under review: its worker has reported. Send it back with a note instead.`
  if (!item.taskId) return `${title} has not started: edit its spec instead.`
  if (item.column === 'Backlog') return `${title} waits in Orca's queue and its worker has not started: steer it once it works.`
  const mark = item.attention
  if (mark && (mark.kind === 'stopped' || mark.kind === 'silent')) return `${title}'s worker is not running (${item.label}): retry it first, then steer it.`
  if (item.state === 'working' || item.state === 'blocked-no-gate' || mark?.kind === 'paused') return null
  if (item.state === 'blocked') return `${title}'s worker waits on a decision gate (${item.label}): resolve the gate first, then steer it, or put the update in the gate's answer.`
  return `${title}'s worker is not running (${item.label}), so there is nothing to steer.`
}

/** The card's `Steer` entries in a round: round 1 runs until the first Rework line, and each Rework opens the next. */
export function roundSteers(lines: string[], round: number): ReviewEntry[] {
  let current = 1
  const found: ReviewEntry[] = []
  for (const entry of reviewEntries(lines)) {
    if (entry.head === 'Rework') current += 1
    else if (entry.head === STEER_HEAD && current === round) found.push(entry)
  }
  return found
}

/** Who sent a steer, as History names them: You for the person's line, else the agent who signed it. */
export function steerAuthor(by: string | null, agents: Agent[] = []): string {
  const who = (by ?? '').replace(BOARD_AUTHOR, '').trim()
  if (!who || who.toLowerCase() === PERSON) return 'You'
  return agents.find((agent) => agent.id === who)?.name ?? who
}

/** Settings → Decisions → Review rounds: the fewest and the most review rounds the board runs by itself. */
export const MIN_REVIEW_ROUNDS = 1
export const MAX_REVIEW_ROUNDS = 5

/**
 * A Review rounds value as the board uses it: a whole number clamped to 1 to 5 (0 or below reads as 1, above 5 as
 * 5); a missing value or one that is no whole number reads as `fallback`.
 */
export function reviewRoundsOf(value: unknown, fallback = MIN_REVIEW_ROUNDS): number {
  const rounds = value === undefined || value === null || value === '' ? Number.NaN : Number(value)
  return Math.min(MAX_REVIEW_ROUNDS, Math.max(MIN_REVIEW_ROUNDS, Number.isInteger(rounds) ? rounds : fallback))
}

/** Settings → Decisions → Max concurrent workers: the fewest, the most, and what a team that never set it gets. */
export const MIN_MAX_WORKERS = 1
export const MAX_MAX_WORKERS = 10
export const DEFAULT_MAX_WORKERS = 3

/**
 * A Max concurrent workers value as the board uses it: a whole number from 1 to 10; anything else (missing, 0, 11, 2.5,
 * text) reads as the default, 3, so a team.json written before the setting gets the limit without doing anything.
 */
export function maxWorkersOf(value: unknown): number {
  const workers = typeof value === 'number' ? value : Number.NaN
  return Number.isInteger(workers) && workers >= MIN_MAX_WORKERS && workers <= MAX_MAX_WORKERS ? workers : DEFAULT_MAX_WORKERS
}

export const MIN_CHECK_MINUTES = 1
export const MAX_CHECK_MINUTES = 240
export const DEFAULT_CHECK_MINUTES = 20

/** A whole number of minutes in range, or the default for a missing or invalid setting. */
export function checkMinutesOf(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_CHECK_MINUTES && value <= MAX_CHECK_MINUTES ? value : DEFAULT_CHECK_MINUTES
}

/** "1st", "2nd", "3rd", "11th": a place in the worker-slot queue. */
export function ordinal(place: number): string {
  const tens = place % 100
  const suffix = tens >= 11 && tens <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][place % 10] ?? 'th')
  return `${place}${suffix}`
}

/** Why a queued card stands where it does, as its Next step says it; null when it queues at its own priority and age. */
export function slotReason(slot: WorkerSlot): string | null {
  if (slot.as) return `Queued as ${slot.as.priority}: ${slot.as.title} waits for it.`
  if (slot.ahead) return `Ahead in line: ${slot.waiting} ${slot.waiting === 1 ? 'card waits' : 'cards wait'} for it.`
  return null
}

/** Start next…'s slot line: "1 of 3 workers busy: 2 free". */
export function slotLine(slots: { busy: number; max: number; free: number }): string {
  return `${slots.busy} of ${slots.max} workers busy: ${slots.free} free`
}

/**
 * What Start next…'s button does with `ticked` cards and `free` slots: the first `start` start at once, the other
 * `queue` join the worker queue. Its label: "Start 2", "Start 3, queue 2", "Queue 2"; "Start" with nothing ticked.
 */
export function startNextPlan(ticked: number, free: number): { start: number; queue: number; label: string } {
  const start = Math.min(ticked, Math.max(0, free))
  const queue = ticked - start
  const label = start && queue ? `Start ${start}, queue ${queue}` : queue ? `Queue ${queue}` : start ? `Start ${start}` : 'Start'
  return { start, queue, label }
}

/** The rows Start next… ticks when it opens: the first cards that have a worker, as many as there are free slots. */
export function firstTicks(cards: Pick<ReadyCard, 'key' | 'agent'>[], free: number): string[] {
  return cards.filter((card) => card.agent).slice(0, Math.max(0, free)).map((card) => card.key)
}

/** A queued card's place after its label, as its card and `orchestra-board board` show it: " · 2nd in line"; '' for any other card. */
export function slotPlace(item: Pick<BoardItem, 'slot'>): string {
  return item.slot?.place ? ` · ${ordinal(item.slot.place)} in line` : ''
}

/** Where a queued card stands, as Start next… and `orchestra-board ready` say it: "queued by you, 2nd in line". */
export function queuedPlace(slot: WorkerSlot): string {
  if (slot.checkout) return 'queued by you: waits for a clean checkout'
  return `${slot.byYou ? 'queued by you' : 'queued'}, ${ordinal(slot.place)} in line`
}

/** A Start next… row's priority as queued: "P1", or "P3 · as P1 for Ship the release" when it took a higher one. */
export function readyPriority(card: Pick<ReadyCard, 'ownPriority' | 'as'>): string {
  const own = card.ownPriority === '-' ? 'No priority' : card.ownPriority
  return card.as ? `${own} · as ${card.as.priority} for ${card.as.title}` : own
}

/** What a Review rounds number runs, as Settings says it: "2: review → rework → review → rework → waits for you." */
export function reviewRoundsFlow(reviewRounds: number): string {
  const rounds = reviewRoundsOf(reviewRounds)
  return `${rounds}: ${Array.from({ length: rounds }, () => 'review → rework').join(' → ')} → waits for you.`
}

/**
 * A held rework (roundsUsedHold): the reworked `round`, the `reviewed` round whose review asked for it, the reviewer's
 * current name (the team's agent the signed name resolves to, else the name as signed), and the setting.
 */
export type RoundsHold = { round: number; reviewed: number; reviewer: string; rounds: number }

/**
 * A reported card whose review the board holds because its review rounds are used up: the worker reported the
 * rework of a review the board sent back by itself, and that send-back was the last of the `reviewRounds` rounds
 * (Settings → Decisions → Review rounds). The board starts no review of it; the card waits for the person, who may
 * start one more review, Approve & merge, or Send back. Null for any other card: a first report, a report after the
 * board's own send-back with rounds left, a report after the person's Send back (never counted: it is reviewed as
 * Start reviews says), and a report after a send-back for the lead's triage (no review round: always reviewed).
 * An extra review lifts the hold while it runs and once it completes. A failed or stopped review restores the hold.
 * A round whose worker reported it as failed (reportedFailed) is not held: it waits for its review like any round
 * reported as failed, and Approve & merge runs only once that review approves.
 */
export function roundsUsedHold(item: BoardItem, reviewRounds: number, agents: Agent[] = [], renamed?: RenameMap): RoundsHold | null {
  if (!item.taskId || item.column !== 'Under Review' || !isTaskCard(item) || item.status !== 'completed') return null
  const round = item.olderTaskIds.length + 1
  if (round < 2) return null
  const currentReview = item.reviewer?.round === round ? item.reviewer : null
  const unreviewed = item.state === 'not-reviewed' && !currentReview?.status
  const reviewStopped = item.state === 'reviewing' && countsAsFailed(currentReview)
  if (!unreviewed && !reviewStopped) return null
  const starts = roundStarts(item.review?.lines ?? [])
  // A newer send-back (the person's Send back whose round the board does not see yet) does not lift the hold of the
  // round the board shows.
  const index = Math.min(round - 2, starts.length - 1)
  const started = starts[index]
  // A round the lead's triage sent back is always reviewed: the triage reads, and the review is the only code review.
  if (!started || !isReviewRound(started)) return null
  const rounds = reviewRoundsOf(reviewRounds)
  if (starts.slice(0, index + 1).filter(isReviewRound).length < rounds) return null
  return { round, reviewed: round - 1, reviewer: handbackSigner(started, agents, renamed), rounds }
}

/** How the card says a held rework (roundsUsedHold): "Reworked after B's review of round 1; not reviewed again (Review rounds: 1)". */
export const roundsHoldText = (hold: RoundsHold) =>
  `Reworked after ${hold.reviewer}'s review of round ${hold.reviewed}; not reviewed again (Review rounds: ${hold.rounds})`

/** How the Merge section says it: "Round 2 reworked B's review of round 1 and was not reviewed again (Review rounds: 1)". */
export const roundsHoldMergeText = (hold: RoundsHold) =>
  `Round ${hold.round} reworked ${hold.reviewer}'s review of round ${hold.reviewed} and was not reviewed again (Review rounds: ${hold.rounds})`

/** The failed extra review of a held round, shown alongside the hold in Next step and Merge. */
export function heldReviewFailureText(
  hold: RoundsHold | null, item: BoardItem, review: BoardItem | null | undefined, agents: Agent[]
): string | null {
  const current = item.reviewer
  if (!hold || !current || current.round !== hold.round || !countsAsFailed(current)) return null
  const reviewer = personaName(current.persona, agents)
  const failure = reviewFailureReportText(current.key, reviewer, review)
  return failure ? withSentenceStop(failure) : `${reviewer}'s review of round ${hold.round} stopped.`
}

/** A note as `## Review` keeps it: lines trimmed, runs of spaces as one, blank lines gone. */
const noteText = (note: string) =>
  note
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .join('\n')

/** The last hand-back pair when its Changes requested has this note. */
function matchingSendBack(entries: ReviewEntry[], note: string): { asked: ReviewEntry; rework: ReviewEntry } | null {
  // A steer sent meanwhile is no part of the hand-back.
  const [asked, rework] = entries.filter((entry) => entry.head !== STEER_HEAD && entry.head !== REPLACES_HEAD && entry.head !== NOW_WAITS_HEAD).slice(-2)
  if (asked?.head !== 'Changes requested' || rework?.head !== 'Rework' || noteText(asked.note) !== noteText(note)) return null
  return { asked, rework }
}

/**
 * Whose hand-back the card's last `## Review` entries are, when they are this very one (Changes requested with
 * `note`, then its Rework) and the worker's start did not happen (Orca was unreachable), so only the start is left:
 * 'board' when the board wrote them by `by`, 'person' when the person sent back the same review or triage. Else null.
 * automaticSendBack, triageSendBack, and reworkCard (for a board review or triage planned from an older read) rely
 * on the board's notes naming the round, so only that round's unedited prefilled note matches.
 */
export function sendBackPending(lines: string[], note: string, by: string): 'board' | 'person' | null {
  const pair = matchingSendBack(reviewEntries(lines), note)
  if (!pair) return null
  return pair.asked.by === by ? 'board' : pair.asked.by === PERSON_AUTHOR ? 'person' : null
}

/**
 * Whether the person's matching pair is the current round's hand-back whose start did not happen: both its lines
 * are at or after the minute the round's worker started (review times have minute precision), and the card holds
 * more `Changes requested` entries than the launch copy, so the worker never received it. The count covers every
 * such pair, also one written minutes later, even when the note is identical or the card's brief has since been
 * edited.
 */
export function personSendBackPending(lines: string[], note: string, launchLines: string[], startedAt: number | null): boolean {
  const entries = reviewEntries(lines)
  const pair = matchingSendBack(entries, note)
  if (pair?.asked.by !== PERSON_AUTHOR || pair.rework.by !== PERSON_AUTHOR || startedAt === null) return false
  const { asked, rework } = pair
  const startMinute = Math.floor(startedAt / 60_000) * 60_000
  if (asked.when === null || rework.when === null || asked.when < startMinute || rework.when < startMinute) return false
  const isRequest = (entry: ReviewEntry) => entry.head === 'Changes requested'
  return entries.filter(isRequest).length > reviewEntries(launchLines).filter(isRequest).length
}

/**
 * How two reviews of one round compare by when they were started: a started review after one not started, then the
 * later Orca task (`createdAt`), 0 when they tie or either time is unknown. The spec name breaks such a tie.
 */
export function reviewStartOrder(a: Pick<BoardItem, 'taskId' | 'createdAt'>, b: Pick<BoardItem, 'taskId' | 'createdAt'>): number {
  const started = Number(Boolean(a.taskId)) - Number(Boolean(b.taskId))
  if (started) return started
  if (!a.taskId || !b.taskId || !a.createdAt || !b.createdAt) return 0
  return a.createdAt === b.createdAt ? 0 : a.createdAt < b.createdAt ? -1 : 1
}

/**
 * A card's review of a round, as the reader links it (board-read.ts, findSpecItem): the review whose `**Reviews:**` line
 * names the card's spec file, without regard to letter case, or names a file no item has any more under the agent's new
 * ID that `renamed` moves (renamedSpecFile, for a review already in Orca when its agent was renamed). A file still on the
 * board stays the card it names, so a card left under an agent's old ID keeps its reviews. Among a round's reviews a
 * started one comes before one not started, then the one started last (its Orca task created last), the later spec name
 * breaking a tie. Null when the card has none.
 */
export function reviewOfRound(
  item: Pick<BoardItem, 'specFile'>, items: Iterable<BoardItem>, round: number, renamed: RenameMap = {}
): BoardItem | null {
  if (!item.specFile) return null
  const all = [...items]
  const target = item.specFile.toLowerCase()
  const present = new Set(all.flatMap((entry) => (entry.specFile ? [entry.specFile.toLowerCase()] : [])))
  const reviews = all.filter((entry) => {
    if (!entry.reviews || entry.reviewRound !== round || entry.persona === '-') return false
    const named = entry.reviews.toLowerCase()
    return named === target || (!present.has(named) && renamedSpecFile(entry.reviews, renamed)?.toLowerCase() === target)
  })
  reviews.sort((a, b) => reviewStartOrder(a, b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return reviews.pop() ?? null
}

/** The agent who reviewed a round of a card (reviewOfRound), or null when its review is not read. */
export function roundReviewerId(item: BoardItem, items: Iterable<BoardItem>, round: number, renamed: RenameMap = {}): string | null {
  return reviewOfRound(item, items, round, renamed)?.persona ?? null
}

/**
 * The round a card's current review stands for, when the card is a reported task in Under Review with no verdict of
 * the person's and `review` is its completed review; null otherwise. automaticSendBack, triagePlan and
 * reviewChangesWait share it, so the three never read a card differently.
 */
function reportedReviewRound(item: BoardItem, review: BoardItem | null | undefined): { round: number; review: BoardItem } | null {
  if (item.column !== 'Under Review' || !isTaskCard(item) || item.persona === '-') return null
  if (!roundReported(item) || item.review?.verdict) return null
  const round = item.taskId ? item.olderTaskIds.length + 1 : 1
  if (!review || !item.reviewer || item.reviewer.key !== review.key || item.reviewer.round !== round || review.status !== 'completed') return null
  return { round, review }
}

/**
 * Whether the board sends the card's current review back to its worker by itself (Settings → Decisions → Review
 * rounds), and with which note and author. Only a task card in Under Review whose worker reported (roundReported), with no
 * verdict of the person's, whose review of this round completed with request changes or approve with changes, and
 * while fewer automatic rounds than `reviewRounds` (1 to 5, reviewRoundsOf) have run. Anything else waits for the
 * person: approve, an unclear verdict, rounds used up, and every Merged. The rework of the last round is not
 * reviewed again (roundsUsedHold). `pending`: the lines of this hand-back are written already and only the
 * worker's start is left (sendBackPending); they do not count as a round used. A pending hand-back of the person's
 * (Send back with the review) is the person's decision: it is retried whatever the verdict and the rounds used, and
 * its lines stay the person's.
 */
export function automaticSendBack(
  item: BoardItem,
  review: BoardItem | null | undefined,
  reviewRounds: number,
  reviewer: { id: string; name: string }
): { note: string; by: string; pending: boolean } | null {
  const current = reportedReviewRound(item, review)
  if (!current) return null
  const lines = item.review?.lines ?? []
  const note = reviewHandbackNote({ reviewer: reviewer.name, round: current.round, subject: current.review.report?.subject, body: current.review.report?.body })
  const by = boardAuthor(reviewer)
  const pending = sendBackPending(lines, note, by)
  if (pending === 'person') return { note, by: PERSON_AUTHOR, pending: true }
  const verdict = reviewVerdict(current.review.report?.subject)
  if (verdict !== 'request-changes' && verdict !== 'approve-with-changes') return null
  if (automaticRounds(lines) - (pending ? 1 : 0) >= reviewRoundsOf(reviewRounds)) return null
  return { note, by, pending: pending === 'board' }
}

// ── The lead's triage ──────────────────────────────────────────────────────────────────────────────────────────

/** A heading-like line that opens a report's Follow-ups section: `## Follow-ups`, `**Follow-ups**`, `Follow-ups:`, `5. Follow-ups`. */
const FOLLOW_UPS_HEADING = /^\s*(?:#{1,6}\s*)?(\d+[.)]\s*)?(?:\*\*)?\s*follow[\s-]?ups?\s*(?:\*\*)?\s*:?\s*(?:\*\*)?\s*:?\s*(.*)$/i
/** A numbered line that reads as the next section of a numbered report ("6. **Questions**", "6. Questions/blockers"). */
const NUMBERED_SECTION = /^\s{0,3}\d+[.)]\s+(?:\*\*[^*\n]+\*\*:?|[A-Z][\w /&,-]{0,40}:?)\s*$/
/** What says a section holds nothing: "None", "None.", "None new.", "N/A", "-", "Nothing", "No follow-ups", "No new follow-ups". */
const NOTHING = /^(?:none(?:\s+new)?|n\/a|na|nothing(?:\s+new)?|no\s+(?:new\s+)?follow[\s-]?ups?|-|—|–)\s*[.!]?\s*$/i

/**
 * The items under a report's **Follow-ups** heading (out-of-scope work, risks and ideas), one per list item or per
 * line. The heading is matched loosely, since agents' own prompts shape their reports; the section ends at the next
 * heading-like line. "None", "N/A" and "-" are no items.
 */
export function followUps(body: string | null | undefined): string[] {
  const lines = (body ?? '').replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex((line) => {
    const match = FOLLOW_UPS_HEADING.exec(line)
    // A heading, not a sentence that starts with the word: nothing after it, or only what follows its colon.
    return Boolean(match) && (!match?.[2] || /follow[\s-]?ups?\s*(?:\*\*)?\s*:/i.test(line))
  })
  if (start < 0) return []
  const heading = FOLLOW_UPS_HEADING.exec(lines[start]) as RegExpExecArray
  const numbered = Boolean(heading[1])
  const items: string[] = []
  const add = (text: string) => {
    const clean = text.replace(/^[`*_]+|[`*_]+$/g, '').trim()
    if (clean && !NOTHING.test(clean)) items.push(text.trim())
  }
  if (heading[2]?.trim()) add(heading[2])
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue
    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) break
    if (ANY_HEADING.test(line) && !LIST_START.test(line)) break
    if (numbered && NUMBERED_SECTION.test(line)) break
    if (LIST_START.test(line) || !items.length || !/^\s{2,}/.test(line)) add(line.replace(LIST_START, ''))
    else items[items.length - 1] = `${items[items.length - 1]} ${line.trim()}`
  }
  return items
}

/** A review's tagged finding: `[spec] high · src/x.ts:42 · <scenario>` (REVIEW_FINDINGS), in a list or not, in backticks or not. */
const FINDING = /^\s*(?:[-*+]|\d+[.)])?\s*`?\s*\[(?:spec|standards)\]/i

/**
 * A tagged line that only says its axis found nothing: after the tag it starts with "none", "none new", "nothing",
 * "nothing new", "n/a" or "no finding(s)", and those words end the line or a full stop, exclamation mark, colon,
 * semicolon, middle dot or dash follows them. A line that also holds a severity (high, medium, low as a whole word)
 * or a file with a line number is a finding all the same, as is one where the words continue as a sentence
 * ("None of the new tests …"): one line too many is the safer error, and a file name without a line number does not
 * keep the line, since such lines often list the documents looked for.
 */
const NOTHING_FINDING = /^\[(?:spec|standards)\]\s*(?:none(?:\s+new)?|nothing(?:\s+new)?|n\/a|no\s+findings?)(?:\s*(?:[.!:;·—–-])|$)/i
const FINDING_SEVERITY = /\b(?:high|medium|low)\b/i
const FINDING_FILE_LINE = /\S*[./\\]\S*:\d+\b/

/** A finding's text without the backticks around its tag, also when only the tag is in backticks, and without a list mark. */
function findingText(line: string): string {
  return line
    .replace(LIST_START, '')
    .trim()
    .replace(/^`\s*/, '')
    .replace(/^(\[(?:spec|standards)\])`/i, '$1')
    .replace(/`$/, '')
    .trim()
}

/**
 * The tagged findings of a review, one line each, as the review spec asks for them. A tagged line that says it
 * found nothing (`[spec] None.`, `[standards] None. <what it looked at>`) is no finding and is left out, as
 * decided in NOTHING_FINDING.
 */
export function reviewFindings(body: string | null | undefined): string[] {
  return (body ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => FINDING.test(line))
    .map(findingText)
    .filter((text) => !(NOTHING_FINDING.test(text) && !FINDING_SEVERITY.test(text) && !FINDING_FILE_LINE.test(text)))
}

/**
 * What a task leaves over once its review approves: `follow-up` (the worker's or the reviewer's Follow-ups),
 * `finding` (an approving review's advisory finding), `changes` (what an approve-with-changes review asks for, which
 * did not go back to the worker by itself).
 */
export type LeftOver = { from: 'report' | 'review'; kind: 'follow-up' | 'finding' | 'changes'; text: string }

/**
 * Everything an approved round leaves over, in the order the triage lists it. An approve-with-changes review's
 * findings are the changes it asks for (or, with none tagged, the verdict itself is one item); `ranOut` says they did
 * not go back because the review rounds are used up (Settings → Decisions → Review rounds). A plain approve's findings are advisory.
 * A review's follow-up that repeats an item stays here: collectLeftOvers lists it once, with both writers.
 */
export function leftOvers(input: { report: string | null | undefined; review: { subject: string | null | undefined; body: string | null | undefined }; ranOut: boolean }): LeftOver[] {
  const verdict = reviewVerdict(input.review.subject)
  const items: LeftOver[] = followUps(input.report).map((text) => ({ from: 'report', kind: 'follow-up', text }))
  const findings = reviewFindings(input.review.body)
  const why = input.ranOut ? ' (they did not go back to the worker: the review rounds are used up)' : ''
  if (verdict === 'approve-with-changes') {
    if (findings.length) items.push(...findings.map((text) => ({ from: 'review' as const, kind: 'changes' as const, text: `${text} — asked by the review${why}` })))
    else items.push({ from: 'review', kind: 'changes', text: `The review approves with changes: ${(input.review.subject ?? '').trim()}${why}` })
  } else items.push(...findings.map((text) => ({ from: 'review' as const, kind: 'finding' as const, text })))
  return [...items, ...reviewFollowUps(input.review.body)]
}

/** A review's Follow-ups, without a tagged finding written among them (it is a finding, listed as one). */
function reviewFollowUps(body: string | null | undefined): LeftOver[] {
  return followUps(body)
    .filter((text) => !FINDING.test(text))
    .map((text) => ({ from: 'review', kind: 'follow-up', text }))
}

/** Who wrote an item the triage lists: the agent's name, the round, and what the item was there. */
export type LeftOverSource = { who: string; round: number; kind: LeftOver['kind'] }

/** One item of a triage: its text as first written, and every agent that wrote it word for word. */
export type TriageEntry = { text: string; sources: LeftOverSource[] }

/**
 * An earlier round of a card, as the triage collects its follow-ups: its worker and the worker's report (the saved full
 * report when the body lists no Follow-ups), and the review that stood for the round.
 */
export type EarlierRound = { round: number; worker: string; report: string | null; review: { who: string; body: string | null } | null }

/** One round's left-overs with who wrote them: the round's worker for the report's, its reviewer for the review's. */
export type RoundLeftOvers = { round: number; worker: string; reviewer: string; items: LeftOver[] }

/** Text compared word for word: whitespace and case aside. */
const sameWords = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * The triage's items from the left-overs of every round, oldest round first: an item written again word for word, by
 * anyone in any round, is listed once and keeps every agent that wrote it. Items alike in other words stay apart: the
 * lead groups them.
 */
export function collectLeftOvers(rounds: RoundLeftOvers[]): TriageEntry[] {
  const entries: TriageEntry[] = []
  const byWords = new Map<string, TriageEntry>()
  for (const round of rounds) {
    for (const item of round.items) {
      const source: LeftOverSource = { who: item.from === 'report' ? round.worker : round.reviewer, round: round.round, kind: item.kind }
      const found = byWords.get(sameWords(item.text))
      if (!found) {
        const entry = { text: item.text, sources: [source] }
        byWords.set(sameWords(item.text), entry)
        entries.push(entry)
      } else if (!found.sources.some((had) => had.who === source.who && had.round === source.round && had.kind === source.kind)) found.sources.push(source)
    }
  }
  return entries
}

/** What an earlier round leaves for the triage: its follow-ups only (its review's findings went back, or were that review's). */
function earlierLeftOvers(round: EarlierRound): RoundLeftOvers {
  const items: LeftOver[] = [...followUps(round.report).map((text) => ({ from: 'report' as const, kind: 'follow-up' as const, text })), ...reviewFollowUps(round.review?.body)]
  return { round: round.round, worker: round.worker, reviewer: round.review?.who ?? '', items }
}

/** Whether a team's lead triages: the setting is on and the lead is an active agent with a CLI the board can start. */
export function triageLead(board: Pick<BoardPolicy, 'lead' | 'leadTriage'>, agents: Agent[]): Agent | null {
  if (!board.leadTriage || !board.lead) return null
  const lead = agents.find((agent) => agent.id === board.lead)
  return lead && lead.active && lead.agent ? lead : null
}

/** Why a team's lead does not triage, for Settings; null when it does, or when the setting is off or there is no lead. */
export function triageLeadProblem(board: Pick<BoardPolicy, 'lead' | 'leadTriage'>, agents: Agent[]): string | null {
  if (!board.leadTriage || !board.lead) return null
  const lead = agents.find((agent) => agent.id === board.lead)
  if (!lead) return `There is no agent "${board.lead}".`
  if (!lead.active) return `${lead.name} is inactive, so nothing is triaged: approved cards go straight to you.`
  if (!lead.agent) return `${lead.name} has no agent CLI, so the board cannot start a triage: approved cards go straight to you.`
  return null
}

/** A task's latest report: its last round's (board.item moves the body there), else its own. */
export function latestReportOf(task: Pick<BoardItem, 'rounds' | 'report'>): BoardItem['report'] | undefined {
  const last = task.rounds?.at(-1)?.report
  if (last?.body) return last
  return task.report?.body ? task.report : (last ?? task.report ?? undefined)
}

/** What the board reads for a triage besides the card and its current review. */
export type TriageSources = {
  /** The worker's saved full report of the triaged round, read for its Follow-ups when the report's body has none. */
  fullReport?: string | null
  /** The triaged round's worker, by name; the card's agent's name when left out. */
  worker?: string
  /** Each earlier round of the card that no finished triage decided yet, for its follow-ups (triageRounds). */
  earlier?: EarlierRound[]
}

/**
 * Whether the board starts the lead's triage of a card now, and with which items: a task card in Under Review whose
 * worker reported (roundReported), with no verdict of the person's, whose review of this round completed with approve or approve with
 * changes, with no automatic round pending (automaticSendBack null), and with something left over: the follow-ups of
 * every round and what the triaged round's review leaves (leftOvers), each listed once (collectLeftOvers). Null
 * otherwise: the card goes to the person as it is. `review` is the card's current review in full.
 */
export function triagePlan(
  item: BoardItem,
  review: BoardItem | null | undefined,
  board: Pick<BoardPolicy, 'lead' | 'leadTriage' | 'reviewRounds'>,
  agents: Agent[],
  reviewer: { id: string; name: string },
  sources: TriageSources = {}
): { lead: Agent; round: number; items: TriageEntry[] } | null {
  const lead = triageLead(board, agents)
  if (!lead) return null
  const found = reportedReviewRound(item, review)
  if (!found) return null
  const { round, review: currentReview } = found
  const subject = latestReportOf(currentReview)?.subject
  const verdict = reviewVerdict(subject)
  if (verdict !== 'approve' && verdict !== 'approve-with-changes') return null
  if (automaticSendBack(item, currentReview, board.reviewRounds, reviewer)) return null
  const body = latestReportOf(item)?.body
  const current = leftOvers({
    report: followUps(body).length || !sources.fullReport ? body : sources.fullReport,
    review: { subject, body: latestReportOf(currentReview)?.body },
    ranOut: verdict === 'approve-with-changes'
  })
  const earlier = (sources.earlier ?? []).filter((entry) => entry.round < round).sort((a, b) => a.round - b.round)
  const items = collectLeftOvers([
    ...earlier.map(earlierLeftOvers),
    { round, worker: sources.worker ?? personaName(item.persona, agents), reviewer: reviewer.name, items: current }
  ])
  return items.length ? { lead, round, items } : null
}

/** The one outcome the lead gives each item (the triage spec's procedure). */
export type TriageOutcome = 'blocks' | 'ready-for-agent' | 'ready-for-human' | 'needs-info' | 'wontfix'
export const TRIAGE_OUTCOMES: TriageOutcome[] = ['blocks', 'ready-for-agent', 'ready-for-human', 'needs-info', 'wontfix']

/**
 * One line of a triage's report, one group of items: `- [<outcome>] <the thing> (items 1, 3) — <reason or detail>`. A
 * ready-for-agent line names the inbox task it wrote (`— task: <exact title>`); a wontfix the record already held names
 * it (`— rejected before: out-of-scope/<concept>.md`). `items`: the item numbers its `(items …)` marker names, which
 * `text` leaves out; empty for a line without one, which is one item, as before groups. `recommends`: the lead's
 * recommended answer to a question, from a line's last `— recommends: <answer>` (left out of `detail`); null without one.
 */
export type TriageItem = { outcome: TriageOutcome; text: string; detail: string; task: string | null; rejectedBefore: string | null; items: number[]; recommends: string | null }

/** A triage outcome that asks the person a question instead of writing a task. */
export const isQuestionOutcome = (outcome: TriageOutcome): outcome is 'ready-for-human' | 'needs-info' => outcome === 'ready-for-human' || outcome === 'needs-info'

/** A line's last `— recommends: <answer>`, and the line without it; null when it has none. */
const RECOMMENDS = /\s+[—–-]\s+recommends:\s*(.+?)\s*$/i
function recommendation(rest: string): { recommends: string; rest: string } | null {
  const match = RECOMMENDS.exec(rest)
  return match && match[1].trim() ? { recommends: match[1].trim(), rest: rest.slice(0, match.index) } : null
}

const TRIAGE_LINE = /^\s*(?:[-*+]|\d+[.)])?\s*`?\[([a-z-]+)\]`?\s*(.+?)\s*$/i
/** The ` — ` between a line's parts (an en dash or a hyphen reads too). */
export const DETAIL_SEPARATOR = /\s+[—–-]\s+/

/** A line in the board's bracketed format, `- [<outcome>] <rest>`, as the lead's triage and answer reports write it; null otherwise. */
export function bracketedLine(line: string): { outcome: string; rest: string } | null {
  const match = TRIAGE_LINE.exec(line)
  return match ? { outcome: match[1].toLowerCase(), rest: match[2] } : null
}

/** A title or path as a report quotes it, without its quotes or a closing period. */
export const unquoteTitle = (text: string): string => text.replace(/^["'`“]+|["'`”.]+$/g, '').trim()
/** A line's `(items 1, 3)` or `(item 2)`; a range (`items 1–3`) and "and" read too. */
const ITEM_MARKER = /\s*\(\s*items?\s+(\d+(?:\s*(?:,|and|&|[–-])\s*\d+)*)\s*\)/i
/** The most items a range in a marker names: a typo such as `items 1-9999` reads as no range. */
const MARKER_RANGE_LIMIT = 200

function markerNumbers(list: string): number[] {
  const numbers: number[] = []
  for (const part of list.split(/\s*(?:,|\band\b|&)\s*/i)) {
    const range = /^(\d+)\s*[–-]\s*(\d+)$/.exec(part.trim())
    if (range) {
      const [from, to] = [Number(range[1]), Number(range[2])]
      if (to >= from && to - from < MARKER_RANGE_LIMIT) for (let n = from; n <= to; n += 1) numbers.push(n)
    } else if (/^\d+$/.test(part.trim())) numbers.push(Number(part.trim()))
  }
  return [...new Set(numbers)]
}

/** A line's item marker before its detail, and the line without it; null when the line has none there. */
function itemMarker(rest: string): { items: number[]; rest: string } | null {
  const match = ITEM_MARKER.exec(rest)
  if (!match || DETAIL_SEPARATOR.test(rest.slice(0, match.index))) return null
  const items = markerNumbers(match[1])
  return items.length ? { items, rest: `${rest.slice(0, match.index)}${rest.slice(match.index + match[0].length)}` } : null
}

/**
 * The lines of a lead's triage report. `items` are the lines in the board's format, one per group; `raw` the bracketed
 * lines whose outcome is none of the five, shown as they are. A body with neither gave nothing the board can act on.
 */
export function parseTriage(body: string | null | undefined): { items: TriageItem[]; raw: string[] } {
  const items: TriageItem[] = []
  const raw: string[] = []
  for (const line of (body ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const bracketed = bracketedLine(line)
    if (!bracketed) continue
    const outcome = bracketed.outcome as TriageOutcome
    if (!TRIAGE_OUTCOMES.includes(outcome)) {
      raw.push(line.trim())
      continue
    }
    const marker = itemMarker(bracketed.rest)
    const recommended = recommendation(marker?.rest ?? bracketed.rest)
    const rest = recommended?.rest ?? marker?.rest ?? bracketed.rest
    const found = /(?:^|\s[—–-]\s)task:\s*(.+?)\s*$/i.exec(rest)?.[1]
    const task = found ? unquoteTitle(found) || null : null
    const rejectedBefore = /rejected before:\s*`?([^\s`]+?)`?\s*(?:$|[—–-]\s)/i.exec(rest)?.[1] ?? null
    let parts = rest.split(DETAIL_SEPARATOR)
    if (parts.length === 1) {
      // "item: reason", unless the colon is a marker's ("task: …").
      const colon = /^(.+?):\s+(.+)$/.exec(rest)
      if (colon && !/^(task|rejected before)$/i.test(colon[1].trim())) parts = [colon[1], colon[2]]
    }
    items.push({ outcome, text: parts[0].trim(), detail: parts.slice(1).join(' — ').trim(), task, rejectedBefore, items: marker?.items ?? [], recommends: recommended?.recommends ?? null })
  }
  return { items, raw }
}

/** The lines parseTriage reads, including bracketed lines with an unknown outcome. */
export function triageReportLines(text: string): string {
  return text.replace(/\r\n/g, '\n').split('\n').filter((line) => bracketedLine(line) !== null).join('\n')
}

/** What a triage's items are read from: its latest Orca report, and the saved full report the board handed over. */
export type TriageText = Pick<BoardItem, 'rounds' | 'report'> & { savedReportText?: string | null }

/**
 * A triage's items, by the board's one rule: Orca's latest report when it lists items in the board's format, else the
 * saved full report (`savedReportText`, which the board hands over only then). Both texts parse the same way, and
 * `raw` comes from the text the items were read from. A saved report that lists no items either leaves the body's
 * reading, so a triage with no items in either text still reads as one that gave none.
 */
export function triageReportItems(triage: TriageText): { items: TriageItem[]; raw: string[] } {
  const body = parseTriage(latestReportOf(triage)?.body)
  if (body.items.length || !triage.savedReportText) return body
  const saved = parseTriage(triage.savedReportText)
  return saved.items.length ? saved : body
}

/**
 * A triage spec's item list, from its `## Items` section: each item's number and the agents its source names
 * (`<n>. (<agent>, round <r>, <kind>; …) <text>`). An item of a list written before items named their agents has no
 * names. Null without the section or any item in it.
 */
export function triageItemList(brief: string | null | undefined): TriageListed[] | null {
  const listed: TriageListed[] = []
  for (const line of briefSection(brief ?? '', 'Items').split('\n')) {
    const match = /^(\d+)\.\s+\(([^)]*)\)/.exec(line.trim())
    if (!match) continue
    const names = match[2].split(';').flatMap((source) => {
      const who = /^(.+?),\s*round\s+\d+,\s*[^,]+$/i.exec(source.trim())?.[1]?.trim()
      return who ? [who] : []
    })
    listed.push({ n: Number(match[1]), names: [...new Set(names)] })
  }
  return listed.length ? listed : null
}

/** "A", "A and B", "A, B and C". */
function namesText(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '')
}

const itemsText = (numbers: number[]) => `${numbers.length === 1 ? 'item' : 'items'} ${numbers.join(', ')}`

/**
 * What the board says under a group of a triage report: "raised by A and B · items 1, 3", the names from the
 * triage's item list; the item numbers only when the list does not name its agents; null for a line without an item
 * marker (one item, as in a report from before groups).
 */
export function triageRaisedBy(item: TriageItem, list: TriageListed[] | null | undefined): string | null {
  if (!item.items.length) return null
  const names = [...new Set(item.items.flatMap((n) => list?.find((entry) => entry.n === n)?.names ?? []))]
  return names.length ? `raised by ${namesText(names)} · ${itemsText(item.items)}` : itemsText(item.items)
}

/**
 * "Items 4, 7 got no outcome." for the listed items no line of the report names; null when every one is named, when
 * no line names its items (a report from before groups), or when the item list cannot be read.
 */
export function triageUnplaced(items: TriageItem[], list: TriageListed[] | null | undefined): string | null {
  if (!list?.length || !items.some((item) => item.items.length)) return null
  const named = new Set(items.flatMap((item) => item.items))
  const missing = list.map((entry) => entry.n).filter((n) => !named.has(n))
  if (!missing.length) return null
  return `${missing.length === 1 ? 'Item' : 'Items'} ${missing.join(', ')} got no outcome.`
}

/** "3 items: 1 task, 1 wontfix, 1 question" (blocking items first), one per line, that is one per group; or "no items in the board's format". */
export function triageSummary(items: TriageItem[]): string {
  if (!items.length) return "no items in the board's format"
  const count = (outcomes: TriageOutcome[]) => items.filter((item) => outcomes.includes(item.outcome)).length
  const parts: Array<[number, string, string]> = [
    [count(['blocks']), 'blocker', 'blockers'],
    [count(['ready-for-agent']), 'task', 'tasks'],
    [count(['wontfix']), 'wontfix', 'wontfix'],
    [count(['ready-for-human', 'needs-info']), 'question', 'questions']
  ]
  const said = parts.filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`)
  return `${items.length} ${items.length === 1 ? 'item' : 'items'}: ${said.join(', ')}`
}

/** The note that sends a card back to its worker with the items its lead's triage says block the merge. */
export function triageHandbackNote(triage: { lead: string; round: number; blocks: TriageItem[] }): string {
  const lines = triage.blocks.map((item, index) => `${index + 1}. ${item.text}${item.detail ? ` — ${item.detail}` : ''}`)
  return [`${triage.lead}'s triage of round ${triage.round}: these items block the merge.`, lines.join('\n')].join('\n\n')
}

/** The blocking items of a finished triage, in the board's format. */
function triageBlocks(triage: BoardItem): TriageItem[] {
  return triageReportItems(triage).items.filter((entry) => entry.outcome === 'blocks')
}

/**
 * Whether the board sends a card back to its worker by itself for what its lead's triage says blocks the merge, and
 * with which note and author. The lead's send-back is a merge gate, not a review round: it goes back however many
 * review rounds are used, uses none (automaticRounds leaves it out), and the board reviews its fix by itself
 * (roundsUsedHold never holds it). Once per card: after the board's one send-back for a triage (leadSendBacks), a
 * later blocking triage waits for the person, whose Send back with the lead's reasons stays. Only a task card in
 * Under Review whose worker reported (roundReported), with no verdict of the person's, whose triage of this very
 * round completed with at least one blocking item in the board's format. `pending`: the lines are written already and
 * only the worker's start is left (sendBackPending); a pending send back of the person's (Send back with the lead's
 * reasons) is retried whatever was sent before.
 */
export function triageSendBack(
  item: BoardItem,
  triage: BoardItem | null | undefined,
  lead: { id: string; name: string }
): { note: string; by: string; pending: boolean } | null {
  if (!triage) return null
  if (item.column !== 'Under Review' || !isTaskCard(item) || item.persona === '-') return null
  if (!roundReported(item) || item.review?.verdict) return null
  const round = item.taskId ? item.olderTaskIds.length + 1 : 1
  if (triage.triageRound !== round || triage.status !== 'completed') return null
  const blocks = triageBlocks(triage)
  if (!blocks.length) return null
  const note = triageHandbackNote({ lead: lead.name, round, blocks })
  const by = boardAuthor(lead)
  const lines = item.review?.lines ?? []
  const pending = sendBackPending(lines, note, by)
  if (pending === 'person') return { note, by: PERSON_AUTHOR, pending: true }
  if (leadSendBacks(lines).length - (pending ? 1 : 0) >= 1) return null
  return { note, by, pending: pending === 'board' }
}

/** The card's triage of its current round, the newest when there are several. */
export function currentTriage(item: BoardItem, triages: BoardItem[] | undefined): BoardItem | null {
  const round = item.taskId ? item.olderTaskIds.length + 1 : 1
  return (triages ?? []).filter((entry) => entry.triageRound === round).at(-1) ?? null
}

/**
 * What the card's current triage says for the Merge section: still running, or its blocking items with the note
 * Send back writes. Null when the round has no triage.
 */
export type TriageVerdict = {
  /** The lead is still triaging. */
  running: boolean
  /** The triage failed or its spec never started: nothing was triaged. */
  stopped: boolean
  /** The lead and report subject, present when a stopped triage left a report. */
  reportedFailure?: string
  blocks: TriageItem[]
  note: string | null
  /** What the triage changed in the task's worktree, when the board saw a change on its completion. */
  changed: string | null
  /**
   * With blocking items: the board's one send-back for a triage, made for an earlier round (leadSendBacks), so these
   * items wait for the person. Null otherwise.
   */
  sentBefore: { lead: string; round: number } | null
}

/** Why a blocking triage waits for the person, as the Merge section says it (TriageVerdict's sentBefore). */
export const triageWaitText = (sent: { lead: string; round: number }) =>
  `It waits for you: the board sends a card back for its lead's triage by itself once, and it did so for ${sent.lead}'s triage of round ${sent.round}. Send it back with the lead's reasons, or merge it as it is.`

/** A lead's triage task that neither reported nor stopped: it works, or waits in Orca for its start. A spec never started is not running. */
export const triageRunning = (triage: Pick<BoardItem, 'status' | 'workerEnded'>): boolean => Boolean(triage.status) && triage.status !== 'completed' && !countsAsFailed(triage)

export function triageVerdict(item: BoardItem, triages: BoardItem[] | undefined, lead: string, agents: Agent[] = [], renamed?: RenameMap): TriageVerdict | null {
  const triage = currentTriage(item, triages)
  if (!triage) return null
  const changed = triage.rounds?.at(-1)?.worktreeChanged ?? null
  if (triage.status !== 'completed') {
    const running = triageRunning(triage)
    const report = latestReportOf(triage)
    const reportedFailure = countsAsFailed(triage) && report ? reportedTriageFailureText(lead, report.subject) : null
    return { running, stopped: !running, ...(reportedFailure ? { reportedFailure } : {}), blocks: [], note: null, changed, sentBefore: null }
  }
  const round = item.taskId ? item.olderTaskIds.length + 1 : 1
  const blocks = triageBlocks(triage)
  // The send-back of this very round, written and not started yet, is still the board's to finish.
  const sentBefore = blocks.length ? (leadSendBacks(item.review?.lines ?? [], agents, renamed).find((sent) => sent.round !== round) ?? null) : null
  return { running: false, stopped: false, blocks, note: blocks.length ? triageHandbackNote({ lead, round, blocks }) : null, changed, sentBefore }
}

/** Keep the live snapshot fields and fill in the report and history from board.item. */
export function cardWithDetail(item: BoardItem, detail: BoardItem | null): BoardItem {
  if (detail?.key !== item.key) return item
  return {
    ...item,
    brief: detail.brief,
    report: detail.report,
    review: item.column === 'Done' && item.review && detail.review ? { ...item.review, lines: detail.review.lines } : item.review,
    rounds: detail.rounds,
    reviewTasks: detail.reviewTasks,
    consultTasks: detail.consultTasks,
    triageTasks: detail.triageTasks,
    followUps: detail.followUps,
    removedFollowUps: detail.removedFollowUps
  }
}

/**
 * Whether the board holds a review of the card that finished: a review task whose `**Reviews:**` line names the card's
 * spec (or that spec after its agent was renamed), completed. The review card is on the board whatever note sent its
 * round back, so a Done card in a later round still counts an earlier review when its own `## Review` lines hold only
 * the person's note. A failed review, or one that stopped without a report, gave no verdict: it does not count. A card
 * left out of the board load keeps no review cards with it, so its details' `reviewTasks` hold them instead.
 */
function hasFinishedReview(item: BoardItem, items: BoardItem[] | undefined, renamed?: RenameMap, reviewTasks?: BoardItem[]): boolean {
  if (!item.specFile) return false
  const completed = (entry: BoardItem) => Boolean(entry.reviews) && entry.status === 'completed'
  // The card is on the board only when its own key is: the reviews left out with it come from its details.
  if (items?.some((entry) => entry.key === item.key)) {
    const bySpec = tasksBySpec(items)
    return items.some((entry) => completed(entry) && ownerOf(entry, items, renamed, { bySpec })?.specFile === item.specFile)
  }
  const namesSpec = (file: string) => file === item.specFile
  return (reviewTasks ?? []).some((entry) => completed(entry) && linkedSpecFile(entry.reviews as string, namesSpec, renamed) !== null)
}

/** The review status shared by the details' Reviewer row, Next step and Merge section. */
export function cardReviewStatus(
  item: BoardItem,
  triages: BoardItem[] | undefined,
  { board, agents, renamed, items, reviewTasks }: Pick<BoardSnapshot, 'agents' | 'renamed'> & { board: Pick<BoardPolicy, 'reviewRounds'>; items?: BoardItem[]; reviewTasks?: BoardItem[] }
) {
  const hold = roundsUsedHold(item, board.reviewRounds, agents, renamed)
  const roundsText = reviewRoundsText(item, board.reviewRounds, agents, renamed)
  const triage = currentTriage(item, triages)
  const lead = triage ? personaName(triage.persona, agents) : ''
  const verdict = triage ? triageVerdict(item, triages, lead, agents, renamed) : null
  const doneNotReviewed = item.column === 'Done' && isTaskCard(item) && !item.reviewer
    ? hadHandback(item.review?.lines ?? []) || hasFinishedReview(item, items, renamed, reviewTasks)
      ? `Round ${item.olderTaskIds.length + 1} not reviewed`
      : 'Not reviewed'
    : null
  return {
    hold,
    roundsText,
    doneNotReviewed,
    mergeHold: hold ? roundsHoldMergeText(hold) : null,
    triage: verdict ? { lead, ...verdict } : null
  }
}

/** The cards a card's triages wrote: their `**Follow-up of:**` line names this card (cardNamed, the links' one rule). */
export function followUpCards(item: Pick<BoardItem, 'key'>, items: BoardItem[], renamed: RenameMap = {}, omitted?: OmittedDoneLinks): BoardItem[] {
  return items.filter((entry) => entry.key !== item.key && isTaskCard(entry) && entry.followUpOf &&
    namedDependencyKey(entry.followUpOf, entry, items, renamed, omitted) === item.key)
}

/** A card that only the person's Start starts (`**Start:** manual`, a triage's follow-up), not started yet. */
export function waitsForStart(item: Pick<BoardItem, 'startManual' | 'taskId' | 'state'>): boolean {
  return Boolean(item.startManual) && !item.taskId && (item.state === 'not-started' || item.state === 'waiting')
}

/**
 * What moving a card to another column does. The worker carries it out; it never stops a worker:
 * - Backlog → In Progress starts the assignee in Orca (Jev picks one when there is none).
 * - In Progress (a start request from an older board) → Backlog takes that request back.
 * - → Done writes a verdict: Merged, Approved (PR open) or Closed; a card nobody started can only be Closed.
 * - Under Review → In Progress writes "Changes requested" with a note and sends it to the same agent, in its open session when it has one.
 * Everything else moves by itself (an agent starting or reporting) and is refused here.
 */
export type MovePlan =
  | { action: 'start' }
  | { action: 'verdict'; options: Verdict[] }
  | { action: 'changes' }
  | { action: 'refuse'; reason: string }

export function planMove(item: BoardItem, to: Column): MovePlan {
  const from = item.column
  if (from === to) return { action: 'refuse', reason: 'The card is already in this column.' }
  if (from === 'Done') return { action: 'refuse', reason: 'Done cards stay done. Write a new task to reopen the work.' }
  if (!item.specFile) return { action: 'refuse', reason: 'This task was started with an inline spec, so there is no spec file to update.' }
  if (to === 'Under Review') return { action: 'refuse', reason: "A card reaches Under Review when its worker reports. It can't be moved there by hand." }

  if (item.state === 'not-started') {
    if (to === 'In Progress') return { action: 'start' }
    if (to === 'Done') return { action: 'verdict', options: ['Closed'] }
  }
  if (item.state === 'waiting') {
    if (to === 'Done') return { action: 'verdict', options: ['Closed'] }
    // A removed task never becomes Done, so the board never starts the card for it: the person may.
    if (to === 'In Progress' && waitsOnlyForRemoved(item)) return { action: 'start' }
    const removed = item.waitingForRemoved ?? []
    const open = item.waitingFor.filter((entry) => !removed.includes(entry))
    const after = removed.length ? ` It also waits for ${removed.join('; ')}, which the board never starts it for: start it once the rest is Done, or edit its Depends on line.` : ''
    return { action: 'refuse', reason: `It waits for ${open.join('; ')}. The board starts it by itself once that is Done; assign it now if you like.${after}` }
  }
  if (item.state === 'queued-deps' || item.state === 'queued-ready') {
    return { action: 'refuse', reason: 'The task is already queued in Orca. Its Run starts it when its dependencies finish.' }
  }
  if (from === 'In Progress') {
    return { action: 'refuse', reason: 'An agent is on this task. The card moves when the agent reports.' }
  }
  if (from === 'Under Review') {
    if (to === 'Done') return { action: 'verdict', options: ['Merged', 'Approved', 'Closed'] }
    if (to === 'In Progress') return { action: 'changes' }
    return { action: 'refuse', reason: 'A reviewed task cannot go back to Backlog. Request changes or close it instead.' }
  }
  return { action: 'refuse', reason: 'This move is not supported.' }
}

/**
 * Why Remove card is not offered on an item, null when it is: a Merged card's work is in the base branch's history,
 * and a review, consult or triage lives in the card it names, so it goes with that card.
 */
export function removalBlocked(item: Pick<BoardItem, 'title' | 'state' | 'reviews' | 'consults' | 'triages'>): string | null {
  if (item.state === 'merged') return `"${item.title}" is Merged: its work is in the base branch's history, so it cannot be removed.`
  const link = linkOf(item)
  return link ? `"${item.title}" belongs to the card of ${link}: remove that card, and it goes with it.` : null
}

/**
 * Why `replacement` cannot replace `removed` in a removal (Remove card's "Replaced by", `--replaced-by`); null when it
 * can. Only a task card that is not Done, other than the removed one, replaces it.
 */
export function replacementRefused(removed: Pick<BoardItem, 'key' | 'title'>, replacement: Pick<BoardItem, 'key' | 'title' | 'column' | 'specFile' | 'reviews' | 'consults' | 'triages'>): string | null {
  if (replacement.key === removed.key) return `"${removed.title}" cannot replace itself: name the card that takes its place.`
  if (replacement.column === 'Done') return `"${replacement.title}" is Done, so it cannot replace "${removed.title}": name a card that is not Done.`
  if (!isTaskCard(replacement)) return `"${replacement.title}" is not a task card, so it cannot replace "${removed.title}": name a task with a spec file.`
  return null
}

/**
 * What a removal with a replacement does to the `**Depends on:**` lines. `moved`: each dependent that has not started,
 * with its new entries (the removed card's entries rewritten to `ref`, the replacement's title or spec file).
 * `kept`: the dependents that started or are Done, whose line stays. `entries`: the replacement's new entries when it
 * has not started and they change (it gains the removed card's waits, and drops the removed card when it waited for
 * it), else null. `gains`: the waits it gains; `lost`: those not Done yet that it cannot keep, because it started.
 */
export type ReplacementMoves = {
  ref: string
  moved: Array<{ item: BoardItem; entries: string[] }>
  kept: BoardItem[]
  entries: string[] | null
  gains: string[]
  lost: string[]
}

/**
 * How the links follow `replacement` when `removed` goes. A card's entries keep their order and their words; an entry
 * that names the removed card becomes `ref`, and an entry that names a card already listed goes, so no card is named
 * twice. The replacement drops direct waits for the removed card and does not inherit a direct wait for itself.
 */
export function replacementMoves(removed: BoardItem, replacement: BoardItem, items: BoardItem[], renamed: RenameMap = {}): ReplacementMoves {
  // The title names the replacement only when no other card has it (the reader takes the first card with a title)
  // and it holds no `;` (which splits entries): else the spec file names it.
  const sameTitle = items.some((other) => other.key !== replacement.key && other.key !== removed.key && other.title.toLowerCase() === replacement.title.trim().toLowerCase())
  const ref = (sameTitle || replacement.title.includes(';')) && replacement.specFile ? replacement.specFile : replacement.title
  const target = (entry: string, owner: BoardItem) => dependencyCard(entry, owner, items, renamed)
  /** The entries with no card named twice: by the card an entry names, else by its words. */
  const unique = (entries: string[], owner: BoardItem) => {
    const seen = new Set<string>()
    return entries.filter((entry) => {
      const id = target(entry, owner)?.key ?? `text:${entry.trim().toLowerCase()}`
      if (seen.has(id)) return false
      seen.add(id)
      return true
    })
  }
  const namesRemoved = (entry: string, owner: BoardItem) => target(entry, owner)?.key === removed.key
  const moved: ReplacementMoves['moved'] = []
  const kept: BoardItem[] = []
  for (const item of items) {
    if (item.key === removed.key || item.key === replacement.key || !item.dependsOn.some((entry) => namesRemoved(entry, item))) continue
    if (!editableBeforeStart(item).ok) {
      kept.push(item)
      continue
    }
    moved.push({ item, entries: unique(item.dependsOn.map((entry) => (namesRemoved(entry, item) ? ref : entry)), item) })
  }
  const own = replacement.dependsOn.filter((entry) => !namesRemoved(entry, replacement))
  const listed = new Set(own.map((entry) => target(entry, replacement)?.key ?? `text:${entry.trim().toLowerCase()}`))
  const gains = unique(removed.dependsOn, removed).filter((entry) => {
    const card = target(entry, removed)
    if (card?.key === replacement.key) return false
    return !listed.has(card?.key ?? `text:${entry.trim().toLowerCase()}`)
  })
  const open = editableBeforeStart(replacement).ok
  const next = [...own, ...gains]
  const changed = next.length !== replacement.dependsOn.length || next.some((entry, index) => entry !== replacement.dependsOn[index])
  // A started replacement loses only the waits still open: one already Done holds nothing back.
  const lost = open ? [] : gains.filter((entry) => target(entry, removed)?.column !== 'Done')
  return { ref, moved, kept, entries: open && changed ? next : null, gains: open ? gains : [], lost }
}

/** The chain from the replacement back to itself through the dependency lines the board would read after removal. */
export function replacementCycle(removed: BoardItem, replacement: BoardItem, items: BoardItem[], moves: ReplacementMoves, renamed: RenameMap = {}): string[] | null {
  if (replacement.column === 'Done' || !editableBeforeStart(replacement).ok) return null

  const resolve = dependencyResolver(items.filter((item) => item.key !== removed.key), renamed)
  const movedEntries = new Map(moves.moved.map(({ item, entries }) => [item.key, entries]))
  movedEntries.set(replacement.key, moves.entries ?? replacement.dependsOn)
  const pending = [replacement]
  const previous = new Map<string, BoardItem | null>([[replacement.key, null]])
  for (let index = 0; index < pending.length; index++) {
    const item = pending[index]
    for (const entry of movedEntries.get(item.key) ?? item.dependsOn) {
      const next = resolve(entry, item)
      if (!next || next.column === 'Done' || !editableBeforeStart(next).ok) continue
      if (next.key === replacement.key) {
        const chain = [replacement.title]
        for (let step: BoardItem | null = item; step; step = previous.get(step.key) ?? null) chain.push(step.title)
        return chain.reverse()
      }
      if (previous.has(next.key)) continue
      previous.set(next.key, item)
      pending.push(next)
    }
  }
  return null
}

/** History's line on the replacement (`Replaces — <stamp> (<by>). <removed title>`) and on each moved dependent. */
export const REPLACES_HEAD = 'Replaces'
export const NOW_WAITS_HEAD = 'Now waits for'
/** The note of a moved dependent's line: History reads "Now waits for <replacement> (replaced <removed>)". */
export const nowWaitsNote = (replacement: string, removed: string) => `${replacement} (replaced ${removed})`

/** What each running Orca task of a card is, as Remove card names it: "<agent>'s <label>". */
export const REMOVAL_WORK_LABEL: Record<'work' | 'review' | 'consult' | 'triage' | 'answer' | 'resolve', string> = {
  work: 'work',
  review: 'review',
  consult: 'consult',
  triage: 'triage',
  answer: 'run on an answer',
  resolve: 'conflict resolution'
}

/** A card that waits only for removed tasks (its `**Depends on:**` names cards removed from the board). */
export function waitsOnlyForRemoved(item: Pick<BoardItem, 'state' | 'waitingFor' | 'waitingForRemoved'>): boolean {
  const removed = item.waitingForRemoved ?? []
  return item.state === 'waiting' && removed.length > 0 && item.waitingFor.every((entry) => removed.includes(entry))
}

/** Assignee and priority can change only while the spec is not in Orca yet. */
export function editableBeforeStart(item: BoardItem): { ok: true } | { ok: false; reason: string } {
  if (!item.specFile) return { ok: false, reason: 'Inline task: there is no spec file.' }
  if (item.taskId || (item.state !== 'not-started' && item.state !== 'waiting')) return { ok: false, reason: 'The task is already in Orca, which keeps its own copy of the spec.' }
  return { ok: true }
}

/** Old agent ID → the ID the agent has now (team.json `renamed`). */
export type RenameMap = Record<string, string>

const renamedTo = (renamed: RenameMap, old: string): string | undefined => (Object.hasOwn(renamed, old) ? renamed[old] : undefined)

/**
 * The ID an agent has now: `id` itself while an agent has it, else the ID the agent was renamed to (team.json
 * `renamed`), else `id` unchanged. Specs started before a rename, briefs and requests may still name the old ID.
 */
export function currentAgentId(id: string, agents: Pick<Agent, 'id'>[], renamed: RenameMap = {}): string {
  const wanted = id.trim().toLowerCase()
  if (agents.some((agent) => agent.id === wanted)) return wanted
  const next = renamedTo(renamed, wanted)
  return next && agents.some((agent) => agent.id === next) ? next : id
}

/** The agent with this ID, or the one it was renamed to; null when there is none. */
export function findAgent(id: string, agents: Agent[], renamed: RenameMap = {}): Agent | null {
  const current = currentAgentId(id, agents, renamed)
  return agents.find((agent) => agent.id === current) ?? null
}

/** The old IDs that now lead to `id`, for "Renamed from …". */
export function renamedFrom(id: string, renamed: RenameMap = {}): string[] {
  return Object.keys(renamed).filter((old) => renamed[old] === id)
}

/** A name for an ID no agent has any more: "dewi-lestari" → "Dewi Lestari". */
export function nameFromId(id: string): string {
  return id
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** What a spec line's value looks for: the ID in `Agent A (agent-a)`, else the whole value, lower case; '' when empty. */
function wantedRef(ref: string | null | undefined): string {
  const raw = (ref ?? '').trim()
  const inParens = /\(([a-z][a-z0-9-]*)\)\s*$/i.exec(raw)?.[1]
  return (inParens ?? raw).toLowerCase()
}

const startable = (agent: Agent) => agent.active && Boolean(agent.agent)

/**
 * The agent a spec line names (`**Assignee:** agent-a`, `Agent A`, or `Agent A (agent-a)`), matched by ID, then name, then
 * the name's ID form ("Dewi Lestari" → dewi-lestari, which still names the agent after a rename that kept the ID),
 * active or not. An ID or name no agent has any more follows `renamed` (an old name by its ID form).
 */
export function namedAgent(ref: string | null | undefined, agents: Agent[], renamed: RenameMap = {}): Agent | null {
  const wanted = wantedRef(ref)
  if (!wanted) return null
  const slug = idForm(wanted)
  const direct = agents.find((agent) => agent.id === wanted) ?? agents.find((agent) => agent.name.toLowerCase() === wanted) ?? agents.find((agent) => agent.id === slug)
  if (direct) return direct
  for (const old of [wanted, slug]) {
    const next = renamedTo(renamed, old)
    const found = next ? agents.find((agent) => agent.id === next) : undefined
    if (found) return found
  }
  return null
}

/**
 * The agent a spec line names, when the board can start it: an active agent with a CLI. Null when the line names
 * no such agent. An old ID or name reaches the agent it was renamed to (team.json `renamed`). When the agent matched
 * first cannot be started (an inactive `dewi`, a lead), a startable agent with that name is meant (`Dewi`, dewi-2).
 */
export function resolveAgentRef(ref: string | null | undefined, agents: Agent[], renamed: RenameMap = {}): Agent | null {
  const agent = namedAgent(ref, agents, renamed)
  if (!agent) return null
  if (startable(agent)) return agent
  const wanted = wantedRef(ref)
  return agents.find((other) => startable(other) && other.name.toLowerCase() === wanted) ?? null
}

/** Why a spec line's agent cannot be started: not on the team, inactive, or a lead. */
function refProblem(ref: string, agents: Agent[], renamed: RenameMap): string {
  const agent = namedAgent(ref, agents, renamed)
  if (!agent) return `names "${ref}", an agent that does not exist`
  if (!agent.active) return `names ${agent.name}, who is inactive`
  return `names ${agent.name}, a lead who is never started`
}

/** A title after `<Agent>: ` that names a review, a consult or a triage, never a card's work. */
const NOT_WORK_TITLE = /^(?:Review|Consult|Triage|Answer) — /i

/**
 * The title of a card with no spec file without its leading `<Agent>: `, the form Orca's task title has; null for a
 * card with a spec, a card with no agent, and a title with no such prefix. The reader (board-read.ts) gives such a
 * card an agent only when the prefix names it, by its ID or its name, so the prefix is always the card's own agent.
 */
function specLessTitle(item: Pick<BoardItem, 'specFile' | 'persona' | 'title'>): string | null {
  if (item.specFile || !item.persona || item.persona === '-') return null
  const colon = item.title.indexOf(':')
  return colon > 0 ? item.title.slice(colon + 1).trim() : null
}

/**
 * A card of the work itself: a task card with a spec, or a card with no spec file (its spec is gone, so the reader built
 * it from its Orca task alone) that is not a review, a consult or a triage: `linkOf` names no card, and its title after
 * the agent's name does not begin `Review — `, `Consult — ` or `Triage — `.
 */
export function isWorkCard(item: Pick<BoardItem, 'specFile' | 'reviews' | 'consults' | 'triages' | 'answers' | 'persona' | 'title'>): boolean {
  if (isTaskCard(item)) return true
  if (item.specFile || linkOf(item)) return false
  return !NOT_WORK_TITLE.test(specLessTitle(item) ?? item.title.trim())
}

/**
 * The card a link line names (`**Depends on:**`, `**Follow-up of:**`, a triage's `task:`), one rule for every link
 * (README, "Linked work tasks"):
 * 1. a card with that exact title (in any case), else that spec file (`tasks/<name>.md`), or that spec file under its
 *    agent's new ID (team.json `renamed`); when every card with that exact title is a round of a card with no spec file
 *    (`<Agent>: <title>`), the round whose Orca task was created last, as in step 2;
 * 2. else a work card with no spec file whose title without its leading `<Agent>: ` is that title; of several (each
 *    round of such a card is a card of its own), the one whose Orca task was created last;
 * 3. else none: the line names no card on the board.
 * `except`: the card the line is on, which never names itself.
 */
export function cardNamed(ref: string, items: BoardItem[], options: { except?: string; renamed?: RenameMap } = {}): BoardItem | null {
  const wanted = ref.trim().toLowerCase()
  if (!wanted) return null
  const file = referenceSpecFile(wanted)
  const others = options.except === undefined ? items : items.filter((other) => other.key !== options.except)
  const named = others.filter((other) => other.title.toLowerCase() === wanted || other.specFile?.toLowerCase() === file)
  // Every round of a card with no spec file has the same full title `<Agent>: <title>`: of those, the latest round.
  if (named.length) return named.every(specLessRound) ? latestRound(named) : named[0]
  const moved = renamedSpecFile(file, options.renamed)
  const renamedCard = moved ? others.find((other) => other.specFile?.toLowerCase() === moved) : undefined
  if (renamedCard) return renamedCard
  return latestRound(others.filter((other) => specLessRound(other) && specLessTitle(other)?.toLowerCase() === wanted))
}

const referenceSpecFile = (wanted: string) => `tasks/${wanted.replace(/^tasks\//, '').replace(/\.md$/, '')}.md`

/** A round of a work card with no spec file, which a link may name by its title after `<Agent>: `. */
const specLessRound = (item: BoardItem) => specLessTitle(item) !== null && isWorkCard(item)

/** The card whose Orca task was created last; of the same time, the later one (the reader lists rounds oldest first). */
function latestRound(items: BoardItem[]): BoardItem | null {
  let latest: BoardItem | null = null
  for (const item of items) {
    // ISO times compare as text.
    if (!latest || (item.createdAt ?? '') >= (latest.createdAt ?? '')) latest = item
  }
  return latest
}

/** The other card a `**Depends on:**` entry (a title or a spec file) names: cardNamed, never the card itself. */
export function dependencyCard(ref: string, item: BoardItem, items: BoardItem[], renamed: RenameMap = {}): BoardItem | null {
  return cardNamed(ref, items, { except: item.key, renamed })
}

function omittedLinkKey(omitted: OmittedDoneLinks | undefined, source: string, kind: 'refs' | 'deps', ref: string): string | undefined {
  const entries = omitted?.sources[source]?.[kind]
  return entries && Object.hasOwn(entries, ref) ? entries[ref] : undefined
}

function namedDependencyKey(ref: string, source: BoardItem, items: BoardItem[], renamed: RenameMap, omitted?: OmittedDoneLinks): string | undefined {
  return omittedLinkKey(omitted, source.key, 'refs', ref) ?? dependencyCard(ref, source, items, renamed)?.key
}

/**
 * The snapshot's links to left-out cards, plus where a card's own links lead as `board.item` reads them
 * (`linkTargets`), for a card the snapshot does not hold: a target it does not hold is an older Done card left out of
 * the load, as a shown card's link to one reads. A target the snapshot holds is that card (the snapshot's own match),
 * and a card the snapshot holds keeps the snapshot's links as they are: its rows come from the snapshot.
 */
export function omittedLinksOf(item: BoardItem, items: BoardItem[], omitted?: OmittedDoneLinks): OmittedDoneLinks | undefined {
  const targets = item.linkTargets
  if (!targets || items.some((other) => other.key === item.key)) return omitted
  const held = new Set(items.map((other) => other.key))
  const titles = new Map(Object.entries(omitted?.titles ?? {}))
  const leftOut = (links: Record<string, OmittedDoneCard> | undefined): Record<string, string> | undefined => {
    const kept = new Map<string, string>()
    for (const [ref, target] of Object.entries(links ?? {})) {
      if (held.has(target.key)) continue
      kept.set(ref, target.key)
      titles.set(target.key, target.title)
    }
    return kept.size ? Object.fromEntries(kept) : undefined
  }
  const refs = leftOut(targets.refs)
  const deps = leftOut(targets.deps)
  if (!refs && !deps) return omitted
  const source = { ...omitted?.sources[item.key], ...(refs ? { refs } : {}), ...(deps ? { deps } : {}) }
  return { titles: Object.fromEntries(titles), sources: { ...omitted?.sources, [item.key]: source } }
}

/** Reuse lookups for a fixed board, including references repeated across its history. */
export function dependencyResolver(items: BoardItem[], renamed: RenameMap = {}) {
  const matches = new Map<string, BoardItem | null>()
  return (ref: string, item: BoardItem): BoardItem | null => {
    const wanted = ref.trim().toLowerCase()
    if (!wanted) return null
    if (!matches.has(wanted)) matches.set(wanted, cardNamed(wanted, items, { renamed }))
    const match = matches.get(wanted) ?? null
    // Excluding a direct title or spec match can change how cardNamed breaks ties between rounds.
    if (match && (match.key === item.key || item.title.toLowerCase() === wanted || item.specFile?.toLowerCase() === referenceSpecFile(wanted))) {
      return dependencyCard(wanted, item, items, renamed)
    }
    return match
  }
}

/**
 * Resolves a card's own links for both board.load and board.item. Depends on and Follow-up of use the board's
 * dependency resolver, including renames, and Orca dependencies use its task ID index. Missing and self links
 * have no entry.
 */
export function resolveOwnLinks(item: BoardItem, resolve: ReturnType<typeof dependencyResolver>, byTask: ReadonlyMap<string, BoardItem>) {
  const refs = new Map<string, BoardItem>()
  const deps = new Map<string, BoardItem>()
  for (const ref of [...item.dependsOn, ...(item.followUpOf ? [item.followUpOf] : [])]) {
    const target = resolve(ref, item)
    if (target && target.key !== item.key) refs.set(ref, target)
  }
  for (const id of item.deps) {
    const target = byTask.get(id)
    if (target && target.key !== item.key) deps.set(id, target)
  }
  return { refs, deps }
}

/**
 * One card in a "Linked work tasks" group. `waited` in `blockedBy`: the card keeps this one from starting (this one
 * waits, or Orca queues its start behind this Orca dependency, and the card is not Done); in `blocks`: the card is not
 * Done; in `followUps`: the follow-up also depends on this card and waits for it.
 */
export type LinkedCard = { item: BoardItem; waited: boolean }
/**
 * `blockedBy`: loaded dependencies, those still waited for first; `omittedBlockedBy`: dependencies left out of the
 * load; `blocks`: the cards that depend on it, its follow-ups left out; `missing`: its
 * `**Depends on:**` entries that name no card on the board; `waiting`: the card waits to start, so its waited-for cards
 * and missing entries keep it waiting. `followUpOf`: the card this one follows up; `followUps`: the cards that follow
 * this one up (followUpCards), with `followUpsFrom`, the leads whose triages wrote them (null when there is none).
 */
export type LinkedCards = {
  blockedBy: LinkedCard[]
  omittedBlockedBy: OmittedDoneCard[]
  blocks: LinkedCard[]
  missing: string[]
  waiting: boolean
  followUpOf: FollowUpLink | null
  followUps: LinkedCard[]
  followUpsFrom: string | null
}

/**
 * The card a lead's triage wrote this follow-up from (`followUpOf`, matched by cardNamed), and the lead who wrote it
 * (`followUpFrom`, else "the lead"). `item` is null when the target was omitted or no card on the board matches.
 */
export type FollowUpLink = { title: string; from: string; item: BoardItem | null; omitted?: OmittedDoneCard }

/** A card waits to start as the reader (board-read.ts) decides: not started and something it depends on is not Done or not on the board. */
function waitsToStart(item: BoardItem): boolean {
  return item.state === 'waiting' && item.waitingFor.length > 0
}

/** Orca queues the card's start behind its Orca task dependencies that are not completed yet (Orca status pending). */
function queuedBehindDeps(item: BoardItem): boolean {
  return item.status === 'pending' && item.deps.length > 0
}

/**
 * A card's links in both directions, from `**Depends on:**` lines (dependencyCard, renames included), Orca's task
 * dependencies (`deps`) and `**Follow-up of:**` lines, each card once: a follow-up that also depends on this card is
 * one of its follow-ups only.
 */
export function linkedCards(item: BoardItem, items: BoardItem[], renamed: RenameMap = {}, omitted?: OmittedDoneLinks): LinkedCards {
  const omittedCard = (key: string): OmittedDoneCard | null => {
    const title = omitted?.titles[key]
    return typeof title === 'string' ? { key, title } : null
  }
  const missing: string[] = []
  const before: BoardItem[] = []
  const omittedBefore = new Map<string, OmittedDoneCard>()
  const recordOmitted = (kind: 'refs' | 'deps', ref: string): boolean => {
    const key = omittedLinkKey(omitted, item.key, kind, ref)
    const card = key ? omittedCard(key) : null
    if (card) omittedBefore.set(card.key, card)
    return card !== null
  }
  for (const ref of item.dependsOn) {
    if (recordOmitted('refs', ref)) continue
    const card = dependencyCard(ref, item, items, renamed)
    if (card) before.push(card)
    // Matching ignores case, so the same title in another case is the same missing card.
    else if (!missing.some((title) => title.toLowerCase() === ref.trim().toLowerCase())) missing.push(ref.trim())
  }
  const byTask = indexByTask(items)
  // The Orca dependencies that still hold a queued start: Orca releases one once its task is completed, whatever its column.
  const unfinishedDeps = new Set<string>()
  for (const id of item.deps) {
    if (recordOmitted('deps', id)) continue
    const card = byTask.get(id)
    if (card) {
      before.push(card)
      if (card.status !== 'completed') unfinishedDeps.add(card.key)
    }
  }
  const dependsOnItem = (other: BoardItem) => other.dependsOn.some((ref) =>
    namedDependencyKey(ref, other, items, renamed, omitted) === item.key)
  const after = items.filter((other) => other.key !== item.key && dependsOnItem(other))
  const waiting = waitsToStart(item)
  const queued = queuedBehindDeps(item)
  const linked = (cards: BoardItem[], marks: (card: BoardItem) => boolean): LinkedCard[] =>
    [...new Map(cards.filter((card) => card.key !== item.key).map((card) => [card.key, card])).values()].map((card) => ({ item: card, waited: marks(card) && card.column !== 'Done' }))
  // A stable sort: the cards still waited for first, each part in the order the spec and Orca name them. A card that
  // no longer waits marks none, so they keep that order. A start Orca queues marks only the Orca dependencies holding it.
  const blockedBy = linked(before, (card) => waiting || (queued && unfinishedDeps.has(card.key))).sort((a, b) => Number(b.waited) - Number(a.waited))
  const omittedParentKey = item.followUpOf ? omittedLinkKey(omitted, item.key, 'refs', item.followUpOf) : undefined
  const omittedParent = omittedParentKey ? omittedCard(omittedParentKey) : null
  const followUpOf = item.followUpOf ? {
    title: item.followUpOf,
    from: leadOf(item),
    item: omittedParent ? null : dependencyCard(item.followUpOf, item, items, renamed),
    ...(omittedParent ? { omitted: omittedParent } : {})
  } : null
  const ownFollowUps = followUpCards(item, items, renamed, omitted)
  const followUpKeys = new Set(ownFollowUps.map((card) => card.key))
  const followUps = ownFollowUps.map((card) => ({
    item: card,
    waited: item.column !== 'Done' && waitsToStart(card) && dependsOnItem(card)
  }))
  const leads = [...new Set(ownFollowUps.map(leadOf))]
  const taskId = item.taskId
  const orcaDependents = taskId ? dependentsOf(item, items).filter((other) =>
    (omittedLinkKey(omitted, other.key, 'deps', taskId) ?? item.key) === item.key) : []
  const blocks = linked([...after, ...orcaDependents], () => true).filter((link) => !followUpKeys.has(link.item.key))
  return { blockedBy, omittedBlockedBy: [...omittedBefore.values()], blocks, missing, waiting, followUpOf, followUps, followUpsFrom: leads.length ? leads.join(', ') : null }
}

/** The lead whose triage wrote a follow-up, from its `**From:**` line; "the lead" when it names none. */
export const leadOf = (item: Pick<BoardItem, 'followUpFrom'>) => (item.followUpFrom ? fromName(item.followUpFrom) : 'the lead')

/** The groups of "Linked work tasks", in the order the panel shows them: open work first, finished links in one line. */
export type LinkGroup =
  | { kind: 'follow-up-of'; label: string; link: FollowUpLink }
  | { kind: 'follow-ups'; label: string; links: LinkedCard[]; folded: string | null }
  | { kind: 'blocked-by'; label: string }
  | { kind: 'blocks'; label: string; links: LinkedCard[] }

/**
 * The panel's groups that have a row, in order: "Is a follow-up of", "Has follow-ups", "Is blocked by", "Blocks". The
 * follow-up groups name the lead's triage; "Has follow-ups" folds to "<n> follow-ups, all Done" once every one is Done.
 */
export function linkGroups(links: LinkedCards): LinkGroup[] {
  const groups: LinkGroup[] = []
  if (links.followUpOf) groups.push({ kind: 'follow-up-of', label: `Is a follow-up of · from ${links.followUpOf.from}'s triage`, link: links.followUpOf })
  if (links.followUps.length) {
    const n = links.followUps.length
    const allDone = links.followUps.every((link) => link.item.column === 'Done')
    groups.push({ kind: 'follow-ups', label: `Has follow-ups · from ${links.followUpsFrom ?? 'the lead'}'s triage`, links: links.followUps, folded: allDone ? `${n} ${n === 1 ? 'follow-up' : 'follow-ups'}, all Done` : null })
  }
  if (links.blockedBy.length || links.omittedBlockedBy.length || links.missing.length) groups.push({ kind: 'blocked-by', label: 'Is blocked by' })
  if (links.blocks.length) groups.push({ kind: 'blocks', label: 'Blocks', links: links.blocks })
  return groups
}

/** How many rows "Linked work tasks" counts: every linked card and every title that names none. */
export function linkCount(links: LinkedCards): number {
  return links.blockedBy.length + links.omittedBlockedBy.length + links.blocks.length + links.missing.length + links.followUps.length + (links.followUpOf ? 1 : 0)
}

/**
 * A follow-up's row in its parent's "Has follow-ups" offers Remove only before it started: no Orca task yet. A started
 * one has a worker, a worktree and a branch, which its own Remove card lists.
 */
export function removableFollowUp(item: Pick<BoardItem, 'taskId' | 'olderTaskIds'>): boolean {
  return !item.taskId && !item.olderTaskIds.length
}

/** The counts of a parent's triage items. */
export function triageCounts(items: TriageItem[]): TriageCounts {
  return {
    questions: new Set(items.filter((entry) => isQuestionOutcome(entry.outcome)).map((entry) => folded(entry.detail || entry.text))).size,
    wontfix: items.filter((entry) => entry.outcome === 'wontfix').length
  }
}

/** Compare text with whitespace collapsed and case ignored. */
export const folded = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase()

/** "Also: 2 questions for you · 1 wontfix → History" under a parent's follow-ups; null when both counts are zero. */
export function alsoLine(counts: TriageCounts | null | undefined): string | null {
  if (!counts || (!counts.questions && !counts.wontfix)) return null
  const parts = [counts.questions ? `${counts.questions} ${counts.questions === 1 ? 'question' : 'questions'} for you` : '', counts.wontfix ? `${counts.wontfix} wontfix` : '']
  return `Also: ${parts.filter(Boolean).join(' · ')} → History`
}

/**
 * The Why lines of a follow-up titled `title`, from its parent's triage items: each line whose `— task: <title>` names
 * it (in any case), once each, with the item and the lead's reason as written (the `task:` marker left out).
 */
export function followUpWhy(title: string, items: TriageItem[]): FollowUpWhy[] {
  const wanted = title.trim().toLowerCase()
  const lines: FollowUpWhy[] = []
  for (const entry of items) {
    if (!entry.task || entry.task.trim().toLowerCase() !== wanted) continue
    const reason = entry.detail.replace(/(?:^|\s[—–-]\s)task:\s*.*$/i, '').trim()
    if (!lines.some((line) => line.item === entry.text && line.reason === reason)) lines.push({ item: entry.text, reason })
  }
  return lines
}

/** Remove card's "Not needed" box: on a follow-up (a card with a `**Follow-up of:**` line), hidden while a replacement is picked. */
export function offersNotNeeded(item: Pick<BoardItem, 'followUpOf'>, replacedBy: string | null | undefined): boolean {
  return Boolean(item.followUpOf?.trim()) && !replacedBy
}

/**
 * A triage's History row for a task it wrote that names no card: "<title> · removed by you" (with the out-of-scope file
 * the removal recorded) when state/removed-tasks.json has it, else "<title> · not on the board" (inbox/ rejected it, or
 * the lead never wrote it). A removal records no signer, so every removal reads as the person's.
 */
export function triageRowText(title: string, removed: Array<{ title: string; outOfScope: string | null }> | undefined): string {
  const wanted = title.trim().toLowerCase()
  const record = (removed ?? []).find((entry) => entry.title.trim().toLowerCase() === wanted)
  if (!record) return `${title} · not on the board`
  return `${title} · removed by you${record.outOfScope ? ` · recorded in ${record.outOfScope}` : ''}`
}

/** The titles of the tasks a triage's report wrote, each once in any case, in the order of its first ready-for-agent line. */
export function triageTaskTitles(items: TriageItem[]): string[] {
  const titles: string[] = []
  for (const entry of items) {
    if (entry.outcome !== 'ready-for-agent') continue
    const title = entry.task ?? entry.text
    if (!titles.some((seen) => seen.trim().toLowerCase() === title.trim().toLowerCase())) titles.push(title)
  }
  return titles
}

// ── The lead's questions to the person ──────────────────────────────────────────────────────────────────────────

/** An action for the person: the lead's `for-you` outcome on an answer, open until it is marked done or dismissed. */
export const isAction = (question: Pick<QuestionRecord, 'acted'>): boolean => question.acted?.outcome === 'for-you'

/** The person's answer was kept for them to act on. */
export const isAnswerKept = (question: Pick<QuestionRecord, 'status' | 'acted'>): boolean =>
  question.status === 'answered' && question.acted?.outcome === 'no-lead'

/** Whether a question, an action or an answer kept with no lead still waits for the person. */
export function questionOpen(question: Pick<QuestionRecord, 'status' | 'acted' | 'closed'>): boolean {
  if (question.closed) return false
  return question.status === 'open' || (question.status === 'acted' && isAction(question)) || isAnswerKept(question)
}

/** How the command line names a card: its title, or its spec file when the title holds a character a shell acts on. */
export function commandCardName(question: Pick<QuestionRecord, 'title' | 'spec'>): string {
  return question.spec && /["`$%!^&|<>\\]/.test(question.title) ? question.spec : question.title
}

/** The command that answers a question, or marks an action or an answer kept with no lead done. */
export function answerCommand(question: Pick<QuestionRecord, 'title' | 'spec' | 'n' | 'status' | 'acted'>): string {
  const card = `"${commandCardName(question)}" ${question.n}`
  return isAction(question) || isAnswerKept(question) ? `orchestra-board answer ${card} --done` : `orchestra-board answer ${card} "<answer>"`
}

/** The last sentence a stopped run's outcome ends with; a closed question shows the outcome without it. */
export const ANSWER_AGAIN = 'Answer again to start it once more.'

/** The command a question shows, or null for none: every answer, --done and --dismiss on a closed one is refused. */
export function questionCommand(question: Pick<QuestionRecord, 'title' | 'spec' | 'n' | 'status' | 'acted' | 'closed'>): string | null {
  if (question.closed) return null
  return questionOpen(question) || question.acted?.outcome === 'not-acted' ? answerCommand(question) : null
}

/** What a question's outcome shows: a closed question's stopped-run text without the sentence that asks for a refused answer. */
export function questionOutcomeText(question: Pick<QuestionRecord, 'acted' | 'closed'>): string {
  const text = question.acted?.text ?? ''
  if (!question.closed || question.acted?.outcome !== 'not-acted') return text
  const sentence = ` ${ANSWER_AGAIN}`
  return text.endsWith(sentence) ? text.slice(0, -sentence.length) : text
}

/** The command that closes a question with no answer. */
export function dismissCommand(question: Pick<QuestionRecord, 'title' | 'spec' | 'n'>): string {
  return `orchestra-board answer "${commandCardName(question)}" ${question.n} --dismiss`
}

/** A record's time as "YYYY-MM-DD HH:MM" on this machine's clock; the text as it is when it does not parse. */
export function questionTime(at: string): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return at
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const relayed = (by: string | null | undefined, name: (id: string) => string) => (by ? `, relayed by ${name(by)}` : '')

/** What holds an answer run, as written in the event log and beside its question's status. */
export function answerAttentionText(mark: ItemAttention): string {
  if (mark.kind === 'paused') {
    if (mark.reason !== 'limit') return 'paused: ended its turn without reporting'
    return `paused: usage limit${mark.resets ? `, continues after ${mark.resets}` : ''}`
  }
  if (mark.kind === 'silent') return 'needs you: no sign of work'
  const text = mark.text.replace(/\s+/g, ' ').trim()
  return text ? `needs you: ${text}` : 'needs you'
}

/**
 * Where a question stands in the board's words: "open", "answered · <lead> acts on it" (with " · <hold>" when marked),
 * "waits for the lead", "answered · no lead to act on it: act on it yourself", "acted on · <what the lead did>",
 * "action for you · open", "dismissed by you", and so on. `name` gives an agent's name from its ID.
 */
export function questionStatusText(question: QuestionRecord, name: (id: string) => string = (id) => id): string {
  const lead = question.run ? name(question.run.lead) : question.lead ? name(question.lead) : 'the lead'
  if (question.closed?.by === 'card-removed') return 'closed · card removed'
  if (question.closed?.by === 'dismissed') return `dismissed by you${relayed(question.closed.relayedBy, name)}`
  if (question.closed?.by === 'done') return `done${relayed(question.closed.relayedBy, name)}`
  switch (question.status) {
    case 'open':
      return 'open'
    case 'waits-for-lead':
      return 'answered · waits for the lead'
    case 'answered':
      if (question.acted?.outcome === 'no-lead') return 'answered · no lead to act on it: act on it yourself'
      if (question.acted?.outcome === 'not-acted') return `answered · ${lead} did not act on it`
      return `answered · ${lead} acts on it${question.run?.attention ? ` · ${answerAttentionText(question.run.attention)}` : ''}`
    case 'acted':
      if (isAction(question)) return `action for you · open${question.acted?.after ? ` · after ${question.acted.after}` : ''}`
      return `acted on · ${question.acted?.text ?? ''}`.trim()
    case 'dismissed':
      return 'dismissed by you'
  }
}

/** Cards with open questions, actions for the person or answers kept with no lead, ordered by card time, oldest first. */
export function cardsWithQuestions(items: BoardItem[]): BoardItem[] {
  return items.filter((item) => (item.openQuestions ?? 0) > 0).sort((a, b) => (a.time ?? '').localeCompare(b.time ?? '') || a.key.localeCompare(b.key))
}

/** "answered by you at 2026-11-18 14:02: <answer>", with who relayed it; null before an answer. */
export function answeredText(question: QuestionRecord, name: (id: string) => string = (id) => id): string | null {
  if (!question.answer) return null
  return `answered by you at ${questionTime(question.answer.at)}${relayed(question.answer.relayedBy, name)}: ${question.answer.text}`
}

/**
 * The tasks a triage's report wrote, for its History entry: one row per task, matched by title in any case or by the
 * card the title names (cardNamed), in the order of each task's first `ready-for-agent` line (a report can name the
 * same task twice). `ready` holds the cards Start all starts without asking, each once: they wait for Start and have
 * an agent, assigned or suggested.
 */
export function triageTaskRows(triage: TriageText, cards: BoardItem[]): { rows: Array<{ title: string; item: BoardItem | null }>; ready: BoardItem[] } {
  const titles = new Set<string>()
  const keys = new Set<string>()
  const rows: Array<{ title: string; item: BoardItem | null }> = []
  for (const entry of triageReportItems(triage).items) {
    if (entry.outcome !== 'ready-for-agent' || !entry.task) continue
    const wanted = entry.task.trim().toLowerCase()
    const item = cardNamed(entry.task, cards)
    // Two lines can also name one card two ways (its title and its spec file): that card is one task too.
    if (titles.has(wanted) || (item && keys.has(item.key))) continue
    titles.add(wanted)
    if (item) keys.add(item.key)
    rows.push({ title: entry.task, item })
  }
  const ready = rows.flatMap(({ item }) => (item && waitsForStart(item) && (item.persona !== '-' || Boolean(item.proposedAssignee)) ? [item] : []))
  return { rows, ready }
}

/** "Retry the upload — it fails on slow links", or the item alone when the lead gave no reason. */
export const whyText = (why: FollowUpWhy) => (why.reason ? `${why.item} — ${why.reason}` : why.item)

const DONE_VERDICTS: Verdict[] = ['Merged', 'Approved', 'Closed']

/** A linked card's status: its column, or for a Done card its verdict (Merged, Approved or Closed) when it has one. */
export function linkStatus(item: BoardItem): string {
  if (item.column !== 'Done') return item.column
  return DONE_VERDICTS.find((verdict) => verdict === item.review?.verdict || verdict.toLowerCase() === item.state) ?? 'Done'
}

/**
 * The team check: every card not Done whose `**Assignee:**` or `**Reviewer:**` line names no active agent (after
 * renames), whose `**Depends on:**` names no card on the board, or whose agent has no prompt. `prompts` holds each
 * agent's prompt by ID ('' when it has no file). It only reads; fixing a card is the person's call.
 */
export function teamProblems(items: BoardItem[], agents: Agent[], renamed: RenameMap, prompts: Record<string, string>): CardProblem[] {
  const problems: CardProblem[] = []
  for (const item of items) {
    if (item.column === 'Done') continue
    const issues: CardIssue[] = []
    const named: Agent[] = []
    // A card with an owner is done by that owner; its Assignee line is no longer read, so only its Reviewer counts.
    const lines = [['Assignee', item.persona === '-' ? item.proposedAssignee : null], ['Reviewer', item.proposedReviewer]] as const
    for (const [line, ref] of lines) {
      if (!ref) continue
      const agent = resolveAgentRef(ref, agents, renamed)
      if (agent) named.push(agent)
      else issues.push({ line, ref, text: `${line} ${refProblem(ref, agents, renamed)}` })
    }
    const removed = new Set((item.waitingForRemoved ?? []).map((entry) => entry.replace(/ \(removed task\)$/, '').toLowerCase()))
    for (const ref of item.dependsOn) {
      if (dependencyCard(ref, item, items, renamed)) continue
      const text = removed.has(ref.trim().toLowerCase()) ? `Depends on "${ref}", a removed task: start it, or edit the line` : `Depends on "${ref}", which is not on the board`
      issues.push({ line: 'Depends on', ref, text })
    }
    const own = item.persona === '-' ? undefined : agents.find((agent) => agent.id === item.persona)
    for (const agent of new Set([...(own ? [own] : []), ...named])) {
      if (!(prompts[agent.id] ?? '').trim()) issues.push({ line: 'Prompt', ref: agent.id, text: `${agent.name} has no prompt (agents/${agent.id}.md)` })
    }
    if (issues.length) problems.push({ key: item.key, title: item.title, fixable: editableBeforeStart(item).ok, issues })
  }
  return problems
}

/**
 * Whether a spec line's value names the agent: the agent the board would start for it, else (nobody startable) the
 * agent it matches. `Dewi` names dewi-2 when an inactive dewi and an active dewi-2 are both called Dewi.
 */
export function namesAgent(ref: string | null | undefined, id: string, agents: Agent[], renamed: RenameMap = {}): boolean {
  return Boolean(ref) && (resolveAgentRef(ref, agents, renamed) ?? namedAgent(ref, agents, renamed))?.id === id
}

/**
 * Cards not Done whose `**Assignee:**` or `**Reviewer:**` line names the agent (by ID, name or an old ID), by whether
 * they started. The Assignee line of a card with an owner is not read (the team check skips it too), so it does not count.
 */
export function cardsNaming(id: string, items: BoardItem[], agents: Agent[], renamed: RenameMap = {}): { notStarted: number; started: number } {
  const count = { notStarted: 0, started: 0 }
  for (const item of items) {
    if (item.column === 'Done') continue
    const lines = [item.persona === '-' ? item.proposedAssignee : null, item.proposedReviewer]
    if (lines.some((ref) => namesAgent(ref, id, agents, renamed))) {
      count[editableBeforeStart(item).ok ? 'notStarted' : 'started'] += 1
    }
  }
  return count
}

/**
 * A card that waits for a reviewer: the worker reported, and no review of this round started yet. A review spec
 * written for the round that no Orca task runs (a start cut off by a reload) still waits: its start reuses that spec.
 * A round reported as failed (reportedFailed) never waits here: the person decides whether it is worth a review.
 */
export function needsReviewer(item: BoardItem): boolean {
  if (item.column !== 'Under Review' || !isTaskCard(item)) return false
  if (item.state !== 'not-reviewed' || item.status !== 'completed') return false
  const round = item.taskId ? item.olderTaskIds.length + 1 : 1
  return !(item.reviewer && item.reviewer.round === round && item.reviewer.status)
}

/** The Good and Strong fits: a fallback reviewer the board starts without asking must fit at least that well. */
const CLEAR_FIT_SCORE = 1.5
/**
 * When the board acts on Jev's pick by itself, as TypeSafe's docs advise:
 * - a Choice's confidence only restates its top probability, so a bar is on the probability of the pick
 *   (https://docs.typesafe.ai/patterns/probability-routing);
 * - a Choice always picks one option, even when none fits, so a companion Noul asks whether any candidate fits
 *   and the board acts only on a clear yes (https://docs.typesafe.ai/patterns/companion-noul,
 *   https://docs.typesafe.ai/primitives/noul): at or over 0.7 is yes, at or under 0.3 is no, the middle goes to you;
 * - the bar follows the risk (https://docs.typesafe.ai/confidence): a review only reads and can be redone with
 *   another reviewer, so its pick needs no probability bar; the worker changes things, so the assignee's pick needs
 *   60%; a consult answers one decision now, with no second try, so its pick needs 50%.
 */
export const JEV_FITS_YES = 0.7
export const JEV_FITS_NO = 0.3
export const JEV_ASSIGNEE_BAR = 0.6
export const JEV_CONSULT_BAR = 0.5

export type JevRole = 'assignee' | 'reviewer'

/** Whether the board acts on a pick, and why not: nobody fits, Jev is unsure whether anyone fits, or an assignee pick is under its bar. */
export type JevVerdict = { act: true } | { act: false; reason: 'nobody-fits' | 'unsure-fits' | 'under-bar' }

export function jevVerdict(pick: JevPick, role: JevRole): JevVerdict {
  if (pick.anyFits <= JEV_FITS_NO) return { act: false, reason: 'nobody-fits' }
  if (pick.anyFits < JEV_FITS_YES) return { act: false, reason: 'unsure-fits' }
  if (role === 'assignee' && pick.probability < JEV_ASSIGNEE_BAR) return { act: false, reason: 'under-bar' }
  return { act: true }
}

/** Jev's Noul says no candidate fits the role: no pick and no fallback is suggested. */
export function jevNobodyFits(pick: JevPick | null | undefined): boolean {
  return Boolean(pick && pick.anyFits <= JEV_FITS_NO)
}

const percent = (value: number) => `${Math.round(value * 100)}%`

/** Why the board does not act on a pick by itself, for the person who is asked; null when it acts. Only an assignee's pick has a probability bar. */
export function jevWhyNot(pick: JevPick, role: JevRole): string | null {
  const verdict = jevVerdict(pick, role)
  if (verdict.act) return null
  if (verdict.reason === 'nobody-fits') return `No agent fits (Jev: ${percent(pick.anyFits)} that one does)`
  if (verdict.reason === 'unsure-fits') return `Jev is unsure whether any agent fits (${percent(pick.anyFits)})`
  return `Jev's pick is at ${percent(pick.probability)}, under the ${percent(JEV_ASSIGNEE_BAR)} bar`
}

/** Whether the board acts on Jev's pick for the role by itself; otherwise no bar applies and you always pick. */
export function jevActsAlone(board: Pick<BoardPolicy, 'picker' | 'reviews'>, role: JevRole): boolean {
  return board.picker === 'jev' && (role === 'assignee' || board.reviews === 'auto')
}

/**
 * Jev's pick with its probability, and why the board does not act on it when it does not. `bar` false (the board
 * never acts alone, see jevActsAlone) leaves out the bar, which then decides nothing.
 */
export function jevNote(pick: JevPick, role: JevRole, bar = true): string {
  const verdict = jevVerdict(pick, role)
  if (!verdict.act && verdict.reason === 'nobody-fits') return jevWhyNot(pick, role) as string
  const base = `Jev's pick, ${percent(pick.probability)}`
  if (verdict.act) return base
  if (verdict.reason === 'unsure-fits') return `${base}; ${jevWhyNot(pick, role)}`
  return bar ? `${base}, under the ${percent(JEV_ASSIGNEE_BAR)} bar` : base
}

/** A reviewer the board picked, and how, as the card's history keeps it. */
export type ReviewerChoice = { agent: string; how: PickHow }

/** Jev's pick as the card's history keeps it: the Choice's probability and the companion Noul's that anyone fits. */
export const jevHow = (jev: { probability: number; anyFits: number }): PickHow => ({ by: 'jev', probability: jev.probability, anyFits: jev.anyFits })

/** The best fit as the card's history keeps it, with its level when Jev rated the agent. */
const fitHow = (decision: Decision | undefined, agent: string): PickHow => {
  const level = decision?.fits?.[agent]?.level
  return { by: 'fallback', why: level ? `the best fit (${level})` : 'the best fit' }
}

/**
 * The team's rules for the reviewer the board starts by itself (boardReviewerPick's last case), never the implementer,
 * and how it was picked: the spec's `**Reviewer:**` line, else, when Jev picks, Jev's reviewer whenever Jev is clear
 * that some agent can review (jevVerdict), whatever the pick's probability, else, unless Jev says nobody fits, the
 * best Good or Strong fit. Null when there is no clear one: reviews `ask`, you pick (picker `me`), the lead named
 * nobody, or nobody fits. The board then asks you.
 */
export function automaticReviewerPick(
  item: BoardItem,
  board: Pick<BoardPolicy, 'picker' | 'reviews'>,
  agents: Agent[],
  decision: Decision | undefined,
  renamed: RenameMap = {}
): ReviewerChoice | null {
  if (board.reviews !== 'auto' || board.picker === 'me') return null
  const named = resolveAgentRef(item.proposedReviewer, agents, renamed)
  if (named) return named.id !== item.persona ? { agent: named.id, how: { by: 'line', line: 'Reviewer' } } : null
  if (board.picker !== 'jev') return null
  const startableOther = (id: string | null | undefined) => Boolean(id && id !== item.persona && agents.some((agent) => agent.id === id && startable(agent)))
  const jev = decision?.reviewer
  if (jev && startableOther(jev.agent) && jevVerdict(jev, 'reviewer').act) return { agent: jev.agent, how: jevHow(jev) }
  if (jevNobodyFits(jev)) return null
  const fit = rankedFits(decision).find((entry) => entry.score >= CLEAR_FIT_SCORE && startableOther(entry.agent))?.agent
  return fit ? { agent: fit, how: fitHow(decision, fit) } : null
}

/**
 * The reviewer the board starts by itself for a reported card, and how: none for the rework of the last review round
 * (roundsUsedHold), which waits for the person; after another round the board sent back by itself, the reviewer who
 * asked for it (the agent of that round's review card in `items`), whatever the setting, as after the lead's triage's
 * send-back (the reviewer of the triaged round), whose fix is always reviewed; else by the team's rules and
 * Jev's decision (automaticReviewerPick). The worker starts reviews with it; the details show it.
 */
export function boardReviewerPick(
  item: BoardItem,
  items: Iterable<BoardItem>,
  board: Pick<BoardPolicy, 'picker' | 'reviews' | 'reviewRounds'>,
  agents: Agent[],
  decision: Decision | undefined,
  renamed: RenameMap = {}
): ReviewerChoice | null {
  if (roundsUsedHold(item, board.reviewRounds)) return null
  // The reviewer of the round before, by its review card's agent id: the line's name is only for reading.
  const asked = item.taskId && lastRoundAutomatic(item.review?.lines ?? []) ? roundReviewerId(item, items, item.olderTaskIds.length, renamed) : null
  const again = asked ? findAgent(asked, agents, renamed) : null
  // After the lead's send-back, that round's reviewer reviews the fix: the triage reads and never reviews the code.
  const triaged = again ? roundTriageFix(item.review?.lines ?? [], item.olderTaskIds.length + 1, agents, renamed) : null
  if (again && again.id !== item.persona) return { agent: again.id, how: { by: 'fallback', why: triaged ? "reviewed the round the lead's triage sent back" : 'reviewed the round it sent back' } }
  return automaticReviewerPick(item, board, agents, decision, renamed)
}

/** Cards with no assignee yet, which only a person (or the picker) can give one. */
export function unassignedCards(items: BoardItem[]): BoardItem[] {
  return items.filter((item) => isTaskCard(item) && item.persona === '-' && (item.state === 'not-started' || item.state === 'waiting'))
}

/**
 * Reported cards whose review waits for you: not held (roundsUsedHold), and either the board's start of the review
 * failed (reviewFailed) or the board starts none by itself (boardReviewerPick, given the snapshot's items for the
 * round before's reviewer). So a rework the board reviews by itself, whatever the reviews setting, is not asked about.
 */
export function cardsNeedingReviewer(snapshot: Pick<BoardSnapshot, 'items' | 'board' | 'agents' | 'decisions' | 'renamed' | 'reviewFailed'>): BoardItem[] {
  return snapshot.items.filter(
    (item) =>
      needsReviewer(item) &&
      !roundsUsedHold(item, snapshot.board.reviewRounds) &&
      (snapshot.reviewFailed.includes(item.key) || !boardReviewerPick(item, snapshot.items, snapshot.board, snapshot.agents, snapshot.decisions[item.key], snapshot.renamed))
  )
}

/** Reported cards whose review rounds are used up (roundsUsedHold): the board reviews them no more; they wait for you. */
export function cardsRoundsUsed(snapshot: Pick<BoardSnapshot, 'items' | 'board'>): BoardItem[] {
  return snapshot.items.filter((item) => roundsUsedHold(item, snapshot.board.reviewRounds))
}

/**
 * Whether a review of the card's current round asks for changes and the board leaves it to the person because its
 * review rounds are used. Null for any other card: an approve, an unclear verdict, a review still running, a person's
 * verdict, a review the board sends back by itself (automaticSendBack, rounds left), and an approve with changes a
 * lead's triage takes (triageFollows: the card follows the triage's rules, not this wait). `rounds` is the setting.
 */
export function reviewChangesWait(
  item: BoardItem,
  review: BoardItem | null | undefined,
  board: Pick<BoardPolicy, 'reviewRounds'>,
  reviewer: { id: string; name: string },
  triageFollows = false
): { verdict: 'request-changes' | 'approve-with-changes'; rounds: number } | null {
  const current = reportedReviewRound(item, review)
  if (!current) return null
  const verdict = reviewVerdict(current.review.report?.subject)
  if (verdict !== 'request-changes' && verdict !== 'approve-with-changes') return null
  // The board sends it back while its rounds are left; a hand-back it retries (the board's own or the person's) is no wait.
  if (automaticSendBack(item, current.review, board.reviewRounds, reviewer)) return null
  if (verdict === 'approve-with-changes' && triageFollows) return null
  return { verdict, rounds: reviewRoundsOf(board.reviewRounds) }
}

/**
 * The cards whose latest review asks for changes while the board's review rounds are used up, each with why: the
 * board's own send-back rule (automaticSendBack) leaves them to the person. A lead's triage takes an approve with
 * changes first, so such a card is listed by the triage's rules instead. The decisions bar and the status bar both
 * read this, so their counts never disagree.
 */
export function cardsReviewChanges(snapshot: Pick<BoardSnapshot, 'items' | 'board' | 'agents' | 'pendingSendBacks'>): Array<{ item: BoardItem; why: string }> {
  const triageFollows = Boolean(triageLead(snapshot.board, snapshot.agents))
  const pending = new Set(snapshot.pendingSendBacks)
  const found: Array<{ item: BoardItem; why: string }> = []
  for (const item of taskItems(snapshot.items)) {
    // A hand-back whose start failed is written already: the board retries it, so it is no wait.
    if (pending.has(item.key)) continue
    const said = item.reviewer
    const review = said ? snapshot.items.find((entry) => entry.key === said.key) : null
    const wait = said ? reviewChangesWait(item, review, snapshot.board, { id: said.persona, name: personaName(said.persona, snapshot.agents) }, triageFollows) : null
    if (!wait) continue
    found.push({
      item,
      why: wait.verdict === 'approve-with-changes' ? 'review approves with changes, review rounds used: send back or decide' : 'review asks for changes, review rounds used: send back or decide'
    })
  }
  return found
}

/** A mark that asks for the person: every kind but a pause (an idle turn or a usage limit the board waits out). */
export function markNeedsYou(attention: BoardItem['attention']): boolean {
  return Boolean(attention && attention.kind !== 'paused')
}

/**
 * The cards that wait for the person, each with why, as the status bar counts them: a worker that needs you (an
 * escalation, a stopped or silent worker), a failed task, a reported card whose reviewer you pick, a reworked card
 * whose review rounds are used up, a card whose review asks for changes while the rounds are used, a task with no
 * assignee, and a card with the lead's open questions or actions for you (any column, Done included). Reviews count
 * on their card. A card that waits for more than one reason is listed once: its first reason stays, and the lead's
 * questions are named after it.
 */
export function cardsNeedingYou(snapshot: Pick<BoardSnapshot, 'items' | 'board' | 'agents' | 'decisions' | 'renamed' | 'reviewFailed' | 'pendingSendBacks'>): Array<{ item: BoardItem; why: string }> {
  const cards = taskItems(snapshot.items, snapshot.renamed)
  const reviewer = new Set(cardsNeedingReviewer(snapshot).map((item) => item.key))
  const roundsUsed = new Set(cardsRoundsUsed({ items: cards, board: snapshot.board }).map((item) => item.key))
  const changes = new Map(cardsReviewChanges(snapshot).map((entry) => [entry.item.key, entry.why]))
  const unassigned = new Set(unassignedCards(cards).map((item) => item.key))
  const baseWhy = (item: BoardItem): string | null => {
    if (markNeedsYou(item.attention)) return `${item.attention?.agent}: ${item.attention?.text}`
    if (item.state === 'failed') return reportedFailed(item) ? 'its worker reported the round as failed' : 'its worker failed'
    if (reviewer.has(item.key)) return 'pick a reviewer'
    const change = changes.get(item.key)
    if (change) return change
    if (roundsUsed.has(item.key)) return 'review rounds used: review once more, merge or send back'
    if (unassigned.has(item.key)) return 'pick an assignee'
    return null
  }
  const found: Array<{ item: BoardItem; why: string }> = []
  for (const item of cards) {
    const asked = item.openQuestions ?? 0
    if (item.column === 'Done' && !asked) continue
    const why = baseWhy(item)
    if (!why && !asked) continue
    const questions = `the lead asks ${asked} ${asked === 1 ? 'question' : 'questions'}`
    found.push({ item, why: why ? (asked ? `${why}; ${questions}` : why) : questions })
  }
  return found
}

/** Who should review a card, as the team's picker suggests: the lead's `**Reviewer:**`, else Jev's pick, else the best other fit. */
export function suggestedReviewer(item: BoardItem, agents: Agent[], decision: Decision | undefined, renamed: RenameMap = {}): string | null {
  return suggestedReviewerPick(item, agents, decision, renamed)?.agent ?? null
}

/** suggestedReviewer's reviewer with how it was picked, for the card's history. */
export function suggestedReviewerPick(item: BoardItem, agents: Agent[], decision: Decision | undefined, renamed: RenameMap = {}): ReviewerChoice | null {
  const named = resolveAgentRef(item.proposedReviewer, agents, renamed)
  if (named && named.id !== item.persona) return { agent: named.id, how: { by: 'line', line: 'Reviewer' } }
  if (jevNobodyFits(decision?.reviewer)) return null
  const jev = decision?.reviewer
  if (jev && jev.agent !== item.persona && agents.some((agent) => agent.id === jev.agent && agent.active && agent.agent)) return { agent: jev.agent, how: jevHow(jev) }
  const fit = rankedFits(decision).find((entry) => entry.agent !== item.persona)?.agent
  return fit ? { agent: fit, how: fitHow(decision, fit) } : null
}

/** Who should do a card that has no assignee: the lead's `**Assignee:**`, else Jev's pick, else the best fit. */
export function suggestedAssignee(item: BoardItem, agents: Agent[], decision: Decision | undefined, renamed: RenameMap = {}): string | null {
  return suggestedAssigneePick(item, agents, decision, renamed)?.agent ?? null
}

/** suggestedAssignee's agent with how it was picked. */
export function suggestedAssigneePick(item: BoardItem, agents: Agent[], decision: Decision | undefined, renamed: RenameMap = {}): ReviewerChoice | null {
  const named = resolveAgentRef(item.proposedAssignee, agents, renamed)
  if (named) return { agent: named.id, how: { by: 'line', line: 'Assignee' } }
  if (jevNobodyFits(decision?.suggested)) return null
  const jev = decision?.suggested
  if (jev && agents.some((agent) => agent.id === jev.agent && agent.active && agent.agent)) return { agent: jev.agent, how: jevHow(jev) }
  const fit = rankedFits(decision)[0]?.agent
  return fit ? { agent: fit, how: fitHow(decision, fit) } : null
}

/**
 * Who does a card that has no assignee, by the team's picker (Settings → Decisions), from Jev's decision as given:
 * the lead's `**Assignee:**` line (picker `lead`); nobody when you pick (`me`); with Jev, its pick when jevVerdict acts
 * on it, else, unless Jev says no agent fits, the best fit when Good or Strong. Null with why: the board asks you.
 */
export function assigneeChoice(
  item: BoardItem,
  board: Pick<BoardPolicy, 'picker'>,
  agents: Agent[],
  decision: Decision | undefined,
  renamed: RenameMap = {}
): { agent: string; why: string; how: PickHow } | { agent: null; why: string } {
  if (board.picker === 'lead') {
    const named = resolveAgentRef(item.proposedAssignee, agents, renamed)
    if (named) return { agent: named.id, why: 'the lead picked them', how: { by: 'line', line: 'Assignee' } }
    return { agent: null, why: item.proposedAssignee ? `the lead named "${item.proposedAssignee}", who is not an active agent with a CLI` : 'the lead named no assignee' }
  }
  if (board.picker === 'me') return { agent: null, why: 'you pick the assignees (Settings → Decisions)' }
  if (!decision) return { agent: null, why: 'Jev has not assessed the card yet' }
  const pick = decision.suggested
  if (jevVerdict(pick, 'assignee').act) return { agent: pick.agent, why: 'Jev picked it', how: jevHow(pick) }
  const whyNot = jevWhyNot(pick, 'assignee') as string
  if (jevNobodyFits(pick)) return { agent: null, why: whyNot }
  const best = rankedFits(decision)[0]
  if (best && best.score >= CLEAR_FIT_SCORE) return { agent: best.agent, why: `the best fit (${best.level})`, how: { by: 'fallback', why: `the best fit (${best.level})` } }
  return { agent: null, why: `${whyNot}, and no agent is a Good or Strong fit; Jev suggests ${agents.find((agent) => agent.id === pick.agent)?.name ?? pick.agent}` }
}

/** Where a suggested reviewer or assignee comes from, as the panel says it: "the task's Reviewer line", "Jev's pick, 82%", "the best fit". */
export function suggestionFrom(how: PickHow): string {
  if (how.by === 'jev') return `Jev's pick, ${percent(how.probability)}`
  if (how.by === 'line') return `the task's ${how.line} line`
  if (how.by === 'person') return 'chosen by you'
  if (how.by === 'assignee') return "the card's assignee"
  return how.why
}

/**
 * Why the board does not start a reported card's review by itself, by the rule automaticReviewerPick applies: the
 * start failed, the settings ask you, you are the picker, the lead named nobody (or the worker), or Jev's pick is not
 * clear enough (jevWhyNot) and no other agent fits clearly. Null when the board starts it.
 */
export function reviewerWaitReason(
  item: BoardItem,
  board: Pick<BoardPolicy, 'picker' | 'reviews'>,
  agents: Agent[],
  decision: Decision | undefined,
  renamed: RenameMap = {},
  failed = false
): string | null {
  if (failed) return 'the board could not start the review'
  if (board.reviews !== 'auto') return 'the settings ask you (Decisions → Start reviews)'
  if (board.picker === 'me') return 'you are the picker (Settings → Decisions)'
  if (automaticReviewerPick(item, board, agents, decision, renamed)) return null
  if (resolveAgentRef(item.proposedReviewer, agents, renamed)) return 'the Reviewer line names the worker'
  if (board.picker === 'lead') return item.proposedReviewer ? `the lead named "${item.proposedReviewer}", who is not an active agent with a CLI` : 'the lead named no reviewer'
  const jev = decision?.reviewer
  if (!jev) return 'Jev has not assessed the card yet'
  const whyNot = jevWhyNot(jev, 'reviewer')
  if (jevNobodyFits(jev)) return whyNot as string
  return `${whyNot ?? "Jev's pick cannot review it"}, and no other agent is a Good or Strong fit`
}

/** Who a card waits for: the board (it acts by itself), an agent (working or reviewing), you, or nobody (Done, nothing left). */
export type Waiter = 'board' | 'agent' | 'you' | 'nobody'

/**
 * An action Next step offers, the expected one first: Start (the move dialog, which picks the assignee when there is
 * none), Retry (`stop`: Stop and retry a silent worker), Review (the reviewer picker), Send back with the review, Done
 * (`options`: the verdicts planMove allows), Go to merge (the Merge section at the end of the Report tab), Open review,
 * Clean up, Go to Cleanup (the Merge section's Cleanup step, which holds a merged card's one Clean up), and Take out
 * of the queue (`unqueue`: a card the person queued waits for Start again).
 */
export type NextAction =
  | { kind: 'start' }
  | { kind: 'unqueue' }
  | { kind: 'retry'; stop: boolean }
  | { kind: 'review' }
  | { kind: 'send-back' }
  | { kind: 'done'; options: Verdict[] }
  | { kind: 'merge' }
  | { kind: 'open-review' }
  | { kind: 'cleanup' }
  | { kind: 'go-to-cleanup' }

export type NextCase =
  | 'waits-for-tasks'
  | 'queued'
  | 'slot'
  | 'start'
  | 'pick-assignee'
  | 'working'
  | 'failed'
  | 'reported-failed'
  | 'needs-you'
  | 'review-starts'
  | 'rounds-used'
  | 'jev-assessing'
  | 'pick-reviewer'
  | 'reviewing'
  | 'review-stopped'
  | 'sends-back'
  | 'triage-sends-back'
  | 'triage-blocks'
  | 'changes'
  | 'merge'
  | 'decide-done'
  | 'unclear'
  | 'cleanup'
  | 'done'

/**
 * A card's next step: who it waits for, one plain sentence (`text`), and the actions that move it on, the expected one
 * first. `waitsFor`: the titles of the tasks it waits for. `suggested`: the agent prefilled where you pick (assignee or
 * reviewer), or the one the board starts, with where it comes from; `why`: why the board does not pick by itself.
 * `since`: when the round started (the working case adds it to the sentence). `agent`: the agent it waits for.
 */
export type NextStep = {
  case: NextCase
  waiter: Waiter
  agent?: string
  text: string
  actions: NextAction[]
  waitsFor?: string[]
  suggested?: { agent: string; from: string } | null
  why?: string
  verdict?: ReviewVerdict | null
  round?: number
  since?: number | null
}

export type NextStepInput = {
  item: BoardItem
  board: Pick<BoardPolicy, 'picker' | 'reviews' | 'reviewRounds'>
  agents: Agent[]
  decision: Decision | undefined
  renamed?: RenameMap
  /** The board's cards, review cards too: after an automatic round the next review goes to that round's reviewer. */
  items?: Iterable<BoardItem>
  /** The card of the current round's review (`item.reviewer.key`), which carries its report subject. */
  review?: BoardItem | null
  /** The board tried to start the review and it failed (the snapshot's reviewFailed): it waits for you. */
  reviewFailed?: boolean
  /**
   * A hand-back is written and the board still has to start the worker (the snapshot's pendingSendBacks): the
   * review's send-back, or the lead's triage one, the board's or the person's.
   */
  sendBackPending?: boolean
  /**
   * Jev can answer (a TypeSafe key is set: JevStatus.configured). Without one the board never gets a decision, so a
   * card whose review waits on Jev's pick waits for you.
   */
  jevConfigured?: boolean
  /** What a Done card still holds (the details' `cleanup`). */
  cleanup?: CleanupLeft | null
  /** The lead's triage of the current round (triageVerdict), with the lead's name: blocking items go back or wait for you. */
  triage?: (TriageVerdict & { lead: string }) | null
}

const listed = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`)

/** What a Done card still holds, as Next step says it: "2 open sessions and its worktree are left." */
export function cleanupText(left: CleanupLeft): string {
  const parts = [left.sessions ? `${left.sessions} open ${left.sessions === 1 ? 'session' : 'sessions'}` : '', left.worktree ? 'its worktree' : '', left.branch ? 'its branch' : ''].filter(Boolean)
  const text = listed(parts)
  const plural = parts.length > 1 || left.sessions > 1
  return `${text.charAt(0).toUpperCase()}${text.slice(1)} ${plural ? 'are' : 'is'} left.`
}

/** What Next step and the Merge section say while a hand-back is written and only the worker's start is left (the snapshot's pendingSendBacks). */
export const sendBackWrittenText = (worker: string) => `The send-back to ${worker} is written; the board starts ${worker} on it by itself.`

/**
 * The step a card waits for, by the rules the board itself applies (planMove, needsReviewer, automaticReviewerPick,
 * automaticSendBack, mergeBlocker, the card's attention and waitingFor), so the panel never says the board does
 * something it does not. Null for a card with no step of its own: a review, a consult, a triage, an inline task.
 */
export function nextStep(input: NextStepInput): NextStep | null {
  const { item, board, agents, decision, renamed = {}, review } = input
  if (!isTaskCard(item)) return null
  const name = (id: string) => personaName(id, agents)
  const worker = name(item.persona)
  const round = item.taskId ? item.olderTaskIds.length + 1 : 1
  const done = (): NextAction[] => {
    const plan = planMove(item, 'Done')
    return plan.action === 'verdict' ? [{ kind: 'done', options: plan.options }] : []
  }
  const from = (pick: { agent: string; how: PickHow } | null) => (pick ? { agent: pick.agent, from: suggestionFrom(pick.how) } : null)

  if (item.column === 'Done') {
    const verdict = item.review?.verdict || item.label
    const left = input.cleanup && (input.cleanup.sessions || input.cleanup.worktree || input.cleanup.branch) ? input.cleanup : null
    // A card with a Merge section has its one Clean up on the section's Cleanup step: the step links there.
    if (left) return { case: 'cleanup', waiter: 'you', text: `Done · ${verdict}. ${cleanupText(left)}`, actions: [{ kind: left.inMergeSection ? 'go-to-cleanup' : 'cleanup' }] }
    return { case: 'done', waiter: 'nobody', text: `Done · ${verdict}. Nothing left to do.`, actions: [] }
  }

  const mark = item.attention
  if (mark && markNeedsYou(mark)) {
    const text = mark.kind === 'escalation' ? `${mark.agent}: ${mark.text}` : mark.text
    return { case: 'needs-you', waiter: 'you', text, actions: mark.kind === 'escalation' ? [] : [{ kind: 'retry', stop: mark.kind === 'silent' }] }
  }

  if (item.column === 'Backlog') {
    // A card that waits only for removed cards, which the person queued, is theirs to start: its slot says how.
    if (item.state === 'waiting' && item.waitingFor.length && !item.slot?.byYou) {
      return { case: 'waits-for-tasks', waiter: 'board', text: `Waits for ${listed(item.waitingFor)} to be Done, then starts by itself once a worker slot is free.`, actions: [], waitsFor: item.waitingFor }
    }
    // The board starts it by itself as soon as a worker slot frees up; Start runs it now, beyond the limit.
    const slot = item.slot
    // A card the person queued (Start next…): ticking it was their Start, so it starts by itself, a manual card too.
    const unqueue: NextAction[] = slot?.byYou ? [{ kind: 'unqueue' }] : []
    // Who starts it: its assignee; for a card with none, the worker the person chose when they queued it.
    const by = item.persona === '-' && slot?.byYou?.agent ? name(slot.byYou.agent) : worker
    if (slot?.checkout) {
      return {
        case: 'slot',
        waiter: 'board',
        text: `Queued by you, and waits for a clean checkout: the team's checkout has uncommitted work, and a new branch for this task would start without it. Commit it, or run the task in the current checkout; ${by} then starts on it by itself after a refresh, once a worker slot is free.`,
        actions: [...unqueue, ...done()]
      }
    }
    if (slot) {
      const reason = slotReason(slot)
      return {
        case: 'slot',
        waiter: 'board',
        text: `${slot.byYou ? 'Queued by you: it w' : 'W'}aits for a free worker slot: ${slot.busy} of ${slot.max} ${slot.max === 1 ? 'slot is' : 'slots are'} taken, and it is ${ordinal(slot.place)} in line. ${by} starts on it by itself once a slot frees up; Start runs it now.${reason ? ` ${reason}` : ''}`,
        actions: [{ kind: 'start' }, ...unqueue, ...done()]
      }
    }
    if (item.state === 'queued-deps' || item.state === 'queued-ready') {
      return { case: 'queued', waiter: 'board', text: 'Queued in Orca: its Run starts it when its dependencies finish.', actions: [] }
    }
    if (planMove(item, 'In Progress').action !== 'start') return null
    if (item.persona !== '-') return { case: 'start', waiter: 'you', text: `Not started: start it when you want ${worker} on it.`, actions: [{ kind: 'start' }, ...done()] }
    const choice = assigneeChoice(item, board, agents, decision, renamed)
    if (choice.agent) {
      const picked = from(choice)
      return { case: 'start', waiter: 'you', text: `Not started: start it when you want. The board gives it to ${name(choice.agent)} (${picked?.from}).`, actions: [{ kind: 'start' }, ...done()], suggested: picked }
    }
    const suggested = from(suggestedAssigneePick(item, agents, decision, renamed))
    return {
      case: 'pick-assignee',
      waiter: 'you',
      text: `Waits for you to pick who does it: ${choice.why.replace(/; Jev suggests .*$/, '')}.${suggested ? ` Suggested: ${name(suggested.agent)} (${suggested.from}).` : ''}`,
      actions: [{ kind: 'start' }, ...done()],
      suggested,
      why: choice.why
    }
  }

  // A worker that failed (the board shows it in Under Review) and that the board did not mark for Retry. Without a
  // report there is nothing to review. A round reported as failed waits for the person to start its review or send
  // it back (the board starts none by itself); once its review started, the card follows that review below.
  if (countsAsFailed(item) || item.state === 'failed') {
    if (!reportedFailed(item)) return { case: 'failed', waiter: 'you', text: `${worker}'s round ${round} failed without a report.`, actions: done(), round }
    if (!(item.reviewer && item.reviewer.round === round && item.reviewer.status)) {
      return { case: 'reported-failed', waiter: 'you', text: reportedFailedText(worker, round, item.report?.subject), actions: [{ kind: 'review' }, { kind: 'send-back' }, ...done()], round }
    }
  }

  if (item.column === 'In Progress') return { case: 'working', waiter: 'agent', agent: item.persona, text: `${worker} is working on round ${round}`, actions: [], round, since: parseUtc(item.createdAt) }

  const current = item.reviewer && item.reviewer.round === round && item.reviewer.status ? item.reviewer : null

  // The rework of the last review round waits for the person, including after an extra review stops.
  const hold = roundsUsedHold(item, board.reviewRounds, agents, renamed)
  if (hold) {
    const reviewFailure = heldReviewFailureText(hold, item, review, agents)
    return {
      case: 'rounds-used',
      waiter: 'you',
      text: `${reviewFailure ? `${reviewFailure} ` : ''}${roundsHoldText(hold)}. Review it once more, merge it, or send it back to ${worker}.`,
      actions: [{ kind: 'review' }, { kind: 'merge' }, { kind: 'send-back' }],
      round
    }
  }

  if (needsReviewer(item)) {
    const auto = input.reviewFailed ? null : boardReviewerPick(item, input.items ?? [], board, agents, decision, renamed)
    if (auto) {
      // The fix for a lead's triage is always reviewed, and its review checks the blocking items.
      const fix = item.taskId ? roundTriageFix(item.review?.lines ?? [], round, agents, renamed) : null
      const of = fix ? ` of the fix for ${fix.lead}'s triage of round ${fix.round}` : ''
      return { case: 'review-starts', waiter: 'board', text: `The board starts ${name(auto.agent)}'s review${of}.`, actions: [], suggested: from(auto), round }
    }
    // With Jev as the picker and no decision yet, the board asks Jev and then starts the review or asks you; with no
    // TypeSafe key it cannot ask, and the card waits for you.
    const waitsOnJev = !input.reviewFailed && board.reviews === 'auto' && board.picker === 'jev' && !decision && !resolveAgentRef(item.proposedReviewer, agents, renamed)
    if (waitsOnJev && input.jevConfigured) {
      return { case: 'jev-assessing', waiter: 'board', text: "The board asks Jev who reviews it, then starts that review, or asks you when Jev's pick is not clear.", actions: [{ kind: 'review' }], round }
    }
    const why = waitsOnJev ? 'Jev has no TypeSafe API key (Settings), so it cannot pick' : (reviewerWaitReason(item, board, agents, decision, renamed, input.reviewFailed) as string)
    const suggested = from(suggestedReviewerPick(item, agents, decision, renamed))
    return {
      case: 'pick-reviewer',
      waiter: 'you',
      text: `Waits for you to pick a reviewer: ${why}.${suggested ? ` Suggested: ${name(suggested.agent)} (${suggested.from}).` : ''}`,
      actions: [{ kind: 'review' }],
      suggested,
      why,
      round
    }
  }
  if (!current) return { case: 'reviewing', waiter: 'agent', agent: item.persona, text: `${worker} has not reported round ${round} yet.`, actions: [], round }
  const reviewer = name(current.persona)
  if (countsAsFailed(current)) {
    const text = reviewFailureReportText(current.key, reviewer, review) ?? `${reviewer}'s review stopped.`
    return { case: 'review-stopped', waiter: 'you', text, actions: [{ kind: 'review' }], round }
  }
  if (current.status !== 'completed') return { case: 'reviewing', waiter: 'agent', agent: current.persona, text: `${reviewer} is reviewing round ${round}.`, actions: [], round }

  if (item.column === 'Under Review' && input.sendBackPending) {
    return { case: 'sends-back', waiter: 'board', text: sendBackWrittenText(worker), actions: [], round }
  }

  const verdict = reviewVerdict(review?.report?.subject)
  if (verdict === 'request-changes' || verdict === 'approve-with-changes') {
    if (automaticSendBack(item, review, board.reviewRounds, { id: current.persona, name: reviewer })) {
      return { case: 'sends-back', waiter: 'board', text: `${reviewer}: ${VERDICT_LABEL[verdict]}. The board sends the review back to ${worker} by itself.`, actions: [], verdict, round }
    }
  }
  const triage = input.triage
  if ((verdict === 'approve' || verdict === 'approve-with-changes') && triage && !triage.running && triage.blocks.length) {
    const said = `${triage.lead}'s triage of round ${round}: ${triage.blocks.length === 1 ? 'an item blocks' : `${triage.blocks.length} items block`} the merge.`
    if (!triage.changed && !triage.sentBefore) {
      return {
        case: 'triage-sends-back',
        waiter: 'board',
        text: `${said} The board sends it back to ${worker} by itself, once for this card and using no review round, and starts the review of the fix.`,
        actions: [],
        verdict,
        round
      }
    }
    const why = triage.changed
      ? `the triage changed the task's worktree (${triage.changed}), so nothing goes back by itself`
      : `the board sent the card back once already, for ${triage.sentBefore?.lead}'s triage of round ${triage.sentBefore?.round}`
    return {
      case: 'triage-blocks',
      waiter: 'you',
      text: `${said} It waits for you: ${why}. Send it back to ${worker} with the lead's reasons in the Merge section, or decide it is Done.`,
      actions: [{ kind: 'merge' }, ...done()],
      verdict,
      round
    }
  }
  if (verdict === 'request-changes' || verdict === 'approve-with-changes') {
    return {
      case: 'changes',
      waiter: 'you',
      text: `${reviewer}: ${VERDICT_LABEL[verdict]}. Send it back to ${worker} with the review, or decide it is Done as it is.`,
      actions: [{ kind: 'send-back' }, ...done()],
      verdict,
      round
    }
  }
  if (verdict === 'approve') {
    if (mergeBlocker(item, review, board.reviewRounds) === null) return { case: 'merge', waiter: 'you', text: `${reviewer} approved round ${round}. Merge it at the end of the Report tab.`, actions: [{ kind: 'merge' }], verdict, round }
    return { case: 'decide-done', waiter: 'you', text: `${reviewer} approved round ${round}. Decide whether it is Done.`, actions: done(), verdict, round }
  }
  const subject = review?.report?.subject?.trim()
  return {
    case: 'unclear',
    waiter: 'you',
    text: subject ? `${reviewer} reported: ${subject}` : `${reviewer} reported with no subject.`,
    actions: [{ kind: 'open-review' }, ...done()],
    verdict: null,
    round
  }
}

/** How the board picked a consult's teammate: Jev's clear pick, the worker's suggestion, the card's reviewer, or the best fit. */
export type ConsultPick = { agent: string; how: 'jev' | 'suggested' | 'reviewer' | 'fit'; probability?: number; anyFits?: number }

/** What the board answers a consult no teammate clearly fits. */
export const NO_CONSULTANT = 'No teammate clearly fits; decide from the spec.'

/**
 * The teammate who answers a worker's consult, among `candidates` (active agents with a CLI, never the asker). A
 * consult answers one decision now, with no second try, so Jev's pick needs a clear Noul and at least
 * JEV_CONSULT_BAR; the card's reviewer, which only reads and can be redone, needs the clear Noul alone. When Jev's
 * Noul says nobody fits, nobody answers, as automaticReviewerPick skips its fallback; otherwise, without a clear pick (or
 * without Jev), the worker's suggestion, then the card's reviewer, then the best Good or Strong fit of the card. Null:
 * nobody.
 */
export function pickConsultant(input: {
  candidates: string[]
  jev: JevPick | null
  suggestion: string | null
  reviewer: string | null
  decision: Decision | undefined
}): ConsultPick | null {
  const { candidates, jev } = input
  const ok = (id: string | null | undefined): id is string => Boolean(id && candidates.includes(id))
  if (jev && ok(jev.agent) && jevVerdict(jev, 'reviewer').act && jev.probability >= JEV_CONSULT_BAR) return { agent: jev.agent, how: 'jev', probability: jev.probability, anyFits: jev.anyFits }
  if (jevNobodyFits(jev)) return null
  if (ok(input.suggestion)) return { agent: input.suggestion, how: 'suggested' }
  if (ok(input.reviewer)) return { agent: input.reviewer, how: 'reviewer' }
  const fit = rankedFits(input.decision).find((entry) => entry.score >= CLEAR_FIT_SCORE && ok(entry.agent))
  return fit ? { agent: fit.agent, how: 'fit' } : null
}

/** How a consult's teammate was picked, as History says it: "Jev 0.82", "suggested by the worker", … */
export function consultPickLabel(pick: Pick<ConsultPick, 'how' | 'probability'>): string {
  if (pick.how === 'jev') return `Jev ${(pick.probability ?? 0).toFixed(2)}`
  if (pick.how === 'suggested') return 'suggested by the worker'
  if (pick.how === 'reviewer') return "the card's reviewer"
  return 'the best fit'
}

/** A consult's pick as the card's history keeps it: Jev with its numbers, else a fallback saying which. */
export function consultPickHow(pick: ConsultPick): PickHow {
  if (pick.how === 'jev') return jevHow({ probability: pick.probability ?? 0, anyFits: pick.anyFits ?? 0 })
  return { by: 'fallback', why: consultPickLabel(pick) }
}

/**
 * How a pick reads in History: "Jev 0.91, anyone fits 0.95" (the Choice's probability, then the companion Noul's),
 * "Assignee line", "chosen by you", "the card's assignee" (a later start of the agent), or the fallback's reason.
 */
export function pickLabel(how: PickHow): string {
  if (how.by === 'jev') return `Jev ${how.probability.toFixed(2)}, anyone fits ${how.anyFits.toFixed(2)}`
  if (how.by === 'line') return `${how.line} line`
  if (how.by === 'person') return 'chosen by you'
  if (how.by === 'assignee') return "the card's assignee"
  return how.why
}

/**
 * The card's reviewer, for a consult: the spec's `**Reviewer:**` line, else Jev's reviewer whenever Jev is clear that
 * some agent can review (jevVerdict), whatever the pick's probability; never the implementer. Null when there is no
 * clear one.
 */
export function cardReviewer(item: BoardItem, agents: Agent[], decision: Decision | undefined, renamed: RenameMap = {}): string | null {
  const named = resolveAgentRef(item.proposedReviewer, agents, renamed)
  if (named) return named.id !== item.persona ? named.id : null
  const jev = decision?.reviewer
  return jev && jev.agent !== item.persona && jevVerdict(jev, 'reviewer').act ? jev.agent : null
}

/** A consult's verdict settles its decision: approve, or approve with changes once the worker applies them. */
export const settlesDecision = (verdict: ReviewVerdict | null | undefined) => verdict === 'approve' || verdict === 'approve-with-changes'

/** After this many "request changes" in a row on one decision, the person hears that worker and consultants disagree. */
export const CONSULT_DISAGREEMENT = 3

/** A consult's text that starts with `revised:` consults again on a revised approach to an earlier decision. */
const REVISED = /^\s*revised\s*:\s*/i

/** One consult of a card, in the order the board started them: its spec key, who answered, its text and verdict. */
export type ConsultLink = { key: string; consultant: string; question: string; verdict: ReviewVerdict | null | undefined }

/** A chain's consults that have a verdict: one with none yet (or answered without one) neither ends nor breaks it. */
const answered = (chain: ConsultLink[]) => chain.filter((consult) => consult.verdict)

/**
 * A card's consults grouped by decision. A consult whose text starts with `revised:` continues the decision most
 * recently answered with "request changes" (its latest verdict); any other consult, or a `revised:` one with no such
 * decision, starts a new one. A consult in between on another decision, or one with no verdict, does not break the chain.
 */
export function consultChains(consults: ConsultLink[]): ConsultLink[][] {
  const chains: ConsultLink[][] = []
  for (const consult of consults) {
    let open: ConsultLink[] | undefined
    if (REVISED.test(consult.question)) {
      let latest = -1
      for (const chain of chains) {
        const last = answered(chain).pop()
        const at = last ? consults.indexOf(last) : -1
        if (last?.verdict === 'request-changes' && at > latest) [open, latest] = [chain, at]
      }
    }
    if (open) open.push(consult)
    else chains.push([consult])
  }
  return chains
}

/**
 * After the consult `key` was answered "request changes": the disagreement to tell the person, once, when that
 * answer makes its decision's trailing "request changes" exactly CONSULT_DISAGREEMENT (consults with no verdict are
 * skipped). Names the decision (the first line of the chain's first text) and every consultant of the chain. Null otherwise.
 */
export function consultDisagreement(consults: ConsultLink[], key: string): { decision: string; consultants: string[] } | null {
  const chain = consultChains(consults).find((entry) => entry.some((consult) => consult.key === key))
  const verdicts = chain ? answered(chain) : []
  if (!chain || verdicts[verdicts.length - 1]?.key !== key || requestChangesInARow(verdicts.map((consult) => consult.verdict ?? null)) !== CONSULT_DISAGREEMENT) return null
  const decision = chain[0].question.replace(REVISED, '').split('\n')[0].trim()
  return { decision, consultants: [...new Set(chain.map((consult) => consult.consultant))] }
}

/** The "request changes" verdicts at the end of a run of consults, oldest first: how long a decision has been disputed. */
export function requestChangesInARow(verdicts: Array<ReviewVerdict | null>): number {
  let count = 0
  for (const verdict of [...verdicts].reverse()) {
    if (verdict !== 'request-changes') break
    count += 1
  }
  return count
}

/** An unused ID from a name: "Dewi Lestari" → "dewi-lestari", then "-2", "-3" if taken. */
export function idFromName(name: string, taken: string[]): string {
  const base = idForm(name) || 'agent'
  let id = base
  for (let n = 2; taken.includes(id); n += 1) id = `${base}-${n}`
  return id
}

/**
 * The ID an agent has after a save. The ID names its files (agents/<id>.md, tasks/<id>-*.md), so it follows
 * the name: a new agent gets one from its name, and a renamed agent gets a new one, unless the old ID already
 * fits the name ("dewi-lestari" or "dewi-lestari-2" for "Dewi Lestari"). The old IDs in `renamed` are taken too:
 * started specs and their review and dependency links still reach an agent through them, so only the agent an old
 * ID leads to may take it back.
 */
export function nextAgentId(ids: string[], currentId: string | null, name: string, renamed: RenameMap = {}): string {
  const others = ids.filter((id) => id !== currentId)
  if (!name.trim()) return currentId ?? ''
  const slug = idForm(name) || 'agent'
  if (currentId && (currentId === slug || new RegExp(`^${slug}-\\d+$`).test(currentId)) && !others.includes(currentId)) return currentId
  const formerIds = Object.keys(renamed).filter((old) => renamed[old] !== currentId)
  return idFromName(name, [...others, ...formerIds])
}

/** Fold case without expanding characters, as the board reader does. */
export function foldOrdinalCase(value: string): string {
  return Array.from(value, (char) => {
    const upper = char.toUpperCase()
    return upper.length === 1 ? upper : char
  }).join('')
}

/** The longest agent ID a spec file name starts with, since IDs may hold dashes. The match ignores case as the board reader does. */
export function specOwner(name: string, ids: string[]): string | null {
  const folded = foldOrdinalCase(name)
  return ids.filter((id) => folded.startsWith(`${foldOrdinalCase(id)}-`)).sort((a, b) => b.length - a.length)[0] ?? null
}

/** A spec file name's owner: the ID prefix the name starts with, and the current agent it belongs to. */
export type SpecOwner = { prefix: string; agent: string }

/**
 * Matches the owner of a spec file name without regard to case, as `readSpec` in `board-read.ts` does. The longest
 * current ID takes precedence. For example, current `agent-a` wins over old `agent-a-archive` for `Agent-A-Archive-plan`.
 * If no current ID matches, use the longest matching old ID in `renamed` that leads to a current agent.
 * Returns null when neither matches.
 *
 * The prefix comes with the agent because an old ID and the current ID it leads to differ in length: a caller that
 * takes the owner off the name needs the prefix that is in the name, and one that names the agent needs the agent.
 */
export function specOwnerOf(name: string, ids: string[], renamed: RenameMap = {}): SpecOwner | null {
  const current = specOwner(name, ids)
  if (current) return { prefix: current, agent: current }
  const old = specOwner(name, Object.keys(renamed).filter((entry) => ids.includes(renamed[entry])))
  return old ? { prefix: old, agent: renamed[old] } : null
}

/**
 * The current agent a spec file name belongs to, matching IDs without regard to case as the board reader does.
 * Returns null when the name starts with no current ID and no old ID that leads to one.
 */
export function specOwnerWithRenamed(name: string, ids: string[], renamed: RenameMap = {}): string | null {
  return specOwnerOf(name, ids, renamed)?.agent ?? null
}

/** The ID form of an agent's name ("Dewi Lestari" → dewi-lestari), as long as an ID made from a name may be; '' when it has none. */
export function idForm(name: string): string {
  return slugify(name, 28)
}

/** File-name form of a title or name: lowercase letters, digits and dashes. */
export function slugify(text: string, max = 48): string {
  const slug = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '')
  return /^[a-z]/.test(slug) ? slug : slug ? `t-${slug}` : ''
}

/** The spec's lines the details show in the side panel (or not at all), never in the description. */
const HEADER_LINE = /^\*\*(?:Priority|Branch|Worktree|From|Assignee|Reviewer|Depends on|Reviews):\*\*/i

/**
 * The brief as the ticket body: without its "# Task:" heading (the dialog's title), the header lines above its
 * first section (Priority, Branch, Worktree, From, Assignee, Reviewer, Depends on, Reviews) and the `## Review` section.
 */
export function briefBody(brief: string): string {
  const text = brief.replace(/\r\n/g, '\n').replace(/^\s*#\s+Task:[^\n]*\n?/, '')
  const review = /^## Review\s*$/m.exec(text)
  const lines = (review ? text.slice(0, review.index) : text).split('\n')
  const firstSection = lines.findIndex((line) => /^#{1,6}\s/.test(line))
  return lines
    .filter((line, index) => !((firstSection < 0 || index < firstSection) && HEADER_LINE.test(line.trim())))
    .join('\n')
    .trim()
}

/** A `**Name:**` line of the brief; null without one. */
export function briefField(brief: string | undefined, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^\\*\\*${escaped}:\\*\\*\\s*(.+?)\\s*$`, 'im').exec(brief ?? '')?.[1] ?? null
}

/**
 * Whether the board handles an Orca task as failed: Orca says `failed`, or `blocked` while its worker ended with no
 * decision gate pending (the reader's `workerEnded`, board-read.ts). A review that does counts as stopped.
 */
export function countsAsFailed(task: { status: string | null; workerEnded?: boolean } | null | undefined): boolean {
  return task?.status === 'failed' || (task?.status === 'blocked' && task.workerEnded === true)
}

/**
 * A round its worker reported as failed: the board handles its task as failed (countsAsFailed), and the worker's
 * report is there (a worker that marks its round failed, for example because a check outside its change fails). The
 * worker did the work and said what is wrong, so once a person starts its review it is reviewed, sent back and merged
 * like a completed round (roundReported). The board starts no review of it by itself (needsReviewer).
 */
export function reportedFailed(task: { status: string | null; workerEnded?: boolean; report?: BoardReport | null } | null | undefined): boolean {
  return countsAsFailed(task) && Boolean(task?.report)
}

/** Whether a round's worker reported: it completed, or it reported the round as failed (reportedFailed). */
export function roundReported(task: { status: string | null; workerEnded?: boolean; report?: BoardReport | null } | null | undefined): boolean {
  return task?.status === 'completed' || reportedFailed(task)
}

/** How the card names the worker and the report subject when a round was reported as failed. */
export function reportedFailedText(worker: string, round: number, subject: string | null | undefined): string {
  const text = reportedFailureText(`${worker} reported round ${round} as failed`, subject)
  return subject?.trim() ? text : `${text}.`
}

export function reportedReviewFailureText(reviewer: string, subject: string | null | undefined): string {
  const text = reportedFailureText(`${reviewer} reported the review as failed`, subject)
  return subject?.trim() ? text : withSentenceStop(text)
}

function reviewFailureReportText(key: string, reviewer: string, review: BoardItem | null | undefined): string | null {
  const report = review?.key === key ? latestReportOf(review) : null
  return report ? reportedReviewFailureText(reviewer, report.subject) : null
}

export function reportedTriageFailureText(lead: string, subject: string | null | undefined): string {
  return reportedFailureText(`${lead} reported the triage as failed`, subject)
}

/** Add the failed report's subject, or explain that it had none. */
export function reportedFailureText(text: string, subject: string | null | undefined): string {
  const said = subject?.trim()
  return said ? `${text}: ${said}` : `${text}, with no subject`
}

/** How a round ended, or where it is: "succeeded", "failed", "working", … */
export function roundStatus(round: Pick<TaskRound, 'status' | 'report' | 'workerEnded'>): string {
  if (countsAsFailed(round)) return 'failed'
  switch (round.status) {
    case 'completed':
      return round.report?.outcome ?? 'completed'
    case 'dispatched':
      return 'working'
    case 'pending':
    case 'ready':
      return 'queued'
    default:
      return round.status ?? 'unknown'
  }
}

/**
 * What a round ran with, for the Report and Reviewer headers: "claude-opus-5-5 · high", or "default model" when the
 * agent had none set. Null for a round the board has no record of (not started by the board, or started before it kept them).
 */
export function roundLaunchLabel(round: Pick<TaskRound, 'model' | 'effort'>): string | null {
  if (round.model === undefined) return null
  return [round.model ?? 'default model', round.effort].filter(Boolean).join(' · ')
}

/** The card's rounds, oldest first; before `board.item` answers, the latest one from the card itself. */
export function roundsOf(item: BoardItem): TaskRound[] {
  if (item.rounds?.length) return item.rounds
  if (!item.taskId) return []
  return [{ round: item.olderTaskIds.length + 1, taskId: item.taskId, title: null, status: item.status, workerEnded: item.workerEnded, createdAt: item.createdAt, completedAt: item.completedAt, report: item.report, persona: item.persona }]
}

export type StepTone = 'backlog' | 'progress' | 'review' | 'done' | 'danger' | 'note'
/**
 * One History step. `when` is the exact time; a review line written with only a date has `when` null and `date`.
 * `estimated`: the spec was saved again after the task started, so its first save is not known; `when` is the first start.
 */
/** `command`: a command the person may copy (a question's answer command). */
export type Step = { title: string; aside: string; when: number | null; date: string | null; by: string | null; detail: string; tone: StepTone; estimated?: boolean; consult?: string; triage?: string; command?: string }

function lineTone(head: string): StepTone {
  if (/^(Approved|Merged|Closed)/.test(head)) return 'done'
  if (/^Changes requested/.test(head)) return 'danger'
  if (/^(Interim|Rework)/.test(head)) return 'review'
  return 'note'
}

const VERDICT_TONE: Record<ReviewVerdict, StepTone> = { approve: 'done', 'approve-with-changes': 'review', 'request-changes': 'danger' }
const DAY_MS = 86_400_000
const dayStart = (date: string) => Date.parse(`${date}T00:00:00Z`)

/** The name in a `**From:**` line's value ("Agent Lead (agent-lead), through inbox/" → Agent Lead). */
export function fromName(from: string): string {
  return from.split(/,| through /)[0].replace(/\s*\([^)]*\)\s*$/, '').trim() || from
}

/** The name on a brief's `**From:**` line; null without one. */
export function specFrom(brief: string | undefined): string | null {
  const from = briefField(brief, 'From')
  return from ? fromName(from) : null
}

/** "Follow-up from <lead>'s triage of <task>" for a card a triage wrote; null for any other card. */
export function followUpLabel(item: Pick<BoardItem, 'followUpOf' | 'followUpFrom'>): string | null {
  if (!item.followUpOf) return null
  return `Follow-up from ${item.followUpFrom ? fromName(item.followUpFrom) : 'the lead'}'s triage of "${item.followUpOf}"`
}

/** Who wrote the spec: its `**From:**` line ("Agent Lead (agent-lead), through inbox/" → Agent Lead), the board for a review, else you. */
function specAuthor(item: BoardItem): string | null {
  const from = specFrom(item.brief)
  if (from) return from
  if (linkOf(item)) return 'Orchestra Board'
  return item.specFile ? 'You' : null
}

/** One consult a worker recorded in its report's Consults section: who it asked, and its lines on it. */
export type ReportConsult = { who: string; text: string }

const CONSULTS_HEADING = /^\s*(?:#{1,6}\s*\**\s*Consults?\b[^\n]*|\*\*Consults?:?\*\*:?)\s*$/i
const ANY_HEADING = /^\s*(?:#{1,6}\s+\S|\*\*[^*\n]+\*\*:?\s*$)/
const LIST_START = /^\s{0,3}(?:[-*+]|\d+[.)])\s+/

/**
 * The consults a worker recorded under a **Consults** heading in its report (a `## Consults` heading or a bold
 * `**Consults**` line), one per list item, or one per paragraph when the section has no list. "None" counts as none.
 * `who` is the first bold name of an entry, else the text before its first `:`, `—` or ` - `.
 */
export function reportConsults(body: string | null | undefined): ReportConsult[] {
  const lines = (body ?? '').replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex((line) => CONSULTS_HEADING.test(line))
  if (start < 0) return []
  const section: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (ANY_HEADING.test(line) && !LIST_START.test(line)) break
    section.push(line)
  }
  const listed = section.some((line) => LIST_START.test(line))
  const entries: string[] = []
  let open = false
  for (const line of section) {
    if (!line.trim()) {
      // A blank line ends a paragraph; in a list, only the next item ends an entry.
      if (!listed) open = false
      continue
    }
    const starts = listed ? LIST_START.test(line) : !open
    if (starts || !entries.length) entries.push(line.replace(LIST_START, '').trim())
    else entries[entries.length - 1] = `${entries[entries.length - 1]} ${line.trim()}`
    open = true
  }
  return entries.filter((text) => text && !/^(none|no consults?|nobody|-)\.?$/i.test(text)).map((text) => ({ who: consultWho(text), text }))
}

const OUTCOME_LABEL: Record<TriageOutcome, string> = {
  blocks: 'Blocks this task',
  'ready-for-agent': 'Task',
  'ready-for-human': 'Question for you',
  'needs-info': 'Needs info',
  wontfix: 'Wontfix'
}

/**
 * One triaged group as a History line: its outcome, the thing, then its detail (the reason, the task it wrote, or the
 * record that rejected it before), and last who raised its items (triageRaisedBy). On the group's own line: History's
 * Markdown has no nested lists, so a sub-bullet would read as one more group.
 */
function triageLine(item: TriageItem, list: TriageListed[] | null): string {
  const raised = triageRaisedBy(item, list)
  return `- **${OUTCOME_LABEL[item.outcome]}:** ${item.text}${item.detail ? ` — ${item.detail}` : ''}${item.recommends ? ` — recommends: ${item.recommends}` : ''}${raised ? ` · ${raised}` : ''}`
}

/** A triage's item list: its spec's, else the one the card's history kept (triageItems). */
export function triageListOf(triage: Pick<BoardItem, 'brief' | 'triageItems'>): TriageListed[] | null {
  return triageItemList(triage.brief) ?? (triage.triageItems?.length ? triage.triageItems : null)
}

/** The text under a `## <name>` heading of a brief, up to the next heading of that level; '' without one. */
export function briefSection(brief: string | undefined, name: string): string {
  const lines = (brief ?? '').replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex((line) => line.trim().toLowerCase() === `## ${name.toLowerCase()}`)
  if (start < 0) return ''
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^#{1,2}\s/.test(line))
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim()
}

/** The round that was running at `at`: the latest one started at or before it. */
function roundAt(rounds: TaskRound[], at: number): TaskRound | undefined {
  return rounds.filter((round) => (parseUtc(round.createdAt) ?? Infinity) <= at).at(-1)
}

function consultWho(text: string): string {
  const bold = /\*\*([^*]+?)\*\*/.exec(text)?.[1]
  const raw = bold ?? text.split(/:|—|\s-\s/)[0]
  return raw.replace(/^(asked|consulted)\s+/i, '').replace(/[:.,]+$/, '').trim()
}

type Keyed = Step & { key: number }

/** Who did a step, and how the board picked them when the card's history says: "Agent A · Jev 0.91, anyone fits 0.95". */
const withPick = (who: string, picked: RoundPick | undefined) => (picked ? `${who} · ${pickLabel(picked.how)}` : who)

/**
 * The Merged line the board writes for a merge it found made with git outside it (recordOutsideMerge in
 * task-actions.ts), or for its own Approve & merge (recordBoardMerge).
 */
const BOARD_MERGE = /^(detected|merged) by Orchestra Board: (\S+) is in (\S+) at ([0-9a-f]+)$/

/** The merge commit a Merged verdict names (one the board detected or made), the latest first; null when none does. */
export function recordedMerge(lines: string[]): string | null {
  for (const entry of reviewEntries(lines).reverse()) {
    const found = entry.head === 'Merged' ? BOARD_MERGE.exec(entry.by ?? '') : null
    if (found) return found[4]
  }
  return null
}

/** The most of an update's first line a History title shows; the whole update opens on click. */
const STEER_TITLE_LIMIT = 120

/** "Steered · <who>: <first line>" for a Steer line, with the rest (all of it, when the title is cut) on opening; nothing for any other line. */
function steerStep(entry: ReviewEntry, agents: Agent[]): Partial<Step> {
  if (entry.head !== STEER_HEAD) return {}
  const who = steerAuthor(entry.by, agents)
  const [first = '', ...rest] = entry.note.split('\n')
  const cut = first.length > STEER_TITLE_LIMIT
  const shown = cut ? `${first.slice(0, STEER_TITLE_LIMIT).trimEnd()}…` : first
  const detail = (cut ? entry.note : rest.join('\n')).trim()
  return { title: `Steered · ${who}${shown ? `: ${shown}` : ''}`, by: who, detail, tone: 'progress' }
}

/** "Replaces <removed>" and "Now waits for <replacement> (replaced <removed>)" from a removal's lines; nothing for any other line. */
function replacementStep(entry: ReviewEntry): Partial<Step> {
  if (entry.head !== REPLACES_HEAD && entry.head !== NOW_WAITS_HEAD) return {}
  return { title: `${entry.head} ${entry.note}`, detail: '' }
}

/** "Merged outside the board · <merge commit>", by the board, for that line; nothing for any other line. */
function outsideMergeStep(entry: ReviewEntry): Partial<Step> {
  const found = entry.head === 'Merged' ? BOARD_MERGE.exec(entry.by ?? '') : null
  if (!found) return {}
  const [, how, branch, base, merge] = found
  return { title: how === 'merged' ? 'Merged from the board' : 'Merged outside the board', aside: merge, by: 'Orchestra Board', detail: entry.note || `${branch} is in ${base} at ${merge}.` }
}

/**
 * Everything done on a card, oldest first: the spec written, each round started and reported, each review
 * started and delivered, and the `## Review` lines (Changes requested, Rework, Approved, …) with their notes.
 * A line with only a date sits where it was written: a Changes requested or Rework line just before the round
 * it started, any other line after the last step of its day; never before the line above it.
 */
export function historySteps(item: BoardItem, agents: Agent[] = []): Step[] {
  const timed: Keyed[] = []
  const rounds = roundsOf(item)
  const name = (persona: string | undefined) => personaName(persona ?? item.persona, agents)
  const starts = rounds.map((round) => parseUtc(round.createdAt))
  const firstStart = starts.find((start) => start !== null) ?? null
  const specSaved = parseUtc(item.specModified)
  const several = rounds.length > 1

  if (specSaved !== null || firstStart !== null) {
    const estimated = specSaved === null || (firstStart !== null && specSaved > firstStart + SAME_MOMENT_MS)
    const at = estimated ? (firstStart as number) : Math.min(specSaved as number, firstStart ?? Infinity)
    timed.push({ key: at - 1, title: 'Spec written', aside: '', when: at, date: null, by: specAuthor(item), detail: '', tone: 'backlog', estimated })
  }
  rounds.forEach((round, index) => {
    const label = several || round.round > 1 ? ` (round ${round.round})` : ''
    const started = starts[index]
    const finished = parseUtc(round.completedAt)
    if (started !== null) timed.push({ key: started, title: `Started${label}`, aside: '', when: started, date: null, by: withPick(name(round.persona), round.picked), detail: '', tone: 'progress' })
    if (finished === null) return
    const failed = countsAsFailed(round) || round.report?.outcome === 'failed'
    timed.push({
      key: finished,
      title: `${failed ? 'Reported failure' : 'Reported'}${label}`,
      aside: started !== null ? `took ${formatDuration(finished - started)}` : '',
      when: finished,
      date: null,
      by: name(round.persona),
      detail: round.report?.subject ?? '',
      tone: failed ? 'danger' : 'review'
    })
  })
  for (const review of item.reviewTasks ?? []) {
    const label = review.reviewRound ? ` (round ${review.reviewRound})` : ''
    const started = parseUtc(review.createdAt)
    const finished = parseUtc(review.completedAt)
    const picked = review.rounds?.find((round) => round.picked)?.picked
    if (started !== null) timed.push({ key: started, title: `Review started${label}`, aside: '', when: started, date: null, by: withPick(name(review.persona), picked), detail: '', tone: 'review' })
    if (finished === null) continue
    const stopped = countsAsFailed(review)
    const report = latestReportOf(review)
    const verdict = stopped ? null : reviewVerdict(review.report?.subject)
    const state = stopped ? (report ? 'Review reported as failed' : 'Review stopped') : 'Review delivered'
    timed.push({
      key: finished,
      title: `${state}${label}`,
      aside: verdict ? VERDICT_LABEL[verdict] : '',
      when: finished,
      date: null,
      by: name(review.persona),
      detail: stopped && report ? reportedReviewFailureText(name(review.persona), report.subject) : (review.report?.subject ?? ''),
      tone: stopped ? 'danger' : verdict ? VERDICT_TONE[verdict] : 'review'
    })
  }
  // A consult through the board is a card of its own; one inside the worker's session is in the round's report.
  for (const consult of item.consultTasks ?? []) {
    const asked = parseUtc(consult.createdAt)
    if (asked === null) continue
    const finished = parseUtc(consult.completedAt)
    const question = briefSection(consult.brief, 'Question')
    const answer = consult.rounds?.at(-1)?.report ?? consult.report
    // The verdict comes first in the answer's subject, as a review's does; an approve settles the decision.
    const verdict = finished === null ? null : reviewVerdict(answer?.subject)
    const settled = settlesDecision(verdict)
    const detail = [question && `**Question:** ${question}`, answer?.subject && `**Answer:** ${answer.subject}`, settled && 'The decision is settled.'].filter(Boolean).join('\n\n')
    const failed = consult.status === 'failed'
    const state = failed ? 'stopped' : finished === null ? 'answering' : verdict ? `${VERDICT_LABEL[verdict]}${settled ? ' · settled' : ''}` : ''
    // How the board picked the teammate: the card's history, else the consult spec's `**Picked:**` line (a consult
    // started before the board kept either has none).
    const kept = consult.rounds?.find((round) => round.picked)?.picked
    const picked = kept ? pickLabel(kept.how) : briefField(consult.brief, 'Picked')
    const title = `Consulted ${name(consult.persona)} · ${picked ? `${picked} · ` : ''}round ${consult.consultRound ?? 1}`
    const tone: StepTone = failed ? 'danger' : verdict ? VERDICT_TONE[verdict] : 'note'
    timed.push({ key: asked, title, aside: state, when: asked, date: null, by: name(roundAt(rounds, asked)?.persona), detail, tone, consult: consult.key })
  }
  // What a report or a review leaves over (its Follow-ups section): a Handoff to the lead's triage, or to you.
  const handoff = (at: number, round: number, who: string, items: string[], by: string) =>
    timed.push({ key: at + 0.25, title: `Handoff · ${who}${several || round > 1 ? ` · round ${round}` : ''}`, aside: `${items.length} follow-up${items.length === 1 ? '' : 's'}`, when: at, date: null, by, detail: items.map((text) => `- ${text}`).join('\n'), tone: 'note' })
  for (const round of rounds) {
    const reported = parseUtc(round.completedAt)
    const items = reported === null ? [] : round.followUps ?? followUps(round.report?.body)
    if (reported !== null && items.length) handoff(reported, round.round, 'from the work', items, name(round.persona))
  }
  for (const review of item.reviewTasks ?? []) {
    const finished = parseUtc(review.completedAt)
    const items = finished === null ? [] : (review.rounds?.at(-1)?.followUps ?? followUps(latestReportOf(review)?.body))
    if (finished !== null && items.length) handoff(finished, review.reviewRound ?? 1, 'from the review', items, name(review.persona))
  }
  // The lead's triage of an approved round: when it started, then what it made of each item.
  for (const triage of item.triageTasks ?? []) {
    const started = parseUtc(triage.createdAt)
    if (started === null) continue
    const lead = name(triage.persona)
    const round = triage.triageRound ?? 1
    const finished = parseUtc(triage.completedAt)
    const failed = countsAsFailed(triage)
    timed.push({ key: started, title: `Triage started · round ${round}`, aside: finished === null && !failed ? 'triaging' : '', when: started, date: null, by: lead, detail: '', tone: 'note', triage: finished === null ? triage.key : undefined })
    const report = latestReportOf(triage)
    if (failed) {
      const state = report ? 'Triage reported as failed' : 'Triage stopped'
      const detail = report
        ? `${reportedTriageFailureText(lead, report.subject)}\n\nNothing was triaged, and the card waits for you.`
        : 'The lead stopped without a report: nothing was triaged, and the card waits for you.'
      timed.push({ key: (finished ?? started) + 0.1, title: `${state} · round ${round}`, aside: '', when: finished ?? started, date: null, by: lead, detail, tone: 'danger' })
      continue
    }
    if (finished === null) continue
    const parsed = triageReportItems(triage)
    const blocks = parsed.items.some((entry) => entry.outcome === 'blocks')
    // A triage is read-only: one that changed the task's worktree is said first, since the review never saw that change.
    const changed = triage.rounds?.at(-1)?.worktreeChanged
    const warning = changed ? `**The triage changed the task's worktree** (${changed}): the review did not see this change, and nothing goes back by itself.` : ''
    const list = triageListOf(triage)
    const detail = parsed.items.length
      ? [warning, [...parsed.items.map((entry) => triageLine(entry, list)), ...parsed.raw.map((line) => `- ${line}`)].join('\n'), triageUnplaced(parsed.items, list)].filter(Boolean).join('\n\n')
      : [warning, `The triage gave no items in the board's format, so nothing blocks and the card goes to you.${report?.subject ? ` Its report: **${report.subject}**` : ''}`, ...parsed.raw.map((line) => `- ${line}`)].filter(Boolean).join('\n\n')
    const aside = changed ? 'changed the worktree' : blocks ? 'blocks the merge' : 'ready to merge'
    timed.push({ key: finished, title: `${lead} triaged · ${triageSummary(parsed.items)}`, aside, when: finished, date: null, by: lead, detail, tone: blocks || changed ? 'danger' : 'done', triage: triage.key })
  }
  // The lead's questions, each with where it stands, the answer and what the lead did with it.
  const agentName = (id: string) => personaName(id, agents)
  for (const question of item.questions ?? []) {
    const asked = Date.parse(question.askedAt)
    if (Number.isNaN(asked)) continue
    const action = isAction(question)
    const lead = question.lead ? agentName(question.lead) : 'The lead'
    const outcome = question.acted ? `${questionOutcomeText(question)}${question.acted.changed ? ` (**the run changed the worktree:** ${question.acted.changed})` : ''}` : ''
    const detail = [
      question.text,
      question.recommends ? `${lead} recommends: ${question.recommends}` : '',
      answeredText(question, agentName) ?? '',
      outcome
    ].filter(Boolean)
    const open = questionOpen(question)
    const command = questionCommand(question)
    timed.push({
      key: asked + 0.3,
      title: `${action ? 'Action' : 'Question'} ${question.n} for you`,
      aside: questionStatusText(question, agentName),
      when: asked,
      date: null,
      by: lead,
      detail: detail.join('\n\n'),
      tone: open ? 'review' : question.status === 'acted' || question.closed ? 'done' : 'note',
      ...(command ? { command } : {})
    })
  }
  for (const round of rounds) {
    const reported = parseUtc(round.completedAt)
    if (reported === null) continue
    reportConsults(round.report?.body).forEach((consult, index) => {
      const who = namedAgent(consult.who, agents)?.name ?? consult.who
      timed.push({ key: reported - 0.5 + index / 100, title: `Consulted ${who} · round ${round.round}`, aside: 'in the session', when: reported, date: null, by: name(round.persona), detail: consult.text, tone: 'note' })
    })
  }

  const keys = timed.map((step) => step.key)
  const lastKey = keys.length ? Math.max(...keys) : 0
  const lines: Keyed[] = []
  let previous = -Infinity
  // The round the last Changes requested (or Rework) line led into, and whether its Rework line is still to come.
  let roundIndex = 0
  let awaitingRework = false
  // The first round after `roundIndex` that starts on or after `from`, and after the line above.
  const nextRound = (from: number) =>
    starts.findIndex((start, index) => index > roundIndex && start !== null && start >= from && start - 1 >= previous)
  for (const entry of reviewEntries(item.review?.lines ?? [])) {
    if (!entry.head) continue
    const reopens = /^(Changes requested|Rework)/.test(entry.head)
    let round = -1
    if (reopens) {
      // A Rework line belongs to the round its Changes requested line opened; without one it opens the next round.
      round = /^Rework/.test(entry.head) && awaitingRework ? roundIndex : nextRound(entry.when ?? (entry.date ? dayStart(entry.date) : previous))
      awaitingRework = /^Changes requested/.test(entry.head) && round !== -1
      if (round !== -1) roundIndex = round
    }
    let key: number
    if (entry.when !== null) key = entry.when
    else if (entry.date) {
      const sameDay = keys.filter((at) => at < dayStart(entry.date as string) + DAY_MS)
      key = round !== -1 ? (starts[round] as number) - 1 : sameDay.length ? Math.max(...sameDay) + 1 : dayStart(entry.date)
    } else key = previous === -Infinity ? lastKey + 1 : previous
    key = Math.max(key, previous)
    previous = key
    // A send-back for the lead's triage, the board's or the person's, is the lead's merge gate: no review round.
    const aside = entry.head === 'Changes requested' && isTriageHandback(entry) ? 'uses no review round' : ''
    const step: Keyed = { key, title: entry.head, aside, when: entry.when, date: entry.when === null ? entry.date : null, by: entry.by, detail: entry.note, tone: lineTone(entry.head) }
    lines.push({ ...step, ...outsideMergeStep(entry), ...steerStep(entry, agents), ...replacementStep(entry) })
  }
  // The sort is stable: a line keeps its place after a step of the same moment, and the lines their written order.
  return [...timed, ...lines].sort((a, b) => a.key - b.key).map(({ key: _key, ...step }) => step)
}

export type FlowDims = { nodeW: number; nodeH: number; gapX: number; laneGap: number; gutter: number; pad: number }
export type Point = { x: number; y: number }
export type FlowNode = { item: BoardItem; lane: number; slot: number; x: number; y: number; moved: boolean }
export type FlowLane = { persona: string; y: number }
export type FlowLayout = {
  lanes: FlowLane[]
  nodes: FlowNode[]
  edges: Array<{ from: FlowNode; to: FlowNode }>
  backlogX: number | null
  width: number
  height: number
}

export const FLOW_DIMS: FlowDims = { nodeW: 240, nodeH: 88, gapX: 56, laneGap: 32, gutter: 132, pad: 28 }

/**
 * One lane per persona, time running left to right. A task never sits left of the task started
 * before it, nor left of (or level with) a task it depends on; tasks in different lanes may share
 * a column, which is how parallel work shows. Specs not yet in Orca follow after a gap, by priority.
 * `positions` are cards the person dragged; they keep that spot until the layout is reset.
 */
export function layoutFlow(items: BoardItem[], agents: Agent[] = [], positions: Record<string, Point> = {}, dims: FlowDims = FLOW_DIMS): FlowLayout {
  const started = items
    .filter((item) => parseUtc(item.createdAt) !== null)
    .sort((a, b) => (parseUtc(a.createdAt) as number) - (parseUtc(b.createdAt) as number) || a.key.localeCompare(b.key))
  const backlog = items
    .filter((item) => parseUtc(item.createdAt) === null)
    .sort((a, b) => rank(a) - rank(b) || a.time.localeCompare(b.time))

  const lanePersonas = personasOf([...started, ...backlog], agents)
  const laneOf = new Map(lanePersonas.map((persona, index) => [persona, index]))
  const laneLast = new Map<number, number>()
  const slotOfTask = new Map<string, number>()
  const placed: Array<{ item: BoardItem; lane: number; slot: number }> = []

  let previousSlot = 0
  for (const item of started) {
    const lane = laneOf.get(item.persona) as number
    let slot = Math.max(previousSlot, (laneLast.get(lane) ?? -1) + 1)
    for (const dep of item.deps) {
      const depSlot = slotOfTask.get(dep)
      if (depSlot !== undefined) slot = Math.max(slot, depSlot + 1)
    }
    laneLast.set(lane, slot)
    if (item.taskId) slotOfTask.set(item.taskId, slot)
    previousSlot = slot
    placed.push({ item, lane, slot })
  }

  const backlogStart = started.length ? previousSlot + 2 : 0
  const backlogLast = new Map<number, number>()
  for (const item of backlog) {
    const lane = laneOf.get(item.persona) as number
    const slot = (backlogLast.get(lane) ?? backlogStart - 1) + 1
    backlogLast.set(lane, slot)
    placed.push({ item, lane, slot })
  }

  const laneHeight = dims.nodeH + dims.laneGap
  const xOf = (slot: number) => dims.gutter + dims.pad + slot * (dims.nodeW + dims.gapX)
  const yOf = (lane: number) => dims.pad + lane * laneHeight
  const nodes: FlowNode[] = placed.map(({ item, lane, slot }) => {
    const moved = positions[item.key]
    return { item, lane, slot, x: moved?.x ?? xOf(slot), y: moved?.y ?? yOf(lane), moved: Boolean(moved) }
  })
  const nodeOfTask = new Map(nodes.filter((node) => node.item.taskId).map((node) => [node.item.taskId as string, node]))
  const edges = nodes.flatMap((to) =>
    to.item.deps.flatMap((dep) => {
      const from = nodeOfTask.get(dep)
      return from ? [{ from, to }] : []
    })
  )
  const maxSlot = placed.reduce((max, entry) => Math.max(max, entry.slot), 0)
  const baseWidth = xOf(maxSlot) + dims.nodeW + dims.pad
  const baseHeight = dims.pad * 2 + Math.max(1, lanePersonas.length) * laneHeight - dims.laneGap
  return {
    lanes: lanePersonas.map((persona, index) => ({ persona, y: yOf(index) })),
    nodes,
    edges,
    backlogX: backlog.length && started.length ? xOf(backlogStart) - dims.gapX : null,
    width: Math.max(baseWidth, ...nodes.map((node) => node.x + dims.nodeW + dims.pad)),
    height: Math.max(baseHeight, ...nodes.map((node) => node.y + dims.nodeH + dims.pad))
  }
}

/** A curve from the right edge of `from` to the left edge of `to`, bending back when `to` sits left. */
export function edgePath(from: Point, to: Point, dims: FlowDims = FLOW_DIMS): string {
  const x1 = from.x + dims.nodeW
  const y1 = from.y + dims.nodeH / 2
  const x2 = to.x - 2
  const y2 = to.y + dims.nodeH / 2
  const dx = Math.max(48, Math.abs(x2 - x1) / 2)
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
}

export const snap = (value: number, grid = 8) => Math.round(value / grid) * grid

const FIT_LEVELS: FitLevel[] = ['Strong fit', 'Good fit', 'Partial fit', 'Poor fit']

/** Jev's fits grouped by level, Strong to Poor, each level's agents best score first; a level with no agent is left out. */
export function fitsByLevel(decision: Decision | undefined): Array<{ level: FitLevel; fits: Array<{ agent: string } & FitScore> }> {
  const ranked = rankedFits(decision)
  return FIT_LEVELS.map((level) => ({ level, fits: ranked.filter((fit) => fit.level === level) })).filter((group) => group.fits.length > 0)
}

/** Workers ranked by Jev's fit score for a card, best first. */
export function rankedFits(decision: Decision | undefined): Array<{ agent: string } & FitScore> {
  if (!decision?.fits) return []
  return Object.entries(decision.fits)
    .map(([agent, fit]) => ({ agent, ...fit }))
    .sort((a, b) => b.score - a.score)
}

/** Effort levels the board knows per CLI, offered next to a typed model when Orca's model list is empty. */
export const KNOWN_EFFORTS: Record<string, Array<{ value: string; label: string }>> = {
  claude: [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Extra high' },
    { value: 'max', label: 'Max' }
  ],
  codex: [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Extra high' }
  ],
  pi: [
    { value: 'off', label: 'Off' },
    { value: 'minimal', label: 'Minimal' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Extra high' },
    { value: 'max', label: 'Max' }
  ]
}

/**
 * The Effort choices for an agent's model: the listed model's levels, or with no model list the CLI's known levels
 * once a model is typed. A chosen level the choices lack stays one of them, so opening and saving never drops it.
 */
export function effortChoices(models: CatalogModel[], cli: string, model: string, current: string | null): Array<{ value: string; label: string }> {
  if (!model.trim()) return []
  const listed = models.find((entry) => entry.id === model)
  const base = listed ? listed.efforts : models.length ? [] : KNOWN_EFFORTS[cli] ?? []
  return current && !base.some((entry) => entry.value === current) ? [...base, { value: current, label: current }] : base
}

/** Whether a new model keeps the chosen effort: only a listed model that lacks the level drops it, never an empty list. */
export function keepsEffort(models: CatalogModel[], nextModel: string, effort: string): boolean {
  if (!models.length) return true
  return Boolean(models.find((entry) => entry.id === nextModel)?.efforts.some((entry) => entry.value === effort))
}

/**
 * Detect again's message: what changed between two `agents.detect` results among the agents Orca has installed and
 * enabled (found, gone, a different model count), or that nothing did. `before` is null when no earlier result was
 * read: there is nothing to compare. With `catalogError` the agents carry no models, so their counts are not compared.
 */
export function detectChange(before: DetectedAgent[] | null, after: DetectedAgent[], catalogError: string | null = null): string {
  const usable = (list: DetectedAgent[]) => new Map(list.filter((entry) => entry.installed && entry.enabled).map((entry) => [entry.id, entry]))
  const now = usable(after)
  const agents = `${now.size} agent${now.size === 1 ? '' : 's'}`
  const catalog = catalogError ? `; Orca's model list could not be read: ${catalogError}` : ''
  if (!before) return `Detected again: ${agents}${catalog}`
  const was = usable(before)
  const changes: string[] = []
  for (const [id, entry] of now) if (!was.has(id)) changes.push(`found ${entry.label}`)
  for (const [id, entry] of was) if (!now.has(id)) changes.push(`${entry.label} is no longer installed or enabled`)
  for (const [id, entry] of now) {
    const old = was.get(id)
    if (old && !catalogError && old.models.length !== entry.models.length) changes.push(`${entry.label} has ${entry.models.length} model${entry.models.length === 1 ? '' : 's'} (was ${old.models.length})`)
  }
  return `${changes.length ? `Detected again: ${changes.join('; ')}` : `Detected again: no change (${agents})`}${catalog}`
}

/**
 * Start session's command rows: the orchestra-board command for an agent, in a new tab and in the session it is
 * typed in. Neither carries the dialog's topic; the person adds one after the command when they want it.
 */
export function sessionCommands(agent: Pick<Agent, 'id' | 'name'>): { label: string; text: string }[] {
  const handle = /^[a-z0-9-]+$/i.test(agent.name) ? agent.name.toLowerCase() : agent.id
  return [
    { label: 'In a new tab, from any CLI agent in this repository', text: `orchestra-board agent ${handle} --new` },
    { label: 'In the session you type it in', text: `orchestra-board agent ${handle}` }
  ]
}

/** The longest note the person may give the conflict resolver from View conflicts (task.resolve refuses a longer one). */
export const RESOLVE_NOTE_LIMIT = 4000

/** View conflicts: the unchanged lines shown on each side of a conflict; the rest of a run is folded. */
export const CONFLICT_CONTEXT = 3

/** View changes' file filter: the files whose path or old path holds the text, ignoring case; an empty filter keeps them all. */
export function filterDiffFiles<T extends Pick<DiffFile, 'path' | 'oldPath'>>(files: T[], filter: string): T[] {
  const needle = filter.trim().toLowerCase()
  if (!needle) return files
  return files.filter((file) => file.path.toLowerCase().includes(needle) || Boolean(file.oldPath?.toLowerCase().includes(needle)))
}

/**
 * The details' one time row for a round: Finished "<relative> · took <duration>" once it finished, else Started
 * "<relative> · stopped" when its task stopped without finishing (countsAsFailed), "· blocked" while its task
 * is blocked and its worker has not ended, or "· working" otherwise. Null before a start.
 * `started` and `finished` are for the row's tooltip.
 */
export function roundTime(
  item: Pick<BoardItem, 'createdAt' | 'completedAt' | 'status' | 'workerEnded'>,
  now: number
): { label: 'Started' | 'Finished'; text: string; started: number; finished: number | null } | null {
  const started = parseUtc(item.createdAt)
  if (started === null) return null
  const finished = parseUtc(item.completedAt)
  if (finished !== null) return { label: 'Finished', text: `${relativeTime(finished, now)} · took ${formatDuration(finished - started)}`, started, finished }
  const activity = countsAsFailed(item) ? 'stopped' : item.status === 'blocked' ? 'blocked' : 'working'
  return { label: 'Started', text: `${relativeTime(started, now)} · ${activity}`, started, finished: null }
}

/**
 * A card's state label as a short pill: a card waiting for other tasks counts them ("Waiting for 2 tasks"), since
 * the label the board writes lists every title; any other card keeps its label.
 */
export function shortLabel(item: Pick<BoardItem, 'state' | 'label' | 'waitingFor'>): string {
  if (item.state !== 'waiting' || item.waitingFor.length === 0) return item.label
  const count = item.waitingFor.length
  return `Waiting for ${count} task${count === 1 ? '' : 's'}`
}

/** The most lines a failure note quotes from a check's output. */
export const FAILURE_EXCERPT_LIMIT = 60
/** The lines a failure note quotes from the end of an output that marks no failure. */
export const FAILURE_TAIL = 20

/** A header a common test runner prints once before every failure: node's, jest's, rspec's, pytest's. */
const FAILURE_HEADER = [/^\s*✖ failing tests:?\s*$/i, /^\s*Summary of all failing tests\s*$/i, /^\s*Failures:\s*$/, /^\s*=+.*\bFAILURES\b.*=+\s*$/]
/**
 * A line that starts one failure in a common test runner's output: go test's, jest's and vitest's, TAP's. A TAP line is
 * a todo test, not a failure, when its "# TODO" is not escaped: node escapes every "#" in a test's name, never the
 * directive's. A go test `[build failed]` or `[setup failed]` line is a summary, not a failure's start, so the quote's
 * search skips it: its details stand under a `# ` line above it.
 */
const FAILURE_LINE = [/^\s*--- FAIL:/, /^\s*FAIL\b/, /^\s*not ok\b(?!.*(?<!\\)#\s*TODO)/i]
/** go test's summary line for a package that did not build or could not be set up. */
const GO_BUILD_FAILED = /^\s*FAIL\s+\S+\s+\[(?:build|setup) failed\]\s*$/
/**
 * A line a runner prints about a package or test that did not fail: go test's passing and test-free packages, and its
 * line for a package without test files under -cover. go test -cover adds the coverage behind the time or "(cached)",
 * and the package passed either way.
 */
const FAILURE_SUMMARY = [
  /^\s*ok\s+\S+\s+(?:\(cached\)|[\d.]+s)(?:\s.*)?$/,
  /^\s*\?\s+\S+\s+\[no test files\]\s*$/,
  /^\s*\S+\t\tcoverage: [\d.]+% of statements\s*$/,
  GO_BUILD_FAILED
]
/**
 * go's line above a package's compiler errors: `# <package>` or `# <package> [<package>.test]`, nothing else on the
 * line. It stands at column 0: an indented line a passing test logged is no package line. It starts a failure only when
 * the output also holds a `[build failed]` or `[setup failed]` line: other tools print lines that start with `# ` too
 * (TAP's comments).
 */
const GO_PACKAGE_ERRORS = /^# \S+(?: \[\S+\])?$/
const FAILURE_MARKERS = [...FAILURE_HEADER, ...FAILURE_LINE, ...FAILURE_SUMMARY]
/** go test's line for a failed test, with its name: `--- FAIL: <Test> (<time>)`. */
const GO_FAILED_TEST = /^\s*--- FAIL: (\S+) \(/
/** go test -v's line for a test that starts, with its name: `=== RUN   <Test>`. */
const GO_RUNNING_TEST = /^\s*=== RUN\s+(\S+)\s*$/

/**
 * Where a go test output's quote starts: the failing test's own `=== RUN` line, since with -v go prints that test's
 * details between it and its `--- FAIL:` line. The failure line itself when it names no test or no such line stands
 * above it. A parent's `=== RUN` line covers its subtests', and go prints the parent's `--- FAIL:` before theirs.
 */
function goTestStart(lines: string[], failure: number): number {
  const name = GO_FAILED_TEST.exec(lines[failure])?.[1]
  if (!name) return failure
  for (let index = failure - 1; index >= 0; index--) if (GO_RUNNING_TEST.exec(lines[index])?.[1] === name) return index
  return failure
}

/**
 * The lines of a failed check's output a Send back's note quotes: from the last header to the end, else from the first
 * line that starts one failure (a go test -v failure from its test's `=== RUN` line, so that its details are in the
 * quote; a package that does not build from go's first `# ` line above its compiler errors, which may stand before or
 * after the first failure line) to the end, else the last FAILURE_TAIL lines; `found` says a failure was found, not
 * the tail. A part that holds only marker lines and blanks is a summary, not a failure, so it falls back to the tail.
 * At most FAILURE_EXCERPT_LIMIT, then a line saying how many were left out. Color codes are dropped. Null for empty
 * output.
 */
export function failureExcerpt(output: string): { text: string; found: boolean } | null {
  const lines = output.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '').split(/\r?\n/)
  if (lines.length === 1 && !lines[0].trim()) return null
  let start = -1
  for (let index = lines.length - 1; index >= 0 && start < 0; index--) if (FAILURE_HEADER.some((pattern) => pattern.test(lines[index]))) start = index
  if (start < 0) {
    const failure = lines.findIndex((line) => !GO_BUILD_FAILED.test(line) && FAILURE_LINE.some((pattern) => pattern.test(line)))
    const failureStart = failure >= 0 ? goTestStart(lines, failure) : -1
    const errors = lines.some((line) => GO_BUILD_FAILED.test(line)) ? lines.findIndex((line) => GO_PACKAGE_ERRORS.test(line)) : -1
    start = errors < 0 ? failureStart : failureStart < 0 ? errors : Math.min(errors, failureStart)
  }
  if (start >= 0 && lines.slice(start).every((line) => !line.trim() || FAILURE_MARKERS.some((pattern) => pattern.test(line)))) start = -1
  const part = start >= 0 ? lines.slice(start) : lines.slice(-FAILURE_TAIL)
  const kept = part.slice(0, FAILURE_EXCERPT_LIMIT)
  const left = part.length - kept.length
  return { text: [...kept, ...(left ? [`… ${left} more line${left === 1 ? '' : 's'} left out`] : [])].join('\n'), found: start >= 0 }
}

/**
 * Settings → Board → Worker messages: what the watch of the board's Run is doing, and whether that is an error. `at`
 * says a time relative to now. A terminal the watch replaced after the last message shows last, as news.
 */
export function watchStatusLine(status: WatchStatus | null, at: (ms: number | null) => string): { text: string; error: boolean } {
  if (!status) return { text: 'Reading the watch…', error: false }
  if (status.state === 'idle') return { text: 'No Run to watch yet: the board makes its Run when it starts the first worker.', error: false }
  if (status.state === 'stopped') return { text: 'Not watching: the plugin is stopping.', error: false }
  if (status.state === 'error') return { text: `Not watching the board's Run right now (${at(status.lastErrorAt)}): ${status.lastError ?? 'unknown error'}. Trying again.`, error: true }
  let text = `Watching the board's Run${status.lastMessageAt ? ` · last message ${at(status.lastMessageAt)}` : ' · no message yet'}`
  if (status.lastReopenAt && status.lastReopenAt > (status.lastMessageAt ?? 0)) text += ` · its terminal was closed or gone, so the Run moved to another one ${at(status.lastReopenAt)}`
  return { text, error: false }
}
