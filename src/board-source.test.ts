import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { childEnv, cleanError, countColumns, emptySnapshot, isTeamFolder, lightItem, parseSnapshot, resolveTeamFolder, statusBarView } from './board-source'
import type { BoardItem, BoardPolicy, BoardResult } from './protocol'

const BOARD: BoardPolicy = { picker: 'jev', lead: null, branch: 'new', commands: true, reviews: 'auto', consults: 'board', reviewRounds: 0, leadTriage: false, checks: [], resolver: null }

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

test('board.ps1 output parses, with or without a BOM', () => {
  const json = JSON.stringify({ generatedAt: 'x', teamFolder: 'y', columns: [], items: [] })
  assert.equal(parseSnapshot(json).teamFolder, 'y')
  assert.equal(parseSnapshot(`\uFEFF${json}\n`).generatedAt, 'x')
  assert.throws(() => parseSnapshot('Write-Error: boom'))
  assert.throws(() => parseSnapshot('{"items": 3}'))
})

test('errors lose ANSI colours', () => {
  assert.equal(cleanError('\u001b[31;1mboom\u001b[0m\n'), 'boom')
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
  const ok: BoardResult = { ok: true, loadedAt: 1, snapshot: { generatedAt: '', teamFolder: '', columns: [], items: list, agents: [], teams: [], board: BOARD, renamed: {}, problems: [], decisions: {}, reviewFailed: [] } }
  assert.deepEqual(statusBarView(ok).text, 'Orchestra 1 · 0 · 2')
  assert.equal(statusBarView(ok).tone, 'warning')
  const busy: BoardResult = { ...ok, snapshot: { ...ok.snapshot, items: items(['In Progress']) } }
  assert.equal(statusBarView(busy).tone, 'accent')
  const failed: BoardResult = { ok: false, error: 'pwsh hilang', teamFolder: null, loadedAt: 1 }
  assert.equal(statusBarView(failed).tone, 'danger')
})

test('before a team exists the status bar asks for setup instead of an error', () => {
  const base = { ...emptySnapshot(null, new Date(0)), agents: [], teams: [], board: BOARD, renamed: {}, problems: [], decisions: {}, reviewFailed: [] }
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
  const base = { generatedAt: '', teamFolder: 'C:/team', columns: [], agents: [], teams: [], board: { ...BOARD, reviews: 'ask' as const }, renamed: {}, problems: [], decisions: {}, reviewFailed: [] }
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

test('board.load leaves out the brief and the report body', () => {
  const full = { key: 'k', brief: 'long brief', report: { outcome: 'succeeded', subject: 's', body: 'long body', filesModified: [] } } as unknown as BoardItem
  const light = lightItem(full)
  assert.equal(light.brief, undefined)
  assert.equal(light.report?.body, '')
  assert.equal(light.report?.subject, 's')
  assert.equal(full.report?.body, 'long body')
})
