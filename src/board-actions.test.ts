// Card actions end to end on the mock host: two at once on one card, and a start repeated after it was cut off.
// board.ps1 runs for real against a stand-in `orca` that shows no tasks, as the board does right after a start,
// before it sees the new Orca task. The worker's own orca calls go to an in-memory Orca (setOrcaRunner).
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from './worker'
import { readRuns, setOrcaRunner, type OrcaRunner, type OrcaTaskRow } from './task-actions'

const NO_RUNS = '{"ok":true,"result":{"runs":[]}}'
const HEAD = '# Bagas\nYou build.\n\n---\n\n'

type FakeOrca = { tasks: OrcaTaskRow[]; starts: string[][]; cutOff: boolean }

/** The board's Run and terminal, and worker-start making a task from the spec file (then failing when cut off). */
function fakeOrca(fake: FakeOrca): OrcaRunner {
  return async (args) => {
    const command = args.slice(0, 2).join(' ')
    if (command === 'terminal list') return { terminals: [{ handle: 'term_board', connected: true, orphaned: false }] }
    if (command === 'orchestration run-list') return { runs: [{ id: 'run_board', coordinator_handle: 'term_board' }] }
    if (command === 'orchestration task-list') return { tasks: fake.tasks.map((task) => ({ ...task })) }
    if (command === 'orchestration check') return { messages: [] }
    if (command === 'orchestration worker-start') {
      fake.starts.push(args)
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

function boardHost(dir: string) {
  return mockHost({
    settings: { teamFolder: dir, refreshSeconds: 3600 },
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
  run: (ctx: { dir: string; fake: FakeOrca; worker: Awaited<ReturnType<typeof mountWorker>> }) => Promise<void>
): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-repo-'))
  const dir = join(repo, '.orca-team')
  const bin = mkdtempSync(join(tmpdir(), 'orchestra-bin-'))
  const savedPath = process.env.PATH
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'orca.cmd'), `@echo off\r\necho ${NO_RUNS}\r\n`)
  } else {
    writeFileSync(join(bin, 'orca'), `#!/bin/sh\necho '${NO_RUNS}'\n`)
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
      agents: [{ id: 'bagas', name: 'Bagas', role: 'Senior Software Engineer', agent: 'claude', active: true }],
      board: { picker: 'me', lead: null, branch: 'current' }
    })
  )
  writeFileSync(join(dir, 'agents', 'bagas.md'), '# Bagas\nYou build.\n')
  writeFileSync(join(dir, 'state', 'orchestra-board.json'), JSON.stringify({ terminal: 'term_board', runId: 'run_board' }))
  for (const [name, text] of Object.entries(specs)) writeFileSync(join(dir, 'tasks', name), text)
  const fake: FakeOrca = { tasks: [], starts: [], cutOff: false }
  setOrcaRunner(fakeOrca(fake))
  const worker = await mountWorker(workerModule, { host: boardHost(dir) })
  try {
    await run({ dir, fake, worker })
  } finally {
    // A refresh still running has board.ps1 open in the repository, which Windows will not delete under it.
    await worker.request('board.load', { force: true }).catch(() => undefined)
    await worker.deactivate()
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
