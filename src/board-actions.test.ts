// Card actions end to end on the mock host: two at once on one card, and a start repeated after it was cut off.
// board.ps1 runs for real against a stand-in `orca` that shows no tasks, as the board does right after a start,
// before it sees the new Orca task. The worker's own orca calls go to an in-memory Orca (setOrcaRunner).
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from './worker'
import { readRuns, setOrcaRunner, type OrcaRunner, type OrcaTaskRow } from './task-actions'

const NO_RUNS = '{"ok":true,"result":{"runs":[]}}'
const HEAD = '# Bagas\nYou build.\n\n---\n\n'

/**
 * `calls`: every command (`orchestration worker-start`, ...) as it arrives. `holds`: a command waits for its
 * promise before it answers, so a test can act while a start is inside it.
 */
type FakeOrca = { tasks: OrcaTaskRow[]; starts: string[][]; cutOff: boolean; calls: string[]; holds: Partial<Record<string, Promise<void>>> }

/** The board's Run and terminal, and worker-start making a task from the spec file (then failing when cut off). */
function fakeOrca(fake: FakeOrca): OrcaRunner {
  return async (args) => {
    const command = args.slice(0, 2).join(' ')
    fake.calls.push(command)
    if (command === 'orchestration worker-start') fake.starts.push(args)
    if (fake.holds[command]) await fake.holds[command]
    if (command === 'terminal list') return { terminals: [{ handle: 'term_board', connected: true, orphaned: false }] }
    if (command === 'orchestration run-list') return { runs: [{ id: 'run_board', coordinator_handle: 'term_board' }] }
    if (command === 'orchestration task-list') return { tasks: fake.tasks.map((task) => ({ ...task })) }
    if (command === 'orchestration check') return { messages: [] }
    if (command === 'orchestration worker-start') {
      // Long enough for a second request to arrive while this one runs.
      await new Promise((resolve) => setTimeout(resolve, 300))
      const id = `task_${fake.tasks.length + 1}`
      const spec = readFileSync(args[args.indexOf('--spec-file') + 1], 'utf8')
      fake.tasks.push({ id, spec, status: 'dispatched', task_title: args[args.indexOf('--task-title') + 1], created_at: new Date().toISOString().slice(0, 19).replace('T', ' ') })
      if (fake.cutOff) throw new Error('The request was cut off: the plugin reloaded.')
      return { runId: 'run_board', taskId: id, dispatchId: `ctx_${id}` }
    }
    throw new Error(`The stand-in orca has no answer for: ${args.join(' ')}`)
  }
}

type BoardOptions = {
  board?: Record<string, unknown>
  inbox?: Record<string, string>
  settings?: Record<string, unknown>
  secrets?: Record<string, string>
  /** FakeOrca.holds from the start, for what the worker does right after its first refresh. */
  holds?: Record<string, Promise<void>>
  /** Orca tasks on the board's Run from the start, which board.ps1 does not see. */
  tasks?: OrcaTaskRow[]
  /** More agents next to Bagas. */
  agents?: Array<{ id: string; name: string; role: string; agent: string; active: boolean }>
}

function boardHost(dir: string, options: BoardOptions = {}) {
  return mockHost({
    settings: { teamFolder: dir, refreshSeconds: 3600, ...options.settings },
    secrets: options.secrets,
    results: {
      'workspace.list': { workspaces: [{ id: 'ws1', kind: 'folder', name: 'repo', path: dirname(dir), branch: null, hostId: null }], truncated: false },
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
}

/** A repository whose .orca-team holds `specs` in tasks/ and the board's Run in state/, with the worker mounted. */
async function withBoard(
  specs: Record<string, string>,
  run: (ctx: { dir: string; bin: string; fake: FakeOrca; worker: Awaited<ReturnType<typeof mountWorker>> }) => Promise<void>,
  options: BoardOptions = {}
): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-repo-'))
  const dir = join(repo, '.orca-team')
  const bin = mkdtempSync(join(tmpdir(), 'orchestra-bin-'))
  const savedPath = process.env.PATH
  // The stand-in fails while bin/fail.flag exists, as Orca's CLI does when it errors for a moment.
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'orca.cmd'), `@echo off\r\nif exist "%~dp0fail.flag" exit /b 1\r\necho ${NO_RUNS}\r\n`)
  } else {
    writeFileSync(join(bin, 'orca'), `#!/bin/sh\n[ -f "$(dirname "$0")/fail.flag" ] && exit 1\necho '${NO_RUNS}'\n`)
    chmodSync(join(bin, 'orca'), 0o755)
  }
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`
  for (const sub of ['agents', 'tasks', 'state']) mkdirSync(join(dir, sub), { recursive: true })
  writeFileSync(
    join(dir, 'team.json'),
    JSON.stringify({
      version: 1,
      roles: [],
      teams: [],
      agents: [{ id: 'bagas', name: 'Bagas', role: 'Senior Software Engineer', agent: 'claude', active: true }, ...(options.agents ?? [])],
      board: { picker: 'me', lead: null, branch: 'current', ...options.board }
    })
  )
  writeFileSync(join(dir, 'agents', 'bagas.md'), '# Bagas\nYou build.\n')
  for (const agent of options.agents ?? []) writeFileSync(join(dir, 'agents', `${agent.id}.md`), `# ${agent.name}\n`)
  writeFileSync(join(dir, 'state', 'orchestra-board.json'), JSON.stringify({ terminal: 'term_board', runId: 'run_board' }))
  for (const [name, text] of Object.entries(specs)) writeFileSync(join(dir, 'tasks', name), text)
  if (options.inbox) {
    mkdirSync(join(dir, 'inbox'))
    // Old enough to import at once: the board leaves a file alone while an agent may still be writing it.
    const old = new Date(Date.now() - 60_000)
    for (const [name, text] of Object.entries(options.inbox)) {
      writeFileSync(join(dir, 'inbox', name), text)
      utimesSync(join(dir, 'inbox', name), old, old)
    }
  }
  const fake: FakeOrca = { tasks: [...(options.tasks ?? [])], starts: [], cutOff: false, calls: [], holds: { ...options.holds } }
  setOrcaRunner(fakeOrca(fake))
  const worker = await mountWorker(workerModule, { host: boardHost(dir, options) })
  try {
    await run({ dir, bin, fake, worker })
  } finally {
    rmSync(join(bin, 'fail.flag'), { force: true })
    // A refresh still running has board.ps1 open in the repository, which Windows will not delete under it.
    await worker.request('board.load', { force: true }).catch(() => undefined)
    // A test may have stopped the worker itself (a reload).
    await worker.deactivate().catch(() => undefined)
    setOrcaRunner(null)
    process.env.PATH = savedPath
    await removeDir(repo)
    await removeDir(bin)
  }
}

async function removeDir(path: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt >= 60) throw error
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function waitFor<T>(read: () => T | undefined, ms = 45_000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = read()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('Timed out waiting for the worker')
}

const notices = (worker: { posts: readonly { event: string; payload?: unknown }[] }) =>
  worker.posts.filter((entry) => entry.event === 'board.notice').map((entry) => (entry.payload as { message: string }).message)

const reasons = (results: PromiseSettledResult<unknown>[]) => results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => String(result.reason?.message ?? result.reason))
const specArg = (args: string[]) => basename(args[args.indexOf('--spec-file') + 1])

test('two Starts of one card at the same moment start one worker; the other says it is already starting', () =>
  withBoard({ 'bagas-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` }, async ({ fake, worker }) => {
    const move = { key: 'spec:bagas-build-the-api', to: 'In Progress' as const }
    const results = await Promise.allSettled([worker.request('task.move', move), worker.request('task.move', move)])
    assert.equal(fake.starts.length, 1)
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
    assert.match(reasons(results)[0], /"Build the API" is already (starting|started)/)
    // The board still shows the card in Backlog (board.ps1 has not seen the task); a third Start is refused all the same.
    await assert.rejects(() => worker.request('task.move', move), /"Build the API" is already started: Orca task task_1/)
    assert.equal(fake.starts.length, 1)
  }))

test('an assign and a start of one card at the same moment run one after the other and leave one spec file', () =>
  withBoard(
    {
      'unassigned-write-docs.md': '---\n\n# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n',
      'unassigned-write-tests.md': '---\n\n# Task: Write tests\n\n**Priority:** P2\n\nTests.\n'
    },
    async ({ dir, fake, worker }) => {
      // Assign first: the start waits, follows the rename and starts the renamed spec.
      const docs = await Promise.allSettled([
        worker.request('task.assign', { key: 'spec:unassigned-write-docs', agent: 'bagas' }),
        worker.request('task.move', { key: 'spec:unassigned-write-docs', to: 'In Progress', agent: 'bagas' })
      ])
      assert.deepEqual(reasons(docs), [])
      // Start first: it assigns and starts; the assign that waited finds the card started and leaves the file alone.
      const tests = await Promise.allSettled([
        worker.request('task.move', { key: 'spec:unassigned-write-tests', to: 'In Progress', agent: 'bagas' }),
        worker.request('task.assign', { key: 'spec:unassigned-write-tests', agent: 'bagas' })
      ])
      assert.equal(tests[0].status, 'fulfilled')
      assert.deepEqual(reasons(tests), ['"Write tests" is already started: Orca task task_2 (dispatched). Orca keeps its own copy of the spec.'])
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), ['bagas-write-docs.md', 'bagas-write-tests.md'])
      assert.deepEqual(fake.starts.map(specArg), ['bagas-write-docs.md', 'bagas-write-tests.md'])
      assert.ok(fake.tasks.every((task) => task.spec?.startsWith('# Bagas\nYou build.\n\n---\n\n# Task: Write')))
      assert.deepEqual((await readRuns(dir)).map((run) => run.key), ['spec:bagas-write-docs', 'spec:bagas-write-tests'])
    }
  ))

test('a start cut off after Orca made the task is not started again, even by a reloaded worker', () =>
  withBoard({ 'bagas-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` }, async ({ dir, fake, worker }) => {
    const move = { key: 'spec:bagas-build-the-api', to: 'In Progress' as const }
    fake.cutOff = true
    await assert.rejects(() => worker.request('task.move', move), /cut off/)
    fake.cutOff = false
    assert.equal(fake.tasks.length, 1)
    // Nothing was recorded: the request ended before recordRun.
    assert.deepEqual(await readRuns(dir), [])
    await assert.rejects(() => worker.request('task.move', move), /"Build the API" is already started: Orca task task_1 \(dispatched\)/)
    // A reload loses everything in memory; Orca's task list still says no.
    const reloaded = await mountWorker(workerModule, { host: boardHost(dir) })
    try {
      await assert.rejects(() => reloaded.request('task.move', move), /already started: Orca task task_1/)
      await assert.rejects(() => reloaded.request('task.assign', { key: 'spec:bagas-build-the-api', agent: null }), /already started: Orca task task_1.*own copy of the spec/)
    } finally {
      await reloaded.request('board.load', { force: true }).catch(() => undefined)
      await reloaded.deactivate()
    }
    assert.equal(fake.starts.length, 1)
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['bagas-build-the-api.md'])
  }))

const DONE_SCHEMA = '---\n\n# Task: Design the schema\n\n**Priority:** P2\n\nDesign it.\n\n## Review\nApproved — 2026-11-08 (user via Orchestra Board).\n'
const readySpec = (title: string) => `${HEAD}# Task: ${title}\n\n**Priority:** P1\n**Depends on:** Design the schema\n\n${title}.\n`

test('while the board starts a ready card: a Start answers at once, the agent cannot be renamed, and a card changed meanwhile is not started stale', () => {
  const start = deferred()
  return withBoard(
    { 'design-schema.md': DONE_SCHEMA, 'bagas-build-a.md': readySpec('Build A'), 'bagas-build-b.md': readySpec('Build B') },
    async ({ dir, fake, worker }) => {
      // The pass after the first refresh starts one of the two ready cards and is held inside worker-start.
      await waitFor(() => fake.starts.length === 1 || undefined)
      const [first, other] = specArg(fake.starts[0]) === 'bagas-build-a.md' ? ['a', 'b'] : ['b', 'a']
      const title = (name: string) => `Build ${name.toUpperCase()}`
      await assert.rejects(() => worker.request('task.move', { key: `spec:bagas-build-${first}`, to: 'In Progress' }), new RegExp(`"${title(first)}" is already starting`))
      await assert.rejects(
        () => worker.request('team.saveAgent', { agent: { id: 'bagas', name: 'Budi', role: 'Senior Software Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#3b82f6', note: '' }, prompt: '# Budi', create: false }),
        /The board is starting or changing a task\. Rename Budi once it is done/
      )
      // The other ready card is unassigned meanwhile; the pass still holds it as it was before the rename.
      await worker.request('task.assign', { key: `spec:bagas-build-${other}`, agent: null })
      start.resolve()
      await waitFor(() => worker.logs.find((line) => line === `"${title(other)}" changed while this request waited (started or renamed). Refresh the board.`))
      // The next pass sees the card as it is now: ready, with no assignee.
      await waitFor(() => notices(worker).find((message) => message.startsWith(`"${title(other)}" is ready (its dependencies are Done) but has no assignee`)))
      assert.ok(notices(worker).includes(`Dependencies done. Started "${title(first)}" by Bagas.`))
      assert.deepEqual(notices(worker).filter((message) => /ENOENT|did not start/.test(message)), [])
      assert.equal(fake.starts.length, 1)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), [`bagas-build-${first}.md`, 'design-schema.md', `unassigned-build-${other}.md`].sort())
    },
    { holds: { 'orchestration worker-start': start.promise } }
  )
})

test("a person's Start while the picker decides an inbox card waits for it, and starts the card when the pick comes to nothing", async () => {
  const jev = deferred()
  let asked = 0
  const signals: Array<AbortSignal | undefined> = []
  const savedFetch = globalThis.fetch
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    asked += 1
    signals.push(init?.signal ?? undefined)
    await jev.promise
    return new Response('{"error":"bad request"}', { status: 400 })
  }) as typeof fetch
  try {
    await withBoard(
      {},
      async ({ dir, fake, worker }) => {
        await waitFor(() => asked > 0 || undefined)
        // The picker's wait for Jev ends by itself (a timeout), so a Start queued behind it does not wait for minutes.
        assert.ok(signals[0] instanceof AbortSignal)
        // The picker may give the card to any agent, so no agent is renamed while it decides.
        await assert.rejects(
          () => worker.request('team.saveAgent', { agent: { id: 'bagas', name: 'Budi', role: 'Senior Software Engineer', team: null, agent: 'claude', model: null, effort: null, active: true, color: '#3b82f6', note: '' }, prompt: '# Budi', create: false }),
          /The board is starting or changing a task\. Rename Budi once it is done/
        )
        const refreshes = worker.host.callsOf('statusBar.update').length
        const start = worker.request('task.move', { key: 'spec:unassigned-write-docs', to: 'In Progress', agent: 'bagas' })
        // The Start reads the board, then queues behind the picker's job on the card.
        await waitFor(() => worker.host.callsOf('statusBar.update').length > refreshes || undefined)
        await new Promise((resolve) => setTimeout(resolve, 200))
        jev.resolve()
        assert.match(((await start) as { message: string }).message, /^Bagas started on it \(Orca task task_1\)/)
        const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
        assert.match(notice, /Need an assignee: "Write docs" \(Jev could not decide/)
        assert.equal(fake.starts.length, 1)
        assert.deepEqual(readdirSync(join(dir, 'tasks')), ['bagas-write-docs.md'])
      },
      { board: { picker: 'jev' }, settings: { jevAuto: false }, secrets: { jevToken: 'test-token' }, inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n\nDocs.\n' } }
    )
  } finally {
    globalThis.fetch = savedFetch
  }
})

test('an inbox card someone started first is reported as already started, not as needing an assignee', () =>
  withBoard(
    {},
    async ({ dir, fake, worker }) => {
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(notice, 'New tasks from inbox/. Already started: "Write docs".')
      assert.ok(worker.logs.some((line) => /^"Write docs" is already started: Orca task task_9 \(dispatched\)/.test(line)))
      assert.equal(fake.starts.length, 0)
      assert.deepEqual(readdirSync(join(dir, 'tasks')), ['unassigned-write-docs.md'])
    },
    {
      board: { picker: 'lead', lead: 'bagas' },
      inbox: { 'docs.md': '# Task: Write docs\n\n**Priority:** P2\n**Assignee:** Bagas\n\nDocs.\n' },
      // A person's start made this task a moment ago; board.ps1 does not show it yet.
      tasks: [{ id: 'task_9', spec: '# Bagas\nYou build.\n\n---\n\n# Task: Write docs\n\nDocs.\n', status: 'dispatched', task_title: 'Write docs', created_at: new Date().toISOString().slice(0, 19).replace('T', ' ') }]
    }
  ))

test('a worker that stops (a reload) while a start waits on Orca does not launch it', () => {
  const list = deferred()
  return withBoard({ 'bagas-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` }, async ({ fake, worker }) => {
    fake.holds['orchestration task-list'] = list.promise
    const before = fake.calls.length
    const start = worker.request('task.move', { key: 'spec:bagas-build-the-api', to: 'In Progress' })
    await waitFor(() => fake.calls.slice(before).includes('orchestration task-list') || undefined)
    await worker.deactivate()
    list.resolve()
    await assert.rejects(start, /The board reloaded while starting "Build the API", so nothing was started\. Start it again\./)
    assert.equal(fake.starts.length, 0)
  })
})

const TWO_INBOX_TASKS = {
  'a.md': '# Task: Write docs\n\n**Priority:** P2\n**Assignee:** Bagas\n\nDocs.\n',
  'b.md': '# Task: Write tests\n\n**Priority:** P2\n**Assignee:** Bagas\n\nTests.\n'
}

test('the import leaves alone an inbox card a person closed while it started the card before', () => {
  const hold = deferred()
  return withBoard(
    {},
    async ({ dir, fake, worker }) => {
      await waitFor(() => fake.starts.length === 1 || undefined)
      const [first, other] = specArg(fake.starts[0]).includes('docs') ? ['docs', 'tests'] : ['tests', 'docs']
      await worker.request('task.move', { key: `spec:unassigned-write-${other}`, to: 'Done', verdict: 'Closed' })
      hold.resolve()
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(notice, `New tasks from inbox/. Started "Write ${first}" by Bagas. Changed on the board meanwhile: "Write ${other}".`)
      assert.equal(fake.starts.length, 1)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), [`bagas-write-${first}.md`, `unassigned-write-${other}.md`].sort())
      assert.match(readFileSync(join(dir, 'tasks', `unassigned-write-${other}.md`), 'utf8'), /\nClosed — /)
    },
    { board: { picker: 'lead', lead: 'bagas' }, inbox: TWO_INBOX_TASKS, holds: { 'orchestration worker-start': hold.promise } }
  )
})

test('an inbox card a person assigned before the picker got to it keeps their choice', () => {
  const hold = deferred()
  return withBoard(
    {},
    async ({ dir, fake, worker }) => {
      await waitFor(() => fake.starts.length === 1 || undefined)
      const [first, other] = specArg(fake.starts[0]).includes('docs') ? ['docs', 'tests'] : ['tests', 'docs']
      await worker.request('task.assign', { key: `spec:unassigned-write-${other}`, agent: 'rizki' })
      hold.resolve()
      const notice = await waitFor(() => notices(worker).find((message) => message.startsWith('New tasks from inbox/.')))
      assert.equal(notice, `New tasks from inbox/. Started "Write ${first}" by Bagas. Changed on the board meanwhile: "Write ${other}".`)
      assert.equal(fake.starts.length, 1)
      assert.deepEqual(readdirSync(join(dir, 'tasks')).sort(), [`bagas-write-${first}.md`, `rizki-write-${other}.md`].sort())
    },
    {
      board: { picker: 'lead', lead: 'bagas' },
      agents: [{ id: 'rizki', name: 'Rizki', role: 'Principal', agent: 'claude', active: true }],
      inbox: TWO_INBOX_TASKS,
      holds: { 'orchestration worker-start': hold.promise }
    }
  )
})

test('closing a card while it starts is refused as already started, and the spec gets no Closed line', () => {
  const hold = deferred()
  return withBoard({ 'bagas-build-the-api.md': `${HEAD}# Task: Build the API\n\n**Priority:** P1\n\nBuild it.\n` }, async ({ dir, fake, worker }) => {
    fake.holds['orchestration worker-start'] = hold.promise
    const start = worker.request('task.move', { key: 'spec:bagas-build-the-api', to: 'In Progress' })
    await waitFor(() => fake.starts.length === 1 || undefined)
    const close = worker.request('task.move', { key: 'spec:bagas-build-the-api', to: 'Done', verdict: 'Closed' })
    hold.resolve()
    await start
    await assert.rejects(close, /"Build the API" is already started: Orca task task_1 \(dispatched\)/)
    assert.ok(!/Closed/.test(readFileSync(join(dir, 'tasks', 'bagas-build-the-api.md'), 'utf8')))
    assert.equal(fake.starts.length, 1)
  })
})

test('a board that cannot be read during the import leaves the next card needing an assignee, not changed by a person', () => {
  const hold = deferred()
  return withBoard(
    {},
    async ({ dir, bin, fake, worker }) => {
      await waitFor(() => fake.starts.length === 1 || undefined)
      const other = specArg(fake.starts[0]).includes('docs') ? 'tests' : 'docs'
      // Nobody touches the other card; Orca's CLI fails for a moment, so board.ps1 cannot read the board.
      writeFileSync(join(bin, 'fail.flag'), '')
      hold.resolve()
      const post = await waitFor(() => worker.posts.find((entry) => entry.event === 'board.notice' && (entry.payload as { message: string }).message.startsWith('New tasks from inbox/.')))
      const { message, tone } = post.payload as { message: string; tone: string }
      rmSync(join(bin, 'fail.flag'))
      assert.equal(tone, 'warning', message)
      assert.ok(message.includes(`Need an assignee: "Write ${other}"`), message)
      assert.ok(!message.includes('Changed on the board meanwhile'), message)
      assert.equal(fake.starts.length, 1)
      assert.ok(readdirSync(join(dir, 'tasks')).includes(`unassigned-write-${other}.md`))
    },
    { board: { picker: 'lead', lead: 'bagas' }, inbox: TWO_INBOX_TASKS, holds: { 'orchestration worker-start': hold.promise } }
  )
})
