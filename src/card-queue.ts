// One lock per card for every action that changes it (start, assign, priority, review, a verdict, the picker's
// choice for an inbox task). Jobs on one card run one after another in the order they came; jobs on different
// cards run side by side. A job that renames the card's spec (an assign) moves the lock with it, so a job queued
// under the old name or the new one waits for it and then works on the card's current name.

export type CardLock = {
  /** The card's key now (spec:<name>), after any rename an earlier job on it made. */
  readonly key: string
  /** Every key the card had while it was locked: run records carry the name the spec had when it started. */
  readonly names: readonly string[]
  /** True when another job on this card came first, so what the caller read before queueing may be stale. */
  readonly waited: boolean
  /** Records that this job renamed the card's spec to `next`. */
  renamed(next: string): void
}

type Card = { key: string; names: string[]; tail: Promise<void>; labels: string[] }

export class CardQueue {
  private readonly cards = new Map<string, Card>()

  /** True while a job with this label is queued or running on the card (by any of its names). */
  busy(key: string, label: string): boolean {
    return this.cards.get(key)?.labels.includes(label) ?? false
  }

  /** Runs `job` once every earlier job on the card has settled; its result or error is the caller's. */
  run<T>(key: string, label: string, job: (lock: CardLock) => Promise<T>): Promise<T> {
    let card = this.cards.get(key)
    if (!card) {
      card = { key, names: [key], tail: Promise.resolve(), labels: [] }
      this.cards.set(key, card)
    }
    const owner = card
    const waited = owner.labels.length > 0
    owner.labels.push(label)
    const lock: CardLock = {
      get key() {
        return owner.key
      },
      get names() {
        return [...owner.names]
      },
      waited,
      renamed: (next) => {
        if (next === owner.key) return
        owner.key = next
        if (!owner.names.includes(next)) owner.names.push(next)
        this.cards.set(next, owner)
      }
    }
    const result = owner.tail.then(() => job(lock))
    owner.tail = result.then(
      () => this.settle(owner, label),
      () => this.settle(owner, label)
    )
    return result
  }

  /** Drops the job's label; an idle card forgets its names, so a later card may reuse a freed spec name. */
  private settle(card: Card, label: string): void {
    card.labels.splice(card.labels.indexOf(label), 1)
    if (card.labels.length) return
    for (const name of card.names) {
      if (this.cards.get(name) === card) this.cards.delete(name)
    }
  }
}
