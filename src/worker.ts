// Orchestra Board's worker: keeps the board fresh, answers the editor, edits team.json and the prompt files
// for Settings, runs Jev decisions, and drives the status bar item. It stays running while the plugin
// is enabled, because the plugin has a status bar item.
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { detectAgents } from './agents-detect'
import { CardQueue, type CardLock, type CardRequest } from './card-queue'
import {
  cardConsults,
  cardDetail,
  cardHistoryFor,
  cardRemoval,
  cardTaskIds,
  checkDetailSize,
  cleanupHolds,
  cleanupAboutToRunText,
  cleanupRunName,
  cleanupWaitText,
  type CleanupHold,
  historyEntry,
  reviewTasksOf,
  triageTasksOf,
  recordTriageWorktree,
  moveCardHistory,
  followUpReasons,
  recordTriageItems,
  triageRounds,
  readCardHistory,
  historyFile,
  readHistoryForWrite,
  recordAssignment,
  recordPick,
  saveCardHistory,
  reportFilePath,
  saveFullReport,
  savedReport,
  type CardHistory,
  type HistoryTask,
  writeLanding
} from './card-detail'
import { buildCardReport } from './card-report'
import {
  beforeCheckWorktreeRemoval,
  checkoutBranch,
  checkoutProblem,
  closeCheckWorktree,
  discoverChecks,
  failingDetail,
  landBranch,
  mergeMessage,
  mergeTiming,
  MergeViews,
  openCheckWorktree,
  readTaskCommit,
  RESOLVE_CONTINUE_NOTE,
  resolveBrief,
  resolveNote,
  resolverMark,
  restoreTaskWorktree,
  worktreeOperation,
  runCheck,
  shapeSteps,
  step as mergeStep,
  sweepCheckWorktrees,
  trialMerge,
  type CheckResult,
  type MergeReason,
  type TaskCommit
} from './merge'
import { readConflicts } from './conflicts'
import { diffRange, insideFolder, readDiff, readDiffFile, readLines, safeTreePath, sameRange, type DiffRange } from './diff'
import { runGit } from './git-history'
import { boardSignature, childEnv, countColumns, emptySnapshot, lightDoneItem, lightItem, limitBoardLoad, resolveTeamFolder, statusBarView } from './board-source'
import { BoardReader, readBoard, reviewLinesOf, SharedReads } from './board-read'
import { awaitingPick, awaitingWorker, CheckoutWait, CleanupWait, PickWait, ReadySince, ReviewWait, reviewWaits, roundOf, sameReviewStart, startable, StartQueue, unstarted, type PendingReview, type QueuedStart } from './card-wait'
import { busyCards, CHECKOUT_LABEL, readyList, SLOT_LABEL, slotMarks, slotPlan, startsNow, type SlotPlan } from './worker-slots'
import { DecisionEngine } from './decisions'
import { safeBranch } from './git-history'
import { runtimeFolder, writeBoardState, writeReadyState } from './board-cli'
import { archiveInboxFile, ensureGuide, INBOX_DIR, INBOX_QUIET_MS, inboxBrief, parseInboxTask, readInbox, sessionPrompt, startsManually } from './inbox'
import { claimRequest, finishRequest, findRequestCard, readyRequests, recoverRequests, REQUESTS_DIR, type AnswerRequest, type BoardRequest, type RequestOutcome } from './requests'
import { actedDraft, actedOf, actionDraft, addQuestions, followCards, answerAttentionDraft, answerDue, answeredDraft, answerRefusal, answerRunning, askedDraft, closeForRemoved, moveCardQuestions, noLead, notActed, openCounts, parseAnswerReport, QuestionStore, questionsOf, recordAnswer, type AnswerInput, type FinishedTriage } from './questions'
import { DEFAULT_MODEL } from './jev'
import { launchFlags, launchSettings } from './launch'
import { AttentionStore, settleFailedStop, dispatchHealth, workerEnded, hiddenMark, readKilledCheck, RunWatcher, terminalClosed, watchTiming, withAttention, type AttentionEntry, type DispatchHealth } from './run-watch'
import { cardDraft, cardsState, cleanupDraft, eventDraft, EventLog, mergeCard, mergeDrafts, mergedDraft, resolverAsks, stoppedCheckDraft, type LogDraft } from './event-log'
import { CHECKOUT_FILES_IN_LINE, checkoutFiles, checkoutFilesInLine, checkoutPathInLine } from './checkout-files'
import { actionForYouEvent, answerOutcomeEvent, boardEvents, classifyEscalation, clock, CONTINUE_NOTE, noLeadAnswerEvent, notifyKinds, pauseTiming, reviewerWaits, roundNumber, SentLog, showsNotification, waitKey, type BoardEvent } from './notify'
import { earlierStart, orcaTime, tasksOfSpec } from './start-guard'
import { stepTimer } from './timing'
import { NOTIFY_SETTINGS, type QuestionRecord, type NextPick, type ReadyList, type StartNextResult, type WorkerSlot, type Agent, type BoardItem, type BoardResult, type BoardSnapshot, type Bot, type CleanupResult, type RemovalPlan, type RemovalWork, type Column, type Decision, type DetectedAgent, type MergeView, type PickHow, type RoundPick, type TeamConfig, type TeamState, type Verdict } from './protocol'
import { boardFileTarget, checkTeamFolder, defaultTeamFolder, focusedWorkspace, folderSuggestions, ownerOf, pluginFolderWarning, TEAM_DIR, type WorkspaceEntry } from './setup'
import { answerCommand, botReplyCard, botReplyVerdict, cardNamed, dismissCommand, isAction, latestReportOf, linkedSpecFile, parseUtc, personSendBackPending, questionOpen, reportedFailed, triageReportItems, triageReportLines } from './shared/model'
import { joinAnd, withSentenceStop } from './shared/sentence'
import { assigneeChoice, leadOf, roundTriageFix, automaticReviewerPick, boardReviewerPick, dependencyCard, removalBlocked, REMOVAL_WORK_LABEL, briefSection, currentTriage, isTaskCard, linkOf, triageItemList, triageLead, triagePlan, triageSendBack, type TriageEntry, cardReviewer, consultDisagreement, consultPickHow, consultPickLabel, NO_CONSULTANT, pickConsultant, reviewVerdict, type ConsultPick, type ReviewerChoice, cardsNaming, recordedMerge, countsAsFailed, currentAgentId, editableBeforeStart, findAgent, jevNobodyFits, jevVerdict, jevWhyNot, needsReviewer, ownerOf as cardOwner, planMove, rankedFits, resolveAgentRef, suggestedAssigneePick, suggestedReviewerPick, teamProblems, cardsNeedingReviewer, automaticSendBack, lastRoundAutomatic, sendBackPending, PERSON_AUTHOR, roundReviewerId, cardReportBlocker, mergeBlocker, VERDICT_LABEL, suggestedReviewer, boardAuthor, namedAgent, roundSteers, steerAuthor, steerRefusal, STEER_HEAD, roundsUsedHold, roundsHoldMergeText, reviewOfRound, maxWorkersOf, ordinal, slotLine, waitsOnlyForRemoved, replacementCycle, replacementMoves, replacementRefused, reviewEntries, REPLACES_HEAD, NOW_WAITS_HEAD, nowWaitsNote, type ReplacementMoves } from './shared/model'
import {
  answerQuestion,
  boardPathspecs,
  appendReview,
  appendReviewPair,
  assignSpec,
  briefTemplate,
  checksOutsideMerge,
  cleanUpTaskResult,
  cleanupLeft,
  countOpenSessions,
  consultAnswer,
  consultParagraph,
  consultSpecsOf,
  consultAnswerFile,
  consultLinks,
  removeConsultAnswers,
  removeSteerFiles,
  CONSULTS_LINE,
  setRunVerdict,
  splitSpec,
  consultTeammates,
  consultWay,
  createConsultSpec,
  createTriageSpec,
  createAnswerSpec,
  readOutOfScope,
  triageSpecsOf,
  CONSULT_ANSWER_LIMIT,
  readConsultCode,
  createReviewSpec,
  createSpec,
  type FullReportRef,
  createTaskWorktree,
  ensureBoardHome,
  gitCall,
  gitCallWithin,
  joinSpec,
  listAllWorkers,
  listRunTasks,
  orcaCandidates,
  removalLoss,
  removalWorktree,
  removeCardSteps,
  readRemovedCards,
  type RemovalTask,
  type OutOfScopeNote,
  removedTaskIds,
  withDependsOn,
  withReviewLine,
  type SpecEdit,
  sessionsInWorktree,
  promptHead,
  recordBoardMerge,
  messagePayload,
  OrcaError,
  outsideMerge,
  parseConsult,
  replyToQuestion,
  readBoardHome,
  readRuns,
  readSpecBranch,
  repoBranches,
  recordOutsideMerge,
  recordRun,
  retryWorker,
  runOrca,
  removeSpecLine,
  aboveReview,
  reviewLink,
  reviewsRound,
  sendDispatchNote,
  steerFile,
  steerFilesOf,
  steerNote,
  STEER_NOTE_LIMIT,
  roundReviewSpecs,
  launchSession,
  sessionLaunchArgs,
  setPriority,
  setSpecBranch,
  setSpecLine,
  specPathOf,
  startWorker,
  startsAfresh,
  isBotId,
  botHandoffBody,
  botNameOf,
  botStartRefusal,
  listBots,
  startBot,
  markBotStarted,
  sweepWriteWholeTemps,
  dispatchTerminal,
  lastRun,
  reworkLine,
  taskBase,
  uncommittedEntries,
  uncommittedFiles,
  workRulesSection,
  worktreeLine,
  worktreeRows,
  findTaskWorktree,
  LONG_CHECKS_RULE,
  worktreeSelector,
  withWorkRules,
  writeWorkRules,
  writeSpecWhole,
  type BoardHome,
  type CleanupDeps,
  type CleanupInput,
  type CleanupLeftInput,
  type ConsultContext,
  type InboxMessage,
  type OrcaTaskRow,
  type RecordedRun,
  type WorkerRow,
  type StartedWorker
} from './task-actions'
import { agentIdAfterSave, DEFAULT_BOARD, deleteAgent, deleteTeam, exportTeam, importTeam, normalizeAgent, readConfig, readTeamState, saveAgent, saveBoard, saveTeam } from './team-store'

const CACHE_MS = 5_000
/** How often the board writes its sign of life (state/alive) between reads. */
const ALIVE_MS = 60_000
const AGENT_EVENT_DELAY_MS = 5_000
const FILE_EVENT_DELAY_MS = 1_500
const DEFAULT_REFRESH_SECONDS = 60
const MIN_REFRESH_SECONDS = 15
/** What the board shows before a team folder is set. */
const NO_TEAM: TeamState = { config: { version: 1, roles: [], teams: [], agents: [], board: DEFAULT_BOARD, renamed: {} }, prompts: { agents: {}, teams: {} }, specCounts: {} }
const BOARD_FILE_TEXT = '{ "note": "Opened by the Orchestra Board plugin. The content of this file is not used." }\n'
const STATUS_ITEM = 'summary'
const TOKEN_SECRET = 'jevToken'
const SPEC_FILE = /^tasks\/[^/\\]+\.md$/
const WATCHED = ['tasks', 'agents', 'teams', INBOX_DIR, REQUESTS_DIR]
const DETECT_CACHE_MS = 10 * 60_000
/** Orca worker states after which a dispatch no longer works (the board reader's ENDED_WORKER_STATES). */
const ENDED_WORKERS: ReadonlySet<string> = new Set(['stopped', 'failed', 'abandoned'])
/** Orca task statuses a removal cancels: an unfinished task becomes failed with the result cancelled. */
const UNFINISHED_TASK_STATUS: ReadonlySet<string> = new Set(['pending', 'ready', 'dispatched', 'blocked'])
/** How long the picker waits for Jev: a person's Start may be queued behind the pick. */
const JEV_PICK_TIMEOUT_MS = 30_000
/** After automatic starts refused for uncommitted work in the team's checkout (see startReady). */
const startsOnceClean = (count: number) => `Once that is done, the board starts ${count === 1 ? 'it' : 'them'} by itself.`
/** After inbox cards the picker assigned whose launch failed (see applyPick). */
const startsAgain = (count: number) => `The board starts ${count === 1 ? 'it' : 'them'} again with its next refresh.`

/**
 * The Done notice after Approve & merge: the card, the merge into its base, and what the cleanup did. A refresh that
 * finishes the board's own merge whose Merged mark failed posts the same notice, so both callers share this wording.
 */
const mergedDoneBody = (title: string, base: string, merge: string, cleanup: string | null | undefined) =>
  `"${title}" is Done · Merged into ${base} (${merge}).${cleanup ? ` ${cleanup}` : ''}`

/** Why an automatic pick did not end in a start: the refusals startCard and applyPick mark. */
type PickFailure = { started?: boolean; changed?: boolean; uncommitted?: boolean; assigned?: { name: string; key: string } }

/** A start's pick for the card's history: the card, which of its tasks (Orca names the task at the start), and how. */
type StartPick = { card: string; task: { kind: 'work'; round: number } | { kind: 'review' | 'consult' | 'triage'; key: string; round: number }; how: PickHow }

/** A card a request named, tracked from the request's arrival until it queues or the request ends. */
type TrackedRequest = { readonly key: string; readonly request: CardRequest; end(): void }

/** A card a removal locks, with the label its job shows in the card's queue. */
type LockTarget = { readonly target: string | CardRequest; readonly label: 'remove' | 'relink' }

const pickNow = (agent: string, how: PickHow): RoundPick => ({ agent, how, at: new Date().toISOString() })

/** The team picker's worker for a card, and how it was picked; null with the reason when there is no clear one. */
type WorkerChoice = { agent: string | null; why: string; how?: PickHow }

/**
 * `landing`: the run has reached its merge into the team's checkout, which a stop does not abort. `liveError`: the run
 * threw an error while it was not stopped, so the catch tells it even when the stop lands during the cleanup.
 */
type MergeRun = { controller: AbortController; cleaning: boolean; landing: boolean; liveError: boolean; done: Promise<void> }

const disposers: Array<() => void> = []

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** Why a name a request gives is no agent of the team, with the team's agents: one wording for every signed request. */
function noSuchAgent(ref: string, config: TeamConfig): string {
  return `"${ref}" is no agent of the team. The agents are: ${config.agents.map((entry) => `${entry.name} (${entry.id})`).join(', ') || 'none'}.`
}

/** The agent who signs a removal's History lines, by the name the request gives; null when it names none. */
async function removalSigner(folder: string, ref: string | null): Promise<{ signer: Agent | null } | { error: string }> {
  if (!ref) return { signer: null }
  const config = await readConfig(folder)
  const signer = namedAgent(ref, config.agents, config.renamed)
  return signer ? { signer } : { error: noSuchAgent(ref, config) }
}

/** Team-store and validation errors reach the editor as `invalid_params` with their message. */
function asHostError(error: unknown): Error {
  const code = (error as { code?: unknown }).code
  return codedError(typeof code === 'string' ? code : 'action_failed', errorMessage(error))
}

let boardWorkObserverForTests: ((work: Promise<unknown>) => void) | null = null

/** Tests observe work that may finish after deactivation, before removing their fixture. */
export function setBoardWorkObserverForTests(observer: typeof boardWorkObserverForTests): void {
  boardWorkObserverForTests = observer
}

let afterReviewsReadForTests: ((pending: Record<string, PendingReview>) => Promise<void>) | null = null

/**
 * Tests only (see board-actions.test.ts): a pass waits here after it read the reviews waiting to start, so a test can act
 * inside that window. Null in the board itself, read each time a pass reaches it.
 */
export function setAfterReviewsReadGateForTests(gate: typeof afterReviewsReadForTests): void {
  afterReviewsReadForTests = gate
}

let beforeForgetRemovedForTests: ((keys: readonly string[]) => Promise<void>) | null = null

/**
 * Tests only (see board-actions.test.ts): Remove card waits here after it deleted the card's spec and before it forgets
 * the card, so a test can refresh the board inside that window. Null in the board itself.
 */
export function setBeforeForgetRemovedForTests(gate: typeof beforeForgetRemovedForTests): void {
  beforeForgetRemovedForTests = gate
}

let afterCleanupRunForTests: (() => Promise<void>) | null = null

/**
 * Tests only (see board-actions.test.ts): a held-back cleanup waits here after it ran and before the board reads what it
 * left, so a test can read the card's details in that window. Null in the board itself, read each time one runs.
 */
export function setAfterCleanupRunGateForTests(gate: typeof afterCleanupRunForTests): void {
  afterCleanupRunForTests = gate
}

let cleanupPassGateForTests: ((after: 'announceCleanupHoldChanges' | 'checkTriages') => Promise<void>) | null = null

/** Tests only: holds the pass at either boundary before automatic cleanup so a test can refresh the board there. */
export function setCleanupPassGateForTests(gate: typeof cleanupPassGateForTests): void {
  cleanupPassGateForTests = gate
}

/**
 * The detail a failed check's step reads: the stop, a held output past the time limit, the failing tests, or the
 * exit code. A stopped check reads as stopped even when a process outside the stopped tree held its output.
 */
export function checkFailureDetail(result: CheckResult, checkMinutes: number): string {
  const limit = `${checkMinutes} ${checkMinutes === 1 ? 'minute' : 'minutes'}`
  if (result.timedOut && result.stopped) return `Stopped after ${limit}, the Check time limit in Settings → Board.`
  if (result.timedOut && result.held)
    return `Its shell exited with code ${result.code ?? 'none'}, but a process it started still held its output after ${limit}, the Check time limit in Settings → Board.`
  if (result.failing) return failingDetail(result.failing)
  if (result.code === null) return 'It did not run.'
  return `Exit code ${result.code}.`
}

export default function activate(orca: OrcaWorkerApi): void {
  const observeWorkForTests = boardWorkObserverForTests
  /**
   * Every promise the board starts without awaiting, and that can write into the team folder, goes through here, so the
   * tests' wait for the board's work sees it before it removes its folder. With no test observer it does nothing.
   */
  function detached<T>(work: Promise<T>): Promise<T> {
    observeWorkForTests?.(work)
    return work
  }

  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  let cache: BoardResult | null = null
  /**
   * The Team folder setting the cached board was read with: the marks' key. The snapshot's teamFolder is the reader's
   * (an upper-case drive letter), which can differ from the setting as written.
   */
  let cacheFolder: string | null = null
  let fullItems = new Map<string, BoardItem>()
  /**
   * When the read that made fullItems began (ISO), for state/cards.json's `readAt`: a line at or after it may be newer
   * than that read's view. Empty before the first read.
   */
  let fullItemsReadAt = ''
  /** The rename version when fullItems was read. Null means the read began during a rename, or there is no read yet. */
  let fullItemsRenameVersion: number | null = null
  /**
   * The saved report's triage lines for each finished triage whose Orca report lists no items, by task id.
   * Null means the card's history has no saved report text, including when its file was gone. An empty string
   * means the full report was read and has no bracketed lines.
   * A read is kept only if it succeeds without a report save or agent rename making it stale. Failures and reads
   * overlapped by a rename leave the entry absent for the next pass. Kept text is applied to every rebuild of
   * fullItems (refresh), so a refresh between hand-over and a reader cannot lose it. Cleared when a report is saved.
   */
  const triageSavedText = new Map<string, string | null>()
  const triageReadFailuresLogged = new Set<string>()
  /** Advance only after saveFullReport resolves, with the cache deletion, so an in-flight read detects the write. */
  let reportSaveVersion = 0
  const cardReads = new WeakMap<BoardItem, number>()
  let teamState: TeamState | null = null
  let signature = ''
  let pending: ReturnType<typeof setTimeout> | null = null
  let interval: ReturnType<typeof setInterval> | null = null
  const watchers: FSWatcher[] = []
  let watchedKey = ''

  const engine = new DecisionEngine({
    token: async () => (await orca.secrets.get(TOKEN_SECRET)) || null,
    model: async () => {
      const value = await orca.settings.get('jevModel')
      return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_MODEL
    },
    auto: async () => (await orca.settings.get('jevAuto')) !== false,
    protection: async () => {
      try {
        return (await orca.host.call('secrets.protection')).status
      } catch {
        return 'unknown'
      }
    },
    storage: orca.storage as never,
    fetch: globalThis.fetch as never,
    log: (message) => orca.log(message),
    changed: () => {
      void republish()
      void pickDecided()
      void reviewDecided()
    },
    status: (status) => orca.panels.post('jev.changed', status)
  })
  const ready = engine.init().catch((error) => orca.log(`Jev cache could not be read: ${errorMessage(error)}`))
  /** Cards whose automatic start waits for a clean team checkout (see startReady), kept across reloads. */
  const checkoutWait = new CheckoutWait(orca.storage as never, (message) => orca.log(message))
  /** Inbox cards whose worker the team's picker has not chosen yet (see retryPicks), kept across reloads. */
  const pickWait = new PickWait(orca.storage as never, (message) => orca.log(message))
  /** Done cards whose cleanup waits for a lead's run still working in their worktree (see finishWaitingCleanups), kept across reloads. */
  const cleanupWait = new CleanupWait(orca.storage as never, (message) => orca.log(message))
  /**
   * The runs each Done card's cleanup waited for at the board's last reading, by team folder and card key
   * (announceCleanupHoldChanges): a pass that reads them changed tells the card's open details to read again.
   */
  const cleanupHoldSignatures = new Map<string, string>()
  /** Reviews picked whose reviewer has not started yet (see startReview), kept across reloads. */
  const reviewWait = new ReviewWait(orca.storage as never, (message) => orca.log(message))
  /** When each card the board starts by itself became ready: the worker-slot queue's order, kept across reloads. */
  const readySince = new ReadySince(orca.storage as never, (message) => orca.log(message))
  /** The cards the person queued for a worker slot (Start next…), with the worker they chose, kept across reloads. */
  const startQueue = new StartQueue(orca.storage as never, (message) => orca.log(message))
  /** Cards with a start under way (a launch running), by key, how many at once: they hold a worker slot (worker-slots.ts). */
  const starting = new Map<string, number>()
  /** What each card that waits for a worker slot shows, from the last refresh (slotMarks). */
  let slotView = new Map<string, WorkerSlot>()
  /**
   * Cards an assign renamed since the board's last read: new name → name before. A start that assigns its card is
   * recorded under the new name, and holds its slot under the name the read still lists (busyCards).
   */
  const renamedSinceRead = new Map<string, string>()
  /**
   * Specs started for a card under their own key since the board's last read (a review, a triage, a consult): spec key
   * → card key. Their run records hold the card's slot until the read lists the spec (busyCards).
   */
  const linkedSinceRead = new Map<string, string>()
  /**
   * The board's read that this pass's in-flight steps (send-backs, reviews, triages) saw. A read that lands later in the
   * pass may show a card whose agent stopped, and whose next step those steps have not seen yet: the card keeps its slot
   * (slotState) until the next round of the pass's loop runs them on that read. null between passes.
   */
  let passRead: Map<string, BoardItem> | null = null
  /**
   * The last error each card's automatic review reported (see startReviews): a review that fails the same way every
   * pass says so once, and the card waits for you in the decisions bar (the snapshot's reviewFailed).
   */
  const reviewErrors = new Map<string, string>()
  /** The board's marks on cards whose worker needs you: an escalation, or a dead worker it stopped (see run-watch.ts). */
  const attention = new AttentionStore(orca.storage as never, (message) => orca.log(message))
  /** The events the board told the person (notify), kept across reloads so none is told twice. */
  const sent = new SentLog(orca.storage as never, (message) => orca.log(message))
  /** The board's event log (state/events.ndjson), which `orchestra-board watch` reads: each event once, also across reloads. */
  const events = new EventLog((message) => orca.log(message))
  /** The runtime folder the board runs from, per team folder (runtimeFolder): the folder it runs from does not change while it runs. */
  const runtimes = new Map<string, Promise<string | null>>()

  /**
   * The files the team folder keeps for agents: CREATING-TASKS.md, sessions/, ORCHESTRA.md (the orchestra-board
   * command), the board's Node CLI with its launcher, and the Claude Code skill in the repository. A board that runs
   * from a runtime folder (a worktree of the team's repository) names it there, for `orchestra-board dev`.
   */
  async function writeTeamFiles(folder: string, config: TeamConfig): Promise<void> {
    let runtime = runtimes.get(folder)
    if (!runtime) runtimes.set(folder, (runtime = runtimeFolder(dirname(folder), pluginRoot, gitCall)))
    return ensureGuide(folder, { board: config.board, agents: config.agents }, await runtime)
  }

  // Work still in flight when the worker stops (a dev reload, Orca quitting) must not start timers or watchers
  // afterwards: they would keep the process alive and the team folder locked.
  let stopped = false
  let workerCheck: ReturnType<typeof setInterval> | null = null
  let pauseCheck: ReturnType<typeof setInterval> | null = null
  /** The board's sign of life for `orchestra-board watch`, written on its own timer: a long refresh interval is no silence. */
  let aliveTick: ReturnType<typeof setInterval> | null = null
  disposers.push(() => {
    stopped = true
    watcher.stop()
    if (workerCheck) clearInterval(workerCheck)
    if (pauseCheck) clearInterval(pauseCheck)
    if (aliveTick) clearInterval(aliveTick)
    if (pending) clearTimeout(pending)
    if (interval) clearInterval(interval)
    for (const watcher of watchers.splice(0)) watcher.close()
    engine.stop()
  })

  /** Null until the team folder is set: by Open board, the first saved agent or team, or the setting. */
  async function teamFolder(): Promise<string | null> {
    return resolveTeamFolder(await orca.settings.get('teamFolder'))
  }

  /** For cards that already exist, so their folder does too. */
  async function requireFolder(): Promise<string> {
    const folder = await teamFolder()
    if (!folder) throw codedError('invalid_params', 'The board has no team folder yet. Add an agent in Settings first.')
    return folder
  }

  /** Orca's workspaces and the focused one. */
  async function workspaces(): Promise<{ all: WorkspaceEntry[]; focused: WorkspaceEntry | null }> {
    const { workspaces: all } = await orca.host.call('workspace.list')
    const context = await orca.host.call('workspace.readContext').catch(() => null)
    return { all, focused: focusedWorkspace(context, all) }
  }

  /**
   * The team folder, set to <focused workspace>/.orca-team the first time the board needs one, so a new
   * user goes straight to Settings and adds agents. Settings → Board can move it later.
   */
  let adopting: Promise<string> | null = null
  async function ensureFolder(known?: { all: WorkspaceEntry[]; focused: WorkspaceEntry | null }): Promise<string> {
    const folder = await teamFolder()
    if (folder) return folder
    adopting ??= (async () => {
      const { all, focused } = known ?? (await workspaces())
      const next = defaultTeamFolder(all, focused)
      if (!next) throw codedError('invalid_params', `Focus the workspace your agents work in (the team is saved in its ${TEAM_DIR} folder), or pick a folder in Settings → Board.`)
      await mkdir(next, { recursive: true })
      await orca.settings.set('teamFolder', next)
      orca.log(`Team folder set to ${next}`)
      return next
    })().finally(() => {
      adopting = null
    })
    return adopting
  }

  // Throttle, not debounce: agent status events can arrive every second, and a debounce would never fire.
  function schedule(delayMs: number): void {
    if (pending || stopped) return
    pending = setTimeout(() => {
      pending = null
      void load(true)
    }, delayMs)
  }

  /** Watches tasks/, agents/ and teams/; a new team gets them later, so watch again when one appears. */
  function watchFolder(folder: string | null): void {
    if (stopped) return
    const present = folder ? WATCHED.filter((name) => existsSync(join(folder, name))) : []
    const key = folder ? `${folder}|${present.join(',')}` : ''
    if (key === watchedKey) return
    for (const watcher of watchers.splice(0)) watcher.close()
    watchedKey = key
    if (!folder) return
    for (const name of present) {
      const path = join(folder, name)
      try {
        watchers.push(watch(path, () => schedule(FILE_EVENT_DELAY_MS)))
      } catch (error) {
        orca.log(`Cannot watch ${path}: ${errorMessage(error)}`)
      }
    }
  }

  async function updateStatusBar(result: BoardResult): Promise<void> {
    try {
      await orca.host.call('statusBar.update', { id: STATUS_ITEM, ...statusBarView(result) })
    } catch (error) {
      orca.log(`statusBar.update failed: ${errorMessage(error)}`)
    }
  }

  /** The reviewer of a card's current review, as `automaticSendBack` takes it: its ID and the name the board shows. */
  function reviewAuthor(item: BoardItem, agents: Agent[]): { id: string; name: string } {
    const id = item.reviewer?.persona ?? ''
    return { id, name: agents.find((agent) => agent.id === id)?.name ?? id }
  }

  /**
   * A card's hand-back for its current triage, as `sendBackTriages` plans it: the lead's reasons, the author, and
   * whether its lines are written already and only the worker's start is left. The current triage is read from the
   * card's linked triages, as that pass reads it.
   */
  function triageHandBack(item: BoardItem, all: BoardItem[], config: TeamConfig): { note: string; by: string; pending: boolean; triage: BoardItem } | null {
    const triage = currentTriage(item, triageTasksOf(item, all, config.renamed))
    if (!triage) return null
    const lead = { id: triage.persona, name: config.agents.find((agent) => agent.id === triage.persona)?.name ?? triage.persona }
    const sendBack = triageSendBack(item, triage, lead)
    return sendBack ? { ...sendBack, triage } : null
  }

  /**
   * The team check runs here, so on each refresh and after each team change (republish): cards that name an agent
   * the board cannot start, a dependency not on the board, or an agent with no prompt. It only reads.
   */
  function snapshotFrom(base: Pick<BoardSnapshot, 'generatedAt' | 'teamFolder' | 'columns'>, state: TeamState, folder: string | null): BoardSnapshot {
    const items = [...fullItems.values()]
    // A hand-back its worker's start could not make is retried by the board: the card is not a review left with
    // changes. A review's hand-back (automaticSendBack) and the lead's triage one (triageSendBack, the board's or the
    // person's) both count, so every reader of the list treats them the same.
    const pendingSendBacks = items
      .filter((item) => {
        const review = item.reviewer ? fullItems.get(item.reviewer.key) : null
        if (review && automaticSendBack(item, review, state.config.board.reviewRounds, reviewAuthor(item, state.config.agents))?.pending) return true
        // Only a card in Under Review with a hand-back written can be here: triageSendBack checks both, and its
        // linked triages are read for those cards alone.
        if (item.column !== 'Under Review' || !item.review?.lines.length) return false
        return Boolean(triageHandBack(item, items, state.config)?.pending)
      })
      .map((item) => item.key)
    return {
      ...base,
      items: withQuestionCounts(withSlots(withResolverMarks(withAttention(items, attention.current(folder)), folder))).map((item) => ({
        ...(item.column === 'Done' ? lightDoneItem(item) : lightItem(item)),
        cardReportAvailable: cardReportRefusal(item) === null
      })),
      omittedDone: 0,
      agents: state.config.agents,
      teams: state.config.teams,
      board: state.config.board,
      renamed: state.config.renamed,
      problems: teamProblems(items, state.config.agents, state.config.renamed, state.prompts.agents),
      decisions: engine.current(),
      reviewFailed: [...reviewErrors.keys()].filter((key) => fullItems.has(key)),
      pendingSendBacks
    }
  }

  /** A card whose conflict resolver waits for the person shows "Needs you", unless a mark of its own shows already. */
  function withResolverMarks(items: BoardItem[], folder: string | null): BoardItem[] {
    const waiting = new Map(folder ? mergeViews.current(folder).flatMap((view) => {
      const mark = resolverMark(view)
      return mark ? [[view.key, mark] as const] : []
    }) : [])
    if (!waiting.size) return items
    return items.map((item) => (item.attention || !waiting.has(item.key) ? item : { ...item, attention: waiting.get(item.key) }))
  }

  /** A card that waits for a free worker slot reads "Queued for a worker slot", with its place (WorkerSlot). */
  function withSlots(items: BoardItem[]): BoardItem[] {
    if (!slotView.size) return items
    return items.map((item) => {
      const slot = slotView.get(item.key)
      return slot && !item.attention ? { ...item, label: slot.checkout ? CHECKOUT_LABEL : SLOT_LABEL, slot } : item
    })
  }

  /** The team with how many cards name each agent, for Settings' warning before a rename or a delete. */
  function withCardCounts(state: TeamState): TeamState {
    if (!cache?.ok) return state
    const items = [...fullItems.values()]
    const namedOnCards = Object.fromEntries(state.config.agents.map((agent) => [agent.id, cardsNaming(agent.id, items, state.config.agents, state.config.renamed)]))
    return { ...state, namedOnCards }
  }

  /** Spec names of the cards not in Orca yet: the specs a rename may rewrite. */
  function notStartedSpecs(): Set<string> {
    const names = [...fullItems.values()].filter((item) => item.specFile && editableBeforeStart(item).ok).map((item) => (item.specFile as string).replace(/^tasks\//, '').replace(/\.md$/, ''))
    return new Set(names)
  }

  function post(result: BoardResult): void {
    const next = result.ok
      ? `${result.snapshot.teamFolder}\n${boardSignature(result.snapshot.items)}\n${JSON.stringify(result.snapshot.decisions)}\n${JSON.stringify(result.snapshot.agents)}\n${JSON.stringify(result.snapshot.board)}\n${JSON.stringify(result.snapshot.renamed)}\n${JSON.stringify(result.snapshot.problems)}\n${JSON.stringify(result.snapshot.reviewFailed)}\n${JSON.stringify(result.snapshot.items.map((item) => item.attention ?? null))}
${JSON.stringify(result.snapshot.items.map((item) => item.slot ?? null))}
${JSON.stringify(result.snapshot.items.map((item) => item.openQuestions ?? 0))}`
      : `error:${result.error}`
    if (next === signature) return
    signature = next
    orca.panels.post('board.changed', { loadedAt: result.loadedAt, counts: result.ok ? countColumns(result.snapshot.items, result.snapshot.renamed) : null })
  }

  /** Rebuild the snapshot from memory (new decision, team edit) without reading the board again. */
  async function republish(): Promise<void> {
    if (!cache?.ok || !teamState) return
    cache = { ok: true, snapshot: snapshotFrom(cache.snapshot, teamState, cacheFolder), loadedAt: Date.now() }
    // The status bar counts the marks too: it follows them at once, not at the next refresh.
    void updateStatusBar(cache)
    post(cache)
  }

  /** The board's reads, in Node (board-read.ts). */
  const reader = new BoardReader({ log: (message) => orca.log(message), read: (folder) => readBoard(folder) })

  /** Team folders this run swept for writeWhole's leftovers: the sweep runs once, when the board starts serving one. */
  const sweptFolders = new Set<string>()

  /** Removes the temporary files an earlier write of the board left in the team folder, once per start. */
  async function sweepLeftovers(folder: string): Promise<void> {
    if (sweptFolders.has(folder)) return
    sweptFolders.add(folder)
    const removed = await sweepWriteWholeTemps(folder)
    if (removed) orca.log(`Removed ${removed} leftover temporary ${removed === 1 ? 'file' : 'files'} in ${folder}`)
  }

  async function refresh(): Promise<BoardResult> {
    const readRenameVersion = activeRenames ? null : renameVersion
    await ready
    await attention.ready()
    const folder = await teamFolder()
    // Clearing clutter must not delay the board: the sweep runs beside the read, and never rejects.
    if (folder) void detached(sweepLeftovers(folder))
    // Before the read, so a change made after this moment need not be in what the read shows: cards.json says so.
    const readAt = new Date().toISOString()
    let result: BoardResult
    try {
      // A job that settles during the read may have changed a card the reader already saw.
      const stamp = cards.settles
      // No team folder yet: an empty board, which points to Settings.
      const [script, state] = folder ? await Promise.all([reader.read(folder), readTeamState(folder)]) : [emptySnapshot(null), NO_TEAM]
      for (const item of script.items) cardReads.set(item, stamp)
      fullItems = new Map(script.items.map((item) => [item.key, item]))
      fullItemsReadAt = readAt
      fullItemsRenameVersion = readRenameVersion
      // A triage's saved report the board read before: every version of fullItems carries it for its readers.
      withTriageSavedTexts()
      // A rename the read shows is over; one it does not show yet (the read raced the assign) stays.
      for (const next of [...renamedSinceRead.keys()]) if (fullItems.has(next)) renamedSinceRead.delete(next)
      for (const spec of [...linkedSinceRead.keys()]) if (fullItems.has(spec)) linkedSinceRead.delete(spec)
      teamState = state
      // A stored Approve & merge the board stopped while its checks ran is told once, now that its card is read.
      if (folder) await tellStoppedChecks(folder)
      if (folder) await writeAlive(folder)
      // The marks of tasks that reported, settled or left the board go (the board's memory, not a card change).
      if (folder) await attention.settle(folder, script.items)
      await engine.setContext(script.items, state.config.agents, state.prompts.agents)
      const queue = folder ? await queueView(folder, state.config) : null
      slotView = queue?.marks ?? new Map()
      // What `orchestra-board board` and `tasks` print, once the queue is known: a terminal never reads the board itself.
      if (folder) await writeBoardState(folder, withSlots(script.items), state.config.agents).catch((error) => orca.log(`state/board.md and state/tasks.md were not written: ${errorMessage(error)}`))
      // What `orchestra-board ready` prints: Start next…'s list as of this read.
      if (folder && queue) await writeReadyState(folder, queue.list, state.config.agents).catch((error) => orca.log(`state/ready.md was not written: ${errorMessage(error)}`))
      result = { ok: true, snapshot: snapshotFrom(script, state, folder), loadedAt: Date.now() }
      watchFolder(folder)
    } catch (error) {
      result = { ok: false, error: errorMessage(error), teamFolder: folder, loadedAt: Date.now() }
      orca.log(`Board refresh failed: ${result.error}`)
    }
    cache = result
    cacheFolder = folder
    if (stopped) return result
    void updateStatusBar(result)
    post(result)
    // A refresh only reads: the board and Jev's assessment. What changes cards runs after it (afterRefresh).
    if (result.ok && folder) void engine.enqueue()
    return result
  }

  /** Reads shared by everyone who asks at about the same time (SharedReads); the board's own work follows each. */
  const reads = new SharedReads(async (): Promise<BoardResult> => {
    // A read queued behind one that ran when the worker stopped never starts: it would watch folders again.
    if (stopped) return cache ?? { ok: false, error: 'The board stopped.', teamFolder: null, loadedAt: Date.now() }
    const current = refresh()
    current.then(afterRefresh, () => undefined)
    void detached(current)
    return current
  })

  /**
   * Without `force` the cache or a running read will do. With `force` (an action, a report, a refresh) the read starts
   * after the call: the caller waits for the next read, which every caller arriving meanwhile shares.
   */
  function load(force: boolean): Promise<BoardResult> {
    if (!force && cache && Date.now() - cache.loadedAt < CACHE_MS) return Promise.resolve(cache)
    return reads.get(force)
  }

  /**
   * The board's own work once a refresh is done, one pass at a time: finish the cards merged outside the board, start
   * the next steps of cards in flight (send-backs, reviews, triages), run the cleanups that waited for a lead's run,
   * then import inbox/, ask the picker again about the inbox cards it had no choice for, start the cards whose
   * dependencies are Done and the cards the person queued. Card changes go through the card queue like a person's. A
   * step that throws is logged and the pass goes on with the next one (passStep). A refresh during a pass (the pass's
   * own included) asks for one more pass when it ends. The board's Run is not read here: its mail arrives through the
   * watch (RunWatcher), so a refresh only reads.
   */
  let automatic: Promise<void> | null = null
  let again = false
  /**
   * Inbox cards whose pick was tried and did not settle: they wait for the board's timer or a person's refresh
   * (`retryLoad`). Each try reads the board and may rewrite the spec, and the board refreshes after either, so
   * trying them again on any refresh would retry a failing launch every few seconds.
   */
  const pickTried = new Set<string>()
  const mergeCheckTried = new Set<string>()
  /** Set by the timer and a person's refresh: the next pass retries failed automatic steps. */
  let retryTried = false
  let retryAnswers = false
  function afterLeadSave(): void {
    // A pass already in flight may still record a refusal. Clear its try in the next pass.
    retryAnswers = true
    boardPass()
  }
  function retryLoad(): Promise<BoardResult> {
    retryTried = true
    return load(true)
  }
  function afterRefresh(result: BoardResult): void {
    if (!result.ok || !result.snapshot.teamFolder) return
    boardPass()
    serveRequests()
  }

  /**
   * One step of a pass on its own: an error it throws is logged with its name and the pass goes on with the next
   * step, so a step that fails on every pass never keeps the others (the inbox import, the starts) from running. A
   * stopped worker runs no further step; the pass ends as the step it was in ends.
   */
  async function passStep(name: string, run: () => Promise<void>): Promise<void> {
    if (stopped) return
    try {
      await run()
    } catch (error) {
      orca.log(`Board step ${name} failed: ${errorMessage(error)}`)
    }
  }

  function boardPass(): void {
    if (stopped) return
    if (automatic) {
      again = true
      return
    }
    automatic = (async () => {
      do {
        again = false
        if (retryTried || retryAnswers) {
          retryAnswers = false
          answerTried.clear()
        }
        if (retryTried) {
          retryTried = false
          pickTried.clear()
          reviewTried.clear()
          sendBackTried.clear()
          triageTried.clear()
          triageSendTried.clear()
          mergeCheckTried.clear()
        }
        const folder = await teamFolder()
        if (!folder || stopped) return
        // The checkout's state is read again by the pass's first start that needs it.
        dirtyReads.clear()
        const step = (name: string, run: (folder: string) => Promise<void>) => passStep(name, () => run(folder))
        // notifyBoard seeds the sent log on the first read, before startAnswers gets to the waiting answers.
        const firstRead = !(await sent.seeded(folder))
        await step('notifyBoard', notifyBoard)
        // After notifyBoard: its questions step records what an answer run did, so a wait that run held reads as ended.
        const cleanupReady = new Set<string>()
        await step('announceCleanupHoldChanges', (folder) => announceCleanupHoldChanges(folder, cleanupReady))
        if (cleanupPassGateForTests) await cleanupPassGateForTests('announceCleanupHoldChanges')
        await step('settleQueue', settleQueue)
        await step('sweepChecks', sweepChecks)
        await step('finishMergedCards', finishMergedCards)
        // A card's own next step takes the slot its agent freed before a new card's first start: each start counts
        // for its card from the moment it starts (whileStarting, linkedSinceRead), so the new cards see it.
        passRead = fullItems
        await step('sendBackReviews', sendBackReviews)
        await step('startReviews', startReviews)
        const triageRead = fullItems
        const triageReadRenameVersion = fullItemsRenameVersion
        await step('checkTriages', (folder) => checkTriages(folder, triageRead, triageReadRenameVersion))
        if (cleanupPassGateForTests) await cleanupPassGateForTests('checkTriages')
        // If a rename deferred the comparison, leave the worktree and its cleanup wait for the next pass.
        if (triageReadRenameVersion === renameVersion) await step('finishWaitingCleanups', (folder) => finishWaitingCleanups(folder, cleanupReady))
        // The rename's read may already be visible, but its pass still has to compare the triage's worktree.
        if (triageReadRenameVersion === renameVersion) await step('sendBackTriages', sendBackTriages)
        await step('startTriages', startTriages)
        await step('startAnswers', (folder) => startAnswers(folder, firstRead))
        await step('importInbox', importInbox)
        await step('retryPicks', retryPicks)
        await step('startReady', startReady)
        await step('startQueued', startQueued)
      } while (again && !stopped)
    })()
      .catch((error) => orca.log(`Board work after a refresh failed: ${errorMessage(error)}`))
      .finally(() => {
        automatic = null
        passRead = null
      })
    void detached(automatic)
  }

  async function startInterval(): Promise<void> {
    const configured = Number(await orca.settings.get('refreshSeconds'))
    const seconds = Math.max(MIN_REFRESH_SECONDS, Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_REFRESH_SECONDS)
    if (stopped) return
    if (interval) clearInterval(interval)
    interval = setInterval(() => void retryLoad(), seconds * 1000)
  }

  async function openInOrca(absolutePath: string, known?: WorkspaceEntry): Promise<boolean> {
    const owner = known ?? ownerOf(absolutePath, (await orca.host.call('workspace.list')).workspaces)
    if (!owner) {
      throw codedError('action_failed', `No Orca workspace contains ${absolutePath}`)
    }
    const inside = relative(owner.path, absolutePath).replace(/\\/g, '/')
    try {
      await orca.host.call('editor.open', { workspaceId: owner.id, path: inside })
    } catch (first) {
      // Older hosts may want the absolute path; keep the first error if that fails too.
      try {
        await orca.host.call('editor.open', { workspaceId: owner.id, path: absolutePath })
      } catch {
        throw first
      }
    }
    return true
  }

  /** After a team edit: new agents, prompts and colours, and every decision they touch goes stale. */
  async function afterTeamChange(state: TeamState): Promise<TeamState> {
    teamState = state
    await engine.setContext([...fullItems.values()], state.config.agents, state.prompts.agents)
    await republish()
    void engine.enqueue()
    return state
  }

  async function teamCall(run: (folder: string) => Promise<TeamState>): Promise<TeamState> {
    try {
      const hadFolder = Boolean(await teamFolder())
      const folder = await ensureFolder()
      const state = await afterTeamChange(await run(folder))
      // A new, renamed or removed agent changes sessions/<id>.md and CREATING-TASKS.md.
      await writeTeamFiles(folder, state.config)
      if (!hadFolder) void load(true)
      return withCardCounts(state)
    } catch (error) {
      throw asHostError(error)
    }
  }

  let panelLoad: { source: BoardResult; answer: BoardResult } | null = null
  orca.panels.handle('board.load', async (input) => {
    const source = await (input?.force ? retryLoad() : load(false))
    if (panelLoad?.source !== source) panelLoad = { source, answer: limitBoardLoad(source) }
    return panelLoad.answer
  })

  // The card with each round's agent and commits and its review tasks; the board view never loads these.
  orca.panels.handle('board.item', async (input) => {
    if (!fullItems.size) await load(false)
    const item = fullItems.get(String(input?.key ?? ''))
    if (!item) return { item: null }
    const folder = await teamFolder()
    const runs = folder ? await readRuns(folder) : []
    // A removed task a triage wrote reads as removed in its History entry; a record that does not read leaves it out.
    const removed = folder ? await readRemovedCards(folder).catch(() => []) : []
    const answer = { item: await cardDetail(item, [...fullItems.values()], { repoRoot: folder ? dirname(folder) : null, teamFolder: folder, runs, agents: teamState?.config.agents ?? [], renamed: teamState?.config.renamed, removed }) }
    // The lead's questions on the card, with where each stands: History shows them.
    const asked = folder && isTaskCard(item) ? questionsOf(await questionsStore.read(folder).catch(() => ({ questions: [] })), item.key) : []
    if (asked.length) answer.item.questions = asked
    // What a Done card still holds, for Clean up: open sessions, and on Merged its worktree. Reading it changes nothing.
    if (folder && item.column === 'Done') {
      answer.item.cleanup = await cleanupLeft(cleanupDeps(), cleanupLeftInput(folder, item, runs)).catch((error: unknown) => {
        orca.log(`What "${item.title}" still holds was not read: ${errorMessage(error)}`)
        return null
      })
      // Its Merge section's Cleanup step holds Clean up; a card merged outside the board has no Merge section.
      if (answer.item.cleanup && item.state === 'merged') {
        answer.item.cleanup.inMergeSection = Boolean(await mergeView(folder, item).catch(() => null))
      }
      if ((await cleanupWait.keys(folder)).includes(item.key)) {
        // The same runs Stop acts on, including an answer run whose question still names a renamed agent's old spec.
        const holds = await runsHoldingCleanup(folder, item).catch((error: unknown) => {
          // A read that failed says nothing about the runs: the card stays quiet rather than tell the person they ended.
          orca.log(`The runs "${item.title}" waits for were not read: ${errorMessage(error)}`)
          return null
        })
        if (holds) {
          // With no run left but the wait still recorded, the board has not reached the held-back cleanup yet: it is about
          // to run, so its details say that and offer no Stop.
          answer.item.cleanupWaiting = holds.length
            ? { message: cleanupWaitText(holds, agentNameOf), runs: holds.map((hold) => cleanupRunName(hold, agentNameOf)) }
            : { message: cleanupAboutToRunText, runs: [] }
        }
      }
    }
    try {
      checkDetailSize(answer)
    } catch (error) {
      throw asHostError(error)
    }
    return answer
  })

  /**
   * A full report the card's history keeps for one of its tasks (a round, a review, a consult), read from the team
   * folder: it does not need the agent's folder or the branch. `key` may be the review's or consult's own card.
   */
  orca.panels.handle('task.fullReport', async (input) => {
    try {
      if (!fullItems.size) await load(false)
      const folder = await requireFolder()
      const item = fullItems.get(String(input?.key ?? ''))
      if (!item) throw codedError('invalid_params', 'That card is no longer on the board.')
      const card = linkOf(item) ? cardOwner(item, [...fullItems.values()], teamState?.config.renamed, { evenFailed: true }) : item
      const report = card ? savedReport(await readCardHistory(folder, card.key), String(input?.taskId ?? '')) : null
      if (!report) throw codedError('invalid_params', "The card's history keeps no full report for this task.")
      const { text, ...info } = report
      return { text, info }
    } catch (error) {
      throw asHostError(error)
    }
  })

  function cardReportRefusal(item: BoardItem): string | null {
    return cardReportBlocker(item, item.reviewer ? fullItems.get(item.reviewer.key) : null)
  }

  /**
   * The card's one Full report, built from what the board keeps in the team folder: the card's history, its spec
   * lines and its rounds, review, consult and triage cards. It reads no agent and no branch, so it works after the
   * cleanup. Refusals use the same decision as the board snapshot.
   */
  orca.panels.handle('task.cardReport', async (input) => {
    try {
      if (!fullItems.size) await load(false)
      const folder = await requireFolder()
      const item = fullItems.get(String(input?.key ?? ''))
      if (!item) throw codedError('invalid_params', 'That card is no longer on the board.')
      const all = [...fullItems.values()]
      const refused = cardReportRefusal(item)
      if (refused) throw codedError('action_failed', refused)
      const markdown = buildCardReport({
        item,
        all,
        history: await readCardHistory(folder, item.key),
        runs: await readRuns(folder),
        agents: teamState?.config.agents ?? [],
        renamed: teamState?.config.renamed
      })
      return { markdown, builtAt: new Date().toISOString() }
    } catch (error) {
      throw asHostError(error)
    }
  })

  /** A task card of the board, with the repository its team folder sits in; reviews and loose cards have no diff. */
  async function diffCard(key: unknown): Promise<{ item: BoardItem; repoRoot: string; folder: string }> {
    if (!fullItems.size) await load(false)
    const item = fullItems.get(String(key ?? ''))
    if (!item) throw codedError('invalid_params', `The card ${String(key)} is no longer on the board.`)
    if (!isTaskCard(item)) throw codedError('invalid_params', `"${item.title}" is not a task with a branch of its own.`)
    const folder = await requireFolder()
    return { item, repoRoot: dirname(folder), folder }
  }

  /** The card's range: its branch, else the merge its Merged verdict or its saved history names. */
  async function cardRange(item: BoardItem, repoRoot: string, folder: string): Promise<DiffRange | string> {
    const merge = recordedMerge(item.review?.lines ?? []) ?? (await readCardHistory(folder, item.key))?.merge ?? null
    return diffRange(repoRoot, { branch: item.branch, merge }, runGit)
  }

  /**
   * The range the open view was drawn from. Lines and Load diff read only that range: when a later round moved the
   * branch, the view's line numbers no longer match its tip, so the person reopens View changes instead.
   */
  async function requireRange(input: { key?: unknown; base?: unknown; head?: unknown } | undefined): Promise<{ item: BoardItem; repoRoot: string; range: DiffRange }> {
    const { item, repoRoot, folder } = await diffCard(input?.key)
    const range = await cardRange(item, repoRoot, folder)
    if (typeof range === 'string') throw codedError('action_failed', range)
    if (!sameRange(range, input)) throw codedError('action_failed', `The change of "${item.title}" moved since View changes opened. Reopen View changes.`)
    return { item, repoRoot, range }
  }

  /** The task's worktree, while Orca still has it; null when it is gone or Orca could not be asked. */
  async function existingWorktree(item: BoardItem, repoRoot: string): Promise<string | null> {
    const rows = await worktreeRows(cleanupDeps().orca).catch(() => [])
    return findTaskWorktree(rows, repoRoot, item.branch)?.path ?? null
  }

  orca.panels.handle('task.diff', async (input) => {
    const { item, repoRoot, folder } = await diffCard(input?.key)
    try {
      const range = await cardRange(item, repoRoot, folder)
      if (typeof range === 'string') return { diff: null, reason: range }
      const [worktree, diff] = await Promise.all([existingWorktree(item, repoRoot), readDiff(runGit, repoRoot, range)])
      return { diff: { ...diff, canOpen: Boolean(worktree) }, reason: null }
    } catch (error) {
      throw codedError('action_failed', `git could not read the change of "${item.title}": ${errorMessage(error)}`)
    }
  })

  orca.panels.handle('task.diffFile', async (input) => {
    const { repoRoot, range } = await requireRange(input)
    const path = safeTreePath(String(input?.path ?? ''))
    const oldPath = input?.oldPath ? safeTreePath(String(input.oldPath)) : null
    if (!path) throw codedError('invalid_params', 'path must be a file of the repository.')
    try {
      return { file: await readDiffFile(runGit, repoRoot, range, path, oldPath) }
    } catch (error) {
      throw asHostError(error)
    }
  })

  orca.panels.handle('task.diffLines', async (input) => {
    const { repoRoot, range } = await requireRange(input)
    const start = Number(input?.start)
    const end = Number(input?.end)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) throw codedError('invalid_params', 'start and end must be line numbers, start first.')
    try {
      return await readLines(runGit, repoRoot, range.head, String(input?.path ?? ''), start, end)
    } catch (error) {
      throw asHostError(error)
    }
  })

  orca.panels.handle('task.openChanged', async (input) => {
    const { item, repoRoot } = await diffCard(input?.key)
    const path = safeTreePath(String(input?.path ?? ''))
    // On Windows a `\` separates folders, so a tree path holding one would name another file on disk.
    if (!path || path.includes('\\')) throw codedError('invalid_params', 'path must be a file of the repository.')
    const worktree = await existingWorktree(item, repoRoot)
    if (!worktree) throw codedError('action_failed', `The worktree of "${item.title}" is gone, so its files cannot be opened.`)
    const file = insideFolder(worktree, path)
    if (!file) throw codedError('invalid_params', 'path must be a file of the repository.')
    if (!existsSync(file)) throw codedError('action_failed', `${path} is not in the task's worktree.`)
    return { opened: await openInOrca(file) }
  })

  orca.panels.handle('board.openSpec', async (input) => {
    const specFile = typeof input?.specFile === 'string' ? input.specFile : ''
    if (!SPEC_FILE.test(specFile)) {
      throw codedError('invalid_params', 'specFile must look like tasks/<name>.md')
    }
    return { opened: await openInOrca(join(await requireFolder(), specFile)) }
  })

  orca.panels.handle('board.setup', async () => {
    const folder = await teamFolder()
    const warning = pluginFolderWarning(folder, pluginRoot)
    try {
      const { all, focused } = await workspaces()
      return { teamFolder: folder, suggestions: folderSuggestions(all, focused), pluginFolderWarning: warning }
    } catch (error) {
      orca.log(`Change folder could not list workspaces: ${errorMessage(error)}`)
      return { teamFolder: folder, suggestions: [], pluginFolderWarning: warning }
    }
  })

  orca.panels.handle('board.setTeamFolder', async (input) => {
    let folder: string
    try {
      folder = checkTeamFolder(String(input?.path ?? ''))
      await mkdir(folder, { recursive: true })
    } catch (error) {
      throw asHostError(error)
    }
    await orca.settings.set('teamFolder', folder)
    // A forced load starts after this call, so it reads the new folder, not one already running on the old.
    await load(true)
    return { teamFolder: folder }
  })

  orca.panels.handle('team.load', async () => {
    try {
      const folder = await teamFolder()
      return folder ? withCardCounts(await readTeamState(folder)) : NO_TEAM
    } catch (error) {
      throw asHostError(error)
    }
  })
  // A rename rewrites the specs that name the agent and, when the ID follows the name, renames its specs, so it
  // waits until none of its tasks is running. A new name that keeps the ID ("Dewi Lestari" → "Dewi-Lestari") counts.
  orca.panels.handle('team.saveAgent', async (input) => {
    let leadSaved = false
    const saved = await teamCall(async (folder) => {
      const create = Boolean(input.create)
      const before = String(input.agent?.id ?? '')
      const config = await readConfig(folder)
      const after = agentIdAfterSave(config, input.agent, create)
      const previous = config.agents.find((agent) => agent.id === before)
      const renames = !create && (after !== before || (previous !== undefined && previous.name !== normalizeAgent(input.agent ?? {}).name))
      if (renames) {
        // The guard and the specs a rename may rewrite (Assignee and Reviewer lines, the ones not in Orca yet) read
        // the board, so it must have been read; without it the rename cannot tell what is running.
        const board = await load(false)
        if (!board.ok) throw codedError('invalid_params', `The board could not be read (${board.error}). Rename ${input.agent?.name ?? before} once it loads, since the rename rewrites their spec files.`)
        const busy = [...fullItems.values()].filter((item) => item.persona === before && (item.column === 'In Progress' || item.state === 'queued-deps' || item.state === 'queued-ready'))
        if (busy.length) throw codedError('invalid_params', `${input.agent?.name ?? before} has ${busy.length} task(s) running or queued in Orca. Rename after they report, since the rename rewrites their spec files.`)
        // A start, assign or review in progress (not on the board yet) works on a spec by its current name. Any card
        // job may involve this agent: an unassigned card the picker gives them, a review that launches them.
        if (cards.busyWhere(() => true)) throw codedError('invalid_params', `The board is starting or changing a task. Rename ${input.agent?.name ?? before} once it is done, since the rename rewrites their spec files.`)
      }
      const saving = saveAgent(folder, input.agent, String(input.prompt ?? ''), create, create ? new Set() : notStartedSpecs(), (message) => orca.log(message), {
        agent: (from, to) => startQueue.renameAgent(folder, from, to),
        spec: async (from, to) => {
          const oldKey = `spec:${from}`
          const newKey = `spec:${to}`
          // The card's questions move before the board's next read, so History keeps them and an answer the lead has
          // not acted on yet still runs. A question that cannot be moved is logged and the rename goes on; when the new
          // key already holds questions the old ones stay, and the log names the card.
          try {
            const { kept } = await questionsStore.change(folder, (state) => moveCardQuestions(state, oldKey, newKey, `tasks/${to}.md`))
            if (kept) orca.log(`Rename ${from} → ${to}: "${kept}" already has questions under tasks/${to}.md, so those of tasks/${from}.md stay.`)
          } catch (error) {
            orca.log(`Rename ${from} → ${to}: the questions of tasks/${from}.md could not be moved (${errorMessage(error)}).`)
          }
          const moved = await Promise.allSettled([
            startQueue.rename(folder, oldKey, newKey),
            readySince.rename(folder, oldKey, newKey),
            checkoutWait.rename(folder, oldKey, newKey),
            pickWait.rename(folder, oldKey, newKey),
            reviewWait.rename(folder, oldKey, newKey),
            cleanupWait.rename(folder, oldKey, newKey),
            mergeViews.rename(folder, oldKey, newKey)
          ])
          const failure = moved.find((result) => result.status === 'rejected')
          if (failure) throw failure.reason
        }
      })
      // Set with no await after the busy check: a card job that starts while the rename moves the files waits for it.
      // It never rejects: the rename's error is this request's, and a waiting job just goes on.
      if (renames) {
        // A later rename may have replaced this one's promise; only this one's is cleared.
        renameVersion++
        activeRenames++
        const done: Promise<unknown> = saving.then(() => undefined, () => undefined).finally(() => {
          if (renaming === done) renaming = null
        })
        renaming = done
      }
      let state: TeamState
      try {
        state = await saving
      } finally {
        if (renames) activeRenames--
      }
      leadSaved = (!create && configuredLead(config)?.id === before) || configuredLead(state.config)?.id === after
      if (renames) {
        // The cards under their new names, so the team check and the counts Settings shows read them.
        await load(true)
      }
      return state
    })
    if (leadSaved) afterLeadSave()
    return saved
  })
  orca.panels.handle('team.deleteAgent', (input) => teamCall((folder) => deleteAgent(folder, String(input.id))))
  orca.panels.handle('team.saveTeam', (input) => teamCall((folder) => saveTeam(folder, input.team, String(input.prompt ?? ''), Boolean(input.create))))
  orca.panels.handle('team.deleteTeam', (input) => teamCall((folder) => deleteTeam(folder, String(input.id))))
  // teamCall rewrites CREATING-TASKS.md and the session briefs, which say who picks the agents.
  orca.panels.handle('team.saveBoard', async (input) => {
    const before = teamState?.config.board.maxWorkers
    let previousLead: string | null = null
    const state = await teamCall(async (folder) => {
      previousLead = (await readConfig(folder)).board.lead
      return saveBoard(folder, input.board ?? {})
    })
    if (state.config.board.lead !== previousLead) afterLeadSave()
    // A new worker limit applies from the next pass, which runs now: a higher one starts queued cards at once.
    if (state.config.board.maxWorkers !== before) void load(true)
    return state
  })
  orca.panels.handle('team.export', async () => {
    try {
      return await exportTeam(await requireFolder())
    } catch (error) {
      throw asHostError(error)
    }
  })
  orca.panels.handle('team.import', async (input) => {
    try {
      const folder = await ensureFolder()
      const result = await importTeam(folder, input?.data)
      await afterTeamChange(result.state)
      await writeTeamFiles(folder, result.state.config)
      void load(true)
      return { ...result, state: withCardCounts(result.state) }
    } catch (error) {
      throw asHostError(error)
    }
  })

  orca.panels.handle('jev.status', () => engine.status())
  orca.panels.handle('jev.setToken', async (input) => {
    const token = String(input?.token ?? '').trim()
    if (!token || /\s/.test(token)) throw codedError('invalid_params', 'Paste the TypeSafe API key without spaces.')
    await orca.secrets.set(TOKEN_SECRET, token)
    void engine.enqueue()
    return engine.status()
  })
  orca.panels.handle('jev.clearToken', async () => {
    await orca.secrets.delete(TOKEN_SECRET)
    return engine.status()
  })
  orca.panels.handle('jev.test', () => engine.test())
  orca.panels.handle('jev.assess', async (input) => {
    if (!fullItems.size) await load(false)
    const { decision, error } = await engine.assess(String(input?.key ?? ''))
    return { decision, error }
  })
  orca.panels.handle('jev.assessAll', async (input) => {
    await engine.enqueue(Boolean(input?.all), false)
    return engine.status()
  })

  let detected: { at: number; agents: DetectedAgent[]; catalogError: string | null; fallbackReason: string | null } | null = null
  orca.panels.handle('agents.detect', async (input) => {
    try {
      if (!detected || input?.refresh || Date.now() - detected.at > DETECT_CACHE_MS) {
        detected = { at: Date.now(), ...(await detectAgents(childEnv(process.env))) }
        if (detected.catalogError) orca.log(`Orca's model list not read: ${detected.catalogError}`)
        if (detected.fallbackReason) orca.log(`Agents read from Orca's files: ${detected.fallbackReason}`)
      }
      return { agents: detected.agents, error: null, catalogError: detected.catalogError, fallbackReason: detected.fallbackReason, detectedAt: detected.at }
    } catch (error) {
      return { agents: [], error: errorMessage(error), catalogError: null, fallbackReason: null, detectedAt: null }
    }
  })

  let botList: { at: number; bots: Bot[]; unreachable: string[] } | null = null
  orca.panels.handle('bots.detect', async (input) => {
    try {
      if (!botList || input?.refresh || Date.now() - botList.at > DETECT_CACHE_MS) {
        botList = { at: Date.now(), ...(await listBots(childEnv(process.env))) }
      }
      return { bots: botList.bots, unreachable: botList.unreachable, error: null }
    } catch (error) {
      return { bots: [], unreachable: [], error: errorMessage(error) }
    }
  })

  orca.panels.handle('task.branches', async () => {
    const folder = await teamFolder()
    if (!folder) return { current: null, branches: [] }
    try {
      return await repoBranches(childEnv(process.env), dirname(folder))
    } catch (error) {
      orca.log(`Branches not listed: ${errorMessage(error)}`)
      return { current: null, branches: [] }
    }
  })

  orca.panels.handle('task.template', async () => {
    const folder = await teamFolder()
    return { brief: folder ? await briefTemplate(folder) : '' }
  })

  /** The board's own terminal and Run (state/orchestra-board.json), one setup at a time. */
  let homeChain: Promise<unknown> = Promise.resolve()
  function boardHome(folder: string): Promise<BoardHome> {
    const next = homeChain.catch(() => undefined).then(() => ensureBoardHome(childEnv(process.env), { teamFolder: folder, repoRoot: dirname(folder) }))
    homeChain = next
    // A start that moved the board's Run to another terminal (or made the Run): the watch follows it.
    void next.then((home) => watcher.homeChanged(home), () => undefined)
    return next
  }

  /**
   * The board's Run for the watch: the saved terminal and Run; after a failed check, the board finds (or opens) its
   * terminal again, since Orca gives the tab a new handle when it restarts. Null while the board has no Run.
   */
  async function watchHome(recover: boolean): Promise<BoardHome | null> {
    const folder = await teamFolder()
    if (!folder) return null
    const saved = await readBoardHome(folder)
    if (!saved.runId) return null
    if (!recover && saved.terminal) return { terminal: saved.terminal, runId: saved.runId }
    return boardHome(folder)
  }

  /** Where the watcher keeps a check it killed (run-watch.ts, KilledCheck). */
  const KILLED_CHECK_KEY = 'watchKilledCheck'

  /**
   * Reads the board's Run as mail arrives (run-watch.ts), from activate to deactivate: a report moves its card and
   * runs its next step at once, a question gets its reply and a notice, an escalation a notice and a mark.
   */
  const watcher = new RunWatcher({
    home: (recover) => detached(watchHome(recover)),
    onMessages: (messages, home) => void detached(handleMail(messages, home)),
    log: (message) => orca.log(message),
    status: (status) => orca.panels.post('watch.changed', status),
    env: () => childEnv(process.env),
    terminalClosed: (terminal) => terminalClosed((args, timeoutMs) => runOrca(args, childEnv(process.env), timeoutMs), terminal),
    // In the plugin's storage, so a check killed by deactivate is replayed by the next activation.
    killed: {
      load: async () => readKilledCheck(await orca.storage.get(KILLED_CHECK_KEY)),
      save: (check) => void orca.storage.set(KILLED_CHECK_KEY, check as never).catch((error: unknown) => orca.log(`The board's killed check was not kept: ${errorMessage(error)}`))
    }
  })

  /** A refresh that reads the board after now: one already running may have read it before the news. */
  async function freshLoad(): Promise<BoardResult> {
    return load(true)
  }

  /** The board's sign of life after each read and every minute. */
  async function writeAlive(folder: string): Promise<void> {
    await events.alive(folder).catch((error) => orca.log(`state/alive was not written: ${errorMessage(error)}`))
    if (!aliveTick && !stopped) {
      aliveTick = setInterval(() => {
        void detached(teamFolder()
          .then((current) => (current && !stopped ? events.alive(current) : undefined))
          .catch(() => undefined))
      }, ALIVE_MS)
    }
  }

  /** The card a task belongs to: the card itself, for a review task the card it reviews, for a consult the card that asked, for a triage or an answer run the card it triages or answers. */
  function cardOf(item: BoardItem, items = fullItems, renamed = teamState?.config.renamed): BoardItem {
    if (item.consults || item.triages || item.answers) return cardOwner(item, [...items.values()], renamed) ?? item
    if (!item.reviews) return item
    return [...items.values()].find((entry) => entry.reviewer?.key === item.key) ?? item
  }

  /** The item whose current or earlier task is `taskId`, its worker's name, and the latest recorded run for that task. */
  async function taskWorker(folder: string, taskId: string | undefined): Promise<{ item: BoardItem | null; name: string; run: RecordedRun | undefined }> {
    const item = taskId ? ([...fullItems.values()].find((entry) => entry.taskId === taskId || entry.olderTaskIds.includes(taskId)) ?? null) : null
    const run = taskId ? (await readRuns(folder)).filter((entry) => entry.taskId === taskId).pop() : undefined
    const id = run?.agent ?? (item && item.persona !== '-' ? item.persona : undefined)
    const agents = teamState?.config.agents ?? []
    return { item, name: id ? (findAgent(id, agents, teamState?.config.renamed)?.name ?? id) : 'A worker', run }
  }

  const clip = (text: string, max = 400) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

  async function handleMail(messages: InboxMessage[], home: BoardHome): Promise<void> {
    const folder = await teamFolder()
    if (!folder || stopped) return
    // Mail read at activation can arrive before the first board read, which names the cards and their agents.
    if (!cache?.ok) await load(false)
    // Mail of a removed card's task (one sent while Remove card stopped it) is not news: the card is gone.
    const removed = await removedTaskIds(folder).catch(() => new Set<string>())
    const isRemoved = (taskId: string | undefined) => taskId && (removed.has(taskId) || removing.taskIds.has(taskId))
    const reports: InboxMessage[] = []
    const kept = new Set<string>()
    // An agent rename can move the report's history file before the last board read knows the new card key.
    while (renaming) await renaming
    if (fullItemsRenameVersion !== renameVersion) await load(true)
    // Keep the batch's reports before any message's card job can read the board. A triage's first notice and log
    // line count its saved items. Retry reports the last board read could not place after the final refresh.
    for (const message of messages) {
      if (stopped) break
      if (message.type !== 'worker_done') continue
      const { taskId } = messagePayload(message)
      if (isRemoved(taskId)) continue
      const saved = await keepFullReport(folder, message).catch((error: unknown) => {
        orca.log(`A full report (${message.id}) was not kept: ${errorMessage(error)}`)
        return false
      })
      if (saved) kept.add(String(taskId ?? ''))
    }
    for (const message of messages) {
      const taskId = messagePayload(message).taskId
      if (isRemoved(taskId)) {
        orca.log(`A ${message.type} message of a removed card's Orca task ${taskId} (${message.id}) was left alone.`)
        continue
      }
      try {
        if (message.type === 'worker_done') {
          reports.push(message)
          await answerConsult(folder, home, message)
          await onReport(folder, message)
        } else if (message.from && message.from.startsWith('bot:')) {
          // A bot's reply to a handoff: no Orca task, so the card's state comes from the verdict it reports.
          await onBotReply(folder, message)
        } else if (message.type === 'question') {
          await onQuestion(folder, home, message)
        } else if (message.type === 'escalation') {
          await onEscalation(folder, message)
        }
      } catch (error) {
        orca.log(`A ${message.type} message on the board's Run (${message.id}) was not handled: ${errorMessage(error)}`)
      }
    }
    if (!reports.length || stopped) return
    // The report moved the card: read the board now, and the pass after it starts the review or the next card.
    await freshLoad()
    for (const message of reports) {
      if (stopped) return
      if (kept.has(String(messagePayload(message).taskId ?? ''))) continue
      await keepFullReport(folder, message).catch((error: unknown) => orca.log(`A full report (${message.id}) was not kept: ${errorMessage(error)}`))
    }
  }

  /**
   * A report that names a report file (`reportPath`, in the agent's own folder, which gets cleaned): the board copies
   * its text into the history of the card the task belongs to (a round of the work, a review, a consult or a triage of
   * a round), so Full report still reads after the folder and the branch are gone. It only reads the agent's file. The
   * report's task is found in what the board read last (the message, else Orca's task result, names the file); the
   * caller keeps one it cannot place yet after the read. This is the fast path; the pass after each load saves a report
   * this one missed (saveMissedReports).
   */
  async function keepFullReport(folder: string, message: InboxMessage): Promise<boolean> {
    const { taskId, reportPath } = messagePayload(message)
    if (!taskId) return false
    const target = reportTarget(taskId, [...fullItems.values()], reportPath)
    if (!target) return false
    const saved = await saveFullReport(folder, target.card.key, target.task, target.path, await runWorktree(folder, taskId))
    // The saved text may have changed: the next read keeps it for the triage again.
    reportSaveVersion += 1
    triageSavedText.delete(taskId)
    if (saved.relative) orca.log(`The report path of "${target.title}" was not absolute, and its task has no worktree to read it in: ${target.path}`)
    else if (saved.missing) orca.log(`The report file of "${target.title}" was gone when the agent reported: ${saved.path}`)
    return true
  }

  /**
   * The report file a card's task named: `reportPath` as the message gave it, else the round's report, else the card's
   * own report when the task is the card's latest. Null when the task named none. The save and the brief both read the
   * name here, so the file the board keeps and the file the brief names cannot differ.
   */
  function namedReportPath(card: BoardItem, taskId: string, reportPath?: string | null): string | null {
    const round = card.rounds?.find((entry) => entry.taskId === taskId)
    return reportPath ?? round?.report?.reportPath ?? (card.taskId === taskId ? card.report?.reportPath : null) ?? null
  }

  /**
   * The card whose history keeps task `taskId`'s report, the task's entry there, and the report file it named; null
   * when the task names none or has no card.
   */
  function reportTarget(taskId: string, all: BoardItem[], reportPath?: string | null): { card: BoardItem; task: HistoryTask; path: string; title: string } | null {
    const item = all.find((entry) => entry.taskId === taskId || entry.olderTaskIds.includes(taskId))
    // The lead's run on an answer is kept in the question's record and History, not as a task of the Full report.
    if (!item || item.answers) return null
    const path = namedReportPath(item, taskId, reportPath)
    if (!path) return null
    const round = item.rounds?.find((entry) => entry.taskId === taskId)
    const card = linkOf(item) ? cardOwner(item, all, teamState?.config.renamed, { evenFailed: true }) : item.specFile ? item : null
    if (!card) return null
    const task: HistoryTask = item.reviews
      ? { kind: 'review', key: item.key, round: item.reviewRound ?? 1, taskId }
      : item.consults
        ? { kind: 'consult', key: item.key, round: item.consultRound ?? 1, taskId }
        : item.triages
          ? { kind: 'triage', key: item.key, round: item.triageRound ?? 1, taskId }
          : { kind: 'work', round: round?.round ?? roundOf(item), taskId }
    return { card, task, path, title: item.title }
  }

  /**
   * The folder task `taskId` ran in, from the board's run record (a `path:` or `branch:` selector, see
   * worktreeSelector), where a relative report path is read; null when the run or its worktree is not known.
   */
  async function runWorktree(folder: string, taskId: string): Promise<string | null> {
    return selectorPath((await readRuns(folder)).filter((run) => run.taskId === taskId).pop()?.worktree)
  }

  /**
   * The worker's full report file of a card's task, for a review or triage brief (fullReportLine): what the card's
   * history saved for it, else the path the report itself named, resolved as the board resolved it when it saved one (a
   * relative path in the task's worktree), so a report the board could not save still tells the agent where to read.
   * Null when the report named no file.
   */
  async function fullReportFor(folder: string, card: BoardItem, taskId: string | null): Promise<FullReportRef | null> {
    if (!taskId) return null
    const saved = savedReport(await readCardHistory(folder, card.key), taskId)
    if (saved) {
      // A path relative with no worktree was never read, so the board kept no copy of the file either way.
      if (saved.relative) return { path: saved.path, relative: true, copy: 'none' }
      return { path: saved.path, relative: false, copy: saved.missing ? 'gone' : 'kept' }
    }
    const named = namedReportPath(card, taskId)
    if (!named) return null
    const file = reportFilePath(named, await runWorktree(folder, taskId))
    return file ? { path: file, relative: false, copy: 'none' } : { path: named, relative: true, copy: 'none' }
  }

  /** Task ids whose report the pass after a load saved or found in the card's history. */
  const reportsChecked = new Set<string>()
  const reportFailuresLogged = new Set<string>()

  /**
   * After each load: a report the mail handler did not save (the board read failed, the history write failed, or Orca
   * restarted in between) is saved now, for every round, review and consult whose result names a report file and
   * whose entry in the card's history has none, while the file is still there. A file already gone is left to the
   * mail handler's note: this pass never says a report was gone. A read overlapped by a rename leaves reports
   * for the next pass, with the right history path.
   */
  async function saveMissedReports(folder: string, all: BoardItem[], readRenameVersion: number | null): Promise<void> {
    if (readRenameVersion !== renameVersion) return
    const histories = new Map<string, CardHistory | null>()
    for (const item of all) {
      const taskIds = [...new Set([...(item.rounds ?? []).map((round) => round.taskId), ...(item.taskId ? [item.taskId] : [])])]
      for (const taskId of taskIds) {
        if (stopped) return
        if (reportsChecked.has(taskId)) continue
        const target = reportTarget(taskId, all)
        if (!target) continue
        if (!histories.has(target.card.key)) histories.set(target.card.key, await readCardHistory(folder, target.card.key))
        if (readRenameVersion !== renameVersion) return
        if (historyEntry(histories.get(target.card.key) ?? null, taskId)?.report) {
          reportsChecked.add(taskId)
          continue
        }
        try {
          const worktree = await runWorktree(folder, taskId)
          const file = reportFilePath(target.path, worktree)
          if (!file || !existsSync(file)) continue
          if (readRenameVersion !== renameVersion) return
          await saveFullReport(folder, target.card.key, target.task, target.path, worktree)
          reportSaveVersion += 1
          triageSavedText.delete(taskId)
          if (readRenameVersion !== renameVersion) return
          reportsChecked.add(taskId)
        } catch (error) {
          if (reportFailuresLogged.has(taskId)) continue
          reportFailuresLogged.add(taskId)
          orca.log(`The full report of "${target.title}" (${taskId}) was not kept: ${errorMessage(error)}`)
        }
      }
    }
  }

  /**
   * Hands each finished triage the lines of its saved full report when Orca's report lists no items in the board's
   * format, so the notice, the event log, the questions and the send-back read its items by one rule. The text is kept
   * by task id (triageSavedText) and every rebuild of fullItems carries it (refresh). A failed read or one overlapped
   * by an agent rename leaves the task for a later pass. The card's history is shared within the pass until a report
   * save makes it stale.
   */
  async function handOverTriageReports(folder: string, read: Map<string, BoardItem>, renamed: TeamConfig['renamed'], readRenameVersion: number | null): Promise<void> {
    const histories = new Map<string, { version: number; history: CardHistory | null }>()
    // A save can invalidate the cache while this pass reads another card. Keep the texts this pass already saw.
    const texts = new Map<string, string>()
    for (const item of read.values()) {
      if (!item.triages || item.status !== 'completed' || !item.taskId) continue
      const cached = triageSavedText.get(item.taskId)
      if (cached !== undefined) {
        if (cached !== null) texts.set(item.taskId, cached)
        continue
      }
      // Orca's report wins whatever the saved one holds: only a triage it lists no items for needs the saved text.
      if (triageReportItems({ report: item.report, rounds: item.rounds }).items.length) {
        triageSavedText.set(item.taskId, null)
        continue
      }
      const card = cardOf(item, read, renamed)
      const file = historyFile(folder, card.key)
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (readRenameVersion !== renameVersion) break
        const version = reportSaveVersion
        let snapshot = histories.get(card.key)
        if (snapshot?.version !== version) {
          let history: CardHistory | null
          try {
            history = file ? await readHistoryForWrite(file, card.key) : null
          } catch (error) {
            if (!triageReadFailuresLogged.has(item.taskId)) {
              triageReadFailuresLogged.add(item.taskId)
              orca.log(`The saved report of "${item.title}" (${item.taskId}) was not read: ${errorMessage(error)}`)
            }
            break
          }
          // The next pass has a fresh card key. A retry here would still use the one this board read saw.
          if (readRenameVersion !== renameVersion) break
          // A mail handler can save while this read waits. Retry before telling readers what the triage found.
          if (version !== reportSaveVersion) continue
          snapshot = { version, history }
          histories.set(card.key, snapshot)
        }
        const report = savedReport(snapshot.history, item.taskId)?.text
        const text = report == null ? null : triageReportLines(report)
        triageSavedText.set(item.taskId, text)
        if (text !== null) texts.set(item.taskId, text)
        break
      }
    }
    withTriageSavedTexts(read, texts)
    if (read !== fullItems) withTriageSavedTexts()
  }

  /** Apply each triage's saved report text, wherever the board handed one over. */
  function withTriageSavedTexts(read = fullItems, texts: ReadonlyMap<string, string | null> = triageSavedText): void {
    for (const [key, item] of read) {
      if (!item.triages || !item.taskId) continue
      const text = texts.get(item.taskId)
      if (text == null || item.savedReportText === text) continue
      if (triageReportItems({ report: item.report, rounds: item.rounds }).items.length) continue
      read.set(key, { ...item, savedReportText: text })
    }
  }

  /**
   * A bot's reply to the board's handoff: no Orca task, so the verdict it reports (its first line's or subject's
   * Approved/Merged/Closed/Changes requested/Interim/Rework) is recorded under the card's `## Review`, which moves
   * the card (board-read.ts). The card is the bot's card the reply is about among those that wait for its reply (In
   * Progress, or Under Review after an Interim reply, botReplyCard): its only one, else the one whose title the reply
   * names. A reply the board cannot place is logged and left, never guessed.
   */
  async function onBotReply(folder: string, message: InboxMessage): Promise<void> {
    const from = message.from ?? ''
    if (!from.startsWith('bot:')) return
    const verdict = botReplyVerdict(message.subject, message.body)
    if (!verdict) {
      orca.log(`A reply from ${from} on the board's Run named no verdict, so no card changed.`)
      return
    }
    const { card, candidates } = botReplyCard(fullItems.values(), from, message.subject, message.body)
    if (!card) {
      orca.log(
        candidates.length
          ? `A reply from ${from} on the board's Run could be about several of its cards that wait for its reply (${candidates.map((item) => `"${item.title}"`).join(', ')}) and names no one of them by title, so it changed nothing.`
          : `A reply from ${from} on the board's Run found none of its cards In Progress or Interim, so it changed nothing.`
      )
      return
    }
    const botName = from.slice(4)
    await onCard(card.key, 'report', card, async () => {
      await appendReview(folder, card.key, verdict, (message.subject ?? '').trim(), new Date(), botName)
    })
  }

  /** A report ends the task's escalation, under the card's lock; the caller then reads the board. */
  async function onReport(folder: string, message: InboxMessage): Promise<void> {
    const { taskId } = messagePayload(message)
    if (!taskId) return
    // A conflict resolver's report goes to its card's Merge section; the card itself does not move.
    if (await onResolverReport(folder, taskId, message)) return
    const { item } = await taskWorker(folder, taskId)
    const card = item ? cardOf(item) : null
    if (!card) return
    await onCard(card.key, 'report', card, async () => {
      await attention.delete(folder, taskId, 'escalation')
      await attention.delete(folder, taskId, 'paused')
    })
  }

  /**
   * A consultant's report is the answer to the question that asked for it: the board replies to that question with
   * the whole report, which wakes the asking worker in its own session. An answer too long for one reply is kept whole
   * in state/consult-answers/, and the reply ends with that file's path. When the reply fails, the answer is kept
   * there and a short reply that names the file is tried once, so the waiting worker wakes. Any other report changes
   * nothing here.
   */
  async function answerConsult(folder: string, home: BoardHome, message: InboxMessage): Promise<void> {
    const { taskId, outcome } = messagePayload(message)
    if (!taskId) return
    const run = (await readRuns(folder)).filter((entry) => entry.taskId === taskId && entry.kind === 'consult' && entry.question).pop()
    if (!run?.question) return
    const question = run.question
    const consultant = findAgent(run.agent, teamState?.config.agents ?? [], teamState?.config.renamed)?.name ?? run.agent
    const body = (message.body ?? '').trim()
    const report = { subject: message.subject, body: message.body, outcome }
    const env = childEnv(process.env)
    let fullPath: string | null = null
    const keep = async (): Promise<string | null> => {
      const file = consultAnswerFile(folder, run.key)
      try {
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, `# ${(message.subject ?? '').trim() || 'Consult answer'}\n\n${body}\n`, 'utf8')
        return file
      } catch (error) {
        orca.log(`${consultant}'s whole answer was not kept: ${errorMessage(error)}`)
        return null
      }
    }
    if (body.length > CONSULT_ANSWER_LIMIT) fullPath = await keep()
    try {
      await replyToQuestion(env, home, question, consultAnswer(consultant, report, fullPath))
    } catch (error) {
      orca.log(`${consultant}'s answer did not reach the worker who asked (${errorMessage(error)}); trying a short reply.`)
      try {
        fullPath ??= await keep()
        const pointer = fullPath ? `The whole answer is in \`${fullPath}\`: read it.` : 'The board could not pass on the answer: decide from the spec.'
        await replyToQuestion(env, home, question, consultAnswer(consultant, { ...report, body: pointer }))
      } catch (retry) {
        notice(`${consultant} answered a consult, but the answer did not reach the worker who asked: ${errorMessage(retry)}`, 'warning')
      }
    }
    // The verdict and the disagreement notice are extras: their failure must not keep onReport from settling the report.
    try {
      const verdict = reviewVerdict(message.subject)
      await setRunVerdict(folder, taskId, verdict)
      if (verdict === 'request-changes') await tellDisagreement(folder, run)
    } catch (error) {
      orca.log(`The verdict of ${consultant}'s consult was not recorded: ${errorMessage(error)}`)
    }
  }

  /**
   * After a "request changes" answer: when it makes CONSULT_DISAGREEMENT of them in a row on one decision (the chain
   * of consults linked by `revised:`, see consultChains), the person hears, once, that the worker and the chain's
   * consultants disagree, and may step in. It stops nothing. Read from disk (the consult specs and the verdicts on the
   * run records), not the board, which may not have read the latest answers.
   */
  async function tellDisagreement(folder: string, run: RecordedRun): Promise<void> {
    const text = await readFile(specPathOf(folder, run.key).file, 'utf8').catch(() => '')
    const config = await readConfig(folder)
    const specFile = CONSULTS_LINE.exec(aboveReview(text))?.[1]
    const linked = specFile ? reviewLink(folder, config.renamed)(specFile) : null
    if (!linked) return
    const links = consultLinks(await readRuns(folder), await consultSpecsOf(folder, config, linked))
    const found = consultDisagreement(links, run.key)
    if (!found) return
    const { name } = await taskWorker(folder, run.asker)
    const names = found.consultants.map((id) => findAgent(id, config.agents, config.renamed)?.name ?? id)
    const decision = clip(found.decision || 'a decision of their task', 200)
    notice(`${name} and ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]} disagree on: ${decision}`, 'warning')
  }

  /**
   * Who answers a worker's consult (pickConsultant): Jev is asked which candidate fits the question, when it has a
   * token; without a clear pick, the worker's suggestion, the card's reviewer, then the best fit. Null: nobody fits.
   */
  async function consultantFor(folder: string, config: TeamConfig, item: BoardItem, asker: string, consult: { suggestion: string | null; question: string }): Promise<ConsultPick | null> {
    const candidates = consultTeammates(folder, config.agents, asker, 'brokered')
    if (!candidates.length) return null
    const decision = engine.current()[item.key]
    const reviewer = cardReviewer(item, config.agents, decision, config.renamed)
    const agent = (id: string | null) => config.agents.find((entry) => entry.id === id) ?? null
    const brief = (fullItems.get(item.key) ?? item).brief
    const { pick: jev } = await engine.pickConsultant(
      { question: consult.question, task: { title: item.title, brief }, asker: agent(asker), reviewer: agent(reviewer), candidates },
      AbortSignal.timeout(JEV_PICK_TIMEOUT_MS)
    )
    const suggestion = resolveAgentRef(consult.suggestion, config.agents, config.renamed)?.id ?? null
    return pickConsultant({ candidates: candidates.map((entry) => entry.id), jev, suggestion, reviewer, decision })
  }

  /** The asking task's code for a consult spec, read where the consultant starts (`selector`); the reason when git cannot. */
  async function consultCode(folder: string, card: BoardItem, selector: string): Promise<ConsultContext['code']> {
    const repoRoot = dirname(folder)
    try {
      if (selector.startsWith('path:')) return await readConsultCode(runGit, selector.slice('path:'.length), null)
      const rows = await worktreeRows(cleanupDeps().orca)
      const path = findTaskWorktree(rows, repoRoot, card.branch)?.path
      if (!path) return { reason: `Orca names no worktree of ${card.branch ?? 'the task'}` }
      return await readConsultCode(runGit, path, taskBase(rows, repoRoot, card.branch))
    } catch (error) {
      return { reason: errorMessage(error) }
    }
  }

  /** What the consultant reads besides the question, from what the board keeps of the card (see ConsultContext). */
  async function consultContext(folder: string, config: TeamConfig, card: BoardItem, taskId: string, selector: string, picked: string, runs: RecordedRun[]): Promise<ConsultContext> {
    const full = fullItems.get(card.key) ?? card
    const all = [...fullItems.values()]
    const { reports, reviews } = cardHistoryFor(full, all, { runs, agents: config.agents, renamed: config.renamed }, taskId)
    return {
      picked,
      acceptance: briefSection(full.brief, 'Acceptance criteria'),
      reviewLines: full.review?.lines ?? [],
      reports,
      reviews,
      consults: cardConsults(full, all, config.agents, config.renamed),
      code: await consultCode(folder, full, selector)
    }
  }

  /**
   * A worker's `consult: <text>`: the board picks the teammate who fits the question (consultantFor), writes a consult
   * spec with the task's whole picture, starts the teammate read-only in the asking task's worktree under the card's
   * lock, and replies with its report (answerConsult). It refuses at once, saying why, when no teammate fits or the
   * task is not a card's current work. A worker consults as often as a decision needs.
   */
  async function onConsult(folder: string, home: BoardHome, message: InboxMessage, consult: { suggestion: string | null; question: string }): Promise<void> {
    const { taskId } = messagePayload(message)
    const { item, name } = await taskWorker(folder, taskId)
    const env = childEnv(process.env)
    const refuse = async (reason: string) => {
      orca.log(`${name}'s consult was refused: ${reason}`)
      await replyToQuestion(env, home, message.id, `The board did not start this consult: ${reason}`)
    }
    if (!taskId || !item || item.taskId !== taskId || !isTaskCard(item)) {
      return refuse("only the worker of a task on the board consults, in the task's current round. Decide from the spec and your prompt.")
    }
    let outcome: { reason: string } | { consultant: string; title: string; how: string }
    try {
      const config = await readConfig(folder)
      const runs = await readRuns(folder)
      const asker = runs.filter((run) => run.taskId === taskId).pop()?.agent ?? item.persona
      // Jev is asked before the card's lock: nothing on the card waits for TypeSafe.
      const pick = await consultantFor(folder, config, item, asker, consult)
      outcome = !pick
        ? { reason: NO_CONSULTANT }
        : await onCard(item.key, 'consult', item, async (card, lock) => {
            if (card.taskId !== taskId || card.column !== 'In Progress' || !card.specFile) return { reason: 'the task is no longer in progress.' }
            const round = roundOf(card)
            const n = (await consultSpecsOf(folder, config, card.specFile, round)).length + 1
            const target = { name: specPathOf(folder, lock.key).name, specFile: card.specFile, title: card.title, priority: card.priority, asker, taskId, round }
            // The asking task's own worktree and branch: a consult never gets one of its own.
            const worktree = runs.filter((run) => run.taskId === taskId).pop()?.worktree ?? worktreeSelector(await readSpecBranch(folder, lock.key), dirname(folder))
            const how = consultPickLabel(pick)
            const context = await consultContext(folder, config, card, taskId, worktree, how, runs)
            const spec = await createConsultSpec(folder, config, target, pick.agent, consult.question, n, context)
            try {
              await launch(folder, pick.agent, spec.key, 'consult', spec.title, {
                home,
                worktree,
                consult: { question: message.id, asker: taskId },
                picked: { card: lock.key, task: { kind: 'consult', key: spec.key, round }, how: consultPickHow(pick) }
              })
            } catch (error) {
              // A launch Orca refused leaves no consult; one it may have started (the board stopped waiting) keeps its spec.
              if (!(error instanceof OrcaError && error.timedOut)) await rm(specPathOf(folder, spec.key).file, { force: true })
              throw error
            }
            return { consultant: findAgent(pick.agent, config.agents, config.renamed)?.name ?? pick.agent, title: card.title, how }
          })
    } catch (error) {
      notice(`${name}'s consult on "${item.title}" did not start: ${errorMessage(error)}`, 'warning')
      await replyToQuestion(env, home, message.id, `The consult did not start: ${errorMessage(error)} Go on without it.`)
      return
    }
    if ('reason' in outcome) return refuse(outcome.reason)
    notice(`${name} consults ${outcome.consultant} (${outcome.how}) on "${outcome.title}".`, 'success')
    void load(true)
  }

  /** A question: a consult starts a teammate; any other the board answers as it always did (decide from the spec, or stop and say what you need) and says so. */
  async function onQuestion(folder: string, home: BoardHome, message: InboxMessage): Promise<void> {
    const consult = parseConsult((message.body || message.subject || '').trim())
    if (consult) return onConsult(folder, home, message, consult)
    const { taskId } = messagePayload(message)
    const { item, name } = await taskWorker(folder, taskId)
    const question = clip((message.body || message.subject || '').trim() || '(no text)')
    const asked = (body: string): BoardEvent => ({ key: `question:${taskId ?? ''}:${message.id}`, kind: 'problems', title: `${name} asked${item ? ` on ${cardOf(item).title}` : ''}`, body, tone: 'warning' })
    try {
      await answerQuestion(childEnv(process.env), home, message.id)
      await notify(folder, asked(`${name} asked: ${question}`))
    } catch (error) {
      await notify(folder, asked(`${name} asked: ${question} The board's reply did not reach them: ${errorMessage(error)}`))
    }
  }

  /**
   * Handles active resolvers in the Merge section and logs late resolver escalations.
   * Worker escalations can notify and mark a current task's card. An idle turn or usage limit can pause the card
   * (checkPauses), with a notice and automatic continuation when the usage limit has a reset time.
   */
  async function onEscalation(folder: string, message: InboxMessage): Promise<void> {
    if (await onResolverEscalation(folder, message)) return
    const { taskId, dispatchId } = messagePayload(message)
    const { item, name, run } = await taskWorker(folder, taskId)
    // The run record still identifies the resolver when its Merge view is gone.
    if (run?.kind === 'resolve') {
      const card = fullItems.get(run.key)
      orca.log(`Left an escalation from ${name}${card ? ` on "${card.title}"` : ''} alone because the resolver is no longer resolving conflicts.`)
      return
    }
    const subject = clip((message.subject || '').trim() || 'needs you', 200)
    const card = item ? cardOf(item) : null
    // Only a task the card runs now gets a mark: an older round's escalation is over.
    const current = card && taskId && item?.taskId === taskId ? { card, taskId } : null
    const now = clock.now()
    const at = new Date(now).toISOString()
    const read = classifyEscalation(message, now)
    if (read.kind === 'idle') {
      orca.log(`${name} ended a turn without reporting${card ? ` on "${card.title}"` : ''}; the card shows it as paused.`)
      if (current) await mark(folder, current.card, { kind: 'paused', reason: 'idle', taskId: current.taskId, agent: name, text: `${name} ended its turn without reporting.`, lastLine: read.lastLine, at, dispatchId })
      return
    }
    if (read.kind === 'limit') {
      const reset = read.reset
      const resetAt = reset ? new Date(reset.at).toISOString() : null
      const where = card ? `${card.title}: ` : ''
      const answered = item?.answers || run?.kind === 'answer' ? await answerRunQuestion(folder, taskId, item?.key) : null
      const body = reset
        ? withSentenceStop(`${where}${name} hit a usage limit; the board continues the session after it resets ${reset.text}`)
        : answered
          ? answerLimitText(answered, name, card?.title ?? answered.title)
          : `${where}${name} hit a usage limit, and the message names no reset time. Continue in the card's details starts the session again.`
      // Orca can send the same limit more than once: it is told once per reset.
      await notify(folder, { key: `limit:${taskId ?? message.id}:${resetAt ?? 'none'}`, kind: 'problems', title: 'Paused: usage limit', body, tone: 'warning' })
      if (!current) return
      // A copy of the same limit that comes after the board continued the session is over already.
      if (resetAt && (await sent.has(folder, continueKey(current.taskId, resetAt)))) return
      await mark(folder, current.card, { kind: 'paused', reason: 'limit', taskId: current.taskId, agent: name, text: clip(read.detail || subject, 400), resets: reset?.text ?? null, resetAt, at, dispatchId })
      return
    }
    await notify(folder, { key: `escalation:${taskId ?? ''}:${message.id}`, kind: 'problems', title: `${name} needs you`, body: `${name} needs you${card ? ` on "${card.title}"` : ''}: ${subject}`, tone: 'warning' })
    if (current) await mark(folder, current.card, { kind: 'escalation', taskId: current.taskId, agent: name, text: subject, detail: clip((message.body || '').trim(), 2000), at, dispatchId })
  }

  /** Puts a mark on a card's task, under the card's lock, and shows it. */
  async function mark(folder: string, card: BoardItem, entry: AttentionEntry): Promise<void> {
    await onCard(card.key, 'escalation', card, async () => {
      await attention.set(folder, entry)
    })
    await republish()
    // A worker that waits for the person, or paused, frees its slot.
    if (answerTask(entry.taskId)) boardPass()
    else slotFreed()
  }

  function answerTask(taskId: string): boolean {
    return [...fullItems.values()].some((item) => item.answers && item.taskId === taskId)
  }

  /** The question whose lead run on an answer is this Orca task (or spec key), for the notices that name it. */
  async function answerRunQuestion(folder: string, taskId: string | undefined, key: string | undefined): Promise<QuestionRecord | null> {
    const { questions } = await questionsStore.read(folder)
    return questions.find((question) => question.run && (question.run.taskId === taskId || (key !== undefined && question.run.key === key))) ?? null
  }

  /**
   * The notices for a lead's run on an answer name the question and only what acts on that run: the card's details act
   * on its own worker and review, not on a run the answer started.
   */
  function answerLimitText(question: QuestionRecord, lead: string, cardTitle: string): string {
    return `${cardTitle}: ${lead}'s run on your answer to question ${question.n} hit a usage limit, and the message names no reset time. The board does not continue it: it waits until ${lead} works again or reports. To close the question instead: ${dismissCommand(question)}`
  }

  function answerSilentText(question: QuestionRecord, lead: string, cardTitle: string): string {
    return `${cardTitle}: ${lead}'s run on your answer to question ${question.n} stopped answering: its terminal is gone, and Orca cannot say whether it exited. The board stops nothing: the mark goes when ${lead} answers again or reports. To close the question instead: ${dismissCommand(question)}`
  }

  function answerStoppedText(question: QuestionRecord, lead: string, cardTitle: string): string {
    return `${cardTitle}: ${lead}'s run on your answer to question ${question.n} exited without a report, so the board stopped it. To start it once more, answer again: ${answerCommand(question)}`
  }

  const continueKey = (taskId: string, resetAt: string) => `continue:${taskId}:${resetAt}`
  const resolveContinueKey = (taskId: string, resetAt: string) => `resolve-continue:${taskId}:${resetAt}`

  /**
   * Every minute, the paused workers of the current folder. A usage limit: one minute after its reset, the board sends
   * the dispatch one message to continue (once per reset; a new limit brings a new escalation and a new reset). An
   * idle turn: see idleCheck. A report or a settled task ends both.
   */
  let checkingPauses = false
  async function checkPauses(): Promise<void> {
    if (stopped || checkingPauses || !cache?.ok) return
    checkingPauses = true
    try {
      const folder = await teamFolder()
      if (!folder) return
      let changed = false
      let answerChanged = false
      for (const entry of Object.values(attention.current(folder))) {
        if (stopped) return
        if (!entry.dispatchId) continue
        const updated = entry.kind === 'paused' && entry.reason === 'limit'
          ? await continueAfterLimit(folder, entry)
          : (entry.kind === 'paused' || (entry.kind === 'escalation' && entry.idle === true)) && await idleCheck(folder, entry)
        changed ||= updated
        answerChanged ||= updated && answerTask(entry.taskId)
      }
      for (const view of await mergeViews.all(folder)) {
        if (stopped) return
        if (view.phase === 'resolving' && view.resolver) changed = (await resolverCheck(folder, view)) || changed
      }
      if (changed) {
        await republish()
        if (answerChanged) boardPass()
        else slotFreed()
      }
    } catch (error) {
      orca.log(`The board's paused workers were not checked: ${errorMessage(error)}`)
    } finally {
      checkingPauses = false
    }
  }

  /** The card whose current task (or review) is `taskId`, as the board last saw it. */
  function cardOfTask(taskId: string): BoardItem | null {
    const item = [...fullItems.values()].find((entry) => entry.taskId === taskId)
    return item ? cardOf(item) : null
  }

  /** Sends a paused worker the message to continue and finish with worker_done, as the board's Run. */
  async function sendContinue(folder: string, dispatchId: string): Promise<void> {
    const home = await readBoardHome(folder)
    if (!home.runId || !home.terminal) throw codedError('action_failed', 'The board has no Run to send the message from.')
    await sendDispatchNote(childEnv(process.env), { runId: home.runId, terminal: home.terminal }, dispatchId, CONTINUE_NOTE)
  }

  /** Sends a paused resolver the message to finish the rebase, keep one commit and report, as the board's Run. */
  async function sendResolveContinue(folder: string, dispatchId: string): Promise<void> {
    const home = await readBoardHome(folder)
    if (!home.runId || !home.terminal) throw codedError('action_failed', 'The board has no Run to send the message from.')
    await sendDispatchNote(childEnv(process.env), { runId: home.runId, terminal: home.terminal }, dispatchId, RESOLVE_CONTINUE_NOTE)
  }

  async function continueAfterLimit(folder: string, entry: AttentionEntry): Promise<boolean> {
    if (!entry.resetAt || clock.now() < Date.parse(entry.resetAt) + pauseTiming.continueAfterMs) return false
    const key = continueKey(entry.taskId, entry.resetAt)
    if (!(await sent.has(folder, key))) {
      try {
        await sendContinue(folder, entry.dispatchId as string)
      } catch (error) {
        // Tried again on the next check.
        orca.log(`${entry.agent}'s session was not continued after its usage limit: ${errorMessage(error)}`)
        return false
      }
      await sent.add(folder, [key])
      const card = cardOfTask(entry.taskId)
      notice(`${entry.agent}'s usage limit has reset: the board told ${entry.agent} to continue${card ? ` on "${card.title}"` : ''}.`, 'success')
    }
    // Only the mark read before the message went: a report or a newer escalation meanwhile stays.
    return attention.remove(folder, entry)
  }

  /**
   * What a paused worker does now: `working` (Orca shows it working), `consulting` (it waits, as told, for the answer
   * to a consult it asked through the board, which is still running; Orca stays quiet about that wait), or `quiet`.
   * Null when the read failed, which proves nothing.
   */
  async function pausedActivity(folder: string, worker: { agent: string; taskId: string; dispatchId: string }): Promise<'working' | 'consulting' | 'quiet' | null> {
    try {
      const shown = (await cleanupDeps().orca(['orchestration', 'worker-show', '--dispatch', worker.dispatchId])) as { activity?: unknown } | null
      if ((await readRuns(folder)).some((run) => run.kind === 'consult' && run.asker === worker.taskId && stillDispatched(run.taskId))) return 'consulting'
      return shown?.activity === 'working' ? 'working' : 'quiet'
    } catch (error) {
      orca.log(`${worker.agent}'s activity was not read: ${errorMessage(error)}`)
      return null
    }
  }

  /**
   * An idle turn's mark, each minute. While Orca shows the worker working, the pause leaves the card (and a "Needs you"
   * it became goes too), but the board keeps the mark hidden and the time it last saw the work: Orca reports only the
   * first idle turn of a dispatch until someone writes to it, so a later one would go unseen. A consult the task asked
   * through the board and that is still running counts as work: the worker ended its turn to wait for the answer, as
   * told, and Orca stays quiet about that wait too, so the time starts again from the reply. After 15 minutes with no
   * activity since the idle turn, or since the work last seen, and no report, the card shows "Needs you" and the person
   * is told, once per stall. An activity read that fails proves nothing and changes nothing. Each write replaces the
   * mark only while it is the one read here, so a report handled meanwhile is not undone. True when what the card
   * shows changed.
   */
  async function idleCheck(folder: string, entry: AttentionEntry): Promise<boolean> {
    const now = clock.now()
    const since = Date.parse(entry.activeAt ?? entry.at)
    const activity = await pausedActivity(folder, { agent: entry.agent, taskId: entry.taskId, dispatchId: entry.dispatchId as string })
    if (!activity) return false
    const consulting = activity === 'consulting'
    const watch = (activeAt: string): AttentionEntry => ({ kind: 'paused', reason: 'idle', taskId: entry.taskId, agent: entry.agent, text: `${entry.agent} ended its turn without reporting.`, lastLine: entry.lastLine, at: entry.at, dispatchId: entry.dispatchId, activeAt })
    if (consulting) {
      if (!hiddenMark(entry)) orca.log(`${entry.agent} waits for a consult; the card no longer shows the ${entry.kind === 'paused' ? 'pause' : 'idle turn'}, and the board watches for a report.`)
      return (await attention.replace(folder, entry, watch(new Date(now).toISOString()))) && !hiddenMark(entry)
    }
    if (activity === 'working') {
      // Right after the turn ended, Orca may still show the turn itself: that is no sign of new work.
      if (!entry.activeAt && entry.kind === 'paused' && now - since < pauseTiming.graceMs) return false
      if (!hiddenMark(entry)) orca.log(`${entry.agent} works again; the card no longer shows the ${entry.kind === 'paused' ? 'pause' : 'idle turn'}, and the board watches for a report.`)
      return (await attention.replace(folder, entry, watch(new Date(now).toISOString()))) && !hiddenMark(entry)
    }
    if (entry.kind !== 'paused' || now - since < pauseTiming.idleMs) return false
    const minutes = Math.round(pauseTiming.idleMs / 60_000)
    const ended = entry.activeAt ? 'worked again after an idle turn, then' : 'ended its turn without reporting and'
    const text = `${entry.agent} ${ended} has shown no activity for ${minutes} minute${minutes === 1 ? '' : 's'}.${entry.lastLine && !entry.activeAt ? ` Last output: ${entry.lastLine}` : ''}`
    const needsYou: AttentionEntry = { kind: 'escalation', idle: true, taskId: entry.taskId, agent: entry.agent, text, lastLine: entry.lastLine, at: new Date(now).toISOString(), dispatchId: entry.dispatchId }
    if (!(await attention.replace(folder, entry, needsYou))) return false
    const card = cardOfTask(entry.taskId)
    await notify(folder, { key: `idle:${entry.taskId}:${entry.activeAt ?? entry.at}`, kind: 'problems', title: `${entry.agent} needs you`, body: `${card ? `${card.title}: ` : ''}${text}`, tone: 'warning' })
    return true
  }

  /**
   * Every few minutes, each In Progress task of the board's Run that sent no report (see dispatchHealth): one whose
   * worker Orca says exited is stopped, under its card's lock, and its card shows "Worker stopped" with Retry. One
   * whose terminal handle is stale while Orca cannot verify it is only marked "Worker not answering", with "Stop and
   * retry" for the person: after an Orca restart a live worker can look like that. A structured session has no
   * terminal to show, and is never stopped. Each acts only while the dispatch it judged is still the task's latest
   * (isLatestRun), so a worker the person just started again is left alone.
   */
  let checkingWorkers = false
  /** Tasks whose stop failed: said once, then only logged. */
  const stopTold = new Set<string>()
  async function checkWorkers(): Promise<void> {
    if (stopped || checkingWorkers || !cache?.ok) return
    checkingWorkers = true
    try {
      const folder = await teamFolder()
      if (!folder) return
      const home = await readBoardHome(folder)
      if (!home.runId) return
      const runs = await readRuns(folder)
      const marks = attention.current(folder)
      const call = cleanupDeps().orca
      for (const seen of [...fullItems.values()]) {
        if (stopped) return
        if (removing.keys.has(cardOf(seen).key)) continue
        const marked = seen.taskId ? marks[seen.taskId]?.kind : undefined
        if (seen.column !== 'In Progress' || seen.status !== 'dispatched' || !seen.taskId || marked === 'stopped') continue
        const run = latestRun(runs, seen.taskId, home.runId)
        if (!run) continue
        let health: DispatchHealth
        try {
          health = await dispatchHealth(call, run.dispatchId)
        } catch (error) {
          // Orca could not say: nothing proves the worker is gone.
          orca.log(`The worker of "${cardOf(seen).title}" was not checked: ${errorMessage(error)}`)
          continue
        }
        if (health.verdict === 'alive') {
          // It answers again (Orca reconnected it): the "not answering" mark goes.
          if (marked === 'silent' && (await attention.delete(folder, seen.taskId, 'silent'))) {
            await republish()
            if (seen.answers) boardPass()
          }
          continue
        }
        // A consultant that does not answer is stopped like one that exited: its asker waits, and Retry cannot start it.
        if (health.verdict === 'silent' && run.kind !== 'consult') {
          if (marked !== 'silent') await markSilent(folder, seen, run)
          continue
        }
        try {
          await stopDeadWorker(folder, seen, run)
        } catch (error) {
          const text = `The worker of "${cardOf(seen).title}" has exited without a report, but the board could not stop it: ${errorMessage(error)}`
          if (stopTold.has(seen.taskId)) orca.log(text)
          else notice(text, 'warning')
          stopTold.add(seen.taskId)
        }
      }
    } catch (error) {
      orca.log(`The board's workers were not checked: ${errorMessage(error)}`)
    } finally {
      checkingWorkers = false
    }
  }

  /** True while the task is still a card's In Progress, dispatched task: its worker has not reported. */
  const stillDispatched = (taskId: string) => {
    const now = [...fullItems.values()].find((entry) => entry.taskId === taskId)
    return Boolean(now && now.column === 'In Progress' && now.status === 'dispatched')
  }

  /** The dispatch the board started last for the task in its Run: the one the task's worker runs under now. */
  const latestRun = (runs: RecordedRun[], taskId: string, runId: string) => runs.filter((entry) => entry.taskId === taskId && entry.dispatchId && entry.runId === runId).pop()

  /**
   * True while `run` is still the task's latest dispatch. A check judges a dispatch before it has the card's lock, and a
   * Retry or Stop and retry on the card, which records the new dispatch under that lock, can run in between. The task
   * stays dispatched then, so only this tells the check that the worker it judged is gone and a new one runs.
   */
  async function isLatestRun(folder: string, run: RecordedRun): Promise<boolean> {
    return latestRun(await readRuns(folder), run.taskId, run.runId)?.dispatchId === run.dispatchId
  }

  /**
   * Stops the dispatch. When worker-stop fails (stop_unknown: Orca could not prove the agent exited), the stop is
   * done only once Orca says the worker is stopped, failed or abandoned (settleFailedStop), so Retry is accepted.
   */
  async function stopDispatch(dispatchId: string): Promise<void> {
    const call = cleanupDeps().orca
    try {
      await call(['orchestration', 'worker-stop', '--dispatch', dispatchId])
    } catch (error) {
      if (await settleFailedStop(call, dispatchId).catch(() => false)) return
      throw error
    }
  }

  async function stopDeadWorker(folder: string, seen: BoardItem, run: RecordedRun): Promise<void> {
    const card = cardOf(seen)
    const taskId = seen.taskId as string
    const consult = run.kind === 'consult'
    const name = await onCard(card.key, 'stop', undefined, async () => {
      // Read again under the lock: a report that came in meanwhile settles the task, and a Retry that started the
      // worker again replaced the dispatch judged. Nothing is stopped then.
      if (!stillDispatched(taskId) || stopped || !(await isLatestRun(folder, run))) return null
      await stopDispatch(run.dispatchId)
      const { name } = await taskWorker(folder, taskId)
      // A consultant gets no Retry mark: its asker is told to go on without the answer, so starting it again is wrong.
      if (!consult) {
        await attention.set(folder, {
          kind: 'stopped',
          taskId,
          agent: name,
          text: `${name}'s process exited without a report, so the board stopped the dispatch. Retry starts ${name} again on the same spec and branch.`,
          at: new Date().toISOString(),
          dispatchId: run.dispatchId
        })
      }
      return name
    })
    if (!name) return
    stopTold.delete(taskId)
    if (consult) await consultantStopped(folder, card, name, run)
    else {
      const answered = seen.answers || run.kind === 'answer' ? await answerRunQuestion(folder, taskId, seen.key) : null
      const body = answered ? answerStoppedText(answered, name, card.title) : `Worker stopped: ${name} left no report on "${card.title}". Retry in its details starts ${name} again.`
      await notify(folder, { key: `failed:${taskId}`, kind: 'problems', title: 'Worker stopped', body, tone: 'warning' })
    }
    void load(true)
  }

  /** A consultant that died leaves its asker waiting for the answer: the board tells the asker there is none. */
  async function consultantStopped(folder: string, card: BoardItem, name: string, run: RecordedRun): Promise<void> {
    const home = await readBoardHome(folder)
    let told = false
    if (run.question && home.runId && home.terminal) {
      told = await replyToQuestion(childEnv(process.env), { runId: home.runId, terminal: home.terminal }, run.question, `${name} stopped without answering your consult. Go on without it.`).then(
        () => true,
        (error: unknown) => {
          orca.log(`The worker who consulted ${name} was not told that ${name} stopped: ${errorMessage(error)}`)
          return false
        }
      )
    }
    notice(
      told
        ? `Consult stopped: ${name} left no answer on "${card.title}", so the board stopped it and told the worker who asked to go on without it.`
        : `Consult stopped: ${name} left no answer on "${card.title}", so the board stopped it, but could not tell the worker who asked.`,
      'warning'
    )
  }

  /** Marks a worker whose terminal is gone while Orca cannot say it exited: the person decides, nothing is stopped. */
  async function markSilent(folder: string, seen: BoardItem, run: RecordedRun): Promise<void> {
    const card = cardOf(seen)
    const taskId = seen.taskId as string
    const name = await onCard(card.key, 'silent', undefined, async () => {
      if (!stillDispatched(taskId) || stopped || !(await isLatestRun(folder, run))) return null
      const { name } = await taskWorker(folder, taskId)
      await attention.set(folder, {
        kind: 'silent',
        taskId,
        agent: name,
        text: `${name}'s terminal is gone and Orca cannot say whether ${name} is still working. Stop and retry stops the dispatch and starts ${name} again on the same spec and branch.`,
        at: new Date().toISOString(),
        dispatchId: run.dispatchId
      })
      return name
    })
    if (!name) return
    const answered = seen.answers || run.kind === 'answer' ? await answerRunQuestion(folder, taskId, seen.key) : null
    const body = answered ? answerSilentText(answered, name, card.title) : `Worker not answering: ${name} on "${card.title}". Its details have Stop and retry.`
    await notify(folder, { key: `silent:${taskId}:${run.dispatchId}`, kind: 'problems', title: 'Worker not answering', body, tone: 'warning' })
    await republish()
    if (seen.answers) boardPass()
    else slotFreed()
  }

  /**
   * Starts a stopped worker again: the same agent on the same Orca task (its spec) and worktree, under the card's
   * lock. A worker that is not answering is stopped first, since the person chose to.
   */
  orca.panels.handle('task.retry', (input) => cards.request(String(input?.key ?? ''), async (request) => {
    const seen = await currentItem(request)
    if (cards.busy(seen.key, 'start')) throw startedError(`"${seen.title}" is already starting.`)
    return cardCall(request, seen, 'start', async (item, lock, folder) => {
      const review = item.reviewer ? fullItems.get(item.reviewer.key) : undefined
      const marks = attention.current(folder)
      const retryable = (taskId: string | null | undefined) => Boolean(taskId && (marks[taskId]?.kind === 'stopped' || marks[taskId]?.kind === 'silent'))
      const ran = [item, review].find((entry) => retryable(entry?.taskId))
      const stoppedMark = ran?.taskId ? marks[ran.taskId] : undefined
      if (!ran?.taskId || !stoppedMark?.dispatchId) throw codedError('invalid_params', `"${item.title}" has no stopped worker to start again.`)
      const taskId = ran.taskId
      const run = (await readRuns(folder)).filter((entry) => entry.taskId === taskId).pop()
      const config = await readConfig(folder)
      const agent = findAgent(run?.agent ?? ran.persona, config.agents, config.renamed)
      if (!agent) throw codedError('invalid_params', `There is no agent "${run?.agent ?? ran.persona}" to start again.`)
      if (!agent.active) throw codedError('invalid_params', `${agent.name} is inactive. Activate the agent in Settings first.`)
      const worktree = run?.worktree ?? worktreeSelector(await readSpecBranch(folder, lock.key), dirname(folder))
      const home = await boardHome(folder)
      refuseIfStopped(item.title)
      if (stoppedMark.kind === 'silent') {
        try {
          await stopDispatch(stoppedMark.dispatchId)
        } catch (error) {
          throw codedError('action_failed', `${agent.name}'s dispatch could not be stopped, so nothing was started: ${errorMessage(error)}`)
        }
      }
      const retryOf = stoppedMark.dispatchId
      const started = await whileStarting(lock.key, async () => {
        const again = await retryWorker(childEnv(process.env), { agent, taskId, retryOf, worktree, home })
        await attention.delete(folder, taskId)
        // The task may fail again: that is news again, for the person and in the log.
        await sent.forget(folder, [`failed:${taskId}`])
        await events.forget(folder, [`failed:${taskId}`])
        const { model, effort } = launchSettings(agent)
        await recordRun(folder, { ...again, key: run?.key ?? ran.key, agent: agent.id, kind: run?.kind ?? (ran.reviews ? 'review' : ran.triages ? 'triage' : ran.answers ? 'answer' : 'work'), worktree, model, effort })
        return again
      })
      // The person's Retry never waits for a worker slot; beyond the limit it says so.
      const beyond = await beyondLimit(folder, lock)
      return { message: `${agent.name} ${stoppedMark.kind === 'silent' ? 'was stopped and ' : ''}started again on "${ran.title}" (Orca task ${started.taskId})${beyond}.` }
    })
  }))

  /**
   * Tells a paused worker of the card (or of its current review) to continue: a usage limit whose reset time the
   * board could not read, or an idle turn. The mark goes; a worker that stops again sends a new escalation.
   */
  orca.panels.handle('task.continue', (input) => cards.request(String(input?.key ?? ''), async (request) => {
    const seen = await currentItem(request)
    return cardCall(request, seen, 'continue', async (item, _lock, folder) => {
      const review = item.reviewer ? fullItems.get(item.reviewer.key) : undefined
      const marks = attention.current(folder)
      const ran = [item, review].find((entry) => entry?.taskId && marks[entry.taskId]?.kind === 'paused' && !hiddenMark(marks[entry.taskId]))
      const paused = ran?.taskId ? marks[ran.taskId] : undefined
      if (!ran?.taskId || !paused?.dispatchId) throw codedError('invalid_params', `"${item.title}" has no paused worker to continue.`)
      await sendContinue(folder, paused.dispatchId)
      await attention.delete(folder, ran.taskId, 'paused')
      return { message: `${paused.agent} was told to continue on "${ran.title}" and finish with worker_done.` }
    })
  }))

  /**
   * Steers the card's running worker (steerRefusal says when it applies): appends a `Steer` line under `## Review`,
   * then sends the update on the worker's current dispatch from the board's terminal, which wakes a paused worker.
   * A note Orca refuses takes the line back (and the file of a long update), so the spec never records an update the
   * worker did not get; one Orca did not answer for in time keeps them, as it may have gone, and answers with
   * `unconfirmed: true` (the update is recorded, so the board has changed, but nothing says the worker got it).
   * `signer`: the agent who asked (orchestra-board steer), else the person. Under the card's lock.
   */
  async function steerCard(folder: string, lock: CardLock, item: BoardItem, update: string, signer: Agent | null): Promise<{ message: string; unconfirmed?: true }> {
    const text = update.replace(/\r\n?/g, '\n').trim()
    if (!text) throw codedError('invalid_params', 'Write the update to send first.')
    const marks = attention.current(folder)
    const refusal = steerRefusal(withAttention([item], marks)[0])
    if (refusal) throw codedError('invalid_params', refusal)
    const taskId = item.taskId as string
    const dispatchId = marks[taskId]?.dispatchId ?? (await readRuns(folder)).filter((run) => run.taskId === taskId && run.kind === 'work').pop()?.dispatchId
    if (!dispatchId) throw codedError('invalid_params', `The board did not start "${item.title}"'s worker, so it has no dispatch to send the update on.`)
    const home = await readBoardHome(folder)
    if (!home.runId || !home.terminal) throw codedError('action_failed', 'The board has no Run to send the update from.')
    const config = await readConfig(folder)
    const workerName = findAgent(item.persona, config.agents, config.renamed)?.name ?? item.persona
    const who = signer ? signer.name : 'the user'
    const by = signer ? boardAuthor({ id: signer.id, name: signer.id }) : PERSON_AUTHOR
    const { file } = specPathOf(folder, lock.key)
    const before = await readCardSpec(folder, lock, item)
    const now = new Date()
    let kept: string | null = null
    if (text.length > STEER_NOTE_LIMIT) {
      kept = steerFile(folder, lock.key, now)
      await mkdir(dirname(kept), { recursive: true })
      await writeFile(kept, `# Update to "${item.title}" from ${who}\n\n${text}\n`, 'utf8')
    }
    await appendReview(folder, lock.key, STEER_HEAD, text, now, by)
    try {
      await sendDispatchNote(childEnv(process.env), { runId: home.runId, terminal: home.terminal }, dispatchId, steerNote(who, text, kept))
    } catch (error) {
      // Orca may have delivered a note it did not answer for in time: the line stays, so the spec never lacks an
      // update the worker may apply, and the board says to check the worker's session before sending it again. It
      // answers rather than fails, with a typed flag the details read (a failure reaches them as a message only): the
      // card changed, so the board refreshes, and the box closes since a second Send would record the update twice.
      if (error instanceof OrcaError && error.timedOut) {
        return {
          unconfirmed: true,
          message: `Orca did not answer in time, so the board cannot tell whether ${workerName} got the update on "${item.title}". It stays recorded in the spec as a Steer line${kept ? `, kept whole in ${kept}` : ''}: check ${workerName}'s session before you send it again.`
        }
      }
      const undone = await writeSpecWhole(file, before).then(
        () => true,
        (undo: unknown) => {
          orca.log(`The Steer line of "${item.title}" was not taken back: ${errorMessage(undo)}`)
          return false
        }
      )
      if (kept) await rm(kept, { force: true }).catch(() => undefined)
      throw codedError(
        'action_failed',
        `The steer did not reach ${workerName}: ${errorMessage(error).replace(/\.$/, '')}. ${undone ? 'Nothing was recorded in the spec' : 'Its Steer line could not be taken back from the spec: remove it by hand'}; send it again once Orca answers.`
      )
    }
    return { message: `${workerName} got the update on "${item.title}" in its session (dispatch ${dispatchId})${kept ? `, kept whole in ${kept}` : ''}. It is recorded in the spec as a Steer line.` }
  }

  /** Steer on the card's details: the person's update to the task its worker runs, signed as the person. */
  orca.panels.handle('task.steer', (input) => cards.request(String(input?.key ?? ''), async (request) => {
    const seen = await currentItem(request)
    return cardCall(request, seen, 'steer', (item, lock, folder) => steerCard(folder, lock, item, String(input?.update ?? ''), null))
  }))

  orca.panels.handle('watch.status', () => watcher.status)

  /** The orca CLI and git, as the cleanup after a Done verdict calls them. */
  function cleanupDeps(): CleanupDeps {
    const env = childEnv(process.env)
    return { orca: (args, timeoutMs) => runOrca(args, env, timeoutMs), git: gitCall }
  }

  /**
   * After a Merged or Closed verdict, and Clean up: closes the sessions of every task of the card, in any Run, and on
   * Merged removes its worktree and branch once the branch has landed (cleanUpTaskResult). Called under the card's lock.
   * It never throws: the verdict is written already, so the message says what was not done.
   */
  async function cleanUpCard(folder: string, item: BoardItem, key: string, merged: boolean): Promise<string> {
    return (await cleanUpCardResult(folder, item, key, merged)).message
  }

  /**
   * cleanUpCard's sentence, with what it did part by part for the Merge section's Cleanup step (null when it failed).
   * `waits`: it did nothing, because a lead's run in the card's worktree still works (runsHoldingCleanup): the wait is
   * kept with the card, and finishWaitingCleanups runs the cleanup once, by itself, when the last such run ended.
   * `keepWait`: the caller saves the held-back cleanup's outcome itself and drops the wait only after it (finishWaitingCleanups).
   */
  async function cleanUpCardResult(folder: string, item: BoardItem, key: string, merged: boolean, options: { keepWait?: boolean } = {}): Promise<{ message: string; result: CleanupResult | null; waits?: boolean }> {
    let waits = false
    try {
      // The lead's triage and its run on an answer read the card's worktree (or the checkout) under one of the card's
      // sessions: closing it, or removing the worktree, would cut them off and lose what they write.
      const holds = await runsHoldingCleanup(folder, item)
      if (holds.length) {
        waits = true
        await cleanupWait.add(folder, key)
        rememberCleanupHolds(folder, key, holds)
        return { message: cleanupWaitText(holds, agentNameOf), result: null, waits }
      }
      const taskIds = cardTaskIds(item, [...fullItems.values()], await readRuns(folder), teamState?.config.renamed)
      const repoRoot = dirname(folder)
      // Before the branch goes, each round's commits are kept in state/history/ for the Report tab.
      const saveHistory = (branch: string) => saveCardHistory(folder, item, { repoRoot, branch })
      // The whole answers kept for the card's consults go with the card; what the worker needed is in its session.
      const specFile = item.specFile
      if (specFile) {
        // The config is read inside the caught promise: a team.json read mid-write must not skip the cleanup.
        await (async () => removeConsultAnswers(folder, await readConfig(folder), specFile))().catch((error: unknown) => {
          orca.log(`The consult answers of "${item.title}" were not removed: ${errorMessage(error)}`)
        })
        await cleanUpSteerFiles(folder, key, item.title)
      }
      return await cleanUpTaskResult(cleanupDeps(), { repoRoot, teamFolder: folder, taskIds, branch: await readSpecBranch(folder, key), merged, saveHistory })
    } catch (error) {
      return { message: `The board could not clean up after the task: ${errorMessage(error)}`, result: null }
    } finally {
      // The cleanup ran (or failed, and Clean up is the person's retry): nothing is held back any more. A held-back
      // cleanup keeps the wait until its caller has saved what it did (finishWaitingCleanups).
      if (!waits && !options.keepWait) await cleanupWait.delete(folder, key)
    }
  }

  async function cleanUpSteerFiles(folder: string, key: string, title: string): Promise<void> {
    await removeSteerFiles(folder, key).catch((error: unknown) => {
      orca.log(`The steer files of "${title}" could not all be removed: ${errorMessage(error)}`)
    })
  }

  /** The runs of the card's leads that the cleanup waits for now: its running triages and its runs on answers (cleanupHolds). */
  async function runsHoldingCleanup(folder: string, item: BoardItem): Promise<CleanupHold[]> {
    const { questions } = await questionsStore.read(folder)
    const cards = [...fullItems.values()]
    const renamed = teamState?.config.renamed
    const specs = new Set(cards.map((card) => card.specFile))
    // A question the person already answered may still name the old spec while the lead acts on it.
    const answering = questions.filter((question) =>
      answerRunning(question) && (
        question.card === item.key ||
        (item.specFile && question.spec && linkedSpecFile(question.spec, (file) => specs.has(file), renamed) === item.specFile)
      )
    )
    return cleanupHolds(item, cards, answering, renamed)
  }

  /** The run identities a cleanup wait holds now, for a change between two readings: a lead's triage of a round, its run on an answer. */
  function cleanupHoldSignature(holds: CleanupHold[]): string {
    return holds
      .map((hold) => (hold.kind === 'triage' ? `triage:${hold.lead}:${hold.round}` : `answer:${hold.lead}:${hold.question}`))
      .sort()
      .join('|')
  }

  /** Keeps the runs a card's cleanup waits for now, for a later pass to compare (announceCleanupHoldChanges). */
  function rememberCleanupHolds(folder: string, key: string, holds: CleanupHold[]): void {
    cleanupHoldSignatures.set(`${folder}\u0000${key}`, cleanupHoldSignature(holds))
  }

  /**
   * After each refresh: when the runs that hold a recorded cleanup wait change (one of several ended, or none is left),
   * tells the card's open details to read again. Marks a card ready for this pass's cleanup when no holds remain, after
   * posting any change. A pass that reads the same runs posts nothing, and so does a card the wait no longer lists.
   */
  async function announceCleanupHoldChanges(folder: string, cleanupReady: Set<string>): Promise<void> {
    const prefix = `${folder}\u0000`
    const waiting = await cleanupWait.keys(folder)
    const present = new Set(waiting.map((key) => `${prefix}${key}`))
    for (const id of [...cleanupHoldSignatures.keys()]) if (id.startsWith(prefix) && !present.has(id)) cleanupHoldSignatures.delete(id)
    for (const key of waiting) {
      if (stopped) return
      const seen = fullItems.get(key)
      if (!seen || seen.column !== 'Done') continue
      // A read that failed says nothing about the runs: the details keep what they showed rather than tell the person they ended.
      const holds = await runsHoldingCleanup(folder, seen).catch((error: unknown) => {
        orca.log(`The runs "${seen.title}" waits for were not read: ${errorMessage(error)}`)
        return null
      })
      if (!holds) continue
      const id = `${prefix}${key}`
      const now = cleanupHoldSignature(holds)
      const before = cleanupHoldSignatures.get(id)
      cleanupHoldSignatures.set(id, now)
      if (before !== undefined && before !== now) orca.panels.post('cleanup.runsChanged', { key })
      if (!holds.length) cleanupReady.add(key)
    }
  }

  /**
   * Under the card's lock, stop only the dispatches holding cleanup. The refresh after cardCall settles the wait. Null when
   * no run holds the cleanup any more, so Clean up can do its work; otherwise its message and `notStopped`, the runs Orca
   * did not stop (empty when it stopped every one).
   */
  async function stopCleanupRuns(folder: string, item: BoardItem, key: string): Promise<{ message: string; notStopped: string[] } | null> {
    const holds = await runsHoldingCleanup(folder, item)
    const items = [...fullItems.values()]
    const live = holds.filter((hold) => {
      // An answer's task can finish before the questions pass has recorded what it did.
      const task = hold.taskId ? items.find((entry) => entry.taskId === hold.taskId) : undefined
      return task?.status !== 'completed' && !countsAsFailed(task)
    })
    if (!live.length) return null
    await cleanupWait.add(folder, key)
    // The card's details show every run the wait read, so the stopped ones are compared against that same list.
    rememberCleanupHolds(folder, key, holds)
    const runs = await readRuns(folder)
    const workers = live.some((hold) => hold.taskId && !taskDispatch(hold.taskId, runs, []))
      ? await listAllWorkers(cleanupDeps().orca).catch(() => [])
      : []
    const stoppedRuns: string[] = []
    const failures: string[] = []
    const notStopped: string[] = []
    for (const hold of live) {
      const name = cleanupRunName(hold, agentNameOf)
      const dispatch = hold.taskId && taskDispatch(hold.taskId, runs, workers)
      if (!dispatch) {
        notStopped.push(name)
        failures.push(`Could not stop ${name}. Orca did not name its dispatch.`)
        continue
      }
      try {
        await stopDispatch(dispatch)
        stoppedRuns.push(name)
      } catch (error) {
        notStopped.push(name)
        failures.push(`Could not stop ${name}. ${errorMessage(error)}`)
      }
    }
    return {
      message: [
        ...(stoppedRuns.length ? [`Stopped ${joinAnd(stoppedRuns)}.`] : []),
        ...failures,
        failures.length ? 'The cleanup still waits for those runs. It runs by itself once they end.' : 'The cleanup runs by itself.'
      ].join(' '),
      notStopped
    }
  }

  /**
   * After each refresh: a Done card whose cleanup waited for a lead's run (cleanUpCardResult) gets that cleanup, once, as
   * soon as this pass's comparison and the current read both find no run left. If a newer refresh first shows that the
   * last run ended, the pass requested by that refresh compares the holds and announces the change before cleanup.
   * A wait with no remembered holds can use the current read alone. The card's queue and lock keep cleanup from
   * running twice when Clean up was clicked first.
   */
  async function finishWaitingCleanups(folder: string, cleanupReady: ReadonlySet<string>): Promise<void> {
    // A refresh can see a moved card before its cleanup wait has moved. A settle that ran now would drop the entry
    // the rename is about to move, and the Done card's cleanup would never run by itself once the lead's run ended.
    while (renaming) await renaming
    await cleanupWait.settle(folder, fullItems)
    let finished = false
    for (const key of await cleanupWait.keys(folder)) {
      if (stopped) return
      if (!cleanupReady.has(key) && cleanupHoldSignatures.has(`${folder}\u0000${key}`)) continue
      const seen = fullItems.get(key)
      // A card the board does not show as Done yet (it read the board just before the verdict) waits for the next pass.
      if (!seen || seen.column !== 'Done' || (await runsHoldingCleanup(folder, seen)).length) continue
      try {
        const ran = await onCard(key, 'cleanup', seen, async (item, lock) => {
          if (item.column !== 'Done' || !(await cleanupWait.keys(folder)).includes(lock.key)) return null
          const merged = item.state === 'merged'
          // The wait stays recorded until what the cleanup did is saved: until then, board.item still says the cleanup is
          // about to run, and the stored wait sentence never shows again.
          const cleaned = await cleanUpCardResult(folder, item, lock.key, merged, { keepWait: true })
          if (cleaned.waits) return null
          const message = cleaned.message || 'Nothing was left to clean up.'
          let waitDropped = false
          const dropWait = async () => {
            if (waitDropped) return
            waitDropped = true
            await cleanupWait.delete(folder, lock.key)
          }
          try {
            await afterCleanupRunForTests?.()
            const left = await leftAfterCleanup(folder, item)
            await events.write(folder, [cleanupDraft(mergeCard(lock.key, item), message, left, new Date().toISOString())])
            // A Merged card keeps the wait until its Merge section holds the outcome: cleanedAfterMerge drops it after
            // writeLanding, before merge.changed, so board.item sends no cleanupWaiting from then on.
            if (merged) await cleanedAfterMerge(folder, item, message, cleaned.result, { left, afterSave: dropWait })
          } finally {
            // The wait goes when there is no Merge section to save the outcome in, and when saving it failed, so Clean
            // up stays the person's retry.
            await dropWait()
          }
          return { key: lock.key, title: item.title, message }
        })
        if (!ran) continue
        orca.panels.post('cleanup.finished', { key: ran.key })
        orca.log(`The cleanup after "${ran.title}" ran by itself once the lead's run ended: ${ran.message}`)
        finished = true
      } catch (error) {
        orca.log(`The cleanup after the lead's run on "${seen.title}" failed: ${errorMessage(error)}`)
      }
    }
    if (finished) void load(true)
  }

  /**
   * What a reading of what a card's cleanup left takes: its task IDs, its branch, whether it is Merged, and the team
   * folder whose state/ remembers the sessions Orca holds no terminal for. A caller that knows better than the card
   * passes the branch and merged: Approve & merge holds the card it read before the board marked it Merged.
   */
  function cleanupLeftInput(folder: string, item: BoardItem, runs: RecordedRun[], known?: { branch: string | null; merged: boolean }): CleanupLeftInput {
    return {
      repoRoot: dirname(folder),
      teamFolder: folder,
      taskIds: cardTaskIds(item, [...fullItems.values()], runs, teamState?.config.renamed),
      branch: known?.branch ?? item.branch,
      merged: known?.merged ?? item.state === 'merged'
    }
  }

  /**
   * Whether the card still holds something a cleanup keeps: an open session, and on Merged its worktree or branch.
   * `known`: a caller that read the card before the board wrote the verdict it is finishing.
   */
  async function leftAfterCleanup(folder: string, item: BoardItem, known?: { branch: string | null; merged: boolean }): Promise<boolean> {
    const input = cleanupLeftInput(folder, item, await readRuns(folder), known)
    return Boolean(await cleanupLeft(cleanupDeps(), input).catch(() => null))
  }

  /**
   * After each refresh: an Under Review card whose own branch (orchestra/...) git shows merged into the branch it was
   * made from (outsideMerge) gets the Merged verdict, naming the merge commit, and the Merged cleanup, under its lock.
   * A card whose history already holds a landing is the board's own merge whose Merged mark failed. It gets the
   * board's Merged line, the updated Merge section and the same Done notice as Approve & merge.
   * It never merges or pushes. A failed check is tried again on the next timed refresh or a person's refresh.
   */
  async function finishMergedCards(folder: string): Promise<void> {
    // A card whose Approve & merge runs now, cleanup included, is finished by that run: waiting for its lock would hold
    // every later step of the pass (other cards' starts and queued starts, the lead's runs, the inbox import) behind it.
    const candidates = [...fullItems.values()].filter((item) =>
      checksOutsideMerge(item) && !mergeCheckTried.has(item.key) && !merging.has(`${folder}|${item.key}`))
    if (!candidates.length) return
    const repoRoot = dirname(folder)
    // Orca's worktrees (for a branch's baseRef) are read once a pass, and only for a branch git shows in another one.
    let rows: ReturnType<typeof worktreeRows> | null = null
    const baseOf = async (branch: string | null) => taskBase(await (rows ??= worktreeRows(cleanupDeps().orca)), repoRoot, branch)
    let finished = false
    for (const seen of candidates) {
      if (stopped) return
      try {
        const found = await outsideMerge(gitCall, { repoRoot, branch: seen.branch, base: () => baseOf(seen.branch) })
        if (!found) continue
        const message = await onCard(seen.key, 'merged', seen, async (item, lock) => {
          // A person's move while this waited for the lock (a new round, a verdict) wins.
          if (item.column !== 'Under Review' || item.branch !== seen.branch) return null
          // A saved landing identifies the board's own merge. A failed read leaves the verdict for the next refresh.
          const file = historyFile(folder, lock.key)
          const history = file ? await readHistoryForWrite(file, lock.key) : null
          const landed = Boolean(history?.landing)
          if (landed) await recordBoardMerge(folder, lock.key, found)
          else await recordOutsideMerge(folder, lock.key, found)
          const cleaned = await cleanUpCardResult(folder, item, lock.key, true)
          if (landed) {
            const left = await leftAfterCleanup(folder, item, { branch: item.branch, merged: true })
            // A cleanup held by a lead's run is logged by finishWaitingCleanups once it runs.
            await cleanedAfterMerge(folder, item, cleaned.message, cleaned.result, { left, logCleanup: !cleaned.waits })
            return { key: `done:${item.taskId ?? item.key}`, body: mergedDoneBody(item.title, found.base, found.merge, cleaned.message) }
          }
          const after = cleaned.message
          return { key: `done:${item.taskId ?? item.key}`, body: `"${item.title}" is Done · Merged: ${found.branch} was merged into ${found.base} outside the board (${found.merge}).${after ? ` ${after}` : ''}` }
        })
        if (!message) continue
        finished = true
        await notify(folder, { ...message, kind: 'done', title: 'Done · Merged', tone: 'success' })
      } catch (error) {
        mergeCheckTried.add(seen.key)
        orca.log(`The merge check of "${seen.title}" failed: ${errorMessage(error)}`)
      }
    }
    if (finished) void load(true)
  }

  /** Each card's last Approve & merge (src/merge.ts), kept across reloads. */
  const mergeViews = new MergeViews(orca.storage as never, (message) => orca.log(message))
  /** Approve & merge runs now, by `<team folder>|<card key>`, including failed runs removing their worktrees. */
  const merging = new Map<string, MergeRun>()
  /** The temporary worktrees of checks running now: the sweep leaves them. */
  const checkWorktrees = new Set<string>()
  /** Team folders whose leftover temporary worktrees were swept since the worker started. */
  const swept = new Set<string>()
  /** git for the merge's slow steps: a worktree checkout or a merge in a large repository. */
  const slowGit = gitCallWithin(10 * 60_000)
  disposers.push(() => {
    for (const run of merging.values()) run.controller.abort()
  })

  /** The landing running now in each repository: one at a time, so a merge never lands on a base its checks did not see. */
  const landings = new Map<string, Promise<unknown>>()
  /** The merge commits Approve & merge made in each repository this activation, also before its Merge section is saved. */
  const landedMerges = new Map<string, Set<string>>()
  function landingIn<T>(repoRoot: string, job: () => Promise<T>): Promise<T> {
    const id = repoRoot.toLowerCase()
    const next = (landings.get(id) ?? Promise.resolve()).catch(() => undefined).then(job)
    const settled = next.catch(() => undefined)
    landings.set(id, settled)
    void settled.then(() => {
      if (landings.get(id) === settled) landings.delete(id)
    })
    return next
  }

  /** Team folders whose stopped checks were told in this activation: the event log's own keys cover a reload, the plugin log's line does not. */
  const stoppedTold = new Set<string>()

  /**
   * A stored Approve & merge that the start turned failed because the board stopped while its checks ran (interrupted),
   * told once: its failure line in the event log and one plugin-log line naming the cards. Runs once the board has read
   * the folder, so the line carries the card's title, spec, round and worker as the other Merge lines do.
   */
  async function tellStoppedChecks(folder: string): Promise<void> {
    if (stoppedTold.has(folder)) return
    const stopped = await mergeViews.stoppedChecks(folder)
    if (!stopped.length) return
    stoppedTold.add(folder)
    await events.write(folder, stopped.map((view) => stoppedCheckDraft(view, mergeCard(view.key, fullItems.get(view.key)))))
    orca.log(`Approve & merge stopped while the checks ran, so nothing was merged; Approve & merge runs them again: ${stopped.map((view) => fullItems.get(view.key)?.title ?? view.key).join(', ')}`)
  }

  /** Keeps a card's Merge section and shows it in every open editor. */
  function publishMerge(folder: string, view: MergeView): void {
    const copy: MergeView = { ...view, steps: view.steps.map((entry) => ({ ...entry })), conflicts: [...view.conflicts], updatedAt: new Date().toISOString() }
    // What changed in the section goes to the event log, against the section as it was.
    const before = mergeViews.current(folder).find((entry) => entry.key === view.key) ?? null
    const drafts = mergeDrafts(before, copy, mergeCard(view.key, fullItems.get(view.key)), copy.updatedAt)
    if (drafts.length) void detached(events.write(folder, drafts))
    void mergeViews.set(folder, copy)
    orca.panels.post('merge.changed', copy)
  }

  const emptyView = (key: string, branch: string | null): MergeView => ({
    key,
    phase: 'ready',
    base: null,
    branch,
    commit: null,
    totals: null,
    steps: [],
    conflicts: [],
    message: null,
    merge: null,
    cleanup: null,
    cleanupLeft: false,
    resolver: null,
    updatedAt: new Date().toISOString()
  })

  /** The review of the card's current round, as the board last read it (its report subject holds the verdict). */
  const roundReview = (item: BoardItem) => (item.reviewer ? (fullItems.get(item.reviewer.key) ?? null) : null)
  /** Settings → Decisions → Review rounds, as the board last read team.json. */
  const reviewRounds = () => teamState?.config.board.reviewRounds ?? DEFAULT_BOARD.reviewRounds
  /** Why the card is not ready for Approve & merge, or null (mergeBlocker), with the team's review rounds. */
  const mergeBlockerOf = (item: BoardItem) => mergeBlocker(item, roundReview(item), reviewRounds())

  /**
   * A card's Merge section. A Merged card shows what Approve & merge saved in its history. A final card (mergeBlocker)
   * shows its base, commit and totals as git has them now, with the last click's steps; steps from a click on another
   * commit are dropped (the branch moved since), apart from a resolver's. Null for any other card.
   */
  async function mergeView(folder: string, item: BoardItem): Promise<MergeView | null> {
    const stored = await mergeViews.get(folder, item.key)
    if (item.column === 'Done') {
      if (item.state !== 'merged') return null
      return (await readCardHistory(folder, item.key))?.landing ?? (stored?.phase === 'merged' ? stored : null)
    }
    if (stored?.phase === 'merged') return stored
    if (mergeBlockerOf(item)) return null
    const repoRoot = dirname(folder)
    const branch = item.branch as string
    const view = emptyView(item.key, branch)
    view.base = taskBase(await worktreeRows(cleanupDeps().orca).catch(() => []), repoRoot, branch)
    if (!view.base) view.message = 'The board cannot tell which branch this task was made from.'
    else {
      try {
        const commit = await readTaskCommit(gitCall, repoRoot, branch, view.base)
        view.commit = { hash: commit.tip, subject: commit.subject, body: commit.body, count: commit.count }
        view.totals = commit.totals
      } catch (error) {
        view.message = errorMessage(error)
      }
    }
    if (!stored) return view
    const unreportedTip = stored.phase === 'conflict' ? stored.resolver?.unreportedTip : undefined
    const kept = unreportedTip
      ? unreportedTip === view.commit?.hash
      : stored.phase === 'checking' || stored.phase === 'resolving' || stored.phase === 'resolved' || stored.commit?.hash === view.commit?.hash
    if (!kept) return view
    // A resolver that is gone without a report ends: the card is back at its conflict.
    let current = stored
    if (stored.phase === 'resolving' && stored.resolver && (await resolverState(folder, stored)) === 'gone') {
      await endGoneResolver(folder, stored)
      current = (await mergeViews.get(folder, item.key)) ?? stored
    }
    return { ...current, base: view.base ?? current.base, commit: view.commit ?? current.commit, totals: view.totals ?? current.totals }
  }

  orca.panels.handle('task.mergeStatus', async (input) => {
    if (!fullItems.size) await load(false)
    const item = fullItems.get(String(input?.key ?? ''))
    const folder = await teamFolder()
    if (!item || !folder) return { view: null }
    try {
      return { view: await mergeView(folder, item) }
    } catch (error) {
      throw asHostError(error)
    }
  })

  /**
   * Approve & merge. Every click checks again, against the base as it is now: the landing shape, a merge into a
   * temporary worktree of the base (a conflict stops there), then the project's checks in it. The request answers
   * once the run started; `merge.changed` brings each step. Nothing is merged unless all pass (landCard).
   */
  orca.panels.handle('task.merge', async (input) => {
    const key = String(input?.key ?? '')
    const deadline = performance.now() + mergeTiming.cleanupWaitMs
    let retryFolder: string | undefined
    for (;;) {
      const seen = await currentItem(key)
      const folder = await requireFolder()
      if (retryFolder && folder !== retryFolder) throw codedError('invalid_params', 'The team folder changed while Approve & merge was waiting. Try again.')
      const id = `${folder}|${seen.key}`
      const active = merging.get(id)
      if (active) {
        if (!active.cleaning) throw codedError('invalid_params', `Approve & merge of "${seen.title}" is running already.`)
        await waitForMergeCleanup(active.done, deadline)
        retryFolder = folder
        continue
      }
      const blocker = mergeBlockerOf(seen)
      if (blocker) throw codedError('invalid_params', `"${seen.title}" is not ready to merge. ${blocker}`)
      let stored = await mergeViews.get(folder, seen.key)
      if (stored?.phase === 'resolving' && stored.resolver) {
        const state = await resolverState(folder, stored)
        if (state !== 'gone') throw codedError('invalid_params', `${stored.resolver.name} is resolving the conflicts of "${seen.title}". Approve & merge once they report, or stop them.`)
        await endGoneResolver(folder, stored)
        stored = await mergeViews.get(folder, seen.key)
      }
      if (stopped) throw codedError('action_failed', 'The board stopped before Approve & merge could start.')
      const run: MergeRun = { controller: new AbortController(), cleaning: false, landing: false, liveError: false, done: Promise.resolve() }
      // The readiness checks yield, so another click can take the lock before this one is ready.
      if (merging.has(id)) continue
      merging.set(id, run)
      const resolver = stored?.resolver ? { ...stored.resolver } : null
      if (resolver) delete resolver.unreportedTip
      const view: MergeView = { ...emptyView(seen.key, seen.branch), phase: 'checking', resolver }
      publishMerge(folder, view)
      run.done = checkAndLand(folder, seen, view, run)
        .catch((error: unknown) => {
          // The stop that cut off the checks wrote nothing; the next start tells its stored section. An error the run
          // threw while it was not stopped is its own news, even when the stop lands during the cleanup, and a run
          // already merging into the team's checkout is not aborted, so whatever it says is true and is told.
          if (run.controller.signal.aborted && !run.landing && !run.liveError) return
          for (const entry of view.steps) if (entry.state === 'running' || entry.state === 'pending') entry.state = entry.state === 'running' ? 'failed' : 'skipped'
          publishMerge(folder, { ...view, phase: 'failed', message: `Nothing was merged: ${errorMessage(error)}` })
        })
        .finally(() => {
          if (merging.get(id) === run) merging.delete(id)
        })
      void detached(run.done)
      return { view }
    }
  })

  async function waitForMergeCleanup(done: Promise<void>, deadline: number): Promise<void> {
    const timeout = () => codedError('invalid_params', 'The last run is still removing its temporary worktree. Try again in a moment.')
    const remaining = deadline - performance.now()
    if (remaining <= 0) throw timeout()
    let timer: ReturnType<typeof setTimeout> | undefined
    const expires = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeout()), remaining)
    })
    try {
      await Promise.race([done, expires])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Stop the resolver: the person ends a conflict resolver that has not reported (it paused, hangs or died). Its
   * dispatch is stopped (when the board knows it); once it is stopped, the rebase or merge it left in the middle in
   * the task's worktree is aborted. The card is back at its conflict and names any unreported branch tip.
   */
  orca.panels.handle('task.stopResolve', (input) => cards.request(String(input?.key ?? ''), async (request) => {
    const seen = await currentItem(request)
    return cardCall(request, seen, 'stop resolver', async (item, _lock, folder) => {
      const stored = await mergeViews.get(folder, item.key)
      if (stored?.phase !== 'resolving' || !stored.resolver) throw codedError('invalid_params', `No agent is resolving the conflicts of "${item.title}".`)
      const { name, dispatchId } = stored.resolver
      // A stop that returns proves the worker is stopped (stopDispatch throws otherwise); without a dispatch, Orca's task list says.
      if (dispatchId) await stopDispatch(dispatchId)
      const runs = !dispatchId && (await resolverState(folder, stored)) === 'runs'
      const { message, ...resolverChange } = runs
        ? { message: ` Orca may still show ${name} running, so the task's worktree was left untouched.` }
        : await restoreAfterResolver(folder, stored)
      const view: MergeView = {
        ...stored,
        phase: 'conflict',
        resolver: { ...stored.resolver, ...resolverChange, pausedAt: null, waiting: false, resets: null, resetAt: null },
        message: `${name} was stopped before it reported.${withSentenceStop(message)} Resolve the conflicts again, or click Approve & merge to check ${stored.base ?? 'the base'} again.`
      }
      publishMerge(folder, view)
      return { message: `${name} stopped resolving the conflicts of "${item.title}".`, view }
    })
  }))

  /** The environment of a check: the board's, without Electron's Node switch, plus where the merge goes. */
  function checkEnv(repoRoot: string, base: string, branch: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...childEnv(process.env), CI: '1', ORCHESTRA_CHECKOUT: repoRoot, ORCHESTRA_BASE: base, ORCHESTRA_BRANCH: branch }
    delete env.ELECTRON_RUN_AS_NODE
    return env
  }

  /** Approve & merge's run (see task.merge): it fills `view` and shows each change. */
  async function checkAndLand(folder: string, seen: BoardItem, view: MergeView, run: MergeRun): Promise<void> {
    const { signal } = run.controller
    // A stop that cut off the checks writes nothing, including a publish still to come from work its abort did not
    // stop (the trial merge's). The stored section stays as last saved, and the next start tells it once.
    const show = () => {
      if (!signal.aborted) publishMerge(folder, view)
    }
    const refuse = (message: string) => {
      Object.assign(view, { phase: 'failed', message })
      show()
    }
    const repoRoot = dirname(folder)
    const branch = seen.branch as string
    const rows = await worktreeRows(cleanupDeps().orca)
    const base = taskBase(rows, repoRoot, branch)
    if (!base) return refuse('Nothing was merged: the board cannot tell which branch this task was made from.')
    const commit = await readTaskCommit(gitCall, repoRoot, branch, base)
    Object.assign(view, { base, commit: { hash: commit.tip, subject: commit.subject, body: commit.body, count: commit.count }, totals: commit.totals })
    show()
    const worktree = findTaskWorktree(rows, repoRoot, branch)?.path ?? null
    view.steps = await shapeSteps(gitCall, { commit, base, worktree, checkout: { root: repoRoot, uncommitted: () => uncommittedEntries(repoRoot, folder) } })
    const failed = view.steps.filter((entry) => entry.state === 'failed')
    if (failed.length) return refuse(`Nothing was merged: ${failed.map((entry) => `${entry.name.toLowerCase()} failed (${entry.detail.replace(/\.$/, '')})`).join('; ')}.`)
    show()

    const trial = mergeStep('trial', `Merges cleanly with ${base}`)
    view.steps.push(trial)
    trial.state = 'running'
    show()
    const started = Date.now()
    const temp = await openCheckWorktree(slowGit, { repoRoot, specName: specPathOf(folder, seen.key).name, baseTip: commit.baseTip })
    checkWorktrees.add(temp.path)
    try {
      const { conflicts } = await trialMerge(slowGit, temp.path, commit.tip)
      trial.ms = Date.now() - started
      if (conflicts.length) {
        Object.assign(trial, { name: `Conflicts with ${base}`, state: 'failed', detail: `${conflicts.length} ${conflicts.length === 1 ? 'file conflicts' : 'files conflict'} with ${base}.` })
        Object.assign(view, { phase: 'conflict', conflicts, message: `${branch} conflicts with ${base}, so nothing was merged.` })
        return show()
      }
      Object.assign(trial, { state: 'passed', detail: `Tried in a temporary worktree of ${base} at ${commit.baseTip.slice(0, 7)}: no conflicts.` })
      const config = await readConfig(folder)
      const { checkMinutes } = config.board
      const checks = await discoverChecks(gitCall, temp.path, config.board.checks, orcaCandidates()[0])
      const steps = checks.map((check) => mergeStep('check', check.name, check.command, check.worker ?? true))
      view.steps.push(...steps)
      show()
      const env = checkEnv(repoRoot, base, branch)
      for (const [index, check] of checks.entries()) {
        const entry = steps[index]
        // The stop cut off the checks: it writes nothing for them. The stored section stays as last saved, and the
        // next start tells it the way an Orca restart does (the stop's own line, once).
        if (signal.aborted) return
        entry.state = 'running'
        show()
        const at = Date.now()
        const result = await runCheck(check.command, join(temp.path, check.cwd), env, checkMinutes * 60_000, signal)
        // A result read while the run was not aborted is news, even when the stop comes right after it. A killed
        // check is the stop's doing, not a failure: the stop writes nothing for it.
        if (signal.aborted) return
        entry.ms = Date.now() - at
        const exceededLimit = result.timedOut && (result.held || result.stopped)
        if (result.code === 0 && !exceededLimit) {
          entry.state = 'passed'
          continue
        }
        const why = checkFailureDetail(result, checkMinutes)
        Object.assign(entry, { state: 'failed', detail: why, output: result.output, ...(result.failing && !exceededLimit ? { failing: result.failing.block } : {}) })
        for (const rest of steps.slice(index + 1)) rest.state = 'skipped'
        return refuse(`${check.name} failed (\`${check.command}\`), so nothing was merged.`)
      }
    } catch (error) {
      // Note whether the run was still live when it threw, before the cleanup below can be cut off by the stop: an
      // error thrown after the stop stays unwritten.
      run.liveError = !signal.aborted
      throw error
    } finally {
      run.cleaning = view.phase === 'failed' || view.phase === 'conflict'
      if (beforeCheckWorktreeRemoval) await beforeCheckWorktreeRemoval(temp.path)
      const left = await closeCheckWorktree(slowGit, repoRoot, temp)
      checkWorktrees.delete(temp.path)
      if (left) orca.log(left)
    }
    // A stop that lands during the worktree's removal ends the run here, unwritten: the next start tells the stored
    // section as a stopped run.
    if (signal.aborted) return
    // Every check passed: from here the run merges into the checkout, which the stop does not abort, so everything it
    // writes is true and is told.
    run.landing = true
    await landCard(folder, seen, view, commit)
  }

  /**
   * Every check passed: under the card's lock, with the card read again (a person may have sent it back meanwhile),
   * the merge into the team's checkout (landBranch), then the same path to Done as a merge made outside the board:
   * the Merged verdict, the History entry and the cleanup. The Merge section is saved with the card's history first,
   * so it stays once the cleanup deleted the branch.
   */
  async function landCard(folder: string, seen: BoardItem, view: MergeView, commit: TaskCommit): Promise<void> {
    const repoRoot = dirname(folder)
    const branch = seen.branch as string
    const base = view.base as string
    const land = mergeStep('land', `Merge into ${base}`)
    view.steps.push(land)
    land.state = 'running'
    publishMerge(folder, view)
    const done = await onCard(seen.key, 'merge', undefined, async (item, lock) => {
      const blocker = mergeBlockerOf(item)
      if (blocker || item.branch !== branch) throw new Error(`"${item.title}" changed while the checks ran. ${blocker ?? ''}`.trim())
      const problem = await checkoutProblem(repoRoot, base, await checkoutBranch(gitCall, repoRoot), await uncommittedEntries(repoRoot, folder))
      if (problem) {
        // The land step is in `view.steps` by reference: the catch that ends the run publishes this with it.
        Object.assign(land, { state: 'failed', detail: problem.detail, checkout: problem.checkout })
        throw new Error(`the team's checkout is not ready now: ${problem.detail}`)
      }
      const message = mergeMessage(branch, mergeReason(item))
      // Making the branch one commit drops the earlier rounds' commits from it: each round's are saved first.
      if (commit.count > 1) await saveCardHistory(folder, item, { repoRoot, branch })
      const landed = await landingIn(repoRoot, async () => {
        const landed = await landBranch(slowGit, { repoRoot, scratchDir: join(folder, 'state'), branch, base, commit, message })
        // The merge commit is made, its Merge section is saved just below: kept here too, so a comparison in this checkout
        // never reads the board's own merge as the run's move.
        const key = repoRoot.toLowerCase()
        landedMerges.set(key, (landedMerges.get(key) ?? new Set()).add(landed.merge))
        return landed
      })
      const keep = (next: MergeView) => writeLanding(folder, item, branch, next).catch((error: unknown) => orca.log(`The Merge section of "${item.title}" was not saved with its history: ${errorMessage(error)}`))
      const squashed = landed.landed !== commit.tip ? ` The ${commit.count} commits landed as one, ${landed.landed.slice(0, 7)}.` : ''
      let short = landed.merge.slice(0, 7)
      Object.assign(land, { state: 'passed', detail: `Merge commit ${short} in the team's checkout (git merge --no-ff).${squashed}` })
      const merge = { hash: landed.merge, at: new Date().toISOString() }
      const merged: MergeView = {
        ...view,
        phase: 'merged',
        message: null,
        commit: view.commit ? { ...view.commit, hash: landed.landed, count: 1 } : null,
        merge,
        steps: view.steps.map((entry) => ({ ...entry }))
      }
      // A read can show Done as soon as the verdict is saved. Give watch the merge commit first.
      await events.write(folder, [mergedDraft(mergeCard(item.key, item), base, merge.hash, merge.at)])
      // Saved before the merge is marked under ## Review: an answer run that ends here never reads HEAD moved without
      // the merge that moved it. A write that fails leaves the hash to this activation (landedMerges) either way.
      await keep(merged)
      // The merge is in the base now: whatever fails after it says so, and never that nothing was merged.
      try {
        short = (await gitCall(['rev-parse', '--short', landed.merge], repoRoot)).trim() || short
        await recordBoardMerge(folder, lock.key, { branch, base, merge: short })
      } catch (error) {
        const failed: MergeView = { ...merged, message: `Merged into ${base} as ${short}, but the board could not mark the card Merged: ${errorMessage(error)} The next refresh finds the merge and finishes the card.` }
        await keep(failed)
        return { final: failed, title: item.title, short, doneKey: `done:${item.taskId ?? item.key}` }
      }
      const after = await cleanUpCardResult(folder, item, lock.key, true)
      const runs = await readRuns(folder)
      const left = await cleanupLeft(cleanupDeps(), cleanupLeftInput(folder, item, runs, { branch, merged: true })).catch(() => null)
      const final: MergeView = { ...merged, cleanup: after.message || null, cleanupLeft: Boolean(left), cleanupResult: after.result }
      await keep(final)
      return { final, title: item.title, short, doneKey: `done:${item.taskId ?? item.key}` }
    })
    publishMerge(folder, done.final)
    // The card's history holds the section now; the plugin storage keeps only cards not merged yet.
    if ((await readCardHistory(folder, seen.key))?.landing) await mergeViews.delete(folder, seen.key)
    if (done.final.message) notice(`"${done.title}": ${done.final.message}`, 'warning')
    // The same key as a merge found outside the board and a Merged verdict, so the card is told Done once.
    else await notify(folder, { key: done.doneKey, kind: 'done', title: 'Done · Merged', body: mergedDoneBody(done.title, base, done.short, done.final.cleanup), tone: 'success' })
    if (done.final.cleanup) orca.log(`The cleanup after "${done.title}" merged: ${done.final.cleanup}`)
    void load(true)
  }

  /**
   * What the merge commit's body says: the task, the first lines of its latest report, the review's verdict and, for a
   * held rework (roundsUsedHold), the review it reworked with that review's round and the hold's own line. That review
   * is the one the hold names, since the board did not review the merged round again: it has none of its own.
   */
  function mergeReason(item: BoardItem): MergeReason {
    const agents = teamState?.config.agents ?? []
    const hold = roundsUsedHold(item, reviewRounds(), agents, teamState?.config.renamed)
    const review = hold ? reviewOfRound(item, fullItems.values(), hold.reviewed, teamState?.config.renamed) : item.reviewer?.round === roundNumber(item) ? roundReview(item) : null
    const verdict = reviewVerdict(review?.report?.subject)
    return {
      title: item.title,
      report: item.report ? { subject: item.report.subject, body: item.report.body } : null,
      review: review && verdict
        ? {
            verdict: VERDICT_LABEL[verdict],
            reviewer: findAgent(review.persona, agents, teamState?.config.renamed)?.name ?? review.persona,
            subject: review.report?.subject ?? null,
            ...(hold ? { round: hold.reviewed } : {})
          }
        : null,
      hold: hold ? roundsHoldMergeText(hold) : null
    }
  }

  /**
   * Resolve conflicts: after Approve & merge found a conflict, starts the agent Settings → Board names (the task's
   * worker by default) in the task's worktree, on the board's Run, with the resolve brief (src/merge.ts). A rebase or
   * merge an earlier resolver of the card left in the middle there is aborted first, once that resolver no longer runs;
   * one with no resolver recorded (the person's own) is left alone, and the start refused. Its spec is kept in
   * state/resolve/, not tasks/, so it is no card; its run is recorded under the card, so the cleanup closes it. The
   * person's note from View conflicts goes into the brief; one over RESOLVE_NOTE_LIMIT is refused before anything starts.
   */
  orca.panels.handle('task.resolve', async (input) => {
    const given = resolveNote(input?.note)
    if ('refused' in given) throw codedError('invalid_params', given.refused)
    return cards.request(String(input?.key ?? ''), async (request) => {
      const seen = await currentItem(request)
      return cardCall(request, seen, 'resolve', async (item, lock, folder) => {
        const stored = await mergeViews.get(folder, item.key)
        if (stored?.phase !== 'conflict') throw codedError('invalid_params', `Approve & merge found no conflict on "${item.title}" to resolve. Click Approve & merge first.`)
        const blocker = mergeBlockerOf(item)
        if (blocker) throw codedError('invalid_params', `"${item.title}" is not ready to merge. ${blocker}`)
        const config = await readConfig(folder)
        const agentId = config.board.resolver ?? item.persona
        const agent = findAgent(agentId, config.agents, config.renamed)
        if (!agent) throw codedError('invalid_params', `There is no agent "${agentId}" to resolve the conflicts. Pick one in Settings → Board.`)
        if (!agent.active || !agent.agent) throw codedError('invalid_params', `${agent.name} cannot be started (inactive, or no agent CLI). Pick another in Settings → Board.`)
        // A resolver that still runs holds the card at `resolving`, refused above: a card at its conflict has a resolver
        // the board stopped, saw gone or heard report, so what it left in the task's worktree may be aborted.
        const repoRoot = dirname(folder)
        const branch = item.branch as string
        let restored: string | null = null
        const taskWorktree = await taskWorktreeOf(repoRoot, branch)
        const left = taskWorktree ? await worktreeOperation(gitCall, taskWorktree) : null
        if (taskWorktree && left) {
          if (!stored.resolver) throw codedError('invalid_params', `The task's worktree is in the middle of ${left}: finish or abort it first.`)
          const undone = await restoreTaskWorktree(gitCall, taskWorktree).catch((error: unknown) => {
            throw codedError('action_failed', `The task's worktree is in the middle of ${left}, and the board could not abort it: ${errorMessage(error)}`)
          })
          restored = `The task's worktree was left in the middle of ${undone ?? left} by an earlier resolver that no longer runs: the board aborted it, so the worktree is back at the reviewed commit.`
          orca.log(`"${item.title}": ${restored}`)
        }
        const name = specPathOf(folder, lock.key).name
        const specPath = join(folder, 'state', 'resolve', `${name}-${Date.now()}.md`)
        const brief = resolveBrief({
          title: item.title,
          specFile: item.specFile as string,
          specPath: join(folder, item.specFile as string),
          branch,
          base: stored.base ?? 'the base branch',
          conflicts: stored.conflicts,
          checks: await discoverChecks(gitCall, repoRoot, config.board.checks, orcaCandidates()[0]).catch(() => []),
          reviewSpecs: reviewTasksOf(item, [...fullItems.values()], config.renamed).map((review) => join(folder, review.specFile as string)),
          checkout: repoRoot,
          note: given.note
        })
        await mkdir(dirname(specPath), { recursive: true })
        await writeSpecWhole(specPath, joinSpec(await promptHead(folder, agent), brief))
        const home = await boardHome(folder)
        refuseIfStopped(item.title)
        const worktree = worktreeSelector(branch, repoRoot)
        const started = await whileStarting(lock.key, async () => {
          const run = await startWorker(childEnv(process.env), { agent, specPath, title: `Resolve conflicts — ${item.title}`, worktree, home })
          const { model, effort } = launchSettings(agent)
          await recordRun(folder, { ...run, key: lock.key, agent: agent.id, kind: 'resolve', worktree, model, effort })
          return run
        })
        const resolver = { agent: agent.id, name: agent.name, taskId: started.taskId, dispatchId: started.dispatchId, startedAt: new Date().toISOString(), report: null, restored }
        const view: MergeView = { ...stored, phase: 'resolving', message: null, resolver }
        publishMerge(folder, view)
        return { message: `${agent.name} is resolving the conflicts of "${item.title}" in its worktree (Orca task ${started.taskId}).${restored ? ` ${restored}` : ''}`, view }
      })
    })
  })

  /**
   * View conflicts: the conflict between the card's base and its branch as they are now, computed with git merge-tree
   * in the repository (no ref, index or worktree changes), while the Merge section is at a conflict or a resolver
   * works on one. git's failures come back as the answer's `failed`, so the dialog shows them.
   */
  orca.panels.handle('task.conflicts', async (input) => {
    const { item, repoRoot, folder } = await diffCard(input?.key)
    const stored = await mergeViews.get(folder, item.key)
    if ((stored?.phase !== 'conflict' && stored?.phase !== 'resolving') || !stored.conflicts.length) {
      throw codedError('invalid_params', `Approve & merge found no conflict on "${item.title}". Click Approve & merge first.`)
    }
    const base = safeBranch(stored.base)
    const branch = safeBranch(item.branch)
    if (!base || !branch) throw codedError('action_failed', `The board cannot tell which branches of "${item.title}" to compare.`)
    const path = typeof input?.path === 'string' ? safeTreePath(input.path) : null
    if (input?.path !== undefined && !path) throw codedError('invalid_params', 'path must be a file of the repository.')
    return { conflicts: await readConflicts(runGit, repoRoot, base, branch, path) }
  })

  /** The task's own worktree, as Orca lists it; null when it has none. */
  async function taskWorktreeOf(repoRoot: string, branch: string): Promise<string | null> {
    return findTaskWorktree(await worktreeRows(cleanupDeps().orca), repoRoot, branch)?.path ?? null
  }

  /**
   * Where the card's conflict resolver is: `runs` (Orca lists its task unfinished and does not say its worker exited,
   * or Orca could not say), `reported` (its task is finished: its report settles the card), or `gone` (Orca says its
   * worker exited, or its task was cancelled or is no longer listed, or is blocked with its worker stopped, failed or
   * abandoned, with no report).
   */
  async function resolverState(folder: string, view: MergeView): Promise<'runs' | 'reported' | 'gone'> {
    const taskId = view.resolver?.taskId
    const home = await readBoardHome(folder)
    if (!taskId || !home.runId) return 'gone'
    try {
      const task = (await boardRunTasks(folder, home.runId)).find((entry) => entry.id === taskId)
      if (!task || task.status === 'cancelled') return 'gone'
      if (['completed', 'failed'].includes(task.status ?? '')) return 'reported'
      const dispatchId = view.resolver?.dispatchId
      // Orca leaves a task blocked both after its worker stopped and while a live worker waits on a decision gate.
      if (task.status === 'blocked') return dispatchId && (await workerEnded(cleanupDeps().orca, dispatchId)) ? 'gone' : 'runs'
      return dispatchId && (await dispatchHealth(cleanupDeps().orca, dispatchId)).verdict === 'dead' ? 'gone' : 'runs'
    } catch {
      // Orca could not say: the resolver may be working. The person can stop it from the card (task.stopResolve).
      return 'runs'
    }
  }

  /**
   * Aborts an unfinished rebase or merge after a resolver ends, then checks the branch against the commit
   * Approve & merge checked. The message and any unreported tip belong to the saved conflict.
   * Called under the card's lock for a listed card so Resolve conflicts and Approve & merge wait for the abort and branch read.
   */
  async function restoreAfterResolver(folder: string, view: MergeView): Promise<{ message: string; unreportedTip?: string }> {
    const { branch, commit, resolver } = view
    if (!branch || !resolver) return { message: '' }
    const repoRoot = dirname(folder)
    let undone: string | null = null
    let message = ''
    try {
      const path = await taskWorktreeOf(repoRoot, branch)
      undone = path ? await restoreTaskWorktree(gitCall, path) : null
    } catch (error) {
      message = ` The board could not abort what it left in the task's worktree: ${errorMessage(error)}`
    }
    const abort = undone ? ` The board aborted ${undone} it left in the task's worktree` : ''
    if (commit) {
      try {
        // Read the same branch ref as readTaskCommit, even if the base is unavailable.
        const [tip, subject] = (await gitCall(['log', '-1', '--format=%H%x00%s', `refs/heads/${branch}^{commit}`, '--'], repoRoot)).trim().split('\0')
        if (tip !== commit.hash) {
          const prefix = withSentenceStop(abort || message)
          const label = subject ? `${tip.slice(0, 7)} (${subject})` : tip.slice(0, 7)
          return {
            unreportedTip: tip,
            message: `${prefix} ${branch} is now at ${label}. Approve & merge checked ${commit.hash.slice(0, 7)}, and ${resolver.name} did not report this change. View changes shows it, and Approve & merge checks it again.`
          }
        }
      } catch (error) {
        orca.log(`Could not read the tip of ${branch} after the resolver ended: ${errorMessage(error)}`)
      }
    }
    return { message: abort ? `${abort}, so the worktree is back at the reviewed commit.` : message }
  }

  /** The card's view again under its lock: the same resolver still resolving, or null when something else settled it meanwhile. */
  async function resolvingView(folder: string, key: string, taskId: string): Promise<MergeView | null> {
    const view = await mergeViews.get(folder, key)
    return view?.phase === 'resolving' && view.resolver?.taskId === taskId ? view : null
  }

  /** The card's lock, for a resolver's card the board may no longer list (then without it). */
  function onResolverCard<T>(key: string, label: string, job: () => Promise<T>): Promise<T> {
    const seen = fullItems.get(key)
    return seen ? onCard(key, label, seen, job) : job()
  }

  /** A resolver that is gone without a report: what it left in the task's worktree is aborted, and the card is back at its conflict. */
  async function endGoneResolver(folder: string, view: MergeView): Promise<void> {
    const taskId = view.resolver?.taskId as string
    const ended = await onResolverCard(view.key, 'resolver gone', async () => {
      const current = await resolvingView(folder, view.key, taskId)
      if (!current?.resolver || (await resolverState(folder, current)) !== 'gone') return null
      const { message, ...resolverChange } = await restoreAfterResolver(folder, current)
      const name = current.resolver.name
      const next: MergeView = {
        ...current,
        phase: 'conflict',
        resolver: { ...current.resolver, ...resolverChange, pausedAt: null, waiting: false, resets: null, resetAt: null },
        message: `${name} stopped without reporting.${withSentenceStop(message)} Resolve the conflicts again, or click Approve & merge to check ${current.base ?? 'the base'} again.`
      }
      publishMerge(folder, next)
      return { name, title: fullItems.get(view.key)?.title ?? view.key, message }
    })
    if (ended) notice(`${ended.name} stopped without reporting on "${ended.title}".${ended.message}`, 'warning')
  }

  /**
   * A resolver's report: the card is ready for Approve & merge again, or, when it failed, back at its conflict, with
   * what it left in the middle in the task's worktree aborted (a report means it no longer works there).
   */
  async function onResolverReport(folder: string, taskId: string, message: InboxMessage): Promise<boolean> {
    while (renaming) await renaming
    const found = (await mergeViews.all(folder)).find((entry) => entry.phase === 'resolving' && entry.resolver?.taskId === taskId)
    if (!found?.resolver) return false
    const report = clip((message.subject || message.body || '').trim() || '(no report)')
    const ok = messagePayload(message).outcome !== 'failed'
    const told = await onResolverCard(found.key, 'resolver report', async () => {
      const view = await resolvingView(folder, found.key, taskId)
      if (!view?.resolver) return null
      const resolver = { ...view.resolver, report, pausedAt: null, waiting: false, resets: null, resetAt: null }
      const title = fullItems.get(view.key)?.title ?? view.key
      if (ok) {
        publishMerge(folder, { ...view, phase: 'resolved', resolver, steps: [], conflicts: [], message: null })
        return { ok, text: `${resolver.name} resolved the conflicts of "${title}": ${withSentenceStop(report)} Approve & merge checks it again.` }
      }
      const { message, ...resolverChange } = await restoreAfterResolver(folder, view)
      const reason = message ? withSentenceStop(report) : report
      publishMerge(folder, { ...view, phase: 'conflict', resolver: { ...resolver, ...resolverChange }, message: `${resolver.name} could not resolve the conflicts: ${reason}${message}` })
      return { ok, text: `${resolver.name} could not resolve the conflicts of "${title}": ${reason}${message}` }
    })
    if (told) notice(told.text, told.ok ? 'success' : 'warning')
    return true
  }

  /**
   * A resolver's escalation: it ended a turn without reporting (or needs the person), or hit a usage limit. Its card
   * does not move; the Merge section shows it paused, with Continue and Stop. An escalation that asks for the person
   * makes the card wait for them at once, and so does a usage limit with no reset time; an idle turn only after 15
   * quiet minutes. A usage limit with a reset time pauses it without waiting: the board continues it after the reset
   * (resolverCheck), as it does a worker's. Returns true when it handles the escalation for a resolver still resolving conflicts.
   */
  async function onResolverEscalation(folder: string, message: InboxMessage): Promise<boolean> {
    while (renaming) await renaming
    const { taskId } = messagePayload(message)
    const view = taskId ? (await mergeViews.all(folder)).find((entry) => entry.phase === 'resolving' && entry.resolver?.taskId === taskId) : undefined
    if (!view?.resolver) return false
    const now = clock.now()
    const read = classifyEscalation(message, now)
    const name = view.resolver.name
    const title = fullItems.get(view.key)?.title ?? view.key
    const pausedAt = new Date(now).toISOString()
    if (read.kind === 'limit' && read.reset) {
      const resetAt = new Date(read.reset.at).toISOString()
      // A copy of the same limit the board already took, or continued the resolver for, changes nothing.
      if (view.resolver.resetAt === resetAt || (await sent.has(folder, resolveContinueKey(view.resolver.taskId, resetAt)))) return true
      orca.log(`${name} hit a usage limit of ${read.reset.text} while resolving the conflicts of "${title}"; the board continues it after the reset.`)
      // Orca can send the same limit more than once: it is told once per reset.
      await notify(folder, {
        key: `limit:${view.resolver.taskId}:${resetAt}`,
        kind: 'problems',
        title: 'Paused: usage limit',
        body: withSentenceStop(`${title}: ${name} hit a usage limit while resolving the conflicts; the board continues it after it resets ${read.reset.text}`),
        tone: 'warning'
      })
      publishMerge(folder, { ...view, resolver: { ...view.resolver, pausedAt, activeAt: null, waiting: false, resets: read.reset.text, resetAt } })
      slotFreed()
      return true
    }
    orca.log(`${name} ended a turn without reporting while resolving the conflicts of "${title}"; the Merge section shows it paused.`)
    if (read.kind !== 'idle') {
      const question = (message.subject || '').trim()
      notice(`${name} needs you while resolving the conflicts of "${title}": ${clip(question || 'needs you', 200)}`, 'warning')
      // The log has its question; the Merge section's own lines would read as an idle pause.
      await events.write(folder, [resolverAsks(mergeCard(view.key, fullItems.get(view.key)), view.resolver, pausedAt, question)])
    }
    publishMerge(folder, { ...view, resolver: { ...view.resolver, pausedAt, activeAt: null, waiting: read.kind !== 'idle', resets: null, resetAt: null } })
    slotFreed()
    return true
  }

  /**
   * A resolver paused at a usage limit: nothing before one minute after its reset (the 15-minute rule does not apply
   * yet), then one RESOLVE_CONTINUE_NOTE on its dispatch from the board's terminal, once per reset, and the pause goes.
   * A send that fails is tried again on the next check.
   */
  async function continueResolverAfterLimit(folder: string, view: MergeView, resolver: NonNullable<MergeView['resolver']>): Promise<boolean> {
    const resetAt = resolver.resetAt as string
    if (clock.now() < Date.parse(resetAt) + pauseTiming.continueAfterMs) return false
    const key = resolveContinueKey(resolver.taskId, resetAt)
    if (!(await sent.has(folder, key))) {
      if (!resolver.dispatchId) return false
      try {
        await sendResolveContinue(folder, resolver.dispatchId)
      } catch (error) {
        // Tried again on the next check.
        orca.log(`${resolver.name}'s conflict resolver was not continued after its usage limit: ${errorMessage(error)}`)
        return false
      }
      await sent.add(folder, [key])
      const title = fullItems.get(view.key)?.title ?? view.key
      notice(`${resolver.name}'s usage limit has reset: the board told it to continue resolving the conflicts of "${title}".`, 'success')
    }
    const current = await resolvingView(folder, view.key, resolver.taskId)
    if (!current?.resolver || current.resolver.resetAt !== resetAt) return false
    publishMerge(folder, { ...current, resolver: { ...current.resolver, pausedAt: null, activeAt: null, waiting: false, resets: null, resetAt: null } })
    return true
  }

  /**
   * Each minute, a resolver at work: one that is gone without a report ends (endGoneResolver). A paused one is
   * watched as a paused worker is (pausedActivity): Orca showing it working again, or a consult it asked still
   * running, clears the pause, and 15 minutes with no activity make the card wait for the person, told once. One
   * paused at a usage limit waits for its reset (continueResolverAfterLimit). True when what the board shows changed.
   */
  async function resolverCheck(folder: string, view: MergeView): Promise<boolean> {
    const resolver = view.resolver
    if (!resolver) return false
    const state = await resolverState(folder, view)
    if (state === 'gone') {
      await endGoneResolver(folder, view)
      return true
    }
    if (state !== 'runs' || !resolver.pausedAt) return false
    if (resolver.resetAt) return continueResolverAfterLimit(folder, view, resolver)
    if (!resolver.dispatchId) return false
    const now = clock.now()
    const activity = await pausedActivity(folder, { agent: resolver.name, taskId: resolver.taskId, dispatchId: resolver.dispatchId })
    if (!activity) return false
    const update = async (patch: Partial<NonNullable<MergeView['resolver']>>) => {
      const current = await resolvingView(folder, view.key, resolver.taskId)
      if (!current?.resolver || current.resolver.pausedAt !== resolver.pausedAt) return false
      publishMerge(folder, { ...current, resolver: { ...current.resolver, ...patch } })
      return true
    }
    if (activity !== 'quiet') {
      // Right after the turn ended, Orca may still show the turn itself: that is no sign of new work.
      if (activity === 'working' && !resolver.activeAt && now - Date.parse(resolver.pausedAt) < pauseTiming.graceMs) return false
      return (await update({ activeAt: new Date(now).toISOString(), waiting: false })) && Boolean(resolver.waiting)
    }
    const since = resolver.activeAt ?? resolver.pausedAt
    if (resolver.waiting || now - Date.parse(since) < pauseTiming.idleMs) return false
    if (!(await update({ waiting: true }))) return false
    const minutes = Math.round(pauseTiming.idleMs / 60_000)
    const title = fullItems.get(view.key)?.title ?? view.key
    await notify(folder, {
      key: `resolver-idle:${resolver.taskId}:${since}`,
      kind: 'problems',
      title: `${resolver.name} needs you`,
      body: `${title}: ${resolver.name} paused without reporting while resolving the conflicts, and has shown no activity for ${minutes} minute${minutes === 1 ? '' : 's'}. Continue or Stop it in the Merge section.`,
      tone: 'warning'
    })
    return true
  }

  /** Continue: tells a resolver that paused without reporting, on its dispatch from the board's terminal, to finish the rebase and report. */
  orca.panels.handle('task.continueResolve', (input) => cards.request(String(input?.key ?? ''), async (request) => {
    const seen = await currentItem(request)
    return cardCall(request, seen, 'continue resolver', async (item, _lock, folder) => {
      const stored = await mergeViews.get(folder, item.key)
      const resolver = stored?.phase === 'resolving' ? stored.resolver : null
      if (!stored || !resolver?.pausedAt || (resolver.activeAt && !resolver.waiting)) throw codedError('invalid_params', `No resolver of "${item.title}" is paused.`)
      if (!resolver.dispatchId) throw codedError('invalid_params', `Orca named no dispatch for ${resolver.name}, so the board cannot write to it. Stop it and resolve again.`)
      await sendResolveContinue(folder, resolver.dispatchId)
      const view: MergeView = { ...stored, resolver: { ...resolver, pausedAt: null, activeAt: null, waiting: false, resets: null, resetAt: null } }
      publishMerge(folder, view)
      return { message: `${resolver.name} was told to finish resolving the conflicts of "${item.title}" and report.`, view }
    })
  }))

  /** Once per team folder after the worker starts: the temporary worktrees of checks a stopped board left are removed. */
  async function sweepChecks(folder: string): Promise<void> {
    if (swept.has(folder)) return
    swept.add(folder)
    try {
      const removed = await sweepCheckWorktrees(slowGit, dirname(folder), checkWorktrees)
      if (removed.length) orca.log(`Removed the temporary worktrees of merge checks a stopped board left: ${removed.join(', ')}`)
    } catch (error) {
      orca.log(`The temporary worktrees of merge checks were not swept: ${errorMessage(error)}`)
    }
  }

  /**
   * The board Run's Orca tasks without those of removed cards (state/removed-tasks.json): Orca cannot delete a task, so a
   * removed card's task would otherwise count as a start of a new spec with the same title, or as a review of a round.
   */
  async function boardRunTasks(folder: string, runId: string): Promise<OrcaTaskRow[]> {
    const [tasks, removed] = await Promise.all([listRunTasks(childEnv(process.env), runId), removedTaskIds(folder)])
    return tasks.filter((task) => !removed.has(task.id))
  }

  /** The card as the board last saw it; actions refuse cards that are gone or changed state. */
  async function currentItem(target: string | CardRequest, seen?: BoardItem): Promise<BoardItem> {
    const before = typeof target === 'string' ? target : target.key
    const result = await load(true)
    // A board that did not load says nothing about the card, so this is not a change someone made.
    if (!result.ok) throw codedError('action_failed', 'The board could not be read, so nothing changed. The plugin log has the error.')
    const key = typeof target === 'string' ? target : target.key
    const item = fullItems.get(key)
    // The read may have listed the old spec just before it was renamed.
    if (!item && key !== before) return currentItem(target, seen)
    if (!item) throw seen ? staleCardError(seen) : changedError(codedError('invalid_params', `The card ${key} is no longer on the board.`))
    return item
  }

  /** The card under a tracked request's current key; undefined when the board has none (the caller words the refusal). */
  async function requestedItem(request: CardRequest): Promise<BoardItem | undefined> {
    const before = request.key
    const item = fullItems.get(before)
    if (item) return item
    await load(true)
    // The read may still list the old name while the request already followed the rename.
    if (!fullItems.get(request.key) && request.key !== before) return requestedItem(request)
    return fullItems.get(request.key)
  }

  /** The card under a key the removal holds a lock for; a read raced by its rename may still list the name before. */
  async function itemAt(key: string): Promise<BoardItem | undefined> {
    const item = fullItems.get(key)
    if (item) return item
    await load(true)
    return fullItems.get(key)
  }

  async function taskCall<T>(run: (folder: string) => Promise<T>): Promise<T> {
    try {
      const value = await run(await ensureFolder())
      await load(true)
      return value
    } catch (error) {
      throw asHostError(error)
    }
  }

  /** Every action that changes a card waits for the card's lock (see card-queue.ts). */
  const cards = new CardQueue()
  function withCardRequest<T>(target: string | CardRequest, run: (request: CardRequest) => Promise<T>): Promise<T> {
    return typeof target === 'string' ? cards.request(target, run) : run(target)
  }
  /**
   * Registers every card a request names before its first board read, so a rename that ends while the request waits
   * moves the request to the new name (CardQueue.reserve). `end` drops a registration no lock took.
   */
  function trackRequests(keys: readonly string[]): TrackedRequest[] {
    return [...new Set(keys)].map((key) => ({ key, ...cards.reserve(key) }))
  }
  /** An agent rename while it moves specs and their records. Card jobs and wait pruning wait for it. */
  let renaming: Promise<unknown> | null = null
  /** Incremented when a rename starts so a read can detect a rename that ran after it began. */
  let renameVersion = 0
  /** Renames still moving specs or records. The count drops before each rename's final read starts. */
  let activeRenames = 0
  /** The label of the board's own jobs on a card (inbox import, a card whose dependencies are Done) until they start it. */
  const AUTOMATIC = 'auto'

  /**
   * Runs `job` under the card's lock. Reuses `seen` when its read is known and no job on the card settled since
   * that read began. A wait or rename also makes the job read the card again under its current name.
   */
  function onCard<T>(key: string | CardRequest, label: string, seen: BoardItem | undefined, job: (item: BoardItem, lock: CardLock) => Promise<T>): Promise<T> {
    return cards.run(key, label, async (lock) => {
      // A rename moves spec files under every card: a job waits for it, then reads its card as the rename left it.
      const duringRename = renaming
      if (duringRename) await duringRename
      const sameCard = !lock.waited && !duringRename && seen?.key === lock.key ? seen : undefined
      const stamp = sameCard && cardReads.get(sameCard)
      if (sameCard && stamp !== undefined && !cards.settledAfter(lock.key, stamp)) return job(sameCard, lock)
      // currentItem reads the board again after now: a read already running may predate the job ahead of this one.
      return job(await currentItem(lock.key, sameCard), lock)
    })
  }

  /** A person's action on a card: under its lock, then a refresh so the board shows the result. */
  async function cardCall<T>(request: CardRequest, seen: BoardItem, label: string, job: (item: BoardItem, lock: CardLock, folder: string) => Promise<T>): Promise<T> {
    try {
      const value = await onCard(request, label, seen, async (item, lock) => job(item, lock, await requireFolder()))
      await load(true)
      return value
    } catch (error) {
      throw asHostError(error)
    }
  }

  /** An "already started" refusal; an automatic start only logs it, since another start got there first. */
  function startedError(message: string): Error {
    return Object.assign(codedError('invalid_params', message), { started: true })
  }

  /** Marks a refusal because someone changed the card (started, renamed, removed it) after the caller read it. */
  function changedError(error: Error): Error {
    return Object.assign(error, { changed: true })
  }

  function staleCardError(item: BoardItem): Error {
    return changedError(startedError(`"${item.title}" changed while this request waited (started or renamed). Refresh the board.`))
  }

  /** The card's spec text. A spec that is gone means the card the caller read is stale. */
  async function readCardSpec(folder: string, lock: CardLock, item: BoardItem): Promise<string> {
    try {
      return await readFile(specPathOf(folder, lock.key).file, 'utf8')
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ENOENT') throw error
      throw staleCardError(item)
    }
  }

  /**
   * The Orca tasks the board last saw blocked with their worker ended and no gate pending (board-read.ts, workerEnded),
   * every round of every card: Orca's own task list says only `blocked` for them, and the board handles them as failed.
   */
  function endedTasks(): Set<string> {
    const ended = new Set<string>()
    for (const item of fullItems.values()) {
      if (item.taskId && item.workerEnded) ended.add(item.taskId)
      for (const round of item.rounds ?? []) if (round.workerEnded) ended.add(round.taskId)
    }
    return ended
  }

  /** Refuses when the card's spec is in Orca already or was started lately (see earlierStart). */
  async function refuseIfStarted(folder: string, lock: CardLock, item: BoardItem, kind: 'start' | 'rework', tasks: OrcaTaskRow[], after = ''): Promise<void> {
    const specText = await readCardSpec(folder, lock, item)
    const reason = earlierStart({ kind, item, specText, keys: lock.names, runs: await readRuns(folder), tasks, ended: endedTasks(), now: Date.now() })
    if (reason) throw startedError(`"${item.title}" is already started: ${reason}.${after}`)
  }

  /** Assignee and priority change only before the start. Orca's task list is read when it can be; runs.json always. */
  async function refuseEditAfterStart(folder: string, lock: CardLock, item: BoardItem): Promise<void> {
    const editable = editableBeforeStart(item)
    if (!editable.ok) throw codedError('invalid_params', editable.reason)
    const home = await readBoardHome(folder)
    let tasks: OrcaTaskRow[] = []
    if (home.runId) {
      try {
        tasks = await boardRunTasks(folder, home.runId)
      } catch (error) {
        orca.log(`Orca's task list not read before changing ${lock.key}: ${errorMessage(error)}`)
      }
    }
    await refuseIfStarted(folder, lock, item, 'start', tasks, ' Orca keeps its own copy of the spec.')
  }

  /**
   * Puts the agent on the card when it is someone else's (renaming the spec), under the card's lock. `how` (how the
   * agent was picked) is kept in the card's history until the start; without it, a pick kept before stays.
   */
  async function assignCard(folder: string, config: TeamConfig, lock: CardLock, item: BoardItem, agentId: string, how?: PickHow): Promise<void> {
    if (item.persona !== agentId) await renameCard(folder, lock, (await assignSpec(folder, config, lock.key, agentId)).key, how ? pickNow(agentId, how) : null)
    else if (how) await keepAssignment(folder, lock.key, lock.key, pickNow(agentId, how))
  }

  /**
   * The card's history follows its spec renamed by an assign, and keeps how the agent was picked (null: not known,
   * or nobody is assigned now). A history that is not written is logged: the assign is done.
   */
  async function keepAssignment(folder: string, from: string, to: string, picked: RoundPick | null): Promise<void> {
    try {
      await moveCardHistory(folder, from, to)
      await recordAssignment(folder, to, picked)
    } catch (error) {
      orca.log(`How "${to}" was assigned was not kept in its history: ${errorMessage(error)}`)
    }
  }

  /**
   * How a work round's agent was picked. A later start of the card's agent (a rework, a Retry) was not picked again:
   * it is the card's assignee. A first start: as kept when the board assigned it, else the spec's `**Assignee:**` line
   * when it names that agent, else the person (who named the agent in the spec file or on the board).
   */
  async function workPick(folder: string, key: string, item: BoardItem, agentId: string, config: TeamConfig): Promise<PickHow> {
    const history = await readCardHistory(folder, key)
    const assigned = history?.assigned
    // A round this agent started before; a card started before the board kept picks has none, nor a fresh assign.
    const startedBefore = history?.rounds.some((round) => round.picked?.agent === agentId) || (item.taskId && item.persona === agentId && assigned?.agent !== agentId)
    if (startedBefore) return { by: 'assignee' }
    if (assigned?.agent === agentId) return assigned.how
    if (resolveAgentRef(item.proposedAssignee, config.agents, config.renamed)?.id === agentId) return { by: 'line', line: 'Assignee' }
    return { by: 'person' }
  }

  /**
   * Moves the card's lock to its new spec name, and its wait for a clean checkout with it. A card renamed by an
   * assign has its worker, so the picker is not asked about it again (the picker's own assign keeps the card listed
   * until its worker starts, see applyPick).
   */
  async function renameCard(folder: string, lock: CardLock, next: string, picked?: RoundPick | null): Promise<void> {
    const before = lock.key
    lock.renamed(next)
    if (picked !== undefined) await keepAssignment(folder, before, next, picked)
    if (before === next) return
    renamedSinceRead.set(next, before)
    await checkoutWait.rename(folder, before, next)
    await readySince.rename(folder, before, next)
    await startQueue.rename(folder, before, next)
    await pickWait.delete(folder, before)
  }

  /**
   * Every start of a card's worker, under the card's lock: refuses when the spec is in Orca already or was started
   * in the last minutes, then `prepare` (assign, rework notes), then the launch. Orca's task list must be readable:
   * without it, a start cut off after Orca made the task looks like a card that never started. An automatic job
   * takes the `start` label here, once it knows it starts the card. A worker that is stopping changes nothing: the
   * launch would refuse after `prepare`, and the card would be left assigned and not started.
   */
  async function startCard(
    folder: string,
    lock: CardLock,
    item: BoardItem,
    agentId: string,
    kind: 'start' | 'rework',
    prepare: (tasks: readonly OrcaTaskRow[]) => Promise<void>,
    by: 'board' | 'person' = 'board'
  ): Promise<{ name: string; taskId: string; reused: boolean }> {
    lock.relabel('start')
    const home = await boardHome(folder)
    let tasks: OrcaTaskRow[]
    try {
      tasks = await boardRunTasks(folder, home.runId)
    } catch (error) {
      throw codedError('action_failed', `Orca's task list could not be read, so the board cannot tell whether "${item.title}" is started already: ${errorMessage(error)}`)
    }
    await refuseIfStarted(folder, lock, item, kind, tasks)
    refuseIfStopped(item.title)
    await prepare(tasks)
    const note = kind === 'rework' ? await reworkRules(folder, lock.key, agentId, tasks) : undefined
    // The new Orca task is the card's next round.
    const round = item.taskId ? roundOf(item) + 1 : 1
    const picked: StartPick = { card: lock.key, task: { kind: 'work', round }, how: await workPick(folder, lock.key, item, agentId, await readConfig(folder)) }
    // A rework goes to the session that did the last round when its terminal is still open, so the worker keeps its context.
    const terminal = kind === 'rework' ? await openSession(folder, 'work', lock.names, agentId) : null
    const started = await launch(folder, agentId, lock.key, 'work', item.title, { home, start: kind, picked, ...(note ? { note } : {}), ...(terminal ? { terminal } : {}) })
    // A bot has no Orca task (launchBot), so its History line names the bot and no task.
    const text = started.taskId
      ? `${started.name} ${kind === 'rework' ? 'works on' : 'starts'} round ${round}, started by ${by === 'person' ? 'you' : 'the board'}`
      : `Handed to ${started.name} (a bot), started by ${by === 'person' ? 'you' : 'the board'}`
    await events.write(folder, [
      cardDraft({ ...item, key: lock.key, persona: agentId }, 'round-started', `round:${started.taskId || started.name}`, text, {
        round,
        column: 'In Progress',
        label: null,
        by,
        ...(started.taskId ? { taskId: started.taskId } : {})
      })
    ])
    return started
  }

  /** The open terminal of the agent's last start of a kind on these spec names (state/orchestra-runs.json), if any. */
  async function openSession(folder: string, kind: RecordedRun['kind'], keys: readonly string[], agentId: string): Promise<string | null> {
    const run = lastRun(await readRuns(folder), kind, keys, agentId)
    return run ? dispatchTerminal(cleanupDeps().orca, run.dispatchId) : null
  }

  /**
   * Sends a card under review back to its worker: a Changes requested line with the note (the person's, or by
   * the board's author for an automatic review or triage), the Rework line, then the worker in its open session
   * when it has one. For a board hand-back, the plan or the current spec can show an existing pair for the named
   * round. For the person's retry, personSendBackPending checks that the last pair is theirs and matches the note,
   * both lines are at or after the minute the current round's worker started, and the card has more Changes requested
   * entries than the launch copy. Only the start is left in either case. The result says if it was the person's start.
   */
  async function reworkCard(
    folder: string,
    lock: CardLock,
    item: BoardItem,
    note: string,
    automatic?: { by: string; pending: boolean; via: 'review' | 'triage' }
  ): Promise<{ name: string; taskId: string; reused: boolean; person: boolean }> {
    if (item.persona === '-') throw codedError('invalid_params', 'This card has no agent to send the changes to.')
    const config = await readConfig(folder)
    const nameOf = (id: string) => config.agents.find((agent) => agent.id === id)?.name ?? id
    const name = nameOf(item.persona)
    const author = automatic?.by ?? PERSON_AUTHOR
    // A board pass can plan from a read made before the person or another pass wrote this pair.
    let pendingBy: 'board' | 'person' | null = null
    if (automatic) {
      pendingBy = automatic.pending ? (author === PERSON_AUTHOR ? 'person' : 'board') : sendBackPending(reviewLinesOf(await readCardSpec(folder, lock, item)), note, author)
    }
    const person = pendingBy ? pendingBy === 'person' : author === PERSON_AUTHOR
    const prepare = async (tasks: readonly OrcaTaskRow[]) => {
      if (pendingBy) return
      if (!automatic) {
        const launched = tasks.find((task) => task.id === item.taskId)
        if (launched?.spec?.trim()) {
          const lines = reviewLinesOf(await readCardSpec(folder, lock, item))
          if (personSendBackPending(lines, note, reviewLinesOf(launched.spec), orcaTime(launched.created_at))) return
        }
      }
      // One write for the pair: a read never sees the Changes requested line without the Rework line after it.
      await appendReviewPair(folder, lock.key, note, reworkLine(name), new Date(), author)
    }
    const started = await startCard(folder, lock, item, item.persona, 'rework', prepare, person ? 'person' : 'board')
    // The lead's triage sends a card back once, using no review round; every other send-back is a round of review.
    const via = automatic?.via ?? 'review'
    const by = person ? 'person' : author
    const who = person ? 'you' : `${nameOf(by)}'s ${via}`
    const round = roundOf(item) + 1
    const agents = { worker: item.persona, ...(person ? {} : via === 'triage' ? { lead: by } : { reviewer: by }) }
    const text = `sent back to ${name} by ${who}${via === 'triage' ? ', using no review round' : ''}; round ${round} starts`
    await events.write(folder, [
      cardDraft({ ...item, key: lock.key }, 'sent-back', `sent-back:${started.taskId}`, text, { round, column: 'In Progress', label: null, agents, by, via, reviewRound: via !== 'triage' })
    ])
    return { ...started, person }
  }

  /** What a rework says it did: the same session goes on, or the worker starts again. */
  const reworkMessage = (started: { name: string; taskId: string; reused: boolean }) =>
    `${started.name} ${started.reused ? 'continues in the same session' : 'starts again'} (Orca task ${started.taskId}).`

  /**
   * At a rework, a spec started before the board wrote the "Consults and commits" section gets it, when writing it
   * keeps every round linked to the card: Orca links a round by its copy being the start of the file, and the
   * section goes above `## Review`, so from round 3 on it would cut off round 2's copy. Then the spec stays as it is
   * and the section goes to the worker as the rework's dispatch note (returned here). A spec with the section keeps
   * its text. If it lacks the current long-checks rule, either because it has no check rule or because it has an
   * earlier wording, the current rule alone is the note.
   */
  async function reworkRules(folder: string, key: string, agentId: string, tasks: OrcaTaskRow[]): Promise<{ subject: string; body: string } | undefined> {
    const config = await readConfig(folder)
    const agent = findAgent(agentId, config.agents, config.renamed)
    // launch refuses an unknown or inactive agent, and the spec is not touched for it.
    if (!agent?.active) return undefined
    const { file } = specPathOf(folder, key)
    const before = await readFile(file, 'utf8')
    const section = workRulesFor(folder, agent, config)
    const after = withWorkRules(before, section, 'missing')
    // Keep the started spec's section and send the long-checks rule if its current text is missing.
    if (after === null) return before.includes(LONG_CHECKS_RULE) ? undefined : { subject: 'Checks and reporting', body: LONG_CHECKS_RULE }
    const linked = (text: string) => tasksOfSpec(tasks, text).map((task) => task.id).sort().join(' ')
    if (linked(before) === linked(after)) {
      await writeSpecWhole(file, after)
      return undefined
    }
    return { subject: 'Consults and commits', body: `Your spec has no "Consults and commits" section, and adding it now would unlink earlier rounds from the card, so here it is. Follow it for this round and every later one.

${section}` }
  }

  /**
   * A worker that is stopping (a dev reload, Orca quitting) starts nothing: the reloaded worker does not know about
   * this request, and the person repeats it there.
   */
  function refuseIfStopped(title: string): void {
    if (stopped) throw codedError('action_failed', `The board reloaded while starting "${title}", so nothing was started. Start it again.`)
  }

  /** A work spec's "Consults and commits" section for its worker: the consult paragraph by its CLI, then the commit paragraph. */
  function workRulesFor(folder: string, agent: Agent, config: TeamConfig): string {
    const way = consultWay(agent, config.board)
    const teammates = consultTeammates(folder, config.agents, agent.id, way)
    return workRulesSection(consultParagraph({ way, teamFolder: folder, teammates }))
  }

  /**
   * Starts an agent on a spec, on the board's Run, in the task's worktree (`worktree`, or what taskWorktree
   * decides), and records it in state/orchestra-runs.json. Card starts come through startCard; `start` says whether
   * the card starts for the first time or again after a review (the default is a first start).
   */
  function launch(...args: Parameters<typeof launchNow>): ReturnType<typeof launchNow> {
    const [, , key, , , options] = args
    return whileStarting(options?.picked?.card ?? options?.card ?? key, () => launchNow(...args))
  }

  /** launch's work; its card holds a worker slot while it runs (whileStarting). */
  async function launchNow(
    folder: string,
    agentId: string,
    key: string,
    kind: RecordedRun['kind'],
    title: string,
    options: {
      worktree?: string
      home?: BoardHome
      start?: 'start' | 'rework'
      note?: { subject: string; body: string }
      consult?: { question: string; asker: string }
      /** Who was picked and how, kept in the history of `card` with the task Orca starts (recordStartPick). */
      picked?: StartPick
      /** An open terminal of the agent's earlier round or review, to start this task in (worker-start --terminal). */
      terminal?: string
      /** A triage: HEAD and `git status` of the worktree it starts in, kept with its run (checkTriages). */
      before?: RecordedRun['before']
      /** The card a task with no pick belongs to (the lead's run on an answer): it holds that card's worker slot. */
      card?: string
    } = {}
  ): Promise<{ name: string; taskId: string; reused: boolean }> {
    refuseIfStopped(title)
    if (isBotId(agentId)) return launchBot(folder, agentId, key, title, options)
    const config = await readConfig(folder)
    const agent = findAgent(agentId, config.agents, config.renamed)
    if (!agent) throw codedError('invalid_params', `There is no agent "${agentId}".`)
    if (!agent.active) throw codedError('invalid_params', `${agent.name} is inactive. Activate the agent in Settings first.`)
    const home = options.home ?? (await boardHome(folder))
    const where = options.worktree ?? (await taskWorktree(folder, key, config, options.start ?? 'start'))
    // A work spec gets how to consult (by the worker's CLI) and how to commit at its first start; a later round finds
    // it there, and a spec started before the board wrote it gets it at its rework (reworkRules).
    if (kind === 'work' && (options.start ?? 'start') === 'start') await writeWorkRules(folder, key, workRulesFor(folder, agent, config))
    refuseIfStopped(title)
    const input = { agent, specPath: specPathOf(folder, key).file, title, worktree: where, home }
    let started: StartedWorker
    let reused = false
    if (options.terminal) {
      try {
        started = await startWorker(childEnv(process.env), { ...input, terminal: options.terminal })
        reused = true
      } catch (error) {
        // Orca refused the open session (busy, being released, gone) and made no task: a new agent starts, as without one.
        if (!startsAfresh(error)) throw error
        orca.log(`${agent.name}'s open session did not take "${title}", so a new agent starts: ${errorMessage(error)}`)
        refuseIfStopped(title)
        started = await startWorker(childEnv(process.env), input)
      }
    } else {
      started = await startWorker(childEnv(process.env), input)
    }
    if (options.note) {
      // The worker runs already: a note that does not reach it is said, not a failed start. It goes before recordRun,
      // whose write can reload the plugin, and nothing sends it again.
      await sendDispatchNote(childEnv(process.env), home, started.dispatchId, options.note).catch((error: unknown) =>
        notice(`${agent.name} started on "${title}", but did not get this note: ${options.note?.body} (${errorMessage(error)})`, 'warning')
      )
    }
    // Before recordRun too, for the same reason as the note.
    if (options.picked) await recordStartPick(folder, agent, started.taskId, options.picked)
    const { model, effort } = launchSettings(agent)
    // Its run record holds its card's slot under the name the read lists, until the read lists this spec.
    const slotCard = options.picked?.card ?? options.card
    if (slotCard && slotCard !== key) linkedSinceRead.set(key, slotCard)
    await recordRun(folder, { ...started, key, agent: agent.id, kind, worktree: where, model, effort, ...(options.consult ?? {}), ...(options.before ? { before: options.before } : {}) })
    return { name: agent.name, taskId: started.taskId, reused }
  }

  /**
   * Hands a card's spec to a bot (`orchestration send --to bot:<name> --type handoff`) instead of starting an agent,
   * with the caller's note (a rework round's) and how to reply (botHandoffBody), the way a worker gets its note.
   * A bot makes no Orca task, so nothing calls worker-start and the card's state comes from the bot's reply, recorded
   * as verdict lines. An unknown or unreachable bot fails here, with no fallback to an agent or the lead. The card's
   * `Started` marker keeps it In Progress and stops a second handoff.
   */
  async function launchBot(
    folder: string,
    agentId: string,
    key: string,
    title: string,
    options: { home?: BoardHome; picked?: StartPick; note?: { subject: string; body: string } }
  ): Promise<{ name: string; taskId: string; reused: boolean }> {
    const botName = botNameOf(agentId)
    if (!botName) throw codedError('invalid_params', `There is no bot "${agentId}".`)
    // Discovery from Orca's own list, never a hard-coded name: an unknown or unreachable bot is an error here.
    const { bots, unreachable } = await listBots(childEnv(process.env))
    const refusal = botStartRefusal(bots, unreachable, botName)
    if (refusal) throw codedError('invalid_params', refusal)
    const home = options.home ?? (await boardHome(folder))
    const { file } = specPathOf(folder, key)
    // The caller's note and how to reply go in the sent body only (botHandoffBody); the spec file stays as it is.
    const body = botHandoffBody(await readFile(file, 'utf8'), title, options.note)
    await startBot(childEnv(process.env), { botName, title, body, home })
    await markBotStarted(folder, key, botName)
    return { name: botName, taskId: '', reused: false }
  }

  /**
   * Keeps who was picked for a start and how in the card's history, with the task Orca just started. The worker runs
   * already: a pick that is not kept is logged, not a failed start.
   */
  async function recordStartPick(folder: string, agent: Agent, taskId: string, start: StartPick): Promise<void> {
    const task: HistoryTask = start.task.kind === 'work' ? { kind: 'work', round: start.task.round, taskId } : { ...start.task, taskId }
    await recordPick(folder, start.card, task, pickNow(agent.id, start.how)).catch((error: unknown) => orca.log(`How ${agent.name} was picked was not kept in the card's history: ${errorMessage(error)}`))
  }

  /**
   * Where a task runs: its `**Branch:**` line, else the team's rule (Settings → Board). `new` makes the task's own
   * worktree and branch (orchestra/<spec>) and writes it back as the Branch line, so rework and review find it.
   * A task in a worktree of its own gets the Worktree line under it (and a task in the checkout loses it), before
   * the first start, since Orca keeps the spec as it is then. A rework changes nothing above the review: the board
   * links each round to the card by Orca's copy being the start of the file.
   */
  async function taskWorktree(folder: string, key: string, config: TeamConfig, start: 'start' | 'rework'): Promise<string> {
    const repoRoot = dirname(folder)
    const mode = (await readSpecBranch(folder, key)) ?? config.board.branch
    if (start === 'rework') return worktreeSelector(mode, repoRoot)
    if (mode === 'current') {
      await removeSpecLine(folder, key, 'Worktree')
      return worktreeSelector(mode, repoRoot)
    }
    const env = childEnv(process.env)
    let branch = mode
    if (mode === 'new') {
      branch = await createTaskWorktree(env, { repoRoot, teamFolder: folder, specName: specPathOf(folder, key).name })
      await setSpecBranch(folder, key, branch)
    }
    // A named branch may be the one the team's checkout is on, and then the task runs in the checkout.
    const own = mode === 'new' || (await repoBranches(env, repoRoot)).current !== branch
    if (own) await setSpecLine(folder, key, 'Worktree', worktreeLine(repoRoot))
    else await removeSpecLine(folder, key, 'Worktree')
    return worktreeSelector(branch, repoRoot)
  }

  /**
   * Who does a card that has no assignee, by the team's picker (Settings → Decisions; see assigneeChoice). When Jev
   * picks, `ask` waits for Jev's decision on the card; `ask` false takes only the decision Jev has for it now.
   */
  async function chooseWorker(item: BoardItem, config: TeamConfig, ask = true): Promise<WorkerChoice> {
    if (config.board.picker !== 'jev') return assigneeChoice(item, config.board, config.agents, undefined, config.renamed)
    const { decision, error } = ask ? await engine.decide(item.key, AbortSignal.timeout(JEV_PICK_TIMEOUT_MS)) : { decision: engine.current()[item.key] ?? null, error: 'no current decision' }
    if (!decision) return { agent: null, why: `Jev could not decide: ${error ?? 'no decision'}` }
    return assigneeChoice(item, config.board, config.agents, decision, config.renamed)
  }

  /**
   * Who starts a card: the agent you chose, else its assignee, else the team's picker; `how` says how, except for the
   * card's own assignee, whose pick was kept when it was assigned (workPick).
   */
  async function pickAssignee(item: BoardItem, config: TeamConfig, chosen?: string): Promise<{ agent: string; how?: PickHow }> {
    if (chosen) {
      const named = resolveAgentRef(chosen, config.agents, config.renamed)
      if (!named) throw codedError('invalid_params', `"${chosen}" is not an active agent with a CLI.`)
      return { agent: named.id, how: { by: 'person' } }
    }
    if (item.persona !== '-') return { agent: item.persona }
    const choice = await chooseWorker(item, config)
    if (!choice.agent) throw codedError('invalid_params', `Pick an assignee first: ${choice.why}.`)
    return { agent: choice.agent, how: choice.how }
  }

  /**
   * After each refresh: inbox/ files become cards. The team's picker chooses each worker; with a clear choice the
   * board assigns it, and starts it (In Progress) once a worker slot is its own (Settings → Decisions → Max
   * concurrent workers), unless the card waits for another task. The picks and assigns of the whole import come
   * first, then the starts in the queue's order, so a P1 card later in the import is not overtaken by an earlier one.
   * Without a clear choice the card waits in Backlog and the board asks you. When Jev or the lead picks, it asks the
   * picker again later (retryPicks); when you pick, the card is yours from the start. A card that waits for a slot
   * stays on pickWait, assigned, and retryPicks starts it when its turn comes.
   */
  async function importInbox(folder: string): Promise<void> {
    try {
      const config = await readConfig(folder)
      await writeTeamFiles(folder, config)
      const { ready, waiting } = await readInbox(folder)
      if (waiting) schedule(INBOX_QUIET_MS)
      if (!ready.length) return
      const created: Array<{ key: string; title: string; manual: boolean }> = []
      const refused: string[] = []
      for (const entry of ready) {
        const task = parseInboxTask(entry.text)
        if ('error' in task) {
          await archiveInboxFile(folder, entry, 'rejected')
          refused.push(`${entry.name} (${task.error})`)
          continue
        }
        const manual = startsManually(task.brief)
        const spec = await createSpec(folder, config, { title: task.title, priority: task.priority, agentId: null, brief: inboxBrief(task, config.agents) })
        // Before the pick: an import cut off from here on (a reload) leaves the card to retryPicks. A card that waits
        // for the person's Start (a triage's follow-up) is never the picker's. The card is ready from its import.
        if (config.board.picker !== 'me' && !manual) {
          await pickWait.add(folder, spec.key)
          await readySince.add(folder, spec.key)
        }
        await archiveInboxFile(folder, entry, 'processed')
        created.push({ key: spec.key, title: task.title, manual })
      }
      const started: string[] = []
      const queued: string[] = []
      const held: string[] = []
      const parked: string[] = []
      const already: string[] = []
      const changed: string[] = []
      const notStarted: string[] = []
      const notLaunched: string[] = []
      const followUps: string[] = []
      /** A pick or start that went wrong: a person got to the card first, the checkout is not clean, or the launch failed. */
      const failed = (error: unknown, title: string, key: string) => {
        const flags = error as PickFailure
        const text = errorMessage(error)
        if (flags.changed) {
          orca.log(text)
          changed.push(`"${title}"`)
        } else if (flags.started) {
          orca.log(text)
          already.push(`"${title}"`)
        } else if (flags.uncommitted) notStarted.push(`"${title}" (${text.replace(/\.$/, '')})`)
        else {
          // Said once, here: retryPicks tries the card from the next refresh on and toasts only another error.
          const now = flags.assigned?.key ?? key
          pickTried.add(now)
          pickErrors.set(now, text)
          if (flags.assigned) notLaunched.push(`"${title}" for ${flags.assigned.name} (${text.replace(/\.$/, '')})`)
          else parked.push(`"${title}" (${text})`)
        }
      }
      /** Cards picked and assigned, to start once a worker slot is theirs: under the key the assign gave them. */
      const toStart: Array<{ key: string; title: string; name: string }> = []
      if (created.length) {
        // The picker reads the new cards from the board (Jev's request, the lead's **Assignee:** line, what each waits for).
        await load(true)
        for (const task of created) {
          // A worker that is stopping starts nothing; the reloaded worker asks the picker about the rest.
          if (stopped) break
          try {
            // The card is read again under its lock: a person may have assigned, started or closed it since the import
            // made it, and then it is theirs. The card's queue forgets jobs that ended, so `waited` cannot tell.
            const outcome = await onCard(task.key, AUTOMATIC, undefined, async (item, lock) => {
              if (item.persona !== '-' || item.taskId || (item.state !== 'not-started' && item.state !== 'waiting')) return { list: changed, line: `"${task.title}"` }
              if (task.manual) {
                // Never started here: its Assignee line, when it names an active worker, is assigned so Start names them.
                const named = resolveAgentRef(item.proposedAssignee, config.agents, config.renamed)
                if (named) await assignCard(folder, config, lock, item, named.id, { by: 'line', line: 'Assignee' })
                return { list: followUps, line: `"${task.title}"${named ? ` for ${named.name}` : ''}` }
              }
              const choice = await chooseWorker(item, config)
              const agentId = choice.agent
              if (!agentId) {
                // The import's own notice lists it; the person also hears it with the board closed.
                await notifyWait(folder, { key: waitKey('assign', lock.key), kind: 'waits', title: 'Waits for you', body: `${task.title}: no clear assignee (${choice.why}); pick one.`, tone: 'warning', item: { ...item, key: lock.key } }, false)
                return { list: parked, line: `"${task.title}" (${choice.why})` }
              }
              // Assigned only: the starts follow, in the queue's order.
              const done = await applyPick(folder, config, lock, item, agentId, choice.how, async () => false)
              if (done.waits) return { list: queued, line: `"${task.title}" for ${done.name}, after ${item.waitingFor.join('; ')}` }
              toStart.push({ key: lock.key, title: task.title, name: done.name })
              return null
            })
            if (outcome) outcome.list.push(outcome.line)
          } catch (error) {
            failed(error, task.title, task.key)
          }
        }
        // The starts read every new card assigned.
        if (toStart.length) await load(true)
        for (const task of toStart) {
          if (stopped) break
          try {
            // A card the queue holds back costs nothing: no lock, no read of Orca's task list.
            if (await queuedBehind(folder, config, task.key)) {
              await readySince.hold(folder, task.key)
              held.push(`"${task.title}" for ${task.name}`)
              continue
            }
            const outcome = await onCard(task.key, AUTOMATIC, undefined, async (item, lock) => {
              if (!awaitingWorker(item) || !unstarted(item) || item.persona === '-') return { list: changed, line: `"${task.title}"` }
              const done = await applyPick(folder, config, lock, item, item.persona, undefined, () => slotFree(folder, config, lock, item))
              if (!done.queued) return { list: started, line: `"${task.title}" by ${done.name}` }
              await readySince.hold(folder, lock.key)
              return { list: held, line: `"${task.title}" for ${done.name}` }
            })
            outcome.list.push(outcome.line)
          } catch (error) {
            failed(error, task.title, task.key)
          }
        }
        await load(true)
      }
      const parts = [
        started.length ? `Started ${started.join(', ')}.` : '',
        held.length ? `Assigned and queued (${await slotsBusy(folder, config)}): ${held.join(', ')}.` : '',
        queued.length ? `Assigned and waiting: ${queued.join(', ')}.` : '',
        already.length ? `Already started: ${already.join(', ')}.` : '',
        changed.length ? `Changed on the board meanwhile: ${changed.join(', ')}.` : '',
        notStarted.length ? `Not started: ${notStarted.join(', ')}. ${startsOnceClean(notStarted.length)}` : '',
        notLaunched.length ? `Assigned but not started: ${notLaunched.join(', ')}. ${startsAgain(notLaunched.length)}` : '',
        followUps.length ? `Waiting for your Start: ${followUps.join(', ')}.` : '',
        parked.length ? `Need an assignee: ${parked.join(', ')}.` : '',
        refused.length ? `Not imported: ${refused.join(', ')}; see inbox/rejected.` : ''
      ].filter(Boolean)
      notice(`New tasks from inbox/. ${parts.join(' ')}`, parked.length || refused.length || notStarted.length || notLaunched.length ? 'warning' : 'success')
    } catch (error) {
      orca.log(`Inbox import failed: ${errorMessage(error)}`)
    }
  }

  /**
   * Puts the picker's choice on an inbox card, under the card's lock: assigns it and starts it, or only assigns it
   * when it waits for another task (`waits`) or for a worker slot (`queued`: `slot` says none is its own). Until its
   * worker starts, the card stays on pickWait under its new name, so a later pass starts it when a slot is its own, or
   * tries again a launch that failed after the assign; the error then names the agent and the card (`assigned`). A
   * refusal for uncommitted work leaves the card to CheckoutWait instead.
   */
  async function applyPick(
    folder: string,
    config: TeamConfig,
    lock: CardLock,
    item: BoardItem,
    agentId: string,
    how: PickHow | undefined,
    slot: () => Promise<boolean>
  ): Promise<{ name: string; waits: boolean; queued: boolean }> {
    const name = config.agents.find((agent) => agent.id === agentId)?.name ?? agentId
    if (item.state === 'waiting') {
      await refuseEditAfterStart(folder, lock, item)
      await assignCard(folder, config, lock, item, agentId, how)
      await pickWait.delete(folder, lock.key)
      return { name, waits: true, queued: false }
    }
    if (!(await slot())) {
      await assignHeld(folder, config, lock, item, agentId, how)
      await pickWait.add(folder, lock.key)
      return { name, waits: false, queued: true }
    }
    let assigned = false
    try {
      const run = await startCard(folder, lock, item, agentId, 'start', async () => {
        await assignCard(folder, config, lock, item, agentId, how)
        await pickWait.add(folder, lock.key)
        assigned = true
      })
      await pickWait.delete(folder, lock.key)
      return { name: run.name, waits: false, queued: false }
    } catch (error) {
      if ((error as PickFailure).uncommitted) {
        await pickWait.delete(folder, lock.key)
        throw await waitForCheckout(error, folder, lock.key)
      }
      if (!assigned) throw error
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { assigned: { name, key: lock.key } })
    }
  }

  /** The last error each listed card's pick reported, by card: a pick that fails the same way every pass says so once. */
  const pickErrors = new Map<string, string>()

  /**
   * A listed card's worker: the one the picker assigned before a launch failed (its pick was kept then), else the
   * picker's clear choice now, with how it picked.
   */
  async function pickedWorker(item: BoardItem, config: TeamConfig): Promise<WorkerChoice> {
    return item.persona !== '-' ? { agent: item.persona, why: '' } : chooseWorker(item, config, false)
  }

  /**
   * Each pass: the inbox cards that still have no worker (pickWait) get it once the team's picker has a clear
   * choice: Jev's current decision or the lead's `**Assignee:**` line. When Jev picks, a card it has no decision for
   * is queued for Jev, also with automatic assessment off. The board then assigns the card as the import does, and
   * starts it once a worker slot is its own: an assigned card that waits for a slot is left as it is until then; one
   * whose launch failed after the picker's assign is started again. The retry never waits for Jev. A card a person
   * assigned, started or closed meanwhile, or whose spec is gone, leaves the list. Cards made with New task are never
   * on it: the person decides those.
   */
  async function retryPicks(folder: string): Promise<void> {
    // A refresh after queue settlement can see renamed specs before their picker waits have moved.
    while (renaming) await renaming
    await pickWait.settle(folder, fullItems)
    const keys = await pickWait.keys(folder)
    for (const key of [...pickErrors.keys()]) if (!keys.includes(key)) pickErrors.delete(key)
    if (!keys.length) return
    const config = await readConfig(folder)
    const name = (id: string) => config.agents.find((agent) => agent.id === id)?.name ?? id
    const decided = engine.current()
    const ask: string[] = []
    const started: string[] = []
    const freed: string[] = []
    const held: string[] = []
    const queued: string[] = []
    const byYou = await startQueue.entries(folder)
    for (const key of keys) {
      if (stopped) break
      const seen = fullItems.get(key)
      // Not on the board yet (made since its last read), tried in this run of passes, or a person's Start is queued
      // on it: a later pass. A card the person queued (Start next…) is startQueued's.
      if (!seen || pickTried.has(key) || cards.busy(key, 'start') || byYou[key]) continue
      // Started already under another name (an assign), and the board's read does not show it yet.
      if ((await busyNow(folder, config)).has(key)) continue
      // No clear choice yet: the card is not locked for nothing.
      if (!(await pickedWorker(seen, config)).agent) {
        if (config.board.picker === 'jev' && !decided[key]) ask.push(key)
        continue
      }
      try {
        // An assigned card that waits for a worker slot stays as it is: no lock, no read of Orca's task list.
        if (seen.persona !== '-' && (await queuedBehind(folder, config, key))) {
          if (await readySince.hold(folder, key)) held.push(`"${seen.title}" for ${name(seen.persona)}`)
          continue
        }
        // The card is read again under its lock: a person may have closed, assigned or started it since that read.
        const done = await onCard(key, AUTOMATIC, undefined, async (item, lock) => {
          if (!awaitingWorker(item)) {
            await pickWait.delete(folder, key)
            return null
          }
          const choice = await pickedWorker(item, config)
          const agentId = choice.agent
          if (!agentId) return null
          const wasHeld = (await readySince.entries(folder))[lock.key]?.held === true
          const picked = await applyPick(folder, config, lock, item, agentId, choice.how, () => slotFree(folder, config, lock, { ...item, persona: agentId }))
          return { ...picked, after: item.waitingFor, wasHeld, key: lock.key }
        })
        if (!done) continue
        pickErrors.delete(key)
        if (done.waits) queued.push(`"${seen.title}" for ${done.name}, after ${done.after.join('; ')}`)
        else if (done.queued) {
          if (await readySince.hold(folder, done.key)) held.push(`"${seen.title}" for ${done.name}`)
        } else (done.wasHeld ? freed : started).push(`"${seen.title}" by ${done.name}`)
      } catch (error) {
        const flags = error as PickFailure
        const text = errorMessage(error)
        const now = flags.assigned?.key ?? key
        pickTried.add(now)
        // A person got to the card first (the next board read takes it off the list), or the worker is stopping.
        if (flags.started || flags.changed || stopped || pickErrors.get(now) === text) {
          orca.log(text)
          continue
        }
        pickErrors.set(now, text)
        if (flags.uncommitted) notice(`Not started: "${seen.title}" (${text.replace(/\.$/, '')}). ${startsOnceClean(1)}`, 'warning')
        else if (flags.assigned) notice(`"${seen.title}" is assigned to ${flags.assigned.name} but did not start: ${text.replace(/\.$/, '')}. ${startsAgain(1)}`, 'warning')
        else notice(`The picker chose a worker for "${seen.title}", but it did not start: ${text}`, 'warning')
      }
    }
    if (ask.length) void engine.enqueueKeys(ask)
    if (freed.length) notice(`A worker slot freed up. Started ${freed.join(', ')}.`, 'success')
    const parts = [
      started.length ? `Started ${started.join(', ')}.` : '',
      held.length ? `Assigned and queued (${await slotsBusy(folder, config)}): ${held.join(', ')}.` : '',
      queued.length ? `Assigned and waiting: ${queued.join(', ')}.` : ''
    ].filter(Boolean)
    if (parts.length) notice(`Tasks from inbox/ have their worker. ${parts.join(' ')}`, 'success')
    if (parts.length || freed.length) void load(true)
  }

  /**
   * A new Jev decision may be the clear pick an inbox card waits for: a pass then acts on it without a refresh. Only
   * then: a decision that leaves every listed card without a clear choice changes nothing.
   */
  async function pickDecided(): Promise<void> {
    try {
      if (!cache?.ok || stopped) return
      const folder = await teamFolder()
      if (!folder) return
      const keys = await pickWait.keys(folder)
      if (!keys.length) return
      const config = await readConfig(folder)
      // Jev's answers change the choice only when Jev picks.
      if (config.board.picker !== 'jev') return
      for (const key of keys) {
        const item = fullItems.get(key)
        if (item && awaitingPick(item) && (await chooseWorker(item, config, false)).agent) return boardPass()
      }
    } catch (error) {
      orca.log(`The inbox cards waiting for the picker were not checked after Jev's answer: ${errorMessage(error)}`)
    }
  }

  /**
   * Who reviews a card, and how they were picked: the chosen reviewer (the person), else the `**Reviewer:**` line, else
   * Jev's pick, else the best fit; never the implementer.
   */
  async function pickReviewer(item: BoardItem, config: TeamConfig, chosen?: string): Promise<ReviewerChoice> {
    if (chosen) {
      const named = resolveAgentRef(chosen, config.agents, config.renamed)
      if (!named) throw codedError('invalid_params', `"${chosen}" is not an active agent with a CLI.`)
      if (named.id === item.persona) throw codedError('invalid_params', 'The implementer cannot review their own work.')
      return { agent: named.id, how: { by: 'person' } }
    }
    const named = resolveAgentRef(item.proposedReviewer, config.agents, config.renamed)
    if (named && named.id !== item.persona) return { agent: named.id, how: { by: 'line', line: 'Reviewer' } }
    const { decision, error } = await engine.decide(item.key)
    // Jev's pick, else the best other fit, as the side panel suggests; nobody when Jev's Noul says no agent can review.
    const pick = suggestedReviewerPick(item, config.agents, decision ?? undefined, config.renamed)
    if (pick) return pick
    if (decision?.reviewer && jevNobodyFits(decision.reviewer)) throw codedError('invalid_params', `${jevWhyNot(decision.reviewer, 'reviewer')}. Pick a reviewer.`)
    throw codedError('invalid_params', error ? `Jev could not pick a reviewer: ${error}` : 'No other active agent can review this. Pick a reviewer.')
  }

  /** A refusal because the reviewer already reviews this round; the board's own pass only logs it. */
  function reviewedError(message: string): Error {
    return Object.assign(codedError('invalid_params', message), { reviewed: true })
  }

  /**
   * Starts the review of the card's current round, under the card's lock with the card as it is now. A round's review
   * spec is written once per reviewer: when the reviewer has one for the round that no Orca task runs (a start cut off
   * by a reload or a restart) or whose tasks all failed, that spec is started (again); a spec of the round no task ran
   * yet is given to the reviewer first when it is someone else's. Whether a spec runs is asked as for a card's start
   * (earlierStart: Orca's task list, then the runs started lately), so a launch cut off after Orca made the task is
   * not repeated.
   *
   * `chosen`: the person's reviewer; refused when that reviewer already reviews this round (unless their review
   * stopped), and another reviewer starts another review. `pending`: a review in reviewWait (a start cut off); nothing
   * starts (null) when its reviewer already reviews this round, or has a task of the round made since that start
   * began (it failed since: a failed review starts again only when a person asks). Without either, a round with a
   * review is left alone (null), and `pick` names the reviewer and how it was picked, told the round's spec not started
   * yet, with its reviewer (null: nothing starts). The review waits in reviewWait from before its spec is written
   * until its reviewer starts. A held card's extra review also clears its wait if the live board sees the start fail.
   */
  async function startReview(
    folder: string,
    lock: CardLock,
    item: BoardItem,
    chosen: string | undefined,
    pick: (config: TeamConfig, open: ReviewerChoice | null) => Promise<ReviewerChoice | null>,
    pending?: PendingReview
  ): Promise<{ name: string; taskId: string; reused: boolean } | null> {
    if (!item.specFile || !isTaskCard(item)) throw codedError('invalid_params', 'Only a task card with a spec file can be reviewed.')
    if (item.column !== 'Under Review') throw codedError('invalid_params', 'Only cards in Under Review can be reviewed.')
    // A card read before a rename of its implementer moved its spec: its round's review spec is not found under the
    // old file, so a second one would be written.
    await readCardSpec(folder, lock, item)
    const round = roundOf(item)
    const config = await readConfig(folder)
    const chosenId = chosen ? (await pickReviewer(item, config, chosen)).agent : null
    const pendingId = !chosenId && pending ? (await pickReviewer(item, config, pending.reviewer)).agent : null
    const home = await boardHome(folder)
    let tasks: OrcaTaskRow[]
    try {
      tasks = await boardRunTasks(folder, home.runId)
    } catch (error) {
      throw codedError('action_failed', `Orca's task list could not be read, so the board cannot tell whether "${item.title}" is under review already: ${errorMessage(error)}`)
    }
    // Only this round's review tasks (a review spec links to a task by its start only; see tasksOfSpec). A review
    // started before the implementer's rename names the card's old file: it still reaches the card (reviewLink).
    const linked = reviewLink(folder, config.renamed)
    tasks = tasks.filter((task) => task.spec && reviewsRound(task.spec, item.specFile as string, round, linked))
    const runs = await readRuns(folder)
    const now = Date.now()
    const ended = endedTasks()
    const specs = (await roundReviewSpecs(folder, config, item.specFile, round)).map((spec) => {
      const shown = fullItems.get(spec.key)
      const own = tasksOfSpec(tasks, spec.text)
      // Orca's own tasks of the spec, when it has any, are newer than the board's last read (a failed review started again).
      const started = earlierStart({ kind: 'start', item: { taskId: own.length ? null : (shown?.taskId ?? null) }, specText: spec.text, keys: [spec.key], runs, tasks, now })
      // A review whose worker ended blocked (no gate pending) is stopped, as a failed one is.
      const stoppedOnly = own.length ? own.every((task) => countsAsFailed({ status: task.status ?? null, workerEnded: ended.has(task.id) })) : countsAsFailed(shown)
      return { ...spec, own, started, stopped: Boolean(started) && stoppedOnly }
    })
    const name = (id: string) => config.agents.find((agent) => agent.id === id)?.name ?? id
    // This reviewer's review of the round that runs or is done (not one whose tasks all failed).
    const reviewing = (id: string) => specs.find((spec) => spec.started && !spec.stopped && spec.reviewer === id)
    if (chosenId) {
      const running = reviewing(chosenId)
      if (running) throw reviewedError(`${name(chosenId)} already reviews round ${round} of "${item.title}" (${running.started}). Pick another reviewer to ask for another review.`)
    } else if (pendingId) {
      if (reviewing(pendingId)) return null
      // Orca's times have whole seconds.
      const since = Math.floor((orcaTime(pending?.since) ?? Infinity) / 1000) * 1000
      if (specs.some((spec) => spec.reviewer === pendingId && spec.own.some((task) => (orcaTime(task.created_at) ?? -Infinity) >= since))) return null
    } else if (specs.some((spec) => spec.started)) {
      return null
    }
    const unstartedSpecs = specs.filter((spec) => !spec.started)
    const openId = unstartedSpecs.map((spec) => resolveAgentRef(spec.reviewer, config.agents, config.renamed)).find((agent) => agent && agent.id !== item.persona)?.id
    // A spec of the round written for a reviewer whose start never came: how that reviewer was picked is not kept.
    const openReviewer: ReviewerChoice | null = openId ? { agent: openId, how: { by: 'fallback', why: "the round's review spec" } } : null
    const picked = chosenId || pendingId ? null : await pick(config, openReviewer)
    const reviewerId = chosenId ?? pendingId ?? picked?.agent ?? null
    if (!reviewerId) return null
    if (reviewerId === item.persona) throw codedError('invalid_params', 'The implementer cannot review their own work.')
    // The reviewer's own spec of the round that no task runs (not started, or all its tasks failed), else one nobody
    // started. A started spec is never given to someone else: Orca's copies link to it by its start.
    const reuse = specs.find((spec) => spec.reviewer === reviewerId && (!spec.started || spec.stopped)) ?? unstartedSpecs[0]
    refuseIfStopped(item.title)
    // How the reviewer was picked: you, a review whose start was cut off (as kept with it), else the pick's own how.
    const how: PickHow = chosenId ? { by: 'person' } : pendingId ? (pending?.picked ?? { by: 'fallback', why: 'a review started before' }) : (picked as ReviewerChoice).how
    const held = roundsUsedHold(item, config.board.reviewRounds)
    await reviewWait.set(folder, lock.key, { round, reviewer: reviewerId, since: new Date().toISOString(), picked: how })
    let started: Awaited<ReturnType<typeof launch>>
    try {
      let review: { key: string; title: string }
      let note: { subject: string; body: string } | undefined
      if (reuse) {
        const key = reuse.reviewer === reviewerId ? reuse.key : (await assignSpec(folder, config, reuse.key, reviewerId)).key
        review = { key, title: /^# Task:\s*(.+?)\s*$/m.exec(reuse.text)?.[1] ?? `Review — ${item.title}` }
        // Orca copies the spec as it is, and its path to the task spec can be out of date: a rename of the implementer
        // moved the task spec (a rename rewrites only the **Reviews:** line of a spec not started), or the spec predates
        // absolute paths. Decide by the path the reviewer reads, not by that line.
        const taskSpec = join(folder, item.specFile)
        if (!aboveReview(reuse.text).includes(taskSpec)) {
          note = {
            subject: 'Where the task spec is',
            body: `Read the task spec this review names at \`${taskSpec}\` (read-only: it is in the team folder, outside your worktree; do not edit it). The path in your spec is out of date.`
          }
        }
      } else {
        const full = fullItems.get(item.key) ?? item
        review = await createReviewSpec(
          folder,
          config,
          {
            name: specPathOf(folder, lock.key).name,
            specFile: item.specFile,
            title: item.title,
            priority: item.priority,
            persona: item.persona,
            taskId: item.taskId,
            round,
              reportedFailed: reportedFailed(full),
            report: full.report ? { subject: full.report.subject, body: full.report.body, filesModified: full.report.filesModified } : null,
            // The worker's full report file, which names it and what the board has of it (fullReportLine).
            fullReport: await fullReportFor(folder, full, full.taskId),
            consults: cardConsults(full, [...fullItems.values()], config.agents, config.renamed),
            steers: roundSteers(full.review?.lines ?? [], round).map((entry) => ({
              who: steerAuthor(entry.by, config.agents),
              date: entry.when !== null ? new Date(entry.when).toISOString().slice(0, 16).replace('T', ' ') : entry.date,
              note: entry.note
            })),
            triageFix: roundTriageFix(full.review?.lines ?? [], round, config.agents, config.renamed),
            diff: await reviewDiff(folder, item)
          },
          reviewerId
        )
      }
      // The reviewer reads the work where it was done: the task's own branch, or the team's checkout. A reviewer who
      // reviewed an earlier round of the card and whose session is still open reviews this one there.
      const earlierReviews = [...fullItems.values()].filter((entry) => entry.reviews === item.specFile && entry.key !== review.key).map((entry) => entry.key)
      const terminal = await openSession(folder, 'review', earlierReviews, reviewerId)
      started = await launch(folder, reviewerId, review.key, 'review', review.title, {
        home,
        worktree: worktreeSelector(await readSpecBranch(folder, lock.key), dirname(folder)),
        note,
        picked: { card: lock.key, task: { kind: 'review', key: review.key, round }, how },
        ...(terminal ? { terminal } : {})
      })
    } catch (error) {
      // A reload can interrupt the launch, so its wait stays for the next board worker to recover.
      if (held && !stopped) await reviewWait.delete(folder, lock.key)
      throw error
    }
    await reviewWait.delete(folder, lock.key)
    return { ...started, reused: Boolean(reuse) }
  }

  /**
   * The task's branch and the branch it left, for its review spec. The base is null when Orca names no worktree of the
   * branch, or the branch is the team checkout's own (the task ran there).
   */
  async function reviewDiff(folder: string, item: BoardItem): Promise<{ base: string | null; branch: string | null }> {
    const branch = safeBranch(item.branch)
    if (!branch) return { base: null, branch: null }
    const rows = await worktreeRows(cleanupDeps().orca).catch(() => [])
    const base = taskBase(rows, dirname(folder), branch)
    return { base: base && base !== branch ? base : null, branch }
  }

  /** Card rounds (`<key>#<round>`) whose automatic review a pass tried: tried again after the board's timer or a person's refresh. */
  const reviewTried = new Set<string>()

  /**
   * The reviewer the board starts by itself for a card, and how: none for the rework of the last review round
   * (roundsUsedHold); after another round the board sent back by itself, the reviewer who asked for it, whatever the
   * setting, as after the lead's triage's send-back (the reviewer of the triaged round), whose fix is always reviewed;
   * else by the team's rules and Jev's current decision (see automaticReviewerPick).
   */
  function boardReviewer(item: BoardItem, config: TeamConfig, decided: Record<string, Decision>): ReviewerChoice | null {
    return boardReviewerPick(item, fullItems.values(), config.board, config.agents, decided[item.key], config.renamed)
  }

  /** Card rounds (`<key>#<round>`) the board tried to send back by itself: tried again after the board's timer or a person's refresh. */
  const sendBackTried = new Set<string>()

  /**
   * After each refresh (Settings → Decisions → Review rounds): a card whose review asks for changes goes back to its
   * worker by itself, as Changes requested does, with the review as the note, until the card has had that many
   * automatic rounds (see automaticSendBack). The next review then starts by itself with the same reviewer
   * (boardReviewer), except after the last round: that rework waits for the person (roundsUsedHold). Approve, an
   * unclear verdict and used-up rounds wait for the person.
   */
  async function sendBackReviews(folder: string): Promise<void> {
    const config = await readConfig(folder)
    const rounds = config.board.reviewRounds
    const plan = (item: BoardItem) => automaticSendBack(item, item.reviewer ? fullItems.get(item.reviewer.key) : null, rounds, reviewAuthor(item, config.agents))
    const sent: string[] = []
    const finished: string[] = []
    for (const seen of [...fullItems.values()]) {
      if (stopped) break
      const tried = `${seen.key}#${roundOf(seen)}`
      if (!plan(seen) || sendBackTried.has(tried) || cards.busy(seen.key, 'start')) continue
      sendBackTried.add(tried)
      try {
        const started = await onCard(seen.key, 'start', seen, async (item, lock) => {
          const now = plan(item)
          return now ? reworkCard(folder, lock, item, now.note, { by: now.by, pending: now.pending, via: 'review' }) : null
        })
        if (started) (started.person ? finished : sent).push(`"${seen.title}": ${reworkMessage(started)}`)
      } catch (error) {
        // Changed since this pass read it, or started already (a read older than the board's own start of it).
        const flags = error as { changed?: boolean; started?: boolean }
        if (stopped || flags.changed || flags.started) {
          orca.log(errorMessage(error))
          continue
        }
        notice(`The review of "${seen.title}" did not go back to its worker: ${errorMessage(error)}`, 'warning')
      }
    }
    if (sent.length) notice(`Review sent back by itself: ${sent.join('; ')}`, 'success')
    if (finished.length) notice(`Your send back started now: ${finished.join('; ')}`, 'success')
    if (sent.length || finished.length) void load(true)
  }

  /**
   * After each refresh: reviews start by themselves. A card whose worker reported and whose round has no review gets
   * one, through the card queue, when boardReviewer (boardReviewerPick) names a reviewer: the round before's reviewer
   * after a round the board sent back by itself or the lead's send-back, whatever Start reviews says, else a reviewer
   * by the team's rules (reviews `auto`: the `**Reviewer:**` line, Jev's clear pick, or a clear best fit). The held
   * rework of the last review round gets no reviewer, and waits for you. A card the rule names no reviewer for, or
   * whose board start failed, waits for you in the decisions bar; when Jev picks and has no decision for the card yet,
   * Jev is asked, and its answer runs a pass (reviewDecided). A review in reviewWait (a start a reload or a restart cut
   * off, the board's or a person's) is finished with its reviewer, whatever the setting, and starts the spec already
   * written; the wait it finishes is the one the storage holds under the card's lock, so a start that a person ran
   * instead (refused, and so gone) is never repeated.
   */
  async function startReviews(folder: string): Promise<void> {
    const read = fullItems
    const readRenameVersion = fullItemsRenameVersion
    await saveReportedRounds(folder, read, readRenameVersion)
    await saveMissedReports(folder, [...read.values()], readRenameVersion)
    // A refresh can see a renamed card before its review wait has moved. A settle that ran now would drop the entry
    // the rename is about to move, and the review the board cut off would never start with its reviewer.
    while (renaming) await renaming
    await reviewWait.settle(folder, fullItems)
    const pending = await reviewWait.entries(folder)
    await afterReviewsReadForTests?.(pending)
    const failedBefore = JSON.stringify([...reviewErrors.keys()])
    for (const key of [...reviewErrors.keys()]) {
      const item = fullItems.get(key)
      if (!item || !(needsReviewer(item) || reviewWaits(item, pending[key]))) reviewErrors.delete(key)
    }
    const config = await readConfig(folder)
    const decided = engine.current()
    const ask: string[] = []
    const started: string[] = []
    for (const seen of [...fullItems.values()]) {
      if (stopped) break
      const tried = `${seen.key}#${roundOf(seen)}`
      const entry = reviewWaits(seen, pending[seen.key]) ? pending[seen.key] : undefined
      // A person's review already queued on the card decides; this pass leaves the card to it.
      if (!(entry || needsReviewer(seen)) || reviewTried.has(tried) || cards.busy(seen.key, 'review')) continue
      if (!entry && !boardReviewer(seen, config, decided)) {
        // Review rounds used up: the person decides; Jev is not asked for a reviewer.
        if (roundsUsedHold(seen, config.board.reviewRounds)) continue
        if (config.board.reviews === 'auto' && config.board.picker === 'jev' && !decided[seen.key]) ask.push(seen.key)
        continue
      }
      reviewTried.add(tried)
      try {
        // A waiting review decides by its reviewer only (startReview's `pending`); a card without one, by the team's rules.
        // The waits were read before this loop, so under the card's lock its own is read again: a start that ran since
        // (a person's, refused or not) is not repeated from the wait this pass read first.
        let taken = false
        const done = await onCard(seen.key, 'review', seen, async (item, lock) => {
          if (!entry) {
            return needsReviewer(item)
              ? startReview(folder, lock, item, undefined, async (_config, open) => open ?? boardReviewer(item, config, decided))
              : null
          }
          const waiting = (await reviewWait.entries(folder))[lock.key]
          if (!waiting || !sameReviewStart(waiting, entry) || !reviewWaits(item, waiting)) {
            taken = true
            return null
          }
          return startReview(folder, lock, item, undefined, async () => null, waiting)
        })
        // The person's start got there first and took its wait with it (or another round's or reviewer's is there): the
        // review is the person's to decide, so this pass starts nothing and leaves that wait as it is.
        if (taken) continue
        if (!done) {
          await reviewWait.delete(folder, seen.key)
          continue
        }
        reviewErrors.delete(seen.key)
        started.push(`${done.name} reviews "${seen.title}"`)
      } catch (error) {
        const text = errorMessage(error)
        // Reviewed already, or the card changed since this pass read it (the next pass reads it again).
        const flags = error as { reviewed?: boolean; changed?: boolean }
        if (stopped || flags.reviewed || flags.changed || reviewErrors.get(seen.key) === text) {
          orca.log(text)
          continue
        }
        reviewErrors.set(seen.key, text)
        notice(`The review of "${seen.title}" did not start: ${text}`, 'warning')
      }
    }
    if (ask.length) void engine.enqueueKeys(ask)
    if (started.length) {
      notice(`Review started: ${started.join('; ')}.`, 'success')
      void load(true)
    } else if (JSON.stringify([...reviewErrors.keys()]) !== failedBefore) {
      // A card whose automatic review failed waits for you in the decisions bar now (or no longer).
      await republish()
    }
  }

  /** Card rounds (`<key>#<round>`) whose triage a pass tried: tried again after the board's timer or a person's refresh. */
  const triageTried = new Set<string>()
  /** The last reason a card's triage did not start, so a start that keeps failing is said once, not on every pass. */
  const triageErrors = new Map<string, string>()

  /** The folder a `path:` or `branch:` worktree selector names (worktreeSelector); null when Orca names none. */
  async function selectorPath(selector: string | undefined): Promise<string | null> {
    if (!selector) return null
    if (selector.startsWith('path:')) return selector.slice('path:'.length)
    if (!selector.startsWith('branch:')) return null
    const branch = selector.slice('branch:'.length)
    const rows = await worktreeRows(cleanupDeps().orca).catch(() => [])
    return rows.find((row) => row.path && row.branch?.replace(/^refs\/heads\//, '') === branch)?.path ?? null
  }

  /**
   * After each refresh, with a lead who triages (Settings → Decisions): a card whose review of this round approves,
   * with no automatic round pending and something left over (triagePlan), gets one read-only triage by the lead, in
   * the task's worktree. One triage per card round: a triage spec of the round means none more (one a reload cut off
   * before its start is started as it is). Without a lead, with the setting off, or with nothing left over, the card
   * goes to the person as before.
   */
  async function startTriages(folder: string): Promise<void> {
    const config = await readConfig(folder)
    if (!triageLead(config.board, config.agents)) return
    const all = [...fullItems.values()]
    const runs = await readRuns(folder)
    // Every round's follow-ups go to the triage: each round read as a consult's context reads it (triageRounds).
    const plan = (item: BoardItem, history: CardHistory | null = null) => {
      // Only a card under review can triage: no other card's rounds are read.
      if (item.column !== 'Under Review') return null
      const id = item.reviewer?.persona ?? ''
      const reviewer = { id, name: config.agents.find((agent) => agent.id === id)?.name ?? id }
      const { worker, earlier } = triageRounds(item, all, { runs, agents: config.agents, renamed: config.renamed }, history)
      // A worker that keeps its report's body to three sentences puts its Follow-ups in its full report file: the copy
      // the board saved in the card's history is read when the body lists none.
      const fullReport = item.taskId ? (savedReport(history, item.taskId)?.text ?? null) : null
      return triagePlan(item, item.reviewer ? fullItems.get(item.reviewer.key) : null, config.board, config.agents, reviewer, { fullReport, worker, earlier })
    }
    // The card's history is read only for a card that could triage now.
    const historyOf = async (item: BoardItem) =>
      item.taskId && item.column === 'Under Review' && item.reviewer?.status === 'completed' ? await readCardHistory(folder, item.key).catch(() => null) : null
    const started: string[] = []
    for (const seen of all) {
      if (stopped) break
      const tried = `${seen.key}#${roundOf(seen)}`
      if (triageTried.has(tried) || cards.busy(seen.key, 'triage') || !isTaskCard(seen)) continue
      // The round's triage has started already: nothing to read from disk.
      if (triageTasksOf(seen, all, config.renamed).some((triage) => triage.triageRound === roundOf(seen) && triage.taskId)) continue
      if (!plan(seen) && !plan(seen, await historyOf(seen))) continue
      triageTried.add(tried)
      try {
        // The card as it is now: a person's verdict or Send back got there first, and no triage starts.
        const done = await onCard(seen.key, 'triage', seen, async (item, lock) => {
          const now = plan(item, await historyOf(item))
          return now ? startTriage(folder, config, lock, item, now) : null
        })
        triageErrors.delete(seen.key)
        if (done) started.push(`${done.name} triages "${seen.title}" (${done.items} ${done.items === 1 ? 'item' : 'items'})`)
      } catch (error) {
        const text = errorMessage(error)
        if (stopped || (error as { changed?: boolean }).changed || triageErrors.get(seen.key) === text) {
          orca.log(text)
          continue
        }
        triageErrors.set(seen.key, text)
        notice(`The lead's triage of "${seen.title}" did not start, so the card waits for you: ${text}`, 'warning')
      }
    }
    if (started.length) {
      notice(`Triage started: ${started.join('; ')}.`, 'success')
      void load(true)
    }
  }

  /**
   * Starts the lead read-only in the task's own worktree (the latest work run's, else the card's branch; never a new
   * one), on a triage spec with the items, the reports and reviews, the board's open cards and the out-of-scope
   * record. Refuses when the board cannot tell where the task ran. Keeps HEAD and `git status` as the lead found them,
   * so a triage that changed the worktree is seen (checkTriages).
   */
  async function startTriage(
    folder: string,
    config: TeamConfig,
    lock: CardLock,
    item: BoardItem,
    plan: { lead: Agent; round: number; items: TriageEntry[] }
  ): Promise<{ name: string; taskId: string; items: number } | null> {
    if (!item.specFile) return null
    const specs = await triageSpecsOf(folder, config, item.specFile, plan.round)
    // One triage per round: a started one (on the board, or in a run record) means none more.
    const runs = await readRuns(folder)
    const startedKeys = new Set(runs.filter((run) => run.kind === 'triage').map((run) => run.key))
    if (specs.some((spec) => fullItems.get(spec.key)?.taskId || startedKeys.has(spec.key))) return null
    const keys = [lock.key, item.key]
    const work = runs.filter((run) => run.kind === 'work' && keys.includes(run.key)).pop()
    const branch = safeBranch(item.branch)
    const worktree = work?.worktree ?? (branch && branch !== 'new' && branch !== 'current' ? worktreeSelector(branch, dirname(folder)) : null)
    if (!worktree) throw codedError('action_failed', 'the board cannot tell which worktree the task ran in, so it starts no triage there.')
    const path = await selectorPath(worktree)
    let spec: { key: string; title: string } | undefined = specs[0]
      ? { key: specs[0].key, title: `Triage — ${item.title} (round ${plan.round})` }
      : undefined
    if (!spec) {
      const full = fullItems.get(item.key) ?? item
      const all = [...fullItems.values()]
      const { reports, reviews } = cardHistoryFor(full, all, { runs, agents: config.agents, renamed: config.renamed }, null)
      const latest = reports.at(-1) ?? null
      const rows = await worktreeRows(cleanupDeps().orca).catch(() => [])
      const base = branch ? taskBase(rows, dirname(folder), branch) : null
      spec = await createTriageSpec(
        folder,
        config,
        { name: specPathOf(folder, lock.key).name, specFile: item.specFile, title: item.title, priority: item.priority, worker: item.persona, taskId: item.taskId, round: plan.round },
        plan.lead.id,
        {
          items: plan.items,
          report: latest,
          // The worker's latest full report file, which names it and what the board has of it (fullReportLine).
          fullReport: await fullReportFor(folder, full, latest?.taskId ?? null),
          reviews,
          openCards: all.filter((card) => isTaskCard(card) && card.column !== 'Done' && card.key !== item.key).map((card) => ({ title: card.title, column: card.column, label: card.label })),
          outOfScope: await readOutOfScope(folder),
          code: { worktree: path, branch: branch ?? null, base: base && base !== branch ? base : null }
        }
      )
    }
    const before = path ? await worktreeState(path).catch(() => null) : null
    try {
      const started = await launch(folder, plan.lead.id, spec.key, 'triage', spec.title, {
        worktree,
        picked: { card: lock.key, task: { kind: 'triage', key: spec.key, round: plan.round }, how: { by: 'fallback', why: "the team's lead" } },
        ...(before ? { before } : {})
      })
      // The item list as the spec numbers it (a spec a cut-off start wrote may differ from this plan's), kept in the
      // card's history so who raised each group still shows once the spec is gone.
      const listed = triageItemList(splitSpec(await readFile(specPathOf(folder, spec.key).file, 'utf8').catch(() => '')).body)
      if (listed) {
        await recordTriageItems(folder, lock.key, { key: spec.key, round: plan.round, taskId: started.taskId }, listed).catch((error) =>
          orca.log(`The board could not keep the item list of "${spec?.title}" in the card's history: ${errorMessage(error)}`)
        )
      }
      return { name: started.name, taskId: started.taskId, items: plan.items.length }
    } catch (error) {
      // A launch Orca refused leaves no triage, so a later pass writes a new spec; one it may have started keeps its spec.
      if (!specs.length && !(error instanceof OrcaError && error.timedOut)) await rm(specPathOf(folder, spec.key).file, { force: true })
      throw error
    }
  }

  /** HEAD and `git status --porcelain` of a worktree, to tell whether a read-only triage left it as it was. */
  async function worktreeState(path: string, pathspecs: string[] = []): Promise<{ head: string; status: string }> {
    const head = (await runGit(['rev-parse', 'HEAD'], path)).trim()
    const status = (await runGit(['status', '--porcelain', ...pathspecs], path)).trimEnd()
    return { head, status }
  }

  /** A landing can leave the checkout half-written while git reads it. Retry on the pass after it settles. */
  async function answerCheckoutState(repoRoot: string, folder: string) {
    const id = repoRoot.toLowerCase()
    if (landings.has(id)) return 'pending' as const
    const state = await worktreeState(repoRoot, ['--', '.', ...boardPathspecs(repoRoot, folder)]).catch(() => null)
    return landings.has(id) ? 'pending' as const : state
  }

  /** The worktree a run read, and what it was when the run started; null when the run or its worktree is gone. */
  type RunWorktreeRead = { path: string; before: { head: string; status: string } }
  async function runWorktreeRead(folder: string, taskId: string): Promise<RunWorktreeRead | null> {
    const run = (await readRuns(folder)).filter((entry) => entry.taskId === taskId).pop()
    if (!run?.before) return null
    const path = await selectorPath(run.worktree)
    return path ? { path, before: run.before } : null
  }

  /** The worktree a run read, what it was when the run started and now; null when the run, its worktree or the reading is gone. */
  type RunWorktreeState = RunWorktreeRead & { now: { head: string; status: string } }
  async function runWorktreeState(folder: string, taskId: string): Promise<RunWorktreeState | null> {
    const run = await runWorktreeRead(folder, taskId)
    const now = run ? await worktreeState(run.path).catch(() => null) : null
    return run && now ? { ...run, now } : null
  }

  /**
   * What the run changed in the worktree, against what it found there (`changed` null: nothing), except a HEAD move
   * `headIgnored` says is not the run's. `git status` is always compared.
   */
  function worktreeChange(found: RunWorktreeState, headIgnored: boolean): { changed: string | null } {
    const moved = found.now.head !== found.before.head ? `HEAD moved from ${found.before.head.slice(0, 7)} to ${found.now.head.slice(0, 7)}` : ''
    const changed = [moved && !headIgnored ? moved : '', found.now.status !== found.before.status ? '`git status` changed' : ''].filter(Boolean)
    return { changed: changed.length ? changed.join(' and ') : null }
  }

  /** What a triage changed in the task's worktree, against what the lead found there (`changed` null: nothing); null when it cannot tell. */
  async function triageWorktree(folder: string, taskId: string): Promise<{ changed: string | null } | null> {
    // A triage's worktree is its own: no other card's merge moves its HEAD, so no move is left out.
    const found = await runWorktreeState(folder, taskId)
    return found ? worktreeChange(found, false) : null
  }

  /** The merge commits the board's Approve & merge recorded in the cards' saved Merge sections (state/history/). */
  async function boardMergeCommits(folder: string): Promise<Set<string>> {
    const names = await readdir(join(folder, 'state', 'history')).catch(() => [] as string[])
    const merges = new Set<string>()
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const history = await readCardHistory(folder, `spec:${name.slice(0, -'.json'.length)}`).catch(() => null)
      const merge = history?.landing?.merge?.hash
      if (merge) merges.add(merge)
    }
    return merges
  }

  /**
   * Whether HEAD moved from `before` to `after` only through merge commits the board recorded (`merges`): walking back
   * from `after` along first parents, each commit is one of them, and the oldest starts at `before`. False for any
   * other move: a commit, a reset, a checkout or a merge made by hand, and when git cannot tell.
   */
  async function onlyBoardMerges(repoRoot: string, before: string, after: string, merges: Set<string>): Promise<boolean> {
    if (before === after) return true
    try {
      const lines = (await runGit(['rev-list', '--first-parent', '--parents', after, `^${before}`, '--'], repoRoot)).split('\n').filter((line) => line.trim())
      const commits = lines.map((line) => line.trim().split(' '))
      const oldest = commits.at(-1)
      if (!oldest?.[1] || oldest[1] !== before) return false
      return commits.every(([hash]) => merges.has(hash))
    } catch {
      return false
    }
  }

  /**
   * What the lead's run on an answer changed in the worktree it ran in: as a triage (triageWorktree), except that in
   * the team's checkout a HEAD move through merge commits the board's own Approve & merge recorded during the run is
   * no change of the run's. `git status` excludes the board's files there. 'pending': an Approve & merge lands in
   * that checkout now, so the next pass compares.
   */
  async function answerWorktree(folder: string, taskId: string): Promise<{ changed: string | null } | 'pending' | null> {
    const run = await runWorktreeRead(folder, taskId)
    if (!run) return null
    const repoRoot = dirname(folder)
    const inCheckout = resolve(run.path) === resolve(repoRoot)
    const now = inCheckout ? await answerCheckoutState(repoRoot, folder) : await worktreeState(run.path).catch(() => null)
    if (now === 'pending') return now
    if (!now) return null
    const found: RunWorktreeState = { ...run, now }
    if (!inCheckout || now.head === run.before.head) return worktreeChange(found, false)
    const merges = await boardMergeCommits(folder)
    for (const merge of landedMerges.get(repoRoot.toLowerCase()) ?? []) merges.add(merge)
    return worktreeChange(found, await onlyBoardMerges(repoRoot, run.before.head, now.head, merges))
  }

  /** Triage tasks whose worktree the board compared after they ended (checkTriages), or could not compare. */
  const triagesChecked = new Set<string>()

  /**
   * After each refresh: a triage that ended (reported, or stopped) is compared once with the task's worktree as the
   * lead found it, and the result is kept in the card's history, so History and the Merge section say when the lead
   * changed it, whatever its items. A triage that changed it is never acted on by itself (sendBackTriages).
   * A read overlapped by a rename leaves the comparison for the next pass, with the right history path.
   */
  async function checkTriages(folder: string, read: ReadonlyMap<string, BoardItem>, readRenameVersion: number | null): Promise<void> {
    if (readRenameVersion !== renameVersion) return
    const config = await readConfig(folder)
    const all = [...read.values()]
    for (const triage of all) {
      if (stopped || readRenameVersion !== renameVersion) return
      if (!triage.triages || !triage.taskId || triagesChecked.has(triage.taskId)) continue
      if (triage.status !== 'completed' && !countsAsFailed(triage)) continue
      const card = cardOwner(triage, all, config.renamed, { evenFailed: true })
      if (!card) continue
      const taskId = triage.taskId
      try {
        const history = await readCardHistory(folder, card.key)
        if (readRenameVersion !== renameVersion) return
        const entry = history?.linked?.find((linked) => linked.taskId === taskId)
        if (entry?.worktree) {
          triagesChecked.add(taskId)
          continue
        }
        const found = await triageWorktree(folder, taskId)
        if (readRenameVersion !== renameVersion) return
        if (found) await recordTriageWorktree(folder, card.key, { key: triage.key, round: triage.triageRound ?? 1, taskId }, found.changed)
        if (found?.changed) notice(`The lead's triage of "${card.title}" changed the task's worktree (${found.changed}). The review did not see this change; nothing goes back by itself.`, 'warning')
        if (readRenameVersion !== renameVersion) return
        triagesChecked.add(taskId)
      } catch (error) {
        orca.log(`The worktree after the triage of "${card.title}" was not checked: ${errorMessage(error)}`)
      }
    }
  }

  /** Card rounds (`<key>#<round>`) the board tried to send back for their triage: tried again after the board's timer or a person's refresh. */
  const triageSendTried = new Set<string>()

  /**
   * After each refresh: a card whose triage of this round says an item blocks the merge goes back to its worker by
   * itself with the lead's reasons (triageSendBack), once per card and however many review rounds are used: it uses
   * none, and the fix's review starts by itself with the reviewer of the triaged round (boardReviewer). A triage that
   * changed the task's worktree, or a later one after the board's one send-back, waits for the person, whose Merge
   * section offers Send back with the lead's reasons.
   */
  async function sendBackTriages(folder: string): Promise<void> {
    const config = await readConfig(folder)
    const all = () => [...fullItems.values()]
    const plan = (item: BoardItem) => triageHandBack(item, all(), config)
    const sent: string[] = []
    const finished: string[] = []
    for (const seen of all()) {
      if (stopped) break
      const tried = `${seen.key}#${roundOf(seen)}`
      const first = plan(seen)
      if (!first || triageSendTried.has(tried) || cards.busy(seen.key, 'start')) continue
      triageSendTried.add(tried)
      try {
        // A triage that changed the worktree (checkTriages said so once, and History shows it) waits for the person.
        if (first.by !== PERSON_AUTHOR && first.triage.taskId) {
          const history = await readCardHistory(folder, seen.key)
          if (history?.linked?.find((linked) => linked.taskId === first.triage.taskId)?.worktree?.changed) continue
        }
        const started = await onCard(seen.key, 'start', seen, async (item, lock) => {
          const now = plan(item)
          return now ? reworkCard(folder, lock, item, now.note, { by: now.by, pending: now.pending, via: 'triage' }) : null
        })
        if (started) (started.person ? finished : sent).push(`"${seen.title}": ${reworkMessage(started)}`)
      } catch (error) {
        if (stopped || (error as { changed?: boolean }).changed) {
          orca.log(errorMessage(error))
          continue
        }
        notice(`The lead's triage of "${seen.title}" did not go back to its worker: ${errorMessage(error)}`, 'warning')
      }
    }
    if (sent.length) notice(`Sent back for what the lead's triage says blocks the merge, once for the card and using no review round; the fix is reviewed: ${sent.join('; ')}`, 'success')
    if (finished.length) notice(`Your send back started now: ${finished.join('; ')}`, 'success')
    if (sent.length || finished.length) void load(true)
  }

  // ── The lead's questions to the person (questions.ts) ──────────────────────────────────────────────────────────

  /** An agent's name by its ID (after renames); the ID when the team does not have it. */
  function agentNameOf(id: string): string {
    return (teamState ? findAgent(id, teamState.config.agents, teamState.config.renamed)?.name : null) ?? id
  }
  const questionsStore = new QuestionStore(() => agentNameOf)
  /** Counts of open questions, actions and answers kept with no lead, by card key, for the card's badge and the decisions bar. */
  let openQuestionCounts = new Map<string, number>()
  /** The last reason a card's answer run did not start, so a start that keeps failing is said once. */
  const answerErrors = new Map<string, string>()
  /** Answers whose run failed to start (`<card>#<n>`). They wait for a refresh or a lead saved in Settings. */
  const answerTried = new Set<string>()
  /** Answer runs this worker is starting now (`<card>#<n>`), so no pass starts one twice. */
  const answersStarting = new Set<string>()
  /** A run that the record shows started but no read shows after this long ended without acting. */
  const ANSWER_START_LOST_MS = 10 * 60_000

  function configuredLead(config: TeamConfig): Agent | null {
    return config.board.lead ? findAgent(config.board.lead, config.agents, config.renamed) : null
  }

  /** The team's lead for an answer: one that can act, one that is inactive, or why there is none. */
  function answerLead(config: TeamConfig): { lead: Agent } | { inactive: Agent } | { none: string } {
    const lead = configuredLead(config)
    if (!lead) return { none: 'no lead is set in Settings → Decisions' }
    if (!lead.agent) return { none: `${lead.name} has no agent CLI` }
    return lead.active ? { lead } : { inactive: lead }
  }

  /** The finished triages of every card on the board, as the question record reads them. */
  function finishedTriages(all: BoardItem[], renamed: TeamConfig['renamed']): FinishedTriage[] {
    const found: FinishedTriage[] = []
    for (const card of all) {
      if (!isTaskCard(card) || removing.keys.has(card.key)) continue
      for (const triage of triageTasksOf(card, all, renamed)) {
        if (triage.status !== 'completed' || !triage.taskId) continue
        const at = new Date(parseUtc(triage.completedAt) ?? parseUtc(triage.time) ?? Date.now()).toISOString()
        const report = latestReportOf(triage)
        const { items } = triageReportItems(triage)
        const reportRead = triage.savedReportText != null || (report && (!report.reportPath || items.length > 0))
        found.push({ card: card.key, title: card.title, spec: card.specFile, triage: triage.key, taskId: triage.taskId, round: triage.triageRound ?? null, lead: triage.persona, at, items: reportRead ? items : null })
      }
    }
    return found
  }

  /**
   * After each read, once the event log has the read's lines: the questions of the triages that finished (one
   * needs-you line each; the first read adds the ones the board holds already, silently; a read an agent rename
   * overlapped leaves them for the next read), the lead's runs on answers that ended (what it did, compared with the
   * worktree as it found it), and the actions whose `after` card is Done.
   * The report pass supplies triages and their fallback links; card ownership, following cards, answers and due actions use the latest read.
   */
  async function questionsPass(folder: string, triageReportRead: Map<string, BoardItem>, triages: FinishedTriage[]): Promise<void> {
    const drafts: LogDraft[] = []
    const notices: BoardEvent[] = []
    const changedTrees: string[] = []
    const changedAttention = new Set<string>()
    // The first read of a team folder is not news, as for the board's own events. The questions it adds (the ones
    // asked before the record existed) are added silently, and ask for no notification either.
    const firstRead = !(await sent.seeded(folder))
    await questionsStore.change(folder, async (state) => {
      const readRenameVersion = fullItemsRenameVersion
      const renamed = teamState?.config.renamed ?? {}
      const all = withAttention([...fullItems.values()], attention.current(folder))
      const read = new Map(all.map((item) => [item.key, item]))
      const now = new Date().toISOString()
      // A read overlapped by an agent rename can still show the cards under the keys they had before it: it would
      // record the questions of the triages it shows finished under those keys, numbered as if the card had none, and
      // following it could undo the rename's question moves or close those questions. So such a read records neither,
      // and leaves its triages unread: the next read that no rename overlapped records them, under the card's key in
      // that read. The check is inside this change, so a hook change queued before it is always seen.
      if (readRenameVersion === renameVersion) {
        // Report items come from the pass that prepared them. Questions belong to the card as it reads now.
        const currentTriages = new Map(all.flatMap((item) => item.triages && item.taskId ? [[item.taskId, item] as const] : []))
        const currentQuestions = triages.flatMap((triage) => {
          const item = currentTriages.get(triage.taskId) ?? triageReportRead.get(triage.triage)
          const card = item && cardOwner(item, all, renamed)
          if (!card || removing.keys.has(card.key)) return []
          return [{ ...triage, card: card.key, title: card.title, spec: card.specFile }]
        })
        const { added, quiet } = addQuestions(state, currentQuestions)
        if (!quiet) for (const question of added) drafts.push(askedDraft(question, questionsOf(state, question.card).length, agentNameOf(question.lead ?? '')))
        // A card renamed or gone without Remove card (its spec moved or deleted by hand). A removal running now counts
        // its cards as present: it closes their questions itself, once it has forgotten the cards. A read that lists
        // no task card means the cards are gone only when tasks/ lists no spec file: a readdir that throws reads as
        // none, and no card left.
        const cards = all.filter((item) => isTaskCard(item))
        const follow =
          cards.length > 0 ||
          (await readdir(join(folder, 'tasks')).then(
            (names) => !names.some((name) => /\.md$/i.test(name)),
            () => false
          ))
        if (follow) followCards(state, cards, now, removing.keys)
      }
      for (const question of state.questions) {
        if (!answerRunning(question) || !question.run) continue
        const run = read.get(question.run.key) ?? (question.run.taskId ? all.find((item) => item.taskId === question.run?.taskId) : undefined)
        const lead = agentNameOf(question.run.lead)
        // A start cut off before Orca named its task (the record has none, and no read shows one) acted on nothing.
        const lost = !question.run.taskId && !run?.taskId && Date.now() - (Date.parse(question.run.at) || 0) > ANSWER_START_LOST_MS && !answersStarting.has(`${question.card}#${question.n}`)
        if (!lost && (!run?.taskId || (run.status !== 'completed' && !countsAsFailed(run)))) {
          const mark = run?.attention
          if (run?.taskId && mark && mark.kind !== 'stopped') {
            const before = question.run.attention
            if (before?.kind !== mark.kind || before.at !== mark.at) changedAttention.add(question.card)
            question.run.attention = mark
            drafts.push(answerAttentionDraft(question, mark, run.taskId, question.run.lead, lead))
          } else if (run && question.run.attention) {
            delete question.run.attention
            changedAttention.add(question.card)
          }
          continue
        }
        if (question.run.attention) {
          delete question.run.attention
          changedAttention.add(question.card)
        }
        const report = run ? latestReportOf(run) : null
        const acted = run?.status === 'completed' ? actedOf(parseAnswerReport(report?.body), lead, now) : notActed(lead, now, report)
        if (run?.taskId) {
          // A merge landing in the checkout may have moved HEAD here: the next pass compares the run again (its
          // `acted` is left unset), so the board's own merge is never taken for the run's change.
          const found = await answerWorktree(folder, run.taskId).catch(() => null)
          if (found === 'pending') continue
          question.run.taskId = run.taskId
          if (found?.changed) {
            acted.changed = found.changed
            changedTrees.push(`${lead}'s run on your answer to question ${question.n} of "${question.title}" changed the worktree it ran in (${found.changed}).`)
          }
        }
        question.acted = acted
        question.status = acted.outcome === 'not-acted' ? 'answered' : 'acted'
        drafts.push(actedDraft(question, acted))
        const outcome = answerOutcomeEvent(question, acted, lead)
        if (outcome) notices.push(outcome)
        if (acted.outcome !== 'for-you') continue
        drafts.push(actionDraft(question, false))
        const after = acted.after ? cardNamed(acted.after, all, { renamed }) : null
        if (after) question.afterKey = after.key
        if (after?.column === 'Done') {
          // The action is due as the lead names it: its due line follows its open line in the same pass, and the due
          // notification is the only one, so watch and a person with the board closed see it once, at once.
          question.afterDue = true
          drafts.push(actionDraft(question, true))
          notices.push(actionForYouEvent(question, true))
        } else {
          notices.push(actionForYouEvent(question, false))
        }
      }
      for (const question of state.questions) {
        if (!questionOpen(question) || !isAction(question) || !question.acted?.after || question.afterDue) continue
        const after = cardNamed(question.acted.after, all, { renamed })
        if (after) question.afterKey = after.key
        // Done: merged or closed, or removed (the card it named is gone).
        const done = after ? after.column === 'Done' : Boolean(question.afterKey) && !read.has(question.afterKey as string)
        if (!done) continue
        question.afterDue = true
        drafts.push(actionDraft(question, true, !after))
        notices.push(actionForYouEvent(question, true, !after))
      }
      // The record is saved either way: the log only tells. A line the log could not take is kept in the worker's
      // memory and goes out with its next write, with the time it happened, unless the worker stops first.
      if (drafts.length) await events.write(folder, drafts)
    })
    for (const key of changedAttention) orca.panels.post('question.attentionChanged', { key })
    for (const text of changedTrees) notice(text, 'warning')
    // After the record and the log: a write that failed told nothing, and the next pass writes and tells both.
    if (!firstRead) for (const event of notices) await notify(folder, event)
    await refreshQuestionCounts(folder)
  }

  /** The open counts the board shows, from the record; the board is published again when they changed. */
  async function refreshQuestionCounts(folder: string): Promise<void> {
    const next = openCounts(await questionsStore.read(folder))
    const same = next.size === openQuestionCounts.size && [...next].every(([key, count]) => openQuestionCounts.get(key) === count)
    if (same) return
    openQuestionCounts = next
    await republish()
  }

  /** The cards with their open questions, actions and answers kept with no lead counted (openQuestions). */
  function withQuestionCounts(items: BoardItem[]): BoardItem[] {
    if (!openQuestionCounts.size) return items
    return items.map((item) => (openQuestionCounts.get(item.key) ? { ...item, openQuestions: openQuestionCounts.get(item.key) } : item))
  }

  /**
   * After each refresh: each answer that waits for the lead gets one read-only lead run, one card at a time (its
   * oldest answer first, through the card's queue and lock), whether or not the lead triages new cards. With no lead, or
   * a lead with no agent CLI, the answer is kept for the person to act on; with the lead inactive it waits for the lead.
   */
  async function startAnswers(folder: string, firstRead: boolean): Promise<void> {
    const due = (await questionsStore.read(folder)).questions.filter(answerDue)
    if (!due.length) return
    const config = await readConfig(folder)
    const lead = answerLead(config)
    if ('none' in lead) {
      const drafts: LogDraft[] = []
      const notices: BoardEvent[] = []
      await questionsStore.change(folder, async (state) => {
        for (const question of state.questions.filter(answerDue)) {
          question.status = 'answered'
          question.acted = noLead(lead.none, new Date().toISOString())
          const acted = actedDraft(question, question.acted)
          drafts.push(acted)
          notices.push(noLeadAnswerEvent(question, lead.none, acted.id))
        }
        if (drafts.length) await events.write(folder, drafts)
      })
      if (!firstRead) for (const event of notices) await notify(folder, event)
      await refreshQuestionCounts(folder)
      return
    }
    if ('inactive' in lead) {
      await questionsStore.change(folder, (state) => {
        for (const question of state.questions.filter(answerDue)) question.status = 'waits-for-lead'
      })
      return
    }
    const state = await questionsStore.read(folder)
    const running = new Set(state.questions.filter(answerRunning).map((question) => question.card))
    const next = new Map<string, QuestionRecord>()
    for (const question of state.questions.filter(answerDue).sort((a, b) => (a.answer?.at ?? '').localeCompare(b.answer?.at ?? ''))) {
      if (!running.has(question.card) && !next.has(question.card) && !answersStarting.has(`${question.card}#${question.n}`)) next.set(question.card, question)
    }
    const started: string[] = []
    for (const question of next.values()) {
      if (stopped) break
      const card = fullItems.get(question.card)
      if (!card?.specFile) continue
      const tag = `${question.card}#${question.n}`
      // Keep the oldest answer at the head of the card's queue while it waits for a retry.
      if (answerTried.has(tag)) continue
      answersStarting.add(tag)
      try {
        const done = await onCard(card.key, 'answer', card, (item, lock) => startAnswer(folder, config, lock, item, question.n, lead.lead))
        answerErrors.delete(question.card)
        if (done) started.push(`${done.name} acts on your answer to question ${question.n} of "${card.title}"`)
      } catch (error) {
        if (!(error instanceof OrcaError && error.timedOut)) answerTried.add(tag)
        const text = errorMessage(error)
        // A refusal because the card changed or went while the run waited for its lock is not news: only logs it. Its
        // answer waits for the board to retry it (a refresh, or a lead saved in Settings), and a removed card's
        // questions close with it.
        if (stopped || (error as { changed?: boolean }).changed || answerErrors.get(question.card) === text) orca.log(text)
        else {
          answerErrors.set(question.card, text)
          notice(`The lead's run on your answer to question ${question.n} of "${card.title}" did not start: ${text}`, 'warning')
        }
      } finally {
        answersStarting.delete(tag)
      }
    }
    if (started.length) {
      notice(`Started: ${started.join('; ')}.`, 'success')
      void load(true)
    }
  }

  /**
   * Starts the lead read-only on an answer spec, in the card's worktree while it exists, else in the team's checkout
   * (never a new worktree), and keeps HEAD and `git status` as the lead found them, as a triage does. The record holds
   * the run from before the launch, so no other pass starts it again.
   */
  async function startAnswer(folder: string, config: TeamConfig, lock: CardLock, item: BoardItem, n: number, lead: Agent): Promise<{ name: string; taskId: string } | null> {
    if (!item.specFile) return null
    const question = questionsOf(await questionsStore.read(folder), item.key).find((entry) => entry.n === n)
    if (!question?.answer || !answerDue(question)) return null
    const runs = await readRuns(folder)
    const keys = [lock.key, item.key]
    const work = runs.filter((run) => run.kind === 'work' && keys.includes(run.key)).pop()
    const branch = safeBranch(item.branch)
    const repoRoot = dirname(folder)
    let worktree = work?.worktree ?? (branch && branch !== 'new' && branch !== 'current' ? worktreeSelector(branch, repoRoot) : null)
    let path = worktree ? await selectorPath(worktree) : null
    const inWorktree = Boolean(path && existsSync(path))
    if (!inWorktree) {
      worktree = worktreeSelector('current', repoRoot)
      path = repoRoot
    }
    const inCheckout = path !== null && resolve(path) === resolve(repoRoot)
    const checkoutBefore = inCheckout ? await answerCheckoutState(repoRoot, folder) : null
    if (checkoutBefore === 'pending') return null
    const all = [...fullItems.values()]
    const spec = await createAnswerSpec(
      folder,
      config,
      { name: specPathOf(folder, lock.key).name, specFile: item.specFile, title: item.title, priority: item.priority, worker: item.persona },
      lead.id,
      {
        question: { n, text: question.text, thing: question.thing, recommends: question.recommends, line: question.line },
        answer: question.answer.text,
        openCards: all.filter((card) => isTaskCard(card) && card.column !== 'Done' && card.key !== item.key).map((card) => ({ title: card.title, column: card.column, label: card.label })),
        outOfScope: await readOutOfScope(folder),
        code: { path, checkout: !inWorktree }
      }
    )
    const at = new Date().toISOString()
    await questionsStore.change(folder, (state) => {
      const now = questionsOf(state, item.key).find((entry) => entry.n === n)
      if (now) {
        now.run = { key: spec.key, taskId: null, lead: lead.id, at }
        now.status = 'answered'
      }
    })
    const before = inCheckout ? checkoutBefore : path ? await worktreeState(path).catch(() => null) : null
    try {
      const started = await launch(folder, lead.id, spec.key, 'answer', spec.title, { worktree: worktree as string, card: lock.key, ...(before ? { before } : {}) })
      await questionsStore.change(folder, (state) => {
        const now = questionsOf(state, item.key).find((entry) => entry.n === n)
        if (now?.run?.key === spec.key) now.run.taskId = started.taskId
      })
      return { name: started.name, taskId: started.taskId }
    } catch (error) {
      // A launch Orca refused leaves the answer due for a retry. A timeout keeps its run.
      if (!(error instanceof OrcaError && error.timedOut)) {
        await rm(spec.specPath, { force: true })
        await questionsStore.change(folder, (state) => {
          const now = questionsOf(state, item.key).find((entry) => entry.n === n)
          if (now?.run?.key === spec.key) now.run = null
        })
      }
      throw error
    }
  }

  /**
   * The card an answer names: of several cards with its title, the one with the lead's questions, so the command a merged
   * card printed reaches it even after a newer card took its title. Without such a card, the cards as any request finds them.
   */
  async function answerCard(folder: string, task: string): Promise<BoardItem | { error: string }> {
    const items = [...fullItems.values()]
    const asked = new Set((await questionsStore.read(folder)).questions.map((question) => question.card))
    const found = findRequestCard(task, items.filter((item) => asked.has(item.key)))
    return 'error' in found ? findRequestCard(task, items) : found
  }

  /**
   * `orchestra-board answer` records the person's answer or dismissal, or marks an action or an answer kept with
   * no lead done. The reply names any agent that relayed the person's answer. A text answer goes to the lead
   * (startAnswers) when one can act on it. Otherwise it stays open until the person marks it done or dismisses it.
   */
  async function answerQuestionRequest(folder: string, request: AnswerRequest, card: BoardItem): Promise<RequestOutcome> {
    const config = await readConfig(folder)
    const relay = request.agent ? namedAgent(request.agent, config.agents, config.renamed) : null
    if (request.agent && !relay) return { ok: false, message: noSuchAgent(request.agent, config) }
    const input: AnswerInput = { kind: request.kind, text: request.answer, relayedBy: relay?.id ?? null }
    const lead = answerLead(config)
    const at = new Date().toISOString()
    // The lead whose run on this answer still acts when the person dismisses it: its report is then left alone.
    let acting: string | null = null
    let action = false
    let keptCommand = ''
    const refused = await questionsStore.change(folder, async (state) => {
      const drafts: LogDraft[] = []
      const mine = questionsOf(state, card.key)
      const refusal = answerRefusal(card, mine, request.question, input, agentNameOf)
      if (refusal) return refusal
      const question = mine.find((entry) => entry.n === request.question) as QuestionRecord
      acting = answerRunning(question) && question.run ? agentNameOf(question.run.lead) : null
      action = isAction(question)
      drafts.push(answeredDraft(question, input, at, agentNameOf))
      recordAnswer(question, input, at)
      if (input.kind === 'answer' && 'none' in lead) {
        question.acted = noLead(lead.none, at)
        keptCommand = answerCommand(question)
        drafts.push(actedDraft(question, question.acted))
      } else if (input.kind === 'answer' && 'inactive' in lead) question.status = 'waits-for-lead'
      // The answer is recorded either way: the log only tells. A line the log could not take is kept in the worker's
      // memory and goes out with its next write, unless the worker stops first.
      await events.write(folder, drafts)
      return null
    })
    if (refused) return { ok: false, message: refused }
    await refreshQuestionCounts(folder)
    void load(true)
    const what = `question ${request.question} of "${card.title}"`
    if (input.kind === 'dismiss' && acting) return { ok: true, message: `Dismissed ${what}: it is closed, and what ${acting}'s run on it still reports is left alone.` }
    if (input.kind === 'dismiss') return { ok: true, message: `Dismissed ${what}: it is closed, and no lead acts on it.` }
    if (input.kind === 'done') return { ok: true, message: `${action ? 'Action' : 'Question'} ${request.question} of "${card.title}" is done.` }
    const said = relay ? `Your answer (relayed by ${relay.name})` : 'Your answer'
    if ('none' in lead) return { ok: true, message: `${said} to ${what} is kept, with no lead to act on it (${lead.none}). Act on it yourself, then close it with ${keptCommand}.` }
    if ('inactive' in lead) return { ok: true, message: `${said} to ${what} is kept and waits for the lead: ${lead.inactive.name} is inactive, and acts on it once active again.` }
    return { ok: true, message: `${said} to ${what} is recorded. ${lead.lead.name} acts on it in a read-only run.` }
  }

  /** Card rounds (`<key>#<round>#<status>`) whose commits this worker saved after the round ended (saveReportedRounds). */
  const savedRounds = new Set<string>()
  /** The last save error logged for a card round, so a save that keeps failing is logged once, not every pass. */
  const roundSaveErrors = new Map<string, string>()

  /**
   * When a worker's round ends (it reported, or failed), the board saves that round's commits on the task branch to
   * state/history/<spec>.json, keeping the rounds saved before: a later round amends the task's one commit, and the
   * Report tab then shows the commit saved for a round whose commit is no longer on the branch. A round is marked
   * saved only once its save succeeds, so a failed git read is tried again on the next pass. Done cards are left to
   * the cleanup's save (cleanUpCard), which writes the same file before the branch goes. A read overlapped by a
   * rename leaves its rounds for the next pass, with the right history path.
   */
  async function saveReportedRounds(folder: string, read: ReadonlyMap<string, BoardItem>, readRenameVersion: number | null): Promise<void> {
    for (const item of read.values()) {
      if (stopped || readRenameVersion !== renameVersion) return
      if (item.column === 'Done' || !isTaskCard(item) || !item.taskId) continue
      if (item.status !== 'completed' && !countsAsFailed(item)) continue
      const branch = safeBranch(item.branch)
      // The status is in the key: a Retry keeps the round, and its final commit is saved again when it reports.
      const mark = `${item.key}#${roundOf(item)}#${item.status}`
      if (!branch || savedRounds.has(mark)) continue
      try {
        await saveCardHistory(folder, item, { repoRoot: dirname(folder), branch })
        if (readRenameVersion !== renameVersion) return
        savedRounds.add(mark)
        roundSaveErrors.delete(mark)
      } catch (error) {
        const text = errorMessage(error)
        if (roundSaveErrors.get(mark) !== text) orca.log(`The commits of round ${roundOf(item)} of "${item.title}" were not saved: ${text}`)
        roundSaveErrors.set(mark, text)
      }
    }
  }

  /** A new Jev decision may name the reviewer a reported card waits for: a pass then starts it without a refresh. */
  async function reviewDecided(): Promise<void> {
    try {
      if (!cache?.ok || stopped) return
      const folder = await teamFolder()
      if (!folder) return
      const config = await readConfig(folder)
      if (config.board.reviews !== 'auto' || config.board.picker !== 'jev') return
      const decided = engine.current()
      for (const item of fullItems.values()) {
        if (needsReviewer(item) && !reviewTried.has(`${item.key}#${roundOf(item)}`) && boardReviewer(item, config, decided)) return boardPass()
      }
    } catch (error) {
      orca.log(`The cards waiting for a reviewer were not checked after Jev's answer: ${errorMessage(error)}`)
    }
  }

  /**
   * After each refresh: a card whose dependencies are all Done (the board no longer marks it waiting) starts by
   * itself once a worker slot is its own (worker-slots.ts); until then it gets its worker and waits in the queue. Its
   * assignee does it; without one the team's picker decides, and when it cannot, a person picks.
   * Reviews start after this, in their own pass (startReviews).
   * An automatic start refused for uncommitted work in the team's checkout (an inbox card's or a ready card's) is
   * tried again after each refresh, once the checkout is clean or the card runs in the current checkout. The board
   * remembers such a card in the plugin storage (CheckoutWait), so a reload in between does not lose it.
   */
  const readyTried = new Set<string>()
  // A follow-up a triage wrote (`**Start:** manual`) is never started by a dependency: only by the person's Start.
  const readyToStart = (item: BoardItem) => unstarted(item) && item.dependsOn.length > 0 && !item.startManual

  /** Whether the team's checkout has uncommitted work, by team folder: git runs once a pass (boardPass clears it); a failed read counts as not clean. */
  const dirtyReads = new Map<string, Promise<boolean>>()
  function checkoutDirty(folder: string): Promise<boolean> {
    let read = dirtyReads.get(folder)
    if (!read) {
      read = uncommittedFiles(dirname(folder), folder).then(
        (files) => files.length > 0,
        (error: unknown) => {
          orca.log(errorMessage(error))
          return true
        }
      )
      dirtyReads.set(folder, read)
    }
    return read
  }

  /**
   * The worker-slot queue's cards: those a start site would start by itself now if a slot were free, by the sites' own
   * tests. An inbox card on pickWait with its worker, not started, whose launch did not fail in this run of passes
   * (retryPicks); a card not on pickWait whose dependencies are Done, with its worker, not tried yet (startReady); a card
   * on CheckoutWait that would not be refused again (stillWaits). A card a person's Start waits on is busy, not queued.
   * A card the person queued (Start next…) that Start would start now, unless its start would be refused for the
   * checkout's uncommitted work (`checkout`: it waits for a clean checkout out of line, so it never takes or blocks a
   * slot); only startQueued starts these. Apart from those, a card that waits for its dependencies or removed cards, a
   * manual card, a card with no worker yet, and a task Orca queues on its own dependencies are never in it.
   */
  async function queueCandidates(folder: string, config: TeamConfig): Promise<{ keys: string[]; checkout: string[]; queued: Record<string, QueuedStart> }> {
    const picking = new Set(await pickWait.keys(folder))
    const waiting = new Set(await checkoutWait.keys(folder))
    const queued = await startQueue.entries(folder)
    const found: string[] = []
    const checkout: string[] = []
    for (const item of fullItems.values()) {
      const key = item.key
      if (cards.busy(key, 'start') || removing.keys.has(key)) continue
      if (queued[key]) {
        if (!startable(item)) continue
        const refused = await stillWaits(folder, key, config, () => checkoutDirty(folder)).catch(() => false)
        if (refused) checkout.push(key)
        else found.push(key)
      } else if (picking.has(key)) {
        if (awaitingWorker(item) && unstarted(item) && item.persona !== '-' && !pickTried.has(key)) found.push(key)
      } else if (waiting.has(key)) {
        const refused = await stillWaits(folder, key, config, () => checkoutDirty(folder)).catch(() => false)
        if (unstarted(item) && !item.startManual && !refused) found.push(key)
      } else if (readyToStart(item) && item.persona !== '-' && !readyTried.has(key)) found.push(key)
    }
    return { keys: found, checkout, queued }
  }

  /**
   * The slots taken now and the queue (worker-slots.ts), from the board's last read, the marks, the Merge sections, the
   * run records and the starts under way. `extra`: the card a start site holds under its lock, as it is now (its worker
   * picked, not on the board read yet), ranked as one of the queue.
   */
  async function slotState(folder: string, config: TeamConfig, extra?: { key: string; item: BoardItem }): Promise<{ plan: SlotPlan; busy: Set<string>; checkout: string[]; queued: Record<string, QueuedStart> }> {
    const items = [...fullItems.values()]
    const resolving = (await mergeViews.all(folder))
      .filter((view) => view.phase === 'resolving' && view.resolver && !view.resolver.waiting && !(view.resolver.pausedAt && !view.resolver.activeAt))
      .map((view) => view.key)
    const startingKeys = [...starting.keys(), ...items.filter((item) => cards.busy(item.key, 'start')).map((item) => item.key)]
    const input = {
      items,
      renamed: config.renamed,
      marks: attention.current(folder),
      resolving,
      runs: await readRuns(folder),
      now: Date.now(),
      starting: startingKeys,
      removing: removing.keys,
      aliases: Object.fromEntries([...renamedSinceRead, ...linkedSinceRead])
    }
    const busy = busyCards(input)
    // A card busy in the read the pass's in-flight steps saw keeps its slot until they have seen the newer one (passRead).
    if (passRead && passRead !== fullItems) for (const key of busyCards({ ...input, items: [...passRead.values()] })) if (fullItems.has(key)) busy.add(key)
    // A card that holds a slot already (a person started it, and the board's read does not show it yet) is not queued.
    const found = await queueCandidates(folder, config)
    const candidates = found.keys.filter((key) => !busy.has(key))
    const listed = extra ? [...items.filter((item) => item.key !== extra.key), { ...extra.item, key: extra.key }] : items
    if (extra) candidates.push(extra.key)
    const plan = slotPlan({ items: listed, candidates, readySince: await readySince.entries(folder), busy: busy.size, max: maxWorkersOf(config.board.maxWorkers) })
    return { plan, busy, checkout: found.checkout.filter((key) => !busy.has(key)), queued: found.queued }
  }

  /**
   * Whether a card may start now by itself: it is among the first free slots of the queue. A card that holds a slot
   * already (started under another name since the board's read) is let through: its start is refused as started.
   */
  async function slotFree(folder: string, config: TeamConfig, lock: CardLock, item?: BoardItem): Promise<boolean> {
    const { plan, busy } = await slotState(folder, config, item ? { key: lock.key, item } : undefined)
    return lock.names.some((name) => busy.has(name)) || startsNow(plan, lock.key)
  }

  /** The cards that hold a slot now, by the names the board's read lists. */
  async function busyNow(folder: string, config: TeamConfig): Promise<Set<string>> {
    return (await slotState(folder, config)).busy
  }

  /**
   * A card the gate holds back gets its worker now, as a start would, after the same check (a spec Orca has a task
   * for is never renamed), and starts once a slot is its own.
   */
  async function assignHeld(folder: string, config: TeamConfig, lock: CardLock, item: BoardItem, agentId: string, how: PickHow | undefined): Promise<void> {
    if (item.persona === agentId && !how) return
    await refuseEditAfterStart(folder, lock, item)
    await assignCard(folder, config, lock, item, agentId, how)
  }

  /**
   * Whether a card stays queued this pass, read before its lock: it is in the queue, behind the free slots. A card the
   * board's read does not show queued (changed meanwhile, or not on it yet) goes to its lock, where the start site reads
   * it again and checks the slot once more.
   */
  async function queuedBehind(folder: string, config: TeamConfig, key: string): Promise<boolean> {
    const { plan } = await slotState(folder, config)
    const card = plan.queue.find((entry) => entry.key === key)
    return Boolean(card && card.rank >= plan.free)
  }

  /**
   * The queue as the board shows it: the slot state, the cards the person queued, and what each queued card shows
   * (slotMarks; a card the person queued that waits for a clean checkout is marked out of line).
   */
  async function slotPicture(folder: string, config: TeamConfig): Promise<{ plan: SlotPlan; busy: Set<string>; queued: Record<string, QueuedStart>; marks: Map<string, WorkerSlot> }> {
    const { plan, busy, checkout, queued } = await slotState(folder, config)
    const marks = slotMarks(plan, queued)
    for (const key of checkout) marks.set(key, { place: 0, busy: plan.busy, max: plan.max, as: null, waiting: 0, ahead: false, byYou: { agent: queued[key].agent }, checkout: true })
    return { plan, busy, queued, marks }
  }

  /**
   * Start next…'s list (readyList): every card Start would start now (none that holds a slot, starts or is being
   * removed), in the worker queue's order, then the cards that wait for unfinished cards.
   */
  async function readyNow(
    folder: string,
    config: TeamConfig,
    picture?: Awaited<ReturnType<typeof slotPicture>>,
    decisions: Record<string, Decision> = engine.current()
  ): Promise<ReadyList> {
    const { plan, busy, queued, marks } = picture ?? (await slotPicture(folder, config))
    const items = [...fullItems.values()]
    const free = (item: BoardItem) => isTaskCard(item) && !busy.has(item.key) && !removing.keys.has(item.key) && !cards.busy(item.key, 'start')
    return readyList({
      items,
      renamed: config.renamed,
      startable: items.filter((item) => free(item) && startable(item)).map((item) => item.key),
      waiting: items.filter((item) => free(item) && item.column === 'Backlog' && item.state === 'waiting' && item.specFile && !item.taskId && !waitsOnlyForRemoved(item)).map((item) => item.key),
      readySince: await readySince.entries(folder),
      slots: marks,
      queued,
      busy: plan.busy,
      max: plan.max,
      agents: config.agents,
      decisions
    })
  }

  /** What the cards that wait for a slot show, for the snapshot, and Start next…'s list; null when the queue cannot be read. */
  async function queueView(folder: string, config: TeamConfig): Promise<{ marks: Map<string, WorkerSlot>; list: ReadyList } | null> {
    try {
      const picture = await slotPicture(folder, config)
      return { marks: picture.marks, list: await readyNow(folder, config, picture) }
    } catch (error) {
      orca.log(`The queue for worker slots was not read: ${errorMessage(error)}`)
      return null
    }
  }

  /** "3 of 3 workers busy": the slots taken now, for a toast. */
  async function slotsBusy(folder: string, config: TeamConfig): Promise<string> {
    const { plan } = await slotState(folder, config)
    return `${plan.busy} of ${plan.max} workers busy`
  }

  /**
   * Once a pass, before the sites: the cards that wait to be started by the board keep when they became ready, and a
   * card seen ready for the first time is ready from now. A card that waits again (a dependency not Done), became
   * manual, started, closed or was removed loses its place. An inbox card keeps its import's stamp while it waits for
   * the picker or for a clean checkout, and a card the person queued keeps the moment they queued it, also while it waits
   * for a clean checkout; one that Start would no longer start leaves the person's queue.
   */
  async function settleQueue(folder: string): Promise<void> {
    // A read can see a moved spec while its queue entry is still under the old name.
    while (renaming) await renaming
    await startQueue.settle(folder, fullItems)
    // A rename can move specs during the storage write. Wait for their ready stamps to move before updating them.
    while (renaming) await renaming
    const queued = await startQueue.entries(folder)
    const picking = new Set(await pickWait.keys(folder))
    const waiting = new Set(await checkoutWait.keys(folder))
    const keep = [...fullItems.values()]
      .filter((item) =>
        queued[item.key] ? startable(item) : picking.has(item.key) ? awaitingWorker(item) && item.state !== 'waiting' : waiting.has(item.key) ? unstarted(item) && !item.startManual : readyToStart(item)
      )
      .map((item) => item.key)
    await readySince.stamp(folder, keep, (key) => fullItems.has(key), (key) => existsSync(specPathOf(folder, key).file))
  }

  /** Runs a launch with its card counted as holding a worker slot until the run record shows it (busyCards). */
  async function whileStarting<T>(key: string, job: () => Promise<T>): Promise<T> {
    starting.set(key, (starting.get(key) ?? 0) + 1)
    try {
      return await job()
    } finally {
      const left = (starting.get(key) ?? 1) - 1
      if (left > 0) starting.set(key, left)
      else starting.delete(key)
    }
  }

  /** Something freed a worker slot without a board read (a mark, a resolver that pauses): with cards queued, a pass starts the next. */
  function slotFreed(): void {
    if (slotView.size) boardPass()
  }

  /** "(4 of 3 workers)" after a person's start that took the board beyond its limit; '' within it. */
  async function beyondLimit(folder: string, lock: CardLock): Promise<string> {
    try {
      const { plan, busy } = await slotState(folder, await readConfig(folder))
      // The card counts under whichever name the board's read lists it.
      const count = plan.busy + (lock.names.some((name) => busy.has(name)) ? 0 : 1)
      return count > plan.max ? ` (${count} of ${plan.max} workers)` : ''
    } catch {
      return ''
    }
  }

  /** Notes an automatic start refused for the checkout's uncommitted work, so startReady tries it again. */
  async function waitForCheckout(error: unknown, folder: string, key: string): Promise<unknown> {
    if ((error as { uncommitted?: boolean }).uncommitted) await checkoutWait.add(folder, key)
    return error
  }

  /** Whether a card that waits for the checkout would be refused again: it starts in a new worktree and the checkout is not clean. */
  async function stillWaits(folder: string, key: string, config: TeamConfig, dirty: () => Promise<boolean>): Promise<boolean> {
    return ((await readSpecBranch(folder, key)) ?? config.board.branch) === 'new' && (await dirty())
  }

  async function startReady(folder: string): Promise<void> {
    const started: string[] = []
    const restarted: string[] = []
    const freed: string[] = []
    const held: string[] = []
    const config = await readConfig(folder)
    const name = (id: string) => config.agents.find((agent) => agent.id === id)?.name ?? id
    // Git runs once a pass, and only for a card that waits; a check that fails counts as not clean.
    const dirty = () => checkoutDirty(folder)
    // A refresh after queue settlement can see renamed specs before their checkout waits have moved.
    while (renaming) await renaming
    await checkoutWait.settle(folder, fullItems)
    const waiting = new Set(await checkoutWait.keys(folder))
    // An inbox card that waits for the picker is retryPicks' to start, also once its dependencies are Done: a launch
    // that failed after the picker's assign is tried again (and told about) there, once.
    const picking = new Set(await pickWait.keys(folder))
    // A card the person queued (Start next…) is startQueued's.
    const byYou = await startQueue.entries(folder)
    for (const seen of [...fullItems.values()]) {
      const retry = waiting.has(seen.key)
      // A person's start already queued on the card decides; this pass leaves the card to it.
      if ((!retry && (!readyToStart(seen) || readyTried.has(seen.key) || picking.has(seen.key))) || cards.busy(seen.key, 'start') || byYou[seen.key]) continue
      // Started already under another name (an assign), and the board's read does not show it yet: not ready again.
      if ((await busyNow(folder, config)).has(seen.key)) continue
      try {
        // A check that fails lets the start run once: its refusal, if any, says what is wrong.
        const waits =
          retry &&
          (await stillWaits(folder, seen.key, config, dirty).catch((error: unknown) => {
            orca.log(errorMessage(error))
            return false
          }))
        if (waits) continue
        // A card with its worker that waits for a worker slot stays where it is: no lock, no read of Orca's task list.
        if (seen.persona !== '-' && (await queuedBehind(folder, config, seen.key))) {
          if (await readySince.hold(folder, seen.key)) held.push(`"${seen.title}" for ${name(seen.persona)}`)
          continue
        }
        const outcome = await onCard(seen.key, AUTOMATIC, seen, async (item, lock) => {
          // A card a person made manual (or that waits again) while it waited for the checkout leaves the queue too.
          if (!(retry ? unstarted(item) && !item.startManual : readyToStart(item))) {
            readyTried.add(seen.key)
            return null
          }
          // Under every name the card has: an assign renames it before the board reads it again.
          const tried = () => {
            readyTried.add(seen.key)
            readyTried.add(lock.key)
          }
          const choice: WorkerChoice = item.persona !== '-' ? { agent: item.persona, why: '' } : await chooseWorker(item, config)
          const agentId = choice.agent
          if (!agentId) {
            tried()
            await notifyWait(folder, { key: waitKey('assign', lock.key), kind: 'waits', title: 'Waits for you', body: `"${item.title}" is ready (its dependencies are Done) but has no assignee: ${choice.why}.`, tone: 'warning', item })
            return null
          }
          const wasHeld = (await readySince.entries(folder))[lock.key]?.held === true
          if (!(await slotFree(folder, config, lock, { ...item, persona: agentId }))) {
            await assignHeld(folder, config, lock, item, agentId, choice.how)
            return { queued: true, name: name(agentId), key: lock.key, wasHeld }
          }
          // Tried from here on: a start that fails is not tried again by itself (a refusal for the checkout is).
          await checkoutWait.delete(folder, lock.key)
          const run = await startCard(folder, lock, item, agentId, 'start', () => assignCard(folder, config, lock, item, agentId, choice.how))
            .catch(async (error: unknown) => {
              throw await waitForCheckout(error, folder, lock.key)
            })
            .finally(tried)
          return { queued: false, name: run.name, key: lock.key, wasHeld }
        })
        if (!outcome) continue
        if (outcome.queued) {
          if (await readySince.hold(folder, outcome.key)) held.push(`"${seen.title}" for ${outcome.name}`)
          continue
        }
        ;(outcome.wasHeld ? freed : retry ? restarted : started).push(`"${seen.title}" by ${outcome.name}`)
      } catch (error) {
        const flags = error as { started?: boolean; changed?: boolean; uncommitted?: boolean }
        // A card already refused was told about once; trying it again in a race with a new change only logs. So does a
        // card someone changed or removed while the start waited for its lock: the next pass reads it as it is then.
        if (flags.started || flags.changed || (flags.uncommitted && retry)) orca.log(errorMessage(error))
        else if (flags.uncommitted) notice(`Not started: "${seen.title}" (${errorMessage(error).replace(/\.$/, '')}). ${startsOnceClean(1)}`, 'warning')
        else await notifyWait(folder, { key: waitKey('start', seen.key), kind: 'waits', title: 'Waits for you', body: `"${seen.title}" is ready but did not start: ${errorMessage(error)}`, tone: 'warning', item: seen })
      }
    }
    if (started.length) notice(`Dependencies done. Started ${started.join(', ')}.`, 'success')
    if (restarted.length) notice(`The team's checkout is ready. Started ${restarted.join(', ')}.`, 'success')
    if (freed.length) notice(`A worker slot freed up. Started ${freed.join(', ')}.`, 'success')
    if (held.length) notice(`Ready, and queued for a worker slot (${await slotsBusy(folder, config)}): ${held.join(', ')}.`, 'success')
    if (started.length || restarted.length || freed.length || held.length) void load(true)
  }

  /** A line for the board's toast and the plugin log. */
  function notice(message: string, tone: 'success' | 'warning'): void {
    orca.log(message)
    orca.panels.post('board.notice', { message, tone })
  }

  /** Whether Settings → Board lets the board show this event's desktop notification (its kinds are on unless switched off). */
  async function notifies(event: BoardEvent): Promise<boolean> {
    const values = new Map<string, boolean>()
    for (const key of [NOTIFY_SETTINGS.all, ...notifyKinds(event).map((kind) => NOTIFY_SETTINGS[kind])]) {
      if (!values.has(key)) values.set(key, (await orca.settings.get(key).catch(() => undefined)) !== false)
    }
    return showsNotification(event, (key) => values.get(key) ?? true)
  }

  /**
   * Tells the person about an event once, whatever reloads come between: Orca's desktop notification, which reaches
   * them with the board closed, and the board's toast (`toast` false: the caller's own message says it already).
   */
  async function notify(folder: string, event: BoardEvent, toast = true): Promise<void> {
    if (await sent.has(folder, event.key)) return
    await sent.add(folder, [event.key, ...(event.also ?? [])])
    if (toast) notice(event.body, event.tone)
    else orca.log(event.body)
    if (stopped || !(await notifies(event))) return
    try {
      await orca.host.call('notifications.show', { title: event.title, body: event.body })
    } catch (error) {
      orca.log(`The desktop notification was not shown: ${errorMessage(error)}`)
    }
  }

  /**
   * A wait the board raises outside a read (a card that cannot start or has no assignee), told and logged. The log does
   * not follow the notification settings or what was told; notifyBoard logs what a read says through the log's own diff.
   */
  async function notifyWait(folder: string, event: BoardEvent, toast = true): Promise<void> {
    const draft = eventDraft(event, (item) => cardOf(item))
    if (draft) await events.write(folder, [draft])
    await notify(folder, event, toast)
  }

  /**
   * After each refresh, what the cards say that the person has not been told yet: a worker's report, a review's
   * verdict, a task that failed, a card whose reviewer the person picks. The first time the board reads a team
   * folder, what it shows is not news: it is recorded as told.
   */
  async function notifyBoard(folder: string): Promise<void> {
    if (!cache?.ok || !teamState) return
    // Save and hand over reports before telling so the first notice and log line count the saved items.
    // A refresh can replace fullItems at any await. Leave newly finished triages to the pass that prepares their reports.
    const config = teamState.config
    const read = fullItems
    // The read's start and rename version travel with it: a refresh may replace fullItems at any await below.
    const readAt = fullItemsReadAt
    const readRenameVersion = fullItemsRenameVersion
    const removingAtRead = new Set(removing.keys)
    await saveMissedReports(folder, [...read.values()], readRenameVersion).catch((error) => orca.log(`The reports the mail missed were not kept: ${errorMessage(error)}`))
    await handOverTriageReports(folder, read, config.renamed, readRenameVersion)
    const pending = await reviewWait.entries(folder)
    const all = [...read.values()]
    const owner = (item: BoardItem) => cardOf(item, read, config.renamed)
    // A removal can clear its guard while this pass waits, even though the pass still holds its stopped worker.
    const items = all.filter((item) => !removingAtRead.has(item.key) && !removing.keys.has(item.key))
    const decided = engine.current()
    const asked = new Set(cardsNeedingReviewer({ items, board: config.board, agents: config.agents, decisions: decided, renamed: config.renamed, reviewFailed: [...reviewErrors.keys()] }).map((item) => item.key))
    const name = (persona: string) => findAgent(persona, config.agents, config.renamed)?.name ?? persona
    const told = [
      ...boardEvents(items, {
        name,
        cardOf: owner,
        waitsForReviewer: (item) => asked.has(item.key),
        // The lead triages what the approved round leaves over, so the card is not ready to merge yet.
        triageFollows: (card) => {
          const id = card.reviewer?.persona ?? ''
          const reviewer = { id, name: name(id) }
          // Every round's follow-ups count, read from the bodies (whom they came from does not matter here).
          const { earlier } = triageRounds(card, items, { runs: [], agents: config.agents, renamed: config.renamed }, null)
          return Boolean(triagePlan(card, card.reviewer ? read.get(card.reviewer.key) : null, config.board, config.agents, reviewer, { earlier }))
        },
        roundsUsed: (item) => roundsUsedHold(item, config.board.reviewRounds),
        reviewRounds: config.board.reviewRounds,
        // Its review runs or the board starts it in this pass: a reviewer of this round, a start cut off, or a pick by
        // the rule. A card in `asked` whose board start failed (reviewFailed) is not counted as starting: boardReviewer
        // still names a reviewer for it, yet it waits for you in the decisions bar, and boardEvents asks this before
        // waitsForReviewer, so its report would read that the review starts next to the notice to pick a reviewer.
        reviewStarts: (item) =>
          Boolean(item.reviewer && item.reviewer.round === roundNumber(item)) ||
          Boolean(pending[item.key] && reviewWaits(item, pending[item.key])) ||
          (needsReviewer(item) && !asked.has(item.key) && Boolean(boardReviewer(item, config, decided)))
      }),
      ...reviewerWaits(items.filter((item) => asked.has(item.key)), name)
    ]
    // The event log first, whatever was told before: the read against the board's last view, and what the board tells.
    const drafts = told.flatMap((event) => eventDraft(event, owner) ?? [])
    const resolvers = new Map(mergeViews.current(folder).flatMap((view) => (view.phase === 'resolving' && view.resolver ? [[view.key, view.resolver.agent] as const] : [])))
    // Keep active removals in view until Remove card writes their event. Drop removals that finished during the wait.
    const stillOnBoard = all.filter(({ key }) => !removingAtRead.has(key) || removing.keys.has(key) || fullItems.has(key))
    const observed = withAttention(stillOnBoard, attention.current(folder))
    const watchState = cardsState(observed, owner, resolvers, readAt, config.renamed)
    await events.observe(folder, observed, drafts, { name, cardOf: owner, agents: config.agents, renamed: config.renamed })
    // The lead's questions after the triage that asked them, and what came of the answers.
    await questionsPass(folder, read, finishedTriages(all, config.renamed)).catch((error) => orca.log(`The lead's questions were not read: ${errorMessage(error)}`))
    // A watch can exit as soon as this file says Done. Publish it after the log has written or reported its failure.
    await events.writeCards(folder, watchState).catch((error) => orca.log(`state/cards.json was not written: ${errorMessage(error)}`))
    if (!(await sent.seeded(folder))) {
      await sent.add(folder, told.flatMap((event) => [event.key, ...(event.also ?? [])]), true)
      return
    }
    for (const event of told) {
      if (stopped) return
      await notify(folder, event)
    }
  }

  orca.panels.handle('task.create', (input) =>
    taskCall(async (folder) => {
      const config = await readConfig(folder)
      const assignee = String(input.assignee ?? '')
      const direct = assignee !== 'jev' && assignee !== 'later' ? assignee : null
      const created = await createSpec(folder, config, { title: String(input.title ?? ''), priority: input.priority, agentId: direct, brief: String(input.brief ?? '') })
      // The file is on disk, so a refresh may act on the new card already (start it once its dependencies are
      // Done); the rest of the creation holds its lock.
      return cards.run(created.key, 'create', async (lock) => {
        const branch = typeof input.branch === 'string' ? input.branch.trim() : ''
        if (branch) await setSpecLine(folder, lock.key, 'Branch', branch)
        const waitsFor = (Array.isArray(input.dependsOn) ? input.dependsOn : []).map((title) => String(title).replace(/;/g, ',').trim()).filter(Boolean)
        if (waitsFor.length) await setSpecLine(folder, lock.key, 'Depends on', waitsFor.join('; '))
        if (assignee !== 'jev') {
          if (direct) await keepAssignment(folder, lock.key, lock.key, pickNow(direct, { by: 'person' }))
          return { key: lock.key, assigned: direct, message: direct ? `Created ${created.specFile}.` : `Created ${created.specFile}. You pick the agent when it starts.` }
        }
        await load(true)
        const { decision, error } = await engine.assess(lock.key)
        const pick = decision?.suggested
        if (pick && jevVerdict(pick, 'assignee').act) {
          const item = fullItems.get(lock.key)
          if (item) await refuseEditAfterStart(folder, lock, item)
          await renameCard(folder, lock, (await assignSpec(folder, config, lock.key, pick.agent)).key, pickNow(pick.agent, { by: 'jev', probability: pick.probability, anyFits: pick.anyFits }))
          const fit = decision.fits?.[pick.agent]
          return { key: lock.key, assigned: pick.agent, message: `Jev picked ${config.agents.find((agent) => agent.id === pick.agent)?.name ?? pick.agent}${fit ? ` (${fit.level})` : ''}.` }
        }
        const why = error ?? (pick ? `${jevWhyNot(pick, 'assignee')}${jevNobodyFits(pick) ? '' : `; Jev suggests ${config.agents.find((agent) => agent.id === pick.agent)?.name ?? pick.agent}`}.` : 'Jev could not decide.')
        return { key: lock.key, assigned: null, message: `Created ${created.specFile} unassigned. ${why}` }
      })
    })
  )

  /** Assign in a card's details, and `orchestra-board assign`. */
  async function assignAction(input: { key: string; agent: string | null }, target: string | CardRequest = String(input.key)): Promise<{ key: string }> {
    return withCardRequest(target, async (request) => {
      const seen = await currentItem(request)
      const editable = editableBeforeStart(seen)
      if (!editable.ok) throw codedError('invalid_params', editable.reason)
      return cardCall(request, seen, 'assign', async (item, lock, folder) => {
        await refuseEditAfterStart(folder, lock, item)
        const config = await readConfig(folder)
        const agent = input.agent ? currentAgentId(String(input.agent), config.agents, config.renamed) : null
        await renameCard(folder, lock, (await assignSpec(folder, config, lock.key, agent)).key, agent ? pickNow(agent, { by: 'person' }) : null)
        return { key: lock.key }
      })
    })
  }
  orca.panels.handle('task.assign', (input) => assignAction(input))

  // The team check's fixes (the decisions bar): set or drop an Assignee, Reviewer or Depends on line before the start.
  orca.panels.handle('task.fixLine', async (input) => {
    const line = input?.line
    if (line !== 'Assignee' && line !== 'Reviewer' && line !== 'Depends on') throw codedError('invalid_params', 'Only an Assignee, Reviewer or Depends on line can be fixed here.')
    return cards.request(String(input.key), async (request) => {
      const seen = await currentItem(request)
      const editable = editableBeforeStart(seen)
      if (!editable.ok) throw codedError('invalid_params', editable.reason)
      return cardCall(request, seen, 'fix', async (item, lock, folder) => {
        await refuseEditAfterStart(folder, lock, item)
        const value = typeof input.value === 'string' ? input.value.replace(/\s+/g, ' ').trim() : ''
        if (!value) {
          await removeSpecLine(folder, lock.key, line)
          return { key: lock.key, message: `Dropped the ${line} line of "${item.title}".` }
        }
        if (line === 'Depends on') {
          const titles = value.split(';').map((title) => title.trim()).filter(Boolean)
          await removeSpecLine(folder, lock.key, line)
          await setSpecLine(folder, lock.key, line, titles.join('; '))
          return { key: lock.key, message: `"${item.title}" depends on ${titles.join('; ')} now.` }
        }
        const config = await readConfig(folder)
        const agent = resolveAgentRef(value, config.agents, config.renamed)
        if (!agent) throw codedError('invalid_params', `"${value}" is not an active agent with a CLI.`)
        if (line === 'Reviewer' && agent.id === item.persona) throw codedError('invalid_params', 'The implementer cannot review their own work.')
        await setSpecLine(folder, lock.key, line, agent.id)
        return { key: lock.key, message: `The ${line} of "${item.title}" is ${agent.name} now.` }
      })
    })
  })

  orca.panels.handle('task.priority', (input) => cards.request(String(input.key), async (request) => {
    const seen = await currentItem(request)
    const editable = editableBeforeStart(seen)
    if (!editable.ok) throw codedError('invalid_params', editable.reason)
    return cardCall(request, seen, 'priority', async (item, lock, folder) => {
      await refuseEditAfterStart(folder, lock, item)
      await setPriority(folder, lock.key, input.priority)
      return { key: lock.key }
    })
  }))

  // A working session: the agent's CLI in a new terminal of the workspace the team works in, told who it is
  // and how to write tasks. It starts through `orca agent launch`, which takes the agent's model and effort
  // (launchFlags, as every start) and types the first message; the host's agent.launch takes neither.
  // It writes no file: every refresh and team edit keeps the team files current, and a write here would make
  // Orca reload a development plugin whose folder holds the team, in the middle of this request.
  // The orchestra-board command's `session --new-tab` asks for it through requests/ (runRequest), by an agent's ID or name.
  async function startSession(ref: string, topic: string): Promise<{ message: string }> {
    const timer = stepTimer()
    try {
      const folder = await timer.step('folder', () => ensureFolder())
      const config = await timer.step('config', () => readConfig(folder))
      const agent = findAgent(ref, config.agents, config.renamed) ?? namedAgent(ref, config.agents, config.renamed)
      if (!agent) throw codedError('invalid_params', `There is no agent "${ref}".`)
      if (!agent.agent) throw codedError('invalid_params', `${agent.name} has no Agent CLI (a lead). Give it one in Settings → Agents to start a session.`)
      if (!agent.active) throw codedError('invalid_params', `${agent.name} is inactive. Activate the agent in Settings first.`)
      const repo = dirname(folder)
      const { workspaces: all } = await timer.step('workspaces', () => orca.host.call('workspace.list'))
      const owner = ownerOf(repo, all)
      if (!owner) throw codedError('action_failed', `No Orca workspace holds ${repo}, where the team works. Add it to Orca, or move the team folder in Settings → Board.`)
      const hasTeamPrompt = Boolean(agent.team && existsSync(join(folder, 'teams', `${agent.team}.md`)))
      const picksAgents = config.board.picker === 'lead' && config.board.lead === agent.id
      const prompt = sessionPrompt({ agent, teamFolder: folder, hasTeamPrompt, topic, picksAgents })
      const cli = agent.agent
      const { retried } = await timer.step('agent launch', () => launchSession(childEnv(process.env), `${agent.id}@${owner.id}`, sessionLaunchArgs(agent, owner, prompt)))
      orca.log(`Session ${retried ? 'resumed' : 'started'}: ${agent.name} (${launchFlags(agent).join(' ')}) in ${owner.path} (${timer.summary()})`)
      return { message: `${agent.name} started in a new ${cli} terminal in ${basename(owner.path)}. Tasks it writes to inbox/ come to the board.` }
    } catch (error) {
      orca.log(`Session not started: ${errorMessage(error)} (${timer.summary()})`)
      throw asHostError(error)
    }
  }
  orca.panels.handle('session.start', (input) => startSession(String(input?.agent ?? ''), String(input?.topic ?? '')))

  // A Done card's details offer Clean up while it still holds sessions, or a Merged card its worktree: cards done
  // before the board cleaned up, a review still running when the card was Closed, and a cleanup that failed. Only
  // Merged removes the worktree and branch. Stop lets the refresh finish any cleanup that was waiting for a lead.
  orca.panels.handle('task.cleanup', (input) => cards.request(String(input.key), async (request) => {
    const seen = await currentItem(request)
    const refuse = (item: BoardItem) => {
      if (item.column !== 'Done') throw codedError('invalid_params', `Only a Done card is cleaned up; "${item.title}" is ${item.label}.`)
    }
    refuse(seen)
    return cardCall(request, seen, 'cleanup', async (item, lock, folder) => {
      refuse(item)
      if (input.stop === true) {
        const stopped = await stopCleanupRuns(folder, item, lock.key)
        if (stopped) {
          orca.log(`Stop for cleanup of "${item.title}": ${stopped.message}`)
          return { message: stopped.message, waits: true, ...(stopped.notStopped.length ? { notStopped: stopped.notStopped } : {}) }
        }
      }
      const cleaned = await cleanUpCardResult(folder, item, lock.key, item.state === 'merged')
      const message = cleaned.message || 'Nothing was left to clean up.'
      orca.log(`Clean up of "${item.title}": ${message}`)
      if (item.state === 'merged') await cleanedAfterMerge(folder, item, message, cleaned.result)
      return cleaned.waits ? { message, waits: true } : { message }
    })
  }))

  /**
   * A cleanup on a card Approve & merge landed (Clean up, or the cleanup the board ran by itself): its Merge section says
   * what it did, and whether anything is left (`left`, when the caller read it already). The merge's warning said a
   * refresh would finish the card; once the cleanup ran, it is no longer true and the warning goes. `afterSave` runs
   * after the section holds the outcome and before the event, or before returning when it was not saved.
   */
  async function cleanedAfterMerge(
    folder: string,
    item: BoardItem,
    message: string,
    result: CleanupResult | null,
    { left, logCleanup, afterSave }: { left?: boolean; logCleanup?: boolean; afterSave?: () => Promise<void> } = {}
  ): Promise<void> {
    let saved = false
    try {
      const file = historyFile(folder, item.key)
      if (!file) return
      const history = await readHistoryForWrite(file, item.key)
      if (!history?.landing) return
      const next: MergeView = { ...history.landing, message: null, cleanup: message, cleanupLeft: left ?? (await leftAfterCleanup(folder, item)), cleanupResult: result, updatedAt: new Date().toISOString() }
      await writeLanding(folder, item, history.branch, next)
      saved = true
      // The Merge section holds the outcome: the caller drops the wait it kept before the event goes out.
      await afterSave?.()
      orca.panels.post('merge.changed', next)
      if (logCleanup) await events.write(folder, mergeDrafts(history.landing, next, mergeCard(item.key, item), next.updatedAt))
    } catch (error) {
      orca.log(`The Merge section of "${item.title}" was not updated after Clean up: ${errorMessage(error)}`)
    } finally {
      if (!saved) await afterSave?.()
    }
  }

  /** The Orca tasks and card keys of each removal running now: the board's own passes leave them alone meanwhile. */
  const removing = { keys: new Set<string>(), taskIds: new Set<string>() }

  function taskDispatch(taskId: string, runs: RecordedRun[], workers: WorkerRow[]): string | undefined {
    return runs.filter((run) => run.taskId === taskId && run.dispatchId).at(-1)?.dispatchId ?? workers.find((row) => row.taskId === taskId && row.dispatchId)?.dispatchId
  }

  /**
   * What Remove card would do to the card, read from the board, Orca and git; nothing changes. `running` carries the
   * dispatch to stop for each running task, and `cancel` each unfinished task to cancel after the stops; `refused`
   * says why the card cannot be removed now.
   */
  async function removalPlan(
    folder: string,
    item: BoardItem,
    replacedBy: string | null = null
  ): Promise<{ plan: RemovalPlan; moves: ReplacementMoves | null; running: Array<{ dispatchId: string; what: string }>; cancel: RemovalTask[]; otherRun: RemovalTask[]; taskIds: string[]; keys: string[]; files: string[]; fileTasks: Record<string, string[]>; branch: string | null }> {
    const repoRoot = dirname(folder)
    const deps = cleanupDeps()
    const items = [...fullItems.values()]
    const config = teamState?.config
    const runs = await readRuns(folder)
    const parts = cardRemoval(folder, item, items, runs, config?.renamed)
    const taskIds = parts.tasks.map((task) => task.taskId)
    const unread: string[] = []
    const workers = await listAllWorkers(deps.orca).catch((error: unknown) => {
      unread.push(`Orca's worker list (${errorMessage(error)})`)
      return null
    })
    const name = (id: string) => (config ? findAgent(id, config.agents, config.renamed)?.name : undefined) ?? id
    // The board's Run says which of the card's tasks Orca lets the board update, and the status of a task the board
    // shows on no card. Read once when the card has a task it may have to cancel.
    const boardRun = (await readBoardHome(folder)).runId
    const orcaStatus = new Map<string, string>()
    let boardTasksRead = false
    const needsOrca = parts.tasks.some((task) => task.status === null || UNFINISHED_TASK_STATUS.has((task.status ?? '').toLowerCase()))
    if (boardRun && needsOrca) {
      try {
        const rows = await listRunTasks(childEnv(process.env), boardRun)
        boardTasksRead = true
        for (const row of rows) if (typeof row.status === 'string') orcaStatus.set(row.id, row.status.toLowerCase())
      } catch (error) {
        unread.push(`its Orca tasks' statuses (${errorMessage(error)})`)
      }
    }
    const refusals: string[] = []
    const work: RemovalWork[] = []
    const running: Array<{ dispatchId: string; what: string }> = []
    const cancel: RemovalTask[] = []
    const otherRun: RemovalTask[] = []
    for (const task of parts.tasks) {
      const rows = (workers ?? []).filter((row) => row.taskId === task.taskId)
      // The board's read of a card's task decides; a task it shows on no card runs while Orca keeps its worker open.
      const live = task.status === null ? rows.some((row) => row.terminalState !== 'released' && !ENDED_WORKERS.has(row.state ?? '')) : task.status === 'dispatched' || (task.status === 'blocked' && !task.workerEnded)
      const what = `${name(task.agent)}'s ${REMOVAL_WORK_LABEL[task.kind]}`
      const status = (task.status ?? orcaStatus.get(task.taskId) ?? '').toLowerCase()
      // A task with no status anywhere is cancelled when its worker still runs: a live worker means it has not finished.
      if (status ? UNFINISHED_TASK_STATUS.has(status) : live) {
        // With no saved Run, a cancel would create an empty Run. Every unfinished task predates it, so leave them all alone.
        if (!boardRun) {
          otherRun.push({ taskId: task.taskId, what })
        } else if (boardTasksRead) {
          // Orca refuses a status update for a task outside the board's Run.
          const orca = orcaStatus.get(task.taskId)
          if (orca) {
            if (UNFINISHED_TASK_STATUS.has(orca)) cancel.push({ taskId: task.taskId, what })
          } else otherRun.push({ taskId: task.taskId, what })
        } else {
          // The Run list could not be read: the task's recorded start, else its card's row, tells its Run.
          const card = fullItems.get(task.key)
          const runId =
            runs.filter((run) => run.taskId === task.taskId && run.runId).at(-1)?.runId ??
            (card?.taskId === task.taskId ? card.runId ?? undefined : undefined)
          if (runId && runId !== boardRun) otherRun.push({ taskId: task.taskId, what })
          else cancel.push({ taskId: task.taskId, what })
        }
      }
      if (!live) continue
      work.push({ kind: task.kind, agent: name(task.agent), taskId: task.taskId })
      const dispatchId = taskDispatch(task.taskId, runs, rows)
      if (dispatchId) running.push({ dispatchId, what })
      else refusals.push(`Orca names no dispatch of ${what} (Orca task ${task.taskId}), so the board cannot stop it`)
    }
    const branch = item.specFile ? await readSpecBranch(folder, item.key).catch(() => item.branch) : null
    let worktree: RemovalPlan['worktree'] = null
    try {
      const found = await removalWorktree(deps, repoRoot, branch)
      if (found) {
        const loss = await removalLoss(deps.git, repoRoot, found)
        const others = found.path && workers ? await sessionsInWorktree(deps, found.path, taskIds, workers) : { sessions: [], activeShells: [] }
        worktree = { path: found.path, branch: found.branch, base: found.base, commits: loss.commits, uncommitted: loss.uncommitted, activeShells: others.activeShells }
        if (others.sessions.length) refusals.push(`a session that is not this card's is open in its worktree (${others.sessions.join('; ')}): close it first`)
      }
    } catch (error) {
      unread.push(`its worktree (${errorMessage(error)})`)
    }
    if (merging.has(`${folder}|${item.key}`)) refusals.push('Approve & merge is running on it: wait until it ends')
    const replacement = replacedBy === null ? null : fullItems.get(replacedBy)
    const replacementRefusal = replacement === undefined ? 'The card named to replace it is no longer on the board: pick another.' : replacement ? replacementRefused(item, replacement) : null
    const dependents = items
      .filter((other) => other.key !== item.key && other.dependsOn.some((ref) => dependencyCard(ref, other, items, config?.renamed)?.key === item.key))
      .map((other) => other.title)
    const moves = replacement && !replacementRefusal ? replacementMoves(item, replacement, items, config?.renamed) : null
    const cycle = replacement && moves ? replacementCycle(item, replacement, items, moves, config?.renamed) : null
    const cycleRefusal = cycle ? `"${cycle[0]}" would wait for itself: ${cycle.map((title) => `"${title}"`).join(' → ')}. Edit the **Depends on:** line of one of these cards, then remove again.` : null
    const refused = removalBlocked(item) ?? replacementRefusal ?? cycleRefusal ?? (refusals.length ? `"${item.title}" cannot be removed now: ${refusals.join('; ')}.` : null)
    const steerFiles = item.specFile
      ? await steerFilesOf(folder, item.key).catch((error: unknown) => {
          unread.push(`its files in state/steers/ (${errorMessage(error)})`)
          return []
        })
      : []
    const plan: RemovalPlan = {
      key: item.key,
      title: item.title,
      refused,
      running: work,
      sessions: workers ? await countOpenSessions(workers, taskIds, folder) : 0,
      worktree,
      files: [...parts.files.filter((file) => existsSync(join(folder, file))), ...steerFiles],
      dependents,
      unread,
      replacement:
        replacement && moves
          ? {
              key: replacement.key,
              title: replacement.title,
              started: !editableBeforeStart(replacement).ok,
              moved: moves.moved.map((move) => move.item.title),
              kept: moves.kept.map((other) => other.title),
              gains: moves.gains,
              lost: moves.lost
            }
          : null
    }
    return { plan, moves, running, cancel, otherRun, taskIds, keys: parts.keys, files: parts.files, fileTasks: parts.fileTasks, branch }
  }

  /** The key of a removal's replacement from the request, or null for none. */
  const replacementKey = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null)

  orca.panels.handle('task.removePlan', async (input) => {
    try {
      if (!fullItems.size) await load(false)
      const item = fullItems.get(String(input?.key ?? ''))
      if (!item) throw codedError('invalid_params', 'That card is no longer on the board.')
      return { plan: (await removalPlan(await requireFolder(), item, replacementKey(input?.replacedBy))).plan }
    } catch (error) {
      throw asHostError(error)
    }
  })

  /**
   * The spec edits that move a removed card's links to its replacement (replacementMoves): each moved dependent's
   * `**Depends on:**` line and its History line, and the replacement's line when it has not started, with its History
   * line in any case. A started card's spec gets only the History line, below its `## Review` heading.
   */
  function relinkEdits(removed: BoardItem, replacement: BoardItem, moves: ReplacementMoves, signer: Agent | null): SpecEdit[] {
    const now = new Date()
    // The agent who asked signs the lines, as for a steer; without one, the removal is the person's.
    const by = signer ? boardAuthor({ id: signer.id, name: signer.id }) : PERSON_AUTHOR
    const edits: SpecEdit[] = moves.moved.map(({ item, entries }) => ({
      key: item.key,
      title: item.title,
      change: (text) => withReviewLine(withDependsOn(text, entries), NOW_WAITS_HEAD, nowWaitsNote(replacement.title, removed.title), now, by).text,
      done: `"${item.title}" waits for "${replacement.title}" now.`
    }))
    const { entries, gains, lost } = moves
    const told = gains.length ? `"${replacement.title}" waits for ${gains.join('; ')} too.` : lost.length ? `"${replacement.title}" has started, so it does not wait for ${lost.join('; ')}.` : `"${replacement.title}" replaces it.`
    edits.push({
      key: replacement.key,
      title: replacement.title,
      change: (text) => {
        const linked = entries ? withDependsOn(text, entries) : text
        // A removal tried again after a later step failed: the replacement says once that it replaces the card.
        return replacesLine(linked, removed.title) ? linked : withReviewLine(linked, REPLACES_HEAD, removed.title, now, by).text
      },
      done: told
    })
    return edits
  }

  /** Whether the spec's `## Review` lines say already that it replaces the card titled `title`. */
  function replacesLine(spec: string, title: string): boolean {
    const text = spec.replace(/\r\n/g, '\n')
    const review = /^## Review\s*$/m.exec(text)
    if (!review) return false
    const lines = text.slice(review.index).split('\n').slice(1)
    return reviewEntries(lines).some((entry) => entry.head === REPLACES_HEAD && entry.note === title.replace(/\s+/g, ' ').trim())
  }

  /**
   * Remove card in a card's details, and `orchestra-board remove`: under the card's lock, the steps removeCardSteps
   * runs (stop, close, remove the worktree and branch, record, delete). A step that fails throws its message, which
   * says what was done; the card stays until every step passed.
   */
  async function removeAction(input: { key: string; replacedBy?: string | null; outOfScope?: boolean }, target?: CardRequest, replacementTarget?: CardRequest, signer: Agent | null = null): Promise<{ message: string }> {
    const key = String(input.key)
    const replacedBy = replacementKey(input.replacedBy)
    const notNeeded = input.outOfScope === true
    if (!replacedBy) return withCardRequest(target ?? key, async (request) => {
      const seen = await currentItem(request)
      const refused = removalBlocked(seen)
      if (refused) throw codedError('invalid_params', refused)
      if (notNeeded && !seen.followUpOf) throw codedError('invalid_params', `"${seen.title}" is not a follow-up (it has no Follow-up of line), so it is not recorded in out-of-scope/.`)
      return cardCall(request, seen, 'remove', (item, lock, folder) => removeLocked(folder, item, lock, null, notNeeded, signer))
    })
    // A removal with a replacement names both cards: track them as the request arrives, before its first read, so an
    // assign that renames either one while it waits moves the request to the new name.
    const tracked: TrackedRequest[] = []
    const reserve = (given: CardRequest | undefined, name: string): CardRequest => {
      if (given) return given
      const entry = { key: name, ...cards.reserve(name) }
      tracked.push(entry)
      return entry.request
    }
    const removedRequest = reserve(target, key)
    const replacementRequest = reserve(replacementTarget, replacedBy)
    try {
      const seen = await currentItem(removedRequest)
      const refused = removalBlocked(seen)
      if (refused) throw codedError('invalid_params', refused)
      if (notNeeded) throw codedError('invalid_params', 'A card removed with a replacement is not recorded in out-of-scope/: name no replacement, or leave "Not needed" unticked.')
      const replacement = await requestedItem(replacementRequest)
      if (!replacement) throw codedError('invalid_params', 'The card named to replace it is no longer on the board: pick another.')
      const refusal = replacementRefused(seen, replacement)
      if (refusal) throw codedError('invalid_params', refusal)
      // The dependents whose links move. They are the board's plan, not cards the person named: a rename or start of
      // one of them while the removal waits changes what moves, so the removal is refused below.
      const movedOf = (removed: BoardItem, by: BoardItem) =>
        replacementMoves(removed, by, [...fullItems.values()], teamState?.config.renamed).moved.map((move) => move.item.key)
      const moved = movedOf(seen, replacement)
      const targets: LockTarget[] = [
        { target: removedRequest, label: 'remove' },
        { target: replacementRequest, label: 'relink' },
        ...moved.map((movedKey) => ({ target: movedKey, label: 'relink' as const }))
      ]
      const value = await onCards(targets, seen.title, async ({ removed, replacement: replacementLock }) => {
        const item = await currentItem(removed.key)
        // The replacement is read by its lock's current key: the request stops following a rename once it queues, but
        // the lock it queued on moves with the card, so a rename by a job ahead in its queue is not a refusal.
        const fresh = await itemAt(replacementLock.key)
        // A rename of the removed card or the replacement is followed: both are read and locked by their current
        // keys. A dependent that was renamed or started, or came to depend on the removed card, is a change.
        const now = fresh ? movedOf(item, fresh) : []
        if (!fresh || now.length !== moved.length || now.some((movedKey) => !moved.includes(movedKey))) {
          throw changedError(codedError('invalid_params', `The cards linked to "${item.title}" changed while the removal waited: open Remove card again to see what moves.`))
        }
        return removeLocked(await requireFolder(), item, removed, replacementLock.key, false, signer)
      })
      await load(true)
      return value
    } catch (error) {
      throw asHostError(error)
    } finally {
      // A card that queued was dropped by CardQueue.run; one the removal refused ends here.
      for (const entry of tracked) entry.end()
    }
  }

  /** One replacement removal runs at a time: a rename between two removals' sorts could invert the order they share. */
  let removalTurn: Promise<unknown> = Promise.resolve()

  /**
   * Runs `job` for one replacement removal at a time, holding the locks of every target, taken in the order of the
   * keys the targets have under the removal's turn (a rename that ends while it waits moves the request, and the lock
   * it takes, with the card). Serialising whole removals keeps two that share a card from each holding one the other
   * waits for; the removed card's and the replacement's locks are handed to the job by their current keys.
   */
  function onCards<T>(targets: readonly LockTarget[], removedTitle: string, job: (locks: { removed: CardLock; replacement: CardLock }) => Promise<T>): Promise<T> {
    const outcome = removalTurn.catch(() => undefined).then(async () => {
      const keyOf = (entry: LockTarget) => (typeof entry.target === 'string' ? entry.target : entry.target.key)
      // targets[0] is the removed card and targets[1] the replacement. A plain removal of the replacement and an
      // assign that renames the removed card into its freed name leave both requests on one name; locking one card
      // twice would hang, so this is the change the person was not shown, refused before any lock is taken.
      if (keyOf(targets[0]) === keyOf(targets[1])) {
        throw changedError(codedError('invalid_params', `The cards linked to "${removedTitle}" changed while the removal waited: open Remove card again to see what moves.`))
      }
      // Keep the first entry for each name, so a later dependent whose name matches after a rename cannot take either
      // named card's place.
      const unique = new Map<string, LockTarget>()
      for (const entry of targets) {
        const key = keyOf(entry)
        if (!unique.has(key)) unique.set(key, entry)
      }
      const ordered = [...unique.values()].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0))
      let resolveRemoved = (_: CardLock) => {}
      let resolveReplacement = (_: CardLock) => {}
      const removed = new Promise<CardLock>((resolve) => {
        resolveRemoved = resolve
      })
      const replacement = new Promise<CardLock>((resolve) => {
        resolveReplacement = resolve
      })
      const take = (index: number): Promise<T> =>
        index === ordered.length
          ? Promise.all([removed, replacement, renaming ?? Promise.resolve()]).then(([removedLock, replacementLock]) =>
              job({ removed: removedLock, replacement: replacementLock })
            )
          : cards.run(ordered[index].target, ordered[index].label, (lock) => {
              if (ordered[index].target === targets[0].target) resolveRemoved(lock)
              if (ordered[index].target === targets[1].target) resolveReplacement(lock)
              return take(index + 1)
            })
      return take(0)
    })
    removalTurn = outcome
    return outcome
  }

  /** The removal under the card's lock (and its replacement's links', when `replacedBy` names one). */
  async function removeLocked(folder: string, item: BoardItem, lock: CardLock, replacedBy: string | null, notNeeded = false, signer: Agent | null = null): Promise<{ message: string }> {
    const { plan, moves, running, cancel, otherRun, taskIds, keys, files, fileTasks, branch } = await removalPlan(folder, item, replacedBy)
    if (plan.refused) throw codedError('invalid_params', plan.refused)
    const replacement = replacedBy ? fullItems.get(replacedBy) : undefined
    const relink = replacement && moves ? { to: replacement.title, edits: relinkEdits(item, replacement, moves, signer) } : undefined
    const outOfScope = notNeeded && item.followUpOf ? await outOfScopeNote(folder, item) : undefined
    // The cancel goes with the board's Run and terminal, as its other orchestration calls do.
    let cancelHome: Promise<BoardHome> | undefined
    const cancelTask = async (taskId: string): Promise<void> => {
      cancelHome ??= boardHome(folder)
      const home = await cancelHome
      await cleanupDeps().orca(['orchestration', 'task-update', '--id', taskId, '--status', 'failed', '--result', 'cancelled', '--run', home.runId, '--from', home.terminal])
    }
    for (const key of keys) removing.keys.add(key)
    for (const taskId of taskIds) removing.taskIds.add(taskId)
    try {
      const outcome = await removeCardSteps(
        { ...cleanupDeps(), stop: stopDispatch, cancel: cancelTask },
        { repoRoot: dirname(folder), teamFolder: folder, card: { key: lock.key, title: item.title, specFile: item.specFile }, taskIds, running, cancel, otherRun, branch, files, fileTasks, keys, relink, outOfScope }
      )
      if (!outcome.ok) throw codedError('action_failed', outcome.message)
      if (item.specFile) await cleanUpSteerFiles(folder, lock.key, item.title)
      await beforeForgetRemovedForTests?.(keys)
      await forgetRemoved(folder, keys, taskIds)
      const text = `removed from the board${replacement ? `; ${replacement.title} replaces it` : ''}`
      await events.write(folder, [cardDraft({ ...item, key: lock.key }, 'removed', `removed:${lock.key}`, text, { column: null, label: null, replacedBy: replacement?.title ?? null })])
      return { message: outcome.message }
    } finally {
      // A refresh started while the steps ran (the stop's agent event starts one) read the board before the record:
      // the guard stays until a board read made after the steps, so no notice of the card and no stale card come in between.
      await freshLoad().catch(() => undefined)
      for (const key of keys) removing.keys.delete(key)
      for (const taskId of taskIds) removing.taskIds.delete(taskId)
    }
  }
  orca.panels.handle('task.remove', (input) => removeAction(input))

  /** What out-of-scope/ records of a follow-up removed as not needed: its title, the lead's Why lines, and its parent. */
  async function outOfScopeNote(folder: string, item: BoardItem): Promise<OutOfScopeNote> {
    const { parent, why } = await followUpReasons(item, [...fullItems.values()], folder, teamState?.config.renamed)
    return { title: item.title, why, parent: parent?.title ?? (item.followUpOf as string), lead: leadOf(item) }
  }

  /** What the board remembers of a removed card goes too: its merge view, its waits, its marks and its review error. */
  async function forgetRemoved(folder: string, keys: string[], taskIds: string[]): Promise<void> {
    try {
      for (const key of keys) {
        await mergeViews.delete(folder, key)
        await checkoutWait.delete(folder, key)
        await cleanupWait.delete(folder, key)
        await pickWait.delete(folder, key)
        await reviewWait.delete(folder, key)
        await readySince.delete(folder, key)
        await startQueue.delete(folder, key)
        reviewErrors.delete(key)
      }
      for (const taskId of taskIds) await attention.delete(folder, taskId)
      // Its open questions close with it; the removal's own line says so, with no line per question.
      const at = new Date().toISOString()
      await questionsStore.change(folder, (state) => closeForRemoved(state, keys, at))
      await refreshQuestionCounts(folder)
    } catch (error) {
      orca.log(`What the board remembered of a removed card was not all forgotten: ${errorMessage(error)}`)
    }
  }

  /** Review in a card's details, and `orchestra-board review`. */
  async function reviewAction(input: { key: string; reviewer?: string }, target: string | CardRequest = String(input.key)): Promise<{ message: string }> {
    return withCardRequest(target, async (request) => {
      const seen = await currentItem(request)
      const chosen = input.reviewer ? String(input.reviewer) : undefined
      return {
        message: await cardCall(request, seen, 'review', async (item, lock, folder) => {
          const done = await startReview(folder, lock, item, chosen, async (config, open) => open ?? (await pickReviewer(item, config)))
          if (!done) throw reviewedError('This round already has a review. Pick a reviewer to ask for another one.')
          return `${done.name} is reviewing it (Orca task ${done.taskId})${done.reused ? ', from the review spec this round already had' : ''}.`
        })
      }
    })
  }
  orca.panels.handle('task.review', (input) => reviewAction(input))

  /**
   * A card moved on the board: Start (to In Progress), a verdict, or changes requested. `orchestra-board start` is
   * the same move with `onlyStart`: it starts a card that has not started, and refuses any other move.
   */
  async function moveAction(input: { key: string; to: Column; verdict?: Verdict; note?: string; agent?: string }, onlyStart = false, target: string | CardRequest = String(input.key)): Promise<{ message: string; started: boolean }> {
    return withCardRequest(target, async (request) => {
      const seen = await currentItem(request)
      const first = onlyStart ? startOnly(seen) : planMove(seen, input.to)
      const note = String(input.note ?? '').trim()
      if (first.action === 'refuse') throw codedError('invalid_params', first.reason)
      // A second Start while the first is queued or running answers at once instead of waiting up to a minute for it.
      // The board's own job on the card (an inbox pick, a ready card) counts only once it starts: until then this
      // Start waits behind it, and starts the card when the pick came to nothing.
      const starts = first.action === 'start' || first.action === 'changes'
      if (starts && cards.busy(seen.key, 'start')) throw startedError(`"${seen.title}" is already starting.`)
      return cardCall(request, seen, starts ? 'start' : 'move', async (item, lock, folder) => {
        // An earlier job on the card may have moved it; the move is planned again on the card as it is now.
        const plan = onlyStart ? startOnly(item) : planMove(item, input.to)
        if (plan.action === 'refuse') throw codedError('invalid_params', plan.reason)
        if (plan.action === 'start') {
          const started = await personStart(folder, lock, item, input.agent ? String(input.agent) : undefined)
          // The person's Start never waits for a worker slot; beyond the limit it says so.
          const beyond = await beyondLimit(folder, lock)
          if (beyond) return { message: `Started "${item.title}" by ${started.name}${beyond}. Orca task ${started.taskId}.`, started: true }
          return { message: `${started.name} started on it (Orca task ${started.taskId}).`, started: true }
        }
        if (plan.action === 'verdict') {
          const verdict = input.verdict
          if (!verdict || !plan.options.includes(verdict)) throw codedError('invalid_params', `Choose one of: ${plan.options.join(', ')}.`)
          // Closing a card before its start: refused when a start got there first, as an assign is.
          if (item.state === 'not-started' || item.state === 'waiting') await refuseEditAfterStart(folder, lock, item)
          const line = await appendReview(folder, lock.key, verdict, note)
          // Approved leaves a PR open, so its sessions and worktree stay.
          const after = verdict === 'Approved' ? '' : await cleanUpCard(folder, item, lock.key, verdict === 'Merged')
          // The person sees the answer in the board; the desktop notification carries it to a closed board too.
          await notify(folder, { key: `done:${item.taskId ?? item.key}`, kind: 'done', title: `Done · ${verdict}`, body: `"${item.title}" is Done · ${verdict}.${after ? ` ${after}` : ''}`, tone: 'success' }, false)
          return { message: `Wrote "${line}" in ${item.specFile}.${after ? ` ${after}` : ''}`, started: false }
        }
        if (!note) throw codedError('invalid_params', 'Say what should change; the agent gets your note.')
        return { message: reworkMessage(await reworkCard(folder, lock, item, note)), started: true }
      })
    })
  }
  orca.panels.handle('task.move', (input) => moveAction(input))

  /**
   * The person's start of a card, under its lock: its worker (`chosen`, else its assignee, else the team's picker),
   * then startCard. `kept`: how the row's suggestion was picked, when `chosen` is that suggestion left as it was; the
   * picker is still not asked. A card the person queued (Start next…) leaves their queue once it starts.
   */
  async function personStart(folder: string, lock: CardLock, item: BoardItem, chosen?: string, kept?: PickHow): Promise<{ name: string; taskId: string; reused: boolean }> {
    const config = await readConfig(folder)
    const { agent: agentId, how } = await pickAssignee(item, config, chosen)
    const started = await startCard(folder, lock, item, agentId, 'start', () => assignCard(folder, config, lock, item, agentId, kept ?? how), 'person')
    await startQueue.delete(folder, ...lock.names)
    return started
  }

  /**
   * A card the person queued, ready from now: it takes its place in line after every card ready before it. `agentId`:
   * the worker chosen for a card with no assignee; null for a card with one. `kept`: how the row's suggestion was
   * picked, when that worker is the suggestion left as it was.
   */
  async function queueStart(folder: string, key: string, agentId: string | null, kept?: PickHow): Promise<void> {
    await startQueue.add(folder, key, kept ? { agent: agentId, how: kept } : { agent: agentId })
    await readySince.add(folder, key)
  }

  /**
   * Each pass, after the board's own starts: the cards the person queued (Start next…, `start --next`) start by
   * themselves, in the queue's order, while a worker slot is free, each as the person's Start does with the worker they
   * chose, a `**Start:** manual` card too: ticking it was their Start, given ahead. A start refused for the checkout's
   * uncommitted work keeps the card queued (queueCandidates leaves it out of line until the checkout is clean).
   * If the card changed, log the refusal and leave its queue entry to the move, removal, or next settlement.
   * A failed start drops the entry, warns the person once, and waits for Start again.
   */
  async function startQueued(folder: string): Promise<void> {
    const byYou = await startQueue.entries(folder)
    if (!Object.keys(byYou).length) return
    const config = await readConfig(folder)
    const keys = (await slotState(folder, config)).plan.queue.map((card) => card.key).filter((key) => byYou[key])
    const freed: string[] = []
    const dropped: string[] = []
    for (const key of keys) {
      if (stopped) break
      const seen = fullItems.get(key)
      if (!seen || cards.busy(key, 'start') || (await busyNow(folder, config)).has(key)) continue
      // The queue is in order: once one card waits behind the free slots, so do the rest.
      if (await queuedBehind(folder, config, key)) break
      try {
        const name = await onCard(key, AUTOMATIC, seen, async (item, lock) => {
          const entry = (await startQueue.entries(folder))[lock.key]
          // Taken out of the queue, started or changed meanwhile, or a slot is no longer its own: a later pass.
          if (!entry || !startable(item) || !(await slotFree(folder, config, lock))) return null
          try {
            // A card with an assignee starts with whoever that is now: an assign made while it waited stands. A worker
            // kept from the row's suggestion keeps how it was suggested for the card's history.
            const chosen = item.persona === '-' ? (entry.agent ?? undefined) : undefined
            return (await personStart(folder, lock, item, chosen, chosen ? entry.how : undefined)).name
          } catch (error) {
            const flags = error as PickFailure
            if (!flags.uncommitted && !flags.changed) await startQueue.delete(folder, ...lock.names)
            throw error
          }
        })
        if (name) freed.push(`"${seen.title}" by ${name}`)
      } catch (error) {
        const flags = error as PickFailure
        if (flags.uncommitted || flags.started || flags.changed) orca.log(errorMessage(error))
        else dropped.push(`"${seen.title}" (${errorMessage(error).replace(/\.$/, '')})`)
      }
    }
    if (freed.length) notice(`A worker slot freed up. Started ${freed.join(', ')}.`, 'success')
    if (dropped.length) notice(`Queued by you, not started: ${dropped.join(', ')}. ${dropped.length === 1 ? 'It waits' : 'They wait'} for Start again.`, 'warning')
    if (freed.length || dropped.length) void load(true)
  }

  /**
   * One ticked card of Start next… that starts now, under its lock, as Start on it does with the chosen worker. A start
   * refused for the checkout's uncommitted work joins the person's queue under the card's name after the assign, and
   * waits there for a clean checkout (`checkout`).
   */
  async function startPicked(request: CardRequest, agentId: string | null, kept?: PickHow): Promise<{ name: string } | { checkout: true }> {
    const seen = fullItems.get(request.key) ?? await currentItem(request)
    if (cards.busy(request.key, 'start')) throw startedError(`"${seen.title}" is already starting.`)
    return cardCall(request, seen, 'start', async (item, lock, folder) => {
      const plan = startOnly(item)
      if (plan.action === 'refuse') throw codedError('invalid_params', plan.reason)
      // A card with an assignee starts with it, as Start on it does; the chosen worker is only for a card with none.
      const chosen = item.persona === '-' ? agentId : null
      const how = chosen ? kept : undefined
      try {
        return { name: (await personStart(folder, lock, item, chosen ?? undefined, how)).name }
      } catch (error) {
        if (!(error as PickFailure).uncommitted) throw error
        await queueStart(folder, lock.key, chosen, how)
        return { checkout: true as const }
      }
    })
  }

  /**
   * Start next…'s button and `orchestra-board start --next`: of the ticked cards, in the list's order, the first start at
   * once up to the free worker slots, together (one start never waits for another, and one that fails stops none of
   * the others); the rest join the worker queue as cards the person queued. A card that cannot start now any more (it
   * started, closed or waits meanwhile) or has no worker is named under Not started. A kept worker that is still the
   * card's suggestion starts with it and keeps the suggestion's pick; a worker that is no longer the suggestion is the
   * person's own pick, as one changed in the row is.
   */
  async function startNext(picks: NextPick[], reserved?: Map<string, TrackedRequest>): Promise<StartNextResult> {
    // Every ticked card is tracked as the request arrives, before the reads below: an assign that renames one while
    // they run moves the pick to the new name, as it moves every other request on the card. A CLI request reserves
    // the cards its last board read showed before its own read; those requests are reused here.
    const created = new Map<string, TrackedRequest>()
    const reservedAt = (key: string): TrackedRequest | undefined =>
      reserved?.get(key) ?? [...(reserved?.values() ?? [])].find((entry) => entry.request.key === key)
    const tracked = picks.map((pick) => {
      const entry = reservedAt(pick.key) ?? created.get(pick.key)
      if (entry) return { pick, request: entry.request }
      const made = { key: pick.key, ...cards.reserve(pick.key) }
      created.set(pick.key, made)
      return { pick, request: made.request }
    })
    try {
      const folder = await requireFolder()
      const board = await freshLoad()
      if (!board.ok) throw codedError('action_failed', 'The board could not be read, so nothing changed. The plugin log has the error.')
      const config = await readConfig(folder)
      const decisions = engine.current()
      const list = await readyNow(folder, config, undefined, decisions)
      const queued = await startQueue.entries(folder)
      // The key the list shows for a pick: the request's current key, or the key it had when the pick arrived when
      // an assign renamed the card after this read.
      const shownKey = (entry: { pick: NextPick; request: CardRequest }): string | null => {
        const key = entry.request.key
        if (list.cards.some((card) => card.key === key)) return key
        return list.cards.some((card) => card.key === entry.pick.key) ? entry.pick.key : null
      }
      const result: StartNextResult = { message: '', started: [], queued: [], checkout: [], notStarted: [] }
      for (const entry of tracked) {
        if (shownKey(entry) !== null) continue
        const key = entry.request.key
        result.notStarted.push({ title: fullItems.get(key)?.title ?? fullItems.get(entry.pick.key)?.title ?? entry.pick.key, why: 'it cannot start now: it started, closed or waits for a task' })
      }
      // `agent`: the worker chosen for a card with no assignee; null for a card with one, which starts with its assignee.
      // `how`: the suggestion's pick when the row's suggested worker was kept and is still the suggestion at the press.
      const ticked: Array<{ entry: { pick: NextPick; request: CardRequest }; title: string; agent: string | null; how?: PickHow }> = []
      for (const card of list.cards) {
        const entry = tracked.find((candidate) => shownKey(candidate) === card.key)
        if (!entry) continue
        const { pick, request } = entry
        const item = fullItems.get(card.key)
        if (!item || item.persona !== '-') {
          ticked.push({ entry, title: card.title, agent: null })
          continue
        }
        const ref = pick.agent || card.agent
        const agent = ref ? resolveAgentRef(ref, config.agents, config.renamed) : null
        if (!agent) {
          result.notStarted.push({ title: card.title, why: ref ? `${ref} is not an active agent with a CLI` : 'pick a worker first' })
          continue
        }
        const suggestion = card.suggested && card.agent === agent.id ? suggestedAssigneePick(item, config.agents, decisions[card.key], config.renamed) : null
        // A card already queued keeps the pick its queue entry holds for the same worker, as starting from the queue does.
        const stored = queued[request.key] ?? queued[card.key]
        const fromQueue = stored?.agent === agent.id ? stored.how : undefined
        ticked.push({ entry, title: card.title, agent: agent.id, how: fromQueue ?? (pick.kept && suggestion?.agent === agent.id ? suggestion.how : undefined) })
      }
      const now = ticked.slice(0, list.free)
      const later = ticked.slice(list.free)
      const outcomes = await Promise.allSettled(now.map((card) => startPicked(card.entry.request, card.agent, card.how)))
      outcomes.forEach((outcome, index) => {
        const card = now[index]
        created.get(card.entry.pick.key)?.end()
        if (outcome.status === 'rejected') result.notStarted.push({ title: card.title, why: errorMessage(outcome.reason).replace(/\.$/, '') })
        else if ('checkout' in outcome.value) result.checkout.push(card.title)
        else result.started.push({ title: card.title, agent: outcome.value.name })
      })
      // Queued after the starts, in the list's order: each takes its place behind the cards ready before it.
      for (const card of later) {
        await queueStart(folder, card.entry.request.key, card.agent, card.how)
        created.get(card.entry.pick.key)?.end()
      }
      const marks = later.length ? (await slotPicture(folder, config)).marks : new Map<string, WorkerSlot>()
      for (const card of later) result.queued.push({ title: card.title, place: marks.get(card.entry.request.key)?.place ?? marks.get(card.entry.pick.key)?.place ?? 0 })
      result.message = await startNextMessage(folder, result)
      // The board's next pass starts a queued card that a slot is free for (a start that failed or waits left one).
      void load(true)
      return result
    } finally {
      // A pick that started or queued ended its registration already; one that did not ends here. A CLI request's
      // reserved requests belong to runRequest, which ends them after Start next returns.
      for (const entry of created.values()) entry.end()
    }
  }

  /** Start next…'s one toast: what started, what was queued, what waits for a clean checkout and what did not start. */
  async function startNextMessage(folder: string, result: StartNextResult): Promise<string> {
    const quoted = (titles: string[]) => titles.map((title) => `"${title}"`).join(', ')
    let checkout = ''
    if (result.checkout.length) {
      const root = dirname(folder)
      const entries = await uncommittedEntries(root, folder).catch(() => [])
      const files = await checkoutFiles(root, entries, CHECKOUT_FILES_IN_LINE)
      const named = files.length ? `, uncommitted: ${checkoutFilesInLine(files, entries.length - files.length)}` : ''
      const them = result.checkout.length === 1 ? 'it' : 'them'
      checkout = `Waits for a clean checkout: ${quoted(result.checkout)} (${checkoutPathInLine(root)}${named}). Commit them, or run ${them} in the current checkout. ${startsOnceClean(result.checkout.length)}`
    }
    const parts = [
      result.started.length ? `Started ${result.started.map((card) => `"${card.title}" by ${card.agent}`).join(', ')}.` : '',
      result.queued.length ? `Queued ${result.queued.map((card) => `"${card.title}" (${card.place ? `${ordinal(card.place)} in line` : 'next in line'})`).join(', ')}.` : '',
      checkout,
      result.notStarted.length ? `Not started: ${result.notStarted.map((card) => `"${card.title}" (${card.why})`).join(', ')}.` : ''
    ].filter(Boolean)
    return parts.join(' ') || 'No card was ticked.'
  }

  orca.panels.handle('board.ready', async () => {
    try {
      const folder = await requireFolder()
      if (!cache?.ok) await load(false)
      return await readyNow(folder, await readConfig(folder))
    } catch (error) {
      throw asHostError(error)
    }
  })

  orca.panels.handle('board.startNext', async (input) => {
    try {
      const picks = Array.isArray(input?.cards) ? input.cards : []
      return await startNext(picks.map((pick) => ({ key: String(pick?.key ?? ''), agent: pick?.agent ? String(pick.agent) : null, kept: pick?.kept === true })))
    } catch (error) {
      throw asHostError(error)
    }
  })

  /** Take out of the queue: a card the person queued waits for Start again; under its lock, so a start from the queue is either before or after it. */
  orca.panels.handle('task.unqueue', (input) => cards.request(String(input?.key ?? ''), async (request) => {
    const seen = await currentItem(request)
    const message = await cardCall(request, seen, 'unqueue', async (item, lock, folder) => {
      if (!(await startQueue.delete(folder, ...lock.names))) throw codedError('invalid_params', `"${item.title}" is not in the queue as a card you queued.`)
      return `Took "${item.title}" out of the queue`
    })
    // A card the board queues by itself (its dependencies are Done) stays in its queue.
    return { message: slotView.has(seen.key) ? `${message}; the board still queues it by itself, since its dependencies are Done.` : `${message}: it waits for Start again.` }
  }))

  /** `orchestra-board start`: Start, on a card that has not started; any other move of the card is refused. */
  function startOnly(item: BoardItem): ReturnType<typeof planMove> {
    const plan = planMove(item, 'In Progress')
    if (plan.action === 'start') return plan
    const reason = plan.action === 'refuse' ? plan.reason : 'start only starts a card that has not started; send it back with a note on the board.'
    return { action: 'refuse', reason: `"${item.title}" is ${item.column} (${item.label}): ${reason}` }
  }

  /**
   * `orchestra-board assign|start|review|remove` from any CLI (requests.ts). Each request in requests/ is claimed, then
   * runs as the board's own button does (assignAction, moveAction, reviewAction, removeAction: the card's lock, the same refusals), and
   * its outcome goes to requests/done/. Requests on different cards run side by side, as two people's clicks would.
   * A request a stopped worker had claimed is never run again: at its first pass on a team folder, the worker marks
   * it interrupted (recoverRequests).
   */
  let serving: Promise<void> | null = null
  let serveAgain = false
  const recovered = new Set<string>()
  function serveRequests(): void {
    if (stopped) return
    if (serving) {
      serveAgain = true
      return
    }
    serving = (async () => {
      do {
        serveAgain = false
        const folder = await teamFolder()
        if (!folder || stopped) return
        if (!recovered.has(folder)) {
          recovered.add(folder)
          const marked = await recoverRequests(folder)
          if (marked.length) orca.log(`Requests cut off by a restart, marked interrupted and not run again: ${marked.join(', ')}`)
        }
        const { ready, waiting } = await readyRequests(folder)
        if (waiting) schedule(INBOX_QUIET_MS)
        for (const name of ready) {
          if (stopped) return
          const request = await claimRequest(folder, name)
          if (request) void detached(answerRequest(folder, name, request))
        }
      } while (serveAgain && !stopped)
    })()
      .catch((error) => orca.log(`The orchestra-board requests were not read: ${errorMessage(error)}`))
      .finally(() => {
        serving = null
      })
    void detached(serving)
  }

  /** Runs one claimed request and writes its outcome; the board shows it as a notice too. */
  async function answerRequest(folder: string, name: string, request: BoardRequest | { error: string }): Promise<void> {
    const outcome = 'error' in request ? { ok: false, message: request.error } : await runRequest(folder, request)
    try {
      await finishRequest(folder, name, outcome)
    } catch (error) {
      orca.log(`The outcome of request ${name} was not written: ${errorMessage(error)}`)
    }
    const what =
      'error' in request
        ? `request ${name}`
        : request.action === 'session'
          ? `session ${request.agent}`
          : request.action === 'next'
            ? `start --next${request.count === null ? '' : ` ${request.count}`}`
            : request.action === 'answer'
              ? `answer "${request.task}" ${request.question}${request.kind === 'answer' ? '' : ` --${request.kind}`}${request.agent ? ` ${request.agent}` : ''}`
              : `${request.action} "${request.task}"${request.agent ? ` ${request.agent}` : ''}${request.replacedBy ? ` --replaced-by "${request.replacedBy}"` : ''}`
    notice(`orchestra-board ${what}: ${outcome.message}`, outcome.ok ? 'success' : 'warning')
  }

  async function runRequest(folder: string, request: BoardRequest): Promise<RequestOutcome> {
    try {
      if (request.action === 'session') return { ok: true, ...(await startSession(request.agent, request.topic)) }
      const replacementRef = request.action === 'remove' ? request.replacedBy : undefined
      // The CLI's requests on one card track it from before their first board read; a removal with a replacement
      // tracks both cards it names, so a rename of either that ends while the request waits moves it to the new name.
      const followsCard = request.action !== 'next' && request.action !== 'answer'
      const known = followsCard ? findRequestCard(request.task, [...fullItems.values()], request.action === 'remove') : undefined
      const knownKey = known && 'key' in known ? known.key : null
      const knownReplacement = replacementRef ? findRequestCard(replacementRef, [...fullItems.values()]) : undefined
      const knownReplacementKey = knownReplacement && 'key' in knownReplacement ? knownReplacement.key : null
      const tracked = new Map(trackRequests([knownKey, knownReplacementKey].filter((key): key is string => key !== null)).map((entry) => [entry.key, entry]))
      // start --next names a count, not cards: track the cards the board last showed before the request's read, so a
      // rename that ends during that read or the ready list moves a pick with it. startNext reuses these requests.
      const nextReserved = request.action === 'next' ? trackRequests([...fullItems.values()].map((item) => item.key)) : []
      const nextTracked = new Map(nextReserved.map((entry) => [entry.key, entry]))
      const read = async (target?: CardRequest, replacementTarget?: CardRequest): Promise<RequestOutcome> => {
        const board = await freshLoad()
        if (!board.ok) return { ok: false, message: 'The board could not be read, so nothing changed. The plugin log has the error.' }
        if (request.action === 'next') return nextRequest(folder, request.count, nextTracked)
        if (request.action === 'answer') {
          const card = await answerCard(folder, request.task)
          return 'error' in card ? { ok: false, message: card.error } : answerQuestionRequest(folder, request, card)
        }
        const card = target && knownKey && target.key !== knownKey
          ? fullItems.get(target.key) ?? await currentItem(target)
          : findRequestCard(request.task, [...fullItems.values()], request.action === 'remove')
        if ('error' in card) return { ok: false, message: card.error }
        // A removal's signer is resolved before its card's queue, its links' locks and its turn, as a steer's is:
        // any agent of the team may sign, a lead too, and an unknown name is refused before anything changes.
        const signed = request.action === 'remove' ? await removalSigner(folder, request.agent) : { signer: null }
        if ('error' in signed) return { ok: false, message: signed.error }
        if (replacementRef) {
          const replacement = replacementTarget && knownReplacementKey
            ? await requestedItem(replacementTarget)
            : findRequestCard(replacementRef, [...fullItems.values()])
          if (!replacement) return { ok: false, message: 'The card named to replace it is no longer on the board: pick another.' }
          if ('error' in replacement) return { ok: false, message: `--replaced-by: ${replacement.error}` }
          // A request whose card the read found under another name follows it; one the read resolved elsewhere acts on
          // the card the read found, as it did before the request tracked a card.
          const followed = target && (target.key !== knownKey || target.key === card.key) ? target : undefined
          return { ok: true, message: (await removeAction({ key: card.key, replacedBy: replacement.key }, followed, replacementTarget ?? undefined, signed.signer)).message }
        }
        return withCardRequest(target?.key === card.key ? target : card.key, (current) => runSelectedRequest(folder, request, card, current, signed.signer))
      }
      try {
        return await read(knownKey ? tracked.get(knownKey)?.request : undefined, knownReplacementKey ? tracked.get(knownReplacementKey)?.request : undefined)
      } finally {
        // A card that queued was dropped by CardQueue.run; one the request refused ends here.
        for (const entry of tracked.values()) entry.end()
        for (const entry of nextReserved) entry.end()
      }
    } catch (error) {
      return { ok: false, message: errorMessage(error) }
    }
  }

  async function runSelectedRequest(
    folder: string,
    request: Exclude<BoardRequest, { action: 'session' | 'next' | 'answer' }>,
    card: BoardItem,
    target: CardRequest,
    removal: Agent | null = null
  ): Promise<RequestOutcome> {
    if (request.action === 'remove') {
      return { ok: true, message: (await removeAction({ key: card.key }, target, undefined, removal)).message }
    }
    const config = await readConfig(folder)
    if (request.action === 'steer') {
      // The agent who asks signs the line: any agent of the team, a lead too, whether or not it has a CLI.
      const signer = request.agent ? namedAgent(request.agent, config.agents, config.renamed) : null
      if (request.agent && !signer) return { ok: false, message: noSuchAgent(request.agent, config) }
      const { message, unconfirmed } = await cardCall(target, card, 'steer', (item, lock, folder) => steerCard(folder, lock, item, request.update ?? '', signer))
      // An update Orca did not confirm is never reported as delivered: the agent reads that the board cannot tell.
      return unconfirmed ? { ok: false, message } : { ok: true, message: `"${card.title}": ${message}` }
    }
    let agent: Agent | null = null
    if (request.agent) {
      agent = resolveAgentRef(request.agent, config.agents, config.renamed)
      if (!agent) {
        const startable = config.agents.filter((entry) => entry.active && entry.agent).map((entry) => `${entry.name} (${entry.id})`)
        return { ok: false, message: `"${request.agent}" is not an active agent with a CLI. The agents are: ${startable.join(', ') || 'none'}.` }
      }
    }
    if (request.action === 'assign') {
      if (!agent) return { ok: false, message: 'assign needs an agent: orchestra-board assign <task> <agent>.' }
      await assignAction({ key: card.key, agent: agent.id }, target)
      // A card that waits for its Depends on cannot be started: the board starts it once those tasks are Done.
      const next = card.state === 'waiting' && card.waitingFor.length
        ? `It waits for ${card.waitingFor.join('; ')} and starts by itself once that is Done and a worker slot is free.`
        : 'It has not started: `orchestra-board start` starts it.'
      return { ok: true, message: `"${card.title}" is assigned to ${agent.name}. ${next}` }
    }
    if (request.action === 'start') {
      const { message } = await moveAction({ key: card.key, to: 'In Progress', ...(agent ? { agent: agent.id } : {}) }, true, target)
      // A start beyond the worker limit names the card already ("Started "<title>" by ...").
      return { ok: true, message: message.startsWith(`Started "${card.title}"`) ? message : `"${card.title}": ${message}` }
    }
    const { message } = await reviewAction({ key: card.key, ...(agent ? { reviewer: agent.id } : {}) }, target)
    return { ok: true, message: `"${card.title}": ${message}` }
  }

  /**
   * `orchestra-board start --next [n]`: Start next… with the first `n` cards of its list ticked (default: the free
   * slots). The list's worker is the suggestion for every card with no assignee, and every card counts as kept: the
   * person started the suggestion the list showed. A card with no worker and no suggestion on the way is skipped and
   * named ("pick a worker first"). Done (exit 0) unless nothing started or was queued and something failed. `reserved`:
   * the cards the request's last board read showed, tracked before its read, so a rename that ended meanwhile moves a
   * pick with it.
   */
  async function nextRequest(folder: string, count: number | null, reserved?: Map<string, TrackedRequest>): Promise<RequestOutcome> {
    const list = await readyNow(folder, await readConfig(folder))
    const wanted = count ?? list.free
    if (!list.cards.length) return { ok: true, message: `${slotLine(list)}. No card can start now: nothing started.` }
    if (!wanted) return { ok: true, message: `${slotLine(list)}. No worker slot is free, so nothing started: \`orchestra-board start --next <n>\` queues the first n cards.` }
    const picks: NextPick[] = []
    let ticked = 0
    for (const card of list.cards) {
      if (ticked >= wanted) break
      picks.push({ key: card.key, agent: null, kept: true })
      if (card.agent) ticked += 1
    }
    const result = await startNext(picks, reserved)
    const moved = result.started.length + result.queued.length + result.checkout.length
    return { ok: moved > 0 || !result.notStarted.length, message: result.message }
  }

  // The board opens with or without a team. Without a team folder it takes <focused workspace>/.orca-team,
  // and the empty board points to Settings to add the agents.
  orca.commands.register('orchestra-board.open', async () => {
    const known = await workspaces()
    if (!known.all.length) throw codedError('action_failed', 'Open a workspace in Orca first, then run Orchestra Board: Open board again.')
    const folder = await ensureFolder(known)
    const target = boardFileTarget(folder, known.all, known.focused)
    if (!target) throw codedError('action_failed', 'Focus a workspace in Orca, then run Orchestra Board: Open board again.')
    if (!existsSync(target.file)) {
      await mkdir(dirname(target.file), { recursive: true })
      await writeFile(target.file, BOARD_FILE_TEXT, 'utf8')
    }
    await openInOrca(target.file, target.workspace)
    return 'Orchestra Board opened.'
  })

  orca.commands.register('orchestra-board.refresh', async () => {
    const result = await load(true)
    return result.ok ? statusBarView(result).tooltip : `Orchestra Board failed to load: ${result.error}`
  })

  orca.events.on('agent.status.changed', () => schedule(AGENT_EVENT_DELAY_MS))

  const settingsSubscription = orca.settings.onDidChange(({ key }) => {
    if (key === 'refreshSeconds') void startInterval()
    if (key === 'teamFolder') {
      void load(true)
      watcher.restart()
    }
    if (key === 'jevModel' || key === 'jevAuto') {
      void (async () => {
        if (teamState) await engine.setContext([...fullItems.values()], teamState.config.agents, teamState.prompts.agents)
        await republish()
        void engine.enqueue()
        orca.panels.post('jev.changed', await engine.status())
      })()
    }
  })
  disposers.push(() => settingsSubscription.dispose())

  void startInterval()
  void load(true)
  // Mail that came in while the plugin was down is read by the first check.
  watcher.start()
  workerCheck = setInterval(() => void detached(checkWorkers()), watchTiming.deadCheckMs)
  pauseCheck = setInterval(() => void detached(checkPauses()), pauseTiming.checkMs)
}

export function deactivate(): void {
  while (disposers.length) {
    disposers.pop()?.()
  }
}
