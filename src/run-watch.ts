// The board reads its Run's mail as it arrives: one `orca orchestration check --wait` at a time on the board's Run
// and terminal (RunWatcher). Taking the mail first leaves Orca nothing to type into a terminal as "You have N
// orchestration messages". Also here: whether a worker's terminal is gone (dispatchHealth), and the marks the board
// keeps on cards whose worker needs the person (AttentionStore). Node only.
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import type { BoardItem, ItemAttention, WatchStatus } from './protocol'
import { countsAsFailed } from './shared/model'
import { orcaCandidates, type BoardHome, type InboxMessage, type OrcaCall } from './task-actions'

export type WatchTiming = {
  /** How long one `check --wait` waits for mail (its --timeout-ms). An empty answer starts the next one at once. */
  waitMs: number
  /** Orca writes a keepalive line to stderr every 15 s; a check silent this long is killed and started again. */
  keepaliveMs: number
  /** The first back-off after a failed check; it doubles with each failure in a row, up to `maxBackoffMs`. */
  backoffMs: number
  maxBackoffMs: number
  /** How often the watcher looks again for the board's Run while it has none. */
  idleMs: number
  /** How often the board checks its In Progress workers for a terminal that is gone (see dispatchHealth). */
  deadCheckMs: number
  /**
   * How often, while a check waits, the watch asks Orca whether that check's terminal is still open. It also asks
   * before each check. A check bound to a closed tab still gets keepalives, so it would otherwise wait it out.
   */
  probeMs: number
}

const DEFAULT_TIMING: WatchTiming = { waitMs: 10 * 60_000, keepaliveMs: 60_000, backoffMs: 2_000, maxBackoffMs: 60_000, idleMs: 30_000, deadCheckMs: 3 * 60_000, probeMs: 30_000 }

/** The watcher's timing; tests shorten it with setWatchTiming. */
export const watchTiming: WatchTiming = { ...DEFAULT_TIMING }

/** Tests shorten the watcher's waits; null goes back to the defaults. */
export function setWatchTiming(timing: Partial<WatchTiming> | null): void {
  Object.assign(watchTiming, DEFAULT_TIMING, timing ?? {})
}

/** Starts one `orca <args> --json` process for the watcher. */
export type WaitSpawner = (args: string[], env: NodeJS.ProcessEnv) => ChildProcess
let standIn: WaitSpawner | null = null

/** Tests run a stand-in orca process; null goes back to the real CLI. */
export function setWaitSpawner(spawner: WaitSpawner | null): void {
  standIn = spawner
}

/** The orca CLI as runOrca calls it: next to the app, from a neutral folder, without ELECTRON_RUN_AS_NODE. */
function spawnOrca(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  if (standIn) return standIn(args, env)
  const childEnv = { ...env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  return spawn(orcaCandidates()[0], [...args, '--json'], { env: childEnv, cwd: tmpdir(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * Ends the process and what it started. On Windows orca.exe runs the CLI in a child Orca.exe, which a plain kill
 * leaves running: that child would still take the next message, and its answer would go nowhere.
 */
export function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    killer.on('error', () => child.kill())
    killer.on('exit', (code) => {
      if (code !== 0) child.kill()
    })
    return
  }
  child.kill()
}

/**
 * The `check --wait` arguments for the board's Run, read as its coordinator terminal. `requestId` is the check's own
 * request ID (a UUID): Orca keeps the batch it hands a check under it, so the same ID again replays that batch.
 */
export function checkWaitArgs(home: BoardHome, waitMs: number, requestId: string): string[] {
  return ['orchestration', 'check', '--wait', '--run', home.runId, '--terminal', home.terminal, '--timeout-ms', String(waitMs), '--retry-request', requestId]
}

/** The messages of a `check` answer on stdout, or the error it reports. */
export function parseCheckOutput(stdout: string, stderr: string, code: number | null): InboxMessage[] {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (const line of lines.reverse()) {
    let parsed: { ok?: boolean; result?: { messages?: unknown }; error?: { code?: unknown; message?: string } }
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (parsed.ok) {
      const messages = parsed.result?.messages
      return Array.isArray(messages) ? messages.filter((entry): entry is InboxMessage => typeof entry?.id === 'string' && typeof entry?.type === 'string') : []
    }
    const failure = new Error(parsed.error?.message || `orca check failed (exit ${code})`)
    throw typeof parsed.error?.code === 'string' ? Object.assign(failure, { code: parsed.error.code }) : failure
  }
  const lastLine = stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.includes('_keepalive')).pop()
  throw new Error(lastLine || `orca check exited ${code} without an answer`)
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** `orca terminal show`, concise: the parts that say whether the terminal's tab is still open. */
type TerminalShow = { terminal?: { connected?: unknown; orphaned?: unknown; exitCause?: unknown } }

/** How long one `terminal show` of the watch may take; a slower one proves nothing. */
const PROBE_TIMEOUT_MS = 10_000

/**
 * Why Orca says the terminal is closed, or null while it is open: not connected, orphaned or with an exit cause (Orca
 * keeps a closed tab's record that way), or a handle it no longer knows. Any other error is thrown: an Orca that
 * cannot be asked proves nothing.
 */
export async function terminalClosed(orca: OrcaCall, terminal: string): Promise<string | null> {
  let shown: TerminalShow
  try {
    shown = ((await orca(['terminal', 'show', '--terminal', terminal], PROBE_TIMEOUT_MS)) ?? {}) as TerminalShow
  } catch (error) {
    const code = (error as { code?: unknown }).code
    // Orca's answer for a handle it no longer knows.
    if (code === 'terminal_handle_stale') return 'unknown handle'
    throw error
  }
  const row = shown.terminal ?? {}
  if (row.connected === false) return 'not connected'
  if (row.orphaned === true) return 'orphaned'
  return row.exitCause ? `exit cause ${String(row.exitCause)}` : null
}

export type RunWatcherDeps = {
  /**
   * The board's Run and terminal; null while the board has none. `recover` is true after a failed check: the
   * terminal may have a new handle (Orca restarted), so the board finds or opens its terminal again.
   */
  home: (recover: boolean) => Promise<BoardHome | null>
  /** One batch of mail. The watcher does not wait for it: the next check starts at once. */
  onMessages: (messages: InboxMessage[], home: BoardHome) => void
  log: (message: string) => void
  status: (status: WatchStatus) => void
  env: () => NodeJS.ProcessEnv
  /** Why the terminal is closed, null while open (see terminalClosed); a throw proves nothing, so the watch stays as it is. */
  terminalClosed: (terminal: string) => Promise<string | null>
  /**
   * Keeps the check the board killed (see KilledCheck) across a deactivate, so the next activation replays it;
   * null clears it. Without it the watcher keeps it in memory only.
   */
  killed?: { load: () => Promise<KilledCheck | null>; save: (check: KilledCheck | null) => void }
}

/** A check the board killed: its request ID and the Run and terminal it waited on (a replay must ask the same). */
export type KilledCheck = { requestId: string; home: BoardHome }

/** A stored KilledCheck, or null when it is not one. */
export function readKilledCheck(value: unknown): KilledCheck | null {
  const check = value as Partial<KilledCheck> | null
  const home = check?.home as Partial<BoardHome> | undefined
  if (typeof check?.requestId !== 'string' || typeof home?.runId !== 'string' || typeof home?.terminal !== 'string') return null
  return { requestId: check.requestId, home: { runId: home.runId, terminal: home.terminal } }
}

/**
 * The silence timer's own kill. A class, so `replay` tells its own timer from an Orca error that carries the same
 * message text (such a replay logs nothing).
 */
class NoKeepaliveError extends Error {
  constructor(readonly seconds: number) {
    super(`orca sent no keepalive for ${seconds} s, so the check was started again`)
  }
}

/**
 * One `check --wait` process at a time on the board's Run, for as long as the plugin is enabled: started again at
 * once after each answer (mail or none), and after a failure with a back-off that doubles up to a minute. A check
 * that stops sending keepalives is killed and started again, so a hung call never stops the watching.
 */
export class RunWatcher {
  private stopped = true
  private child: ChildProcess | null = null
  private wakeUp: (() => void) | null = null
  private probe: ReturnType<typeof setInterval> | null = null
  private current: BoardHome | null = null
  /** Set when the board's home changed under a running check: that check ends without counting as a failure. */
  private moved = false
  /** The running check: its request ID and home. */
  private request: KilledCheck | null = null
  /**
   * A check the board killed. The next check asks for that request again (--retry-request) because Orca may
   * have handed it a batch and marked the mail handled. A running watcher that gets the killed check's answer
   * handles that batch itself and clears the stored check, so that request is not asked again. The stop's save
   * is the watcher's last. The stored check belongs to the next activation from then on, even if the stopped
   * check answers.
   */
  private killed: KilledCheck | null = null
  /**
   * The request whose no-keepalive line the replay logged last. One field, never cleared: a request ID never comes
   * back (each check takes a fresh random one, and a replay asks only the stored one) and the board makes one
   * watcher per activation, so resetting it in start() or keeping a set would add nothing.
   */
  private loggedReplayRequest: string | null = null
  /** A check the watch killed because Orca said its terminal was closed (and why): the next check moves. */
  private closed: { terminal: string; reason: string } | null = null
  /**
   * A terminal Orca showed closed that the board's home setup kept anyway (Orca lists it live), with the reason it
   * was shown closed: the same answer again keeps it, or the board would set its home up again every probe interval.
   * Another reason (it disconnects later) counts as closed, and an answer that it is open forgets the keep.
   */
  private kept: { terminal: string; reason: string } | null = null
  private state: WatchStatus = { state: 'stopped', runId: null, lastMessageAt: null, lastError: null, lastErrorAt: null, lastReopenAt: null }

  constructor(private readonly deps: RunWatcherDeps) {}

  get status(): WatchStatus {
    return { ...this.state }
  }

  /** True while a check process runs (tests make sure none is left after stop). */
  get running(): boolean {
    return this.child !== null
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    void this.loop()
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    if (this.probe) {
      clearInterval(this.probe)
      this.probe = null
    }
    this.kill(true)
    this.wakeUp?.()
    this.update({ state: 'stopped' })
  }

  /** The board moved its Run to another terminal (or made one): the running check ends and the next uses it. */
  homeChanged(home: BoardHome): void {
    if (this.current && this.current.runId === home.runId && this.current.terminal === home.terminal) return
    this.restart()
  }

  /** Ends the running check (the team folder changed, so the board's Run may too); the next one reads the home again. */
  restart(): void {
    if (this.stopped) return
    if (this.child) {
      this.moved = true
      this.kill()
    }
    this.wakeUp?.()
  }

  private update(change: Partial<WatchStatus>): void {
    const next = { ...this.state, ...change }
    if (JSON.stringify(next) === JSON.stringify(this.state)) return
    this.state = next
    this.deps.status(this.status)
  }

  private kill(stopping = false): void {
    if (!this.child) return
    // After the stop's save, the stored check belongs to the next activation.
    if (this.request && (stopping || !this.stopped)) this.remember(this.request)
    killTree(this.child)
  }

  private remember(check: KilledCheck | null): void {
    this.killed = check
    this.deps.killed?.save(check)
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        if (this.wakeUp === done) this.wakeUp = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.wakeUp = done
    })
  }

  private async loop(): Promise<void> {
    let backoff = 0
    let logged = ''
    if (!this.killed && this.deps.killed) this.killed = await this.deps.killed.load().catch(() => null)
    while (!this.stopped) {
      try {
        if (this.killed) {
          await this.replay(this.killed)
          continue
        }
        const saved = await this.deps.home(backoff > 0)
        if (this.stopped) break
        const home = saved && (await this.liveHome(saved))
        if (this.stopped) break
        if (!home) {
          this.current = null
          this.update({ state: 'idle', runId: null })
          await this.sleep(watchTiming.idleMs)
          continue
        }
        this.current = home
        this.moved = false
        // After a failure the status says so until this check proves it waits (a keepalive) or answers.
        this.update({ state: this.state.state === 'error' ? 'error' : 'watching', runId: home.runId })
        const began = Date.now()
        const messages = await this.waitOnce(home, randomUUID())
        if (this.stopped) break
        // An empty answer that did not wait (an Orca without --wait) would start orca again and again at once.
        if (!messages.length && Date.now() - began < Math.min(1000, watchTiming.waitMs / 2)) throw new Error('orca answered the check at once with no message, without waiting')
        backoff = 0
        logged = ''
        if (messages.length) {
          this.update({ state: 'watching', lastMessageAt: Date.now() })
          this.deps.onMessages(messages, home)
        } else {
          this.update({ state: 'watching' })
        }
      } catch (error) {
        if (this.stopped) break
        if (this.moved) continue
        backoff = backoff ? Math.min(backoff * 2, watchTiming.maxBackoffMs) : watchTiming.backoffMs
        const text = errorText(error)
        // A failure that repeats is logged once; the status line shows the latest.
        if (text !== logged) this.deps.log(`The board's Run is not watched for now (trying again): ${text}`)
        logged = text
        this.update({ state: 'error', lastError: text, lastErrorAt: Date.now() })
        await this.sleep(backoff)
      }
    }
    this.current = null
  }

  /**
   * Asks Orca for a killed check's request again, on the Run and terminal it waited on (on the board's new terminal
   * when that one was closed): Orca replays the batch it handed that check, or answers it now. The watcher logs a
   * no-keepalive kill once per request while running. That kill and other replay errors count as no failure.
   * While the watcher runs, the next check asks again if the replay is killed before it answers (no keepalive,
   * a moved home, or a closed terminal). If the replay answers, the watcher handles it and the next check uses
   * a fresh request. If the watcher stops during the replay, the request stays for the next activation even if
   * the check answers.
   */
  private async replay(check: KilledCheck): Promise<void> {
    this.moved = false
    // A killed check whose terminal was closed is asked again on the new one; the batch is kept by request ID.
    const home = await this.liveHome(check.home)
    // Stopped meanwhile: the killed check stays stored, so the next activation replays it.
    if (this.stopped) return
    this.remember(null)
    if (!home) return
    try {
      const messages = await this.waitOnce(home, check.requestId)
      if (this.stopped || !messages.length) return
      this.update({ state: 'watching', lastMessageAt: Date.now() })
      this.deps.onMessages(messages, home)
    } catch (error) {
      // The silence timer can fire after a kill for a moved home or a closed terminal.
      if (this.stopped || this.moved || !(error instanceof NoKeepaliveError) || this.loggedReplayRequest === check.requestId) return
      this.loggedReplayRequest = check.requestId
      this.deps.log(`The replay of the board's killed check (request ${check.requestId}) sent no keepalive for ${error.seconds} s, so the request is asked again.`)
    }
  }

  /**
   * The home a check may wait on: `home` while its terminal is open. When Orca says it is closed or gone, the board
   * sets its home up again (it adopts a board tab left in the checkout, else opens one, and moves its Run there),
   * logs that once and shows it in the status. Null when the board no longer has a Run.
   */
  private async liveHome(home: BoardHome): Promise<BoardHome | null> {
    const reason = this.closed?.terminal === home.terminal ? this.closed.reason : await this.closedReason(home.terminal)
    this.closed = null
    if (!reason || this.stopped) return home
    const next = await this.deps.home(true)
    if (this.stopped) return next
    if (next && next.terminal === home.terminal) {
      this.kept = { terminal: home.terminal, reason }
      this.deps.log(`Orca shows the board's terminal ${home.terminal} as closed (${reason}) but lists it as live, so the board keeps it.`)
    } else if (next) {
      this.current = next
      this.deps.log(`The board's terminal ${home.terminal} is closed or gone, so the board's Run moved to terminal ${next.terminal}.`)
      this.update({ state: 'watching', runId: next.runId, lastReopenAt: Date.now() })
    }
    return next
  }

  /**
   * Why Orca says the terminal is closed, or null for open. An Orca that cannot be asked proves nothing, so that
   * counts as open, and so does the answer for which the home setup kept the terminal (`kept`).
   */
  private async closedReason(terminal: string): Promise<string | null> {
    let reason: string | null
    try {
      reason = await this.deps.terminalClosed(terminal)
    } catch {
      return null
    }
    if (this.kept?.terminal === terminal) {
      if (reason === this.kept.reason) return null
      // Shown open, or closed for another reason: the answer it was kept for no longer holds.
      this.kept = null
    }
    return reason
  }

  /** One check under `requestId`: its messages (none when it timed out), or an error when it failed or went silent. */
  private waitOnce(home: BoardHome, requestId: string): Promise<InboxMessage[]> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess
      try {
        child = spawnOrca(checkWaitArgs(home, watchTiming.waitMs, requestId), this.deps.env())
      } catch (error) {
        reject(error)
        return
      }
      this.child = child
      this.request = { requestId, home }
      let stdout = ''
      let stderr = ''
      let settled = false
      let silence: ReturnType<typeof setTimeout> | undefined
      // While it waits, a closed terminal ends the check as a moved home: no failure, and its request is replayed.
      let probing = false
      const probe = setInterval(() => {
        if (probing || this.stopped) return
        probing = true
        void this.closedReason(home.terminal).then((reason) => {
          probing = false
          if (!reason || settled || this.child !== child) return
          this.closed = { terminal: home.terminal, reason }
          this.moved = true
          this.kill()
        })
      }, watchTiming.probeMs)
      this.probe = probe
      const finish = (settle: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(silence)
        clearInterval(probe)
        if (this.probe === probe) this.probe = null
        if (this.child === child) {
          this.child = null
          this.request = null
        }
        settle()
      }
      const listen = () => {
        clearTimeout(silence)
        silence = setTimeout(() => {
          if (this.child === child) this.kill()
          else killTree(child)
          finish(() => reject(new NoKeepaliveError(Math.round(watchTiming.keepaliveMs / 1000))))
        }, watchTiming.keepaliveMs)
      }
      listen()
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk
      })
      // Any output on stderr shows the process is alive; Orca's keepalive lines are the usual one.
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-8000)
        listen()
        // A keepalive means the check is waiting on the Run: the watch works again after a failure.
        if (!this.stopped && this.child === child) this.update({ state: 'watching' })
      })
      child.once('error', (error) => finish(() => reject(error)))
      child.once('close', (code) =>
        finish(() => {
          try {
            const messages = parseCheckOutput(stdout, stderr, code)
            // A running watcher hands the batch to the board, so replaying it would handle it twice.
            // A stopped watcher leaves the stored check for the next activation.
            if (!this.stopped && this.killed?.requestId === requestId) this.remember(null)
            resolve(messages)
          } catch (error) {
            reject(error)
          }
        })
      )
    })
  }
}

/** `orca orchestration worker-show`, concise: the parts the dead-worker check reads. */
type WorkerShow = { runId?: string; taskId?: string; state?: string; liveness?: string; terminal?: string | null }

/**
 * What the board may do about a dispatch's worker. `dead`: Orca says its process exited, so the board stops it.
 * `silent`: Orca cannot verify it and its terminal handle is stale. After an Orca restart a live worker can look
 * like that, so it is not proof: the person decides. `alive`: nothing says it is gone.
 */
export type DispatchHealth = { verdict: 'dead'; runId: string | null } | { verdict: 'silent'; terminal: string } | { verdict: 'alive'; why: string }

/**
 * Whether a dispatch's worker is gone. Only liveness `exited` proves it. A stale terminal handle with liveness
 * unverifiable is `silent`. A structured session is not a terminal (`terminal_unsupported_for_agent_session`), and
 * any other answer proves nothing, so neither counts as gone.
 */
export async function dispatchHealth(orca: OrcaCall, dispatchId: string): Promise<DispatchHealth> {
  const shown = ((await orca(['orchestration', 'worker-show', '--dispatch', dispatchId])) ?? {}) as WorkerShow
  if (shown.liveness === 'exited') return { verdict: 'dead', runId: typeof shown.runId === 'string' ? shown.runId : null }
  if (shown.liveness === 'live') return { verdict: 'alive', why: 'Orca sees it live' }
  const terminal = typeof shown.terminal === 'string' ? shown.terminal : ''
  if (!terminal) return { verdict: 'alive', why: 'it has no terminal' }
  try {
    await orca(['terminal', 'show', '--terminal', terminal])
    return { verdict: 'alive', why: 'its terminal answers' }
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (code === 'terminal_handle_stale') return { verdict: 'silent', terminal }
    return { verdict: 'alive', why: code === 'terminal_unsupported_for_agent_session' ? 'it is a live agent session' : `its terminal could not be read: ${errorText(error)}` }
  }
}

/** Worker states Orca retries from (`worker-start --retry-of`): the worker is settled and can no longer report. */
const STOPPED_WORKER_STATES = new Set(['stopped', 'failed', 'abandoned'])

const workerState = async (orca: OrcaCall, dispatchId: string): Promise<string | null> => {
  const shown = ((await orca(['orchestration', 'worker-show', '--dispatch', dispatchId])) ?? {}) as WorkerShow
  return typeof shown.state === 'string' ? shown.state : null
}

/**
 * Whether a dispatch's worker is settled for good: Orca shows it stopped, failed or abandoned, or says its process
 * exited. A blocked task alone proves nothing, since Orca also leaves a live worker's task blocked while it waits on
 * a decision gate.
 */
export async function workerEnded(orca: OrcaCall, dispatchId: string): Promise<boolean> {
  const shown = ((await orca(['orchestration', 'worker-show', '--dispatch', dispatchId])) ?? {}) as WorkerShow
  return (typeof shown.state === 'string' && STOPPED_WORKER_STATES.has(shown.state)) || shown.liveness === 'exited'
}

/**
 * After a worker-stop that failed, whether the worker is stopped anyway, so Retry can start it again. A gone
 * terminal always leaves the worker in stop_unknown (Orca finds no process to close), which Orca does not retry
 * from: the board abandons it (`worker-abandon` settles the assignment), as only a proven exit or the person's
 * Stop and retry gets here. A stop still in flight (`stopping`) is not over.
 */
export async function settleFailedStop(orca: OrcaCall, dispatchId: string): Promise<boolean> {
  let state = await workerState(orca, dispatchId)
  if (state === 'stop_unknown') {
    await orca(['orchestration', 'worker-abandon', '--dispatch', dispatchId])
    state = await workerState(orca, dispatchId)
  }
  return state !== null && STOPPED_WORKER_STATES.has(state)
}

/**
 * A mark the board keeps on a task (by Orca task ID): its worker escalated, died and was stopped, went silent, or is
 * paused. An idle turn's pause stays after its worker works again, hidden (`activeAt`: when Orca last showed it
 * working), because Orca reports only the first idle turn of a dispatch: the board keeps watching for the next one.
 * `idle`: an escalation the board set itself after an idle turn with no activity, which goes if the worker works again.
 */
export type AttentionEntry = ItemAttention & { taskId: string; dispatchId?: string; detail?: string; activeAt?: string; idle?: boolean }

/** A mark the board keeps only to watch its task: not shown on the card, not counted. */
export const hiddenMark = (entry: AttentionEntry) => entry.kind === 'paused' && Boolean(entry.activeAt)

type Storage = { get(key: string): Promise<unknown>; set(key: string, value: never): Promise<void> }
const STORAGE_KEY = 'attention'

/** Where a task's worker is still on it: Orca has not settled the task, and its worker did not end blocked (countsAsFailed). */
const unsettled = (item: BoardItem) => (item.status === 'dispatched' || item.status === 'blocked') && !countsAsFailed(item)

/**
 * The marks by team folder and Orca task ID, in the plugin's storage (not the team folder, whose writes reload a dev
 * plugin), so a reload keeps them. `current` is what the board shows; it reads the storage once.
 */
export class AttentionStore {
  private byFolder: Record<string, Record<string, AttentionEntry>> = {}
  private readonly loaded: Promise<void>
  private saving: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: Storage,
    private readonly log: (message: string) => void
  ) {
    this.loaded = storage.get(STORAGE_KEY).then(
      (stored) => {
        if (stored && typeof stored === 'object') this.byFolder = stored as Record<string, Record<string, AttentionEntry>>
      },
      (error: unknown) => log(`The board's marks on cards could not be read: ${errorText(error)}`)
    )
  }

  ready(): Promise<void> {
    return this.loaded
  }

  current(folder: string | null): Record<string, AttentionEntry> {
    return folder ? { ...(this.byFolder[folder] ?? {}) } : {}
  }

  async set(folder: string, entry: AttentionEntry): Promise<void> {
    await this.loaded
    await this.write(folder, { ...(this.byFolder[folder] ?? {}), [entry.taskId]: entry })
  }

  /**
   * Replaces the task's mark with `entry` only while it is still `expected`, unchanged since it was read: a check that
   * awaited something else in between must not bring back a mark a report dropped. True when it was replaced.
   */
  async replace(folder: string, expected: AttentionEntry, entry: AttentionEntry): Promise<boolean> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    const now = entries[expected.taskId]
    if (!now || JSON.stringify(now) !== JSON.stringify(expected)) return false
    await this.write(folder, { ...entries, [entry.taskId]: entry })
    return true
  }

  /** Drops the task's mark only while it is still `expected`, as replace does. True when it was dropped. */
  async remove(folder: string, expected: AttentionEntry): Promise<boolean> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    const now = entries[expected.taskId]
    if (!now || JSON.stringify(now) !== JSON.stringify(expected)) return false
    const { [expected.taskId]: _dropped, ...rest } = entries
    await this.write(folder, rest)
    return true
  }

  /** Drops the task's mark; `kind` drops it only when it is of that kind. True when one was dropped. */
  async delete(folder: string, taskId: string, kind?: AttentionEntry['kind']): Promise<boolean> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    if (!entries[taskId] || (kind && entries[taskId].kind !== kind)) return false
    const { [taskId]: _dropped, ...rest } = entries
    await this.write(folder, rest)
    return true
  }

  /**
   * After a board read: a mark goes once its task is no longer a card's current task, its card is Done, or (an
   * escalation) Orca settled the task. A stopped worker's mark stays until Retry or Done, whatever Orca says.
   */
  async settle(folder: string, items: Iterable<BoardItem>): Promise<boolean> {
    await this.loaded
    const entries = this.byFolder[folder] ?? {}
    const byTask = new Map<string, BoardItem>()
    for (const item of items) if (item.taskId) byTask.set(item.taskId, item)
    const kept = Object.fromEntries(
      Object.entries(entries).filter(([taskId, entry]) => {
        const item = byTask.get(taskId)
        return Boolean(item) && item?.column !== 'Done' && (entry.kind === 'stopped' || unsettled(item as BoardItem))
      })
    )
    if (Object.keys(kept).length === Object.keys(entries).length) return false
    await this.write(folder, kept)
    return true
  }

  private write(folder: string, entries: Record<string, AttentionEntry>): Promise<void> {
    const snapshot = { ...this.byFolder, [folder]: entries }
    if (!Object.keys(entries).length) delete snapshot[folder]
    this.byFolder = snapshot
    this.saving = this.saving
      .then(() => this.storage.set(STORAGE_KEY, snapshot as never))
      .catch((error: unknown) => this.log(`The board's marks on cards could not be saved: ${errorText(error)}`))
    return this.saving
  }
}

/** The label a mark puts on its card instead of the card's own; null keeps the card's (an escalation shows a badge). */
export function attentionLabel(entry: ItemAttention): string | null {
  if (entry.kind === 'stopped') return `Worker stopped: ${entry.agent} left no report`
  if (entry.kind === 'silent') return `Worker not answering: ${entry.agent}`
  if (entry.kind === 'paused' && entry.reason === 'limit') return entry.resets ? `Paused: usage limit, resets ${entry.resets}` : 'Paused: usage limit'
  if (entry.kind === 'paused') return `Paused: ${entry.agent} ended its turn without reporting`
  return null
}

/**
 * The cards as the board shows them with its marks: a card carries its current task's mark, else its current
 * review's. A stopped, silent or paused worker's mark replaces the card's label (attentionLabel).
 */
export function withAttention(items: BoardItem[], entries: Record<string, AttentionEntry>): BoardItem[] {
  if (!Object.keys(entries).length) return items
  const taskOf = new Map(items.map((item) => [item.key, item.taskId]))
  return items.map((item) => {
    const reviewTask = item.reviewer ? taskOf.get(item.reviewer.key) : null
    const shown = (taskId: string | null | undefined) => (taskId && entries[taskId] && !hiddenMark(entries[taskId]) ? entries[taskId] : undefined)
    const entry = shown(item.taskId) ?? shown(reviewTask)
    if (!entry) return item
    const { taskId: _task, dispatchId: _dispatch, detail: _detail, activeAt: _active, idle: _idle, ...attention } = entry
    return { ...item, label: attentionLabel(entry) ?? item.label, attention: attention as ItemAttention }
  })
}
