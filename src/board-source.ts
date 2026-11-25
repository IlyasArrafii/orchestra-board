// The team folder and the snapshot shapes the worker shows. Node only: never imported by the editor.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { BoardCounts, BoardItem, BoardResult, BoardSnapshot, Column, TaskRound } from './protocol'
import { cardsNeedingYou, isEmptyTeam, taskItems, type RenameMap } from './shared/model'

/** What the Node reader (board-read.ts, readBoard) builds; the worker adds agents, teams and decisions to make a BoardSnapshot. */
export type ScriptSnapshot = Pick<BoardSnapshot, 'generatedAt' | 'teamFolder' | 'columns' | 'items'>

export const COLUMNS: Column[] = ['Backlog', 'In Progress', 'Under Review', 'Done']

type Exists = (path: string) => boolean

/** A team folder holds team.json or tasks/. */
export function isTeamFolder(folder: string, exists: Exists = existsSync): boolean {
  return exists(join(folder, 'team.json')) || exists(join(folder, 'tasks'))
}

/**
 * The team folder (team.json, agents/, teams/, tasks/, inbox/): the Team folder setting, a full path. Null
 * while it is empty (or not a full path) until the worker sets the default (setup.ts, defaultTeamFolder).
 */
export function resolveTeamFolder(setting: unknown): string | null {
  const configured = typeof setting === 'string' ? setting.trim() : ''
  return configured && isAbsolute(configured) ? resolve(configured) : null
}

/** The board of a folder with no team yet (or no folder): every column empty. */
export function emptySnapshot(teamFolder: string | null, now: Date = new Date()): ScriptSnapshot {
  return { generatedAt: now.toISOString(), teamFolder, columns: COLUMNS, items: [] }
}

/** Orca can start plugin workers without APPDATA/LOCALAPPDATA, which the `orca` CLI needs to find its runtime. */
export function childEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): NodeJS.ProcessEnv {
  const next = { ...env }
  if (platform === 'win32') {
    next.APPDATA ||= join(home, 'AppData', 'Roaming')
    next.LOCALAPPDATA ||= join(home, 'AppData', 'Local')
  }
  return next
}

/** The board's shape of a snapshot: every list field a list, every optional field null when it is not there. */
export function normalizeSnapshot(snapshot: ScriptSnapshot): ScriptSnapshot {
  // A one-item list may be a plain value (the reader keeps PowerShell's unrolling, board-read.ts); the board reads lists.
  const list = (entry: unknown): string[] => (Array.isArray(entry) ? entry.map(String) : entry ? [String(entry)] : [])
  for (const item of snapshot.items) {
    item.dependsOn = list(item.dependsOn)
    item.waitingFor = list(item.waitingFor)
    if (item.waitingForRemoved !== undefined) item.waitingForRemoved = list(item.waitingForRemoved)
    if (item.waitsOn !== undefined) item.waitsOn = list(item.waitsOn)
    item.proposedAssignee ??= null
    item.proposedReviewer ??= null
    item.branch ??= null
    item.review = item.review ? { ...item.review, lines: list(item.review.lines) } : null
    const rounds: unknown = item.rounds
    item.rounds = (Array.isArray(rounds) ? rounds : rounds ? [rounds] : []) as TaskRound[]
    for (const round of item.rounds) {
      if (round.report) round.report.filesModified = list(round.report.filesModified)
    }
  }
  return snapshot
}

/** board.load answers at most 1 MiB, so it leaves out each card's brief, report body and rounds; board.item sends them. */
export function lightItem(item: BoardItem): BoardItem {
  const { brief: _brief, rounds: _rounds, reviewTasks: _reviews, consultTasks: _consults, triageTasks: _triages, followUps: _followUps, ...rest } = item
  return { ...rest, report: item.report ? { ...item.report, body: '' } : null }
}

/** Tasks per column, as the board shows them: a review counts inside its task, not as a card. */
export function countColumns(items: BoardItem[], renamed: RenameMap = {}): BoardCounts {
  const counts: BoardCounts = { Backlog: 0, 'In Progress': 0, 'Under Review': 0, Done: 0 }
  for (const item of taskItems(items, renamed)) {
    if (item.column in counts) {
      counts[item.column] += 1
    }
  }
  return counts
}

/** Changes here are what an open board needs to redraw for. */
export function boardSignature(items: BoardItem[]): string {
  return items
    .map((item) =>
      [item.key, item.column, item.state, item.status, item.priority, item.title, item.review?.lines.length ?? 0, item.report?.subject ?? '', item.cardReportAvailable].join('|')
    )
    .sort()
    .join('\n')
}

/** The cards the status bar tooltip lists by name; the rest are counted. */
const NEEDS_YOU_LISTED = 8

export type StatusBarView = { text: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; tooltip: string }

export function statusBarView(result: BoardResult): StatusBarView {
  if (!result.ok) {
    return { text: 'Orchestra: error', tone: 'danger', tooltip: `Orchestra Board failed to load: ${result.error}` }
  }
  if (isEmptyTeam(result.snapshot)) {
    return { text: 'Orchestra: set up', tone: 'neutral', tooltip: 'Orchestra Board: no agents yet. Open the board and add them in Settings.' }
  }
  const counts = countColumns(result.snapshot.items, result.snapshot.renamed)
  const tooltip = `Orchestra Board — Backlog ${counts.Backlog} · In Progress ${counts['In Progress']} · Under Review ${counts['Under Review']} · Done ${counts.Done}`
  // Cards that wait for the person come first: the count, and each card with why in the tooltip.
  const waiting = cardsNeedingYou(result.snapshot)
  if (waiting.length) {
    const lines = waiting.slice(0, NEEDS_YOU_LISTED).map(({ item, why }) => `• ${item.title}: ${why.length > 120 ? `${why.slice(0, 119)}…` : why}`)
    if (waiting.length > NEEDS_YOU_LISTED) lines.push(`• and ${waiting.length - NEEDS_YOU_LISTED} more`)
    return { text: `Orchestra · ${waiting.length} need you`, tone: 'warning', tooltip: [`Orchestra Board: ${waiting.length === 1 ? 'a card needs' : `${waiting.length} cards need`} you`, ...lines, tooltip].join('\n') }
  }
  const text = `Orchestra ${counts.Backlog} · ${counts['In Progress']} · ${counts['Under Review']}`
  const tone = counts['Under Review'] > 0 ? 'warning' : counts['In Progress'] > 0 ? 'accent' : 'neutral'
  return { text, tone, tooltip }
}
