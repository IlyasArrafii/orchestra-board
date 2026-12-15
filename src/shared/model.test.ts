import { assert, test } from 'orca/testing'
import type { Agent, BoardItem, CatalogModel, DetectedAgent, QuestionRecord } from '../protocol'
import { bracketedLine, triageReportLines, checkMinutesOf, alsoLine, cardNamed, triageTaskRows, followUpWhy, isWorkCard, linkCount, linkGroups, offersNotNeeded, removableFollowUp, triageCounts, whyText, boardReviewerPick, leadSendBacks, reviewRoundsText, roundTriageFix, triageWaitText, cardsNeedingReviewer, cardsNeedingYou, cardsReviewChanges, MAX_REVIEW_ROUNDS, MIN_REVIEW_ROUNDS, reviewRoundsFlow, reviewRoundsOf, roundsHoldText, roundsUsedHold, currentTriage, triageRunning, followUpCards, followUpLabel, followUps, isTaskCard, leftOvers, linkOf, parseTriage, triageLeadProblem, triagePlan, triageSendBack, triageSummary, triageItemList, triageReportItems, triageUnplaced, triageVerdict, waitsForStart, automaticReviewerPick, automaticRounds, automaticSendBack, boardAuthor, PERSON_AUTHOR, lastRoundAutomatic, reviewHandbackNote, roundReviewerId, reviewOfRound, sendBackPending, personSendBackPending, filterDiffFiles, sessionCommands, jevVerdict, jevWhyNot, JEV_ASSIGNEE_BAR, JEV_CONSULT_BAR, countsAsFailed, effortChoices, keepsEffort, KNOWN_EFFORTS, boardCards, linkedSpecFile, renamedSpecFile, briefBody, cardsNaming, currentAgentId, dependencyCard, linkedCards, linkStatus, findAgent, nameFromId, renamedFrom, teamProblems, briefField, editableBeforeStart, ownerOf, planMove, slugify, edgePath, filterItems, formatDuration, formatRunDuration, groupColumns, historySteps, layoutFlow, needsReviewer, nextAgentId, parseReviewLine, personaName, personasOf, relativeTime, resolveAgentRef, reviewEntries, reviewFindings, reviewVerdict, roundLaunchLabel, roundStatus, roundsOf, specOwner, specOwnerOf, specOwnerWithRenamed, stateTone, suggestedAssignee, suggestedReviewer, taskItems, nextStep, mergeBlocker, roundSteers, steerAuthor, steerRefusal, firstTicks, readyPriority, slotLine, startNextPlan, fitsByLevel, roundTime, shortLabel, failureExcerpt, FAILURE_EXCERPT_LIMIT, replacementCycle, replacementMoves, removalBlocked, detectChange, watchStatusLine, cardReportBlocker, cardReviewStatus, cardWithDetail, closedWithoutMerge, dependencyResolver, indexByTask, resolveOwnLinks, mergeCheckRowsAfterSave, omittedLinksOf } from './model'
import { parseMarkdown } from './markdown'
import { answerCommand, botReplyCard, botReplyVerdict, isAction, questionOpen } from './model'
import { lightDoneItem } from '../board-source'

test('only an unclosed answered record with a no-lead outcome waits for the person to mark it done', () => {
  const at = '2026-11-18T13:20:00.000Z'
  const question = {
    title: 'Ship it', spec: 'tasks/ship-it.md', n: 1, status: 'answered' as const, closed: null,
    acted: { outcome: 'no-lead' as const, text: 'Act on it yourself.', at }
  }
  assert.equal(isAction(question), false)
  assert.equal(questionOpen(question), true)
  assert.equal(answerCommand(question), 'orchestra-board answer "Ship it" 1 --done')
  assert.equal(questionOpen({ ...question, status: 'acted' }), false)
  assert.equal(questionOpen({ ...question, closed: { by: 'done', at, relayedBy: null } }), false)
})

test('Check time limit accepts whole minutes in range and defaults to 20', () => {
  for (const value of [undefined, 0, 241, 2.5, '30', null, 'text']) assert.equal(checkMinutesOf(value), 20, String(value))
  for (const value of [1, 20, 30, 240]) assert.equal(checkMinutesOf(value), value)
})

test('merge check edits survive a save that returns the same saved checks in a new array', () => {
  const previousSaved = [{ name: 'Tests', command: 'bun test' }]
  const saved = [{ ...previousSaved[0] }]
  const rows = [{ name: 'Tests', command: 'bun test src' }]

  assert.equal(mergeCheckRowsAfterSave(rows, previousSaved, saved), rows)
})

test('clean merge check rows follow a changed saved list', () => {
  const previousSaved = [{ name: 'Tests', command: 'bun test' }]
  const rows = [{ command: 'bun test', name: 'Tests' }]
  const saved = [{ name: 'Unit tests', command: 'bun test' }]

  assert.equal(mergeCheckRowsAfterSave(rows, previousSaved, saved), saved)
})

test('merge check edits survive a changed saved list', () => {
  const previousSaved = [{ name: 'Tests', command: 'bun test' }]
  const rows: typeof previousSaved = []
  const saved = [{ name: 'Tests', command: 'bun test src' }]

  assert.equal(mergeCheckRowsAfterSave(rows, previousSaved, saved), rows)
})

test('an agent ID follows its name; a spec belongs to the longest ID its name starts with', () => {
  assert.equal(nextAgentId(['agent-a'], null, 'Dewi Lestari'), 'dewi-lestari')
  assert.equal(nextAgentId(['dewi-lestari'], null, 'Dewi Lestari'), 'dewi-lestari-2')
  assert.equal(nextAgentId(['krisna', 'agent-a'], 'krisna', 'Agent Lead'), 'agent-lead', 'a rename brings a new ID')
  assert.equal(nextAgentId(['krisna', 'agent-a'], 'krisna', 'KRISNA'), 'krisna', 'the same slug keeps the ID')
  assert.equal(nextAgentId(['dewi-2', 'dewi'], 'dewi-2', 'Dewi'), 'dewi-2', 'a numbered ID still fits its name')
  assert.equal(nextAgentId(['krisna'], 'krisna', '  '), 'krisna')
  assert.equal(specOwner('dewi-lestari-fix-login', ['dewi', 'dewi-lestari']), 'dewi-lestari')
  assert.equal(specOwner('dewi-fix-login', ['dewi', 'dewi-lestari']), 'dewi')
  assert.equal(specOwner('unassigned-x', ['dewi', 'unassigned']), 'unassigned')
  assert.equal(specOwner('nobody-x', ['dewi']), null)
})

test('a spec name\'s owner is the prefix it starts with and the agent it belongs to, current IDs first', () => {
  assert.deepEqual(specOwnerOf('dewi-lestari-fix-login', ['dewi', 'dewi-lestari']), { prefix: 'dewi-lestari', agent: 'dewi-lestari' })
  assert.deepEqual(specOwnerOf('dewi-fix-login', ['dewi', 'dewi-lestari']), { prefix: 'dewi', agent: 'dewi' })
  // A spec a failed rename left under an old ID: the prefix is the old ID, the agent the one it leads to.
  assert.deepEqual(specOwnerOf('krisna-plan', ['agent-lead'], { krisna: 'agent-lead' }), { prefix: 'krisna', agent: 'agent-lead' })
  assert.equal(specOwnerOf('nobody-x', ['dewi'], { krisna: 'agent-lead' }), null)
  assert.equal(specOwnerOf('dewi-x', []), null, 'no agent owns a name when the team has none')
  assert.equal(specOwnerWithRenamed('krisna-plan', ['agent-lead'], { krisna: 'agent-lead' }), 'agent-lead')
  // A current ID comes first also when an old ID is longer, as the board reader reads it.
  assert.deepEqual(specOwnerOf('ana-archive-plan', ['ana'], { 'ana-archive': 'bea' }), { prefix: 'ana', agent: 'ana' })
  // An old ID that leads to no current agent is left out before the longest is picked.
  assert.deepEqual(specOwnerOf('ana-archive-plan', ['bea'], { ana: 'bea', 'ana-archive': 'gone' }), { prefix: 'ana', agent: 'bea' })
  assert.equal(specOwnerOf('ana-archive-plan', ['bea'], { 'ana-archive': 'gone' }), null)
  assert.equal(specOwnerWithRenamed('ana-archive-plan', ['bea'], { ana: 'bea', 'ana-archive': 'gone' }), 'bea')
})

test('spec ownership ignores filename case and keeps current IDs ahead of old IDs', () => {
  assert.equal(specOwner('Agent-A-fix', ['agent-a']), 'agent-a')
  assert.equal(specOwner('AGENT-A-ARCHIVE-plan', ['agent-a', 'agent-a-archive']), 'agent-a-archive')
  assert.equal(specOwner('AGENT-AB-fix', ['agent-a']), null)
  assert.equal(specOwner('Agent-ſ-fix', ['agent-s']), 'agent-s')
  assert.equal(specOwner('Agent-ß-fix', ['agent-ss']), null)
  assert.equal(specOwner('STRAßE-fix', ['straße']), 'straße')
  assert.deepEqual(specOwnerOf('Agent-A-fix', ['agent-a']), { prefix: 'agent-a', agent: 'agent-a' })
  assert.deepEqual(specOwnerOf('Old-A-plan', ['agent-b'], { 'old-a': 'agent-b' }), { prefix: 'old-a', agent: 'agent-b' })
  assert.deepEqual(specOwnerOf('AGENT-A-ARCHIVE-plan', ['agent-a', 'agent-b'], { 'agent-a-archive': 'agent-b' }), { prefix: 'agent-a', agent: 'agent-a' })
  assert.equal(specOwnerWithRenamed('OLD-A-plan', ['agent-b'], { 'old-a': 'agent-b' }), 'agent-b')
  assert.equal(specOwnerWithRenamed('OLD-A-plan', ['agent-b'], { 'old-a': 'gone' }), null)
})

function item(patch: Partial<BoardItem> & { key: string }): BoardItem {
  return {
    column: 'Done',
    state: 'approved',
    label: 'Approved',
    priority: '-',
    persona: 'agent-a',
    name: patch.key,
    title: patch.key,
    specFile: null,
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

const agent = (id: string, name: string): Agent => ({ id, name, role: 'Engineer', team: 'core', agent: 'claude', model: 'm', effort: null, active: true, color: '#000000', note: '' })

/** A question as the record holds it, for the words History shows. */
const questionRecord = (n: number, patch: Partial<QuestionRecord> = {}): QuestionRecord => ({
  card: 'spec:agent-a-x',
  title: 'Ship it',
  spec: 'tasks/agent-a-x.md',
  n,
  thing: 'Retry policy',
  text: 'Retry a 5xx three times or never?',
  recommends: null,
  outcome: 'ready-for-human',
  line: '- [ready-for-human] Retry policy — Retry a 5xx three times or never?',
  triage: 'agent-c-triage-x-r1',
  triageTask: null,
  round: 1,
  lead: 'agent-c',
  askedAt: '2026-11-18T10:00:00.000Z',
  status: 'open',
  answer: null,
  run: null,
  acted: null,
  closed: null,
  ...patch
})

test('a card is closed without a merge only for the Closed verdict and a failed round given it', () => {
  assert.equal(closedWithoutMerge('closed'), true)
  assert.equal(closedWithoutMerge('failed-resolved'), true, 'a failed round the person closed')
  const doneStates: Array<BoardItem['state']> = [
    'merged', 'approved', 'cancelled', 'inline-done', 'review-done', 'consult-done', 'triage-done', 'answer-done'
  ]
  for (const state of doneStates) assert.equal(closedWithoutMerge(state), false, `Done · ${state}`)
  const otherStates: Array<BoardItem['state']> = [
    'not-started', 'waiting', 'queued-deps', 'queued-ready', 'working', 'blocked', 'blocked-no-gate', 'failed',
    'changes-requested', 'interim', 'not-reviewed', 'reviewing', 'reviewed', 'unknown'
  ]
  for (const state of otherStates) assert.equal(closedWithoutMerge(state), false, state)
})

test('removal is refused for a Merged card whose round failed with no report', () => {
  const merged = item({ key: 'ship-it', title: 'Ship it', state: 'merged', label: 'Merged', status: 'failed', report: null })
  assert.equal(removalBlocked(merged), `"Ship it" is Merged: its work is in the base branch's history, so it cannot be removed.`)
})

test('columns follow the reader order: Done newest first, the rest by priority then age', () => {
  const groups = groupColumns(
    [
      item({ key: 'b-p3', column: 'Backlog', priority: 'P3', time: '2026-11-01T00:00:00' }),
      item({ key: 'b-p1', column: 'Backlog', priority: 'P1', time: '2026-11-05T00:00:00' }),
      item({ key: 'b-none', column: 'Backlog', priority: '-', time: '2026-10-01T00:00:00' }),
      ...Array.from({ length: 7 }, (_, index) => item({ key: `d${index}`, time: `2026-11-0${index + 1}T00:00:00` }))
    ],
    false
  )
  assert.deepEqual(groups[0].items.map((entry) => entry.key), ['b-p1', 'b-p3', 'b-none'])
  const done = groups[3]
  assert.equal(done.total, 7)
  assert.equal(done.hidden, 2)
  assert.deepEqual(done.items.map((entry) => entry.key), ['d6', 'd5', 'd4', 'd3', 'd2'])
})

test('filters by assignee, priority and text', () => {
  const items = [
    item({ key: 'a', persona: 'agent-a', priority: 'P1', title: 'Endpoint login' }),
    item({ key: 'b', persona: 'agent-archive', priority: 'P2', title: 'Review', taskId: 'task_abc' })
  ]
  assert.deepEqual(filterItems(items, { persona: 'agent-archive', priority: 'all', query: '' }).map((entry) => entry.key), ['b'])
  assert.deepEqual(filterItems(items, { persona: 'all', priority: 'P1', query: '' }).map((entry) => entry.key), ['a'])
  assert.deepEqual(filterItems(items, { persona: 'all', priority: 'all', query: 'TASK_ABC' }).map((entry) => entry.key), ['b'])
})

test('one card per task: its reviews live inside it, and a review whose task is gone stays a card', () => {
  const task = item({ key: 'tasks/agent-a-board-actions.md', column: 'Under Review', state: 'reviewed', label: 'Reviewed by Agent Archive', specFile: 'tasks/agent-a-board-actions.md', title: 'Board actions', taskId: 'task_t3', priority: 'P2' })
  const review = (round: number) =>
    item({ key: `tasks/agent-archive-review-board-actions-r${round}.md`, column: 'Done', state: 'review-done', persona: 'agent-archive', specFile: `tasks/agent-archive-review-board-actions-r${round}.md`, title: `Review — Board actions (round ${round})`, taskId: `task_r${round}`, reviews: 'tasks/agent-a-board-actions.md', reviewRound: round })
  const orphan = item({ key: 'tasks/agent-archive-review-gone.md', column: 'Done', state: 'review-done', persona: 'agent-archive', specFile: 'tasks/agent-archive-review-gone.md', title: 'Review — Gone', taskId: 'task_gone', reviews: 'tasks/agent-a-gone.md', reviewRound: 1 })
  const done = item({ key: 'tasks/agent-a-login.md', specFile: 'tasks/agent-a-login.md', title: 'Login', taskId: 'task_login' })
  const items = [task, review(1), review(2), review(3), orphan, done]
  const all = { persona: 'all', priority: 'all', query: '' }

  assert.deepEqual(boardCards(items, all).cards.map((entry) => entry.key), [task.key, orphan.key, done.key])
  assert.deepEqual(taskItems(items).map((entry) => entry.key), [task.key, orphan.key, done.key])
  const [, , underReview, doneColumn] = groupColumns(boardCards(items, all).cards, false)
  assert.equal(underReview.total, 1)
  assert.equal(doneColumn.total, 2, 'Done counts the task and the orphaned review, not the three rounds')
  assert.equal(ownerOf(review(2), items)?.key, task.key)
  assert.equal(ownerOf(orphan, items), null)
  assert.equal(ownerOf(task, items), null)

  // The search finds the task by a review's task ID or title and says which review to open.
  const byId = boardCards(items, { ...all, query: 'TASK_R2' })
  assert.deepEqual(byId.cards.map((entry) => entry.key), [task.key])
  assert.equal(byId.foundBy[task.key], review(2).key)
  assert.deepEqual(boardCards(items, { ...all, query: 'round 3' }).foundBy, { [task.key]: review(3).key })
  const own = boardCards(items, { ...all, query: 'board actions' })
  assert.deepEqual(own.cards.map((entry) => entry.key), [task.key])
  assert.deepEqual(own.foundBy, {}, 'a task that matches itself opens as itself')
  assert.deepEqual(boardCards(items, { ...all, query: 'task_gone' }).cards.map((entry) => entry.key), [orphan.key])

  // Filters look at tasks: a reviewer's filter shows only their own cards, and a review never passes for its task.
  assert.deepEqual(boardCards(items, { ...all, persona: 'agent-archive' }).cards.map((entry) => entry.key), [orphan.key])
  assert.deepEqual(boardCards(items, { ...all, priority: 'P2', query: 'task_r1' }).cards.map((entry) => entry.key), [task.key])
  assert.deepEqual(boardCards(items, { ...all, priority: 'P1', query: 'task_r1' }).cards, [])
})

test('a search that matches several rounds of a review opens the latest, whatever the file order', () => {
  const task = item({ key: 'tasks/agent-a-board-actions.md', specFile: 'tasks/agent-a-board-actions.md', title: 'Board actions', taskId: 'task_t3' })
  const review = (round: number, file: string, time: string) =>
    item({ key: `tasks/agent-archive-review-board-actions${file}.md`, column: 'Done', state: 'review-done', persona: 'agent-archive', specFile: `tasks/agent-archive-review-board-actions${file}.md`, title: 'Review — Board actions', taskId: `task_r${round}`, reviews: 'tasks/agent-a-board-actions.md', reviewRound: round, time })
  // File order: -r2, -r3, then the first round with no suffix.
  const items = [task, review(2, '-r2', '2026-11-08T10:00:00Z'), review(3, '-r3', '2026-11-09T10:00:00Z'), review(1, '', '2026-11-07T10:00:00Z')]
  const found = boardCards(items, { persona: 'all', priority: 'all', query: 'review — board' })
  assert.deepEqual(found.cards.map((entry) => entry.key), [task.key])
  assert.equal(found.foundBy[task.key], 'tasks/agent-archive-review-board-actions-r3.md')
})

test('a failed review stays a card of its own until it is resolved', () => {
  const task = item({ key: 'tasks/agent-a-login.md', column: 'Under Review', state: 'reviewing', label: 'In review: Agent Archive', specFile: 'tasks/agent-a-login.md', title: 'Login', taskId: 'task_login' })
  const failed = item({ key: 'tasks/agent-archive-review-login.md', column: 'In Progress', state: 'failed', label: 'Failed: needs a look', persona: 'agent-archive', specFile: 'tasks/agent-archive-review-login.md', title: 'Review — Login', taskId: 'task_rv', reviews: 'tasks/agent-a-login.md', reviewRound: 1 })
  const items = [task, failed]
  assert.equal(ownerOf(failed, items), null)
  assert.deepEqual(boardCards(items, { persona: 'all', priority: 'all', query: '' }).cards.map((entry) => entry.key), [task.key, failed.key])
  assert.deepEqual(personasOf(taskItems(items)), ['agent-a', 'agent-archive'], 'the reviewer stays in the assignee list while the failed review shows')
  // Moved to Done with a verdict, the reader reads it as Failed, resolved: it joins its task again.
  const resolved = { ...failed, state: 'failed-resolved' as const, column: 'Done' as const }
  assert.equal(ownerOf(resolved, [task, resolved])?.key, task.key)
})

test("a spec file named by an agent's old ID reaches its card under the new one", () => {
  const renamed = { 'agent-a': 'bagus', dewi: 'sari' }
  assert.equal(renamedSpecFile('tasks/agent-a-board-actions.md', renamed), 'tasks/bagus-board-actions.md')
  assert.equal(renamedSpecFile('tasks/Agent-A-Board.md', renamed), 'tasks/bagus-Board.md', 'the ID matches in any case')
  assert.equal(renamedSpecFile('tasks/dewi-lestari-x.md', { dewi: 'sari', 'dewi-lestari': 'lena' }), 'tasks/lena-x.md', 'the longest old ID wins')
  assert.equal(renamedSpecFile('tasks/agent-archive-x.md', renamed), null)
  assert.equal(renamedSpecFile('tasks/agent-a.md', renamed), null, 'an ID alone names no spec of the agent')
  assert.equal(renamedSpecFile('Board actions', renamed), null, 'a title is not a file')
  const has = (file: string) => file === 'tasks/bagus-x.md' || file === 'tasks/agent-a-y.md'
  assert.equal(linkedSpecFile('tasks/agent-a-x.md', has, renamed), 'tasks/bagus-x.md')
  assert.equal(linkedSpecFile('tasks/agent-a-y.md', has, renamed), 'tasks/agent-a-y.md', 'a file still there wins')
  assert.equal(linkedSpecFile('tasks/agent-a-z.md', has, renamed), null)
  assert.equal(linkedSpecFile('tasks/agent-a-x.md', has), null, 'without the map the old file reaches nothing')
})

test('after a rename, each review round still belongs to its task and a Depends on line still finds it', () => {
  // Agent A became Bagus: its spec moved, the reviews and the dependant started before the rename kept their lines.
  const renamed = { 'agent-a': 'bagus' }
  const task = item({ key: 'spec:bagus-wrap', column: 'Under Review', state: 'reviewed', persona: 'bagus', specFile: 'tasks/bagus-wrap.md', title: 'Wrap', taskId: 'task_3', olderTaskIds: ['task_1', 'task_2'] })
  const review = (round: number) =>
    item({ key: `spec:agent-b-review-wrap-r${round}`, column: 'Done', state: 'review-done', persona: 'agent-b', specFile: `tasks/agent-b-review-wrap-r${round}.md`, title: 'Review — Wrap', taskId: `task_r${round}`, reviews: 'tasks/agent-a-wrap.md', reviewRound: round })
  const items = [task, review(1), review(2), review(3)]
  for (const round of [1, 2, 3]) assert.equal(ownerOf(review(round), items, renamed)?.key, task.key, `round ${round}`)
  assert.equal(ownerOf(review(1), items), null, 'without the map the review is a card of its own')
  assert.deepEqual(taskItems(items, renamed).map((entry) => entry.key), [task.key])
  assert.deepEqual(boardCards(items, { persona: 'all', priority: 'all', query: '' }, renamed).cards.map((entry) => entry.key), [task.key])

  const next = item({ key: 'spec:agent-b-next', column: 'Backlog', state: 'waiting', persona: 'agent-b', title: 'Next', specFile: 'tasks/agent-b-next.md', dependsOn: ['tasks/agent-a-wrap.md'] })
  assert.equal(dependencyCard('tasks/agent-a-wrap.md', next, [next, task], renamed)?.key, task.key)
  assert.equal(dependencyCard('agent-a-wrap', next, [next, task], renamed)?.key, task.key, 'a file named without tasks/ and .md')
  assert.equal(dependencyCard('tasks/agent-a-wrap.md', next, [next, task]), null)
  const agents = [agent('agent-b', 'Agent B'), agent('bagus', 'Bagus')]
  assert.deepEqual(teamProblems([next, task], agents, renamed, { 'agent-b': '# Agent B', bagus: '# Bagus' }), [], 'the team check no longer flags it')
  assert.deepEqual(teamProblems([next, task], agents, {}, { 'agent-b': '# Agent B', bagus: '# Bagus' }).flatMap((problem) => problem.issues.map((issue) => issue.line)), ['Depends on'])
})

test('agents come in team.json order, unknown ids after, unassigned last', () => {
  const agents = [agent('agent-archive', 'Agent Archive'), agent('agent-a', 'Agent A')]
  const order = personasOf([item({ key: '1', persona: '-' }), item({ key: '2', persona: 'agent-a' }), item({ key: '3', persona: 'zed' }), item({ key: '4', persona: 'agent-archive' })], agents)
  assert.deepEqual(order, ['agent-archive', 'agent-a', 'zed', '-'])
  assert.equal(personaName('-', agents), 'Unassigned')
  assert.equal(personaName('zed', agents), 'Zed')
  assert.equal(personaName('bot:Senior Software Enginer', agents), 'Senior Software Enginer')
})

test('botReplyVerdict reads the verdict a bot reports from its first body line then its subject', () => {
  assert.equal(botReplyVerdict('Approved', ''), 'Approved')
  assert.equal(botReplyVerdict('', 'Merged at abc1234'), 'Merged')
  assert.equal(botReplyVerdict('Done', 'Changes requested: header wraps'), 'Changes requested')
  assert.equal(botReplyVerdict('Ship it', 'no verdict here'), null)
  assert.equal(botReplyVerdict(null, null), null)
  assert.equal(botReplyVerdict('Merged reports view', 'Changes requested — the totals are off.'), 'Changes requested', "the bot's own first line wins over a subject that is a card title")
  assert.equal(botReplyVerdict(null, 'changes REQUESTED: header wraps'), 'Changes requested', 'in the case the reader reads under ## Review')
  assert.equal(botReplyVerdict('approved', null), 'Approved')
})

test("botReplyCard places a bot's reply on its one working or interim card, else by title, and never guesses", () => {
  const card = (key: string, title: string, persona = 'bot:Bot One', state: BoardItem['state'] = 'working') => ({ key, title, persona, state })
  const login = card('spec:bot-bot-one-add-login', 'Add login')
  const endpoint = card('spec:bot-bot-one-add-login-endpoint', 'Add login endpoint')
  const header = card('spec:bot-bot-one-fix-header', 'Fix header')
  const others = [card('spec:bot-two', 'Fix header', 'bot:Bot Two'), card('spec:done', 'Ship docs', 'bot:Bot One', 'approved'), card('spec:a-x', 'Fix header', 'agent-a')]
  const place = (items: ReturnType<typeof card>[], subject: string | null, body: string | null) => botReplyCard(items, 'bot:Bot One', subject, body).card?.key ?? null

  // One working card: the single-candidate fallback places any reply on it, its title named or not.
  assert.equal(place([header, ...others], 'Done', 'Approved'), 'spec:bot-bot-one-fix-header')
  assert.equal(place(others, 'Fix header', 'Approved'), null, "another bot's, an agent's or a finished card is never a candidate")

  // Several working cards: the one the subject or body names by title.
  assert.equal(place([login, header, ...others], 'Re: Fix header', 'Approved'), 'spec:bot-bot-one-fix-header')
  assert.equal(place([login, header], 'Re: handoff', 'Changes requested — "add  LOGIN" still fails on Windows.'), 'spec:bot-bot-one-add-login', 'case and spacing do not matter')
  assert.equal(place([login, endpoint, header], 'Re: Add login endpoint', 'Approved'), 'spec:bot-bot-one-add-login-endpoint', 'a title inside a longer named title is not named on its own')
  assert.equal(place([login, endpoint], 'Re: Add login', 'Approved. Add login endpoint is next.'), null, 'both named on their own: ambiguous')

  // Ambiguous: the reply names none of them, or two cards share the named title. Nothing changes.
  const ambiguous = botReplyCard([login, header], 'bot:Bot One', 'Re: handoff', 'Approved')
  assert.equal(ambiguous.card, null, 'a reply that names no card is never guessed onto the first one')
  assert.deepEqual(ambiguous.candidates.map((item) => item.key), ['spec:bot-bot-one-add-login', 'spec:bot-bot-one-fix-header'])
  assert.equal(place([header, card('spec:bot-bot-one-fix-header-2', 'Fix header')], 'Fix header', 'Approved'), null, 'two cards with the named title')
  assert.equal(place([login, header], 'Re: Fix headers', 'Approved'), null, 'a title is named only as whole words')
  assert.equal(place([], 'Fix header', 'Approved'), null)

  // After an Interim reply the card is Under Review (interim) and still waits for the bot's final verdict.
  const interimHeader = card('spec:bot-bot-one-fix-header', 'Fix header', 'bot:Bot One', 'interim')
  assert.equal(place([interimHeader, ...others], 'Re: handoff', 'Approved'), 'spec:bot-bot-one-fix-header', 'the final verdict lands on the interim card')
  assert.equal(place([login, interimHeader], 'Re: Fix header', 'Merged'), 'spec:bot-bot-one-fix-header', 'an interim card is named by title like a working one')
  const mixed = botReplyCard([login, interimHeader], 'bot:Bot One', 'Re: handoff', 'Approved')
  assert.equal(mixed.card, null, 'a working and an interim card, neither named: never guessed')
  assert.deepEqual(mixed.candidates.map((item) => item.state), ['working', 'interim'])
  // A bot's own Changes requested reply asks the board, which hands nothing back to the bot: such a card is not waiting for it.
  assert.equal(place([card('spec:bot-bot-one-cr', 'Fix header', 'bot:Bot One', 'changes-requested')], 'Fix header', 'Approved'), null)
  assert.equal(place([login, card('spec:bot-bot-one-cr', 'Fix header', 'bot:Bot One', 'changes-requested')], 'Re: handoff', 'Approved'), 'spec:bot-bot-one-add-login', 'a changes-requested card does not make the working one ambiguous')
})

test('state tones', () => {
  assert.equal(stateTone('failed'), 'danger')
  assert.equal(stateTone('changes-requested'), 'warning')
  assert.equal(stateTone('queued-deps'), 'queue')
  assert.equal(stateTone('merged'), 'ok')
  assert.equal(stateTone('working'), '')
})

test('flow keeps time order, shares columns across lanes, puts dependents after their dependency, and keeps dragged cards', () => {
  const at = (minute: number) => `2026-11-07T10:${String(minute).padStart(2, '0')}:00Z`
  const items = [
    item({ key: 'audit', persona: 'agent-archive', taskId: 't1', createdAt: at(0) }),
    item({ key: 'fix', persona: 'agent-a', taskId: 't2', createdAt: at(1) }),
    item({ key: 'engine', persona: 'agent-a', taskId: 't3', createdAt: at(2) }),
    item({ key: 'review1', persona: 'agent-archive', taskId: 't4', createdAt: at(3) }),
    item({ key: 'review2', persona: 'agent-archive', taskId: 't5', createdAt: at(4), deps: ['t3'] }),
    item({ key: 'later', persona: 'agent-a', specFile: 'tasks/agent-a-later.md', priority: 'P1', column: 'Backlog' })
  ]
  const layout = layoutFlow(items, [agent('agent-a', 'Agent A'), agent('agent-archive', 'Agent Archive')])
  const slot = (key: string) => layout.nodes.find((node) => node.item.key === key)?.slot
  assert.deepEqual(['audit', 'fix', 'engine', 'review1', 'review2', 'later'].map(slot), [0, 0, 1, 1, 2, 4])
  assert.deepEqual(layout.lanes.map((lane) => lane.persona), ['agent-a', 'agent-archive'])
  assert.deepEqual(layout.edges.map((edge) => `${edge.from.item.key}->${edge.to.item.key}`), ['engine->review2'])

  const moved = layoutFlow(items, [], { review2: { x: 4000, y: 600 } })
  const node = moved.nodes.find((entry) => entry.item.key === 'review2')
  assert.deepEqual([node?.x, node?.y, node?.moved], [4000, 600, true])
  assert.ok(moved.width >= 4000 + 240)
  assert.ok(edgePath({ x: 0, y: 0 }, { x: 400, y: 100 }).startsWith('M 240 44 C'))
})

test('history: spec, every round, every review and the review lines, oldest first, with who did each', () => {
  const round = (n: number, start: string, end: string, subject: string) => ({
    round: n,
    taskId: `t${n}`,
    title: `Agent A: x`,
    status: 'completed',
    createdAt: start,
    completedAt: end,
    report: { outcome: 'succeeded', subject, body: '', filesModified: [] },
    persona: 'agent-a'
  })
  const review = (n: number, start: string, end: string, subject: string) =>
    item({ key: `spec:agent-archive-review-x-r${n}`, persona: 'agent-archive', reviews: 'tasks/agent-a-x.md', reviewRound: n, status: 'completed', createdAt: start, completedAt: end, report: { outcome: 'succeeded', subject, body: '', filesModified: [] } })
  const card = item({
    key: 'spec:agent-a-x',
    specFile: 'tasks/agent-a-x.md',
    specModified: '2026-11-09T12:00:00Z',
    brief: '# Task: X\n\n**Priority:** P2\n**From:** Agent Lead (agent-lead), through inbox/\n\n## Goal\nGo',
    rounds: [round(1, '2026-11-09T08:00:00Z', '2026-11-09T09:00:00Z', 'Round one done'), round(2, '2026-11-09T10:00:00Z', '2026-11-09T11:00:00Z', 'Round two done')],
    reviewTasks: [review(1, '2026-11-09T09:10:00Z', '2026-11-09T09:40:00Z', 'Request changes: two findings'), review(2, '2026-11-09T11:10:00Z', '2026-11-09T11:30:00Z', 'Approve — clean')],
    review: {
      verdict: 'Approved',
      lines: [
        'Changes requested — 2026-11-09 (user via Agent Lead). Fix these:',
        '  1. The header wraps.',
        '  2. Approved — this continuation line is not a verdict.',
        'Rework — 2026-11-09 (user via Orchestra Board). Agent A restarted with the changes above.',
        'Approved — 2026-11-09 11:45 UTC (user via Orchestra Board). Ship it'
      ]
    }
  })
  const steps = historySteps(card, [agent('agent-a', 'Agent A'), agent('agent-archive', 'Agent Archive')])
  assert.deepEqual(
    steps.map((step) => step.title),
    [
      'Spec written',
      'Started (round 1)',
      'Reported (round 1)',
      'Review started (round 1)',
      'Review delivered (round 1)',
      'Changes requested',
      'Rework',
      'Started (round 2)',
      'Reported (round 2)',
      'Review started (round 2)',
      'Review delivered (round 2)',
      'Approved'
    ]
  )
  assert.equal(steps[0].by, 'Agent Lead')
  assert.equal(steps[0].estimated, true, 'the spec was saved again after the start')
  assert.deepEqual([steps[1].by, steps[3].by], ['Agent A', 'Agent Archive'])
  assert.equal(steps[2].aside, 'took 1h')
  assert.deepEqual([steps[4].aside, steps[4].tone, steps[10].aside], ['Request changes', 'danger', 'Approve'])
  // A note over several lines is one step; a date-only line keeps its date and has no exact time.
  const changes = steps[5]
  assert.equal(changes.detail, 'Fix these:\n1. The header wraps.\n2. Approved — this continuation line is not a verdict.')
  assert.deepEqual([changes.when, changes.date, changes.by], [null, '2026-11-09', 'user via Agent Lead'])
  assert.equal(steps[11].when, Date.parse('2026-11-09T11:45:00Z'))
  assert.equal(steps[11].date, null)
})

test('history: date-only Changes requested lines without Rework lines sit before the rounds they started, in order', () => {
  const round = (n: number, start: string, end: string) => ({ round: n, taskId: `t${n}`, title: 'Agent A: x', status: 'completed', createdAt: start, completedAt: end, report: null, persona: 'agent-a' })
  const card = item({
    key: 'spec:agent-a-y',
    specFile: 'tasks/agent-a-y.md',
    specModified: '2026-11-07T07:00:00Z',
    rounds: [round(1, '2026-11-07T08:00:00Z', '2026-11-07T09:00:00Z'), round(2, '2026-11-08T08:00:00Z', '2026-11-08T09:00:00Z'), round(3, '2026-11-09T08:00:00Z', '2026-11-09T09:00:00Z')],
    review: { verdict: 'Approved', lines: ['Changes requested — 2026-11-07 (Agent Lead). One.', 'Changes requested — 2026-11-08 (Agent Lead). Two.', 'Approved — 2026-11-09 (Agent Lead).'] }
  })
  assert.deepEqual(
    historySteps(card).map((step) => step.title),
    ['Spec written', 'Started (round 1)', 'Reported (round 1)', 'Changes requested', 'Started (round 2)', 'Reported (round 2)', 'Changes requested', 'Started (round 3)', 'Reported (round 3)', 'Approved']
  )
  // All on one day, each Changes requested line still takes the next round.
  const sameDay = historySteps({
    ...card,
    rounds: [round(1, '2026-11-09T08:00:00Z', '2026-11-09T08:30:00Z'), round(2, '2026-11-09T09:00:00Z', '2026-11-09T09:30:00Z'), round(3, '2026-11-09T10:00:00Z', '2026-11-09T10:30:00Z')],
    review: { verdict: 'Approved', lines: ['Changes requested — 2026-11-09 (Agent Lead). One.', 'Changes requested — 2026-11-09 (Agent Lead). Two.', 'Approved — 2026-11-09 (Agent Lead).'] }
  })
  assert.deepEqual(
    sameDay.map((step) => step.title).slice(1),
    ['Started (round 1)', 'Reported (round 1)', 'Changes requested', 'Started (round 2)', 'Reported (round 2)', 'Changes requested', 'Started (round 3)', 'Reported (round 3)', 'Approved']
  )
})

test('history of a card not started, and of one before board.item answers', () => {
  const backlog = historySteps(item({ key: 'z', column: 'Backlog', specFile: 'tasks/z.md', specModified: '2026-11-08T02:20:00Z' }))
  assert.deepEqual(backlog.map((step) => [step.title, step.by, step.when]), [['Spec written', 'You', Date.parse('2026-11-08T02:20:00Z')]])
  const light = historySteps(item({ key: 'y', specFile: 'tasks/y.md', specModified: '2026-11-07T16:41:00Z', taskId: 't1', status: 'completed', createdAt: '2026-11-07T16:41:40Z', completedAt: '2026-11-07T17:00:00Z' }))
  assert.deepEqual(light.map((step) => step.title), ['Spec written', 'Started', 'Reported'])
  assert.equal(light[0].estimated, false)
})

test("history: a dismissed question whose answer the lead did not act on shows no command and drops the sentence asking to answer again", () => {
  const stoppedAt = '2026-11-18T13:10:00.000Z'
  const closeAt = '2026-11-18T13:15:00.000Z'
  const text = 'Lead did not act on your answer: the run stopped without a report. Answer again to start it once more.'
  const stopped = questionRecord(1, {
    status: 'answered',
    answer: { text: 'Three times.', relayedBy: null, at: '2026-11-18T13:05:00.000Z' },
    acted: { outcome: 'not-acted', text, at: stoppedAt }
  })
  const lead = [agent('agent-c', 'Lead')]
  const unresolved = historySteps(item({ key: 'spec:agent-a-x', questions: [stopped] }), lead).find((step) => step.title === 'Question 1 for you')
  assert.deepEqual([unresolved?.aside, unresolved?.command], ['answered · Lead did not act on it', 'orchestra-board answer "Ship it" 1 "<answer>"'])
  assert.match(unresolved?.detail ?? '', /Answer again to start it once more\.$/)
  const dismissed = historySteps(item({ key: 'spec:agent-a-x', questions: [{ ...stopped, closed: { by: 'dismissed', relayedBy: null, at: closeAt } }] }), lead).find((step) => step.title === 'Question 1 for you')
  assert.deepEqual([dismissed?.aside, dismissed?.command, dismissed?.tone], ['dismissed by you', undefined, 'done'])
  assert.match(dismissed?.detail ?? '', /Lead did not act on your answer: the run stopped without a report\./)
  assert.ok(!(dismissed?.detail ?? '').includes('Answer again to start it once more.'))
})

test('history: an open question, an action and an answer kept with no lead each show their command until closed', () => {
  const at = '2026-11-18T13:10:00.000Z'
  const answer = { text: 'Three times.', relayedBy: null, at }
  const questions = [
    questionRecord(1),
    questionRecord(2, { status: 'acted', answer, acted: { outcome: 'for-you', text: 'Lead says this is for you to do: grant access', at } }),
    questionRecord(3, { status: 'answered', answer, acted: { outcome: 'no-lead', text: 'No lead to act on your answer: act on it yourself.', at } })
  ]
  const lead = [agent('agent-c', 'Lead')]
  assert.deepEqual(historySteps(item({ key: 'spec:agent-a-x', questions }), lead).map((step) => step.command), [
    'orchestra-board answer "Ship it" 1 "<answer>"',
    'orchestra-board answer "Ship it" 2 --done',
    'orchestra-board answer "Ship it" 3 --done'
  ])
  const closed = questions.map((question) => ({ ...question, closed: { by: 'dismissed' as const, relayedBy: null, at } }))
  assert.deepEqual(historySteps(item({ key: 'spec:agent-a-x', questions: closed }), lead).map((step) => step.command), [undefined, undefined, undefined])
})

test('time labels', () => {
  const now = Date.parse('2026-11-08T12:00:00Z')
  assert.equal(relativeTime(now - 10_000, now), 'just now')
  assert.equal(relativeTime(now - 5 * 60_000, now), '5m ago')
  assert.equal(relativeTime(now - 3 * 3_600_000, now), '3h ago')
  assert.equal(relativeTime(now - 2 * 86_400_000, now), '2d ago')
  assert.equal(formatDuration(16 * 60_000), '16m')
  assert.equal(formatDuration(93 * 60_000), '1h 33m')
  assert.equal(formatDuration(27 * 3_600_000), '1d 3h')
})

test('run durations show whole seconds below an hour', () => {
  assert.equal(formatRunDuration(0), '<1s')
  assert.equal(formatRunDuration(999), '<1s')
  assert.equal(formatRunDuration(1_000), '1s')
  assert.equal(formatRunDuration(59_999), '59s')
  assert.equal(formatRunDuration(60_000), '1m')
  assert.equal(formatRunDuration(125_000), '2m 5s')
  assert.equal(formatRunDuration(3_599_999), '59m 59s')
  assert.equal(formatRunDuration(3_600_000), formatDuration(3_600_000))
})

test('review lines split into verdict, date, time and note; old date-only lines still parse', () => {
  assert.deepEqual(parseReviewLine('Approved — 2026-11-08 (Krisna). Merged.'), { head: 'Approved', date: '2026-11-08', when: null, text: '(Krisna). Merged.' })
  assert.deepEqual(parseReviewLine('Merged — 2026-11-09 14:05 UTC (user via Orchestra Board).'), { head: 'Merged', date: '2026-11-09', when: Date.parse('2026-11-09T14:05:00Z'), text: '(user via Orchestra Board).' })
  assert.deepEqual(parseReviewLine('free note'), { head: '', date: null, when: null, text: 'free note' })
})

test('an indented line continues the review line above it and is never an entry of its own', () => {
  const entries = reviewEntries(['Changes requested — 2026-11-09 10:00 UTC (user via Agent Lead). Findings:', '  1. Merged — not a verdict', '     still item one', '  2. Closed — not one either', 'Rework — 2026-11-09 10:01 UTC (user via Orchestra Board). Again.'])
  assert.deepEqual(entries.map((entry) => entry.head), ['Changes requested', 'Rework'])
  assert.equal(entries[0].note, 'Findings:\n1. Merged — not a verdict\n   still item one\n2. Closed — not one either')
  assert.equal(entries[0].by, 'user via Agent Lead')
})

test('an unindented list under a review line stays with that line instead of disappearing', () => {
  const entries = reviewEntries(['Changes requested — 2026-11-09 (user via Agent Lead). Fix:', '1. The header wraps.', '2. Merged — still a finding, with no date.', 'Rework — 2026-11-09 (user via Orchestra Board).'])
  assert.deepEqual(entries.map((entry) => entry.head), ['Changes requested', 'Rework'])
  assert.equal(entries[0].note, 'Fix:\n1. The header wraps.\n2. Merged — still a finding, with no date.')
})

test('an unindented list item with a dash and a date stays with the note above it', () => {
  const entries = reviewEntries(['Changes requested — 2026-11-09 10:00 UTC (Agent Archive). Fix:', '- Header wraps — 2026-11-08 screenshot', '* Done — 2026-11-09', '3) Closed — 2026-11-09 10:05 UTC still a finding', 'Approved — 2026-11-09 11:00 UTC (Agent Archive).'])
  assert.deepEqual(entries.map((entry) => entry.head), ['Changes requested', 'Approved'])
  assert.equal(entries[0].note, 'Fix:\n- Header wraps — 2026-11-08 screenshot\n* Done — 2026-11-09\n3) Closed — 2026-11-09 10:05 UTC still a finding')
})

test('a review verdict comes from the start of the review report subject', () => {
  assert.equal(reviewVerdict('Approve with changes: two nits'), 'approve-with-changes')
  assert.equal(reviewVerdict('**APPROVED WITH MINOR CHANGES** — ok'), 'approve-with-changes')
  assert.equal(reviewVerdict('Verdict: approve — clean'), 'approve')
  assert.equal(reviewVerdict('Review round 1: approve - board actions queue + start guard (fe61022)'), 'approve')
  assert.equal(reviewVerdict('Review round 2: approve with changes (inbox import starts a closed card)'), 'approve-with-changes')
  assert.equal(reviewVerdict('Approved'), 'approve')
  assert.equal(reviewVerdict('Approved with no changes'), 'approve')
  assert.equal(reviewVerdict('Approve, with no changes: clean'), 'approve')
  assert.equal(reviewVerdict('Approve with zero changes'), 'approve')
  assert.equal(reviewVerdict('Approved without changes'), 'approve')
  assert.equal(reviewVerdict('Request changes — 3 findings'), 'request-changes')
  assert.equal(reviewVerdict('Changes requested: header wraps'), 'request-changes')
  // Words joined by hyphens or commas, as agents/agent-archive.md writes approve-with-changes.
  assert.equal(reviewVerdict('Approve-with-changes: two nits'), 'approve-with-changes')
  assert.equal(reviewVerdict('Request-changes: the copy fails'), 'request-changes')
  assert.equal(reviewVerdict('Verdict: request-changes'), 'request-changes')
  assert.equal(reviewVerdict('Approve, with changes'), 'approve-with-changes')
  assert.equal(reviewVerdict('Approve-with-changes: two fixes'), 'approve-with-changes')
  assert.equal(reviewVerdict('Approve: no changes requested'), 'approve')
  assert.equal(reviewVerdict('Approve: every criterion met'), 'approve')
  // A negated approval asks for changes.
  assert.equal(reviewVerdict('Not approved: tests fail'), 'request-changes')
  assert.equal(reviewVerdict('Cannot approve: tests fail'), 'request-changes')
  assert.equal(reviewVerdict("Can't approve yet"), 'request-changes')
  assert.equal(reviewVerdict('Verdict: not approved'), 'request-changes')
  assert.equal(reviewVerdict('Review of the login flow'), null)
  assert.equal(reviewVerdict(null), null)
})

test('the brief is the ticket body: no title, no header lines, no review', () => {
  assert.equal(briefBody('# Task: Login\n\n## Goal\nShip it'), '## Goal\nShip it')
  assert.equal(briefBody('## Goal\nShip it'), '## Goal\nShip it')
  const brief = [
    '# Task: Card details',
    '',
    '**Priority:** P2',
    '**Branch:** orchestra/agent-a-card-details',
    '**Worktree:** C:/work/repo/agent-a-card-details',
    '',
    '**From:** Agent Lead (agent-lead), through inbox/',
    '',
    '**Assignee:** agent-a',
    '**Reviewer:** agent-archive',
    '**Depends on:** Board actions',
    '**Reviews:** tasks/x.md (round 2)',
    '',
    '## Goal',
    'Read like a ticket. **Priority:** stays inside a section.',
    '',
    '## Review',
    'Approved — 2026-11-09 (Agent Lead).'
  ].join('\n')
  assert.equal(briefBody(brief), '## Goal\nRead like a ticket. **Priority:** stays inside a section.')
  assert.equal(briefField(brief, 'From'), 'Agent Lead (agent-lead), through inbox/')
  assert.equal(briefField(brief, 'Depends on'), 'Board actions')
  assert.equal(briefField(brief, 'Owner'), null)
})

test('a round reads as its outcome or where it is', () => {
  const report = { outcome: 'failed', subject: null, body: '', filesModified: [] }
  assert.equal(roundStatus({ status: 'completed', report }), 'failed')
  assert.equal(roundStatus({ status: 'completed', report: null }), 'completed')
  assert.equal(roundStatus({ status: 'dispatched', report: null }), 'working')
  assert.equal(roundStatus({ status: 'ready', report: null }), 'queued')
  assert.deepEqual(roundsOf(item({ key: 'x', taskId: 't3', olderTaskIds: ['t1', 't2'], status: 'dispatched' })).map((round) => [round.round, round.taskId]), [[3, 't3']])
  assert.deepEqual(roundsOf(item({ key: 'y' })), [])
})

test('a task Orca leaves blocked after its worker ended counts as failed; one blocked by a gate or with a live worker does not', () => {
  assert.equal(countsAsFailed({ status: 'failed' }), true)
  assert.equal(countsAsFailed({ status: 'blocked', workerEnded: true }), true)
  assert.equal(countsAsFailed({ status: 'blocked', workerEnded: false }), false, 'a gate, or a worker still on it')
  assert.equal(countsAsFailed({ status: 'blocked' }), false, 'the reader could not tell')
  assert.equal(countsAsFailed({ status: 'dispatched', workerEnded: true }), false, 'started again since')
  assert.equal(countsAsFailed(null), false)
  assert.equal(roundStatus({ status: 'blocked', workerEnded: true, report: null }), 'failed')
  assert.equal(roundStatus({ status: 'blocked', report: null }), 'blocked')
  assert.deepEqual(roundsOf(item({ key: 'z', taskId: 't1', status: 'blocked', workerEnded: true })).map((round) => roundStatus(round)), ['failed'])

  const review = (status: string, workerEnded: boolean) =>
    item({ key: `r-${status}-${workerEnded}`, persona: 'agent-b', reviews: 'tasks/x.md', reviewRound: 1, status, workerEnded, createdAt: '2026-11-09T09:00:00Z', completedAt: '2026-11-09T09:30:00Z' })
  const titles = (entry: BoardItem) => historySteps(item({ key: 'x', specFile: 'tasks/x.md', reviewTasks: [entry] })).map((step) => [step.title, step.tone])
  assert.deepEqual(titles(review('blocked', true)), titles(review('failed', false)))
  assert.deepEqual(titles(review('blocked', true)).at(-1), ['Review stopped (round 1)', 'danger'])
  assert.deepEqual(titles(review('blocked', false)).at(-1), ['Review delivered (round 1)', 'review'])
})

test('a review reported as failed shows its subject in History without a verdict', () => {
  const review = item({
    key: 'review', persona: 'b', reviews: 'tasks/x.md', reviewRound: 1, status: 'failed',
    createdAt: '2026-11-09T09:00:00Z', completedAt: '2026-11-09T09:30:00Z',
    report: { outcome: 'failed', subject: 'Approve: partial findings', body: '', filesModified: [] }
  })
  const card = item({ key: 'x', specFile: 'tasks/x.md', reviewTasks: [review] })
  const step = historySteps(card, [agent('b', 'Reviewer')]).find((entry) => entry.title === 'Review reported as failed (round 1)')
  assert.equal(step?.detail, 'Reviewer reported the review as failed: Approve: partial findings')
  assert.equal(step?.aside, '')
})

test('moves follow the team workflow: start, request changes, verdicts; the rest is refused', () => {
  const spec = { specFile: 'tasks/x.md' }
  const backlog = item({ key: 'a', column: 'Backlog', state: 'not-started', ...spec })
  assert.deepEqual(planMove(backlog, 'In Progress'), { action: 'start' })
  assert.deepEqual(planMove(backlog, 'Done'), { action: 'verdict', options: ['Closed'] })
  assert.equal(planMove(backlog, 'Under Review').action, 'refuse')

  const working = item({ key: 'c', column: 'In Progress', state: 'working', taskId: 't', ...spec })
  assert.equal(planMove(working, 'Done').action, 'refuse')

  const review = item({ key: 'd', column: 'Under Review', state: 'not-reviewed', taskId: 't', ...spec })
  assert.deepEqual(planMove(review, 'Done'), { action: 'verdict', options: ['Merged', 'Approved', 'Closed'] })
  assert.deepEqual(planMove(review, 'In Progress'), { action: 'changes' })
  assert.equal(planMove(review, 'Backlog').action, 'refuse')

  assert.equal(planMove(item({ key: 'e', column: 'Done', state: 'approved', ...spec }), 'Under Review').action, 'refuse')
  assert.equal(planMove(item({ key: 'f', column: 'Under Review', state: 'not-reviewed' }), 'Done').action, 'refuse', 'inline tasks have no spec')
  assert.equal(planMove(item({ key: 'g', column: 'Backlog', state: 'queued-ready', taskId: 't', ...spec }), 'In Progress').action, 'refuse')
})

test('assignee and priority change only before the task is in Orca', () => {
  assert.deepEqual(editableBeforeStart(item({ key: 'a', column: 'Backlog', state: 'not-started', specFile: 'tasks/a.md' })), { ok: true })
  assert.equal(editableBeforeStart(item({ key: 'b', column: 'Backlog', state: 'queued-ready', specFile: 'tasks/b.md', taskId: 't' })).ok, false)
  assert.equal(editableBeforeStart(item({ key: 'c', column: 'Under Review', state: 'not-reviewed', specFile: 'tasks/c.md', taskId: 't' })).ok, false)
})

test('titles become file names', () => {
  assert.equal(slugify('Add login endpoint (v2)!'), 'add-login-endpoint-v2')
  assert.equal(slugify('Ünïcode café'), 'unicode-cafe')
  assert.equal(slugify('2026 plan'), 't-2026-plan')
  assert.equal(slugify('!!!'), '')
})

test('agent references, waiting cards, and who the board suggests for work and review', () => {
  const team: Agent[] = [
    { id: 'agent-a', name: 'Agent A', role: 'Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000000', note: '' },
    { id: 'agent-archive', name: 'Agent Archive', role: 'Reviewer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000000', note: '' },
    { id: 'lena', name: 'Lena', role: 'Lead', team: null, agent: null, model: null, effort: null, active: true, color: '#000000', note: '' }
  ]
  assert.equal(resolveAgentRef('agent-a', team)?.id, 'agent-a')
  assert.equal(resolveAgentRef('Agent Archive', team)?.id, 'agent-archive')
  assert.equal(resolveAgentRef('Agent A Santoso (agent-a)', team)?.id, 'agent-a')
  assert.equal(resolveAgentRef('lena', team), null, 'a lead with no CLI cannot be started')
  assert.equal(resolveAgentRef('', team), null)

  const waiting = item({ key: 'w', column: 'Backlog', state: 'waiting', specFile: 'tasks/w.md', waitingFor: ['Design'] })
  assert.match((planMove(waiting, 'In Progress') as { reason: string }).reason, /waits for Design/)
  assert.deepEqual(planMove(waiting, 'Done'), { action: 'verdict', options: ['Closed'] })
  assert.equal(stateTone('waiting'), 'queue')
  assert.equal(editableBeforeStart(waiting).ok, true, 'a waiting card can still be assigned')

  const reported = item({ key: 'r', column: 'Under Review', state: 'not-reviewed', status: 'completed', specFile: 'tasks/r.md', taskId: 't', persona: 'agent-a' })
  assert.equal(needsReviewer(reported), true)
  assert.equal(needsReviewer({ ...reported, reviewer: { key: 'k', persona: 'agent-archive', round: 1, status: 'dispatched' } }), false)
  assert.equal(needsReviewer({ ...reported, reviewer: { key: 'k', persona: 'agent-archive', round: 1, status: null } }), true, 'a review spec no Orca task runs yet still waits')
  assert.equal(needsReviewer({ ...reported, reviewer: { key: 'k', persona: 'agent-archive', round: 0, status: 'completed' } }), true, 'an earlier round')
  assert.equal(needsReviewer({ ...reported, reviews: 'tasks/x.md' }), false, 'a review card needs no reviewer')
  assert.equal(suggestedReviewer({ ...reported, proposedReviewer: 'Agent Archive' }, team, undefined), 'agent-archive')
  assert.equal(suggestedReviewer({ ...reported, proposedReviewer: 'agent-a' }, team, undefined), null, 'never the implementer')
  const decision = { model: 'm', assessedAt: 0, suggested: { agent: 'agent-archive', probability: 0.9, anyFits: 0.9, probabilities: {} }, fits: {}, fit: null, reviewer: { agent: 'agent-archive', probability: 0.8, anyFits: 0.9 }, priority: { suggested: 'P2' as const, score: 0.5, confidence: 0.5 } }
  assert.equal(suggestedReviewer(reported, team, decision), 'agent-archive')
  const open = item({ key: 'o', column: 'Backlog', state: 'not-started', specFile: 'tasks/o.md', persona: '-', proposedAssignee: 'agent-a' })
  assert.equal(suggestedAssignee(open, team, decision), 'agent-a', "the task's own line comes before Jev")
  assert.equal(suggestedAssignee({ ...open, proposedAssignee: null }, team, decision), 'agent-archive')
  assert.equal(suggestedAssignee({ ...open, proposedAssignee: null }, team, undefined), null)
  const nobody = { ...decision, suggested: { ...decision.suggested, anyFits: 0.2 }, reviewer: { ...decision.reviewer, anyFits: 0.2 } }
  assert.equal(suggestedAssignee({ ...open, proposedAssignee: null }, team, nobody), null, 'no agent fits: no suggestion')
  assert.equal(suggestedReviewer(reported, team, nobody), null, 'no agent fits: no suggestion')
  const unsure = { ...decision, suggested: { ...decision.suggested, anyFits: 0.5 } }
  assert.equal(suggestedAssignee({ ...open, proposedAssignee: null }, team, unsure), 'agent-archive', 'unsure whether anyone fits: the pick is still the suggestion')
})

test('the reviewer the board starts by itself is clear and never the implementer; otherwise it asks you', () => {
  const team: Agent[] = [
    { id: 'agent-a', name: 'Agent A', role: 'Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000000', note: '' },
    { id: 'agent-archive', name: 'Agent Archive', role: 'Reviewer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000000', note: '' },
    { id: 'dewi', name: 'Dewi', role: 'QA', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000000', note: '' }
  ]
  const reported = item({ key: 'r', column: 'Under Review', state: 'not-reviewed', status: 'completed', specFile: 'tasks/r.md', taskId: 't', persona: 'agent-a' })
  const fit = (score: number) => ({ level: score >= 1.5 ? ('Good fit' as const) : ('Poor fit' as const), score, confidence: 0.8 })
  const decision = (reviewer: string | null, fits: Record<string, number>) => ({
    model: 'm',
    assessedAt: 0,
    suggested: { agent: 'agent-a', probability: 0.9, anyFits: 0.9, probabilities: {} },
    fits: Object.fromEntries(Object.entries(fits).map(([agent, score]) => [agent, fit(score)])),
    fit: null,
    reviewer: reviewer ? { agent: reviewer, probability: 0.8, anyFits: 0.9 } : null,
    priority: { suggested: 'P2' as const, score: 0.5, confidence: 0.5 }
  })
  const unsure = (probability: number, anyFits: number) => ({ ...decision('dewi', { 'agent-archive': 3 }), reviewer: { agent: 'dewi', probability, anyFits } })
  const auto = { picker: 'jev' as const, reviews: 'auto' as const }
  assert.equal(automaticReviewerPick({ ...reported, proposedReviewer: 'Agent Archive' }, auto, team, undefined)?.agent ?? null, 'agent-archive', "the spec's Reviewer line first")
  assert.equal(automaticReviewerPick({ ...reported, proposedReviewer: 'agent-a' }, auto, team, decision('agent-archive', {}))?.agent ?? null, null, 'a Reviewer line naming the implementer starts nothing')
  assert.equal(automaticReviewerPick(reported, auto, team, decision('dewi', { 'agent-archive': 3 }))?.agent ?? null, 'dewi', "Jev's reviewer")
  assert.equal(automaticReviewerPick(reported, auto, team, unsure(0.5, 0.7))?.agent ?? null, 'dewi', "Jev's reviewer with a clear Noul")
  assert.equal(automaticReviewerPick(reported, auto, team, unsure(0.49, 0.9))?.agent ?? null, 'dewi', "Jev's reviewer at any probability: Jev is clear that some agent can review")
  assert.equal(automaticReviewerPick(reported, auto, team, unsure(0.9, 0.69))?.agent ?? null, 'agent-archive', 'Jev unsure whether anyone fits: the best clear fit')
  assert.equal(automaticReviewerPick(reported, auto, team, unsure(0.9, 0.3))?.agent ?? null, null, 'Jev says nobody fits: no fallback, you are asked')
  assert.equal(automaticReviewerPick(reported, auto, team, decision('agent-a', { 'agent-a': 3, 'agent-archive': 2 }))?.agent ?? null, 'agent-archive', 'the implementer is skipped for the best other clear fit')
  assert.equal(automaticReviewerPick(reported, auto, team, decision(null, { 'agent-a': 3, 'agent-archive': 1 }))?.agent ?? null, null, 'no clear fit: you are asked')
  assert.equal(automaticReviewerPick(reported, auto, team, undefined)?.agent ?? null, null, 'no Jev decision yet')
  assert.equal(automaticReviewerPick({ ...reported, proposedReviewer: 'Agent Archive' }, { picker: 'lead', reviews: 'auto' }, team, undefined)?.agent ?? null, 'agent-archive')
  assert.equal(automaticReviewerPick(reported, { picker: 'lead', reviews: 'auto' }, team, decision('agent-archive', { 'agent-archive': 3 }))?.agent ?? null, null, 'the lead named nobody')
  assert.equal(automaticReviewerPick({ ...reported, proposedReviewer: 'Agent Archive' }, { picker: 'me', reviews: 'auto' }, team, decision('agent-archive', {}))?.agent ?? null, null, 'you pick')
  assert.equal(automaticReviewerPick({ ...reported, proposedReviewer: 'Agent Archive' }, { picker: 'jev', reviews: 'ask' }, team, decision('agent-archive', {}))?.agent ?? null, null, 'reviews ask')
})


test("the board acts on Jev's assignee pick by its probability, and on its reviewer pick on a clear Noul, never by a Choice's confidence", () => {
  const pick = (probability: number, anyFits: number) => ({ agent: 'b', probability, anyFits })
  assert.equal(JEV_ASSIGNEE_BAR, 0.6)
  assert.equal(JEV_CONSULT_BAR, 0.5)
  assert.deepEqual(jevVerdict(pick(0.66, 0.9), 'reviewer'), { act: true }, 'a reviewer with a clear Noul starts')
  assert.deepEqual(jevVerdict(pick(0.49, 0.9), 'reviewer'), { act: true }, 'a reviewer at 49% starts: a review only reads')
  assert.deepEqual(jevVerdict(pick(0.9, 0.5), 'reviewer'), { act: false, reason: 'unsure-fits' })
  assert.deepEqual(jevVerdict(pick(0.9, 0.2), 'reviewer'), { act: false, reason: 'nobody-fits' })
  assert.deepEqual(jevVerdict(pick(0.55, 0.9), 'assignee'), { act: false, reason: 'under-bar' })
  assert.deepEqual(jevVerdict(pick(0.62, 0.9), 'assignee'), { act: true })
  assert.deepEqual(jevVerdict(pick(0.6, 0.7), 'assignee'), { act: true }, 'at both bars')
  assert.deepEqual(jevVerdict(pick(0.9, 0.31), 'assignee'), { act: false, reason: 'unsure-fits' })
  assert.deepEqual(jevVerdict(pick(0.9, 0.3), 'assignee'), { act: false, reason: 'nobody-fits' })
  assert.equal(jevWhyNot(pick(0.66, 0.9), 'reviewer'), null)
  assert.equal(jevWhyNot(pick(0.49, 0.9), 'reviewer'), null, 'a reviewer pick has no probability bar')
  assert.match(jevWhyNot(pick(0.9, 0.2), 'reviewer') ?? '', /^No agent fits/)
  assert.match(jevWhyNot(pick(0.9, 0.5), 'reviewer') ?? '', /unsure whether any agent fits \(50%\)/, 'the wait text never names a bar for a reviewer')
  assert.match(jevWhyNot(pick(0.9, 0.5), 'assignee') ?? '', /unsure whether any agent fits \(50%\)/)
  assert.match(jevWhyNot(pick(0.55, 0.9), 'assignee') ?? '', /at 55%, under the 60% bar/)
  assert.ok(!/confidence/i.test(jevWhyNot(pick(0.55, 0.9), 'assignee') ?? ''))
})

test("the same reviewer pick decides the same way in a team of two, three and six", () => {
  const worker = (id: string): Agent => ({ id, name: id, role: 'Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000000', note: '' })
  const reported = item({ key: 'r', column: 'Under Review', state: 'not-reviewed', status: 'completed', specFile: 'tasks/r.md', taskId: 't', persona: 'w0' })
  const auto = { picker: 'jev' as const, reviews: 'auto' as const }
  const decision = (probability: number, anyFits: number) => ({
    model: 'm',
    assessedAt: 0,
    suggested: { agent: 'w0', probability: 0.9, anyFits: 0.9, probabilities: {} },
    fits: {},
    fit: null,
    reviewer: { agent: 'w1', probability, anyFits },
    priority: { suggested: 'P2' as const, score: 0.5, confidence: 0.5 }
  })
  for (const size of [3, 6]) {
    const team = Array.from({ length: size }, (_, n) => worker(`w${n}`))
    assert.equal(automaticReviewerPick(reported, auto, team, decision(0.66, 0.9))?.agent ?? null, 'w1', `a team of ${size}: 66% with a clear Noul starts`)
    assert.equal(automaticReviewerPick(reported, auto, team, decision(0.45, 0.9))?.agent ?? null, 'w1', `a team of ${size}: 45% with a clear Noul starts too`)
    assert.equal(automaticReviewerPick(reported, auto, team, decision(0.9, 0.5))?.agent ?? null, null, `a team of ${size}: an unsure Noul waits`)
    assert.equal(automaticReviewerPick(reported, auto, team, decision(0.9, 0.2))?.agent ?? null, null, `a team of ${size}: nobody fits`)
  }
  // A team of two has one reviewer candidate: Jev is asked no Choice, so the pick has probability 1 and the Noul decides alone.
  const pair = [worker('w0'), worker('w1')]
  assert.equal(automaticReviewerPick(reported, auto, pair, decision(1, 0.9))?.agent ?? null, 'w1', 'a team of two: a clear Noul starts the only candidate')
  assert.equal(automaticReviewerPick(reported, auto, pair, decision(1, 0.5))?.agent ?? null, null, 'a team of two: an unsure Noul waits')
  assert.equal(automaticReviewerPick(reported, auto, pair, decision(1, 0.2))?.agent ?? null, null, 'a team of two: nobody fits')
})

const team: Agent[] = [
  { id: 'agent-b', name: 'Agent B', role: 'Principal', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000000', note: '' },
  { id: 'agent-a', name: 'Agent A', role: 'Senior', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000000', note: '' },
  { id: 'lena', name: 'Lena', role: 'Lead', team: null, agent: null, model: null, effort: null, active: true, color: '#000000', note: '' },
  { id: 'old', name: 'Old', role: 'Senior', team: null, agent: 'claude', model: null, effort: null, active: false, color: '#000000', note: '' }
]

test('an old ID or name follows team.json renamed to the agent', () => {
  const renamed = { 'agent-archive': 'agent-b', 'agent-archive-pratama': 'agent-b', 'agent-a': 'agent-b' }
  for (const ref of ['agent-archive', 'Agent Archive', 'Agent Archive (agent-archive)', 'Agent Archive Pratama', 'agent-b']) assert.equal(resolveAgentRef(ref, team, renamed)?.id, 'agent-b', ref)
  assert.equal(resolveAgentRef('agent-archive', team), null, 'without the map')
  assert.equal(resolveAgentRef('agent-a', team, renamed)?.id, 'agent-a', 'an agent that has the ID wins over the map')
  assert.equal(resolveAgentRef('toString', team, renamed), null)
  assert.equal(currentAgentId('agent-archive', team, renamed), 'agent-b')
  assert.equal(currentAgentId('ghost', team, renamed), 'ghost')
  assert.equal(findAgent('AGENT-ARCHIVE', team, renamed)?.name, 'Agent B')
  assert.deepEqual(renamedFrom('agent-b', renamed), ['agent-archive', 'agent-archive-pratama', 'agent-a'])
  assert.equal(nameFromId('agent-archive-pratama'), 'Agent Archive Pratama')
  const reviewed = item({ key: 'spec:agent-a-x', column: 'Under Review', state: 'not-reviewed', specFile: 'tasks/agent-a-x.md', proposedReviewer: 'agent-archive' })
  assert.equal(suggestedReviewer(reviewed, team, undefined, { 'agent-archive': 'agent-b' }), 'agent-b')
  assert.equal(suggestedAssignee({ ...reviewed, proposedAssignee: 'Agent Archive' }, team, undefined, { 'agent-archive': 'agent-b' }), 'agent-b')
})

test('a line whose first match cannot be started reaches a startable agent of that name; a name reaches the agent by its ID form', () => {
  const dewi = (id: string, patch: Partial<Agent>): Agent => ({ id, name: 'Dewi', role: 'QA', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#000000', note: '', ...patch })
  const dewis = [dewi('dewi', { active: false }), dewi('dewi-2', {})]
  for (const ref of ['Dewi', 'dewi']) assert.equal(resolveAgentRef(ref, dewis)?.id, 'dewi-2', ref)
  assert.equal(resolveAgentRef('Dewi', [dewi('dewi', { active: false }), dewi('dewi-2', { active: false })]), null, 'no startable Dewi')
  assert.equal(resolveAgentRef('Dewi', [dewi('dewi', { agent: null }), dewi('dewi-2', { name: 'Dewi Putri' })]), null, 'another name is not meant')
  assert.deepEqual(cardsNaming('dewi-2', [item({ key: 'spec:x', column: 'Backlog', state: 'not-started', specFile: 'tasks/x.md', proposedReviewer: 'Dewi' })], dewis), { notStarted: 1, started: 0 })
  // "Dewi Lestari" renamed "Dewi-Lestari" keeps the ID dewi-lestari, which the old name still names.
  const kept = [dewi('dewi-lestari', { name: 'Dewi-Lestari' })]
  assert.equal(resolveAgentRef('Dewi Lestari', kept)?.id, 'dewi-lestari')
  assert.equal(resolveAgentRef('Dewi Lestari', kept, { 'dewi-lestari': 'ghost' })?.id, 'dewi-lestari', 'an ID an agent has wins over the map')
})

test('the team check reads the Assignee line only of a card with no owner, and a Depends on entry finds its card', () => {
  const owned = item({ key: 'spec:o', column: 'Backlog', state: 'not-started', persona: 'agent-a', title: 'O', specFile: 'tasks/agent-a-o.md', proposedAssignee: 'ghost' })
  assert.deepEqual(teamProblems([owned], team, {}, { 'agent-a': '# Agent A' }), [], 'the owner does it; the Assignee line is not read')
  assert.deepEqual(teamProblems([{ ...owned, persona: '-' }], team, {}, {}).map((problem) => problem.issues.map((issue) => issue.line)), [['Assignee']])
  const design = item({ key: 'spec:d', column: 'Done', state: 'closed', title: 'Design', specFile: 'tasks/design.md' })
  assert.equal(dependencyCard('design', owned, [owned, design])?.key, 'spec:d')
  assert.equal(dependencyCard('tasks/design.md', owned, [owned, design])?.key, 'spec:d')
  assert.equal(dependencyCard('O', owned, [owned, design]), null, 'never the card itself')
})

test('the team check flags cards not Done naming no active agent, a missing task, or an agent with no prompt', () => {
  const prompts = { 'agent-b': '# Agent B', 'agent-a': '', lena: '', old: '# Old' }
  const backlog = { column: 'Backlog' as const, state: 'not-started' as const, persona: '-' }
  const cards = [
    item({ key: 'spec:a', ...backlog, title: 'A', specFile: 'tasks/a.md', proposedAssignee: 'ghost', proposedReviewer: 'agent-archive', dependsOn: ['B', 'tasks/b.md', 'Nope'] }),
    item({ key: 'spec:b', ...backlog, title: 'B', specFile: 'tasks/b.md', proposedReviewer: 'old' }),
    item({ key: 'spec:c', column: 'In Progress', state: 'working', persona: 'agent-a', title: 'C', specFile: 'tasks/c.md', taskId: 't1', proposedReviewer: 'lena' }),
    item({ key: 'spec:d', column: 'Done', state: 'closed', title: 'D', specFile: 'tasks/d.md', proposedReviewer: 'ghost' })
  ]
  const problems = teamProblems(cards, team, { 'agent-archive': 'agent-b' }, prompts)
  assert.deepEqual(
    problems.map((problem) => [problem.key, problem.fixable, problem.issues.map((issue) => issue.text)]),
    [
      ['spec:a', true, ['Assignee names "ghost", an agent that does not exist', 'Depends on "Nope", which is not on the board']],
      ['spec:b', true, ['Reviewer names Old, who is inactive']],
      ['spec:c', false, ['Reviewer names Lena, a lead who is never started', 'Agent A has no prompt (agents/agent-a.md)']]
    ]
  )
  assert.deepEqual(teamProblems(cards, team, { 'agent-archive': 'agent-b' }, { ...prompts, 'agent-a': '# Agent A' }).length, 3)
  assert.deepEqual(cardsNaming('agent-b', cards, team, { 'agent-archive': 'agent-b' }), { notStarted: 1, started: 0 })
  assert.deepEqual(cardsNaming('lena', cards, team), { notStarted: 0, started: 1 })
  assert.deepEqual(cardsNaming('agent-a', cards, team), { notStarted: 0, started: 0 })
  const owned = item({ key: 'spec:e', column: 'In Progress', state: 'working', persona: 'agent-a', title: 'E', specFile: 'tasks/e.md', taskId: 't2', proposedAssignee: 'agent-b' })
  assert.deepEqual(cardsNaming('agent-b', [owned], team), { notStarted: 0, started: 0 }, 'the Assignee line of a card with an owner is not read')
})

test('a round header names the model and effort it ran with, when the board kept them', () => {
  assert.equal(roundLaunchLabel({ model: 'claude-opus-5-5', effort: 'high' }), 'claude-opus-5-5 · high')
  assert.equal(roundLaunchLabel({ model: 'claude-opus-5-5', effort: null }), 'claude-opus-5-5')
  assert.equal(roundLaunchLabel({ model: null, effort: null }), 'default model')
  assert.equal(roundLaunchLabel({}), null)
})

const catalogModel = (id: string, efforts: string[]): CatalogModel => ({ id, label: id, description: '', isDefault: false, efforts: efforts.map((value) => ({ value, label: value })), defaultEffort: null })

test("Effort with no model list: the CLI's known levels next to a typed model, and a saved level is never dropped", () => {
  assert.deepEqual(effortChoices([], 'claude', 'claude-opus-5-5', null).map((entry) => entry.value), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(effortChoices([], 'codex', 'gpt-6.1-sol', null).map((entry) => entry.value), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(effortChoices([], 'pi', 'provider-a/model-1', null), [
    { value: 'off', label: 'Off' },
    { value: 'minimal', label: 'Minimal' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Extra high' },
    { value: 'max', label: 'Max' }
  ])
  assert.deepEqual(effortChoices([], 'claude', '  ', 'high'), [], 'no model typed yet: nothing to pick')
  assert.deepEqual(effortChoices([], 'pi', '  ', 'high'), [], 'no model typed yet for Pi: nothing to pick')
  assert.deepEqual(effortChoices([], 'cursor', 'gpt-x', null), [], 'a CLI the board knows no levels for')
  assert.deepEqual(effortChoices([], 'cursor', 'gpt-x', 'turbo'), [{ value: 'turbo', label: 'turbo' }], 'its saved level stays a choice')
  assert.deepEqual(effortChoices([], 'codex', 'gpt-6.1-sol', 'max').at(-1), { value: 'max', label: 'max' }, 'a saved level outside the known ones is kept')
  assert.equal(effortChoices([], 'claude', 'm', 'high').length, KNOWN_EFFORTS.claude.length, 'a known saved level is not listed twice')
  assert.equal(effortChoices([], 'pi', 'provider-a/model-1', 'xhigh').length, KNOWN_EFFORTS.pi.length, 'a known saved level is not listed twice for Pi')
  assert.equal(keepsEffort([], 'anything', 'xhigh'), true, 'an empty model list never resets the effort')
})

test('Effort with a model list: the chosen model levels; a listed model without the level drops it', () => {
  const models = [catalogModel('opus', ['low', 'high', 'max']), catalogModel('haiku', [])]
  assert.deepEqual(effortChoices(models, 'claude', 'opus', null).map((entry) => entry.value), ['low', 'high', 'max'])
  assert.deepEqual(effortChoices(models, 'claude', 'opus', 'xhigh').map((entry) => entry.value), ['low', 'high', 'max', 'xhigh'], 'the saved level shows until the model changes')
  assert.deepEqual(effortChoices(models, 'claude', 'haiku', null), [])
  assert.deepEqual(effortChoices(models, 'claude', 'unlisted', null), [], 'the known levels are only for an empty list')
  assert.equal(keepsEffort(models, 'opus', 'high'), true)
  assert.equal(keepsEffort(models, 'opus', 'xhigh'), false)
  assert.equal(keepsEffort(models, 'haiku', 'high'), false)

  const piModels = [catalogModel('provider-a/model-1', ['off', 'low', 'high']), catalogModel('provider-b/model-2', [])]
  assert.deepEqual(effortChoices(piModels, 'pi', 'provider-a/model-1', null).map((entry) => entry.value), ['off', 'low', 'high'])
  assert.deepEqual(effortChoices(piModels, 'pi', 'provider-b/model-2', null), [])
  assert.deepEqual(effortChoices(piModels, 'pi', 'provider-c/unlisted', null), [], 'Pi known levels are only for an empty list')
})

test('history: a merge the board detected is "Merged outside the board" with its merge commit; a person\'s Merged stays as it is', () => {
  const card = item({
    key: 'spec:agent-a-ship',
    specFile: 'tasks/agent-a-ship.md',
    state: 'merged',
    review: {
      verdict: 'Merged',
      lines: ['Approved — 2026-11-10 09:00 UTC (user via Orchestra Board).', 'Merged — 2026-11-10 10:00 UTC (detected by Orchestra Board: orchestra/agent-a-ship is in release/1.0 at edb9de8).']
    }
  })
  const [approved, merged] = historySteps(card)
  assert.deepEqual([approved.title, approved.by], ['Approved', 'user via Orchestra Board'])
  assert.deepEqual(
    { title: merged.title, aside: merged.aside, by: merged.by, detail: merged.detail, tone: merged.tone, when: merged.when },
    { title: 'Merged outside the board', aside: 'edb9de8', by: 'Orchestra Board', detail: 'orchestra/agent-a-ship is in release/1.0 at edb9de8.', tone: 'done', when: Date.parse('2026-11-10T10:00:00Z') }
  )
  const byPerson = historySteps({ ...card, review: { verdict: 'Merged', lines: ['Merged — 2026-11-10 10:00 UTC (user via Orchestra Board).'] } })
  assert.deepEqual([byPerson[0].title, byPerson[0].aside], ['Merged', ''])
})

test('linked work tasks: a Depends on reaches its card, a rename included, and Orca dependencies join without duplicates', () => {
  const design = item({ key: 'spec:ana-design', column: 'Done', state: 'merged', title: 'Design', specFile: 'tasks/ana-design.md', taskId: 'task_d' })
  const api = item({ key: 'spec:ana-api', column: 'In Progress', state: 'working', title: 'API', specFile: 'tasks/ana-api.md', taskId: 'task_a' })
  const moved = item({ key: 'spec:eko-docs', column: 'Backlog', state: 'not-started', title: 'Docs', specFile: 'tasks/eko-docs.md' })
  const card = item({ key: 'spec:ana-ui', column: 'Backlog', state: 'waiting', waitingFor: ['API', 'Docs', 'Ghost (no such task)'], title: 'UI', specFile: 'tasks/ana-ui.md', dependsOn: ['Design', 'tasks/ana-api.md', 'tasks/old-docs.md', 'Ghost', 'ghost '], deps: ['task_a', 'task_d', 'task_x'] })
  const items = [design, api, moved, card]
  const links = linkedCards(card, items, { old: 'eko' })
  assert.deepEqual(links.blockedBy.map((entry) => [entry.item.key, entry.waited]), [['spec:ana-api', true], ['spec:eko-docs', true], ['spec:ana-design', false]], 'waited-for cards first, each once')
  assert.deepEqual(links.missing, ['Ghost'], 'a missing title once, ignoring case')
  assert.deepEqual(links.blocks, [])
  assert.deepEqual(linkedCards(card, items).missing, ['tasks/old-docs.md', 'Ghost'], 'without the rename the moved spec is not on the board')
})

test('linked work tasks: a dependency on an omitted card takes precedence over a loaded card with the same title', () => {
  const omitted = { key: 'spec:older', title: 'Design' }
  const design = item({ key: 'spec:newer', specFile: 'tasks/newer.md', title: 'Design', column: 'Done' })
  const source = item({ key: 'spec:source', specFile: 'tasks/source.md', dependsOn: ['Design'], column: 'Done' })
  const items = [design, source]
  const omittedLinks = { titles: { [omitted.key]: omitted.title }, sources: { [source.key]: { refs: { Design: omitted.key } } } }
  const links = linkedCards(source, items, {}, omittedLinks)
  assert.deepEqual(links.blockedBy, [])
  assert.deepEqual(links.missing, [])
  assert.deepEqual(links.omittedBlockedBy, [omitted])
  assert.deepEqual(linkedCards(design, items, {}, omittedLinks).blocks, [])
})

test('linked work tasks: an opened omitted card lists incoming links from loaded cards', () => {
  const parent = item({ key: 'spec:parent', title: 'Design', column: 'Done' })
  const dependency = item({ key: 'spec:dependency', title: 'Schema', column: 'Done' })
  const task = item({ key: 'spec:task', title: 'Fixture', taskId: 'task_fixture', column: 'Done' })
  const source = item({ key: 'spec:source', specFile: 'tasks/source.md', followUpOf: 'Design', dependsOn: ['Design', 'Schema'], deps: ['task_fixture'], column: 'Done' })
  const omittedLinks = {
    titles: { [parent.key]: parent.title, [dependency.key]: dependency.title, [task.key]: task.title },
    sources: { [source.key]: { refs: { Design: parent.key, Schema: dependency.key }, deps: { task_fixture: task.key } } }
  }
  const linksFor = (card: BoardItem) => linkedCards(card, [source], {}, omittedLinks)
  assert.deepEqual(linksFor(parent).followUps.map((link) => link.item.key), [source.key])
  assert.deepEqual(linksFor(parent).blocks, [], 'a follow-up appears once even when it also depends on the parent')
  assert.deepEqual(linksFor(dependency).blocks.map((link) => link.item.key), [source.key])
  assert.deepEqual(linksFor(task).blocks.map((link) => link.item.key), [source.key])
})

test('linked work tasks: a card the snapshot left out reads its own links to left-out cards as left out, and opens them', () => {
  const parent = item({ key: 'spec:oldest-design', title: 'Oldest design', column: 'Done' })
  const dependency = item({ key: 'spec:oldest-schema', title: 'Oldest schema', column: 'Done' })
  const blocker = item({ key: 'spec:oldest-blocker', title: 'Oldest blocker', column: 'Done', taskId: 'task_old' })
  const held = item({ key: 'spec:held', title: 'Held schema', column: 'In Progress', state: 'working' })
  const card = item({
    key: 'spec:middle',
    title: 'Middle',
    column: 'Done',
    followUpOf: 'Oldest design',
    dependsOn: ['Oldest schema', 'Held schema', 'Gone'],
    deps: ['task_old'],
    linkTargets: {
      refs: {
        'Oldest design': { key: parent.key, title: parent.title },
        'Oldest schema': { key: dependency.key, title: dependency.title },
        'Held schema': { key: held.key, title: held.title }
      },
      deps: { task_old: { key: blocker.key, title: blocker.title } }
    }
  })
  // The snapshot the details open over: only the held card is on it, the card itself is one of the oldest left out.
  const links = linkedCards(card, [held], {}, omittedLinksOf(card, [held]))
  assert.deepEqual(links.followUpOf?.omitted, { key: parent.key, title: parent.title }, 'its Follow-up of an older Done card reads as left out')
  assert.equal(links.followUpOf?.item, null)
  assert.deepEqual(links.omittedBlockedBy, [{ key: dependency.key, title: dependency.title }, { key: blocker.key, title: blocker.title }], 'its Depends on and its Orca dependency to left-out cards, each its own card')
  assert.deepEqual(links.blockedBy.map(({ item: linked }) => linked.key), [held.key], 'a target the snapshot holds is that card')
  assert.deepEqual(links.missing, ['Gone'], 'a title that names no card stays not on the board')
})

test('linked work tasks: a card the snapshot holds keeps the snapshot\'s links, whatever board.item names', () => {
  const design = item({ key: 'spec:design', title: 'Design', column: 'In Progress', state: 'working' })
  const other = item({ key: 'spec:other', title: 'Other', column: 'Done' })
  const card = item({
    key: 'spec:ui',
    title: 'UI',
    column: 'Backlog',
    state: 'waiting',
    dependsOn: ['Design', 'Gone'],
    // board.item names a target the snapshot does not hold: a held card's rows still come from the snapshot.
    linkTargets: { refs: { Design: { key: 'spec:left-out', title: other.title } } }
  })
  const plain = linkedCards(card, [design, other, card])
  assert.deepEqual(linkedCards(card, [design, other, card], {}, omittedLinksOf(card, [design, other, card])), plain, 'the snapshot\'s own match stands')
  assert.deepEqual(plain.blockedBy.map(({ item: linked }) => linked.key), [design.key])
  assert.deepEqual(plain.missing, ['Gone'])
})

test('linked work tasks: a card blocks the cards whose Depends on names it and its Orca dependents, each once', () => {
  const base = item({ key: 'spec:base', column: 'In Progress', state: 'working', title: 'Base', specFile: 'tasks/base.md', taskId: 'task_b' })
  const byLine = item({ key: 'spec:one', column: 'Backlog', state: 'waiting', title: 'One', dependsOn: ['base'] })
  const byOrca = item({ key: 'spec:two', column: 'In Progress', state: 'working', title: 'Two', deps: ['task_b'] })
  const both = item({ key: 'spec:three', column: 'Backlog', state: 'waiting', title: 'Three', dependsOn: ['Base'], deps: ['task_b'] })
  const other = item({ key: 'spec:four', column: 'Backlog', state: 'not-started', title: 'Four' })
  const links = linkedCards(base, [base, byLine, byOrca, both, other])
  assert.deepEqual(links.blocks.map((entry) => entry.item.key), ['spec:one', 'spec:three', 'spec:two'])
  assert.deepEqual(links.blockedBy, [])
  assert.deepEqual(linkedCards(other, [base, other]), { blockedBy: [], omittedBlockedBy: [], blocks: [], missing: [], waiting: false, followUpOf: null, followUps: [], followUpsFrom: null }, 'a card with no links')
})

test('linked work tasks: only a card that waits to start marks what it waits for; a started or Done card marks none', () => {
  const design = item({ key: 'spec:design', column: 'Done', state: 'merged', title: 'Design' })
  const api = item({ key: 'spec:api', column: 'In Progress', state: 'working', title: 'API' })
  const links = { dependsOn: ['Design', 'API', 'Gone'], title: 'UI' }
  const waiting = item({ key: 'spec:ui', column: 'Backlog', state: 'waiting', waitingFor: ['API', 'Gone (no such task)'], ...links })
  const started = item({ key: 'spec:ui', column: 'In Progress', state: 'working', ...links })
  const reviewed = item({ key: 'spec:ui', column: 'Under Review', state: 'reviewing', ...links })
  const done = item({ key: 'spec:ui', column: 'Done', state: 'merged', ...links })
  const marks = (card: BoardItem) => {
    const linked = linkedCards(card, [design, api, card])
    return { order: linked.blockedBy.map((entry) => [entry.item.key, entry.waited]), missing: linked.missing, waiting: linked.waiting }
  }
  assert.deepEqual(marks(waiting), { order: [['spec:api', true], ['spec:design', false]], missing: ['Gone'], waiting: true }, 'the waited-for card first, the missing title marked')
  const unmarked = { order: [['spec:design', false], ['spec:api', false]], missing: ['Gone'], waiting: false }
  assert.deepEqual(marks(started), unmarked, 'a started card keeps the spec order and marks nothing')
  assert.deepEqual(marks(reviewed), unmarked, 'an under-review card marks nothing')
  assert.deepEqual(marks(done), unmarked, 'a Done card marks nothing, a title not on the board included')
  assert.equal(marks({ ...waiting, waitingFor: [] }).waiting, false, 'nothing waits once waitingFor is empty')
})

test('linked work tasks: a start Orca queues behind unfinished Orca dependencies marks those, and Depends on titles keep their rule', () => {
  const schema = item({ key: 'spec:schema', column: 'In Progress', state: 'working', title: 'Schema', taskId: 'task_s' })
  const seed = item({ key: 'spec:seed', column: 'Done', state: 'merged', title: 'Seed', taskId: 'task_e' })
  const api = item({ key: 'spec:api', column: 'In Progress', state: 'working', title: 'API' })
  const docs = item({ key: 'spec:docs', column: 'Under Review', state: 'not-reviewed', status: 'completed', title: 'Docs', taskId: 'task_d' })
  const card = item({ key: 'spec:ui', column: 'Backlog', state: 'queued-deps', status: 'pending', title: 'UI', dependsOn: ['API', 'Gone'], deps: ['task_e', 'task_d', 'task_s'] })
  const linked = linkedCards(card, [schema, seed, docs, api, card])
  assert.deepEqual(
    linked.blockedBy.map((entry) => [entry.item.key, entry.waited]),
    [['spec:schema', true], ['spec:api', false], ['spec:seed', false], ['spec:docs', false]],
    'the unfinished Orca dependency is waited for, first; the Depends on title, the Done one and the completed one awaiting review are not'
  )
  assert.deepEqual([linked.missing, linked.waiting], [['Gone'], false], 'a title not on the board keeps the rule of a card that does not wait')
  const started = linkedCards({ ...card, state: 'working', status: 'dispatched', column: 'In Progress' }, [schema, seed, docs, api, card])
  assert.ok(started.blockedBy.every((entry) => !entry.waited), 'a started card marks none of its Orca dependencies')
})

test('linked work tasks: a follow-up links the card its triage came from, by title, or says it is not on the board', () => {
  const triaged = item({ key: 'spec:triaged', column: 'Done', state: 'merged', title: 'The triaged task' })
  const followUp = item({ key: 'spec:follow', column: 'Backlog', state: 'not-started', title: 'A follow-up', followUpOf: 'the triaged task', followUpFrom: 'Lead (lead), through inbox/' })
  const linked = linkedCards(followUp, [triaged, followUp])
  assert.equal(linked.followUpOf?.item?.key, 'spec:triaged', 'found by title, ignoring case')
  assert.equal(linked.followUpOf?.from, 'Lead')
  assert.equal(linked.followUpOf?.title, 'the triaged task')
  const gone = linkedCards({ ...followUp, followUpFrom: null }, [followUp])
  assert.deepEqual(gone.followUpOf, { title: 'the triaged task', from: 'the lead', item: null }, 'a triaged card no longer on the board, and no lead named')
  assert.equal(linkedCards(triaged, [triaged, followUp]).followUpOf, null, 'a card no triage wrote')
})

test('Agent fit groups the agents by level, Strong to Poor, best score first inside a level, with no empty level', () => {
  const fit = (level: 'Strong fit' | 'Good fit' | 'Partial fit' | 'Poor fit', score: number) => ({ level, score, confidence: 0.8 })
  const decision = {
    model: 'm',
    assessedAt: 0,
    suggested: { agent: 'a', probability: 0.9, anyFits: 0.9, probabilities: {} },
    fits: { a: fit('Good fit', 0.7), b: fit('Poor fit', 0.1), c: fit('Good fit', 0.75), d: fit('Strong fit', 0.9) },
    fit: null,
    reviewer: null,
    priority: { suggested: 'P2' as const, score: 0.5, confidence: 0.5 }
  }
  assert.deepEqual(
    fitsByLevel(decision).map((group) => [group.level, group.fits.map((entry) => entry.agent)]),
    [['Strong fit', ['d']], ['Good fit', ['c', 'a']], ['Poor fit', ['b']]],
    'no Partial line; the two Good agents share a line, the better first'
  )
  assert.deepEqual(fitsByLevel(undefined), [])
})

test('the round time row: Finished with how long it took, Started while it works or once it stopped, none before a start', () => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const card = { createdAt: '2026-01-01T10:30:00Z', completedAt: null, status: 'dispatched', workerEnded: false }
  assert.deepEqual(roundTime({ ...card, completedAt: '2026-01-01T10:51:00Z' }, now), {
    label: 'Finished',
    text: '1h ago · took 21m',
    started: Date.parse('2026-01-01T10:30:00Z'),
    finished: Date.parse('2026-01-01T10:51:00Z')
  })
  assert.deepEqual(roundTime(card, now), { label: 'Started', text: '2h ago · working', started: Date.parse('2026-01-01T10:30:00Z'), finished: null })
  assert.equal(roundTime({ ...card, status: 'failed' }, now)?.text, '2h ago · stopped')
  assert.equal(roundTime({ ...card, status: 'blocked', workerEnded: true }, now)?.text, '2h ago · stopped', 'a worker that ended blocked stopped too')
  assert.equal(roundTime({ ...card, createdAt: null }, now), null)
})

test('the round time row says Started and blocked while a blocked worker has not ended', () => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const card = { createdAt: '2026-01-01T10:30:00Z', completedAt: null, status: 'blocked' }
  const expected = { label: 'Started', text: '2h ago · blocked', started: Date.parse(card.createdAt), finished: null }
  assert.deepEqual(roundTime({ ...card, workerEnded: false }, now), expected)
  assert.deepEqual(roundTime(card, now), expected)
})

test('a waiting card shows how many tasks it waits for; any other card keeps its label', () => {
  const waiting = { state: 'waiting' as const, label: 'Waiting for: A long title of a task', waitingFor: ['A long title of a task'] }
  assert.equal(shortLabel(waiting), 'Waiting for 1 task')
  assert.equal(shortLabel({ ...waiting, waitingFor: ['One', 'Two', 'Three'] }), 'Waiting for 3 tasks')
  assert.equal(shortLabel({ ...waiting, waitingFor: ['One', 'Gone (no such task)'] }), 'Waiting for 2 tasks', 'a title that names no task counts')
  assert.equal(shortLabel({ state: 'working', label: 'Working', waitingFor: [] }), 'Working')
  assert.equal(shortLabel({ ...waiting, waitingFor: [] }), waiting.label, 'a waiting card with nothing listed keeps its label')
})

test("a failure note's excerpt quotes from the failure list to the end, else the last 20 lines, at most 60 lines", () => {
  const passing = Array.from({ length: 80 }, (_, index) => `✔ test ${index} (1ms)`)
  const node = [...passing, 'ℹ tests 82', 'ℹ fail 2', '', '✖ failing tests:', '', 'test at a.test.ts:1:1', '✖ the first fails (2ms)', '  expected 1 to equal 2'].join('\n')
  const quoted = failureExcerpt(node)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('✖ failing tests:'), 'from the failing tests line')
  assert.ok(!quoted?.text.includes('✔ test'), 'none of the passing lines')
  assert.ok(quoted?.text.endsWith('  expected 1 to equal 2'), 'to the end')
  const plain = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n')
  assert.deepEqual(failureExcerpt(`${plain}\n\n`), { text: Array.from({ length: 20 }, (_, index) => `line ${index + 11}`).join('\n'), found: false }, 'no failure line: the last 20 lines')
  const long = ['ok 1 - passes', 'not ok 2 - fails', ...Array.from({ length: 70 }, (_, index) => `  detail ${index + 1}`)].join('\n')
  const cut = failureExcerpt(long)?.text.split('\n') ?? []
  assert.equal(cut.length, FAILURE_EXCERPT_LIMIT + 1)
  assert.equal(cut[0], 'not ok 2 - fails')
  assert.equal(cut.at(-1), '… 11 more lines left out')
  assert.equal(failureExcerpt(''), null)
  assert.equal(failureExcerpt(' \n \n'), null)
})

test("a failure excerpt starts at the last header even when per-test lines come before it", () => {
  const tap = ['not ok 1 - adds', "  message: 'expected 3 to be 4'", 'not ok 2 - subtracts', "  message: 'expected -1 to be 1'", '✖ failing tests:', 'not ok 3 - adds', "  message: 'expected 3 to be 4'"].join('\n')
  const quoted = failureExcerpt(tap)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('✖ failing tests:'), 'from the header, not from the first per-test line')
})

test("a go test failure excerpt starts at the first failing test and holds every failing test's details", () => {
  const output = [
    '--- FAIL: TestAdd (0.00s)',
    '    add_test.go:12: got 3, want 4',
    '--- FAIL: TestSub (0.00s)',
    '    sub_test.go:7: got -1, want 1',
    'FAIL',
    'exit status 1',
    'FAIL\texample/math\t0.012s',
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('--- FAIL: TestAdd (0.00s)'), 'from the first failing test, not from the summary')
  assert.ok(quoted?.text.includes('add_test.go:12: got 3, want 4'))
  assert.ok(quoted?.text.includes('sub_test.go:7: got -1, want 1'))
})

test('a go test build failure quotes the compiler errors, not its summary lines', () => {
  const output = ['# example/math', './add.go:5:2: undefined: missing', './sub.go:9:6: not enough arguments in call to add', 'FAIL\texample/math [build failed]', 'FAIL'].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true, 'starts at the package line above its compiler errors')
  assert.equal(quoted?.text, output, 'all of it, being shorter than the last 20 lines')
  assert.ok(quoted?.text.includes('./add.go:5:2: undefined: missing'))
  const several = ['# example/broken', './broken.go:3:2: undefined: missing', 'FAIL\texample/broken [build failed]', 'ok  \texample/good\t0.001s', 'FAIL'].join('\n')
  const fromSeveral = failureExcerpt(several)
  assert.equal(fromSeveral?.found, true, "a passing package's line follows the failure, which starts at the package line above it")
  assert.equal(fromSeveral?.text, several)
  assert.ok(fromSeveral?.text.includes('./broken.go:3:2: undefined: missing'))
})

test("a go test -v failure excerpt starts at the failing test's own === RUN line, so the details it prints there are kept", () => {
  const output = [
    '=== RUN   TestPass',
    '    a_test.go:6: fine',
    '--- PASS: TestPass (0.00s)',
    '=== RUN   TestOne',
    '    a_test.go:10: checking one',
    '    a_test.go:12: One() = 2, want 1',
    '--- FAIL: TestOne (0.00s)',
    '=== RUN   TestSubs',
    '=== RUN   TestSubs/first',
    '    a_test.go:18: first broke',
    '=== RUN   TestSubs/second',
    '--- FAIL: TestSubs (0.00s)',
    '    --- FAIL: TestSubs/first (0.00s)',
    '    --- PASS: TestSubs/second (0.00s)',
    'FAIL',
    'FAIL\texample/checks\t1.019s',
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('=== RUN   TestOne'), "from the first failing test's own run line")
  assert.ok(!quoted?.text.includes('--- PASS: TestPass'), 'the passing test is before the quote')
  assert.ok(quoted?.text.includes('    a_test.go:10: checking one') && quoted?.text.includes('    a_test.go:12: One() = 2, want 1'), "both of the test's detail lines")
  assert.ok(quoted?.text.includes('    a_test.go:18: first broke'), "the failing subtest's detail line")
})

test("a go test -cover run's passing package line is a summary, so the compiler error stays in the last 20 lines", () => {
  const output = [
    '# example/cov/broken',
    'broken/x.go:4:9: cannot use "s" (untyped string constant) as int value in return statement',
    'FAIL\texample/cov/broken [build failed]',
    'ok  \texample/cov/other\t1.061s\tcoverage: 100.0% of statements',
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true, 'starts at the package line above the compiler error')
  assert.equal(quoted?.text, output, 'all of it, being shorter than the last 20 lines')
  assert.ok(quoted?.text.includes('broken/x.go:4:9: cannot use "s"'), 'the compiler error')
  const cached = [
    '# example/cov/broken',
    'broken/x.go:4:9: cannot use "s" (untyped string constant) as int value in return statement',
    'FAIL\texample/cov/broken [build failed]',
    'ok  \texample/cov/other\t(cached)\tcoverage: 100.0% of statements',
    'FAIL'
  ].join('\n')
  const fromCached = failureExcerpt(cached)
  assert.equal(fromCached?.found, true, 'the same, when the run was cached')
  assert.equal(fromCached?.text, cached)
  assert.ok(fromCached?.text.includes('broken/x.go:4:9: cannot use "s"'))
})

test('a go test -v build failure quotes from the package line above its compiler errors', () => {
  const output = [
    '# example/fix/pkg/broken [example/fix/pkg/broken.test]',
    'pkg\\broken\\broken.go:3:23: cannot use "s" (untyped string constant) as int value in return statement',
    'FAIL\texample/fix/pkg/broken [build failed]',
    '=== RUN   TestZ',
    '    z_test.go:5: fine',
    '--- PASS: TestZ (0.00s)',
    'PASS',
    'ok  \texample/fix/pkg/z\t0.939s',
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('# example/fix/pkg/broken [example/fix/pkg/broken.test]'), 'from the package line, above the compiler error')
  assert.ok(quoted?.text.includes('broken.go:3:23: cannot use "s"'), 'the compiler error')
  assert.equal(quoted?.text, output)
})

test("a go test -cover build failure quotes from the package line, past a test-free package's coverage line", () => {
  const output = [
    '# example/fix/pkg/broken [example/fix/pkg/broken.test]',
    'pkg\\broken\\broken.go:3:174: cannot use "s" (untyped string constant) as int value in return statement',
    'FAIL\texample/fix/pkg/broken [build failed]',
    '\texample/fix/pkg/notests\t\tcoverage: 0.0% of statements',
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('# example/fix/pkg/broken'), 'from the package line')
  assert.ok(quoted?.text.includes('broken.go:3:174: cannot use "s"'), 'the compiler error')
})

test('a go test build failure is found when at least 25 passing packages follow it', () => {
  const output = [
    '# example/fix/pkg/broken [example/fix/pkg/broken.test]',
    'pkg\\broken\\broken.go:3:23: cannot use "s" (untyped string constant) as int value in return statement',
    'FAIL\texample/fix/pkg/broken [build failed]',
    ...Array.from({ length: 25 }, (_, index) => `ok  \texample/fix/pkg/ok${index + 1}\t0.${String(index + 1).padStart(3, '0')}s`),
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('# example/fix/pkg/broken'), 'from the package line, not the passing packages')
  assert.ok(quoted?.text.includes('broken.go:3:23: cannot use "s"'), 'the compiler error')
})

test("a go test -v build failure starts at the imported package's line above its compiler errors", () => {
  const output = [
    '# example/fix/pkg/dep',
    'pkg\\dep\\dep.go:3:23: cannot use "s" (untyped string constant) as int value in return statement',
    'FAIL\texample/fix/pkg/use [build failed]',
    '=== RUN   TestZ',
    '    z_test.go:5: fine',
    '--- PASS: TestZ (0.00s)',
    'PASS',
    'ok  \texample/fix/pkg/z\t(cached)',
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('# example/fix/pkg/dep'), "from the imported package's line, though the summary names the package that imports it")
  assert.ok(quoted?.text.includes('FAIL\texample/fix/pkg/use [build failed]'), 'the summary follows the start')
})

test('a go test setup failure quotes from the package line, not its [setup failed] summary', () => {
  const output = [
    '# example/fix/pkg/missing',
    'pkg\\missing\\missing_test.go:3:8: package example/fix/nope is not in std (C:\\Program Files\\Go\\src\\example\\fix\\nope)',
    'FAIL\texample/fix/pkg/missing [setup failed]',
    '=== RUN   TestZ',
    '    z_test.go:5: fine',
    '--- PASS: TestZ (0.00s)',
    'PASS',
    'ok  \texample/fix/pkg/z\t(cached)',
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('# example/fix/pkg/missing'), 'from the package line')
  assert.ok(quoted?.text.includes('package example/fix/nope is not in std'), 'the compiler error')
})

test('a go test -v -p 1 failure starts at its test, before a package that does not build', () => {
  const output = [
    '=== RUN   TestOne',
    '    fail_test.go:5: One() = 2, want 1',
    '--- FAIL: TestOne (0.00s)',
    'FAIL',
    'FAIL\texample/fix/pkg/fail\t0.461s',
    '# example/fix/pkg/broken [example/fix/pkg/broken.test]',
    'pkg\\broken\\broken.go:3:23: cannot use "s" (untyped string constant) as int value in return statement',
    'FAIL\texample/fix/pkg/broken [build failed]',
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('=== RUN   TestOne'), "from the failing test's own run line")
  assert.ok(quoted?.text.includes('pkg\\broken\\broken.go:3:23: cannot use "s"'), 'the compiler error of the package after it')
})

test('a go test build failure quotes from the package line even when the streams join after its summary', () => {
  const output = [
    'FAIL\texample/fix/pkg/broken [build failed]',
    '# example/fix/pkg/broken [example/fix/pkg/broken.test]',
    'pkg\\broken\\broken.go:3:23: cannot use "s" (untyped string constant) as int value in return statement',
    '=== RUN   TestZ',
    '    z_test.go:5: fine',
    '--- PASS: TestZ (0.00s)',
    'PASS',
    'ok  \texample/fix/pkg/z\t0.939s',
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('# example/fix/pkg/broken [example/fix/pkg/broken.test]'), 'from the package line after the summary')
  assert.ok(quoted?.text.includes('broken.go:3:23: cannot use "s"'), 'the compiler error')
})

test('a go test build failure with no package line is a summary alone, so the quote is the last 20 lines, found false', () => {
  const output = [
    'FAIL\texample/fix/pkg/broken [build failed]',
    '=== RUN   TestZ',
    '    z_test.go:5: fine',
    '--- PASS: TestZ (0.00s)',
    'PASS',
    'ok  \texample/fix/pkg/z\t0.939s',
    'FAIL'
  ].join('\n')
  assert.deepEqual(failureExcerpt(output), { text: output, found: false }, 'all of it, being shorter than the last 20 lines')
})

test('a go test -cover package whose TestMain exits without a --- FAIL: line keeps what it printed in the tail', () => {
  const output = [
    'main setup failed',
    'program not built with -cover',
    'FAIL\texample/fix/pkg/mainfail\t0.718s',
    '\texample/fix/pkg/notests\t\tcoverage: 0.0% of statements',
    'ok  \texample/fix/pkg/fresh\t0.832s\tcoverage: [no statements]',
    'ok  \texample/fix/pkg/cached\t(cached)\tcoverage: [no statements]',
    'FAIL'
  ].join('\n')
  assert.deepEqual(failureExcerpt(output), { text: output, found: false }, 'the summary lines are not the failure')
  assert.ok(failureExcerpt(output)?.text.includes('main setup failed'), 'what the failed package printed')
})

test('a go test -v build failure starts at the package line, not at an indented "# section" a passing test logged', () => {
  const output = [
    '=== RUN   TestA',
    '    log_test.go:5: report',
    '        # section',
    '        line',
    '--- PASS: TestA (0.00s)',
    'PASS',
    'ok  \texample/fix/pkg/log\t0.631s',
    'FAIL\texample/fix/pkg/broken [build failed]',
    '# example/fix/pkg/broken [example/fix/pkg/broken.test]',
    'pkg\\broken\\broken.go:3:23: cannot use "s" (untyped string constant) as int value in return statement',
    'FAIL'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('# example/fix/pkg/broken [example/fix/pkg/broken.test]'), 'from the package line at column 0, not the indented log line')
  assert.ok(!quoted?.text.includes('        # section'), 'the indented log line is before the quote')
  assert.ok(quoted?.text.includes('broken.go:3:23: cannot use "s"'), 'the compiler error')
})

test('a TAP comment line that reads like a go package line starts no failure without a build failure', () => {
  const output = ['TAP version 13', '# pass', 'not ok 1 - adds', '  ---', "  message: 'expected 3 to be 4'", '  ...'].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('not ok 1 - adds'), 'from the failing test, not the comment above it')
  assert.ok(!quoted?.text.includes('# pass'), 'the comment is before the quote')
})

test('a jest failure excerpt starts at the first failing file and holds every one; its summary header comes first when present', () => {
  const details = ['  ● math › adds', '    expect(received).toBe(expected)', '    Expected: 4', '    Received: 3']
  const output = ['FAIL src/add.test.ts', ...details, 'PASS src/sub.test.ts', 'FAIL src/square.test.ts', '  ● math › squares', '    Expected: 9', '    Received: 8'].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('FAIL src/add.test.ts'), 'from the first failing file, not the last')
  assert.ok(quoted?.text.includes('● math › adds') && quoted?.text.includes('● math › squares'), 'both failures')
  const summary = ['PASS src/add.test.ts', 'FAIL src/sub.test.ts', ...details, '', 'Summary of all failing tests', 'FAIL src/sub.test.ts', ...details].join('\n')
  const fromSummary = failureExcerpt(summary)
  assert.equal(fromSummary?.found, true)
  assert.ok(fromSummary?.text.startsWith('Summary of all failing tests'), 'from the summary header')
})

test('a vitest failure excerpt starts at the first failing test and holds every one', () => {
  const output = [' FAIL  src/add.test.ts > math > adds', 'AssertionError: expected 3 to be 4', ' FAIL  src/sub.test.ts > math > subtracts', 'AssertionError: expected -1 to be 1'].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith(' FAIL  src/add.test.ts > math > adds'), 'from the first, not the last')
  assert.ok(quoted?.text.includes(' FAIL  src/sub.test.ts > math > subtracts'))
})

test("a TAP failure excerpt starts at the first failing subtest, not at its suite's line after them", () => {
  const output = [
    '1..3',
    '    not ok 1 - adds',
    '      ---',
    "      message: 'expected 3 to be 4'",
    '      ...',
    '    ok 2 - passes',
    '    not ok 3 - subtracts',
    '      ---',
    "      message: 'expected -1 to be 1'",
    '      ...',
    'not ok 1 - math',
    '  ---',
    "  message: 'suite failed'",
    '  ...'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('    not ok 1 - adds'), 'from the first failing subtest')
  assert.ok(quoted?.text.includes('    not ok 3 - subtracts'))
})

test("a TAP failure excerpt leaves out an early todo test's line and starts at the first real failure", () => {
  const output = [
    'TAP version 13',
    'not ok 1 - early todo # TODO',
    '  ---',
    '  duration_ms: 0.253',
    "  type: 'test'",
    '  ...',
    'ok 2 - passes',
    'not ok 3 - fails',
    '  ---',
    "  message: 'expected 1 to equal 2'",
    '  ...'
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith('not ok 3 - fails'), 'from the real failure, not the todo line')
  assert.ok(!quoted?.text.includes('early todo'), 'the todo line is before the quote')
})

test("a TAP failure excerpt starts at a test whose name holds an escaped '# TODO', which is not a todo directive", () => {
  const output = [
    'TAP version 13',
    String.raw`# Subtest: keeps \# TODO comments`,
    String.raw`not ok 1 - keeps \# TODO comments`,
    '  ---',
    '  duration_ms: 0.8334',
    "  type: 'test'",
    String.raw`  location: 'C:\\work\\plugin\\todo.test.mjs:4:1'`,
    "  failureType: 'testCodeFailure'",
    "  error: '1 == 2'",
    "  code: 'ERR_ASSERTION'",
    "  expected: 2",
    '  actual: 1',
    "  operator: '=='",
    '  stack: |-',
    String.raw`    TestContext.<anonymous> (file:///C:/work/plugin/todo.test.mjs:5:10)`,
    '    Test.runInAsyncScope (node:async_hooks:228:14)',
    '  ...',
    '# Subtest: a real todo',
    'not ok 2 - a real todo # TODO later',
    '  ---',
    '  duration_ms: 0.209',
    "  type: 'test'",
    '  ...',
    '# Subtest: adds',
    'ok 3 - adds',
    '  ---',
    '  duration_ms: 0.17',
    "  type: 'test'",
    '  ...',
    '1..3',
    '# tests 3',
    '# pass 1',
    '# fail 1',
    '# todo 1',
    ''
  ].join('\n')
  const quoted = failureExcerpt(output)
  assert.equal(quoted?.found, true)
  assert.ok(quoted?.text.startsWith(String.raw`not ok 1 - keeps \# TODO comments`), "from the failure whose name holds it")
  assert.ok(quoted?.text.includes("  error: '1 == 2'"), 'with its details')
  assert.ok(!quoted?.text.includes('TAP version 13'), 'the lines above it are left out')
})

test('a linked card shows its column, or a Done card its verdict', () => {
  assert.equal(linkStatus(item({ key: 'a', column: 'Under Review', state: 'reviewed' })), 'Under Review')
  assert.equal(linkStatus(item({ key: 'b', column: 'Done', state: 'merged' })), 'Merged')
  assert.equal(linkStatus(item({ key: 'c', column: 'Done', state: 'failed-resolved', review: { verdict: 'Closed', lines: [] } })), 'Closed')
  assert.equal(linkStatus(item({ key: 'd', column: 'Done', state: 'cancelled' })), 'Done')
})

test('the session command rows leave out the topic; the agent goes by its name or, when the name has other characters, its ID', () => {
  assert.deepEqual(sessionCommands({ id: 'ana', name: 'Ana' }).map((row) => row.text), ['orchestra-board agent ana --new', 'orchestra-board agent ana'])
  assert.deepEqual(sessionCommands({ id: 'ana-2', name: 'Ana' }).map((row) => row.text), ['orchestra-board agent ana --new', 'orchestra-board agent ana'], 'a name that is a handle wins over a different ID')
  assert.deepEqual(sessionCommands({ id: 'ana-lee', name: 'Ana Lee' }).map((row) => row.text), ['orchestra-board agent ana-lee --new', 'orchestra-board agent ana-lee'])
})

test('the file filter matches the path or old path ignoring case, and clearing it shows every file', () => {
  const files = [
    { path: 'src/App.tsx', oldPath: null },
    { path: 'src/new-name.ts', oldPath: 'src/old-name.ts' },
    { path: 'README.md', oldPath: null }
  ]
  assert.deepEqual(filterDiffFiles(files, ' app ').map((file) => file.path), ['src/App.tsx'])
  assert.deepEqual(filterDiffFiles(files, 'OLD-NAME').map((file) => file.path), ['src/new-name.ts'])
  assert.deepEqual(filterDiffFiles(files, 'nothing'), [])
  assert.equal(filterDiffFiles(files, ''), files)
  assert.equal(filterDiffFiles(files, '   '), files)
})

test('the note that hands a review back names the reviewer and the round, then the subject and the full body', () => {
  assert.equal(
    reviewHandbackNote({ reviewer: 'Agent B', round: 2, subject: 'Request changes: the header wraps', body: '1. Wrap it.\n2. Test it.\n' }),
    "Agent B's review of round 2:\n\nRequest changes: the header wraps\n\n1. Wrap it.\n2. Test it."
  )
  assert.equal(reviewHandbackNote({ reviewer: 'Agent B', round: 1, subject: null, body: '' }), "Agent B's review of round 1:")
})

const PERSON_ROUND = ['Changes requested — 2026-11-09 09:00 UTC (user via Orchestra Board). Fix it.', "Rework — 2026-11-09 09:00 UTC (user via Orchestra Board). Agent A continues with the changes above: amend the task's commit, add no commit."]
const BOARD_ROUND = [
  "Changes requested — 2026-11-09 10:00 UTC (Agent B via Orchestra Board). Agent B's review of round 2:",
  '  Request changes: two findings',
  '  1. Approved later, maybe.',
  "Rework — 2026-11-09 10:00 UTC (Agent B via Orchestra Board). Agent A continues with the changes above: amend the task's commit, add no commit."
]
/** BOARD_ROUND for another round: each board hand-back names the round its review was of. */
const boardRoundOf = (n: number) => BOARD_ROUND.map((line) => line.replace('round 2', `round ${n}`))
/** The person's hand-back at `minute` ("10:06") of a fixed day: Changes requested with `note`, then Rework. */
const personHandbackAt = (minute: string, note: string) => [
  `Changes requested — 2026-11-09 ${minute} UTC (${PERSON_AUTHOR}). ${note}`,
  `Rework — 2026-11-09 ${minute} UTC (${PERSON_AUTHOR}). Agent A continues with the changes above: amend the task's commit, add no commit.`
]

test("automatic rounds are the Changes requested lines a reviewer wrote through the board; the person's do not count", () => {
  assert.equal(automaticRounds([]), 0)
  assert.equal(automaticRounds(PERSON_ROUND), 0)
  assert.equal(automaticRounds([...PERSON_ROUND, ...BOARD_ROUND]), 1)
  assert.equal(automaticRounds([...boardRoundOf(1), ...BOARD_ROUND]), 2)
  assert.equal(lastRoundAutomatic(PERSON_ROUND), false)
  assert.equal(lastRoundAutomatic([...PERSON_ROUND, ...BOARD_ROUND]), true)
  assert.equal(lastRoundAutomatic([...BOARD_ROUND, ...PERSON_ROUND]), false, "the last round was the person's")
})

test("the board's author for a reviewer reads back as that reviewer, whatever the name: brackets go, and \"user\" gives way to the agent id", () => {
  assert.equal(boardAuthor({ id: 'b', name: 'Agent B' }), 'Agent B via Orchestra Board')
  assert.equal(boardAuthor({ id: 'qa', name: 'Agent B (QA)' }), 'Agent B QA via Orchestra Board')
  assert.equal(boardAuthor({ id: 'user-2', name: 'user' }), 'user-2 via Orchestra Board')
  assert.equal(boardAuthor({ id: 'user', name: 'User' }), 'agent user via Orchestra Board')
  assert.equal(boardAuthor({ id: 'c', name: '()' }), 'c via Orchestra Board')
})

test('automatic rounds count for a reviewer with brackets in the name and for one named "user"', () => {
  const round = (reviewer: { id: string; name: string }, n: number) => {
    const by = boardAuthor(reviewer)
    const note = reviewHandbackNote({ reviewer: reviewer.name, round: n, subject: 'Request changes: fix it', body: '1. Fix it.' })
    return [
      `Changes requested — 2026-11-09 10:0${n} UTC (${by}). ${note.split('\n\n').join('\n  ')}`,
      `Rework — 2026-11-09 10:0${n} UTC (${by}). Agent A continues with the changes above: amend the task's commit, add no commit.`
    ]
  }
  for (const reviewer of [{ id: 'qa', name: 'Agent B (QA)' }, { id: 'u', name: 'user' }]) {
    assert.equal(automaticRounds(round(reviewer, 1)), 1, reviewer.name)
    assert.equal(automaticRounds([...round(reviewer, 1), ...round(reviewer, 2)]), 2, reviewer.name)
    assert.equal(lastRoundAutomatic(round(reviewer, 1)), true, reviewer.name)
  }
})

test('a hand-back whose lines are written and whose start did not happen is pending: the same note, by, and round', () => {
  const by = boardAuthor({ id: 'qa', name: 'Agent B (QA)' })
  const note = reviewHandbackNote({ reviewer: 'Agent B (QA)', round: 2, subject: 'Request changes:  two   findings', body: '1. One.\n\n2. Two.' })
  const lines = [
    `Changes requested — 2026-11-09 10:00 UTC (${by}). Agent B (QA)'s review of round 2:`,
    '  Request changes: two findings',
    '  1. One.',
    '  2. Two.',
    `Rework — 2026-11-09 10:00 UTC (${by}). Agent A continues with the changes above: amend the task's commit, add no commit.`
  ]
  assert.equal(sendBackPending(lines, note, by), 'board')
  assert.equal(sendBackPending(lines, note.replace('round 2', 'round 3'), by), null, "a later round's review")
  assert.equal(sendBackPending(lines, note, boardAuthor({ id: 'c', name: 'Agent C' })), null, 'another reviewer')
  assert.equal(sendBackPending(lines.slice(0, 4), note, by), null, 'no Rework line yet')
  assert.equal(sendBackPending([...lines, 'Interim — 2026-11-09 11:00 UTC (user via Orchestra Board). Notes.'], note, by), null)
  // The person sent the same review back (Send back with the review) and the start failed.
  const person = lines.map((line) => line.replace(`(${by})`, `(${PERSON_AUTHOR})`))
  assert.equal(sendBackPending(person, note, by), 'person')
  assert.equal(sendBackPending(person.map((line) => line.replace('two findings', 'one finding')), note, by), null, 'the person wrote another note')
})

test("the person's same-note pair from before the round's start writes a new pair, even when the launch copy lacks it", () => {
  const note = 'Add a test for the retry.'
  const earlier = personHandbackAt('09:30', 'Handle the timeout.')
  const lines = [...earlier, ...personHandbackAt('09:59', note)]
  // Round 2 started at 10:00: the pair belongs to an earlier hand-back, and the launch copy not holding it changes nothing.
  assert.equal(personSendBackPending(lines, note, earlier, Date.parse('2026-11-09T10:00:30Z')), false)
})

test("the person's same-note pair written after the round's start is pending while the launch copy lacks it", () => {
  const note = 'Add a test for the retry.'
  const earlier = personHandbackAt('09:30', 'Handle the timeout.')
  const lines = [...earlier, ...personHandbackAt('10:06', note)]
  assert.equal(personSendBackPending(lines, note, earlier, Date.parse('2026-11-09T10:05:40Z')), true)
})

test("the person's pair the launch copy already holds is not pending: the worker received it", () => {
  const note = 'Add a test for the retry.'
  const earlier = personHandbackAt('09:30', 'Handle the timeout.')
  const lines = [...earlier, ...personHandbackAt('10:06', note)]
  assert.equal(personSendBackPending(lines, note, lines, Date.parse('2026-11-09T10:05:40Z')), false)
})

test("the person's same-note pair is not pending when the round has no start time", () => {
  const note = 'Add a test for the retry.'
  const earlier = personHandbackAt('09:30', 'Handle the timeout.')
  const lines = [...earlier, ...personHandbackAt('10:06', note)]
  assert.equal(personSendBackPending(lines, note, earlier, null), false)
})

test("the reviewer of a card's round is its review card's agent id, the one started last", () => {
  const card = item({ key: 'spec:a-x', specFile: 'tasks/a-x.md', persona: 'a' })
  const review = (key: string, persona: string, round: number, taskId: string | null, createdAt: string | null = null) =>
    item({ key, persona, reviews: 'tasks/a-x.md', reviewRound: round, taskId, createdAt })
  const items = [card, review('spec:b-review-x', 'b', 1, 'task_r1'), review('spec:c-review-x-r2', 'c', 2, null), review('spec:d-review-x-r2', 'd', 2, 'task_r2'), review('spec:e-review-y', 'e', 1, 'task_y')]
  items[4].reviews = 'tasks/a-y.md'
  assert.equal(roundReviewerId(card, items, 1), 'b')
  assert.equal(roundReviewerId(card, items, 2), 'd', 'a started review before one not started')
  assert.equal(roundReviewerId(card, items, 3), null)
  // Two started reviews of one round: the one whose Orca task was created last, whatever the spec name.
  const started = (key: string, persona: string, createdAt: string | null) => review(key, persona, 1, `task_${persona}`, createdAt)
  assert.equal(roundReviewerId(card, [started('spec:a-review-x', 'a', '2026-11-09T09:00:00Z'), started('spec:b-review-x', 'b', '2026-11-09T10:00:00Z')], 1), 'b', 'the later start also sorts later')
  assert.equal(roundReviewerId(card, [started('spec:z-review-x', 'z', '2026-11-09T09:00:00Z'), started('spec:a-review-x', 'a', '2026-11-09T10:00:00Z')], 1), 'a', 'the later start sorts earlier')
  assert.equal(roundReviewerId(card, [started('spec:a-review-x', 'a', null), started('spec:b-review-x', 'b', '2026-11-09T10:00:00Z')], 1), 'b', 'an unknown time is a tie: the later spec name')
})

test("a round's review is found through the old spec file its agent's rename moved, or another letter case", () => {
  const renamed = { 'agent-old': 'agent-new' }
  const card = item({ key: 'spec:agent-new-x', specFile: 'tasks/agent-new-x.md', persona: 'agent-new' })
  const review = (key: string, persona: string, reviews: string) => item({ key, persona, reviews, reviewRound: 1, taskId: 'task_r1' })
  const old = review('spec:agent-b-review-x', 'agent-b', 'tasks/agent-old-x.md')
  assert.equal(reviewOfRound(card, [card, old], 1, renamed), old, 'the old ID its agent renamed from')
  assert.equal(reviewOfRound(card, [card, old], 1), null, 'without renamed the old file reaches no card')
  assert.equal(roundReviewerId(card, [card, old], 1, renamed), 'agent-b')
  const upper = review('spec:agent-b-review-x', 'agent-b', 'TASKS/AGENT-NEW-X.MD')
  assert.equal(reviewOfRound(card, [card, upper], 1), upper, 'the same file in another letter case')
})

test("a review that reaches another card, also under an old ID, is never this card's review", () => {
  const renamed = { 'agent-old': 'agent-new' }
  const card = item({ key: 'spec:agent-new-x', specFile: 'tasks/agent-new-x.md', persona: 'agent-new' })
  const other = item({ key: 'spec:agent-new-y', specFile: 'tasks/agent-new-y.md', persona: 'agent-new' })
  const review = item({ key: 'spec:agent-b-review-y', persona: 'agent-b', reviews: 'tasks/agent-old-y.md', reviewRound: 1, taskId: 'task_r1' })
  assert.equal(reviewOfRound(card, [card, other, review], 1, renamed), null)
  assert.equal(reviewOfRound(other, [card, other, review], 1, renamed), review)
})

test("a spec left under an agent's old ID keeps its reviews: the file still there wins over its new-ID form", () => {
  const renamed = { 'agent-old': 'agent-new' }
  const leftover = item({ key: 'spec:agent-old-x', specFile: 'tasks/agent-old-x.md', persona: 'agent-old' })
  const card = item({ key: 'spec:agent-new-x', specFile: 'tasks/agent-new-x.md', persona: 'agent-new' })
  const leftoverReview = item({ key: 'spec:c-review-old-x', persona: 'c', reviews: 'tasks/agent-old-x.md', reviewRound: 1, taskId: 'task_c' })
  const cardReview = item({ key: 'spec:b-review-new-x', persona: 'b', reviews: 'tasks/agent-new-x.md', reviewRound: 1, taskId: 'task_b' })
  const items = [leftover, card, leftoverReview, cardReview]
  assert.equal(reviewOfRound(card, items, 1, renamed), cardReview, 'the new file is the card the review names')
  assert.equal(reviewOfRound(leftover, items, 1, renamed), leftoverReview, 'the leftover keeps its own review')
  assert.equal(roundReviewerId(card, items, 1, renamed), 'b')
  // The named file gone from the board (or not read with it): the review reaches the card through the rename.
  assert.equal(reviewOfRound(card, [card, leftoverReview], 1, renamed), leftoverReview)
})

test("among a round's reviews under the old and the current spec file, the reader's order still picks the started later one", () => {
  const renamed = { 'agent-old': 'agent-new' }
  const card = item({ key: 'spec:agent-new-x', specFile: 'tasks/agent-new-x.md', persona: 'agent-new' })
  const review = (key: string, reviews: string, taskId: string | null, createdAt: string | null) =>
    item({ key, persona: 'agent-b', reviews, reviewRound: 1, taskId, createdAt })
  const oldStarted = review('spec:a-review-x', 'tasks/agent-old-x.md', 'task_old', '2026-11-09T09:00:00Z')
  const currentNotStarted = review('spec:b-review-x', 'tasks/agent-new-x.md', null, null)
  assert.equal(reviewOfRound(card, [card, oldStarted, currentNotStarted], 1, renamed), oldStarted, 'a started review before one not started')
  const currentLater = review('spec:b-review-x', 'tasks/agent-new-x.md', 'task_new', '2026-11-09T10:00:00Z')
  assert.equal(reviewOfRound(card, [card, oldStarted, currentLater], 1, renamed), currentLater, 'the later start')
})

test('a review goes back by itself only on request changes or approve with changes, while rounds are left', () => {
  const B = { id: 'b', name: 'Agent B' }
  const review = (subject: string, status = 'completed') => item({ key: 'spec:b-review-x-r2', column: 'Done', status, report: { outcome: 'succeeded', subject, body: 'The findings.', filesModified: [] } })
  const card = (lines: string[] = [], patch: Partial<BoardItem> = {}) =>
    item({
      key: 'spec:a-x',
      column: 'Under Review',
      state: 'reviewed',
      persona: 'a',
      specFile: 'tasks/a-x.md',
      taskId: 'task_2',
      olderTaskIds: ['task_1'],
      status: 'completed',
      review: lines.length ? { verdict: null, lines } : null,
      reviewer: { key: 'spec:b-review-x-r2', persona: 'b', round: 2, status: 'completed' },
      ...patch
    })
  const changes = review('Request changes: two findings')
  const sent = automaticSendBack(card(), changes, 2, B)
  assert.deepEqual(sent, { note: "Agent B's review of round 2:\n\nRequest changes: two findings\n\nThe findings.", by: 'Agent B via Orchestra Board', pending: false })
  assert.ok(automaticSendBack(card(), review('APPROVE WITH CHANGES — nits'), 2, B))
  assert.ok(automaticSendBack(card(), changes, 0, B), '0 reads as 1: no setting turns the send-back off')
  assert.equal(automaticSendBack(card(), review('Approve: clean'), 2, B), null, 'an approve never goes back')
  assert.equal(automaticSendBack(card(), review('Looked at it'), 2, B), null, 'an unclear verdict waits for the person')
  assert.equal(automaticSendBack(card(), review('Request changes', 'dispatched'), 2, B), null, 'the review is still running')
  assert.ok(automaticSendBack(card(BOARD_ROUND), changes, 2, B), 'one automatic round of two')
  assert.equal(automaticSendBack(card([...boardRoundOf(1), ...BOARD_ROUND]), changes, 2, B), null, 'the rounds are used up')
  assert.ok(automaticSendBack(card([...PERSON_ROUND, ...PERSON_ROUND]), changes, 1, B), "the person's rounds do not count")
  assert.equal(automaticSendBack(card([], { review: { verdict: 'Approved', lines: ['Approved — 2026-11-09 (user via Orchestra Board).'] } }), changes, 2, B), null, "the person's verdict stands")
  assert.equal(automaticSendBack(card([], { reviewer: { key: 'spec:b-review-x', persona: 'b', round: 1, status: 'completed' } }), changes, 2, B), null, "an earlier round's review")
  assert.equal(automaticSendBack(card([], { column: 'In Progress', status: 'dispatched' }), changes, 2, B), null)
  assert.ok(automaticSendBack(card([], { status: 'failed', report: { outcome: 'failed', subject: 'A check fails', body: '', filesModified: [] } }), changes, 2, B), 'a round reported as failed, once reviewed')
  assert.equal(automaticSendBack(card([], { status: 'failed', report: null }), changes, 2, B), null, 'a round that failed with no report')
  // A reviewer whose name has brackets, or reads "user": its automatic round still counts, so 1 round stops after one.
  for (const reviewer of [{ id: 'qa', name: 'Agent B (QA)' }, { id: 'u', name: 'user' }]) {
    const first = automaticSendBack(card([], { olderTaskIds: [], taskId: 'task_1', reviewer: { key: 'spec:b-review-x-r2', persona: reviewer.id, round: 1, status: 'completed' } }), changes, 1, reviewer)
    if (!first) throw new Error(`${reviewer.name}: no hand-back`)
    const written = [`Changes requested — 2026-11-09 10:00 UTC (${first.by}). ${first.note.split('\n\n').join('\n  ')}`, `Rework — 2026-11-09 10:00 UTC (${first.by}). Agent A continues with the changes above: amend the task's commit, add no commit.`]
    assert.equal(automaticSendBack(card(written), changes, 1, reviewer), null, `${reviewer.name}: the round is used up`)
    // The same lines with the start still to happen (the round has no new task): only the start is left, and the round is not used up.
    const retry = automaticSendBack(card(written, { olderTaskIds: [], taskId: 'task_1', reviewer: { key: 'spec:b-review-x-r2', persona: reviewer.id, round: 1, status: 'completed' } }), changes, 1, reviewer)
    assert.deepEqual(retry, { ...first, pending: true }, `${reviewer.name}: a retry starts the worker only`)
  }
  // The person's Send back with this review whose start failed: retried as theirs, without using a round, whatever the verdict.
  const note = "Agent B's review of round 2:\n\nRequest changes: two findings\n\nThe findings."
  const personSent = [`Changes requested — 2026-11-09 10:00 UTC (${PERSON_AUTHOR}). ${note.split('\n\n').join('\n  ')}`, `Rework — 2026-11-09 10:00 UTC (${PERSON_AUTHOR}). Agent A continues with the changes above: amend the task's commit, add no commit.`]
  assert.deepEqual(automaticSendBack(card(personSent), changes, 1, B), { note, by: PERSON_AUTHOR, pending: true })
  assert.deepEqual(automaticSendBack(card([...boardRoundOf(1), ...personSent]), changes, 1, B), { note, by: PERSON_AUTHOR, pending: true }, 'rounds used up')
  const approved = review('Approve: clean')
  const approvedNote = "Agent B's review of round 2:\n\nApprove: clean\n\nThe findings."
  const approvedSent = personSent.map((line) => line.replace('Request changes: two findings', 'Approve: clean'))
  assert.deepEqual(automaticSendBack(card(approvedSent), approved, 1, B), { note: approvedNote, by: PERSON_AUTHOR, pending: true }, 'the person sent an approve back')
  assert.equal(automaticSendBack(card([...boardRoundOf(1), ...personSent, ...boardRoundOf(3).map((line) => line.replace('10:00', '11:00'))]), changes, 1, B), null, 'used up after a send back of the person\'s')
})

/** A board round: the review of round `n` asked for changes, and the board sent it back by itself. */
const boardRound = (n: number, reviewer = 'Agent B') => [
  `Changes requested — 2026-11-09 1${n}:00 UTC (${reviewer} via Orchestra Board). ${reviewer}'s review of round ${n}:`,
  '  Request changes: fix it',
  `Rework — 2026-11-09 1${n}:00 UTC (${reviewer} via Orchestra Board). Agent A continues with the changes above: amend the task's commit, add no commit.`
]
const personRound = (n: number) => [
  `Changes requested — 2026-11-09 1${n}:30 UTC (user via Orchestra Board). Polish it.`,
  `Rework — 2026-11-09 1${n}:30 UTC (user via Orchestra Board). Agent A continues with the changes above: amend the task's commit, add no commit.`
]
/** A card whose worker reported round `round`, with these `## Review` lines and no review of that round yet. */
const reported = (round: number, lines: string[], patch: Partial<BoardItem> = {}) =>
  item({
    key: 'spec:a-x',
    column: 'Under Review',
    state: 'not-reviewed',
    persona: 'a',
    specFile: 'tasks/a-x.md',
    taskId: `task_${round}`,
    olderTaskIds: Array.from({ length: round - 1 }, (_, index) => `task_old_${index}`),
    status: 'completed',
    review: lines.length ? { verdict: null, lines } : null,
    reviewer: round > 1 ? { key: `spec:b-review-x-r${round - 1}`, persona: 'b', round: round - 1, status: 'completed' } : null,
    ...patch
  })

test('review rounds read as 1 to 5, and the setting spells out what a number runs', () => {
  assert.equal(MIN_REVIEW_ROUNDS, 1)
  assert.equal(MAX_REVIEW_ROUNDS, 5)
  for (const [value, read] of [[0, 1], [-1, 1], ['x', 1], [undefined, 1], [null, 1], [1.5, 1], [3, 3], ['4', 4], [7, 5]] as const) assert.equal(reviewRoundsOf(value), read, String(value))
  assert.equal(reviewRoundsFlow(1), '1: review → rework → waits for you.')
  assert.equal(reviewRoundsFlow(2), '2: review → rework → review → rework → waits for you.')
  assert.equal(reviewRoundsFlow(5), `5: ${Array(5).fill('review → rework').join(' → ')} → waits for you.`)
})

test("the rework of the last review round is held: with 1, 2 and 5 rounds, after an approve, and after the person's Send back", () => {
  // 1 round: the first report is reviewed; the rework of round 1's review is held.
  assert.equal(roundsUsedHold(reported(1, []), 1), null, 'the first report is reviewed')
  assert.deepEqual(roundsUsedHold(reported(2, boardRound(1)), 1), { round: 2, reviewed: 1, reviewer: 'Agent B', rounds: 1 })
  assert.equal(roundsHoldText(roundsUsedHold(reported(2, boardRound(1)), 1)!), "Reworked after Agent B's review of round 1; not reviewed again (Review rounds: 1)")
  // 2 rounds: the first rework is reviewed again, the second is held.
  assert.equal(roundsUsedHold(reported(2, boardRound(1)), 2), null)
  assert.deepEqual(roundsUsedHold(reported(3, [...boardRound(1), ...boardRound(2)]), 2), { round: 3, reviewed: 2, reviewer: 'Agent B', rounds: 2 })
  // 5 rounds: held after the fifth rework only.
  const five = [1, 2, 3, 4, 5].flatMap((n) => boardRound(n))
  assert.equal(roundsUsedHold(reported(5, five.slice(0, 12)), 5), null)
  assert.deepEqual(roundsUsedHold(reported(6, five), 5), { round: 6, reviewed: 5, reviewer: 'Agent B', rounds: 5 })
  // 0 in team.json reads as 1.
  assert.ok(roundsUsedHold(reported(2, boardRound(1)), 0))
  // An approve sends nothing back, whatever the round: nothing to hold, and the card is final (mergeBlocker).
  const approved = reported(2, boardRound(1), { state: 'reviewed', reviewer: { key: 'spec:b-review-x-r2', persona: 'b', round: 2, status: 'completed' } })
  assert.equal(roundsUsedHold(approved, 1), null, 'a reviewed round is not held')
  assert.equal(automaticSendBack(approved, item({ key: 'spec:b-review-x-r2', status: 'completed', report: { outcome: 'succeeded', subject: 'Approve', body: '', filesModified: [] } }), 5, { id: 'b', name: 'Agent B' }), null)
  // The person's Send back is never counted: its rework is reviewed as Start reviews says.
  assert.equal(roundsUsedHold(reported(3, [...boardRound(1), ...personRound(2)]), 1), null, "the person's Send back is reviewed")
  assert.equal(roundsUsedHold(reported(2, personRound(1)), 1), null)
  // The person's Send back of the held card, whose round the board does not see yet: the round it shows stays held.
  assert.ok(roundsUsedHold(reported(2, [...boardRound(1), ...personRound(2)]), 1), 'no review of the round being sent back')
  // The person's Send back of the same review, after the board's hand-back could not start: that one started round 2.
  const personSame = [
    `Changes requested — 2026-11-09 11:30 UTC (user via Orchestra Board). Agent B's review of round 1:`,
    '  Request changes: fix it',
    `Rework — 2026-11-09 11:30 UTC (user via Orchestra Board). Agent A continues with the changes above: amend the task's commit, add no commit.`
  ]
  assert.equal(roundsUsedHold(reported(2, [...boardRound(1), ...personSame]), 1), null, "the person's retry is not counted")
  assert.equal(automaticRounds([...boardRound(1), ...personSame]), 0, 'the send-back count drops the hand-back that did not start too')
  assert.ok(roundsUsedHold(reported(3, [...boardRound(1), ...personSame, ...boardRound(2)]), 1), "the board's next round counts as the first")
  // The hold and the board's own send-back read one count: with 2 rounds, when the person resends round 1's review
  // (its automatic review of round 2 did not start), the board's next send-back is its second round either way.
  const resent = [...boardRound(1), ...personSame, ...boardRound(3)]
  assert.equal(automaticRounds(resent), 1)
  assert.equal(roundsUsedHold(reported(4, resent), 2), null, 'a round is left: the rework is reviewed')
  const round4 = reported(4, resent, { reviewer: { key: 'spec:b-review-x-r4', persona: 'b', round: 4, status: 'completed' } })
  const changes4 = item({ key: 'spec:b-review-x-r4', status: 'completed', report: { outcome: 'succeeded', subject: 'Request changes: again', body: '', filesModified: [] } })
  assert.ok(automaticSendBack(round4, changes4, 2, { id: 'b', name: 'Agent B' }), 'so its review that asks for changes goes back by itself')
  assert.ok(roundsUsedHold(reported(5, [...resent, ...boardRound(4)]), 2), 'and that rework is held')
  // The lead's triage's send-back is no review round: its rework is never held.
  const triaged = [
    `Changes requested — 2026-11-09 11:00 UTC (Agent C via Orchestra Board). Agent C's triage of round 1: these items block the merge.`,
    '  1. Retry on timeout',
    `Rework — 2026-11-09 11:00 UTC (Agent C via Orchestra Board). Agent A continues with the changes above: amend the task's commit, add no commit.`
  ]
  assert.equal(roundsUsedHold(reported(2, triaged), 1), null)
  // A review of the held round that started (the person's Review) ends the hold.
  assert.equal(roundsUsedHold(reported(2, boardRound(1), { reviewer: { key: 'spec:c-review-x-r2', persona: 'c', round: 2, status: 'dispatched' } }), 1), null)
})

test('a rework of the last review round its worker reported as failed is not held: it waits for its review, and Approve & merge only after it approves', () => {
  const team = [agent('a', 'Agent A'), agent('b', 'Agent B')]
  const board = { picker: 'jev' as const, reviews: 'auto' as const, reviewRounds: 1 }
  const card = (patch: Partial<BoardItem>) => reported(2, boardRound(1), { branch: 'orchestra/a-x', ...patch })
  const failed = card({ state: 'failed', label: 'Failed: needs a look', status: 'failed', report: { outcome: 'failed', subject: 'The typecheck fails outside the change', body: '', filesModified: [] } })
  const completed = card({})
  // The hold is for a round the worker said was done: completed round 2 is held, the same round reported as failed is not.
  assert.ok(roundsUsedHold(completed, 1))
  assert.equal(roundsUsedHold(failed, 1), null)

  const step = (entry: BoardItem) => {
    const found = nextStep({ item: entry, board, agents: team, decision: undefined })
    if (!found) throw new Error('no step')
    return found
  }
  const failedStep = step(failed)
  assert.equal(failedStep.case, 'reported-failed')
  assert.equal(failedStep.text, 'Agent A reported round 2 as failed: The typecheck fails outside the change')
  assert.deepEqual(failedStep.actions, [{ kind: 'review' }, { kind: 'send-back' }, { kind: 'done', options: ['Merged', 'Approved', 'Closed'] }], 'Review, Send back and the Done menu, no Go to merge')
  const heldStep = step(completed)
  assert.equal(heldStep.case, 'rounds-used')
  assert.deepEqual(heldStep.actions.map((action) => action.kind), ['review', 'merge', 'send-back'])

  // Its review decides, as for any round reported as failed: no merge before an approving review.
  assert.equal(mergeBlocker(failed, null, 1), 'Round 2 has no review yet.')
  const reviewed = { ...failed, state: 'reviewed' as const, label: 'Reviewed by Agent B', reviewer: { key: 'spec:b-review-x-r2', persona: 'b', round: 2, status: 'completed' } }
  const approval = item({ key: 'spec:b-review-x-r2', status: 'completed', report: { outcome: 'succeeded', subject: 'Approve: the failing check is not this change', body: '', filesModified: [] } })
  const changes = item({ key: 'spec:b-review-x-r2', status: 'completed', report: { outcome: 'succeeded', subject: 'Request changes: fix the check', body: '', filesModified: [] } })
  assert.equal(mergeBlocker(reviewed, approval, 1), null)
  assert.equal(mergeBlocker(reviewed, changes, 1), 'The review of round 2 asks for changes.')
  // The completed rework merges as it is, with no review of its round.
  assert.equal(mergeBlocker(completed, null, 1), null)
})

test('a held card waits for you, and is not one that waits for a reviewer', () => {
  const held = reported(2, boardRound(1), { proposedReviewer: 'b' })
  const snapshot = (rounds: number) => ({
    items: [held],
    board: { picker: 'lead' as const, lead: null, branch: 'new' as const, commands: false, reviews: 'auto' as const, consults: 'board' as const, leadTriage: false, reviewRounds: rounds, maxWorkers: 3, checks: [], checkMinutes: 20, resolver: null },
    agents: [{ id: 'a', name: 'Agent A' }, { id: 'b', name: 'Agent B' }] as never,
    decisions: {},
    renamed: {},
    reviewFailed: [], pendingSendBacks: []
  })
  assert.deepEqual(cardsNeedingReviewer(snapshot(1)), [])
  assert.deepEqual(cardsNeedingYou(snapshot(1)).map((entry) => entry.why), ['review rounds used: review once more, merge or send back'])
  assert.ok(!cardsNeedingYou(snapshot(2)).some((entry) => entry.why.startsWith('review rounds used')), 'a round is left: the card is not held')
})

/** A card whose round `round` reported and its review completed with `verdict`, with its own keys so several can share one snapshot. */
const changesCard = (name: string, round: number, lines: string[], verdict: string) => {
  const key = `spec:${name}`
  const reviewKey = `spec:b-review-${name}-r${round}`
  const card = reviewed(round, lines, { key, specFile: `tasks/${name}.md`, reviewer: { key: reviewKey, persona: 'b', round, status: 'completed' } })
  return { card, review: { ...reviewOf(round, verdict), key: reviewKey, reviews: card.specFile } }
}

test('a review that asks for changes with the rounds used waits for you, listed with why by the status bar and the decisions bar', () => {
  // The person's Send back started round 3 after the board's one round: its review asks for changes again.
  const afterSendBack = changesCard('a-after', 3, [...boardRound(1), ...personRound(2)], 'Request changes: still hangs')
  // The held rework, after one more Review the person started: that review asks for changes.
  const heldReviewed = changesCard('a-held', 2, boardRound(1), 'Request changes: still hangs')
  const items = [afterSendBack.card, afterSendBack.review, heldReviewed.card, heldReviewed.review]
  const snapshot = (rounds: number, patch: Record<string, unknown> = {}) => ({
    items,
    board: { picker: 'lead' as const, lead: null, branch: 'new' as const, commands: false, reviews: 'ask' as const, consults: 'board' as const, leadTriage: false, reviewRounds: rounds, maxWorkers: 3, checks: [], checkMinutes: 20, resolver: null, ...patch },
    agents: LEAD_TEAM,
    decisions: {},
    renamed: {},
    reviewFailed: [], pendingSendBacks: []
  })
  assert.deepEqual(cardsNeedingYou(snapshot(1)).map((entry) => [entry.item.key, entry.why]), [
    [afterSendBack.card.key, 'review asks for changes, review rounds used: send back or decide'],
    [heldReviewed.card.key, 'review asks for changes, review rounds used: send back or decide']
  ])
  assert.deepEqual(cardsReviewChanges(snapshot(1)).map((entry) => entry.item.key), [afterSendBack.card.key, heldReviewed.card.key], 'the decisions bar reads the same two cards')
  // A hand-back whose worker start failed is written already and retried by the board: the bars do not count it.
  const pending = { ...snapshot(1), pendingSendBacks: [afterSendBack.card.key] }
  assert.deepEqual(cardsReviewChanges(pending).map((entry) => entry.item.key), [heldReviewed.card.key])
  assert.ok(!cardsNeedingYou(pending).some((entry) => entry.item.key === afterSendBack.card.key))
  // With a round left the board sends the review back, so neither waits for you.
  assert.deepEqual(cardsReviewChanges(snapshot(2)), [])
  assert.ok(!cardsNeedingYou(snapshot(2)).some((entry) => entry.item.key === afterSendBack.card.key || entry.item.key === heldReviewed.card.key))
  // An approve never waits for a send-back, whatever the rounds.
  const approved = changesCard('a-approved', 3, [...boardRound(1), ...personRound(2)], 'Approve: clean')
  const approving = { ...snapshot(1), items: [approved.card, approved.review] }
  assert.deepEqual(cardsReviewChanges(approving), [])
  assert.ok(!cardsNeedingYou(approving).some((entry) => entry.item.key === approved.card.key))
  // The lead's triage takes an approve with changes first: the card follows the triage, not this wait.
  const approvedChanges = changesCard('a-triage', 3, [...boardRound(1), ...personRound(2)], 'Approve with changes: a nit')
  const triaged = { ...snapshot(1), items: [approvedChanges.card, approvedChanges.review] }
  assert.deepEqual(cardsReviewChanges(triaged).map((entry) => entry.why), ['review approves with changes, review rounds used: send back or decide'], 'without the triage on, an approve with changes is listed')
  assert.deepEqual(cardsReviewChanges({ ...triaged, board: { ...triaged.board, lead: 'c', leadTriage: true } }), [], 'the triage takes it')
})

test("a card with the lead's open questions waits for you, in any column and Done too, once; a card that also needs a reviewer names both", () => {
  const team = LEAD_TEAM
  const done = item({ key: 'spec:a-done', column: 'Done', state: 'merged', label: 'Merged', persona: 'a', specFile: 'tasks/a-done.md', taskId: 'task_1', openQuestions: 2 })
  const answered = reviewed(1, [], { key: 'spec:a-answered', specFile: 'tasks/a-answered.md', openQuestions: 0 })
  const asking = item({ key: 'spec:a-ask', column: 'Backlog', state: 'not-started', label: 'Not started', persona: '-', specFile: 'tasks/a-ask.md', openQuestions: 1 })
  const reviewAsk = reported(1, [], { key: 'spec:a-review', specFile: 'tasks/a-review.md', openQuestions: 2 })
  const snapshot = {
    items: [done, answered, asking, reviewAsk],
    board: { picker: 'lead' as const, lead: null, branch: 'new' as const, commands: false, reviews: 'ask' as const, consults: 'board' as const, leadTriage: false, reviewRounds: 1, maxWorkers: 3, checks: [], checkMinutes: 20, resolver: null },
    agents: team,
    decisions: {},
    renamed: {},
    reviewFailed: [], pendingSendBacks: []
  }
  assert.deepEqual(cardsNeedingYou(snapshot).map((entry) => [entry.item.key, entry.why]), [
    [done.key, 'the lead asks 2 questions'],
    [asking.key, 'pick an assignee; the lead asks 1 question'],
    [reviewAsk.key, 'pick a reviewer; the lead asks 2 questions']
  ])
  // Answered or dismissed questions leave the card alone; a card with none is not listed.
  const closed = { ...snapshot, items: [done, answered].map((entry) => ({ ...entry, openQuestions: entry.key === done.key ? 0 : undefined })) }
  assert.deepEqual(cardsNeedingYou(closed), [])
})

test('follow-ups are read from a report under a loosely matched heading, and "None" is no item', () => {
  assert.deepEqual(followUps('Done.\n\n## Follow-ups\n- Add a retry to the import\n- Rename the flag\n\n## Notes\n- not this'), ['Add a retry to the import', 'Rename the flag'])
  assert.deepEqual(followUps('**Follow-ups**\n1. One thing\n   that continues\n2. Another'), ['One thing that continues', 'Another'])
  assert.deepEqual(followUps('Follow-ups: Cache the list'), ['Cache the list'])
  assert.deepEqual(followUps('4. Known limitations\n- x\n5. Follow-ups\n- Move the parser\n6. Questions/blockers\n- none'), ['Move the parser'])
  for (const empty of ['Follow-ups: None.', '## Follow-ups\n- None', '## Follow-ups\nN/A', '**Follow-ups:** -', 'No such section', 'Follow up with the team later.']) {
    assert.deepEqual(followUps(empty), [], empty)
  }
})

test('what an approved round leaves over: follow-ups, advisory findings, and the changes an approve with changes asks for', () => {
  const findings = 'Approve\n\n- `[standards] low · src/x.ts:3 · a long name`\n- [spec] medium · src/y.ts:9 · an edge case\n\nFollow-ups:\n- Split the module'
  assert.deepEqual(
    leftOvers({ report: '## Follow-ups\n- Retry on timeout', review: { subject: 'Approve: clean', body: findings }, ranOut: false }).map((entry) => `${entry.from}/${entry.kind}: ${entry.text}`),
    ['report/follow-up: Retry on timeout', 'review/finding: [standards] low · src/x.ts:3 · a long name', 'review/finding: [spec] medium · src/y.ts:9 · an edge case', 'review/follow-up: Split the module']
  )
  const withChanges = leftOvers({ report: '', review: { subject: 'Approve with changes', body: '- [spec] low · a.ts:1 · nit' }, ranOut: true })
  assert.equal(withChanges.length, 1, 'the findings are the items; the verdict is not one more')
  assert.match(withChanges[0].text, /asked by the review .*review rounds are used up/)
  assert.match(leftOvers({ report: '', review: { subject: 'Approve with changes: rename it', body: 'Rename it.' }, ranOut: false })[0].text, /^The review approves with changes: /)
  assert.deepEqual(leftOvers({ report: 'Follow-ups: None.', review: { subject: 'Approve', body: 'Looks good.\n\nFollow-ups: None.' }, ranOut: false }), [])
})

test('a tagged review line that says it found nothing is no finding, with or without a list mark', () => {
  const nothingLines = [
    '[spec] None.',
    '`[spec]` none.',
    '[standards] None. The repository has no CLAUDE.md, AGENTS.md, CONTRIBUTING.md, CODING_STANDARDS.md or docs/. README.md\'s one-commit-per-task rule is followed. The baseline smell check found nothing: the change reuses the shared helper and adds no new logic.',
    '[standards] none · No repo standards docs; the commit is one amended fix: commit naming no round, and the comment is in general terms.'
  ]
  for (const prefix of ['', '- ', '* ', '1. ']) {
    assert.deepEqual(reviewFindings(nothingLines.map((line) => prefix + line).join('\n')), [], prefix || 'no list mark')
  }
  for (const line of ['[spec] Nothing new!', '[standards] N/A: checked the docs', '[spec] No findings — looked everywhere', '[standards] none new; nothing to add', '[spec] no finding']) {
    assert.deepEqual(reviewFindings(line), [], line)
  }
})

test('a tagged line that starts with a nothing word but holds a severity or a file, or continues as a sentence, stays a finding', () => {
  const findings = [
    '[spec] low · src/x.ts:3 · a long name',
    '[spec] None of the new tests covers an empty list',
    '[standards] None. One low note: the name is unclear',
    '[spec] none · src/x.ts:4 · still reads the old name'
  ]
  assert.deepEqual(reviewFindings(findings.join('\n')), findings)
})

test('a finding whose tag only, or whole line, is in backticks reads without the backticks around its tag', () => {
  const expected = '[standards] low · src/x.ts:3 · a long name'
  assert.deepEqual(reviewFindings('`[standards]` low · src/x.ts:3 · a long name'), [expected])
  assert.deepEqual(reviewFindings('`[standards] low · src/x.ts:3 · a long name`'), [expected])
  assert.deepEqual(reviewFindings('- `[standards]` low · src/x.ts:3 · a long name'), [expected])
})

test('an approve with changes whose tagged lines all say nothing was found leaves the verdict as its one item', () => {
  const body = '[spec] None.\n[standards] None. The repository has no CONTRIBUTING.md.'
  const items = leftOvers({ report: 'Follow-ups: None.', review: { subject: 'Approve with changes: rename it', body }, ranOut: true })
  assert.equal(items.length, 1)
  assert.ok(items[0].text.startsWith('The review approves with changes:'), items[0].text)
})

test('a triage starts only with a lead, the setting on, an approving review of this round, no automatic round pending and something left over', () => {
  const lead = { ...agent('lea', 'Lead'), role: 'Lead' }
  const agents = [agent('a', 'Agent A'), agent('b', 'Agent B'), lead]
  const board = { lead: 'lea', leadTriage: true, reviewRounds: 1 }
  const B = { id: 'b', name: 'Agent B' }
  const report = (body: string) => ({ outcome: 'succeeded', subject: 'feat: done', body, filesModified: [] })
  const review = (subject: string, body = 'Fine.') => item({ key: 'spec:b-review-x-r2', column: 'Done', status: 'completed', report: { outcome: 'succeeded', subject, body, filesModified: [] } })
  const card = (body: string, lines: string[] = [], patch: Partial<BoardItem> = {}) =>
    item({
      key: 'spec:a-x',
      column: 'Under Review',
      state: 'reviewed',
      persona: 'a',
      specFile: 'tasks/a-x.md',
      taskId: 'task_2',
      olderTaskIds: ['task_1'],
      status: 'completed',
      report: report(body),
      review: lines.length ? { verdict: null, lines } : null,
      reviewer: { key: 'spec:b-review-x-r2', persona: 'b', round: 2, status: 'completed' },
      ...patch
    })
  const two = '## Follow-ups\n- One\n- Two'
  const plan = triagePlan(card(two), review('Approve'), board, agents, B)
  assert.equal(plan?.lead.id, 'lea')
  assert.equal(plan?.round, 2)
  assert.equal(plan?.items.length, 2, 'two follow-ups, one triage')
  assert.equal(triagePlan(card('Done. Follow-ups: None.'), review('Approve', 'Fine.\n\nFollow-ups: None.'), board, agents, B), null, 'nothing left over: no triage')
  // A clean approve after a round that went back by itself: the used-up rounds are no item.
  const usedUp = ['Changes requested — 2026-11-09 10:00 UTC (Agent B via Orchestra Board). x', 'Rework — 2026-11-09 10:00 UTC (Agent B via Orchestra Board). y']
  assert.equal(triagePlan(card('Done.', usedUp), review('Approve'), board, agents, B), null)
  assert.ok(triagePlan(card('Done.', usedUp), review('Approve with changes', '- [spec] low · a.ts:1 · nit'), board, agents, B), 'approve with changes once the rounds ran out')
  assert.equal(triagePlan(card('Done.'), review('Approve with changes', '- [spec] low · a.ts:1 · nit'), board, agents, B), null, 'an automatic round is still to run')
  assert.equal(triagePlan(card(two), review('Request changes'), { ...board, reviewRounds: 0 }, agents, B), null, 'a review that asks for changes is no approval')
  assert.equal(triagePlan(card(two), review('Approve'), { ...board, leadTriage: false }, agents, B), null, 'the setting off')
  assert.equal(triagePlan(card(two), review('Approve'), { ...board, lead: null }, agents, B), null, 'no lead')
  assert.equal(triagePlan(card(two), review('Approve'), board, [agents[0], agents[1], { ...lead, agent: null }], B), null, 'a lead with no CLI is never started')
  assert.equal(triagePlan(card(two, [], { review: { verdict: 'Approved', lines: ['Approved — 2026-11-09 (user via Orchestra Board).'] } }), review('Approve'), board, agents, B), null, "the person's verdict stands")
  // A round its worker reported as failed is triaged like a completed one once its review approves; with no report, never.
  assert.equal(triagePlan(card(two, [], { status: 'failed' }), review('Approve'), board, agents, B)?.items.length, 2)
  assert.equal(triagePlan(card(two, [], { status: 'failed', report: null }), review('Approve'), board, agents, B), null)
  assert.equal(triageLeadProblem(board, [agents[0], { ...lead, active: false }]), 'Lead is inactive, so nothing is triaged: approved cards go straight to you.')
  assert.equal(triageLeadProblem(board, agents), null)
})

test("a triage report reads one item per line, and only blocking items in the board's format send the card back", () => {
  const body = [
    'Triaged 5 items.',
    '- [ready-for-agent] Retry on timeout — enhancement; not in src/ — task: Retry the import on a timeout',
    '- [wontfix] Rename the flag — not worth it — rejected before: out-of-scope/flag-names.md',
    '- [needs-info] Which limit applies? — the spec does not say',
    '- [blocks] The parser drops CRLF — bug: AC 2 fails on Windows',
    '* [ready-for-human] Ask legal about the licence',
    '- [blocker] something unknown'
  ].join('\n')
  const { items, raw } = parseTriage(body)
  assert.deepEqual(items.map((entry) => entry.outcome), ['ready-for-agent', 'wontfix', 'needs-info', 'blocks', 'ready-for-human'])
  assert.equal(items[0].task, 'Retry the import on a timeout')
  assert.equal(items[0].text, 'Retry on timeout')
  assert.equal(items[1].rejectedBefore, 'out-of-scope/flag-names.md')
  assert.equal(items[3].detail, 'bug: AC 2 fails on Windows')
  assert.deepEqual(raw, ['- [blocker] something unknown'])
  assert.equal(triageSummary(items), '5 items: 1 blocker, 1 task, 1 wontfix, 2 questions')
  assert.equal(triageSummary([]), "no items in the board's format")

  const L = { id: 'lea', name: 'Lead' }
  const triage = (text: string, round = 2, status = 'completed') => item({ key: 'spec:lea-triage-x-r2', persona: 'lea', triages: 'tasks/a-x.md', triageRound: round, status, report: { outcome: 'succeeded', subject: 'Triaged', body: text, filesModified: [] } })
  const card = (lines: string[] = [], patch: Partial<BoardItem> = {}) =>
    item({ key: 'spec:a-x', column: 'Under Review', state: 'reviewed', persona: 'a', specFile: 'tasks/a-x.md', taskId: 'task_2', olderTaskIds: ['task_1'], status: 'completed', review: lines.length ? { verdict: null, lines } : null, ...patch })
  const sent = triageSendBack(card(), triage(body), L)
  assert.deepEqual(sent, { note: "Lead's triage of round 2: these items block the merge.\n\n1. The parser drops CRLF — bug: AC 2 fails on Windows", by: 'Lead via Orchestra Board', pending: false })
  assert.equal(triageSendBack(card(), triage('- [ready-for-agent] x — task: y'), L), null, 'nothing blocks')
  assert.equal(triageSendBack(card(), triage('I looked; it all blocks.'), L), null, 'a body not in the format never sends back')
  assert.equal(triageSendBack(card(), triage(body, 1), L), null, "an earlier round's triage is stale")
  assert.equal(triageSendBack(card(), triage(body, 2, 'dispatched'), L), null, 'the triage still runs')
  assert.equal(triageSendBack(card([], { column: 'In Progress', status: 'dispatched' }), triage(body), L), null, 'the person sent it back first')
  assert.ok(triageSendBack(card([], { status: 'failed', report: { outcome: 'failed', subject: 'A check fails', body: '', filesModified: [] } }), triage(body), L), 'a round reported as failed')
  const note = (sent as { note: string }).note
  const written = (by: string) => [`Changes requested — 2026-11-09 10:00 UTC (${by}). ${note.split('\n\n').join('\n  ')}`, `Rework — 2026-11-09 10:00 UTC (${by}). Agent A continues with the changes above: amend the task's commit, add no commit.`]
  assert.deepEqual(triageSendBack(card(written('Lead via Orchestra Board')), triage(body), L), { ...(sent as object), pending: true }, 'its lines are written and only the start is left')
  const auto = ['Changes requested — 2026-11-09 09:00 UTC (Agent B via Orchestra Board). x', 'Rework — 2026-11-09 09:00 UTC (Agent B via Orchestra Board). y']
  assert.deepEqual(triageSendBack(card(auto), triage(body), L), sent, "the review rounds used do not matter: the lead's send-back is no review round")
  assert.deepEqual(triageSendBack(card([...auto, ...written(PERSON_AUTHOR)]), triage(body), L), { note, by: PERSON_AUTHOR, pending: true }, "the person's Send back with the lead's reasons is retried")
  const verdict = triageVerdict(card(), [triage(body)], 'Lead')
  assert.equal(verdict?.blocks.length, 1)
  assert.equal(verdict?.note, note)
  assert.equal(verdict?.sentBefore, null)
  assert.deepEqual(triageVerdict(card(), [triage('- [wontfix] x — y')], 'Lead'), { running: false, stopped: false, blocks: [], note: null, changed: null, sentBefore: null })
  assert.equal(triageVerdict(card(), [], 'Lead'), null)
  // A triage that ended without a report, or never started, triaged nothing: never "ready to merge".
  const stopped = { ...triage(body, 2, 'failed'), report: null, createdAt: '2026-11-10T08:00:00Z' }
  const flagged = { ...stopped, report: { outcome: 'failed', subject: 'Could not verify an item', body, filesModified: [] } }
  assert.deepEqual(triageVerdict(card(), [stopped], 'Lead'), { running: false, stopped: true, blocks: [], note: null, changed: null, sentBefore: null })
  assert.deepEqual(triageVerdict(card(), [flagged], 'Lead'), { running: false, stopped: true, reportedFailure: 'Lead reported the triage as failed: Could not verify an item', blocks: [], note: null, changed: null, sentBefore: null })
  const historyOf = (entry: BoardItem) => historySteps({ ...card(), triageTasks: [entry] }, [agent('lea', 'Lead')])
  assert.equal(historyOf(stopped).find((step) => step.title === 'Triage stopped · round 2')?.detail, 'The lead stopped without a report: nothing was triaged, and the card waits for you.')
  const failure = historyOf(flagged).find((step) => step.title === 'Triage reported as failed · round 2')
  assert.equal(failure?.detail, 'Lead reported the triage as failed: Could not verify an item\n\nNothing was triaged, and the card waits for you.')
  assert.deepEqual(triageVerdict(card(), [{ ...triage(body, 2, 'blocked'), workerEnded: true }], 'Lead')?.stopped, true)
  assert.deepEqual(triageVerdict(card(), [{ ...triage(body), status: null }], 'Lead')?.stopped, true, 'a spec never started')
  assert.deepEqual(triageVerdict(card(), [triage(body, 2, 'dispatched')], 'Lead'), { running: true, stopped: false, blocks: [], note: null, changed: null, sentBefore: null })
  // The same reading the cleanup's wait uses: a triage that neither reported nor stopped.
  for (const [status, ended, running] of [['dispatched', false, true], ['pending', false, true], ['blocked', false, true], ['blocked', true, false], ['failed', false, false], ['completed', false, false], [null, false, false]] as const) {
    assert.equal(triageRunning({ status, workerEnded: ended }), running, `${status} ${ended}`)
  }
  const changed = { ...triage('- [ready-for-agent] x — task: y'), rounds: [{ round: 1, taskId: 't', title: null, status: 'completed', createdAt: null, completedAt: null, report: null, worktreeChanged: '`git status` changed' }] }
  assert.equal(triageVerdict(card(), [changed], 'Lead')?.changed, '`git status` changed')
})

test('the saved triage report can be reduced to bracketed lines without changing its items or raw lines', () => {
  const lines = [
    '- [blocks] Retry on timeout — the upload hangs',
    '- [x] Verified the current behavior',
    '  2. [unrecognized] Confirm the timeout',
    '- [needs-info] Quota — What is the quota?'
  ]
  const full = [
    '# Triage',
    'The upload still needs work.',
    lines[0],
    '- [ ] Recheck the timeout',
    lines[1],
    '> - [blocks] This finding is quoted from an earlier report',
    lines[2],
    '',
    lines[3],
    'End of report.'
  ].join('\r\n')
  const cut = triageReportLines(full)
  assert.deepEqual(cut.split('\n'), lines)
  assert.ok(cut.split('\n').every((line) => bracketedLine(line) !== null))
  const whole = triageReportItems({ report: null, savedReportText: full })
  assert.equal(whole.items.length, 2)
  assert.deepEqual(whole.raw, [lines[1], lines[2].trim()])
  assert.deepEqual(triageReportItems({ report: null, savedReportText: cut }), whole)
})

test("a triage's items come from Orca's report when it lists them, else from the saved full report the board hands over", () => {
  const L = { id: 'lea', name: 'Lead' }
  const card = item({ key: 'spec:a-x', column: 'Under Review', state: 'reviewed', persona: 'a', specFile: 'tasks/a-x.md', taskId: 'task_2', olderTaskIds: ['task_1'], status: 'completed' })
  const saved = '- [blocks] The parser drops CRLF — bug: AC 2 fails on Windows\n- [ready-for-agent] Retry on timeout — task: Retry the upload\n- [needs-info] Quota — What is the quota?'
  const triage = (body: string, savedReportText?: string) =>
    item({
      key: 'spec:lea-triage-x-r2',
      persona: 'lea',
      triages: 'tasks/a-x.md',
      triageRound: 2,
      status: 'completed',
      createdAt: '2026-11-10T09:00:00Z',
      completedAt: '2026-11-10T09:30:00Z',
      report: { outcome: 'succeeded', subject: 'Triaged', body, filesModified: [] },
      ...(savedReportText ? { savedReportText } : {})
    })
  const pointing = triage('See the full report.', saved)
  assert.equal(triageSummary(triageReportItems(pointing).items), '3 items: 1 blocker, 1 task, 1 question')
  assert.deepEqual(triageVerdict(card, [pointing], 'Lead')?.blocks.map((entry) => entry.text), ['The parser drops CRLF'])
  assert.deepEqual(triageSendBack(card, pointing, L)?.note, "Lead's triage of round 2: these items block the merge.\n\n1. The parser drops CRLF — bug: AC 2 fails on Windows")
  const steps = historySteps({ ...card, triageTasks: [pointing] }, [agent('lea', 'Lead')])
  assert.equal(steps.find((step) => step.title.startsWith('Lead triaged'))?.title, 'Lead triaged · 3 items: 1 blocker, 1 task, 1 question')
  assert.equal(steps.find((step) => step.title.startsWith('Lead triaged'))?.aside, 'blocks the merge')
  assert.ok(!steps.some((step) => /The triage gave no items in the board's format/.test(step.detail)))
  assert.deepEqual(triageTaskRows(pointing, [item({ key: 'spec:a-retry', title: 'Retry the upload', specFile: 'tasks/a-retry.md' })]).rows.map((row) => row.title), ['Retry the upload'])
  // Orca's report wins whatever the saved report holds; neither text keeps the old reading.
  const listed = triage('- [wontfix] Rename the API — out of scope', saved)
  assert.equal(triageSummary(triageReportItems(listed).items), '1 item: 1 wontfix')
  assert.deepEqual(triageVerdict(card, [listed], 'Lead')?.blocks, [])
  assert.equal(triageSummary(triageReportItems(triage('No items here.')).items), "no items in the board's format")
  // A saved report that lists no items either leaves the body's reading, raw lines included: a triage with no items
  // in either text reads as one that gave none.
  const neither = triage('- [note] Read the release notes', '- [x] The parser drops CRLF\n- [note] Read the release notes')
  assert.deepEqual(triageReportItems(neither), parseTriage('- [note] Read the release notes'))
  assert.equal(triageSummary(triageReportItems(neither).items), "no items in the board's format")
})

test('a triage is linked to its card like a consult, and its follow-ups wait for Start', () => {
  const card = item({ key: 'spec:a-x', column: 'Under Review', title: 'Ship it', specFile: 'tasks/a-x.md', persona: 'a' })
  const triage = item({ key: 'spec:lea-triage-x-r1', column: 'Done', persona: 'lea', specFile: 'tasks/lea-triage-x-r1.md', triages: 'tasks/a-x.md', triageRound: 1 })
  const followUp = item({ key: 'spec:a-retry', column: 'Backlog', state: 'not-started', title: 'Retry it', specFile: 'tasks/a-retry.md', followUpOf: 'Ship it', followUpFrom: 'Lead (lea), through inbox/', startManual: true })
  assert.equal(linkOf(triage), 'tasks/a-x.md')
  assert.equal(isTaskCard(triage), false)
  assert.equal(isTaskCard(card), true)
  assert.equal(ownerOf(triage, [card, triage])?.key, 'spec:a-x')
  assert.deepEqual(taskItems([card, triage, followUp]).map((entry) => entry.key), ['spec:a-x', 'spec:a-retry'], 'a triage shows inside its card, not as a card')
  assert.deepEqual(followUpCards(card, [card, triage, followUp]).map((entry) => entry.key), ['spec:a-retry'])
  assert.equal(followUpLabel(followUp), 'Follow-up from Lead\'s triage of "Ship it"')
  assert.equal(waitsForStart(followUp), true)
  assert.equal(waitsForStart({ ...followUp, taskId: 'task_9' }), false)
  assert.equal(currentTriage(card, [triage])?.key, 'spec:lea-triage-x-r1')
})

test('History shows a Handoff for follow-ups and the triage with each outcome', () => {
  const triage = item({
    key: 'spec:lea-triage-x-r1',
    persona: 'lea',
    triages: 'tasks/a-x.md',
    triageRound: 1,
    status: 'completed',
    createdAt: '2026-11-10T10:00:00Z',
    completedAt: '2026-11-10T10:05:00Z',
    report: { outcome: 'succeeded', subject: 'Triaged', body: '- [ready-for-agent] Retry — task: Retry it\n- [wontfix] Rename — no\n- [needs-info] Limit? — which one', filesModified: [] }
  })
  const card = item({
    key: 'spec:a-x',
    specFile: 'tasks/a-x.md',
    persona: 'a',
    taskId: 'task_1',
    createdAt: '2026-11-10T09:00:00Z',
    completedAt: '2026-11-10T09:30:00Z',
    status: 'completed',
    report: { outcome: 'succeeded', subject: 'feat: x', body: '## Follow-ups\n- Retry\n- Rename', filesModified: [] },
    triageTasks: [triage]
  })
  const steps = historySteps(card, [agent('a', 'Agent A'), agent('lea', 'Lead')])
  const handoff = steps.find((step) => step.title.startsWith('Handoff'))
  assert.equal(handoff?.aside, '2 follow-ups')
  assert.equal(handoff?.detail, '- Retry\n- Rename')
  const triaged = steps.find((step) => step.title.startsWith('Lead triaged'))
  assert.equal(triaged?.title, 'Lead triaged · 3 items: 1 task, 1 wontfix, 1 question')
  assert.equal(triaged?.aside, 'ready to merge')
  assert.equal(triaged?.triage, 'spec:lea-triage-x-r1')
  assert.match(triaged?.detail ?? '', /\*\*Task:\*\* Retry — task: Retry it/)
})

test("a report whose body has no Follow-ups is read from its saved full report: the triage starts, and History shows the Handoff", () => {
  const agents = [agent('a', 'Agent A'), agent('b', 'Agent B'), agent('lea', 'Lead')]
  const board = { lead: 'lea', leadTriage: true, reviewRounds: 1 }
  const review = item({ key: 'spec:b-review-x', column: 'Done', status: 'completed', report: { outcome: 'succeeded', subject: 'Approve', body: 'Fine.', filesModified: [] } })
  const three = 'I shipped it. I found the upload slow. What is left: a retry.'
  const card = item({
    key: 'spec:a-x',
    column: 'Under Review',
    state: 'reviewed',
    persona: 'a',
    specFile: 'tasks/a-x.md',
    taskId: 'task_1',
    status: 'completed',
    createdAt: '2026-11-10T09:00:00Z',
    completedAt: '2026-11-10T09:30:00Z',
    report: { outcome: 'succeeded', subject: 'feat: x', body: three, filesModified: [] },
    reviewer: { key: 'spec:b-review-x', persona: 'b', round: 1, status: 'completed' }
  })
  const B = { id: 'b', name: 'Agent B' }
  assert.equal(triagePlan(card, review, board, agents, B), null, 'the body alone leaves nothing over')
  const full = '# Report\n\n## Follow-ups\n- Retry the upload\n- Cache the list\n'
  assert.deepEqual(triagePlan(card, review, board, agents, B, { fullReport: full })?.items.map((entry) => entry.text), ['Retry the upload', 'Cache the list'])
  assert.equal(triagePlan({ ...card, report: { outcome: 'succeeded', subject: 'feat: x', body: 'Follow-ups:\n- From the body', filesModified: [] } }, review, board, agents, B, { fullReport: full })?.items[0].text, 'From the body', 'the body wins when it has them')
  // board.item puts the full report's Follow-ups on the round (followUps); History shows them as the Handoff.
  const steps = historySteps({ ...card, rounds: [{ round: 1, taskId: 'task_1', title: null, status: 'completed', createdAt: card.createdAt, completedAt: card.completedAt, report: card.report, followUps: ['Retry the upload'] }] }, agents)
  assert.equal(steps.find((step) => step.title.startsWith('Handoff'))?.detail, '- Retry the upload')
})

test('a triage in round 2 collects the follow-ups of every round, each once, with who wrote it, in which round and as what', () => {
  const agents = [agent('a', 'Agent A'), agent('b', 'Agent B'), agent('lea', 'Lead')]
  const board = { lead: 'lea', leadTriage: true, reviewRounds: 1 }
  const B = { id: 'b', name: 'Agent B' }
  const review = item({ key: 'spec:b-review-x-r2', column: 'Done', status: 'completed', report: { outcome: 'succeeded', subject: 'Approve', body: 'Fine.\n\n- [standards] low · a.ts:1 · a long name\n\nFollow-ups: None new.', filesModified: [] } })
  const card = item({
    key: 'spec:a-x',
    column: 'Under Review',
    state: 'reviewed',
    persona: 'a',
    specFile: 'tasks/a-x.md',
    taskId: 'task_2',
    olderTaskIds: ['task_1'],
    status: 'completed',
    report: { outcome: 'succeeded', subject: 'feat: x', body: '## Follow-ups\n- Cache the agent list\n- Log the upload size', filesModified: [] },
    reviewer: { key: 'spec:b-review-x-r2', persona: 'b', round: 2, status: 'completed' }
  })
  const earlier = [
    { round: 1, worker: 'Agent A', report: '## Follow-ups\n- Retry the upload on a timeout', review: { who: 'Agent B', body: 'Request changes\n\n- [spec] high · a.ts:9 · it drops a file\n\n## Follow-ups\n- Cache the agent list' } }
  ]
  const plan = triagePlan(card, review, board, agents, B, { worker: 'Agent A', earlier })
  const shown = plan?.items.map((entry) => `${entry.text} ← ${entry.sources.map((source) => `${source.who}, round ${source.round}, ${source.kind}`).join('; ')}`)
  assert.deepEqual(shown, [
    'Retry the upload on a timeout ← Agent A, round 1, follow-up',
    'Cache the agent list ← Agent B, round 1, follow-up; Agent A, round 2, follow-up',
    'Log the upload size ← Agent A, round 2, follow-up',
    '[standards] low · a.ts:1 · a long name ← Agent B, round 2, finding'
  ], "each follow-up once, the repeat with both writers; the round-1 review's finding went back to the worker and is no item")
  // Word for word in any case; alike in other words stays two items, for the lead to group.
  const cased = triagePlan(card, review, board, agents, B, { earlier: [{ ...earlier[0], report: '## Follow-ups\n- CACHE THE AGENT LIST\n- Cache the list of agents' }] })
  assert.deepEqual(cased?.items.map((entry) => [entry.text, entry.sources.length]), [
    ['CACHE THE AGENT LIST', 3],
    ['Cache the list of agents', 1],
    ['Log the upload size', 1],
    ['[standards] low · a.ts:1 · a long name', 1]
  ])
  // A later round's report may hold no follow-up: an earlier round's still reach the lead.
  const silent = { outcome: 'succeeded', subject: 'feat: x', body: 'Follow-ups: None.', filesModified: [] }
  const quiet = triagePlan({ ...card, report: silent }, { ...review, report: { ...silent, subject: 'Approve', body: 'Fine.' } }, board, agents, B, { earlier })
  assert.deepEqual(quiet?.items.map((entry) => entry.text), ['Retry the upload on a timeout', 'Cache the agent list'])
})

test('a card triaged in round 1 gets the same items as before, now with their sources', () => {
  const agents = [agent('a', 'Agent A'), agent('b', 'Agent B'), agent('lea', 'Lead')]
  const board = { lead: 'lea', leadTriage: true, reviewRounds: 1 }
  const reviewBody = 'Approve\n\n- [standards] low · src/x.ts:3 · a long name\n\nFollow-ups:\n- Split the module\n- Retry on timeout'
  const review = item({ key: 'spec:b-review-x', column: 'Done', status: 'completed', report: { outcome: 'succeeded', subject: 'Approve: clean', body: reviewBody, filesModified: [] } })
  const card = item({
    key: 'spec:a-x',
    column: 'Under Review',
    state: 'reviewed',
    persona: 'a',
    specFile: 'tasks/a-x.md',
    taskId: 'task_1',
    status: 'completed',
    report: { outcome: 'succeeded', subject: 'feat: x', body: '## Follow-ups\n- Retry on timeout', filesModified: [] },
    reviewer: { key: 'spec:b-review-x', persona: 'b', round: 1, status: 'completed' }
  })
  const plan = triagePlan(card, review, board, agents, { id: 'b', name: 'Agent B' })
  assert.deepEqual(plan?.items.map((entry) => entry.text), ['Retry on timeout', '[standards] low · src/x.ts:3 · a long name', 'Split the module'], 'the items and their order as before')
  assert.deepEqual(plan?.items.map((entry) => entry.sources), [
    [{ who: 'Agent A', round: 1, kind: 'follow-up' }, { who: 'Agent B', round: 1, kind: 'follow-up' }],
    [{ who: 'Agent B', round: 1, kind: 'finding' }],
    [{ who: 'Agent B', round: 1, kind: 'follow-up' }]
  ], "the worker's name from the card's agent, the reviewer's from the review; the review's copy adds its writer")
})

test("a triage report's lines name their items: the marker gives the numbers, out of the text; a line without one reads as before", () => {
  const body = [
    '- [ready-for-agent] Retry the upload (items 1, 3) — enhancement; not in src/ — task: Retry the import on a timeout',
    '- [needs-info] Which limit applies? (item 2) — the spec does not say',
    '- [wontfix] Rename the flag — not worth it — rejected before: out-of-scope/flag-names.md',
    '- [wontfix] Old flags (items 4–5): already done: src/flags.ts'
  ].join('\n')
  const { items } = parseTriage(body)
  assert.deepEqual(items.map((entry) => entry.items), [[1, 3], [2], [], [4, 5]])
  assert.deepEqual(items.map((entry) => entry.text), ['Retry the upload', 'Which limit applies?', 'Rename the flag', 'Old flags'])
  assert.equal(items[0].task, 'Retry the import on a timeout', 'the task title as before, for the follow-up cards and their Why line')
  assert.equal(items[0].detail, 'enhancement; not in src/ — task: Retry the import on a timeout')
  assert.equal(items[3].detail, 'already done: src/flags.ts')
  // A line without a marker parses exactly as before groups.
  assert.deepEqual(items[2], { outcome: 'wontfix', text: 'Rename the flag', detail: 'not worth it — rejected before: out-of-scope/flag-names.md', task: null, rejectedBefore: 'out-of-scope/flag-names.md', items: [], recommends: null })
  // Only a marker before the detail names items; one the detail quotes is the detail's.
  assert.deepEqual(parseTriage('- [wontfix] Rename it — the same as (item 2)').items[0].items, [])
  // One per line, that is one per group: two lines that cover four items.
  assert.equal(triageSummary(parseTriage('- [ready-for-agent] Retry (items 1, 3) — task: Retry it\n- [needs-info] Which limit? (items 2, 4) — which one').items), '2 items: 1 task, 1 question')
})

test('History shows under each group who raised its items, and names the items no line gave an outcome', () => {
  const brief = [
    '## Items',
    'What every round of the task leaves over, each once.',
    '',
    '1. (Agent A, round 1, follow-up) Retry the upload',
    '2. (Agent B, round 1, follow-up) Which limit applies?',
    '3. (Agent B, round 1, follow-up; Agent A, round 2, follow-up) Retry on a timeout',
    '4. (Agent A, round 2, follow-up) Rename the flag',
    '',
    '## Context'
  ].join('\n')
  const triage = (body: string, patch: Partial<BoardItem> = {}) =>
    item({
      key: 'spec:lea-triage-x-r2',
      persona: 'lea',
      triages: 'tasks/a-x.md',
      triageRound: 2,
      status: 'completed',
      createdAt: '2026-11-10T10:00:00Z',
      completedAt: '2026-11-10T10:05:00Z',
      brief,
      report: { outcome: 'succeeded', subject: 'Triaged', body, filesModified: [] },
      ...patch
    })
  const agents = [agent('a', 'Agent A'), agent('b', 'Agent B'), agent('lea', 'Lead')]
  const stepOf = (entry: BoardItem) => historySteps(item({ key: 'spec:a-x', specFile: 'tasks/a-x.md', persona: 'a', triageTasks: [entry] }), agents).find((step) => step.title.startsWith('Lead triaged'))
  const grouped = '- [ready-for-agent] Retry the upload (items 1, 3) — task: Retry it\n- [needs-info] Which limit applies? (item 2) — which one'
  const step = stepOf(triage(grouped))
  assert.equal(step?.title, 'Lead triaged · 2 items: 1 task, 1 question')
  assert.equal(
    step?.detail,
    '- **Task:** Retry the upload — task: Retry it · raised by Agent A and Agent B · items 1, 3\n- **Needs info:** Which limit applies? — which one · raised by Agent B · item 2\n\nItem 4 got no outcome.'
  )
  // The list from the card's history when the spec no longer holds it; the numbers only when nothing holds it.
  assert.match(stepOf(triage(grouped, { brief: '', triageItems: [{ n: 1, names: ['Agent A'] }, { n: 2, names: ['Agent B'] }, { n: 3, names: ['Agent B'] }] }))?.detail ?? '', /raised by Agent A and Agent B · items 1, 3/)
  const unread = stepOf(triage(grouped, { brief: '' }))?.detail ?? ''
  assert.match(unread, /task: Retry it · items 1, 3\n/)
  // One History bullet per group: the Markdown it renders with reads no sub-bullet.
  assert.equal(parseMarkdown(step?.detail ?? '').flatMap((block) => (block.kind === 'list' ? block.items : [])).length, 2)
  assert.ok(!/raised by|got no outcome/.test(unread), 'no names and no count without the list')
  // A report from before groups: one line per item, no raised-by line, nothing said about items with no outcome.
  const old = stepOf(triage('- [ready-for-agent] Retry the upload — task: Retry it\n- [needs-info] Which limit applies? — which one'))?.detail ?? ''
  assert.equal(old, '- **Task:** Retry the upload — task: Retry it\n- **Needs info:** Which limit applies? — which one')
  assert.equal(triageItemList(brief)?.map((entry) => entry.names.join('+')).join(', '), 'Agent A, Agent B, Agent B+Agent A, Agent A')
  assert.deepEqual(triageItemList("## Items\n1. (from Agent A's report, follow-up) Retry"), [{ n: 1, names: [] }], 'a list from before names its items only')
  assert.equal(triageUnplaced(parseTriage(grouped).items, null), null)
})

test('History says first when a triage changed the task worktree', () => {
  const triage = item({
    key: 'spec:lea-triage-x-r1',
    persona: 'lea',
    triages: 'tasks/a-x.md',
    triageRound: 1,
    status: 'completed',
    createdAt: '2026-11-10T10:00:00Z',
    completedAt: '2026-11-10T10:05:00Z',
    report: { outcome: 'succeeded', subject: 'Triaged', body: '- [ready-for-agent] Retry — task: Retry it', filesModified: [] },
    rounds: [{ round: 1, taskId: 'task_3', title: null, status: 'completed', createdAt: '2026-11-10T10:00:00Z', completedAt: '2026-11-10T10:05:00Z', report: null, worktreeChanged: 'HEAD moved from aaaaaaa to bbbbbbb' }]
  })
  const card = item({ key: 'spec:a-x', specFile: 'tasks/a-x.md', persona: 'a', triageTasks: [triage] })
  const step = historySteps(card, [agent('lea', 'Lead')]).find((entry) => entry.title.startsWith('Lead triaged'))
  assert.equal(step?.aside, 'changed the worktree')
  assert.equal(step?.tone, 'danger')
  assert.match(step?.detail ?? '', /^\*\*The triage changed the task's worktree\*\* \(HEAD moved from aaaaaaa to bbbbbbb\)/)
})

test('the verdict reads from the start of a review subject, in any case, the longest match first', () => {
  assert.equal(reviewVerdict('request changes: two findings'), 'request-changes')
  assert.equal(reviewVerdict('APPROVE WITH CHANGES — a nit'), 'approve-with-changes', 'not read as a plain approve')
  assert.equal(reviewVerdict('approve with changes'), 'approve-with-changes')
  assert.equal(reviewVerdict('aPpRoVe: clean'), 'approve')
  assert.equal(reviewVerdict('Looks fine to me, approve'), null, 'the verdict must come first')
  assert.equal(reviewVerdict(''), null)
})

test('Next step says who the card waits for and the action that moves it on, in every case', () => {
  const team = [agent('worker', 'Worker'), agent('reviewer', 'Reviewer'), agent('other', 'Other')]
  const auto = { picker: 'jev' as const, reviews: 'auto' as const, reviewRounds: 1 }
  const fit = (score: number) => ({ level: score >= 1.5 ? ('Good fit' as const) : ('Poor fit' as const), score, confidence: 0.8 })
  const jev = (reviewer: { probability: number; anyFits: number } | null, fits: Record<string, number> = {}, suggested = { agent: 'worker', probability: 0.9, anyFits: 0.9 }) => ({
    model: 'm',
    assessedAt: 0,
    suggested: { ...suggested, probabilities: {} },
    fits: Object.fromEntries(Object.entries(fits).map(([id, score]) => [id, fit(score)])),
    fit: null,
    reviewer: reviewer ? { agent: 'reviewer', ...reviewer } : null,
    priority: { suggested: 'P2' as const, score: 0.5, confidence: 0.5 }
  })
  const card = (patch: Partial<BoardItem>) => item({ key: 'spec:task', specFile: 'tasks/task.md', persona: 'worker', title: 'Task', ...patch })
  const step = (patch: Partial<BoardItem>, more: Partial<Parameters<typeof nextStep>[0]> = {}) => {
    const found = nextStep({ item: card(patch), board: auto, agents: team, decision: undefined, ...more })
    if (!found) throw new Error('no step')
    return found
  }
  const kinds = (found: { actions: Array<{ kind: string }> }) => found.actions.map((action) => action.kind)
  const backlog = { column: 'Backlog' as const, state: 'not-started' as const }

  const waits = step({ column: 'Backlog', state: 'waiting', waitingFor: ['First', 'Second'] })
  assert.equal(waits.case, 'waits-for-tasks')
  assert.equal(waits.text, 'Waits for First and Second to be Done, then starts by itself once a worker slot is free.')
  assert.deepEqual(waits.waitsFor, ['First', 'Second'])
  assert.deepEqual(kinds(waits), [])

  const start = step(backlog)
  assert.equal(start.text, 'Not started: start it when you want Worker on it.')
  assert.deepEqual(kinds(start), ['start', 'done'])
  assert.equal(start.waiter, 'you')

  const clear = step({ ...backlog, persona: '-' }, { decision: jev(null) })
  assert.equal(clear.case, 'start', "Jev's clear pick: Start alone gives it to them")
  assert.equal(clear.text, "Not started: start it when you want. The board gives it to Worker (Jev's pick, 90%).")

  const pick = step({ ...backlog, persona: '-' }, { decision: jev(null, { other: 1 }, { agent: 'other', probability: 0.4, anyFits: 0.9 }) })
  assert.equal(pick.case, 'pick-assignee')
  assert.equal(pick.text, "Waits for you to pick who does it: Jev's pick is at 40%, under the 60% bar, and no agent is a Good or Strong fit. Suggested: Other (Jev's pick, 40%).", 'the suggestion is named once')
  assert.deepEqual(pick.suggested, { agent: 'other', from: "Jev's pick, 40%" })
  assert.deepEqual(kinds(pick), ['start', 'done'])
  const mine = step({ ...backlog, persona: '-', proposedAssignee: 'other' }, { board: { ...auto, picker: 'me' } })
  assert.equal(mine.case, 'pick-assignee')
  assert.deepEqual(mine.suggested, { agent: 'other', from: "the task's Assignee line" })

  const queued = step({ column: 'Backlog', state: 'queued-ready' })
  assert.equal(queued.case, 'queued')
  assert.equal(queued.waiter, 'board')
  assert.deepEqual(kinds(queued), [])

  const working = step({ column: 'In Progress', state: 'working', status: 'dispatched', taskId: 't2', olderTaskIds: ['t1'], createdAt: '2026-11-12T10:00:00Z' })
  assert.equal(working.case, 'working')
  assert.equal(working.text, 'Worker is working on round 2')
  assert.equal(working.waiter, 'agent')
  assert.equal(working.since, Date.parse('2026-11-12T10:00:00Z'))
  assert.deepEqual(kinds(working), [])

  const failed = step({ column: 'Under Review', state: 'failed', status: 'failed', taskId: 't1' })
  assert.equal(failed.case, 'failed')
  assert.equal(failed.text, "Worker's round 1 failed without a report.")
  assert.deepEqual(kinds(failed), ['done'])

  const at = '2026-11-12T10:00:00Z'
  const stopped = step({ column: 'In Progress', state: 'working', status: 'dispatched', taskId: 't1', attention: { kind: 'stopped', agent: 'Worker', text: 'Worker stopped without a report.', at } })
  assert.equal(stopped.case, 'needs-you')
  assert.equal(stopped.text, 'Worker stopped without a report.')
  assert.deepEqual(stopped.actions, [{ kind: 'retry', stop: false }])
  const silent = step({ column: 'In Progress', state: 'working', taskId: 't1', attention: { kind: 'silent', agent: 'Worker', text: 'Worker went silent.', at } })
  assert.deepEqual(silent.actions, [{ kind: 'retry', stop: true }])
  const question = step({ column: 'In Progress', state: 'working', taskId: 't1', attention: { kind: 'escalation', agent: 'Worker', text: 'Which API?', at } })
  assert.equal(question.text, 'Worker: Which API?')
  assert.deepEqual(kinds(question), [])
  const paused = step({ column: 'In Progress', state: 'working', taskId: 't1', attention: { kind: 'paused', agent: 'Worker', text: 'Idle.', at, reason: 'idle' } })
  assert.equal(paused.case, 'working', 'a pause needs nobody yet')

  const reported = { column: 'Under Review' as const, state: 'not-reviewed' as const, status: 'completed', taskId: 't1' }
  const starts = step(reported, { decision: jev({ probability: 0.8, anyFits: 0.9 }) })
  assert.equal(starts.case, 'review-starts')
  assert.equal(starts.text, "The board starts Reviewer's review.")
  assert.equal(starts.waiter, 'board')
  assert.deepEqual(kinds(starts), [])
  const failedStart = step(reported, { decision: jev({ probability: 0.8, anyFits: 0.9 }), reviewFailed: true })
  assert.equal(failedStart.case, 'pick-reviewer', 'a start that failed waits for you')
  assert.equal(failedStart.why, 'the board could not start the review')

  const startsLow = step(reported, { decision: jev({ probability: 0.49, anyFits: 0.9 }, { other: 3 }) })
  assert.equal(startsLow.case, 'review-starts', "Jev's reviewer starts at any probability when Jev is clear some agent can review")
  assert.equal(startsLow.text, "The board starts Reviewer's review.")
  assert.deepEqual(startsLow.suggested, { agent: 'reviewer', from: "Jev's pick, 49%" }, 'the Next step names the reviewer the board starts, not the best fit')

  const unsure = step(reported, { decision: jev({ probability: 0.4, anyFits: 0.5 }) })
  assert.equal(unsure.case, 'pick-reviewer')
  assert.equal(unsure.why, "Jev is unsure whether any agent fits (50%), and no other agent is a Good or Strong fit")
  assert.deepEqual(unsure.suggested, { agent: 'reviewer', from: "Jev's pick, 40%" })
  assert.deepEqual(kinds(unsure), ['review'])
  assert.equal(step(reported, { board: { ...auto, reviews: 'ask' }, decision: jev({ probability: 0.9, anyFits: 0.9 }) }).why, 'the settings ask you (Decisions → Start reviews)')
  assert.equal(step(reported, { board: { ...auto, picker: 'me' } }).why, 'you are the picker (Settings → Decisions)')
  assert.equal(step(reported, { board: { ...auto, picker: 'lead' } }).why, 'the lead named no reviewer')
  assert.equal(step(reported, { decision: jev({ probability: 0.9, anyFits: 0.2 }) }).why, 'No agent fits (Jev: 20% that one does)')
  const noKey = step(reported)
  assert.equal(noKey.case, 'pick-reviewer', 'without a TypeSafe key Jev never answers: the card waits for you')
  assert.equal(noKey.why, 'Jev has no TypeSafe API key (Settings), so it cannot pick')
  assert.equal(noKey.waiter, 'you')
  const assessing = step(reported, { jevConfigured: true })
  assert.equal(assessing.case, 'jev-assessing', 'Jev picks and has no decision yet: the board asks Jev first')
  assert.equal(assessing.waiter, 'board')
  assert.deepEqual(kinds(assessing), ['review'], 'Review stays at hand')

  // After a round the board sent back by itself, the next review goes to that round's reviewer, whatever the setting.
  const sentBack = { ...reported, taskId: 't2', olderTaskIds: ['t1'], review: { verdict: null, lines: ["Changes requested — 2026-11-12 10:00 UTC (Reviewer via Orchestra Board). Reviewer's review of round 1: fix it"] } }
  const roundOne = item({ key: 'spec:review-r1', reviews: 'tasks/task.md', reviewRound: 1, persona: 'reviewer', taskId: 'r1' })
  const again = step(sentBack, { board: { ...auto, reviews: 'ask', reviewRounds: 2 }, items: [roundOne] })
  assert.equal(again.case, 'review-starts')
  assert.equal(again.text, "The board starts Reviewer's review.")
  assert.deepEqual(again.suggested, { agent: 'reviewer', from: 'reviewed the round it sent back' })
  assert.equal(step(sentBack, { board: { ...auto, reviews: 'ask', reviewRounds: 2 }, items: [] }).case, 'pick-reviewer', "without that round's review card the rules decide")
  // The rework of the last review round: the board starts no review, and the card waits for you.
  const held = step(sentBack, { board: { ...auto, reviews: 'auto', reviewRounds: 1 }, items: [roundOne] })
  assert.equal(held.case, 'rounds-used')
  assert.equal(held.waiter, 'you')
  assert.equal(held.text, "Reworked after Reviewer's review of round 1; not reviewed again (Review rounds: 1). Review it once more, merge it, or send it back to Worker.")
  assert.deepEqual(kinds(held), ['review', 'merge', 'send-back'])
  assert.equal(held.suggested, undefined, 'the board says it starts no review')

  const named = step({ ...reported, proposedReviewer: 'reviewer' }, { board: { ...auto, reviews: 'ask' } })
  assert.deepEqual(named.suggested, { agent: 'reviewer', from: "the task's Reviewer line" })

  const reviewer = (status: string | null) => ({ reviewer: { key: 'spec:review', persona: 'reviewer', round: 1, status } })
  const notReported = step({ column: 'Under Review', state: 'interim', status: 'dispatched', taskId: 't1' })
  assert.equal(notReported.text, 'Worker has not reported round 1 yet.')
  assert.equal(notReported.waiter, 'agent')
  const reviewing = step({ ...reported, state: 'reviewing', ...reviewer('dispatched') })
  assert.equal(reviewing.text, 'Reviewer is reviewing round 1.')
  assert.equal(reviewing.waiter, 'agent')
  const reviewStopped = step({ ...reported, ...reviewer('failed') })
  assert.equal(reviewStopped.text, "Reviewer's review stopped.")
  assert.deepEqual(kinds(reviewStopped), ['review'])

  const review = (subject: string) => item({ key: 'spec:review', column: 'Done', state: 'review-done', persona: 'reviewer', status: 'completed', report: { outcome: 'succeeded', subject, body: '', filesModified: [] } })
  const failedReview = { ...review('Approve: partial findings'), status: 'failed', report: { outcome: 'failed', subject: 'Approve: partial findings', body: '', filesModified: [] } }
  const failedReviewStep = step({ ...reported, ...reviewer('failed') }, { review: failedReview })
  assert.equal(failedReviewStep.text, 'Reviewer reported the review as failed: Approve: partial findings')
  assert.deepEqual(kinds(failedReviewStep), ['review'])
  const done = { ...reported, state: 'reviewed' as const, ...reviewer('completed') }
  // A review that asks for changes once the review rounds are used up (the person's Send back of round 1 here) waits for you.
  const usedUp = {
    ...done,
    taskId: 't2',
    olderTaskIds: ['t1'],
    review: { verdict: null, lines: ["Changes requested — 2026-11-12 10:00 UTC (Reviewer via Orchestra Board). Reviewer's review of round 1: fix it", 'Changes requested — 2026-11-12 11:00 UTC (user via Orchestra Board). Polish it.'] },
    reviewer: { key: 'spec:review', persona: 'reviewer', round: 2, status: 'completed' }
  }
  for (const subject of ['Request changes: two findings', 'approve with changes: a nit']) {
    const changes = step(usedUp, { review: review(subject) })
    assert.equal(changes.case, 'changes', subject)
    assert.deepEqual(kinds(changes), ['send-back', 'done'], 'Send back first, then Done')
    assert.deepEqual(changes.actions[1], { kind: 'done', options: ['Merged', 'Approved', 'Closed'] })
  }
  assert.equal(step(usedUp, { review: review('Request changes: two findings') }).text, 'Reviewer: Request changes. Send it back to Worker with the review, or decide it is Done as it is.')
  const sends = step(done, { review: review('Request changes: two findings') })
  assert.equal(sends.case, 'sends-back', 'automatic review rounds: the board sends it back by itself')
  assert.equal(sends.waiter, 'board')

  const merge = step({ ...done, branch: 'orchestra/task' }, { review: review('Approve: clean') })
  assert.equal(merge.case, 'merge')
  assert.equal(merge.text, 'Reviewer approved round 1. Merge it at the end of the Report tab.')
  assert.deepEqual(kinds(merge), ['merge'])
  const checkout = step({ ...done, branch: 'current' }, { review: review('Approve: clean') })
  assert.equal(checkout.case, 'decide-done')
  assert.equal(checkout.text, 'Reviewer approved round 1. Decide whether it is Done.')
  assert.deepEqual(kinds(checkout), ['done'])

  const unclear = step(done, { review: review('Looked at the login flow') })
  assert.equal(unclear.case, 'unclear')
  assert.equal(unclear.text, 'Reviewer reported: Looked at the login flow')
  assert.deepEqual(kinds(unclear), ['open-review', 'done'])

  // A round its worker reported as failed: the person starts its review or sends it back; the board starts no review.
  const flagged = {
    column: 'Under Review' as const,
    state: 'failed' as const,
    label: 'Failed: needs a look',
    status: 'failed',
    taskId: 't1',
    branch: 'orchestra/task',
    report: { outcome: 'failed', subject: 'A check outside the change fails', body: '', filesModified: [] }
  }
  const reportedFailure = step(flagged, { items: [card(flagged)] })
  assert.equal(reportedFailure.case, 'reported-failed')
  assert.equal(reportedFailure.waiter, 'you')
  assert.equal(reportedFailure.text, 'Worker reported round 1 as failed: A check outside the change fails')
  assert.deepEqual(kinds(reportedFailure), ['review', 'send-back', 'done'])
  assert.equal(needsReviewer(card(flagged)), false, 'the board starts no review of it by itself')
  assert.equal(step({ ...flagged, ...reviewer(null) }).case, 'reported-failed', 'a review spec not started yet')
  assert.equal(step({ ...flagged, status: 'blocked', workerEnded: true }).case, 'reported-failed', 'a blocked worker that ended')
  assert.equal(step({ ...flagged, report: null }).text, "Worker's round 1 failed without a report.", 'with no report: as before')
  // Once its review started, the card follows that review as for a completed round.
  const failureReviewing = step({ ...flagged, state: 'reviewing', label: 'In review: Reviewer', ...reviewer('dispatched') })
  assert.equal(failureReviewing.case, 'reviewing')
  assert.equal(failureReviewing.text, 'Reviewer is reviewing round 1.')
  assert.equal(step({ ...flagged, state: 'reviewing', ...reviewer('failed') }).case, 'review-stopped')
  const failureReviewed = { ...flagged, state: 'reviewed' as const, label: 'Reviewed by Reviewer', ...reviewer('completed') }
  const failureMerge = step(failureReviewed, { review: review('Approve: the failing check is not this change') })
  assert.equal(failureMerge.case, 'merge')
  assert.equal(failureMerge.text, 'Reviewer approved round 1. Merge it at the end of the Report tab.')
  assert.equal(step(failureReviewed, { review: review('Request changes: fix the check') }).case, 'sends-back', 'automatic review rounds count it as reported')
  assert.equal(step({ ...failureReviewed, review: usedUp.review, taskId: 't2', olderTaskIds: ['t1'], reviewer: usedUp.reviewer }, { review: review('Request changes: fix the check') }).case, 'changes')
  assert.equal(cardsNeedingYou({ items: [card(flagged)], board: { ...auto, lead: null, leadTriage: false, resolver: null } as never, agents: team, decisions: {}, renamed: {}, reviewFailed: [], pendingSendBacks: [] })[0]?.why, 'its worker reported the round as failed')

  const cleanup = step({ column: 'Done', state: 'merged', review: { verdict: 'Merged', lines: [] } }, { cleanup: { sessions: 2, worktree: 'w', branch: null } })
  assert.equal(cleanup.case, 'cleanup')
  assert.equal(cleanup.text, 'Done · Merged. 2 open sessions and its worktree are left.')
  assert.deepEqual(kinds(cleanup), ['cleanup'])
  const inMerge = step({ column: 'Done', state: 'merged', review: { verdict: 'Merged', lines: [] } }, { cleanup: { sessions: 0, worktree: 'w', branch: null, inMergeSection: true } })
  assert.equal(inMerge.text, 'Done · Merged. Its worktree is left.')
  assert.deepEqual(kinds(inMerge), ['go-to-cleanup'], "the Merge section's Cleanup step holds Clean up")
  const clean = step({ column: 'Done', state: 'closed', label: 'Closed', review: { verdict: 'Closed', lines: [] } }, { cleanup: null })
  assert.equal(clean.text, 'Done · Closed. Nothing left to do.')
  assert.equal(clean.waiter, 'nobody')
  assert.deepEqual(kinds(clean), [])

  assert.equal(nextStep({ item: card({ reviews: 'tasks/other.md' }), board: auto, agents: team, decision: undefined }), null, 'a review has no step of its own')
  assert.equal(nextStep({ item: card({ specFile: null }), board: auto, agents: team, decision: undefined }), null, 'an inline task')
})

const STEER = ['Steer — 2026-11-09 09:30 UTC (user via Orchestra Board). Also log the version.', '  Keep the old flag working.']
const AGENT_STEER = ['Steer — 2026-11-09 10:30 UTC (agent-c via Orchestra Board). Approved by the lead: use the new name.']

test('a Steer line is no verdict and no round: automatic rounds, the last round and a pending hand-back read as without it', () => {
  assert.equal(automaticRounds([...STEER, ...BOARD_ROUND, ...AGENT_STEER]), 1)
  assert.equal(lastRoundAutomatic([...BOARD_ROUND, ...AGENT_STEER]), true)
  const note = "Agent B's review of round 2:\nRequest changes: two findings\n1. Approved later, maybe."
  assert.equal(sendBackPending([...BOARD_ROUND, ...STEER], note, 'Agent B via Orchestra Board'), 'board', 'a steer sent after the hand-back is no part of it')
  assert.deepEqual(reviewEntries([...STEER, ...AGENT_STEER]).map((entry) => [entry.head, entry.by, entry.note]), [
    ['Steer', 'user via Orchestra Board', 'Also log the version.\nKeep the old flag working.'],
    ['Steer', 'agent-c via Orchestra Board', 'Approved by the lead: use the new name.']
  ], 'an indented line continues the steer, even one that starts with a verdict word')
})

test("a round's steers are the Steer lines before the next Rework; their author is you or the agent who signed", () => {
  const lines = [...STEER, ...PERSON_ROUND, ...AGENT_STEER]
  assert.deepEqual(roundSteers(lines, 1).map((entry) => entry.note), ['Also log the version.\nKeep the old flag working.'])
  assert.deepEqual(roundSteers(lines, 2).map((entry) => entry.note), ['Approved by the lead: use the new name.'])
  assert.deepEqual(roundSteers(lines, 3), [])
  const agents = [{ id: 'agent-c', name: 'Agent C' }] as Agent[]
  assert.equal(steerAuthor('user via Orchestra Board', agents), 'You')
  assert.equal(steerAuthor('agent-c via Orchestra Board', agents), 'Agent C')
  assert.equal(steerAuthor('agent-x via Orchestra Board', agents), 'agent-x')
})

test('History shows a steer as "Steered · <who>: <first line>", with the rest of the update on opening', () => {
  const card = item({ key: 'spec:agent-a-ship-it', column: 'In Progress', state: 'working', specFile: 'tasks/agent-a-ship-it.md', review: { verdict: null, lines: [...STEER, ...AGENT_STEER] } as BoardItem['review'] })
  const steps = historySteps(card, [{ id: 'agent-c', name: 'Agent C' }] as Agent[]).filter((step) => step.title.startsWith('Steered'))
  assert.deepEqual(steps.map((step) => [step.title, step.by, step.detail]), [
    ['Steered · You: Also log the version.', 'You', 'Keep the old flag working.'],
    ['Steered · Agent C: Approved by the lead: use the new name.', 'Agent C', '']
  ])
})

test('a steer whose first line is long is cut in its History title, and opens whole', () => {
  const long = `Rename ${'every flag '.repeat(20).trim()}.`
  const card = item({ key: 'spec:agent-a-ship-it', column: 'In Progress', state: 'working', specFile: 'tasks/agent-a-ship-it.md', review: { verdict: null, lines: [`Steer — 2026-11-11 10:00 UTC (user via Orchestra Board). ${long}`] } as BoardItem['review'] })
  const [step] = historySteps(card).filter((entry) => entry.title.startsWith('Steered'))
  assert.ok(step.title.endsWith('…'))
  assert.ok(step.title.length <= 'Steered · You: '.length + 121, step.title)
  assert.equal(step.detail, long)
})

test('Steer applies to a task card whose worker is still on it, working, paused or Blocked with no gate; elsewhere it says why and what to do instead', () => {
  const running = item({ key: 'spec:agent-a-ship-it', title: 'Ship it', column: 'In Progress', state: 'working', label: 'Working', specFile: 'tasks/agent-a-ship-it.md', taskId: 'task_1' })
  assert.equal(steerRefusal(running), null)
  const paused = { kind: 'paused' as const, agent: 'Agent A', text: 'Agent A ended its turn without reporting.', at: '2026-11-09T09:00:00Z', reason: 'idle' as const }
  assert.equal(steerRefusal({ ...running, state: 'blocked', label: 'Blocked', attention: paused }), null, 'a paused worker wakes with the update')
  assert.equal(steerRefusal({ ...running, attention: { ...paused, kind: 'escalation' } }), null, 'a worker that escalated waits in its session')
  const blocked = { ...running, state: 'blocked-no-gate' as const, label: 'Blocked' }
  assert.equal(steerRefusal(blocked), null, "a Blocked card with no gate has its dispatch still on the task, so it is steered")
  assert.equal(steerRefusal({ ...blocked, attention: { ...paused, kind: 'escalation', text: 'Agent A asks which flag to keep.' } }), null, 'a worker that escalated reads Blocked with no gate, and the update is how it is answered')
  assert.equal(
    steerRefusal({ ...blocked, label: 'Worker stopped: Agent A left no report', attention: { ...paused, kind: 'stopped' } }),
    '"Ship it"\'s worker is not running (Worker stopped: Agent A left no report): retry it first, then steer it.'
  )
  assert.equal(
    steerRefusal({ ...blocked, label: 'Worker not answering: Agent A', attention: { ...paused, kind: 'silent' } }),
    '"Ship it"\'s worker is not running (Worker not answering: Agent A): retry it first, then steer it.'
  )
  assert.equal(steerRefusal({ ...running, column: 'Backlog', state: 'not-started', label: 'Not started', taskId: null }), '"Ship it" has not started: edit its spec instead.')
  assert.equal(steerRefusal({ ...running, column: 'Backlog', state: 'queued-ready', label: 'Queued: ready to start' }), '"Ship it" waits in Orca\'s queue and its worker has not started: steer it once it works.')
  assert.equal(steerRefusal({ ...running, column: 'Under Review', state: 'not-reviewed' }), '"Ship it" is under review: its worker has reported. Send it back with a note instead.')
  assert.equal(steerRefusal({ ...running, column: 'Done', state: 'merged' }), '"Ship it" is done: there is nothing to steer.')
  assert.equal(steerRefusal({ ...running, label: 'Worker stopped', attention: { ...paused, kind: 'stopped' } }), '"Ship it"\'s worker is not running (Worker stopped): retry it first, then steer it.')
  assert.equal(
    steerRefusal({ ...running, state: 'blocked', label: 'Blocked by decision gate' }),
    '"Ship it"\'s worker waits on a decision gate (Blocked by decision gate): resolve the gate first, then steer it, or put the update in the gate\'s answer.'
  )
  assert.equal(steerRefusal({ ...running, state: 'cancelled', label: 'Cancelled' }), '"Ship it"\'s worker is not running (Cancelled), so there is nothing to steer.')
  assert.match(steerRefusal({ ...running, reviews: 'tasks/agent-a-x.md' }) ?? '', /only a task's own worker is steered, never a review, a consult or a triage/)
})

test("Start next's button starts up to the free slots and queues the rest; the top cards with a worker are ticked, one per free slot", () => {
  assert.deepEqual(startNextPlan(2, 2), { start: 2, queue: 0, label: 'Start 2' })
  assert.deepEqual(startNextPlan(5, 3), { start: 3, queue: 2, label: 'Start 3, queue 2' })
  assert.deepEqual(startNextPlan(2, 0), { start: 0, queue: 2, label: 'Queue 2' })
  assert.deepEqual(startNextPlan(0, 2), { start: 0, queue: 0, label: 'Start' })
  assert.equal(slotLine({ busy: 1, max: 3, free: 2 }), '1 of 3 workers busy: 2 free')
  const cards = [{ key: 'a', agent: null }, { key: 'b', agent: 'agent-a' }, { key: 'c', agent: 'agent-b' }, { key: 'd', agent: 'agent-a' }]
  assert.deepEqual(firstTicks(cards, 2), ['b', 'c'], 'a card with no worker is not ticked')
  assert.deepEqual(firstTicks(cards, 0), [])
  assert.equal(readyPriority({ ownPriority: 'P3', as: { priority: 'P1', title: 'Ship the release' } }), 'P3 · as P1 for Ship the release')
  assert.equal(readyPriority({ ownPriority: '-', as: null }), 'No priority')
})

test("a card the person queued says so and offers Take out of the queue; one that waits for a clean checkout says that, with no place", () => {
  const board = { picker: 'me' as const, reviews: 'auto' as const, reviewRounds: 1 }
  const agents = [{ id: 'agent-b', name: 'Agent B', role: 'Reviewer', agent: 'claude', active: true }] as Agent[]
  const manual = item({ key: 'spec:unassigned-docs', column: 'Backlog', state: 'not-started', persona: '-', specFile: 'tasks/unassigned-docs.md', startManual: true })
  const slot = { place: 2, busy: 3, max: 3, as: null, waiting: 0, ahead: false, byYou: { agent: 'agent-b' } }
  const queued = nextStep({ item: { ...manual, slot }, board, agents, decision: undefined })
  assert.equal(queued?.text, 'Queued by you: it waits for a free worker slot: 3 of 3 slots are taken, and it is 2nd in line. Agent B starts on it by itself once a slot frees up; Start runs it now.')
  assert.deepEqual(queued?.actions.map((action) => action.kind), ['start', 'unqueue', 'done'])
  const checkout = nextStep({ item: { ...manual, slot: { ...slot, place: 0, checkout: true } }, board, agents, decision: undefined })
  assert.match(checkout?.text ?? '', /^Queued by you, and waits for a clean checkout: .* Agent B then starts on it by itself after a refresh, once a worker slot is free\.$/)
  assert.deepEqual(checkout?.actions.map((action) => action.kind), ['unqueue', 'done'])
  // A card the board queued by itself offers no Take out.
  const board_ = nextStep({ item: { ...manual, persona: 'agent-b', startManual: false, slot: { ...slot, byYou: undefined } }, board, agents, decision: undefined })
  assert.deepEqual(board_?.actions.map((action) => action.kind), ['start', 'done'])
})

/** A spec card that has not started, waiting for `dependsOn`. */
const waitingCard = (key: string, title: string, dependsOn: string[] = []) =>
  item({ key: `spec:${key}`, title, specFile: `tasks/${key}.md`, column: 'Backlog', state: dependsOn.length ? 'waiting' : 'not-started', label: '', dependsOn })

test('a replacement is named by its spec file when another card has its title, and no card is named twice', () => {
  const removed = waitingCard('a-old', 'Old', ['Schema', 'Gate'])
  const replacement = waitingCard('a-new', 'New', ['old', 'schema'])
  const namesake = item({ key: 'spec:a-new-done', title: 'New', specFile: 'tasks/a-new-done.md' })
  const schema = item({ key: 'spec:schema', title: 'Schema', specFile: 'tasks/schema.md' })
  const gate = waitingCard('gate', 'Gate')
  const both = waitingCard('both', 'Both', ['tasks/a-new.md', 'tasks/a-old.md', 'Extra'])
  const plain = waitingCard('plain', 'Plain', ['tasks/a-old.md'])
  const items = [removed, replacement, namesake, schema, gate, both, plain]
  const moves = replacementMoves(removed, replacement, items)
  assert.equal(moves.ref, 'tasks/a-new.md', 'a Done card titled New would be the one the reader finds')
  assert.deepEqual(
    moves.moved.map((move) => [move.item.title, move.entries]),
    [
      ['Both', ['tasks/a-new.md', 'Extra']],
      ['Plain', ['tasks/a-new.md']]
    ],
    'a dependent that listed the replacement already names it once'
  )
  assert.deepEqual(moves.gains, ['Gate'], 'Schema is listed already, in another case')
  assert.deepEqual(moves.entries, ['schema', 'Gate'], 'the replacement drops the removed card and keeps its own words')
  assert.equal(replacementMoves(removed, replacement, items.filter((entry) => entry !== namesake)).ref, 'New', 'a unique title names it')
})

test('replacement cycles follow the moved lines and return titles from the replacement back to itself', () => {
  const removed = waitingCard('old', 'Old')
  const replacement = waitingCard('new', 'New', ['Docs'])
  const docs = waitingCard('docs', 'Docs', ['tasks/old.md'])
  const chain = (old: BoardItem, by: BoardItem, others: BoardItem[]) => {
    const items = [old, by, ...others]
    return replacementCycle(old, by, items, replacementMoves(old, by, items))
  }
  assert.deepEqual(chain(removed, replacement, [docs]), ['New', 'Docs', 'New'])
  assert.deepEqual(chain({ ...removed, dependsOn: ['Docs'] }, { ...replacement, dependsOn: ['Old'] }, [{ ...docs, dependsOn: ['New'] }]), ['New', 'Docs', 'New'])

  const check = waitingCard('check', 'Check', ['Old'])
  const throughCheck = { ...docs, dependsOn: ['Check'] }
  assert.deepEqual(chain(removed, replacement, [throughCheck, check]), ['New', 'Docs', 'Check', 'New'])
  assert.deepEqual(chain({ ...removed, dependsOn: ['Docs'] }, { ...replacement, dependsOn: [] }, [docs]), ['New', 'Docs', 'New'], 'a cycle through the removed card transfers to the replacement')
  assert.equal(chain(removed, replacement, [{ ...throughCheck, taskId: 'started' }, check]), null, 'a started intermediate breaks the cycle')
  assert.equal(chain(removed, replacement, [{ ...throughCheck, column: 'Done' }, check]), null)
  assert.equal(chain(removed, { ...replacement, taskId: 'started' }, [docs]), null)
  assert.equal(chain(removed, replacement, [throughCheck, { ...check, dependsOn: ['Docs'] }]), null, 'a reachable cycle that excludes the replacement is allowed')
})

test("Detect again's message names each change among installed and enabled agents, or says nothing changed", () => {
  const models = (count: number): CatalogModel[] => Array.from({ length: count }, (_, index) => ({ id: `m${index}`, label: `M${index}`, description: '', isDefault: index === 0, efforts: [], defaultEffort: null }))
  const cli = (id: string, patch: Partial<DetectedAgent> = {}): DetectedAgent => ({ id, label: `<${id}>`, installed: true, enabled: true, isDefault: false, takes: 'model+effort', models: models(2), ...patch })
  const before = [cli('a'), cli('b'), cli('c', { installed: false })]
  assert.equal(detectChange(before, before), 'Detected again: no change (2 agents)')
  assert.equal(detectChange([cli('a')], [cli('a')]), 'Detected again: no change (1 agent)')
  assert.equal(detectChange(before, [cli('a'), cli('b'), cli('c')]), 'Detected again: found <c>')
  assert.equal(detectChange(before, [cli('a'), cli('b', { installed: false }), cli('c', { installed: false })]), 'Detected again: <b> is no longer installed or enabled')
  assert.equal(detectChange(before, [cli('a'), cli('b', { enabled: false }), cli('c', { installed: false })]), 'Detected again: <b> is no longer installed or enabled', 'disabled in Orca')
  assert.equal(detectChange(before, [cli('a', { models: models(12) }), cli('b'), cli('c', { installed: false })]), 'Detected again: <a> has 12 models (was 2)')
  assert.equal(detectChange(before, [cli('a', { isDefault: true }), cli('b'), cli('c', { enabled: false })]), 'Detected again: no change (2 agents)', 'only presence and model counts count')
  assert.equal(
    detectChange(before, [cli('a', { models: models(1) }), cli('b', { enabled: false }), cli('c')]),
    'Detected again: found <c>; <b> is no longer installed or enabled; <a> has 1 model (was 2)'
  )
  assert.equal(detectChange([], [cli('a')]), 'Detected again: found <a>')
  assert.equal(detectChange(null, before), 'Detected again: 2 agents', 'no earlier result: nothing to compare')
  assert.equal(
    detectChange(before, [cli('a', { models: [] }), cli('b', { models: [] }), cli('c', { installed: false })], 'the catalog is locked'),
    "Detected again: no change (2 agents); Orca's model list could not be read: the catalog is locked",
    'without the model list the counts are not compared'
  )
  assert.equal(
    detectChange(before, [cli('a', { models: [] }), cli('c', { models: [] })], 'the catalog is locked'),
    "Detected again: found <c>; <b> is no longer installed or enabled; Orca's model list could not be read: the catalog is locked"
  )
})

// ── A blocking item of the lead's triage: once per card, no review round, and its fix is reviewed ──────────────────

/** The `## Review` lines of a send-back for Agent C's triage of round `n` (the board's, unless `by` says otherwise), with these blocking items. */
const leadRound = (n: number, items = ['Retry on timeout — bug: the upload hangs'], by = 'Agent C via Orchestra Board') => [
  `Changes requested — 2026-11-09 1${n}:40 UTC (${by}). Agent C's triage of round ${n}: these items block the merge.`,
  ...items.map((text, index) => `  ${index + 1}. ${text}`),
  `Rework — 2026-11-09 1${n}:40 UTC (${by}). Agent A continues with the changes above: amend the task's commit, add no commit.`
]
const LEAD = { id: 'c', name: 'Agent C' }
const LEAD_TEAM = [agent('a', 'Agent A'), agent('b', 'Agent B'), agent('c', 'Agent C')]
const BLOCKS = '- [blocks] Retry on timeout — bug: the upload hangs\n- [ready-for-agent] Cache it — task: Cache the list'
/** Agent C's finished triage of round `round` of the card, with this report body. */
const leadTriage = (round: number, body = BLOCKS) =>
  item({ key: `spec:c-triage-x-r${round}`, persona: 'c', triages: 'tasks/a-x.md', triageRound: round, status: 'completed', report: { outcome: 'succeeded', subject: 'Triaged', body, filesModified: [] } })
/** Agent B's finished review of round `round`. */
const reviewOf = (round: number, subject: string) =>
  item({ key: `spec:b-review-x-r${round}`, persona: 'b', reviews: 'tasks/a-x.md', reviewRound: round, taskId: `review_${round}`, status: 'completed', report: { outcome: 'succeeded', subject, body: 'The findings.', filesModified: [] } })
/** The card with round `round` reported and reviewed by Agent B, with these `## Review` lines. */
const reviewed = (round: number, lines: string[], patch: Partial<BoardItem> = {}) =>
  reported(round, lines, { state: 'reviewed', reviewer: { key: `spec:b-review-x-r${round}`, persona: 'b', round, status: 'completed' }, ...patch })

test('live review status names current hand-back signers and falls back to the signatures', () => {
  const board = { picker: 'me' as const, reviews: 'auto' as const, reviewRounds: 1 }
  const originals = [agent('a', 'Agent A'), agent('agent-b', 'Agent B'), agent('agent-c', 'Agent C')]
  const current = [
    originals[0],
    { ...agent('agent-d', 'Agent D'), active: false },
    { ...agent('agent-e', 'Agent E'), agent: null }
  ]
  const holdLines = boardRound(1)
  const leadLines = leadRound(1)
  const held = reported(2, [...holdLines])
  const triaged = reviewed(2, [...leadLines])
  const cases: Array<{ agents: Agent[]; renamed: Record<string, string>; reviewer: string; lead: string }> = [
    { agents: current, renamed: { 'agent-b': 'agent-d', 'agent-c': 'agent-e' }, reviewer: 'Agent D', lead: 'Agent E' },
    { agents: originals, renamed: {}, reviewer: 'Agent B', lead: 'Agent C' },
    { agents: [originals[0]], renamed: {}, reviewer: 'Agent B', lead: 'Agent C' }
  ]
  for (const { agents, renamed, reviewer, lead } of cases) {
    const context = { board, agents, renamed }
    const heldStatus = cardReviewStatus(held, undefined, context)
    const heldText = `Reworked after ${reviewer}'s review of round 1; not reviewed again (Review rounds: 1)`
    assert.ok(heldStatus.hold)
    assert.equal(roundsHoldText(heldStatus.hold), heldText)
    assert.equal(heldStatus.mergeHold, `Round 2 reworked ${reviewer}'s review of round 1 and was not reviewed again (Review rounds: 1)`)
    assert.equal(nextStep({ ...context, item: held, decision: undefined })?.text, `${heldText}. Review it once more, merge it, or send it back to Agent A.`)

    const triageStatus = cardReviewStatus(triaged, [leadTriage(2)], context)
    assert.deepEqual(triageStatus.roundsText, ['Review rounds: 0 of 1 used', `Went back once for ${lead}'s triage of round 1, not as a review round`])
    const sentBefore = triageStatus.triage?.sentBefore
    assert.ok(sentBefore)
    assert.equal(
      triageWaitText(sentBefore),
      `It waits for you: the board sends a card back for its lead's triage by itself once, and it did so for ${lead}'s triage of round 1. Send it back with the lead's reasons, or merge it as it is.`
    )
    const step = nextStep({ ...context, item: triaged, decision: undefined, review: reviewOf(2, 'Approve: clean'), triage: triageStatus.triage })
    assert.ok(step?.text.includes(`the board sent the card back once already, for ${lead}'s triage of round 1`))
  }
  assert.deepEqual(held.review?.lines, holdLines)
  assert.deepEqual(triaged.review?.lines, leadLines)
})

test('a compact Done card restores its history and review status when the full detail arrives', () => {
  const lines = [...boardRound(1), 'Closed — 2026-11-10 10:00 UTC (Reviewer). Verified the recovered state.']
  const full = reported(2, lines, { column: 'Done', state: 'closed', label: 'Closed', review: { verdict: 'Closed', lines }, reviewer: null })
  const compact = lightDoneItem(full)
  const context = { board: { reviewRounds: 2 }, agents: [], renamed: {} }
  assert.deepEqual(compact.review?.lines, [])
  assert.equal(cardReviewStatus(compact, undefined, context).doneNotReviewed, 'Not reviewed')
  const opened = cardWithDetail(compact, full)
  const status = cardReviewStatus({ ...compact, review: opened.review }, opened.triageTasks, context)
  assert.deepEqual(historySteps(opened), historySteps(full))
  assert.deepEqual(historySteps(opened).filter((step) => ['Changes requested', 'Rework', 'Closed'].includes(step.title)).map((step) => step.title),
    ['Changes requested', 'Rework', 'Closed'])
  assert.deepEqual(status, cardReviewStatus(full, full.triageTasks, context))
  assert.equal(status.doneNotReviewed, 'Round 2 not reviewed')
  assert.deepEqual(status.roundsText, ['Review rounds: 1 of 2 used'])
})

test('a Done card reviewed in an earlier round names its round whatever note sent it back', () => {
  const context = { board: { reviewRounds: 2 }, agents: [], renamed: {} }
  const status = (card: BoardItem, items: BoardItem[] = [card]) =>
    cardReviewStatus(card, undefined, { ...context, items }).doneNotReviewed
  const lines = [...personRound(2), 'Closed — 2026-11-10 10:00 UTC (Reviewer). Verified the recovered state.']
  const done = (patch: Partial<BoardItem> = {}) =>
    reported(2, lines, { column: 'Done', state: 'closed', label: 'Closed', review: { verdict: 'Closed', lines }, reviewer: null, ...patch })
  const review1 = reviewOf(1, 'Approve: clean')

  // No review card on the board and no hand-back in its lines: never reviewed.
  assert.equal(status(done()), 'Not reviewed')
  // The person's own note is no hand-back, but the board's review card of round 1 still counts it.
  assert.equal(status(done(), [done(), review1]), 'Round 2 not reviewed')
  const other = done({ key: 'spec:o-x', specFile: 'tasks/o-x.md' })
  assert.equal(status(done(), [done(), other, { ...review1, reviews: 'tasks/o-x.md' }]), 'Not reviewed', 'a review of another card')
  // A review that failed, or stopped without a report, gave no verdict.
  assert.equal(status(done(), [done(), { ...review1, status: 'failed' }]), 'Not reviewed')
  assert.equal(status(done(), [done(), { ...review1, status: 'blocked', workerEnded: true, report: null }]), 'Not reviewed')
  // A review that completed counts even when Orca's result is not JSON, so its report is missing: the Reviewer tab
  // shows it as "no verdict", and a review without a verdict is still a review that finished.
  assert.equal(status(done(), [done(), { ...review1, report: null }]), 'Round 2 not reviewed', 'completed with no report')
  // A Done card that is not a task card (a review, a consult or a triage of its own) names no round.
  for (const card of [review1, leadTriage(1)]) assert.equal(status({ ...card, column: 'Done' }), null, 'not a task card')
  // A card left out of the board load keeps no review cards with it: its details' review tasks tell the row.
  assert.equal(
    cardReviewStatus(done(), undefined, { ...context, items: [], reviewTasks: [review1] }).doneNotReviewed,
    'Round 2 not reviewed',
    'an omitted Done card'
  )
  assert.equal(
    cardReviewStatus(done(), undefined, { ...context, items: [], reviewTasks: [{ ...review1, reviews: 'tasks/o-x.md' }] }).doneNotReviewed,
    'Not reviewed',
    'an omitted Done card with another card\'s review task'
  )
  // A review that names the spec by the agent's old ID still belongs to the card, through `renamed`.
  const renamed = { ...context, renamed: { 'agent-b': 'b' } }
  assert.equal(
    cardReviewStatus(done({ specFile: 'tasks/b-x.md' }), undefined, { ...renamed, items: [done({ specFile: 'tasks/b-x.md' }), { ...review1, reviews: 'tasks/agent-b-x.md' }] }).doneNotReviewed,
    'Round 2 not reviewed'
  )
  // The board's own hand-back is enough from the card's lines alone, as today.
  const held = done({ review: { verdict: null, lines: boardRound(1) } })
  assert.equal(status(held), 'Round 2 not reviewed')
  // A review of the current round, and any other column, leave the row to the review.
  assert.equal(status(done({ reviewer: { key: 'spec:b-review-x-r2', persona: 'b', round: 2, status: 'completed' } })), null)
  for (const column of ['Backlog', 'In Progress', 'Under Review'] as const) assert.equal(status(done({ column })), null, column)
  // The row reads the snapshot's review cards: right before the details load, and the same after.
  const compact = lightDoneItem(done())
  assert.deepEqual(compact.review?.lines, [])
  assert.equal(status(compact, [compact, review1]), 'Round 2 not reviewed')
  const opened = cardWithDetail(compact, done())
  assert.equal(cardReviewStatus({ ...compact, review: opened.review }, opened.triageTasks, { ...context, items: [compact, review1] }).doneNotReviewed, 'Round 2 not reviewed')
})

test("Next step says the board starts the worker when a review's send-back is already written", () => {
  const input = { board: { picker: 'me' as const, reviews: 'ask' as const, reviewRounds: 1 }, agents: LEAD_TEAM, decision: undefined }
  const pendingStep = {
    case: 'sends-back',
    waiter: 'board',
    text: 'The send-back to Agent A is written; the board starts Agent A on it by itself.',
    actions: []
  }
  const subject = 'Request changes: fix it'
  const lightReview = (round: number, subject: string) => ({
    ...reviewOf(round, subject),
    report: { outcome: 'succeeded', subject, body: '', filesModified: [] }
  })
  const sendBack = (round: number, subject: string, by: string) => {
    const note = reviewHandbackNote({ reviewer: 'Agent B', round, subject, body: 'The findings.' })
    return [
      `Changes requested — 2026-11-09 10:00 UTC (${by}). ${note.replaceAll('\n\n', '\n  ')}`,
      `Rework — 2026-11-09 10:00 UTC (${by}). Agent A continues with the changes above: amend the task's commit, add no commit.`
    ]
  }

  const lastAuto = reviewed(1, sendBack(1, subject, boardAuthor({ id: 'b', name: 'Agent B' })))
  const withoutFlag = nextStep({ ...input, item: lastAuto, review: lightReview(1, subject) })
  assert.equal(withoutFlag?.case, 'changes')
  assert.equal(withoutFlag?.actions[0]?.kind, 'send-back')
  assert.deepEqual(nextStep({ ...input, item: lastAuto, review: lightReview(1, subject), sendBackPending: true }), { ...pendingStep, round: 1 })

  for (const verdict of ['Approve: clean', subject]) {
    const person = reviewed(2, [...boardRound(1), ...sendBack(2, verdict, PERSON_AUTHOR)])
    assert.deepEqual(nextStep({ ...input, item: person, review: lightReview(2, verdict), sendBackPending: true }), { ...pendingStep, round: 2 }, verdict)
  }

  const fresh = nextStep({ ...input, item: reviewed(1, []), review: lightReview(1, subject) })
  assert.equal(fresh?.text, 'Agent B: Request changes. The board sends the review back to Agent A by itself.')

  const stale = reviewed(2, boardRound(1), { reviewer: lastAuto.reviewer })
  assert.notEqual(nextStep({ ...input, item: stale, review: lightReview(1, subject), sendBackPending: true })?.case, 'sends-back')
})

test("with Review rounds 1, round 1's review approves and the triage blocks: the board sends it back by itself and the rounds used stay 0 of 1", () => {
  const card = reviewed(1, [])
  assert.equal(triagePlan(card, reviewOf(1, 'Approve: clean'), { lead: 'c', leadTriage: true, reviewRounds: 1 }, LEAD_TEAM, { id: 'b', name: 'Agent B' }, { fullReport: '## Follow-ups\n- Retry on timeout' })?.round, 1)
  const sent = triageSendBack(card, leadTriage(1), LEAD)
  assert.deepEqual(sent, { note: "Agent C's triage of round 1: these items block the merge.\n\n1. Retry on timeout — bug: the upload hangs", by: 'Agent C via Orchestra Board', pending: false })
  // Once its lines are written, the review rounds used stay 0 of 1, and the send-back is the board's one.
  const after = reported(2, leadRound(1), { reviewer: null })
  assert.equal(automaticRounds(after.review?.lines ?? []), 0)
  assert.deepEqual(leadSendBacks(after.review?.lines ?? []), [{ lead: 'Agent C', round: 1 }])
  assert.deepEqual(reviewRoundsText(after, 1), ['Review rounds: 0 of 1 used', "Went back once for Agent C's triage of round 1, not as a review round"])
})

test('with Review rounds 1 used up by a review hand-back, an approve with changes whose triage blocks still goes back by itself', () => {
  const card = reviewed(2, boardRound(1))
  const review = reviewOf(2, 'Approve with changes: a nit')
  assert.equal(automaticRounds(card.review?.lines ?? []), 1, '1 of 1 used')
  assert.equal(automaticSendBack(card, review, 1, { id: 'b', name: 'Agent B' }), null, 'the review does not go back: its rounds are used')
  assert.equal(triagePlan(card, review, { lead: 'c', leadTriage: true, reviewRounds: 1 }, LEAD_TEAM, { id: 'b', name: 'Agent B' })?.round, 2, 'so the lead triages it')
  const sent = triageSendBack(card, leadTriage(2), LEAD)
  assert.ok(sent, 'the board still sends it back by itself')
  assert.equal(sent?.by, 'Agent C via Orchestra Board')
  assert.match(sent?.note ?? '', /^Agent C's triage of round 2: these items block the merge\./)
})

test("the round the lead's send-back started is not held: on its report the board starts the triaged round's reviewer, even with Start reviews on ask", () => {
  const ask = { picker: 'me' as const, reviews: 'ask' as const, reviewRounds: 1 }
  for (const before of [[] as string[], boardRound(1)]) {
    const triaged = before.length ? 2 : 1
    const card = reported(triaged + 1, [...before, ...leadRound(triaged)], { reviewer: { key: `spec:b-review-x-r${triaged}`, persona: 'b', round: triaged, status: 'completed' } })
    assert.equal(roundsUsedHold(card, 1), null, 'never held, however many review rounds are used')
    const items = [reviewOf(triaged, 'Approve: clean')]
    assert.deepEqual(boardReviewerPick(card, items, ask, LEAD_TEAM, undefined), { agent: 'b', how: { by: 'fallback', why: "reviewed the round the lead's triage sent back" } })
    const step = nextStep({ item: card, board: ask, agents: LEAD_TEAM, decision: undefined, items })
    assert.equal(step?.case, 'review-starts')
    assert.equal(step?.text, `The board starts Agent B's review of the fix for Agent C's triage of round ${triaged}.`)
    const renamedStep = nextStep({
      item: card, board: ask, agents: [...LEAD_TEAM.slice(0, 2), agent('agent-d', 'Agent D')],
      decision: undefined, items, renamed: { 'agent-c': 'agent-d' }
    })
    assert.equal(renamedStep?.text, `The board starts Agent B's review of the fix for Agent D's triage of round ${triaged}.`)
  }
  // The round's review spec reads what the round had to fix from the hand-back note.
  assert.deepEqual(roundTriageFix([...boardRound(1), ...leadRound(2, ['Retry on timeout — bug', 'Close the file'])], 3, LEAD_TEAM, {}), { lead: 'Agent C', round: 2, items: ['Retry on timeout — bug', 'Close the file'] })
  assert.equal(roundTriageFix(boardRound(1), 2, LEAD_TEAM, {}), null, "a review's round")
  assert.equal(roundTriageFix(leadRound(1), 1, LEAD_TEAM, {}), null, 'the first round')
})

test("the fix of a lead's triage names the lead by their current name, else as the note gives it", () => {
  const lines = [...boardRound(1), ...leadRound(2, ['Retry on timeout — bug', 'Close the file'])]
  const fix = { lead: 'Agent C', round: 2, items: ['Retry on timeout — bug', 'Close the file'] }
  assert.deepEqual(roundTriageFix(lines, 3, LEAD_TEAM, {}), fix, 'no rename: the name as the note gives it')
  const renamedTeam = [...LEAD_TEAM.slice(0, 2), agent('agent-d', 'Agent D')]
  assert.deepEqual(roundTriageFix(lines, 3, renamedTeam, { 'agent-c': 'agent-d' }), { ...fix, lead: 'Agent D' }, 'the old name resolves to the agent it was renamed to')
  assert.deepEqual(roundTriageFix(lines, 3, renamedTeam, {}), fix, 'no agent of the team matches it: the name as the note gives it')
})

test("a second blocking triage of the card waits for you: the board sends it back by itself once, and triageVerdict still gives Send back's items and note", () => {
  const card = reviewed(2, leadRound(1))
  assert.equal(triageSendBack(card, leadTriage(2), LEAD), null)
  const verdict = triageVerdict(card, [leadTriage(1), leadTriage(2)], 'Agent C')
  assert.equal(verdict?.blocks.length, 1)
  assert.equal(verdict?.note, "Agent C's triage of round 2: these items block the merge.\n\n1. Retry on timeout — bug: the upload hangs")
  assert.deepEqual(verdict?.sentBefore, { lead: 'Agent C', round: 1 })
  assert.equal(
    triageWaitText({ lead: 'Agent C', round: 1 }),
    "It waits for you: the board sends a card back for its lead's triage by itself once, and it did so for Agent C's triage of round 1. Send it back with the lead's reasons, or merge it as it is."
  )
  const board = { picker: 'me' as const, reviews: 'auto' as const, reviewRounds: 1 }
  const waits = nextStep({ item: card, board, agents: LEAD_TEAM, decision: undefined, review: reviewOf(2, 'Approve: clean'), triage: verdict ? { lead: 'Agent C', ...verdict } : null })
  assert.equal(waits?.case, 'triage-blocks')
  assert.equal(waits?.waiter, 'you')
  assert.match(waits?.text ?? '', /the board sent the card back once already, for Agent C's triage of round 1/)
  // The first blocking triage: Next step says the board sends it back.
  const first = reviewed(1, [])
  const firstVerdict = triageVerdict(first, [leadTriage(1)], 'Agent C')
  assert.equal(firstVerdict?.sentBefore, null)
  const goes = nextStep({ item: first, board, agents: LEAD_TEAM, decision: undefined, review: reviewOf(1, 'Approve: clean'), triage: firstVerdict ? { lead: 'Agent C', ...firstVerdict } : null })
  assert.equal(goes?.case, 'triage-sends-back')
  assert.equal(goes?.waiter, 'board')
  assert.match(goes?.text ?? '', /using no review round/)
  // A triage that changed the worktree waits for you, as before.
  const changed = firstVerdict ? { lead: 'Agent C', ...firstVerdict, changed: 'HEAD moved' } : null
  assert.equal(nextStep({ item: first, board, agents: LEAD_TEAM, decision: undefined, review: reviewOf(1, 'Approve: clean'), triage: changed })?.case, 'triage-blocks')
})

test("the person's Send back with the lead's reasons counts as neither a review round nor the board's one send-back", () => {
  const person = leadRound(1, undefined, PERSON_AUTHOR)
  assert.equal(automaticRounds(person), 0)
  assert.deepEqual(leadSendBacks(person), [])
  assert.equal(roundsUsedHold(reported(2, person), 1), null)
  // The board's one send-back is still there for the next blocking triage.
  assert.ok(triageSendBack(reviewed(2, person), leadTriage(2), LEAD))
  // After the board's one, the person's Send back may follow, and changes nothing either.
  const both = [...leadRound(1), ...leadRound(2, undefined, PERSON_AUTHOR)]
  assert.deepEqual(leadSendBacks(both), [{ lead: 'Agent C', round: 1 }])
  assert.equal(automaticRounds(both), 0)
})

test("a review's hand-back after the lead's send-back counts as before: with 1 round, one of each, a review asking for changes waits for you", () => {
  const lines = [...boardRound(1), ...leadRound(2)]
  assert.equal(automaticRounds(lines), 1)
  const card = reviewed(3, lines)
  const changes = reviewOf(3, 'Request changes: still hangs')
  assert.equal(automaticSendBack(card, changes, 1, { id: 'b', name: 'Agent B' }), null, 'not sent back by itself')
  assert.ok(automaticSendBack(card, changes, 2, { id: 'b', name: 'Agent B' }), 'with 2 rounds it goes back')
  assert.equal(roundsUsedHold(reported(3, lines), 1), null, "the lead's fix is reviewed")
  // With 2 rounds, the lead's send-back between two review rounds does not lift the hold of the second one's rework.
  assert.ok(roundsUsedHold(reported(4, [...lines, ...boardRound(3)]), 2))
  // The other order: the lead's send-back first, then a review's hand-back, which uses the one round.
  const leadFirst = [...leadRound(1), ...boardRound(2)]
  assert.equal(automaticRounds(leadFirst), 1)
  assert.equal(automaticSendBack(reviewed(3, leadFirst), changes, 1, { id: 'b', name: 'Agent B' }), null, 'not sent back by itself')
  assert.deepEqual(roundsUsedHold(reported(3, leadFirst), 1), { round: 3, reviewed: 2, reviewer: 'Agent B', rounds: 1 }, "the review's rework is held as before")
  assert.equal(roundsUsedHold(reported(2, leadFirst.slice(0, 3)), 1), null, "the lead's fix before it is reviewed")
})

test("the card details say the review rounds used, and the lead's send-back on a card that had one", () => {
  const withReview = (round: number, lines: string[]) => ({ ...reported(round, lines), reviewer: { key: `spec:b-review-x-r${round}`, persona: 'b', round, status: 'completed' } })
  assert.deepEqual(reviewRoundsText(withReview(1, []), 2), ['Review rounds: 0 of 2 used'])
  assert.deepEqual(reviewRoundsText(withReview(3, [...boardRound(1), ...personRound(2)]), 2), ['Review rounds: 1 of 2 used'], "the person's Send back is not counted")
  assert.deepEqual(reviewRoundsText(withReview(3, [...boardRound(1), ...leadRound(2)]), 2), ['Review rounds: 1 of 2 used', "Went back once for Agent C's triage of round 2, not as a review round"])
  assert.deepEqual(reviewRoundsText(reported(1, []), 2), [], 'a card with no review yet')
  assert.deepEqual(reviewRoundsText(reported(2, personRound(1), { reviewer: null }), 2), [], "the person's own note says no review happened")
  // The reader names a reviewer only for a review of the current round: a later round shows it from its hand-backs.
  const noReviewer = (round: number, lines: string[]) => reported(round, lines, { reviewer: null })
  assert.deepEqual(reviewRoundsText(noReviewer(2, leadRound(1)), 1), ['Review rounds: 0 of 1 used', "Went back once for Agent C's triage of round 1, not as a review round"], "the lead's fix, before its review")
  assert.deepEqual(reviewRoundsText(noReviewer(2, boardRound(1)), 1), ['Review rounds: 1 of 1 used'], 'a held rework')
  assert.deepEqual(reviewRoundsText({ ...noReviewer(2, boardRound(1)), column: 'In Progress', status: 'dispatched' }, 2), ['Review rounds: 1 of 2 used'], 'a rework that runs')
  assert.deepEqual(reviewRoundsText({ ...withReview(1, []), reviews: 'tasks/other.md' }, 2), [], 'a review card')
})

test("History marks the lead's hand-back as using no review round", () => {
  const card = reported(3, [...boardRound(1), ...leadRound(2)])
  const steps = historySteps(card, [agent('a', 'Agent A')]).filter((step) => step.title === 'Changes requested')
  assert.deepEqual(steps.map((step) => step.aside), ['', 'uses no review round'])
})

// ── A rework the board reviews by itself does not wait for a reviewer pick ──────────────────────────────────────────

/** A snapshot of these items with Start reviews `ask`, these review rounds and these failed board starts. */
const askSnapshot = (items: BoardItem[], reviewRounds: number, reviewFailed: string[] = []) => ({
  items,
  board: { picker: 'lead' as const, lead: null, branch: 'new' as const, commands: false, reviews: 'ask' as const, consults: 'board' as const, leadTriage: false, reviewRounds, maxWorkers: 3, checks: [], checkMinutes: 20, resolver: null },
  agents: LEAD_TEAM,
  decisions: {},
  renamed: {},
  reviewFailed,
  pendingSendBacks: []
})

test("with Start reviews ask, a rework of a review the board sent back by itself does not wait for a reviewer pick, unless the board's start failed", () => {
  const card = reported(2, boardRound(1))
  const items = [card, reviewOf(1, 'Request changes: fix it')]
  assert.deepEqual(cardsNeedingReviewer(askSnapshot(items, 2)), [])
  assert.ok(!cardsNeedingYou(askSnapshot(items, 2)).some((entry) => entry.item.key === card.key), 'the status bar does not count it')
  assert.deepEqual(cardsNeedingReviewer(askSnapshot(items, 2, [card.key])).map((entry) => entry.key), [card.key])
  assert.deepEqual(cardsNeedingYou(askSnapshot(items, 2, [card.key])).map((entry) => entry.why), ['pick a reviewer'])
})

test('a failed or stopped extra review restores the hold, its actions, and its place among cards waiting for you', () => {
  const held = reported(2, boardRound(1), { branch: 'orchestra/a-x' })
  const reviewer = { key: 'spec:b-review-x-r2', persona: 'b', round: 2 }
  for (const reviewState of [{ status: 'failed' }, { status: 'blocked', workerEnded: true }]) {
    const card = { ...held, state: 'reviewing' as const, reviewer: { ...reviewer, ...reviewState } }
    const snapshot = askSnapshot([card], 1)
    assert.deepEqual(roundsUsedHold(card, 1), roundsUsedHold(held, 1), reviewState.status)
    assert.equal(mergeBlocker(card, null, 1), null)
    assert.deepEqual(cardsNeedingYou(snapshot).map(({ item, why }) => [item.key, why]), [[card.key, 'review rounds used: review once more, merge or send back']])
    const step = nextStep({ item: card, board: snapshot.board, agents: snapshot.agents, decision: undefined })
    assert.equal(step?.case, 'rounds-used')
    assert.equal(step?.text, "Agent B's review of round 2 stopped. Reworked after Agent B's review of round 1; not reviewed again (Review rounds: 1). Review it once more, merge it, or send it back to Agent A.")
    assert.deepEqual(step?.actions.map(({ kind }) => kind), ['review', 'merge', 'send-back'])
    assert.equal(roundsUsedHold(card, 2), null, 'a review round remains')
    assert.equal(mergeBlocker(card, null, 2), 'The review of round 2 has not finished.')
  }
})

test('a failed extra review names its report in a separate sentence before the hold', () => {
  const review = { ...reviewOf(2, 'Request changes: could not run the checks'), status: 'failed' }
  const card = reported(2, boardRound(1), { branch: 'orchestra/a-x', state: 'reviewing', reviewer: { key: review.key, persona: 'b', round: 2, status: 'failed' } })
  const snapshot = askSnapshot([card, review], 1)
  for (const subject of ['Request changes: could not run the checks', 'Request changes: could not run the checks.']) {
    const failed: BoardItem = { ...review, report: { outcome: 'failed', subject, body: '', filesModified: [] } }
    const step = nextStep({
      item: card, board: snapshot.board, agents: snapshot.agents, decision: undefined, review: failed
    })
    assert.equal(step?.case, 'rounds-used')
    assert.match(step?.text ?? '', /^Agent B reported the review as failed: Request changes: could not run the checks\. Reworked after /)
    assert.deepEqual(step?.actions.map(({ kind }) => kind), ['review', 'merge', 'send-back'])
    assert.equal(mergeBlocker(card, failed, 1), null)
  }
})

test('a held card with no review of its round only names the hold', () => {
  const card = reported(2, boardRound(1))
  const { board, agents } = askSnapshot([card], 1)
  const step = nextStep({ item: card, board, agents, decision: undefined })
  assert.equal(step?.case, 'rounds-used')
  assert.equal(step?.text, "Reworked after Agent B's review of round 1; not reviewed again (Review rounds: 1). Review it once more, merge it, or send it back to Agent A.")
})

test('the Full report waits for a new review after the latest review stops', () => {
  const reviewer = { key: 'spec:b-review-x-r2', persona: 'b', round: 2 }
  const stopped = 'The review of round 2 stopped without a verdict: its Full report appears once a new review of the round approves, or once the card is Merged or Closed.'
  for (const held of [true, false]) {
    const card = reported(2, held ? boardRound(1) : personRound(1), { state: 'reviewing', reviewer: { ...reviewer, status: 'failed' } })
    assert.equal(Boolean(roundsUsedHold(card, 1)), held)
    assert.equal(cardReportBlocker(card, null), stopped)
    assert.equal(cardReportBlocker({ ...card, reviewer: { ...reviewer, status: 'blocked', workerEnded: true } }, null), stopped)
    assert.equal(
      cardReportBlocker({ ...card, reviewer: { ...reviewer, status: 'blocked' } }, null),
      'The review of round 2 has not finished: its Full report appears once it delivers a verdict.'
    )
  }
})

test('an extra review that runs or completes lifts the hold and governs merging', () => {
  const held = reported(2, boardRound(1), { branch: 'orchestra/a-x' })
  const reviewer = { key: 'spec:b-review-x-r2', persona: 'b', round: 2 }
  for (const status of ['dispatched', 'blocked']) {
    const running = { ...held, state: 'reviewing' as const, reviewer: { ...reviewer, status } }
    assert.equal(roundsUsedHold(running, 1), null)
    assert.equal(mergeBlocker(running, null, 1), 'The review of round 2 has not finished.')
  }
  const completed = { ...held, state: 'reviewed' as const, reviewer: { ...reviewer, status: 'completed' } }
  assert.equal(roundsUsedHold(completed, 1), null)
  assert.equal(mergeBlocker(completed, reviewOf(2, 'Request changes: fix it'), 1), 'The review of round 2 asks for changes.')
  assert.equal(mergeBlocker(completed, reviewOf(2, 'Approve: clean'), 1), null)
})

test("a held rework stays held when the board's extra review start failed", () => {
  const held = reported(2, boardRound(1), {
    branch: 'orchestra/a-x',
    reviewer: { key: 'spec:b-review-x-r2', persona: 'b', round: 2, status: null }
  })
  const snapshot = askSnapshot([held], 1, [held.key])
  assert.ok(roundsUsedHold(held, 1))
  assert.equal(mergeBlocker(held, null, 1), null)
  assert.deepEqual(cardsNeedingReviewer(snapshot), [])
  assert.deepEqual(cardsNeedingYou(snapshot).map(({ why }) => why), ['review rounds used: review once more, merge or send back'])
})

test("with Start reviews ask, the fix of the lead's blocking send-back does not wait for a reviewer pick, unless the board's start failed", () => {
  const card = reported(2, leadRound(1))
  const items = [card, reviewOf(1, 'Approve: clean')]
  assert.deepEqual(cardsNeedingReviewer(askSnapshot(items, 1)), [])
  assert.deepEqual(cardsNeedingReviewer(askSnapshot(items, 1, [card.key])).map((entry) => entry.key), [card.key])
})

test('with Start reviews ask, a round 1 and the rework of the person\'s Send back wait for a reviewer pick, and a held rework does not', () => {
  const first = reported(1, [])
  assert.deepEqual(cardsNeedingReviewer(askSnapshot([first], 2)).map((entry) => entry.key), [first.key])
  const person = reported(2, personRound(1))
  assert.deepEqual(cardsNeedingReviewer(askSnapshot([person, reviewOf(1, 'Request changes: fix it')], 2)).map((entry) => entry.key), [person.key])
  const held = reported(2, boardRound(1))
  assert.ok(roundsUsedHold(held, 1))
  assert.deepEqual(cardsNeedingReviewer(askSnapshot([held, reviewOf(1, 'Request changes: fix it')], 1)), [])
})

test("the board starts Jev's reviewer whenever Jev is clear that some agent can review, whatever the pick's probability", () => {
  const auto = { picker: 'jev' as const, reviews: 'auto' as const, reviewRounds: 2 }
  const fit = (score: number) => ({ level: score >= 1.5 ? ('Good fit' as const) : ('Poor fit' as const), score, confidence: 0.8 })
  const jev = (probability: number, anyFits: number, fits: Record<string, number> = {}) => ({
    model: 'm',
    assessedAt: 0,
    suggested: { agent: 'a', probability: 0.9, anyFits: 0.9, probabilities: {} },
    fits: Object.fromEntries(Object.entries(fits).map(([id, score]) => [id, fit(score)])),
    fit: null,
    reviewer: { agent: 'c', probability, anyFits },
    priority: { suggested: 'P2' as const, score: 0.5, confidence: 0.5 }
  })
  const card = reported(1, [])
  assert.deepEqual(boardReviewerPick(card, [], auto, LEAD_TEAM, jev(0.49, 0.9)), { agent: 'c', how: { by: 'jev', probability: 0.49, anyFits: 0.9 } }, "Jev's reviewer at 49% under a clear Noul")
  assert.deepEqual(boardReviewerPick(card, [], auto, LEAD_TEAM, jev(0.9, 0.5, { b: 3 })), { agent: 'b', how: { by: 'fallback', why: 'the best fit (Good fit)' } }, 'a Noul between 0.3 and 0.7: the best other clear fit')
  assert.equal(boardReviewerPick(card, [], auto, LEAD_TEAM, jev(0.9, 0.2, { b: 3 })), null, 'a Noul of 0.3 or less: nobody, whatever the fit')
  assert.deepEqual(boardReviewerPick({ ...card, proposedReviewer: 'b' }, [], auto, LEAD_TEAM, jev(0.49, 0.9)), { agent: 'b', how: { by: 'line', line: 'Reviewer' } }, "the spec's Reviewer line first")
  const sent = reported(2, boardRound(1), { reviewer: null })
  assert.deepEqual(boardReviewerPick(sent, [reviewOf(1, 'Request changes: fix it')], auto, LEAD_TEAM, jev(0.49, 0.9)), { agent: 'b', how: { by: 'fallback', why: 'reviewed the round it sent back' } }, 'the reviewer of the round the board sent back first')
})

test("after the card's agent gets a new ID, boardReviewerPick picks the reviewer of the round the board sent back", () => {
  const renamed = { 'agent-a': 'agent-new' }
  const card = reported(2, boardRound(1), {
    key: 'spec:agent-new-x',
    specFile: 'tasks/agent-new-x.md',
    persona: 'agent-new',
    reviewer: null
  })
  const review = item({
    key: 'spec:b-review-old-x',
    persona: 'b',
    reviews: 'tasks/agent-a-x.md',
    reviewRound: 1,
    taskId: 'review_1',
    status: 'completed',
    report: { outcome: 'succeeded', subject: 'Request changes: fix it', body: 'The findings.', filesModified: [] }
  })
  const auto = { picker: 'me' as const, reviews: 'auto' as const, reviewRounds: 2 }
  assert.deepEqual(boardReviewerPick(card, [card, review], auto, LEAD_TEAM, undefined, renamed), { agent: 'b', how: { by: 'fallback', why: 'reviewed the round it sent back' } })
})

test('Worker messages shows a terminal the watch replaced after the last message as news, not as an error', () => {
  const at = (ms: number | null) => `at ${ms}`
  const watching = { state: 'watching' as const, runId: 'run_board', lastMessageAt: 100, lastError: null, lastErrorAt: null, lastReopenAt: null }
  assert.deepEqual(watchStatusLine(watching, at), { text: "Watching the board's Run · last message at 100", error: false })
  assert.deepEqual(watchStatusLine({ ...watching, lastReopenAt: 200 }, at), {
    text: "Watching the board's Run · last message at 100 · its terminal was closed or gone, so the Run moved to another one at 200",
    error: false
  })
  assert.deepEqual(watchStatusLine({ ...watching, lastMessageAt: null, lastReopenAt: 200 }, at).text, "Watching the board's Run · no message yet · its terminal was closed or gone, so the Run moved to another one at 200")
  // A message after the move is the latest news.
  assert.equal(watchStatusLine({ ...watching, lastMessageAt: 300, lastReopenAt: 200 }, at).text, "Watching the board's Run · last message at 300")
  assert.equal(watchStatusLine({ ...watching, state: 'error', lastError: 'Orca is not answering', lastErrorAt: 50, lastReopenAt: 200 }, at).error, true)
  assert.equal(watchStatusLine(null, at).text, 'Reading the watch…')
})

test('the links match rule: a title or spec file first, else a card with no spec file by its title after its own agent, the round created last; a review, consult or triage never', () => {
  const round1 = item({ key: 'task:t1', column: 'Done', state: 'inline-done', title: 'Agent A: Ship it', persona: 'agent-a', createdAt: '2026-11-09T08:00:00Z', taskId: 't1' })
  const round2 = item({ key: 'task:t2', column: 'In Progress', state: 'working', title: 'Agent A: Ship it', persona: 'agent-a', createdAt: '2026-11-09T09:00:00Z', taskId: 't2' })
  const review = item({ key: 'task:t3', column: 'Done', state: 'inline-done', title: 'Agent B: Review — Ship it', persona: 'agent-b', createdAt: '2026-11-09T10:00:00Z', taskId: 't3' })
  const noAgent = item({ key: 'task:t4', column: 'Done', state: 'inline-done', title: 'Someone: Ship it', persona: '-', createdAt: '2026-11-09T11:00:00Z', taskId: 't4' })
  const items = [round1, review, round2, noAgent]
  assert.equal(cardNamed('ship it', items)?.key, 'task:t2', 'the later round, in any case; never the review or a card with no agent')
  assert.equal(cardNamed('Agent A: Ship it', items)?.key, 'task:t2', 'its full title too: of the rounds, the one created last')
  assert.equal(cardNamed('Review — Ship it', items), null, 'a review never matches by its title after the agent')
  assert.equal(cardNamed('Ship it', [review, noAgent]), null)
  assert.equal(isWorkCard(round1), true)
  assert.equal(isWorkCard(review), false)
  assert.equal(isWorkCard(item({ key: 'task:t5', title: 'Consult — Ship it', persona: '-' })), false, 'a title with no agent prefix')
  const withSpec = item({ key: 'spec:agent-a-ship-it', title: 'Ship it', specFile: 'tasks/agent-a-ship-it.md' })
  assert.equal(cardNamed('Ship it', [...items, withSpec])?.key, 'spec:agent-a-ship-it', 'a card with that title wins')
  assert.equal(cardNamed('tasks/agent-a-ship-it.md', [...items, withSpec])?.key, 'spec:agent-a-ship-it')
  assert.equal(cardNamed('Ship it', items, { except: 'task:t2' })?.key, 'task:t1', 'a card never names itself')
  const docs = item({ key: 'spec:docs', column: 'Backlog', state: 'waiting', waitingFor: ['Agent A: Ship it'], title: 'Docs', dependsOn: ['Ship it', 'Ghost'] })
  const links = linkedCards(docs, [...items, docs])
  assert.deepEqual([links.blockedBy.map((link) => [link.item.key, link.waited]), links.missing], [[['task:t2', true]], ['Ghost']], '"not on the board" only for the line no card matches')
})

test('cached dependency lookups match direct lookups for spec-less rounds and renamed specs', () => {
  const first = item({ key: 'task:first', title: 'Agent A: Ship it', persona: 'agent-a', createdAt: '2026-11-09T08:00:00Z' })
  const latest = item({ key: 'task:latest', title: first.title, persona: first.persona, createdAt: '2026-11-09T09:00:00Z' })
  const moved = item({ key: 'spec:agent-b-docs', specFile: 'tasks/agent-b-docs.md', title: 'Docs' })
  const items = [first, latest, moved]
  const renamed = { 'agent-a': 'agent-b' }
  const resolve = dependencyResolver(items, renamed)
  for (const ref of ['Ship it', first.title, 'tasks/agent-a-docs.md', 'Missing']) {
    for (const source of items) {
      assert.equal(resolve(ref, source), dependencyCard(ref, source, items, renamed), `${source.key}: ${ref}`)
    }
  }
})

test('own links resolve by reference and task ID, including renamed specs, and skip missing and self links', () => {
  const dependency = item({ key: 'spec:design', title: 'Design' })
  const parent = item({ key: 'spec:plan', title: 'Plan' })
  const queued = item({ key: 'task:queued', taskId: 'queued' })
  const moved = item({ key: 'spec:agent-b-docs', title: 'Docs', specFile: 'tasks/agent-b-docs.md' })
  const oldSpec = 'tasks/agent-a-docs.md'
  const source = item({
    key: 'task:source', title: 'Implement', taskId: 'source',
    dependsOn: ['Design', 'Missing', 'Implement', oldSpec], followUpOf: 'Plan', deps: ['queued', 'unknown', 'source']
  })
  const items = [source, dependency, parent, queued, moved]
  const links = resolveOwnLinks(source, dependencyResolver(items, { 'agent-a': 'agent-b' }), indexByTask(items))
  assert.deepEqual([...links.refs], [['Design', dependency], [oldSpec, moved], ['Plan', parent]])
  assert.deepEqual([...links.deps], [['queued', queued]])
})

test("a triage's History entry lists each task once, in any case, in the order of its first line", () => {
  const retry = item({ key: 'spec:agent-a-retry-it', title: 'Retry it', specFile: 'tasks/agent-a-retry-it.md', persona: 'agent-a', startManual: true, state: 'waiting' })
  const docs = item({ key: 'spec:agent-b-write-docs', title: 'Write docs', specFile: 'tasks/agent-b-write-docs.md', persona: '-', proposedAssignee: 'agent-b', startManual: true, state: 'waiting' })
  const withBody = (body: string | null) => ({ report: body === null ? null : { outcome: 'succeeded', subject: '', body, filesModified: [] } })
  const body = [
    '- [ready-for-agent] Retry on timeout — enhancement — task: Retry it',
    '- [wontfix] Rename — no',
    '- [ready-for-agent] Missing docs — gap — task: Write docs',
    '- [ready-for-agent] Retry on slow links — same fix — task: RETRY IT',
    '- [ready-for-agent] Gone — never written — task: Ghost'
  ].join('\n')
  const { rows, ready } = triageTaskRows(withBody(body), [retry, docs])
  assert.deepEqual(rows.map((row) => [row.title, row.item?.key ?? null]), [['Retry it', 'spec:agent-a-retry-it'], ['Write docs', 'spec:agent-b-write-docs'], ['Ghost', null]], 'one row per task, by its first line')
  assert.equal(rows.filter((row) => row.item && waitsForStart(row.item)).length, 2, 'one Start per task')
  assert.deepEqual(ready.map((card) => card.key), ['spec:agent-a-retry-it', 'spec:agent-b-write-docs'], 'Start all counts each task once')
  assert.deepEqual(triageTaskRows(withBody('- [ready-for-agent] x — task: Retry it'), [{ ...retry, persona: '-' }]).ready, [], 'no agent: Start all leaves it out')
  const bySpec = triageTaskRows(withBody('- [ready-for-agent] a — task: Retry it\n- [ready-for-agent] b — task: tasks/agent-a-retry-it.md'), [retry])
  assert.deepEqual([bySpec.rows.map((row) => row.title), bySpec.ready.length], [['Retry it'], 1], 'its title and its spec file name one card: one row')
  assert.deepEqual(triageTaskRows(withBody(null), [retry]), { rows: [], ready: [] })
})

const lead = 'Lead (lead), through inbox/'
const parentCard = (patch: Partial<BoardItem> = {}) => item({ key: 'spec:ship', persona: 'agent-a', column: 'Under Review', state: 'not-reviewed', title: 'Ship it', specFile: 'tasks/ship.md', taskId: 'task_s', ...patch })
const followOf = (key: string, patch: Partial<BoardItem>) => item({ key, persona: 'agent-a', title: key.replace('spec:', ''), specFile: `tasks/${key.replace('spec:', '')}.md`, followUpOf: 'Ship it', followUpFrom: lead, ...patch })

test("linked work tasks: a parent's follow-ups show both ways with their status, also once the parent is Done; a follow-up opens its parent", () => {
  const backlog = followOf('spec:retry', { column: 'Backlog', state: 'not-started', taskId: null })
  const working = followOf('spec:cache', { column: 'In Progress', state: 'working', taskId: 'task_c' })
  const merged = followOf('spec:log', { column: 'Done', state: 'merged', taskId: 'task_l' })
  for (const parent of [parentCard(), parentCard({ column: 'Done', state: 'merged' })]) {
    const items = [parent, backlog, working, merged]
    const links = linkedCards(parent, items)
    const groups = linkGroups(links)
    assert.deepEqual(groups.map((group) => group.label), ["Has follow-ups · from Lead's triage"], parent.column)
    assert.deepEqual(links.followUps.map((link) => [link.item.key, linkStatus(link.item)]), [['spec:retry', 'Backlog'], ['spec:cache', 'In Progress'], ['spec:log', 'Merged']])
    assert.equal(groups[0].kind === 'follow-ups' && groups[0].folded, null, 'not every follow-up is Done')
    assert.equal(linkCount(links), 3, 'the count includes the follow-ups')
    assert.deepEqual(links.followUps.map((link) => removableFollowUp(link.item)), [true, false, false], 'Remove only on the one not started')
  }
  const back = linkedCards(working, [parentCard(), backlog, working, merged])
  assert.deepEqual(linkGroups(back).map((group) => group.label), ["Is a follow-up of · from Lead's triage"])
  assert.equal(back.followUpOf?.item?.key, 'spec:ship', 'its row opens the parent')
})

test('linked work tasks: a follow-up that also depends on its parent shows once, under Has follow-ups, waiting for it while it waits', () => {
  const parent = parentCard({ column: 'In Progress', state: 'working', status: 'dispatched' })
  const waits = followOf('spec:retry', { column: 'Backlog', state: 'waiting', waitingFor: ['Ship it'], dependsOn: ['Ship it'], deps: ['task_s'] })
  const other = item({ key: 'spec:docs', column: 'Backlog', state: 'waiting', waitingFor: ['Ship it'], title: 'Docs', dependsOn: ['Ship it'] })
  const links = linkedCards(parent, [parent, waits, other])
  assert.deepEqual(links.followUps.map((link) => [link.item.key, link.waited]), [['spec:retry', true]])
  assert.deepEqual(links.blocks.map((link) => link.item.key), ['spec:docs'], 'not repeated under Blocks, by its line or its Orca dependency')
  const done = linkedCards({ ...parent, column: 'Done', state: 'merged' }, [parent, { ...waits, state: 'not-started', waitingFor: [] }])
  assert.deepEqual(done.followUps.map((link) => link.waited), [false], 'no longer once it does not wait')
})

test('linked work tasks: the groups follow the decided order, and Has follow-ups folds to one line when every follow-up is Done', () => {
  const parent = parentCard({ followUpOf: 'Earlier work', followUpFrom: 'Other Lead (other)', dependsOn: ['Design', 'Gone'] })
  const earlier = item({ key: 'spec:earlier', title: 'Earlier work', specFile: 'tasks/earlier.md' })
  const design = item({ key: 'spec:design', title: 'Design', specFile: 'tasks/design.md' })
  const after = item({ key: 'spec:after', column: 'Backlog', state: 'not-started', title: 'After', specFile: 'tasks/after.md', dependsOn: ['Ship it'] })
  const first = followOf('spec:retry', { column: 'Done', state: 'merged' })
  const second = followOf('spec:cache', { column: 'Done', state: 'closed' })
  const links = linkedCards(parent, [parent, earlier, design, after, first, second])
  const groups = linkGroups(links)
  assert.deepEqual(groups.map((group) => group.kind), ['follow-up-of', 'follow-ups', 'blocked-by', 'blocks'])
  assert.deepEqual(groups.map((group) => group.label), ["Is a follow-up of · from Other Lead's triage", "Has follow-ups · from Lead's triage", 'Is blocked by', 'Blocks'])
  assert.equal(groups[1].kind === 'follow-ups' && groups[1].folded, '2 follow-ups, all Done')
  assert.equal(linkCount(links), 1 + 2 + 1 + 1 + 1, 'follow-up of, two follow-ups, Design, the missing Gone and After')
})

test('the Also line counts the triage questions and wontfix items, and is absent when both are zero', () => {
  const counts = triageCounts(parseTriage('- [ready-for-human] Which base? — two\n- [needs-info] Kept? — unknown\n- [wontfix] Rewrite — no\n- [ready-for-agent] Retry — task: Retry it').items)
  assert.deepEqual(counts, { questions: 2, wontfix: 1 })
  assert.equal(alsoLine(counts), 'Also: 2 questions for you · 1 wontfix → History')
  assert.equal(alsoLine({ questions: 1, wontfix: 0 }), 'Also: 1 question for you → History')
  assert.equal(alsoLine({ questions: 0, wontfix: 0 }), null)
  assert.equal(alsoLine(null), null)
})

test("a follow-up's Why lines: each triage line naming its title, the item and the lead's reason without the task marker", () => {
  const { items } = parseTriage(
    [
      '- [ready-for-agent] Retry on timeout — the upload hangs — task: Retry it',
      '- [ready-for-agent] Retry on a lost link — task: "retry it"',
      '- [ready-for-agent] Cache it — slow — task: Cache it',
      '- [ready-for-agent] Retry on timeout — the upload hangs — task: Retry it'
    ].join('\n')
  )
  const why = followUpWhy('Retry it', items)
  assert.deepEqual(why, [
    { item: 'Retry on timeout', reason: 'the upload hangs' },
    { item: 'Retry on a lost link', reason: '' }
  ], 'two lines, the repeated one once')
  assert.deepEqual(why.map(whyText), ['Retry on timeout — the upload hangs', 'Retry on a lost link'])
  assert.deepEqual(followUpWhy('Nothing', items), [])
})

test('Remove card offers "Not needed" only on a follow-up, and hides it while a replacement is picked', () => {
  assert.equal(offersNotNeeded({ followUpOf: 'Ship it' }, ''), true)
  assert.equal(offersNotNeeded({ followUpOf: 'Ship it' }, 'spec:other'), false, 'hidden while a replacement is picked')
  assert.equal(offersNotNeeded({ followUpOf: null }, null), false, 'absent on a card with no Follow-up of line')
})
