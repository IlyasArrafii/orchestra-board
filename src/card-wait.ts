// Cards the board acts on by itself later, by team folder and card key: a start that waits for the team's checkout
// to be clean (CheckoutWait), and an inbox card that waits for the team's picker to choose its worker (PickWait).
// They live in the plugin's storage, not the team folder (a write there reloads a dev plugin loaded from it), so a
// reload or an Orca restart in between does not lose them.

import { existsSync } from 'node:fs'
import type { BoardItem } from './protocol'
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
export const awaitingWorker = (item: BoardItem) => awaitingPick(item) || unstarted(item)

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

  /** The card's spec was renamed (an assign): it keeps waiting under its new key. */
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
