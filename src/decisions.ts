// Jev decisions per card: a cache keyed by the exact request, and a one-at-a-time queue.
// A decision counts only while its request is unchanged: editing the brief, an agent, a prompt or the
// model makes it stale, and the card is asked again. Dependencies are injected so tests can fake them.
import type { Agent, BoardItem, Decision, JevPick, JevStatus } from './protocol'
import { askJev, buildConsultRequest, buildRequest, JevError, listModels, parseConsultPick, parseDecision, requestHash, type ConsultInput, type JevRequest } from './jev'

type Storage = { get(key: string): Promise<unknown>; set(key: string, value: never): Promise<void> }
type FetchLike = Parameters<typeof askJev>[0]

export type DecisionDeps = {
  token(): Promise<string | null>
  model(): Promise<string>
  auto(): Promise<boolean>
  protection(): Promise<JevStatus['protection']>
  storage: Storage
  fetch: FetchLike
  log(message: string): void
  /** A decision was added or replaced. */
  changed(): void
  status(status: JevStatus): void
  /** The most the saved cache may take, in bytes; tests set a small one. */
  budgetBytes?: number
}

type Cached = { hash: string; decision: Decision }
const CACHE_KEY = 'decisions'
const RETRY_AFTER_MS = 10 * 60_000
const PAUSE_MS = 250
const COLUMN_ORDER = ['Backlog', 'In Progress', 'Under Review', 'Done']
/** Orca refuses a stored value over 262,144 bytes; the cache keeps well under it. */
const CACHE_BUDGET_BYTES = 200_000

const byteLength = (text: string): number => new TextEncoder().encode(text).length

export class DecisionEngine {
  private cache: Record<string, Cached> = {}
  private failures: Record<string, { hash: string; at: number }> = {}
  private items = new Map<string, BoardItem>()
  private agents: Agent[] = []
  private prompts: Record<string, string> = {}
  private modelName = 'jev-latest'
  private queue: string[] = []
  private running = false
  /** The card the queue is asking Jev about now. */
  private assessing: string | null = null
  private lastError: string | null = null
  private lastAssessedAt: number | null = null
  private stopped = false
  /** Why the cache could not be saved last time; null once a save succeeds. */
  private saveError: string | null = null
  /** The save errors already logged, so a failing save logs its reason once. */
  private readonly loggedSaveErrors = new Set<string>()
  /** A save already logged that it left the oldest decisions out; reset once a save fits whole. */
  private trimLogged = false

  constructor(private readonly deps: DecisionDeps) {}

  async init(): Promise<void> {
    const stored = await this.deps.storage.get(CACHE_KEY)
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) this.cache = stored as Record<string, Cached>
    this.modelName = await this.deps.model()
  }

  stop(): void {
    this.stopped = true
    this.queue = []
  }

  async setContext(items: BoardItem[], agents: Agent[], prompts: Record<string, string>): Promise<void> {
    this.items = new Map(items.map((item) => [item.key, item]))
    this.agents = agents
    this.prompts = prompts
    this.modelName = await this.deps.model()
    // A cache read too large at init is written back pruned here, so a stuck cache recovers by itself.
    if (this.prune() || this.overBudget()) {
      await this.save()
      void this.publishStatus()
    }
  }

  /**
   * Drop the decisions and failures of cards that cannot use them any more: cards gone from the board (removed,
   * renamed, or never cards of their own, such as reviews and consults) and Done cards. An empty board drops
   * nothing, so a board that reads as empty for a moment (no team folder yet) does not wipe the cache.
   */
  private prune(): boolean {
    if (!this.items.size) return false
    let dropped = false
    for (const key of Object.keys(this.cache))
      if (!this.isOpen(key)) {
        delete this.cache[key]
        dropped = true
      }
    for (const key of Object.keys(this.failures)) if (!this.isOpen(key)) delete this.failures[key]
    return dropped
  }

  /** A card on the board that is not Done: the only cards Jev is asked about, since only they can use a decision. */
  private isOpen(key: string): boolean {
    const item = this.items.get(key)
    return Boolean(item && item.column !== 'Done')
  }

  private budget(): number {
    return this.deps.budgetBytes ?? CACHE_BUDGET_BYTES
  }

  private overBudget(): boolean {
    return byteLength(JSON.stringify(this.cache)) > this.budget()
  }

  /**
   * The cache as it is saved: every decision while it fits the budget, else the newest ones that fit. The ones left
   * out stay in memory for this run, so they are not asked again until the worker restarts.
   */
  private savedCache(): { value: Record<string, Cached>; dropped: number } {
    let size = byteLength(JSON.stringify(this.cache))
    if (size <= this.budget()) return { value: this.cache, dropped: 0 }
    const value = { ...this.cache }
    const oldestFirst = Object.entries(value).sort(([, a], [, b]) => (a.decision.assessedAt ?? 0) - (b.decision.assessedAt ?? 0))
    let dropped = 0
    for (const [key, entry] of oldestFirst) {
      if (size <= this.budget()) break
      // The entry's share of the JSON: `"key":{...}` and its comma.
      size -= byteLength(JSON.stringify(key)) + byteLength(JSON.stringify(entry)) + 2
      delete value[key]
      dropped++
    }
    return { value, dropped }
  }

  /** Write the cache. A failure is the cache's, not Jev's: the decisions stay in memory and the error is reported apart. */
  private async save(): Promise<void> {
    this.prune()
    const { value, dropped } = this.savedCache()
    if (dropped && !this.trimLogged) {
      this.deps.log(`Jev's decision cache is over its ${this.budget()} bytes: the ${dropped} oldest decisions were left out of the save.`)
      this.trimLogged = true
    } else if (!dropped) this.trimLogged = false
    try {
      await this.deps.storage.set(CACHE_KEY, value as never)
      this.saveError = null
      // A reason that comes back after a good save is news again.
      this.loggedSaveErrors.clear()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.saveError = `Jev's decisions could not be saved: ${reason}`
      if (!this.loggedSaveErrors.has(reason)) {
        this.loggedSaveErrors.add(reason)
        this.deps.log(this.saveError)
      }
    }
  }

  private request(key: string): JevRequest | null {
    const item = this.items.get(key)
    return item ? buildRequest(item, this.agents, this.prompts, this.modelName) : null
  }

  /** Decisions whose request still matches the card as it is now. */
  current(): Record<string, Decision> {
    const out: Record<string, Decision> = {}
    for (const key of this.items.keys()) {
      const cached = this.cache[key]
      const request = cached ? this.request(key) : null
      if (cached && request && cached.hash === requestHash(request)) out[key] = cached.decision
    }
    return out
  }

  async status(): Promise<JevStatus> {
    const token = await this.deps.token()
    return {
      configured: Boolean(token),
      last4: token ? token.slice(-4) : null,
      protection: await this.deps.protection(),
      auto: await this.deps.auto(),
      model: this.modelName,
      pending: this.queue.length + (this.running ? 1 : 0),
      lastError: this.lastError,
      saveError: this.saveError,
      // From the stored cache too, so a worker restart does not read as "nothing assessed yet".
      lastAssessedAt: Math.max(this.lastAssessedAt ?? 0, ...Object.values(this.cache).map((entry) => entry.decision.assessedAt ?? 0)) || null
    }
  }

  private async publishStatus(): Promise<void> {
    this.deps.status(await this.status())
  }

  /** Queue cards with no current decision (or every card), Backlog first. */
  async enqueue(all = false, automatic = true): Promise<void> {
    if (this.stopped || !(await this.deps.token())) return
    if (automatic && !(await this.deps.auto())) return
    const now = Date.now()
    const keys = [...this.items.values()]
      .filter((item) => item.column !== 'Done')
      .sort((a, b) => COLUMN_ORDER.indexOf(a.column) - COLUMN_ORDER.indexOf(b.column))
      .map((item) => item.key)
    for (const key of keys) {
      const request = this.request(key)
      if (!request || this.queue.includes(key)) continue
      const hash = requestHash(request)
      if (!all && this.cache[key]?.hash === hash) continue
      const failure = this.failures[key]
      if (automatic && failure && failure.hash === hash && now - failure.at < RETRY_AFTER_MS) continue
      this.queue.push(key)
    }
    void this.publishStatus()
    void this.drain()
  }

  /**
   * Queue these cards when they have no current decision, also with automatic assessment off: the board waits on
   * them (an inbox card that needs the picker's choice). A card Jev failed on lately waits as in `enqueue`.
   */
  async enqueueKeys(keys: string[]): Promise<void> {
    if (this.stopped || !(await this.deps.token())) return
    const now = Date.now()
    let added = false
    for (const key of keys) {
      const request = this.request(key)
      if (!request || !this.isOpen(key) || this.queue.includes(key) || this.assessing === key) continue
      const hash = requestHash(request)
      const failure = this.failures[key]
      if (this.cache[key]?.hash === hash || (failure && failure.hash === hash && now - failure.at < RETRY_AFTER_MS)) continue
      this.queue.push(key)
      added = true
    }
    if (!added) return
    void this.publishStatus()
    void this.drain()
  }

  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.queue.length && !this.stopped) {
        const key = this.queue.shift() as string
        this.assessing = key
        const result = await this.assess(key).finally(() => {
          this.assessing = null
        })
        if (result.error && result.fatal) {
          this.queue = []
          break
        }
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
      }
    } finally {
      this.running = false
      void this.publishStatus()
    }
  }

  /** The current decision for a card, asking Jev now when there is none. `signal` ends the wait for Jev. */
  async decide(key: string, signal?: AbortSignal): Promise<{ decision: Decision | null; error: string | null }> {
    const current = this.current()[key]
    if (current) return { decision: current, error: null }
    const { decision, error } = await this.assess(key, signal)
    return { decision, error }
  }

  /** Ask Jev about one card now. `fatal` errors (a bad token) stop the queue. */
  async assess(key: string, signal?: AbortSignal): Promise<{ decision: Decision | null; error: string | null; fatal?: boolean }> {
    const token = await this.deps.token()
    if (!token) return { decision: null, error: 'No TypeSafe API token. Add one in Settings → Jev.' }
    if (this.items.get(key)?.column === 'Done') return { decision: null, error: "The card is Done: Jev's decisions are kept only for open cards." }
    const request = this.request(key)
    if (!request) return { decision: null, error: 'Nothing to judge: the card has no brief, or the team has no active worker agent.' }
    const hash = requestHash(request)
    let decision: Decision
    try {
      decision = parseDecision(await askJev(this.deps.fetch, token, request, signal), request)
    } catch (error) {
      const message = signal?.aborted ? 'TypeSafe did not answer in time.' : error instanceof Error ? error.message : String(error)
      this.failures[key] = { hash, at: Date.now() }
      this.lastError = message
      this.deps.log(`Jev failed for ${key}: ${message}`)
      void this.publishStatus()
      return { decision: null, error: message, fatal: error instanceof JevError && (error.status === 401 || error.status === 403) }
    }
    this.cache[key] = { hash, decision }
    delete this.failures[key]
    this.lastError = null
    this.lastAssessedAt = decision.assessedAt
    await this.save()
    this.deps.changed()
    void this.publishStatus()
    return { decision, error: null }
  }

  /**
   * Jev's pick of the teammate who answers a worker's consult, asked now and never cached: each consult is its own
   * question. Null with the reason when there is no token, no candidate, or Jev failed; the board then falls back.
   */
  async pickConsultant(input: ConsultInput, signal?: AbortSignal): Promise<{ pick: JevPick | null; error: string | null }> {
    const token = await this.deps.token()
    if (!token) return { pick: null, error: 'No TypeSafe API token.' }
    const request = buildConsultRequest(input, this.prompts, this.modelName)
    if (!request) return { pick: null, error: 'No teammate to choose from.' }
    try {
      return { pick: parseConsultPick(await askJev(this.deps.fetch, token, request, signal), request), error: null }
    } catch (error) {
      const message = signal?.aborted ? 'TypeSafe did not answer in time.' : error instanceof Error ? error.message : String(error)
      this.deps.log(`Jev did not pick a consultant: ${message}`)
      return { pick: null, error: message }
    }
  }

  async test(): Promise<{ ok: boolean; message: string }> {
    const token = await this.deps.token()
    if (!token) return { ok: false, message: 'No token saved yet.' }
    try {
      const models = await listModels(this.deps.fetch, token)
      this.lastError = null
      void this.publishStatus()
      return { ok: true, message: models.length ? `Connected. Models: ${models.join(', ')}` : 'Connected.' }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }
}
