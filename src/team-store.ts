// team.json and the prompt files: agents/<agent>.md and teams/<team>.md. Node only.
// A spec is team prompt + agent prompt + "---" + brief (src/task-actions.ts), and the reader (src/board-read.ts) finds the brief
// after the first `---` line, so a prompt line that is only `---` is saved as `***` (also a rule).
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Agent, BoardPolicy, BranchMode, ConsultMode, MergeCheckConfig, Picker, ReviewMode, Team, TeamConfig, TeamExport, TeamState } from './protocol'
import { checkMinutesOf, DEFAULT_CHECK_MINUTES, DEFAULT_MAX_WORKERS, foldOrdinalCase, idFromName, maxWorkersOf, namesAgent, nextAgentId, renamedFrom, reviewRoundsOf, specOwner, specOwnerWithRenamed } from './shared/model'
import { renameCardHistories } from './card-detail'
import { readRuns, renameRunRecords, renameSteerFiles, writeSpecWhole } from './task-actions'

export { idFromName }

export const TEAM_FILE = 'team.json'
export const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
/** Orca agent ids and effort values come from Orca (agents.detect); these only check the shape. */
const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/
const EFFORT_PATTERN = /^[a-z]{2,16}$/
const COLOR_PATTERN = /^#[0-9a-f]{6}$/i
const PALETTE = ['#5e6ad2', '#0d9488', '#db2777', '#d97706', '#16a34a', '#7c3aed', '#0284c7', '#dc2626', '#ca8a04', '#4f46e5', '#059669', '#e11d48']
/** Offered in the Role picker; roles typed there are added to team.json. */
export const PRESET_ROLES = [
  'UI/UX Designer',
  'Lead Software Engineer',
  'Senior Software Engineer',
  'Principal Software Engineer',
  'Senior Dev',
  'Project Manager',
  'Code Reviewer',
  'DevOps Engineer',
  'QA Lead',
  'Lead Designer',
  'Design System Lead'
]

export class TeamError extends Error {
  code = 'invalid_params'
}

const text = (value: unknown, max = 200): string => (typeof value === 'string' ? value.trim().slice(0, max) : '')
const nullable = (value: unknown, max = 120): string | null => text(value, max) || null
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function normalizeAgent(input: Partial<Agent>, index = 0): Agent {
  const color = text(input.color, 7)
  return {
    id: text(input.id, 32).toLowerCase(),
    name: text(input.name, 60),
    role: text(input.role, 120),
    team: nullable(input.team, 32),
    agent: nullable(input.agent, 32),
    model: nullable(input.model, 120),
    effort: nullable(input.effort, 16),
    active: input.active !== false,
    color: COLOR_PATTERN.test(color) ? color.toLowerCase() : PALETTE[index % PALETTE.length],
    note: text(input.note, 300)
  }
}

export function normalizeTeam(input: Partial<Team>): Team {
  return { id: text(input.id, 32).toLowerCase(), name: text(input.name, 60), description: text(input.description, 300) }
}

export function validateAgent(agent: Agent, config: TeamConfig): string[] {
  const errors: string[] = []
  if (!ID_PATTERN.test(agent.id)) errors.push('ID must start with a letter and use only a-z, 0-9 and -, at most 32 characters.')
  if (!agent.name) errors.push('Name is required.')
  if (!agent.role) errors.push('Role is required.')
  if (agent.team && !config.teams.some((team) => team.id === agent.team)) errors.push(`Team "${agent.team}" does not exist.`)
  if (agent.agent && !AGENT_ID_PATTERN.test(agent.agent)) errors.push('Agent CLI must be an Orca agent id, such as claude or codex.')
  if (agent.effort && !EFFORT_PATTERN.test(agent.effort)) errors.push('Effort must be a level such as low, high or max.')
  if (agent.effort && !agent.model) errors.push('Effort needs a model (Orca refuses --effort without --model).')
  if (agent.model && !/^[A-Za-z0-9._:/@-]+$/.test(agent.model)) errors.push('Model may use only letters, digits and . _ : / @ -')
  return errors
}

export function validateTeam(team: Team): string[] {
  const errors: string[] = []
  if (!ID_PATTERN.test(team.id)) errors.push('ID must start with a letter and use only a-z, 0-9 and -, at most 32 characters.')
  if (!team.name) errors.push('Name is required.')
  return errors
}

/** Prompts have no length limit. A line that is only `---` would end the prompt early, so it becomes `***`. */
export function normalizePrompt(prompt: string): string {
  return prompt.replace(/\r\n/g, '\n').replace(/^---\s*$/gm, '***')
}

function randomColor(used: string[]): string {
  const free = PALETTE.filter((color) => !used.includes(color))
  const pool = free.length ? free : PALETTE
  return pool[Math.floor(Math.random() * pool.length)]
}

function parseConfig(raw: unknown): TeamConfig {
  const value = raw && typeof raw === 'object' ? (raw as Partial<TeamConfig>) : {}
  const roles = Array.isArray(value.roles) ? value.roles.map((role) => text(role, 120)).filter(Boolean) : []
  const agents = Array.isArray(value.agents) ? value.agents.map((agent, index) => normalizeAgent(agent, index)) : []
  return {
    version: 1,
    roles: [...new Set([...PRESET_ROLES, ...roles])],
    teams: Array.isArray(value.teams) ? value.teams.map((team) => normalizeTeam(team)) : [],
    agents,
    board: normalizeBoard(value.board),
    renamed: normalizeRenamed(value.renamed, agents)
  }
}

/**
 * team.json `renamed` (old ID -> current ID) as the board keeps it: only entries that lead to an agent, and none for
 * an ID an agent has (that agent is meant), so a deleted agent's entries go. An ID made from a name never takes an
 * old ID (nextAgentId), except by the agent it leads to; one given outright or imported may.
 */
export function normalizeRenamed(input: unknown, agents: Pick<Agent, 'id'>[]): Record<string, string> {
  const ids = new Set(agents.map((agent) => agent.id))
  const renamed: Record<string, string> = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return renamed
  for (const [old, next] of Object.entries(input as Record<string, unknown>)) {
    const from = old.trim().toLowerCase()
    const to = text(next, 32).toLowerCase()
    if (ID_PATTERN.test(from) && ids.has(to) && !ids.has(from)) renamed[from] = to
  }
  return renamed
}

/** The map after `oldId` became `newId`: what led to `oldId` leads to `newId` now (A -> B -> C resolves A and B to C). */
export function followRename(renamed: Record<string, string>, oldId: string, newId: string): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [old, to] of Object.entries(renamed)) next[old] = to === oldId ? newId : to
  next[oldId] = newId
  delete next[newId]
  return next
}

/** The review rounds (Settings → Decisions → Review rounds) of a team that never set them. */
export const DEFAULT_REVIEW_ROUNDS = 1

/**
 * Jev picks, every task gets its own branch, reviews start by themselves, consults go through the board, one review
 * round (a review and its rework) runs by itself, the board's agents work on at most 3 cards at once, and the
 * repository has the orchestra-board command, until Settings says otherwise.
 */
export const DEFAULT_BOARD: BoardPolicy = {
  picker: 'jev',
  lead: null,
  branch: 'new',
  commands: true,
  reviews: 'auto',
  consults: 'board',
  reviewRounds: DEFAULT_REVIEW_ROUNDS,
  maxWorkers: DEFAULT_MAX_WORKERS,
  leadTriage: true,
  checks: [],
  checkMinutes: DEFAULT_CHECK_MINUTES,
  resolver: null
}

/** At most this many merge checks; a command up to MAX_CHECK_COMMAND characters. */
const MAX_CHECKS = 20
const MAX_CHECK_COMMAND = 2000

/** The team's merge checks: a name and a command each; a check with no command is dropped, one with no name is named by it. */
export function normalizeChecks(input: unknown): MergeCheckConfig[] {
  const rows = Array.isArray(input) ? input : []
  const checks: MergeCheckConfig[] = []
  for (const row of rows) {
    const value = row && typeof row === 'object' ? (row as Partial<MergeCheckConfig>) : {}
    const command = text(value.command, MAX_CHECK_COMMAND).replace(/[\r\n]+/g, ' ')
    if (!command) continue
    checks.push({ name: text(value.name, 80) || command.slice(0, 80), command })
  }
  return checks.slice(0, MAX_CHECKS)
}

export function normalizeBoard(input: unknown): BoardPolicy {
  const value = input && typeof input === 'object' ? (input as Partial<BoardPolicy>) : {}
  const picker: Picker = value.picker === 'lead' || value.picker === 'me' ? value.picker : 'jev'
  const branch: BranchMode = value.branch === 'current' ? 'current' : 'new'
  const reviews: ReviewMode = value.reviews === 'ask' ? 'ask' : 'auto'
  // Before consults went through the board by default, `session` was the default and `separate` the option: both read as the board.
  const consults: ConsultMode = value.consults === 'in-session' ? 'in-session' : 'board'
  // 1 to 5 (MAX_REVIEW_ROUNDS in shared/model.ts); a team that never set it, or set something that is no whole number, gets the default.
  const reviewRounds = reviewRoundsOf(value.reviewRounds, DEFAULT_REVIEW_ROUNDS)
  return {
    picker,
    lead: nullable(value.lead, 32)?.toLowerCase() ?? null,
    branch,
    commands: value.commands !== false,
    reviews,
    consults,
    reviewRounds,
    // 1 to 10; missing, out of range or no whole number reads as 3 (maxWorkersOf).
    maxWorkers: maxWorkersOf(value.maxWorkers),
    // On unless switched off: it only acts once the team has a lead.
    leadTriage: value.leadTriage !== false,
    checks: normalizeChecks(value.checks),
    checkMinutes: checkMinutesOf(value.checkMinutes),
    resolver: nullable(value.resolver, 32)?.toLowerCase() ?? null
  }
}

export function validateBoard(board: BoardPolicy, config: TeamConfig): string[] {
  const errors: string[] = []
  const lead = board.lead ? config.agents.find((agent) => agent.id === board.lead) : null
  if (board.lead && !lead) errors.push(`There is no agent "${board.lead}" to be the lead.`)
  if (board.picker === 'lead' && !lead) errors.push('Choose the lead agent who names the assignee and the reviewer.')
  const resolver = board.resolver ? config.agents.find((agent) => agent.id === board.resolver) : null
  if (board.resolver && !resolver) errors.push(`There is no agent "${board.resolver}" to resolve merge conflicts.`)
  else if (resolver && !resolver.agent) errors.push(`${resolver.name} is the lead, with no agent CLI, so it cannot resolve merge conflicts.`)
  return errors
}

/**
 * Who picks agents and where tasks run (team.json `board`): the fields `input` leaves out keep the values team.json
 * holds, and the merged board is checked before it is written.
 */
export async function saveBoard(teamFolder: string, input: Partial<BoardPolicy>): Promise<TeamState> {
  const config = await readConfig(teamFolder)
  const board = normalizeBoard({ ...config.board, ...input })
  const errors = validateBoard(board, config)
  if (errors.length) fail(errors)
  config.board = board
  await writeConfig(teamFolder, config)
  return readTeamState(teamFolder)
}

/** team.json, or (before it exists) one agent per agents/*.md with default settings. */
export async function readConfig(teamFolder: string): Promise<TeamConfig> {
  const file = join(teamFolder, TEAM_FILE)
  if (existsSync(file)) {
    return parseConfig(JSON.parse(await readFile(file, 'utf8')))
  }
  const promptFiles = existsSync(join(teamFolder, 'agents')) ? await readdir(join(teamFolder, 'agents')) : []
  return parseConfig({
    teams: [],
    agents: promptFiles
      .filter((name) => name.endsWith('.md'))
      .map((name) => {
        const id = name.slice(0, -3)
        return { id, name: id.charAt(0).toUpperCase() + id.slice(1), role: 'Agent', agent: 'claude' }
      })
  })
}

/** Rename errors Windows gives for a moment while another process (a CLI command, a virus scan) has the target open. */
const BUSY_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_TRIES = 10

async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temporary, content, 'utf8')
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(temporary, file)
      return
    } catch (error) {
      if (attempt >= RENAME_TRIES || !BUSY_RENAME.has(String((error as { code?: unknown }).code))) {
        await rm(temporary, { force: true }).catch(() => undefined)
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt))
    }
  }
}

export async function writeConfig(teamFolder: string, config: TeamConfig): Promise<void> {
  const saved: TeamConfig = { ...config, renamed: normalizeRenamed(config.renamed, config.agents) }
  await writeAtomic(join(teamFolder, TEAM_FILE), `${JSON.stringify(saved, null, 2)}\n`)
}

const promptFile = (teamFolder: string, kind: 'agents' | 'teams', id: string) =>
  join(teamFolder, kind === 'agents' ? 'agents' : 'teams', `${id}.md`)

async function readPrompt(teamFolder: string, kind: 'agents' | 'teams', id: string): Promise<string> {
  const file = promptFile(teamFolder, kind, id)
  return existsSync(file) ? (await readFile(file, 'utf8')).replace(/\r\n/g, '\n') : ''
}

/** A team prompt that is empty has no file, so specs get nothing for it. */
async function writePrompt(teamFolder: string, kind: 'agents' | 'teams', id: string, prompt: string): Promise<void> {
  const file = promptFile(teamFolder, kind, id)
  const body = normalizePrompt(prompt).trim()
  if (!body && kind === 'teams') {
    if (existsSync(file)) await moveToTrash(file, id)
    return
  }
  await writeAtomic(file, `${body}\n`)
}

async function moveToTrash(file: string, id: string): Promise<void> {
  const trash = join(dirname(file), '.trash')
  await mkdir(trash, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  await rename(file, join(trash, `${id}-${stamp}.md`))
}

/** Spec files per agent, by the owner the board reads from each file name: a current ID, or an old one `renamed` leads back. */
export async function specCounts(teamFolder: string, ids: string[], renamed: Record<string, string> = {}): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}
  const tasks = join(teamFolder, 'tasks')
  if (!existsSync(tasks)) return counts
  for (const entry of await readdir(tasks, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue
    const owner = specOwnerWithRenamed(entry.name.slice(0, -3), ids, renamed)
    if (owner) counts[owner] = (counts[owner] ?? 0) + 1
  }
  return counts
}

export async function readTeamState(teamFolder: string): Promise<TeamState> {
  const config = await readConfig(teamFolder)
  const agents: Record<string, string> = {}
  const teams: Record<string, string> = {}
  for (const agent of config.agents) agents[agent.id] = await readPrompt(teamFolder, 'agents', agent.id)
  for (const team of config.teams) teams[team.id] = await readPrompt(teamFolder, 'teams', team.id)
  return { config, prompts: { agents, teams }, specCounts: await specCounts(teamFolder, config.agents.map((agent) => agent.id), config.renamed) }
}

function fail(errors: string[]): never {
  throw new TeamError(errors.join(' '))
}

/** The ID an agent will have once saved; the worker checks it to refuse renaming an agent that is working. */
export function agentIdAfterSave(config: TeamConfig, input: Partial<Agent>, create: boolean): string {
  const requested = text(input.id, 32).toLowerCase()
  const ids = config.agents.map((agent) => agent.id)
  if (create) return requested || nextAgentId(ids, null, text(input.name, 60), config.renamed)
  return ids.includes(requested) ? nextAgentId(ids, requested, text(input.name, 60), config.renamed) : requested
}

type AgentName = { id: string; name: string }
type FormerName = { ids: string[]; name: string }

/** The first heading of a prompt and that line with the new name, when it is `# <old name> — <role>` or `# <old name>`. */
export function headingRename(prompt: string, oldName: string, newName: string): { before: string; after: string } | null {
  const line = prompt.split('\n').find((entry) => /^#{1,6}\s/.test(entry))
  const match = line === undefined ? null : /^(#[ \t]+)(.+?)([ \t]+[—–-][ \t]+.*?)?([ \t]*\r?)$/.exec(line)
  if (!line || !match || match[2].trim().toLowerCase() !== oldName.trim().toLowerCase()) return null
  return { before: line, after: `${match[1]}${newName}${match[3] ?? ''}${match[4]}` }
}

/** The prompt with its first heading naming the agent's new name; the rest stays as it is. */
export function renamePromptHeading(prompt: string, oldName: string, newName: string): string {
  const change = headingRename(prompt, oldName, newName)
  if (!change) return prompt
  const lines = prompt.split('\n')
  lines[lines.indexOf(change.before)] = change.after
  return lines.join('\n')
}

/** A line's agent after a rename (`agent-archive` → `agent-b`, `Agent Archive` → `Agent B`, `Agent Archive (agent-archive)` → `Agent B (agent-b)`); null when it names someone else. */
function renamedRef(value: string, from: FormerName, to: AgentName): string | null {
  const raw = value.trim()
  const inParens = /\(([a-z][a-z0-9-]*)\)$/i.exec(raw)?.[1]
  if (inParens) return from.ids.includes(inParens.toLowerCase()) ? `${to.name} (${to.id})` : null
  if (from.ids.includes(raw)) return to.id
  if (raw.toLowerCase() === from.name.toLowerCase()) return to.name
  return from.ids.includes(raw.toLowerCase()) ? to.id : null
}

const AGENT_LINE = /^(\*\*(?:Assignee|Reviewer):\*\*[ \t]*)(.*?)([ \t]*)$/gim

/**
 * The spec with its `**Assignee:**` and `**Reviewer:**` lines naming the renamed agent (by an ID it had or its old
 * name) rewritten to the new one. `names` says whether a line's value reached the agent in the team before the
 * save: a name two agents share (an inactive dewi and an active dewi-2, both Dewi) reaches the one the board starts,
 * and that line is left alone when the other is renamed. Only the brief is read (below the first `---`, above
 * `## Review`), as the reader (board-read.ts) reads these lines; every other byte stays.
 */
export function renameAgentLines(spec: string, from: FormerName, to: AgentName, names: (ref: string) => boolean): string {
  const separator = /^---[ \t]*$/m.exec(spec)
  const start = separator ? separator.index + separator[0].length : 0
  const review = /^## Review[ \t]*$/m.exec(spec.slice(start))
  const end = review ? start + review.index : spec.length
  const brief = spec.slice(start, end).replace(AGENT_LINE, (whole: string, lead: string, value: string, tail: string) => {
    const next = names(value) ? renamedRef(value, from, to) : null
    return next === null ? whole : `${lead}${next}${tail}`
  })
  return spec.slice(0, start) + brief + spec.slice(end)
}

/** The spec with the prompt heading in its head (above the first `---`) renamed; unchanged without that line. */
function renameHeadHeading(spec: string, heading: { before: string; after: string }): string {
  const separator = /^---[ \t]*$/m.exec(spec)
  if (!separator) return spec
  const bare = (line: string) => line.replace(/\r$/, '')
  const lines = spec.slice(0, separator.index).split('\n')
  const index = lines.findIndex((line) => bare(line) === bare(heading.before))
  if (index === -1) return spec
  lines[index] = bare(heading.after) + (lines[index].endsWith('\r') ? '\r' : '')
  return lines.join('\n') + spec.slice(separator.index)
}

/**
 * After a rename, the specs not started yet (`notStarted`, by spec name, as the board saw them) follow the new name:
 * their Assignee and Reviewer lines, and in the agent's own specs the prompt heading. A spec in Orca (a run record
 * names it) is left as it is even when listed: Orca links its task to the card only while its copy is the start of
 * the file, and the old ID still reaches the agent through team.json `renamed`.
 * Best effort: a spec that cannot be read or written (a file Windows holds open) is logged and skipped, so the rename
 * still moves the agent's files; its old line keeps reaching the agent through `renamed`.
 */
async function renameInSpecs(
  teamFolder: string,
  from: FormerName,
  to: AgentName,
  heading: { before: string; after: string } | null,
  notStarted: ReadonlySet<string>,
  team: { agents: Agent[]; renamed: Record<string, string> },
  log: (message: string) => void
): Promise<void> {
  const tasks = join(teamFolder, 'tasks')
  if (!existsSync(tasks) || !notStarted.size) return
  const started = new Set((await readRuns(teamFolder)).map((run) => run.key))
  const ids = team.agents.map((agent) => agent.id)
  const previousId = from.ids[0]
  const names = (ref: string) => namesAgent(ref, previousId, team.agents, team.renamed)
  for (const file of await readdir(tasks)) {
    if (!file.endsWith('.md')) continue
    const name = file.slice(0, -3)
    if (!notStarted.has(name) || started.has(`spec:${name}`)) continue
    const path = join(tasks, file)
    try {
      const before = await readFile(path, 'utf8')
      let after = renameAgentLines(before, from, to, names)
      if (heading && from.ids.includes(specOwner(name, ids) ?? '')) after = renameHeadHeading(after, heading)
      if (after !== before) await writeSpecWhole(path, after)
    } catch (error) {
      log(`Rename ${from.name} → ${to.name}: tasks/${file} keeps its old Assignee and Reviewer lines (${errorText(error)}).`)
    }
  }
}

type SpecMove = [name: string, next: string]

let taskListingForTests: (() => string[]) | undefined

/**
 * Tests only: the names the move planning reads from tasks/. A case-insensitive filesystem cannot hold two names
 * that differ only in case side by side, so a test hands the planning both. Calling with no argument restores the
 * real listing.
 */
export function setTaskListingForTests(listing?: () => string[]): void {
  taskListingForTests = listing
}

/**
 * The spec moves of an agent going from `oldId` to `newId` (<old>-<rest> → <new>-<rest>, by spec name). Refused when
 * an existing file holds a target: every spec that would move onto it is named, with its own target. Refused too when
 * two or more specs would move onto one name that no file holds (targets compared without case): each group's specs
 * are named with their own target, and groups are separated by `; `. A rename with both kinds holds both sentences,
 * the existing-file one first. Each sentence lists its specs sorted by the spec's name (the default string sort).
 * Old links rely on the original suffix.
 */
async function planSpecMoves(teamFolder: string, oldId: string, newId: string, ids: string[]): Promise<Map<string, string>> {
  const tasks = join(teamFolder, 'tasks')
  const moves = new Map<string, string>()
  if (!existsSync(tasks)) return moves
  const entries = taskListingForTests ? taskListingForTests() : await readdir(tasks)
  for (const file of entries.filter((file) => file.endsWith('.md'))) {
    const name = file.slice(0, -3)
    if (specOwner(name, ids) === oldId) moves.set(name, `${newId}-${name.slice(oldId.length + 1)}`)
  }
  const occupied = new Set(entries.map(foldOrdinalCase))
  const ontoExistingFile: SpecMove[] = []
  const sharingAName = new Map<string, SpecMove[]>()
  for (const [name, next] of [...moves].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const target = foldOrdinalCase(`${next}.md`)
    if (occupied.has(target)) {
      ontoExistingFile.push([name, next])
      continue
    }
    const group = sharingAName.get(target)
    if (group) group.push([name, next])
    else sharingAName.set(target, [[name, next]])
  }
  const list = (group: SpecMove[]) => group.map(([name, next]) => `tasks/${name}.md → tasks/${next}.md`).join(', ')
  const errors: string[] = []
  if (ontoExistingFile.length) {
    errors.push(`Renaming ${oldId} to ${newId} would move a spec onto a file that already exists (${list(ontoExistingFile)}). Rename or remove that file first, or choose another name.`)
  }
  const shared = [...sharingAName.values()].filter((group) => group.length > 1)
  if (shared.length) {
    errors.push(`Renaming ${oldId} to ${newId} would move more than one spec onto the same name (${shared.map(list).join('; ')}). Rename or remove all but one of them first, or choose another name.`)
  }
  if (errors.length) fail(errors)
  return moves
}

type AgentRenameHooks = {
  agent: (from: readonly string[], to: string) => Promise<void>
  spec: (from: string, to: string) => Promise<void>
}

/**
 * Moves an agent to a new ID: its specs (`moves`, from planSpecMoves), the `**Reviews:**` links that point at them
 * in the specs not started yet (`notStarted`, by spec name before the move), the board's run records, the cards'
 * state/history/ files and their long steer updates in state/steers/. A spec in Orca keeps its text, as renameInSpecs
 * leaves it: its old link still reaches the card through team.json `renamed` (linkedSpecFile, board-read.ts).
 * The prompt file is moved by saveAgent.
 * The link rewrite is best effort, as in renameInSpecs: a spec that cannot be read or written is logged and skipped,
 * so the run records still move; its old link keeps reaching the card through `renamed`.
 */
async function moveAgentSpecs(
  teamFolder: string,
  oldId: string,
  newId: string,
  moves: ReadonlyMap<string, string>,
  notStarted: ReadonlySet<string>,
  log: (message: string) => void,
  onSpecMoved?: AgentRenameHooks['spec']
): Promise<void> {
  if (!moves.size) return
  const tasks = join(teamFolder, 'tasks')
  for (const [name, next] of moves) {
    await rename(join(tasks, `${name}.md`), join(tasks, `${next}.md`))
    try {
      await onSpecMoved?.(name, next)
    } catch (error) {
      log(`Rename ${oldId} → ${newId}: waiting records for tasks/${next}.md could not be moved (${errorText(error)}).`)
    }
  }
  const started = new Set((await readRuns(teamFolder)).map((run) => run.key))
  const formerName = new Map([...moves].map(([from, to]) => [to, from]))
  for (const file of await readdir(tasks)) {
    if (!file.endsWith('.md')) continue
    const name = formerName.get(file.slice(0, -3)) ?? file.slice(0, -3)
    if (!notStarted.has(name) || started.has(`spec:${name}`)) continue
    const path = join(tasks, file)
    try {
      const before = await readFile(path, 'utf8')
      const after = before.replace(/^(\*\*Reviews:\*\*\s*tasks\/)([^\s]+)\.md/gm, (whole, lead: string, target: string) => {
        const next = moves.get(target)
        return next === undefined ? whole : `${lead}${next}.md`
      })
      if (after !== before) await writeSpecWhole(path, after)
    } catch (error) {
      log(`Rename ${oldId} → ${newId}: tasks/${file} keeps its old Reviews link (${errorText(error)}).`)
    }
  }
  await renameRunRecords(teamFolder, new Map(moves), oldId, newId)
  await renameCardHistories(teamFolder, moves, log)
  await renameSteerFiles(teamFolder, moves, log)
}

/**
 * A new agent gets its ID from its name and a random colour from the palette. A renamed agent gets a new ID
 * from its new name (nextAgentId) and its files move with it: agents/<new>.md replaces agents/<old>.md, and
 * its specs are renamed. team.json `renamed` maps the old ID to the new one; the prompt's first heading takes the
 * new name, and so do the Assignee and Reviewer lines and `**Reviews:**` links of the specs in `notStarted` (spec
 * names the board saw not started). The hooks let the worker move its storage records after each file change succeeds.
 * Hook failures and specs that could not be rewritten are logged. A role typed in the Role picker is added to team.json's roles.
 */
export async function saveAgent(
  teamFolder: string,
  input: Partial<Agent>,
  prompt: string,
  create: boolean,
  notStarted: ReadonlySet<string> = new Set(),
  log: (message: string) => void = () => undefined,
  onRename?: AgentRenameHooks
): Promise<TeamState> {
  const config = await readConfig(teamFolder)
  const ids = config.agents.map((agent) => agent.id)
  // The team as it was: a spec line follows the rename only when it reached this agent then.
  const before = { agents: [...config.agents], renamed: { ...config.renamed } }
  const requested = text(input.id, 32).toLowerCase()
  const current = create ? null : requested
  const index = current === null ? -1 : config.agents.findIndex((agent) => agent.id === current)
  if (!create && index === -1) fail([`There is no agent with ID "${requested}".`])
  const id = agentIdAfterSave(config, input, create)
  if (create && ids.includes(id)) fail([`An agent with ID "${id}" already exists.`])
  const previous = index === -1 ? null : config.agents[index]
  const color = create ? randomColor(config.agents.map((agent) => agent.color)) : (input.color ?? previous?.color)
  const agent = normalizeAgent({ ...previous, ...input, id, color, note: input.note ?? previous?.note }, index === -1 ? config.agents.length : index)
  const errors = validateAgent(agent, config)
  if (errors.length) fail(errors)
  if (index === -1) config.agents.push(agent)
  else config.agents[index] = agent
  if (agent.role && !config.roles.includes(agent.role)) config.roles.push(agent.role)
  const movesId = current !== null && current !== agent.id
  const renamed = previous !== null && (movesId || previous.name !== agent.name)
  const from = previous ? { ids: [previous.id, ...renamedFrom(previous.id, config.renamed)], name: previous.name } : null
  // Planned before anything is written, so a refused move changes nothing.
  const moves = current && movesId ? await planSpecMoves(teamFolder, current, agent.id, [...ids, agent.id]) : new Map<string, string>()
  if (current && movesId) {
    if (config.board.lead === current) config.board = { ...config.board, lead: agent.id }
    if (config.board.resolver === current) config.board = { ...config.board, resolver: agent.id }
    config.renamed = followRename(config.renamed, current, agent.id)
  }
  const heading = renamed && previous ? headingRename(await readPrompt(teamFolder, 'agents', previous.id), previous.name, agent.name) : null
  await writePrompt(teamFolder, 'agents', agent.id, renamed && previous ? renamePromptHeading(prompt, previous.name, agent.name) : prompt)
  await writeConfig(teamFolder, config)
  if (movesId && from) {
    try {
      await onRename?.agent(from.ids, agent.id)
    } catch (error) {
      log(`Rename ${current} → ${agent.id}: queued worker choices could not be updated (${errorText(error)}).`)
    }
  }
  if (renamed && from) {
    // team.json already names the new ID: whatever the line rewrite meets, the files must move with it.
    await renameInSpecs(teamFolder, from, agent, heading, notStarted, before, log).catch((error: unknown) =>
      log(`Rename ${from.name} → ${agent.name}: the specs keep their old Assignee and Reviewer lines (${errorText(error)}).`)
    )
  }
  if (current && movesId) {
    await moveAgentSpecs(teamFolder, current, agent.id, moves, notStarted, log, onRename?.spec)
    const old = promptFile(teamFolder, 'agents', current)
    if (existsSync(old)) await rm(old)
  }
  return readTeamState(teamFolder)
}

/** Refused while specs in tasks/ name the agent: they are its history, so deactivate it instead. */
export async function deleteAgent(teamFolder: string, id: string): Promise<TeamState> {
  const config = await readConfig(teamFolder)
  if (!config.agents.some((agent) => agent.id === id)) fail([`There is no agent with ID "${id}".`])
  const count = (await specCounts(teamFolder, config.agents.map((agent) => agent.id), config.renamed))[id] ?? 0
  if (count) fail([`${id} has ${count} spec file(s) in tasks/. Deactivate the agent instead of deleting it.`])
  if (config.board.lead === id && config.board.picker === 'lead') fail([`${id} picks the agents for the board. Choose another picker or lead in Settings → Decisions first.`])
  config.agents = config.agents.filter((agent) => agent.id !== id)
  if (config.board.lead === id) config.board = { ...config.board, lead: null }
  // Merge conflicts go back to each task's worker.
  if (config.board.resolver === id) config.board = { ...config.board, resolver: null }
  const file = promptFile(teamFolder, 'agents', id)
  if (existsSync(file)) await moveToTrash(file, id)
  await writeConfig(teamFolder, config)
  return readTeamState(teamFolder)
}

/** The team as one JSON object, prompts included (Settings → Export). */
export async function exportTeam(teamFolder: string, now: Date = new Date()): Promise<TeamExport> {
  const state = await readTeamState(teamFolder)
  return {
    format: 'orchestra-board-team',
    version: 1,
    exportedAt: now.toISOString(),
    roles: state.config.roles.filter((role) => !PRESET_ROLES.includes(role)),
    board: state.config.board,
    teams: state.config.teams.map((team) => ({ ...team, prompt: state.prompts.teams[team.id] ?? '' })),
    agents: state.config.agents.map((agent) => ({ ...agent, prompt: state.prompts.agents[agent.id] ?? '' }))
  }
}

/**
 * Adds an export's teams and agents, and updates the ones whose ID already exists; nothing is deleted. A plain
 * team.json works too (no prompts: existing prompt files stay). Everything is checked before anything is written.
 */
export async function importTeam(teamFolder: string, data: unknown): Promise<{ state: TeamState; message: string }> {
  const value = data && typeof data === 'object' ? (data as Partial<TeamExport> & { format?: unknown }) : null
  if (!value || (value.format !== undefined && value.format !== 'orchestra-board-team')) fail(['This file is not an Orchestra Board team export.'])
  const rawTeams = Array.isArray(value.teams) ? value.teams : []
  const rawAgents = Array.isArray(value.agents) ? value.agents : []
  if (!rawTeams.length && !rawAgents.length) fail(['The file has no agents and no teams.'])
  const config = await readConfig(teamFolder)
  const errors: string[] = []
  const prompts: Array<{ kind: 'agents' | 'teams'; id: string; text: string }> = []
  const count = { teamsNew: 0, teamsUpdated: 0, agentsNew: 0, agentsUpdated: 0 }
  for (const raw of rawTeams) {
    const team = normalizeTeam(raw)
    const problems = validateTeam(team)
    if (problems.length) {
      errors.push(`Team "${team.name || team.id || '?'}": ${problems.join(' ')}`)
      continue
    }
    const index = config.teams.findIndex((entry) => entry.id === team.id)
    if (index === -1) {
      config.teams.push(team)
      count.teamsNew += 1
    } else {
      config.teams[index] = team
      count.teamsUpdated += 1
    }
    if (typeof raw.prompt === 'string') prompts.push({ kind: 'teams', id: team.id, text: raw.prompt })
  }
  for (const raw of rawAgents) {
    const index = config.agents.findIndex((entry) => entry.id === text(raw.id, 32).toLowerCase())
    const agent = normalizeAgent({ ...(index === -1 ? {} : config.agents[index]), ...raw }, index === -1 ? config.agents.length : index)
    const problems = validateAgent(agent, config)
    if (problems.length) {
      errors.push(`Agent "${agent.name || agent.id || '?'}": ${problems.join(' ')}`)
      continue
    }
    if (index === -1) {
      config.agents.push(agent)
      count.agentsNew += 1
    } else {
      config.agents[index] = agent
      count.agentsUpdated += 1
    }
    if (agent.role && !config.roles.includes(agent.role)) config.roles.push(agent.role)
    if (typeof raw.prompt === 'string') prompts.push({ kind: 'agents', id: agent.id, text: raw.prompt })
  }
  for (const role of Array.isArray(value.roles) ? value.roles : []) {
    const name = text(role, 120)
    if (name && !config.roles.includes(name)) config.roles.push(name)
  }
  if (value.board) {
    const board = normalizeBoard(value.board)
    const problems = validateBoard(board, config)
    if (problems.length) errors.push(`Decisions: ${problems.join(' ')}`)
    else config.board = board
  }
  if (errors.length) fail(['Nothing was imported.', ...errors])
  for (const prompt of prompts) await writePrompt(teamFolder, prompt.kind, prompt.id, prompt.text)
  await writeConfig(teamFolder, config)
  const part = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
  const agents = count.agentsNew + count.agentsUpdated
  const teams = count.teamsNew + count.teamsUpdated
  const message = `Imported ${part(agents, 'agent')} (${count.agentsNew} new, ${count.agentsUpdated} updated) and ${part(teams, 'team')} (${count.teamsNew} new, ${count.teamsUpdated} updated).`
  return { state: await readTeamState(teamFolder), message }
}

export async function saveTeam(teamFolder: string, input: Partial<Team>, prompt: string, create: boolean): Promise<TeamState> {
  const config = await readConfig(teamFolder)
  const requested = text(input.id, 32).toLowerCase()
  const id = create && !requested ? idFromName(text(input.name, 60), config.teams.map((entry) => entry.id)) : requested
  const team = normalizeTeam({ ...input, id })
  const index = config.teams.findIndex((entry) => entry.id === team.id)
  if (create && index !== -1) fail([`A team with ID "${team.id}" already exists.`])
  if (!create && index === -1) fail([`There is no team with ID "${team.id}".`])
  const errors = validateTeam(team)
  if (errors.length) fail(errors)
  if (index === -1) config.teams.push(team)
  else config.teams[index] = team
  await writePrompt(teamFolder, 'teams', team.id, prompt)
  await writeConfig(teamFolder, config)
  return readTeamState(teamFolder)
}

export async function deleteTeam(teamFolder: string, id: string): Promise<TeamState> {
  const config = await readConfig(teamFolder)
  if (!config.teams.some((team) => team.id === id)) fail([`There is no team with ID "${id}".`])
  const members = config.agents.filter((agent) => agent.team === id).map((agent) => agent.name)
  if (members.length) fail([`Move ${members.join(', ')} to another team first.`])
  config.teams = config.teams.filter((team) => team.id !== id)
  const file = promptFile(teamFolder, 'teams', id)
  if (existsSync(file)) await moveToTrash(file, id)
  await writeConfig(teamFolder, config)
  return readTeamState(teamFolder)
}
