// What `board.item` sends for one card on top of the reader's item (board-read.ts): who did each round, the commits of each
// round on the task's branch, the card's review tasks in full, and what the card's history file keeps (picks and
// full reports). Node only.
import { access, open, readFile, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { Agent, BoardItem, CardLinkTargets, FollowUpWhy, MergeView, OmittedDoneCard, QuestionRecord, RoundCommit, RoundPick, SavedReportInfo, TaskRound, TriageListed } from './protocol'
import { briefField, briefSection, cardNamed, countsAsFailed, dependencyResolver, followUpCards, followUps, followUpWhy, indexByTask, isTaskCard, latestReportOf, linkedSpecFile, ownerOf, personaName, triageCounts, triageListOf, triageReportItems, triageRunning, type EarlierRound, type RenameMap, type TriageItem } from './shared/model'
import { assignCommits, branchCommits, branchRange, landingMerge, runGit, safeBranch, type GitRunner } from './git-history'
import { joinAnd } from './shared/sentence'
import { consultAnswerFile, retryRefused, writeWhole, type CardConsult, type CardReport, type RecordedRun, type RemovedCard } from './task-actions'

export type DetailContext = {
  /** The repository the team folder sits in; null leaves the commits out. */
  repoRoot: string | null
  /** The team folder, whose state/history/ keeps the commits of a card whose branch the board deleted. */
  teamFolder?: string | null
  runs: RecordedRun[]
  agents: Agent[]
  /** team.json `renamed`: a review whose `**Reviews:**` line names a spec by its agent's old ID still belongs to the card. */
  renamed?: RenameMap
  git?: GitRunner
  /** state/removed-tasks.json: a task a triage wrote that was removed reads as removed in the triage's History entry. */
  removed?: RemovedCard[]
}

/** The agent of a round: the board's run record of its task, else the agent its Orca title names, else the card's. */
export function roundPersona(round: TaskRound, runs: RecordedRun[], agents: Agent[], fallback: string): string {
  const recorded = runs.find((run) => run.taskId === round.taskId)?.agent
  if (recorded) return recorded
  const named = /^([^:]+):/.exec(round.title ?? '')?.[1]?.trim().toLowerCase()
  const agent = named ? agents.find((entry) => entry.name.toLowerCase() === named || entry.id === named) : undefined
  return agent?.id ?? fallback
}

/** What the board started a round with, from its run record; nothing for a round without one or one recorded before. */
export function roundLaunch(round: TaskRound, runs: RecordedRun[]): Pick<TaskRound, 'model' | 'effort'> {
  const run = runs.find((entry) => entry.taskId === round.taskId)
  return run && 'model' in run ? { model: run.model ?? null, effort: run.effort ?? null } : {}
}

const withPersonas = (item: BoardItem, context: DetailContext): TaskRound[] =>
  (item.rounds ?? []).map((round) => ({ ...round, persona: roundPersona(round, context.runs, context.agents, item.persona), ...roundLaunch(round, context.runs) }))

/** Review tasks of a card, every round, oldest first; a `**Reviews:**` line naming the card's spec by its agent's old ID counts. */
export function reviewTasksOf(item: BoardItem, all: BoardItem[], renamed: RenameMap = {}): BoardItem[] {
  return linkedTasksOf(item, all, renamed, (entry) => entry.reviews, (entry) => entry.reviewRound)
}

/** Brokered consult tasks of a card, every round, oldest first, linked by their `**Consults:**` line as reviews are. */
export function consultTasksOf(item: BoardItem, all: BoardItem[], renamed: RenameMap = {}): BoardItem[] {
  return linkedTasksOf(item, all, renamed, (entry) => entry.consults, (entry) => entry.consultRound)
}

/** The lead's triages of a card, every round, oldest first, linked by their `**Triages:**` line as reviews are. */
export function triageTasksOf(item: BoardItem, all: BoardItem[], renamed: RenameMap = {}): BoardItem[] {
  return linkedTasksOf(item, all, renamed, (entry) => entry.triages, (entry) => entry.triageRound)
}

/** The lead's runs on the person's answers to a card's questions, linked by their `**Answers:**` line as triages are. */
export function answerTasksOf(item: BoardItem, all: BoardItem[], renamed: RenameMap = {}): BoardItem[] {
  return linkedTasksOf(item, all, renamed, (entry) => entry.answers, (entry) => entry.answerQuestion)
}

function linkedTasksOf(
  item: BoardItem,
  all: BoardItem[],
  renamed: RenameMap,
  link: (entry: BoardItem) => string | null | undefined,
  round: (entry: BoardItem) => number | null | undefined
): BoardItem[] {
  if (!isTaskCard(item)) return []
  const specs = new Set(all.map((entry) => entry.specFile))
  return all
    .filter((entry) => {
      const file = link(entry)
      return Boolean(file) && linkedSpecFile(file as string, (name) => specs.has(name), renamed) === item.specFile
    })
    // One not started yet (no Orca task) goes after the started ones of its round.
    .sort((a, b) => (round(a) ?? 0) - (round(b) ?? 0) || (a.createdAt ?? '￿').localeCompare(b.createdAt ?? '￿') || a.key.localeCompare(b.key))
}

/** A task's latest report: its last round's, else the card's own. */
const latestReport = (task: BoardItem) => task.rounds?.at(-1)?.report ?? task.report

/**
 * The card's consults through the board, oldest first, as the consult and review specs quote them: who answered, how
 * the board picked them (`**Picked:**`), the question and the answer. `except` leaves out a consult being written.
 */
export function cardConsults(item: BoardItem, all: BoardItem[], agents: Agent[], renamed: RenameMap = {}, except?: string): CardConsult[] {
  return consultTasksOf(item, all, renamed)
    .filter((task) => task.key !== except)
    .map((task) => {
      const report = latestReport(task)
      return {
        round: task.consultRound ?? 1,
        who: personaName(task.persona, agents),
        picked: briefField(task.brief, 'Picked'),
        question: briefSection(task.brief, 'Question'),
        subject: report?.subject ?? null,
        body: report?.body ?? ''
      }
    })
}

/**
 * What a consultant reads of a card's history: the latest report of each round before `currentTaskId` (the asking
 * round), and every review of the card with its verdict, oldest first.
 */
export function cardHistoryFor(item: BoardItem, all: BoardItem[], context: { runs: RecordedRun[]; agents: Agent[]; renamed?: RenameMap }, currentTaskId: string | null): { reports: CardReport[]; reviews: CardReport[] } {
  const reports = (item.rounds ?? [])
    .filter((round) => round.taskId !== currentTaskId && round.report)
    .map((round) => ({
      round: round.round,
      who: personaName(roundPersona(round, context.runs, context.agents, item.persona), context.agents),
      subject: round.report?.subject ?? null,
      body: round.report?.body ?? '',
      filesModified: round.report?.filesModified ?? [],
      taskId: round.taskId
    }))
  const reviews = reviewTasksOf(item, all, context.renamed)
    .filter((task) => latestReport(task))
    .map((task) => {
      const report = latestReport(task)
      return { round: task.reviewRound ?? 1, who: personaName(task.persona, context.agents), subject: report?.subject ?? null, body: report?.body ?? '' }
    })
  return { reports, reviews }
}

/**
 * What the lead's triage collects from a card's rounds besides the triaged one, read as a consult's context is
 * (cardHistoryFor): the triaged round's worker by name, and each earlier round not decided yet with its worker's report
 * (the full report its history saved when the body lists no Follow-ups) and the review that stood for it, the last one
 * the board linked for that round. A round up to an earlier finished triage of the card was decided there: its
 * follow-ups reached the lead once, so they are not collected again.
 */
export function triageRounds(
  item: BoardItem,
  all: BoardItem[],
  context: { runs: RecordedRun[]; agents: Agent[]; renamed?: RenameMap },
  history: CardHistory | null
): { worker: string | undefined; earlier: EarlierRound[] } {
  const current = item.taskId ? item.olderTaskIds.length + 1 : 1
  // A triage that stopped without a report decided nothing, so its rounds are still collected.
  const decided = Math.max(0, ...triageTasksOf(item, all, context.renamed).filter((triage) => triage.status === 'completed' && (triage.triageRound ?? 1) < current).map((triage) => triage.triageRound ?? 1))
  const { reports, reviews } = cardHistoryFor(item, all, context, null)
  const earlier = reports
    .filter((report) => report.round > decided && report.round < current)
    .map((report): EarlierRound => {
      const saved = report.taskId && !followUps(report.body).length ? savedReport(history, report.taskId)?.text : null
      const review = reviews.filter((entry) => entry.round === report.round).at(-1)
      return { round: report.round, worker: report.who, report: saved ?? report.body, review: review ? { who: review.who, body: review.body } : null }
    })
  return { worker: reports.find((report) => report.round === current)?.who, earlier }
}

/**
 * Every Orca task of a card, in any Run: each round of its work, of each of its reviews, of each brokered consult and
 * of each of the lead's triages (the reader links them by task ID), and the starts the board recorded for those cards
 * that the board has not linked yet. A triage runs in the card's worktree, so the cleanup closes it with the rest.
 */
export function cardTaskIds(item: BoardItem, all: BoardItem[], runs: RecordedRun[], renamed: RenameMap = {}): string[] {
  const cards = [item, ...reviewTasksOf(item, all, renamed), ...consultTasksOf(item, all, renamed), ...triageTasksOf(item, all, renamed), ...answerTasksOf(item, all, renamed)]
  const keys = new Set(cards.map((card) => card.key))
  const ids = [...cards.flatMap((card) => [card.taskId, ...card.olderTaskIds]), ...runs.filter((run) => keys.has(run.key)).map((run) => run.taskId)]
  return [...new Set(ids.filter((id): id is string => Boolean(id)))]
}

/**
 * A lead's run in the card's worktree that the card's cleanup waits for: its triage of a round, or its run on the
 * person's answer to a question. Both write what the person wants kept (tasks, wontfix records, questions), so closing
 * their session or removing the worktree would cut them off.
 */
export type CleanupHold = { lead: string; taskId: string | null } & ({ kind: 'triage'; round: number } | { kind: 'answer'; question: number })

/**
 * The runs the card's cleanup waits for now: each of its triages that runs (triageRunning), and each run on an answer
 * that is not settled yet (`answering`: the card's questions whose answer run runs, from the question record).
 */
export function cleanupHolds(item: BoardItem, all: BoardItem[], answering: QuestionRecord[], renamed: RenameMap = {}): CleanupHold[] {
  const triages = triageTasksOf(item, all, renamed).filter(triageRunning).map((triage): CleanupHold => ({ kind: 'triage', lead: triage.persona, taskId: triage.taskId, round: triage.triageRound ?? 1 }))
  const answers = answering.flatMap((question): CleanupHold[] => {
    const run = question.run
    return run ? [{ kind: 'answer', lead: run.lead, taskId: run.taskId ?? all.find((entry) => entry.key === run.key)?.taskId ?? null, question: question.n }] : []
  })
  return [...triages, ...answers]
}

/** The run's name in the Stop confirmation and result. */
export function cleanupRunName(hold: CleanupHold, name: (id: string) => string): string {
  return hold.kind === 'triage' ? `${name(hold.lead)}'s triage of round ${hold.round}` : `${name(hold.lead)}'s run on your answer to question ${hold.question}`
}

/**
 * What the cleanup says while it waits: the runs it waits for, that it runs by itself once their leads report, and where
 * Stop is. The Stop sits only in the card's details on the board, so the sentence names it as a place, which stays true
 * in the event log, in watch and in a command's answer too.
 */
export function cleanupWaitText(holds: CleanupHold[], name: (id: string) => string): string {
  const what = holds.map((hold) => (hold.kind === 'triage' ? `${cleanupRunName(hold, name)} is still running` : `${name(hold.lead)} is still acting on your answer to question ${hold.question}`))
  const leads = [...new Set(holds.map((hold) => name(hold.lead)))]
  const one = holds.length === 1
  const runs = one ? 'this run' : 'these runs'
  return `The cleanup waits: ${joinAnd(what)}. It runs by itself once ${joinAnd(leads)} report${leads.length === 1 ? 's' : ''}. Stop in the card's details on the board ends ${runs} and cleans up now. Anything ${runs} ${one ? 'has' : 'have'} not written yet is lost.`
}

/**
 * What a Done card's details say once the runs its cleanup waited for have ended and the board has not reached the
 * held-back cleanup yet: it is about to run, so there is nothing left to stop.
 */
export const cleanupAboutToRunText = 'The runs the cleanup waited for have ended. It runs by itself now.'

/**
 * One Orca task of a card, for Remove card: what it is, the card or linked task it belongs to (`key`), its agent's
 * ID, and its status as the board last read it. `status` is null for a task the board shows on no card (a conflict
 * resolver, a start not linked yet), whose state only Orca's worker list tells.
 */
export type CardTask = { taskId: string; kind: RecordedRun['kind']; key: string; agent: string; status: string | null; workerEnded: boolean }

/**
 * What Remove card takes from the team folder and from Orca: `tasks`, every Orca task of the card (cardTaskIds, each
 * with its kind); `keys`, the card's key and its reviews', consults' and triages'; `files`, the files that may hold it,
 * from the team folder (its review, consult and triage specs, the kept consult answers and its history, its own spec
 * last), and `fileTasks`, the Orca tasks of each linked spec among them. An inline card has no file.
 */
export function cardRemoval(
  teamFolder: string,
  item: BoardItem,
  all: BoardItem[],
  runs: RecordedRun[],
  renamed: RenameMap = {}
): { tasks: CardTask[]; keys: string[]; files: string[]; fileTasks: Record<string, string[]> } {
  const linked: Array<[BoardItem, RecordedRun['kind']]> = [
    ...reviewTasksOf(item, all, renamed).map((entry): [BoardItem, RecordedRun['kind']] => [entry, 'review']),
    ...consultTasksOf(item, all, renamed).map((entry): [BoardItem, RecordedRun['kind']] => [entry, 'consult']),
    ...triageTasksOf(item, all, renamed).map((entry): [BoardItem, RecordedRun['kind']] => [entry, 'triage']),
    ...answerTasksOf(item, all, renamed).map((entry): [BoardItem, RecordedRun['kind']] => [entry, 'answer'])
  ]
  const entries: Array<[BoardItem, RecordedRun['kind']]> = [[item, 'work'], ...linked]
  const agentOf = (taskId: string, fallback: string) => runs.filter((run) => run.taskId === taskId).at(-1)?.agent ?? fallback
  const tasks = new Map<string, CardTask>()
  for (const [card, kind] of entries) {
    const rounds = card.rounds?.length ? card.rounds : []
    for (const round of rounds) {
      tasks.set(round.taskId, { taskId: round.taskId, kind, key: card.key, agent: agentOf(round.taskId, card.persona), status: round.status, workerEnded: Boolean(round.workerEnded) })
    }
    // A card read without its rounds still names its tasks.
    for (const taskId of [...card.olderTaskIds, card.taskId]) {
      if (taskId && !tasks.has(taskId)) {
        const latest = taskId === card.taskId
        tasks.set(taskId, { taskId, kind, key: card.key, agent: agentOf(taskId, card.persona), status: latest ? card.status : null, workerEnded: latest && Boolean(card.workerEnded) })
      }
    }
  }
  const keys = entries.map(([card]) => card.key)
  for (const run of runs) {
    if (keys.includes(run.key) && !tasks.has(run.taskId)) tasks.set(run.taskId, { taskId: run.taskId, kind: run.kind, key: run.key, agent: run.agent, status: null, workerEnded: false })
  }
  const inFolder = (file: string | null) => (file ? relative(teamFolder, file).replace(/\\/g, '/') : null)
  const files = isTaskCard(item)
    ? [
        ...linked.map(([entry]) => entry.specFile),
        ...linked.filter(([, kind]) => kind === 'consult').map(([entry]) => inFolder(consultAnswerFile(teamFolder, entry.key))),
        inFolder(historyFile(teamFolder, item.key)),
        item.specFile
      ].filter((file): file is string => Boolean(file))
    : []
  const fileTasks: Record<string, string[]> = {}
  for (const [entry] of linked) {
    if (entry.specFile) fileTasks[entry.specFile] = [...tasks.values()].filter((task) => task.key === entry.key).map((task) => task.taskId)
  }
  return { tasks: [...tasks.values()], keys, files, fileTasks }
}

/**
 * The latest round already carries the card's report in full, so the card's own copy leaves out the body
 * (as board.load does); the details read every report from the rounds.
 */
function withoutDuplicateReport(item: BoardItem): BoardItem {
  const latest = item.rounds?.at(-1)
  if (!item.report?.body || !latest?.report || latest.taskId !== item.taskId) return item
  return { ...item, report: { ...item.report, body: '' } }
}

/** A full report the board copied from the agent's report file: `text` is null when the file was gone. */
export type SavedReport = SavedReportInfo & { text: string | null }

/** One round of the work in a card's history: its commits, who was picked for it and how, and its full report. */
export type HistoryRound = { round: number; taskId: string; commits: RoundCommit[]; picked?: RoundPick; report?: SavedReport }

/** A review or consult task of the card, under the card's round it reviewed or asked in. `key`: its own spec. */
/**
 * A review, consult or triage task of the card, under the card's round it reviewed, asked in or triaged. `key`: its own
 * spec. A triage's `worktree`: what the board found once it completed, against HEAD and `git status` when it started
 * (null: unchanged; left out: not compared yet).
 */
export type HistoryLinked = {
  kind: 'review' | 'consult' | 'triage'
  key: string
  round: number
  taskId: string
  picked?: RoundPick
  report?: SavedReport
  worktree?: { changed: string | null; at: string }
  /** A triage's item list, as its spec numbered it (recordTriageItems). */
  items?: TriageListed[]
}

/**
 * What state/history/<spec>.json keeps of a card, so its whole story reads from the board after the agents' folders
 * and the branch are gone: each round's commits (saved before the board deletes the branch), each start's pick, and
 * each full report, of the work, its reviews and its consults. `branch`: the branch the commits were read from;
 * `merge`: the merge commit that landed it in the team checkout's HEAD, when there was one (View changes);
 * `assigned`: how the card's agent was picked, kept from the assign to the start; `landing`: the Merge section as
 * Approve & merge left it (writeLanding), so it shows the same once the branch is gone.
 */
export type CardHistory = {
  version: 1
  branch?: string
  savedAt: string
  merge?: string
  assigned?: RoundPick
  landing?: MergeView
  rounds: HistoryRound[]
  linked?: HistoryLinked[]
}

const SPEC_NAME = /^spec:([a-z0-9][a-z0-9-]*)$/

/** state/history/<spec>.json in the team folder; null for a card that is not a spec. */
export function historyFile(teamFolder: string, key: string): string | null {
  const name = SPEC_NAME.exec(key)?.[1]
  return name ? join(teamFolder, 'state', 'history', `${name}.json`) : null
}

/**
 * Saves each round's commits on `branch` (what the Report tab reads from it) to state/history/<spec>.json: when a
 * round reports, and before the board deletes that branch. A round with no commit on the branch now (a later round
 * amended its commit) keeps the commits saved for it before. Throws when it cannot: git could not read the branch,
 * or the file was not written.
 */
export async function saveCardHistory(teamFolder: string, item: BoardItem, input: { repoRoot: string; branch: string; git?: GitRunner }): Promise<string> {
  if (!historyFile(teamFolder, item.key)) throw new Error(`"${item.title}" is not a spec card, so it has no history file.`)
  const commits = await branchCommits(input.repoRoot, input.branch, input.git ?? runGit)
  if (!commits) throw new Error(`git could not read the commits of ${input.branch}`)
  const merge = await landedIn(input.repoRoot, input.branch, input.git ?? runGit)
  return updateCardHistory(teamFolder, item.key, (history) => {
    const before = new Map(history.rounds.map((round) => [round.taskId, round]))
    const rounds: HistoryRound[] = assignCommits(item.rounds ?? [], commits).map((round) => {
      const saved = before.get(round.taskId)
      const now = round.commits ?? []
      return { ...saved, round: round.round, taskId: round.taskId, commits: now.length ? now : (saved?.commits ?? []) }
    })
    // A round the board started since it last read the card keeps what was recorded for it (its pick).
    const known = new Set(rounds.map((round) => round.taskId))
    rounds.push(...history.rounds.filter((round) => !known.has(round.taskId)))
    const { merge: _merge, ...rest } = history
    return { ...rest, branch: input.branch, ...(merge ? { merge } : {}), rounds }
  })
}

/** Writes to one history file wait for the one before: a pick, a report and a commit save never overwrite each other. */
const historyWrites = new Map<string, Promise<unknown>>()

/** Reads a history file as UTF-8; a test makes the read fail through setReadHistoryFileForTests. */
type ReadHistoryFile = (file: string) => Promise<string>

let readHistoryFileForTests: ReadHistoryFile | undefined

/**
 * Makes the read that starts a history write fail as a test needs, with the code the real read would answer; pass
 * nothing to restore the real read. The board's own code never sets it.
 */
export function setReadHistoryFileForTests(readFileOf?: ReadHistoryFile): void {
  readHistoryFileForTests = readFileOf
}

/** A card's history from its file's text: null when the text is not JSON or not a version 1 history with a rounds list. */
function parseCardHistory(text: string, key: string): CardHistory | null {
  const history = JSON.parse(text.replace(/^﻿/, '')) as Partial<CardHistory> | null
  if (history?.version !== 1 || !Array.isArray(history.rounds)) return null
  // A renamed history file still holds the Merge section saved under the card's former key.
  if (history.landing && history.landing.key !== key) history.landing = { ...history.landing, key }
  return history as CardHistory
}

/**
 * The history a write starts from: an empty one (null) only when the file is not there. A read Windows refuses for a
 * moment is tried again as writeWhole's rename is; any other failed read throws with the file and its error, without
 * writing, so a write never replaces a history it could not read.
 */
async function readHistoryForWrite(file: string, key: string): Promise<CardHistory | null> {
  let text: string
  try {
    text = await retryRefused(() => (readHistoryFileForTests ? readHistoryFileForTests(file) : readFile(file, 'utf8')))
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`could not read the card's history at ${file}: ${reason}`, { cause: error })
  }
  try {
    return parseCardHistory(text, key)
  } catch {
    return null
  }
}

/**
 * Reads a card's history (an empty one when there is none), applies `change`, and writes it whole, one write at a
 * time per file. Returns the file. Throws when the card is not a spec, the file could not be read, or it was not
 * written.
 */
export async function updateCardHistory(teamFolder: string, key: string, change: (history: CardHistory) => CardHistory): Promise<string> {
  const file = historyFile(teamFolder, key)
  if (!file) throw new Error(`${key} is not a spec card, so it has no history file.`)
  const before = historyWrites.get(file) ?? Promise.resolve()
  const write = before
    .catch(() => undefined)
    .then(async () => {
      const history = (await readHistoryForWrite(file, key)) ?? { version: 1 as const, savedAt: '', rounds: [] }
      const next: CardHistory = { ...change(history), version: 1, savedAt: new Date().toISOString() }
      await writeWhole(file, `${JSON.stringify(next, null, 2)}\n`)
      return file
    })
  historyWrites.set(file, write)
  try {
    return await write
  } finally {
    if (historyWrites.get(file) === write) historyWrites.delete(file)
  }
}

/** Which task of a card a pick or a report belongs to: a round of the work, or a review or consult of a round. */
export type HistoryTask = { kind: 'work'; round: number; taskId: string } | { kind: 'review' | 'consult' | 'triage'; key: string; round: number; taskId: string }

/** Puts `patch` on the task's entry in the history, making the entry when there is none. */
function withTask(history: CardHistory, task: HistoryTask, patch: Pick<HistoryRound, 'picked' | 'report'>): CardHistory {
  if (task.kind === 'work') {
    const rounds = history.rounds.some((round) => round.taskId === task.taskId)
      ? history.rounds.map((round) => (round.taskId === task.taskId ? { ...round, ...patch } : round))
      : [...history.rounds, { round: task.round, taskId: task.taskId, commits: [], ...patch }].sort((a, b) => a.round - b.round)
    return { ...history, rounds }
  }
  return withLinked(history, task, patch)
}

/** Puts `patch` on a review's, consult's or triage's entry in the history, making the entry when there is none. */
function withLinked(history: CardHistory, task: Extract<HistoryTask, { kind: 'review' | 'consult' | 'triage' }>, patch: Partial<Omit<HistoryLinked, 'kind' | 'key' | 'round' | 'taskId'>>): CardHistory {
  const linked = history.linked ?? []
  const next = linked.some((entry) => entry.taskId === task.taskId)
    ? linked.map((entry) => (entry.taskId === task.taskId ? { ...entry, ...patch } : entry))
    : [...linked, { kind: task.kind, key: task.key, round: task.round, taskId: task.taskId, ...patch }]
  return { ...history, linked: next }
}

/** Records who was picked for a task of the card (a round of the work, a review, a consult) and how. */
export function recordPick(teamFolder: string, cardKey: string, task: HistoryTask, picked: RoundPick): Promise<string> {
  return updateCardHistory(teamFolder, cardKey, (history) => withTask(history, task, { picked }))
}

/** Records how the card's agent was picked when the board assigned it, until its start; null forgets it (unassigned). */
export function recordAssignment(teamFolder: string, cardKey: string, picked: RoundPick | null): Promise<string> {
  return updateCardHistory(teamFolder, cardKey, ({ assigned: _assigned, ...history }) => (picked ? { ...history, assigned: picked } : history))
}

/** The most of a report file the board keeps, in bytes; the rest is cut, with a note. */
export const REPORT_FILE_LIMIT = 200 * 1024

/**
 * Reads an agent's report file as UTF-8, up to REPORT_FILE_LIMIT, and never writes there. A longer file is cut, with a
 * note at the cut; a file that is not there reads as missing.
 */
export async function readReportFile(path: string, limit = REPORT_FILE_LIMIT): Promise<{ text: string | null; missing: boolean; cut: boolean }> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, 'r')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { text: null, missing: true, cut: false }
    throw error
  }
  try {
    const { size } = await handle.stat()
    const buffer = Buffer.alloc(Math.min(size, limit))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const text = buffer.subarray(0, bytesRead).toString('utf8').replace(/^﻿/, '')
    if (size <= limit) return { text, missing: false, cut: false }
    const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`
    // A cut can split a character: its broken tail is dropped.
    return { text: `${text.replace(/�+$/, '')}\n\n---\n\n*The board kept the first ${kb(limit)} of this report; the file had ${kb(size)}.*\n`, missing: false, cut: true }
  } finally {
    await handle.close()
  }
}

/**
 * Where a task's report file is: the path as the agent named it, or, since Orca passes `--report-path` as it was typed,
 * a relative one in the task's worktree (`worktree`). Null for a relative path with no worktree to read it in.
 */
export function reportFilePath(path: string, worktree: string | null): string | null {
  if (isAbsolute(path)) return path
  return worktree ? resolve(worktree, path) : null
}

/**
 * Saves the full text of a task's report file in the card's history, or that the file was gone, or that its path was
 * relative with no worktree to read it in (see reportFilePath).
 */
export async function saveFullReport(teamFolder: string, cardKey: string, task: HistoryTask, path: string, worktree: string | null): Promise<SavedReport> {
  const file = reportFilePath(path, worktree)
  const read = file ? await readReportFile(file) : { text: null, missing: true, cut: false }
  const report: SavedReport = { path: file ?? path, savedAt: new Date().toISOString(), missing: read.missing, cut: read.cut, text: read.text, ...(file ? {} : { relative: true }) }
  await updateCardHistory(teamFolder, cardKey, (history) => withTask(history, task, { report }))
  return report
}

/** What the card's history keeps of one of its tasks (a round, a review, a consult), by its Orca task id. */
export function historyEntry(history: CardHistory | null, taskId: string): HistoryRound | HistoryLinked | null {
  return history?.rounds.find((round) => round.taskId === taskId) ?? history?.linked?.find((linked) => linked.taskId === taskId) ?? null
}

/** The full report saved for one of the card's tasks; null when none is saved. */
export function savedReport(history: CardHistory | null, taskId: string): SavedReport | null {
  return historyEntry(history, taskId)?.report ?? null
}

/**
 * Keeps the card's Merge section (Approve & merge's result) in state/history/<spec>.json, next to the commits the
 * cleanup saves there. Written right after the merge, before the cleanup may delete the branch, and again with what
 * the cleanup said; through updateCardHistory, so it never overwrites a pick, a report or a commit save.
 */
export async function writeLanding(teamFolder: string, item: Pick<BoardItem, 'key' | 'title'>, branch: string | undefined, landing: MergeView): Promise<void> {
  if (!historyFile(teamFolder, item.key)) throw new Error(`"${item.title}" is not a spec card, so it has no history file.`)
  await updateCardHistory(teamFolder, item.key, (history) => ({ ...history, branch: history.branch ?? branch, landing }))
}

/** The card's history file follows its spec when an assign renames the spec before its start (only its pick is there). */
export async function moveCardHistory(teamFolder: string, from: string, to: string): Promise<void> {
  const source = historyFile(teamFolder, from)
  const target = historyFile(teamFolder, to)
  if (!source || !target || source === target || !(await exists(source))) return
  if (await exists(target)) await rm(source, { force: true })
  else await rename(source, target)
}

/** The merge commit that landed `branch` in HEAD, so its diff still shows once the branch is deleted; null when none. */
async function landedIn(repoRoot: string, branch: string, git: GitRunner): Promise<string | null> {
  const range = await branchRange(repoRoot, branch, git).catch(() => null)
  if (!range) return null
  return (await landingMerge(git, repoRoot, range.tip, 'HEAD').catch(() => null))?.merge ?? null
}

/** The saved history of a card, or null when there is none or it does not read. */
export async function readCardHistory(teamFolder: string, key: string): Promise<CardHistory | null> {
  const file = historyFile(teamFolder, key)
  if (!file) return null
  try {
    return parseCardHistory(await readFile(file, 'utf8'), key)
  } catch {
    return null
  }
}

/**
 * After an agent's new ID renamed its specs (`moves`, old spec name -> new): each moved spec's state/history/ file
 * follows. A file whose new name is taken already stays; one that does not move is logged and kept.
 */
export async function renameCardHistories(teamFolder: string, moves: ReadonlyMap<string, string>, log: (message: string) => void): Promise<void> {
  const dir = join(teamFolder, 'state', 'history')
  for (const [name, next] of moves) {
    const from = join(dir, `${name}.json`)
    const to = join(dir, `${next}.json`)
    if (!(await exists(from))) continue
    if (await exists(to)) {
      log(`state/history/${name}.json stays: state/history/${next}.json is there already.`)
      continue
    }
    try {
      await rename(from, to)
    } catch (error) {
      log(`state/history/${name}.json was not renamed to ${next}.json (${error instanceof Error ? error.message : String(error)}).`)
    }
  }
}

const exists = (path: string) => access(path).then(() => true, () => false)

/** Each round with the commits saved for its task; a round the history does not know keeps what it has. */
function withSavedCommits(rounds: TaskRound[], history: CardHistory): TaskRound[] {
  const saved = new Map(history.rounds.map((round) => [round.taskId, round.commits]))
  return rounds.map((round) => (saved.has(round.taskId) ? { ...round, commits: saved.get(round.taskId) } : round))
}

/**
 * A round with no commit on the branch now gets the commits saved for it that are no longer on the branch: a later
 * round amended the task's one commit. A commit still on the branch shows in the round it belongs to now.
 */
function withAmendedCommits(rounds: TaskRound[], history: CardHistory, onBranch: RoundCommit[]): TaskRound[] {
  const hashes = new Set(onBranch.map((commit) => commit.hash))
  const saved = new Map(history.rounds.map((round) => [round.taskId, round.commits.filter((commit) => !hashes.has(commit.hash))]))
  return rounds.map((round) => (round.commits?.length || !saved.get(round.taskId)?.length ? round : { ...round, commits: saved.get(round.taskId) }))
}

/**
 * A round with what the card's history keeps of its task: its pick, its full report without the text (and that
 * report's Follow-ups when the report's own body has none), and for a triage what it changed in the worktree.
 */
function withSaved(round: TaskRound, history: CardHistory | null): TaskRound {
  const entry = historyEntry(history, round.taskId)
  if (!entry) return round
  const saved = entry.report
  const report: SavedReportInfo | null = saved ? { path: saved.path, savedAt: saved.savedAt, missing: saved.missing, cut: saved.cut, ...(saved.relative ? { relative: true } : {}) } : null
  const fromFile = saved?.text && !followUps(round.report?.body).length ? followUps(saved.text) : []
  const changed = 'worktree' in entry ? entry.worktree?.changed : null
  return { ...round, ...(entry.picked ? { picked: entry.picked } : {}), ...(report ? { fullReport: report } : {}), ...(fromFile.length ? { followUps: fromFile } : {}), ...(changed ? { worktreeChanged: changed } : {}) }
}

/** Keeps what a finished triage changed in the task's worktree (null: nothing) with its entry in the card's history. */
export function recordTriageWorktree(teamFolder: string, cardKey: string, task: { key: string; round: number; taskId: string }, changed: string | null, now = new Date()): Promise<string> {
  return updateCardHistory(teamFolder, cardKey, (history) => withLinked(history, { kind: 'triage', ...task }, { worktree: { changed, at: now.toISOString() } }))
}

/**
 * Keeps a triage's item list (each item's number and who raised it) with its entry in the card's history, so its
 * History entry and the Full report still say who raised each group once its spec is gone.
 */
export function recordTriageItems(teamFolder: string, cardKey: string, task: { key: string; round: number; taskId: string }, items: TriageListed[]): Promise<string> {
  return updateCardHistory(teamFolder, cardKey, (history) => withLinked(history, { kind: 'triage', ...task }, { items }))
}

/** A triage's item list as the card's history kept it (recordTriageItems); undefined when it kept none. */
export function keptTriageItems(history: CardHistory | null, taskId: string | null | undefined): TriageListed[] | undefined {
  return taskId ? history?.linked?.find((entry) => entry.taskId === taskId)?.items : undefined
}

/**
 * A triage's board item with the text of its saved full report, handed over only when Orca's report lists no items in
 * the board's format, so every reader takes the items by triageReportItems; otherwise the item unchanged.
 */
export function withTriageSavedReport(triage: BoardItem, history: CardHistory | null): BoardItem {
  if (!triage.triages || triageReportItems(triage).items.length) return triage
  const saved = savedReport(history, triage.taskId ?? '')?.text
  return saved ? { ...triage, savedReportText: saved } : triage
}

/** One of a card's triages, with the report and the items the board has of it. */
export type CardTriage = {
  /** Its round on the card; 1 for a triage that kept none. */
  round: number
  /** Its Orca task ID; null while Orca has not started it. */
  taskId: string | null
  /** The lead that triaged, as an agent ID; '' for a triage only the card's history kept without naming it. */
  persona: string
  /** Orca's latest report of it; null when Orca has none, or when only the history keeps it. */
  report: BoardItem['report']
  /** The report file the card's history kept for it; null when it kept none. */
  saved: SavedReport | null
  /** Its Orca status as the board last read it; null when only the history keeps it (the history keeps no status). */
  status: BoardItem['status']
  /**
   * Whether Orca shows it blocked with its worker ended and no gate pending, as the board last read it
   * (BoardItem.workerEnded); countsAsFailed reads it beside the status.
   */
  workerEnded?: boolean
  /** What the triage changed in the task's worktree, as the board saw on its completion; null when nothing or not kept. */
  worktreeChanged: string | null
  /** The item list from its spec, else as the card's history kept it; null when neither holds it. */
  items: TriageListed[] | null
  /**
   * The outcomes it reported: Orca's latest report when it lists items in the board's format, else the saved full
   * report's. Parsed for a failed triage too (its cards keep their Why lines), so a reader checks countsAsFailed
   * before it counts them.
   */
  reportItems: TriageItem[]
}

/** The card's triages, including those kept only in its history, with their reports and parsed items. */
export function cardTriagesOf(card: BoardItem, all: BoardItem[], history: CardHistory | null, renamed: RenameMap = {}): CardTriage[] {
  const tasks = new Map<string, Omit<CardTriage, 'reportItems'>>()
  const taskIds = new Set<string>()
  for (const task of triageTasksOf(card, all, renamed)) {
    if (task.taskId) taskIds.add(task.taskId)
    tasks.set(task.key, {
      round: task.triageRound ?? 1,
      taskId: task.taskId,
      persona: task.persona,
      report: latestReportOf(task) ?? null,
      saved: savedReport(history, task.taskId ?? ''),
      status: task.status,
      workerEnded: task.workerEnded,
      worktreeChanged: task.rounds?.at(-1)?.worktreeChanged ?? null,
      items: triageListOf({ brief: task.brief, triageItems: keptTriageItems(history, task.taskId) })
    })
  }
  for (const entry of history?.linked ?? []) {
    if (entry.kind !== 'triage' || tasks.has(entry.key) || taskIds.has(entry.taskId)) continue
    taskIds.add(entry.taskId)
    tasks.set(entry.key, {
      round: entry.round,
      taskId: entry.taskId,
      persona: entry.picked?.agent ?? '',
      report: null,
      saved: entry.report ?? null,
      status: null,
      worktreeChanged: null,
      items: triageListOf({ triageItems: entry.items })
    })
  }
  // Keep the order the board linked triages of the same round, including the saved history order.
  return [...tasks.values()].sort((a, b) => a.round - b.round).map((task) => ({
    ...task,
    reportItems: triageReportItems({ report: task.report, savedReportText: task.saved?.text }).items
  }))
}

/**
 * Why a lead's triage wrote this follow-up: the lines of its parent's triages (cardNamed reaches the parent) that name
 * it, from Orca or the parent's history file. None when it is no follow-up, its parent is not on the board, or no line
 * names it.
 */
export async function followUpReasons(item: BoardItem, all: BoardItem[], teamFolder: string | null | undefined, renamed: RenameMap = {}): Promise<{ parent: BoardItem | null; why: FollowUpWhy[] }> {
  const parent = item.followUpOf ? cardNamed(item.followUpOf, all, { except: item.key, renamed }) : null
  if (!parent) return { parent: null, why: [] }
  const history = teamFolder ? await readCardHistory(teamFolder, parent.key) : null
  const items = cardTriagesOf(parent, all, history, renamed).flatMap((triage) => triage.reportItems)
  return { parent, why: followUpWhy(item.title, items) }
}

/**
 * The cards a card's triages wrote: the cards whose `**Follow-up of:**` names it, and the cards its triages' `task:`
 * titles name (cardNamed), each once; and the titles that name no card but a removed one, with the out-of-scope file
 * the removal recorded.
 */
function triageWritten(item: BoardItem, all: BoardItem[], triaged: TriageItem[], context: DetailContext): { cards: BoardItem[]; removed: Array<{ title: string; outOfScope: string | null }> } {
  const cards = followUpCards(item, all, context.renamed)
  const removed: Array<{ title: string; outOfScope: string | null }> = []
  for (const title of triaged.flatMap((entry) => (entry.task ? [entry.task] : []))) {
    const card = cardNamed(title, all, { except: item.key, renamed: context.renamed })
    if (card) {
      if (!cards.some((entry) => entry.key === card.key)) cards.push(card)
      continue
    }
    const wanted = title.trim().toLowerCase()
    const record = (context.removed ?? []).filter((entry) => entry.title.trim().toLowerCase() === wanted).at(-1)
    if (record && !removed.some((entry) => entry.title.trim().toLowerCase() === wanted)) removed.push({ title: record.title, outOfScope: record.outOfScope ?? null })
  }
  return { cards, removed }
}

export async function cardDetail(item: BoardItem, all: BoardItem[], context: DetailContext): Promise<BoardItem> {
  // Reviews and consults are read-only, so only a task card's own branch holds commits of its rounds.
  const taskCard = isTaskCard(item)
  const ownCard = Boolean(context.repoRoot) && taskCard
  const commits = ownCard ? await branchCommits(context.repoRoot as string, item.branch, context.git ?? runGit) : null
  let rounds = assignCommits(withPersonas(item, context), commits)
  // A review or consult opened alone reads the history of the card it belongs to.
  const owner = taskCard ? item : ownerOf(item, all, context.renamed, { evenFailed: true })
  const history = owner && context.teamFolder ? await readCardHistory(context.teamFolder, owner.key) : null
  // The branch is gone (the board deleted it after Merged): the commits saved just before the delete. Else a round
  // whose commit a later round amended: the commit saved when it reported.
  if (history && ownCard && safeBranch(item.branch)) rounds = commits ? withAmendedCommits(rounds, history, commits) : withSavedCommits(rounds, history)
  rounds = rounds.map((round) => withSaved(round, history))
  const linked = (task: BoardItem) => withoutDuplicateReport({ ...task, rounds: withPersonas(task, context).map((round) => withSaved(round, history)) })
  const reviewTasks = reviewTasksOf(item, all, context.renamed).map(linked)
  const consultTasks = consultTasksOf(item, all, context.renamed).map(linked)
  // A triage's item list the history kept, for when its spec no longer holds it (triageListOf).
  const triageTasks = triageTasksOf(item, all, context.renamed).map((task) => {
    const items = keptTriageItems(history, task.taskId)
    const triage = withTriageSavedReport(linked(task), history)
    return { ...triage, ...(items?.length ? { triageItems: items } : {}) }
  })
  const triages = taskCard ? cardTriagesOf(item, all, history, context.renamed) : []
  const triaged = triages.flatMap((triage) => triage.reportItems)
  const written = taskCard ? triageWritten(item, all, triaged, context) : { cards: [], removed: [] }
  // The cards a triage wrote, as the board shows them (no brief or report body), for the triage's Start buttons.
  const followUps = written.cards.map(({ brief: _brief, rounds: _rounds, ...card }) => ({ ...card, report: card.report ? { ...card.report, body: '' } : null }))
  // The Also line points to History, which shows a failed triage as nothing triaged: its items are not counted.
  const counted = triages.filter((triage) => !countsAsFailed(triage)).flatMap((triage) => triage.reportItems)
  const counts = triages.length ? triageCounts(counted) : null
  const why = item.followUpOf ? (await followUpReasons(item, all, context.teamFolder, context.renamed)).why : []
  // Where its own links lead on the full board, so its details can show a link to a card the snapshot leaves out.
  const targets = cardLinkTargets(item, all, context.renamed)
  return withoutDuplicateReport({ ...item, rounds, reviewTasks, consultTasks, triageTasks, followUps, followUpWhy: why, triageCounts: counts, removedFollowUps: written.removed, ...(targets ? { linkTargets: targets } : {}) })
}

/**
 * Where the card's own links lead on the full board, by the rules board.load resolves its link map with: each
 * `**Depends on:**` entry and its `**Follow-up of:**` through the board's own resolver (renames included), each Orca
 * dependency by its task ID. A link that names no card, and one that names the card itself, has no entry.
 */
function cardLinkTargets(item: BoardItem, all: BoardItem[], renamed: RenameMap = {}): CardLinkTargets | null {
  const resolve = dependencyResolver(all, renamed)
  const byTask = indexByTask(all)
  const refs = new Map<string, OmittedDoneCard>()
  const deps = new Map<string, OmittedDoneCard>()
  const record = (ref: string, target: BoardItem | null, links: Map<string, OmittedDoneCard>) => {
    if (target && target.key !== item.key) links.set(ref, { key: target.key, title: target.title })
  }
  for (const ref of [...item.dependsOn, ...(item.followUpOf ? [item.followUpOf] : [])]) record(ref, resolve(ref, item), refs)
  for (const id of item.deps) record(id, byTask.get(id) ?? null, deps)
  if (!refs.size && !deps.size) return null
  return { ...(refs.size ? { refs: Object.fromEntries(refs) } : {}), ...(deps.size ? { deps: Object.fromEntries(deps) } : {}) }
}

/** Orca refuses a panel answer over 1 MiB; board.item stops a little below it, leaving room for the envelope. */
export const DETAIL_LIMIT_BYTES = 1_000_000

/** Throws a message the details show when a card's answer would be too large for Orca to pass on. */
export function checkDetailSize(answer: { item: BoardItem | null }, limit = DETAIL_LIMIT_BYTES): void {
  const bytes = Buffer.byteLength(JSON.stringify(answer), 'utf8')
  if (bytes <= limit) return
  const megabytes = (bytes / 1_048_576).toFixed(1)
  throw new Error(
    `This card's details are too large to show (${megabytes} MiB; Orca passes at most 1 MiB). Read its reports with \`orca orchestration task-list --full\` and its commits with git log on its branch.`
  )
}
