import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { archiveInboxFile, ASKING_RULES, CHAT_SESSION_RULE, COMMANDS_FILE, DEFAULT_BRIEF, ensureGuide, GUIDE_FILE, guideText, INBOX_DIR, inboxBrief, parseInboxTask, readInbox, REQUEST_SCRIPT, REQUESTS_DIR, sessionBrief, sessionPrompt, SKILL_MARKER, skillPath, START_RULE, TASKS_SCRIPT } from './inbox'
import type { Agent } from './protocol'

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

const bagas: Agent = { ...ana, id: 'bagas', name: 'Bagas', role: 'Senior Software Engineer' }
const jevTeam = { board: { picker: 'jev' as const, lead: null, branch: 'new' as const, commands: false, reviews: 'auto' as const, consults: 'board' as const, reviewRounds: 0, leadTriage: false, checks: [], resolver: null }, agents: [ana, bagas] }

test('the guide names the inbox folder and is rewritten only when it changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-inbox-'))
  try {
    assert.match(guideText(dir, { ...jevTeam, template: null }), new RegExp(join(dir, INBOX_DIR).replace(/\\/g, '\\\\')))
    assert.match(guideText(dir, { ...jevTeam, template: null }), /Name files by their path from the repository root, such as src\/worker\.ts, never by the absolute path of a checkout/)
    assert.ok(guideText(dir, { ...jevTeam, template: null }).includes(`- ${START_RULE}`), 'every task-writing session reads that it never starts teammates itself')
    await ensureGuide(dir, jevTeam)
    assert.ok(existsSync(join(dir, INBOX_DIR)))
    assert.equal(readFileSync(join(dir, GUIDE_FILE), 'utf8'), guideText(dir, { ...jevTeam, template: null }))
    writeFileSync(join(dir, GUIDE_FILE), 'old')
    await ensureGuide(dir, jevTeam)
    assert.equal(readFileSync(join(dir, GUIDE_FILE), 'utf8'), guideText(dir, { ...jevTeam, template: null }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the guide uses the team's brief template, and says who picks the worker", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-inbox-'))
  try {
    mkdirSync(join(dir, 'templates'))
    writeFileSync(join(dir, 'templates', 'task-brief.md'), '# Task: <judul singkat>\n\n**Priority:** <P1|P2|P3>\n\n## Goal\n<Satu kalimat>\n')
    await ensureGuide(dir, jevTeam)
    const guide = readFileSync(join(dir, GUIDE_FILE), 'utf8')
    assert.ok(guide.includes("Fill in the team's brief template (templates/task-brief.md)"))
    assert.ok(guide.includes('    ## Goal\n    <Satu kalimat>'))
    assert.match(guide, /Jev, the board's judge, picks/)
    assert.ok(!guide.includes('## The team'), 'only a lead picker needs the roster')
    const byLead = guideText(dir, { board: { picker: 'lead', lead: 'ana', branch: 'current', commands: false, reviews: 'auto', consults: 'board', reviewRounds: 0, leadTriage: false, checks: [], resolver: null }, agents: [ana, bagas], template: null })
    assert.match(byLead, /as the lead \(Ana\) picked/)
    assert.ok(byLead.includes('| bagas | Bagas | Senior Software Engineer |'))
    assert.match(byLead, /\*\*Assignee:\*\* <agent id>   \(required: who does it\)/)
    assert.match(byLead, /leave it out and the task runs in the current checkout/)
    assert.match(guideText(dir, { board: { picker: 'me', lead: null, branch: 'new', commands: false, reviews: 'auto', consults: 'board', reviewRounds: 0, leadTriage: false, checks: [], resolver: null }, agents: [ana], template: null }), /a person picks who does it/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the guide and the task command ask in rounds, look facts up, and give a brief that records the decisions', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-repo-'))
  try {
    const team = join(repo, '.orca-team')
    mkdirSync(team)
    await ensureGuide(team, jevTeam)
    const guide = readFileSync(join(team, GUIDE_FILE), 'utf8')
    const manual = readFileSync(join(team, COMMANDS_FILE), 'utf8')
    for (const text of [guide, manual]) {
      assert.match(text, /in rounds\. Each round holds only the questions whose prerequisites are settled, numbered, each with your recommended answer/)
      assert.match(text, /Look up whatever the repository or the board can answer .* yourself; never ask the person that/)
      assert.match(text, /until nothing in the brief is assumed/)
      for (const name of ['Ana', 'Bagas', 'ana', 'bagas']) assert.ok(!new RegExp(`\\b${name}\\b`).test(text), `no team's agent is named: ${name}`)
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
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('the inbox waits for files to settle, skips folders and other files, and archives what it read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-inbox-'))
  try {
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
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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
  assert.match(CHAT_SESSION_RULE, /never run `orca orchestration worker-start`, `ask`, `reply` or `check` for board tasks/)
  assert.match(CHAT_SESSION_RULE, /A worker on a dispatched task is not a chat session: it asks questions and consults with `orca orchestration ask`/)
  assert.ok(prompt.includes(`are in ${join('C:', 'repo', '.orca-team', COMMANDS_FILE)}. Keep track of your own work: open by listing your open cards`), 'and opens with its own cards')
  assert.match(START_RULE, /never run `orca orchestration worker-start`.*never pass --model or --effort/)
  const noTopic = sessionPrompt({ agent: ana, teamFolder: 'x', hasTeamPrompt: false, topic: '', picksAgents: false })
  assert.match(noTopic, /The board picks the worker of each task/)
  assert.ok(!noTopic.includes('teams'))
  assert.match(noTopic, /asking what we are working on\.$/)
})

test('sessions/<id>.md and session.ps1 start the same session in any terminal; -PrintOnly shows the command', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-session-'))
  try {
    const lead: Agent = { ...ana, id: 'lena', name: 'Lena', role: 'Lead', agent: null, team: null }
    const team = { board: { picker: 'lead' as const, lead: 'ana', branch: 'new' as const, commands: false, reviews: 'auto' as const, consults: 'board' as const, reviewRounds: 0, leadTriage: false, checks: [], resolver: null }, agents: [{ ...ana, model: 'claude-opus-5-5', effort: 'high' }, bagas, lead] }
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ version: 1, roles: [], teams: [], agents: team.agents, board: team.board }))
    mkdirSync(join(dir, 'sessions'))
    writeFileSync(join(dir, 'sessions', 'gone.md'), 'old agent')
    await ensureGuide(dir, team)
    assert.deepEqual(readdirSync(join(dir, 'sessions')).sort(), ['ana.md', 'bagas.md', 'lena.md'], 'a brief per agent, none for agents that left')
    const brief = readFileSync(join(dir, 'sessions', 'ana.md'), 'utf8')
    assert.equal(brief, `${sessionBrief({ agent: team.agents[0], teamFolder: dir, hasTeamPrompt: false, picksAgents: true })}\n`)
    assert.match(brief, /You pick the worker and the reviewer/)
    const script = readFileSync(join(dir, 'session.ps1'), 'utf8')
    assert.ok(script.includes('param('))
    assert.ok(script.includes("gemini takes no effort flag, so it starts on the agent's model without its effort."), 'the help says which CLI starts without the effort')
    const runBoth = (...args: string[]) =>
      new Promise<{ stdout: string; stderr: string }>((resolve, reject) =>
        execFile('pwsh', ['-NoProfile', '-NonInteractive', '-File', join(dir, 'session.ps1'), ...args], { windowsHide: true }, (error, stdout, stderr) =>
          error ? reject(new Error(String(stderr || error.message))) : resolve({ stdout: String(stdout).trim(), stderr: String(stderr).trim() })
        )
      )
    const run = async (...args: string[]) => (await runBoth(...args)).stdout
    const own = JSON.parse(await run('ana', 'plan  the billing page', '-PrintOnly')) as string[]
    assert.deepEqual(own.slice(0, 5), ['claude', '--model', 'claude-opus-5-5', '--effort', 'high'], "the agent's model and effort from team.json")
    assert.equal(own.length, 6)
    assert.equal(own[5], sessionPrompt({ agent: team.agents[0], teamFolder: dir, hasTeamPrompt: false, picksAgents: true, topic: 'plan the billing page' }), 'the same first message as Start session')
    const other = JSON.parse(await run('Ana', '-Cli', 'codex', '-PrintOnly')) as string[]
    assert.equal(other[0], 'codex')
    assert.ok(!other.includes('--model') && !other.includes('-c'), "another CLI starts on its own default model and effort, not the agent's")
    const chosen = JSON.parse(await run('ana', '-Model', 'claude-sonnet-5-5', '-PrintOnly')) as string[]
    assert.deepEqual(chosen.slice(0, 3), ['claude', '--model', 'claude-sonnet-5-5'], "another model leaves out the agent's effort")
    assert.ok(!chosen.includes('--effort'))
    const codex = JSON.parse(await run('ana', '-Cli', 'codex', '-Model', 'gpt-6', '-Effort', 'xhigh', '-PrintOnly')) as string[]
    assert.deepEqual(codex.slice(0, 5), ['codex', '--model', 'gpt-6', '-c', 'model_reasoning_effort=xhigh'], 'codex takes its effort as a setting')
    const gemini = JSON.parse(await run('ana', '-Cli', 'gemini', '-Model', 'gemini-3', '-Effort', 'high', '-PrintOnly')) as string[]
    assert.deepEqual(gemini.slice(0, 4), ['gemini', '--model', 'gemini-3', '-i'], 'gemini has no effort flag')
    const noModel = await runBoth('ana', '-Cli', 'codex', '-Effort', 'high', '-PrintOnly')
    assert.deepEqual((JSON.parse(noModel.stdout) as string[]).slice(0, 1), ['codex'])
    assert.ok(!noModel.stdout.includes('model_reasoning_effort'), 'no effort without a model')
    assert.match(noModel.stderr, /-Effort goes with a model, and codex has none here, so it starts without the effort\. Pass -Model as well\./, 'and the script says so')
    assert.equal((await runBoth('ana', '-PrintOnly')).stderr, '', "the agent's own model and effort start without a warning")
    assert.match(other[1], /Start by asking what we are working on\.$/)
    await assert.rejects(() => run('lena', '-PrintOnly'), /Lena has no Agent CLI/)
    assert.deepEqual(JSON.parse(await run('lena', '-Cli', 'gemini', '-PrintOnly')).slice(0, 2), ['gemini', '-i'])
    await assert.rejects(() => run('nobody', '-PrintOnly'), /There is no agent 'nobody'/)
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ version: 1, roles: [], teams: [], agents: [{ ...team.agents[0], effort: 'max' }], board: team.board }))
    assert.deepEqual((JSON.parse(await run('ana', '-PrintOnly')) as string[]).slice(0, 5), ['claude', '--model', 'claude-opus-5-5', '--effort', 'max'], 'a change to team.json applies to the next start')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ORCHESTRA.md always, and the Claude Code skill in the repository while commands are on; never over a skill that is not ours', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-repo-'))
  try {
    const team = join(repo, '.orca-team')
    mkdirSync(team)
    const on = { board: { picker: 'jev' as const, lead: null, branch: 'new' as const, commands: true, reviews: 'auto' as const, consults: 'board' as const, reviewRounds: 0, leadTriage: false, checks: [], resolver: null }, agents: [ana], boardScript: join('C:', 'plugin', 'scripts', 'board.ps1') }
    await ensureGuide(team, on)
    const manual = readFileSync(join(team, COMMANDS_FILE), 'utf8')
    assert.ok(manual.includes('orchestra-board agent <name> [topic] --new'))
    assert.ok(manual.includes(`Starting agents: ${START_RULE}`), 'ORCHESTRA.md tells agents never to type the flags')
    assert.ok(manual.includes('Do not add -Cli, -Model or -Effort'))
    assert.ok(manual.includes('This session keeps the CLI, model and effort it already runs on, not the ones set for the agent in Settings → Agents.'), "in-session agent keeps this session's model")
    assert.ok(manual.includes("use `agent <name> [topic] --new` instead"), "--new runs on the agent's own")
    assert.ok(manual.includes(`pwsh -NoLogo -NoProfile -File "${join(team, 'session.ps1')}" <id> "<topic>" -NewTab`))
    assert.ok(manual.includes(`-File "${on.boardScript}" -TeamFolder "${team}"`), 'board shows the columns with the plugin\'s own board.ps1')
    for (const line of ['orchestra-board tasks ', 'orchestra-board assign <task> <agent> ', 'orchestra-board start <task> [agent] ', 'orchestra-board review <task> <agent> ', 'orchestra-board steer <task> "<update>" ']) {
      assert.ok(manual.includes(`    ${line}`), `help lists ${line.trim()}`)
    }
    for (const action of ['assign "<task>" "<agent>"', 'start "<task>" "<agent>"', 'review "<task>" "<agent>"', 'steer "<task>" "<update>" "<your id>"']) {
      assert.ok(manual.includes(`pwsh -NoLogo -NoProfile -File "${join(team, REQUEST_SCRIPT)}" ${action}`), `${action.split(' ')[0]} runs request.ps1`)
    }
    assert.match(manual, /## steer <task> "<update>"[\s\S]*A running task you wrote that only needs an update is steered, never replaced or removed\./, 'agents steer their running tasks instead of replacing them')
    assert.match(manual, /refuses a card that has not started \(edit its spec instead\), one under review \(send it back with a note instead\) and one that is done/)
    const tasks = `pwsh -NoLogo -NoProfile -File "${join(team, TASKS_SCRIPT)}"`
    assert.ok(manual.includes(`## tasks\n\nRun this and show its output as it is:\n\n    ${tasks}\n`), 'tasks runs tasks.ps1, not the whole board JSON')
    assert.ok(!manual.includes('-Json'), 'no command reads the raw board JSON')
    assert.ok(manual.includes(`Chat sessions: ${CHAT_SESSION_RULE}`), 'agent sessions start, assign and review only through these commands')
    assert.match(manual, /Open with the agent's own work: run this with the agent's ID[^\n]*\n\n {4}[^\n]*tasks\.ps1" -Agent <id>\n\n[^\n]*When it prints "No open cards\.", say "No open cards for <name>\."/)
    assert.match(manual, /Before the session ends[^\n]*run the same command again/)
    assert.ok(existsSync(join(team, REQUESTS_DIR)), 'requests/ is there to watch')
    assert.ok(existsSync(join(team, REQUEST_SCRIPT)))
    assert.ok(readFileSync(join(team, TASKS_SCRIPT), 'utf8').includes(`& '${on.boardScript}' -TeamFolder $PSScriptRoot -Json`), "tasks.ps1 runs the plugin's board.ps1")
    const skill = readFileSync(skillPath(repo), 'utf8')
    assert.match(skill, /^---\nname: orchestra-board\n/)
    assert.ok(skill.includes(SKILL_MARKER))
    assert.ok(skill.includes('.orca-team/ORCHESTRA.md'), 'the skill points to the manual by a path inside the repository')
    await ensureGuide(team, { ...on, board: { ...on.board, commands: false } })
    assert.ok(!existsSync(skillPath(repo)), 'turning commands off removes our skill')
    assert.ok(existsSync(join(team, COMMANDS_FILE)), 'the manual stays for other CLIs')
    mkdirSync(join(repo, '.claude', 'skills', 'orchestra-board'), { recursive: true })
    writeFileSync(skillPath(repo), 'my own skill')
    await ensureGuide(team, on)
    assert.equal(readFileSync(skillPath(repo), 'utf8'), 'my own skill', 'a skill that is not ours is never replaced')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

/**
 * Runs request.ps1 in `dir` and answers its request with `outcome` as the worker does: null claims it and never
 * answers, 'unclaimed' leaves it where it is (no board running).
 */
async function runRequest(dir: string, args: string[], outcome: { ok: boolean; message: string } | null | 'unclaimed'): Promise<{ code: number | null; stdout: string; request: unknown }> {
  const child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', join(dir, REQUEST_SCRIPT), ...args], { windowsHide: true })
  let stdout = ''
  child.stdout.on('data', (chunk) => (stdout += String(chunk)))
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  const requests = join(dir, REQUESTS_DIR)
  let request: unknown = null
  // pwsh starts slowly on a loaded machine: generous, and the loop ends as soon as the request is there.
  const end = Date.now() + 120_000
  while (!request && outcome !== 'unclaimed' && Date.now() < end) {
    const name = existsSync(requests) ? readdirSync(requests).find((entry) => entry.endsWith('.json')) : undefined
    if (name) {
      request = JSON.parse(readFileSync(join(requests, name), 'utf8'))
      rmSync(join(requests, name))
      if (outcome) {
        mkdirSync(join(requests, 'done'), { recursive: true })
        writeFileSync(join(requests, 'done', name), JSON.stringify(outcome))
      }
    } else if (child.exitCode !== null) break
    else await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return { code: await exited, stdout: stdout.trim(), request }
}

test('request.ps1 writes one JSON request, prints the outcome, removes it, and exits 0, 1 or 2', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-request-'))
  try {
    await ensureGuide(dir, { board: { picker: 'me', lead: null, branch: 'new', commands: false, reviews: 'auto', consults: 'board', reviewRounds: 0, leadTriage: false, checks: [], resolver: null }, agents: [ana] })
    const title = 'Fix "quotes" and \'apostrophes\' in $HOME'
    const done = await runRequest(dir, ['start', title], { ok: true, message: 'Ana started on it (Orca task task_1).' })
    assert.deepEqual(done.request, { action: 'start', task: title, agent: null })
    assert.deepEqual([done.code, done.stdout], [0, 'Ana started on it (Orca task task_1).'])
    assert.deepEqual(readdirSync(join(dir, REQUESTS_DIR, 'done')), [], 'the outcome is removed once read')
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
    assert.deepEqual([noUpdate.code, noUpdate.stdout, noUpdate.request], [1, 'steer needs the update: orchestra-board steer <task> "<update>".', null], 'no request without its update')
    const noAgent = await runRequest(dir, ['assign', 'x'], null)
    assert.deepEqual([noAgent.code, noAgent.stdout, noAgent.request], [1, 'assign needs an agent: orchestra-board assign <task> <agent>.', null], 'no request without its agent')
    const extra = await runRequest(dir, ['assign', 'x', 'Ana', 'more'], null)
    assert.deepEqual([extra.code, extra.stdout, extra.request], [1, 'assign takes a task and an agent, nothing after them: orchestra-board assign <task> <agent>.', null], 'a stray value is refused, not dropped')
    const working = await runRequest(dir, ['start', 'x', '-TimeoutSeconds', '1'], null)
    assert.deepEqual([working.code, working.stdout], [2, 'The board is still working on it: check with orchestra-board tasks.'], 'a claimed request is left to the board')
    const off = await runRequest(dir, ['start', 'x', '-TimeoutSeconds', '1'], 'unclaimed')
    assert.deepEqual([off.code, off.stdout], [2, 'The board is not running in Orca: the request was withdrawn, nothing changed.'])
    assert.deepEqual(readdirSync(join(dir, REQUESTS_DIR)).filter((entry) => entry.endsWith('.json')), [], 'a withdrawn request never runs when the board next starts')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Runs tasks.ps1 in `dir` with `args`. */
async function runTasks(dir: string, args: string[] = []): Promise<{ code: number | null; stdout: string }> {
  const child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', join(dir, TASKS_SCRIPT), ...args], { windowsHide: true })
  let stdout = ''
  child.stdout.on('data', (chunk) => (stdout += String(chunk)))
  const code = await new Promise<number | null>((resolve) => child.on('exit', (exit) => resolve(exit)))
  return { code, stdout: stdout.trim() }
}

test('tasks.ps1 prints one short line per open card, past every Done card, and -Agent keeps that agent\'s work and reviews', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-tasks-'))
  try {
    const card = (fields: Record<string, unknown>) => ({ column: 'Done', label: 'Approved', persona: '-', priority: 'P2', time: '2026-11-01T00:00:00Z', specFile: null, reviews: null, consults: null, reviewer: null, brief: '', report: null, ...fields })
    const done = Array.from({ length: 4 }, (_, index) => card({ title: `Old work ${index}`, persona: 'agent-a', specFile: `tasks/agent-a-old-${index}.md`, brief: 'x'.repeat(20_000) }))
    const items = [
      ...done,
      card({ column: 'Under Review', label: 'Review not started: Agent B', persona: 'agent-a', title: 'Add the login endpoint', specFile: 'tasks/agent-a-add-the-login-endpoint.md', brief: 'y'.repeat(20_000), reviewer: { persona: 'agent-b', round: 1 } }),
      card({ column: 'Backlog', label: 'Not started', persona: 'agent-b', priority: 'P1', title: 'Fix the footer', specFile: 'tasks/agent-b-fix-the-footer.md' }),
      card({ column: 'Backlog', label: 'Not started', persona: 'agent-b', title: 'Review: Add the login endpoint', specFile: 'tasks/agent-b-review.md', reviews: 'agent-a-add-the-login-endpoint' }),
      card({ column: 'In Progress', label: 'Working', persona: 'agent-a', title: 'Consult: how', specFile: 'tasks/agent-a-consult.md', consults: 'agent-b-fix-the-footer' }),
    ]
    const boardFile = join(dir, 'board.json')
    writeFileSync(boardFile, JSON.stringify({ columns: ['Backlog', 'In Progress', 'Under Review', 'Done'], items }))
    assert.ok(JSON.stringify(items).indexOf('Add the login endpoint') > 30_000, 'the first open card sits past where a CLI cuts output')
    const boardScript = join(dir, 'fake-board.ps1')
    writeFileSync(boardScript, `param([string]$TeamFolder, [switch]$Json)\nGet-Content -Raw -LiteralPath '${boardFile}'\n`)
    const agentB: Agent = { ...ana, id: 'agent-b', name: 'Agent B' }
    const agentC: Agent = { ...ana, id: 'agent-c', name: 'Agent C' }
    await ensureGuide(dir, { board: { picker: 'me', lead: null, branch: 'new', commands: false, reviews: 'auto', consults: 'board', reviewRounds: 0, leadTriage: false, checks: [], resolver: null }, agents: [agentB, agentC], boardScript })
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ agents: [agentB, agentC] }))
    const footer = 'Backlog | agent-b | Not started | Fix the footer | tasks/agent-b-fix-the-footer.md'
    const login = 'Under Review | agent-a | Review not started: Agent B | Add the login endpoint | tasks/agent-a-add-the-login-endpoint.md | reviewer agent-b'
    const all = await runTasks(dir)
    assert.deepEqual([all.code, all.stdout.split(/\r?\n/)], [0, [footer, login]], 'open cards by column, no Done, review or consult item')
    assert.ok(all.stdout.length < 400, 'a few hundred bytes, not the board')
    const forA = await runTasks(dir, ['-Agent', 'agent-a'])
    assert.deepEqual(forA.stdout.split(/\r?\n/), [login], 'the card agent-a does')
    const forB = await runTasks(dir, ['-Agent', 'Agent B'])
    assert.deepEqual(forB.stdout.split(/\r?\n/), [footer, login], 'by name: its card and the review it owes')
    assert.deepEqual(await runTasks(dir, ['-Agent', 'agent-c']), { code: 0, stdout: 'No open cards.' })
    await ensureGuide(dir, { board: { picker: 'me', lead: null, branch: 'new', commands: false, reviews: 'auto', consults: 'board', reviewRounds: 0, leadTriage: false, checks: [], resolver: null }, agents: [agentB] })
    const unopened = await runTasks(dir)
    assert.equal(unopened.code, 1)
    assert.match(unopened.stdout, /^This needs the board: open it once in Orca/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
