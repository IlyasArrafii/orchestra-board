// Cards whose automatic start waits for the team's checkout to be clean, by team folder and card key. They live in
// the plugin's storage, not the team folder (a write there reloads a dev plugin loaded from it), so a reload or an
// Orca restart between the refusal and the commit still starts them.

import { existsSync } from 'node:fs'
import type { BoardItem } from './protocol'
import { specPathOf } from './task-actions'

type Storage = { get(key: string): Promise<unknown>; set(key: string, value: never): Promise<void> }

const STORAGE_KEY = 'checkoutWait'

/** A task card no worker started yet. */
export const unstarted = (item: BoardItem) => item.state === 'not-started' && Boolean(item.specFile) && !item.taskId

export class CheckoutWait {
  private byFolder: Record<string, string[]> = {}
  private readonly loaded: Promise<void>
  private saving: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: Storage,
    private readonly log: (message: string) => void
  ) {
    this.loaded = storage.get(STORAGE_KEY).then(
      (stored) => {
        this.byFolder = parse(stored)
      },
      (error: unknown) => log(`The cards waiting for a clean checkout could not be read: ${message(error)}`)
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
   * After a board read (`listed`): a card stops waiting once it started or its spec is gone. One the read does not
   * list may be newer than it (an assign renamed it since), so it waits on while its spec is there.
   */
  async settle(folder: string, listed: ReadonlyMap<string, BoardItem>): Promise<void> {
    await this.prune(folder, (key) => {
      const item = listed.get(key)
      return item ? unstarted(item) : existsSync(specPathOf(folder, key).file)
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
      .then(() => this.storage.set(STORAGE_KEY, snapshot as never))
      .catch((error: unknown) => this.log(`The cards waiting for a clean checkout could not be saved: ${message(error)}`))
    return this.saving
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
