// The team folder and the snapshot shapes the worker shows. Node only: never imported by the editor.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { BoardCounts, BoardItem, BoardResult, BoardSnapshot, Column, OmittedDoneLinks, TaskRound } from './protocol'
import { cardsNeedingYou, dependencyResolver, indexByTask, isEmptyTeam, ownerOf, taskItems, tasksBySpec, type RenameMap } from './shared/model'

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

/** board.load leaves out the brief, report body and rounds that board.item sends, and a triage's saved report text. */
export function lightItem(item: BoardItem): BoardItem {
  const { brief: _brief, rounds: _rounds, reviewTasks: _reviews, consultTasks: _consults, triageTasks: _triages, followUps: _followUps, savedReportText: _saved, ...rest } = item
  return { ...rest, report: item.report ? { ...item.report, body: '' } : null }
}

/** Done cards still carry their verdict and searchable report subject. The opened card supplies the report and history. */
export function lightDoneItem(item: BoardItem): BoardItem {
  const { followUpWhy: _why, report, review, ...rest } = lightItem(item)
  return {
    ...rest,
    report: report ? { outcome: report.outcome, subject: report.subject, body: '', filesModified: [] } : null,
    review: review ? { verdict: review.verdict, lines: [] } : null
  }
}

/** Leave room below Orca's 1 MiB and 10,000-object limits. */
export const BOARD_LOAD_BUDGET_BYTES = 960 * 1024
export const BOARD_LOAD_BUDGET_OBJECTS = 9_000
const PANEL_MAX_DEPTH = 100

/** Match Orca's raw response check in requestFromPanel for the values a board reply can contain. */
export function panelCost(value: unknown): { bytes: number; objects: number; depth: number } {
  const seen = new WeakSet<object>()
  let bytes = 0
  let objects = 0
  let depth = 0
  function visit(entry: unknown, level: number): void {
    if (typeof entry === 'string') bytes += Buffer.byteLength(entry, 'utf8')
    else if (typeof entry === 'number') bytes += 8
    else if (entry == null || typeof entry === 'boolean') bytes += 1
    else if (typeof entry !== 'object') bytes = Infinity
    else if (seen.has(entry)) bytes += 8
    else {
      seen.add(entry)
      objects++
      depth = Math.max(depth, level)
      if (level > PANEL_MAX_DEPTH) return
      if (Array.isArray(entry)) {
        bytes += 8 + 4 * entry.length
        for (const element of entry) visit(element, level + 1)
      } else {
        for (const [key, field] of Object.entries(entry)) {
          bytes += 4 + Buffer.byteLength(key, 'utf8')
          visit(field, level + 1)
        }
      }
    }
  }
  visit(value, 0)
  return { bytes, objects, depth }
}

function boardLoadSize(result: BoardResult) {
  const cost = panelCost(result)
  const jsonBytes = Buffer.byteLength(JSON.stringify(result), 'utf8')
  const fits = Math.max(cost.bytes, jsonBytes) < BOARD_LOAD_BUDGET_BYTES &&
    cost.objects <= BOARD_LOAD_BUDGET_OBJECTS && cost.depth <= PANEL_MAX_DEPTH
  return { ...cost, jsonBytes, fits }
}

export function limitBoardLoad(result: BoardResult): BoardResult {
  const size = boardLoadSize(result)
  if (size.fits) return result
  function tooLarge(required: typeof size): BoardResult {
    return {
      ok: false,
      error: `The required cards and board settings use ${Math.max(required.bytes, required.jsonBytes)} bytes, ${required.objects} objects, and depth ${required.depth}. The load limits are ${BOARD_LOAD_BUDGET_BYTES} bytes, ${BOARD_LOAD_BUDGET_OBJECTS} objects, and depth ${PANEL_MAX_DEPTH}.`,
      teamFolder: null,
      loadedAt: result.loadedAt
    }
  }
  if (!result.ok) return tooLarge(size)

  const { snapshot } = result
  const { items, renamed } = snapshot
  const bySpec = tasksBySpec(items)
  const groups = new Map<BoardItem, BoardItem[]>()
  for (const item of items) {
    const root = ownerOf(item, items, renamed, { bySpec, evenFailed: true }) ?? item
    const members = groups.get(root) ?? []
    members.push(item)
    groups.set(root, members)
  }
  const pending = new Set([...snapshot.reviewFailed, ...snapshot.pendingSendBacks])
  const byTask = indexByTask(items)
  const resolveDependency = dependencyResolver(items, renamed)
  const linked = new Set<string>()
  const targets = new Map<string, { refs: Map<string, BoardItem>; deps: Map<string, BoardItem> }>()
  // Resolve both directions before the cut, including links written by Done cards.
  for (const item of items) {
    if (!item.dependsOn.length && !item.followUpOf && !item.deps.length) continue
    const refs = new Map<string, BoardItem>()
    const deps = new Map<string, BoardItem>()
    const record = (ref: string, target: BoardItem, links: Map<string, BoardItem>) => {
      if (target.key === item.key) return
      links.set(ref, target)
      if (item.column !== 'Done') linked.add(target.key)
      if (target.column !== 'Done') linked.add(item.key)
    }
    for (const ref of [...item.dependsOn, ...(item.followUpOf ? [item.followUpOf] : [])]) {
      const target = resolveDependency(ref, item)
      if (target) record(ref, target, refs)
    }
    for (const id of item.deps) {
      const target = byTask.get(id)
      if (target) record(id, target, deps)
    }
    if (refs.size || deps.size) targets.set(item.key, { refs, deps })
  }
  const done = [...groups]
    .filter(([, members]) => members.every((item) => item.column === 'Done' &&
      !item.attention && !item.openQuestions && !pending.has(item.key) && !linked.has(item.key)))
    .sort(([a], [b]) => a.time.localeCompare(b.time) || a.key.localeCompare(b.key))

  function omitOldest(count: number): BoardResult {
    const omitted = new Set(done.slice(0, count).flatMap(([, members]) => members.map((item) => item.key)))
    const retained = (key: string) => !omitted.has(key)
    const titles = new Map<string, string>()
    const sources = new Map<string, OmittedDoneLinks['sources'][string]>()
    const omittedRefs = (links: Map<string, BoardItem>) => {
      const entries: [string, string][] = []
      for (const [ref, target] of links) {
        if (retained(target.key)) continue
        entries.push([ref, target.key])
        titles.set(target.key, target.title)
      }
      return entries
    }
    for (const [key, links] of targets) {
      if (!retained(key)) continue
      const refs = omittedRefs(links.refs)
      const deps = omittedRefs(links.deps)
      if (refs.length || deps.length) sources.set(key, {
        ...(refs.length ? { refs: Object.fromEntries(refs) } : {}),
        ...(deps.length ? { deps: Object.fromEntries(deps) } : {})
      })
    }
    return {
      ok: true,
      loadedAt: result.loadedAt,
      snapshot: {
        ...snapshot,
        items: items.filter((item) => retained(item.key)),
        omittedDone: count,
        ...(titles.size ? { omittedDoneLinks: { titles: Object.fromEntries(titles), sources: Object.fromEntries(sources) } } : {}),
        decisions: Object.fromEntries(Object.entries(snapshot.decisions).filter(([key]) => retained(key))),
        problems: snapshot.problems.filter((problem) => retained(problem.key)),
        reviewFailed: snapshot.reviewFailed.filter(retained),
        pendingSendBacks: snapshot.pendingSendBacks.filter(retained)
      }
    }
  }

  // Find an oldest-first cut that fits, including its links to omitted cards.
  let low = 1
  let high = done.length
  let answer = omitOldest(high)
  const minimum = boardLoadSize(answer)
  if (!minimum.fits) return tooLarge(minimum)
  while (low < high) {
    const count = Math.floor((low + high) / 2)
    const candidate = omitOldest(count)
    if (boardLoadSize(candidate).fits) {
      high = count
      answer = candidate
    } else {
      low = count + 1
    }
  }
  return answer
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
      [item.key, item.column, item.state, item.status, item.priority, item.title, item.review?.lines.length ?? 0, item.report?.subject ?? '', item.cardReportAvailable, item.column === 'Done' ? item.specModified : null].join('|')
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
