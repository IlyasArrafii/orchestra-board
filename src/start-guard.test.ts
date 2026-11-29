import { assert, test } from 'orca/testing'
import { earlierStart, orcaTime, RECENT_START_MS, tasksOfSpec, type StartCheck } from './start-guard'
import type { OrcaTaskRow, RecordedRun } from './task-actions'

const SPEC = '# Agent A\nYou build.\n\n---\n\n# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n'
const NOW = Date.parse('2026-11-09T06:30:00Z')

function run(over: Partial<RecordedRun>): RecordedRun {
  return { runId: 'run_board', taskId: 'task_1', dispatchId: 'ctx_1', key: 'spec:agent-a-build-the-api', agent: 'agent-a', kind: 'work', startedAt: '2026-11-09T06:25:00.000Z', ...over }
}

function check(over: Partial<StartCheck>): StartCheck {
  return { kind: 'start', item: { taskId: null }, specText: SPEC, keys: ['spec:agent-a-build-the-api'], runs: [], tasks: [], now: NOW, ...over }
}

test('orcaTime reads Orca\'s zone-less UTC times and ISO; junk is null', () => {
  assert.equal(orcaTime('2026-11-09 05:24:27'), Date.parse('2026-11-09T05:24:27Z'))
  assert.equal(orcaTime('2026-11-09T05:26:42.650Z'), Date.parse('2026-11-09T05:26:42.650Z'))
  assert.equal(orcaTime(''), null)
  assert.equal(orcaTime(null), null)
  assert.equal(orcaTime('soon'), null)
})

test('tasksOfSpec links tasks as the reader does: Orca\'s copy starts the file, else the same # Task: line', () => {
  const exact: OrcaTaskRow = { id: 'a', spec: SPEC.replace(/\n/g, '\r\n'), status: 'dispatched' }
  const edited: OrcaTaskRow = { id: 'b', spec: SPEC.replace('P1', 'P2'), status: 'completed' }
  const other: OrcaTaskRow = { id: 'c', spec: '# Task: Something else\n', status: 'dispatched' }
  const withReview = `${SPEC}\n## Review\nChanges requested — 2026-11-09 (user via Orchestra Board).\n`
  assert.deepEqual(tasksOfSpec([exact, edited, other], withReview).map((task) => task.id), ['a'])
  assert.deepEqual(tasksOfSpec([edited, other], SPEC).map((task) => task.id), ['b'])
  assert.deepEqual(tasksOfSpec([other, { id: 'd', spec: null }], SPEC), [])
})

test("a review spec links only to Orca's copies of itself, not to another review of the card with the same # Task: line", () => {
  const review = (reviewer: string) => `# ${reviewer}\n\n---\n\n# Task: Review — Build the API\n\n**Priority:** P1\n**Reviews:** tasks/agent-a-build-the-api.md (round 1)\n\nReview it.\n`
  const agentB: OrcaTaskRow = { id: 'a', spec: review('Agent B'), status: 'completed' }
  assert.deepEqual(tasksOfSpec([agentB], review('Agent Archive')), [])
  assert.deepEqual(tasksOfSpec([agentB], review('Agent B')).map((task) => task.id), ['a'])
})

test('a card that never ran: any task of its spec, its own task, or a start in the last 10 minutes refuses', () => {
  assert.equal(earlierStart(check({})), null)
  assert.equal(earlierStart(check({ item: { taskId: 'task_9' } })), 'Orca task task_9')
  assert.equal(earlierStart(check({ tasks: [{ id: 'task_2', spec: SPEC, status: 'completed', created_at: '2026-11-01 10:00:00' }] })), 'Orca task task_2 (completed)')
  assert.equal(earlierStart(check({ runs: [run({})] })), 'Orca task task_1, started 2026-11-09T06:25:00.000Z')
  // Recorded under the name the spec had before an assign renamed it.
  assert.match(earlierStart(check({ keys: ['spec:unassigned-build-the-api', 'spec:agent-a-build-the-api'], runs: [run({ key: 'spec:unassigned-build-the-api' })] })) ?? '', /task_1/)
})

test('the 10-minute window: an older record, or another card\'s, does not refuse', () => {
  const old = new Date(NOW - RECENT_START_MS - 1000).toISOString()
  assert.equal(earlierStart(check({ runs: [run({ startedAt: old })] })), null)
  assert.equal(earlierStart(check({ runs: [run({ key: 'spec:agent-a-other' })] })), null)
})

test('a rework follows its own finished task, but not a running one or a recent start Orca does not show finished', () => {
  const reworked = `${SPEC}\n## Review\nChanges requested — note\nRework — Agent A restarted.\n`
  const finished: OrcaTaskRow = { id: 'task_1', spec: SPEC, status: 'completed', created_at: '2026-11-09 06:25:00' }
  assert.equal(earlierStart(check({ kind: 'rework', item: { taskId: 'task_1' }, specText: reworked, runs: [run({})], tasks: [finished] })), null)
  const second: OrcaTaskRow = { id: 'task_2', spec: reworked, status: 'dispatched', created_at: '2026-11-09 06:29:00' }
  assert.equal(earlierStart(check({ kind: 'rework', item: { taskId: 'task_1' }, specText: reworked, tasks: [finished, second] })), 'Orca task task_2 (dispatched)')
  assert.match(earlierStart(check({ kind: 'rework', item: { taskId: 'task_1' }, specText: reworked, runs: [run({}), run({ taskId: 'task_3' })], tasks: [finished] })) ?? '', /task_3/)
})

test('a rework follows its own task that Orca left blocked after its worker ended, as it follows a failed one; not one blocked otherwise', () => {
  const reworked = `${SPEC}
## Review
Changes requested — note
Rework — Agent A restarted.
`
  const blocked: OrcaTaskRow = { id: 'task_1', spec: SPEC, status: 'blocked', created_at: '2026-11-09 06:25:00' }
  const rework = (over: Partial<StartCheck>) => earlierStart(check({ kind: 'rework', item: { taskId: 'task_1' }, specText: reworked, runs: [run({})], tasks: [blocked], ...over }))
  assert.equal(rework({ ended: new Set(['task_1']) }), null)
  assert.equal(rework({ tasks: [{ ...blocked, status: 'failed' }] }), null)
  assert.equal(rework({}), 'Orca task task_1 (blocked)', 'a gate, or a worker still on it')
  assert.equal(rework({ ended: new Set(['task_9']) }), 'Orca task task_1 (blocked)')
  assert.equal(earlierStart(check({ item: { taskId: 'task_1' }, tasks: [blocked], ended: new Set(['task_1']) })), 'Orca task task_1 (blocked)', 'a first start still refuses')
})

test("a rework refuses a read of the card older than the board's own start of it: a recent work start Orca has that is none of the card's rounds", () => {
  const reworked = `${SPEC}\n## Review\nChanges requested — note\nRework — Agent A restarted.\n`
  const first: OrcaTaskRow = { id: 'task_1', spec: SPEC, status: 'completed', created_at: '2026-11-09 06:20:00' }
  const second: OrcaTaskRow = { id: 'task_2', spec: reworked, status: 'completed', created_at: '2026-11-09 06:26:00' }
  const runs = [run({ startedAt: '2026-11-09T06:20:00.000Z' }), run({ taskId: 'task_2', dispatchId: 'ctx_2', startedAt: '2026-11-09T06:26:00.000Z' })]
  const rework = (over: Partial<StartCheck>) => earlierStart(check({ kind: 'rework', item: { taskId: 'task_1', olderTaskIds: [] }, specText: reworked, runs, tasks: [first, second], ...over }))
  assert.equal(rework({}), 'Orca task task_2 (completed), started 2026-11-09T06:26:00.000Z', 'the board still shows round 1: round 2 started already and finished')
  assert.equal(rework({ item: { taskId: 'task_2', olderTaskIds: ['task_1'] } }), null, 'the board shows round 2: its rework may follow')
  assert.equal(rework({ runs: [runs[0], { ...runs[1], kind: 'review' }] }), null, "another kind of start is not the card's round")
  assert.equal(rework({ runs: [runs[0], { ...runs[1], startedAt: new Date(NOW - RECENT_START_MS - 1000).toISOString() }] }), null, 'only a recent start')
  assert.equal(rework({ runs: [runs[0], { ...runs[1], key: 'spec:agent-a-other' }] }), null, "another card's start")
})
