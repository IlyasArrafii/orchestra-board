// One lock per card for every action that changes it (start, assign, priority, review, a verdict, the picker's
// choice for an inbox task). Jobs on one card run one after another in the order they came; jobs on different
// cards run side by side. A job that renames the card's spec (an assign) moves the lock with it, so a job queued
// under the old name or the new one waits for it and then works on the card's current name. A person's request
// also follows renames while it is still reading before it queues, even if the renaming job has settled.

export type CardLock = {
  /** The card's key now (spec:<name>), after any rename an earlier job on it made. */
  readonly key: string
  /** Every key the card had while it was locked: run records carry the name the spec had when it started. */
  readonly names: readonly string[]
  /** True when another job on this card came first, so what the caller read before queueing may be stale. */
  readonly waited: boolean
  /** Records that this job renamed the card's spec to `next`. */
  renamed(next: string): void
  /**
   * Changes the label `busy` sees for this job. An automatic job takes its own label while it decides, and
   * `start` only once it is about to start the card, so a person's Start is not refused for a start that may
   * never happen.
   */
  relabel(label: string): void
}

export type CardRequest = { readonly key: string }

type Job = { label: string; renamedFrom?: Set<string> }
type Card = { key: string; names: string[]; tail: Promise<void>; jobs: Job[] }

export class CardQueue {
  private readonly cards = new Map<string, Card>()
  private readonly requests = new Set<{ key: string }>()
  // A read may still hold a card after its last job settled and its lock was dropped.
  private readonly lastSettled = new Map<string, number>()
  private settleCount = 0

  get settles(): number {
    return this.settleCount
  }

  settledAfter(key: string, stamp: number): boolean {
    return (this.lastSettled.get(key) ?? 0) > stamp
  }

  /** True while a job with this label is queued or running on the card (by any of its names). */
  busy(key: string, label: string): boolean {
    return this.cards.get(key)?.jobs.some((job) => job.label === label) ?? false
  }

  /** True while any job is queued or running on a card whose current key passes `match`. */
  busyWhere(match: (key: string) => boolean): boolean {
    return [...new Set(this.cards.values())].some((card) => card.jobs.length > 0 && match(card.key))
  }

  /** Track a person's key until the request queues or exits. Only an active rename redirects a new request. */
  async request<T>(key: string, run: (request: CardRequest) => Promise<T>): Promise<T> {
    const tracked = this.reserve(key)
    try {
      return await run(tracked.request)
    } finally {
      tracked.end()
    }
  }

  /**
   * Tracks a person's key from the request's arrival until `end`, before its first board read. A job that renames the
   * card moves the request to the new key, so the caller reads and locks the card by `request.key`.
   */
  reserve(key: string): { readonly request: CardRequest; end(): void } {
    const card = this.cards.get(key)
    const renaming = card?.jobs.some((job) => job.renamedFrom?.has(key))
    const request = { key: card && renaming ? card.key : key }
    this.requests.add(request)
    return {
      request,
      end: () => {
        this.requests.delete(request)
      }
    }
  }

  /** Runs `job` once every earlier job on the card has settled; its result or error is the caller's. */
  run<T>(target: string | CardRequest, label: string, job: (lock: CardLock) => Promise<T>): Promise<T> {
    const key = typeof target === 'string' ? target : target.key
    if (typeof target !== 'string') this.requests.delete(target)
    let card = this.cards.get(key)
    // A request that still targets a freed name can belong to a new card while old jobs drain.
    if (typeof target !== 'string' && card?.key !== key) card = undefined
    if (!card) {
      card = { key, names: [key], tail: Promise.resolve(), jobs: [] }
      this.cards.set(key, card)
    }
    const owner = card
    const waited = owner.jobs.length > 0
    const entry: Job = { label }
    owner.jobs.push(entry)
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
        const before = owner.key
        const renamedFrom = (entry.renamedFrom ??= new Set())
        renamedFrom.add(before)
        for (const request of this.requests) {
          if (request.key === before) request.key = next
        }
        owner.key = next
        if (!owner.names.includes(next)) owner.names.push(next)
        this.cards.set(next, owner)
      },
      relabel: (next) => {
        entry.label = next
      }
    }
    const result = owner.tail.then(() => job(lock))
    owner.tail = result.then(
      () => this.settle(owner, entry),
      () => this.settle(owner, entry)
    )
    return result
  }

  /** Drops the job; an idle card forgets its names, so a later card may reuse a freed spec name. */
  private settle(card: Card, entry: Job): void {
    const stamp = ++this.settleCount
    for (const name of card.names) this.lastSettled.set(name, stamp)
    card.jobs.splice(card.jobs.indexOf(entry), 1)
    if (card.jobs.length) return
    for (const name of card.names) {
      if (this.cards.get(name) === card) this.cards.delete(name)
    }
  }
}
