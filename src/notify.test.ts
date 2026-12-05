// What the board tells the person by itself: the events it reads off its cards, the sent keys it keeps, and how it
// reads Orca's escalations that only pause a worker (an idle turn, a usage limit).
import { assert, test } from 'orca/testing'
import type { BoardItem, QuestionActed, QuestionRecord } from './protocol'
import { actionForYouEvent, answerOutcomeEvent, boardEvents, classifyEscalation, CONTINUE_NOTE, lastOutputLine, notifyKinds, readReset, reviewerWaits, SentLog, showsNotification, waitKey } from './notify'

test('the usage-limit reset note asks the worker to run long checks to their end', () => {
  assert.match(CONTINUE_NOTE.body, /run any long checks to their end/)
  assert.ok(!CONTINUE_NOTE.body.includes('in the foreground'))
})

const IDLE_BODY = [
  'Worker structworker_1 ended its turn without sending worker_done for task "Ana: Build it" (task_1).',
  'The Dispatch is still open. Answer it with your Orca CLI\'s `orchestration send --to dispatch:ctx_1 --subject "<topic>" --body "<guidance>"`, retry it, or stop the worker.',
  'If it is idle on purpose, leave it: its later idle turns are not reported until you write to it.',
  'Last output:',
  'Running the tests now.',
  'The test run is still going. I will wait for it to finish.',
  'Full output: orchestration worker-read --dispatch ctx_1'
].join('\n')

const LIMIT_BODY = [
  'Worker structworker_2 hit an error while running task "Ben: Review — Build it" (task_2).',
  'Error: The agent hit its session limit.',
  "Details from the agent: You've hit your 5-hour limit · resets 6:40pm (Asia/Jakarta)",
  'The task is still assigned to this chat, which keeps its history.'
].join('\n')

test('an idle turn, a usage limit and a worker\'s own escalation are told apart', () => {
  const now = Date.parse('2026-11-11T10:00:00Z')
  const idle = classifyEscalation({ id: 'm1', type: 'escalation', subject: 'Worker stopped without reporting', body: IDLE_BODY, payload: { taskId: 'task_1', stopReason: 'finished' } }, now)
  assert.deepEqual(idle, { kind: 'idle', lastLine: 'The test run is still going. I will wait for it to finish.' })

  const limit = classifyEscalation(
    { id: 'm2', type: 'escalation', subject: 'Agent hit an error: The agent hit its session limit.', body: LIMIT_BODY, payload: JSON.stringify({ taskId: 'task_2', failureKind: 'usageLimitReached', detail: "You've hit your 5-hour limit · resets 6:40pm (Asia/Jakarta)" }) },
    now
  )
  assert.equal(limit.kind, 'limit')
  if (limit.kind !== 'limit') return
  assert.equal(limit.detail, "You've hit your 5-hour limit · resets 6:40pm (Asia/Jakarta)")
  assert.equal(limit.reset?.text, '6:40pm (Asia/Jakarta)')
  assert.equal(new Date(limit.reset?.at ?? 0).toISOString(), '2026-11-11T11:40:00.000Z')

  // Orca's own error escalation with no failure kind: read from its text.
  const byText = classifyEscalation({ id: 'm3', type: 'escalation', subject: 'Usage limit reached', body: 'Try again later.', payload: { taskId: 'task_2', turnOutcome: 'error' } }, now)
  assert.deepEqual(byText, { kind: 'limit', reset: null, detail: 'Usage limit reached' })

  // A worker's own escalation that mentions a limit asks for the person: it is no usage-limit pause.
  const workerSent = { id: 'm5', type: 'escalation', subject: 'Blocked: GitHub API rate limit exceeded', body: 'I need a token. The limit resets at 10:00.', payload: { taskId: 'task_1', dispatchId: 'ctx_1' } }
  assert.deepEqual(classifyEscalation(workerSent, now), { kind: 'other' })
  assert.deepEqual(classifyEscalation({ ...workerSent, payload: undefined }, now), { kind: 'other' })

  // A CLI in a terminal that hits its limit ends its turn: the last output says so, with the reset time.
  const idleLimit = classifyEscalation(
    { id: 'm6', type: 'escalation', subject: 'Worker stopped without reporting', body: IDLE_BODY.replace('The test run is still going. I will wait for it to finish.', "You've hit your usage limit · resets 6:40pm (Asia/Jakarta)"), payload: { taskId: 'task_1', stopReason: 'finished' } },
    now
  )
  assert.equal(idleLimit.kind, 'limit')
  if (idleLimit.kind === 'limit') assert.equal(new Date(idleLimit.reset?.at ?? 0).toISOString(), '2026-11-11T11:40:00.000Z')
  // The plain wording, with no qualifier before "limit", reads the same.
  const plain = classifyEscalation(
    { id: 'm8', type: 'escalation', subject: 'Worker stopped without reporting', body: IDLE_BODY.replace('The test run is still going. I will wait for it to finish.', "You've hit your limit · resets 6:40pm (Asia/Jakarta)"), payload: { taskId: 'task_1', stopReason: 'finished' } },
    now
  )
  assert.equal(plain.kind, 'limit')
  if (plain.kind === 'limit') assert.equal(plain.reset?.text, '6:40pm (Asia/Jakarta)')
  // Without a reset time it stays an idle turn.
  const idleNoTime = classifyEscalation({ id: 'm7', type: 'escalation', subject: 'Worker stopped without reporting', body: IDLE_BODY.replace('The test run is still going. I will wait for it to finish.', 'Usage limit reached.'), payload: { taskId: 'task_1', stopReason: 'finished' } }, now)
  assert.deepEqual(idleNoTime, { kind: 'idle', lastLine: 'Usage limit reached.' })

  // A context window, token or length limit is about one prompt: no reset clears it, so it is no usage-limit pause.
  for (const error of ['The context limit was exceeded.', 'Agent hit the maximum token limit', 'Prompt is too long: token limit exceeded', 'The input hit the context window limit']) {
    assert.deepEqual(classifyEscalation({ id: 'm9', type: 'escalation', subject: 'Agent hit an error', body: error, payload: { taskId: 'task_2', turnOutcome: 'error', error } }, now), { kind: 'other' }, error)
  }
  assert.deepEqual(classifyEscalation({ id: 'm10', type: 'escalation', subject: 'Agent hit an error', body: 'Too long.', payload: { taskId: 'task_2', failureKind: 'contextLimitExceeded' } }, now), { kind: 'other' })

  assert.deepEqual(classifyEscalation({ id: 'm4', type: 'escalation', subject: 'Blocked: the schema is missing', body: 'I need the schema file.', payload: { taskId: 'task_1' } }, now), { kind: 'other' })
})

test('the last output line is the last non-empty line under "Last output:"; none without it', () => {
  assert.equal(lastOutputLine(IDLE_BODY), 'The test run is still going. I will wait for it to finish.')
  assert.equal(lastOutputLine('No output here.'), '')
  assert.equal(lastOutputLine('Last output:\n\n'), '')
})

test('a reset time is the next time the clock in its time zone shows it; one passed less than an hour ago is that one', () => {
  const at = (text: string, now: string) => {
    const reset = readReset(text, Date.parse(now))
    return reset ? new Date(reset.at).toISOString() : null
  }
  // 17:00 in Jakarta (UTC+7): 6:40pm is today.
  assert.equal(at('resets 6:40pm (Asia/Jakarta)', '2026-11-11T10:00:00Z'), '2026-11-11T11:40:00.000Z')
  // 19:00 in Jakarta: 6:40pm passed 20 minutes ago, so that is the reset (the message waited).
  assert.equal(at('resets 6:40pm (Asia/Jakarta)', '2026-11-11T12:00:00Z'), '2026-11-11T11:40:00.000Z')
  // 21:00 in Jakarta: the next 6:40pm is tomorrow.
  assert.equal(at('resets 6:40pm (Asia/Jakarta)', '2026-11-11T14:00:00Z'), '2026-11-12T11:40:00.000Z')
  assert.equal(at('Resets at 18:40 (UTC)', '2026-11-11T10:00:00Z'), '2026-11-11T18:40:00.000Z')
  assert.equal(at('resets 12am (UTC)', '2026-11-11T10:00:00Z'), '2026-11-12T00:00:00.000Z')
  assert.equal(readReset('resets 6:40pm (Asia/Jakarta)', Date.parse('2026-11-11T10:00:00Z'))?.text, '6:40pm (Asia/Jakarta)')
  // No time, or one that is not a time.
  assert.equal(readReset('You hit your usage limit. Try again later.', Date.now()), null)
  assert.equal(readReset('resets 13pm', Date.now()), null)
  assert.equal(readReset('resets 25:10', Date.now()), null)
})

test('the full stop that ends the sentence is no part of the time, after either wording', () => {
  const now = new Date(2026, 10, 11, 12).getTime()
  assert.deepEqual(readReset('Your limit will reset at 6pm.', now), { at: new Date(2026, 10, 11, 18).getTime(), text: '6pm' })
  assert.deepEqual(readReset('Try again at 10:40 AM.', now), { at: new Date(2026, 10, 12, 10, 40).getTime(), text: '10:40 AM' })
  assert.deepEqual(readReset('resets 6:40pm (Asia/Jakarta).', Date.parse('2026-11-11T02:00:00Z')), {
    at: Date.parse('2026-11-11T11:40:00Z'), text: '6:40pm (Asia/Jakarta)'
  })
  assert.deepEqual(readReset('Try again at 18:40.', now), { at: new Date(2026, 10, 11, 18, 40).getTime(), text: '18:40' })
})

test('the dots of a.m. and p.m. are part of the time as the message wrote it', () => {
  const now = new Date(2026, 10, 11, 12).getTime()
  assert.deepEqual(readReset('resets at 6:40 p.m.', now), { at: new Date(2026, 10, 11, 18, 40).getTime(), text: '6:40 p.m.' })
  assert.deepEqual(readReset('try again at 10:40 a.m.', now), { at: new Date(2026, 10, 12, 10, 40).getTime(), text: '10:40 a.m.' })
  assert.deepEqual(readReset('resets 6:40 p.m. (Asia/Jakarta)', Date.parse('2026-11-11T02:00:00Z')), {
    at: Date.parse('2026-11-11T11:40:00Z'), text: '6:40 p.m. (Asia/Jakarta)'
  })
})

const RETRY_DETAIL = 'You’ve hit your usage limit. Upgrade to Pro (<link>), visit <link> to purchase more credits or try again at 10:40 AM.'

test('try again at reads a clock time and preserves its spelling', () => {
  const now = new Date(2026, 10, 11, 12).getTime()
  const tomorrow = new Date(2026, 10, 12, 10, 40).getTime()
  assert.deepEqual(readReset(RETRY_DETAIL, now), { at: tomorrow, text: '10:40 AM' })
  assert.deepEqual(readReset('try again at 10:40am', now), { at: tomorrow, text: '10:40am' })
  assert.deepEqual(readReset('try again at 22:40', now), { at: new Date(2026, 10, 11, 22, 40).getTime(), text: '22:40' })
  assert.deepEqual(readReset('try again at 10:40 AM (Asia/Jakarta).', Date.parse('2026-11-11T02:00:00Z')), {
    at: Date.parse('2026-11-11T03:40:00Z'), text: '10:40 AM (Asia/Jakarta)'
  })
  assert.equal(readReset('try again at 10:40 AM', new Date(2026, 10, 12, 11).getTime())?.at, tomorrow)
  assert.equal(readReset('try again in 3 hours', now), null)
})

test('try again at with a date uses that calendar date in the reset time zone', () => {
  const now = new Date(2026, 10, 11, 12).getTime()
  const at = new Date(2026, 10, 28, 10, 40).getTime()
  for (const text of ['Nov 28, 2026 10:40 AM', 'Nov 28th, 2026 10:40 AM']) {
    assert.deepEqual(readReset(`try again at ${text}.`, now), { at, text })
  }
  const text = 'Nov 28th, 2026 10:40 AM (Asia/Jakarta)'
  assert.deepEqual(readReset(`try again at ${text}`, Date.parse('2026-11-29T12:00:00Z')), {
    at: Date.parse('2026-11-28T03:40:00Z'), text
  })
  assert.equal(readReset('try again at Feb 29, 2026 10:40 AM', now), null)
})

test('a date after "resets" fixes the day, as one after "try again at" does', () => {
  const now = new Date(2026, 10, 11, 12).getTime()
  const at = new Date(2026, 10, 28, 10, 40).getTime()
  for (const text of ['Nov 28, 2026 10:40 AM', 'Nov 28th, 2026 10:40 AM']) {
    assert.deepEqual(readReset(`resets ${text}`, now), { at, text })
    assert.deepEqual(readReset(`resets ${text}.`, now), { at, text })
  }
  // The date holds weeks after the message: not the next 9am the clock shows.
  assert.deepEqual(readReset('Your limit will reset at Dec 3, 2026 9am.', now), {
    at: new Date(2026, 11, 3, 9).getTime(), text: 'Dec 3, 2026 9am'
  })
})

test('an Orca escalation with try again at gives the usage limit a reset time', () => {
  const now = new Date(2026, 10, 11, 10).getTime()
  assert.deepEqual(classifyEscalation({
    id: 'm1', type: 'escalation', subject: 'Worker hit an error',
    payload: { taskId: 'task_1', turnOutcome: 'error', detail: RETRY_DETAIL }
  }, now), {
    kind: 'limit', detail: RETRY_DETAIL,
    reset: { at: new Date(2026, 10, 11, 10, 40).getTime(), text: '10:40 AM' }
  })
})

const card = (patch: Partial<BoardItem>): BoardItem =>
  ({
    key: 'spec:a-build-it',
    column: 'Under Review',
    state: 'not-reviewed',
    label: 'Not reviewed',
    priority: 'P1',
    persona: 'a',
    name: 'a-build-it',
    title: 'Build it',
    specFile: 'tasks/a-build-it.md',
    specModified: null,
    taskId: 'task_1',
    olderTaskIds: [],
    runId: 'run_1',
    runObjective: null,
    status: 'completed',
    deps: [],
    createdAt: null,
    completedAt: null,
    time: '',
    report: { outcome: 'succeeded', subject: 'Built it', body: '', filesModified: [] },
    review: null,
    proposedAssignee: null,
    proposedReviewer: null,
    dependsOn: [],
    waitingFor: [],
    branch: null,
    reviews: null,
    reviewRound: null,
    reviewer: null,
    ...patch
  }) as BoardItem

test('failed reviews and triages give the report subject when the agent left a report', () => {
  const parent = card({})
  const ctx = { name: () => 'Agent B', reviewStarts: () => false, waitsForReviewer: () => false, cardOf: () => parent }
  for (const [link, role, noReport, suffix] of [
    [{ reviews: parent.specFile }, 'review', "Agent B's review failed without a report.", ''],
    [{ triages: parent.specFile }, 'triage', "Agent B's triage stopped without a report; the card waits for you.", '; the card waits for you.']
  ] as const) {
    const task = card({ ...link, taskId: 'task_2', status: 'failed', state: 'failed', report: null })
    assert.equal(boardEvents([task], ctx)[0]?.body, `Build it: ${noReport}`)
    const report = { outcome: 'failed', subject: 'Could not finish', body: '', filesModified: [] }
    assert.equal(boardEvents([{ ...task, report }], ctx)[0]?.body, `Build it: Agent B reported the ${role} as failed: Could not finish${suffix}`)
    assert.equal(boardEvents([{ ...task, report: { ...report, subject: '  ' } }], ctx)[0]?.body, `Build it: Agent B reported the ${role} as failed, with no subject${suffix || '.'}`)
  }
})

test('a report says whether the review starts or waits for a reviewer; a review says its verdict; a failed task is a problem', () => {
  const names: Record<string, string> = { a: 'Ana', b: 'Ben' }
  const reported = card({ olderTaskIds: ['task_0'] })
  const review = card({ key: 'spec:b-review-build-it', persona: 'b', title: 'Review — Build it', specFile: 'tasks/b-review-build-it.md', taskId: 'task_9', column: 'Done', state: 'review-done', reviews: 'tasks/a-build-it.md', report: { outcome: 'succeeded', subject: 'Approve, with changes', body: '', filesModified: [] } })
  const failed = card({ key: 'spec:a-fix-it', title: 'Fix it', taskId: 'task_5', status: 'failed', state: 'failed', report: null })
  const working = card({ key: 'spec:a-other', taskId: 'task_6', status: 'dispatched', column: 'In Progress', state: 'working' })
  const ctx = (starts: boolean) => ({ name: (id: string) => names[id] ?? id, reviewStarts: () => starts, waitsForReviewer: () => !starts, cardOf: (item: BoardItem) => (item.reviews ? reported : item) })

  const events = boardEvents([reported, review, failed, working], ctx(false))
  assert.deepEqual(
    events.map((event) => [event.key, event.kind, event.body]),
    [
      ['report:task_1', 'results', 'Build it: Ana finished round 2; waits for a reviewer'],
      ['review:task_9', 'results', 'Build it: Ben approves with changes'],
      ['failed:task_5', 'problems', 'Fix it: Ana failed without a report in round 1.']
    ]
  )
  assert.deepEqual(events[0].also, [waitKey('review', 'task_1')], 'the report is the wait for a reviewer too')
  assert.equal(boardEvents([reported], ctx(true))[0].body, 'Build it: Ana finished round 2; the review starts')
  // The rework of the last review round: the board starts no review, and the card waits for you.
  const held = boardEvents([reported], { ...ctx(true), roundsUsed: () => ({ round: 2, reviewed: 1, reviewer: 'Ben', rounds: 2 }) })[0]
  assert.equal(held.body, 'Build it: Ana finished round 2; review rounds used (2 of 2), it waits for you')
  assert.deepEqual(held.also, [], 'no reviewer to pick')
  // A rework of the last review round its worker reported as failed: the hold the same round gets completed must not
  // replace the failure notice.
  const failedRework = card({ key: 'spec:a-rework-it', title: 'Rework it', taskId: 'task_10', olderTaskIds: ['task_3'], status: 'failed', state: 'failed', report: { outcome: 'failed', subject: 'The typecheck fails outside the change', body: '', filesModified: [] } })
  const told = boardEvents([failedRework], { ...ctx(true), roundsUsed: () => ({ round: 2, reviewed: 1, reviewer: 'Ben', rounds: 1 }) })[0]
  assert.equal(told.key, 'failed:task_10')
  assert.equal(told.kind, 'problems')
  assert.equal(told.title, 'Worker reported failure')
  assert.equal(told.body, 'Rework it: Ana reported round 2 as failed: The typecheck fails outside the change')
  // A round its worker reported as failed is a problem too, said with the report's subject; a blocked worker that
  // ended without a report fails without one.
  const flagged = card({ key: 'spec:a-flag-it', title: 'Flag it', taskId: 'task_7', olderTaskIds: ['task_3'], status: 'failed', state: 'failed', report: { outcome: 'failed', subject: 'The typecheck fails outside the change', body: '', filesModified: [] } })
  const ended = card({ key: 'spec:a-end-it', title: 'End it', taskId: 'task_8', status: 'blocked', workerEnded: true, state: 'failed', report: null })
  assert.deepEqual(
    boardEvents([flagged, ended], ctx(false)).map((event) => [event.key, event.kind, event.title, event.body]),
    [
      ['failed:task_7', 'problems', 'Worker reported failure', 'Flag it: Ana reported round 2 as failed: The typecheck fails outside the change'],
      ['failed:task_8', 'problems', 'Worker failed', 'End it: Ana failed without a report in round 1.']
    ]
  )
  // A failed task a verdict closed is over.
  assert.deepEqual(boardEvents([card({ status: 'failed', column: 'Done', state: 'failed-resolved' })], ctx(true)), [])
  assert.deepEqual(
    reviewerWaits([reported], (id) => names[id] ?? id).map((event) => [event.key, event.kind, event.body]),
    [['wait:review:task_1', 'waits', 'Build it: Ana finished; pick a reviewer.']]
  )
})

test('a review that asks for changes with the rounds used says the card waits for you, and shows with either of its two kinds', () => {
  const names: Record<string, string> = { a: 'Ana', b: 'Ben' }
  const lines = [
    "Changes requested — 2026-11-09 10:00 UTC (Ben via Orchestra Board). Ben's review of round 1:",
    '  Request changes: fix it',
    'Rework — 2026-11-09 10:00 UTC (Ben via Orchestra Board). Ana continues with the changes above: amend the task\'s commit, add no commit.'
  ]
  const parent = card({
    key: 'spec:a-build-it',
    title: 'Build it',
    specFile: 'tasks/a-build-it.md',
    taskId: 'task_2',
    olderTaskIds: ['task_0'],
    status: 'completed',
    state: 'reviewed',
    review: { verdict: null, lines },
    reviewer: { key: 'spec:b-review-build-it-r2', persona: 'b', round: 2, status: 'completed' }
  })
  const review = card({
    key: 'spec:b-review-build-it-r2',
    title: 'Review — Build it',
    persona: 'b',
    specFile: 'tasks/b-review-build-it-r2.md',
    reviews: 'tasks/a-build-it.md',
    reviewRound: 2,
    taskId: 'task_r2',
    status: 'completed',
    report: { outcome: 'succeeded', subject: 'Request changes: fix it', body: '', filesModified: [] }
  })
  const ctx = { name: (id: string) => names[id] ?? id, reviewStarts: () => true, waitsForReviewer: () => false, cardOf: (item: BoardItem) => (item.reviews ? parent : item), reviewRounds: 1 }
  const [event] = boardEvents([review], ctx)
  assert.equal(event.body, 'Build it: Ben requests changes; review rounds used (1 of 1), it waits for you')
  assert.deepEqual(notifyKinds(event), ['results', 'waits'])
  assert.equal(event.waitsForYou, true)
  // A round is left: the board sends it back, and the notice reads as before.
  const [within] = boardEvents([review], { ...ctx, reviewRounds: 2 })
  assert.equal(within.body, 'Build it: Ben requests changes')
  assert.deepEqual(notifyKinds(within), ['results'])
  assert.equal(within.waitsForYou, undefined)
  // An approve with changes a triage follows is no wait either.
  const [triaged] = boardEvents([card({ ...review, report: { outcome: 'succeeded', subject: 'Approve with changes: a nit', body: '', filesModified: [] } })], { ...ctx, triageFollows: () => true })
  assert.equal(triaged.body, 'Build it: Ben approves with changes; the lead triages what it leaves over')
  assert.deepEqual(notifyKinds(triaged), ['results'])

  // The held report and the "waits for a reviewer" report are both finished work and waits for you.
  const [held] = boardEvents([card({ reviewer: null, review: null, olderTaskIds: ['task_0'] })], { ...ctx, roundsUsed: () => ({ round: 2, reviewed: 1, reviewer: 'Ben', rounds: 1 }) })
  assert.equal(held.body, 'Build it: Ana finished round 2; review rounds used (1 of 1), it waits for you')
  assert.deepEqual(notifyKinds(held), ['results', 'waits'])
  assert.equal(held.waitsForYou, true)
  const [waits] = boardEvents([card({ reviewer: null, review: null })], { ...ctx, reviewStarts: () => false, waitsForReviewer: () => true })
  assert.equal(waits.body, 'Build it: Ana finished round 1; waits for a reviewer')
  assert.deepEqual(notifyKinds(waits), ['results', 'waits'])
  assert.deepEqual(waits.also, [waitKey('review', 'task_1')])
  assert.equal(waits.waitsForYou, undefined, 'the wait line carries the log mark, not the report')

  // Either kind on shows the three waits; both off shows none; the all switch silences them all.
  const on = (off: string[] = [], all = true) => (key: string) => all && !off.includes(key)
  for (const notice of [held, waits, event]) {
    assert.equal(showsNotification(notice, on(['notifyResults'])), true, 'Waits for you alone shows it')
    assert.equal(showsNotification(notice, on()), true, 'both on')
    assert.equal(showsNotification(notice, on(['notifyResults', 'notifyWaits'])), false, 'both off')
    assert.equal(showsNotification(notice, on([], false)), false, 'the all switch is off')
  }
  assert.equal(showsNotification(within, on(['notifyResults'])), false, 'a verdict within the rounds keeps its one kind')
})

const answerQuestion = (overrides: Partial<QuestionRecord> = {}): QuestionRecord => ({
  card: 'spec:agent-a-ship-it',
  title: 'Ship it',
  spec: 'tasks/agent-a-ship-it.md',
  n: 2,
  thing: 'Retry policy',
  text: 'Retry a 5xx three times or never?',
  recommends: null,
  outcome: 'ready-for-human',
  line: '- [ready-for-human] Retry policy — Retry a 5xx three times or never?',
  triage: 'agent-c-triage-ship-it-r1',
  triageTask: 'task_3',
  round: 1,
  lead: 'agent-c',
  askedAt: '2026-11-18T10:00:00.000Z',
  status: 'answered',
  answer: { text: 'Three times.', relayedBy: null, at: '2026-11-18T10:10:00.000Z' },
  run: { key: 'spec:agent-c-answer-ship-it-q2', taskId: 'task_4', lead: 'agent-c', at: '2026-11-18T10:20:00.000Z' },
  acted: null,
  closed: null,
  ...overrides
})
const ANSWER_ACTED_AT = '2026-11-18T10:30:00.000Z'
const answeredWith = (outcome: QuestionActed['outcome'], text: string, rest: Partial<QuestionActed> = {}): QuestionActed => ({ outcome, text, at: ANSWER_ACTED_AT, ...rest })

test('what the lead did with an answer is a results notice, in the warning tone when it did not act, and a for-you answer is only its action', () => {
  const ready = answerOutcomeEvent(answerQuestion(), answeredWith('ready-for-agent', 'Agent C wrote a task from your answer: Retry the upload', { task: 'Retry the upload' }), 'Agent C')
  assert.deepEqual([ready?.kind, ready?.tone, ready?.title, ready?.body], [
    'results',
    'success',
    'Task from your answer',
    'Ship it: Agent C wrote a task from your answer to question 2: Retry the upload'
  ])
  const sameRun = answerOutcomeEvent(answerQuestion(), answeredWith('ready-for-agent', 'Agent C wrote a task from your answer: Retry the upload', { task: 'Retry the upload' }), 'Agent C')
  assert.equal(sameRun?.key, ready?.key, 'one key per answer run')
  const reanswered = answerOutcomeEvent(answerQuestion({ run: { key: 'spec:agent-c-answer-ship-it-q2-2', taskId: 'task_9', lead: 'agent-c', at: '2026-11-18T11:20:00.000Z' } }), answeredWith('ready-for-agent', 'Agent C wrote a task from your answer: Retry the upload', { task: 'Retry the upload' }), 'Agent C')
  assert.notEqual(reanswered?.key, ready?.key, 'answering again is news again')

  const wontfix = answerOutcomeEvent(answerQuestion(), answeredWith('wontfix', 'Agent C recorded your answer as a wontfix: Retry policy (out-of-scope/retry-policy.md)'), 'Agent C')
  assert.deepEqual([wontfix?.kind, wontfix?.tone, wontfix?.body], ['results', 'success', 'Ship it: Agent C recorded your answer to question 2 as a wontfix: Retry policy (out-of-scope/retry-policy.md)'])
  const none = answerOutcomeEvent(answerQuestion(), answeredWith('none', 'Agent C found nothing to do with your answer: already covered'), 'Agent C')
  assert.deepEqual([none?.kind, none?.tone, none?.body], ['results', 'success', 'Ship it: Agent C found nothing to do with your answer to question 2: already covered'])
  const stopped = answerOutcomeEvent(answerQuestion(), answeredWith('not-acted', 'Agent C did not act on your answer: the run stopped without a report. Answer again to start it once more.'), 'Agent C')
  assert.deepEqual([stopped?.kind, stopped?.tone, stopped?.body], ['results', 'warning', 'Ship it: Agent C did not act on your answer to question 2'])
  assert.equal(answerOutcomeEvent(answerQuestion(), answeredWith('for-you', 'Agent C says this is for you to do: grant access (after Other)', { after: 'Other' }), 'Agent C'), null, 'for-you is told as its action, not as a result')

  assert.ok(ready && stopped)
  const on = (off: string[] = [], all = true) => (key: string) => all && !off.includes(key)
  assert.equal(showsNotification(stopped, on(['notifyResults'])), false, 'the results switch silences it')
  assert.equal(showsNotification(stopped, on(['notifyWaits'])), true, 'another kind does not')
  assert.equal(showsNotification(ready, on([], false)), false, 'the all switch silences it too')
})

test('an action for the person is a waits notice when it opens and when its after task is Done, told apart by their keys', () => {
  const acted = answeredWith('for-you', 'Agent C says this is for you to do: grant the team read access to the provider console (after Other)', { after: 'Other' })
  const question = answerQuestion({ status: 'acted', acted })
  const open = actionForYouEvent(question, false)
  assert.deepEqual([open.kind, open.tone, open.title, open.body], [
    'waits',
    'warning',
    'Action for you',
    'Ship it: an action for you (question 2): grant the team read access to the provider console (after Other)'
  ])
  const due = actionForYouEvent(question, true)
  assert.deepEqual([due.kind, due.title, due.body], ['waits', 'Action due', 'Ship it: the action for you from question 2 is due: Other is Done. grant the team read access to the provider console'])
  assert.notEqual(due.key, open.key, 'the due reminder is its own event')
  assert.match(actionForYouEvent(question, true, true).body, /Other is gone\./)
  const on = (off: string[] = [], all = true) => (key: string) => all && !off.includes(key)
  assert.equal(showsNotification(open, on(['notifyWaits'])), false, 'the waits switch silences it')
  assert.equal(showsNotification(open, on(['notifyResults'])), true, 'the results switch does not')
})

function memoryStorage(): { data: Record<string, unknown>; get(key: string): Promise<unknown>; set(key: string, value: never): Promise<void> } {
  const data: Record<string, unknown> = {}
  return {
    data,
    get: async (key) => (key in data ? JSON.parse(JSON.stringify(data[key])) : null),
    set: async (key, value) => {
      data[key] = JSON.parse(JSON.stringify(value))
    }
  }
}

test('the sent keys outlive the worker: a new log reads them, a forgotten key can be told again', async () => {
  const storage = memoryStorage()
  const log = new SentLog(storage, () => undefined)
  assert.equal(await log.seeded('/team'), false)
  await log.add('/team', ['report:task_1'], true)
  await log.add('/team', ['review:task_2'])
  const again = new SentLog(storage, () => undefined)
  assert.equal(await again.seeded('/team'), true)
  assert.equal(await again.has('/team', 'report:task_1'), true)
  assert.equal(await again.has('/team', 'review:task_2'), true)
  assert.equal(await again.has('/other', 'report:task_1'), false)
  await again.forget('/team', ['report:task_1'])
  assert.equal(await new SentLog(storage, () => undefined).has('/team', 'report:task_1'), false)
})
