// The board's event log: one JSON object per line in state/events.ndjson of the team folder, which every
// `orchestra-board watch` reads without asking the board anything. The worker (worker.ts) says what happened; this
// module turns the board's reads into events (a card added, moved or removed, a review or triage started, a consult, a worker
// that waits), writes each event once, also across reloads, keeps the log bounded, and writes state/cards.json (the
// cards as the watch reads them) and state/alive (the board's sign of life). Node only.
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { mergeCheckoutInLine } from './checkout-files'
import type { Agent, BoardItem, Column, ItemAttention, MergeView } from './protocol'
import { roundNumber, type BoardEvent } from './notify'
import { STATE_DIR } from './board-cli'
import { writeWhole } from './task-actions'
import { roundPersona } from './card-detail'
import { briefSection, cardNamed, isQuestionOutcome, isTaskCard, isWorkCard, latestReportOf, linkOf, namedAgent, ownerOf, reportedFailed, reviewSubject, reviewVerdict, triageReportItems, triageSummary, triageTaskTitles, VERDICT_LABEL, type RenameMap } from './shared/model'

export const EVENTS_FILE = 'events.ndjson'
export const OLD_EVENTS_FILE = 'events.1.ndjson'
/** The board's own memory of what it wrote; the CLI never reads it. */
export const SEEN_FILE = 'events-seen.json'
/** The cards as `orchestra-board watch` reads them: the CLI's contract. */
export const CARDS_FILE = 'cards.json'
/** The board's sign of life: the time of its last pass or tick. */
export const ALIVE_FILE = 'alive'

/** Past this size the log moves to events.1.ndjson; tests make it small with setEventLogLimit. */
const DEFAULT_LIMIT = 2 * 1024 * 1024
let limitBytes = DEFAULT_LIMIT
export function setEventLogLimit(bytes: number | null): void {
  limitBytes = bytes ?? DEFAULT_LIMIT
}

/** Keys of events no read derives again (a start, a merge step): a safety cap, the oldest go first. */
const OTHER_KEYS_LIMIT = 5_000
/** Keys kept per card: a safety net only, since a card's keys go once it is Done. */
const CARD_KEYS_LIMIT = 500

export type EventType =
  | 'added'
  | 'removed'
  | 'moved'
  | 'round-started'
  | 'reported'
  | 'review-started'
  | 'reviewed'
  | 'consult-started'
  | 'consulted'
  | 'triage-started'
  | 'triaged'
  | 'sent-back'
  | 'waits'
  | 'paused'
  | 'needs-you'
  | 'failed'
  | 'merge-started'
  | 'merge-step'
  | 'merge-conflict'
  | 'resolver-started'
  | 'resolver-reported'
  | 'resolver-gone'
  | 'merged'
  | 'cleanup'
  | 'answered'
  | 'acted'

/** The IDs of the agents an event involves, by their part in it. */
export type EventAgents = { worker?: string; reviewer?: string; lead?: string; resolver?: string; consultant?: string }

/**
 * One event of the log, before the log stamps its time. `id`: the event's stable key, written once. `card`: the card's key on the board. `column` and
 * `label`: the card's after the event, when the event knows them (null otherwise). `text`: one line in the board's
 * words, without the card's title. The other fields belong to the event's type.
 */
export type LogDraft = {
  id: string
  type: EventType
  card: string
  title: string
  spec: string | null
  round: number | null
  column: Column | null
  label: string | null
  agents: EventAgents
  text: string
  /** The event waits for the person (`watch --needs-you` prints its line): a held rework, a review left with changes,
   * a wait for a reviewer or an assignee, a failed task, review or triage, a failed merge step, a conflict, or a
   * resolver that could not finish. No other line carries it. */
  waitsForYou?: true
  [field: string]: unknown
}

/** A line as the log writes it: the event with its time (ISO). */
export type LogLine = LogDraft & { time: string }

/** What the board remembers of a card between reads, to tell what changed. */
export type CardView = {
  title: string
  spec: string | null
  column: Column
  label: string
  round: number | null
  worker: string | null
  /** The card's attention mark (kind and time), so a new one is told once. */
  mark: string | null
  /** The keys the board wrote (or found already said) for this card, dropped once the card is Done or removed. */
  keys: string[]
}

/**
 * `renewed`: keys the board said may happen again (a task Retry started again may fail again), with how many times;
 * an event with that key is written under `<key>#<n>` from then on, so it is written once more.
 * `consults` is set after the first read that can log consults, including when upgrading existing memory.
 */
type Memory = { version: 1; seeded: boolean; consults?: true; cards: Record<string, CardView>; other: string[]; renewed: Record<string, number> }

const emptyMemory = (): Memory => ({ version: 1, seeded: false, cards: {}, other: [], renewed: {} })

/** Keys renewed at most: the oldest go first. */
const RENEWED_LIMIT = 1_000

const ieq = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase()

/** The round of a card's current task, as the board counts it (roundNumber); null before any start. */
const roundOf = (item: Pick<BoardItem, 'taskId' | 'olderTaskIds'>) => (item.taskId ? roundNumber(item) : null)

const workerOf = (item: Pick<BoardItem, 'persona'>) => (item.persona && item.persona !== '-' ? item.persona : null)

/** What a Merge section's lines say about its card (mergeDrafts); the card's key alone when the board no longer lists it. */
export function mergeCard(key: string, card: BoardItem | undefined): MergeCard {
  return { key, title: card?.title ?? key, spec: card?.specFile ?? null, round: card ? roundOf(card) : null, worker: card ? workerOf(card) : null }
}

export type MergeCard = { key: string; title: string; spec: string | null; round: number | null; worker: string | null }

const markOf = (attention: ItemAttention | null | undefined) => (attention ? `${attention.kind}:${attention.at}` : null)

/** The base of a draft about a task card, from the card as the board read it. */
export function cardDraft(card: BoardItem, type: EventType, id: string, text: string, extra: Partial<LogDraft> = {}): LogDraft {
  const worker = workerOf(card)
  return {
    id,
    type,
    card: card.key,
    title: card.title,
    spec: card.specFile,
    round: roundOf(card),
    column: card.column,
    label: card.label,
    agents: worker ? { worker } : {},
    text,
    ...extra
  }
}

// ---- links: Follow-up of and Depends on, resolved to card keys ----

export type CardLink = { text: string; key: string | null }

/**
 * A card's `**Follow-up of:**` and `**Depends on:**` lines, each with the key of the card it names among `items` by the
 * links' one rule (cardNamed); null when it names none on the board.
 */
export function linksOf(item: BoardItem, items: BoardItem[], renamed: RenameMap = {}): { followUpOf: CardLink | null; dependsOn: CardLink[] } {
  const link = (text: string): CardLink => ({ text, key: cardNamed(text, items, { except: item.key, renamed })?.key ?? null })
  return { followUpOf: item.followUpOf ? link(item.followUpOf) : null, dependsOn: item.dependsOn.map(link) }
}

// ---- state/cards.json ----

/** A task card as the watch reads it. `resolver`: the agent resolving its merge conflict now. */
export type CardRow = {
  key: string
  title: string
  spec: string | null
  column: Column
  label: string
  round: number | null
  worker: string | null
  reviewer: string | null
  followUpOf: CardLink | null
  dependsOn: CardLink[]
  resolver: string | null
}

/** A review, triage, consult or the lead's run on an answer of a card, with whether it still runs (`open`). */
export type TaskRow = { kind: 'review' | 'triage' | 'consult' | 'answer'; key: string; card: string | null; agent: string; column: Column; open: boolean }

export type CardsState = {
  /** When the read this list stands for began (ISO): a line at or after it may be newer than the list. */
  readAt: string
  cards: CardRow[]
  tasks: TaskRow[]
}

const OVER: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'canceled'])

/**
 * state/cards.json's content: every work card with its links (a card with no spec file too, with `spec` null), then
 * every review, triage and consult, and the time the read began (`readAt`). A card with no spec file lists each of its
 * rounds as a card, oldest first.
 */
export function cardsState(items: BoardItem[], cardOf: (item: BoardItem) => BoardItem | null, resolvers: Map<string, string>, readAt: string, renamed: RenameMap = {}): CardsState {
  const cards = [...items.filter(isTaskCard), ...items.filter((item) => !isTaskCard(item) && isWorkCard(item)).sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))]
  return {
    readAt,
    cards: cards.map((item) => ({
      key: item.key,
      title: item.title,
      spec: item.specFile,
      column: item.column,
      label: item.label,
      round: roundOf(item),
      worker: workerOf(item),
      reviewer: item.reviewer?.persona ?? null,
      ...linksOf(item, items, renamed),
      resolver: resolvers.get(item.key) ?? null
    })),
    tasks: items
      .filter((item) => !isTaskCard(item) && linkOf(item) && item.taskId)
      .map((item) => ({
        kind: item.reviews ? 'review' : item.triages ? 'triage' : item.answers ? 'answer' : 'consult',
        key: item.key,
        card: cardOf(item)?.key ?? null,
        agent: item.persona,
        column: item.column,
        open: item.column !== 'Done' && !OVER.has(item.status ?? '') && !item.workerEnded
      }))
  }
}

// ---- what a read says ----

/** The cards of a read, by key: what the next read is compared with. */
function viewsOf(items: BoardItem[]): Map<string, BoardItem> {
  return new Map(items.filter(isTaskCard).map((item) => [item.key, item]))
}

const ATTENTION_TYPE: Record<ItemAttention['kind'], EventType> = { paused: 'paused', escalation: 'needs-you', silent: 'needs-you', stopped: 'failed' }

function attentionText(attention: ItemAttention, name: (id: string) => string): string {
  const who = name(attention.agent)
  const said = attention.text.replace(/\s+/g, ' ').trim()
  switch (attention.kind) {
    case 'paused':
      return attention.reason === 'limit' ? `${who} paused at a usage limit${attention.resets ? ` (resets ${attention.resets})` : ''}` : `${who} paused: the turn ended without a report`
    case 'escalation':
      return `${who} needs you${said ? `: ${said}` : ''}`
    case 'silent':
      return `${who} needs you: no sign of work${said ? ` (${said})` : ''}`
    case 'stopped':
      return `${who}'s worker stopped without a report${said ? `: ${said}` : ''}; Retry starts it again`
  }
}

/**
 * A worker that paused, needs the person or stopped, as its card's line. A mark keeps the agent's name, not its ID, so
 * the agents come from the IDs the board has: the card's worker, its reviewer when the mark is the review's (the mark
 * names the reviewer), and `lead`, the triage's own agent, for a triage's mark.
 */
function attentionDraft(card: BoardItem, attention: ItemAttention, of: string, name: (id: string) => string, lead?: string): LogDraft {
  const worker = workerOf(card)
  const reviewer = card.reviewer?.persona
  const byReviewer = !lead && reviewer && (ieq(attention.agent, reviewer) || ieq(attention.agent, name(reviewer)))
  const agents = { ...(worker ? { worker } : {}), ...(byReviewer ? { reviewer } : {}), ...(lead ? { lead } : {}) }
  return cardDraft(card, ATTENTION_TYPE[attention.kind], `attention:${of}:${markOf(attention)}`, attentionText(attention, name), {
    agents,
    reason: attention.reason ?? attention.kind,
    // A stopped worker is a failed line, not a needs-you one: the mark is what --needs-you prints it by.
    ...(attention.kind === 'stopped' ? { waitsForYou: true as const } : {})
  })
}

/** The event a read finds for a review or a triage that started: keyed by its Orca task, written once. */
function startDraft(task: BoardItem, card: BoardItem, name: (id: string) => string): LogDraft | null {
  if (!task.taskId) return null
  if (task.reviews) {
    const round = task.reviewRound ?? roundOf(card)
    return cardDraft(card, 'review-started', `review-start:${task.taskId}`, `${name(task.persona)} reviews round ${round}`, {
      round,
      agents: { ...(workerOf(card) ? { worker: workerOf(card) as string } : {}), reviewer: task.persona }
    })
  }
  if (task.triages) {
    const round = task.triageRound ?? roundOf(card)
    return cardDraft(card, 'triage-started', `triage-start:${task.taskId}`, `${name(task.persona)} triages what round ${round} leaves over`, {
      round,
      agents: { ...(workerOf(card) ? { worker: workerOf(card) as string } : {}), lead: task.persona }
    })
  }
  return null
}

type ReadContext = {
  name: (id: string) => string
  cardOf: (item: BoardItem) => BoardItem | null
  agents?: Agent[]
  renamed?: RenameMap
}

/** Both ends of a consult belong to the asking round. Its one ending can be an answer or a stop. */
function consultDrafts(task: BoardItem, card: BoardItem, ctx: ReadContext): LogDraft[] {
  if (!task.taskId) return []
  const { agents = [], renamed } = ctx
  const agentId = (persona: string) => namedAgent(persona, agents, renamed)?.id ?? persona
  const consultant = agentId(task.persona)
  const who = ctx.name(consultant)
  const round = task.consultRound ?? roundOf(card)
  const askingRound = card.rounds?.find((entry) => entry.round === round)
  const persona = askingRound ? askingRound.persona ?? roundPersona(askingRound, [], agents, card.persona) : card.persona
  const worker = persona && persona !== '-' ? agentId(persona) : null
  const fields = { round, agents: { ...(worker ? { worker } : {}), consultant } }
  const question = oneLine(briefSection(task.brief, 'Question'))
  const id = `consult:${task.taskId}`
  const drafts = [cardDraft(card, 'consult-started', `${id}:start`, `${who} was consulted${question ? `: ${question}` : ''}`, fields)]
  const report = latestReportOf(task)
  if (report) {
    const answer = reviewSubject(report.subject)
    const { verdict } = answer
    const subject = oneLine(answer.subject)
    const label = verdict ? VERDICT_LABEL[verdict] : 'no verdict'
    drafts.push(cardDraft(card, 'consulted', `${id}:end`, `${who} answered (${label})${subject ? `: ${subject}` : ''}`, { ...fields, verdict, subject: report.subject }))
  } else if (OVER.has(task.status ?? '') || task.workerEnded) {
    drafts.push(cardDraft(card, 'failed', `${id}:end`, `${who} stopped without answering the consult`, { ...fields, role: 'consult' }))
  }
  return drafts
}

/**
 * What the board read now says against its last view: a card added (with its links), removed, renamed (the same
 * title under a new key: no event), moved to another column or label, a review or triage that started, a consult, and an
 * attention mark (a worker paused, needs you, or stopped). `before` holds the last view by key; a card Done in it and
 * still Done says nothing.
 */
export function readDrafts(
  before: Record<string, CardView>,
  items: BoardItem[],
  ctx: ReadContext & { renamedFrom?: Map<string, string> }
): LogDraft[] {
  const drafts: LogDraft[] = []
  const after = viewsOf(items)
  const cards = [...after.values()]
  const previous = (key: string): CardView | null => before[key] ?? before[ctx.renamedFrom?.get(key) ?? ''] ?? null
  for (const card of cards) {
    const was = previous(card.key)
    if (!was) {
      const { followUpOf, dependsOn } = linksOf(card, items, ctx.renamed)
      const parts = [
        followUpOf ? `follow-up of ${followUpOf.text}` : '',
        dependsOn.length ? `depends on ${dependsOn.map((link) => link.text).join('; ')}` : ''
      ].filter(Boolean)
      drafts.push(
        cardDraft(card, 'added', `added:${card.key}`, `added to ${card.column}${parts.length ? ` (${parts.join(', ')})` : ''}`, {
          followUpOf,
          dependsOn
        })
      )
      continue
    }
    if (was.column === 'Done' && card.column === 'Done') continue
    if (was.column !== card.column || was.label !== card.label) {
      const round = roundOf(card) ?? '-'
      drafts.push(
        cardDraft(card, 'moved', `moved:${card.key}:${round}:${was.column}/${was.label}>${card.column}/${card.label}`, `${was.column === card.column ? '' : `${card.column} · `}${card.label}`, {
          from: { column: was.column, label: was.label }
        })
      )
    }
    const mark = markOf(card.attention)
    if (card.attention && mark !== was.mark && card.column !== 'Done') drafts.push(attentionDraft(card, card.attention, card.key, ctx.name))
  }
  for (const item of items) {
    let card: BoardItem | null = null
    // The board can show a failed consult separately, but its log still follows the card that asked.
    if (item.consults) card = ownerOf(item, items, ctx.renamed, { evenFailed: true })
    else if (item.reviews || item.triages) card = ctx.cardOf(item)
    if (!card || !after.has(card.key) || (previous(card.key)?.column === 'Done' && card.column === 'Done')) continue
    if (item.consults) {
      drafts.push(...consultDrafts(item, card, ctx))
      continue
    }
    const draft = startDraft(item, card, ctx.name)
    if (draft) drafts.push(draft)
    // A triage's own mark: the card shows only its own task's and its review's (withAttention). Its id holds the mark's
    // time, so the same mark read again is the same event.
    if (item.triages && item.attention && card.column !== 'Done') drafts.push(attentionDraft(card, item.attention, item.key, ctx.name, item.persona))
  }
  const renamed = new Set([...(ctx.renamedFrom?.values() ?? [])])
  for (const [key, was] of Object.entries(before)) {
    if (after.has(key) || renamed.has(key) || was.column === 'Done') continue
    drafts.push({ id: `removed:${key}`, type: 'removed', card: key, title: was.title, spec: was.spec, round: was.round, column: null, label: null, agents: was.worker ? { worker: was.worker } : {}, text: 'removed from the board', replacedBy: null })
  }
  return drafts
}

/** Cards that vanished from the last view while a card of the same title appeared: renamed (an assign renames the spec). */
export function renames(before: Record<string, CardView>, items: BoardItem[]): Map<string, string> {
  const after = viewsOf(items)
  const gone = Object.entries(before).filter(([key]) => !after.has(key))
  const map = new Map<string, string>()
  for (const card of after.values()) {
    if (before[card.key]) continue
    const match = gone.find(([key, view]) => ieq(view.title, card.title) && ![...map.values()].includes(key))
    if (match) map.set(card.key, match[0])
  }
  return map
}

/**
 * A BoardEvent the board tells (notify.ts) as a log draft: a round reported (or reported failed), a review finished
 * with its verdict, a triage finished with its outcomes, a task that failed, a card that waits for the person. Null for
 * an event the log takes from the read instead (a card Done).
 */
export function eventDraft(event: BoardEvent, cardOf: (item: BoardItem) => BoardItem | null): LogDraft | null {
  const item = event.item
  if (!item) return null
  const prefix = event.key.slice(0, event.key.indexOf(':'))
  const card = item.reviews || item.triages ? cardOf(item) : item
  if (!card) return null
  const text = sansTitle(event.body, card.title)
  const worker = workerOf(card)
  const base = (type: EventType, extra: Partial<LogDraft> = {}) => cardDraft(card, type, event.key, text, extra)
  const mark: Partial<LogDraft> = event.waitsForYou ? { waitsForYou: true } : {}
  switch (prefix) {
    case 'report':
      return base('reported', { subject: item.report?.subject ?? null, failed: false, ...mark })
    case 'review':
      return base('reviewed', { round: item.reviewRound ?? roundOf(card), agents: { ...(worker ? { worker } : {}), reviewer: item.persona }, verdict: reviewVerdict(item.report?.subject), ...mark })
    case 'triage': {
      const { items: triaged } = triageReportItems(item)
      return base('triaged', {
        round: item.triageRound ?? roundOf(card),
        agents: { ...(worker ? { worker } : {}), lead: item.persona },
        summary: triageSummary(triaged),
        blocks: triaged.filter((entry) => entry.outcome === 'blocks').map((entry) => entry.text),
        // Each task once, as the triage's History entry lists them; the questions as asked, numbered by questions.ts.
        tasks: triageTaskTitles(triaged),
        questions: triaged.filter((entry) => isQuestionOutcome(entry.outcome)).map((entry) => ({ thing: entry.text, text: entry.detail || entry.text, recommends: entry.recommends, outcome: entry.outcome }))
      })
    }
    case 'failed':
      // A failed or stopped worker, review or triage waits for the person, and so does a round reported as failed.
      if (item.reviews) return base('failed', { role: 'review', agents: { ...(worker ? { worker } : {}), reviewer: item.persona }, waitsForYou: true })
      if (item.triages) return base('failed', { role: 'triage', agents: { ...(worker ? { worker } : {}), lead: item.persona }, waitsForYou: true })
      if (reportedFailed(item)) return base('reported', { subject: item.report?.subject ?? null, failed: true, waitsForYou: true })
      return base('failed', { role: 'work', waitsForYou: true })
    case 'wait':
      // A reviewer, an assignee or a start to pick: the wait line itself carries the mark, never its report.
      return base('waits', { why: text, waitsForYou: true })
    default:
      return null
  }
}

/** The board's sentence without the card's title it starts with ("Ship it: …" or "\"Ship it\" is …"). */
function sansTitle(body: string, title: string): string {
  const plain = `${title}: `
  if (body.startsWith(plain)) return body.slice(plain.length)
  const quoted = `"${title}" `
  if (body.startsWith(quoted)) return body.slice(quoted.length)
  return body
}

// ---- the Merge section ----

/**
 * What changed in a card's Merge section, as log drafts: Approve & merge started, a step running or failed, a conflict
 * with its files, a resolver started, reported or gone, the merge with its commit, and the cleanup. `stamp` (the time
 * of this publish) makes each key its own: no read derives these again, so each is written once.
 */
export function mergeDrafts(before: MergeView | null, next: MergeView, card: MergeCard, stamp: string): LogDraft[] {
  const drafts: LogDraft[] = []
  const base = mergeBase(card, stamp)
  const phase = before?.phase ?? 'ready'
  if (next.phase === 'checking' && phase !== 'checking') drafts.push(base('merge-started', 'start', `Approve & merge started${next.base ? ` into ${next.base}` : ''}`))
  for (const [index, step] of next.steps.entries()) {
    const was = before?.steps[index]
    const same = was && was.name === step.name
    if (step.state === 'running' && !(same && was.state === 'running')) drafts.push(base('merge-step', `step:${index}:running`, `${step.name}: running`, { step: step.name, state: 'running' }))
    if (step.state === 'failed' && !(same && was.state === 'failed')) {
      // A conflict renames the trial step and fails it in the same update as the conflict line: one wait, one mark.
      const detail = step.checkout ? mergeCheckoutInLine(step.checkout) : step.detail && oneLine(step.detail)
      drafts.push(base('merge-step', `step:${index}:failed`, `${step.name}: failed${detail ? ` (${detail})` : ''}`, { step: step.name, state: 'failed', ...(next.phase === 'conflict' ? {} : { waitsForYou: true }) }))
    }
  }
  if (next.phase === 'failed' && phase !== 'failed' && next.message && !next.steps.some((step) => step.state === 'failed')) {
    drafts.push(base('merge-step', 'refused', `nothing was merged: ${oneLine(next.message)}`, { step: null, state: 'failed', waitsForYou: true }))
  }
  if (next.phase === 'conflict' && phase !== 'conflict' && phase !== 'resolving') {
    drafts.push(base('merge-conflict', 'conflict', `conflicts with ${next.base ?? 'the base'}: ${next.conflicts.join(', ') || 'files not listed'}`, { files: [...next.conflicts], waitsForYou: true }))
  }
  const resolver = next.resolver
  const wasResolver = before?.resolver ?? null
  if (resolver && next.phase === 'resolving' && (phase !== 'resolving' || wasResolver?.taskId !== resolver.taskId)) {
    drafts.push(base('resolver-started', `resolver:${resolver.taskId}`, `${resolver.name} resolves the conflicts`, { agents: { ...(card.worker ? { worker: card.worker } : {}), resolver: resolver.agent } }))
  }
  if (resolver && next.phase === 'resolving' && wasResolver?.taskId === resolver.taskId) {
    // A resolver that ended a turn without reporting, one quiet long enough to wait for the person, or one at a usage
    // limit with a reset (which the board continues; no line for that). A pause that waits for the person at once is a
    // question it asked, which the board logs with its question (resolverAsks); a limit with no reset writes that too.
    const agents = { ...(card.worker ? { worker: card.worker } : {}), resolver: resolver.agent }
    const limit = Boolean(resolver.resetAt)
    const asked = Boolean(resolver.waiting && resolver.pausedAt && resolver.pausedAt !== wasResolver.pausedAt)
    if (limit && resolver.resetAt !== wasResolver.resetAt) {
      // One line per reset, also when the same limit pauses the resolver again after a Continue: the id leaves out the stamp.
      const what = `resolver:${resolver.taskId}:limit:${resolver.resetAt}`
      drafts.push(base('paused', what, `${resolver.name} paused at a usage limit while resolving the conflicts (resets ${resolver.resets})`, { agents, reason: 'limit', id: `merge:${card.key}:${what}` }))
    } else if (!limit && !asked && resolver.pausedAt && resolver.pausedAt !== wasResolver.pausedAt) {
      drafts.push(base('paused', `resolver:${resolver.taskId}:paused:${resolver.pausedAt}`, `${resolver.name} paused while resolving the conflicts: the turn ended without a report`, { agents, reason: 'idle' }))
    }
    if (!limit && !asked && resolver.waiting && !wasResolver.waiting) {
      drafts.push(base('needs-you', `resolver:${resolver.taskId}:waits:${resolver.pausedAt ?? ''}`, `${resolver.name} needs you: no activity while resolving the conflicts; Continue or Stop it in the Merge section`, { agents, reason: 'idle' }))
    }
  }
  if (resolver && phase === 'resolving' && next.phase !== 'resolving') {
    const agents = { ...(card.worker ? { worker: card.worker } : {}), resolver: resolver.agent }
    if (resolver.report) {
      const ok = next.phase === 'resolved'
      drafts.push(base('resolver-reported', `resolver:${resolver.taskId}:report`, `${resolver.name} ${ok ? 'resolved the conflicts' : 'could not resolve the conflicts'}: ${oneLine(resolver.report)}`, { agents, ok, ...(ok ? {} : { waitsForYou: true }) }))
    } else {
      drafts.push(base('resolver-gone', `resolver:${resolver.taskId}:gone`, `${resolver.name} stopped without reporting`, { agents, waitsForYou: true }))
    }
  }
  if (next.merge && !before?.merge) {
    drafts.push(mergedDraft(card, next.base, next.merge.hash, stamp))
  }
  if (next.cleanup && next.cleanup !== before?.cleanup) drafts.push(cleanupDraft(card, next.cleanup, next.cleanupLeft, stamp))
  return drafts
}

/** A line of the Merge section's or a cleanup's. By default its id carries the time of the change. */
const mergeBase = (card: MergeCard, stamp: string) => (type: EventType, what: string, text: string, { id = `merge:${card.key}:${stamp}:${what}`, ...extra }: Partial<LogDraft> = {}): LogDraft => ({
  id,
  type,
  card: card.key,
  title: card.title,
  spec: card.spec,
  round: card.round,
  column: null,
  label: null,
  agents: card.worker ? { worker: card.worker } : {},
  text,
  ...extra
})

/** A landing is logged once per card and commit, including when the Merge section is published later. */
export const mergedDraft = (card: MergeCard, base: string | null, hash: string, stamp: string): LogDraft =>
  mergeBase(card, stamp)('merged', 'merged', `merged into ${base ?? 'the base'} at ${hash.slice(0, 7)}`, {
    id: `merge:${card.key}:merged:${hash}`, commit: hash, column: 'Done', label: 'Merged'
  })

/** What a cleanup said, with `left`: it kept something. The cleanup the board runs by itself (once a lead's run ended) writes it too. */
export const cleanupDraft = (card: MergeCard, text: string, left: boolean, stamp: string): LogDraft => mergeBase(card, stamp)('cleanup', 'cleanup', `cleanup: ${oneLine(text)}`, { left })

/**
 * A stored Merge section the board stopped while its checks ran (interrupted), as the failure line mergeDrafts writes
 * for a merge refused with no failed step. The saved view's time is the id's stamp, not the start's, so a second start
 * before any view is saved again writes the line once. `card` is the card as the board lists it, or its key alone.
 */
export function stoppedCheckDraft(view: MergeView, card: MergeCard): LogDraft {
  return mergeBase(card, view.updatedAt)('merge-step', 'refused', `nothing was merged: ${oneLine(view.message ?? 'The board stopped while the checks ran.')}`, { step: null, state: 'failed', waitsForYou: true })
}

/** A text on one line, cut at `max` characters. */
export const clipLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
const oneLine = (text: string) => clipLine(text, 300)

// ---- the writer ----

/** Drafts under their renewed ids (Memory.renewed). */
function renew(memory: Memory, drafts: LogDraft[]): LogDraft[] {
  return drafts.map((draft) => (memory.renewed[draft.id] ? { ...draft, id: `${draft.id}#${memory.renewed[draft.id]}` } : draft))
}

/** The told line a start follows: a review starts from a report; a triage from a review's verdict. */
const START_AFTER: Partial<Record<EventType, EventType>> = { 'review-started': 'reported', 'triage-started': 'reviewed' }

/**
 * One read can first show a card's start together with the report or verdict it follows, when a step of the pass acts on
 * a newer read than the pass's own first step logged. The board tells lines in item order, so a task's own failure or a
 * triage's result can sit between its start and that report or verdict. Moving the start down would pass those lines;
 * instead the report or verdict moves up, just before the card's first such start: each start keeps its place before its
 * own task's other lines, and the line it follows stays first.
 */
function startAfterTold(drafts: LogDraft[]): LogDraft[] {
  const out = [...drafts]
  for (const [startType, toldType] of Object.entries(START_AFTER) as [EventType, EventType][]) {
    const cards = new Set(out.filter((draft) => draft.type === startType).map((draft) => draft.card))
    for (const card of cards) {
      const start = out.findIndex((draft) => draft.card === card && draft.type === startType)
      if (!out.some((draft, index) => index > start && draft.card === card && draft.type === toldType)) continue
      const told = out.filter((draft) => draft.card === card && draft.type === toldType)
      for (let index = out.length - 1; index >= 0; index--) if (out[index].card === card && out[index].type === toldType) out.splice(index, 1)
      out.splice(out.findIndex((draft) => draft.card === card && draft.type === startType), 0, ...told)
    }
  }
  return out
}

/** A resolver that asks the person something while it resolves a card's conflicts, with its question. */
export function resolverAsks(card: MergeCard, resolver: { agent: string; name: string; taskId: string }, at: string, question: string): LogDraft {
  const said = oneLine(question)
  return {
    id: `merge:${card.key}:resolver:${resolver.taskId}:asks:${at}`,
    type: 'needs-you',
    card: card.key,
    title: card.title,
    spec: card.spec,
    round: card.round,
    column: null,
    label: null,
    agents: { ...(card.worker ? { worker: card.worker } : {}), resolver: resolver.agent },
    text: `${resolver.name} needs you while resolving the conflicts${said ? `: ${said}` : ''}`,
    reason: 'escalation'
  }
}

const stateFile = (folder: string, name: string) => join(folder, STATE_DIR, name)

/** The ids of the lines in a folder's two log files. */
async function logIds(folder: string): Promise<string[]> {
  return [...(await idsIn(stateFile(folder, OLD_EVENTS_FILE))), ...(await idsIn(stateFile(folder, EVENTS_FILE)))]
}

/** The ids of the lines in a log file (a cut-off last line is left out). */
async function idsIn(file: string): Promise<string[]> {
  if (!existsSync(file)) return []
  const text = await readFile(file, 'utf8').catch(() => '')
  const ids: string[] = []
  for (const line of text.split('\n').slice(0, -1)) {
    try {
      const id = (JSON.parse(line) as { id?: unknown }).id
      if (typeof id === 'string') ids.push(id)
    } catch {
      // A line that is not JSON is no event of the board's.
    }
  }
  return ids
}

/**
 * The log of each team folder: one writer at a time per folder, so lines never interleave. Each pass's lines go out
 * in one append, then the memory once; the ids already in the log count as written, so a stop between the two never
 * writes a line twice.
 *
 * A line a `write` could not append (the file held by another program for a moment) is kept in memory, per folder, and
 * goes out first with the folder's next write or read, whichever comes first, with the time its event happened. A
 * kept line whose id is in the log by then is dropped, and the kept lines are capped like the log's other keys: a
 * worker that stops loses them. A read's own lines are not kept: a read whose append fails changes nothing in the
 * memory, so the next read finds its lines again. A kept line wins over a read's copy of its id, with the fields only
 * the board's own write knows (a removal's replacement) and the time its event happened.
 */
export class EventLog {
  private readonly memories = new Map<string, Promise<{ memory: Memory; logged: Set<string> }>>()
  private chain: Promise<void> = Promise.resolve()
  private readonly saved = new Map<string, string>()
  /** The lines an append did not take, per folder, oldest first. */
  private readonly kept = new Map<string, LogLine[]>()

  constructor(private readonly log: (message: string) => void) {}

  private load(folder: string): Promise<{ memory: Memory; logged: Set<string> }> {
    let loaded = this.memories.get(folder)
    if (!loaded) {
      loaded = (async () => {
        let memory = emptyMemory()
        try {
          const parsed = JSON.parse(await readFile(stateFile(folder, SEEN_FILE), 'utf8')) as Memory
          if (parsed && parsed.version === 1 && parsed.cards && typeof parsed.cards === 'object') memory = { ...emptyMemory(), ...parsed, renewed: parsed.renewed ?? {} }
        } catch {
          // No memory, or one cut off: the board seeds again (no lines for what it shows now).
        }
        const logged = new Set(await logIds(folder))
        return { memory, logged }
      })()
      this.memories.set(folder, loaded)
    }
    return loaded
  }

  /** One job at a time. A job that fails is logged, never thrown: the log only tells, so it never fails what the board does. */
  private queue(job: () => Promise<void>): Promise<void> {
    const next = this.chain.then(job).catch((error: unknown) => this.log(`The board's event log was not written: ${error instanceof Error ? error.message : String(error)}`))
    this.chain = next
    return next
  }

  /**
   * The lines this folder kept, without those whose id is in the log by now: a line is never written twice. They keep
   * the time their event happened, so a watch reads them where they belong.
   */
  private async takeKept(folder: string, logged: Set<string>): Promise<LogLine[]> {
    const held = this.kept.get(folder)
    if (!held?.length) return []
    this.kept.delete(folder)
    // The log as it is now, not as this writer last saw it: a line's id may have got in meanwhile (a read wrote it).
    // Only added to: a read that fails says nothing, and must not forget the ids this writer knows.
    for (const id of await logIds(folder)) logged.add(id)
    return held.filter((line) => !logged.has(line.id))
  }

  /** Keeps the lines an append did not take, past the cap the oldest go: one job at a time, so no line is kept twice. */
  private keep(folder: string, lines: LogLine[]): void {
    if (lines.length) this.kept.set(folder, lines.slice(-OTHER_KEYS_LIMIT))
  }

  /**
   * The folder's kept lines first, then `drafts` as the lines of now, in one append. An append that fails keeps its
   * lines when `keepFailed` is set (a write's: nothing finds them again), and only the ones kept before it otherwise
   * (a read's own lines are read again, so they heal on their own).
   */
  private async send(folder: string, drafts: LogDraft[], logged: Set<string>, keepFailed: boolean): Promise<LogLine[]> {
    const kept = await this.takeKept(folder, logged)
    const keptIds = new Set(kept.map((line) => line.id))
    const time = new Date().toISOString()
    const lines = [...kept, ...drafts.filter((draft) => !keptIds.has(draft.id)).map((draft) => ({ ...draft, time }))]
    if (!lines.length) return lines
    try {
      await this.append(folder, lines, logged)
    } catch (error) {
      this.keep(folder, keepFailed ? lines.filter((line) => !logged.has(line.id)) : kept)
      throw error
    }
    return lines
  }

  /**
   * After a read: what the cards say against the last view (readDrafts) and what the board tells (`told`, from
   * boardEvents). The first read of a folder with no memory writes nothing: what it shows is not news.
   */
  observe(folder: string, items: BoardItem[], told: LogDraft[], ctx: ReadContext): Promise<void> {
    return this.queue(async () => {
      const { memory, logged } = await this.load(folder)
      const renamedFrom = renames(memory.cards, items)
      const drafts = renew(memory, [...readDrafts(memory.cards, items, { ...ctx, renamedFrom }), ...told])
      const views = viewsOf(items)
      const next: Record<string, CardView> = {}
      for (const [key, card] of views) {
        const was = memory.cards[key] ?? memory.cards[renamedFrom.get(key) ?? ''] ?? null
        // A card Done in the last view and still Done keeps no keys; one that leaves Done starts again from what it shows.
        next[key] = {
          title: card.title,
          spec: card.specFile,
          column: card.column,
          label: card.label,
          round: roundOf(card),
          worker: workerOf(card),
          mark: markOf(card.attention),
          keys: was && was.column !== 'Done' ? [...was.keys] : []
        }
      }
      // The ids this read records go in once its append worked, as the shown cards' keys do with `next`: a read that
      // fails changes nothing in the memory, so the next read finds its lines again.
      const other = [...memory.other]
      const written = (draft: LogDraft) => {
        const key = views.has(draft.card) ? draft.card : null
        return logged.has(draft.id) || (key ? next[key].keys.includes(draft.id) : other.includes(draft.id))
      }
      // The stop mark's log line, if an earlier read wrote it: the line written first keeps the mark.
      const attentionWritten = (cardKey: string) => {
        const card = views.get(cardKey)
        const was = memory.cards[cardKey] ?? memory.cards[renamedFrom.get(cardKey) ?? ''] ?? null
        const mark = card ? markOf(card.attention) : null
        return Boolean(mark && (was?.keys ?? []).some((id) => id.startsWith('attention:') && id.endsWith(`:${mark}`) && logged.has(id)))
      }
      // A stopped worker can be read twice: its attention mark and its task's failure, both of type failed. One wait,
      // one line: the line written first keeps the mark; when both are new, the task's failure does. A consult
      // failure leaves its worker free to continue, and never takes the mark of another task on the card.
      const stoppedMarks = new Map<string, { attention?: LogDraft; failed?: LogDraft }>()
      for (const draft of drafts) {
        if (draft.type !== 'failed' || draft.role === 'consult') continue
        const entry = stoppedMarks.get(draft.card) ?? {}
        if (draft.role) entry.failed = draft
        else if (draft.reason === 'stopped') entry.attention = draft
        stoppedMarks.set(draft.card, entry)
      }
      const unmarked = new Set<string>()
      for (const { attention, failed } of stoppedMarks.values()) {
        if (!attention || !failed) continue
        if (written(attention) && !written(failed)) unmarked.add(failed.id)
        else unmarked.add(attention.id)
      }
      for (const draft of drafts) {
        if (draft.type !== 'failed' || !draft.role || written(draft) || stoppedMarks.get(draft.card)?.attention) continue
        // The attention line came on an earlier read: the stop is told already, so its failed line is no second wait.
        if (attentionWritten(draft.card)) unmarked.add(draft.id)
      }
      const cardKeyOf = (draft: LogDraft) => (views.has(draft.card) ? draft.card : null)
      const quiet = (draft: LogDraft) => {
        const key = cardKeyOf(draft)
        if (!key) return true
        const was = memory.cards[key] ?? memory.cards[renamedFrom.get(key) ?? ''] ?? null
        // A card Done in both views says nothing; one that left Done (or a first read) records its keys silently.
        const firstConsultRead = !memory.consults && draft.id.startsWith('consult:')
        return !memory.seeded || firstConsultRead || (was?.column === 'Done' && draft.type !== 'moved')
      }
      const out: LogDraft[] = []
      const said = new Set<string>()
      for (const draft of drafts) {
        if (said.has(draft.id)) continue
        said.add(draft.id)
        const key = cardKeyOf(draft)
        const known = written(draft)
        if (key) next[key].keys = [...next[key].keys.filter((id) => id !== draft.id), draft.id].slice(-CARD_KEYS_LIMIT)
        else if (!known) other.push(draft.id)
        if (known || (draft.type !== 'removed' && quiet(draft))) continue
        if (!memory.seeded && draft.type === 'removed') continue
        if (unmarked.has(draft.id)) {
          const line = { ...draft }
          delete line.waitsForYou
          out.push(line)
        } else out.push(draft)
      }
      // A card Done now keeps no keys: no read derives its events again.
      for (const view of Object.values(next)) if (view.column === 'Done') view.keys = []
      // The kept lines go out with this read, also when it has none of its own. A failed append throws here, before
      // the memory changes: the next read finds this read's lines again.
      const sent = await this.send(folder, startAfterTold(out), logged, false)
      this.remember(next, other, sent)
      memory.other = other
      memory.cards = next
      memory.seeded = true
      memory.consults = true
      await this.save(folder, memory)
    })
  }

  /** Records the ids of the lines the log now holds, in the memory: a card's while the board shows it, the others in `other`. */
  private remember(cards: Record<string, CardView>, other: string[], lines: LogLine[]): void {
    for (const line of lines) {
      const view = cards[line.card]
      if (view && view.column !== 'Done') {
        if (!view.keys.includes(line.id)) view.keys = [...view.keys, line.id].slice(-CARD_KEYS_LIMIT)
      } else if (!other.includes(line.id)) {
        other.push(line.id)
      }
    }
    if (other.length > OTHER_KEYS_LIMIT) other.splice(0, other.length - OTHER_KEYS_LIMIT)
  }

  /** An event the board saw happen (a start, a send-back, a removal, a Merge section step): written once by its id. */
  write(folder: string, written: LogDraft[]): Promise<void> {
    return this.queue(async () => {
      const { memory, logged } = await this.load(folder)
      const drafts = renew(memory, written)
      const out = drafts.filter((draft, index) => !logged.has(draft.id) && !memory.other.includes(draft.id) && !memory.cards[draft.card]?.keys.includes(draft.id) && drafts.findIndex((other) => other.id === draft.id) === index)
      const sent = await this.send(folder, out, logged, true)
      if (!sent.length) return
      this.remember(memory.cards, memory.other, sent)
      await this.save(folder, memory)
    })
  }

  /** Keys whose event may happen again (Retry starts a task again): the next one with such a key is written once more. */
  forget(folder: string, keys: string[]): Promise<void> {
    return this.queue(async () => {
      const { memory } = await this.load(folder)
      const entries = Object.entries({ ...memory.renewed, ...Object.fromEntries(keys.map((key) => [key, (memory.renewed[key] ?? 0) + 1])) })
      memory.renewed = Object.fromEntries(entries.slice(-RENEWED_LIMIT))
      await this.save(folder, memory)
    })
  }

  /** The board's sign of life: the time now in state/alive. */
  alive(folder: string): Promise<void> {
    return writeWhole(stateFile(folder, ALIVE_FILE), `${new Date().toISOString()}\n`)
  }

  /** state/cards.json, written whole and only when it changed. */
  async writeCards(folder: string, state: CardsState): Promise<void> {
    const file = stateFile(folder, CARDS_FILE)
    const text = `${JSON.stringify(state, null, 1)}\n`
    if (existsSync(file) && (await readFile(file, 'utf8').catch(() => '')) === text) return
    await writeWhole(file, text)
  }

  /** Appends the lines as they are (their time stamped when the event happened); past the limit the log first moves to events.1.ndjson. */
  private async append(folder: string, lines: LogLine[], logged: Set<string>): Promise<void> {
    if (!lines.length) return
    const text = lines.map((line) => `${JSON.stringify(line)}\n`).join('')
    const file = stateFile(folder, EVENTS_FILE)
    await mkdir(join(folder, STATE_DIR), { recursive: true })
    const size = await stat(file).then(
      (info) => info.size,
      () => 0
    )
    if (size > 0 && size + Buffer.byteLength(text) > limitBytes) {
      const old = stateFile(folder, OLD_EVENTS_FILE)
      await rm(old, { force: true })
      await rename(file, old)
      // What the older file held is gone now: its ids no longer count as in the log.
      logged.clear()
      for (const id of await idsIn(old)) logged.add(id)
    }
    await appendFile(file, text, 'utf8')
    for (const line of lines) logged.add(line.id)
  }

  /** The memory, written only when it changed since this log last wrote it. */
  private async save(folder: string, memory: Memory): Promise<void> {
    const text = `${JSON.stringify(memory)}\n`
    if (this.saved.get(folder) === text) return
    await writeWhole(stateFile(folder, SEEN_FILE), text)
    this.saved.set(folder, text)
  }
}
