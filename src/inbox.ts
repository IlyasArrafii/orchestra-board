// Tasks from agents. An agent (in a session the board started, or any CLI) writes one Markdown file per task
// in <team folder>/inbox; the worker turns each into a spec, Jev picks the worker that fits, and the board
// starts it when Jev is sure. CREATING-TASKS.md tells agents how. Node only: never imported by the editor.
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { CLI_MODULES, CLI_SCRIPT, cliCommand, ensureCli, REQUEST_WAIT_SECONDS, writeIfChanged } from './board-cli'
import { launcherName } from './node-launcher'
import type { Agent, BoardPolicy, Priority } from './protocol'
import { DEFAULT_BRIEF } from './shared/brief'
import { STOP_PROCESSES_RULE } from './shared/brief-rules'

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

export type GuideTeam = { board: BoardPolicy; agents: Agent[]; template: string | null }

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
      ? `the board assigns the agent on its **Assignee:** line, as the lead${lead ? ` (${lead.name})` : ''} picked, and starts it at once. The start waits for a free worker slot (Settings → Decisions → Max concurrent workers): while every slot is taken the card waits in Backlog, assigned and "Queued for a worker slot", and starts by itself as slots free up. A person's Start never waits. Without a valid **Assignee:** line the card waits in Backlog until a person picks.`
      : team.board.picker === 'me'
        ? 'a person picks who does it, on the board. An **Assignee:** line is shown to them as a suggestion.'
        : "Jev, the board's judge, picks the agent that fits it best. When Jev is sure, the board starts that agent at once; otherwise the card waits in Backlog until a person picks. The start waits for a free worker slot (Settings → Decisions → Max concurrent workers): while every slot is taken the card waits in Backlog, assigned and \"Queued for a worker slot\", and starts by itself as slots free up. A person's Start never waits."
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

- **Depends on:** the card waits in Backlog and the board starts it once every task named there is Done and a worker slot is free; while every slot is taken it waits, \"Queued for a worker slot\", and starts by itself as slots free up. The board reads only these lines, not a Dependencies section. When a task named there is removed with a replacement (\`orchestra-board remove <old> --replaced-by <new>\`), the board rewrites the line of a card that has not started to name the replacement; a started card keeps its line.
- **Start:** manual: the card waits in Backlog until a person presses Start (on its card, or by ticking it in the board's Start next… or with \`orchestra-board start --next\`; \`orchestra-board ready\` lists the cards that can start now). The import, the picker and a **Depends on:** line never start it, even when the picker is sure; an **Assignee:** line is assigned and preselected, not started. Once a person ticks it beyond the free worker slots, it is queued and the board starts it by itself when a slot frees up; its line stays as it is.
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

/**
 * Writes inbox/, requests/, CREATING-TASKS.md, sessions/<id>.md, ORCHESTRA.md and the Node CLI with its launcher
 * when they are missing or out of date, and removes the PowerShell scripts earlier boards wrote (board-cli.ts).
 * `runtime`: the runtime folder the board runs from (runtimeFolder in board-cli.ts), which brings `orchestra-board dev`;
 * null when it runs from an installed copy or the checkout.
 */
export async function ensureGuide(teamFolder: string, team: Omit<GuideTeam, 'template'>, runtime: string | null = null): Promise<void> {
  await mkdir(join(teamFolder, INBOX_DIR), { recursive: true })
  // requests/ exists from the start, so the worker watches it and a request is served within seconds.
  await mkdir(join(teamFolder, REQUESTS_DIR), { recursive: true })
  const templateFile = join(teamFolder, TEMPLATE_FILE)
  const template = existsSync(templateFile) ? await readFile(templateFile, 'utf8') : null
  await writeIfChanged(join(teamFolder, GUIDE_FILE), guideText(teamFolder, { ...team, template }))
  await ensureSessions(teamFolder, team)
  await ensureCli(teamFolder, undefined, runtime)
  await ensureCommands(teamFolder, team, runtime)
}

export const COMMANDS_FILE = 'ORCHESTRA.md'
/** Marks the Claude Code skill as the board's: never written over, or removed, without it. */
export const SKILL_MARKER = 'orchestra-board-skill'
export const skillPath = (repoRoot: string) => join(repoRoot, '.claude', 'skills', 'orchestra-board', 'SKILL.md')

/**
 * ORCHESTRA.md: the `orchestra-board` command. A CLI agent (Claude Code through the skill, any other CLI when told
 * to read this file) does what the person typed after `orchestra-board`. Nothing is installed: the commands run
 * `orca` and the board's Node CLI in the team folder, on the Node inside Orca (board-cli.ts). `dev` shows only for a
 * board that runs from a runtime folder (`runtime`).
 */
export function commandsText(teamFolder: string, runtime: string | null = null): string {
  const repo = dirname(teamFolder)
  const cli = cliCommand(teamFolder)
  return `# orchestra-board commands

Written by the Orchestra Board plugin; it rewrites this file. When the person types \`orchestra-board <command>\` (or \`/orchestra-board <command>\`), do what that command says below, and nothing more. With no command, do \`help\`.

- Team folder: ${teamFolder}
- Repository: ${repo}
- The board's command line: \`${cli}\`. It runs ${join(teamFolder, CLI_SCRIPT)} on the Node inside Orca, so it needs nothing else installed. Run each command below as it is written, in this session's shell; in PowerShell, put \`& \` before it.

Starting agents: ${START_RULE}

Chat sessions: ${CHAT_SESSION_RULE}

Stopping processes: ${STOP_PROCESSES_RULE}

${TEXT_RULE}

## help

Show this list, as it is:

    orchestra-board setup                        check the setup and say what is left to do
    orchestra-board agents                       list the agents
    orchestra-board agent <name> [topic]         this session becomes that agent, on this session's CLI and model
    orchestra-board agent <name> [topic] --new   start that agent in a new Orca tab, on its own CLI, model and effort
    orchestra-board board                        show the board's columns
    orchestra-board tasks                        list the open cards: column, assignee and title
    orchestra-board ready                        list the cards that can start now, in the order the worker queue starts them
    orchestra-board watch [<task> ...]           follow the board's events as they come, in the background
        --agent <name or id>, --links            an agent's events; also the cards that follow up or depend on <task>
        --until done, --since <minutes>, --json  end when the cards are Done; earlier events first; JSON lines
        --needs-you                              only what waits for the person: questions, actions, and every marked wait (see below)
    orchestra-board questions [<task>]           open questions, actions, answers kept with no lead, and answer runs that are paused or need you (--all: every one)
    orchestra-board answer <task> <n> "<answer>" [agent]
                                                 send the person's answer to the lead's question n (--dismiss, --done)
                                                 [agent]: the agent of the team whose session relays the person's answer
${runtime ? "    orchestra-board dev                          move the board's runtime folder to each merge, in the background\n" : ''}    orchestra-board task <title>                 write a task for the board, as CREATING-TASKS.md says
    orchestra-board assign <task> <agent>        put an agent on a card that has not started
    orchestra-board start <task> [agent]         start a card, as Start on the board does
    orchestra-board start --next [n]             start the first n cards of ready, as Start next… on the board does
    orchestra-board review <task> <agent>        start a review of an Under Review card by that agent
    orchestra-board steer <task> "<update>" [agent]
                                                 send a running card's worker an update to its task
                                                 [agent]: the agent of the team sending it, who signs the Steer line
    orchestra-board remove <task> [agent]        remove a card: stop its work and delete it from the board;
                                                 [agent]: the agent of the team removing it, who signs the
                                                 History lines a removal with --replaced-by writes
        --replaced-by <task>                     the card that replaces it: its links move to that card
    orchestra-board help                         this list

A <task> is a card's title or its spec file (tasks/<name>.md).

Names or IDs both work for agents. Other CLIs use the same commands after reading ${join(teamFolder, COMMANDS_FILE)}.

## setup

Check each item without changing anything, then answer with a checklist (done or to do, with the fix) and the one next step:

1. The board plugin runs: \`orca plugin list\` lists orchestra-board as running. Fix: in Orca, enable the plugin, then run the palette command "Orchestra Board: Open board".
2. The team: ${join(teamFolder, 'team.json')} has at least one active agent with an Agent CLI ("agent" not null). Fix: Orchestra Board → Settings → Agents → Add agent.
3. Who picks the agents (team.json "board.picker"): jev needs a TypeSafe key, which only the board can see (Settings → Decisions says whether one is saved); lead needs "board.lead"; me needs nothing.
4. Where tasks run (team.json "board.branch"): for "new", \`orca worktree list\` must show ${repo}. Fix: add the repository to Orca, or choose "The current checkout" in Settings → Board.
5. The board's files: ${join(teamFolder, GUIDE_FILE)}, ${join(teamFolder, SESSIONS_DIR)}, ${join(teamFolder, CLI_SCRIPT)}, ${CLI_MODULES.map((module) => join(teamFolder, module.name)).join(', ')} and ${join(teamFolder, launcherName(CLI_SCRIPT))} exist (the board writes them when it opens), and \`${cli} help\` prints the commands.

## agents

Read ${join(teamFolder, 'team.json')} and list every agent: name, ID, role, CLI (or "lead, no CLI") and whether it is active.

## agent <name> [topic]

Find the agent by name or ID in team.json. Read ${join(teamFolder, SESSIONS_DIR)}/<id>.md and follow it from now on: in this session you are that agent.

Open with the agent's own work: run this with the agent's ID and list the lines it prints, the cards assigned to the agent and the cards whose review it owes (those end with "reviewer <id>"):

    ${cli} tasks --agent <id>

Say which need the agent now: those labeled "Not started" or "Changes requested", and those it reviews labeled "Review not started". A card in progress runs in a worker session of its own: list it, do not work on it here. A card labeled "Queued for a worker slot" (with its place in line) does not need the agent now either: the board starts it by itself, in a worker session of its own, once a worker slot frees up; list it, do not work on it here. A card labeled "Queued: waits for a clean checkout" does not need the agent now either. Tell the person that uncommitted work in the team's checkout is holding it. The person can commit that work or choose to run the task in the current checkout. They can choose "The current checkout" in Settings → Board → **Where tasks run** for every task whose spec has no \`**Branch:**\` line, or use a \`**Branch:** current\` line in the card's spec for that task alone. Once the checkout is clean or the task is set to run in the current checkout, the board starts it by itself in a worker session of its own after a refresh when a worker slot is free. Leave the checkout, the setting and the spec as they are. As with the cards above, list it, do not work on it here. When it prints "No open cards.", say "No open cards for <name>." Then start on the topic if there is one; otherwise ask what we are working on.

Before the session ends (the person says goodbye, or the work agreed here is done), run the same command again and say which of the agent's cards are still open, so no work is missed. Start, assign, review and steer only with the commands below, never with \`orca orchestration\`.

This session keeps the CLI, model and effort it already runs on, not the ones set for the agent in Settings → Agents. To run on the agent's own CLI, model and effort, use \`agent <name> [topic] --new\` instead.

## agent <name> [topic] --new

Find the agent's ID in team.json, then run exactly one command. With no topic:

    ${cli} session <id> --new-tab

With a topic, write it to a text file (see "Text in a file" above) and run:

    ${cli} session <id> --new-tab --text-file "<file>"

${SESSION_NEW_TAB_RULE}

Do not add --cli, --model or --effort: the board starts the agent through its own Start session, with the CLI, model and effort set for it in Settings. Show the line the command prints (its exit codes are as in "How assign, start, review and steer run"), and say in one line that the agent started in a new tab. Do not do that agent's work in this session.

## board

Run this and show its output as it is:

    ${cli} board

It prints the board's columns as the board wrote them after its last read, and says when that was: the board rewrites them whenever they change while it runs in Orca.

## tasks

Run this and show its output as it is:

    ${cli} tasks

It prints one line per open card: column | assignee (- for none) | label | title | spec file, then "reviewer <id>" on a card that has a reviewer. Done cards, consults, triages and review tasks are left out: a review shows on the card it reviews. With no open card it prints "No open cards." Its first line says when the board wrote the list. \`--agent <name or id>\` keeps the cards that agent works on or reviews.

## ready

Run this and show its output as it is:

    ${cli} ready

It prints Start next…'s list as the board wrote it after its last read: first how many worker slots are busy and free, then one line per card that can start now, in the order the worker queue starts them (place, priority as queued, title, worker, "manual" for a card that waits for a person's Start, how many cards wait for it, and its place when it is queued already), then under "Waiting:" the cards that wait for unfinished tasks, with what each waits for.

## watch [<task> ...]

Follow the board as it moves, without asking it again and again. Run the command in the background, not in the foreground: in Claude Code with the Monitor tool, so each line it prints reaches you as a notice; in another CLI as a background job, if it has one (a shell's \`&\`, or its own way to run a command in the background), and read its new lines from time to time. Pick the filter the work needs:

    ${cli} watch                                     every card that is not Done
    ${cli} watch "<task>" ["<task>" ...]             those cards only
    ${cli} watch --agent <name or id>                the events that involve that agent
    ${cli} watch "<task>" --links                    the card, its follow-ups and the cards that depend on it, and so on
    ${cli} watch "<task>" --until done               exits 0 once the card is Done (Merged, Closed or removed)

A line shows when it matches any filter given. It first prints one line per watched card that is not Done, with its column and label, then the lines of each event as the board writes it to its event log (state/events.ndjson in this folder): \`[HH:MM:SS] <card title> · <what happened>\`. Every line starts with the time and the card's title, so each reads on its own: after a triage's line, one \`blocks: <item>\` line per item that blocks the merge and one \`task: <title>\` line per task the lead wrote; for each of the lead's questions, \`needs-you · <lead> asks (1 of 2): <question>\`, then \`<lead> recommends: <answer>\` when the lead recommends one, then \`answer: orchestra-board answer "<card>" 1 "<answer>"\` (run it as below); for an action only the person can take, \`needs-you · action for you (<n>): <action>\` and its \`done:\` command. The person's answers and what the lead did with them come as one line each. Questions outlive their card: their lines show also once the card is Done. The events are a card added or removed, its column or label changed, a round started (by the board or by you), a round reported (or reported failed), a review started or finished with its verdict, a board consult started or answered (with its verdict if given), a consult that stopped without an answer, the lead's triage started or finished with what blocks and the tasks it wrote, a card sent back (by whom, and whether it used a review round), a card that waits for the person and why, a worker paused, needing the person or failed, and the Merge section: Approve & merge started, a step running or failed, a conflict with its files, a resolver started, reported or gone, the merge with its commit, and the cleanup.

- \`--until done\` ends the watch by itself: with tasks, once each is Done; with no task, once no card is In Progress or Under Review; with \`--agent\`, once that agent has no open work.
- \`--since <minutes>\` prints the events of those last minutes first, for what happened before the watch started.
- \`--needs-you\` prints only what waits for the person: the lead's questions and the actions for the person, the other needs-you lines, and every line the board marks \`waitsForYou\` (a reviewer or an assignee to pick, a card that did not start, a held rework, a review that asked for changes with the rounds used, a round reported as failed, a failed worker, review or triage, a failed merge step or "nothing was merged", a conflict, a resolver that stopped or could not resolve), with the answered and acted lines that follow the questions.
- \`--json\` prints the log's lines as they are, one JSON object per line (time, type, card, title, spec, round, column, label, agents, text and the fields of its type); the first lines are \`{"type":"state",…}\`.
- A task that matches no card exits 1 and says so; check the name with \`${cli} tasks\`.
- When the board has given no sign of life for 5 minutes, the watch prints one line saying so (the board may not be running in Orca, so no event comes), and one more when it is back. Silence is not "nothing happened".

When you start a watch, also run \`${cli} questions\` once and show the person what is open: a question asked before the watch started shows there, not in the watch.

Report each line to the person as it comes: the watched cards it is about and what changed, in one sentence (for example "Ship it: Agent B approves; ready to merge"). Do not act on an event unless the person asked you to. Stop the watch when the person no longer needs it, or let \`--until done\` end it.

On a question line, show the person the question and the lead's recommendation, and ask for their answer. Never answer a question yourself, and never pick the recommendation for them: only the person answers. Send their words as they gave them, with \`answer\` (see below).

## questions [<task>]

Run this and show its output as it is:

    ${cli} questions

It prints the lead's open questions, the open actions for the person and the answers kept with no lead, as the board wrote them after its last read. Each block has the card, the question's number, its status, the question, the lead's recommendation when there is one, and its command. The **Answer runs that are paused or need you** section shows questions the person already answered and what is holding each lead's run. A question stays open until the person answers or dismisses it, also after its card is merged. An answer kept with no lead stays open until the person closes it with \`--done\` or \`--dismiss\`. Do not ask the person to answer that question again. \`<task>\` keeps one card's entries. \`--all\` also lists the other answered, acted-on and dismissed questions.

## answer <task> <n> "<answer>" [agent]

Ask the person, never answer yourself. Write the person's answer, in their words, to a text file (see "Text in a file" above), then run exactly this one command. If the person typed an agent, put it last as they typed it, whatever this session is. If the person named no agent, put this session's own ID last when it is an agent of the team (\`agent <name>\`), and leave out "<agent>" otherwise. The agent's session relays the answer, which is always recorded as the person's:

    ${cli} answer "<task>" <n> --text-file "<file>" "<agent>"

An answer of plain words only (letters, digits, spaces and . , : ; ? -) may go on the command line instead: \`${cli} answer "<task>" <n> "<answer>" "<agent>"\`.

The board records the answer in the card's History and starts the team's lead once, read-only, to act on it: the lead writes a task (it waits in Backlog for the person's Start), records a wontfix, names an action only the person can take, or says there is nothing to do; each comes as a watch line. With the lead inactive the answer waits for the lead; with no lead the board keeps the answer open for the person to act on until they close it with \`--done\` or \`--dismiss\`. When the person wants no answer, \`${cli} answer "<task>" <n> --dismiss\` closes the question with no lead run. When the person has taken an action the lead named or acted on an answer kept with no lead, \`${cli} answer "<task>" <n> --done\` closes it. The board refuses, and the line says why: no such card, a card with no question, no question <n> (it says how many the card has), a question already answered or dismissed, an empty answer, and \`--done\` on a question that is neither an action for the person nor an answer kept with no lead.
${runtime ? devSection(cli, repo, runtime) : ''}
## assign <task> <agent>

Run exactly this one command, with the task and the agent as the person typed them (leave out any " \` $ % in them, or name the card by its spec file):

    ${cli} assign "<task>" "<agent>"

## start <task> [agent]

Run exactly this one command (leave out "<agent>" when the person named none: the card's assignee starts, or the team's picker chooses):

    ${cli} start "<task>" "<agent>"

## start --next [n]

Run exactly this one command (leave out "<n>" when the person named no number: as many cards start as there are free worker slots):

    ${cli} start --next <n>

It does what Start next… on the board does with the first n cards of \`ready\` ticked: as many start at once as there are free worker slots, together, and the rest are queued, so the board starts them by itself as slots free up, also a card that says **Start:** manual (asking for them is the person's Start). A card with no worker and no suggestion is skipped and named ("pick a worker first"). It prints what started, what was queued and what did not start; a card refused for uncommitted work in the team's checkout stays queued and starts once the checkout is clean. \`start <task> [agent]\` still starts one card at once, even with every slot busy.

## review <task> <agent>

Run exactly this one command:

    ${cli} review "<task>" "<agent>"

## steer <task> "<update>" [agent]

Write the update, as the person gave it, to a text file (see "Text in a file" above), then run exactly this one command. If the person typed an agent, put it last as they typed it, whatever this session is. If the person named no agent, put this session's own ID last when it is an agent of the team (\`agent <name>\`), and leave out "<agent>" otherwise. The agent signs the Steer line. Without one, the line is the person's:

    ${cli} steer "<task>" --text-file "<file>" "<agent>"

An update of plain words only (letters, digits, spaces and . , : ; ? -) may go on the command line instead: \`${cli} steer "<task>" "<update>" "<agent>"\`.

Steer a card whose worker runs (In Progress, working or paused) when its task is right but needs an update. When Orca confirms the send, the worker gets the update at once in its own session and applies it in the same round. The board records the update in the spec as a \`Steer\` line under \`## Review\`, which the review checks too. A running task you wrote that only needs an update is steered, never replaced or removed. The board refuses a card that has not started (edit its spec instead), one under review (send it back with a note instead) and one that is done (there is nothing to steer).

If the command prints a line beginning "Orca did not answer in time" or the outcome file in requests/done/ has that line as its message, the update stays recorded as a \`Steer\` line and may have reached the worker. If the command prints a line beginning "The board restarted while it ran this steer" or the outcome file in requests/done/ has that line as its message, the update may be recorded as a \`Steer\` line and may have reached the worker. Show the line as it is. Send the same update again only if the person asks after checking the worker's session.

## remove <task> [agent]

Run exactly this one command. If the person typed an agent, put it last as they typed it, whatever this session is. If the person named no agent, put this session's own ID last when it is an agent of the team (\`agent <name>\`), and leave out "<agent>" otherwise. The agent signs the History lines a removal with \`--replaced-by\` writes. Without one, they are the person's:

    ${cli} remove "<task>" "<agent>"

A removal with a replacement is this form, with "<agent>" last as for the command above:

    ${cli} remove "<task>" --replaced-by "<new task>" "<agent>"

It removes the card as Remove card in its details does, and cannot be undone: the board stops the card's running work (its worker, review, consult, triage or conflict resolver), closes its sessions, deletes its worktree and its branch with any commits and uncommitted files on them, deletes its spec, its review, consult and triage specs and its history, and the card never shows on the board again. A removal with no replacement writes no History line, since the card's history goes with it. A Merged card cannot be removed. A card whose **Depends on:** names the removed one waits for a removed task until a person starts it or edits that line. A <task> here may also be the Orca task ID of a card that has no spec file. A name that is no agent of the team is refused with the team's agents, and nothing changes.

### Replacing a task

An agent that replaces a task it wrote (a rewritten brief: a wrong scope, or context that must change) writes the new task first, then removes the old card naming the new one. When this session is an agent of the team, put that agent's ID last, so the History lines the removal writes name it:

    ${cli} remove "<old task>" --replaced-by "<new task>" "<your id>"

A removal with a replacement that the person typed runs as remove's section says above, with the agent they typed. The links follow the replacement before anything is removed. Each card that waited for the old task and has not started waits for the new one instead (its **Depends on:** line names the new task's title, or its spec file when another card has the same title; its other entries stay). The new task, when it has not started, also waits for every task the old one waited for. A started or Done card's spec is never edited: a started dependent keeps its line, and a started replacement does not gain the old task's waits (the line the command prints names them). The replacement's History says "Replaces <old title>", and each moved card's says "Now waits for <new title> (replaced <old title>)": signed by the agent that removed it, when it named itself, else the person's. The board refuses a replacement that is the removed card itself, one that is Done, and one it cannot find, and then changes nothing; when a link cannot move, nothing is removed. The board also refuses if the moved links would make the replacement wait for itself. The refusal names the cards in order, from the replacement back to itself. Edit the **Depends on:** line of one of those cards, then try removing again. The command prints what moved.

### How assign, start, review, steer, remove and answer run

The command writes one request file to ${join(teamFolder, REQUESTS_DIR)}, \`{ "action": "assign" | "start" | "review" | "steer" | "remove", "task": "<title or spec file>", "agent": "<name or id>" }\` (a steer adds \`"update"\`, and its agent is the one who signs it; a remove's agent is the one who signs its History lines, and \`--replaced-by\` adds \`"replacedBy": "<title or spec file>"\`; \`answer\` writes \`{ "action": "answer", "task": "<title or spec file>", "question": <n>, "answer": "<text>" }\`, with \`"dismiss": true\` or \`"done": true\` in place of \`"answer"\`, and \`"agent"\` for the agent that relays it; \`start --next [n]\` writes \`{ "action": "next", "count": <n> | null }\`; \`session --new-tab\` writes \`{ "action": "session", "agent": "<id>", "topic": "<topic>" }\`), and waits up to ${REQUEST_WAIT_SECONDS} seconds for the board's outcome in requests/done/. The board runs it exactly as its own button (Assign or Start in a card's details, Start next… in the board's header, Review on an Under Review card, Steer on a running card, Remove card, or Start session) and refuses what the button refuses. Show the line the command prints, as it is.

Exit code 0: done. 1: the board refused and the line says why, or Orca did not confirm a steer, or the board's restart cut off the request: the line says so and that the request was not run again. For an unconfirmed steer, the line says the update stays recorded and may have reached the worker. 2: no outcome within ${REQUEST_WAIT_SECONDS} seconds, and the line says which case it is: the board is not running in Orca, so the command withdrew the request and nothing changed (send it again once the board runs); or the board is still working on it (check with \`tasks\`, and do not send it again).

The file way is always safe, whatever the text holds, because no shell reads it: write that JSON yourself with your file tool to requests/<any name>.tmp, rename it to the same name ending in .json, wait for requests/done/<that name> (\`{ "ok": true | false, "message": "<what the board did>" }\`), show its message and remove it. \`"ok": false\` means the board refused the request: the message says why; or a steer was not confirmed by Orca, and the message begins "Orca did not answer in time": the update stays recorded as a \`Steer\` line and may have reached the worker; or the board's restart cut off the request, and the message begins "The board restarted while it ran": for a steer, the update may be recorded as a \`Steer\` line and may have reached the worker.

## task <title>

Write one task for the board as ${join(teamFolder, GUIDE_FILE)} describes:

${askingSteps()}
${ASKING_RULES.length + 1}. Write the file to ${join(teamFolder, INBOX_DIR)}, and say which file you wrote.
`
}

/**
 * ORCHESTRA.md's `## dev` section, for a board that runs from the runtime folder `runtime` (README, "Developing the
 * board"): the CLI moves the runtime to each merge, and the fixes it names stay the person's.
 */
function devSection(cli: string, repo: string, runtime: string): string {
  return `
## dev

For a person who develops the board on this repository: the board runs from the runtime folder ${runtime}, a worktree of ${repo}, and the runtime does not follow the checkout's branch by itself (README, "Developing the board"). Run the command in the background, as \`watch\` is run (in Claude Code with the Monitor tool; in another CLI as a background job):

    ${cli} dev

It runs until stopped and prints \`[HH:MM:SS] Dev · <what happened>\` lines: first where the runtime stands against the checkout's branch (up to date, behind by how many commits, or ahead of it or apart from it, left as it is until the branch moves). After each Approve & merge, once the board logged its cleanup, it moves the runtime to the branch with \`node scripts/dev-runtime.mjs update\` (from the checkout), and the board reloads once; a commit or merge made outside the board is followed too, once no merge is running. It then names the old and the new commit, each card now live (the title of each card the board merged, or the commit's subject), and whether the board is back. When the board gives no sign of life after the update, when the update fails, or when the runtime folder is gone, it prints one line with the command that fixes it, and goes on.

If you send the runtime back with \`update --ref\`, dev leaves it there until the checkout's branch moves, even if dev restarts.
If you switch the runtime onto a branch, dev leaves it there until you detach it again.

Report each line to the person as it comes, in one sentence. The fixes it names (going back to the previous commit, \`setup\` to recreate the runtime or to approve it in Orca) are the person's: ask before running one. Stop it when the person no longer needs it.
`
}

/** The Claude Code skill: `orchestra-board help` (with or without /) runs the command from ORCHESTRA.md; `dev` only with a runtime folder. */
export function skillText(teamFolder: string, runtime: string | null = null): string {
  const folder = basename(teamFolder)
  return `---
name: orchestra-board
description: Orchestra Board commands for this repository's agent team. Use when the user types "orchestra-board" with a command (setup, help, agents, agent <name>, board, tasks, ready, watch, questions, answer, ${runtime ? 'dev, ' : ''}task, assign, start, review, steer, remove), or /orchestra-board, or asks to set up the board, call a board agent by name, follow the board's cards as they move, or answer the lead's questions.
---
<!-- ${SKILL_MARKER}: written by the Orchestra Board plugin; it rewrites this file. Turn it off in Settings → Board. -->

Do the \`orchestra-board\` command the user typed, as ${folder}/${COMMANDS_FILE} (at the repository root) describes. With no command, do \`help\`. Its commands run the board's command line, ${folder}/${launcherName(CLI_SCRIPT)}, on the Node inside Orca; text with special characters goes in a file, through \`--text-file\`, as that file says.

The lead's questions: when you start a watch, also run \`questions\`. On a question line, show the person the question and the lead's recommendation and ask; never answer it yourself. Send the person's own words with \`answer\`, through \`--text-file\` when the text holds shell characters.
`
}

/**
 * Text on a command line: a shell acts on these characters, and in a Windows shell a `>` writes a stray file into the
 * folder the command runs in (one in the team's checkout blocks Approve & merge). So text goes through a file.
 */
export const TEXT_RULE =
  'Text in a file: a shell acts on > < | & ^ % ! ` $ and quotes on a command line, and a line break ends the command; in a Windows shell a `>` even writes a stray file into the folder the command runs in. So put any update, topic or answer that holds one of them, or more than one line, in a text file, written with your file tool outside the repository (in the system\'s temp folder), and pass `--text-file "<file>"` instead of the text, or `--text-file -` with the text on stdin. The command reads the text from the file as it is and writes the request itself. Remove the file afterwards.'

/** ORCHESTRA.md always; the skill while `board.commands` is on, and never over a skill that is not ours. */
async function ensureCommands(teamFolder: string, team: Omit<GuideTeam, 'template'>, runtime: string | null): Promise<void> {
  await writeIfChanged(join(teamFolder, COMMANDS_FILE), commandsText(teamFolder, runtime))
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
  await writeIfChanged(file, skillText(teamFolder, runtime))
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
 * Agents start sessions in a new tab only: session in the terminal hands the agent's CLI that terminal's keyboard,
 * which for an agent is the terminal it runs in itself. The CLI does not try to tell an agent from a person.
 */
export const SESSION_NEW_TAB_RULE =
  "Run session only with --new-tab: without it, the agent's CLI starts in the terminal the command runs in and takes its keyboard, which is your own terminal."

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
 * Start session types into the agent's terminal, and the whole of sessions/<id>.md, which the CLI's `session` and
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
      ? 'You pick the worker and the reviewer of each task (the **Assignee:** and **Reviewer:** lines); the board starts the worker once a worker slot is free (Settings → Decisions → Max concurrent workers), and a queued card starts by itself as slots free up.'
      : 'The board picks the worker of each task and starts it, so write each brief for a worker who has not seen this conversation.',
    START_RULE,
    CHAT_SESSION_RULE,
    STOP_PROCESSES_RULE,
    `The orchestra-board commands (\`tasks\`, \`assign\`, \`start\`, \`review\`, \`remove\`) are in ${join(teamFolder, COMMANDS_FILE)}. Keep track of your own work: open by listing your open cards as its \`agent <name>\` section says, and check them again before the session ends.`
  ].join(' ')
}

/** The end of a session's first message; the CLI's `session` adds the same sentence. */
export function topicLine(topic: string): string {
  const text = topic.replace(/\s+/g, ' ').trim()
  return text ? `Topic: ${text}` : 'Start by asking what we are working on.'
}

/** The first message of a session: one line, because Orca types it into the agent's terminal. */
export function sessionPrompt(input: SessionAgent & { topic: string }): string {
  return `${sessionBrief(input)} ${topicLine(input.topic)}`
}

export const SESSIONS_DIR = 'sessions'
/** Where `orchestra-board assign|start|review|steer|remove` leaves its requests for the worker (requests.ts). */
export const REQUESTS_DIR = 'requests'

/**
 * sessions/<id>.md for every agent (and none for agents that are gone), rewritten only when they change, so a session
 * in any terminal (the CLI's `session`) starts from the same brief as Start session.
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
}
