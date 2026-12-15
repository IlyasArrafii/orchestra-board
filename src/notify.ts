// What the board tells the person by itself: Orca desktop notifications (with the board's toast), one per card and
// event, and the escalations that only pause a worker (an idle turn, a usage limit). The worker (worker.ts) decides
// when; this module keeps the rules, the sent keys and the clock. Node only.
import { NOTIFY_SETTINGS, type BoardItem, type NotifyKind, type QuestionActed, type QuestionRecord } from './protocol'
import { answerDetail } from './questions'
import type { InboxMessage } from './task-actions'
import { latestReportOf, reportedFailed, reportedFailedText, reportedReviewFailureText, reportedTriageFailureText, reviewChangesWait, reviewVerdict, triageReportItems, triageSummary, type ReviewVerdict, type RoundsHold } from './shared/model'

/**
 * One thing the person hears about. `key` names the Orca task (or the card) and the event, so it is told once;
 * `also` marks other keys told by this one (a report that says it waits for a reviewer is that wait's notice too).
 * `alsoKinds`: the other switches that show this notice, as a card that waits for the person is both finished work and
 * a wait. `waitsForYou`: the event waits for the person, so its log line carries the mark (`watch --needs-you`).
 * `item`: the task the event is about (a card, its review or its triage), for the board's event log.
 */
export type BoardEvent = {
  key: string
  kind: NotifyKind
  title: string
  body: string
  tone: 'success' | 'warning'
  also?: string[]
  alsoKinds?: NotifyKind[]
  waitsForYou?: true
  item?: BoardItem
}

/** The switches that show an event: its kind, and the other kinds a notice that waits for the person also counts as. */
export function notifyKinds(event: Pick<BoardEvent, 'kind' | 'alsoKinds'>): NotifyKind[] {
  return [event.kind, ...(event.alsoKinds ?? [])]
}

/** Whether an event's desktop notification shows under these settings: the all switch, then any of its kinds. */
export function showsNotification(event: Pick<BoardEvent, 'kind' | 'alsoKinds'>, on: (key: string) => boolean): boolean {
  if (!on(NOTIFY_SETTINGS.all)) return false
  return notifyKinds(event).some((kind) => on(NOTIFY_SETTINGS[kind]))
}

/** The clock the board's pauses read; tests move it with setClock. */
export const clock = { now: (): number => Date.now() }

/** Tests set the time the board's pauses see; null goes back to the real clock. */
export function setClock(now: (() => number) | null): void {
  clock.now = now ?? (() => Date.now())
}

export type PauseTiming = {
  /** How often the board looks at its paused workers. */
  checkMs: number
  /** An idle turn turns into "Needs you" after this long without a report or activity. */
  idleMs: number
  /** The board continues a session this long after its usage limit resets. */
  continueAfterMs: number
  /** Activity seen this soon after the idle turn may be the turn that just ended, so it does not clear the pause. */
  graceMs: number
}

const DEFAULT_PAUSE_TIMING: PauseTiming = { checkMs: 60_000, idleMs: 15 * 60_000, continueAfterMs: 60_000, graceMs: 60_000 }

/** The pauses' timing; tests shorten it with setPauseTiming. */
export const pauseTiming: PauseTiming = { ...DEFAULT_PAUSE_TIMING }

export function setPauseTiming(timing: Partial<PauseTiming> | null): void {
  Object.assign(pauseTiming, DEFAULT_PAUSE_TIMING, timing ?? {})
}

type Storage = { get(key: string): Promise<unknown>; set(key: string, value: never): Promise<void> }
const SENT_KEY = 'notified'
/** Kept per team folder; the oldest go first. */
const SENT_LIMIT = 2_000

type FolderLog = { seeded: boolean; keys: Record<string, number> }

/**
 * The events the board has told, by team folder, in the plugin's storage, so a reload or an Orca restart does not
 * tell them again. A folder the board has not seen yet is `seeded` first: what the board shows then is not news.
 */
export class SentLog {
  private byFolder: Record<string, FolderLog> = {}
  private readonly loaded: Promise<void>
  private saving: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: Storage,
    private readonly log: (message: string) => void
  ) {
    this.loaded = storage.get(SENT_KEY).then(
      (stored) => {
        if (stored && typeof stored === 'object') this.byFolder = stored as Record<string, FolderLog>
      },
      (error: unknown) => log(`The notifications the board sent could not be read: ${errorText(error)}`)
    )
  }

  async seeded(folder: string): Promise<boolean> {
    await this.loaded
    return Boolean(this.byFolder[folder]?.seeded)
  }

  async has(folder: string, key: string): Promise<boolean> {
    await this.loaded
    return key in (this.byFolder[folder]?.keys ?? {})
  }

  /** Records the keys as told; `seed` also marks the folder as seen. */
  async add(folder: string, keys: string[], seed = false): Promise<void> {
    await this.loaded
    const before = this.byFolder[folder] ?? { seeded: false, keys: {} }
    const now = Date.now()
    const entries = Object.entries({ ...before.keys, ...Object.fromEntries(keys.map((key) => [key, now])) })
      .sort((a, b) => a[1] - b[1])
      .slice(-SENT_LIMIT)
    await this.write(folder, { seeded: before.seeded || seed, keys: Object.fromEntries(entries) })
  }

  /** Forgets keys, so their event can be told again (a worker started again may fail again). */
  async forget(folder: string, keys: string[]): Promise<void> {
    await this.loaded
    const before = this.byFolder[folder]
    if (!before || !keys.some((key) => key in before.keys)) return
    const rest = Object.fromEntries(Object.entries(before.keys).filter(([key]) => !keys.includes(key)))
    await this.write(folder, { ...before, keys: rest })
  }

  private write(folder: string, entry: FolderLog): Promise<void> {
    this.byFolder = { ...this.byFolder, [folder]: entry }
    const snapshot = this.byFolder
    this.saving = this.saving
      .then(() => this.storage.set(SENT_KEY, snapshot as never))
      .catch((error: unknown) => this.log(`The notifications the board sent could not be saved: ${errorText(error)}`))
    return this.saving
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The round of a card's current task: the first start is round 1. */
export const roundNumber = (item: Pick<BoardItem, 'taskId' | 'olderTaskIds'>) => (item.taskId ? item.olderTaskIds.length + 1 : 1)

const VERDICT_TEXT: Record<ReviewVerdict, string> = {
  approve: 'approves; ready to merge',
  'approve-with-changes': 'approves with changes',
  'request-changes': 'requests changes'
}

/**
 * What the board reads off its cards after a refresh: a worker's report, a finished review with its verdict, and a
 * task that failed. `name` gives an agent's name; `reviewStarts` whether the board starts the card's review itself;
 * `cardOf` the card a review belongs to.
 */
export function boardEvents(
  items: BoardItem[],
  ctx: {
    name: (persona: string) => string
    reviewStarts: (item: BoardItem) => boolean
    cardOf: (item: BoardItem) => BoardItem | null
    waitsForReviewer: (item: BoardItem) => boolean
    /** Whether the team's lead triages what the card's approved round leaves over (the card is not ready to merge yet). */
    triageFollows?: (card: BoardItem) => boolean
    /** The hold of a rework whose review rounds are used up (roundsUsedHold): the board does not review it again. */
    roundsUsed?: (item: BoardItem) => RoundsHold | null
    /** Settings → Decisions → Review rounds: a review that asks for changes with the rounds used waits for you. */
    reviewRounds?: number
  }
): BoardEvent[] {
  const events: BoardEvent[] = []
  for (const item of items) {
    // A consult answers its worker, and the lead's run on an answer is told with its question (questions.ts).
    if (!item.taskId || item.consults || item.answers) continue
    // A failed task that is Done (cancelled, or a verdict closed it) is over.
    const failed = item.column !== 'Done' && (item.status === 'failed' || (item.status === 'blocked' && item.workerEnded === true))
    if (item.triages) {
      // The lead's triage of an approved round: what it made of the leftovers, and whether the card may merge.
      const title = ctx.cardOf(item)?.title ?? item.title
      if (failed) {
        const report = latestReportOf(item)
        const lead = ctx.name(item.persona)
        const text = report ? reportedTriageFailureText(lead, report.subject) : `${lead}'s triage stopped without a report`
        events.push({ key: `failed:${item.taskId}`, kind: 'problems', title: 'Triage stopped', body: `${title}: ${text}; the card waits for you.`, tone: 'warning', item })
      } else if (item.status === 'completed') {
        const { items: triaged } = triageReportItems(item)
        const blocks = triaged.filter((entry) => entry.outcome === 'blocks').length
        events.push({
          key: `triage:${item.taskId}`,
          kind: 'results',
          title: 'Triage finished',
          body: `${title}: ${ctx.name(item.persona)} triaged · ${triageSummary(triaged)}; ${blocks ? `${blocks === 1 ? 'an item blocks' : `${blocks} items block`} the merge` : 'ready to merge'}`,
          tone: blocks ? 'warning' : 'success',
          item
        })
      }
      continue
    }
    if (item.reviews) {
      const card = ctx.cardOf(item)
      const title = card?.title ?? item.title
      if (failed) {
        const report = latestReportOf(item)
        const reviewer = ctx.name(item.persona)
        const text = report ? reportedReviewFailureText(reviewer, report.subject) : `${reviewer}'s review failed without a report.`
        events.push({ key: `failed:${item.taskId}`, kind: 'problems', title: 'Review failed', body: `${title}: ${text}`, tone: 'warning', item })
      } else if (item.status === 'completed') {
        const verdict = reviewVerdict(item.report?.subject)
        const triaged = card && (verdict === 'approve' || verdict === 'approve-with-changes') && ctx.triageFollows?.(card)
        // A review that asks for changes with the rounds used waits for the person: the board sends nothing back.
        const wait = card ? reviewChangesWait(card, item, { reviewRounds: ctx.reviewRounds ?? 1 }, { id: item.persona, name: ctx.name(item.persona) }, Boolean(triaged)) : null
        const said = wait
          ? `${VERDICT_TEXT[wait.verdict]}; review rounds used (${wait.rounds} of ${wait.rounds}), it waits for you`
          : triaged
            ? `${verdict === 'approve' ? 'approves' : 'approves with changes'}; the lead triages what it leaves over`
            : verdict
              ? VERDICT_TEXT[verdict]
              : `finished the review${item.report?.subject ? `: ${item.report.subject}` : ''}`
        events.push({
          key: `review:${item.taskId}`,
          kind: 'results',
          title: 'Review finished',
          body: `${title}: ${ctx.name(item.persona)} ${said}`,
          tone: wait || verdict === 'request-changes' ? 'warning' : 'success',
          ...(wait ? { alsoKinds: ['waits' as const], waitsForYou: true as const } : {}),
          item
        })
      }
      continue
    }
    if (!item.specFile) continue
    if (failed) {
      // A round reported as failed has a report to review; one without a report has nothing.
      const body = reportedFailed(item)
        ? `${item.title}: ${reportedFailedText(ctx.name(item.persona), roundNumber(item), item.report?.subject)}`
        : `${item.title}: ${ctx.name(item.persona)} failed without a report in round ${roundNumber(item)}.`
      events.push({ key: `failed:${item.taskId}`, kind: 'problems', title: reportedFailed(item) ? 'Worker reported failure' : 'Worker failed', body, tone: 'warning', item })
      continue
    }
    if (item.status !== 'completed' || item.column !== 'Under Review') continue
    const held = ctx.roundsUsed?.(item) ?? null
    const starts = !held && ctx.reviewStarts(item)
    const waits = !held && !starts && ctx.waitsForReviewer(item)
    const next = held ? `review rounds used (${held.rounds} of ${held.rounds}), it waits for you` : starts ? 'the review starts' : waits ? 'waits for a reviewer' : 'it is under review'
    events.push({
      key: `report:${item.taskId}`,
      kind: 'results',
      title: 'Work finished',
      body: `${item.title}: ${ctx.name(item.persona)} finished round ${roundNumber(item)}; ${next}`,
      tone: 'success',
      also: waits ? [waitKey('review', item.taskId)] : [],
      // A held rework and a report that waits for a reviewer wait for the person too. Only the held report carries
      // the log mark: the reviewer wait's own line is the one the watch prints for that wait.
      ...(held || waits ? { alsoKinds: ['waits' as const] } : {}),
      ...(held ? { waitsForYou: true as const } : {}),
      item
    })
  }
  return events
}

/** The key of a card's wait for the person: a reviewer to pick (by its round's task), an assignee or a start (by card). */
export const waitKey = (what: 'review' | 'assign' | 'start', id: string) => `wait:${what}:${id}`

/** The wait events of cards whose reviewer the person picks. */
export function reviewerWaits(items: BoardItem[], name: (persona: string) => string): BoardEvent[] {
  return items
    .filter((item) => item.taskId)
    .map((item) => ({ key: waitKey('review', item.taskId as string), kind: 'waits' as const, title: 'Waits for you', body: `${item.title}: ${name(item.persona)} finished; pick a reviewer.`, tone: 'warning' as const, item }))
}

/**
 * The notice of what the lead did with the person's answer to a question: kind results, in the warning tone when the
 * lead did not act. A `for-you` outcome sends none: the action it names is told as a wait (actionForYouEvent). Its key
 * names the answer run, so a re-answer is news again, and a reload is not.
 */
export function answerOutcomeEvent(question: QuestionRecord, acted: QuestionActed, lead: string): BoardEvent | null {
  const key = `answer:${question.card}:${question.n}:${question.run?.key ?? 'none'}:${question.run?.at ?? question.answer?.at ?? acted.at}`
  const card = question.title
  const n = question.n
  const detail = answerDetail(acted, lead)
  switch (acted.outcome) {
    case 'ready-for-agent':
      return { key, kind: 'results', title: 'Task from your answer', body: `${card}: ${lead} wrote a task from your answer to question ${n}: ${acted.task ?? question.thing}`, tone: 'success' }
    case 'wontfix':
      return { key, kind: 'results', title: 'Answer recorded as a wontfix', body: `${card}: ${lead} recorded your answer to question ${n} as a wontfix${detail ? `: ${detail}` : ''}`, tone: 'success' }
    case 'none':
      return { key, kind: 'results', title: 'Nothing to do with your answer', body: `${card}: ${lead} found nothing to do with your answer to question ${n}${detail ? `: ${detail}` : ''}`, tone: 'success' }
    case 'not-acted':
      return { key, kind: 'results', title: 'Answer not acted on', body: `${card}: ${lead} did not act on your answer to question ${n}`, tone: 'warning' }
    // An answer kept during a refresh has its own wait. The answer request explains it in its reply.
    case 'no-lead':
    case 'for-you':
      return null
  }
}

/** A waiting answer the board kept for the person during a refresh. */
export function noLeadAnswerEvent(question: QuestionRecord, why: string, actedId: string): BoardEvent {
  return {
    key: actedId,
    kind: 'waits',
    title: 'Answer kept for you',
    body: `${question.title}: no lead acts on your answer to question ${question.n} (${why}). Act on it yourself.`,
    tone: 'warning'
  }
}

/**
 * The notice of an action for the person: kind waits, when it opens and again (`due`) once the task its `— after:`
 * line names is Done. `afterRemoved`: that card is gone from the board instead of Done. The due notice names the
 * after card itself, so the action's own words leave out the `(after <task>)` the lead's text ends with.
 */
export function actionForYouEvent(question: QuestionRecord, due: boolean, afterRemoved = false): BoardEvent {
  const said = question.acted ? answerDetail(question.acted) ?? question.acted.text : question.text
  const after = question.acted?.after
  const suffix = after ? ` (after ${after})` : ''
  const words = suffix && said.endsWith(suffix) ? said.slice(0, -suffix.length) : said
  return {
    key: `action:${question.card}:${question.n}:${due ? 'due' : 'open'}:${question.run?.at ?? question.acted?.at ?? ''}`,
    kind: 'waits',
    title: due ? 'Action due' : 'Action for you',
    body: due
      ? `${question.title}: the action for you from question ${question.n} is due: ${after ?? 'the task it waits for'} is ${afterRemoved ? 'gone' : 'Done'}. ${words}`
      : `${question.title}: an action for you (question ${question.n}): ${said}`,
    tone: 'warning'
  }
}

/** How the board reads an escalation: Orca's idle turn, a usage limit (with its reset when the text says it), or any other. */
/** `detail`: what the agent said about the limit, else Orca's error, else the subject. */
export type EscalationKind = { kind: 'idle'; lastLine: string } | { kind: 'limit'; reset: Reset | null; detail: string } | { kind: 'other' }

export type Reset = { at: number; text: string }

function payloadOf(message: InboxMessage): Record<string, unknown> {
  let payload = message.payload
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      return {}
    }
  }
  return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
}

/**
 * A usage or session limit: what resets with time. A context window, token or length limit ("the context limit was
 * exceeded", "hit the maximum token limit") is about one prompt, and no wait clears it.
 */
const LIMIT_TEXT = /\b(?:usage|session|rate|weekly|daily|monthly|\d+-hour)\s+limit\b|(?<!\b(?:context|token|tokens|length|window|output|input|size|prompt)[\s-]+)\blimit\s+(?:reached|exceeded)\b|\bhit\s+(?:your|its|the)\s+(?:(?!(?:context|token|tokens|length|window|output|input|size|prompt|maximum|max)\b)\w+[\s-]+)?limit\b|\bout of (?:usage|credits)\b/i

/** A failure kind that names a limit, unless it is a context window, token or length one. */
const limitKind = (kind: unknown) => typeof kind === 'string' && /limit/i.test(kind) && !/context|token|length|window/i.test(kind)

/** Orca's own escalation about a worker carries what happened to the turn; one a worker sends itself carries only its task. */
const fromOrca = (payload: Record<string, unknown>) => ['error', 'turnOutcome', 'stopReason', 'failureKind'].some((key) => payload[key] !== undefined && payload[key] !== null)

/**
 * An escalation Orca sent because the worker ended its turn without worker_done (`stopReason: "finished"`) is an
 * idle turn, unless its last output says the agent hit a usage limit with a reset time (a CLI in a terminal stops
 * that way); one of Orca's own whose payload or text says the agent hit a usage or session limit is a limit. A
 * worker's own escalation is never a limit: it asks for the person whatever it says. `now` is when it came.
 */
export function classifyEscalation(message: InboxMessage, now: number): EscalationKind {
  const payload = payloadOf(message)
  if (payload.stopReason === 'finished') {
    const lastLine = lastOutputLine(message.body ?? '')
    const reset = LIMIT_TEXT.test(lastLine) ? readReset(lastLine, now) : null
    return reset ? { kind: 'limit', reset, detail: lastLine } : { kind: 'idle', lastLine }
  }
  if (!fromOrca(payload)) return { kind: 'other' }
  const text = [message.subject, message.body, payload.error, payload.detail].filter((part) => typeof part === 'string').join('\n')
  const limited = limitKind(payload.failureKind) || LIMIT_TEXT.test(text)
  if (!limited) return { kind: 'other' }
  const said = [payload.detail, payload.error, message.subject].find((part): part is string => typeof part === 'string' && part.trim() !== '')
  return { kind: 'limit', reset: readReset(text, now), detail: said?.trim() ?? '' }
}

/** The last line of the worker's output that Orca quotes under "Last output:" in an idle-turn escalation. */
export function lastOutputLine(body: string): string {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const start = lines.findIndex((line) => /^\s*Last output:\s*$/i.test(line))
  if (start < 0) return ''
  const output = []
  for (const line of lines.slice(start + 1)) {
    if (/^\s*Full output:/i.test(line)) break
    if (line.trim()) output.push(line.trim())
  }
  const last = output.pop() ?? ''
  return last.length > 300 ? `${last.slice(0, 299)}…` : last
}

const RESET_TEXT = /\b(?:resets?\s+(?:at\s+)?|try\s+again\s+at\s+)(?<stamp>(?:(?<month>[a-z]+)\s+(?<day>\d{1,2})(?:st|nd|rd|th)?,\s+(?<year>\d{4})\s+)?(?:(?<hour12>\d{1,2})(?::(?<minute12>\d{2}))?\s*(?<meridiem>[ap])(?:\.m\.?|m)|(?<hour24>\d{1,2}):(?<minute24>\d{2}))(?:\s*\((?<zone>[^)]+)\))?)/i
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

/**
 * A usage-limit message's reset time: after "resets" ("resets 6:40pm (Asia/Jakarta)", "resets Nov 28, 2026 10:40 AM")
 * or "try again at" ("try again at 10:40 a.m."), `text` is the time as the message wrote it, without the full stop
 * that ends its sentence, and `at` the moment a 12- or 24-hour clock shows it, in its zone in brackets or else the
 * machine's. A date fixes the day; without one it is the next time the clock shows it, or the one within the past hour
 * when the message waited before the board read it. Null when the text names no valid time.
 */
export function readReset(text: string, now: number): Reset | null {
  const groups = RESET_TEXT.exec(text)?.groups
  if (!groups) return null
  let hour = Number(groups.hour12 ?? groups.hour24)
  const minute = Number(groups.minute12 ?? groups.minute24 ?? 0)
  if (groups.meridiem) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (groups.meridiem.toLowerCase() === 'p' ? 12 : 0)
  }
  if (hour > 23 || minute > 59) return null
  const tz = validZone(groups.zone?.trim()) ?? localZone()
  const stamp = groups.stamp.trim().replace(/\s+/g, ' ')
  if (groups.month) {
    const name = groups.month.toLowerCase()
    const month = MONTHS.findIndex((month) => name === month || name === month.slice(0, 3)) + 1
    const year = Number(groups.year)
    const day = Number(groups.day)
    if (month === 0 || year < 100 || new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return null
    return { at: zonedTime(year, month, day, hour, minute, tz), text: stamp }
  }
  const today = wallDate(now, tz)
  let at = zonedTime(today.year, today.month, today.day, hour, minute, tz)
  if (at < now - 60 * 60_000) {
    const next = wallDate(at + 24 * 60 * 60_000, tz)
    at = zonedTime(next.year, next.month, next.day, hour, minute, tz)
  }
  return { at, text: stamp }
}

function validZone(zone: string | undefined): string | null {
  if (!zone) return null
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return zone
  } catch {
    return null
  }
}

function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

function wallParts(ms: number, zone: string): Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'second', number> {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms))
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0)
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour') % 24, minute: get('minute'), second: get('second') }
}

function wallDate(ms: number, zone: string): { year: number; month: number; day: number } {
  const { year, month, day } = wallParts(ms, zone)
  return { year, month, day }
}

/** How far the zone's clock is ahead of UTC at `ms`. */
function zoneOffset(ms: number, zone: string): number {
  const wall = wallParts(ms, zone)
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(ms / 1000) * 1000
}

/** The moment the zone's clock shows this date and time. */
function zonedTime(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  const first = guess - zoneOffset(guess, zone)
  const second = guess - zoneOffset(first, zone)
  return second
}

/** The message the board sends a session paused by a usage limit, once the limit has reset. */
export const CONTINUE_NOTE = {
  subject: 'Continue',
  body: 'The usage limit has reset. Continue where you stopped, run any long checks to their end, and finish with worker_done.'
}
