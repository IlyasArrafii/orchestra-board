// The worker end to end on a temporary team folder: the Node reader reads the board through a stand-in `orca` CLI
// (no runs), and Orca's host is the test kit's mock. Nothing here reaches a real Orca or starts an agent.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { assert, mockHost, test } from 'orca/testing'
import { mountCheckedWorker, type MountedWorker } from './test-worker'
import { removeTempFolderWithRetry, runWithCleanup, trackBoardWork } from './test-temp-folder'
import * as workerModule from './worker'
import { SKILL_MARKER } from './inbox'
import { OrcaError, setOrcaRunner } from './task-actions'
import { pathOrca, setBoardOrca } from './board-read'

const NO_RUNS = '{"ok":true,"result":{"runs":[]}}'

/** Generous, so a loaded machine waits longer instead of failing; a wait returns as soon as its value is there. */
const WAIT_MS = 120_000

async function waitFor<T>(read: () => T | undefined, ms = WAIT_MS): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for the worker after ${ms / 1000} seconds`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** A repository with a .orca-team of two agents, a stand-in `orca` on PATH, and the worker on a mock host. */
async function withWorker(
  files: Record<string, string>,
  run: (ctx: { dir: string; worker: MountedWorker }) => Promise<void>,
  board: Record<string, unknown> = {},
  prepare: (dir: string) => void = () => {}
): Promise<void> {
  // The team sits inside a repository of its own, because the board writes a skill into the repository root.
  const repo = mkdtempSync(join(tmpdir(), 'orchestra-repo-'))
  const dir = join(repo, '.orca-team')
  mkdirSync(dir)
  const bin = mkdtempSync(join(tmpdir(), 'orchestra-bin-'))
  const savedPath = process.env.PATH
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'orca.cmd'), `@echo off\r\necho ${NO_RUNS}\r\n`)
  } else {
    writeFileSync(join(bin, 'orca'), `#!/bin/sh\necho '${NO_RUNS}'\n`)
    chmodSync(join(bin, 'orca'), 0o755)
  }
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`
  // The worker's board reads ask the stand-in on PATH, never an orca CLI next to the test runner.
  setBoardOrca(pathOrca())
  writeFileSync(
    join(dir, 'team.json'),
    JSON.stringify({
      version: 1,
      roles: [],
      teams: [],
      agents: [
        { id: 'agent-a', name: 'Agent A', role: 'Senior Software Engineer', agent: 'claude', model: 'claude-opus-5-5', effort: 'high', active: true },
        { id: 'lead', name: 'Lena', role: 'Lead', agent: null, active: true }
      ],
      board
    })
  )
  mkdirSync(join(dir, 'agents'))
  writeFileSync(join(dir, 'agents', 'agent-a.md'), '# Agent A\nYou build.\n')
  mkdirSync(join(dir, 'inbox'))
  const old = new Date(Date.now() - 60_000)
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, 'inbox', name), text)
    utimesSync(join(dir, 'inbox', name), old, old)
  }
  prepare(dir)
  const host = mockHost({
    settings: { teamFolder: dir, refreshSeconds: 3600 },
    results: {
      'workspace.list': { workspaces: [{ id: 'ws1', kind: 'folder', name: 'repo', path: dirname(dir), branch: null, hostId: null }], truncated: false },
      'workspace.readContext': null,
      'statusBar.update': { ok: true },
      'agent.launch': { terminalId: 'term-1' }
    }
  })
  const folderWork = trackBoardWork(repo)
  workerModule.setBoardWorkObserverForTests(folderWork.observe)
  const worker = await mountCheckedWorker(workerModule, { host })
  return runWithCleanup(() => run({ dir, worker }), async () => {
    // A refresh still running may have a file open in the repository, which Windows will not delete under it.
    await worker.request('board.load', { force: true }).catch(() => undefined)
    await worker.deactivate()
  },
  // After `deactivate`, before the stand-ins are reset and the folders removed. Work still in flight calls the
  // stand-ins, so resetting them first sends its calls to the real orca CLI; and it writes into the folder, so
  // removing the folder first lets a late write make it again.
  () => folderWork.wait(), () => workerModule.setBoardWorkObserverForTests(null), () => {
    setBoardOrca(null)
    process.env.PATH = savedPath
  }, () => removeTempFolderWithRetry(repo), () => removeTempFolderWithRetry(bin))
}

test('a failed check detail keeps "Stopped after" for a stopped shell whose output a process outside the tree held', () => {
  const check = (detail: { code: number | null; timedOut: boolean; held: boolean; stopped: boolean; failing?: { tests: Array<{ file: string; line: number; name: string }>; block: string } | null }) => ({
    output: '',
    failing: null,
    ...detail
  })
  const limit = 'the Check time limit in Settings → Board.'
  assert.equal(
    workerModule.checkFailureDetail(check({ code: 1, timedOut: true, held: true, stopped: true }), 2),
    `Stopped after 2 minutes, ${limit}`,
    'the stop names stopped first, even when a process outside its tree held the output'
  )
  assert.equal(
    workerModule.checkFailureDetail(check({ code: 0, timedOut: true, held: true, stopped: false }), 1),
    `Its shell exited with code 0, but a process it started still held its output after 1 minute, ${limit}`
  )
  assert.equal(
    workerModule.checkFailureDetail(
      check({ code: 1, timedOut: true, held: false, stopped: false, failing: { tests: [{ file: 'src/a.test.ts', line: 5, name: 'fails' }], block: '' } }),
      2
    ),
    '1 failing test: src/a.test.ts:5 fails',
    'a check that settled past the limit without being stopped still names its failing tests'
  )
  assert.equal(workerModule.checkFailureDetail(check({ code: 3, timedOut: false, held: false, stopped: false }), 20), 'Exit code 3.')
})

test('inbox files become cards; without a clear Jev pick they wait in Backlog, and the board says why', () =>
  withWorker({ 'docs.md': '# Task: Write the setup docs\n\n**Priority:** P1\n**From:** agent-a\n\nDescribe the setup.\n', 'notes.md': 'no title here\n' }, async ({ dir, worker }) => {
    const post = await waitFor(() => worker.posts.find((entry) => entry.event === 'board.notice'))
    const payload = post.payload as { message: string; tone: string }
    assert.equal(payload.tone, 'warning')
    assert.ok(!/Started/.test(payload.message))
    assert.match(payload.message, /Need an assignee: "Write the setup docs" \(Jev could not decide: No TypeSafe API token/)
    assert.match(payload.message, /Not imported: notes\.md \(It has no "# Task: <title>" line\.\)/)
    assert.deepEqual(readdirSync(join(dir, 'tasks')), ['unassigned-write-the-setup-docs.md'])
    const spec = readFileSync(join(dir, 'tasks', 'unassigned-write-the-setup-docs.md'), 'utf8')
    assert.ok(spec.startsWith('---\n\n# Task: Write the setup docs\n\n**Priority:** P1\n\n**From:** Agent A (agent-a), through inbox/\n\nDescribe the setup.'))
    assert.equal(readdirSync(join(dir, 'inbox', 'processed')).length, 1)
    assert.equal(readdirSync(join(dir, 'inbox', 'rejected')).length, 1)
    assert.ok(existsSync(join(dir, 'CREATING-TASKS.md')))
    const board = (await worker.request('board.load', { force: true })) as { ok: boolean; snapshot: { items: Array<{ key: string; column: string; persona: string; priority: string }> } }
    assert.ok(board.ok)
    const card = board.snapshot.items.find((item) => item.key === 'spec:unassigned-write-the-setup-docs')
    assert.deepEqual(card && { column: card.column, persona: card.persona, priority: card.priority }, { column: 'Backlog', persona: '-', priority: 'P1' })
  }))

/**
 * `orca agent launch` calls (Start session) go to `launches`; `failLaunch` makes them fail. Every other orca call
 * answers as the stand-in on PATH does (no runs).
 */
function captureLaunches(options: { failLaunch?: string } = {}): string[][] {
  const launches: string[][] = []
  setOrcaRunner(async (args) => {
    if (args[0] !== 'agent' || args[1] !== 'launch') return { runs: [] }
    launches.push(args)
    if (options.failLaunch) throw new Error(options.failLaunch)
    return { outcome: { kind: 'terminal' } }
  })
  return launches
}

test('a session opens the agent CLI in the workspace that holds the team, on its model and effort, told how to write tasks', () =>
  withWorker({}, async ({ dir, worker }) => {
    const launches = captureLaunches()
    try {
      const result = (await worker.request('session.start', { agent: 'agent-a', topic: 'plan billing' })) as { message: string }
      assert.match(result.message, /^Agent A started in a new claude terminal/)
      assert.equal(launches.length, 1)
      const args = launches[0]
      const flag = (name: string) => args[args.indexOf(name) + 1]
      assert.equal(flag('--agent'), 'claude')
      assert.equal(flag('--worktree'), 'folder:ws1', 'the folder workspace that holds the team, by its id')
      assert.deepEqual([flag('--model'), flag('--effort')], ['claude-opus-5-5', 'high'])
      assert.ok(flag('--prompt').includes(join(dir, 'CREATING-TASKS.md')))
      assert.match(flag('--prompt'), /Topic: plan billing$/)
      assert.equal(worker.host.callsOf('agent.launch').length, 0, "the host's agent.launch, which takes no model, is not used")
      await assert.rejects(() => worker.request('session.start', { agent: 'lead' }), /Lena has no Agent CLI/)
      await assert.rejects(() => worker.request('session.start', { agent: 'nobody' }), /There is no agent "nobody"/)
      assert.equal(launches.length, 1)
    } finally {
      setOrcaRunner(null)
    }
  }))

/** Every file under `root` with its modification time. */
function filesWithTimes(root: string): Record<string, number> {
  const files: Record<string, number> = {}
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files[join(entry.parentPath, entry.name)] = statSync(join(entry.parentPath, entry.name)).mtimeMs
  }
  return files
}

test('a session start writes no file and asks Orca only for the workspaces; a failed launch reports its error', () =>
  withWorker({}, async ({ dir, worker }) => {
    const repo = dirname(dir)
    // The first refresh writes the team files, the repository's skill last. Remove one afterwards, so a start
    // that still wrote the team files would put it back.
    const skill = join(repo, '.claude', 'skills', 'orchestra-board', 'SKILL.md')
    await waitFor(() => (existsSync(skill) && readFileSync(skill, 'utf8').includes(SKILL_MARKER)) || undefined)
    rmSync(join(dir, 'CREATING-TASKS.md'))
    const before = filesWithTimes(repo)
    const contextReads = worker.host.callsOf('workspace.readContext').length
    const launches = captureLaunches()
    try {
      await worker.request('session.start', { agent: 'agent-a', topic: '' })
      assert.deepEqual(filesWithTimes(repo), before)
      assert.equal(worker.host.callsOf('workspace.readContext').length, contextReads)
      assert.equal(launches.length, 1)
      captureLaunches({ failLaunch: 'claude is not installed' })
      await assert.rejects(() => worker.request('session.start', { agent: 'agent-a', topic: '' }), /claude is not installed/)
    } finally {
      setOrcaRunner(null)
    }
  }))

test("with the lead as picker, the lead's **Assignee:** line assigns the task; a task with an open dependency waits", () =>
  withWorker(
    { 'api.md': '# Task: Build the billing API\n\n**Priority:** P2\n**From:** lead\n**Assignee:** Agent A\n**Reviewer:** lead\n**Depends on:** Design the billing schema\n\nBuild it.\n' },
    async ({ dir, worker }) => {
      const post = await waitFor(() => worker.posts.find((entry) => entry.event === 'board.notice'))
      const payload = post.payload as { message: string; tone: string }
      assert.match(payload.message, /Assigned and waiting: "Build the billing API" for Agent A, after Design the billing schema \(no such task\)/)
      assert.equal(payload.tone, 'success')
      assert.deepEqual(readdirSync(join(dir, 'tasks')), ['agent-a-build-the-billing-api.md'])
      assert.ok(readFileSync(join(dir, 'tasks', 'agent-a-build-the-billing-api.md'), 'utf8').startsWith('# Agent A\nYou build.\n\n---\n\n# Task: Build the billing API'))
      assert.equal(worker.host.callsOf('agent.launch').length, 0)
      const board = (await worker.request('board.load', { force: true })) as { snapshot: { board: { picker: string }; items: Array<Record<string, unknown>> } }
      assert.equal(board.snapshot.board.picker, 'lead')
      const card = board.snapshot.items.find((item) => item.key === 'spec:agent-a-build-the-billing-api')
      assert.deepEqual(card && [card.column, card.state, card.persona, card.proposedReviewer, card.waitingFor], ['Backlog', 'waiting', 'agent-a', 'lead', ['Design the billing schema (no such task)']])
      await assert.rejects(() => worker.request('task.move', { key: 'spec:agent-a-build-the-billing-api', to: 'In Progress' }), /It waits for Design the billing schema/)
    },
    { picker: 'lead', lead: 'lead', branch: 'new' }
  ))

test('with you as picker, a proposed assignee is only a suggestion; export and import round-trip the team', () =>
  withWorker(
    { 'docs.md': '# Task: Write docs\n\n**Assignee:** agent-a\n\nDocs.\n' },
    async ({ dir, worker }) => {
      const post = await waitFor(() => worker.posts.find((entry) => entry.event === 'board.notice'))
      assert.match((post.payload as { message: string }).message, /Need an assignee: "Write docs" \(you pick the assignees/)
      assert.deepEqual(readdirSync(join(dir, 'tasks')), ['unassigned-write-docs.md'])
      const exported = (await worker.request('team.export')) as { format: string; agents: Array<{ id: string; prompt: string }>; board: { picker: string } }
      assert.equal(exported.format, 'orchestra-board-team')
      assert.equal(exported.board.picker, 'me')
      assert.equal(exported.agents.find((agent) => agent.id === 'agent-a')?.prompt, '# Agent A\nYou build.\n')
      const incoming = { ...exported, agents: [...exported.agents, { id: 'rina', name: 'Rina', role: 'QA', team: null, agent: 'codex', model: null, effort: null, active: true, color: '#123456', note: '', prompt: '# Rina' }] }
      const result = (await worker.request('team.import', { data: incoming })) as { message: string; state: { config: { agents: Array<{ id: string }> } } }
      assert.match(result.message, /Imported 3 agents \(1 new, 2 updated\)/)
      assert.ok(result.state.config.agents.some((agent) => agent.id === 'rina'))
      assert.equal(readFileSync(join(dir, 'agents', 'rina.md'), 'utf8'), '# Rina\n')
      await assert.rejects(() => worker.request('team.import', { data: { agents: [{ id: 'Bad Id', name: '', role: '' }] } }), /Nothing was imported/)
      await assert.rejects(() => worker.request('team.import', { data: { format: 'something-else' } }), /not an Orchestra Board team export/)
    },
    { picker: 'me', lead: null, branch: 'new' }
  ))

test('agents.detect returns when it read the agents: a cached result keeps its time, a refresh reads them again', () =>
  withWorker({}, async ({ worker }) => {
    // An empty user-data folder, so detection reads no real Orca settings or catalog.
    const userData = mkdtempSync(join(tmpdir(), 'orchestra-userdata-'))
    const saved = process.env.ORCA_USER_DATA_PATH
    process.env.ORCA_USER_DATA_PATH = userData
    return runWithCleanup(async () => {
      type Detect = { agents: Array<{ id: string; installed: boolean }>; error: string | null; catalogError: string | null; fallbackReason: string | null; detectedAt: number | null }
      let answer: () => Promise<unknown> = async () => ({ agents: [{ id: 'claude', name: 'Claude', default: true }] })
      setOrcaRunner(() => answer())
      const before = Date.now()
      const first = (await worker.request('agents.detect', {})) as Detect
      assert.equal(first.error, null)
      assert.equal(first.fallbackReason, null, "Orca's command answered")
      assert.deepEqual(first.agents.filter((agent) => agent.installed).map((agent) => agent.id), ['claude'])
      assert.ok(first.detectedAt !== null && first.detectedAt >= before && first.detectedAt <= Date.now())
      await new Promise((resolve) => setTimeout(resolve, 20))
      const cached = (await worker.request('agents.detect', {})) as Detect
      assert.equal(cached.detectedAt, first.detectedAt, 'a cached result shows when it was read, not when it was asked for')
      const refreshed = (await worker.request('agents.detect', { refresh: true })) as Detect
      assert.ok(refreshed.detectedAt !== null && refreshed.detectedAt > (first.detectedAt as number), 'a refresh reads the agents again')
      answer = async () => {
        throw new OrcaError('Unknown command: agent installed', { code: 'invalid_argument' })
      }
      const older = (await worker.request('agents.detect', { refresh: true })) as Detect
      assert.equal(older.fallbackReason, 'this Orca has no "orca agent installed"', "an older Orca: the agents come from Orca's files, and the output says why")
    }, async () => {
      setOrcaRunner(null)
      if (saved === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = saved
      await removeTempFolderWithRetry(userData)
    })
  }))

const TEN_MINUTES_MS = 10 * 60 * 1000

/** Writes `<dir>/<path>` and gives it a last change `ageMs` before now; makes its folders. */
function writeAged(dir: string, path: string, ageMs: number, text = 'left over\n'): string {
  const file = join(dir, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  const time = new Date(Date.now() - ageMs)
  utimesSync(file, time, time)
  return file
}

/** Waits until the board's detached start-up sweep removes `file`. */
async function waitGone(file: string): Promise<void> {
  await waitFor(() => (!existsSync(file) ? true : undefined))
}

test('when the board starts, it removes a writeWhole temporary file left in state/ more than ten minutes ago', () => {
  let leftover = ''
  return withWorker(
    {},
    async () => {
      await waitGone(leftover)
    },
    {},
    (dir) => {
      leftover = writeAged(dir, 'state/alive.4242.ab12cd.tmp', TEN_MINUTES_MS + 60_000)
    }
  )
})

test('when the board starts, it removes a writeWhole temporary file left in state/history/', () => {
  let leftover = ''
  return withWorker(
    {},
    async () => {
      await waitGone(leftover)
    },
    {},
    (dir) => {
      leftover = writeAged(dir, 'state/history/spec-agent-a-write-the-docs.json.4242.ab12cd.tmp', TEN_MINUTES_MS + 60_000)
    }
  )
})

test('when the board starts, it removes a writeWhole temporary file of a spec in tasks/, and the specs stay', () => {
  const spec = '# Agent A\nYou build.\n\n---\n\n# Task: Write the docs\n'
  let leftover = ''
  return withWorker(
    {},
    async ({ dir }) => {
      await waitGone(leftover)
      assert.deepEqual(readdirSync(join(dir, 'tasks')), ['agent-a-write-the-docs.md'])
      assert.equal(readFileSync(join(dir, 'tasks', 'agent-a-write-the-docs.md'), 'utf8'), spec)
    },
    {},
    (dir) => {
      mkdirSync(join(dir, 'tasks'), { recursive: true })
      writeFileSync(join(dir, 'tasks', 'agent-a-write-the-docs.md'), spec)
      leftover = writeAged(dir, 'tasks/agent-a-write-the-docs.md.4242.ab12cd.tmp', TEN_MINUTES_MS + 60_000)
    }
  )
})

test('a writeWhole temporary file last changed less than ten minutes ago stays when the board starts', () => {
  let leftover = ''
  let control = ''
  return withWorker(
    {},
    async () => {
      // An old control file it removes shows the sweep has run, so the recent file can be checked after it.
      await waitGone(control)
      assert.ok(existsSync(leftover))
    },
    {},
    (dir) => {
      leftover = writeAged(dir, 'state/alive.4242.ab12cd.tmp', TEN_MINUTES_MS - 60_000)
      control = writeAged(dir, 'state/old-alive.7.zz9.tmp', TEN_MINUTES_MS + 60_000)
    }
  )
})

test('when the board starts, it keeps state files, other .tmp files, requests/ and the team file temporary form', () => {
  const kept: string[] = []
  let swept = ''
  return withWorker(
    {},
    async () => {
      await waitGone(swept)
      for (const file of kept) assert.ok(existsSync(file), `${file} stays`)
    },
    {},
    (dir) => {
      for (const path of ['state/notes.json', 'state/notes.tmp', 'requests/write-a-guide.tmp', 'requests/guide.1.ab.tmp', 'state/team.json.tmp-4242-1700000000000']) {
        kept.push(writeAged(dir, path, TEN_MINUTES_MS + 60_000))
      }
      swept = writeAged(dir, 'state/alive.4242.ab12cd.tmp', TEN_MINUTES_MS + 60_000)
    }
  )
})

test('a temporary file that cannot be removed does not stop the start, and the sweep goes on', () => {
  let stuck = ''
  let removable = ''
  return withWorker(
    {},
    async ({ worker }) => {
      await waitGone(removable)
      const board = (await worker.request('board.load', { force: true })) as { ok: boolean }
      assert.equal(board.ok, true)
      assert.ok(existsSync(stuck), 'the file that cannot be removed stays')
    },
    {},
    (dir) => {
      // A directory in the temporary file's shape: rm without recursive refuses it on every platform.
      stuck = join(dir, 'state', 'alive.4242.ab12cd.tmp')
      mkdirSync(stuck, { recursive: true })
      writeFileSync(join(stuck, 'held.txt'), 'held\n')
      const old = new Date(Date.now() - TEN_MINUTES_MS - 60_000)
      utimesSync(stuck, old, old)
      removable = writeAged(dir, 'state/alive.7.zz9.tmp', TEN_MINUTES_MS + 60_000)
    }
  )
})
