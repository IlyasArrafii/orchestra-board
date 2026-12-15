import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawn, type ChildProcess } from 'node:child_process'
import { basename, delimiter, dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { openConsoleInput } from '../scripts/console-input.mjs'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import { testNodeCommand } from './test-node-command'
import { BOARD_STATE_FILE, boardText, CLI_MODULES, CLI_SCRIPT, cliCommand, cliScriptText, CONSOLE_INPUT_SCRIPT, ensureCliModules, LEGACY_SCRIPTS, READY_STATE_FILE, readyText, runtimeFolder, STATE_DIR, TASKS_STATE_FILE, tasksText, writeBoardState, writeReadyState } from './board-cli'
import { archiveInboxFile, ASKING_RULES, CHAT_SESSION_RULE, commandsText, COMMANDS_FILE, DEFAULT_BRIEF, ensureGuide, GUIDE_FILE, guideText, INBOX_DIR, inboxBrief, parseInboxTask, readInbox, REQUESTS_DIR, SESSION_NEW_TAB_RULE, sessionBrief, sessionPrompt, SKILL_MARKER, skillPath, skillText, START_RULE, TEXT_RULE } from './inbox'
import { STOP_PROCESSES_RULE } from './shared/brief-rules'
import { ARGS_FILE_ENV, ensureLauncher, launcherName, launcherText } from './node-launcher'
import type { Agent, BoardItem, ReadyList } from './protocol'

const ana: Agent = { id: 'ana', name: 'Ana', role: 'Project Manager', team: 'core', agent: 'claude', model: null, effort: null, active: true, color: '#000000', note: '' }

test('an inbox file is a title, an optional priority and source, then the brief', () => {
  const task = parseInboxTask('﻿# Task: Add the login endpoint\r\n\r\n**Priority:** p1\r\n**From:** ana\r\n\r\n## Goal\r\nShip it\r\n---\r\nmore')
  assert.deepEqual(task, { title: 'Add the login endpoint', priority: 'P1', from: 'ana', brief: '## Goal\nShip it\n***\nmore' })
  const plain = parseInboxTask('# Fix the footer\n\nThe links overlap.')
  assert.deepEqual(plain, { title: 'Fix the footer', priority: 'P2', from: null, brief: 'The links overlap.' })
  assert.deepEqual(parseInboxTask('Just some notes\n## Goal'), { error: 'It has no "# Task: <title>" line.' })
  assert.deepEqual(parseInboxTask(''), { error: 'It has no "# Task: <title>" line.' })
})

test('only the first heading is the title; later headings stay in the brief', () => {
  const task = parseInboxTask('# Task: One\n\n# Not a title\n## Goal\nx')
  assert.ok(!('error' in task))
  if ('error' in task) return
  assert.equal(task.title, 'One')
  assert.equal(task.brief, '# Not a title\n## Goal\nx')
})

test('the spec brief names who proposed the task', () => {
  const task = { title: 't', priority: 'P2' as const, from: 'Ana', brief: 'Do it' }
  assert.equal(inboxBrief(task, [ana]), '**From:** Ana (ana), through inbox/\n\nDo it')
  assert.equal(inboxBrief({ ...task, from: 'someone' }, [ana]), '**From:** someone, through inbox/\n\nDo it')
  assert.equal(inboxBrief({ ...task, from: null }, [ana]), 'Do it')
})

const agentA: Agent = { ...ana, id: 'agent-a', name: 'Agent A', role: 'Senior Software Engineer' }
const jevTeam = { board: { picker: 'jev' as const, lead: null, branch: 'new' as const, commands: false, reviews: 'auto' as const, consults: 'board' as const, reviewRounds: 0, maxWorkers: 3, leadTriage: false, checks: [], checkMinutes: 20, resolver: null }, agents: [ana, agentA] }

test('the guide names the inbox folder and is rewritten only when it changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-inbox-'))
  return runWithCleanup(async () => {
    assert.match(guideText(dir, { ...jevTeam, template: null }), new RegExp(join(dir, INBOX_DIR).replace(/\\/g, '\\\\')))
    assert.match(guideText(dir, { ...jevTeam, template: null }), /Name files by their path from the repository root, such as src\/worker\.ts, never by the absolute path of a checkout/)
    assert.ok(guideText(dir, { ...jevTeam, template: null }).includes(`- ${START_RULE}`), 'every task-writing session reads that it never starts teammates itself')
    await ensureGuide(dir, jevTeam)
    assert.ok(existsSync(join(dir, INBOX_DIR)))
    assert.equal(readFileSync(join(dir, GUIDE_FILE), 'utf8'), guideText(dir, { ...jevTeam, template: null }))
    writeFileSync(join(dir, GUIDE_FILE), 'old')
    await ensureGuide(dir, jevTeam)
    assert.equal(readFileSync(join(dir, GUIDE_FILE), 'utf8'), guideText(dir, { ...jevTeam, template: null }))
  }, () => removeTempFolder(dir))
})

test("the guide uses the team's brief template, and says who picks the worker", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-inbox-'))
  return runWithCleanup(async () => {
    mkdirSync(join(dir, 'templates'))
    writeFileSync(join(dir, 'templates', 'task-brief.md'), '# Task: <judul singkat>\n\n**Priority:** <P1|P2|P3>\n\n## Goal\n<Satu kalimat>\n')
    await ensureGuide(dir, jevTeam)
    const guide = readFileSync(join(dir, GUIDE_FILE), 'utf8')
    assert.ok(guide.includes("Fill in the team's brief template (templates/task-brief.md)"))
    assert.ok(guide.includes('    ## Goal\n    <Satu kalimat>'))
    assert.match(guide, /Jev, the board's judge, picks/)
    assert.match(guide, /- \*\*Depends on:\*\* [^\n]*When a task named there is removed with a replacement \(`orchestra-board remove <old> --replaced-by <new>`\), the board rewrites the line of a card that has not started to name the replacement; a started card keeps its line\./)
    assert.ok(!guide.includes('## The team'), 'only a lead picker needs the roster')
    const byLead = guideText(dir, { board: { picker: 'lead', lead: 'ana', branch: 'current', commands: false, reviews: 'auto', consults: 'board', reviewRounds: 0, maxWorkers: 3, leadTriage: false, checks: [], checkMinutes: 20, resolver: null }, agents: [ana, agentA], template: null })
    assert.match(byLead, /as the lead \(Ana\) picked/)
    assert.ok(byLead.includes('| agent-a | Agent A | Senior Software Engineer |'))
    assert.match(byLead, /\*\*Assignee:\*\* <agent id>   \(required: who does it\)/)
    assert.match(byLead, /leave it out and the task runs in the current checkout/)
    assert.match(guideText(dir, { board: { picker: 'me', lead: null, branch: 'new', commands: false, reviews: 'auto', consults: 'board', reviewRounds: 0, maxWorkers: 3, leadTriage: false, checks: [], checkMinutes: 20, resolver: null }, agents: [ana], template: null }), /a person picks who does it/)
  }, () => removeTempFolder(dir))
})

test('the guide and the task command ask in rounds, look facts up, and give a brief that records the decisions', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-repo-'))
  return runWithCleanup(async () => {
    const team = join(repo, '.orca-team')
    mkdirSync(team)
    await ensureGuide(team, jevTeam)
    const guide = readFileSync(join(team, GUIDE_FILE), 'utf8')
    const manual = readFileSync(join(team, COMMANDS_FILE), 'utf8')
    for (const text of [guide, manual]) {
      assert.match(text, /in rounds\. Each round holds only the questions whose prerequisites are settled, numbered, each with your recommended answer/)
      assert.match(text, /Look up whatever the repository or the board can answer .* yourself; never ask the person that/)
      assert.match(text, /until nothing in the brief is assumed/)
      for (const name of ['Ana', 'Agent A', 'ana', 'agent-a']) assert.ok(!new RegExp(`\\b${name}\\b`).test(text), `no team's agent is named: ${name}`)
    }
    assert.ok(manual.includes(`## task <title>\n\nWrite one task for the board as ${join(team, GUIDE_FILE)} describes:\n\n1. ${ASKING_RULES[0]}`))
    assert.ok(manual.includes(`${ASKING_RULES.length + 1}. Write the file to ${join(team, INBOX_DIR)}, and say which file you wrote.`))
    const headings = [...guide.matchAll(/^ {4}## (.+)$/gm)].map((match) => match[1])
    assert.deepEqual(headings, ['Goal', 'Context', 'Scope', 'Out of scope', 'Acceptance criteria'])
    assert.ok(guide.includes('    Decisions taken:\n    - <A decision>: <its reason>'))
    assert.ok(guide.includes('## Before you write\n\n1. Look up'))
    assert.match(guide, /Describe behaviour and interfaces/)
    assert.match(guide, /Files you name are hints for the worker; never point at line numbers/)
    assert.match(guide, /Write each acceptance criterion so it can be checked on its own/)
    for (const line of ['**From:** <your agent id>', '**Reviewer:** <agent id>', '**Depends on:** <exact title of another task>', 'Write each brief so one worker can finish it alone', 'Do not write to tasks/ yourself'])
      assert.ok(guide.includes(line), `the existing line stays: ${line}`)
    assert.ok(DEFAULT_BRIEF.startsWith('# Task: <short title>\n\n**Priority:** P1 | P2 | P3\n\n## Goal'))
  }, () => removeTempFolder(repo))
})

test('the inbox waits for files to settle, skips folders and other files, and archives what it read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-inbox-'))
  return runWithCleanup(async () => {
    await ensureGuide(dir, jevTeam)
    const inbox = join(dir, INBOX_DIR)
    writeFileSync(join(inbox, 'b.md'), '# Task: B')
    writeFileSync(join(inbox, 'a.md'), '# Task: A')
    writeFileSync(join(inbox, 'notes.txt'), 'x')
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(inbox, 'a.md'), old, old)
    const { ready, waiting } = await readInbox(dir)
    assert.deepEqual(ready.map((entry) => entry.name), ['a.md'])
    assert.equal(waiting, 1)
    assert.equal(ready[0].text, '# Task: A')
    await archiveInboxFile(dir, ready[0], 'processed', new Date(0))
    assert.deepEqual(readdirSync(join(inbox, 'processed')), ['1970-01-01T00-00-00-000Z-a.md'])
    const later = await readInbox(dir, Date.now() + 60_000)
    assert.deepEqual(later.ready.map((entry) => entry.name), ['b.md'])
  }, () => removeTempFolder(dir))
})

test('a session prompt is one line: who the agent is, where its prompts are, and how to write tasks', () => {
  const prompt = sessionPrompt({ agent: ana, teamFolder: join('C:', 'repo', '.orca-team'), hasTeamPrompt: true, topic: '  plan\nthe billing page ', picksAgents: true })
  assert.ok(!prompt.includes('\n'))
  assert.match(prompt, /You are Ana, Project Manager, agent "ana"/)
  assert.ok(prompt.includes(join('C:', 'repo', '.orca-team', 'agents', 'ana.md')))
  assert.ok(prompt.includes(join('C:', 'repo', '.orca-team', 'teams', 'core.md')))
  assert.ok(prompt.includes(join('C:', 'repo', '.orca-team', GUIDE_FILE)))
  assert.match(prompt, /"\*\*From:\*\* ana"/)
  assert.match(prompt, /Topic: plan the billing page$/)
  assert.match(prompt, /You pick the worker and the reviewer of each task/)
  assert.ok(prompt.includes(START_RULE), 'a session starts teammates only through the board')
  assert.ok(prompt.includes(CHAT_SESSION_RULE), 'a session never coordinates workers itself')
  assert.equal(prompt.split(STOP_PROCESSES_RULE).length - 1, 1, 'the first message carries the shared rule on stopping processes once')
  assert.ok(prompt.includes(`${CHAT_SESSION_RULE} ${STOP_PROCESSES_RULE}`), 'the rule follows the chat session rule')
  assert.ok(!prompt.includes('\r'))
  assert.match(CHAT_SESSION_RULE, /never run `orca orchestration worker-start`, `ask`, `reply` or `check` for board tasks/)
  assert.match(CHAT_SESSION_RULE, /A worker on a dispatched task is not a chat session: it asks questions and consults with `orca orchestration ask`/)
  assert.ok(prompt.includes(`are in ${join('C:', 'repo', '.orca-team', COMMANDS_FILE)}. Keep track of your own work: open by listing your open cards`), 'and opens with its own cards')
  assert.match(START_RULE, /never run `orca orchestration worker-start`.*never pass --model or --effort/)
  const noTopic = sessionPrompt({ agent: ana, teamFolder: 'x', hasTeamPrompt: false, topic: '', picksAgents: false })
  assert.match(noTopic, /The board picks the worker of each task/)
  assert.ok(!noTopic.includes('teams'))
  assert.match(noTopic, /asking what we are working on\.$/)
})

type Ran = { code: number | null; stdout: string; stderr: string }

/** Runs `file args` (the CLI on Orca's Node, or cmd with a launcher) in `cwd`, with `input` on stdin. */
function runProcess(file: string, args: string[], options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv; verbatim?: boolean } = {}): { child: ChildProcess; done: Promise<Ran> } {
  const child = spawn(file, args, { cwd: options.cwd, env: options.env ?? process.env, windowsHide: true, windowsVerbatimArguments: options.verbatim })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk) => (stdout += String(chunk)))
  child.stderr?.on('data', (chunk) => (stderr += String(chunk)))
  child.stdin?.end(options.input ?? '')
  const done = new Promise<Ran>((resolve) => child.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })))
  return { child, done }
}

const nodeEnv = () => ({ ...process.env, ELECTRON_RUN_AS_NODE: '1' })

/** The team folder's CLI, run on this runtime's Node as its launcher does. */
const cli = (dir: string, args: string[], options: { cwd?: string; input?: string } = {}) => runProcess(process.execPath, [join(dir, CLI_SCRIPT), ...args], { ...options, env: nodeEnv() })

/** The Windows launcher, run by cmd from a command line as a shell runs it: cmd parses the line once, the launcher never again. */
const viaLauncher = (dir: string, line: string, options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {}) =>
  runProcess(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${join(dir, launcherName(CLI_SCRIPT, 'windows'))}" ${line}"`], { ...options, verbatim: true })

/**
 * Orca's own executable, found next to the orca CLI on PATH (<app>/resources/bin), so the launcher tests run the CLI
 * on Orca itself, as a team does; this test runner's Node when Orca is not installed.
 */
function orcaApp(): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (basename(dir) !== 'bin' || basename(dirname(dir)) !== 'resources') continue
    const root = dirname(dirname(dir))
    const app = process.platform === 'win32' ? join(root, 'Orca.exe') : process.platform === 'darwin' ? join(root, 'MacOS', 'Orca') : join(root, 'orca')
    if (existsSync(app)) return app
  }
  return process.execPath
}

const run = async (dir: string, ...args: string[]) => {
  const ran = await cli(dir, args).done
  if (ran.code !== 0) throw new Error(ran.stderr || ran.stdout)
  return ran.stdout
}

const SPECIAL = 'Settings -> Board & 50% | "done" ^ !x'

test("sessions/<id>.md and the CLI's session start the same session in any terminal; --print-only shows the command", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-session-'))
  return runWithCleanup(async () => {
    const lead: Agent = { ...ana, id: 'lena', name: 'Lena', role: 'Lead', agent: null, team: null }
    const team = { board: { picker: 'lead' as const, lead: 'ana', branch: 'new' as const, commands: false, reviews: 'auto' as const, consults: 'board' as const, reviewRounds: 0, maxWorkers: 3, leadTriage: false, checks: [], checkMinutes: 20, resolver: null }, agents: [{ ...ana, model: 'claude-opus-5-5', effort: 'high' }, agentA, lead] }
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ version: 1, roles: [], teams: [], agents: team.agents, board: team.board }))
    mkdirSync(join(dir, 'sessions'))
    writeFileSync(join(dir, 'sessions', 'gone.md'), 'old agent')
    await ensureGuide(dir, team)
    assert.deepEqual(readdirSync(join(dir, 'sessions')).sort(), ['agent-a.md', 'ana.md', 'lena.md'], 'a brief per agent, none for agents that left')
    const brief = readFileSync(join(dir, 'sessions', 'ana.md'), 'utf8')
    assert.equal(brief, `${sessionBrief({ agent: team.agents[0], teamFolder: dir, hasTeamPrompt: false, picksAgents: true })}\n`)
    assert.equal(brief.split(STOP_PROCESSES_RULE).length - 1, 1, 'the saved session brief carries the shared rule on stopping processes once')
    assert.match(brief, /You pick the worker and the reviewer/)
    assert.ok((await run(dir, 'help')).includes("gemini takes no effort flag, so it starts on the agent's model without its effort."), 'the help says which CLI starts without the effort')
    const printed = async (...args: string[]) => JSON.parse(await run(dir, 'session', ...args, '--print-only')) as string[]
    const own = await printed('ana', 'plan  the billing page')
    assert.deepEqual(own.slice(0, 5), ['claude', '--model', 'claude-opus-5-5', '--effort', 'high'], "the agent's model and effort from team.json")
    assert.equal(own.length, 6)
    assert.equal(own[5], sessionPrompt({ agent: team.agents[0], teamFolder: dir, hasTeamPrompt: false, picksAgents: true, topic: 'plan the billing page' }), 'the same first message as Start session')
    const other = await printed('Ana', '--cli', 'codex')
    assert.equal(other[0], 'codex')
    assert.ok(!other.includes('--model') && !other.includes('-c'), "another CLI starts on its own default model and effort, not the agent's")
    const chosen = await printed('ana', '--model', 'claude-sonnet-5-5')
    assert.deepEqual(chosen.slice(0, 3), ['claude', '--model', 'claude-sonnet-5-5'], "another model leaves out the agent's effort")
    assert.ok(!chosen.includes('--effort'))
    assert.deepEqual((await printed('ana', '--cli', 'codex', '--model', 'gpt-6', '--effort', 'xhigh')).slice(0, 5), ['codex', '--model', 'gpt-6', '-c', 'model_reasoning_effort=xhigh'], 'codex takes its effort as a setting')
    assert.deepEqual((await printed('ana', '--cli', 'gemini', '--model', 'gemini-3', '--effort', 'high')).slice(0, 4), ['gemini', '--model', 'gemini-3', '-i'], 'gemini has no effort flag')
    const noModel = await cli(dir, ['session', 'ana', '--cli', 'codex', '--effort', 'high', '--print-only']).done
    assert.deepEqual((JSON.parse(noModel.stdout) as string[]).slice(0, 1), ['codex'])
    assert.ok(!noModel.stdout.includes('model_reasoning_effort'), 'no effort without a model')
    assert.match(noModel.stderr, /--effort goes with a model, and codex has none here, so it starts without the effort\. Pass --model as well\./, 'and the CLI says so')
    assert.equal((await cli(dir, ['session', 'ana', '--print-only']).done).stderr, '', "the agent's own model and effort start without a warning")
    assert.match(other[1], /Start by asking what we are working on\.$/)
    const topicFile = join(dir, 'topic.txt')
    writeFileSync(topicFile, `${SPECIAL}\nand more`)
    assert.match((await printed('ana', '--text-file', topicFile))[5], new RegExp(`Topic: ${SPECIAL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} and more$`), 'a topic from a file')
    const noCli = await cli(dir, ['session', 'lena', '--print-only']).done
    assert.deepEqual([noCli.code, noCli.stderr], [1, 'Lena has no Agent CLI. Pass one, for example --cli claude.'])
    assert.deepEqual((await printed('lena', '--cli', 'gemini')).slice(0, 2), ['gemini', '-i'])
    const nobody = await cli(dir, ['session', 'nobody', '--print-only']).done
    assert.deepEqual([nobody.code, nobody.stderr], [1, "There is no agent 'nobody'. The agents are: ana, agent-a, lena."])
    const overrides = await cli(dir, ['session', 'ana', '--new-tab', '--model', 'x']).done
    assert.equal(overrides.code, 1)
    assert.match(overrides.stderr, /--new-tab starts the agent through the board, on the CLI, model and effort set for it/, 'a new tab runs on Settings, as Start session does')
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ version: 1, roles: [], teams: [], agents: [{ ...team.agents[0], effort: 'max' }], board: team.board }))
    assert.deepEqual((await printed('ana')).slice(0, 5), ['claude', '--model', 'claude-opus-5-5', '--effort', 'max'], 'a change to team.json applies to the next start')
  }, () => removeTempFolder(dir))
})

test("session starts the agent's CLI in this terminal with its model, effort and first message, through an npm-style .cmd shim too, and no file appears", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-session-run-'))
  return runWithCleanup(async () => {
    const team = { ...jevTeam, agents: [{ ...ana, model: 'claude-opus-5-5', effort: 'high' }] }
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ version: 1, roles: [], teams: [], agents: team.agents, board: team.board }))
    await ensureGuide(dir, team)
    // A stand-in claude on PATH that records the arguments it got. On Windows it is a .cmd that passes them on with
    // %*, as npm's shims do, so cmd parses the line once more, and it records whether its stdin is the console. The
    // runtime the suite runs on cannot tell (Orca's executable running as Node reports no TTY even for the console),
    // so the .cmd asks Windows' timeout, a console program that exits 1 at once on a stdin that is no console (NUL or
    // a pipe). It runs by its path: Git's GNU timeout may come first on PATH.
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const record = join(dir, 'args.json')
    writeFileSync(join(bin, 'record.cjs'), `require('fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), console: process.env.STAND_IN_CONSOLE === '1' }))\n`)
    if (process.platform === 'win32') {
      writeFileSync(join(bin, 'claude.cmd'), `@echo off\r\nset "STAND_IN_CONSOLE="\r\n"%SystemRoot%\\System32\\timeout.exe" /t 0 >nul 2>nul && set "STAND_IN_CONSOLE=1"\r\n${testNodeCommand()} "%~dp0record.cjs" %*\r\n`)
    } else {
      writeFileSync(join(bin, 'claude'), `#!/bin/sh\n${testNodeCommand()} "$(dirname "$0")/record.cjs" "$@"\n`)
      chmodSync(join(bin, 'claude'), 0o755)
    }
    const topicFile = join(dir, 'topic.txt')
    writeFileSync(topicFile, SPECIAL)
    const cwd = join(dir, 'cwd')
    mkdirSync(cwd)
    const env: NodeJS.ProcessEnv = nodeEnv()
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
    env[pathKey] = `${bin}${delimiter}${env[pathKey] ?? ''}`
    // On Orca's own executable, as the launcher runs it.
    const ran = await runProcess(orcaApp(), [join(dir, CLI_SCRIPT), 'session', 'ana', '--text-file', topicFile], { cwd, env }).done
    assert.equal(ran.code, 0, ran.stderr)
    const expected = ['--model', 'claude-opus-5-5', '--effort', 'high', sessionPrompt({ agent: team.agents[0], teamFolder: dir, hasTeamPrompt: false, picksAgents: false, topic: SPECIAL })]
    const recorded = JSON.parse(readFileSync(record, 'utf8')) as { args: string[]; console: boolean }
    assert.deepEqual(recorded.args, expected, 'every argument reached the CLI as it is')
    assert.deepEqual(readdirSync(cwd), [], 'no file appears in the folder the command ran in')

    // Give the CLI a TTY indicator without requiring a real terminal in the test runner, and replace its console input
    // module with a stand-in that throws: a command line that opens the module while its stdin is a terminal exits 1.
    const preload = join(dir, 'stdin-tty.cjs')
    writeFileSync(preload, 'process.stdin.isTTY = true\n')
    writeFileSync(join(dir, CONSOLE_INPUT_SCRIPT), 'export function openConsoleInput() { throw new Error("stdin is already a terminal") }\n')
    rmSync(record)
    const withTty = await runProcess(orcaApp(), ['--require', preload, join(dir, CLI_SCRIPT), 'session', 'ana', '--text-file', topicFile], { cwd, env }).done
    assert.equal(withTty.code, 0, 'a stdin that is the terminal is passed on, and nothing is opened: the stand-in throws when it is called')
    assert.deepEqual((JSON.parse(readFileSync(record, 'utf8')) as { args: string[] }).args, expected, 'the session ran on its own stdin, with nothing opened')
    await ensureCliModules(dir)

    if (process.platform !== 'win32') return
    // In a console of its own, as a person's terminal: Orca as Node has no console input (its stdin is NUL), and the
    // agent's CLI still gets the keyboard. start opens the console minimized; cmd runs the launcher in it.
    rmSync(record)
    const comspec = process.env.ComSpec || 'cmd.exe'
    const temp = join(dir, 'temp')
    mkdirSync(temp)
    const consoleEnv = { ...process.env, TEMP: temp, TMP: temp }
    const script = join(dir, 'in-console.cmd')
    writeFileSync(script, `@echo off\r\nset "PATH=${bin};%PATH%"\r\ncall "${join(dir, launcherName(CLI_SCRIPT, 'windows'))}" session ana\r\n`)
    await ensureLauncher(dir, CLI_SCRIPT, orcaApp())
    const inConsole = runProcess(comspec, ['/d', '/s', '/c', `"start "" /wait /min "${comspec}" /d /c "${script}""`], { cwd, env: consoleEnv, verbatim: true })
    const guard = setTimeout(() => inConsole.child.kill(), 60_000)
    await inConsole.done
    clearTimeout(guard)
    assert.equal((JSON.parse(readFileSync(record, 'utf8')) as { console: boolean }).console, true, "the agent CLI's stdin is the console")
    assert.deepEqual(readdirSync(cwd), [], 'and no file appears')
    // The topic piped in with --text-file -: the CLI reads it from the pipe, and the agent's CLI still gets the console.
    rmSync(record)
    writeFileSync(script, `@echo off\r\nset "PATH=${bin};%PATH%"\r\necho plan the billing page| call "${join(dir, launcherName(CLI_SCRIPT, 'windows'))}" session ana --text-file -\r\n`)
    const piped = runProcess(comspec, ['/d', '/s', '/c', `"start "" /wait /min "${comspec}" /d /c "${script}""`], { cwd, env: consoleEnv, verbatim: true })
    const pipedGuard = setTimeout(() => piped.child.kill(), 60_000)
    await piped.done
    clearTimeout(pipedGuard)
    const fromPipe = JSON.parse(readFileSync(record, 'utf8')) as { args: string[]; console: boolean }
    assert.match(fromPipe.args.at(-1) ?? '', / Topic: plan the billing page$/, 'the topic came from the pipe')
    assert.equal(fromPipe.console, true, "with the topic piped in, the agent CLI's stdin is still the console")
    assert.deepEqual(readdirSync(cwd), [], 'and no file appears')
  }, () => removeTempFolder(dir))
})

test("session's console input module opens the keyboard device for each platform and returns null when unavailable", () => {
  const opened: string[] = []
  const open = (path: string, flags: string) => {
    opened.push(`${path} ${flags}`)
    return 7
  }
  const noTerminal = () => {
    throw Object.assign(new Error('no terminal'), { code: 'ENXIO' })
  }
  for (const platform of ['linux', 'darwin']) {
    opened.length = 0
    assert.equal(openConsoleInput(platform, open), 7, `${platform}: opens the terminal`)
    assert.deepEqual(opened, ['/dev/tty r+'], `${platform}: the terminal is /dev/tty`)
    assert.equal(openConsoleInput(platform, noTerminal), null, `${platform}: no terminal`)
  }
  opened.length = 0
  assert.equal(openConsoleInput('win32', open), 7)
  assert.deepEqual(opened, ['\\\\.\\CONIN$ r+'], "Windows: the console's input")
  assert.equal(openConsoleInput('win32', noTerminal), null, 'Windows: no console')
})

test('ORCHESTRA.md always, and the Claude Code skill in the repository while commands are on; never over a skill that is not ours', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-repo-'))
  return runWithCleanup(async () => {
    const team = join(repo, '.orca-team')
    mkdirSync(team)
    const on = { board: { picker: 'jev' as const, lead: null, branch: 'new' as const, commands: true, reviews: 'auto' as const, consults: 'board' as const, reviewRounds: 0, maxWorkers: 3, leadTriage: false, checks: [], checkMinutes: 20, resolver: null }, agents: [ana] }
    await ensureGuide(team, on)
    const manual = readFileSync(join(team, COMMANDS_FILE), 'utf8')
    const command = cliCommand(team)
    assert.equal(command, process.platform === 'win32' ? `"${join(team, 'orchestra-board.cmd')}"` : `sh '${join(team, 'orchestra-board.sh')}'`)
    assert.ok(manual.includes(`- The board's command line: \`${command}\`. It runs ${join(team, CLI_SCRIPT)} on the Node inside Orca`), 'ORCHESTRA.md names the launcher')
    assert.ok(!/\.ps1|pwsh -NoLogo|-File /.test(manual), 'no command runs PowerShell')
    const setup = manual.slice(manual.indexOf('## setup'), manual.indexOf('## agents'))
    assert.ok(/\n5\. The board's files: [^\n]*\n\n$/.test(setup), 'setup checks five items, the board\'s files last')
    for (const module of CLI_MODULES) assert.ok(setup.includes(join(team, module.name)), `the setup item names ${module.name} in the team folder`)
    assert.ok(!/pwsh|PowerShell/.test(setup), 'and asks for no PowerShell')
    assert.ok(manual.includes('orchestra-board agent <name> [topic] --new'))
    assert.ok(manual.includes(`Starting agents: ${START_RULE}`), 'ORCHESTRA.md tells agents never to type the flags')
    assert.ok(manual.includes('Do not add --cli, --model or --effort'))
    assert.ok(manual.includes('This session keeps the CLI, model and effort it already runs on, not the ones set for the agent in Settings → Agents.'), "in-session agent keeps this session's model")
    assert.ok(manual.includes("use `agent <name> [topic] --new` instead"), "--new runs on the agent's own")
    assert.ok(manual.includes(`    ${command} session <id> --new-tab\n`))
    assert.ok(manual.includes(`    ${command} session <id> --new-tab --text-file "<file>"\n`))
    const newTab = manual.slice(manual.indexOf('## agent <name> [topic] --new'), manual.indexOf('## board'))
    assert.ok(newTab.includes(`\n${SESSION_NEW_TAB_RULE}\n`), 'the session section says an agent runs session only with --new-tab, and why')
    assert.match(SESSION_NEW_TAB_RULE, /only with --new-tab: without it, the agent's CLI .* takes its keyboard/)
    assert.ok(manual.includes(`## board\n\nRun this and show its output as it is:\n\n    ${command} board\n`), 'board prints the columns the board wrote')
    for (const line of ['orchestra-board tasks ', 'orchestra-board assign <task> <agent> ', 'orchestra-board start <task> [agent] ', 'orchestra-board review <task> <agent> ', 'orchestra-board remove <task> ']) {
      assert.ok(manual.includes(`    ${line}`), `help lists ${line.trim()}`)
    }
    const help = manual.split('## help\n')[1].split('\n## ')[0]
    assert.match(help, /\n {4}orchestra-board steer <task> "<update>" \[agent\]\n {49}send a running card's worker an update to its task\n {49}\[agent\]: the agent of the team sending it, who signs the Steer line\n/)
    assert.match(help, /\n {4}orchestra-board answer <task> <n> "<answer>" \[agent\]\n {49}send the person's answer to the lead's question n \(--dismiss, --done\)\n {49}\[agent\]: the agent of the team whose session relays the person's answer\n/)
    for (const action of ['assign "<task>" "<agent>"', 'start "<task>" "<agent>"', 'review "<task>" "<agent>"', 'steer "<task>" --text-file "<file>" "<agent>"', 'remove "<task>" "<agent>"']) {
      assert.ok(manual.includes(`    ${command} ${action}\n`), `${action.split(' ')[0]} runs the CLI`)
    }
    assert.ok(manual.includes(TEXT_RULE), 'text with shell characters goes through --text-file')
    assert.match(TEXT_RULE, /> < \| & \^ % ! ` \$ and quotes[^]*--text-file "<file>"[^]*--text-file -/)
    assert.match(manual, /The file way is always safe, whatever the text holds, because no shell reads it: write that JSON yourself/)
    const steer = manual.split('## steer <task> "<update>" [agent]\n')[1].split('\n## ')[0]
    assert.match(steer, /A running task you wrote that only needs an update is steered, never replaced or removed\./, 'agents steer their running tasks instead of replacing them')
    assert.match(manual, /refuses a card that has not started \(edit its spec instead\), one under review \(send it back with a note instead\) and one that is done/)
    assert.match(steer, /If the command prints a line beginning "Orca did not answer in time" or the outcome file in requests\/done\/ has that line as its message, the update stays recorded as a `Steer` line and may have reached the worker\./)
    assert.match(steer, /If the command prints a line beginning "The board restarted while it ran this steer" or the outcome file in requests\/done\/ has that line as its message, the update may be recorded as a `Steer` line and may have reached the worker\. Show the line as it is\. Send the same update again only if the person asks after checking the worker's session\./)
    const requests = manual.slice(manual.indexOf('### How assign, start, review, steer, remove and answer run'), manual.indexOf('## task <title>'))
    assert.match(requests, /1: the board refused and the line says why, or Orca did not confirm a steer, or the board's restart cut off the request: the line says so and that the request was not run again\. For an unconfirmed steer, the line says the update stays recorded and may have reached the worker\. 2:/)
    assert.match(requests, /The file way[^\n]*`"ok": false` means the board refused the request: the message says why; or a steer was not confirmed by Orca, and the message begins "Orca did not answer in time": the update stays recorded as a `Steer` line and may have reached the worker; or the board's restart cut off the request, and the message begins "The board restarted while it ran": for a steer, the update may be recorded as a `Steer` line and may have reached the worker\./)
    assert.ok(manual.includes(`## tasks\n\nRun this and show its output as it is:\n\n    ${command} tasks\n`), 'tasks prints what the board keeps current')
    assert.ok(!manual.includes('-Json'), 'no command reads the raw board JSON')
    assert.ok(manual.includes(`Chat sessions: ${CHAT_SESSION_RULE}`), 'agent sessions start, assign and review only through these commands')
    assert.equal(manual.split(STOP_PROCESSES_RULE).length - 1, 1, 'ORCHESTRA.md carries the shared rule on stopping processes once')
    assert.ok(manual.includes(`Stopping processes: ${STOP_PROCESSES_RULE}`), 'said among the rules the session follows')
    assert.match(manual, /Open with the agent's own work: run this with the agent's ID[^\n]*\n\n {4}[^\n]* tasks --agent <id>\n\n[^\n]*When it prints "No open cards\.", say "No open cards for <name>\."/)
    assert.match(manual, /Before the session ends[^\n]*run the same command again/)
    assert.match(manual, /## remove <task> \[agent\][\s\S]*cannot be undone[\s\S]*A Merged card cannot be removed\./)
    // Replacing a task it wrote: the new task first, then the removal naming it, so the links follow it.
    assert.match(manual, /### Replacing a task\n\nAn agent that replaces a task it wrote \(a rewritten brief[^)]*\) writes the new task first, then removes the old card naming the new one\. When this session is an agent of the team, put that agent's ID last, so the History lines the removal writes name it:\n\n {4}\S+ remove "<old task>" --replaced-by "<new task>" "<your id>"\n\nA removal with a replacement that the person typed runs as remove's section says above, with the agent they typed\./)
    assert.match(manual, /each moved card's says "Now waits for <new title> \(replaced <old title>\)": signed by the agent that removed it, when it named itself, else the person's\./)
    assert.ok(manual.includes('        --replaced-by <task>                     the card that replaces it: its links move to that card\n'), 'help lists --replaced-by')
    assert.ok(manual.includes('`--replaced-by` adds `"replacedBy": "<title or spec file>"`'), 'the request file names the replacement')
    assert.ok(existsSync(join(team, REQUESTS_DIR)), 'requests/ is there to watch')
    assert.ok(existsSync(join(team, CLI_SCRIPT)) && existsSync(join(team, launcherName(CLI_SCRIPT))), 'the CLI and its launcher')
    const skill = readFileSync(skillPath(repo), 'utf8')
    assert.match(skill, /^---\nname: orchestra-board\n/)
    assert.ok(skill.includes(SKILL_MARKER))
    assert.ok(skill.includes('.orca-team/ORCHESTRA.md'), 'the skill points to the manual by a path inside the repository')
    assert.ok(skill.includes(`.orca-team/${launcherName(CLI_SCRIPT)}`) && !/\.ps1|pwsh/.test(skill), 'and names the Node launcher, no PowerShell')
    await ensureGuide(team, { ...on, board: { ...on.board, commands: false } })
    assert.ok(!existsSync(skillPath(repo)), 'turning commands off removes our skill')
    assert.ok(existsSync(join(team, COMMANDS_FILE)), 'the manual stays for other CLIs')
    mkdirSync(join(repo, '.claude', 'skills', 'orchestra-board'), { recursive: true })
    writeFileSync(skillPath(repo), 'my own skill')
    await ensureGuide(team, on)
    assert.equal(readFileSync(skillPath(repo), 'utf8'), 'my own skill', 'a skill that is not ours is never replaced')
  }, () => removeTempFolder(repo))
})

test('orchestra-board help lists an unconfirmed steer under exit code 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-help-'))
  return runWithCleanup(async () => {
    await ensureGuide(dir, jevTeam)
    const usage = await cli(dir, ['help']).done
    assert.equal(usage.code, 0)
    assert.match(usage.stdout, /Exit code 0: done\. 1: the board refused, the command was wrong, or Orca did not confirm a steer\. 2: no outcome in time\./)
  }, () => removeTempFolder(dir))
})

test('the board stops writing tasks.ps1, request.ps1 and session.ps1 and removes the copies it wrote before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-legacy-'))
  return runWithCleanup(async () => {
    for (const name of LEGACY_SCRIPTS) writeFileSync(join(dir, name), 'param()')
    writeFileSync(join(dir, 'board.ps1'), 'not the board\'s')
    await ensureGuide(dir, jevTeam)
    assert.deepEqual(LEGACY_SCRIPTS, ['tasks.ps1', 'request.ps1', 'session.ps1'])
    for (const name of LEGACY_SCRIPTS) assert.ok(!existsSync(join(dir, name)), `${name} is removed`)
    assert.ok(existsSync(join(dir, 'board.ps1')), 'a file the board never wrote stays')
    assert.equal(readdirSync(dir).filter((name) => name.endsWith('.ps1')).length, 1)
  }, () => removeTempFolder(dir))
})

/**
 * Removes `link` as a link, never what it points at, and says whether a link is still there. On the Node inside
 * Orca, rmSync on a junction throws EISDIR, and a recursive rmSync of the folder that holds it walks through it.
 */
function unlinkLink(link: string): boolean {
  try {
    if (lstatSync(link).isSymbolicLink()) unlinkSync(link)
  } catch {
    // Whether a link is still there is read below.
  }
  return lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() ?? false
}

test('the launchers run the CLI on Orca\'s executable with ELECTRON_RUN_AS_NODE, and are rewritten when its path changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-launcher-'))
  // Made on Windows below: a junction to the folder that holds Orca's executable, which the cleanup unlinks first.
  const link = join(dir, 'Orcä ï')
  return runWithCleanup(async () => {
    const sh = launcherText('/Applications/Orca It\'s.app/Contents/MacOS/Orca', CLI_SCRIPT, 'posix')
    assert.ok(sh.startsWith('#!/bin/sh\n'))
    assert.ok(sh.includes(`ELECTRON_RUN_AS_NODE=1 exec '/Applications/Orca It'\\''s.app/Contents/MacOS/Orca' "$(dirname "$0")/orchestra-board.mjs" "$@"\n`), 'macOS and Linux: exec Orca as Node, every argument passed on as it is')
    const cmd = launcherText('C:\\Program Files\\Orca 100%\\Orca.exe', CLI_SCRIPT, 'windows')
    assert.ok(cmd.includes('>nul 2>&1 chcp 65001\r\nset "ORCHESTRA_EXE=C:\\Program Files\\Orca 100%%\\Orca.exe"\r\n'), "Windows: Orca's path, a % in it doubled, read while UTF-8 is the code page")
    assert.ok(cmd.includes('set "ELECTRON_RUN_AS_NODE=1"\r\n"%ORCHESTRA_EXE%" "%~dp0orchestra-board.mjs"\r\n'), 'run as Node')
    assert.ok(cmd.includes('@for %%\u0001 in (1) do rem * #%*#'), 'the arguments are echoed in a REM line, which cmd does not parse, with a loop variable no text holds')
    assert.equal(cmd.split('%*').length, 2, 'and passed on nowhere else')
    assert.equal(launcherName(CLI_SCRIPT, 'windows'), 'orchestra-board.cmd')
    assert.equal(launcherName(CLI_SCRIPT, 'posix'), 'orchestra-board.sh')
    const file = await ensureLauncher(dir, CLI_SCRIPT, 'C:\\old\\Orca.exe')
    assert.ok(readFileSync(file, 'utf8').includes('old'))
    await ensureLauncher(dir, CLI_SCRIPT, process.execPath)
    assert.equal(readFileSync(file, 'utf8'), launcherText(process.execPath, CLI_SCRIPT), 'a new Orca path is written in')
    await ensureGuide(dir, jevTeam)
    assert.equal(readFileSync(join(dir, CLI_SCRIPT), 'utf8'), cliScriptText(), 'the CLI with the board\'s settings')
    for (const module of CLI_MODULES) {
      assert.equal(readFileSync(join(dir, module.name), 'utf8'), readFileSync(module.source, 'utf8'), `the team folder holds the plugin's ${module.name}`)
      writeFileSync(join(dir, module.name), 'old')
    }
    await ensureGuide(dir, jevTeam)
    for (const module of CLI_MODULES) {
      assert.equal(readFileSync(join(dir, module.name), 'utf8'), readFileSync(module.source, 'utf8'), `writing the CLI refreshes ${module.name}`)
    }
    await ensureLauncher(dir, CLI_SCRIPT, orcaApp())
    assert.match(cliScriptText(), /^const BOARD = \{"flags":\{"claude":\{"model":\["--model","\{model\}"\],"effort":\["--model","\{model\}","--effort","\{effort\}"\]\}/m, 'the flags come from launchFlags')
    if (process.platform !== 'win32') return
    // Run it as a shell does: cmd parses the line once; the launcher hands the arguments over untouched.
    const cwd = join(dir, 'cwd')
    const temp = join(dir, 'temp')
    mkdirSync(cwd)
    mkdirSync(temp)
    const options = { cwd, env: { ...process.env, TEMP: temp, TMP: temp } }
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ agents: jevTeam.agents }))
    // cmd hands the launcher no>body&x|y: a launcher that passed it on with %* would write a file named body and run x.
    const ran = await viaLauncher(dir, 'session no^>body^&x^|y --print-only', options).done
    assert.equal(ran.stderr, "There is no agent 'no>body&x|y'. The agents are: ana, agent-a.")
    assert.equal(ran.code, 1, 'the exit code comes back through the launcher')
    const help = await viaLauncher(dir, 'help', options).done
    assert.deepEqual([help.code, help.stdout.split('\n')[0]], [0, 'Usage: orchestra-board <command>'], 'the CLI runs on Orca with no other runtime')
    for (const name of ['100%about', 'x%ay', '%~fa']) {
      const percent = await viaLauncher(dir, `session ${name} --print-only`, options).done
      assert.equal(percent.stderr, `There is no agent '${name}'. The agents are: ana, agent-a.`, `${name} is not taken for a FOR variable`)
    }
    const asksHelp = await viaLauncher(dir, '/?', options).done
    assert.equal(asksHelp.code, 1)
    assert.match(asksHelp.stderr, /^There is no command '\/\?'\.\n\nUsage: orchestra-board <command>/, '/? reaches the CLI, not REM')
    // Launchers started in the same second each read their own arguments.
    const together = await Promise.all([0, 1, 2, 3, 4, 5].map((index) => viaLauncher(dir, `session mine-${index} --print-only`, options).done))
    assert.deepEqual(together.map((each) => each.stderr), [0, 1, 2, 3, 4, 5].map((index) => `There is no agent 'mine-${index}'. The agents are: ana, agent-a.`))
    // Orca under a profile folder with a letter outside the old code page.
    const app = orcaApp()
    symlinkSync(dirname(app), link, 'junction')
    await ensureLauncher(dir, CLI_SCRIPT, join(link, basename(app)))
    const accented = await viaLauncher(dir, 'help', options).done
    assert.deepEqual([accented.code, accented.stdout.split('\n')[0]], [0, 'Usage: orchestra-board <command>'], 'a non-ASCII path to Orca')
    assert.ok(!unlinkLink(link), `the link ${link} is removed`)
    assert.ok(existsSync(app), `the folder the link pointed at still holds ${basename(app)}`)
    assert.deepEqual(readdirSync(temp), [], 'each launcher removes its arguments folder, so the temp folder is empty')
    assert.deepEqual(readdirSync(cwd), [], 'no file appears in the folder the command ran in')
  }, () => {
    // Remove the link to the installation explicitly even if an earlier assertion failed.
    if (unlinkLink(link)) throw new Error(`The link ${link} could not be removed, so ${dir} stays.`)
    removeTempFolder(dir)
  })
})

/**
 * The name the Windows launcher gives its arguments folder, %RANDOM% still in it, read from the launcher's own text.
 * The cleanup test builds its folders from it, so a change to the folder name in windowsLauncher (src/node-launcher.ts)
 * fails that test until the rule in removeOldArgsFolders (scripts/orchestra-board.mjs) matches it.
 */
function launcherArgsFolder(launcher: string): string {
  const found = /^set "ORCHESTRA_ARGS_DIR=%TEMP%\\([^"\r\n]+)"$/m.exec(launcher)
  assert.ok(found, 'The Windows launcher text names no arguments folder (ORCHESTRA_ARGS_DIR), so the cleanup test cannot build the names the command line removes by.')
  return found[1]
}

test('the Windows launcher clears old empty arguments folders from its temp folder', async () => {
  if (process.platform !== 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-launcher-cleanup-'))
  try {
    await ensureGuide(dir, { ...jevTeam, agents: [] })
    await ensureLauncher(dir, CLI_SCRIPT, orcaApp())
    const temp = join(dir, 'temp')
    mkdirSync(temp)
    const env: NodeJS.ProcessEnv = { ...nodeEnv(), TEMP: temp, TMP: temp }
    delete env[ARGS_FILE_ENV]
    const baseline = await viaLauncher(dir, 'help', { env }).done
    assert.equal(baseline.code, 0)
    assert.equal(baseline.stderr, '')
    assert.match(baseline.stdout, /^Usage: orchestra-board <command>/)
    assert.deepEqual(readdirSync(temp), [], 'the launcher removes its own arguments folder')

    const folderName = launcherArgsFolder(launcherText(orcaApp(), CLI_SCRIPT, 'windows'))
    const argsFolder = (number: number) => folderName.replace(/%RANDOM%/g, String(number))
    const oldEmpty = argsFolder(100)
    const recent = argsFolder(200)
    const occupied = argsFolder(300)
    const unrelated = 'unrelated'
    const keptFolders = [recent, occupied, `${argsFolder(400)}x`, unrelated]
    const contents = join(temp, occupied, 'keep.txt')
    const file = argsFolder(500)
    const link = argsFolder(600)
    const now = Date.now()
    const old = new Date(now - 7_200_000)
    const fresh = new Date(now - 60_000)
    for (const name of [oldEmpty, ...keptFolders]) mkdirSync(join(temp, name))
    writeFileSync(contents, 'keep')
    writeFileSync(join(temp, file), 'keep this too')
    symlinkSync(join(temp, unrelated), join(temp, link), 'junction')
    const kept = [...keptFolders, file, link]
    for (const name of [oldEmpty, ...kept]) lutimesSync(join(temp, name), old, old)
    utimesSync(join(temp, recent), fresh, fresh)

    assert.deepEqual(await runProcess(process.execPath, [join(dir, CLI_SCRIPT), 'help'], { env }).done, baseline)
    assert.deepEqual(readdirSync(temp).sort(), [oldEmpty, ...kept].sort(), 'direct Node runs leave the temp folder alone')

    assert.deepEqual(await viaLauncher(dir, 'help', { env }).done, baseline, 'cleanup leaves command output and exit code alone')
    assert.deepEqual(readdirSync(temp).sort(), kept.sort(), 'only the old empty arguments folder is removed')
    assert.equal(readFileSync(contents, 'utf8'), 'keep')
    assert.equal(readFileSync(join(temp, file), 'utf8'), 'keep this too')
  } finally {
    removeTempFolder(dir)
  }
})

/**
 * Runs a request command and answers its request with `outcome` as the worker does: null claims it and never
 * answers, 'unclaimed' leaves it where it is (no board running).
 */
async function answer(dir: string, started: { child: ChildProcess; done: Promise<Ran> }, outcome: { ok: boolean; message: string } | null | 'unclaimed'): Promise<Ran & { request: unknown }> {
  const requests = join(dir, REQUESTS_DIR)
  let request: unknown = null
  const end = Date.now() + 60_000
  while (!request && outcome !== 'unclaimed' && Date.now() < end) {
    const name = existsSync(requests) ? readdirSync(requests).find((entry) => entry.endsWith('.json')) : undefined
    if (name) {
      request = JSON.parse(readFileSync(join(requests, name), 'utf8'))
      rmSync(join(requests, name))
      if (outcome) {
        const done = join(requests, 'done')
        mkdirSync(done, { recursive: true })
        const temp = join(done, `${name}.tmp`)
        writeFileSync(temp, JSON.stringify(outcome))
        renameSync(temp, join(done, name))
      }
    } else if (started.child.exitCode !== null) break
    else await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return { ...(await started.done), request }
}

const runRequest = (dir: string, args: string[], outcome: { ok: boolean; message: string } | null | 'unclaimed', input?: string) => answer(dir, cli(dir, args, { input }), outcome)

test('assign, start, review and steer write one JSON request, print the outcome, remove it, and exit 0, 1 or 2', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-request-'))
  return runWithCleanup(async () => {
    await ensureGuide(dir, { board: { picker: 'me', lead: null, branch: 'new', commands: false, reviews: 'auto', consults: 'board', reviewRounds: 0, maxWorkers: 3, leadTriage: false, checks: [], checkMinutes: 20, resolver: null }, agents: [ana] })
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ agents: [ana] }))
    const title = 'Fix "quotes" and \'apostrophes\' in $HOME'
    const done = await runRequest(dir, ['start', title], { ok: true, message: 'Ana started on it (Orca task task_1).' })
    assert.deepEqual(done.request, { action: 'start', task: title, agent: null })
    assert.deepEqual([done.code, done.stdout], [0, 'Ana started on it (Orca task task_1).'])
    assert.deepEqual(readdirSync(join(dir, REQUESTS_DIR, 'done')), [], 'the outcome is removed once read')
    const assigned = await runRequest(dir, ['assign', 'Ship it', 'ana'], { ok: true, message: '"Ship it" is assigned to Ana.' })
    assert.deepEqual([assigned.code, assigned.request], [0, { action: 'assign', task: 'Ship it', agent: 'ana' }])
    const refused = await runRequest(dir, ['review', 'tasks/ana-x.md', 'Ana'], { ok: false, message: 'The implementer cannot review their own work.' })
    assert.deepEqual(refused.request, { action: 'review', task: 'tasks/ana-x.md', agent: 'Ana' })
    assert.deepEqual([refused.code, refused.stdout], [1, 'The implementer cannot review their own work.'])
    const steered = await runRequest(dir, ['steer', 'Ship it', 'Log the version too', 'agent-c'], { ok: true, message: '"Ship it": Ana got the update.' })
    assert.deepEqual(steered.request, { action: 'steer', task: 'Ship it', agent: 'agent-c', update: 'Log the version too' }, 'the update, signed by the agent given')
    assert.deepEqual([steered.code, steered.stdout], [0, '"Ship it": Ana got the update.'])
    const unsigned = await runRequest(dir, ['steer', 'Ship it', 'Log the version too'], { ok: false, message: '"Ship it" is under review: its worker has reported. Send it back with a note instead.' })
    assert.deepEqual(unsigned.request, { action: 'steer', task: 'Ship it', agent: null, update: 'Log the version too' }, "no agent: the person's line")
    assert.deepEqual([unsigned.code, unsigned.stdout], [1, '"Ship it" is under review: its worker has reported. Send it back with a note instead.'])
    const noUpdate = await runRequest(dir, ['steer', 'Ship it'], null)
    assert.deepEqual([noUpdate.code, noUpdate.stderr, noUpdate.request], [1, 'steer needs the update: orchestra-board steer <task> "<update>".', null], 'no request without its update')
    const removed = await runRequest(dir, ['remove', 'tasks/ana-x.md'], { ok: true, message: 'Removed "X".' })
    assert.deepEqual(removed.request, { action: 'remove', task: 'tasks/ana-x.md', agent: null }, 'remove needs no agent')
    assert.deepEqual([removed.code, removed.stdout], [0, 'Removed "X".'])
    const removeExtra = await runRequest(dir, ['remove', 'x', 'Ana', 'more'], null)
    assert.deepEqual([removeExtra.code, removeExtra.stderr, removeExtra.request], [1, 'remove takes a task and the agent who signs it, nothing after them: orchestra-board remove <task> [agent] [--replaced-by <task>].', null], 'two words after the task are refused')
    const moved = 'Removed "X". "Y" waits for "New X" now. Deleted tasks/ana-x.md.'
    const replaced = await runRequest(dir, ['remove', 'tasks/ana-x.md', '--replaced-by', 'New X'], { ok: true, message: moved })
    assert.deepEqual(replaced.request, { action: 'remove', task: 'tasks/ana-x.md', agent: null, replacedBy: 'New X' }, 'remove names its replacement')
    assert.deepEqual([replaced.code, replaced.stdout], [0, moved], 'it prints what moved')
    const signed = await runRequest(dir, ['remove', 'tasks/ana-x.md', 'agent-c'], { ok: true, message: 'Removed "X".' })
    assert.deepEqual(signed.request, { action: 'remove', task: 'tasks/ana-x.md', agent: 'agent-c' }, 'an agent of the team names itself last, and signs the removal')
    const signedMoved = await runRequest(dir, ['remove', 'tasks/ana-x.md', 'agent-c', '--replaced-by', 'New X'], { ok: true, message: moved })
    assert.deepEqual(signedMoved.request, { action: 'remove', task: 'tasks/ana-x.md', agent: 'agent-c', replacedBy: 'New X' }, 'the agent goes before the replacement')
    const movedSigned = await runRequest(dir, ['remove', 'tasks/ana-x.md', '--replaced-by', 'New X', 'agent-c'], { ok: true, message: moved })
    assert.deepEqual(movedSigned.request, { action: 'remove', task: 'tasks/ana-x.md', agent: 'agent-c', replacedBy: 'New X' }, 'the agent goes after the replacement')
    const noReplacement = await runRequest(dir, ['remove', 'x', '--replaced-by', ' '], null)
    assert.deepEqual([noReplacement.code, noReplacement.stderr, noReplacement.request], [1, '--replaced-by needs a task: orchestra-board remove <task> [agent] --replaced-by <task>.', null])
    const notForAssign = await runRequest(dir, ['assign', 'x', 'Ana', '--replaced-by', 'y'], null)
    assert.deepEqual([notForAssign.code, notForAssign.stderr], [1, 'There is no option --replaced-by.'], 'only remove takes a replacement')
    const noAgent = await runRequest(dir, ['assign', 'x'], null)
    assert.deepEqual([noAgent.code, noAgent.stderr, noAgent.request], [1, 'assign needs an agent: orchestra-board assign <task> <agent>.', null], 'no request without its agent')
    const extra = await runRequest(dir, ['assign', 'x', 'Ana', 'more'], null)
    assert.deepEqual([extra.code, extra.stderr, extra.request], [1, 'assign takes a task and an agent, nothing after them: orchestra-board assign <task> <agent>.', null], 'a stray value is refused, not dropped')
    const working = await runRequest(dir, ['start', 'x', '--timeout', '1'], null)
    assert.deepEqual([working.code, working.stdout], [2, 'The board is still working on it: check with orchestra-board tasks.'], 'a claimed request is left to the board')
    const off = await runRequest(dir, ['start', 'x', '--timeout', '1'], 'unclaimed')
    assert.deepEqual([off.code, off.stdout], [2, 'The board is not running in Orca: the request was withdrawn, nothing changed.'])
    assert.deepEqual(readdirSync(join(dir, REQUESTS_DIR)).filter((entry) => entry.endsWith('.json')), [], 'a withdrawn request never runs when the board next starts')
    const tab = await runRequest(dir, ['session', 'Ana', 'plan billing', '--new-tab'], { ok: true, message: 'Ana started in a new claude terminal in repo.' })
    assert.deepEqual([tab.code, tab.stdout, tab.request], [0, 'Ana started in a new claude terminal in repo.', { action: 'session', agent: 'ana', topic: 'plan billing' }], '--new-tab asks the board for Start session')
  }, () => removeTempFolder(dir))
})

test('a steer update and a topic with shell characters and a line break reach the board unchanged, through --text-file, stdin and the Windows launcher', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-text-'))
  return runWithCleanup(async () => {
    await ensureGuide(dir, jevTeam)
    await ensureLauncher(dir, CLI_SCRIPT, orcaApp())
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ agents: jevTeam.agents }))
    const text = `${SPECIAL}\nsecond line`
    const file = join(dir, 'update.txt')
    writeFileSync(file, text)
    const cwd = join(dir, 'cwd')
    mkdirSync(cwd)
    const ok = { ok: true, message: 'Done.' }
    const steer = { action: 'steer', task: 'Ship it', agent: 'agent-c', update: text }
    assert.deepEqual((await answer(dir, cli(dir, ['steer', 'Ship it', '--text-file', file, 'agent-c'], { cwd }), ok)).request, steer, 'through --text-file')
    assert.deepEqual((await answer(dir, cli(dir, ['steer', 'Ship it', '--text-file', '-', 'agent-c'], { cwd, input: text }), ok)).request, steer, 'through stdin')
    const topic = { action: 'session', agent: 'ana', topic: text }
    assert.deepEqual((await answer(dir, cli(dir, ['session', 'ana', '--new-tab', '--text-file', file], { cwd }), ok)).request, topic, 'a topic through --text-file')
    assert.deepEqual((await answer(dir, cli(dir, ['session', 'ana', '--new-tab', '--text-file', '-'], { cwd, input: text }), ok)).request, topic, 'a topic through stdin')
    if (process.platform === 'win32') {
      const temp = join(dir, 'temp')
      mkdirSync(temp)
      const options = { cwd, env: { ...process.env, TEMP: temp, TMP: temp } }
      const viaFile = await answer(dir, viaLauncher(dir, `steer "Ship it" --text-file "${file}" agent-c`, options), ok)
      assert.deepEqual([viaFile.code, viaFile.stdout, viaFile.request], [0, 'Done.', steer], 'through the launcher and --text-file')
      assert.deepEqual((await answer(dir, viaLauncher(dir, 'steer "Ship it" --text-file - agent-c', { ...options, input: text }), ok)).request, steer, 'through the launcher and stdin')
      assert.deepEqual((await answer(dir, viaLauncher(dir, `session ana --new-tab --text-file "${file}"`, options), ok)).request, topic, 'a topic through the launcher')
      const quoted = await answer(dir, viaLauncher(dir, `steer "a > b" "${SPECIAL.replace(/"/g, '')}" agent^>c`, options), ok)
      assert.deepEqual(quoted.request, { action: 'steer', task: 'a > b', agent: 'agent>c', update: SPECIAL.replace(/"/g, '') }, 'arguments the shell handed over reach the board as they are')
    }
    assert.deepEqual(readdirSync(cwd), [], 'no file appears in the folder the command ran in')
  }, () => removeTempFolder(dir))
})

test('the guides say that a start by the board waits for a free worker slot, and that a queued card is not work for the agent now', () => {
  const slotRule = /The start waits for a free worker slot \(Settings → Decisions → Max concurrent workers\): while every slot is taken the card waits in Backlog, assigned and "Queued for a worker slot", and starts by itself as slots free up\. A person's Start never waits\./
  const byJev = guideText('team', { ...jevTeam, template: null })
  assert.match(byJev, new RegExp(`When Jev is sure, the board starts that agent at once; otherwise the card waits in Backlog until a person picks\\. ${slotRule.source}`))
  assert.match(byJev, /- \*\*Depends on:\*\* the card waits in Backlog and the board starts it once every task named there is Done and a worker slot is free; while every slot is taken it waits, "Queued for a worker slot", and starts by itself as slots free up\./)
  const byLead = guideText('team', { board: { ...jevTeam.board, picker: 'lead', lead: 'ana' }, agents: [ana, agentA], template: null })
  assert.match(byLead, new RegExp(`as the lead \\(Ana\\) picked, and starts it at once\\. ${slotRule.source} Without a valid`))
  assert.match(byLead, /- \*\*Depends on:\*\* [^\n]*once every task named there is Done and a worker slot is free/)
  const byPerson = guideText('team', { board: { ...jevTeam.board, picker: 'me' }, agents: [ana], template: null })
  assert.match(byPerson, /a person picks who does it, on the board\. An \*\*Assignee:\*\* line is shown to them as a suggestion\./)
  assert.ok(!slotRule.test(byPerson), "a person's pick is unchanged")

  const agentSection = commandsText('team').split('## agent <name> [topic]\n')[1].split('\n## ')[0]
  assert.match(agentSection, /A card labeled "Queued for a worker slot" \(with its place in line\) does not need the agent now either: the board starts it by itself, in a worker session of its own, once a worker slot frees up; list it, do not work on it here\./)
  assert.match(agentSection, /A card labeled "Queued: waits for a clean checkout" does not need the agent now either\. Tell the person that uncommitted work in the team's checkout is holding it\. The person can commit that work or choose to run the task in the current checkout\./)
  assert.match(agentSection, /They can choose "The current checkout" in Settings → Board → \*\*Where tasks run\*\* for every task whose spec has no `\*\*Branch:\*\*` line, or use a `\*\*Branch:\*\* current` line in the card's spec for that task alone\./)
  assert.match(agentSection, /Once the checkout is clean or the task is set to run in the current checkout, the board starts it by itself in a worker session of its own after a refresh when a worker slot is free\. Leave the checkout, the setting and the spec as they are\. As with the cards above, list it, do not work on it here\. When it prints "No open cards\."/)
  assert.ok(!agentSection.includes('that worker session'))

  const picks = sessionBrief({ agent: ana, teamFolder: 'team', hasTeamPrompt: false, picksAgents: true })
  assert.match(picks, /the board starts the worker once a worker slot is free \(Settings → Decisions → Max concurrent workers\), and a queued card starts by itself as slots free up\./)
  assert.ok(!/starts the worker at once/.test(picks), `no "starts the worker at once" in: ${picks}`)
})

function boardCard(name: string, persona: string, fields: Partial<BoardItem> = {}): BoardItem {
  return {
    key: `spec:${name}`, column: 'Backlog', state: 'not-started', label: 'Not started', priority: 'P2', persona, name,
    title: name, specFile: null, specModified: null, taskId: null, olderTaskIds: [], runId: null, runObjective: null,
    status: null, deps: [], createdAt: null, completedAt: null, time: '2026-11-01T00:00:00Z', report: null, review: null,
    proposedAssignee: null, proposedReviewer: null, dependsOn: [], waitingFor: [], branch: null, reviews: null,
    reviewRound: null, reviewer: null, ...fields
  }
}

test('board aligns card names after the longest visible assignee across all four columns', () => {
  const done = Array.from({ length: 5 }, (_, index) => boardCard(`finished-${index}`, 'ab', { column: 'Done', label: 'Approved', time: `2026-11-0${index + 2}T00:00:00Z` }))
  const items = [
    boardCard('plan', 'ab'),
    boardCard('build', 'agent-a', { column: 'In Progress', label: 'Working' }),
    boardCard('check', 'agent-long-name', { column: 'Under Review', label: 'Review not started' }),
    ...done,
    boardCard('hidden', 'agent-even-longer-name', { column: 'Done', label: 'Approved' })
  ]
  assert.deepEqual(boardText(items).trimEnd().split('\n'), [
    'Backlog (1)',
    `  P2  ${'Ab'.padEnd(15)} ${'plan'.padEnd(44)} Not started`,
    '',
    'In Progress (1)',
    `  P2  ${'Agent-A'.padEnd(15)} ${'build'.padEnd(44)} Working`,
    '',
    'Under Review (1)',
    `  P2  Agent-Long-Name ${'check'.padEnd(44)} Review not started`,
    '',
    'Done (6)  5 newest',
    ...[4, 3, 2, 1, 0].map((index) => `  P2  ${'Ab'.padEnd(15)} ${`finished-${index}`.padEnd(44)} Approved`)
  ])
})

test('board preserves the original spacing for assignees of at most six characters', () => {
  const unassigned = boardCard('unassigned', '-', { priority: 'P3' })
  const items = [boardCard('assigned', 'agentx'), unassigned]
  assert.deepEqual(boardText(items).split('\n').slice(1, 3), [
    `  P2  Agentx ${'assigned'.padEnd(44)} Not started`,
    `  P3  -      ${'unassigned'.padEnd(44)} Not started`
  ])
  assert.deepEqual(boardText([boardCard('plan', 'ab'), unassigned]).split('\n').slice(1, 3), [
    `  P2  ${'Ab'.padEnd(7)}${'plan'.padEnd(44)} Not started`,
    `  P3  -      ${'unassigned'.padEnd(44)} Not started`
  ])
})

test("board and tasks show a card queued for a worker slot with the board's label and its place; every other line is unchanged", () => {
  const card = (fields: Partial<BoardItem>): BoardItem => ({ key: `spec:${String(fields.title)}`, column: 'Backlog', label: 'Not started', persona: 'agent-a', priority: 'P2', time: '2026-11-01T00:00:00Z', name: String(fields.title), specFile: `tasks/${String(fields.title)}.md`, reviews: null, consults: null, triages: null, reviewer: null, taskId: null, ...fields }) as BoardItem
  const slot = { place: 2, busy: 3, max: 3, as: null, waiting: 0, ahead: false }
  const items = [
    card({ title: 'queued', label: 'Queued for a worker slot', slot }),
    card({ title: 'by-hand' }),
    card({ title: 'checkout', label: 'Queued: waits for a clean checkout', slot: { ...slot, place: 0, byYou: { agent: 'agent-a' }, checkout: true } })
  ]
  const agents = [{ id: 'agent-a' }]
  assert.deepEqual(tasksText(items, agents).split('\n').slice(0, 3), [
    'Backlog | agent-a | Queued for a worker slot · 2nd in line | queued | tasks/queued.md',
    'Backlog | agent-a | Not started | by-hand | tasks/by-hand.md',
    'Backlog | agent-a | Queued: waits for a clean checkout | checkout | tasks/checkout.md'
  ])
  assert.deepEqual(boardText(items).split('\n').slice(1, 4), [
    `  P2  Agent-A ${'queued'.padEnd(44)} Queued for a worker slot · 2nd in line`,
    `  P2  Agent-A ${'by-hand'.padEnd(44)} Not started`,
    `  P2  Agent-A ${'checkout'.padEnd(44)} Queued: waits for a clean checkout`
  ])
})

test('state/board.md and state/tasks.md hold what board and tasks print, rewritten only when their text changes; the CLI prints them with the time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tasks-'))
  return runWithCleanup(async () => {
    const card = (fields: Partial<BoardItem>): BoardItem => ({ key: `spec:${String(fields.title)}`, column: 'Done', label: 'Approved', persona: '-', priority: 'P2', time: '2026-11-01T00:00:00Z', name: String(fields.title), specFile: null, reviews: null, consults: null, triages: null, reviewer: null, taskId: null, ...fields }) as BoardItem
    const done = Array.from({ length: 7 }, (_, index) => card({ title: `Old work ${index}`, persona: 'agent-a', time: `2026-11-0${index + 1}T00:00:00Z`, specFile: `tasks/agent-a-old-${index}.md`, taskId: `task_${index}` }))
    const items = [
      ...done,
      card({ column: 'Under Review', label: 'Review not started: Agent B', persona: 'agent-a', title: 'Add the login endpoint', name: 'add-the-login-endpoint', specFile: 'tasks/agent-a-add-the-login-endpoint.md', reviewer: { key: 'spec:r', persona: 'agent-b', round: 1, status: null }, taskId: 'task_9' }),
      card({ column: 'Backlog', label: 'Not started', persona: 'agent-b', priority: 'P1', title: 'Fix the footer', name: 'fix-the-footer', specFile: 'tasks/agent-b-fix-the-footer.md' }),
      card({ column: 'Backlog', label: 'Not started', persona: 'agent-b', priority: 'P3', title: 'A title much longer than the forty-four characters a name may take', name: 'a-title-much-longer-than-the-forty-four-characters-a-name-may-take', specFile: 'tasks/agent-b-long.md', time: '2026-10-01T00:00:00Z' }),
      card({ column: 'Backlog', label: 'Not started', persona: 'agent-b', title: 'Review: Add the login endpoint', name: 'review', specFile: 'tasks/agent-b-review.md', reviews: 'tasks/agent-a-add-the-login-endpoint.md' }),
      card({ column: 'In Progress', label: 'Working', persona: 'agent-a', title: 'Consult: how', name: 'consult', specFile: 'tasks/agent-a-consult.md', consults: 'tasks/agent-b-fix-the-footer.md' })
    ]
    const agents = [{ id: 'agent-a' }, { id: 'agent-b' }, { id: 'agent-c' }]
    const footer = 'Backlog | agent-b | Not started | Fix the footer | tasks/agent-b-fix-the-footer.md'
    const long = 'Backlog | agent-b | Not started | A title much longer than the forty-four characters a name may take | tasks/agent-b-long.md'
    const login = 'Under Review | agent-a | Review not started: Agent B | Add the login endpoint | tasks/agent-a-add-the-login-endpoint.md | reviewer agent-b'
    assert.equal(
      tasksText(items, agents),
      [footer, long, login, '', '## agent-a', '', login, '', '## agent-b', '', footer, long, login, '', '## agent-c', '', 'No open cards.', ''].join('\n'),
      'open cards by column and priority, no Done, review or consult item; then each agent\'s work and reviews'
    )
    assert.equal(
      boardText(items),
      [
        'Backlog (3)',
        `  P1  Agent-B ${'fix-the-footer'.padEnd(44)} Not started`,
        `  P2  Agent-B ${'review'.padEnd(44)} Not started`,
        `  P3  Agent-B ${'a-title-much-longer-than-the-forty-four-c...'} Not started`,
        '',
        'In Progress (1)',
        `  P2  Agent-A ${'consult'.padEnd(44)} Working`,
        '',
        'Under Review (1)',
        `  P2  Agent-A ${'add-the-login-endpoint'.padEnd(44)} Review not started: Agent B  task_9`,
        '',
        'Done (7)  5 newest',
        ...[6, 5, 4, 3, 2].map((index) => `  P2  Agent-A ${`Old work ${index}`.padEnd(44)} Approved  task_${index}`),
        '',
        ''
      ].join('\n'),
      "the columns as board.ps1 printed them; Done keeps its five newest"
    )
    assert.ok(boardText([]).startsWith('Backlog (0)\n  (empty)\n\nIn Progress (0)\n  (empty)\n'))

    await ensureGuide(dir, jevTeam)
    const missing = await cli(dir, ['tasks']).done
    assert.equal(missing.code, 1)
    assert.match(missing.stderr, /^The board has not written state\/tasks\.md yet: open it in Orca/)
    await writeBoardState(dir, items, agents)
    const boardFile = join(dir, STATE_DIR, BOARD_STATE_FILE)
    const tasksFile = join(dir, STATE_DIR, TASKS_STATE_FILE)
    assert.equal(readFileSync(boardFile, 'utf8'), boardText(items))
    assert.equal(readFileSync(tasksFile, 'utf8'), tasksText(items, agents))
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(boardFile, old, old)
    utimesSync(tasksFile, old, old)
    await writeBoardState(dir, items, agents)
    assert.equal(statSync(boardFile).mtimeMs, old.getTime(), 'the same board leaves board.md as it was')
    assert.equal(statSync(tasksFile).mtimeMs, old.getTime(), 'and tasks.md')
    await writeBoardState(dir, items.slice(1), agents)
    assert.notEqual(statSync(boardFile).mtimeMs, old.getTime(), 'a change rewrites board.md')
    assert.equal(statSync(tasksFile).mtimeMs, old.getTime(), 'but not tasks.md, whose text is the same')
    await writeBoardState(dir, items, agents)

    const stamp = /^As the board wrote it at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d; it rewrites this whenever the board changes while it runs in Orca\.\n\n/
    const all = await cli(dir, ['tasks']).done
    assert.equal(all.code, 0)
    assert.match(all.stdout, stamp)
    assert.equal(all.stdout.replace(stamp, ''), [footer, long, login].join('\n'))
    const forA = await cli(dir, ['tasks', '--agent', 'agent-a']).done
    assert.equal(forA.stdout.replace(stamp, ''), login, 'the card agent-a does')
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ agents: [{ id: 'agent-b', name: 'Agent B' }, { id: 'agent-c', name: 'Agent C' }] }))
    assert.equal((await cli(dir, ['tasks', '--agent', 'Agent B']).done).stdout.replace(stamp, ''), [footer, long, login].join('\n'), 'by name: its cards and the review it owes')
    assert.equal((await cli(dir, ['tasks', '--agent', 'agent-c']).done).stdout.replace(stamp, ''), 'No open cards.')
    assert.equal((await cli(dir, ['tasks', '--agent', 'nobody']).done).stdout.replace(stamp, ''), 'No open cards.')
    const columns = await cli(dir, ['board']).done
    assert.equal(columns.code, 0)
    assert.equal(columns.stdout.replace(stamp, ''), boardText(items).trimEnd())
  }, () => removeTempFolder(dir))
})

test('ready prints Start next…\'s list as the board wrote it; start --next [n] asks the board for it; the command lists name both', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-ready-'))
  return runWithCleanup(async () => {
    const slot = { place: 1, busy: 3, max: 3, as: null, waiting: 0, ahead: false }
    const list: ReadyList = {
      busy: 1,
      max: 3,
      free: 2,
      cards: [
        { key: 'a', title: 'Groundwork', place: 1, priority: 'P1', ownPriority: 'P3', as: { priority: 'P1', title: 'Ship the release' }, waiting: 2, agent: 'ana', suggested: false, manual: true, slot: null },
        { key: 'b', title: 'Write docs', place: 2, priority: 'P2', ownPriority: 'P2', as: null, waiting: 0, agent: 'agent-a', suggested: true, manual: false, slot: { ...slot, byYou: { agent: 'agent-a' } } },
        { key: 'c', title: 'Fix it', place: 3, priority: 'P2', ownPriority: 'P2', as: null, waiting: 1, agent: null, suggested: true, manual: false, slot: null }
      ],
      waiting: [{ key: 'd', title: 'Ship the release', priority: 'P1', agent: 'ana', waitsFor: ['Groundwork', 'Fix it'] }]
    }
    const agents = [ana, { ...ana, id: 'agent-a', name: 'Agent A' }]
    const expected = [
      '1 of 3 workers busy: 2 free',
      '',
      '1. P1 (P3, as P1 for Ship the release) | Groundwork | Ana | manual | 2 cards wait for it',
      '2. P2 | Write docs | Agent A (suggested) | queued by you, 1st in line',
      '3. P2 | Fix it | no worker: pick one first | 1 card waits for it',
      '',
      'Waiting:',
      '- P1 | Ship the release | Ana | waits for Groundwork; Fix it',
      ''
    ].join('\n')
    assert.equal(readyText(list, agents), expected)
    assert.equal(readyText({ busy: 3, max: 3, free: 0, cards: [], waiting: [] }, agents), '3 of 3 workers busy: 0 free\n\nNo card can start now.\n')

    await ensureGuide(dir, jevTeam)
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ agents: [ana] }))
    const missing = await cli(dir, ['ready']).done
    assert.deepEqual([missing.code, /^The board has not written state\/ready\.md yet/.test(missing.stderr)], [1, true])
    await writeReadyState(dir, list, agents)
    assert.equal(readFileSync(join(dir, STATE_DIR, READY_STATE_FILE), 'utf8'), expected)
    const printed = await cli(dir, ['ready']).done
    assert.equal(printed.code, 0)
    assert.equal(printed.stdout.replace(/^As the board wrote it at [^\n]+\n\n/, ''), expected.trimEnd())

    const next = await runRequest(dir, ['start', '--next'], { ok: true, message: 'Started "Groundwork" by Ana, "Write docs" by Agent A.' })
    assert.deepEqual([next.code, next.stdout, next.request], [0, 'Started "Groundwork" by Ana, "Write docs" by Agent A.', { action: 'next', count: null }], next.stderr)
    const four = await runRequest(dir, ['start', '--next', '4'], { ok: true, message: 'Started "A" by Ana. Queued "B" (1st in line).' })
    assert.deepEqual([four.code, four.request], [0, { action: 'next', count: 4 }], four.stderr)
    for (const bad of [['start', '--next', '0'], ['start', '--next', 'two'], ['start', '--next', '1', '2']]) {
      const refused = await runRequest(dir, bad, null)
      assert.deepEqual([refused.code, refused.request], [1, null], `${bad.join(' ')}\n${refused.stderr}`)
    }
    const usage = await cli(dir, ['help']).done
    assert.match(usage.stdout, /\n {2}ready {3,}the cards that can start now/)
    assert.match(usage.stdout, /\n {2}start --next \[n\] {3,}start the first n cards of ready/)
    const commands = readFileSync(join(dir, COMMANDS_FILE), 'utf8')
    for (const text of ['orchestra-board ready ', 'orchestra-board start --next [n] ', '## ready\n', '## start --next [n]\n', 'Start next…']) assert.ok(commands.includes(text), `ORCHESTRA.md names ${text}`)
    const guide = readFileSync(join(dir, GUIDE_FILE), 'utf8')
    for (const text of ['Start next…', '`orchestra-board start --next`', '`orchestra-board ready`']) assert.ok(guide.includes(text), `CREATING-TASKS.md names ${text}`)
  }, () => removeTempFolder(dir))
})

test('ORCHESTRA.md, the skill and the CLI name dev only for a board that runs from a runtime folder', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-repo-'))
  const runtime = `${repo}-runtime`
  return runWithCleanup(async () => {
    const team = join(repo, '.orca-team')
    mkdirSync(team)
    const skill = skillPath(repo)
    const withSkill = { ...jevTeam, board: { ...jevTeam.board, commands: true } }
    const mentionsDev = (text: string) => /orchestra-board dev\b|^## dev$| dev\b/m.test(text)

    await ensureGuide(team, withSkill, runtime)
    const manual = readFileSync(join(team, COMMANDS_FILE), 'utf8')
    const taskLine = '\n    orchestra-board task <title>                 write a task for the board'
    assert.ok(manual.includes(`    orchestra-board dev                          move the board's runtime folder to each merge, in the background${taskLine}`), 'the help line, the next one as before')
    const section = manual.split('\n## dev\n\n')[1]?.split('\n## ')[0] ?? ''
    assert.ok(section.includes(`the runtime folder ${runtime}`), section)
    assert.ok(section.includes(`${cliCommand(team)} dev`))
    assert.match(section, /Run the command in the background, as `watch` is run/)
    assert.match(section, /Report each line to the person as it comes/)
    assert.match(section, /are the person's: ask before running one/)
    assert.match(readFileSync(skill, 'utf8'), /\(setup, help, agents, agent <name>, board, tasks, ready, watch, questions, answer, dev, task, /)
    assert.ok(readFileSync(join(team, CLI_SCRIPT), 'utf8').includes(`"runtime":${JSON.stringify(runtime)}`), 'the CLI knows the runtime')

    // An installed board, or one dev-loaded from the checkout: no dev anywhere.
    await ensureGuide(team, withSkill)
    assert.ok(!mentionsDev(readFileSync(join(team, COMMANDS_FILE), 'utf8')), 'ORCHESTRA.md')
    assert.ok(readFileSync(join(team, COMMANDS_FILE), 'utf8').includes(`[agent]: the agent of the team whose session relays the person's answer${taskLine}`), 'the help list continues from answer to task')
    assert.ok(!mentionsDev(readFileSync(skill, 'utf8')), 'the skill')
    assert.ok(!readFileSync(join(team, CLI_SCRIPT), 'utf8').includes('"runtime"'), 'the CLI')
  }, () => removeTempFolder(repo))
})

test('runtimeFolder is the folder the board runs from when it is a detached worktree of the repository other than the checkout', async () => {
  const block = (folder: string, last: string) => `worktree ${folder.replace(/\\/g, '/')}\nHEAD 0123\n${last}\n`
  const repo = join(tmpdir(), 'board')
  const runtime = join(tmpdir(), 'board-runtime')
  const task = join(tmpdir(), 'board-task')
  const git = async () => [block(repo, 'branch refs/heads/main'), block(runtime, 'detached'), block(task, 'branch refs/heads/orchestra/task')].join('\n')
  assert.equal(await runtimeFolder(repo, runtime, git), runtime)
  assert.equal(await runtimeFolder(repo, task, git), null, "a task's worktree, on its own branch")
  assert.equal(await runtimeFolder(repo, `${runtime}/`, git), runtime, 'a trailing slash')
  assert.equal(await runtimeFolder(repo, repo, git), null, 'the checkout itself')
  assert.equal(await runtimeFolder(repo, join(tmpdir(), 'orca', 'plugins', 'orchestra-board'), git), null, 'an installed copy')
  assert.equal(await runtimeFolder(repo, runtime, async () => Promise.reject(new Error('not a git repository'))), null, 'git cannot read it')
})

test('ORCHESTRA.md uses the agent the person typed before falling back to the session agent', () => {
  const manual = commandsText('team')
  for (const heading of ['steer <task> "<update>" [agent]', 'answer <task> <n> "<answer>" [agent]', 'remove <task> [agent]']) {
    const section = manual.split('\n## ' + heading + '\n')[1]?.split('\n## ')[0]
    assert.ok(section, heading)
    assert.match(section, /If the person typed an agent, put it last as they typed it, whatever this session is\./, heading)
    assert.match(section, /If the person named no agent, put this session's own ID last when it is an agent of the team \(`agent <name>`\), and leave out "<agent>" otherwise\./, heading)
  }
  const removeSection = manual.split('\n## remove <task> [agent]\n')[1]?.split('\n### Replacing a task\n')[0]
  assert.ok(removeSection, 'remove <task> [agent]')
  assert.match(removeSection, /A removal with a replacement is this form, with "<agent>" last as for the command above:\n\n {4}\S+ remove "<task>" --replaced-by "<new task>" "<agent>"\n/, 'remove <task> [agent]')
})

for (const runtime of [null, 'runtime']) {
  test('the skill description lists the help commands ' + (runtime ? 'with' : 'without') + ' a runtime folder', () => {
    const help = commandsText('team', runtime).split('\n## help\n')[1].split('\n## ')[0]
    const helpCommands = new Set(Array.from(help.matchAll(/^ {4}orchestra-board (\S+)/gm), ([, command]) => command))
    const description = skillText('team', runtime).match(/^description: (.+)$/m)?.[1]
    assert.ok(description)
    const commandList = description.match(/with a command \(([^)]+)\)/)?.[1]
    assert.ok(commandList)
    const skillCommands = commandList.split(', ').map((entry) => entry.split(' ')[0])
    assert.deepEqual(skillCommands.sort(), [...helpCommands].sort())
    assert.equal(skillCommands.includes('dev'), runtime !== null)
    assert.match(commandList, /\breview, steer, remove\b/)
  })
}

test("ORCHESTRA.md and the skill tell a session to show the lead's questions and ask the person, never answer itself, relay the answer with answer, and run questions when a watch starts", () => {
  const manual = commandsText('team')
  const watch = manual.split('## watch [<task> ...]\n')[1].split('\n## ')[0]
  assert.match(watch, /When you start a watch, also run `.+ questions` once/)
  assert.match(watch, /On a question line, show the person the question and the lead's recommendation, and ask for their answer\. Never answer a question yourself/)
  assert.match(watch, /`needs-you · <lead> asks \(1 of 2\): <question>`, then `<lead> recommends: <answer>`/)
  assert.match(watch, /--needs-you/)
  const answer = manual.split('## answer <task> <n> "<answer>" [agent]\n')[1].split('\n## ')[0]
  assert.match(answer, /^\nAsk the person, never answer yourself\. Write the person's answer, in their words, to a text file/)
  assert.match(answer, /answer "<task>" <n> --text-file "<file>" "<agent>"/)
  assert.match(answer, /with no lead the board keeps the answer open[^.]*`--done` or `--dismiss`/)
  assert.match(answer, /`--done` on a question that is neither an action for the person nor an answer kept with no lead/)
  assert.match(manual, /\n## questions \[<task>\]\n/)
  const questions = manual.split('## questions [<task>]\n')[1].split('\n## ')[0]
  assert.match(questions, /A question stays open until the person answers or dismisses it, also after its card is merged\./)
  assert.match(questions, /An answer kept with no lead stays open until the person closes it with `--done` or `--dismiss`\. Do not ask the person to answer that question again\./)
  assert.match(manual, /orchestra-board questions \[<task>\] {11}open questions, actions, answers kept with no lead, and answer runs that are paused or need you/)
  const source = readFileSync(new URL('./inbox.ts', import.meta.url), 'utf8')
  assert.ok(!source.includes('paused or blocked'))
  assert.match(manual, /"action": "answer", "task": "<title or spec file>", "question": <n>, "answer": "<text>"/)
  const skill = skillText('team')
  assert.match(skill, /watch, questions, answer, task/)
  assert.match(skill, /when you start a watch, also run `questions`\. On a question line, show the person the question and the lead's recommendation and ask; never answer it yourself\. Send the person's own words with `answer`, through `--text-file`/)
})
