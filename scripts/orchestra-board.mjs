// The orchestra-board command for any terminal, on the Node runtime that ships with Orca (ELECTRON_RUN_AS_NODE=1).
// The board writes this file into the team folder with its settings on the BOARD line, next to the launchers that
// run it (orchestra-board.cmd on Windows, orchestra-board.sh elsewhere), and rewrites them when they change.
// It reads only the team folder: the board files the worker keeps current (state/board.md, state/tasks.md, state/ready.md,
// team.json, sessions/<id>.md) and the requests/ the worker serves. Plain JavaScript, no dependencies.
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, extname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const BOARD = { flags: {}, noEffort: [], waitSeconds: 60 }

const TEAM_FOLDER = dirname(fileURLToPath(import.meta.url))
const REQUESTS = join(TEAM_FOLDER, 'requests')
/** The text a launcher prints for these commands, in the same words ORCHESTRA.md uses. */
const USAGE = `Usage: orchestra-board <command>

  board                                   the board's columns
  tasks [--agent <name or id>]            the open cards, or one agent's cards and reviews
  ready                                   the cards that can start now, in the order the worker queue starts them
  assign <task> <agent>                   put an agent on a card that has not started
  start <task> [agent]                    start a card, as Start on the board does
  start --next [n]                        start the first n cards of ready (default: one per free worker slot), as
                                          Start next... on the board does; beyond the free slots they are queued
  review <task> <agent>                   start a review of an Under Review card by that agent
  steer <task> "<update>" [agent]         send a running card's worker an update to its task
  remove <task>                           remove a card: stop its work and delete it from the board, for good
      --replaced-by <task>                the card that replaces it: the cards that wait for the removed one wait
                                          for it instead, and it keeps the removed card's waits
  session <agent> [topic]                 start the agent's CLI in this terminal, on its CLI, model and effort
      --cli <cli> --model <id> --effort <level>   another CLI, model or effort
      --print-only                        print the command instead of running it
      --new-tab                           start the agent in a new Orca tab, through the board
${BOARD.noEffort.map((cli) => `${cli} takes no effort flag, so it starts on the agent's model without its effort.
`).join('')}
steer and session also take --text-file <path> (or --text-file - for stdin): the update or the topic is read from
that file, as it is. Use it for any text with > < | & ^ % ! or quotes in it, or with line breaks: a shell acts on
those characters when they are on a command line.
assign, start, start --next, review, steer, remove and session --new-tab wait up to --timeout <seconds> (default ${BOARD.waitSeconds}) for the
board's outcome. Exit code 0: done. 1: the board refused, or the command was wrong. 2: no outcome in time.`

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
  // Read once: removed now, so a launcher that is killed leaves no arguments behind (it removes its folder at its end).
  rmSync(file, { force: true })
  // cmd echoed `rem * #<arguments>#`, after its prompt.
  const marker = 'rem * #'
  const start = text.indexOf(marker)
  const end = text.lastIndexOf('#')
  if (start < 0 || end < start + marker.length) throw new Error(`The launcher's arguments file ${file} is not as expected.`)
  return splitWindowsArgs(text.slice(start + marker.length, end))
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
  const usage = { assign: 'assign <task> <agent>', start: 'start <task> [agent]', review: 'review <task> <agent>', remove: 'remove <task> [--replaced-by <task>]', steer: 'steer <task> "<update>" [agent]' }[action]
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
    // Remove names no agent: the card goes whoever works on it.
    if (rest.length) throw new UsageError('remove takes a task, nothing after it: orchestra-board remove <task> [--replaced-by <task>].')
    const replacedBy = options['replaced-by']
    if (replacedBy === undefined) return sendRequest({ action, task: task.trim(), agent: null }, timeout)
    if (!replacedBy.trim()) throw new UsageError('--replaced-by needs a task: orchestra-board remove <task> --replaced-by <task>.')
    return sendRequest({ action, task: task.trim(), agent: null, replacedBy: replacedBy.trim() }, timeout)
  }
  if (action !== 'start' && !rest[0]?.trim()) throw new UsageError(`${action} needs an agent: orchestra-board ${action} <task> <agent>.`)
  if (rest.length > 1) throw new UsageError(`${action} takes a task and an agent, nothing after them: orchestra-board ${action} <task> <agent>.`)
  return sendRequest({ action, task: task.trim(), agent: rest[0]?.trim() || null }, timeout)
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

const CMD_META = /([()\][%!^"`<>&|;, *?])/g

/** One argument for a .cmd or .bat on cmd's command line: quoted as the C runtime reads it, then each meta character escaped twice (cmd parses the line, and the script's %* parses it again). */
function cmdArgument(arg) {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`
  return quoted.replace(CMD_META, '^$1').replace(CMD_META, '^$1')
}

/** The file Windows runs for `command`: the PATH and PATHEXT search a shell does; null when there is none. */
function windowsCommand(command) {
  if (/[\\/]/.test(command)) return existsSync(command) ? command : null
  const extensions = extname(command) ? [''] : (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  for (const dir of (process.env.Path || process.env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const file = join(dir, command + extension)
      if (existsSync(file)) return file
    }
  }
  return null
}

/**
 * The terminal's input for the agent's CLI, or null to pass on this process's own stdin. "In this terminal" means the
 * agent's CLI takes the keyboard, also when this process's stdin is not the terminal: a topic piped in with
 * --text-file - leaves stdin a pipe at its end, and on Windows Orca's executable running as Node gets NUL as its stdin.
 * So when stdin is no terminal, the CLI opens the terminal's input itself: the console's (CONIN$) on Windows, /dev/tty
 * on macOS and Linux. Without a terminal (a detached process), the agent's CLI gets whatever stdin there is.
 */
function terminalInput(platform = process.platform, stdinIsTerminal = Boolean(process.stdin.isTTY), open = openSync) {
  if (stdinIsTerminal) return null
  try {
    return open(platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty', 'r+')
  } catch {
    return null
  }
}

/** Runs the agent's CLI in this terminal and returns its exit code; a .cmd shim (an npm CLI) runs through cmd, escaped. */
function run(command, args) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ORCHESTRA_ARGS_FILE
  let file = command
  let fileArgs = args
  let verbatim = false
  if (process.platform === 'win32') {
    const found = windowsCommand(command)
    if (found && /\.(cmd|bat)$/i.test(found)) {
      file = env.ComSpec || 'cmd.exe'
      fileArgs = ['/d', '/s', '/c', `"${found.replace(CMD_META, '^$1')} ${args.map(cmdArgument).join(' ')}"`]
      verbatim = true
    } else if (found) file = found
  }
  const input = terminalInput()
  return new Promise((resolve) => {
    const child = spawn(file, fileArgs, { stdio: [input ?? 'inherit', 'inherit', 'inherit'], env, windowsVerbatimArguments: verbatim })
    if (input !== null) child.on('spawn', () => closeSync(input))
    child.on('error', (error) => {
      console.error(error.code === 'ENOENT' ? `${command} is not on the PATH: install it, or pass another with --cli.` : `${command} did not start: ${error.message}`)
      resolve(1)
    })
    child.on('exit', (code) => resolve(code ?? 1))
  })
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
    case 'session':
      return session(args)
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
