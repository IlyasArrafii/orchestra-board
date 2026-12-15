// The orchestra-board command for any terminal, on the Node runtime that ships with Orca (ELECTRON_RUN_AS_NODE=1).
// The board writes this file into the team folder with its settings on the BOARD line, next to the launchers that
// run it (orchestra-board.cmd on Windows, orchestra-board.sh elsewhere), and rewrites them when they change.
// It reads the board files the worker keeps current in the team folder (state/board.md, state/tasks.md, state/ready.md,
// state/questions.md, state/cards.json, the event log state/events.ndjson, state/alive, team.json, sessions/<id>.md)
// and the requests/ the worker serves, and, when the Windows launcher started it, removes old empty arguments folders
// next to its own in the temp folder. Plain JavaScript, no dependencies. ORCHESTRA_WATCH_POLL_MS and
// ORCHESTRA_WATCH_QUIET_SECONDS set how often `watch` reads the log and how long it waits for a sign of life;
// ORCHESTRA_DEV_POLL_MS, ORCHESTRA_DEV_GIT_MS and ORCHESTRA_DEV_BACK_SECONDS do the same for `dev`, which also runs
// git and, for a board run from a runtime folder (BOARD.runtime), the checkout's scripts/dev-runtime.mjs.
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { openConsoleInput } from './console-input.mjs'
import { commandSpawn } from './windows-command.mjs'

const BOARD = { flags: {}, noEffort: [], waitSeconds: 60 }

const TEAM_FOLDER = dirname(fileURLToPath(import.meta.url))
const REQUESTS = join(TEAM_FOLDER, 'requests')
/** The text a launcher prints for these commands, in the same words ORCHESTRA.md uses. */
const USAGE = `Usage: orchestra-board <command>

  board                                   the board's columns
  tasks [--agent <name or id>]            the open cards, or one agent's cards and reviews
  ready                                   the cards that can start now, in the order the worker queue starts them
  watch [<task> ...]                      one line per board event as it comes: by default for every card that is not
                                          Done; with tasks, for those cards only
      --agent <name or id>                the events that involve that agent
      --links                             also the cards whose Follow-up of or Depends on names a watched card, and so
                                          on through those, including cards added while it watches
      --until done                        exit 0 once the watched cards are Done (Merged, Closed or removed); with no
                                          task, once no card is In Progress or Under Review; with --agent, once that
                                          agent has no open work
      --since <minutes>                   first print the events of those last minutes
      --needs-you                         only what waits for you: the lead's questions and actions, a card that waits
                                          for you (a reviewer or assignee to pick, a card that did not start, a held
                                          rework, a review left with changes, a round reported as failed, a failed
                                          worker, review or merge problem), and the answered and acted lines
      --json                              print the event log's lines (JSON) as they are
  questions [<task>]                      open questions, actions for you and answers kept with no lead, each
                                          with its command, plus answer runs that are paused or need you.
                                          A task limits the list to its card.
      --all                               also the answered, acted-on and dismissed ones
  answer <task> <n> "<answer>" [agent]    answer the lead's question n on a card, in the person's words; the lead acts
                                          on the answer once, read-only. [agent]: the agent whose session relays it
                                          With no lead the answer stays open until --done or --dismiss.
      --dismiss                           close a question without answering, or close an action or a kept answer
                                          No lead runs on it.
      --done                              close an action for you or an answer kept with no lead.
                                          Other questions cannot be marked done.
  dev                                     for a board run from a runtime folder (README, "Developing the board"): move
                                          the runtime to the checkout's branch after each merge, and say what is live
  assign <task> <agent>                   put an agent on a card that has not started
  start <task> [agent]                    start a card, as Start on the board does
  start --next [n]                        start the first n cards of ready (default: one per free worker slot), as
                                          Start next... on the board does; beyond the free slots they are queued
  review <task> <agent>                   start a review of an Under Review card by that agent
  steer <task> "<update>" [agent]         send a running card's worker an update to its task
  remove <task> [agent]                   remove a card: stop its work and delete it from the board, for good;
                                          [agent]: the agent of the team removing it, who signs the History
                                          lines a removal with --replaced-by writes
      --replaced-by <task>                the card that replaces it: the cards that wait for the removed one wait
                                          for it instead, and it keeps the removed card's waits
  session <agent> [topic]                 start the agent's CLI in this terminal, on its CLI, model and effort
      --cli <cli> --model <id> --effort <level>   another CLI, model or effort
      --print-only                        print the command instead of running it
      --new-tab                           start the agent in a new Orca tab, through the board
${BOARD.noEffort.map((cli) => `${cli} takes no effort flag, so it starts on the agent's model without its effort.
`).join('')}
steer, session and answer also take --text-file <path> (or --text-file - for stdin): the update, the topic or the
answer is read from that file, as it is. Use it for any text with > < | & ^ % ! or quotes in it, or with line breaks: a shell acts on
those characters when they are on a command line.
watch first prints where each watched card stands, then each event as [HH:MM:SS] <card title> · <what happened>, and
one line when the board has given no sign of life for 5 minutes (it may not be running), and one when it is back.
Every line stands on its own: a triage's blocking items and tasks, and each of the lead's questions with its
recommendation and the command that answers it, come as lines of their own. It runs until stopped: run it in the
background, and run questions when it starts.
dev prints [HH:MM:SS] Dev · <what happened> lines and also runs until stopped, in the background: it runs the
checkout's scripts/dev-runtime.mjs update once a merge's cleanup is logged, and names the fix when the board is not
back after it, the update fails or the runtime folder is gone. It never repairs on its own.
assign, start, start --next, review, steer, remove, answer and session --new-tab wait up to --timeout <seconds> (default ${BOARD.waitSeconds}) for the
board's outcome. Exit code 0: done. 1: the board refused, the command was wrong, or Orca did not confirm a steer. 2: no outcome in time.`

class UsageError extends Error {}

/**
 * The arguments as typed. On Windows the .cmd launcher hands them over in a file (ORCHESTRA_ARGS_FILE) as cmd
 * received them, because handing them on as arguments would make cmd parse them a second time and act on
 * > < | & ^ in them. They are split here by the rules every Windows program uses for its command line.
 */
function commandLine() {
  const file = process.env.ORCHESTRA_ARGS_FILE
  if (!file) return process.argv.slice(2)
  const text = readFileSync(file, 'utf8')
  // Removed at once, so a stopped launcher leaves only an empty folder, which a later run removes. A launcher that
  // exits normally removes its folder itself.
  rmSync(file, { force: true })
  removeOldArgsFolders(dirname(file))
  // cmd echoed `rem * #<arguments>#`, after its prompt.
  const marker = 'rem * #'
  const start = text.indexOf(marker)
  const end = text.lastIndexOf('#')
  if (start < 0 || end < start + marker.length) throw new Error(`The launcher's arguments file ${file} is not as expected.`)
  return splitWindowsArgs(text.slice(start + marker.length, end))
}

/** A later launch clears the old empty folders left when a launcher was stopped before its own cleanup. */
function removeOldArgsFolders(ownFolder) {
  const temp = dirname(ownFolder)
  const ownName = basename(ownFolder)
  const cutoff = Date.now() - 60 * 60 * 1000
  let names
  try {
    names = readdirSync(temp)
  } catch {
    return // The command still runs if the temp folder cannot be listed.
  }
  for (const name of names) {
    // This rule matches the folder the Windows launcher makes (windowsLauncher in src/node-launcher.ts). The cleanup
    // test in src/inbox.test.ts takes its folder names from that launcher's text: a change there fails that test
    // until this rule matches.
    if (name === ownName || !/^orchestra-board-[0-9]+$/.test(name)) continue
    const folder = join(temp, name)
    try {
      const info = lstatSync(folder)
      // A launcher can still be writing its arguments. Let rmdir check emptiness when it removes the folder.
      if (info.isDirectory() && info.mtimeMs < cutoff) rmdirSync(folder)
    } catch {
      // The folder may have contents, already be gone, or be held open. Cleanup is best effort.
    }
  }
}

/** A Windows command line split into arguments, as the C runtime does (quotes, `""` and backslashes before a quote). */
function splitWindowsArgs(line) {
  const args = []
  let arg = null
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === '\\') {
      let end = i
      while (line[end] === '\\') end++
      const count = end - i
      if (line[end] === '"') {
        arg = (arg ?? '') + '\\'.repeat(count >> 1)
        if (count % 2) {
          arg += '"'
          i = end
        } else i = end - 1
      } else {
        arg = (arg ?? '') + '\\'.repeat(count)
        i = end - 1
      }
    } else if (char === '"') {
      arg ??= ''
      if (quoted && line[i + 1] === '"') {
        arg += '"'
        i++
      } else quoted = !quoted
    } else if ((char === ' ' || char === '\t') && !quoted) {
      if (arg !== null) args.push(arg)
      arg = null
    } else arg = (arg ?? '') + char
  }
  if (arg !== null) args.push(arg)
  return args
}

/** Positional values and --options; `flags` take no value. */
function parseOptions(args, valued, flags) {
  const values = []
  const options = {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.startsWith('--') && arg.length > 2) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2)
      if (flags.includes(name)) {
        if (inline !== undefined) throw new UsageError(`--${name} takes no value.`)
        options[name] = true
      } else if (valued.includes(name)) {
        const value = inline ?? args[++i]
        if (value === undefined) throw new UsageError(`--${name} needs a value.`)
        options[name] = value
      } else throw new UsageError(`There is no option --${name}.`)
    } else values.push(arg)
  }
  return { values, options }
}

/** The text of --text-file: the file as it is (without a byte order mark), or stdin for `-`. */
function readText(path) {
  const text = path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8')
  return text.replace(/^﻿/, '')
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''))
}

/** The time a state file was written, as the person's clock shows it. */
function writtenAt(file) {
  const time = statSync(file).mtime
  const pad = (value) => String(value).padStart(2, '0')
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}`
}

function stateFile(name) {
  const file = join(TEAM_FOLDER, 'state', name)
  if (!existsSync(file)) {
    throw new UsageError(`The board has not written state/${name} yet: open it in Orca (the palette command "Orchestra Board: Open board"), and it writes the file after its next read.`)
  }
  return file
}

/** The board's last read, with the time it was written: the board rewrites the file when the board changes. */
function printState(file, text) {
  process.stdout.write(`As the board wrote it at ${writtenAt(file)}; it rewrites this whenever the board changes while it runs in Orca.\n\n${text.trim()}\n`)
}

function board(args) {
  const { values } = parseOptions(args, [], [])
  if (values.length) throw new UsageError('board takes nothing after it: orchestra-board board.')
  const file = stateFile('board.md')
  printState(file, readFileSync(file, 'utf8'))
}

/** tasks.md: every open card, then `## <id>` and that agent's cards, for each agent of the team. */
function tasks(args) {
  const { values, options } = parseOptions(args, ['agent'], [])
  if (values.length) throw new UsageError('tasks takes only --agent <name or id>: orchestra-board tasks [--agent <name or id>].')
  const file = stateFile('tasks.md')
  const [all, ...sections] = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split(/^## /m)
  if (options.agent === undefined) return printState(file, all)
  const wanted = String(options.agent).trim().toLowerCase()
  const id = agentOf(wanted, false)?.id?.toLowerCase() ?? wanted
  const section = sections.find((part) => part.slice(0, part.indexOf('\n')).trim().toLowerCase() === id)
  printState(file, section ? section.slice(section.indexOf('\n') + 1) : 'No open cards.')
}

/** ready.md: Start next...'s list, the cards that can start now in the worker queue's order, then the cards that wait. */
function ready(args) {
  const { values } = parseOptions(args, [], [])
  if (values.length) throw new UsageError('ready takes nothing after it: orchestra-board ready.')
  const file = stateFile('ready.md')
  printState(file, readFileSync(file, 'utf8'))
}

/** The agent of team.json named by ID or name (or by an old ID it was renamed from); null when there is none. */
function agentOf(ref, required = true) {
  const teamFile = join(TEAM_FOLDER, 'team.json')
  const team = existsSync(teamFile) ? readJson(teamFile) : { agents: [] }
  const agents = Array.isArray(team.agents) ? team.agents : []
  const wanted = String(ref).trim().toLowerCase()
  let found = agents.find((agent) => String(agent.id).toLowerCase() === wanted || String(agent.name).toLowerCase() === wanted)
  const renamed = team.renamed && typeof team.renamed === 'object' ? team.renamed[wanted] : undefined
  if (!found && renamed) found = agents.find((agent) => agent.id === renamed)
  if (!found && required) throw new UsageError(`There is no agent '${ref}'. The agents are: ${agents.map((agent) => agent.id).join(', ')}.`)
  return found ?? null
}

const timeoutOf = (options) => {
  if (options.timeout === undefined) return BOARD.waitSeconds
  const seconds = Number(options.timeout)
  if (!Number.isFinite(seconds) || seconds <= 0) throw new UsageError('--timeout needs a number of seconds.')
  return seconds
}

/** assign | start | review | steer | remove: one request to the board, as its buttons do. */
async function cardRequest(action, args) {
  const { values, options } = parseOptions(args, ['text-file', 'timeout', ...(action === 'remove' ? ['replaced-by'] : [])], action === 'start' ? ['next'] : [])
  const timeout = timeoutOf(options)
  if (options.next) return startNext(values, timeout)
  const usage = { assign: 'assign <task> <agent>', start: 'start <task> [agent]', review: 'review <task> <agent>', remove: 'remove <task> [agent] [--replaced-by <task>]', steer: 'steer <task> "<update>" [agent]' }[action]
  if (options['text-file'] !== undefined && action !== 'steer') throw new UsageError(`${action} takes no --text-file: orchestra-board ${usage}.`)
  const [task = '', ...rest] = values
  if (!task.trim()) throw new UsageError(`${action} needs a task: orchestra-board ${usage}.`)
  if (action === 'steer') {
    // The update comes from --text-file, or where the other actions take their agent.
    const update = options['text-file'] !== undefined ? readText(options['text-file']) : rest.shift() ?? ''
    if (!update.trim()) throw new UsageError('steer needs the update: orchestra-board steer <task> "<update>".')
    if (rest.length > 1) throw new UsageError('steer takes a task, the update and the agent who signs it, nothing after them.')
    return sendRequest({ action, task: task.trim(), agent: rest[0]?.trim() || null, update }, timeout)
  }
  if (action === 'remove') {
    // An agent of the team names itself last, as for steer: it signs the removal's History lines.
    if (rest.length > 1) throw new UsageError('remove takes a task and the agent who signs it, nothing after them: orchestra-board remove <task> [agent] [--replaced-by <task>].')
    const agent = rest[0]?.trim() || null
    const replacedBy = options['replaced-by']
    if (replacedBy === undefined) return sendRequest({ action, task: task.trim(), agent }, timeout)
    if (!replacedBy.trim()) throw new UsageError('--replaced-by needs a task: orchestra-board remove <task> [agent] --replaced-by <task>.')
    return sendRequest({ action, task: task.trim(), agent, replacedBy: replacedBy.trim() }, timeout)
  }
  if (action !== 'start' && !rest[0]?.trim()) throw new UsageError(`${action} needs an agent: orchestra-board ${action} <task> <agent>.`)
  if (rest.length > 1) throw new UsageError(`${action} takes a task and an agent, nothing after them: orchestra-board ${action} <task> <agent>.`)
  return sendRequest({ action, task: task.trim(), agent: rest[0]?.trim() || null }, timeout)
}

/**
 * answer <task> <n> "<answer>" [agent], or --text-file, --dismiss or --done: the person's answer to the lead's question n
 * on a card. The answer is always the person's; an agent's session that relays it names itself as the last argument.
 */
async function answer(args) {
  const { values, options } = parseOptions(args, ['text-file', 'timeout'], ['dismiss', 'done'])
  const timeout = timeoutOf(options)
  const usage = 'orchestra-board answer <task> <n> "<answer>" [agent]'
  const [task = '', number = '', ...rest] = values
  if (!task.trim()) throw new UsageError(`answer needs a task: ${usage}.`)
  if (!/^\s*\d+\s*$/.test(number) || Number(number) < 1) throw new UsageError(`answer needs the number of the question after the task: ${usage}. \`orchestra-board questions\` lists them.`)
  if (options.dismiss && options.done) throw new UsageError('answer takes --dismiss or --done, not both.')
  const closing = options.dismiss ? 'dismiss' : options.done ? 'done' : null
  if (closing && options['text-file'] !== undefined) throw new UsageError(`--${closing} takes no answer: orchestra-board answer <task> <n> --${closing} [agent].`)
  // The answer comes from --text-file, or where the agent would be.
  const text = closing ? null : options['text-file'] !== undefined ? readText(options['text-file']) : rest.shift() ?? ''
  if (!closing && !text.trim()) throw new UsageError('The answer is empty: give the answer, or close the question with --dismiss.')
  if (rest.length > 1) throw new UsageError(`answer takes a task, the number, the answer and the agent who relays it, nothing after them: ${usage}.`)
  const agent = rest[0]?.trim() || null
  return sendRequest({ action: 'answer', task: task.trim(), question: Number(number), ...(closing ? { [closing]: true } : { answer: text }), ...(agent ? { agent } : {}) }, timeout)
}

/** questions.md: the open entries first, then under "# Answered and closed" the rest (--all). */
const CLOSED_HEADING = /^# Answered and closed[ \t]*$/m

/** questions [<task>] [--all]: the board's state/questions.md, its open and marked entries, or one card's blocks. */
function questions(args) {
  const { values, options } = parseOptions(args, [], ['all'])
  if (values.length > 1) throw new UsageError('questions takes one task at most: orchestra-board questions [<task>] [--all].')
  const file = stateFile('questions.md')
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  const heading = CLOSED_HEADING.exec(text)
  const open = heading ? text.slice(0, heading.index) : text
  if (!values.length) return printState(file, options.all ? text : open)
  const wanted = values[0]
  const blocks = (options.all ? text : open).split(/^(?=#{1,2} )/m).filter((part) => part.startsWith('## '))
  const mine = blocks.filter((part) => {
    const card = /^Card: (.*?)(?: \((tasks\/[^)]*\.md)\))?[ \t]*$/m.exec(part)
    return card && (folded(card[1]) === folded(wanted) || (card[2] && specName(card[2]) === specName(wanted)))
  })
  const none = options.all ? `No question of the lead's names "${wanted}".` : `No open question or action for "${wanted}". \`orchestra-board questions "${wanted}" --all\` also lists the answered and closed ones.`
  printState(file, mine.length ? mine.map((part) => part.trim()).join('\n\n') : none)
}

/** start --next [n]: Start next... with the first n cards of the list ticked; without n, as many as there are free slots. */
function startNext(values, timeout) {
  if (values.length > 1) throw new UsageError('start --next takes one number at most: orchestra-board start --next [n].')
  const count = values.length ? Number(values[0]) : null
  if (count !== null && !(Number.isInteger(count) && count > 0)) throw new UsageError('start --next takes a whole number above 0: orchestra-board start --next [n].')
  return sendRequest({ action: 'next', count }, timeout)
}

/**
 * Writes the request whole (a rename), waits for requests/done/<same name>, prints its message and removes it.
 * A request the board has not claimed when the time is up is withdrawn, so it never runs later, unasked.
 */
async function sendRequest(fields, timeoutSeconds) {
  mkdirSync(REQUESTS, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '').replace('Z', '')
  const name = `${stamp}-${fields.action}-${randomBytes(4).toString('hex')}.json`
  const file = join(REQUESTS, name)
  writeFileSync(`${file}.tmp`, JSON.stringify(fields), 'utf8')
  renameSync(`${file}.tmp`, file)
  const done = join(REQUESTS, 'done', name)
  const outcome = () => {
    const { ok, message } = readJson(done)
    rmSync(done, { force: true })
    console.log(message)
    return ok ? 0 : 1
  }
  const end = Date.now() + timeoutSeconds * 1000
  while (Date.now() < end) {
    if (existsSync(done)) return outcome()
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  // Removing the file and the board's claim (a rename) cannot both succeed: either it never runs, or the board has it.
  try {
    rmSync(file)
    console.log('The board is not running in Orca: the request was withdrawn, nothing changed.')
  } catch {
    if (existsSync(done)) return outcome()
    console.log('The board is still working on it: check with orchestra-board tasks.')
  }
  return 2
}

/** session: the agent's CLI in this terminal, as Start session does in a new tab; --new-tab asks the board for that. */
async function session(args) {
  const { values, options } = parseOptions(args, ['cli', 'model', 'effort', 'text-file', 'timeout'], ['print-only', 'new-tab'])
  const [ref = '', ...rest] = values
  if (!ref.trim()) throw new UsageError('session needs an agent: orchestra-board session <agent> [topic].')
  if (options['text-file'] !== undefined && rest.length) throw new UsageError('session takes its topic either after the agent or from --text-file, not both.')
  if (rest.length > 1) throw new UsageError('session takes the agent and one topic: put the topic in quotes, or in a file with --text-file.')
  const topic = options['text-file'] !== undefined ? readText(options['text-file']) : rest[0] ?? ''
  const agent = agentOf(ref)
  if (options['new-tab'] && !options['print-only']) {
    if (options.cli || options.model || options.effort) {
      throw new UsageError("--new-tab starts the agent through the board, on the CLI, model and effort set for it in Settings → Agents: leave out --cli, --model and --effort.")
    }
    return sendRequest({ action: 'session', agent: agent.id, topic }, timeoutOf(options))
  }
  const briefFile = join(TEAM_FOLDER, 'sessions', `${agent.id}.md`)
  if (!existsSync(briefFile)) throw new UsageError(`There is no session brief at ${briefFile} yet. Open the board once and it writes one.`)
  const topicText = topic.replace(/\s+/g, ' ').trim()
  const prompt = `${readFileSync(briefFile, 'utf8').replace(/\s+/g, ' ').trim()} ${topicText ? `Topic: ${topicText}` : 'Start by asking what we are working on.'}`
  const command = options.cli || agent.agent
  if (!command) throw new UsageError(`${agent.name} has no Agent CLI. Pass one, for example --cli claude.`)
  const model = options.model || (!options.cli && agent.model) || ''
  // The agent's effort goes with the agent's own model; --effort sets one for --model. Without a model there is no effort.
  let effort = options.effort || (!options.cli && !options.model && agent.effort) || ''
  if (effort && !model) {
    // On stderr: --print-only prints the command on stdout.
    console.error(`Warning: --effort goes with a model, and ${command} has none here, so it starts without the effort. Pass --model as well.`)
    effort = ''
  }
  const flags = BOARD.flags[command]
  if (!flags) {
    console.log(`Orchestra Board cannot start '${command}' with a first message. Start it yourself and paste this:\n\n${prompt}`)
    return 0
  }
  const template = model && effort ? flags.effort : model ? flags.model : []
  const cliArgs = template.map((flag) => flag.replace('{model}', model).replace('{effort}', effort))
  const commandArgs = command === 'gemini' ? [...cliArgs, '-i', prompt] : [...cliArgs, prompt]
  if (options['print-only']) {
    console.log(JSON.stringify([command, ...commandArgs]))
    return 0
  }
  return run(command, commandArgs)
}

/** Runs the agent's CLI in this terminal and returns its exit code; a .cmd shim (an npm CLI) runs through cmd, escaped. */
function run(command, args) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ORCHESTRA_ARGS_FILE
  // A command Windows has no file for is spawned as it is, and the error below names it.
  const target = commandSpawn(command, args) ?? { file: command, args, verbatim: false }
  // A piped topic or Orca's null stdin may leave the terminal's keyboard on a separate device.
  const input = process.stdin.isTTY ? null : openConsoleInput(process.platform)
  return new Promise((resolve) => {
    const child = spawn(target.file, target.args, { stdio: [input ?? 'inherit', 'inherit', 'inherit'], env, windowsVerbatimArguments: target.verbatim })
    if (input !== null) child.on('spawn', () => closeSync(input))
    child.on('error', (error) => {
      console.error(error.code === 'ENOENT' ? `${command} is not on the PATH: install it, or pass another with --cli.` : `${command} did not start: ${error.message}`)
      resolve(1)
    })
    child.on('exit', (code) => resolve(code ?? 1))
  })
}

// ---- watch: the board's events as they come, from state/events.ndjson ----

/** How often a watch reads the log, and how long the board may give no sign of life before the watch says so. */
const WATCH = {
  pollMs: Number(process.env.ORCHESTRA_WATCH_POLL_MS) || 1500,
  quietMs: (Number(process.env.ORCHESTRA_WATCH_QUIET_SECONDS) || 300) * 1000
}
const EVENTS = join(TEAM_FOLDER, 'state', 'events.ndjson')
const OLD_EVENTS = join(TEAM_FOLDER, 'state', 'events.1.ndjson')
const CARDS = join(TEAM_FOLDER, 'state', 'cards.json')
const ALIVE = join(TEAM_FOLDER, 'state', 'alive')
const OPEN_COLUMNS = ['In Progress', 'Under Review']

const folded = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
const specName = (ref) => folded(ref).replace(/\\/g, '/').replace(/^(?:.*\/)?tasks\//, '').replace(/\.md$/, '')
const isDone = (column) => column === 'Done' || column === 'removed'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A time as the person's clock shows it: HH:MM:SS. */
function clockTime(time = new Date()) {
  const date = new Date(time)
  const pad = (value) => String(value).padStart(2, '0')
  return Number.isNaN(date.getTime()) ? '--:--:--' : `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** state/cards.json, or null while it is missing or cut off: the watch keeps the last one it read. */
function readCards() {
  try {
    const state = JSON.parse(readFileSync(CARDS, 'utf8'))
    return Array.isArray(state?.cards) && Array.isArray(state?.tasks) ? state : null
  } catch {
    return null
  }
}

/** When cards.json was last written (ms) with its size, to read it again only when it changed. */
function stampOf(file) {
  try {
    const info = statSync(file)
    return { at: info.mtimeMs, key: `${info.mtimeMs}:${info.size}` }
  } catch {
    return null
  }
}

/** When the read that wrote cards.json began (ms): its `readAt`, or the file's modification time for one an older board wrote. */
function readAtOf(state, stamp) {
  const at = Date.parse(state?.readAt ?? '')
  return Number.isNaN(at) ? stamp.at : at
}

/** A card with no spec file: its title without the `<Agent>: ` its Orca task title starts with, when that names an agent; else null. */
function specLessTitle(card) {
  if (card.spec) return null
  const colon = card.title.indexOf(':')
  return colon > 0 && agentOf(card.title.slice(0, colon), false) ? card.title.slice(colon + 1) : null
}

/**
 * The card a name gives, as the other commands find one: by spec file, else by title (of several, the one not Done).
 * A card with no spec file is also found by its title without its `<Agent>: `; each of its rounds is a card in
 * cards.json, oldest first, and the latest is the one, as the board's links pick it.
 */
function findCard(ref, cards) {
  const file = specName(ref)
  const byFile = cards.find((card) => card.spec && specName(card.spec) === file)
  if (byFile) return byFile
  const exact = cards.filter((card) => folded(card.title) === folded(ref))
  const titled = exact.length ? exact : cards.filter((card) => specLessTitle(card) !== null && folded(specLessTitle(card)) === folded(ref))
  if (titled.length && titled.every((card) => !card.spec)) return titled.at(-1)
  const open = titled.filter((card) => card.column !== 'Done')
  const found = open.length ? open : titled
  if (found.length === 1) return found[0]
  if (found.length > 1) throw new UsageError(`${found.length} cards are titled "${ref}": ${found.map((card) => card.spec ?? card.key).join(', ')}. Name the spec file instead.`)
  throw new UsageError(`No card on the board is titled "${ref}" or has that spec file. \`orchestra-board tasks\` lists the cards.`)
}

const fileSize = (file) => {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

/**
 * The whole lines of a file between `from` and `to` (default: its end), and where the next read starts: after the
 * last newline, so a line the board is still writing is read once it ends. `next` is -1 when the file is shorter than
 * `from` (the board started a new one).
 */
function readLines(file, from, to = Infinity) {
  const read = readRange(file, from, to)
  if (!read) return { lines: [], next: from }
  if (read.size < from) return { lines: [], next: -1 }
  const chunk = read.bytes
  const end = chunk.lastIndexOf(0x0a)
  if (end < 0) return { lines: [], next: from }
  const lines = []
  for (const raw of chunk.subarray(0, end).toString('utf8').split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (!line.trim()) continue
    try {
      lines.push({ raw: line, event: JSON.parse(line) })
    } catch {
      // Not one of the board's lines.
    }
  }
  return { lines, next: from + end + 1 }
}

/** The bytes of a file from `from` up to `to` (or its end) and its size, read from there only; null when it cannot be read. */
function readRange(file, from, to = Infinity) {
  let fd
  try {
    fd = openSync(file, 'r')
  } catch {
    return null
  }
  try {
    const size = fstatSync(fd).size
    const length = Math.max(0, Math.min(size, to) - from)
    const bytes = Buffer.alloc(length)
    let done = 0
    while (done < length) {
      const count = readSync(fd, bytes, done, length - done, from + done)
      if (!count) break
      done += count
    }
    return { size, bytes: bytes.subarray(0, done) }
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/** The first bytes of the log: they change when the board moves it to events.1.ndjson and starts a new one. */
function headOf(file) {
  return readRange(file, 0, 160)?.bytes.toString('utf8') ?? ''
}

/**
 * The log from its end now: `earlier()` gives the lines written before (events.1.ndjson, then the log up to that end),
 * `next()` the whole lines written since the last call, also across the board's move of the log to events.1.ndjson.
 */
function logTail() {
  let offset = fileSize(EVENTS)
  let head = headOf(EVENTS)
  const start = offset
  return {
    earlier: () => [...readLines(OLD_EVENTS, 0).lines, ...readLines(EVENTS, 0, start).lines],
    next: () => {
      let earlier = []
      if (fileSize(EVENTS) < offset || (offset > 0 && headOf(EVENTS) !== head)) {
        // The board moved the log to events.1.ndjson: the rest of it is there, then the new file from its start.
        earlier = readLines(OLD_EVENTS, offset).lines
        offset = 0
      }
      const read = readLines(EVENTS, offset)
      if (read.next >= 0) offset = read.next
      head = headOf(EVENTS)
      return [...earlier, ...read.lines]
    }
  }
}

/** How long a span of ms reads in a line: "3 minutes", "1 minute" or "45 seconds". */
function spanText(ms) {
  const seconds = Math.round(ms / 1000)
  return seconds % 60 === 0 ? `${seconds / 60} minute${seconds === 60 ? '' : 's'}` : `${seconds} seconds`
}

/** The board's last sign of life (state/alive), in ms; 0 when it gave none. */
function lastSign() {
  try {
    const at = Date.parse(readFileSync(ALIVE, 'utf8').trim())
    return Number.isNaN(at) ? statSync(ALIVE).mtimeMs : at
  } catch {
    return 0
  }
}

/** The ids of the agents an event names. */
const agentsOf = (event) => Object.values(event.agents ?? {}).map(folded)
/** The keys of the cards a card or an added event links to (Follow-up of, Depends on). */
const linkKeys = (entry) => [entry.followUpOf?.key, ...(entry.dependsOn ?? []).map((link) => link?.key)].filter(Boolean)

/** The lines about the lead's questions: they outlive their card, so a card's Done hides none of them. */
const QUESTION_TYPES = new Set(['answered', 'acted'])
const aboutQuestions = (event) => QUESTION_TYPES.has(event.type) || event.role === 'answer' || (event.type === 'needs-you' && (event.reason === 'question' || event.reason === 'action'))
/** What --needs-you shows: every needs-you line, every line the board marked as waiting for the person, and the
 * answered and acted lines that follow them. */
const needsYouLine = (event) => event.type === 'needs-you' || QUESTION_TYPES.has(event.type) || event.waitsForYou === true

const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()

/**
 * The lines an event prints, each with the time and the card's title, so each reads alone in a background notice or a
 * grep: a triage's blocking items and its tasks after its line, and a question's recommendation and the command that
 * answers it after the question.
 */
function eventLines(event) {
  const head = `[${clockTime(event.time)}] ${event.title} · `
  const card = flat(event.cardName ?? event.title)
  if (event.type === 'needs-you' && event.reason === 'question') {
    const lines = [`${head}needs-you · ${event.text}`]
    if (event.recommends) lines.push(`${head}${event.asker ?? 'The lead'} recommends: ${flat(event.recommends)}`)
    lines.push(`${head}answer: orchestra-board answer "${card}" ${event.question} "<answer>"`)
    return lines
  }
  if (event.type === 'needs-you' && event.reason === 'action') return [`${head}needs-you · ${event.text}`, `${head}done: orchestra-board answer "${card}" ${event.question} --done`]
  const lines = [`${head}${event.text}`]
  if (event.type === 'triaged') {
    for (const item of Array.isArray(event.blocks) ? event.blocks : []) lines.push(`${head}blocks: ${flat(item)}`)
    for (const task of Array.isArray(event.tasks) ? event.tasks : []) lines.push(`${head}task: ${flat(task)}`)
  }
  return lines
}

/**
 * watch [<task> ...] [--agent <name or id>] [--links] [--until done] [--since <minutes>] [--needs-you] [--json]: first
 * where each followed card stands, then the lines of each event of the board's log as it comes, until stopped or, with
 * --until done, until the followed cards are Done.
 */
async function watch(args) {
  const { values, options } = parseOptions(args, ['agent', 'until', 'since'], ['links', 'json', 'needs-you'])
  if (options.until !== undefined && options.until !== 'done') throw new UsageError('--until takes done: orchestra-board watch --until done.')
  if (options.links && !values.length) throw new UsageError('--links follows the cards you name: orchestra-board watch <task> --links.')
  let since = null
  if (options.since !== undefined) {
    const minutes = Number(options.since)
    if (!Number.isFinite(minutes) || minutes <= 0) throw new UsageError('--since needs a number of minutes above 0.')
    since = Date.now() - minutes * 60_000
  }
  if (options.agent !== undefined && !String(options.agent).trim()) throw new UsageError('--agent needs a name or an ID.')
  const agent = options.agent !== undefined ? folded(agentOf(options.agent, false)?.id ?? options.agent) : null
  const json = Boolean(options.json)
  const out = (line) => process.stdout.write(`${line}\n`)

  // The log's end before the cards: what the board appends after the cards were read comes as an event.
  const tail = logTail()
  let state = readCards()
  if (!state) throw new UsageError('The board has not written state/cards.json yet: open it in Orca (the palette command "Orchestra Board: Open board"), and it writes the file after its next read.')
  let cardsStamp = stampOf(CARDS) ?? { at: 0, key: '' }
  let cardsReadAt = readAtOf(state, cardsStamp)

  // The cards it follows, by key and by title (an assign renames a card's spec, and so its key, not its title).
  const keys = new Set()
  const titles = new Set()
  const follow = (card) => {
    keys.add(card.key)
    titles.add(folded(card.title))
  }
  for (const name of values) follow(findCard(name, state.cards))
  const followed = (key, title) => keys.has(key) || titles.has(folded(title))
  /** --links: the cards whose Follow-up of or Depends on names a followed card, and so on through those. */
  const addLinked = () => {
    if (!options.links) return
    for (let grew = true; grew; ) {
      grew = false
      for (const card of state.cards) {
        if (!followed(card.key, card.title) && linkKeys(card).some((key) => keys.has(key))) {
          follow(card)
          grew = true
        }
      }
    }
  }
  addLinked()

  // Each card's column as its last event says it ('removed' for a removed card), with the event's time. A line counts
  // while its time is not before the readAt of the cards.json in hand: that read began before it wrote, so a line at or
  // after it may carry a change the file's view lacks. Before that, the file's row counts. An assign renames a card's
  // spec, and so its key, not its title: a counting line whose key the file lacks stands for the row of its title.
  const moved = new Map()
  /** The keys cards.json lists now, so a line for a key it dropped can be told from a new one. */
  let listedKeys = new Set()
  const rememberListed = () => {
    listedKeys = new Set(state.cards.map((row) => row.key))
  }
  rememberListed()
  const rowOf = (key, title) => state.cards.find((row) => row.key === key) ?? state.cards.find((row) => folded(row.title) === folded(title))
  /** The card's last line when it counts over the cards.json in hand, else null. */
  const lineNow = (key) => {
    const said = moved.get(key)
    return said && said.at >= cardsReadAt ? said : null
  }
  /**
   * The newest counting line for a title whose key cards.json does not list: the card as it was before the assign. A
   * rename keeps the title and writes no line of its own, so an `added` or `removed` line is another card that shares
   * the title, never this one.
   */
  const lineRenamedTo = (title) => {
    const wanted = folded(title)
    let latest = null
    for (const [key, said] of moved) {
      if (said.at < cardsReadAt || said.titleKey !== wanted || listedKeys.has(key) || said.type === 'added' || said.type === 'removed') continue
      if (!latest || said.at > latest.at) latest = said
    }
    return latest
  }
  const columnOf = (key, title) => lineNow(key)?.column ?? lineRenamedTo(title)?.column ?? rowOf(key, title)?.column ?? moved.get(key)?.column ?? null
  const record = (event, columns) => {
    const column = event.type === 'removed' ? 'removed' : event.column
    if (column) columns.set(event.card, { column, at: Date.parse(event.time) || Date.now(), label: event.label ?? null, title: event.title, titleKey: folded(event.title), type: event.type, agents: event.agents ?? {} })
  }

  /**
   * A line shows when it matches any filter given; with none, when its card was not Done before it (its move to Done
   * shows), or when it is about the lead's questions. --needs-you keeps only what needs the person.
   */
  const needsYou = Boolean(options['needs-you'])
  const shows = (event, wasDone) => {
    if (needsYou && !needsYouLine(event)) return false
    if (!values.length && !agent) return !wasDone || aboutQuestions(event)
    if (values.length && followed(event.card, event.title)) return true
    if (options.links && event.type === 'added' && linkKeys(event).some((key) => keys.has(key))) {
      keys.add(event.card)
      titles.add(folded(event.title))
      return true
    }
    return Boolean(agent && agentsOf(event).includes(agent))
  }
  const print = ({ raw, event }) => {
    if (json) out(raw)
    else for (const line of eventLines(event)) out(line)
  }

  // The earlier lines give each card its column by the same rule, so where the cards stand and --until done see them:
  // a line that shows a card Done closed it before the watch began, so there is nothing left to wait for. --since
  // prints those of its window, each card's Done-ness as the earlier lines say it.
  const earlier = new Map()
  for (const line of tail.earlier()) {
    const wasDone = isDone(earlier.get(line.event.card)?.column)
    record(line.event, earlier)
    if (since !== null && Date.parse(line.event.time) >= since && shows(line.event, wasDone)) print(line)
  }
  for (const [key, said] of earlier) moved.set(key, said)

  // Where each followed card stands now: the line's column when it counts over the file, else the file's row.
  const lineWork = (said) => Boolean(said) && [said.agents?.worker, said.agents?.reviewer, said.agents?.resolver].some((id) => folded(id) === agent)
  const ownWork = (card) =>
    [card.worker, card.reviewer, card.resolver].some((id) => folded(id) === agent) ||
    lineWork(lineRenamedTo(card.title)) ||
    state.tasks.some((task) => task.open && task.card === card.key && folded(task.agent) === agent)
  const standing = state.cards.filter((card) => {
    if (isDone(columnOf(card.key, card.title)) || needsYou) return false
    if (!values.length && !agent) return true
    return (values.length && followed(card.key, card.title)) || (agent && ownWork(card))
  })
  for (const card of standing) {
    // A line that counts over the row brings its own label, or none: the row's label belongs to its older column.
    const said = lineNow(card.key) ?? lineRenamedTo(card.title)
    const column = said?.column ?? card.column
    const label = said ? said.label : card.label
    if (json) out(JSON.stringify({ type: 'state', card: card.key, title: card.title, spec: card.spec, column, label }))
    else out(`[${clockTime()}] ${card.title} · ${column}${label ? ` · ${label}` : ''}`)
  }

  /** --until done: every followed card Done; an agent with no open work; with neither, nothing In Progress or Under Review. */
  const allDone = () => {
    if (values.length) {
      // A followed card no longer listed under its key or its title was removed.
      const open = [...keys].some((key) => {
        const row = state.cards.find((card) => card.key === key)
        const said = moved.get(key)
        return row ? !isDone(columnOf(row.key, row.title)) : Boolean(said) && !isDone(columnOf(key, said.title))
      })
      const openByTitle = state.cards.some((card) => titles.has(folded(card.title)) && !isDone(columnOf(card.key, card.title)))
      if (open || openByTitle) return false
    }
    if (agent) {
      const busy =
        state.cards.some((card) => (folded(card.worker) === agent && columnOf(card.key, card.title) === 'In Progress') || folded(card.resolver) === agent) ||
        // A card whose start renamed its key before the read: the line names its worker, the older row may not have it yet.
        [...moved].some(([key, said]) => lineNow(key)?.column === 'In Progress' && folded(said.agents?.worker) === agent && !listedKeys.has(key)) ||
        state.tasks.some((task) => task.open && folded(task.agent) === agent)
      if (busy) return false
    }
    if (!values.length && !agent) {
      const rows = state.cards.some((card) => OPEN_COLUMNS.includes(columnOf(card.key, card.title)))
      const lines = [...moved].some(([key]) => !listedKeys.has(key) && OPEN_COLUMNS.includes(lineNow(key)?.column))
      return !rows && !lines
    }
    return true
  }

  const readNew = () => {
    for (const line of tail.next()) {
      const wasDone = isDone(columnOf(line.event.card, line.event.title))
      record(line.event, moved)
      if (shows(line.event, wasDone)) print(line)
    }
  }
  const rereadCards = () => {
    const stamp = stampOf(CARDS)
    if (!stamp || stamp.key === cardsStamp.key) return
    const next = readCards()
    // Cut off or being replaced: the last good list stays, and the next tick reads it again.
    if (!next) return
    cardsStamp = stamp
    cardsReadAt = readAtOf(next, stamp)
    state = next
    rememberListed()
    addLinked()
  }

  let quiet = false
  const checkAlive = () => {
    const silent = Date.now() - lastSign() > WATCH.quietMs
    if (silent === quiet) return
    quiet = silent
    const span = spanText(WATCH.quietMs)
    if (json) out(JSON.stringify({ type: quiet ? 'quiet' : 'alive', time: new Date().toISOString() }))
    else if (quiet) out(`[${clockTime()}] The board has given no sign of life for ${span}: it may not be running in Orca, and no event comes until it is back.`)
    else out(`[${clockTime()}] The board gives signs of life again.`)
  }

  // A reader that went away (a closed pipe) ends the watch.
  process.stdout.on('error', () => process.exit(0))
  for (;;) {
    readNew()
    rereadCards()
    checkAlive()
    if (options.until === 'done' && allDone()) {
      // The event that ends it (a merge) may have come with the cards that say Done: it shows first.
      readNew()
      return 0
    }
    await sleep(WATCH.pollMs)
  }
}

// ---- dev: the runtime folder follows the checkout's branch, after each merge ----

/**
 * How often `dev` reads the log, how often it asks git about the branch and the runtime (also right after a merge's
 * event), how long the board may stay without a sign of life after an update before `dev` names the fixes, and how
 * long a merge may log nothing before `dev` stops waiting for its cleanup.
 */
const DEV = {
  pollMs: Number(process.env.ORCHESTRA_DEV_POLL_MS) || 1500,
  gitMs: Number(process.env.ORCHESTRA_DEV_GIT_MS) || 5000,
  backMs: (Number(process.env.ORCHESTRA_DEV_BACK_SECONDS) || 180) * 1000,
  staleMs: 60 * 60_000
}
const MERGE_EVENTS = new Set(['merge-started', 'merge-step', 'merge-conflict', 'merged', 'cleanup'])

/** git on a folder, run from the checkout; its output, or null when it fails (a folder gone, a ref unknown, "no"). */
function gitIn(folder, args) {
  const result = spawnSync('git', ['-C', folder, ...args], { cwd: dirname(TEAM_FOLDER), encoding: 'utf8', windowsHide: true })
  return result.status === 0 ? result.stdout.trim() : null
}

/** The newest recorded move to commit, ignoring reflog entries that kept the same commit. */
function lastRefMove(folder, ref, commit) {
  const log = gitIn(folder, ['reflog', 'show', '--date=unix', '--format=%H%x09%gD', ref])
  if (!log) return null
  let time = null
  for (const line of log.split(/\r?\n/)) {
    const [hash, selector] = line.split('\t')
    const seconds = selector?.match(/@\{(\d+)\}$/)?.[1]
    if (!seconds) return null
    if (hash !== commit) return time === null ? null : { time, from: hash }
    time = Number(seconds)
  }
  return { time, from: null }
}

/**
 * dev: for a board that runs from a runtime folder (BOARD.runtime, README "Developing the board"), moves the runtime to
 * the checkout's branch after each merge: once the merge's cleanup is logged (an update reloads the board, and a reload
 * during the cleanup cuts it short), or, for a branch moved outside the board, once no merge is running. The update is
 * the checkout's scripts/dev-runtime.mjs `update`, run with the checkout as its working folder: a process whose working
 * folder is inside the runtime would keep Windows from removing or recreating it. It reports and never repairs.
 */
async function dev(args) {
  const { values } = parseOptions(args, [], [])
  if (values.length) throw new UsageError('dev takes nothing after it: orchestra-board dev.')
  if (!BOARD.runtime) {
    throw new UsageError('orchestra-board dev is for developing the board from a runtime folder (README, "Developing the board"), and this board does not run from one.')
  }
  const runtime = BOARD.runtime
  const repo = dirname(TEAM_FOLDER)
  const script = join(repo, 'scripts', 'dev-runtime.mjs')
  // dev-runtime.mjs takes <repo>/.orca-team as the team folder unless told another.
  const teamFolderArgs = basename(TEAM_FOLDER) === '.orca-team' ? [] : ['--team-folder', TEAM_FOLDER]
  const teamFolderText = teamFolderArgs.map((arg, index) => index === 0 ? ` ${arg}` : ` "${arg}"`).join('')
  const say = (text) => process.stdout.write(`[${clockTime()}] Dev · ${text}\n`)
  const short = (hash) => hash.slice(0, 7)
  const scriptCommand = (action) => `node "${script}" ${action} --repo "${repo}" --runtime "${runtime}"${teamFolderText}`
  process.stdout.on('error', () => process.exit(0))

  /** The checkout's branch and its commit; null while the checkout is on no branch. */
  const target = () => {
    const ref = gitIn(repo, ['branch', '--show-current'])
    const commit = ref ? gitIn(repo, ['rev-parse', '--verify', `${ref}^{commit}`]) : null
    return ref && commit ? { ref, commit } : null
  }
  /** The runtime's commit; null when its folder is gone or is no worktree. */
  const runtimeHead = () => (existsSync(runtime) ? gitIn(runtime, ['rev-parse', '--verify', 'HEAD']) : null)

  let lastRuntimeBranch = null
  /** Report changes to the runtime's branch. An empty result means detached, and null means Git could not tell. */
  const checkRuntimeBranch = () => {
    const branch = gitIn(runtime, ['branch', '--show-current'])
    if (branch !== null && branch !== lastRuntimeBranch) {
      if (branch) say(`runtime ${runtime} is on branch ${branch}: left as it is until detached again.`)
      else if (lastRuntimeBranch) say(`runtime ${runtime} is detached again.`)
      lastRuntimeBranch = branch
    }
    return branch
  }

  /** The commit a runtime behind the branch was sent back from after the branch last moved, or null. */
  const sentBackFrom = (head, branch) => {
    if (head === branch.commit) return null
    const runtimeMove = lastRefMove(runtime, 'HEAD', head)
    if (!runtimeMove?.from) return null
    const branchMove = lastRefMove(repo, `refs/heads/${branch.ref}`, branch.commit)
    // Reflog timestamps have second precision. Equal times cannot establish which ref moved last.
    if (!branchMove || runtimeMove.time <= branchMove.time) return null
    if (gitIn(repo, ['merge-base', '--is-ancestor', head, branch.commit]) === null) return null
    return gitIn(repo, ['merge-base', '--is-ancestor', head, runtimeMove.from]) !== null ? runtimeMove.from : null
  }
  const reportSentBack = (head, from, ref) =>
    say(`runtime ${runtime} at ${short(head)} was sent back from ${short(from)}: left as it is until ${ref} moves.`)

  /** Report where the runtime stands and whether it qualifies for startup catch-up. */
  const reportStartupStatus = (head, branch, detached) => {
    const { ref, commit } = branch
    if (head === commit) {
      say(`runtime ${runtime} at ${short(head)}, up to date with ${ref}.`)
      return false
    }
    if (gitIn(repo, ['merge-base', '--is-ancestor', head, commit]) === null) {
      say(`runtime ${runtime} at ${short(head)}, ahead of or apart from ${ref} (${short(commit)}): left as it is until ${ref} moves.`)
      return false
    }
    const from = detached ? sentBackFrom(head, branch) : null
    if (from) {
      reportSentBack(head, from, ref)
      return false
    }
    const behind = gitIn(repo, ['rev-list', '--count', `${head}..${commit}`]) ?? '?'
    say(`runtime ${runtime} at ${short(head)}, behind ${ref} (${short(commit)}) by ${behind} commit(s).`)
    return true
  }

  // The merges the log shows running (by card: title and last event's time) and the merge commits it names. A failed
  // step, a refusal (a merge-step that failed) or a conflict ends a merge without a cleanup.
  const running = new Map()
  const mergedTitles = new Map()
  const take = (event) => {
    const at = Date.parse(event.time) || Date.now()
    const ended = event.type === 'cleanup' || event.type === 'merge-conflict' || (event.type === 'merge-step' && event.state === 'failed')
    if (ended) running.delete(event.card)
    else if (MERGE_EVENTS.has(event.type)) running.set(event.card, { title: event.title, at })
    if (event.type === 'merged' && typeof event.commit === 'string') mergedTitles.set(event.commit, event.title)
  }
  const mergeRunning = () => {
    for (const [card, merge] of running) if (Date.now() - merge.at > DEV.staleMs) running.delete(card)
    return running.size > 0
  }

  // The log so far: merges still running when `dev` starts, and the merge commits' titles.
  const tail = logTail()
  for (const line of tail.earlier()) take(line.event)
  /** The new lines of the log; true when one is about a merge, so git is asked again on the next poll. */
  const readNew = () => {
    let merges = false
    for (const { event } of tail.next()) {
      take(event)
      merges ||= MERGE_EVENTS.has(event.type)
      if (event.type === 'merged') say(`merge seen: ${event.title}${typeof event.commit === 'string' ? ` at ${short(event.commit)}` : ''}; the runtime follows once its cleanup is logged.`)
    }
    return merges
  }

  /** The cards a move from `from` to `to` brings live: each first-parent commit, by its merged card's title or its subject. */
  const liveLines = (from, to) => {
    const log = gitIn(repo, ['log', '--first-parent', '--reverse', '--format=%H%x09%s', `${from}..${to}`]) ?? ''
    return log
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [hash, ...subject] = line.split('\t')
        return `live: ${mergedTitles.get(hash) ?? subject.join('\t')} (${short(hash)})`
      })
  }

  /** dev-runtime.mjs update, from the checkout, on this Node; the runtime's new commit, or null when it did not move. */
  const update = (ref, from) => {
    const result = spawnSync(process.execPath, [script, 'update', '--repo', repo, '--runtime', runtime, ...teamFolderArgs, '--ref', ref], { cwd: repo, encoding: 'utf8', windowsHide: true })
    if (result.status !== 0) {
      const message = `${result.stderr ?? ''}${result.stdout ?? ''}`.replace(/\s+/g, ' ').trim() || result.error?.message || 'no message'
      say(`the update to ${ref} failed: dev-runtime.mjs exited ${result.status ?? 'without a code'}: ${message} The next move of ${ref} tries again; to try now, run ${scriptCommand('update')}`)
      return null
    }
    const to = runtimeHead()
    if (!to) return null
    say(`runtime updated from ${short(from)} to ${short(to)}; the board reloads.`)
    for (const line of liveLines(from, to)) say(line)
    return to
  }

  // A runtime behind the branch can catch up once no merge runs. A rollback, or a runtime ahead of or apart from the
  // branch, waits for the branch to move.
  const first = target()
  const startHead = runtimeHead()
  const startBranch = startHead ? checkRuntimeBranch() : null
  // Startup catch-up must be decided again if the runtime changes while it waits or was on a branch.
  let checkedStartupHead = startBranch === '' ? startHead : null
  let followed = null
  let pending = null
  let gone = false
  if (!first) say(`${repo} is on no branch: the runtime follows once it is on one.`)
  if (!startHead) {
    gone = true
    say(`the runtime folder ${runtime} is gone: recreate it with ${scriptCommand('setup')}`)
  } else if (first) {
    followed = first.commit
    if (reportStartupStatus(startHead, first, startBranch === '')) pending = 'startup'
  }

  // After an update: when the board shows its first sign of life, or how long it has not.
  let waitBack = null
  let quiet = false
  let waits = false
  let askedAt = 0
  let askNow = false
  for (;;) {
    // The branch before the log: the board logs a merge's start before it lands, so a branch moved by a merge comes
    // with that merge already read. git is asked every DEV.gitMs, and on the next poll after a merge's event.
    const ask = askNow || Date.now() - askedAt >= DEV.gitMs
    const now = ask ? target() : null
    const at = ask ? runtimeHead() : null
    if (ask) askedAt = Date.now()
    askNow = readNew()
    if (ask) {
      if (!at && !gone) {
        gone = true
        say(`the runtime folder ${runtime} is gone: recreate it with ${scriptCommand('setup')}`)
      } else if (at && gone) {
        gone = false
        say(`the runtime folder ${runtime} is back, at ${short(at)}.`)
      }
      if (now && now.commit !== followed) {
        // The branch moved (a merge, or a commit made outside the board): follow it once no merge is running.
        followed = now.commit
        pending = 'branch'
      }
      const wasOnBranch = Boolean(lastRuntimeBranch)
      const branch = at ? checkRuntimeBranch() : null
      const detached = branch === ''
      if (pending === 'startup') {
        if (branch) checkedStartupHead = null
        if (detached && now && at !== checkedStartupHead) {
          checkedStartupHead = at
          if (!reportStartupStatus(at, now, true)) {
            pending = null
            waits = false
          }
        }
      }
      if (pending && detached && now) {
        const from = pending === 'branch' && wasOnBranch ? sentBackFrom(at, now) : null
        if (from) {
          reportSentBack(at, from, now.ref)
          pending = null
          waits = false
        } else if (mergeRunning()) {
          if (!waits) say(`waits for the merge of ${[...running.values()].map((merge) => merge.title).join(', ')} to finish.`)
          waits = true
        } else {
          waits = false
          pending = null
          if (at !== now.commit) {
            const to = update(now.ref, at)
            if (to) waitBack = { since: Date.now(), from: at, to }
            quiet = false
          }
        }
      }
    }
    if (waitBack) {
      if (lastSign() > waitBack.since) {
        say(`the board is back, on ${short(waitBack.to)}.`)
        waitBack = null
      } else if (!quiet && Date.now() - waitBack.since > DEV.backMs) {
        quiet = true
        say(
          `the board has given no sign of life for ${spanText(DEV.backMs)} since the update to ${short(waitBack.to)}. Check \`orca plugin list\` (when Orca asks for approval, run ${scriptCommand('setup')}), or go back with ${scriptCommand(`update --ref ${waitBack.from}`)}`
        )
      }
    }
    await sleep(DEV.pollMs)
  }
}

async function main() {
  const [command = 'help', ...args] = commandLine()
  switch (command) {
    case 'board':
      board(args)
      return 0
    case 'tasks':
      tasks(args)
      return 0
    case 'ready':
      ready(args)
      return 0
    case 'assign':
    case 'start':
    case 'review':
    case 'steer':
    case 'remove':
      return cardRequest(command, args)
    case 'answer':
      return answer(args)
    case 'questions':
      questions(args)
      return 0
    case 'session':
      return session(args)
    case 'watch':
      return watch(args)
    case 'dev':
      return dev(args)
    case 'help':
    case '--help':
    case '-h':
      console.log(USAGE)
      return 0
    default:
      throw new UsageError(`There is no command '${command}'.\n\n${USAGE}`)
  }
}

main().then(
  (code) => (process.exitCode = code),
  (error) => {
    console.error(error instanceof UsageError ? error.message : `orchestra-board failed: ${error?.stack ?? error}`)
    process.exitCode = 1
  }
)
