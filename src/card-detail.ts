// What `board.item` sends for one card on top of board.ps1's item: who did each round, the commits of each
// round on the task's branch, and the card's review tasks in full. Node only.
import type { Agent, BoardItem, TaskRound } from './protocol'
import { assignCommits, branchCommits, runGit, type GitRunner } from './git-history'
import type { RecordedRun } from './task-actions'

export type DetailContext = {
  /** The repository the team folder sits in; null leaves the commits out. */
  repoRoot: string | null
  runs: RecordedRun[]
  agents: Agent[]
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

/** Review tasks of a card, every round, oldest first. */
export function reviewTasksOf(item: BoardItem, all: BoardItem[]): BoardItem[] {
  if (!item.specFile || item.reviews) return []
  return all
    .filter((entry) => entry.reviews === item.specFile)
    .sort((a, b) => (a.reviewRound ?? 0) - (b.reviewRound ?? 0) || (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.key.localeCompare(b.key))
}

export async function cardDetail(item: BoardItem, all: BoardItem[], context: DetailContext): Promise<BoardItem> {
  // Reviews are read-only, so only a task card's own branch holds commits of its rounds.
  const commits = context.repoRoot && item.specFile && !item.reviews ? await branchCommits(context.repoRoot, item.branch, context.git ?? runGit) : null
  const reviewTasks = reviewTasksOf(item, all).map((review) => ({ ...review, rounds: withPersonas(review, context) }))
  return { ...item, rounds: assignCommits(withPersonas(item, context), commits), reviewTasks }
}
