import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { archiveInboxFile, COMMANDS_FILE, ensureGuide, GUIDE_FILE, guideText, INBOX_DIR, inboxBrief, parseInboxTask, readInbox, sessionBrief, sessionPrompt, SKILL_MARKER, skillPath } from './inbox'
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
const jevTeam = { board: { picker: 'jev' as const, lead: null, branch: 'new' as const, commands: false, reviews: 'auto' as const }, agents: [ana, bagas] }

test('the guide names the inbox folder and is rewritten only when it changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-inbox-'))
  try {
    assert.match(guideText(dir, { ...jevTeam, template: null }), new RegExp(join(dir, INBOX_DIR).replace(/\\/g, '\\\\')))
    assert.match(guideText(dir, { ...jevTeam, template: null }), /Name files by their path from the repository root, such as src\/worker\.ts, never by the absolute path of a checkout/)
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
    const byLead = guideText(dir, { board: { picker: 'lead', lead: 'ana', branch: 'current', commands: false, reviews: 'auto' }, agents: [ana, bagas], template: null })
    assert.match(byLead, /as the lead \(Ana\) picked/)
    assert.ok(byLead.includes('| bagas | Bagas | Senior Software Engineer |'))
    assert.match(byLead, /\*\*Assignee:\*\* <agent id>   \(required: who does it\)/)
    assert.match(byLead, /leave it out and the task runs in the current checkout/)
    assert.match(guideText(dir, { board: { picker: 'me', lead: null, branch: 'new', commands: false, reviews: 'auto' }, agents: [ana], template: null }), /a person picks who does it/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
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
  const noTopic = sessionPrompt({ agent: ana, teamFolder: 'x', hasTeamPrompt: false, topic: '', picksAgents: false })
  assert.match(noTopic, /The board picks the worker of each task/)
  assert.ok(!noTopic.includes('teams'))
  assert.match(noTopic, /asking what we are working on\.$/)
})

test('sessions/<id>.md and session.ps1 start the same session in any terminal; -PrintOnly shows the command', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-session-'))
  try {
    const lead: Agent = { ...ana, id: 'lena', name: 'Lena', role: 'Lead', agent: null, team: null }
    const team = { board: { picker: 'lead' as const, lead: 'ana', branch: 'new' as const, commands: false, reviews: 'auto' as const }, agents: [{ ...ana, model: 'claude-opus-5-5' }, bagas, lead] }
    writeFileSync(join(dir, 'team.json'), JSON.stringify({ version: 1, roles: [], teams: [], agents: team.agents, board: team.board }))
    mkdirSync(join(dir, 'sessions'))
    writeFileSync(join(dir, 'sessions', 'gone.md'), 'old agent')
    await ensureGuide(dir, team)
    assert.deepEqual(readdirSync(join(dir, 'sessions')).sort(), ['ana.md', 'bagas.md', 'lena.md'], 'a brief per agent, none for agents that left')
    const brief = readFileSync(join(dir, 'sessions', 'ana.md'), 'utf8')
    assert.equal(brief, `${sessionBrief({ agent: team.agents[0], teamFolder: dir, hasTeamPrompt: false, picksAgents: true })}\n`)
    assert.match(brief, /You pick the worker and the reviewer/)
    assert.ok(readFileSync(join(dir, 'session.ps1'), 'utf8').includes('param('))
    const run = (...args: string[]) =>
      new Promise<string>((resolve, reject) =>
        execFile('pwsh', ['-NoProfile', '-NonInteractive', '-File', join(dir, 'session.ps1'), ...args], { windowsHide: true }, (error, stdout, stderr) => (error ? reject(new Error(String(stderr || error.message))) : resolve(String(stdout).trim())))
      )
    const own = JSON.parse(await run('ana', 'plan  the billing page', '-PrintOnly')) as string[]
    assert.deepEqual(own.slice(0, 3), ['claude', '--model', 'claude-opus-5-5'])
    assert.equal(own[3], sessionPrompt({ agent: team.agents[0], teamFolder: dir, hasTeamPrompt: false, picksAgents: true, topic: 'plan the billing page' }), 'the same first message as Start session')
    const other = JSON.parse(await run('Ana', '-Cli', 'codex', '-PrintOnly')) as string[]
    assert.equal(other[0], 'codex')
    assert.ok(!other.includes('--model'), "another CLI starts on its own default model, not the agent's")
    assert.match(other[1], /Start by asking what we are working on\.$/)
    await assert.rejects(() => run('lena', '-PrintOnly'), /Lena has no Agent CLI/)
    assert.deepEqual(JSON.parse(await run('lena', '-Cli', 'gemini', '-PrintOnly')).slice(0, 2), ['gemini', '-i'])
    await assert.rejects(() => run('nobody', '-PrintOnly'), /There is no agent 'nobody'/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ORCHESTRA.md always, and the Claude Code skill in the repository while commands are on; never over a skill that is not ours', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-repo-'))
  try {
    const team = join(repo, '.orca-team')
    mkdirSync(team)
    const on = { board: { picker: 'jev' as const, lead: null, branch: 'new' as const, commands: true, reviews: 'auto' as const }, agents: [ana], boardScript: join('C:', 'plugin', 'scripts', 'board.ps1') }
    await ensureGuide(team, on)
    const manual = readFileSync(join(team, COMMANDS_FILE), 'utf8')
    assert.ok(manual.includes('orchestra-board agent <name> [topic] --new'))
    assert.ok(manual.includes(`pwsh -NoLogo -NoProfile -File "${join(team, 'session.ps1')}" <id> "<topic>" -NewTab`))
    assert.ok(manual.includes(`-File "${on.boardScript}" -TeamFolder "${team}"`), 'board shows the columns with the plugin\'s own board.ps1')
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
