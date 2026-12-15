// The specs in tasks/ and the orca calls that start an agent on one. Every spec is written here (New task,
// tasks from inbox/, review specs); the reader (board-read.ts) only reads them. A spec is "team prompt + agent prompt + --- +
// brief"; one with no assignee yet is tasks/unassigned-<name>.md and starts with the `---` line. Node only.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { CHECKOUT_FILES_IN_LINE, checkoutFiles, checkoutFilesInLine, checkoutPathInLine } from './checkout-files'
import { landingMerge, safeBranch, type GitRunner } from './git-history'
import { launchFlags, type LaunchSettings } from './launch'
import { BOT_PREFIX, type Agent, type BoardItem, type Bot, type CheckoutFile, type FollowUpWhy, type CleanupLeft, type CleanupPart, type CleanupResult, type Priority, type TeamConfig } from './protocol'
import { DEFAULT_BRIEF, templateBody } from './shared/brief'
import { REPORT_FILE_RULE, STOP_PROCESSES_RULE } from './shared/brief-rules'
import { withSentenceStop } from './shared/sentence'
import type { WorkspaceEntry } from './setup'
import { briefSection, CARD_VERDICTS, whyText, isTaskCard, PERSON_AUTHOR, findAgent, linkedSpecFile, slugify, specOwnerOf, type ConsultLink, type LeftOver, type LeftOverSource, type TriageEntry, type RenameMap, type ReviewVerdict } from './shared/model'
import { GUIDE_FILE, INBOX_DIR } from './inbox'
import { BOARD_TERMINAL_TITLE, boardTerminalCreateArgs, ensureBoardTerminal } from './board-terminal'
import type { LauncherPlatform } from './node-launcher'

export const UNASSIGNED = 'unassigned'
const SPEC_KEY = /^spec:([a-z0-9][a-z0-9-]*)$/
const SEPARATOR = /^---\s*$/m

export class TaskError extends Error {
  code = 'invalid_params'
}

const fail = (message: string): never => {
  throw new TaskError(message)
}

export function specPathOf(teamFolder: string, key: string): { name: string; file: string } {
  const match = SPEC_KEY.exec(key)
  if (!match) fail(`Not a spec card: ${key}`)
  const name = (match as RegExpExecArray)[1]
  return { name, file: join(teamFolder, 'tasks', `${name}.md`) }
}

/** Splits a spec at its first `---` line: the prompts above, the brief below (with any review). */
export function splitSpec(text: string): { head: string; body: string } {
  const normalized = text.replace(/\r\n/g, '\n')
  const match = SEPARATOR.exec(normalized)
  if (!match) return { head: '', body: normalized }
  return { head: normalized.slice(0, match.index).trimEnd(), body: normalized.slice(match.index + match[0].length).replace(/^\n+/, '') }
}

export function joinSpec(head: string, body: string): string {
  return `${head ? `${head}\n\n` : ''}---\n\n${body.trimStart()}`
}

async function readPromptFile(file: string): Promise<string> {
  return existsSync(file) ? (await readFile(file, 'utf8')).replace(/\r\n/g, '\n').trim() : ''
}

/** Team prompt + agent prompt for an agent: what goes above the `---` line of its specs. */
export async function promptHead(teamFolder: string, agent: Agent): Promise<string> {
  const own = await readPromptFile(join(teamFolder, 'agents', `${agent.id}.md`))
  if (!own) fail(`${agent.name} has no prompt yet (agents/${agent.id}.md). Add one in Settings → Agents.`)
  const team = agent.team ? await readPromptFile(join(teamFolder, 'teams', `${agent.team}.md`)) : ''
  return team ? `${team}\n\n${own}` : own
}

/** templates/task-brief.md, or the board's own brief without one, less its title, priority and instruction-comment lines. */
export async function briefTemplate(teamFolder: string): Promise<string> {
  return templateBody((await readPromptFile(join(teamFolder, 'templates', 'task-brief.md'))) || DEFAULT_BRIEF)
}

function uniqueName(teamFolder: string, prefix: string, slug: string): string {
  let name = `${prefix}-${slug}`
  for (let n = 2; existsSync(join(teamFolder, 'tasks', `${name}.md`)); n += 1) name = `${prefix}-${slug}-${n}`
  return name
}

export async function createSpec(
  teamFolder: string,
  config: TeamConfig,
  input: { title: string; priority: Exclude<Priority, '-'>; agentId: string | null; brief: string }
): Promise<{ key: string; specFile: string }> {
  const title = input.title.trim().replace(/\s+/g, ' ')
  if (!title) fail('Title is required.')
  const slug = slugify(title)
  if (!slug) fail('The title needs at least one letter or digit.')
  const botName = input.agentId && isBotId(input.agentId) ? botNameOf(input.agentId) : null
  const agent = input.agentId && !botName ? findAgent(input.agentId, config.agents, config.renamed) : null
  if (input.agentId && !botName && !agent) fail(`There is no agent "${input.agentId}".`)
  const head = agent ? await promptHead(teamFolder, agent) : ''
  const prefix = agent ? agent.id : botName ? botSpecPrefix(botName) : UNASSIGNED
  const name = uniqueName(teamFolder, prefix, slug)
  // A bot's exact address goes in the Assignee line (the file-name prefix is only a slug of it).
  const brief = botName ? withAssigneeLine(input.brief.replace(/\r\n/g, '\n').trim(), `${BOT_PREFIX}${botName}`) : input.brief.replace(/\r\n/g, '\n').trim()
  const body = `# Task: ${title}\n\n**Priority:** ${input.priority}\n\n${brief}\n`
  // A team set up on the board has no tasks/ until its first task.
  await mkdir(join(teamFolder, 'tasks'), { recursive: true })
  await writeSpecWhole(join(teamFolder, 'tasks', `${name}.md`), joinSpec(head, body))
  return { key: `spec:${name}`, specFile: `tasks/${name}.md` }
}

/** Puts the new agent's prompts above the brief and renames the file to its new prefix. */
export async function assignSpec(teamFolder: string, config: TeamConfig, key: string, agentId: string | null): Promise<{ key: string }> {
  const { name, file } = specPathOf(teamFolder, key)
  if (!existsSync(file)) fail(`Spec not found: tasks/${name}.md`)
  const botName = agentId && isBotId(agentId) ? botNameOf(agentId) : null
  const agent = agentId && !botName ? findAgent(agentId, config.agents, config.renamed) : null
  if (agentId && !botName && !agent) fail(`There is no agent "${agentId}".`)
  // A failed agent rename can leave the spec under an old ID. The owner is read as the board reads it.
  const owner = specOwnerOf(name, [...config.agents.map((entry) => entry.id), UNASSIGNED], config.renamed)
  const rest = owner ? name.slice(owner.prefix.length + 1) : name
  const prefix = owner?.prefix ?? null
  const { body } = splitSpec(await readFile(file, 'utf8'))
  const head = agent ? await promptHead(teamFolder, agent) : ''
  // A bot's exact address goes in the Assignee line; an agent's assign leaves no such line (the file name is the assignee).
  const brief = botName ? withAssigneeLine(body, `${BOT_PREFIX}${botName}`) : body
  const nextPrefix = agent ? agent.id : botName ? botSpecPrefix(botName) : UNASSIGNED
  const nextName = nextPrefix === prefix || (!agent && !botName && prefix === UNASSIGNED) ? name : uniqueName(teamFolder, nextPrefix, rest)
  const nextFile = join(teamFolder, 'tasks', `${nextName}.md`)
  await writeSpecWhole(file, joinSpec(head, brief))
  if (nextFile !== file) await rename(file, nextFile)
  return { key: `spec:${nextName}` }
}

/** Rewrites (or adds) the `**Priority:**` line under the task title. */
export async function setPriority(teamFolder: string, key: string, priority: Exclude<Priority, '-'>): Promise<void> {
  const { file } = specPathOf(teamFolder, key)
  const { head, body } = splitSpec(await readFile(file, 'utf8'))
  const next = /^\*\*Priority:\*\*.*$/m.test(body)
    ? body.replace(/^\*\*Priority:\*\*.*$/m, `**Priority:** ${priority}`)
    : body.replace(/^(# Task:.*)$/m, `$1\n\n**Priority:** ${priority}`)
  await writeSpecWhole(file, joinSpec(head, next))
}


/**
 * Appends a verdict under `## Review` (adding the heading when missing), in the README's format:
 * `<Verdict> — YYYY-MM-DD HH:MM UTC (user via Orchestra Board). note`; `by` replaces "user via Orchestra Board". A
 * note over several lines keeps its line breaks: the lines after the first are indented two spaces, which marks
 * them as the note's continuation.
 */
export async function appendReview(teamFolder: string, key: string, verdict: string, note: string, now = new Date(), by = PERSON_AUTHOR): Promise<string> {
  const { file } = specPathOf(teamFolder, key)
  const { text, line } = withReviewLine(await readFile(file, 'utf8'), verdict, note, now, by)
  await writeSpecWhole(file, text)
  return line
}

/**
 * The spec's text with a Changes requested line and its Rework line appended under `## Review`, and both lines: the
 * text is what two appendReview calls of the same entries leave, so a send-back writes the pair once and no read
 * sees one entry without the other.
 */
export function withReviewPair(spec: string, note: string, rework: string, now = new Date(), by = PERSON_AUTHOR): { text: string; lines: string[] } {
  const asked = withReviewLine(spec, 'Changes requested', note, now, by)
  const reworked = withReviewLine(asked.text, 'Rework', rework, now, by)
  return { text: reworked.text, lines: [asked.line, reworked.line] }
}

/** Appends the Changes requested and Rework lines (see withReviewPair) in one write, in place of two appendReview calls. */
export async function appendReviewPair(teamFolder: string, key: string, note: string, rework: string, now = new Date(), by = PERSON_AUTHOR): Promise<string[]> {
  const { file } = specPathOf(teamFolder, key)
  const { text, lines } = withReviewPair(await readFile(file, 'utf8'), note, rework, now, by)
  await writeSpecWhole(file, text)
  return lines
}

/** The spec's text with a line appended under `## Review`, as appendReview writes it, and that line. */
export function withReviewLine(spec: string, verdict: string, note: string, now = new Date(), by = PERSON_AUTHOR): { text: string; line: string } {
  const text = spec.replace(/\r\n/g, '\n').trimEnd()
  const [first = '', ...more] = note
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((part) => part.replace(/\s+$/, ''))
    .filter((part) => part.trim())
  const stamp = `${now.toISOString().slice(0, 16).replace('T', ' ')} UTC`
  const line = `${verdict} — ${stamp} (${by}).${first ? ` ${first.trim().replace(/\s+/g, ' ')}` : ''}${more.map((part) => `\n  ${part}`).join('')}`
  return { text: /^## Review\s*$/m.test(text) ? `${text}\n${line}\n` : `${text}\n\n## Review\n${line}\n`, line }
}

/**
 * The spec's text with its `**Depends on:**` entries set to `entries`: the first line is rewritten where it is and
 * any other goes (the reader adds several lines up); with no line, one goes under the Priority line; with no entry,
 * every line goes. Only the brief changes: the prompts above its `---` and the `## Review` lines stay as they are.
 */
export function withDependsOn(spec: string, entries: string[]): string {
  const text = spec.replace(/\r\n/g, '\n')
  const separator = SEPARATOR.exec(text)
  const from = separator ? separator.index + separator[0].length : 0
  const review = /^## Review\s*$/m.exec(text.slice(from))
  const to = review ? from + review.index : text.length
  const line = `**Depends on:** ${entries.join('; ')}`
  let written = false
  let brief = text.slice(from, to).replace(/^\*\*Depends on:\*\*.*(?:\n|$)/gim, (found) => {
    if (written || !entries.length) return ''
    written = true
    return found.endsWith('\n') ? `${line}\n` : line
  })
  if (!written && entries.length) {
    // Under the Priority line, else under the title, else at the top of the brief: the line is never left out.
    if (PRIORITY_LINE.test(brief)) brief = brief.replace(PRIORITY_LINE, (found) => `${found}\n${line}`)
    else if (/^# Task:.*$/m.test(brief)) brief = brief.replace(/^(# Task:.*)$/m, (found) => `${found}\n\n${line}`)
    else brief = brief.replace(/^\n*/, (found) => `${found}${line}\n\n`)
  }
  return `${text.slice(0, from)}${brief}${text.slice(to)}`
}

/** The brief text with its `**Assignee:**` line set to `value` (or removed with null), under the Priority line. */
export function withAssigneeLine(body: string, value: string | null): string {
  const text = body.replace(/\r\n/g, '\n')
  const existing = /^\*\*Assignee:\*\*.*$/im
  if (value === null) return existing.test(text) ? text.replace(/^\*\*Assignee:\*\*.*\n?/gim, '') : text
  const line = `**Assignee:** ${value}`
  if (existing.test(text)) return text.replace(existing, () => line)
  if (PRIORITY_LINE.test(text)) return text.replace(PRIORITY_LINE, (found) => `${found}\n${line}`)
  if (/^# Task:.*$/m.test(text)) return text.replace(/^(# Task:.*)$/m, (found) => `${found}\n\n${line}`)
  return `${line}\n\n${text}`
}

/** One spec a removal with a replacement changes: `change` gives its new text from the current one; `done` says what it did. */
export type SpecEdit = { key: string; title: string; change: (text: string) => string; done: string }

/**
 * Writes every edit, or none: each spec is read and changed first, then written; when a write fails, the specs
 * already written get their text back, and the error says which spec failed (and any spec it could not give back).
 */
export async function rewriteSpecs(teamFolder: string, edits: SpecEdit[]): Promise<string[]> {
  const planned: Array<{ edit: SpecEdit; file: string; before: string; after: string }> = []
  for (const edit of edits) {
    const { file } = specPathOf(teamFolder, edit.key)
    let before: string
    try {
      before = await readFile(file, 'utf8')
    } catch (error) {
      throw new Error(`the spec of "${edit.title}" could not be read (${errorText(error)})`)
    }
    planned.push({ edit, file, before, after: edit.change(before) })
  }
  const written: typeof planned = []
  for (const entry of planned) {
    try {
      await writeSpecWhole(entry.file, entry.after)
      written.push(entry)
    } catch (error) {
      const stuck: string[] = []
      for (const back of written) await writeSpecWhole(back.file, back.before).catch(() => stuck.push(back.edit.title))
      const left = stuck.length ? ` The spec of ${stuck.map((title) => `"${title}"`).join(', ')} keeps the change: it could not be written back.` : ''
      throw new Error(`the spec of "${entry.edit.title}" could not be written (${errorText(error)}), so no link moved.${left}`)
    }
  }
  return planned.map((entry) => entry.edit.done)
}

/**
 * The orca CLI, not the app. The worker runs inside Orca with ELECTRON_RUN_AS_NODE set, and on Windows
 * a bare `orca` also matches Orca.exe in the working directory, which would then run as plain Node.
 * So call resources/bin/orca(.exe) next to the app first, from a neutral directory, without that flag.
 */
export function orcaCandidates(execPath = process.execPath, platform: NodeJS.Platform = process.platform): string[] {
  const bundled = join(dirname(execPath), 'resources', 'bin', platform === 'win32' ? 'orca.exe' : 'orca')
  return existsSync(bundled) ? [bundled, 'orca'] : ['orca']
}

export type OrcaRunner = (args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<unknown>
let standIn: OrcaRunner | null = null

/** Tests answer the orca CLI's calls with a stand-in; null goes back to the real CLI. */
export function setOrcaRunner(runner: OrcaRunner | null): void {
  standIn = runner
}

/** A refused or failed orca CLI call: `data` is the error's data from `--json`; `timedOut` when the board stopped waiting. */
export class OrcaError extends Error {
  data: unknown
  timedOut: boolean
  /** Orca's error code (terminal_handle_stale, stop_unknown, ...), when it gave one. */
  code: string | undefined
  constructor(message: string, details: { data?: unknown; timedOut?: boolean; code?: string } = {}) {
    super(message)
    this.data = details.data
    this.timedOut = details.timedOut ?? false
    this.code = details.code
  }
}

export function runOrca(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<unknown> {
  if (standIn) return standIn(args, env, timeoutMs)
  const childEnv = { ...env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  return new Promise((resolve, reject) => {
    const tryNext = (candidates: string[]) => {
      const [bin, ...rest] = candidates
      if (!bin) return reject(new Error('The orca CLI was not found.'))
      // The same limit as the board's own read (board-read.ts): a Run's full task list grows with every task.
      execFile(bin, [...args, '--json'], { env: childEnv, cwd: tmpdir(), timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') return tryNext(rest)
        let parsed: { ok?: boolean; result?: unknown; error?: { code?: unknown; message?: string; data?: unknown } } | null = null
        try {
          parsed = JSON.parse(String(stdout))
        } catch {
          // fall through to the error below
        }
        if (parsed?.ok) return resolve(parsed.result)
        const message = parsed?.error?.message || String(stderr).trim() || (error as Error | null)?.message || 'orca failed'
        // Orca's error code (terminal_handle_stale, ...) goes with the message, for callers that tell errors apart.
        const code = typeof parsed?.error?.code === 'string' ? parsed.error.code : undefined
        reject(new OrcaError(message, { data: parsed?.error?.data, timedOut: Boolean((error as { killed?: boolean } | null)?.killed), code }))
      })
    }
    tryNext(orcaCandidates())
  })
}

export type StartedWorker = { runId: string; taskId: string; dispatchId: string }

/** How long worker-start may wait for the agent: under the editor's 110 s request timeout, with room for Jev. */
const START_TIMEOUT_MS = 80_000

/**
 * The board's own Orca terminal and the Run bound to it. Orca needs a coordinator terminal for every
 * Run, and the plugin process has none: without `--from`, Orca attributes the call to some live terminal
 * (in a test, the session that made the request) and binds or joins that terminal's Run, which could be
 * another coordinator's. So the board opens a terminal of its own, binds its Run to it, and passes both on every start.
 */
export type BoardHome = { terminal: string; runId: string }

const homeFile = (teamFolder: string) => join(teamFolder, 'state', 'orchestra-board.json')

export async function readBoardHome(teamFolder: string): Promise<Partial<BoardHome>> {
  try {
    const parsed = JSON.parse(await readFile(homeFile(teamFolder), 'utf8')) as Partial<BoardHome>
    return { terminal: typeof parsed.terminal === 'string' ? parsed.terminal : undefined, runId: typeof parsed.runId === 'string' ? parsed.runId : undefined }
  } catch {
    return {}
  }
}

/** Writes the board's home whole, as the run records are: a write cut off leaves the earlier file, never half of a new one. */
function writeBoardHome(teamFolder: string, home: BoardHome): Promise<void> {
  return writeWhole(homeFile(teamFolder), `${JSON.stringify({ ...home, updatedAt: new Date().toISOString() }, null, 2)}\n`)
}

/** A row of `orca terminal list`; `lastOutputAt` is in milliseconds; `agentIdentity` names the agent running in it, if any. */
export type TerminalRow = { handle?: string; connected?: boolean; orphaned?: boolean; title?: string; worktreePath?: string; lastOutputAt?: number; agentIdentity?: string }
type RunRow = { id?: string; coordinator_handle?: string | null }

const isLive = (row: TerminalRow) => Boolean(row.connected) && !row.orphaned

/**
 * The board's terminals in the team's checkout: tabs titled "Orchestra Board" there, live or not. An agent session
 * sets its own tab title, so a row with an agent in it is never the board's, whatever its title.
 */
export function boardTerminals(rows: TerminalRow[], repoRoot: string): TerminalRow[] {
  return rows.filter(
    (row) => row.handle && !row.agentIdentity && row.title === BOARD_TERMINAL_TITLE && row.worktreePath && samePath(row.worktreePath, repoRoot)
  )
}

/** Pages of `run-list` read at most; past that the list counts as incomplete. */
const RUN_LIST_MAX_PAGES = 50

/** An orca CLI call, without the env: what the steps that are tested without Orca take. */
export type OrcaCall = (args: string[], timeoutMs?: number) => Promise<unknown>

/** Every Run Orca lists, page by page. `complete` is false when a page failed to end the list within the cap. */
async function readAllRuns(orca: OrcaCall): Promise<{ runs: RunRow[]; complete: boolean }> {
  const runs: RunRow[] = []
  let cursor: string | null | undefined
  for (let page = 0; page < RUN_LIST_MAX_PAGES; page++) {
    const args = ['orchestration', 'run-list', '--full', ...(cursor ? ['--cursor', cursor] : [])]
    const result = (await orca(args)) as { runs?: RunRow[]; nextCursor?: string | null }
    runs.push(...(result.runs ?? []))
    cursor = result.nextCursor
    if (!cursor) return { runs, complete: true }
  }
  return { runs, complete: false }
}

/** The terminals that coordinate a Run other than the board's: the board neither adopts nor closes them. */
function otherCoordinators(runs: RunRow[], boardRunId: string | undefined): Set<string> {
  return new Set(runs.filter((run) => run.id !== boardRunId && run.coordinator_handle).map((run) => run.coordinator_handle as string))
}

/**
 * The terminal the board keeps: the saved one while Orca lists it, else a live board terminal left in the checkout
 * that coordinates no other Run (one that already coordinates the board's Run first, then the newest by its last
 * output). Undefined when there is none.
 */
export function pickBoardTerminal(rows: TerminalRow[], repoRoot: string, saved: Partial<BoardHome>, runs: RunRow[]): string | undefined {
  if (saved.terminal && rows.some((row) => row.handle === saved.terminal && isLive(row))) return saved.terminal
  const busy = otherCoordinators(runs, saved.runId)
  const boardCoordinator = runs.find((run) => saved.runId && run.id === saved.runId)?.coordinator_handle
  const ranked = boardTerminals(rows, repoRoot)
    .filter((row) => isLive(row) && !busy.has(row.handle as string))
    .sort((a, b) => Number(b.handle === boardCoordinator) - Number(a.handle === boardCoordinator) || (b.lastOutputAt ?? 0) - (a.lastOutputAt ?? 0))
  return ranked[0]?.handle
}

/**
 * The board terminals to close once `keep` is the board's: every other one in the checkout, apart from any that
 * coordinates a Run. `runs` is read before the board's Run moved to `keep`, so that Run counts as `keep`'s.
 */
export function extraBoardTerminals(rows: TerminalRow[], repoRoot: string, keep: string, runs: RunRow[], boardRunId: string): string[] {
  const busy = otherCoordinators(runs, boardRunId)
  return boardTerminals(rows, repoRoot)
    .map((row) => row.handle as string)
    .filter((handle) => handle !== keep && !busy.has(handle))
}

/**
 * The board's terminal and Run. The saved terminal is reused while Orca lists it. Orca issues new handles when it
 * restarts or reconnects while the tab stays open, so a board terminal left in the checkout is adopted before a new
 * one is opened, and the board's Run is moved to it with `run-use --from`; that Run belongs to the board, so this
 * never takes a Run from anyone else. Other board terminals that coordinate no Run are closed, leaving one; they
 * are closed only when every page of `run-list` was read.
 */
export async function ensureBoardHome(
  env: NodeJS.ProcessEnv,
  input: { teamFolder: string; repoRoot: string; executable?: string; platform?: LauncherPlatform }
): Promise<BoardHome> {
  const saved = await readBoardHome(input.teamFolder)
  const terminals = ((await runOrca(['terminal', 'list'], env)) as { terminals?: TerminalRow[] }).terminals ?? []
  const { runs, complete } = await readAllRuns((args) => runOrca(args, env))
  const run = saved.runId ? runs.find((row) => row.id === saved.runId) : undefined
  let terminal = pickBoardTerminal(terminals, input.repoRoot, saved, runs)
  if (!terminal) {
    // board-terminal.mjs on Orca's own Node, through its launcher: it reads what is typed into the tab and runs none of it.
    const command = await ensureBoardTerminal(input.teamFolder, input.executable, input.platform)
    const created = (await runOrca(boardTerminalCreateArgs(input.repoRoot, command, input.platform), env)) as { terminal?: { handle?: string } }
    terminal = created.terminal?.handle
    if (!terminal) throw new Error('Orca did not open a terminal for the board.')
  }
  let runId: string
  if (run) {
    if (run.coordinator_handle !== terminal) await runOrca(['orchestration', 'run-use', '--id', run.id as string, '--from', terminal], env)
    runId = run.id as string
  } else {
    const created = (await runOrca(['orchestration', 'run-create', '--objective', 'Orchestra Board', '--from', terminal], env)) as { runId?: string }
    if (!created.runId) throw new Error('Orca did not create a Run for the board.')
    runId = created.runId
  }
  const home = { terminal, runId }
  if (home.terminal !== saved.terminal || home.runId !== saved.runId) await writeBoardHome(input.teamFolder, home)
  // Without every Run, the board cannot know that a terminal coordinates none, so it closes nothing this time.
  for (const extra of complete ? extraBoardTerminals(terminals, input.repoRoot, terminal, runs, runId) : []) {
    // A tab that will not close is left open: the start goes on with the board's own terminal.
    await runOrca(['terminal', 'close', '--terminal', extra, '--tab'], env).catch(() => undefined)
  }
  return home
}

/** The worker-start arguments for an agent on a spec, on the board's Run, as the board's terminal. */
/** A worker-start `--worktree` selector: the team's checkout (no branch, or `current`), or the worktree of a branch. */
export function worktreeSelector(branch: string | null, repoRoot: string): string {
  if (!branch || branch === 'current' || branch === 'new') return `path:${repoRoot.replace(/\\/g, '/')}`
  return `branch:${branch}`
}

/** Where the branches the board makes for tasks live; only those are ever removed (cleanUpTaskResult). */
const TASK_BRANCH_PREFIX = 'orchestra/'

/** The branch a task gets of its own: orchestra/<spec name>. */
export function taskBranchName(specName: string): string {
  return `${TASK_BRANCH_PREFIX}${specName}`.slice(0, 100)
}

/** The `**Branch:**` line of a spec's brief (below its `---`): `new`, `current`, or a branch; null without one. */
export async function readSpecBranch(teamFolder: string, key: string): Promise<string | null> {
  const { body } = splitSpec(await readFile(specPathOf(teamFolder, key).file, 'utf8'))
  return /^\*\*Branch:\*\*\s*(.+?)\s*$/im.exec(body)?.[1] ?? null
}

export type SpecLineName = 'Branch' | 'Depends on' | 'Worktree' | 'Assignee' | 'Reviewer'
const BRANCH_LINE = /^\*\*Branch:\*\*.*$/im
const PRIORITY_LINE = /^\*\*Priority:\*\*.*$/m

/**
 * Writes a `**Name:** value` line in a spec's brief (replacing one), under the Priority line; the Worktree line goes
 * under the Branch line. The replacements are functions, so a `$` in a title or a path is written as it is.
 */
export async function setSpecLine(teamFolder: string, key: string, name: SpecLineName, value: string): Promise<void> {
  const { file } = specPathOf(teamFolder, key)
  const { head, body } = splitSpec(await readFile(file, 'utf8'))
  const line = `**${name}:** ${value}`
  const existing = new RegExp(`^\\*\\*${name}:\\*\\*.*$`, 'im')
  const anchor = name === 'Worktree' && BRANCH_LINE.test(body) ? BRANCH_LINE : PRIORITY_LINE.test(body) ? PRIORITY_LINE : null
  const next = existing.test(body)
    ? body.replace(existing, () => line)
    : anchor
      ? body.replace(anchor, (found) => `${found}\n${line}`)
      : body.replace(/^(# Task:.*)$/m, (found) => `${found}\n\n${line}`)
  await writeSpecWhole(file, joinSpec(head, next))
}

/** Removes the `**Name:**` lines from a spec's brief (the reader adds up several Depends on lines), when it has any. */
export async function removeSpecLine(teamFolder: string, key: string, name: SpecLineName): Promise<void> {
  const { file } = specPathOf(teamFolder, key)
  const { head, body } = splitSpec(await readFile(file, 'utf8'))
  const existing = new RegExp(`^\\*\\*${name}:\\*\\*.*\\n?`, 'gim')
  const next = body.replace(existing, '')
  if (next !== body) await writeSpecWhole(file, joinSpec(head, next))
}

/**
 * The `**Worktree:**` line of a task that runs in its own worktree. Briefs that named the team's checkout by its
 * path once led a worker to edit files there as well as in its worktree.
 */
export function worktreeLine(repoRoot: string): string {
  return `work only in the current folder, this task's worktree. Do not edit the team's checkout (${repoRoot}).`
}

/** Writes the `**Branch:**` line. Done before a start, so Orca's copy of the spec has it. */
export function setSpecBranch(teamFolder: string, key: string, branch: string): Promise<void> {
  return setSpecLine(teamFolder, key, 'Branch', branch)
}

/** The branches of the team's repository that have an Orca worktree, and the one its checkout is on. */
export async function repoBranches(env: NodeJS.ProcessEnv, repoRoot: string): Promise<{ current: string | null; branches: string[] }> {
  const list = (await runOrca(['worktree', 'list'], env)) as { worktrees?: WorktreeRow[] }
  const rows = Array.isArray(list?.worktrees) ? list.worktrees : []
  const bare = (ref: string | null | undefined) => ref?.replace(/^refs\/heads\//, '') ?? ''
  const home = rows.find((row) => row.path && samePath(row.path, repoRoot))
  if (!home?.repoId) return { current: null, branches: [] }
  const branches = [...new Set(rows.filter((row) => row.repoId === home.repoId).map((row) => bare(row.branch)).filter(Boolean))].sort()
  return { current: bare(home.branch) || null, branches }
}

/**
 * A row of `orca worktree list`; `baseRef` is the branch a worktree was made from (`--base-branch`). `removalError`:
 * why Orca's last removal of it failed (its folder is open in another program), while Orca still lists it.
 */
export type WorktreeRow = { id?: string; repoId?: string; path?: string; branch?: string | null; baseRef?: string | null; removalError?: string | null }
const samePath = (a: string, b: string) => {
  const norm = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/**
 * Makes a task's own worktree with `orca worktree create`: branch orchestra/<spec name>, made from the branch the
 * team's checkout is on and filed as its child in Orca. Returns the branch. An existing worktree of that branch
 * (a start that failed after creating it) is used as it is. Git starts the new branch at that branch's last commit,
 * so a checkout with uncommitted changes refuses the start (refuseUncommitted) and nothing is created.
 */
export async function createTaskWorktree(env: NodeJS.ProcessEnv, input: { repoRoot: string; teamFolder: string; specName: string }): Promise<string> {
  const list = (await runOrca(['worktree', 'list'], env)) as { worktrees?: WorktreeRow[] }
  const plan = worktreePlan(Array.isArray(list?.worktrees) ? list.worktrees : [], input.repoRoot, input.specName)
  if (plan.args) {
    await refuseUncommitted(input.repoRoot, input.teamFolder)
    await runOrca(plan.args, env, 120_000)
  }
  return plan.branch
}

/** The board's own files in the checkout, which it keeps changing itself: the team folder and the skill it writes. */
export function boardPathspecs(repoRoot: string, teamFolder: string): string[] {
  const team = relative(repoRoot, teamFolder).replace(/\\/g, '/')
  const inside = team !== '' && !team.startsWith('..') && !isAbsolute(team)
  return [...(inside ? [`:(exclude,literal)${team}`] : []), ':(exclude,literal).claude/skills/orchestra-board']
}

/** One file `git status` reports: its path (a rename's or copy's new one), and how it differs. */
export type UncommittedEntry = { path: string; kind: CheckoutFile['kind'] }

/** The XY codes of a conflict: both changed, one side added or deleted, or both deleted. */
const CONFLICT_CODES: Record<string, true> = { DD: true, AU: true, UD: true, UA: true, DU: true, AA: true, UU: true }

/**
 * How a `git status --porcelain` entry differs: a conflict first, then an untracked file, a rename or copy (its new
 * path), a deletion, a staged new file, and anything else a modification.
 */
function entryKind(status: string): CheckoutFile['kind'] {
  if (CONFLICT_CODES[status]) return 'conflicted'
  if (status === '??') return 'untracked'
  if (/[RC]/.test(status)) return 'renamed'
  if (status.includes('D')) return 'deleted'
  if (status.includes('A')) return 'added'
  return 'modified'
}

/**
 * The entries of `git status --porcelain -z` output with their two-letter status: one entry per file, and a rename or
 * copy's source path, which follows its entry, left out.
 */
function statusEntries(output: string): Array<{ path: string; status: string }> {
  const entries = output.split('\0')
  const found: Array<{ path: string; status: string }> = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry.length < 4) continue
    const status = entry.slice(0, 2)
    found.push({ path: entry.slice(3), status })
    if (/[RC]/.test(status)) index += 1
  }
  return found
}

/**
 * The files in `git status --porcelain -z` output, each with its kind: one entry per file, and a rename or copy's
 * source path, which follows its entry, left out.
 */
export function porcelainEntries(output: string): UncommittedEntry[] {
  return withKinds(statusEntries(output))
}

/** `entries` each with its kind, as git status reports it. */
function withKinds(entries: Array<{ path: string; status: string }>): UncommittedEntry[] {
  return entries.map(({ path, status }) => ({ path, kind: entryKind(status) }))
}

/** `git status --porcelain -z` for the team's checkout, the board's own files left out; rejects with git's reason. */
function checkoutStatus(repoRoot: string, teamFolder: string, timeoutMs: number): Promise<string> {
  const args = ['--no-optional-locks', '-C', repoRoot, 'status', '--porcelain', '-z', '--untracked-files=all', '--', '.', ...boardPathspecs(repoRoot, teamFolder)]
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: tmpdir(), timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const why = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'git was not found' : String(stderr).trim() || error.message
        return reject(new Error(why))
      }
      resolve(String(stdout))
    })
  })
}

/**
 * The team's checkout's files with uncommitted changes (untracked files one by one), apart from the board's own.
 * Git runs from a neutral folder, since Windows looks for a program in the current folder before PATH, and without
 * optional locks, so the check never holds index.lock while the person commits in the checkout.
 */
export function uncommittedFiles(repoRoot: string, teamFolder: string, timeoutMs = 30_000): Promise<string[]> {
  return startCheckoutEntries(repoRoot, teamFolder, timeoutMs).then((entries) => entries.map((entry) => entry.path))
}

function startCheckoutEntries(repoRoot: string, teamFolder: string, timeoutMs = 30_000): Promise<UncommittedEntry[]> {
  return checkoutStatus(repoRoot, teamFolder, timeoutMs).then(porcelainEntries, (error: Error) => {
    throw new Error(`The board could not check the team's checkout (${repoRoot}) with git, so it made no branch for this task: ${error.message}`)
  })
}

/**
 * The team's checkout's files with uncommitted changes, each with its kind, as Approve & merge names them. Reads as
 * uncommittedFiles does, and fails with its own words: this is the merge's check, not a start's.
 */
export function uncommittedEntries(repoRoot: string, teamFolder: string, timeoutMs = 30_000): Promise<UncommittedEntry[]> {
  return checkoutStatus(repoRoot, teamFolder, timeoutMs).then(porcelainEntries, (error: Error) => {
    throw new Error(`The board could not read the team's checkout (${repoRoot}) with git: ${error.message}`)
  })
}

/** A start refused while the team's checkout holds uncommitted work; an automatic start is tried again once it is clean. */
export class UncommittedError extends TaskError {
  readonly uncommitted = true
}

/** Refuses a start in a new worktree while the team's checkout holds work that the new branch would not have. */
export async function refuseUncommitted(repoRoot: string, teamFolder: string): Promise<void> {
  const entries = await startCheckoutEntries(repoRoot, teamFolder)
  const count = entries.length
  if (!count) return
  const files = await checkoutFiles(repoRoot, entries, CHECKOUT_FILES_IN_LINE)
  const named = checkoutFilesInLine(files, count - files.length)
  throw new UncommittedError(
    `The team's checkout (${checkoutPathInLine(repoRoot)}) has uncommitted changes in ${count} ${count === 1 ? 'file' : 'files'} (${named}), ` +
      'and a new branch for this task would start without them, so nothing was created. ' +
      'Commit them, or run the task in the current checkout (Settings → Board → Where tasks run, or a **Branch:** current line in the spec), then start it again.'
  )
}

/** What createTaskWorktree runs, from `orca worktree list`: nothing when the branch has a worktree already. */
export function worktreePlan(rows: WorktreeRow[], repoRoot: string, specName: string): { branch: string; args: string[] | null } {
  const branch = taskBranchName(specName)
  const bare = (ref: string | null | undefined) => ref?.replace(/^refs\/heads\//, '') ?? ''
  if (rows.some((row) => bare(row.branch) === branch)) return { branch, args: null }
  const home = rows.find((row) => row.path && samePath(row.path, repoRoot))
  if (!home?.repoId || !home.id) {
    return fail(`No Orca worktree holds ${repoRoot}, so the board cannot make a branch for this task. Add the repository to Orca, or set Settings → Board → Where tasks run to the current checkout.`)
  }
  const args = ['worktree', 'create', '--name', specName, '--repo', `id:${home.repoId}`, '--branch', branch, '--parent-worktree', `id:${home.id}`, '--setup', 'inherit']
  if (bare(home.branch)) args.push('--base-branch', bare(home.branch))
  return { branch, args }
}

/**
 * worker-start for a spec. With `terminal`, the task starts in that agent terminal, an earlier worker's session that
 * is still open, which keeps its context; Orca takes no agent, model or effort with it, and `worktree` must be that
 * terminal's. Without it, a new agent starts.
 */
export function workerStartArgs(input: { agent: Agent; specPath: string; title: string; worktree: string; home: BoardHome; terminal?: string }): string[] {
  return [
    'orchestration',
    'worker-start',
    ...(input.terminal ? ['--terminal', input.terminal] : launchFlags(input.agent)),
    '--worktree',
    input.worktree,
    // Orca closes a finished worker's terminal on its own; the board keeps it until the card is Done (cleanUpTaskResult).
    '--keep-open',
    '--task-title',
    `${input.agent.name}: ${input.title}`.slice(0, 120),
    '--spec-file',
    input.specPath,
    '--run',
    input.home.runId,
    '--from',
    input.home.terminal,
    '--timeout-ms',
    String(START_TIMEOUT_MS)
  ]
}

/** How long Start session waits for `orca agent launch`: under the editor's 110 s request timeout. */
export const SESSION_LAUNCH_TIMEOUT_MS = 60_000

/**
 * The selector of the workspace a session starts in. A folder workspace goes by its id: older Orca runtimes read a
 * `path:` selector as a git worktree only. The host lists a folder's id with or without its `folder:` prefix.
 */
export function sessionWorkspaceSelector(owner: Pick<WorkspaceEntry, 'kind' | 'id' | 'path'>): string {
  if (owner.kind === 'folder') return owner.id.startsWith('folder:') ? owner.id : `folder:${owner.id}`
  return worktreeSelector('current', owner.path)
}

/**
 * Start session's `orca agent launch`: the agent's CLI, model and effort (launchFlags), in a new terminal of the
 * workspace `owner`, with the session's first message, which Orca types into the agent once it is ready.
 */
export function sessionLaunchArgs(agent: Agent, owner: Pick<WorkspaceEntry, 'kind' | 'id' | 'path'>, prompt: string): string[] {
  return ['agent', 'launch', ...launchFlags(agent), '--worktree', sessionWorkspaceSelector(owner), '--surface', 'terminal', '--prompt', prompt]
}

/**
 * Launches whose outcome Orca could not confirm, by agent and workspace: the command and the operationId Orca gave
 * for it. Orca may have started such a launch, so the next Start session of that agent there replays it with
 * --retry-launch, which never opens a second session, instead of launching again.
 */
const unconfirmedLaunches = new Map<string, { args: string[]; operationId: string }>()

/** The operationId an `orca agent launch` error names for --retry-launch, if any. */
function launchOperationId(error: unknown): string | null {
  const data = error instanceof OrcaError ? error.data : null
  const id = data && typeof data === 'object' ? (data as { operationId?: unknown }).operationId : null
  return typeof id === 'string' && id ? id : null
}

/**
 * Runs Start session's launch (`args`, from sessionLaunchArgs) for the agent and workspace `key`. A launch whose
 * outcome is unknown, because Orca lost the reply or the board stopped waiting, may still have started the session,
 * so the error says to look at the workspace's tabs before starting again; a later start replays it when Orca gave
 * an operationId.
 */
export async function launchSession(env: NodeJS.ProcessEnv, key: string, args: string[]): Promise<{ retried: boolean }> {
  const pending = unconfirmedLaunches.get(key)
  const run = pending ? [...pending.args, '--retry-launch', pending.operationId] : args
  try {
    await runOrca(run, env, SESSION_LAUNCH_TIMEOUT_MS)
    unconfirmedLaunches.delete(key)
    return { retried: Boolean(pending) }
  } catch (error) {
    const operationId = launchOperationId(error) ?? (error instanceof OrcaError && error.timedOut ? pending?.operationId : null)
    if (operationId) {
      unconfirmedLaunches.set(key, { args: pending?.args ?? args, operationId })
      throw new Error(
        `Orca could not confirm that the session started, so it may be running already: check the workspace's tabs before you start it again. ` +
          `Start session again resumes this launch (--retry-launch ${operationId}) and does not open a second session.`
      )
    }
    unconfirmedLaunches.delete(key)
    if (error instanceof OrcaError && error.timedOut) {
      throw new Error(
        `Orca did not answer within ${SESSION_LAUNCH_TIMEOUT_MS / 1000} s, and the session may have started anyway: check the workspace's tabs before you start it again.`
      )
    }
    if (pending) throw new Error(`${error instanceof Error ? error.message : String(error)} The earlier launch is no longer resumed: Start session again opens a new session.`)
    throw error
  }
}

/**
 * The worker-start arguments that start the agent again on the same Orca task, after `retryOf` (its Dispatch) was
 * stopped: Orca keeps the task's spec, and placement is not inherited, so the worktree is named again.
 */
export function retryWorkerArgs(input: { agent: Agent; taskId: string; retryOf: string; worktree: string; home: BoardHome }): string[] {
  return [
    'orchestration',
    'worker-start',
    '--task',
    input.taskId,
    '--retry-of',
    input.retryOf,
    ...launchFlags(input.agent),
    '--worktree',
    input.worktree,
    '--keep-open',
    '--run',
    input.home.runId,
    '--from',
    input.home.terminal,
    '--timeout-ms',
    String(START_TIMEOUT_MS)
  ]
}

/** Starts the agent again on a task whose worker the board stopped (see retryWorkerArgs). */
export async function retryWorker(env: NodeJS.ProcessEnv, input: { agent: Agent; taskId: string; retryOf: string; worktree: string; home: BoardHome }): Promise<StartedWorker> {
  const result = (await runOrca(retryWorkerArgs(input), env, START_TIMEOUT_MS + 10_000)) as Partial<StartedWorker>
  return { runId: String(result?.runId ?? input.home.runId), taskId: String(result?.taskId ?? input.taskId), dispatchId: String(result?.dispatchId ?? '') }
}

/** Starts the agent on a spec (in `terminal` when given, see workerStartArgs); its report sets the task status, which moves the card. */
export async function startWorker(env: NodeJS.ProcessEnv, input: { agent: Agent; specPath: string; title: string; worktree: string; home: BoardHome; terminal?: string }): Promise<StartedWorker> {
  const result = (await runOrca(workerStartArgs(input), env, START_TIMEOUT_MS + 10_000)) as Partial<StartedWorker>
  if (!result?.taskId) throw new Error('Orca started no task.')
  return { runId: String(result.runId ?? input.home.runId), taskId: String(result.taskId), dispatchId: String(result.dispatchId ?? '') }
}

// ---- Bots ----

/** Whether an assignee id names a bot (`bot:<name>`), not a team agent. */
export function isBotId(id: string): boolean {
  return id.startsWith(BOT_PREFIX)
}

/** The bot's exact name an id addresses (`bot:<name>` → `<name>`). */
export function botNameOf(id: string): string {
  return id.slice(BOT_PREFIX.length)
}

/** The spec file-name prefix of a bot card: `bot-<slug>`; the exact name lives in its `**Assignee:**` line. */
export function botSpecPrefix(name: string): string {
  return `bot-${slugify(name, 28)}`
}

/** Why a bot cannot be handed a card now, or null: unknown, unreachable, or paused. */
export function botStartRefusal(bots: Bot[], unreachable: string[], botName: string): string | null {
  const known = bots.find((bot) => bot.name === botName)
  if (!known) return `There is no bot "${botName}".`
  if (unreachable.includes(botName)) return `The bot "${botName}" is not reachable.`
  if (known.paused) return `The bot "${botName}" is paused.`
  return null
}

/** `orca bot list`: the bots the board can assign to, and the names Orca could not reach. */
export async function listBots(env: NodeJS.ProcessEnv): Promise<{ bots: Bot[]; unreachable: string[] }> {
  const result = (await runOrca(['bot', 'list'], env, 30_000)) as { bots?: unknown; unreachable?: unknown }
  const bots = Array.isArray(result?.bots)
    ? (result.bots as Array<Record<string, unknown>>).map((row) => ({
        id: typeof row?.id === 'string' ? row.id : '',
        name: typeof row?.name === 'string' ? row.name : '',
        agent: typeof row?.agent === 'string' ? row.agent : null,
        paused: Boolean(row?.paused)
      }))
    : []
  return { bots, unreachable: Array.isArray(result?.unreachable) ? (result.unreachable as unknown[]).map(String) : [] }
}

/**
 * The `orchestration send` arguments that hand a card's spec to a bot (`--to bot:<name> --type handoff`). A bot has
 * no Orca Task, so this never runs `worker-start` and makes no task; the card's state comes from the bot's reply.
 */
export function botSendArgs(input: { botName: string; title: string; body: string; home: BoardHome }): string[] {
  return [
    'orchestration',
    'send',
    '--to',
    `${BOT_PREFIX}${input.botName}`,
    '--type',
    'handoff',
    '--subject',
    input.title.slice(0, 120),
    '--body',
    input.body,
    '--run',
    input.home.runId,
    '--from',
    input.home.terminal
  ]
}

/**
 * The body of a bot's handoff: the card's spec as the file holds it, the caller's note (a rework round's, which a
 * worker gets as a dispatch note) when there is one, and how to report back. A bot makes no Orca task, so the board
 * reads the card's state only from the bot's reply to this message (onBotReply): its first line's verdict, on the
 * card the reply names by title. Only the sent body has these parts: the spec file is not changed.
 */
export function botHandoffBody(spec: string, title: string, note?: { subject: string; body: string }): string {
  const parts = [spec.replace(/\r\n/g, '\n').trimEnd()]
  const noteBody = note?.body.replace(/\r\n/g, '\n').trim()
  if (note && noteBody) parts.push(`## Note from Orchestra Board: ${note.subject.trim() || 'this round'}\n\n${noteBody}`)
  parts.push(
    [
      '## Reporting back to Orchestra Board',
      '',
      `Orchestra Board reads this card's state only from your reply to this handoff. When you finish, reply to this message itself (\`orca orchestration reply --id <this message's id> --body <reply>\`), not with a new message.`,
      `- The reply's first line starts with its verdict, one of: ${CARD_VERDICTS.join(', ')}.`,
      `- The reply names this card's title: "${title}".`,
      'A reply with no verdict at the start of its first line leaves the card as it is.'
    ].join('\n')
  )
  return `${parts.join('\n\n')}\n`
}

/** Hands a card's spec to a bot (see botSendArgs). A bot makes no task, so the result has no taskId. */
export async function startBot(env: NodeJS.ProcessEnv, input: { botName: string; title: string; body: string; home: BoardHome }): Promise<{ runId: string }> {
  const result = (await runOrca(botSendArgs(input), env, START_TIMEOUT_MS + 10_000)) as { runId?: unknown } | null
  return { runId: String(result?.runId ?? input.home.runId) }
}

/** The `Started` line a bot card's spec keeps while the bot works: not a verdict, so the card reads In Progress. */
export const BOT_STARTED_MARK = 'Started'

/**
 * Appends the bot card's `Started` marker under `## Review` (adding the heading when missing), the one line the
 * reader (board-read.ts) reads to show a task-less bot card In Progress. It is not a verdict line.
 */
export async function markBotStarted(teamFolder: string, key: string, botName: string): Promise<string> {
  const { file } = specPathOf(teamFolder, key)
  const { text, line } = withReviewLine(await readFile(file, 'utf8'), BOT_STARTED_MARK, `handed to ${botName}`, new Date(), 'Orchestra Board')
  await writeSpecWhole(file, text)
  return line
}

/**
 * A message on the board's Run, as `orca orchestration check` returns it. `payload` is an object in the concise view
 * and a JSON string in the full one; messagePayload reads both.
 */
export type InboxMessage = { id: string; type: string; from?: string; subject?: string; body?: string; payload?: unknown }

/** The task and dispatch a message is about, from its payload; a report's file when the payload names one. */
export function messagePayload(message: InboxMessage): { taskId?: string; dispatchId?: string; outcome?: string; reportPath?: string } {
  let payload = message.payload
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      return {}
    }
  }
  if (!payload || typeof payload !== 'object') return {}
  const read = (name: string) => {
    const value = (payload as Record<string, unknown>)[name]
    return typeof value === 'string' && value ? value : undefined
  }
  const reportPath = read('reportPath')
  return { taskId: read('taskId'), dispatchId: read('dispatchId'), outcome: read('outcome'), ...(reportPath ? { reportPath } : {}) }
}

/** Replies to a worker's question on the board's Run with `body`. */
export async function replyToQuestion(env: NodeJS.ProcessEnv, home: BoardHome, messageId: string, body: string): Promise<void> {
  await runOrca(['orchestration', 'reply', '--id', messageId, '--body', body, '--run', home.runId, '--from', home.terminal], env)
}

/** The reply a worker gets when it asks the board a question: the board shows it to the person, and answers nothing itself. */
export const NO_COORDINATOR_REPLY =
  'Orchestra Board started you and has shown your question to the person as a notice on the board, but no one answers here. Decide from the spec and your prompt. If you cannot go on without a person, stop and finish with worker_done, outcome failed, saying exactly what you need; the user sees it on the board.'

/** Answers a worker's question on the board's Run with NO_COORDINATOR_REPLY, so it never waits for a coordinator. */
export function answerQuestion(env: NodeJS.ProcessEnv, home: BoardHome, messageId: string): Promise<void> {
  return replyToQuestion(env, home, messageId, NO_COORDINATOR_REPLY)
}

/** Sends a started worker a message on its dispatch, from the board's terminal: something its spec copy cannot say. */
export async function sendDispatchNote(env: NodeJS.ProcessEnv, home: BoardHome, dispatchId: string, note: { subject: string; body: string }): Promise<void> {
  if (!dispatchId) fail('Orca named no dispatch for the worker.')
  await runOrca(['orchestration', 'send', '--to', `dispatch:${dispatchId}`, '--type', 'dispatch', '--subject', note.subject, '--body', note.body, '--run', home.runId, '--from', home.terminal], env)
}

/** Where a steer too long for the note is kept: state/steers/<card spec>-<UTC stamp>.md. */
export const steerFile = (teamFolder: string, key: string, now: Date) =>
  join(teamFolder, 'state', 'steers', `${specPathOf(teamFolder, key).name}-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}.md`)

const STEER_STAMP = /^(\d{8}T\d{6}Z)\.md$/

/**
 * The stamp alone in a steers/ file name kept for exactly `specName` (`<spec name>-<stamp>.md`), such as
 * `20261118T103000Z`, or null for another card's file.
 */
export function steerStampOf(specName: string, file: string): string | null {
  const prefix = `${specName}-`
  if (!file.startsWith(prefix)) return null
  const match = STEER_STAMP.exec(file.slice(prefix.length))
  return match ? match[1] : null
}

/** The names in state/steers/: none when the folder is missing, and any other listing error to the caller. */
async function steerFileNames(teamFolder: string): Promise<string[]> {
  return readdir(join(teamFolder, 'state', 'steers')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
}

/** List the long updates kept for exactly this card. The UTC stamp distinguishes longer spec names. */
export async function steerFilesOf(teamFolder: string, key: string): Promise<string[]> {
  const name = specPathOf(teamFolder, key).name
  const files = await steerFileNames(teamFolder)
  return files
    .filter((file) => steerStampOf(name, file) !== null)
    .sort()
    .map((file) => `state/steers/${file}`)
}

/**
 * After an agent's new ID renamed its specs (`moves`, old spec name -> new): each moved spec's long steer updates
 * in state/steers/ follow. A file whose new name is taken already stays; one that does not move is logged and kept.
 * A state/steers/ that cannot be listed is logged and the rename goes on, as its other steps have already happened.
 */
export async function renameSteerFiles(teamFolder: string, moves: ReadonlyMap<string, string>, log: (message: string) => void): Promise<void> {
  const dir = join(teamFolder, 'state', 'steers')
  let files: string[]
  try {
    files = await steerFileNames(teamFolder)
  } catch (error) {
    log(`state/steers/ could not be listed (${errorText(error)}), so the steer files there keep their old names.`)
    return
  }
  for (const [name, next] of moves) {
    for (const file of files) {
      const stamp = steerStampOf(name, file)
      if (stamp === null) continue
      const to = `${next}-${stamp}.md`
      if (await stat(join(dir, to)).then(() => true, () => false)) {
        log(`state/steers/${file} stays: state/steers/${to} is there already.`)
        continue
      }
      try {
        await rename(join(dir, file), join(dir, to))
      } catch (error) {
        log(`state/steers/${file} was not renamed to ${to} (${errorText(error)}).`)
      }
    }
  }
}

export async function removeSteerFiles(teamFolder: string, key: string): Promise<void> {
  const files = await steerFilesOf(teamFolder, key)
  const results = await Promise.allSettled(files.map((file) => rm(join(teamFolder, file), { force: true })))
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) throw failure.reason
}

/** The first words of every steer note: who sends it and what the worker does with it. */
export const steerOpening = (who: string) => `An update to your task from ${who}: apply it in this round, keep the task as one commit, and say in your report how you applied it.`

/** The note a steer sends the worker: the opening, then the update itself, or the file that keeps a long one. */
export function steerNote(who: string, update: string, keptIn: string | null = null): { subject: string; body: string } {
  const body = keptIn ? `The update is too long for a message, so it is kept whole in \`${keptIn}\`: read all of it before you go on.` : update.trim()
  return { subject: 'Update to your task', body: `${steerOpening(who)}\n\n${body}` }
}

/** The Rework line under a Changes requested: the same worker goes on, and the task stays one commit. */
export const reworkLine = (name: string) => `${name} continues with the changes above: amend the task's commit, add no commit.`

/** The last start the board recorded of a kind for a card (any of its spec names `keys`), by `agent` when given. */
export function lastRun(runs: RecordedRun[], kind: RecordedRun['kind'], keys: readonly string[], agent?: string): RecordedRun | null {
  return [...runs].reverse().find((run) => run.kind === kind && keys.includes(run.key) && (!agent || run.agent === agent) && Boolean(run.dispatchId)) ?? null
}

/** The terminal a dispatch's worker still has, from `worker-show`: null when it has none, it was released, or its process exited. */
export function openTerminal(shown: unknown): string | null {
  const { terminal, terminalState, liveness } = (shown ?? {}) as { terminal?: unknown; terminalState?: unknown; liveness?: unknown }
  if (typeof terminal !== 'string' || !terminal) return null
  if (terminalState === 'released' || terminalState === 'closed' || liveness === 'exited') return null
  return terminal
}

/** The open terminal of a dispatch (openTerminal); a dispatch Orca cannot show has none. */
export async function dispatchTerminal(orca: OrcaCall, dispatchId: string): Promise<string | null> {
  try {
    return openTerminal(await orca(['orchestration', 'worker-show', '--dispatch', dispatchId]))
  } catch {
    return null
  }
}

/**
 * Whether a start in an open terminal that failed may start a new agent instead: Orca refused it (the terminal is
 * busy, being released, or gone) and made no task. A start the board stopped waiting for, or one that names a task,
 * may have started, and a second start would run the task twice.
 */
export function startsAfresh(error: unknown): boolean {
  if (!(error instanceof OrcaError) || error.timedOut || error.code === 'outcome_unknown') return false
  const data = error.data
  return !(data && typeof data === 'object' && 'taskId' in data && (data as { taskId?: unknown }).taskId)
}

/** A row of `orca orchestration task-list --full`: `spec` is Orca's copy of the spec as it was at start. */
export type OrcaTaskRow = { id: string; status?: string; spec?: string | null; task_title?: string; created_at?: string | null }

/** The tasks of one Run, specs included. */
export async function listRunTasks(env: NodeJS.ProcessEnv, runId: string): Promise<OrcaTaskRow[]> {
  const result = (await runOrca(['orchestration', 'task-list', '--run', runId, '--full'], env)) as { tasks?: unknown }
  const rows = Array.isArray(result?.tasks) ? (result.tasks as Array<Partial<OrcaTaskRow> | null>) : []
  return rows.filter((row): row is OrcaTaskRow => typeof row?.id === 'string')
}

/**
 * `worktree` is the worker-start selector the task ran in (path:<checkout> or branch:<task branch>); `model` and
 * `effort` are what it was started with (records written before the board kept them have neither).
 */
export type RecordedRun = StartedWorker & {
  key: string
  agent: string
  /** `resolve`: the agent Approve & merge started to resolve a conflict, recorded under the card's key. */
  kind: 'work' | 'review' | 'consult' | 'resolve' | 'triage' | 'answer'
  worktree?: string
  /** A consult: the question message it answers (replied to with the consultant's report) and the asking task. */
  question?: string
  asker?: string
  /** A consult that was answered: the verdict its answer's subject starts with (null: none). */
  verdict?: ReviewVerdict | null
  /** A triage: HEAD and `git status --porcelain` of the task's worktree when the lead started, to see it left both as they were. */
  before?: { head: string; status: string }
  model?: LaunchSettings['model']
  effort?: LaunchSettings['effort']
  startedAt: string
}

const runsFile = (teamFolder: string) => join(teamFolder, 'state', 'orchestra-runs.json')

/** Runs the board started (state/orchestra-runs.json); a missing or broken file reads as none. */
export async function readRuns(teamFolder: string): Promise<RecordedRun[]> {
  try {
    const parsed = JSON.parse(await readFile(runsFile(teamFolder), 'utf8')) as { runs?: unknown }
    return Array.isArray(parsed.runs) ? (parsed.runs as RecordedRun[]).filter((run) => typeof run?.taskId === 'string') : []
  } catch {
    return []
  }
}

/**
 * The changes of state/orchestra-runs.json, one after another: each reads the file, changes it and writes it whole, so
 * two at once (starts that run together, as Start next… makes them) would each drop the other's run. One queue for the
 * whole worker is enough, since the board's worker is the only program that writes the file; a change that throws
 * does not stop the ones after it.
 */
let runChanges: Promise<unknown> = Promise.resolve()
function changeRuns<T>(job: () => Promise<T>): Promise<T> {
  const next = runChanges.then(job, job)
  runChanges = next.catch(() => undefined)
  return next
}

/** Writes the run records, the last 500, whole: a write cut off leaves the earlier file, never half of a new one. */
function writeRuns(teamFolder: string, runs: RecordedRun[]): Promise<void> {
  return writeWhole(runsFile(teamFolder), `${JSON.stringify({ runs: runs.slice(-500) }, null, 2)}\n`)
}

/** Records a task the board started, for review automation and for coordinator tooling that should leave it alone. */
export function recordRun(teamFolder: string, entry: Omit<RecordedRun, 'startedAt'>, now = new Date()): Promise<void> {
  return changeRuns(async () => {
    const runs = await readRuns(teamFolder)
    runs.push({ ...entry, startedAt: now.toISOString() })
    await writeRuns(teamFolder, runs)
  })
}

/** Records the verdict of an answered consult on its run record, for the board to count disagreements by. */
export function setRunVerdict(teamFolder: string, taskId: string, verdict: ReviewVerdict | null): Promise<void> {
  return changeRuns(async () => {
    const runs = await readRuns(teamFolder)
    const run = runs.filter((entry) => entry.taskId === taskId && entry.kind === 'consult').pop()
    if (!run) return
    run.verdict = verdict
    await writeRuns(teamFolder, runs)
  })
}

/**
 * A card's consults as consultChains reads them, in the order the board started them: each consult spec the board
 * ran, with its question (the spec's `## Question`) and the verdict on its run record; one not answered yet has none.
 */
export function consultLinks(runs: RecordedRun[], specs: ConsultSpec[]): ConsultLink[] {
  const byKey = new Map(specs.map((spec) => [spec.key, spec]))
  const links = new Map<string, ConsultLink>()
  for (const run of runs) {
    const spec = run.kind === 'consult' ? byKey.get(run.key) : undefined
    if (!spec) continue
    // A spec started again keeps its place; the verdict is the latest run's.
    const known = links.get(run.key)
    if (known) known.verdict = run.verdict
    else links.set(run.key, { key: run.key, consultant: spec.consultant ?? run.agent, question: briefSection(splitSpec(spec.text).body, 'Question'), verdict: run.verdict })
  }
  return [...links.values()]
}

/** Leaves out run records under the given card keys or belonging to the given Orca tasks. */
export function dropRunRecords(teamFolder: string, keys: ReadonlySet<string>, taskIds: ReadonlySet<string>): Promise<number> {
  return changeRuns(async () => {
    const runs = await readRuns(teamFolder)
    const kept = runs.filter((run) => !keys.has(run.key) && !taskIds.has(run.taskId))
    if (kept.length === runs.length) return 0
    await writeRuns(teamFolder, kept)
    return runs.length - kept.length
  })
}

/** What Windows answers a file operation on a file another program holds open at that moment; a moment later it goes through. */
const REFUSAL_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

/** The waits (ms) between the tries of a refused file operation: six tries within about a second. */
const REFUSAL_WAITS = [25, 50, 100, 200, 400]

type RenameFile = (from: string, to: string) => Promise<void>

/** Whether a filesystem error is Windows answering a refusal for a moment: one of the codes above. */
function refused(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && REFUSAL_CODES.has(error.code)
}

/**
 * Runs `attempt`, trying it again after each of the waits while Windows refuses it for a moment; any other error
 * throws at once, and the last try's error is the one that throws. Shared by writeWhole's rename and the read that
 * starts a history write, so the two cannot drift apart.
 */
export async function retryRefused<T>(attempt: () => Promise<T>): Promise<T> {
  for (const wait of REFUSAL_WAITS) {
    try {
      return await attempt()
    } catch (error) {
      if (!refused(error)) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
  return attempt()
}

/**
 * The changes of one state/ file, one after another (`changeFile`), by file: two removals, or two cleanups, that run
 * at once each read the file and would each drop the other's change.
 */
const fileChanges = new Map<string, Promise<unknown>>()

/**
 * Runs `change` as one of `file`'s changes, after the one before it: `change` reads the file and writes it whole, so
 * the last writer always had the earlier one's change in front of it. A change that throws does not stop the ones after
 * it.
 */
async function changeFile(file: string, change: () => Promise<void>): Promise<void> {
  const queued = (fileChanges.get(file) ?? Promise.resolve()).catch(() => undefined).then(change)
  fileChanges.set(file, queued)
  try {
    await queued
  } finally {
    if (fileChanges.get(file) === queued) fileChanges.delete(file)
  }
}

/**
 * The name writeWhole gives its temporary files: the file's name, the worker's process ID and a random suffix of
 * lowercase letters and digits, then `.tmp`. The sweep of leftovers (sweepWriteWholeTemps) matches this shape, and a
 * test takes the temporary file writeWhole really writes and checks the match, so a change to one breaks the test.
 */
const WRITE_WHOLE_TEMP = /^.+\.\d+\.[a-z0-9]+\.tmp$/

/** Whether `name` (a file's name, not a path) is one of writeWhole's temporary files. */
export function isWriteWholeTemp(name: string): boolean {
  return WRITE_WHOLE_TEMP.test(name)
}

/** The temporary file writeWhole writes next to `file`. */
function tempFileOf(file: string): string {
  return `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
}

let renameWholeFileForTests: RenameFile | undefined

/** Replaces the rename used by whole-file writes for tests only. Calling with no argument restores the real rename. */
export function setRenameWholeFileForTests(renameFile?: RenameFile): void {
  renameWholeFileForTests = renameFile
}

/**
 * Writes a file whole, then renames it into place: a cut-off write never leaves half a file. A rename that is refused
 * for a moment is tried again; when the write or the rename fails for good, the temporary file is removed and the
 * error thrown, so the folder and the earlier file stay as they were. Tests can supply a replacement for `renameFile`.
 */
export async function writeWhole(file: string, text: string, renameFile: RenameFile = renameWholeFileForTests ?? rename): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = tempFileOf(file)
  try {
    await writeFile(temp, text, 'utf8')
    await retryRefused(() => renameFile(temp, file))
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Every write of a spec in tasks/, new or existing: writeWhole, so a read sees the spec before the write or after it,
 * never empty or cut off. A spec is a document people keep open in another program, so a write or rename that fails
 * with one of Windows' refusal codes (EPERM, EACCES, EBUSY) falls back to the in-place write the board used before:
 * the write must not fail where it succeeded then. Any other error throws, as writeWhole's do. `renameFile` is for
 * tests; callers pass none.
 */
export async function writeSpecWhole(file: string, text: string, renameFile?: RenameFile): Promise<void> {
  try {
    await writeWhole(file, text, renameFile)
  } catch (error) {
    if (!refused(error)) throw error
    await writeFile(file, text, 'utf8')
  }
}

/** The folders writeWhole writes files in, relative to the team folder. */
const SWEPT_DIRS = ['state', join('state', 'history'), 'tasks']
/** A write takes milliseconds; ten minutes never takes the temporary file of a write still in flight. */
const LEFTOVER_AGE_MS = 10 * 60 * 1000

/**
 * Removes the temporary files writeWhole left in the team folder's state/, state/history/ and tasks/, last changed more
 * than ten minutes ago: a worker stopped or reloaded between writing one and renaming it. Only names of writeWhole's
 * shape are removed, and only when they are that old, so another writer's temporary file (requests/, the team file) and
 * a write still in flight keep theirs. A file that cannot be removed stays, and the sweep goes on. Returns how many it
 * removed.
 */
export async function sweepWriteWholeTemps(teamFolder: string): Promise<number> {
  const now = Date.now()
  let removed = 0
  for (const dir of SWEPT_DIRS) {
    const folder = join(teamFolder, dir)
    let names: string[]
    try {
      names = await readdir(folder)
    } catch {
      continue
    }
    for (const name of names) {
      if (!isWriteWholeTemp(name)) continue
      const file = join(folder, name)
      try {
        if (now - (await stat(file)).mtimeMs <= LEFTOVER_AGE_MS) continue
        await rm(file, { force: true })
        removed += 1
      } catch {
        // Held by another process, or gone since the listing: the next start tries again.
      }
    }
  }
  return removed
}

/**
 * A card removed from the board (Remove card, `orchestra-board remove`): its key, title and spec file when it had one,
 * and its Orca tasks. Orca cannot delete a task, so the board reader (board-read.ts) leaves these task IDs out everywhere, and a
 * `**Depends on:**` line naming the card's title or spec file waits for a removed task. `outOfScope`: the file the
 * removal wrote in out-of-scope/ (a follow-up removed as not needed); left out when it wrote none.
 */
export type RemovedCard = { key: string; title: string; specFile: string | null; taskIds: string[]; removedAt: string; outOfScope?: string | null }

const removedFile = (teamFolder: string) => join(teamFolder, 'state', 'removed-tasks.json')

/** The cards removed from the board (state/removed-tasks.json); none when the file is missing. Throws when it is broken. */
export async function readRemovedCards(teamFolder: string): Promise<RemovedCard[]> {
  let text: string
  try {
    text = await readFile(removedFile(teamFolder), 'utf8')
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return []
    throw error
  }
  const parsed = JSON.parse(text.replace(/^﻿/, '')) as { cards?: unknown }
  return Array.isArray(parsed.cards) ? (parsed.cards as RemovedCard[]).filter((card) => card && Array.isArray(card.taskIds)) : []
}

/** Every Orca task ID of a removed card. */
export async function removedTaskIds(teamFolder: string): Promise<Set<string>> {
  return new Set((await readRemovedCards(teamFolder)).flatMap((card) => card.taskIds))
}

/** Reads the removed cards, applies `change` and writes the file whole, one change at a time per team folder. */
async function changeRemovedCards(teamFolder: string, change: (cards: RemovedCard[]) => RemovedCard[]): Promise<void> {
  const file = removedFile(teamFolder)
  await changeFile(file, async () => {
    const cards = await readRemovedCards(teamFolder)
    const next = change(cards)
    if (next !== cards) await writeWhole(file, `${JSON.stringify({ cards: next }, null, 2)}\n`)
  })
}

/** Adds a removed card; a broken file throws, so it is never written over. */
export function recordRemovedCard(teamFolder: string, card: RemovedCard): Promise<void> {
  return changeRemovedCards(teamFolder, (cards) => [...cards, card])
}

/**
 * Takes back a removal recorded by recordRemovedCard (its key and time) that did not finish, except for `keep`: the
 * Orca tasks of linked specs already deleted, which would otherwise come back as cards of their own.
 */
export function forgetRemovedCard(teamFolder: string, card: Pick<RemovedCard, 'key' | 'removedAt'>, keep: string[] = []): Promise<void> {
  return changeRemovedCards(teamFolder, (cards) => {
    const index = cards.findIndex((entry) => entry.key === card.key && entry.removedAt === card.removedAt)
    if (index < 0) return cards
    const rest = cards.filter((_, at) => at !== index)
    return keep.length ? [...rest, { ...cards[index], taskIds: keep }] : rest
  })
}

/** After an agent's new ID renamed its specs: the run records follow (spec names old → new, and the agent). */
export function renameRunRecords(teamFolder: string, renamed: Map<string, string>, oldId: string, newId: string): Promise<void> {
  return changeRuns(async () => {
    const runs = await readRuns(teamFolder)
    if (!runs.length) return
    let changed = false
    for (const run of runs) {
      const name = run.key.replace(/^spec:/, '')
      if (renamed.has(name)) {
        run.key = `spec:${renamed.get(name)}`
        changed = true
      }
      if (run.agent === oldId) {
        run.agent = newId
        changed = true
      }
    }
    if (changed) await writeRuns(teamFolder, runs)
  })
}

/** A review spec's `**Reviews:**` line: the card's spec file, and the round (none: round 1). */
export const REVIEWS_LINE = /^\*\*Reviews:\*\*\s*(tasks\/\S+\.md)(?:\s*\(round\s*(\d+)\))?/m

/** The text above a spec's `## Review` (the part the board reads its lines from), with LF line ends. */
export const aboveReview = (text: string) => text.replace(/\r\n/g, '\n').split(/^## Review\s*$/m)[0]

/**
 * Whether a spec text (a file, or Orca's copy of one) is the review of this spec and round, as the reader (board-read.ts) reads its
 * `**Reviews:**` line: above any `## Review`, and no round means round 1. `linked` turns the file the line names
 * into the card's spec file now (reviewLink: a started review keeps naming the implementer's old ID after a rename).
 */
export function reviewsRound(text: string, specFile: string, round: number, linked: (file: string) => string | null = (file) => file): boolean {
  const match = REVIEWS_LINE.exec(aboveReview(text))
  return Boolean(match && linked(match[1]) === specFile && Number(match[2] ?? 1) === round)
}

/** Where a `**Reviews:**` link leads in the team folder, as the reader resolves it (linkedSpecFile through `renamed`). */
export function reviewLink(teamFolder: string, renamed: RenameMap): (file: string) => string | null {
  return (file) => linkedSpecFile(file, (name) => existsSync(join(teamFolder, name)), renamed)
}

/** A review spec on disk: its key, its text, and the agent it belongs to (its file name's prefix, after renames). */
export type ReviewSpec = { key: string; text: string; reviewer: string | null }

/**
 * The review specs in tasks/ that review this spec and round (reviewsRound). Read from disk, not the board, so a
 * spec written by a request a reload cut off counts at once.
 */
export async function roundReviewSpecs(teamFolder: string, config: TeamConfig, specFile: string, round: number): Promise<ReviewSpec[]> {
  const dir = join(teamFolder, 'tasks')
  const names = existsSync(dir) ? (await readdir(dir)).filter((name) => name.endsWith('.md')) : []
  const linked = reviewLink(teamFolder, config.renamed)
  const found: ReviewSpec[] = []
  for (const file of names.sort()) {
    const text = await readFile(join(dir, file), 'utf8').catch(() => '')
    if (!reviewsRound(text, specFile, round, linked)) continue
    const name = file.slice(0, -3)
    const owner = specOwnerOf(name, config.agents.map((agent) => agent.id), config.renamed)
    found.push({ key: `spec:${name}`, text, reviewer: owner?.agent ?? null })
  }
  return found
}

export type ReviewTarget = {
  name: string
  specFile: string
  title: string
  priority: Priority
  persona: string
  taskId: string | null
  round: number
  reportedFailed: boolean
  report: { subject: string | null; body: string; filesModified: string[] } | null
  /**
   * The worker's full report file, when the report named one: the review names it (fullReportLine). Null or left out
   * when the report named none.
   */
  fullReport?: FullReportRef | null
  /** The card's consults through the board, every round, oldest first: the review sees what was settled in them. */
  consults?: CardConsult[]
  /** The updates sent to the round's worker while it ran (its `Steer` lines), oldest first: the review checks them too. */
  steers?: Array<{ who: string; date: string | null; note: string }>
  /**
   * What this round had to fix when the lead's triage sent the card back (roundTriageFix): the lead, the triaged round
   * and its blocking items. The review checks each one against the change, besides the usual review.
   */
  triageFix?: { lead: string; round: number; items: string[] } | null
  /**
   * The task's branch and the branch it left, so the review names `git diff <base>...<branch>`; null or left out
   * when the board cannot tell (a task in the team's checkout, or Orca names no worktree of the branch).
   */
  diff?: { base: string | null; branch: string | null }
}

/** What a review reads: the task's committed change against its base, and any uncommitted change. */
export function reviewChangeLine(diff: ReviewTarget['diff']): string {
  const uncommitted = 'plus any uncommitted change (`git status`, `git diff HEAD`, and the new files `git status` lists)'
  if (diff?.base && diff.branch) return `- The change: \`git diff ${diff.base}...${diff.branch}\` (the commits of the task's branch since it left \`${diff.base}\`), ${uncommitted}.`
  return `- The change: the task's commits on the branch you start on, against the branch it left (\`git merge-base\` finds where), ${uncommitted}. Read the commits from \`git log\`, not from the report.`
}

/**
 * How every review checks a change, whatever the reviewer's prompt says: two axes, kept apart (after the code-review
 * idea of mattpocock/skills, in the board's words). Generic: no team or agent is named.
 */
export const REVIEW_AXES = [
  'Review the change on two axes, and keep them apart:',
  '',
  '- **Spec:** does the change do what the task spec asks? Look for requirements that are missing or only partly done, behaviour nobody asked for, and requirements that look done but are wrong. Quote the acceptance criterion each finding is about.',
  '- **Standards:** does the change follow the rules this repository documents? Look for them in CLAUDE.md, AGENTS.md, CONTRIBUTING.md, CODING_STANDARDS.md and docs/, at the root and near the changed files. Then check a short baseline of code smells, as judgement calls: unclear names, duplicated logic, speculative generality (code for needs nobody has), and scattered edits for one change. A rule the repository documents always wins over this baseline.'
]

/** How each finding of a review is written, after the verdict. */
export const REVIEW_FINDINGS =
  'A verdict first (approve, approve with changes, or request changes), then the findings, most severe first. Each finding is tagged `[spec]` or `[standards]` and has a severity (high, medium or low), a file, a line and a concrete scenario where it goes wrong, for example: `[spec] high · src/x.ts:42 · <scenario>`.'

const REPORT_EXCERPT = 4000

/**
 * What a brief knows of the worker's full report file (fullReportLine): where the report put it, whether it was not an
 * absolute path with no worktree to read it in (`relative`), and what the board has of the file: a copy it kept, a file
 * it found gone as the worker reported, or no copy at all.
 */
export type FullReportRef = {
  /** The path as the board resolved it, or the report named it when the board could not resolve one (reportFilePath). */
  path: string
  /** Not an absolute path, with no worktree to read it in: the board cannot say where the file is. */
  relative: boolean
  /** What the board has of the file: the copy it kept, that it found the file gone as the worker reported, or no copy. */
  copy: 'kept' | 'gone' | 'none'
}

/**
 * The line a review spec and the lead's triage spec get when the worker's report named a full report file (--report-path):
 * the file at its path, read-only, holding the evidence the report's excerpt leaves out. Nothing in it points at where
 * the line sits, since a review spec puts it above the excerpt and a triage spec below it. When the board found the
 * file gone as the worker reported, the line says so; when it kept no copy of it, the line says the file may be gone,
 * since the board cannot tell why it has none (a file it could not read or save, one already gone, or one gone since
 * the report). A path the board could not resolve is said as it is. No line at all when the report named no file. Both
 * briefs take the line from here, so they say the same thing.
 */
export function fullReportLine(full: FullReportRef | null | undefined): string[] {
  if (!full) return []
  const label = "- The worker's full report file: "
  if (full.relative) return [`${label}it named \`${full.path}\`, which was not an absolute path and had no worktree to be read in, so the board cannot say where the file is; only the report's excerpt is here.`]
  if (full.copy === 'gone') return [`${label}\`${full.path}\` (read-only), but the board found it gone when the worker reported, so only the report's excerpt is here: do not go looking for the file.`]
  const evidence = "it holds the evidence the report's excerpt leaves out"
  const note = full.copy === 'none' ? `the board kept no copy of it, so it may be gone; when it is there, ${evidence}` : `it is the Markdown the worker wrote, and ${evidence}`
  return [`${label}\`${full.path}\` (read-only; ${note}).`]
}

/** The rule a review spec gets for a card with consults: one review is enough, and a design decision is not settled twice. */
export const SETTLED_RULE =
  'Decisions settled in a consult are not reopened, unless the change does not follow the advice or the advice contradicts the spec. Then say which, with the file and line.'

/** The review spec's section of the round's steers. */
export const STEERS_HEADING = "## Updates to the task (the person's steers)"

/** One steer in a review spec: who sent it and when, then the update as it was sent. */
function steerItem(steer: NonNullable<ReviewTarget['steers']>[number]): string[] {
  const [first = '', ...rest] = steer.note.split('\n')
  return [`- **${steer.who}**${steer.date ? ` (${steer.date} UTC)` : ''}: ${first}`, ...rest.map((line) => `  ${line}`)]
}

/**
 * A card's slug in its spec file name: the name without the owner prefix the board reads for it, a current agent ID or
 * the old ID a failed rename left. A name that starts with no agent ID is the slug already.
 */
function cardSlug(name: string, config: TeamConfig): string {
  // The prefix that matched, not the ID `renamed` leads to: they differ in length, and only the prefix is in the name.
  const owner = specOwnerOf(name, config.agents.map((agent) => agent.id), config.renamed)
  return owner ? name.slice(owner.prefix.length + 1) : name
}

/**
 * A read-only review spec for one round of a card: the reviewer's prompts, then a brief that points
 * at the original spec and quotes the worker's report. `**Reviews:**` links it back to the card.
 */
export async function createReviewSpec(teamFolder: string, config: TeamConfig, target: ReviewTarget, reviewerId: string): Promise<{ key: string; specPath: string; title: string }> {
  const reviewer = findAgent(reviewerId, config.agents, config.renamed)
  if (!reviewer) fail(`There is no agent "${reviewerId}".`)
  const implementer = config.agents.find((agent) => agent.id === target.persona)
  const head = await promptHead(teamFolder, reviewer as Agent)
  const base = cardSlug(target.name, config)
  const name = uniqueName(teamFolder, (reviewer as Agent).id, `review-${base}${target.round > 1 ? `-r${target.round}` : ''}`)
  const title = `Review — ${target.title}`
  const report = target.report
  const consults = target.consults ?? []
  const steers = target.steers ?? []
  const fix = target.triageFix?.items.length ? target.triageFix : null
  const body = report?.body ? report.body.slice(0, REPORT_EXCERPT) + (report.body.length > REPORT_EXCERPT ? '\n…' : '') : ''
  // The reviewer starts in the task's worktree, which has no team folder (it is gitignored): the path is absolute.
  const taskSpec = join(teamFolder, target.specFile)
  const lines = [
    `# Task: ${title}`,
    '',
    `**Priority:** ${target.priority === '-' ? 'P2' : target.priority}`,
    `**Reviews:** ${target.specFile} (round ${target.round})`,
    '',
    '## Goal',
    `Review the work done for the task spec \`${taskSpec}\` and give a verdict: approve, approve with changes, or request changes.`,
    '',
    '## Context',
    `- The task spec, with its acceptance criteria: \`${taskSpec}\` (read-only: it is in the team folder, outside your worktree; read it there, do not edit it). Review against those criteria.`,
    `- Implementer: ${implementer ? `${implementer.name} (${implementer.role})` : 'unknown'}${target.taskId ? `; Orca task ${target.taskId}` : ''}.`,
    report?.subject ? `- The worker's report: **${report.subject}**` : '- The worker left no report subject.',
    ...fullReportLine(target.fullReport),
    ...(body ? ['', ...body.replace(/^---\s*$/gm, '***').split('\n').map((line) => `> ${line}`), ''] : []),
      ...(target.reportedFailed
        ? ['- The worker reported the round as failed. Check whether what failed comes from the change or from outside it (for example, a check that also fails on the base branch). Say which in the verdict.']
        : []),
    ...(report?.filesModified.length ? [`- Files changed: ${report.filesModified.map((file) => `\`${file}\``).join(', ')}`] : []),
    reviewChangeLine(target.diff),
    ...(consults.length
      ? ['', '## Consults', `${implementer?.name ?? 'The implementer'} consulted teammates during the task. Each consult, who answered and how the board picked them:`, '', ...consults.flatMap(consultItem)]
      : []),
    ...(steers.length
      ? [
          '',
          STEERS_HEADING,
          'While the worker ran, the task got these updates from the person (or an agent on their behalf). They are part of the task: check the change against them as well as against the spec.',
          '',
          ...steers.flatMap(steerItem)
        ]
      : []),
    ...(fix
      ? [
          '',
          TRIAGE_FIX_HEADING,
          `${fix.lead}'s triage of round ${fix.round} found these items block the merge, and sent the task back to have them fixed: this round had to fix them. Check each one against the change, besides the usual review, and say for each whether it is fixed.`,
          '',
          ...fix.items.map((entry, index) => `${index + 1}. ${entry}`)
        ]
      : []),
    '',
    '## How to review',
    ...REVIEW_AXES,
    '',
    '## Scope',
    '- **Read-only:** do not edit files, run commands that change anything, commit or push. Reading, diffs and read-only commands are fine.',
    ...(consults.length ? [`- ${SETTLED_RULE}`] : []),
    '',
    '## Deliverables',
    `- ${REVIEW_FINDINGS}`,
    '',
    '## Acceptance criteria',
    '- [ ] Every acceptance criterion in the task spec is checked against the actual change, not against the report, and each `[spec]` finding quotes its criterion.',
    "- [ ] The repository's documented standards are looked for and applied; a baseline smell is a judgement call and never outranks a documented rule.",
    '- [ ] Each finding has its tag, a severity, a file and a line.',
      ...(target.reportedFailed ? ['- [ ] The verdict says whether what the worker reported as failing comes from the change.'] : []),
    ...(fix ? [`- [ ] Each item under "${TRIAGE_FIX_HEADING.replace(/^## /, '')}" is checked against the change and said fixed or not.`] : []),
    '',
    '## Evidence & reporting',
    `- ${LONG_CHECKS_RULE}`,
    `- ${REPORT_FILE_RULE}`,
    `- ${STOP_PROCESSES_RULE}`,
    `- ${REVIEW_FOLLOW_UPS_RULE}`,
    `- ${CARRIED_OVER_RULE}`,
    '- Finish with worker_done, outcome succeeded once the review is done, whatever the verdict; put the verdict in the subject.',
    ''
  ]
  await writeSpecWhole(join(teamFolder, 'tasks', `${name}.md`), joinSpec(head, lines.join('\n')))
  return { key: `spec:${name}`, specPath: join(teamFolder, 'tasks', `${name}.md`), title }
}

/** The review spec's section that names what a round sent back by the lead's triage had to fix. */
export const TRIAGE_FIX_HEADING = '## What this round had to fix'

/** The heading of the brief section the board writes at a task's first start: how to consult and how to commit. */
export const WORK_RULES_HEADING = '## Consults and commits'

/**
 * Every work spec gets this once, whatever the CLI: a task stays one commit on its branch, amended in each later
 * round, so it lands as one commit and its merge.
 */
export const COMMIT_PARAGRAPH =
  'Keep this task as one commit on your branch. Commit once, when the work is done and the checks pass, just before you report, ' +
  'with the message `<type>: <what the change does>` (type: feat, fix, refactor, test, docs or chore) and a body that lists the changes. ' +
  'In every later round (changes requested, a lead\'s hold, conflicts to resolve), amend that commit (`git commit --amend`) and update its message: ' +
  'never add a commit for a round, and never name a round or a review in a message. Never commit to consult anyone.'

/**
 * The work, review, triage and answer specs all carry the long-checks rule. A worker that ends its turn while a
 * check runs in the background or before worker_done leaves the task paused until someone looks.
 * A check cut short by the worker's command time limit has no result because the check itself did not finish.
 */
export const LONG_CHECKS_RULE =
  'Run long checks (tests, builds, type checks) to their end, however long they take. If a check may run longer than your tool lets one command run, run it in the background and wait until it finishes before continuing. ' +
  'A check stopped at a time limit has no result. Never report it as passed, failed, stalled or hung. Run it again to its end. ' +
  'Never end your turn while a check runs in the background. ' +
  'Do not end your turn before you send worker_done; a turn that ends without it leaves the task paused until someone looks. ' +
  'The one exception: right after you ask a question or a consult through the board (`orca orchestration ask`), end your turn, because that is how the answer arrives.'

/** What a consultant reads, and that nobody commits for a consult: said in both paragraphs and the consult spec. */
const READS_UNCOMMITTED =
  'The consultant reads the work in progress in this worktree as it is: `git status`, `git diff`, and the new files, which `git diff` does not show. Nobody commits for a consult.'

/** When a worker consults, in both paragraphs: a design decision the spec leaves open, before the worker decides it. */
export const WHEN_TO_CONSULT =
  'When the spec leaves a design decision open, consult before you decide it, instead of leaving it for the reviewer. A consult answers one decision; it is not a review of your work.'

/** What each verdict of a consult means for the worker, in the review's words. */
const CONSULT_VERDICTS = [
  '- **approve:** your leaning is right. The decision is settled: go on to your next step.',
  '- **approve with changes:** your leaning is right with the changes named. Apply them; the decision is then settled and you go on.',
  '- **request changes:** another way is better, and the answer says which and why. Revise, and you may consult again on the revised approach until a consultant approves.'
]

/** How a worker consults: through the board (any CLI, the default), or a subagent in its own session (Claude Code). */
export type ConsultWay = 'session' | 'brokered'

/** Every CLI consults through the board, unless the setting `in-session` lets Claude Code start a subagent in its session. */
export function consultWay(worker: Pick<Agent, 'agent'>, board: Pick<TeamConfig['board'], 'consults'>): ConsultWay {
  return board.consults === 'in-session' && worker.agent === 'claude' ? 'session' : 'brokered'
}

/**
 * The teammates a worker may consult, in team order: active agents other than the worker that have a prompt file;
 * through the board, also only those with a CLI, since the board starts them. Through the board these are the
 * candidates Jev picks from.
 */
export function consultTeammates(teamFolder: string, agents: Agent[], workerId: string, way: ConsultWay): Agent[] {
  return agents.filter(
    (agent) => agent.id !== workerId && agent.active && (way === 'session' || Boolean(agent.agent)) && existsSync(join(teamFolder, 'agents', `${agent.id}.md`))
  )
}

const teammateLine = (agent: Agent) => `${agent.name} (${agent.id}${agent.role ? `, ${agent.role}` : ''})`

/**
 * The consult paragraph of a work spec. Through the board it lists no teammate: the board picks one with Jev.
 * In the session it lists the teammates' prompt files, for the worker to pick from.
 */
export function consultParagraph(input: { way: ConsultWay; teamFolder: string; teammates: Agent[] }): string {
  const { way, teamFolder, teammates } = input
  if (!teammates.length) return 'No teammate can be consulted on this task: decide from the spec and your prompt.'
  if (way === 'session') {
    const list = teammates.map((agent) => `- ${teammateLine(agent)}: \`${join(teamFolder, 'agents', `${agent.id}.md`)}\``)
    return [
      WHEN_TO_CONSULT,
      '',
      "To consult a teammate, start a subagent whose instructions are that teammate's prompt file (its absolute path below), read-only: it must not edit files. " +
        'Give it your question and the files it needs. Use what it answers. Then put the consult in the `--body` of your worker_done, after ' +
        "the summary, under a **Consults** heading: one list item per consult, starting with the teammate's name in bold, with the question " +
        'and the answer in a line or two. The card shows a consult only from there.',
      '',
      'The teammates you can consult:',
      ...list,
      '',
      `Only the teammates listed here: never yourself, an agent not listed, or an inactive one. ${READS_UNCOMMITTED} A consult is advice: it never replaces the review.`
    ].join('\n')
  }
  return [
    WHEN_TO_CONSULT,
    '',
    'To consult, run `orca orchestration ask --question "consult: <text>"` (with the `--from` your instructions give) and end your turn; ' +
      'the answer wakes you in this session. In the text, give the decision to make, the options you see, the one you lean to and why, ' +
      'and the files involved. You may end it with `suggest: <name>` to name a teammate, a hint only: the board picks the teammate who fits ' +
      "the question best and gives them the task's spec, history and code.",
    '',
    'To consult again on a revised approach to the same decision, start the text with `revised:` (`consult: revised: <text>`): ' +
      'it continues the decision most recently answered with request changes. A consult without it starts a new decision.',
    '',
    'The teammate answers read-only, with a verdict first:',
    ...CONSULT_VERDICTS,
    '',
    `You make every change yourself, in this session. Consult as often as a decision needs. ${READS_UNCOMMITTED} ` +
      'The reviewer sees every consult: a decision settled in one is not reopened in the review, unless your change does not follow the advice.'
  ].join('\n')
}

/**
 * Every work spec asks for this, whatever the CLI: what the task leaves over goes in the report, one per line, so the
 * team's lead can triage it (or the person sees it) instead of it sitting in prose. The board collects every round's
 * follow-ups for the lead, so a worker writes only new ones.
 */
export const FOLLOW_UPS_RULE =
  'End the `--body` of your worker_done with a **Follow-ups** section, after your summary: out-of-scope work you noticed, risks and ideas, one per line ' +
  '(write "None." when there are none), and repeat it in your full report file when you write one. ' +
  'Follow-ups written in an earlier round, by you or by a review, are kept for the lead, so write only new ones. ' +
  'A review finding you chose not to do goes there once, with the reason. ' +
  'Keep anything that blocks this task out of it: that is a finding, or work still to do.'

/**
 * Every review spec asks for this in place of the work spec's rule: the worker's follow-ups and every earlier round's
 * already go to the lead, so a reviewer adds only what is new, or says where the worker's is wrong.
 */
export const REVIEW_FOLLOW_UPS_RULE =
  'End the `--body` of your worker_done with a **Follow-ups** section, after the findings, and repeat it in your full report file when you write one. ' +
  "The worker's Follow-ups and those of earlier rounds already go to the lead: do not repeat them. Write only, one per line: " +
  'a follow-up no one has named; `Disagree with the worker\'s follow-up "<its first words>": <why>` when one is wrong (a bug in this change is a finding, not a follow-up); ' +
  'or "None new." when you have neither.'

/** Every review spec: a finding of an earlier round that the reviewer still holds is one finding, not a copy per round. */
export const CARRIED_OVER_RULE = 'A finding from an earlier round that you still hold is listed once among the findings, marked "carried over".'

/** The section the board writes into a work spec at its first start: the consult paragraph, the commit paragraph, the follow-ups rule, the long-checks rule, the report-file rule, then the stop rule. */
export function workRulesSection(consult: string): string {
  return `${WORK_RULES_HEADING}\n\n${consult}\n\n${COMMIT_PARAGRAPH}\n\n${FOLLOW_UPS_RULE}\n\n${LONG_CHECKS_RULE}\n\n${REPORT_FILE_RULE}\n\n${STOP_PROCESSES_RULE}\n`
}

/**
 * A spec's text with the work-rules section in its brief, after the brief and above any `## Review`; null when it
 * stays as it is. `replace` (the first start) replaces the section a cut-off start wrote before; `missing` (a later
 * start) adds it only to a spec that lacks it, one started before the board wrote it. A spec that has it keeps it as
 * it is: Orca links each later round to the card by its copy being the start of the file.
 */
export function withWorkRules(text: string, section: string, only: 'replace' | 'missing'): string | null {
  const { head, body } = splitSpec(text)
  const review = /^## Review\s*$/m.exec(body)
  const above = review ? body.slice(0, review.index) : body
  const below = review ? body.slice(review.index) : ''
  const heading = above.indexOf(`\n${WORK_RULES_HEADING}\n`)
  if (only === 'missing' && heading >= 0) return null
  let kept = above
  if (heading >= 0) {
    // The section runs to the next `## ` heading, which the board never writes after it.
    const next = /^## /m.exec(above.slice(heading + WORK_RULES_HEADING.length + 2))
    const end = next ? heading + WORK_RULES_HEADING.length + 2 + next.index : above.length
    kept = above.slice(0, heading) + above.slice(end)
  }
  return joinSpec(head, `${kept.trimEnd()}\n\n${section.trimEnd()}\n${below ? `\n${below}` : ''}`)
}

/** Writes the work-rules section into a spec's brief (withWorkRules says where and when). */
export async function writeWorkRules(teamFolder: string, key: string, section: string, only: 'replace' | 'missing' = 'replace'): Promise<void> {
  const { file } = specPathOf(teamFolder, key)
  const next = withWorkRules(await readFile(file, 'utf8'), section, only)
  if (next !== null) await writeSpecWhole(file, next)
}

/** A consult spec's `**Consults:**` line: the asking card's spec file, and the round it asked in. */
export const CONSULTS_LINE = /^\*\*Consults:\*\*\s*(tasks\/\S+\.md)(?:\s*\((?:round\s*)?(\d+)\))?/m

/**
 * A worker's question that asks for a consult: `consult: <text>`, which may end with `suggest: <name>`, or
 * `consult <name>: <text>`, the name then being the suggestion. A suggestion is a hint only: the board picks. Null
 * for any other question. `question` is the text as written.
 */
export function parseConsult(text: string): { suggestion: string | null; question: string } | null {
  const match = /^\s*["'`]?\s*consult(?:\s+([^:\n]+?))?\s*:\s*([\s\S]*?)\s*["'`]?\s*$/i.exec(text)
  if (!match || !match[2]) return null
  const question = match[2].trim()
  // On its own last line, or after a sentence on the last line: a CLI argument is usually one line.
  const hint = /(?:^|\n|[.!?;]\s)\s*suggest(?:ed)?\s*:\s*([^\n]+?)\s*$/i.exec(question)?.[1]?.replace(/[.,;"'`]+$/, '').trim()
  return { suggestion: match[1]?.trim() || hint || null, question }
}

/** A consult spec on disk: its key, its text, the agent it belongs to, and the round it was asked in. */
export type ConsultSpec = { key: string; text: string; consultant: string | null; round: number }

/** The consult specs in tasks/ whose `**Consults:**` line names this spec (after renames); `round` keeps one round's. */
export async function consultSpecsOf(teamFolder: string, config: TeamConfig, specFile: string, round?: number): Promise<ConsultSpec[]> {
  const dir = join(teamFolder, 'tasks')
  const names = existsSync(dir) ? (await readdir(dir)).filter((name) => name.endsWith('.md')) : []
  const linked = reviewLink(teamFolder, config.renamed)
  const found: ConsultSpec[] = []
  for (const file of names.sort()) {
    const text = await readFile(join(dir, file), 'utf8').catch(() => '')
    const match = CONSULTS_LINE.exec(aboveReview(text))
    if (!match || linked(match[1]) !== specFile) continue
    const asked = Number(match[2] ?? 1)
    if (round !== undefined && asked !== round) continue
    const name = file.slice(0, -3)
    const owner = specOwnerOf(name, config.agents.map((agent) => agent.id), config.renamed)
    found.push({ key: `spec:${name}`, text, consultant: owner?.agent ?? null, round: asked })
  }
  return found
}

export type ConsultTarget = { name: string; specFile: string; title: string; priority: Priority; asker: string; taskId: string; round: number }

/** The code of the asking task as the consultant finds it: the worktree, its branch and base, and git's summaries. */
export type ConsultCode = { worktree: string; branch: string | null; base: string | null; status: string; committed: string | null; uncommitted: string }

/**
 * One earlier report, review or consult of the card, as the consult and review specs quote it. `taskId`: a round's
 * Orca task, to find the full report the card's history saved for it.
 */
export type CardReport = { round: number; who: string; subject: string | null; body: string; filesModified?: string[]; taskId?: string }
export type CardConsult = { round: number; who: string; picked: string | null; question: string; subject: string | null; body: string }

/**
 * What a consultant reads besides the question, built as a review spec is, from what the board keeps: how it was
 * picked, the task's acceptance criteria, its `## Review` lines, each earlier round's latest report, every review,
 * the earlier consults with their answers, and the code (or why git could not read it).
 */
export type ConsultContext = {
  picked: string
  acceptance: string
  reviewLines: string[]
  reports: CardReport[]
  reviews: CardReport[]
  consults: CardConsult[]
  code: ConsultCode | { reason: string }
}

const GIT_SUMMARY_LIMIT = 6000

/**
 * The asking task's code for a consult spec, read in its worktree: its branch, `git status --short`, `git diff --stat
 * <base>...HEAD` (null without a base) and the uncommitted changes (`git diff --stat HEAD`). Never the diff itself: the
 * consultant reads it in the worktree. Throws when git cannot read the worktree.
 */
export async function readConsultCode(git: GitRunner, worktree: string, base: string | null): Promise<ConsultCode> {
  const run = async (args: string[]) => {
    const out = (await git(args, worktree)).trimEnd()
    return out.length > GIT_SUMMARY_LIMIT ? `${out.slice(0, GIT_SUMMARY_LIMIT)}\n…` : out
  }
  const status = await run(['status', '--short'])
  const head = (await run(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim()
  const committed = base ? await run(['diff', '--stat', '--no-color', `${base}...HEAD`]) : null
  // A repository with no commit yet has no HEAD to diff against.
  const uncommitted = await run(['diff', '--stat', '--no-color', 'HEAD']).catch(() => '')
  return { worktree, branch: head && head !== 'HEAD' ? head : null, base, status, committed, uncommitted }
}

const quoted = (text: string) => text.replace(/^---\s*$/gm, '***').split('\n').map((line) => `> ${line}`)
const excerpt = (text: string, limit = REPORT_EXCERPT) => (text.length > limit ? `${text.slice(0, limit)}\n…` : text)
const fenced = (text: string) => ['```', text || '(nothing)', '```']

/** A report, review or consult answer as a list item: who, the subject in bold, then the body quoted below. */
function reportItem(head: string, report: { subject: string | null; body: string; filesModified?: string[] }): string[] {
  const body = report.body.trim()
  return [
    `- ${head}: ${report.subject ? `**${report.subject.trim()}**` : 'no subject'}`,
    ...(body ? ['', ...quoted(excerpt(body)).map((line) => `  ${line}`), ''] : []),
    ...(report.filesModified?.length ? [`  Files changed: ${report.filesModified.map((file) => `\`${file}\``).join(', ')}`] : [])
  ]
}

/** A consult as a list item: who answered and how they were picked, the question, then the answer (clipped like a report). */
export function consultItem(consult: CardConsult): string[] {
  const body = consult.body.trim()
  return [
    `- Round ${consult.round}, ${consult.who}${consult.picked ? ` (${consult.picked})` : ''}, was asked:`,
    '',
    ...quoted(excerpt(consult.question.trim(), 1500)).map((line) => `  ${line}`),
    '',
    `  ${consult.who} answered: ${consult.subject ? `**${consult.subject.trim()}**` : 'no answer yet'}`,
    ...(body ? ['', ...quoted(excerpt(body)).map((line) => `  ${line}`), ''] : [])
  ]
}

function codeLines(code: ConsultContext['code']): string[] {
  if ('reason' in code) return [`- git could not read the task's worktree (${code.reason}). Read it yourself: \`git status\`, \`git diff\`, and the new files.`]
  const range = code.base ? `${code.base}...HEAD` : null
  return [
    `- You start in the asking task's worktree: \`${code.worktree}\`, on ${code.branch ? `\`${code.branch}\`` : 'a detached HEAD'}${code.base ? `, made from \`${code.base}\`` : ''}.`,
    '- `git status --short`:',
    ...fenced(code.status),
    ...(range ? [`- \`git diff --stat ${range}\` (committed on the task's branch):`, ...fenced(code.committed ?? '')] : ['- The task has no base branch the board knows, so there is no committed range to show.']),
    '- `git diff --stat HEAD` (not committed yet):',
    ...fenced(code.uncommitted),
    `- Read the diff itself there: ${range ? `\`git diff ${range}\` for what is committed, ` : ''}\`git diff\` for what is not, and the new files, which \`git diff\` does not show. Nobody commits for a consult.`
  ]
}

/**
 * A read-only consult spec: the consultant's prompts, then the worker's text, and the task's whole picture built as a
 * review spec is (its spec's path with the acceptance criteria, the review lines, earlier reports, reviews and
 * consults, and the code), then how to answer: a verdict first. `**Consults:**` links it to the card, like a review's
 * `**Reviews:**` line; `**Picked:**` says how the board picked the teammate; `n` keeps its title unique.
 */
export async function createConsultSpec(
  teamFolder: string,
  config: TeamConfig,
  target: ConsultTarget,
  consultantId: string,
  question: string,
  n: number,
  context: ConsultContext
): Promise<{ key: string; specPath: string; title: string }> {
  const consultant = findAgent(consultantId, config.agents, config.renamed)
  if (!consultant) fail(`There is no agent "${consultantId}".`)
  const asker = config.agents.find((agent) => agent.id === target.asker)
  const askerName = asker?.name ?? target.asker
  const head = await promptHead(teamFolder, consultant as Agent)
  const base = cardSlug(target.name, config)
  const name = uniqueName(teamFolder, (consultant as Agent).id, `consult-${base}-r${target.round}-${n}`)
  const title = `Consult — ${target.title} (${askerName}, round ${target.round}, ${n})`
  // The consultant starts in the task's worktree, which has no team folder (it is gitignored): the path is absolute.
  const taskSpec = join(teamFolder, target.specFile)
  const none = (text: string) => [`- ${text}`]
  const lines = [
    `# Task: ${title}`,
    '',
    `**Priority:** ${target.priority === '-' ? 'P2' : target.priority}`,
    `**Consults:** ${target.specFile} (${target.round})`,
    `**Picked:** ${context.picked}`,
    '',
    '## Goal',
    `${askerName}${asker?.role ? ` (${asker.role})` : ''} asks you to settle one decision in the middle of their task, before they report. ` +
      `Give a verdict on the way they lean, so the decision is settled while the work is in progress. You advise; ${askerName} makes every change.`,
    '',
    '## Question',
    question.replace(/^---\s*$/gm, '***').replace(/^## /gm, '### '),
    '',
    '## Context',
    '### The task spec',
    `- Read it in full: \`${taskSpec}\` (read-only: it is in the team folder, outside your worktree; read it there, do not edit it). Orca task ${target.taskId}, round ${target.round}.`,
    ...(context.acceptance.trim() ? ['- Its acceptance criteria:', '', ...quoted(context.acceptance.trim()), ''] : none('It has no acceptance criteria section.')),
    '',
    '### Review lines',
    ...(context.reviewLines.length ? context.reviewLines.map((line) => `- ${line}`) : none('None: no change was requested yet.')),
    '',
    '### Earlier reports',
    ...(context.reports.length ? context.reports.flatMap((report) => reportItem(`Round ${report.round}, ${report.who}`, report)) : none('None: this is the first round.')),
    '',
    '### Reviews',
    ...(context.reviews.length ? context.reviews.flatMap((review) => reportItem(`Round ${review.round}, ${review.who}`, review)) : none('None yet.')),
    '',
    '### Earlier consults',
    ...(context.consults.length ? context.consults.flatMap(consultItem) : none('None.')),
    '',
    '### The code',
    ...codeLines(context.code),
    '',
    '## Scope',
    '- **Read-only:** do not edit files, run commands that change anything, commit or push. Reading, diffs and read-only commands are fine.',
    `- Answer only this decision. A consult is advice, not a review of the work: ${askerName} makes every change in their own session.`,
    '',
    '## Evidence & reporting',
    '- Answer with the verdict first, in the review\'s words:',
    `  - **approve:** ${askerName}'s leaning is right; the decision is settled.`,
    '  - **approve with changes:** the leaning is right with the changes you name; once they are applied, the decision is settled.',
    '  - **request changes:** another way is better: say which and why.',
    `- Then the recommendation, the reasons, the risks, and what ${askerName} should check.`,
    `- ${REPORT_FILE_RULE}`,
    `- ${STOP_PROCESSES_RULE}`,
    `- Do not edit files. Finish with worker_done, outcome succeeded: the verdict in the subject (for example "Approve: keep the port in config"), the whole answer in \`--body\`. The board passes it to ${askerName}, and the task's reviewer sees it.`,
    ''
  ]
  await writeSpecWhole(join(teamFolder, 'tasks', `${name}.md`), joinSpec(head, lines.join('\n')))
  return { key: `spec:${name}`, specPath: join(teamFolder, 'tasks', `${name}.md`), title }
}

/** The most of a consultant's answer one reply carries: Orca takes it as a command-line argument. */
export const CONSULT_ANSWER_LIMIT = 20_000

/** The longest update a steer note carries itself, for the same command line: a longer one is kept as a file the note names. */
export const STEER_NOTE_LIMIT = CONSULT_ANSWER_LIMIT

/** Where a consult's whole answer is kept when a reply cannot carry it: state/consult-answers/<consult spec>.md. */
export const consultAnswerFile = (teamFolder: string, key: string) => join(teamFolder, 'state', 'consult-answers', `${specPathOf(teamFolder, key).name}.md`)

/** A Done card's cleanup: the whole answers kept for its consults go. Returns how many files were removed. */
export async function removeConsultAnswers(teamFolder: string, config: TeamConfig, specFile: string): Promise<number> {
  let removed = 0
  for (const spec of await consultSpecsOf(teamFolder, config, specFile)) {
    const file = consultAnswerFile(teamFolder, spec.key)
    if (!existsSync(file)) continue
    await rm(file, { force: true })
    removed += 1
  }
  return removed
}

/**
 * The answer a consulting worker gets: the consultant's whole report. One too long for a reply is cut, and ends with
 * `fullPath`, the file that keeps it whole.
 */
export function consultAnswer(consultant: string, report: { subject?: string; body?: string; outcome?: string }, fullPath?: string | null): string {
  const body = (report.body ?? '').trim()
  const cut = body.length > CONSULT_ANSWER_LIMIT ? `${body.slice(0, CONSULT_ANSWER_LIMIT)}\n…${fullPath ? `\n\nThe whole answer is in \`${fullPath}\`.` : ''}` : body
  const lead = report.outcome === 'failed' ? `${consultant} could not fully answer your consult (read-only; nothing was committed):` : `${consultant} answers your consult (read-only; nothing was committed):`
  return [lead, report.subject ? `**${report.subject.trim()}**` : '', cut].filter(Boolean).join('\n\n')
}

/** A triage spec's `**Triages:**` line: the triaged card's spec file, and the round whose leftovers it triages. */
export const TRIAGES_LINE = /^\*\*Triages:\*\*\s*(tasks\/\S+\.md)(?:\s*\((?:round\s*)?(\d+)\))?/m

/** A triage spec on disk: its key, its text, the lead it belongs to, and the round it triages. */
export type TriageSpec = { key: string; text: string; lead: string | null; round: number }

/**
 * The triage specs in tasks/ whose `**Triages:**` line names this spec (after renames); `round` keeps one round's.
 * Read from disk, not the board, so a spec written by a start a reload cut off counts at once.
 */
export async function triageSpecsOf(teamFolder: string, config: TeamConfig, specFile: string, round?: number): Promise<TriageSpec[]> {
  const dir = join(teamFolder, 'tasks')
  const names = existsSync(dir) ? (await readdir(dir)).filter((name) => name.endsWith('.md')) : []
  const linked = reviewLink(teamFolder, config.renamed)
  const found: TriageSpec[] = []
  for (const file of names.sort()) {
    const text = await readFile(join(dir, file), 'utf8').catch(() => '')
    const match = TRIAGES_LINE.exec(aboveReview(text))
    if (!match || linked(match[1]) !== specFile) continue
    const triaged = Number(match[2] ?? 1)
    if (round !== undefined && triaged !== round) continue
    const name = file.slice(0, -3)
    const owner = specOwnerOf(name, config.agents.map((agent) => agent.id), config.renamed)
    found.push({ key: `spec:${name}`, text, lead: owner?.agent ?? null, round: triaged })
  }
  return found
}

/** The team folder's record of what was decided not to do: out-of-scope/<concept>.md, one file per concept. */
export const OUT_OF_SCOPE_DIR = 'out-of-scope'
const OUT_OF_SCOPE_FILE_LIMIT = 3000
const OUT_OF_SCOPE_TOTAL_LIMIT = 30_000

/** The out-of-scope record as a triage spec quotes it: each file's name and text (clipped), oldest name first. */
export async function readOutOfScope(teamFolder: string): Promise<Array<{ file: string; text: string }>> {
  const dir = join(teamFolder, OUT_OF_SCOPE_DIR)
  const names = existsSync(dir) ? (await readdir(dir)).filter((name) => name.endsWith('.md')).sort() : []
  const record: Array<{ file: string; text: string }> = []
  let total = 0
  for (const name of names) {
    const text = (await readFile(join(dir, name), 'utf8').catch(() => '')).replace(/\r\n/g, '\n').trim()
    const clipped = excerpt(text, OUT_OF_SCOPE_FILE_LIMIT)
    total += clipped.length
    // Past the limit the spec names the file only: the lead reads it there.
    record.push({ file: `${OUT_OF_SCOPE_DIR}/${name}`, text: total > OUT_OF_SCOPE_TOTAL_LIMIT ? '' : clipped })
  }
  return record
}

/**
 * A follow-up the person removed as not needed, as out-of-scope/ records it: its title, the lead's Why lines (none when
 * not found), and the card whose triage raised it with the lead.
 */
export type OutOfScopeNote = { title: string; why: FollowUpWhy[]; parent: string; lead: string }

/** The text of a follow-up's out-of-scope file: a later triage reads it and reports the same item as rejected before. */
export function outOfScopeText(note: OutOfScopeNote): string {
  const why = note.why.map((line) => `- ${whyText(line)}`)
  return [
    `# ${note.title}`,
    '',
    '**Decision:** Wontfix: the person removed this follow-up as not needed.',
    '',
    ...(why.length ? ['**Why:**', '', ...why, ''] : []),
    `**Raised by:** ${note.parent} (${note.lead}'s triage)`,
    ''
  ].join('\n')
}

/**
 * Writes a follow-up's out-of-scope file, out-of-scope/<concept>.md (the title's file-name form), and returns its path
 * in the team folder. An existing file is never overwritten: the next free numbered name (<concept>-2.md, ...) is used.
 */
export async function writeOutOfScope(teamFolder: string, note: OutOfScopeNote): Promise<string> {
  const dir = join(teamFolder, OUT_OF_SCOPE_DIR)
  await mkdir(dir, { recursive: true })
  const concept = slugify(note.title) || 'follow-up'
  for (let n = 1; ; n += 1) {
    const name = `${concept}${n === 1 ? '' : `-${n}`}.md`
    try {
      await writeFile(join(dir, name), outOfScopeText(note), { encoding: 'utf8', flag: 'wx' })
      return `${OUT_OF_SCOPE_DIR}/${name}`
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EEXIST') throw error
    }
  }
}

export type TriageTarget = { name: string; specFile: string; title: string; priority: Priority; worker: string; taskId: string | null; round: number }

/**
 * What the lead reads besides the items: the worker's latest report, the reviews of the card, the board's open cards
 * (to find duplicates), the out-of-scope record, and where the code is (to place an item, never to review it).
 */
export type TriageContext = {
  items: TriageEntry[]
  report: CardReport | null
  /**
   * The worker's full report file of `report`'s task, when the report named one: the triage names it (fullReportLine),
   * as a review spec does. Null or left out when the report named none.
   */
  fullReport?: FullReportRef | null
  reviews: CardReport[]
  openCards: Array<{ title: string; column: string; label: string }>
  outOfScope: Array<{ file: string; text: string }>
  code: { worktree: string | null; branch: string | null; base: string | null }
}

const OPEN_CARDS_SHOWN = 200

const LEFT_OVER_LABEL: Record<LeftOver['kind'], string> = { 'follow-up': 'follow-up', finding: 'advisory finding', changes: 'asked by the review' }

/** Where a triage item comes from: `<agent>, round <r>, <kind>`, each writer of a repeated item, `; ` between them. */
export function triageItemSource(sources: LeftOverSource[]): string {
  return sources.map((source) => `${source.who || 'the review'}, round ${source.round}, ${LEFT_OVER_LABEL[source.kind]}`).join('; ')
}

/**
 * The procedure every triage follows, whatever the lead's prompt says (after the triage idea of mattpocock/skills, in
 * the board's words): read every item and group them, then for each group a category, a check for work done or
 * planned and a check of the out-of-scope record, one outcome per group, and only then the tasks and records. A lead
 * that decided item by item would write a task before it saw the copy. Generic: no team or agent is named.
 */
export function triageProcedure(input: { inbox: string; guide: string; outOfScope: string; lead: string; title: string }): string[] {
  return [
    '1. **Read every item first, and group them.** Items about the same thing are one group, and so are items that would end in one task. An item like no other is a group of its own. Every item is in exactly one group.',
    '2. **For each group:**',
    '   - **Category:** bug (something the task or the code does wrong) or enhancement (something it could do better or also do).',
    "   - **Already done or already planned?** Search the code by concept, not by the items' wording, and the open cards above. Say where you found it (a path, or a card title). A group that a later round already did is a wontfix with `— already done: <where>`, and gets no out-of-scope record: the record is for rejections.",
    `   - **Rejected before?** Read the out-of-scope record above (\`${input.outOfScope}\`). A group it covers is a wontfix rejected before.`,
    '3. **One outcome per group:**',
    "   - **blocks:** it must be fixed before this task merges. Give the reason. The board sends it back to the worker by itself once per task, using no review round, and the fix is reviewed; a later blocking item waits for the person, who may send it back.",
    `   - **ready-for-agent:** a worker can do it alone. At step 4, write one task file for the group to \`${input.inbox}\` as \`${input.guide}\` says, with these three lines under its title, indented here only so the board does not read them from this spec:`,
    '',
    `         **From:** ${input.lead}`,
    '         **Start:** manual',
    `         **Follow-up of:** ${input.title}`,
    '',
    '     The brief says the current behaviour, the desired behaviour, the acceptance criteria and what is out of scope. It describes behaviour and interfaces, names files by their path from the repository root as hints only, and never names line numbers, so it stays true while the code changes. Its card waits in Backlog until the person starts it.',
    "   - **ready-for-human:** you cannot write the task without the person: a choice of behaviour or of a rule, a team setting, or an access only the person has. Write no task: give the question.",
    '   - **needs-info:** information the code and the task do not hold. Write no task: give the specific question.',
    "   - **Ask only when you cannot write a task without the person.** A group you can write a task for is ready-for-agent: its card waits for the person's Start anyway, so asking about it would ask twice. Never ask the person to confirm a task. The person answers each question through the board, and you act on the answer in a run of its own.",
    `   - **wontfix:** not worth doing. At step 4, create or extend \`${input.outOfScope}/<concept>.md\`, one file per concept (a short lowercase name such as \`retry-on-timeout\`): the decision, the reason, and the tasks that raised it (add this task's title). A later triage reads it there. Create or extend no record for a group that is already done.`,
    '4. **Only when every group is decided,** write the task files and the out-of-scope records: one task at most per group.',
    '5. Read the diff only to place an item (where it is, whether it is done), never to review the change again: the review is the only code review.'
  ]
}

/**
 * A read-only triage spec for the team's lead: the lead's prompts, then the items an approved round leaves over, the
 * worker's report and the reviews, the board's open cards, the out-of-scope record, the procedure and the report
 * format. `**Triages:**` links it to the card, like a review's `**Reviews:**` line. It never asks for a code review.
 */
export async function createTriageSpec(teamFolder: string, config: TeamConfig, target: TriageTarget, leadId: string, context: TriageContext): Promise<{ key: string; specPath: string; title: string }> {
  const lead = findAgent(leadId, config.agents, config.renamed)
  if (!lead) fail(`There is no agent "${leadId}".`)
  const worker = config.agents.find((agent) => agent.id === target.worker)
  const workerName = worker?.name ?? target.worker
  const head = await promptHead(teamFolder, lead as Agent)
  const base = cardSlug(target.name, config)
  const name = uniqueName(teamFolder, (lead as Agent).id, `triage-${base}-r${target.round}`)
  const title = `Triage — ${target.title} (round ${target.round})`
  // The lead starts in the task's worktree, which has no team folder (it is gitignored): every path is absolute.
  const taskSpec = join(teamFolder, target.specFile)
  const inbox = join(teamFolder, INBOX_DIR)
  const outOfScope = join(teamFolder, OUT_OF_SCOPE_DIR)
  const none = (text: string) => [`- ${text}`]
  const open = context.openCards.slice(0, OPEN_CARDS_SHOWN)
  const lines = [
    `# Task: ${title}`,
    '',
    `**Priority:** ${target.priority === '-' ? 'P2' : target.priority}`,
    `**Triages:** ${target.specFile} (round ${target.round})`,
    '',
    '## Goal',
    `The review of round ${target.round} of "${target.title}" approves. As the team's lead, triage what the task leaves over: group the items below, and give each group exactly one outcome. ` +
      'You do not review the code again: the review is the only code review. Then the person decides the card.',
    '',
    '## Items',
    'What every round of the task leaves over, each once: the follow-ups of every round, and what this round\'s review leaves. Each item names who wrote it, in which round and as what; an item written again word for word names each of its writers.',
    '',
    ...context.items.map((item, index) => `${index + 1}. (${triageItemSource(item.sources)}) ${item.text.replace(/\n+/g, ' ')}`),
    '',
    '## Context',
    '### The task',
    `- Its spec: \`${taskSpec}\` (read-only: it is in the team folder, outside your worktree; read it there, do not edit it).`,
    `- Worker: ${workerName}${worker?.role ? ` (${worker.role})` : ''}${target.taskId ? `; Orca task ${target.taskId}` : ''}.`,
    ...(context.report
      ? [...reportItem(`${workerName}'s latest report (round ${context.report.round})`, context.report), ...fullReportLine(context.fullReport)]
      : none(`${workerName} left no report.`)),
    '',
    '### Reviews',
    ...(context.reviews.length ? context.reviews.flatMap((review) => reportItem(`Round ${review.round}, ${review.who}`, review)) : none('None.')),
    '',
    '### Open cards on the board',
    'Search these for an item that is already planned (column · state · title):',
    '',
    ...(open.length ? open.map((card) => `- ${card.column} · ${card.label} · ${card.title.replace(/\n+/g, ' ')}`) : none('None.')),
    ...(context.openCards.length > open.length ? [`- … and ${context.openCards.length - open.length} more: \`orchestra-board tasks\` lists them all.`] : []),
    '',
    '### Rejected before',
    `The out-of-scope record, \`${outOfScope}\`, one file per concept:`,
    '',
    ...(context.outOfScope.length
      ? context.outOfScope.flatMap((entry) => (entry.text ? [`- \`${entry.file}\`:`, '', ...quoted(entry.text).map((line) => `  ${line}`), ''] : [`- \`${entry.file}\` (read it there)`]))
      : none('Empty: nothing was rejected before.')),
    '',
    '### The code',
    context.code.worktree
      ? `- You start in the task's worktree, \`${context.code.worktree}\`${context.code.branch ? `, on \`${context.code.branch}\`` : ''}${context.code.base ? `, made from \`${context.code.base}\`` : ''}.`
      : "- You start in the task's worktree.",
    `- ${context.code.base && context.code.branch ? `\`git diff ${context.code.base}...${context.code.branch}\` is the change. ` : ''}Read it only to place an item.`,
    '',
    '## Procedure',
    ...triageProcedure({ inbox, guide: join(teamFolder, GUIDE_FILE), outOfScope, lead: (lead as Agent).id, title: target.title }),
    '',
    '## Scope',
    "- **Read-only in the worktree:** change no code, run nothing that changes the repository, commit nothing, push nothing. The task's branch and its worktree stay exactly as they are.",
    `- You write only in the team folder: task files to \`${inbox}\`, and the record in \`${outOfScope}\`.`,
    '- Do not review the code and do not start or ask teammates. Do not edit the task spec or tasks/.',
    '',
    '## Evidence & reporting',
    `- ${LONG_CHECKS_RULE}`,
    `- ${REPORT_FILE_RULE}`,
    `- ${STOP_PROCESSES_RULE}`,
    '- Finish with worker_done, outcome succeeded, the counts of groups in the subject (for example "Triaged: 1 task, 1 wontfix, 1 question"). In `--body`, one line per group, never per item, in the board\'s format, which the board reads:',
    '',
    '      - [<outcome>] <the thing, in a few words> (items <n>, <n>) — <the reason, the question or the detail>',
    '',
    '  Every line names its items: `(items 1, 3)`, or `(item 2)` for a group of one. Every item is on exactly one line. `<outcome>` is one of blocks, ready-for-agent, ready-for-human, needs-info, wontfix. A ready-for-agent line ends with `— task: <the exact title of the task you wrote>`. A ready-for-human or needs-info line gives the question as its detail, and may end with `— recommends: <the answer you recommend>`, which the person sees beside the question. A wontfix the record already held ends with `— rejected before: out-of-scope/<concept>.md`; one a later round already did, with `— already done: <where>`. Add the category and where you looked to the detail. The board shows who raised each group\'s items: do not write it.',
    ''
  ]
  await writeSpecWhole(join(teamFolder, 'tasks', `${name}.md`), joinSpec(head, lines.join('\n')))
  return { key: `spec:${name}`, specPath: join(teamFolder, 'tasks', `${name}.md`), title }
}

export type AnswerTarget = { name: string; specFile: string; title: string; priority: Priority; worker: string }

/** What the lead reads besides the answer: the board's open cards, the out-of-scope record and where it starts. */
export type AnswerContext = {
  question: { n: number; text: string; thing: string; recommends: string | null; line: string }
  answer: string
  openCards: Array<{ title: string; column: string; label: string }>
  outOfScope: Array<{ file: string; text: string }>
  /** Where the lead starts: the task's worktree, or the team's checkout once the worktree is gone. */
  code: { path: string | null; checkout: boolean }
}

/**
 * A read-only spec for the team's lead on the person's answer to one of its questions: the question as the triage
 * asked it, the lead's recommendation, the answer, the board's open cards and the out-of-scope record, and one outcome
 * to report (ready-for-agent, wontfix, for-you or none). `**Answers:**` links it to the card, as a triage's line does.
 */
export async function createAnswerSpec(teamFolder: string, config: TeamConfig, target: AnswerTarget, leadId: string, context: AnswerContext): Promise<{ key: string; specPath: string; title: string }> {
  const lead = findAgent(leadId, config.agents, config.renamed)
  if (!lead) fail(`There is no agent "${leadId}".`)
  const head = await promptHead(teamFolder, lead as Agent)
  const base = cardSlug(target.name, config)
  const { n } = context.question
  const name = uniqueName(teamFolder, (lead as Agent).id, `answer-${base}-q${n}`)
  const title = `Answer — ${target.title} (question ${n})`
  const inbox = join(teamFolder, INBOX_DIR)
  const outOfScope = join(teamFolder, OUT_OF_SCOPE_DIR)
  const none = (text: string) => [`- ${text}`]
  const open = context.openCards.slice(0, OPEN_CARDS_SHOWN)
  const oneLine = (text: string) => text.replace(/\s*\n+\s*/g, ' ').trim()
  const lines = [
    `# Task: ${title}`,
    '',
    `**Priority:** ${target.priority === '-' ? 'P2' : target.priority}`,
    `**Answers:** ${target.specFile} (question ${n})`,
    '',
    '## Goal',
    `Your triage of "${target.title}" asked the person a question, and the person answered it. Act on the answer once, with exactly one outcome: write the task it calls for, record a wontfix, name an action only the person can take, or say there is nothing to do. ` +
      'You do not review the code, and you do not ask the person again.',
    '',
    '## The question',
    `- Question ${n}: ${oneLine(context.question.text)}`,
    `- About: ${oneLine(context.question.thing)}`,
    `- Your recommendation: ${context.question.recommends ? oneLine(context.question.recommends) : 'none was given.'}`,
    `- The triage line it came from: \`${oneLine(context.question.line).replace(/`/g, "'")}\``,
    '',
    "## The person's answer",
    'As the person gave it. It is their decision: follow it.',
    '',
    ...quoted(context.answer.replace(/\r\n/g, '\n').trim()),
    '',
    '## Context',
    '### The task',
    `- Its spec: \`${join(teamFolder, target.specFile)}\` (read-only: it is in the team folder; read it there, do not edit it).`,
    '',
    '### Open cards on the board',
    'Search these for a task that is already planned (column · state · title):',
    '',
    ...(open.length ? open.map((card) => `- ${card.column} · ${card.label} · ${card.title.replace(/\n+/g, ' ')}`) : none('None.')),
    ...(context.openCards.length > open.length ? [`- … and ${context.openCards.length - open.length} more: \`orchestra-board tasks\` lists them all.`] : []),
    '',
    '### Rejected before',
    `The out-of-scope record, \`${outOfScope}\`, one file per concept:`,
    '',
    ...(context.outOfScope.length
      ? context.outOfScope.flatMap((entry) => (entry.text ? [`- \`${entry.file}\`:`, '', ...quoted(entry.text).map((line) => `  ${line}`), ''] : [`- \`${entry.file}\` (read it there)`]))
      : none('Empty: nothing was rejected before.')),
    '',
    '### The code',
    context.code.checkout
      ? `- You start in the team's checkout${context.code.path ? `, \`${context.code.path}\`` : ''}: the task's worktree is gone.`
      : `- You start in the task's worktree${context.code.path ? `, \`${context.code.path}\`` : ''}.`,
    '- Read the code only to place the answer (where a change would go, whether it is done), never to review it.',
    '',
    '## Procedure',
    '1. Read the answer against the question and the task. Search the code by concept, and the open cards above, for work that is done or planned already.',
    '2. Give exactly one outcome:',
    `   - **ready-for-agent:** the answer calls for work a worker can do alone. Write one task file to \`${inbox}\` as \`${join(teamFolder, GUIDE_FILE)}\` says, with these three lines under its title, indented here only so the board does not read them from this spec:`,
    '',
    `         **From:** ${(lead as Agent).id}`,
    '         **Start:** manual',
    `         **Follow-up of:** ${target.title}`,
    '',
    "     The brief says the current behaviour, the desired behaviour, the acceptance criteria and what is out of scope, with the person's answer as the decision it follows. Its card waits in Backlog until the person starts it.",
    `   - **wontfix:** the answer says not to do it. Create or extend \`${outOfScope}/<concept>.md\`, one file per concept: the decision, the reason (the person's answer) and the task that raised it (add this task's title).`,
    '   - **for-you:** what is left is an action only the person can take, such as a team setting or an access. Never take it yourself: name it, so the person can. When it is due only after another task is done, name that task.',
    '   - **none:** nothing is left to do (the answer settles it, or the work is done or planned already). Say why, and where you looked.',
    '',
    '## Scope',
    '- **Read-only where you start:** change no code, run nothing that changes the repository, commit nothing, push nothing.',
    `- You write only in the team folder: a task file to \`${inbox}\`, or the record in \`${outOfScope}\`.`,
    '- Do not ask the person or teammates, and do not edit the task spec or tasks/.',
    '',
    '## Evidence & reporting',
    `- ${LONG_CHECKS_RULE}`,
    `- ${REPORT_FILE_RULE}`,
    `- ${STOP_PROCESSES_RULE}`,
    '- Finish with worker_done, outcome succeeded, the outcome in the subject (for example "Answer: 1 task"). In `--body`, exactly one line in the board\'s format, which the board reads:',
    '',
    '      - [<outcome>] <the thing, in a few words> — <the detail>',
    '',
    '  `<outcome>` is one of ready-for-agent, wontfix, for-you, none. A ready-for-agent line ends with `— task: <the exact title of the task you wrote>`. A wontfix line ends with `— record: out-of-scope/<concept>.md`. A for-you line gives the action as its detail, and may end with `— after: <the exact title of the task it waits for>`. A none line gives the reason.',
    ''
  ]
  await writeSpecWhole(join(teamFolder, 'tasks', `${name}.md`), joinSpec(head, lines.join('\n')))
  return { key: `spec:${name}`, specPath: join(teamFolder, 'tasks', `${name}.md`), title }
}

/** A row of `orca orchestration worker-list`: a Dispatch, its task and its terminal. A context-only Dispatch has no terminal. */
export type WorkerRow = { dispatchId?: string; taskId?: string; terminal?: string | null; terminalState?: string; workspace?: string; state?: string }

/** Pages of `worker-list` read at most, 100 workers each. */
const WORKER_LIST_MAX_PAGES = 50

async function workerPages(orca: OrcaCall, scope: string[]): Promise<{ rows: WorkerRow[]; source: string | null }> {
  const rows: WorkerRow[] = []
  let source: string | null = null
  let cursor: string | null | undefined
  for (let page = 0; page < WORKER_LIST_MAX_PAGES; page++) {
    const args = ['orchestration', 'worker-list', '--limit', '100', ...scope, ...(cursor ? ['--cursor', cursor] : [])]
    const result = (await orca(args)) as { workers?: WorkerRow[]; scope?: { source?: string }; nextCursor?: string | null } | null
    rows.push(...(Array.isArray(result?.workers) ? result.workers : []))
    source ??= result?.scope?.source ?? null
    cursor = result?.nextCursor
    if (!cursor) return { rows, source }
  }
  throw new Error(`Orca's worker list did not end within ${WORKER_LIST_MAX_PAGES} pages.`)
}

/**
 * Every supervised worker in every Run: the board's, and the ones a lead agent started from its own session. Without
 * `--run` Orca lists every Run unless the call is bound to one (`scope.source`); then the board lists each Run.
 */
export async function listAllWorkers(orca: OrcaCall): Promise<WorkerRow[]> {
  const first = await workerPages(orca, [])
  if (first.source === 'all') return first.rows
  const { runs, complete } = await readAllRuns(orca)
  if (!complete) throw new Error("Orca's Run list did not end, so the board cannot find every session of the task.")
  const rows: WorkerRow[] = []
  for (const run of runs) if (run.id) rows.push(...(await workerPages(orca, ['--run', run.id])).rows)
  return rows
}

/**
 * The workers of these tasks whose terminal Orca has not released yet, one per Dispatch. A session that continued in a
 * later Dispatch's terminal (a rework or a review in the same terminal) is not one: Orca moves the terminal to the later
 * Dispatch and lists the earlier one as `retained`. Only a Dispatch that owns its terminal reads anything but `retained`,
 * so a `retained` row is moved when another Dispatch's row on the same terminal reads something else. When every row on
 * a terminal reads `retained`, the list cannot tell the owner, so all stay open and worker-release tells them apart.
 */
export function openSessions(rows: WorkerRow[], taskIds: Iterable<string>): WorkerRow[] {
  const tasks = new Set(taskIds)
  const seen = new Set<string>()
  const owners = new Map<string, Set<string>>()
  for (const row of rows) {
    if (!row.terminal || !row.dispatchId || !row.terminalState || row.terminalState === 'retained') continue
    owners.set(row.terminal, (owners.get(row.terminal) ?? new Set()).add(row.dispatchId))
  }
  const moved = (row: WorkerRow) => [...(owners.get(row.terminal as string) ?? [])].some((owner) => owner !== row.dispatchId)
  return rows.filter((row) => {
    if (!row.dispatchId || !row.terminal || !row.terminalState || row.terminalState === 'released') return false
    if (row.terminalState === 'retained' && moved(row)) return false
    if (!tasks.has(row.taskId ?? '') || seen.has(row.dispatchId)) return false
    seen.add(row.dispatchId)
    return true
  })
}

/**
 * git on a folder, run from a neutral folder (see uncommittedFiles). A failure carries git's exit code in `code`.
 * `env` adds variables to git's environment (the author of a commit Approve & merge makes).
 */
export type GitCall = (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<string>

/** gitCall with its own time limit: a worktree checkout or a merge in a large repository can take longer than a minute. */
export const gitCallWithin = (timeoutMs: number): GitCall => (args, cwd, env) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      ['--no-optional-locks', '-C', cwd, '-c', 'core.quotepath=off', ...args],
      { cwd: tmpdir(), env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' }, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (!error) return resolve(String(stdout))
        reject(Object.assign(new Error(String(stderr).trim() || String(stdout).trim() || error.message), { code: (error as NodeJS.ErrnoException).code }))
      }
    )
  })

export const gitCall: GitCall = gitCallWithin(60_000)

/** A git question answered by the exit code: 0 is yes, 1 is no, anything else is an error. */
async function gitAsks(git: GitCall, args: string[], cwd: string): Promise<boolean> {
  try {
    await git(args, cwd)
    return true
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false
    throw error
  }
}

export type Landing = { landed: true; how: 'merged' | 'applied' } | { landed: false; differs: string[] }

/**
 * The files `git apply --check` names in its errors, deduplicated, in git's order. Each failing file gets an
 * `error: <path>: <why>` line; `error: patch failed: <path>:<line>` comes before it and is skipped. No reason git
 * gives contains ": ", so the path is everything before the last one.
 */
export function applyErrorPaths(stderr: string): string[] {
  const paths: string[] = []
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith('error: ') || line.startsWith('error: patch failed: ')) continue
    const rest = line.slice('error: '.length)
    const cut = rest.lastIndexOf(': ')
    const path = cut > 0 ? rest.slice(0, cut) : ''
    if (path && !paths.includes(path)) paths.push(path)
  }
  return paths
}

/**
 * Whether a task branch has landed in the branch it was made from: that branch holds its commits
 * (`merge-base --is-ancestor`), or the branch's whole change since it left the base reverse-applies cleanly to the
 * base branch's checkout (`git apply --check --reverse`, which writes nothing). The second is how a reviewed branch
 * lands while that checkout holds uncommitted work (`git diff | git apply`). It still holds when parallel tasks
 * edited other parts of the same files, and git reads the checkout through its line-ending rules, so a CRLF
 * checkout counts. Without a checkout of the base only the first counts. `differs` names the files that do not.
 * The patch is written to a folder in `scratchDir` (the team folder's state/) and removed after the check.
 */
export async function branchLanding(
  git: GitCall,
  input: { repoRoot: string; branch: string; base: string; baseCheckout: string | null; scratchDir: string }
): Promise<Landing> {
  const { repoRoot, branch, base, baseCheckout } = input
  if (await gitAsks(git, ['merge-base', '--is-ancestor', branch, base], repoRoot)) return { landed: true, how: 'merged' }
  if (!baseCheckout) return { landed: false, differs: [] }
  const fork = (await git(['merge-base', base, branch], repoRoot)).trim()
  // A plain patch, whatever diff settings the person has: no color, no external or textconv diff, a/ b/ prefixes.
  const patch = await git(
    ['diff', '--binary', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', fork, branch, '--'],
    repoRoot
  )
  if (!patch.trim()) return { landed: true, how: 'applied' }
  // GitCall has no stdin, so the patch goes through a file.
  await mkdir(input.scratchDir, { recursive: true })
  const dir = await mkdtemp(join(input.scratchDir, 'landing-'))
  try {
    const file = join(dir, 'task.patch')
    await writeFile(file, patch, 'utf8')
    await git(['apply', '--check', '--reverse', file], baseCheckout)
    return { landed: true, how: 'applied' }
  } catch (error) {
    // git ran and refused: not landed. git not running at all (a timeout, no git) is an error.
    if (typeof (error as { code?: unknown }).code !== 'number') throw error
    return { landed: false, differs: applyErrorPaths(errorText(error)) }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const bareBranch = (ref: string | null | undefined) => ref?.replace(/^refs\/heads\//, '') ?? ''

/**
 * The worktree of the branch the board made for a task (orchestra/...) in the team's repository: never the team's
 * checkout, nor the worktree of a branch the spec named that someone else made, nor another repository's worktree
 * whose branch has the same name. Null when there is none, or Orca does not say which repository the checkout is.
 */
export function findTaskWorktree(rows: WorktreeRow[], repoRoot: string, branch: string | null): WorktreeRow | null {
  const name = safeBranch(branch)
  if (!name?.startsWith(TASK_BRANCH_PREFIX)) return null
  const home = rows.find((row) => row.path && samePath(row.path, repoRoot))
  if (!home?.repoId) return null
  return rows.find((row) => row.id && row.path && row.repoId === home.repoId && bareBranch(row.branch) === name && !samePath(row.path, repoRoot)) ?? null
}

/** The folder of a worker's `workspace` (`<repoId>::<path>`). */
const workspacePath = (workspace: string) => {
  const at = workspace.indexOf('::')
  return at < 0 ? workspace : workspace.slice(at + 2)
}

/** A terminal with no agent in it that printed something this recently may be running a command. */
export const ACTIVE_SHELL_MS = 10 * 60_000

/**
 * What is open in a worktree that is not the card's. `sessions`: another task's worker whose terminal Orca has not
 * released (another card's agent on the same branch, a lead's worker), and a terminal there with an agent running in
 * it that is not one of the card's workers (a person's agent session). `activeShells`: a terminal with no agent in it
 * that printed something in the last ACTIVE_SHELL_MS (a dev server, a script). Any other terminal with no agent does
 * not count: Orca opens one in every worktree and stops it with the worktree.
 */
export function otherSessionsIn(
  workers: WorkerRow[],
  terminals: TerminalRow[],
  path: string,
  taskIds: Iterable<string>,
  now = Date.now()
): { sessions: string[]; activeShells: string[] } {
  const own = new Set(taskIds)
  const ownTerminals = new Set(workers.filter((row) => own.has(row.taskId ?? '') && row.terminal).map((row) => row.terminal as string))
  const others = workers
    .filter((row) => row.terminal && row.terminalState !== 'released' && !own.has(row.taskId ?? '') && row.workspace && samePath(workspacePath(row.workspace), path))
    .map((row) => `${row.taskId ?? 'a task'}'s worker ${row.dispatchId ?? row.terminal}`)
  const here = terminals.filter((row) => !row.orphaned && row.worktreePath && samePath(row.worktreePath, path) && !ownTerminals.has(row.handle ?? ''))
  const agents = here.filter((row) => row.agentIdentity).map((row) => `${row.agentIdentity} in "${row.title || row.handle}"`)
  const activeShells = here
    .filter((row) => !row.agentIdentity && (row.lastOutputAt ?? 0) > now - ACTIVE_SHELL_MS)
    .map((row) => `"${row.title || row.handle}"`)
  return { sessions: [...new Set([...others, ...agents])], activeShells }
}

/** Up to `CHECKOUT_FILES_IN_LINE` cleanup paths by name, then how many more. */
function namedFiles(files: string[]): string {
  const shown = files.slice(0, CHECKOUT_FILES_IN_LINE)
  const more = files.length > CHECKOUT_FILES_IN_LINE ? ` and ${files.length - CHECKOUT_FILES_IN_LINE} more` : ''
  return `${shown.join(', ')}${more}`
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export async function worktreeRows(orca: OrcaCall): Promise<WorktreeRow[]> {
  const list = (await orca(['worktree', 'list'])) as { worktrees?: WorktreeRow[] } | null
  return Array.isArray(list?.worktrees) ? list.worktrees : []
}

async function terminalRows(orca: OrcaCall): Promise<TerminalRow[]> {
  const list = (await orca(['terminal', 'list'])) as { terminals?: TerminalRow[] } | null
  return Array.isArray(list?.terminals) ? list.terminals : []
}

/** The orca CLI and git, as cleanUpTaskResult calls them; `now` is the clock the active-shell rule reads. */
export type CleanupDeps = { orca: OrcaCall; git: GitCall; now?: () => number }

/**
 * `taskIds`: every Orca task of the card (each round's work and each review), in any Run. `branch`: the spec's
 * `**Branch:**` line. `merged` also removes the task's worktree and branch once the branch has landed.
 * `teamFolder`: its state/ holds the landing check's patch while it runs. `saveHistory` keeps the card's commits
 * (state/history/) and runs just before the branch may be deleted; when it throws, nothing is removed.
 */
export type CleanupInput = {
  repoRoot: string
  teamFolder: string
  taskIds: string[]
  branch: string | null
  merged: boolean
  saveHistory: (branch: string) => Promise<unknown>
}

/** `orca worktree rm` gets this long, well inside the editor's 110 s request that runs the move. */
const WORKTREE_RM_TIMEOUT_MS = 60_000

/**
 * What a Done card leaves behind: its sessions are closed (`worker-release`), and on Merged its worktree is removed
 * with its branch (`orca worktree rm --delete-branch`) once the branch has landed in the branch it was made from,
 * the worktree holds no uncommitted change and no session of anyone else is open in it. Returns what was done and
 * what was kept, and why: a sentence, and the same part by part (sessions, worktree, branch) for the Merge section's
 * Cleanup step.
 */
export async function cleanUpTaskResult(deps: CleanupDeps, input: CleanupInput): Promise<{ message: string; result: CleanupResult }> {
  let workers: WorkerRow[] | null = null
  let listError = ''
  if (input.taskIds.length || input.merged) {
    try {
      workers = await listAllWorkers(deps.orca)
    } catch (error) {
      listError = errorText(error)
    }
  }
  const sessions = input.taskIds.length ? await releaseSessions(deps.orca, input.taskIds, workers, listError) : { text: '', allClosed: true, result: NO_SESSIONS, noTerminal: [] }
  // Remembered so Left over stops counting them: Orca holds no terminal to release again. A record that cannot be
  // written only means the next read counts them once more, so it never fails the cleanup.
  if (sessions.noTerminal.length) await recordNoTerminalSessions(input.teamFolder, sessions.noTerminal).catch(() => undefined)
  const landed = input.merged ? await removeLanded(deps, input, { allClosed: sessions.allClosed, workers }) : NOT_REMOVED
  return {
    message: [sessions.text, landed.text].filter(Boolean).join(' '),
    result: { sessions: sessions.result, worktree: landed.worktree, branch: landed.branch }
  }
}

const NO_SESSIONS: CleanupResult['sessions'] = { closed: 0, moved: 0, kept: [], error: null }
const part = (state: CleanupPart['state'], reason: string, detail = reason): CleanupPart => ({ state, reason, detail })
/** What removeLanded said, and what it did to the worktree and the branch. */
type Removal = { text: string; worktree: CleanupPart; branch: CleanupPart }
/** A cleanup that does not remove the worktree and the branch (Closed). */
const NOT_REMOVED: Removal = { text: '', worktree: part('none', ''), branch: part('none', '') }
/** Both kept for the same reason. */
const bothKept = (text: string, reason: string, detail = text): Removal => ({ text, worktree: part('kept', reason, detail), branch: part('kept', reason, detail) })

/** What worker-release says when it closed the terminal, is closing it, or had closed it already. */
const RELEASED = new Set(['released', 'already_released', 'release_pending'])

const noTerminalFile = (teamFolder: string) => join(teamFolder, 'state', 'no-terminal-sessions.json')

/** How many Dispatches state/no-terminal-sessions.json keeps: enough for the cards on the board, and a bound to the file. */
const NO_TERMINAL_MAX = 500

/**
 * The Dispatches whose release answered `no_owned_resource` (state/no-terminal-sessions.json): Orca holds no terminal
 * for them, now or before, so nothing was left to close and the board counts them as closed. A missing or broken file
 * reads as none: the record only spares a person a session counted again, so it never fails a read.
 */
export async function readNoTerminalSessions(teamFolder: string): Promise<Set<string>> {
  try {
    const parsed = JSON.parse((await readFile(noTerminalFile(teamFolder), 'utf8')).replace(/^﻿/, '')) as { sessions?: unknown }
    return new Set(Array.isArray(parsed.sessions) ? parsed.sessions.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

/** Counts open sessions once per terminal, omitting retained Dispatches Orca holds no terminal for. */
export async function countOpenSessions(rows: WorkerRow[], taskIds: Iterable<string>, teamFolder?: string): Promise<number> {
  const noTerminal = teamFolder ? await readNoTerminalSessions(teamFolder) : new Set<string>()
  const open = openSessions(rows, taskIds).filter((row) => !(row.terminalState === 'retained' && noTerminal.has(row.dispatchId as string)))
  return new Set(open.map((row) => row.terminal)).size
}

/**
 * Records the Dispatches a cleanup found with no terminal left, keeping the last NO_TERMINAL_MAX: their rows stay in
 * Orca's worker list as `retained`, so Left over would count them again on the next refresh.
 */
export async function recordNoTerminalSessions(teamFolder: string, dispatchIds: string[]): Promise<void> {
  if (!dispatchIds.length) return
  const file = noTerminalFile(teamFolder)
  await changeFile(file, async () => {
    const known = await readNoTerminalSessions(teamFolder)
    const added = dispatchIds.filter((id) => !known.has(id))
    if (!added.length) return
    await writeWhole(file, `${JSON.stringify({ sessions: [...known, ...added].slice(-NO_TERMINAL_MAX) }, null, 2)}\n`)
  })
}

/**
 * `allClosed` is false when a session may still be open: Orca kept one, one would not close, or the list was not read.
 * `noTerminal` names the Dispatches Orca holds no terminal for (`no_owned_resource`): those count as closed, since
 * there is nothing to close, and the caller may record them for the card's Left over.
 */
export async function releaseSessions(
  orca: OrcaCall,
  taskIds: string[],
  workers: WorkerRow[] | null,
  listError: string
): Promise<{ text: string; allClosed: boolean; result: CleanupResult['sessions']; noTerminal: string[] }> {
  if (!workers) {
    return { text: `The task's sessions stay open: Orca's worker list could not be read (${listError}).`, allClosed: false, result: { ...NO_SESSIONS, error: listError }, noTerminal: [] }
  }
  const open = openSessions(workers, taskIds)
  if (!open.length) return { text: 'No session of the task was open.', allClosed: true, result: NO_SESSIONS, noTerminal: [] }
  const kept: { dispatchId: string; reason: string }[] = []
  const failed: { dispatchId: string; reason: string }[] = []
  const movedIds: string[] = []
  const noTerminal: string[] = []
  for (const row of open) {
    const dispatchId = row.dispatchId as string
    try {
      const answer = (await orca(['orchestration', 'worker-release', '--dispatch', dispatchId])) as { state?: string; reason?: string } | null
      if (RELEASED.has(answer?.state ?? '')) continue
      // Its terminal belongs to a later Dispatch now; that one is released with its own row.
      if (answer?.state === 'retained' && answer.reason === 'ownership_transferred') {
        movedIds.push(dispatchId)
        continue
      }
      // Orca holds no terminal for this Dispatch, now or before: there is nothing for it to close, so it is closed.
      if (answer?.state === 'retained' && answer.reason === 'no_owned_resource') {
        noTerminal.push(dispatchId)
        continue
      }
      kept.push({ dispatchId, reason: [answer?.state ?? 'no state', answer?.reason].filter(Boolean).join(', ') })
    } catch (error) {
      failed.push({ dispatchId, reason: errorText(error) })
    }
  }
  const closed = open.length - kept.length - failed.length - movedIds.length
  // A session with no terminal left is already among the closed ones: the sentence says it in its own clause only.
  const released = closed - noTerminal.length
  const named = (rows: typeof kept) => rows.map((row) => `${row.dispatchId} (${row.reason})`).join(', ')
  const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`
  const text = [
    released ? `Closed ${released} ${released === 1 ? 'session' : 'sessions'} of the task.` : '',
    movedIds.length ? `${plural(movedIds.length, 'session had', 'sessions had')} moved to a later round.` : '',
    noTerminal.length ? `${plural(noTerminal.length, 'session had', 'sessions had')} no terminal left to close.` : '',
    kept.length ? `Orca kept open: ${named(kept)}.` : '',
    failed.length ? `Not closed: ${named(failed)}.` : ''
  ]
  return {
    text: text.filter(Boolean).join(' '),
    allClosed: !kept.length && !failed.length,
    result: { closed, moved: movedIds.length, ...(movedIds.length ? { movedIds } : {}), kept: [...kept, ...failed], error: null },
    noTerminal
  }
}

/**
 * Merged: removes the task's worktree and branch once the branch landed, nothing is uncommitted and no session is
 * left in it, the card's or anyone else's. `workers` is Orca's worker list, null when it could not be read. With no
 * worktree left (an earlier removal Orca finished after the board stopped waiting), a landed branch is deleted.
 */
async function removeLanded(deps: CleanupDeps, input: CleanupInput, sessions: { allClosed: boolean; workers: WorkerRow[] | null }): Promise<Removal> {
  const branch = safeBranch(input.branch)
  const scratchDir = join(input.teamFolder, 'state')
  try {
    const rows = await worktreeRows(deps.orca)
    const home = rows.find((row) => row.path && samePath(row.path, input.repoRoot))
    const homeBranch = bareBranch(home?.branch)
    if (!branch || branch === homeBranch) {
      const text = "It ran in the team's checkout, so there is no worktree to remove."
      return { text, worktree: part('none', "it ran in the team's checkout", text), branch: part('none', "it ran in the team's checkout", text) }
    }
    if (!branch.startsWith(TASK_BRANCH_PREFIX)) {
      return bothKept(`It ran in ${branch}, a branch the board did not make for it, so that worktree and branch stay.`, `${branch} is a branch the board did not make`)
    }
    const own = findTaskWorktree(rows, input.repoRoot, branch)
    if (!own) return await removeLeftBranch(deps.git, input, { branch, base: homeBranch || null, baseCheckout: home?.path ?? null, scratchDir })
    const path = own.path as string
    const base = safeBranch(bareBranch(own.baseRef)) ?? (homeBranch || null)
    if (!base) return bothKept(`Kept the worktree and the branch ${branch}: the board cannot tell which branch it was made from.`, 'the board cannot tell which branch it was made from')
    const baseCheckout = rows.find((row) => row.path && row.repoId === home?.repoId && bareBranch(row.branch) === base)?.path ?? null
    // A worktree whose files Orca already deleted holds nothing to lose, and git cannot run in its folder. A git
    // read that fails keeps it, with git's own reason, as this block's catch says.
    const changes = await worktreeUncommitted(deps.git, input.repoRoot, path, own.removalError ?? null)
    const landing = await branchLanding(deps.git, { repoRoot: input.repoRoot, branch, base, baseCheckout, scratchDir })
    // Each reason in full, for the sentence and the tooltip, and short, without the IDs of other sessions, for the line.
    const kept: { full: string; short: string }[] = []
    const keep = (full: string, short = full) => kept.push({ full, short })
    // Removing the worktree would stop an agent that may still be working in it.
    if (!sessions.workers) keep("Orca's worker list could not be read, so a session may be open in it")
    else {
      if (!sessions.allClosed) keep('a session of the task may still be open in it')
      const others = otherSessionsIn(sessions.workers, await terminalRows(deps.orca), path, input.taskIds, (deps.now ?? Date.now)())
      if (others.sessions.length) {
        const count = others.sessions.length
        keep(`a session that is not this card's is open in it (${others.sessions.join('; ')})`, count === 1 ? "a session that is not this card's is open in it" : `${count} sessions that are not this card's are open in it`)
      }
      if (others.activeShells.length) {
        const which = others.activeShells.join(', ')
        const what = others.activeShells.length === 1 ? 'a terminal in it' : 'terminals in it'
        keep(`${what} printed output in the last 10 minutes (${which}), so a command may be running there; Clean up can be tried again later`, `${what} printed output in the last 10 minutes`)
      }
    }
    if (changes.length) {
      const files = await checkoutFiles(path, changes, CHECKOUT_FILES_IN_LINE)
      keep(`its worktree has uncommitted changes (${checkoutFilesInLine(files, changes.length - files.length)})`)
    }
    if (!landing.landed) keep(notLanded(landing, base, baseCheckout))
    if (kept.length) {
      return bothKept(`Kept the worktree and the branch ${branch}: ${kept.map((entry) => entry.full).join('; ')}.`, kept.map((entry) => entry.short).join('; '))
    }
    const how = landedHow(landing, base)
    // The tip goes in the message: after an applied landing the base may hold the change only as uncommitted work,
    // so `git branch <name> <tip>` is how the branch comes back.
    const tip = await branchTip(deps.git, input.repoRoot, branch)
    // `--delete-branch` may delete it, so the card's history is saved first; without it, nothing is removed.
    try {
      await input.saveHistory(branch)
    } catch (error) {
      const why = `the card's commits could not be saved to its history first (${errorText(error)})`
      return bothKept(`Kept the worktree and the branch ${branch}: ${why}.`, why)
    }
    // With Orca's removal half done, git's own clean check counts the files Orca deleted as changes and refuses; the
    // board has already made the checks that matter, so its retry forces past them.
    const force = own.removalError ? ['--force'] : []
    let failed: unknown = null
    try {
      await deps.orca(['worktree', 'rm', '--worktree', `id:${own.id}`, '--delete-branch', ...force], WORKTREE_RM_TIMEOUT_MS)
    } catch (error) {
      failed = error
    }
    // Orca deletes the files of a worktree whose folder another program holds open, and keeps it in its list with
    // why; the removal finishes on a later Clean up, once that program is closed.
    const held = await removalError(deps.orca, own, failed !== null)
    if (held) return heldOpen(branch, held, tip)
    if (failed !== null) {
      // Orca keeps removing after the CLI stops waiting, so a failed call does not prove the worktree is still there.
      const text =
        `The worktree of ${branch} was not removed: ${errorText(failed)}. Orca may still be removing it; ` +
        `\`orca worktree show --worktree id:${own.id}\` says whether it did. The branch is at ${tip}.`
      return { text, worktree: part('kept', `not removed (${errorText(failed)}); Orca may still be removing it`, text), branch: part('kept', `the worktree was not removed; it is at ${tip}`, text) }
    }
    return await deleteBranch(deps.git, input.repoRoot, branch, tip, how)
  } catch (error) {
    const text = `The worktree${branch ? ` of ${branch}` : ''} was not removed: ${errorText(error)}`
    return bothKept(text, `not removed (${errorText(error)})`)
  }
}

/**
 * Whether `path` is still a git worktree of the repository, read from the repository (`git worktree list`), never
 * from inside the folder. Not when git marks it prunable (its `.git` link is gone: Orca deleted its files but not the
 * folder), nor when git no longer lists it and the folder has no `.git`.
 */
async function isGitWorktree(git: GitCall, repoRoot: string, path: string): Promise<boolean> {
  const listing = await git(['worktree', 'list', '--porcelain'], repoRoot)
  for (const entry of listing.split(/\r?\n\r?\n/)) {
    const lines = entry.split(/\r?\n/)
    const head = lines.find((line) => line.startsWith('worktree '))
    if (head && samePath(head.slice('worktree '.length), path)) return !lines.some((line) => line === 'prunable' || line.startsWith('prunable '))
  }
  return existsSync(join(path, '.git'))
}

/**
 * The uncommitted files removing `path` would lose, each with its kind, as the cleanup reads them.
 *
 * With `removalError` on the worktree's Orca row, Orca deleted part of the worktree, so a tracked file it deleted
 * with nothing staged for it (` D`) is its own work, not a change: it is left out. Git reads the ignore rules from
 * the `.gitignore` files in the folder, which Orca deleted too, so a file the branch ignores reads as untracked
 * (`??`) and would keep a worktree that a healthy one lets go. When such a file and a deleted `.gitignore` are both
 * listed, the rules are read again (ignoredUntracked): git takes the deleted `.gitignore` files from the worktree's
 * index, nested ones too, and the others from the folder, and the untracked file it then leaves out is not counted
 * either. Every other entry counts, an untracked file that no rule ignores included. Empty when the folder is no
 * longer a git worktree (Orca deleted its files); rejects with git's reason when git could not tell.
 */
async function worktreeUncommitted(git: GitCall, repoRoot: string, path: string, removalError: string | null): Promise<UncommittedEntry[]> {
  if (!(await isGitWorktree(git, repoRoot, path))) return []
  const entries = statusEntries(await git(['status', '--porcelain', '-z', '--untracked-files=all'], path))
  if (!removalError) return withKinds(entries)
  const deletedIgnores = entries.filter((entry) => entry.status === ' D' && basename(entry.path) === '.gitignore').map((entry) => entry.path)
  const untracked = entries.filter((entry) => entry.status === '??').map((entry) => entry.path)
  const ignored = deletedIgnores.length && untracked.length ? new Set(await ignoredUntracked(git, path, deletedIgnores, untracked)) : new Set<string>()
  return withKinds(entries.filter((entry) => !(entry.status === ' D') && !(entry.status === '??' && ignored.has(entry.path))))
}

/**
 * Which of `untracked` the branch's own `.gitignore` files ignore, one of them among `deleted` (the files Orca deleted
 * with nothing staged, which the index still holds). Git reads those from a copy of the worktree's index outside it,
 * with their entries marked skip-worktree, and lists the untracked files once more; a file the second listing leaves
 * out is ignored. The worktree's folder and index are not written, and the copy is removed after the read, also when
 * git fails. Rejects with git's reason when git could not tell.
 */
async function ignoredUntracked(git: GitCall, path: string, deleted: string[], untracked: string[]): Promise<string[]> {
  const gitDir = (await git(['rev-parse', '--absolute-git-dir'], path)).trim()
  const dir = await mkdtemp(join(tmpdir(), 'orchestra-ignore-'))
  try {
    const index = join(dir, 'index')
    await copyFile(join(gitDir, 'index'), index)
    const env = { GIT_INDEX_FILE: index }
    await git(['update-index', '--skip-worktree', '--', ...deleted], path, env)
    const listed = new Set(
      statusEntries(await git(['status', '--porcelain', '-z', '--untracked-files=all'], path, env))
        .filter((entry) => entry.status === '??')
        .map((entry) => entry.path)
    )
    return untracked.filter((file) => !listed.has(file))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Orca's reason its removal of the worktree did not finish (`removalError`), read from its list again after the
 * removal; null when Orca's list no longer holds the worktree or gives no reason. When the list cannot be read
 * after a failed removal, the reason it gave before the removal counts.
 */
async function removalError(orca: OrcaCall, own: WorktreeRow, failed: boolean): Promise<string | null> {
  const reason = (row: WorktreeRow | undefined) => (typeof row?.removalError === 'string' && row.removalError.trim() ? row.removalError.trim() : null)
  try {
    return reason((await worktreeRows(orca)).find((row) => row.id === own.id))
  } catch {
    return failed ? reason(own) : null
  }
}

/** The worktree's folder is held open by another program: Orca's reason, and Clean up again once it is closed. */
function heldOpen(branch: string, reason: string, tip: string): Removal {
  const close = 'Clean up can be pressed again once that program is closed'
  const said = withSentenceStop(reason)
  const text =
    `The worktree of ${branch} was not removed: its folder is held open by another program. Orca says: ${said} ` +
    `${close}; it finishes the removal then. The branch ${branch} waits for its worktree; it is at ${tip}.`
  return { text, worktree: part('kept', `its folder is held open by another program (${reason}); ${close}`, text), branch: part('kept', `waits for its worktree; it is at ${tip}`, text) }
}

/** Why a branch that has not landed stays: the files that differ, or that the base has no checkout to compare with. */
function notLanded(landing: Extract<Landing, { landed: false }>, base: string, baseCheckout: string | null): string {
  const why = landing.differs.length
    ? ` (${namedFiles(landing.differs)} ${landing.differs.length === 1 ? 'differs' : 'differ'} in ${base}'s checkout)`
    : baseCheckout
      ? ''
      : `, and ${base} has no checkout to compare it with`
  return `it is not merged into ${base}${why}`
}

const landedHow = (landing: Landing, base: string) =>
  landing.landed && landing.how === 'applied' ? `applied to ${base}'s checkout` : `merged into ${base}`

const branchTip = async (git: GitCall, repoRoot: string, branch: string) =>
  (await git(['rev-parse', '--verify', '--quiet', '--short', `refs/heads/${branch}`], repoRoot)).trim()

/**
 * No worktree of the task's branch is left, but the branch may be: Orca keeps a branch it cannot prove merged, and a
 * removal that finished after the board stopped waiting never reached `branch -D`. Deletes it once it has landed in
 * the team checkout's branch, after saving the card's history.
 */
async function removeLeftBranch(
  git: GitCall,
  input: CleanupInput,
  where: { branch: string; base: string | null; baseCheckout: string | null; scratchDir: string }
): Promise<Removal> {
  const { branch, base, baseCheckout, scratchDir } = where
  const gone = part('none', 'none was left')
  const stays = (why: string, text = `No worktree of ${branch} is left; the branch stays: ${why}.`): Removal => ({ text, worktree: gone, branch: part('kept', why, text) })
  if (!(await gitAsks(git, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], input.repoRoot))) {
    return { text: `No worktree of ${branch} is left to remove.`, worktree: gone, branch: gone }
  }
  if (!base) return stays('the board cannot tell which branch it was made from')
  const landing = await branchLanding(git, { repoRoot: input.repoRoot, branch, base, baseCheckout, scratchDir })
  if (!landing.landed) return stays(notLanded(landing, base, baseCheckout))
  const tip = await branchTip(git, input.repoRoot, branch)
  try {
    await input.saveHistory(branch)
  } catch (error) {
    return stays(`the card's commits could not be saved to its history first (${errorText(error)})`)
  }
  try {
    await git(['branch', '-D', branch], input.repoRoot)
  } catch (error) {
    const text = `No worktree of ${branch} is left, and the branch was not deleted: ${errorText(error)}. It is at ${tip}; \`git branch -D ${branch}\` deletes it.`
    return stays(`not deleted (${errorText(error)}); it is at ${tip}`, text)
  }
  const text = `No worktree of ${branch} was left; deleted the branch ${branch}, was ${tip} (${landedHow(landing, base)}).`
  return { text, worktree: gone, branch: part('done', `was ${tip}, ${landedHow(landing, base)}`, text) }
}

/** After the worktree is gone: deletes the branch when Orca kept it. Never throws; the worktree is removed already. */
async function deleteBranch(git: GitCall, repoRoot: string, branch: string, tip: string, how: string): Promise<Removal> {
  const deleted = `Removed the worktree and deleted the branch ${branch}, was ${tip} (${how}).`
  try {
    // Orca keeps a branch it cannot prove merged, which a branch applied to the checkout as a patch is not.
    if (await gitAsks(git, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot)) await git(['branch', '-D', branch], repoRoot)
    return { text: deleted, worktree: part('done', '', deleted), branch: part('done', `was ${tip}, ${how}`, deleted) }
  } catch (error) {
    const text = `Removed the worktree of ${branch} (${how}), but the branch was not deleted: ${errorText(error)}. It is at ${tip}; \`git branch -D ${branch}\` deletes it.`
    return { text, worktree: part('done', '', text), branch: part('kept', `not deleted (${errorText(error)}); it is at ${tip}`, text) }
  }
}

/** The branch a task branch was made from: its worktree's `baseRef`, else the branch the team's checkout is on. */
export function taskBase(rows: WorktreeRow[], repoRoot: string, branch: string | null): string | null {
  const home = rows.find((row) => row.path && samePath(row.path, repoRoot))
  return safeBranch(bareBranch(findTaskWorktree(rows, repoRoot, branch)?.baseRef)) ?? safeBranch(bareBranch(home?.branch))
}

/** A card the merge check reads: in Under Review, so no work round is running, with a branch the board made for it. */
export function checksOutsideMerge(item: Pick<BoardItem, 'column' | 'specFile' | 'reviews' | 'consults' | 'triages' | 'branch'>): boolean {
  return item.column === 'Under Review' && isTaskCard(item) && Boolean(safeBranch(item.branch)?.startsWith(TASK_BRANCH_PREFIX))
}

/** A task branch merged into its base with git, outside the board: `merge` is the merge commit's short hash. */
export type OutsideMerge = { branch: string; base: string; merge: string }

/**
 * Whether git shows `branch` (one the board made, orchestra/...) merged into `base`: its tip is an ancestor of the
 * base, and a merge there took the tip in as its second parent with at least one commit of the branch's own
 * (landingMerge). A branch still at its fork point, a cherry-pick and a squash are not. A branch or base git does
 * not know is not merged. `base` is asked only once another branch holds the tip: for a branch no other branch
 * holds (one not merged anywhere), one git call is all. Reads only.
 */
export async function outsideMerge(
  git: GitCall,
  input: { repoRoot: string; branch: string | null; base: () => Promise<string | null> | string | null }
): Promise<OutsideMerge | null> {
  const branch = safeBranch(input.branch)
  if (!branch?.startsWith(TASK_BRANCH_PREFIX)) return null
  // git ran and refused (exit 128/129: no such branch or base); a git that did not run at all is an error.
  const refused = (error: unknown) => {
    if (typeof (error as { code?: unknown }).code === 'number') return null
    throw error
  }
  const holders = await git(['for-each-ref', `--contains=refs/heads/${branch}`, '--format=%(refname)', 'refs/heads/'], input.repoRoot).catch(refused)
  if (!holders?.split('\n').some((ref) => ref.trim() && ref.trim() !== `refs/heads/${branch}`)) return null
  const base = safeBranch(await input.base())
  if (!base || base === branch) return null
  const inBase = await gitAsks(git, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, base], input.repoRoot).catch(refused)
  if (!inBase) return null
  const tip = (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], input.repoRoot)).trim()
  const landed = tip ? await landingMerge(git, input.repoRoot, tip, base) : null
  if (!landed || landed.fork === tip) return null
  const merge = (await git(['rev-parse', '--short', landed.merge], input.repoRoot)).trim()
  return { branch, base, merge }
}

/**
 * Records a merge git shows under `## Review` as the Merged verdict, in the same format:
 * `Merged — <date> UTC (detected by Orchestra Board: <branch> is in <base> at <merge>).`
 */
export function recordOutsideMerge(teamFolder: string, key: string, found: OutsideMerge, now = new Date()): Promise<string> {
  return appendReview(teamFolder, key, 'Merged', '', now, `detected by Orchestra Board: ${found.branch} is in ${found.base} at ${found.merge}`)
}

/**
 * Records the board's own Approve & merge under `## Review`, as recordOutsideMerge does a merge made outside it:
 * `Merged — <date> UTC (merged by Orchestra Board: <branch> is in <base> at <merge>).`
 */
export function recordBoardMerge(teamFolder: string, key: string, found: OutsideMerge, now = new Date()): Promise<string> {
  return appendReview(teamFolder, key, 'Merged', '', now, `merged by Orchestra Board: ${found.branch} is in ${found.base} at ${found.merge}`)
}

/**
 * A reading of what a Done card still holds (cleanupLeft): as cleanUpTaskResult's input, and the team folder whose
 * state/ remembers the sessions Orca holds no terminal for. Without a folder none is left out.
 */
export type CleanupLeftInput = Omit<CleanupInput, 'saveHistory' | 'teamFolder'> & { teamFolder?: string }

/**
 * What a Done card still holds: open sessions, and on Merged its worktree, or with no worktree left its branch
 * (one the board made, not the team checkout's). A session whose release answered `no_owned_resource` is not open: it
 * is left out as the cleanup closed it. Null when nothing is left. Reads only.
 */
export async function cleanupLeft(deps: CleanupDeps, input: CleanupLeftInput): Promise<CleanupLeft | null> {
  const sessions = input.taskIds.length ? await countOpenSessions(await listAllWorkers(deps.orca), input.taskIds, input.teamFolder) : 0
  const branch = safeBranch(input.branch)
  let worktree: string | null = null
  let left: string | null = null
  if (input.merged && branch?.startsWith(TASK_BRANCH_PREFIX)) {
    const rows = await worktreeRows(deps.orca)
    worktree = findTaskWorktree(rows, input.repoRoot, branch)?.path ?? null
    const homeBranch = bareBranch(rows.find((row) => row.path && samePath(row.path, input.repoRoot))?.branch)
    if (!worktree && branch !== homeBranch && (await gitAsks(deps.git, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], input.repoRoot))) left = branch
  }
  return sessions || worktree || left ? { sessions, worktree, branch: left } : null
}

/**
 * The worktree and the branch the board made for a card (orchestra/...), while either is left; null when neither is,
 * and for the team's checkout or a branch the spec named that the board did not make. `id` and `path` are null when
 * only the branch is left; `base` is the branch it was made from, when the board can tell; `removalError` is Orca's
 * reason its last removal of the worktree did not finish, or null.
 */
export type RemovalWorktree = { id: string | null; path: string | null; branch: string; base: string | null; removalError: string | null }

export async function removalWorktree(deps: CleanupDeps, repoRoot: string, branch: string | null): Promise<RemovalWorktree | null> {
  const name = safeBranch(branch)
  if (!name?.startsWith(TASK_BRANCH_PREFIX)) return null
  const rows = await worktreeRows(deps.orca)
  const home = rows.find((row) => row.path && samePath(row.path, repoRoot))
  if (bareBranch(home?.branch) === name) return null
  const own = findTaskWorktree(rows, repoRoot, name)
  if (!own && !(await gitAsks(deps.git, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], repoRoot))) return null
  return { id: own?.id ?? null, path: own?.path ?? null, branch: name, base: taskBase(rows, repoRoot, name), removalError: own?.removalError ?? null }
}

/**
 * What removing the worktree and branch loses: the commits of the branch that are not in its base, and the worktree's
 * uncommitted files (worktreeUncommitted: Orca's own deletions and the files the branch ignores left out). Each is
 * null when git could not tell (no base known, git failed). Reads only.
 */
export async function removalLoss(git: GitCall, repoRoot: string, worktree: RemovalWorktree): Promise<{ commits: number | null; uncommitted: string[] | null }> {
  const commits = worktree.base
    ? await git(['rev-list', '--count', `refs/heads/${worktree.base}..refs/heads/${worktree.branch}`], repoRoot).then(
        (text) => Number(text.trim()),
        () => null
      )
    : null
  const uncommitted = worktree.path ? await worktreeUncommitted(git, repoRoot, worktree.path, worktree.removalError).then((entries) => entries.map((entry) => entry.path)).catch(() => null) : []
  return { commits: commits !== null && Number.isFinite(commits) ? commits : null, uncommitted }
}

/**
 * What is open in the card's worktree that is not the card's (otherSessionsIn): the removal refuses while a session is,
 * and stops the terminals that printed output lately (`activeShells`) with the worktree. Reads only.
 */
export async function sessionsInWorktree(deps: CleanupDeps, path: string, taskIds: string[], workers?: WorkerRow[]): Promise<{ sessions: string[]; activeShells: string[] }> {
  const rows = workers ?? (await listAllWorkers(deps.orca))
  return otherSessionsIn(rows, await terminalRows(deps.orca), path, taskIds, (deps.now ?? Date.now)())
}

/**
 * `stop` stops a dispatch, as the board stops a dead worker (settling a stop Orca could not prove). `cancel` sets an
 * unfinished task in Orca to failed with the result cancelled, after the stops.
 */
export type RemovalDeps = CleanupDeps & { stop: (dispatchId: string) => Promise<void>; cancel: (taskId: string) => Promise<void> }

/** One Orca task of the card a removal names, with what it is ("<agent>'s work"). */
export type RemovalTask = { taskId: string; what: string }

/**
 * `running`: the card's dispatches still working, each with what it is ("<agent>'s work"). `cancel`: every unfinished
 * Orca task of the card in the board's Run (pending, ready, dispatched or blocked), cancelled after the stops; a task
 * of an older Run, which Orca refuses to update from the board's Run, is in `otherRun` and left as it is. `files`: what
 * to delete, from the team folder, the card's own spec last; `fileTasks` names the Orca tasks of each linked spec
 * among them. `keys`: the card's key and its reviews', consults' and triages'. Run records go for these keys and every
 * Orca task recorded as removed. `taskIds`: every Orca task of the card to record as removed.
 */
export type RemovalInput = {
  repoRoot: string
  teamFolder: string
  card: { key: string; title: string; specFile: string | null }
  taskIds: string[]
  running: Array<{ dispatchId: string; what: string }>
  cancel: RemovalTask[]
  otherRun: RemovalTask[]
  branch: string | null
  files: string[]
  fileTasks: Record<string, string[]>
  keys: string[]
  /** A replacement's links to move first (Remove card's "Replaced by"): every spec edit is written, or none. */
  relink?: { to: string; edits: SpecEdit[] }
  /** A follow-up removed as not needed: recorded in out-of-scope/ before its spec is deleted. */
  outOfScope?: OutOfScopeNote
}

/** What Remove card's stop step says about the tasks it cancelled: how many, and which. */
function cancelledLine(ids: string[]): string {
  return `Cancelled ${ids.length} ${ids.length === 1 ? 'Orca task' : 'Orca tasks'} (${ids.join(', ')}).`
}

/** What Remove card's stop step says about the unfinished tasks it leaves in an older Run. */
function otherRunLine(ids: string[]): string {
  return `Left ${ids.length} ${ids.length === 1 ? 'Orca task' : 'Orca tasks'} of an older Run as ${ids.length === 1 ? 'it is' : 'they are'} (${ids.join(', ')}).`
}

/**
 * Remove card, in order: stop the card's running work and cancel its unfinished Orca tasks, close its sessions,
 * remove its worktree (with --force: the person confirmed the loss) and delete its branch, record its Orca tasks as
 * removed, delete its files and drop the run records under its card keys or for any Orca task recorded as removed.
 * It stops at the first step that fails and says what was done and what was not; a failed last step takes back the
 * record, so the card stays on the board until every step passed (the tasks of a linked spec already deleted stay
 * hidden: they would come back as cards of their own, which a new removal no longer finds). The run records go just
 * before the card's own spec, the last file: a failure up to then leaves the card with its own rounds. A session that
 * is not the card's open in the worktree fails the worktree step. Never throws.
 */
export async function removeCardSteps(deps: RemovalDeps, input: RemovalInput): Promise<{ ok: boolean; message: string }> {
  const done: string[] = []
  const record: RemovedCard = { key: input.card.key, title: input.card.title, specFile: input.card.specFile, taskIds: input.taskIds, removedAt: new Date().toISOString() }
  let recorded = false
  let recordedAt = -1
  let outOfScopeFile: string | null = null
  const deleted: string[] = []
  const steps: Array<{ name: string; todo: string; run: () => Promise<void> }> = [
    // The links move before anything of the card goes: when they cannot, nothing is removed.
    ...(input.relink
      ? [
          {
            name: `moving its links to "${input.relink.to}"`,
            todo: `move its links to "${input.relink.to}"`,
            run: async () => {
              done.push(...(await rewriteSpecs(input.teamFolder, (input.relink as NonNullable<RemovalInput['relink']>).edits)))
            }
          }
        ]
      : []),
    {
      name: 'stopping its running work',
      todo: 'stop its running work',
      run: async () => {
        for (const work of input.running) {
          try {
            await deps.stop(work.dispatchId)
          } catch (error) {
            throw new Error(`${work.what} (${work.dispatchId}) was not stopped: ${errorText(error)}`)
          }
          done.push(`Stopped ${work.what}.`)
        }
        const cancelled: string[] = []
        for (const task of input.cancel) {
          try {
            await deps.cancel(task.taskId)
          } catch (error) {
            if (cancelled.length) done.push(cancelledLine(cancelled))
            throw new Error(`${task.what} (Orca task ${task.taskId}) was not cancelled: ${errorText(error)}`)
          }
          cancelled.push(task.taskId)
        }
        if (cancelled.length) done.push(cancelledLine(cancelled))
        if (input.otherRun.length) done.push(otherRunLine(input.otherRun.map((task) => task.taskId)))
      }
    },
    {
      name: 'closing its sessions',
      todo: 'close its sessions',
      run: async () => {
        if (!input.taskIds.length) return
        const sessions = await releaseSessions(deps.orca, input.taskIds, await listAllWorkers(deps.orca), '')
        // A later step may fail and leave the card on the board: the sessions with no terminal left are remembered, so
        // a Done card's Left over does not count them again.
        if (sessions.noTerminal.length) await recordNoTerminalSessions(input.teamFolder, sessions.noTerminal).catch(() => undefined)
        if (!sessions.allClosed) throw new Error(sessions.text)
        if (!/^No session/.test(sessions.text)) done.push(sessions.text)
      }
    },
    {
      name: 'removing its worktree and branch',
      todo: 'remove its worktree and branch',
      run: async () => {
        const worktree = await removalWorktree(deps, input.repoRoot, input.branch)
        if (!worktree) return
        const hasBranch = () => gitAsks(deps.git, ['rev-parse', '--verify', '--quiet', `refs/heads/${worktree.branch}`], input.repoRoot)
        const tip = (await hasBranch()) ? await branchTip(deps.git, input.repoRoot, worktree.branch) : ''
        if (worktree.id && worktree.path) {
          const others = (await sessionsInWorktree(deps, worktree.path, input.taskIds)).sessions
          if (others.length) throw new Error(`a session that is not this card's is open in its worktree (${others.join('; ')})`)
          await deps.orca(['worktree', 'rm', '--worktree', `id:${worktree.id}`, '--force', '--delete-branch'], WORKTREE_RM_TIMEOUT_MS)
          done.push(`Removed the worktree ${worktree.path}.`)
        }
        // Orca keeps a branch it cannot prove merged; a branch with no worktree left is git's alone.
        if (await hasBranch()) await deps.git(['branch', '-D', worktree.branch], input.repoRoot)
        done.push(`Deleted the branch ${worktree.branch}${tip ? `, was ${tip}` : ''}.`)
      }
    },
    ...(input.outOfScope
      ? [
          {
            name: 'recording it in out-of-scope/',
            todo: 'record it in out-of-scope/',
            run: async () => {
              outOfScopeFile = await writeOutOfScope(input.teamFolder, input.outOfScope as OutOfScopeNote)
              record.outOfScope = outOfScopeFile
              done.push(`Recorded it as not needed in ${outOfScopeFile}.`)
            }
          }
        ]
      : []),
    {
      name: 'recording its Orca tasks as removed',
      todo: 'record its Orca tasks as removed',
      run: async () => {
        await recordRemovedCard(input.teamFolder, record)
        recorded = true
        if (!input.taskIds.length) return
        // Only a pushed line is taken back on a rollback, or the splice would drop another step's line.
        recordedAt = done.length
        done.push(`Recorded ${input.taskIds.length === 1 ? 'its Orca task' : `its ${input.taskIds.length} Orca tasks`} as removed (${input.taskIds.join(', ')}).`)
      }
    },
    {
      name: 'deleting its files',
      todo: 'delete its files',
      run: async () => {
        const own = input.card.specFile && input.files.at(-1) === input.card.specFile ? input.card.specFile : null
        // A retry no longer sees linked specs deleted by a failed attempt, but their task IDs stay recorded.
        const dropRuns = async () => dropRunRecords(input.teamFolder, new Set(input.keys), await removedTaskIds(input.teamFolder))
        try {
          for (const file of input.files) {
            if (file === own) await dropRuns()
            if (!existsSync(join(input.teamFolder, file))) continue
            await rm(join(input.teamFolder, file))
            deleted.push(file)
          }
          if (!own) await dropRuns()
        } finally {
          if (deleted.length) done.push(`Deleted ${deleted.join(', ')}.`)
        }
      }
    }
  ]
  for (const [index, step] of steps.entries()) {
    try {
      await step.run()
    } catch (error) {
      const left = steps.slice(index + 1).map((entry) => entry.todo)
      let back = ''
      if (recorded) {
        // The record hides the card's Orca tasks: taken back, the card shows as it is now.
        const keep = deleted.flatMap((file) => input.fileTasks[file] ?? [])
        back = await forgetRemovedCard(input.teamFolder, record, keep).then(
          () => {
            // The record taken back: the message says what stays hidden, not the whole record.
            const kept = keep.length ? [`Kept ${keep.length === 1 ? 'the Orca task' : `the ${keep.length} Orca tasks`} of the deleted specs recorded as removed (${keep.join(', ')}).`] : []
            if (recordedAt >= 0) done.splice(recordedAt, 1, ...kept)
            return ''
          },
          (undo: unknown) => ` Its Orca tasks stay recorded as removed: state/removed-tasks.json could not be written (${errorText(undo)}).`
        )
      }
      if (outOfScopeFile) {
        // The card stays, so the record of it as not needed goes: a later removal writes it again.
        const file = outOfScopeFile
        back += await rm(join(input.teamFolder, file)).then(
          () => {
            const at = done.findIndex((line) => line.includes(file))
            if (at >= 0) done.splice(at, 1)
            return ''
          },
          (undo: unknown) => ` ${file} stays: it could not be deleted (${errorText(undo)}).`
        )
      }
      return {
        ok: false,
        message: [
          `"${input.card.title}" was not removed: ${step.name} failed: ${errorText(error).replace(/\.$/, '')}.`,
          done.length ? `Done: ${done.join(' ')}` : 'Nothing was changed.',
          left.length ? `Not done: ${left.join('; ')}.` : '',
          `The card stays on the board; Remove card tries again.${back}`
        ]
          .filter(Boolean)
          .join(' ')
      }
    }
  }
  return { ok: true, message: [`Removed "${input.card.title}".`, ...done].join(' ') }
}
