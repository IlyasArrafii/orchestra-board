// What `board.item` sends for one card on top of board.ps1's item: who did each round, the commits of each
// round on the task's branch, and the card's review tasks in full. Node only.
import type { Agent, BoardItem, TaskRound } from './protocol'
import { linkedSpecFile, type RenameMap } from './shared/model'
import { assignCommits, branchCommits, runGit, type GitRunner } from './git-history'
import type { RecordedRun } from './task-actions'

export type DetailContext = {
  /** The repository the team folder sits in; null leaves the commits out. */
  repoRoot: string | null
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

const withPersonas = (item: BoardItem, context: DetailContext): TaskRound[] =>
  (item.rounds ?? []).map((round) => ({ ...round, persona: roundPersona(round, context.runs, context.agents, item.persona) }))

/** Review tasks of a card, every round, oldest first; a `**Reviews:**` line naming the card's spec by its agent's old ID counts. */
export function reviewTasksOf(item: BoardItem, all: BoardItem[], renamed: RenameMap = {}): BoardItem[] {
  if (!item.specFile || item.reviews) return []
  const specs = new Set(all.map((entry) => entry.specFile))
  return all
    .filter((entry) => entry.reviews && linkedSpecFile(entry.reviews, (file) => specs.has(file), renamed) === item.specFile)
    .sort((a, b) => (a.reviewRound ?? 0) - (b.reviewRound ?? 0) || (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.key.localeCompare(b.key))
}

/**
 * Every Orca task of a card, in any Run: each round of its work and of each of its reviews (board.ps1 links them by
 * task ID), and the starts the board recorded for those cards that the board has not linked yet.
 */
export function cardTaskIds(item: BoardItem, all: BoardItem[], runs: RecordedRun[]): string[] {
  const cards = [item, ...reviewTasksOf(item, all)]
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

export async function cardDetail(item: BoardItem, all: BoardItem[], context: DetailContext): Promise<BoardItem> {
  // Reviews are read-only, so only a task card's own branch holds commits of its rounds.
  const commits = context.repoRoot && item.specFile && !item.reviews ? await branchCommits(context.repoRoot, item.branch, context.git ?? runGit) : null
  const reviewTasks = reviewTasksOf(item, all, context.renamed).map((review) => withoutDuplicateReport({ ...review, rounds: withPersonas(review, context) }))
  return withoutDuplicateReport({ ...item, rounds: assignCommits(withPersonas(item, context), commits), reviewTasks })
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
