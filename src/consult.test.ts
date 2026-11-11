// Consulting a teammate in the middle of a task, and keeping a task as one commit: the paragraphs a work spec gets,
// a brokered consult's parsing, limits and spec, and the commits each round leaves on the card.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { cardDetail, cardTaskIds, saveCardHistory } from './card-detail'
import type { Agent, BoardItem, TaskRound, TeamConfig } from './protocol'
import { historySteps, ownerOf, reportConsults, taskItems } from './shared/model'
import {
  COMMIT_PARAGRAPH,
  consultAnswer,
  consultParagraph,
  consultRefusal,
  consultSpecsOf,
  consultTeammates,
  consultWay,
  createConsultSpec,
  FOREGROUND_RULE,
  parseConsult,
  splitSpec,
  workRulesSection,
  writeWorkRules,
  type RecordedRun
} from './task-actions'

const agent = (id: string, name: string, patch: Partial<Agent> = {}): Agent => ({ id, name, role: 'Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000', note: '', ...patch })
const bagas = agent('bagas', 'Bagas')
const tris = agent('tris', 'Tris', { role: 'Reviewer', agent: 'codex' })
const dewi = agent('dewi', 'Dewi', { active: false })
const budi = agent('budi', 'Budi', { role: 'Lead', agent: null })
const agents = [bagas, tris, dewi, budi]
const config: TeamConfig = { version: 1, roles: [], teams: [], agents, board: { picker: 'me', lead: null, branch: 'new', commands: false, reviews: 'auto', consults: 'session' }, renamed: {} }

function withTeam(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-consult-'))
  mkdirSync(join(dir, 'tasks'))
  mkdirSync(join(dir, 'agents'))
  for (const entry of agents) writeFileSync(join(dir, 'agents', `${entry.id}.md`), `# ${entry.name}\n`)
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

test('Claude Code consults in its session, any other CLI through the board, and the setting can send everyone through the board', () => {
  assert.equal(consultWay(bagas, { consults: 'session' }), 'session')
  assert.equal(consultWay(tris, { consults: 'session' }), 'brokered')
  assert.equal(consultWay(bagas, { consults: 'separate' }), 'brokered')
})

test("the session paragraph lists the teammates' prompt files, never the worker or an inactive agent, with the limits", () =>
  withTeam(async (dir) => {
    const teammates = consultTeammates(dir, agents, 'bagas', 'session')
    assert.deepEqual(teammates.map((entry) => entry.id), ['tris', 'budi'], 'a lead has a prompt to consult in a session')
    const text = consultParagraph({ way: 'session', teamFolder: dir, teammates })
    assert.match(text, /^To consult a teammate, start a subagent whose instructions are that teammate's prompt file/)
    assert.match(text, /read-only: it must not edit files\. Give it your question and the files it needs\. Use what it answers\./)
    assert.match(text, /put the consult in the `--body` of your worker_done, after the summary, under a \*\*Consults\*\* heading: one list item per consult/)
    assert.match(text, /with the question and the answer in a line or two\. The card shows a consult only from there\./)
    assert.ok(text.includes(`- Tris (tris, Reviewer): \`${join(dir, 'agents', 'tris.md')}\``))
    assert.ok(!text.includes('bagas.md') && !text.includes('dewi.md'))
    assert.match(text, /At most 2 consults per round of this task.*never yourself, an agent not listed, or an inactive one/)
    assert.match(text, /reads the work in progress in this worktree as it is: `git status`, `git diff`, and the new files, which `git diff` does not show\. Nobody commits for a consult\./)
  }))

test('the brokered paragraph names the ask command and the teammates the board can start', () =>
  withTeam(async (dir) => {
    const teammates = consultTeammates(dir, agents, 'tris', 'brokered')
    assert.deepEqual(teammates.map((entry) => entry.id), ['bagas'], 'never the worker, an inactive agent, or a lead without a CLI')
    const text = consultParagraph({ way: 'brokered', teamFolder: dir, teammates })
    assert.match(text, /^To consult a teammate, run `orca orchestration ask --question "consult <name>: <question>"`.* and end your turn; the answer wakes you\./)
    assert.match(text, /- Bagas \(bagas, Engineer\)/)
    assert.match(text, /The board refuses any other consult at once and says why\./)
    assert.match(text, /Nobody commits for a consult\./)
    assert.ok(!text.includes('agents'), 'no prompt paths: the board starts the teammate')
    assert.match(consultParagraph({ way: 'brokered', teamFolder: dir, teammates: [] }), /No teammate can be consulted/)
  }))

test('every work spec section ends with the foreground rule, for any CLI: long checks in the foreground, no turn ends before worker_done', () => {
  assert.match(FOREGROUND_RULE, /^Run long checks \(tests, builds, type checks\) in the foreground, or wait until they finish/)
  assert.match(FOREGROUND_RULE, /Do not end your turn before you send worker_done/)
  // The consult paragraph says to end the turn after asking: the rule makes that its one exception, so they agree.
  assert.match(FOREGROUND_RULE, /The one exception: right after you ask a question or a consult through the board \(`orca orchestration ask`\), end your turn, because that is how the answer arrives\./)
  assert.ok(workRulesSection('Consult A.').trimEnd().endsWith(FOREGROUND_RULE))
  assert.ok(workRulesSection('No teammate can be consulted on this task: decide from the spec and your prompt.').includes(FOREGROUND_RULE))
})

test('the commit paragraph keeps a task as one commit, amended in later rounds, and never a commit for a consult', () => {
  assert.match(COMMIT_PARAGRAPH, /^Keep this task as one commit on your branch\. Commit once, when the work is done and the checks pass, just before you report/)
  assert.match(COMMIT_PARAGRAPH, /`<type>: <what the change does>` \(type: feat, fix, refactor, test, docs or chore\)/)
  assert.match(COMMIT_PARAGRAPH, /amend that commit \(`git commit --amend`\) and update its message: never add a commit for a round, and never name a round or a review in a message\. Never commit to consult anyone\.$/)
})

test('the work rules go into the brief once, above any review, and a second write replaces the first', () =>
  withTeam(async (dir) => {
    const file = join(dir, 'tasks', 'bagas-x.md')
    writeFileSync(file, '# Bagas\n\n---\n\n# Task: X\n\n**Priority:** P1\n\n## Goal\nDo X.\n\n## Acceptance criteria\n- [ ] X\n')
    await writeWorkRules(dir, 'spec:bagas-x', workRulesSection('Consult A.'))
    await writeWorkRules(dir, 'spec:bagas-x', workRulesSection('Consult B.'))
    const text = readFileSync(file, 'utf8')
    assert.equal(text.split('## Consults and commits').length - 1, 1)
    assert.equal(text.split(COMMIT_PARAGRAPH).length - 1, 1)
    assert.ok(text.includes('Consult B.') && !text.includes('Consult A.'))
    assert.ok(text.indexOf('## Acceptance criteria') < text.indexOf('## Consults and commits'), 'after the brief')
    assert.equal(splitSpec(text).head, '# Bagas')

    writeFileSync(file, '# Bagas\n\n---\n\n# Task: X\n\nDo X.\n\n## Review\nClosed — 2026-11-09 (user).\n')
    await writeWorkRules(dir, 'spec:bagas-x', workRulesSection('Consult C.'))
    const reviewed = readFileSync(file, 'utf8')
    assert.ok(reviewed.indexOf('## Consults and commits') < reviewed.indexOf('## Review'))
    assert.match(reviewed, /## Review\nClosed — 2026-11-09 \(user\)\.\n$/)
  }))

test('a later start writes the work rules only into a spec that lacks them, after the brief and above its review', () =>
  withTeam(async (dir) => {
    const file = join(dir, 'tasks', 'bagas-x.md')
    const review = '## Review\nChanges requested — 2026-11-09 (user). Fix the port.\n'
    writeFileSync(file, `# Bagas\n\n---\n\n# Task: X\n\nDo X.\n\n${review}`)
    await writeWorkRules(dir, 'spec:bagas-x', workRulesSection('Consult A.'), 'missing')
    const added = readFileSync(file, 'utf8')
    assert.equal(added.split(COMMIT_PARAGRAPH).length - 1, 1, 'a spec started before the section gets it')
    assert.ok(added.indexOf('Do X.') < added.indexOf('## Consults and commits'))
    assert.ok(added.endsWith(`\n\n${review}`), 'the review stays below, as it was')

    await writeWorkRules(dir, 'spec:bagas-x', workRulesSection('Consult B.'), 'missing')
    assert.equal(readFileSync(file, 'utf8'), added, 'a spec that has the section stays as it is')
  }))

test('a question is a consult when it reads "consult <agent>: <question>"', () => {
  assert.deepEqual(parseConsult('consult tris: Should the idle shell count?'), { ref: 'tris', question: 'Should the idle shell count?' })
  assert.deepEqual(parseConsult('Consult Dewi Lestari:  Which colour?\nThe header one.'), { ref: 'Dewi Lestari', question: 'Which colour?\nThe header one.' })
  assert.deepEqual(parseConsult('"consult tris: is git branch -D safe here?"'), { ref: 'tris', question: 'is git branch -D safe here?' })
  assert.equal(parseConsult('Which port should the API use?'), null)
  assert.equal(parseConsult('consult tris:'), null)
  assert.equal(parseConsult('I will consult tris: later'), null)
})

test('a brokered consult is refused for the worker itself, an unknown, inactive or CLI-less agent, and a third in a round', () =>
  withTeam(async (dir) => {
    const ask = (ref: string, asked = 0) => consultRefusal({ ref, asker: 'bagas', agents, renamed: { rizki: 'tris' }, asked, teamFolder: dir })
    assert.equal((ask('Tris') as { agent: Agent }).agent.id, 'tris')
    assert.equal((ask('rizki') as { agent: Agent }).agent.id, 'tris', 'an old ID reaches the agent it was renamed to')
    assert.equal((ask('tris', 1) as { agent: Agent }).agent.id, 'tris', 'the second consult of a round')
    assert.match((ask('bagas') as { reason: string }).reason, /^You cannot consult yourself\. You can consult: Tris \(tris\)\.$/)
    assert.match((ask('nobody') as { reason: string }).reason, /^There is no agent "nobody" on the team to consult\./)
    assert.match((ask('dewi') as { reason: string }).reason, /^Dewi is inactive/)
    assert.match((ask('budi') as { reason: string }).reason, /^Budi has no agent CLI/)
    assert.match((ask('tris', 2) as { reason: string }).reason, /^This round has had its 2 consults already/)
    rmSync(join(dir, 'agents', 'tris.md'))
    assert.match((ask('tris') as { reason: string }).reason, /^Tris has no prompt/)
  }))

test("a consult spec is read-only, names the asking task's spec and round, says to read uncommitted work, and counts in its round", () =>
  withTeam(async (dir) => {
    const target = { name: 'bagas-ship-it', specFile: 'tasks/bagas-ship-it.md', title: 'Ship it', priority: 'P1' as const, asker: 'bagas', taskId: 'task_7', round: 2 }
    writeFileSync(join(dir, 'tasks', 'bagas-ship-it.md'), '# Bagas\n\n---\n\n# Task: Ship it\n')
    const one = await createConsultSpec(dir, config, target, 'tris', 'Is `git branch -D` right here?\n## Not a heading', 1)
    const two = await createConsultSpec(dir, config, target, 'tris', 'And the timeout?', 2)
    assert.equal(one.key, 'spec:tris-consult-ship-it-r2-1')
    assert.notEqual(one.title, two.title, 'each consult of a round has its own title')
    const text = readFileSync(one.specPath, 'utf8')
    assert.match(text, /^# Tris\n\n---\n\n# Task: Consult — Ship it \(Bagas, round 2, 1\)\n/)
    assert.match(text, /^\*\*Consults:\*\* tasks\/bagas-ship-it\.md \(2\)$/m)
    assert.match(text, /## Question\nIs `git branch -D` right here\?\n### Not a heading/)
    assert.ok(text.includes(join(dir, 'tasks', 'bagas-ship-it.md')))
    assert.match(text, /You start in the asking task's worktree\. Read the work in progress in it as it is: `git status`, `git diff`, and the new files, which `git diff` does not show\. Nobody commits for a consult\./)
    assert.match(text, /\*\*Read-only:\*\* do not edit files, run commands that change anything, commit or push\./)
    assert.match(text, /Answer the question, do not edit files, then finish with worker_done/)
    assert.deepEqual((await consultSpecsOf(dir, config, 'tasks/bagas-ship-it.md', 2)).map((spec) => [spec.key, spec.consultant]), [
      ['spec:tris-consult-ship-it-r2-1', 'tris'],
      ['spec:tris-consult-ship-it-r2-2', 'tris']
    ])
    assert.deepEqual(await consultSpecsOf(dir, config, 'tasks/bagas-ship-it.md', 1), [])
    assert.deepEqual(await consultSpecsOf(dir, config, 'tasks/bagas-other.md'), [])
  }))

test("the asker's answer is the consultant's report", () => {
  assert.equal(consultAnswer('Tris', { subject: 'Use 8080', body: 'The gateway proxies it.' }), 'Tris answers your consult (read-only; nothing was committed):\n\n**Use 8080**\n\nThe gateway proxies it.')
  assert.match(consultAnswer('Tris', { subject: 'Could not read it', outcome: 'failed' }), /^Tris could not fully answer/)
  assert.ok(consultAnswer('Tris', { body: 'x'.repeat(9000) }).endsWith('\n…'))
})

function item(patch: Partial<BoardItem> & { key: string }): BoardItem {
  return {
    column: 'In Progress', state: 'working', label: '', priority: 'P2', persona: 'bagas', name: patch.key, title: patch.key, specFile: null, specModified: null,
    taskId: null, olderTaskIds: [], runId: null, runObjective: null, status: 'dispatched', deps: [], createdAt: null, completedAt: null, time: '', report: null,
    review: null, proposedAssignee: null, proposedReviewer: null, dependsOn: [], waitingFor: [], branch: null, reviews: null, reviewRound: null, reviewer: null,
    ...patch
  }
}

const card = item({ key: 'spec:bagas-ship-it', specFile: 'tasks/bagas-ship-it.md', taskId: 'task_1' })
const consultCard = item({
  key: 'spec:tris-consult-ship-it-r1-1',
  specFile: 'tasks/tris-consult-ship-it-r1-1.md',
  persona: 'tris',
  consults: 'tasks/bagas-ship-it.md',
  consultRound: 1,
  taskId: 'task_2',
  createdAt: '2026-11-09T08:10:00Z',
  completedAt: '2026-11-09T08:20:00Z',
  column: 'Done',
  state: 'consult-done',
  brief: '# Task: Consult\n\n## Question\nPort 8080?\n\n## Context\n- x',
  report: { outcome: 'succeeded', subject: 'Use 8080', body: '', filesModified: [] }
})

test('a brokered consult lives inside its task: hidden from the board, in the details, and closed with the card', async () => {
  const all = [card, consultCard]
  assert.equal(ownerOf(consultCard, all)?.key, card.key)
  assert.deepEqual(taskItems(all).map((entry) => entry.key), [card.key])
  assert.equal(ownerOf({ ...consultCard, state: 'failed' }, all), null, 'a failed consult stays a card until it is resolved')
  const runs: RecordedRun[] = [{ runId: 'r', taskId: 'task_3', dispatchId: 'c', key: 'spec:tris-consult-ship-it-r1-1', agent: 'tris', kind: 'consult', startedAt: '' }]
  assert.deepEqual(cardTaskIds(card, all, runs), ['task_1', 'task_2', 'task_3'])
  const detail = await cardDetail(card, all, { repoRoot: null, runs: [], agents })
  assert.deepEqual(detail.consultTasks?.map((entry) => entry.key), [consultCard.key])
})

test("History shows a consult through the board and one recorded in a report's Consults section", () => {
  const rounds: TaskRound[] = [
    { round: 1, taskId: 'task_1', title: null, status: 'completed', createdAt: '2026-11-09T08:00:00Z', completedAt: '2026-11-09T09:00:00Z', report: null },
    {
      round: 2,
      taskId: 'task_5',
      title: null,
      status: 'completed',
      createdAt: '2026-11-09T10:00:00Z',
      completedAt: '2026-11-09T11:00:00Z',
      report: { outcome: 'succeeded', subject: 'Done', body: '## Summary\nDid it.\n\n## Consults\n- **Tris**: is the idle-shell rule right? Yes, keep 10 minutes.\n  It matches Orca.\n- Dewi — which colour? The status one.\n\n## Changes\n- a.ts', filesModified: [] }
    }
  ]
  const steps = historySteps({ ...card, rounds, consultTasks: [consultCard] }, agents)
  const consults = steps.filter((step) => step.title.startsWith('Consulted'))
  assert.deepEqual(consults.map((step) => [step.title, step.by, step.consult ?? null]), [
    ['Consulted Tris · round 1', 'Bagas', consultCard.key],
    ['Consulted Tris · round 2', 'Bagas', null],
    ['Consulted Dewi · round 2', 'Bagas', null]
  ])
  assert.equal(consults[0].detail, '**Question:** Port 8080?\n\n**Answer:** Use 8080')
  assert.equal(consults[1].detail, '**Tris**: is the idle-shell rule right? Yes, keep 10 minutes. It matches Orca.')
})

test("a report's Consults section reads one consult per item, or per paragraph, and none for None", () => {
  assert.deepEqual(reportConsults('**Consults**\nTris: one.\n\nBudi: two\nmore.\n\n**Questions**\nx'), [
    { who: 'Tris', text: 'Tris: one.' },
    { who: 'Budi', text: 'Budi: two more.' }
  ])
  assert.deepEqual(reportConsults('## Consults\nNone.\n'), [])
  assert.deepEqual(reportConsults('## Summary\nNo consults here.'), [])
  assert.deepEqual(reportConsults(null), [])
})

function git(cwd: string, args: string[], at?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (at) Object.assign(env, { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at })
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, env, encoding: 'utf8' }).trim()
}

test('a round 2 that amends round 1 leaves one commit on the branch, and the Report tab still shows a commit for each round', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-amend-'))
  const team = join(repo, '.orca-team')
  mkdirSync(team)
  try {
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, '.gitignore'), '.orca-team/\n')
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Base'], '2026-11-09T07:00:00Z')
    git(repo, ['checkout', '-q', '-b', 'orchestra/bagas-ship-it'])
    const rounds: TaskRound[] = [
      { round: 1, taskId: 'task_1', title: 'Bagas: Ship it', status: 'completed', createdAt: '2026-11-09T08:00:00Z', completedAt: '2026-11-09T09:00:00Z', report: null },
      { round: 2, taskId: 'task_2', title: 'Bagas: Ship it', status: 'completed', createdAt: '2026-11-09T10:00:00Z', completedAt: '2026-11-09T11:00:00Z', report: null }
    ]
    const shipped = item({ key: 'spec:bagas-ship-it', specFile: 'tasks/bagas-ship-it.md', branch: 'orchestra/bagas-ship-it', column: 'Under Review', state: 'not-reviewed', taskId: 'task_2', olderTaskIds: ['task_1'] })

    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
    git(repo, ['commit', '-q', '-am', 'feat: ship it'], '2026-11-09T08:30:00Z')
    // Round 1 reports: its commit is saved.
    await saveCardHistory(team, { ...shipped, rounds: rounds.slice(0, 1), taskId: 'task_1', olderTaskIds: [] }, { repoRoot: repo, branch: 'orchestra/bagas-ship-it' })

    writeFileSync(join(repo, 'b.txt'), 'b\n')
    git(repo, ['add', 'b.txt'])
    git(repo, ['commit', '-q', '--amend', '-m', 'feat: ship it with b'], '2026-11-09T10:30:00Z')
    assert.equal(git(repo, ['rev-list', '--count', 'main..orchestra/bagas-ship-it']), '1', 'one commit on the branch')
    // Round 2 reports: its commit is saved, and round 1 keeps the one saved before.
    await saveCardHistory(team, { ...shipped, rounds }, { repoRoot: repo, branch: 'orchestra/bagas-ship-it' })
    const saved = JSON.parse(readFileSync(join(team, 'state', 'history', 'bagas-ship-it.json'), 'utf8')) as { rounds: Array<{ commits: Array<{ subject: string }> }> }
    assert.deepEqual(saved.rounds.map((round) => round.commits.map((commit) => commit.subject)), [['feat: ship it'], ['feat: ship it with b']])

    const detail = await cardDetail({ ...shipped, rounds }, [shipped], { repoRoot: repo, teamFolder: team, runs: [], agents })
    assert.deepEqual(detail.rounds?.map((round) => (round.commits ?? []).map((commit) => `${commit.subject}: ${commit.files.map((file) => file.path).join(', ')}`)), [
      ['feat: ship it: a.txt'],
      ['feat: ship it with b: a.txt, b.txt']
    ])
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
