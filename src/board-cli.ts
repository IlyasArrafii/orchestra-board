// The orchestra-board command in a terminal, on Orca's own Node: the CLI and its launcher the board writes into the
// team folder (scripts/orchestra-board.mjs with the board's settings filled in), and the files it prints,
// state/board.md, state/tasks.md and state/ready.md, which the worker writes after each read. No command reads the board
// itself.
// Node only: never imported by the editor.
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIS_WITHOUT_EFFORT, launchFlags, SCRIPT_CLIS } from './launch'
import { ensureLauncher, launcherCommand, launcherName, launcherPlatform, type LauncherPlatform } from './node-launcher'
import type { Agent, BoardItem, ReadyList } from './protocol'
import { comparable } from './setup'
import { linkOf, queuedPlace, slotLine, slotPlace } from './shared/model'

export const CLI_SCRIPT = 'orchestra-board.mjs'
export const WINDOWS_COMMAND_SCRIPT = 'windows-command.mjs'
export const CONSOLE_INPUT_SCRIPT = 'console-input.mjs'
export const STATE_DIR = 'state'
export const BOARD_STATE_FILE = 'board.md'
export const TASKS_STATE_FILE = 'tasks.md'
/** How long a request waits for the board's outcome. */
export const REQUEST_WAIT_SECONDS = 60
/** The PowerShell scripts earlier boards wrote into the team folder; the board removes them. */
export const LEGACY_SCRIPTS = ['tasks.ps1', 'request.ps1', 'session.ps1']

const CLI_SOURCE = fileURLToPath(new URL('../scripts/orchestra-board.mjs', import.meta.url))
const WINDOWS_COMMAND_SOURCE = fileURLToPath(new URL('../scripts/windows-command.mjs', import.meta.url))
const CONSOLE_INPUT_SOURCE = fileURLToPath(new URL('../scripts/console-input.mjs', import.meta.url))
const SETTINGS_LINE = /^const BOARD = .*$/m

/**
 * The modules the command line imports from next to itself in the team folder: each file's name there and the plugin
 * script it is written from. `scripts/orchestra-board.mjs` imports each of these; a test checks the two lists agree, both
 * ways, so a new import is one entry here.
 */
export const CLI_MODULES = [
  { name: WINDOWS_COMMAND_SCRIPT, source: WINDOWS_COMMAND_SOURCE },
  { name: CONSOLE_INPUT_SCRIPT, source: CONSOLE_INPUT_SOURCE }
] as const

/**
 * The flags the CLI's `session` passes to each CLI it starts, built by launchFlags (the one source of every start's
 * flags) with {model} and {effort} in place of the values, which the CLI fills in from team.json when it runs. So a
 * change in Settings → Agents applies to the next session at once, before the board rewrites any file.
 */
function flagTable(): Record<string, { model: string[]; effort: string[] }> {
  const table: Record<string, { model: string[]; effort: string[] }> = {}
  for (const cli of SCRIPT_CLIS) {
    table[cli] = {
      model: launchFlags({ name: cli, agent: cli, model: '{model}', effort: null }, 'cli').slice(1),
      effort: launchFlags({ name: cli, agent: cli, model: '{model}', effort: '{effort}' }, 'cli').slice(1)
    }
  }
  return table
}

/**
 * orchestra-board.mjs as the board writes it: the plugin's script with the board's settings on its BOARD line.
 * `runtime`: the runtime folder the board runs from (runtimeFolder), which `orchestra-board dev` follows; none when the
 * board does not run from one.
 */
export function cliScriptText(runtime: string | null = null): string {
  const settings = { flags: flagTable(), noEffort: CLIS_WITHOUT_EFFORT, waitSeconds: REQUEST_WAIT_SECONDS, ...(runtime ? { runtime } : {}) }
  const source = readFileSync(CLI_SOURCE, 'utf8').replace(/\r\n/g, '\n')
  if (!SETTINGS_LINE.test(source)) throw new Error(`${CLI_SOURCE} has no "const BOARD = " line for the board's settings.`)
  return source.replace(SETTINGS_LINE, () => `const BOARD = ${JSON.stringify(settings)}`)
}

/** The command that runs the CLI from any shell, as ORCHESTRA.md and the skill name it. */
export function cliCommand(teamFolder: string, platform: LauncherPlatform = launcherPlatform()): string {
  return launcherCommand(join(teamFolder, launcherName(CLI_SCRIPT, platform)), platform)
}

/**
 * Writes the modules the command line imports, orchestra-board.mjs and this platform's launcher when missing or out of
 * date, and removes the PowerShell scripts earlier boards wrote.
 */
export async function ensureCli(teamFolder: string, executable: string = process.execPath, runtime: string | null = null): Promise<void> {
  // The command line's imports come first: never write a command line that imports a module that is not there yet.
  await ensureCliModules(teamFolder)
  await writeIfChanged(join(teamFolder, CLI_SCRIPT), cliScriptText(runtime))
  await ensureLauncher(teamFolder, CLI_SCRIPT, executable)
  // force: a team edit and a board pass may both keep these files, and the other one may have removed it already.
  for (const name of LEGACY_SCRIPTS) await rm(join(teamFolder, name), { force: true })
}

/** Writes each module the command line imports next to it in the team folder, when it is missing or out of date. */
export async function ensureCliModules(teamFolder: string): Promise<void> {
  for (const module of CLI_MODULES) await writeIfChanged(join(teamFolder, module.name), await readFile(module.source, 'utf8'))
}

/** Writes the console input module the board's terminal program imports next to it (ensureBoardTerminal). */
export async function ensureConsoleInput(teamFolder: string): Promise<void> {
  await writeIfChanged(join(teamFolder, CONSOLE_INPUT_SCRIPT), await readFile(CONSOLE_INPUT_SOURCE, 'utf8'))
}

/** A folder as git and Windows may both write it, for comparing (setup.ts's comparable, on the full path). */
const pathKey = (path: string) => comparable(resolve(path))

/**
 * The runtime folder the board runs from (README, "Developing the board"): `pluginRoot` when it is a detached worktree
 * of the team's repository other than the checkout `repoRoot`, as dev-runtime.mjs setup makes it; else null, for an
 * installed board (a copy in Orca's plugins folder), one dev-loaded from the checkout itself or from a worktree on a
 * branch (a task's: moving it to the checkout's branch would take it off its own), or a repository git cannot read.
 */
export async function runtimeFolder(repoRoot: string, pluginRoot: string, git: (args: string[], cwd: string) => Promise<string>): Promise<string | null> {
  if (pathKey(repoRoot) === pathKey(pluginRoot)) return null
  try {
    const listed = await git(['worktree', 'list', '--porcelain'], repoRoot)
    // One block per worktree: "worktree <path>", "HEAD <commit>", then "branch <ref>" or "detached".
    const runtime = listed
      .split(/\r?\n\r?\n/)
      .map((block) => block.split(/\r?\n/))
      .some((lines) => lines.some((line) => line.startsWith('worktree ') && pathKey(line.slice('worktree '.length)) === pathKey(pluginRoot)) && lines.includes('detached'))
    return runtime ? resolve(pluginRoot) : null
  } catch {
    return null
  }
}

// ---- state/board.md and state/tasks.md ----

const COLUMNS = ['Backlog', 'In Progress', 'Under Review', 'Done']
const PRIORITY_RANK: Record<string, number> = { P1: 1, P2: 2, P3: 3 }
const DONE_SHOWN = 5
const NAME_WIDTH = 44
const MIN_ASSIGNEE_WIDTH = 6

const rank = (table: Record<string, number>, key: string) => table[key] ?? 9
const byTime = (a: BoardItem, b: BoardItem) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)

/** An agent ID as a heading word: each run of letters capitalized ("agent-a" → "Agent-A"). */
const titleCase = (text: string) => text.replace(/\p{L}+/gu, (word) => word[0].toUpperCase() + word.slice(1).toLowerCase())

function cell(text: string, width: number): string {
  return text.length <= width ? text.padEnd(width) : `${text.slice(0, width - 3)}...`
}

/**
 * The board's columns as `orchestra-board board` prints them: each column with its count, then one line per card
 * (priority, assignee, name, label and Orca task); Done shows its five newest. Assignees share a width
 * of at least six characters across the visible cards, followed by a space before the name.
 */
export function boardText(items: BoardItem[]): string {
  let assigneeWidth = MIN_ASSIGNEE_WIDTH
  const columns = COLUMNS.map((column) => {
    const cards = items.filter((item) => item.column === column)
    const sorted =
      column === 'Done'
        ? cards.sort((a, b) => byTime(b, a)).slice(0, DONE_SHOWN)
        : cards.sort((a, b) => rank(PRIORITY_RANK, a.priority) - rank(PRIORITY_RANK, b.priority) || byTime(a, b))
    const rows = sorted.map((row) => {
      const assignee = row.persona === '-' ? '-' : titleCase(row.persona)
      assigneeWidth = Math.max(assigneeWidth, assignee.length)
      return { row, assignee }
    })
    return { column, count: cards.length, rows }
  })

  const lines: string[] = []
  for (const { column, count, rows } of columns) {
    lines.push(`${column} (${count})${count > rows.length ? `  ${DONE_SHOWN} newest` : ''}`)
    if (!rows.length) lines.push('  (empty)')
    for (const { row, assignee } of rows) {
      lines.push(`  ${row.priority.padEnd(3)} ${assignee.padEnd(assigneeWidth)} ${cell(row.name, NAME_WIDTH)} ${row.label}${slotPlace(row)}${row.taskId ? `  ${row.taskId}` : ''}`)
    }
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}

const OPEN_RANK: Record<string, number> = { Backlog: 0, 'In Progress': 1, 'Under Review': 2 }

/** The open cards: not Done, and not a consult, triage or review task (a review shows on the card it reviews). */
function openCards(items: BoardItem[]): BoardItem[] {
  return items
    .filter((item) => item.column !== 'Done' && !linkOf(item))
    .sort((a, b) => rank(OPEN_RANK, a.column) - rank(OPEN_RANK, b.column) || rank(PRIORITY_RANK, a.priority) - rank(PRIORITY_RANK, b.priority) || byTime(a, b))
}

function cardLines(cards: BoardItem[]): string {
  if (!cards.length) return 'No open cards.'
  return cards
    .map((card) => `${card.column} | ${card.persona || '-'} | ${card.label}${slotPlace(card)} | ${card.title} | ${card.specFile ?? '-'}${card.reviewer ? ` | reviewer ${card.reviewer.persona}` : ''}`)
    .join('\n')
}

/**
 * `orchestra-board tasks`: one line per open card (column | assignee | label | title | spec file, then "reviewer <id>"),
 * then a `## <id>` section per agent with the cards it works on or reviews, which `tasks --agent <id>` prints.
 */
export function tasksText(items: BoardItem[], agents: Pick<Agent, 'id'>[]): string {
  const open = openCards(items)
  const sections = agents.map((agent) => {
    const id = agent.id.toLowerCase()
    const mine = open.filter((card) => card.persona.toLowerCase() === id || card.reviewer?.persona.toLowerCase() === id)
    return `## ${agent.id}\n\n${cardLines(mine)}\n`
  })
  return [`${cardLines(open)}\n`, ...sections].join('\n')
}

/**
 * After a read: state/board.md and state/tasks.md, each written only when its text changed. A card that waits for a
 * worker slot comes with the board's label and its place (the worker's withSlots), so it reads as the board shows it.
 */
export async function writeBoardState(teamFolder: string, items: BoardItem[], agents: Pick<Agent, 'id'>[]): Promise<void> {
  const dir = join(teamFolder, STATE_DIR)
  await mkdir(dir, { recursive: true })
  await writeIfChanged(join(dir, BOARD_STATE_FILE), boardText(items))
  await writeIfChanged(join(dir, TASKS_STATE_FILE), tasksText(items, agents))
}

export async function writeIfChanged(file: string, text: string): Promise<void> {
  if (existsSync(file) && (await readFile(file, 'utf8')) === text) return
  await writeFile(file, text, 'utf8')
}

// ---- state/ready.md ----

export const READY_STATE_FILE = 'ready.md'

/**
 * `orchestra-board ready`: Start next…'s list. The slot line, then one line per card that may start now, in the worker
 * queue's order (place, priority as queued, title, worker, "manual", how many cards wait for it, its place in the
 * queue), then under "Waiting:" the cards that wait for unfinished cards, with what each waits for.
 */
export function readyText(list: ReadyList, agents: Pick<Agent, 'id' | 'name'>[]): string {
  const name = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id
  const worker = (card: { agent: string | null; suggested?: boolean }) => (card.agent ? `${name(card.agent)}${card.suggested ? ' (suggested)' : ''}` : 'no worker: pick one first')
  const lines = [slotLine(list), '']
  if (!list.cards.length) lines.push('No card can start now.')
  for (const card of list.cards) {
    const priority = card.as ? `${card.priority} (${card.ownPriority}, as ${card.as.priority} for ${card.as.title})` : card.priority
    const fields = [
      `${card.place}. ${priority}`,
      card.title,
      worker(card),
      card.manual ? 'manual' : '',
      card.waiting ? `${card.waiting} ${card.waiting === 1 ? 'card waits' : 'cards wait'} for it` : '',
      card.slot ? queuedPlace(card.slot) : ''
    ]
    lines.push(fields.filter(Boolean).join(' | '))
  }
  if (list.waiting.length) {
    lines.push('', 'Waiting:')
    for (const card of list.waiting) lines.push(`- ${card.priority} | ${card.title} | ${worker(card)} | waits for ${card.waitsFor.join('; ')}`)
  }
  return `${lines.join('\n')}\n`
}

/** After a read: state/ready.md, written only when its text changed. */
export async function writeReadyState(teamFolder: string, list: ReadyList, agents: Pick<Agent, 'id' | 'name'>[]): Promise<void> {
  const dir = join(teamFolder, STATE_DIR)
  await mkdir(dir, { recursive: true })
  await writeIfChanged(join(dir, READY_STATE_FILE), readyText(list, agents))
}
