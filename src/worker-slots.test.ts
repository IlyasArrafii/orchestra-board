// The worker-slot count and queue order on plain board reads: what holds a slot, and which queued card starts first.
import { assert, test } from 'orca/testing'
import type { BoardItem } from './protocol'
import type { AttentionEntry } from './run-watch'
import type { RecordedRun } from './task-actions'
import { busyCards, slotMarks, slotPlan, startsNow } from './worker-slots'
import { maxWorkersOf, nextStep, ordinal } from './shared/model'

function card(key: string, patch: Partial<BoardItem> = {}): BoardItem {
  return {
    key,
    column: 'Backlog',
    state: 'not-started',
    label: 'Not started',
    priority: 'P2',
    persona: 'bagas',
    name: key,
    title: key,
    specFile: `tasks/${key}.md`,
    specModified: null,
    taskId: null,
    olderTaskIds: [],
    runId: null,
    runObjective: null,
    status: null,
    deps: [],
    createdAt: null,
    completedAt: null,
    time: '',
    report: null,
    review: null,
    reviews: null,
    reviewRound: null,
    proposedAssignee: null,
    proposedReviewer: null,
    dependsOn: [],
    waitingFor: [],
    branch: null,
    reviewer: null,
    ...patch
  }
}

const working = (key: string, taskId: string, patch: Partial<BoardItem> = {}) => card(key, { column: 'In Progress', state: 'working', taskId, status: 'dispatched', ...patch })
const NOW = Date.parse('2026-11-15T10:00:00Z')
const busyOf = (items: BoardItem[], patch: { marks?: Record<string, AttentionEntry>; runs?: RecordedRun[]; starting?: string[]; resolving?: string[]; removing?: string[] } = {}) =>
  [...busyCards({ items, marks: patch.marks ?? {}, resolving: patch.resolving ?? [], runs: patch.runs ?? [], now: NOW, starting: patch.starting ?? [], removing: new Set(patch.removing ?? []) })].sort()
const mark = (taskId: string, patch: Partial<AttentionEntry>): AttentionEntry => ({ kind: 'escalation', taskId, agent: 'Bagas', text: 'needs you', at: '2026-11-15T09:00:00Z', ...patch }) as AttentionEntry
const run = (key: string, taskId: string, minutesAgo: number, kind: RecordedRun['kind'] = 'work'): RecordedRun =>
  ({ key, taskId, kind, agent: 'bagas', runId: 'run_board', dispatchId: `ctx_${taskId}`, terminal: 'term', startedAt: new Date(NOW - minutesAgo * 60_000).toISOString() }) as RecordedRun

test('max concurrent workers reads a whole number from 1 to 10, else 3', () => {
  assert.equal(maxWorkersOf(undefined), 3)
  for (const value of [0, 11, 2.5, 'text', '4', null, Number.NaN]) assert.equal(maxWorkersOf(value), 3, String(value))
  for (const value of [1, 3, 10]) assert.equal(maxWorkersOf(value), value)
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 101].map(ordinal), ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '101st'])
})

test('a card holds one slot for its worker, review, triage, consult or resolver, whatever runs beside it', () => {
  const items = [
    working('a', 't1'),
    // A consult running beside its worker: still one slot.
    card('a-consult', { consults: 'tasks/a.md', consultRound: 1, taskId: 't2', status: 'dispatched' }),
    card('b', { column: 'Under Review', state: 'reviewing', taskId: 't3', status: 'completed' }),
    card('b-review', { reviews: 'tasks/b.md', reviewRound: 1, taskId: 't4', status: 'dispatched' }),
    card('c', { column: 'Under Review', state: 'reviewed', taskId: 't5', status: 'completed' }),
    card('c-triage', { triages: 'tasks/c.md', triageRound: 1, taskId: 't6', status: 'dispatched' }),
    // Reported and waiting: no slot.
    card('d', { column: 'Under Review', state: 'reviewed', taskId: 't7', status: 'completed' }),
    // Approved and waiting for Approve & merge, its resolver at work: a slot.
    card('e', { column: 'Under Review', state: 'reviewed', taskId: 't8', status: 'completed' }),
    // Orca queues it on its own dependencies: not the board's start, no slot.
    card('f', { state: 'queued-deps', taskId: 't9', status: 'pending' }),
    // An inline task is no card of the board's: no slot.
    card('inline', { specFile: null, taskId: 't10', status: 'dispatched', column: 'In Progress', state: 'working' })
  ]
  assert.deepEqual(busyOf(items, { resolving: ['e'] }), ['a', 'b', 'c', 'e'])
})

test('a worker that needs the person, stopped or ended its turn frees its slot; a usage limit and a worker working again keep it', () => {
  const items = [working('esc', 't1'), working('stop', 't2'), working('idle', 't3'), working('limit', 't4'), working('again', 't5'), working('silent', 't6')]
  const marks = {
    t1: mark('t1', { kind: 'escalation' }),
    t2: mark('t2', { kind: 'stopped' }),
    t3: mark('t3', { kind: 'paused', reason: 'idle' }),
    t4: mark('t4', { kind: 'paused', reason: 'limit' }),
    t5: mark('t5', { kind: 'paused', reason: 'idle', activeAt: '2026-11-15T09:30:00Z' }),
    t6: mark('t6', { kind: 'silent' })
  }
  assert.deepEqual(busyOf(items, { marks }), ['again', 'limit'])
})

test('a start under way counts until the board read shows its task; a removed card and an old or shown run do not', () => {
  const items = [card('new'), card('shown', { taskId: 't2', status: 'completed', column: 'Under Review', state: 'reviewed' }), card('old'), card('gone-soon'), card('launching')]
  const runs = [run('new', 't1', 1), run('shown', 't2', 1), run('old', 't3', 11), run('gone-soon', 't4', 1), run('nowhere', 't5', 1), run('new', 't6', 1, 'resolve')]
  assert.deepEqual(busyOf(items, { runs, starting: ['launching'], removing: ['gone-soon'] }), ['launching', 'new'])
})

test('the queue: priority, then how many cards wait for it, then the longest ready; only the free slots start', () => {
  const items = [card('p2-old', { priority: 'P2' }), card('p2-new', { priority: 'P2' }), card('p1', { priority: 'P1' }), card('p3', { priority: 'P3' }), card('none', { priority: '-' })]
  const readySince = { 'p2-old': { at: 1 }, 'p2-new': { at: 2 }, p1: { at: 3 }, p3: { at: 0 }, none: { at: -1 } }
  const plan = slotPlan({ items, candidates: items.map((item) => item.key), readySince, busy: 3, max: 4 })
  assert.deepEqual(plan.queue.map((entry) => entry.key), ['p1', 'p2-old', 'p2-new', 'p3', 'none'])
  assert.equal(plan.free, 1)
  assert.ok(startsNow(plan, 'p1'))
  assert.ok(!startsNow(plan, 'p2-old'))
  const marks = slotMarks(plan)
  assert.ok(!marks.has('p1'), 'the card that starts now is not shown queued')
  assert.equal(marks.get('p2-old')?.place, 1)
  assert.equal(marks.get('none')?.place, 4)
  // Beyond the limit (a person's Start): nothing is free, and nothing goes below 0.
  assert.equal(slotPlan({ items, candidates: ['p1'], readySince, busy: 4, max: 3 }).free, 0)
})

test('a card takes the priority of the cards that wait for it, through a chain, and its Priority line stays', () => {
  const items = [
    card('p1-top', { priority: 'P1', title: 'Ship the release', state: 'waiting', waitingFor: ['middle'], waitsOn: ['middle'] }),
    card('middle', { priority: 'P3', state: 'waiting', waitingFor: ['p2-base'], waitsOn: ['p2-base'] }),
    card('p2-base', { priority: 'P2' }),
    card('p2-earlier', { priority: 'P2' }),
    card('p3-direct', { priority: 'P3' }),
    card('p1-direct', { priority: 'P1', title: 'Fix login', state: 'waiting', waitingFor: ['p3-direct'], waitsOn: ['p3-direct'] }),
    // A cycle never loops.
    card('loop-a', { state: 'waiting', waitsOn: ['loop-b'], waitingFor: ['loop-b'] }),
    card('loop-b', { state: 'waiting', waitsOn: ['loop-a'], waitingFor: ['loop-a'] })
  ]
  const plan = slotPlan({ items, candidates: ['p2-earlier', 'p2-base', 'p3-direct'], readySince: { 'p2-earlier': { at: 1 }, 'p3-direct': { at: 2 }, 'p2-base': { at: 3 } }, busy: 3, max: 3 })
  assert.deepEqual(plan.queue.map((entry) => entry.key), ['p2-base', 'p3-direct', 'p2-earlier'], 'both P1 by what waits for them; the chain counts two waiting cards')
  const marks = slotMarks(plan)
  assert.deepEqual(marks.get('p2-base')?.as, { priority: 'P1', title: 'Ship the release' })
  assert.deepEqual(marks.get('p3-direct')?.as, { priority: 'P1', title: 'Fix login' })
  assert.equal(marks.get('p2-earlier')?.as, null)
  const shown = items.find((item) => item.key === 'p3-direct') as BoardItem
  const step = nextStep({ item: { ...shown, slot: marks.get('p3-direct') }, board: { picker: 'me', reviews: 'auto', reviewRounds: 1 }, agents: [], decision: undefined })
  assert.equal(step?.case, 'slot')
  assert.match(step?.text ?? '', /Queued as P1: Fix login waits for it\./)
  assert.match(step?.text ?? '', /3 of 3 slots are taken, and it is 2nd in line/)
  assert.equal(shown.priority, 'P3', 'the card keeps its own priority')
})

test('within a priority the card more cards wait for goes first and says so; with none waiting the older goes first', () => {
  const items = [
    card('older', { priority: 'P2' }),
    card('newer', { priority: 'P2' }),
    card('w1', { priority: 'P2', state: 'waiting', waitsOn: ['newer'], waitingFor: ['newer'] }),
    card('w2', { priority: 'P3', state: 'waiting', waitsOn: ['newer'], waitingFor: ['newer'] })
  ]
  const readySince = { older: { at: 1 }, newer: { at: 2 } }
  const plan = slotPlan({ items, candidates: ['older', 'newer'], readySince, busy: 3, max: 3 })
  assert.deepEqual(plan.queue.map((entry) => entry.key), ['newer', 'older'])
  const slot = slotMarks(plan).get('newer')
  assert.equal(slot?.ahead, true)
  assert.equal(slot?.waiting, 2)
  const step = nextStep({ item: { ...items[1], slot }, board: { picker: 'me', reviews: 'auto', reviewRounds: 1 }, agents: [], decision: undefined })
  assert.match(step?.text ?? '', /Ahead in line: 2 cards wait for it\./)
  assert.equal(slotMarks(plan).get('older')?.ahead, false)
  // A Done card waits for nothing.
  const alone = slotPlan({ items: items.slice(0, 2), candidates: ['older', 'newer'], readySince, busy: 3, max: 3 })
  assert.deepEqual(alone.queue.map((entry) => entry.key), ['older', 'newer'])
})

test('a card that waits for its dependencies says it starts once they are Done and a slot is free', () => {
  const item = card('later', { state: 'waiting', waitingFor: ['First'] })
  const step = nextStep({ item, board: { picker: 'me', reviews: 'auto', reviewRounds: 1 }, agents: [], decision: undefined })
  assert.equal(step?.text, 'Waits for First to be Done, then starts by itself once a worker slot is free.')
})
