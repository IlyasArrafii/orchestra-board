// The board's event log: each event written once with its fields, also after a reload, nothing written for what a
// board shows the first time, a Done card's events never written again, and the log moved aside past its limit.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import type { Agent, BoardItem, MergeStep, MergeView } from './protocol'
import { boardEvents, type BoardEvent } from './notify'
import { cardDraft, cardsState, cleanupDraft, eventDraft, EventLog, mergeCard, mergeDrafts, resolverAsks, SEEN_FILE, setEventLogLimit, stoppedCheckDraft, type LogDraft, type LogLine } from './event-log'
import { MergeViews } from './merge'

function item(patch: Partial<BoardItem> & { key: string }): BoardItem {
  return {
    column: 'Backlog', state: 'not-started', label: 'Not started', priority: 'P2', persona: 'agent-a', name: patch.key, title: patch.key, specFile: null, specModified: null,
    taskId: null, olderTaskIds: [], runId: null, runObjective: null, status: null, deps: [], createdAt: null, completedAt: null, time: '', report: null,
    review: null, proposedAssignee: null, proposedReviewer: null, dependsOn: [], waitingFor: [], branch: null, reviews: null, reviewRound: null, reviewer: null,
    ...patch
  }
}

/** Task card "Ship it" (tasks/agent-a-ship-it.md) as it is at a step of its way. */
const ship = (patch: Partial<BoardItem> = {}) => item({ key: 'spec:agent-a-ship-it', title: 'Ship it', specFile: 'tasks/agent-a-ship-it.md', ...patch })
const review = (patch: Partial<BoardItem> = {}) =>
  item({ key: 'spec:agent-b-review-ship-it', title: 'Review — Ship it', persona: 'agent-b', specFile: 'tasks/agent-b-review-ship-it.md', reviews: 'tasks/agent-a-ship-it.md', reviewRound: 1, taskId: 'task_2', column: 'In Progress', status: 'dispatched', ...patch })
const triage = (patch: Partial<BoardItem> = {}) =>
  item({ key: 'spec:agent-c-triage-ship-it', title: 'Triage — Ship it', persona: 'agent-c', specFile: 'tasks/agent-c-triage-ship-it.md', triages: 'tasks/agent-a-ship-it.md', triageRound: 1, taskId: 'task_3', column: 'In Progress', status: 'dispatched', ...patch })
const consult = (taskId: string, patch: Partial<BoardItem> = {}) =>
  item({ key: `spec:agent-b-consult-${taskId}`, title: 'Consult — Ship it', persona: 'Agent B', specFile: `tasks/agent-b-consult-${taskId}.md`, consults: 'tasks/agent-a-ship-it.md', consultRound: 1, taskId, column: 'In Progress', status: 'dispatched', brief: '## Question\nUse environment settings?\nOr a config file?\n\n## Context\nThe card.', ...patch })

const NAMES: Record<string, string> = { 'agent-a': 'Agent A', 'agent-b': 'Agent B', 'agent-c': 'Agent C' }
/** The time a read began, as cards.json carries it; the listing tests do not depend on it. */
const READ_AT = '2026-11-09T08:00:00.000Z'
const name = (id: string) => NAMES[id] ?? id
const agents: Agent[] = Object.entries(NAMES).map(([id, name]) => ({ id, name, active: true, role: '', team: null, agent: null, model: null, effort: null, color: '', note: '' }))

function tempFolder(): string {
  return mkdtempSync(join(tmpdir(), 'event-log-'))
}

function lines(folder: string, file = 'events.ndjson'): LogLine[] {
  const path = join(folder, 'state', file)
  if (!existsSync(path)) return []
  const text = readFileSync(path, 'utf8')
  assert.ok(text === '' || text.endsWith('\n'), 'whole lines only')
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as LogLine)
}

/** The board's read: the card of a review or triage is Ship it, by its spec. */
function observer(log: EventLog, folder: string) {
  return (items: BoardItem[], told: BoardEvent[] = []) => {
    const cardOf = (task: BoardItem) => items.find((entry) => entry.specFile && entry.specFile === (task.reviews ?? task.triages)) ?? null
    const drafts = told.flatMap((event) => eventDraft(event, cardOf) ?? [])
    return log.observe(folder, items, drafts, { name, cardOf, agents })
  }
}

const told = (key: string, body: string, about: BoardItem): BoardEvent => ({ key, kind: 'results', title: '', body, tone: 'success', item: about })

const step = (name: string, state: MergeStep['state'], detail = ''): MergeStep => ({ kind: 'check', name, command: null, state, detail, output: '', ms: null, worker: true })
const view = (patch: Partial<MergeView>): MergeView => ({
  key: 'spec:agent-a-ship-it', phase: 'ready', base: 'main', branch: 'orchestra/agent-a-ship-it', commit: null, totals: null, steps: [], conflicts: [], message: null, merge: null, cleanup: null, cleanupLeft: false, resolver: null, updatedAt: '',
  ...patch
})
const SHIP_CARD = { key: 'spec:agent-a-ship-it', title: 'Ship it', spec: 'tasks/agent-a-ship-it.md', round: 1, worker: 'agent-a' }

test('a review reported as failed logs the notice text and waits for you', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const observe = observer(new EventLog(() => undefined), folder)
    const parent = ship()
    const running = review()
    await observe([parent, running])
    const failed = review({ status: 'failed', column: 'Under Review', report: { outcome: 'failed', subject: 'Could not run the checks', body: '', filesModified: [] } })
    const events = boardEvents([failed], { name, cardOf: () => parent, reviewStarts: () => false, waitsForReviewer: () => false })
    await observe([parent, failed], events)
    const line = lines(folder).find((entry) => entry.type === 'failed')
    assert.equal(line?.text, 'Agent B reported the review as failed: Could not run the checks')
    assert.equal(line?.waitsForYou, true)
  }, () => removeTempFolder(folder))
})

test('each event is written once with its fields, and a reload in the middle writes none of them again', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const log = new EventLog(() => undefined)
    const observe = observer(log, folder)
    // The first read of a board is not news.
    const parent = ship()
    await observe([parent, item({ key: 'spec:gone', title: 'Old idea', specFile: 'tasks/gone.md' })])
    assert.deepEqual(lines(folder), [], 'no line for what the board shows the first time')

    // A follow-up and a dependent are added; the old idea is removed by Remove card, which names its replacement.
    const followUp = item({ key: 'spec:retry', title: 'Retry the upload', specFile: 'tasks/retry.md', followUpOf: 'Ship it' })
    const dependent = item({ key: 'spec:docs', title: 'Document it', specFile: 'tasks/docs.md', dependsOn: ['Ship it', 'Nothing like it'] })
    await log.write(folder, [cardDraft(item({ key: 'spec:gone', title: 'Old idea', specFile: 'tasks/gone.md' }), 'removed', 'removed:spec:gone', 'removed from the board; Document it replaces it', { column: null, label: null, replacedBy: 'Document it' })])
    await observe([parent, followUp, dependent])

    // A round starts (the person's Start), the card moves, the worker pauses.
    await log.write(folder, [cardDraft(ship(), 'round-started', 'round:task_1', 'Agent A starts round 1, started by you', { round: 1, column: 'In Progress', label: null, by: 'person' })])
    const running = ship({ column: 'In Progress', label: 'Running', taskId: 'task_1', status: 'dispatched' })
    await observe([running, followUp, dependent])
    // A mark names its agent as the board shows it, by name; the line carries IDs.
    const paused = { ...running, attention: { kind: 'paused' as const, agent: 'Agent A', text: 'The turn ended', at: '2026-11-16T10:00:00Z', reason: 'idle' as const } }
    await observe([paused, followUp, dependent])

    // The round reports; its review starts and finishes; the lead's triage starts and finishes.
    const reported = ship({ column: 'Under Review', label: 'Reported', taskId: 'task_1', status: 'completed', report: { subject: 'feat: ship it', body: '', outcome: 'succeeded' } as BoardItem['report'] })
    await observe([reported, followUp, dependent, review()], [told('report:task_1', 'Ship it: Agent A finished round 1; the review starts', reported)])
    // The reviewer asks the person something: the card shows its review's mark, and the line names the reviewer.
    const asking = { ...reported, reviewer: { key: 'spec:agent-b-review-ship-it', persona: 'agent-b', round: 1, status: 'dispatched' }, attention: { kind: 'escalation' as const, agent: 'Agent B', text: 'Which base?', at: '2026-11-16T11:00:00Z' } }
    await observe([asking, followUp, dependent, review()])
    const reviewed = review({ column: 'Done', status: 'completed', report: { subject: 'Approve with changes: one name', body: '', outcome: 'succeeded' } as BoardItem['report'] })
    await observe([reported, followUp, dependent, reviewed, triage()], [told('review:task_2', 'Ship it: Agent B approves with changes', reviewed)])
    // The lead's triage pauses: its own mark, which the card does not show.
    const triagePaused = triage({ attention: { kind: 'paused', agent: 'Agent C', text: 'The turn ended', at: '2026-11-16T12:00:00Z', reason: 'idle' } })
    await observe([reported, followUp, dependent, reviewed, triagePaused])
    const triaged = triage({
      column: 'Done',
      status: 'completed',
      report: { subject: 'Triaged', body: '- [blocks] The name — it misleads\n- [ready-for-agent] Retry — enhancement — task: Retry the upload\n- [wontfix] Cache — no', outcome: 'succeeded' } as BoardItem['report']
    })
    const afterTriage = [reported, followUp, dependent, reviewed, triaged]
    const triageEvent = told('triage:task_3', 'Ship it: Agent C triaged · 3 items: 1 blocker, 1 task, 1 wontfix; an item blocks the merge', triaged)
    await observe(afterTriage, [triageEvent])

    // The triage sends it back; a reviewer pick waits for the person; a review that failed.
    await log.write(folder, [cardDraft(reported, 'sent-back', 'sent-back:task_4', "sent back to Agent A by Agent C's triage, using no review round; round 2 starts", { round: 2, agents: { worker: 'agent-a', lead: 'agent-c' }, by: 'agent-c', via: 'triage', reviewRound: false })])
    const failedReview = review({ key: 'spec:agent-b-review-ship-it-2', taskId: 'task_5', status: 'failed', reviewRound: 2 })
    await observe([...afterTriage, failedReview], [triageEvent, told('wait:review:task_1', 'Ship it: Agent A finished; pick a reviewer.', reported), told('failed:task_5', "Ship it: Agent B's review failed without a report.", failedReview)])

    // Approve & merge: started, a step running, a conflict, a resolver that reports, the merge and its cleanup.
    const checking = view({ phase: 'checking', steps: [step('The tests', 'running')] })
    await log.write(folder, mergeDrafts(null, checking, SHIP_CARD, 's1'))
    const conflict = view({ phase: 'conflict', steps: [step('The tests', 'passed')], conflicts: ['src/a.ts'] })
    await log.write(folder, mergeDrafts(checking, conflict, SHIP_CARD, 's2'))
    const resolver = { agent: 'agent-a', name: 'Agent A', taskId: 'task_9', startedAt: '', report: null }
    const resolving = view({ phase: 'resolving', conflicts: ['src/a.ts'], resolver })
    await log.write(folder, mergeDrafts(conflict, resolving, SHIP_CARD, 's3'))
    // The resolver ends a turn without reporting, then stays quiet long enough to wait for the person.
    const pausedResolving = view({ phase: 'resolving', conflicts: ['src/a.ts'], resolver: { ...resolver, pausedAt: '2026-11-16T13:00:00Z' } })
    await log.write(folder, mergeDrafts(resolving, pausedResolving, SHIP_CARD, 's3a'))
    const waitingResolver = view({ phase: 'resolving', conflicts: ['src/a.ts'], resolver: { ...resolver, pausedAt: '2026-11-16T13:00:00Z', waiting: true } })
    await log.write(folder, mergeDrafts(pausedResolving, waitingResolver, SHIP_CARD, 's3b'))
    await log.write(folder, mergeDrafts(waitingResolver, waitingResolver, SHIP_CARD, 's3c'))
    const resolved = view({ phase: 'resolved', resolver: { ...resolver, report: 'Rebased on main' } })
    await log.write(folder, mergeDrafts(waitingResolver, resolved, SHIP_CARD, 's4'))
    // A second resolver is gone without a report: the card is back at its conflict.
    const second = { ...resolver, taskId: 'task_10' }
    const resolvingAgain = view({ phase: 'resolving', conflicts: ['src/a.ts'], resolver: second })
    await log.write(folder, mergeDrafts(resolved, resolvingAgain, SHIP_CARD, 's4a'))
    await log.write(folder, mergeDrafts(resolvingAgain, view({ phase: 'conflict', conflicts: ['src/a.ts'], resolver: second }), SHIP_CARD, 's4b'))
    const merged = view({ phase: 'merged', merge: { hash: '0123456789abcdef', at: '' }, cleanup: 'Removed the worktree.' })
    await log.write(folder, mergeDrafts(view({ phase: 'checking' }), merged, SHIP_CARD, 's5'))
    const done = ship({ column: 'Done', label: 'Merged', taskId: 'task_4', olderTaskIds: ['task_1'], status: 'completed' })
    await observe([done, followUp, dependent, reviewed, triaged, failedReview], [triageEvent])

    const written = lines(folder)
    const byType = (type: string) => written.filter((line) => line.type === type)
    assert.deepEqual(
      [...new Set(written.map((line) => line.type))].sort(),
      ['added', 'cleanup', 'failed', 'merge-conflict', 'merge-started', 'merge-step', 'merged', 'moved', 'needs-you', 'paused', 'removed', 'reported', 'resolver-gone', 'resolver-reported', 'resolver-started', 'review-started', 'reviewed', 'round-started', 'sent-back', 'triage-started', 'triaged', 'waits'].sort()
    )
    for (const line of written) {
      assert.ok(!Number.isNaN(Date.parse(line.time)), `${line.id} has an ISO time`)
      assert.ok(line.id && line.card && line.title && typeof line.text === 'string' && line.text && line.agents, `${line.id} has its fields`)
      assert.ok(!line.text.startsWith('Ship it'), 'the text leaves the title out')
    }
    assert.equal(new Set(written.map((line) => line.id)).size, written.length, 'each event once')

    const added = byType('added')
    assert.deepEqual(added.map((line) => line.title), ['Retry the upload', 'Document it'])
    assert.deepEqual(added[0].followUpOf, { text: 'Ship it', key: 'spec:agent-a-ship-it' })
    assert.deepEqual(added[1].dependsOn, [{ text: 'Ship it', key: 'spec:agent-a-ship-it' }, { text: 'Nothing like it', key: null }])
    assert.deepEqual([byType('removed').length, byType('removed')[0].replacedBy], [1, 'Document it'], 'one removal, with its replacement, though the read found it gone too')
    assert.deepEqual(byType('round-started').map((line) => [line.round, line.by, line.agents.worker]), [[1, 'person', 'agent-a']])
    assert.deepEqual(byType('moved').map((line) => [line.column, line.label, (line.from as { column: string }).column]), [['In Progress', 'Running', 'Backlog'], ['Under Review', 'Reported', 'In Progress'], ['Done', 'Merged', 'Under Review']])
    assert.deepEqual(
      byType('paused').map((line) => [line.agents, line.text]),
      [
        [{ worker: 'agent-a' }, 'Agent A paused: the turn ended without a report'],
        [{ worker: 'agent-a', lead: 'agent-c' }, 'Agent C paused: the turn ended without a report'],
        [{ worker: 'agent-a', resolver: 'agent-a' }, 'Agent A paused while resolving the conflicts: the turn ended without a report']
      ]
    )
    assert.deepEqual(
      byType('needs-you').map((line) => [line.agents, line.text]),
      [
        [{ worker: 'agent-a', reviewer: 'agent-b' }, 'Agent B needs you: Which base?'],
        [{ worker: 'agent-a', resolver: 'agent-a' }, 'Agent A needs you: no activity while resolving the conflicts; Continue or Stop it in the Merge section']
      ],
      "the reviewer's question names the reviewer; the waiting resolver is told once"
    )
    assert.deepEqual(byType('resolver-gone').map((line) => [line.agents.resolver, line.text]), [['agent-a', 'Agent A stopped without reporting']])
    assert.deepEqual(byType('reported').map((line) => [line.round, line.subject, line.failed]), [[1, 'feat: ship it', false]])
    assert.deepEqual(byType('review-started').map((line) => [line.agents.reviewer, line.round]), [['agent-b', 1], ['agent-b', 2]])
    assert.deepEqual(byType('reviewed').map((line) => [line.verdict, line.agents.reviewer, line.text]), [['approve-with-changes', 'agent-b', 'Agent B approves with changes']])
    assert.deepEqual(byType('triage-started').map((line) => line.agents.lead), ['agent-c'])
    const [triageLine] = byType('triaged')
    assert.deepEqual([triageLine.summary, triageLine.blocks, triageLine.tasks, triageLine.agents.lead], ['3 items: 1 blocker, 1 task, 1 wontfix', ['The name'], ['Retry the upload'], 'agent-c'])
    assert.deepEqual(byType('sent-back').map((line) => [line.by, line.via, line.reviewRound, line.agents.lead]), [['agent-c', 'triage', false, 'agent-c']])
    assert.deepEqual(byType('waits').map((line) => line.why), ['Agent A finished; pick a reviewer.'])
    assert.deepEqual(byType('failed').map((line) => [line.role, line.agents.reviewer]), [['review', 'agent-b']])
    assert.deepEqual(byType('merge-step').map((line) => [line.step, line.state]), [['The tests', 'running']])
    assert.deepEqual(byType('merge-conflict').map((line) => line.files), [['src/a.ts']], 'back at its conflict after a resolver: no second conflict line')
    assert.deepEqual(byType('resolver-started').map((line) => line.agents.resolver), ['agent-a', 'agent-a'])
    assert.deepEqual(byType('resolver-reported').map((line) => [line.ok, line.text]), [[true, 'Agent A resolved the conflicts: Rebased on main']])
    assert.deepEqual(byType('merged').map((line) => [line.commit, line.column]), [['0123456789abcdef', 'Done']])
    assert.equal(byType('cleanup').length, 1)

    // A reload: a new log reads the same board again, and what the board tells again, and writes nothing.
    const reloaded = new EventLog(() => undefined)
    const again = observer(reloaded, folder)
    await again([done, followUp, dependent, reviewed, triaged, failedReview], [triageEvent, told('review:task_2', 'Ship it: Agent B approves with changes', reviewed)])
    await reloaded.write(folder, [cardDraft(ship(), 'round-started', 'round:task_1', 'Agent A starts round 1, started by you')])
    assert.equal(lines(folder).length, written.length, 'nothing again after the reload')
  }, () => removeTempFolder(folder))
})

test('a read that first shows a verdict and its triage together writes the verdict before the triage start', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const observe = observer(new EventLog(() => undefined), folder)
    const reported = ship({ column: 'Under Review', label: 'Reported', taskId: 'task_1', status: 'completed', report: { subject: 'feat: ship it', body: '', outcome: 'succeeded' } as BoardItem['report'] })
    // The first read is not news, but it remembers the review's start.
    await observe([reported, review()])
    assert.deepEqual(lines(folder), [], 'the first read seeds the card')

    const approved = review({ column: 'Done', status: 'completed', report: { subject: 'Approve: looks right', body: '', outcome: 'succeeded' } as BoardItem['report'] })
    await observe([reported, approved, triage()], [told('review:task_2', 'Ship it: Agent B approves', approved)])
    assert.deepEqual(lines(folder).map((line) => line.type), ['reviewed', 'triage-started'])
    assert.deepEqual(lines(folder).map((line) => [line.verdict, line.agents.lead]), [['approve', undefined], [undefined, 'agent-c']])
  }, () => removeTempFolder(folder))
})

test('a read that first shows a report and its review together writes the report before the review start', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const observe = observer(new EventLog(() => undefined), folder)
    await observe([ship({ column: 'In Progress', label: 'Running', taskId: 'task_1', status: 'dispatched' })])

    const reported = ship({ column: 'Under Review', label: 'Reported', taskId: 'task_1', status: 'completed', report: { subject: 'feat: ship it', body: '', outcome: 'succeeded' } as BoardItem['report'] })
    await observe([reported, review()], [told('report:task_1', 'Ship it: Agent A finished round 1; the review starts', reported)])
    assert.deepEqual(lines(folder).map((line) => line.type), ['moved', 'reported', 'review-started'])
  }, () => removeTempFolder(folder))
})

test('a read that first shows a triage start and its result together keeps the start first', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const observe = observer(new EventLog(() => undefined), folder)
    const reviewed = ship({ column: 'Under Review', label: 'Reported', taskId: 'task_1', status: 'completed' })
    await observe([reviewed])

    const triaged = triage({ column: 'Done', status: 'completed', report: { subject: 'Triaged', body: '- [ready-for-agent] Retry on timeout (item 1) — task: Retry the upload\n', outcome: 'succeeded' } as BoardItem['report'] })
    await observe([reviewed, triaged], [told('triage:task_3', 'Ship it: Agent C triaged · 1 item: 1 task; ready to merge', triaged)])
    assert.deepEqual(lines(folder).map((line) => line.type), ['triage-started', 'triaged'])
  }, () => removeTempFolder(folder))
})

test('a start whose own failure is told first still follows the report or verdict it comes from', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const observe = observer(new EventLog(() => undefined), folder)
    const reported = ship({ column: 'Under Review', label: 'Reported', taskId: 'task_1', status: 'completed', report: { subject: 'feat: ship it', body: '', outcome: 'succeeded' } as BoardItem['report'] })
    // The first read is not news, but it remembers the round's report and the review's start.
    const firstRead = [reported, review()]
    await observe(
      firstRead,
      boardEvents(firstRead, {
        name,
        cardOf: (task) => firstRead.find((entry) => entry.specFile && entry.specFile === (task.reviews ?? task.triages)) ?? null,
        reviewStarts: () => false,
        waitsForReviewer: () => false
      })
    )

    // The lead's triage failed fast, and it is listed before the card: the board tells its failure before the verdict.
    const failedTriage = triage({ status: 'failed', report: null })
    const approved = review({ column: 'Done', status: 'completed', report: { subject: 'Approve: looks right', body: '', outcome: 'succeeded' } as BoardItem['report'] })
    const items = [failedTriage, approved, reported]
    await observe(
      items,
      boardEvents(items, {
        name,
        cardOf: (task) => items.find((entry) => entry.specFile && entry.specFile === (task.reviews ?? task.triages)) ?? null,
        reviewStarts: () => false,
        waitsForReviewer: () => false
      })
    )
    assert.deepEqual(lines(folder).map((line) => line.type), ['reviewed', 'triage-started', 'failed'])
  }, () => removeTempFolder(folder))
})

test('consults log the asking card and round, agent IDs, and one answer per task across reads and reloads', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const card = ship({ persona: 'Agent A', taskId: 'task_2', olderTaskIds: ['task_1'], column: 'In Progress' })
    const observe = observer(new EventLog(() => undefined), folder)
    const started = consult('task_3')
    const old = consult('task_old', { status: 'completed', report: { subject: 'Approve', body: '', outcome: 'succeeded', filesModified: [] } })
    await observe([card, old, { ...started, taskId: null, status: null }])
    assert.deepEqual(lines(folder), [], 'the first read seeds the old consult and the new spec has no task yet')

    await observe([card, old, started])
    const starts = lines(folder)
    assert.equal(starts.length, 1)
    const [start] = starts
    assert.equal(start.type, 'consult-started')
    assert.equal(start.text, 'Agent B was consulted: Use environment settings? Or a config file?')

    const answered = (task: BoardItem, subject: string): BoardItem => ({ ...task, column: 'Done', status: 'completed', report: { subject, body: '', outcome: 'succeeded', filesModified: [] } })
    const next = [
      card,
      old,
      answered(started, 'Approve with changes: Keep the fallback'),
      answered(consult('task_4'), 'Settings advice'),
      answered(consult('task_5', { brief: `## Question\n${'x'.repeat(301)}` }), '**REQUEST CHANGES** — Use a file'),
      answered(consult('task_6'), 'Approved with no changes: Use the environment'),
      answered(consult('task_7'), 'Verdict: Approve')
    ]
    await observe(next)
    const written = lines(folder)
    assert.deepEqual(written.map((line) => line.type), ['consult-started', 'consulted', 'consult-started', 'consulted', 'consult-started', 'consulted', 'consult-started', 'consulted', 'consult-started', 'consulted'])
    assert.equal(written[4].text, `Agent B was consulted: ${'x'.repeat(299)}…`)
    assert.deepEqual(written.filter((line) => line.type === 'consulted').map((line) => [line.verdict, line.text]), [
      ['approve-with-changes', 'Agent B answered (Approve with changes): Keep the fallback'],
      [null, 'Agent B answered (no verdict): Settings advice'],
      ['request-changes', 'Agent B answered (Request changes): Use a file'],
      ['approve', 'Agent B answered (Approve): Use the environment'],
      ['approve', 'Agent B answered (Approve)']
    ])
    for (const line of written) {
      assert.deepEqual([line.card, line.title, line.spec, line.round], [card.key, card.title, card.specFile, 1])
      assert.deepEqual(line.agents, { worker: 'agent-a', consultant: 'agent-b' })
      assert.ok(!('waitsForYou' in line))
    }
    await observe(next)
    await observer(new EventLog(() => undefined), folder)(next)
    assert.deepEqual(lines(folder), written)
  }, () => removeTempFolder(folder))
})

test('a consult names the worker from the asking round’s title', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const card = ship({
      persona: 'Agent A', taskId: 'task_2', olderTaskIds: ['task_1'], column: 'In Progress',
      rounds: [{ round: 1, taskId: 'task_1', title: 'Agent C: Ship it', status: 'completed', createdAt: null, completedAt: null, report: null }]
    })
    const observe = observer(new EventLog(() => undefined), folder)
    await observe([card])
    await observe([card, consult('task_3', { status: 'completed', report: { subject: 'Approve', body: '', outcome: 'succeeded', filesModified: [] } })])
    assert.deepEqual(lines(folder).map((line) => [line.type, line.round, line.agents]), [
      ['consult-started', 1, { worker: 'agent-c', consultant: 'agent-b' }],
      ['consulted', 1, { worker: 'agent-c', consultant: 'agent-b' }]
    ])
  }, () => removeTempFolder(folder))
})

test('existing event memory seeds historical consults once and logs later changes', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const card = ship({ taskId: 'task_1', column: 'In Progress', label: 'Running' })
    await observer(new EventLog(() => undefined), folder)([card])

    const memoryPath = join(folder, 'state', SEEN_FILE)
    const memory = JSON.parse(readFileSync(memoryPath, 'utf8')) as { consults?: true }
    delete memory.consults
    writeFileSync(memoryPath, JSON.stringify(memory))

    const report = { subject: 'Approve: Keep the default', body: '', outcome: 'succeeded' as const, filesModified: [] }
    const answered = consult('task_2', { column: 'Done', status: 'completed', report })
    const failed = consult('task_3', { column: 'Under Review', status: 'failed' })
    const open = consult('task_4')
    const moved = { ...card, label: 'Rework' }
    const observe = observer(new EventLog(() => undefined), folder)
    await observe([moved, answered, failed, open])
    assert.deepEqual(lines(folder).map((line) => line.type), ['moved'])

    const next = [moved, answered, failed, { ...open, column: 'Done' as const, status: 'completed', report }, consult('task_5')]
    const reloaded = observer(new EventLog(() => undefined), folder)
    await reloaded(next)
    const written = lines(folder)
    assert.deepEqual(written.slice(1).map((line) => [line.type, line.id]), [
      ['consulted', 'consult:task_4:end'],
      ['consult-started', 'consult:task_5:start']
    ])
    await reloaded(next)
    await observer(new EventLog(() => undefined), folder)(next)
    assert.deepEqual(lines(folder), written)
  }, () => removeTempFolder(folder))
})

test('a failed, cancelled or ended consult without a report logs one failure for the worker', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const card = ship({ taskId: 'task_1', column: 'In Progress' })
    const observe = observer(new EventLog(() => undefined), folder)
    await observe([card])
    const running = [consult('task_2'), consult('task_3'), consult('task_4')]
    await observe([card, ...running])
    const stopped: BoardItem[] = [
      card,
      { ...running[0], column: 'Under Review', state: 'failed', status: 'failed' },
      { ...running[1], column: 'Done', state: 'cancelled', status: 'cancelled' },
      { ...running[2], column: 'Under Review', state: 'failed', status: 'blocked', workerEnded: true }
    ]
    await observe(stopped)
    const written = lines(folder)
    assert.deepEqual(written.map((line) => line.type), ['consult-started', 'consult-started', 'consult-started', 'failed', 'failed', 'failed'])
    for (const failure of written.slice(3)) {
      assert.equal(failure.card, card.key)
      assert.equal(failure.role, 'consult')
      assert.deepEqual(failure.agents, { worker: 'agent-a', consultant: 'agent-b' })
      assert.equal(failure.text, 'Agent B stopped without answering the consult')
      assert.ok(!('waitsForYou' in failure))
    }
    await observe(stopped)
    await observer(new EventLog(() => undefined), folder)(stopped)
    assert.deepEqual(lines(folder), written)
  }, () => removeTempFolder(folder))
})

test('with no memory on a board with history nothing is written; one new report after that is one line', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const log = new EventLog(() => undefined)
    const observe = observer(log, folder)
    const merged = item({ key: 'spec:old', title: 'Old work', specFile: 'tasks/old.md', column: 'Done', label: 'Merged', taskId: 'task_1', status: 'completed' })
    const oldReview = review({ key: 'spec:review-old', reviews: 'tasks/old.md', taskId: 'task_2', column: 'Done', status: 'completed', report: { subject: 'Approve', body: '', outcome: 'succeeded' } as BoardItem['report'] })
    const reported = ship({ column: 'Under Review', label: 'Reported', taskId: 'task_3', status: 'completed' })
    const history = [merged, oldReview, reported, ship({ key: 'spec:next', title: 'Next', specFile: 'tasks/next.md' })]
    const oldTold = [told('review:task_2', 'Old work: Agent B approves; ready to merge', oldReview), told('report:task_3', 'Ship it: Agent A finished round 1; it is under review', reported)]
    await observe(history, oldTold)
    assert.deepEqual(lines(folder), [])

    const working = ship({ key: 'spec:next', title: 'Next', specFile: 'tasks/next.md', column: 'Under Review', label: 'Reported', taskId: 'task_4', status: 'completed' })
    await observe([merged, oldReview, reported, working], [...oldTold, told('report:task_4', 'Next: Agent A finished round 1; it is under review', working)])
    assert.deepEqual(lines(folder).map((line) => line.id), ['moved:spec:next:1:Backlog/Not started>Under Review/Reported', 'report:task_4'])

    // A Done card's review keeps coming from the read: never written again, also after a reload.
    for (let pass = 0; pass < 3; pass += 1) await observer(new EventLog(() => undefined), folder)([merged, oldReview, reported, working], oldTold)
    assert.equal(lines(folder).length, 2)
  }, () => removeTempFolder(folder))
})

test("a Done card's past review is never written: not on the first read with no memory, not on later reads, not after its line left both log files", async () => {
  const folder = tempFolder()
  setEventLogLimit(700)
  return runWithCleanup(async () => {
    const cardOf = (task: BoardItem, items: BoardItem[]) => items.find((entry) => entry.specFile && entry.specFile === (task.reviews ?? task.triages)) ?? null
    /** One refresh as the worker runs it: notifyBoard hands the read and every told event to observe, and only to it. */
    const refresh = (log: EventLog, items: BoardItem[], events: BoardEvent[]) =>
      log.observe(folder, items, events.flatMap((event) => eventDraft(event, (task) => cardOf(task, items)) ?? []), { name, cardOf: (task) => cardOf(task, items) })
    const merged = ship({ column: 'Done', label: 'Merged', taskId: 'task_1', status: 'completed' })
    const doneReview = review({ column: 'Done', status: 'completed', report: { subject: 'Approve: fine', body: '', outcome: 'succeeded' } as BoardItem['report'] })
    const reviewTold = told('review:task_2', 'Ship it: Agent B approves; ready to merge', doneReview)

    // The upgrade: a board with history and no memory. The first refresh seeds; the next ones write nothing.
    let log = new EventLog(() => undefined)
    for (let pass = 0; pass < 3; pass += 1) await refresh(log, [merged, doneReview], [reviewTold])
    assert.deepEqual(lines(folder), [])

    // A new card's report is one line.
    const other = item({ key: 'spec:other', title: 'Other', specFile: 'tasks/other.md', column: 'Under Review', label: 'Reported', taskId: 'task_3', status: 'completed' })
    await refresh(log, [merged, doneReview, other], [reviewTold, told('report:task_3', 'Other: Agent A finished round 1; it is under review', other)])
    assert.deepEqual(lines(folder).filter((line) => line.type === 'reported').map((line) => line.id), ['report:task_3'])

    // Other's review is written while it is open; Other is merged; enough lines follow that its review leaves both files.
    const otherReview = review({ key: 'spec:agent-b-review-other', reviews: 'tasks/other.md', taskId: 'task_4', column: 'Done', status: 'completed', report: { subject: 'Approve: fine', body: '', outcome: 'succeeded' } as BoardItem['report'] })
    const otherTold = told('review:task_4', 'Other: Agent B approves; ready to merge', otherReview)
    await refresh(log, [merged, doneReview, other, otherReview], [reviewTold, otherTold])
    const otherDone = { ...other, column: 'Done' as const, label: 'Merged' }
    await refresh(log, [merged, doneReview, otherDone, otherReview], [reviewTold, otherTold])
    assert.equal([...lines(folder, 'events.1.ndjson'), ...lines(folder)].filter((line) => line.id === 'review:task_4').length, 1, 'written once while Other was open')
    for (let n = 10; n < 16; n += 1) await log.write(folder, [cardDraft(ship(), 'round-started', `round:task_${n}`, 'Agent A starts a round, started by the board')])
    assert.ok(![...lines(folder), ...lines(folder, 'events.1.ndjson')].some((line) => line.id === 'review:task_4'), 'the line is gone from both files')
    log = new EventLog(() => undefined)
    for (let pass = 0; pass < 2; pass += 1) await refresh(log, [merged, doneReview, otherDone, otherReview], [reviewTold, otherTold])
    assert.ok(![...lines(folder), ...lines(folder, 'events.1.ndjson')].some((line) => line.type === 'reviewed'), 'no review of a Done card comes back')
  }, () => {
    setEventLogLimit(null)
    removeTempFolder(folder)
  })
})

test('past the size limit the log moves to events.1.ndjson, and the next event starts a new events.ndjson', async () => {
  const folder = tempFolder()
  setEventLogLimit(600)
  return runWithCleanup(async () => {
    const log = new EventLog(() => undefined)
    const draft = (n: number): LogDraft => cardDraft(ship(), 'round-started', `round:task_${n}`, `Agent A starts round ${n}, started by the board`, { round: n })
    await log.write(folder, [draft(1), draft(2)])
    const first = lines(folder)
    assert.equal(first.length, 2)
    assert.ok(!existsSync(join(folder, 'state', 'events.1.ndjson')))
    await log.write(folder, [draft(3), draft(4)])
    assert.deepEqual(lines(folder, 'events.1.ndjson').map((line) => line.id), ['round:task_1', 'round:task_2'], 'the full log moved whole')
    assert.deepEqual(lines(folder).map((line) => line.id), ['round:task_3', 'round:task_4'], 'a new log')
    await log.write(folder, [draft(5), draft(6)])
    assert.deepEqual(lines(folder, 'events.1.ndjson').map((line) => line.id), ['round:task_3', 'round:task_4'], 'the older one replaced')
    assert.deepEqual(lines(folder).map((line) => line.id), ['round:task_5', 'round:task_6'])
    // An event in the moved log is still written once.
    await new EventLog(() => undefined).write(folder, [draft(4)])
    assert.equal(lines(folder).length, 2)
  }, () => {
    setEventLogLimit(null)
    removeTempFolder(folder)
  })
})

test("cards.json lists each card with its links as card keys, and each review, triage and consult with whether it is open", () => {
  const parent = ship({ column: 'Under Review', taskId: 'task_1', reviewer: { key: 'spec:agent-b-review-ship-it', persona: 'agent-b', round: 1, status: 'dispatched' } })
  const followUp = item({ key: 'spec:retry', title: 'Retry the upload', specFile: 'tasks/retry.md', followUpOf: 'Ship it' })
  const dependent = item({ key: 'spec:docs', title: 'Document it', specFile: 'tasks/docs.md', dependsOn: ['tasks/agent-a-ship-it.md'] })
  const running = review()
  const finished = triage({ column: 'Done', status: 'completed' })
  const state = cardsState([parent, followUp, dependent, running, finished], (task) => (task.reviews || task.triages ? parent : null), new Map([['spec:agent-a-ship-it', 'agent-c']]), READ_AT)
  assert.deepEqual(
    state.cards.map((card) => [card.key, card.column, card.worker, card.reviewer, card.followUpOf?.key ?? null, card.dependsOn.map((link) => link.key), card.resolver]),
    [
      ['spec:agent-a-ship-it', 'Under Review', 'agent-a', 'agent-b', null, [], 'agent-c'],
      ['spec:retry', 'Backlog', 'agent-a', null, 'spec:agent-a-ship-it', [], null],
      ['spec:docs', 'Backlog', 'agent-a', null, null, ['spec:agent-a-ship-it'], null]
    ]
  )
  assert.deepEqual(
    state.tasks.map((task) => [task.kind, task.card, task.agent, task.open]),
    [
      ['review', 'spec:agent-a-ship-it', 'agent-b', true],
      ['triage', 'spec:agent-a-ship-it', 'agent-c', false]
    ]
  )
})

test('publishing the same merge at different times logs its commit once', async () => {
  const folder = tempFolder()
  await runWithCleanup(async () => {
    const log = new EventLog(() => {})
    const commit = '0123456789abcdef'
    const viewOfMerge = view({ phase: 'merged', merge: { hash: commit, at: 's1' } })
    await log.write(folder, mergeDrafts(null, viewOfMerge, SHIP_CARD, 's1'))
    await log.write(folder, mergeDrafts(null, viewOfMerge, SHIP_CARD, 's2'))
    const otherCommit = '0123456fedcba987'
    await log.write(folder, mergeDrafts(null, { ...viewOfMerge, merge: { hash: otherCommit, at: 's3' } }, SHIP_CARD, 's3'))
    assert.deepEqual(lines(folder).map((line) => [line.type, line.commit]), [['merged', commit], ['merged', otherCommit]])
  }, () => removeTempFolder(folder))
})

test('the Merge section: a resolver at a usage limit with a reset is one paused line, however many copies arrive, and no needs-you line', () => {
  const resolver = { agent: 'agent-a', name: 'Agent A', taskId: 'task_9', startedAt: '', report: null }
  const resolving = view({ phase: 'resolving', resolver })
  const limit = view({ phase: 'resolving', resolver: { ...resolver, pausedAt: '2026-11-16T13:00:00Z', waiting: false, resets: '6:40pm (Asia/Jakarta)', resetAt: '2026-11-16T11:40:00.000Z' } })
  for (const stamp of ['s', 's2']) {
    assert.deepEqual(mergeDrafts(resolving, limit, SHIP_CARD, stamp).map((draft) => draft.id), [
      `merge:${SHIP_CARD.key}:resolver:${resolver.taskId}:limit:2026-11-16T11:40:00.000Z`
    ])
  }
  assert.deepEqual(
    mergeDrafts(resolving, limit, SHIP_CARD, 's').map((draft) => [draft.type, draft.reason, draft.waitsForYou, draft.text]),
    [['paused', 'limit', undefined, 'Agent A paused at a usage limit while resolving the conflicts (resets 6:40pm (Asia/Jakarta))']]
  )
  // A second copy of the same reset, with a newer pause time, says nothing either.
  const limitResolver = limit.resolver as NonNullable<MergeView['resolver']>
  const copy = { ...limit, resolver: { ...limitResolver, pausedAt: '2026-11-16T13:05:00Z' } }
  assert.deepEqual(mergeDrafts(limit, copy, SHIP_CARD, 's2'), [], 'the same reset is told once')
  // A new limit brings a new reset, and so a new line.
  const again = { ...limit, resolver: { ...limitResolver, pausedAt: '2026-11-16T14:00:00Z', resetAt: '2026-11-16T15:40:00.000Z' } }
  assert.deepEqual(mergeDrafts(limit, again, SHIP_CARD, 's3').map((draft) => [draft.type, draft.reason]), [['paused', 'limit']])
  // A limit with no reset time is the question resolverAsks writes, as today.
  assert.deepEqual(mergeDrafts(resolving, view({ phase: 'resolving', resolver: { ...resolver, pausedAt: '2026-11-16T13:00:00Z', waiting: true } }), SHIP_CARD, 's4'), [])
})

test("the event log names the checkout, its files with kinds, and its branch", () => {
  const name = "Team's checkout is clean and on main"
  const clean = { root: '/work/checkout', base: 'main', branch: 'main', files: [], more: 0 }
  const files = [
    { path: 'Board', kind: 'untracked', empty: true },
    { path: 'README.md', kind: 'modified', empty: false },
    { path: 'added.txt', kind: 'added', empty: false },
    { path: 'old.txt', kind: 'deleted', empty: false },
    { path: 'new.txt', kind: 'renamed', empty: false },
    { path: 'hidden.txt', kind: 'conflicted', empty: false }
  ] as const
  const cases = [
    {
      checkout: { ...clean, files: files.slice(0, 2) },
      detail: '2 uncommitted files.',
      expected: '/work/checkout: 2 uncommitted files: Board (untracked, empty file), README.md (modified)'
    },
    {
      checkout: { ...clean, files: [...files], more: 3 },
      detail: '9 uncommitted files.',
      expected: '/work/checkout: 9 uncommitted files: Board (untracked, empty file), README.md (modified), added.txt (added), old.txt (deleted), new.txt (renamed) and 4 more'
    },
    {
      checkout: { ...clean, branch: 'other' },
      detail: 'it is on other, not main.',
      expected: '/work/checkout: it is on other, not main'
    },
    {
      checkout: { ...clean, branch: 'other', files: [files[1]] },
      detail: '1 uncommitted file; it is on other, not main.',
      expected: '/work/checkout: it is on other, not main, with 1 uncommitted file: README.md (modified)'
    },
    { detail: '1 uncommitted file.', expected: '1 uncommitted file.' }
  ]
  const checking = view({ phase: 'checking' })
  for (const { checkout, detail, expected } of cases) {
    const failed = view({ phase: 'failed', steps: [{ ...step(name, 'failed', detail), ...(checkout && { checkout }) }] })
    assert.deepEqual(mergeDrafts(checking, failed, SHIP_CARD, 's').map((draft) => draft.text), [
      `${name}: failed (${expected})`
    ])
  }
})

test('the Merge section: a failed step, a refusal with no step and a resolver gone are each told once', () => {
  const checking = view({ phase: 'checking', steps: [step('The tests', 'running')] })
  const failed = view({ phase: 'failed', steps: [step('The tests', 'failed', 'exit 1')] })
  assert.deepEqual(mergeDrafts(checking, failed, SHIP_CARD, 's').map((draft) => [draft.type, draft.text]), [['merge-step', 'The tests: failed (exit 1)']])
  assert.deepEqual(mergeDrafts(failed, failed, SHIP_CARD, 't'), [], 'the same section again says nothing')
  const refused = view({ phase: 'failed', message: 'The checkout is dirty.' })
  assert.deepEqual(mergeDrafts(view({ phase: 'checking' }), refused, SHIP_CARD, 's').map((draft) => [draft.type, draft.text]), [['merge-step', 'nothing was merged: The checkout is dirty.']])
  const resolver = { agent: 'agent-a', name: 'Agent A', taskId: 'task_9', startedAt: '', report: null }
  const gone = mergeDrafts(view({ phase: 'resolving', resolver }), view({ phase: 'conflict', resolver, conflicts: ['a.ts'] }), SHIP_CARD, 's')
  assert.deepEqual(gone.map((draft) => [draft.type, draft.agents.resolver]), [['resolver-gone', 'agent-a']], 'back at its conflict: no second conflict line')

  // A resolver's question pauses it and makes it wait for the person at once: no idle lines, the board logs the question.
  const asked = view({ phase: 'resolving', resolver: { ...resolver, pausedAt: '2026-11-16T13:00:00Z', waiting: true } })
  assert.deepEqual(mergeDrafts(view({ phase: 'resolving', resolver }), asked, SHIP_CARD, 's'), [])
  const question = resolverAsks(SHIP_CARD, resolver, '2026-11-16T13:00:00Z', 'Keep which side of src/a.ts?')
  assert.deepEqual([question.type, question.agents, question.text], ['needs-you', { worker: 'agent-a', resolver: 'agent-a' }, 'Agent A needs you while resolving the conflicts: Keep which side of src/a.ts?'])
})

test('a start writes the failure of a merge stopped while its checks ran, and nothing for a view in another phase', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const resolver = { agent: 'agent-b', name: 'Agent B', taskId: 'task_7', startedAt: '', report: null }
    const store: Record<string, unknown> = {
      mergeViews: {
        [folder]: {
          'spec:agent-a-ship-it': view({ phase: 'checking', steps: [step('The tests', 'running')], updatedAt: '2026-11-20T10:00:00.000Z' }),
          'spec:agent-b-other': view({ key: 'spec:agent-b-other', phase: 'resolving', resolver, updatedAt: '2026-11-20T09:00:00.000Z' })
        }
      }
    }
    const storage = { get: async (key: string) => store[key], set: async (key: string, value: unknown) => void (store[key] = value) }
    const stopped = await new MergeViews(storage, () => undefined).stoppedChecks(folder)
    assert.deepEqual(stopped.map((entry) => entry.key), ['spec:agent-a-ship-it'], 'only the view saved while its checks ran')

    const log = new EventLog(() => undefined)
    await log.write(folder, stopped.map((entry) => stoppedCheckDraft(entry, mergeCard(entry.key, ship()))))
    const written = lines(folder)
    assert.deepEqual(written.map((line) => [line.card, line.type, line.state]), [['spec:agent-a-ship-it', 'merge-step', 'failed']])
    assert.ok(written[0].text.startsWith('nothing was merged: '), written[0].text)
    assert.equal(written[0].waitsForYou, true)
    assert.ok(!lines(folder).some((line) => line.card === 'spec:agent-b-other'))

    // A second start from the same stored views, with nothing saved in between and a new log that writes what the
    // files hold, writes none again.
    const again = await new MergeViews(storage, () => undefined).stoppedChecks(folder)
    assert.equal(again.length, 1)
    await new EventLog(() => undefined).write(folder, again.map((entry) => stoppedCheckDraft(entry, mergeCard(entry.key, ship()))))
    assert.equal(lines(folder).length, 1)
  }, () => removeTempFolder(folder))
})

test('the log marks the lines that wait for you, and no others', () => {
  const card = ship({
    column: 'Under Review',
    state: 'reviewed',
    taskId: 'task_2',
    olderTaskIds: ['task_1'],
    status: 'completed',
    reviewer: { key: 'spec:agent-b-review-ship-it-r2', persona: 'agent-b', round: 2, status: 'completed' }
  })
  const reviewItem = review({ key: 'spec:agent-b-review-ship-it-r2', reviewRound: 2, status: 'completed', report: { outcome: 'succeeded', subject: 'Request changes: fix it', body: '', filesModified: [] } })
  const cardOf = (entry: BoardItem) => (entry.reviews ? card : entry)
  const markOf = (event: BoardEvent) => eventDraft(event, cardOf)?.waitsForYou

  // A held report, a review left with changes, and a reviewer wait carry the mark.
  assert.equal(markOf({ ...told('report:task_2', 'Ship it: Agent A finished round 2; review rounds used (1 of 1), it waits for you', card), waitsForYou: true }), true)
  assert.equal(markOf({ ...told('review:task_r2', 'Ship it: Agent B requests changes; review rounds used (1 of 1), it waits for you', reviewItem), waitsForYou: true }), true)
  assert.equal(markOf(told('wait:review:task_2', 'Ship it: Agent A finished; pick a reviewer.', card)), true)
  // A failed worker, a failed step, a refusal, a conflict and a resolver that could not finish wait for you too.
  const failed = ship({ column: 'Under Review', taskId: 'task_3', status: 'failed', report: null })
  assert.equal(markOf(told('failed:task_3', 'Ship it: Agent A failed without a report in round 1.', failed)), true)
  const checking = view({ phase: 'checking', steps: [step('The tests', 'running')] })
  const failure = view({ phase: 'failed', steps: [step('The tests', 'failed', 'exit 1')] })
  assert.deepEqual(
    mergeDrafts(checking, failure, SHIP_CARD, 's').map((draft) => [draft.type, draft.waitsForYou]),
    [['merge-step', true]]
  )
  assert.deepEqual(
    mergeDrafts(checking, view({ phase: 'failed', message: 'The checkout is dirty.' }), SHIP_CARD, 's').map((draft) => [draft.type, draft.waitsForYou]),
    [['merge-step', true]]
  )
  assert.deepEqual(
    mergeDrafts(view({ phase: 'checking' }), view({ phase: 'conflict', steps: [step('Conflicts with main', 'failed')], conflicts: ['src/a.ts'] }), SHIP_CARD, 's').map((draft) => [draft.type, draft.waitsForYou]),
    [['merge-step', undefined], ['merge-conflict', true]],
    'the conflict renames and fails the trial step: the conflict line is the one marked wait'
  )
  const resolver = { agent: 'agent-a', name: 'Agent A', taskId: 'task_9', startedAt: '', report: null }
  const gone = mergeDrafts(view({ phase: 'resolving', resolver }), view({ phase: 'conflict', resolver, conflicts: ['a.ts'] }), SHIP_CARD, 's')
  assert.deepEqual(gone.map((draft) => [draft.type, draft.waitsForYou]), [['resolver-gone', true]])
  const couldNot = mergeDrafts(view({ phase: 'resolving', resolver }), view({ phase: 'conflict', resolver: { ...resolver, report: 'Both sides need it.' }, conflicts: ['a.ts'] }), SHIP_CARD, 's')
  assert.deepEqual(couldNot.map((draft) => [draft.type, draft.waitsForYou]), [['resolver-reported', true]])
  const resolved = mergeDrafts(view({ phase: 'resolving', resolver }), view({ phase: 'resolved', resolver: { ...resolver, report: 'Both sides kept.' } }), SHIP_CARD, 's')
  assert.deepEqual(resolved.map((draft) => [draft.type, draft.waitsForYou]), [['resolver-reported', undefined]])

  // No mark: a report whose review starts, a verdict within the rounds, the report that says it waits for a reviewer,
  // and a running step.
  assert.equal(markOf(told('report:task_2', 'Ship it: Agent A finished round 2; the review starts', card)), undefined)
  assert.equal(markOf(told('review:task_r2', 'Ship it: Agent B requests changes', reviewItem)), undefined)
  assert.equal(markOf(told('report:task_2', 'Ship it: Agent A finished round 2; waits for a reviewer', card)), undefined)
  assert.deepEqual(
    mergeDrafts(null, checking, SHIP_CARD, 's').map((draft) => [draft.type, draft.waitsForYou]),
    [['merge-started', undefined], ['merge-step', undefined]]
  )
})

test('a stopped worker writes one marked wait: its failed task line, not its attention line too', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const log = new EventLog(() => undefined)
    const observe = observer(log, folder)
    await observe([ship({ column: 'In Progress', label: 'Running', taskId: 'task_1', status: 'dispatched' })])
    const stopped = ship({
      column: 'In Progress',
      label: 'Worker stopped',
      taskId: 'task_1',
      status: 'failed',
      report: null,
      attention: { kind: 'stopped', agent: 'Agent A', text: "Agent A's process exited without a report.", at: '2026-11-21T08:00:00Z' }
    })
    await observe([stopped], [told('failed:task_1', 'Ship it: Agent A failed without a report in round 1.', stopped)])
    const written = lines(folder)
    assert.equal(written.filter((line) => line.waitsForYou === true).length, 1, 'one wait, one line')
    assert.equal(written.find((line) => line.waitsForYou)?.role, 'work', "the task's failed line keeps the mark")
    assert.equal(written.filter((line) => line.id.startsWith('attention:')).length, 1, 'the stop is still written')
  }, () => removeTempFolder(folder))
})

test('a consult failure leaves the card’s stopped-worker mark intact across reads', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const log = new EventLog(() => undefined)
    const observe = observer(log, folder)
    const running = ship({ column: 'In Progress', label: 'Running', taskId: 'task_1', status: 'dispatched' })
    await observe([running])
    const mark = { kind: 'stopped' as const, agent: 'Agent A', text: "Agent A's process exited without a report.", at: '2026-11-21T08:00:00Z' }
    // First read: the mark, with Orca still showing the task as dispatched.
    const stoppedConsult = consult('task_2', { column: 'Under Review', status: 'failed' })
    await observe([ship({ column: 'In Progress', label: 'Worker stopped', taskId: 'task_1', status: 'dispatched', attention: mark }), stoppedConsult])
    assert.equal(lines(folder).find((line) => line.role === 'consult')?.type, 'failed')
    assert.equal(lines(folder).find((line) => line.role === 'consult')?.waitsForYou, undefined)
    // Second read: Orca shows the task failed, and the attention line is not drafted again.
    const failed = ship({ column: 'Under Review', label: 'Failed: needs a look', taskId: 'task_1', status: 'failed', report: null, attention: mark })
    await observe([failed], [told('failed:task_1', 'Ship it: Agent A failed without a report in round 1.', failed)])
    const written = lines(folder)
    const marked = written.filter((line) => line.waitsForYou === true)
    assert.equal(marked.length, 1, 'one wait, one line')
    assert.ok(marked[0].id.startsWith('attention:'), 'the stop mark was written first and keeps the mark')
    assert.equal(written.find((line) => line.id === 'failed:task_1')?.waitsForYou, undefined, "the task's failed line is the second line")
  }, () => removeTempFolder(folder))
})

test("a task Retry starts again that fails again is written again, once, also after a reload", async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const log = new EventLog(() => undefined)
    const observe = observer(log, folder)
    const running = ship({ column: 'In Progress', label: 'Running', taskId: 'task_1', status: 'dispatched' })
    await observe([running])
    const failed = ship({ column: 'In Progress', label: 'Failed', taskId: 'task_1', status: 'failed' })
    const failure = told('failed:task_1', 'Ship it: Agent A failed without a report in round 1.', failed)
    await observe([failed], [failure])
    await observe([failed], [failure])
    // Retry: the same Orca task runs again, and fails again.
    await log.forget(folder, ['failed:task_1'])
    await observe([running])
    await observe([failed], [failure])
    await observer(new EventLog(() => undefined), folder)([failed], [failure])
    assert.deepEqual(lines(folder).filter((line) => line.type === 'failed').map((line) => line.id), ['failed:task_1', 'failed:task_1#1'])
  }, () => removeTempFolder(folder))
})

test('cards.json lists a work card with no spec file, each round oldest first with spec null, and a follow-up links to its later round; a spec-less review is a task of none', () => {
  const round1 = item({ key: 'task:task_1', title: 'Agent A: Ship it', column: 'Done', state: 'inline-done', taskId: 'task_1', createdAt: '2026-11-09T08:00:00Z' })
  const round2 = item({ key: 'task:task_2', title: 'Agent A: Ship it', column: 'In Progress', state: 'working', taskId: 'task_2', createdAt: '2026-11-09T09:00:00Z' })
  const specLessReview = item({ key: 'task:task_3', title: 'Agent B: Review — Ship it', persona: 'agent-b', column: 'Done', state: 'inline-done', taskId: 'task_3', createdAt: '2026-11-09T10:00:00Z' })
  const followUp = item({ key: 'spec:retry', title: 'Retry the upload', specFile: 'tasks/retry.md', followUpOf: 'Ship it' })
  const state = cardsState([followUp, round2, specLessReview, round1], () => null, new Map(), READ_AT)
  assert.deepEqual(
    state.cards.map((card) => [card.key, card.spec, card.followUpOf?.key ?? null]),
    [
      ['spec:retry', 'tasks/retry.md', 'task:task_2'],
      ['task:task_1', null, null],
      ['task:task_2', null, null]
    ]
  )
})

test("a triage's line lists each task it wrote once, and its questions with their recommendations", () => {
  const card = ship({ column: 'Under Review', state: 'reviewed', taskId: 'task_1' })
  const body = [
    '- [ready-for-agent] Retry on timeout (item 1) — task: Retry the upload',
    '- [ready-for-agent] Retry on 5xx (item 2) — task: retry the upload',
    '- [ready-for-agent] Cache (item 3) — task: Cache the list',
    '- [ready-for-human] Retry policy (item 4) — Retry three times or never? — recommends: three times',
    '- [needs-info] Quota (item 5) — What is the quota?'
  ].join('\n')
  const triaged = triage({ column: 'Done', status: 'completed', report: { subject: 'Triaged', body, outcome: 'succeeded' } as BoardItem['report'] })
  const draft = eventDraft(told('triage:task_3', 'Ship it: Agent C triaged · 5 items: 3 tasks, 2 questions; ready to merge', triaged), () => card)
  assert.deepEqual(draft?.tasks, ['Retry the upload', 'Cache the list'])
  assert.deepEqual(draft?.questions, [
    { thing: 'Retry policy', text: 'Retry three times or never?', recommends: 'three times', outcome: 'ready-for-human' },
    { thing: 'Quota', text: 'What is the quota?', recommends: null, outcome: 'needs-info' }
  ])
})

test('the cleanup the board runs by itself is one cleanup line, the same as the one the Merge section writes', () => {
  const card = { key: 'spec:agent-a-ship-it', title: 'Ship it', spec: 'tasks/agent-a-ship-it.md', round: 1, worker: 'agent-a' }
  const draft = cleanupDraft(card, 'Closed 3 sessions of the task.', false, '2026-11-19T10:00:00.000Z')
  assert.deepEqual([draft.type, draft.text, draft.left, draft.card, draft.title, draft.agents], ['cleanup', 'cleanup: Closed 3 sessions of the task.', false, 'spec:agent-a-ship-it', 'Ship it', { worker: 'agent-a' }])
  const view: MergeView = {
    key: card.key, phase: 'merged', base: 'main', branch: 'orchestra/agent-a-ship-it', commit: null, totals: null, steps: [], conflicts: [], message: null, merge: { hash: '0123456789abcdef', at: '' },
    cleanup: 'Closed 3 sessions of the task.', cleanupLeft: false, resolver: null, updatedAt: ''
  }
  const written = mergeDrafts({ ...view, cleanup: "The cleanup waits: Agent C's triage of round 1 is still running.", cleanupLeft: true }, view, card, '2026-11-19T10:00:00.000Z')
  assert.deepEqual(written, [draft], 'only the cleanup changed: no second merged line')
})

/** A folder where the log cannot be written: `state/events.ndjson` is a folder. */
function blockLog(folder: string): void {
  rmSync(join(folder, 'state', 'events.ndjson'), { force: true })
  mkdirSync(join(folder, 'state', 'events.ndjson'), { recursive: true })
}
function unblockLog(folder: string): void {
  rmSync(join(folder, 'state', 'events.ndjson'), { recursive: true })
}

/** One line about Ship it, as `write` takes it. */
const line = (id: string, text: string): LogDraft => cardDraft(ship({ taskId: 'task_1', column: 'In Progress' }), 'moved', id, text, { column: 'In Progress', label: 'Running' })

test('a line an append did not take goes out with the next write, first, with the time it happened', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const logged: string[] = []
    const log = new EventLog((message) => logged.push(message))
    await log.write(folder, [line('moved:ship:1', 'moved to In Progress')])
    blockLog(folder)
    const failedAt = new Date().toISOString()
    await log.write(folder, [line('moved:ship:2', 'moved to Under Review')])
    assert.ok(logged.some((message) => message.startsWith("The board's event log was not written: EISDIR")), logged.join('\n'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    unblockLog(folder)
    await log.write(folder, [line('moved:ship:3', 'moved to Done')])
    const written = lines(folder)
    assert.deepEqual(written.map((entry) => entry.id), ['moved:ship:2', 'moved:ship:3'], 'the kept line first, each once')
    assert.equal(written[0].text, 'moved to Under Review', 'with its own text')
    assert.ok(written[0].time >= failedAt && written[0].time < written[1].time, 'with the time its event happened, not the time it was sent')
    await log.write(folder, [line('moved:ship:3', 'moved to Done')])
    assert.equal(lines(folder).length, 2, 'a kept line is not written again')
  }, () => removeTempFolder(folder))
})

test('a read with no lines of its own sends the kept ones', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const observe = observer(new EventLog(() => undefined), folder)
    await observe([ship()])
    blockLog(folder)
    const log = new EventLog(() => undefined)
    await log.write(folder, [line('moved:ship:2', 'moved to Under Review')])
    unblockLog(folder)
    // The read finds nothing new: it sends what the write could not.
    await log.observe(folder, [ship()], [], { name, cardOf: () => null, agents })
    assert.deepEqual(lines(folder).map((entry) => entry.id), ['moved:ship:2'])
    await log.observe(folder, [ship()], [], { name, cardOf: () => null, agents })
    assert.equal(lines(folder).length, 1, 'each line once')
  }, () => removeTempFolder(folder))
})

test('a kept line whose id is in the log by then is not written again', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const log = new EventLog(() => undefined)
    blockLog(folder)
    await log.write(folder, [line('moved:ship:2', 'moved to Under Review')])
    unblockLog(folder)
    // A read wrote the same line meanwhile (a card's removal, say): its id is in the log.
    appendFileSync(join(folder, 'state', 'events.ndjson'), `${JSON.stringify({ ...line('moved:ship:2', 'moved to Under Review'), time: new Date().toISOString() })}\n`)
    await log.write(folder, [line('moved:ship:3', 'moved to Done')])
    assert.deepEqual(lines(folder).map((entry) => entry.id), ['moved:ship:2', 'moved:ship:3'])
    assert.equal(lines(folder).filter((entry) => entry.id === 'moved:ship:2').length, 1, 'the kept copy dropped')
  }, () => removeTempFolder(folder))
})

test('a read whose append fails leaves no removal, and the next read writes it once', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const logged: string[] = []
    const log = new EventLog((message) => logged.push(message))
    const observe = observer(log, folder)
    const old = item({ key: 'spec:old', title: 'Old idea', specFile: 'tasks/old.md' })
    await observe([ship(), old])
    blockLog(folder)
    await observe([ship()])
    assert.ok(logged.some((message) => message.startsWith("The board's event log was not written:")), logged.join('\n'))
    unblockLog(folder)
    assert.deepEqual(lines(folder), [], 'the failed read wrote no line')
    await observe([ship()])
    const removed = lines(folder).filter((entry) => entry.id === 'removed:spec:old')
    assert.equal(removed.length, 1, 'the next read writes the removal')
    assert.equal(removed[0].replacedBy, null)
    await observe([ship()])
    assert.equal(lines(folder).filter((entry) => entry.id === 'removed:spec:old').length, 1, 'and a further read writes no second one')
  }, () => removeTempFolder(folder))
})

test('after a read whose append failed, a written removal is the only one, and the next read adds none', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const log = new EventLog(() => undefined)
    const observe = observer(log, folder)
    const old = item({ key: 'spec:old', title: 'Old idea', specFile: 'tasks/old.md' })
    await observe([ship(), old])
    blockLog(folder)
    await observe([ship()])
    unblockLog(folder)
    await log.write(folder, [cardDraft(old, 'removed', 'removed:spec:old', 'removed from the board; Document it replaces it', { column: null, label: null, replacedBy: 'Document it' })])
    const removed = lines(folder).filter((entry) => entry.id === 'removed:spec:old')
    assert.equal(removed.length, 1, 'the removal reaches the log')
    assert.equal(removed[0].replacedBy, 'Document it', 'with its replacement')
    await observe([ship()])
    assert.equal(lines(folder).filter((entry) => entry.id === 'removed:spec:old').length, 1, 'the next read writes no second one')
  }, () => removeTempFolder(folder))
})

test('a kept removal wins over the read it meets: its replacement and the time of its write', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const log = new EventLog(() => undefined)
    const observe = observer(log, folder)
    const old = item({ key: 'spec:old', title: 'Old idea', specFile: 'tasks/old.md' })
    await observe([ship(), old])
    blockLog(folder)
    const failedAt = new Date().toISOString()
    await log.write(folder, [cardDraft(old, 'removed', 'removed:spec:old', 'removed from the board; Document it replaces it', { column: null, label: null, replacedBy: 'Document it' })])
    const writtenBy = new Date().toISOString()
    unblockLog(folder)
    await observe([ship()])
    const removed = lines(folder).filter((entry) => entry.id === 'removed:spec:old')
    assert.equal(removed.length, 1, 'one line, the kept one')
    assert.equal(removed[0].replacedBy, 'Document it', 'with its replacement')
    assert.ok(removed[0].time >= failedAt && removed[0].time <= writtenBy, 'with the time its event happened, not the read')
    await observe([ship()])
    assert.equal(lines(folder).filter((entry) => entry.id === 'removed:spec:old').length, 1, 'and a further read writes no second one')
  }, () => removeTempFolder(folder))
})

test('when the append works and the memory cannot be written, the line is in the log once', async () => {
  const folder = tempFolder()
  return runWithCleanup(async () => {
    const logged: string[] = []
    const log = new EventLog((message) => logged.push(message))
    // The memory file cannot be written: its name is a folder.
    mkdirSync(join(folder, 'state', SEEN_FILE), { recursive: true })
    await log.write(folder, [line('moved:ship:2', 'moved to Under Review')])
    assert.ok(logged.length > 0, 'the memory failure is logged')
    assert.deepEqual(lines(folder).map((entry) => entry.id), ['moved:ship:2'], 'the line is in the log')
    await log.write(folder, [line('moved:ship:3', 'moved to Done')])
    assert.deepEqual(lines(folder).map((entry) => entry.id), ['moved:ship:2', 'moved:ship:3'], 'and not kept for the next write')
  }, () => removeTempFolder(folder))
})
