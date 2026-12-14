// Card actions end to end on the mock host: two at once on one card, and a start repeated after it was cut off.
// The Node reader sees list responses supplied by the fixtures, separately from the worker's own Orca calls.
// A fixture can show an older list after a start, or use a stand-in executable for CLI failures and delays.
import { ChildProcess, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import fsPromises, { readFile, rename } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test as nodeTest, type TestContext } from 'node:test'
import { assert, mockHost, test } from 'orca/testing'
import { assertJsonAnswer, mountCheckedWorker, type MountedWorker } from './test-worker'
import { removeTempFolder, removeTempFolderWithRetry, runWithCleanup, trackBoardWork } from './test-temp-folder'
import { testNodeCommand } from './test-node-command'
import { endHolder } from './test-holder'
import * as workerModule from './worker'
import { tasksOfSpec } from './start-guard'
import { LONG_CHECKS_RULE, NO_COORDINATOR_REPLY, STEERS_HEADING, steerFile, steerOpening, STEER_NOTE_LIMIT, OrcaError, readBoardHome, readNoTerminalSessions, readRuns, removeCardSteps, setOrcaRunner, setRenameWholeFileForTests, withReviewLine, withReviewPair, reworkLine, type OrcaRunner, type OrcaTaskRow, type RecordedRun, type TerminalRow, type WorkerRow, type WorktreeRow } from './task-actions'
import { REPORT_FILE_RULE, STOP_PROCESSES_RULE } from './shared/brief-rules'
import { BoardReader, pathOrca, reviewLinesOf, setBoardOrca, type OrcaCall } from './board-read'
import { BOARD_LOAD_BUDGET_BYTES, BOARD_LOAD_BUDGET_OBJECTS, panelCost } from './board-source'
import { CardQueue, type CardLock, type CardRequest } from './card-queue'
import { setWaitSpawner, setWatchTiming, type AttentionEntry, type WatchTiming } from './run-watch'
import { setClock, setPauseTiming } from './notify'
import { setCheckWorktreeRemovalGate, setMergeTiming } from './merge'
import type { Agent, BoardItem, BoardResult, CleanupResult, Decision, MergeView, NextPick, QuestionRecord, ReadyList, RemovalPlan, StartNextResult, TaskConflicts, TeamState, WatchStatus } from './protocol'
import { BOARD_FILE, LEGACY_BOARD_FILE } from './setup'
import { CLI_MODULES, CLI_SCRIPT, cliScriptText, ensureCli, readyText } from './board-cli'
import { answerRunning, QuestionStore, type QuestionsState } from './questions'
import { CheckoutWait, CleanupWait, PickWait, ReadySince, ReviewWait, StartQueue } from './card-wait'
import { EventLog, type CardsState, type LogLine } from './event-log'
import { boardCards, cardReviewStatus, cardsNeedingYou, cardsReviewChanges, firstTicks, historySteps, linkedCards, linkGroups, nextStep, parseTriage, PERSON_AUTHOR, questionOpen, questionStatusText, removableFollowUp, triageTaskRows, triageRowText, slotLine, reviewHandbackNote, roundsHoldText, roundsOf, roundsUsedHold, triageHandbackNote, boardAuthor } from './shared/model'
import { cleanupGroup, cleanupLines, mergeGroups } from './shared/merge-steps'
import { cleanupAboutToRunText, recordTriageWorktree, setReadHistoryFileForTests, type CardHistory } from './card-detail'

const NO_RUNS = '{"ok":true,"result":{"runs":[]}}'
/** A team of Agent A (does the task) and Agent B (reviews it), as the README's example team. */
const AGENT_A = { id: 'agent-a', name: 'Agent A', role: 'Engineer', agent: 'claude', active: true }
const AGENT_B = { id: 'agent-b', name: 'Agent B', role: 'Reviewer', agent: 'claude', active: true }
const AGENT_A_PROMPT = `# ${AGENT_A.name}\nYou build.\n`
const HEAD = `${AGENT_A_PROMPT}\n---\n\n`

/**
 * `calls`: every command (`orchestration worker-start`, ...) as it arrives. `holds`: a command waits for its
 * promise before it answers, so a test can act while a start is inside it. `worktrees`: Orca's worktrees, the
 * team's checkout first. `terminals` and `runs`: Orca's terminals and Runs, which create, close and run-use change;
 * `terminal show` answers a listed terminal's row (with `exitCause` once its tab was closed, see closeTab).
 * `failStart`: worker-start fails with this message, before it makes a task.
 */
type FakeOrca = {
  tasks: OrcaTaskRow[]
  starts: string[][]
  cutOff: boolean
  calls: string[]
  holds: Partial<Record<string, Promise<void>>>
  worktrees: WorktreeRow[]
  terminals: Array<TerminalRow & { exitCause?: string }>
  runs: Array<{ id: string; coordinator_handle: string | null }>
  failStart?: string
  /** worker-start fails for this spec file (by its name) only, before it makes a task. */
  failSpec?: string
  /** Orca's supervised workers in every Run (worker-list); worker-release marks one released. */
  workers: WorkerRow[]
  /** What worker-release answers for a dispatch instead of releasing it (`retained` with Orca's reason). */
  releases: Record<string, { state: string; reason?: string }>
  /** `orchestration send` fails with this message, as when Orca is not reachable, or throws this error (a timeout). */
  failSend?: string | Error
  /** Every `orchestration send` (a message on a worker's dispatch), as its arguments. */
  sent: string[][]
  /** Every `orca agent launch` (Start session), as it arrived. */
  launches: string[][]
  /** Every `orchestration reply` (the board's answer to a question), as its arguments. */
  replies: string[][]
  /** A reply whose body is longer than this fails, as a command line too long for orca.exe does; null: none fails. */
  replyLimit?: number | null
  /** What `worker-show` says about each dispatch. */
  shows: Record<string, { runId?: string; taskId?: string; terminal?: string | null; liveness?: string; state?: string; terminalState?: string; activity?: string }>
  /** The error code `terminal show` answers for a handle (terminal_handle_stale, ...); other handles answer. */
  terminalErrors: Record<string, string>
  /** Every dispatch `worker-stop` stopped: as in Orca, its worker is stopped and its task blocked. */
  stops: string[]
  /** Every `orchestration task-update` (Remove card's cancels), as its arguments. */
  taskUpdates: string[][]
  /** Task IDs whose `task-update` fails with this message, as when Orca refuses the cancel. */
  updateFailures: Record<string, string>
  /**
   * Dispatches whose `worker-stop` answers stop_unknown, as Orca does for a gone terminal: the worker is left in
   * stop_unknown and its task blocked, and Orca does not retry from it.
   */
  stopFailures: Record<string, 'stop_unknown'>
  onDispatchSettled?: (dispatchId: string, state: string) => void
  /** Every dispatch `worker-abandon` abandoned: its worker is abandoned and its task blocked. */
  abandons: string[]
  /** Dispatches whose `worker-abandon` fails. */
  abandonFailures: string[]
  /** The worker-start arguments of every start that made an Orca task (also one cut off after that). */
  made: string[][]
}

/** The board's Run and terminal, and worker-start making a task from the spec file (then failing when cut off). */
function fakeOrca(fake: FakeOrca): OrcaRunner {
  return async (args) => {
    const command = args.slice(0, 2).join(' ')
    fake.calls.push(command)
    if (command === 'orchestration worker-start') fake.starts.push(args)
    if (fake.holds[command]) await fake.holds[command]
    const flag = (name: string) => args[args.indexOf(name) + 1]
    if (command === 'terminal list') return { terminals: fake.terminals.map((row) => ({ ...row })) }
    if (command === 'orchestration run-list') return { runs: fake.runs.map((row) => ({ ...row })) }
    if (command === 'terminal create') {
      const handle = `term_created_${fake.terminals.length + 1}`
      fake.terminals.push({ handle, title: flag('--title'), worktreePath: flag('--worktree').replace(/^path:/, ''), connected: true, orphaned: false })
      return { terminal: { handle } }
    }
    if (command === 'terminal close') {
      fake.terminals = fake.terminals.filter((row) => row.handle !== flag('--terminal'))
      return { closed: true }
    }
    if (command === 'orchestration run-use') {
      for (const run of fake.runs) if (run.id === flag('--id')) run.coordinator_handle = flag('--from')
      return { runId: flag('--id') }
    }
    if (command === 'orchestration task-list') return { tasks: fake.tasks.map((task) => ({ ...task })) }
    if (command === 'orchestration check') return { messages: [] }
    if (command === 'orchestration send') {
      if (fake.failSend) throw typeof fake.failSend === 'string' ? new Error(fake.failSend) : fake.failSend
      fake.sent.push(args)
      return { message: { id: `msg_${fake.sent.length}` } }
    }
    if (command === 'orchestration reply') {
      if (fake.replyLimit != null && flag('--body').length > fake.replyLimit) throw new Error('The command line is too long.')
      fake.replies.push(args)
      return { message: { id: `reply_${fake.replies.length}` } }
    }
    if (command === 'orchestration worker-show') {
      const shown = fake.shows[flag('--dispatch')]
      if (!shown) throw Object.assign(new Error('dispatch_not_found'), { code: 'dispatch_not_found' })
      return { dispatchId: flag('--dispatch'), ...shown }
    }
    if (command === 'terminal show') {
      const code = fake.terminalErrors[flag('--terminal')]
      if (code) throw Object.assign(new Error(code), { code })
      const row = fake.terminals.find((entry) => entry.handle === flag('--terminal'))
      return { terminal: row ? { ...row } : { handle: flag('--terminal') } }
    }
    /** As Orca's stop and abandon do: the worker settles in `state`, and its task is blocked. */
    const settle = (dispatchId: string, state: string) => {
      const shown = fake.shows[dispatchId]
      if (shown) shown.state = state
      for (const task of fake.tasks) if (task.id === shown?.taskId) task.status = 'blocked'
      fake.onDispatchSettled?.(dispatchId, state)
    }
    if (command === 'orchestration worker-stop') {
      const dispatchId = flag('--dispatch')
      if (fake.stopFailures[dispatchId]) {
        settle(dispatchId, 'stop_unknown')
        throw Object.assign(new Error('The recorded worker process is missing; no terminal was closed.'), { code: 'stop_unknown' })
      }
      fake.stops.push(dispatchId)
      settle(dispatchId, 'stopped')
      return { processAction: 'closed_agent_terminal' }
    }
    if (command === 'orchestration worker-abandon') {
      const dispatchId = flag('--dispatch')
      if (fake.abandonFailures.includes(dispatchId)) throw Object.assign(new Error(`Dispatch ${dispatchId} could not be abandoned.`), { code: 'runtime_unavailable' })
      fake.abandons.push(dispatchId)
      settle(dispatchId, 'abandoned')
      return { state: 'abandoned' }
    }
    if (command === 'orchestration task-update') {
      const taskId = flag('--id')
      const refusal = fake.updateFailures[taskId]
      if (refusal) throw Object.assign(new Error(refusal), { code: 'task_not_cancellable' })
      const task = fake.tasks.find((entry) => entry.id === taskId)
      if (!task) throw new Error(`No task ${taskId}`)
      fake.taskUpdates.push(args)
      Object.assign(task, { status: flag('--status'), result: flag('--result') })
      return { task: { ...task } }
    }
    if (command === 'worktree list') return { worktrees: fake.worktrees.map((row) => ({ ...row })) }
    if (command === 'worktree create') {
      const branch = args[args.indexOf('--branch') + 1]
      fake.worktrees.push({ id: `repo1::${branch}`, repoId: 'repo1', path: `${fake.worktrees[0]?.path}-${branch.replace(/\//g, '-')}`, branch: `refs/heads/${branch}` })
      return { worktree: {} }
    }
    if (command === 'agent launch') {
      fake.launches.push(args)
      return { outcome: { kind: 'terminal' } }
    }
    if (command === 'orchestration worker-list') return { workers: fake.workers.map((row) => ({ ...row })), scope: { source: 'all' } }
    if (command === 'orchestration worker-release') {
      const kept = fake.releases[flag('--dispatch')]
      if (kept) return { dispatchId: flag('--dispatch'), ...kept }
      for (const row of fake.workers) if (row.dispatchId === flag('--dispatch')) row.terminalState = 'released'
      return { state: 'released' }
    }
    if (command === 'worktree rm') {
      // As Orca does: the worktree goes, and its branch only when git calls it merged.
      const row = fake.worktrees.find((entry) => `id:${entry.id}` === flag('--worktree'))
      if (!row?.path) throw new Error(`No worktree ${flag('--worktree')}`)
      const repo = fake.worktrees[0].path as string
      git(repo, 'worktree', 'remove', ...(args.includes('--force') ? ['--force'] : []), row.path)
      fake.worktrees = fake.worktrees.filter((entry) => entry !== row)
      if (args.includes('--delete-branch')) {
        try {
          git(repo, 'branch', '-d', String(row.branch).replace(/^refs\/heads\//, ''))
        } catch {
          // Not merged as far as git can tell: kept.
        }
      }
      return { removed: true }
    }
    if (command === 'orchestration worker-start') {
      // Long enough for a second request to arrive while this one runs.
      await new Promise((resolve) => setTimeout(resolve, 300))
      if (fake.failStart) throw new Error(fake.failStart)
      if (fake.failSpec && basename(flag('--spec-file')) === fake.failSpec) throw new Error('Orca refused to start this spec.')
      if (args.includes('--task')) {
        // A retry on the same task: Orca keeps its spec and dispatches it again.
        const task = fake.tasks.find((entry) => entry.id === flag('--task'))
        if (!task) throw new Error(`No task ${flag('--task')}`)
        // As Orca: only a settled worker of a failed or blocked task is retried.
        const was = fake.shows[flag('--retry-of')]?.state ?? ''
        if (!['failed', 'stopped', 'abandoned'].includes(was) || !['failed', 'blocked'].includes(String(task.status))) {
          throw Object.assign(new Error(`Task ${task.id} cannot retry from Dispatch ${flag('--retry-of')}.`), { code: 'task_not_startable' })
        }
        task.status = 'dispatched'
        return { runId: 'run_board', taskId: task.id, dispatchId: `ctx_retry_${fake.starts.length}` }
      }
      const id = `task_${fake.tasks.length + 1}`
      const spec = readFileSync(args[args.indexOf('--spec-file') + 1], 'utf8')
      fake.tasks.push({ id, spec, status: 'dispatched', task_title: args[args.indexOf('--task-title') + 1], created_at: new Date().toISOString().slice(0, 19).replace('T', ' ') })
      fake.made.push(args)
      if (fake.cutOff) throw new Error('The request was cut off: the plugin reloaded.')
      return { runId: 'run_board', taskId: id, dispatchId: `ctx_${id}` }
    }
    throw new Error(`The stand-in orca has no answer for: ${args.join(' ')}`)
  }
}

type BoardOptions = {
  board?: Record<string, unknown>
  inbox?: Record<string, string>
  settings?: Record<string, unknown>
  secrets?: Record<string, string>
  /** FakeOrca.holds from the start, for what the worker does right after its first refresh. */
  holds?: Record<string, Promise<void>>
  /** Orca tasks on the board's Run from the start, which the reader does not see. */
  tasks?: OrcaTaskRow[]
  /** More agents next to Agent A; one with Agent A's id takes its place. */
  agents?: Array<{ id: string; name: string; role: string; agent: string; active: boolean; model?: string; effort?: string }>
  /** Orca's terminals, when not just the board's saved one (`term_board`); the team's checkout is `<repo>`. */
  terminals?: (repo: string) => TerminalRow[]
  /** The repository is a git checkout on main, with one commit. */
  git?: boolean
  /** Files written in that checkout after its commit, before the worker starts: uncommitted work. */
  uncommitted?: Record<string, string>
  /** Inbox cards the plugin's storage holds as waiting for the picker (an import before the worker started). */
  pickWait?: string[]
  /** FakeOrca.failSpec from the start. */
  failSpec?: string
  /** FakeOrca.failStart from the start. */
  failStart?: string
  /** FakeOrca.workers from the start. */
  workers?: WorkerRow[]
  /** Exercise the stand-in executable when a scenario depends on CLI errors or latency. */
  readThroughCli?: boolean
  /** Reviews the plugin's storage holds as waiting to start, by card key (a start cut off before the worker started). */
  reviewWait?: Record<string, { round: number; reviewer: string; since?: string }>
  /** The watcher's timing for the test (see setWatchTiming). */
  timing?: Partial<WatchTiming>
  /** Overrides selected checks when a test needs to control exactly when their close event arrives. */
  waitChild?: (args: string[]) => ChildProcess | undefined
  /** Merge sections the plugin's storage holds from the start, by card key. */
  mergeViews?: Record<string, MergeView>
  /** state/orchestra-runs.json from the start: the starts the board recorded. */
  runs?: RecordedRun[]
  /** The Team folder setting as written, from the team folder (the setting is the folder itself otherwise). */
  teamFolderAs?: (dir: string) => string
  /** The marks on cards the plugin's storage holds from the start, by Orca task ID, under the Team folder setting. */
  attention?: Record<string, AttentionEntry>
  /** Everything a worker before a reload left in the plugin's storage (`host.data().storage`), for the worker after it. */
  storage?: Record<string, unknown>
}

/**
 * The stand-in for `orca orchestration check --wait`, a real process like Orca's CLI. It answers with the files in
 * <bin>/mail (taking them), or with no message once --timeout-ms is over, and writes a keepalive to stderr as soon
 * as its script starts, then every 200 ms. <bin>/wait-mode.txt changes that for the processes started after it is written: `fail` answers an error,
 * `crash` exits with no answer, `silent` neither answers nor keeps alive, and `hang-once` (for the next process only)
 * takes the mail, keeps it under its --retry-request as Orca does, then hangs without a keepalive. A check whose
 * --retry-request has a kept batch answers it at once, as Orca replays a request. Each process adds its pid to
 * wait-pids.txt and its arguments to wait-calls.txt.
 * A test can replace selected checks through `waitChild` and deliver their stdout and close events itself.
 * It writes requests/<id>.json in Orca's place so the next real check can replay that batch.
 */
const WAIT_SCRIPT = `
const { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const dir = process.env.FAKE_ORCA_DIR
const args = process.argv.slice(2)
appendFileSync(join(dir, 'wait-pids.txt'), process.pid + '\\n')
appendFileSync(join(dir, 'wait-calls.txt'), JSON.stringify(args) + '\\n')
const mode = existsSync(join(dir, 'wait-mode.txt')) ? readFileSync(join(dir, 'wait-mode.txt'), 'utf8').trim() : ''
if (mode === 'hang-once') rmSync(join(dir, 'wait-mode.txt'))
const kept = join(dir, 'requests', args[args.indexOf('--retry-request') + 1] + '.json')
if (existsSync(kept)) {
  process.stdout.write(readFileSync(kept, 'utf8') + '\\n')
  process.exit(0)
}
if (mode === 'fail') {
  process.stdout.write(JSON.stringify({ ok: false, error: { code: 'runtime_unavailable', message: 'Orca is not answering (test)' } }) + '\\n')
  process.exit(1)
}
if (mode === 'crash') process.exit(3)
const answer = (result) => {
  process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n')
  process.exit(0)
}
let hung = false
// The watch counts the silence from the spawn, before Node starts this script. A first keepalive at the script's
// start, not 200 ms later, leaves a check killed for a slow process start more room to prove it waits.
if (mode !== 'silent') {
  process.stderr.write(JSON.stringify({ _keepalive: true }) + '\\n')
  setInterval(() => hung || process.stderr.write(JSON.stringify({ _keepalive: true }) + '\\n'), 200)
}
const end = Date.now() + Number(args[args.indexOf('--timeout-ms') + 1])
setInterval(() => {
  if (mode === 'silent' || hung) return
  const mail = join(dir, 'mail')
  const files = existsSync(mail) ? readdirSync(mail).filter((name) => name.endsWith('.json')).sort() : []
  if (files.length) {
    const messages = files.map((name) => {
      const taken = join(mail, name + '.taken')
      renameSync(join(mail, name), taken)
      return JSON.parse(readFileSync(taken, 'utf8'))
    })
    if (mode === 'hang-once') {
      mkdirSync(join(dir, 'requests'), { recursive: true })
      writeFileSync(kept, JSON.stringify({ ok: true, result: { messages } }))
      hung = true
      return
    }
    return answer({ messages })
  }
  if (Date.now() >= end) answer({ messages: [], timedOut: true })
}, 50)
`

/** A message for the board's Run, taken by the next `check --wait` of the stand-in. */
let mailCount = 0
function sendMail(bin: string, message: { type: string; subject?: string; body?: string; payload?: unknown }): string {
  mkdirSync(join(bin, 'mail'), { recursive: true })
  mailCount += 1
  const name = `${String(mailCount).padStart(4, '0')}.json`
  writeFileSync(join(bin, 'mail', `${name}.tmp`), JSON.stringify({ id: `msg_${mailCount}`, from: 'term_worker', to: 'run:run_board', handled: false, ...message }))
  renameSync(join(bin, 'mail', `${name}.tmp`), join(bin, 'mail', name))
  return `msg_${mailCount}`
}

/** The pids of every stand-in `check --wait` process started so far, oldest first. */
const waitPids = (bin: string) =>
  existsSync(join(bin, 'wait-pids.txt'))
    ? readFileSync(join(bin, 'wait-pids.txt'), 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map(Number)
    : []

/** The pids of every stand-in `check --wait` process the board spawned, also one whose script has not started yet. */
const spawnedPids = (bin: string) =>
  existsSync(join(bin, 'spawned-pids.txt'))
    ? readFileSync(join(bin, 'spawned-pids.txt'), 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map(Number)
    : []

/** The arguments of every stand-in `check --wait` process started so far. */
const waitCalls = (bin: string): string[][] =>
  existsSync(join(bin, 'wait-calls.txt'))
    ? readFileSync(join(bin, 'wait-calls.txt'), 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { stdio: 'pipe', env: { ...process.env, GIT_EDITOR: 'true' } })

function boardHost(dir: string, options: BoardOptions = {}) {
  return mockHost({
    settings: { teamFolder: options.teamFolderAs?.(dir) ?? dir, refreshSeconds: 3600, ...options.settings },
    secrets: options.secrets,
    storage: {
      ...(options.storage as Record<string, never> | undefined),
      ...(options.attention ? { attention: { [options.teamFolderAs?.(dir) ?? dir]: options.attention } } : {}),
      ...(options.pickWait ? { pickWait: { [dir]: options.pickWait } } : {}),
      ...(options.reviewWait ? { reviewWait: { [dir]: options.reviewWait } } : {}),
      ...(options.mergeViews ? { mergeViews: { [dir]: options.mergeViews } } : {})
    },
    results: {
      'workspace.list': { workspaces: [{ id: 'ws1', kind: 'folder', name: 'repo', path: dirname(dir), branch: null, hostId: null }], truncated: false },
      'workspace.readContext': null,
      'statusBar.update': { ok: true },
      'editor.open': { opened: true }
    }
  })
}

/** The same list fixtures the stand-in executable serves, at the reader's Orca call boundary. */
function fixtureLists(bin: string): OrcaCall {
  const names = new Map([['run-list', 'runs.json'], ['task-list', 'tasks.json'], ['worker-list', 'workers.json']])
  return async (args) => {
    for (const flag of ['fail.flag', 'slow.flag']) {
      if (existsSync(join(bin, flag))) throw new Error(`${flag} requires readThroughCli in the board fixture`)
    }
    const name = names.get(args[1])
    if (!name) return { runs: [] }
    let contents: string
    try {
      contents = await readFile(join(bin, name), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return { runs: [] }
    }
    const reply = JSON.parse(contents) as { ok?: unknown; result?: unknown } | null
    if (reply?.ok !== true) throw new Error(`The board fixture ${name} did not answer ok: true`)
    return reply.result
  }
}

test('ordinary board list fixtures reject flags that require a CLI subprocess', () => {
  const bin = mkdtempSync(join(tmpdir(), 'board-list-fixture-'))
  return runWithCleanup(async () => {
    const list = fixtureLists(bin)
    const args = ['orchestration', 'run-list']
    for (const flag of ['fail.flag', 'slow.flag']) {
      writeFileSync(join(bin, flag), '')
      try {
        await assert.rejects(() => list(args), new Error(`${flag} requires readThroughCli in the board fixture`))
      } finally {
        rmSync(join(bin, flag))
      }
    }
    assert.deepEqual(await list(args), { runs: [] })
  }, () => removeTempFolderWithRetry(bin))
})

// One fixture at a time, including its reloads, like the worker's other test hooks.
let boardWork: ReturnType<typeof trackBoardWork> | undefined

/** A repository whose .orca-team holds `specs` in tasks/ and the board's Run in state/, with the worker mounted. */
async function withBoard(
  specs: Record<string, string>,
  run: (ctx: { dir: string; bin: string; fake: FakeOrca; worker: MountedWorker; host: ReturnType<typeof boardHost> }) => Promise<void>,
  options: BoardOptions = {}
): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-repo-'))
  const dir = join(repo, '.orca-team')
  const bin = mkdtempSync(join(tmpdir(), 'orchestra-bin-'))
  const savedPath = process.env.PATH
  // With readThroughCli, the stand-in fails while bin/fail.flag exists and answers after a few seconds while
  // bin/slow.flag exists. Both reader modes use runs.json and tasks.json (boardSees) and workers.json (boardSeesWorkers).
  if (process.platform === 'win32') {
    const lines = [
      '@echo off',
      'if exist "%~dp0fail.flag" exit /b 1',
      'if exist "%~dp0slow.flag" ping -n 5 127.0.0.1 >nul',
      'if "%2"=="run-list" if exist "%~dp0runs.json" goto runs',
      'if "%2"=="task-list" if exist "%~dp0tasks.json" goto tasks',
      'if "%2"=="worker-list" if exist "%~dp0workers.json" goto workers',
      `echo ${NO_RUNS}`,
      'exit /b 0',
      ':runs',
      'type "%~dp0runs.json"',
      'exit /b 0',
      ':tasks',
      'type "%~dp0tasks.json"',
      'exit /b 0',
      ':workers',
      'type "%~dp0workers.json"',
      'exit /b 0'
    ]
    writeFileSync(join(bin, 'orca.cmd'), `${lines.join('\r\n')}\r\n`)
  } else {
    const lines = [
      '#!/bin/sh',
      'd="$(dirname "$0")"',
      '[ -f "$d/fail.flag" ] && exit 1',
      '[ -f "$d/slow.flag" ] && sleep 4',
      '[ "$2" = run-list ] && [ -f "$d/runs.json" ] && exec cat "$d/runs.json"',
      '[ "$2" = task-list ] && [ -f "$d/tasks.json" ] && exec cat "$d/tasks.json"',
      '[ "$2" = worker-list ] && [ -f "$d/workers.json" ] && exec cat "$d/workers.json"',
      `echo '${NO_RUNS}'`
    ]
    writeFileSync(join(bin, 'orca'), `${lines.join('\n')}\n`)
    chmodSync(join(bin, 'orca'), 0o755)
  }
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`
  setBoardOrca(options.readThroughCli ? pathOrca() : fixtureLists(bin))
  // The watcher's `check --wait` runs the stand-in script as a process of its own, never the real CLI.
  writeFileSync(join(bin, 'orca-wait.cjs'), WAIT_SCRIPT)
  setWatchTiming(options.timing ?? null)
  setMergeTiming(null)
  setCheckWorktreeRemovalGate(null)
  workerModule.setAfterReviewsReadGateForTests(null)
  workerModule.setBeforeForgetRemovedForTests(null)
  workerModule.setAfterCleanupRunGateForTests(null)
  const watchChildren = trackBoardWork(bin)
  setWaitSpawner((args, env) => {
    const controlled = options.waitChild?.(args)
    if (controlled) return controlled
    const child = spawn(process.execPath, [join(bin, 'orca-wait.cjs'), ...args], { env: { ...env, ELECTRON_RUN_AS_NODE: '1', FAKE_ORCA_DIR: bin }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    watchChildren.observe(new Promise<void>((resolve) => child.once('close', () => resolve())))
    // Kept at spawn, before the script writes wait-pids.txt: a check started just before a deactivate counts too.
    appendFileSync(join(bin, 'spawned-pids.txt'), `${child.pid}\n`)
    return child
  })
  for (const sub of ['agents', 'tasks', 'state']) mkdirSync(join(dir, sub), { recursive: true })
  writeFileSync(
    join(dir, 'team.json'),
    JSON.stringify({
      version: 1,
      roles: [],
      teams: [],
      agents: [{ ...AGENT_A, role: 'Senior Software Engineer' }].filter((agent) => !options.agents?.some((other) => other.id === agent.id)).concat(options.agents ?? []),
      board: { picker: 'me', lead: null, branch: 'current', ...options.board }
    })
  )
  writeFileSync(join(dir, 'agents', `${AGENT_A.id}.md`), AGENT_A_PROMPT)
  for (const agent of options.agents ?? []) writeFileSync(join(dir, 'agents', `${agent.id}.md`), `# ${agent.name}\n`)
  writeFileSync(join(dir, 'state', 'orchestra-board.json'), JSON.stringify({ terminal: 'term_board', runId: 'run_board' }))
  if (options.runs) writeFileSync(join(dir, 'state', 'orchestra-runs.json'), JSON.stringify({ runs: options.runs }))
  for (const [name, text] of Object.entries(specs)) writeFileSync(join(dir, 'tasks', name), text)
  if (options.inbox) {
    mkdirSync(join(dir, 'inbox'))
    // Old enough to import at once: the board leaves a file alone while an agent may still be writing it.
    const old = new Date(Date.now() - 60_000)
    for (const [name, text] of Object.entries(options.inbox)) {
      writeFileSync(join(dir, 'inbox', name), text)
      utimesSync(join(dir, 'inbox', name), old, old)
    }
  }
  if (options.git) {
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'README.md'), '# Repo\n')
    git(repo, 'add', 'README.md')
    git(repo, 'commit', '-q', '-m', 'first')
  }
  for (const [path, text] of Object.entries(options.uncommitted ?? {})) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  const home: WorktreeRow = { id: `repo1::${repo}`, repoId: 'repo1', path: repo, branch: 'refs/heads/main' }
  const fake: FakeOrca = {
    tasks: [...(options.tasks ?? [])],
    starts: [],
    cutOff: false,
    calls: [],
    holds: { ...options.holds },
    worktrees: [home],
    terminals: options.terminals?.(repo) ?? [{ handle: 'term_board', connected: true, orphaned: false }],
    runs: [{ id: 'run_board', coordinator_handle: 'term_board' }],
    failStart: options.failStart,
    failSpec: options.failSpec,
    workers: [...(options.workers ?? [])],
    releases: {},
    sent: [],
    launches: [],
    replies: [],
    shows: {},
    terminalErrors: {},
    stops: [],
    taskUpdates: [],
    updateFailures: {},
    stopFailures: {},
    abandons: [],
    abandonFailures: [],
    made: []
  }
  setOrcaRunner(fakeOrca(fake))
  const host = boardHost(dir, options)
  const folderWork = trackBoardWork(repo)
  workerModule.setBoardWorkObserverForTests(folderWork.observe)
  boardWork = folderWork
  const worker = await mountCheckedWorker(workerModule, { host })
  return runWithCleanup(
    () => run({ dir, bin, fake, worker, host }),
    () => rmSync(join(bin, 'fail.flag'), { force: true }),
    () => rmSync(join(bin, 'slow.flag'), { force: true }),
    async () => {
      // A test may have stopped the worker itself (a reload).
      await worker.deactivate().catch(() => undefined)
    },
    // After `deactivate`, before the stand-ins are reset and the folders removed. Work still in flight calls the
    // stand-ins, so resetting them first sends its calls to the real orca CLI; and it writes into the folder, so
    // removing the folder first lets a late write make it again.
    () => folderWork.wait(),
    () => {
      boardWork = undefined
      workerModule.setBoardWorkObserverForTests(null)
    },
    () => {
      setOrcaRunner(null)
      setBoardOrca(null)
      setWaitSpawner(null)
      setWatchTiming(null)
      setMergeTiming(null)
      setCheckWorktreeRemovalGate(null)
      workerModule.setAfterReviewsReadGateForTests(null)
      workerModule.setBeforeForgetRemovedForTests(null)
      workerModule.setAfterCleanupRunGateForTests(null)
    },
    // The watcher may stop a child before its script logs a PID. Wait for the children this fixture actually spawned.
    () => watchChildren.wait(WAIT_MS),
    () => { process.env.PATH = savedPath },
    () => removeTempFolderWithRetry(repo),
    () => removeTempFolderWithRetry(bin)
  )
}

type Gate = { promise: Promise<void>; resolve: () => void }

function deferred(): Gate {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/**
 * Holds an assign job before its rename (until `gates.rename`) and after it (until `gates.finish`), so a test can land
 * the rename while another request waits. `onStart` runs when a start job reaches the card's queue; `onRun` sees every
 * card job as it is called. `gates.settled` resolves once the assign's job has ended and its lock is released.
 */
function holdAssign(
  t: TestContext,
  gates: { assigning: Gate; rename: Gate; renamed: Gate; finish: Gate; settled?: Gate },
  onStart?: () => void | Promise<void>,
  onRun?: (key: Parameters<CardQueue['run']>[0], label: string) => void
): void {
  const run = CardQueue.prototype.run
  t.mock.method(CardQueue.prototype, 'run', async function <T>(this: CardQueue, key: Parameters<CardQueue['run']>[0], label: string, job: (lock: CardLock) => Promise<T>): Promise<T> {
    onRun?.(key, label)
    if (label === 'start') await onStart?.()
    if (label !== 'assign') return run.call(this, key, label, job) as Promise<T>
    try {
      return (await run.call(this, key, label, async (lock) => {
        gates.assigning.resolve()
        await gates.rename.promise
        const value = await job(lock)
        gates.renamed.resolve()
        await gates.finish.promise
        return value
      })) as T
    } finally {
      gates.settled?.resolve()
    }
  })
}

/**
 * How long a wait for the board may take before the test fails. Generous on purpose: a loaded machine (a merge check
 * and two workers' suites at once) is slow, and a wait returns as soon as its value is there.
 */
const WAIT_MS = 120_000

/** Reads until `read` has a value (it may read a file), at most `ms`; one last read when the time is up. */
async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, ms = WAIT_MS, what = 'the worker'): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what} after ${ms / 1000} seconds`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function waitForAgentRename<T>(rename: () => Promise<T>, what: string): Promise<T> {
  // A card job can still be running after its start was recorded. The board refuses the rename until the job finishes.
  return waitFor(async () => {
    try {
      return await rename()
    } catch (error) {
      if (/is starting or changing a task/.test(error instanceof Error ? error.message : String(error))) return undefined
      throw error
    }
  }, WAIT_MS, what)
}

/**
 * Refreshes the board until `read` has a value, at most `ms`; the `what` names the condition in a timeout. An inbox
 * card whose pick a pass tried waits for a pass that a later refresh starts (in Orca, the board's timer).
 */
async function refreshUntil<T>(worker: MountedWorker, read: () => T | undefined | Promise<T | undefined>, what = 'the board', ms = WAIT_MS): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out after ${ms / 1000} seconds waiting for ${what}`)
    await worker.request('board.load', { force: true })
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

/** Wait for all detached work observed by the fixture, including any work it starts. */
function waitForBoardWork(): Promise<void> {
  if (!boardWork) throw new Error('No board fixture is mounted')
  return boardWork.wait(WAIT_MS, () => { throw new Error('Timed out waiting for detached work in the board fixture to finish') })
}

/**
 * The run the board records for a start (state/orchestra-runs.json). recordRun writes it just after worker-start
 * returns, so a test that saw the start in the stand-in waits for the record before it reads it or acts on it.
 */
const recordedRun = (dir: string, match: (run: RecordedRun) => boolean) => waitFor(async () => (await readRuns(dir)).find(match))

/** Waits until the board recorded its start of Orca task `taskId` (with the note and pick it sends and keeps first). */
const startRecorded = (dir: string, taskId: string) => recordedRun(dir, (run) => run.taskId === taskId)

/** The reader sees these tasks on the board's Run from its next refresh on (through the stand-in orca in `bin`). */
function boardSees(bin: string, tasks: OrcaTaskRow[]): void {
  writeFileSync(join(bin, 'runs.json'), JSON.stringify({ ok: true, result: { runs: [{ id: 'run_board', objective: 'Orchestra Board' }] } }))
  writeFileSync(join(bin, 'tasks.json'), JSON.stringify({ ok: true, result: { tasks: tasks.map((task) => ({ run_id: 'run_board', ...task })) } }))
}

nodeTest('board.load fits 3000 Done cards by leaving out the oldest groups and board.item still serves their details', (t) => {
  const total = 3000
  const specs: Record<string, string> = {}
  const tasks: Array<OrcaTaskRow & { result?: string; completed_at?: string; run_id?: string; deps?: string }> = []
  const filesModified = ['src/storage/retention-policy.ts', 'src/storage/retention-policy.test.ts', 'docs/storage/configuration.md']
  const subject = 'Retain recent storage records and cover the rollover boundary'
  const body = 'Added a check for the rollover boundary.\n\n## Follow-ups\n- [follow-up] Document the override — Operators need a recovery path for delayed reconciliation.'
  const specName = (name: string) => `worker-${name}.md`
  const key = (name: string) => `spec:worker-${name}`
  const doneTitle = (index: number) => `Retain storage records — ${index}`
  const add = (name: string, title: string, status: string | null, lines = '', reportSubject = subject) => {
    const spec = `# Task: ${title}\n\n**Priority:** P2\n${lines}\n`
    specs[specName(name)] = spec
    if (status) tasks.push({
      id: `task_${name}`, task_title: title, status, spec, created_at: '2026-10-01 08:00:00',
      result: status === 'completed' ? JSON.stringify({ outcome: 'succeeded', subject: reportSubject, body, filesModified }) : undefined
    })
  }
  const linked = ['Reviews', 'Consults', 'Triages'] as const
  const addLinks = (name: string) => {
    for (const link of linked) {
      add(`${name}-${link}`, `${link} for ${name}`, 'completed', `**${link}:** tasks/${specName(name)} (round 1)`, `${link} report for ${name}`)
    }
  }
  const active = [['queued', 'Backlog', null], ['running', 'In Progress', 'dispatched'], ['reported', 'Under Review', 'completed']] as const
  const activeLinks = new Map([
    ['queued', `**Depends on:** tasks/${specName('done-0')}`],
    ['reported', `**Follow-up of:** ${doneTitle(2)}`]
  ])
  for (const [name, , status] of active) {
    add(name, `Work ${name}`, status, activeLinks.get(name))
    if (name === 'running') tasks[tasks.length - 1].deps = JSON.stringify(['task_done-1'])
    addLinks(name)
  }
  const addDone = (index: number) => {
    const name = `done-${index}`
    const date = new Date(Date.UTC(2026, 9, 2, 0, index)).toISOString().slice(0, 16).replace('T', ' ')
    add(name, doneTitle(index), 'completed', [
      `**Follow-up of:** ${index === 0 ? doneTitle(6) : index === 3 ? 'Work running' : index === 7 ? doneTitle(6) : index === 300 ? 'tasks/' + specName('done-7') : 'Improve storage reconciliation'}`,
      ...(index === 4 ? ['**Depends on:** Work running'] : []),
      ...(index === 7 ? [`**Depends on:** ${doneTitle(300)}; Missing storage task`] : []),
      ...(index === total - 1 ? [`**Depends on:** tasks/${specName('done-7')}; Missing storage task`] : []),
      '**From:** Lead (lead), through inbox/',
      '',
      'Keep the recent records and verify that rollover leaves the active record available.',
      '',
      '## Review',
      'Interim — 2026-10-01 09:00 UTC (Reviewer). Check the storage rollover with an interrupted write.',
      `Closed — ${date} UTC (Reviewer). Verified the recovery path and the boundary case.`
    ].join('\n'))
    tasks[tasks.length - 1].completed_at = `${date}:00`
    if (index === 5) tasks[tasks.length - 1].deps = JSON.stringify(['task_running'])
    if (index === 7) tasks[tasks.length - 1].deps = JSON.stringify(['task_done-300'])
    if (index === total - 1) {
      tasks[tasks.length - 1].run_id = 'run_recent_storage'
      tasks[tasks.length - 1].deps = JSON.stringify(['task_done-300', 'task_done-7'])
    }
    if (index % 300 === 0 || index === 3 || index === total - 1) addLinks(name)
  }
  addDone(total - 1)

  return withBoard(specs, async ({ dir, bin, worker }) => {
    boardSees(bin, tasks)
    const small = (await worker.request('board.load', { force: true })) as BoardResult
    assert.ok(small.ok)
    assert.equal(small.snapshot.omittedDone, 0)
    assert.equal(small.snapshot.omittedDoneLinks, undefined)
    assert.equal(small.snapshot.items.length, 16)

    for (let index = total - 2; index >= 0; index--) addDone(index)
    for (const [name, spec] of Object.entries(specs)) writeFileSync(join(dir, 'tasks', name), spec)
    boardSees(bin, tasks)
    const result = (await worker.request('board.load', { force: true })) as BoardResult
    assert.ok(result.ok)
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8')
    const cost = panelCost(result)
    const { items, omittedDone } = result.snapshot
    assert.ok(BOARD_LOAD_BUDGET_BYTES < 1024 * 1024)
    assert.ok(bytes < BOARD_LOAD_BUDGET_BYTES)
    assert.ok(cost.bytes < BOARD_LOAD_BUDGET_BYTES)
    assert.ok(cost.objects <= BOARD_LOAD_BUDGET_OBJECTS)
    assert.ok(BOARD_LOAD_BUDGET_OBJECTS < 10_000)
    assert.ok(omittedDone > 0 && omittedDone < total)
    t.diagnostic(`board.load: ${bytes} JSON bytes, ${cost.bytes} Orca-measured bytes, ${cost.objects} objects, ${omittedDone} of ${total} Done cards left out`)

    const byKey = new Map(items.map((item) => [item.key, item]))
    for (const [name, column] of active) {
      assert.equal(byKey.get(key(name))?.column, column)
      for (const link of linked) assert.equal(byKey.get(key(`${name}-${link}`))?.column, 'Done')
    }
    const activeCardLinks = (name: string) => {
      const card = byKey.get(key(name))
      assert.ok(card)
      return linkedCards(card, items, result.snapshot.renamed, result.snapshot.omittedDoneLinks)
    }
    assert.deepEqual(activeCardLinks('queued').blockedBy.map(({ item }) => item.key), [key('done-0')])
    assert.deepEqual(activeCardLinks('running').blockedBy.map(({ item }) => item.key), [key('done-1')])
    assert.equal(activeCardLinks('reported').followUpOf?.item?.key, key('done-2'))
    assert.deepEqual(activeCardLinks('running').followUps.map(({ item }) => item.key), [key('done-3')])
    assert.deepEqual(activeCardLinks('running').blocks.map(({ item }) => item.key).sort(), [key('done-4'), key('done-5')])
    assert.deepEqual(activeCardLinks('done-0').followUpOf?.omitted, { key: key('done-6'), title: doneTitle(6) })
    assert.equal(activeCardLinks('done-0').followUpOf?.item, null)
    assert.deepEqual(activeCardLinks('done-0').missing, [])
    const newestLinks = activeCardLinks(`done-${total - 1}`)
    assert.deepEqual(newestLinks.omittedBlockedBy, [
      { key: key('done-7'), title: doneTitle(7) },
      { key: key('done-300'), title: doneTitle(300) }
    ])
    assert.deepEqual(newestLinks.missing, ['Missing storage task'])
    assert.equal(newestLinks.followUpOf?.omitted, undefined)
    assert.deepEqual(Object.keys(result.snapshot.omittedDoneLinks?.titles ?? {}).sort(), ['done-300', 'done-6', 'done-7'].map(key))
    const pinned = 6
    for (let index = 0; index < total; index++) {
      const name = `done-${index}`
      const kept = index < pinned || index >= omittedDone + pinned
      assert.equal(byKey.has(key(name)), kept, name)
      if (index % 300 === 0 || index === 3 || index === total - 1) {
        for (const link of linked) assert.equal(byKey.has(key(`${name}-${link}`)), kept, `${name} ${link}`)
      }
    }

    const newest = `done-${total - 1}`
    const card = byKey.get(key(newest))
    assert.deepEqual(
      [card?.key, card?.title, card?.column, card?.label, card?.persona, card?.followUpOf, card?.followUpFrom, card?.taskId, card?.runId],
      [key(newest), doneTitle(total - 1), 'Done', 'Closed', 'worker', 'Improve storage reconciliation', 'Lead (lead), through inbox/', `task_${newest}`, 'run_recent_storage']
    )
    assert.deepEqual(card?.report, { outcome: 'succeeded', subject, body: '', filesModified: [] })
    assert.deepEqual(card.review, { verdict: 'Closed', lines: [] })
    const review = byKey.get(key(`${newest}-Reviews`))
    assert.deepEqual([review?.reviews, review?.reviewRound, review?.status, review?.report?.subject],
      [`tasks/${specName(newest)}`, 1, 'completed', `Reviews report for ${newest}`])
    for (const query of [`task_${newest}`, 'run_recent_storage', `Reviews report for ${newest}`]) {
      const found = boardCards(items, { persona: 'all', priority: 'all', query })
      assert.deepEqual(found.cards.map((item) => item.key), [card.key], query)
      if (query.startsWith('Reviews')) assert.equal(found.foundBy[card.key], review?.key)
    }

    assert.equal(byKey.has(key('done-300')), false)
    for (const itemKey of [key(newest), newestLinks.omittedBlockedBy[1].key]) {
      const { item } = (await worker.request('board.item', { key: itemKey })) as { item: BoardItem }
      assert.equal(item.key, itemKey)
      assert.match(item.brief ?? '', /verify that rollover leaves the active record available/)
      assert.equal(item.rounds?.at(-1)?.report?.body, body)
      assert.deepEqual(item.rounds?.at(-1)?.report?.filesModified, filesModified)
      assert.equal(item.review?.lines.length, 2)
      assert.equal(item.reviewTasks?.[0]?.key, `${itemKey}-Reviews`)
    }

    // A card the load left out still gets where its own links lead on the full board, by the key board.item takes.
    const leftOutKey = key('done-7')
    assert.equal(byKey.has(leftOutKey), false)
    const leftOut = ((await worker.request('board.item', { key: leftOutKey })) as { item: BoardItem }).item
    assert.deepEqual(leftOut.linkTargets, {
      refs: {
        [doneTitle(6)]: { key: key('done-6'), title: doneTitle(6) },
        [doneTitle(300)]: { key: key('done-300'), title: doneTitle(300) }
      },
      deps: { 'task_done-300': { key: key('done-300'), title: doneTitle(300) } }
    }, 'its Follow-up of, a Depends on entry and an Orca dependency each name another left-out card; a title that names none names no target')
    // One link, the same text, written by a shown card and by a left-out card: both resolve it to the same left-out key.
    const sharedRef = `tasks/${specName('done-7')}`
    assert.equal(result.snapshot.omittedDoneLinks?.sources[key(newest)]?.refs?.[sharedRef], key('done-7'))
    const leftOutParent = ((await worker.request('board.item', { key: key('done-300') })) as { item: BoardItem }).item
    assert.equal(leftOutParent.linkTargets?.refs?.[sharedRef]?.key, result.snapshot.omittedDoneLinks?.sources[key(newest)]?.refs?.[sharedRef])
    assert.equal(leftOut.linkTargets?.deps?.['task_done-300']?.key, result.snapshot.omittedDoneLinks?.sources[key(newest)]?.deps?.['task_done-300'])
  }, { agents: [{ id: 'worker', name: 'Worker', role: 'Developer', agent: 'claude', active: true }], board: { reviews: 'ask' } })
})

/** What the reader reads from `worker-list` (the worker's own Orca calls answer from fake.workers). */
function boardSeesWorkers(bin: string, workers: object[]): void {
  writeFileSync(join(bin, 'workers.json'), JSON.stringify({ ok: true, result: { workers } }))
}

const notices = (worker: { posts: readonly { event: string; payload?: unknown }[] }) =>
  worker.posts.filter((entry) => entry.event === 'board.notice').map((entry) => (entry.payload as { message: string }).message)

const reasons = (results: PromiseSettledResult<unknown>[]) => results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => String(result.reason?.message ?? result.reason))
const specArg = (args: string[]) => basename(args[args.indexOf('--spec-file') + 1])
/** The desktop notifications the worker asked Orca to show, in order. */
const shown = (host: ReturnType<typeof boardHost>) => host.callsOf('notifications.show') as Array<{ title: string; body: string }>
const shownBodies = (host: ReturnType<typeof boardHost>) => shown(host).map((entry) => entry.body)
/** The board recorded what it shows as told: from now on a change is news. */
const seeded = (host: ReturnType<typeof boardHost>, dir: string) =>
  waitFor(() => ((host.data().storage.notified as Record<string, { seeded?: boolean }> | undefined)?.[dir]?.seeded ? true : undefined))

test('two Starts of one card at the same moment start one worker; the other says it is already starting', () =>
  withBoard({ 'agent-a-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` }, async ({ fake, worker }) => {
    const move = { key: 'spec:agent-a-build-the-api', to: 'In Progress' as const }
    const results = await Promise.allSettled([worker.request('task.move', move), worker.request('task.move', move)])
    assert.equal(fake.starts.length, 1)
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
    assert.match(reasons(results)[0], /"Build the API" is already (starting|started)/)
    // The board still shows the card in Backlog (the reader has not seen the task); a third Start is refused all the same.
    await assert.rejects(() => worker.request('task.move', move), /"Build the API" is already started: Orca task task_1/)
    assert.equal(fake.starts.length, 1)
  }))

test('an assign and a start of one card at the same moment run one after the other and leave one spec file', () =>
  withBoard(
    {
      'unassigned-write-docs.md': '---\n\n# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n',
      'unassigned-write-tests.md': '---\n\n# Task: Write tests\n\n**Priority:** P2\n\nTests.\n'
    },
    async ({ dir, fake, worker }) => {
      // Assign first: the start waits, follows the rename and starts the renamed spec.
      const docs = await Promise.allSettled([
        worker.request('task.assign', { key: 'spec:unassigned-write-docs', agent: 'agent-a' }),
        worker.request('task.move', { key: 'spec:unassigned-write-docs', to: 'In Progress', agent: 'agent-a' })
      ])
      assert.deepEqual(reasons(docs), [])
      // Start first: it assigns and starts; the assign that waited finds the card started and leaves the file alone.
      const tests = await Promise.allSettled([
        worker.request('task.move', { key: 'spec:unassigned-write-tests', to: 'In Progress', agent: 'agent-a' }),
        worker.request('task.assign', { key: 'spec:unassigned-write-tests', agent: 'agent-a' })
      ])
      assert.equal(tests[0].status, 'fulfilled')
      assert.deepEqual(reasons(tests), ['"Write tests" is already started: Orca task task_2 (dispatched). Orca keeps its own copy of the spec.'])
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-write-docs.md', 'agent-a-write-tests.md'])
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-write-docs.md', 'agent-a-write-tests.md'])
      assert.ok(fake.tasks.every((task) => task.spec?.startsWith('# Agent A\nYou build.\n\n---\n\n# Task: Write')))
      assert.deepEqual((await readRuns(dir)).map((run) => run.key), ['spec:agent-a-write-docs', 'spec:agent-a-write-tests'])
    }
  ))

const renameRaceKey = 'spec:unassigned-write-guide'
const renameRaceSpec = '---\n\n# Task: Write the guide\n\n**Priority:** P2\n\nWrite it.\n'
const renameRaceAgent = { id: 'writer', name: 'Writer', role: 'Technical Writer', agent: 'claude', active: true }

for (const order of ['assign first', 'start first', 'reused old name'] as const) {
  nodeTest(`a request reaching the lock after a rename follows the card (${order})`, (t) =>
    withBoard({ 'unassigned-write-guide.md': renameRaceSpec }, async ({ dir, fake, worker }) => {
      const waiting = deferred()
      const release = deferred()
      const run = CardQueue.prototype.run
      const startFirst = order === 'start first'
      const laterLabel = startFirst ? 'assign' : 'start'
      t.mock.method(CardQueue.prototype, 'run', async function <T>(this: CardQueue, key: Parameters<CardQueue['run']>[0], label: string, job: (lock: CardLock) => Promise<T>): Promise<T> {
        if (label === laterLabel) {
          waiting.resolve()
          await release.promise
        }
        return run.call(this, key, label, job) as Promise<T>
      })
      fake.holds['orchestration task-list'] = waiting.promise
      // Unassign in the Start-first case so a second rename would leave a visibly different filename.
      const assign = () => worker.request('task.assign', { key: renameRaceKey, agent: startFirst ? null : renameRaceAgent.id })
      const start = () => worker.request('task.move', { key: renameRaceKey, to: 'In Progress', agent: renameRaceAgent.id })
      const [first, later] = startFirst ? [start(), assign()] : [assign(), start()]
      const result = Promise.allSettled([first, later])
      const replacement = renameRaceSpec.replace('Write the guide', 'Write another guide')
      const missing = (error: unknown) => error instanceof Error && error.message === `The card ${renameRaceKey} is no longer on the board.`
      try {
        await Promise.race([waiting.promise, later.then(() => { throw new Error('The later request skipped the lock.') })])
        await first
        await assert.rejects(assign, missing)
        if (order === 'reused old name') writeFileSync(join(dir, 'tasks', 'unassigned-write-guide.md'), replacement)
      } finally {
        waiting.resolve()
        release.resolve()
        await result
      }
      assert.deepEqual(reasons(await result), startFirst ? ['"Write the guide" is already started: Orca task task_1 (dispatched). Orca keeps its own copy of the spec.'] : [])
      assert.deepEqual(fake.starts.map(specArg), ['writer-write-guide.md'])
      const files = readdirSync(join(dir, 'tasks')).sort()
      assert.deepEqual(files, order === 'reused old name' ? ['unassigned-write-guide.md', 'writer-write-guide.md'] : ['writer-write-guide.md'])
      if (order === 'reused old name') {
        const reusedFile = join(dir, 'tasks', 'unassigned-write-guide.md')
        const renamedFile = join(dir, 'tasks', 'writer-write-guide.md')
        assert.equal(readFileSync(reusedFile, 'utf8'), replacement)
        const renamedSpec = readFileSync(renamedFile, 'utf8')
        await worker.request('task.priority', { key: renameRaceKey, priority: 'P1' })
        assert.equal(readFileSync(reusedFile, 'utf8'), replacement.replace('**Priority:** P2', '**Priority:** P1'))
        assert.equal(readFileSync(renamedFile, 'utf8'), renamedSpec)
      }
    }, { agents: [renameRaceAgent] }))
}

nodeTest('a request follows a rename completed before its first board read', (t) =>
  withBoard({ 'unassigned-write-guide.md': renameRaceSpec }, async ({ fake, worker }) => {
    const waiting = deferred()
    const release = deferred()
    const request = CardQueue.prototype.request
    let hold = true
    t.mock.method(CardQueue.prototype, 'request', function <T>(this: CardQueue, key: string, run: (target: CardRequest) => Promise<T>): Promise<T> {
      if (key !== renameRaceKey || !hold) return request.call(this, key, run) as Promise<T>
      hold = false
      return request.call(this, key, async (target) => {
        waiting.resolve()
        await release.promise
        return run(target)
      }) as Promise<T>
    })
    const start = worker.request('task.move', { key: renameRaceKey, to: 'In Progress', agent: renameRaceAgent.id })
    try {
      await Promise.race([waiting.promise, start.then(() => { throw new Error('Start skipped the first read.') })])
      await worker.request('task.assign', { key: renameRaceKey, agent: renameRaceAgent.id })
    } finally {
      release.resolve()
      await start
    }
    assert.deepEqual(fake.starts.map(specArg), ['writer-write-guide.md'])
  }, { agents: [renameRaceAgent] }))

nodeTest('Start next follows a rename that its selection read has not seen', (t) =>
  withBoard({ 'unassigned-write-guide.md': renameRaceSpec }, async ({ dir, fake, worker }) => {
    const assigning = deferred()
    const picking = deferred()
    const renamed = deferred()
    const finishAssign = deferred()
    const queuingStart = deferred()
    // Start next's selection read runs while the assign waits to rename; the rename lands just before the start's lock.
    holdAssign(t, { assigning, rename: picking, renamed, finish: finishAssign }, async () => {
      picking.resolve()
      await renamed.promise
      queuingStart.resolve()
    })
    const assign = worker.request('task.assign', { key: renameRaceKey, agent: renameRaceAgent.id })
    let start: Promise<StartNextResult> | undefined
    try {
      await Promise.race([assigning.promise, assign])
      start = startNextOf(worker, [{ key: renameRaceKey, agent: renameRaceAgent.id }])
      await Promise.race([queuingStart.promise, start, assign])
    } finally {
      picking.resolve()
      renamed.resolve()
      finishAssign.resolve()
      await Promise.allSettled([assign, start])
    }
    await assign
    const outcome = await start
    assert.deepEqual(outcome?.notStarted, [])
    assert.deepEqual(outcome?.started, [{ title: 'Write the guide', agent: 'Writer' }])
    assert.deepEqual(fake.starts.map(specArg), ['writer-write-guide.md'])
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['writer-write-guide.md'])
  }, { agents: [renameRaceAgent] }))

nodeTest('a CLI assign follows a rename completed before its first board read', (t) =>
  withBoard({ 'unassigned-write-guide.md': renameRaceSpec }, async ({ dir, fake, worker }) => {
    const starting = deferred()
    const cliRead = deferred()
    const startSettled = deferred()
    const filename = 'assign-guide.json'
    const claim = join(dir, 'requests', 'processing', filename)
    const run = CardQueue.prototype.run
    t.mock.method(CardQueue.prototype, 'run', async function <T>(this: CardQueue, key: Parameters<CardQueue['run']>[0], label: string, job: (lock: CardLock) => Promise<T>): Promise<T> {
      if (label !== 'start') return run.call(this, key, label, job) as Promise<T>
      try {
        return await run.call(this, key, label, async (lock) => {
          starting.resolve()
          await cliRead.promise
          return job(lock)
        }) as T
      } finally {
        startSettled.resolve()
      }
    })
    const read = BoardReader.prototype.read
    let holdRead = true
    t.mock.method(BoardReader.prototype, 'read', async function (this: BoardReader, folder: string) {
      if (holdRead && existsSync(claim)) {
        holdRead = false
        cliRead.resolve()
        await startSettled.promise
      }
      return read.call(this, folder)
    })
    const start = worker.request('task.move', { key: renameRaceKey, to: 'In Progress', agent: renameRaceAgent.id })
    try {
      await Promise.race([starting.promise, start])
      writeRequest(dir, filename, { action: 'assign', task: 'tasks/unassigned-write-guide.md', agent: renameRaceAgent.id })
      const old = new Date(Date.now() - 60_000)
      utimesSync(join(dir, 'requests', filename), old, old)
      await worker.request('board.load', { force: true })
      await waitFor(() => !holdRead || undefined)
    } finally {
      cliRead.resolve()
      await start
    }
    assert.deepEqual(await requestOutcome(worker, dir, filename), {
      ok: false,
      message: '"Write the guide" is already started: Orca task task_1 (dispatched). Orca keeps its own copy of the spec.'
    })
    assert.deepEqual(fake.starts.map(specArg), ['writer-write-guide.md'])
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['writer-write-guide.md'])
  }, { agents: [renameRaceAgent] }))

nodeTest('Start next follows a rename of a ticked card that ended before its first board read', (t) =>
  withBoard({ 'unassigned-write-guide.md': renameRaceSpec }, async ({ dir, fake, worker }) => {
    const assigning = deferred()
    const rename = deferred()
    const renamed = deferred()
    const finishAssign = deferred()
    const readHeld = deferred()
    const releaseRead = deferred()
    holdAssign(t, { assigning, rename, renamed, finish: finishAssign })
    const read = BoardReader.prototype.read
    let holdRead = false
    t.mock.method(BoardReader.prototype, 'read', async function (this: BoardReader, folder: string) {
      if (holdRead) {
        holdRead = false
        readHeld.resolve()
        await releaseRead.promise
      }
      return read.call(this, folder)
    })
    const assign = worker.request('task.assign', { key: renameRaceKey, agent: renameRaceAgent.id })
    await Promise.race([assigning.promise, assign])
    holdRead = true
    const start = startNextOf(worker, [{ key: renameRaceKey, agent: renameRaceAgent.id }])
    await Promise.race([readHeld.promise, start])
    try {
      // The assign renames the ticked card while Start next waits for its first board read.
      rename.resolve()
      await renamed.promise
      finishAssign.resolve()
    } finally {
      releaseRead.resolve()
    }
    const outcome = await start
    await assign
    assert.deepEqual(outcome.notStarted, [])
    assert.deepEqual(outcome.started, [{ title: 'Write the guide', agent: 'Writer' }])
    assert.deepEqual(fake.starts.map(specArg), ['writer-write-guide.md'], 'the renamed spec starts once')
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['writer-write-guide.md'])
  }, { agents: [renameRaceAgent] }))

nodeTest('a CLI start --next follows a rename of a ticked card that ended before its Start next read', (t) =>
  withBoard({ 'unassigned-write-guide.md': renameRaceSpec }, async ({ dir, fake, worker }) => {
    const filename = 'next-guide.json'
    const claim = join(dir, 'requests', 'processing', filename)
    const assigning = deferred()
    const rename = deferred()
    const renamed = deferred()
    const finishAssign = deferred()
    const readHeld = deferred()
    const releaseRead = deferred()
    holdAssign(t, { assigning, rename, renamed, finish: finishAssign })
    const read = BoardReader.prototype.read
    let reads = 0
    let held = false
    let holdRead = false
    t.mock.method(BoardReader.prototype, 'read', async function (this: BoardReader, folder: string) {
      if (existsSync(claim)) reads += 1
      // The request's own read computes the picks; Start next's read behind it is where the rename lands.
      if (holdRead && reads === 2) {
        holdRead = false
        held = true
        readHeld.resolve()
        await releaseRead.promise
      }
      return read.call(this, folder)
    })
    const assign = worker.request('task.assign', { key: renameRaceKey, agent: renameRaceAgent.id })
    await Promise.race([assigning.promise, assign])
    writeRequest(dir, filename, { action: 'next', count: null })
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir, 'requests', filename), old, old)
    holdRead = true
    await worker.request('board.load', { force: true })
    await waitFor(() => (held ? true : undefined))
    try {
      rename.resolve()
      await renamed.promise
      finishAssign.resolve()
    } finally {
      releaseRead.resolve()
    }
    assert.deepEqual(await requestOutcome(worker, dir, filename), { ok: true, message: 'Started "Write the guide" by Writer.' })
    await assign
    assert.deepEqual(fake.starts.map(specArg), ['writer-write-guide.md'], 'the renamed spec starts once')
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['writer-write-guide.md'])
  }, { agents: [renameRaceAgent] }))

nodeTest("a CLI start --next reserves the last board read's cards before its read, so a rename in that window follows", (t) =>
  withBoard({ 'unassigned-write-guide.md': renameRaceSpec }, async ({ dir, fake, worker }) => {
    const filename = 'next-reserved.json'
    const claim = join(dir, 'requests', 'processing', filename)
    const gates = { assigning: deferred(), rename: deferred(), renamed: deferred(), finish: deferred(), settled: deferred() }
    holdAssign(t, gates)
    const read = BoardReader.prototype.read
    let holdRead = true
    let held = false
    const releaseRead = deferred()
    t.mock.method(BoardReader.prototype, 'read', async function (this: BoardReader, folder: string) {
      const result = await read.call(this, folder)
      // The request's own read returns the board it captured before the rename; the assign settles while it is held.
      if (holdRead && existsSync(claim)) {
        holdRead = false
        held = true
        await releaseRead.promise
      }
      return result
    })
    await loadBoard(worker)
    const assign = worker.request('task.assign', { key: renameRaceKey, agent: renameRaceAgent.id })
    await Promise.race([gates.assigning.promise, assign])
    writeRequest(dir, filename, { action: 'next', count: null })
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir, 'requests', filename), old, old)
    await worker.request('board.load', { force: true })
    await waitFor(() => (held ? true : undefined))
    try {
      gates.rename.resolve()
      await gates.renamed.promise
      gates.finish.resolve()
      await gates.settled.promise
    } finally {
      releaseRead.resolve()
    }
    assert.deepEqual(await requestOutcome(worker, dir, filename), { ok: true, message: 'Started "Write the guide" by Writer.' })
    await assign
    assert.deepEqual(fake.starts.map(specArg), ['writer-write-guide.md'])
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['writer-write-guide.md'])
  }, { agents: [renameRaceAgent] }))

test('a start cut off after Orca made the task is not started again, even by a reloaded worker', () =>
  withBoard({ 'agent-a-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` }, async ({ dir, fake, worker }) => {
    const move = { key: 'spec:agent-a-build-the-api', to: 'In Progress' as const }
    fake.cutOff = true
    await assert.rejects(() => worker.request('task.move', move), /cut off/)
    fake.cutOff = false
    assert.equal(fake.tasks.length, 1)
    // Nothing was recorded: the request ended before recordRun.
    assert.deepEqual(await readRuns(dir), [])
    await assert.rejects(() => worker.request('task.move', move), /"Build the API" is already started: Orca task task_1 \(dispatched\)/)
    // A reload loses everything in memory; Orca's task list still says no.
    const reloaded = await mountCheckedWorker(workerModule, { host: boardHost(dir) })
    try {
      await assert.rejects(() => reloaded.request('task.move', move), /already started: Orca task task_1/)
      await assert.rejects(() => reloaded.request('task.assign', { key: 'spec:agent-a-build-the-api', agent: null }), /already started: Orca task task_1.*own copy of the spec/)
    } finally {
      await reloaded.request('board.load', { force: true }).catch(() => undefined)
      await reloaded.deactivate()
    }
    assert.equal(fake.starts.length, 1)
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['agent-a-build-the-api.md'])
  }))

const DONE_SCHEMA = '---\n\n# Task: Design the schema\n\n**Priority:** P2\n\nDesign it.\n\n## Review\nApproved — 2026-11-08 (user via Orchestra Board).\n'
const readySpec = (title: string) => `${HEAD}# Task: ${title}\n\n**Priority:** P1\n**Depends on:** Design the schema\n\n${title}.\n`

test('while the board starts a ready card: a Start answers at once, the agent cannot be renamed, and a card changed meanwhile is not started stale', () => {
  const start = deferred()
  return withBoard(
    { 'design-schema.md': DONE_SCHEMA, 'agent-a-build-a.md': readySpec('Build A'), 'agent-a-build-b.md': readySpec('Build B') },
    async ({ dir, fake, worker }) => {
      // The pass after the first refresh starts one of the two ready cards and is held inside worker-start.
      await waitFor(() => fake.starts.length === 1 || undefined)
      const [first, other] = specArg(fake.starts[0]) === 'agent-a-build-a.md' ? ['a', 'b'] : ['b', 'a']
      const title = (name: string) => `Build ${name.toUpperCase()}`
      await assert.rejects(() => worker.request('task.move', { key: `spec:agent-a-build-${first}`, to: 'In Progress' }), new RegExp(`"${title(first)}" is already starting`))
      await assert.rejects(
        () => worker.request('team.saveAgent', { agent: { id: 'agent-a', name: 'Agent Lead', role: 'Senior Software Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#3b82f6', note: '' }, prompt: '# Agent Lead', create: false }),
        /The board is starting or changing a task\. Rename Agent Lead once it is done/
      )
      // A new name that keeps the ID still rewrites the specs that name the agent, so it waits too.
      await assert.rejects(
        () => worker.request('team.saveAgent', { agent: { id: 'agent-a', name: 'AGENT A', role: 'Senior Software Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#3b82f6', note: '' }, prompt: '# Agent A', create: false }),
        /The board is starting or changing a task\. Rename AGENT A once it is done/
      )
      // The other ready card is unassigned meanwhile; the pass still holds it as it was before the rename.
      await worker.request('task.assign', { key: `spec:agent-a-build-${other}`, agent: null })
      start.resolve()
      await waitFor(() => worker.logs.find((line) => line === `"${title(other)}" changed while this request waited (started or renamed). Refresh the board.`))
      // The next pass sees the card as it is now: ready, with no assignee.
      await waitFor(() => notices(worker).find((message) => message.startsWith(`"${title(other)}" is ready (its dependencies are Done) but has no assignee`)))
      await waitFor(() => notices(worker).includes(`Dependencies done. Started "${title(first)}" by Agent A.`) || undefined)
      assert.deepEqual(notices(worker).filter((message) => /ENOENT|did not start/.test(message)), [])
      assert.equal(fake.starts.length, 1)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), [`agent-a-build-${first}.md`, 'design-schema.md', `unassigned-build-${other}.md`].sort())
    },
    { holds: { 'orchestration worker-start': start.promise } }
  )
})

test("a person's Start while the picker decides an inbox card waits for it, and starts the card when the pick comes to nothing", async () => {
  const jev = deferred()
  let asked = 0
  const signals: Array<AbortSignal | undefined> = []
  const savedFetch = globalThis.fetch
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    asked += 1
    signals.push(init?.signal ?? undefined)
    await jev.promise
    return new Response('{"error":"bad request"}', { status: 400 })
  }) as typeof fetch
  try {
    await withBoard(
      {},
      async ({ dir, fake, worker }) => {
        await waitFor(() => asked > 0 || undefined)
        // The picker's wait for Jev ends by itself (a timeout), so a Start queued behind it does not wait for minutes.
        assert.ok(signals[0] instanceof AbortSignal)
        // The picker may give the card to any agent, so no agent is renamed while it decides.
        await assert.rejects(
          () => worker.request('team.saveAgent', { agent: { id: 'agent-a', name: 'Agent Lead', role: 'Senior Software Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#3b82f6', note: '' }, prompt: '# Agent Lead', create: false }),
          /The board is starting or changing a task\. Rename Agent Lead once it is done/
        )
        const refreshes = worker.host.callsOf('statusBar.update').length
        const start = worker.request('task.move', { key: 'spec:unassigned-write-docs', to: 'In Progress', agent: 'agent-a' })
        // The Start reads the board, then queues behind the picker's job on the card.
        await waitFor(() => worker.host.callsOf('statusBar.update').length > refreshes || undefined)
        await new Promise((resolve) => setTimeout(resolve, 200))
        jev.resolve()
        assert.match(((await start) as { message: string }).message, /^Agent A started on it \(Orca task task_1\)/)
        const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
        assert.match(notice, /Need an assignee: "Write docs" \(Jev could not decide/)
        assert.equal(fake.starts.length, 1)
        assert.deepEqual(readdirSync(join(dir, 'tasks')), ['agent-a-write-docs.md'])
      },
      { board: { picker: 'jev' }, settings: { jevAuto: false }, secrets: { jevToken: 'test-token' }, inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n' } }
    )
  } finally {
    globalThis.fetch = savedFetch
  }
})

test('an inbox card someone started first is reported as already started, not as needing an assignee', () =>
  withBoard(
    {},
    async ({ dir, fake, worker }) => {
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(notice, 'New tasks from inbox/. Already started: "Write docs".')
      assert.ok(worker.logs.some((line) => /^"Write docs" is already started: Orca task task_9 \(dispatched\)/.test(line)))
      assert.equal(fake.starts.length, 0)
      assert.deepEqual(readdirSync(join(dir, 'tasks')), ['unassigned-write-docs.md'])
    },
    {
      board: { picker: 'lead', lead: 'agent-a' },
      inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n**Assignee:** Agent A\n\nDocs.\n' },
      // A person's start made this task a moment ago; the reader does not show it yet.
      tasks: [{ id: 'task_9', spec: '# Agent A\nYou build.\n\n---\n\n# Task: Write docs\n\nDocs.\n', status: 'dispatched', task_title: 'Write docs', created_at: new Date().toISOString().slice(0, 19).replace('T', ' ') }]
    }
  ))

test('a worker that stops (a reload) while a start waits on Orca does not launch it', () => {
  const list = deferred()
  return withBoard({ 'agent-a-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` }, async ({ fake, worker }) => {
    fake.holds['orchestration task-list'] = list.promise
    const before = fake.calls.length
    const start = worker.request('task.move', { key: 'spec:agent-a-build-the-api', to: 'In Progress' })
    await waitFor(() => fake.calls.slice(before).includes('orchestration task-list') || undefined)
    await worker.deactivate()
    list.resolve()
    await assert.rejects(start, /The board reloaded while starting "Build the API", so nothing was started\. Start it again\./)
    assert.equal(fake.starts.length, 0)
  })
})

const TWO_INBOX_TASKS = {
  'a.md': '# Task: Write docs\n\n**Priority:** P2\n**Assignee:** Agent A\n\nDocs.\n',
  'b.md': '# Task: Write tests\n\n**Priority:** P2\n**Assignee:** Agent A\n\nTests.\n'
}

test('the import leaves alone an inbox card a person closed while it started the card before', () => {
  const hold = deferred()
  return withBoard(
    {},
    async ({ dir, fake, worker }) => {
      await waitFor(() => fake.starts.length === 1 || undefined)
      const [first, other] = specArg(fake.starts[0]).includes('docs') ? ['docs', 'tests'] : ['tests', 'docs']
      // The import picks and assigns every new card before it starts any.
      await worker.request('task.move', { key: `spec:agent-a-write-${other}`, to: 'Done', verdict: 'Closed' })
      hold.resolve()
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(notice, `New tasks from inbox/. Started "Write ${first}" by Agent A. Changed on the board meanwhile: "Write ${other}".`)
      assert.equal(fake.starts.length, 1)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), [`agent-a-write-${first}.md`, `agent-a-write-${other}.md`].sort())
      assert.match(readFileSync(join(dir, 'tasks', `agent-a-write-${other}.md`), 'utf8'), /\nClosed — /)
    },
    { board: { picker: 'lead', lead: 'agent-a' }, inbox: TWO_INBOX_TASKS, holds: { 'orchestration worker-start': hold.promise } }
  )
})

test('an inbox card a person assigned again before its start keeps their choice', () => {
  const hold = deferred()
  return withBoard(
    {},
    async ({ dir, fake, worker }) => {
      await waitFor(() => fake.starts.length === 1 || undefined)
      const [first, other] = specArg(fake.starts[0]).includes('docs') ? ['docs', 'tests'] : ['tests', 'docs']
      // The import picks and assigns every new card before it starts any.
      await worker.request('task.assign', { key: `spec:agent-a-write-${other}`, agent: 'agent-archive' })
      hold.resolve()
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(notice, `New tasks from inbox/. Started "Write ${first}" by Agent A. Changed on the board meanwhile: "Write ${other}".`)
      assert.equal(fake.starts.length, 1)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), [`agent-a-write-${first}.md`, `agent-archive-write-${other}.md`].sort())
    },
    {
      board: { picker: 'lead', lead: 'agent-a' },
      agents: [{ id: 'agent-archive', name: 'Agent Archive', role: 'Principal', agent: 'claude', active: true }],
      inbox: TWO_INBOX_TASKS,
      holds: { 'orchestration worker-start': hold.promise }
    }
  )
})

test('closing a card while it starts is refused as already started, and the spec gets no Closed line', () => {
  const hold = deferred()
  return withBoard({ 'agent-a-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` }, async ({ dir, fake, worker }) => {
    fake.holds['orchestration worker-start'] = hold.promise
    const start = worker.request('task.move', { key: 'spec:agent-a-build-the-api', to: 'In Progress' })
    await waitFor(() => fake.starts.length === 1 || undefined)
    const close = worker.request('task.move', { key: 'spec:agent-a-build-the-api', to: 'Done', verdict: 'Closed' })
    hold.resolve()
    await start
    await assert.rejects(close, /"Build the API" is already started: Orca task task_1 \(dispatched\)/)
    assert.ok(!/Closed/.test(readFileSync(join(dir, 'tasks', 'agent-a-build-the-api.md'), 'utf8')))
    assert.equal(fake.starts.length, 1)
  })
})

test('a board that cannot be read during the import leaves the next card needing an assignee, not changed by a person; a later pass starts it', () => {
  const hold = deferred()
  return withBoard(
    {},
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => fake.starts.length === 1 || undefined)
      const other = specArg(fake.starts[0]).includes('docs') ? 'tests' : 'docs'
      // Nobody touches the other card; Orca's CLI fails for a moment, so the reader cannot read the board.
      writeFileSync(join(bin, 'fail.flag'), '')
      hold.resolve()
      const post = await waitFor(() => worker.posts.find((entry) => entry.event === 'board.notice' && (entry.payload as { message: string }).message.startsWith('New tasks from inbox/.')))
      const { message, tone } = post.payload as { message: string; tone: string }
      rmSync(join(bin, 'fail.flag'))
      assert.equal(tone, 'warning', message)
      assert.ok(message.includes(`Need an assignee: "Write ${other}"`), message)
      assert.ok(!message.includes('Changed on the board meanwhile'), message)
      // The lead's pick still stands, so a pass after a later refresh gives the card its worker (retryPicks).
      assert.equal(
        await refreshUntil(worker, () => notices(worker).find((entry) => entry.startsWith('Tasks from inbox/ have their worker.'))),
        `Tasks from inbox/ have their worker. Started "Write ${other}" by Agent A.`
      )
      assert.equal(fake.starts.length, 2)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-write-docs.md', 'agent-a-write-tests.md'])
    },
    { readThroughCli: true, board: { picker: 'lead', lead: 'agent-a' }, inbox: TWO_INBOX_TASKS, holds: { 'orchestration worker-start': hold.promise } }
  )
})

test('a start in a new branch is refused while the checkout has uncommitted work; once it is committed, the worktree is made and the spec keeps the worker in it', () =>
  withBoard(
    { 'agent-a-ship-it.md': `${HEAD}# Task: Ship it\n\n**Priority:** P1\n\nShip it.\n` },
    async ({ dir, fake, worker }) => {
      const repo = dirname(dir)
      const spec = join(dir, 'tasks', 'agent-a-ship-it.md')
      mkdirSync(join(repo, 'src'))
      writeFileSync(join(repo, 'src', 'timing.ts'), 'export {}\n')
      writeFileSync(join(repo, 'README.md'), '# Repo 1.0.0\n')
      const move = { key: 'spec:agent-a-ship-it', to: 'In Progress' as const }
      await assert.rejects(() => worker.request('task.move', move), (error: unknown) => {
        const { message } = error as Error
        assert.match(message, /uncommitted changes in 2 files \(README\.md \(modified\), src\/timing\.ts \(untracked\)\)/)
        assert.match(message, /Commit them, or run the task in the current checkout \(Settings → Board → Where tasks run, or a \*\*Branch:\*\* current line in the spec\), then start it again\.$/)
        return true
      })
      assert.ok(!fake.calls.includes('worktree create'), 'no worktree or branch')
      assert.equal(fake.worktrees.length, 1)
      assert.equal(fake.starts.length, 0)
      assert.ok(!/\*\*(Branch|Worktree):\*\*/.test(readFileSync(spec, 'utf8')), 'the spec is as it was')

      git(repo, 'add', '.')
      git(repo, 'commit', '-q', '-m', 'the 1.0.0 work')
      await worker.request('task.move', move)
      assert.equal(fake.calls.filter((call) => call === 'worktree create').length, 1)
      const start = fake.starts[0]
      assert.equal(start[start.indexOf('--worktree') + 1], 'branch:orchestra/agent-a-ship-it')
      assert.ok(
        fake.tasks[0].spec?.includes(`**Priority:** P1\n**Branch:** orchestra/agent-a-ship-it\n**Worktree:** work only in the current folder, this task's worktree. Do not edit the team's checkout (${repo}).\n`),
        fake.tasks[0].spec ?? ''
      )
    },
    { board: { branch: 'new' }, git: true }
  ))

test('a rework leaves the spec Orca copied at the start of the file, so the card keeps both rounds', () => {
  // A spec as a first start in its own worktree left it before the Worktree line existed: a Branch line only.
  const started = `${HEAD}# Task: Ship it\n\n**Priority:** P1\n**Branch:** orchestra/agent-a-ship-it\n\nShip it.\n`
  return withBoard(
    { 'agent-a-ship-it.md': started },
    async ({ dir, bin, fake, worker }) => {
      const round1: OrcaTaskRow = { id: 'task_1', spec: started, status: 'completed', task_title: 'Ship it', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      const before = fake.calls.length
      const reply = (await worker.request('task.move', { key: 'spec:agent-a-ship-it', to: 'In Progress', note: 'Fix it.' })) as { message: string }
      assert.equal(reply.message, 'Agent A starts again (Orca task task_2).')
      const text = readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      // A spec started before the board wrote the commit paragraph gets it after the brief; what Orca copied stays the
      // start of the file.
      const above = text.slice(0, text.indexOf('\n\n## Review'))
      assert.ok(above.startsWith(`${started.trimEnd()}\n\n## Consults and commits\n`), 'the text Orca copied is as it was, then the section')
      assert.equal(rulesOf(text), 1)
      const start = fake.starts[0]
      assert.equal(start[start.indexOf('--worktree') + 1], 'branch:orchestra/agent-a-ship-it')
      assert.ok(!fake.calls.slice(before).includes('worktree list'), 'a rework neither makes a worktree nor reads the branches')
      assert.deepEqual(
        tasksOfSpec(fake.tasks, text).map((task) => task.id),
        ['task_1', 'task_2']
      )
    },
    { board: { branch: 'new' } }
  )
})

const TASK_A = '# Agent A\nYou build.\n\n---\n\n# Task: Ship it\n\n**Priority:** P1\n**Reviewer:** agent-b\n**Branch:** orchestra/agent-a-ship-it\n\nShip it.\n'
const TASK_A_KEY = 'spec:agent-a-ship-it'
/** The board started Agent A on round 1 an hour ago (state/orchestra-runs.json), as dispatch ctx_task_1. */
const ROUND_1_RUN: RecordedRun = { runId: 'run_board', taskId: 'task_1', dispatchId: 'ctx_task_1', key: TASK_A_KEY, agent: 'agent-a', kind: 'work', startedAt: new Date(Date.now() - 3_600_000).toISOString() }
const taskA = (id: string): OrcaTaskRow => ({ id, spec: TASK_A, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' })
const openShow = (taskId: string, terminal: string) => ({ taskId, terminal, terminalState: 'retained', liveness: 'live', state: 'succeeded' })
/** A worker finishes its Orca task with a report (what the reader reads as the task's result). */
const finish = (task: OrcaTaskRow, subject = 'Done', body = 'All done.') => Object.assign(task, { status: 'completed', result: JSON.stringify({ outcome: 'succeeded', subject, body, filesModified: [] }) })
const flagOf = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const taskACard = async (worker: MountedWorker) => {
  const result = (await worker.request('board.load', { force: true })) as BoardResult
  assert.ok(result.ok)
  return result.snapshot.items.find((item) => item.key === TASK_A_KEY)
}
/**
 * The card's Next step as the details build it: the snapshot's pending hand-backs, the round's review card and the
 * details' lead's triage (detail-dialog.tsx).
 */
async function cardStep(worker: MountedWorker, key = TASK_A_KEY) {
  const result = (await worker.request('board.load', { force: true })) as BoardResult
  assert.ok(result.ok)
  const item = result.snapshot.items.find((entry) => entry.key === key)
  assert.ok(item)
  // board.item's answer as the panel types it (board.load sends the same item type).
  const opened = await worker.request('board.item', { key })
  const detail = (opened as { item: BoardItem }).item
  const review = item.reviewer ? result.snapshot.items.find((entry) => entry.key === item.reviewer?.key) ?? detail.reviewTasks?.find((entry) => entry.key === item.reviewer?.key) ?? null : null
  const { triage } = cardReviewStatus({ ...item, review: detail.review ?? item.review }, detail.triageTasks, { ...result.snapshot, reviewTasks: detail.reviewTasks })
  const step = nextStep({
    item, board: result.snapshot.board, agents: result.snapshot.agents, decision: undefined, renamed: result.snapshot.renamed,
    items: result.snapshot.items, review, sendBackPending: result.snapshot.pendingSendBacks.includes(key), triage
  })
  return { snapshot: result.snapshot, item, detail, step }
}
/** The pair's Changes requested and Rework lines the spec holds, in order. */
const handBackPairs = (text: string) => text.split('\n').filter((line) => /^(Changes requested|Rework) — /.test(line))
const sendBackNotices = (worker: { posts: readonly { event: string; payload?: unknown }[] }) => notices(worker).filter((message) => message.startsWith('Review sent back by itself'))

test("with the worker's terminal open, Changes requested starts the rework in that terminal, and the card shows the next round", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      fake.shows.ctx_task_1 = openShow('task_1', 'term_agent_a')
      await worker.request('board.load', { force: true })
      const reply = (await worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', note: 'Wrap the header.' })) as { message: string }
      assert.equal(reply.message, 'Agent A continues in the same session (Orca task task_2).')
      assert.equal(fake.starts.length, 1)
      const start = fake.starts[0]
      assert.equal(flagOf(start, '--terminal'), 'term_agent_a')
      assert.equal(flagOf(start, '--worktree'), 'branch:orchestra/agent-a-ship-it', "the terminal's worktree")
      for (const name of ['--agent', '--model', '--effort']) assert.ok(!start.includes(name), `no ${name} with an open terminal`)
      const text = readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      assert.match(text, /\nChanges requested — \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(user via Orchestra Board\)\. Wrap the header\.\n/)
      assert.match(text, /\nRework — .+ \(user via Orchestra Board\)\. Agent A continues with the changes above: amend the task's commit, add no commit\.\n/)
      assert.equal((await readRuns(dir)).at(-1)?.dispatchId, 'ctx_task_2', 'the new round is recorded with its dispatch')

      boardSees(bin, fake.tasks)
      const card = await taskACard(worker)
      assert.equal(card?.taskId, 'task_2')
      assert.deepEqual(card?.olderTaskIds, ['task_1'], 'round 2 on the card')
      assert.equal(card?.column, 'In Progress')
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviews: 'ask' }, runs: [ROUND_1_RUN] }
  ))

test("with the worker's terminal closed, Changes requested starts a new worker as before", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ bin, fake, worker }) => {
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      fake.shows.ctx_task_1 = { ...openShow('task_1', 'term_agent_a'), terminalState: 'released' }
      await worker.request('board.load', { force: true })
      const reply = (await worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', note: 'Wrap the header.' })) as { message: string }
      assert.equal(reply.message, 'Agent A starts again (Orca task task_2).')
      const start = fake.starts[0]
      assert.equal(flagOf(start, '--agent'), 'claude')
      assert.ok(!start.includes('--terminal'))
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviews: 'ask' }, runs: [ROUND_1_RUN] }
  ))

test('when Orca refuses the open terminal and makes no task, a new worker starts instead', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ bin, fake, worker }) => {
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      fake.shows.ctx_task_1 = openShow('task_1', 'term_agent_a')
      const base = fakeOrca(fake)
      const refused: string[][] = []
      setOrcaRunner(async (args, env, ms) => {
        if (args[1] === 'worker-start' && args.includes('--terminal')) {
          refused.push(args)
          throw new OrcaError('The terminal is being released.', { code: 'terminal_releasing' })
        }
        return base(args, env, ms)
      })
      await worker.request('board.load', { force: true })
      const reply = (await worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', note: 'Wrap the header.' })) as { message: string }
      assert.equal(refused.length, 1)
      assert.equal(reply.message, 'Agent A starts again (Orca task task_2).')
      assert.equal(fake.starts.length, 1)
      assert.equal(flagOf(fake.starts[0], '--agent'), 'claude')
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviews: 'ask' }, runs: [ROUND_1_RUN] }
  ))

test("with Review rounds 1, a review that asks for changes goes back once and the rework waits for the person without another review; the person's Send back is reviewed and not counted", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker, host }) => {
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      // Round 1 reported: its review starts by itself (Start reviews: automatically, the spec names Agent B).
      await refreshUntil(worker, () => fake.tasks.length === 2 || undefined)
      await startRecorded(dir, fake.tasks[1].id)
      assert.equal(specArg(fake.starts[0]), 'agent-b-review-ship-it.md')
      await seeded(host, dir)

      // The review asks for changes: round 1's rework goes back to Agent A by itself.
      finish(fake.tasks[1], 'Request changes: the header wraps', '1. Wrap the header.')
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => fake.tasks.length === 3 || undefined)
      await startRecorded(dir, fake.tasks[2].id)
      assert.equal(specArg(fake.starts[1]), 'agent-a-ship-it.md')

      // Agent A reports round 2: the rounds are used, so no review starts and the card waits for the person.
      finish(fake.tasks[2])
      boardSees(bin, fake.tasks)
      await settle(worker)
      assert.equal(fake.starts.length, 2, 'the review and the rework, nothing more')
      // Finished work and reviews is off below: the held report shows because it waits for you too.
      const said = 'Ship it: Agent A finished round 2; review rounds used (1 of 1), it waits for you'
      await waitFor(() => shownBodies(host).find((body) => body === said))
      assert.ok(notices(worker).includes(said), 'the toast says it too')
      const result = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(result.ok)
      const held = result.snapshot.items.find((item) => item.key === TASK_A_KEY)
      assert.ok(held)
      const hold = roundsUsedHold(held, result.snapshot.board.reviewRounds)
      assert.ok(hold, 'the card is held')
      assert.equal(roundsHoldText(hold), "Reworked after Agent B's review of round 1; not reviewed again (Review rounds: 1)")
      assert.ok(cardsNeedingYou(result.snapshot).some((entry) => entry.item.key === TASK_A_KEY), 'it counts as waiting for you')
      // Approve & merge may run: the card has a Merge section.
      const merge = (await worker.request('task.mergeStatus', { key: TASK_A_KEY })) as { view: MergeView | null }
      assert.ok(merge.view, 'the Merge section shows')

      // The person sends it back: the board reviews that rework as Start reviews says, and the round is not counted.
      await worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', note: 'Polish the copy.' })
      assert.equal(fake.starts.length, 3)
      finish(fake.tasks[3])
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => fake.tasks.length === 5 || undefined)
      await startRecorded(dir, fake.tasks[4].id)
      assert.equal(specArg(fake.starts[3]), 'agent-b-review-ship-it-r3.md', 'round 2 was not reviewed while it went back')
      // That review asks for changes: the rounds are used up, so the card waits for the person.
      finish(fake.tasks[4], 'Request changes: one more thing', '1. One more thing.')
      boardSees(bin, fake.tasks)
      await settle(worker)
      assert.equal(fake.starts.length, 4)
      assert.equal((spec().match(/^Changes requested — .+ \(Agent B via Orchestra Board\)/gm) ?? []).length, 1)
      assert.equal(sendBackNotices(worker).length, 1)
      assert.equal((await taskACard(worker))?.column, 'Under Review')
      // Its review asks for changes with the rounds used: the card waits for you, and both bars count it.
      const waiting = 'Ship it: Agent B requests changes; review rounds used (1 of 1), it waits for you'
      await waitFor(() => shownBodies(host).find((body) => body === waiting))
      const after = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(after.ok)
      const why = 'review asks for changes, review rounds used: send back or decide'
      assert.ok(cardsNeedingYou(after.snapshot).some((entry) => entry.item.key === TASK_A_KEY && entry.why === why), 'the status bar counts it')
      assert.deepEqual(cardsReviewChanges(after.snapshot).map((entry) => entry.item.key), [TASK_A_KEY], 'the decisions bar reads the same card')
      await waitFor(() => {
        const bar = (host.callsOf('statusBar.update') as Array<{ text: string; tooltip: string }>).at(-1)
        return bar?.text === 'Orchestra · 1 need you' && /review asks for changes, review rounds used: send back or decide/.test(bar.tooltip) ? true : undefined
      })
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviewRounds: 1 }, runs: [ROUND_1_RUN], settings: { notifyResults: false } }
  ))

test('a send-back whose worker start failed is retried, not counted as a review left with changes', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => fake.tasks.length === 2 || undefined)
      await startRecorded(dir, fake.tasks[1].id)
      // The review asks for changes, and Orca cannot start the rework: the hand-back is written and only its start is left.
      fake.failStart = 'Orca could not open a terminal.'
      finish(fake.tasks[1], 'Request changes: the header wraps', '1. Wrap the header.')
      boardSees(bin, fake.tasks)
      // The hand-back's two entries go in one write (appendReviewPair), then the spec gets its "Consults and commits"
      // section when it lacks one (reworkRules in src/worker.ts). Each write is whole, so a read sees the spec before
      // or after each write, never an empty one: wait for both entries, then read once.
      const handBackWritten = () => {
        const text = spec()
        const asked = text.lastIndexOf('Changes requested — ')
        return asked >= 0 && text.lastIndexOf('Rework — ') > asked ? true : undefined
      }
      await waitFor(handBackWritten, WAIT_MS, "the hand-back's Changes requested and Rework entries")
      const result = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(result.ok)
      assert.deepEqual(result.snapshot.pendingSendBacks, [TASK_A_KEY], 'the snapshot names the pending hand-back')
      assert.deepEqual(cardsReviewChanges(result.snapshot), [], 'the decisions bar does not count it')
      assert.ok(!cardsNeedingYou(result.snapshot).some((entry) => entry.item.key === TASK_A_KEY), 'the status bar does not count it')
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

test('with Review rounds 2, the card gets two reviews and two reworks by itself, then waits for the person without a third review', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      fake.shows.ctx_task_1 = openShow('task_1', 'term_agent_a')
      fake.shows.ctx_task_2 = openShow('task_2', 'term_agent_b')
      // Each wait finds its start by what it starts, the Orca task with that spec, not by how many tasks there are: on a
      // busy machine a start too many would be read in its place. The count of starts is asserted after each one. The
      // fake makes one task per start, in order, after the card's first round (task_1): fake.made[i - 1] made fake.tasks[i].
      // A wait that times out and a start count that is off both list Orca's tasks, so a start too many is named.
      const orcaTasks = () =>
        fake.tasks
          .map((row, index) => {
            const kind = row.spec?.match(/^\*\*Reviews:\*\* .+$/m)?.[0] ?? `${(row.spec?.match(/^Rework — /gm) ?? []).length} rework lines`
            return `${row.id}: ${kind}${index > 0 && fake.made[index - 1] ? ` (started with ${specArg(fake.made[index - 1])})` : ''}`
          })
          .join('; ')
      const startCount = (expected: number, what: string) => assert.equal(fake.starts.length, expected, `${what}; Orca's tasks: ${orcaTasks()}`)
      const startOf = async (what: string, matches: (taskSpec: string) => boolean) => {
        const task = await refreshUntil(worker, () => fake.tasks.slice(1).find((row) => matches(row.spec ?? ''))).catch(() => {
          throw new Error(`The board did not start ${what} within ${WAIT_MS / 1000} seconds. Orca's tasks: ${orcaTasks()}`)
        })
        await startRecorded(dir, task.id)
        return { task, args: fake.made[fake.tasks.indexOf(task) - 1] }
      }
      const reviewOf = (round: number) => (taskSpec: string) => taskSpec.includes(`**Reviews:** tasks/agent-a-ship-it.md (round ${round})`)
      const rework = (count: number) => (taskSpec: string) => !taskSpec.includes('**Reviews:**') && (taskSpec.match(/^Rework — /gm) ?? []).length === count

      // Round 1 reported: its review starts by itself.
      const review1 = await startOf("Agent B's review of round 1", reviewOf(1))
      startCount(1, 'one review')
      assert.equal(specArg(review1.args), 'agent-b-review-ship-it.md')

      // Round 1's review asks for changes: Agent A gets them in its open session.
      finish(review1.task, 'Request changes: the header wraps', '1. Wrap the header.\n2. Add a test.')
      boardSees(bin, fake.tasks)
      const rework1 = await startOf("Agent A's first rework", rework(1))
      startCount(2, 'a review and a rework')
      assert.equal(specArg(rework1.args), 'agent-a-ship-it.md')
      assert.equal(flagOf(rework1.args, '--terminal'), 'term_agent_a')
      assert.match(
        spec(),
        /\nChanges requested — .+ \(Agent B via Orchestra Board\)\. Agent B's review of round 1:\n {2}Request changes: the header wraps\n {2}1\. Wrap the header\.\n {2}2\. Add a test\.\nRework — .+ \(Agent B via Orchestra Board\)\. Agent A continues with the changes above: amend the task's commit, add no commit\.\n/
      )
      await waitFor(() => sendBackNotices(worker)[0])
      assert.equal(sendBackNotices(worker)[0], `Review sent back by itself: "Ship it": Agent A continues in the same session (Orca task ${rework1.task.id}).`)

      // Round 2 reports: its review starts by itself, by Agent B in its open session, and reviews round 2.
      finish(rework1.task)
      boardSees(bin, fake.tasks)
      const review2 = await startOf("Agent B's review of round 2", reviewOf(2))
      startCount(3, 'two reviews and a rework')
      assert.equal(flagOf(review2.args, '--terminal'), 'term_agent_b')
      assert.match(review2.task.spec ?? '', /\*\*Reviews:\*\* tasks\/agent-a-ship-it\.md \(round 2\)/)
      boardSees(bin, fake.tasks)
      const reviewed = await taskACard(worker)
      assert.equal(reviewed?.reviewer?.round, 2, 'the next review links to the new round')

      // Approve with changes goes back too: the second automatic round.
      finish(review2.task, 'Approve with changes: one nit', 'Rename the helper.')
      boardSees(bin, fake.tasks)
      const rework2 = await startOf("Agent A's second rework", rework(2))
      startCount(4, 'two reviews and two reworks')
      assert.equal(specArg(rework2.args), 'agent-a-ship-it.md')

      // Round 3 reports the second rework: the two rounds are used up, so no third review starts and the card waits.
      finish(rework2.task)
      boardSees(bin, fake.tasks)
      await settle(worker)
      startCount(4, 'two reviews and two reworks')
      assert.equal((spec().match(/^Changes requested — .+ \(Agent B via Orchestra Board\)/gm) ?? []).length, 2)
      assert.equal((spec().match(/^Rework — /gm) ?? []).length, 2)
      assert.ok(!/^(Merged|Approved) — /m.test(spec()), 'no round writes a verdict')
      const card = await taskACard(worker)
      assert.equal(card?.column, 'Under Review')
      assert.notEqual(card?.reviewer?.round, 3, 'round 3 has no review')
      const hold = card ? roundsUsedHold(card, 2) : null
      assert.ok(hold)
      assert.equal(roundsHoldText(hold), "Reworked after Agent B's review of round 2; not reviewed again (Review rounds: 2)")
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviewRounds: 2 }, runs: [ROUND_1_RUN] }
  ))

test('with Start reviews ask and Review rounds 2, the rework of a review the board sent back by itself is told as starting its review, not as waiting for a reviewer', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker, host }) => {
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await seeded(host, dir)
      // Round 1 waits for the person's pick (Start reviews: ask): the person starts Agent B's review.
      await worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })
      await startRecorded(dir, fake.tasks[1].id)

      // The review asks for changes: round 1's rework goes back to Agent A by itself.
      finish(fake.tasks[1], 'Request changes: the header wraps', '1. Wrap the header.')
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => fake.tasks.length === 3 || undefined)
      await startRecorded(dir, fake.tasks[2].id)
      assert.equal(specArg(fake.starts[1]), 'agent-a-ship-it.md')

      // Agent A reports round 2: the board reviews it by itself, so the report says the review starts.
      finish(fake.tasks[2])
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => fake.tasks.length === 4 || undefined)
      assert.equal(specArg(fake.starts[2]), 'agent-b-review-ship-it-r2.md', "Agent B reviews round 2")
      const said = 'Ship it: Agent A finished round 2; the review starts'
      await waitFor(() => shownBodies(host).find((body) => body === said))
      await settle(worker)
      assert.ok(!shownBodies(host).some((body) => body.includes('waits for a reviewer')), 'no report says it waits for a reviewer')
      assert.ok(!shownBodies(host).some((body) => body.includes('pick a reviewer')), 'no notice asks for a reviewer')
      assert.ok(!notices(worker).some((message) => message.includes('waits for a reviewer') || message.includes('pick a reviewer')), 'nor does a toast')
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviews: 'ask', reviewRounds: 2 }, runs: [ROUND_1_RUN] }
  ))

test("a review the board sent back is not sent back again by a read older than the rework's start, even once Orca shows the rework finished", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => fake.tasks.length === 2 || undefined)
      await startRecorded(dir, fake.tasks[1].id)
      finish(fake.tasks[1], 'Request changes: the header wraps', '1. Wrap the header.')
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => fake.tasks.length === 3 || undefined)
      await startRecorded(dir, fake.tasks[2].id)
      assert.equal(specArg(fake.starts[1]), 'agent-a-ship-it.md')

      // Orca shows round 2 finished, but the board's reads do not show round 2 yet: each still has round 1, its
      // review and the hand-back's lines, as a read made before the start does. Refreshes retry what they tried.
      finish(fake.tasks[2])
      await settle(worker)
      assert.equal(fake.starts.length, 2, 'the rework started once')
      assert.equal((spec().match(/^Rework — /gm) ?? []).length, 1)
      assert.ok(!notices(worker).some((message) => message.startsWith('The review of "Ship it" did not go back')), 'nothing to warn about')

      // Once the board sees round 2, it waits for the person (Review rounds 1).
      boardSees(bin, fake.tasks)
      await settle(worker)
      assert.equal(fake.starts.length, 2)
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

test('an automatic round whose start Orca could not make is tried again with no second pair of lines and no round used', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      const base = fakeOrca(fake)
      let down = true
      setOrcaRunner(async (args, env, ms) => {
        if (down && args[1] === 'worker-start' && args.some((arg) => arg.endsWith('agent-a-ship-it.md'))) throw new Error('Orca is not reachable.')
        return base(args, env, ms)
      })
      await worker.request('board.load', { force: true })
      await worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })
      finish(fake.tasks[1], 'Request changes: the header wraps', '1. Wrap the header.')
      boardSees(bin, fake.tasks)
      // Refreshes until a pass has seen the review and tried its start. Orca stays unreachable meanwhile, so a pass
      // this wait starts tries the hand-back again; only the start fails, and the pair goes in once.
      await refreshUntil(worker, () => notices(worker).find((message) => message.includes('did not go back to its worker')), 'the failed start to be told')
      assert.equal(fake.starts.length, 1, 'only the review: the start failed')
      assert.equal((spec().match(/^Changes requested — /gm) ?? []).length, 1)

      // A later refresh starts Agent A only: the lines are there already, and they do not use up the one round.
      down = false
      await refreshUntil(worker, () => fake.tasks.length === 3 || undefined, 'the rework to start')
      await refreshUntil(worker, async () => (await readRuns(dir)).find((run) => run.taskId === fake.tasks[2]?.id), 'the board to record the rework start')
      assert.equal(specArg(fake.starts[1]), 'agent-a-ship-it.md')
      assert.equal((spec().match(/^Changes requested — /gm) ?? []).length, 1)
      assert.equal((spec().match(/^Rework — /gm) ?? []).length, 1)
      await refreshUntil(worker, () => sendBackNotices(worker)[0], 'the board to tell that the review was sent back')
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

test('two passes over one review whose start Orca could not make write one pair of lines and start the worker once', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      const base = fakeOrca(fake)
      let down = true
      let holdTaskList = false
      let held = false
      const release = deferred()
      setOrcaRunner(async (args, env, ms) => {
        if (holdTaskList && args[1] === 'task-list') {
          held = true
          await release.promise
        }
        if (down && args[1] === 'worker-start' && args.some((arg) => arg.endsWith('agent-a-ship-it.md'))) {
          down = false
          throw new Error('Orca is not reachable.')
        }
        return base(args, env, ms)
      })
      await worker.request('board.load', { force: true })
      await worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })
      // The review's own refresh starts a pass that read the board before the review finished. Let it end: otherwise
      // the hold below can stop that pass in its review step instead of the hand-back, and the load that asks for one
      // more turn is used up by the turn that then plans the hand-back.
      await waitForBoardWork()
      finish(fake.tasks[1], 'Request changes: the header wraps', '1. Wrap the header.')
      boardSees(bin, fake.tasks)

      // The pass that sees the review stops in Orca's task list, before it writes the hand-back. A refresh then reads
      // the board without those lines and asks the pass for one more turn: both turns plan from that same read.
      holdTaskList = true
      await worker.request('board.load', { force: true })
      try {
        await waitFor(() => (held ? true : undefined), WAIT_MS, "the pass to stop in Orca's task list")
        await worker.request('board.load', { force: true })
      } finally {
        holdTaskList = false
        release.resolve()
      }

      // The first turn writes the pair and its start fails; the second starts the worker with the pair in once. The
      // second turn is already queued by the pass itself (a refresh asked for it), so a passive wait sees it without
      // reading the board again: a refresh would replace the read both turns plan from, which is what this checks.
      await waitFor(() => (fake.tasks.length === 3 ? true : undefined), WAIT_MS, "the pass's second turn to start the worker")
      await refreshUntil(worker, async () => (await readRuns(dir)).find((run) => run.taskId === fake.tasks[2]?.id), 'the board to record the rework start')
      assert.equal(fake.starts.filter((args) => args.some((arg) => arg.endsWith('agent-a-ship-it.md'))).length, 1, 'the worker started once')
      assert.equal(fake.starts.length, 2, 'the review and that one start')
      assert.equal((spec().match(/^Changes requested — /gm) ?? []).length, 1)
      assert.equal((spec().match(/^Rework — /gm) ?? []).length, 1)
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

test("the person's same-note Send back after a failed start keeps one pair for that round", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      const note = 'Add a test for the retry.'
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      await worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', note: 'Handle the timeout.' })
      await startRecorded(dir, fake.tasks[1].id)
      finish(fake.tasks[1])
      boardSees(bin, fake.tasks)

      fake.failStart = 'Orca is not reachable.'
      await assert.rejects(() => worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', note }), /not reachable/)
      assert.equal(fake.made.length, 1, 'only round 2 started')
      assert.equal((spec().match(/^Changes requested — /gm) ?? []).length, 2, 'one pair per Send back so far')
      const failedAt = [...spec().matchAll(/^Rework — (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC/gm)].at(-1)?.[1]
      assert.ok(failedAt)
      // Put round 2's launch in the same recorded minute as the failed hand-back, even across a clock-minute boundary.
      fake.tasks[1].created_at = `${failedAt}:01`
      boardSees(bin, fake.tasks)

      fake.failStart = undefined
      await worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', note })
      await startRecorded(dir, fake.tasks[2].id)
      assert.equal(fake.made.length, 2, 'only one worker started for the repeated Send back')
      assert.equal((spec().match(/^Changes requested — /gm) ?? []).length, 2, 'only one Changes requested per round')
      assert.equal((spec().match(/^Rework — /gm) ?? []).length, 2, 'only one Rework per round')
      assert.equal((spec().match(/Add a test for the retry\./g) ?? []).length, 1)
    },
    { agents: [AGENT_A], board: { picker: 'lead', lead: 'agent-a', reviews: 'ask' }, runs: [ROUND_1_RUN] }
  ))

test('two Send backs with the same note on consecutive rounds write a pair of lines each', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      const note = 'Address the review findings.'
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', note })
      await refreshUntil(worker, () => fake.tasks.length === 2 || undefined, 'round 2 to start')
      await refreshUntil(worker, async () => (await readRuns(dir)).find((run) => run.taskId === fake.tasks[1]?.id), 'the board to record the first send back')

      // Round 2 reports: the card is Under Review again, and the person sends it back with the same note.
      finish(fake.tasks[1], 'Done: the findings are addressed', 'Both items are fixed.')
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, async () => ((await taskACard(worker))?.column === 'Under Review' ? true : undefined), 'round 2 to be under review')
      await worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', note })
      await refreshUntil(worker, () => fake.tasks.length === 3 || undefined, 'round 3 to start')
      await refreshUntil(worker, async () => (await readRuns(dir)).find((run) => run.taskId === fake.tasks[2]?.id), 'the board to record the second send back')

      assert.equal(fake.starts.length, 2, 'a start per Send back')
      assert.equal((spec().match(/^Changes requested — /gm) ?? []).length, 2)
      assert.equal((spec().match(/^Rework — /gm) ?? []).length, 2)
    },
    { agents: [AGENT_A], board: { picker: 'lead', lead: 'agent-a', reviews: 'ask' }, runs: [ROUND_1_RUN] }
  ))

test("the person's Send back with the review whose start Orca could not make is started on a later pass, with no second pair of lines and no round used", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      const base = fakeOrca(fake)
      let down = true
      setOrcaRunner(async (args, env, ms) => {
        if (down && args[1] === 'worker-start' && args.some((arg) => arg.endsWith('agent-a-ship-it.md'))) {
          down = false
          throw new Error('Orca is not reachable.')
        }
        return base(args, env, ms)
      })
      await worker.request('board.load', { force: true })
      await worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })
      // An approve: the board never sends it back by itself, so only the person's Send back starts Agent A.
      finish(fake.tasks[1], 'Approve: one nit', '1. Rename the flag.')
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      // The note as Send back with the review builds it: from board.item's review, read through its latest round.
      const detail = ((await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }).item
      const review = detail.reviewTasks?.[0]
      assert.ok(review, 'the details carry the review')
      const report = roundsOf(review).at(-1)?.report ?? review.report
      const note = reviewHandbackNote({ reviewer: 'Agent B', round: 1, subject: report?.subject, body: report?.body })
      assert.match(note, /1\. Rename the flag\./, 'the findings go with the note')
      await assert.rejects(() => worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', note }), /not reachable/)
      assert.equal(fake.starts.length, 1, 'only the review: the start failed')
      assert.equal((spec().match(/^Changes requested — .*\(user via Orchestra Board\)/gm) ?? []).length, 1)

      await refreshUntil(worker, () => fake.tasks.length === 3 || undefined)
      await startRecorded(dir, fake.tasks[2].id)
      assert.equal(specArg(fake.starts[1]), 'agent-a-ship-it.md')
      assert.equal((spec().match(/^Changes requested — /gm) ?? []).length, 1)
      assert.equal((spec().match(/^Rework — /gm) ?? []).length, 1)
      assert.match(await waitFor(() => notices(worker).find((message) => message.startsWith('Your send back started now'))), /"Ship it": Agent A/)
      assert.deepEqual(sendBackNotices(worker), [])
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

/** The board sees the finished review or triage from a read made before the person's failed Send back wrote its pair. */
async function startsPersonsSendBackFromOlderRead(
  { dir, bin, fake, worker }: { dir: string; bin: string; fake: FakeOrca; worker: MountedWorker },
  handbackTaskId: string,
  note: string,
  boardNotice: string
): Promise<void> {
  const file = join(dir, 'tasks', 'agent-a-ship-it.md')
  const spec = () => readFileSync(file, 'utf8')
  const read = BoardReader.prototype.read
  let olderRead: Awaited<ReturnType<BoardReader['read']>> | undefined
  const held = nodeTest.mock.method(BoardReader.prototype, 'read', async function (this: BoardReader, folder: string) {
    if (olderRead) return olderRead
    const snapshot = await read.call(this, folder)
    if (snapshot.items.some((item) => item.taskId === handbackTaskId && item.status === 'completed')) {
      const now = new Date()
      const asked = withReviewLine(spec(), 'Changes requested', note, now)
      writeFileSync(file, withReviewLine(asked.text, 'Rework', 'Continue with the changes above.', now).text)
      // Keep serving the read from before the write if a file-watch refresh runs before the board's start.
      olderRead = snapshot
    }
    return snapshot
  })
  try {
    // A read that started before the mock can still pick up tasks.json. Let it finish before publishing the result.
    await worker.request('board.load', { force: true })
    boardSees(bin, fake.tasks)
    await worker.request('board.load', { force: true })
    const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('Your send back started now') || message.startsWith(boardNotice)))
    assert.ok(olderRead)
    assert.ok(!olderRead.items.find((item) => item.key === TASK_A_KEY)?.review?.lines.length, 'the read had no hand-back pair')
    assert.match(notice, /^Your send back started now: "Ship it": Agent A/)
    assert.ok(!notices(worker).some((message) => message.startsWith(boardNotice)))
  } finally {
    held.mock.restore()
  }
  const started = fake.tasks.at(-1)
  assert.ok(started)
  const event = logLines(dir).find((line) => line.id === `sent-back:${started.id}`)
  assert.equal(event?.by, 'person', 'the sent-back event credits the person')
  assert.equal(logLines(dir).find((line) => line.id === `round:${started.id}`)?.by, 'person')
  boardSees(bin, fake.tasks)
  await worker.request('board.load', { force: true })
  const detail = ((await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }).item
  const handback = historySteps(detail).filter((step) => step.title === 'Changes requested' || step.title === 'Rework')
  assert.deepEqual(handback.map((step) => [step.title, step.by]), [['Changes requested', PERSON_AUTHOR], ['Rework', PERSON_AUTHOR]])
  assert.equal((spec().match(/^Changes requested — /gm) ?? []).length, 1)
  assert.equal((spec().match(/^Rework — /gm) ?? []).length, 1)
}

test("a review send-back planned from an older read credits the person when their pair is already written", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      await worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })
      const review = fake.tasks[1]
      await startRecorded(dir, review.id)
      const subject = 'Request changes: the header wraps'
      const body = '1. Wrap the header.'
      finish(review, subject, body)
      const note = reviewHandbackNote({ reviewer: AGENT_B.name, round: 1, subject, body })
      await startsPersonsSendBackFromOlderRead(ctx, review.id, note, 'Review sent back by itself')
    },
    { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

test('an inbox card refused for uncommitted work is reported as not started, and starts by itself once the checkout is clean', () =>
  withBoard(
    {},
    async ({ dir, fake, worker }) => {
      const repo = dirname(dir)
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.match(
        notice,
        /^New tasks from inbox\/\. Not started: "Write docs" \(The team's checkout \(.+\) has uncommitted changes in 1 file \(src\/timing\.ts \(untracked\)\), .+, then start it again\)\. Once that is done, the board starts it by itself\.$/
      )
      assert.equal(fake.starts.length, 0)
      assert.ok(!fake.calls.includes('worktree create'))
      assert.deepEqual(readdirSync(join(dir, 'tasks')), ['agent-a-write-docs.md'])

      // A refresh while the work is still uncommitted starts nothing and says nothing more.
      await worker.request('board.load', { force: true })
      await waitForBoardWork()
      assert.equal(fake.starts.length, 0)
      assert.equal(notices(worker).filter((message) => message.includes('Not started')).length, 1)

      git(repo, 'add', '.')
      git(repo, 'commit', '-q', '-m', 'the timing work')
      await worker.request('board.load', { force: true })
      assert.equal(
        await waitFor(() => notices(worker).find((message) => message.startsWith("The team's checkout is ready."))),
        `The team's checkout is ready. Started "Write docs" by Agent A.`
      )
      assert.equal(fake.starts.length, 1)
      const start = fake.starts[0]
      assert.equal(start[start.indexOf('--worktree') + 1], 'branch:orchestra/agent-a-write-docs')
    },
    {
      board: { picker: 'lead', lead: 'agent-a', branch: 'new' },
      git: true,
      uncommitted: { 'src/timing.ts': 'export {}\n' },
      inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n**Assignee:** Agent A\n\nDocs.\n' }
    }
  ))

test('an inbox card waiting for a clean checkout starts once after a reload between the refusal and the commit', () =>
  withBoard(
    {},
    async ({ dir, fake, worker, host }) => {
      const repo = dirname(dir)
      await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/. Not started: "Write docs"')))
      // The wait is in the plugin's storage, under the card's name after the assign; nothing in the team folder.
      assert.deepEqual(host.data().storage.checkoutWait, { [dir]: ['spec:agent-a-write-docs'] })
      await worker.request('board.load', { force: true })
      await worker.deactivate()

      git(repo, 'add', '.')
      git(repo, 'commit', '-q', '-m', 'the timing work')
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        assert.equal(
          await waitFor(() => notices(reloaded).find((message) => message.startsWith("The team's checkout is ready."))),
          `The team's checkout is ready. Started "Write docs" by Agent A.`
        )
        assert.equal(fake.starts.length, 1)
        assert.deepEqual(host.data().storage.checkoutWait, {})
        // Later refreshes do not start it again.
        await reloaded.request('board.load', { force: true })
        await waitForBoardWork()
        await reloaded.request('board.load', { force: true })
        await waitForBoardWork()
        assert.equal(fake.starts.length, 1)
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    {
      board: { picker: 'lead', lead: 'agent-a', branch: 'new' },
      git: true,
      uncommitted: { 'src/timing.ts': 'export {}\n' },
      inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n**Assignee:** Agent A\n\nDocs.\n' }
    }
  ))

const boardTerminal = (repo: string, handle: string, lastOutputAt = 0): TerminalRow => ({
  handle,
  title: 'Orchestra Board',
  worktreePath: repo.replace(/\\/g, '/'),
  connected: true,
  orphaned: false,
  lastOutputAt
})
const fromOf = (args: string[]) => args[args.indexOf('--from') + 1]

test("after Orca restarts, a start reuses the board's terminal left open and moves the Run to it; no tab opens", () =>
  withBoard(
    { 'agent-a-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` },
    async ({ dir, fake, worker }) => {
      await worker.request('task.move', { key: 'spec:agent-a-build-the-api', to: 'In Progress' })
      assert.equal(fake.starts.length, 1)
      assert.equal(fromOf(fake.starts[0]), 'term_after_restart')
      assert.ok(fake.calls.includes('orchestration run-use'))
      assert.ok(!fake.calls.includes('terminal create'), 'no new tab')
      assert.deepEqual(fake.runs, [{ id: 'run_board', coordinator_handle: 'term_after_restart' }])
      assert.deepEqual(await readBoardHome(dir), { terminal: 'term_after_restart', runId: 'run_board' })
    },
    // The saved term_board is gone: Orca gave the tab that is still open a new handle.
    { terminals: (repo) => [boardTerminal(repo, 'term_after_restart'), { handle: 'term_shell', title: 'Terminal 1', worktreePath: repo, connected: true, orphaned: false }] }
  ))

test('with two board terminals left over, a start keeps one and closes the other; a terminal that coordinates a Run stays', () =>
  withBoard(
    { 'agent-a-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` },
    async ({ fake, worker }) => {
      fake.runs.push({ id: 'run_someone', coordinator_handle: 'term_coordinator' })
      await worker.request('task.move', { key: 'spec:agent-a-build-the-api', to: 'In Progress' })
      assert.equal(fromOf(fake.starts[0]), 'term_newer')
      assert.deepEqual(
        fake.terminals.map((row) => row.handle),
        ['term_newer', 'term_coordinator', 'term_shell']
      )
      assert.ok(!fake.calls.includes('terminal create'))
    },
    {
      terminals: (repo) => [
        boardTerminal(repo, 'term_older', 10),
        boardTerminal(repo, 'term_newer', 20),
        boardTerminal(repo, 'term_coordinator', 30),
        { handle: 'term_shell', title: 'Terminal 1', worktreePath: repo, connected: true, orphaned: false }
      ]
    }
  ))

test('Open board creates Orchestra Board.orchestraboard; a team folder with the old board.orchestraboard keeps opening that one', () =>
  withBoard({}, async ({ dir, host, worker }) => {
    const opened = () => (host.calls.filter((call) => call.method === 'editor.open').at(-1)?.params as { path: string }).path
    await worker.command('orchestra-board.open')
    assert.equal(opened(), `.orca-team/${BOARD_FILE}`)
    assert.ok(readdirSync(dir).includes('Orchestra Board.orchestraboard'))

    rmSync(join(dir, BOARD_FILE))
    writeFileSync(join(dir, LEGACY_BOARD_FILE), '{}\n')
    await worker.command('orchestra-board.open')
    assert.equal(opened(), `.orca-team/${LEGACY_BOARD_FILE}`)
    assert.ok(!readdirSync(dir).includes(BOARD_FILE), 'the old file is not renamed or copied')
  }))

test('renaming Agent Archive to Agent B: specs not started follow, a started one stays as Orca copied it, and starts and reviews naming agent-archive reach Agent B', () => {
  const archivePrompt = '# Agent Archive — Principal Software Engineer\n\nYou review. Agent Archive signs off.'
  const shipped = `${HEAD}# Task: Ship it\n\n**Priority:** P1\n**Reviewer:** agent-archive\n\nShip it.\n`
  const plan = `${HEAD}# Task: Plan it\n\n**Priority:** P2\n**Reviewer:** agent-archive\n\nPlan it.\n`
  const check = `${archivePrompt}\n\n---\n\n# Task: Check it\n\n**Priority:** P2\n\nCheck it.\n`
  return withBoard(
    { 'agent-a-ship-it.md': shipped, 'agent-a-plan-it.md': plan, 'agent-archive-check-it.md': check, 'unassigned-write-docs.md': '---\n\n# Task: Write docs\n\n**Priority:** P3\n\nDocs.\n' },
    async ({ dir, bin, fake, worker }) => {
      writeFileSync(join(dir, 'agents', 'agent-archive.md'), `${archivePrompt}\n`)
      const round1: OrcaTaskRow = { id: 'task_1', spec: shipped, status: 'completed', task_title: 'Ship it', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      const team = (await worker.request('team.load')) as TeamState
      const agentArchive = team.config.agents.find((agent) => agent.id === 'agent-archive') as Agent
      assert.deepEqual(team.namedOnCards?.['agent-archive'], { notStarted: 1, started: 1 })

      const state = (await worker.request('team.saveAgent', { agent: { ...agentArchive, name: 'Agent B' }, prompt: archivePrompt, create: false })) as TeamState
      assert.deepEqual(state.config.renamed, { 'agent-archive': 'agent-b' })
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8')).renamed, { 'agent-archive': 'agent-b' })
      assert.equal(readFileSync(join(dir, 'agents', 'agent-b.md'), 'utf8'), '# Agent B — Principal Software Engineer\n\nYou review. Agent Archive signs off.\n', 'only the first heading changes')
      assert.equal(readFileSync(join(dir, 'tasks', 'agent-a-plan-it.md'), 'utf8'), plan.replace('**Reviewer:** agent-archive', '**Reviewer:** agent-b'))
      assert.equal(readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8'), shipped, 'a started spec stays byte for byte')
      assert.ok(readFileSync(join(dir, 'tasks', 'agent-b-check-it.md'), 'utf8').startsWith('# Agent B — Principal Software Engineer\n\nYou review. Agent Archive signs off.\n\n---\n'))
      assert.deepEqual(state.namedOnCards?.['agent-b'], { notStarted: 1, started: 1 })

      const loaded = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(loaded.ok && loaded.snapshot.problems.length === 0, 'agent-archive on a started spec still names an agent')

      const review = (await worker.request('task.review', { key: 'spec:agent-a-ship-it', reviewer: 'agent-archive' })) as { message: string }
      assert.match(review.message, /^Agent B is reviewing it/)
      assert.equal(specArg(fake.starts.at(-1) as string[]), 'agent-b-review-ship-it.md')
      const start = (await worker.request('task.move', { key: 'spec:unassigned-write-docs', to: 'In Progress', agent: 'agent-archive' })) as { message: string }
      assert.match(start.message, /^Agent B started on it/)
      assert.ok(readdirSync(join(dir, 'tasks')).includes('agent-b-write-docs.md'))
    },
    { agents: [{ id: 'agent-archive', name: 'Agent Archive', role: 'Principal Software Engineer', agent: 'claude', active: true }] }
  )
})

test('the team check lists cards naming a deleted agent or a missing task right after the change and after a refresh; a fix drops the line', () =>
  withBoard(
    {
      'agent-a-test-it.md': `${HEAD}# Task: Test it\n\n**Priority:** P2\n**Reviewer:** dewi\n**Depends on:** Nope\n\nTest it.\n`,
      'agent-a-done.md': `${HEAD}# Task: Done one\n\n**Priority:** P2\n**Reviewer:** ghost\n\nDone.\n\n## Review\nClosed — 2026-11-08 (user via Orchestra Board).\n`
    },
    async ({ dir, worker }) => {
      const problems = async (force: boolean) => {
        const result = (await worker.request('board.load', { force })) as BoardResult
        return result.ok ? result.snapshot.problems : []
      }
      const first = await problems(true)
      assert.deepEqual(first.map((problem) => [problem.key, problem.fixable, problem.issues.map((issue) => issue.line)]), [['spec:agent-a-test-it', true, ['Depends on']]], 'a Done card is never flagged')

      await worker.request('team.deleteAgent', { id: 'dewi' })
      const after = await problems(false)
      assert.deepEqual(after[0]?.issues.map((issue) => issue.text), ['Reviewer names "dewi", an agent that does not exist', 'Depends on "Nope", which is not on the board'])
      assert.deepEqual((await problems(true))[0]?.issues.length, 2, 'and after a refresh')
      assert.match(readFileSync(join(dir, 'tasks', 'agent-a-test-it.md'), 'utf8'), /\*\*Reviewer:\*\* dewi/, 'the check never edits a spec')

      const fixed = (await worker.request('task.fixLine', { key: 'spec:agent-a-test-it', line: 'Reviewer', value: null })) as { message: string }
      assert.match(fixed.message, /Dropped the Reviewer line/)
      await worker.request('task.fixLine', { key: 'spec:agent-a-test-it', line: 'Depends on', value: null })
      assert.deepEqual(await problems(true), [])
      assert.ok(!/Reviewer|Depends on/.test(readFileSync(join(dir, 'tasks', 'agent-a-test-it.md'), 'utf8')))
    },
    { agents: [{ id: 'dewi', name: 'Dewi', role: 'QA Engineer', agent: 'claude', active: true }] }
  ))

/** Jev on a stand-in fetch, clear about every card: `pick` does it. `asked` counts its requests. */
function clearJev(pick: string): { asked: () => number; restore: () => void } {
  const saved = globalThis.fetch
  let asked = 0
  const answer = {
    model: 'jev-test',
    answers: { assignee: { type: 'choice', choice: pick, confidence: 0.9, probabilities: { [pick]: 0.95 } }, assignee_fits: { type: 'noul', noul: 0.95 }, priority: { type: 'score', score: 1, confidence: 0.8 } }
  }
  globalThis.fetch = (async () => {
    asked += 1
    return new Response(JSON.stringify(answer), { status: 200 })
  }) as typeof fetch
  return {
    asked: () => asked,
    restore: () => {
      globalThis.fetch = saved
    }
  }
}

/** Once Jev was asked and has nothing left to assess: a refresh, and time for the pass it runs. */
async function afterJev(worker: MountedWorker, asked: () => number): Promise<void> {
  await waitFor(() => asked() > 0 || undefined)
  const end = Date.now() + WAIT_MS
  while (((await worker.request('jev.status')) as { pending: number }).pending > 0) {
    if (Date.now() > end) throw new Error('Jev did not finish')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  await worker.request('board.load', { force: true })
  await waitForBoardWork()
}

/** A spec as the inbox import writes it, before the picker chose a worker. */
const inboxSpec = (title: string, lines = '') => `---\n\n# Task: ${title}\n\n**Priority:** P2\n${lines}\n**From:** Agent A (agent-a), through inbox/\n\n${title}.\n`

test("inbox cards whose import stopped before the pick get Jev's clear pick later: started, or assigned when they wait; a New task card stays the person's", async () => {
  const jev = clearJev('agent-a')
  try {
    await withBoard(
      {
        'unassigned-write-docs.md': inboxSpec('Write docs'),
        'unassigned-build-the-api.md': inboxSpec('Build the API', '**Depends on:** Design the schema\n'),
        'unassigned-write-tests.md': '---\n\n# Task: Write tests\n\n**Priority:** P2\n\nTests.\n'
      },
      async ({ dir, fake, worker, host }) => {
        await waitFor(() => notices(worker).find((message) => message.includes('Started "Write docs" by Agent A.')))
        await waitFor(() => notices(worker).find((message) => message.includes('Assigned and waiting: "Build the API" for Agent A, after Design the schema (no such task).')))
        await afterJev(worker, jev.asked)
        assert.ok(notices(worker).every((message) => !message.includes('Write tests')))
        assert.deepEqual(fake.starts.map(specArg), ['agent-a-write-docs.md'])
        assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-build-the-api.md', 'agent-a-write-docs.md', 'unassigned-write-tests.md'])
        assert.deepEqual(host.data().storage.pickWait, {})
      },
      { board: { picker: 'jev' }, secrets: { jevToken: 'test-token' }, pickWait: ['spec:unassigned-write-docs', 'spec:unassigned-build-the-api'] }
    )
  } finally {
    jev.restore()
  }
})

test('an inbox card that needed an assignee for want of a Jev key starts once the key is saved', async () => {
  const jev = clearJev('agent-a')
  try {
    await withBoard(
      {},
      async ({ dir, fake, worker, host }) => {
        const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
        assert.match(notice, /Need an assignee: "Write docs" \(Jev could not decide: No TypeSafe API token/)
        // The card waits in the plugin's storage, not in the team folder.
        assert.deepEqual(host.data().storage.pickWait, { [dir]: ['spec:unassigned-write-docs'] })
        await worker.request('task.create', { title: 'Write tests', priority: 'P2', assignee: 'later', brief: 'Tests.' })
        await worker.request('board.load', { force: true })
        await new Promise((resolve) => setTimeout(resolve, 500))
        assert.equal(fake.starts.length, 0)

        await worker.request('jev.setToken', { token: 'test-token' })
        assert.equal(
          await waitFor(() => notices(worker).find((message) => message.startsWith('Tasks from inbox/ have their worker.'))),
          'Tasks from inbox/ have their worker. Started "Write docs" by Agent A.'
        )
        await afterJev(worker, jev.asked)
        assert.deepEqual(fake.starts.map(specArg), ['agent-a-write-docs.md'])
        assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-write-docs.md', 'unassigned-write-tests.md'])
        assert.deepEqual(host.data().storage.pickWait, {})
      },
      { board: { picker: 'jev' }, inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n' } }
    )
  } finally {
    jev.restore()
  }
})

test('inbox cards a person assigned, started or closed while they waited for the picker are left alone', async () => {
  const jev = clearJev('agent-archive')
  try {
    await withBoard(
      {},
      async ({ dir, fake, worker, host }) => {
        await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
        assert.equal((host.data().storage.pickWait as Record<string, string[]>)[dir].length, 3)
        await worker.request('task.assign', { key: 'spec:unassigned-write-docs', agent: 'agent-a' })
        await worker.request('task.move', { key: 'spec:unassigned-write-tests', to: 'In Progress', agent: 'agent-a' })
        await worker.request('task.move', { key: 'spec:unassigned-write-notes', to: 'Done', verdict: 'Closed' })
        await worker.request('board.load', { force: true })
        await waitFor(() => JSON.stringify(host.data().storage.pickWait) === '{}' || undefined)

        await worker.request('jev.setToken', { token: 'test-token' })
        await afterJev(worker, jev.asked)
        assert.deepEqual(fake.starts.map(specArg), ['agent-a-write-tests.md'])
        assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-write-docs.md', 'agent-a-write-tests.md', 'unassigned-write-notes.md'])
        assert.ok(notices(worker).every((message) => !message.startsWith('Tasks from inbox/ have their worker.')))
      },
      {
        board: { picker: 'jev' },
        agents: [{ id: 'agent-archive', name: 'Agent Archive', role: 'Principal', agent: 'claude', active: true }],
        inbox: {
          'a.md': '# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n',
          'b.md': '# Task: Write tests\n\n**Priority:** P2\n\nTests.\n',
          'c.md': '# Task: Write notes\n\n**Priority:** P2\n\nNotes.\n'
        }
      }
    )
  } finally {
    jev.restore()
  }
})

const count = (fake: FakeOrca, command: string) => fake.calls.filter((call) => call === command).length

test('the retry leaves alone an inbox card a person closed after the board last read it, and takes it off the list', () => {
  const startHold = deferred()
  const listHold = deferred()
  return withBoard(
    { 'unassigned-write-docs.md': inboxSpec('Write docs', '**Assignee:** Agent A\n'), 'unassigned-write-tests.md': inboxSpec('Write tests', '**Assignee:** Agent A\n') },
    async ({ dir, bin, fake, worker, host }) => {
      // The first pass retries both cards (the lead's pick is clear); the first start is held inside worker-start.
      await waitFor(() => fake.starts.length === 1 || undefined)
      assert.equal(specArg(fake.starts[0]), 'agent-a-write-docs.md')
      // The person closes "Write tests" while the reader cannot read the board, so the board shows it as before.
      const before = count(fake, 'orchestration task-list')
      fake.holds['orchestration task-list'] = listHold.promise
      const close = worker.request('task.move', { key: 'spec:unassigned-write-tests', to: 'Done', verdict: 'Closed' })
      await waitFor(() => count(fake, 'orchestration task-list') > before || undefined)
      writeFileSync(join(bin, 'fail.flag'), '')
      listHold.resolve()
      await close
      startHold.resolve()
      await waitFor(() => notices(worker).find((message) => message.startsWith('Tasks from inbox/ have their worker.')))
      await waitForBoardWork()
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-write-docs.md'])
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-write-docs.md', 'unassigned-write-tests.md'])
      assert.match(readFileSync(join(dir, 'tasks', 'unassigned-write-tests.md'), 'utf8'), /\nClosed — /)
      // Once the board reads again, the closed card leaves the list.
      rmSync(join(bin, 'fail.flag'))
      await refreshUntil(worker, () => JSON.stringify(host.data().storage.pickWait) === '{}' || undefined)
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-write-docs.md'])
    },
    { readThroughCli: true, board: { picker: 'lead', lead: 'agent-a' }, pickWait: ['spec:unassigned-write-docs', 'spec:unassigned-write-tests'], holds: { 'orchestration worker-start': startHold.promise } }
  )
})

test('a reload during the retry assigns nothing more; the reloaded worker starts the rest', () => {
  const startHold = deferred()
  return withBoard(
    { 'unassigned-write-docs.md': inboxSpec('Write docs', '**Assignee:** Agent A\n'), 'unassigned-write-tests.md': inboxSpec('Write tests', '**Assignee:** Agent A\n') },
    async ({ dir, fake, worker, host }) => {
      await waitFor(() => fake.starts.length === 1 || undefined)
      // The worker stops (a dev reload) while its first retried start is inside worker-start.
      await worker.deactivate()
      startHold.resolve()
      await waitForBoardWork()
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-write-docs.md'])
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-write-docs.md', 'unassigned-write-tests.md'])
      assert.deepEqual(host.data().storage.pickWait, { [dir]: ['spec:unassigned-write-tests'] })
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        await refreshUntil(reloaded, () => notices(reloaded).find((message) => message === 'Tasks from inbox/ have their worker. Started "Write tests" by Agent A.'))
        await reloaded.request('board.load', { force: true })
        await waitForBoardWork()
        assert.deepEqual(fake.starts.map(specArg), ['agent-a-write-docs.md', 'agent-a-write-tests.md'])
        assert.deepEqual(host.data().storage.pickWait, {})
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    { board: { picker: 'lead', lead: 'agent-a' }, pickWait: ['spec:unassigned-write-docs', 'spec:unassigned-write-tests'], holds: { 'orchestration worker-start': startHold.promise } }
  )
})

test('a Jev answer that leaves the waiting inbox card without a clear choice runs no board pass', async () => {
  const saved = globalThis.fetch
  let asked = 0
  const unsure = { model: 'jev-test', answers: { assignee: { type: 'choice', choice: 'agent-a', confidence: 0.3, probabilities: { 'agent-a': 0.4 } }, assignee_fits: { type: 'noul', noul: 0.5 }, priority: { type: 'score', score: 1, confidence: 0.8 } } }
  globalThis.fetch = (async () => {
    asked += 1
    return new Response(JSON.stringify(unsure), { status: 200 })
  }) as typeof fetch
  try {
    const specs: Record<string, string> = { 'unassigned-inbox-card.md': inboxSpec('Inbox card') }
    for (let n = 1; n <= 5; n += 1) specs[`unassigned-other-${n}.md`] = `---\n\n# Task: Other ${n}\n\n**Priority:** P2\n\nOther ${n}.\n`
    await withBoard(
      specs,
      async ({ dir, fake, worker, host }) => {
        await new Promise((resolve) => setTimeout(resolve, 3000))
        const before = count(fake, 'orchestration check')
        await worker.request('jev.setToken', { token: 'test-token' })
        await waitFor(() => asked >= 6 || undefined)
        const end = Date.now() + WAIT_MS
        while (((await worker.request('jev.status')) as { pending: number }).pending > 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100))
        await new Promise((resolve) => setTimeout(resolve, 1500))
        // Each pass reads the board Run's messages (orca orchestration check) first.
        assert.equal(count(fake, 'orchestration check') - before, 0)
        assert.equal(fake.starts.length, 0)
        assert.equal(asked, 6)
        assert.deepEqual(host.data().storage.pickWait, { [dir]: ['spec:unassigned-inbox-card'] })
      },
      { board: { picker: 'jev' }, pickWait: ['spec:unassigned-inbox-card'] }
    )
  } finally {
    globalThis.fetch = saved
  }
})

test('inbox cards imported while you pick the assignees are not retried, also after the picker becomes Jev', async () => {
  const jev = clearJev('agent-a')
  try {
    await withBoard(
      {},
      async ({ dir, fake, worker, host }) => {
        const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
        assert.match(notice, /Need an assignee: "Write docs" \(you pick the assignees/)
        assert.equal(host.data().storage.pickWait, undefined)
        const team = JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8'))
        writeFileSync(join(dir, 'team.json'), JSON.stringify({ ...team, board: { ...team.board, picker: 'jev' } }))
        await worker.request('jev.setToken', { token: 'test-token' })
        await afterJev(worker, jev.asked)
        await worker.request('board.load', { force: true })
        await waitForBoardWork()
        assert.equal(fake.starts.length, 0)
        assert.deepEqual(readdirSync(join(dir, 'tasks')), ['unassigned-write-docs.md'])
      },
      { inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n' } }
    )
  } finally {
    jev.restore()
  }
})

test('with automatic assessment off, Jev is asked about the waiting inbox card only, and its clear pick starts it', async () => {
  const jev = clearJev('agent-a')
  try {
    await withBoard(
      { 'unassigned-write-docs.md': inboxSpec('Write docs'), 'unassigned-write-tests.md': '---\n\n# Task: Write tests\n\n**Priority:** P2\n\nTests.\n' },
      async ({ dir, fake, worker, host }) => {
        assert.equal(
          await waitFor(() => notices(worker).find((message) => message.startsWith('Tasks from inbox/ have their worker.'))),
          'Tasks from inbox/ have their worker. Started "Write docs" by Agent A.'
        )
        await afterJev(worker, jev.asked)
        assert.equal(jev.asked(), 1)
        assert.deepEqual(fake.starts.map(specArg), ['agent-a-write-docs.md'])
        assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-write-docs.md', 'unassigned-write-tests.md'])
        assert.deepEqual(host.data().storage.pickWait, {})
      },
      { board: { picker: 'jev' }, settings: { jevAuto: false }, secrets: { jevToken: 'test-token' }, pickWait: ['spec:unassigned-write-docs'] }
    )
  } finally {
    jev.restore()
  }
})

test('an inbox card the picker assigned whose start failed stays assigned and listed, says each error once, and starts with a later refresh', () =>
  withBoard(
    {},
    async ({ dir, fake, worker, host }) => {
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(notice, 'New tasks from inbox/. Assigned but not started: "Write docs" for Agent A (Orca could not open a terminal). The board starts it again with its next refresh.')
      assert.deepEqual(readdirSync(join(dir, 'tasks')), ['agent-a-write-docs.md'])
      assert.deepEqual(host.data().storage.pickWait, { [dir]: ['spec:agent-a-write-docs'] })
      // The same error again: the import said it already.
      await refreshUntil(worker, () => fake.starts.length >= 2 || undefined)
      await waitForBoardWork()
      assert.equal(notices(worker).length, 1)
      // Another error is said once.
      fake.failStart = 'The worktree could not be made.'
      const tries = fake.starts.length
      await refreshUntil(worker, () => fake.starts.length > tries || undefined)
      await refreshUntil(worker, () => fake.starts.length > tries + 1 || undefined)
      // The board says a failed start after worker-start failed; then a second for nothing said twice.
      await waitFor(() => notices(worker).length > 1 || undefined)
      await waitForBoardWork()
      assert.deepEqual(notices(worker).slice(1), ['"Write docs" is assigned to Agent A but did not start: The worktree could not be made. The board starts it again with its next refresh.'])
      assert.deepEqual(host.data().storage.pickWait, { [dir]: ['spec:agent-a-write-docs'] })
      // Orca works again: the next refresh starts the card.
      fake.failStart = undefined
      assert.equal(
        await refreshUntil(worker, () => notices(worker).find((message) => message.startsWith('Tasks from inbox/ have their worker.'))),
        'Tasks from inbox/ have their worker. Started "Write docs" by Agent A.'
      )
      assert.equal(fake.tasks.length, 1)
      assert.deepEqual(host.data().storage.pickWait, {})
    },
    { board: { picker: 'lead', lead: 'agent-a' }, failStart: 'Orca could not open a terminal.', inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n**Assignee:** Agent A\n\nDocs.\n' } }
  ))

test("a launch that keeps failing after the picker's assign in a new branch waits for a timer refresh, though each try rewrites the spec", () =>
  withBoard(
    {},
    async ({ dir, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      const tries = fake.starts.length
      // Nobody refreshes (refreshSeconds 3600). Once the passes are over, the spec changes, as each try's Branch line
      // write does: the watcher's refresh alone tries nothing again, so no try rewrites it again.
      await new Promise((resolve) => setTimeout(resolve, 3000))
      const spec = join(dir, 'tasks', 'agent-a-write-docs.md')
      writeFileSync(spec, readFileSync(spec, 'utf8'))
      await new Promise((resolve) => setTimeout(resolve, 8000))
      assert.equal(fake.starts.length, tries, `worker-start ran ${fake.starts.length - tries} more times with no timer refresh`)
      assert.equal(notices(worker).length, 1)
      // The board's timer (a person's refresh does the same) tries it again.
      await refreshUntil(worker, () => fake.starts.length > tries || undefined)
    },
    {
      board: { picker: 'lead', lead: 'agent-a', branch: 'new' },
      git: true,
      failStart: 'Orca could not open a terminal.',
      inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n**Assignee:** Agent A\n\nDocs.\n' }
    }
  ))

test('an inbox card whose dependencies are Done gets one launch and one toast for a failure that follows the assign', () =>
  withBoard(
    { 'design-schema.md': DONE_SCHEMA },
    async ({ fake, worker, host, dir }) => {
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(notice, 'New tasks from inbox/. Assigned but not started: "Write docs" for Agent A (Orca could not open a terminal). The board starts it again with its next refresh.')
      await new Promise((resolve) => setTimeout(resolve, 3000))
      assert.equal(fake.starts.length, 1)
      assert.equal(notices(worker).length, 1)
      assert.deepEqual(host.data().storage.pickWait, { [dir]: ['spec:agent-a-write-docs'] })
      // The next refresh starts it, through the retry.
      fake.failStart = undefined
      assert.equal(
        await refreshUntil(worker, () => notices(worker).find((message) => message.startsWith('Tasks from inbox/ have their worker.'))),
        'Tasks from inbox/ have their worker. Started "Write docs" by Agent A.'
      )
      assert.equal(fake.tasks.length, 1)
    },
    {
      board: { picker: 'lead', lead: 'agent-a' },
      failStart: 'Orca could not open a terminal.',
      inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n**Assignee:** Agent A\n**Depends on:** Design the schema\n\nDocs.\n' }
    }
  ))

const SHIP = `${HEAD}# Task: Ship it\n\n**Priority:** P1\n**Branch:** orchestra/agent-a-ship-it\n\nShip it.\n`
/** The spec after a rework, as appendReview leaves it: Orca's copy of round 2. */
const SHIP_REWORKED = `${SHIP.trimEnd()}\n\n## Review\nChanges requested — 2026-11-09 09:00 UTC (user via Orchestra Board). Fix it.\nRework — 2026-11-09 09:00 UTC (user via Orchestra Board). Agent A restarted with the changes above.\n`
const SHIP_REVIEW = '# Agent B\n\n---\n\n# Task: Review — Ship it\n\n**Priority:** P1\n**Reviews:** tasks/agent-a-ship-it.md (round 2)\n\nReview it.\n'
const retained = (taskId: string): WorkerRow => ({ dispatchId: `ctx_${taskId}`, taskId, terminal: `term_${taskId}`, terminalState: 'retained' })
const cleanupCalls = (fake: FakeOrca) => fake.calls.filter((call) => call === 'orchestration worker-release' || call === 'worktree rm')
const workerState = (fake: FakeOrca) => Object.fromEntries(fake.workers.map((row) => [row.taskId, row.terminalState]))

/**
 * The worktree of orchestra/agent-a-ship-it next to the team's checkout, made from main, with one commit that changes
 * README.md; Orca lists it as made from main.
 */
function shipWorktree(repo: string, fake: FakeOrca): string {
  const wt = `${repo}-ship-it`
  git(repo, 'worktree', 'add', '-q', '-b', 'orchestra/agent-a-ship-it', wt)
  writeFileSync(join(wt, 'README.md'), '# Repo, shipped\n')
  git(wt, 'commit', '-q', '-am', 'ship it')
  fake.worktrees.push({ id: `repo1::${wt}`, repoId: 'repo1', path: wt, branch: 'refs/heads/orchestra/agent-a-ship-it', baseRef: 'main' })
  return wt
}

const hasShipBranch = (repo: string) => String(git(repo, 'branch', '--list', 'orchestra/agent-a-ship-it')).trim() !== ''

test("an agent rename moves a card's long steer updates to its new name, so the Done cleanup after the rename still removes them", () => {
  const task: OrcaTaskRow = { id: 'task_1', spec: SHIPPED, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
  return withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      fake.tasks.push(task)
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const kept = keepSteerUpdate(dir, 'spec:agent-a-ship-it')
      const team = (await worker.request('team.load')) as TeamState
      const agentA = team.config.agents.find((agent) => agent.id === 'agent-a') as Agent
      await worker.request('team.saveAgent', { agent: { ...agentA, name: 'Agent Z' }, prompt: '# Agent Z', create: false })
      const moved = join(dir, 'state', 'steers', `${basename(kept).replace('agent-a', 'agent-z')}`)
      assert.ok(!existsSync(kept), 'the steer file is gone from the old spec name')
      assert.ok(existsSync(moved), 'the steer file moves with its card to the new spec name')
      // The card is Done · Merged after the rename: its long steer update goes with the cleanup.
      const closed = (await worker.request('task.move', { key: 'spec:agent-z-ship-it', to: 'Done', verdict: 'Merged' })) as { message: string }
      assert.match(closed.message, /^Wrote "Merged — /)
      assert.ok(!existsSync(moved), 'the steer file is removed by the Done cleanup')
      assert.ok(!existsSync(kept), 'no steer file stays under the old spec name')
    },
    { agents: [AGENT_B] }
  )
})

test("Merged closes every session of the card (each round, the lead's session, the review) and removes the worktree of its merged branch; Approved and a refresh change nothing", () => {
  const tasks: OrcaTaskRow[] = [
    // Round 1 was started by a lead agent from its own session, in another Run: the board has no record of it.
    { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00', run_id: 'run_lead' } as OrcaTaskRow,
    { id: 'task_2', spec: SHIP_REWORKED, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 09:00:00' },
    { id: 'task_3', spec: SHIP_REVIEW, status: 'completed', task_title: 'Agent B: Review — Ship it', created_at: '2026-11-09 10:00:00' },
    { id: 'task_4', spec: `${HEAD}# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n`, status: 'completed', task_title: 'Agent A: Write docs', created_at: '2026-11-09 08:30:00' }
  ]
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP_REWORKED, 'agent-b-review-ship-it.md': SHIP_REVIEW, 'agent-a-write-docs.md': tasks[3].spec as string },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      git(repo, 'merge', '-q', '--no-edit', 'orchestra/agent-a-ship-it')
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      const board = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(board.ok)
      const card = board.snapshot.items.find((item) => item.key === 'spec:agent-a-ship-it')
      assert.equal(card?.column, 'Under Review')
      assert.deepEqual([card?.taskId, card?.olderTaskIds], ['task_2', ['task_1']])
      await worker.request('board.load', { force: true })
      assert.deepEqual(cleanupCalls(fake), [], 'a refresh only reads')

      const approved = (await worker.request('task.move', { key: 'spec:agent-a-write-docs', to: 'Done', verdict: 'Approved' })) as { message: string }
      assert.match(approved.message, /^Wrote "Approved — .*" in tasks\/agent-a-write-docs\.md\.$/)
      assert.deepEqual(cleanupCalls(fake), [], 'Approved (a PR open) changes nothing')

      const roundCommits = async () =>
        (((await worker.request('board.item', { key: 'spec:agent-a-ship-it' })) as { item: BoardItem }).item.rounds ?? []).map((round) => [
          round.taskId,
          (round.commits ?? []).map((commit) => `${commit.subject}: ${commit.files.map((file) => `${file.path} +${file.added} -${file.removed}`).join(', ')}`)
        ])
      const before = await roundCommits()
      assert.deepEqual(before.map(([taskId]) => taskId), ['task_1', 'task_2'])
      assert.deepEqual(before.flatMap(([, commits]) => commits), ['ship it: README.md +1 -1'], 'the Report tab reads the commits from the branch')

      const kept = [
        keepSteerUpdate(dir, 'spec:agent-a-ship-it'),
        keepSteerUpdate(dir, 'spec:agent-a-ship-it', '2026-11-09T10:05:01Z')
      ]
      const other = keepSteerUpdate(dir, 'spec:agent-a-ship-it-again')
      const merged = (await worker.request('task.move', { key: 'spec:agent-a-ship-it', to: 'Done', verdict: 'Merged' })) as { message: string }
      for (const file of kept) assert.ok(!existsSync(file), 'the merged card’s steer file is removed')
      assert.ok(existsSync(other), 'the card with a longer spec name keeps its steer file')
      assert.match(merged.message, /^Wrote "Merged — .*" in tasks\/agent-a-ship-it\.md\. Closed 3 sessions of the task\. Removed the worktree and deleted the branch orchestra\/agent-a-ship-it, was [0-9a-f]{7,} \(merged into main\)\.$/)
      assert.deepEqual(workerState(fake), { task_1: 'released', task_2: 'released', task_3: 'released', task_4: 'retained', task_other: 'retained' })
      assert.ok(!hasShipBranch(repo), 'the branch is deleted')
      assert.ok(!existsSync(wt), 'the worktree is removed')
      assert.deepEqual(fake.worktrees.map((row) => row.path), [repo])
      // The card is Done now; its details offer nothing more to clean up.
      const detail = (await worker.request('board.item', { key: 'spec:agent-a-ship-it' })) as { item: BoardItem }
      assert.equal(detail.item.state, 'merged')
      assert.equal(detail.item.cleanup ?? null, null)
      // The branch is gone; each round's commits come from state/history/ the cleanup wrote before deleting it.
      assert.ok(existsSync(join(dir, 'state', 'history', 'agent-a-ship-it.json')))
      assert.deepEqual(await roundCommits(), before)
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1'), retained('task_2'), retained('task_3'), retained('task_4'), retained('task_other')] }
  ), () => removeTempFolder(wt))
})

test('a --no-ff merge made outside the board moves the Under Review card to Done · Merged on the next refresh and cleans it up', () => {
  const task: OrcaTaskRow = { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      fake.tasks.push(task)
      boardSees(bin, [task])
      const open = (await worker.request('board.load', { force: true })) as BoardResult
      assert.equal(open.ok && open.snapshot.items.find((item) => item.key === 'spec:agent-a-ship-it')?.column, 'Under Review')
      assert.equal(existsSync(join(dir, 'state', 'history', 'agent-a-ship-it.json')), false)
      git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge orchestra/agent-a-ship-it', 'orchestra/agent-a-ship-it')
      const merge = String(git(repo, 'rev-parse', '--short', 'HEAD')).trim()

      await worker.request('board.load', { force: true })
      const notice = await waitFor(() => notices(worker).find((text) => text.includes('is Done · Merged')))
      assert.ok(
        notice.startsWith(`"Ship it" is Done · Merged: orchestra/agent-a-ship-it was merged into main outside the board (${merge}). Closed 1 session of the task. Removed the worktree and deleted the branch orchestra/agent-a-ship-it`),
        notice
      )
      const review = readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8').split('\n## Review\n')[1] ?? ''
      assert.ok(review.startsWith('Merged — ') && review.endsWith(` UTC (detected by Orchestra Board: orchestra/agent-a-ship-it is in main at ${merge}).\n`), review)
      assert.deepEqual(workerState(fake), { task_1: 'released' })
      assert.ok(!hasShipBranch(repo) && !existsSync(wt), 'the worktree and the branch are gone')
      // The notice comes before the board reads the card again.
      await worker.request('board.load', { force: true })
      const detail = (await worker.request('board.item', { key: 'spec:agent-a-ship-it' })) as { item: BoardItem }
      assert.deepEqual([detail.item.column, detail.item.state], ['Done', 'merged'])
      assert.deepEqual((detail.item.rounds ?? []).flatMap((round) => (round.commits ?? []).map((commit) => commit.subject)), ['ship it'], "the saved history holds the task's commit")
      await waitForBoardWork()
      assert.equal(logLines(dir).some((line) => line.card === detail.item.key && line.type === 'cleanup'), false)
    },
    { git: true, workers: [retained('task_1')] }
  ), () => removeTempFolder(wt))
})

const SHIP_REVIEW_R1 = '# Agent B\n\n---\n\n# Task: Review — Ship it\n\n**Priority:** P1\n**Reviews:** tasks/agent-a-ship-it.md (round 1)\n\nReview it.\n'
const SHIP_KEY = 'spec:agent-a-ship-it'

/** Round 1 of Ship it reported, and its review approves (or says `verdict`). */
const approvedShip = (verdict = 'Approve: looks good'): OrcaTaskRow[] => [
  {
    id: 'task_1',
    spec: SHIP,
    status: 'completed',
    task_title: 'Agent A: Ship it',
    created_at: '2026-11-09 08:00:00',
    result: JSON.stringify({ outcome: 'succeeded', subject: 'Shipped it', body: 'Ships the thing, because it was asked.', filesModified: ['README.md'] })
  } as OrcaTaskRow,
  {
    id: 'task_2',
    spec: SHIP_REVIEW_R1,
    status: 'completed',
    task_title: 'Agent B: Review — Ship it',
    created_at: '2026-11-09 10:00:00',
    result: JSON.stringify({ outcome: 'succeeded', subject: verdict, body: 'Read it all.' })
  } as OrcaTaskRow
]

/** The worktree of orchestra/agent-a-ship-it next to the checkout, with `count` commits changing README.md; the last is `feat: ship it`. */
function shipCommits(repo: string, fake: FakeOrca, count: number): string {
  const wt = `${repo}-ship-it`
  git(repo, 'worktree', 'add', '-q', '-b', 'orchestra/agent-a-ship-it', wt)
  for (let n = 1; n <= count; n += 1) {
    writeFileSync(join(wt, 'README.md'), `# Repo, shipped ${n}\n`)
    git(wt, 'commit', '-q', '-am', n === count ? 'feat: ship it' : `wip ${n}`)
  }
  fake.worktrees.push({ id: `repo1::${wt}`, repoId: 'repo1', path: wt, branch: 'refs/heads/orchestra/agent-a-ship-it', baseRef: 'main' })
  return wt
}

/** Every Merge section the worker showed, oldest first. */
const mergePosts = (worker: { posts: readonly { event: string; payload?: unknown }[] }) => worker.posts.filter((entry) => entry.event === 'merge.changed').map((entry) => entry.payload as MergeView)
/** Waits for Approve & merge to end, and returns where it ended. */
const mergeEnd = (worker: { posts: readonly { event: string; payload?: unknown }[] }, after = 0) =>
  waitFor(() => mergePosts(worker).slice(after).find((view) => ['merged', 'failed', 'conflict'].includes(view.phase)))
const checkWorktreesOf = (repo: string) => String(git(repo, 'worktree', 'list')).split('\n').filter((line) => line.includes('orchestra-check-'))
/**
 * Waits until the temporary worktree of the checks is gone. The board removes it after it posts a failed or conflict
 * phase (the finally around the checks), so a test that saw that phase waits for the removal.
 */
const checksCleanedUp = (repo: string) => waitFor(() => {
  try {
    return checkWorktreesOf(repo).length === 0 || undefined
  } catch (error) {
    // Git can see a linked worktree record while its files are being removed.
    if (error instanceof Error && 'stderr' in error && Buffer.isBuffer(error.stderr) &&
        /(?:^|[\s'"\/\\])\.git[\/\\]worktrees[\/\\][^\/\\\r\n]+[\/\\][^\/\\\r\n\s]/.test(error.stderr.toString())) {
      return undefined
    }
    throw error
  }
}, WAIT_MS, 'removal of the temporary worktree of the checks')

/** A check that passes only when the merged README.md holds `text`; it runs from the temporary worktree's root. */
const readmeHas = (text: string) => `${testNodeCommand()} -e "process.exit(require('fs').readFileSync('README.md','utf8').includes('${text}')?0:1)"`

function withHeldRework(run: Parameters<typeof withBoard>[1], merge = false): Promise<void> {
  return withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      if (merge) {
        const repo = dirname(dir)
        const worktree = join(bin, 'ship-it')
        git(repo, 'worktree', 'add', '-q', '-b', SHIP_A_BRANCH, worktree)
        writeFileSync(join(worktree, 'README.md'), '# Repo, reworked\n')
        git(worktree, 'commit', '-q', '-am', 'feat: ship it')
        fake.worktrees.push({ id: `repo1::${worktree}`, repoId: 'repo1', path: worktree, branch: `refs/heads/${SHIP_A_BRANCH}`, baseRef: 'main' })
      }
      fake.tasks.push(finish(taskA('task_1')))
      boardSees(bin, fake.tasks)
      const review = await refreshUntil(worker, () => fake.tasks[1])
      await startRecorded(dir, review.id)
      finish(review, 'Request changes: the header wraps')
      boardSees(bin, fake.tasks)
      const rework = await refreshUntil(worker, () => fake.tasks[2])
      await startRecorded(dir, rework.id)
      finish(rework)
      boardSees(bin, fake.tasks)
      const card = await taskACard(worker)
      assert.ok(card && roundsUsedHold(card, 1), 'the rework waits for the person')
      await run(ctx)
    },
    {
      git: merge,
      agents: [AGENT_A, AGENT_B],
      board: {
        picker: 'lead',
        lead: 'agent-a',
        reviewRounds: 1,
        checks: merge ? [{ name: 'The merge has the rework', command: readmeHas('reworked') }] : []
      },
      runs: [ROUND_1_RUN]
    }
  )
}

for (const failure of ['launch rejected', 'review failed'] as const) {
  test(`Approve & merge checks and lands a held rework after an extra review ends with ${failure}`, () =>
    withHeldRework(async ({ dir, bin, fake, worker, host }) => {
      const review = () => worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })
      if (failure === 'launch rejected') {
        fake.failStart = 'Orca could not open a terminal.'
        await assert.rejects(review, /could not open a terminal/)
        assert.deepEqual(waitingReviews(host, dir), {})
        fake.failStart = undefined
        for (let pass = 0; pass < 2; pass += 1) {
          await taskACard(worker)
          await waitForBoardWork()
        }
        assert.equal(fake.starts.length, 3, 'the board leaves the next review to the person')
        assert.equal(fake.tasks.length, 3, 'the rejected start made no review task')
      } else {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await review()
          boardSees(bin, fake.tasks)
          assert.equal((await taskACard(worker))?.reviewer?.status, 'dispatched')
          await assert.rejects(() => worker.request('task.merge', { key: TASK_A_KEY }), /The review of round 2 has not finished/)
          const extra = fake.tasks.at(-1)
          assert.ok(extra)
          extra.status = 'failed'
          boardSees(bin, fake.tasks)
          const card = await taskACard(worker)
          assert.equal(card?.reviewer?.status, 'failed', 'the failed review stays linked')
          assert.ok(card && roundsUsedHold(card, 1))
        }
        assert.deepEqual(fake.starts.slice(2).map(specArg), ['agent-b-review-ship-it-r2.md', 'agent-b-review-ship-it-r2.md'])
      }
      const card = await taskACard(worker)
      assert.ok(card && roundsUsedHold(card, 1))
      assert.equal(((await worker.request('task.mergeStatus', { key: TASK_A_KEY })) as { view: MergeView }).view.phase, 'ready')
      await worker.request('task.merge', { key: TASK_A_KEY })
      const done = await mergeEnd(worker)
      assert.equal(done.phase, 'merged', done.message ?? undefined)
      assert.deepEqual(done.steps.filter(({ kind }) => kind === 'check').map(({ name, state }) => [name, state]), [['The merge has the rework', 'passed']])
      assert.match(readFileSync(join(dirname(dir), 'README.md'), 'utf8'), /reworked/)
    }, true))
}

test("a pass that read a held rework's waiting review before Orca refused the person's start starts no review", () =>
  withHeldRework(async ({ dir, bin, fake, worker, host }) => {
    // The pass waits right after its read of the reviews waiting to start: the person's start runs, and is refused, in
    // that window. The stand-in's launch holds until `launch` opens, so the wait is there before the pass reads it.
    const passRead = deferred()
    const release = deferred()
    const launch = deferred()
    workerModule.setAfterReviewsReadGateForTests(async (pending) => {
      if (!pending[TASK_A_KEY]) return
      passRead.resolve()
      await release.promise
    })
    fake.holds['orchestration worker-start'] = launch.promise
    const review = worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })
    try {
      await waitFor(() => Object.keys(waitingReviews(host, dir)).length || undefined, WAIT_MS, 'the start to keep its wait')
      const pass = worker.request('board.load', { force: true })
      await passRead.promise
      fake.failStart = 'Orca could not open a terminal.'
      launch.resolve()
      await assert.rejects(review, /could not open a terminal/)
      assert.deepEqual(waitingReviews(host, dir), {}, 'the refused start took its wait with it')
      fake.failStart = undefined
      // The pass goes on with the wait it read before the refusal, and the card is free again.
      release.resolve()
      await pass
      await waitForBoardWork()
    } finally {
      release.resolve()
      launch.resolve()
      delete fake.holds['orchestration worker-start']
    }
    assert.equal(fake.starts.length, 3, 'the board leaves the next review to the person')
    assert.equal(fake.tasks.length, 3, 'the refused start made no review task')
    const card = await taskACard(worker)
    assert.ok(card && roundsUsedHold(card, 1), 'the card stays held')
    // The person decides: the next Start review starts the review once, from the spec this round already had.
    const again = (await worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })) as { message: string }
    assert.match(again.message, /^Agent B is reviewing it \(Orca task task_4\), from the review spec this round already had\.$/)
    assert.equal(fake.starts.length, 4)
    boardSees(bin, fake.tasks)
    const running = await taskACard(worker)
    assert.equal(running?.reviewer?.status, 'dispatched')
    assert.deepEqual(waitingReviews(host, dir), {})
    assert.equal(fake.starts.length, 4, 'a later pass starts no second review')
  }))

test("Approve & merge of a held card writes the review it reworked and the hold into the merge commit", () =>
  withHeldRework(async ({ dir, worker }) => {
    await worker.request('task.merge', { key: TASK_A_KEY })
    const done = await mergeEnd(worker)
    assert.equal(done.phase, 'merged', done.message ?? undefined)
    const body = String(git(dirname(dir), 'log', '-1', '--format=%B', 'main'))
    assert.ok(body.includes('Review of round 1: Request changes by Agent B: Request changes: the header wraps'), body)
    assert.ok(body.includes("Round 2 reworked Agent B's review of round 1 and was not reviewed again (Review rounds: 1)"), body)
    assert.ok(!body.includes('\nReview: '), `no review line for the merged round, which was not reviewed: ${body}`)
  }, true))

test("Approve & merge of a held card whose agent got a new ID after its review started writes the review it reworked", () =>
  withHeldRework(async ({ dir, worker }) => {
    await saveEngineerName(worker, 'Renamed Engineer')
    const board = (await worker.request('board.load', { force: true })) as BoardResult
    assert.ok(board.ok)
    const card = board.snapshot.items.find((item) => item.key === RENAMED_TASK_A_KEY)
    assert.ok(card && roundsUsedHold(card, 1), 'the renamed card still waits on the held rework')
    assert.equal(card.specFile, 'tasks/renamed-engineer-ship-it.md')
    await worker.request('task.merge', { key: RENAMED_TASK_A_KEY })
    const done = await mergeEnd(worker)
    assert.equal(done.phase, 'merged', done.message ?? undefined)
    const body = String(git(dirname(dir), 'log', '-1', '--format=%B', 'main'))
    assert.ok(body.includes('Review of round 1: Request changes by Agent B: Request changes: the header wraps'), body)
    assert.ok(body.includes("Round 2 reworked Agent B's review of round 1 and was not reviewed again (Review rounds: 1)"), body)
    assert.ok(!/^Review:/m.test(body), `no review line for the merged round, which was not reviewed: ${body}`)
  }, true))

test('a reload during the start of a held rework’s extra review recovers the start once', () =>
  withHeldRework(async ({ dir, bin, fake, worker, host }) => {
    const gate = deferred()
    fake.holds['orchestration worker-start'] = gate.promise
    const first = assert.rejects(worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' }), /cut off/)
    try {
      await waitFor(() => fake.starts.length === 3 || undefined)
      assert.deepEqual(waitingReviews(host, dir), { [TASK_A_KEY]: { round: 2, reviewer: 'agent-b' } })
      fake.failStart = 'The request was cut off: the plugin reloaded.'
      await worker.deactivate()
    } finally {
      gate.resolve()
    }
    await first
    assert.deepEqual(waitingReviews(host, dir), { [TASK_A_KEY]: { round: 2, reviewer: 'agent-b' } })
    delete fake.holds['orchestration worker-start']
    fake.failStart = undefined
    const reloaded = await mountCheckedWorker(workerModule, { host })
    try {
      await waitFor(() => reviewStarted(reloaded).includes('Review started: Agent B reviews "Ship it".') || undefined)
      boardSees(bin, fake.tasks)
      const running = await taskACard(reloaded)
      assert.equal(running?.reviewer?.status, 'dispatched')
      assert.equal(roundsUsedHold(running, 1), null)
      assert.deepEqual(waitingReviews(host, dir), {})
      assert.deepEqual(fake.starts.slice(2).map(specArg), ['agent-b-review-ship-it-r2.md', 'agent-b-review-ship-it-r2.md'])
      assert.equal(fake.tasks.length, 4, 'Orca created the extra review once')
    } finally {
      await reloaded.deactivate()
    }
  }))

type MergeRetryBoard = {
  repo: string
  worker: MountedWorker
  approve: () => Promise<{ view: MergeView }>
}

function withMergeRetryBoard(command: string, run: (board: MergeRetryBoard) => Promise<void>, conflict = false): Promise<void> {
  let worktree = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      const repo = dirname(dir)
      worktree = taskACommit(repo, fake)
      if (conflict) {
        writeFileSync(join(repo, 'README.md'), '# Repo, changed on main\n')
        git(repo, 'commit', '-q', '-am', 'feat: update the readme')
      }
      await approvedRound(ctx, NO_FOLLOW_UPS)
      const approve = async () => (await worker.request('task.merge', { key: TASK_A_KEY })) as { view: MergeView }
      await run({ repo, worker, approve })
    },
    { git: true, agents: [AGENT_A, AGENT_B], workers: [retained('task_1')], board: { checks: [{ name: 'Project check', command }] } }
  ), async () => {
    if (worktree) await removeTempFolderWithRetry(worktree)
  })
}

function holdCheckWorktreeRemoval() {
  const gate = deferred()
  let heldPath: string | undefined
  setCheckWorktreeRemovalGate((path) => {
    heldPath ??= path
    return gate.promise
  })
  return { release: gate.resolve, heldPath: () => waitFor(() => heldPath) }
}

const mergeRunningAlready = /Approve & merge of "Ship it" is running already\./

for (const phase of ['failed', 'conflict'] as const) {
  test(`Approve & merge retries after temporary worktree removal following a ${phase} phase`, () =>
    withMergeRetryBoard(`${testNodeCommand()} -e "process.exit(1)"`, async ({ repo, worker, approve }) => {
      const removal = holdCheckWorktreeRemoval()
      const requests: Promise<{ view: MergeView }>[] = []
      try {
        await approve()
        assert.equal((await mergeEnd(worker)).phase, phase)
        const heldPath = await removal.heldPath()
        const status = (await worker.request('task.mergeStatus', { key: TASK_A_KEY })) as { view: MergeView }
        assert.equal(status.view.phase, phase)
        const before = mergePosts(worker).length
        let settled = 0
        for (let click = 0; click < (phase === 'failed' ? 2 : 1); click += 1) {
          requests.push(approve().finally(() => { settled += 1 }))
        }
        const replies = Promise.allSettled(requests)
        // A forced read after both requests gives their initial card reads time to finish while removal is held.
        await worker.request('board.load', { force: true })
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(settled, 0, 'the retry waits for the preceding removal')
        assert.equal(mergePosts(worker).length, before, 'no new run starts during removal')
        assert.ok(existsSync(heldPath))

        removal.release()
        const results = await replies
        const started = results.filter((result) => result.status === 'fulfilled')
        assert.deepEqual(started.map((result) => result.value.view.phase), ['checking'])
        const refused = results.filter((result) => result.status === 'rejected')
        assert.equal(refused.length, requests.length - 1)
        for (const result of refused) assert.match(String(result.reason), mergeRunningAlready)
        assert.equal(existsSync(heldPath), false)

        const retried = await mergeEnd(worker, before)
        assert.equal(retried.phase, phase)
        assert.ok(mergePosts(worker).slice(before).some((view) => view.phase === 'checking'))
        assert.ok(retried.steps.some((step) => step.kind === (phase === 'failed' ? 'check' : 'trial') && step.state === 'failed'))
      } finally {
        removal.release()
        await Promise.allSettled(requests)
        await checksCleanedUp(repo)
      }
    }, phase === 'conflict'))
}

test('Approve & merge still refuses a second click while a check runs', () => {
  const releaseFile = '.orca-team/state/release-check'
  const command = `${testNodeCommand()} -e "setInterval(() => { if (require('node:fs').existsSync(require('node:path').join(process.env.ORCHESTRA_CHECKOUT, '${releaseFile}'))) process.exit(1) }, 50)"`
  return withMergeRetryBoard(command, async ({ repo, worker, approve }) => {
    await approve()
    try {
      await waitFor(() => mergePosts(worker).find((view) => view.steps.some((step) => step.kind === 'check' && step.state === 'running')))
      await assert.rejects(approve, mergeRunningAlready)
    } finally {
      writeFileSync(join(repo, releaseFile), '')
      await mergeEnd(worker)
      await checksCleanedUp(repo)
    }
  })
})

test('a reload while Approve & merge runs its checks tells the merge failed once: the log line, the plugin log, the skipped section', () => {
  // The check blocks until the board's stop kills it (no wall-clock timer): it must not end on its own.
  const command = `${testNodeCommand()} -e "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)"`
  let worktree = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker, host }) => {
      const repo = dirname(dir)
      worktree = taskACommit(repo, fake)
      await approvedRound({ bin, fake, worker }, NO_FOLLOW_UPS)
      const started = (await worker.request('task.merge', { key: TASK_A_KEY })) as { view: MergeView }
      assert.equal(started.view.phase, 'checking')
      await waitFor(() => eventLines(dir).find((line) => line.type === 'merge-step' && line.text === 'Project check: running'))
      // The section is saved with the running check: what a reload finds on disk.
      const savedViews = () => (host.data().storage.mergeViews ?? {}) as Record<string, Record<string, MergeView>>
      await waitFor(() => savedViews()[dir]?.[TASK_A_KEY]?.steps.some((step) => step.name === 'Project check' && step.state === 'running'))

      // The plugin reload stops the old worker: the stop kills the check and writes nothing for what it cut off.
      await worker.deactivate()
      await checksCleanedUp(repo)

      // The reloaded board holds the stored section; the run that was cut off wrote nothing, so it tells the stop.
      const reloaded = await mountCheckedWorker(workerModule, { host: boardHost(dir, { storage: structuredClone(host.data().storage) }) })
      try {
        await reloaded.request('board.load', { force: true })
        const merge = eventLines(dir).filter((line) => line.card === TASK_A_KEY && (line.type === 'merge-started' || line.type === 'merge-step'))
        assert.deepEqual(
          merge.map((line) => line.text),
          [
            'Approve & merge started',
            'Merges cleanly with main: running',
            'Project check: running',
            'nothing was merged: The board stopped while the checks ran, so nothing was merged. Approve & merge runs them again.'
          ]
        )
        assert.equal(new Set(merge.map((line) => line.id)).size, merge.length, 'each line once')
        assert.equal(merge.at(-1)?.waitsForYou, true)

        const named = reloaded.logs.filter((line) => line.startsWith('Approve & merge stopped while the checks ran'))
        assert.equal(named.length, 1)
        assert.ok(named[0].includes('Ship it'), named[0])

        const view = ((await reloaded.request('task.mergeStatus', { key: TASK_A_KEY })) as { view: MergeView }).view
        assert.equal(view.phase, 'failed')
        assert.equal(view.message, 'The board stopped while the checks ran, so nothing was merged. Approve & merge runs them again.')
        assert.deepEqual(view.steps.filter((step) => step.kind === 'check').map((step) => step.state), ['skipped'])
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    { git: true, agents: [AGENT_A, AGENT_B], workers: [retained('task_1')], board: { checks: [{ name: 'Project check', command }] } }
  ), () => { if (worktree) return removeTempFolderWithRetry(worktree) })
})

test('a plugin reload that stops Approve & merge while its checks run tells the stop once, from the next start, and leaves the stored section checking', () => {
  // The check blocks until the board's stop kills it (no wall-clock timer): it must not end on its own.
  const command = `${testNodeCommand()} -e "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)"`
  let worktree = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker, host }) => {
      const repo = dirname(dir)
      worktree = taskACommit(repo, fake)
      await approvedRound({ bin, fake, worker }, NO_FOLLOW_UPS)
      const started = (await worker.request('task.merge', { key: TASK_A_KEY })) as { view: MergeView }
      assert.equal(started.view.phase, 'checking')
      await waitFor(() => eventLines(dir).find((line) => line.type === 'merge-step' && line.text === 'Project check: running'))
      // The section is saved with the running check: what a reload finds on disk.
      const storedView = (storage: Record<string, unknown>) => {
        const views = storage.mergeViews as Record<string, Record<string, MergeView>> | undefined
        return views?.[dir]?.[TASK_A_KEY]
      }
      await waitFor(() => storedView(host.data().storage)?.steps.some((step) => step.kind === 'check' && step.state === 'running'))

      // The plugin reload stops the old worker first: its stop kills the running check and writes nothing for it.
      await worker.deactivate()
      await checksCleanedUp(repo)
      const failedLines = () =>
        eventLines(dir).filter(
          (line) => line.card === TASK_A_KEY && line.type === 'merge-step' && (line.waitsForYou || /^(?:Project check: failed|nothing was merged)/.test(line.text))
        )
      assert.deepEqual(failedLines(), [], 'the stopped worker tells nothing for the check its stop cut off')
      assert.equal(storedView(host.data().storage)?.phase, 'checking', 'the stored section still says the checks run')
      assert.deepEqual(storedView(host.data().storage)?.steps.filter((step) => step.kind === 'check').map((step) => step.state), ['running'])

      // The next start reads the stored section and tells the stop the way an Orca restart does.
      const reloadedHost = boardHost(dir, { storage: structuredClone(host.data().storage) })
      const reloaded = await mountCheckedWorker(workerModule, { host: reloadedHost })
      try {
        await reloaded.request('board.load', { force: true })
        const merge = eventLines(dir).filter((line) => line.card === TASK_A_KEY && (line.type === 'merge-started' || line.type === 'merge-step'))
        assert.deepEqual(merge.map((line) => line.text), [
          'Approve & merge started',
          'Merges cleanly with main: running',
          'Project check: running',
          'nothing was merged: The board stopped while the checks ran, so nothing was merged. Approve & merge runs them again.'
        ])
        assert.equal(new Set(merge.map((line) => line.id)).size, merge.length, 'each line once')
        assert.deepEqual([merge.at(-1)?.step, merge.at(-1)?.state, merge.at(-1)?.waitsForYou], [null, 'failed', true])

        const view = ((await reloaded.request('task.mergeStatus', { key: TASK_A_KEY })) as { view: MergeView }).view
        assert.equal(view.phase, 'failed')
        assert.equal(view.message, 'The board stopped while the checks ran, so nothing was merged. Approve & merge runs them again.')
        assert.deepEqual(view.steps.filter((step) => step.kind === 'check').map((step) => step.state), ['skipped'])

        const named = reloaded.logs.filter((line) => line.startsWith('Approve & merge stopped while the checks ran'))
        assert.equal(named.length, 1)
        assert.ok(named[0].includes('Ship it'), named[0])
        assert.equal(storedView(reloadedHost.data().storage)?.phase, 'checking', 'the start saved nothing over the stored section')
      } finally {
        await reloaded.deactivate()
      }

      // A further reload finds the same stored section and writes no second failure line: the log's id covers it.
      const thirdHost = boardHost(dir, { storage: structuredClone(reloadedHost.data().storage) })
      assert.equal(storedView(thirdHost.data().storage)?.phase, 'checking')
      const third = await mountCheckedWorker(workerModule, { host: thirdHost })
      try {
        await third.request('board.load', { force: true })
        assert.equal(failedLines().length, 1, 'the stop is told once, also across a further start')
      } finally {
        await third.deactivate()
      }
    },
    { git: true, agents: [AGENT_A, AGENT_B], workers: [retained('task_1')], board: { checks: [{ name: 'Project check', command }] } }
  ), () => { if (worktree) return removeTempFolderWithRetry(worktree) })
})

test('a plugin reload that stops Approve & merge during the trial merge saves nothing, so the next starts tell the stop once', () => {
  // A post-checkout hook holds the temporary worktree's checkout: the stop lands in the trial merge, before any check.
  const command = `${testNodeCommand()} -e "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)"`
  let worktree = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker, host }) => {
      const repo = dirname(dir)
      worktree = taskACommit(repo, fake)
      await approvedRound({ bin, fake, worker }, NO_FOLLOW_UPS)
      const posix = (path: string) => path.replace(/\\/g, '/')
      const startedFile = join(repo, '.git', 'trial-checkout-started')
      const releaseFile = join(repo, '.git', 'trial-checkout-release')
      mkdirSync(join(repo, '.git', 'hooks'), { recursive: true })
      writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch "${posix(startedFile)}"\nwhile [ ! -f "${posix(releaseFile)}" ]; do sleep 0.2; done\n`)
      chmodSync(join(repo, '.git', 'hooks', 'post-checkout'), 0o755)
      const storedView = (storage: Record<string, unknown>) => {
        const views = storage.mergeViews as Record<string, Record<string, MergeView>> | undefined
        return views?.[dir]?.[TASK_A_KEY]
      }
      const started = (await worker.request('task.merge', { key: TASK_A_KEY })) as { view: MergeView }
      assert.equal(started.view.phase, 'checking')
      try {
        await waitFor(() => existsSync(startedFile) || undefined, WAIT_MS, "the temporary worktree's checkout to start")
        await waitFor(() => storedView(host.data().storage)?.steps.some((step) => step.kind === 'trial' && step.state === 'running'))
        const stoppedAt = storedView(host.data().storage)?.updatedAt
        assert.ok(stoppedAt, 'the section was saved with the trial merge running')

        // The storage a new worker reads when the plugin reloads: the section saved while the trial ran. (A second
        // board mounted now would sweep the temporary worktree in flight, so it is mounted after the run ends.)
        const stoppedStorage = structuredClone(host.data().storage)
        await worker.deactivate()
        // The hook's work goes on to its end: the trial merge finishes and the truncated run removes its worktree.
        writeFileSync(releaseFile, '')
        await checksCleanedUp(repo)
        await waitForBoardWork()
        assert.equal(storedView(host.data().storage)?.updatedAt, stoppedAt, 'the stopped run saved nothing over the stored section')
        assert.equal(storedView(host.data().storage)?.phase, 'checking')

        // The start that read the section before the run ended tells the stop.
        const reloaded = await mountCheckedWorker(workerModule, { host: boardHost(dir, { storage: stoppedStorage }) })
        try {
          await reloaded.request('board.load', { force: true })
        } finally {
          await reloaded.deactivate()
        }

        // A further start reads the stored section as it is now, so the stop is told once, not once per start.
        const thirdHost = boardHost(dir, { storage: structuredClone(host.data().storage) })
        const third = await mountCheckedWorker(workerModule, { host: thirdHost })
        try {
          await third.request('board.load', { force: true })
          const failureLines = () =>
            eventLines(dir).filter(
              (line) => line.card === TASK_A_KEY && line.type === 'merge-step' && (line.waitsForYou || /^(?:Project check: failed|nothing was merged)/.test(line.text))
            )
          assert.equal(failureLines().length, 1, 'the stop is told once, also across a further start')
        } finally {
          await third.deactivate()
        }
      } finally {
        writeFileSync(releaseFile, '')
      }
    },
    { git: true, agents: [AGENT_A, AGENT_B], workers: [retained('task_1')], board: { checks: [{ name: 'Project check', command }] } }
  ), () => { if (worktree) return removeTempFolderWithRetry(worktree) })
})

test('a stop during the cleanup of a run that failed on its own tells that failure, not the stop', () => {
  // A post-checkout hook holds the temporary worktree's checkout, so the test can make the run throw its own error.
  const command = `${testNodeCommand()} -e "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)"`
  let worktree = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker, host }) => {
      const repo = dirname(dir)
      worktree = taskACommit(repo, fake)
      await approvedRound({ bin, fake, worker }, NO_FOLLOW_UPS)
      const posix = (path: string) => path.replace(/\\/g, '/')
      const startedFile = join(repo, '.git', 'trial-checkout-started')
      const releaseFile = join(repo, '.git', 'trial-checkout-release')
      mkdirSync(join(repo, '.git', 'hooks'), { recursive: true })
      writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch "${posix(startedFile)}"\nwhile [ ! -f "${posix(releaseFile)}" ]; do sleep 0.2; done\n`)
      chmodSync(join(repo, '.git', 'hooks', 'post-checkout'), 0o755)
      const removal = holdCheckWorktreeRemoval()
      try {
        await worker.request('task.merge', { key: TASK_A_KEY })
        await waitFor(() => existsSync(startedFile) || undefined, WAIT_MS, "the temporary worktree's checkout to start")
        // The run's own error, thrown while it is not stopped: the team setting cannot be read after the trial merge.
        writeFileSync(join(dir, 'team.json'), '{ not json')
        writeFileSync(releaseFile, '')
        await removal.heldPath()
        // The stop lands while the failed run removes its temporary worktree.
        await worker.deactivate()
      } finally {
        writeFileSync(releaseFile, '')
        removal.release()
      }
      await waitForBoardWork()
      const failed = eventLines(dir).filter((line) => line.card === TASK_A_KEY && line.type === 'merge-step' && line.state === 'failed')
      assert.equal(failed.length, 1, 'the error is told once, as before the stop')
      assert.match(failed[0].text, /^nothing was merged: /)
      assert.equal(failed[0].waitsForYou, true)
      const views = host.data().storage.mergeViews as Record<string, Record<string, MergeView>>
      assert.equal(views[dir][TASK_A_KEY].phase, 'failed')
    },
    { git: true, agents: [AGENT_A, AGENT_B], workers: [retained('task_1')], board: { checks: [{ name: 'Project check', command }] } }
  ), () => { if (worktree) return removeTempFolderWithRetry(worktree) })
})

test('Approve & merge refuses a retry at the temporary worktree removal cap and accepts the next click', () =>
  withMergeRetryBoard(`${testNodeCommand()} -e "process.exit(1)"`, async ({ repo, worker, approve }) => {
    setMergeTiming({ cleanupWaitMs: 250 })
    const removal = holdCheckWorktreeRemoval()
    try {
      await approve()
      assert.equal((await mergeEnd(worker)).phase, 'failed')
      const heldPath = await removal.heldPath()
      const before = mergePosts(worker).length
      await assert.rejects(approve, /last run is still removing its temporary worktree\. Try again in a moment\./)
      assert.equal(mergePosts(worker).length, before)
      assert.ok(existsSync(heldPath))

      removal.release()
      await checksCleanedUp(repo)
      setMergeTiming(null)
      assert.equal((await approve()).view.phase, 'checking')
      assert.equal((await mergeEnd(worker, before)).phase, 'failed')
    } finally {
      removal.release()
      await checksCleanedUp(repo)
    }
  }))

test('Approve & merge runs the checks on the merge in a temporary worktree, lands the task as one commit with --no-ff, marks it Merged, cleans up and tells Done once', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker, host }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 3)
      const tasks = approvedShip()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      const board = (await worker.request('board.load', { force: true })) as BoardResult
      assert.equal(board.ok && board.snapshot.items.find((item) => item.key === SHIP_KEY)?.state, 'reviewed')
      const ready = ((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }).view
      assert.deepEqual([ready.phase, ready.base, ready.commit?.subject, ready.commit?.count, ready.totals], ['ready', 'main', 'feat: ship it', 3, { files: 1, added: 1, removed: 1 }])

      const started = (await worker.request('task.merge', { key: SHIP_KEY })) as { view: MergeView }
      assert.equal(started.view.phase, 'checking', 'the request answers once the run started')
      const done = await mergeEnd(worker)
      assert.equal(done.phase, 'merged', `${done.message} ${JSON.stringify(done.steps)}`)
      assert.deepEqual(
        done.steps.map((entry) => `${entry.name}: ${entry.state}`),
        [
          'One commit of its own: passed',
          'Message is <type>: <summary>: passed',
          "Task's worktree is clean: passed",
          "Team's checkout is clean and on main: passed",
          'Merges cleanly with main: passed',
          'The merge has the change: passed',
          'Merge into main: passed'
        ]
      )
      assert.deepEqual(done.steps.map((entry) => entry.kind), ['shape', 'shape', 'shape', 'shape', 'trial', 'check', 'land'])
      assert.deepEqual(done.steps.filter((entry) => entry.name.startsWith('Merge ')).map((entry) => entry.kind), ['land'], 'only the merge is named Merge')
      assert.deepEqual(
        mergeGroups(done.steps).map((group) => [group.name, group.steps.map((entry) => entry.name), group.open]),
        [
          ['Ready to land', ['One commit of its own', 'Message is <type>: <summary>', "Task's worktree is clean", "Team's checkout is clean and on main"], false],
          ['Checks on the merge result', ['Merges cleanly with main', 'The merge has the change'], false],
          ['Merge', ['Merge into main'], true]
        ]
      )
      assert.match(done.steps[4].detail, /^Tried in a temporary worktree of main at [0-9a-f]{7}: no conflicts\.$/)
      assert.match(done.steps[6].detail, /^Merge commit [0-9a-f]{7,} in the team's checkout \(git merge --no-ff\)\. The 3 commits landed as one, [0-9a-f]{7}\.$/)
      assert.match(done.steps[0].detail, /3 commits: they land as one/)
      assert.equal(done.steps[5].command, readmeHas('shipped 3'), 'the command that runs is saved whole')
      // One commit and its merge commit on main; the branch, its worktree and the checks' worktree are gone.
      assert.equal(String(git(repo, 'log', '--graph', '--format=%s', 'main')).replace(/\s+$/gm, ''), "*   Merge branch 'orchestra/agent-a-ship-it'\n|\\\n| * feat: ship it\n|/\n* first")
      const body = String(git(repo, 'log', '-1', '--format=%B', 'main'))
      for (const part of ['Task: Ship it', 'Shipped it', 'Ships the thing, because it was asked.', 'Review: Approve by Agent B: Approve: looks good']) assert.ok(body.includes(part), body)
      assert.ok(!hasShipBranch(repo), 'the cleanup deleted the branch')
      assert.ok(!existsSync(wt), "the task's worktree is removed")
      assert.deepEqual(checkWorktreesOf(repo), [], 'no temporary worktree of the checks is left')
      assert.deepEqual(fake.worktrees.map((row) => row.path), [repo])
      assert.deepEqual(workerState(fake), { task_1: 'released', task_2: 'released' }, 'every session of the card is closed')
      assert.ok(!fake.calls.some((call) => call.includes('push')), 'nothing is pushed')
      const merge = String(git(repo, 'rev-parse', '--short', 'HEAD')).trim()
      const review = readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8').split('\n## Review\n')[1] ?? ''
      assert.ok(review.startsWith('Merged — ') && review.endsWith(` UTC (merged by Orchestra Board: orchestra/agent-a-ship-it is in main at ${merge}).\n`), review)
      // The notice comes after the section's last post (the board first drops the stored section), so wait for it.
      const told = `"Ship it" is Done · Merged into main (${merge}). Closed 2 sessions of the task. Removed the worktree and deleted the branch`
      await waitFor(() => notices(worker).find((text) => text.startsWith(told)))
      const doneShown = () => shown(host).filter((entry) => entry.title.startsWith('Done'))
      await waitFor(() => (doneShown().length ? true : undefined))

      // After the cleanup the Report tab and the Merge section read the card's history.
      await worker.request('board.load', { force: true })
      await worker.request('board.load', { force: true })
      await waitForBoardWork()
      // One Done notification: the merge's own; a refresh that finds the merged card (as a merge made outside the
      // board, or a Done card) tells nothing again.
      assert.deepEqual(doneShown().map((entry) => [entry.title, entry.body.startsWith(told)]), [['Done · Merged', true]])
      assert.equal(notices(worker).filter((text) => text.includes('is Done')).length, 1, 'one toast')
      const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
      assert.deepEqual([detail.item.column, detail.item.state], ['Done', 'merged'])
      assert.deepEqual((detail.item.rounds ?? []).flatMap((round) => (round.commits ?? []).map((commit) => commit.subject)), ['feat: ship it'], 'the task as its one commit')
      const after = ((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }).view
      assert.equal(after.phase, 'merged')
      assert.equal(after.merge?.hash.slice(0, merge.length), merge)
      assert.deepEqual(after.totals, { files: 1, added: 1, removed: 1 })
      assert.equal(after.steps.length, 7)
      assert.equal(after.cleanupLeft, false)
      assert.match(after.cleanup ?? '', /Removed the worktree and deleted the branch orchestra\/agent-a-ship-it/)
      // The cleanup part by part, for the Cleanup step.
      const result = after.cleanupResult
      assert.deepEqual(result?.sessions, { closed: 2, moved: 0, kept: [], error: null })
      assert.deepEqual([result?.worktree.state, result?.branch.state], ['done', 'done'])
      assert.deepEqual(
        cleanupLines(result as CleanupResult).map((line) => [line.label, line.state]),
        [['Sessions', 'done'], ['Worktree', 'done'], ['Branch', 'done']]
      )
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1'), retained('task_2')], board: { checks: [{ name: 'The merge has the change', command: readmeHas('shipped 3') }] } }
  ), () => removeTempFolder(wt))
})

test('a board pass runs to its end while Approve & merge holds the card after its merge commit, and the card is Done · Merged once released', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      const tasks = approvedShip()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })
      // No pass is in flight when the landing starts: the import below is a later step of a pass the hold finds.
      await waitForBoardWork()

      const started = join(repo, '.git', 'landing-started')
      const release = join(repo, '.git', 'landing-release')
      // A post-merge hook holds the team's checkout with the merge commit already made. A trial merge makes no commit,
      // and a temporary worktree's .git is a file, so only the landing in the team's checkout holds.
      mkdirSync(join(repo, '.git', 'hooks'), { recursive: true })
      writeFileSync(
        join(repo, '.git', 'hooks', 'post-merge'),
        `#!/bin/sh\nif [ -d .git ]; then\n  touch "${started.replace(/\\/g, '/')}"\n  while [ ! -f "${release.replace(/\\/g, '/')}" ]; do sleep 0.2; done\nfi\n`
      )
      chmodSync(join(repo, '.git', 'hooks', 'post-merge'), 0o755)
      const shownBefore = mergePosts(worker).length
      const head = String(git(repo, 'rev-parse', '--short', 'HEAD')).trim()
      await worker.request('task.merge', { key: SHIP_KEY })
      try {
        await waitFor(() => existsSync(started) || undefined, WAIT_MS, "the landing's merge to run")
        const merge = String(git(repo, 'rev-parse', '--short', 'HEAD')).trim()
        assert.notEqual(merge, head, 'the merge commit is in the base')
        assert.equal(String(git(repo, 'rev-list', '--count', 'orchestra/agent-a-ship-it', '^main')).trim(), '0', 'the branch is merged into the base')
        const spec = join(dir, 'tasks', 'agent-a-ship-it.md')
        assert.ok(!readFileSync(spec, 'utf8').includes('Merged — '), 'the Merged mark is not written yet')

        // A task file put in inbox/ during the hold: only a pass that goes on past its merge check imports it.
        mkdirSync(join(dir, 'inbox'), { recursive: true })
        const inbox = join(dir, 'inbox', 'read-while-landing.md')
        writeFileSync(inbox, '# Task: Read while landing\n\n**Priority:** P2\n\nReads.\n')
        const old = new Date(Date.now() - 60_000)
        utimesSync(inbox, old, old)
        await worker.request('board.load', { force: true })
        await waitFor(
          () => (existsSync(join(dir, 'tasks', 'unassigned-read-while-landing.md')) ? true : undefined),
          60_000,
          'the pass to import the inbox file while the landing is held'
        )
        assert.ok(existsSync(started) && !existsSync(release), 'the landing is still held')
      } finally {
        writeFileSync(release, '')
      }
      const done = await mergeEnd(worker, shownBefore)
      rmSync(join(repo, '.git', 'hooks', 'post-merge'), { force: true })
      assert.equal(done.phase, 'merged', `${done.message} ${JSON.stringify(done.steps)}`)
      const merge = String(git(repo, 'rev-parse', '--short', 'HEAD')).trim()
      await waitFor(() => notices(worker).find((text) => text.startsWith(`"Ship it" is Done · Merged into main (${merge}).`)))

      // A refresh after the run ended finds the card Done, not a merge outside the board: one Merged line and one Done
      // notice, as before.
      await settle(worker, 2)
      const specText = readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      const mergedLines = reviewLinesOf(specText).filter((line) => line.startsWith('Merged — '))
      assert.equal(mergedLines.length, 1, 'one Merged line')
      assert.ok(mergedLines[0].endsWith(` UTC (merged by Orchestra Board: orchestra/agent-a-ship-it is in main at ${merge}).`), mergedLines[0])
      assert.equal(notices(worker).filter((text) => text.includes('is Done · Merged')).length, 1, 'one Done notice')
      assert.deepEqual(notices(worker).filter((text) => text.includes('outside the board')), [])
      assert.ok(!hasShipBranch(repo) && !existsSync(wt), 'the cleanup removed the worktree and the branch')
      const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
      assert.deepEqual([detail.item.column, detail.item.state], ['Done', 'merged'])
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1'), retained('task_2')] }
  ), () => removeTempFolder(wt))
})

test('a round its worker reported as failed starts no review by itself; once its review approves, Approve & merge runs the checks and merges it', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    // The spec names its reviewer, and reviews start by themselves: a completed round's review would start at once.
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      // The worker did the work and reported, but marked the round failed: a check outside its change exits non-zero.
      const reported = {
        ...shippedTask('task_1', '2026-11-09 08:00:00'),
        status: 'failed',
        result: JSON.stringify({ outcome: 'failed', subject: 'Shipped it', body: 'The change is ready.', filesModified: ['README.md'] })
      } as OrcaTaskRow
      fake.tasks.push(reported)
      boardSees(bin, fake.tasks)
      const failed = await shipItCard(worker)
      assert.deepEqual([failed?.column, failed?.state, failed?.label], ['Under Review', 'failed', 'Failed: needs a look'])
      await worker.request('board.load', { force: true })
      await waitForBoardWork()
      assert.equal(fake.tasks.length, 1, 'the board starts no review of it by itself')
      assert.equal(((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView | null }).view, null)
      await assert.rejects(() => worker.request('task.merge', { key: SHIP_KEY }), /is not ready to merge\. Round 1 has no review yet\./)

      // The person starts its review: the card shows it, and Approve & merge waits for it.
      const reply = (await worker.request('task.review', { key: SHIP_KEY, reviewer: 'agent-b' })) as { message: string }
      assert.match(reply.message, /^Agent B is reviewing it \(Orca task task_2\)/)
      const brief = readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it.md'), 'utf8')
      assert.match(brief, /^- The worker reported the round as failed\. Check whether what failed comes from the change or from outside it/m)
      boardSees(bin, fake.tasks)
      const reviewing = await shipItCard(worker)
      assert.deepEqual([reviewing?.state, reviewing?.label], ['reviewing', 'In review: Agent B'])
      await assert.rejects(() => worker.request('task.merge', { key: SHIP_KEY }), /The review of round 1 has not finished\./)

      // The review approves: Approve & merge runs the project's checks on the merge and merges it.
      finish(fake.tasks[1], 'Approve: the failing check is outside the change', 'Read it all.')
      boardSees(bin, fake.tasks)
      const reviewed = await shipItCard(worker)
      assert.deepEqual([reviewed?.state, reviewed?.label], ['reviewed', 'Reviewed by Agent B'])
      assert.equal(((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }).view.phase, 'ready')
      await worker.request('task.merge', { key: SHIP_KEY })
      const done = await mergeEnd(worker)
      assert.equal(done.phase, 'merged', `${done.message} ${JSON.stringify(done.steps)}`)
      assert.deepEqual(done.steps.filter((entry) => entry.kind === 'check').map((entry) => `${entry.name}: ${entry.state}`), ['The merge has the change: passed'])
      assert.equal(String(git(repo, 'log', '-1', '--format=%s', 'main')).trim(), "Merge branch 'orchestra/agent-a-ship-it'")
      const lines = readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8').split('\n## Review\n')[1] ?? ''
      assert.ok(lines.startsWith('Merged — '), lines)
      await worker.request('board.load', { force: true })
      const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
      assert.deepEqual([detail.item.column, detail.item.state], ['Done', 'merged'], 'it reads Merged, not a failure resolved')
      assert.equal(((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }).view.phase, 'merged', 'its Merge section shows what landed')
      const { plan } = (await worker.request('task.removePlan', { key: SHIP_KEY })) as { plan: RemovalPlan }
      assert.equal(plan.refused, `"Ship it" is Merged: its work is in the base branch's history, so it cannot be removed.`)
    },
    {
      git: true,
      agents: [AGENT_B],
      workers: [retained('task_1'), retained('task_2')],
      board: { picker: 'lead', lead: 'agent-a', checks: [{ name: 'The merge has the change', command: readmeHas('shipped 1') }] }
    }
  ), () => removeTempFolder(wt))
})

test("Approve & merge removes the worktree and the branch when round 1's session continued in round 2's terminal", () => {
  const review = '# Agent B\n\n---\n\n# Task: Review — Ship it\n\n**Priority:** P1\n**Reviews:** tasks/agent-a-ship-it.md (round 2)\n\nReview it.\n'
  const report = (subject: string) => JSON.stringify({ outcome: 'succeeded', subject, body: `${subject}, because it was asked.`, filesModified: ['README.md'] })
  const tasks: OrcaTaskRow[] = [
    { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00', result: report('Shipped it') } as OrcaTaskRow,
    { id: 'task_2', spec: SHIP_REWORKED, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 09:00:00', result: report('Fixed it') } as OrcaTaskRow,
    { id: 'task_3', spec: review, status: 'completed', task_title: 'Agent B: Review — Ship it', created_at: '2026-11-09 10:00:00', result: JSON.stringify({ outcome: 'succeeded', subject: 'Approve: looks good', body: 'Read it all.' }) } as OrcaTaskRow
  ]
  // As Orca lists them: round 2 runs in round 1's terminal, which Orca moved to round 2's Dispatch.
  const workers: WorkerRow[] = [
    { dispatchId: 'ctx_task_1', taskId: 'task_1', terminal: 'term_work', terminalState: 'retained' },
    { dispatchId: 'ctx_task_2', taskId: 'task_2', terminal: 'term_work', terminalState: 'released' },
    { dispatchId: 'ctx_task_3', taskId: 'task_3', terminal: 'term_review', terminalState: 'reclaimable' }
  ]
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP_REWORKED, 'agent-b-review-ship-it.md': review },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      fake.releases.ctx_task_1 = { state: 'retained', reason: 'ownership_transferred' }
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })
      await worker.request('task.merge', { key: SHIP_KEY })
      const done = await mergeEnd(worker)
      assert.equal(done.phase, 'merged', `${done.message} ${JSON.stringify(done.steps)}`)
      assert.ok(!hasShipBranch(repo), 'the cleanup deleted the branch')
      assert.ok(!existsSync(wt), "the task's worktree is removed")
      const told = await waitFor(() => notices(worker).find((text) => text.includes('is Done · Merged')))
      assert.match(told, /Removed the worktree and deleted the branch orchestra\/agent-a-ship-it/)
      assert.ok(!told.includes('kept open'), told)
      await worker.request('board.load', { force: true })
      const after = ((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }).view
      assert.equal(after.cleanupLeft, false)
    },
    { git: true, agents: [AGENT_B], workers }
  ), () => removeTempFolder(wt))
})

test("Approve & merge closes a session Orca holds no terminal for, removes the worktree, and leaves the card nothing for Clean up", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      // Round 1's Dispatch has a terminal handle in Orca's list, and Orca holds no terminal for it: nothing to close.
      fake.releases.ctx_task_1 = { state: 'retained', reason: 'no_owned_resource' }
      const tasks = approvedShip()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })
      await worker.request('task.merge', { key: SHIP_KEY })
      const done = await mergeEnd(worker)
      assert.equal(done.phase, 'merged', `${done.message} ${JSON.stringify(done.steps)}`)
      assert.match(done.cleanup ?? '', /^Closed 1 session of the task\. 1 session had no terminal left to close\. Removed the worktree and deleted the branch orchestra\/agent-a-ship-it/)
      assert.ok(!(done.cleanup ?? '').includes('kept open'), done.cleanup ?? '')
      assert.ok(!hasShipBranch(repo), 'the cleanup deleted the branch')
      assert.ok(!existsSync(wt), "the task's worktree is removed")
      const told = await waitFor(() => notices(worker).find((text) => text.includes('is Done · Merged')))
      assert.match(told, /Removed the worktree and deleted the branch orchestra\/agent-a-ship-it/)
      assert.ok(!told.includes('kept open'), told)
      // Nothing is left over: the Merge section offers no Clean up, nor does the card's details.
      await worker.request('board.load', { force: true })
      const after = ((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }).view
      assert.equal(after.cleanupLeft, false)
      const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
      assert.equal(detail.item.cleanup ?? null, null, 'no Left over row')
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1'), retained('task_2')] }
  ), () => removeTempFolder(wt))
})

test('Approve & merge that keeps the worktree still offers its Clean up, as the same card does after Clean up', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      // A person's session is open in the worktree, so the cleanup closes the card's sessions and keeps it.
      fake.terminals.push({ handle: 'term_person', title: 'My session', worktreePath: wt, connected: true, orphaned: false, agentIdentity: 'claude' })
      const tasks = approvedShip()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })
      await worker.request('task.merge', { key: SHIP_KEY })
      const done = await mergeEnd(worker)
      assert.equal(done.phase, 'merged', `${done.message} ${JSON.stringify(done.steps)}`)
      assert.match(done.cleanup ?? '', /Kept the worktree and the branch orchestra\/agent-a-ship-it/)
      assert.equal(done.cleanupLeft, true, 'the Cleanup step offers Clean up')
      await worker.request('board.load', { force: true })
      const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
      assert.deepEqual(detail.item.cleanup, { sessions: 0, worktree: wt, branch: null, inMergeSection: true }, "the details read the card's Clean up too")
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1'), retained('task_2')] }
  ), () => removeTempFolder(wt))
})

test("a task with a commit in each of two rounds lands as one commit, and after the cleanup round 1 still shows its own commit", () => {
  const review = '# Agent B\n\n---\n\n# Task: Review — Ship it\n\n**Priority:** P1\n**Reviews:** tasks/agent-a-ship-it.md (round 2)\n\nReview it.\n'
  const report = (subject: string) => JSON.stringify({ outcome: 'succeeded', subject, body: `${subject}, because it was asked.`, filesModified: ['README.md'] })
  const tasks: OrcaTaskRow[] = [
    { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00', result: report('Shipped it') } as OrcaTaskRow,
    { id: 'task_2', spec: SHIP_REWORKED, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 09:00:00', result: report('Fixed it') } as OrcaTaskRow,
    { id: 'task_3', spec: review, status: 'completed', task_title: 'Agent B: Review — Ship it', created_at: '2026-11-09 10:00:00', result: JSON.stringify({ outcome: 'succeeded', subject: 'Approve: looks good', body: 'Read it all.' }) } as OrcaTaskRow
  ]
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP_REWORKED, 'agent-b-review-ship-it.md': review },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = `${repo}-ship-it`
      git(repo, 'worktree', 'add', '-q', '-b', 'orchestra/agent-a-ship-it', wt)
      // A CLI that did not amend: one commit while round 1 ran, another while round 2 ran.
      const commitAt = (text: string, subject: string, at: string) => {
        writeFileSync(join(wt, 'README.md'), text)
        execFileSync('git', ['-C', wt, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-am', subject], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } })
      }
      commitAt('# Repo, round 1\n', 'feat: ship it', '2026-11-09T08:30:00Z')
      commitAt('# Repo, round 2\n', 'feat: ship it, fixed', '2026-11-09T09:30:00Z')
      fake.worktrees.push({ id: `repo1::${wt}`, repoId: 'repo1', path: wt, branch: 'refs/heads/orchestra/agent-a-ship-it', baseRef: 'main' })
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })
      const ready = ((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }).view
      assert.deepEqual([ready.phase, ready.commit?.count], ['ready', 2])

      await worker.request('task.merge', { key: SHIP_KEY })
      const done = await mergeEnd(worker)
      assert.equal(done.phase, 'merged', `${done.message} ${JSON.stringify(done.steps)}`)
      assert.equal(String(git(repo, 'log', '--graph', '--format=%s', 'main')).replace(/\s+$/gm, ''), "*   Merge branch 'orchestra/agent-a-ship-it'\n|\\\n| * feat: ship it, fixed\n|/\n* first")
      assert.ok(!hasShipBranch(repo), 'the cleanup deleted the branch')

      await worker.request('board.load', { force: true })
      const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
      assert.deepEqual([detail.item.column, detail.item.state], ['Done', 'merged'])
      assert.deepEqual(
        (detail.item.rounds ?? []).map((round) => [round.round, (round.commits ?? []).map((commit) => commit.subject)]),
        [
          [1, ['feat: ship it']],
          [2, ['feat: ship it, fixed']]
        ],
        "round 1 keeps its own commit; round 2 shows the one commit that landed"
      )
      const landed = String(git(repo, 'rev-parse', 'main^2')).trim()
      assert.equal(detail.item.rounds?.[1].commits?.[0].hash, landed)
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1'), retained('task_2'), retained('task_3')] }
  ), () => removeTempFolder(wt))
})

test('Approve & merge merges nothing when a check fails, the checkout is dirty or on another branch, or the review asks for changes', () => {
  const command = `${testNodeCommand()} -e "console.error('src/worker.ts(1,1): error TS2304'); process.exit(2)"`
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      const tasks = approvedShip()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })
      const unmerged = async () => {
        await checksCleanedUp(repo)
        assert.equal(String(git(repo, 'log', '--merges', '--format=%s', 'main')), '', 'nothing was merged')
        assert.ok(hasShipBranch(repo) && existsSync(wt), 'the branch and its worktree stay')
        assert.deepEqual(checkWorktreesOf(repo), [], 'no temporary worktree of the checks is left')
      }

      // A failing check: its command and the end of its output.
      await worker.request('task.merge', { key: SHIP_KEY })
      const failed = await mergeEnd(worker)
      assert.equal(failed.phase, 'failed')
      const step = failed.steps.find((entry) => entry.state === 'failed')
      assert.deepEqual([step?.name, step?.detail], ['Worker typecheck', 'Exit code 2.'])
      assert.match(step?.output ?? '', /src\/worker\.ts\(1,1\): error TS2304/)
      assert.equal(failed.message ?? '', `Worker typecheck failed (\`${command}\`), so nothing was merged.`)
      // The check failed on its own: the board tells it, marked, as today (no stop, so nothing is kept back).
      const failedStepLines = () => eventLines(dir).filter((line) => line.card === SHIP_KEY && line.type === 'merge-step' && line.state === 'failed')
      await waitFor(() => failedStepLines().length || undefined)
      assert.deepEqual(failedStepLines().map((line) => [line.text, line.waitsForYou]), [['Worker typecheck: failed (Exit code 2.)', true]])
      await unmerged()

      // A dirty checkout: the landing shape says which, before any check runs.
      writeFileSync(join(repo, 'scratch.txt'), 'x')
      const before = mergePosts(worker).length
      await worker.request('task.merge', { key: SHIP_KEY })
      const dirty = await mergeEnd(worker, before)
      assert.equal(dirty.phase, 'failed')
      assert.deepEqual(dirty.steps.map((entry) => entry.state), ['passed', 'passed', 'passed', 'failed'])
      assert.match(dirty.message ?? '', /team's checkout is clean and on main failed \(1 uncommitted file\)/)
      assert.deepEqual(dirty.steps[3].checkout, {
        root: repo,
        base: 'main',
        branch: 'main',
        files: [{ path: 'scratch.txt', kind: 'untracked', empty: false }],
        more: 0
      })
      await unmerged()
      rmSync(join(repo, 'scratch.txt'))

      // An empty untracked file is named once in the event log.
      writeFileSync(join(repo, 'Board'), '')
      const beforeEmptyFile = mergePosts(worker).length
      await worker.request('task.merge', { key: SHIP_KEY })
      assert.equal((await mergeEnd(worker, beforeEmptyFile)).phase, 'failed')
      await waitForBoardWork()
      const checkoutFailures = mergePosts(worker).slice(beforeEmptyFile).filter((view) =>
        view.steps.some((step) => step.state === 'failed' && step.checkout?.files.some((file) => file.path === 'Board'))
      )
      assert.equal(checkoutFailures.length, 1, 'the failed checkout step is published once')
      const checkoutLine = `Team's checkout is clean and on main: failed (${repo}: 1 uncommitted file: Board (untracked, empty file))`
      assert.equal(failedStepLines().filter((line) => line.text === checkoutLine).length, 1)
      await unmerged()
      rmSync(join(repo, 'Board'))

      // The checkout on another branch.
      git(repo, 'checkout', '-q', '-b', 'other')
      const again = mergePosts(worker).length
      await worker.request('task.merge', { key: SHIP_KEY })
      const elsewhere = await mergeEnd(worker, again)
      assert.match(elsewhere.message ?? '', /it is on other, not main/)
      assert.deepEqual(elsewhere.steps[3].checkout, { root: repo, base: 'main', branch: 'other', files: [], more: 0 })
      git(repo, 'checkout', '-q', 'main')
      await unmerged()

      // A review that asks for changes: no Merge section, and Approve & merge is refused.
      const changes = approvedShip('Request changes: the typecheck fails')
      fake.tasks.splice(0, fake.tasks.length, ...changes)
      boardSees(bin, changes)
      await worker.request('board.load', { force: true })
      assert.equal(((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView | null }).view, null)
      await assert.rejects(() => worker.request('task.merge', { key: SHIP_KEY }), /is not ready to merge\. The review of round 1 asks for changes\./)
      await unmerged()
    },
    {
      git: true,
      agents: [AGENT_B],
      workers: [retained('task_1')],
      board: { checks: [{ name: 'Worker typecheck', command }] }
    }
  ), () => removeTempFolder(wt))
})

for (const [board, expectedMinutes, detail] of [
  [{ checkMinutes: 30 }, 30, 'Stopped after 30 minutes, the Check time limit in Settings → Board.'],
  [{ checkMinutes: 1 }, 1, 'Stopped after 1 minute, the Check time limit in Settings → Board.'],
  [{}, 20, 'Stopped after 20 minutes, the Check time limit in Settings → Board.']
] as const) {
  test(`Approve & merge stops a check at the Check time limit of ${expectedMinutes} minutes`, () => {
    const command = `${testNodeCommand()} -e "setTimeout(() => process.exit(2), 5000)"`
    let wt = ''
    return runWithCleanup(() => withBoard(
      { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
      async ({ dir, bin, fake, worker }) => {
        const repo = dirname(dir)
        wt = shipCommits(repo, fake, 1)
        const base = git(repo, 'rev-parse', 'main')
        const tasks = approvedShip()
        fake.tasks.push(...tasks)
        boardSees(bin, tasks)
        await worker.request('board.load', { force: true })
        const timeouts: number[] = []
        setMergeTiming({ adjustCheckTimeout: (ms) => {
          timeouts.push(ms)
          return 250
        } })

        await worker.request('task.merge', { key: SHIP_KEY })
        const failed = await mergeEnd(worker)
        await checksCleanedUp(repo)
        assert.deepEqual(timeouts, [expectedMinutes * 60_000])
        assert.equal(failed.phase, 'failed')
        const step = failed.steps.find((entry) => entry.name === 'Slow check')
        assert.equal(step?.state, 'failed')
        assert.equal(step?.detail, detail)
        assert.deepEqual(git(repo, 'rev-parse', 'main'), base, 'nothing was merged')
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { ...board, checks: [{ name: 'Slow check', command }] } }
    ), () => removeTempFolder(wt))
  })
}

test('Approve & merge fails a check whose shell exited while a process it started held its output past the Check time limit', () => {
  const scripts = mkdtempSync(join(tmpdir(), 'orchestra-hold-'))
  const holder = join(scripts, 'hold.cjs')
  // Started by the check's shell and outliving it: the holder keeps the shell's output open until the test's cleanup
  // writes stop.txt, from the temp folder (so it never holds the check's temporary worktree).
  writeFileSync(
    holder,
    [
      "const fs = require('fs')",
      "const os = require('os')",
      "const path = require('path')",
      "const dir = __dirname",
      "fs.writeFileSync(path.join(dir, 'holder.pid'), String(process.pid))",
      'process.chdir(os.tmpdir())',
      "fs.writeFileSync(path.join(dir, 'holding.txt'), String(Date.now()))",
      'const end = Date.now() + 30_000',
      "while (Date.now() < end && !fs.existsSync(path.join(dir, 'stop.txt'))) {",
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)',
      '}',
      "fs.writeFileSync(path.join(dir, 'ended.txt'), String(Date.now()))",
      ''
    ].join('\n')
  )
  const node = `"${process.execPath}"`
  const command = process.platform === 'win32'
    ? `set "ELECTRON_RUN_AS_NODE=1" && start "" /b ${node} "${holder}"`
    : `ELECTRON_RUN_AS_NODE=1 ${node} "${holder}" &`
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      const base = git(repo, 'rev-parse', 'main')
      const tasks = approvedShip()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })
      setMergeTiming({ adjustCheckTimeout: () => 1_000 })

      await worker.request('task.merge', { key: SHIP_KEY })
      const failed = await mergeEnd(worker)
      await checksCleanedUp(repo)
      assert.equal(failed.phase, 'failed')
      const [step, rest] = failed.steps.filter((entry) => entry.kind === 'check')
      assert.equal(step?.state, 'failed')
      assert.equal(
        step?.detail,
        'Its shell exited with code 0, but a process it started still held its output after 2 minutes, the Check time limit in Settings → Board.'
      )
      assert.equal(step?.worker, true, 'a failed check offers Send back with this failure')
      assert.equal(rest?.state, 'skipped', 'the rest of the checks are skipped')
      assert.deepEqual(git(repo, 'rev-parse', 'main'), base, 'nothing was merged')
    },
    {
      git: true,
      agents: [AGENT_B],
      workers: [retained('task_1')],
      board: { checkMinutes: 2, checks: [{ name: 'Holds the output', command }, { name: 'Runs after it', command: readmeHas('shipped 1') }] }
    }
  ), async () => {
    writeFileSync(join(scripts, 'stop.txt'), '')
    await endHolder(scripts)
    removeTempFolder(scripts)
    removeTempFolder(wt)
  })
})

test('a file that appears while the checks run stops the merge with the same list, and the next click lands once it is gone', () => {
  let wt = ''
  const scripts = mkdtempSync(join(tmpdir(), 'orchestra-stray-'))
  const script = join(scripts, 'drop.cjs')
  writeFileSync(
    script,
    [
      "const fs = require('fs')",
      "const path = require('path')",
      "const marker = path.join(__dirname, 'dropped')",
      'if (!fs.existsSync(marker)) {',
      "  fs.writeFileSync(path.join(process.env.ORCHESTRA_CHECKOUT, 'Board'), '')",
      "  fs.writeFileSync(marker, '')",
      '}',
      ''
    ].join('\n')
  )
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      const tasks = approvedShip()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })

      await worker.request('task.merge', { key: SHIP_KEY })
      const stopped = await mergeEnd(worker)
      assert.equal(stopped.phase, 'failed')
      const land = stopped.steps.find((entry) => entry.kind === 'land')
      assert.equal(land?.state, 'failed')
      assert.deepEqual(land?.checkout, {
        root: repo,
        base: 'main',
        branch: 'main',
        files: [{ path: 'Board', kind: 'untracked', empty: true }],
        more: 0
      })
      assert.match(stopped.message ?? '', /the team's checkout is not ready now: 1 uncommitted file\.$/)
      assert.equal(String(git(repo, 'log', '--merges', '--format=%s', 'main')), '', 'nothing was merged')
      assert.ok(existsSync(join(repo, 'Board')), "the check's file is left as it is")
      await checksCleanedUp(repo)

      // The person removes it: the next click checks the shape again, the check drops nothing more, and it lands.
      rmSync(join(repo, 'Board'))
      const before = mergePosts(worker).length
      await worker.request('task.merge', { key: SHIP_KEY })
      const merged = await mergeEnd(worker, before)
      assert.equal(merged.phase, 'merged', merged.message ?? '')
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { checks: [{ name: 'Drop a stray file', command: `${testNodeCommand()} "${script}"` }] } }
  ), () => removeTempFolder(wt), () => removeTempFolder(scripts))
})

/** The end of `orca plugin test .` with one failing test, as the node test runner prints it on Windows. */
const ONE_FAILING_TEST = [
  '✔ adds one and one (0.5917ms)',
  '✖ a triage keeps the commit (1.0646ms)',
  'ℹ tests 2',
  'ℹ fail 1',
  '',
  '✖ failing tests:',
  '',
  'test at src\\a.test.ts:5:1',
  '✖ a triage keeps the commit (1.0646ms)',
  '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
  '  + actual - expected',
  '  ',
  '  + undefined',
  "  - 'abc1234'",
  '  ',
  '      at TestContext.<anonymous> (C:\\work\\plugin\\src\\a.test.ts:7:10)',
  '      at Test.runInAsyncScope (node:async_hooks:228:14) {',
  "    code: 'ERR_ASSERTION'",
  '  }',
  'Plugin tests failed (node exited with 1).',
  ''
].join('\n')

test("a failed check whose output holds the failing-tests block names the test in the step's detail and keeps the block apart from the tail", () => {
  let wt = ''
  const scripts = mkdtempSync(join(tmpdir(), 'orchestra-failing-'))
  const script = join(scripts, 'plugin-tests.cjs')
  writeFileSync(script, `process.stdout.write(${JSON.stringify(ONE_FAILING_TEST)}); process.exit(1)\n`)
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      wt = shipCommits(dirname(dir), fake, 1)
      const tasks = approvedShip()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })
      await worker.request('task.merge', { key: SHIP_KEY })
      const failed = await mergeEnd(worker)
      assert.equal(failed.phase, 'failed')
      const step = failed.steps.find((entry) => entry.state === 'failed')
      assert.deepEqual([step?.name, step?.detail], ['Plugin tests', '1 failing test: src/a.test.ts:5 a triage keeps the commit'])
      assert.equal(step?.failing, "src/a.test.ts:5 a triage keeps the commit\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n  + actual - expected\n\n  + undefined\n  - 'abc1234'")
      assert.match(step?.output ?? '', /✔ adds one and one[\s\S]*Plugin tests failed \(node exited with 1\)\.\s*$/, 'the tail stays as it was')
      const saved = ((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }).view
      assert.equal(saved.steps.find((entry) => entry.state === 'failed')?.failing, step?.failing, 'kept with the Merge section')
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { checks: [{ name: 'Plugin tests', command: `${testNodeCommand()} "${script}"` }] } }
  ), () => removeTempFolder(wt), () => removeTempFolder(scripts))
})

test('a conflict merges nothing and goes to the resolver in the task worktree; after its report a new click checks the moved base again', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      writeFileSync(join(repo, 'README.md'), '# Repo, elsewhere\n')
      git(repo, 'commit', '-q', '-am', 'feat: elsewhere')
      const tasks = approvedShip()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })

      await worker.request('task.merge', { key: SHIP_KEY })
      const conflict = await mergeEnd(worker)
      assert.equal(conflict.phase, 'conflict')
      assert.deepEqual(conflict.conflicts, ['README.md'])
      assert.equal(String(git(repo, 'log', '--merges', '--format=%s', 'main')), '', 'nothing was merged')
      await checksCleanedUp(repo)
      assert.deepEqual(checkWorktreesOf(repo), [])

      // Resolve conflicts starts the resolver Settings names (Agent B) in the task's worktree, with the procedure.
      const resolve = (await worker.request('task.resolve', { key: SHIP_KEY })) as { message: string; view: MergeView }
      assert.equal(resolve.view.phase, 'resolving')
      assert.match(resolve.message, /^Agent B is resolving the conflicts of "Ship it" in its worktree \(Orca task task_3\)\.$/)
      const args = fake.starts.at(-1) as string[]
      assert.equal(args[args.indexOf('--worktree') + 1], 'branch:orchestra/agent-a-ship-it')
      assert.equal(args[args.indexOf('--task-title') + 1], 'Agent B: Resolve conflicts — Ship it')
      const spec = readFileSync(args[args.indexOf('--spec-file') + 1], 'utf8')
      assert.ok(args[args.indexOf('--spec-file') + 1].startsWith(join(dir, 'state', 'resolve')), 'its spec is no card of tasks/')
      for (const part of ['**Resolves:** tasks/agent-a-ship-it.md', 'git rebase main', '`README.md`', 'never abort', 'The task stays one commit']) assert.ok(spec.includes(part), part)
      assert.equal((await readRuns(dir)).at(-1)?.kind, 'resolve')
      assert.equal((await readRuns(dir)).at(-1)?.key, SHIP_KEY)
      // Orca lists the resolver's task; the board shows no card for it.
      boardSees(bin, fake.tasks)
      const board = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(board.ok && !board.snapshot.items.some((item) => item.key === 'task:task_3'))
      const status = async () => ((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }).view
      assert.equal((await status()).phase, 'resolving', 'a resolver Orca does not say exited is still resolving')
      for (const part of ['If a check runs in the background, wait for it to finish', 'Finish the rebase and report with worker_done before you end a turn']) assert.ok(spec.includes(part), part)

      // The resolver rebases and reports: the card is ready to merge again.
      git(wt, 'reset', '-q', '--hard', 'main')
      writeFileSync(join(wt, 'README.md'), '# Repo, elsewhere and shipped\n')
      git(wt, 'commit', '-q', '-am', 'feat: ship it')
      sendMail(bin, { type: 'worker_done', subject: 'Resolved README.md, now abc1234', payload: { taskId: 'task_3', dispatchId: 'ctx_task_3', outcome: 'succeeded' } })
      const resolved = await waitFor(() => mergePosts(worker).find((view) => view.phase === 'resolved'))
      assert.equal(resolved.resolver?.report, 'Resolved README.md, now abc1234')

      // main moves again before the click: the click checks the base as it is now, and finds the new conflict.
      writeFileSync(join(repo, 'README.md'), '# Repo, moved again\n')
      git(repo, 'commit', '-q', '-am', 'feat: moved again')
      const before = mergePosts(worker).length
      await worker.request('task.merge', { key: SHIP_KEY })
      const second = await mergeEnd(worker, before)
      assert.equal(second.phase, 'conflict')
      assert.deepEqual(second.conflicts, ['README.md'])
      const trial = second.steps.find((entry) => entry.kind === 'trial')
      assert.deepEqual([trial?.name, trial?.state], ['Conflicts with main', 'failed'])
      assert.match(trial?.detail ?? '', /conflicts with main/)
      assert.ok(!second.steps.some((entry) => entry.kind === 'land'), 'no merge step')
      const checks = mergeGroups(second.steps).find((group) => group.id === 'checks')
      assert.deepEqual([checks?.state, checks?.open, checks?.failed], ['failed', true, 0], 'the Checks group is open with its conflict marked')
      assert.equal(String(git(repo, 'log', '--merges', '--format=%s', 'main')), '', 'nothing was merged')
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' } }
  ), () => removeTempFolder(wt))
})

/** main moves on README.md after Ship it's branch left it; Approve & merge then finds the conflict. Returns the task's worktree. */
async function shipConflict(repo: string, bin: string, fake: FakeOrca, worker: MountedWorker): Promise<string> {
  const wt = shipCommits(repo, fake, 1)
  writeFileSync(join(repo, 'README.md'), '# Repo, elsewhere\n')
  git(repo, 'commit', '-q', '-am', 'feat: elsewhere')
  const tasks = approvedShip()
  fake.tasks.push(...tasks)
  boardSees(bin, tasks)
  await worker.request('board.load', { force: true })
  const before = mergePosts(worker).length
  await worker.request('task.merge', { key: SHIP_KEY })
  const conflict = await mergeEnd(worker, before)
  assert.equal(conflict.phase, 'conflict')
  return wt
}

/** The resolver's rebase, stopped at its conflict in the task's worktree. */
function halfRebased(wt: string): void {
  assert.throws(() => git(wt, 'rebase', 'main'))
  assert.match(String(git(wt, 'status')), /rebase in progress/)
}

/** The task's worktree back at the reviewed commit, with nothing in the middle and nothing uncommitted. */
function atReviewed(wt: string, reviewed: string): void {
  assert.equal(String(git(wt, 'rev-parse', 'HEAD')).trim(), reviewed)
  assert.equal(String(git(wt, 'status', '--porcelain')), '')
  assert.ok(!/rebase in progress/.test(String(git(wt, 'status'))), 'no rebase in progress')
}

const resolveStatus = async (worker: MountedWorker) => ((await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }).view
const resolverSpecs = { [`${SHIP_KEY.slice('spec:'.length)}.md`]: SHIP, [`${AGENT_B.id}-review-ship-it.md`]: SHIP_REVIEW_R1 }

for (const reported of [true, false]) {
  test(`Approve & merge answers JSON after a resolver ${reported ? 'reports success' : 'exits without reporting'}`, () => {
    let wt = ''
    const releaseFile = '.orca-team/state/release-check'
    const command = `${testNodeCommand()} -e "setInterval(() => { if (require('node:fs').existsSync(require('node:path').join(process.env.ORCHESTRA_CHECKOUT, '${releaseFile}'))) process.exit(1) }, 50)"`
    return runWithCleanup(() => withBoard(
      resolverSpecs,
      async ({ dir, bin, fake, worker }) => {
        const repo = dirname(dir)
        wt = await shipConflict(repo, bin, fake, worker)
        const { view } = (await worker.request('task.resolve', { key: SHIP_KEY })) as { view: MergeView }
        const resolver = view.resolver
        assert.ok(resolver?.dispatchId)
        halfRebased(wt)
        writeFileSync(join(wt, 'README.md'), '# Both changes\n')
        git(wt, 'add', 'README.md')
        git(wt, 'rebase', '--continue')
        const tip = String(git(wt, 'rev-parse', 'HEAD')).trim()
        if (reported) {
          sendMail(bin, { type: 'worker_done', subject: 'Resolved both changes', payload: { taskId: resolver.taskId, dispatchId: resolver.dispatchId, outcome: 'succeeded' } })
          await waitFor(() => mergePosts(worker).find((entry) => entry.phase === 'resolved'))
        } else {
          fake.shows[resolver.dispatchId] = { runId: 'run_board', taskId: resolver.taskId, liveness: 'exited', state: 'ready' }
          const conflict = await resolveStatus(worker)
          assert.equal(conflict.phase, 'conflict')
          assert.equal(conflict.resolver?.unreportedTip, tip)
        }

        const before = mergePosts(worker).length
        const answer = (await worker.request('task.merge', { key: SHIP_KEY })) as { view: MergeView }
        try {
          assertJsonAnswer(answer)
          assert.equal(answer.view.phase, 'checking')
          assert.equal(answer.view.resolver?.taskId, resolver.taskId)
          assert.ok(answer.view.resolver && !Object.hasOwn(answer.view.resolver, 'unreportedTip'))

          await waitFor(() => mergePosts(worker).slice(before).find((entry) => entry.steps.some((step) => step.kind === 'check' && step.state === 'running')))
          const status = (await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }
          assertJsonAnswer(status)
          assert.equal(status.view.phase, 'checking')
          assert.ok(status.view.steps.some((step) => step.kind === 'check' && step.state === 'running'))
        } finally {
          writeFileSync(join(repo, releaseFile), '')
          await mergeEnd(worker, before)
          await checksCleanedUp(repo)
        }
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: AGENT_B.id, checks: [{ name: 'Project check', command }] } }
    ), () => removeTempFolder(wt))
  })
}

for (const [report, ended] of [['Resolved both changes', false], ['Resolved both changes.', true]] as const) {
  test(`a successful resolver report ${ended ? 'that ends with a stop' : 'with no final stop'} gets one stop before the board's sentence`, () => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      resolverSpecs,
      async ({ dir, bin, fake, worker }) => {
        const repo = dirname(dir)
        wt = await shipConflict(repo, bin, fake, worker)
        const { view } = (await worker.request('task.resolve', { key: SHIP_KEY })) as { view: MergeView }
        assert.ok(view.resolver?.dispatchId)
        sendMail(bin, { type: 'worker_done', subject: report, payload: { taskId: view.resolver.taskId, dispatchId: view.resolver.dispatchId, outcome: 'succeeded' } })
        const shown = await waitFor(() => notices(worker).find((message) => message.startsWith(`${AGENT_B.name} resolved the conflicts of`)))
        assert.equal(shown, `${AGENT_B.name} resolved the conflicts of "Ship it": ${report}${ended ? '' : '.'} Approve & merge checks it again.`)
        const resolved = await waitFor(() => mergePosts(worker).find((entry) => entry.phase === 'resolved'))
        assert.equal(resolved.resolver?.report, report, 'the card keeps the report as it came')
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: AGENT_B.id } }
    ), () => removeTempFolder(wt))
  })
}

test("Stop, a failed report and a dead resolver each abort the rebase the resolver left in the task's worktree, back at the reviewed commit, and say so", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    resolverSpecs,
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = await shipConflict(repo, bin, fake, worker)
      const reviewed = String(git(wt, 'rev-parse', 'HEAD')).trim()
      const aborted = /The board aborted a rebase it left in the task's worktree, so the worktree is back at the reviewed commit\./

      // Stop: its dispatch is stopped, then its rebase aborted.
      await worker.request('task.resolve', { key: SHIP_KEY })
      halfRebased(wt)
      const stopped = (await worker.request('task.stopResolve', { key: SHIP_KEY })) as { message: string; view: MergeView }
      assert.deepEqual(fake.stops, ['ctx_task_3'])
      assert.equal(stopped.view.phase, 'conflict')
      assert.match(stopped.view.message ?? '', /^Agent B was stopped before it reported\. /)
      assert.match(stopped.view.message ?? '', aborted)
      assert.ok(!stopped.view.message?.includes('is now at'))
      assert.equal(stopped.view.resolver?.unreportedTip, undefined)
      atReviewed(wt, reviewed)

      // A failed report.
      await worker.request('task.resolve', { key: SHIP_KEY })
      halfRebased(wt)
      const report = 'Cannot tell which file wins'
      sendMail(bin, { type: 'worker_done', subject: report, payload: { taskId: 'task_4', dispatchId: 'ctx_task_4', outcome: 'failed' } })
      const failed = await waitFor(() => mergePosts(worker).find((view) => view.phase === 'conflict' && view.resolver?.taskId === 'task_4'), 30_000)
      const restored = "The board aborted a rebase it left in the task's worktree, so the worktree is back at the reviewed commit."
      assert.equal(failed.message, `${AGENT_B.name} could not resolve the conflicts: ${report}. ${restored}`)
      const failedNotice = await waitFor(() => notices(worker).find((message) => message.startsWith(`${AGENT_B.name} could not resolve the conflicts`)))
      assert.equal(failedNotice, `${AGENT_B.name} could not resolve the conflicts of "Ship it": ${report}. ${restored}`)
      atReviewed(wt, reviewed)

      // A resolver whose worker Orca says exited without a report.
      await worker.request('task.resolve', { key: SHIP_KEY })
      halfRebased(wt)
      fake.shows.ctx_task_5 = { runId: 'run_board', taskId: 'task_5', terminal: 'term_gone', liveness: 'exited', state: 'ready' }
      const gone = await resolveStatus(worker)
      assert.equal(gone.phase, 'conflict')
      assert.match(gone.message ?? '', /^Agent B stopped without reporting\. /)
      assert.match(gone.message ?? '', aborted)
      atReviewed(wt, reviewed)
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' } }
  ), () => removeTempFolder(wt))
})

for (const ending of ['Stop', 'a gone resolver'] as const) {
  test(`${ending} puts one stop after the board's could-not-abort sentence, whose git error has none`, () => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      resolverSpecs,
      async ({ dir, bin, fake, worker }) => {
        const repo = dirname(dir)
        wt = await shipConflict(repo, bin, fake, worker)
        const { view } = (await worker.request('task.resolve', { key: SHIP_KEY })) as { view: MergeView }
        const resolver = view.resolver
        assert.ok(resolver?.dispatchId)
        // An empty rebase-merge folder reads as a rebase in the middle whose abort git fails on, naming the missing file.
        const marker = String(git(wt, 'rev-parse', '--git-path', 'rebase-merge')).trim()
        mkdirSync(marker, { recursive: true })
        let message: string | null
        if (ending === 'Stop') {
          message = ((await worker.request('task.stopResolve', { key: SHIP_KEY })) as { view: MergeView }).view.message
        } else {
          fake.shows[resolver.dispatchId as string] = { runId: 'run_board', taskId: resolver.taskId, liveness: 'exited', state: 'ready' }
          const gone = await resolveStatus(worker)
          assert.equal(gone.phase, 'conflict')
          message = gone.message
        }
        const error = `warning: could not read '${marker}/head-name': No such file or directory`
        assert.ok(!/[.!?]$/.test(error), 'git’s error ends without a stop')
        const began = ending === 'Stop' ? `${AGENT_B.name} was stopped before it reported.` : `${AGENT_B.name} stopped without reporting.`
        const couldNotAbort = `The board could not abort what it left in the task's worktree: ${error}.`
        assert.equal(message, `${began} ${couldNotAbort} Resolve the conflicts again, or click Approve & merge to check ${view.base} again.`)
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: AGENT_B.id } }
    ), () => removeTempFolder(wt))
  })
}

for (const ending of ['Stop', 'a gone resolver', 'a failed report'] as const) {
  test(`${ending} names the unreported branch tip and the checked commit when the resolver finished its rebase`, () => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      resolverSpecs,
      async ({ dir, bin, fake, worker }) => {
        const repo = dirname(dir)
        wt = await shipConflict(repo, bin, fake, worker)
        const { view } = (await worker.request('task.resolve', { key: SHIP_KEY })) as { view: MergeView }
        assert.ok(view.branch && view.commit && view.resolver)
        const { branch, commit, resolver } = view
        const subject = 'feat: keep both changes'
        halfRebased(wt)
        writeFileSync(join(wt, 'README.md'), '# Both changes\n')
        git(wt, 'add', 'README.md')
        git(wt, 'rebase', '--continue')
        git(wt, 'commit', '--amend', '-qm', subject)
        const tip = () => String(git(repo, 'rev-parse', `refs/heads/${branch}`)).trim()
        const moved = tip()
        assert.notEqual(moved, commit.hash)
        assert.ok(!/rebase in progress/.test(String(git(wt, 'status'))))

        let ended: MergeView
        if (ending === 'Stop') {
          ended = ((await worker.request('task.stopResolve', { key: SHIP_KEY })) as { view: MergeView }).view
        } else if (ending === 'a gone resolver') {
          assert.ok(resolver.dispatchId)
          fake.shows[resolver.dispatchId] = { runId: 'run_board', taskId: resolver.taskId, liveness: 'exited', state: 'ready' }
          ended = await resolveStatus(worker)
        } else {
          sendMail(bin, { type: 'worker_done', subject: 'A check failed', payload: { taskId: resolver.taskId, dispatchId: resolver.dispatchId, outcome: 'failed' } })
          ended = await waitFor(() => mergePosts(worker).find((entry) => entry.phase === 'conflict' && entry.resolver?.taskId === resolver.taskId))
        }

        const warning = `${branch} is now at ${moved.slice(0, 7)} (${subject}). Approve & merge checked ${commit.hash.slice(0, 7)}, and ${resolver.name} did not report this change. View changes shows it, and Approve & merge checks it again.`
        assert.equal(tip(), moved, 'the resolver’s commit stays on the task branch')
        assert.equal(ended.phase, 'conflict')
        assert.ok(ended.message?.includes(warning), ended.message ?? 'no message')
        if (ending === 'a gone resolver') {
          assert.ok(notices(worker).some((message) => message.endsWith(warning)), 'the notice has the same warning')
        }
        const reopened = await resolveStatus(worker)
        assert.equal(reopened.phase, 'conflict')
        assert.equal(reopened.commit?.hash, moved)
        assert.equal(reopened.message, ended.message)

        git(wt, 'reset', '-q', '--hard', commit.hash)
        const putBack = await resolveStatus(worker)
        assert.equal(putBack.phase, 'ready')
        assert.equal(putBack.commit?.hash, commit.hash)
        assert.equal(putBack.message, null)
        if (ending === 'Stop') {
          git(wt, 'commit', '--amend', '-qm', 'feat: update the original commit')
          const before = mergePosts(worker).length
          await worker.request('task.merge', { key: SHIP_KEY })
          await mergeEnd(worker, before)
          const checkedAgain = await resolveStatus(worker)
          assert.equal(checkedAgain.phase, 'conflict')
          assert.equal(checkedAgain.commit?.hash, tip())
          assert.ok(!checkedAgain.message?.includes(warning))
        }
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: AGENT_B.id } }
    ), () => removeTempFolder(wt))
  })
}

test('Stop aborts an unfinished rebase after the resolver moved the branch and names the new commit', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    resolverSpecs,
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = await shipConflict(repo, bin, fake, worker)
      const { view } = (await worker.request('task.resolve', { key: SHIP_KEY })) as { view: MergeView }
      assert.ok(view.branch && view.commit)
      const branchRef = `refs/heads/${view.branch}`
      halfRebased(wt)
      writeFileSync(join(wt, 'README.md'), '# Both changes\n')
      git(wt, 'add', 'README.md')
      git(wt, 'rebase', '--continue')
      const moved = String(git(repo, 'rev-parse', branchRef)).trim()
      assert.notEqual(moved, view.commit.hash)

      writeFileSync(join(repo, 'README.md'), '# Base moved again\n')
      git(repo, 'commit', '-qam', 'feat: update the base')
      halfRebased(wt)

      const { view: stopped } = (await worker.request('task.stopResolve', { key: SHIP_KEY })) as { view: MergeView }
      assert.equal(stopped.phase, 'conflict')
      assert.equal(String(git(repo, 'rev-parse', branchRef)).trim(), moved)
      assert.equal(stopped.resolver?.unreportedTip, moved)
      assert.equal(String(git(wt, 'status', '--porcelain')), '')
      assert.ok(!/rebase in progress/.test(String(git(wt, 'status'))), 'no rebase in progress')
      const aborted = "The board aborted a rebase it left in the task's worktree."
      const movedTo = `${view.branch} is now at ${moved.slice(0, 7)}`
      assert.ok(stopped.message)
      assert.ok(stopped.message.includes(`${aborted} ${movedTo}`), stopped.message)
      assert.ok(!stopped.message.includes('back at the reviewed commit'))
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: AGENT_B.id } }
  ), () => removeTempFolder(wt))
})

for (const branchMissing of [false, true]) {
  test(`Stop keeps its existing message when ${branchMissing ? 'the branch tip cannot be read' : 'the branch tip is still the checked commit'}`, () => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      resolverSpecs,
      async ({ dir, bin, fake, worker }) => {
        const repo = dirname(dir)
        wt = await shipConflict(repo, bin, fake, worker)
        const { view } = (await worker.request('task.resolve', { key: SHIP_KEY })) as { view: MergeView }
        assert.ok(view.branch && view.resolver)
        if (branchMissing) {
          git(wt, 'switch', '--detach', '-q')
          git(repo, 'branch', '-D', view.branch)
        }
        const { view: stopped } = (await worker.request('task.stopResolve', { key: SHIP_KEY })) as { view: MergeView }
        assert.equal(stopped.phase, 'conflict')
        assert.equal(stopped.message, `${view.resolver.name} was stopped before it reported. Resolve the conflicts again, or click Approve & merge to check ${view.base} again.`)
        if (branchMissing) assert.ok(worker.logs.some((line) => line.includes(`Could not read the tip of ${view.branch}`)))
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: AGENT_B.id } }
    ), () => removeTempFolder(wt))
  })
}

test("View conflicts reads the conflict as it is now without touching the checkout or the task's worktree, and the person's note reaches the resolver's brief", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = await shipConflict(repo, bin, fake, worker)
      const state = () => [git(repo, 'status', '--porcelain=v1', '--branch'), git(wt, 'status', '--porcelain=v1', '--branch'), git(repo, 'for-each-ref', '--format=%(refname) %(objectname)')].map(String)
      const before = state()
      const read = async () => ((await worker.request('task.conflicts', { key: SHIP_KEY })) as { conflicts: TaskConflicts }).conflicts
      const answer = await read()
      assert.equal(answer.state, 'conflicts', JSON.stringify(answer))
      assert.ok(answer.state === 'conflicts')
      assert.deepEqual([answer.base, answer.files.map((file) => [file.path, file.conflicts])], ['main', [['README.md', 1]]])
      const hunk = answer.files[0].parts.find((part) => part.kind === 'conflict')
      assert.ok(hunk?.kind === 'conflict')
      assert.deepEqual(hunk.base.lines, ['# Repo, elsewhere'])
      assert.deepEqual(state(), before, 'no branch, index or worktree changed')
      await assert.rejects(() => worker.request('task.conflicts', { key: SHIP_KEY, path: '../outside' }), /path must be a file of the repository/)

      await assert.rejects(() => worker.request('task.resolve', { key: SHIP_KEY, note: 'x'.repeat(4001) }), /4,001 characters; keep it to 4,000 or fewer/)
      assert.equal((await resolveStatus(worker)).phase, 'conflict', 'a refused note starts nothing')
      await worker.request('task.resolve', { key: SHIP_KEY, note: '  Keep both headings in README.md.  ' })
      const args = fake.starts.at(-1) as string[]
      const spec = readFileSync(args[args.indexOf('--spec-file') + 1], 'utf8')
      assert.ok(spec.includes('## Note from the person merging\nThe person who merges this task wrote this for you after looking at the conflicts, as they wrote it:\n\n> Keep both headings in README.md.\n'), spec)
      assert.ok(spec.indexOf('## Note from the person merging') < spec.indexOf('## Procedure'))
      assert.equal((await read()).state, 'conflicts', 'still readable while the resolver works')
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' } }
  ), () => removeTempFolder(wt))
})

test("a resolver whose task Orca shows blocked while its worker lives (a decision gate) still runs: its rebase is left alone until its worker stops", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = await shipConflict(repo, bin, fake, worker)
      const reviewed = String(git(wt, 'rev-parse', 'HEAD')).trim()
      await worker.request('task.resolve', { key: SHIP_KEY })
      halfRebased(wt)
      const resolverTask = fake.tasks.find((task) => task.id === 'task_3') as OrcaTaskRow
      resolverTask.status = 'blocked'
      fake.shows.ctx_task_3 = { runId: 'run_board', taskId: 'task_3', liveness: 'live', state: 'ready', activity: 'idle' }
      const waiting = await resolveStatus(worker)
      assert.equal(waiting.phase, 'resolving')
      assert.match(String(git(wt, 'status')), /rebase in progress/)

      // Its worker settles stopped: now it is gone, and its rebase is aborted.
      fake.shows.ctx_task_3 = { ...fake.shows.ctx_task_3, state: 'stopped' }
      const gone = await resolveStatus(worker)
      assert.equal(gone.phase, 'conflict')
      assert.match(gone.message ?? '', /The board aborted a rebase it left in the task's worktree/)
      atReviewed(wt, reviewed)
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' } }
  ), () => removeTempFolder(wt))
})

test('a resolver that ends its turn without reporting shows paused with Continue and Stop; Continue writes on its dispatch from the board terminal; work clears it; 15 quiet minutes make the card need you', () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
      async ({ dir, bin, fake, worker, host }) => {
        const repo = dirname(dir)
        wt = await shipConflict(repo, bin, fake, worker)
        await seeded(host, dir)
        await worker.request('task.resolve', { key: SHIP_KEY })
        fake.shows.ctx_task_3 = { runId: 'run_board', taskId: 'task_3', liveness: 'live', state: 'ready', activity: 'idle' }
        const idle = { ...idleTurn, payload: { taskId: 'task_3', dispatchId: 'ctx_task_3', stopReason: 'finished' } }

        // It ends its turn without worker_done: the section shows it paused; the card does not need you yet.
        sendMail(bin, idle)
        const paused = await waitFor(() => mergePosts(worker).find((view) => view.phase === 'resolving' && view.resolver?.pausedAt), 15_000)
        assert.equal(paused.resolver?.pausedAt, '2026-11-11T10:00:00.000Z')
        assert.equal((await shipItCard(worker))?.attention ?? null, null)

        // Continue: the note goes on the resolver's dispatch, from the board's terminal.
        const home = await readBoardHome(dir)
        const continued = (await worker.request('task.continueResolve', { key: SHIP_KEY })) as { message: string; view: MergeView }
        assert.equal(continued.message, 'Agent B was told to finish resolving the conflicts of "Ship it" and report.')
        assert.equal(continued.view.resolver?.pausedAt, null)
        const note = fake.sent.at(-1) as string[]
        assert.deepEqual([argOf(note, '--to'), argOf(note, '--from'), argOf(note, '--run'), argOf(note, '--subject')], ['dispatch:ctx_task_3', home.terminal, home.runId, 'Continue'])
        assert.match(argOf(note, '--body'), /Finish the rebase in the task's worktree .*finish with worker_done/)
        await assert.rejects(() => worker.request('task.continueResolve', { key: SHIP_KEY }), /No resolver of "Ship it" is paused/)

        // It pauses again, then Orca shows it working (a check it waits for): it is resolving again.
        clock.set('2026-11-11T10:05:00Z')
        sendMail(bin, idle)
        await waitFor(() => mergePosts(worker).find((view) => view.resolver?.pausedAt === '2026-11-11T10:05:00.000Z'), 15_000)
        fake.shows.ctx_task_3 = { ...fake.shows.ctx_task_3, activity: 'working' }
        clock.set('2026-11-11T10:07:00Z')
        const working = await waitFor(() => mergePosts(worker).find((view) => view.resolver?.activeAt === '2026-11-11T10:07:00.000Z'), 15_000)
        assert.equal(working.resolver?.waiting, false)

        // Then it goes quiet: 15 minutes after the work last seen, the card needs you, told once.
        fake.shows.ctx_task_3 = { ...fake.shows.ctx_task_3, activity: 'idle' }
        clock.set('2026-11-11T10:21:00Z')
        await sleep(800)
        assert.equal((await shipItCard(worker))?.attention ?? null, null)
        clock.set('2026-11-11T10:23:00Z')
        const needs = await waitForCard(worker, (item) => item.attention?.kind === 'escalation')
        assert.match(needs.attention?.text ?? '', /^Agent B paused without reporting while resolving the conflicts/)
        await waitFor(() => (shown(host).some((entry) => entry.title === 'Agent B needs you') ? true : undefined), 5_000)
        assert.equal((await resolveStatus(worker)).resolver?.waiting, true)
        await sleep(800)
        assert.equal(shown(host).filter((entry) => entry.title === 'Agent B needs you').length, 1)

        // Stop ends it, and the card no longer needs you.
        await worker.request('task.stopResolve', { key: SHIP_KEY })
        await waitForCard(worker, (item) => !item.attention)
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' } }
    ), () => removeTempFolder(wt))
  }))

test("a task's worktree left mid-rebase by an earlier resolver is never touched while it runs and is restored when Resolve conflicts starts after it ended; a rebase with no resolver recorded is refused", () => {
  let wt = ''
  const view = (resolver: MergeView['resolver']): MergeView => ({
    key: SHIP_KEY,
    phase: resolver ? 'resolving' : 'conflict',
    base: 'main',
    branch: 'orchestra/agent-a-ship-it',
    commit: null,
    totals: null,
    steps: [],
    conflicts: ['README.md'],
    message: null,
    merge: null,
    cleanup: null,
    cleanupLeft: false,
    resolver,
    updatedAt: '2026-11-09T11:00:00Z'
  })
  const older = view({ agent: 'agent-b', name: 'Agent B', taskId: 'task_old', dispatchId: 'ctx_old', startedAt: '2026-11-09T11:00:00Z', report: null })
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      const reviewed = String(git(wt, 'rev-parse', 'HEAD')).trim()
      writeFileSync(join(repo, 'README.md'), '# Repo, elsewhere\n')
      git(repo, 'commit', '-q', '-am', 'feat: elsewhere')
      const tasks = approvedShip()
      fake.tasks.push(...tasks, { id: 'task_old', spec: '# Resolve merge conflicts: Ship it\n', status: 'dispatched', task_title: 'Agent B: Resolve conflicts — Ship it', created_at: '2026-11-09 11:00:00' })
      fake.shows.ctx_old = { runId: 'run_board', taskId: 'task_old', liveness: 'live', state: 'ready', activity: 'working' }
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })
      halfRebased(wt)

      // While it runs, nothing touches the worktree: Resolve conflicts and Approve & merge are refused.
      assert.equal((await resolveStatus(worker)).phase, 'resolving')
      await assert.rejects(() => worker.request('task.resolve', { key: SHIP_KEY }), /found no conflict on "Ship it" to resolve/)
      await assert.rejects(() => worker.request('task.merge', { key: SHIP_KEY }), /Agent B is resolving the conflicts of "Ship it"/)
      assert.match(String(git(wt, 'status')), /rebase in progress/)

      // It exits without a report: the card is back at its conflict. A leftover rebase of it is aborted when Resolve conflicts starts.
      fake.shows.ctx_old = { ...fake.shows.ctx_old, liveness: 'exited', state: 'stopped' }
      assert.equal((await resolveStatus(worker)).phase, 'conflict')
      atReviewed(wt, reviewed)
      halfRebased(wt)
      const resolved = (await worker.request('task.resolve', { key: SHIP_KEY })) as { message: string; view: MergeView }
      assert.match(resolved.view.resolver?.restored ?? '', /^The task's worktree was left in the middle of a rebase by an earlier resolver that no longer runs: the board aborted it/)
      assert.ok(resolved.message.includes(resolved.view.resolver?.restored ?? '-'), resolved.message)
      atReviewed(wt, reviewed)
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' }, mergeViews: { [SHIP_KEY]: older } }
  ), () => removeTempFolder(wt))
})

test("a resolver's usage limit with a reset pauses it without waiting, notifies once and writes one paused line, and the board continues it a minute after the reset; fifteen quiet minutes do not make the card wait", () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
      async ({ dir, bin, fake, worker, host }) => {
        const repo = dirname(dir)
        wt = await shipConflict(repo, bin, fake, worker)
        await seeded(host, dir)
        await worker.request('task.resolve', { key: SHIP_KEY })
        fake.shows.ctx_task_3 = { runId: 'run_board', taskId: 'task_3', liveness: 'live', state: 'ready', activity: 'idle' }
        const limit = {
          type: 'escalation',
          subject: 'Agent hit an error: The agent hit its session limit.',
          body: LIMIT_BODY,
          payload: { taskId: 'task_3', dispatchId: 'ctx_task_3', failureKind: 'usageLimitReached', error: 'The agent hit its session limit.' }
        }

        // Orca sends the same limit more than once.
        sendMail(bin, limit)
        sendMail(bin, limit)
        const paused = await waitFor(() => mergePosts(worker).find((view) => view.phase === 'resolving' && view.resolver?.resetAt))
        assert.equal(paused.resolver?.resets, '6:40pm (Asia/Jakarta)')
        assert.equal(paused.resolver?.resetAt, '2026-11-11T11:40:00.000Z')
        assert.equal(paused.resolver?.pausedAt, '2026-11-11T10:00:00.000Z')
        assert.equal(paused.resolver?.waiting, false)
        assert.equal((await shipItCard(worker))?.attention ?? null, null, 'the card does not wait for the person')
        await waitFor(() => (shown(host).length ? true : undefined))
        await sleep(800)
        assert.deepEqual(shown(host).map((entry) => entry.title), ['Paused: usage limit'])
        assert.equal(shown(host)[0].body, `Ship it: ${AGENT_B.name} hit a usage limit while resolving the conflicts; the board continues it after it resets 6:40pm (Asia/Jakarta).`)

        // The log has one paused line with the reset and no needs-you line for the resolver.
        const resolverLines = (type: string) => eventLines(dir).filter((line) => line.type === type && line.agents?.resolver === 'agent-b')
        const pausedLines = () => resolverLines('paused')
        assert.deepEqual(pausedLines().map((line) => [line.reason, line.text]), [['limit', 'Agent B paused at a usage limit while resolving the conflicts (resets 6:40pm (Asia/Jakarta))']])
        assert.deepEqual(resolverLines('needs-you'), [])

        // Fifteen quiet minutes before the reset do not make the card wait for the person.
        clock.set('2026-11-11T10:20:00Z')
        await sleep(800)
        assert.equal((await shipItCard(worker))?.attention ?? null, null)
        assert.equal((await resolveStatus(worker)).resolver?.waiting, false)
        assert.equal(pausedLines().length, 1)

        // Not before a minute after the reset.
        clock.set('2026-11-11T11:40:30Z')
        await sleep(800)
        assert.deepEqual(fake.sent, [])

        clock.set('2026-11-11T11:41:01Z')
        const sent = await waitFor(() => fake.sent.find((args) => argOf(args, '--to') === 'dispatch:ctx_task_3'))
        const home = await readBoardHome(dir)
        assert.deepEqual([argOf(sent, '--from'), argOf(sent, '--run'), argOf(sent, '--subject')], [home.terminal, home.runId, 'Continue'])
        assert.match(argOf(sent, '--body'), /Finish the rebase in the task's worktree .*finish with worker_done/)
        const cleared = await waitFor(() => mergePosts(worker).find((view) => view.resolver?.taskId === 'task_3' && view.resolver.resetAt === null))
        assert.equal(cleared.resolver?.pausedAt, null)
        assert.equal(cleared.resolver?.waiting, false)
        assert.equal(pausedLines().length, 1)

        // A copy of the same limit read late sends nothing more and writes nothing.
        sendMail(bin, limit)
        await sleep(1000)
        assert.equal(fake.sent.filter((args) => argOf(args, '--to') === 'dispatch:ctx_task_3').length, 1)
        assert.equal(pausedLines().length, 1)
        assert.equal((await resolveStatus(worker)).resolver?.resetAt ?? null, null)
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' } }
    ), () => removeTempFolder(wt))
  }))

test('a resolver usage-limit notice ends with the stop in its reset time', () =>
  withPauseClock(new Date(2026, 10, 11, 10).toISOString(), () => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      resolverSpecs,
      async ({ dir, bin, fake, worker, host }) => {
        wt = await shipConflict(dirname(dir), bin, fake, worker)
        await seeded(host, dir)
        const { view } = (await worker.request('task.resolve', { key: SHIP_KEY })) as { view: MergeView }
        assert.equal(view.phase, 'resolving')
        assert.ok(view.resolver?.dispatchId)
        const limit = limitHit("Details from the agent: You've hit your 5-hour limit · resets 6:40 p.m.")
        sendMail(bin, { ...limit, payload: { ...limit.payload, taskId: view.resolver.taskId, dispatchId: view.resolver.dispatchId } })
        await waitFor(() => shown(host)[0])
        assert.deepEqual(shown(host).map(({ title, body }) => [title, body]), [
          ['Paused: usage limit', `Ship it: ${AGENT_B.name} hit a usage limit while resolving the conflicts; the board continues it after it resets 6:40 p.m.`]
        ])
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: AGENT_B.id } }
    ), () => removeTempFolder(wt))
  }))

for (const ending of ['stopped', 'reported success'] as const) {
  test(`late escalations from a resolver that ${ending} are only logged`, () => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      resolverSpecs,
      async ({ dir, bin, fake, worker, host }) => {
        wt = await shipConflict(dirname(dir), bin, fake, worker)
        await seeded(host, dir)
        const { view } = (await worker.request('task.resolve', { key: SHIP_KEY })) as { view: MergeView }
        assert.ok(view.resolver?.dispatchId)
        const { taskId, dispatchId } = view.resolver
        if (ending === 'stopped') {
          const stopped = (await worker.request('task.stopResolve', { key: SHIP_KEY })) as { view: MergeView }
          assert.equal(stopped.view.phase, 'conflict')
        } else {
          sendMail(bin, { type: 'worker_done', subject: 'Resolved both changes', payload: { taskId, dispatchId, outcome: 'succeeded' } })
          await waitFor(() => mergePosts(worker).find((entry) => entry.phase === 'resolved'))
        }

        // The Merge view and its event are published separately.
        const endEvent = ending === 'stopped' ? 'resolver-gone' : 'resolver-reported'
        const eventsBefore = await waitFor(() => {
          const lines = eventLines(dir)
          return lines.some((line) => line.card === SHIP_KEY && line.type === endEvent) ? lines : undefined
        })
        const noticeCount = shown(host).length
        const markBefore = (await shipItCard(worker))?.attention ?? null
        const mergeBefore = await resolveStatus(worker)
        const log = `Left an escalation from ${AGENT_B.name} on "Ship it" alone because the resolver is no longer resolving conflicts.`
        const escalations = [{ type: 'escalation', subject: 'Which change should stay?', payload: {} }]
        if (ending === 'stopped') {
          escalations.push(limitHit(LIMIT_BODY), limitHit('The agent hit its usage limit. Try again later.'))
        }
        for (const [index, escalation] of escalations.entries()) {
          sendMail(bin, { ...escalation, payload: { ...escalation.payload, taskId, dispatchId } })
          await waitFor(() => worker.logs.filter((line) => line === log).length > index || shown(host).length > noticeCount)
          assert.equal(shown(host).length, noticeCount)
          assert.equal(worker.logs.filter((line) => line === log).length, index + 1)
        }
        assert.deepEqual((await shipItCard(worker))?.attention ?? null, markBefore)
        assert.deepEqual(await resolveStatus(worker), mergeBefore)
        assert.deepEqual(eventLines(dir), eventsBefore)
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: AGENT_B.id } }
    ), () => removeTempFolder(wt))
  })
}

test('Continue before a resolver usage limit resets lets the same limit pause it again, with one notification and one paused line, and the board continues it after the reset', () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
      async ({ dir, bin, fake, worker, host }) => {
        const repo = dirname(dir)
        wt = await shipConflict(repo, bin, fake, worker)
        await seeded(host, dir)
        await worker.request('task.resolve', { key: SHIP_KEY })
        fake.shows.ctx_task_3 = { runId: 'run_board', taskId: 'task_3', liveness: 'live', state: 'ready', activity: 'idle' }
        const limit = {
          type: 'escalation',
          subject: 'Agent hit an error: The agent hit its session limit.',
          body: LIMIT_BODY,
          payload: { taskId: 'task_3', dispatchId: 'ctx_task_3', failureKind: 'usageLimitReached', error: 'The agent hit its session limit.' }
        }
        sendMail(bin, limit)
        const paused = await waitFor(() => mergePosts(worker).find((view) => view.resolver?.resetAt))
        await waitFor(() => (shown(host).length ? true : undefined))
        await sleep(800)
        assert.equal(shown(host).length, 1)

        // The person continues before the reset; the agent is still limited and sends the same limit again.
        clock.set('2026-11-11T10:05:00Z')
        const continued = (await worker.request('task.continueResolve', { key: SHIP_KEY })) as { view: MergeView }
        assert.equal(continued.view.resolver?.pausedAt, null)
        sendMail(bin, limit)
        const again = await waitFor(() => mergePosts(worker).find((view) => view.resolver?.pausedAt === '2026-11-11T10:05:00.000Z'))
        assert.equal(again.resolver?.resetAt, paused.resolver?.resetAt)
        await sleep(800)
        assert.equal(shown(host).length, 1, 'the same reset is told once')
        assert.equal(eventLines(dir).filter((line) => line.type === 'paused' && line.agents?.resolver === 'agent-b').length, 1)

        // One minute after the reset the board continues it once.
        clock.set('2026-11-11T11:41:01Z')
        await waitFor(() => fake.sent.find((args) => argOf(args, '--to') === 'dispatch:ctx_task_3'))
        await waitFor(() => mergePosts(worker).find((view) => view.resolver?.taskId === 'task_3' && view.resolver.resetAt === null))
        assert.equal(fake.sent.filter((args) => argOf(args, '--to') === 'dispatch:ctx_task_3').length, 1)
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' } }
    ), () => removeTempFolder(wt))
  }))

test('a resolver continue that fails is sent on the next check after its usage limit resets', () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
      async ({ dir, bin, fake, worker, host }) => {
        const repo = dirname(dir)
        wt = await shipConflict(repo, bin, fake, worker)
        await seeded(host, dir)
        await worker.request('task.resolve', { key: SHIP_KEY })
        fake.shows.ctx_task_3 = { runId: 'run_board', taskId: 'task_3', liveness: 'live', state: 'ready', activity: 'idle' }
        sendMail(bin, {
          type: 'escalation',
          subject: 'Agent hit an error: The agent hit its session limit.',
          body: LIMIT_BODY,
          payload: { taskId: 'task_3', dispatchId: 'ctx_task_3', failureKind: 'usageLimitReached', error: 'The agent hit its session limit.' }
        })
        await waitFor(() => mergePosts(worker).find((view) => view.resolver?.resetAt))

        fake.failSend = 'Orca is not reachable.'
        clock.set('2026-11-11T11:41:01Z')
        await sleep(800)
        assert.deepEqual(fake.sent, [], 'the failed send is not counted as sent')
        assert.ok((await resolveStatus(worker)).resolver?.resetAt, 'the pause stays until the message goes')

        fake.failSend = undefined
        clock.set('2026-11-11T11:42:01Z')
        const sent = await waitFor(() => fake.sent.find((args) => argOf(args, '--to') === 'dispatch:ctx_task_3'))
        assert.equal(argOf(sent, '--subject'), 'Continue')
        await waitFor(() => mergePosts(worker).find((view) => view.resolver?.taskId === 'task_3' && view.resolver.resetAt === null))
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' } }
    ), () => removeTempFolder(wt))
  }))

test("a resolver's usage limit with no reset time makes the card wait for the person at once, with Continue, and writes its needs-you line", () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
      async ({ dir, bin, fake, worker, host }) => {
        const repo = dirname(dir)
        wt = await shipConflict(repo, bin, fake, worker)
        await seeded(host, dir)
        await worker.request('task.resolve', { key: SHIP_KEY })
        fake.shows.ctx_task_3 = { runId: 'run_board', taskId: 'task_3', liveness: 'live', state: 'ready', activity: 'idle' }
        sendMail(bin, {
          type: 'escalation',
          subject: 'Usage limit reached',
          body: 'Error: The agent hit its session limit. Try again later.',
          payload: { taskId: 'task_3', dispatchId: 'ctx_task_3', failureKind: 'usageLimitReached', error: 'The agent hit its session limit.' }
        })
        const waiting = await waitFor(() => mergePosts(worker).find((view) => view.resolver?.pausedAt && view.resolver.waiting))
        assert.equal(waiting.resolver?.resetAt ?? null, null)
        const card = await waitForCard(worker, (item) => item.attention?.kind === 'escalation')
        assert.equal((await resolveStatus(worker)).resolver?.waiting, true)
        assert.deepEqual(
          eventLines(dir).filter((line) => line.type === 'needs-you' && line.agents?.resolver === 'agent-b').map((line) => line.text),
          ['Agent B needs you while resolving the conflicts: Usage limit reached']
        )

        // Continue is offered and ends the pause.
        const continued = (await worker.request('task.continueResolve', { key: SHIP_KEY })) as { view: MergeView }
        assert.equal(continued.view.resolver?.pausedAt, null)
        await waitForCard(worker, (item) => !item.attention)
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' } }
    ), () => removeTempFolder(wt))
  }))

test("Resolve conflicts refuses, and leaves alone, a rebase in the task's worktree that no resolver of the card left", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      wt = await shipConflict(dirname(dir), bin, fake, worker)
      halfRebased(wt)
      await assert.rejects(() => worker.request('task.resolve', { key: SHIP_KEY }), /The task's worktree is in the middle of a rebase: finish or abort it first\./)
      assert.match(String(git(wt, 'status')), /rebase in progress/)
      assert.equal(fake.starts.length, 0, 'no resolver started')
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1')], board: { resolver: 'agent-b' } }
  ), () => removeTempFolder(wt))
})

test('a card In Progress whose branch is merged is not marked Merged; a refresh only reads', () => {
  const task: OrcaTaskRow = { id: 'task_1', spec: SHIP, status: 'running', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge orchestra/agent-a-ship-it', 'orchestra/agent-a-ship-it')
      fake.tasks.push(task)
      boardSees(bin, [task])
      const board = (await worker.request('board.load', { force: true })) as BoardResult
      assert.equal(board.ok && board.snapshot.items.find((item) => item.key === 'spec:agent-a-ship-it')?.column, 'In Progress')
      await worker.request('board.load', { force: true })
      assert.ok(!readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8').includes('## Review'))
      assert.deepEqual(cleanupCalls(fake), [])
      assert.ok(hasShipBranch(repo) && existsSync(wt))
    },
    { git: true, workers: [retained('task_1')] }
  ), () => removeTempFolder(wt))
})

test('Closed closes the sessions of the card and keeps its worktree and branch', () => {
  const task: OrcaTaskRow = { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      git(repo, 'merge', '-q', '--no-edit', 'orchestra/agent-a-ship-it')
      fake.tasks.push(task)
      boardSees(bin, [task])
      await worker.request('board.load', { force: true })
      const closed = (await worker.request('task.move', { key: 'spec:agent-a-ship-it', to: 'Done', verdict: 'Closed' })) as { message: string }
      assert.match(closed.message, /^Wrote "Closed — .*" in tasks\/agent-a-ship-it\.md\. Closed 1 session of the task\.$/)
      assert.deepEqual(workerState(fake), { task_1: 'released' })
      assert.ok(!fake.calls.includes('worktree rm'))
      assert.ok(hasShipBranch(repo) && existsSync(wt))
    },
    { git: true, workers: [retained('task_1')] }
  ), () => removeTempFolder(wt))
})

test("Remove card counts a session until Closed records that Orca holds no terminal for it", () => {
  const task: OrcaTaskRow = { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Ship it', created_at: '2026-11-09 08:00:00' }
  return withBoard(
    { 'agent-a-ship-it.md': SHIP },
    async ({ dir, bin, fake, worker }) => {
      fake.tasks.push(task)
      boardSees(bin, [task])
      fake.releases.ctx_task_1 = { state: 'retained', reason: 'no_owned_resource' }
      await worker.request('board.load', { force: true })
      const plan = async () => ((await worker.request('task.removePlan', { key: SHIP_KEY })) as { plan: RemovalPlan }).plan
      const record = join(dir, 'state', 'no-terminal-sessions.json')

      assert.ok(!existsSync(record))
      const missing = await plan()
      assert.equal(missing.sessions, 1)
      assert.deepEqual(missing.unread, [])

      writeFileSync(record, 'invalid JSON')
      const broken = await plan()
      assert.equal(broken.sessions, 1)
      assert.deepEqual(broken.unread, [])

      const closed = (await worker.request('task.move', { key: SHIP_KEY, to: 'Done', verdict: 'Closed' })) as { message: string }
      assert.match(closed.message, /1 session had no terminal left to close/)
      assert.deepEqual(workerState(fake), { task_1: 'retained' })
      assert.deepEqual([...(await readNoTerminalSessions(dir))], ['ctx_task_1'])
      const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
      assert.equal(detail.item.cleanup ?? null, null)
      assert.equal((await plan()).sessions, 0)

      fake.workers[0].terminalState = 'reclaimable'
      assert.equal((await plan()).sessions, 1)
    },
    { git: true, workers: [retained('task_1')] }
  )
})

test('Remove card and Left over count retained Dispatches on the same terminal once', () => {
  const closed = `${SHIP.trimEnd()}\n\n## Review\nClosed — 2026-11-09 10:00 UTC.\n`
  const task: OrcaTaskRow = { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Ship it', created_at: '2026-11-09 08:00:00' }
  const first = retained(task.id)
  return withBoard(
    { 'agent-a-ship-it.md': closed },
    async ({ bin, fake, worker }) => {
      fake.tasks.push(task)
      boardSees(bin, [task])
      await worker.request('board.load', { force: true })
      const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
      const { plan } = (await worker.request('task.removePlan', { key: SHIP_KEY })) as { plan: RemovalPlan }
      assert.equal(detail.item.cleanup?.sessions, 1)
      assert.equal(plan.sessions, 1)
    },
    { workers: [first, { ...first, dispatchId: 'ctx_later' }] }
  )
})

function checkSavedLegacyMergeSteps(status: 'completed' | 'failed') {
  const merged = `${SHIP.trimEnd()}\n\n## Review\nMerged — 2026-11-09 10:00 UTC (merged by Orchestra Board: orchestra/agent-a-ship-it is in main at abc1234).\n`
  const task: OrcaTaskRow = { id: 'task_1', spec: SHIP, status, task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
  const old = (kind: string, name: string, detail: string, command: string | null = null) => ({ kind, name, command, state: 'passed', detail, output: '', ms: command ? 4000 : null, worker: kind !== 'merge' })
  const sentence = 'Closed 1 session of the task. Orca kept open: ctx_old (busy). Kept the worktree and the branch orchestra/agent-a-ship-it: a session of the task may still be open in it.'
  const landing = {
    key: 'spec:agent-a-ship-it',
    phase: 'merged',
    base: 'main',
    branch: 'orchestra/agent-a-ship-it',
    commit: { hash: 'f'.repeat(40), subject: 'feat: ship it', body: '', count: 1 },
    totals: { files: 1, added: 1, removed: 1 },
    steps: [
      old('shape', 'One commit of its own', '1 commit: fffffff.'),
      old('merge', 'Merge into main', 'Merged cleanly into a temporary worktree of main at 1234567.'),
      old('check', 'test', '', 'bun run test'),
      old('merge', 'Merge --no-ff into main', 'Merge commit abc1234.')
    ],
    conflicts: [],
    message: null,
    merge: { hash: 'abc1234'.padEnd(40, '0'), at: '2026-11-09T10:00:00.000Z' },
    cleanup: sentence,
    cleanupLeft: true,
    resolver: null,
    updatedAt: '2026-11-09T10:00:00.000Z'
  }
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': merged },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      fake.tasks.push(task)
      boardSees(bin, [task])
      mkdirSync(join(dir, 'state', 'history'), { recursive: true })
      writeFileSync(join(dir, 'state', 'history', 'agent-a-ship-it.json'), JSON.stringify({ version: 1, savedAt: landing.updatedAt, rounds: [], branch: landing.branch, landing }))
      await worker.request('board.load', { force: true })
      const view = ((await worker.request('task.mergeStatus', { key: 'spec:agent-a-ship-it' })) as { view: MergeView }).view
      assert.deepEqual([view.phase, view.merge], ['merged', landing.merge])
      assert.deepEqual(view.steps.map((entry) => entry.name), ['One commit of its own', 'Merge into main', 'test', 'Merge --no-ff into main'], 'the saved names stay')
      assert.deepEqual(
        mergeGroups(view.steps).map((group) => [group.id, group.steps.map((entry) => entry.name), group.passed, group.ms]),
        [
          ['ready', ['One commit of its own'], 1, null],
          ['checks', ['Merge into main', 'test'], 2, 4000],
          ['merge', ['Merge --no-ff into main'], 1, null]
        ]
      )
      assert.equal(view.cleanupResult, undefined)
      assert.equal(view.cleanup, sentence, 'the saved sentence shows')
      // It has a Merge section, so the side panel's "Left over" links to its Cleanup step.
      const detail = (await worker.request('board.item', { key: 'spec:agent-a-ship-it' })) as { item: BoardItem }
      assert.deepEqual(detail.item.cleanup, { sessions: 1, worktree: wt, branch: null, inMergeSection: true })
    },
    { git: true, workers: [retained('task_1')] }
  ), () => removeTempFolder(wt))
}

test('a card merged before the steps had kinds of their own shows its saved steps grouped by kind and its cleanup sentence; the side panel links to its Cleanup step', () => checkSavedLegacyMergeSteps('completed'))

test('a Merged card whose round failed with no report shows its saved legacy Merge steps and links to its Cleanup step', () => checkSavedLegacyMergeSteps('failed'))

for (const code of ['EIO', 'EBUSY'] as const) {
  nodeTest(`Clean up of a merged card handles a history read that fails with ${code}`, (t) => {
    const merged = `${SHIP.trimEnd()}\n\n## Review\nMerged — 2026-11-09 10:00 UTC (user via Orchestra Board).\n`
    const task: OrcaTaskRow = { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Ship it', created_at: '2026-11-09 08:00:00' }
    return withBoard(
      { 'agent-a-ship-it.md': merged },
      async ({ dir, bin, fake, worker }) => {
        fake.tasks.push(task)
        boardSees(bin, [task])
        const file = join(dir, 'state', 'history', 'agent-a-ship-it.json')
        const landing: MergeView = {
          key: SHIP_KEY,
          phase: 'merged',
          base: 'main',
          branch: 'orchestra/agent-a-ship-it',
          commit: null,
          totals: null,
          steps: [],
          conflicts: [],
          message: null,
          merge: null,
          cleanup: 'A session was left open.',
          cleanupLeft: true,
          resolver: null,
          updatedAt: '2026-11-09T10:00:00.000Z'
        }
        const before = JSON.stringify({ version: 1, savedAt: landing.updatedAt, rounds: [], branch: landing.branch, landing })
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, before)
        await worker.request('board.load', { force: true })

        const read = fsPromises.readFile
        const error = Object.assign(new Error(`${code}: history read failed`), { code })
        if (code === 'EIO') {
          // The display reader bypasses the write test setter, but sees the same unreadable file.
          t.mock.method(fsPromises, 'readFile', async (...args: Parameters<typeof read>) => {
            if (args[0] === file) throw error
            return read(...args)
          })
          syncBuiltinESMExports()
        }
        let reads = 0
        setReadHistoryFileForTests(async (path) => {
          if (path === file && (++reads === 1 || code === 'EIO')) throw error
          return read(path, 'utf8')
        })
        try {
          const postCount = mergePosts(worker).length
          const { message } = (await worker.request('task.cleanup', { key: SHIP_KEY })) as { message: string }
          assert.match(message, /^Closed 1 session of the task\./)
          const updates = mergePosts(worker).slice(postCount).filter((view) => view.key === SHIP_KEY)
          const failures = worker.logs.filter((line) => line.startsWith('The Merge section of "Ship it" was not updated after Clean up:'))
          if (code === 'EIO') {
            assert.deepEqual(failures, [`The Merge section of "Ship it" was not updated after Clean up: could not read the card's history at ${file}: EIO: history read failed`])
            assert.equal(readFileSync(file, 'utf8'), before)
            assert.ok(!updates.some((view) => view.cleanupResult))
            assert.equal(reads, 1)
          } else {
            const history = JSON.parse(readFileSync(file, 'utf8')) as CardHistory
            assert.equal(history.landing?.cleanup, message)
            assert.equal(history.landing?.cleanupResult?.sessions.closed, 1)
            assert.equal(history.landing?.cleanupLeft, false)
            assert.deepEqual(updates.at(-1), history.landing)
            assert.deepEqual(failures, [])
            assert.equal(reads, 3, 'the cleanup read retries, then the save reads the history again')
          }
        } finally {
          setReadHistoryFileForTests()
          t.mock.restoreAll()
          syncBuiltinESMExports()
        }
      },
      { git: true, workers: [retained('task_1')] }
    )
  })
}

test('a Merged card that still holds sessions or its worktree offers Clean up, which runs the same steps; a refresh never cleans up', () => {
  const merged = `${SHIP.trimEnd()}\n\n## Review\nMerged — 2026-11-09 10:00 UTC (user via Orchestra Board).\n`
  const task: OrcaTaskRow = { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': merged, 'agent-a-later.md': `${HEAD}# Task: Later\n\n**Priority:** P3\n\nLater.\n` },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      fake.tasks.push(task)
      boardSees(bin, [task])
      const left = async () => ((await worker.request('board.item', { key: 'spec:agent-a-ship-it' })) as { item: BoardItem }).item.cleanup ?? null
      await worker.request('board.load', { force: true })
      // Merged outside Approve & merge: no Merge section, so the side panel keeps its own Clean up.
      assert.deepEqual(await left(), { sessions: 1, worktree: wt, branch: null, inMergeSection: false })
      await worker.request('board.load', { force: true })
      assert.deepEqual(cleanupCalls(fake), [], 'neither a refresh nor the details clean up')
      assert.equal(workerState(fake).task_1, 'retained')

      await assert.rejects(() => worker.request('task.cleanup', { key: 'spec:agent-a-later' }), /Only a Done card is cleaned up; "Later" is/)
      // Merged on the board, but the branch never reached main: the sessions close, the worktree stays.
      const first = (await worker.request('task.cleanup', { key: 'spec:agent-a-ship-it' })) as { message: string }
      assert.equal(first.message, "Closed 1 session of the task. Kept the worktree and the branch orchestra/agent-a-ship-it: it is not merged into main (README.md differs in main's checkout).")
      assert.deepEqual(await left(), { sessions: 0, worktree: wt, branch: null, inMergeSection: false })

      git(repo, 'merge', '-q', '--no-edit', 'orchestra/agent-a-ship-it')
      await worker.request('board.load', { force: true })
      assert.ok(existsSync(wt) && hasShipBranch(repo), 'a refresh after the merge removes nothing')
      const tip = String(git(repo, 'rev-parse', '--short', 'orchestra/agent-a-ship-it')).trim()
      const second = (await worker.request('task.cleanup', { key: 'spec:agent-a-ship-it' })) as { message: string }
      assert.equal(second.message, `No session of the task was open. Removed the worktree and deleted the branch orchestra/agent-a-ship-it, was ${tip} (merged into main).`)
      assert.ok(!existsSync(wt) && !hasShipBranch(repo))
      assert.equal(await left(), null)
      assert.ok(!worker.logs.some((line) => line.includes('was not updated after Clean up')))
    },
    { git: true, workers: [retained('task_1')] }
  ), () => removeTempFolder(wt))
})

test('a round that failed with no report reads Merged after the verdict, refuses removal, and cleans up its landed branch', () => {
  const task = { id: 'task_1', spec: SHIP, status: 'failed', result: 'worker crashed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      fake.tasks.push(task)
      boardSees(bin, fake.tasks)
      const card = async () => ((await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }).item
      await worker.request('board.load', { force: true })
      const failed = await card()
      assert.deepEqual([failed.column, failed.state, failed.report], ['Under Review', 'failed', null])

      // The verdict closes the card before the branch lands, so the initial cleanup keeps the worktree and branch.
      const moved = (await worker.request('task.move', { key: SHIP_KEY, to: 'Done', verdict: 'Merged' })) as { message: string }
      assert.match(moved.message, /Kept the worktree and the branch/)
      await worker.request('board.load', { force: true })
      const merged = await card()
      assert.deepEqual([merged.column, merged.state, merged.label, merged.report], ['Done', 'merged', 'Merged', null])
      assert.equal(merged.cleanup?.worktree, wt)

      const commit = String(git(wt, 'rev-parse', 'HEAD')).trim()
      git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'orchestra/agent-a-ship-it')
      const landing = String(git(repo, 'rev-parse', 'HEAD')).trim()
      const { plan } = (await worker.request('task.removePlan', { key: SHIP_KEY })) as { plan: RemovalPlan }
      const reason = `"Ship it" is Merged: its work is in the base branch's history, so it cannot be removed.`
      assert.equal(plan.refused, reason)
      assert.equal(await removeError(worker, SHIP_KEY), reason)
      assert.ok(existsSync(wt) && hasShipBranch(repo))

      const cleaned = (await worker.request('task.cleanup', { key: SHIP_KEY })) as { message: string }
      assert.match(cleaned.message, /Removed the worktree and deleted the branch orchestra\/agent-a-ship-it/)
      assert.ok(!existsSync(wt) && !hasShipBranch(repo))
      const history = JSON.parse(readFileSync(join(dir, 'state', 'history', 'agent-a-ship-it.json'), 'utf8')) as CardHistory
      assert.equal(history.merge, landing)
      assert.deepEqual(history.rounds.find((round) => round.taskId === task.id)?.commits.map(({ hash, subject }) => [hash, subject]), [[commit, 'ship it']])
    },
    { git: true, workers: [retained('task_1')] }
  ), () => removeTempFolder(wt))
})

test("a Merged card left with sessions that moved to a later round shows only its worktree, and Clean up removes it once the branch landed", () => {
  const merged = `${SHIP_REWORKED.trimEnd()}\nMerged — 2026-11-09 11:00 UTC (user via Orchestra Board).\n`
  const tasks: OrcaTaskRow[] = [
    { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' },
    { id: 'task_2', spec: SHIP_REWORKED, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 09:00:00' }
  ]
  // What an earlier cleanup left: round 1's Dispatch still reads retained on the terminal round 2 took over and released.
  const workers: WorkerRow[] = [
    { dispatchId: 'ctx_task_1', taskId: 'task_1', terminal: 'term_work', terminalState: 'retained' },
    { dispatchId: 'ctx_task_2', taskId: 'task_2', terminal: 'term_work', terminalState: 'released' }
  ]
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': merged },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge orchestra/agent-a-ship-it', 'orchestra/agent-a-ship-it')
      fake.releases.ctx_task_1 = { state: 'retained', reason: 'ownership_transferred' }
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      const left = async () => ((await worker.request('board.item', { key: 'spec:agent-a-ship-it' })) as { item: BoardItem }).item.cleanup ?? null
      await worker.request('board.load', { force: true })
      // Merged outside the board: no Merge section, so the side panel keeps Clean up.
      assert.deepEqual(await left(), { sessions: 0, worktree: wt, branch: null, inMergeSection: false })
      const tip = String(git(repo, 'rev-parse', '--short', 'orchestra/agent-a-ship-it')).trim()
      const done = (await worker.request('task.cleanup', { key: 'spec:agent-a-ship-it' })) as { message: string }
      assert.equal(done.message, `No session of the task was open. Removed the worktree and deleted the branch orchestra/agent-a-ship-it, was ${tip} (merged into main).`)
      assert.ok(!existsSync(wt) && !hasShipBranch(repo))
      assert.equal(await left(), null)
    },
    { git: true, workers }
  ), () => removeTempFolder(wt))
})

test('a Closed card with a session still open offers Clean up, which closes the sessions only and keeps the worktree', () => {
  const closed = `${SHIP.trimEnd()}

## Review
Closed — 2026-11-09 10:00 UTC (user via Orchestra Board).
`
  const task: OrcaTaskRow = { id: 'task_1', spec: SHIP, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': closed },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      git(repo, 'merge', '-q', '--no-edit', 'orchestra/agent-a-ship-it')
      fake.tasks.push(task)
      boardSees(bin, [task])
      const left = async () => ((await worker.request('board.item', { key: 'spec:agent-a-ship-it' })) as { item: BoardItem }).item.cleanup ?? null
      await worker.request('board.load', { force: true })
      assert.deepEqual(await left(), { sessions: 1, worktree: null, branch: null }, 'only Merged offers to remove the worktree')
      assert.deepEqual(cleanupCalls(fake), [])
      const cleaned = (await worker.request('task.cleanup', { key: 'spec:agent-a-ship-it' })) as { message: string }
      assert.equal(cleaned.message, 'Closed 1 session of the task.')
      assert.deepEqual(cleanupCalls(fake), ['orchestration worker-release'])
      assert.ok(existsSync(wt) && hasShipBranch(repo), 'the worktree and the branch stay')
      assert.equal(await left(), null)
    },
    { git: true, workers: [retained('task_1')] }
  ), () => removeTempFolder(wt))
})

// Reviews: a reported card of Agent A's whose spec names Agent B as reviewer, on its own branch.
const SHIPPED = `${HEAD}# Task: Ship it\n\n**Priority:** P1\n**Reviewer:** agent-b\n**Branch:** orchestra/agent-a-ship-it\n\nShip it.\n`
const reviewSpec = (round: number) => `# Agent B\n\n---\n\n# Task: Review — Ship it\n\n**Priority:** P1\n**Reviews:** tasks/agent-a-ship-it.md (round ${round})\n\n## Goal\nReview it.\n`
const shippedTask = (id: string, at: string): OrcaTaskRow => ({ id, spec: SHIPPED, status: 'completed', task_title: 'Ship it', created_at: at })
const reviewStarted = (worker: { posts: readonly { event: string; payload?: unknown }[] }) => notices(worker).filter((message) => message.startsWith('Review started'))
/**
 * The reviews the plugin's storage keeps waiting for the team folder, without the time each start began (checked to
 * be there) and how the reviewer was picked (checked when there, for the card's history).
 */
const waitingReviews = (host: ReturnType<typeof boardHost>, dir: string) => {
  const stored = (host.data().storage.reviewWait as Record<string, Record<string, { round: number; reviewer: string; since?: string; picked?: { by: string } }>> | undefined)?.[dir] ?? {}
  return Object.fromEntries(
    Object.entries(stored).map(([key, { since, picked, ...review }]) => {
      assert.ok(since && Number.isFinite(Date.parse(since)), `${key} keeps when its start began`)
      assert.ok(picked === undefined || typeof picked.by === 'string', `${key} keeps how its reviewer was picked`)
      return [key, review]
    })
  )
}
const shipItCard = async (worker: MountedWorker) => {
  const result = (await worker.request('board.load', { force: true })) as BoardResult
  assert.ok(result.ok)
  return result.snapshot.items.find((item) => item.key === 'spec:agent-a-ship-it')
}

test('with reviews automatic, a report starts one review by the picked reviewer in the task branch, says so, and the card shows the reviewer', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      const round1 = shippedTask('task_1', '2026-11-09 08:00:00')
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      assert.deepEqual(await waitFor(() => (reviewStarted(worker).length ? reviewStarted(worker) : undefined)), ['Review started: Agent B reviews "Ship it".'])
      assert.deepEqual(fake.starts.map(specArg), ['agent-b-review-ship-it.md'])
      const start = fake.starts[0]
      assert.equal(start[start.indexOf('--worktree') + 1], 'branch:orchestra/agent-a-ship-it')
      // The reviewer starts in the task's worktree, where the team folder is not: the spec names it by its full path.
      const review = readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it.md'), 'utf8')
      assert.ok(review.includes(`\`${join(dir, 'tasks/agent-a-ship-it.md')}\` (read-only`), review)
      assert.ok(!review.includes('.orca-team/tasks/'))

      boardSees(bin, fake.tasks)
      const card = await shipItCard(worker)
      assert.equal(card?.reviewer?.persona, 'agent-b')
      assert.equal(card?.state, 'reviewing')
      await waitForBoardWork()
      await settle(worker, 1)
      assert.equal(fake.starts.length, 1)
      assert.equal(reviewStarted(worker).length, 1)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-ship-it.md', 'agent-b-review-ship-it.md'])
    },
    { board: { picker: 'lead', lead: 'agent-a' }, agents: [AGENT_B] }
  ))

test('with reviews ask, a report waits for you; switching to automatically starts its review', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      const round1 = shippedTask('task_1', '2026-11-09 08:00:00')
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await settle(worker, 2)
      assert.equal(fake.starts.length, 0)
      assert.deepEqual(readdirSync(join(dir, 'tasks')), ['agent-a-ship-it.md'])
      assert.equal((await shipItCard(worker))?.state, 'not-reviewed')

      const state = (await worker.request('team.saveBoard', { board: { picker: 'lead', lead: 'agent-a', branch: 'current', commands: true, reviews: 'auto', consults: 'board', reviewRounds: 0, maxWorkers: 3, leadTriage: false, checks: [], resolver: null } })) as TeamState
      assert.equal(state.config.board.reviews, 'auto')
      await refreshUntil(worker, () => (reviewStarted(worker).length ? true : undefined))
      assert.deepEqual(fake.starts.map(specArg), ['agent-b-review-ship-it.md'])
    },
    { board: { picker: 'lead', lead: 'agent-a', reviews: 'ask' }, agents: [AGENT_B] }
  ))

test('with you as picker, a completed round waits for you and its review brief has no failure note', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      const round1 = {
        ...shippedTask('task_1', '2026-11-09 08:00:00'),
        result: JSON.stringify({ outcome: 'succeeded', subject: 'Shipped it', body: 'The change is ready.', filesModified: ['README.md'] })
      }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await settle(worker, 2)
      assert.equal(fake.starts.length, 0)
      assert.equal((await shipItCard(worker))?.state, 'not-reviewed')
      await worker.request('task.review', { key: SHIP_KEY, reviewer: 'agent-b' })
      const brief = readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it.md'), 'utf8')
      assert.ok(!brief.includes('The worker reported the round as failed'), brief)
    },
    { agents: [AGENT_B] }
  ))

test('a restart after the review spec is written and before the reviewer starts ends with one review spec and one review task', () => {
  const gate = deferred()
  return withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker, host }) => {
      const round1 = shippedTask('task_1', '2026-11-09 08:00:00')
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      fake.holds['orchestration worker-start'] = gate.promise
      await worker.request('board.load', { force: true })
      await waitFor(() => fake.starts.length === 1 || undefined)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-ship-it.md', 'agent-b-review-ship-it.md'])
      assert.deepEqual(waitingReviews(host, dir), { 'spec:agent-a-ship-it': { round: 1, reviewer: 'agent-b' } })
      // The worker stops (a reload) while Orca has not made the task; the launch then fails before it does.
      fake.failStart = 'The request was cut off: the plugin reloaded.'
      await worker.deactivate()
      gate.resolve()
      await new Promise((resolve) => setTimeout(resolve, 500))
      assert.equal(fake.tasks.length, 1, 'no review task yet')
      delete fake.holds['orchestration worker-start']
      fake.failStart = undefined

      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        assert.deepEqual(await waitFor(() => (reviewStarted(reloaded).length ? reviewStarted(reloaded) : undefined)), ['Review started: Agent B reviews "Ship it".'])
        assert.deepEqual(fake.starts.map(specArg), ['agent-b-review-ship-it.md', 'agent-b-review-ship-it.md'])
        assert.deepEqual(fake.tasks.map((task) => task.id), ['task_1', 'task_2'])
        assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-ship-it.md', 'agent-b-review-ship-it.md'])
        assert.deepEqual(host.data().storage.reviewWait, {})
        boardSees(bin, fake.tasks)
        assert.equal((await shipItCard(reloaded))?.state, 'reviewing')
        await waitForBoardWork()
        await settle(reloaded, 1)
        assert.equal(fake.tasks.length, 2)
        assert.equal(reviewStarted(reloaded).length, 1)
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    { board: { picker: 'lead', lead: 'agent-a' }, agents: [AGENT_B] }
  )
})

test('Start review on a round whose review spec exists starts that spec; the same reviewer again is refused, and so is the implementer', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED, 'agent-b-review-ship-it.md': reviewSpec(1) },
    async ({ dir, bin, fake, worker }) => {
      const round1 = shippedTask('task_1', '2026-11-09 08:00:00')
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      const card = await shipItCard(worker)
      assert.equal(card?.state, 'not-reviewed')
      assert.equal(card?.label, 'Review not started: Agent B')
      await assert.rejects(() => worker.request('task.review', { key: 'spec:agent-a-ship-it', reviewer: 'agent-a' }), /cannot review their own work/)
      const reply = (await worker.request('task.review', { key: 'spec:agent-a-ship-it', reviewer: 'agent-b' })) as { message: string }
      assert.equal(reply.message, 'Agent B is reviewing it (Orca task task_2), from the review spec this round already had.')
      assert.deepEqual(fake.starts.map(specArg), ['agent-b-review-ship-it.md'])
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-ship-it.md', 'agent-b-review-ship-it.md'])
      await assert.rejects(() => worker.request('task.review', { key: 'spec:agent-a-ship-it', reviewer: 'agent-b' }), /Agent B already reviews round 1 of "Ship it" \(Orca task task_2/)
      assert.equal(fake.starts.length, 1)
    },
    { agents: [AGENT_B] }
  ))

test("a review asked for without a reviewer starts nobody when Jev's Noul says no agent can review, and Jev's pick when it says yes", async () => {
  const unnamed = SHIPPED.replace('**Reviewer:** agent-b\n', '')
  const saved = globalThis.fetch
  let canReview = 0.2
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        model: 'jev-test',
        answers: {
          assignee: { type: 'choice', choice: 'agent-a', probabilities: { 'agent-a': 0.9, 'agent-b': 0.1 } },
          assignee_fits: { type: 'noul', noul: 0.9 },
          reviewer_fits: { type: 'noul', noul: canReview },
          'fit:agent-a': { type: 'score', score: 2.7, confidence: 0.7 },
          'fit:agent-b': { type: 'score', score: 2.8, confidence: 0.7 },
          priority: { type: 'score', score: 1, confidence: 0.8 }
        }
      }),
      { status: 200 }
    )) as typeof fetch
  try {
    await withBoard(
      { 'agent-a-ship-it.md': unnamed },
      async ({ bin, fake, worker }) => {
        const round1: OrcaTaskRow = { id: 'task_1', spec: unnamed, status: 'completed', task_title: 'Ship it', created_at: '2026-11-09 08:00:00' }
        fake.tasks.push(round1)
        boardSees(bin, [round1])
        await shipItCard(worker)
        await assert.rejects(() => worker.request('task.review', { key: 'spec:agent-a-ship-it' }), /No agent fits \(Jev: 20% that one does\)\. Pick a reviewer\./)
        assert.equal(fake.starts.length, 0, 'not even the Strong fit starts')
        canReview = 0.9
        await worker.request('jev.assess', { key: 'spec:agent-a-ship-it' })
        const reply = (await worker.request('task.review', { key: 'spec:agent-a-ship-it' })) as { message: string }
        assert.match(reply.message, /^Agent B is reviewing it/)
      },
      { board: { picker: 'jev', reviews: 'ask' }, settings: { jevAuto: false }, secrets: { jevToken: 'test-token' }, agents: [AGENT_B] }
    )
  } finally {
    globalThis.fetch = saved
  }
})

test("a round-2 review spec that never started is started, though round 1's review has the same title", () => {
  const reworked = `${SHIPPED}\n## Review\nChanges requested — 2026-11-09 (user via Orchestra Board).\nRework — 2026-11-09 (user via Orchestra Board).\n`
  return withBoard(
    { 'agent-a-ship-it.md': reworked, 'agent-b-review-ship-it.md': reviewSpec(1), 'agent-b-review-ship-it-2.md': reviewSpec(2) },
    async ({ dir, bin, fake, worker }) => {
      const review1: OrcaTaskRow = { id: 'task_2', spec: reviewSpec(1), status: 'completed', task_title: 'Review — Ship it', created_at: '2026-11-09 08:30:00' }
      fake.tasks.push(shippedTask('task_1', '2026-11-09 08:00:00'), review1, shippedTask('task_3', '2026-11-09 09:00:00'))
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await waitFor(() => reviewStarted(worker).length || undefined)
      assert.deepEqual(fake.starts.map(specArg), ['agent-b-review-ship-it-2.md'])
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-ship-it.md', 'agent-b-review-ship-it-2.md', 'agent-b-review-ship-it.md'])
    },
    { board: { picker: 'lead', lead: 'agent-a' }, agents: [AGENT_B] }
  )
})

const ARCHIVE_AGENT = { id: 'agent-archive', name: 'Agent Archive', role: 'Reviewer', agent: 'claude', active: true }

/**
 * Round 1 of Ship it has Agent B's review (`reviewStatus`); a person starts `reviewer`'s review, and a reload cuts that
 * start off after its spec (`spec`) is ready and before Orca made the task. After the reload exactly one new review
 * task starts for `reviewer`, from that spec, no spec is written, and reviewWait ends empty; the same reviewer again
 * is then refused, and writes nothing.
 */
function reviewCutOff(reviewStatus: 'completed' | 'failed', reviewer: string, spec: string, agents: Array<typeof AGENT_B>): Promise<void> {
  const gate = deferred()
  const name = agents.find((agent) => agent.id === reviewer)?.name
  const files = [...new Set(['agent-a-ship-it.md', 'agent-b-review-ship-it.md', spec])].sort()
  return withBoard(
    { 'agent-a-ship-it.md': SHIPPED, 'agent-b-review-ship-it.md': reviewSpec(1) },
    async ({ dir, bin, fake, worker, host }) => {
      const review1: OrcaTaskRow = { id: 'task_2', spec: reviewSpec(1), status: reviewStatus, task_title: 'Review — Ship it', created_at: '2026-11-09 08:30:00' }
      fake.tasks.push(shippedTask('task_1', '2026-11-09 08:00:00'), review1)
      boardSees(bin, fake.tasks)
      assert.equal((await shipItCard(worker))?.reviewer?.status, reviewStatus)
      fake.holds['orchestration worker-start'] = gate.promise
      const first = worker.request('task.review', { key: 'spec:agent-a-ship-it', reviewer }).then(
        () => 'started',
        (error: Error) => error.message
      )
      await waitFor(() => fake.starts.length === 1 || undefined)
      assert.equal(specArg(fake.starts[0]), spec)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), files)
      // A refresh while the start runs keeps the review waiting, though the round has a review already.
      await worker.request('board.load', { force: true })
      assert.deepEqual(waitingReviews(host, dir), { 'spec:agent-a-ship-it': { round: 1, reviewer } })
      // A reload: the worker stops, and the launch in flight fails before Orca makes the task.
      fake.failStart = 'The request was cut off: the plugin reloaded.'
      await worker.deactivate()
      gate.resolve()
      assert.match(await first, /cut off/)
      delete fake.holds['orchestration worker-start']
      fake.failStart = undefined
      assert.equal(fake.tasks.length, 2, 'no review task yet')

      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        assert.deepEqual(await waitFor(() => (reviewStarted(reloaded).length ? reviewStarted(reloaded) : undefined)), [`Review started: ${name} reviews "Ship it".`])
        await waitForBoardWork()
        await settle(reloaded, 2)
        assert.deepEqual(fake.starts.map(specArg), [spec, spec], 'one new start, of the spec already there')
        assert.deepEqual(fake.tasks.map((task) => task.id), ['task_1', 'task_2', 'task_3'])
        assert.equal(fake.tasks[2].spec, readFileSync(join(dir, 'tasks', spec), 'utf8'))
        assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), files, 'no new spec')
        assert.deepEqual(host.data().storage.reviewWait, {})

        await assert.rejects(() => reloaded.request('task.review', { key: 'spec:agent-a-ship-it', reviewer }), (error) => (error as Error).message.startsWith(`${name} already reviews round 1 of "Ship it" (Orca task task_3`))
        assert.equal(fake.starts.length, 2)
        assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), files)
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    { board: { picker: 'lead', lead: 'agent-a' }, agents }
  )
}

test("another reviewer's start after a done review, cut off by a reload after its spec is written, starts that spec once after the reload", () =>
  reviewCutOff('completed', 'agent-archive', 'agent-archive-review-ship-it.md', [AGENT_B, ARCHIVE_AGENT]))

test("the same reviewer's retry after a failed review starts its failed spec again, writes none, and a reload cutting it off starts it once", () =>
  reviewCutOff('failed', 'agent-b', 'agent-b-review-ship-it.md', [AGENT_B]))

/**
 * Round 1 of Ship it has Agent B's review (`reviewStatus`: done, or still running) that started over 10 minutes ago;
 * then Agent A is renamed Bagus (agent-a → bagus), with reviews automatic. The started review spec still names
 * tasks/agent-a-ship-it.md and reaches the card through team.json `renamed`: nothing is launched, the card shows Agent B's
 * review, the review task makes no card of its own, and Start review with Agent B is refused as already reviewing.
 */
function renameUnderReview(reviewStatus: 'completed' | 'dispatched', label: string): Promise<void> {
  const review = reviewSpec(1)
  return withBoard(
    { 'agent-a-ship-it.md': SHIPPED, 'agent-b-review-ship-it.md': review },
    async ({ dir, bin, fake, worker }) => {
      const review1: OrcaTaskRow = { id: 'task_2', spec: review, status: reviewStatus, task_title: 'Review — Ship it', created_at: '2026-11-09 08:30:00' }
      fake.tasks.push(shippedTask('task_1', '2026-11-09 08:00:00'), review1)
      boardSees(bin, fake.tasks)
      assert.equal((await shipItCard(worker))?.label, label)

      const team = (await worker.request('team.load')) as TeamState
      const agentA = team.config.agents.find((agent) => agent.id === 'agent-a') as Agent
      const state = (await worker.request('team.saveAgent', { agent: { ...agentA, name: 'Bagus' }, prompt: '# Agent A\nYou build.\n', create: false })) as TeamState
      assert.deepEqual(state.config.renamed, { 'agent-a': 'bagus' })
      assert.equal(readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it.md'), 'utf8'), review, 'a started review spec stays as Orca copied it')

      let loaded: BoardResult | undefined
      for (let pass = 0; pass < 3; pass += 1) {
        loaded = (await worker.request('board.load', { force: true })) as BoardResult
        await waitForBoardWork()
      }
      assert.ok(loaded?.ok)
      assert.equal(fake.starts.length, 0, 'nothing is launched')
      assert.deepEqual(reviewStarted(worker), [])
      const card = loaded.snapshot.items.find((item) => item.key === 'spec:bagus-ship-it')
      assert.equal(card?.label, label)
      assert.equal(card?.reviewer?.persona, 'agent-b')
      assert.deepEqual(loaded.snapshot.items.filter((item) => item.key.startsWith('task:')).map((item) => item.key), [], 'the review task has no card of its own')

      await assert.rejects(() => worker.request('task.review', { key: 'spec:bagus-ship-it', reviewer: 'agent-b' }), /Agent B already reviews round 1 of "Ship it" \(Orca task task_2/)
      assert.equal(fake.starts.length, 0)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-b-review-ship-it.md', 'bagus-ship-it.md'], 'no new spec')
    },
    { board: { picker: 'lead', lead: 'agent-b', reviews: 'auto' }, agents: [AGENT_B] }
  )
}

test("renaming the implementer after the round's review is done starts no second review", () => renameUnderReview('completed', 'Reviewed by Agent B'))

test("renaming the implementer while the round's review runs starts no second review", () => renameUnderReview('dispatched', 'In review: Agent B'))

test("after a rename, Start review again of a failed review started before it launches that spec, and tells the reviewer the task spec's new path", () => {
  const review = reviewSpec(1)
  return withBoard(
    { 'agent-a-ship-it.md': SHIPPED, 'agent-b-review-ship-it.md': review },
    async ({ dir, bin, fake, worker }) => {
      const review1: OrcaTaskRow = { id: 'task_2', spec: review, status: 'failed', task_title: 'Review — Ship it', created_at: '2026-11-09 08:30:00' }
      fake.tasks.push(shippedTask('task_1', '2026-11-09 08:00:00'), review1)
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const team = (await worker.request('team.load')) as TeamState
      const agentA = team.config.agents.find((agent) => agent.id === 'agent-a') as Agent
      await worker.request('team.saveAgent', { agent: { ...agentA, name: 'Bagus' }, prompt: '# Agent A\nYou build.\n', create: false })
      await worker.request('board.load', { force: true })

      const reply = (await worker.request('task.review', { key: 'spec:bagus-ship-it', reviewer: 'agent-b' })) as { message: string }
      assert.match(reply.message, /^Agent B is reviewing it \(Orca task task_3\)/)
      assert.deepEqual(fake.starts.map(specArg), ['agent-b-review-ship-it.md'])
      assert.equal(fake.tasks[2].spec, review, 'Orca copies the spec as it was')
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-b-review-ship-it.md', 'bagus-ship-it.md'], 'no new spec')
      assert.equal(fake.sent.length, 1)
      const sent = fake.sent[0]
      assert.equal(sent[sent.indexOf('--to') + 1], 'dispatch:ctx_task_3')
      const body = sent[sent.indexOf('--body') + 1]
      assert.ok(body.includes(`\`${join(dir, 'tasks/bagus-ship-it.md')}\``), body)
      assert.ok(body.includes('The path in your spec is out of date.'), body)
    },
    { board: { picker: 'lead', lead: 'agent-b', reviews: 'ask' }, agents: [AGENT_B] }
  )
})

test("after a rename, a review spec the board wrote but never started is started once, and the reviewer is told the task spec's new path", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      const round1 = shippedTask('task_1', '2026-11-09 08:00:00')
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      await waitFor(() => notices(worker).find((message) => message.startsWith('The review of "Ship it" did not start')))
      const oldPath = join(dir, 'tasks', 'agent-a-ship-it.md')
      assert.ok(readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it.md'), 'utf8').includes(oldPath))
      await worker.request('board.load', { force: true })

      const team = (await worker.request('team.load')) as TeamState
      const agentA = team.config.agents.find((agent) => agent.id === 'agent-a') as Agent
      await waitForAgentRename(
        () => worker.request('team.saveAgent', { agent: { ...agentA, name: 'Bagus' }, prompt: '# Agent A\nYou build.\n', create: false }),
        'the board to accept the rename before starting the review spec'
      )
      const moved = readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it.md'), 'utf8')
      assert.match(moved, /^\*\*Reviews:\*\* tasks\/bagus-ship-it\.md \(round 1\)$/m, 'a rename rewrites the line of a spec not started')
      assert.ok(moved.includes(oldPath), 'but not the absolute path')

      fake.failStart = undefined
      await worker.request('board.load', { force: true })
      await waitFor(() => fake.tasks.find((task) => task.id === 'task_2'))
      await startRecorded(dir, 'task_2')
      await waitForBoardWork()
      await settle(worker, 2)
      // Counted by the tasks Orca made: a retry already on its way when the start stopped failing succeeds too.
      assert.deepEqual(fake.made.map(specArg), ['agent-b-review-ship-it.md'], 'one start, of the spec already there')
      assert.deepEqual(fake.tasks.map((task) => task.id), ['task_1', 'task_2'])
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-b-review-ship-it.md', 'bagus-ship-it.md'], 'no new spec')
      assert.equal(fake.sent.length, 1)
      const sent = fake.sent[0]
      assert.equal(sent[sent.indexOf('--to') + 1], 'dispatch:ctx_task_2')
      const body = sent[sent.indexOf('--body') + 1]
      assert.ok(body.includes(`\`${join(dir, 'tasks', 'bagus-ship-it.md')}\``), body)
    },
    { board: { picker: 'lead', lead: 'agent-b' }, agents: [AGENT_B], failStart: 'Orca could not open a terminal.' }
  ))

test('a review Orca left blocked after its worker stopped counts as stopped: not started again by itself, and Start review with the same reviewer starts its spec again', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED, 'agent-b-review-ship-it.md': reviewSpec(1) },
    async ({ dir, bin, fake, worker }) => {
      const review1: OrcaTaskRow = { id: 'task_2', spec: reviewSpec(1), status: 'blocked', task_title: 'Review — Ship it', created_at: '2026-11-09 08:30:00' }
      fake.tasks.push(shippedTask('task_1', '2026-11-09 08:00:00'), review1)
      boardSees(bin, fake.tasks)
      boardSeesWorkers(bin, [{ dispatchId: 'ctx_task_2', taskId: 'task_2', state: 'stopped', liveness: 'exited', terminalState: 'released' }])
      for (let pass = 0; pass < 3; pass += 1) {
        await worker.request('board.load', { force: true })
        await waitForBoardWork()
      }
      const card = await shipItCard(worker)
      assert.deepEqual([card?.reviewer?.status, card?.reviewer?.workerEnded], ['blocked', true])
      assert.equal(fake.starts.length, 0, 'as a failed review: not started again by itself')
      assert.deepEqual(reviewStarted(worker), [])

      const reply = (await worker.request('task.review', { key: 'spec:agent-a-ship-it', reviewer: 'agent-b' })) as { message: string }
      assert.ok(reply.message.startsWith('Agent B is reviewing it (Orca task task_3)'), reply.message)
      assert.deepEqual(fake.starts.map(specArg), ['agent-b-review-ship-it.md'], 'its own spec, started again')
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-ship-it.md', 'agent-b-review-ship-it.md'], 'no new spec')
    },
    { board: { picker: 'lead', lead: 'agent-b', reviews: 'auto' }, agents: [AGENT_B] }
  ))

test('a waiting review whose reviewer started before a reload and failed since is not started again by itself', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED, 'agent-b-review-ship-it.md': reviewSpec(1) },
    async ({ dir, bin, fake, worker, host }) => {
      // The start began at 08:29:59, Orca made task_2 at 08:30:00, and a reload cut the request off before it ended.
      const review1: OrcaTaskRow = { id: 'task_2', spec: reviewSpec(1), status: 'failed', task_title: 'Review — Ship it', created_at: '2026-11-09 08:30:00' }
      fake.tasks.push(shippedTask('task_1', '2026-11-09 08:00:00'), review1)
      boardSees(bin, fake.tasks)
      for (let pass = 0; pass < 3; pass += 1) {
        await worker.request('board.load', { force: true })
        await waitForBoardWork()
      }
      assert.equal(fake.starts.length, 0)
      assert.deepEqual(reviewStarted(worker), [])
      assert.deepEqual(host.data().storage.reviewWait, {})
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-ship-it.md', 'agent-b-review-ship-it.md'])
    },
    { board: { picker: 'lead', lead: 'agent-b' }, agents: [AGENT_B], reviewWait: { 'spec:agent-a-ship-it': { round: 1, reviewer: 'agent-b', since: '2026-11-09T08:29:59.400Z' } } }
  ))

test('an automatic review whose start fails keeps its card in the decisions bar; a later Start review takes it out', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ bin, fake, worker }) => {
      const round1 = shippedTask('task_1', '2026-11-09 08:00:00')
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      const warning = await waitFor(() => notices(worker).find((message) => message.startsWith('The review of "Ship it" did not start')))
      assert.match(warning, /Orca could not open a terminal/)
      // The board as it is now, without a refresh (whose pass would try the review again).
      let failed: BoardResult | undefined
      for (let pass = 0; pass < 20; pass += 1) {
        failed = (await worker.request('board.load', {})) as BoardResult
        if (failed.ok && failed.snapshot.reviewFailed.length) break
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      assert.ok(failed?.ok)
      assert.deepEqual(failed.snapshot.reviewFailed, ['spec:agent-a-ship-it'])
      assert.equal(fake.tasks.length, 1)

      fake.failStart = undefined
      const reply = (await worker.request('task.review', { key: 'spec:agent-a-ship-it', reviewer: 'agent-b' })) as { message: string }
      assert.match(reply.message, /^Agent B is reviewing it/)
      boardSees(bin, fake.tasks)
      let cleared: BoardResult | undefined
      for (let pass = 0; pass < 20; pass += 1) {
        cleared = (await worker.request('board.load', { force: true })) as BoardResult
        if (cleared.ok && cleared.snapshot.reviewFailed.length === 0) break
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      assert.ok(cleared?.ok)
      assert.deepEqual(cleared.snapshot.reviewFailed, [])
      assert.equal(cleared.snapshot.items.find((item) => item.key === 'spec:agent-a-ship-it')?.state, 'reviewing')
      assert.equal(fake.tasks.length, 2)
    },
    { board: { picker: 'lead', lead: 'agent-b' }, agents: [AGENT_B], failStart: 'Orca could not open a terminal.' }
  ))

test("after an effort change in Settings → Agents, the next task start, review, Start session and the orchestra-board command's session run on the new model and effort", () => {
  const shipped = `${HEAD}# Task: Ship it\n\n**Priority:** P1\n\nShip it.\n`
  return withBoard(
    { 'agent-a-ship-it.md': shipped, 'unassigned-write-docs.md': '---\n\n# Task: Write docs\n\n**Priority:** P3\n\nDocs.\n' },
    async ({ dir, bin, fake, worker }) => {
      const round1: OrcaTaskRow = { id: 'task_1', spec: shipped, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      // What `orchestra-board board` and `tasks` print, written after the read.
      const tasksMd = readFileSync(join(dir, 'state', 'tasks.md'), 'utf8')
      assert.match(tasksMd, /\| Write docs \| tasks\/unassigned-write-docs\.md$/m)
      assert.match(tasksMd, /^Under Review \| agent-a \| [^|]+ \| Ship it \| tasks\/agent-a-ship-it\.md$/m)
      assert.match(tasksMd, /^## agent-a\n\nUnder Review \| agent-a \|/m)
      assert.match(readFileSync(join(dir, 'state', 'board.md'), 'utf8'), /^Under Review \(1\)\n {2}P1  Agent-A ship-it +\S/m)
      const team = (await worker.request('team.load')) as TeamState
      const agentB = team.config.agents.find((agent) => agent.id === 'agent-b') as Agent
      assert.equal(agentB.effort, 'max')
      await worker.request('team.saveAgent', { agent: { ...agentB, effort: 'xhigh' }, prompt: '# Agent B', create: false })
      const ranWith = (args: string[] | undefined) => {
        const value = (name: string) => (args?.includes(name) ? args[args.indexOf(name) + 1] : null)
        return [value('--agent'), value('--model'), value('--effort')]
      }
      const expected = ['claude', 'claude-opus-5-5', 'xhigh']

      await worker.request('task.move', { key: 'spec:unassigned-write-docs', to: 'In Progress', agent: 'agent-b' })
      assert.equal(specArg(fake.starts.at(-1) as string[]), 'agent-b-write-docs.md')
      assert.deepEqual(ranWith(fake.starts.at(-1)), expected, 'the task start')

      await worker.request('task.review', { key: 'spec:agent-a-ship-it', reviewer: 'agent-b' })
      assert.equal(specArg(fake.starts.at(-1) as string[]), 'agent-b-review-ship-it.md')
      assert.deepEqual(ranWith(fake.starts.at(-1)), expected, 'the review start')

      await worker.request('session.start', { agent: 'agent-b', topic: 'plan billing' })
      assert.equal(fake.launches.length, 1)
      assert.deepEqual(fake.launches[0].slice(0, 2), ['agent', 'launch'])
      assert.deepEqual(ranWith(fake.launches[0]), expected, 'Start session')
      assert.equal(fake.launches[0][fake.launches[0].indexOf('--worktree') + 1], 'folder:ws1', 'a folder workspace goes by its id')
      assert.match(fake.launches[0][fake.launches[0].indexOf('--prompt') + 1], /^You are Agent B, .* Topic: plan billing$/, 'the first message goes with the launch')

      const cliEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      const printed = JSON.parse(execFileSync(process.execPath, [join(dir, 'orchestra-board.mjs'), 'session', 'agent-b', '--print-only'], { encoding: 'utf8', windowsHide: true, env: cliEnv })) as string[]
      assert.deepEqual(printed.slice(0, 5), ['claude', '--model', 'claude-opus-5-5', '--effort', 'xhigh'], "the orchestra-board command's session")

      // session --new-tab: the CLI asks the board, which starts the agent as Start session does, with the topic as it is.
      const tab = spawn(process.execPath, [join(dir, 'orchestra-board.mjs'), 'session', 'Agent B', '--new-tab', '--text-file', '-'], { env: cliEnv, windowsHide: true })
      let printedTab = ''
      tab.stdout.on('data', (chunk) => (printedTab += String(chunk)))
      tab.stdin.end('plan billing & 50% | "done" > later\nsecond line')
      const exited = new Promise<number | null>((resolve) => tab.on('close', resolve))
      await refreshUntil(worker, () => (tab.exitCode !== null ? true : undefined))
      assert.equal(await exited, 0)
      assert.match(printedTab.trim(), /^Agent B started in a new claude terminal in /)
      assert.equal(fake.launches.length, 2)
      assert.deepEqual(ranWith(fake.launches[1]), expected, 'the new tab runs on Settings too')
      assert.match(fake.launches[1][fake.launches[1].indexOf('--prompt') + 1], /^You are Agent B, .* Topic: plan billing & 50% \| "done" > later second line$/, 'the topic reaches the board unchanged')

      const runs = await readRuns(dir)
      assert.deepEqual(
        runs.map((run) => [run.kind, run.agent, run.model, run.effort]),
        [
          ['work', 'agent-b', 'claude-opus-5-5', 'xhigh'],
          ['review', 'agent-b', 'claude-opus-5-5', 'xhigh']
        ],
        'each run keeps what it ran with, for Report and Reviewer'
      )
    },
    { agents: [{ id: 'agent-b', name: 'Agent B', role: 'Principal Software Engineer', agent: 'claude', model: 'claude-opus-5-5', effort: 'max', active: true }] }
  )
})
// The board's Run, watched in the background (run-watch.ts): the stand-in `check --wait` is a process of its own.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const argOf = (args: string[], name: string) => args[args.indexOf(name) + 1]
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function watchState(worker: MountedWorker, state: WatchStatus['state'], ms = WAIT_MS): Promise<WatchStatus> {
  const end = Date.now() + ms
  for (;;) {
    const status = (await worker.request('watch.status')) as WatchStatus
    if (status.state === state) return status
    if (Date.now() > end) throw new Error(`The watch stayed ${status.state}, not ${state}`)
    await sleep(100)
  }
}

test("a worker's report moves its card and starts its review within seconds, with no refresh", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ bin, fake, worker }) => {
      const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      assert.equal((await shipItCard(worker))?.state, 'working')
      // The watch waits on the board's Run as its terminal, at most 10 minutes a call.
      const first = await waitFor(() => waitCalls(bin)[0])
      assert.deepEqual(first.slice(0, 9), ['orchestration', 'check', '--wait', '--run', 'run_board', '--terminal', 'term_board', '--timeout-ms', '600000'])
      assert.match(argOf(first, '--retry-request'), UUID, 'each check has its own request ID')
      assert.equal((await watchState(worker, 'watching')).runId, 'run_board')

      // The worker reports: Orca completes its task and mails the board. Nobody refreshes.
      round1.status = 'completed'
      boardSees(bin, [round1])
      const reported = Date.now()
      sendMail(bin, { type: 'worker_done', subject: 'Shipped it', payload: { taskId: 'task_1', dispatchId: 'ctx_task_1' } })
      assert.deepEqual(await waitFor(() => (reviewStarted(worker).length ? reviewStarted(worker) : undefined)), ['Review started: Agent B reviews "Ship it".'])
      // No refresh runs in the test (refreshSeconds 3600): a minute still tells the watcher's start from the timer's on a loaded machine.
      assert.ok(Date.now() - reported < 60_000, `the review started ${Date.now() - reported} ms after the report`)
      assert.deepEqual(fake.starts.map(specArg), ['agent-b-review-ship-it.md'])
      const status = (await worker.request('watch.status')) as WatchStatus
      assert.ok(status.lastMessageAt && status.lastMessageAt >= reported)
      // The next check started right after the answer, and the board's own refresh read no mail.
      await waitFor(() => (waitCalls(bin).length >= 2 ? true : undefined))
      assert.ok(!fake.calls.includes('orchestration check'))

      boardSees(bin, fake.tasks)
      const card = await shipItCard(worker)
      assert.equal(card?.state, 'reviewing')
      assert.equal(card?.label, 'In review: Agent B')
    },
    { board: { picker: 'lead', lead: 'agent-a' }, agents: [AGENT_B] }
  ))

test('the watch starts a new check after a timeout, a failure and an exit; after deactivate no check is left', () =>
  withBoard(
    {},
    async ({ bin, worker }) => {
      // A check that ends with no message starts the next one at once, and logs nothing.
      await waitFor(() => (waitPids(bin).length >= 4 ? true : undefined))
      assert.equal((await watchState(worker, 'watching')).lastError, null)
      assert.ok(waitCalls(bin).every((args) => argOf(args, '--timeout-ms') === '300'))
      assert.deepEqual(
        worker.logs.filter((line) => line.includes('not watched')),
        []
      )

      // A failed check: a short back-off, then a new one. The error is logged once and shown in Settings.
      writeFileSync(join(bin, 'wait-mode.txt'), 'fail')
      let count = waitPids(bin).length
      await waitFor(() => (waitPids(bin).length >= count + 3 ? true : undefined))
      const failing = await watchState(worker, 'error')
      assert.match(failing.lastError ?? '', /Orca is not answering/)
      assert.equal(worker.logs.filter((line) => line.includes('Orca is not answering')).length, 1)

      // A check that exits without an answer.
      writeFileSync(join(bin, 'wait-mode.txt'), 'crash')
      count = waitPids(bin).length
      await waitFor(() => (waitPids(bin).length >= count + 2 ? true : undefined))
      assert.ok(worker.logs.some((line) => /not watched.*exited 3/.test(line)))

      // Deactivate: the check that waits is ended, and none starts after it.
      await worker.deactivate()
      await waitFor(() => (waitPids(bin).every((pid) => !alive(pid)) ? true : undefined))
      const after = waitPids(bin).length
      await sleep(1500)
      assert.equal(waitPids(bin).length, after)
    },
    // None of these checks waits on the keepalive: a check killed for a slow process start would leave lastError
    // set and break the first check. So keepaliveMs is well above any process start (the kill has its own test).
    { timing: { waitMs: 300, keepaliveMs: 30_000, backoffMs: 100, maxBackoffMs: 200 } }
  ))

test('the watch kills a check that sends no keepalive for keepaliveMs and starts a new one', () =>
  withBoard(
    {},
    async ({ bin, worker }) => {
      // Let the watch start, then make every check that starts from now on stay silent.
      await waitFor(() => (waitPids(bin).length >= 1 ? true : undefined))
      writeFileSync(join(bin, 'wait-mode.txt'), 'silent')
      await sleep(400)
      const count = waitPids(bin).length
      // A silent check is killed and a new one starts after the short back-off.
      await waitFor(() => (waitPids(bin).length >= count + 2 ? true : undefined))
      const silent = waitPids(bin)[count]
      await waitFor(() => (!alive(silent) ? true : undefined))
      assert.ok(worker.logs.some((line) => line.includes('no keepalive for 1 s')))

      // Back to normal: the next check sends a keepalive, and the watch reads watching again.
      rmSync(join(bin, 'wait-mode.txt'))
      await watchState(worker, 'watching')
    },
    { timing: { waitMs: 300, keepaliveMs: 1000, backoffMs: 100, maxBackoffMs: 200 } }
  ))

nodeTest('a Team folder setting with a lower-case drive letter keeps the marks on cards and in the status bar', { skip: process.platform !== 'win32' && 'drive letters are a Windows matter: skipped' }, () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, host, worker }) => {
      const working: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      fake.tasks.push(working)
      boardSees(bin, [working])
      const result = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(result.ok)
      // The reader prints the folder with an upper-case drive letter; the marks stay under the setting as written.
      assert.equal(result.snapshot.teamFolder, `${dir[0].toUpperCase()}${dir.slice(1)}`)
      const card = result.snapshot.items.find((item) => item.key === 'spec:agent-a-ship-it')
      assert.equal(card?.attention?.kind, 'escalation')
      assert.equal(card?.attention?.text, 'Blocked: the schema is missing')
      await waitFor(() => (statusText(host) === 'Orchestra · 1 need you' ? true : undefined))
    },
    {
      teamFolderAs: (dir) => `${dir[0].toLowerCase()}${dir.slice(1)}`,
      attention: { task_1: { taskId: 'task_1', dispatchId: 'ctx_task_1', kind: 'escalation', agent: 'Agent A', text: 'Blocked: the schema is missing', at: '2026-11-09T08:05:00Z' } }
    }
  ))

test('a question gets its reply and a notice; an escalation a notice and a mark until the report; mail sent while the plugin was down is read at its start', () =>
  withBoard({ 'agent-a-ship-it.md': SHIPPED }, async ({ dir, bin, fake, worker }) => {
    const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
    fake.tasks.push(round1)
    boardSees(bin, [round1])
    await shipItCard(worker)

    const asked = sendMail(bin, { type: 'question', subject: 'Port', body: 'Which port should the API listen on?', payload: { taskId: 'task_1', dispatchId: 'ctx_task_1' } })
    assert.equal(await waitFor(() => notices(worker).find((message) => message.startsWith('Agent A asked:'))), 'Agent A asked: Which port should the API listen on?')
    assert.equal(fake.replies.length, 1)
    const reply = fake.replies[0]
    assert.equal(argOf(reply, '--id'), asked)
    assert.equal(argOf(reply, '--body'), NO_COORDINATOR_REPLY)
    assert.equal(argOf(reply, '--run'), 'run_board')
    assert.equal(argOf(reply, '--from'), 'term_board')

    sendMail(bin, { type: 'escalation', subject: 'Blocked: the schema is missing', body: 'I need the schema file.', payload: { taskId: 'task_1', dispatchId: 'ctx_task_1' } })
    await waitFor(() => notices(worker).find((message) => message === 'Agent A needs you on "Ship it": Blocked: the schema is missing'))
    const marked = await shipItCard(worker)
    assert.equal(marked?.attention?.kind, 'escalation')
    assert.equal(marked?.attention?.agent, 'Agent A')
    assert.equal(marked?.attention?.text, 'Blocked: the schema is missing')
    assert.equal(marked?.label, 'Working')

    // The report ends the escalation.
    round1.status = 'completed'
    boardSees(bin, [round1])
    sendMail(bin, { type: 'worker_done', subject: 'Shipped it', payload: { taskId: 'task_1', dispatchId: 'ctx_task_1' } })
    const end = Date.now() + WAIT_MS
    let card = await shipItCard(worker)
    while (card?.attention && Date.now() < end) {
      await sleep(250)
      card = await shipItCard(worker)
    }
    assert.equal(card?.state, 'not-reviewed')
    assert.equal(card?.attention ?? null, null)

    // While the plugin is down, a question waits on the Run; the reloaded worker's first check reads it.
    await worker.deactivate()
    // Every check the worker spawned, also one it started just before deactivate, is gone before the mail is sent.
    await waitFor(() => (spawnedPids(bin).every((pid) => !alive(pid)) ? true : undefined))
    sendMail(bin, { type: 'question', body: 'Is main the base branch?', payload: { taskId: 'task_1' } })
    const reloaded = await mountCheckedWorker(workerModule, { host: boardHost(dir) })
    try {
      assert.equal(await waitFor(() => notices(reloaded).find((message) => message.startsWith('Agent A asked:'))), 'Agent A asked: Is main the base branch?')
      assert.equal(fake.replies.length, 2)
    } finally {
      await reloaded.request('board.load', { force: true }).catch(() => undefined)
      await reloaded.deactivate()
    }
  }))

const BUILD = `${HEAD}# Task: Build it\n\n**Priority:** P1\n\nBuild it.\n`
const BUILD_A = '# Agent A\nYou build.\n\n---\n\n# Task: Build it\n\n**Priority:** P1\n\nBuild it.\n'
const DEPLOY = `${HEAD}# Task: Deploy it\n\n**Priority:** P2\n\nDeploy it.\n`
const DOCS = `${HEAD}# Task: Write docs\n\n**Priority:** P3\n\nDocs.\n`
const boardRun = (taskId: string, key: string): RecordedRun => ({
  runId: 'run_board',
  taskId,
  dispatchId: `ctx_${taskId}`,
  key,
  agent: 'agent-a',
  kind: 'work',
  worktree: `branch:orchestra/${key.replace(/^spec:/, '')}`,
  startedAt: '2026-11-09T08:00:00.000Z'
})

const FIX = `${HEAD}# Task: Fix it\n\n**Priority:** P2\n\nFix it.\n`

/** The board's card for `key`, read again. */
async function cardIn(worker: MountedWorker, key: string): Promise<BoardItem | undefined> {
  const result = (await worker.request('board.load', { force: true })) as BoardResult
  assert.ok(result.ok)
  return result.snapshot.items.find((item) => item.key === key)
}

/**
 * The board's card for `key`, read again (a forced load) until `ok` holds: its mark comes from the board's own work
 * (the dead check on its timer, a Retry's cleanup), which may not have reached the card yet. `what` names what is
 * waited for, so a timeout says it.
 */
async function cardWhen(worker: MountedWorker, key: string, what: string, ok: (card: BoardItem | undefined) => boolean, ms = WAIT_MS): Promise<BoardItem | undefined> {
  const end = Date.now() + ms
  for (;;) {
    const card = await cardIn(worker, key)
    if (ok(card)) return card
    if (Date.now() > end) throw new Error(`Timed out after ${ms / 1000} seconds waiting for ${what}: the card shows "${card?.label}" with ${JSON.stringify(card?.attention ?? null)}`)
    await sleep(100)
  }
}

test('a dispatch Orca says exited, with no report, is stopped and shown as Worker stopped with Retry; a stale handle Orca cannot verify is only marked, a live agent session and a reported task are never stopped', () =>
  withBoard(
    { 'agent-a-build-it.md': BUILD, 'agent-a-deploy-it.md': DEPLOY, 'agent-a-write-docs.md': DOCS, 'agent-a-fix-it.md': FIX },
    async ({ dir, bin, fake, worker }) => {
      // Build it: its worker exited. Deploy it: a structured session, alive, which `terminal show` cannot address.
      // Write docs: reported, and its terminal is gone since. Fix it: its handle is stale, but Orca cannot say it
      // exited (as after an Orca restart).
      fake.tasks.push(
        { id: 'task_1', spec: BUILD, status: 'dispatched', task_title: 'Agent A: Build it', created_at: '2026-11-09 08:00:00' },
        { id: 'task_2', spec: DEPLOY, status: 'dispatched', task_title: 'Agent A: Deploy it', created_at: '2026-11-09 08:00:00' },
        { id: 'task_3', spec: DOCS, status: 'completed', task_title: 'Agent A: Write docs', created_at: '2026-11-09 08:00:00' },
        { id: 'task_4', spec: FIX, status: 'dispatched', task_title: 'Agent A: Fix it', created_at: '2026-11-09 08:00:00' }
      )
      fake.shows = {
        ctx_task_1: { runId: 'run_board', taskId: 'task_1', terminal: 'term_gone', liveness: 'exited', state: 'ready' },
        ctx_task_2: { runId: 'run_board', taskId: 'task_2', terminal: 'structworker_live', liveness: 'unverifiable', state: 'ready' },
        ctx_task_3: { runId: 'run_board', taskId: 'task_3', terminal: 'term_gone_too', liveness: 'exited', state: 'succeeded' },
        ctx_task_4: { runId: 'run_board', taskId: 'task_4', terminal: 'term_stale', liveness: 'unverifiable', state: 'ready' }
      }
      fake.terminalErrors = { term_gone: 'terminal_handle_stale', term_gone_too: 'terminal_handle_stale', term_stale: 'terminal_handle_stale', structworker_live: 'terminal_unsupported_for_agent_session' }
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })

      const stoppedNotice = await waitFor(() => notices(worker).find((message) => message.startsWith('Worker stopped:')))
      assert.equal(stoppedNotice, 'Worker stopped: Agent A left no report on "Build it". Retry in its details starts Agent A again.')
      assert.equal(await waitFor(() => notices(worker).find((message) => message.startsWith('Worker not answering:'))), 'Worker not answering: Agent A on "Fix it". Its details have Stop and retry.')
      assert.deepEqual(fake.stops, ['ctx_task_1'])
      boardSees(bin, fake.tasks)
      const stopped = await cardWhen(worker, 'spec:agent-a-build-it', 'Build it to show the stopped worker', (card) => card?.attention?.kind === 'stopped')
      assert.equal(stopped?.label, 'Worker stopped: Agent A left no report')
      assert.equal(stopped?.attention?.kind, 'stopped')
      assert.equal((await cardIn(worker, 'spec:agent-a-deploy-it'))?.label, 'Working')
      const silent = await cardWhen(worker, 'spec:agent-a-fix-it', 'Fix it to show the worker that does not answer', (card) => card?.attention?.kind === 'silent')
      assert.equal(silent?.label, 'Worker not answering: Agent A')
      assert.equal(silent?.attention?.kind, 'silent')
      assert.equal(silent?.state, 'working')

      // More checks run: the live session, the reported task and the silent one stay, and the stopped one is not
      // stopped again.
      await sleep(2500)
      assert.deepEqual(fake.stops, ['ctx_task_1'])
      assert.equal(notices(worker).filter((message) => message.startsWith('Worker not answering:')).length, 1, 'said once')

      // Retry starts Agent A again on the same Orca task (its spec) and branch.
      const reply = (await worker.request('task.retry', { key: 'spec:agent-a-build-it' })) as { message: string }
      assert.equal(reply.message, 'Agent A started again on "Build it" (Orca task task_1).')
      const retry = fake.starts[fake.starts.length - 1]
      assert.equal(argOf(retry, '--task'), 'task_1')
      assert.equal(argOf(retry, '--retry-of'), 'ctx_task_1')
      assert.equal(argOf(retry, '--worktree'), 'branch:orchestra/agent-a-build-it')
      assert.equal(argOf(retry, '--agent'), 'claude')
      assert.equal(argOf(retry, '--run'), 'run_board')
      assert.ok(retry.includes('--keep-open'))
      assert.ok(!retry.includes('--spec-file'))
      const last = (await readRuns(dir)).pop()
      assert.equal(last?.taskId, 'task_1')
      assert.match(last?.dispatchId ?? '', /^ctx_retry_/)
      boardSees(bin, fake.tasks)
      const again = await cardWhen(worker, 'spec:agent-a-build-it', 'Build it to lose its mark after Retry', (card) => !card?.attention)
      assert.equal(again?.state, 'working')
      assert.equal(again?.attention ?? null, null)
      await assert.rejects(() => worker.request('task.retry', { key: 'spec:agent-a-build-it' }), /has no stopped worker to start again/)
      await assert.rejects(() => worker.request('task.retry', { key: 'spec:agent-a-deploy-it' }), /has no stopped worker to start again/)

      // The person chooses Stop and retry for the silent one: only now is it stopped, then started again.
      const stopRetry = (await worker.request('task.retry', { key: 'spec:agent-a-fix-it' })) as { message: string }
      assert.equal(stopRetry.message, 'Agent A was stopped and started again on "Fix it" (Orca task task_4).')
      assert.deepEqual(fake.stops, ['ctx_task_1', 'ctx_task_4'])
      const fixRetry = fake.starts[fake.starts.length - 1]
      assert.equal(argOf(fixRetry, '--task'), 'task_4')
      assert.equal(argOf(fixRetry, '--retry-of'), 'ctx_task_4')
      boardSees(bin, fake.tasks)
      const fixed = await cardWhen(worker, 'spec:agent-a-fix-it', 'Fix it to lose its mark after Stop and retry', (card) => !card?.attention)
      assert.equal(fixed?.attention ?? null, null)
    },
    {
      timing: { deadCheckMs: 1000 },
      runs: [boardRun('task_1', 'spec:agent-a-build-it'), boardRun('task_2', 'spec:agent-a-deploy-it'), boardRun('task_3', 'spec:agent-a-write-docs'), boardRun('task_4', 'spec:agent-a-fix-it')]
    }
  ))

test('a stop Orca cannot confirm (stop_unknown, a gone terminal) is settled with worker-abandon, so Worker stopped and Stop and retry start the worker again; when the abandon fails too, the board says so once and offers nothing', () =>
  withBoard(
    { 'agent-a-build-it.md': BUILD, 'agent-a-deploy-it.md': DEPLOY, 'agent-a-fix-it.md': FIX },
    async ({ dir, bin, fake, worker }) => {
      // Build it: exited, its terminal gone. Fix it: not answering (a stale handle Orca cannot verify). Deploy it:
      // exited, and Orca cannot abandon it either. Every worker-stop answers stop_unknown, as Orca does then.
      fake.tasks.push(
        { id: 'task_1', spec: BUILD, status: 'dispatched', task_title: 'Agent A: Build it', created_at: '2026-11-09 08:00:00' },
        { id: 'task_2', spec: DEPLOY, status: 'dispatched', task_title: 'Agent A: Deploy it', created_at: '2026-11-09 08:00:00' },
        { id: 'task_4', spec: FIX, status: 'dispatched', task_title: 'Agent A: Fix it', created_at: '2026-11-09 08:00:00' }
      )
      fake.shows = {
        ctx_task_1: { runId: 'run_board', taskId: 'task_1', terminal: 'term_gone', liveness: 'exited', state: 'ready' },
        ctx_task_2: { runId: 'run_board', taskId: 'task_2', terminal: 'term_gone_2', liveness: 'exited', state: 'ready' },
        ctx_task_4: { runId: 'run_board', taskId: 'task_4', terminal: 'term_stale', liveness: 'unverifiable', state: 'ready' }
      }
      fake.terminalErrors = { term_gone: 'terminal_handle_stale', term_gone_2: 'terminal_handle_stale', term_stale: 'terminal_handle_stale' }
      fake.stopFailures = { ctx_task_1: 'stop_unknown', ctx_task_2: 'stop_unknown', ctx_task_4: 'stop_unknown' }
      fake.abandonFailures = ['ctx_task_2']
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })

      assert.equal(await waitFor(() => notices(worker).find((message) => message.startsWith('Worker stopped:'))), 'Worker stopped: Agent A left no report on "Build it". Retry in its details starts Agent A again.')
      assert.equal(await waitFor(() => notices(worker).find((message) => message.includes('"Deploy it"'))), 'The worker of "Deploy it" has exited without a report, but the board could not stop it: The recorded worker process is missing; no terminal was closed.')
      assert.equal(await waitFor(() => notices(worker).find((message) => message.startsWith('Worker not answering:'))), 'Worker not answering: Agent A on "Fix it". Its details have Stop and retry.')
      assert.deepEqual(fake.stops, [], 'every worker-stop answered stop_unknown')
      assert.deepEqual(fake.abandons, ['ctx_task_1'], 'only a proven exit is abandoned by itself')
      assert.equal(fake.shows.ctx_task_4.state, 'ready', 'the silent worker is not stopped')

      boardSees(bin, fake.tasks)
      const stoppedBuild = await cardWhen(worker, 'spec:agent-a-build-it', 'Build it to show the stopped worker', (card) => card?.attention?.kind === 'stopped')
      assert.equal(stoppedBuild?.attention?.kind, 'stopped')
      assert.equal((await cardIn(worker, 'spec:agent-a-deploy-it'))?.attention ?? null, null, 'not stopped, so no Retry')
      await sleep(2500)
      assert.equal(notices(worker).filter((message) => message.includes('"Deploy it"')).length, 1)
      await assert.rejects(() => worker.request('task.retry', { key: 'spec:agent-a-deploy-it' }), /has no stopped worker to start again/)

      // Retry: Orca accepts it, since the worker is abandoned and its task blocked.
      const reply = (await worker.request('task.retry', { key: 'spec:agent-a-build-it' })) as { message: string }
      assert.equal(reply.message, 'Agent A started again on "Build it" (Orca task task_1).')
      assert.equal(argOf(fake.starts[fake.starts.length - 1], '--retry-of'), 'ctx_task_1')
      const retried = (await readRuns(dir)).pop()
      assert.deepEqual([retried?.taskId, retried?.model, retried?.effort], ['task_1', 'claude-opus-5-5', 'high'], 'a retry records what it ran with')

      // Stop and retry on the silent one: its stop answers stop_unknown too, the board abandons it, and it starts.
      const stopRetry = (await worker.request('task.retry', { key: 'spec:agent-a-fix-it' })) as { message: string }
      assert.equal(stopRetry.message, 'Agent A was stopped and started again on "Fix it" (Orca task task_4).')
      assert.deepEqual(fake.abandons, ['ctx_task_1', 'ctx_task_4'])
      assert.equal(argOf(fake.starts[fake.starts.length - 1], '--retry-of'), 'ctx_task_4')
      boardSees(bin, fake.tasks)
      const fixed = await cardWhen(worker, 'spec:agent-a-fix-it', 'Fix it to lose its mark after Stop and retry', (card) => !card?.attention)
      assert.equal(fixed?.attention ?? null, null)
    },
    {
      timing: { deadCheckMs: 1000 },
      agents: [{ id: 'agent-a', name: 'Agent A', role: 'Senior Software Engineer', agent: 'claude', model: 'claude-opus-5-5', effort: 'high', active: true }],
      runs: [boardRun('task_1', 'spec:agent-a-build-it'), boardRun('task_2', 'spec:agent-a-deploy-it'), boardRun('task_4', 'spec:agent-a-fix-it')]
    }
  ))

test("a check of the board's workers that judged a dispatch before a Retry or a Stop and retry leaves the worker started again unmarked and not stopped", () =>
  withBoard(
    { 'agent-a-build-it.md': BUILD, 'agent-a-fix-it.md': FIX },
    async ({ dir, bin, fake, worker, host }) => {
      // Build it: exited, so the board stops it, and Retry starts it again. Fix it: a stale handle Orca cannot verify,
      // so it is marked "not answering", and Stop and retry starts it again.
      fake.tasks.push(
        { id: 'task_1', spec: BUILD, status: 'dispatched', task_title: 'Agent A: Build it', created_at: '2026-11-09 08:00:00' },
        { id: 'task_4', spec: FIX, status: 'dispatched', task_title: 'Agent A: Fix it', created_at: '2026-11-09 08:00:00' }
      )
      const exited = { runId: 'run_board', taskId: 'task_1', terminal: 'term_gone', liveness: 'exited', state: 'ready' }
      const unverifiable = { runId: 'run_board', taskId: 'task_4', terminal: 'term_stale', liveness: 'unverifiable', state: 'ready' }
      /** How often the board asked Orca about each dispatch (worker-show reads the entry). */
      const asked: Record<string, number> = {}
      fake.shows = new Proxy<FakeOrca['shows']>(
        { ctx_task_1: exited, ctx_task_4: unverifiable },
        {
          get: (shows, key) => {
            if (typeof key === 'string') asked[key] = (asked[key] ?? 0) + 1
            return Reflect.get(shows, key)
          }
        }
      )
      fake.terminalErrors = { term_gone: 'terminal_handle_stale', term_stale: 'terminal_handle_stale' }
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await waitFor(() => notices(worker).find((message) => message.startsWith('Worker stopped:')))
      await waitFor(() => notices(worker).find((message) => message.startsWith('Worker not answering:')))
      assert.deepEqual(fake.stops, ['ctx_task_1'])
      // The check that said both may still be saving what it told, and a save held below would stop every later check.
      // An answer about Fix it, which every check asks about, comes from a check that starts after that one ended.
      const firstCheck = asked.ctx_task_4
      await waitFor(() => (asked.ctx_task_4 > firstCheck ? true : undefined))

      // The board's saves wait while `held` is set, as on a slow disk (the test reads no storage).
      let held: Promise<void> | null = null
      // Answers about Build it's old dispatch the board had taken when the Retry dropped its card's mark. Counted as
      // the held write arrives: a poll could see the write only after a check answered, and that check then waits for
      // the card's lock, so no second answer would come to wait for.
      let marksReads = -1
      host.respond('storage.set', async (params: unknown) => {
        if (held) {
          const key = String((params as { key?: unknown }).key)
          if (key === 'attention' && marksReads < 0) marksReads = asked.ctx_task_1
          await held
        }
        return { ok: true }
      })
      const release = deferred()
      const start = deferred()
      try {
        // Retry on Build it, held between dropping the card's mark and recording the new dispatch: the board's marks no
        // longer hold the card, and its latest dispatch is still the old one. A check that starts then judges the old
        // dispatch exited and waits for the card's lock, which the Retry holds.
        held = release.promise
        const retry = worker.request('task.retry', { key: 'spec:agent-a-build-it' }) as Promise<{ message: string }>
        let failed: unknown
        retry.catch((error: unknown) => {
          failed = error
        })
        await waitFor(() => {
          if (failed) throw failed
          return marksReads >= 0 ? true : undefined
        })
        // The Retry's call to Orca has ended before the board drops the card's mark, so every answer it took about the
        // old dispatch is in the count, however often it read one. A check skips a stopped worker, so while the mark
        // held, none asked about it: the next answer is the check that judged it and waits for the card's lock.
        const judgedReads = marksReads
        await waitFor(() => (asked.ctx_task_1 >= judgedReads + 1 ? true : undefined))
        release.resolve()
        held = null
        assert.equal((await retry).message, 'Agent A started again on "Build it" (Orca task task_1).')
        // Two more answers about Fix it, which every check asks about, mean a check that started after the one that
        // waited for the lock: that one is over, whatever it did.
        const fixAnswers = asked.ctx_task_4
        await waitFor(() => (asked.ctx_task_4 >= fixAnswers + 2 ? true : undefined))
        assert.deepEqual(fake.stops, ['ctx_task_1'], 'the worker started again is not stopped')
        boardSees(bin, fake.tasks)
        const again = await cardIn(worker, 'spec:agent-a-build-it')
        assert.equal(again?.state, 'working')
        assert.equal(again?.attention ?? null, null)

        // Stop and retry on Fix it, held in Orca's start of the worker: the card is locked and its old dispatch stopped.
        // Orca shows that dispatch alive for a moment, so the board drops the "not answering" mark, then cannot verify it
        // again: the next check finds no mark, judges the old dispatch not answering and waits for the card's lock.
        const startsBefore = fake.starts.length
        fake.holds['orchestration worker-start'] = start.promise
        const stopRetry = worker.request('task.retry', { key: 'spec:agent-a-fix-it' }) as Promise<{ message: string }>
        stopRetry.catch((error: unknown) => {
          failed = error
        })
        await waitFor(() => {
          if (failed) throw failed
          return fake.starts.length > startsBefore ? true : undefined
        })
        fake.shows.ctx_task_4 = { ...unverifiable, liveness: 'live' }
        await cardWhen(worker, 'spec:agent-a-fix-it', 'Fix it to lose its mark while Orca shows its worker live', (card) => !card?.attention)
        fake.shows.ctx_task_4 = unverifiable
        // The check that dropped the mark does not ask about Fix it again, so the next answer is a check that starts with
        // no mark to read: it finds the old dispatch not answering and waits for the card's lock.
        const notAnsweringBefore = asked.ctx_task_4
        await waitFor(() => (asked.ctx_task_4 > notAnsweringBefore ? true : undefined))
        start.resolve()
        assert.equal((await stopRetry).message, 'Agent A was stopped and started again on "Fix it" (Orca task task_4).')
        // As above, with the new dispatch of Build it, which every check asks about now.
        const buildDispatch = (await readRuns(dir)).filter((run) => run.taskId === 'task_1').pop()?.dispatchId ?? ''
        const buildAnswers = asked[buildDispatch] ?? 0
        await waitFor(() => ((asked[buildDispatch] ?? 0) >= buildAnswers + 2 ? true : undefined))
        assert.deepEqual(fake.stops, ['ctx_task_1', 'ctx_task_4'], 'only the Stop and retry stopped a dispatch of Fix it')
        boardSees(bin, fake.tasks)
        assert.equal((await cardIn(worker, 'spec:agent-a-fix-it'))?.attention ?? null, null)
      } finally {
        release.resolve()
        start.resolve()
      }
    },
    {
      timing: { deadCheckMs: 200 },
      runs: [boardRun('task_1', 'spec:agent-a-build-it'), boardRun('task_4', 'spec:agent-a-fix-it')]
    }
  ))

test('a batch Orca handed a check the board killed is not lost: the next check asks for that request again, also after a deactivate', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ bin, fake, worker, host }) => {
      const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await shipItCard(worker)
      const modeFile = join(bin, 'wait-mode.txt')
      /** The next check takes the mail and hangs; resolves with its position and request once it runs. */
      const hangNext = async () => {
        writeFileSync(modeFile, 'hang-once')
        await waitFor(() => (existsSync(modeFile) ? undefined : true))
        const calls = waitCalls(bin)
        const index = calls.length - 1
        return { index, requestId: argOf(calls[index], '--retry-request') }
      }

      // No keepalive after it took the mail: the board kills it, and the next check replays its request.
      const hung = await hangNext()
      sendMail(bin, { type: 'question', body: 'Which port?', payload: { taskId: 'task_1' } })
      assert.equal(await waitFor(() => notices(worker).find((message) => message.startsWith('Agent A asked:'))), 'Agent A asked: Which port?')
      assert.ok(worker.logs.some((line) => line.includes('no keepalive for 1 s')), 'the hung check was killed')
      assert.equal(argOf(waitCalls(bin)[hung.index + 1], '--retry-request'), hung.requestId)
      assert.equal(fake.replies.length, 1)
      // A replay can itself be killed under load. Keep checking until a fresh request starts.
      const replayedRequests = await waitFor(() => {
        const requests = waitCalls(bin).slice(hung.index + 1).map((args) => argOf(args, '--retry-request'))
        const next = requests.findIndex((requestId) => requestId !== hung.requestId)
        return next < 0 ? undefined : requests.slice(0, next)
      }, WAIT_MS, 'a check to ask for a new request after replaying the killed check')
      assert.ok(replayedRequests.every((requestId) => requestId === hung.requestId))

      // Deactivate kills a check that just took the mail; the next activation replays it.
      const taken = await hangNext()
      sendMail(bin, { type: 'question', body: 'Is main the base branch?', payload: { taskId: 'task_1' } })
      await waitFor(() => (existsSync(join(bin, 'requests', `${taken.requestId}.json`)) ? true : undefined))
      await worker.deactivate()
      assert.deepEqual(host.data().storage.watchKilledCheck, { requestId: taken.requestId, home: { runId: 'run_board', terminal: 'term_board' } })
      assert.ok(!notices(worker).some((message) => message.includes('base branch')))
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        assert.equal(await waitFor(() => notices(reloaded).find((message) => message.includes('base branch'))), 'Agent A asked: Is main the base branch?')
        assert.equal(argOf(waitCalls(bin)[taken.index + 1], '--retry-request'), taken.requestId)
        assert.equal(fake.replies.length, 2)
        // A slow check started after the replay can briefly occupy the same storage slot.
        await waitFor(() => (host.data().storage.watchKilledCheck == null ? true : undefined), WAIT_MS, 'the stored killed check to clear after reactivation')
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    { timing: { waitMs: 300, keepaliveMs: 1000, backoffMs: 100, maxBackoffMs: 200 } }
  ))

for (const replay of [false, true]) {
  test(`a ${replay ? 'replay' : 'new check'} that answers after deactivate is replayed once by the next activation`, () => {
    const home = { runId: 'run_board', terminal: 'term_board' }
    const previous = { requestId: 'previous-check', home }
    const stdout = new PassThrough()
    // A kill can return before the check closes. Keep the answer and close under the test's control.
    const child = Object.assign(new ChildProcess(), { stdout, kill: () => true })
    let firstCheck: string[] | undefined
    return withBoard(
      { 'agent-a-ship-it.md': SHIPPED },
      async ({ bin, fake, worker, host }) => {
        let requestId: string
        try {
          const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
          fake.tasks.push(round1)
          boardSees(bin, [round1])
          await shipItCard(worker)
          requestId = argOf(await waitFor(() => firstCheck), '--retry-request')
          if (replay) assert.equal(requestId, previous.requestId)
          await worker.deactivate()
          assert.deepEqual(host.data().storage.watchKilledCheck, { requestId, home })

          const message = { id: 'late-message', from: 'term_worker', to: 'run:run_board', handled: false, type: 'question', body: 'Which port?', payload: { taskId: 'task_1' } }
          const answer = JSON.stringify({ ok: true, result: { messages: [message] } })
          // Orca records the batch under its request before the old check hands over the answer.
          mkdirSync(join(bin, 'requests'))
          writeFileSync(join(bin, 'requests', `${requestId}.json`), answer)
          const ended = once(stdout, 'end')
          stdout.end(answer)
          await ended
        } finally {
          child.emit('close', 0)
        }

        // Let any storage write from the close handler reach the host before reloading.
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.deepEqual(host.data().storage.watchKilledCheck, { requestId, home }, 'the stopped check stays stored after its late answer closes')
        const reloaded = await mountCheckedWorker(workerModule, { host })
        try {
          const notice = 'Agent A asked: Which port?'
          await waitFor(() => notices(reloaded).find((message) => message === notice), 10_000, 'the reloaded worker to show the late question')
          await waitFor(() => waitCalls(bin)[1])
          assert.equal(argOf(waitCalls(bin)[0], '--retry-request'), requestId)
          assert.equal(waitCalls(bin).filter((args) => argOf(args, '--retry-request') === requestId).length, 1)
          assert.deepEqual(notices(worker), [])
          assert.deepEqual(notices(reloaded).filter((message) => message === notice), [notice])
          assert.deepEqual(fake.replies.map((args) => argOf(args, '--id')), ['late-message'])
          assert.equal(host.data().storage.watchKilledCheck ?? null, null)
        } finally {
          await reloaded.request('board.load', { force: true }).catch(() => undefined)
          await reloaded.deactivate()
        }
      },
      {
        storage: replay ? { watchKilledCheck: previous } : undefined,
        waitChild: (args) => {
          if (firstCheck) return undefined
          firstCheck = args
          return child
        }
      }
    )
  })
}

/** The person closes a terminal's tab: Orca keeps its record as closed, and a check bound to it still gets keepalives. */
function closeTab(fake: FakeOrca, handle: string): void {
  for (const row of fake.terminals) if (row.handle === handle) Object.assign(row, { connected: false, orphaned: true, exitCause: 'operator_close' })
}

const checksOn = (bin: string, terminal: string) => waitCalls(bin).filter((args) => argOf(args, '--terminal') === terminal)
const reopenLogs = (worker: MountedWorker) => worker.logs.filter((line) => line.startsWith("The board's terminal") && line.includes('is closed or gone'))
const callCount = (fake: FakeOrca, command: string) => fake.calls.filter((call) => call === command).length

test("the board's terminal tab closed while a check waits: within the probe interval the check moves to a new tab, asks its request again, and nothing shows as an error", () =>
  withBoard(
    {},
    async ({ dir, bin, fake, worker }) => {
      const first = await waitFor(() => waitCalls(bin)[0])
      assert.equal(argOf(first, '--terminal'), 'term_board')
      await watchState(worker, 'watching')
      // An open terminal is asked about and kept: the check goes on waiting.
      await waitFor(() => (callCount(fake, 'terminal show') >= 3 ? true : undefined))
      assert.equal(waitCalls(bin).length, 1)
      assert.equal(callCount(fake, 'terminal create'), 0)

      const lists = callCount(fake, 'terminal list')
      closeTab(fake, 'term_board')
      const closedAt = Date.now()
      const moved = await waitFor(() => waitCalls(bin).find((args) => argOf(args, '--terminal') !== 'term_board'))
      assert.equal(callCount(fake, 'terminal list') - lists, 1, 'the home was set up once (each setup lists the terminals once)')
      // The probe interval (1 s) and room for a loaded machine to start the next process.
      assert.ok(Date.now() - closedAt < 6000, `moved ${Date.now() - closedAt} ms after the close`)
      assert.equal(argOf(moved, '--terminal'), 'term_created_2')
      assert.equal(argOf(moved, '--retry-request'), argOf(first, '--retry-request'), "the killed check's request is asked again")
      assert.equal(checksOn(bin, 'term_board').length, 1)
      await waitFor(() => (waitPids(bin).length && !alive(waitPids(bin)[0]) ? true : undefined))
      // The board's home was set up once: one new tab, the Run moved there, and saved.
      assert.equal(callCount(fake, 'terminal create'), 1)
      assert.equal(callCount(fake, 'orchestration run-use'), 1)
      assert.deepEqual(fake.runs, [{ id: 'run_board', coordinator_handle: 'term_created_2' }])
      assert.deepEqual(await readBoardHome(dir), { terminal: 'term_created_2', runId: 'run_board' })
      const status = await watchState(worker, 'watching')
      assert.equal(status.lastError, null)
      assert.ok(status.lastReopenAt && status.lastReopenAt >= closedAt, 'Worker messages shows the reopen')
      assert.deepEqual(reopenLogs(worker), ["The board's terminal term_board is closed or gone, so the board's Run moved to terminal term_created_2."])
      assert.ok(!worker.logs.some((line) => line.includes('not watched')), 'no failure logged')

      // The new tab is open: it stays, and its check goes on waiting.
      const shows = callCount(fake, 'terminal show')
      await waitFor(() => (callCount(fake, 'terminal show') >= shows + 3 ? true : undefined))
      assert.equal(callCount(fake, 'terminal create'), 1)
      assert.equal(waitCalls(bin).length, 2)

      // Closed again: one more reopen, one more log line.
      closeTab(fake, 'term_created_2')
      await waitFor(() => waitCalls(bin).find((args) => argOf(args, '--terminal') === 'term_created_3'))
      assert.equal(callCount(fake, 'terminal create'), 2)
      assert.equal(reopenLogs(worker).length, 2)
      assert.equal((await watchState(worker, 'watching')).lastError, null)
    },
    { timing: { waitMs: 600_000, keepaliveMs: 5_000, probeMs: 1000 } }
  ))

test('after a check that ends with no mail, a closed tab is found before the next check starts, which goes to a new tab', () =>
  withBoard(
    {},
    async ({ bin, fake, worker }) => {
      await waitFor(() => (waitCalls(bin).length >= 2 ? true : undefined))
      closeTab(fake, 'term_board')
      const before = waitCalls(bin).length
      const moved = await waitFor(() => waitCalls(bin).find((args) => argOf(args, '--terminal') === 'term_created_2'))
      const at = waitCalls(bin).findIndex((args) => JSON.stringify(args) === JSON.stringify(moved))
      // Only a check that had started, or passed its probe, when the tab closed still went to it.
      assert.ok(at - before <= 1, `${at - before} checks went to the closed tab`)
      assert.ok(waitCalls(bin).slice(at + 1).every((args) => argOf(args, '--terminal') === 'term_created_2'))
      // No check was killed (the probe while a check waits is off here): the new tab gets a request of its own.
      assert.ok(!waitCalls(bin).slice(0, at).some((args) => argOf(args, '--retry-request') === argOf(moved, '--retry-request')))
      assert.equal(callCount(fake, 'terminal create'), 1)
      assert.equal(reopenLogs(worker).length, 1)
      assert.equal((await watchState(worker, 'watching')).lastError, null)
    },
    { timing: { waitMs: 300, keepaliveMs: 5_000, probeMs: 600_000 } }
  ))

test('an open tab is never replaced, and a terminal show that fails replaces nothing', () =>
  withBoard(
    {},
    async ({ bin, fake, worker }) => {
      await waitFor(() => (callCount(fake, 'terminal show') >= 4 ? true : undefined))
      // Orca cannot be asked (busy or restarting): that proves nothing, so the tab is kept.
      fake.terminalErrors.term_board = 'runtime_unavailable'
      // The count is of checks, and each check is a process of its own: on a loaded machine one starts after several
      // probes pass, so wait for the checks themselves, only the ones made after the first show failed.
      const shows = callCount(fake, 'terminal show')
      await waitFor(() => (callCount(fake, 'terminal show') > shows ? true : undefined))
      const checks = waitCalls(bin).length
      await waitFor(() => (waitCalls(bin).length >= checks + 3 ? true : undefined), WAIT_MS, 'three checks made after a terminal show failed')
      assert.ok(waitCalls(bin).length >= checks + 3)
      assert.ok(waitCalls(bin).every((args) => argOf(args, '--terminal') === 'term_board'))
      assert.equal(callCount(fake, 'terminal create'), 0)
      assert.equal(callCount(fake, 'orchestration run-use'), 0)
      assert.deepEqual(reopenLogs(worker), [])
      const status = await watchState(worker, 'watching')
      assert.equal(status.lastReopenAt, null)
      assert.equal(status.lastError, null)
    },
    { timing: { waitMs: 300, keepaliveMs: 5_000, probeMs: 200 } }
  ))

test('a terminal Orca shows with an exit cause but lists as live is kept for that answer; shown open the keep is forgotten, and when it disconnects, the Run moves', () =>
  withBoard(
    {},
    async ({ bin, fake, worker }) => {
      await waitFor(() => waitCalls(bin)[0])
      await watchState(worker, 'watching')
      const lists = callCount(fake, 'terminal list')
      for (const row of fake.terminals) if (row.handle === 'term_board') row.exitCause = 'process_exit'
      const kept = "Orca shows the board's terminal term_board as closed (exit cause process_exit) but lists it as live, so the board keeps it."
      await waitFor(() => (worker.logs.includes(kept) ? true : undefined))
      // The same answer again keeps it: no setup every probe interval, no new tab, no move.
      const shows = callCount(fake, 'terminal show')
      await waitFor(() => (callCount(fake, 'terminal show') >= shows + 3 ? true : undefined))
      assert.equal(callCount(fake, 'terminal list') - lists, 1)
      assert.equal(worker.logs.filter((line) => line === kept).length, 1)
      assert.equal(callCount(fake, 'terminal create'), 0)
      assert.ok(waitCalls(bin).every((args) => argOf(args, '--terminal') === 'term_board'))
      assert.deepEqual(reopenLogs(worker), [])
      assert.equal((await watchState(worker, 'watching')).lastReopenAt, null)

      // Shown open again, the keep is forgotten: the same exit cause later sets the home up again.
      delete fake.terminals.find((row) => row.handle === 'term_board')?.exitCause
      const open = callCount(fake, 'terminal show')
      await waitFor(() => (callCount(fake, 'terminal show') >= open + 2 ? true : undefined))
      for (const row of fake.terminals) if (row.handle === 'term_board') row.exitCause = 'process_exit'
      await waitFor(() => (worker.logs.filter((line) => line === kept).length === 2 ? true : undefined))
      assert.equal(callCount(fake, 'terminal list') - lists, 2)

      // Then it really closes: another answer, and the Run moves.
      closeTab(fake, 'term_board')
      await waitFor(() => waitCalls(bin).find((args) => argOf(args, '--terminal') === 'term_created_2'))
      assert.equal(reopenLogs(worker).length, 1)
    },
    { timing: { waitMs: 600_000, keepaliveMs: 5_000, probeMs: 300 } }
  ))

test('a deactivate while the watch sets up a new tab keeps the killed check, so the next activation replays it', () =>
  withBoard(
    {},
    async ({ bin, fake, worker, host }) => {
      const first = await waitFor(() => waitCalls(bin)[0])
      await watchState(worker, 'watching')
      let release = () => undefined as void
      fake.holds['terminal list'] = new Promise<void>((resolve) => (release = resolve))
      const lists = callCount(fake, 'terminal list')
      closeTab(fake, 'term_board')
      // The check was killed and the home setup waits inside `terminal list`.
      await waitFor(() => (callCount(fake, 'terminal list') > lists ? true : undefined))
      const killed = { requestId: argOf(first, '--retry-request'), home: { runId: 'run_board', terminal: 'term_board' } }
      assert.deepEqual(host.data().storage.watchKilledCheck, killed)
      const stopping = worker.deactivate()
      release()
      await stopping
      await sleep(500)
      assert.deepEqual(host.data().storage.watchKilledCheck, killed, 'still kept for the next activation')
      assert.equal(waitCalls(bin).length, 1, 'no check after the deactivate')
      assert.deepEqual(reopenLogs(worker), [])
    },
    { timing: { waitMs: 600_000, keepaliveMs: 5_000, probeMs: 300 } }
  ))

const PLAIN = `${HEAD}# Task: Plain\n\n**Priority:** P2\n\nDo it.\n`
const CODEX = { id: 'cody', name: 'Cody', role: 'Engineer', agent: 'codex', active: true }
const DEWI = { id: 'dewi', name: 'Dewi', role: 'Designer', agent: 'claude', active: false }
const rulesOf = (text: string) => text.split('## Consults and commits').length - 1

test("with consults inside the session, a work spec's first start gets the consult paragraph by its worker's CLI and the commit paragraph once, also after a second round", () =>
  withBoard(
    { 'agent-a-plain.md': PLAIN, 'cody-plain.md': PLAIN.replace('# Task: Plain', '# Task: Plain two') },
    async ({ dir, bin, fake, worker }) => {
      await worker.request('board.load', { force: true })
      await worker.request('task.move', { key: 'spec:agent-a-plain', to: 'In Progress' })
      await worker.request('task.move', { key: 'spec:cody-plain', to: 'In Progress' })
      const agentA = readFileSync(join(dir, 'tasks', 'agent-a-plain.md'), 'utf8')
      const cody = readFileSync(join(dir, 'tasks', 'cody-plain.md'), 'utf8')
      // Claude Code: a subagent with the teammate's prompt file, never the worker itself, nor an inactive agent.
      assert.match(agentA, /start a subagent whose instructions are that teammate's prompt file/)
      assert.ok(agentA.includes(join(dir, 'agents', 'agent-b.md')) && agentA.includes(join(dir, 'agents', 'cody.md')))
      assert.ok(!agentA.includes(join(dir, 'agents', 'agent-a.md')) && !agentA.includes(join(dir, 'agents', 'dewi.md')))
      assert.match(agentA, /\*\*Consults\*\* heading/)
      // Any other CLI: through the board.
      assert.match(cody, /orca orchestration ask --question "consult: <text>"/)
      assert.ok(!cody.includes('subagent'))
      for (const text of [agentA, cody]) {
        assert.match(text, /When the spec leaves a design decision open, consult before you decide it/)
        assert.equal(rulesOf(text), 1)
        assert.equal(text.split(LONG_CHECKS_RULE).length - 1, 1, 'the work spec carries the shared rule once')
        assert.equal(text.split(REPORT_FILE_RULE).length - 1, 1, 'the work spec carries the report-file rule once')
        assert.equal(text.split(STOP_PROCESSES_RULE).length - 1, 1, 'the work spec carries the rule on stopping processes once')
        assert.match(text, /Keep this task as one commit on your branch\./)
        assert.match(text, /`git commit --amend`/)
        assert.match(text, /reads the work in progress in this worktree as it is: `git status`, `git diff`, and the new files/)
        assert.match(text, /Nobody commits for a consult\./)
      }
      assert.equal(readFileSync(fake.made[0][fake.made[0].indexOf('--spec-file') + 1], 'utf8'), agentA, "Orca's copy has the paragraphs")

      // Round 2 finds the paragraphs where they were: nothing above ## Review changes.
      const round1: OrcaTaskRow = { id: 'task_1', spec: agentA, status: 'completed', task_title: 'Agent A: Plain', created_at: '2026-11-09 08:00:00' }
      fake.tasks.splice(0, fake.tasks.length, round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      await worker.request('task.move', { key: 'spec:agent-a-plain', to: 'In Progress', note: 'Fix it.' })
      const reworked = readFileSync(join(dir, 'tasks', 'agent-a-plain.md'), 'utf8')
      assert.equal(rulesOf(reworked), 1, 'the commit paragraph is there once after round 2')
      assert.equal(reworked.slice(0, reworked.indexOf('\n\n## Review')), agentA.trimEnd())
    },
    { agents: [AGENT_B, CODEX, DEWI], board: { consults: 'in-session' } }
  ))

test('a spec started before the board wrote the commit paragraph gets it at its next round, after the brief and above its review', () =>
  withBoard(
    { 'agent-a-plain.md': PLAIN },
    async ({ dir, bin, fake, worker }) => {
      const file = join(dir, 'tasks', 'agent-a-plain.md')
      const round1: OrcaTaskRow = { id: 'task_1', spec: PLAIN, status: 'completed', task_title: 'Agent A: Plain', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      assert.equal(rulesOf(readFileSync(file, 'utf8')), 0)
      await worker.request('task.move', { key: 'spec:agent-a-plain', to: 'In Progress', note: 'Fix it.' })
      const reworked = readFileSync(file, 'utf8')
      assert.equal(rulesOf(reworked), 1)
      assert.match(reworked, /Keep this task as one commit on your branch\./)
      assert.ok(reworked.startsWith(PLAIN.trimEnd()), 'after the brief')
      assert.ok(reworked.indexOf('## Consults and commits') < reworked.indexOf('## Review'), 'above the review')
    },
    { agents: [AGENT_B] }
  ))

test('a started spec with no check rule keeps its rules at rework and gets the current rule as a dispatch note', () => {
  const original = `${PLAIN.trimEnd()}\n\n## Consults and commits\n\nKeep this task as one commit on your branch.\n`
  return withBoard(
    { 'agent-a-plain.md': original },
    async ({ dir, bin, fake, worker }) => {
      const file = join(dir, 'tasks', 'agent-a-plain.md')
      const round1: OrcaTaskRow = { id: 'task_1', spec: original, status: 'completed', task_title: 'Agent A: Plain', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      await worker.request('task.move', { key: 'spec:agent-a-plain', to: 'In Progress', note: 'Fix it.' })
      const reworked = readFileSync(file, 'utf8')
      assert.equal(reworked.slice(0, reworked.indexOf('\n\n## Review')), original.trimEnd(), 'nothing above the review changed')
      const started = fake.tasks[fake.tasks.length - 1]
      const note = fake.sent.find((args) => args[args.indexOf('--to') + 1] === `dispatch:ctx_${started.id}`)
      assert.ok(note, 'the rework gets a dispatch note')
      assert.equal(note[note.indexOf('--subject') + 1], 'Checks and reporting')
      assert.equal(note[note.indexOf('--body') + 1], LONG_CHECKS_RULE)
    },
    { agents: [AGENT_B] }
  )
})

test('a started spec with earlier check wording keeps its rules at rework and gets the current rule as a dispatch note', () => {
  const older = [
    PLAIN.trimEnd(),
    '\n## Consults and commits\n',
    'Keep this task as one commit on your branch.\n',
    'Run long checks (tests, builds, type checks) in the foreground, or wait until they finish: never end your turn while one runs in the background. ' +
      'Do not end your turn before you send worker_done; a turn that ends without it leaves the task paused until someone looks. ' +
      'The one exception: right after you ask a question or a consult through the board (`orca orchestration ask`), end your turn, because that is how the answer arrives.',
    ''
  ].join('\n')
  return withBoard(
    { 'agent-a-plain.md': older },
    async ({ dir, bin, fake, worker }) => {
      const file = join(dir, 'tasks', 'agent-a-plain.md')
      const round1: OrcaTaskRow = { id: 'task_1', spec: older, status: 'completed', task_title: 'Agent A: Plain', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      await worker.request('task.move', { key: 'spec:agent-a-plain', to: 'In Progress', note: 'Fix it.' })
      const reworked = readFileSync(file, 'utf8')
      assert.equal(reworked.slice(0, reworked.indexOf('\n\n## Review')), older.trimEnd(), 'nothing above the review changed')
      assert.ok(!reworked.includes(LONG_CHECKS_RULE))
      const started = fake.tasks[fake.tasks.length - 1]
      const note = fake.sent.find((args) => args[args.indexOf('--to') + 1] === `dispatch:ctx_${started.id}`)
      assert.ok(note, 'the rework gets a dispatch note')
      assert.equal(note[note.indexOf('--subject') + 1], 'Checks and reporting')
      assert.equal(note[note.indexOf('--body') + 1], LONG_CHECKS_RULE)
    },
    { agents: [AGENT_B] }
  )
})

test('a started spec whose rules section predates the report-file rule keeps its text as it is at its next start', () => {
  const original = `${PLAIN.trimEnd()}\n\n## Consults and commits\n\n${LONG_CHECKS_RULE}\n\n${STOP_PROCESSES_RULE}\n`
  return withBoard(
    { 'agent-a-plain.md': original },
    async ({ dir, bin, fake, worker }) => {
      const file = join(dir, 'tasks', 'agent-a-plain.md')
      const round1: OrcaTaskRow = { id: 'task_1', spec: original, status: 'completed', task_title: 'Agent A: Plain', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await worker.request('board.load', { force: true })
      await worker.request('task.move', { key: 'spec:agent-a-plain', to: 'In Progress', note: 'Fix it.' })
      const reworked = readFileSync(file, 'utf8')
      assert.equal(reworked.slice(0, reworked.indexOf('\n\n## Review')), original.trimEnd(), 'nothing above the review changed')
      assert.ok(!reworked.includes(REPORT_FILE_RULE), 'the started spec keeps its text')
      const started = fake.tasks[fake.tasks.length - 1]
      assert.ok(!fake.sent.some((args) => args[args.indexOf('--to') + 1] === `dispatch:ctx_${started.id}`), 'no rule is sent to a started spec: it keeps its text as it is')
    },
    { agents: [AGENT_B] }
  )
})

test('a third round of a spec started before the board wrote the commit paragraph keeps the spec as it is and sends the paragraph as the dispatch note', () => {
  const round2 = `${SHIPPED.trimEnd()}\n\n## Review\nChanges requested — 2026-11-09 09:00 UTC (user via Orchestra Board). Fix it.\nRework — 2026-11-09 09:00 UTC (user via Orchestra Board). Agent A restarted with the changes above.\n`
  const review2 = reviewSpec(2)
  return withBoard(
    { 'agent-a-ship-it.md': round2, 'agent-b-review-ship-it-r2.md': review2 },
    async ({ dir, bin, fake, worker }) => {
      const file = join(dir, 'tasks', 'agent-a-ship-it.md')
      fake.tasks.push(
        shippedTask('task_1', '2026-11-09 08:00:00'),
        { id: 'task_2', spec: round2, status: 'completed', task_title: 'Ship it', created_at: '2026-11-09 09:00:00' },
        { id: 'task_r2', spec: review2, status: 'completed', task_title: 'Review — Ship it', created_at: '2026-11-09 09:30:00' }
      )
      boardSees(bin, fake.tasks)
      const before = await cardIn(worker, 'spec:agent-a-ship-it')
      assert.deepEqual([before?.taskId, before?.olderTaskIds, before?.reviewer?.key], ['task_2', ['task_1'], 'spec:agent-b-review-ship-it-r2'])

      await worker.request('task.move', { key: 'spec:agent-a-ship-it', to: 'In Progress', note: 'Fix it again.' })
      const reworked = readFileSync(file, 'utf8')
      assert.equal(rulesOf(reworked), 0, 'nothing is added above the review')
      assert.ok(reworked.startsWith(round2.trimEnd()), "round 2's copy is still the start of the file")
      const started = fake.tasks[fake.tasks.length - 1]
      assert.equal(started.spec, reworked, "Orca's copy of round 3 is the spec")
      const note = fake.sent.find((args) => args[args.indexOf('--to') + 1] === `dispatch:ctx_${started.id}`)
      assert.ok(note, 'round 3 gets a dispatch note')
      assert.equal(note[note.indexOf('--subject') + 1], 'Consults and commits')
      assert.match(note[note.indexOf('--body') + 1], /Keep this task as one commit on your branch\./)
      assert.match(note[note.indexOf('--body') + 1], /orca orchestration ask --question "consult: <text>"/)

      boardSees(bin, fake.tasks)
      const card = await cardIn(worker, 'spec:agent-a-ship-it')
      assert.deepEqual([card?.taskId, card?.olderTaskIds], [started.id, ['task_1', 'task_2']], 'the card keeps three rounds')
      assert.equal(card?.reviewer ?? null, null, "round 2's review does not attach to round 3")
    },
    { agents: [AGENT_B] }
  )
})

// Orca says the consultant exited, or its terminal is gone while Orca cannot say (the "not answering" case).
for (const [how, liveness] of [['exits', 'exited'], ['stops answering', 'unknown']] as const) test(`a consultant that ${how} without answering is stopped with no Retry, and its asker is told to go on without it`, () =>
  withBoard(
    {
      'agent-a-ship-it.md': SHIPPED,
      'agent-b-consult-ship-it-r1-1.md': '# Agent B\n\n---\n\n# Task: Consult — Ship it (Agent A, round 1, 1)\n\n**Priority:** P1\n**Consults:** tasks/agent-a-ship-it.md (1)\n\n## Question\nPort?\n'
    },
    async ({ dir, bin, fake, worker }) => {
      const consult = readFileSync(join(dir, 'tasks', 'agent-b-consult-ship-it-r1-1.md'), 'utf8')
      fake.tasks.push(
        { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' },
        { id: 'task_2', spec: consult, status: 'dispatched', task_title: 'Agent B: Consult', created_at: '2026-11-09 08:10:00' }
      )
      fake.shows = {
        ctx_task_1: { runId: 'run_board', taskId: 'task_1', terminal: 'term_live', liveness: 'alive', state: 'ready' },
        ctx_task_2: { runId: 'run_board', taskId: 'task_2', terminal: 'term_gone', liveness, state: 'ready' }
      }
      fake.terminalErrors = { term_gone: 'terminal_handle_stale' }
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const told = await waitFor(() => notices(worker).find((message) => message.startsWith('Consult stopped:')))
      assert.ok(!notices(worker).some((message) => message.startsWith('Worker not answering:')), 'no Stop and retry is offered')
      assert.equal(told, 'Consult stopped: Agent B left no answer on "Ship it", so the board stopped it and told the worker who asked to go on without it.')
      assert.ok(!notices(worker).some((message) => message.startsWith('Worker stopped:')), 'no Retry is offered')
      assert.deepEqual(fake.stops, ['ctx_task_2'])
      const reply = fake.replies.find((args) => argOf(args, '--id') === 'msg_question')
      assert.equal(argOf(reply as string[], '--body'), 'Agent B stopped without answering your consult. Go on without it.')
      boardSees(bin, fake.tasks)
      assert.equal((await cardIn(worker, 'spec:agent-b-consult-ship-it-r1-1'))?.attention ?? null, null)
      await assert.rejects(() => worker.request('task.retry', { key: 'spec:agent-b-consult-ship-it-r1-1' }), /has no stopped worker to start again/)
    },
    {
      agents: [AGENT_B],
      timing: { deadCheckMs: 1000 },
      runs: [
        boardRun('task_1', 'spec:agent-a-ship-it'),
        { ...boardRun('task_2', 'spec:agent-b-consult-ship-it-r1-1'), agent: 'agent-b', kind: 'consult', worktree: 'branch:orchestra/agent-a-ship-it', question: 'msg_question', asker: 'task_1' }
      ]
    }
  ))

test("by default a Claude Code worker's spec has the brokered paragraph with the when-to-consult line and no teammate list", () =>
  withBoard(
    { 'agent-a-plain.md': PLAIN },
    async ({ dir, worker }) => {
      await worker.request('board.load', { force: true })
      await worker.request('task.move', { key: 'spec:agent-a-plain', to: 'In Progress' })
      const text = readFileSync(join(dir, 'tasks', 'agent-a-plain.md'), 'utf8')
      assert.match(text, /When the spec leaves a design decision open, consult before you decide it, instead of leaving it for the reviewer\./)
      assert.match(text, /orca orchestration ask --question "consult: <text>"/)
      assert.ok(!text.includes('subagent'))
      assert.ok(!text.includes('Agent B') && !text.includes('The teammates you can consult'), 'the board picks the teammate')
      assert.equal(rulesOf(text), 1)
    },
    { agents: [AGENT_B] }
  ))

/** A consultant's report as Orca keeps it: the task is done, and the reader reads the report from its result. */
const answered = (task: OrcaTaskRow, subject: string, body = '') =>
  Object.assign(task, { status: 'completed', completed_at: '2026-11-09 09:00:00', result: JSON.stringify({ outcome: 'succeeded', subject, body, filesModified: [] }) })

test("a brokered consult starts the teammate the board picks, read-only in the asking task's worktree with the task's context, and answers with its report; never the asker or an inactive agent, and no limit", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      assert.equal((await shipItCard(worker))?.column, 'In Progress')
      // The board's own files (the team folder, its skill) are gitignored in a real checkout.
      const status = () => String(git(repo, 'status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).orca-team', ':(exclude).claude'))
      const tip = () => String(git(repo, 'rev-parse', 'HEAD')).trim()
      const branches = () => String(git(repo, 'branch', '--list'))
      const before = [status(), tip(), branches()]
      assert.equal(before[0], '?? src/api.ts\n')
      const replyTo = (id: string) => fake.replies.find((args) => argOf(args, '--id') === id)
      const question = (body: string) => sendMail(bin, { type: 'question', body, payload: { taskId: 'task_1', dispatchId: 'ctx_task_1' } })
      const consultSpec = (n: number) => readFileSync(join(dir, 'tasks', `agent-b-consult-ship-it-r1-${n}.md`), 'utf8')
      const taskOf = (n: number) => fake.tasks.find((task) => task.spec === consultSpec(n)) as OrcaTaskRow
      // The answer is matched to its consult by the run the board records, so a consult counts as started once it is.
      const started = async (n: number) => {
        const args = await waitFor(() => fake.made.find((entry) => specArg(entry) === `agent-b-consult-ship-it-r1-${n}.md`))
        await startRecorded(dir, taskOf(n).id)
        return args
      }
      const answer = async (n: number, subject: string, body = '') => {
        const task = answered(taskOf(n), subject, body)
        boardSees(bin, fake.tasks)
        sendMail(bin, { type: 'worker_done', subject, body, payload: { taskId: task.id, dispatchId: `ctx_${task.id}`, outcome: 'succeeded' } })
      }

      const first = question('consult: Should the API listen on 8080 or 3000? I lean to 8080: the gateway proxies it. Files: src/api.ts.\nsuggest: Agent B')
      const start = await started(1)
      assert.equal(argOf(start, '--worktree'), 'branch:orchestra/agent-a-ship-it', "the asking task's worktree")
      assert.ok(!fake.calls.includes('worktree create'), 'no worktree or branch of its own')
      const spec = consultSpec(1)
      assert.match(spec, /^\*\*Consults:\*\* tasks\/agent-a-ship-it\.md \(1\)$/m)
      assert.match(spec, /^\*\*Picked:\*\* suggested by the worker$/m, 'no Jev key: the suggestion')
      assert.match(spec, /## Question\nShould the API listen on 8080 or 3000\? I lean to 8080: the gateway proxies it\. Files: src\/api\.ts\.\nsuggest: Agent B\n/)
      assert.ok(spec.includes(`Read it in full: \`${join(dir, 'tasks', 'agent-a-ship-it.md')}\``), "the asking task's spec path")
      assert.match(spec, /### Earlier reports\n- None: this is the first round\./)
      assert.match(spec, /### The code\n/)
      assert.match(spec, /\*\*Read-only:\*\* do not edit files/)
      assert.match(spec, /Answer with the verdict first, in the review's words:/)
      assert.equal(replyTo(first), undefined, 'the asker waits for the answer')
      const run = await recordedRun(dir, (entry) => entry.kind === 'consult')
      assert.deepEqual([run.agent, run.question, run.asker], ['agent-b', first, 'task_1'])
      assert.deepEqual([status(), tip(), branches()], before, 'the consult leaves the branch and the worktree as they were')

      // The consultant reports: the asker gets the whole report as the answer, and History shows the pick and the verdict.
      const long = `The gateway already proxies 8080. ${'Because. '.repeat(1200)}`
      await answer(1, 'Approve: use 8080', long)
      const reply = argOf(await waitFor(() => replyTo(first)), '--body')
      assert.match(reply, /^Agent B answers your consult/)
      assert.match(reply, /\*\*Approve: use 8080\*\*/)
      assert.ok(reply.endsWith(long.trim()), 'the whole answer')
      const board = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(board.ok)
      assert.equal(board.snapshot.items.find((item) => item.key === 'spec:agent-b-consult-ship-it-r1-1')?.state, 'consult-done')
      assert.ok(!reviewStarted(worker).length, 'a consult is never reviewed')
      const detail = ((await worker.request('board.item', { key: 'spec:agent-a-ship-it' })) as { item: BoardItem }).item
      const step = historySteps(detail, [{ id: 'agent-a', name: 'Agent A' }, AGENT_B, DEWI] as Agent[]).find((entry) => entry.consult === 'spec:agent-b-consult-ship-it-r1-1')
      assert.deepEqual([step?.title, step?.aside], ['Consulted Agent B · suggested by the worker · round 1', 'Approve · settled'])

      // The asker and an inactive agent are never picked: the card's reviewer answers instead. No limit on consults.
      question('consult agent-a: Is the timeout right?')
      await started(2)
      assert.match(consultSpec(2), /^\*\*Picked:\*\* the card's reviewer$/m)
      assert.match(consultSpec(2), /- Round 1, Agent B \(suggested by the worker\), was asked:/, 'the earlier consult and its answer')
      assert.match(consultSpec(2), /Agent B answered: \*\*Approve: use 8080\*\*/)
      await answer(2, 'Request changes: use 30 seconds')
      question('consult: revised: The timeout: 10 or 30 seconds? I lean to 10.\nsuggest: Dewi')
      await started(3)
      assert.match(consultSpec(3), /^\*\*Picked:\*\* the card's reviewer$/m)
      await answer(3, 'Request changes: 30 seconds, as the gateway')
      await waitFor(() => fake.replies.length >= 3 || undefined)
      assert.ok(!notices(worker).some((message) => message.includes('disagree')), 'two in a row is no disagreement yet')
      // Another decision in between does not break the timeout's chain. Its reply is too long for the command line,
      // so the board keeps the answer and wakes the worker with a short reply that names the file.
      fake.replyLimit = 2000
      const other = question('consult: Which log level? I lean to info.')
      await started(4)
      const logAnswer = `Info is right. ${'Because. '.repeat(400)}`
      await answer(4, 'Approve: info', logAnswer)
      const short = argOf(await waitFor(() => replyTo(other)), '--body')
      const kept = join(dir, 'state', 'consult-answers', 'agent-b-consult-ship-it-r1-4.md')
      assert.equal(short, `Agent B answers your consult (read-only; nothing was committed):\n\n**Approve: info**\n\nThe whole answer is in \`${kept}\`: read it.`)
      assert.ok(readFileSync(kept, 'utf8').includes(logAnswer.trim()), 'the whole answer is kept')
      fake.replyLimit = null
      assert.ok(!notices(worker).some((message) => message.includes('disagree')))
      question('consult: revised: The timeout: 10 seconds still? The gateway retries.')
      await started(5)
      await answer(5, 'Request changes: 30 seconds')
      const told = await waitFor(() => notices(worker).find((message) => message.includes('disagree')))
      assert.equal(told, 'Agent A and Agent B disagree on: Is the timeout right?')
      assert.equal(notices(worker).filter((message) => message.includes('disagree')).length, 1, 'told once')
      assert.equal(fake.made.filter((args) => specArg(args).includes('-consult-')).length, 5, 'five consults in one round')
      assert.deepEqual(fake.stops, [], 'the notice stops nothing')
      assert.equal((await shipItCard(worker))?.column, 'In Progress')
    },
    // Work in progress, not committed: the consult reads it as it is and leaves it so.
    { agents: [AGENT_B, DEWI], git: true, uncommitted: { 'src/api.ts': 'export const port = 8080\n' } }
  ))

test('a consult no teammate fits is refused at once with the reason', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED.replace('**Reviewer:** agent-b\n', '') },
    async ({ bin, fake, worker }) => {
      const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await shipItCard(worker)
      const id = sendMail(bin, { type: 'question', body: 'consult: Which colour?\nsuggest: Dewi', payload: { taskId: 'task_1', dispatchId: 'ctx_task_1' } })
      const reply = await waitFor(() => fake.replies.find((args) => argOf(args, '--id') === id))
      assert.equal(argOf(reply, '--body'), 'The board did not start this consult: No teammate clearly fits; decide from the spec.')
      assert.equal(fake.made.length, 0)
    },
    { agents: [DEWI] }
  ))

test("Jev picks a consult's teammate among the active agents other than the asker; when its Noul says nobody fits, the board refuses", async () => {
  const saved = globalThis.fetch
  let anyFits = 0.9
  const asked: Array<{ agents: string[]; reviewer?: string; question: string }> = []
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { state: { agents: Array<{ id: string }>; reviewer?: { id: string }; question: string } }
    asked.push({ agents: request.state.agents.map((agent) => agent.id), reviewer: request.state.reviewer?.id, question: request.state.question })
    const answers = { consultant: { type: 'choice', choice: 'cody', probabilities: { cody: 0.82, 'agent-b': 0.18 } }, consultant_fits: { type: 'noul', noul: anyFits } }
    return new Response(JSON.stringify({ model: 'jev-test', answers }), { status: 200 })
  }) as typeof fetch
  try {
    await withBoard(
      { 'agent-a-ship-it.md': SHIPPED },
      async ({ dir, bin, fake, worker }) => {
        const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
        fake.tasks.push(round1)
        boardSees(bin, [round1])
        await shipItCard(worker)
        sendMail(bin, { type: 'question', body: 'consult: Retry the upload or fail fast? I lean to retry.\nsuggest: agent-b', payload: { taskId: 'task_1', dispatchId: 'ctx_task_1' } })
        const start = await waitFor(() => fake.made.find((args) => specArg(args) === 'cody-consult-ship-it-r1-1.md'))
        assert.equal(argOf(start, '--worktree'), 'branch:orchestra/agent-a-ship-it')
        assert.match(readFileSync(join(dir, 'tasks', 'cody-consult-ship-it-r1-1.md'), 'utf8'), /^\*\*Picked:\*\* Jev 0\.82$/m, "Jev's clear pick over the suggestion")
        const request = asked.find((entry) => entry.question.startsWith('Retry the upload'))
        assert.deepEqual([request?.agents, request?.reviewer], [['agent-b', 'cody'], 'agent-b'], 'never the asker or an inactive agent; the card reviewer is in the state')
        await waitFor(() => notices(worker).includes('Agent A consults Cody (Jev 0.82) on "Ship it".') || undefined)

        anyFits = 0.2
        const id = sendMail(bin, { type: 'question', body: 'consult: Which font?', payload: { taskId: 'task_1', dispatchId: 'ctx_task_1' } })
        const reply = await waitFor(() => fake.replies.find((args) => argOf(args, '--id') === id))
        assert.equal(argOf(reply, '--body'), 'The board did not start this consult: No teammate clearly fits; decide from the spec.', "Jev's no skips the suggestion and the reviewer")
        assert.equal(fake.made.filter((args) => specArg(args).includes('-consult-')).length, 1)
      },
      { settings: { jevAuto: false }, secrets: { jevToken: 'test-token' }, agents: [AGENT_B, CODEX, DEWI] }
    )
  } finally {
    globalThis.fetch = saved
  }
})

function keepSteerUpdate(dir: string, key: string, when = '2026-11-09T10:05:00Z'): string {
  const file = steerFile(dir, key, new Date(when))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, 'Long update.\n')
  return file
}

test("Closed closes a brokered consultant's session with the card's others", () =>
  withBoard(
    {
      'agent-a-ship-it.md': SHIPPED,
      'agent-b-consult-ship-it-r1-1.md': '# Agent B\n\n---\n\n# Task: Consult — Ship it (Agent A, round 1, 1)\n\n**Priority:** P1\n**Consults:** tasks/agent-a-ship-it.md (1)\n\n## Question\nPort?\n'
    },
    async ({ dir, bin, fake, worker }) => {
      const consult = readFileSync(join(dir, 'tasks', 'agent-b-consult-ship-it-r1-1.md'), 'utf8')
      const tasks: OrcaTaskRow[] = [shippedTask('task_1', '2026-11-09 08:00:00'), { id: 'task_2', spec: consult, status: 'completed', task_title: 'Agent B: Consult', created_at: '2026-11-09 08:10:00' }]
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      const board = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(board.ok)
      assert.equal(board.snapshot.items.find((item) => item.key === 'spec:agent-b-consult-ship-it-r1-1')?.consults, 'tasks/agent-a-ship-it.md')
      assert.equal((await shipItCard(worker))?.column, 'Under Review')
      const kept = join(dir, 'state', 'consult-answers', 'agent-b-consult-ship-it-r1-1.md')
      const other = join(dir, 'state', 'consult-answers', 'agent-b-consult-other-r1-1.md')
      mkdirSync(dirname(kept), { recursive: true })
      writeFileSync(kept, '# Approve\n\nLong.\n')
      writeFileSync(other, '# Approve\n\nAnother card.\n')
      const steer = keepSteerUpdate(dir, 'spec:agent-a-ship-it')
      const closed = (await worker.request('task.move', { key: 'spec:agent-a-ship-it', to: 'Done', verdict: 'Closed' })) as { message: string }
      assert.match(closed.message, /Closed 2 sessions of the task\./)
      assert.ok(!existsSync(kept), "the card's kept consult answers go with the cleanup")
      assert.ok(existsSync(other), "another card's stay")
      assert.ok(!existsSync(steer), 'the closed card’s steer file is removed')
      assert.deepEqual(workerState(fake), { task_1: 'released', task_2: 'released', task_9: 'retained' })
    },
    { agents: [AGENT_B], workers: [retained('task_1'), retained('task_2'), retained('task_9')] }
  ))

test('a failed steer file deletion is logged and the Done cleanup still finishes', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      const tasks = [shippedTask('task_1', '2026-11-09 08:00:00')]
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await loadBoard(worker)
      const blocked = steerFile(dir, 'spec:agent-a-ship-it', new Date('2026-11-09T10:05:00Z'))
      // A directory at the file path makes nonrecursive deletion fail on every platform.
      mkdirSync(blocked, { recursive: true })
      const steer = keepSteerUpdate(dir, 'spec:agent-a-ship-it', '2026-11-09T10:05:01Z')

      const closed = (await worker.request('task.move', { key: 'spec:agent-a-ship-it', to: 'Done', verdict: 'Closed' })) as { message: string }

      assert.match(closed.message, /Closed 1 session of the task\./)
      assert.equal((await shipItCard(worker))?.column, 'Done')
      assert.ok(existsSync(blocked))
      assert.ok(!existsSync(steer))
      assert.ok(worker.logs.some((line) => line.startsWith('The steer files of "Ship it" could not all be removed:') && line.includes(basename(blocked))))
    },
    { workers: [retained('task_1')] }
  ))

/** A request as the orchestra-board CLI writes it (`orchestra-board assign|start|review`). */
function writeRequest(dir: string, name: string, request: Record<string, unknown>): void {
  mkdirSync(join(dir, 'requests'), { recursive: true })
  writeFileSync(join(dir, 'requests', `${name}.tmp`), JSON.stringify(request))
  renameSync(join(dir, 'requests', `${name}.tmp`), join(dir, 'requests', name))
}

/** The outcome the worker writes to requests/done/<name>, refreshing the board until it is there. */
async function requestOutcome(worker: MountedWorker, dir: string, name: string): Promise<{ ok: boolean; message: string }> {
  const file = join(dir, 'requests', 'done', name)
  // The board writes the outcome, then lets go of its claim in processing/: both are done once the claim is gone.
  const claim = join(dir, 'requests', 'processing', name)
  return refreshUntil(worker, () => (existsSync(file) && !existsSync(claim) ? (JSON.parse(readFileSync(file, 'utf8')) as { ok: boolean; message: string }) : undefined))
}

/** Runs the CLI after the board writes it, and returns its exit code and output. */
async function runBoardCli(worker: MountedWorker, dir: string, args: string[]): Promise<{ exitCode: number | null; printed: string; diagnostics: string }> {
  const files = [
    ...CLI_MODULES.map(({ name, source }) => ({ name, contents: readFileSync(source, 'utf8') })),
    { name: CLI_SCRIPT, contents: cliScriptText() }
  ]
  // The board writes in place, so a file can exist before its contents are complete.
  await waitFor(
    () => files.every(({ name, contents }) => {
      const file = join(dir, name)
      return existsSync(file) && readFileSync(file, 'utf8') === contents
    }),
    WAIT_MS,
    `the board to finish writing ${files.map(({ name }) => name).join(', ')}`
  )

  const cli = spawn(process.execPath, [join(dir, CLI_SCRIPT), ...args], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true })
  let printed = ''
  let stderr = ''
  cli.stdout.on('data', (chunk) => (printed += String(chunk)))
  cli.stderr.on('data', (chunk) => (stderr += String(chunk)))
  let result: { exitCode: number | null } | undefined
  cli.once('close', (exitCode) => {
    result = { exitCode }
  })
  const diagnostics = () => `CLI stdout: ${printed.trim() || '(empty)'}\nCLI stderr: ${stderr.trim() || '(empty)'}`
  const { exitCode } = await refreshUntil(worker, () => result, 'the board CLI to exit').catch((cause) => {
    throw new Error(`${String(cause)}\n${diagnostics()}`, { cause })
  })
  return { exitCode, printed: printed.trim(), diagnostics: diagnostics() }
}

test('assign and start through request files do what the buttons do and say what happened; an unknown task or agent is refused with the reason', () =>
  withBoard(
    {
      'unassigned-write-docs.md': '---\n\n# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n',
      'unassigned-test-docs.md': '---\n\n# Task: Test docs\n\n**Priority:** P2\n**Depends on:** Write docs\n\nTest them.\n'
    },
    async ({ dir, fake, worker }) => {
      writeRequest(dir, 'assign.json', { action: 'assign', task: 'write docs', agent: 'Agent A' })
      assert.deepEqual(await requestOutcome(worker, dir, 'assign.json'), { ok: true, message: '"Write docs" is assigned to Agent A. It has not started: `orchestra-board start` starts it.' })
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-write-docs.md', 'unassigned-test-docs.md'], 'the spec is renamed for its assignee, as Assign does')
      writeRequest(dir, 'assign-waiting.json', { action: 'assign', task: 'Test docs', agent: 'agent-b' })
      assert.deepEqual(await requestOutcome(worker, dir, 'assign-waiting.json'), { ok: true, message: '"Test docs" is assigned to Agent B. It waits for Write docs and starts by itself once that is Done and a worker slot is free.' }, 'no start offered for a card that cannot start')
      assert.equal(fake.starts.length, 0)
      writeRequest(dir, 'start.json', { action: 'start', task: 'tasks/agent-a-write-docs.md', agent: null })
      assert.deepEqual(await requestOutcome(worker, dir, 'start.json'), { ok: true, message: '"Write docs": Agent A started on it (Orca task task_1).' })
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-write-docs.md'])
      assert.deepEqual((await readRuns(dir)).map((run) => [run.key, run.agent, run.kind]), [['spec:agent-a-write-docs', 'agent-a', 'work']], 'recorded like a Start on the board')
      writeRequest(dir, 'again.json', { action: 'start', task: 'Write docs' })
      const again = await requestOutcome(worker, dir, 'again.json')
      assert.equal(again.ok, false)
      assert.match(again.message, /^"Write docs" is already started: Orca task task_1/)
      writeRequest(dir, 'unknown-task.json', { action: 'assign', task: 'Ship the moon', agent: 'agent-a' })
      assert.deepEqual(await requestOutcome(worker, dir, 'unknown-task.json'), { ok: false, message: 'No card on the board is titled "Ship the moon" or has that spec file. `orchestra-board tasks` lists the cards.' })
      writeRequest(dir, 'unknown-agent.json', { action: 'start', task: 'Write docs', agent: 'nobody' })
      assert.deepEqual(await requestOutcome(worker, dir, 'unknown-agent.json'), { ok: false, message: '"nobody" is not an active agent with a CLI. The agents are: Agent A (agent-a), Agent B (agent-b).' })
      writeRequest(dir, 'bad.json', { action: 'review', task: 'Write docs' })
      assert.deepEqual(await requestOutcome(worker, dir, 'bad.json'), { ok: false, message: 'review needs an agent: orchestra-board review <task> <agent>.' })
      assert.equal(fake.starts.length, 1, 'nothing else started')
      assert.deepEqual(readdirSync(join(dir, 'requests', 'processing')), [])
      // The notice follows the outcome file.
      await waitFor(() => notices(worker).includes('orchestra-board start "tasks/agent-a-write-docs.md": "Write docs": Agent A started on it (Orca task task_1).') || undefined)
    },
    { agents: [AGENT_B] }
  ))

test('review through a request file starts the review as Review on the card does, and refuses the implementer', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED, 'agent-b-review-ship-it.md': reviewSpec(1) },
    async ({ dir, bin, fake, worker }) => {
      const round1 = shippedTask('task_1', '2026-11-09 08:00:00')
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      assert.equal((await shipItCard(worker))?.state, 'not-reviewed')
      writeRequest(dir, 'self.json', { action: 'review', task: 'Ship it', agent: 'agent-a' })
      const self = await requestOutcome(worker, dir, 'self.json')
      assert.equal(self.ok, false)
      assert.match(self.message, /cannot review their own work/)
      writeRequest(dir, 'review.json', { action: 'review', task: 'Ship it', agent: 'Agent B' })
      assert.deepEqual(await requestOutcome(worker, dir, 'review.json'), { ok: true, message: '"Ship it": Agent B is reviewing it (Orca task task_2), from the review spec this round already had.' })
      assert.deepEqual(fake.starts.map(specArg), ['agent-b-review-ship-it.md'])
    },
    { agents: [AGENT_B] }
  ))

test('a request cut off by a restart is marked interrupted by the next worker and never run twice', () => {
  const held = deferred()
  return withBoard(
    { 'agent-a-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` },
    async ({ dir, fake, worker }) => {
      fake.holds['orchestration worker-start'] = held.promise
      try {
        writeRequest(dir, 'start.json', { action: 'start', task: 'Build the API' })
        await refreshUntil(worker, () => fake.starts.length === 1 || undefined)
        assert.ok(existsSync(join(dir, 'requests', 'processing', 'start.json')), 'claimed and running')
        await worker.deactivate()
        const reloaded = await mountCheckedWorker(workerModule, { host: boardHost(dir) })
        try {
          const outcome = await requestOutcome(reloaded, dir, 'start.json')
          assert.deepEqual(outcome, { ok: false, message: 'The board restarted while it ran this request, so it was not run again. Check the card with `orchestra-board tasks`, and send the request again if it did not happen.' })
          assert.deepEqual(readdirSync(join(dir, 'requests', 'processing')), [])
          await reloaded.request('board.load', { force: true })
          assert.equal(fake.starts.length, 1, 'the reloaded worker did not run it again')
        } finally {
          await reloaded.request('board.load', { force: true }).catch(() => undefined)
          await reloaded.deactivate()
        }
      } finally {
        held.resolve()
      }
      assert.equal(fake.starts.length, 1)
    }
  )
})

const withResult = (task: OrcaTaskRow, subject: string): OrcaTaskRow => Object.assign(task, { status: 'completed', result: JSON.stringify({ outcome: 'succeeded', subject, body: '', filesModified: [] }) })

test('a report, a verdict, a card that waits for you and a Done card each give one desktop notification, with the toast; none comes again on a refresh or after a reload', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED, 'agent-a-build-it.md': BUILD },
    async ({ dir, bin, fake, worker, host }) => {
      const ship: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      const build: OrcaTaskRow = { id: 'task_2', spec: BUILD, status: 'dispatched', task_title: 'Agent A: Build it', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(ship, build)
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await seeded(host, dir)

      // The inbox card the lead named no assignee for waits for the person.
      const waits = 'Write docs: no clear assignee (the lead named no assignee); pick one.'
      await waitFor(() => shownBodies(host).find((body) => body === waits))
      assert.equal(shown(host).find((entry) => entry.body === waits)?.title, 'Waits for you')

      // Both workers report: Ship it's review starts (its spec names the reviewer), Build it waits for a reviewer.
      ship.status = 'completed'
      build.status = 'completed'
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const starts = 'Ship it: Agent A finished round 1; the review starts'
      const waitsReviewer = 'Build it: Agent A finished round 1; waits for a reviewer'
      await waitFor(() => (shownBodies(host).includes(starts) && shownBodies(host).includes(waitsReviewer) ? true : undefined))
      assert.ok(notices(worker).includes(starts), 'the toast says it too')
      assert.equal(shown(host).find((entry) => entry.body === starts)?.title, 'Work finished')
      assert.ok(!shownBodies(host).includes('Build it: Agent A finished; pick a reviewer.'), 'the report was the wait for a reviewer')

      // The reviewer approves.
      const review = await waitFor(() => fake.tasks.find((task) => task.id === 'task_3'))
      await startRecorded(dir, 'task_3')
      withResult(review, 'Approve: every criterion is met')
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await waitFor(() => shownBodies(host).find((body) => body === 'Ship it: Agent B approves; ready to merge'))

      // The person merges it: Done, with what the cleanup did.
      await worker.request('task.move', { key: 'spec:agent-a-ship-it', to: 'Done', verdict: 'Merged' })
      const done = await waitFor(() => shown(host).find((entry) => entry.body.startsWith('"Ship it" is Done · Merged.')))
      assert.equal(done.title, 'Done · Merged')

      // Refreshes tell nothing again.
      const told = shownBodies(host).slice()
      assert.equal(new Set(told).size, told.length, 'each event once')
      for (let round = 0; round < 2; round += 1) {
        await worker.request('board.load', { force: true })
        await waitForBoardWork()
      }
      assert.deepEqual(shownBodies(host), told)

      // Nor does a reload: the sent keys are in the plugin's storage.
      await worker.deactivate()
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        await reloaded.request('board.load', { force: true })
        await waitForBoardWork()
        await reloaded.request('board.load', { force: true })
        await waitForBoardWork()
        assert.deepEqual(shownBodies(host), told)
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    { board: { picker: 'lead', lead: 'agent-a' }, agents: [AGENT_B], inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n' } }
  ))

test('with Finished work and reviews off, the report that waits for a reviewer shows one desktop notification because Waits for you is on', () =>
  withBoard(
    { 'agent-a-build-it.md': BUILD_A },
    async ({ dir, bin, fake, worker, host }) => {
      const build: OrcaTaskRow = { id: 'task_1', spec: BUILD_A, status: 'dispatched', task_title: 'Agent A: Build it', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(build)
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await seeded(host, dir)
      build.status = 'completed'
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const said = 'Build it: Agent A finished round 1; waits for a reviewer'
      await waitFor(() => shown(host).find((entry) => entry.body === said))
      assert.equal(shown(host).find((entry) => entry.body === said)?.title, 'Work finished')
      await sleep(800)
      await worker.request('board.load', { force: true })
      await sleep(800)
      assert.equal(shownBodies(host).filter((body) => body === said).length, 1, 'told once')
    },
    { agents: [AGENT_A], settings: { notifyResults: false } }
  ))

test('the kinds switched off in Settings show no desktop notification while their toast stays; another kind still notifies', () =>
  withBoard(
    { 'agent-a-build-it.md': BUILD },
    async ({ dir, bin, fake, worker, host }) => {
      const build: OrcaTaskRow = { id: 'task_1', spec: BUILD, status: 'dispatched', task_title: 'Agent A: Build it', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(build)
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await seeded(host, dir)
      build.status = 'completed'
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await waitFor(() => notices(worker).find((message) => message === 'Build it: Agent A finished round 1; waits for a reviewer'))
      assert.deepEqual(shown(host), [])
      sendMail(bin, { type: 'escalation', subject: 'Blocked: the schema is missing', payload: { taskId: 'task_9' } })
      await waitFor(() => shownBodies(host).find((body) => body === 'A worker needs you: Blocked: the schema is missing'))
    },
    { settings: { notifyResults: false, notifyWaits: false } }
  ))

const IDLE_BODY = [
  'Worker structworker_1 ended its turn without sending worker_done for task "Agent A: Ship it" (task_1).',
  'The Dispatch is still open.',
  'Last output:',
  'The test run is still going. I will wait for it to finish.',
  'Full output: orchestration worker-read --dispatch ctx_task_1'
].join('\n')
const idleTurn = { type: 'escalation', subject: 'Worker stopped without reporting', body: IDLE_BODY, payload: { taskId: 'task_1', dispatchId: 'ctx_task_1', stopReason: 'finished' } }

/** Runs `run` with the board's pauses checked every 200 ms on a clock the test moves; the real clock comes back after. */
async function withPauseClock(start: string, run: (clock: { set: (iso: string) => void }) => Promise<void>): Promise<void> {
  let now = Date.parse(start)
  setClock(() => now)
  setPauseTiming({ checkMs: 200 })
  try {
    await run({
      set: (iso) => {
        now = Date.parse(iso)
      }
    })
  } finally {
    setClock(null)
    setPauseTiming(null)
  }
}

/** Ship it's card, read again until `ok` holds. */
async function waitForCard(worker: MountedWorker, ok: (item: BoardItem) => boolean, ms = WAIT_MS): Promise<BoardItem> {
  const end = Date.now() + ms
  for (;;) {
    const card = await shipItCard(worker)
    if (card && ok(card)) return card
    if (Date.now() > end) throw new Error(`Ship it's card stayed ${card?.label} (${JSON.stringify(card?.attention ?? null)})`)
    await sleep(200)
  }
}

const statusText = (host: ReturnType<typeof boardHost>) => (host.callsOf('statusBar.update') as Array<{ text: string }>).at(-1)?.text

test('an idle turn shows Paused with its last output and no notification, turns into Needs you after 15 minutes without a report or activity, and clears when the worker works again', () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) =>
    withBoard({ 'agent-a-ship-it.md': SHIPPED }, async ({ dir, bin, fake, worker, host }) => {
      const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      fake.tasks.push(round1)
      fake.shows.ctx_task_1 = { runId: 'run_board', taskId: 'task_1', liveness: 'live', state: 'ready', activity: 'idle' }
      boardSees(bin, fake.tasks)
      await shipItCard(worker)
      await seeded(host, dir)

      sendMail(bin, idleTurn)
      const paused = await waitForCard(worker, (item) => item.attention?.kind === 'paused')
      assert.equal(paused.label, 'Paused: Agent A ended its turn without reporting')
      assert.equal(paused.attention?.reason, 'idle')
      assert.equal(paused.attention?.lastLine, 'The test run is still going. I will wait for it to finish.')
      assert.deepEqual(shown(host), [])
      assert.ok(!notices(worker).some((message) => message.includes('needs you')))

      // 14 minutes on: still only paused.
      clock.set('2026-11-11T10:14:00Z')
      await sleep(800)
      assert.equal((await shipItCard(worker))?.attention?.kind, 'paused')
      assert.deepEqual(shown(host), [])

      // 16 minutes without a report or activity: Needs you, told once.
      clock.set('2026-11-11T10:16:00Z')
      const needs = await waitForCard(worker, (item) => item.attention?.kind === 'escalation')
      assert.match(needs.attention?.text ?? '', /^Agent A ended its turn without reporting and has shown no activity for 15 minutes\. Last output: The test run is still going/)
      await waitFor(() => (shown(host).length === 1 ? true : undefined))
      assert.equal(shown(host)[0].title, 'Agent A needs you')
      // The status bar counts it at once, with no refresh of the board.
      await waitFor(() => (statusText(host) === 'Orchestra · 1 need you' ? true : undefined))
      await sleep(800)
      assert.equal(shown(host).length, 1)

      // The worker works again: Needs you goes, like a pause, and the status bar no longer counts it.
      fake.shows.ctx_task_1 = { ...fake.shows.ctx_task_1, activity: 'working' }
      clock.set('2026-11-11T10:18:00Z')
      await waitForCard(worker, (item) => !item.attention)
      await waitFor(() => (statusText(host) !== 'Orchestra · 1 need you' ? true : undefined))

      // It goes quiet again with no report, and Orca sends no new escalation: Needs you 15 minutes after the work was last seen.
      fake.shows.ctx_task_1 = { ...fake.shows.ctx_task_1, activity: 'idle' }
      clock.set('2026-11-11T10:30:00Z')
      await sleep(800)
      assert.equal((await shipItCard(worker))?.attention ?? null, null)
      clock.set('2026-11-11T10:34:00Z')
      const again = await waitForCard(worker, (item) => item.attention?.kind === 'escalation')
      assert.match(again.attention?.text ?? '', /^Agent A worked again after an idle turn, then has shown no activity for 15 minutes\.$/)
      await waitFor(() => (shown(host).length === 2 ? true : undefined))
      await sleep(800)
      assert.equal(shown(host).length, 2)
    })
  ))

test('after a pause clears because the worker works again, a later idle turn with no escalation from Orca turns into Needs you after 15 minutes, told once; a report ends it', () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) =>
    withBoard({ 'agent-a-ship-it.md': SHIPPED }, async ({ dir, bin, fake, worker, host }) => {
      const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      fake.tasks.push(round1)
      fake.shows.ctx_task_1 = { runId: 'run_board', taskId: 'task_1', liveness: 'live', state: 'ready', activity: 'idle' }
      boardSees(bin, fake.tasks)
      await shipItCard(worker)
      await seeded(host, dir)

      // Orca reports the first idle turn only.
      sendMail(bin, idleTurn)
      await waitForCard(worker, (item) => item.attention?.kind === 'paused')

      // Within the grace after the turn, "working" is the turn itself: the pause stays.
      fake.shows.ctx_task_1 = { ...fake.shows.ctx_task_1, activity: 'working' }
      await sleep(800)
      assert.equal((await shipItCard(worker))?.attention?.kind, 'paused')
      clock.set('2026-11-11T10:02:00Z')
      await waitForCard(worker, (item) => !item.attention)

      // It ends its turn again without worker_done; nothing new arrives.
      fake.shows.ctx_task_1 = { ...fake.shows.ctx_task_1, activity: 'idle' }
      clock.set('2026-11-11T10:10:00Z')
      await sleep(800)
      assert.equal((await shipItCard(worker))?.attention ?? null, null)
      assert.deepEqual(shown(host), [])
      clock.set('2026-11-11T10:18:00Z')
      const needs = await waitForCard(worker, (item) => item.attention?.kind === 'escalation')
      assert.match(needs.attention?.text ?? '', /^Agent A worked again after an idle turn, then has shown no activity for 15 minutes\.$/)
      await waitFor(() => (shown(host).length === 1 ? true : undefined))
      assert.equal(shown(host)[0].title, 'Agent A needs you')
      await sleep(800)
      assert.equal(shown(host).length, 1)

      // The worker reports: the mark goes.
      sendMail(bin, { type: 'worker_done', subject: 'Done', body: 'Shipped.', payload: { taskId: 'task_1', dispatchId: 'ctx_task_1' } })
      await waitForCard(worker, (item) => !item.attention)
    })
  ))

test("a failed activity read is no sign of idleness: the pause stays and nobody is told", () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) =>
    withBoard({ 'agent-a-ship-it.md': SHIPPED }, async ({ dir, bin, fake, worker, host }) => {
      fake.tasks.push({ ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' })
      fake.shows.ctx_task_1 = { runId: 'run_board', taskId: 'task_1', liveness: 'live', state: 'ready', activity: 'idle' }
      boardSees(bin, fake.tasks)
      await shipItCard(worker)
      await seeded(host, dir)
      sendMail(bin, idleTurn)
      await waitForCard(worker, (item) => item.attention?.kind === 'paused')
      // Orca cannot say what the worker does (busy or restarting).
      delete fake.shows.ctx_task_1
      clock.set('2026-11-11T10:20:00Z')
      await sleep(1000)
      assert.equal((await shipItCard(worker))?.attention?.kind, 'paused')
      assert.deepEqual(shown(host), [])
    })
  ))

const ANA = { id: 'ana', name: 'Ana', role: 'Reviewer', agent: 'claude', active: true }

test("a worker that waits for its brokered consult is not idle: the watch starts again from the answer", () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) =>
    withBoard(
      { 'agent-a-ship-it.md': SHIPPED },
      async ({ dir, bin, fake, worker, host }) => {
        const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
        fake.tasks.push(round1)
        fake.shows.ctx_task_1 = { runId: 'run_board', taskId: 'task_1', liveness: 'live', state: 'ready', activity: 'idle' }
        boardSees(bin, fake.tasks)
        await shipItCard(worker)
        await seeded(host, dir)
        const needsYou = () => shown(host).filter((entry) => entry.title === 'Agent A needs you')

        // An idle turn, then the worker works again: the board watches without a mark.
        sendMail(bin, idleTurn)
        await waitForCard(worker, (item) => item.attention?.kind === 'paused')
        fake.shows.ctx_task_1 = { ...fake.shows.ctx_task_1, activity: 'working' }
        clock.set('2026-11-11T10:02:00Z')
        await waitForCard(worker, (item) => !item.attention)

        // It asks a consult through the board and ends its turn, as told; the consultant takes 16 minutes.
        fake.shows.ctx_task_1 = { ...fake.shows.ctx_task_1, activity: 'idle' }
        writeFileSync(join(dir, 'tasks', 'ana-consult-ship-it-r1-1.md'), '# Ana\n\n---\n\n# Task: Consult — Ship it (Agent A, round 1, 1)\n\n**Priority:** P1\n**Consults:** tasks/agent-a-ship-it.md (1)\n\n## Question\nPort?\n')
        const consult: OrcaTaskRow = { id: 'task_2', spec: readFileSync(join(dir, 'tasks', 'ana-consult-ship-it-r1-1.md'), 'utf8'), status: 'dispatched', task_title: 'Ana: Consult', created_at: '2026-11-09 08:10:00' }
        fake.tasks.push(consult)
        fake.shows.ctx_task_2 = { runId: 'run_board', taskId: 'task_2', liveness: 'live', state: 'ready', activity: 'working' }
        boardSees(bin, fake.tasks)
        await worker.request('board.load', { force: true })
        clock.set('2026-11-11T10:10:00Z')
        await sleep(800)
        clock.set('2026-11-11T10:18:00Z')
        await sleep(800)
        assert.equal((await shipItCard(worker))?.attention ?? null, null)
        assert.deepEqual(needsYou(), [])

        // The answer arrives at 10:18 and the worker stays quiet: the 15 minutes count from then.
        consult.status = 'completed'
        boardSees(bin, fake.tasks)
        await worker.request('board.load', { force: true })
        clock.set('2026-11-11T10:30:00Z')
        await sleep(800)
        assert.equal((await shipItCard(worker))?.attention ?? null, null)
        assert.deepEqual(needsYou(), [])
        clock.set('2026-11-11T10:34:00Z')
        const needs = await waitForCard(worker, (item) => item.attention?.kind === 'escalation')
        assert.match(needs.attention?.text ?? '', /^Agent A worked again after an idle turn, then has shown no activity for 15 minutes\.$/)
        await waitFor(() => (needsYou().length === 1 ? true : undefined))
      },
      {
        agents: [ANA],
        runs: [boardRun('task_1', 'spec:agent-a-ship-it'), { ...boardRun('task_2', 'spec:ana-consult-ship-it-r1-1'), agent: 'ana', kind: 'consult', worktree: 'branch:orchestra/agent-a-ship-it', question: 'msg_question', asker: 'task_1' }]
      }
    )
  ))

const LIMIT_BODY = [
  'Worker structworker_2 hit an error while running task "Agent A: Ship it" (task_1).',
  'Error: The agent hit its session limit.',
  "Details from the agent: You've hit your 5-hour limit · resets 6:40pm (Asia/Jakarta)",
  'The task is still assigned to this chat, which keeps its history.'
].join('\n')
const limitHit = (body: string) => ({
  type: 'escalation',
  subject: 'Agent hit an error: The agent hit its session limit.',
  body,
  payload: { taskId: 'task_1', dispatchId: 'ctx_task_1', failureKind: 'usageLimitReached', error: 'The agent hit its session limit.' }
})
const continues = (fake: FakeOrca) => fake.sent.filter((args) => argOf(args, '--to') === 'dispatch:ctx_task_1' && argOf(args, '--subject') === 'Continue')

test('a usage limit with "resets 6:40pm" shows Paused with its reset, notifies once, and gets one continue message a minute after the reset; one with no time waits for Continue', () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) =>
    withBoard({ 'agent-a-ship-it.md': SHIPPED }, async ({ dir, bin, fake, worker, host }) => {
      const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      fake.tasks.push(round1)
      boardSees(bin, fake.tasks)
      await shipItCard(worker)
      await seeded(host, dir)

      // Orca sends the same limit more than once.
      sendMail(bin, limitHit(LIMIT_BODY))
      sendMail(bin, limitHit(LIMIT_BODY))
      const paused = await waitForCard(worker, (item) => item.attention?.kind === 'paused')
      assert.equal(paused.label, 'Paused: usage limit, resets 6:40pm (Asia/Jakarta)')
      assert.equal(paused.attention?.resetAt, '2026-11-11T11:40:00.000Z')
      await waitFor(() => (shown(host).length ? true : undefined))
      await sleep(800)
      assert.deepEqual(
        shown(host).map((entry) => entry.title),
        ['Paused: usage limit']
      )
      assert.equal(shown(host)[0].body, 'Ship it: Agent A hit a usage limit; the board continues the session after it resets 6:40pm (Asia/Jakarta).')

      // Not before a minute after the reset.
      clock.set('2026-11-11T11:40:30Z')
      await sleep(800)
      assert.deepEqual(continues(fake), [])
      clock.set('2026-11-11T11:41:01Z')
      await waitFor(() => (continues(fake).length ? true : undefined))
      await sleep(800)
      assert.equal(continues(fake).length, 1, 'one continue message')
      const sent = continues(fake)[0]
      assert.equal(argOf(sent, '--run'), 'run_board')
      assert.equal(argOf(sent, '--from'), 'term_board')
      assert.match(argOf(sent, '--body'), /Continue where you stopped.*worker_done/)
      assert.equal((await shipItCard(worker))?.attention ?? null, null)

      // A copy of that limit read late changes nothing.
      sendMail(bin, limitHit(LIMIT_BODY))
      await sleep(1000)
      assert.equal((await shipItCard(worker))?.attention ?? null, null)
      assert.equal(continues(fake).length, 1)

      // A limit with no time: no message by itself, Continue sends one.
      sendMail(bin, limitHit('Error: The agent hit its usage limit. Try again later.'))
      const noTime = await waitForCard(worker, (item) => item.attention?.kind === 'paused')
      assert.equal(noTime.label, 'Paused: usage limit')
      assert.equal(noTime.attention?.resetAt, null)
      assert.equal(
        await waitFor(() => notices(worker).find((message) => message.includes('names no reset time'))),
        "Ship it: Agent A hit a usage limit, and the message names no reset time. Continue in the card's details starts the session again.",
        "the card's own worker keeps its notice"
      )
      clock.set('2026-11-12T11:41:01Z')
      await sleep(800)
      assert.equal(continues(fake).length, 1)
      const reply = (await worker.request('task.continue', { key: 'spec:agent-a-ship-it' })) as { message: string }
      assert.equal(reply.message, 'Agent A was told to continue on "Ship it" and finish with worker_done.')
      assert.equal(continues(fake).length, 2)
      assert.equal((await shipItCard(worker))?.attention ?? null, null)
      await assert.rejects(() => worker.request('task.continue', { key: 'spec:agent-a-ship-it' }), /has no paused worker to continue/)
    })
  ))

test('try again at pauses a worker until one minute after the reset and notifies once', () =>
  withPauseClock(new Date(2026, 10, 11, 10).toISOString(), (clock) =>
    withBoard({ 'agent-a-ship-it.md': SHIPPED }, async ({ dir, bin, fake, worker, host }) => {
      fake.tasks.push({ ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' })
      boardSees(bin, fake.tasks)
      await shipItCard(worker)
      await seeded(host, dir)

      const escalation = limitHit('You’ve hit your usage limit. Add credits or try again at 10:40 AM.')
      sendMail(bin, escalation)
      sendMail(bin, escalation)
      const paused = await waitForCard(worker, (item) => item.attention?.kind === 'paused')
      assert.equal(paused.label, 'Paused: usage limit, resets 10:40 AM')
      assert.equal(paused.attention?.resetAt, new Date(2026, 10, 11, 10, 40).toISOString())
      await waitFor(() => (shown(host).length ? true : undefined))
      await sleep(800)
      assert.equal(shown(host).length, 1)
      assert.equal(shown(host)[0].title, 'Paused: usage limit')
      assert.match(shown(host)[0].body, /after it resets 10:40 AM\.$/)

      clock.set(new Date(2026, 10, 11, 10, 40, 59).toISOString())
      await sleep(800)
      assert.deepEqual(continues(fake), [])
      clock.set(new Date(2026, 10, 11, 10, 41).toISOString())
      await waitFor(() => (continues(fake).length ? true : undefined))
      await sleep(800)
      assert.equal(continues(fake).length, 1)
      assert.match(argOf(continues(fake)[0], '--body'), /Continue where you stopped.*worker_done/)
      assert.equal((await shipItCard(worker))?.attention ?? null, null)
    })
  ))

test('a reset time that ends in "p.m." ends the usage-limit notice with its own dot', () =>
  withPauseClock(new Date(2026, 10, 11, 10).toISOString(), () =>
    withBoard({ 'agent-a-ship-it.md': SHIPPED }, async ({ dir, bin, fake, worker, host }) => {
      fake.tasks.push({ ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' })
      boardSees(bin, fake.tasks)
      await shipItCard(worker)
      await seeded(host, dir)

      sendMail(bin, limitHit("Details from the agent: You've hit your 5-hour limit · resets 6:40 p.m."))
      const paused = await waitForCard(worker, (item) => item.attention?.kind === 'paused')
      assert.equal(paused.label, 'Paused: usage limit, resets 6:40 p.m.')
      await waitFor(() => (shown(host).length ? true : undefined))
      assert.equal(shown(host)[0].body, 'Ship it: Agent A hit a usage limit; the board continues the session after it resets 6:40 p.m.')
    })
  ))

/** The card's history file (state/history/<spec>.json), or undefined while there is none. */
const historyOf = (dir: string, name: string): CardHistory | undefined => {
  const file = join(dir, 'state', 'history', `${name}.json`)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as CardHistory) : undefined
}

test('the board offers Full report on a closed card when an earlier round reported', () => {
  const spec = '# Task: Finish the draft\n\n## Goal\n\nPrepare a draft.\n'
  const closed = withReviewLine(spec, 'Closed', 'Stopped after the last attempt.').text
  return withBoard({ 'worker-draft.md': closed }, async ({ bin, worker }) => {
    const first = finish({ id: 'task_1', spec, status: 'completed', created_at: '2026-11-09 08:00:00' }, 'Draft prepared')
    const latest = { id: 'task_2', spec, status: 'failed', created_at: '2026-11-09 09:00:00' }
    boardSees(bin, [first, latest])
    const board = (await worker.request('board.load', { force: true })) as BoardResult
    assert.ok(board.ok)
    const key = 'spec:worker-draft'
    const card = board.snapshot.items.find((item) => item.key === key)
    assert.equal(card?.state, 'failed-resolved', 'a Closed spec whose latest round failed')
    assert.equal(card?.status, 'failed')
    assert.equal(card?.report, null)
    assert.equal(card?.rounds, undefined)
    const report = (await worker.request('task.cardReport', { key })) as { markdown: string }
    assert.match(report.markdown, /\*\*Outcome:\*\* Closed without a merge/)
    assert.match(report.markdown, /Draft prepared/)
    assert.equal(card?.cardReportAvailable, true)

    const changes = worker.posts.filter(({ event }) => event === 'board.changed').length
    boardSees(bin, [latest])
    const refreshed = (await worker.request('board.load', { force: true })) as BoardResult
    assert.ok(refreshed.ok)
    assert.equal(refreshed.snapshot.items.find((item) => item.key === key)?.cardReportAvailable, false)
    assert.equal(worker.posts.filter(({ event }) => event === 'board.changed').length, changes + 1)
  })
})

test('the board offers Full report from history after Orca drops the merged card’s tasks', () => {
  const spec = '# Task: Land the draft\n\n## Goal\n\nLand a draft.\n'
  const merged = withReviewLine(spec, 'Merged', 'The draft landed.').text
  return withBoard({ 'worker-draft.md': merged }, async ({ dir, bin, worker }) => {
    const at = '2026-11-09T09:00:00Z'
    const history: CardHistory = {
      version: 1,
      savedAt: at,
      rounds: [{ round: 1, taskId: 'task_1', commits: [], report: { path: 'report.md', savedAt: at, missing: false, cut: false, text: 'Kept from the first round.' } }]
    }
    const historyDir = join(dir, 'state', 'history')
    mkdirSync(historyDir, { recursive: true })
    writeFileSync(join(historyDir, 'worker-draft.json'), JSON.stringify(history))
    boardSees(bin, [])
    const board = (await worker.request('board.load', { force: true })) as BoardResult
    assert.ok(board.ok)
    const key = 'spec:worker-draft'
    const card = board.snapshot.items.find((item) => item.key === key)
    assert.equal(card?.state, 'merged')
    assert.equal(card?.taskId, null)
    assert.equal(card?.status, null)
    assert.equal(card?.report, null)
    const report = (await worker.request('task.cardReport', { key })) as { markdown: string }
    assert.match(report.markdown, /Kept from the first round\./)
    assert.match(report.markdown, /\*\*Commit:\*\* \*not kept\*/)
    assert.equal(card?.cardReportAvailable, true)
  })
})

test('the board hides Full report on closed cards without a reported round', () => {
  const attempted = '# Task: Draft attempted\n'
  const unstarted = '# Task: Draft never started\n'
  return withBoard(
    {
      'worker-attempted.md': withReviewLine(attempted, 'Closed', 'Stopped.').text,
      'worker-unstarted.md': withReviewLine(unstarted, 'Closed', 'Stopped.').text
    },
    async ({ bin, worker }) => {
      boardSees(bin, [{ id: 'task_1', spec: attempted, status: 'failed' }])
      const board = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(board.ok)
      for (const [key, title, taskId] of [['spec:worker-attempted', 'Draft attempted', 'task_1'], ['spec:worker-unstarted', 'Draft never started', null]] as const) {
        const card: BoardItem | undefined = board.snapshot.items.find((item) => item.key === key)
        assert.equal(card?.column, 'Done')
        assert.equal(card?.taskId, taskId)
        await assert.rejects(() => worker.request('task.cardReport', { key }), (error) =>
          error instanceof Error && error.message === `"${title}" has no reported round, so its Full report would be empty.`
        )
        assert.equal(card?.cardReportAvailable, false)
      }
    }
  )
})

test("a report file is kept whole in the card's history, so Full report reads it after the agent's folder is cleaned; a gone one is noted, and the review's pick is kept", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      const scratch = mkdtempSync(join(tmpdir(), 'orchestra-agent-'))
      return runWithCleanup(async () => {
        const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
        fake.tasks.push(round1)
        boardSees(bin, [round1])
        await shipItCard(worker)
        // The worker reports with a report file in its own temporary folder.
        const file = join(scratch, 'report-ship-it.md')
        const text = '# Ship it\n\n| Finding | Where |\n|---|---|\n| Ports checked | src/api.ts:12 |\n\nÜnïcödé stays.\n'
        writeFileSync(file, text)
        Object.assign(round1, {
          status: 'completed',
          completed_at: '2026-11-09 09:00:00',
          result: JSON.stringify({ outcome: 'succeeded', subject: 'Shipped it', body: 'Short.', filesModified: [], reportPath: file })
        })
        boardSees(bin, [round1])
        sendMail(bin, { type: 'worker_done', subject: 'Shipped it', payload: { taskId: 'task_1', dispatchId: 'ctx_task_1', outcome: 'succeeded' } })
        const kept = await refreshUntil(
          worker,
          () => historyOf(dir, 'agent-a-ship-it')?.rounds.find((round) => round.taskId === 'task_1' && round.report),
          "the worker's full report to be saved in history"
        )
        assert.deepEqual([kept.round, kept.report?.text, kept.report?.missing, kept.report?.path], [1, text, false, file])
        assert.equal(readFileSync(file, 'utf8'), text, "the agent's file is only read")

        // The review starts with the spec's Reviewer line, and its pick is kept under round 1.
        await refreshUntil(worker, () => (reviewStarted(worker).length ? true : undefined), 'the round 1 review to start')
        const review = await refreshUntil(
          worker,
          () => historyOf(dir, 'agent-a-ship-it')?.linked?.find((entry) => entry.kind === 'review'),
          'the round 1 review to be recorded in history'
        )
        assert.deepEqual([review.key, review.round, review.picked?.agent, review.picked?.how], ['spec:agent-b-review-ship-it', 1, 'agent-b', { by: 'line', line: 'Reviewer' }])
        // The review spec names the report file the worker saved, at the absolute path it gave, so the reviewer reads it.
        assert.ok(readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it.md'), 'utf8').includes(`- The worker's full report file: \`${file}\` (read-only;`))

        // The agent's folder is cleaned: Full report still reads the copy.
        rmSync(file)
        const full = (await worker.request('task.fullReport', { key: 'spec:agent-a-ship-it', taskId: 'task_1' })) as { text: string | null; info: { missing: boolean } }
        assert.deepEqual([full.text, full.info.missing], [text, false])

        // The reviewer reports with a report file that is already gone: the history notes it.
        const reviewTask = fake.tasks.find((task) => task.id === review.taskId) as OrcaTaskRow
        Object.assign(reviewTask, {
          status: 'completed',
          completed_at: '2026-11-09 10:00:00',
          result: JSON.stringify({ outcome: 'succeeded', subject: 'Approve: ship it', body: 'Fine.', filesModified: [], reportPath: join(scratch, 'review-ship-it.md') })
        })
        boardSees(bin, fake.tasks)
        sendMail(bin, { type: 'worker_done', subject: 'Approve: ship it', payload: { taskId: reviewTask.id, dispatchId: `ctx_${reviewTask.id}`, outcome: 'succeeded' } })
        const gone = await refreshUntil(
          worker,
          () => historyOf(dir, 'agent-a-ship-it')?.linked?.find((entry) => entry.kind === 'review' && entry.report)?.report,
          'the missing review report to be recorded in history'
        )
        assert.deepEqual([gone.missing, gone.text], [true, null])
        await waitFor(() => worker.logs.find((line) => line.includes('was gone when the agent reported')), WAIT_MS, 'the missing report to be logged')
        assert.ok(worker.logs.some((line) => line.includes('was gone when the agent reported')))
        // The review's own card reads its report through the card it belongs to.
        const reviewFull = (await worker.request('task.fullReport', { key: 'spec:agent-b-review-ship-it', taskId: reviewTask.id })) as { text: string | null; info: { missing: boolean } }
        assert.deepEqual([reviewFull.text, reviewFull.info.missing], [null, true])

        // The details carry what the history keeps, without the text; History says how the reviewer was picked.
        const detail = ((await worker.request('board.item', { key: 'spec:agent-a-ship-it' })) as { item: BoardItem }).item
        const info = detail.rounds?.[0].fullReport
        assert.deepEqual(info && { ...info, savedAt: '' }, { path: file, savedAt: '', missing: false, cut: false })
        assert.equal(detail.reviewTasks?.[0].rounds?.at(-1)?.fullReport?.missing, true)
        const steps = historySteps(detail, [{ id: 'agent-a', name: 'Agent A' }, AGENT_B] as Agent[])
        assert.equal(steps.find((step) => step.title.startsWith('Review started'))?.by, 'Agent B · Reviewer line')

        assert.deepEqual(
          [reviewStarted(worker).length, fake.tasks.slice(1).map((task) => task.id)],
          [1, [review.taskId]],
          'one review start notice and one started task for the recorded round 1 review'
        )
      }, () => removeTempFolder(scratch))
    },
    { board: { picker: 'lead', lead: 'agent-a' }, agents: [AGENT_B] }
  ))

test("a report whose file the board could not keep still tells the review where it is", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      // The file the report names is already gone when the board looks, and no mail reached it: the round keeps no copy.
      const file = join(dir, 'agent-run', 'report-ship-it.md')
      const round1: OrcaTaskRow = Object.assign(shippedTask('task_1', '2026-11-09 08:00:00'), {
        completed_at: '2026-11-09 09:00:00',
        result: JSON.stringify({ outcome: 'succeeded', subject: 'Shipped it', body: 'The full report is in report-ship-it.md.', filesModified: [], reportPath: file })
      })
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      await refreshUntil(worker, () => (reviewStarted(worker).length ? true : undefined), 'the round 1 review to start')
      assert.equal(historyOf(dir, 'agent-a-ship-it')?.rounds.find((round) => round.taskId === 'task_1')?.report, undefined, 'the board kept no copy of the report')
      assert.ok(
        readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it.md'), 'utf8').includes(`- The worker's full report file: \`${file}\` (read-only; the board kept no copy of it, so it may be gone; when it is there, it holds the evidence the report's excerpt leaves out).`),
        'the review names the file the report named and says it may be gone, so the reviewer does not look in the worktree'
      )
    },
    { board: { picker: 'lead', lead: 'agent-a' }, agents: [AGENT_B] }
  ))

test('Full report for the card is built once its work and review are finished, and the request refuses a card still working', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED, 'agent-b-review-ship-it.md': reviewSpec(1) },
    async ({ bin, fake, worker }) => {
      const round1: OrcaTaskRow = Object.assign(shippedTask('task_1', '2026-11-09 08:00:00'), {
        completed_at: '2026-11-09 09:00:00',
        result: JSON.stringify({ outcome: 'succeeded', subject: 'Shipped it', body: 'Short.', filesModified: [] })
      })
      const review: OrcaTaskRow = Object.assign(
        { id: 'task_2', spec: reviewSpec(1), status: 'completed', task_title: 'Agent B: Review — Ship it', created_at: '2026-11-09 09:10:00' },
        { completed_at: '2026-11-09 09:30:00', result: JSON.stringify({ outcome: 'succeeded', subject: 'Approve: ship it', body: 'Fine.', filesModified: [] }) }
      )
      fake.tasks.push(round1, review)
      boardSees(bin, fake.tasks)
      const card = await shipItCard(worker)
      assert.equal(card?.reviewer?.status, 'completed')

      const answer = (await worker.request('task.cardReport', { key: 'spec:agent-a-ship-it' })) as { markdown: string; builtAt: string }
      assert.match(answer.markdown, /^# Ship it\n\n\*\*Outcome:\*\* Approved: waits for Approve & merge/)
      assert.match(answer.markdown, /### Round 1 · Agent A · succeeded\n\n\*\*Report:\*\* Shipped it/)
      assert.match(answer.markdown, /#### Review of round 1 · Agent B · Approve\n\n\*\*Review:\*\* Approve: ship it/)
      assert.ok(Number.isFinite(Date.parse(answer.builtAt)), 'it says when the board built it')

      // A round that still works has no Full report, and the request says why.
      Object.assign(round1, { status: 'dispatched', completed_at: null, result: null })
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await assert.rejects(() => worker.request('task.cardReport', { key: 'spec:agent-a-ship-it' }), /still working on round 1/)
    },
    { board: { picker: 'lead', lead: 'agent-a', reviews: 'ask' }, agents: [AGENT_B] }
  ))

test("a report the mail did not save is saved by the next pass, a later round is the card's assignee, and a relative report path is read in the task's worktree", () => {
  const started = `${HEAD}# Task: Ship it\n\n**Priority:** P1\n**Branch:** orchestra/agent-a-ship-it\n\nShip it.\n`
  return withBoard(
    { 'agent-a-ship-it.md': started },
    async ({ dir, bin, fake, worker }) => {
      const scratch = mkdtempSync(join(tmpdir(), 'orchestra-agent-'))
      return runWithCleanup(async () => {
        // Round 1 reports with a report file, but no mail reaches the board (an Orca restart in between): the pass
        // after the next load saves it.
        const file = join(scratch, 'report.md')
        writeFileSync(file, '# Round 1\n')
        const round1: OrcaTaskRow = Object.assign(shippedTask('task_1', '2026-11-09 08:00:00'), {
          spec: started,
          completed_at: '2026-11-09 09:00:00',
          result: JSON.stringify({ outcome: 'succeeded', subject: 'Shipped it', body: 'Short.', filesModified: [], reportPath: file })
        })
        fake.tasks.push(round1)
        boardSees(bin, [round1])
        await worker.request('board.load', { force: true })
        const kept = await waitFor(() => historyOf(dir, 'agent-a-ship-it')?.rounds.find((round) => round.taskId === 'task_1' && round.report)?.report)
        assert.deepEqual([kept.text, kept.missing], ['# Round 1\n', false])

        // The rework starts the card's assignee again: Jev or the lead was not asked for round 2.
        await worker.request('task.move', { key: 'spec:agent-a-ship-it', to: 'In Progress', note: 'Fix it.' })
        const round2 = historyOf(dir, 'agent-a-ship-it')?.rounds.find((round) => round.taskId === 'task_2')
        assert.deepEqual(round2?.picked?.how, { by: 'assignee' })

        // Round 2 names its report file by a path relative to its worktree, as the agent typed it.
        const worktree = join(scratch, 'wt')
        mkdirSync(join(worktree, 'notes'), { recursive: true })
        writeFileSync(join(worktree, 'notes', 'report.md'), '# Round 2\n')
        fake.worktrees.push({ id: `repo1::${worktree}`, repoId: 'repo1', path: worktree, branch: 'refs/heads/orchestra/agent-a-ship-it' })
        const task2 = fake.tasks.find((task) => task.id === 'task_2') as OrcaTaskRow
        Object.assign(task2, {
          status: 'completed',
          completed_at: '2026-11-09 11:00:00',
          result: JSON.stringify({ outcome: 'succeeded', subject: 'Fixed it', body: 'Short.', filesModified: [], reportPath: 'notes/report.md' })
        })
        boardSees(bin, fake.tasks)
        sendMail(bin, { type: 'worker_done', subject: 'Fixed it', payload: { taskId: 'task_2', dispatchId: 'ctx_task_2', outcome: 'succeeded' } })
        const second = await waitFor(() => historyOf(dir, 'agent-a-ship-it')?.rounds.find((round) => round.taskId === 'task_2' && round.report)?.report)
        assert.deepEqual([second.text, second.path, second.missing], ['# Round 2\n', join(worktree, 'notes', 'report.md'), false])

        const detail = ((await worker.request('board.item', { key: 'spec:agent-a-ship-it' })) as { item: BoardItem }).item
        const steps = historySteps(detail, [{ id: 'agent-a', name: 'Agent A' }] as Agent[])
        assert.equal(steps.find((step) => step.title === 'Started (round 2)')?.by, "Agent A · the card's assignee")
      }, () => removeTempFolder(scratch))
    },
    { board: { branch: 'new' } }
  )
})

test('the board retries an unsaved full report, logs the failure once, and keeps the first saved copy', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      const taskId = 'task_1'
      const key = 'spec:agent-a-ship-it'
      const historyDir = join(dir, 'state', 'history')
      const historyFile = join(historyDir, 'agent-a-ship-it.json')
      const file = join(dir, 'report.md')
      const reportText = '# Report\n\nThe full findings.\n'
      writeFileSync(file, reportText)
      // A file at the history directory path prevents the history write on Windows as well as on Unix.
      writeFileSync(historyDir, 'temporarily blocked')
      fake.tasks.push(Object.assign(shippedTask(taskId, '2026-11-09 08:00:00'), {
        completed_at: '2026-11-09 09:00:00',
        result: JSON.stringify({ outcome: 'succeeded', subject: 'Shipped it', body: 'Short.', filesModified: [], reportPath: file })
      }))
      boardSees(bin, fake.tasks)

      for (let pass = 0; pass < 3; pass += 1) {
        await worker.request('board.load', { force: true })
        await waitForBoardWork()
        assert.equal(worker.logs.filter((line) => line.includes(`(${taskId}) was not kept:`)).length, 1)
        assert.equal(existsSync(historyFile), false)
      }

      rmSync(historyDir)
      await worker.request('board.load', { force: true })
      await waitForBoardWork()
      const saved = historyOf(dir, 'agent-a-ship-it')?.rounds.find((round) => round.taskId === taskId)?.report
      assert.deepEqual([saved?.text, saved?.missing], [reportText, false])

      // Keep the source available and set a known timestamp so even an identical rewrite would be visible.
      const old = new Date('2020-01-01T00:00:00Z')
      utimesSync(historyFile, old, old)
      const savedMtime = statSync(historyFile).mtimeMs
      for (let pass = 0; pass < 2; pass += 1) {
        await worker.request('board.load', { force: true })
        await waitForBoardWork()
        assert.equal(statSync(historyFile).mtimeMs, savedMtime)
      }

      rmSync(file)
      const full = (await worker.request('task.fullReport', { key, taskId })) as { text: string | null; info: { missing: boolean } }
      assert.deepEqual([full.text, full.info.missing], [reportText, false])
    },
    { board: { reviews: 'ask' } }
  ))

test("each start keeps how its worker was picked: your assign follows the spec's rename, and the lead's Assignee line", () =>
  withBoard(
    {
      'unassigned-write-docs.md': '---\n\n# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n',
      'unassigned-plan-it.md': '---\n\n# Task: Plan it\n\n**Priority:** P2\n**Assignee:** agent-b\n\nPlan.\n'
    },
    async ({ dir, bin, fake, worker }) => {
      // You assign before the start: the pick waits in the history, which follows the spec to its new name.
      await worker.request('task.assign', { key: 'spec:unassigned-write-docs', agent: 'agent-b' })
      assert.equal(historyOf(dir, 'unassigned-write-docs'), undefined)
      const assigned = historyOf(dir, 'agent-b-write-docs')?.assigned
      assert.deepEqual(assigned && { ...assigned, at: '' }, { agent: 'agent-b', how: { by: 'person' }, at: '' })
      await worker.request('task.move', { key: 'spec:agent-b-write-docs', to: 'In Progress' })
      const docs = historyOf(dir, 'agent-b-write-docs')?.rounds[0]
      assert.deepEqual([docs?.round, docs?.taskId, docs?.picked?.agent, docs?.picked?.how], [1, 'task_1', 'agent-b', { by: 'person' }])

      // The lead picks through the spec's Assignee line.
      await worker.request('task.move', { key: 'spec:unassigned-plan-it', to: 'In Progress' })
      const plan = historyOf(dir, 'agent-b-plan-it')?.rounds[0]
      assert.deepEqual([plan?.taskId, plan?.picked?.how], ['task_2', { by: 'line', line: 'Assignee' }])
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const detail = ((await worker.request('board.item', { key: 'spec:agent-b-plan-it' })) as { item: BoardItem }).item
      assert.deepEqual(detail.rounds?.map((round) => round.picked?.how), [{ by: 'line', line: 'Assignee' }])
    },
    { board: { picker: 'lead', lead: 'agent-a' }, agents: [AGENT_B] }
  ))

// The lead's triage: Agent A does the task, Agent B reviews it, Agent C is the team's lead.
const AGENT_C = { id: 'agent-c', name: 'Agent C', role: 'Lead', agent: 'claude', active: true }
const AGENT_D = { ...AGENT_A, id: 'agent-d', name: 'Agent D', role: 'Senior Software Engineer' }
const TRIAGE_SPEC = 'agent-c-triage-ship-it-r1.md'
const TWO_FOLLOW_UPS = 'Shipped.\n\n## Follow-ups\n- Retry the upload on a timeout\n- Cache the agent list'
const NO_FOLLOW_UPS = 'Shipped.\n\nFollow-ups: None.'
const triageStarts = (fake: FakeOrca) => fake.starts.filter((args) => /-triage-/.test(specArg(args)))

/** Agent A reported round 1 with `report`; Agent B's review of it finished with `verdict` and `review`. */
async function approvedRound(ctx: { bin: string; fake: FakeOrca; worker: MountedWorker }, report: string, verdict = 'Approve: clean', review = NO_FOLLOW_UPS): Promise<void> {
  const { bin, fake, worker } = ctx
  // Orca names when a task completed; History places each step by it.
  fake.tasks.push(Object.assign(finish(taskA('task_1'), 'feat: ship it', report), { completed_at: '2026-11-09 08:30:00' }))
  boardSees(bin, fake.tasks)
  await worker.request('board.load', { force: true })
  await worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })
  finish(fake.tasks[1], verdict, review)
  boardSees(bin, fake.tasks)
}

/** Run the requested refreshes, draining the fixture's detached work after each one. */
async function settle(worker: MountedWorker, passes = 3): Promise<void> {
  for (let pass = 0; pass < passes; pass += 1) {
    await worker.request('board.load', { force: true })
    await waitForBoardWork()
  }
}

/** With a lead and the triage on, whatever the picker: two follow-ups start one read-only triage in the task's worktree. */
function oneTriage(board: Record<string, unknown>): Promise<void> {
  return withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      await approvedRound(ctx, TWO_FOLLOW_UPS)
      const start = await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
      await startRecorded(dir, fake.tasks[2].id)
      assert.equal(specArg(start), TRIAGE_SPEC)
      assert.equal(flagOf(start, '--worktree'), 'branch:orchestra/agent-a-ship-it', "the task's own worktree, never a new one")
      await waitFor(() => notices(worker).find((message) => message === 'Triage started: Agent C triages "Ship it" (2 items).'))
      const spec = readFileSync(join(dir, 'tasks', TRIAGE_SPEC), 'utf8')
      assert.match(spec, /^# Agent C\n/)
      assert.match(spec, /\n\*\*Triages:\*\* tasks\/agent-a-ship-it\.md \(round 1\)\n/)
      assert.match(spec, /\n1\. \(Agent A, round 1, follow-up\) Retry the upload on a timeout\n2\. \(Agent A, round 1, follow-up\) Cache the agent list\n/)
      assert.match(spec, /### Open cards on the board/)
      assert.match(spec, /### Rejected before\n.*out-of-scope/)
      assert.match(spec, /## Procedure\n/)
      assert.match(spec, /never to review the change again/)
      assert.match(spec, /\n {9}\*\*Start:\*\* manual\n {9}\*\*Follow-up of:\*\* Ship it\n/, 'the lines a follow-up gets, indented so this spec is no follow-up itself')
      assert.ok(!/Review the change on two axes/.test(spec), 'no code review')
      assert.ok(!/^\*\*(Follow-up of|Start|Reviews|Consults):\*\*/m.test(spec))
      await settle(worker)
      assert.equal(triageStarts(fake).length, 1, 'one triage per round')

      // The lead reports: History shows each outcome, and the card waits for the person, ready to merge.
      Object.assign(finish(fake.tasks[2], 'Triaged: 1 task, 1 wontfix', '- [ready-for-agent] Retry on timeout — enhancement — task: Retry the upload on a timeout\n- [wontfix] Cache the list — not worth it'), {
        completed_at: new Date().toISOString().slice(0, 19).replace('T', ' ')
      })
      boardSees(bin, fake.tasks)
      await settle(worker, 2)
      const card = await taskACard(worker)
      assert.equal(card?.column, 'Under Review')
      assert.ok(!card?.review?.verdict, 'the lead decides no verdict')
      const detail = ((await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }).item
      assert.equal(detail.triageTasks?.length, 1)
      const steps = historySteps(detail, [AGENT_A, AGENT_B, AGENT_C].map((agent) => ({ ...agent, team: null, model: null, effort: null, color: '', note: '' })))
      assert.ok(steps.some((step) => step.title === 'Agent C triaged · 2 items: 1 task, 1 wontfix' && step.aside === 'ready to merge'))
      assert.ok(steps.some((step) => step.title.startsWith('Handoff') && step.aside === '2 follow-ups'))
      assert.equal(triageStarts(fake).length, 1)
      assert.ok(!/^(Merged|Approved|Changes requested) — /m.test(readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')), 'nothing is decided for the person')
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { reviews: 'ask', reviewRounds: 1, ...board }, runs: [ROUND_1_RUN] }
  )
}

test('with a lead and the triage on, an approving review whose report lists two follow-ups starts one triage by the lead (picker Me, no Jev key)', () => oneTriage({ picker: 'me', lead: 'agent-c' }))

test("with Jev as the picker and a lead chosen, an approving review with follow-ups starts the lead's triage", () => oneTriage({ picker: 'jev', lead: 'agent-c' }))

test("a started triage's spec names the full report file the board kept, under the worker's latest report", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      const scratch = mkdtempSync(join(tmpdir(), 'orchestra-agent-'))
      return runWithCleanup(async () => {
        // The worker reported with a report file the board keeps, and follow-ups for the lead's triage.
        const file = join(scratch, 'report-ship-it.md')
        writeFileSync(file, '# Ship it\n\nThe evidence the excerpt leaves out.\n')
        const round1: OrcaTaskRow = Object.assign(finish(taskA('task_1'), 'feat: ship it', TWO_FOLLOW_UPS), {
          completed_at: '2026-11-09 08:30:00',
          result: JSON.stringify({ outcome: 'succeeded', subject: 'feat: ship it', body: TWO_FOLLOW_UPS, filesModified: [], reportPath: file })
        })
        fake.tasks.push(round1)
        boardSees(bin, fake.tasks)
        await worker.request('board.load', { force: true })
        const kept = await refreshUntil(worker, () => historyOf(dir, 'agent-a-ship-it')?.rounds.find((round) => round.taskId === 'task_1' && round.report)?.report, "the worker's full report to be saved in history")
        assert.deepEqual([kept.path, kept.missing], [file, false])
        // Agent B approves the round, and its follow-ups start the lead's triage.
        await worker.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })
        finish(fake.tasks[1], 'Approve: clean', NO_FOLLOW_UPS)
        boardSees(bin, fake.tasks)
        await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined), 'the lead to start triage')
        const spec = readFileSync(join(dir, 'tasks', TRIAGE_SPEC), 'utf8')
        const reportAt = spec.indexOf("- Agent A's latest report (round 1): **feat: ship it**")
        const line = `- The worker's full report file: \`${file}\` (read-only; it is the Markdown the worker wrote, and it holds the evidence the report's excerpt leaves out).`
        const lineAt = spec.indexOf(line)
        assert.ok(reportAt >= 0, "the triage holds the worker's latest report")
        assert.ok(lineAt > reportAt, 'the line names the file under that report')
        assert.ok(!/\n#{2,3} /.test(spec.slice(reportAt, lineAt)), 'nothing comes between the report and its line')
      }, () => removeTempFolder(scratch))
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { reviews: 'ask', reviewRounds: 1, picker: 'me', lead: 'agent-c' }, runs: [ROUND_1_RUN] }
  ))

/** No triage starts, and the card waits for the person as before. */
function noTriage(board: Record<string, unknown>, report: string, review = NO_FOLLOW_UPS): Promise<void> {
  return withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      await approvedRound(ctx, report, 'Approve: clean', review)
      await settle(worker)
      assert.equal(triageStarts(fake).length, 0)
      assert.ok(!readdirSync(join(dir, 'tasks')).some((name) => name.includes('-triage-')))
      const card = await taskACard(worker)
      assert.deepEqual([card?.column, card?.state], ['Under Review', 'reviewed'])
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', reviews: 'ask', reviewRounds: 1, ...board }, runs: [ROUND_1_RUN] }
  )
}

test('an approving review with no follow-ups and no advisory findings starts no triage, and the card goes to the person', () => noTriage({ lead: 'agent-c' }, NO_FOLLOW_UPS))

test('without a lead, or with the triage off, an approving review with follow-ups goes straight to the person', async () => {
  await noTriage({ lead: null }, TWO_FOLLOW_UPS)
  await noTriage({ lead: 'agent-c', leadTriage: false }, TWO_FOLLOW_UPS, 'Fine.\n\n- [standards] low · src/x.ts:1 · a name')
})

function approveDuringSendBackPass(via: 'review' | 'triage'): Promise<void> {
  const specs: Record<string, string> = {}
  const tasks: OrcaTaskRow[] = []
  function reportedSpec(name: string, spec: string, subject: string, body: string): void {
    specs[`${name}.md`] = spec
    tasks.push(finish({ id: `task_${tasks.length + 1}`, spec, status: 'completed', created_at: '2026-11-09 08:00:00' }, subject, body))
  }
  for (const [slug, title] of [['alpha', 'Alpha'], ['beta', 'Beta']]) {
    reportedSpec(`agent-a-${slug}`, `# Agent A\n\n---\n\n# Task: ${title}\n\n**Priority:** P1\n\nBuild it.\n`, 'Implemented', 'The work is done.')
    reportedSpec(
      `agent-b-review-${slug}`,
      `# Agent B\n\n---\n\n# Task: Review ${title}\n\n**Reviews:** tasks/agent-a-${slug}.md (round 1)\n\nReview it.\n`,
      via === 'review' ? 'Request changes' : 'Approve',
      via === 'review' ? 'Handle the empty input.' : NO_FOLLOW_UPS
    )
    if (via === 'triage') {
      reportedSpec(
        `agent-c-triage-${slug}`,
        `# Agent C\n\n---\n\n# Task: Triage ${title}\n\n**Triages:** tasks/agent-a-${slug}.md (round 1)\n\nTriage it.\n`,
        'Triaged',
        '- [blocks] Handle the empty input'
      )
    }
  }

  return withBoard(
    specs,
    async ({ dir, bin, fake, worker }) => {
      const release = deferred()
      const boardOrca = fixtureLists(bin)
      let lastReadAt = Date.now()
      setBoardOrca((args) => {
        if (args[1] === 'run-list') lastReadAt = Date.now()
        return boardOrca(args)
      })
      const lastReviewLine = () => reviewLinesOf(readFileSync(join(dir, 'tasks', 'agent-a-beta.md'), 'utf8')).at(-1) ?? ''
      const noticePrefix = via === 'review' ? 'Review sent back by itself:' : "Sent back for what the lead's triage says blocks the merge"
      try {
        // The pass has both cards when its first send-back reaches Orca. Let the approval finish before it can continue.
        fake.holds['orchestration worker-start'] = release.promise
        boardSees(bin, fake.tasks)
        const start = await refreshUntil(worker, () => fake.starts[0], 'the first send-back to reach Orca')
        assert.equal(specArg(start), 'agent-a-alpha.md')
        await worker.request('task.move', { key: 'spec:agent-a-beta', to: 'Done', verdict: 'Approved' })
        const approval = lastReviewLine()
        assert.match(approval, /^Approved — /)
        release.resolve()

        // The send-back notice is posted after the loop has handled both cards.
        await waitFor(() => notices(worker).find((message) => message.startsWith(noticePrefix)))
        assert.equal(lastReviewLine(), approval)
        assert.deepEqual(fake.starts.map(specArg), ['agent-a-alpha.md'])
        // Give the file watcher and the follow-on passes time to finish reading without asking for any more reads.
        await waitFor(() => Date.now() - lastReadAt >= 2_000 || undefined)
        assert.deepEqual(fake.starts.map(specArg), ['agent-a-alpha.md'])
      } finally {
        release.resolve()
      }
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { reviews: 'ask', reviewRounds: 1, lead: 'agent-c' }, tasks }
  )
}

test('an approval made during the review send-back pass is kept and its rework does not start', () => approveDuringSendBackPass('review'))
test('an approval made during the triage send-back pass is kept and its rework does not start', () => approveDuringSendBackPass('triage'))

test("a blocking item goes back to the worker with the lead's reasons, using no review round, and the fix's review starts by itself and names the items", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      // Review rounds 1 and Start reviews on ask: the review approves, and the lead's triage blocks.
      await approvedRound(ctx, TWO_FOLLOW_UPS)
      await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
      await startRecorded(dir, fake.tasks[2].id)
      finish(fake.tasks[2], 'Triaged: 1 blocker, 1 task', '- [blocks] Retry on timeout — bug: the upload hangs, AC 3 fails\n- [ready-for-agent] Cache the list — task: Cache the agent list')
      boardSees(bin, fake.tasks)
      // The board starts Agent A with the lead's note, by itself.
      await refreshUntil(worker, () => fake.tasks.length === 4 || undefined)
      await startRecorded(dir, fake.tasks[3].id)
      assert.equal(specArg(fake.starts.at(-1) as string[]), 'agent-a-ship-it.md')
      assert.match(spec(), /\nChanges requested — .+ \(Agent C via Orchestra Board\)\. Agent C's triage of round 1: these items block the merge\.\n {2}1\. Retry on timeout — bug: the upload hangs, AC 3 fails\nRework — .+ \(Agent C via Orchestra Board\)\. Agent A continues/)
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith("Sent back for what the lead's triage says blocks the merge")))
      assert.match(notice, /using no review round; the fix is reviewed/)
      // Agent A reports the fix: its review starts by itself with Agent B, though Start reviews asks and the review round is left unused.
      finish(fake.tasks[3], 'fix: retry on timeout')
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => fake.starts.find((args) => specArg(args) === 'agent-b-review-ship-it-r2.md'))
      const reviewSpec = readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it-r2.md'), 'utf8')
      assert.match(reviewSpec, /^# Agent B\n/)
      assert.match(reviewSpec, /\n## What this round had to fix\nAgent C's triage of round 1 found these items block the merge, .*Check each one against the change/)
      assert.match(reviewSpec, /\n1\. Retry on timeout — bug: the upload hangs, AC 3 fails\n/)
      const result = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(result.ok)
      const card = result.snapshot.items.find((item) => item.key === TASK_A_KEY)
      assert.ok(card && !roundsUsedHold(card, result.snapshot.board.reviewRounds), 'the fix is not held')
      assert.equal(triageStarts(fake).length, 1)
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

test("after the lead is renamed, the fix's review brief names the lead's current name", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      // Review rounds 1 and Start reviews on ask: the review approves, and the lead's triage blocks.
      await approvedRound(ctx, TWO_FOLLOW_UPS)
      await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
      await startRecorded(dir, fake.tasks[2].id)
      finish(fake.tasks[2], 'Triaged: 1 blocker', '- [blocks] Retry on timeout — bug: the upload hangs, AC 3 fails')
      boardSees(bin, fake.tasks)
      // The board sends the card back with the lead's note, and Agent A reports the fix.
      await refreshUntil(worker, () => fake.tasks.length === 4 || undefined)
      await startRecorded(dir, fake.tasks[3].id)
      // Agent C is renamed Agent D between the send-back and the fix's review.
      const team = (await worker.request('team.load')) as TeamState
      const lead = team.config.agents.find((agent) => agent.id === 'agent-c') as Agent
      const state = await waitForAgentRename(
        () => worker.request('team.saveAgent', { agent: { ...lead, name: 'Agent D' }, prompt: '# Agent D\nYou lead.\n', create: false }) as Promise<TeamState>,
        "the board to accept the lead's rename to Agent D"
      )
      assert.deepEqual(state.config.renamed, { 'agent-c': 'agent-d' })
      finish(fake.tasks[3], 'fix: retry on timeout')
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => fake.starts.find((args) => specArg(args) === 'agent-b-review-ship-it-r2.md'))
      const reviewSpec = readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it-r2.md'), 'utf8')
      assert.match(reviewSpec, /\n## What this round had to fix\nAgent D's triage of round 1 found these items block the merge, .*Check each one against the change/)
      assert.match(reviewSpec, /\n1\. Retry on timeout — bug: the upload hangs, AC 3 fails\n/)
      // The lines the board signed keep the name they were signed with, as the card's record.
      assert.match(readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8'), /\(Agent C via Orchestra Board\)\. Agent C's triage of round 1: these items block the merge\./)
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

test("a triage send-back planned from an older read credits the person when their pair is already written", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      await approvedRound(ctx, TWO_FOLLOW_UPS)
      const triage = await refreshUntil(worker, () => fake.tasks[2], 'the triage to start')
      await startRecorded(dir, triage.id)
      const body = '- [blocks] Retry on timeout — bug: the upload hangs'
      finish(triage, 'Triaged: 1 blocker', body)
      const note = triageHandbackNote({ lead: AGENT_C.name, round: 1, blocks: parseTriage(body).items })
      await startsPersonsSendBackFromOlderRead(ctx, triage.id, note, "Sent back for what the lead's triage says blocks the merge")
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

// The lead's triage hand-back whose start failed: the pair is written, and the card is in the snapshot's
// pendingSendBacks as a review's hand-back is, so Next step says the board starts the worker.

const BLOCKS_BODY = '- [blocks] Retry on timeout — bug: the upload hangs, AC 3 fails'
const BLOCKS = parseTriage(BLOCKS_BODY).items
const TRIAGE_BOARD = { picker: 'me' as const, lead: 'agent-c', reviews: 'ask' as const, reviewRounds: 1 }
/** A review or triage spec of Agent B or Agent C, linked to Ship it's spec at `round`. */
const handBackSpec = (field: 'Reviews' | 'Triages', round: number) =>
  `# Agent ${field === 'Reviews' ? 'B' : 'C'}\n\n---\n\n# Task: ${field === 'Reviews' ? 'Review' : 'Triage'} — Ship it\n\n**Priority:** P1\n**${field}:** tasks/agent-a-ship-it.md (round ${round})\n\nRead it.\n`
/** The review and triage spec files of round `n` of Ship it, which the reader links to the card by name. */
const roundSpecs = (n: number): Record<string, string> => ({
  [`agent-b-review-ship-it-r${n}.md`]: handBackSpec('Reviews', n),
  [`agent-c-triage-ship-it-r${n}.md`]: handBackSpec('Triages', n)
})
/** Agent B's approving review and Agent C's blocking triage of round `n` of Ship it. */
const roundTasks = (n: number): OrcaTaskRow[] => [
  finish({ id: `review_${n}`, spec: handBackSpec('Reviews', n), status: 'completed', task_title: 'Agent B: Review — Ship it', created_at: `2026-11-09 1${n}:00:00` }, 'Approve: clean', NO_FOLLOW_UPS),
  finish({ id: `triage_${n}`, spec: handBackSpec('Triages', n), status: 'completed', task_title: 'Agent C: Triage — Ship it', created_at: `2026-11-09 1${n}:30:00` }, 'Triaged: 1 blocker', BLOCKS_BODY)
]
/** The spec's text with a hand-back pair appended, as the board writes one. */
const withPair = (spec: string, round: number, minute: string, by: string) =>
  withReviewPair(spec, triageHandbackNote({ lead: AGENT_C.name, round, blocks: BLOCKS }), reworkLine(AGENT_A.name), new Date(`2026-11-09T${minute}:00Z`), by).text

test("the board's send-back for a blocking triage item whose start failed is a pending hand-back: Next step says it is written", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      await approvedRound(ctx, TWO_FOLLOW_UPS)
      await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
      await startRecorded(dir, fake.tasks[2].id)
      // Orca refuses the start of the send-back: its pair is written, and only the start is left.
      fake.failStart = 'Orca is not reachable.'
      finish(fake.tasks[2], 'Triaged: 1 blocker', BLOCKS_BODY)
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => (handBackPairs(spec()).length >= 2 ? true : undefined), "the board's hand-back pair")
      const { snapshot, step } = await cardStep(worker)
      assert.deepEqual(snapshot.pendingSendBacks, [TASK_A_KEY], 'the snapshot names the pending triage hand-back')
      assert.equal(step?.case, 'sends-back')
      assert.equal(step?.waiter, 'board')
      assert.equal(step?.text, 'The send-back to Agent A is written; the board starts Agent A on it by itself.')
      assert.equal(snapshot.items.find((item) => item.key === TASK_A_KEY)?.column, 'Under Review')
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: TRIAGE_BOARD, runs: [ROUND_1_RUN] }
  ))

test("once the retried start of the board's triage send-back succeeds, the card leaves pendingSendBacks and its Review holds one pair", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
      await approvedRound(ctx, TWO_FOLLOW_UPS)
      await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
      await startRecorded(dir, fake.tasks[2].id)
      fake.failStart = 'Orca is not reachable.'
      finish(fake.tasks[2], 'Triaged: 1 blocker', BLOCKS_BODY)
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => (handBackPairs(spec()).length >= 2 ? true : undefined), "the board's hand-back pair")
      assert.deepEqual((await cardStep(worker)).snapshot.pendingSendBacks, [TASK_A_KEY])
      // Orca answers again: a later refresh starts Agent A on the pair as it is.
      fake.failStart = undefined
      const started = await refreshUntil(worker, () => (fake.tasks.length === 4 ? fake.tasks[3] : undefined), 'the retried start')
      await startRecorded(dir, started.id)
      boardSees(bin, fake.tasks)
      assert.equal(specArg(fake.starts.at(-1) as string[]), 'agent-a-ship-it.md')
      const { snapshot, step } = await cardStep(worker)
      assert.deepEqual(snapshot.pendingSendBacks, [], 'the start happened: nothing is pending')
      assert.equal(step?.case, 'working')
      assert.deepEqual(handBackPairs(spec()).map((line) => line.split(' — ')[0]), ['Changes requested', 'Rework'], 'one pair for the triage send-back')
      assert.match(spec(), /\(Agent C via Orchestra Board\)\. Agent C's triage of round 1: these items block the merge\./)
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: TRIAGE_BOARD, runs: [ROUND_1_RUN] }
  ))

test("after the board's one send-back for an earlier triage, the person's Send back with the lead's reasons whose start failed is pending, not a wait for you", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, ...roundSpecs(1), ...roundSpecs(2) },
    async ({ dir, bin, fake, worker }) => {
      // Round 1's pair is the board's send-back for triage 1; round 2's is the person's, for triage 2, written and not started.
      const roundOne = withPair(TASK_A, 1, '10:00', boardAuthor(AGENT_C))
      const spec = withPair(roundOne, 2, '11:00', PERSON_AUTHOR)
      writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), spec)
      fake.tasks.push(
        finish({ id: 'task_1', spec: TASK_A, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }, 'feat: ship it'),
        finish({ id: 'task_2', spec: roundOne, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 10:00:00' }, 'fix: ship it'),
        ...roundTasks(1),
        ...roundTasks(2)
      )
      boardSees(bin, fake.tasks)
      const { snapshot, item, step } = await cardStep(worker)
      assert.equal(item.column, 'Under Review')
      assert.equal(item.olderTaskIds.length, 1, 'the card is at round 2')
      assert.deepEqual(snapshot.pendingSendBacks, [TASK_A_KEY], "the person's triage hand-back is pending")
      assert.equal(step?.case, 'sends-back')
      assert.equal(step?.text, 'The send-back to Agent A is written; the board starts Agent A on it by itself.')
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: TRIAGE_BOARD, failStart: 'Orca is not reachable.' }
  ))

test("the person's Send back with the lead's reasons on a triage that changed the worktree is pending too: Next step says the board starts Agent A", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, ...roundSpecs(1) },
    async ({ dir, bin, fake, worker }) => {
      const spec = withPair(TASK_A, 1, '10:00', PERSON_AUTHOR)
      writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), spec)
      fake.tasks.push(
        finish({ id: 'task_1', spec: TASK_A, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }, 'feat: ship it'),
        ...roundTasks(1)
      )
      boardSees(bin, fake.tasks)
      // The lead tidied the commit: the triage changed the task's worktree, and the person sent it back anyway.
      mkdirSync(join(dir, 'state', 'history'), { recursive: true })
      await recordTriageWorktree(dir, TASK_A_KEY, { key: 'spec:agent-c-triage-ship-it-r1', round: 1, taskId: 'triage_1' }, 'HEAD moved from aaaaaaa to bbbbbbb')
      const { snapshot, step } = await cardStep(worker)
      assert.deepEqual(snapshot.pendingSendBacks, [TASK_A_KEY], "the person's hand-back is pending")
      assert.equal(step?.case, 'sends-back')
      assert.equal(step?.text, 'The send-back to Agent A is written; the board starts Agent A on it by itself.')
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: TRIAGE_BOARD, failStart: 'Orca is not reachable.' }
  ))

test('a blocking triage with no send-back written is not pending: Next step still waits for you when it does', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, ...roundSpecs(1) },
    async ({ dir, bin, fake, worker }) => {
      writeFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), TASK_A)
      fake.tasks.push(
        finish({ id: 'task_1', spec: TASK_A, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }, 'feat: ship it'),
        ...roundTasks(1)
      )
      boardSees(bin, fake.tasks)
      // The triage changed the task's worktree: the board sends nothing back by itself, so no pair is written.
      mkdirSync(join(dir, 'state', 'history'), { recursive: true })
      await recordTriageWorktree(dir, TASK_A_KEY, { key: 'spec:agent-c-triage-ship-it-r1', round: 1, taskId: 'triage_1' }, 'HEAD moved from aaaaaaa to bbbbbbb')
      const { snapshot, step } = await cardStep(worker)
      assert.deepEqual(snapshot.pendingSendBacks, [], 'nothing is written: no hand-back waits for its start')
      assert.equal(step?.case, 'triage-blocks')
      assert.equal(step?.waiter, 'you')
      assert.match(step?.text ?? '', /the triage changed the task's worktree/)
      assert.equal(handBackPairs(readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')).length, 0)
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: TRIAGE_BOARD }
  ))

test('a follow-up from the inbox (Start: manual) stays in Backlog even when Jev is sure, assigned as its Assignee line says; only Start starts it', async () => {
  const jev = clearJev('agent-a')
  try {
    await withBoard(
      {},
      async ({ dir, fake, worker, host }) => {
        const imported = await waitFor(() => notices(worker).find((message) => message.includes('Waiting for your Start:')))
        assert.ok(imported.includes('"Retry the upload" for Agent A') && imported.includes('"Cache the list"'), imported)
        await afterJev(worker, jev.asked)
        await settle(worker)
        assert.equal(fake.starts.length, 0, 'the import, the picker and Jev start nothing')
        assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-retry-the-upload.md', 'unassigned-cache-the-list.md'])
        assert.match(readFileSync(join(dir, 'tasks', 'unassigned-cache-the-list.md'), 'utf8'), /\*\*Start:\*\* manual\n\*\*Follow-up of:\*\* Ship it/, 'a follow-up without a Start line gets one')
        assert.deepEqual(host.data().storage.pickWait ?? {}, {})
        const result = (await worker.request('board.load', { force: true })) as BoardResult
        assert.ok(result.ok)
        const retry = result.snapshot.items.find((item) => item.key === 'spec:agent-a-retry-the-upload')
        assert.deepEqual([retry?.column, retry?.state, retry?.persona, retry?.startManual, retry?.followUpOf, retry?.followUpFrom], ['Backlog', 'not-started', 'agent-a', true, 'Ship it', 'Agent C (agent-c), through inbox/'])
        await worker.request('task.move', { key: 'spec:agent-a-retry-the-upload', to: 'In Progress' })
        assert.deepEqual(fake.starts.map(specArg), ['agent-a-retry-the-upload.md'])
      },
      {
        board: { picker: 'jev' },
        secrets: { jevToken: 'test-token' },
        agents: [AGENT_C],
        inbox: {
          'retry.md': '# Task: Retry the upload\n\n**Priority:** P2\n**From:** agent-c\n**Assignee:** agent-a\n**Start:** manual\n**Follow-up of:** Ship it\n\nRetry it.\n',
          'cache.md': '# Task: Cache the list\n\n**Priority:** P3\n**From:** agent-c\n**Follow-up of:** Ship it\n\nCache it.\n'
        }
      }
    )
  } finally {
    jev.restore()
  }
})

test('a follow-up whose Depends on is Done still waits for Start', () =>
  withBoard(
    {
      'agent-a-design-the-schema.md': `${HEAD}${DONE_SCHEMA.slice('---\n\n'.length)}`,
      'agent-a-build-it.md': `${HEAD}# Task: Build it\n\n**Priority:** P2\n**Depends on:** Design the schema\n**Start:** manual\n**Follow-up of:** Design the schema\n\nBuild it.\n`
    },
    async ({ fake, worker }) => {
      await settle(worker)
      assert.equal(fake.starts.length, 0)
    }
  ))

test('a triage leaves the task branch at the same commit and its worktree as git status showed it, and Closed closes its session with the card', () => {
  let wt = ''
  const ship = `${HEAD}# Task: Ship it\n\n**Priority:** P1\n**Reviewer:** agent-b\n**Branch:** orchestra/agent-a-ship-it\n\nShip it.\n`
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': ship },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      writeFileSync(join(wt, 'notes.txt'), 'left by the worker\n')
      const before = { head: String(git(wt, 'rev-parse', 'HEAD')).trim(), status: String(git(wt, 'status', '--porcelain')).trimEnd() }
      fake.tasks.push(finish({ id: 'task_1', spec: ship, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }, 'feat: ship it', TWO_FOLLOW_UPS))
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await worker.request('task.review', { key: SHIP_KEY, reviewer: 'agent-b' })
      finish(fake.tasks[1], 'Approve: clean', NO_FOLLOW_UPS)
      boardSees(bin, fake.tasks)
      const start = await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined), 'the lead to start triage')
      assert.equal(flagOf(start, '--worktree'), 'branch:orchestra/agent-a-ship-it')
      const run = await refreshUntil(worker, async () => (await readRuns(dir)).find((entry) => entry.kind === 'triage'), 'the triage run to be recorded')
      assert.deepEqual(run.before, before, 'the board keeps HEAD and git status as the lead found them')
      assert.match(readFileSync(join(dir, 'tasks', 'agent-c-triage-ship-it-r1.md'), 'utf8'), new RegExp(`You start in the task's worktree, \`${wt.replace(/[\\.]/g, '\\$&')}\`, on \`orchestra/agent-a-ship-it\`, made from \`main\``))
      finish(fake.tasks[2], 'Triaged: 1 task', '- [ready-for-agent] Retry — task: Retry the upload')
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => historyOf(dir, 'agent-a-ship-it')?.linked?.find((entry) => entry.taskId === run.taskId)?.worktree, 'the triage worktree comparison to be saved in the card history')
      assert.deepEqual({ head: String(git(wt, 'rev-parse', 'HEAD')).trim(), status: String(git(wt, 'status', '--porcelain')).trimEnd() }, before)
      // The triage's session belongs to the card: Closed closes it with the work's and the review's.
      fake.workers.push(retained('task_1'), retained('task_2'), retained('task_3'))
      boardSeesWorkers(bin, fake.workers)
      await worker.request('task.move', { key: SHIP_KEY, to: 'Done', verdict: 'Closed' })
      await refreshUntil(worker, () => allReleased(fake, ['task_1', 'task_2', 'task_3']), 'Closed to release the work, review and triage sessions')
      assert.deepEqual(workerState(fake), { task_1: 'released', task_2: 'released', task_3: 'released' })
    },
    { git: true, agents: [AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 } }
  ), () => removeTempFolder(wt))
})

test('a report whose body is three sentences, with its Follow-ups in the saved full report, still starts the triage', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      mkdirSync(join(dir, 'state', 'history'), { recursive: true })
      const report = { path: join(dir, 'report.md'), savedAt: new Date().toISOString(), missing: false, cut: false, text: '# Report\n\n## Follow-ups\n- Retry the upload on a timeout\n- Cache the agent list\n' }
      writeFileSync(join(dir, 'state', 'history', 'agent-a-ship-it.json'), JSON.stringify({ version: 1, savedAt: new Date().toISOString(), rounds: [{ round: 1, taskId: 'task_1', commits: [], report }] }))
      await approvedRound(ctx, 'I shipped it. The upload is slow. What is left: a retry.')
      const start = await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
      await startRecorded(dir, fake.tasks[2].id)
      assert.equal(specArg(start), TRIAGE_SPEC)
      assert.match(readFileSync(join(dir, 'tasks', TRIAGE_SPEC), 'utf8'), /\n1\. \(Agent A, round 1, follow-up\) Retry the upload on a timeout\n/)
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

test("a triage that changes the task's worktree is caught when it ends, though no item blocks: History and the Merge section say so, once", () => {
  let wt = ''
  const ship = `${HEAD}# Task: Ship it\n\n**Priority:** P1\n**Reviewer:** agent-b\n**Branch:** orchestra/agent-a-ship-it\n\nShip it.\n`
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': ship },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipWorktree(repo, fake)
      fake.tasks.push(Object.assign(finish({ id: 'task_1', spec: ship, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }, 'feat: ship it', TWO_FOLLOW_UPS), { completed_at: '2026-11-09 08:30:00' }))
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await worker.request('task.review', { key: SHIP_KEY, reviewer: 'agent-b' })
      finish(fake.tasks[1], 'Approve: clean', NO_FOLLOW_UPS)
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
      await startRecorded(dir, fake.tasks[2].id)
      // The lead ignores "read-only" and tidies the commit.
      writeFileSync(join(wt, 'README.md'), '# Repo, tidied by the lead\n')
      git(wt, 'commit', '-q', '--amend', '-am', 'ship it, tidied')
      Object.assign(finish(fake.tasks[2], 'Triaged: 1 task', '- [ready-for-agent] Retry — task: Retry the upload'), { completed_at: new Date().toISOString().slice(0, 19).replace('T', ' ') })
      boardSees(bin, fake.tasks)
      const said = await refreshUntil(worker, () => notices(worker).find((message) => message.includes('changed the task\'s worktree')))
      assert.match(said, /^The lead's triage of "Ship it" changed the task's worktree \(HEAD moved from [0-9a-f]{7} to [0-9a-f]{7}\)\./)
      const detail = ((await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }).item
      assert.match(detail.triageTasks?.[0].rounds?.at(-1)?.worktreeChanged ?? '', /^HEAD moved from /)
      await settle(worker)
      assert.equal(notices(worker).filter((message) => message.includes("changed the task's worktree")).length, 1, 'said once')
      assert.ok(!/Changes requested/.test(readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')))
    },
    { git: true, agents: [AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 } }
  ), () => removeTempFolder(wt))
})

const FULL_TRIAGE = [
  '- [blocks] Retry on timeout — bug: the upload hangs, AC 3 fails',
  '- [ready-for-agent] Cache the list — task: Cache the agent list',
  '- [needs-info] Quota — What is the provider quota per minute?'
].join('\n')

function finishPointerTriage(dir: string, triage: OrcaTaskRow): void {
  const reportPath = join(dir, 'triage-report.md')
  writeFileSync(reportPath, FULL_TRIAGE)
  Object.assign(finish(triage, 'Triaged', 'See the full report.'), {
    completed_at: orcaNow(),
    result: JSON.stringify({ outcome: 'succeeded', subject: 'Triaged', body: 'See the full report.', filesModified: [], reportPath })
  })
}

for (const during of ['missed report saving', 'the wait after report hand-over'] as const) {
  nodeTest(`a pointer-only triage first seen finished during ${during} is told, logged and asked once`, { timeout: 4 * WAIT_MS }, (t) =>
    withBoard(
      { 'agent-a-ship-it.md': TASK_A },
      async (ctx) => {
        const { dir, bin, fake, worker, host } = ctx
        await approvedRound(ctx, TWO_FOLLOW_UPS)
        const triage = await refreshUntil(worker, () => fake.tasks[2], 'the triage task to be created')
        await startRecorded(dir, triage.id)
        await settle(worker, 1)

        const reached = queueGate('the pass to reach the report gate')
        const resume = deferred()
        let held = false
        const holdOnce = async () => {
          if (held) return
          held = true
          reached.open()
          await resume.promise
        }
        const questionsFile = join(dir, 'state', 'questions.json')
        let firstPass: { triaged: number; read: boolean } | undefined
        const writeCards = EventLog.prototype.writeCards
        t.mock.method(EventLog.prototype, 'writeCards', function (this: EventLog, ...args: Parameters<typeof writeCards>) {
          if (held) firstPass ??= { triaged: eventLines(dir).filter((line) => line.type === 'triaged').length, read: JSON.parse(readFileSync(questionsFile, 'utf8')).triages.includes(triage.id) }
          return writeCards.apply(this, args)
        })

        if (during === 'missed report saving') {
          // The earlier work result's new reportPath makes missed-report saving read this card's history.
          // Hold only that file's read, including the named readFile import used by the history reader.
          const workReport = join(dir, 'work-report.md')
          writeFileSync(workReport, TWO_FOLLOW_UPS)
          Object.assign(fake.tasks[0], { result: JSON.stringify({ outcome: 'succeeded', subject: 'feat: ship it', body: TWO_FOLLOW_UPS, filesModified: [], reportPath: workReport }) })
          boardSees(bin, fake.tasks)
          const history = join(dir, 'state', 'history', 'agent-a-ship-it.json')
          const read = fsPromises.readFile
          t.mock.method(fsPromises, 'readFile', async (...args: Parameters<typeof read>) => {
            if (args[0] === history) await holdOnce()
            return read(...args)
          })
          syncBuiltinESMExports()
        } else {
          // Notification reads pending reviews after hand-over, before it observes the log or adds questions.
          const entries = ReviewWait.prototype.entries
          t.mock.method(ReviewWait.prototype, 'entries', async function (this: ReviewWait, folder: string) {
            await holdOnce()
            return entries.call(this, folder)
          })
        }

        try {
          await worker.request('board.load', { force: true })
          await reached.wait()
          finishPointerTriage(dir, triage)
          boardSees(bin, fake.tasks)
          await worker.request('board.load', { force: true })
        } finally {
          resume.resolve()
          await waitForBoardWork().finally(() => {
            t.mock.restoreAll()
            syncBuiltinESMExports()
          })
        }

        await settle(worker)
        assert.deepEqual(firstPass, { triaged: 0, read: false })
        assert.deepEqual(storedQuestions(dir).map((question) => [question.triageTask, question.text]), [[triage.id, 'What is the provider quota per minute?']])
        const summary = '3 items: 1 blocker, 1 task, 1 question'
        assert.deepEqual(eventLines(dir).filter((line) => line.type === 'triaged').map((line) => line.summary), [summary])
        const notices = shown(host).filter((notification) => notification.title === 'Triage finished')
        assert.equal(notices.length, 1)
        assert.ok(notices[0].body.includes(summary))
        assert.ok(!/ready to merge/.test(notices[0].body))
      },
      { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
    ))
}

test('a board read restores a question when a missing full triage report becomes available', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker, host } = ctx
      await approvedRound(ctx, TWO_FOLLOW_UPS)
      const triage = await refreshUntil(worker, () => fake.tasks[2], 'the triage task to be created')
      await startRecorded(dir, triage.id)
      await settle(worker, 1)
      finishPointerTriage(dir, triage)
      const reportPath = join(dir, 'triage-report.md')
      rmSync(reportPath)
      boardSees(bin, fake.tasks)
      await settle(worker, 1)
      assert.deepEqual(storedQuestions(dir), [])
      assert.deepEqual(questionLines(dir), [])

      writeFileSync(reportPath, FULL_TRIAGE)
      boardSees(bin, fake.tasks)
      await settle(worker, 1)
      assert.deepEqual(storedQuestions(dir).map((question) => [question.triageTask, question.text]), [[triage.id, 'What is the provider quota per minute?']])
      assert.equal(questionLines(dir).length, 1)
      const told = shown(host).filter((notification) => notification.title === 'Triage finished')
      await settle(worker)
      assert.equal(storedQuestions(dir).length, 1)
      assert.equal(questionLines(dir).length, 1)
      assert.equal(told.length, 1)
      assert.deepEqual(shown(host).filter((notification) => notification.title === 'Triage finished'), told)
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

test('a triage read with a report that asks nothing adds no question when its report changes', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker, host } = ctx
      await approvedRound(ctx, TWO_FOLLOW_UPS)
      const triage = await refreshUntil(worker, () => fake.tasks[2], 'the triage task to be created')
      await startRecorded(dir, triage.id)
      finishPointerTriage(dir, triage)
      writeFileSync(join(dir, 'triage-report.md'), 'No questions to ask.')
      boardSees(bin, fake.tasks)
      await settle(worker, 1)
      assert.deepEqual(storedQuestions(dir), [])
      const before = shownBodies(host)
      assert.ok(shown(host).some((notification) => notification.title === 'Triage finished'))

      finish(triage, 'Triaged', FULL_TRIAGE)
      boardSees(bin, fake.tasks)
      await settle(worker)
      assert.deepEqual(storedQuestions(dir), [])
      assert.deepEqual(questionLines(dir), [])
      assert.deepEqual(shownBodies(host), before)
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

test("a triage whose Orca report only points to its saved full report is read with the report's items: told, logged, asked and sent back once", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker, host } = ctx
      const scratch = mkdtempSync(join(tmpdir(), 'orchestra-agent-'))
      return runWithCleanup(async () => {
        const spec = () => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
        await approvedRound(ctx, TWO_FOLLOW_UPS)
        await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
        await startRecorded(dir, fake.tasks[2].id)
        // The lead's report body only points to its full report, which holds the items.
        const reportFile = join(scratch, 'triage-ship-it.md')
        writeFileSync(reportFile, `# Triage — Ship it\n\n${FULL_TRIAGE}\n`)
        const gate = deferred()
        fake.holds['orchestration worker-start'] = gate.promise
        try {
          Object.assign(finish(fake.tasks[2], 'Triaged', 'See the full report.'), {
            completed_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
            result: JSON.stringify({ outcome: 'succeeded', subject: 'Triaged', body: 'See the full report.', filesModified: [], reportPath: reportFile })
          })
          boardSees(bin, fake.tasks)
          // The first telling counts the saved report's items, never "ready to merge".
          const line = await refreshUntil(worker, () => eventLines(dir).find((entry) => entry.type === 'triaged'))
          assert.deepEqual([line.summary, line.blocks, line.tasks], ['3 items: 1 blocker, 1 task, 1 question', ['Retry on timeout'], ['Cache the agent list']])
          assert.deepEqual(line.questions.map((question: { text: string }) => question.text), ['What is the provider quota per minute?'])
          await waitFor(() => shown(host).find((notification) => notification.title === 'Triage finished' && /3 items: 1 blocker, 1 task, 1 question; an item blocks the merge/.test(notification.body)))
          await waitFor(() => notices(worker).find((message) => /Agent C triaged · 3 items: 1 blocker, 1 task, 1 question; an item blocks the merge/.test(message)))
          assert.ok(!notices(worker).some((message) => /Agent C triaged · .*ready to merge/.test(message)), 'no ready-to-merge telling')
          assert.equal(eventLines(dir).filter((entry) => entry.type === 'triaged').length, 1, 'one triaged line')
          // The details take the same items: History, its task rows and the Merge section.
          const answer = (await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }
          const detail = answer.item
          const agents = [AGENT_A, AGENT_B, AGENT_C].map((agent) => ({ ...agent, team: null, model: null, effort: null, color: '', note: '' }))
          const steps = historySteps(detail, agents)
          const triagedStep = steps.find((step) => step.title.startsWith('Agent C triaged'))
          assert.equal(triagedStep?.title, 'Agent C triaged · 3 items: 1 blocker, 1 task, 1 question')
          assert.equal(triagedStep?.aside, 'blocks the merge')
          assert.match(triagedStep?.detail ?? '', /- \*\*Blocks this task:\*\* Retry on timeout/)
          assert.ok(!steps.some((step) => /The triage gave no items in the board's format/.test(step.detail)))
          const triageTask = detail.triageTasks?.[0]
          assert.ok(triageTask)
          assert.deepEqual(triageTaskRows(triageTask, detail.followUps ?? []).rows.map((row) => row.title), ['Cache the agent list'])
          assert.deepEqual(cardReviewStatus(detail, detail.triageTasks, { board: { reviewRounds: 1 }, agents, renamed: {} }).triage?.blocks.map((item) => item.text), ['Retry on timeout'])
          // The question only the saved report holds is the lead's question of the card.
          const asked = await waitFor(() => (existsSync(join(dir, 'state', 'questions.json')) ? storedQuestions(dir).find((question) => question.card === TASK_A_KEY) : undefined))
          assert.deepEqual([asked.text, asked.outcome, asked.lead], ['What is the provider quota per minute?', 'needs-info', 'agent-c'])
        } finally {
          gate.resolve()
          delete fake.holds['orchestration worker-start']
        }
        // It goes back to its worker with the lead's reasons, once, though Orca's report named no items.
        await refreshUntil(worker, () => (fake.tasks.length === 4 ? fake.tasks[3] : undefined))
        await startRecorded(dir, fake.tasks[3].id)
        await waitFor(() => notices(worker).find((message) => message.startsWith("Sent back for what the lead's triage says blocks the merge")))
        assert.match(spec(), /\nChanges requested — .+ \(Agent C via Orchestra Board\)\. Agent C's triage of round 1: these items block the merge\.\n {2}1\. Retry on timeout — bug: the upload hangs, AC 3 fails\nRework/)
        await settle(worker)
        assert.equal((spec().match(/^Changes requested — /gm) ?? []).length, 1, 'sent back once')
        assert.equal(triageStarts(fake).length, 1, 'one triage per round')
      }, () => removeTempFolder(scratch))
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

for (const saveBegins of ['before', 'during'] as const) {
  nodeTest(`a triage report save that begins ${saveBegins} the history read reaches the first notice, event, question and send-back`, { timeout: 4 * WAIT_MS }, (t) =>
    withBoard(
      { 'agent-a-ship-it.md': TASK_A },
      async (ctx) => {
        const { dir, bin, fake, worker, host } = ctx
        await approvedRound(ctx, TWO_FOLLOW_UPS)
        const triage = await refreshUntil(worker, () => fake.tasks[2])
        await startRecorded(dir, triage.id)
        boardSees(bin, fake.tasks)
        await settle(worker, 1)

        const reportPath = join(dir, 'triage-report.md')
        const fullReport = `# Triage report\n\n${FULL_TRIAGE}\n\nThis is the lead's full report.\n`
        writeFileSync(reportPath, fullReport)
        const history = join(dir, 'state', 'history', 'agent-a-ship-it.json')
        const captured = queueGate('the hand-over to capture the old history')
        const saved = queueGate('the mail handler to save the report and read the board')
        const resumeRead = deferred()
        const saving = queueGate('the mail handler to reach the history file replacement')
        const resumeSave = deferred()
        const mailReport = () => sendMail(bin, { type: 'worker_done', subject: 'Triaged', body: 'See the full report.', payload: { taskId: triage.id, dispatchId: 'ctx_task_3', outcome: 'succeeded', reportPath } })
        let reads = 0
        const read = fsPromises.readFile
        // Count the hand-over's reads of this file. Other readers also use it to save reports and plan the send-back.
        // Hold the first hand-over read after it captures the old bytes so the mail can overtake it.
        t.mock.method(fsPromises, 'readFile', async (...args: Parameters<typeof read>) => {
          if (args[0] !== history || !new Error().stack?.includes('at handOverTriageReports ') || ++reads !== 1) return read(...args)
          const old = await read(...args)
          captured.open()
          await resumeRead.promise
          return old
        })
        if (saveBegins === 'before') {
          // Start the save before the hand-over, but hold the atomic replacement so the read still sees the old file.
          const replace = fsPromises.rename
          t.mock.method(fsPromises, 'rename', async (...args: Parameters<typeof replace>) => {
            if (args[1] === history) {
              saving.open()
              await resumeSave.promise
            }
            return replace(...args)
          })
        }
        syncBuiltinESMExports()
        try {
          try {
            const lists = fixtureLists(bin)
            setBoardOrca((args, ...rest) => {
              if (args[1] === 'task-list' && historyOf(dir, 'agent-a-ship-it')?.linked?.some((entry) => entry.taskId === triage.id && entry.report?.text === fullReport)) saved.open()
              return lists(args, ...rest)
            })
            if (saveBegins === 'before') {
              mailReport()
              await saving.wait()
            }
            Object.assign(finish(triage, 'Triaged', 'See the full report.'), { completed_at: orcaNow() })
            boardSees(bin, fake.tasks)
            await worker.request('board.load', { force: true })
            await captured.wait()
            if (saveBegins === 'during') mailReport()
            resumeSave.resolve()
            await saved.wait()

            // The worker's hand-over is still paused. The details have to take their triage lines from disk.
            const detail = (await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }
            assert.equal(detail.item.triageTasks?.find((task) => task.taskId === triage.id)?.savedReportText, FULL_TRIAGE)
            const report = (await worker.request('task.fullReport', { key: TASK_A_KEY, taskId: triage.id })) as { text: string | null }
            assert.equal(report.text, fullReport)
          } finally {
            resumeSave.resolve()
            resumeRead.resolve()
            await waitForBoardWork()
          }

          const summary = '3 items: 1 blocker, 1 task, 1 question'
          assert.deepEqual(eventLines(dir).filter((line) => line.type === 'triaged').map((line) => [line.summary, line.blocks]), [[summary, ['Retry on timeout']]])
          const told = shown(host).filter((notification) => notification.title === 'Triage finished')
          assert.deepEqual(told.map((notification) => notification.body.includes(`${summary}; an item blocks the merge`)), [true])
          assert.ok(!notices(worker).some((message) => /Agent C triaged · .*ready to merge/.test(message)))
          assert.deepEqual(storedQuestions(dir).map(({ card, triageTask, lead, outcome, text }) => [card, triageTask, lead, outcome, text]), [
            [TASK_A_KEY, triage.id, 'agent-c', 'needs-info', 'What is the provider quota per minute?']
          ])
          assert.match(taskASpec(dir), /Agent C's triage of round 1: these items block the merge\.\n {2}1\. Retry on timeout — bug: the upload hangs, AC 3 fails/)
          assert.equal(fake.tasks.length, 4, 'the send-back starts one new task')
          assert.equal(reads, 2, 'one overtaken read and one retry')
          await settle(worker)
          assert.equal(reads, 2, 'later board reads reuse the saved triage text')
          const detail = (await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }
          assert.equal(detail.item.triageTasks?.find((task) => task.taskId === triage.id)?.savedReportText, FULL_TRIAGE)
          assert.equal((taskASpec(dir).match(/^Changes requested — /gm) ?? []).length, 1, 'sent back once')
          assert.equal(fake.tasks.length, 4)
        } finally {
          t.mock.restoreAll()
          syncBuiltinESMExports()
        }
      },
      { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
    ))
}

async function prepareSavedTriage(ctx: { dir: string; bin: string; fake: FakeOrca; worker: MountedWorker }): Promise<OrcaTaskRow> {
  const { dir, fake, worker } = ctx
  await approvedRound(ctx, TWO_FOLLOW_UPS)
  const triage = await refreshUntil(worker, () => fake.tasks[2], 'the triage task to be created')
  await startRecorded(dir, triage.id)
  await waitForBoardWork()
  return triage
}

function mockTriageHistoryRead(t: TestContext, history: string | readonly string[], beforeRead: (path: string) => void | Promise<void>): void {
  const histories = typeof history === 'string' ? [history] : history
  const read = fsPromises.readFile
  t.mock.method(fsPromises, 'readFile', async (...args: Parameters<typeof read>) => {
    const [path] = args
    if (typeof path === 'string' && histories.includes(path) && new Error().stack?.includes('at handOverTriageReports ')) await beforeRead(path)
    return read(...args)
  })
  syncBuiltinESMExports()
}

async function assertSavedTriageSendBack(dir: string, fake: FakeOrca, triage: OrcaTaskRow, agent: string): Promise<void> {
  const card = `${agent}-ship-it`
  const spec = readFileSync(join(dir, 'tasks', `${card}.md`), 'utf8')
  assert.match(spec, /Agent C's triage of round 1: these items block the merge\.\n {2}1\. Retry on timeout — bug: the upload hangs, AC 3 fails/)
  assert.equal((spec.match(/^Changes requested — /gm) ?? []).length, 1, 'sent back once')
  assert.equal(fake.tasks.length, 4, 'one rework task started')
  const rework = await startRecorded(dir, fake.tasks[3].id)
  assert.deepEqual([rework.key, rework.agent, rework.kind], [`spec:${card}`, agent, 'work'])
  assert.deepEqual(storedQuestions(dir).map(({ card, triageTask, lead, outcome, text }) => [card, triageTask, lead, outcome, text]), [
    [`spec:${card}`, triage.id, 'agent-c', 'needs-info', 'What is the provider quota per minute?']
  ])
}

nodeTest('a saved triage report reaches the send-back and questions after EBUSY', { timeout: 4 * WAIT_MS }, (t) =>
  withBoard({ 'agent-a-ship-it.md': TASK_A }, async (ctx) => {
    const { dir, bin, fake, worker, host } = ctx
    const triage = await prepareSavedTriage(ctx)
    const history = join(dir, 'state', 'history', 'agent-a-ship-it.json')
    let reads = 0
    mockTriageHistoryRead(t, history, () => {
      if (++reads === 1) throw Object.assign(new Error('EBUSY: reading history'), { code: 'EBUSY' })
    })
    try {
      finishPointerTriage(dir, triage)
      boardSees(bin, fake.tasks)
      await settle(worker, 1)

      assert.ok(reads > 0, 'the hand-over hit the refused read')
      const told = shown(host).filter(({ title }) => title === 'Triage finished')
      assert.deepEqual(told.map(({ body }) => body.includes('3 items: 1 blocker, 1 task, 1 question; an item blocks the merge')), [true])
      await settle(worker)
      await assertSavedTriageSendBack(dir, fake, triage, 'agent-a')
    } finally {
      try {
        await waitForBoardWork()
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
      }
    }
  }, QUESTIONS_TEAM))

nodeTest('a saved triage report reaches the send-back and questions after EIO', { timeout: 4 * WAIT_MS }, (t) =>
  withBoard({ 'agent-a-ship-it.md': TASK_A }, async (ctx) => {
    const { dir, bin, fake, worker } = ctx
    const triage = await prepareSavedTriage(ctx)
    const history = join(dir, 'state', 'history', 'agent-a-ship-it.json')
    let observedPasses = 0
    const readPasses: number[] = []
    // A file watcher can start another pass before a forced refresh drains. Count passes at the log boundary.
    const observe = EventLog.prototype.observe
    t.mock.method(EventLog.prototype, 'observe', function (this: EventLog, ...args: Parameters<typeof observe>) {
      observedPasses++
      return observe.apply(this, args)
    })
    mockTriageHistoryRead(t, history, () => {
      readPasses.push(observedPasses)
      if (readPasses.length <= 2) throw Object.assign(new Error('EIO: reading history'), { code: 'EIO' })
    })
    try {
      finishPointerTriage(dir, triage)
      boardSees(bin, fake.tasks)
      await settle(worker)

      assert.equal(readPasses.length, 3, 'the successful read is reused')
      assert.ok(readPasses[0] < readPasses[1] && readPasses[1] < readPasses[2], 'each read starts in a new pass')
      const failures = worker.logs.filter((line) => line.includes('EIO'))
      assert.equal(failures.length, 1)
      assert.ok(failures[0].includes(history))
      assert.match(failures[0], /Triage.*Ship it/)
      assert.ok(failures[0].includes(triage.id))
      await assertSavedTriageSendBack(dir, fake, triage, 'agent-a')
    } finally {
      try {
        await waitForBoardWork()
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
      }
    }
  }, QUESTIONS_TEAM))

nodeTest('a saved triage report reaches the send-back and questions after rename', { timeout: 4 * WAIT_MS }, (t) =>
  withBoard({ 'agent-a-ship-it.md': TASK_A }, async (ctx) => {
    const { dir, bin, fake, worker } = ctx
    const triage = await prepareSavedTriage(ctx)
    const history = join(dir, 'state', 'history', 'agent-a-ship-it.json')
    const held = queueGate('the hand-over to read under the old card key')
    const release = queueGate('the rename to move the history file')
    mockTriageHistoryRead(t, history, async () => {
      held.open()
      await release.wait()
    })
    try {
      finishPointerTriage(dir, triage)
      boardSees(bin, fake.tasks)
      await loadBoard(worker)
      await held.wait()
      assert.equal(historyOf(dir, 'agent-a-ship-it')?.linked?.find((entry) => entry.taskId === triage.id)?.report?.text, FULL_TRIAGE)
      await waitForAgentRename(() => renameAgent(worker, 'agent-a', 'Renamed Agent'), 'the agent rename')
      assert.ok(!existsSync(history), 'the old history path is gone before the read resumes')
      assert.equal(historyOf(dir, 'renamed-agent-ship-it')?.linked?.find((entry) => entry.taskId === triage.id)?.report?.text, FULL_TRIAGE)
      release.open()
      await waitForBoardWork()
      assert.equal(fake.tasks.length, 4, "the rename's own pass starts the rework")
      assert.deepEqual(storedQuestions(dir).map((question) => question.card), ['spec:renamed-agent-ship-it'])

      await settle(worker)
      await assertSavedTriageSendBack(dir, fake, triage, 'renamed-agent')
    } finally {
      release.open()
      try {
        await waitForBoardWork()
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
      }
    }
  }, QUESTIONS_TEAM))

nodeTest('a triage report mailed during an agent rename is kept with the renamed card', { timeout: 4 * WAIT_MS }, (t) =>
  withBoard({ 'agent-a-ship-it.md': TASK_A }, async (ctx) => {
    const { dir, bin, fake, worker } = ctx
    const triage = await prepareSavedTriage(ctx)
    boardSees(bin, fake.tasks)
    await settle(worker, 1)
    const history = join(dir, 'state', 'history', 'agent-a-ship-it.json')
    const reportPath = join(dir, 'triage-report.md')
    writeFileSync(reportPath, FULL_TRIAGE)

    const moved = queueGate('the agent rename to move the history file')
    const release = queueGate('permission for the agent rename to finish')
    const received = queueGate('the mail handler to read the removed tasks')
    const move = fsPromises.rename
    t.mock.method(fsPromises, 'rename', async (...args: Parameters<typeof move>) => {
      await move(...args)
      // Keep the rename open after the history has moved and while the board still knows the old card key.
      if (args[0] === history) {
        moved.open()
        await release.wait()
      }
    })
    const read = fsPromises.readFile
    const removed = join(dir, 'state', 'removed-tasks.json')
    t.mock.method(fsPromises, 'readFile', async (...args: Parameters<typeof read>) => {
      if (args[0] !== removed || !new Error().stack?.includes('at handleMail ')) return read(...args)
      try {
        return await read(...args)
      } finally {
        // Let the handler resume from this read before the test releases the rename.
        setImmediate(received.open)
      }
    })
    syncBuiltinESMExports()
    const renaming = waitForAgentRename(() => renameAgent(worker, 'agent-a', 'Renamed Agent'), 'the agent rename')
    try {
      await moved.wait()
      assert.ok(!existsSync(history))
      sendMail(bin, { type: 'worker_done', subject: 'Triaged', body: 'See the full report.', payload: { taskId: triage.id, dispatchId: 'ctx_task_3', outcome: 'succeeded', reportPath } })
      await received.wait()
      release.open()
      await renaming
      await waitForBoardWork()
      assert.equal(historyOf(dir, 'renamed-agent-ship-it')?.linked?.find((entry) => entry.taskId === triage.id)?.report?.text, FULL_TRIAGE)
      assert.ok(!existsSync(history), 'mail did not recreate the old history')
      // Let the task list catch up with the mail after checking which history received the report.
      Object.assign(finish(triage, 'Triaged', 'See the full report.'), { completed_at: orcaNow() })
      boardSees(bin, fake.tasks)
      await settle(worker)
      await assertSavedTriageSendBack(dir, fake, triage, 'renamed-agent')
    } finally {
      release.open()
      try {
        await renaming
        await waitForBoardWork()
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
      }
    }
  }, QUESTIONS_TEAM))

nodeTest("a triage's report file the mail keeps before the read counts its items the first time the card is told", { timeout: 4 * WAIT_MS }, (t) =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker, host } = ctx
      const scratch = mkdtempSync(join(tmpdir(), 'orchestra-agent-'))
      return runWithCleanup(async () => {
        await approvedRound(ctx, TWO_FOLLOW_UPS)
        await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
        const triage = fake.tasks[2]
        await startRecorded(dir, triage.id)
        boardSees(bin, fake.tasks)
        await settle(worker, 1)
        // The report arrives with its file named, and the mail keeps it before the read that first sees the triage
        // finished (the production order), so the telling counts the saved report's items and never says "ready to merge".
        const reportFile = join(scratch, 'triage-ship-it.md')
        writeFileSync(reportFile, `# Triage — Ship it\n\n${FULL_TRIAGE}\n`)
        const gate = deferred()
        fake.holds['orchestration worker-start'] = gate.promise
        try {
          let keptBeforeRead: boolean | undefined
          let published = false
          const run = CardQueue.prototype.run
          t.mock.method(CardQueue.prototype, 'run', async function <T>(this: CardQueue, target: string | CardRequest, label: string, job: (lock: CardLock) => Promise<T>) {
            const result = await run.call(this, target, label, job) as T
            // Publish the finish after the report's attention cleanup, so the final refresh sees it first.
            if (label === 'report') {
              Object.assign(finish(triage, 'Triaged', 'See the full report.'), { completed_at: orcaNow() })
              boardSees(bin, fake.tasks)
              published = true
            }
            return result
          })
          const lists = fixtureLists(bin)
          setBoardOrca((args, ...rest) => {
            if (published && args[1] === 'task-list') keptBeforeRead ??= historyOf(dir, 'agent-a-ship-it')?.linked?.some((entry) => entry.taskId === triage.id && entry.report?.path === reportFile) ?? false
            return lists(args, ...rest)
          })
          sendMail(bin, { type: 'worker_done', subject: 'Triaged', body: 'See the full report.', payload: { taskId: triage.id, dispatchId: 'ctx_task_3', outcome: 'succeeded', reportPath: reportFile } })
          // Let the mail handler initiate the read. Check at task-list because the pass can run after the read returns.
          const line = await waitFor(() => eventLines(dir).find((entry) => entry.type === 'triaged'))
          assert.equal(keptBeforeRead, true, 'the mail handler kept the report before listing tasks')
          assert.deepEqual([line.summary, line.blocks, line.tasks], ['3 items: 1 blocker, 1 task, 1 question', ['Retry on timeout'], ['Cache the agent list']])
          await waitFor(() => shown(host).find((notification) => notification.title === 'Triage finished' && /3 items: 1 blocker, 1 task, 1 question; an item blocks the merge/.test(notification.body)))
          await waitFor(() => notices(worker).find((message) => /Agent C triaged · 3 items: 1 blocker, 1 task, 1 question; an item blocks the merge/.test(message)))
          assert.ok(!notices(worker).some((message) => /Agent C triaged · .*ready to merge/.test(message)), 'no ready-to-merge telling')
          assert.equal(eventLines(dir).filter((entry) => entry.type === 'triaged').length, 1, 'one triaged line')
        } finally {
          gate.resolve()
          delete fake.holds['orchestration worker-start']
        }
        // The saved text stays with every later read as well: the send-back plans from it.
        await refreshUntil(worker, () => (fake.tasks.length === 4 ? fake.tasks[3] : undefined))
        await startRecorded(dir, fake.tasks[3].id)
        await waitFor(() => notices(worker).find((message) => message.startsWith("Sent back for what the lead's triage says blocks the merge")))
        assert.match(taskASpec(dir), /\nChanges requested — .+ \(Agent C via Orchestra Board\)\. Agent C's triage of round 1: these items block the merge\.\n {2}1\. Retry on timeout — bug: the upload hangs, AC 3 fails\nRework/)
      }, () => removeTempFolder(scratch))
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }
  ))

nodeTest("a triage's first notice counts the mailed report when its card job reads the board", { timeout: 4 * WAIT_MS }, (t) =>
  withBoard({ 'agent-a-ship-it.md': TASK_A }, async (ctx) => {
    const { dir, bin, fake, worker, host } = ctx
    const triage = await prepareSavedTriage(ctx)
    boardSees(bin, fake.tasks)
    await settle(worker, 1)
    const reportPath = join(dir, 'triage-report.md')
    writeFileSync(reportPath, FULL_TRIAGE)
    const lines = () => eventLines(dir).filter((line) => line.type === 'triaged')
    let reportRead = false
    let runningReportJob = false
    const read = BoardReader.prototype.read
    t.mock.method(BoardReader.prototype, 'read', function (this: BoardReader, folder: string) {
      if (runningReportJob) reportRead = true
      return read.call(this, folder)
    })
    const run = CardQueue.prototype.run
    t.mock.method(CardQueue.prototype, 'run', async function <T>(this: CardQueue, target: string | CardRequest, label: string, job: (lock: CardLock) => Promise<T>): Promise<T> {
      if (label !== 'report') return await run.call(this, target, label, job) as T
      // Hold the card's lock until the report job queues behind it. That job must read the card again.
      const release = queueGate("the report job to queue for the card's lock")
      const earlier = run.call(this, target, 'earlier job', () => release.wait())
      const report = run.call(this, target, label, async (lock) => {
        assert.ok(lock.waited, 'the report job queued behind the earlier job')
        let result: T
        runningReportJob = true
        try {
          result = await job(lock)
        } finally {
          runningReportJob = false
        }
        // Hold the report in its card job until that read's pass writes the first line.
        await waitFor(() => lines()[0], WAIT_MS, "the report job's read to log the triage")
        return result
      })
      release.open()
      await earlier
      return await report as T
    })

    try {
      Object.assign(finish(triage, 'Triaged', 'See the full report.'), { completed_at: orcaNow() })
      boardSees(bin, fake.tasks)
      sendMail(bin, { type: 'worker_done', subject: 'Triaged', body: 'See the full report.', payload: { taskId: triage.id, dispatchId: 'ctx_task_3', outcome: 'succeeded', reportPath } })
      await waitFor(() => lines()[0], WAIT_MS, 'the first triaged line')
      await waitForBoardWork()

      const summary = '3 items: 1 blocker, 1 task, 1 question'
      assert.ok(reportRead, 'the report card job read the board')
      assert.deepEqual(lines().map(({ summary, blocks }) => [summary, blocks]), [[summary, ['Retry on timeout']]])
      assert.deepEqual(shown(host).filter(({ title }) => title === 'Triage finished').map(({ body }) => body.includes(summary)), [true])
      assert.ok(!notices(worker).some((message) => /Agent C triaged · .*ready to merge/.test(message)))
      await refreshUntil(worker, () => fake.tasks[3], 'the triage send-back to start')
      await waitForBoardWork()
      await assertSavedTriageSendBack(dir, fake, triage, 'agent-a')
    } finally {
      await waitForBoardWork()
      t.mock.restoreAll()
    }
  }, { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me', lead: 'agent-c', reviews: 'ask', reviewRounds: 1 }, runs: [ROUND_1_RUN] }))

nodeTest('saving one triage again while handing over another preserves both first item counts', { timeout: 4 * WAIT_MS }, (t) => {
  const specs: Record<string, string> = {}
  const cards = ['Alpha', 'Beta'].map((title, index) => {
    const slug = title.toLowerCase()
    const key = `agent-a-${slug}`
    specs[`${key}.md`] = `# Agent A\n\n---\n\n# Task: ${title}\n\nBuild it.\n`
    const triageSpec = `# Agent C\n\n---\n\n# Task: Triage — ${title}\n\n**Triages:** tasks/${key}.md (round 1)\n\nTriage it.\n`
    specs[`agent-c-triage-${slug}.md`] = triageSpec
    const triage: OrcaTaskRow = { id: `task_${index + 1}`, spec: triageSpec, status: 'dispatched', created_at: '2026-11-09 09:00:00' }
    return { title, key, triage }
  })
  return withBoard(specs, async ({ dir, bin, worker, host }) => {
    await settle(worker, 1)
    const reached = queueGate("the hand-over to start reading the second card's history")
    const resume = queueGate('the mail handler to finish saving the first report')
    const saved = queueGate('the mail handler to refresh after saving the first report')
    let firstHistory: string | undefined
    let held = false
    const histories = new Map(cards.map((card) => [join(dir, 'state', 'history', `${card.key}.json`), card]))
    // Pause only the hand-over's read of the second history so the mail handler can save to the first.
    mockTriageHistoryRead(t, [...histories.keys()], async (path) => {
      if (!firstHistory) firstHistory = path
      else if (firstHistory !== path && !held) {
        held = true
        reached.open()
        await resume.wait()
      }
    })
    try {
      for (const { key, triage } of cards) {
        const reportPath = join(dir, `${key}-triage-report.md`)
        writeFileSync(reportPath, FULL_TRIAGE)
        Object.assign(finish(triage, 'Triaged', 'See the full report.'), {
          completed_at: orcaNow(),
          result: JSON.stringify({ outcome: 'succeeded', subject: 'Triaged', body: 'See the full report.', filesModified: [], reportPath })
        })
      }
      boardSees(bin, cards.map(({ triage }) => triage))
      await worker.request('board.load', { force: true })
      await reached.wait()
      const first = firstHistory && histories.get(firstHistory)
      assert.ok(first)
      const { key, triage } = first
      const savedReport = () => historyOf(dir, key)?.linked?.find((entry) => entry.taskId === triage.id)?.report
      assert.equal(savedReport()?.path, join(dir, `${key}-triage-report.md`), 'the pass saved the first report from the result')
      const reportPath = join(dir, 'mailed-triage-report.md')
      writeFileSync(reportPath, FULL_TRIAGE)
      const lists = fixtureLists(bin)
      setBoardOrca((args, ...rest) => {
        if (args[1] === 'task-list' && savedReport()?.path === reportPath) saved.open()
        return lists(args, ...rest)
      })
      sendMail(bin, { type: 'worker_done', subject: 'Triaged', body: 'See the full report.', payload: { taskId: triage.id, outcome: 'succeeded', reportPath } })
      await saved.wait()
      resume.open()
      await waitForBoardWork()

      const summary = '3 items: 1 blocker, 1 task, 1 question'
      const lines = eventLines(dir).filter((line) => line.type === 'triaged')
      assert.deepEqual(lines.map((line) => [line.summary, line.blocks]), cards.map(() => [summary, ['Retry on timeout']]))
      const told = shown(host).filter((notification) => notification.title === 'Triage finished')
      assert.deepEqual(told.map(({ body }) => body.includes(summary)), [true, true])
    } finally {
      resume.open()
      await waitForBoardWork()
      t.mock.restoreAll()
      syncBuiltinESMExports()
    }
  }, { agents: [AGENT_A, AGENT_C], board: { picker: 'me', lead: 'agent-c' }, runs: [ROUND_1_RUN], tasks: cards.map(({ triage }) => triage) })
})

// Steer: an update to a running worker's task, on its dispatch, recorded as a Steer line; never a round.
const steerNotes = (fake: FakeOrca) => fake.sent.filter((args) => argOf(args, '--subject') === 'Update to your task')
const taskASpec = (dir: string) => readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')
const STEER_LINE = /\n## Review\nSteer — \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(user via Orchestra Board\)\. Also log the version\.\n {2}Keep the old flag working\.\n$/
const STEER_UPDATE = 'Also log the version.\nKeep the old flag working.'
const STEER_TEAM = { agents: [AGENT_A, AGENT_B], board: { picker: 'lead', lead: 'agent-a' }, runs: [ROUND_1_RUN] }
/** Agent A's Ship it in round 1 in Orca's `status`: dispatched while it works, blocked with no gate after it escalated. */
const taskAWith = (fake: FakeOrca, bin: string, status: string) => {
  fake.tasks.push({ ...taskA('task_1'), status })
  boardSees(bin, fake.tasks)
}
/** Agent A's card, read again until `ok` holds. */
async function waitForTaskA(worker: MountedWorker, ok: (item: BoardItem) => boolean, ms = WAIT_MS): Promise<BoardItem> {
  const end = Date.now() + ms
  for (;;) {
    const card = await taskACard(worker)
    if (card && ok(card)) return card
    if (Date.now() > end) throw new Error(`Ship it's card stayed ${card?.label} (${JSON.stringify(card?.attention ?? null)})`)
    await sleep(200)
  }
}
const taskAIdle = {
  type: 'escalation',
  subject: 'Worker stopped without reporting',
  body: 'Worker structworker_1 ended its turn without sending worker_done for task "Agent A: Ship it" (task_1).\nThe Dispatch is still open.\nLast output:\nThe tests are still running.\nFull output: orchestration worker-read --dispatch ctx_task_1',
  payload: { taskId: 'task_1', dispatchId: 'ctx_task_1', stopReason: 'finished' }
}

test("Steer on a working card writes one Steer line, sends the update on the worker's dispatch from the board's terminal, and changes neither the column nor the round", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      taskAWith(fake, bin, 'dispatched')
      const before = await taskACard(worker)
      assert.equal(before?.state, 'working')
      const reply = (await worker.request('task.steer', { key: TASK_A_KEY, update: STEER_UPDATE })) as { message: string }
      assert.equal(reply.message, 'Agent A got the update on "Ship it" in its session (dispatch ctx_task_1). It is recorded in the spec as a Steer line.')
      const sent = steerNotes(fake)
      assert.equal(sent.length, 1)
      assert.deepEqual(
        ['--to', '--type', '--run', '--from'].map((flag) => argOf(sent[0], flag)),
        ['dispatch:ctx_task_1', 'dispatch', 'run_board', 'term_board'],
        "on the worker's current dispatch, from the board's terminal and Run"
      )
      assert.equal(argOf(sent[0], '--body'), `${steerOpening('the user')}\n\n${STEER_UPDATE}`)
      assert.equal(steerOpening('the user'), 'An update to your task from the user: apply it in this round, keep the task as one commit, and say in your report how you applied it.')
      const text = taskASpec(dir)
      assert.ok(text.startsWith(TASK_A), 'the spec above the review stays as Orca copied it')
      assert.match(text, STEER_LINE)

      const after = await taskACard(worker)
      assert.deepEqual([after?.column, after?.state, after?.taskId, after?.olderTaskIds], [before?.column, before?.state, before?.taskId, before?.olderTaskIds], 'no round, no move')
      assert.equal(fake.starts.length, 0, 'nothing started or restarted')
      const detail = ((await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }).item
      const step = historySteps(detail).find((entry) => entry.title.startsWith('Steered'))
      assert.equal(step?.title, 'Steered · You: Also log the version.')
      assert.equal(step?.detail, 'Keep the old flag working.', 'the rest opens on click')
    },
    STEER_TEAM
  ))

test("Steer on a card that reads Blocked with no decision gate writes one Steer line, sends the update on the mark's dispatch over the run record's, and leaves Needs you", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      taskAWith(fake, bin, 'blocked')
      const before = await waitForTaskA(worker, (item) => item.state === 'blocked-no-gate' && item.attention?.kind === 'escalation')
      assert.deepEqual([before.column, before.label, before.attention?.kind], ['In Progress', 'Blocked', 'escalation'], 'Needs you for the escalation, and Blocked: no decision gate')
      const reply = (await worker.request('task.steer', { key: TASK_A_KEY, update: STEER_UPDATE })) as { message: string }
      assert.equal(reply.message, 'Agent A got the update on "Ship it" in its session (dispatch ctx_task_2). It is recorded in the spec as a Steer line.')
      const sent = steerNotes(fake)
      assert.equal(sent.length, 1)
      assert.deepEqual(
        ['--to', '--type', '--run', '--from'].map((flag) => argOf(sent[0], flag)),
        ['dispatch:ctx_task_2', 'dispatch', 'run_board', 'term_board'],
        "on the worker's current dispatch (the mark's, after a retry), from the board's terminal and Run"
      )
      assert.equal(argOf(sent[0], '--body'), `${steerOpening('the user')}\n\n${STEER_UPDATE}`)
      assert.match(taskASpec(dir), STEER_LINE, 'one Steer line under ## Review')
      assert.equal(taskASpec(dir).match(/^Steer — /gm)?.length, 1, 'one Steer line')
      const after = await taskACard(worker)
      assert.deepEqual(
        [after?.column, after?.state, after?.label, after?.attention?.kind],
        ['In Progress', 'blocked-no-gate', 'Blocked', 'escalation'],
        'the card reads Blocked as before, and Needs you stays until the worker reports'
      )
    },
    {
      ...STEER_TEAM,
      attention: { task_1: { taskId: 'task_1', dispatchId: 'ctx_task_2', kind: 'escalation', agent: 'Agent A', text: 'Agent A asks which flag to keep.', at: '2026-11-09T08:05:00Z' } }
    }
  ))

test('Steer is refused, with the way instead, on a card not started, under review or done, and leaves its spec as it was', () =>
  withBoard(
    {
      'agent-a-ship-it.md': TASK_A,
      'agent-a-write-docs.md': '# Agent A\nYou build.\n\n---\n\n# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n',
      'agent-a-old-work.md': '# Agent A\nYou build.\n\n---\n\n# Task: Old work\n\n**Priority:** P2\n\nOld.\n\n## Review\nMerged — 2026-11-01 10:00 UTC (user via Orchestra Board).\n'
    },
    async ({ dir, bin, fake, worker }) => {
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      assert.equal((await taskACard(worker))?.column, 'Under Review')
      const specs = () => ['agent-a-ship-it.md', 'agent-a-write-docs.md', 'agent-a-old-work.md'].map((name) => readFileSync(join(dir, 'tasks', name), 'utf8'))
      const kept = specs()
      const refusal = (key: string) => worker.request('task.steer', { key, update: 'Change it.' }).then(() => null, (failure: unknown) => (failure as Error).message)
      assert.equal(await refusal('spec:agent-a-write-docs'), '"Write docs" has not started: edit its spec instead.')
      assert.equal(await refusal(TASK_A_KEY), '"Ship it" is under review: its worker has reported. Send it back with a note instead.')
      assert.equal(await refusal('spec:agent-a-old-work'), '"Old work" is done: there is nothing to steer.')
      assert.deepEqual(specs(), kept, 'no spec changed')
      assert.deepEqual(steerNotes(fake), [])
    },
    STEER_TEAM
  ))

test('when the update cannot be sent, the spec has no Steer line and the board says the steer did not reach the worker', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      taskAWith(fake, bin, 'dispatched')
      await taskACard(worker)
      fake.failSend = 'Orca is not running.'
      // A refused send fails: it never answers, with or without the unconfirmed flag.
      const failure = await worker.request('task.steer', { key: TASK_A_KEY, update: 'Also log the version.' }).then(
        (answer) => `answered ${JSON.stringify(answer)}`,
        (error: unknown) => (error as Error).message
      )
      assert.match(failure, /^The steer did not reach Agent A: Orca is not running\. Nothing was recorded in the spec; send it again once Orca answers\.$/)
      assert.equal(taskASpec(dir), TASK_A, 'the line was taken back')
      assert.ok(!/Steer/.test(taskASpec(dir)), 'no Steer line')
    },
    STEER_TEAM
  ))

test('when Orca does not answer the update in time, the board answers that it is unconfirmed, and the Steer line stays once, as the note may have gone', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      taskAWith(fake, bin, 'dispatched')
      await taskACard(worker)
      fake.failSend = new OrcaError('orca was stopped', { timedOut: true })
      const reply = await worker.request('task.steer', { key: TASK_A_KEY, update: STEER_UPDATE })
      assert.deepEqual(reply, {
        unconfirmed: true,
        message: `Orca did not answer in time, so the board cannot tell whether Agent A got the update on "Ship it". It stays recorded in the spec as a Steer line: check Agent A's session before you send it again.`
      })
      assert.match(taskASpec(dir), STEER_LINE, 'the line is kept')
      assert.equal(taskASpec(dir).match(/^Steer — /gm)?.length, 1, 'one Steer line')

      // The card the board shows has the line too: the answer came with a refresh.
      const detail = ((await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }).item
      assert.equal(historySteps(detail).filter((entry) => entry.title.startsWith('Steered')).length, 1)
    },
    STEER_TEAM
  ))

test('a delivered steer answers without the unconfirmed flag', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ bin, fake, worker }) => {
      taskAWith(fake, bin, 'dispatched')
      await taskACard(worker)
      const reply = (await worker.request('task.steer', { key: TASK_A_KEY, update: STEER_UPDATE })) as { message: string; unconfirmed?: true }
      assert.equal('unconfirmed' in reply, false)
    },
    STEER_TEAM
  ))

test('an update too long for the command line is kept as a file in the state folder, and the note names it', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      taskAWith(fake, bin, 'dispatched')
      await taskACard(worker)
      const update = `Rename every flag.\n${'x'.repeat(STEER_NOTE_LIMIT + 10)}`
      const reply = (await worker.request('task.steer', { key: TASK_A_KEY, update })) as { message: string }
      const folder = join(dir, 'state', 'steers')
      const [file] = readdirSync(folder)
      assert.match(file, /^agent-a-ship-it-\d{8}T\d{6}Z\.md$/)
      assert.ok(readFileSync(join(folder, file), 'utf8').includes(update), 'kept whole')
      const body = argOf(steerNotes(fake)[0], '--body')
      assert.ok(body.length < 1000, 'the note itself is short')
      assert.ok(body.startsWith(steerOpening('the user')))
      assert.ok(body.includes(join(folder, file)), 'the note names the file')
      assert.ok(reply.message.includes(join(folder, file)))
      assert.match(taskASpec(dir), /\nSteer — .+\. Rename every flag\.\n {2}x+\n$/)
    },
    STEER_TEAM
  ))

test('a paused worker (an idle turn) gets the update, and the card no longer reads paused once the worker is active again', () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) =>
    withBoard(
      { 'agent-a-ship-it.md': TASK_A },
      async ({ dir, bin, fake, worker, host }) => {
        fake.shows.ctx_task_1 = { runId: 'run_board', taskId: 'task_1', liveness: 'live', state: 'ready', activity: 'idle' }
        taskAWith(fake, bin, 'dispatched')
        await taskACard(worker)
        await seeded(host, dir)
        sendMail(bin, taskAIdle)
        await waitForTaskA(worker, (item) => item.attention?.kind === 'paused')
        const reply = (await worker.request('task.steer', { key: TASK_A_KEY, update: STEER_UPDATE })) as { message: string }
        assert.match(reply.message, /^Agent A got the update on "Ship it" in its session \(dispatch ctx_task_1\)/)
        assert.equal(argOf(steerNotes(fake)[0], '--to'), 'dispatch:ctx_task_1')
        assert.match(taskASpec(dir), STEER_LINE)
        // The update wakes the worker: once Orca shows it working, the pause leaves the card.
        fake.shows.ctx_task_1 = { ...fake.shows.ctx_task_1, activity: 'working' }
        clock.set('2026-11-11T10:03:00Z')
        const active = await waitForTaskA(worker, (item) => !item.attention)
        assert.deepEqual([active.column, active.state], ['In Progress', 'working'])
      },
      STEER_TEAM
    )
  ))

test("a Steer line is never a verdict or a round: the round's review starts as before, and its spec lists the round's steer", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      taskAWith(fake, bin, 'dispatched')
      await taskACard(worker)
      await worker.request('task.steer', { key: TASK_A_KEY, update: STEER_UPDATE })
      withResult(fake.tasks[0], 'Shipped it')
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      assert.deepEqual(await waitFor(() => (reviewStarted(worker).length ? reviewStarted(worker) : undefined)), ['Review started: Agent B reviews "Ship it".'])
      const card = await taskACard(worker)
      assert.deepEqual([card?.column, card?.taskId, card?.olderTaskIds, card?.reviewer?.round], ['Under Review', 'task_1', [], 1], 'round 1, reviewed as round 1')
      const review = readFileSync(join(dir, 'tasks', 'agent-b-review-ship-it.md'), 'utf8')
      assert.ok(review.includes(`${STEERS_HEADING}\n`), 'the review spec has the steers section')
      assert.match(review, /\n- \*\*You\*\* \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\): Also log the version\.\n {2}Keep the old flag working\.\n/)
    },
    STEER_TEAM
  ))

test('orchestra-board steer through a request file steers as the button does, signs with the agent it names, and refuses what the button refuses', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, 'agent-a-write-docs.md': '# Agent A\nYou build.\n\n---\n\n# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n' },
    async ({ dir, bin, fake, worker }) => {
      taskAWith(fake, bin, 'dispatched')
      await taskACard(worker)
      const steer = (name: string, request: Record<string, unknown>) => writeRequest(dir, name, { action: 'steer', task: 'Ship it', ...request })
      steer('steer.json', { agent: 'Agent B', update: 'Also log the version.' })
      assert.deepEqual(await requestOutcome(worker, dir, 'steer.json'), { ok: true, message: '"Ship it": Agent A got the update on "Ship it" in its session (dispatch ctx_task_1). It is recorded in the spec as a Steer line.' })
      assert.match(taskASpec(dir), /\n## Review\nSteer — .+ UTC \(agent-b via Orchestra Board\)\. Also log the version\.\n$/, "signed with the agent's ID")
      assert.equal(argOf(steerNotes(fake)[0], '--body'), `${steerOpening('Agent B')}\n\nAlso log the version.`)
      const detail = ((await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }).item
      assert.ok(historySteps(detail, [AGENT_B as unknown as Agent]).some((entry) => entry.title === 'Steered · Agent B: Also log the version.'))

      steer('not-started.json', { task: 'Write docs', agent: null, update: 'Change it.' })
      assert.deepEqual(await requestOutcome(worker, dir, 'not-started.json'), { ok: false, message: '"Write docs" has not started: edit its spec instead.' })
      steer('nobody.json', { agent: 'nobody', update: 'Change it.' })
      const nobody = await requestOutcome(worker, dir, 'nobody.json')
      assert.equal(nobody.ok, false)
      assert.match(nobody.message, /^"nobody" is no agent of the team\. The agents are: .*Agent A \(agent-a\), Agent B \(agent-b\)\.$/)
      steer('empty.json', {})
      assert.deepEqual(await requestOutcome(worker, dir, 'empty.json'), { ok: false, message: 'steer needs the update: orchestra-board steer <task> "<update>".' })
      assert.equal(steerNotes(fake).length, 1, 'only the first steer went out')
    },
    STEER_TEAM
  ))

test('orchestra-board steer steers a card that reads Blocked with no decision gate, as the button does', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      taskAWith(fake, bin, 'blocked')
      const card = await taskACard(worker)
      assert.deepEqual([card?.state, card?.label, card?.attention ?? null], ['blocked-no-gate', 'Blocked', null], 'Blocked, with no gate and no mark')
      const { exitCode, printed, diagnostics } = await runBoardCli(worker, dir, ['steer', 'Ship it', 'Also log the version.'])
      assert.equal(exitCode, 0, diagnostics)
      assert.equal(printed, '"Ship it": Agent A got the update on "Ship it" in its session (dispatch ctx_task_1). It is recorded in the spec as a Steer line.', diagnostics)
      assert.match(taskASpec(dir), /\n## Review\nSteer — \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(user via Orchestra Board\)\. Also log the version\.\n$/)
      assert.equal(steerNotes(fake).length, 1)
      assert.equal(argOf(steerNotes(fake)[0], '--to'), 'dispatch:ctx_task_1')
    },
    STEER_TEAM
  ))

test('orchestra-board steer never reports an update Orca did not confirm as delivered: it says the board cannot tell, and exits 1', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      taskAWith(fake, bin, 'dispatched')
      await taskACard(worker)
      fake.failSend = new OrcaError('orca was stopped', { timedOut: true })
      const unconfirmed = `Orca did not answer in time, so the board cannot tell whether Agent A got the update on "Ship it". It stays recorded in the spec as a Steer line: check Agent A's session before you send it again.`

      writeRequest(dir, 'steer.json', { action: 'steer', task: 'Ship it', agent: 'Agent B', update: 'Also log the version.' })
      assert.deepEqual(await requestOutcome(worker, dir, 'steer.json'), { ok: false, message: unconfirmed })
      assert.match(taskASpec(dir), /\n## Review\nSteer — .+ UTC \(agent-b via Orchestra Board\)\. Also log the version\.\n$/, 'the line stays, signed with the agent')

      // The command itself, as an agent runs it: the board's outcome is printed as it is, with the exit code of a refusal.
      const { exitCode, printed, diagnostics } = await runBoardCli(worker, dir, ['steer', 'Ship it', 'Also log the version.', 'agent-b'])
      assert.equal(exitCode, 1, diagnostics)
      assert.equal(printed, unconfirmed, diagnostics)
      assert.ok(!/in its session/.test(printed), 'never said delivered')
    },
    STEER_TEAM
  ))

// Remove card: a card the team no longer wants goes entirely, its Orca tasks hidden since Orca cannot delete them.
const HEAD_A = '# Agent A\nYou build.\n\n---\n\n'
const SHIP_A = `${HEAD_A}# Task: Ship it\n\n**Priority:** P1\n**Branch:** orchestra/agent-a-ship-it\n\nShip it.\n`
const SHIP_A_REWORKED = `${SHIP_A.trimEnd()}\n\n## Review\nChanges requested — 2026-11-09 09:00 UTC (user via Orchestra Board). Fix it.\nRework — 2026-11-09 09:00 UTC (user via Orchestra Board). Agent A restarted with the changes above.\n`
const linkedSpec = (task: string, line: string) => `# Agent B\n\n---\n\n# Task: ${task} — Ship it\n\n**Priority:** P1\n${line}\n\n## Question\nWhich way?\n`
const REVIEW_A = linkedSpec('Review', '**Reviews:** tasks/agent-a-ship-it.md (round 1)')
const CONSULT_A = linkedSpec('Consult', '**Consults:** tasks/agent-a-ship-it.md (2)')
const TRIAGE_A = linkedSpec('Triage', '**Triages:** tasks/agent-a-ship-it.md (round 1)')
const FOLLOW_A = `${HEAD_A}# Task: Follow it\n\n**Priority:** P2\n**Depends on:** Ship it\n\nFollow it.\n`
const SHIP_A_KEY = 'spec:agent-a-ship-it'
const SHIP_A_BRANCH = 'orchestra/agent-a-ship-it'
/** Ship it in its second round, working, with a review of round 1, a consult running and a triage not started. */
const shipATasks = (): OrcaTaskRow[] => [
  { id: 'task_1', spec: SHIP_A, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' },
  { id: 'task_2', spec: SHIP_A_REWORKED, status: 'dispatched', task_title: 'Agent A: Ship it', created_at: '2026-11-09 09:00:00' },
  { id: 'task_3', spec: REVIEW_A, status: 'completed', task_title: 'Agent B: Review — Ship it', created_at: '2026-11-09 08:30:00' },
  { id: 'task_4', spec: CONSULT_A, status: 'dispatched', task_title: 'Agent B: Consult — Ship it', created_at: '2026-11-09 09:10:00' }
]
const shipARun = (taskId: string, key: string, agent: string, kind: RecordedRun['kind']): RecordedRun => ({ runId: 'run_board', taskId, dispatchId: `ctx_${taskId}`, key, agent, kind, startedAt: '2026-11-09T09:00:00.000Z' })
const shipARuns = (): RecordedRun[] => [
  shipARun('task_2', SHIP_A_KEY, 'agent-a', 'work'),
  shipARun('task_4', 'spec:agent-b-consult-ship-it', 'agent-b', 'consult'),
  shipARun('task_other', 'spec:agent-a-other', 'agent-a', 'work')
]
const shipASpecs = () => ({ 'agent-a-ship-it.md': SHIP_A_REWORKED, 'agent-b-review-ship-it.md': REVIEW_A, 'agent-b-consult-ship-it.md': CONSULT_A, 'agent-b-triage-ship-it.md': TRIAGE_A, 'agent-a-follow-it.md': FOLLOW_A })
const SHIP_A_FILES = ['tasks/agent-b-review-ship-it.md', 'tasks/agent-b-consult-ship-it.md', 'tasks/agent-b-triage-ship-it.md', 'state/consult-answers/agent-b-consult-ship-it.md', 'state/history/agent-a-ship-it.json', 'tasks/agent-a-ship-it.md']
const shipAWorkers = (...extra: string[]) => ['task_1', 'task_2', 'task_3', 'task_4', ...extra].map(retained)
const REMOVE_TEAM = { git: true, agents: [AGENT_A, AGENT_B] }
/** A lead of the team, who has no agent CLI (an empty one): it may still sign a request. */
const LEAD_NO_CLI = { id: 'agent-lead', name: 'Agent Lead', role: 'Lead', agent: '', active: true }
const hasShipABranch = (repo: string) => String(git(repo, 'branch', '--list', SHIP_A_BRANCH)).trim() !== ''

/**
 * The worktree of Ship it next to the team's checkout, made from main, with one commit not in main and one uncommitted
 * file; the card's history and a kept consult answer in the team folder.
 */
function shipAOnDisk(dir: string, fake: FakeOrca): string {
  const repo = dirname(dir)
  const wt = `${repo}-agent-a-ship-it`
  git(repo, 'worktree', 'add', '-q', '-b', SHIP_A_BRANCH, wt)
  writeFileSync(join(wt, 'README.md'), '# Repo, shipped\n')
  git(wt, 'commit', '-q', '-am', 'ship it')
  writeFileSync(join(wt, 'notes.txt'), 'draft\n')
  fake.worktrees.push({ id: `repo1::${wt}`, repoId: 'repo1', path: wt, branch: `refs/heads/${SHIP_A_BRANCH}`, baseRef: 'main' })
  mkdirSync(join(dir, 'state', 'history'), { recursive: true })
  writeFileSync(join(dir, 'state', 'history', 'agent-a-ship-it.json'), JSON.stringify({ version: 1, savedAt: '', rounds: [] }))
  mkdirSync(join(dir, 'state', 'consult-answers'), { recursive: true })
  writeFileSync(join(dir, 'state', 'consult-answers', 'agent-b-consult-ship-it.md'), 'Use the first way.\n')
  return wt
}

const loadBoard = async (worker: MountedWorker) => {
  const result = (await worker.request('board.load', { force: true })) as BoardResult
  assert.ok(result.ok)
  return result.snapshot
}

const removeError = (worker: MountedWorker, key: string) =>
  worker.request('task.remove', { key }).then(
    () => null,
    (error: Error) => error.message
  )

const removedRecord = (dir: string) => (JSON.parse(readFileSync(join(dir, 'state', 'removed-tasks.json'), 'utf8')) as { cards: Array<{ key: string; title: string; taskIds: string[] }> }).cards.map(({ key, title, taskIds }) => ({ key, title, taskIds }))

test('Remove card stops the running work, closes the sessions, deletes the worktree, the branch and every file of the card with its review, consult and two rounds; nothing of it comes back', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    shipASpecs(),
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipAOnDisk(dir, fake)
      const tasks = shipATasks()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      const before = await loadBoard(worker)
      const card = before.items.find((item) => item.key === SHIP_A_KEY)
      assert.equal(card?.column, 'In Progress')
      assert.deepEqual([card?.taskId, card?.olderTaskIds], ['task_2', ['task_1']])

      const steer = keepSteerUpdate(dir, SHIP_A_KEY)
      const { plan } = (await worker.request('task.removePlan', { key: SHIP_A_KEY })) as { plan: RemovalPlan }
      assert.equal(plan.refused, null)
      assert.deepEqual(plan.running, [
        { kind: 'work', agent: 'Agent A', taskId: 'task_2' },
        { kind: 'consult', agent: 'Agent B', taskId: 'task_4' }
      ])
      assert.equal(plan.sessions, 4, 'both rounds, the review and the consult')
      assert.deepEqual(plan.worktree, { path: wt, branch: SHIP_A_BRANCH, base: 'main', commits: 1, uncommitted: ['notes.txt'], activeShells: [] })
      assert.deepEqual(plan.files, [...SHIP_A_FILES, `state/steers/${basename(steer)}`])
      assert.deepEqual(plan.dependents, ['Follow it'])
      assert.deepEqual(plan.unread, [])
      assert.deepEqual(fake.stops, [], 'reading the plan changes nothing')

      const removed = (await worker.request('task.remove', { key: SHIP_A_KEY })) as { message: string }
      assert.match(
        removed.message,
        /^Removed "Ship it"\. Stopped Agent A's work\. Stopped Agent B's consult\. Cancelled 2 Orca tasks \(task_2, task_4\)\. Closed 4 sessions of the task\. Removed the worktree .+\. Deleted the branch orchestra\/agent-a-ship-it, was [0-9a-f]{7,}\. Recorded its 4 Orca tasks as removed \(task_1, task_2, task_3, task_4\)\. Deleted tasks\/agent-b-review-ship-it\.md, .*tasks\/agent-a-ship-it\.md\.$/
      )
      assert.deepEqual(fake.stops, ['ctx_task_2', 'ctx_task_4'])
      assert.deepEqual(
        fake.taskUpdates.map((args) => [flagOf(args, '--id'), flagOf(args, '--status'), flagOf(args, '--result'), flagOf(args, '--run'), flagOf(args, '--from')]),
        [
          ['task_2', 'failed', 'cancelled', 'run_board', 'term_board'],
          ['task_4', 'failed', 'cancelled', 'run_board', 'term_board']
        ],
        'both running tasks are cancelled after their stops'
      )
      assert.ok(fake.calls.lastIndexOf('orchestration worker-stop') < fake.calls.indexOf('orchestration task-update'), 'the stops land before the cancels')
      assert.ok(!fake.taskUpdates.some((args) => ['task_1', 'task_3'].includes(flagOf(args, '--id') ?? '')), 'completed tasks are left as they are')
      assert.deepEqual(workerState(fake), { task_1: 'released', task_2: 'released', task_3: 'released', task_4: 'released', task_other: 'retained' })
      assert.ok(!existsSync(wt), 'the worktree is removed, its uncommitted file with it')
      assert.ok(!hasShipABranch(repo), 'the branch is deleted although it never landed')
      for (const file of SHIP_A_FILES) assert.ok(!existsSync(join(dir, file)), `${file} is deleted`)
      assert.ok(!existsSync(steer), 'the removed card’s steer file is deleted')
      assert.ok(existsSync(join(dir, 'tasks', 'agent-a-follow-it.md')), 'a card that depends on it stays')
      assert.deepEqual(removedRecord(dir), [{ key: SHIP_A_KEY, title: 'Ship it', taskIds: ['task_1', 'task_2', 'task_3', 'task_4'] }])
      assert.deepEqual((await readRuns(dir)).map((run) => run.taskId), ['task_other'], "the card's run records are left out")

      // Orca still lists the tasks (it cannot delete one): no refresh brings a card, a round or an inline card back.
      for (let refresh = 0; refresh < 3; refresh += 1) {
        const after = await loadBoard(worker)
        const gone = new Set(['task_1', 'task_2', 'task_3', 'task_4'])
        assert.deepEqual(after.items.filter((item) => (item.taskId && gone.has(item.taskId)) || item.olderTaskIds.some((id) => gone.has(id)) || item.title.includes('Ship it')), [], 'nothing of the card shows')
        const follow = after.items.find((item) => item.key === 'spec:agent-a-follow-it')
        assert.deepEqual([follow?.state, follow?.label, follow?.waitingForRemoved], ['waiting', 'Waiting for: Ship it (removed task)', ['Ship it (removed task)']])
        assert.match(after.problems.find((problem) => problem.key === 'spec:agent-a-follow-it')?.issues[0]?.text ?? '', /a removed task/)
      }
      assert.equal(fake.starts.length, 0, 'the board never starts a card for a removed dependency')
      assert.ok(!notices(worker).some((message) => /Ship it/.test(message)), 'no notice of the removed card')
      // A person can still start it.
      const started = (await worker.request('task.move', { key: 'spec:agent-a-follow-it', to: 'In Progress' })) as { message: string }
      assert.match(started.message, /^Agent A started on it/)
    },
    { ...REMOVE_TEAM, runs: shipARuns(), workers: shipAWorkers('task_other') }
  ), () => removeTempFolder(wt))
})

test('a ready Orca task with no dispatch is cancelled without a stop', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_A },
    async ({ dir, bin, fake, worker }) => {
      fake.tasks.push({ id: 'task_ready', spec: SHIP_A, status: 'ready', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' })
      boardSees(bin, fake.tasks)
      await loadBoard(worker)

      const removed = (await worker.request('task.remove', { key: SHIP_A_KEY })) as { message: string }
      assert.equal(removed.message, 'Removed "Ship it". Cancelled 1 Orca task (task_ready). Recorded its Orca task as removed (task_ready). Deleted tasks/agent-a-ship-it.md.')
      assert.deepEqual(fake.stops, [], 'a task with no worker has nothing to stop')
      assert.deepEqual(
        fake.taskUpdates.map((args) => [flagOf(args, '--id'), flagOf(args, '--status'), flagOf(args, '--result'), flagOf(args, '--run'), flagOf(args, '--from')]),
        [['task_ready', 'failed', 'cancelled', 'run_board', 'term_board']]
      )
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')))
    },
    REMOVE_TEAM
  ))

test('completed and failed Orca tasks are left as they are by a removal', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_A },
    async ({ dir, bin, fake, worker }) => {
      fake.tasks.push(
        { id: 'task_done', spec: SHIP_A, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' },
        { id: 'task_broke', spec: SHIP_A, status: 'failed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 09:00:00' }
      )
      boardSees(bin, fake.tasks)
      await loadBoard(worker)

      const removed = (await worker.request('task.remove', { key: SHIP_A_KEY })) as { message: string }
      assert.match(removed.message, /^Removed "Ship it"\. Recorded its 2 Orca tasks as removed \(task_done, task_broke\)\. Deleted tasks\/agent-a-ship-it\.md\.$/)
      assert.deepEqual(fake.taskUpdates, [], 'a completed or failed task gets no task-update')
      assert.deepEqual(fake.stops, [])
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')))
    },
    REMOVE_TEAM
  ))

test('a cancel Orca refuses fails the stop step, names the task and what was done, and the card stays', () =>
  withBoard(
    shipASpecs(),
    async ({ dir, bin, fake, worker }) => {
      const tasks = shipATasks()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await loadBoard(worker)
      fake.updateFailures.task_4 = 'Orca refused the cancel.'

      assert.match(
        (await removeError(worker, SHIP_A_KEY)) ?? '',
        /"Ship it" was not removed: stopping its running work failed: Agent B's consult \(Orca task task_4\) was not cancelled: Orca refused the cancel\. Done: Stopped Agent A's work\. Stopped Agent B's consult\. Cancelled 1 Orca task \(task_2\)\. Not done: close its sessions; remove its worktree and branch; record its Orca tasks as removed; delete its files\. The card stays on the board; Remove card tries again\.$/
      )
      assert.deepEqual(fake.stops, ['ctx_task_2', 'ctx_task_4'])
      assert.deepEqual(
        fake.taskUpdates.map((args) => [flagOf(args, '--id'), flagOf(args, '--result')]),
        [['task_2', 'cancelled']],
        'the cancels before the refusal are reported'
      )
      assert.ok(!existsSync(join(dir, 'state', 'removed-tasks.json')))
      assert.ok((await loadBoard(worker)).items.some((item) => item.key === SHIP_A_KEY), 'the card is still on the board')
    },
    { ...REMOVE_TEAM, runs: shipARuns(), workers: shipAWorkers() }
  ))

const ANSWER_SHIP_A = `${HEAD_A}# Task: Answer — Ship it (question 1)\n\n**Priority:** P2\n**Answers:** tasks/agent-a-ship-it.md (question 1)\n\nAct on the answer.\n`

test("a still-dispatched run on the lead's answer is stopped and cancelled with the card's other tasks", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_A, 'agent-a-answer-ship-it-q1.md': ANSWER_SHIP_A },
    async ({ dir, bin, fake, worker }) => {
      fake.tasks.push(
        { id: 'task_work', spec: SHIP_A, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' },
        { id: 'task_answer', spec: ANSWER_SHIP_A, status: 'dispatched', task_title: 'Agent A: Answer — Ship it (question 1)', created_at: '2026-11-09 09:00:00' }
      )
      boardSees(bin, fake.tasks)
      await loadBoard(worker)

      const removed = (await worker.request('task.remove', { key: SHIP_A_KEY })) as { message: string }
      assert.equal(
        removed.message,
        'Removed "Ship it". Stopped Agent A\'s run on an answer. Cancelled 1 Orca task (task_answer). Recorded its 2 Orca tasks as removed (task_work, task_answer). Deleted tasks/agent-a-answer-ship-it-q1.md, tasks/agent-a-ship-it.md.'
      )
      assert.deepEqual(fake.stops, ['ctx_task_answer'])
      assert.deepEqual(
        fake.taskUpdates.map((args) => [flagOf(args, '--id'), flagOf(args, '--status'), flagOf(args, '--result')]),
        [['task_answer', 'failed', 'cancelled']]
      )
    },
    { ...REMOVE_TEAM, runs: [shipARun('task_answer', 'spec:agent-a-answer-ship-it-q1', 'agent-a', 'answer')] }
  ))

test('a replaced card whose links moved first gets the same cancels after its stops', () =>
  withBoard(
    {
      'agent-a-old.md': `${HEAD_A}# Task: Old\n\n**Priority:** P1\n\nOld.\n`,
      'agent-a-new.md': `${HEAD_A}# Task: New\n\n**Priority:** P1\n\nNew.\n`,
      'agent-a-docs.md': `${HEAD_A}# Task: Docs\n\n**Priority:** P2\n**Depends on:** Old\n\nDocs.\n`
    },
    async ({ dir, bin, fake, worker }) => {
      const old = { id: 'task_old', spec: `${HEAD_A}# Task: Old\n\n**Priority:** P1\n\nOld.\n`, status: 'dispatched' as const, task_title: 'Agent A: Old', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(old)
      boardSees(bin, fake.tasks)
      await loadBoard(worker)

      const removed = (await worker.request('task.remove', { key: 'spec:agent-a-old', replacedBy: 'spec:agent-a-new' })) as { message: string }
      assert.equal(
        removed.message,
        'Removed "Old". "Docs" waits for "New" now. "New" replaces it. Stopped Agent A\'s work. Cancelled 1 Orca task (task_old). Recorded its Orca task as removed (task_old). Deleted tasks/agent-a-old.md.'
      )
      assert.equal(/^\*\*Depends on:\*\*.*$/m.exec(readFileSync(join(dir, 'tasks', 'agent-a-docs.md'), 'utf8'))?.[0], '**Depends on:** New', 'the links moved before the stops')
      assert.deepEqual(fake.stops, ['ctx_task_old'])
      assert.deepEqual(
        fake.taskUpdates.map((args) => [flagOf(args, '--id'), flagOf(args, '--status'), flagOf(args, '--result')]),
        [['task_old', 'failed', 'cancelled']]
      )
      assert.ok(fake.calls.lastIndexOf('orchestration worker-stop') < fake.calls.indexOf('orchestration task-update'), 'the cancels follow the stops')
    },
    { ...REMOVE_TEAM, runs: [shipARun('task_old', 'spec:agent-a-old', 'agent-a', 'work')] }
  ))

test('an unfinished older round in another Run, with no run record, is left as it is', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_A },
    async ({ dir, fake, worker }) => {
      const round1 = { id: 'task_round_1', spec: SHIP_A, status: 'blocked', task_title: 'Agent A: Ship it', created_at: '2026-11-08 08:00:00' }
      const round2 = { id: 'task_round_2', spec: SHIP_A, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
      // Orca's board Run holds only round 2: round 1 lives in an older Run and has no record in state/orchestra-runs.json.
      fake.tasks.push(round2)
      setBoardOrca(async (args) => {
        const command = args.slice(0, 2).join(' ')
        const runId = args[args.indexOf('--run') + 1]
        if (command === 'orchestration run-list') return { runs: [{ id: 'run_board', objective: 'Orchestra Board' }, { id: 'run_old', objective: 'Orchestra Board' }] }
        if (command === 'orchestration task-list') return { tasks: runId === 'run_old' ? [{ run_id: 'run_old', ...round1 }] : [{ run_id: 'run_board', ...round2 }] }
        if (command === 'orchestration gate-list') return { gates: [] }
        if (command === 'orchestration worker-list') return { workers: runId === 'run_old' ? [{ dispatchId: 'ctx_round_1', taskId: 'task_round_1', state: 'stopped', liveness: 'exited' }] : [] }
        return { runs: [] }
      })
      await loadBoard(worker)

      const removed = (await worker.request('task.remove', { key: SHIP_A_KEY })) as { message: string }
      assert.equal(removed.message, 'Removed "Ship it". Left 1 Orca task of an older Run as it is (task_round_1). Recorded its 2 Orca tasks as removed (task_round_1, task_round_2). Deleted tasks/agent-a-ship-it.md.')
      assert.deepEqual(fake.stops, [], 'the older round has no worker the board can stop')
      assert.deepEqual(fake.taskUpdates, [], 'Orca would refuse a status update outside the board Run')
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')))
    },
    REMOVE_TEAM
  ))

test('Remove card leaves unfinished tasks alone when the board has no saved Run', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_A },
    async ({ dir, bin, fake, worker }) => {
      fake.tasks.push(
        { id: 'task_round_1', spec: SHIP_A, status: 'blocked', task_title: 'Agent A: Ship it', created_at: '2026-11-08 08:00:00' },
        { id: 'task_round_2', spec: SHIP_A, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
      )
      boardSees(bin, fake.tasks)
      boardSeesWorkers(bin, [{ dispatchId: 'ctx_round_1', taskId: 'task_round_1', state: 'stopped', liveness: 'exited' }])
      await loadBoard(worker)
      rmSync(join(dir, 'state', 'orchestra-board.json'))
      const orca = fakeOrca(fake)
      setOrcaRunner(async (args, env, timeoutMs) => {
        if (args[1] === 'run-create') return { runId: 'run_new' }
        return orca(args, env, timeoutMs)
      })
      fake.updateFailures.task_round_1 = 'Task task_round_1 was not found in Run run_new.'

      const removed = (await worker.request('task.remove', { key: SHIP_A_KEY })) as { message: string }
      assert.match(removed.message, /Left 1 Orca task of an older Run as it is \(task_round_1\)\./)
      assert.equal(count(fake, 'orchestration task-update'), 0)
      assert.deepEqual(removedRecord(dir), [{ key: SHIP_A_KEY, title: 'Ship it', taskIds: ['task_round_1', 'task_round_2'] }])
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')))
    },
    REMOVE_TEAM
  ))

test("Remove card uses run records and the latest task's row when the Run's task list fails", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_A },
    async ({ dir, bin, fake, worker }) => {
      const latest = { id: 'task_round_3', spec: SHIP_A, status: 'ready', task_title: 'Agent A: Ship it', created_at: '2026-11-10 08:00:00', run_id: 'run_old' }
      fake.tasks.push(
        { id: 'task_round_1', spec: SHIP_A, status: 'pending', task_title: 'Agent A: Ship it', created_at: '2026-11-08 08:00:00' },
        { id: 'task_round_2', spec: SHIP_A, status: 'ready', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' },
        latest
      )
      boardSees(bin, fake.tasks)
      await loadBoard(worker)
      const orca = fakeOrca(fake)
      const failedReads: Array<string | undefined> = []
      setOrcaRunner(async (args, env, timeoutMs) => {
        if (args[0] === 'orchestration' && args[1] === 'task-list') {
          failedReads.push(flagOf(args, '--run'))
          throw new Error('Could not read tasks')
        }
        return orca(args, env, timeoutMs)
      })

      const removed = (await worker.request('task.remove', { key: SHIP_A_KEY })) as { message: string }
      assert.deepEqual(failedReads, ['run_board'])
      assert.deepEqual(
        fake.taskUpdates.map((args) => [flagOf(args, '--id'), flagOf(args, '--status'), flagOf(args, '--result'), flagOf(args, '--run')]),
        [['task_round_2', 'failed', 'cancelled', 'run_board']]
      )
      assert.match(removed.message, /Left 2 Orca tasks of an older Run as they are \(task_round_1, task_round_3\)\./)
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')))
    },
    {
      ...REMOVE_TEAM,
      runs: [
        { ...shipARun('task_round_1', SHIP_A_KEY, 'agent-a', 'work'), runId: 'run_old' },
        shipARun('task_round_2', SHIP_A_KEY, 'agent-a', 'work')
      ]
    }
  ))

test("a task the board shows on no card is cancelled from Orca's own status", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_A },
    async ({ dir, bin, fake, worker }) => {
      const work = { id: 'task_work', spec: SHIP_A, status: 'completed' as const, task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
      const resolver = { id: 'task_resolve', spec: '# Task: Resolve conflicts — Ship it\n\n**Resolves:** tasks/agent-a-ship-it.md\n', status: 'blocked' as const, task_title: 'Agent A: Resolve conflicts — Ship it', created_at: '2026-11-09 09:00:00' }
      fake.tasks.push(work, resolver)
      // The board's read shows only the card's work; the resolver task is known from the card's runs.
      boardSees(bin, [work])
      await loadBoard(worker)

      const removed = (await worker.request('task.remove', { key: SHIP_A_KEY })) as { message: string }
      assert.equal(removed.message, 'Removed "Ship it". Cancelled 1 Orca task (task_resolve). Recorded its 2 Orca tasks as removed (task_work, task_resolve). Deleted tasks/agent-a-ship-it.md.')
      assert.deepEqual(fake.stops, [], 'a blocked task whose worker ended has nothing to stop')
      assert.deepEqual(
        fake.taskUpdates.map((args) => [flagOf(args, '--id'), flagOf(args, '--status'), flagOf(args, '--result')]),
        [['task_resolve', 'failed', 'cancelled']]
      )
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')))
    },
    { ...REMOVE_TEAM, runs: [shipARun('task_resolve', SHIP_A_KEY, 'agent-a', 'resolve')] }
  ))

test('a removal whose step fails says which step and what was done, and the card stays on the board', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    shipASpecs(),
    async ({ dir, bin, fake, worker }) => {
      wt = shipAOnDisk(dir, fake)
      const tasks = shipATasks()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await loadBoard(worker)
      // Orca cannot stop the consultant and cannot say it ended.
      fake.stopFailures.ctx_task_4 = 'stop_unknown'
      assert.match(
        (await removeError(worker, SHIP_A_KEY)) ?? '',
        /"Ship it" was not removed: stopping its running work failed: Agent B's consult \(ctx_task_4\) was not stopped: .+\. Done: Stopped Agent A's work\. Not done: close its sessions; remove its worktree and branch; record its Orca tasks as removed; delete its files\. The card stays on the board; Remove card tries again\.$/
      )
      assert.ok(existsSync(wt) && existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')), 'nothing after the failed step ran')
      assert.ok(!existsSync(join(dir, 'state', 'removed-tasks.json')), 'no task is hidden')
      assert.deepEqual(workerState(fake), { task_1: 'retained', task_2: 'retained', task_3: 'retained', task_4: 'retained' })
      assert.ok((await loadBoard(worker)).items.some((item) => item.key === SHIP_A_KEY), 'the card is still on the board')
    },
    { ...REMOVE_TEAM, runs: shipARuns(), workers: shipAWorkers() }
  ), () => removeTempFolder(wt))
})

for (const consult of [false, true]) nodeTest(`a pass saving reports stays quiet after card removal finishes${consult ? ' with a consult' : ''}`, { timeout: 4 * WAIT_MS }, (t) => {
  const consultKey = 'spec:agent-b-consult-ship-it'
  const taskIds = consult ? ['task_2', 'task_4'] : ['task_2']
  let wt = ''
  return runWithCleanup(() => withBoard(
    {
      'agent-a-ship-it.md': SHIP_A_REWORKED,
      'agent-a-follow-it.md': FOLLOW_A,
      ...(consult ? { 'agent-b-consult-ship-it.md': CONSULT_A } : {})
    },
    async (ctx) => {
      const { dir, bin, fake, worker, host } = ctx
      wt = shipAOnDisk(dir, fake)
      const follow = finish({ id: 'task_other', spec: FOLLOW_A, task_title: 'Agent A: Follow it' }, 'Done', 'Followed it.')
      const tasks = shipATasks()
      fake.tasks.push(...tasks.slice(0, 2), ...(consult ? [tasks[3]] : []), follow)
      boardSees(bin, fake.tasks)
      mirrorCleanupStops(ctx, ...taskIds)
      await settle(worker, 1)

      // Hold the first cancel so the next read sees stopped workers whose tasks are still blocked.
      const resumeCancellation = deferred()
      fake.holds['orchestration task-update'] = resumeCancellation.promise
      const removal = worker.request('task.remove', { key: SHIP_A_KEY }) as Promise<{ message: string }>
      const saving = queueGate("the pass to read the other card's history while saving its report")
      const resumeSaving = deferred()
      const published: CardsState[] = []
      try {
        await waitFor(() => fake.calls.includes('orchestration task-update') || undefined)
        assert.equal(fake.tasks[1].status, 'blocked')
        const reportPath = join(dir, 'follow-report.md')
        writeFileSync(reportPath, 'Followed it.')
        follow.result = JSON.stringify({ outcome: 'succeeded', subject: 'Done', body: 'Followed it.', reportPath })
        boardSees(bin, fake.tasks)
        // Hold missed-report saving on a different card so removal can finish and refresh before this pass resumes.
        const history = join(dir, 'state', 'history', 'agent-a-follow-it.json')
        const read = fsPromises.readFile
        t.mock.method(fsPromises, 'readFile', async (...args: Parameters<typeof read>) => {
          if (args[0] === history) {
            saving.open()
            await resumeSaving.promise
          }
          return read(...args)
        })
        syncBuiltinESMExports()
        const during = await loadBoard(worker)
        assert.equal(during.items.find((item) => item.key === SHIP_A_KEY)?.workerEnded, true)
        if (consult) assert.equal(during.items.find((item) => item.key === consultKey)?.workerEnded, true)
        await saving.wait()

        resumeCancellation.resolve()
        assert.match((await removal).message, /^Removed "Ship it"\./)
        assert.deepEqual(
          fake.taskUpdates.map((args) => [flagOf(args, '--id'), flagOf(args, '--status'), flagOf(args, '--result')]),
          taskIds.map((taskId) => [taskId, 'failed', 'cancelled'])
        )
        assert.ok(!(await loadBoard(worker)).items.some((item) => item.key === SHIP_A_KEY))
        const writeCards = EventLog.prototype.writeCards
        t.mock.method(EventLog.prototype, 'writeCards', function (this: EventLog, folder: string, state: CardsState) {
          if (folder === dir) published.push(state)
          return writeCards.call(this, folder, state)
        })
      } finally {
        resumeCancellation.resolve()
        resumeSaving.resolve()
        delete fake.holds['orchestration task-update']
        await Promise.allSettled([removal])
        await waitForBoardWork().finally(() => {
          t.mock.restoreAll()
          syncBuiltinESMExports()
        })
      }

      assert.deepEqual({
        notices: shown(host).filter((notification) => notification.title === 'Worker failed'),
        lines: logLines(dir).filter((line) => line.type === 'failed' && line.card === SHIP_A_KEY && line.role === 'work')
      }, { notices: [], lines: [] })
      const lines = logLines(dir)
      const removed = lines.findIndex((line) => line.type === 'removed' && line.card === SHIP_A_KEY)
      assert.ok(removed >= 0, 'Remove card wrote its event')
      assert.deepEqual(lines.slice(removed + 1).filter((line) => line.card === SHIP_A_KEY || line.card === consultKey), [])
      assert.ok(published.length > 0, 'the resumed pass published cards.json')
      for (const state of published) {
        assert.ok(!state.cards.some((card) => card.key === SHIP_A_KEY), 'cards.json never shows the removed card again')
        assert.ok(!state.tasks.some((task) => task.key === consultKey), 'cards.json never shows the removed consult again')
      }
    },
    { ...REMOVE_TEAM, runs: shipARuns().slice(0, consult ? 2 : 1), workers: taskIds.map(retained) }
  ), () => removeTempFolder(wt))
})

test('when deleting the files fails halfway, the card comes back with its own rounds, and the linked tasks already deleted stay hidden', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    shipASpecs(),
    async ({ dir, bin, fake, worker }) => {
      wt = shipAOnDisk(dir, fake)
      // A history that is a folder cannot be deleted as a file: the step fails after the linked specs went.
      rmSync(join(dir, 'state', 'history', 'agent-a-ship-it.json'))
      mkdirSync(join(dir, 'state', 'history', 'agent-a-ship-it.json'))
      const tasks = shipATasks()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await loadBoard(worker)
      const message = (await removeError(worker, SHIP_A_KEY)) ?? ''
      assert.match(
        message,
        /"Ship it" was not removed: deleting its files failed: .+ Done: .+ Deleted the branch orchestra\/agent-a-ship-it, was [0-9a-f]{7,}\. Kept the 2 Orca tasks of the deleted specs recorded as removed \(task_3, task_4\)\. Deleted tasks\/agent-b-review-ship-it\.md, tasks\/agent-b-consult-ship-it\.md, tasks\/agent-b-triage-ship-it\.md, state\/consult-answers\/agent-b-consult-ship-it\.md\. The card stays on the board; Remove card tries again\.$/
      )
      assert.ok(!/Recorded its/.test(message), 'the record taken back is not reported as done')
      assert.deepEqual(removedRecord(dir), [{ key: SHIP_A_KEY, title: 'Ship it', taskIds: ['task_3', 'task_4'] }], 'only the deleted review and consult stay hidden')
      assert.deepEqual((await readRuns(dir)).map((run) => run.taskId), ['task_2', 'task_4', 'task_other'], 'the run records stay while the card does')
      const after = await loadBoard(worker)
      const card = after.items.find((item) => item.key === SHIP_A_KEY)
      assert.deepEqual([card?.taskId, card?.olderTaskIds], ['task_2', ['task_1']], 'the card is back with its rounds')
      assert.ok(!after.items.some((item) => item.taskId === 'task_3' || item.taskId === 'task_4'), 'no inline card for the deleted review or consult')
    },
    { ...REMOVE_TEAM, runs: shipARuns(), workers: shipAWorkers() }
  ), () => removeTempFolder(wt))
})

test('retrying a partial removal drops run records for its deleted linked specs and previously removed tasks', () => withBoard(
  shipASpecs(),
  async ({ dir, bin, fake, worker }) => {
    const history = join(dir, 'state', 'history', 'agent-a-ship-it.json')
    mkdirSync(history, { recursive: true })
    const tasks = shipATasks()
    fake.tasks.push(...tasks)
    boardSees(bin, tasks)
    writeFileSync(join(dir, 'state', 'removed-tasks.json'), JSON.stringify({
      cards: [{ key: 'spec:done', title: 'Done', specFile: null, taskIds: ['task_removed'], removedAt: '2026-11-09T08:00:00Z' }]
    }))
    await loadBoard(worker)

    assert.match(await removeError(worker, SHIP_A_KEY) ?? '', /deleting its files failed/)
    assert.ok(!existsSync(join(dir, 'tasks', 'agent-b-consult-ship-it.md')), 'the linked spec was deleted before the failure')
    assert.ok((await readRuns(dir)).some((run) => run.taskId === 'task_4'), 'its run record is still present before the retry')
    rmdirSync(history)

    const result = (await worker.request('task.remove', { key: SHIP_A_KEY })) as { message: string }
    assert.match(result.message, /^Removed "Ship it"\./)
    assert.deepEqual(await readRuns(dir), [shipARun('task_other', 'spec:agent-a-other', 'agent-a', 'work')])
  },
  { ...REMOVE_TEAM, runs: [...shipARuns(), shipARun('task_removed', 'spec:done', 'agent-a', 'work')], workers: shipAWorkers() }
))

test("when the run records cannot be written, the card's own spec stays and the card comes back with its own rounds", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    shipASpecs(),
    async ({ dir, bin, fake, worker }) => {
      wt = shipAOnDisk(dir, fake)
      const runs = join(dir, 'state', 'orchestra-runs.json')
      const tasks = shipATasks()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await loadBoard(worker)
      const writeError = 'run records could not be replaced'
      setRenameWholeFileForTests(async (from, to) => {
        if (to === runs) throw new Error(writeError)
        await rename(from, to)
      })
      const message = (await removeError(worker, SHIP_A_KEY).finally(() => setRenameWholeFileForTests())) ?? ''
      assert.ok(message.startsWith(`"Ship it" was not removed: deleting its files failed: ${writeError}.`), message)
      assert.ok(message.includes('Kept the 2 Orca tasks of the deleted specs recorded as removed (task_3, task_4).'), message)
      assert.ok(message.includes(`Deleted ${SHIP_A_FILES.slice(0, -1).join(', ')}. The card stays on the board`), message)
      assert.ok(existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')), "the card's own spec is not deleted")
      assert.deepEqual(removedRecord(dir), [{ key: SHIP_A_KEY, title: 'Ship it', taskIds: ['task_3', 'task_4'] }])
      assert.deepEqual(await readRuns(dir), shipARuns(), 'the run records survive the failed replacement')
      assert.deepEqual(readdirSync(join(dir, 'state')).filter((name) => name.endsWith('.tmp')), [], 'the failed write leaves no temporary file')
      const after = await loadBoard(worker)
      const card = after.items.find((item) => item.key === SHIP_A_KEY)
      assert.deepEqual([card?.taskId, card?.olderTaskIds], ['task_2', ['task_1']], 'the card is back with its rounds, no inline card for them')
      assert.ok(!after.items.some((item) => item.key !== SHIP_A_KEY && ['task_1', 'task_2', 'task_3', 'task_4'].includes(item.taskId ?? '')))
    },
    { ...REMOVE_TEAM, runs: shipARuns(), workers: shipAWorkers() }
  ), () => removeTempFolder(wt))
})

test('a card with no Orca task whose spec cannot be deleted reports the history file already deleted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-team-'))
  return runWithCleanup(async () => {
    mkdirSync(join(dir, 'state', 'history'), { recursive: true })
    writeFileSync(join(dir, 'state', 'history', 'agent-a-ship-it.json'), '{}\n')
    // A folder in the spec's place cannot be deleted as a file: the last delete fails after the history went.
    mkdirSync(join(dir, 'tasks', 'agent-a-ship-it.md'), { recursive: true })
    const untouched = async (): Promise<never> => {
      throw new Error('a card with no Orca task and no branch calls neither Orca nor git')
    }
    const outcome = await removeCardSteps(
      { orca: untouched, git: untouched, stop: untouched, cancel: untouched },
      {
        repoRoot: dir,
        teamFolder: dir,
        card: { key: 'agent-a-ship-it', title: 'Ship it', specFile: 'tasks/agent-a-ship-it.md' },
        taskIds: [],
        running: [],
        cancel: [],
        otherRun: [],
        branch: null,
        files: ['state/history/agent-a-ship-it.json', 'tasks/agent-a-ship-it.md'],
        fileTasks: {},
        keys: ['agent-a-ship-it']
      }
    )
    assert.equal(outcome.ok, false)
    assert.match(outcome.message, /deleting its files failed:.+ Done: Deleted state\/history\/agent-a-ship-it\.json\. The card stays/)
    assert.ok(!/Nothing was changed/.test(outcome.message), 'the deleted history file is reported')
    assert.ok(!existsSync(join(dir, 'state', 'history', 'agent-a-ship-it.json')))
  }, () => removeTempFolder(dir))
})

test("Remove card goes past a session Orca holds no terminal for, stops at one Orca keeps, and keeps what it recorded when a later step fails", () => {
  const folders: string[] = []
  return runWithCleanup(async () => {
    const team = () => {
      const dir = mkdtempSync(join(tmpdir(), 'orchestra-team-'))
      folders.push(dir)
      return dir
    }
    const orcaOf = (release: { state: string; reason?: string }) => async (args: string[]) => {
      const command = args.slice(0, 2).join(' ')
      if (command === 'orchestration worker-list') {
        return { workers: [{ dispatchId: 'ctx_task_1', taskId: 'task_1', terminal: 'term_work', terminalState: 'retained' }], scope: { source: 'all' } }
      }
      if (command === 'orchestration worker-release') return { dispatchId: args[3], ...release }
      throw new Error(`No answer for orca ${args.join(' ')}`)
    }
    const untouched = async (): Promise<never> => {
      throw new Error('a card with no branch calls neither git nor worktrees')
    }
    const input = (dir: string) => ({
      repoRoot: dir,
      teamFolder: dir,
      card: { key: 'agent-a-ship-it', title: 'Ship it', specFile: null },
      taskIds: ['task_1'],
      running: [],
      cancel: [],
      otherRun: [],
      branch: null,
      files: [],
      fileTasks: {},
      keys: ['agent-a-ship-it']
    })

    // Orca holds no terminal for the Dispatch: the step passes and the removal goes on.
    const noTerminal = team()
    const removed = await removeCardSteps({ orca: orcaOf({ state: 'retained', reason: 'no_owned_resource' }), git: untouched, stop: async () => undefined, cancel: untouched }, input(noTerminal))
    assert.equal(removed.ok, true, removed.message)
    assert.match(removed.message, /^Removed "Ship it"\. 1 session had no terminal left to close\. Recorded its Orca task as removed \(task_1\)\.$/)
    assert.ok(!removed.message.includes('kept open'), removed.message)
    assert.deepEqual([...(await readNoTerminalSessions(noTerminal))], ['ctx_task_1'], 'remembered for the card Left over if it ever came back')

    // A session Orca keeps still stops the removal there.
    const kept = team()
    const stopped = await removeCardSteps({ orca: orcaOf({ state: 'retained', reason: 'user_kept' }), git: untouched, stop: async () => undefined, cancel: untouched }, input(kept))
    assert.equal(stopped.ok, false)
    assert.match(stopped.message, /^"Ship it" was not removed: closing its sessions failed: Orca kept open: ctx_task_1 \(retained, user_kept\)\. Nothing was changed\. Not done: remove its worktree and branch; record its Orca tasks as removed; delete its files\./)
    assert.deepEqual([...(await readNoTerminalSessions(kept))], [])

    // A later step failing leaves the card on the board: what the sessions step recorded stays, so Left over counts nothing.
    const later = team()
    mkdirSync(join(later, 'notes', 'no-terminal.md'), { recursive: true })
    writeFileSync(join(later, 'notes', 'no-terminal.md', 'note.txt'), 'nothing to see')
    const failed = await removeCardSteps(
      { orca: orcaOf({ state: 'retained', reason: 'no_owned_resource' }), git: untouched, stop: async () => undefined, cancel: untouched },
      { ...input(later), files: ['notes/no-terminal.md'] }
    )
    assert.equal(failed.ok, false)
    assert.match(failed.message, /deleting its files failed: .+ The card stays on the board/)
    assert.match(failed.message, /Done: 1 session had no terminal left to close\./)
    // The record of the card's Orca tasks is taken back with the failure; the sessions Orca holds no terminal for stay.
    assert.deepEqual(removedRecord(later), [], 'the removal is rolled back')
    assert.deepEqual([...(await readNoTerminalSessions(later))], ['ctx_task_1'])
  }, () => folders.forEach((dir) => removeTempFolder(dir)))
})

test("a session that is not the card's open in its worktree refuses the removal, and nothing changes; a busy terminal there is listed", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    shipASpecs(),
    async ({ dir, bin, fake, worker }) => {
      wt = shipAOnDisk(dir, fake)
      fake.terminals.push({ handle: 'term_shell', title: 'Dev server', worktreePath: wt, connected: true, orphaned: false, lastOutputAt: Date.now() })
      const tasks = shipATasks()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await loadBoard(worker)
      const ready = ((await worker.request('task.removePlan', { key: SHIP_A_KEY })) as { plan: RemovalPlan }).plan
      assert.deepEqual([ready.refused, ready.worktree?.activeShells], [null, ['"Dev server"']], 'a busy terminal does not refuse, the confirmation names it')

      fake.terminals.push({ handle: 'term_person', title: 'My session', worktreePath: wt, connected: true, orphaned: false, agentIdentity: 'claude' })
      const { plan } = (await worker.request('task.removePlan', { key: SHIP_A_KEY })) as { plan: RemovalPlan }
      assert.match(plan.refused ?? '', /a session that is not this card's is open in its worktree \(claude in "My session"\): close it first/)
      assert.equal(await removeError(worker, SHIP_A_KEY), plan.refused)
      assert.deepEqual(fake.stops, [])
      assert.deepEqual(cleanupCalls(fake), [], 'no session closed, no worktree removed')
      assert.ok(existsSync(wt) && hasShipABranch(dirname(dir)))
      assert.ok(existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')) && !existsSync(join(dir, 'state', 'removed-tasks.json')))
    },
    { ...REMOVE_TEAM, runs: shipARuns(), workers: shipAWorkers() }
  ), () => removeTempFolder(wt))
})

for (const reviews of ['auto', 'ask'] as const) {
  test(`once removed, a card's task that reports starts no review and no notice, and nothing waits for you (reviews ${reviews})`, () =>
    withBoard(
      { 'agent-a-ship-it.md': TASK_A },
      async ({ bin, fake, worker, host }) => {
        const round = { ...taskA('task_1'), status: 'dispatched' }
        fake.tasks.push(round)
        boardSees(bin, fake.tasks)
        assert.equal((await taskACard(worker))?.column, 'In Progress')
        await worker.request('task.remove', { key: TASK_A_KEY })
        // The worker reports after all: Orca shows its task completed with a report.
        finish(round)
        boardSees(bin, fake.tasks)
        for (let refresh = 0; refresh < 3; refresh += 1) {
          const after = await loadBoard(worker)
          assert.deepEqual(after.items.map((item) => item.key), [])
          await sleep(300)
        }
        assert.equal(fake.starts.length, 0, 'no review starts')
        assert.ok(!notices(worker).some((message) => message.includes('Ship it')), 'no notice of the removed card')
        assert.ok(!String(statusText(host)).includes('need you'), 'the status bar counts nothing waiting for you')
      },
      { git: true, agents: [AGENT_A, AGENT_B], board: { reviews }, workers: [retained('task_1')] }
    ))
}

test('orchestra-board remove removes an inline card for good and says what it removed; a Merged card and an unknown task are refused with the reason', () => {
  const loose: OrcaTaskRow = { id: 'task_9', spec: '# Task: Tidy the logs\n\nTidy them.\n', status: 'completed', task_title: 'Agent A: Tidy the logs', created_at: '2026-11-09 08:00:00' }
  const merged = `${SHIP_A.trimEnd()}\n\n## Review\nMerged — 2026-11-09 10:00 UTC (user via Orchestra Board).\n`
  return withBoard(
    { 'agent-a-ship-it.md': merged },
    async ({ dir, bin, fake, worker }) => {
      fake.tasks.push(loose)
      boardSees(bin, [loose])
      const before = await loadBoard(worker)
      assert.ok(before.items.some((item) => item.key === 'task:task_9'), 'an Orca task with no spec file is a card of its own')
      assert.equal(before.items.find((item) => item.key === SHIP_A_KEY)?.state, 'merged')

      writeRequest(dir, 'remove-loose.json', { action: 'remove', task: 'task_9' })
      const message = 'Removed "Agent A: Tidy the logs". Closed 1 session of the task. Recorded its Orca task as removed (task_9).'
      assert.deepEqual(await requestOutcome(worker, dir, 'remove-loose.json'), { ok: true, message })
      for (let refresh = 0; refresh < 2; refresh += 1) assert.ok(!(await loadBoard(worker)).items.some((item) => item.taskId === 'task_9'), 'the inline card does not come back')

      const { plan } = (await worker.request('task.removePlan', { key: SHIP_A_KEY })) as { plan: RemovalPlan }
      assert.equal(plan.refused, `"Ship it" is Merged: its work is in the base branch's history, so it cannot be removed.`)
      writeRequest(dir, 'remove-merged.json', { action: 'remove', task: 'Ship it' })
      assert.deepEqual(await requestOutcome(worker, dir, 'remove-merged.json'), { ok: false, message: plan.refused })
      assert.ok(existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')))
      writeRequest(dir, 'remove-unknown.json', { action: 'remove', task: 'Ship the moon' })
      assert.deepEqual(await requestOutcome(worker, dir, 'remove-unknown.json'), { ok: false, message: 'No card on the board is titled "Ship the moon" or has that spec file. `orchestra-board tasks` lists the cards.' })
      assert.ok(notices(worker).includes(`orchestra-board remove "task_9": ${message}`))
    },
    { agents: [AGENT_A, AGENT_B], workers: [retained('task_9')] }
  )
})

/** Ship it with no Branch line: it runs in the team's checkout. */
const SHIP_HERE = `${HEAD_A}# Task: Ship it\n\n**Priority:** P1\n\nShip it.\n`

test("a removed card's Orca tasks are left out of the board Run's task list the board's own starts and reviews read", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_HERE },
    async ({ dir, bin, fake, worker }) => {
      // A task of a removed card whose copy of the spec has the same title as a new card's.
      const old: OrcaTaskRow = { id: 'task_1', spec: SHIP_HERE, status: 'dispatched', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }
      fake.tasks.push(old)
      boardSees(bin, [old])
      writeFileSync(join(dir, 'state', 'removed-tasks.json'), JSON.stringify({ cards: [{ key: 'spec:agent-a-ship-it-old', title: 'Ship it (old)', specFile: 'tasks/agent-a-ship-it-old.md', taskIds: ['task_1'], removedAt: '2026-11-09T09:00:00.000Z' }] }))
      const card = (await loadBoard(worker)).items.find((item) => item.key === SHIP_A_KEY)
      assert.deepEqual([card?.column, card?.taskId], ['Backlog', null], "the removed task is not this card's round")
      const started = (await worker.request('task.move', { key: SHIP_A_KEY, to: 'In Progress' })) as { message: string }
      assert.match(started.message, /^Agent A started on it \(Orca task task_2\)/, 'the removed task does not count as an earlier start')
    },
    { agents: [AGENT_A, AGENT_B] }
  ))

test('a dependency on the former spec ID of a removed card waits for a person to start it', () => {
  const oldRef = 'former-agent-ship-it'
  const oldPath = 'tasks/FORMER-AGENT-ship-it.MD'
  const missing = 'former-agent-missing'
  const followKey = 'spec:agent-a-follow-it'
  const mixedKey = 'spec:agent-a-follow-both'
  return withBoard(
    {
      'agent-a-ship-it.md': SHIP_HERE,
      'agent-a-follow-it.md': FOLLOW_A.replace('**Depends on:** Ship it', `**Depends on:** ${oldRef}`),
      'agent-a-follow-both.md': `${HEAD_A}# Task: Follow both\n\n**Depends on:** ${oldPath}; ${missing}\n\nFollow both.\n`
    },
    async ({ dir, fake, worker }) => {
      const teamFile = join(dir, 'team.json')
      const team = JSON.parse(readFileSync(teamFile, 'utf8')) as Record<string, unknown>
      writeFileSync(teamFile, JSON.stringify({ ...team, renamed: { 'former-agent': 'agent-a' } }))
      const before = await loadBoard(worker)
      assert.equal(before.items.find((item) => item.key === followKey)?.label, 'Waiting for: Ship it')
      await worker.request('task.remove', { key: SHIP_A_KEY })

      const after = await loadBoard(worker)
      const follow = after.items.find((item) => item.key === followKey)
      const removed = `${oldRef} (removed task)`
      assert.deepEqual([follow?.state, follow?.label, follow?.waitingForRemoved], ['waiting', `Waiting for: ${removed}`, [removed]])
      assert.deepEqual(after.problems.find((problem) => problem.key === followKey)?.issues, [
        { line: 'Depends on', ref: oldRef, text: `Depends on "${oldRef}", a removed task: start it, or edit the line` }
      ])
      const mixed = after.items.find((item) => item.key === mixedKey)
      const removedPath = `${oldPath} (removed task)`
      assert.deepEqual([mixed?.label, mixed?.waitingForRemoved], [`Waiting for: ${removedPath}; ${missing} (no such task)`, [removedPath]])

      await settle(worker)
      assert.deepEqual(fake.starts, [], 'the board leaves removed dependencies waiting')
      await assert.rejects(
        () => worker.request('task.move', { key: mixedKey, to: 'In Progress' }),
        (error: unknown) => error instanceof Error && error.message.includes(`It waits for ${missing} (no such task).`) && error.message.includes(`It also waits for ${removedPath},`)
      )
      await worker.request('task.move', { key: followKey, to: 'In Progress' })
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-follow-it.md'])
    },
    { agents: [AGENT_A] }
  )
})

// Replacing a card: a removal that names the card taking its place moves the links to it.
const OLD_API = `${HEAD_A}# Task: Old API\n\n**Priority:** P1\n**Depends on:** Design the schema\n**Start:** manual\n\nOld API.\n`
const NEW_API = `${HEAD_A}# Task: New API\n\n**Priority:** P1\n**Depends on:** Old API\n\nNew API.\n`
const API_DOCS = `${HEAD_A}# Task: API docs\n\n**Priority:** P2\n**Depends on:** tasks/agent-a-old-api.md; Design the schema\n\nDocs.\n`
const API_NOTES = `${HEAD_A}# Task: API notes\n\n**Priority:** P2\n**Depends on:** Old API\n\nNotes.\n`
const API_DEMO = `${HEAD_A}# Task: API demo\n\n**Priority:** P3\n**Depends on:** Old API\n\nDemo.\n\n## Review\nApproved — 2026-11-08 (user via Orchestra Board).\n`
const OLD_API_KEY = 'spec:agent-a-old-api'
const NEW_API_KEY = 'spec:agent-a-new-api'
const apiSpecs = (): Record<string, string> => ({ 'design-schema.md': DONE_SCHEMA, 'agent-a-old-api.md': OLD_API, 'agent-a-new-api.md': NEW_API, 'agent-a-api-docs.md': API_DOCS, 'agent-a-api-notes.md': API_NOTES, 'agent-a-api-demo.md': API_DEMO })
/** API notes started: Orca has its task, completed, so the card is Under Review. */
const apiNotesTask = (): OrcaTaskRow => ({ id: 'task_notes', spec: API_NOTES, status: 'completed', task_title: 'Agent A: API notes', created_at: '2026-11-09 08:00:00' })
const specText = (dir: string, name: string) => readFileSync(join(dir, 'tasks', name), 'utf8')
const dependsLine = (text: string) => /^\*\*Depends on:\*\*.*$/m.exec(text)?.[0] ?? null
const briefOf = (text: string) => text.split(/^## Review\s*$/m)[0].trimEnd()
const REMOVE_AGENTS = { agents: [AGENT_A, AGENT_B] }
const replaceError = (worker: MountedWorker, replacedBy: string) =>
  worker.request('task.remove', { key: OLD_API_KEY, replacedBy }).then(
    () => null,
    (error: Error) => error.message
  )

test('Remove card with a replacement: unstarted dependents wait for it, started and Done ones keep their line, it gains the removed waits, and History says so', () =>
  withBoard(apiSpecs(), async ({ dir, bin, fake, worker }) => {
    fake.tasks.push(apiNotesTask())
    boardSees(bin, fake.tasks)
    const before = await loadBoard(worker)
    assert.deepEqual(
      ['Old API', 'New API', 'API docs'].map((title) => before.items.find((item) => item.title === title)?.state),
      ['not-started', 'waiting', 'waiting']
    )

    const { plan } = (await worker.request('task.removePlan', { key: OLD_API_KEY, replacedBy: NEW_API_KEY })) as { plan: RemovalPlan }
    assert.equal(plan.refused, null)
    assert.deepEqual(plan.replacement, { key: NEW_API_KEY, title: 'New API', started: false, moved: ['API docs'], kept: ['API demo', 'API notes'], gains: ['Design the schema'], lost: [] })
    assert.equal(((await worker.request('task.removePlan', { key: OLD_API_KEY })) as { plan: RemovalPlan }).plan.replacement, null, 'no replacement named, no moves')
    assert.equal(dependsLine(specText(dir, 'agent-a-api-docs.md')), '**Depends on:** tasks/agent-a-old-api.md; Design the schema', 'reading the plan changes nothing')

    const removed = (await worker.request('task.remove', { key: OLD_API_KEY, replacedBy: NEW_API_KEY })) as { message: string }
    assert.equal(removed.message, 'Removed "Old API". "API docs" waits for "New API" now. "New API" waits for Design the schema too. Deleted tasks/agent-a-old-api.md.')
    assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-old-api.md')))
    // The unstarted dependent: the removed card's entry (here its spec file) becomes the replacement's title, the rest stays.
    assert.equal(dependsLine(specText(dir, 'agent-a-api-docs.md')), '**Depends on:** New API; Design the schema')
    // The replacement drops the removed card it waited for and keeps the removed card's wait.
    // The board may start it at once (below), adding its start sections after the brief.
    assert.ok(specText(dir, 'agent-a-new-api.md').startsWith(NEW_API.replace('**Depends on:** Old API', '**Depends on:** Design the schema').trimEnd()), 'only the Depends on line of the brief changes')
    assert.equal(specText(dir, 'agent-a-api-notes.md'), API_NOTES, "a started card's spec is never edited")
    assert.equal(specText(dir, 'agent-a-api-demo.md'), API_DEMO, "a Done card's spec is never edited")

    // The replacement's waits are all Done: it starts as any ready card does, by its assignee.
    await refreshUntil(worker, () => notices(worker).find((message) => message === 'Dependencies done. Started "New API" by Agent A.'))
    assert.deepEqual(fake.starts.map(specArg), ['agent-a-new-api.md'])
    const after = await loadBoard(worker)
    const docs = after.items.find((item) => item.title === 'API docs') as BoardItem
    const replacement = after.items.find((item) => item.title === 'New API') as BoardItem
    assert.deepEqual([docs.state, docs.waitingForRemoved ?? []], ['waiting', []], 'it waits for the replacement, not for a removed task')
    assert.deepEqual(
      linkedCards(docs, after.items).blockedBy.map((link) => [link.item.title, link.waited]),
      [
        ['New API', true],
        ['Design the schema', false]
      ],
      'Is blocked by shows the replacement'
    )
    assert.ok(linkedCards(replacement, after.items).blocks.some((link) => link.item.title === 'API docs'), 'the replacement Blocks it')
    const notes = after.items.find((item) => item.title === 'API notes') as BoardItem
    assert.deepEqual(notes.dependsOn, ['Old API'], 'the started dependent keeps its line')

    assert.ok(historySteps(replacement).some((step) => step.title === 'Replaces Old API'), "the replacement's History")
    assert.ok(historySteps(docs).some((step) => step.title === 'Now waits for New API (replaced Old API)'), "the moved dependent's History")
    assert.ok(!historySteps(notes).some((step) => step.title.startsWith('Now waits for')), 'a dependent that did not move has no such line')
  }, REMOVE_AGENTS))

test('a started replacement keeps its spec above its Review lines; the confirmation names the open waits it does not keep, not a Done one or one it lists already', () => {
  const oldSpec = OLD_API.replace('**Depends on:** Design the schema', '**Depends on:** Design the schema; Gate; Prep')
  const started = NEW_API.replace('**Depends on:** Old API', '**Depends on:** gate')
  const gate = `${HEAD_A}# Task: Gate\n\n**Priority:** P1\n**Start:** manual\n\nGate.\n`
  const prep = `${HEAD_A}# Task: Prep\n\n**Priority:** P1\n**Start:** manual\n\nPrep.\n`
  const newTask: OrcaTaskRow = { id: 'task_new', spec: started, status: 'completed', task_title: 'Agent A: New API', created_at: '2026-11-09 08:00:00' }
  return withBoard({ 'design-schema.md': DONE_SCHEMA, 'agent-a-old-api.md': oldSpec, 'agent-a-new-api.md': started, 'agent-a-gate.md': gate, 'agent-a-prep.md': prep, 'agent-a-api-docs.md': API_DOCS }, async ({ dir, bin, fake, worker }) => {
    fake.tasks.push(newTask)
    boardSees(bin, fake.tasks)
    await loadBoard(worker)
    const { plan } = (await worker.request('task.removePlan', { key: OLD_API_KEY, replacedBy: NEW_API_KEY })) as { plan: RemovalPlan }
    assert.deepEqual(plan.replacement, { key: NEW_API_KEY, title: 'New API', started: true, moved: ['API docs'], kept: [], gains: [], lost: ['Prep'] })
    const removed = (await worker.request('task.remove', { key: OLD_API_KEY, replacedBy: NEW_API_KEY })) as { message: string }
    assert.equal(removed.message, 'Removed "Old API". "API docs" waits for "New API" now. "New API" has started, so it does not wait for Prep. Deleted tasks/agent-a-old-api.md.')
    const text = specText(dir, 'agent-a-new-api.md')
    assert.equal(briefOf(text), briefOf(started), "the started replacement's spec is unchanged above its Review lines")
    assert.match(text, /\n## Review\nReplaces — \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(user via Orchestra Board\)\. Old API\n$/, 'only its History line is added')
    assert.equal(dependsLine(specText(dir, 'agent-a-api-docs.md')), '**Depends on:** New API; Design the schema')
  }, REMOVE_AGENTS)
})

test('a replacement that is the removed card, a Done card or an unknown card is refused with the reason, and nothing changes', () =>
  withBoard(apiSpecs(), async ({ dir, worker }) => {
    await loadBoard(worker)
    assert.equal(await replaceError(worker, OLD_API_KEY), '"Old API" cannot replace itself: name the card that takes its place.')
    assert.equal(await replaceError(worker, 'spec:design-schema'), '"Design the schema" is Done, so it cannot replace "Old API": name a card that is not Done.')
    assert.equal(await replaceError(worker, 'spec:agent-a-nothing'), 'The card named to replace it is no longer on the board: pick another.')
    const { plan } = (await worker.request('task.removePlan', { key: OLD_API_KEY, replacedBy: 'spec:design-schema' })) as { plan: RemovalPlan }
    assert.equal(plan.refused, '"Design the schema" is Done, so it cannot replace "Old API": name a card that is not Done.', 'the confirmation says it too')

    writeRequest(dir, 'replace-self.json', { action: 'remove', task: 'Old API', replacedBy: 'tasks/agent-a-old-api.md' })
    assert.deepEqual(await requestOutcome(worker, dir, 'replace-self.json'), { ok: false, message: '"Old API" cannot replace itself: name the card that takes its place.' })
    writeRequest(dir, 'replace-done.json', { action: 'remove', task: 'Old API', replacedBy: 'Design the schema' })
    assert.deepEqual(await requestOutcome(worker, dir, 'replace-done.json'), { ok: false, message: '"Design the schema" is Done, so it cannot replace "Old API": name a card that is not Done.' })
    writeRequest(dir, 'replace-unknown.json', { action: 'remove', task: 'Old API', replacedBy: 'Newest API' })
    assert.deepEqual(await requestOutcome(worker, dir, 'replace-unknown.json'), { ok: false, message: '--replaced-by: No card on the board is titled "Newest API" or has that spec file. `orchestra-board tasks` lists the cards.' })

    for (const [name, text] of Object.entries(apiSpecs())) assert.equal(specText(dir, name), text, `${name} is unchanged`)
    assert.ok(!existsSync(join(dir, 'state', 'removed-tasks.json')), 'nothing is removed')
  }, REMOVE_AGENTS))

test('Remove card refuses a cycle through a moved dependent and preserves the specs, card, worktree and branch', () => {
  const branch = 'orchestra/agent-a-old-api'
  const specs = {
    ...apiSpecs(),
    'agent-a-old-api.md': OLD_API.replace('**Priority:** P1', `**Priority:** P1\n**Branch:** ${branch}`),
    'agent-a-new-api.md': NEW_API.replace('**Depends on:** Old API', '**Depends on:** API docs')
  }
  return withBoard(specs, async ({ dir, fake, worker }) => {
    const repo = dirname(dir)
    const wt = join(repo, 'old-worktree')
    git(repo, 'worktree', 'add', '-q', '-b', branch, wt)
    writeFileSync(join(wt, 'draft.txt'), 'draft\n')
    fake.worktrees.push({ id: `repo1::${wt}`, repoId: 'repo1', path: wt, branch: `refs/heads/${branch}`, baseRef: 'main' })
    const head = String(git(wt, 'rev-parse', 'HEAD'))
    await loadBoard(worker)

    const { plan } = (await worker.request('task.removePlan', { key: OLD_API_KEY, replacedBy: NEW_API_KEY })) as { plan: RemovalPlan }
    const message = '"New API" would wait for itself: "New API" → "API docs" → "New API". Edit the **Depends on:** line of one of these cards, then remove again.'
    assert.equal(plan.refused, message)
    assert.equal(plan.worktree?.branch, branch)
    assert.equal(plan.worktree?.path, wt)
    assert.equal(await replaceError(worker, NEW_API_KEY), message)
    assert.ok((await loadBoard(worker)).items.some((item) => item.key === OLD_API_KEY))
    assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), Object.keys(specs).sort())
    for (const [name, value] of Object.entries(specs)) assert.equal(specText(dir, name), value)
    assert.equal(readFileSync(join(wt, 'draft.txt'), 'utf8'), 'draft\n')
    assert.equal(String(git(repo, 'rev-parse', branch)), head)
    assert.match(String(git(repo, 'worktree', 'list', '--porcelain')), /branch refs\/heads\/orchestra\/agent-a-old-api/)
  }, { ...REMOVE_AGENTS, git: true })
})

test('orchestra-board remove --replaced-by prints the cycle through an inherited wait and exits 1', () => {
  const specs = {
    'agent-a-old-api.md': OLD_API.replace('**Depends on:** Design the schema', '**Depends on:** API docs'),
    'agent-a-new-api.md': NEW_API,
    'agent-a-api-docs.md': API_DOCS.replace('**Depends on:** tasks/agent-a-old-api.md; Design the schema', '**Depends on:** New API')
  }
  return withBoard(specs, async ({ dir, worker }) => {
    await loadBoard(worker)
    const { exitCode, printed, diagnostics } = await runBoardCli(worker, dir, ['remove', 'Old API', '--replaced-by', 'New API'])
    assert.equal(exitCode, 1, diagnostics)
    assert.equal(printed, '"New API" would wait for itself: "New API" → "API docs" → "New API". Edit the **Depends on:** line of one of these cards, then remove again.')
    assert.ok((await loadBoard(worker)).items.some((item) => item.key === OLD_API_KEY))
    assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), Object.keys(specs).sort())
    for (const [name, value] of Object.entries(specs)) assert.equal(specText(dir, name), value)
    assert.ok(!existsSync(join(dir, 'state', 'removed-tasks.json')))
  }, REMOVE_AGENTS)
})

test('orchestra-board remove with an agent signs the replacement\'s and each moved dependent\'s History lines as that agent, as a steer is signed', () =>
  withBoard(apiSpecs(), async ({ dir, worker }) => {
    await loadBoard(worker)
    writeRequest(dir, 'replace-agent.json', { action: 'remove', task: 'tasks/agent-a-old-api.md', replacedBy: 'New API', agent: 'Agent B' })
    // API notes has not started here, so it moves too.
    const message = 'Removed "Old API". "API docs" waits for "New API" now. "API notes" waits for "New API" now. "New API" waits for Design the schema too. Deleted tasks/agent-a-old-api.md.'
    assert.deepEqual(await requestOutcome(worker, dir, 'replace-agent.json'), { ok: true, message })
    assert.match(specText(dir, 'agent-a-new-api.md'), /\n## Review\nReplaces — \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(agent-b via Orchestra Board\)\. Old API\n$/, "the replacement's line is signed by the agent")
    assert.match(specText(dir, 'agent-a-api-docs.md'), /\nNow waits for — \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(agent-b via Orchestra Board\)\. New API \(replaced Old API\)\n$/, "the moved dependent's line is signed by the agent")
    assert.match(specText(dir, 'agent-a-api-notes.md'), /\nNow waits for — \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(agent-b via Orchestra Board\)\. New API \(replaced Old API\)\n$/, 'each moved dependent is signed')
    const docs = (await boardItems(worker)).find((item) => item.title === 'API docs') as BoardItem
    assert.equal(historySteps(docs).find((step) => step.title === 'Now waits for New API (replaced Old API)')?.by, 'agent-b via Orchestra Board')
  }, REMOVE_AGENTS))

test('a lead, an agent with no CLI, may sign a removal with the agent it names', () =>
  withBoard(apiSpecs(), async ({ dir, worker }) => {
    await loadBoard(worker)
    writeRequest(dir, 'replace-lead.json', { action: 'remove', task: 'Old API', replacedBy: 'New API', agent: 'Agent Lead' })
    const outcome = await requestOutcome(worker, dir, 'replace-lead.json')
    assert.equal(outcome.ok, true, outcome.message)
    assert.match(specText(dir, 'agent-a-new-api.md'), /\n## Review\nReplaces — \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(agent-lead via Orchestra Board\)\. Old API\n$/, 'a lead signs as itself')
  }, { agents: [AGENT_A, AGENT_B, LEAD_NO_CLI] }))

test('a removal that names no agent of the team is refused with the team\'s agents, and every spec, card, worktree and branch stays as it was', () => {
  const branch = 'orchestra/agent-a-old-api'
  const specs = { ...apiSpecs(), 'agent-a-old-api.md': OLD_API.replace('**Priority:** P1', `**Priority:** P1\n**Branch:** ${branch}`) }
  return withBoard(specs, async ({ dir, fake, worker }) => {
    const repo = dirname(dir)
    const wt = join(repo, 'old-worktree')
    git(repo, 'worktree', 'add', '-q', '-b', branch, wt)
    writeFileSync(join(wt, 'draft.txt'), 'draft\n')
    fake.worktrees.push({ id: `repo1::${wt}`, repoId: 'repo1', path: wt, branch: `refs/heads/${branch}`, baseRef: 'main' })
    const head = String(git(wt, 'rev-parse', 'HEAD'))
    await loadBoard(worker)

    writeRequest(dir, 'replace-nobody.json', { action: 'remove', task: 'Old API', replacedBy: 'New API', agent: 'nobody' })
    assert.deepEqual(await requestOutcome(worker, dir, 'replace-nobody.json'), {
      ok: false,
      message: '"nobody" is no agent of the team. The agents are: Agent A (agent-a), Agent B (agent-b).'
    })
    for (const [name, value] of Object.entries(specs)) assert.equal(specText(dir, name), value, `${name} is unchanged`)
    assert.ok(!existsSync(join(dir, 'state', 'removed-tasks.json')), 'nothing is removed')
    assert.ok((await loadBoard(worker)).items.some((item) => item.key === OLD_API_KEY), 'the card stays')
    assert.equal(readFileSync(join(wt, 'draft.txt'), 'utf8'), 'draft\n')
    assert.equal(String(git(repo, 'rev-parse', branch)), head)
  }, { ...REMOVE_AGENTS, git: true })
})

test('when a link cannot move, nothing is removed, the specs already written get their text back, and the board says which spec failed', () =>
  withBoard(apiSpecs(), async ({ dir, worker }) => {
    await loadBoard(worker)
    // The replacement's spec is written last: the dependent's change is written first, then given back.
    const locked = join(dir, 'tasks', 'agent-a-new-api.md')
    setRenameWholeFileForTests(async (from, to) => {
      if (to === locked) throw new Error('spec could not be replaced')
      await rename(from, to)
    })
    const message = await replaceError(worker, NEW_API_KEY).finally(() => setRenameWholeFileForTests())
    assert.match(
      message ?? '',
      /^"Old API" was not removed: moving its links to "New API" failed: the spec of "New API" could not be written \(.+\), so no link moved\. Nothing was changed\. Not done: stop its running work; close its sessions; remove its worktree and branch; record its Orca tasks as removed; delete its files\. The card stays on the board; Remove card tries again\.$/
    )
    for (const [name, text] of Object.entries(apiSpecs())) assert.equal(specText(dir, name), text, `${name} is unchanged`)
    assert.ok(!existsSync(join(dir, 'state', 'removed-tasks.json')))
    assert.ok((await loadBoard(worker)).items.some((item) => item.key === OLD_API_KEY), 'the card stays')
  }, REMOVE_AGENTS))

test('orchestra-board remove --replaced-by does what Remove card with Replaced by does and prints what moved; a removal tried again adds no second Replaces line', () =>
  withBoard(apiSpecs(), async ({ dir, worker }) => {
    // An earlier try that moved the links before a later step failed left this line.
    const earlier = 'Replaces — 2026-11-16 10:00 UTC (user via Orchestra Board). Old API'
    writeFileSync(join(dir, 'tasks', 'agent-a-new-api.md'), `${NEW_API}\n## Review\n${earlier}\n`)
    await loadBoard(worker)
    writeRequest(dir, 'replace.json', { action: 'remove', task: 'tasks/agent-a-old-api.md', replacedBy: 'New API' })
    // API notes has not started here, so it moves too.
    const message = 'Removed "Old API". "API docs" waits for "New API" now. "API notes" waits for "New API" now. "New API" waits for Design the schema too. Deleted tasks/agent-a-old-api.md.'
    assert.deepEqual(await requestOutcome(worker, dir, 'replace.json'), { ok: true, message })
    assert.equal(dependsLine(specText(dir, 'agent-a-api-docs.md')), '**Depends on:** New API; Design the schema')
    assert.ok(notices(worker).includes(`orchestra-board remove "tasks/agent-a-old-api.md" --replaced-by "New API": ${message}`))
    assert.equal(specText(dir, 'agent-a-new-api.md').split('\nReplaces — ').length, 2, 'one Replaces line')
    // No agent named: the lines the removal writes are the person's, as Remove card's are.
    assert.match(specText(dir, 'agent-a-new-api.md'), /\nReplaces — \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(user via Orchestra Board\)\. Old API\n$/, "the replacement's line is the person's without an agent")
    const after = await boardItems(worker)
    for (const title of ['API docs', 'API notes']) {
      const item = after.find((card) => card.title === title) as BoardItem
      assert.equal(historySteps(item).find((step) => step.title === 'Now waits for New API (replaced Old API)')?.by, PERSON_AUTHOR, `"${title}" waits for the replacement with the person's line without an agent`)
    }
  }, REMOVE_AGENTS))

/** An unassigned card to remove with a replacement: an assign renames it while Remove card reads the board. */
const unassignedOldApi = '---\n\n# Task: Old API\n\n**Priority:** P1\n\nOld API.\n'
const unassignedOldApiKey = 'spec:unassigned-old-api'
const docsWaitingOnOldApi = `${HEAD_A}# Task: API docs\n\n**Priority:** P2\n**Depends on:** Old API\n\nDocs.\n`

nodeTest('Remove card with a replacement follows a rename of the removed card that ended before its first read', (t) =>
  withBoard({ 'unassigned-old-api.md': unassignedOldApi, 'agent-a-new-api.md': NEW_API, 'agent-a-api-docs.md': docsWaitingOnOldApi }, async ({ dir, worker }) => {
    const assigning = deferred()
    const rename = deferred()
    const renamed = deferred()
    const finishAssign = deferred()
    const readHeld = deferred()
    const releaseRead = deferred()
    holdAssign(t, { assigning, rename, renamed, finish: finishAssign })
    const read = BoardReader.prototype.read
    let holdRead = false
    t.mock.method(BoardReader.prototype, 'read', async function (this: BoardReader, folder: string) {
      if (holdRead) {
        holdRead = false
        readHeld.resolve()
        await releaseRead.promise
      }
      return read.call(this, folder)
    })
    await loadBoard(worker)
    const assign = worker.request('task.assign', { key: unassignedOldApiKey, agent: renameRaceAgent.id })
    await Promise.race([assigning.promise, assign])
    holdRead = true
    const removal = worker.request('task.remove', { key: unassignedOldApiKey, replacedBy: NEW_API_KEY })
    await Promise.race([readHeld.promise, removal])
    try {
      // The assign renames the removed card while Remove card waits for its first board read.
      rename.resolve()
      await renamed.promise
      finishAssign.resolve()
    } finally {
      releaseRead.resolve()
    }
    const result = (await removal) as { message: string }
    await assign
    assert.match(result.message, /^Removed "Old API"\./)
    assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['agent-a-api-docs.md', 'agent-a-new-api.md'], 'the renamed spec is the one removed')
    assert.equal(dependsLine(specText(dir, 'agent-a-api-docs.md')), '**Depends on:** New API')
    assert.ok(specText(dir, 'agent-a-api-docs.md').startsWith(docsWaitingOnOldApi.replace('**Depends on:** Old API', '**Depends on:** New API').trimEnd()), 'the rest of the dependent is unchanged')
    const replacement = (await boardItems(worker)).find((item) => item.title === 'New API') as BoardItem
    assert.ok(historySteps(replacement).some((step) => step.title === 'Replaces Old API'), "the replacement's History names the removed card")
  }, { agents: [AGENT_A, renameRaceAgent] }))

nodeTest('orchestra-board remove --replaced-by follows a rename of the replacement that ended before its board read', (t) =>
  withBoard(apiSpecs(), async ({ dir, fake, worker }) => {
    const assigning = deferred()
    const rename = deferred()
    const renamed = deferred()
    const finishAssign = deferred()
    const readHeld = deferred()
    const releaseRead = deferred()
    const filename = 'replace-renamed.json'
    const claim = join(dir, 'requests', 'processing', filename)
    holdAssign(t, { assigning, rename, renamed, finish: finishAssign })
    const read = BoardReader.prototype.read
    let holdRead = false
    let held = false
    t.mock.method(BoardReader.prototype, 'read', async function (this: BoardReader, folder: string) {
      if (holdRead && existsSync(claim)) {
        holdRead = false
        held = true
        readHeld.resolve()
        await releaseRead.promise
      }
      return read.call(this, folder)
    })
    await loadBoard(worker)
    const assign = worker.request('task.assign', { key: NEW_API_KEY, agent: renameRaceAgent.id })
    await Promise.race([assigning.promise, assign])
    writeRequest(dir, filename, { action: 'remove', task: 'Old API', replacedBy: 'tasks/agent-a-new-api.md' })
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir, 'requests', filename), old, old)
    holdRead = true
    await worker.request('board.load', { force: true })
    await waitFor(() => (held ? true : undefined))
    try {
      rename.resolve()
      await renamed.promise
      finishAssign.resolve()
    } finally {
      releaseRead.resolve()
    }
    const message = 'Removed "Old API". "API docs" waits for "New API" now. "API notes" waits for "New API" now. "New API" waits for Design the schema too. Deleted tasks/agent-a-old-api.md.'
    assert.deepEqual(await requestOutcome(worker, dir, filename), { ok: true, message })
    await assign
    assert.equal(dependsLine(specText(dir, 'agent-a-api-docs.md')), '**Depends on:** New API; Design the schema')
    assert.ok(existsSync(join(dir, 'tasks', 'writer-new-api.md')), 'the replacement keeps its new spec name')
    assert.equal((await boardItems(worker)).find((item) => item.title === 'New API')?.key, 'spec:writer-new-api')
  }, { agents: [AGENT_A, renameRaceAgent] }))

nodeTest('a removal with a replacement still refuses when a dependent whose link moves is renamed while it waits', (t) =>
  withBoard(apiSpecs(), async ({ dir, worker }) => {
    await loadBoard(worker)
    const waiting = deferred()
    const release = deferred()
    const run = CardQueue.prototype.run
    let arm = false
    t.mock.method(CardQueue.prototype, 'run', async function <T>(this: CardQueue, key: Parameters<CardQueue['run']>[0], label: string, job: (lock: CardLock) => Promise<T>): Promise<T> {
      if (arm && (label === 'remove' || label === 'relink')) {
        arm = false
        waiting.resolve()
        await release.promise
      }
      return run.call(this, key, label, job) as Promise<T>
    })
    arm = true
    const removal = worker.request('task.remove', { key: OLD_API_KEY, replacedBy: NEW_API_KEY })
    await Promise.race([waiting.promise, removal])
    // The plan's first dependent is renamed while the removal waits, before it takes any lock.
    await worker.request('task.assign', { key: 'spec:agent-a-api-docs', agent: renameRaceAgent.id })
    release.resolve()
    await assert.rejects(
      () => removal,
      (error: unknown) => error instanceof Error && error.message === 'The cards linked to "Old API" changed while the removal waited: open Remove card again to see what moves.'
    )
    assert.ok(existsSync(join(dir, 'tasks', 'agent-a-old-api.md')), 'the card is not removed')
    assert.equal(specText(dir, 'agent-a-new-api.md'), NEW_API, 'the replacement gets no Replaces line')
    assert.equal(dependsLine(specText(dir, 'writer-api-docs.md')), '**Depends on:** tasks/agent-a-old-api.md; Design the schema', 'the renamed dependent keeps its link')
    assert.ok(!existsSync(join(dir, 'state', 'removed-tasks.json')), 'nothing is recorded as removed')
  }, { agents: [AGENT_A, renameRaceAgent] }))

nodeTest('a removal whose replacement is renamed by an assign ahead in its queue removes it', (t) =>
  withBoard(apiSpecs(), async ({ dir, worker }) => {
    await loadBoard(worker)
    const gates = { assigning: deferred(), rename: deferred(), renamed: deferred(), finish: deferred(), settled: deferred() }
    const replacementQueued = deferred()
    const keyOf = (target: Parameters<CardQueue['run']>[0]) => (typeof target === 'string' ? target : target.key)
    holdAssign(t, gates, undefined, (key, label) => {
      if (label === 'relink' && keyOf(key) === NEW_API_KEY) replacementQueued.resolve()
    })
    const assign = worker.request('task.assign', { key: NEW_API_KEY, agent: renameRaceAgent.id })
    await Promise.race([gates.assigning.promise, assign])
    const removal = worker.request('task.remove', { key: OLD_API_KEY, replacedBy: NEW_API_KEY })
    // The removal's job queued on New API's lock behind the assign; release the rename it waits for.
    await Promise.race([replacementQueued.promise, removal])
    gates.rename.resolve()
    await gates.renamed.promise
    gates.finish.resolve()
    await gates.settled.promise
    const result = (await removal) as { message: string }
    await assign
    assert.match(result.message, /^Removed "Old API"\./)
    assert.equal(dependsLine(specText(dir, 'agent-a-api-docs.md')), '**Depends on:** New API; Design the schema')
    assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-old-api.md')), 'the removed card is gone')
    assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-new-api.md')), 'the replacement kept its new spec name')
    assert.ok(existsSync(join(dir, 'tasks', 'writer-new-api.md')))
    assert.match(specText(dir, 'writer-new-api.md'), /\n## Review\nReplaces — .* Old API/, "the replacement's History")
  }, { agents: [AGENT_A, renameRaceAgent] }))

nodeTest('a removal refuses when the replacement is removed and the removed card is renamed into its freed name', (t) =>
  withBoard(
    {
      ...apiSpecs(),
      'agent-a-shared-api.md': `${HEAD_A}# Task: Shared API\n\n**Priority:** P2\n\nOne.\n`,
      'agent-b-shared-api.md': `# Agent B\nYou review.\n\n---\n\n# Task: Shared API\n\n**Priority:** P2\n\nTwo.\n`
    },
    async ({ dir, worker }) => {
      await loadBoard(worker)
      const turnHeld = deferred()
      const releaseTurn = deferred()
      const run = CardQueue.prototype.run
      let holdFirst = true
      t.mock.method(CardQueue.prototype, 'run', function <T>(this: CardQueue, key: Parameters<CardQueue['run']>[0], label: string, job: (lock: CardLock) => Promise<T>): Promise<T> {
        return run.call(this, key, label, async (lock) => {
          if (holdFirst) {
            holdFirst = false
            turnHeld.resolve()
            await releaseTurn.promise
          }
          return job(lock)
        }) as Promise<T>
      })
      const read = BoardReader.prototype.read
      let watchPlan = false
      const planHeld = deferred()
      const releasePlan = deferred()
      t.mock.method(BoardReader.prototype, 'read', async function (this: BoardReader, folder: string) {
        const result = await read.call(this, folder)
        if (watchPlan) {
          watchPlan = false
          planHeld.resolve()
          await releasePlan.promise
        }
        return result
      })
      const first = worker.request('task.remove', { key: OLD_API_KEY, replacedBy: NEW_API_KEY })
      await Promise.race([turnHeld.promise, first])
      // The second removal's plan read sees both cards on the board; hold it until the test changes them.
      watchPlan = true
      const second = worker.request('task.remove', { key: 'spec:agent-a-shared-api', replacedBy: 'spec:agent-b-shared-api' })
      await planHeld.promise
      releasePlan.resolve()
      // Its replacement is removed plainly, and its removed card is renamed into the replacement's freed name.
      await worker.request('task.remove', { key: 'spec:agent-b-shared-api' })
      await worker.request('task.assign', { key: 'spec:agent-a-shared-api', agent: 'agent-b' })
      assert.ok(existsSync(join(dir, 'tasks', 'agent-b-shared-api.md')), 'the removed card took the freed name')
      releaseTurn.resolve()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const settled = await Promise.race([
          Promise.allSettled([first, second]),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('The second removal waited on its locks.')), 3000)
          })
        ])
        assert.deepEqual(settled.map((outcome) => outcome.status), ['fulfilled', 'rejected'])
        const rejected = settled[1] as PromiseRejectedResult
        assert.equal(
          rejected.reason instanceof Error ? rejected.reason.message : String(rejected.reason),
          'The cards linked to "Shared API" changed while the removal waited: open Remove card again to see what moves.'
        )
      } finally {
        clearTimeout(timer)
      }
      assert.ok(existsSync(join(dir, 'tasks', 'agent-b-shared-api.md')), 'the second removal did not remove the renamed card')
      assert.ok(!readFileSync(join(dir, 'tasks', 'agent-b-shared-api.md'), 'utf8').includes('\nReplaces — '), 'the second removal wrote no Replaces line')
    },
    { agents: [AGENT_A, AGENT_B] }
  ))

nodeTest('two removals that share a replacement and a dependent take their locks one at a time and both settle', (t) =>
  withBoard(
    { 'design-schema.md': DONE_SCHEMA, 'agent-a-old-api.md': OLD_API, 'agent-a-new-api.md': NEW_API, 'agent-a-api-docs.md': API_DOCS },
    async ({ dir, worker }) => {
      await loadBoard(worker)
      const aLocked = deferred()
      const releaseA = deferred()
      const bLocked = deferred()
      const run = CardQueue.prototype.run
      let holdFirst = true
      let watchReplacement = false
      const keyOf = (target: Parameters<CardQueue['run']>[0]) => (typeof target === 'string' ? target : target.key)
      t.mock.method(CardQueue.prototype, 'run', async function <T>(this: CardQueue, key: Parameters<CardQueue['run']>[0], label: string, job: (lock: CardLock) => Promise<T>): Promise<T> {
        if (watchReplacement && keyOf(key) === 'spec:aaa-new-api') {
          watchReplacement = false
          bLocked.resolve()
        }
        return run.call(this, key, label, async (lock) => {
          if (holdFirst) {
            holdFirst = false
            aLocked.resolve()
            await releaseA.promise
          }
          return job(lock)
        }) as Promise<T>
      })
      const removalA = worker.request('task.remove', { key: OLD_API_KEY, replacedBy: NEW_API_KEY })
      await Promise.race([aLocked.promise, removalA])
      // The replacement is renamed while the first removal holds its first lock.
      await worker.request('task.assign', { key: NEW_API_KEY, agent: 'aaa' })
      watchReplacement = true
      const removalB = worker.request('task.remove', { key: 'spec:agent-a-api-docs', replacedBy: 'spec:aaa-new-api' })
      // Without one removal taking its locks at a time, the second reaches the renamed replacement's lock here. The
      // wait is a liveness probe for that deadlock: the worker's reads are file and CLI I/O, so no fake clock can
      // drive them, and the new code leaves the second removal waiting on the one-lock-at-a-time chain.
      await Promise.race([bLocked.promise, new Promise((resolve) => setTimeout(resolve, 500))])
      releaseA.resolve()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const settled = await Promise.race([
          Promise.allSettled([removalA, removalB]),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('The two removals waited for each other.')), WAIT_MS)
          })
        ])
        assert.deepEqual(settled.map((outcome) => outcome.status), ['fulfilled', 'fulfilled'])
      } finally {
        clearTimeout(timer)
      }
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-old-api.md')), 'the first card is removed')
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-api-docs.md')), 'the shared dependent is removed')
      assert.ok(existsSync(join(dir, 'tasks', 'aaa-new-api.md')), 'the renamed replacement stays')
    },
    { agents: [AGENT_A, { id: 'aaa', name: 'Aaa', role: 'Engineer', agent: 'claude', active: true }] }
  ))

// ---- Worker slots: Settings → Decisions → Max concurrent workers ----

/** An inbox task the lead assigns to Agent A (`more`: lines under the priority, such as a Depends on line). */
const slotTask = (title: string, priority = 'P2', more = '') => `# Task: ${title}\n\n**Priority:** ${priority}\n**Assignee:** Agent A\n${more}\n${title}.\n`
/** A spec card of Agent A's, not started. */
const slotSpec = (title: string, priority = 'P2', more = '') => `${HEAD}# Task: ${title}\n\n**Priority:** ${priority}\n${more}\n${title}.\n`
const LEAD_PICKS = { picker: 'lead', lead: 'agent-a', reviews: 'ask' }

/** Files an agent writes to inbox/, old enough for the next pass to import them. */
function dropInbox(dir: string, files: Record<string, string>): void {
  mkdirSync(join(dir, 'inbox'), { recursive: true })
  const old = new Date(Date.now() - 60_000)
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, 'inbox', name), text)
    utimesSync(join(dir, 'inbox', name), old, old)
  }
}

/** The board's cards as a refresh reads them. */
async function boardItems(worker: MountedWorker): Promise<BoardItem[]> {
  const result = (await worker.request('board.load', { force: true })) as BoardResult
  return result.ok ? result.snapshot.items : []
}

/** The cards that wait for a worker slot, first in line first. */
async function queuedCards(worker: MountedWorker): Promise<BoardItem[]> {
  return (await boardItems(worker)).filter((item) => item.slot).sort((a, b) => (a.slot?.place ?? 0) - (b.slot?.place ?? 0))
}

const slotStep = (item: BoardItem) => nextStep({ item, board: { picker: 'lead', reviews: 'ask', reviewRounds: 1 }, agents: [], decision: undefined })

/** The Orca task of the card titled `title`, as the stand-in made it. */
const taskOf = (fake: FakeOrca, title: string) => fake.tasks.find((task) => task.spec?.includes(`# Task: ${title}\n`)) as OrcaTaskRow

/** Orca shows these cards' tasks finished (their workers reported), and the board reads it. */
function reported(fake: FakeOrca, bin: string, ...titles: string[]): void {
  for (const title of titles) finish(taskOf(fake, title))
  boardSees(bin, fake.tasks)
}

const freedUp = (worker: { posts: readonly { event: string; payload?: unknown }[] }, title: string) => notices(worker).find((message) => message === `A worker slot freed up. Started "${title}" by Agent A.`)

/** Three cards with a start under way that the board's read does not show yet: with the limit at 1, every slot is taken. */
const busySpecs = (numbers: number[], agent = AGENT_A) =>
  Object.fromEntries(numbers.map((n) => [`${agent.id}-busy-${n}.md`, slotSpec(`Busy ${n}`).replace(AGENT_A.name, agent.name)]))
const busyRuns = (agent = AGENT_A): RecordedRun[] =>
  [1, 2, 3].map((n) => ({ runId: 'run_board', taskId: `task_busy_${n}`, dispatchId: `ctx_busy_${n}`, key: `spec:${agent.id}-busy-${n}`, agent: agent.id, kind: 'work', startedAt: new Date().toISOString() }))

test('with the limit at 3, five inbox tasks the picker is sure of start three; two wait assigned and queued, told once, and a report starts the next with no refresh', () =>
  withBoard(
    {},
    async ({ bin, fake, worker }) => {
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(notice, 'New tasks from inbox/. Started "Task 1" by Agent A, "Task 2" by Agent A, "Task 3" by Agent A. Assigned and queued (3 of 3 workers busy): "Task 4" for Agent A, "Task 5" for Agent A.')
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-task-1.md', 'agent-a-task-2.md', 'agent-a-task-3.md'])
      const queued = await queuedCards(worker)
      assert.deepEqual(
        queued.map((item) => [item.title, item.column, item.persona, item.label, item.slot?.place, item.slot?.busy, item.slot?.max]),
        [
          ['Task 4', 'Backlog', 'agent-a', 'Queued for a worker slot', 1, 3, 3],
          ['Task 5', 'Backlog', 'agent-a', 'Queued for a worker slot', 2, 3, 3]
        ]
      )
      assert.equal(slotStep(queued[1])?.text, 'Waits for a free worker slot: 3 of 3 slots are taken, and it is 2nd in line. Agent-a starts on it by itself once a slot frees up; Start runs it now.')
      // Later passes start nothing more, and the queue is told once.
      await settle(worker)
      assert.equal(fake.starts.length, 3)
      assert.equal(notices(worker).filter((message) => /queued/.test(message)).length, 1)

      // Task 1's worker reports: the watch reads the mail and the next pass starts Task 4. Nobody refreshes.
      reported(fake, bin, 'Task 1')
      sendMail(bin, { type: 'worker_done', subject: 'Done', payload: { taskId: taskOf(fake, 'Task 1').id, dispatchId: `ctx_${taskOf(fake, 'Task 1').id}` } })
      await waitFor(() => freedUp(worker, 'Task 4'))
      assert.deepEqual(fake.starts.map(specArg).slice(3), ['agent-a-task-4.md'])
      assert.deepEqual((await queuedCards(worker)).map((item) => [item.title, item.slot?.place]), [['Task 5', 1]])
    },
    { board: LEAD_PICKS, inbox: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`t${n}.md`, slotTask(`Task ${n}`)])) }
  ))

test("state/board.md and state/tasks.md show a queued card with the board's label and place, a manual card as not started, and the queued card as started once a slot frees up", () =>
  withBoard(
    { 'agent-a-by-hand.md': slotSpec('By hand', 'P2', '**Start:** manual\n') },
    async ({ dir, bin, fake, worker }) => {
      const boardFile = join(dir, 'state', 'board.md')
      const tasksFile = join(dir, 'state', 'tasks.md')
      const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
      const lineOf = (text: string, title: string) => text.split('\n').find((line) => line.includes(title)) ?? ''
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Busy" by Agent A. Assigned and queued (1 of 1 workers busy): "Next" for Agent A.'))
      const queued = await refreshUntil(worker, () => (/\| Queued for a worker slot · 1st in line \| Next \|/.test(read(tasksFile)) ? read(tasksFile) : undefined))
      assert.equal(lineOf(queued, 'Next'), 'Backlog | agent-a | Queued for a worker slot · 1st in line | Next | tasks/agent-a-next.md')
      assert.equal(lineOf(queued, 'By hand'), 'Backlog | agent-a | Not started | By hand | tasks/agent-a-by-hand.md')
      const board = read(boardFile)
      assert.match(lineOf(board, 'Queued for a worker slot'), /^  P2  Agent-A \S*next +Queued for a worker slot · 1st in line$/)
      assert.match(lineOf(board, 'by-hand'), /^  P2  Agent-A \S*by-hand +Not started$/)

      reported(fake, bin, 'Busy')
      await refreshUntil(worker, () => freedUp(worker, 'Next'))
      // The board's read shows Next's Orca task: Next is a started card, on the board and in tasks.md alike.
      boardSees(bin, fake.tasks)
      const started = await refreshUntil(worker, () => (/^In Progress \| agent-a \| [^|]+ \| Next \|/m.test(read(tasksFile)) ? read(tasksFile) : undefined))
      const next = (await boardItems(worker)).find((item) => item.title === 'Next') as BoardItem
      assert.ok(!next.slot)
      assert.equal(lineOf(started, '| Next |'), `In Progress | agent-a | ${next.label} | Next | tasks/agent-a-next.md`)
      assert.ok(!/Queued for a worker slot/.test(started), `a person's Start never reads queued: ${started}`)
      assert.equal(lineOf(started, 'By hand'), 'Backlog | agent-a | Not started | By hand | tasks/agent-a-by-hand.md')
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 }, inbox: { 'a.md': slotTask('Busy'), 'b.md': slotTask('Next') } }
  ))

test('a queued P1 card starts before a P2 card that waited longer; of two P2 cards the one ready first starts first, also after a reload in between', () =>
  withBoard(
    {},
    async ({ dir, bin, fake, worker, host }) => {
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Busy" by Agent A.'))
      dropInbox(dir, { 'b.md': slotTask('Older') })
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'New tasks from inbox/. Assigned and queued (1 of 1 workers busy): "Older" for Agent A.'))
      dropInbox(dir, { 'c.md': slotTask('Newer') })
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'New tasks from inbox/. Assigned and queued (1 of 1 workers busy): "Newer" for Agent A.'))
      await worker.request('board.load', { force: true })
      await worker.deactivate()
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        // A pass the old worker had under way when it stopped reads inbox/ no more.
        await settle(reloaded, 2)
        dropInbox(dir, { 'd.md': slotTask('Urgent', 'P1') })
        await refreshUntil(reloaded, () => notices(reloaded).find((message) => message === 'New tasks from inbox/. Assigned and queued (1 of 1 workers busy): "Urgent" for Agent A.'))
        assert.deepEqual((await queuedCards(reloaded)).map((item) => [item.title, item.slot?.place]), [['Urgent', 1], ['Older', 2], ['Newer', 3]])
        for (const [running, next] of [['Busy', 'Urgent'], ['Urgent', 'Older'], ['Older', 'Newer']]) {
          reported(fake, bin, running)
          await refreshUntil(reloaded, () => freedUp(reloaded, next))
        }
        assert.deepEqual(fake.starts.map(specArg), ['agent-a-busy.md', 'agent-a-urgent.md', 'agent-a-older.md', 'agent-a-newer.md'])
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 }, inbox: { 'a.md': slotTask('Busy', 'P3') } }
  ))

test('a card whose last dependency goes Done while three cards work waits in the queue and starts when a slot frees up', () =>
  withBoard(
    { 'agent-a-base.md': slotSpec('Base'), 'agent-a-later.md': slotSpec('Later', 'P2', '**Depends on:** Base\n') },
    async ({ bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/. Started "Task 1" by Agent A, "Task 2" by Agent A, "Task 3" by Agent A.')))
      await worker.request('task.move', { key: 'spec:agent-a-base', to: 'Done', verdict: 'Closed' })
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'Ready, and queued for a worker slot (3 of 3 workers busy): "Later" for Agent A.'))
      assert.deepEqual((await queuedCards(worker)).map((item) => item.title), ['Later'])
      await settle(worker)
      assert.equal(fake.starts.length, 3, 'held back on every pass')
      reported(fake, bin, 'Task 2')
      await refreshUntil(worker, () => freedUp(worker, 'Later'))
      assert.equal(specArg(fake.starts[3]), 'agent-a-later.md')
    },
    { board: LEAD_PICKS, inbox: Object.fromEntries([1, 2, 3].map((n) => [`t${n}.md`, slotTask(`Task ${n}`)])) }
  ))

test('with free slots, only the board-startable card starts: none of a card waiting for a dependency or a removed card, a manual card, a follow-up, an unsure pick or an assigned card starts or shows queued', () =>
  withBoard(
    {
      'agent-a-base.md': slotSpec('Base'),
      'agent-a-later.md': slotSpec('Later', 'P1', '**Depends on:** Base\n'),
      'agent-a-after-gone.md': slotSpec('After gone', 'P1', '**Depends on:** Gone\n'),
      'agent-a-by-hand.md': slotSpec('By hand', 'P1', '**Start:** manual\n')
    },
    async ({ dir, fake, worker, host }) => {
      writeFileSync(join(dir, 'state', 'removed-tasks.json'), JSON.stringify({ cards: [{ key: 'spec:agent-a-gone', title: 'Gone', specFile: 'tasks/agent-a-gone.md', taskIds: [], removedAt: '2026-11-15T09:00:00.000Z' }] }))
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.match(notice, /^New tasks from inbox\/\. Started "Sure" by Agent A\. Waiting for your Start: "Follow it up" for Agent A\. Need an assignee: "Unsure" /)
      await settle(worker)
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-sure.md'])
      const items = await boardItems(worker)
      assert.deepEqual(items.filter((item) => item.slot).map((item) => item.title), [])
      const later = items.find((item) => item.title === 'Later') as BoardItem
      assert.equal(slotStep(later)?.text, 'Waits for Base to be Done, then starts by itself once a worker slot is free.')
      assert.equal(items.find((item) => item.title === 'After gone')?.state, 'waiting')
      // None of them holds a place in the queue's order; the unsure inbox card only keeps its import's moment for its pick.
      const ready = host.data().storage.readySince as Record<string, Record<string, unknown>> | undefined
      assert.deepEqual(Object.keys(ready?.[dir] ?? {}), ['spec:unassigned-unsure'])
    },
    {
      board: LEAD_PICKS,
      inbox: {
        'a.md': slotTask('Sure'),
        'b.md': '# Task: Follow it up\n\n**Priority:** P1\n**Assignee:** Agent A\n**Follow-up of:** Base\n\nFollow it up.\n',
        'c.md': '# Task: Unsure\n\n**Priority:** P1\n\nNobody named.\n'
      }
    }
  ))

test('a P1 card waits for a P3 card: the P3 card starts before an older P2 card, says why, and keeps its own priority', () =>
  withBoard(
    { 'agent-a-ship-the-release.md': slotSpec('Ship the release', 'P1', '**Depends on:** Groundwork\n') },
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Busy" by Agent A.'))
      dropInbox(dir, { 'b.md': slotTask('Older P2') })
      await refreshUntil(worker, () => notices(worker).find((message) => message.endsWith('"Older P2" for Agent A.')))
      dropInbox(dir, { 'c.md': slotTask('Groundwork', 'P3') })
      await refreshUntil(worker, () => notices(worker).find((message) => message.endsWith('"Groundwork" for Agent A.')))
      const queued = await queuedCards(worker)
      assert.deepEqual(queued.map((item) => [item.title, item.priority, item.slot?.place]), [['Groundwork', 'P3', 1], ['Older P2', 'P2', 2]])
      assert.match(slotStep(queued[0])?.text ?? '', / Queued as P1: Ship the release waits for it\.$/)
      assert.match(readFileSync(join(dir, 'tasks', 'agent-a-groundwork.md'), 'utf8'), /\*\*Priority:\*\* P3/)
      reported(fake, bin, 'Busy')
      await refreshUntil(worker, () => freedUp(worker, 'Groundwork'))
      assert.equal(specArg(fake.starts[1]), 'agent-a-groundwork.md')
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 }, inbox: { 'a.md': slotTask('Busy', 'P3') } }
  ))

test('a queued card whose Depends on line comes to name an unfinished task leaves the queue; once that is Done it rejoins behind the cards of its priority ready before', () =>
  withBoard(
    { 'agent-a-gate.md': slotSpec('Gate', 'P3') },
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Busy" by Agent A. Assigned and queued (1 of 1 workers busy): "Alpha" for Agent A, "Beta" for Agent A.'))
      assert.deepEqual((await queuedCards(worker)).map((item) => item.title), ['Alpha', 'Beta'])
      await worker.request('task.fixLine', { key: 'spec:agent-a-alpha', line: 'Depends on', value: 'Gate' })
      assert.deepEqual((await queuedCards(worker)).map((item) => [item.title, item.slot?.place]), [['Beta', 1]])
      await worker.request('task.move', { key: 'spec:agent-a-gate', to: 'Done', verdict: 'Closed' })
      await refreshUntil(worker, async () => ((await queuedCards(worker)).length === 2 ? true : undefined))
      assert.deepEqual((await queuedCards(worker)).map((item) => [item.title, item.slot?.place]), [['Beta', 1], ['Alpha', 2]])
      reported(fake, bin, 'Busy')
      await refreshUntil(worker, () => freedUp(worker, 'Beta'))
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-busy.md', 'agent-a-beta.md'])
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 }, inbox: { 'a.md': slotTask('Busy'), 'b.md': slotTask('Alpha'), 'c.md': slotTask('Beta') } }
  ))

test("with every slot taken, a reported card's review, its automatic rework, the next review, the lead's triage and the triage's send-back start at once", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, ...busySpecs([1, 2, 3], AGENT_D) },
    async ({ dir, bin, fake, worker }) => {
      const next = async (count: number) => {
        boardSees(bin, fake.tasks)
        await refreshUntil(worker, () => fake.tasks.length === count || undefined)
        await startRecorded(dir, fake.tasks[count - 1].id)
        return specArg(fake.starts[count - 2])
      }
      // Round 1 reported: its review starts by itself (the spec names Agent B), whatever the count.
      fake.tasks.push(taskA('task_1'))
      assert.equal(await next(2), 'agent-b-review-ship-it.md')
      // The review asks for changes: the automatic rework.
      finish(fake.tasks[1], 'Request changes: the header wraps', '1. Wrap the header.')
      assert.equal(await next(3), 'agent-a-ship-it.md')
      // The rework reports with follow-ups: the next review, by the same reviewer.
      finish(fake.tasks[2], 'feat: ship it', TWO_FOLLOW_UPS)
      assert.match(await next(4), /^agent-b-review-ship-it/)
      // It approves: the lead's triage.
      finish(fake.tasks[3], 'Approve: clean', NO_FOLLOW_UPS)
      assert.match(await next(5), /-triage-/)
      // The triage says an item blocks the merge: the card goes back to Agent A.
      finish(fake.tasks[4], 'Triaged: 1 blocker', '- [blocks] Retry on timeout — bug: the upload hangs')
      assert.equal(await next(6), 'agent-a-ship-it.md')
      assert.ok(!fake.starts.some((args) => specArg(args).startsWith('agent-d-busy')), 'the busy cards were never started by the board')
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C, AGENT_D], board: { picker: 'lead', lead: 'agent-c', reviews: 'auto', reviewRounds: 3, maxWorkers: 1 }, runs: [ROUND_1_RUN, ...busyRuns(AGENT_D)] }
  ))

test('with every slot taken, a worker\'s consult starts at once', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED, ...busySpecs([1, 2, 3]) },
    async ({ dir, bin, fake, worker }) => {
      const round1: OrcaTaskRow = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      fake.tasks.push(round1)
      boardSees(bin, [round1])
      assert.equal((await shipItCard(worker))?.column, 'In Progress')
      sendMail(bin, { type: 'question', body: 'consult: Port 8080 or 3000? I lean to 8080.\nsuggest: Agent B', payload: { taskId: 'task_1', dispatchId: 'ctx_task_1' } })
      await waitFor(() => fake.made.find((args) => specArg(args) === 'agent-b-consult-ship-it-r1-1.md'))
      assert.ok(existsSync(join(dir, 'tasks', 'agent-b-consult-ship-it-r1-1.md')))
    },
    { board: { picker: 'lead', lead: 'agent-a', maxWorkers: 1 }, agents: [AGENT_B], git: true, runs: busyRuns() }
  ))

// ---- A card's own next step takes the slot its agent freed before a queued card ----

/** An inbox task the lead assigns to Agent A, reviewed by Agent B. */
const reviewedTask = (title: string) => slotTask(title, 'P2', '**Reviewer:** agent-b\n')
const AUTO_REVIEWS = { picker: 'lead', lead: 'agent-a', reviews: 'auto', reviewRounds: 3 }
/** The Orca task of the board's review of the card whose spec key includes `slug`, once its run is recorded. */
async function reviewTaskOf(dir: string, fake: FakeOrca, slug: string): Promise<OrcaTaskRow> {
  const run = await recordedRun(dir, (entry) => entry.kind === 'review' && entry.key.includes(slug))
  return fake.tasks.find((task) => task.id === run.taskId) as OrcaTaskRow
}
const startedSpecs = (fake: FakeOrca) => fake.starts.map(specArg)

test("limit 3, automatic reviews: a report starts the card's review and the queued card stays queued at 3 of 3; once the review approves with nothing left over, the queued card starts with no refresh", () =>
  withBoard(
    {},
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Task 1" by Agent A, "Task 2" by Agent A, "Task 3" by Agent A. Assigned and queued (3 of 3 workers busy): "Task 4" for Agent A.'))
      // The inbox import's pass began on a read from before the three started cards were on the board. A read with
      // the report during that pass frees Task 1's slot to the queued card before the review step sees the report.
      // Letting the import settle first makes every later pass begin on a read that lists the started cards.
      await settle(worker)
      // Task 1's worker reports: the pass that reads it starts the review first, and the review holds Task 1's slot for
      // the rest of that pass, before the board's read lists the review's spec.
      reported(fake, bin, 'Task 1')
      sendMail(bin, { type: 'worker_done', subject: 'Done', payload: { taskId: taskOf(fake, 'Task 1').id, dispatchId: `ctx_${taskOf(fake, 'Task 1').id}` } })
      await waitFor(() => notices(worker).find((message) => message === 'Review started: Agent B reviews "Task 1".'))
      const review = await reviewTaskOf(dir, fake, 'task-1')
      await settle(worker)
      assert.ok(!startedSpecs(fake).includes('agent-a-task-4.md'), 'the review took the freed slot')
      const queued = await queuedCards(worker)
      assert.deepEqual(queued.map((item) => [item.title, item.slot?.busy, item.slot?.max]), [['Task 4', 3, 3]])
      assert.equal(slotStep(queued[0])?.text, 'Waits for a free worker slot: 3 of 3 slots are taken, and it is 1st in line. Agent-a starts on it by itself once a slot frees up; Start runs it now.')
      // The review approves with nothing left over: Task 1 waits for you, and Task 4 starts. Nobody refreshes.
      finish(review, 'Approve: clean', NO_FOLLOW_UPS)
      boardSees(bin, fake.tasks)
      sendMail(bin, { type: 'worker_done', subject: 'Approve: clean', payload: { taskId: review.id, dispatchId: `ctx_${review.id}` } })
      await waitFor(() => freedUp(worker, 'Task 4'))
      assert.deepEqual(startedSpecs(fake).filter((spec) => spec.startsWith('agent-a-')), ['agent-a-task-1.md', 'agent-a-task-2.md', 'agent-a-task-3.md', 'agent-a-task-4.md'])
    },
    { agents: [AGENT_B], board: AUTO_REVIEWS, inbox: Object.fromEntries([1, 2, 3, 4].map((n) => [`t${n}.md`, reviewedTask(`Task ${n}`)])) }
  ))

test("limit 3, automatic reviews: a review started in a pass holds its card's slot for the pass's later starts, before the board's read lists the review's spec", () =>
  withBoard(
    { 'agent-a-base.md': slotSpec('Base'), 'agent-a-later.md': slotSpec('Later', 'P2', '**Depends on:** Base\n') },
    async ({ bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/. Started "Task 1" by Agent A, "Task 2" by Agent A, "Task 3" by Agent A.')))
      await worker.request('task.move', { key: 'spec:agent-a-base', to: 'Done', verdict: 'Closed' })
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'Ready, and queued for a worker slot (3 of 3 workers busy): "Later" for Agent A.'))
      reported(fake, bin, 'Task 1')
      await worker.request('board.load', { force: true })
      // The pass runs on this read; the read its review start asks for takes seconds, so the pass's dependency start
      // comes first, with the board's read not listing the review's spec yet.
      writeFileSync(join(bin, 'slow.flag'), '')
      await waitFor(() => notices(worker).find((message) => message === 'Review started: Agent B reviews "Task 1".'))
      await new Promise((resolve) => setTimeout(resolve, 1500))
      assert.ok(!startedSpecs(fake).includes('agent-a-later.md'), 'the review holds the slot within its pass')
      rmSync(join(bin, 'slow.flag'))
      await settle(worker)
      assert.ok(!startedSpecs(fake).includes('agent-a-later.md'), 'and once the read lists it')
      assert.deepEqual((await queuedCards(worker)).map((item) => [item.title, item.slot?.busy]), [['Later', 3]])
    },
    { readThroughCli: true, agents: [AGENT_B], board: AUTO_REVIEWS, inbox: Object.fromEntries([1, 2, 3].map((n) => [`t${n}.md`, reviewedTask(`Task ${n}`)])) }
  ))

test('limit 3, automatic reviews: two workers that report in the same pass both get their review, and neither of two queued cards starts', () =>
  withBoard(
    {},
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message.endsWith('Assigned and queued (3 of 3 workers busy): "Task 4" for Agent A, "Task 5" for Agent A.')))
      // The inbox import's pass began on a read from before its three started cards were cards, so its hold for the
      // cards of that read does not cover them: a read with the reports that lands in that pass frees their slots to a
      // queued card before its review step sees them. Letting the import's work settle first makes every later pass
      // begin on a read that lists them, so both reviews start in that pass.
      await settle(worker)
      reported(fake, bin, 'Task 1', 'Task 2')
      await worker.request('board.load', { force: true })
      await reviewTaskOf(dir, fake, 'task-1')
      await reviewTaskOf(dir, fake, 'task-2')
      await settle(worker)
      assert.deepEqual(startedSpecs(fake).filter((spec) => spec.startsWith('agent-a-')), ['agent-a-task-1.md', 'agent-a-task-2.md', 'agent-a-task-3.md'])
      assert.deepEqual((await queuedCards(worker)).map((item) => [item.title, item.slot?.busy]), [['Task 4', 3], ['Task 5', 3]])
    },
    { agents: [AGENT_B], board: AUTO_REVIEWS, inbox: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`t${n}.md`, reviewedTask(`Task ${n}`)])) }
  ))

test("limit 3, a card in flight next to two working cards: its review, its automatic rework, the next review, the lead's triage and the triage's send-back each take its slot, and the queued card stays queued", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, ...busySpecs([1, 2], AGENT_D) },
    async ({ dir, bin, fake, worker }) => {
      // Agent A works on Ship it, and two more cards work: a new inbox card is queued at 3 of 3.
      fake.tasks.push({ ...taskA('task_1'), status: 'dispatched' })
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      dropInbox(dir, { 'd.md': slotTask('Queued').replace(AGENT_A.name, AGENT_D.name) })
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'New tasks from inbox/. Assigned and queued (3 of 3 workers busy): "Queued" for Agent D.'))
      const stillQueued = async (step: string) => {
        await settle(worker, 2)
        assert.ok(!startedSpecs(fake).includes('agent-d-queued.md'), `${step}: the queued card did not start`)
        assert.deepEqual((await queuedCards(worker)).map((item) => [item.title, item.slot?.busy]), [['Queued', 3]], step)
      }
      const next = async (count: number) => {
        boardSees(bin, fake.tasks)
        await refreshUntil(worker, () => fake.tasks.length === count || undefined)
        await startRecorded(dir, fake.tasks[count - 1].id)
        return specArg(fake.starts[count - 2])
      }
      finish(fake.tasks[0])
      assert.equal(await next(2), 'agent-b-review-ship-it.md')
      await stillQueued('the review')
      finish(fake.tasks[1], 'Request changes: the header wraps', '1. Wrap the header.')
      assert.equal(await next(3), 'agent-a-ship-it.md')
      await stillQueued('the automatic rework')
      finish(fake.tasks[2], 'feat: ship it', TWO_FOLLOW_UPS)
      assert.match(await next(4), /^agent-b-review-ship-it/)
      await stillQueued('the next review')
      finish(fake.tasks[3], 'Approve: clean', NO_FOLLOW_UPS)
      assert.match(await next(5), /-triage-/)
      await stillQueued("the lead's triage")
      finish(fake.tasks[4], 'Triaged: 1 blocker', '- [blocks] Retry on timeout — bug: the upload hangs')
      assert.equal(await next(6), 'agent-a-ship-it.md')
      await stillQueued("the triage's send-back")
    },
    {
      agents: [AGENT_A, AGENT_B, AGENT_C, AGENT_D],
      board: { picker: 'lead', lead: 'agent-c', reviews: 'auto', reviewRounds: 3, maxWorkers: 3 },
      runs: [ROUND_1_RUN, ...busyRuns(AGENT_D).slice(0, 2)]
    }
  ))

test('limit 3, an automatic review that Orca refuses to start: the card waits for you, and the queued card starts in the next pass', () =>
  withBoard(
    {},
    async ({ bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message.endsWith('Assigned and queued (3 of 3 workers busy): "Task 4" for Agent A.')))
      reported(fake, bin, 'Task 1')
      await refreshUntil(worker, () => freedUp(worker, 'Task 4'))
      assert.ok(notices(worker).some((message) => message.startsWith('The review of "Task 1" did not start: ')))
      const result = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(result.ok && result.snapshot.reviewFailed.includes('spec:agent-a-task-1'), 'the card waits for you')
    },
    { agents: [AGENT_B], board: AUTO_REVIEWS, failSpec: 'agent-b-review-task-1.md', inbox: Object.fromEntries([1, 2, 3, 4].map((n) => [`t${n}.md`, reviewedTask(`Task ${n}`)])) }
  ))

test("limit 3, three other cards working, one started by a person beyond the limit: a reported card's automatic review starts at once", () =>
  withBoard(
    { 'agent-a-by-hand.md': slotSpec('By hand') },
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      const started = (await worker.request('task.move', { key: 'spec:agent-a-by-hand', to: 'In Progress' })) as { message: string }
      assert.equal(started.message, 'Started "By hand" by Agent A (4 of 3 workers). Orca task task_4.')
      reported(fake, bin, 'Task 1')
      await worker.request('board.load', { force: true })
      await reviewTaskOf(dir, fake, 'task-1')
      assert.equal(startedSpecs(fake).filter((spec) => spec.includes('review-')).length, 1)
    },
    { agents: [AGENT_B], board: AUTO_REVIEWS, inbox: Object.fromEntries([1, 2, 3].map((n) => [`t${n}.md`, reviewedTask(`Task ${n}`)])) }
  ))

test('with three cards working, Start on another card starts it at once and says "4 of 3 workers"; no queued card starts until fewer than 3 work', () =>
  withBoard(
    { 'agent-a-by-hand.md': slotSpec('By hand') },
    async ({ bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(fake.starts.length, 3)
      const started = (await worker.request('task.move', { key: 'spec:agent-a-by-hand', to: 'In Progress' })) as { message: string }
      assert.equal(started.message, 'Started "By hand" by Agent A (4 of 3 workers). Orca task task_4.')
      await settle(worker)
      assert.equal(fake.starts.length, 4)
      reported(fake, bin, 'Task 1')
      await settle(worker)
      assert.equal(fake.starts.length, 4, '3 of 3 work: the queue waits')
      reported(fake, bin, 'Task 2')
      await refreshUntil(worker, () => freedUp(worker, 'Task 4'))
      assert.equal(fake.starts.length, 5)
    },
    { board: LEAD_PICKS, inbox: Object.fromEntries([1, 2, 3, 4].map((n) => [`t${n}.md`, slotTask(`Task ${n}`)])) }
  ))

test('a worker that escalates for the person frees its slot: the queued card starts with no refresh', () =>
  withBoard(
    {},
    async ({ bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Busy" by Agent A. Assigned and queued (1 of 1 workers busy): "Next" for Agent A.'))
      const busy = taskOf(fake, 'Busy')
      busy.status = 'dispatched'
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      sendMail(bin, { type: 'escalation', subject: 'Which database do you want?', payload: { taskId: busy.id, dispatchId: `ctx_${busy.id}` } })
      await waitFor(() => freedUp(worker, 'Next'))
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-busy.md', 'agent-a-next.md'])
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 }, inbox: { 'a.md': slotTask('Busy'), 'b.md': slotTask('Next') } }
  ))

test('raising the limit from 3 to 5 starts two queued cards at once; lowering it to 1 stops nothing, and the next card starts only when no card works', () =>
  withBoard(
    {},
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(fake.starts.length, 3)
      const save = async (maxWorkers: number) => {
        const config = JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8')) as { board: Record<string, unknown> }
        await worker.request('team.saveBoard', { board: { ...config.board, maxWorkers } as never })
      }
      await save(5)
      await waitFor(() => (fake.starts.length === 5 ? true : undefined))
      assert.deepEqual(fake.starts.map(specArg).slice(3), ['agent-a-task-4.md', 'agent-a-task-5.md'])
      await save(1)
      await settle(worker)
      assert.deepEqual(fake.stops, [], 'nothing that runs is stopped')
      assert.equal(fake.starts.length, 5)
      for (const title of ['Task 1', 'Task 2', 'Task 3', 'Task 4']) {
        reported(fake, bin, title)
        await settle(worker, 2)
        assert.equal(fake.starts.length, 5, `${title} reported: still a card at work`)
      }
      reported(fake, bin, 'Task 5')
      await refreshUntil(worker, () => freedUp(worker, 'Task 6'))
    },
    { board: LEAD_PICKS, inbox: Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`t${n}.md`, slotTask(`Task ${n}`)])) }
  ))

/** A card the picker gives Agent A at its start (its Assignee line, with the lead as the picker), not assigned yet. */
const unassignedSpec = (title: string, more = '') => `---\n\n# Task: ${title}\n\n**Priority:** P2\n**Assignee:** agent-a\n${more}\n${title}.\n`

test('two cards the picker assigns at their start, ready in the same pass, take no more than the free slot; the started one is never queued', () =>
  withBoard(
    {
      'agent-a-base.md': slotSpec('Base'),
      'unassigned-first.md': unassignedSpec('First', '**Depends on:** Base\n'),
      'unassigned-second.md': unassignedSpec('Second', '**Depends on:** Base\n')
    },
    async ({ fake, worker }) => {
      // One move makes both ready for the same pass; each start assigns (renames) its card first.
      await worker.request('task.move', { key: 'spec:agent-a-base', to: 'Done', verdict: 'Closed' })
      await waitFor(() => notices(worker).find((message) => message === 'Dependencies done. Started "First" by Agent A.'))
      await waitFor(() => notices(worker).find((message) => message === 'Ready, and queued for a worker slot (1 of 1 workers busy): "Second" for Agent A.'))
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-first.md'])
      // Later passes, before the board's read shows First's task: First is not ready again, nor queued, nor started twice.
      assert.deepEqual((await queuedCards(worker)).map((item) => item.title), ['Second'])
      await settle(worker)
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-first.md'])
      assert.deepEqual(notices(worker).filter((message) => message.includes('"First" for Agent A')), [])
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 } }
  ))

test('the import and a dependency start in the same pass take no more than the free slot', () =>
  withBoard(
    { 'agent-a-base.md': slotSpec('Base'), 'unassigned-later.md': unassignedSpec('Later', '**Depends on:** Base\n') },
    async ({ dir, fake, worker }) => {
      // In one pass: Base is Done (Later is ready) and a new inbox task comes in, with one slot free.
      dropInbox(dir, { 'a.md': slotTask('Imported') })
      await worker.request('task.move', { key: 'spec:agent-a-base', to: 'Done', verdict: 'Closed' })
      const queued = await refreshUntil(worker, async () => {
        const cards = await queuedCards(worker)
        return cards.length ? cards : undefined
      })
      assert.equal(queued.length, 1)
      assert.ok(['Later', 'Imported'].includes(queued[0].title))
      assert.equal(fake.starts.length, 1)
      assert.ok(['agent-a-later.md', 'agent-a-imported.md'].includes(specArg(fake.starts[0])))
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 } }
  ))

test("the person's Start on a card it assigns, with a slot free, is within the limit and says nothing about it", () =>
  withBoard(
    { 'unassigned-solo.md': unassignedSpec('Solo') },
    async ({ fake, worker }) => {
      const started = (await worker.request('task.move', { key: 'spec:unassigned-solo', to: 'In Progress', agent: 'agent-a' })) as { message: string }
      assert.equal(started.message, 'Agent A started on it (Orca task task_1).')
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-solo.md'])
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 } }
  ))

test('through a chain: a P1 card waits for a P3 card, which waits for a P2 card; that P2 card starts before P2 cards ready earlier, as P1', () =>
  withBoard(
    {
      'agent-a-ship-the-release.md': slotSpec('Ship the release', 'P1', '**Depends on:** Middle\n'),
      'agent-a-middle.md': slotSpec('Middle', 'P3', '**Depends on:** Groundwork\n')
    },
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Busy" by Agent A. Assigned and queued (1 of 1 workers busy): "Earlier" for Agent A.'))
      dropInbox(dir, { 'c.md': slotTask('Groundwork') })
      await refreshUntil(worker, () => notices(worker).find((message) => message.endsWith('"Groundwork" for Agent A.')))
      const queued = await refreshUntil(worker, async () => {
        const cards = await queuedCards(worker)
        return cards[0]?.title === 'Groundwork' ? cards : undefined
      })
      assert.deepEqual(queued.map((item) => [item.title, item.priority, item.slot?.place]), [['Groundwork', 'P2', 1], ['Earlier', 'P2', 2]])
      assert.match(slotStep(queued[0])?.text ?? '', / Queued as P1: Ship the release waits for it\.$/)
      reported(fake, bin, 'Busy')
      await refreshUntil(worker, () => freedUp(worker, 'Groundwork'))
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-busy.md', 'agent-a-groundwork.md'])
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 }, inbox: { 'a.md': slotTask('Busy'), 'b.md': slotTask('Earlier') } }
  ))

test('of two queued P2 cards, the newer one two cards wait for starts first and says "Ahead in line: 2 cards wait for it"', () =>
  withBoard(
    {
      'agent-a-docs.md': slotSpec('Docs', 'P2', '**Depends on:** Newer\n'),
      'agent-a-demo.md': slotSpec('Demo', 'P3', '**Depends on:** Newer\n')
    },
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Busy" by Agent A. Assigned and queued (1 of 1 workers busy): "Older" for Agent A.'))
      dropInbox(dir, { 'c.md': slotTask('Newer') })
      await refreshUntil(worker, () => notices(worker).find((message) => message.endsWith('"Newer" for Agent A.')))
      const queued = await refreshUntil(worker, async () => {
        const cards = await queuedCards(worker)
        return cards[0]?.title === 'Newer' ? cards : undefined
      })
      assert.deepEqual(queued.map((item) => [item.title, item.slot?.place]), [['Newer', 1], ['Older', 2]])
      assert.match(slotStep(queued[0])?.text ?? '', / Ahead in line: 2 cards wait for it\.$/)
      reported(fake, bin, 'Busy')
      await refreshUntil(worker, () => freedUp(worker, 'Newer'))
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-busy.md', 'agent-a-newer.md'])
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 }, inbox: { 'a.md': slotTask('Busy'), 'b.md': slotTask('Older') } }
  ))

test('a queued card a person makes manual, closes, starts or removes leaves the queue and is never started from it', () =>
  withBoard(
    {},
    async ({ dir, bin, fake, worker, host }) => {
      await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/. Started "Busy" by Agent A.')))
      assert.deepEqual((await queuedCards(worker)).map((item) => item.title), ['Manual', 'Closed', 'Started', 'Removed'])
      const spec = join(dir, 'tasks', 'agent-a-manual.md')
      writeFileSync(spec, readFileSync(spec, 'utf8').replace('**Priority:** P2\n', '**Priority:** P2\n**Start:** manual\n'))
      await worker.request('task.move', { key: 'spec:agent-a-closed', to: 'Done', verdict: 'Closed' })
      await worker.request('task.move', { key: 'spec:agent-a-started', to: 'In Progress' })
      await worker.request('task.remove', { key: 'spec:agent-a-removed' })
      await refreshUntil(worker, async () => ((await queuedCards(worker)).length === 0 ? true : undefined))
      // Every slot frees up: the board's passes drop the cards from their lists, and start none of them.
      reported(fake, bin, 'Busy', 'Started')
      const stored = (key: string) => (host.data().storage[key] as Record<string, unknown> | undefined)?.[dir]
      await refreshUntil(worker, () => (!stored('pickWait') && !stored('readySince') ? true : undefined))
      await settle(worker)
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-busy.md', 'agent-a-started.md'])
    },
    { board: { ...LEAD_PICKS, maxWorkers: 1 }, inbox: Object.fromEntries(['Busy', 'Manual', 'Closed', 'Started', 'Removed'].map((title, n) => [`t${n}.md`, slotTask(title)])) }
  ))

test('an inbox card refused for uncommitted work, held back once the checkout is clean, starts when a slot frees up', () =>
  withBoard(
    {},
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/. Not started: "Docs"')))
      // Another card takes the one slot (its spec runs in the checkout, so nothing refuses it).
      dropInbox(dir, { 'b.md': slotTask('Busy', 'P2', '**Branch:** current\n') })
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Busy" by Agent A.'))
      git(repo, 'add', '.')
      git(repo, 'commit', '-q', '-m', 'the timing work')
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'Ready, and queued for a worker slot (1 of 1 workers busy): "Docs" for Agent A.'))
      assert.equal(fake.made.length, 1)
      reported(fake, bin, 'Busy')
      await refreshUntil(worker, () => freedUp(worker, 'Docs'))
    },
    {
      board: { ...LEAD_PICKS, branch: 'new', maxWorkers: 1 },
      git: true,
      uncommitted: { 'src/timing.ts': 'export {}\n' },
      inbox: { 'a.md': slotTask('Docs') }
    }
  ))

// ---- Start next…: the cards that can start now, in queue order, started or queued together ----

/** A card of Agent A's that waits for the person's Start. */
const manualSpec = (title: string, priority = 'P2', more = '') => slotSpec(title, priority, `**Start:** manual\n${more}`)
const pick = (key: string, agent: string | null = null) => ({ key, agent })
const readyOf = async (worker: MountedWorker) => (await worker.request('board.ready')) as ReadyList
const startNextOf = async (worker: MountedWorker, cards: NextPick[]) => (await worker.request('board.startNext', { cards })) as StartNextResult
const startStep = (item: BoardItem) => nextStep({ item, board: { picker: 'me', reviews: 'auto', reviewRounds: 1 }, agents: [], decision: undefined })

const SLOT_WORKER = { id: 'worker', name: 'Worker', role: 'Developer', agent: 'claude', active: true }
const SLOT_PEER = { ...SLOT_WORKER, id: 'peer', name: 'Peer' }
const renameSpec = (title: string, fields = '', priority = 'P2') => `---\n\n# Task: ${title}\n\n**Priority:** ${priority}\n${fields}\nWork.\n`

const saveWorkerName = (worker: MountedWorker, name: string, id = SLOT_WORKER.id) =>
  worker.request('team.saveAgent', { agent: { ...SLOT_WORKER, id, name, team: null, model: null, effort: null, color: '#3b82f6', note: '' }, prompt: '# Worker', create: false })

function queueGate(description: string) {
  const gate = deferred()
  return {
    open: gate.resolve,
    async wait() {
      const timeout = AbortSignal.timeout(WAIT_MS)
      await Promise.race([gate.promise, once(timeout, 'abort').then(() => {
        throw new Error(`Timed out waiting for ${description}`)
      })])
    }
  }
}

/**
 * Holds Remove card under the card's real lock, before it registers as being removed, until `release` opens; `queued`
 * opens when a job with `label` queues on the card behind it.
 */
function holdRemoval(t: TestContext, key: string, label: string) {
  const locked = queueGate('Remove card to take the lock')
  const release = queueGate('permission to finish removing the card')
  const queued = queueGate(`the ${label} job to queue behind the removal`)
  const run = CardQueue.prototype.run
  t.mock.method(CardQueue.prototype, 'run', function <T>(this: CardQueue, target: string | CardRequest, queuedLabel: string, job: (lock: CardLock) => Promise<T>) {
    if ((typeof target === 'string' ? target : target.key) !== key) return run.call(this, target, queuedLabel, job) as Promise<T>
    if (queuedLabel === label) queued.open()
    return run.call(this, target, queuedLabel, queuedLabel === 'remove' ? async (lock: CardLock) => {
      locked.open()
      await release.wait()
      return job(lock)
    } : job) as Promise<T>
  })
  return { locked, release, queued }
}

const startQueueWarning = (worker: MountedWorker) => notices(worker).find((message) => message.startsWith('Queued by you, not started:'))

const warningNotices = (worker: MountedWorker) =>
  worker.posts.flatMap(({ event, payload }) => {
    if (event !== 'board.notice') return []
    const { message, tone } = payload as { message: string; tone: string }
    return tone === 'warning' ? [message] : []
  })

const storedStartQueue = (host: ReturnType<typeof boardHost>, dir: string) =>
  (host.data().storage.startQueue as Record<string, Record<string, unknown>> | undefined)?.[dir] ?? {}

const queuedRaceSpecs = {
  'peer-busy.md': renameSpec('Busy'),
  'worker-first.md': renameSpec('First', '**Start:** manual\n')
}

async function queueBehindBusy(worker: MountedWorker, dir: string, ...names: string[]) {
  await worker.request('task.move', { key: 'spec:peer-busy', to: 'In Progress' })
  await agedSpecs(worker, dir, names.map((name) => `${name}.md`))
  const result = await startNextOf(worker, names.map((name) => pick(`spec:${name}`)))
  assert.equal(result.queued.length, names.length)
  await waitForBoardWork()
}

nodeTest('a queued start waiting on Remove card only logs that the card is gone', (t) =>
  withBoard(queuedRaceSpecs, async ({ dir, bin, fake, worker, host }) => {
    await queueBehindBusy(worker, dir, 'worker-first')
    const { locked, release, queued } = holdRemoval(t, 'spec:worker-first', 'auto')
    const removingCard = worker.request('task.remove', { key: 'spec:worker-first' })
    try {
      await locked.wait()
      reported(fake, bin, 'Busy')
      await loadBoard(worker)
      await queued.wait()
    } finally {
      release.open()
      await removingCard
    }
    await waitForBoardWork()
    assert.ok(worker.logs.includes('The card spec:worker-first is no longer on the board.'))
    assert.deepEqual(warningNotices(worker).filter((message) => message.includes('First')), [])
    assert.deepEqual(storedStartQueue(host, dir), {})
    assert.deepEqual(fake.starts.map(specArg), ['peer-busy.md'])
  }, { agents: [SLOT_WORKER, SLOT_PEER], board: { maxWorkers: 1, reviews: 'me' } }))

nodeTest('an automatic start whose card is removed while it waits for the lock only logs that the card is gone', (t) =>
  withBoard(
    { 'agent-a-base.md': slotSpec('Base'), 'agent-a-build-a.md': `${HEAD}# Task: Build A\n\n**Priority:** P1\n**Depends on:** Base\n\nBuild it.\n` },
    async ({ dir, fake, worker, host }) => {
      // Nothing starts yet: Base is not Done.
      await settle(worker)
      assert.deepEqual(fake.starts, [])
      const { locked, release, queued } = holdRemoval(t, 'spec:agent-a-build-a', 'auto')
      const removingCard = worker.request('task.remove', { key: 'spec:agent-a-build-a' })
      try {
        await locked.wait()
        // Base is Done now: the pass reads the card as ready and queues its start behind the removal.
        await worker.request('task.move', { key: 'spec:agent-a-base', to: 'Done', verdict: 'Closed' })
        await queued.wait()
      } finally {
        release.open()
        await removingCard
      }
      await waitForBoardWork()
      assert.ok(worker.logs.includes('The card spec:agent-a-build-a is no longer on the board.'))
      // The person who just removed the card is told nothing: no toast, no desktop notification, no wait for them.
      assert.deepEqual(warningNotices(worker).filter((message) => message.includes('Build A')), [])
      assert.deepEqual(shownBodies(host).filter((body) => body.includes('Build A')), [])
      assert.deepEqual(eventLines(dir).filter((line) => line.type === 'waits' && line.title === 'Build A'), [])
      assert.deepEqual(fake.starts.map(specArg), [])
    }
  ))

test('a ready card whose start Orca refuses is still told to the person once', () =>
  withBoard(
    { 'agent-a-base.md': slotSpec('Base'), 'agent-a-build-a.md': `${HEAD}# Task: Build A\n\n**Priority:** P1\n**Depends on:** Base\n\nBuild it.\n` },
    async ({ dir, fake, worker, host }) => {
      await settle(worker)
      assert.deepEqual(fake.starts, [])
      const refusal = 'Orca could not open a terminal.'
      fake.failStart = refusal
      // Base is Done now: the pass starts the card, and Orca refuses the start.
      await worker.request('task.move', { key: 'spec:agent-a-base', to: 'Done', verdict: 'Closed' })
      const told = `"Build A" is ready but did not start: ${refusal}`
      await waitFor(() => notices(worker).find((message) => message === told))
      await waitForBoardWork()
      // A refusal on a card still on the board is news: the toast, the desktop notification and a wait for the person.
      assert.deepEqual(notices(worker).filter((message) => message === told), [told])
      assert.deepEqual(shownBodies(host).filter((body) => body === told), [told])
      const waits = eventLines(dir).filter((line) => line.type === 'waits' && line.title === 'Build A')
      assert.deepEqual(waits.map((line) => [line.why, line.waitsForYou]), [[`is ready but did not start: ${refusal}`, true]])
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-build-a.md'])
    }
  ))

nodeTest('a queued start whose spec disappears during its start check leaves the entry for settlement', (t) =>
  withBoard(queuedRaceSpecs, async ({ dir, bin, fake, worker, host }) => {
    await queueBehindBusy(worker, dir, 'worker-first')
    const key = 'spec:worker-first'
    const run = CardQueue.prototype.run
    let startingCard = false
    let entryAfterRefusal: unknown
    t.mock.method(CardQueue.prototype, 'run', function <T>(this: CardQueue, target: string | CardRequest, label: string, job: (lock: CardLock) => Promise<T>) {
      if (target !== key || label !== 'auto') return run.call(this, target, label, job) as Promise<T>
      return run.call(this, target, label, async (lock: CardLock) => {
        startingCard = true
        try {
          return await job(lock)
        } catch (error) {
          // Capture the entry before the next pass can settle the missing spec.
          entryAfterRefusal = storedStartQueue(host, dir)[key]
          throw error
        } finally {
          startingCard = false
        }
      }) as Promise<T>
    })
    const runOrca = fakeOrca(fake)
    setOrcaRunner(async (args, ...options) => {
      // Start has taken the lock and reads this list just before it reads the spec.
      if (startingCard && args[0] === 'orchestration' && args[1] === 'task-list') rmSync(join(dir, 'tasks', 'worker-first.md'))
      return runOrca(args, ...options)
    })
    reported(fake, bin, 'Busy')
    await loadBoard(worker)
    await waitFor(() => worker.logs.find((line) => line === '"First" changed while this request waited (started or renamed). Refresh the board.'))
    assert.deepEqual(entryAfterRefusal, { agent: null })
    assert.deepEqual(warningNotices(worker).filter((message) => message.includes('First')), [])
    await loadBoard(worker)
    await waitForBoardWork()
    assert.deepEqual(storedStartQueue(host, dir), {})
    assert.deepEqual(fake.starts.map(specArg), ['peer-busy.md'])
  }, { agents: [SLOT_WORKER, SLOT_PEER], board: { maxWorkers: 1, reviews: 'me' } }))

test('a queued start refused by Orca drops the entry and warns once', () =>
  withBoard(queuedRaceSpecs, async ({ dir, bin, fake, worker, host }) => {
    await queueBehindBusy(worker, dir, 'worker-first')
    fake.failSpec = 'worker-first.md'
    fake.failStart = 'Orca refused this start.'
    reported(fake, bin, 'Busy')
    await loadBoard(worker)
    const warning = await waitFor(() => startQueueWarning(worker))
    assert.match(warning, /Queued by you, not started: "First" \(.*Orca refused this start.*\)\. It waits for Start again\./)
    await loadBoard(worker)
    await waitForBoardWork()
    assert.deepEqual(storedStartQueue(host, dir), {})
    assert.deepEqual(notices(worker).filter((message) => message === warning), [warning])
  }, { agents: [SLOT_WORKER, SLOT_PEER], board: { maxWorkers: 1, reviews: 'me' } }))

nodeTest('a checkout-waiting card assigned during the queue read keeps the queue readable', (t) =>
  withBoard({ 'worker-first.md': queuedRaceSpecs['worker-first.md'], 'peer-second.md': renameSpec('Second', '**Start:** manual\n**Branch:** current\n') },
    async ({ dir, worker }) => {
      await agedSpecs(worker, dir, ['worker-first.md', 'peer-second.md'])
      assert.deepEqual((await startNextOf(worker, [pick('spec:worker-first')])).checkout, ['First'])
      await waitForBoardWork()
      const assigning = queueGate('Assign to take the lock')
      const releaseAssign = queueGate('the queue to read its candidates')
      const assigned = queueGate('Assign to move the queue entry')
      const run = CardQueue.prototype.run
      t.mock.method(CardQueue.prototype, 'run', function <T>(this: CardQueue, target: string | CardRequest, label: string, job: (lock: CardLock) => Promise<T>) {
        return run.call(this, target, label, label === 'assign' ? async (lock: CardLock) => {
          assigning.open()
          await releaseAssign.wait()
          const result = await job(lock)
          assigned.open()
          return result
        } : job) as Promise<T>
      })
      const saving = worker.request('task.assign', { key: 'spec:worker-first', agent: 'peer' })
      try {
        await assigning.wait()
        const entries = ReadySince.prototype.entries
        let pause = true
        t.mock.method(ReadySince.prototype, 'entries', async function (this: ReadySince, folder: string) {
          // slotState reads the ready stamps after finding the checkout-waiting key.
          if (pause) {
            pause = false
            releaseAssign.open()
            await assigned.wait()
          }
          return entries.call(this, folder)
        })
        const during = await loadBoard(worker)
        assert.equal(during.items.find((item) => item.key === 'spec:worker-first')?.slot?.checkout, true)
      } finally {
        releaseAssign.open()
        await saving
      }
      const after = await loadBoard(worker)
      const moved = after.items.find((item) => item.key === 'spec:peer-first')
      assert.deepEqual([moved?.slot?.checkout, moved?.slot?.byYou], [true, { agent: null }])
      assert.ok(!worker.logs.some((line) => line.includes('The queue for worker slots was not read')))
      assert.ok((await readyOf(worker)).cards.some((card) => card.key === 'spec:peer-first'))
      assert.deepEqual((await startNextOf(worker, [pick('spec:peer-second')])).started, [{ title: 'Second', agent: 'Peer' }])
    }, { agents: [SLOT_WORKER, SLOT_PEER], board: { branch: 'new' }, git: true, uncommitted: { 'work.txt': 'unfinished\n' } }))

/** Pause a stored record's move after the rename has moved its spec on disk. */
function holdWaitingRecordMove(t: TestContext, records: Pick<StartQueue, 'rename'>, key: string) {
  const held = queueGate(`the spec for ${key} to move`)
  const release = queueGate(`permission to move the record for ${key}`)
  const rename = records.rename
  t.mock.method(records, 'rename', async function (this: typeof records, folder: string, from: string, to: string) {
    if (from === key) {
      held.open()
      await release.wait()
    }
    await rename.call(this, folder, from, to)
  })
  return { held, release }
}

/**
 * Hold the first matching board-pass call and the rename's record move. The caller picks the pass method,
 * which call to pause and when within it, and the record store and card key. Cleanup resumes the pass,
 * releases the record move, then awaits the rename.
 */
async function racePassWithRename(
  t: TestContext,
  records: Pick<StartQueue, 'rename'>,
  key: string,
  installHold: (holdPass: () => Promise<void>) => void,
  run: (race: {
    pass: ReturnType<typeof queueGate>
    resume: ReturnType<typeof queueGate>
    held: ReturnType<typeof queueGate>
    startRename: <T>(rename: Promise<T>) => Promise<T>
  }) => Promise<void>
): Promise<void> {
  const pass = queueGate('the pass to reach its hold')
  const resume = queueGate('permission for the pass to continue')
  let paused = false
  installHold(async () => {
    if (paused) return
    paused = true
    pass.open()
    await resume.wait()
  })
  const { held, release } = holdWaitingRecordMove(t, records, key)
  let saving: Promise<unknown> | undefined
  try {
    await run({
      pass, resume, held,
      startRename: (rename) => {
        saving = rename
        return rename
      }
    })
  } finally {
    resume.open()
    release.open()
    await saving
  }
}

/** Watch the resumed pass's questions change and its final count refresh, or the step's caught error. */
function watchHeldQuestions(t: TestContext, worker: MountedWorker, dir: string) {
  const failure = (line: string) => line.startsWith("The lead's questions were not read")
  let resumed = false
  let changed: QuestionStore | undefined
  let finished = false
  const change = QuestionStore.prototype.change
  t.mock.method(QuestionStore.prototype, 'change', async function <T>(this: QuestionStore, folder: string, job: (state: QuestionsState) => T | Promise<T>) {
    const fromHeldPass = resumed && folder === dir
    const result = await change.call(this, folder, job) as T
    if (fromHeldPass) changed = this
    return result
  })
  const read = QuestionStore.prototype.read
  t.mock.method(QuestionStore.prototype, 'read', async function (this: QuestionStore, folder: string) {
    const result = await read.call(this, folder)
    if (this === changed && folder === dir) {
      changed = undefined
      resumed = false
      finished = true
    }
    return result
  })
  return async (resumePass: () => void) => {
    // The rename has already changed the questions and is paused at the record move.
    resumed = true
    resumePass()
    await waitFor(() => finished || worker.logs.some(failure), WAIT_MS, 'the pass to finish processing questions')
    const errors = worker.logs.filter(failure)
    assert.deepEqual(errors, [])
  }
}

/**
 * Give the pass time to reach the guarded operation while the rename is paused. This delay cannot prove the pass
 * reached the guard. A slow pass can miss the race, so removing the wait should be checked in a separate run.
 */
async function letPassReachRenameWait(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1000))
}

nodeTest('queue settlement waits for a moved spec to get its queued entry', (t) =>
  withBoard(queuedRaceSpecs, async ({ dir, worker, host }) => {
    await queueBehindBusy(worker, dir, 'worker-first')
    assert.deepEqual(storedStartQueue(host, dir), { 'spec:worker-first': { agent: null } })
    const { held, release } = holdWaitingRecordMove(t, StartQueue.prototype, 'spec:worker-first')
    const saving = saveWorkerName(worker, 'New Worker')
    try {
      await held.wait()
      const during = await loadBoard(worker)
      assert.ok(during.items.some((item) => item.key === 'spec:new-worker-first'))
      await letPassReachRenameWait()
    } finally {
      release.open()
      await saving
    }
    await loadBoard(worker)
    await waitForBoardWork()
    assert.deepEqual(storedStartQueue(host, dir), { 'spec:new-worker-first': { agent: null } })
  }, { agents: [SLOT_WORKER, SLOT_PEER], board: { maxWorkers: 1 } }))

nodeTest('queue settlement writing to storage waits for a rename before updating ready order', (t) =>
  withBoard({
    ...queuedRaceSpecs,
    'peer-second.md': renameSpec('Second', '**Start:** manual\n'),
    'peer-obsolete.md': renameSpec('Obsolete', '**Start:** manual\n')
  }, async ({ dir, worker, host }) => {
    await queueBehindBusy(worker, dir, 'worker-first', 'peer-second', 'peer-obsolete')
    const readyFile = join(dir, 'state', 'ready.md')
    assert.match(readFileSync(readyFile, 'utf8'), /1\. P2 \| First \| Worker[^\n]*\n2\. P2 \| Second \| Peer/)
    const { held, release } = holdWaitingRecordMove(t, ReadySince.prototype, 'spec:worker-first')
    const writing = queueGate('settlement to write the queue without the obsolete entry')
    const releaseWrite = queueGate('permission to finish the settlement write')
    let pause = true
    host.respond('storage.set', async ({ key }: { key: string }) => {
      if (key === 'startQueue' && pause) {
        pause = false
        writing.open()
        await releaseWrite.wait()
      }
      return { ok: true }
    })
    let saving: Promise<unknown> | undefined
    try {
      rmSync(join(dir, 'tasks', 'peer-obsolete.md'))
      const refreshing = loadBoard(worker)
      await writing.wait()
      saving = saveWorkerName(worker, 'New Worker')
      await held.wait()
      releaseWrite.open()
      await refreshing
      const during = await loadBoard(worker)
      assert.ok(during.items.some((item) => item.key === 'spec:new-worker-first'))
      await letPassReachRenameWait()
    } finally {
      releaseWrite.open()
      release.open()
      await saving
    }
    await waitForBoardWork()
    const after = await loadBoard(worker)
    assert.deepEqual(after.items.find((item) => item.key === 'spec:new-worker-first')?.slot?.byYou, { agent: null })
    assert.match(readFileSync(readyFile, 'utf8'), /1\. P2 \| First \| New Worker[^\n]*\n2\. P2 \| Second \| Peer/)
  }, { agents: [SLOT_WORKER, SLOT_PEER], board: { maxWorkers: 1 } }))

for (const wait of ['pickWait', 'checkoutWait'] as const) {
  const picker = wait === 'pickWait'
  nodeTest(picker ? 'picker retries wait for a rename before settling picker waits' : 'ready starts wait for a rename before settling checkout waits', (t) =>
    withBoard({},
      async ({ dir, worker, host }) => {
        await waitFor(() => notices(worker).find((message) => message.includes(picker ? 'Assigned and queued' : 'Not started: "Waiting"')))
        await waitForBoardWork()
        const waiting = () => (host.data().storage[wait] as Record<string, string[]>)[dir]
        assert.deepEqual(waiting(), ['spec:worker-waiting'])
        await racePassWithRename(t, picker ? PickWait.prototype : CheckoutWait.prototype, 'spec:worker-waiting', (holdPass) => {
          if (picker) {
            // The pass reads question counts in notifyBoard, then reads due answers just before importing inbox.
            // An extra earlier read would shift this hold and could stop the test from catching a missing retry wait.
            const read = QuestionStore.prototype.read
            let reads = 0
            t.mock.method(QuestionStore.prototype, 'read', async function (this: QuestionStore, folder: string) {
              if (++reads === 2) await holdPass()
              return read.call(this, folder)
            })
          } else {
            // Finish retryPicks' settlement first so its own rename guard cannot hold startReady back.
            const settle = PickWait.prototype.settle
            t.mock.method(PickWait.prototype, 'settle', async function (this: PickWait, ...args: Parameters<typeof settle>) {
              await settle.apply(this, args)
              await holdPass()
            })
          }
        }, async ({ pass, resume, held, startRename }) => {
          await loadBoard(worker)
          await pass.wait()
          startRename(saveWorkerName(worker, 'New Worker'))
          await held.wait()
          const during = await loadBoard(worker)
          assert.ok(during.items.some((item) => item.key === 'spec:new-worker-waiting'))
          resume.open()
          await letPassReachRenameWait()
        })
        await waitForBoardWork()
        assert.deepEqual(waiting(), ['spec:new-worker-waiting'])
      }, {
        agents: [SLOT_WORKER, SLOT_PEER],
        board: { ...LEAD_PICKS, maxWorkers: 1, branch: picker ? 'current' : 'new' },
        git: !picker,
        uncommitted: picker ? undefined : { 'work.txt': 'unfinished\n' },
        inbox: picker
          ? { 'a.md': '# Task: Busy\n\n**Priority:** P1\n**Assignee:** Peer\n\nWork.\n', 'b.md': '# Task: Waiting\n\n**Assignee:** Worker\n\nWork.\n' }
          : { 'a.md': '# Task: Waiting\n\n**Assignee:** Worker\n\nWork.\n' }
      }))
}

test('renaming a worker preserves the queue order and a manual card starts when a slot frees after reload', () =>
  withBoard(
    { 'peer-busy.md': renameSpec('Busy'), 'worker-first.md': renameSpec('First', '**Start:** manual\n'), 'peer-second.md': renameSpec('Second', '**Start:** manual\n') },
    async ({ dir, bin, fake, worker, host }) => {
      await worker.request('task.move', { key: 'spec:peer-busy', to: 'In Progress' })
      boardSees(bin, fake.tasks)
      await agedSpecs(worker, dir, ['worker-first.md', 'peer-second.md'])
      assert.equal((await readyOf(worker)).free, 0)
      const result = await startNextOf(worker, [pick('spec:worker-first'), pick('spec:peer-second')])
      assert.equal(result.message, 'Queued "First" (1st in line), "Second" (2nd in line).')
      const readyStamps = () => (host.data().storage.readySince as Record<string, Record<string, unknown>>)[dir]
      const stamp = readyStamps()['spec:worker-first']
      assert.ok(stamp)

      await saveWorkerName(worker, 'New Worker')
      const cards = (await worker.request('board.load')) as BoardResult
      assert.ok(cards.ok)
      const first = cards.snapshot.items.find((item) => item.key === 'spec:new-worker-first')
      assert.deepEqual([first?.specFile, first?.label, first?.slot?.place], ['tasks/new-worker-first.md', 'Queued for a worker slot', 1])
      assert.deepEqual(readyStamps()['spec:new-worker-first'], stamp)
      assert.equal(readyStamps()['spec:worker-first'], undefined)
      assert.equal(existsSync(join(dir, 'tasks', 'worker-first.md')), false)
      assert.match(readFileSync(join(dir, 'tasks', 'new-worker-first.md'), 'utf8'), /\*\*Start:\*\* manual/)
      assert.match(readFileSync(join(dir, 'state', 'ready.md'), 'utf8'), /1\. P2 \| First \| New Worker[^\n]*\n2\. P2 \| Second \| Peer/)

      await worker.deactivate()
      // Every check the first worker spawned must exit before the reloaded worker mounts and mail arrives.
      await waitFor(() => (spawnedPids(bin).every((pid) => !alive(pid)) ? true : undefined))
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        assert.deepEqual((await queuedCards(reloaded)).map((item) => [item.key, item.slot?.place]), [['spec:new-worker-first', 1], ['spec:peer-second', 2]])
        const busy = taskOf(fake, 'Busy')
        reported(fake, bin, 'Busy')
        sendMail(bin, { type: 'worker_done', subject: 'Done', payload: { taskId: busy.id, dispatchId: `ctx_${busy.id}` } })
        await waitFor(() => notices(reloaded).find((message) => message === 'A worker slot freed up. Started "First" by New Worker.'))
        assert.deepEqual(fake.starts.map(specArg), ['peer-busy.md', 'new-worker-first.md'])
      } finally {
        await reloaded.deactivate()
      }
    },
    { agents: [SLOT_WORKER, SLOT_PEER], board: { maxWorkers: 1 } }
  ))

test('renaming a worker with no specs updates queued choices and keeps the suggested pick in History', () =>
  withBoard(
    {
      'peer-busy.md': renameSpec('Busy'),
      'unassigned-chosen.md': renameSpec('Chosen', '**Start:** manual\n', 'P1'),
      'unassigned-suggested.md': renameSpec('Suggested', '**Start:** manual\n**Assignee:** Worker\n')
    },
    async ({ dir, bin, fake, worker, host }) => {
      await worker.request('task.move', { key: 'spec:peer-busy', to: 'In Progress' })
      boardSees(bin, fake.tasks)
      await startNextOf(worker, [pick('spec:unassigned-chosen', 'worker'), { ...pick('spec:unassigned-suggested', 'worker'), kept: true }])
      assert.deepEqual(host.data().storage.startQueue, {
        [dir]: { 'spec:unassigned-chosen': { agent: 'worker' }, 'spec:unassigned-suggested': { agent: 'worker', how: { by: 'line', line: 'Assignee' } } }
      })

      await saveWorkerName(worker, 'New Worker')
      const ready = await readyOf(worker)
      assert.deepEqual(ready.cards.map((card) => [card.key, card.agent]), [['spec:unassigned-chosen', 'new-worker'], ['spec:unassigned-suggested', 'new-worker']])
      const text = readFileSync(join(dir, 'state', 'ready.md'), 'utf8')
      assert.match(text, /Chosen \| New Worker/)
      assert.match(text, /Suggested \| New Worker/)
      const [item] = await queuedCards(worker)
      const state = (await worker.request('team.load')) as TeamState
      assert.match(nextStep({ item, board: state.config.board, agents: state.config.agents, decision: undefined })?.text ?? '', /New Worker starts on it by itself/)

      reported(fake, bin, 'Busy')
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'A worker slot freed up. Started "Chosen" by New Worker.'))
      reported(fake, bin, 'Chosen')
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'A worker slot freed up. Started "Suggested" by New Worker.'))
      assert.deepEqual(fake.starts.map(specArg), ['peer-busy.md', 'new-worker-chosen.md', 'new-worker-suggested.md'])
      assert.deepEqual(historyOf(dir, 'new-worker-suggested')?.rounds[0]?.picked?.how, { by: 'line', line: 'Assignee' })
    },
    { agents: [SLOT_WORKER, SLOT_PEER], board: { maxWorkers: 1 } }
  ))

test('renaming a worker preserves a picker assignment waiting for a slot and a card waiting for a clean checkout', () =>
  withBoard(
    { 'peer-busy.md': renameSpec('Busy', '**Branch:** current\n'), 'worker-manual.md': renameSpec('Manual', '**Start:** manual\n**Branch:** current\n', 'P3') },
    async ({ dir, bin, fake, worker, host }) => {
      await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/. Not started: "Needs checkout"')), 10_000)
      assert.deepEqual(host.data().storage.checkoutWait, { [dir]: ['spec:worker-needs-checkout'] })
      await worker.request('task.move', { key: 'spec:peer-busy', to: 'In Progress' })
      boardSees(bin, fake.tasks)
      dropInbox(dir, { 'slot.md': '# Task: Needs slot\n\n**Priority:** P2\n**Assignee:** Worker\n**Branch:** current\n\nWork.\n' })
      await refreshUntil(worker, () => notices(worker).find((message) => message.includes('"Needs slot" for Worker.')))
      assert.deepEqual(host.data().storage.pickWait, { [dir]: ['spec:worker-needs-slot'] })

      await startNextOf(worker, [pick('spec:worker-manual')])
      const stored = () => {
        const { checkoutWait, pickWait, readySince, startQueue } = host.data().storage
        return JSON.stringify({ checkoutWait, pickWait, readySince, startQueue })
      }
      const before = stored()
      const renamed = (await saveWorkerName(worker, 'WORKER')) as TeamState
      assert.equal(renamed.config.agents.find((agent) => agent.id === 'worker')?.name, 'WORKER')
      assert.equal(stored(), before, 'all four records are byte-identical after a name-only change')

      await saveWorkerName(worker, 'New Worker')
      assert.deepEqual(host.data().storage.checkoutWait, { [dir]: ['spec:new-worker-needs-checkout'] })
      assert.deepEqual(host.data().storage.pickWait, { [dir]: ['spec:new-worker-needs-slot'] })
      assert.deepEqual((await queuedCards(worker)).map((item) => [item.key, item.slot?.place]), [['spec:new-worker-needs-slot', 1], ['spec:new-worker-manual', 2]])
      await worker.request('task.unqueue', { key: 'spec:new-worker-manual' })

      const busy = taskOf(fake, 'Busy')
      reported(fake, bin, 'Busy')
      sendMail(bin, { type: 'worker_done', subject: 'Done', payload: { taskId: busy.id, dispatchId: `ctx_${busy.id}` } })
      await waitFor(() => notices(worker).find((message) => message === 'A worker slot freed up. Started "Needs slot" by New Worker.'), 10_000)
      assert.deepEqual(fake.starts.map(specArg), ['peer-busy.md', 'new-worker-needs-slot.md'])
      assert.deepEqual(host.data().storage.checkoutWait, { [dir]: ['spec:new-worker-needs-checkout'] })

      git(dirname(dir), 'add', '.')
      git(dirname(dir), 'commit', '-q', '-m', 'clean checkout')
      reported(fake, bin, 'Needs slot')
      await refreshUntil(worker, () => fake.made.some((args) => specArg(args) === 'new-worker-needs-checkout.md') || undefined, 'the checkout-waiting card to start')
      assert.deepEqual(fake.starts.map(specArg), ['peer-busy.md', 'new-worker-needs-slot.md', 'new-worker-needs-checkout.md'])
    },
    {
      agents: [SLOT_WORKER, SLOT_PEER],
      board: { picker: 'lead', lead: 'peer', branch: 'new', maxWorkers: 1 },
      git: true,
      uncommitted: { 'draft.txt': 'work in progress\n' },
      inbox: { 'checkout.md': '# Task: Needs checkout\n\n**Priority:** P2\n**Assignee:** Worker\n\nWork.\n' }
    }
  ))

test('a partially failed worker rename preserves ownership, queue order and spec names on start', () => {
  const releaseWrite = deferred()
  return withBoard(
    {
      'peer-busy.md': renameSpec('Busy'),
      'worker-first.md': renameSpec('First', '**Start:** manual\n**Assignee:** Worker\n'),
      'worker-second.md': renameSpec('Second', '**Start:** manual\n**Assignee:** Worker\n'),
      'worker-special-check.md': renameSpec('Check')
    },
    async ({ dir, bin, fake, worker, host }) => {
      await worker.request('task.move', { key: 'spec:peer-busy', to: 'In Progress' })
      boardSees(bin, fake.tasks)
      const names = ['first', 'second']
      await agedSpecs(worker, dir, names.map((name) => `worker-${name}.md`))
      await startNextOf(worker, names.map((name) => pick(`spec:worker-${name}`)))

      const path = (name: string) => join(dir, 'tasks', `new-worker-${name}.md`)
      let moved: string | undefined
      host.respond('storage.set', async ({ key }: { key: string }) => {
        if (key === 'startQueue' && !moved) {
          moved = names.find((name) => existsSync(path(name)))
          await releaseWrite.promise
        }
        return { ok: true }
      })
      const saving = saveWorkerName(worker, 'New Worker').then(() => null, (error: unknown) => error)
      let reading: Promise<unknown> | undefined
      let remaining: string | undefined
      try {
        await waitFor(() => moved)
        remaining = names.find((name) => name !== moved)
        assert.ok(remaining)
        reading = worker.request('board.load', { force: true })
        const readyFile = join(dir, 'state', 'ready.md')
        const row = new RegExp(`\\| ${moved} \\| New Worker`, 'i')
        await waitFor(() => row.test(readFileSync(readyFile, 'utf8')) || undefined)
        // The read saw the first move. Refuse the next file move after the plan was already accepted.
        mkdirSync(path(remaining))
      } finally {
        releaseWrite.resolve()
        await reading
      }
      assert.match(String(await saving), /rename/)
      assert.ok(remaining)
      rmdirSync(path(remaining))
      // Give each action its own leftover without adding files to the rename's move plan.
      for (const [file, spec] of Object.entries({
        'worker-z-direct.md': renameSpec('Direct', '**Start:** manual\n'),
        'worker-z-reassign.md': renameSpec('Reassign'),
        'worker-z-same.md': renameSpec('Keep agent'),
        'worker-z-unassign.md': renameSpec('Unassign')
      })) writeFileSync(join(dir, 'tasks', file), spec)

      const actualKeys = names.map((name) => `spec:${name === moved ? 'new-worker' : 'worker'}-${name}`)
      const queued = await queuedCards(worker)
      assert.deepEqual(queued.map((item) => [item.key, item.slot?.place, item.persona]), actualKeys.map((key, i) => [key, i + 1, 'new-worker']))
      const cards = await boardItems(worker)
      assert.equal(cards.find((item) => item.key === 'spec:worker-special-check')?.persona, 'worker-special')
      const ready = await readyOf(worker)
      assert.equal(ready.cards.find((card) => card.key === 'spec:worker-z-direct')?.agent, 'new-worker')
      assert.match(readFileSync(join(dir, 'state', 'ready.md'), 'utf8'), /\| Direct \| New Worker/i)

      for (const [slug, agent, prefix] of [
        ['z-reassign', 'peer', 'peer'],
        ['z-same', 'new-worker', 'new-worker'],
        ['z-unassign', null, 'unassigned']
      ] as const) {
        assert.deepEqual(await worker.request('task.assign', { key: `spec:worker-${slug}`, agent }), { key: `spec:${prefix}-${slug}` })
        assert.ok(existsSync(join(dir, 'tasks', `${prefix}-${slug}.md`)))
        assert.ok(!existsSync(join(dir, 'tasks', `worker-${slug}.md`)))
      }

      reported(fake, bin, 'Busy')
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'A worker slot freed up. Started "First" by New Worker.'))
      reported(fake, bin, 'First')
      await refreshUntil(worker, () => notices(worker).find((message) => message === 'A worker slot freed up. Started "Second" by New Worker.'))
      assert.deepEqual(fake.starts.map(specArg), ['peer-busy.md', ...actualKeys.map((key) => `${key.slice('spec:'.length)}.md`)])

      reported(fake, bin, 'Second')
      await boardItems(worker)
      await worker.request('task.move', { key: 'spec:worker-z-direct', to: 'In Progress' })
      boardSees(bin, fake.tasks)
      const running = await boardItems(worker)
      assert.deepEqual(fake.starts.slice(-1).map(specArg), ['worker-z-direct.md'])
      assert.equal(running.find((item) => item.key === 'spec:worker-z-direct')?.persona, 'new-worker')
      assert.equal((await readRuns(dir)).find((run) => run.key === 'spec:worker-z-direct')?.agent, 'new-worker')
      assert.equal((await readyOf(worker)).busy, 1)
      await assert.rejects(() => saveWorkerName(worker, 'Next Worker', 'new-worker'), /1 task\(s\) running or queued in Orca/)
      assert.ok(!readdirSync(join(dir, 'tasks')).some((file) => file.startsWith('new-worker-worker-')))
    },
    { agents: [SLOT_WORKER, SLOT_PEER, { ...SLOT_WORKER, id: 'worker-special', name: 'Special Worker' }], board: { picker: 'lead', lead: 'peer', maxWorkers: 1 } }
  )
})

test('a current agent keeps a spec whose name also starts with a longer old ID', () =>
  withBoard(
    { 'worker-former-check.md': renameSpec('Check') },
    async ({ dir, worker }) => {
      const teamFile = join(dir, 'team.json')
      const team = JSON.parse(readFileSync(teamFile, 'utf8')) as Record<string, unknown>
      writeFileSync(teamFile, JSON.stringify({ ...team, renamed: { 'worker-former': 'peer' } }))

      const key = 'spec:worker-former-check'
      assert.equal((await boardItems(worker)).find((item) => item.key === key)?.persona, 'worker')
      assert.deepEqual(await worker.request('task.assign', { key, agent: 'peer' }), { key: 'spec:peer-former-check' })
      assert.deepEqual(readdirSync(join(dir, 'tasks')), ['peer-former-check.md'])
    },
    { agents: [SLOT_WORKER, SLOT_PEER] }
  ))

/** The spec files changed last a minute apart, oldest first, so Start next lists cards of one priority in that order; a refresh reads them. */
async function agedSpecs(worker: MountedWorker, dir: string, names: string[]): Promise<void> {
  names.forEach((name, index) => {
    const at = new Date(Date.now() - (names.length - index) * 60_000)
    utimesSync(join(dir, 'tasks', name), at, at)
  })
  await worker.request('board.load', { force: true })
}

test('Start next lists the cards that can start in queue order, the manual ones marked and the waiting card greyed with what it waits for; with one of 3 working, two are ticked; start --next starts the first two', () =>
  withBoard(
    {
      'agent-a-busy-1.md': slotSpec('Busy 1'),
      'agent-a-manual-a.md': manualSpec('Manual A'),
      'agent-a-manual-b.md': manualSpec('Manual B'),
      'agent-a-plain.md': slotSpec('Plain'),
      'agent-a-later.md': slotSpec('Later', 'P2', '**Depends on:** Plain\n')
    },
    async ({ dir, fake, worker }) => {
      await agedSpecs(worker, dir, ['agent-a-manual-a.md', 'agent-a-manual-b.md', 'agent-a-plain.md'])
      const list = await readyOf(worker)
      assert.equal(slotLine(list), '1 of 3 workers busy: 2 free')
      assert.deepEqual(
        list.cards.map((card) => [card.place, card.title, card.manual, card.waiting, card.agent]),
        [
          [1, 'Plain', false, 1, 'agent-a'],
          [2, 'Manual A', true, 0, 'agent-a'],
          [3, 'Manual B', true, 0, 'agent-a']
        ],
        'the card another waits for first, then the one ready longest; the busy card is not listed'
      )
      assert.deepEqual(list.waiting, [{ key: 'spec:agent-a-later', title: 'Later', priority: 'P2', agent: 'agent-a', waitsFor: ['Plain'] }], 'greyed, with what it waits for, never a card to tick')
      assert.deepEqual(firstTicks(list.cards, list.free), ['spec:agent-a-plain', 'spec:agent-a-manual-a'])
      writeRequest(dir, 'next.json', { action: 'next', count: null })
      assert.deepEqual(await requestOutcome(worker, dir, 'next.json'), { ok: true, message: 'Started "Plain" by Agent A, "Manual A" by Agent A.' })
      assert.deepEqual(fake.starts.map(specArg).sort(), ['agent-a-manual-a.md', 'agent-a-plain.md'])
    },
    { runs: busyRuns().slice(0, 1) }
  ))

test('Start next: a P3 card a P1 card waits for comes above an older P2 card, "as P1"; ready prints the same list; start --next 4 with two free slots starts two and queues two', () =>
  withBoard(
    {
      'agent-a-older.md': slotSpec('Older P2'),
      'agent-a-groundwork.md': slotSpec('Groundwork', 'P3'),
      'agent-a-ship.md': slotSpec('Ship the release', 'P1', '**Depends on:** Groundwork\n'),
      'agent-a-middle.md': manualSpec('Middle'),
      'agent-a-newest.md': manualSpec('Newest')
    },
    async ({ dir, fake, worker }) => {
      await agedSpecs(worker, dir, ['agent-a-older.md', 'agent-a-groundwork.md', 'agent-a-middle.md', 'agent-a-newest.md'])
      const list = await readyOf(worker)
      assert.deepEqual(
        list.cards.map((card) => [card.title, card.priority, card.as]),
        [
          ['Groundwork', 'P1', { priority: 'P1', title: 'Ship the release' }],
          ['Older P2', 'P2', null],
          ['Middle', 'P2', null],
          ['Newest', 'P2', null]
        ]
      )
      // What `orchestra-board ready` prints is the list the dialog reads.
      const file = join(dir, 'state', 'ready.md')
      const agents = (JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8')) as { agents: Agent[] }).agents
      await refreshUntil(worker, () => (existsSync(file) && readFileSync(file, 'utf8') === readyText(list, agents) ? true : undefined))
      assert.equal(
        readFileSync(file, 'utf8'),
        [
          '0 of 2 workers busy: 2 free',
          '',
          '1. P1 (P3, as P1 for Ship the release) | Groundwork | Agent A | 1 card waits for it',
          '2. P2 | Older P2 | Agent A',
          '3. P2 | Middle | Agent A | manual',
          '4. P2 | Newest | Agent A | manual',
          '',
          'Waiting:',
          '- P1 | Ship the release | Agent A | waits for Groundwork',
          ''
        ].join('\n')
      )
      writeRequest(dir, 'next-4.json', { action: 'next', count: 4 })
      assert.deepEqual(await requestOutcome(worker, dir, 'next-4.json'), { ok: true, message: 'Started "Groundwork" by Agent A, "Older P2" by Agent A. Queued "Middle" (1st in line), "Newest" (2nd in line).' })
      assert.deepEqual(fake.starts.map(specArg).sort(), ['agent-a-groundwork.md', 'agent-a-older.md'])
      assert.deepEqual(
        (await queuedCards(worker)).map((item) => [item.title, item.slot?.place, item.slot?.byYou]),
        [
          ['Middle', 1, { agent: null }],
          ['Newest', 2, { agent: null }]
        ]
      )
    },
    { board: { maxWorkers: 2 } }
  ))

test('Start 2 starts two manual cards together: both are in worker-start at once, both show In Progress by their worker, and the toast names both', () =>
  withBoard(
    { 'agent-a-manual-a.md': manualSpec('Manual A'), 'agent-a-manual-b.md': manualSpec('Manual B') },
    async ({ dir, bin, fake, worker }) => {
      await agedSpecs(worker, dir, ['agent-a-manual-a.md', 'agent-a-manual-b.md'])
      const held = deferred()
      fake.holds['orchestration worker-start'] = held.promise
      const pressed = startNextOf(worker, [pick('spec:agent-a-manual-a'), pick('spec:agent-a-manual-b')])
      // One start does not wait for the other: both reach Orca before either is answered.
      await waitFor(() => (fake.starts.length === 2 ? true : undefined))
      held.resolve()
      const result = await pressed
      assert.equal(result.message, 'Started "Manual A" by Agent A, "Manual B" by Agent A.')
      boardSees(bin, fake.tasks)
      const items = await boardItems(worker)
      assert.deepEqual(
        ['Manual A', 'Manual B'].map((title) => {
          const item = items.find((entry) => entry.title === title)
          return [title, item?.column, item?.persona]
        }),
        [
          ['Manual A', 'In Progress', 'agent-a'],
          ['Manual B', 'In Progress', 'agent-a']
        ]
      )
    },
    { board: { maxWorkers: 2 } }
  ))

test('ticking five with three free slots starts the first three and queues two; a reload keeps them queued and manual; Take out of the queue keeps one from ever starting; a report starts the other with no refresh', () =>
  withBoard(
    Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`agent-a-m${n}.md`, manualSpec(`M${n}`)])),
    async ({ dir, bin, fake, worker, host }) => {
      await agedSpecs(worker, dir, [1, 2, 3, 4, 5].map((n) => `agent-a-m${n}.md`))
      assert.equal((await readyOf(worker)).free, 3)
      const result = await startNextOf(worker, [5, 3, 1, 4, 2].map((n) => pick(`spec:agent-a-m${n}`)))
      assert.equal(result.message, 'Started "M1" by Agent A, "M2" by Agent A, "M3" by Agent A. Queued "M4" (1st in line), "M5" (2nd in line).', "in the list's order, whatever order they were ticked in")
      assert.deepEqual(fake.starts.map(specArg).sort(), ['agent-a-m1.md', 'agent-a-m2.md', 'agent-a-m3.md'])
      boardSees(bin, fake.tasks)
      const queued = await queuedCards(worker)
      assert.deepEqual(
        queued.map((item) => [item.title, item.label, item.slot?.place]),
        [
          ['M4', 'Queued for a worker slot', 1],
          ['M5', 'Queued for a worker slot', 2]
        ]
      )
      assert.deepEqual(startStep(queued[1])?.actions.map((action) => action.kind), ['start', 'unqueue', 'done'])

      await worker.request('board.load', { force: true })
      await worker.deactivate()
      // Every check the first worker spawned must exit before the reloaded worker mounts and mail arrives.
      await waitFor(() => (spawnedPids(bin).every((pid) => !alive(pid)) ? true : undefined))
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        assert.deepEqual((await queuedCards(reloaded)).map((item) => [item.title, item.slot?.place]), [['M4', 1], ['M5', 2]], 'still queued after a reload')
        for (const n of [4, 5]) assert.match(readFileSync(join(dir, 'tasks', `agent-a-m${n}.md`), 'utf8'), /\*\*Start:\*\* manual/, 'the spec is not edited')
        const out = (await reloaded.request('task.unqueue', { key: 'spec:agent-a-m5' })) as { message: string }
        assert.equal(out.message, 'Took "M5" out of the queue: it waits for Start again.')
        const m5 = (await boardItems(reloaded)).find((item) => item.title === 'M5') as BoardItem
        assert.equal(m5.slot ?? null, null)
        assert.equal(startStep(m5)?.case, 'start')

        // M1's worker reports: the watch reads the mail and the next pass starts M4. Nobody refreshes.
        const m1 = taskOf(fake, 'M1')
        reported(fake, bin, 'M1')
        sendMail(bin, { type: 'worker_done', subject: 'Done', payload: { taskId: m1.id, dispatchId: `ctx_${m1.id}` } })
        await waitFor(() => freedUp(reloaded, 'M4'))
        reported(fake, bin, 'M2', 'M3', 'M4')
        await settle(reloaded)
        assert.deepEqual(fake.starts.map(specArg).sort(), ['agent-a-m1.md', 'agent-a-m2.md', 'agent-a-m3.md', 'agent-a-m4.md'], 'M5, taken out, never starts from the queue')
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    }
  ))

test('with no free slot the cards are only queued, and start when slots free up; a single Start with every slot busy still starts at once', () =>
  withBoard(
    { 'agent-a-busy.md': slotSpec('Busy'), 'agent-a-first.md': manualSpec('First'), 'agent-a-second.md': manualSpec('Second'), 'agent-a-solo.md': slotSpec('Solo', 'P3') },
    async ({ dir, bin, fake, worker }) => {
      await worker.request('task.move', { key: 'spec:agent-a-busy', to: 'In Progress' })
      await agedSpecs(worker, dir, ['agent-a-first.md', 'agent-a-second.md'])
      assert.equal(slotLine(await readyOf(worker)), '1 of 1 workers busy: 0 free')
      const result = await startNextOf(worker, [pick('spec:agent-a-first'), pick('spec:agent-a-second')])
      assert.equal(result.message, 'Queued "First" (1st in line), "Second" (2nd in line).')
      await settle(worker)
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-busy.md'], 'nothing starts while no slot is free')
      const solo = (await worker.request('task.move', { key: 'spec:agent-a-solo', to: 'In Progress' })) as { message: string }
      assert.equal(solo.message, 'Started "Solo" by Agent A (2 of 1 workers). Orca task task_2.')
      reported(fake, bin, 'Busy')
      await settle(worker)
      assert.equal(fake.starts.length, 2, 'Solo still works: no slot is free')
      reported(fake, bin, 'Solo')
      await refreshUntil(worker, () => freedUp(worker, 'First'))
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-busy.md', 'agent-a-solo.md', 'agent-a-first.md'])
    },
    { board: { maxWorkers: 1 } }
  ))

test("Start next keeps an assigned card's own worker: its History pick stays Jev's, and an assign made while it is queued decides who starts it", () =>
  withBoard(
    { 'agent-a-picked.md': manualSpec('Picked'), 'agent-a-moved.md': manualSpec('Moved') },
    async ({ dir, bin, fake, worker }) => {
      const jev = { agent: 'agent-a', how: { by: 'jev', probability: 0.9, anyFits: 0.95 }, at: '2026-11-09T09:00:00.000Z' }
      mkdirSync(join(dir, 'state', 'history'), { recursive: true })
      writeFileSync(join(dir, 'state', 'history', 'agent-a-picked.json'), JSON.stringify({ version: 1, savedAt: jev.at, assigned: jev, rounds: [] }))
      await agedSpecs(worker, dir, ['agent-a-picked.md', 'agent-a-moved.md'])
      const result = await startNextOf(worker, [pick('spec:agent-a-picked', 'agent-a'), pick('spec:agent-a-moved', 'agent-a')])
      assert.equal(result.message, 'Started "Picked" by Agent A. Queued "Moved" (1st in line).')
      assert.deepEqual(historyOf(dir, 'agent-a-picked')?.rounds[0]?.picked?.how, jev.how, "Jev's pick, not chosen by you: the card's own worker is no choice")
      boardSees(bin, fake.tasks)
      assert.deepEqual((await queuedCards(worker)).map((item) => [item.title, item.slot?.byYou]), [['Moved', { agent: null }]], 'no worker kept for a card with an assignee')

      // Reassigned while it waits: the new assignee starts it when its turn comes, and its Next step names them.
      await worker.request('task.assign', { key: 'spec:agent-a-moved', agent: 'agent-b' })
      const moved = (await queuedCards(worker)).find((item) => item.title === 'Moved') as BoardItem
      assert.deepEqual([moved.key, moved.slot?.byYou], ['spec:agent-b-moved', { agent: null }])
      assert.match(slotStep(moved)?.text ?? '', /agent-b starts on it by itself/i)
      const picked = taskOf(fake, 'Picked')
      reported(fake, bin, 'Picked')
      sendMail(bin, { type: 'worker_done', subject: 'Done', payload: { taskId: picked.id, dispatchId: `ctx_${picked.id}` } })
      await waitFor(() => notices(worker).find((message) => message === 'A worker slot freed up. Started "Moved" by Agent B.'))
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-picked.md', 'agent-b-moved.md'], 'not renamed back to Agent A')
    },
    { board: { maxWorkers: 1 }, agents: [AGENT_B] }
  ))

test('a card with no worker and no suggestion does not start until a worker is picked for it; one start that fails stops none of the others and is named with its reason', () =>
  withBoard(
    { 'unassigned-nobody.md': '---\n\n# Task: Nobody\n\n**Priority:** P2\n\nNobody.\n', 'agent-a-good.md': slotSpec('Good'), 'agent-a-broken.md': slotSpec('Broken') },
    async ({ dir, fake, worker }) => {
      await agedSpecs(worker, dir, ['unassigned-nobody.md', 'agent-a-good.md', 'agent-a-broken.md'])
      const list = await readyOf(worker)
      assert.deepEqual(
        list.cards.map((card) => [card.title, card.agent, card.suggested]),
        [
          ['Nobody', null, true],
          ['Good', 'agent-a', false],
          ['Broken', 'agent-a', false]
        ]
      )
      assert.deepEqual(firstTicks(list.cards, list.free), ['spec:agent-a-good', 'spec:agent-a-broken'], 'a card with no worker is never ticked for you')
      const first = await startNextOf(worker, [pick('spec:unassigned-nobody'), pick('spec:agent-a-good'), pick('spec:agent-a-broken')])
      assert.match(first.message, /^Started "Good" by Agent A\. Not started: "Nobody" \(pick a worker first\), "Broken" \(.*Orca refused to start this spec.*\)\.$/)
      assert.deepEqual(fake.made.map(specArg), ['agent-a-good.md'])
      const picked = await startNextOf(worker, [pick('spec:unassigned-nobody', 'agent-a')])
      assert.equal(picked.message, 'Started "Nobody" by Agent A.')
      assert.deepEqual(fake.made.map(specArg), ['agent-a-good.md', 'agent-a-nobody.md'], 'started with the worker picked in its row')
    },
    { failSpec: 'agent-a-broken.md' }
  ))

test('a ticked card refused for uncommitted work waits for a clean checkout out of line, keeps its Start line and its place after an assign and a reload, and starts once the checkout is clean', () =>
  withBoard(
    {
      'unassigned-alpha.md': '---\n\n# Task: Alpha\n\n**Priority:** P2\n**Start:** manual\n\nAlpha.\n',
      'agent-a-beta.md': slotSpec('Beta', 'P2', '**Branch:** current\n'),
      'agent-a-gamma.md': manualSpec('Gamma', 'P2', '**Branch:** current\n')
    },
    async ({ dir, bin, fake, worker, host }) => {
      const repo = dirname(dir)
      await agedSpecs(worker, dir, ['unassigned-alpha.md', 'agent-a-beta.md', 'agent-a-gamma.md'])
      const result = await startNextOf(worker, [pick('spec:unassigned-alpha', 'agent-a'), pick('spec:agent-a-beta'), pick('spec:agent-a-gamma')])
      assert.equal(
        result.message,
        `Started "Beta" by Agent A. Queued "Gamma" (next in line). Waits for a clean checkout: "Alpha" (${repo}, uncommitted: Board (untracked, empty file), a.txt (untracked), b.txt (untracked), c.txt (untracked), d.txt (untracked) and 2 more). Commit them, or run it in the current checkout. Once that is done, the board starts it by itself.`
      )
      // Alpha holds no slot: Gamma takes the one its refused start left.
      await waitFor(() => freedUp(worker, 'Gamma'))
      const alpha = (await boardItems(worker)).find((item) => item.title === 'Alpha') as BoardItem
      assert.deepEqual([alpha.key, alpha.label, alpha.slot?.checkout, alpha.slot?.byYou], ['spec:agent-a-alpha', 'Queued: waits for a clean checkout', true, { agent: 'agent-a' }])
      assert.match(readFileSync(join(dir, 'tasks', 'agent-a-alpha.md'), 'utf8'), /\*\*Start:\*\* manual/)
      assert.equal((host.data().storage.checkoutWait as Record<string, unknown> | undefined)?.[dir], undefined, "not on the board's own checkout wait")

      await worker.request('board.load', { force: true })
      await worker.deactivate()
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        assert.equal((await boardItems(reloaded)).find((item) => item.title === 'Alpha')?.slot?.checkout, true, 'still queued under its new name after a reload')
        git(repo, 'add', '.')
        git(repo, 'commit', '-q', '-m', 'the timing work')
        // Clean now, but Beta and Gamma take both slots; Beta reports and Alpha starts.
        reported(fake, bin, 'Beta')
        await refreshUntil(reloaded, () => freedUp(reloaded, 'Alpha'))
        assert.equal(specArg(fake.made.at(-1) as string[]), 'agent-a-alpha.md')
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    { board: { branch: 'new', maxWorkers: 2 }, git: true, uncommitted: { Board: '', 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c', 'd.txt': 'd', 'e.txt': 'e', 'src/timing.ts': 'export {}\n' } }
  ))

test("Start next keeps Jev's suggested worker: the card starts with it, History reads Jev's pick, and the picker is not asked again", async () => {
  const jev = clearJev('agent-a')
  try {
    await withBoard(
      { 'unassigned-jev-pick.md': slotSpec('Jev pick', 'P2') },
      async ({ dir, fake, worker }) => {
        await worker.request('board.load', { force: true })
        const assessed = (await worker.request('jev.assess', { key: 'spec:unassigned-jev-pick' })) as { decision: Decision | null; error: string | null }
        const decision = assessed.decision
        assert.ok(decision, `Jev assessed the card: ${assessed.error ?? 'no decision'}`)
        await worker.request('board.load', { force: true })
        const card = (await readyOf(worker)).cards.find((entry) => entry.key === 'spec:unassigned-jev-pick')
        assert.deepEqual([card?.agent, card?.suggested], ['agent-a', true], "Jev's pick is the row's suggestion")
        const asked = jev.asked()
        const result = await startNextOf(worker, [{ key: 'spec:unassigned-jev-pick', agent: 'agent-a', kept: true }])
        assert.equal(result.message, 'Started "Jev pick" by Agent A.')
        assert.equal(jev.asked(), asked, 'the picker is not asked again at the press')
        assert.deepEqual(historyOf(dir, 'agent-a-jev-pick')?.rounds[0]?.picked?.how, {
          by: 'jev',
          probability: decision.suggested.probability,
          anyFits: decision.suggested.anyFits
        })
        assert.deepEqual(fake.starts.map(specArg), ['agent-a-jev-pick.md'])
      },
      { board: { picker: 'jev' }, settings: { jevAuto: false }, secrets: { jevToken: 'test-token' } }
    )
  } finally {
    jev.restore()
  }
})

test('Start next records the Assignee line for a kept suggestion and chosen by you for a worker changed in its row', () =>
  withBoard(
    { 'unassigned-named.md': slotSpec('Named', 'P2', '**Assignee:** Agent A\n'), 'unassigned-swapped.md': slotSpec('Swapped', 'P2', '**Assignee:** Agent A\n') },
    async ({ dir, fake, worker }) => {
      await agedSpecs(worker, dir, ['unassigned-named.md', 'unassigned-swapped.md'])
      assert.deepEqual(
        (await readyOf(worker)).cards.map((card) => [card.title, card.agent, card.suggested]),
        [
          ['Named', 'agent-a', true],
          ['Swapped', 'agent-a', true]
        ]
      )
      const result = await startNextOf(worker, [
        { key: 'spec:unassigned-named', agent: 'agent-a', kept: true },
        { key: 'spec:unassigned-swapped', agent: 'agent-b', kept: false }
      ])
      assert.equal(result.message, 'Started "Named" by Agent A, "Swapped" by Agent B.')
      assert.deepEqual(historyOf(dir, 'agent-a-named')?.rounds[0]?.picked?.how, { by: 'line', line: 'Assignee' })
      assert.deepEqual(historyOf(dir, 'agent-b-swapped')?.rounds[0]?.picked?.how, { by: 'person' })
      assert.deepEqual(fake.starts.map(specArg).sort(), ['agent-a-named.md', 'agent-b-swapped.md'])
    },
    { agents: [AGENT_B] }
  ))

test('start --next starts a card with no assignee by its suggestion and History records the Assignee line', () =>
  withBoard(
    { 'unassigned-pick.md': slotSpec('Pick', 'P2', '**Assignee:** Agent A\n') },
    async ({ dir, fake, worker }) => {
      await agedSpecs(worker, dir, ['unassigned-pick.md'])
      writeRequest(dir, 'next.json', { action: 'next', count: null })
      assert.deepEqual(await requestOutcome(worker, dir, 'next.json'), { ok: true, message: 'Started "Pick" by Agent A.' })
      assert.deepEqual(fake.starts.map(specArg), ['agent-a-pick.md'])
      assert.deepEqual(historyOf(dir, 'agent-a-pick')?.rounds[0]?.picked?.how, { by: 'line', line: 'Assignee' })
    }
  ))

test('a kept suggestion queued beyond the free slots keeps its pick across a reload and records it when it starts', () =>
  withBoard(
    { 'agent-a-busy.md': slotSpec('Busy'), 'unassigned-named.md': slotSpec('Named', 'P2', '**Assignee:** Agent A\n') },
    async ({ dir, bin, fake, worker, host }) => {
      await worker.request('task.move', { key: 'spec:agent-a-busy', to: 'In Progress' })
      await agedSpecs(worker, dir, ['unassigned-named.md'])
      assert.equal(slotLine(await readyOf(worker)), '1 of 1 workers busy: 0 free')
      const result = await startNextOf(worker, [{ key: 'spec:unassigned-named', agent: 'agent-a', kept: true }])
      assert.equal(result.message, 'Queued "Named" (1st in line).')
      const stored = (host.data().storage.startQueue as Record<string, Record<string, { agent: string | null; how?: unknown }>>)[dir]
      assert.deepEqual(stored['spec:unassigned-named'], { agent: 'agent-a', how: { by: 'line', line: 'Assignee' } }, 'the queue keeps how the worker was suggested')

      await worker.request('board.load', { force: true })
      await worker.deactivate()
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        assert.equal((await queuedCards(reloaded))[0]?.slot?.byYou?.agent, 'agent-a', 'still queued, with its worker, after a reload')
        reported(fake, bin, 'Busy')
        await refreshUntil(reloaded, () => freedUp(reloaded, 'Named'))
        assert.deepEqual(historyOf(dir, 'agent-a-named')?.rounds[0]?.picked?.how, { by: 'line', line: 'Assignee' })
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    { board: { maxWorkers: 1 } }
  ))

test('Start next reuses the pick a queued card kept, and records chosen by you for a queued worker changed in its row', () =>
  withBoard(
    {
      'agent-a-busy-a.md': slotSpec('Busy A'),
      'agent-a-busy-b.md': slotSpec('Busy B'),
      'unassigned-named.md': slotSpec('Named', 'P2', '**Assignee:** Agent A\n'),
      'unassigned-swapped.md': slotSpec('Swapped', 'P2', '**Assignee:** Agent A\n')
    },
    async ({ dir, bin, fake, worker }) => {
      await worker.request('task.move', { key: 'spec:agent-a-busy-a', to: 'In Progress' })
      await worker.request('task.move', { key: 'spec:agent-a-busy-b', to: 'In Progress' })
      // The read shows both tasks working: the two slots are taken, so the next tick queues.
      boardSees(bin, fake.tasks)
      await agedSpecs(worker, dir, ['unassigned-named.md', 'unassigned-swapped.md'])
      assert.equal(slotLine(await readyOf(worker)), '2 of 2 workers busy: 0 free')
      const queued = await startNextOf(worker, [
        { key: 'spec:unassigned-named', agent: 'agent-a', kept: true },
        { key: 'spec:unassigned-swapped', agent: 'agent-b', kept: false }
      ])
      assert.equal(queued.message, 'Queued "Named" (1st in line), "Swapped" (2nd in line).')
      await settle(worker)

      // Both busy tasks finish, and the two queued rows are ticked again as the dialog sends them (no worker given).
      reported(fake, bin, 'Busy A', 'Busy B')
      const result = await startNextOf(worker, [
        { key: 'spec:unassigned-named', agent: null },
        { key: 'spec:unassigned-swapped', agent: null }
      ])
      assert.equal(result.message, 'Started "Named" by Agent A, "Swapped" by Agent B.')
      assert.deepEqual(historyOf(dir, 'agent-a-named')?.rounds[0]?.picked?.how, { by: 'line', line: 'Assignee' }, 'the queued suggestion pick is kept')
      assert.deepEqual(historyOf(dir, 'agent-b-swapped')?.rounds[0]?.picked?.how, { by: 'person' }, "a worker changed in its row is the person's")
    },
    { board: { maxWorkers: 2 }, agents: [AGENT_B] }
  ))

test('a suggestion that changes before the press starts the worker the row showed, and History reads chosen by you', () =>
  withBoard(
    { 'unassigned-switch.md': slotSpec('Switch', 'P2', '**Assignee:** Agent B\n') },
    async ({ dir, fake, worker }) => {
      await agedSpecs(worker, dir, ['unassigned-switch.md'])
      assert.deepEqual((await readyOf(worker)).cards.map((card) => [card.agent, card.suggested]), [['agent-b', true]], 'the row showed Agent B')
      writeFileSync(join(dir, 'tasks', 'unassigned-switch.md'), slotSpec('Switch', 'P2', '**Assignee:** Agent A\n'))
      await worker.request('board.load', { force: true })
      assert.deepEqual((await readyOf(worker)).cards.map((card) => card.agent), ['agent-a'], 'a newer suggestion names Agent A')
      const result = await startNextOf(worker, [{ key: 'spec:unassigned-switch', agent: 'agent-b', kept: true }])
      assert.equal(result.message, 'Started "Switch" by Agent B.')
      assert.deepEqual(fake.starts.map(specArg), ['agent-b-switch.md'])
      assert.deepEqual(historyOf(dir, 'agent-b-switch')?.rounds[0]?.picked?.how, { by: 'person' })
    },
    { agents: [AGENT_B] }
  ))

/** The board's event log (state/events.ndjson), line by line. */
const logLines = (dir: string): LogLine[] =>
  existsSync(join(dir, 'state', 'events.ndjson'))
    ? readFileSync(join(dir, 'state', 'events.ndjson'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []

const watchCardsPath = (dir: string) => join(dir, 'state', 'cards.json')
const watchCards = (dir: string): CardsState | undefined =>
  existsSync(watchCardsPath(dir)) ? JSON.parse(readFileSync(watchCardsPath(dir), 'utf8')) : undefined

for (const consult of [false, true]) {
  const ending = consult ? 'the consult answer' : 'the move to Done'
  nodeTest(`cards.json waits for ${ending} to be logged`, (t) => {
    const cardFile = 'agent-a-ship-it.md'
    const consultFile = 'agent-b-consult-ship-it-r1-1.md'
    const consultSpec = '# Agent B\n\n---\n\n# Task: Consult — Ship it (Agent A, round 1, 1)\n\n**Priority:** P1\n**Consults:** tasks/agent-a-ship-it.md (1)\n\n## Question\nPort?\n'
    const consultKey = 'spec:agent-b-consult-ship-it-r1-1'
    const key = consult ? consultKey : TASK_A_KEY
    return withBoard(
      { [cardFile]: SHIPPED, ...(consult ? { [consultFile]: consultSpec } : {}) },
      async ({ dir, bin, fake, worker }) => {
        const task: OrcaTaskRow = { id: 'task_2', spec: consultSpec, task_title: 'Agent B: Consult', status: 'dispatched', created_at: '2026-11-09 08:10:00' }
        const work = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
        fake.tasks.push(work)
        if (consult) fake.tasks.push(task)
        boardSees(bin, fake.tasks)
        const published = () => {
          const state = watchCards(dir)
          return consult ? state?.tasks.find((row) => row.key === key)?.open : state?.cards.find((row) => row.key === key)?.column
        }
        const before = consult ? true : 'In Progress'
        const after = consult ? false : 'Done'
        await worker.request('board.load', { force: true })
        await waitFor(() => published() === before || undefined, WAIT_MS, 'cards.json to show the open work')

        const release = deferred()
        let held = false
        const observe = EventLog.prototype.observe
        t.mock.method(EventLog.prototype, 'observe', async function (this: EventLog, ...args: Parameters<typeof observe>) {
          if (args[1].some((item) => item.key === key && (consult ? item.status === 'completed' : item.column === 'Done'))) {
            held = true
            await release.promise
          }
          return observe.apply(this, args)
        })
        const line = () => logLines(dir).find((entry) =>
          entry.card === TASK_A_KEY && (consult ? entry.type === 'consulted' : entry.type === 'moved' && entry.column === 'Done'))
        try {
          if (consult) {
            answered(task, 'Approve: use 8080')
            boardSees(bin, fake.tasks)
          } else {
            work.status = 'completed'
            boardSees(bin, fake.tasks)
            decide(dir, cardFile, 'Closed')
          }
          await worker.request('board.load', { force: true })
          await waitFor(() => held || undefined, WAIT_MS, 'the closing read to reach the log')
          // The closing read must finish its log attempt before publishing.
          assert.equal(published(), before)
          assert.equal(line(), undefined)
        } finally {
          release.resolve()
        }
        await waitFor(line, WAIT_MS, ending)
        await waitFor(() => published() === after || undefined, WAIT_MS, 'cards.json to show the closed work')
      },
      { agents: [AGENT_B] }
    )
  })
}

nodeTest('a read that began before a start publishes its older cards.json after the start line, and the read after it publishes next', { timeout: 4 * WAIT_MS }, (t) =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker }) => {
      boardSees(bin, [])
      await worker.request('board.load', { force: true })
      await waitFor(() => watchCards(dir)?.cards.find((card) => card.key === TASK_A_KEY) || undefined, WAIT_MS, 'the first cards.json')
      assert.equal(watchCards(dir)?.cards.find((card) => card.key === TASK_A_KEY)?.column, 'Backlog')
      await waitForBoardWork()

      const reached = queueGate('the older read to reach cards.json')
      const resume = deferred()
      /** Each cards.json this board published: its readAt, its row's column, and when it was written. */
      const published: { readAt: string; column: string; at: number }[] = []
      const writeCards = EventLog.prototype.writeCards
      t.mock.method(EventLog.prototype, 'writeCards', async function (this: EventLog, folder: string, state: CardsState) {
        const row = state.cards.find((card) => card.key === TASK_A_KEY)
        if (folder === dir && row?.column === 'Backlog') {
          reached.open()
          await resume.promise
        }
        if (folder === dir) published.push({ readAt: state.readAt, column: row?.column ?? 'none', at: Date.now() })
        return writeCards.call(this, folder, state)
      })

      const loading = worker.request('board.load', { force: true })
      await reached.wait()
      // The person's Start while the older read waits: its line lands before that read's cards.json does.
      const started = (await worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', agent: 'agent-a' })) as { started: boolean }
      assert.equal(started.started, true)
      const line = logLines(dir).find((entry) => entry.type === 'round-started' && entry.card === TASK_A_KEY)
      assert.ok(line, 'the start wrote its line')
      resume.resolve()
      await loading
      // The tasks snapshot the reader takes from: the started round shows on the next read.
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })

      await waitFor(() => published.find((entry) => entry.column === 'In Progress'), WAIT_MS, 'the read that began after the line')
      const older = published.find((entry) => entry.column === 'Backlog')
      assert.ok(older, 'the older read published its cards.json')
      assert.ok(Date.parse(older.readAt) < Date.parse(line.time), 'its readAt is before the line')
      assert.ok(older.at > Date.parse(line.time), 'it was written after the line')
      const newer = published.find((entry) => entry.column === 'In Progress')
      assert.ok(newer, 'the read after the line published its cards.json')
      assert.ok(Date.parse(newer.readAt) > Date.parse(line.time), 'the next read began after the line')
      await waitFor(() => watchCards(dir)?.cards.find((card) => card.key === TASK_A_KEY)?.column === 'In Progress' || undefined, WAIT_MS, 'the next read in cards.json')
    },
    { agents: [AGENT_A] }
  ))

test('cards.json still publishes the read when appending its event fails', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED },
    async ({ dir, bin, fake, worker }) => {
      const column = () => watchCards(dir)?.cards.find((row) => row.key === TASK_A_KEY)?.column
      const work = { ...shippedTask('task_1', '2026-11-09 08:00:00'), status: 'dispatched' }
      fake.tasks.push(work)
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      await waitFor(() => column() === 'In Progress' || undefined, WAIT_MS, 'cards.json to show the card In Progress')
      mkdirSync(join(dir, 'state', 'events.ndjson'))
      work.status = 'completed'
      boardSees(bin, fake.tasks)
      decide(dir, 'agent-a-ship-it.md', 'Closed')
      await worker.request('board.load', { force: true })
      await waitFor(() => column() === 'Done' || undefined, WAIT_MS, 'cards.json to show the card Done despite the failed append')
      assert.ok(worker.logs.some((line) => line.startsWith("The board's event log was not written: EISDIR")), worker.logs.join('\n'))
    }
  ))

/** Agent A's Ship it in its own branch, orchestra/agent-a-ship-it, with its one commit `feat: ship it` in a worktree next to the checkout. */
const TASK_A_OWN = `# Agent A\nYou build.\n\n---\n\n# Task: Ship it\n\n**Priority:** P1\n**Branch:** orchestra/agent-a-ship-it\n\nShip it.\n`
function taskACommit(repo: string, fake: FakeOrca): string {
  const wt = `${repo}-agent-a-ship-it`
  git(repo, 'worktree', 'add', '-q', '-b', 'orchestra/agent-a-ship-it', wt)
  writeFileSync(join(wt, 'README.md'), '# Repo, shipped\n')
  git(wt, 'commit', '-q', '-am', 'feat: ship it')
  fake.worktrees.push({ id: `repo1::${wt}`, repoId: 'repo1', path: wt, branch: 'refs/heads/orchestra/agent-a-ship-it', baseRef: 'main' })
  return wt
}

test("the event log holds a card's way from its start through its report, review and triage to Approve & merge, in order and each once, also after a reload in the middle", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A_OWN },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = taskACommit(repo, fake)
      // The first read is not news: the board writes what it remembers and no line.
      await worker.request('board.load', { force: true })
      await waitFor(() => existsSync(join(dir, 'state', 'events-seen.json')) || undefined)
      assert.deepEqual(logLines(dir), [])
      await waitFor(() => existsSync(watchCardsPath(dir)) || undefined, WAIT_MS, 'the watch card list in state/cards.json')
      assert.ok(existsSync(join(dir, 'state', 'alive')), "the board's sign of life")

      // The person's Start, then the round's report.
      await worker.request('task.move', { key: TASK_A_KEY, to: 'In Progress', agent: 'agent-a' })
      await startRecorded(dir, 'task_1')
      boardSees(bin, fake.tasks)
      finish(fake.tasks[0], 'feat: ship it', TWO_FOLLOW_UPS)
      boardSees(bin, fake.tasks)
      await refreshUntil(worker, () => logLines(dir).find((line) => line.type === 'reported'))
      await waitForBoardWork()

      // The board reloads in the middle; the reloaded board reads the same cards and writes none of it again.
      await worker.deactivate()
      const reloaded = await mountCheckedWorker(workerModule, { host: boardHost(dir) })
      try {
        await settle(reloaded, 2)
        await reloaded.request('task.review', { key: TASK_A_KEY, reviewer: 'agent-b' })
        boardSees(bin, fake.tasks)
        await refreshUntil(reloaded, () => logLines(dir).find((line) => line.type === 'review-started'))
        // Let the pass that still sees the running review finish before the verdict reaches the board.
        await waitForBoardWork()
        finish(fake.tasks[1], 'Approve: clean', NO_FOLLOW_UPS)
        boardSees(bin, fake.tasks)
        // The approving review leaves two follow-ups over: the lead triages them.
        await refreshUntil(reloaded, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
        await startRecorded(dir, fake.tasks[2].id)
        await waitForBoardWork()
        boardSees(bin, fake.tasks)
        finish(fake.tasks[2], 'Triaged: 1 task, 1 wontfix', '- [ready-for-agent] Retry on timeout — enhancement — task: Retry the upload on a timeout\n- [wontfix] Cache the list — not worth it')
        boardSees(bin, fake.tasks)
        await refreshUntil(reloaded, () => logLines(dir).find((line) => line.type === 'triaged'))
        await waitForBoardWork()

        await reloaded.request('task.merge', { key: TASK_A_KEY })
        const done = await mergeEnd(reloaded)
        assert.equal(done.phase, 'merged', `${done.message} ${JSON.stringify(done.steps)}`)
        await refreshUntil(reloaded, () => logLines(dir).find((line) => line.type === 'moved' && line.text.startsWith('Done')))
        await settle(reloaded, 2)
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }

      const lines = logLines(dir)
      assert.equal(new Set(lines.map((line) => line.id)).size, lines.length, `each event once: ${lines.map((line) => line.id).join(', ')}`)
      const way = ['round-started', 'reported', 'review-started', 'reviewed', 'triage-started', 'triaged', 'merge-started', 'merged', 'cleanup']
      assert.deepEqual(
        lines.filter((line) => way.includes(line.type)).map((line) => line.type),
        way,
        lines.map((line) => `${line.type}: ${line.text}`).join('\n')
      )
      const of = (type: string) => lines.find((line) => line.type === type)
      assert.ok(lines.every((line) => line.card === TASK_A_KEY && line.title === 'Ship it'))
      assert.match(of('round-started')?.text ?? '', /^Agent A starts round 1, started by you$/)
      assert.deepEqual([of('review-started')?.agents.reviewer, of('reviewed')?.agents.reviewer, of('triaged')?.agents.lead], ['agent-b', 'agent-b', 'agent-c'])
      assert.ok(lines.every((line) => line.agents.worker === 'agent-a'))
      assert.equal(lines.filter((line) => line.type === 'moved').at(-1)?.text.split(' · ')[0], 'Done', 'the move to Done comes last of the moves')
    },
    { git: true, agents: [AGENT_A, AGENT_B, AGENT_C], workers: [retained('task_1'), retained('task_2'), retained('task_3')], board: { picker: 'me', reviews: 'ask', reviewRounds: 1, lead: 'agent-c' } }
  ), () => removeTempFolder(wt))
})

test("on a board with history and no event memory, a Done card's finished review is not written, on the first refresh or later ones", () =>
  withBoard(
    {
      'agent-a-ship-it.md': `${TASK_A.trimEnd()}\n\n## Review\nApproved — 2026-11-08 (user via Orchestra Board).\n`,
      'agent-b-review-ship-it.md': '# Agent B\n\n---\n\n# Task: Review — Ship it\n\n**Priority:** P1\n**Reviews:** tasks/agent-a-ship-it.md (round 1)\n\nReview it.\n'
    },
    async ({ dir, bin, fake, worker }) => {
      fake.tasks.push(finish(taskA('task_1'), 'feat: ship it', NO_FOLLOW_UPS), {
        id: 'task_2',
        spec: '# Agent B\n\n---\n\n# Task: Review — Ship it\n\n**Priority:** P1\n**Reviews:** tasks/agent-a-ship-it.md (round 1)\n\nReview it.\n',
        status: 'completed',
        task_title: 'Agent B: Review — Ship it',
        created_at: '2026-11-09 10:00:00',
        result: JSON.stringify({ outcome: 'succeeded', subject: 'Approve: fine', body: 'Read it all.' })
      } as OrcaTaskRow)
      boardSees(bin, fake.tasks)
      const card = await taskACard(worker)
      assert.equal(card?.column, 'Done')
      // The first refresh seeds the log's memory and the told events; the later ones tell what is new, and nothing is.
      await settle(worker, 3)
      assert.ok(existsSync(join(dir, 'state', 'events-seen.json')))
      assert.deepEqual(logLines(dir), [])
    },
    { agents: [AGENT_A, AGENT_B], board: { reviews: 'ask', reviewRounds: 1 } }
  ))

// Linked work tasks: one match rule for every link, a card with no spec file included, and Remove for a follow-up.
const HEAD_C = '# Agent C\nYou lead.\n\n---\n\n'
const FOLLOW_RETRY = `${HEAD_A}# Task: Retry it\n\n**Priority:** P2\n**From:** Agent C (agent-c), through inbox/\n**Follow-up of:** Ship it\n\nRetry it.\n`
const DOCS_AFTER_SHIP = `${HEAD_A}# Task: Document it\n\n**Priority:** P2\n**Start:** manual\n**Depends on:** Ship it\n\nDocument it.\n`

test("a card whose spec is gone is matched by its title without its agent's name: a follow-up links to its later round, a dependent waits until it is Done, and a review never matches", () =>
  withBoard(
    { 'agent-a-retry-it.md': FOLLOW_RETRY, 'agent-a-document-it.md': DOCS_AFTER_SHIP },
    async ({ bin, worker }) => {
      // Ship it's spec is gone: each round is a card of its own, titled as its Orca task, and its review too (created last).
      const tasks: OrcaTaskRow[] = [
        { id: 'task_1', spec: SHIP_A, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' },
        { id: 'task_2', spec: SHIP_A_REWORKED, status: 'dispatched', task_title: 'Agent A: Ship it', created_at: '2026-11-09 09:00:00' },
        { id: 'task_3', spec: REVIEW_A, status: 'completed', task_title: 'Agent B: Review — Ship it', created_at: '2026-11-09 10:00:00' }
      ]
      boardSees(bin, tasks)
      const before = await loadBoard(worker)
      const round2 = before.items.find((item) => item.key === 'task:task_2')
      assert.deepEqual([round2?.persona, round2?.specFile, round2?.title], ['agent-a', null, 'Agent A: Ship it'], "the agent's name in the title names the card's agent")
      const follow = before.items.find((item) => item.key === 'spec:agent-a-retry-it') as BoardItem
      const docs = before.items.find((item) => item.key === 'spec:agent-a-document-it') as BoardItem
      const links = linkedCards(follow, before.items, before.renamed)
      assert.equal(links.followUpOf?.item?.key, 'task:task_2', 'the later round, not the first round or the review')
      assert.deepEqual(linkGroups(links).map((group) => group.label), ["Is a follow-up of · from Agent C's triage"])
      assert.deepEqual(linkedCards(round2 as BoardItem, before.items, before.renamed).followUps.map((link) => link.item.key), ['spec:agent-a-retry-it'], 'and back: the round lists its follow-up')
      assert.deepEqual([docs.state, docs.label], ['waiting', 'Waiting for: Agent A: Ship it'])
      assert.deepEqual(linkedCards(docs, before.items, before.renamed).missing, [], 'not "not on the board": a card matches')
      assert.ok(!before.problems.some((problem) => problem.key === docs.key), 'no card issue says it is not on the board')

      boardSees(bin, tasks.map((task) => (task.id === 'task_2' ? { ...task, status: 'completed' } : task)))
      const after = await loadBoard(worker)
      const waited = after.items.find((item) => item.key === 'spec:agent-a-document-it')
      assert.deepEqual(
        [after.items.find((item) => item.key === 'task:task_2')?.column, waited?.state, waited?.label],
        ['Done', 'not-started', 'Not started'],
        'it stops waiting, and its Start: manual keeps it from starting'
      )
    },
    { agents: [AGENT_A, AGENT_B, AGENT_C] }
  ))

const SHIP_C = `${HEAD_A}# Task: Ship it\n\n**Priority:** P1\n\nShip it.\n`
const TRIAGE_C = `${HEAD_C}# Task: Triage — Ship it\n\n**Priority:** P2\n**Triages:** tasks/agent-a-ship-it.md (round 1)\n\nTriage it.\n`
const FOLLOW_DROP = `${HEAD_A}# Task: Drop the cache\n\n**Priority:** P2\n**From:** Agent C (agent-c), through inbox/\n**Follow-up of:** Ship it\n\nDrop it.\n`
const FOLLOW_STARTED = `${HEAD_A}# Task: Log the retries\n\n**Priority:** P2\n**From:** Agent C (agent-c), through inbox/\n**Follow-up of:** Ship it\n\nLog them.\n`
const TRIAGE_C_BODY = [
  '- [ready-for-agent] Retry on timeout — the upload hangs — task: Retry it',
  '- [ready-for-agent] The cache is stale — nobody reads it — task: Drop the cache',
  '- [ready-for-agent] Retries leave no trace — task: Log the retries',
  '- [ready-for-human] Which base? — the spec names two',
  '- [needs-info] Is the log kept? — nobody said',
  '- [wontfix] Rewrite the parser — not worth it'
].join('\n')

test('Remove shows on a follow-up row that has not started; ticked "Not needed" records it in out-of-scope/ under a free name, and the History row reads "removed by you"', () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_C, 'agent-c-triage-ship-it.md': TRIAGE_C, 'agent-a-retry-it.md': FOLLOW_RETRY, 'agent-a-drop-the-cache.md': FOLLOW_DROP, 'agent-a-log-the-retries.md': FOLLOW_STARTED },
    async ({ dir, bin, fake, worker }) => {
      const tasks: OrcaTaskRow[] = [
        finish({ id: 'task_1', spec: SHIP_C, status: 'completed', task_title: 'Agent A: Ship it', created_at: '2026-11-09 08:00:00' }),
        finish({ id: 'task_t', spec: TRIAGE_C, status: 'completed', task_title: 'Agent C: Triage — Ship it', created_at: '2026-11-09 09:00:00' }, 'Triaged', TRIAGE_C_BODY),
        { id: 'task_l', spec: FOLLOW_STARTED, status: 'dispatched', task_title: 'Agent A: Log the retries', created_at: '2026-11-09 10:00:00' }
      ]
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      // An earlier removal recorded the same concept: that file stays as it is.
      mkdirSync(join(dir, 'out-of-scope'), { recursive: true })
      writeFileSync(join(dir, 'out-of-scope', 'drop-the-cache.md'), 'Kept.\n')
      const before = await loadBoard(worker)
      const parent = before.items.find((item) => item.key === 'spec:agent-a-ship-it') as BoardItem
      const rows = linkedCards(parent, before.items, before.renamed).followUps
      assert.deepEqual(
        rows.map((link) => [link.item.title, removableFollowUp(link.item)]),
        [['Drop the cache', true], ['Log the retries', false], ['Retry it', true]],
        'Remove on the rows not started, not on the started one'
      )
      const retryDetail = ((await worker.request('board.item', { key: 'spec:agent-a-retry-it' })) as { item: BoardItem }).item
      assert.deepEqual(retryDetail.followUpWhy, [{ item: 'Retry on timeout', reason: 'the upload hangs' }])
      const parentDetail = ((await worker.request('board.item', { key: parent.key })) as { item: BoardItem }).item
      assert.deepEqual(parentDetail.triageCounts, { questions: 2, wontfix: 1 })

      // The row's Remove opens the follow-up's own confirmation: its plan.
      const { plan } = (await worker.request('task.removePlan', { key: 'spec:agent-a-drop-the-cache' })) as { plan: RemovalPlan }
      assert.deepEqual([plan.title, plan.refused, plan.files], ['Drop the cache', null, ['tasks/agent-a-drop-the-cache.md']])
      const refused = await worker.request('task.remove', { key: 'spec:agent-a-drop-the-cache', replacedBy: 'spec:agent-a-retry-it', outOfScope: true }).then(
        () => null,
        (error: Error) => error.message
      )
      assert.match(refused ?? '', /not recorded in out-of-scope/, 'never with a replacement')
      const removed = (await worker.request('task.remove', { key: 'spec:agent-a-drop-the-cache', outOfScope: true })) as { message: string }
      assert.match(removed.message, /Recorded it as not needed in out-of-scope\/drop-the-cache-2\.md\./)
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-drop-the-cache.md')), 'the spec is gone')
      assert.equal(readFileSync(join(dir, 'out-of-scope', 'drop-the-cache.md'), 'utf8'), 'Kept.\n', 'the existing file is unchanged')
      assert.equal(
        readFileSync(join(dir, 'out-of-scope', 'drop-the-cache-2.md'), 'utf8'),
        "# Drop the cache\n\n**Decision:** Wontfix: the person removed this follow-up as not needed.\n\n**Why:**\n\n- The cache is stale — nobody reads it\n\n**Raised by:** Ship it (Agent C's triage)\n"
      )
      const record = JSON.parse(readFileSync(join(dir, 'state', 'removed-tasks.json'), 'utf8')) as { cards: Array<{ title: string; outOfScope?: string }> }
      assert.deepEqual(record.cards.map((card) => [card.title, card.outOfScope]), [['Drop the cache', 'out-of-scope/drop-the-cache-2.md']])

      // Unticked: nothing goes to out-of-scope/.
      await worker.request('task.remove', { key: 'spec:agent-a-retry-it' })
      assert.deepEqual(readdirSync(join(dir, 'out-of-scope')).sort(), ['drop-the-cache-2.md', 'drop-the-cache.md'])

      const after = ((await worker.request('board.item', { key: parent.key })) as { item: BoardItem }).item
      assert.deepEqual(after.removedFollowUps, [
        { title: 'Retry it', outOfScope: null },
        { title: 'Drop the cache', outOfScope: 'out-of-scope/drop-the-cache-2.md' }
      ])
      assert.equal(triageRowText('Drop the cache', after.removedFollowUps), 'Drop the cache · removed by you · recorded in out-of-scope/drop-the-cache-2.md')
      assert.equal(triageRowText('Retry it', after.removedFollowUps), 'Retry it · removed by you')
      assert.equal(triageRowText('Never written', after.removedFollowUps), 'Never written · not on the board')
    },
    { agents: [AGENT_A, AGENT_C], git: true }
  ))

test('a removal that fails after the out-of-scope file was written deletes that file again; with no out-of-scope choice none is written', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-team-'))
  return runWithCleanup(async () => {
    // A folder in the spec's place cannot be deleted as a file: the last step fails.
    mkdirSync(join(dir, 'tasks', 'agent-a-drop-it.md'), { recursive: true })
    const untouched = async (): Promise<never> => {
      throw new Error('a card with no Orca task and no branch calls neither Orca nor git')
    }
    const input = {
      repoRoot: dir,
      teamFolder: dir,
      card: { key: 'spec:agent-a-drop-it', title: 'Drop it', specFile: 'tasks/agent-a-drop-it.md' },
      taskIds: [],
      running: [],
      cancel: [],
      otherRun: [],
      branch: null,
      files: ['tasks/agent-a-drop-it.md'],
      fileTasks: {},
      keys: ['spec:agent-a-drop-it']
    }
    const failed = await removeCardSteps({ orca: untouched, git: untouched, stop: untouched, cancel: untouched }, { ...input, outOfScope: { title: 'Drop it', why: [], parent: 'Ship it', lead: 'the lead' } })
    assert.equal(failed.ok, false)
    assert.deepEqual(readdirSync(join(dir, 'out-of-scope')), [], 'the card stays, so its out-of-scope record goes')
    assert.ok(!/out-of-scope\/drop-it\.md/.test(failed.message), 'the message does not claim the record')
    removeTempFolder(join(dir, 'tasks'))
    mkdirSync(join(dir, 'tasks'), { recursive: true })
    writeFileSync(join(dir, 'tasks', 'agent-a-drop-it.md'), 'Drop it.\n')
    const done = await removeCardSteps({ orca: untouched, git: untouched, stop: untouched, cancel: untouched }, input)
    assert.equal(done.ok, true)
    assert.deepEqual(readdirSync(join(dir, 'out-of-scope')), [], 'unticked: nothing in out-of-scope/')
  }, () => removeTempFolder(dir))
})

// The lead's questions: Agent C's triage of Ship it asks the person, and the person's answers go back to Agent C.
type Ctx = { dir: string; bin: string; fake: FakeOrca; worker: MountedWorker }
const QUESTIONS_TEAM = { agents: [AGENT_A, AGENT_B, AGENT_C], board: { picker: 'me' as const, lead: 'agent-c', reviews: 'ask' as const, reviewRounds: 1 }, runs: [ROUND_1_RUN] }
const OTHER_SPEC = '# Agent A\nYou build.\n\n---\n\n# Task: Other\n\n**Priority:** P3\n\nOther.\n'
const ASKS = [
  '- [ready-for-agent] Retry on timeout (item 1) — enhancement — task: Retry the upload on a timeout',
  '- [ready-for-agent] Retry once more (item 1) — task: retry the upload on a timeout',
  '- [ready-for-human] Retry policy (item 2) — Retry a 5xx three times or never? — recommends: three times, with backoff',
  '- [needs-info] Quota (item 2) — What is the provider quota per minute?'
]
const THIRD_ASK = '- [ready-for-human] Logs (item 2) — Keep the upload logs a week or a month?'
const eventLines = (dir: string): Array<Record<string, any>> => {
  const file = join(dir, 'state', 'events.ndjson')
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
}
const questionLines = (dir: string) => eventLines(dir).filter((line) => line.type === 'needs-you' && line.reason === 'question')
const storedQuestions = (dir: string): QuestionRecord[] => JSON.parse(readFileSync(join(dir, 'state', 'questions.json'), 'utf8')).questions
const answerStarts = (fake: FakeOrca) => fake.starts.filter((args) => /-answer-/.test(specArg(args)))
const orcaNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ')

/** Ship it's round is approved, and Agent C's triage, reported now, asks `asks` questions; the board read it. */
async function triageAsked(ctx: Ctx, lines = ASKS): Promise<void> {
  const { dir, bin, fake, worker } = ctx
  await approvedRound(ctx, TWO_FOLLOW_UPS)
  await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
  await startRecorded(dir, fake.tasks[2].id)
  Object.assign(finish(fake.tasks[2], 'Triaged: 1 task, questions', lines.join('\n')), { completed_at: orcaNow() })
  boardSees(bin, fake.tasks)
  const asked = lines.filter((line) => /\[(ready-for-human|needs-info)\]/.test(line)).length
  await refreshUntil(worker, () => questionLines(dir).length === asked || undefined)
  await waitForBoardWork()
}

/** Sends an answer request as `orchestra-board answer` writes it, and waits for the board's outcome. */
async function sendAnswer(ctx: Ctx, name: string, fields: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  writeRequest(ctx.dir, name, { action: 'answer', task: 'Ship it', ...fields })
  return requestOutcome(ctx.worker, ctx.dir, name)
}

/** The lead's runs on answers in the stand-in's tasks: their specs carry the `**Answers:**` line. */
const answerTasks = (fake: FakeOrca) => fake.tasks.filter((task) => /\n\*\*Answers:\*\* /.test(String(task.spec ?? '')))

/**
 * The lead's `count`th run on an answer started, and the board reads it. The stand-in counts a start before it adds its
 * task, so the task is the `count`th answer task, never the newest task at that moment.
 */
async function answerRun(ctx: Ctx, count: number): Promise<OrcaTaskRow> {
  const { dir, bin, fake, worker } = ctx
  await refreshUntil(worker, () => (answerStarts(fake).length === count && answerTasks(fake).length === count) || undefined)
  const task = answerTasks(fake)[count - 1]
  await startRecorded(dir, task.id)
  boardSees(bin, fake.tasks)
  return task
}

/** Ship it's first question answered, and the lead's run on it started and recorded. */
async function answerRunStarted(ctx: Ctx): Promise<OrcaTaskRow> {
  assert.equal((await sendAnswer(ctx, 'answer.json', { question: 1, answer: 'Three times.' })).ok, true)
  const run = await answerRun(ctx, 1)
  await waitFor(() => storedQuestions(ctx.dir).find((question) => question.run?.taskId === run.id))
  return run
}

/** The lead reports on an answer with `line`, and the board writes what it did. */
async function leadActs(ctx: Ctx, task: OrcaTaskRow, line: string, acted: number): Promise<Record<string, any>> {
  Object.assign(finish(task, 'Answer', `Done.\n\n${line}`), { completed_at: orcaNow() })
  boardSees(ctx.bin, ctx.fake.tasks)
  const entry = await refreshUntil(ctx.worker, () => eventLines(ctx.dir).filter((line) => line.type === 'acted')[acted - 1])
  await waitForRecordedAnswer(ctx.dir, task.id)
  return entry
}

/** The event log can show an outcome before questions.json records it. */
function waitForRecordedAnswer(dir: string, taskId: string): Promise<QuestionRecord> {
  return waitFor(
    () => storedQuestions(dir).find((question) => question.run?.taskId === taskId && question.acted),
    WAIT_MS,
    'the saved answer outcome'
  )
}

const questionHistory = async (worker: Ctx['worker']) => {
  const detail = ((await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }).item
  return historySteps(detail, [AGENT_A, AGENT_B, AGENT_C].map((agent) => ({ ...agent, team: null, model: null, effort: null, color: '', note: '' })))
}

test("a triage's question asked while the log could not be written is on record and on its card, and the next read writes its one needs-you line", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      await approvedRound(ctx, TWO_FOLLOW_UPS)
      await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
      await startRecorded(dir, fake.tasks[2].id)
      // The log cannot be written from now on: its file's name is a folder.
      rmSync(join(dir, 'state', 'events.ndjson'), { force: true })
      mkdirSync(join(dir, 'state', 'events.ndjson'), { recursive: true })
      Object.assign(finish(fake.tasks[2], 'Triaged: 1 task, questions', ASKS.join('\n')), { completed_at: orcaNow() })
      boardSees(bin, fake.tasks)
      const policy = () => storedQuestions(dir).find((question) => question.text === 'Retry a 5xx three times or never?')
      await refreshUntil(worker, () => policy() || undefined, 'the question on record')
      assert.equal(policy()?.status, 'open', 'the question is on record')
      assert.equal((await taskACard(worker))?.openQuestions, 2, 'and shown on its card')
      // The log can be written again: the next read sends the kept lines, each once.
      rmSync(join(dir, 'state', 'events.ndjson'), { recursive: true })
      const asked = () => questionLines(dir)
      await refreshUntil(worker, () => (asked().length === 2 ? true : undefined), 'the two needs-you lines')
      assert.deepEqual(asked().map((line) => line.question), [1, 2], 'one line per question, in order')
      await settle(worker)
      assert.equal(asked().length, 2, 'and not again')
    },
    QUESTIONS_TEAM
  ))

test('an answer given while the log could not be written is recorded, and its answered line is in the log once', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, worker } = ctx
      await triageAsked(ctx)
      rmSync(join(dir, 'state', 'events.ndjson'), { force: true })
      mkdirSync(join(dir, 'state', 'events.ndjson'), { recursive: true })
      const outcome = await sendAnswer(ctx, 'answer.json', { question: 1, answer: 'Three times, with backoff.' })
      assert.equal(outcome.ok, true)
      const stored = storedQuestions(dir).find((question) => question.n === 1)
      assert.equal(stored?.status, 'answered', 'the answer is on record')
      assert.equal(stored?.answer?.text, 'Three times, with backoff.')
      rmSync(join(dir, 'state', 'events.ndjson'), { recursive: true })
      await settle(worker)
      const answered = eventLines(dir).filter((line) => line.type === 'answered')
      assert.deepEqual(answered.map((line) => [line.question, line.text]), [[1, 'you answered question 1: Three times, with backoff.']])
      await settle(worker)
      assert.equal(eventLines(dir).filter((line) => line.type === 'answered').length, 1, 'and not again')
    },
    QUESTIONS_TEAM
  ))

test("an answer run's marks reach the question and its card once, until the lead reports", () =>
  withPauseClock('2026-11-11T10:00:00Z', (clock) =>
    withBoard(
      { 'agent-a-ship-it.md': TASK_A },
      async (ctx) => {
        const { dir, bin, fake, worker } = ctx
        await triageAsked(ctx)
        assert.equal((await sendAnswer(ctx, 'answer.json', { question: 1, answer: 'Three times.' })).ok, true)
        const run = await answerRun(ctx, 1)
        const dispatchId = `ctx_${run.id}`
        const payload = { taskId: run.id, dispatchId }
        fake.shows[dispatchId] = { runId: 'run_board', taskId: run.id, liveness: 'live', state: 'ready', activity: 'idle' }
        await refreshUntil(worker, () => watchCards(dir)?.tasks.find((row) => row.kind === 'answer' && row.card === TASK_A_KEY && row.open), 'the open answer run')
        const marks = () => logLines(dir).filter((line) => line.role === 'answer')
        const history = async () => (await questionHistory(worker)).find((step) => step.title === 'Question 1 for you')?.aside
        const prefix = `${AGENT_C.name}'s run on your answer to question 1: `
        const check = async (count: number, type: LogLine['type'], reason: string, message: string | RegExp) => {
          const mark = await refreshUntil(worker, () => marks()[count - 1], `answer-run mark ${count} (${type}, ${reason})`)
          assert.deepEqual([mark.card, mark.title, mark.agents.lead, mark.question, mark.type, mark.reason], [TASK_A_KEY, 'Ship it', AGENT_C.id, 1, type, reason])
          assert.ok(mark.text.startsWith(prefix))
          const status = mark.text.slice(prefix.length)
          if (typeof message === 'string') assert.equal(status, message)
          else assert.match(status, message)
          const expected = `answered · ${AGENT_C.name} acts on it · ${status}`
          await waitFor(async () => (await history()) === expected, WAIT_MS, 'the marked question in History')
          const cli = await runBoardCli(worker, dir, ['questions'])
          assert.equal(cli.exitCode, 0, cli.diagnostics)
          assert.ok(cli.printed.includes('# Answer runs that are paused or need you'), cli.diagnostics)
          assert.ok(cli.printed.includes(`Status: ${expected}`), cli.diagnostics)
        }

        const limit = limitHit(LIMIT_BODY)
        sendMail(bin, { ...limit, payload: { ...limit.payload, ...payload } })
        await check(1, 'paused', 'limit', 'paused: usage limit, continues after 6:40pm (Asia/Jakarta)')

        clock.set('2026-11-11T10:00:01Z')
        sendMail(bin, { ...idleTurn, payload: { ...idleTurn.payload, ...payload } })
        await check(2, 'paused', 'idle', 'paused: ended its turn without reporting')
        await settle(worker, 2)
        assert.equal(marks().length, 2)

        clock.set('2026-11-11T10:15:01Z')
        await check(3, 'needs-you', 'escalation', /needs you: .*no activity for 15 minutes/)

        clock.set('2026-11-11T10:16:00Z')
        sendMail(bin, { type: 'escalation', subject: 'Confirm the retry budget', payload })
        await check(4, 'needs-you', 'escalation', 'needs you: Confirm the retry budget')
        await leadActs(ctx, run, '- [none] Retry policy — already covered', 1)
        assert.equal(storedQuestions(dir)[0].run?.attention, undefined)
        assert.match(await history() ?? '', /^acted on · .*already covered$/)
        const cli = await runBoardCli(worker, dir, ['questions', '--all'])
        assert.equal(cli.exitCode, 0, cli.diagnostics)
        assert.match(cli.printed, /Status: acted on · .*already covered/)
        assert.equal(marks().length, 4)
      },
      QUESTIONS_TEAM
    )
  ))

/** A spec's verdict line, as a person's verdict outside the board writes it: the card is Done. */
function decide(dir: string, file: string, verdict: 'Merged' | 'Closed'): void {
  const path = join(dir, 'tasks', file)
  const text = readFileSync(path, 'utf8')
  writeFileSync(path, `${text}${/\n## Review\n/.test(text) ? '' : '\n## Review\n'}${verdict} — 2026-11-18 10:00 UTC (user).\n`)
}

nodeTest("a triage's two questions are two needs-you lines; an answer is recorded and acted on once by the lead, read-only, in the team's checkout, and its task waits for Start", (t) =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      await triageAsked(ctx)
      assert.deepEqual(
        questionLines(dir).map((line) => [line.card, line.question, line.of, line.ask, line.recommends, line.outcome, line.text]),
        [
          [TASK_A_KEY, 1, 2, 'Retry a 5xx three times or never?', 'three times, with backoff', 'ready-for-human', 'Agent C asks (1 of 2): Retry a 5xx three times or never?'],
          [TASK_A_KEY, 2, 2, 'What is the provider quota per minute?', null, 'needs-info', 'Agent C asks (2 of 2): What is the provider quota per minute?']
        ]
      )
      const triaged = eventLines(dir).filter((line) => line.type === 'triaged')
      assert.equal(triaged.length, 1)
      assert.deepEqual(triaged[0].tasks, ['Retry the upload on a timeout'], 'each task once')
      assert.deepEqual(triaged[0].questions.map((question: { text: string }) => question.text), ['Retry a 5xx three times or never?', 'What is the provider quota per minute?'])
      assert.equal((await taskACard(worker))?.openQuestions, 2, "the card's badge")
      assert.match(readFileSync(join(dir, 'state', 'questions.md'), 'utf8'), /\n## Ship it · question 1 of 2\n\nCard: Ship it \(tasks\/agent-a-ship-it\.md\)\nStatus: open\n/)

      const answer = 'Three times, with backoff; never on a 4xx.'
      assert.deepEqual(await sendAnswer(ctx, 'a1.json', { question: 1, answer }), { ok: true, message: 'Your answer to question 1 of "Ship it" is recorded. Agent C acts on it in a read-only run.' })
      assert.deepEqual(eventLines(dir).filter((line) => line.type === 'answered').map((line) => [line.question, line.text, line.relayedBy]), [[1, `you answered question 1: ${answer}`, null]])
      const run = await answerRun(ctx, 1)
      const start = answerStarts(fake)[0]
      assert.equal(specArg(start), 'agent-c-answer-ship-it-q1.md')
      assert.equal(flagOf(start, '--worktree'), `path:${dirname(dir).replace(/\\/g, '/')}`, "the task's worktree is gone: the team's checkout, never a new worktree")
      const spec = readFileSync(join(dir, 'tasks', 'agent-c-answer-ship-it-q1.md'), 'utf8')
      assert.match(spec, /^# Agent C\n/)
      assert.match(spec, /\n\*\*Answers:\*\* tasks\/agent-a-ship-it\.md \(question 1\)\n/)
      assert.match(spec, /\n- Question 1: Retry a 5xx three times or never\?\n/)
      assert.match(spec, /\n- Your recommendation: three times, with backoff\n/)
      assert.ok(spec.includes(`\n> ${answer}\n`), "the person's answer")
      assert.match(spec, /\n {9}\*\*Start:\*\* manual\n {9}\*\*Follow-up of:\*\* Ship it\n/)
      assert.ok(!/^\*\*(Follow-up of|Start|Triages|Reviews):\*\*/m.test(spec))
      // The record names the run's task once the launch returned it.
      const stored = await refreshUntil(worker, () => (storedQuestions(dir)[0].run?.taskId ? storedQuestions(dir)[0] : undefined))
      assert.deepEqual([stored.status, stored.answer?.text, stored.answer?.relayedBy, stored.run?.taskId], ['answered', answer, null, run.id])
      let steps = await questionHistory(worker)
      assert.ok(steps.some((step) => step.title === 'Question 1 for you' && step.aside === 'answered · Agent C acts on it' && step.detail.includes(`answered by you at `) && !step.command))
      assert.ok(steps.some((step) => step.title === 'Question 2 for you' && step.aside === 'open' && step.command === 'orchestra-board answer "Ship it" 2 "<answer>"'))
      await settle(worker, 2)
      assert.equal(answerStarts(fake).length, 1, 'one run per answer')

      // Agent C writes the task to inbox/ and reports it.
      mkdirSync(join(dir, 'inbox'), { recursive: true })
      const old = new Date(Date.now() - 60_000)
      writeFileSync(join(dir, 'inbox', 'retry-5xx.md'), '# Task: Retry a 5xx three times\n\n**Priority:** P2\n**From:** agent-c\n**Start:** manual\n**Follow-up of:** Ship it\n\nRetry a 5xx three times, with backoff.\n')
      utimesSync(join(dir, 'inbox', 'retry-5xx.md'), old, old)
      const answerRow = () => watchCards(dir)?.tasks.find((row) => row.kind === 'answer' && row.card === TASK_A_KEY)
      await waitFor(() => answerRow()?.open || undefined, WAIT_MS, 'cards.json to show the open answer run')
      const release = deferred()
      let held = false
      const write = EventLog.prototype.write
      t.mock.method(EventLog.prototype, 'write', async function (this: EventLog, ...args: Parameters<typeof write>) {
        if (args[1].some((line) => line.type === 'acted')) {
          held = true
          await release.promise
        }
        return write.apply(this, args)
      })
      const actedLine = () => logLines(dir).find((line) => line.type === 'acted')
      try {
        Object.assign(finish(run, 'Answer', 'Done.\n\n- [ready-for-agent] Retry policy — retry a 5xx three times — task: Retry a 5xx three times'), { completed_at: orcaNow() })
        boardSees(ctx.bin, fake.tasks)
        await worker.request('board.load', { force: true })
        await waitFor(() => held || undefined, WAIT_MS, 'the answer outcome to reach the log')
        // Passes run one at a time: while the acted write is held, the pass that closes the
        // run cannot write cards.json, so its closed snapshot comes after the line.
        assert.equal(answerRow()?.open, true)
        assert.equal(actedLine(), undefined)
      } finally {
        release.resolve()
      }
      const acted = await waitFor(actedLine, WAIT_MS, 'the answer outcome in the log')
      await waitFor(() => answerRow()?.open === false || undefined, WAIT_MS, 'cards.json to show the closed answer run')
      assert.deepEqual([acted.question, acted.outcome, acted.task, acted.text], [1, 'ready-for-agent', 'Retry a 5xx three times', 'Agent C wrote a task from your answer: Retry a 5xx three times'])
      const followUp = await refreshUntil(worker, async () => ((await worker.request('board.load', { force: true })) as BoardResult & { ok: true }).snapshot.items.find((item) => item.title === 'Retry a 5xx three times'))
      assert.deepEqual([followUp.column, followUp.startManual, followUp.followUpOf], ['Backlog', true, 'Ship it'])
      assert.equal(storedQuestions(dir)[0].status, 'acted')
      assert.equal((await taskACard(worker))?.openQuestions, 1)
      steps = await questionHistory(worker)
      assert.ok(steps.some((step) => step.title === 'Question 1 for you' && step.aside === 'acted on · Agent C wrote a task from your answer: Retry a 5xx three times'))
      assert.equal(fake.starts.filter((args) => specArg(args).includes('retry-a-5xx')).length, 0, 'the task waits for Start')
    },
    QUESTIONS_TEAM
  ))

test('answer refusals give a reason; dismissals skip the lead, and a merged card keeps its question and answer-run events', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, 'agent-a-other.md': OTHER_SPEC },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      await triageAsked(ctx)
      const refusals: Array<[Record<string, unknown>, string]> = [
        [{ task: 'Ship the moon', question: 1, answer: 'yes' }, 'No card on the board is titled "Ship the moon" or has that spec file. `orchestra-board tasks` lists the cards.'],
        [{ task: 'Other', question: 1, answer: 'yes' }, '"Other" has no question from the lead.'],
        [{ question: 3, answer: 'yes' }, '"Ship it" has no question 3: "Ship it" has 2 questions.'],
        [{ question: 1, answer: '   ' }, 'The answer is empty: give the answer, or close the question with --dismiss.'],
        [{ question: 2, done: true }, 'Question 2 of "Ship it" is not an action for you: answer it, or close it with --dismiss.']
      ]
      for (const [index, [fields, message]] of refusals.entries()) assert.deepEqual(await sendAnswer(ctx, `refused-${index}.json`, fields), { ok: false, message })
      assert.deepEqual(await sendAnswer(ctx, 'dismiss.json', { question: 2, dismiss: true }), { ok: true, message: 'Dismissed question 2 of "Ship it": it is closed, and no lead acts on it.' })
      const again = await sendAnswer(ctx, 'dismiss-again.json', { question: 2, answer: 'fine' })
      assert.equal(again.ok, false)
      assert.match(again.message, /^Question 2 of "Ship it" is already dismissed by you at \d{4}-\d\d-\d\d \d\d:\d\d\.$/)
      await settle(worker, 2)
      assert.equal(answerStarts(fake).length, 0, 'a dismiss needs no lead')
      assert.deepEqual(eventLines(dir).filter((line) => line.type === 'answered').map((line) => line.text), ['you dismissed question 2'])
      assert.equal(storedQuestions(dir)[1].status, 'dismissed')

      // Merged: the card is Done, and its open question stays, on the card and in questions.md.
      decide(dir, 'agent-a-ship-it.md', 'Merged')
      const card = await waitForTaskA(worker, (item) => item.column === 'Done')
      assert.equal(card.openQuestions, 1, 'the badge in Done too')
      await settle(worker, 1)
      const md = readFileSync(join(dir, 'state', 'questions.md'), 'utf8')
      const [open, closed] = md.split('# Answered and closed')
      assert.ok(open.includes('## Ship it · question 1 of 2') && !open.includes('question 2 of 2'))
      assert.ok(closed.includes('## Ship it · question 2 of 2') && closed.includes('Status: dismissed by you'))
      const answered = await sendAnswer(ctx, 'after-merge.json', { question: 1, answer: 'Never.' })
      assert.equal(answered.ok, true)
      const run = await answerRun(ctx, 1)
      await refreshUntil(worker, () => watchCards(dir)?.tasks.find((row) => row.kind === 'answer' && row.card === TASK_A_KEY && row.open), 'the open answer run on the merged card')
      const limit = limitHit(LIMIT_BODY)
      sendMail(bin, { ...limit, payload: { ...limit.payload, taskId: run.id, dispatchId: `ctx_${run.id}` } })
      const pause = await refreshUntil(worker, () => logLines(dir).find((line) => line.role === 'answer' && line.type === 'paused'), 'the answer-run pause on the merged card')
      assert.deepEqual([pause.card, pause.title, pause.question, pause.agents.lead, pause.reason], [TASK_A_KEY, 'Ship it', 1, AGENT_C.id, 'limit'])
    },
    QUESTIONS_TEAM
  ))

test("a lead's answer run that hits a usage limit with no reset time is told once with the question's dismiss command, not the card's Continue", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker, host } = ctx
      await triageAsked(ctx)
      const run = await answerRunStarted(ctx)
      await refreshUntil(worker, () => watchCards(dir)?.tasks.find((row) => row.kind === 'answer' && row.card === TASK_A_KEY && row.open), 'the open answer run')
      const hit = limitHit('Error: The agent hit its usage limit. Try again later.')
      const limit = { ...hit, payload: { ...hit.payload, taskId: run.id, dispatchId: `ctx_${run.id}` } }
      sendMail(bin, limit)
      const said = await waitFor(() => notices(worker).find((message) => message.includes('run on your answer to question 1')), WAIT_MS, 'the answer-run usage-limit notice')
      const expected = 'Ship it: Agent C\'s run on your answer to question 1 hit a usage limit, and the message names no reset time. The board does not continue it: it waits until Agent C works again or reports. To close the question instead: orchestra-board answer "Ship it" 1 --dismiss'
      assert.equal(said, expected)
      assert.ok(!said.includes('Continue') && !said.includes('details'), 'no card control is named')
      const desktop = await waitFor(() => shown(host).find((entry) => entry.title === 'Paused: usage limit'), WAIT_MS, 'the usage-limit desktop notification')
      assert.equal(desktop.body, expected)
      // A second copy of the same limit tells nothing again.
      sendMail(bin, limit)
      await settle(worker)
      const told = notices(worker).filter((message) => message.includes('run on your answer to question 1 hit a usage limit'))
      assert.deepEqual(told, [expected], 'said once')
      assert.equal(shown(host).filter((entry) => entry.title === 'Paused: usage limit').length, 1)
    },
    QUESTIONS_TEAM
  ))

test("a lead's answer run whose terminal is gone while Orca cannot say it exited is told once with the question's dismiss command, and nothing is stopped", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker, host } = ctx
      await triageAsked(ctx)
      const run = await answerRunStarted(ctx)
      const dispatchId = `ctx_${run.id}`
      fake.shows[dispatchId] = { runId: 'run_board', taskId: run.id, terminal: 'term_gone', liveness: 'unverifiable', state: 'ready' }
      fake.terminalErrors = { term_gone: 'terminal_handle_stale' }
      await refreshUntil(worker, () => watchCards(dir)?.tasks.find((row) => row.kind === 'answer' && row.card === TASK_A_KEY && row.open), 'the open answer run')
      const said = await waitFor(() => notices(worker).find((message) => message.includes('run on your answer to question 1')), WAIT_MS, 'the answer-run "not answering" notice')
      const expected = 'Ship it: Agent C\'s run on your answer to question 1 stopped answering: its terminal is gone, and Orca cannot say whether it exited. The board stops nothing: the mark goes when Agent C answers again or reports. To close the question instead: orchestra-board answer "Ship it" 1 --dismiss'
      assert.equal(said, expected)
      assert.ok(!said.includes('Stop and retry') && !said.includes('details'), 'no card control is named')
      const desktop = await waitFor(() => shown(host).find((entry) => entry.title === 'Worker not answering'), WAIT_MS, 'the "not answering" desktop notification')
      assert.equal(desktop.body, expected)
      assert.deepEqual(fake.stops, [], 'nothing is stopped')
      await sleep(700)
      assert.deepEqual(notices(worker).filter((message) => message.includes('run on your answer to question 1 stopped answering')), [expected], 'said once')
      assert.equal(shown(host).filter((entry) => entry.title === 'Worker not answering').length, 1)
    },
    { ...QUESTIONS_TEAM, timing: { deadCheckMs: 200 } }
  ))

test("a lead's answer run that exits without a report is told once with the command that answers again, and the question takes that answer after its next read", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker, host } = ctx
      await triageAsked(ctx)
      const run = await answerRunStarted(ctx)
      const dispatchId = `ctx_${run.id}`
      fake.shows[dispatchId] = { runId: 'run_board', taskId: run.id, terminal: 'term_gone', liveness: 'exited', state: 'ready' }
      fake.terminalErrors = { term_gone: 'terminal_handle_stale' }
      await refreshUntil(worker, () => watchCards(dir)?.tasks.find((row) => row.kind === 'answer' && row.card === TASK_A_KEY && row.open), 'the open answer run')
      const said = await waitFor(() => notices(worker).find((message) => message.includes('run on your answer to question 1')), WAIT_MS, 'the answer-run "stopped" notice')
      const expected = 'Ship it: Agent C\'s run on your answer to question 1 exited without a report, so the board stopped it. To start it once more, answer again: orchestra-board answer "Ship it" 1 "<answer>"'
      assert.equal(said, expected)
      assert.ok(!said.includes('Retry') && !said.includes('details'), 'no card control is named')
      const desktop = await waitFor(() => shown(host).find((entry) => entry.title === 'Worker stopped'), WAIT_MS, 'the "stopped" desktop notification')
      assert.equal(desktop.body, expected)
      assert.deepEqual(fake.stops, [dispatchId])
      await sleep(700)
      assert.deepEqual(notices(worker).filter((message) => message.includes('run on your answer to question 1 exited without a report')), [expected], 'said once')
      assert.equal(shown(host).filter((entry) => entry.title === 'Worker stopped').length, 1)

      // The board's next read sees the stopped run and records that it did not act, so the question takes another answer.
      boardSees(bin, fake.tasks)
      boardSeesWorkers(bin, [{ dispatchId, taskId: run.id, state: 'stopped', liveness: 'exited' }])
      const settled = await refreshUntil(worker, () => storedQuestions(dir).find((question) => question.run?.taskId === run.id && question.acted?.outcome === 'not-acted'), 'the stopped run on record')
      assert.match(settled.acted?.text ?? '', /Answer again to start it once more\.$/)
      const again = await sendAnswer(ctx, 'again.json', { question: 1, answer: 'Three times, with backoff.' })
      assert.deepEqual(again, { ok: true, message: 'Your answer to question 1 of "Ship it" is recorded. Agent C acts on it in a read-only run.' })
      assert.equal(storedQuestions(dir).find((question) => question.n === 1)?.answer?.text, 'Three times, with backoff.')
    },
    { ...QUESTIONS_TEAM, timing: { deadCheckMs: 200 } }
  ))

const ANSWER_START_ERROR = 'Orca could not open a terminal.'
const ANSWER_START_NOTICE = `The lead's run on your answer to question 1 of "Ship it" did not start: ${ANSWER_START_ERROR}`

/** An inbox import follows startAnswers in the same pass. Let the watcher trigger it without a forced refresh. */
async function observeAnswerPass({ dir, worker }: Ctx, n: number): Promise<void> {
  const title = `Manual task ${n}`
  const spec = join(dir, 'inbox', `manual-${n}.md`)
  writeFileSync(spec, `# Task: ${title}\n\n**Priority:** P2\n**Start:** manual\n\nWait for Start.\n`)
  const old = new Date(0)
  utimesSync(spec, old, old)
  await waitFor(() => notices(worker).some((message) => message === `New tasks from inbox/. Waiting for your Start: "${title}".`) || undefined)
}

test('a refused answer start waits through ordinary board passes and retries on refresh without repeating the notice', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      await triageAsked(ctx)
      // Let any pending forced refresh run before serving the answer.
      await observeAnswerPass(ctx, 4)
      await observeAnswerPass(ctx, 5)
      fake.failStart = ANSWER_START_ERROR
      writeRequest(dir, 'answer.json', { action: 'answer', task: 'Ship it', question: 1, answer: 'Three times.' })
      const failures = () => notices(worker).filter((message) => message.includes('did not start') && message.includes('on your answer'))
      await waitFor(() => failures()[0])
      assert.equal(answerStarts(fake).length, 1)
      assert.deepEqual(failures(), [ANSWER_START_NOTICE])

      // Mark the pass that refused the start (or a later one), then observe two more passes.
      await observeAnswerPass(ctx, 1)
      writeRequest(dir, 'later.json', { action: 'answer', task: 'Ship it', question: 2, answer: 'Check the quota.' })
      await waitFor(() => storedQuestions(dir)[1].answer)
      await observeAnswerPass(ctx, 2)
      await observeAnswerPass(ctx, 3)
      assert.equal(answerStarts(fake).length, 1, 'the oldest answer still waits and holds the next answer back')
      const readQuestion = async () => {
        const { item } = (await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }
        return item.questions?.[0]
      }
      const waiting = await readQuestion()
      assert.equal(waiting?.status, 'answered')
      assert.equal(waiting?.answer?.text, 'Three times.')
      assert.equal(waiting?.run, null)

      await worker.request('board.load', { force: true })
      await waitFor(() => worker.logs.includes(ANSWER_START_ERROR) || undefined)
      assert.equal(answerStarts(fake).length, 2)
      assert.deepEqual(failures(), [ANSWER_START_NOTICE])

      fake.failStart = undefined
      await worker.request('board.load', { force: true })
      await waitFor(() => storedQuestions(dir)[0].run?.taskId)
      assert.equal(answerStarts(fake).length, 3)
      assert.equal(answerTasks(fake).length, 1)
      const running = await readQuestion()
      assert.equal(running?.run?.taskId, answerTasks(fake)[0].id)
      assert.ok(running && answerRunning(running))
    },
    { ...QUESTIONS_TEAM, inbox: {} }
  ))

test('a refused answer dismissed while waiting is not launched on refresh', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      await triageAsked(ctx)
      await observeAnswerPass(ctx, 3)
      await observeAnswerPass(ctx, 4)
      fake.failStart = ANSWER_START_ERROR
      writeRequest(dir, 'answer.json', { action: 'answer', task: 'Ship it', question: 1, answer: 'Three times.' })
      await waitFor(() => notices(worker).includes(ANSWER_START_NOTICE) || undefined)
      assert.equal(answerStarts(fake).length, 1)

      writeRequest(dir, 'dismiss.json', { action: 'answer', task: 'Ship it', question: 1, dismiss: true })
      await waitFor(() => notices(worker).some((message) => message.startsWith('orchestra-board answer "Ship it" 1 --dismiss: Dismissed')) || undefined)
      fake.failStart = undefined
      await worker.request('board.load', { force: true })
      // The first import may be in a pass already in progress when the refresh was requested.
      await observeAnswerPass(ctx, 1)
      await observeAnswerPass(ctx, 2)
      assert.equal(answerStarts(fake).length, 1)
      assert.equal(storedQuestions(dir)[0].status, 'dismissed')
      assert.equal(storedQuestions(dir)[0].run, null)
    },
    { ...QUESTIONS_TEAM, inbox: {} }
  ))

async function refuseAnswerStart(ctx: Ctx): Promise<void> {
  const { dir, fake, worker } = ctx
  await triageAsked(ctx)
  await observeAnswerPass(ctx, 1)
  await observeAnswerPass(ctx, 2)
  fake.failStart = ANSWER_START_ERROR
  writeRequest(dir, 'answer.json', { action: 'answer', task: 'Ship it', question: 1, answer: 'Three times.' })
  await waitFor(() => notices(worker).includes(ANSWER_START_NOTICE) || undefined)
  assert.deepEqual(answerStarts(fake).map(specArg), ['agent-c-answer-ship-it-q1.md'])
}

test('a refused answer waits for an inactive lead and starts as soon as the lead is reactivated in Settings', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      await refuseAnswerStart(ctx)
      const team = (await worker.request('team.load')) as TeamState
      const lead = team.config.agents.find((agent) => agent.id === team.config.board.lead)
      assert.ok(lead)
      const saveLead = (active: boolean) => worker.request('team.saveAgent', { agent: { ...lead, active }, prompt: `# ${lead.name}`, create: false })

      await saveLead(false)
      await waitFor(() => storedQuestions(dir)[0].status === 'waits-for-lead' || undefined)
      assert.ok((await questionHistory(worker)).some((step) => step.title === 'Question 1 for you' && step.aside === 'answered · waits for the lead'))
      assert.equal(answerStarts(fake).length, 1)

      fake.failStart = undefined
      await saveLead(true)
      const taskId = await waitFor(() => storedQuestions(dir)[0].run?.taskId)
      assert.equal(answerStarts(fake).length, 2)
      assert.deepEqual(answerTasks(fake).map((task) => task.id), [taskId])
      const { item } = (await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }
      const question = item.questions?.[0]
      assert.equal(question?.run?.lead, lead.id)
      assert.equal(question?.run?.taskId, taskId)
      assert.ok(question && answerRunning(question))
    },
    { ...QUESTIONS_TEAM, inbox: {} }
  ))

nodeTest("the lead's run on an answer whose card is removed while it waits for the lock only logs that the card is gone", (t) =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      await triageAsked(ctx)
      const { locked, release, queued } = holdRemoval(t, TASK_A_KEY, 'answer')
      const removingCard = worker.request('task.remove', { key: TASK_A_KEY })
      let answered = false
      try {
        await locked.wait()
        // The answer is due now: the pass reads the card as it is and queues the lead's run behind the removal.
        answered = (await sendAnswer(ctx, 'answer.json', { question: 1, answer: 'Three times.' })).ok
        await queued.wait()
      } finally {
        release.open()
        await removingCard
      }
      assert.equal(answered, true)
      await waitForBoardWork()
      assert.ok(worker.logs.includes(`The card ${TASK_A_KEY} is no longer on the board.`))
      // The person who just removed the card gets no warning notice about the answer's run.
      assert.deepEqual(warningNotices(worker).filter((message) => message.includes('on your answer')), [])
      assert.deepEqual(shownBodies(host).filter((body) => body.includes('on your answer')), [])
      assert.deepEqual(answerStarts(fake), [])
    },
    { ...QUESTIONS_TEAM, inbox: {}, git: true }
  ))

test('choosing another lead retries a refused answer once and keeps the existing refusal notice', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { fake, worker } = ctx
      await refuseAnswerStart(ctx)
      const team = (await worker.request('team.load')) as TeamState
      await worker.request('team.saveBoard', { board: { ...team.config.board, lead: AGENT_B.id } })
      await waitFor(() => worker.logs.includes(ANSWER_START_ERROR) || undefined)
      assert.deepEqual(answerStarts(fake).map(specArg), ['agent-c-answer-ship-it-q1.md', 'agent-b-answer-ship-it-q1.md'])
      assert.equal(answerTasks(fake).length, 0)

      await observeAnswerPass(ctx, 3)
      await observeAnswerPass(ctx, 4)
      assert.equal(answerStarts(fake).length, 2)
      assert.deepEqual(notices(worker).filter((message) => message.includes('on your answer') && message.includes('did not start')), [ANSWER_START_NOTICE])
    },
    { ...QUESTIONS_TEAM, inbox: {} }
  ))

test('a refused answer keeps waiting after saving another agent or keeping the same lead in Decisions', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { fake, worker } = ctx
      await refuseAnswerStart(ctx)
      const team = (await worker.request('team.load')) as TeamState
      const other = team.config.agents.find((agent) => agent.id === AGENT_B.id)
      assert.ok(other)
      await worker.request('team.saveAgent', { agent: { ...other, active: false }, prompt: `# ${other.name}`, create: false })
      await observeAnswerPass(ctx, 3)
      await observeAnswerPass(ctx, 4)
      assert.equal(answerStarts(fake).length, 1)

      await worker.request('team.saveBoard', { board: { ...team.config.board, leadTriage: false } })
      await observeAnswerPass(ctx, 5)
      await observeAnswerPass(ctx, 6)
      assert.equal(answerStarts(fake).length, 1)
    },
    { ...QUESTIONS_TEAM, inbox: {} }
  ))

test('the lead acts on answers one at a time per card: wontfix, an action for the person due after another task, and nothing to do each write their acted line; --done closes the action', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, 'agent-a-other.md': OTHER_SPEC },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      await triageAsked(ctx, [...ASKS, THIRD_ASK])
      for (const n of [1, 2, 3]) assert.equal((await sendAnswer(ctx, `a${n}.json`, { question: n, answer: `answer ${n}`, agent: 'agent-b' })).ok, true)
      assert.deepEqual(eventLines(dir).filter((line) => line.type === 'answered').map((line) => line.text), [1, 2, 3].map((n) => `you answered question ${n} (relayed by Agent B): answer ${n}`))
      const first = await answerRun(ctx, 1)
      await settle(worker, 2)
      assert.equal(answerStarts(fake).length, 1, 'the next answer waits for the run before it')
      const wontfix = await leadActs(ctx, first, '- [wontfix] Retry policy — the person says never — record: out-of-scope/retry-policy.md', 1)
      assert.deepEqual([wontfix.outcome, wontfix.text], ['wontfix', 'Agent C recorded your answer as a wontfix: Retry policy (out-of-scope/retry-policy.md)'])

      const second = await answerRun(ctx, 2)
      await leadActs(ctx, second, '- [for-you] Provider access — grant the team read access to the provider console — after: Other', 2)
      const opened = await refreshUntil(worker, () => eventLines(dir).find((line) => line.type === 'needs-you' && line.reason === 'action'))
      assert.deepEqual([opened.question, opened.text], [2, 'action for you (2): grant the team read access to the provider console (after Other)'])
      const steps = await questionHistory(worker)
      assert.ok(steps.some((step) => step.title === 'Action 2 for you' && step.aside === 'action for you · open · after Other' && step.command === 'orchestra-board answer "Ship it" 2 --done'))

      const third = await answerRun(ctx, 3)
      const none = await leadActs(ctx, third, '- [none] Logs — the logs are kept a month already (src/logs.ts)', 3)
      assert.equal(none.text, 'Agent C found nothing to do with your answer: the logs are kept a month already (src/logs.ts)')

      // Other is Done: the action is due again, once.
      decide(dir, 'agent-a-other.md', 'Closed')
      const due = await refreshUntil(worker, () => eventLines(dir).find((line) => line.type === 'needs-you' && line.reason === 'action' && line.due))
      assert.equal(due.text, 'action 2 is due now that Other is Done: grant the team read access to the provider console (after Other)')
      await settle(worker, 1)
      assert.equal(eventLines(dir).filter((line) => line.reason === 'action').length, 2)
      assert.deepEqual(await sendAnswer(ctx, 'done.json', { question: 2, done: true }), { ok: true, message: 'Action 2 of "Ship it" is done.' })
      assert.deepEqual(storedQuestions(dir).map((question) => [question.status, question.closed?.by ?? null]), [['acted', null], ['acted', 'done'], ['acted', null]])
      assert.equal((await taskACard(worker))?.openQuestions ?? 0, 0)
    },
    QUESTIONS_TEAM
  ))

const ANSWER_RESULT_TITLES = ['Task from your answer', 'Answer recorded as a wontfix', 'Nothing to do with your answer', 'Answer not acted on']
const ANSWER_KEPT_TITLE = 'Answer kept for you'
const NO_LEAD_SET = 'no lead is set in Settings → Decisions'

test('clearing an inactive lead tells the person once with Waits for you on and writes the same log with it off', async () => {
  const question: QuestionRecord = { ...answeredQuestion(SHIP_IT, 2), status: 'open', answer: null }
  const logs: Array<ReturnType<typeof eventLines>> = []
  for (const notifyWaits of [true, false]) {
    await withBoard(
      MANUAL_SHIP_IT,
      async (ctx) => {
        const { dir, fake, host, worker } = ctx
        await settle(worker, 1)
        await seeded(host, dir)
        const team = (await worker.request('team.load')) as TeamState
        assert.match((await sendAnswer(ctx, 'waiting.json', { question: 2, answer: 'Three times.' })).message, /waits for the lead/)
        await settle(worker, 1)
        assert.equal(storedQuestions(dir)[0].status, 'waits-for-lead')
        assert.equal(answerStarts(fake).length, 0)
        assert.equal(shown(host).filter((entry) => entry.title === ANSWER_KEPT_TITLE).length, 0)

        await worker.request('team.saveBoard', { board: { ...team.config.board, lead: null } })
        await refreshUntil(worker, () => storedQuestions(dir)[0].acted?.outcome === 'no-lead' || undefined)
        const body = `Ship it: no lead acts on your answer to question 2 (${NO_LEAD_SET}). Act on it yourself.`
        await waitFor(() => warningNotices(worker).includes(body) || undefined)
        await settle(worker, 2)
        const kept = () => shown(host).filter((entry) => entry.title === ANSWER_KEPT_TITLE)
        const expected = notifyWaits ? [{ title: ANSWER_KEPT_TITLE, body }] : []
        assert.deepEqual(kept(), expected)
        const log = eventLines(dir)
        assert.deepEqual(log.filter((line) => line.type === 'acted').map(({ title, outcome, text }) => [title, outcome, text]), [
          ['Ship it', 'no-lead', `No lead to act on your answer (${NO_LEAD_SET}): act on it yourself.`]
        ])
        logs.push(log.map(({ id, time, ...line }) => line))
        if (!notifyWaits) return

        await worker.deactivate()
        const reloaded = await mountCheckedWorker(workerModule, { host })
        try {
          await settle(reloaded, 2)
        } finally {
          await reloaded.deactivate()
        }
        assert.deepEqual(kept(), expected)
      },
      {
        board: { lead: AGENT_C.id },
        agents: [{ ...AGENT_C, active: false }],
        settings: { notifyWaits },
        uncommitted: { '.orca-team/state/questions.json': JSON.stringify({ version: 1, seeded: true, triages: [], questions: [question] }) }
      }
    )
  }
  assert.deepEqual(logs[0], logs[1])
})

test('an answer queued behind a running answer is kept and told once if the lead loses its agent CLI', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      await triageAsked(ctx)
      await seeded(host, dir)
      await answerRunStarted(ctx)
      assert.deepEqual(await sendAnswer(ctx, 'queued.json', { question: 2, answer: '600 a minute.' }), {
        ok: true,
        message: 'Your answer to question 2 of "Ship it" is recorded. Agent C acts on it in a read-only run.'
      })
      assert.equal(storedQuestions(dir)[1].status, 'answered')
      assert.equal(storedQuestions(dir)[1].run, null)
      const config = JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8')) as TeamState['config']
      config.agents.find((agent) => agent.id === AGENT_C.id)!.agent = ''
      writeFileSync(join(dir, 'team.json'), JSON.stringify(config))

      const body = 'Ship it: no lead acts on your answer to question 2 (Agent C has no agent CLI). Act on it yourself.'
      await refreshUntil(worker, () => shownBodies(host).includes(body) || undefined)
      await settle(worker, 2)
      assert.deepEqual(shown(host).filter((entry) => entry.title === ANSWER_KEPT_TITLE), [{ title: ANSWER_KEPT_TITLE, body }])
      assert.equal(answerStarts(fake).length, 1)
      assert.equal(storedQuestions(dir)[1].acted?.outcome, 'no-lead')
    },
    QUESTIONS_TEAM
  ))

test('the first read records a finished answer run and a waiting answer with no lead without sending either notice', () => {
  const spec = 'agent-c-answer-ship-it-q1'
  const run = { key: `spec:${spec}`, taskId: 'task_4', lead: AGENT_C.id, at: '2026-11-18T10:30:00.000Z' }
  const task = finish({ id: run.taskId, spec: ANSWER_SHIP_A, task_title: 'Answer — Ship it (question 1)', created_at: '2026-11-18 10:30:00', status: 'running' }, 'Answer', '- [none] Retry policy — already covered')
  const questions = [{ ...answeredQuestion(SHIP_IT), run }, { ...answeredQuestion(SHIP_IT, 2), status: 'waits-for-lead' }]
  return withBoard(
    { ...MANUAL_SHIP_IT, [`${spec}.md`]: ANSWER_SHIP_A },
    async ({ dir, bin, host, worker }) => {
      boardSees(bin, [task])
      await refreshUntil(worker, () => storedQuestions(dir).every((question) => question.acted) || undefined)
      await settle(worker, 2)
      assert.deepEqual(eventLines(dir).filter((line) => line.type === 'acted').map((line) => line.outcome), ['none', 'no-lead'])
      assert.deepEqual(shown(host).filter((entry) => [...ANSWER_RESULT_TITLES, ANSWER_KEPT_TITLE].includes(entry.title)), [])
    },
    {
      ...QUESTIONS_TEAM,
      board: { ...QUESTIONS_TEAM.board, lead: null },
      uncommitted: { '.orca-team/state/questions.json': JSON.stringify({ version: 1, seeded: true, triages: [], questions }) }
    }
  )
})

test('a lead run that writes a task from an answer tells it once by desktop notification, naming the card, the question and the task; a refresh or a reload tells it no more', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      await triageAsked(ctx)
      await seeded(host, dir)
      assert.equal((await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'Three times.' })).ok, true)
      const run = await answerRun(ctx, 1)
      await leadActs(ctx, run, '- [ready-for-agent] Retry policy — retry a 5xx three times — task: Retry the upload on a timeout', 1)
      const said = 'Ship it: Agent C wrote a task from your answer to question 1: Retry the upload on a timeout'
      const told = await waitFor(() => shown(host).find((entry) => entry.body === said))
      assert.equal(told.title, 'Task from your answer')
      assert.ok(notices(worker).includes(said), 'the toast says it too')
      assert.ok(!warningNotices(worker).includes(said), 'the lead acted: no warning')

      // A refresh and a reload tell it no more: the record has the outcome and the sent key is in the storage.
      await settle(worker, 2)
      await worker.deactivate()
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        await reloaded.request('board.load', { force: true })
        await waitForBoardWork()
        await reloaded.request('board.load', { force: true })
        await waitForBoardWork()
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
      assert.equal(shown(host).filter((entry) => entry.body === said).length, 1)
    },
    QUESTIONS_TEAM
  ))

test('a wontfix, a nothing-to-do and a run that stopped without a report each tell their own result, the last in the warning tone', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker, host } = ctx
      await triageAsked(ctx, [...ASKS, THIRD_ASK])
      await seeded(host, dir)
      for (const n of [1, 2, 3]) assert.equal((await sendAnswer(ctx, `a${n}.json`, { question: n, answer: `answer ${n}` })).ok, true)

      const first = await answerRun(ctx, 1)
      await leadActs(ctx, first, '- [wontfix] Retry policy — the person says never — record: out-of-scope/retry-policy.md', 1)
      const wontfix = 'Ship it: Agent C recorded your answer to question 1 as a wontfix: Retry policy (out-of-scope/retry-policy.md)'
      assert.equal((await waitFor(() => shown(host).find((entry) => entry.body === wontfix))).title, 'Answer recorded as a wontfix')
      assert.ok(!warningNotices(worker).includes(wontfix))

      const second = await answerRun(ctx, 2)
      await leadActs(ctx, second, '- [none] Quota — the quota is in the provider console (docs/quotas.md)', 2)
      const none = 'Ship it: Agent C found nothing to do with your answer to question 2: the quota is in the provider console (docs/quotas.md)'
      assert.equal((await waitFor(() => shown(host).find((entry) => entry.body === none))).title, 'Nothing to do with your answer')
      assert.ok(!warningNotices(worker).includes(none))

      // A run that stops without a report did not act on the answer: its own result, in the warning tone.
      const third = await answerRun(ctx, 3)
      Object.assign(third, { status: 'failed', completed_at: orcaNow() })
      boardSees(bin, fake.tasks)
      const stopped = 'Ship it: Agent C did not act on your answer to question 3'
      assert.equal((await refreshUntil(worker, () => shown(host).find((entry) => entry.body === stopped))).title, 'Answer not acted on')
      assert.ok(warningNotices(worker).includes(stopped))
    },
    QUESTIONS_TEAM
  ))

test('a for-you answer tells one wait for the action and no result, and the same wait again in its due words once its after task is Done', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, 'agent-a-other.md': OTHER_SPEC },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      await triageAsked(ctx)
      await seeded(host, dir)
      assert.equal((await sendAnswer(ctx, 'a1.json', { question: 2, answer: '600 a minute.' })).ok, true)
      const run = await answerRun(ctx, 1)
      await leadActs(ctx, run, '- [for-you] Provider access — grant the team read access to the provider console — after: Other', 1)
      const opened = 'Ship it: an action for you (question 2): grant the team read access to the provider console (after Other)'
      assert.equal((await waitFor(() => shown(host).find((entry) => entry.body === opened))).title, 'Action for you')
      assert.deepEqual(shown(host).filter((entry) => ANSWER_RESULT_TITLES.includes(entry.title)), [], 'the action is the only notice for that answer')

      // Other is Done: the same action, in its due words, once.
      decide(dir, 'agent-a-other.md', 'Closed')
      const due = 'Ship it: the action for you from question 2 is due: Other is Done. grant the team read access to the provider console'
      const reminder = await refreshUntil(worker, () => shown(host).find((entry) => entry.body === due))
      assert.equal(reminder.title, 'Action due')
      await settle(worker, 1)
      assert.equal(shown(host).filter((entry) => entry.body === due).length, 1)
    },
    QUESTIONS_TEAM
  ))

/** The action's due words for Other Done, as the notification says them. */
const ACTION_DUE = 'Ship it: the action for you from question 2 is due: Other is Done. grant the team read access to the provider console'
const actionNoticeTitles = (host: ReturnType<typeof boardHost>) => shown(host).filter((entry) => entry.title === 'Action for you' || entry.title === 'Action due')
const actionLines = (dir: string) => eventLines(dir).filter((line) => line.type === 'needs-you' && line.reason === 'action')

/** Ship it's question 2 answered, and the lead names a for-you action after Other, which is Done already. */
async function actionAfterDone(ctx: Ctx & { host: ReturnType<typeof boardHost> }): Promise<void> {
  const { dir, fake, worker, host } = ctx
  await triageAsked(ctx)
  await seeded(host, dir)
  decide(dir, 'agent-a-other.md', 'Closed')
  await refreshUntil(worker, async () => {
    const found = (await worker.request('board.item', { key: 'spec:agent-a-other' })) as { item: BoardItem }
    return found.item.column === 'Done' || undefined
  }, 'Other Done')
  assert.equal((await sendAnswer(ctx, 'a1.json', { question: 2, answer: '600 a minute.' })).ok, true)
  const run = await answerRun(ctx, 1)
  await leadActs(ctx, run, '- [for-you] Provider access — grant the team read access to the provider console — after: Other', 1)
}

test('an action whose after task is already Done is due as the lead names it: its open and due lines are in the log at once, and only the due notification is sent, once', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, 'agent-a-other.md': OTHER_SPEC },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      await actionAfterDone(ctx)

      const [open, due] = await refreshUntil(worker, () => (actionLines(dir).length >= 2 ? actionLines(dir) : undefined), 'the open and due lines')
      assert.deepEqual([open.question, open.due, open.text], [2, false, 'action for you (2): grant the team read access to the provider console (after Other)'])
      assert.deepEqual([due.question, due.due, due.text], [2, true, 'action 2 is due now that Other is Done: grant the team read access to the provider console (after Other)'])

      // One desktop notification, the due one: the open words never come.
      await waitFor(() => (shownBodies(host).includes(ACTION_DUE) ? true : undefined), WAIT_MS, 'the due notification')
      assert.deepEqual(actionNoticeTitles(host), [{ title: 'Action due', body: ACTION_DUE }])

      // A refresh and a reload write neither line again and send nothing again.
      await settle(worker, 2)
      assert.equal(actionLines(dir).length, 2)
      await worker.deactivate()
      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        await reloaded.request('board.load', { force: true })
        await waitForBoardWork()
        await reloaded.request('board.load', { force: true })
        await waitForBoardWork()
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
      assert.equal(actionLines(dir).length, 2)
      assert.deepEqual(actionNoticeTitles(host), [{ title: 'Action due', body: ACTION_DUE }])
    },
    QUESTIONS_TEAM
  ))

test('with Waits for you off, an action whose after task is already Done logs its open and due lines like with it on, and sends no notification', async () => {
  const logs: Array<Array<Record<string, unknown>>> = []
  const told: number[] = []
  for (const notifyWaits of [true, false]) {
    await withBoard(
      { 'agent-a-ship-it.md': TASK_A, 'agent-a-other.md': OTHER_SPEC },
      async (ctx) => {
        const { dir, fake, worker, host } = ctx
        await actionAfterDone(ctx)
        await refreshUntil(worker, () => (actionLines(dir).length >= 2 ? true : undefined), 'the open and due lines')
        await settle(worker, 1)
        const log = eventLines(dir)
        // Moves before the verdict depend on whether a read lands between the review's spec and task, regardless of the switch.
        const verdict = log.findIndex((line) => line.type === 'reviewed' && line.card === TASK_A_KEY)
        assert.ok(verdict >= 0, `the review verdict is logged with notifyWaits=${notifyWaits}`)
        logs.push(log.slice(verdict).map(({ id, time, ...line }) => line))
        told.push(actionNoticeTitles(host).length)
      },
      { ...QUESTIONS_TEAM, settings: { notifyWaits } }
    )
  }
  assert.deepEqual(logs[0], logs[1])
  assert.deepEqual(logs[0].filter((line) => line.type === 'needs-you' && line.reason === 'action').map((line) => line.text), [
    'action for you (2): grant the team read access to the provider console (after Other)',
    'action 2 is due now that Other is Done: grant the team read access to the provider console (after Other)'
  ])
  assert.deepEqual(told, [1, 0])
})

test('with Finished work and reviews off, what the lead did with an answer is written to the log and shown as its toast but no desktop notification; the action for the person still is', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      await triageAsked(ctx, [...ASKS, THIRD_ASK])
      await seeded(host, dir)
      for (const n of [1, 2]) assert.equal((await sendAnswer(ctx, `a${n}.json`, { question: n, answer: `answer ${n}` })).ok, true)
      const first = await answerRun(ctx, 1)
      await leadActs(ctx, first, '- [none] Retry policy — the retry budget is enough (docs/retries.md)', 1)
      const said = 'Ship it: Agent C found nothing to do with your answer to question 1: the retry budget is enough (docs/retries.md)'
      await waitFor(() => notices(worker).find((message) => message === said))
      assert.deepEqual(shownBodies(host).filter((body) => body === said), [], 'no desktop notification under the switch')
      // The log is unchanged by the switch: the outcome line is there with its own words.
      const acted = eventLines(dir).filter((line) => line.type === 'acted')
      assert.deepEqual([acted.length, acted[0].outcome, acted[0].text], [1, 'none', 'Agent C found nothing to do with your answer: the retry budget is enough (docs/retries.md)'])

      const second = await answerRun(ctx, 2)
      await leadActs(ctx, second, '- [for-you] Provider access — grant the team read access to the provider console — after: Other', 2)
      const action = 'Ship it: an action for you (question 2): grant the team read access to the provider console (after Other)'
      await waitFor(() => shown(host).find((entry) => entry.body === action))
      assert.equal(eventLines(dir).filter((line) => line.type === 'needs-you' && line.reason === 'action').length, 1)
    },
    { ...QUESTIONS_TEAM, settings: { notifyResults: false } }
  ))

test('with Waits for you off, the action for the person is written to the log but not shown, and the result of the lead\'s run still is', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      await triageAsked(ctx)
      await seeded(host, dir)
      for (const n of [1, 2]) assert.equal((await sendAnswer(ctx, `a${n}.json`, { question: n, answer: `answer ${n}` })).ok, true)
      const first = await answerRun(ctx, 1)
      await leadActs(ctx, first, '- [none] Retry policy — the retry budget is enough (docs/retries.md)', 1)
      const said = 'Ship it: Agent C found nothing to do with your answer to question 1: the retry budget is enough (docs/retries.md)'
      await waitFor(() => shown(host).find((entry) => entry.body === said))

      const second = await answerRun(ctx, 2)
      await leadActs(ctx, second, '- [for-you] Provider access — grant the team read access to the provider console — after: Other', 2)
      const action = 'Ship it: an action for you (question 2): grant the team read access to the provider console (after Other)'
      await waitFor(() => notices(worker).find((message) => message === action))
      assert.deepEqual(shownBodies(host).filter((body) => body === action), [], 'no desktop notification under the switch')
      assert.equal(eventLines(dir).filter((line) => line.type === 'needs-you' && line.reason === 'action').length, 1)
    },
    { ...QUESTIONS_TEAM, settings: { notifyWaits: false } }
  ))

test('with the lead inactive an answer waits for the lead and runs once it is active again; with no lead it is kept for the person to act on', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      await triageAsked(ctx)
      const team = () => JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8'))
      const setTeam = (change: (config: any) => void) => {
        const config = team()
        change(config)
        writeFileSync(join(dir, 'team.json'), JSON.stringify(config))
      }
      setTeam((config) => (config.agents.find((agent: Agent) => agent.id === 'agent-c').active = false))
      assert.deepEqual(await sendAnswer(ctx, 'inactive.json', { question: 1, answer: 'three times' }), {
        ok: true,
        message: 'Your answer to question 1 of "Ship it" is kept and waits for the lead: Agent C is inactive, and acts on it once active again.'
      })
      await settle(worker, 2)
      assert.equal(answerStarts(fake).length, 0)
      assert.equal(storedQuestions(dir)[0].status, 'waits-for-lead')
      assert.ok((await questionHistory(worker)).some((step) => step.title === 'Question 1 for you' && step.aside === 'answered · waits for the lead'))
      setTeam((config) => (config.agents.find((agent: Agent) => agent.id === 'agent-c').active = true))
      await answerRun(ctx, 1)
      assert.equal(storedQuestions(dir)[0].status, 'answered')

      setTeam((config) => (config.board.lead = null))
      assert.deepEqual(await sendAnswer(ctx, 'no-lead.json', { question: 2, answer: '600 a minute' }), {
        ok: true,
        message: 'Your answer to question 2 of "Ship it" is kept, with no lead to act on it (no lead is set in Settings → Decisions): act on it yourself.'
      })
      assert.ok((await questionHistory(worker)).some((step) => step.title === 'Question 2 for you' && step.aside === 'answered · no lead to act on it: act on it yourself'))
      assert.equal(eventLines(dir).filter((line) => line.type === 'acted').at(-1)?.outcome, 'no-lead')
      await settle(worker, 2)
      assert.equal(answerStarts(fake).length, 1)
      assert.deepEqual(shown(host).filter((entry) => [...ANSWER_RESULT_TITLES, ANSWER_KEPT_TITLE].includes(entry.title)), [])
    },
    QUESTIONS_TEAM
  ))

/** The agent `id` as Agent A gets renamed from its name, with the prompt Settings sends. */
async function renameAgent(worker: MountedWorker, id: string, name: string): Promise<TeamState> {
  const team = (await worker.request('team.load')) as TeamState
  const agent = team.config.agents.find((entry) => entry.id === id) as Agent
  return (await worker.request('team.saveAgent', { agent: { ...agent, name, team: null, model: null, effort: null, color: '', note: '' }, prompt: `# ${agent.name}`, create: false })) as TeamState
}

const ACTED_AT = '2026-11-18T11:00:00.000Z'
const actedQuestion = (n: number) => ({
  ...answeredQuestion(SHIP_IT, n),
  status: 'acted' as const,
  run: { key: `spec:agent-c-answer-ship-it-q${n}`, taskId: `task_${n + 1}`, lead: 'agent-c', at: '2026-11-18T10:30:00.000Z' },
  acted: { outcome: 'ready-for-agent' as const, text: 'Agent C wrote a task from your answer: Retry the upload', task: 'Retry the upload', at: ACTED_AT }
})

const SHIPPED_A = `${TASK_A.trimEnd()}\n\n## Review\nMerged — 2026-11-09 10:00 UTC (user via Orchestra Board).\n`
const questionSteps = (item: BoardItem | null) =>
  historySteps(item as BoardItem, [AGENT_A, AGENT_B, AGENT_C].map((agent) => ({ ...agent, team: null, model: null, effort: null, color: '', note: '' }))).filter((step) => /^Question \d+ for you$/.test(step.title))

nodeTest('a board read overlapped by an agent rename leaves questions under the new card key', { timeout: 12 * WAIT_MS }, (t) =>
  withBoard({ 'agent-a-ship-it.md': SHIPPED_A }, async ({ dir, worker }) => {
    await waitForBoardWork()
    holdQuestions(dir,
      { ...answeredQuestion(SHIP_IT), status: 'open', answer: null },
      { ...answeredQuestion(SHIP_IT, 2), status: 'dismissed', answer: null, closed: { by: 'dismissed', relayedBy: null, at: ACTED_AT } }
    )
    await loadBoard(worker)
    await waitForBoardWork()

    const oldKey = SHIP_IT.key
    const newKey = 'spec:renamed-agent-ship-it'
    const newSpec = 'tasks/renamed-agent-ship-it.md'
    const checkQuestions = watchHeldQuestions(t, worker, dir)
    const expected = [[1, newKey, newSpec, 'open'], [2, newKey, newSpec, 'dismissed']]
    const locations = () => storedQuestions(dir).map((question) => [question.n, question.card, question.spec, question.status])
    await racePassWithRename(t, StartQueue.prototype, oldKey, (holdPass) => {
      const observe = EventLog.prototype.observe
      t.mock.method(EventLog.prototype, 'observe', async function (this: EventLog, ...args: Parameters<typeof observe>) {
        if (args[1].some((item) => item.key === oldKey)) await holdPass()
        return observe.apply(this, args)
      })
    }, async ({ pass, resume, held, startRename }) => {
      const before = await loadBoard(worker)
      assert.ok(before.items.some((item) => item.key === oldKey))
      await pass.wait()
      const saving = startRename(renameAgent(worker, 'agent-a', 'Renamed Agent'))
      await Promise.race([held.wait(), saving.then(() => assert.fail('the rename finished before the record move was held'))])
      assert.ok(existsSync(join(dir, newSpec)))
      assert.deepEqual(locations(), expected, 'the rename moved both questions')

      await checkQuestions(resume.open)
      assert.deepEqual(locations(), expected, 'the stale read left both questions under the new key')
    })

    const after = await loadBoard(worker)
    await waitForBoardWork()
    assert.equal(after.items.find((item) => item.key === newKey)?.openQuestions, 1)
    const { item } = (await worker.request('board.item', { key: newKey })) as { item: BoardItem }
    assert.deepEqual(questionSteps(item).map((step) => [step.title, step.aside]), [
      ['Question 1 for you', 'open'],
      ['Question 2 for you', 'dismissed by you']
    ])
  }, QUESTIONS_TEAM))

nodeTest('a triage finished before a read an agent rename overlapped records its questions on the next read, under the new card key', { timeout: 12 * WAIT_MS }, (t) =>
  withBoard({ 'agent-a-ship-it.md': TASK_A }, async (ctx) => {
    const { dir, bin, fake, worker } = ctx
    await waitForBoardWork()
    holdQuestions(dir, { ...answeredQuestion(SHIP_IT), status: 'open', answer: null })
    await loadBoard(worker)
    await waitForBoardWork()

    // The round is approved and the lead's triage starts; its report ends with one question for the person.
    await approvedRound(ctx, TWO_FOLLOW_UPS)
    const triageStart = await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
    const triage = fake.tasks[2]
    await startRecorded(dir, triage.id)
    const triageKey = `spec:${specArg(triageStart).replace(/\.md$/, '')}`
    const asks = '- [ready-for-human] Logs — Keep the upload logs a week or a month?'
    const stateFile = () => JSON.parse(readFileSync(join(dir, 'state', 'questions.json'), 'utf8')) as { triages: string[]; questions: QuestionRecord[] }
    const locations = () => stateFile().questions.map((question) => [question.n, question.card, question.spec, question.status])

    // Hold the pass that reads the triage finished, just before it records that triage's questions.
    const checkQuestions = watchHeldQuestions(t, worker, dir)
    const newKey = 'spec:renamed-agent-ship-it'
    const newSpec = 'tasks/renamed-agent-ship-it.md'
    await racePassWithRename(t, StartQueue.prototype, SHIP_IT.key, (holdPass) => {
      const observe = EventLog.prototype.observe
      t.mock.method(EventLog.prototype, 'observe', async function (this: EventLog, ...args: Parameters<typeof observe>) {
        if (args[1].some((item) => item.key === triageKey && item.status === 'completed')) await holdPass()
        return observe.apply(this, args)
      })
    }, async ({ pass, resume, held, startRename }) => {
      Object.assign(finish(triage, 'Triaged: 1 task, questions', asks), { completed_at: orcaNow() })
      boardSees(bin, fake.tasks)
      await loadBoard(worker)
      await pass.wait()
      const saving = startRename(renameAgent(worker, 'agent-a', 'Renamed Agent'))
      await Promise.race([held.wait(), saving.then(() => assert.fail('the rename finished before the record move was held'))])
      assert.ok(existsSync(join(dir, newSpec)), 'the rename moved the spec')
      assert.deepEqual(locations(), [[1, newKey, newSpec, 'open']], 'and the earlier question')

      await checkQuestions(resume.open)
      assert.deepEqual(locations(), [[1, newKey, newSpec, 'open']], 'the stale read recorded no question')
      assert.ok(!stateFile().triages.includes(triage.id), 'and left the triage unread')
    })

    // The rename's own read, a read no rename overlapped, records the triage's question under the card's new key.
    await waitForBoardWork()
    const added = await refreshUntil(worker, () => stateFile().questions.find((question) => question.n === 2))
    assert.deepEqual([added.card, added.spec, added.status, added.closed], [newKey, newSpec, 'open', null])
    await settle(worker, 2)
    assert.deepEqual(locations(), [
      [1, newKey, newSpec, 'open'],
      [2, newKey, newSpec, 'open']
    ])
    assert.ok(stateFile().triages.includes(triage.id), 'the triage is read now')
    assert.equal((await loadBoard(worker)).items.find((item) => item.key === newKey)?.openQuestions, 2)
    assert.deepEqual(questionLines(dir).map((line) => line.question), [2], 'one needs-you line, for the new question')
  }, QUESTIONS_TEAM))

nodeTest('the board read after an agent rename follows a spec renamed by hand', { timeout: 4 * WAIT_MS }, () =>
  withBoard({ 'agent-a-ship-it.md': SHIPPED_A }, async ({ dir, worker }) => {
    await waitForBoardWork()
    holdQuestions(dir, { ...answeredQuestion(SHIP_IT), status: 'open', answer: null })
    const newSpec = 'tasks/agent-a-ship-it-now.md'
    renameSync(join(dir, 'tasks/agent-a-ship-it.md'), join(dir, newSpec))

    await renameAgent(worker, 'agent-b', 'Renamed Agent')
    await waitForBoardWork()

    assert.deepEqual(storedQuestions(dir).map((question) => [question.n, question.card, question.spec, question.status]), [
      [1, 'spec:agent-a-ship-it-now', newSpec, 'open']
    ])
  }, QUESTIONS_TEAM))

nodeTest("a refresh while Remove card has deleted the spec but not forgotten the card leaves its questions on it, also when another card has the title", { timeout: 6 * WAIT_MS }, () =>
  withBoard(
    {
      'agent-a-ship-it.md': slotSpec('Ship it', 'P2', '**Start:** manual\n'),
      'agent-a-ship-it-new.md': slotSpec('Ship it', 'P2', '**Start:** manual\n')
    },
    async ({ dir, worker }) => {
      await waitForBoardWork()
      holdQuestions(dir, { ...answeredQuestion(SHIP_IT), status: 'open', answer: null })
      await refreshUntil(worker, () => storedQuestions(dir)[0]?.card === SHIP_IT.key || undefined)
      await settle(worker, 1)
      const held = queueGate('Remove card to delete the spec')
      const release = queueGate('permission for Remove card to forget the card')
      workerModule.setBeforeForgetRemovedForTests(async () => {
        held.open()
        await release.wait()
      })
      const removing = worker.request('task.remove', { key: SHIP_IT.key })
      try {
        await held.wait()
        assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-ship-it.md')), 'the spec is deleted')
        await loadBoard(worker)
        await waitForBoardWork()
        assert.deepEqual(storedQuestions(dir).map((question) => [question.card, question.closed]), [[SHIP_IT.key, null]], 'the card is still present, so its question is not moved to the card of the same title')
      } finally {
        release.open()
        await removing
      }
      await waitForBoardWork()
      assert.deepEqual(storedQuestions(dir).map((question) => [question.card, question.status, question.closed?.by ?? null]), [[SHIP_IT.key, 'open', 'card-removed']])
    },
    QUESTIONS_TEAM
  ))

test('a refresh whose tasks folder cannot be listed closes nothing', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, worker }) => {
      await waitForBoardWork()
      holdQuestions(
        dir,
        { ...answeredQuestion(SHIP_IT), status: 'open', answer: null },
        { ...answeredQuestion(SHIP_IT, 2), status: 'waits-for-lead' }
      )
      await refreshUntil(worker, () => storedQuestions(dir).length === 2 || undefined)
      await settle(worker, 1)
      // A tasks/ that cannot be listed (here it is gone for a moment) reads as no card, but no card has left.
      rmSync(join(dir, 'tasks'), { recursive: true })
      await loadBoard(worker)
      await waitForBoardWork()
      assert.deepEqual(storedQuestions(dir).map((question) => [question.status, question.closed]), [
        ['open', null],
        ['waits-for-lead', null]
      ])
    },
    { ...QUESTIONS_TEAM, agents: [AGENT_A, AGENT_B, { ...AGENT_C, active: false }] }
  ))

test('an answered question whose lead has not run yet moves with a spec renamed by hand, and its run starts on the renamed card', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, fake, worker }) => {
      await waitForBoardWork()
      holdQuestions(dir, answeredQuestion(SHIP_IT))
      await refreshUntil(worker, () => storedQuestions(dir)[0]?.status === 'waits-for-lead' || undefined)
      assert.equal(answerStarts(fake).length, 0, 'the lead is inactive, so no run starts yet')
      renameSync(join(dir, 'tasks', 'agent-a-ship-it.md'), join(dir, 'tasks', 'agent-a-ship-it-now.md'))
      await refreshUntil(worker, () => storedQuestions(dir)[0]?.card === 'spec:agent-a-ship-it-now' || undefined)
      assert.deepEqual(storedQuestions(dir).map((question) => [question.card, question.spec, question.status]), [['spec:agent-a-ship-it-now', 'tasks/agent-a-ship-it-now.md', 'waits-for-lead']])

      const team = (await worker.request('team.load')) as TeamState
      const lead = team.config.agents.find((agent) => agent.id === 'agent-c') as Agent
      await worker.request('team.saveAgent', { agent: { ...lead, active: true }, prompt: `# ${lead.name}`, create: false })
      const taskId = await waitFor(() => storedQuestions(dir)[0]?.run?.taskId)
      assert.deepEqual(fake.starts.map(specArg), ['agent-c-answer-ship-it-now-q1.md'])
      assert.ok(String(answerTasks(fake)[0].spec).includes('**Answers:** tasks/agent-a-ship-it-now.md (question 1)'))
      assert.deepEqual(storedQuestions(dir).map((question) => [question.card, question.status, question.run?.taskId]), [['spec:agent-a-ship-it-now', 'answered', taskId]])
    },
    { ...QUESTIONS_TEAM, agents: [AGENT_A, AGENT_B, { ...AGENT_C, active: false }] }
  ))

test('a question waiting for an inactive lead closes as card removed when its spec is deleted by hand, and questions --all shows it so', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, worker }) => {
      await waitForBoardWork()
      holdQuestions(dir, answeredQuestion(SHIP_IT))
      await refreshUntil(worker, () => storedQuestions(dir)[0]?.status === 'waits-for-lead' || undefined)
      await ensureCli(dir)
      rmSync(join(dir, 'tasks', 'agent-a-ship-it.md'))
      await refreshUntil(worker, () => storedQuestions(dir)[0]?.closed?.by === 'card-removed' || undefined)
      const cli = await runBoardCli(worker, dir, ['questions', '--all'])
      assert.equal(cli.exitCode, 0, cli.diagnostics)
      assert.match(cli.printed, /Status: closed · card removed/)
    },
    { ...QUESTIONS_TEAM, agents: [AGENT_A, AGENT_B, { ...AGENT_C, active: false }] }
  ))

test('a question the lead acted on, and a dismissed one, stay as they are when their card leaves the board; only the open one closes', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, worker }) => {
      await waitForBoardWork()
      holdQuestions(
        dir,
        actedQuestion(1),
        { ...answeredQuestion(SHIP_IT, 2), status: 'dismissed', answer: null, closed: { by: 'dismissed', relayedBy: null, at: ACTED_AT } },
        { ...answeredQuestion(SHIP_IT, 3), status: 'open', answer: null }
      )
      await refreshUntil(worker, () => storedQuestions(dir).length === 3 || undefined)
      await settle(worker, 1)
      rmSync(join(dir, 'tasks', 'agent-a-ship-it.md'))
      await refreshUntil(worker, () => storedQuestions(dir)[2]?.closed?.by === 'card-removed' || undefined)
      assert.deepEqual(storedQuestions(dir).map((question) => [question.n, question.status, question.acted?.text ?? null, question.closed?.by ?? null]), [
        [1, 'acted', 'Agent C wrote a task from your answer: Retry the upload', null],
        [2, 'dismissed', null, 'dismissed'],
        [3, 'open', null, 'card-removed']
      ])
    },
    QUESTIONS_TEAM
  ))

test("an agent rename moves a Done card's acted-on and dismissed questions with its spec, so its History shows them under the new name", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIPPED_A },
    async ({ dir, worker }) => {
      await waitForBoardWork()
      holdQuestions(dir, actedQuestion(1), { ...answeredQuestion(SHIP_IT, 2), status: 'dismissed', answer: null, closed: { by: 'dismissed', relayedBy: null, at: ACTED_AT } })
      await refreshUntil(worker, () => storedQuestions(dir).length === 2 && storedQuestions(dir).every((question) => !questionOpen(question)) || undefined)

      await renameAgent(worker, 'agent-a', 'Bagus')
      const moved = storedQuestions(dir)
      assert.deepEqual(moved.filter((question) => question.card === 'spec:agent-a-ship-it'), [], 'no question under the old key')
      assert.deepEqual(
        moved.map((question) => [question.n, question.status, question.spec]),
        [
          [1, 'acted', 'tasks/bagus-ship-it.md'],
          [2, 'dismissed', 'tasks/bagus-ship-it.md']
        ]
      )
      const { item } = (await worker.request('board.item', { key: 'spec:bagus-ship-it' })) as { item: BoardItem }
      assert.deepEqual(
        questionSteps(item).map((step) => [step.title, step.aside]),
        [
          ['Question 1 for you', 'acted on · Agent C wrote a task from your answer: Retry the upload'],
          ['Question 2 for you', 'dismissed by you']
        ]
      )
      assert.equal(item.title, 'Ship it')
    },
    QUESTIONS_TEAM
  ))

test('after an agent rename, an answered question whose run had not started runs once on the card under the new name', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, fake, worker }) => {
      await waitForBoardWork()
      holdQuestions(dir, answeredQuestion(SHIP_IT))
      await refreshUntil(worker, () => storedQuestions(dir)[0]?.status === 'waits-for-lead' || undefined)
      assert.equal(answerStarts(fake).length, 0, 'the lead is inactive, so no run starts yet')

      await renameAgent(worker, 'agent-a', 'Bagus')
      assert.deepEqual(storedQuestions(dir).map((question) => [question.card, question.status]), [['spec:bagus-ship-it', 'waits-for-lead']])

      const team = (await worker.request('team.load')) as TeamState
      const lead = team.config.agents.find((agent) => agent.id === 'agent-c') as Agent
      await worker.request('team.saveAgent', { agent: { ...lead, active: true }, prompt: `# ${lead.name}`, create: false })
      const taskId = await waitFor(() => storedQuestions(dir)[0]?.run?.taskId)
      assert.equal(answerStarts(fake).length, 1, 'one run')
      assert.deepEqual(fake.starts.map(specArg), ['agent-c-answer-ship-it-q1.md'])
      const answerSpec = String(answerTasks(fake)[0].spec)
      assert.ok(answerSpec.includes('**Answers:** tasks/bagus-ship-it.md (question 1)'), answerSpec)
      const question = storedQuestions(dir)[0]
      assert.deepEqual([question.card, question.status, question.run?.lead, question.run?.taskId], ['spec:bagus-ship-it', 'answered', 'agent-c', taskId])
      await settle(worker, 2)
      assert.equal(answerStarts(fake).length, 1, 'still one run')
    },
    { ...QUESTIONS_TEAM, agents: [AGENT_A, AGENT_B, { ...AGENT_C, active: false }] }
  ))

const ANSWER_SPEC =
  '# Agent C\n\n---\n\n# Task: Answer — Retry policy (question 1)\n\n**Priority:** P1\n**Start:** manual\n**Answers:** tasks/agent-a-ship-it.md\n\nAct on it.\n'

test("an agent rename moves a question whose lead run is acting; when the run reports, it lands on the question under the new name", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A, 'agent-c-answer-ship-it-q1.md': ANSWER_SPEC },
    async ({ dir, bin, fake, worker }) => {
      const answerTask: OrcaTaskRow = { id: 'task_2', spec: ANSWER_SPEC, status: 'dispatched', task_title: 'Agent C: Answer — Retry policy (question 1)', created_at: '2026-11-09 08:30:00' }
      fake.tasks.push(answerTask)
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      holdQuestions(dir, { ...answeredQuestion(SHIP_IT), status: 'answered', run: { key: 'spec:agent-c-answer-ship-it-q1', taskId: answerTask.id, lead: 'agent-c', at: '2026-11-18T10:30:00.000Z' } })
      await refreshUntil(worker, () => storedQuestions(dir)[0]?.run?.taskId === answerTask.id || undefined)

      await renameAgent(worker, 'agent-a', 'Bagus')
      const moved = storedQuestions(dir)[0]
      assert.deepEqual([moved.card, moved.status, moved.run?.taskId, moved.acted], ['spec:bagus-ship-it', 'answered', answerTask.id, null])

      Object.assign(finish(answerTask, 'Answer', 'Done.\n\n- [wontfix] Retry policy — never — record: out-of-scope/retry-policy.md'), { completed_at: orcaNow() })
      boardSees(bin, fake.tasks)
      const recorded = await refreshUntil(
        worker,
        () => storedQuestions(dir).find((question) => question.run?.taskId === answerTask.id && question.acted),
        'the saved answer outcome'
      )
      assert.deepEqual([recorded.card, recorded.status, recorded.acted?.outcome, recorded.run?.taskId], ['spec:bagus-ship-it', 'acted', 'wontfix', answerTask.id])
      const { item } = (await worker.request('board.item', { key: 'spec:bagus-ship-it' })) as { item: BoardItem }
      assert.deepEqual(questionSteps(item).map((step) => [step.title, step.aside]), [['Question 1 for you', 'acted on · Agent C recorded your answer as a wontfix: Retry policy (out-of-scope/retry-policy.md)']])
    },
    QUESTIONS_TEAM
  ))

test('when the new key already holds questions, an agent rename keeps the old ones and completes, naming the card in the log', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, worker }) => {
      await waitForBoardWork()
      holdQuestions(
        dir,
        { ...actedQuestion(1), card: 'spec:bagus-ship-it', spec: 'tasks/bagus-ship-it.md' },
        { ...actedQuestion(2), card: 'spec:bagus-ship-it', spec: 'tasks/bagus-ship-it.md' },
        actedQuestion(1)
      )
      await refreshUntil(worker, () => storedQuestions(dir).length === 3 || undefined)

      const state = await renameAgent(worker, 'agent-a', 'Bagus')
      assert.ok(state.config.agents.some((agent) => agent.id === 'bagus'), 'the rename completed')
      assert.deepEqual(
        storedQuestions(dir).filter((question) => question.card === 'spec:agent-a-ship-it').map((question) => question.n),
        [1],
        'the old key keeps its question'
      )
      assert.deepEqual(storedQuestions(dir).filter((question) => question.card === 'spec:bagus-ship-it').map((question) => question.n), [1, 2])
      assert.ok(
        worker.logs.some((line) => line === 'Rename agent-a-ship-it → bagus-ship-it: "Ship it" already has questions under tasks/bagus-ship-it.md, so those of tasks/agent-a-ship-it.md stay.'),
        JSON.stringify(worker.logs)
      )
    },
    QUESTIONS_TEAM
  ))

test('a rename that changes only the agent name leaves state/questions.json as it was', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, worker }) => {
      await waitForBoardWork()
      holdQuestions(dir, actedQuestion(1))
      await refreshUntil(worker, () => existsSync(join(dir, 'state', 'questions.json')) || undefined)
      await settle(worker, 2)
      const before = readFileSync(join(dir, 'state', 'questions.json'), 'utf8')

      const state = await renameAgent(worker, 'agent-a', 'AGENT A')
      assert.ok(state.config.agents.some((agent) => agent.id === 'agent-a'), 'the ID stays')
      await settle(worker, 2)
      assert.equal(readFileSync(join(dir, 'state', 'questions.json'), 'utf8'), before)
      assert.deepEqual(storedQuestions(dir).map((question) => [question.card, question.n]), [['spec:agent-a-ship-it', 1]])
    },
    QUESTIONS_TEAM
  ))

test('on the first read after the change, the questions of the triages the board holds show as open, with no line and no notification for them', () => {
  const triageSpec = `# Agent C\n\n---\n\n# Task: Triage — Ship it (round 1)\n\n**Priority:** P1\n**Triages:** tasks/agent-a-ship-it.md (round 1)\n\nTriage it.\n`
  const shipped = Object.assign(finish(taskA('task_1'), 'feat: ship it', TWO_FOLLOW_UPS), { completed_at: '2026-11-09 08:30:00' })
  const triaged = Object.assign(finish({ id: 'task_3', spec: triageSpec, status: 'completed', task_title: 'Agent C: Triage — Ship it (round 1)', created_at: '2026-11-09 09:00:00' }, 'Triaged', ASKS.join('\n')), { completed_at: '2026-11-09 09:10:00' })
  return withBoard(
    { 'agent-a-ship-it.md': TASK_A, 'agent-c-triage-ship-it-r1.md': triageSpec },
    async ({ dir, bin, worker, host }) => {
      boardSees(bin, [shipped, triaged])
      await refreshUntil(worker, () => existsSync(join(dir, 'state', 'questions.json')) && storedQuestions(dir).length === 2 || undefined)
      await settle(worker, 2)
      assert.deepEqual(storedQuestions(dir).map((question) => [question.n, question.status]), [[1, 'open'], [2, 'open']])
      assert.deepEqual(questionLines(dir), [], 'not news')
      assert.deepEqual(shownBodies(host), [], 'the questions of the first read are not news either')
      assert.equal((await taskACard(worker))?.openQuestions, 2)

      // The record is gone (a team folder the board read before it kept one): the triage's questions are added
      // again on the next read, and still nothing is told: the board's own events were told on the first read.
      rmSync(join(dir, 'state', 'questions.json'))
      await refreshUntil(worker, () => existsSync(join(dir, 'state', 'questions.json')) && storedQuestions(dir).length === 2 || undefined)
      await settle(worker, 2)
      assert.deepEqual(questionLines(dir), [], 'the questions of the first read are not news, on a board read before')
      assert.deepEqual(shownBodies(host), [], 'no desktop notification either')

      // A record seeded by an earlier version already holds this triage.
      writeFileSync(join(dir, 'state', 'questions.json'), JSON.stringify({ version: 1, seeded: true, triages: [triaged.id], questions: [] }))
      await settle(worker)
      assert.deepEqual(storedQuestions(dir), [])
      assert.deepEqual(questionLines(dir), [])
      assert.deepEqual(shownBodies(host), [])
    },
    { ...QUESTIONS_TEAM, tasks: [shipped, triaged] }
  )
})

test('answer --text-file records an answer with > < | & ^ % ! as written, and leaves no file in the folder the command ran in', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, worker } = ctx
      await triageAsked(ctx)
      await ensureCli(dir)
      const text = 'Retry > 3 < 5 | "never" & cap ^ 2 at 100% !now\nsecond line'
      const scratch = mkdtempSync(join(tmpdir(), 'answer-text-'))
      const cwd = mkdtempSync(join(tmpdir(), 'answer-cwd-'))
      let child: ReturnType<typeof spawn> | undefined
      return runWithCleanup(async () => {
        writeFileSync(join(scratch, 'answer.txt'), text, 'utf8')
        child = spawn(process.execPath, [join(dir, CLI_SCRIPT), 'answer', 'Ship it', '1', '--text-file', join(scratch, 'answer.txt'), 'Agent B'], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        let out = ''
        child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
        let code: number | null = null
        child.on('exit', (exit) => (code = exit ?? -1))
        await refreshUntil(worker, () => code !== null || undefined)
        assert.equal(code, 0, out)
        assert.equal(out.trim(), 'Your answer (relayed by Agent B) to question 1 of "Ship it" is recorded. Agent C acts on it in a read-only run.')
        assert.deepEqual([storedQuestions(dir)[0].answer?.text, storedQuestions(dir)[0].answer?.relayedBy], [text, 'agent-b'])
        assert.deepEqual(readdirSync(cwd), [], 'no stray file')
      }, () => {
        if (child && child.exitCode === null && child.signalCode === null) child.kill()
      }, () => removeTempFolderWithRetry(scratch), () => removeTempFolderWithRetry(cwd))
    },
    QUESTIONS_TEAM
  ))

test("Clean up waits while the lead acts on an answer, and the board closes the answer run's session with the card's by itself once it reported", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      await triageAsked(ctx)
      assert.equal((await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'three times' })).ok, true)
      const run = await answerRun(ctx, 1)
      // Its session stays open after it reports, as a worker's does, until the card's cleanup closes it.
      fake.workers.push(retained(run.id))
      decide(dir, 'agent-a-ship-it.md', 'Closed')
      await waitForTaskA(worker, (item) => item.column === 'Done')
      const before = cleanupCalls(fake).length
      const waiting = (await worker.request('task.cleanup', { key: TASK_A_KEY })) as { message: string; waits?: boolean }
      assert.equal(waiting.message, ANSWER_WAITS)
      assert.equal(waiting.waits, true)
      assert.deepEqual(fake.stops, [])
      assert.equal(cleanupCalls(fake).length, before, 'no session of the card is closed while the lead acts')
      assert.equal(workerState(fake)[run.id], 'retained')
      await leadActs(ctx, run, '- [none] Retry policy — the client retries already (src/client.ts)', 1)
      // No Clean up click: the board closes the sessions once the run reported.
      await refreshUntil(worker, () => (workerState(fake)[run.id] === 'released' ? true : undefined))
    },
    QUESTIONS_TEAM
  ))

// The cleanup waits for the lead's running triage or answer run, and runs by itself once the last one ended.
type Worker = Ctx['worker']
const hasBranch = (repo: string, branch: string) => String(git(repo, 'branch', '--list', branch)).trim() !== ''
const releases = (fake: FakeOrca) => fake.calls.filter((call) => call === 'orchestration worker-release').length
const STOP_HINT = "Stop in the card's details on the board ends this run and cleans up now. Anything this run has not written yet is lost."
const TRIAGE_WAITS = `The cleanup waits: Agent C's triage of round 1 is still running. It runs by itself once Agent C reports. ${STOP_HINT}`
const ANSWER_WAITS = `The cleanup waits: Agent C is still acting on your answer to question 1. It runs by itself once Agent C reports. ${STOP_HINT}`
const allReleased = (fake: FakeOrca, ids: string[]) => ids.every((id) => workerState(fake)[id] === 'released') || undefined

/** Ship it's round is approved and Agent C's triage started: its task works, and the board read it. */
async function triageWorks(ctx: Ctx): Promise<OrcaTaskRow> {
  const { dir, bin, fake, worker } = ctx
  await approvedRound(ctx, TWO_FOLLOW_UPS)
  await refreshUntil(worker, () => (fake.tasks.length === 3 ? triageStarts(fake)[0] : undefined))
  await startRecorded(dir, fake.tasks[2].id)
  boardSees(bin, fake.tasks)
  return fake.tasks[2]
}

/** Orca keeps a worker's terminal after it reports: the card's work, its review and the triage, and each `extra` task. */
function keepSessions(ctx: Ctx, ...extra: string[]): void {
  ctx.fake.workers.push(...['task_1', 'task_2', 'task_3', ...extra].map(retained))
  boardSeesWorkers(ctx.bin, ctx.fake.workers)
}

/** The lead's triage reports with `lines`. */
function triageReports(ctx: Ctx, task: OrcaTaskRow, lines: string[]): void {
  Object.assign(finish(task, 'Triaged', lines.join('\n')), { completed_at: orcaNow() })
  boardSees(ctx.bin, ctx.fake.tasks)
}

const closeCard = (worker: Worker) => worker.request('task.move', { key: TASK_A_KEY, to: 'Done', verdict: 'Closed' }) as Promise<{ message: string }>
const cleanupLog = (dir: string) => logLines(dir).filter((line) => line.type === 'cleanup').map((line) => line.text)

/**
 * A Closed card whose cleanup waits for the lead's answer run and a second round's triage: both tasks work, and the
 * card's other sessions stay open.
 */
async function closedCardWaitingForAnswerAndSecondTriage(ctx: Ctx): Promise<OrcaTaskRow> {
  const { dir, bin, fake, worker } = ctx
  await triageAsked(ctx)
  assert.equal((await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'three times' })).ok, true)
  const run = await answerRun(ctx, 1)
  // The triage already reported its questions; another round's triage still runs.
  const spec = TRIAGE_C.replace('(round 1)', '(round 2)')
  writeFileSync(join(dir, 'tasks', 'agent-c-triage-ship-it-r2.md'), spec)
  const triage = { id: 'task_second_triage', spec, task_title: 'Agent C: Triage — Ship it (round 2)', status: 'dispatched', created_at: orcaNow() }
  fake.tasks.push(triage)
  boardSees(bin, fake.tasks)
  keepSessions(ctx, run.id, triage.id)
  await closeCard(worker)
  return run
}

const RENAMED_TASK_A_KEY = 'spec:renamed-engineer-ship-it'
const saveEngineerName = (worker: Worker, name: string) =>
  waitForAgentRename(
    () => worker.request('team.saveAgent', { agent: { ...AGENT_A, name, team: null, model: null, effort: null, color: '#3b82f6', note: '' }, prompt: '# Agent A\nYou build.\n', create: false }) as Promise<TeamState>,
    `the engineer rename to "${name}"`
  )
const mergeStatus = async (worker: Worker, key: string) =>
  ((await worker.request('task.mergeStatus', { key })) as { view: MergeView | null }).view

test("renaming an agent keeps a merged card's cleanup waiting until the lead reports", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      const repo = dirname(dir)
      wt = taskACommit(repo, fake)
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      await worker.request('task.merge', { key: TASK_A_KEY })
      const merged = await mergeEnd(worker)
      assert.equal(merged.phase, 'merged', merged.message ?? undefined)
      assert.equal(merged.cleanup, TRIAGE_WAITS)
      await refreshUntil(worker, () => cleanupLog(dir).includes(`cleanup: ${TRIAGE_WAITS}`) || undefined)

      const waiting = host.data().storage.cleanupWait
      assert.deepEqual(waiting, { [dir]: [TASK_A_KEY] })
      const sameId = await saveEngineerName(worker, 'AGENT A')
      assert.equal(sameId.config.agents.find((agent) => agent.id === AGENT_A.id)?.name, 'AGENT A')
      assert.deepEqual(host.data().storage.cleanupWait, waiting)

      await saveEngineerName(worker, 'Renamed Engineer')
      const board = (await worker.request('board.load', { force: true })) as BoardResult
      assert.ok(board.ok)
      const card = board.snapshot.items.find((item) => item.key === RENAMED_TASK_A_KEY)
      assert.deepEqual([card?.specFile, card?.column], ['tasks/renamed-engineer-ship-it.md', 'Done'])
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [RENAMED_TASK_A_KEY] })
      const view = await mergeStatus(worker, RENAMED_TASK_A_KEY)
      assert.deepEqual([view?.key, view?.cleanup, view?.cleanupLeft], [RENAMED_TASK_A_KEY, TRIAGE_WAITS, true])
      await settle(worker, 2)
      assert.ok(existsSync(wt))
      assert.deepEqual(cleanupCalls(fake), [])

      triageReports(ctx, triage, ASKS)
      const cleaned = await refreshUntil(worker, () => mergePosts(worker).find((entry) => entry.key === RENAMED_TASK_A_KEY && entry.cleanupResult))
      assert.equal(cleaned.cleanupLeft, false)
      assert.ok(!existsSync(wt), 'the worktree was removed')
      assert.deepEqual(host.data().storage.cleanupWait, {})
      assert.deepEqual(await mergeStatus(worker, RENAMED_TASK_A_KEY), cleaned)
      const lines = cleanupLog(dir)
      assert.equal(lines.length, 2)
      assert.match(lines[1], /^cleanup: Closed 3 sessions of the task\. Removed the worktree/)
      assert.equal(fake.calls.filter((call) => call === 'worktree rm').length, 1)
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

test("renaming an agent moves a card's conflicting Merge section to its new key", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      const repo = dirname(dir)
      wt = taskACommit(repo, fake)
      writeFileSync(join(repo, 'README.md'), '# Repo, elsewhere\n')
      git(repo, 'commit', '-q', '-am', 'feat: elsewhere')
      await approvedRound(ctx, NO_FOLLOW_UPS)
      await worker.request('board.load', { force: true })
      await worker.request('task.merge', { key: TASK_A_KEY })
      const conflict = await mergeEnd(worker)
      assert.equal(conflict.phase, 'conflict')
      assert.deepEqual(conflict.conflicts, ['README.md'])
      await checksCleanedUp(repo)
      const before = await mergeStatus(worker, TASK_A_KEY)
      assert.equal(before?.phase, 'conflict')
      const stored = host.data().storage.mergeViews

      await saveEngineerName(worker, 'AGENT A')
      assert.deepEqual(host.data().storage.mergeViews, stored)
      assert.deepEqual(await mergeStatus(worker, TASK_A_KEY), before)

      await saveEngineerName(worker, 'Renamed Engineer')
      const board = (await worker.request('board.load')) as BoardResult
      assert.ok(board.ok)
      assert.equal(board.snapshot.items.find((item) => item.key === RENAMED_TASK_A_KEY)?.column, 'Under Review')
      assert.deepEqual(await mergeStatus(worker, RENAMED_TASK_A_KEY), { ...before, key: RENAMED_TASK_A_KEY })
      assert.deepEqual(host.data().storage.mergeViews, { [dir]: { [RENAMED_TASK_A_KEY]: { ...conflict, key: RENAMED_TASK_A_KEY } } })
      assert.equal(await mergeStatus(worker, TASK_A_KEY), null)
    },
    { agents: [AGENT_A, AGENT_B], git: true }
  ), () => removeTempFolder(wt))
})

test('a waiting review follows a renamed agent and starts its existing spec once after reload', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker, host }) => {
      const refused = 'Orca could not open a terminal.'
      fake.failStart = refused
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      const refusals = () => notices(worker).filter((message) => message.includes(refused))
      await worker.command('orchestra-board.refresh')
      await waitFor(() => refusals()[0])
      const spec = specArg(fake.starts[0])
      const reviewFile = join(dir, 'tasks', spec)
      assert.match(readFileSync(reviewFile, 'utf8'), /\*\*Reviews:\*\* tasks\/agent-a-ship-it\.md/)
      assert.deepEqual(waitingReviews(host, dir), { [TASK_A_KEY]: { round: 1, reviewer: AGENT_B.id } })
      // Once the review is picked, the saved wait is what lets the board start it after a reload.
      const team = (await worker.request('team.load')) as TeamState
      await worker.request('team.saveBoard', { board: { ...team.config.board, reviews: 'ask' } })

      const waiting = host.data().storage.reviewWait
      await saveEngineerName(worker, 'AGENT A')
      assert.deepEqual(host.data().storage.reviewWait, waiting)

      await saveEngineerName(worker, 'Renamed Engineer')
      assert.deepEqual(waitingReviews(host, dir), { [RENAMED_TASK_A_KEY]: { round: 1, reviewer: AGENT_B.id } })
      const written = readFileSync(reviewFile, 'utf8')
      assert.match(written, /\*\*Reviews:\*\* tasks\/renamed-engineer-ship-it\.md/)
      await waitFor(() => refusals()[1])
      assert.equal(fake.made.length, 0)
      await worker.deactivate()
      fake.failStart = undefined

      const reloaded = await mountCheckedWorker(workerModule, { host })
      try {
        await waitFor(() => reviewStarted(reloaded)[0])
        boardSees(bin, fake.tasks)
        await settle(reloaded, 2)
        assert.deepEqual(fake.made.map(specArg), [spec])
        assert.equal(fake.tasks[1].spec, written)
        assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), [spec, 'renamed-engineer-ship-it.md'].sort())
        assert.deepEqual(host.data().storage.reviewWait, {})
        const board = (await reloaded.request('board.load')) as BoardResult
        assert.ok(board.ok)
        assert.equal(board.snapshot.items.find((item) => item.key === RENAMED_TASK_A_KEY)?.state, 'reviewing')
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    { agents: [AGENT_A, AGENT_B], board: { reviews: 'auto', picker: 'lead', lead: AGENT_B.id } }
  ))

nodeTest('a review waiting to start keeps its wait when an agent rename lands while the pass runs toward it', (t) =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async ({ dir, bin, fake, worker, host }) => {
      const refused = 'Orca could not open a terminal.'
      fake.failStart = refused
      fake.tasks.push(taskA('task_1'))
      boardSees(bin, fake.tasks)
      const refusals = () => notices(worker).filter((message) => message.includes(refused))
      await worker.command('orchestra-board.refresh')
      await waitFor(() => refusals()[0])
      await waitForBoardWork()
      // The review's spec was written and its start refused: the kept wait is what finishes it.
      const spec = specArg(fake.starts[0])
      assert.deepEqual(waitingReviews(host, dir), { [TASK_A_KEY]: { round: 1, reviewer: AGENT_B.id } })
      // The team's rules pick no reviewer now, so only that wait starts this review.
      const team = (await worker.request('team.load')) as TeamState
      await worker.request('team.saveBoard', { board: { ...team.config.board, reviews: 'ask' } })

      // Hold the pass at the end of its queue settlement, so the review settlement it guards is reached while the
      // rename is still moving the review's own entry.
      await racePassWithRename(t, ReviewWait.prototype, TASK_A_KEY, (holdPass) => {
        const stamp = ReadySince.prototype.stamp
        t.mock.method(ReadySince.prototype, 'stamp', async function (this: ReadySince, ...args: Parameters<typeof stamp>) {
          await stamp.apply(this, args)
          await holdPass()
        })
      }, async ({ pass, resume, held, startRename }) => {
        await loadBoard(worker)
        await pass.wait()
        startRename(saveEngineerName(worker, 'Renamed Engineer'))
        await held.wait()
        // A refresh lands: the board lists the cards under their new names.
        const during = await loadBoard(worker)
        assert.ok(during.items.some((item) => item.key === RENAMED_TASK_A_KEY))
        resume.open()
        await letPassReachRenameWait()
      })
      await waitForBoardWork()
      // The wait kept the entry for the rename to move; the start the pass then tried was refused again.
      assert.deepEqual(waitingReviews(host, dir), { [RENAMED_TASK_A_KEY]: { round: 1, reviewer: AGENT_B.id } })
      fake.failStart = undefined
      // A person's refresh retries the start the pass gave up on.
      await loadBoard(worker)
      await waitFor(() => reviewStarted(worker)[0])
      await waitForBoardWork()
      // Once, from the spec already written.
      assert.deepEqual(fake.made.map(specArg), [spec])
      assert.deepEqual(host.data().storage.reviewWait, {})
    },
    { agents: [AGENT_A, AGENT_B], board: { reviews: 'auto', picker: 'lead', lead: AGENT_B.id } }
  ))

nodeTest('a cleanup waiting for the lead keeps its wait when an agent rename lands while the pass runs toward it', (t) => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      const repo = dirname(dir)
      wt = taskACommit(repo, fake)
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      await worker.request('task.merge', { key: TASK_A_KEY })
      const merged = await mergeEnd(worker)
      assert.equal(merged.phase, 'merged', merged.message ?? undefined)
      assert.equal(merged.cleanup, TRIAGE_WAITS)
      await refreshUntil(worker, () => cleanupLog(dir).includes(`cleanup: ${TRIAGE_WAITS}`) || undefined)
      await waitForBoardWork()
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [TASK_A_KEY] })

      // Hold the pass past startReviews' wait for a rename, before its review settlement, so the cleanup settlement
      // it guards is reached while the rename is still moving the cleanup's own entry.
      await racePassWithRename(t, CleanupWait.prototype, TASK_A_KEY, (holdPass) => {
        const settleReviews = ReviewWait.prototype.settle
        t.mock.method(ReviewWait.prototype, 'settle', async function (this: ReviewWait, ...args: Parameters<typeof settleReviews>) {
          await holdPass()
          return settleReviews.apply(this, args)
        })
      }, async ({ pass, resume, held, startRename }) => {
        await loadBoard(worker)
        await pass.wait()
        startRename(saveEngineerName(worker, 'Renamed Engineer'))
        await held.wait()
        // A refresh lands: the board lists the cards under their new names.
        const during = await loadBoard(worker)
        assert.ok(during.items.some((item) => item.key === RENAMED_TASK_A_KEY))
        resume.open()
        await letPassReachRenameWait()
      })
      await waitForBoardWork()
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [RENAMED_TASK_A_KEY] })
      assert.ok(existsSync(wt), 'the worktree stays while the lead works')

      // The lead reports: the cleanup runs by itself, on the card under its new name.
      triageReports(ctx, triage, ASKS)
      const cleaned = await refreshUntil(worker, () => mergePosts(worker).find((entry) => entry.key === RENAMED_TASK_A_KEY && entry.cleanupResult))
      assert.equal(cleaned.cleanupLeft, false)
      assert.ok(!existsSync(wt), 'the worktree was removed')
      assert.deepEqual(host.data().storage.cleanupWait, {})
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

/** The worker and the board reader talk to separate stand-ins. Both see Orca settle the dispatch on Stop. */
function mirrorCleanupStops({ bin, fake }: Ctx, ...taskIds: string[]): void {
  for (const taskId of taskIds) fake.shows[`ctx_${taskId}`] = { runId: 'run_board', taskId, state: 'ready', liveness: 'live', activity: 'idle' }
  fake.onDispatchSettled = (dispatchId, state) => {
    const worker = fake.workers.find((row) => row.dispatchId === dispatchId)
    if (worker) worker.state = state
    boardSeesWorkers(bin, fake.workers)
    boardSees(bin, fake.tasks)
  }
}

const stopForCleanup = (worker: Worker) => worker.request('task.cleanup', { key: TASK_A_KEY, stop: true }) as Promise<{ message: string; waits?: boolean; notStopped?: string[] }>
const cleanupDetail = async (worker: Worker) => ((await worker.request('board.item', { key: TASK_A_KEY })) as { item: BoardItem }).item
const cleanupHoldPosts = (worker: { posts: readonly { event: string; payload?: unknown }[] }, key = TASK_A_KEY) =>
  worker.posts.filter((entry) => entry.event === 'cleanup.runsChanged' && entry.payload !== null && typeof entry.payload === 'object' && 'key' in entry.payload && entry.payload.key === key)

for (const abandoned of [false, true]) {
  test(`Stop for cleanup of a Merged card settles its paused triage${abandoned ? ' through a confirmed abandon' : ''} and the board finishes the cleanup`, () => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      { 'agent-a-ship-it.md': TASK_A },
      async (ctx) => {
        const { dir, bin, fake, worker, host } = ctx
        const repo = dirname(dir)
        wt = taskACommit(repo, fake)
        const triage = await triageWorks(ctx)
        keepSessions(ctx)
        mirrorCleanupStops(ctx, triage.id)
        await worker.request('board.load', { force: true })
        const dispatchId = `ctx_${triage.id}`
        if (abandoned) fake.stopFailures[dispatchId] = 'stop_unknown'
        sendMail(bin, { ...idleTurn, payload: { ...idleTurn.payload, taskId: triage.id, dispatchId } })
        await waitFor(() => {
          const attention = host.data().storage.attention as Record<string, Record<string, AttentionEntry>> | undefined
          return attention?.[dir]?.[triage.id]?.kind === 'paused' || undefined
        }, 15_000)
        await assert.rejects(() => stopForCleanup(worker), /Only a Done card is cleaned up/)
        assert.deepEqual(fake.stops, [])

        await worker.request('task.merge', { key: TASK_A_KEY })
        const waiting = await mergeEnd(worker)
        assert.equal(waiting.phase, 'merged', waiting.message ?? '')
        assert.equal(waiting.cleanup, TRIAGE_WAITS)
        await waitForTaskA(worker, (item) => item.column === 'Done')
        assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting, { message: TRIAGE_WAITS, runs: ["Agent C's triage of round 1"] })

        const result = await stopForCleanup(worker)
        assert.match(result.message, /^Stopped Agent C's triage of round 1\. The cleanup runs by itself\.$/)
        assert.deepEqual(fake.stops, abandoned ? [] : [dispatchId])
        assert.deepEqual(fake.abandons, abandoned ? [dispatchId] : [])
        // No refresh requests: Stop itself triggers the pass that removes the worktree.
        const after = await waitFor(() => mergePosts(worker).find((view) => view.cleanupResult))
        assert.deepEqual([after.cleanupResult?.worktree.state, after.cleanupResult?.branch.state, after.cleanupLeft], ['done', 'done', false])
        assert.equal(after.cleanupResult?.sessions.closed, 3)
        assert.ok(!existsSync(wt) && !hasBranch(repo, SHIP_A_BRANCH))
        assert.ok(allReleased(fake, ['task_1', 'task_2', triage.id]))
        assert.equal((await cleanupDetail(worker)).cleanupWaiting, undefined)
        assert.ok((await questionHistory(worker)).some((step) => step.title.startsWith('Triage stopped') && step.detail.includes('nothing was triaged')))
        await settle(worker, 2)
        assert.deepEqual([releases(fake), fake.calls.filter((call) => call === 'worktree rm').length], [3, 1])
      },
      { ...QUESTIONS_TEAM, git: true }
    ), () => removeTempFolder(wt))
  })
}

test("Stop for cleanup of a Closed card stops the lead's answer run and leaves the person's answer", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { fake, worker } = ctx
      await triageAsked(ctx)
      assert.equal((await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'three times' })).ok, true)
      const run = await answerRun(ctx, 1)
      keepSessions(ctx, run.id)
      mirrorCleanupStops(ctx, run.id)
      await closeCard(worker)
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting, { message: ANSWER_WAITS, runs: ["Agent C's run on your answer to question 1"] })

      const result = await stopForCleanup(worker)
      assert.match(result.message, /^Stopped Agent C's run on your answer to question 1\./)
      assert.deepEqual(fake.stops, [`ctx_${run.id}`])
      await waitFor(() => worker.posts.some((entry) => entry.event === 'cleanup.finished') || undefined)
      assert.ok(allReleased(fake, ['task_1', 'task_2', 'task_3', run.id]))
      const detail = await cleanupDetail(worker)
      assert.equal(detail.cleanupWaiting, undefined)
      assert.equal(detail.cleanup, null)
      const question = detail.questions?.find((entry) => entry.n === 1)
      assert.ok(question)
      assert.equal(question.answer?.text, 'three times')
      assert.equal(questionStatusText(question, () => 'Agent C'), 'answered · Agent C did not act on it')
    },
    QUESTIONS_TEAM
  ))

test("between a Stop that ended every run and the cleanup it runs, the card's details say the cleanup is about to run and offer no Stop", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { fake, worker } = ctx
      await triageAsked(ctx)
      assert.equal((await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'three times' })).ok, true)
      const run = await answerRun(ctx, 1)
      keepSessions(ctx, run.id)
      mirrorCleanupStops(ctx, run.id)
      await closeCard(worker)
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting, { message: ANSWER_WAITS, runs: ["Agent C's run on your answer to question 1"] })

      // The cleanup the pass runs once the run is stopped is held at its first session. Stop's request waits for the
      // refresh only, and the pass starts after it on its own, so what the details say between the stop and the cleanup
      // is readable meanwhile by polling board.item.
      let release = () => {}
      fake.holds['orchestration worker-release'] = new Promise<void>((resolve) => {
        release = resolve
      })
      const stopped = stopForCleanup(worker)
      const between = await waitFor(async () => {
        const waiting = (await cleanupDetail(worker)).cleanupWaiting
        return waiting?.message === cleanupAboutToRunText ? waiting : undefined
      }, 15_000, "the card's cleanup about to run")
      assert.deepEqual(between, { message: cleanupAboutToRunText, runs: [] })
      release()
      const result = await stopped
      assert.match(result.message, /^Stopped Agent C's run on your answer to question 1\. The cleanup runs by itself\.$/)
      await waitFor(() => worker.posts.some((entry) => entry.event === 'cleanup.finished') || undefined)
      assert.equal((await cleanupDetail(worker)).cleanupWaiting, undefined)
    },
    QUESTIONS_TEAM
  ))

test("the open details say a Closed card's cleanup is about to run as soon as its only run reports, before the cleanup", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { fake, worker } = ctx
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      await closeCard(worker)
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting, { message: TRIAGE_WAITS, runs: ["Agent C's triage of round 1"] })

      // The cleanup is held at its first session, so the moment its wait ends can be read before its outcome is saved.
      const release = deferred()
      fake.holds['orchestration worker-release'] = release.promise
      triageReports(ctx, triage, ASKS)
      const event = await refreshUntil(worker, () => cleanupHoldPosts(worker)[0], "the event for the card whose cleanup wait ended")
      assert.ok(!worker.posts.some((entry) => entry.event === 'cleanup.finished'), 'the cleanup has not saved its outcome yet')
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting, { message: cleanupAboutToRunText, runs: [] })
      release.resolve()
      const finished = await waitFor(() => worker.posts.find((entry) => entry.event === 'cleanup.finished'))
      assert.ok(worker.posts.indexOf(event) < worker.posts.indexOf(finished), 'the event for the card comes before cleanup.finished')
      assert.equal((await cleanupDetail(worker)).cleanupWaiting, undefined)
    },
    QUESTIONS_TEAM
  ))

test("the open details stop naming the run on an answer as soon as it reports, with no Stop, before the cleanup", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { fake, worker } = ctx
      await triageAsked(ctx)
      assert.equal((await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'three times' })).ok, true)
      const run = await answerRun(ctx, 1)
      keepSessions(ctx, run.id)
      await closeCard(worker)
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting, { message: ANSWER_WAITS, runs: ["Agent C's run on your answer to question 1"] })

      const release = deferred()
      fake.holds['orchestration worker-release'] = release.promise
      await leadActs(ctx, run, '- [none] Retry policy — the client retries already (src/client.ts)', 1)
      const event = await waitFor(() => cleanupHoldPosts(worker)[0], WAIT_MS, 'the event for the card whose answer run ended')
      assert.ok(!worker.posts.some((entry) => entry.event === 'cleanup.finished'), 'the cleanup has not saved its outcome yet')
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting, { message: cleanupAboutToRunText, runs: [] })
      release.resolve()
      const finished = await waitFor(() => worker.posts.find((entry) => entry.event === 'cleanup.finished'))
      assert.ok(worker.posts.indexOf(event) < worker.posts.indexOf(finished), 'the event for the card comes before cleanup.finished')
      assert.equal((await cleanupDetail(worker)).cleanupWaiting, undefined)
    },
    QUESTIONS_TEAM
  ))

/** Holds one pass at the selected boundary, then lands the first read of the ended triage before releasing it. */
async function reportTriageDuringCleanupPass(ctx: Ctx, triage: OrcaTaskRow, after: 'announceCleanupHoldChanges' | 'checkTriages'): Promise<void> {
  const { worker } = ctx
  await waitForBoardWork()
  const release = deferred()
  let held = false
  workerModule.setCleanupPassGateForTests(async (step) => {
    if (step !== after) return
    held = true
    await release.promise
  })
  try {
    await worker.request('board.load', { force: true })
    await waitFor(() => held || undefined, WAIT_MS, `the pass after ${after}`)
    triageReports(ctx, triage, ASKS)
    await worker.request('board.load', { force: true })
  } finally {
    workerModule.setCleanupPassGateForTests(null)
    release.resolve()
  }
}

test('a Closed card announces the end of its cleanup wait when the triage reports after the comparison', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { fake, worker } = ctx
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      assert.ok((await closeCard(worker)).message.endsWith(TRIAGE_WAITS))

      await reportTriageDuringCleanupPass(ctx, triage, 'announceCleanupHoldChanges')
      await waitForBoardWork()
      const finished = worker.posts.filter((entry) => entry.event === 'cleanup.finished')
      assert.equal(finished.length, 1, 'the queued pass finishes the cleanup once')
      const changes = cleanupHoldPosts(worker)
      assert.equal(changes.length, 1, 'the end of the wait was announced')
      assert.ok(worker.posts.indexOf(changes[0]) < worker.posts.indexOf(finished[0]), 'the announcement comes before cleanup finishes')
      assert.equal(releases(fake), 3, 'each session is released once')
    },
    QUESTIONS_TEAM
  ))

test('a Merged card keeps the triage worktree comparison when the triage reports after triages were checked', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      wt = taskACommit(dirname(dir), fake)
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      await worker.request('task.merge', { key: TASK_A_KEY })
      const merged = await mergeEnd(worker)
      assert.equal(merged.phase, 'merged', merged.message ?? undefined)
      assert.equal(merged.cleanup, TRIAGE_WAITS)
      assert.ok(existsSync(wt))

      await reportTriageDuringCleanupPass(ctx, triage, 'checkTriages')
      await waitForBoardWork()
      assert.equal(worker.posts.filter((entry) => entry.event === 'cleanup.finished').length, 1)
      assert.ok(!existsSync(wt), 'the cleanup removed the worktree')
      const comparison = historyOf(dir, 'agent-a-ship-it')?.linked?.find((entry) => entry.taskId === triage.id)?.worktree
      assert.equal(comparison?.changed, null, 'history records that the triage left the worktree unchanged')
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

test('when one of two runs a cleanup waits for ends, the open details name only the other and the cleanup still waits', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      const run = await closedCardWaitingForAnswerAndSecondTriage(ctx)
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting?.runs, ["Agent C's triage of round 2", "Agent C's run on your answer to question 1"])

      await leadActs(ctx, run, '- [none] Retry policy — the client retries already (src/client.ts)', 1)
      await waitFor(() => cleanupHoldPosts(worker)[0], WAIT_MS, 'the event for the card whose answer run ended')
      const roundTwo = `The cleanup waits: Agent C's triage of round 2 is still running. It runs by itself once Agent C reports. ${STOP_HINT}`
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting, { message: roundTwo, runs: ["Agent C's triage of round 2"] })
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [TASK_A_KEY] }, 'the cleanup still waits for the triage')
      assert.deepEqual(cleanupCalls(fake), [], 'the cleanup did not run')
      assert.ok(!worker.posts.some((entry) => entry.event === 'cleanup.finished'))
    },
    QUESTIONS_TEAM
  ))

test('a refresh during which the runs a cleanup waits for do not change posts no event for the card', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { worker } = ctx
      const run = await closedCardWaitingForAnswerAndSecondTriage(ctx)
      await settle(worker, 2)
      assert.deepEqual(cleanupHoldPosts(worker), [], 'nothing changed yet')

      await leadActs(ctx, run, '- [none] Retry policy — the client retries already (src/client.ts)', 1)
      await waitFor(() => cleanupHoldPosts(worker)[0], WAIT_MS, 'the event for the card whose answer run ended')
      assert.equal(cleanupHoldPosts(worker).length, 1)
      await settle(worker, 2)
      assert.equal(cleanupHoldPosts(worker).length, 1, 'a refresh that changes nothing about the runs posts nothing')
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting?.runs, ["Agent C's triage of round 2"])
    },
    QUESTIONS_TEAM
  ))

test("a Merged card's details say its cleanup is about to run while the outcome is saved, and stop once it is posted", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      const repo = dirname(dir)
      wt = taskACommit(repo, fake)
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      await worker.request('task.merge', { key: TASK_A_KEY })
      const merged = await mergeEnd(worker)
      assert.equal(merged.phase, 'merged', merged.message ?? undefined)
      assert.equal(merged.cleanup, TRIAGE_WAITS)

      // Held after the cleanup ran and before the board reads what it left: in that window the details still say the
      // cleanup is about to run, and the stored wait sentence does not show.
      const readingLeft = deferred()
      const reached = { value: false }
      workerModule.setAfterCleanupRunGateForTests(async () => {
        reached.value = true
        await readingLeft.promise
      })
      triageReports(ctx, triage, ASKS)
      await worker.request('board.load', { force: true })
      await waitFor(() => reached.value || undefined, WAIT_MS, 'the held-back cleanup')
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [TASK_A_KEY] })
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting, { message: cleanupAboutToRunText, runs: [] })
      assert.ok(!mergePosts(worker).some((view) => view.cleanupResult), 'the outcome is not saved while the board reads what the cleanup left')
      readingLeft.resolve()
      await waitFor(() => mergePosts(worker).find((view) => view.cleanupResult), WAIT_MS, "the cleanup's saved outcome")
      assert.equal((await cleanupDetail(worker)).cleanupWaiting, undefined)
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

test('Stop for cleanup stops and names both lead runs that hold the wait', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      await triageAsked(ctx)
      assert.equal((await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'three times' })).ok, true)
      const run = await answerRun(ctx, 1)
      // An earlier triage reported the question while another round's triage still runs.
      const spec = TRIAGE_C.replace('(round 1)', '(round 2)')
      writeFileSync(join(dir, 'tasks', 'agent-c-triage-ship-it-r2.md'), spec)
      const triage = { id: 'task_second_triage', spec, task_title: 'Agent C: Triage — Ship it (round 2)', status: 'dispatched', created_at: orcaNow() }
      fake.tasks.push(triage)
      boardSees(bin, fake.tasks)
      keepSessions(ctx, run.id, triage.id)
      mirrorCleanupStops(ctx, run.id, triage.id)
      await closeCard(worker)
      const names = ["Agent C's triage of round 2", "Agent C's run on your answer to question 1"]
      assert.deepEqual((await cleanupDetail(worker)).cleanupWaiting?.runs, names)

      const result = await stopForCleanup(worker)
      assert.equal(result.message, "Stopped Agent C's triage of round 2 and Agent C's run on your answer to question 1. The cleanup runs by itself.")
      assert.deepEqual(result.notStopped ?? [], [])
      assert.deepEqual(fake.stops, [`ctx_${triage.id}`, `ctx_${run.id}`])
      await waitFor(() => allReleased(fake, ['task_1', 'task_2', 'task_3', run.id, triage.id]))
    },
    QUESTIONS_TEAM
  ))

test('an unconfirmed stop names the triage and keeps the wait, the worktree, the branch and the sessions', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      const repo = dirname(dir)
      wt = taskACommit(repo, fake)
      git(repo, 'merge', '-q', '--no-edit', SHIP_A_BRANCH)
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      mirrorCleanupStops(ctx, triage.id)
      const dispatchId = `ctx_${triage.id}`
      fake.stopFailures[dispatchId] = 'stop_unknown'
      fake.abandonFailures.push(dispatchId)
      await worker.request('task.move', { key: TASK_A_KEY, to: 'Done', verdict: 'Merged' })

      const result = await stopForCleanup(worker)
      assert.match(result.message, /^Could not stop Agent C's triage of round 1\./)
      assert.deepEqual(result.notStopped, ["Agent C's triage of round 1"])
      assert.equal(result.waits, true)
      await settle(worker, 2)
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [TASK_A_KEY] })
      assert.equal((await cleanupDetail(worker)).cleanupWaiting?.message, TRIAGE_WAITS)
      assert.deepEqual(cleanupCalls(fake), [])
      assert.ok(existsSync(wt) && hasBranch(repo, SHIP_A_BRANCH))
      assert.deepEqual(workerState(fake), { task_1: 'retained', task_2: 'retained', task_3: 'retained' })
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

test("a card merged by Approve & merge while the lead's triage works keeps its worktree, branch and the triage's session; the Cleanup step says it waits, and the board cleans up by itself when the triage reports", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      const repo = dirname(dir)
      wt = taskACommit(repo, fake)
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      await worker.request('task.merge', { key: TASK_A_KEY })
      const waiting = await mergeEnd(worker)
      assert.equal(waiting.phase, 'merged', `${waiting.message} ${JSON.stringify(waiting.steps)}`)
      assert.equal(waiting.cleanup, TRIAGE_WAITS)
      assert.deepEqual([waiting.cleanupResult ?? null, waiting.cleanupLeft], [null, true], 'nothing was done, and Clean up is offered')
      assert.ok(existsSync(wt) && hasBranch(repo, 'orchestra/agent-a-ship-it'), 'the worktree and the branch stay')
      assert.deepEqual(workerState(fake), { task_1: 'retained', task_2: 'retained', task_3: 'retained' }, "the triage's session is not cut off")
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [TASK_A_KEY] }, 'the wait is kept with the card')
      const waitLine = `cleanup: ${TRIAGE_WAITS}`
      // The merged view can arrive before its cleanup line is written to disk.
      const waitingLines = await refreshUntil(worker, () => {
        const lines = cleanupLog(dir)
        return lines.includes(waitLine) ? lines : undefined
      }, 'the cleanup wait line in the event log')
      assert.deepEqual(waitingLines, [waitLine])
      await settle(worker, 2)
      assert.deepEqual(cleanupCalls(fake), [], 'a refresh while the triage works changes nothing')
      assert.equal(storedQuestions(dir).length, 0)

      // The triage reports, with two questions: the board cleans up by itself.
      triageReports(ctx, triage, ASKS)
      const after = await refreshUntil(worker, () => mergePosts(worker).find((view) => view.cleanupResult))
      assert.deepEqual(after.cleanupResult?.sessions, { closed: 3, moved: 0, kept: [], error: null })
      assert.deepEqual([after.cleanupResult?.worktree.state, after.cleanupResult?.branch.state, after.cleanupLeft], ['done', 'done', false])
      assert.match(after.cleanup ?? '', /^Closed 3 sessions of the task\. Removed the worktree and deleted the branch orchestra\/agent-a-ship-it/)
      assert.ok(!existsSync(wt) && !hasBranch(repo, 'orchestra/agent-a-ship-it'), 'the worktree and the landed branch are removed')
      assert.deepEqual(workerState(fake), { task_1: 'released', task_2: 'released', task_3: 'released' })
      const stored = ((await worker.request('task.mergeStatus', { key: TASK_A_KEY })) as { view: MergeView }).view
      assert.deepEqual([stored.cleanup, stored.cleanupLeft], [after.cleanup, false], "the Merge section keeps the cleanup's outcome")
      assert.deepEqual(Object.keys(host.data().storage.cleanupWait ?? {}), [], 'the wait is over')
      const closedLine = /^cleanup: Closed 3 sessions of the task\. Removed the worktree and deleted the branch/
      const lines = await refreshUntil(worker, () => {
        const entries = cleanupLog(dir)
        return entries.includes(waitLine) && entries.some((entry) => closedLine.test(entry)) ? entries : undefined
      }, 'the cleanup wait and automatic cleanup lines in the event log')
      assert.equal(lines.length, 2, 'the wait, then the cleanup that ran by itself')
      assert.equal(lines[0], waitLine)
      assert.match(lines[1], closedLine)

      // The triage's report is read as finished: its History entry lists its tasks, its questions are the card's open ones.
      const steps = await questionHistory(worker)
      assert.ok(!steps.some((step) => step.title.startsWith('Triage stopped')))
      assert.ok(steps.some((step) => step.title.startsWith('Agent C triaged') && step.detail.includes('Retry the upload on a timeout')))
      assert.deepEqual(storedQuestions(dir).map((question) => [question.n, question.status, question.closed]), [[1, 'open', null], [2, 'open', null]])
      assert.equal((await taskACard(worker))?.openQuestions, 2)
      const loggedQuestions = await refreshUntil(worker, () => {
        const count = questionLines(dir).length
        return count >= 2 ? count : undefined
      }, 'the two triage question lines in the event log')
      assert.equal(loggedQuestions, 2)

      // Once cleaned up, nothing more happens: a click and a later pass find nothing left.
      await settle(worker, 2)
      await worker.request('task.cleanup', { key: TASK_A_KEY })
      assert.deepEqual([releases(fake), fake.calls.filter((call) => call === 'worktree rm').length], [3, 1], 'the cleanup ran once')
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

nodeTest('Approve & merge logs the commit before a read can publish Done, even while cleanup waits', (t) => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      fake.tasks.push(...approvedShip())
      boardSees(bin, fake.tasks)
      const column = () => watchCards(dir)?.cards.find((row) => row.key === SHIP_KEY)?.column
      const cardLog = () => logLines(dir).filter((line) => line.card === SHIP_KEY)
      await worker.request('board.load', { force: true })
      await waitFor(() => column() === 'Under Review' || undefined)
      await waitForBoardWork()

      const append = deferred()
      const cleanup = deferred()
      fake.holds['worktree rm'] = cleanup.promise
      let held = false
      const write = EventLog.prototype.write
      t.mock.method(EventLog.prototype, 'write', async function (this: EventLog, ...args: Parameters<typeof write>) {
        if (!held && args[0] === dir && args[1].some((draft) => draft.type === 'merged' && draft.card === SHIP_KEY)) {
          held = true
          await append.promise
        }
        return write.apply(this, args)
      })
      const donePublishedWithCommit: boolean[] = []
      const writeCards = EventLog.prototype.writeCards
      t.mock.method(EventLog.prototype, 'writeCards', async function (this: EventLog, ...args: Parameters<typeof writeCards>) {
        if (args[0] === dir && args[1].cards.some((card) => card.key === SHIP_KEY && card.column === 'Done')) {
          donePublishedWithCommit.push(cardLog().some((line) => line.type === 'merged' && typeof line.commit === 'string'))
        }
        return writeCards.apply(this, args)
      })
      try {
        await worker.request('task.merge', { key: SHIP_KEY })
        await waitFor(() => held || fake.calls.includes('worktree rm') || undefined)
        assert.ok(held, 'the merge event is written before cleanup')
        assert.equal(column(), 'Under Review')
        assert.ok(!reviewLinesOf(readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')).some((line) => line.startsWith('Merged — ')))
        assert.equal(cardLog().find((line) => line.type === 'merged'), undefined)
        append.resolve()

        await waitFor(() => fake.calls.includes('worktree rm') || undefined)
        await refreshUntil(worker, () => column() === 'Done' || undefined, 'the card is Done while cleanup waits')
        const commit = String(git(repo, 'rev-parse', 'HEAD')).trim()
        const closing = cardLog().filter((line) => line.type === 'merged' || (line.type === 'moved' && line.column === 'Done') || line.type === 'cleanup')
        assert.deepEqual(closing.map((line) => line.type), ['merged', 'moved'])
        assert.equal(closing[0].commit, commit)
        assert.ok(existsSync(wt), 'cleanup is still held')
        assert.ok(donePublishedWithCommit.length > 0 && donePublishedWithCommit.every(Boolean), 'every Done snapshot had the merged line')
      } finally {
        append.resolve()
        cleanup.resolve()
      }
      const merged = await mergeEnd(worker)
      assert.equal(merged.phase, 'merged')
      await waitFor(() => cardLog().find((line) => line.type === 'cleanup'))
      assert.deepEqual(cardLog().filter((line) => line.type === 'merged' || line.type === 'cleanup').map((line) => line.type), ['merged', 'cleanup'])
      assert.ok(!existsSync(wt))
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1'), retained('task_2')] }
  ), () => removeTempFolder(wt))
})

test('Approve & merge marks the verdict and cleans up when the event log cannot be written', () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      wt = shipCommits(dirname(dir), fake, 1)
      fake.tasks.push(...approvedShip())
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const logPath = join(dir, 'state', 'events.ndjson')
      rmSync(logPath, { force: true })
      mkdirSync(logPath, { recursive: true })
      await worker.request('task.merge', { key: SHIP_KEY })
      const merged = await mergeEnd(worker)
      assert.equal(merged.phase, 'merged')
      assert.equal(merged.message, null)
      assert.ok(reviewLinesOf(readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')).some((line) => line.startsWith('Merged — ')))
      assert.equal(merged.cleanupResult?.worktree.state, 'done')
      assert.ok(!existsSync(wt))
      assert.ok(worker.logs.some((line) => line.startsWith("The board's event log was not written: EISDIR")), worker.logs.join('\n'))
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1'), retained('task_2')] }
  ), () => removeTempFolder(wt))
})

nodeTest("a merge whose Merged mark failed is finished by the next refresh as the board's own merge, with the cleanup in its Merge section", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
    async ({ dir, bin, fake, worker }) => {
      const repo = dirname(dir)
      wt = shipCommits(repo, fake, 1)
      const tasks = approvedShip()
      fake.tasks.push(...tasks)
      boardSees(bin, tasks)
      await worker.request('board.load', { force: true })
      const spec = join(dir, 'tasks', 'agent-a-ship-it.md')
      const mergeLog = () => logLines(dir).filter((line) => line.card === SHIP_KEY && (line.type === 'merged' || line.type === 'cleanup'))
      setRenameWholeFileForTests(async (from, to) => {
        if (to === spec) throw new Error('spec could not be replaced')
        await rename(from, to)
      })
      let failed: MergeView | undefined
      try {
        await worker.request('task.merge', { key: SHIP_KEY })
        failed = await mergeEnd(worker)
        await waitFor(() => mergeLog().find((line) => line.type === 'merged'))
        assert.deepEqual(mergeLog().map((line) => line.type), ['merged'])
        assert.equal(mergeLog()[0].commit, String(git(repo, 'rev-parse', 'HEAD')).trim())
      } finally {
        setRenameWholeFileForTests()
      }
      assert.equal(failed?.phase, 'merged', `${failed?.message} ${JSON.stringify(failed?.steps)}`)
      assert.match(failed?.message ?? '', /could not mark the card Merged/)
      assert.equal(failed?.cleanup ?? null, null, 'the failure skipped the cleanup')
      const merge = String(git(repo, 'rev-parse', '--short', 'HEAD')).trim()
      const base = String(git(repo, 'branch', '--show-current')).trim()
      const branch = `orchestra/${basename(spec, '.md')}`

      const notice = await refreshUntil(worker, () => notices(worker).find((text) => text.includes('is Done · Merged')))
      assert.match(notice, new RegExp(`^"Ship it" is Done · Merged into main \\(${merge}\\)\\. Closed 2 sessions of the task\\. Removed the worktree and deleted the branch orchestra/agent-a-ship-it`))
      assert.ok(!notice.includes('outside the board'), notice)
      const specText = readFileSync(spec, 'utf8')
      const mergedLines = reviewLinesOf(specText).filter((line) => line.startsWith('Merged — '))
      assert.equal(mergedLines.length, 1)
      assert.ok(mergedLines[0].endsWith(` UTC (merged by Orchestra Board: ${branch} is in ${base} at ${merge}).`), mergedLines[0])
      assert.ok(!specText.includes('detected by Orchestra Board'), specText)

      const item = await refreshUntil(worker, async () => {
        const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
        return detail.item.column === 'Done' ? detail.item : undefined
      }, 'the merged card to reach Done')
      const steps = historySteps(item)
      assert.equal(steps.find((step) => step.title === 'Merged from the board')?.aside, merge)
      assert.ok(!steps.some((step) => step.title === 'Merged outside the board'))

      const answered = (await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }
      const stored = answered.view
      assert.equal(stored.message, null, 'the failure message is cleared once the refresh finished the card')
      assert.match(stored.cleanup ?? '', /^Closed 2 sessions of the task\. Removed the worktree and deleted the branch orchestra\/agent-a-ship-it/)
      assert.deepEqual([stored.cleanupResult?.worktree.state, stored.cleanupResult?.branch.state, stored.cleanupLeft], ['done', 'done', false])
      assert.deepEqual(stored.cleanupResult?.sessions, { closed: 2, moved: 0, kept: [], error: null })
      // What the Merge section shows with that landing: its Cleanup group, its parts, its count, folded.
      assert.deepEqual(cleanupGroup(stored.cleanupResult, { left: stored.cleanupLeft }), { state: 'passed', passed: 3, total: 3, open: false })
      await waitForBoardWork()
      const lines = mergeLog()
      const identity = ({ card, title, spec, round }: LogLine) => ({ card, title, spec, round })
      assert.deepEqual(lines.map((line) => line.type), ['merged', 'cleanup'])
      assert.equal(lines[0].card, item.key)
      assert.equal(lines[0].title, item.title)
      assert.deepEqual(identity(lines[1]), identity(lines[0]))
      assert.equal(lines[1].text, `cleanup: ${stored.cleanup}`)
      await settle(worker, 1)
      assert.deepEqual(mergeLog(), lines)
    },
    { git: true, agents: [AGENT_B], workers: [retained('task_1'), retained('task_2')] }
  ), () => removeTempFolder(wt))
})

for (const code of ['EBUSY', 'EIO'] as const) {
  nodeTest(`the merge check recovers the board's own merge after a history read fails with ${code}`, (t) => {
    let wt = ''
    return runWithCleanup(() => withBoard(
      { 'agent-a-ship-it.md': SHIP, 'agent-b-review-ship-it.md': SHIP_REVIEW_R1 },
      async ({ dir, bin, fake, worker }) => {
        wt = shipCommits(dirname(dir), fake, 1)
        const tasks = approvedShip()
        fake.tasks.push(...tasks)
        boardSees(bin, tasks)
        await settle(worker, 1)
        const spec = join(dir, 'tasks', 'agent-a-ship-it.md')
        const file = join(dir, 'state', 'history', 'agent-a-ship-it.json')
        const mergedLines = () => reviewLinesOf(readFileSync(spec, 'utf8')).filter((line) => line.startsWith('Merged — '))
        const doneNotices = () => notices(worker).filter((notice) => notice.includes('is Done · Merged'))
        setRenameWholeFileForTests(async (from, to) => {
          if (to === spec) throw new Error('spec could not be replaced')
          await rename(from, to)
        })
        try {
          await worker.request('task.merge', { key: SHIP_KEY })
          const failed = await mergeEnd(worker)
          assert.equal(failed.phase, 'merged')
          assert.match(failed.message ?? '', /could not mark the card Merged/)
          await waitForBoardWork()
          assert.match(historyOf(dir, 'agent-a-ship-it')?.landing?.message ?? '', /could not mark the card Merged/)
          assert.deepEqual(mergedLines(), [])
        } finally {
          setRenameWholeFileForTests()
        }

        const read = fsPromises.readFile
        const error = Object.assign(new Error(`${code}: history read failed`), { code })
        let failures = 0
        t.mock.method(fsPromises, 'readFile', async (...args: Parameters<typeof read>) => {
          if (args[0] === file && (code === 'EIO' || failures === 0)) {
            failures += 1
            throw error
          }
          return read(...args)
        })
        syncBuiltinESMExports()
        try {
          await settle(worker, 1)
          assert.ok(failures > 0, 'the history read failed during refresh')
          if (code === 'EIO') {
            assert.ok(worker.logs.includes(`The merge check of "Ship it" failed: could not read the card's history at ${file}: EIO: history read failed`))
            const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
            assert.equal(detail.item.column, 'Under Review')
            assert.deepEqual(mergedLines(), [])
            assert.deepEqual(doneNotices(), [])
            assert.ok(existsSync(wt), 'cleanup did not remove the worktree')
          } else {
            assert.equal(failures, 1)
            assert.equal(doneNotices().length, 1, 'the same refresh finished the card after retrying')
          }
        } finally {
          t.mock.restoreAll()
          syncBuiltinESMExports()
        }

        if (code === 'EIO') await settle(worker, 1)
        const lines = mergedLines()
        assert.equal(lines.length, 1)
        assert.match(lines[0], /merged by Orchestra Board/)
        assert.ok(!lines[0].includes('detected by Orchestra Board'), lines[0])
        const [notice] = doneNotices()
        assert.ok(notice)
        assert.ok(!notice.includes('outside the board'), notice)
        const detail = (await worker.request('board.item', { key: SHIP_KEY })) as { item: BoardItem }
        assert.equal(detail.item.column, 'Done')
        assert.ok(historySteps(detail.item).some((step) => step.title === 'Merged from the board'))
        const { view } = (await worker.request('task.mergeStatus', { key: SHIP_KEY })) as { view: MergeView }
        assert.equal(view.message, null)
        assert.equal(view.cleanupResult?.sessions.closed, 2)
        assert.equal(view.cleanupResult?.worktree.state, 'done')
      },
      { git: true, agents: [AGENT_B], workers: [retained('task_1'), retained('task_2')] }
    ), () => removeTempFolder(wt))
  })
}

nodeTest("a merge whose Merged mark failed while the lead's triage works shows the wait in its Merge section, then the cleanup once the triage reports", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      const repo = dirname(dir)
      wt = taskACommit(repo, fake)
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      const spec = join(dir, 'tasks', 'agent-a-ship-it.md')
      setRenameWholeFileForTests(async (from, to) => {
        if (to === spec) throw new Error('spec could not be replaced')
        await rename(from, to)
      })
      let failed: MergeView | undefined
      try {
        await worker.request('task.merge', { key: TASK_A_KEY })
        failed = await mergeEnd(worker)
      } finally {
        setRenameWholeFileForTests()
      }
      assert.equal(failed?.phase, 'merged', `${failed?.message} ${JSON.stringify(failed?.steps)}`)
      assert.match(failed?.message ?? '', /could not mark the card Merged/)

      // The refresh while the triage works: the landing reads as Approve & merge's own does when the cleanup waits.
      const waiting = await refreshUntil(worker, async () => {
        const answered = (await worker.request('task.mergeStatus', { key: TASK_A_KEY })) as { view: MergeView | null }
        const view = answered.view
        return view?.cleanup === TRIAGE_WAITS ? view : undefined
      })
      assert.deepEqual([waiting.message, waiting.cleanupResult ?? null, waiting.cleanupLeft], [null, null, true])
      assert.ok(existsSync(wt) && hasBranch(repo, 'orchestra/agent-a-ship-it'), "the triage's worktree and branch stay")
      const notice = await waitFor(() => notices(worker).find((text) => text.includes('is Done · Merged')))
      assert.match(notice, /is Done · Merged into main \([0-9a-f]+\)\. The cleanup waits: Agent C's triage of round 1 is still running\./)
      assert.ok(!notice.includes('outside the board'), notice)

      // The triage reports: the cleanup runs by itself and the landing gets its parts.
      assert.deepEqual(cleanupLog(dir), [], 'the waiting cleanup has not run')
      triageReports(ctx, triage, ASKS)
      const after = await refreshUntil(worker, async () => {
        const answered = (await worker.request('task.mergeStatus', { key: TASK_A_KEY })) as { view: MergeView | null }
        const view = answered.view
        return view?.cleanupResult ? view : undefined
      })
      assert.equal(after.message, null, 'the failure message stays cleared')
      assert.match(after.cleanup ?? '', /^Closed 3 sessions of the task\. Removed the worktree and deleted the branch orchestra\/agent-a-ship-it/)
      assert.deepEqual([after.cleanupResult?.worktree.state, after.cleanupResult?.branch.state, after.cleanupLeft], ['done', 'done', false])
      assert.deepEqual(after.cleanupResult?.sessions, { closed: 3, moved: 0, kept: [], error: null })
      assert.ok(!existsSync(wt) && !hasBranch(repo, 'orchestra/agent-a-ship-it'), 'the cleanup removed them')
      assert.deepEqual(cleanupLog(dir), [`cleanup: ${after.cleanup}`])
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

test("a card closed while the lead's triage works keeps the triage's session until it reports; the board then closes it by itself, and the triage's blocking items send nothing back", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      const starts = fake.starts.length
      const closed = await closeCard(worker)
      assert.ok(closed.message.endsWith(TRIAGE_WAITS), closed.message)
      assert.deepEqual(workerState(fake), { task_1: 'retained', task_2: 'retained', task_3: 'retained' })
      await settle(worker, 2)
      assert.deepEqual(cleanupCalls(fake), [], 'the triage is not cut off by a refresh')

      triageReports(ctx, triage, ['- [blocks] Retry on timeout — bug: the upload hangs, AC 3 fails'])
      await refreshUntil(worker, () => allReleased(fake, ['task_1', 'task_2', 'task_3']))
      assert.equal(releases(fake), 3)
      assert.equal((await taskACard(worker))?.column, 'Done', 'the card stays Done')
      assert.ok(!/Changes requested/.test(readFileSync(join(dir, 'tasks', 'agent-a-ship-it.md'), 'utf8')), 'nothing goes back to the worker')
      assert.equal(fake.starts.length, starts, 'no rework and no review start')
      const steps = await questionHistory(worker)
      assert.ok(steps.some((step) => step.title.startsWith('Agent C triaged') && step.aside === 'blocks the merge'), 'read as a finished triage')
      assert.ok(!steps.some((step) => step.title.startsWith('Triage stopped')))
      assert.deepEqual(cleanupLog(dir), ['cleanup: Closed 3 sessions of the task.'], "the cleanup the board runs by itself writes a cleanup line, and a verdict's own cleanup writes none")
    },
    QUESTIONS_TEAM
  ))

test("a card merged while the lead acts on an answer is cleaned up by itself once that run reports, with no Clean up click", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      const repo = dirname(dir)
      wt = taskACommit(repo, fake)
      // The branch landed (as a merge made by hand), so the cleanup may remove it.
      git(repo, 'merge', '-q', '--no-edit', 'orchestra/agent-a-ship-it')
      await triageAsked(ctx)
      assert.equal((await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'three times' })).ok, true)
      const run = await answerRun(ctx, 1)
      keepSessions(ctx, run.id)
      const merged = (await worker.request('task.move', { key: TASK_A_KEY, to: 'Done', verdict: 'Merged' })) as { message: string }
      assert.ok(merged.message.endsWith(ANSWER_WAITS), merged.message)
      assert.ok(existsSync(wt) && hasBranch(repo, 'orchestra/agent-a-ship-it'))
      assert.deepEqual(cleanupCalls(fake), [])
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [TASK_A_KEY] })
      await settle(worker, 2)
      assert.deepEqual(cleanupCalls(fake), [], 'a refresh while the lead acts changes nothing')

      await leadActs(ctx, run, '- [none] Retry policy — the client retries already (src/client.ts)', 1)
      await refreshUntil(worker, () => (!existsSync(wt) ? true : undefined))
      assert.deepEqual(workerState(fake), { task_1: 'released', task_2: 'released', task_3: 'released', [run.id]: 'released' })
      assert.ok(!hasBranch(repo, 'orchestra/agent-a-ship-it'))
      assert.deepEqual([releases(fake), fake.calls.filter((call) => call === 'worktree rm').length], [4, 1])
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

test("an agent rename while the lead acts on an answer keeps the merged card's cleanup waiting until that run reports", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      wt = taskACommit(dirname(dir), fake)
      await triageAsked(ctx, [ASKS[2]])
      const reply = await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'three times' })
      assert.ok(reply.ok, reply.message)
      const run = await answerRun(ctx, 1)
      keepSessions(ctx, run.id)
      await worker.request('task.merge', { key: TASK_A_KEY })
      const merged = await mergeEnd(worker)
      const waits = ANSWER_WAITS
      assert.equal(merged.phase, 'merged', merged.message ?? undefined)
      assert.equal(merged.cleanup, waits)
      await refreshUntil(worker, () => cleanupLog(dir).includes(`cleanup: ${waits}`) || undefined)

      await saveEngineerName(worker, 'Renamed Engineer')
      await settle(worker, 2)
      assert.ok(existsSync(wt), 'the worktree stays while the lead acts')
      assert.deepEqual(cleanupCalls(fake), [])
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [RENAMED_TASK_A_KEY] })
      const waiting = await mergeStatus(worker, RENAMED_TASK_A_KEY)
      assert.deepEqual([waiting?.key, waiting?.cleanup, waiting?.cleanupLeft], [RENAMED_TASK_A_KEY, waits, true])

      await leadActs(ctx, run, '- [none] Retry policy — the client retries already (src/client.ts)', 1)
      const line = await refreshUntil(worker, () => cleanupLog(dir).find((entry) => entry.startsWith('cleanup: Closed 4 sessions')))
      assert.match(line, /Removed the worktree/)
      await refreshUntil(
        worker,
        () => mergePosts(worker).find((entry) => entry.key === RENAMED_TASK_A_KEY && entry.cleanupResult),
        "the merge post with the cleanup's result, after which the board drops the stored wait"
      )
      assert.ok(!existsSync(wt))
      assert.deepEqual(host.data().storage.cleanupWait, {})
      assert.deepEqual([releases(fake), fake.calls.filter((call) => call === 'worktree rm').length], [4, 1])
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

test('a failed answer run records its report subject and the question can be answered again', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      await triageAsked(ctx)
      await ensureCli(dir)
      const subject = 'Could not check the retry policy'
      const expected = [
        `Agent C reported the run on your answer as failed: ${subject}. Answer again to start it once more.`,
        'Agent C did not act on your answer: the run stopped without a report. Answer again to start it once more.'
      ]
      for (const [index, text] of expected.entries()) {
        assert.equal((await sendAnswer(ctx, `answer-${index}.json`, { question: 1, answer: `Try ${index + 1} times` })).ok, true)
        const run = await answerRun(ctx, index + 1)
        const result = index === 0 ? JSON.stringify({ outcome: 'failed', subject, body: '- [no-change] Already handled', filesModified: [] }) : undefined
        Object.assign(run, { status: 'failed', result, completed_at: orcaNow() })
        boardSees(ctx.bin, fake.tasks)
        const line = await refreshUntil(worker, () => eventLines(dir).filter((entry) => entry.type === 'acted')[index])
        assert.equal(line.text, text)
        await waitForRecordedAnswer(dir, run.id)
        assert.equal(storedQuestions(dir)[0].acted?.outcome, 'not-acted')
        assert.equal(storedQuestions(dir)[0].acted?.text, text)
        await waitFor(() => readFileSync(join(dir, 'state', 'questions.md'), 'utf8').includes(text) || undefined)
        const printed = execFileSync(process.execPath, [join(dir, CLI_SCRIPT), 'questions', 'Ship it', '--all'], { encoding: 'utf8', cwd: dir, windowsHide: true })
        assert.ok(printed.includes(text))
        assert.match(printed, /Command: orchestra-board answer "Ship it" 1/)
      }
    },
    QUESTIONS_TEAM
  ))

test('a triage that stops without a report lets the held-back cleanup run, and so does an answer run that stops without one', async () => {
  await withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { fake, worker } = ctx
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      await closeCard(worker)
      assert.deepEqual(cleanupCalls(fake), [])
      Object.assign(triage, { status: 'failed' })
      boardSees(ctx.bin, fake.tasks)
      await refreshUntil(worker, () => allReleased(fake, ['task_1', 'task_2', 'task_3']))
      assert.equal(releases(fake), 3)
    },
    QUESTIONS_TEAM
  )
  await withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker } = ctx
      await triageAsked(ctx)
      assert.equal((await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'three times' })).ok, true)
      const run = await answerRun(ctx, 1)
      keepSessions(ctx, run.id)
      assert.match((await closeCard(worker)).message, /The cleanup waits: Agent C is still acting on your answer to question 1\./)
      Object.assign(run, { status: 'failed' })
      boardSees(ctx.bin, fake.tasks)
      await refreshUntil(worker, () => allReleased(fake, ['task_1', 'task_2', 'task_3', run.id]))
      assert.equal(storedQuestions(dir)[0].acted?.outcome, 'not-acted', 'the run is read as stopped')
    },
    QUESTIONS_TEAM
  )
})

test("a plugin reload between the start of the wait and the lead's report does not lose the wait: the cleanup runs once the triage ends", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, worker, host } = ctx
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      assert.ok((await closeCard(worker)).message.endsWith(TRIAGE_WAITS))
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [TASK_A_KEY] })
      await worker.deactivate()
      // The reloaded worker holds nothing in memory: the wait comes from the plugin's storage.
      const reloaded = await mountCheckedWorker(workerModule, { host: boardHost(dir, { storage: host.data().storage }) })
      try {
        await settle(reloaded, 2)
        assert.deepEqual(cleanupCalls(fake), [], 'the triage still works after the reload')
        triageReports(ctx, triage, ASKS)
        await refreshUntil(reloaded, () => allReleased(fake, ['task_1', 'task_2', 'task_3']))
        assert.equal(releases(fake), 3)
      } finally {
        await reloaded.request('board.load', { force: true }).catch(() => undefined)
        await reloaded.deactivate()
      }
    },
    QUESTIONS_TEAM
  ))

test('the first pass after reload finishes a cleanup whose last run already ended', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, fake, host, worker } = ctx
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      assert.ok((await closeCard(worker)).message.endsWith(TRIAGE_WAITS))
      await waitForBoardWork()
      await worker.deactivate()
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [TASK_A_KEY] })
      // The first comparison sees zero runs and has no earlier in-memory signature to compare against.
      triageReports(ctx, triage, ASKS)
      const reloadedHost = boardHost(dir, { storage: host.data().storage })
      const reloaded = await mountCheckedWorker(workerModule, { host: reloadedHost })
      try {
        await reloaded.request('board.load', { force: true })
        await waitForBoardWork()
        assert.equal(reloaded.posts.filter((entry) => entry.event === 'cleanup.finished').length, 1)
        assert.deepEqual(cleanupHoldPosts(reloaded), [])
        assert.equal(releases(fake), 3)
        assert.deepEqual(Object.keys(reloadedHost.data().storage.cleanupWait ?? {}), [])
      } finally {
        await reloaded.deactivate()
      }
    },
    QUESTIONS_TEAM
  ))

test('Clean up clicked while the lead acts says the cleanup waits, and the cleanup does not run twice when the run ends, whether Clean up or the board comes first', () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { fake, worker, host, dir } = ctx
      const triage = await triageWorks(ctx)
      keepSessions(ctx)
      await closeCard(worker)
      const click = (await worker.request('task.cleanup', { key: TASK_A_KEY })) as { message: string; waits?: boolean }
      assert.deepEqual([click.message, click.waits], [TRIAGE_WAITS, true])
      assert.deepEqual(fake.stops, [])
      assert.deepEqual(cleanupCalls(fake), [])
      assert.deepEqual(host.data().storage.cleanupWait, { [dir]: [TASK_A_KEY] }, 'one wait, however many clicks')

      triageReports(ctx, triage, ['- [ready-for-agent] Retry on timeout — task: Retry the upload on a timeout'])
      await refreshUntil(worker, () => allReleased(fake, ['task_1', 'task_2', 'task_3']))
      await settle(worker, 2)
      assert.equal(releases(fake), 3, 'the board ran it once')
      const later = (await worker.request('task.cleanup', { key: TASK_A_KEY })) as { message: string; waits?: boolean }
      assert.equal(later.waits, undefined)
      assert.equal(releases(fake), 3, 'a later Clean up finds nothing left')
    },
    QUESTIONS_TEAM
  ))

for (const stop of [undefined, true] as const) {
  test(`${stop ? 'Stop for cleanup' : 'Clean up'} after the lead reported stops nothing and cleans up once`, () =>
    withBoard(
      { 'agent-a-ship-it.md': TASK_A },
      async (ctx) => {
        const { fake, worker, host } = ctx
        const triage = await triageWorks(ctx)
        keepSessions(ctx)
        await closeCard(worker)
        triageReports(ctx, triage, ['- [wontfix] Cache the list — not worth it'])
        // The click reads the board first, which shows the triage reported; the board's own pass may run beside it.
        const click = (await worker.request('task.cleanup', { key: TASK_A_KEY, ...(stop && { stop }) })) as { waits?: boolean }
        assert.equal(click.waits, undefined)
        assert.equal(fake.calls.includes('orchestration worker-stop'), false)
        await refreshUntil(worker, () => allReleased(fake, ['task_1', 'task_2', 'task_3']))
        await settle(worker, 2)
        assert.equal(releases(fake), 3, 'each session was closed once')
        assert.deepEqual(Object.keys(host.data().storage.cleanupWait ?? {}), [])
      },
      QUESTIONS_TEAM
    ))
}

test("an answer run's report file is not kept as a round of the card, and a merged card's printed command reaches it after a newer card took its title", () =>
  withBoard(
    { 'agent-a-ship-it.md': TASK_A },
    async (ctx) => {
      const { dir, bin, worker } = ctx
      const scratch = mkdtempSync(join(tmpdir(), 'orchestra-lead-'))
      return runWithCleanup(async () => {
        await triageAsked(ctx)
        assert.equal((await sendAnswer(ctx, 'a1.json', { question: 1, answer: 'three times' })).ok, true)
        const run = await answerRun(ctx, 1)
        const file = join(scratch, 'answer-ship-it.md')
        writeFileSync(file, '# Answer\n\n- [none] Retry policy — the client retries already\n')
        Object.assign(run, {
          status: 'completed',
          completed_at: orcaNow(),
          result: JSON.stringify({ outcome: 'succeeded', subject: 'Answer', body: 'Done.\n\n- [none] Retry policy — the client retries already', filesModified: [], reportPath: file })
        })
        boardSees(bin, ctx.fake.tasks)
        sendMail(bin, { type: 'worker_done', subject: 'Answer', payload: { taskId: run.id, dispatchId: `ctx_${run.id}`, outcome: 'succeeded' } })
        await refreshUntil(worker, () => eventLines(dir).find((line) => line.type === 'acted'))
        await settle(worker, 2)
        const history = historyOf(dir, 'agent-a-ship-it')
        assert.ok(!history?.rounds.some((round) => round.taskId === run.id), "the lead's answer report is no round of the card")

        // Merged, and a newer card takes the title: the command its question printed still reaches it.
        decide(dir, 'agent-a-ship-it.md', 'Merged')
        await waitForTaskA(worker, (item) => item.column === 'Done')
        writeFileSync(join(dir, 'tasks', 'agent-a-ship-it-again.md'), TASK_A.replace('orchestra/agent-a-ship-it', 'orchestra/agent-a-ship-it-again'))
        await refreshUntil(worker, async () => ((await worker.request('board.item', { key: 'spec:agent-a-ship-it-again' })) as { item: BoardItem | null }).item ?? undefined)
        assert.deepEqual(await sendAnswer(ctx, 'a2.json', { question: 2, dismiss: true }), { ok: true, message: 'Dismissed question 2 of "Ship it": it is closed, and no lead acts on it.' })
        assert.equal(storedQuestions(dir)[1].status, 'dismissed')
      }, () => removeTempFolder(scratch))
    },
    QUESTIONS_TEAM
  ))

// ---- A step of the board's pass that throws does not skip the steps after it ----

/** The plugin log's lines for a step of the pass that failed (the board logs the step's name and its error). */
const failedStep = (worker: { logs: readonly string[] }, step: string) => worker.logs.filter((line) => line.startsWith(`Board step ${step} failed: `))

/** The lead's question on `card`, which the person answered: its answer waits for the lead's run (startAnswers). */
function answeredQuestion(card: { key: string; title: string; spec: string }, n = 1): QuestionRecord {
  const at = new Date().toISOString()
  return {
    card: card.key,
    title: card.title,
    spec: card.spec,
    n,
    thing: 'Retry policy',
    text: 'Retry a 5xx three times or never?',
    recommends: null,
    outcome: 'ready-for-human',
    line: '- [ready-for-human] Retry policy — Retry a 5xx three times or never?',
    triage: 'agent-c-triage-ship-it-r1',
    triageTask: null,
    round: 1,
    lead: 'agent-c',
    askedAt: at,
    status: 'answered',
    answer: { text: 'Three times.', relayedBy: null, at },
    run: null,
    acted: null,
    closed: null
  }
}
const SHIP_IT = { key: 'spec:agent-a-ship-it', title: 'Ship it', spec: 'tasks/agent-a-ship-it.md' }
const MANUAL_SHIP_IT = { 'agent-a-ship-it.md': slotSpec('Ship it', 'P2', '**Start:** manual\n') }

/** state/questions.md is a folder: the board cannot write the questions file, so no answer can be recorded. */
function blockQuestionsFile(dir: string): void {
  const file = join(dir, 'state', 'questions.md')
  for (let attempt = 0; ; attempt += 1) {
    try {
      // A pass may write the file again between these two calls.
      removeTempFolder(file)
      mkdirSync(file)
      return
    } catch (error) {
      if (attempt >= 20) throw error
    }
  }
}
const holdQuestions = (dir: string, ...questions: QuestionRecord[]) =>
  writeFileSync(join(dir, 'state', 'questions.json'), JSON.stringify({ version: 1, seeded: true, triages: [], questions }))
/**
 * Refreshes until startAnswers has failed once, and returns the log line. The answer is written again at each
 * refresh: a pass that read the questions file while it was written may write it back without the answer.
 */
const untilAnswersFail = (worker: MountedWorker, dir: string) =>
  refreshUntil(worker, () => {
    holdQuestions(dir, answeredQuestion(SHIP_IT))
    return failedStep(worker, 'startAnswers')[0]
  })
/** The lead is Agent C, who is inactive; the picker is the lead, so Agent A gets the cards the lead's Assignee lines name. */
const INACTIVE_LEAD = {
  agents: [{ ...AGENT_C, active: false }],
  board: { picker: 'lead', lead: 'agent-c', reviews: 'ask', reviewRounds: 3, maxWorkers: 1 }
}
const ANSWERS_FAIL = /^Board step startAnswers failed: .+questions\.md/

test("a step that throws on every pass is logged with its name and its error; inbox/ is still imported and a queued card still starts when a slot frees up", () =>
  withBoard(
    MANUAL_SHIP_IT,
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Busy" by Agent A. Assigned and queued (1 of 1 workers busy): "Next" for Agent A.'))
      // The lead is inactive, so the person's answer waits for it; the questions file cannot be written, so recording
      // that throws inside startAnswers, before it looks at any card.
      blockQuestionsFile(dir)
      const failure = await untilAnswersFail(worker, dir)
      assert.match(failure, ANSWERS_FAIL)

      // The step keeps failing; the passes still import inbox/.
      dropInbox(dir, { 'c.md': slotTask('Third') })
      const imported = await refreshUntil(worker, () => notices(worker).find((message) => message === 'New tasks from inbox/. Assigned and queued (1 of 1 workers busy): "Third" for Agent A.'))
      assert.ok(existsSync(join(dir, 'tasks', 'agent-a-third.md')), 'a card')
      assert.ok(worker.logs.indexOf(failure) < worker.logs.indexOf(imported), 'the failing step ran in the passes before the import')

      // A slot frees up: the queued card starts, in a pass whose startAnswers failed again.
      const before = failedStep(worker, 'startAnswers').length
      reported(fake, bin, 'Busy')
      await refreshUntil(worker, () => freedUp(worker, 'Next'))
      assert.deepEqual(startedSpecs(fake), ['agent-a-busy.md', 'agent-a-next.md'])
      assert.ok(failedStep(worker, 'startAnswers').length > before, 'the step failed again in that pass')
      assert.deepEqual((await queuedCards(worker)).map((item) => item.title), ['Third'])
    },
    { ...INACTIVE_LEAD, inbox: { 'a.md': slotTask('Busy'), 'b.md': slotTask('Next') } }
  ))

test("once a step stops failing, a later pass of the same worker runs it again: the lead's run on the answer starts", () =>
  withBoard(
    MANUAL_SHIP_IT,
    async ({ dir, fake, worker }) => {
      blockQuestionsFile(dir)
      assert.match(await untilAnswersFail(worker, dir), ANSWERS_FAIL)
      assert.equal(answerStarts(fake).length, 0)

      // The questions file can be written again and the lead is active: no reload, the next pass starts the run.
      removeTempFolder(join(dir, 'state', 'questions.md'))
      const config = JSON.parse(readFileSync(join(dir, 'team.json'), 'utf8'))
      config.agents.find((agent: Agent) => agent.id === 'agent-c').active = true
      writeFileSync(join(dir, 'team.json'), JSON.stringify(config))
      await refreshUntil(worker, () => (answerStarts(fake).length === 1 ? true : undefined))
      assert.equal(specArg(answerStarts(fake)[0]), 'agent-c-answer-ship-it-q1.md')
      const failures = failedStep(worker, 'startAnswers').length
      await settle(worker, 2)
      assert.equal(failedStep(worker, 'startAnswers').length, failures, 'the step fails no more')
      assert.equal(answerStarts(fake).length, 1, 'one run per answer')
    },
    INACTIVE_LEAD
  ))

test('startAnswers that throws while it records an answer kept for the person is logged with its name and its error, and inbox/ is still imported', () =>
  withBoard(
    MANUAL_SHIP_IT,
    async ({ dir, fake, worker }) => {
      await waitFor(() => (existsSync(join(dir, 'state', 'questions.md')) ? true : undefined))
      // No lead is set, so the board keeps the answer for the person; the questions file cannot be written.
      blockQuestionsFile(dir)
      dropInbox(dir, { 'c.md': slotTask('Third') })
      assert.match(await untilAnswersFail(worker, dir), ANSWERS_FAIL)
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Third" by Agent A.'))
      assert.deepEqual(startedSpecs(fake), ['agent-a-third.md'])
      assert.ok(existsSync(join(dir, 'tasks', 'agent-a-third.md')))
    },
    { board: { picker: 'lead', lead: null, reviews: 'ask' } }
  ))

test('a worker that stops while a step runs runs no step after it: no inbox import, and the steps that would fail do not run', () => {
  const gate = deferred()
  return withBoard(
    MANUAL_SHIP_IT,
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => notices(worker).find((message) => message === 'New tasks from inbox/. Started "Task 1" by Agent A.'))
      // Passes run startAnswers, which fails, while the worker lives.
      blockQuestionsFile(dir)
      assert.match(await untilAnswersFail(worker, dir), ANSWERS_FAIL)
      // Task 1 reported: the pass starts its review, and Orca holds the start.
      fake.holds['orchestration worker-start'] = gate.promise
      reported(fake, bin, 'Task 1')
      await worker.request('board.load', { force: true })
      await waitFor(() => (fake.starts.length === 2 ? true : undefined))
      dropInbox(dir, { 'c.md': slotTask('Third') })
      await worker.deactivate()
      const failures = failedStep(worker, 'startAnswers').length
      gate.resolve()
      await waitFor(() => (fake.tasks.length === 2 ? true : undefined))
      await waitForBoardWork()
      assert.equal(failedStep(worker, 'startAnswers').length, failures, 'startAnswers did not run')
      assert.ok(existsSync(join(dir, 'inbox', 'c.md')), 'inbox/ was not imported')
      assert.ok(!existsSync(join(dir, 'tasks', 'agent-a-third.md')))
    },
    { ...INACTIVE_LEAD, board: { ...INACTIVE_LEAD.board, reviews: 'auto', maxWorkers: 3 }, agents: [AGENT_B, ...INACTIVE_LEAD.agents], inbox: { 'a.md': reviewedTask('Task 1') } }
  )
})

// An answer run in the team's checkout is not told of a merge the board made there while it read the worktree.
const SHIP_HERE_CARD = { key: TASK_A_KEY, title: 'Ship it', spec: 'tasks/agent-a-ship-it.md' }
const OTHER_OWN = `${HEAD_A}# Task: Other\n\n**Priority:** P3\n**Reviewer:** agent-b\n**Branch:** orchestra/agent-a-other\n\nOther.\n`
const OTHER_OWN_KEY = 'spec:agent-a-other'
const OTHER_OWN_REVIEW = '# Agent B\n\n---\n\n# Task: Review — Other\n\n**Priority:** P3\n**Reviews:** tasks/agent-a-other.md (round 1)\n\nReview it.\n'

/** The worktree of orchestra/agent-a-other next to the checkout, with one commit changing README.md. */
function otherWorktree(repo: string, fake: FakeOrca): string {
  const wt = `${repo}-other`
  git(repo, 'worktree', 'add', '-q', '-b', 'orchestra/agent-a-other', wt)
  writeFileSync(join(wt, 'README.md'), '# Repo, other\n')
  git(wt, 'commit', '-q', '-am', 'feat: other')
  fake.worktrees.push({ id: `repo1::${wt}`, repoId: 'repo1', path: wt, branch: 'refs/heads/orchestra/agent-a-other', baseRef: 'main' })
  return wt
}

/** Other's round 1 reported and its review approves: Approve & merge is ready. */
const otherApproved = (): OrcaTaskRow[] => [
  {
    id: 'task_other',
    spec: OTHER_OWN,
    status: 'completed',
    task_title: 'Agent A: Other',
    created_at: '2026-11-09 08:00:00',
    result: JSON.stringify({ outcome: 'succeeded', subject: 'feat: other', body: 'Other.\n\nFollow-ups: None.', filesModified: ['README.md'] })
  } as OrcaTaskRow,
  {
    id: 'task_other_review',
    spec: OTHER_OWN_REVIEW,
    status: 'completed',
    task_title: 'Agent B: Review — Other',
    created_at: '2026-11-09 09:00:00',
    result: JSON.stringify({ outcome: 'succeeded', subject: 'Approve: clean', body: 'Read it all.' })
  } as OrcaTaskRow
]

/** Ship it's answer waits for the lead, and its run starts in the team's checkout, never a new worktree. */
async function answeredRunInCheckout(ctx: Ctx): Promise<OrcaTaskRow> {
  const { dir, fake } = ctx
  // The board writes the skill guide under .claude/ on its first pass, which changes git status: wait for it before
  // the answer run keeps the worktree as it found it.
  await waitFor(() => (existsSync(join(dirname(dir), '.claude', 'skills', 'orchestra-board', 'SKILL.md')) ? true : undefined))
  // Let the pass that wrote the guide end before the question is kept: a pass that read questions.json before it could
  // write it back without the answer.
  await waitForBoardWork()
  holdQuestions(dir, answeredQuestion(SHIP_HERE_CARD))
  const answer = await answerRun(ctx, 1)
  assert.equal(flagOf(answerStarts(fake)[0], '--worktree'), `path:${dirname(dir).replace(/\\/g, '/')}`, "the team's checkout, never a new worktree")
  return answer
}

/** The lead reports on `answer` and the board reads it; the answer's question is recorded as acted on. */
async function answerReports(ctx: Ctx, answer: OrcaTaskRow, body = NO_FOLLOW_UPS): Promise<void> {
  const { dir, bin, fake, worker } = ctx
  Object.assign(finish(answer, 'Answer', body), { completed_at: orcaNow() })
  boardSees(bin, fake.tasks)
  await refreshUntil(worker, () => eventLines(dir).find((line) => line.type === 'acted' && line.question === 1))
  await waitForRecordedAnswer(dir, answer.id)
  await settle(worker, 2)
}

test("an answer run in the team's checkout is not told of another card's Approve & merge landing there while it reads", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP_HERE, 'agent-a-other.md': OTHER_OWN, 'agent-b-review-other.md': OTHER_OWN_REVIEW },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      wt = otherWorktree(dirname(dir), fake)
      fake.tasks.push(...otherApproved())
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const answer = await answeredRunInCheckout(ctx)

      // Another card's Approve & merge lands while the lead's run on the answer reads the team's checkout.
      await worker.request('task.merge', { key: OTHER_OWN_KEY })
      const merged = await mergeEnd(worker)
      assert.equal(merged.phase, 'merged', `${merged.message} ${JSON.stringify(merged.steps)}`)
      assert.ok(merged.merge?.hash)

      await answerReports(ctx, answer)
      assert.deepEqual(warningNotices(worker).filter((message) => message.includes('changed the worktree')), [], 'no warning')
      assert.equal(storedQuestions(dir)[0].acted?.changed, undefined, 'no change recorded')
      const step = (await questionHistory(worker)).find((entry) => entry.title === 'Question 1 for you')
      assert.ok(step && !/changed the worktree/.test(`${step.aside} ${step.detail}`), JSON.stringify(step))
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

/** Hold git after it stages a landing, before it creates the merge commit. */
function holdLanding(repo: string) {
  const posix = (path: string) => path.replace(/\\/g, '/')
  const started = join(repo, '.git', 'landing-started')
  const release = join(repo, '.git', 'landing-release')
  const hook = join(repo, '.git', 'hooks', 'pre-merge-commit')
  mkdirSync(dirname(hook), { recursive: true })
  writeFileSync(hook, `#!/bin/sh\ntouch "${posix(started)}"\nwhile [ ! -f "${posix(release)}" ]; do sleep 0.2; done\n`)
  chmodSync(hook, 0o755)
  return { started, release, hook }
}

test("an answer due in the team's checkout waits until another card's landing settles", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP_HERE, 'agent-a-other.md': OTHER_OWN, 'agent-b-review-other.md': OTHER_OWN_REVIEW },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const repo = dirname(dir)
      wt = otherWorktree(repo, fake)
      fake.tasks.push(...otherApproved())
      boardSees(bin, fake.tasks)
      await settle(worker)

      const { started, release, hook } = holdLanding(repo)
      const shown = mergePosts(worker).length
      await worker.request('task.merge', { key: OTHER_OWN_KEY })
      try {
        await waitFor(() => existsSync(started) || undefined, WAIT_MS, "the landing's merge to run")
        assert.match(String(git(repo, 'status', '--porcelain')), /^[MARC]  README\.md$/m, 'the merge is staged')
        const question = answeredQuestion(SHIP_HERE_CARD)
        holdQuestions(dir, question)
        mkdirSync(join(dir, 'inbox'), { recursive: true })
        // The import follows startAnswers in the same pass, proving the board tried to act while git was held.
        await observeAnswerPass(ctx, 1)
        assert.equal(answerStarts(fake).length, 0, 'no answer start while the landing runs')
        assert.deepEqual(readdirSync(join(dir, 'tasks')).filter((name) => name.includes('-answer-')), [], 'no answer spec')
        assert.equal((await readRuns(dir)).filter((run) => run.kind === 'answer').length, 0, 'no answer run record')
        assert.deepEqual(storedQuestions(dir), [question], 'the question is unchanged')
      } finally {
        writeFileSync(release, '')
        await mergeEnd(worker, shown).catch(() => undefined)
        rmSync(hook, { force: true })
      }
      assert.equal((await mergeEnd(worker, shown)).phase, 'merged')
      // The landing's own refresh starts the answer without a timer or a forced refresh from the test.
      const answer = await waitFor(() => answerTasks(fake)[0], WAIT_MS, 'the answer to start after the landing')
      await startRecorded(dir, answer.id)
      await answerReports(ctx, answer)
      assert.deepEqual(warningNotices(worker).filter((message) => message.includes('changed the worktree')), [])
      assert.equal(storedQuestions(dir)[0].acted?.changed, undefined)
      const step = (await questionHistory(worker)).find((entry) => entry.title === 'Question 1 for you')
      assert.ok(step && !/changed the worktree/.test(`${step.aside} ${step.detail}`), JSON.stringify(step))
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

test("an answer run in the team's checkout whose end is read while another card's merge lands is compared once it settled", () => {
  // A pre-merge-commit hook holds the landing inside `git merge`, after its index is staged but before HEAD moves: the
  // run's end is read there, while a comparison would take the merge's own files for the run's change, and the board
  // has not saved the merge yet. The hold is before HEAD moves, so no pass finds the card merged outside the board and
  // waits for the lock landCard holds.
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP_HERE, 'agent-a-other.md': OTHER_OWN, 'agent-b-review-other.md': OTHER_OWN_REVIEW },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const repo = dirname(dir)
      wt = otherWorktree(repo, fake)
      fake.tasks.push(...otherApproved())
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const answer = await answeredRunInCheckout(ctx)
      const answerRow = () => watchCards(dir)?.tasks.find((row) => row.kind === 'answer' && row.card === TASK_A_KEY)
      // The cards.json row the pass below closes is written before the landing starts, with no pass of the board's own
      // still running.
      await worker.request('board.load', { force: true })
      await waitFor(() => answerRow()?.open || undefined, WAIT_MS, 'cards.json to show the open answer run')
      await waitForBoardWork()

      const { started, release, hook } = holdLanding(repo)
      const shown = mergePosts(worker).length
      const head = String(git(repo, 'rev-parse', 'HEAD')).trim()
      await worker.request('task.merge', { key: OTHER_OWN_KEY })
      try {
        await waitFor(() => existsSync(started) || undefined, WAIT_MS, "the landing's merge to run")
        // Held inside git merge: HEAD is still the run's, the merge is staged in the index, and its Merge section is not
        // saved yet. A comparison now would take the merge's staged files for the run's own change.
        assert.equal(String(git(repo, 'rev-parse', 'HEAD')).trim(), head, 'the hold is before the merge commit')
        assert.match(String(git(repo, 'status', '--porcelain')), /^[MARC]  README\.md$/m, 'the merge is staged, not landed')
        const history = join(dir, 'state', 'history', 'agent-a-other.json')
        assert.ok(!existsSync(history) || !/"landing"/.test(readFileSync(history, 'utf8')), 'the merge is not in the card history yet')
        Object.assign(finish(answer, 'Answer', NO_FOLLOW_UPS), { completed_at: orcaNow() })
        boardSees(bin, fake.tasks)
        // A pass writes state/cards.json after it compared the runs it read: the row closing below tells one did, while
        // the landing is still held. A further read retries a pass that failed before it wrote.
        await refreshUntil(worker, () => answerRow()?.open === false || undefined, 'cards.json to show the answer run ended')
        assert.equal(eventLines(dir).filter((line) => line.type === 'acted').length, 0, 'the comparison waited for the landing')
        assert.ok(!storedQuestions(dir)[0].acted, 'the answer waits for the next pass')
        assert.deepEqual(warningNotices(worker).filter((message) => message.includes('changed the worktree')), [], 'no warning while the landing runs')
      } finally {
        // The landing goes on, then the hook it was held by goes: no later merge in this repository waits for it.
        writeFileSync(release, '')
        await mergeEnd(worker, shown).catch(() => undefined)
        rmSync(hook, { force: true })
      }
      assert.equal((await mergeEnd(worker, shown)).phase, 'merged')

      // The pass after the landing settled finds the board's own merge recorded: no warning, and no change in History.
      await refreshUntil(worker, () => eventLines(dir).find((line) => line.type === 'acted' && line.question === 1))
      await waitForRecordedAnswer(dir, answer.id)
      assert.deepEqual(warningNotices(worker).filter((message) => message.includes('changed the worktree')), [], 'no warning')
      assert.equal(storedQuestions(dir)[0].acted?.changed, undefined, 'no change recorded')
      const step = (await questionHistory(worker)).find((entry) => entry.title === 'Question 1 for you')
      assert.ok(step && !/changed the worktree/.test(`${step.aside} ${step.detail}`), JSON.stringify(step))
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

nodeTest("an answer run in the team's checkout still ignores the board's merge when the landing's Merge section could not be saved", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP_HERE, 'agent-a-other.md': OTHER_OWN, 'agent-b-review-other.md': OTHER_OWN_REVIEW },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const repo = dirname(dir)
      wt = otherWorktree(repo, fake)
      fake.tasks.push(...otherApproved())
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const answer = await answeredRunInCheckout(ctx)

      // If the landing cannot save its Merge section in state/history/, the merge's hash stays in memory.
      // Compare the run's end after the landing settles without saving it.
      await waitForBoardWork()
      const history = join(dir, 'state', 'history', 'agent-a-other.json')
      await waitFor(() => (existsSync(history) ? true : undefined), WAIT_MS, "the other card's history file")
      setRenameWholeFileForTests(async (from, to) => {
        if (to === history) throw new Error('history file could not be replaced')
        await rename(from, to)
      })
      let merged: MergeView | undefined
      try {
        await worker.request('task.merge', { key: OTHER_OWN_KEY })
        merged = await mergeEnd(worker)
      } finally {
        setRenameWholeFileForTests()
      }
      assert.equal(merged?.phase, 'merged', `${merged?.message} ${JSON.stringify(merged?.steps)}`)
      assert.ok(merged.merge?.hash)
      assert.equal(JSON.parse(readFileSync(history, 'utf8')).landing ?? null, null, 'the Merge section was not saved')

      await answerReports(ctx, answer)
      assert.deepEqual(warningNotices(worker).filter((message) => message.includes('changed the worktree')), [], 'no warning')
      assert.equal(storedQuestions(dir)[0].acted?.changed, undefined, 'no change recorded')
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

test("an answer run in the team's checkout ignores a board merge that starts ignoring the team folder", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP_HERE, 'agent-a-other.md': OTHER_OWN, 'agent-b-review-other.md': OTHER_OWN_REVIEW },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const repo = dirname(dir)
      const team = basename(dir)
      wt = otherWorktree(repo, fake)
      writeFileSync(join(wt, '.gitignore'), `/${team}/\n`)
      git(wt, 'add', '.gitignore')
      git(wt, 'commit', '-q', '--amend', '--no-edit')
      fake.tasks.push(...otherApproved())
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const answer = await answeredRunInCheckout(ctx)
      assert.ok(String(git(repo, 'status', '--porcelain')).includes(`?? ${team}/`))

      await worker.request('task.merge', { key: OTHER_OWN_KEY })
      assert.equal((await mergeEnd(worker)).phase, 'merged')
      assert.ok(!String(git(repo, 'status', '--porcelain')).includes(`?? ${team}/`))
      await answerReports(ctx, answer)
      assert.deepEqual(warningNotices(worker).filter((message) => message.includes('changed the worktree')), [])
      assert.equal(storedQuestions(dir)[0].acted?.changed, undefined)
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})

test("an answer run in the team's checkout ignores a new inbox task inside a tracked team folder", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_HERE },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const repo = dirname(dir)
      const team = basename(dir)
      await settle(worker)
      // Track the team folder, including its tasks, so new files are visible individually to plain git status.
      git(repo, 'add', team)
      git(repo, 'commit', '-q', '-m', 'Track the team folder')
      boardSees(bin, fake.tasks)
      const answer = await answeredRunInCheckout(ctx)
      mkdirSync(join(dir, 'inbox'), { recursive: true })
      await observeAnswerPass(ctx, 1)
      assert.match(String(git(repo, 'status', '--porcelain')), /manual-task-1\.md|inbox\//)

      await answerReports(ctx, answer)
      assert.deepEqual(warningNotices(worker).filter((message) => message.includes('changed the worktree')), [])
      assert.equal(storedQuestions(dir)[0].acted?.changed, undefined)
    },
    { ...QUESTIONS_TEAM, git: true }
  ))

test("an answer run in the team's checkout that sees a commit that is not a board merge still has HEAD reported", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_HERE },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const repo = dirname(dir)
      boardSees(bin, fake.tasks)
      const answer = await answeredRunInCheckout(ctx)

      writeFileSync(join(repo, 'README.md'), '# Repo, written by the run\n')
      git(repo, 'commit', '-q', '-am', 'the run wrote this')
      await answerReports(ctx, answer)

      const said = await refreshUntil(worker, () => warningNotices(worker).find((message) => message.includes('on your answer')))
      assert.match(said, /^Agent C's run on your answer to question 1 of "Ship it" changed the worktree it ran in \(HEAD moved from [0-9a-f]{7} to [0-9a-f]{7}\)\./)
      assert.match(storedQuestions(dir)[0].acted?.changed ?? '', /^HEAD moved from /)
      const step = (await questionHistory(worker)).find((entry) => entry.title === 'Question 1 for you')
      assert.match(`${step?.aside} ${step?.detail}`, /changed the worktree/)
    },
    { ...QUESTIONS_TEAM, git: true }
  ))

test("an answer run in the team's checkout that sees a merge made by hand still has HEAD reported", () =>
  withBoard(
    { 'agent-a-ship-it.md': SHIP_HERE },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const repo = dirname(dir)
      boardSees(bin, fake.tasks)
      const answer = await answeredRunInCheckout(ctx)

      // A merge someone made by hand during the run: the board recorded no such merge, so HEAD moved.
      git(repo, 'checkout', '-q', '-b', 'by-hand')
      writeFileSync(join(repo, 'by-hand.txt'), 'made by hand\n')
      git(repo, 'add', 'by-hand.txt')
      git(repo, 'commit', '-q', '-m', 'feat: by hand')
      git(repo, 'checkout', '-q', 'main')
      git(repo, 'merge', '-q', '--no-ff', '-m', "Merge branch 'by-hand'", 'by-hand')
      await answerReports(ctx, answer)

      const said = await refreshUntil(worker, () => warningNotices(worker).find((message) => message.includes('on your answer')))
      assert.match(said, /^Agent C's run on your answer to question 1 of "Ship it" changed the worktree it ran in \(HEAD moved from [0-9a-f]{7} to [0-9a-f]{7}\)\./)
      assert.match(storedQuestions(dir)[0].acted?.changed ?? '', /^HEAD moved from /)
      const step = (await questionHistory(worker)).find((entry) => entry.title === 'Question 1 for you')
      assert.match(`${step?.aside} ${step?.detail}`, /changed the worktree/)
    },
    { ...QUESTIONS_TEAM, git: true }
  ))

test("an answer run in the team's checkout that leaves git status changed is still reported, also when the board merged meanwhile", () => {
  let wt = ''
  return runWithCleanup(() => withBoard(
    { 'agent-a-ship-it.md': SHIP_HERE, 'agent-a-other.md': OTHER_OWN, 'agent-b-review-other.md': OTHER_OWN_REVIEW },
    async (ctx) => {
      const { dir, bin, fake, worker } = ctx
      const repo = dirname(dir)
      wt = otherWorktree(repo, fake)
      fake.tasks.push(...otherApproved())
      boardSees(bin, fake.tasks)
      await worker.request('board.load', { force: true })
      const answer = await answeredRunInCheckout(ctx)

      // The board lands another card in the checkout, and the run leaves a file uncommitted there.
      await worker.request('task.merge', { key: OTHER_OWN_KEY })
      assert.equal((await mergeEnd(worker)).phase, 'merged')
      writeFileSync(join(repo, 'notes.txt'), 'left by the lead\n')
      await answerReports(ctx, answer)

      const said = await refreshUntil(worker, () => warningNotices(worker).find((message) => message.includes('on your answer')))
      assert.match(said, /^Agent C's run on your answer to question 1 of "Ship it" changed the worktree it ran in \(`git status` changed\)\.$/)
      assert.equal(storedQuestions(dir)[0].acted?.changed, '`git status` changed')
      const step = (await questionHistory(worker)).find((entry) => entry.title === 'Question 1 for you')
      assert.match(`${step?.aside} ${step?.detail}`, /changed the worktree/)
    },
    { ...QUESTIONS_TEAM, git: true }
  ), () => removeTempFolder(wt))
})
