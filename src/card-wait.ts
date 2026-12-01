// Cards the board acts on by itself later, by team folder and card key: a start that waits for the team's checkout
// to be clean (CheckoutWait), an inbox card that waits for the team's picker to choose its worker (PickWait), a review
// whose reviewer has not started yet (ReviewWait), and a Done card whose cleanup waits for a lead's run to end
// (CleanupWait); when each waiting card became ready (ReadySince), and the cards the person queued for a worker slot
// (StartQueue).
// They live in the plugin's storage, not the team folder (a write there reloads a dev plugin loaded from it), so a
// reload or an Orca restart in between does not lose them.

import { existsSync } from 'node:fs'
import type { BoardItem, PickHow } from './protocol'
import { waitsOnlyForRemoved } from './shared/model'
import { specPathOf } from './task-actions'

type Storage = { get(key: string): Promise<unknown>; set(key: string, value: never): Promise<void> }

/** A task card no worker started yet. */
export const unstarted = (item: BoardItem) => item.state === 'not-started' && Boolean(item.specFile) && !item.taskId

/** A task card with no assignee and no worker yet; it may wait for another task (waiting). */
export const awaitingPick = (item: BoardItem) => item.persona === '-' && Boolean(item.specFile) && !item.taskId && (item.state === 'not-started' || item.state === 'waiting')

/**
 * An inbox card that waits for its worker: for the picker's choice, or, once the picker assigned it, for the start
 * that failed after the assign. One the picker assigned while it waits for another task is startReady's.
 */
export const awaitingWorker = (item: BoardItem) => !item.startManual && (awaitingPick(item) || unstarted(item))

type Kind = {
  /** The plugin storage key. */
  key: string
  /** What the cards wait for, in a log line: "the cards waiting for ...". */
  what: string
  /** Whether a card the board lists still waits. */
  waits: (item: BoardItem) => boolean
}

class CardWait {
  private byFolder: Record<string, string[]> = {}
  private readonly loaded: Promise<void>
  private saving: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: Storage,
    private readonly log: (message: string) => void,
    private readonly kind: Kind
  ) {
    this.loaded = storage.get(kind.key).then(
      (stored) => {
        this.byFolder = parse(stored)
      },
      (error: unknown) => log(`The cards waiting for ${kind.what} could not be read: ${message(error)}`)
    )
  }

  async keys(folder: string): Promise<string[]> {
    await this.loaded
    return [...(this.byFolder[folder] ?? [])]
  }

  async add(folder: string, key: string): Promise<void> {
    await this.loaded
    const keys = this.byFolder[folder] ?? []
    if (!keys.includes(key)) await this.write(folder, [...keys, key])
  }

  async delete(folder: string, key: string): Promise<void> {
    await this.prune(folder, (each) => each !== key)
  }

  /** The card's spec was renamed by an assign or an agent rename: it keeps waiting under its new key. */
  async rename(folder: string, from: string, to: string): Promise<void> {
    await this.loaded
    const keys = this.byFolder[folder] ?? []
    if (!keys.includes(from)) return
    await this.write(folder, [...new Set(keys.map((key) => (key === from ? to : key)))])
  }

  /**
   * After a board read (`listed`): a card stops waiting once the read shows it no longer does, or its spec is gone.
   * One the read does not list may be newer than it (an import or an assign made it since), so it waits on while its
   * spec is there.
   */
  async settle(folder: string, listed: ReadonlyMap<string, BoardItem>): Promise<void> {
    await this.prune(folder, (key) => {
      const item = listed.get(key)
      return item ? this.kind.waits(item) : existsSync(specPathOf(folder, key).file)
    })
  }

  /** Keeps the keys `keep` says still wait; a key it throws for is dropped. */
  private async prune(folder: string, keep: (key: string) => boolean): Promise<void> {
    await this.loaded
    const keys = this.byFolder[folder] ?? []
    const kept = keys.filter((key) => {
      try {
        return keep(key)
      } catch {
        return false
      }
    })
    if (kept.length !== keys.length) await this.write(folder, kept)
  }

  /** Writes one after another, each the state when it was asked for, so the last write is the latest state. */
  private write(folder: string, keys: string[]): Promise<void> {
    const snapshot = { ...this.byFolder, [folder]: keys }
    if (!keys.length) delete snapshot[folder]
    this.byFolder = snapshot
    this.saving = this.saving
      .then(() => this.storage.set(this.kind.key, snapshot as never))
      .catch((error: unknown) => this.log(`The cards waiting for ${this.kind.what} could not be saved: ${message(error)}`))
    return this.saving
  }
}

/** Cards whose automatic start was refused for uncommitted work in the team's checkout. */
export class CheckoutWait extends CardWait {
  constructor(storage: Storage, log: (message: string) => void) {
    super(storage, log, { key: 'checkoutWait', what: 'a clean checkout', waits: unstarted })
  }
}

/**
 * Cards the inbox import made whose worker the team's picker has not chosen yet (no clear choice, or the import was
 * cut off before it asked), and those the picker assigned whose start failed. A person's assign takes a card off the
 * list (the old key goes); the picker's keeps it under its new key until the worker starts.
 */
export class PickWait extends CardWait {
  constructor(storage: Storage, log: (message: string) => void) {
    super(storage, log, { key: 'pickWait', what: "the picker's choice", waits: awaitingWorker })
  }
}

/**
 * Done cards whose cleanup waits for a lead's run still working in the card's worktree (its triage, or its run on an
 * answer): the board runs the cleanup once, by itself, when the last such run ends. The cleanup itself takes a card off
 * the list (its own run, or a person's Clean up); a read never does, since one that predates the card's verdict shows it
 * not Done yet. A card whose spec is gone stops waiting.
 */
export class CleanupWait extends CardWait {
  constructor(storage: Storage, log: (message: string) => void) {
    super(storage, log, { key: 'cleanupWait', what: "a lead's run to end before the cleanup", waits: () => true })
  }
}

function parse(stored: unknown): Record<string, string[]> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
  const result: Record<string, string[]> = {}
  for (const [folder, keys] of Object.entries(stored)) {
    const valid = Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : []
    if (valid.length) result[folder] = valid
  }
  return result
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * A review the board is to start: the card's round, the reviewer picked for it, and when its start began (ISO; none
 * in an entry saved before it was kept). A task of the reviewer's spec made since then is that start. `picked`: how
 * the reviewer was picked, for the card's history when a later pass finishes the start.
 */
export type PendingReview = { round: number; reviewer: string; since?: string; picked?: PickHow }

/** The round a card is in: each Orca task of it is one (a rework adds one). */
export const roundOf = (item: Pick<BoardItem, 'taskId' | 'olderTaskIds'>) => (item.taskId ? item.olderTaskIds.length + 1 : 1)

/** Whether a card the board lists still waits for this pending review: it is in Under Review, in the review's round. */
export const reviewWaits = (item: BoardItem, review: PendingReview | undefined) => Boolean(review) && item.column === 'Under Review' && roundOf(item) === review?.round

/**
 * Whether two reads of a card's waiting review are the same start of the same review: its round, its reviewer, and when
 * it began (each start renews `since`, so a later request on the card reads as another one).
 */
export const sameReviewStart = (a: PendingReview, b: PendingReview) => a.round === b.round && a.reviewer === b.reviewer && a.since === b.since

/**
 * Reviews picked (by the board or a person) whose reviewer has not started yet, by team folder and card key, kept
 * until the reviewer starts. A review start cut off by a reload or a restart, after its spec was written and before
 * the launch, is finished by a later board pass, once: the pass starts the spec already written. When the live board
 * sees the start of a held card's extra review fail, it clears the wait so the person can decide what to do next.
 */
export class ReviewWait {
  private byFolder: Record<string, Record<string, PendingReview>> = {}
  private readonly loaded: Promise<void>
  private saving: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: Storage,
    private readonly log: (message: string) => void
  ) {
    this.loaded = storage.get('reviewWait').then(
      (stored) => {
        this.byFolder = parseReviews(stored)
      },
      (error: unknown) => log(`The reviews waiting to start could not be read: ${message(error)}`)
    )
  }

  async entries(folder: string): Promise<Record<string, PendingReview>> {
    await this.loaded
    return { ...(this.byFolder[folder] ?? {}) }
  }

  /** The card's review to start: a later request on the card replaces an earlier one, and each start renews `since`. */
  async set(folder: string, key: string, review: PendingReview): Promise<void> {
    await this.loaded
    await this.write(folder, { ...(this.byFolder[folder] ?? {}), [key]: review })
  }

  async delete(folder: string, key: string): Promise<void> {
    await this.prune(folder, (each) => each !== key)
  }

  /** The card's spec moved. Its pending review still belongs to the same round and reviewer. */
  async rename(folder: string, from: string, to: string): Promise<void> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    if (from === to || !entries[from]) return
    const { [from]: review, ...rest } = entries
    await this.write(folder, { ...rest, [to]: review })
  }

  /**
   * After a board read: a review waits while its card is in Under Review in the review's round, whatever reviews
   * the round has (a second review, or one after a failed review, is waited for too); it stops waiting when the card
   * moved on (a verdict, a rework) or its spec is gone. One the read does not list waits on while its spec is there.
   * Its start deletes it (startReview), or a pass that finds its reviewer reviewing the round already.
   */
  async settle(folder: string, listed: ReadonlyMap<string, BoardItem>): Promise<void> {
    const entries = await this.entries(folder)
    await this.prune(folder, (key) => {
      const item = listed.get(key)
      return item ? reviewWaits(item, entries[key]) : existsSync(specPathOf(folder, key).file)
    })
  }

  private async prune(folder: string, keep: (key: string) => boolean): Promise<void> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    const kept: Record<string, PendingReview> = {}
    for (const [key, review] of Object.entries(entries)) {
      try {
        if (keep(key)) kept[key] = review
      } catch {
        // A key that is not a spec card's is dropped.
      }
    }
    if (Object.keys(kept).length !== Object.keys(entries).length) await this.write(folder, kept)
  }

  /** Writes one after another, each the state when it was asked for, so the last write is the latest state. */
  private write(folder: string, entries: Record<string, PendingReview>): Promise<void> {
    const snapshot = { ...this.byFolder, [folder]: entries }
    if (!Object.keys(entries).length) delete snapshot[folder]
    this.byFolder = snapshot
    this.saving = this.saving
      .then(() => this.storage.set('reviewWait', snapshot as never))
      .catch((error: unknown) => this.log(`The reviews waiting to start could not be saved: ${message(error)}`))
    return this.saving
  }
}

function parseReviews(stored: unknown): Record<string, Record<string, PendingReview>> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
  const result: Record<string, Record<string, PendingReview>> = {}
  for (const [folder, entries] of Object.entries(stored)) {
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue
    const valid: Record<string, PendingReview> = {}
    for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
      const review = value as Partial<PendingReview> | null
      if (review && Number.isInteger(review.round) && typeof review.reviewer === 'string') {
        valid[key] = {
          round: review.round as number,
          reviewer: review.reviewer,
          ...(typeof review.since === 'string' ? { since: review.since } : {}),
          ...(review.picked && typeof review.picked === 'object' && typeof review.picked.by === 'string' ? { picked: review.picked } : {})
        }
      }
    }
    if (Object.keys(valid).length) result[folder] = valid
  }
  return result
}

/**
 * When a card the board starts by itself became ready, for the worker-slot queue's order (milliseconds), and `held`:
 * the card has waited for a free slot at least once, so its start later says a slot freed up.
 */
export type ReadyEntry = { at: number; held?: boolean }

/**
 * When each card that waits to be started by the board became ready, by team folder and card key, kept across reloads
 * so the queue for worker slots keeps its order (src/worker-slots.ts). An inbox card is stamped at its import, any other
 * card on the first board pass that finds it ready; `stamp` (once a pass) drops the cards that no longer wait, so a card
 * that waits again is ready from a new moment when it is ready again. Two stamps never share a moment, so cards stamped
 * together keep the order they were stamped in.
 */
export class ReadySince {
  private byFolder: Record<string, Record<string, ReadyEntry>> = {}
  private readonly loaded: Promise<void>
  private saving: Promise<void> = Promise.resolve()
  private last = 0

  constructor(
    private readonly storage: Storage,
    private readonly log: (message: string) => void,
    private readonly clock: () => number = Date.now
  ) {
    this.loaded = storage.get('readySince').then(
      (stored) => {
        this.byFolder = parseReady(stored)
      },
      (error: unknown) => log(`When the waiting cards became ready could not be read: ${message(error)}`)
    )
  }

  async entries(folder: string): Promise<Record<string, ReadyEntry>> {
    await this.loaded
    return { ...(this.byFolder[folder] ?? {}) }
  }

  /** A moment after every earlier stamp. */
  private now(): number {
    this.last = Math.max(this.clock(), this.last + 1)
    return this.last
  }

  /** Stamps `key` ready now, unless it has a stamp already. */
  async add(folder: string, key: string): Promise<void> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    if (!entries[key]) await this.write(folder, { ...entries, [key]: { at: this.now() } })
  }

  /**
   * After a board read, once a pass: every key in `waiting` keeps its stamp or gets one now; every other key goes,
   * except one the read does not list (`listed`) whose spec is there (`exists`): an import or an assign made it since.
   */
  async stamp(folder: string, waiting: Iterable<string>, listed: (key: string) => boolean, exists: (key: string) => boolean): Promise<void> {
    await this.loaded
    const keep = new Set(waiting)
    const before = this.byFolder[folder] ?? {}
    const next: Record<string, ReadyEntry> = {}
    for (const [key, entry] of Object.entries(before)) {
      if (keep.has(key) || (!listed(key) && exists(key))) next[key] = entry
    }
    for (const key of keep) next[key] ??= { at: this.now() }
    if (JSON.stringify(next) !== JSON.stringify(before)) await this.write(folder, next)
  }

  /** The card waited for a free slot: true the first time, when the board says so. */
  async hold(folder: string, key: string): Promise<boolean> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    const entry = entries[key] ?? { at: this.now() }
    if (entry.held) return false
    await this.write(folder, { ...entries, [key]: { ...entry, held: true } })
    return true
  }

  /** The card's spec was renamed by an assign or an agent rename: it keeps its place under its new key. */
  async rename(folder: string, from: string, to: string): Promise<void> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    if (from === to || !entries[from]) return
    const { [from]: entry, ...rest } = entries
    await this.write(folder, { ...rest, [to]: entry })
  }

  async delete(folder: string, key: string): Promise<void> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    if (!entries[key]) return
    const { [key]: _gone, ...rest } = entries
    await this.write(folder, rest)
  }

  private write(folder: string, entries: Record<string, ReadyEntry>): Promise<void> {
    const snapshot = { ...this.byFolder, [folder]: entries }
    if (!Object.keys(entries).length) delete snapshot[folder]
    this.byFolder = snapshot
    this.saving = this.saving
      .then(() => this.storage.set('readySince', snapshot as never))
      .catch((error: unknown) => this.log(`When the waiting cards became ready could not be saved: ${message(error)}`))
    return this.saving
  }
}

function parseReady(stored: unknown): Record<string, Record<string, ReadyEntry>> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
  const result: Record<string, Record<string, ReadyEntry>> = {}
  for (const [folder, entries] of Object.entries(stored)) {
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue
    const valid: Record<string, ReadyEntry> = {}
    for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
      const entry = value as Partial<ReadyEntry> | null
      if (entry && typeof entry.at === 'number' && Number.isFinite(entry.at)) valid[key] = { at: entry.at, ...(entry.held === true ? { held: true } : {}) }
    }
    if (Object.keys(valid).length) result[folder] = valid
  }
  return result
}

/** A card Start would start now: not started, and waiting for no unfinished task (removed ones, which never finish, aside). */
export const startable = (item: BoardItem) => Boolean(item.specFile) && !item.taskId && item.column === 'Backlog' && (item.state === 'not-started' || waitsOnlyForRemoved(item))

/**
 * A card the person queued for a worker slot (Start next…, `orchestra-board start --next`): the worker they chose for a
 * card with no assignee; null for a card with one, so an assign made while it waits decides who starts it. `how`: the
 * suggestion's pick when the worker they kept was the row's suggestion, kept in the card's history when it starts.
 */
export type QueuedStart = { agent: string | null; how?: PickHow }

/**
 * The cards the person queued, by team folder and card key, kept across reloads: ticking a card beyond the free worker
 * slots is the person's Start, given ahead, so the board starts it by itself when its turn comes, a `**Start:** manual`
 * card too, whose spec is never edited for it. When it became ready (its place in line) is ReadySince's. A card leaves
 * the queue when it starts, closes, is removed, waits for an unfinished task again (settle), or is taken out.
 */
export class StartQueue {
  private byFolder: Record<string, Record<string, QueuedStart>> = {}
  private readonly loaded: Promise<void>
  private saving: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: Storage,
    private readonly log: (message: string) => void
  ) {
    this.loaded = storage.get('startQueue').then(
      (stored) => {
        this.byFolder = parseQueued(stored)
      },
      (error: unknown) => log(`The cards you queued for a worker slot could not be read: ${message(error)}`)
    )
  }

  async entries(folder: string): Promise<Record<string, QueuedStart>> {
    await this.loaded
    return { ...(this.byFolder[folder] ?? {}) }
  }

  async add(folder: string, key: string, entry: QueuedStart): Promise<void> {
    await this.loaded
    await this.write(folder, { ...(this.byFolder[folder] ?? {}), [key]: entry })
  }

  async delete(folder: string, ...keys: string[]): Promise<boolean> {
    await this.loaded
    const entries = { ...(this.byFolder[folder] ?? {}) }
    const found = keys.filter((key) => entries[key])
    if (!found.length) return false
    for (const key of found) delete entries[key]
    await this.write(folder, entries)
    return true
  }

  /** The card's spec was renamed by an assign or an agent rename: it keeps its entry under its new key. */
  async rename(folder: string, from: string, to: string): Promise<void> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    if (from === to || !entries[from]) return
    const { [from]: entry, ...rest } = entries
    await this.write(folder, { ...rest, [to]: entry })
  }

  /** A queued choice follows the worker to its new ID, even when the card's spec stays unassigned. */
  async renameAgent(folder: string, from: readonly string[], to: string): Promise<void> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    const moved = Object.entries(entries).filter(([, entry]) => entry.agent !== null && from.includes(entry.agent))
    if (!moved.length) return
    const updated = { ...entries }
    for (const [key, entry] of moved) updated[key] = { ...entry, agent: to }
    await this.write(folder, updated)
  }

  /**
   * After a board read (`listed`): a card leaves once the read shows Start would not start it now (it started, closed
   * or waits for an unfinished task), or its spec is gone. One the read does not list may be newer than it (an assign
   * renamed it since), so it stays while its spec is there.
   */
  async settle(folder: string, listed: ReadonlyMap<string, BoardItem>): Promise<void> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    const kept = Object.fromEntries(
      Object.entries(entries).filter(([key]) => {
        const item = listed.get(key)
        return item ? startable(item) : existsSync(specPathOf(folder, key).file)
      })
    )
    if (Object.keys(kept).length !== Object.keys(entries).length) await this.write(folder, kept)
  }

  private write(folder: string, entries: Record<string, QueuedStart>): Promise<void> {
    const snapshot = { ...this.byFolder, [folder]: entries }
    if (!Object.keys(entries).length) delete snapshot[folder]
    this.byFolder = snapshot
    this.saving = this.saving
      .then(() => this.storage.set('startQueue', snapshot as never))
      .catch((error: unknown) => this.log(`The cards you queued for a worker slot could not be saved: ${message(error)}`))
    return this.saving
  }
}

/** A pick the queue kept, or undefined when the stored value is not one the board writes. */
function parsePickHow(value: unknown): PickHow | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const how = value as Record<string, unknown>
  if (how.by === 'person' || how.by === 'assignee') return { by: how.by }
  if (how.by === 'line') return how.line === 'Assignee' || how.line === 'Reviewer' ? { by: 'line', line: how.line } : undefined
  if (how.by === 'jev' && typeof how.probability === 'number' && Number.isFinite(how.probability) && typeof how.anyFits === 'number' && Number.isFinite(how.anyFits)) {
    return { by: 'jev', probability: how.probability, anyFits: how.anyFits }
  }
  if (how.by === 'fallback' && typeof how.why === 'string' && how.why) return { by: 'fallback', why: how.why }
  return undefined
}

function parseQueued(stored: unknown): Record<string, Record<string, QueuedStart>> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
  const result: Record<string, Record<string, QueuedStart>> = {}
  for (const [folder, entries] of Object.entries(stored)) {
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue
    const valid: Record<string, QueuedStart> = {}
    for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const agent = (value as Partial<QueuedStart>).agent
      if (agent === null || (typeof agent === 'string' && agent)) {
        const how = parsePickHow((value as Partial<QueuedStart>).how)
        valid[key] = how ? { agent, how } : { agent }
      }
    }
    if (Object.keys(valid).length) result[folder] = valid
  }
  return result
}
