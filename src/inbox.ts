// Tasks from agents. An agent (in a session the board started, or any CLI) writes one Markdown file per task
// in <team folder>/inbox; the worker turns each into a spec, Jev picks the worker that fits, and the board
// starts it when Jev is sure. CREATING-TASKS.md tells agents how. Node only: never imported by the editor.
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { CLIS_WITHOUT_EFFORT, launchFlags, SCRIPT_CLIS } from './launch'
import type { Agent, BoardPolicy, Priority } from './protocol'

export const INBOX_DIR = 'inbox'
export const GUIDE_FILE = 'CREATING-TASKS.md'
/** A file is read once it has not changed for this long, so a half-written file is never imported. */
export const INBOX_QUIET_MS = 2_000

export type InboxTask = { title: string; priority: Exclude<Priority, '-'>; from: string | null; brief: string }

/** One inbox file: `# Task: <title>`, optional `**Priority:**` and `**From:**` lines, then the brief. */
export function parseInboxTask(text: string): InboxTask | { error: string } {
  const lines = text.replace(/^﻿/, '').replace(/\r\n/g, '\n').split('\n')
  let title = ''
  let priority: InboxTask['priority'] = 'P2'
  let from: string | null = null
  const rest: string[] = []
  for (const line of lines) {
    const heading = !title ? /^#\s+(?:Task:\s*)?(.+?)\s*$/i.exec(line) : null
    if (heading) {
      title = heading[1].trim()
      continue
    }
    const level = /^\*\*Priority:\*\*\s*(P[123])\b/i.exec(line)
    if (level) {
      priority = level[1].toUpperCase() as InboxTask['priority']
      continue
    }
    const source = /^\*\*From:\*\*\s*(.+?)\s*$/i.exec(line)
    if (source) {
      from = source[1]
      continue
    }
    if (title) rest.push(line)
  }
  if (!title) return { error: 'It has no "# Task: <title>" line.' }
  // A line that is only `---` would split the spec in two (board.ps1 reads the brief after the first one).
  const brief = rest.join('\n').replace(/^---\s*$/gm, '***').trim()
  return { title: title.replace(/\s+/g, ' ').slice(0, 200), priority, from, brief }
}

/** The brief a spec gets: who proposed it, then the agent's brief. */
export function inboxBrief(task: InboxTask, agents: Agent[]): string {
  const from = task.from
  if (!from) return task.brief
  const source = agents.find((agent) => agent.id === from.toLowerCase())
  const line = `**From:** ${source ? `${source.name} (${source.id})` : from}, through inbox/\n\n`
  return `${line}${task.brief}`
}

const TEMPLATE_FILE = join('templates', 'task-brief.md')
/** The brief CREATING-TASKS.md gives agents, and New task's when the team has no templates/task-brief.md. */
export const DEFAULT_BRIEF = `# Task: <short title>

**Priority:** P1 | P2 | P3

## Goal
<One sentence: what must be true when this is done.>

## Context
<The current behaviour, and what the worker needs to know: contracts, files to read.>

Decisions taken:
- <A decision>: <its reason>

## Scope
<The desired behaviour: what the change does, and the interfaces it touches.>

## Out of scope
- <What this task leaves as it is>

## Acceptance criteria
- [ ] <A check anyone can run or see on its own>`

/** How an agent gathers what a brief needs before it writes one: in CREATING-TASKS.md and ORCHESTRA.md's `task`. */
export const ASKING_RULES = [
  'Look up whatever the repository or the board can answer (the code, the files in the team folder, the cards in tasks/) yourself; never ask the person that.',
  'Ask the person the rest in rounds. Each round holds only the questions whose prerequisites are settled, numbered, each with your recommended answer, so the person can agree or change one by its number.',
  'Ask another round until nothing in the brief is assumed. Only then write the file, with every answer in it: each decision under "Decisions taken", with its reason.',
]
const askingSteps = () => ASKING_RULES.map((rule, index) => `${index + 1}. ${rule}`).join('\n')

const indent = (text: string) =>
  text
    .replace(/\r\n/g, '\n')
    .trim()
    .split('\n')
    .map((line) => (line ? `    ${line}` : ''))
    .join('\n')

/** `boardScript`: the plugin's board.ps1, for `orchestra-board board` (its path changes with the plugin, so the board writes it). */
export type GuideTeam = { board: BoardPolicy; agents: Agent[]; template: string | null; boardScript?: string | null }

/**
 * CREATING-TASKS.md: where agents put tasks, the brief to fill in (the team's templates/task-brief.md when it
 * has one, so tasks from sessions read like tasks from New task), and who picks the worker.
 */
export function guideText(teamFolder: string, team: GuideTeam): string {
  const inbox = join(teamFolder, INBOX_DIR)
  const workers = team.agents.filter((agent) => agent.active && agent.agent)
  const lead = team.board.lead ? team.agents.find((agent) => agent.id === team.board.lead) : null
  const byLead = team.board.picker === 'lead'
  const who =
    team.board.picker === 'lead'
      ? `the board assigns the agent on its **Assignee:** line, as the lead${lead ? ` (${lead.name})` : ''} picked, and starts it at once. Without a valid **Assignee:** line the card waits in Backlog until a person picks.`
      : team.board.picker === 'me'
        ? 'a person picks who does it, on the board. An **Assignee:** line is shown to them as a suggestion.'
        : "Jev, the board's judge, picks the agent that fits it best. When Jev is sure, the board starts that agent at once; otherwise the card waits in Backlog until a person picks."
  const brief = team.template
    ? `Fill in the team's brief template (${TEMPLATE_FILE.replace(/\\/g, '/')}), every section:\n\n${indent(team.template)}`
    : `Use this brief:\n\n${indent(DEFAULT_BRIEF)}`
  const roster = byLead
    ? `\n## The team\n\nName one of these agents (by ID) on the **Assignee:** and **Reviewer:** lines; the reviewer is never the assignee.\n\n| ID | Name | Role |\n|---|---|---|\n${workers.map((agent) => `| ${agent.id} | ${agent.name} | ${agent.role} |`).join('\n')}\n`
    : ''
  return `# Creating tasks for Orchestra Board

Written by the Orchestra Board plugin; it rewrites this file when the team or its template changes.

Write each task as its own Markdown file in:

    ${inbox}

The board turns every file there into a card, then ${who}

## The brief

${brief}

Under the **Priority:** line, add the lines that apply:

    **From:** <your agent id>
    **Assignee:** <agent id>${byLead ? '   (required: who does it)' : '   (optional: a suggestion)'}
    **Reviewer:** <agent id>${byLead ? '   (who reviews it)' : '   (optional: a suggestion)'}
    **Depends on:** <exact title of another task>; <another title>
    **Branch:** current | <an existing branch>

- **Depends on:** the card waits in Backlog and the board starts it once every task named there is Done. The board reads only these lines, not a Dependencies section.
- **Branch:** ${team.board.branch === 'new' ? 'leave it out and the task gets a new branch and worktree of its own; current runs it in the current checkout.' : 'leave it out and the task runs in the current checkout; name a branch to run it there.'}
${roster}
## Before you write

${askingSteps()}

## Rules

- One task per file, with any name that ends in .md, for example add-login-endpoint.md.
- Write the whole file at once. The board reads a file about two seconds after it last changed, then moves it to processed/ (or to rejected/ when it has no "# Task:" title).
- Write each brief so one worker can finish it alone: workers do not see your conversation.
- Name files by their path from the repository root, such as src/worker.ts, never by the absolute path of a checkout. A worker may run in a worktree of its own, and an absolute path sends it to edit another checkout.
- Describe behaviour and interfaces: what the change does and the commands, functions, messages or screens it touches, not each edit. Files you name are hints for the worker; never point at line numbers, which change.
- Whatever the template, the brief says the current and the desired behaviour, the decisions taken with their reasons, and what is out of scope.
- Write each acceptance criterion so it can be checked on its own: one check per item, saying what to run or look at.
- Do not write to tasks/ yourself, and do not put a line that is only --- in a brief.
- ${START_RULE}
`
}

/** Writes inbox/, CREATING-TASKS.md, sessions/<id>.md and session.ps1 when they are missing or out of date. */
export async function ensureGuide(teamFolder: string, team: Omit<GuideTeam, 'template'>): Promise<void> {
  await mkdir(join(teamFolder, INBOX_DIR), { recursive: true })
  const templateFile = join(teamFolder, TEMPLATE_FILE)
  const template = existsSync(templateFile) ? await readFile(templateFile, 'utf8') : null
  await writeIfChanged(join(teamFolder, GUIDE_FILE), guideText(teamFolder, { ...team, template }))
  await ensureSessions(teamFolder, team)
  await ensureCommands(teamFolder, team)
}

export const COMMANDS_FILE = 'ORCHESTRA.md'
/** Marks the Claude Code skill as the board's: never written over, or removed, without it. */
export const SKILL_MARKER = 'orchestra-board-skill'
export const skillPath = (repoRoot: string) => join(repoRoot, '.claude', 'skills', 'orchestra-board', 'SKILL.md')

/**
 * ORCHESTRA.md: the `orchestra-board` command. A CLI agent (Claude Code through the skill, any other CLI when told
 * to read this file) does what the person typed after `orchestra-board`. Nothing is installed: the commands run
 * `orca`, pwsh and the team folder's own scripts.
 */
export function commandsText(teamFolder: string, team: Omit<GuideTeam, 'template'>): string {
  const repo = dirname(teamFolder)
  const session = join(teamFolder, SESSION_SCRIPT)
  const board = team.boardScript ? `pwsh -NoLogo -NoProfile -File "${team.boardScript}" -TeamFolder "${teamFolder}"` : null
  return `# orchestra-board commands

Written by the Orchestra Board plugin; it rewrites this file. When the person types \`orchestra-board <command>\` (or \`/orchestra-board <command>\`), do what that command says below, and nothing more. With no command, do \`help\`.

- Team folder: ${teamFolder}
- Repository: ${repo}

Starting agents: ${START_RULE}

## help

Show this list, as it is:

    orchestra-board setup                        check the setup and say what is left to do
    orchestra-board agents                       list the agents
    orchestra-board agent <name> [topic]         this session becomes that agent, on this session's CLI and model
    orchestra-board agent <name> [topic] --new   start that agent in a new Orca tab, on its own CLI, model and effort
    orchestra-board board                        show the board's columns
    orchestra-board task <title>                 write a task for the board, as CREATING-TASKS.md says
    orchestra-board help                         this list

Names or IDs both work for agents. Other CLIs use the same commands after reading ${join(teamFolder, COMMANDS_FILE)}.

## setup

Check each item without changing anything, then answer with a checklist (done or to do, with the fix) and the one next step:

1. The board plugin runs: \`orca plugin list\` lists orchestra-board as running. Fix: in Orca, enable the plugin, then run the palette command "Orchestra Board: Open board".
2. The team: ${join(teamFolder, 'team.json')} has at least one active agent with an Agent CLI ("agent" not null). Fix: Orchestra Board → Settings → Agents → Add agent.
3. Who picks the agents (team.json "board.picker"): jev needs a TypeSafe key, which only the board can see (Settings → Decisions says whether one is saved); lead needs "board.lead"; me needs nothing.
4. Where tasks run (team.json "board.branch"): for "new", \`orca worktree list\` must show ${repo}. Fix: add the repository to Orca, or choose "The current checkout" in Settings → Board.
5. The board's files: ${join(teamFolder, GUIDE_FILE)}, ${join(teamFolder, SESSIONS_DIR)} and ${session} exist (the board writes them when it opens).
6. PowerShell 7: \`pwsh -v\` works.

## agents

Read ${join(teamFolder, 'team.json')} and list every agent: name, ID, role, CLI (or "lead, no CLI") and whether it is active.

## agent <name> [topic]

Find the agent by name or ID in team.json. Read ${join(teamFolder, SESSIONS_DIR)}/<id>.md and follow it from now on: in this session you are that agent. Start on the topic if there is one; otherwise ask what we are working on.

This session keeps the CLI, model and effort it already runs on, not the ones set for the agent in Settings → Agents. To run on the agent's own CLI, model and effort, use \`agent <name> [topic] --new\` instead.

## agent <name> [topic] --new

Find the agent's ID in team.json, then run exactly this one command (leave out any " \` $ % in the topic):

    pwsh -NoLogo -NoProfile -File "${session}" <id> "<topic>" -NewTab

Do not add -Cli, -Model or -Effort: the script reads the agent's CLI, model and effort from Settings. Then say in one line that the agent started in a new tab. Do not do that agent's work in this session.

## board

${board ? `Run this and show its output as it is:\n\n    ${board}` : 'Open the board in Orca: the palette command "Orchestra Board: Open board".'}

## task <title>

Write one task for the board as ${join(teamFolder, GUIDE_FILE)} describes:

${askingSteps()}
${ASKING_RULES.length + 1}. Write the file to ${join(teamFolder, INBOX_DIR)}, and say which file you wrote.
`
}

/** The Claude Code skill: `orchestra-board help` (with or without /) runs the command from ORCHESTRA.md. */
export function skillText(teamFolder: string): string {
  const folder = basename(teamFolder)
  return `---
name: orchestra-board
description: Orchestra Board commands for this repository's agent team. Use when the user types "orchestra-board" with a command (setup, help, agents, agent <name>, board, task), or /orchestra-board, or asks to set up the board or call a board agent by name.
---
<!-- ${SKILL_MARKER}: written by the Orchestra Board plugin; it rewrites this file. Turn it off in Settings → Board. -->

Do the \`orchestra-board\` command the user typed, as ${folder}/${COMMANDS_FILE} (at the repository root) describes. With no command, do \`help\`.
`
}

/** ORCHESTRA.md always; the skill while `board.commands` is on, and never over a skill that is not ours. */
async function ensureCommands(teamFolder: string, team: Omit<GuideTeam, 'template'>): Promise<void> {
  await writeIfChanged(join(teamFolder, COMMANDS_FILE), commandsText(teamFolder, team))
  const file = skillPath(dirname(teamFolder))
  const ours = existsSync(file) && (await readFile(file, 'utf8')).includes(SKILL_MARKER)
  if (!team.board.commands) {
    if (ours) {
      await rm(file)
      await rmdir(dirname(file)).catch(() => undefined)
    }
    return
  }
  if (existsSync(file) && !ours) return
  await mkdir(dirname(file), { recursive: true })
  await writeIfChanged(file, skillText(teamFolder))
}

export type InboxEntry = { file: string; name: string; text: string }

/** The inbox files ready to import (unchanged for INBOX_QUIET_MS); `waiting` counts the newer ones. */
export async function readInbox(teamFolder: string, now: number = Date.now()): Promise<{ ready: InboxEntry[]; waiting: number }> {
  const dir = join(teamFolder, INBOX_DIR)
  if (!existsSync(dir)) return { ready: [], waiting: 0 }
  const ready: InboxEntry[] = []
  let waiting = 0
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
    const file = join(dir, entry.name)
    if (now - (await stat(file)).mtimeMs < INBOX_QUIET_MS) {
      waiting += 1
      continue
    }
    ready.push({ file, name: entry.name, text: await readFile(file, 'utf8') })
  }
  ready.sort((a, b) => a.name.localeCompare(b.name))
  return { ready, waiting }
}

/** Moves an imported file to inbox/processed/ or inbox/rejected/, stamped so names never collide. */
export async function archiveInboxFile(teamFolder: string, entry: InboxEntry, kind: 'processed' | 'rejected', now: Date = new Date()): Promise<void> {
  const dir = join(teamFolder, INBOX_DIR, kind)
  await mkdir(dir, { recursive: true })
  await rename(entry.file, join(dir, `${now.toISOString().replace(/[:.]/g, '-')}-${entry.name}`))
}

/**
 * How agent sessions start teammates: only through the board, which passes each agent's CLI, model and effort
 * from Settings → Agents. A session that typed its own worker-start drifted from Settings (a hand-typed
 * `--effort max` after Settings said xhigh).
 */
export const START_RULE =
  'Start teammates only through the board (Start or Review on a card, or the orchestra-board commands): never run `orca orchestration worker-start` or `orca agent launch` yourself, and never pass --model or --effort; the board starts each agent with the CLI, model and effort set for it under Agents in the board settings.'

export type SessionAgent = { agent: Agent; teamFolder: string; hasTeamPrompt: boolean; picksAgents: boolean }

/**
 * Who the agent is in a session and how it hands work to the board, on one line. It is the start of what
 * Start session types into the agent's terminal, and the whole of sessions/<id>.md, which session.ps1 and
 * any CLI already running read.
 */
export function sessionBrief(input: SessionAgent): string {
  const { agent, teamFolder } = input
  const own = join(teamFolder, 'agents', `${agent.id}.md`)
  const team = input.hasTeamPrompt && agent.team ? ` and your team's in ${join(teamFolder, 'teams', `${agent.team}.md`)}` : ''
  return [
    `You are ${agent.name}, ${agent.role}, agent "${agent.id}" of the Orchestra Board team.`,
    `Read your instructions in ${own}${team} first.`,
    'This is a working session with the person in this terminal: brainstorm, plan and investigate as they ask.',
    `When you agree on work for the team, write it as board tasks as ${join(teamFolder, GUIDE_FILE)} describes, with "**From:** ${agent.id}".`,
    input.picksAgents
      ? 'You pick the worker and the reviewer of each task (the **Assignee:** and **Reviewer:** lines); the board starts the worker at once.'
      : 'The board picks the worker of each task and starts it, so write each brief for a worker who has not seen this conversation.',
    START_RULE
  ].join(' ')
}

/** The end of a session's first message; session.ps1 adds the same sentence. */
export function topicLine(topic: string): string {
  const text = topic.replace(/\s+/g, ' ').trim()
  return text ? `Topic: ${text}` : 'Start by asking what we are working on.'
}

/** The first message of a session: one line, because Orca types it into the agent's terminal. */
export function sessionPrompt(input: SessionAgent & { topic: string }): string {
  return `${sessionBrief(input)} ${topicLine(input.topic)}`
}

export const SESSIONS_DIR = 'sessions'
export const SESSION_SCRIPT = 'session.ps1'

/** A PowerShell string literal: single quotes, a quote inside doubled. */
const psString = (text: string) => `'${text.replace(/'/g, "''")}'`

/**
 * session.ps1's flags for each CLI it starts, built by launchFlags (the one source of every start's flags) with
 * {model} and {effort} in place of the values, which the script fills in from team.json when it runs. So a change
 * in Settings → Agents applies to the next session at once, before the board rewrites any file.
 */
function scriptFlagTable(): string {
  const rows = SCRIPT_CLIS.map((cli) => {
    const model = launchFlags({ name: cli, agent: cli, model: '{model}', effort: null }, 'cli').slice(1)
    const effort = launchFlags({ name: cli, agent: cli, model: '{model}', effort: '{effort}' }, 'cli').slice(1)
    const list = (flags: string[]) => `@(${flags.map(psString).join(', ')})`
    return `  ${psString(cli)} = @{ model = ${list(model)}; effort = ${list(effort)} }`
  })
  return `$launchFlags = @{\n${rows.join('\n')}\n}`
}

/** The help's line on CLIs with no effort flag, from the same table. */
const noEffortHelp = CLIS_WITHOUT_EFFORT.length
  ? `\n${CLIS_WITHOUT_EFFORT.join(' and ')} take${CLIS_WITHOUT_EFFORT.length === 1 ? 's' : ''} no effort flag, so ${CLIS_WITHOUT_EFFORT.length === 1 ? 'it starts' : 'they start'} on the agent's model without its effort.`
  : ''

/**
 * session.ps1: a session in the terminal you are in, as Start session does in a new tab. It reads the agent's
 * CLI, model and effort from team.json and its brief from sessions/<id>.md, so the brief has one source
 * (sessionBrief), and builds the flags from the table launchFlags made (scriptFlagTable).
 */
export const SESSION_SCRIPT_TEXT = `<#
Starts a working session with an Orchestra Board agent in this terminal, as Start session on the board does
in a new tab: the agent's CLI (claude, codex or gemini), model and effort from the board's agent settings, with its brief
from sessions/<agent>.md as the first message. Written by the Orchestra Board plugin; it rewrites this file.${noEffortHelp}

  pwsh .orca-team/session.ps1 agent-a                         the agent's CLI, model and effort, in this terminal
  pwsh .orca-team/session.ps1 agent-a "plan the billing page"
  pwsh .orca-team/session.ps1 agent-a "plan billing" -NewTab  in a new Orca tab
  pwsh .orca-team/session.ps1 agent-a -Cli codex              another CLI, on its default model and effort
  pwsh .orca-team/session.ps1 agent-a -Model m -Effort high   another model (and effort) on the agent's CLI
                                                              (-Effort needs a model: with -Cli, pass -Model too)
  pwsh .orca-team/session.ps1 agent-a -PrintOnly              print the command instead of running it

Inside a CLI agent, \`orchestra-board agent agent-a\` does this for you (ORCHESTRA.md).
#>
param(
  [Parameter(Mandatory, Position = 0)][string]$Agent,
  [Parameter(Position = 1)][string]$Topic = '',
  [string]$Cli = '',
  [string]$Model = '',
  [string]$Effort = '',
  [switch]$NewTab,
  [switch]$PrintOnly
)
$ErrorActionPreference = 'Stop'
$team = Get-Content -Raw -Encoding utf8 (Join-Path $PSScriptRoot 'team.json') | ConvertFrom-Json
$entry = @($team.agents) | Where-Object { $_.id -eq $Agent -or $_.name -eq $Agent } | Select-Object -First 1
if (-not $entry -and $team.renamed) {
  # An agent renamed in Settings: its old ID leads to the new one (team.json renamed).
  $renamedTo = @($team.renamed.PSObject.Properties) | Where-Object { $_.Name -eq $Agent.ToLower() } | Select-Object -First 1
  if ($renamedTo) { $entry = @($team.agents) | Where-Object { $_.id -eq $renamedTo.Value } | Select-Object -First 1 }
}
if (-not $entry) { throw "There is no agent '$Agent'. The agents are: $((@($team.agents) | ForEach-Object { $_.id }) -join ', ')." }
if ($NewTab -and -not $PrintOnly) {
  # The new tab's shell may be cmd or PowerShell: double quotes, and no characters either one reads.
  $quote = { param($text) '"' + ("$text" -replace '["\`$%]', '') + '"' }
  $rest = @($entry.id)
  if ($Topic) { $rest += $Topic }
  if ($Cli) { $rest += @('-Cli', $Cli) }
  if ($Model) { $rest += @('-Model', $Model) }
  if ($Effort) { $rest += @('-Effort', $Effort) }
  $line = "pwsh -NoLogo -NoProfile -File $(& $quote $PSCommandPath) " + (($rest | ForEach-Object { & $quote $_ }) -join ' ')
  $repo = (Split-Path -Parent $PSScriptRoot) -replace '\\\\', '/'
  & orca terminal create --worktree "path:$repo" --title "Agent: $($entry.name)" --command $line --focus | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Orca did not open the tab. Is Orca running?' }
  Write-Output "$($entry.name) started in a new Orca tab."
  return
}
$briefFile = Join-Path $PSScriptRoot "sessions/$($entry.id).md"
if (-not (Test-Path -LiteralPath $briefFile)) { throw "There is no session brief at $briefFile yet. Open the board once and it writes one." }
$prompt = ((Get-Content -Raw -Encoding utf8 $briefFile) -replace '\\s+', ' ').Trim()
$topicText = ($Topic -replace '\\s+', ' ').Trim()
$prompt += if ($topicText) { " Topic: $topicText" } else { ' Start by asking what we are working on.' }
$command = if ($Cli) { $Cli } elseif ($entry.agent) { "$($entry.agent)" } else { throw "$($entry.name) has no Agent CLI. Pass one, for example -Cli claude." }
$useModel = if ($Model) { $Model } elseif (-not $Cli -and $entry.model) { "$($entry.model)" } else { '' }
# The agent's effort goes with the agent's own model; -Effort sets one for -Model. Without a model there is no effort.
$useEffort = if ($Effort) { $Effort } elseif (-not $Cli -and -not $Model -and $entry.effort) { "$($entry.effort)" } else { '' }
if ($useEffort -and -not $useModel) {
  # On stderr: -PrintOnly prints the command on stdout.
  [Console]::Error.WriteLine("Warning: -Effort goes with a model, and $command has none here, so it starts without the effort. Pass -Model as well.")
  $useEffort = ''
}
${scriptFlagTable()}
$flags = $launchFlags[$command]
if ($null -eq $flags) {
  Write-Host "Orchestra Board cannot start '$command' with a first message. Start it yourself and paste this:"
  Write-Host ''
  Write-Host $prompt
  return
}
$template = if ($useModel -and $useEffort) { $flags.effort } elseif ($useModel) { $flags.model } else { @() }
$cliArgs = @($template | ForEach-Object { $_.Replace('{model}', $useModel).Replace('{effort}', $useEffort) })
$arguments = if ($command -eq 'gemini') { $cliArgs + @('-i', $prompt) } else { $cliArgs + @($prompt) }
if ($PrintOnly) {
  ConvertTo-Json -Compress -InputObject @(@($command) + $arguments)
  return
}
& $command @arguments
`

/**
 * sessions/<id>.md for every agent (and none for agents that are gone) and session.ps1, rewritten only when they
 * change, so a session in any terminal starts from the same brief as Start session.
 */
async function ensureSessions(teamFolder: string, team: Omit<GuideTeam, 'template'>): Promise<void> {
  const dir = join(teamFolder, SESSIONS_DIR)
  await mkdir(dir, { recursive: true })
  const wanted = new Map<string, string>()
  for (const agent of team.agents) {
    const hasTeamPrompt = Boolean(agent.team && existsSync(join(teamFolder, 'teams', `${agent.team}.md`)))
    const picksAgents = team.board.picker === 'lead' && team.board.lead === agent.id
    wanted.set(`${agent.id}.md`, `${sessionBrief({ agent, teamFolder, hasTeamPrompt, picksAgents })}\n`)
  }
  for (const name of await readdir(dir)) {
    // force: a team edit and a board pass may both keep these files, and the other one may have removed it already.
    if (name.endsWith('.md') && !wanted.has(name)) await rm(join(dir, name), { force: true })
  }
  for (const [name, text] of wanted) await writeIfChanged(join(dir, name), text)
  await writeIfChanged(join(teamFolder, SESSION_SCRIPT), SESSION_SCRIPT_TEXT)
}

async function writeIfChanged(file: string, text: string): Promise<void> {
  if (existsSync(file) && (await readFile(file, 'utf8')) === text) return
  await writeFile(file, text, 'utf8')
}
