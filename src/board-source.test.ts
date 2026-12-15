import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { BOARD_LOAD_BUDGET_BYTES, BOARD_LOAD_BUDGET_OBJECTS, childEnv, countColumns, emptySnapshot, isTeamFolder, lightItem, limitBoardLoad, panelCost, resolveTeamFolder, statusBarView } from './board-source'
import type { BoardItem, BoardPolicy, BoardResult } from './protocol'

const BOARD: BoardPolicy = { picker: 'jev', lead: null, branch: 'new', commands: true, reviews: 'auto', consults: 'board', reviewRounds: 0, maxWorkers: 3, leadTriage: false, checks: [], checkMinutes: 20, resolver: null }
const PANEL_FIELDS = { omittedDone: 0 }

const items = (columns: BoardItem['column'][]) => columns.map((column, index) => ({ key: `k${index}`, column }) as BoardItem)

test('the team folder is the setting when it is a full path, else none yet', () => {
  const folder = process.platform === 'win32' ? 'C:\\repo\\.orca-team' : '/repo/.orca-team'
  assert.equal(resolveTeamFolder(folder), folder)
  assert.equal(resolveTeamFolder(`  ${folder}  `), folder)
  assert.equal(resolveTeamFolder(''), null)
  assert.equal(resolveTeamFolder(undefined), null)
  assert.equal(resolveTeamFolder('.orca-team'), null)
  const nothing = () => false
  assert.equal(isTeamFolder(folder, (path) => path === join(folder, 'tasks')), true)
  assert.equal(isTeamFolder(folder, nothing), false)
})

test('Windows children get APPDATA and LOCALAPPDATA back', () => {
  const env = childEnv({ PATH: 'x' }, 'win32', 'C:\\Users\\me')
  assert.equal(env.APPDATA, join('C:\\Users\\me', 'AppData', 'Roaming'))
  assert.equal(env.LOCALAPPDATA, join('C:\\Users\\me', 'AppData', 'Local'))
  assert.equal(childEnv({ APPDATA: 'kept' }, 'win32', 'C:\\Users\\me').APPDATA, 'kept')
  assert.equal(childEnv({}, 'linux', '/home/me').APPDATA, undefined)
})

test('counts and the status bar view', () => {
  const list = items(['Backlog', 'Under Review', 'Under Review', 'Done'])
  assert.deepEqual(countColumns(list), { Backlog: 1, 'In Progress': 0, 'Under Review': 2, Done: 1 })
  // A review counts inside its task; one whose task is gone counts as a card.
  const reviewed = [
    { key: 't', column: 'Under Review', specFile: 'tasks/t.md', reviews: null },
    { key: 'r1', column: 'Done', specFile: 'tasks/r1.md', reviews: 'tasks/t.md' },
    { key: 'r2', column: 'In Progress', specFile: 'tasks/r2.md', reviews: 'tasks/t.md' },
    { key: 'r3', column: 'Done', specFile: 'tasks/r3.md', reviews: 'tasks/gone.md' }
  ] as BoardItem[]
  assert.deepEqual(countColumns(reviewed), { Backlog: 0, 'In Progress': 0, 'Under Review': 1, Done: 1 })
  const ok: BoardResult = { ok: true, loadedAt: 1, snapshot: { ...PANEL_FIELDS, generatedAt: '', teamFolder: '', columns: [], items: list, agents: [], teams: [], board: BOARD, renamed: {}, problems: [], decisions: {}, reviewFailed: [], pendingSendBacks: [] } }
  assert.deepEqual(statusBarView(ok).text, 'Orchestra 1 · 0 · 2')
  assert.equal(statusBarView(ok).tone, 'warning')
  const busy: BoardResult = { ...ok, snapshot: { ...ok.snapshot, items: items(['In Progress']) } }
  assert.equal(statusBarView(busy).tone, 'accent')
  const failed: BoardResult = { ok: false, error: 'Orca CLI not found', teamFolder: null, loadedAt: 1 }
  assert.equal(statusBarView(failed).tone, 'danger')
})

test('before a team exists the status bar asks for setup instead of an error', () => {
  const base = { ...emptySnapshot(null, new Date(0)), ...PANEL_FIELDS, agents: [], teams: [], board: BOARD, renamed: {}, problems: [], decisions: {}, reviewFailed: [], pendingSendBacks: [] }
  assert.equal(base.generatedAt, '1970-01-01T00:00:00.000Z')
  assert.deepEqual(base.items, [])
  const noFolder: BoardResult = { ok: true, loadedAt: 1, snapshot: base }
  assert.equal(statusBarView(noFolder).text, 'Orchestra: set up')
  assert.equal(statusBarView(noFolder).tone, 'neutral')
  assert.match(statusBarView(noFolder).tooltip, /add them in Settings/)
  const noAgents: BoardResult = { ok: true, loadedAt: 1, snapshot: { ...base, teamFolder: 'C:/team' } }
  assert.equal(statusBarView(noAgents).text, 'Orchestra: set up')
  const withCards: BoardResult = { ok: true, loadedAt: 1, snapshot: { ...base, teamFolder: 'C:/team', items: items(['Backlog']) } }
  assert.equal(statusBarView(withCards).text, 'Orchestra 1 · 0 · 0')
})

test('while cards wait for the person the status bar says how many, in the warning tone, with the cards in its tooltip; a paused worker does not count', () => {
  const base = { ...PANEL_FIELDS, generatedAt: '', teamFolder: 'C:/team', columns: [], agents: [], teams: [], board: { ...BOARD, reviews: 'ask' as const }, renamed: {}, problems: [], decisions: {}, reviewFailed: [], pendingSendBacks: [] }
  const card = (patch: Partial<BoardItem>) => ({ column: 'In Progress', state: 'working', status: 'dispatched', persona: 'a', specFile: null, reviews: null, consults: null, taskId: null, olderTaskIds: [], reviewer: null, ...patch }) as BoardItem
  const escalated = card({ key: 'k1', title: 'Build it', attention: { kind: 'escalation', agent: 'Ana', text: 'Blocked: the schema is missing', at: '' } })
  const reported = card({ key: 'k2', title: 'Ship it', column: 'Under Review', state: 'not-reviewed', status: 'completed', specFile: 'tasks/a-ship-it.md', taskId: 'task_2' })
  const paused = card({ key: 'k3', title: 'Fix it', label: 'Paused: usage limit, resets 6:40pm (Asia/Jakarta)', attention: { kind: 'paused', reason: 'limit', agent: 'Ana', text: 'limit', resets: '6:40pm (Asia/Jakarta)', resetAt: null, at: '' } })
  const working = card({ key: 'k4', title: 'Write docs' })
  const waiting: BoardResult = { ok: true, loadedAt: 1, snapshot: { ...base, items: [escalated, reported, paused, working] } }
  const view = statusBarView(waiting)
  assert.equal(view.text, 'Orchestra · 2 need you')
  assert.equal(view.tone, 'warning')
  const lines = view.tooltip.split('\n')
  assert.equal(lines[0], 'Orchestra Board: 2 cards need you')
  assert.equal(lines[1], '• Build it: Ana: Blocked: the schema is missing')
  assert.equal(lines[2], '• Ship it: pick a reviewer')
  assert.match(lines[3], /^Orchestra Board — Backlog 0 · In Progress 3 · Under Review 1 · Done 0$/)

  // Nothing waits: the counts, as before.
  const calm: BoardResult = { ok: true, loadedAt: 1, snapshot: { ...base, items: [paused, working] } }
  assert.equal(statusBarView(calm).text, 'Orchestra 0 · 2 · 0')
  assert.equal(statusBarView(calm).tone, 'accent')
})

test("the status bar counts a review left with changes after the rounds, and the lead's questions, with why", () => {
  const lines = [
    'Changes requested — 2026-11-09 10:00 UTC (Ben via Orchestra Board). Ben\'s review of round 1:',
    '  Request changes: fix it',
    'Rework — 2026-11-09 10:00 UTC (Ben via Orchestra Board). Ana continues with the changes above: amend the task\'s commit, add no commit.'
  ]
  const base = { priority: '-', name: '', time: '', deps: [], dependsOn: [], waitingFor: [], branch: null, proposedAssignee: null, proposedReviewer: null, report: null, review: null, reviews: null,
    reviewRound: null, runId: null, runObjective: null, specModified: null, createdAt: null, completedAt: null, label: '', olderTaskIds: [], taskId: null, reviewer: null }
  const card = { ...base, key: 'spec:a-ship', title: 'Ship it', column: 'Under Review', state: 'reviewed', persona: 'a', specFile: 'tasks/a-ship.md', taskId: 'task_2', olderTaskIds: ['task_1'], status: 'completed',
    review: { verdict: null, lines }, reviewer: { key: 'spec:b-review-ship-r2', persona: 'b', round: 2, status: 'completed' } } as BoardItem
  const review = { ...base, key: 'spec:b-review-ship-r2', title: 'Review — Ship it', column: 'Done', state: 'review-done', persona: 'b', specFile: 'tasks/b-review-ship-r2.md', reviews: 'tasks/a-ship.md',
    reviewRound: 2, taskId: 'task_r2', status: 'completed', report: { outcome: 'succeeded', subject: 'Request changes: fix it', body: '', filesModified: [] } } as BoardItem
  const done = { ...base, key: 'spec:a-done', title: 'Done work', column: 'Done', state: 'merged', persona: 'a', specFile: 'tasks/a-done.md', taskId: 'task_3', status: 'completed', openQuestions: 1 } as BoardItem
  const result: BoardResult = {
    ok: true,
    loadedAt: 1,
    snapshot: { ...PANEL_FIELDS, generatedAt: '', teamFolder: 'C:/team', columns: [], items: [card, review, done], agents: [], teams: [], board: { ...BOARD, reviewRounds: 1, reviews: 'ask' }, renamed: {}, problems: [], decisions: {}, reviewFailed: [], pendingSendBacks: [] }
  }
  const view = statusBarView(result)
  assert.equal(view.text, 'Orchestra · 2 need you')
  const linesShown = view.tooltip.split('\n')
  assert.equal(linesShown[0], 'Orchestra Board: 2 cards need you')
  assert.equal(linesShown[1], '• Ship it: review asks for changes, review rounds used: send back or decide')
  assert.equal(linesShown[2], '• Done work: the lead asks 1 question')
  // With a round left the board sends the review back: only the question waits.
  const within: BoardResult = { ...result, snapshot: { ...result.snapshot, board: { ...result.snapshot.board, reviewRounds: 2 } } }
  assert.deepEqual(statusBarView(within).tooltip.split('\n').slice(0, 2), ['Orchestra Board: a card needs you', '• Done work: the lead asks 1 question'])
})

test('board.load leaves out the brief and the report body', () => {
  const full = { key: 'k', brief: 'long brief', report: { outcome: 'succeeded', subject: 's', body: 'long body', filesModified: [] } } as unknown as BoardItem
  const light = lightItem(full)
  assert.equal(light.brief, undefined)
  assert.equal(light.report?.body, '')
  assert.equal(light.report?.subject, 's')
  assert.equal(full.report?.body, 'long body')
})

test('an oversized load with no removable Done cards returns a bounded error', () => {
  const [active] = items(['In Progress'])
  const result = limitBoardLoad({
    ok: true,
    loadedAt: 1,
    snapshot: {
      ...emptySnapshot(null), ...PANEL_FIELDS, items: [{ ...active, dependsOn: [], deps: [], title: '界'.repeat(BOARD_LOAD_BUDGET_BYTES / 2) }],
      agents: [], teams: [], board: BOARD, renamed: {}, problems: [], decisions: {}, reviewFailed: [], pendingSendBacks: []
    }
  })
  assert.equal(result.ok, false)
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') < BOARD_LOAD_BUDGET_BYTES)
})

test('the object limit trims even a small JSON answer and retains Done cards that need attention', () => {
  const history = Array.from({ length: 2500 }, (_, index) => ({
    key: `done-${index}`, column: 'Done', time: String(index).padStart(4, '0'),
    olderTaskIds: [], deps: [], dependsOn: [], waitingFor: []
  })) as unknown as BoardItem[]
  history[0].openQuestions = 1
  history[1].attention = { kind: 'escalation', at: '', agent: 'worker', text: 'Needs input' }
  const snapshot = {
    ...emptySnapshot(null), ...PANEL_FIELDS, items: history, agents: [], teams: [], board: BOARD,
    renamed: {}, problems: [], decisions: {}, reviewFailed: [history[2].key], pendingSendBacks: [history[3].key]
  }
  const full: BoardResult = { ok: true, loadedAt: 1, snapshot }
  assert.ok(Buffer.byteLength(JSON.stringify(full), 'utf8') < BOARD_LOAD_BUDGET_BYTES)
  assert.ok(panelCost(full).bytes < BOARD_LOAD_BUDGET_BYTES)
  assert.ok(panelCost(full).objects > 10_000)
  const answer = limitBoardLoad(full)
  assert.ok(answer.ok)
  assert.ok(panelCost(answer).objects <= BOARD_LOAD_BUDGET_OBJECTS)
  assert.ok(answer.snapshot.omittedDone > 0)
  assert.deepEqual(answer.snapshot.items.slice(0, 4), history.slice(0, 4))
  assert.equal(answer.snapshot.items[4].key, history[answer.snapshot.omittedDone + 4].key)
})

test('Orca panel cost counts UTF-8 property keys, array slots and shared objects', () => {
  const shared = [null, 1, true]
  assert.deepEqual(panelCost({ 'é': shared, a: shared }), {
    bytes: 49, objects: 2, depth: 1
  })
})
