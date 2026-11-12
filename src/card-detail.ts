// What `board.item` sends for one card on top of board.ps1's item: who did each round, the commits of each
// round on the task's branch, and the card's review tasks in full. Node only.
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent, BoardItem, MergeView, RoundCommit, TaskRound } from './protocol'
import { briefField, briefSection, linkedSpecFile, personaName, type RenameMap } from './shared/model'
import { assignCommits, branchCommits, branchRange, landingMerge, runGit, safeBranch, type GitRunner } from './git-history'
import type { CardConsult, CardReport, RecordedRun } from './task-actions'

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

function linkedTasksOf(
  item: BoardItem,
  all: BoardItem[],
  renamed: RenameMap,
  link: (entry: BoardItem) => string | null | undefined,
  round: (entry: BoardItem) => number | null | undefined
): BoardItem[] {
  if (!item.specFile || item.reviews || item.consults) return []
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
      filesModified: round.report?.filesModified ?? []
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
 * Every Orca task of a card, in any Run: each round of its work, of each of its reviews and of each brokered consult
 * (board.ps1 links them by task ID), and the starts the board recorded for those cards that the board has not linked yet.
 */
export function cardTaskIds(item: BoardItem, all: BoardItem[], runs: RecordedRun[], renamed: RenameMap = {}): string[] {
  const cards = [item, ...reviewTasksOf(item, all, renamed), ...consultTasksOf(item, all, renamed)]
  const keys = new Set(cards.map((card) => card.key))
  const ids = [...cards.flatMap((card) => [card.taskId, ...card.olderTaskIds]), ...runs.filter((run) => keys.has(run.key)).map((run) => run.taskId)]
  return [...new Set(ids.filter((id): id is string => Boolean(id)))]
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

/** What state/history/<spec>.json keeps of a card: each round's commits, saved before the board deletes its branch. */
/** `merge`: the merge commit that landed the branch in the team checkout's HEAD, when there was one (View changes). */
/** `landing`: the Merge section as Approve & merge left it (writeLanding), so it shows the same once the branch is gone. */
export type CardHistory = {
  version: 1
  branch: string
  savedAt: string
  merge?: string
  landing?: MergeView
  rounds: Array<{ round: number; taskId: string; commits: RoundCommit[] }>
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
  const file = historyFile(teamFolder, item.key)
  if (!file) throw new Error(`"${item.title}" is not a spec card, so it has no history file.`)
  const commits = await branchCommits(input.repoRoot, input.branch, input.git ?? runGit)
  if (!commits) throw new Error(`git could not read the commits of ${input.branch}`)
  const before = new Map((await readCardHistory(teamFolder, item.key))?.rounds.map((round) => [round.taskId, round.commits]) ?? [])
  const rounds = assignCommits(item.rounds ?? [], commits).map((round) => {
    const now = round.commits ?? []
    return { round: round.round, taskId: round.taskId, commits: now.length ? now : (before.get(round.taskId) ?? []) }
  })
  const merge = await landedIn(input.repoRoot, input.branch, input.git ?? runGit)
  // The Merge section written by Approve & merge before the cleanup stays with the commits.
  const landing = (await readCardHistory(teamFolder, item.key))?.landing
  const history: CardHistory = { version: 1, branch: input.branch, savedAt: new Date().toISOString(), ...(merge ? { merge } : {}), ...(landing ? { landing } : {}), rounds }
  await writeHistory(teamFolder, file, history)
  return file
}

/** Written whole, then renamed: a cut-off write never leaves half a file in its place. */
async function writeHistory(teamFolder: string, file: string, history: CardHistory): Promise<void> {
  await mkdir(join(teamFolder, 'state', 'history'), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(history, null, 2)}\n`, 'utf8')
  await rename(temp, file)
}

/**
 * Keeps the card's Merge section (Approve & merge's result) in state/history/<spec>.json, next to the commits the
 * cleanup saves there. Written right after the merge, before the cleanup may delete the branch, and again with what
 * the cleanup said.
 */
export async function writeLanding(teamFolder: string, item: Pick<BoardItem, 'key' | 'title'>, branch: string, landing: MergeView): Promise<void> {
  const file = historyFile(teamFolder, item.key)
  if (!file) throw new Error(`"${item.title}" is not a spec card, so it has no history file.`)
  const history = (await readCardHistory(teamFolder, item.key)) ?? { version: 1, branch, savedAt: new Date().toISOString(), rounds: [] }
  await writeHistory(teamFolder, file, { ...history, landing })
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
    const history = JSON.parse(await readFile(file, 'utf8')) as Partial<CardHistory> | null
    return history?.version === 1 && Array.isArray(history.rounds) ? (history as CardHistory) : null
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

export async function cardDetail(item: BoardItem, all: BoardItem[], context: DetailContext): Promise<BoardItem> {
  // Reviews and consults are read-only, so only a task card's own branch holds commits of its rounds.
  const ownCard = Boolean(context.repoRoot && item.specFile && !item.reviews && !item.consults)
  const commits = ownCard ? await branchCommits(context.repoRoot as string, item.branch, context.git ?? runGit) : null
  let rounds = assignCommits(withPersonas(item, context), commits)
  const history = ownCard && safeBranch(item.branch) && context.teamFolder ? await readCardHistory(context.teamFolder, item.key) : null
  // The branch is gone (the board deleted it after Merged): the commits saved just before the delete. Else a round
  // whose commit a later round amended: the commit saved when it reported.
  if (history) rounds = commits ? withAmendedCommits(rounds, history, commits) : withSavedCommits(rounds, history)
  const linked = (task: BoardItem) => withoutDuplicateReport({ ...task, rounds: withPersonas(task, context) })
  const reviewTasks = reviewTasksOf(item, all, context.renamed).map(linked)
  const consultTasks = consultTasksOf(item, all, context.renamed).map(linked)
  return withoutDuplicateReport({ ...item, rounds, reviewTasks, consultTasks })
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
