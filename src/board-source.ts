// Runs `board.ps1 -Json` and shapes what the worker shows. Node only: never imported by the editor.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { BoardCounts, BoardItem, BoardResult, BoardSnapshot, Column, TaskRound } from './protocol'
import { cardsNeedingYou, isEmptyTeam, taskItems, type RenameMap } from './shared/model'

/** What board.ps1 -Json prints; the worker adds agents, teams and decisions to make a BoardSnapshot. */
export type ScriptSnapshot = Pick<BoardSnapshot, 'generatedAt' | 'teamFolder' | 'columns' | 'items'>

export const COLUMNS: Column[] = ['Backlog', 'In Progress', 'Under Review', 'Done']
const BOARD_SCRIPT = 'board.ps1'
const RUN_TIMEOUT_MS = 90_000
const ERROR_LIMIT = 2_000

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

export function pwshCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const candidates = ['pwsh']
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files']) {
      if (base) {
        candidates.push(join(base, 'PowerShell', '7', 'pwsh.exe'))
      }
    }
  }
  return [...new Set(candidates)]
}

/** PowerShell's error view may carry ANSI colours; the board shows plain text. */
export function cleanError(text: string): string {
  const plain = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim()
  return plain.length > ERROR_LIMIT ? `${plain.slice(0, ERROR_LIMIT)}…` : plain
}

export function parseSnapshot(stdout: string): ScriptSnapshot {
  const text = stdout.replace(/^\uFEFF/, '').trim()
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error(`board.ps1 did not print JSON: ${cleanError(text.slice(0, 300))}`)
  }
  const snapshot = value as ScriptSnapshot
  if (!snapshot || !Array.isArray(snapshot.items)) {
    throw new Error('board.ps1 printed JSON without an items list')
  }
  return normalizeSnapshot(snapshot)
}

/** The board's shape of a snapshot, whichever reader built it (board.ps1, or the Node reader in board-read.ts). */
export function normalizeSnapshot(snapshot: ScriptSnapshot): ScriptSnapshot {
  // PowerShell's JSON can turn a one-item list into a plain string; the board always reads lists.
  const list = (entry: unknown): string[] => (Array.isArray(entry) ? entry.map(String) : entry ? [String(entry)] : [])
  for (const item of snapshot.items) {
    item.dependsOn = list(item.dependsOn)
    item.waitingFor = list(item.waitingFor)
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

type ExecError = Error & { code?: string | number }

function execText(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      file,
      args,
      { cwd, env, signal, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const failure: ExecError = new Error(cleanError(String(stderr ?? '')) || error.message)
          failure.code = (error as ExecError).code
          reject(failure)
          return
        }
        resolvePromise(stdout)
      }
    )
  })
}

/** Runs the plugin's own scripts/board.ps1 against a team folder; a folder with no team yet is an empty board. */
export async function runBoard(teamFolder: string, script: string, signal?: AbortSignal): Promise<ScriptSnapshot> {
  if (!isTeamFolder(teamFolder)) return emptySnapshot(teamFolder)
  if (!existsSync(script)) throw new Error(`The plugin's ${BOARD_SCRIPT} is missing: ${script}`)
  const env = childEnv(process.env)
  const args = ['-NoProfile', '-NonInteractive', '-File', script, '-TeamFolder', teamFolder, '-Json']
  let missing: unknown = null
  for (const pwsh of pwshCandidates(env, process.platform)) {
    try {
      return parseSnapshot(await execText(pwsh, args, dirname(teamFolder), env, signal))
    } catch (error) {
      if ((error as ExecError).code === 'ENOENT') {
        missing = error
        continue
      }
      throw error
    }
  }
  throw new Error(`PowerShell 7 (pwsh) was not found: ${(missing as Error | null)?.message ?? 'no candidate'}`)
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
      [item.key, item.column, item.state, item.status, item.priority, item.title, item.review?.lines.length ?? 0, item.report?.subject ?? ''].join('|')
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
