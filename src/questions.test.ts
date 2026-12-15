// The lead's questions to the person: what a read adds and how it numbers them, the answer's refusals, the lead's
// report on an answer, the event log's lines and state/questions.md.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import type { QuestionRecord } from './protocol'
import {
  actedDraft,
  actedOf,
  actionDraft,
  addQuestions,
  answerDue,
  answeredDraft,
  answerRefusal,
  answerRunning,
  askedDraft,
  closeForRemoved,
  CLOSED_HEADING,
  emptyQuestions,
  followCards,
  moveCardQuestions,
  noLead,
  notActed,
  openCounts,
  parseAnswerReport,
  questionsMarkdown,
  questionsOf,
  readQuestions,
  recordAnswer,
  writeQuestions,
  type FinishedTriage,
  type QuestionsState
} from './questions'
import { answerCommand, bracketedLine, parseTriage, questionOpen, questionStatusText } from './shared/model'

const NAMES: Record<string, string> = { '<lead>': 'Lead', '<reviewer>': 'Reviewer' }
const name = (id: string) => NAMES[id] ?? id

const triage = (taskId: string, body: string, patch: Partial<FinishedTriage> = {}): FinishedTriage => ({
  card: 'spec:<worker>-ship-it',
  title: 'Ship it',
  spec: 'tasks/<worker>-ship-it.md',
  triage: `spec:<lead>-triage-ship-it-${taskId}`,
  taskId,
  round: 1,
  lead: '<lead>',
  at: '2026-11-18T10:00:00.000Z',
  items: parseTriage(body).items,
  ...patch
})

const TWO_QUESTIONS = [
  '- [ready-for-agent] Retry on timeout (item 1) — task: Retry the upload',
  '- [ready-for-human] Retry policy (item 2) — Retry a 5xx three times or never? — recommends: three times, with backoff',
  '- [needs-info] Quota (item 3) — What is the provider quota per minute?'
].join('\n')

/** A state seeded with the two questions of one triage, read after the first read (so not quiet). */
function seeded(): QuestionsState {
  const state = emptyQuestions()
  addQuestions(state, [])
  addQuestions(state, [triage('task_3', TWO_QUESTIONS)])
  return state
}

/** A question as the record holds it, for the words the listing shows. */
function questionRecord(n: number, patch: Partial<QuestionRecord> = {}): QuestionRecord {
  return {
    card: 'spec:<worker>-ship-it',
    title: 'Ship it',
    spec: 'tasks/<worker>-ship-it.md',
    n,
    thing: 'Retry policy',
    text: 'Retry a 5xx three times or never?',
    recommends: null,
    outcome: 'ready-for-human',
    line: '- [ready-for-human] Retry policy — Retry a 5xx three times or never?',
    triage: 'spec:<lead>-triage-ship-it-task_3',
    triageTask: null,
    round: 1,
    lead: '<lead>',
    askedAt: '2026-11-18T10:00:00.000Z',
    status: 'open',
    answer: null,
    run: null,
    acted: null,
    closed: null,
    ...patch
  }
}

test('a triage line with `— recommends:` gives a question with that recommendation; the same line without it has none', () => {
  const [withIt, without] = parseTriage(
    '- [ready-for-human] Retry policy (item 1) — Retry a 5xx three times or never? — recommends: three times\n- [ready-for-human] Retry policy (item 1) — Retry a 5xx three times or never?'
  ).items
  assert.deepEqual([withIt.text, withIt.detail, withIt.recommends, withIt.items], ['Retry policy', 'Retry a 5xx three times or never?', 'three times', [1]])
  assert.deepEqual([without.text, without.detail, without.recommends], ['Retry policy', 'Retry a 5xx three times or never?', null])
  const state = emptyQuestions()
  addQuestions(state, [])
  addQuestions(state, [triage('t1', '- [ready-for-human] Retry policy (item 1) — Retry a 5xx? — recommends: three times'), triage('t2', '- [needs-info] Quota (item 1) — What quota?', { at: '2026-11-18T11:00:00.000Z' })])
  assert.deepEqual(
    questionsOf(state, 'spec:<worker>-ship-it').map((question) => [question.n, question.text, question.recommends, question.outcome]),
    [
      [1, 'Retry a 5xx?', 'three times', 'ready-for-human'],
      [2, 'What quota?', null, 'needs-info']
    ]
  )
})

test('questions are numbered per card in the order the triages asked them; a later triage asking an open question word for word adds none; the first read is quiet', () => {
  const state = emptyQuestions()
  const first = addQuestions(state, [triage('task_3', TWO_QUESTIONS)])
  assert.equal(first.quiet, true, 'the first read is no news')
  assert.deepEqual(first.added.map((question) => question.n), [1, 2])
  assert.equal(addQuestions(state, [triage('task_3', TWO_QUESTIONS)]).added.length, 0, 'a triage is read once')
  const later = addQuestions(state, [
    triage('task_5', '- [needs-info] Quota (item 1) — What is the provider  quota per minute?\n- [ready-for-human] Logs (item 2) — Keep the logs a week?', { round: 2, at: '2026-11-18T12:00:00.000Z' }),
    triage('task_9', '- [needs-info] Other (item 1) — Which region?', { card: 'spec:<worker>-other', title: 'Other', spec: 'tasks/<worker>-other.md' })
  ])
  assert.equal(later.quiet, false)
  assert.deepEqual(later.added.map((question) => [question.card, question.n, question.text, question.round]), [
    ['spec:<worker>-other', 1, 'Which region?', 1],
    ['spec:<worker>-ship-it', 3, 'Keep the logs a week?', 2]
  ])
  assert.equal(questionsOf(state, 'spec:<worker>-ship-it')[1].line, '- [needs-info] Quota (item 3) — What is the provider quota per minute?')
  // Once answered, the same question asked again is a new one.
  recordAnswer(questionsOf(state, 'spec:<worker>-ship-it')[1], { kind: 'answer', text: '600', relayedBy: null }, '2026-11-18T13:00:00.000Z')
  assert.deepEqual(addQuestions(state, [triage('task_11', '- [needs-info] Quota (item 1) — What is the provider quota per minute?', { at: '2026-11-18T14:00:00.000Z' })]).added.map((question) => question.n), [4])
})

test('a triage read without its report adds both newly read questions as news once', () => {
  const state = seeded()
  const late = triage('task_5', '- [ready-for-human] Logs — Keep the logs a week?\n- [needs-info] Region — Which region?')
  assert.deepEqual(addQuestions(state, [{ ...late, items: null }]).added, [])
  assert.deepEqual(state.pendingReports, [late.taskId])
  const { added, quiet } = addQuestions(state, [late])
  assert.equal(quiet, false)
  assert.deepEqual(added.map((question) => [question.n, question.text, question.triageTask]), [[3, 'Keep the logs a week?', late.taskId], [4, 'Which region?', late.taskId]])
  assert.deepEqual(addQuestions(state, [late]).added, [])
  assert.deepEqual(state.triages, ['task_3', late.taskId])
  assert.deepEqual(state.pendingReports, [])
})

test('a late triage report skips repeats in every status', () => {
  for (const status of ['open', 'answered', 'acted', 'dismissed', 'closed'] as const) {
    const state = seeded()
    const late = triage('task_5', TWO_QUESTIONS)
    addQuestions(state, [{ ...late, items: null }])
    for (const question of state.questions) {
      if (status === 'closed') question.closed = { by: 'card-removed', relayedBy: null, at: late.at }
      else question.status = status
    }
    assert.deepEqual(addQuestions(state, [late]).added, [], status)
  }
})

test('a late report that asks nothing clears the pending triage', () => {
  const state = seeded()
  const late = triage('task_5', TWO_QUESTIONS)
  addQuestions(state, [{ ...late, items: null }])
  addQuestions(state, [{ ...late, items: null }])
  assert.deepEqual(state.pendingReports, [late.taskId])
  assert.deepEqual(addQuestions(state, [{ ...late, items: [] }]).added, [])
  assert.deepEqual(state.pendingReports, [])
  assert.deepEqual(addQuestions(state, [late]).added, [])
})

test('a listed triage with a question on record adds none even when the question has moved to another card key', () => {
  const state = emptyQuestions()
  const both = triage('task_3', TWO_QUESTIONS)
  addQuestions(state, [triage(both.taskId, TWO_QUESTIONS.split('\n')[1])])
  assert.deepEqual(addQuestions(state, [both]).added, [])
  assert.equal(moveCardQuestions(state, both.card, 'spec:renamed-ship-it', 'tasks/renamed-ship-it.md').moved, 1)
  assert.deepEqual(addQuestions(state, [both]).added, [])
})

test('each refusal of an answer names its reason', () => {
  const state = seeded()
  const card = { title: 'Ship it' }
  const mine = questionsOf(state, 'spec:<worker>-ship-it')
  const answer = (text: string) => ({ kind: 'answer' as const, text, relayedBy: null })
  assert.equal(answerRefusal(card, [], 1, answer('yes')), '"Ship it" has no question from the lead.')
  assert.equal(answerRefusal(card, mine, 3, answer('yes')), '"Ship it" has no question 3: "Ship it" has 2 questions.')
  assert.equal(answerRefusal(card, mine, 1, answer('  ')), 'The answer is empty: give the answer, or close the question with --dismiss.')
  assert.equal(answerRefusal(card, mine, 1, { kind: 'done', text: null, relayedBy: null }), 'Question 1 of "Ship it" cannot be marked done. Only actions for you and answers kept with no lead take --done.')
  assert.equal(answerRefusal(card, mine, 1, answer('three times')), null)
  recordAnswer(mine[0], { kind: 'answer', text: 'three times', relayedBy: '<reviewer>' }, '2026-11-18T13:05:00.000Z')
  assert.match(answerRefusal(card, mine, 1, answer('never'), name) ?? '', /^Question 1 of "Ship it" is already answered by you at \d{4}-\d\d-\d\d \d\d:\d\d, relayed by Reviewer: three times\.$/)
  recordAnswer(mine[1], { kind: 'dismiss', text: null, relayedBy: null }, '2026-11-18T13:06:00.000Z')
  assert.match(answerRefusal(card, mine, 2, answer('600')) ?? '', /^Question 2 of "Ship it" is already dismissed by you at /)
  // A lead that stopped without acting: the question may be answered again.
  mine[0].run = { key: 'spec:<lead>-answer-ship-it-q1', taskId: 'task_7', lead: '<lead>', at: '2026-11-18T13:05:01.000Z' }
  mine[0].acted = notActed('Lead', '2026-11-18T13:10:00.000Z')
  assert.equal(answerRefusal(card, mine, 1, answer('never')), null)
  assert.equal(questionStatusText(mine[0], name), 'answered · Lead did not act on it')
})

test("an answer waits for one lead run; a dismiss closes it; an action stays open until it is done, and --done closes the action", () => {
  const state = seeded()
  const [first, second] = questionsOf(state, 'spec:<worker>-ship-it')
  recordAnswer(first, { kind: 'answer', text: 'three times', relayedBy: null }, '2026-11-18T13:05:00.000Z')
  assert.ok(answerDue(first))
  assert.equal(questionStatusText(first, name), 'answered · Lead acts on it')
  recordAnswer(second, { kind: 'dismiss', text: null, relayedBy: null }, '2026-11-18T13:06:00.000Z')
  assert.ok(!answerDue(second) && !questionOpen(second))
  assert.equal(questionStatusText(second, name), 'dismissed by you')
  first.run = { key: 'spec:<lead>-answer-ship-it-q1', taskId: 'task_7', lead: '<lead>', at: '2026-11-18T13:05:01.000Z' }
  first.acted = actedOf(parseAnswerReport('- [for-you] Retry setting — turn on retries in the provider console — after: Retry the upload'), 'Lead', '2026-11-18T13:20:00.000Z')
  first.status = 'acted'
  assert.ok(questionOpen(first), 'an action for the person is open')
  assert.equal(questionStatusText(first, name), 'action for you · open · after Retry the upload')
  assert.equal(answerCommand(first), 'orchestra-board answer "Ship it" 1 --done')
  assert.deepEqual(openCounts(state), new Map([['spec:<worker>-ship-it', 1]]))
  assert.equal(answerRefusal({ title: 'Ship it' }, [first, second], 1, { kind: 'answer', text: 'ok', relayedBy: null }), 'Question 1 of "Ship it" is an action for you now: mark it done with --done, or close it with --dismiss.')
  assert.equal(answerRefusal({ title: 'Ship it' }, [first, second], 1, { kind: 'done', text: null, relayedBy: null }), null)
  recordAnswer(first, { kind: 'done', text: null, relayedBy: null }, '2026-11-18T14:00:00.000Z')
  assert.ok(!questionOpen(first))
  assert.equal(questionStatusText(first, name), 'done')
})

test("the lead's report on an answer reads as one of four outcomes, each with its own acted line", () => {
  const at = '2026-11-18T13:20:00.000Z'
  const task = parseAnswerReport('Acted.\n\n- [ready-for-agent] Retry policy — retry a 5xx three times — task: Retry a 5xx three times')
  assert.deepEqual(task, { outcome: 'ready-for-agent', thing: 'Retry policy', detail: 'retry a 5xx three times', task: 'Retry a 5xx three times', record: null, after: null })
  assert.equal(actedOf(task, 'Lead', at).text, 'Lead wrote a task from your answer: Retry a 5xx three times')
  const wontfix = parseAnswerReport('- [wontfix] Retries — the person says never — record: out-of-scope/retries.md')
  assert.equal(wontfix?.record, 'out-of-scope/retries.md')
  assert.equal(actedOf(wontfix, 'Lead', at).text, 'Lead recorded your answer as a wontfix: Retries (out-of-scope/retries.md)')
  const forYou = parseAnswerReport('- [for-you] Provider access — grant the team read access to the provider console — after: Retry the upload')
  assert.deepEqual([forYou?.after, actedOf(forYou, 'Lead', at).text], ['Retry the upload', 'Lead says this is for you to do: grant the team read access to the provider console (after Retry the upload)'])
  const none = parseAnswerReport('- [none] Quota — the client already throttles at that rate (src/client.ts)')
  assert.equal(actedOf(none, 'Lead', at).text, 'Lead found nothing to do with your answer: the client already throttles at that rate (src/client.ts)')
  assert.equal(parseAnswerReport('- [blocks] Not an answer outcome'), null)
  assert.equal(actedOf(null, 'Lead', at).outcome, 'not-acted')
  assert.match(noLead('no lead is set in Settings → Decisions', at).text, /act on it yourself\.$/)
})

test('--done refuses answered questions whose outcome is neither an action nor a kept answer', () => {
  const [question] = questionsOf(seeded(), 'spec:<worker>-ship-it')
  const at = '2026-11-18T13:20:00.000Z'
  recordAnswer(question, { kind: 'answer', text: 'three times', relayedBy: null }, at)
  for (const [status, outcome] of [['acted', 'none'], ['answered', 'not-acted']] as const) {
    question.status = status
    question.acted = { outcome, at, text: 'No action taken.' }
    assert.equal(questionOpen(question), false)
    assert.equal(answerRefusal({ title: 'Ship it' }, [question], question.n, { kind: 'done', text: null, relayedBy: null }),
      'Question 1 of "Ship it" cannot be marked done. Only actions for you and answers kept with no lead take --done.')
  }
})

test("the event log's lines: a question numbered of the card's count with its recommendation, an answer with who relayed it, and what the lead did", () => {
  const state = seeded()
  const [first, second] = questionsOf(state, 'spec:<worker>-ship-it')
  const asked = askedDraft(first, 2, 'Lead')
  assert.deepEqual([asked.type, asked.reason, asked.question, asked.of, asked.text, asked.recommends, asked.outcome], ['needs-you', 'question', 1, 2, 'Lead asks (1 of 2): Retry a 5xx three times or never?', 'three times, with backoff', 'ready-for-human'])
  assert.equal(asked.command, 'orchestra-board answer "Ship it" 1 "<answer>"')
  const second2 = askedDraft(second, 2, 'Lead')
  assert.deepEqual([second2.question, second2.of, second2.recommends], [2, 2, null])
  const answered = answeredDraft(first, { kind: 'answer', text: 'three times', relayedBy: '<reviewer>' }, '2026-11-18T13:05:00.000Z', name)
  assert.deepEqual([answered.type, answered.text, answered.relayedBy], ['answered', 'you answered question 1 (relayed by Reviewer): three times', '<reviewer>'])
  assert.equal(answeredDraft(second, { kind: 'dismiss', text: null, relayedBy: null }, '2026-11-18T13:06:00.000Z', name).text, 'you dismissed question 2')
  first.run = { key: 'spec:<lead>-answer-ship-it-q1', taskId: 'task_7', lead: '<lead>', at: '2026-11-18T13:05:01.000Z' }
  first.acted = actedOf(parseAnswerReport('- [for-you] Access — grant read access — after: Retry the upload'), 'Lead', '2026-11-18T13:20:00.000Z')
  first.status = 'acted'
  assert.deepEqual([actedDraft(first, first.acted).type, actedDraft(first, first.acted).text], ['acted', 'Lead says this is for you to do: grant read access (after Retry the upload)'])
  const open = actionDraft(first, false)
  const due = actionDraft(first, true)
  assert.deepEqual([open.type, open.reason, open.text], ['needs-you', 'action', 'action for you (1): grant read access (after Retry the upload)'])
  assert.deepEqual([due.reason, due.due, due.text], ['action', true, 'action 1 is due now that Retry the upload is Done: grant read access (after Retry the upload)'])
  assert.notEqual(open.id, due.id)
  // The after card removed instead of Done: the due line names it as gone, with the same id and data fields.
  const gone = actionDraft(first, true, true)
  assert.equal(gone.text, 'action 1 is due now that Retry the upload is gone: grant read access (after Retry the upload)')
  assert.equal(gone.id, due.id)
  assert.deepEqual([gone.reason, gone.after, gone.due, gone.command, gone.cardName], [due.reason, due.after, due.due, due.command, due.cardName])

  // A pass whose record was not saved reads the same run again later: its lines keep their ids, so the log has each once.
  const later = actedOf(parseAnswerReport('- [for-you] Access — grant read access — after: Retry the upload'), 'Lead', '2026-11-18T13:21:00.000Z')
  assert.equal(actedDraft(first, later).id, actedDraft(first, first.acted).id)
  assert.equal(actionDraft({ ...first, acted: later }, false).id, open.id)
})

test('state/questions.md lists the open questions and actions first, the rest under their own heading; a removed card closes its open ones', async () => {
  const state = seeded()
  addQuestions(state, [triage('task_9', '- [needs-info] Region (item 1) — Which region?', { card: 'spec:<worker>-other', title: 'Other', spec: 'tasks/<worker>-other.md', at: '2026-11-18T11:00:00.000Z' })])
  recordAnswer(questionsOf(state, 'spec:<worker>-ship-it')[1], { kind: 'dismiss', text: null, relayedBy: null }, '2026-11-18T13:06:00.000Z')
  const text = questionsMarkdown(state, name)
  const [open, closed] = text.split(CLOSED_HEADING)
  assert.match(open, /^# Questions for you\n\n2 open: /)
  assert.match(open, /\n## Ship it · question 1 of 2\n\nCard: Ship it \(tasks\/<worker>-ship-it\.md\)\nStatus: open\nAsks: Retry a 5xx three times or never\?\nLead recommends: three times, with backoff\nCommand: orchestra-board answer "Ship it" 1 "<answer>"\n/)
  assert.match(open, /\n## Other · question 1 of 1\n/)
  assert.match(closed, /\n## Ship it · question 2 of 2\n\nCard: Ship it \(tasks\/<worker>-ship-it\.md\)\nStatus: dismissed by you\n/)
  assert.equal(closeForRemoved(state, ['spec:<worker>-other'], '2026-11-18T15:00:00.000Z'), 1)
  const other = questionsOf(state, 'spec:<worker>-other')[0] as QuestionRecord
  assert.equal(questionStatusText(other), 'closed · card removed')
  assert.match(questionsMarkdown(state, name), /^# Questions for you\n\n1 open: /)
  // The files round-trip, and each is written only when its text changed.
  const dir = mkdtempSync(join(tmpdir(), 'questions-'))
  return runWithCleanup(async () => {
    await writeQuestions(dir, state, name)
    assert.deepEqual((await readQuestions(dir)).questions, state.questions)
    assert.equal(readFileSync(join(dir, 'state', 'questions.md'), 'utf8'), questionsMarkdown(state, name))
  }, () => removeTempFolder(dir))
})

test('a question whose answer the lead did not act on shows no command once it is dismissed, and no sentence asks for the refused answer', () => {
  const at = '2026-11-18T13:10:00.000Z'
  const stopped = questionRecord(1, {
    status: 'answered',
    answer: { text: 'Three times.', relayedBy: null, at: '2026-11-18T13:05:00.000Z' },
    acted: notActed('Lead', at)
  })
  const state: QuestionsState = { ...emptyQuestions(), questions: [stopped, questionRecord(2)] }
  let text = questionsMarkdown(state, name)
  assert.match(text, /Status: answered · Lead did not act on it/)
  assert.ok(text.includes('Lead: Lead did not act on your answer: the run stopped without a report. Answer again to start it once more.'))
  assert.ok(text.includes('Command: orchestra-board answer "Ship it" 1 "<answer>"'))
  recordAnswer(stopped, { kind: 'dismiss', text: null, relayedBy: null }, '2026-11-18T13:15:00.000Z')
  text = questionsMarkdown(state, name)
  const [open, closed] = text.split(CLOSED_HEADING)
  assert.match(open, /^# Questions for you\n\n1 open: /)
  assert.match(closed, /Status: dismissed by you/)
  assert.match(closed, /Lead: Lead did not act on your answer: the run stopped without a report\.\n/)
  assert.ok(!closed.includes('Command:'), 'a closed question shows no command')
  assert.ok(!closed.includes('Answer again to start it once more.'), 'no sentence asks for the refused answer')
  assert.match(stopped.acted?.text ?? '', /Answer again to start it once more\.$/, 'the stored record keeps its text')
})

test('a question whose card was removed shows no command and no sentence asks for the refused answer', () => {
  const stopped = questionRecord(1, {
    status: 'answered',
    answer: { text: 'Three times.', relayedBy: null, at: '2026-11-18T13:05:00.000Z' },
    acted: notActed('Lead', '2026-11-18T13:10:00.000Z')
  })
  const state: QuestionsState = { ...emptyQuestions(), questions: [stopped] }
  assert.equal(closeForRemoved(state, [stopped.card], '2026-11-18T15:00:00.000Z'), 1)
  const text = questionsMarkdown(state, name)
  assert.match(text, /Status: closed · card removed/)
  assert.match(text, /Lead: Lead did not act on your answer: the run stopped without a report\./)
  assert.ok(!text.includes('Command:'), 'a closed question shows no command')
  assert.ok(!text.includes('Answer again to start it once more.'), 'no sentence asks for the refused answer')
})

test('an open question, an action for you and an answer kept with no lead each show their command until closed', () => {
  const at = '2026-11-18T13:10:00.000Z'
  const answer = { text: 'Three times.', relayedBy: null, at }
  const state: QuestionsState = {
    ...emptyQuestions(),
    questions: [
      questionRecord(1),
      questionRecord(2, { status: 'acted', answer, acted: { outcome: 'for-you', text: 'Lead says this is for you to do: grant access', at } }),
      questionRecord(3, { status: 'answered', answer, acted: { outcome: 'no-lead', text: 'No lead to act on your answer: act on it yourself.', at } })
    ]
  }
  let text = questionsMarkdown(state, name)
  assert.ok(text.includes('Command: orchestra-board answer "Ship it" 1 "<answer>"'))
  assert.ok(text.includes('Command: orchestra-board answer "Ship it" 2 --done'))
  assert.ok(text.includes('Command: orchestra-board answer "Ship it" 3 --done'))
  for (const question of state.questions) question.closed = { by: 'dismissed', relayedBy: null, at: '2026-11-18T14:00:00.000Z' }
  text = questionsMarkdown(state, name)
  assert.ok(!text.includes('Command:'), text)
  assert.equal((text.match(/Status: dismissed by you/g) ?? []).length, 3)
})

test('a dismiss is taken while the lead still acts on the answer, so a run that never ends leaves the person a way out', () => {
  const state = seeded()
  const [first] = questionsOf(state, 'spec:<worker>-ship-it')
  recordAnswer(first, { kind: 'answer', text: 'three times', relayedBy: null }, '2026-11-18T13:05:00.000Z')
  first.run = { key: 'spec:<lead>-answer-ship-it-q1', taskId: 'task_7', lead: '<lead>', at: '2026-11-18T13:05:01.000Z' }
  assert.ok(answerRunning(first))
  const dismiss = { kind: 'dismiss' as const, text: null, relayedBy: null }
  assert.match(answerRefusal({ title: 'Ship it' }, [first], 1, { kind: 'answer', text: 'never', relayedBy: null }) ?? '', /^Question 1 of "Ship it" is already answered by you at \d{4}-\d\d-\d\d \d\d:\d\d: three times\.$/)
  assert.equal(answerRefusal({ title: 'Ship it' }, [first], 1, dismiss), null)
  recordAnswer(first, dismiss, '2026-11-18T14:00:00.000Z')
  assert.ok(!answerRunning(first) && !questionOpen(first), "the run's report is left alone")
  // Once the lead acted, the answer is settled: a dismiss is refused.
  const [, second] = questionsOf(state, 'spec:<worker>-ship-it')
  recordAnswer(second, { kind: 'answer', text: 'a month', relayedBy: null }, '2026-11-18T13:06:00.000Z')
  second.acted = actedOf(parseAnswerReport('- [none] Quota — already a month'), 'Lead', '2026-11-18T13:20:00.000Z')
  second.status = 'acted'
  assert.match(answerRefusal({ title: 'Ship it' }, [first, second], 2, dismiss) ?? '', /^Question 2 of "Ship it" is already /)
})

test("a card renamed by hand takes its questions along; a card gone without Remove card closes them as card removed", () => {
  const state = seeded()
  const at = '2026-11-18T15:00:00.000Z'
  followCards(state, [{ key: 'spec:<worker>-ship-it', title: 'Ship it', specFile: 'tasks/<worker>-ship-it.md' }], at)
  assert.deepEqual(state.questions.map((question) => [question.card, question.closed]), [['spec:<worker>-ship-it', null], ['spec:<worker>-ship-it', null]])
  followCards(state, [{ key: 'spec:<worker>-ship-it-now', title: 'Ship it', specFile: 'tasks/<worker>-ship-it-now.md' }], at)
  assert.deepEqual(state.questions.map((question) => [question.card, question.spec, question.closed]), [['spec:<worker>-ship-it-now', 'tasks/<worker>-ship-it-now.md', null], ['spec:<worker>-ship-it-now', 'tasks/<worker>-ship-it-now.md', null]])
  followCards(state, [{ key: 'spec:<worker>-other', title: 'Other', specFile: 'tasks/<worker>-other.md' }], at)
  assert.deepEqual(state.questions.map((question) => question.closed?.by), ['card-removed', 'card-removed'])
  assert.deepEqual(openCounts(state), new Map())
})

test("a card Remove card is removing counts as present until it is forgotten, even when another card has its title", () => {
  const state = seeded()
  const at = '2026-11-18T15:00:00.000Z'
  const replacement = { key: 'spec:<worker>-ship-it-replacement', title: 'Ship it', specFile: 'tasks/<worker>-ship-it-replacement.md' }
  // The read no longer holds the card: its spec was deleted a step before Remove card forgets it.
  followCards(state, [replacement], at, ['spec:<worker>-ship-it'])
  assert.deepEqual(state.questions.map((question) => [question.card, question.closed]), [['spec:<worker>-ship-it', null], ['spec:<worker>-ship-it', null]])
  assert.deepEqual(questionsOf(state, replacement.key), [])
  // Remove card then closes them itself.
  assert.equal(closeForRemoved(state, ['spec:<worker>-ship-it'], at), 2)
  assert.deepEqual(state.questions.map((question) => question.closed?.by), ['card-removed', 'card-removed'])
})

test('an answered question moves with a spec renamed by hand, so its answer run starts on the renamed card', () => {
  const state = seeded()
  const at = '2026-11-18T15:00:00.000Z'
  const [answered] = questionsOf(state, 'spec:<worker>-ship-it')
  recordAnswer(answered, { kind: 'answer', text: 'three times', relayedBy: null }, '2026-11-18T13:05:00.000Z')
  const renamed = { key: 'spec:<worker>-ship-it-now', title: 'Ship it', specFile: 'tasks/<worker>-ship-it-now.md' }
  followCards(state, [renamed], at)
  assert.deepEqual(state.questions.map((question) => [question.card, question.spec, question.status, question.closed]), [
    [renamed.key, renamed.specFile, 'answered', null],
    [renamed.key, renamed.specFile, 'open', null]
  ])
  assert.ok(answerDue(questionsOf(state, renamed.key)[0]))
})

test('a question waiting for an inactive lead closes as card removed when its spec is deleted by hand, and one the lead acted on or a dismissed one stays as it is', () => {
  const state = seeded()
  const at = '2026-11-18T15:00:00.000Z'
  const [acted, dismissed] = questionsOf(state, 'spec:<worker>-ship-it')
  acted.acted = actedOf(parseAnswerReport('- [none] Retry policy — already covered'), 'Lead', '2026-11-18T13:20:00.000Z')
  acted.status = 'acted'
  recordAnswer(dismissed, { kind: 'dismiss', text: null, relayedBy: null }, '2026-11-18T13:06:00.000Z')
  addQuestions(state, [triage('task_4', '- [needs-info] Quota (item 1) — What is the quota?')])
  const waiting = state.questions.find((question) => question.n === 3) as QuestionRecord
  recordAnswer(waiting, { kind: 'answer', text: 'a month', relayedBy: null }, '2026-11-18T13:07:00.000Z')
  waiting.status = 'waits-for-lead'
  followCards(state, [], at)
  assert.deepEqual(state.questions.map((question) => [question.n, question.card, question.status, question.closed?.by ?? null]), [
    [1, 'spec:<worker>-ship-it', 'acted', null],
    [2, 'spec:<worker>-ship-it', 'dismissed', 'dismissed'],
    [3, 'spec:<worker>-ship-it', 'waits-for-lead', 'card-removed']
  ])
  assert.equal(questionStatusText(waiting), 'closed · card removed')
})

test("the lead's answer report and the triage report read their bracketed lines alike", () => {
  assert.deepEqual(bracketedLine('1. `[For-you]` Access — grant it'), { outcome: 'for-you', rest: 'Access — grant it' })
  assert.equal(bracketedLine('Access — grant it'), null)
  assert.deepEqual(parseAnswerReport('* [ready-for-agent] Retry — task: "Retry a 5xx."'), { outcome: 'ready-for-agent', thing: 'Retry', detail: '', task: 'Retry a 5xx', record: null, after: null })
  assert.equal(parseTriage('* [ready-for-agent] Retry — task: "Retry a 5xx."').items[0].task, 'Retry a 5xx')
})
