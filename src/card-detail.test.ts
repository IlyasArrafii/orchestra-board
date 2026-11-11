import { assert, test } from 'orca/testing'
import { cardDetail, cardTaskIds, checkDetailSize, roundLaunch, roundPersona } from './card-detail'
import type { GitRunner } from './git-history'
import type { Agent, BoardItem, TaskRound } from './protocol'
import type { RecordedRun } from './task-actions'
import { reviewHandbackNote, roundsOf } from './shared/model'

const agent = (id: string, name: string): Agent => ({ id, name, role: 'Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000', note: '' })
const agents = [agent('bagas', 'Bagas'), agent('dewi-lestari', 'Dewi Lestari'), agent('rizki', 'Rizki')]

function item(patch: Partial<BoardItem> & { key: string }): BoardItem {
  return {
    column: 'Under Review', state: 'not-reviewed', label: '', priority: 'P2', persona: 'bagas', name: patch.key, title: patch.key, specFile: null, specModified: null,
    taskId: null, olderTaskIds: [], runId: null, runObjective: null, status: 'completed', deps: [], createdAt: null, completedAt: null, time: '', report: null,
    review: null, proposedAssignee: null, proposedReviewer: null, dependsOn: [], waitingFor: [], branch: null, reviews: null, reviewRound: null, reviewer: null,
    ...patch
  }
}

const round = (n: number, title: string, createdAt: string): TaskRound => ({ round: n, taskId: `t${n}`, title, status: 'completed', createdAt, completedAt: null, report: null })
const run = (taskId: string, agentId: string): RecordedRun => ({ runId: 'r', taskId, dispatchId: '', key: 'spec:x', agent: agentId, kind: 'work', startedAt: '' })

test("a round's agent: the board's run record, else the agent its Orca title names, else the card's", () => {
  assert.equal(roundPersona(round(1, 'Bagas: x', ''), [run('t1', 'rizki')], agents, 'bagas'), 'rizki')
  assert.equal(roundPersona(round(1, 'Dewi Lestari: x', ''), [], agents, 'bagas'), 'dewi-lestari')
  assert.equal(roundPersona(round(1, 'Somebody: x', ''), [], agents, 'bagas'), 'bagas')
  assert.equal(roundPersona(round(1, 'no prefix', ''), [], agents, 'bagas'), 'bagas')
})

test('a round shows the model and effort its run record kept; an older record or no record shows none', async () => {
  const kept: RecordedRun = { ...run('t1', 'bagas'), model: 'claude-opus-5-5', effort: 'high' }
  assert.deepEqual(roundLaunch(round(1, 'Bagas: x', ''), [kept]), { model: 'claude-opus-5-5', effort: 'high' })
  assert.deepEqual(roundLaunch(round(1, 'Bagas: x', ''), [{ ...run('t1', 'bagas'), model: null, effort: null }]), { model: null, effort: null })
  assert.deepEqual(roundLaunch(round(1, 'Bagas: x', ''), [run('t1', 'bagas')]), {}, 'a record from before the board kept them')
  assert.deepEqual(roundLaunch(round(1, 'Bagas: x', ''), []), {})
  const card = item({ key: 'spec:bagas-x', specFile: 'tasks/bagas-x.md', rounds: [round(1, 'Bagas: X', '')] })
  const review = item({ key: 'spec:rizki-review-x', persona: 'rizki', reviews: 'tasks/bagas-x.md', reviewRound: 1, rounds: [{ ...round(1, 'Rizki: Review — X', ''), taskId: 'r1' }] })
  const detail = await cardDetail(card, [card, review], { repoRoot: null, runs: [kept, { ...run('r1', 'rizki'), kind: 'review', model: 'gpt-6', effort: 'xhigh' }], agents })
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
    key: 'spec:bagas-x',
    specFile: 'tasks/bagas-x.md',
    branch: 'orchestra/bagas-x',
    rounds: [round(1, 'Bagas: X', '2026-11-09T08:00:00Z'), round(2, 'Bagas: X', '2026-11-09T10:00:00Z')]
  })
  const second = item({ key: 'spec:rizki-review-x-r2', persona: 'rizki', reviews: 'tasks/bagas-x.md', reviewRound: 2, rounds: [round(1, 'Rizki: Review — X', '2026-11-09T11:00:00Z')] })
  const first = item({ key: 'spec:rizki-review-x', persona: 'rizki', reviews: 'tasks/bagas-x.md', reviewRound: 1 })
  const other = item({ key: 'spec:rizki-review-y', persona: 'rizki', reviews: 'tasks/bagas-y.md', reviewRound: 1 })
  const detail = await cardDetail(card, [card, second, other, first], { repoRoot: 'C:/repo', runs: [], agents, git: fakeGit })

  assert.deepEqual(detail.rounds?.map((entry) => [entry.persona, entry.commits?.map((c) => c.hash)]), [['bagas', ['c1']], ['bagas', ['c2']]])
  assert.ok(calls.some((args) => args[0] === 'log' && args.includes('base..tip')), 'the log reads from the fork point to the tip')
  assert.deepEqual(detail.reviewTasks?.map((entry) => entry.key), ['spec:rizki-review-x', 'spec:rizki-review-x-r2'])
  assert.equal(detail.reviewTasks?.[1].rounds?.[0].persona, 'rizki')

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
  // Bagas became Bagus: tasks/bagas-x.md moved to tasks/bagus-x.md, the reviews in Orca kept their **Reviews:** line.
  const card = item({ key: 'spec:bagus-x', persona: 'bagus', specFile: 'tasks/bagus-x.md' })
  const review = (round: number) => item({ key: `spec:rizki-review-x-r${round}`, persona: 'rizki', specFile: `tasks/rizki-review-x-r${round}.md`, reviews: 'tasks/bagas-x.md', reviewRound: round })
  const other = item({ key: 'spec:rizki-review-y', persona: 'rizki', specFile: 'tasks/rizki-review-y.md', reviews: 'tasks/bagas-y.md', reviewRound: 1 })
  const all = [card, review(3), other, review(1), review(2)]
  const detail = await cardDetail(card, all, { repoRoot: null, runs: [], agents, renamed: { bagas: 'bagus' } })
  assert.deepEqual(detail.reviewTasks?.map((entry) => [entry.key, entry.reviewRound]), [['spec:rizki-review-x-r1', 1], ['spec:rizki-review-x-r2', 2], ['spec:rizki-review-x-r3', 3]])
  assert.deepEqual((await cardDetail(card, all, { repoRoot: null, runs: [], agents })).reviewTasks, [], 'without the map the old link reaches nothing')
  // A spec still at the old name keeps its own reviews.
  const kept = item({ key: 'spec:bagas-y', specFile: 'tasks/bagas-y.md' })
  assert.deepEqual((await cardDetail(kept, [...all, kept], { repoRoot: null, runs: [], agents, renamed: { bagas: 'bagus' } })).reviewTasks?.map((entry) => entry.key), ['spec:rizki-review-y'])
})

test("Send back with the review's note, read from board.item's review through its latest round, is the board's automatic note", async () => {
  const findings = { outcome: 'succeeded', subject: 'Request changes: the header wraps', body: '1. Wrap it.\n2. Test it.', filesModified: [] }
  const card = item({ key: 'spec:bagas-x', specFile: 'tasks/bagas-x.md', taskId: 't1', rounds: [round(1, 'Bagas: X', '')] })
  const review = item({ key: 'spec:rizki-review-x', persona: 'rizki', reviews: 'tasks/bagas-x.md', reviewRound: 1, taskId: 't1', report: findings, rounds: [{ ...round(1, 'Rizki: review X', ''), report: findings }] })
  const shown = (await cardDetail(card, [card, review], { repoRoot: null, runs: [], agents })).reviewTasks?.[0]
  assert.ok(shown)
  assert.equal(shown.report?.body, '', "the review's own copy has no body")
  const report = roundsOf(shown).at(-1)?.report ?? shown.report
  const automatic = reviewHandbackNote({ reviewer: 'Rizki', round: 1, subject: review.report?.subject, body: review.report?.body })
  assert.equal(reviewHandbackNote({ reviewer: 'Rizki', round: 1, subject: report?.subject, body: report?.body }), automatic)
  assert.match(automatic, /1\. Wrap it\.\n2\. Test it\./)
})

test('board.item sends each report body once and refuses an answer too large for Orca with a clear message', async () => {
  const report = (body: string) => ({ outcome: 'succeeded', subject: 'Done', body, filesModified: ['a.ts'] })
  const withReport = (n: number, body: string): TaskRound => ({ ...round(n, 'Bagas: X', '2026-11-09T08:00:00Z'), report: report(body) })
  const card = item({ key: 'spec:bagas-x', specFile: 'tasks/bagas-x.md', taskId: 't2', report: report('latest'), rounds: [withReport(1, 'first'), withReport(2, 'latest')] })
  const review = item({ key: 'spec:rizki-review-x', persona: 'rizki', reviews: 'tasks/bagas-x.md', reviewRound: 1, taskId: 't1', report: report('review'), rounds: [withReport(1, 'review')] })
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
  // Rizki became Tris; a review started before that keeps **Reviews:** tasks/rizki-x.md.
  const card = item({ key: 'spec:tris-x', persona: 'tris', specFile: 'tasks/tris-x.md', taskId: 't_w2', olderTaskIds: ['t_w1'] })
  const review = item({ key: 'spec:bagas-review-x', persona: 'bagas', specFile: 'tasks/bagas-review-x.md', reviews: 'tasks/rizki-x.md', reviewRound: 1, taskId: 't_r1' })
  const other = item({ key: 'spec:bagas-review-y', persona: 'bagas', specFile: 'tasks/bagas-review-y.md', reviews: 'tasks/tris-y.md', reviewRound: 1, taskId: 't_other' })
  const runs: RecordedRun[] = [{ ...run('t_w3', 'tris'), key: 'spec:tris-x' }, { ...run('t_y', 'tris'), key: 'spec:tris-y' }]
  const all = [card, review, other]
  assert.deepEqual(cardTaskIds(card, all, runs, { rizki: 'tris' }), ['t_w2', 't_w1', 't_r1', 't_w3'])
  assert.deepEqual(cardTaskIds(card, all, runs), ['t_w2', 't_w1', 't_w3'], 'without the map the old link reaches nothing')
})
