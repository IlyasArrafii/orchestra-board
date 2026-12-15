// Worker slots (Settings → Decisions → Max concurrent workers): how many cards the board's agents work on now, and the
// order in which the cards that wait for a slot start. Pure: the worker's gate and the snapshot's "Queued for a worker
// slot" both read slotPlan, so a card never shows queued while the gate would start it, or the other way round; Start
// next…'s list (readyList) is in the same order.
import type { Agent, BoardItem, Decision, Priority, ReadyCard, ReadyList, ReadyWaiting, WorkerSlot } from './protocol'
import type { AttentionEntry } from './run-watch'
import { hiddenMark } from './run-watch'
import { isTaskCard, linkOf, ownerOf, suggestedAssignee, waitsForStart, type RenameMap } from './shared/model'
import { orcaTime, RECENT_START_MS } from './start-guard'
import type { RecordedRun } from './task-actions'
import type { ReadyEntry } from './card-wait'

/** The label of a card that waits in Backlog for a free worker slot. */
export const SLOT_LABEL = 'Queued for a worker slot'
/** The label of a card the person queued that waits for a clean checkout before it takes a place in line. */
export const CHECKOUT_LABEL = 'Queued: waits for a clean checkout'

/**
 * Whether a task's mark frees its card's slot: its agent does not work now. An escalation, a stopped or silent worker
 * and an idle turn do; a hidden mark (it works again) does not, nor a usage limit, which the board continues by itself
 * after the reset without asking for a slot (freeing it would start new cards into the same limit).
 */
function freesSlot(mark: AttentionEntry | undefined): boolean {
  if (!mark || hiddenMark(mark)) return false
  return !(mark.kind === 'paused' && mark.reason === 'limit')
}

export type BusyInput = {
  /** The board's read. */
  items: BoardItem[]
  renamed?: RenameMap
  /** The board's marks, by Orca task ID. */
  marks: Record<string, AttentionEntry>
  /** Cards whose conflict resolver works now (its Merge section resolves, and it does not wait for the person). */
  resolving: Iterable<string>
  /** The board's run records (state/orchestra-runs.json). */
  runs: RecordedRun[]
  now: number
  /** Cards with a start under way that no run record shows yet: the launch runs, or a person's Start waits for its lock. */
  starting: Iterable<string>
  /** Cards Remove card is taking away. */
  removing: ReadonlySet<string>
  /**
   * Card names an assign gave since the board's last read, each to the name before it: a start that assigns its card
   * records the run under the new name while the read still lists the old one.
   */
  aliases?: Record<string, string>
}

/**
 * The cards that hold a slot now, by key: one with any Orca task (its work, a review, the lead's triage, a consult) that
 * Orca shows dispatched and whose agent works (freesSlot), one whose conflict resolver works, and one with a start
 * under way that the board read does not show yet (`starting`, or a run recorded in the last minutes whose task the read
 * does not have). A card counts once, whatever runs for it. A card being removed does not count, nor a session that is
 * no card (the person's own Start session).
 */
export function busyCards(input: BusyInput): Set<string> {
  const { items, renamed = {} } = input
  const byKey = new Map(items.map((item) => [item.key, item]))
  // The name the read lists for a card renamed since (a chain of assigns ends at it); the name itself otherwise.
  const listed = (key: string): string => {
    let name = key
    for (let hops = 0; !byKey.has(name) && input.aliases?.[name] && hops < 10; hops += 1) name = input.aliases[name]
    return name
  }
  const cardKey = (item: BoardItem): string | null => {
    if (isTaskCard(item)) return item.key
    if (!linkOf(item)) return null
    return ownerOf(item, items, renamed, { evenFailed: true })?.key ?? null
  }
  const busy = new Set<string>()
  const add = (key: string | null | undefined) => {
    if (key && !input.removing.has(key)) busy.add(key)
  }
  const known = new Set<string>()
  for (const item of items) {
    for (const id of [item.taskId, ...item.olderTaskIds]) if (id) known.add(id)
    if (item.taskId && item.status === 'dispatched' && !freesSlot(input.marks[item.taskId])) add(cardKey(item))
  }
  for (const key of input.resolving) if (byKey.has(key)) add(key)
  for (const run of input.runs) {
    // A resolver is no card of the read: its Merge section says whether it works.
    if (run.kind === 'resolve' || known.has(run.taskId)) continue
    if (input.now - (orcaTime(run.startedAt) ?? 0) >= RECENT_START_MS) continue
    const item = byKey.get(listed(run.key))
    if (item) add(cardKey(item))
  }
  for (const key of input.starting) if (byKey.has(listed(key))) add(listed(key))
  return busy
}

export type QueueInput = {
  items: BoardItem[]
  /** The cards a start site would start by itself now if a slot were free (the worker's queueCandidates). */
  candidates: Iterable<string>
  readySince: Record<string, ReadyEntry>
  busy: number
  max: number
}

/** A card in the queue, best first: `rank` 0 is the next to start. */
export type QueuedCard = { key: string; rank: number; priority: Priority; as: WorkerSlot['as']; waiting: number; ahead: boolean; at: number }

export type SlotPlan = { busy: number; max: number; free: number; queue: QueuedCard[] }

const PRIORITY_RANK: Record<Priority, number> = { P1: 1, P2: 2, P3: 3, '-': 4 }
const rankOf = (priority: Priority | undefined) => PRIORITY_RANK[priority ?? '-'] ?? 4

/**
 * The cards that wait for `key`, directly or through a chain of `**Depends on:**` lines (the reader's `waitsOn`), closest
 * first, each once: a cycle cannot loop. Only unfinished cards that wait count.
 */
function waitersOf(key: string, dependents: Map<string, BoardItem[]>): BoardItem[] {
  const found: BoardItem[] = []
  const seen = new Set([key])
  let level = [key]
  while (level.length) {
    const next: string[] = []
    for (const current of level) {
      for (const waiter of dependents.get(current) ?? []) {
        if (seen.has(waiter.key)) continue
        seen.add(waiter.key)
        found.push(waiter)
        next.push(waiter.key)
      }
    }
    level = next
  }
  return found
}

/**
 * The queue for worker slots, in the order the cards start: priority first (P1, P2, P3, none), where a card takes the
 * highest priority of the cards that wait for it, directly or through a chain; then the card more unfinished cards wait
 * for; then the card ready longest (`readySince`). `free`: the slots open now (never below 0, also when a person's
 * Start took the board beyond its limit).
 */
export function slotPlan(input: QueueInput): SlotPlan {
  const byKey = new Map(input.items.map((item) => [item.key, item]))
  const dependents = new Map<string, BoardItem[]>()
  for (const item of input.items) {
    if (item.column === 'Done' || item.state !== 'waiting') continue
    for (const key of item.waitsOn ?? []) dependents.set(key, [...(dependents.get(key) ?? []), item])
  }
  const queue: QueuedCard[] = []
  for (const key of new Set(input.candidates)) {
    const item = byKey.get(key)
    if (!item) continue
    const waiters = waitersOf(key, dependents)
    const own = rankOf(item.priority)
    const best = waiters.reduce<BoardItem | null>((top, waiter) => (rankOf(waiter.priority) < rankOf(top?.priority ?? item.priority) ? waiter : top), null)
    const as = best && rankOf(best.priority) < own ? { priority: best.priority, title: best.title } : null
    queue.push({ key, rank: 0, priority: as?.priority ?? item.priority, as, waiting: waiters.length, ahead: false, at: input.readySince[key]?.at ?? Number.MAX_SAFE_INTEGER })
  }
  queue.sort((a, b) => rankOf(a.priority) - rankOf(b.priority) || b.waiting - a.waiting || a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  queue.forEach((card, index) => {
    card.rank = index
    // It moved ahead within its priority: a card after it of the same priority was ready before it.
    card.ahead = card.waiting > 0 && queue.slice(index + 1).some((other) => other.priority === card.priority && other.at < card.at)
  })
  return { busy: input.busy, max: input.max, free: Math.max(0, input.max - input.busy), queue }
}

/** Whether the plan starts `key` now: it is among the first `free` cards of the queue. */
export function startsNow(plan: SlotPlan, key: string): boolean {
  const card = plan.queue.find((entry) => entry.key === key)
  return Boolean(card && card.rank < plan.free)
}

/** What each card that waits beyond the free slots shows, by key (WorkerSlot); a card the person queued says so, with its worker. */
export function slotMarks(plan: SlotPlan, queued: Record<string, { agent: string | null }> = {}): Map<string, WorkerSlot> {
  const marks = new Map<string, WorkerSlot>()
  for (const card of plan.queue) {
    if (card.rank < plan.free) continue
    const byYou = queued[card.key]
    marks.set(card.key, { place: card.rank - plan.free + 1, busy: plan.busy, max: plan.max, as: card.as, waiting: card.waiting, ahead: card.ahead, ...(byYou ? { byYou: { agent: byYou.agent } } : {}) })
  }
  return marks
}

export type ListInput = {
  items: BoardItem[]
  renamed?: RenameMap
  /** The cards Start would start now (card-wait's startable), apart from those that hold a slot or are being removed. */
  startable: Iterable<string>
  /** The cards that wait for unfinished cards: listed greyed, below the others. */
  waiting: Iterable<string>
  readySince: Record<string, ReadyEntry>
  /** What each card that waits in the queue shows (slotMarks, and the person's cards that wait for a clean checkout). */
  slots: ReadonlyMap<string, WorkerSlot>
  /** The cards the person queued, with the worker they chose for a card with no assignee. */
  queued: Record<string, { agent: string | null }>
  busy: number
  max: number
  agents: Agent[]
  decisions: Record<string, Decision>
}

/**
 * Start next… and `orchestra-board ready`: the cards that may start now in the worker queue's order (slotPlan: the
 * priority taken from the cards that wait for a card, then how many wait for it, then the longest ready), then the
 * cards that wait for unfinished cards, in the same order. A card the board stamped ready (ReadySince: one in its
 * queue, or one the person queued) is ready from that moment; any other card, which only a person's Start starts, from
 * its spec's last change. So the cards of the board's queue keep their order among the others.
 */
export function readyList(input: ListInput): ReadyList {
  const byKey = new Map(input.items.map((item) => [item.key, item]))
  const readySince: Record<string, ReadyEntry> = {}
  for (const item of input.items) {
    const stamped = input.readySince[item.key]
    // The read gives UTC times without a zone ("2026-11-09T09:30:00").
    const changed = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(item.time) ? item.time : `${item.time}Z`)
    if (stamped) readySince[item.key] = stamped
    else if (Number.isFinite(changed)) readySince[item.key] = { at: changed }
  }
  const order = (keys: Iterable<string>) => slotPlan({ items: input.items, candidates: keys, readySince, busy: input.busy, max: input.max })
  /** The card's worker; for a card with none yet, the one the person chose when they queued it, else the suggested one. */
  const workerOf = (item: BoardItem): { agent: string | null; suggested: boolean } => {
    if (item.persona !== '-') return { agent: item.persona, suggested: false }
    const chosen = input.queued[item.key]?.agent
    if (chosen) return { agent: chosen, suggested: false }
    return { agent: suggestedAssignee(item, input.agents, input.decisions[item.key], input.renamed), suggested: true }
  }
  const plan = order(input.startable)
  const cards: ReadyCard[] = plan.queue.flatMap((card) => {
    const item = byKey.get(card.key)
    if (!item) return []
    return [{ key: card.key, title: item.title, place: card.rank + 1, priority: card.priority, ownPriority: item.priority, as: card.as, waiting: card.waiting, ...workerOf(item), manual: waitsForStart(item), slot: input.slots.get(card.key) ?? null }]
  })
  const waiting: ReadyWaiting[] = order(input.waiting).queue.flatMap((card) => {
    const item = byKey.get(card.key)
    return item ? [{ key: card.key, title: item.title, priority: item.priority, agent: workerOf(item).agent, waitsFor: item.waitingFor }] : []
  })
  return { busy: plan.busy, max: plan.max, free: plan.free, cards, waiting }
}
