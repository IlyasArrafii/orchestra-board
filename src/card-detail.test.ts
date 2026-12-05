import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import {
  cardDetail,
  cardTaskIds,
  checkDetailSize,
  cleanupHolds,
  cleanupWaitText,
  moveCardHistory,
  readCardHistory,
  readReportFile,
  recordAssignment,
  recordPick,
  REPORT_FILE_LIMIT,
  roundLaunch,
  roundPersona,
  saveCardHistory,
  reportFilePath,
  savedReport,
  saveFullReport,
  setReadHistoryFileForTests
} from './card-detail'
import { alsoLine, historySteps } from './shared/model'
import type { GitRunner } from './git-history'
import type { Agent, BoardItem, QuestionRecord, TaskRound } from './protocol'
import type { RecordedRun } from './task-actions'
import { reviewHandbackNote, roundsOf } from './shared/model'

const agent = (id: string, name: string): Agent => ({ id, name, role: 'Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000', note: '' })
const agents = [agent('agent-a', 'Agent A'), agent('dewi-lestari', 'Dewi Lestari'), agent('agent-archive', 'Agent Archive')]

function item(patch: Partial<BoardItem> & { key: string }): BoardItem {
  return {
    column: 'Under Review', state: 'not-reviewed', label: '', priority: 'P2', persona: 'agent-a', name: patch.key, title: patch.key, specFile: null, specModified: null,
    taskId: null, olderTaskIds: [], runId: null, runObjective: null, status: 'completed', deps: [], createdAt: null, completedAt: null, time: '', report: null,
    review: null, proposedAssignee: null, proposedReviewer: null, dependsOn: [], waitingFor: [], branch: null, reviews: null, reviewRound: null, reviewer: null,
    ...patch
  }
}

const round = (n: number, title: string, createdAt: string): TaskRound => ({ round: n, taskId: `t${n}`, title, status: 'completed', createdAt, completedAt: null, report: null })
const run = (taskId: string, agentId: string): RecordedRun => ({ runId: 'r', taskId, dispatchId: '', key: 'spec:x', agent: agentId, kind: 'work', startedAt: '' })

test("a round's agent: the board's run record, else the agent its Orca title names, else the card's", () => {
  assert.equal(roundPersona(round(1, 'Agent A: x', ''), [run('t1', 'agent-archive')], agents, 'agent-a'), 'agent-archive')
  assert.equal(roundPersona(round(1, 'Dewi Lestari: x', ''), [], agents, 'agent-a'), 'dewi-lestari')
  assert.equal(roundPersona(round(1, 'Somebody: x', ''), [], agents, 'agent-a'), 'agent-a')
  assert.equal(roundPersona(round(1, 'no prefix', ''), [], agents, 'agent-a'), 'agent-a')
})

test('a round shows the model and effort its run record kept; an older record or no record shows none', async () => {
  const kept: RecordedRun = { ...run('t1', 'agent-a'), model: 'claude-opus-5-5', effort: 'high' }
  assert.deepEqual(roundLaunch(round(1, 'Agent A: x', ''), [kept]), { model: 'claude-opus-5-5', effort: 'high' })
  assert.deepEqual(roundLaunch(round(1, 'Agent A: x', ''), [{ ...run('t1', 'agent-a'), model: null, effort: null }]), { model: null, effort: null })
  assert.deepEqual(roundLaunch(round(1, 'Agent A: x', ''), [run('t1', 'agent-a')]), {}, 'a record from before the board kept them')
  assert.deepEqual(roundLaunch(round(1, 'Agent A: x', ''), []), {})
  const card = item({ key: 'spec:agent-a-x', specFile: 'tasks/agent-a-x.md', rounds: [round(1, 'Agent A: X', '')] })
  const review = item({ key: 'spec:agent-archive-review-x', persona: 'agent-archive', reviews: 'tasks/agent-a-x.md', reviewRound: 1, rounds: [{ ...round(1, 'Agent Archive: Review — X', ''), taskId: 'r1' }] })
  const detail = await cardDetail(card, [card, review], { repoRoot: null, runs: [kept, { ...run('r1', 'agent-archive'), kind: 'review', model: 'gpt-6', effort: 'xhigh' }], agents })
  assert.deepEqual([detail.rounds?.[0].model, detail.rounds?.[0].effort], ['claude-opus-5-5', 'high'])
  assert.deepEqual([detail.reviewTasks?.[0].rounds?.[0].model, detail.reviewTasks?.[0].rounds?.[0].effort], ['gpt-6', 'xhigh'])
})

test('board.item adds who did each round, the commits of each round and every review of the card', async () => {
  const calls: string[][] = []
  const fakeGit: GitRunner = async (args) => {
    calls.push(args)
    if (args[0] === 'rev-parse') return 'tip\n'
    if (args[0] === 'merge-base') return 'base\n'
    if (args[0] === 'log') return '\u001ec2\u001f2026-11-09T10:30:00Z\u001fSecond\n\n1\t1\ta.ts\n\u001ec1\u001f2026-11-09T08:30:00Z\u001fFirst\n\n4\t0\ta.ts\n'
    throw new Error(`unexpected git ${args.join(' ')}`)
  }
  const card = item({
    key: 'spec:agent-a-x',
    specFile: 'tasks/agent-a-x.md',
    branch: 'orchestra/agent-a-x',
    rounds: [round(1, 'Agent A: X', '2026-11-09T08:00:00Z'), round(2, 'Agent A: X', '2026-11-09T10:00:00Z')]
  })
  const second = item({ key: 'spec:agent-archive-review-x-r2', persona: 'agent-archive', reviews: 'tasks/agent-a-x.md', reviewRound: 2, rounds: [round(1, 'Agent Archive: Review — X', '2026-11-09T11:00:00Z')] })
  const first = item({ key: 'spec:agent-archive-review-x', persona: 'agent-archive', reviews: 'tasks/agent-a-x.md', reviewRound: 1 })
  const other = item({ key: 'spec:agent-archive-review-y', persona: 'agent-archive', reviews: 'tasks/agent-a-y.md', reviewRound: 1 })
  const detail = await cardDetail(card, [card, second, other, first], { repoRoot: 'C:/repo', runs: [], agents, git: fakeGit })

  assert.deepEqual(detail.rounds?.map((entry) => [entry.persona, entry.commits?.map((c) => c.hash)]), [['agent-a', ['c1']], ['agent-a', ['c2']]])
  assert.ok(calls.some((args) => args[0] === 'log' && args.includes('base..tip')), 'the log reads from the fork point to the tip')
  assert.deepEqual(detail.reviewTasks?.map((entry) => entry.key), ['spec:agent-archive-review-x', 'spec:agent-archive-review-x-r2'])
  assert.equal(detail.reviewTasks?.[1].rounds?.[0].persona, 'agent-archive')

  // A review is read-only: no git for it, and it has no reviews of its own.
  const calledBefore = calls.length
  const asReview = await cardDetail(second, [card, second], { repoRoot: 'C:/repo', runs: [], agents, git: fakeGit })
  assert.equal(calls.length, calledBefore)
  assert.deepEqual(asReview.reviewTasks, [])
  assert.equal(asReview.rounds?.[0].commits, undefined)

  // No branch of its own: the rounds keep no commits, so the details list the report's files instead.
  const current = await cardDetail({ ...card, branch: 'current' }, [card], { repoRoot: 'C:/repo', runs: [], agents, git: fakeGit })
  assert.deepEqual(current.rounds?.map((entry) => entry.commits), [undefined, undefined])
})

test("after its agent's rename, a card still lists every review round that names its spec by the old ID", async () => {
  // Agent A became Bagus: tasks/agent-a-x.md moved to tasks/bagus-x.md, the reviews in Orca kept their **Reviews:** line.
  const card = item({ key: 'spec:bagus-x', persona: 'bagus', specFile: 'tasks/bagus-x.md' })
  const review = (round: number) => item({ key: `spec:agent-archive-review-x-r${round}`, persona: 'agent-archive', specFile: `tasks/agent-archive-review-x-r${round}.md`, reviews: 'tasks/agent-a-x.md', reviewRound: round })
  const other = item({ key: 'spec:agent-archive-review-y', persona: 'agent-archive', specFile: 'tasks/agent-archive-review-y.md', reviews: 'tasks/agent-a-y.md', reviewRound: 1 })
  const all = [card, review(3), other, review(1), review(2)]
  const detail = await cardDetail(card, all, { repoRoot: null, runs: [], agents, renamed: { 'agent-a': 'bagus' } })
  assert.deepEqual(detail.reviewTasks?.map((entry) => [entry.key, entry.reviewRound]), [['spec:agent-archive-review-x-r1', 1], ['spec:agent-archive-review-x-r2', 2], ['spec:agent-archive-review-x-r3', 3]])
  assert.deepEqual((await cardDetail(card, all, { repoRoot: null, runs: [], agents })).reviewTasks, [], 'without the map the old link reaches nothing')
  // A spec still at the old name keeps its own reviews.
  const kept = item({ key: 'spec:agent-a-y', specFile: 'tasks/agent-a-y.md' })
  assert.deepEqual((await cardDetail(kept, [...all, kept], { repoRoot: null, runs: [], agents, renamed: { 'agent-a': 'bagus' } })).reviewTasks?.map((entry) => entry.key), ['spec:agent-archive-review-y'])
})

test("Send back with the review's note, read from board.item's review through its latest round, is the board's automatic note", async () => {
  const findings = { outcome: 'succeeded', subject: 'Request changes: the header wraps', body: '1. Wrap it.\n2. Test it.', filesModified: [] }
  const card = item({ key: 'spec:agent-a-x', specFile: 'tasks/agent-a-x.md', taskId: 't1', rounds: [round(1, 'Agent A: X', '')] })
  const review = item({ key: 'spec:agent-archive-review-x', persona: 'agent-archive', reviews: 'tasks/agent-a-x.md', reviewRound: 1, taskId: 't1', report: findings, rounds: [{ ...round(1, 'Agent Archive: review X', ''), report: findings }] })
  const shown = (await cardDetail(card, [card, review], { repoRoot: null, runs: [], agents })).reviewTasks?.[0]
  assert.ok(shown)
  assert.equal(shown.report?.body, '', "the review's own copy has no body")
  const report = roundsOf(shown).at(-1)?.report ?? shown.report
  const automatic = reviewHandbackNote({ reviewer: 'Agent Archive', round: 1, subject: review.report?.subject, body: review.report?.body })
  assert.equal(reviewHandbackNote({ reviewer: 'Agent Archive', round: 1, subject: report?.subject, body: report?.body }), automatic)
  assert.match(automatic, /1\. Wrap it\.\n2\. Test it\./)
})

test('board.item sends each report body once and refuses an answer too large for Orca with a clear message', async () => {
  const report = (body: string) => ({ outcome: 'succeeded', subject: 'Done', body, filesModified: ['a.ts'] })
  const withReport = (n: number, body: string): TaskRound => ({ ...round(n, 'Agent A: X', '2026-11-09T08:00:00Z'), report: report(body) })
  const card = item({ key: 'spec:agent-a-x', specFile: 'tasks/agent-a-x.md', taskId: 't2', report: report('latest'), rounds: [withReport(1, 'first'), withReport(2, 'latest')] })
  const review = item({ key: 'spec:agent-archive-review-x', persona: 'agent-archive', reviews: 'tasks/agent-a-x.md', reviewRound: 1, taskId: 't1', report: report('review'), rounds: [withReport(1, 'review')] })
  const detail = await cardDetail(card, [card, review], { repoRoot: null, runs: [], agents })
  assert.deepEqual([detail.report?.subject, detail.report?.body], ['Done', ''], 'the latest round holds the body')
  assert.deepEqual(detail.rounds?.map((entry) => entry.report?.body), ['first', 'latest'])
  assert.deepEqual([detail.reviewTasks?.[0].report?.body, detail.reviewTasks?.[0].rounds?.[0].report?.body], ['', 'review'])

  // A card whose latest round is not its task keeps its own report.
  const older = await cardDetail({ ...card, taskId: 't9' }, [], { repoRoot: null, runs: [], agents })
  assert.equal(older.report?.body, 'latest')

  checkDetailSize({ item: detail })
  assert.throws(() => checkDetailSize({ item: { ...detail, brief: 'x'.repeat(2_000) } }, 1_000), /too large to show .*Orca passes at most 1 MiB/)
})

test("a card's task IDs: every round of its work and of its reviews, a review linked by its agent's old ID, and the board's recorded starts", () => {
  // Agent Archive became Agent B; a review started before that keeps **Reviews:** tasks/agent-archive-x.md.
  const card = item({ key: 'spec:agent-b-x', persona: 'agent-b', specFile: 'tasks/agent-b-x.md', taskId: 't_w2', olderTaskIds: ['t_w1'] })
  const review = item({ key: 'spec:agent-a-review-x', persona: 'agent-a', specFile: 'tasks/agent-a-review-x.md', reviews: 'tasks/agent-archive-x.md', reviewRound: 1, taskId: 't_r1' })
  const other = item({ key: 'spec:agent-a-review-y', persona: 'agent-a', specFile: 'tasks/agent-a-review-y.md', reviews: 'tasks/agent-b-y.md', reviewRound: 1, taskId: 't_other' })
  const runs: RecordedRun[] = [{ ...run('t_w3', 'agent-b'), key: 'spec:agent-b-x' }, { ...run('t_y', 'agent-b'), key: 'spec:agent-b-y' }]
  const all = [card, review, other]
  assert.deepEqual(cardTaskIds(card, all, runs, { 'agent-archive': 'agent-b' }), ['t_w2', 't_w1', 't_r1', 't_w3'])
  assert.deepEqual(cardTaskIds(card, all, runs), ['t_w2', 't_w1', 't_w3'], 'without the map the old link reaches nothing')
})

test("the runs a card's cleanup waits for: each of its triages that runs and each run on an answer not settled, never a triage that ended or another card's", () => {
  const card = item({ key: 'spec:a-x', column: 'Done', persona: 'a', specFile: 'tasks/a-x.md', taskId: 't_w1' })
  const triage = (patch: Partial<BoardItem> = {}) => item({ key: 'spec:lea-triage-x-r1', persona: 'lea', taskId: 't_t', triages: 'tasks/a-x.md', triageRound: 1, status: 'dispatched', ...patch })
  const answering = (n: number, lead = 'lea', run: QuestionRecord['run'] = { key: `spec:${lead}-answer-x-q${n}`, taskId: null, lead, at: '' }): QuestionRecord => ({
    card: card.key, title: 'x', spec: card.specFile, n, thing: 't', text: 'q', recommends: null, outcome: 'ready-for-human', line: '', triage: 'spec:lea-triage-x-r1', triageTask: 't_t', round: 1, lead,
    askedAt: '', status: 'answered', answer: { text: 'a', relayedBy: null, at: '' }, run, acted: null, closed: null
  })
  const holds = (triages: BoardItem[], questions: QuestionRecord[] = []) => cleanupHolds(card, [card, ...triages], questions)

  assert.deepEqual(holds([triage()]), [{ kind: 'triage', lead: 'lea', taskId: 't_t', round: 1 }])
  assert.deepEqual(holds([triage({ status: 'blocked' })]), holds([triage()]), 'a gate pending is not an end')
  assert.deepEqual(holds([triage({ status: 'pending' })]), holds([triage()]), 'queued in Orca: it will run')
  for (const ended of [{ status: 'completed' }, { status: 'failed' }, { status: 'blocked', workerEnded: true }, { status: null }]) assert.deepEqual(holds([triage(ended)]), [], JSON.stringify(ended))
  assert.deepEqual(holds([triage({ triages: 'tasks/other.md' })]), [], "another card's triage")
  assert.deepEqual(holds([triage({ triageRound: 2, key: 'spec:lea-triage-x-r2' }), triage({ status: 'completed' })]).map((hold) => hold.kind === 'triage' && hold.round), [2])

  assert.deepEqual(holds([], [answering(2)]), [{ kind: 'answer', lead: 'lea', taskId: null, question: 2 }])
  assert.deepEqual(holds([], [answering(1, 'lea', null)]), [], 'an answer whose run has not started is no run')
  assert.deepEqual(holds([triage()], [answering(1)]), [...holds([triage()]), ...holds([], [answering(1)])])
  assert.deepEqual(holds([]), [])

  const name = (id: string) => ({ lea: 'Lead', max: 'Other' })[id as 'lea'] ?? id
  const one = "Stop in the card's details on the board ends this run and cleans up now. Anything this run has not written yet is lost."
  const several = "Stop in the card's details on the board ends these runs and cleans up now. Anything these runs have not written yet is lost."
  assert.equal(cleanupWaitText(holds([triage({ triageRound: 2 })]), name), `The cleanup waits: Lead's triage of round 2 is still running. It runs by itself once Lead reports. ${one}`)
  assert.equal(cleanupWaitText(holds([], [answering(3)]), name), `The cleanup waits: Lead is still acting on your answer to question 3. It runs by itself once Lead reports. ${one}`)
  assert.equal(
    cleanupWaitText(holds([triage()], [answering(1)]), name),
    `The cleanup waits: Lead's triage of round 1 is still running and Lead is still acting on your answer to question 1. It runs by itself once Lead reports. ${several}`
  )
  // Runs of two leads: the sentence names both, speaks of the runs, and never of "the lead".
  const both = cleanupWaitText(holds([triage()], [answering(1, 'max')]), name)
  assert.equal(
    both,
    `The cleanup waits: Lead's triage of round 1 is still running and Other is still acting on your answer to question 1. It runs by itself once Lead and Other report. ${several}`
  )
  assert.ok(!both.includes('the lead'), both)
  assert.equal(both.match(/these runs/g)?.length, 2, both)
})

function git(cwd: string, args: string[], at?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (at) Object.assign(env, { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at })
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, env, encoding: 'utf8' }).trim()
}

test('a report file is read as UTF-8, cut above the limit with a note, and missing when it is gone; the board never writes there', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-report-'))
  return runWithCleanup(async () => {
    const small = join(dir, 'small.md')
    writeFileSync(small, '﻿# Review\n\nVerdict: approve. Ünïcödé.\n', 'utf8')
    assert.deepEqual(await readReportFile(small), { text: '# Review\n\nVerdict: approve. Ünïcödé.\n', missing: false, cut: false })

    // A cut inside a two-byte character drops its broken half; the note says how much was kept.
    const big = join(dir, 'big.md')
    writeFileSync(big, `${'a'.repeat(9)}é${'b'.repeat(4000)}`, 'utf8')
    const cut = await readReportFile(big, 10)
    assert.deepEqual([cut.missing, cut.cut], [false, true])
    assert.ok(cut.text?.startsWith(`${'a'.repeat(9)}\n\n---\n\n*The board kept the first 0 KB of this report; the file had 4 KB.*`), cut.text ?? '')
    assert.equal(readFileSync(big, 'utf8').length, 4010, 'the file is only read')
    assert.equal(REPORT_FILE_LIMIT, 200 * 1024)

    assert.deepEqual(await readReportFile(join(dir, 'gone.md')), { text: null, missing: true, cut: false })
  }, () => removeTempFolder(dir))
})

test("in a temporary repository, the card's history keeps each round's full report and pick, and each review's, through a later commit save and after the branch is deleted", async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-history-'))
  const scratch = mkdtempSync(join(tmpdir(), 'orchestra-scratch-'))
  const team = join(repo, '.orca-team')
  mkdirSync(team)
  return runWithCleanup(async () => {
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, '.gitignore'), '.orca-team/\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'Base'], '2026-11-09T07:00:00Z')
    git(repo, ['checkout', '-q', '-b', 'orchestra/agent-a-x'])
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    git(repo, ['add', 'a.txt'])
    git(repo, ['commit', '-q', '-m', 'feat: x'], '2026-11-09T08:30:00Z')
    git(repo, ['checkout', '-q', 'main'])

    const rounds: TaskRound[] = [{ ...round(1, 'Agent A: X', '2026-11-09T08:00:00Z'), completedAt: '2026-11-09T09:00:00Z' }]
    const card = item({ key: 'spec:agent-a-x', specFile: 'tasks/agent-a-x.md', branch: 'orchestra/agent-a-x', taskId: 't1', rounds })
    const review = item({ key: 'spec:agent-archive-review-x', persona: 'agent-archive', specFile: 'tasks/agent-archive-review-x.md', reviews: 'tasks/agent-a-x.md', reviewRound: 1, taskId: 'r1', createdAt: '2026-11-09T09:01:00Z', rounds: [{ ...round(1, 'Agent Archive: Review — X', '2026-11-09T09:01:00Z'), taskId: 'r1' }] })
    const all = [card, review]
    const work = join(scratch, 'report.md')
    const findings = join(scratch, 'review.md')
    writeFileSync(work, '# Done\n\nEverything.\n')
    writeFileSync(findings, '# Review\n\n| Severity | Finding |\n|---|---|\n| low | a name |\n')

    // The start's pick, the report and the review land at once: none overwrites another.
    const jev = { agent: 'agent-a', how: { by: 'jev' as const, probability: 0.91, anyFits: 0.95 }, at: '2026-11-09T08:00:00Z' }
    const line = { agent: 'agent-archive', how: { by: 'line' as const, line: 'Reviewer' as const }, at: '2026-11-09T09:01:00Z' }
    await Promise.all([
      recordPick(team, card.key, { kind: 'work', round: 1, taskId: 't1' }, jev),
      saveFullReport(team, card.key, { kind: 'work', round: 1, taskId: 't1' }, work, null),
      recordPick(team, card.key, { kind: 'review', key: review.key, round: 1, taskId: 'r1' }, line),
      saveFullReport(team, card.key, { kind: 'review', key: review.key, round: 1, taskId: 'r1' }, findings, null)
    ])
    // Saving the round's commits keeps them, as a cleanup does just before it deletes the branch.
    await saveCardHistory(team, card, { repoRoot: repo, branch: 'orchestra/agent-a-x' })
    const saved = await readCardHistory(team, card.key)
    assert.deepEqual(saved?.rounds.map((entry) => [entry.taskId, entry.commits.map((commit) => commit.subject), entry.picked?.how.by, entry.report?.text]), [['t1', ['feat: x'], 'jev', '# Done\n\nEverything.\n']])
    assert.deepEqual(saved?.linked?.map((entry) => [entry.kind, entry.key, entry.round, entry.taskId, entry.picked?.agent, entry.report?.missing]), [['review', review.key, 1, 'r1', 'agent-archive', false]])

    // The agents' folders are cleaned and the branch is deleted (Merged, then the cleanup).
    removeTempFolder(scratch)
    git(repo, ['branch', '-q', '-D', 'orchestra/agent-a-x'])
    const history = await readCardHistory(team, card.key)
    assert.equal(savedReport(history, 't1')?.text, '# Done\n\nEverything.\n')
    assert.match(savedReport(history, 'r1')?.text ?? '', /\| low \| a name \|/)
    const detail = await cardDetail(card, all, { repoRoot: repo, teamFolder: team, runs: [], agents })
    assert.deepEqual(detail.rounds?.map((entry) => [entry.commits?.map((commit) => commit.subject), entry.picked?.how, entry.fullReport?.missing]), [[['feat: x'], jev.how, false]])
    assert.equal((detail.rounds?.[0].fullReport as Record<string, unknown>).text, undefined, 'the details send no report text')
    assert.deepEqual([detail.reviewTasks?.[0].rounds?.[0].picked?.how, detail.reviewTasks?.[0].rounds?.[0].fullReport?.missing], [line.how, false])
    // A review opened alone reads the history of the card it belongs to.
    const alone = await cardDetail(review, all, { repoRoot: repo, teamFolder: team, runs: [], agents })
    assert.equal(alone.rounds?.[0].fullReport?.path, findings)
    // History says how each was picked.
    const steps = historySteps(detail, agents)
    assert.equal(steps.find((step) => step.title === 'Started')?.by, 'Agent A · Jev 0.91, anyone fits 0.95')
    assert.equal(steps.find((step) => step.title.startsWith('Review started'))?.by, 'Agent Archive · Reviewer line')
  }, () => removeTempFolder(repo), () => removeTempFolder(scratch))
})

test("a relative report path is read in the task's worktree; with none, the history says the path was not absolute", async () => {
  const team = mkdtempSync(join(tmpdir(), 'orchestra-relative-'))
  return runWithCleanup(async () => {
    const worktree = join(team, 'wt')
    mkdirSync(join(worktree, 'notes'), { recursive: true })
    writeFileSync(join(worktree, 'notes', 'r.md'), '# R\n')
    assert.equal(reportFilePath('notes/r.md', worktree), join(worktree, 'notes', 'r.md'))
    assert.equal(reportFilePath('notes/r.md', null), null)
    assert.equal(reportFilePath(join(team, 'x.md'), worktree), join(team, 'x.md'), 'an absolute path stays')
    const read = await saveFullReport(team, 'spec:agent-a-x', { kind: 'work', round: 1, taskId: 't1' }, 'notes/r.md', worktree)
    assert.deepEqual([read.text, read.missing, read.relative, read.path], ['# R\n', false, undefined, join(worktree, 'notes', 'r.md')])
    const unread = await saveFullReport(team, 'spec:agent-a-x', { kind: 'work', round: 2, taskId: 't2' }, 'notes/r.md', null)
    assert.deepEqual([unread.text, unread.missing, unread.relative, unread.path], [null, true, true, 'notes/r.md'])
    assert.equal(savedReport(await readCardHistory(team, 'spec:agent-a-x'), 't2')?.relative, true)
  }, () => removeTempFolder(team))
})

test("an assign's pick waits in the history until the start, follows the spec's rename, and is forgotten when the card is unassigned", async () => {
  const team = mkdtempSync(join(tmpdir(), 'orchestra-assign-'))
  return runWithCleanup(async () => {
    const picked = { agent: 'agent-a', how: { by: 'person' as const }, at: '2026-11-09T08:00:00Z' }
    await recordAssignment(team, 'spec:unassigned-x', picked)
    await moveCardHistory(team, 'spec:unassigned-x', 'spec:agent-a-x')
    assert.equal(existsSync(join(team, 'state', 'history', 'unassigned-x.json')), false)
    assert.deepEqual((await readCardHistory(team, 'spec:agent-a-x'))?.assigned, picked)
    await recordAssignment(team, 'spec:agent-a-x', null)
    assert.equal((await readCardHistory(team, 'spec:agent-a-x'))?.assigned, undefined)
    await assert.rejects(() => recordAssignment(team, 'inline:x', picked), /not a spec card/)
  }, () => removeTempFolder(team))
})

// A card's history with a pick, a round's commits, a saved full report, a Merge section and a triage's items.
const seedCardHistory = (team: string) => {
  const key = 'spec:agent-a-x'
  const file = join(team, 'state', 'history', 'agent-a-x.json')
  const picked = { agent: 'agent-a', how: { by: 'jev', probability: 0.91, anyFits: 0.95 }, at: '2026-11-09T08:00:00Z' }
  const text = `${JSON.stringify({
    version: 1,
    savedAt: '2026-11-09T09:00:00.000Z',
    branch: 'orchestra/agent-a-x',
    rounds: [{
      round: 1,
      taskId: 't1',
      commits: [{ hash: 'abc1234', subject: 'feat: x', committedAt: '2026-11-09T08:30:00Z', files: [] }],
      picked,
      report: { path: '/reports/x.md', savedAt: '2026-11-09T08:40:00.000Z', missing: false, cut: false, text: '# Done\n' }
    }],
    linked: [{ kind: 'triage', key: 'spec:lead-triage-x', round: 1, taskId: 'tt', items: [{ n: 1, names: ['agent-a'] }] }],
    landing: {
      key, phase: 'merged', base: 'main', branch: 'orchestra/agent-a-x',
      commit: { hash: 'abc1234', subject: 'feat: x', body: '', count: 1 }, totals: null, steps: [], conflicts: [], message: null,
      merge: { hash: 'def5678', at: '2026-11-09T09:00:00Z' }, cleanup: null, cleanupLeft: false, resolver: null, updatedAt: '2026-11-09T09:00:00Z'
    }
  }, null, 2)}\n`
  mkdirSync(join(team, 'state', 'history'), { recursive: true })
  writeFileSync(file, text)
  return { key, file, text }
}

const failure = (code: string) => Object.assign(new Error(`${code}: refused for a moment`), { code })
const pickOf = (agent: string) => ({ agent, how: { by: 'person' as const }, at: '2026-11-10T08:00:00Z' })

test("a history write whose read fails throws with the history file and the read's error, and keeps the whole history", async () => {
  const team = mkdtempSync(join(tmpdir(), 'orchestra-history-eio-'))
  return runWithCleanup(async () => {
    const { key, file, text } = seedCardHistory(team)
    let calls = 0
    setReadHistoryFileForTests(async () => {
      calls += 1
      throw failure('EIO')
    })
    try {
      await assert.rejects(() => recordPick(team, key, { kind: 'work', round: 2, taskId: 't2' }, pickOf('agent-a')), (error: unknown) => error instanceof Error && error.message.includes(file) && error.message.includes('EIO'))
    } finally {
      setReadHistoryFileForTests()
    }
    assert.equal(calls, 1, 'a read that fails with EIO is not tried again')
    assert.equal(readFileSync(file, 'utf8'), text, 'the file is the one it was')
  }, () => removeTempFolder(team))
})

test("a history write whose read Windows refuses once reads again and applies the change to the whole history", async () => {
  const team = mkdtempSync(join(tmpdir(), 'orchestra-history-busy-once-'))
  return runWithCleanup(async () => {
    const { key, file } = seedCardHistory(team)
    let calls = 0
    setReadHistoryFileForTests(async (path) => {
      calls += 1
      if (calls === 1) throw failure('EBUSY')
      return readFileSync(path, 'utf8')
    })
    try {
      await recordPick(team, key, { kind: 'work', round: 2, taskId: 't2' }, pickOf('dewi-lestari'))
    } finally {
      setReadHistoryFileForTests()
    }
    assert.equal(calls, 2)
    const saved = await readCardHistory(team, key)
    assert.deepEqual(saved?.rounds.map((entry) => [entry.round, entry.taskId, entry.picked?.agent]), [[1, 't1', 'agent-a'], [2, 't2', 'dewi-lestari']])
    assert.deepEqual([saved?.rounds[0].commits.map((commit) => commit.subject), saved?.rounds[0].report?.text], [['feat: x'], '# Done\n'])
    assert.deepEqual([saved?.linked?.[0].kind, saved?.linked?.[0].items], ['triage', [{ n: 1, names: ['agent-a'] }]])
    assert.deepEqual([saved?.landing?.phase, saved?.landing?.merge?.hash], ['merged', 'def5678'])
  }, () => removeTempFolder(team))
})

test("a history write whose read Windows refuses every try throws after the shared waits, and the file stays as it was", async () => {
  const team = mkdtempSync(join(tmpdir(), 'orchestra-history-busy-always-'))
  return runWithCleanup(async () => {
    const { key, file, text } = seedCardHistory(team)
    let calls = 0
    setReadHistoryFileForTests(async () => {
      calls += 1
      throw failure('EBUSY')
    })
    try {
      await assert.rejects(() => recordPick(team, key, { kind: 'work', round: 2, taskId: 't2' }, pickOf('agent-a')), (error: unknown) => error instanceof Error && error.message.includes(file) && error.message.includes('EBUSY'))
    } finally {
      setReadHistoryFileForTests()
    }
    assert.equal(calls, 6, 'five waits and a last try, as writeWhole\'s rename')
    assert.equal(readFileSync(file, 'utf8'), text)
  }, () => removeTempFolder(team))
})

test('a reader still takes a failed read as no history', async () => {
  const team = mkdtempSync(join(tmpdir(), 'orchestra-history-reader-'))
  return runWithCleanup(async () => {
    assert.equal(await readCardHistory(team, 'spec:agent-a-x'), null, 'no file')
    const { key, file } = seedCardHistory(team)
    writeFileSync(file, 'not json')
    assert.equal(await readCardHistory(team, key), null, 'not JSON')
    writeFileSync(file, JSON.stringify({ version: 2, rounds: [] }))
    assert.equal(await readCardHistory(team, key), null, 'not a version 1 history')
  }, () => removeTempFolder(team))
})

test('a read that fails other than ENOENT is no history to a reader, and a write throws with the file and the error', async () => {
  const team = mkdtempSync(join(tmpdir(), 'orchestra-history-eisdir-'))
  return runWithCleanup(async () => {
    const key = 'spec:agent-a-x'
    const file = join(team, 'state', 'history', 'agent-a-x.json')
    mkdirSync(file, { recursive: true })
    assert.equal(await readCardHistory(team, key), null, 'EISDIR')
    await assert.rejects(() => recordPick(team, key, { kind: 'work', round: 1, taskId: 't1' }, pickOf('agent-a')), (error: unknown) => error instanceof Error && error.message.includes(file) && error.message.includes('EISDIR'))
  }, () => removeTempFolder(team))
})

// A lead's triage of a parent card and the follow-ups it wrote: the Why lines, the other outcomes and removed tasks.
const PARENT = item({ key: 'spec:agent-a-ship-it', title: 'Ship it', specFile: 'tasks/agent-a-ship-it.md', column: 'Done', state: 'merged', taskId: 'task_1' })
const triageReport = (body: string) => ({ outcome: 'succeeded', subject: 'Triaged', body, filesModified: [] })
const TRIAGE_BODY = [
  '- [ready-for-agent] Retry on timeout — the upload hangs on slow links — task: Retry the upload',
  '- [ready-for-agent] Retry on a lost connection — it fails the same way — task: Retry the upload',
  '- [ready-for-agent] Drop the cache — task: Drop the cache',
  '- [ready-for-human] Which base? — the spec names two',
  '- [needs-info] Is the log kept? — nobody said',
  '- [wontfix] Rewrite the parser — not worth it'
].join('\n')
const triageOf = (patch: Partial<BoardItem> = {}) =>
  item({ key: 'spec:lead-triage-ship-it', title: 'Triage — Ship it', persona: 'lead', specFile: 'tasks/lead-triage-ship-it.md', triages: 'tasks/agent-a-ship-it.md', triageRound: 1, taskId: 'task_t', status: 'completed', column: 'Done', report: triageReport(TRIAGE_BODY), ...patch })
const secondTriage = (patch: Partial<BoardItem>) =>
  triageOf({ key: 'spec:triage-r2', specFile: 'tasks/triage-r2.md', triageRound: 2, taskId: 'task_t2', ...patch })
const followUpCard = (title: string, patch: Partial<BoardItem> = {}) =>
  item({ key: `spec:agent-a-${title.toLowerCase().replace(/ /g, '-')}`, title, specFile: `tasks/agent-a-${title.toLowerCase().replace(/ /g, '-')}.md`, column: 'Backlog', state: 'not-started', status: null, followUpOf: 'Ship it', followUpFrom: 'Lead (lead), through inbox/', ...patch })
// A lead that reported its triage as failed: Orca says failed and the report says so, with items still in its body.
const failedTriage = (patch: Partial<BoardItem> = {}) =>
  triageOf({ status: 'failed', report: { ...triageReport('- [ready-for-human] Which base? — the spec names two\n- [wontfix] Rewrite the parser — not worth it'), outcome: 'failed' }, ...patch })

/** A team folder whose history for PARENT keeps one triage, one only the history file holds (its card is gone). */
function keptTriageHistory(team: string): void {
  mkdirSync(join(team, 'state', 'history'), { recursive: true })
  const saved = {
    path: 'report.md',
    savedAt: '2026-11-10T10:00:00.000Z',
    missing: false,
    cut: false,
    text: '- [ready-for-agent] Retry on timeout — the upload hangs — task: Retry the upload\n- [wontfix] Rewrite it — no'
  }
  writeFileSync(join(team, 'state', 'history', 'agent-a-ship-it.json'), JSON.stringify({ version: 1, savedAt: '', rounds: [], linked: [{ kind: 'triage', key: 'spec:lead-triage-ship-it', round: 1, taskId: 'task_gone', report: saved }] }))
}

test("a follow-up's details quote each line of its parent's triage that names it, as Why lines; none when no line names it", async () => {
  const retry = followUpCard('Retry the upload')
  const other = followUpCard('Something else')
  const all = [PARENT, triageOf(), retry, other]
  const detail = await cardDetail(retry, all, { repoRoot: null, runs: [], agents })
  assert.deepEqual(detail.followUpWhy, [
    { item: 'Retry on timeout', reason: 'the upload hangs on slow links' },
    { item: 'Retry on a lost connection', reason: 'it fails the same way' }
  ])
  assert.deepEqual((await cardDetail(other, all, { repoRoot: null, runs: [], agents })).followUpWhy, [], 'no line names it: no Why line')
  assert.deepEqual((await cardDetail(followUpCard('Drop the cache'), all, { repoRoot: null, runs: [], agents })).followUpWhy, [{ item: 'Drop the cache', reason: '' }], 'a line with no reason')
  assert.deepEqual((await cardDetail(retry, [retry], { repoRoot: null, runs: [], agents })).followUpWhy, [], 'its parent is not on the board')
})

test("a follow-up's Why line also comes from a triage that only its parent's history file kept", async () => {
  const team = mkdtempSync(join(tmpdir(), 'orchestra-why-'))
  return runWithCleanup(async () => {
    keptTriageHistory(team)
    const retry = followUpCard('Retry the upload')
    const context = { repoRoot: null, teamFolder: team, runs: [], agents }
    const detail = await cardDetail(retry, [PARENT, retry], context)
    assert.deepEqual(detail.followUpWhy, [{ item: 'Retry on timeout', reason: 'the upload hangs' }])

    const latest = secondTriage({ report: triageReport('- [ready-for-agent] Retry on disconnect — the upload stops — task: Retry the upload\n- [needs-info] Which base?') })
    assert.deepEqual((await cardDetail(retry, [PARENT, latest, retry], context)).followUpWhy, [
      { item: 'Retry on timeout', reason: 'the upload hangs' },
      { item: 'Retry on disconnect', reason: 'the upload stops' }
    ])
    // The triage card is still on the board with an empty Orca report: the full report the history kept for its task.
    const kept = triageOf({ taskId: 'task_gone', report: triageReport('Triaged.') })
    assert.deepEqual((await cardDetail(retry, [PARENT, kept, retry], { repoRoot: null, teamFolder: team, runs: [], agents })).followUpWhy, [
      { item: 'Retry on timeout', reason: 'the upload hangs' }
    ])
  }, () => removeTempFolder(team))
})

test("a follow-up's Why line still comes from a triage reported as failed", async () => {
  const retry = followUpCard('Retry the upload')
  const failed = failedTriage({ report: triageReport('- [ready-for-human] Which base? — the spec names two\n- [ready-for-agent] Retry on timeout — the upload hangs — task: Retry the upload') })
  assert.deepEqual((await cardDetail(retry, [PARENT, failed, retry], { repoRoot: null, runs: [], agents })).followUpWhy, [{ item: 'Retry on timeout', reason: 'the upload hangs' }])
})

test("the Also line counts a triage that only the card's history file kept, alone and with a second triage on the board", async () => {
  const team = mkdtempSync(join(tmpdir(), 'orchestra-also-'))
  return runWithCleanup(async () => {
    keptTriageHistory(team)
    const retry = followUpCard('Retry the upload')
    const context = { repoRoot: null, teamFolder: team, runs: [], agents }
    const parent = await cardDetail(PARENT, [PARENT, retry], context)
    assert.deepEqual(parent.triageCounts, { questions: 0, wontfix: 1 })
    assert.equal(alsoLine(parent.triageCounts), 'Also: 1 wontfix → History')

    const latest = secondTriage({ report: triageReport('- [ready-for-agent] Retry on disconnect — the upload stops — task: Retry the upload\n- [needs-info] Which base?') })
    const mixed = [PARENT, latest, retry]
    assert.equal(alsoLine((await cardDetail(PARENT, mixed, context)).triageCounts), 'Also: 1 question for you · 1 wontfix → History')
    // The triage card is still on the board with an empty Orca report: the full report the history kept for its task.
    const kept = triageOf({ taskId: 'task_gone', report: triageReport('Triaged.') })
    assert.deepEqual((await cardDetail(PARENT, [PARENT, kept, retry], context)).triageCounts, { questions: 0, wontfix: 1 })
  }, () => removeTempFolder(team))
})

test('the Also line counts nothing of a triage reported as failed, though its report lists a question and a wontfix item', async () => {
  const detail = await cardDetail(PARENT, [PARENT, failedTriage()], { repoRoot: null, runs: [], agents })
  assert.deepEqual(detail.triageCounts, { questions: 0, wontfix: 0 })
  assert.equal(alsoLine(detail.triageCounts), null)
})

test('the Also line counts nothing of a triage blocked with its worker ended, but a gate still pending counts', async () => {
  const context = { repoRoot: null, runs: [], agents }
  const stopped = await cardDetail(PARENT, [PARENT, failedTriage({ status: 'blocked', workerEnded: true })], context)
  assert.deepEqual(stopped.triageCounts, { questions: 0, wontfix: 0 })
  assert.equal(alsoLine(stopped.triageCounts), null)
  const gated = await cardDetail(PARENT, [PARENT, failedTriage({ status: 'blocked', workerEnded: false })], context)
  assert.deepEqual(gated.triageCounts, { questions: 1, wontfix: 1 }, 'a gate pending is not an end')
})

test('the Also line counts a completed triage over an earlier failed one that listed the same wontfix item', async () => {
  const failed = failedTriage({ report: triageReport('- [wontfix] Rewrite the parser — not worth it') })
  const completed = secondTriage({ report: triageReport('- [wontfix] Rewrite the parser — not worth it\n- [needs-info] Is the log kept?') })
  const detail = await cardDetail(PARENT, [PARENT, failed, completed], { repoRoot: null, runs: [], agents })
  assert.deepEqual(detail.triageCounts, { questions: 1, wontfix: 1 })
  assert.equal(alsoLine(detail.triageCounts), 'Also: 1 question for you · 1 wontfix → History')
})

test('the Also line counts a repeated question once across triages', async () => {
  const first = triageOf({ report: triageReport('- [ready-for-human] Pick a base — Which base should we use?') })
  const latest = secondTriage({ report: triageReport('- [needs-info]    WHICH  BASE should we USE?\n- [needs-info] Is the log kept?') })
  const detail = await cardDetail(PARENT, [PARENT, first, latest], { repoRoot: null, runs: [], agents })
  assert.deepEqual(detail.triageCounts, { questions: 2, wontfix: 0 })
  assert.equal(alsoLine(detail.triageCounts), 'Also: 2 questions for you → History')
})

test('the Also line keeps earlier outcomes while a later triage runs and adds its wontfix when it reports', async () => {
  const first = triageOf({ report: triageReport('- [needs-info] Which base?\n- [wontfix] Rewrite the parser') })
  const running = secondTriage({ status: 'dispatched', report: null })
  const context = { repoRoot: null, runs: [], agents }
  const during = await cardDetail(PARENT, [PARENT, first, running], context)
  assert.deepEqual(during.triageCounts, { questions: 1, wontfix: 1 })
  const latest = secondTriage({ report: triageReport('- [wontfix] Replace the cache') })
  const after = await cardDetail(PARENT, [PARENT, first, latest], context)
  assert.equal(alsoLine(after.triageCounts), 'Also: 1 question for you · 2 wontfix → History')
})

test("a parent's details count its triage's questions and wontfix items, list the cards it wrote, and the removed ones with their out-of-scope file", async () => {
  const retry = followUpCard('Retry the upload', { column: 'In Progress', state: 'working', taskId: 'task_r' })
  const all = [PARENT, triageOf(), retry]
  const removed = [
    { key: 'spec:agent-a-drop-the-cache', title: 'Drop the cache', specFile: 'tasks/agent-a-drop-the-cache.md', taskIds: [], removedAt: '2026-11-11T10:00:00.000Z', outOfScope: 'out-of-scope/drop-the-cache.md' },
    { key: 'spec:agent-a-other', title: 'Other', specFile: 'tasks/agent-a-other.md', taskIds: [], removedAt: '2026-11-11T10:00:00.000Z' }
  ]
  const detail = await cardDetail(PARENT, all, { repoRoot: null, runs: [], agents, removed })
  assert.deepEqual(detail.triageCounts, { questions: 2, wontfix: 1 }, 'ready-for-human and needs-info are questions')
  assert.deepEqual(detail.followUps?.map((card) => card.key), ['spec:agent-a-retry-the-upload'])
  assert.deepEqual(detail.removedFollowUps, [{ title: 'Drop the cache', outOfScope: 'out-of-scope/drop-the-cache.md' }], 'only a removed task its triage wrote')
  assert.equal((await cardDetail(PARENT, [PARENT], { repoRoot: null, runs: [], agents })).triageCounts, null, 'a card with no triage')
})
