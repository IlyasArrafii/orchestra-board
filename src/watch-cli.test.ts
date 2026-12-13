// `orchestra-board watch` on a prepared team folder: the CLI as the board writes it, run on this Node, reading a
// state/cards.json and a state/events.ndjson the test writes and appends to while the watch runs.
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolderWithRetry, runWithCleanup } from './test-temp-folder'
import { CLI_SCRIPT, cliScriptText, ensureCliModules } from './board-cli'
import { stoppedCheckDraft, type CardRow, type CardsState, type LogLine, type TaskRow } from './event-log'
import type { MergeView } from './protocol'

const WAIT_MS = 30_000

async function waitFor<T>(read: () => T | undefined | false, what: string, ms = WAIT_MS): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const row = (key: string, title: string, column: CardRow['column'], patch: Partial<CardRow> = {}): CardRow => ({
  key, title, spec: `tasks/${key.replace(/^spec:/, '')}.md`, column, label: column === 'Done' ? 'Merged' : column === 'Backlog' ? 'Not started' : 'Running', round: column === 'Backlog' ? null : 1,
  worker: 'agent-a', reviewer: null, followUpOf: null, dependsOn: [], resolver: null, ...patch
})

/** Ship it runs; Old work is Done; a follow-up of Ship it and a card that depends on it wait; Other is under review by Agent B. */
const CARDS: CardsState = {
  readAt: '2026-01-01T00:00:00.000Z',
  cards: [
    row('spec:ship', 'Ship it', 'In Progress'),
    row('spec:old', 'Old work', 'Done'),
    row('spec:retry', 'Retry the upload', 'Backlog', { followUpOf: { text: 'Ship it', key: 'spec:ship' } }),
    row('spec:docs', 'Document it', 'Backlog', { dependsOn: [{ text: 'Ship it', key: 'spec:ship' }] }),
    row('spec:other', 'Other', 'Under Review', { worker: 'agent-d', label: 'In review: Agent B', reviewer: 'agent-b' })
  ],
  tasks: [{ kind: 'review', key: 'spec:review-other', card: 'spec:other', agent: 'agent-b', column: 'In Progress', open: true } satisfies TaskRow]
}

let serial = 0
function event(card: string, title: string, text: string, patch: Partial<LogLine> = {}): LogLine {
  serial += 1
  return { id: `e${serial}`, time: new Date().toISOString(), type: 'reported', card, title, spec: null, round: 1, column: null, label: null, agents: { worker: 'agent-a' }, text, ...patch }
}
const line = (entry: LogLine) => `${JSON.stringify(entry)}\n`

type Team = { dir: string; append: (...entries: LogLine[]) => void; cards: (state: CardsState | string) => void; alive: (at: Date) => void }

async function team(): Promise<Team> {
  const dir = mkdtempSync(join(tmpdir(), 'watch-cli-'))
  mkdirSync(join(dir, 'state'), { recursive: true })
  await ensureCliModules(dir)
  writeFileSync(join(dir, CLI_SCRIPT), cliScriptText(), 'utf8')
  writeFileSync(join(dir, 'team.json'), JSON.stringify({ version: 1, agents: ['Agent A', 'Agent B', 'Agent C', 'Agent D'].map((name) => ({ id: name.toLowerCase().replace(' ', '-'), name })) }), 'utf8')
  const t: Team = {
    dir,
    append: (...entries) => appendFileSync(join(dir, 'state', 'events.ndjson'), entries.map(line).join(''), 'utf8'),
    cards: (state) => writeFileSync(join(dir, 'state', 'cards.json'), typeof state === 'string' ? state : JSON.stringify(state), 'utf8'),
    alive: (at) => writeFileSync(join(dir, 'state', 'alive'), `${at.toISOString()}\n`, 'utf8')
  }
  t.cards(CARDS)
  t.alive(new Date())
  writeFileSync(join(dir, 'state', 'events.ndjson'), '', 'utf8')
  return t
}

type Watch = { lines: string[]; errors: () => string; exit: Promise<number>; stop: () => void; child: ChildProcess }

function watch(dir: string, args: string[], env: Record<string, string> = {}): Watch {
  const child = spawn(process.execPath, [join(dir, CLI_SCRIPT), 'watch', ...args], {
    env: { ...process.env, ORCHESTRA_WATCH_POLL_MS: '40', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  const lines: string[] = []
  let rest = ''
  let errors = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    rest += chunk.toString('utf8')
    const parts = rest.split('\n')
    rest = parts.pop() ?? ''
    lines.push(...parts.map((part) => part.replace(/\r$/, '')))
  })
  child.stderr?.on('data', (chunk: Buffer) => (errors += chunk.toString('utf8')))
  const exit = new Promise<number>((resolve) => child.on('exit', (code) => resolve(code ?? -1)))
  return { lines, errors: () => errors, exit, stop: () => child.kill(), child }
}

/** The watch's exit code; a watch that does not end in time fails the test instead of hanging it. */
const exited = (w: Watch) => Promise.race([w.exit, sleep(WAIT_MS).then(() => Promise.reject(new Error('The watch did not exit in time.')))])

/** The text after "[HH:MM:SS] " of each line. */
const shown = (w: Watch) => w.lines.map((text) => text.replace(/^\[\d\d:\d\d:\d\d\] /, ''))
const has = (w: Watch, text: string) => shown(w).includes(text)

async function withTeam(run: (t: Team, started: Watch[]) => Promise<void>): Promise<void> {
  const t = await team()
  const started: Watch[] = []
  return runWithCleanup(async () => {
    await run(t, started)
  }, async () => {
    for (const w of started) w.stop()
    await Promise.all(started.map((w) => Promise.race([w.exit, sleep(2000)])))
  }, () => removeTempFolderWithRetry(t.dir))
}

/** A one-card board as cards.json holds it; `readAt` null leaves the field out, as a board older than the field wrote it. */
const oneCard = (readAt: number | null, column: CardRow['column']): string =>
  JSON.stringify({ ...(readAt === null ? {} : { readAt: new Date(readAt).toISOString() }), cards: [row('spec:retry', 'Retry the upload', column)], tasks: [] })

test('watch prints answer-run marks on Done cards and --needs-you keeps the escalation between the answer and outcome', () =>
  withTeam(async (t, started) => {
    const card = CARDS.cards[1]
    const answer = 'you answered question 1: three times'
    const prefix = "Lead's run on your answer to question 1: "
    const pause = `${prefix}paused: usage limit, continues after 6:40pm`
    const escalation = `${prefix}needs you: Confirm the retry budget`
    const acted = 'Lead found nothing to do with your answer'
    t.append(
      event(card.key, card.title, answer, { type: 'answered', question: 1 }),
      event(card.key, card.title, pause, { type: 'paused', question: 1, role: 'answer', reason: 'limit' }),
      event(card.key, card.title, escalation, { type: 'needs-you', question: 1, role: 'answer', reason: 'escalation' }),
      event(card.key, card.title, acted, { type: 'acted', question: 1 })
    )
    const all = watch(t.dir, ['--since', '1'])
    const needs = watch(t.dir, ['--since', '1', '--needs-you'])
    started.push(all, needs)
    await waitFor(() => has(all, `${card.title} · ${acted}`) && has(needs, `${card.title} · ${acted}`), 'the answer outcome in both watches')
    const expected = (texts: string[]) => texts.map((text) => `${card.title} · ${text}`)
    assert.deepEqual(shown(all).filter((line) => line.startsWith(`${card.title} · `)), expected([answer, pause, escalation, acted]))
    assert.deepEqual(shown(needs).filter((line) => line.startsWith(`${card.title} · `)), expected([answer, escalation, acted]))
    assert.match(all.lines.find((line) => line.endsWith(pause)) ?? '', /^\[\d{2}:\d{2}:\d{2}\] .+ · /)
  }))

test("watch shows the events of cards not Done and leaves out a Done card's later lines; watch <task> shows that card only; --agent the events naming the agent", () =>
  withTeam(async (t, started) => {
    t.append(event('spec:ship', 'Ship it', 'before the watch'))
    const all = watch(t.dir, [])
    const one = watch(t.dir, ['Ship it'])
    const agent = watch(t.dir, ['--agent', 'Agent B'])
    started.push(all, one, agent)
    // Where each card stands first: every card not Done; the named card; the cards Agent B has work on.
    await waitFor(() => all.lines.length >= 4 && one.lines.length >= 1 && agent.lines.length >= 1, 'the first lines')
    await sleep(300)
    assert.deepEqual(shown(all), ['Ship it · In Progress · Running', 'Retry the upload · Backlog · Not started', 'Document it · Backlog · Not started', 'Other · Under Review · In review: Agent B'])
    assert.deepEqual(shown(one), ['Ship it · In Progress · Running'])
    assert.deepEqual(shown(agent), ['Other · Under Review · In review: Agent B'])

    t.append(
      event('spec:ship', 'Ship it', 'Agent A finished round 1; the review starts', { column: 'Under Review', label: 'Reported' }),
      event('spec:old', 'Old work', 'cleanup: Removed the worktree', { type: 'cleanup' }),
      event('spec:other', 'Other', 'Agent B needs you: Which base?', { type: 'needs-you', agents: { worker: 'agent-d', reviewer: 'agent-b' } }),
      event('spec:other', 'Other', 'Agent B approves; ready to merge', { type: 'reviewed', agents: { worker: 'agent-d', reviewer: 'agent-b' } }),
      event('spec:other', 'Other', 'Done · Merged', { type: 'moved', column: 'Done', label: 'Merged', agents: { worker: 'agent-d' } }),
      event('spec:other', 'Other', 'cleanup: Closed 2 sessions', { type: 'cleanup', agents: { worker: 'agent-d' } })
    )
    t.append(event('spec:ship', 'Ship it', 'Agent B reviews round 1', { type: 'review-started', agents: { worker: 'agent-a', reviewer: 'agent-b' } }))
    const last = 'Ship it · Agent B reviews round 1'
    await waitFor(() => has(all, last) && has(one, last) && has(agent, last), 'the last event in each watch')
    assert.deepEqual(shown(all).slice(4), ['Ship it · Agent A finished round 1; the review starts', 'Other · Agent B needs you: Which base?', 'Other · Agent B approves; ready to merge', 'Other · Done · Merged', last], "Old work's line and Other's line after Done are left out")
    assert.deepEqual(shown(one).slice(1), ['Ship it · Agent A finished round 1; the review starts', last])
    assert.deepEqual(shown(agent).slice(1), ['Other · Agent B needs you: Which base?', 'Other · Agent B approves; ready to merge', last], "the reviewer's question too")
    assert.ok(!all.lines.some((text) => text.includes('before the watch')), 'without --since, only what comes')
    assert.match(all.lines[0], /^\[\d\d:\d\d:\d\d\] /)
  }))

test('watch shows consult events for the consulted card and the consultant ID, and skips them with --needs-you', () =>
  withTeam(async (t, started) => {
    const agents = { worker: 'agent-a', consultant: 'agent-c' }
    const consults = [
      event('spec:ship', 'Ship it', 'Agent C was consulted: Which setting?', { type: 'consult-started', agents }),
      event('spec:ship', 'Ship it', 'Agent C answered (Approve): Use the new setting', { type: 'consulted', agents }),
      event('spec:ship', 'Ship it', 'Agent C stopped without answering the consult', { type: 'failed', role: 'consult', agents })
    ]
    const marked = event('spec:other', 'Other', 'Agent D finished; pick a reviewer', { type: 'waits', waitsForYou: true, agents: { worker: 'agent-d' } })
    t.append(...consults, marked)
    const forCard = watch(t.dir, ['Ship it', '--since', '1'])
    const forConsultant = watch(t.dir, ['--agent', 'agent-c', '--since', '1'])
    const needs = watch(t.dir, ['--needs-you', '--since', '1'])
    started.push(forCard, forConsultant, needs)
    const expected = consults.map((entry) => `${entry.title} · ${entry.text}`)
    const wait = `${marked.title} · ${marked.text}`
    await waitFor(() => has(forCard, expected[2]) && has(forConsultant, expected[2]) && has(needs, wait), 'the replayed events')
    assert.deepEqual(shown(forCard).slice(0, 3), expected)
    assert.deepEqual(shown(forConsultant), expected)
    assert.deepEqual(shown(needs), [wait])
  }))

test('watch --agent --until done counts an open consult as the consultant’s work', () =>
  withTeam(async (t, started) => {
    const consult: TaskRow = { kind: 'consult', key: 'spec:consult-ship', card: 'spec:ship', agent: 'agent-c', column: 'In Progress', open: true }
    t.cards({ ...CARDS, tasks: [...CARDS.tasks, consult] })
    const consultant = watch(t.dir, ['--agent', 'agent-c', '--until', 'done'])
    started.push(consultant)
    await waitFor(() => has(consultant, 'Ship it · In Progress · Running'), 'the card with an open consult')
    const start = event('spec:ship', 'Ship it', 'Agent C was consulted: Which setting?', { type: 'consult-started', agents: { worker: 'agent-a', consultant: 'agent-c' } })
    t.append(start)
    await waitFor(() => has(consultant, `Ship it · ${start.text}`), 'the event while the consult is open')
    t.cards({ ...CARDS, tasks: [...CARDS.tasks, { ...consult, column: 'Done', open: false }] })
    assert.equal(await exited(consultant), 0)
  }))

test('watch <task> --links shows its follow-up and its dependent, and a follow-up added while it watches joins', () =>
  withTeam(async (t, started) => {
    const w = watch(t.dir, ['Ship it', '--links'])
    started.push(w)
    await waitFor(() => w.lines.length >= 3, 'the first lines')
    assert.deepEqual(shown(w), ['Ship it · In Progress · Running', 'Retry the upload · Backlog · Not started', 'Document it · Backlog · Not started'])
    t.append(
      event('spec:retry', 'Retry the upload', 'Agent A starts round 1, started by you', { type: 'round-started' }),
      event('spec:docs', 'Document it', 'In Progress · Running', { type: 'moved' }),
      event('spec:other', 'Other', 'Agent B approves; ready to merge', { type: 'reviewed' }),
      event('spec:cache', 'Cache the list', 'added to Backlog (follow-up of Ship it)', { type: 'added', followUpOf: { text: 'Ship it', key: 'spec:ship' }, dependsOn: [] }),
      event('spec:after-cache', 'After the cache', 'added to Backlog (depends on Cache the list)', { type: 'added', followUpOf: null, dependsOn: [{ text: 'Cache the list', key: 'spec:cache' }] }),
      event('spec:cache', 'Cache the list', 'Agent A starts round 1, started by the board', { type: 'round-started' })
    )
    const last = 'Cache the list · Agent A starts round 1, started by the board'
    await waitFor(() => has(w, last), 'the joined card')
    assert.deepEqual(shown(w).slice(3), [
      'Retry the upload · Agent A starts round 1, started by you',
      'Document it · In Progress · Running',
      'Cache the list · added to Backlog (follow-up of Ship it)',
      'After the cache · added to Backlog (depends on Cache the list)',
      last
    ])
  }))

test('--until done exits 0 once the watched cards are Done, also when only cards.json says so; a name that matches no card exits 1 with a message', () =>
  withTeam(async (t, started) => {
    const unknown = watch(t.dir, ['No such card', '--until', 'done'])
    started.push(unknown)
    assert.equal(await exited(unknown), 1)
    assert.match(unknown.errors(), /No card on the board is titled "No such card" or has that spec file/)

    const ship = watch(t.dir, ['Ship it', '--until', 'done'])
    const docs = watch(t.dir, ['tasks/docs.md', '--until', 'done'])
    const everything = watch(t.dir, ['--until', 'done'])
    started.push(ship, docs, everything)
    await waitFor(() => ship.lines.length >= 1 && docs.lines.length >= 1 && everything.lines.length >= 4, 'the first lines')

    // A cards.json cut off in the middle of a write: no crash, no false end.
    t.cards(JSON.stringify(CARDS).slice(0, 40))
    await sleep(400)
    assert.equal(ship.child.exitCode, null, 'still running')
    t.cards(CARDS)

    t.append(event('spec:ship', 'Ship it', `merged into main at 0123456`, { type: 'merged', column: 'Done', label: 'Merged' }))
    assert.equal(await exited(ship), 0)
    assert.equal(shown(ship).at(-1), 'Ship it · merged into main at 0123456', 'the event that ends it shows first')
    assert.equal(docs.child.exitCode, null, 'Document it is not Done')
    assert.equal(everything.child.exitCode, null, 'Other is still under review')

    // The board rewrites cards.json with the cards Done, and writes no event about it.
    t.cards({ ...CARDS, cards: CARDS.cards.map((card) => ({ ...card, column: card.key === 'spec:docs' || card.key === 'spec:ship' || card.key === 'spec:other' ? 'Done' : card.column })) })
    assert.equal(await exited(docs), 0)
    assert.equal(await exited(everything), 0, 'nothing In Progress or Under Review')
  }))

test('a round-started line later than the cards.json readAt keeps --until done running though the row says Backlog, and a later read ends it', () =>
  withTeam(async (t, started) => {
    const lineAt = Date.now() - 30_000
    t.append(event('spec:retry', 'Retry the upload', 'Agent A starts round 1, started by you', { type: 'round-started', time: new Date(lineAt).toISOString(), column: 'In Progress', label: null }))
    // The board's older read: it began before the start, and its file is written well after the line.
    t.cards(oneCard(lineAt - 1000, 'Backlog'))
    utimesSync(join(t.dir, 'state', 'cards.json'), new Date(lineAt + 10_000), new Date(lineAt + 10_000))
    const agent = watch(t.dir, ['--until', 'done', '--agent', 'agent-a'])
    const all = watch(t.dir, ['--until', 'done'])
    started.push(agent, all)
    await waitFor(() => agent.lines.length >= 1 && all.lines.length >= 1, 'the first lines')
    assert.deepEqual(shown(agent), ['Retry the upload · In Progress'])
    assert.deepEqual(shown(all), ['Retry the upload · In Progress'], 'the line counts over the older row')
    await sleep(300)
    assert.equal(agent.child.exitCode, null, 'the worker is still on the card')
    assert.equal(all.child.exitCode, null, 'the card is still In Progress')
    // A read that began after the line: its row is the board's view now.
    t.cards(oneCard(lineAt + 60_000, 'Done'))
    assert.equal(await exited(agent), 0)
    assert.equal(await exited(all), 0)
  }))

test('a cards.json whose readAt is after the last line counts over it at once, though the file was written less than 2 seconds after the line', () =>
  withTeam(async (t, started) => {
    const lineAt = Date.now() - 1500
    t.append(event('spec:retry', 'Retry the upload', 'In Progress · Running', { type: 'moved', time: new Date(lineAt).toISOString(), column: 'In Progress', label: 'Running' }))
    t.cards(oneCard(lineAt + 500, 'Done'))
    // Under 2 seconds after the line, as the criterion says: the old skew rule would let the line win.
    utimesSync(join(t.dir, 'state', 'cards.json'), new Date(lineAt + 1000), new Date(lineAt + 1000))
    const w = watch(t.dir, ['Retry the upload', '--until', 'done'])
    started.push(w)
    assert.equal(await exited(w), 0)
    assert.deepEqual(shown(w), [], 'the row Done counts, not the line before the read')
  }))

test('a Done line later than the cards.json readAt closes the card for a watch that starts after it', () =>
  withTeam(async (t, started) => {
    const lineAt = Date.now() - 5000
    t.append(event('spec:retry', 'Retry the upload', 'Done · Merged', { type: 'moved', time: new Date(lineAt).toISOString(), column: 'Done', label: 'Merged' }))
    t.cards(oneCard(lineAt - 1000, 'In Progress'))
    const w = watch(t.dir, ['Retry the upload', '--until', 'done'])
    started.push(w)
    assert.equal(await exited(w), 0)
    assert.deepEqual(shown(w), [], 'no line for a card the log closed before the watch began')
  }))

test("a watch that starts prints the line's column for a card whose line is newer than cards.json, with the line's label or none", () =>
  withTeam(async (t, started) => {
    const lineAt = Date.now() - 5000
    t.append(
      event('spec:retry', 'Retry the upload', 'Agent A starts round 1, started by you', { type: 'round-started', time: new Date(lineAt).toISOString(), column: 'In Progress', label: null }),
      event('spec:docs', 'Document it', 'In Progress · Changes requested', { type: 'moved', time: new Date(lineAt).toISOString(), column: 'In Progress', label: 'Changes requested' })
    )
    t.cards(JSON.stringify({ readAt: new Date(lineAt - 1000).toISOString(), cards: [row('spec:retry', 'Retry the upload', 'Backlog'), row('spec:docs', 'Document it', 'Backlog')], tasks: [] }))
    const retry = watch(t.dir, ['Retry the upload'])
    const docs = watch(t.dir, ['Document it'])
    const json = watch(t.dir, ['Retry the upload', '--json'])
    const agent = watch(t.dir, ['--until', 'done', '--agent', 'agent-a'])
    started.push(retry, docs, json, agent)
    await waitFor(() => retry.lines.length >= 1 && docs.lines.length >= 1 && json.lines.length >= 1, 'the first lines')
    assert.deepEqual(shown(retry), ['Retry the upload · In Progress'], "the line's column alone when it has no label")
    assert.deepEqual(shown(docs), ['Document it · In Progress · Changes requested'], "the line's label over the row's")
    assert.deepEqual(JSON.parse(json.lines[0]), { type: 'state', card: 'spec:retry', title: 'Retry the upload', spec: 'tasks/retry.md', column: 'In Progress', label: null })
    await sleep(300)
    assert.equal(agent.child.exitCode, null, 'the line keeps the worker busy')
  }))

test('a cards.json with no readAt is read by its modification time, with no skew', () =>
  withTeam(async (t, started) => {
    const lineAt = Date.now() - 10_000
    t.append(event('spec:retry', 'Retry the upload', 'Done · Merged', { type: 'moved', time: new Date(lineAt).toISOString(), column: 'Done', label: 'Merged' }))
    t.cards(oneCard(null, 'In Progress'))
    utimesSync(join(t.dir, 'state', 'cards.json'), new Date(lineAt + 1000), new Date(lineAt + 1000))
    const w = watch(t.dir, ['Retry the upload', '--until', 'done'])
    started.push(w)
    await waitFor(() => w.lines.length >= 1, 'the standing line')
    assert.deepEqual(shown(w), ['Retry the upload · In Progress · Running'], "the file's later view counts")
    await sleep(300)
    assert.equal(w.child.exitCode, null, 'the Done line is older than the file')
    t.cards(oneCard(null, 'Done'))
    assert.equal(await exited(w), 0)
  }))

test('a watch that starts with an older line for a card whose key a rename replaces ends when cards.json shows it Done', () =>
  withTeam(async (t, started) => {
    const addedAt = Date.now() - 20_000
    t.append(event('spec:retry', 'Retry the upload', 'added to Backlog', { type: 'added', time: new Date(addedAt).toISOString(), column: 'Backlog', label: 'Not started' }))
    t.cards(JSON.stringify({ readAt: new Date(addedAt - 1000).toISOString(), cards: [row('spec:retry', 'Retry the upload', 'Backlog')], tasks: [] }))
    const w = watch(t.dir, ['Retry the upload', '--until', 'done'])
    started.push(w)
    await waitFor(() => w.lines.length >= 1, 'the standing line')
    await sleep(300)
    assert.equal(w.child.exitCode, null, 'Backlog keeps it running')
    // The assign renamed the key, and that read began after every line of the old one: the old key is renamed, not removed.
    t.cards(JSON.stringify({ readAt: new Date(Date.now() + 1000).toISOString(), cards: [row('spec:agent-a-retry', 'Retry the upload', 'Done')], tasks: [] }))
    assert.equal(await exited(w), 0)
  }))

test('a start line whose renamed key cards.json does not list keeps --until done and its agent running, and prints the card In Progress', () =>
  withTeam(async (t, started) => {
    const lineAt = Date.now() - 5000
    t.append(event('spec:agent-a-retry', 'Retry the upload', 'Agent A starts round 1, started by you', { type: 'round-started', time: new Date(lineAt).toISOString(), column: 'In Progress', label: null, agents: { worker: 'agent-a' } }))
    // The read began before the start renamed the key, and its row has no worker yet: the line names both.
    t.cards(JSON.stringify({ readAt: new Date(lineAt - 1000).toISOString(), cards: [row('spec:retry', 'Retry the upload', 'Backlog', { worker: null })], tasks: [] }))
    const named = watch(t.dir, ['Retry the upload'])
    const all = watch(t.dir, ['--until', 'done'])
    const agent = watch(t.dir, ['--until', 'done', '--agent', 'agent-a'])
    started.push(named, all, agent)
    await waitFor(() => named.lines.length >= 1, 'the standing line')
    assert.deepEqual(shown(named), ['Retry the upload · In Progress'])
    await sleep(300)
    assert.equal(all.child.exitCode, null, 'the counting line keeps the card open')
    assert.equal(agent.child.exitCode, null, "the line's worker is busy")
    t.cards(JSON.stringify({ readAt: new Date(lineAt + 60_000).toISOString(), cards: [row('spec:agent-a-retry', 'Retry the upload', 'Done')], tasks: [] }))
    assert.equal(await exited(all), 0)
    assert.equal(await exited(agent), 0)
  }))

test('a removed card whose title a running card shares neither ends --until done nor hides the running card', () =>
  withTeam(async (t, started) => {
    const lineAt = Date.now() - 5000
    t.append(
      event('spec:ship', 'Ship it', 'removed', { type: 'removed', time: new Date(lineAt).toISOString(), column: null, label: null }),
      event('spec:new', 'Old work', 'added to Backlog', { type: 'added', time: new Date(lineAt).toISOString(), column: 'Backlog', label: 'Not started' })
    )
    // A removed card's line and an added card's line name other cards, not the rows that share their titles.
    t.cards(JSON.stringify({ readAt: new Date(lineAt - 1000).toISOString(), cards: [row('spec:ship-2', 'Ship it', 'In Progress'), row('spec:old', 'Old work', 'Done')], tasks: [] }))
    const plain = watch(t.dir, ['Ship it'])
    const old = watch(t.dir, ['Old work'])
    const all = watch(t.dir, ['--until', 'done'])
    const named = watch(t.dir, ['Ship it', '--until', 'done'])
    const agent = watch(t.dir, ['--until', 'done', '--agent', 'agent-a'])
    started.push(plain, old, all, named, agent)
    await waitFor(() => plain.lines.length >= 1, 'the standing line')
    assert.deepEqual(shown(plain), ['Ship it · In Progress · Running'], "the removed card's line is not the running card's")
    await sleep(300)
    assert.deepEqual(shown(old), [], "the added line is not the Done card's column")
    assert.equal(all.child.exitCode, null, 'the running card keeps it open')
    assert.equal(named.child.exitCode, null, 'the followed title is still In Progress')
    assert.equal(agent.child.exitCode, null, "the running card is the agent's work")
  }))

test('--since prints the earlier events first, --json prints the log lines as they are, and a last line without a newline shows once it ends', () =>
  withTeam(async (t, started) => {
    const old = event('spec:ship', 'Ship it', 'an hour ago', { time: new Date(Date.now() - 60 * 60_000).toISOString() })
    const recent = event('spec:ship', 'Ship it', 'two minutes ago', { time: new Date(Date.now() - 2 * 60_000).toISOString() })
    const otherCard = event('spec:other', 'Other', 'a minute ago', { time: new Date(Date.now() - 60_000).toISOString() })
    t.append(old, recent, otherCard)
    const since = watch(t.dir, ['Ship it', '--since', '10'])
    const json = watch(t.dir, ['Ship it', '--json'])
    started.push(since, json)
    await waitFor(() => since.lines.length >= 2 && json.lines.length >= 1, 'the first lines')
    assert.deepEqual(shown(since), ['Ship it · two minutes ago', 'Ship it · In Progress · Running'])
    assert.deepEqual(JSON.parse(json.lines[0]), { type: 'state', card: 'spec:ship', title: 'Ship it', spec: 'tasks/ship.md', column: 'In Progress', label: 'Running' })

    // Half a line: nothing until its newline is written.
    const next = event('spec:ship', 'Ship it', 'Agent B reviews round 1', { type: 'review-started' })
    const whole = line(next)
    appendFileSync(join(t.dir, 'state', 'events.ndjson'), whole.slice(0, 30), 'utf8')
    await sleep(400)
    assert.equal(since.lines.length, 2)
    assert.equal(json.lines.length, 1)
    appendFileSync(join(t.dir, 'state', 'events.ndjson'), whole.slice(30), 'utf8')
    await waitFor(() => since.lines.length === 3 && json.lines.length === 2, 'the completed line')
    await sleep(300)
    assert.deepEqual(shown(since).slice(2), ['Ship it · Agent B reviews round 1'], 'once')
    assert.equal(json.lines[1], whole.trimEnd(), 'the log line as it is')
    assert.equal(json.lines.length, 2)
  }))

test('with no sign of life from the board for the set time the watch says so once, and once more when the board is back', () =>
  withTeam(async (t, started) => {
    t.alive(new Date(Date.now() - 10_000))
    const w = watch(t.dir, ['Ship it'], { ORCHESTRA_WATCH_QUIET_SECONDS: '2' })
    started.push(w)
    const quiet = 'The board has given no sign of life for 2 seconds: it may not be running in Orca, and no event comes until it is back.'
    await waitFor(() => has(w, quiet), 'the warning')
    await sleep(500)
    assert.equal(shown(w).filter((text) => text === quiet).length, 1, 'one warning')
    t.alive(new Date())
    await waitFor(() => has(w, 'The board gives signs of life again.'), 'the line when it is back')
    // A board that keeps giving signs says nothing more.
    for (let tick = 0; tick < 5; tick += 1) {
      t.alive(new Date())
      await sleep(200)
    }
    assert.deepEqual(shown(w), ['Ship it · In Progress · Running', quiet, 'The board gives signs of life again.'])
  }))

test('watch <parent> --links follows the follow-up of a parent whose spec is gone, named with or without its agent', () =>
  withTeam(async (t, started) => {
    // Ship it's spec is gone: each of its rounds is a card titled as its Orca task, spec null, oldest first.
    const specLess = (key: string, column: CardRow['column']): CardRow => ({ ...row(key, 'Agent A: Ship it', column), spec: null })
    t.cards({
      readAt: '2026-01-01T00:00:00.000Z',
      cards: [
        row('spec:retry', 'Retry the upload', 'Backlog', { followUpOf: { text: 'Ship it', key: 'task:task_2' } }),
        row('spec:other', 'Other', 'In Progress'),
        specLess('task:task_1', 'Done'),
        specLess('task:task_2', 'In Progress')
      ],
      tasks: []
    })
    const bare = watch(t.dir, ['Ship it', '--links'])
    const prefixed = watch(t.dir, ['Agent A: Ship it', '--links'])
    started.push(bare, prefixed)
    await waitFor(() => bare.lines.length >= 2 && prefixed.lines.length >= 2, 'the first lines')
    await sleep(300)
    const first = ['Retry the upload · Backlog · Not started', 'Agent A: Ship it · In Progress · Running']
    assert.deepEqual(shown(bare), first, 'the later round and its follow-up')
    assert.deepEqual(shown(prefixed), first)
    t.append(event('spec:retry', 'Retry the upload', 'Agent A starts round 1, started by you', { type: 'round-started' }), event('spec:other', 'Other', 'not followed'))
    const last = 'Retry the upload · Agent A starts round 1, started by you'
    await waitFor(() => has(bare, last) && has(prefixed, last), "the follow-up's event")
    assert.ok(!has(bare, 'Other · not followed'))
  }))

/** Runs a command of the CLI to its end: its exit code and output. */
function run(dir: string, args: string[], cwd = dir): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(dir, CLI_SCRIPT), ...args], { cwd, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    let err = ''
    child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
    child.stderr?.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')))
    child.on('exit', (code) => resolve({ code: code ?? -1, out, err }))
  })
}

/** A triage with two blocking items, two tasks and two questions, then what came of the first question. */
function triageEvents(): LogLine[] {
  const lead = { worker: 'agent-a', lead: 'agent-c' }
  return [
    event('spec:ship', 'Ship it', 'Agent C triaged · 6 items: 2 blockers, 2 tasks, 2 questions; 2 items block the merge', {
      type: 'triaged',
      agents: lead,
      blocks: ['The name misleads', 'AC 3 fails'],
      tasks: ['Retry the upload', 'Cache the agent list'],
      questions: [{ text: 'Retry a 5xx three times or never?' }, { text: 'What is the quota?' }]
    }),
    event('spec:ship', 'Ship it', 'Agent C asks (1 of 2): Retry a 5xx three times or never?', { type: 'needs-you', reason: 'question', agents: lead, question: 1, of: 2, asker: 'Agent C', recommends: 'three times, with backoff', cardName: 'Ship it' }),
    event('spec:ship', 'Ship it', 'Agent C asks (2 of 2): What is the quota?', { type: 'needs-you', reason: 'question', agents: lead, question: 2, of: 2, asker: 'Agent C', recommends: null, cardName: 'Ship it' }),
    event('spec:ship', 'Ship it', 'In Progress · Changes requested', { type: 'moved', column: 'In Progress', label: 'Changes requested' }),
    event('spec:ship', 'Ship it', 'The tests: running', { type: 'merge-step' }),
    event('spec:ship', 'Ship it', 'you answered question 1: three times', { type: 'answered', agents: lead, question: 1 }),
    event('spec:ship', 'Ship it', 'Agent C wrote a task from your answer: Retry a 5xx three times', { type: 'acted', agents: { lead: 'agent-c' }, question: 1 })
  ]
}

const ASK_LINES = [
  'Ship it · needs-you · Agent C asks (1 of 2): Retry a 5xx three times or never?',
  'Ship it · Agent C recommends: three times, with backoff',
  'Ship it · answer: orchestra-board answer "Ship it" 1 "<answer>"',
  'Ship it · needs-you · Agent C asks (2 of 2): What is the quota?',
  'Ship it · answer: orchestra-board answer "Ship it" 2 "<answer>"'
]

test("watch prints a triage's blocking items and tasks, and each question with its recommendation and the command that answers it, every line with the time and the card's title", () =>
  withTeam(async (t, started) => {
    const all = watch(t.dir, ['Ship it'])
    started.push(all)
    await waitFor(() => all.lines.length >= 1, 'the first line')
    t.append(...triageEvents())
    const last = 'Ship it · Agent C wrote a task from your answer: Retry a 5xx three times'
    await waitFor(() => has(all, last), 'the last line')
    assert.deepEqual(shown(all).slice(1), [
      'Ship it · Agent C triaged · 6 items: 2 blockers, 2 tasks, 2 questions; 2 items block the merge',
      'Ship it · blocks: The name misleads',
      'Ship it · blocks: AC 3 fails',
      'Ship it · task: Retry the upload',
      'Ship it · task: Cache the agent list',
      ...ASK_LINES,
      'Ship it · In Progress · Changes requested',
      'Ship it · The tests: running',
      'Ship it · you answered question 1: three times',
      last
    ])
    assert.ok(all.lines.every((text) => /^\[\d\d:\d\d:\d\d\] Ship it · /.test(text)), 'each line reads alone')
  }))

test("watch --needs-you prints the question lines and the answers, and no column change or merge step; a merged card's question lines still show", () =>
  withTeam(async (t, started) => {
    // --needs-you prints no standing line to wait for, so the board's silence warning is the sign that the watch has
    // taken the log's end. A board that gave no sign for a while makes the watch print it on its first turn.
    const quiet = 'The board has given no sign of life for 2 seconds: it may not be running in Orca, and no event comes until it is back.'
    t.alive(new Date(Date.now() - 10_000))
    const needs = watch(t.dir, ['--needs-you'], { ORCHESTRA_WATCH_QUIET_SECONDS: '2' })
    started.push(needs)
    await waitFor(() => has(needs, quiet), "the board's silence warning, the sign the watch has taken the log's end")
    assert.deepEqual(shown(needs), [quiet], 'no standing lines')
    t.append(event('spec:ship', 'Ship it', 'Done · Merged', { type: 'moved', column: 'Done', label: 'Merged' }), ...triageEvents())
    const last = 'Ship it · Agent C wrote a task from your answer: Retry a 5xx three times'
    await waitFor(() => has(needs, last), 'the last line')
    await sleep(200)
    // The silence warning, printed only so the test knows the watch is ready, comes first and is left out here.
    assert.deepEqual(shown(needs).slice(1), [...ASK_LINES, 'Ship it · you answered question 1: three times', last])
  }))

test('watch --needs-you prints the marked lines and the needs-you lines in the log order, each as plain watch prints it, and no unmarked line', () =>
  withTeam(async (t, started) => {
    const quiet = 'The board has given no sign of life for 2 seconds: it may not be running in Orca, and no event comes until it is back.'
    t.alive(new Date(Date.now() - 10_000))
    const needs = watch(t.dir, ['--needs-you'], { ORCHESTRA_WATCH_QUIET_SECONDS: '2' })
    const plain = watch(t.dir, ['Ship it'])
    started.push(needs, plain)
    await waitFor(() => has(needs, quiet) && plain.lines.length >= 1, "the board's silence warning and the standing line")
    t.append(
      event('spec:ship', 'Ship it', 'Under Review · Reported', { type: 'moved', column: 'Under Review', label: 'Reported' }),
      event('spec:ship', 'Ship it', 'Agent A finished round 1; the review starts'),
      event('spec:ship', 'Ship it', 'Agent A finished; waits for a reviewer'),
      event('spec:ship', 'Ship it', 'Agent A finished; pick a reviewer.', { type: 'waits', waitsForYou: true }),
      event('spec:ship', 'Ship it', 'Agent A finished round 2; review rounds used (1 of 1), it waits for you', { type: 'reported', waitsForYou: true }),
      event('spec:ship', 'Ship it', 'The tests: running', { type: 'merge-step' }),
      event('spec:ship', 'Ship it', 'The tests: failed (exit 1)', { type: 'merge-step', state: 'failed', waitsForYou: true }),
      event('spec:ship', 'Ship it', 'Agent B paused at a usage limit while resolving the conflicts (resets 6:40pm)', { type: 'paused', reason: 'limit', agents: { worker: 'agent-a', resolver: 'agent-b' } }),
      event('spec:ship', 'Ship it', 'Agent B needs you: Which base?', { type: 'needs-you' })
    )
    const last = 'Ship it · Agent B needs you: Which base?'
    await waitFor(() => has(needs, last) && has(plain, last), 'the last line in each watch')
    await sleep(200)
    const waited = shown(needs).slice(1)
    assert.deepEqual(waited, [
      'Ship it · Agent A finished; pick a reviewer.',
      'Ship it · Agent A finished round 2; review rounds used (1 of 1), it waits for you',
      'Ship it · The tests: failed (exit 1)',
      last
    ])
    // A usage limit with a reset waits for the reset, not for the person: --needs-you leaves its paused line out.
    assert.ok(!waited.some((line) => /paused at a usage limit/.test(line)))
    // Each is the line plain watch prints; the unmarked column change, report and running step are left out.
    for (const line of waited) assert.ok(has(plain, line), `plain watch prints: ${line}`)
    assert.ok(!waited.some((line) => /Under Review|the review starts|The tests: running/.test(line)))
    assert.equal(waited.filter((line) => line === 'Ship it · Agent A finished; pick a reviewer.').length, 1, 'a reviewer to pick prints once')
  }))

test("watch --needs-you prints the failure line a start wrote for a merge stopped while its checks ran", () =>
  withTeam(async (t, started) => {
    const quiet = 'The board has given no sign of life for 2 seconds: it may not be running in Orca, and no event comes until it is back.'
    t.alive(new Date(Date.now() - 10_000))
    const needs = watch(t.dir, ['--needs-you'], { ORCHESTRA_WATCH_QUIET_SECONDS: '2' })
    started.push(needs)
    await waitFor(() => has(needs, quiet), "the board's silence warning, the sign the watch has taken the log's end")
    const view = { key: 'spec:ship', phase: 'failed', message: 'The board stopped while the checks ran, so nothing was merged. Approve & merge runs them again.', updatedAt: '2026-11-20T10:00:00.000Z' } as MergeView
    t.append({ ...stoppedCheckDraft(view, { key: 'spec:ship', title: 'Ship it', spec: null, round: 1, worker: 'agent-a' }), time: new Date().toISOString() })
    const last = 'Ship it · nothing was merged: The board stopped while the checks ran, so nothing was merged. Approve & merge runs them again.'
    await waitFor(() => has(needs, last), 'the stopped merge line')
    await sleep(200)
    assert.deepEqual(shown(needs).slice(1), [last])
  }))

test("questions prints the open questions, --all the closed ones too, and <task> one card's; answer refuses an empty answer, a missing number and both --dismiss and --done", () =>
  withTeam(async (t) => {
    const md = [
      '# Questions for you',
      '',
      "1 open: the lead's questions, the actions for you and the answers kept with no lead, each with its command.",
      '',
      '## Ship it · question 1 of 2',
      '',
      'Card: Ship it (tasks/ship.md)',
      'Status: open',
      'Asks: Retry three times or never?',
      'Command: orchestra-board answer "Ship it" 1 "<answer>"',
      '',
      '# Answered and closed',
      '',
      '## Ship it · question 2 of 2',
      '',
      'Card: Ship it (tasks/ship.md)',
      'Status: dismissed by you',
      'Asks: What is the quota?',
      '',
      '## Other · question 1 of 1',
      '',
      'Card: Other (tasks/other.md)',
      'Status: acted on · Agent C found nothing to do with your answer: done already',
      ''
    ].join('\n')
    writeFileSync(join(t.dir, 'state', 'questions.md'), md, 'utf8')
    const open = await run(t.dir, ['questions'])
    assert.equal(open.code, 0)
    assert.match(open.out, /^As the board wrote it at .+\n\n# Questions for you\n/)
    assert.ok(open.out.includes('## Ship it · question 1 of 2') && !open.out.includes('question 2 of 2') && !open.out.includes('Other'))
    const all = await run(t.dir, ['questions', '--all'])
    assert.ok(all.out.includes('## Ship it · question 2 of 2') && all.out.includes('## Other · question 1 of 1'))
    const one = await run(t.dir, ['questions', 'tasks/other.md', '--all'])
    assert.ok(one.out.includes('## Other · question 1 of 1') && !one.out.includes('## Ship it'))
    const none = await run(t.dir, ['questions', 'Other'])
    assert.match(none.out, /No open question or action for "Other"\./)
    const refusals: Array<[string[], string]> = [
      [['answer', 'Ship it', '1', '  '], 'The answer is empty: give the answer, or close the question with --dismiss.'],
      [['answer', 'Ship it', 'one', 'yes'], 'answer needs the number of the question after the task'],
      [['answer', 'Ship it', '1', '--dismiss', '--done'], 'answer takes --dismiss or --done, not both.']
    ]
    for (const [args, said] of refusals) {
      const refused = await run(t.dir, args)
      assert.equal(refused.code, 1, args.join(' '))
      assert.ok(refused.err.includes(said), refused.err)
    }
    assert.ok(!existsSync(join(t.dir, 'requests')) || readdirSync(join(t.dir, 'requests')).every((name) => !name.endsWith('.json')), 'a refused command writes no request')
  }))
