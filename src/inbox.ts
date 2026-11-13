// Tasks from agents. An agent (in a session the board started, or any CLI) writes one Markdown file per task
// in <team folder>/inbox; the worker turns each into a spec, Jev picks the worker that fits, and the board
// starts it when Jev is sure. CREATING-TASKS.md tells agents how. Node only: never imported by the editor.
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { CLIS_WITHOUT_EFFORT, launchFlags, SCRIPT_CLIS } from './launch'
import type { Agent, BoardPolicy, Priority } from './protocol'
import { DEFAULT_BRIEF } from './shared/brief'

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
  // A line that is only `---` would split the spec in two (the reader, src/board-read.ts, reads the brief after the first one).
  const brief = rest.join('\n').replace(/^---\s*$/gm, '***').trim()
  return { title: title.replace(/\s+/g, ' ').slice(0, 200), priority, from, brief }
}

const FOLLOW_UP_LINE = /^\*\*Follow-up of:\*\*.*$/im
const START_LINE = /^\*\*Start:\*\*\s*manual\b/im

/**
 * Whether an inbox task waits for the person's Start: it says `**Start:** manual`, or it follows up another task
 * (`**Follow-up of:**`, a lead's triage), even when its writer left the Start line out.
 */
export function startsManually(brief: string): boolean {
  return START_LINE.test(brief) || FOLLOW_UP_LINE.test(brief)
}

/**
 * The brief a spec gets: who proposed it, then the agent's brief. A follow-up without its `**Start:** manual` line
 * gets one above its `**Follow-up of:**` line, so the card always reads as one only the person starts.
 */
export function inboxBrief(task: InboxTask, agents: Agent[]): string {
  const brief = FOLLOW_UP_LINE.test(task.brief) && !START_LINE.test(task.brief) ? task.brief.replace(FOLLOW_UP_LINE, (line) => `**Start:** manual\n${line}`) : task.brief
  const from = task.from
  if (!from) return brief
  const source = agents.find((agent) => agent.id === from.toLowerCase())
  const line = `**From:** ${source ? `${source.name} (${source.id})` : from}, through inbox/\n\n`
  return `${line}${brief}`
}

const TEMPLATE_FILE = join('templates', 'task-brief.md')
export { DEFAULT_BRIEF }

/** How an agent gathers what a brief needs before it writes one: in CREATING-TASKS.md and ORCHESTRA.md's `task`. */
export const ASKING_RULES = [
  'Look up whatever the repository or the board can answer (the code, the files in the team folder, the cards in tasks/) yourself; never ask the person that.',
  'Ask the person the rest in rounds. Each round holds only the questions whose prerequisites are settled, numbered, each with your recommended answer, so the person can agree or change one by its number.',
  'Ask another round until nothing in the brief is assumed. Only then write the file, with every answer in it: each decision with its reason, under "Decisions taken" when the brief has that list, else in its context.',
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
    **Start:** manual
    **Follow-up of:** <exact title of the task this one follows up>

- **Depends on:** the card waits in Backlog and the board starts it once every task named there is Done. The board reads only these lines, not a Dependencies section.
- **Start:** manual: the card waits in Backlog until a person presses Start. The import, the picker and a **Depends on:** line never start it, even when the picker is sure; an **Assignee:** line is assigned and preselected, not started.
- **Follow-up of:** the task this one follows up, by its exact title (a lead's triage writes it). The card is marked as that task's follow-up and links back to it; a follow-up always waits for Start, as if it said **Start:** manual.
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

/** Writes inbox/, requests/, CREATING-TASKS.md, sessions/<id>.md, session.ps1, request.ps1 and tasks.ps1 when they are missing or out of date. */
export async function ensureGuide(teamFolder: string, team: Omit<GuideTeam, 'template'>): Promise<void> {
  await mkdir(join(teamFolder, INBOX_DIR), { recursive: true })
  // requests/ exists from the start, so the worker watches it and a request is served within seconds.
  await mkdir(join(teamFolder, REQUESTS_DIR), { recursive: true })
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
  const tasks = `pwsh -NoLogo -NoProfile -File "${join(teamFolder, TASKS_SCRIPT)}"`
  const request = (args: string) => `pwsh -NoLogo -NoProfile -File "${join(teamFolder, REQUEST_SCRIPT)}" ${args}`
  return `# orchestra-board commands

Written by the Orchestra Board plugin; it rewrites this file. When the person types \`orchestra-board <command>\` (or \`/orchestra-board <command>\`), do what that command says below, and nothing more. With no command, do \`help\`.

- Team folder: ${teamFolder}
- Repository: ${repo}

Starting agents: ${START_RULE}

Chat sessions: ${CHAT_SESSION_RULE}

## help

Show this list, as it is:

    orchestra-board setup                        check the setup and say what is left to do
    orchestra-board agents                       list the agents
    orchestra-board agent <name> [topic]         this session becomes that agent, on this session's CLI and model
    orchestra-board agent <name> [topic] --new   start that agent in a new Orca tab, on its own CLI, model and effort
    orchestra-board board                        show the board's columns
    orchestra-board tasks                        list the open cards: column, assignee and title
    orchestra-board task <title>                 write a task for the board, as CREATING-TASKS.md says
    orchestra-board assign <task> <agent>        put an agent on a card that has not started
    orchestra-board start <task> [agent]         start a card, as Start on the board does
    orchestra-board review <task> <agent>        start a review of an Under Review card by that agent
    orchestra-board steer <task> "<update>"      send a running card's worker an update to its task
    orchestra-board help                         this list

A <task> is a card's title or its spec file (tasks/<name>.md).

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

Find the agent by name or ID in team.json. Read ${join(teamFolder, SESSIONS_DIR)}/<id>.md and follow it from now on: in this session you are that agent.

Open with the agent's own work: run this with the agent's ID and list the lines it prints, the cards assigned to the agent and the cards whose review it owes (those end with "reviewer <id>"):

    ${tasks} -Agent <id>

Say which need the agent now: those labeled "Not started" or "Changes requested", and those it reviews labeled "Review not started". A card in progress runs in a worker session of its own: list it, do not work on it here. When it prints "No open cards.", say "No open cards for <name>." Then start on the topic if there is one; otherwise ask what we are working on.

Before the session ends (the person says goodbye, or the work agreed here is done), run the same command again and say which of the agent's cards are still open, so no work is missed. Start, assign, review and steer only with the commands below, never with \`orca orchestration\`.

This session keeps the CLI, model and effort it already runs on, not the ones set for the agent in Settings → Agents. To run on the agent's own CLI, model and effort, use \`agent <name> [topic] --new\` instead.

## agent <name> [topic] --new

Find the agent's ID in team.json, then run exactly this one command (leave out any " \` $ % in the topic):

    pwsh -NoLogo -NoProfile -File "${session}" <id> "<topic>" -NewTab

Do not add -Cli, -Model or -Effort: the script reads the agent's CLI, model and effort from Settings. Then say in one line that the agent started in a new tab. Do not do that agent's work in this session.

## board

${board ? `Run this and show its output as it is:\n\n    ${board}` : 'Open the board in Orca: the palette command "Orchestra Board: Open board".'}

## tasks

Run this and show its output as it is:

    ${tasks}

It prints one line per open card: column | assignee (- for none) | label | title | spec file, then "reviewer <id>" on a card that has a reviewer. Done cards, consults, triages and review tasks are left out: a review shows on the card it reviews. With no open card it prints "No open cards."

## assign <task> <agent>

Run exactly this one command, with the task and the agent as the person typed them (leave out any " \` $ % in them):

    ${request('assign "<task>" "<agent>"')}

## start <task> [agent]

Run exactly this one command (leave out "<agent>" when the person named none: the card's assignee starts, or the team's picker chooses):

    ${request('start "<task>" "<agent>"')}

## review <task> <agent>

Run exactly this one command:

    ${request('review "<task>" "<agent>"')}

## steer <task> "<update>"

Run exactly this one command, with the update as the person gave it (leave out any " \` $ % in it). When this session is an agent of the team (\`agent <name>\`), put that agent's ID last, so the Steer line names it; otherwise leave out "<your id>", and the line is the person's:

    ${request('steer "<task>" "<update>" "<your id>"')}

Steer a card whose worker runs (In Progress, working or paused) when its task is right but needs an update: the worker gets the update at once in its own session and applies it in the same round, and the board records it in the spec as a \`Steer\` line under \`## Review\`, which the review checks too. A running task you wrote that only needs an update is steered, never replaced or removed. The board refuses a card that has not started (edit its spec instead), one under review (send it back with a note instead) and one that is done (there is nothing to steer).

### How assign, start, review and steer run

The command writes one request file to ${join(teamFolder, REQUESTS_DIR)}, \`{ "action": "assign" | "start" | "review" | "steer", "task": "<title or spec file>", "agent": "<name or id>" }\` (a steer adds \`"update"\`, and its agent is the one who signs it), and waits up to ${REQUEST_WAIT_SECONDS} seconds for the board's outcome in requests/done/. The board runs it exactly as its own button (Assign or Start in a card's details, Review on an Under Review card, or Steer on a running card) and refuses what the button refuses. Show the line the command prints, as it is. Exit code 0: done. 1: the board refused, and the line says why. 2: no outcome within ${REQUEST_WAIT_SECONDS} seconds, and the line says which case it is: the board is not running in Orca, so the command withdrew the request and nothing changed (send it again once the board runs); or the board is still working on it (check with \`tasks\`, and do not send it again).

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
description: Orchestra Board commands for this repository's agent team. Use when the user types "orchestra-board" with a command (setup, help, agents, agent <name>, board, tasks, task, assign, start, review), or /orchestra-board, or asks to set up the board or call a board agent by name.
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
  'Start teammates only through the board (Start or Review on a card, or the orchestra-board commands `start`, `assign` and `review`): never run `orca orchestration worker-start` or `orca agent launch` yourself, and never pass --model or --effort; the board starts each agent with the CLI, model and effort set for it under Agents in the board settings.'

/**
 * Chat sessions never coordinate: a session that ran worker-start, ask, reply or check for a board task would become
 * a coordinator, and Orca would type its "You have 1 orchestration message" wake into the person's chat. The board's
 * own Run is the only coordinator. A dispatched worker is not a chat session: it asks and consults as its spec says.
 */
export const CHAT_SESSION_RULE =
  "In a chat session (a person's session, or `orchestra-board agent <name>`), never run `orca orchestration worker-start`, `ask`, `reply` or `check` for board tasks: start, assign and review with the orchestra-board commands `start`, `assign` and `review`, and read what happened with `orchestra-board tasks`. Otherwise the session becomes a coordinator, and Orca types its orchestration messages into the person's chat. A worker on a dispatched task is not a chat session: it asks questions and consults with `orca orchestration ask` as its spec says."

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
    START_RULE,
    CHAT_SESSION_RULE,
    `The orchestra-board commands (\`tasks\`, \`assign\`, \`start\`, \`review\`) are in ${join(teamFolder, COMMANDS_FILE)}. Keep track of your own work: open by listing your open cards as its \`agent <name>\` section says, and check them again before the session ends.`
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
/** Where `orchestra-board assign|start|review|steer` leaves its requests for the worker (requests.ts). */
export const REQUESTS_DIR = 'requests'
export const REQUEST_SCRIPT = 'request.ps1'
/** `orchestra-board tasks`: the open cards, one short line each, from board.ps1 -Json (about 1 MB on a real board). */
export const TASKS_SCRIPT = 'tasks.ps1'
/** How long request.ps1 waits for the board's outcome. */
export const REQUEST_WAIT_SECONDS = 60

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
 * request.ps1: `orchestra-board assign|start|review|steer` for any CLI. It writes one request to requests/ (whole, by a
 * rename, with ConvertTo-Json so any title is valid JSON), waits for requests/done/<same name>, prints its message
 * and removes it. Exit 0 when the board did it, 1 when the board refused, 2 when no outcome came in time.
 */
export const REQUEST_SCRIPT_TEXT = `<#
Asks the Orchestra Board to assign, start, review or steer a card, as its buttons do, and prints what the board did.
Written by the Orchestra Board plugin; it rewrites this file. The board must be running in Orca.

  pwsh .orca-team/request.ps1 assign "Add the login endpoint" agent-a
  pwsh .orca-team/request.ps1 start "Add the login endpoint"              its assignee, or the team's picker
  pwsh .orca-team/request.ps1 start tasks/agent-a-add-the-login-endpoint.md agent-a
  pwsh .orca-team/request.ps1 review "Add the login endpoint" agent-b
  pwsh .orca-team/request.ps1 steer "Add the login endpoint" "Accept an email as the login name too"
  pwsh .orca-team/request.ps1 steer "Add the login endpoint" "Accept an email too" agent-c    signed by agent-c

For steer, the value after the task is the update, and the one after it (optional) the agent who signs it; the
other actions take nothing after the agent.
Exit code 0: done. 1: the board refused (the message says why). 2: no outcome within -TimeoutSeconds; a request
the board has not picked up by then is withdrawn, so it never runs later, unasked.
Inside a CLI agent, \`orchestra-board assign|start|review|steer\` runs this for you (ORCHESTRA.md).
#>
param(
  [Parameter(Mandatory, Position = 0)][ValidateSet('assign', 'start', 'review', 'steer')][string]$Action,
  [Parameter(Mandatory, Position = 1)][string]$Task,
  [Parameter(Position = 2)][string]$Agent = '',
  [Parameter(Position = 3)][string]$By = '',
  [int]$TimeoutSeconds = ${REQUEST_WAIT_SECONDS}
)
$ErrorActionPreference = 'Stop'
$update = $null
if ($Action -eq 'steer') {
  # steer <task> "<update>" [agent]: the update comes where the other actions take their agent.
  $update = $Agent.Trim()
  $Agent = $By
  if (-not $update) {
    Write-Output 'steer needs the update: orchestra-board steer <task> "<update>".'
    exit 1
  }
} elseif ($Action -ne 'start' -and -not $Agent.Trim()) {
  Write-Output "$Action needs an agent: orchestra-board $Action <task> <agent>."
  exit 1
} elseif ($By.Trim()) {
  Write-Output "$Action takes a task and an agent, nothing after them: orchestra-board $Action <task> <agent>."
  exit 1
}
$dir = Join-Path $PSScriptRoot '${REQUESTS_DIR}'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfff')
$name = "$stamp-$Action-$([guid]::NewGuid().ToString('N').Substring(0, 8)).json"
$agentValue = if ($Agent.Trim()) { $Agent.Trim() } else { $null }
$fields = [ordered]@{ action = $Action; task = $Task.Trim(); agent = $agentValue }
if ($null -ne $update) { $fields.update = $update }
$body = $fields | ConvertTo-Json -Compress
$temp = Join-Path $dir "$name.tmp"
[System.IO.File]::WriteAllText($temp, $body, [System.Text.UTF8Encoding]::new($false))
Move-Item -LiteralPath $temp -Destination (Join-Path $dir $name)
$done = Join-Path (Join-Path $dir 'done') $name
function Write-Outcome {
  $outcome = Get-Content -Raw -Encoding utf8 -LiteralPath $done | ConvertFrom-Json
  Remove-Item -LiteralPath $done -Force -ErrorAction SilentlyContinue
  Write-Output $outcome.message
  if ($outcome.ok) { exit 0 } else { exit 1 }
}
$end = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $end) {
  if (Test-Path -LiteralPath $done) { Write-Outcome }
  Start-Sleep -Milliseconds 250
}
# Withdraw it. Removing the file and the board's claim (a rename) cannot both succeed: either it never runs, or
# the board has it already.
try {
  Remove-Item -LiteralPath (Join-Path $dir $name) -ErrorAction Stop
  Write-Output 'The board is not running in Orca: the request was withdrawn, nothing changed.'
} catch {
  if (Test-Path -LiteralPath $done) { Write-Outcome }
  Write-Output 'The board is still working on it: check with orchestra-board tasks.'
}
exit 2
`

/**
 * tasks.ps1: `orchestra-board tasks` for any CLI. board.ps1 -Json carries every item with its brief and report, about
 * 1 MB on a real board with the first open card far into it, and a CLI that cuts long output would read "no open
 * cards". This prints only the open cards, one short line each. The board's script path changes with the plugin, so
 * the board writes it in; before the board has opened, the script says so.
 */
export function tasksScriptText(boardScript: string | null): string {
  const head = `<#
Lists the Orchestra Board's open cards, one line each: column | assignee | label | title | spec file, then
"reviewer <id>" on a card that has a reviewer. Done cards, consults, triages and review tasks are left out: a review shows
on the card it reviews. Written by the Orchestra Board plugin; it rewrites this file.

  pwsh .orca-team/tasks.ps1                  every open card
  pwsh .orca-team/tasks.ps1 -Agent agent-a   the cards agent-a works on or reviews (an ID or a name)

Inside a CLI agent, \`orchestra-board tasks\` runs this for you (ORCHESTRA.md).
#>
param([string]$Agent = '')
$ErrorActionPreference = 'Stop'
`
  if (!boardScript) {
    return `${head}Write-Output 'This needs the board: open it once in Orca (the palette command "Orchestra Board: Open board"), and it writes the path of its script here.'
exit 1
`
  }
  return `${head}$board = (& ${psString(boardScript)} -TeamFolder $PSScriptRoot -Json | Out-String) | ConvertFrom-Json
$id = $Agent.Trim().ToLower()
$teamFile = Join-Path $PSScriptRoot 'team.json'
if ($id -and (Test-Path -LiteralPath $teamFile)) {
  $team = Get-Content -Raw -Encoding utf8 -LiteralPath $teamFile | ConvertFrom-Json
  $entry = @($team.agents) | Where-Object { "$($_.id)".ToLower() -eq $id -or "$($_.name)".ToLower() -eq $id } | Select-Object -First 1
  if ($entry) { $id = "$($entry.id)".ToLower() }
}
$cards = @($board.items | Where-Object { $_.column -ne 'Done' -and -not $_.consults -and -not $_.reviews -and -not $_.triages })
if ($id) {
  $cards = @($cards | Where-Object { "$($_.persona)".ToLower() -eq $id -or ($_.reviewer -and "$($_.reviewer.persona)".ToLower() -eq $id) })
}
if (-not $cards.Count) {
  Write-Output 'No open cards.'
  return
}
$columns = @{ 'Backlog' = 0; 'In Progress' = 1; 'Under Review' = 2 }
$priorities = @{ P1 = 1; P2 = 2; P3 = 3 }
foreach ($card in @($cards | Sort-Object { $columns[$_.column] ?? 9 }, { $priorities[$_.priority] ?? 9 }, time)) {
  $persona = if ($card.persona) { $card.persona } else { '-' }
  $spec = if ($card.specFile) { $card.specFile } else { '-' }
  $line = "$($card.column) | $persona | $($card.label) | $($card.title) | $spec"
  if ($card.reviewer) { $line += " | reviewer $($card.reviewer.persona)" }
  Write-Output $line
}
`
}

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
  await writeIfChanged(join(teamFolder, REQUEST_SCRIPT), REQUEST_SCRIPT_TEXT)
  await writeIfChanged(join(teamFolder, TASKS_SCRIPT), tasksScriptText(team.boardScript ?? null))
}

async function writeIfChanged(file: string, text: string): Promise<void> {
  if (existsSync(file) && (await readFile(file, 'utf8')) === text) return
  await writeFile(file, text, 'utf8')
}
