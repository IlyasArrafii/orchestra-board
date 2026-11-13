// The board snapshot built in Node: the same ScriptSnapshot that scripts/board.ps1 -Json gives through parseSnapshot,
// rule for rule, from the same team folder and the same Orca answers. Read-only, like board.ps1: it calls run-list,
// task-list, and for a Run with a blocked task gate-list and worker-list, never `check` (which marks messages as read),
// and it writes nothing. BoardReader reads the board with the reader the Board reader setting names: Node, with board.ps1
// as the fallback, or board.ps1 beside it to log where the two differ. Node only: never imported by the editor.
//
// Where board.ps1 leans on PowerShell's own behaviour, this module copies it on purpose: string comparisons ignore case
// (-eq, -in, -match, switch), regexes use .NET's \s, \w and multiline ^ and $, an `if` that yields one value unrolls
// lists (parseSnapshot normalises those), and Sort-Object is .NET's unstable introsort (sortLikePowerShell).
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import type { BoardItem, BoardReaderMode, BoardReport, Column, ItemState, Priority, ReaderFallbacks, TaskRound } from './protocol'
import { childEnv, COLUMNS, emptySnapshot, isTeamFolder, normalizeSnapshot, type ScriptSnapshot } from './board-source'
import { orcaCandidates } from './task-actions'

/** One orca CLI call (`--json` is added by the runner); resolves with the answer's `result`, rejects on a failed call. */
export type OrcaCall = (args: string[]) => Promise<unknown>

/** How long one orca call may take, as runOrca allows by default. */
const ORCA_TIMEOUT_MS = 30_000
/** Runs read at once: each is one task-list (and for a blocked task gate-list and worker-list). */
const RUN_CONCURRENCY = 8
const BRIEF_LIMIT = 30_000
const REPORT_BODY_LIMIT = 20_000
const DONE_VERDICTS = ['Approved', 'Merged', 'Closed']
const ENDED_WORKER_STATES = ['stopped', 'failed', 'abandoned']

const STATE_LABELS: Record<string, string> = {
  'not-started': 'Not started',
  'queued-deps': 'Queued: waiting on dependencies',
  'queued-ready': 'Queued: ready to start',
  working: 'Working',
  blocked: 'Blocked by decision gate',
  'blocked-no-gate': 'Blocked',
  cancelled: 'Cancelled',
  failed: 'Failed: needs a look',
  reviewing: 'In review',
  reviewed: 'Reviewed',
  'review-done': 'Review delivered',
  'consult-done': 'Consult delivered',
  'triage-done': 'Triage delivered',
  'failed-resolved': 'Failed, resolved',
  'inline-done': 'Inline: reviewed in parent spec',
  approved: 'Approved',
  merged: 'Merged',
  closed: 'Closed',
  'changes-requested': 'Changes requested',
  interim: 'Interim review',
  'not-reviewed': 'Not reviewed',
  waiting: 'Waiting for another task'
}

// ---- PowerShell and .NET behaviour board.ps1 relies on ----

/** .NET's regex \s and Char.IsWhiteSpace (JS \s adds U+FEFF and lacks U+0085). */
const WS_CHARS = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const S = `[${WS_CHARS}]`
const NOT_S = `[^${WS_CHARS}]`
/** .NET's `.`: anything but \n (JS also stops at \r, U+2028 and U+2029). */
const DOT = '[^\\n]'
/** .NET's \w, for its \b. */
const W = '[\\p{L}\\p{Mn}\\p{Nd}\\p{Pc}]'
/** .NET's multiline ^ and $: at the ends of the text or next to a \n (JS's /m also takes \r, U+2028 and U+2029). */
const BOL = '(?<=^|\\n)'
const EOL = '(?=\\n|$)'

const trimEnd = (text: string): string => text.replace(new RegExp(`${S}+$`, 'u'), '')
const trim = (text: string): string => trimEnd(text).replace(new RegExp(`^${S}+`, 'u'), '')

/** PowerShell's comparisons: culture-invariant and case-insensitive. */
const collator = new Intl.Collator('en-US', { sensitivity: 'accent' })
const compare = (a: string, b: string): number => collator.compare(a, b)

/** `-eq` on strings: two nulls are equal, a null equals nothing else. */
function ieq(a: unknown, b: unknown): boolean {
  if (a == null || b == null) return a == null && b == null
  return compare(psStr(a), psStr(b)) === 0
}

const isIn = (value: unknown, list: string[]): boolean => list.some((entry) => ieq(value, entry))

/** `"$value"`: null is empty, a list joins with spaces, a boolean is True or False. */
function psStr(value: unknown): string {
  if (value == null) return ''
  if (Array.isArray(value)) return value.map(psStr).join(' ')
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/** PowerShell's truthiness: an empty string, 0, an empty list or a list of one falsy value is false. */
function truthy(value: unknown): boolean {
  if (value == null || value === false || value === '' || value === 0) return false
  if (Array.isArray(value)) return value.length > 1 || (value.length === 1 && truthy(value[0]))
  return true
}

/** What a pipeline makes of a value: a list's items, one value, or nothing for null. */
const piped = (value: unknown): unknown[] => (Array.isArray(value) ? value : value == null ? [] : [value])

/** A missing property reads as $null. */
const orNull = <T>(value: T | undefined): T | null => (value === undefined ? null : value)

/** StartsWith(prefix, OrdinalIgnoreCase). */
function startsWithIgnoreCase(text: string, prefix: string): boolean {
  if (text.length < prefix.length) return false
  const upper = (chars: string) => [...chars].map((c) => (c.toUpperCase().length === 1 ? c.toUpperCase() : c)).join('')
  return upper(text.slice(0, prefix.length)) === upper(prefix)
}

/**
 * Sort-Object as PowerShell 7 runs it: .NET's introsort (ArraySortHelper), which is not stable, so items with the same
 * key keep the order it leaves them in. Rounds with the same created_at come out in board.ps1's order only this way.
 */
export function sortLikePowerShell<T>(items: T[], keyOf: (item: T) => string): T[] {
  const keys = items.map((item, index) => ({ item, key: keyOf(item), index }))
  const cmp = (a: (typeof keys)[number], b: (typeof keys)[number]) => compare(a.key, b.key)
  const swap = (i: number, j: number) => {
    const t = keys[i]
    keys[i] = keys[j]
    keys[j] = t
  }
  const swapIfGreater = (i: number, j: number) => {
    if (cmp(keys[i], keys[j]) > 0) swap(i, j)
  }
  const insertionSort = (lo: number, hi: number) => {
    for (let i = lo; i < hi; i++) {
      const t = keys[i + 1]
      let j = i
      while (j >= lo && cmp(t, keys[j]) < 0) {
        keys[j + 1] = keys[j]
        j--
      }
      keys[j + 1] = t
    }
  }
  const downHeap = (lo: number, i: number, n: number) => {
    const d = keys[lo + i - 1]
    while (i <= n >> 1) {
      let child = 2 * i
      if (child < n && cmp(keys[lo + child - 1], keys[lo + child]) < 0) child++
      if (!(cmp(d, keys[lo + child - 1]) < 0)) break
      keys[lo + i - 1] = keys[lo + child - 1]
      i = child
    }
    keys[lo + i - 1] = d
  }
  const heapSort = (lo: number, hi: number) => {
    const n = hi - lo + 1
    for (let i = n >> 1; i >= 1; i--) downHeap(lo, i, n)
    for (let i = n; i > 1; i--) {
      swap(lo, lo + i - 1)
      downHeap(lo, 1, i - 1)
    }
  }
  const partition = (lo: number, hi: number): number => {
    const middle = lo + ((hi - lo) >> 1)
    swapIfGreater(lo, middle)
    swapIfGreater(lo, hi)
    swapIfGreater(middle, hi)
    const pivot = keys[middle]
    swap(middle, hi - 1)
    let left = lo
    let right = hi - 1
    while (left < right) {
      while (cmp(keys[++left], pivot) < 0);
      while (cmp(pivot, keys[--right]) < 0);
      if (left >= right) break
      swap(left, right)
    }
    if (left !== hi - 1) swap(left, hi - 1)
    return left
  }
  const introSort = (lo: number, hi: number, depthLimit: number) => {
    while (hi > lo) {
      const size = hi - lo + 1
      if (size <= 16) {
        if (size === 2) return swapIfGreater(lo, hi)
        if (size === 3) {
          swapIfGreater(lo, hi - 1)
          swapIfGreater(lo, hi)
          swapIfGreater(hi - 1, hi)
          return
        }
        return insertionSort(lo, hi)
      }
      if (depthLimit === 0) return heapSort(lo, hi)
      depthLimit--
      const p = partition(lo, hi)
      introSort(p + 1, hi, depthLimit)
      hi = p - 1
    }
  }
  if (keys.length > 1) introSort(0, keys.length - 1, 2 * (Math.floor(Math.log2(keys.length)) + 1))
  return keys.map((entry) => entry.item)
}

// ---- Times ----

const pad = (n: number, width = 2) => String(n).padStart(width, '0')
const utcKeyOf = (date: Date) =>
  `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`

/** An ISO time PowerShell's ConvertFrom-Json turns into a DateTime; without a zone it is local time there. */
const JSON_DATE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,7})?(Z|[+-]\d{2}:\d{2})?$/
/** What [datetime]::Parse with AssumeUniversal reads from the rest: a date, maybe a time, maybe a zone; no zone is UTC. */
const PARSED_DATE = new RegExp(`^${S}*(\\d{4})-(\\d{1,2})-(\\d{1,2})(?:[ T](\\d{1,2}):(\\d{2})(?::(\\d{2})(\\.\\d+)?)?)?${S}*(Z|[+-]\\d{2}:?\\d{2})?${S}*$`, 'u')

function parseOrcaTime(text: string): Date {
  const iso = JSON_DATE.exec(text)
  if (iso && !iso[8]) {
    const [, y, mo, d, h, mi, s, fraction] = iso
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), Math.floor(Number(fraction ?? 0) * 1000))
  }
  const parts = iso ?? PARSED_DATE.exec(text)
  if (parts) {
    const [, y, mo, d, h = '0', mi = '0', s = '0', fraction, zone] = parts
    const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), Math.floor(Number(fraction ?? 0) * 1000))
    let offset = 0
    if (zone && zone !== 'Z') {
      const digits = zone.replace(':', '')
      offset = (digits[0] === '-' ? -1 : 1) * (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5)))
    }
    return new Date(utc - offset * 60_000)
  }
  const fallback = new Date(text)
  if (Number.isNaN(fallback.getTime())) throw new Error(`String '${text}' was not recognized as a valid DateTime.`)
  return fallback
}

/** Get-UtcKey: "yyyy-MM-ddTHH:mm:ss" in UTC, '' for none. */
function utcKey(value: unknown): string {
  if (value instanceof Date) return utcKeyOf(value)
  if (value == null || psStr(value) === '') return ''
  return utcKeyOf(parseOrcaTime(psStr(value)))
}

function utcIso(value: unknown): string | null {
  const key = utcKey(value)
  return key ? `${key}Z` : null
}

// ---- Specs ----

type Team = { agentIds: string[]; agentNames: Map<string, string>; renamedIds: Map<string, string> }

type Spec = {
  baseName: string
  fileName: string
  persona: string
  name: string
  priority: Priority
  heading: string | null
  text: string
  verdict: string | null
  reviewLines: string[]
  reviews: string | null
  reviewRound: number | null
  consults: string | null
  consultRound: number | null
  triages: string | null
  triageRound: number | null
  followUpOf: string | null
  from: string | null
  startManual: boolean
  assignee: string | null
  reviewer: string | null
  branch: string | null
  dependsOn: string[]
  modified: Date
}

const REVIEW_HEADING = new RegExp(`${BOL}## Review${S}*${EOL}`, 'u')
const SEPARATOR = new RegExp(`${BOL}---${S}*${EOL}`, 'u')
const VERDICT_LINE = new RegExp(`^(Approved|Merged|Closed|Changes requested|Interim|Rework)(?!${W})`, 'u')
const PRIORITY = new RegExp(`${BOL}\\*\\*Priority:\\*\\*${S}*(P[1-3])(?!${W})`, 'iu')
const HEADING = new RegExp(`${BOL}# Task:${DOT}*${EOL}`, 'iu')
const HEADING_PREFIX = new RegExp(`^# Task:${S}*`, 'iu')
const DEPENDS_ON = new RegExp(`${BOL}\\*\\*Depends on:\\*\\*${S}*(${DOT}+?)${S}*${EOL}`, 'giu')
const NO_DEPENDENCY = /^(none|tidak ada|-)$/iu
const RESOLVES = new RegExp(`${BOL}\\*\\*Resolves:\\*\\*`, 'iu')
const linkLine = (field: string, roundWord: string) =>
  new RegExp(`${BOL}\\*\\*${field}:\\*\\*${S}*(tasks/${NOT_S}+\\.md)(?:${S}*\\(${roundWord}(\\d+)\\))?`, 'iu')
const REVIEWS_LINE = linkLine('Reviews', `round${S}*`)
const CONSULTS_LINE = linkLine('Consults', `(?:round${S}*)?`)
const TRIAGES_LINE = linkLine('Triages', `(?:round${S}*)?`)

const lf = (text: string) => text.replace(/\r\n/g, '\n')

function reviewText(text: string): string | null {
  const heading = REVIEW_HEADING.exec(text)
  return heading ? text.slice(heading.index + heading[0].length) : null
}

/** The last verdict line under "## Review" decides; "Rework" opens a new round (no verdict). */
function verdictOf(text: string): string | null {
  const review = reviewText(text)
  if (review === null) return null
  let verdict: string | null = null
  for (const line of review.split('\n')) {
    const found = VERDICT_LINE.exec(line)
    if (found) verdict = found[1]
  }
  return verdict === 'Rework' ? null : verdict
}

function linkOf(text: string, line: RegExp): { file: string; round: number } | null {
  const found = line.exec(text)
  return found ? { file: found[1], round: found[2] ? Number.parseInt(found[2], 10) : 1 } : null
}

function specField(text: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const found = new RegExp(`${BOL}\\*\\*${escaped}:\\*\\*${S}*(${DOT}+?)${S}*${EOL}`, 'iu').exec(text)
  return found ? found[1] : null
}

/** The longest ID in `ids` that `base` starts with, followed by a dash. */
function longestPrefix(base: string, ids: Iterable<string>): string | null {
  let best: string | null = null
  for (const id of ids) if (startsWithIgnoreCase(base, `${id}-`) && (best === null || id.length > best.length)) best = id
  return best
}

function readSpec(fileName: string, raw: string, modified: Date, team: Team): Spec {
  const text = lf(raw)
  const baseName = fileName.slice(0, -'.md'.length)
  const owner = longestPrefix(baseName, team.agentIds)
  const persona = owner ?? '-'
  const name = owner ? baseName.slice(owner.length + 1) : baseName.includes('-') ? baseName.slice(baseName.indexOf('-') + 1) : baseName
  const review = reviewText(text)
  const beforeReview = review !== null ? text.slice(0, text.length - review.length) : text
  const reviewed = linkOf(beforeReview, REVIEWS_LINE)
  const consulted = reviewed ? null : linkOf(beforeReview, CONSULTS_LINE)
  const triaged = reviewed || consulted ? null : linkOf(beforeReview, TRIAGES_LINE)
  // A line keeps its indent: an indented line continues the note above it and is never a verdict.
  const reviewLines = review === null ? [] : review.split('\n').map(trimEnd).filter((line) => trim(line) !== '')
  const separator = SEPARATOR.exec(beforeReview)
  const briefPart = separator ? beforeReview.slice(separator.index + separator[0].length) : beforeReview
  const dependsOn = [...briefPart.matchAll(DEPENDS_ON)]
    .flatMap((found) => found[1].split(new RegExp(`${S}*;${S}*`, 'u')))
    .filter((entry) => entry && !NO_DEPENDENCY.test(entry))
  const priority = PRIORITY.exec(text)
  const heading = HEADING.exec(text)
  return {
    baseName,
    fileName,
    persona,
    name: name || baseName,
    priority: (priority ? priority[1].toUpperCase() : '-') as Priority,
    heading: heading ? trimEnd(heading[0]) : null,
    text,
    verdict: verdictOf(text),
    reviewLines,
    reviews: reviewed?.file ?? null,
    reviewRound: reviewed?.round ?? null,
    consults: consulted?.file ?? null,
    consultRound: consulted?.round ?? null,
    triages: triaged?.file ?? null,
    triageRound: triaged?.round ?? null,
    followUpOf: specField(briefPart, 'Follow-up of'),
    from: specField(briefPart, 'From'),
    startManual: new RegExp(`^manual(?!${W})`, 'iu').test(specField(briefPart, 'Start') ?? ''),
    assignee: specField(briefPart, 'Assignee'),
    reviewer: specField(briefPart, 'Reviewer'),
    branch: specField(briefPart, 'Branch'),
    dependsOn,
    modified
  }
}

/** The brief: below the first `---` line (the whole text for an inline spec), above "## Review", trimmed and capped. */
function briefOf(text: string, wholeText = false): string {
  const separator = wholeText ? null : SEPARATOR.exec(text)
  let brief = separator ? text.slice(separator.index + separator[0].length) : text
  const review = REVIEW_HEADING.exec(brief)
  if (review) brief = brief.slice(0, review.index)
  brief = trim(brief)
  return brief.length > BRIEF_LIMIT ? `${brief.slice(0, BRIEF_LIMIT)}\n…` : brief
}

async function readTeam(teamFolder: string): Promise<Team> {
  let agentIds: string[] = []
  try {
    const files = await readdir(join(teamFolder, 'agents'), { withFileTypes: true })
    agentIds = ntfsOrder(files.filter((entry) => entry.isFile() && /\.md$/i.test(entry.name)).map((entry) => entry.name)).map((name) => name.slice(0, -3).toLowerCase())
  } catch {
    // no agents/ folder: no agents from file names
  }
  const agentNames = new Map<string, string>()
  const renamedIds = new Map<string, string>()
  let raw: string
  try {
    raw = await readFile(join(teamFolder, 'team.json'), 'utf8')
  } catch {
    return { agentIds, agentNames, renamedIds }
  }
  try {
    const team = (JSON.parse(raw.replace(/^﻿/, '')) ?? {}) as { agents?: unknown; renamed?: unknown }
    const agents = piped(team.agents) as Array<{ id?: unknown; name?: unknown } | null>
    agentIds = agents.map((agent) => psStr(agent?.id).toLowerCase()).filter(Boolean)
    for (const agent of agents) agentNames.set(psStr(agent?.id).toLowerCase(), psStr(agent?.name))
    if (truthy(team.renamed) && typeof team.renamed === 'object') {
      for (const [from, value] of Object.entries(team.renamed as Record<string, unknown>)) {
        const to = psStr(value).toLowerCase()
        if (agentIds.includes(to) && !agentIds.includes(from.toLowerCase())) renamedIds.set(from.toLowerCase(), to)
      }
    }
  } catch {
    // an unreadable team.json: the agents come from the file names
  }
  return { agentIds, agentNames, renamedIds }
}

/** Get-ChildItem's order on NTFS: by name, case-insensitive (ordinal on the upper-cased name). */
function ntfsOrder(names: string[]): string[] {
  const key = (name: string) => name.toUpperCase()
  return [...names].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
}

async function readSpecs(teamFolder: string, team: Team): Promise<Spec[]> {
  const dir = join(teamFolder, 'tasks')
  let names: string[]
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    names = ntfsOrder(entries.filter((entry) => entry.isFile() && /\.md$/i.test(entry.name)).map((entry) => entry.name))
  } catch {
    return []
  }
  return Promise.all(
    names.map(async (name) => {
      const path = join(dir, name)
      const [raw, info] = await Promise.all([readFile(path, 'utf8'), stat(path)])
      return readSpec(name, raw.replace(/^﻿/, ''), info.mtime, team)
    })
  )
}

// ---- Orca ----

type OrcaRow = Record<string, unknown>
type BlockedCause = 'gate' | 'ended' | 'live' | null
type OrcaTask = { task: OrcaRow; cause: BlockedCause; runObjective: string }

const rowsOf = (value: unknown): OrcaRow[] => piped(value).filter(truthy) as OrcaRow[]

/** Every row under `property` of a list Orca answers in pages (`nextCursor`). */
async function pages(orca: OrcaCall, args: string[], property: string): Promise<OrcaRow[]> {
  const rows: OrcaRow[] = []
  let cursor: unknown = null
  let previous: unknown
  do {
    const page = ((await orca(truthy(cursor) ? [...args, '--cursor', psStr(cursor)] : args)) ?? {}) as OrcaRow
    rows.push(...rowsOf(page[property]))
    previous = cursor
    cursor = page.nextCursor
  } while (truthy(cursor) && !ieq(cursor, previous))
  return rows
}

type Blockers = { gated: Set<string> | null; latest: Map<string, OrcaRow> | null }

/** A failed gate-list or worker-list leaves its part null: a blocked task then keeps "Blocked by decision gate". */
async function runBlockers(orca: OrcaCall, runId: string): Promise<Blockers> {
  const [gates, workers] = await Promise.all([
    pages(orca, ['orchestration', 'gate-list', '--run', runId, '--status', 'pending'], 'gates').catch(() => null),
    pages(orca, ['orchestration', 'worker-list', '--run', runId], 'workers').catch(() => null)
  ])
  let gated: Set<string> | null = null
  if (gates) {
    gated = new Set()
    for (const gate of gates) {
      const taskId = psStr(gate.taskId ?? gate.task_id)
      if (taskId) gated.add(taskId)
    }
  }
  let latest: Map<string, OrcaRow> | null = null
  if (workers) {
    latest = new Map()
    // worker-list is newest first: the first dispatch of a task is its latest.
    for (const worker of workers) {
      const taskId = psStr(worker.taskId)
      if (taskId && !latest.has(taskId)) latest.set(taskId, worker)
    }
  }
  return { gated, latest }
}

function blockedCause(task: OrcaRow, blockers: Blockers): BlockedCause {
  if (!blockers.gated) return null
  if (blockers.gated.has(psStr(task.id))) return 'gate'
  if (!blockers.latest) return null
  const worker = blockers.latest.get(psStr(task.id))
  if (worker && (isIn(psStr(worker.state), ENDED_WORKER_STATES) || ieq(psStr(worker.liveness), 'exited'))) return 'ended'
  return 'live'
}

/** Runs `work` over `items`, at most `limit` at once, keeping the order of the results. */
async function mapLimited<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return results
}

/** Every task of every Run that is not legacy, in Orca's order, a blocked one with why it is blocked. */
async function orcaTasks(orca: OrcaCall): Promise<OrcaTask[]> {
  const runs = (await pages(orca, ['orchestration', 'run-list', '--full'], 'runs')).filter((run) => !truthy(run.legacy))
  const perRun = await mapLimited(runs, RUN_CONCURRENCY, async (run) => {
    const runId = psStr(run.id)
    const answer = ((await orca(['orchestration', 'task-list', '--run', runId, '--full'])) ?? {}) as OrcaRow
    const tasks = rowsOf(answer.tasks)
    const isBlocked = (task: OrcaRow) => ieq(task.status, 'blocked')
    // Only a Run with a blocked task is asked why.
    const blockers = tasks.some(isBlocked) ? await runBlockers(orca, runId) : null
    return tasks.map((task): OrcaTask => ({ task, cause: blockers && isBlocked(task) ? blockedCause(task, blockers) : null, runObjective: psStr(run.objective) }))
  })
  return perRun.flat()
}

// ---- Items ----

const workerEnded = (entry: OrcaTask | null): boolean => Boolean(entry && ieq(entry.task.status, 'blocked') && entry.cause === 'ended')

function taskResult(task: OrcaRow): Record<string, unknown> | null {
  const raw = trim(psStr(task.result))
  if (!raw.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function reportOf(result: Record<string, unknown> | null): BoardReport | null {
  if (!result) return null
  let body = psStr(result.body)
  if (body.length > REPORT_BODY_LIMIT) body = `${body.slice(0, REPORT_BODY_LIMIT)}\n…`
  const reportPath = trim(psStr(result.reportPath))
  return {
    outcome: orNull(result.outcome),
    subject: orNull(result.subject),
    body,
    filesModified: piped(result.filesModified).filter(truthy),
    reportPath: reportPath || null
  } as BoardReport
}

function roundOf(entry: OrcaTask, round: number): TaskRound {
  const { task } = entry
  return {
    round,
    taskId: orNull(task.id),
    title: psStr(task.task_title),
    status: orNull(task.status),
    createdAt: utcIso(task.created_at),
    completedAt: utcIso(task.completed_at),
    workerEnded: workerEnded(entry),
    report: reportOf(taskResult(task))
  } as TaskRound
}

function isCancelled(task: OrcaRow): boolean {
  const result = trim(psStr(task.result))
  return !result.startsWith('{') && /cancel/i.test(result)
}

function placement(entry: OrcaTask | null, spec: Spec | null): [Column, ItemState | 'unknown'] {
  const doneVerdict = (verdict: string | null) => (verdict !== null && isIn(verdict, DONE_VERDICTS) ? (verdict.toLowerCase() as ItemState) : null)
  if (!entry) {
    const done = spec ? doneVerdict(spec.verdict) : null
    return done ? ['Done', done] : ['Backlog', 'not-started']
  }
  const { task } = entry
  const status = task.status
  if (ieq(status, 'pending')) return ['Backlog', 'queued-deps']
  if (ieq(status, 'ready')) return ['Backlog', 'queued-ready']
  if (ieq(status, 'dispatched')) return ['In Progress', 'working']
  // A blocked task whose worker ended with no gate pending is handled as a failed one.
  if (ieq(status, 'failed') || workerEnded(entry)) {
    if (isCancelled(task)) return ['Done', 'cancelled']
    if (spec && doneVerdict(spec.verdict)) return ['Done', 'failed-resolved']
    return ['Under Review', 'failed']
  }
  if (ieq(status, 'blocked')) return ['In Progress', entry.cause === 'live' ? 'blocked-no-gate' : 'blocked']
  if (ieq(status, 'completed')) {
    if (!spec) return ['Done', 'inline-done']
    const done = doneVerdict(spec.verdict)
    if (done) return ['Done', done]
    if (spec.reviews && !spec.verdict) return ['Done', 'review-done']
    if (spec.consults && !spec.verdict) return ['Done', 'consult-done']
    if (spec.triages && !spec.verdict) return ['Done', 'triage-done']
    if (spec.verdict === 'Changes requested') return ['In Progress', 'changes-requested']
    if (spec.verdict === 'Interim') return ['Under Review', 'interim']
    return ['Under Review', 'not-reviewed']
  }
  return ['In Progress', 'unknown']
}

function depsOf(task: OrcaRow | null): unknown[] {
  const raw = task ? trim(psStr(task.deps)) : ''
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    // ConvertFrom-Json writes a list's items to the pipeline, and a JSON null as one $null.
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

type Entry = { latest: OrcaTask | null; older: OrcaTask[]; rounds: OrcaTask[] }

function itemOf(entry: Entry, spec: Spec | null, team: Team): BoardItem {
  const latest = entry.latest
  const task = latest?.task ?? null
  const [column, state] = placement(latest, spec)
  const label = state === 'unknown' ? `Orca status: ${psStr(task?.status)}` : STATE_LABELS[state]
  let persona: string
  let title: string
  if (spec) {
    persona = spec.persona
    title = spec.heading ? spec.heading.replace(HEADING_PREFIX, '') : spec.name
  } else {
    const taskTitle = psStr(task?.task_title)
    const named = new RegExp(`^([A-Za-z][\\p{L}\\p{Mn}\\p{Nd}\\p{Pc}-]*):`, 'iu').exec(taskTitle)
    persona = named && team.agentIds.includes(named[1].toLowerCase()) ? named[1].toLowerCase() : '-'
    title = taskTitle
  }
  const item = {
    key: spec ? `spec:${spec.baseName}` : `task:${psStr(task?.id)}`,
    column,
    state: state as ItemState,
    label,
    // An inline spec has no persona above a `---` line, so any `---` in it is just a divider.
    brief: spec ? briefOf(spec.text) : briefOf(lf(psStr(task?.spec)), true),
    priority: spec ? spec.priority : ('-' as Priority),
    persona,
    name: spec ? spec.name : title,
    title,
    specFile: spec ? `tasks/${spec.fileName}` : null,
    reviews: spec ? spec.reviews : null,
    reviewRound: spec ? spec.reviewRound : null,
    consults: spec ? spec.consults : null,
    consultRound: spec ? spec.consultRound : null,
    triages: spec ? spec.triages : null,
    triageRound: spec ? spec.triageRound : null,
    followUpOf: spec ? spec.followUpOf : null,
    followUpFrom: spec && spec.followUpOf ? spec.from : null,
    startManual: spec ? spec.startManual : false,
    reviewer: null,
    proposedAssignee: spec ? spec.assignee : null,
    proposedReviewer: spec ? spec.reviewer : null,
    dependsOn: spec ? [...spec.dependsOn] : [],
    waitingFor: [],
    branch: spec ? spec.branch : null,
    specModified: spec ? utcIso(spec.modified) : null,
    taskId: orNull(task?.id),
    olderTaskIds: entry.older.map((older) => older.task.id),
    runId: orNull(task?.run_id),
    runObjective: latest ? latest.runObjective : null,
    status: orNull(task?.status),
    workerEnded: workerEnded(latest),
    deps: depsOf(task),
    createdAt: task ? utcIso(task.created_at) : null,
    completedAt: task ? utcIso(task.completed_at) : null,
    time: task ? utcKey(task.completed_at ?? task.created_at) : utcKey(spec?.modified),
    report: reportOf(task ? taskResult(task) : null),
    rounds: entry.rounds.map((round, index) => roundOf(round, index + 1)),
    review: spec && spec.reviewLines.length ? { verdict: spec.verdict, lines: [...spec.reviewLines] } : null
  }
  return item as unknown as BoardItem
}

// ---- Links between cards ----

function renamedSpecFile(file: string, team: Team): string | null {
  const found = new RegExp(`^tasks/(${DOT}+)\\.md$`, 'iu').exec(file)
  if (!found) return null
  const base = found[1]
  const old = longestPrefix(base, team.renamedIds.keys())
  return old ? `tasks/${team.renamedIds.get(old)}-${base.slice(old.length + 1)}.md` : null
}

/** The item whose spec file is `file`, else (its agent renamed) the item under the new ID. */
function findSpecItem(items: BoardItem[], file: string, team: Team, exceptKey: string | null = null): BoardItem | null {
  for (const candidate of [file, renamedSpecFile(file, team)]) {
    if (!candidate) continue
    const found = items.find((item) => (exceptKey === null || !ieq(item.key, exceptKey)) && ieq(item.specFile, candidate))
    if (found) return found
  }
  return null
}

const roundNow = (item: BoardItem) => (truthy(item.taskId) ? item.olderTaskIds.length + 1 : 1)
const nameOf = (persona: string, team: Team) => team.agentNames.get(persona) || persona

function linkReviews(items: BoardItem[], team: Team): void {
  for (const review of items.filter((item) => truthy(item.reviews))) {
    const original = findSpecItem(items, review.reviews as string, team)
    if (!original) continue
    const round = roundNow(original)
    if (review.reviewRound !== round) continue
    // A started review wins over one not started; among the same kind, the later spec name.
    const previous = original.reviewer
    if (previous) {
      const previousStarted = truthy(previous.status)
      const started = truthy(review.taskId)
      if (previousStarted && !started) continue
      if (previousStarted === started && compare(previous.key, review.key) > 0) continue
    }
    original.reviewer = { key: review.key, persona: review.persona, round, status: review.status, workerEnded: review.workerEnded }
    if (ieq(original.column, 'Under Review') && isIn(original.state, ['not-reviewed', 'reviewing', 'reviewed'])) {
      const name = nameOf(review.persona, team)
      if (!truthy(review.taskId)) {
        original.state = 'not-reviewed'
        original.label = `Review not started: ${name}`
      } else if (ieq(review.status, 'completed')) {
        original.state = 'reviewed'
        original.label = `Reviewed by ${name}`
      } else {
        original.state = 'reviewing'
        original.label = `In review: ${name}`
      }
    }
  }
}

function labelTriages(items: BoardItem[], team: Team): void {
  const running = items.filter((item) => truthy(item.triages) && truthy(item.taskId) && !isIn(item.status, ['completed', 'failed']))
  for (const triage of running) {
    const original = findSpecItem(items, triage.triages as string, team)
    if (!original || !ieq(original.state, 'reviewed')) continue
    if (triage.triageRound !== roundNow(original)) continue
    original.label = `Triaging: ${nameOf(triage.persona, team)}`
  }
}

function waitForDependencies(items: BoardItem[], team: Team): void {
  for (const item of items.filter((entry) => ieq(entry.state, 'not-started') && entry.dependsOn.length)) {
    const waiting: string[] = []
    for (const dependency of item.dependsOn) {
      const ref = trim(psStr(dependency))
      const file = ref.replace(/^tasks\//i, '').replace(/\.md$/i, '')
      const specFile = `tasks/${file}.md`
      const match =
        items.find((entry) => !ieq(entry.key, item.key) && (ieq(entry.title, ref) || ieq(entry.specFile, specFile))) ??
        findSpecItem(items, specFile, team, item.key)
      if (!match) waiting.push(`${ref} (no such task)`)
      else if (!ieq(match.column, 'Done')) waiting.push(match.title)
    }
    if (waiting.length) {
      item.waitingFor = waiting
      item.state = 'waiting'
      item.label = `Waiting for: ${waiting.join('; ')}`
    }
  }
}

// ---- The reader ----

const envValue = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const key = Object.keys(env).find((entry) => entry.toUpperCase() === name)
  return key === undefined ? undefined : env[key]
}

/**
 * The `orca` board.ps1 runs: the first one on PATH (on Windows in PATHEXT order). pathOrca runs it too, so with pathOrca
 * (as the parity tests read) both readers ask the same CLI; cliOrca, the worker's runner, asks Orca's bundled CLI first.
 * Null when there is none.
 */
export function orcaOnPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, exists: (path: string) => boolean = existsSync): string | null {
  const windows = platform === 'win32'
  const extensions = windows ? (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : ['']
  for (const dir of (envValue(env, 'PATH') ?? '').split(delimiter)) {
    if (!dir) continue
    for (const extension of extensions) {
      const file = join(dir.replace(/^"(.*)"$/, '$1'), `orca${extension.toLowerCase()}`)
      if (exists(file)) return file
    }
  }
  return null
}

/** cmd.exe reads %, " and line breaks itself; nothing the reader passes has them, and nothing that has them is run. */
const CMD_UNSAFE = /["%\r\n]/
/** An argument cmd.exe takes as one word without quotes. */
const CMD_PLAIN = /^[^\s"&|<>^()%!,;=]+$/

/** One orca call as board.ps1's Invoke-Orca makes it: `--json` added; a non-zero exit or an answer not ok fails. */
export function pathOrca(env: NodeJS.ProcessEnv = childEnv(process.env)): OrcaCall {
  const next = withoutRunAsNode(env)
  const file = orcaOnPath(next)
  return async (args) => {
    if (!file) throw new Error('The orca CLI was not found on PATH.')
    return runOrcaFile(file, next, args)
  }
}

/** Runs one orca CLI file with one call. A file that is not there rejects with an error whose code is ENOENT. */
export type OrcaFileRun = (file: string, env: NodeJS.ProcessEnv, args: string[]) => Promise<unknown>

/**
 * The worker's own board reads: the orca CLIs runOrca tries (orcaCandidates: Orca's bundled CLI first, then `orca`,
 * looked up on PATH as board.ps1 does), the first one found, with pathOrca's call contract. So the board reads through
 * the CLI it acts through and needs no `orca` on PATH.
 */
export function cliOrca(env: NodeJS.ProcessEnv = childEnv(process.env), candidates: string[] = orcaCandidates(), run: OrcaFileRun = runOrcaFile): OrcaCall {
  const next = withoutRunAsNode(env)
  const files = candidates.map((candidate) => (isAbsolute(candidate) ? candidate : orcaOnPath(next))).filter((file): file is string => Boolean(file))
  return async (args) => {
    for (const file of files) {
      try {
        return await run(file, next, args)
      } catch (error) {
        // A candidate that went missing since the lookup: the next one, as runOrca does.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    throw new Error('The orca CLI was not found.')
  }
}

let boardStandIn: OrcaCall | null = null

/** Tests answer the worker's board reads with a stand-in; null goes back to cliOrca. */
export function setBoardOrca(call: OrcaCall | null): void {
  boardStandIn = call
}

const boardOrca = (): OrcaCall => boardStandIn ?? cliOrca()

function withoutRunAsNode(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env }
  delete next.ELECTRON_RUN_AS_NODE
  return next
}

const runOrcaFile: OrcaFileRun = (file, env, args) =>
  new Promise((resolvePromise, reject) => {
    const full = [...args, '--json']
    const script = /\.(cmd|bat)$/i.test(file)
    if (script && full.some((arg) => CMD_UNSAFE.test(arg))) return reject(new Error(`orca ${args.join(' ')}: an argument cmd.exe would change`))
    // A .cmd stand-in (or launcher) only runs through cmd.exe. An argument is quoted only when cmd.exe needs it, as
    // PowerShell passes them: a script that compares %2 with run-list sees the same words from both readers.
    const quoted = (arg: string) => (CMD_PLAIN.test(arg) ? arg : `"${arg}"`)
    const [command, argv] = script ? [envValue(env, 'COMSPEC') || 'cmd.exe', ['/d', '/s', '/c', `"${[`"${file}"`, ...full.map(quoted)].join(' ')}"`]] : [file, full]
    execFile(
      command,
      argv,
      { env, cwd: tmpdir(), timeout: ORCA_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, windowsVerbatimArguments: script, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const what = `orca ${args.join(' ')}`
        if (error) return reject(Object.assign(new Error(`${what} failed: ${String(stderr).trim() || error.message}`), { code: (error as NodeJS.ErrnoException).code }))
        let parsed: { ok?: unknown; result?: unknown }
        try {
          parsed = JSON.parse(String(stdout).replace(/^\uFEFF/, ''))
        } catch {
          return reject(new Error(`${what} did not answer JSON: ${String(stdout).slice(0, 200)}`))
        }
        if (!parsed?.ok) return reject(new Error(`${what} did not answer ok: ${String(stdout).slice(0, 200)}`))
        resolvePromise(parsed.result)
      }
    )
  })

/** The folder as board.ps1 prints it: Resolve-Path writes a drive letter in upper case, path.resolve keeps it as given. */
export function printedFolder(folder: string): string {
  return /^[a-z]:/.test(folder) ? folder[0].toUpperCase() + folder.slice(1) : folder
}

/** The board of a team folder, as board.ps1 -Json builds it. A folder with no team yet is an empty board. */
export async function readBoard(teamFolder: string, orca: OrcaCall = boardOrca(), now: Date = new Date()): Promise<ScriptSnapshot> {
  if (!isTeamFolder(teamFolder)) return emptySnapshot(teamFolder, now)
  const folder = resolve(teamFolder)
  const team = await readTeam(folder)
  const [specs, tasks] = await Promise.all([readSpecs(folder, team), orcaTasks(orca)])
  const known = tasks.map((entry) => ({ entry, spec: trimEnd(lf(psStr(entry.task.spec))), used: false }))
  const items: BoardItem[] = []

  for (const spec of specs) {
    // Orca keeps the spec as it was at start; reviews are only appended, so the file starts with it.
    let hits = known.filter((task) => task.spec && spec.text.startsWith(task.spec))
    // A spec edited after start links by its heading; a review, consult or triage spec only by its start.
    if (!hits.length && spec.heading && !spec.reviews && !spec.consults && !spec.triages) {
      const heading = spec.heading
      hits = known.filter((task) => task.spec.split('\n').includes(heading))
    }
    for (const hit of hits) hit.used = true
    const sorted = sortLikePowerShell(hits, (hit) => utcKey(hit.entry.task.created_at)).map((hit) => hit.entry)
    items.push(itemOf({ latest: sorted.at(-1) ?? null, older: sorted.slice(0, -1), rounds: sorted }, spec, team))
  }

  // Tasks started with an inline spec; a conflict resolver (**Resolves:**) shows in its card's Merge section instead.
  for (const task of known.filter((entry) => !entry.used && !RESOLVES.test(psStr(entry.entry.task.spec)))) {
    items.push(itemOf({ latest: task.entry, older: [], rounds: [task.entry] }, null, team))
  }

  linkReviews(items, team)
  labelTriages(items, team)
  waitForDependencies(items, team)

  const generatedAt = `${utcKeyOf(now)}Z`
  return normalizeSnapshot({ generatedAt, teamFolder: printedFolder(folder), columns: [...COLUMNS], items })
}

// ---- Choosing the reader, the fallback and the comparison ----

/** How often the same difference, error or fallback reason is logged again while it lasts. */
const REPEAT_MS = 10 * 60_000
/** Every this many reads, the log notes how long each reader took. */
const TIMING_EVERY = 10
const KEYS_LOGGED = 8
const VALUE_LIMIT = 120

/** JSON with sorted object keys, so two values compare by content only. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

const shown = (value: unknown) => {
  const text = value === undefined ? 'missing' : canonical(value)
  return text.length > VALUE_LIMIT ? `${text.slice(0, VALUE_LIMIT)}…` : text
}

export type BoardDifference = {
  /** The cards that differ, each with the first field that does ("only in board.ps1", "only in Node", "order"). */
  cards: Array<{ key: string; field: string }>
  /** The first difference with both values, for the log. */
  first: string
}

/**
 * Where the Node reader's snapshot differs from board.ps1's, apart from `generatedAt`; null when they agree. With `again`,
 * a second Node read taken after board.ps1's, a card or board field counts only when board.ps1 differs from both Node
 * reads: one that changed while board.ps1 read matches the second. The fields and values named come from `node`.
 */
export function diffSnapshots(script: ScriptSnapshot, node: ScriptSnapshot, again: ScriptSnapshot = node): BoardDifference | null {
  const cards: BoardDifference['cards'] = []
  let first = ''
  for (const field of ['teamFolder', 'columns'] as const) {
    const value = canonical(script[field])
    if (value !== canonical(node[field]) && value !== canonical(again[field])) {
      cards.push({ key: '(board)', field })
      first ||= `${field}: board.ps1 ${shown(script[field])}, Node ${shown(node[field])}`
    }
  }
  const nodeByKey = new Map(node.items.map((item) => [item.key, item]))
  const againByKey = new Map(again.items.map((item) => [item.key, item]))
  const scriptKeys = new Set(script.items.map((item) => item.key))
  for (const item of script.items) {
    const later = againByKey.get(item.key)
    if (later && canonical(later) === canonical(item)) continue
    const other = nodeByKey.get(item.key)
    if (!other) {
      cards.push({ key: item.key, field: 'only in board.ps1' })
      first ||= `${item.key}: only in board.ps1`
      continue
    }
    const a = item as unknown as Record<string, unknown>
    const b = other as unknown as Record<string, unknown>
    const field = [...new Set([...Object.keys(a), ...Object.keys(b)])].find((name) => canonical(a[name]) !== canonical(b[name]))
    if (field) {
      cards.push({ key: item.key, field })
      first ||= `${item.key} ${field}: board.ps1 ${shown(a[field])}, Node ${shown(b[field])}`
    }
  }
  for (const item of node.items) {
    if (!scriptKeys.has(item.key) && againByKey.has(item.key)) {
      cards.push({ key: item.key, field: 'only in Node' })
      first ||= `${item.key}: only in Node`
    }
  }
  // Over the cards all three reads have: one added or removed between the reads moves no other card.
  const everywhere = (key: string) => scriptKeys.has(key) && nodeByKey.has(key) && againByKey.has(key)
  const order = (snapshot: ScriptSnapshot) => canonical(snapshot.items.map((item) => item.key).filter(everywhere))
  if (!cards.length && order(script) !== order(node) && order(script) !== order(again)) {
    cards.push({ key: '(board)', field: 'order' })
    first = 'the cards come in another order'
  }
  return cards.length ? { cards, first } : null
}

export const BOARD_READER_MODES: BoardReaderMode[] = ['node', 'powershell', 'node-compare']

export function readerMode(setting: unknown): BoardReaderMode {
  return BOARD_READER_MODES.find((mode) => mode === setting) ?? 'node'
}

export type SnapshotRead = (teamFolder: string) => Promise<ScriptSnapshot>

type ReaderOptions = {
  log: (message: string) => void
  node: SnapshotRead
  powershell: SnapshotRead
  /** A read fell back to board.ps1: Settings → Board shows the count and the last reason. */
  onFallback?: (fallbacks: ReaderFallbacks) => void
  clock?: () => number
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Reads the board with the reader the setting names. Node falls back to board.ps1 for a read whose Node read fails, and
 * says so in the log (the same reason once per REPEAT_MS; every fallback counts). With node-compare, board.ps1 also reads
 * the same folder in the background after each Node read, then Node once more, and the log names the cards where board.ps1
 * differs from both Node reads, never changing or delaying what the board shows. About once every ten reads the log notes
 * how long each reader took.
 */
export class BoardReader {
  private reads = 0
  private comparing = false
  private readonly fallbackState: ReaderFallbacks = { count: 0, lastReason: null, lastAt: null }
  /** The last time each difference, error or fallback reason was logged, and how often it came back since. */
  private readonly seen = new Map<string, { at: number; repeats: number }>()
  private readonly clock: () => number

  constructor(private readonly options: ReaderOptions) {
    this.clock = options.clock ?? Date.now
  }

  get fallbacks(): ReaderFallbacks {
    return { ...this.fallbackState }
  }

  async read(teamFolder: string, mode: BoardReaderMode): Promise<ScriptSnapshot> {
    this.reads += 1
    const read = this.reads
    const timed = read % TIMING_EVERY === 1
    if (mode === 'powershell') {
      const started = this.clock()
      const snapshot = await this.options.powershell(teamFolder)
      if (timed) this.options.log(`Board read ${read} (PowerShell): board.ps1 took ${this.since(started)} ms.`)
      return snapshot
    }
    const started = this.clock()
    let snapshot: ScriptSnapshot
    try {
      snapshot = await this.options.node(teamFolder)
    } catch (error) {
      const nodeMs = this.since(started)
      const reason = errorText(error)
      this.fallbackState.count += 1
      this.fallbackState.lastReason = reason
      this.fallbackState.lastAt = this.clock()
      this.report(`fallback:${reason}`, `Board read fell back to PowerShell: ${reason}`)
      this.options.onFallback?.(this.fallbacks)
      const fallbackStarted = this.clock()
      let fallback: ScriptSnapshot
      try {
        fallback = await this.options.powershell(teamFolder)
      } catch (failure) {
        throw new Error(`The Node reader failed (${reason}), and so did PowerShell: ${errorText(failure)}`)
      }
      if (timed) this.options.log(`Board read ${read}: the Node reader failed after ${nodeMs} ms, board.ps1 took ${this.since(fallbackStarted)} ms.`)
      return fallback
    }
    const nodeMs = this.since(started)
    if (mode === 'node-compare') void this.compare(teamFolder, structuredClone(snapshot), nodeMs, timed ? read : null)
    else if (timed) this.options.log(`Board read ${read}: the Node reader took ${nodeMs} ms.`)
    return snapshot
  }

  /**
   * board.ps1 on the folder Node just read, in the background, then Node once more (for the comparison only); logs a
   * difference or an error, rate-limited, and on a timed read both readers' times. Never rejects. One that starts while
   * the last still runs is skipped, so they never pile up.
   */
  compare(teamFolder: string, node: ScriptSnapshot, nodeMs: number, timedRead: number | null): Promise<void> {
    if (this.comparing) {
      if (timedRead !== null) this.options.log(`Board read ${timedRead}: the Node reader took ${nodeMs} ms (board.ps1 was still busy with the last comparison).`)
      return Promise.resolve()
    }
    this.comparing = true
    return this.compareOnce(teamFolder, node, nodeMs, timedRead)
      .catch(() => undefined)
      .finally(() => {
        this.comparing = false
      })
  }

  private async compareOnce(teamFolder: string, node: ScriptSnapshot, nodeMs: number, timedRead: number | null): Promise<void> {
    const started = this.clock()
    const times = (failed: boolean) => {
      if (timedRead !== null) this.options.log(`Board read ${timedRead}: the Node reader took ${nodeMs} ms, board.ps1 ${this.since(started)} ms${failed ? ' and failed' : ''}.`)
    }
    let script: ScriptSnapshot
    try {
      script = await this.options.powershell(teamFolder)
    } catch (error) {
      times(true)
      const message = errorText(error)
      this.report(`error:${message}`, `board.ps1 failed in the comparison (the board shows the Node reader's result): ${message}`)
      return
    }
    times(false)
    // A card that changed while board.ps1 read shows its new state here too, so it is no difference.
    let again: ScriptSnapshot
    try {
      again = await this.options.node(teamFolder)
    } catch (error) {
      const message = errorText(error)
      this.report(`again:${message}`, `The second Node read failed in the comparison (the board shows the first Node read's result): ${message}`)
      return
    }
    const difference = diffSnapshots(script, node, again)
    if (!difference) return
    const listed = difference.cards.slice(0, KEYS_LOGGED).map((card) => `${card.key} (${card.field})`)
    if (difference.cards.length > KEYS_LOGGED) listed.push(`and ${difference.cards.length - KEYS_LOGGED} more`)
    const signature = `diff:${difference.cards.map((card) => `${card.key}|${card.field}`).join(',')}`
    this.report(signature, `The Node board reader differs from board.ps1 on ${difference.cards.length === 1 ? '1 card' : `${difference.cards.length} cards`}: ${listed.join(', ')}. First: ${difference.first}.`)
  }

  private since(started: number): number {
    return Math.round(this.clock() - started)
  }

  /** Logs `line` unless the same difference, error or fallback reason was logged less than REPEAT_MS ago. */
  private report(signature: string, line: string): void {
    const now = this.clock()
    for (const [key, entry] of this.seen) if (now - entry.at >= 2 * REPEAT_MS) this.seen.delete(key)
    const last = this.seen.get(signature)
    if (last && now - last.at < REPEAT_MS) {
      last.repeats += 1
      return
    }
    this.seen.set(signature, { at: now, repeats: 0 })
    this.options.log(last?.repeats ? `${line} (Again on ${last.repeats} more ${last.repeats === 1 ? 'read' : 'reads'} since it was last logged.)` : line)
  }
}

/**
 * One board read for everyone who asks at about the same time. `get(false)` takes a read that runs. `get(true)` needs
 * a read that starts after the call, because the board may have changed since a running read began: it waits for the
 * next read, started once the running one ends, and every forced call arriving meanwhile shares that read.
 */
export class SharedReads<T> {
  private current: Promise<T> | null = null
  private next: Promise<T> | null = null

  constructor(private readonly start: () => Promise<T>) {}

  get(force: boolean): Promise<T> {
    const running = this.current
    // Between a read's end and the start of the read queued behind it nothing runs: join the queued one, which starts
    // after this call too, instead of starting a second read beside it.
    if (!running) return this.next ?? this.begin()
    if (!force) return running
    this.next ??= running
      .catch(() => undefined)
      .then(() => {
        this.next = null
        return this.begin()
      })
    return this.next
  }

  private begin(): Promise<T> {
    const read = this.start().finally(() => {
      if (this.current === read) this.current = null
    })
    this.current = read
    return read
  }
}
